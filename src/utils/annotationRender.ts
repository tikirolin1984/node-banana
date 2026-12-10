/**
 * Annotation layer renderer.
 *
 * Turns the shapes drawn in the annotation editor into two PNGs that are exactly
 * the source image's natural pixel size:
 *
 *  - overlay: transparent background, every shape drawn as the user drew it
 *    (same stroke, fill, colour, opacity, text). For markup-guided edits.
 *  - mask: opaque black, white where a shape encloses an area (rectangle, circle,
 *    freehand loop, filled or not). Arrows and text are ignored. Binary: every
 *    pixel is exactly black or white. For hard-mask edits.
 *
 * Coordinates: the editor draws shapes in the image's own pixel space (the
 * Konva stage's zoom/pan only changes how that space is shown; pointer positions
 * are inverted through the stage transform before a shape is stored), so shape
 * coordinates are natural-pixel coordinates and the default mapping is 1:1.
 * `space` lets a caller whose shapes live in a differently sized space say so;
 * shapes are then scaled by natural / space on each axis.
 *
 * The output is never resized: the canvas is created at the natural size and a
 * size a provider cannot take is reported in `warnings`, not worked around.
 *
 * Drawing follows Konva's own shape code (Rect, Ellipse, Arrow, Line, Text) so
 * the overlay matches what the editor shows and what the flattened image has.
 */

import type {
  AnnotationShape,
  ArrowShape,
  CircleShape,
  FreehandShape,
  RectangleShape,
  TextShape,
} from "@/types/annotation";

/** OpenAI image edits: the overlay may have at most this many pixels... */
export const OPENAI_OVERLAY_MAX_PIXELS = 16_777_216;
/** ...and be at most this many bytes. */
export const OPENAI_OVERLAY_MAX_BYTES = 50 * 1024 * 1024;

/** Konva's Arrow defaults (the editor leaves them unset). */
const ARROW_POINTER_LENGTH = 10;
const ARROW_POINTER_WIDTH = 10;
/** Konva.Text defaults. */
const TEXT_FONT_FAMILY = "Arial";

/** The subset of the 2D context the renderer uses. */
export type RenderContext = Pick<
  CanvasRenderingContext2D,
  | "save"
  | "restore"
  | "beginPath"
  | "closePath"
  | "moveTo"
  | "lineTo"
  | "rect"
  | "arc"
  | "fill"
  | "stroke"
  | "fillRect"
  | "clearRect"
  | "drawImage"
  | "fillText"
  | "measureText"
  | "translate"
  | "rotate"
  | "scale"
> & {
  fillStyle: CanvasRenderingContext2D["fillStyle"];
  strokeStyle: CanvasRenderingContext2D["strokeStyle"];
  lineWidth: number;
  lineCap: CanvasLineCap;
  lineJoin: CanvasLineJoin;
  globalAlpha: number;
  font: string;
  textBaseline: CanvasTextBaseline;
  textAlign: CanvasTextAlign;
  getImageData?: CanvasRenderingContext2D["getImageData"];
  putImageData?: CanvasRenderingContext2D["putImageData"];
};

export interface RenderCanvas {
  width: number;
  height: number;
  getContext(type: "2d"): RenderContext | null;
  toDataURL(type?: string): string;
}

export interface AnnotationRenderOptions {
  /** The source image's natural pixel size: the size of both outputs. */
  width: number;
  height: number;
  shapes: readonly AnnotationShape[];
  /** Size of the space the shapes were drawn in. Defaults to width x height. */
  space?: { width: number; height: number };
  /** Canvas factory; defaults to a DOM canvas. */
  createCanvas?: (width: number, height: number) => RenderCanvas;
}

export interface AnnotationLayers {
  width: number;
  height: number;
  /** PNG data URL: transparent, only the drawn marks. */
  overlay: string;
  /** PNG data URL: opaque black, white inside filled areas. */
  mask: string;
  /** Approximate size of the overlay PNG in bytes. */
  overlayBytes: number;
  /** Provider limits the outputs exceed. Informational: nothing is resized. */
  warnings: string[];
}

/** Shapes that enclose an area and so appear in the mask. */
export function contributesToMask(shape: AnnotationShape): boolean {
  if (!(shape.opacity > 0)) return false;
  return shape.type === "rectangle" || shape.type === "circle" || shape.type === "freehand";
}

function domCanvas(width: number, height: number): RenderCanvas {
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  return canvas as unknown as RenderCanvas;
}

function assertSize(width: number, height: number): void {
  if (!Number.isFinite(width) || !Number.isFinite(height) || width < 1 || height < 1) {
    throw new Error(`Invalid image size ${width}x${height} for annotation layers`);
  }
}

/** Byte size of a base64 data URL's payload. */
export function dataUrlBytes(dataUrl: string): number {
  const comma = dataUrl.indexOf(",");
  if (comma < 0) return 0;
  const b64 = dataUrl.slice(comma + 1);
  const padding = b64.endsWith("==") ? 2 : b64.endsWith("=") ? 1 : 0;
  return Math.max(0, Math.floor((b64.length * 3) / 4) - padding);
}

// ---------------------------------------------------------------------------
// Overlay
// ---------------------------------------------------------------------------

function applyStroke(ctx: RenderContext, shape: AnnotationShape): void {
  if (!shape.stroke || !(shape.strokeWidth > 0)) return;
  ctx.strokeStyle = shape.stroke;
  ctx.lineWidth = shape.strokeWidth;
  ctx.stroke();
}

function drawArrowhead(ctx: RenderContext, shape: ArrowShape): void {
  const points = shape.points;
  const n = points.length;
  if (n < 4) return;
  const dx = points[n - 2] - points[n - 4];
  const dy = points[n - 1] - points[n - 3];
  const radians = (Math.atan2(dy, dx) + Math.PI * 2) % (Math.PI * 2);
  ctx.save();
  ctx.beginPath();
  ctx.translate(points[n - 2], points[n - 1]);
  ctx.rotate(radians);
  ctx.moveTo(0, 0);
  ctx.lineTo(-ARROW_POINTER_LENGTH, ARROW_POINTER_WIDTH / 2);
  ctx.lineTo(-ARROW_POINTER_LENGTH, -ARROW_POINTER_WIDTH / 2);
  ctx.closePath();
  ctx.restore();
}

function traceLine(ctx: RenderContext, points: number[]): void {
  ctx.beginPath();
  if (points.length < 2) return;
  ctx.moveTo(points[0], points[1]);
  for (let i = 2; i + 1 < points.length; i += 2) ctx.lineTo(points[i], points[i + 1]);
}

function traceEllipse(ctx: RenderContext, rx: number, ry: number): void {
  ctx.beginPath();
  ctx.save();
  if (rx !== ry && rx !== 0) ctx.scale(1, ry / rx);
  ctx.arc(0, 0, Math.abs(rx), 0, Math.PI * 2, false);
  ctx.restore();
  ctx.closePath();
}

/** Draw one shape the way the editor (Konva) draws it. */
export function drawShape(ctx: RenderContext, shape: AnnotationShape): void {
  ctx.save();
  ctx.globalAlpha = Number.isFinite(shape.opacity) ? shape.opacity : 1;
  ctx.translate(shape.x, shape.y);
  switch (shape.type) {
    case "rectangle": {
      const s = shape as RectangleShape;
      ctx.beginPath();
      ctx.rect(0, 0, s.width, s.height);
      ctx.closePath();
      if (s.fill) {
        ctx.fillStyle = s.fill;
        ctx.fill();
      }
      applyStroke(ctx, s);
      break;
    }
    case "circle": {
      const s = shape as CircleShape;
      traceEllipse(ctx, s.radiusX, s.radiusY);
      if (s.fill) {
        ctx.fillStyle = s.fill;
        ctx.fill();
      }
      applyStroke(ctx, s);
      break;
    }
    case "arrow": {
      const s = shape as ArrowShape;
      traceLine(ctx, s.points);
      applyStroke(ctx, s);
      drawArrowhead(ctx, s);
      // The pointer is filled with the stroke colour and outlined by it.
      ctx.fillStyle = s.stroke;
      ctx.fill();
      applyStroke(ctx, s);
      break;
    }
    case "freehand": {
      const s = shape as FreehandShape;
      ctx.lineCap = "round";
      ctx.lineJoin = "round";
      traceLine(ctx, s.points);
      applyStroke(ctx, s);
      break;
    }
    case "text": {
      const s = shape as TextShape;
      if (!s.text) break;
      const fontSize = s.fontSize;
      ctx.font = `normal normal ${fontSize}px ${TEXT_FONT_FAMILY}`;
      ctx.textAlign = "left";
      ctx.textBaseline = "alphabetic";
      ctx.fillStyle = s.fill;
      // Konva (non-legacy) centres each line's box on the font's ascent/descent.
      const metrics = ctx.measureText("M") as TextMetrics;
      const ascent = metrics.fontBoundingBoxAscent ?? metrics.actualBoundingBoxAscent ?? fontSize * 0.8;
      const descent = metrics.fontBoundingBoxDescent ?? metrics.actualBoundingBoxDescent ?? fontSize * 0.2;
      const translateY = (ascent - descent) / 2 + fontSize / 2;
      s.text.split("\n").forEach((line, i) => {
        ctx.fillText(line, 0, translateY + i * fontSize);
      });
      break;
    }
  }
  ctx.restore();
}

/**
 * Konva paints a translucent shape that has both a fill and a stroke (and an
 * arrow always has both) as one group, so where the stroke overlaps the fill
 * the shape is not darkened twice. Plain canvas alpha would.
 */
function needsGroupAlpha(shape: AnnotationShape): boolean {
  if (!(shape.opacity > 0 && shape.opacity < 1)) return false;
  if (!shape.stroke || !(shape.strokeWidth > 0)) return false;
  if (shape.type === "arrow") return true;
  return (shape.type === "rectangle" || shape.type === "circle") && Boolean(shape.fill);
}

/**
 * Draw all shapes, scaled from the drawing space to the canvas. `scratch`
 * supplies (lazily) a same-size canvas for the group-alpha shapes above; without
 * one they are drawn directly.
 */
export function drawOverlay(
  ctx: RenderContext,
  shapes: readonly AnnotationShape[],
  scaleX = 1,
  scaleY = 1,
  scratch?: () => RenderCanvas | null,
): void {
  const scale = scaleX !== 1 || scaleY !== 1;
  for (const shape of shapes) {
    const layer = needsGroupAlpha(shape) ? scratch?.() : null;
    const layerCtx = layer?.getContext("2d") ?? null;
    if (layer && layerCtx) {
      layerCtx.save();
      layerCtx.clearRect(0, 0, layer.width, layer.height);
      if (scale) layerCtx.scale(scaleX, scaleY);
      drawShape(layerCtx, { ...shape, opacity: 1 });
      layerCtx.restore();
      ctx.save();
      ctx.globalAlpha = shape.opacity;
      ctx.drawImage(layer as unknown as CanvasImageSource, 0, 0);
      ctx.restore();
      continue;
    }
    ctx.save();
    if (scale) ctx.scale(scaleX, scaleY);
    drawShape(ctx, shape);
    ctx.restore();
  }
}

// ---------------------------------------------------------------------------
// Mask
// ---------------------------------------------------------------------------

/** Trace the shape's footprint and fill it white (stroke included, as it is on the overlay). */
function drawMaskShape(ctx: RenderContext, shape: AnnotationShape): void {
  if (!contributesToMask(shape)) return;
  ctx.save();
  ctx.translate(shape.x, shape.y);
  ctx.fillStyle = "#ffffff";
  ctx.strokeStyle = "#ffffff";
  ctx.lineWidth = Math.max(0, shape.strokeWidth || 0);
  ctx.lineCap = "round";
  ctx.lineJoin = "round";
  if (shape.type === "rectangle") {
    const s = shape as RectangleShape;
    ctx.beginPath();
    ctx.rect(0, 0, s.width, s.height);
    ctx.closePath();
  } else if (shape.type === "circle") {
    const s = shape as CircleShape;
    traceEllipse(ctx, s.radiusX, s.radiusY);
  } else if (shape.type === "freehand") {
    const s = shape as FreehandShape;
    traceLine(ctx, s.points);
    // A stroke drawn without lifting the pen is a loop: close it.
    if (s.points.length >= 6) ctx.closePath();
  }
  ctx.fill();
  if (ctx.lineWidth > 0) ctx.stroke();
  ctx.restore();
}

/** Opaque black, white inside every shape that encloses an area. */
export function drawMask(
  ctx: RenderContext,
  shapes: readonly AnnotationShape[],
  width: number,
  height: number,
  scaleX = 1,
  scaleY = 1,
): void {
  ctx.save();
  ctx.globalAlpha = 1;
  ctx.fillStyle = "#000000";
  ctx.fillRect(0, 0, width, height);
  if (scaleX !== 1 || scaleY !== 1) ctx.scale(scaleX, scaleY);
  for (const shape of shapes) drawMaskShape(ctx, shape);
  ctx.restore();
}

/**
 * Snap every pixel to pure black or pure white and fully opaque. Anti-aliased
 * edges would otherwise leave greys, and a mask is binary.
 */
export function binarizeMaskPixels(data: Uint8ClampedArray): void {
  for (let i = 0; i < data.length; i += 4) {
    const v = data[i] >= 128 ? 255 : 0;
    data[i] = v;
    data[i + 1] = v;
    data[i + 2] = v;
    data[i + 3] = 255;
  }
}

function binarizeCanvas(ctx: RenderContext, width: number, height: number): void {
  if (!ctx.getImageData || !ctx.putImageData) return;
  const image = ctx.getImageData(0, 0, width, height);
  binarizeMaskPixels(image.data);
  ctx.putImageData(image, 0, 0);
}

// ---------------------------------------------------------------------------
// Entry points
// ---------------------------------------------------------------------------

function release(canvas: RenderCanvas): void {
  // Frees the backing store of large canvases right away.
  canvas.width = 0;
  canvas.height = 0;
}

/**
 * Render the overlay and mask for an image of `width` x `height` natural pixels.
 * Throws when the size is invalid or the platform cannot make a canvas that large.
 */
export function renderAnnotationLayers(options: AnnotationRenderOptions): AnnotationLayers {
  const width = Math.round(options.width);
  const height = Math.round(options.height);
  assertSize(width, height);
  const space = options.space ?? { width, height };
  assertSize(space.width, space.height);
  const scaleX = width / space.width;
  const scaleY = height / space.height;
  const create = options.createCanvas ?? domCanvas;

  const overlayCanvas = create(width, height);
  const overlayCtx = overlayCanvas.getContext("2d");
  if (!overlayCtx) throw new Error(`Cannot create a ${width}x${height} canvas for the annotation overlay`);
  let scratchCanvas: RenderCanvas | null = null;
  drawOverlay(overlayCtx, options.shapes, scaleX, scaleY, () => (scratchCanvas ??= create(width, height)));
  const overlay = overlayCanvas.toDataURL("image/png");
  release(overlayCanvas);
  if (scratchCanvas) release(scratchCanvas);

  const maskCanvas = create(width, height);
  const maskCtx = maskCanvas.getContext("2d");
  if (!maskCtx) throw new Error(`Cannot create a ${width}x${height} canvas for the annotation mask`);
  drawMask(maskCtx, options.shapes, width, height, scaleX, scaleY);
  binarizeCanvas(maskCtx, width, height);
  const mask = maskCanvas.toDataURL("image/png");
  release(maskCanvas);

  const overlayBytes = dataUrlBytes(overlay);
  const warnings: string[] = [];
  if (width * height > OPENAI_OVERLAY_MAX_PIXELS) {
    warnings.push(
      `Overlay is ${width}x${height} (${width * height} px); OpenAI accepts at most ${OPENAI_OVERLAY_MAX_PIXELS} px.`,
    );
  }
  if (overlayBytes > OPENAI_OVERLAY_MAX_BYTES) {
    warnings.push(`Overlay PNG is ${overlayBytes} bytes; OpenAI accepts at most ${OPENAI_OVERLAY_MAX_BYTES}.`);
  }
  return { width, height, overlay, mask, overlayBytes, warnings };
}

/** Whether this environment can decode and draw images (a browser or Electron renderer). */
export function canRenderAnnotationLayers(): boolean {
  if (typeof document === "undefined" || typeof Image === "undefined") return false;
  // jsdom has no image decoding: an Image never loads there.
  if (typeof navigator !== "undefined" && /jsdom/i.test(navigator.userAgent)) return false;
  return true;
}

function loadImage(src: string, timeoutMs: number): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    const timer = setTimeout(() => reject(new Error("Timed out loading the image")), timeoutMs);
    img.onload = () => {
      clearTimeout(timer);
      resolve(img);
    };
    img.onerror = () => {
      clearTimeout(timer);
      reject(new Error("Could not load the image"));
    };
    img.src = src;
  });
}

/**
 * Decode `imageSrc` for its natural size and render the layers for `shapes`.
 * Resolves to null when this environment cannot render or rendering fails
 * (the caller keeps whatever layers it had); failures are logged, not thrown.
 */
export async function renderAnnotationLayersForImage(
  imageSrc: string,
  shapes: readonly AnnotationShape[],
): Promise<AnnotationLayers | null> {
  if (!canRenderAnnotationLayers()) return null;
  try {
    const img = await loadImage(imageSrc, 15_000);
    const width = img.naturalWidth || img.width;
    const height = img.naturalHeight || img.height;
    return renderAnnotationLayers({ width, height, shapes });
  } catch (err) {
    console.warn("[annotation] Could not render overlay/mask:", err instanceof Error ? err.message : err);
    return null;
  }
}
