/** Direct OpenAI Images API generation and reference-image editing. */
import type { GenerationInput, GenerationOutput } from "@/lib/providers/types";
import { fetchWithRetry } from "@/lib/providers/retry";
import { OPENAI_MARKUP_INPUT, estimateOpenAIGptImageCost, openAIImageRequestSettings, openAIImageSupportsMarkup, validateOpenAIImageParameters, validateOpenAIMarkup } from "@/lib/providers/openaiImages";
import { decodeMarkupOverlay, markupFacts } from "./openaiMarkup";
import type { ImageGenerationMetadata } from "@/types/api";
import { decodeBase64, parseDataUrl } from "@/utils/dataUrl";
import { mimeOfExtension, sniffExtension } from "@/utils/mediaSniff";

const OPENAI_API_BASE = "https://api.openai.com/v1/images";
const OPENAI_IMAGE_TIMEOUT_MS = 240_000;
/** Each further image of one request adds time; the route itself is allowed ten minutes. */
const OPENAI_EXTRA_IMAGE_TIMEOUT_MS = 60_000;
const OPENAI_MAX_TIMEOUT_MS = 540_000;
const MAX_REFERENCE_IMAGES = 16;
const MAX_REFERENCE_BYTES = 50 * 1024 * 1024;
const IMAGE_MIME_TYPES = { "image/png": "png", "image/jpeg": "jpg", "image/webp": "webp" } as const;

type OpenAIImageResponse = {
  data?: Array<{ b64_json?: string }>;
  size?: string;
  quality?: string;
  background?: string;
  output_format?: string;
  usage?: {
    input_tokens_details?: { text_tokens?: number; image_tokens?: number };
    output_tokens?: number;
    output_tokens_details?: { image_tokens?: number };
  };
};

function referenceBlob(image: string): { blob: Blob; extension: string; bytes: Uint8Array } {
  if (typeof image !== "string" || /^https?:/i.test(image)) {
    throw new Error("OpenAI references must contain image data. Load the image into an Image Input node first.");
  }
  // A data: URL's header is at most ~1 KB; checked before decoding so an oversized payload is never decoded.
  if (image.length > Math.ceil(MAX_REFERENCE_BYTES / 3) * 4 + 1024) {
    throw new Error("Each OpenAI reference image must be smaller than 50 MB.");
  }
  // Any declared type (or none, or with parameters); raw base64 is taken as PNG unless its bytes say otherwise.
  const isDataUrl = image.slice(0, 5).toLowerCase() === "data:";
  const decoded = isDataUrl ? parseDataUrl(image) : { mime: "", bytes: decodeBase64(image) };
  const sniffed = decoded?.bytes ? sniffExtension(decoded.bytes, "image") : null;
  const mimeType = sniffed ? (mimeOfExtension(sniffed) ?? sniffed) : decoded?.mime || "image/png";
  if (decoded?.bytes && (sniffed === "svg" || sniffed === "gif")) {
    throw new Error(`OpenAI references must be PNG, JPEG or WebP images; this reference is ${sniffed.toUpperCase()}. Convert it to a raster image first.`);
  }
  if (!decoded?.bytes || !(mimeType in IMAGE_MIME_TYPES)) {
    throw new Error("OpenAI references must be base64-encoded PNG, JPEG or WebP images.");
  }
  const bytes = decoded.bytes;
  if (!bytes.length || bytes.length >= MAX_REFERENCE_BYTES) {
    throw new Error("Each OpenAI reference image must contain image data and be smaller than 50 MB.");
  }
  return { blob: new Blob([bytes as BlobPart], { type: mimeType }), extension: IMAGE_MIME_TYPES[mimeType as keyof typeof IMAGE_MIME_TYPES], bytes };
}

function getUsage(data: OpenAIImageResponse): ImageGenerationMetadata["usage"] {
  const textInputTokens = data.usage?.input_tokens_details?.text_tokens;
  const imageInputTokens = data.usage?.input_tokens_details?.image_tokens;
  const imageOutputTokens = data.usage?.output_tokens_details?.image_tokens ?? data.usage?.output_tokens;
  if (![textInputTokens, imageInputTokens, imageOutputTokens].every(value => typeof value === "number" && Number.isSafeInteger(value) && value >= 0)) return undefined;
  return { textInputTokens: textInputTokens!, imageInputTokens: imageInputTokens!, imageOutputTokens: imageOutputTokens! };
}

/**
 * OpenAI's own message is always kept. SVG and GIF output are gated by project
 * access ("Requires access to the GIF preview for the selected model"), so a
 * rejection that reads like an access problem is prefixed with what to do about
 * it; a size/frame-budget rejection gets the documented remedy.
 */
const ACCESS_PATTERN = /preview|access|not (?:enabled|available|supported|allowed)|permission|allowlist|entitle|unknown parameter/i;
const LIMIT_PATTERN = /size|pixel|budget|limit|frame/i;

function withOutputFormatHint(format: "gif" | "svg", status: number, message: string, errorCode?: string): string {
  const label = format.toUpperCase();
  const accessProblem = status === 401 || status === 403 || status === 404 || ACCESS_PATTERN.test(`${errorCode ?? ""} ${message}`);
  if (format === "gif" && LIMIT_PATTERN.test(message) && !/preview|access|permission/i.test(message)) {
    return `${label} output was rejected: ${message} Try fewer frames, a smaller size, or size auto.`;
  }
  if (!accessProblem) return message;
  return format === "gif"
    ? `${label} output isn't available for this OpenAI project or model. It needs access to OpenAI's GIF preview for the selected model; use PNG, JPEG or WebP, or request access. OpenAI said: ${message}`
    : `${label} output isn't available with these settings. It needs a project with SVG output access; if your project has SVG model selection, set a valid SVG author model, otherwise leave it empty. OpenAI said: ${message}`;
}

async function upstreamError(response: Response, modelName: string, outputFormat?: string): Promise<GenerationOutput> {
  let detail = `HTTP ${response.status}`;
  let errorCode: string | undefined;
  try {
    const data = JSON.parse(await response.text());
    if (typeof data.error?.message === "string") detail = data.error.message;
    if (typeof data.error?.code === "string") errorCode = data.error.code;
    else if (typeof data.error?.type === "string") errorCode = data.error.type;
  } catch {
    // Gateway HTML is not a useful node error message.
  }
  if (response.status >= 500) detail = `OpenAI is temporarily unavailable (${detail}). Please try again.`;
  else if (outputFormat === "gif" || outputFormat === "svg") detail = withOutputFormatHint(outputFormat, response.status, detail, errorCode);
  else if (response.status === 429 && errorCode !== "insufficient_quota" && errorCode !== "billing_hard_limit_reached") {
    detail = `Rate limit exceeded. ${detail}`;
  }
  return {
    success: false,
    error: `${modelName}: ${detail}`,
    statusCode: response.status >= 500 ? 502 : response.status,
    errorCode,
    retryAfter: response.headers?.get("retry-after") ?? undefined,
  };
}

/** Settings as sent in a multipart edit: `svg[model]` and `svg[reasoning][effort]` carry the SVG author. */
function wireSettings(settings: Record<string, unknown>): Record<string, unknown> {
  const { svg_model: svgModel, svg_reasoning_effort: effort, ...rest } = settings;
  return {
    ...rest,
    ...(svgModel !== undefined ? { "svg[model]": svgModel } : {}),
    ...(svgModel !== undefined && effort !== undefined ? { "svg[reasoning][effort]": effort } : {}),
  };
}

/** Settings as sent in a JSON generation: `svg: { model, reasoning: { effort } }`, only when an author model was chosen. */
function nestedSvg(settings: Record<string, unknown>): Record<string, unknown> {
  const { svg_model: svgModel, svg_reasoning_effort: effort, ...rest } = settings;
  if (svgModel === undefined) return rest;
  return { ...rest, svg: { model: svgModel, ...(effort !== undefined ? { reasoning: { effort } } : {}) } };
}

/** Response format kinds the Images API can return, as the extension mediaSniff reports. */
const FORMAT_OF_EXTENSION: Record<string, string> = { png: "png", jpg: "jpeg", webp: "webp", gif: "gif", svg: "svg" };
const MIME_OF_FORMAT: Record<string, string> = { png: "image/png", jpeg: "image/jpeg", webp: "image/webp", gif: "image/gif", svg: "image/svg+xml" };
/** Enough base64 (a multiple of 4) to hold the 4,096 bytes mediaSniff reads for SVG. */
const SNIFF_BASE64_CHARS = 5464;

export async function generateWithOpenAI(requestId: string, apiKey: string, input: GenerationInput): Promise<GenerationOutput> {
  const parameters = input.parameters ?? {};
  const invalid = validateOpenAIImageParameters(input.model.id, parameters);
  if (invalid) return { success: false, statusCode: 400, errorCode: "invalid_parameters", error: invalid };
  if (typeof input.prompt !== "string" || !input.prompt.trim() || input.prompt.length > 32_000) {
    return { success: false, statusCode: 400, errorCode: "invalid_prompt", error: "OpenAI requires a prompt between 1 and 32,000 characters." };
  }

  const dynamicImages = input.dynamicInputs?.image;
  const markupValue = input.dynamicInputs?.[OPENAI_MARKUP_INPUT];
  const markupImage = Array.isArray(markupValue) ? markupValue.find(Boolean) : markupValue || undefined;
  // `input.images` holds every connected image, the markup overlay included. With a markup overlay the named
  // `image` socket decides the references (the first is the one the marks apply to) and the overlay is never one.
  const images = markupImage
    ? (dynamicImages ? (Array.isArray(dynamicImages) ? dynamicImages : [dynamicImages]) : input.images ?? []).filter(image => image !== markupImage)
    : input.images?.length ? input.images : dynamicImages ? (Array.isArray(dynamicImages) ? dynamicImages : [dynamicImages]) : [];
  if (!Array.isArray(images) || images.length > MAX_REFERENCE_IMAGES) {
    return { success: false, statusCode: 400, errorCode: "invalid_images", error: "OpenAI supports at most 16 reference images per request." };
  }

  // Everything a markup edit can get wrong is found here, before a request is made.
  let markup: { bytes: Uint8Array } | undefined;
  if (markupImage) {
    const fail = (error: string): GenerationOutput => ({ success: false, statusCode: 400, errorCode: "invalid_markup", error });
    if (!openAIImageSupportsMarkup(input.model.id)) return fail(validateOpenAIMarkup(input.model.id, { referenceCount: images.length, overlay: { width: 0, height: 0, bytes: 0, hasAlpha: true }, base: null })!);
    const overlay = decodeMarkupOverlay(markupImage);
    if ("error" in overlay) return fail(overlay.error);
    let firstBytes: Uint8Array | undefined;
    if (images.length) {
      try {
        firstBytes = referenceBlob(images[0]).bytes;
      } catch (error) {
        return { success: false, statusCode: 400, errorCode: "invalid_image", error: (error as Error).message };
      }
    }
    const problem = validateOpenAIMarkup(input.model.id, await markupFacts(overlay, images.length, firstBytes));
    if (problem) return fail(problem);
    markup = overlay;
  }

  const settings = openAIImageRequestSettings(input.model.id, parameters);
  const outputFormat = String(settings.output_format);

  const headers: Record<string, string> = { Authorization: `Bearer ${apiKey}` };
  let body: string | FormData;
  if (images.length) {
    const form = new FormData();
    form.append("model", input.model.id);
    form.append("prompt", input.prompt);
    for (const [key, value] of Object.entries(wireSettings(settings))) form.append(key, String(value));
    try {
      images.forEach((image, index) => {
        const { blob, extension } = referenceBlob(image);
        form.append("image[]", blob, `reference-${index + 1}.${extension}`);
      });
    } catch (error) {
      return { success: false, statusCode: 400, errorCode: "invalid_image", error: (error as Error).message };
    }
    if (markup) form.append(OPENAI_MARKUP_INPUT, new Blob([markup.bytes as BlobPart], { type: "image/png" }), "markup.png");
    body = form;
  } else {
    headers["Content-Type"] = "application/json";
    body = JSON.stringify({ model: input.model.id, prompt: input.prompt, ...nestedSvg(settings) });
  }

  const imageCount = Number(settings.n) || 1;
  const timeout = AbortSignal.timeout(Math.min(OPENAI_IMAGE_TIMEOUT_MS + OPENAI_EXTRA_IMAGE_TIMEOUT_MS * (imageCount - 1), OPENAI_MAX_TIMEOUT_MS));
  const signal = input.signal ? AbortSignal.any([input.signal, timeout]) : timeout;
  try {
    signal.throwIfAborted();
    console.log(`[API:${requestId}] OpenAI model=${input.model.id}, references=${images.length}, n=${String(settings.n)}`);
    const response = await fetchWithRetry(`${OPENAI_API_BASE}/${images.length ? "edits" : "generations"}`, { method: "POST", headers, body, signal }, { label: "OpenAI images" });
    if (!response.ok) return await upstreamError(response, input.model.name, outputFormat);
    const data: OpenAIImageResponse = await response.json();
    const entries = Array.isArray(data.data) ? data.data : [];
    // The first image decides the run; with n > 1 the others follow it in OpenAI's order (one that is empty is left out).
    const returned = entries.map(entry => entry?.b64_json).filter((value): value is string => typeof value === "string" && value.length > 0);
    if (returned.length === 0) return { success: false, error: "No image returned from OpenAI" };
    const outputs: NonNullable<GenerationOutput["outputs"]> = [];
    let format = "";
    for (const base64 of returned) {
      // What the bytes are decides the label: OpenAI's output_format field only names the intent.
      const head = decodeBase64(base64.slice(0, SNIFF_BASE64_CHARS));
      const sniffedExtension = head ? sniffExtension(head, "image") : null;
      const sniffed = sniffedExtension ? FORMAT_OF_EXTENSION[sniffedExtension] : undefined;
      const declared = data.output_format ?? outputFormat;
      if (outputFormat === "svg" || outputFormat === "gif") {
        if (sniffed !== outputFormat) {
          const got = sniffed ? sniffed.toUpperCase() : "unrecognised data";
          return { success: false, statusCode: 502, errorCode: "unexpected_output_format", error: `${input.model.name}: ${outputFormat.toUpperCase()} output was requested but OpenAI returned ${got}.` };
        }
      } else if (!sniffed && !["png", "jpeg", "webp"].includes(declared)) {
        return { success: false, statusCode: 502, error: "OpenAI returned an unsupported image format." };
      }
      // Unrecognisable bytes (a PNG/JPEG/WebP request only) keep the declared format, as before.
      const imageFormat = sniffed ?? declared;
      if (!format) format = imageFormat;
      outputs.push({ type: "image", data: `data:${MIME_OF_FORMAT[imageFormat] ?? `image/${imageFormat}`};base64,${base64}` });
    }
    // `usage` covers every image of the request, so the estimate below is the run's cost.
    const usage = getUsage(data);
    return {
      success: true,
      outputs,
      generation: {
        modelId: input.model.id,
        parameters: settings,
        size: data.size ?? (settings.size === "auto" ? undefined : String(settings.size)),
        quality: data.quality ?? String(settings.quality),
        background: data.background ?? String(settings.background),
        outputFormat: format as ImageGenerationMetadata["outputFormat"],
        usage,
        cost: estimateOpenAIGptImageCost(input.model.id, usage, format),
      },
    };
  } catch (error) {
    if (input.signal?.aborted) return { success: false, statusCode: 499, errorCode: "cancelled", error: "OpenAI generation cancelled." };
    if (timeout.aborted || (error as Error).name === "TimeoutError") return { success: false, statusCode: 504, errorCode: "timeout", error: "OpenAI generation timed out." };
    return { success: false, statusCode: 502, errorCode: "upstream_error", error: "Could not complete the OpenAI request. Please try again." };
  }
}
