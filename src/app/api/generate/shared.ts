/**
 * Shared helpers for the generate routes.
 *
 * This is a NON-route module (no HTTP handler exports) so that both
 * `route.ts` and `poll/route.ts` — and tests — can import shared logic
 * without shipping non-handler exports through a Next.js route file.
 */
import { NextResponse } from "next/server";
import type { GenerateResponse, ImageGenerationMetadata } from "@/types";
import { clearFalInputMappingCache as _clearFalInputMappingCache } from "./providers/fal";

/**
 * Re-exported so tests (and any caller) can reset fal's input-mapping cache
 * without importing from a route module.
 */
export const clearFalInputMappingCache = _clearFalInputMappingCache;

/**
 * Build the final NextResponse for a completed generation output.
 * Shared by the synchronous generate route and the async poll route.
 */
type MediaOutput = { type: string; data: string; url?: string };

/** An image output's payload: its data URL, or the URL a provider returned instead. */
function imagePayload(output: MediaOutput): string {
  return output.data || output.url || "";
}

/**
 * Same as `buildMediaResponse`, taking every output of the run. Video, audio
 * and 3D answers carry only the first output; an image answer carries all
 * image outputs in order as `images` (`image` stays the first, for older
 * clients). Pass the whole `result.outputs` array rather than `outputs[0]`.
 */
export function buildMediaResponse(output: MediaOutput | readonly MediaOutput[], generation?: ImageGenerationMetadata): NextResponse {
  const outputs: readonly MediaOutput[] = Array.isArray(output) ? output : [output as MediaOutput];
  const first = outputs[0] as MediaOutput;
  if (first.type !== "3d" && first.type !== "video" && first.type !== "audio") {
    const images = outputs
      .filter((o) => o.type !== "3d" && o.type !== "video" && o.type !== "audio")
      .map(imagePayload)
      .filter((image) => image.length > 0);
    return NextResponse.json<GenerateResponse>({
      success: true,
      image: images[0] ?? first.data,
      ...(images.length > 0 ? { images } : {}),
      ...(generation ? { generation } : {}),
      contentType: "image",
    });
  }
  return buildSingleMediaResponse(first);
}

function buildSingleMediaResponse(output: MediaOutput): NextResponse {
  if (output.type === "3d") {
    return NextResponse.json<GenerateResponse>({
      success: true,
      model3dUrl: output.url,
      contentType: "3d",
    });
  }

  if (output.type === "video") {
    const isLarge = !output.data && output.url;
    return NextResponse.json<GenerateResponse>({
      success: true,
      video: isLarge ? undefined : output.data,
      videoUrl: isLarge ? output.url : undefined,
      contentType: "video",
    });
  }

  if (output.type === "audio") {
    const isLarge = !output.data && output.url;
    return NextResponse.json<GenerateResponse>({
      success: true,
      audio: isLarge ? undefined : output.data,
      audioUrl: isLarge ? output.url : undefined,
      contentType: "audio",
    });
  }

  return buildMediaResponse(output);
}
