/**
 * Nano Banana 3 provider: Google's Interactions API over REST.
 *
 * `@google/genai` 1.30 predates the request fields this model needs
 * (response_format.background, generation_config.image_config.task,
 * image_metadata annotations), so the call is plain REST, like Gemini Omni (sent with
 * `postJsonLong`, because fetch gives up on a silent server after 5 minutes).
 * Request building, validation and response parsing are pure and live in
 * `@/lib/providers/nanoBanana3`; this file reads the inputs, sends the
 * request and turns Google's answers into messages a user can act on.
 */

import type { GenerationOutput } from "@/lib/providers/types";
import {
  NB3_API_REVISION,
  NB3_ENDPOINT,
  NB3_MODEL_ID,
  NB3_MAX_REQUEST_BYTES,
  buildNb3Request,
  isNanoBanana3,
  nb3Generation,
  nb3NoImageMessage,
  nb3Outputs,
  parseNb3Response,
  type Nb3Image,
} from "@/lib/providers/nanoBanana3";
import { isTransientError, isTransientStatus, retryDelayMs } from "@/lib/providers/retry";
import { setTimeout as sleep } from "node:timers/promises";
import { postJsonLong } from "./longRequest";
import { estimateNanoBanana3Cost } from "@/utils/costCalculator";
import { parseDataUrl } from "@/utils/dataUrl";
import { kindOfExtension, mimeOfExtension, sniffExtension } from "@/utils/mediaSniff";

export interface Nb3GenerateInput {
  requestId?: string;
  apiKey: string;
  /** The model id the node selected (`nano-banana-3` or `gemini-nano-banana-3`). */
  modelId?: string;
  prompt: string;
  /** Every connected image: the Image socket's and, when connected, the Mask's (it appears here too). */
  images?: string[];
  /** The node's `parameters` with its framing and search fields merged in. */
  parameters?: Record<string, unknown>;
  /** Named inputs: `image` (the Image socket's), `mask`. */
  dynamicInputs?: Record<string, string | string[]>;
  signal?: AbortSignal;
}

/** What Gemini reads without conversion. */
const NATIVE_IMAGE_TYPES = new Set(["image/png", "image/jpeg", "image/webp", "image/heic", "image/heif"]);

function listOf(value: string | string[] | undefined): string[] {
  return (Array.isArray(value) ? value : value ? [value] : []).filter((entry) => typeof entry === "string" && entry.trim().length > 0);
}

type SharpInstance = {
  metadata(): Promise<{ width?: number; height?: number; orientation?: number }>;
  png(): { toBuffer(): Promise<Buffer> };
};
type SharpFactory = (input: Uint8Array) => SharpInstance;
let sharpModule: Promise<SharpFactory | null> | null = null;

function loadSharp(): Promise<SharpFactory | null> {
  sharpModule ??= import("sharp")
    .then((module) => ((module as unknown as { default?: SharpFactory }).default ?? (module as unknown as SharpFactory)))
    .catch(() => null);
  return sharpModule;
}

/** Pixel size as displayed (EXIF orientation 5-8 swaps the sides); undefined when unreadable. */
async function sizeOf(bytes: Uint8Array): Promise<{ width: number; height: number } | undefined> {
  const sharp = await loadSharp();
  if (!sharp) return undefined;
  try {
    const { width, height, orientation } = await sharp(bytes).metadata();
    if (!width || !height) return undefined;
    return orientation && orientation >= 5 ? { width: height, height: width } : { width, height };
  } catch {
    return undefined;
  }
}

/** Reads one connected image (a data URL, an http(s) URL or bare base64) into an inline part. */
async function readImage(source: string, label: string, signal: AbortSignal): Promise<Nb3Image> {
  let bytes: Uint8Array;
  let mime = "";
  if (source.slice(0, 5).toLowerCase() === "data:") {
    const inline = parseDataUrl(source);
    if (!inline) throw new Error(`${label}: the image could not be read.`);
    bytes = inline.bytes;
    mime = inline.mime;
  } else if (/^https?:\/\//i.test(source)) {
    const response = await fetch(source, { signal });
    if (!response.ok) throw new Error(`${label}: unable to download the image (${response.status}).`);
    bytes = new Uint8Array(await response.arrayBuffer());
    mime = response.headers.get("content-type")?.split(";")[0].trim().toLowerCase() ?? "";
  } else {
    bytes = new Uint8Array(Buffer.from(source, "base64"));
  }
  if (bytes.length === 0) throw new Error(`${label}: the image is empty.`);

  if (!mime.startsWith("image/")) {
    const sniffed = sniffExtension(bytes, "image");
    if (sniffed && kindOfExtension(sniffed) === "image") mime = mimeOfExtension(sniffed, "image") ?? mime;
  }
  if (!mime.startsWith("image/")) throw new Error(`${label}: expected an image.`);

  if (!NATIVE_IMAGE_TYPES.has(mime)) {
    // GIF, AVIF, TIFF…: Gemini does not read them, PNG it does.
    const sharp = await loadSharp();
    if (!sharp) throw new Error(`${label}: ${mime} images are not supported; use PNG, JPEG or WebP.`);
    try {
      bytes = new Uint8Array(await sharp(bytes).png().toBuffer());
      mime = "image/png";
    } catch {
      throw new Error(`${label}: ${mime} images are not supported; use PNG, JPEG or WebP.`);
    }
  }

  const size = await sizeOf(bytes);
  return { mimeType: mime, data: Buffer.from(bytes).toString("base64"), ...(size ?? {}) };
}

/** Google's JSON error, or a status line when the body is not JSON. */
function googleMessage(body: unknown, status: number): string {
  const message = (body as { error?: { message?: string } } | null)?.error?.message;
  return typeof message === "string" && message.trim() ? message.trim() : `Gemini request failed (${status}).`;
}

function failure(statusCode: number, error: string, extra: Partial<GenerationOutput> = {}): GenerationOutput {
  return { success: false, statusCode, error, ...extra };
}

/** A non-2xx answer as a message with the fix in it. */
function httpFailure(status: number, body: unknown, retryAfter: string | null): GenerationOutput {
  const detail = googleMessage(body, status);
  if (status === 401 || status === 403) {
    return failure(status, `Google rejected the Gemini API key (${status}: ${detail}). Nano Banana 3 has no free tier: use a key from a project on a paid Gemini API plan (billing enabled) and check it in Settings.`, { errorCode: "auth" });
  }
  if (status === 404) {
    return failure(status, `Nano Banana 3 (${NB3_MODEL_ID}) is not available to this API key: ${detail}`, { errorCode: "model_unavailable" });
  }
  if (status === 429) {
    const wait = retryAfter && Number.isFinite(Number(retryAfter)) ? ` Try again in ${Math.ceil(Number(retryAfter))} s.` : " Wait a moment and try again.";
    return failure(429, `Gemini rate limit or quota reached.${wait} If this is a free-tier key: Nano Banana 3 has no free tier. (${detail})`, {
      errorCode: "rate_limited",
      ...(retryAfter ? { retryAfter } : {}),
    });
  }
  if (status === 413) {
    return failure(status, "The request is too large for Gemini (inline images are limited to about 20 MB in total). Use smaller images.", { errorCode: "payload_too_large" });
  }
  if (status >= 500 || status === 408) {
    return failure(status, `Google's image service is temporarily unavailable (${status}: ${detail}). The request was retried; try again in a moment.`, { errorCode: "upstream_unavailable" });
  }
  return failure(status, `Nano Banana 3 rejected the request: ${detail}`, { errorCode: "invalid_request" });
}

const ATTEMPTS = 3;

/**
 * The POST, asked again after a transient answer (502/503/504, a dropped
 * connection) as the other providers do. A 429 is final: a quota will not
 * lift in seconds, and the message says when to try again.
 */
async function postWithRetry(payload: string, headers: Record<string, string>, signal: AbortSignal, label: string): Promise<Response> {
  for (let attempt = 0; ; attempt++) {
    let response: Response;
    try {
      response = await postJsonLong(NB3_ENDPOINT, { headers, body: payload, signal });
    } catch (error) {
      if (attempt + 1 >= ATTEMPTS || signal.aborted || !isTransientError(error)) throw error;
      console.warn(`[retry] ${label}: ${error instanceof Error ? error.message : String(error)}, trying again`);
      await sleep(retryDelayMs(attempt), undefined, { signal });
      continue;
    }
    if (!isTransientStatus(response.status) || attempt + 1 >= ATTEMPTS || signal.aborted) return response;
    console.warn(`[retry] ${label}: HTTP ${response.status}, trying again`);
    await sleep(retryDelayMs(attempt, response.headers.get("retry-after")), undefined, { signal });
  }
}

/** Runs one Nano Banana 3 request and returns every image it produced, in order. */
export async function generateWithGeminiNb3(input: Nb3GenerateInput): Promise<GenerationOutput> {
  const { apiKey, signal: callerSignal } = input;
  if (input.modelId && !isNanoBanana3(input.modelId)) return failure(400, "Unknown Nano Banana 3 model.");

  const dynamicInputs = input.dynamicInputs ?? {};
  const maskSource = listOf(dynamicInputs.mask)[0];
  // Named sockets: the Image socket's own list wins. Without a schema (an older
  // node) every connected image is a reference, except the mask, which the
  // top-level list repeats.
  const named = listOf(dynamicInputs.image);
  const all = listOf(input.images);
  const maskSlot = maskSource ? all.lastIndexOf(maskSource) : -1;
  const referenceSources = named.length > 0 ? named : all.filter((_, index) => index !== maskSlot);

  const parts = { images: [] as Nb3Image[], mask: undefined as Nb3Image | undefined };
  const early = AbortSignal.timeout(2 * 60_000);
  const readSignal = callerSignal ? AbortSignal.any([callerSignal, early]) : early;
  try {
    parts.images = await Promise.all(referenceSources.map((source, index) => readImage(source, `Image ${index + 1}`, readSignal)));
    if (maskSource) parts.mask = await readImage(maskSource, "Mask", readSignal);
  } catch (error) {
    if (callerSignal?.aborted) return failure(499, "Generation cancelled.", { errorCode: "cancelled" });
    return failure(400, error instanceof Error ? error.message : "An input image could not be read.");
  }

  const built = buildNb3Request({ prompt: input.prompt ?? "", settings: input.parameters ?? {}, images: parts.images, mask: parts.mask });
  if (!built.ok) return failure(400, built.error, { errorCode: "invalid_request" });
  const { request } = built;

  const payload = JSON.stringify(request.body);
  if (payload.length > NB3_MAX_REQUEST_BYTES) {
    return failure(413, `The images are too large to send inline (${(payload.length / 1024 / 1024).toFixed(1)} MB; Gemini takes about 20 MB per request). Use smaller or fewer images.`, { errorCode: "payload_too_large" });
  }

  const timeout = AbortSignal.timeout(request.timeoutMs);
  const deadline = callerSignal ? AbortSignal.any([callerSignal, timeout]) : timeout;
  const startedAt = Date.now();

  try {
    const response = await postWithRetry(
      payload,
      { "Content-Type": "application/json", "x-goog-api-key": apiKey, "Api-Revision": NB3_API_REVISION },
      deadline,
      `Nano Banana 3 (${request.settings.task.id})`,
    );

    const text = await response.text();
    let body: unknown = null;
    try {
      body = text ? JSON.parse(text) : null;
    } catch {
      body = null;
    }
    if (!response.ok) return httpFailure(response.status, body, response.headers?.get?.("retry-after") ?? null);
    if (body === null) return failure(502, "Google returned an unreadable answer. Please try again.", { errorCode: "bad_response" });

    const parsed = parseNb3Response(body);
    if (parsed.error) return failure(502, `Nano Banana 3 failed: ${parsed.error}`, { errorCode: "upstream_error" });
    const outputs = nb3Outputs(parsed, request.settings.task);
    if (outputs.length === 0) return failure(422, nb3NoImageMessage(parsed), { errorCode: "no_image" });
    if (parsed.status && parsed.status !== "completed") {
      return failure(502, nb3NoImageMessage(parsed), { errorCode: "incomplete" });
    }

    const rasterCount = parsed.images.filter((image) => !/svg/i.test(image.mimeType)).length || outputs.length;
    const cost = estimateNanoBanana3Cost({
      resolution: request.settings.imageSize,
      images: rasterCount,
      upscaleInputs: request.settings.task.id === "upscale" ? parts.images.length : 0,
    });
    console.log(
      `[API:${input.requestId ?? "-"}] Nano Banana 3 ${request.settings.task.id}: ${outputs.length} image(s) in ${((Date.now() - startedAt) / 1000).toFixed(1)}s`,
    );
    return { success: true, outputs, generation: nb3Generation(request, parsed, cost) };
  } catch (error) {
    if (callerSignal?.aborted) return failure(499, "Generation cancelled.", { errorCode: "cancelled" });
    if (deadline.aborted || (error as Error)?.name === "TimeoutError") {
      return failure(504, `Nano Banana 3 timed out after ${Math.round(request.timeoutMs / 60_000)} minutes. Try a smaller resolution or a lower thinking level.`, { errorCode: "timeout" });
    }
    const detail = error instanceof Error ? error.message : "";
    return failure(502, `Could not reach Google's Gemini API${detail ? ` (${detail})` : ""}. Check your connection and try again.`, { errorCode: "upstream_error" });
  }
}
