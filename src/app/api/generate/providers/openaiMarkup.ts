/**
 * Reading what a markup edit needs from image bytes: the overlay's PNG header
 * (size, alpha) and the first image's pixel size after orientation. Server only
 * (sharp decodes the JPEG/WebP headers); no request leaves this module.
 */
import { decodeBase64, parseDataUrl } from "@/utils/dataUrl";
import { sniffExtension } from "@/utils/mediaSniff";
import type { OpenAIMarkupFacts } from "@/lib/providers/openaiImages";

const PNG_SIGNATURE_LENGTH = 8;

function uint32be(bytes: Uint8Array, offset: number): number {
  return ((bytes[offset] << 24) >>> 0) + (bytes[offset + 1] << 16) + (bytes[offset + 2] << 8) + bytes[offset + 3];
}

export interface PngInfo { width: number; height: number; hasAlpha: boolean }

/**
 * Size and alpha of a PNG from its chunks: IHDR gives the size and colour type
 * (grey+alpha 4 and RGBA 6 carry alpha); palette, grey and RGB images carry it
 * only through a tRNS chunk, which must come before the pixel data. Null when
 * the bytes are not a well-formed PNG start.
 */
export function readPngInfo(bytes: Uint8Array): PngInfo | null {
  if (bytes.length < 33 || bytes[0] !== 0x89 || bytes[1] !== 0x50 || bytes[2] !== 0x4e || bytes[3] !== 0x47) return null;
  const chunkType = (offset: number) => String.fromCharCode(bytes[offset + 4], bytes[offset + 5], bytes[offset + 6], bytes[offset + 7]);
  if (chunkType(PNG_SIGNATURE_LENGTH) !== "IHDR") return null;
  const width = uint32be(bytes, 16);
  const height = uint32be(bytes, 20);
  if (!width || !height) return null;
  const colorType = bytes[25];
  let hasAlpha = colorType === 4 || colorType === 6;
  for (let offset = PNG_SIGNATURE_LENGTH; !hasAlpha && offset + 12 <= bytes.length;) {
    const type = chunkType(offset);
    if (type === "tRNS") hasAlpha = true;
    if (type === "IDAT" || type === "IEND") break;
    offset += 12 + uint32be(bytes, offset);
  }
  return { width, height, hasAlpha };
}

type SharpFactory = (input: Uint8Array) => { metadata(): Promise<{ width?: number; height?: number; orientation?: number }> };
let sharpModule: Promise<SharpFactory | null> | null = null;

function loadSharp(): Promise<SharpFactory | null> {
  sharpModule ??= import("sharp")
    .then((module) => ((module as unknown as { default?: SharpFactory }).default ?? (module as unknown as SharpFactory)))
    .catch(() => null);
  return sharpModule;
}

/** Pixel size of a PNG, JPEG or WebP as it displays (EXIF orientation 5-8 swaps the sides); null when it cannot be read. */
export async function readImageSize(bytes: Uint8Array): Promise<{ width: number; height: number } | null> {
  if (sniffExtension(bytes, "image") === "png") {
    const png = readPngInfo(bytes);
    if (png) return { width: png.width, height: png.height };
  }
  const sharp = await loadSharp();
  if (!sharp) return null;
  try {
    const { width, height, orientation } = await sharp(bytes).metadata();
    if (!width || !height) return null;
    return orientation && orientation >= 5 ? { width: height, height: width } : { width, height };
  } catch {
    return null;
  }
}

/** The bytes of a markup overlay value (data: URL or raw base64), or an error naming the problem. */
export function decodeMarkupOverlay(value: unknown): { bytes: Uint8Array; png: PngInfo } | { error: string } {
  if (typeof value !== "string" || /^https?:/i.test(value)) {
    return { error: "The markup overlay must contain image data. Wire the Annotation node's Overlay output into the Markup socket." };
  }
  const decoded = value.slice(0, 5).toLowerCase() === "data:" ? parseDataUrl(value)?.bytes : decodeBase64(value);
  if (!decoded?.length) return { error: "The markup overlay must be a base64-encoded PNG with transparency." };
  const kind = sniffExtension(decoded, "image");
  const png = kind === "png" ? readPngInfo(decoded) : null;
  if (!png) {
    return { error: `The markup overlay must be a PNG with transparency${kind ? `, but this one is ${kind === "jpg" ? "JPEG" : kind.toUpperCase()}` : ""}. Use the Annotation node's Overlay output.` };
  }
  return { bytes: decoded, png };
}

/** The facts validateOpenAIMarkup needs, from the decoded overlay and the first reference image's bytes. */
export async function markupFacts(overlay: { bytes: Uint8Array; png: PngInfo }, referenceCount: number, firstImage: Uint8Array | undefined): Promise<OpenAIMarkupFacts> {
  return {
    referenceCount,
    overlay: { width: overlay.png.width, height: overlay.png.height, bytes: overlay.bytes.length, hasAlpha: overlay.png.hasAlpha },
    base: firstImage ? await readImageSize(firstImage) : null,
  };
}
