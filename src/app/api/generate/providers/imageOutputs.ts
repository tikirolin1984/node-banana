/**
 * Shared by the providers that can answer one request with several images
 * (Replicate, fal, WaveSpeed, Kie): the content type of a fetched output and
 * the download of the images after the first.
 *
 * The first output decides the run, as it always has; the providers fetch it
 * with their own code. Every later image comes through `fetchMoreImages`:
 * one that cannot be fetched is left out and logged, never fails the run.
 */

import type { GenerationOutput } from "@/lib/providers/types";
import { validateMediaUrl } from "@/utils/urlValidation";
import { kindOfExtension, mimeOfExtension, sniffExtension } from "@/utils/mediaSniff";

/** Bounds a runaway list; the app shows at most 16 images of a run (MAX_GENERATED_IMAGES). */
export const MAX_OUTPUTS = 16;

const MAX_IMAGE_BYTES = 500 * 1024 * 1024;

type Output = NonNullable<GenerationOutput["outputs"]>[number];

/**
 * The MIME type of a fetched output. The response header is used when it names
 * concrete media and the bytes do not contradict it (a header of image/png on a
 * GIF, or image/jpg, is corrected); a missing or generic header
 * (application/octet-stream, text/xml) is replaced by what the bytes, then the
 * URL's extension, say, so SVG and GIF results keep their type. Without any
 * evidence it stays image/png, as before.
 */
export function outputContentType(header: string | null, bytes: Uint8Array, mediaUrl: string): string {
  const declared = (header || "").split(";")[0].trim().toLowerCase();
  const concrete = declared.startsWith("audio/") || declared.startsWith("video/") || declared.startsWith("image/");
  const sniffed = sniffExtension(bytes);
  const sniffedMime = sniffed ? mimeOfExtension(sniffed) : null;
  if (concrete) {
    // Only a still-image header is second-guessed: a video/audio container's family is ambiguous (mp4 vs m4a)
    if (declared.startsWith("image/") && sniffed && kindOfExtension(sniffed) === "image" && sniffedMime && sniffedMime !== declared) return sniffedMime;
    return header!;
  }
  if (sniffedMime) return sniffedMime;
  let extension: string | undefined;
  try {
    extension = /\.([a-z0-9]{2,5})$/i.exec(new URL(mediaUrl).pathname)?.[1]?.toLowerCase();
  } catch {
    // validateMediaUrl already accepted it; an odd URL just has no extension to read.
  }
  const fromUrl = extension === "jpeg" ? mimeOfExtension("jpg") : extension ? mimeOfExtension(extension) : null;
  return fromUrl || header || "image/png";
}

/** The URLs a provider listed, de-duplicated and limited to the run's cap. */
export function limitOutputUrls(urls: readonly unknown[]): string[] {
  const seen = new Set<string>();
  for (const url of urls) {
    if (typeof url === "string" && url) seen.add(url);
  }
  return [...seen].slice(0, MAX_OUTPUTS);
}

/** One image URL as an output, or null (with the reason logged) when it is not a fetchable image. */
async function fetchImage(requestId: string, mediaUrl: string): Promise<Output | null> {
  const check = validateMediaUrl(mediaUrl);
  if (!check.valid) {
    console.warn(`[API:${requestId}] Extra output skipped: invalid media URL (${check.error})`);
    return null;
  }
  try {
    const response = await fetch(mediaUrl);
    if (!response.ok) {
      console.warn(`[API:${requestId}] Extra output skipped: HTTP ${response.status}`);
      return null;
    }
    const declaredLength = parseInt(response.headers.get("content-length") || "0", 10);
    if (declaredLength > MAX_IMAGE_BYTES) {
      console.warn(`[API:${requestId}] Extra output skipped: ${(declaredLength / (1024 * 1024)).toFixed(0)}MB is over the limit`);
      return null;
    }
    const buffer = await response.arrayBuffer();
    if (buffer.byteLength > MAX_IMAGE_BYTES) {
      console.warn(`[API:${requestId}] Extra output skipped: ${(buffer.byteLength / (1024 * 1024)).toFixed(0)}MB is over the limit`);
      return null;
    }
    const bytes = new Uint8Array(buffer);
    const contentType = outputContentType(response.headers.get("content-type"), bytes, mediaUrl);
    // Only still images join a run's images; a video or audio answer is not one of "N images".
    if (!contentType.startsWith("image/")) {
      console.warn(`[API:${requestId}] Extra output skipped: ${contentType} is not an image`);
      return null;
    }
    return { type: "image", data: `data:${contentType};base64,${Buffer.from(buffer).toString("base64")}`, url: mediaUrl };
  } catch (error) {
    console.warn(`[API:${requestId}] Extra output skipped: ${error instanceof Error ? error.message : String(error)}`);
    return null;
  }
}

/**
 * The images after the first, in the provider's order, as outputs (those that
 * could not be fetched are left out). Fetched side by side.
 */
export async function fetchMoreImages(requestId: string, urls: readonly unknown[]): Promise<Output[]> {
  const rest = limitOutputUrls(urls).slice(1);
  if (rest.length === 0) return [];
  const fetched = await Promise.all(rest.map((url) => fetchImage(requestId, url)));
  return fetched.filter((entry): entry is Output => entry !== null);
}

/**
 * A successful single-output answer widened with the run's other images.
 * Only an image answer is widened: a video, audio or 3D result keeps its one output.
 */
export async function withMoreImages(requestId: string, answer: GenerationOutput, urls: readonly unknown[]): Promise<GenerationOutput> {
  if (!answer.success || answer.outputs?.length !== 1 || answer.outputs[0].type !== "image") return answer;
  const more = await fetchMoreImages(requestId, urls);
  return more.length ? { ...answer, outputs: [...answer.outputs, ...more] } : answer;
}
