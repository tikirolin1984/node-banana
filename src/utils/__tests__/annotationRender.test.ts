import { describe, it, expect } from "vitest";
import {
  OPENAI_OVERLAY_MAX_PIXELS,
  binarizeMaskPixels,
  contributesToMask,
  dataUrlBytes,
  renderAnnotationLayers,
  type RenderCanvas,
  type RenderContext,
} from "../annotationRender";
import type {
  AnnotationShape,
  ArrowShape,
  CircleShape,
  FreehandShape,
  RectangleShape,
  TextShape,
} from "@/types/annotation";

interface Op {
  op: string;
  args: unknown[];
  fillStyle: unknown;
  strokeStyle: unknown;
  lineWidth: number;
  globalAlpha: number;
  /** Where the current transform puts the origin, and its scale. */
  tx: number;
  ty: number;
  sx: number;
  sy: number;
}

/** A 2D context that records what is drawn, tracking translate/scale/save/restore. */
function recordingCanvas(width: number, height: number, imageData?: Uint8ClampedArray) {
  const ops: Op[] = [];
  const put: Array<{ data: Uint8ClampedArray }> = [];
  const stack: Array<Record<string, unknown>> = [];
  const state: Record<string, unknown> = {
    fillStyle: "#000000",
    strokeStyle: "#000000",
    lineWidth: 1,
    globalAlpha: 1,
    lineCap: "butt",
    lineJoin: "miter",
    font: "",
    textBaseline: "alphabetic",
    textAlign: "left",
    tx: 0,
    ty: 0,
    sx: 1,
    sy: 1,
  };
  const record = (op: string, args: unknown[]) =>
    ops.push({
      op,
      args,
      fillStyle: state.fillStyle,
      strokeStyle: state.strokeStyle,
      lineWidth: state.lineWidth as number,
      globalAlpha: state.globalAlpha as number,
      tx: state.tx as number,
      ty: state.ty as number,
      sx: state.sx as number,
      sy: state.sy as number,
    });

  const ctx = new Proxy({} as Record<string, unknown>, {
    get(_t, prop: string) {
      if (prop in state) return state[prop];
      switch (prop) {
        case "save":
          return () => stack.push({ ...state });
        case "restore":
          return () => Object.assign(state, stack.pop());
        case "translate":
          return (x: number, y: number) => {
            state.tx = (state.tx as number) + x * (state.sx as number);
            state.ty = (state.ty as number) + y * (state.sy as number);
          };
        case "scale":
          return (x: number, y: number) => {
            state.sx = (state.sx as number) * x;
            state.sy = (state.sy as number) * y;
            record("scale", [x, y]);
          };
        case "measureText":
          return () => ({ fontBoundingBoxAscent: 20, fontBoundingBoxDescent: 6 });
        case "getImageData":
          return () => ({ data: imageData ?? new Uint8ClampedArray(width * height * 4) });
        case "putImageData":
          return (image: { data: Uint8ClampedArray }) => {
            put.push(image);
          };
        default:
          return (...args: unknown[]) => {
            record(prop, args);
          };
      }
    },
    set(_t, prop: string, value) {
      state[prop] = value;
      return true;
    },
  }) as unknown as RenderContext;

  const canvas: RenderCanvas & { ops: Op[]; put: typeof put; released: boolean } = {
    width,
    height,
    ops,
    put,
    released: false,
    getContext: () => ctx,
    toDataURL: () => `data:image/png;base64,${"A".repeat(8)}`,
  };
  return canvas;
}

function render(width: number, height: number, shapes: AnnotationShape[], opts: { space?: { width: number; height: number }; imageData?: Uint8ClampedArray } = {}) {
  const canvases: ReturnType<typeof recordingCanvas>[] = [];
  const layers = renderAnnotationLayers({
    width,
    height,
    shapes,
    space: opts.space,
    createCanvas: (w, h) => {
      const c = recordingCanvas(w, h, opts.imageData);
      canvases.push(c);
      return c;
    },
  });
  // Releasing zeroes width/height; remember what they were at creation instead.
  // Canvases come in creation order: overlay, a scratch one for group-alpha shapes (if any), mask
  return { layers, overlay: canvases[0], mask: canvases[canvases.length - 1], scratch: canvases.length > 2 ? canvases[1] : undefined, canvases };
}

const base = { id: "s", stroke: "#ef4444", strokeWidth: 4, opacity: 1 };
const rect = (over: Partial<RectangleShape> = {}): RectangleShape => ({ ...base, type: "rectangle", x: 10, y: 20, width: 100, height: 50, fill: null, ...over });
const circle = (over: Partial<CircleShape> = {}): CircleShape => ({ ...base, type: "circle", x: 200, y: 100, radiusX: 40, radiusY: 20, fill: null, ...over });
const arrow = (over: Partial<ArrowShape> = {}): ArrowShape => ({ ...base, type: "arrow", x: 5, y: 5, points: [0, 0, 50, 0], ...over });
const freehand = (over: Partial<FreehandShape> = {}): FreehandShape => ({ ...base, type: "freehand", x: 30, y: 30, points: [0, 0, 40, 0, 40, 40, 0, 40], ...over });
const text = (over: Partial<TextShape> = {}): TextShape => ({ ...base, type: "text", x: 60, y: 70, text: "fix this", fontSize: 24, fill: "#ef4444", ...over });

describe("renderAnnotationLayers", () => {
  it("makes both layers exactly the natural image size, not the display size", () => {
    const sizes: Array<[number, number]> = [];
    renderAnnotationLayers({
      width: 3840,
      height: 2160,
      shapes: [rect()],
      createCanvas: (w, h) => {
        sizes.push([w, h]);
        return recordingCanvas(w, h);
      },
    });
    expect(sizes).toEqual([
      [3840, 2160],
      [3840, 2160],
    ]);
  });

  it("returns PNG data URLs and the size", () => {
    const { layers } = render(640, 480, [rect()]);
    expect(layers.width).toBe(640);
    expect(layers.height).toBe(480);
    expect(layers.overlay.startsWith("data:image/png;base64,")).toBe(true);
    expect(layers.mask.startsWith("data:image/png;base64,")).toBe(true);
    expect(layers.warnings).toEqual([]);
  });

  it("rejects invalid sizes", () => {
    expect(() => renderAnnotationLayers({ width: 0, height: 10, shapes: [], createCanvas: (w, h) => recordingCanvas(w, h) })).toThrow();
    expect(() => renderAnnotationLayers({ width: NaN, height: 10, shapes: [], createCanvas: (w, h) => recordingCanvas(w, h) })).toThrow();
  });

  it("throws when the platform cannot make a canvas that large, rather than resizing", () => {
    expect(() =>
      renderAnnotationLayers({
        width: 100,
        height: 100,
        shapes: [],
        createCanvas: () => ({ width: 100, height: 100, getContext: () => null, toDataURL: () => "" }),
      }),
    ).toThrow(/canvas/);
  });

  it("warns, without resizing, when the overlay is beyond OpenAI's pixel limit", () => {
    const sizes: Array<[number, number]> = [];
    const layers = renderAnnotationLayers({
      width: 5000,
      height: 4000,
      shapes: [],
      createCanvas: (w, h) => {
        sizes.push([w, h]);
        return recordingCanvas(w, h);
      },
    });
    expect(5000 * 4000).toBeGreaterThan(OPENAI_OVERLAY_MAX_PIXELS);
    expect(layers.warnings).toHaveLength(1);
    expect(layers.warnings[0]).toMatch(/16777216/);
    expect(sizes).toEqual([
      [5000, 4000],
      [5000, 4000],
    ]);
  });

  it("with no shapes draws nothing on the overlay and only the black base on the mask", () => {
    const { overlay, mask } = render(64, 48, []);
    expect(overlay.ops.filter((o) => ["fill", "stroke", "fillText", "fillRect"].includes(o.op))).toEqual([]);
    const fills = mask.ops.filter((o) => o.op === "fillRect");
    expect(fills).toHaveLength(1);
    expect(fills[0].fillStyle).toBe("#000000");
    expect(fills[0].args).toEqual([0, 0, 64, 48]);
    expect(mask.ops.some((o) => o.op === "fill" || o.op === "stroke")).toBe(false);
  });

  describe("overlay", () => {
    it("never paints a background", () => {
      const { overlay } = render(200, 100, [rect({ fill: "#00ff00" })]);
      expect(overlay.ops.some((o) => o.op === "fillRect")).toBe(false);
    });

    it("draws an unfilled rectangle as a stroke only, with its colour, width and opacity", () => {
      const { overlay } = render(200, 100, [rect({ opacity: 0.5, strokeWidth: 8, stroke: "#3b82f6" })]);
      expect(overlay.ops.some((o) => o.op === "fill")).toBe(false);
      const stroke = overlay.ops.find((o) => o.op === "stroke")!;
      expect(stroke.strokeStyle).toBe("#3b82f6");
      expect(stroke.lineWidth).toBe(8);
      expect(stroke.globalAlpha).toBe(0.5);
      const r = overlay.ops.find((o) => o.op === "rect")!;
      expect(r.args).toEqual([0, 0, 100, 50]);
      expect([r.tx, r.ty]).toEqual([10, 20]);
    });

    it("composites a translucent filled-and-stroked shape as one group, as Konva does", () => {
      const { overlay, scratch } = render(400, 200, [rect({ fill: "#22c55e", opacity: 0.6 })]);
      // Drawn opaque on the scratch canvas (fill then stroke)...
      expect(scratch).toBeDefined();
      expect(scratch!.ops.filter((o) => o.op === "fill" || o.op === "stroke").map((o) => [o.op, o.globalAlpha])).toEqual([
        ["fill", 1],
        ["stroke", 1],
      ]);
      // ...then laid over the overlay once at the shape's opacity
      const group = overlay.ops.find((o) => o.op === "drawImage")!;
      expect(group.globalAlpha).toBe(0.6);
      expect(overlay.ops.some((o) => o.op === "fill" || o.op === "stroke")).toBe(false);
    });

    it("uses plain alpha when only a fill or only a stroke is drawn", () => {
      const { scratch, overlay } = render(400, 200, [rect({ opacity: 0.5 }), freehand({ opacity: 0.5 }), text({ opacity: 0.5 })]);
      expect(scratch).toBeUndefined();
      expect(overlay.ops.some((o) => o.op === "drawImage")).toBe(false);
    });

    it("fills a filled rectangle and circle with their own fill colour", () => {
      const { overlay } = render(400, 200, [rect({ fill: "#22c55e" }), circle({ fill: "#8b5cf6" })]);
      const fills = overlay.ops.filter((o) => o.op === "fill");
      expect(fills.map((f) => f.fillStyle)).toEqual(["#22c55e", "#8b5cf6"]);
    });

    it("draws a circle as an ellipse at its centre", () => {
      const { overlay } = render(400, 200, [circle()]);
      const arc = overlay.ops.find((o) => o.op === "arc")!;
      expect(arc.args).toEqual([0, 0, 40, 0, Math.PI * 2, false]);
      expect([arc.tx, arc.ty]).toEqual([200, 100]);
      expect(arc.sy / arc.sx).toBeCloseTo(20 / 40);
    });

    it("draws arrows with a filled head and text as text", () => {
      const { overlay } = render(400, 200, [arrow(), text()]);
      const fill = overlay.ops.find((o) => o.op === "fill")!;
      expect(fill.fillStyle).toBe("#ef4444");
      const label = overlay.ops.find((o) => o.op === "fillText")!;
      expect(label.args[0]).toBe("fix this");
      expect(label.fillStyle).toBe("#ef4444");
      expect([label.tx, label.ty]).toEqual([60, 70]);
    });

    it("draws freehand as an open round stroke, never filled", () => {
      const { overlay } = render(200, 200, [freehand()]);
      expect(overlay.ops.some((o) => o.op === "fill")).toBe(false);
      expect(overlay.ops.filter((o) => o.op === "lineTo")).toHaveLength(3);
      expect(overlay.ops.some((o) => o.op === "stroke")).toBe(true);
    });

    it("scales shapes from the drawing space to the natural size", () => {
      const { overlay, mask } = render(2000, 1000, [rect()], { space: { width: 1000, height: 500 } });
      const r = overlay.ops.find((o) => o.op === "rect")!;
      expect([r.sx, r.sy]).toEqual([2, 2]);
      // Translate is applied under the scale: the shape ends up at 2x its stored position.
      expect([r.tx, r.ty]).toEqual([20, 40]);
      const mr = mask.ops.find((o) => o.op === "rect")!;
      expect([mr.sx, mr.sy, mr.tx, mr.ty]).toEqual([2, 2, 20, 40]);
      // The black base still covers the whole natural-size canvas
      expect(mask.ops.find((o) => o.op === "fillRect")!.args).toEqual([0, 0, 2000, 1000]);
    });

    it("keeps shapes 1:1 by default (the editor stores image-pixel coordinates)", () => {
      const { overlay } = render(2000, 1000, [rect()]);
      const r = overlay.ops.find((o) => o.op === "rect")!;
      expect([r.sx, r.sy, r.tx, r.ty]).toEqual([1, 1, 10, 20]);
    });
  });

  describe("mask", () => {
    it("fills an unfilled rectangle and circle white", () => {
      const { mask } = render(400, 200, [rect(), circle()]);
      const fills = mask.ops.filter((o) => o.op === "fill");
      expect(fills).toHaveLength(2);
      expect(fills.every((f) => f.fillStyle === "#ffffff")).toBe(true);
    });

    it("fills a freehand loop white, closing it", () => {
      const { mask } = render(200, 200, [freehand()]);
      expect(mask.ops.filter((o) => o.op === "fill")).toHaveLength(1);
      expect(mask.ops.filter((o) => o.op === "closePath").length).toBeGreaterThan(0);
    });

    it("ignores arrows and text", () => {
      const { mask } = render(400, 200, [arrow(), text()]);
      expect(mask.ops.some((o) => o.op === "fill" || o.op === "fillText" || o.op === "stroke")).toBe(false);
      expect(contributesToMask(arrow())).toBe(false);
      expect(contributesToMask(text())).toBe(false);
      expect(contributesToMask(rect())).toBe(true);
      expect(contributesToMask(circle())).toBe(true);
      expect(contributesToMask(freehand())).toBe(true);
    });

    it("draws shapes opaque white whatever their colour or opacity", () => {
      const { mask } = render(400, 200, [rect({ stroke: "#000000", fill: "#ff0000", opacity: 0.3 })]);
      const fill = mask.ops.find((o) => o.op === "fill")!;
      expect(fill.fillStyle).toBe("#ffffff");
      expect(fill.globalAlpha).toBe(1);
    });

    it("skips fully transparent shapes", () => {
      const { mask } = render(400, 200, [rect({ opacity: 0 })]);
      expect(mask.ops.some((o) => o.op === "fill")).toBe(false);
    });

    it("snaps anti-aliased pixels to pure black/white and opaque before encoding", () => {
      const data = new Uint8ClampedArray([10, 10, 10, 255, 200, 200, 200, 255, 127, 127, 127, 128, 128, 128, 128, 0]);
      const { mask, overlay } = render(2, 2, [rect()], { imageData: data });
      expect(mask.put).toHaveLength(1);
      expect(Array.from(mask.put[0].data)).toEqual([0, 0, 0, 255, 255, 255, 255, 255, 0, 0, 0, 255, 255, 255, 255, 255]);
      expect(overlay.put).toHaveLength(0);
    });
  });
});

describe("binarizeMaskPixels", () => {
  it("thresholds at 128 and forces opaque", () => {
    const data = new Uint8ClampedArray([127, 0, 0, 10, 128, 0, 0, 0]);
    binarizeMaskPixels(data);
    expect(Array.from(data)).toEqual([0, 0, 0, 255, 255, 255, 255, 255]);
  });
});

describe("dataUrlBytes", () => {
  it("measures the decoded payload", () => {
    expect(dataUrlBytes("data:image/png;base64,QUJD")).toBe(3);
    expect(dataUrlBytes("data:image/png;base64,QUI=")).toBe(2);
    expect(dataUrlBytes("nope")).toBe(0);
  });
});
