// @vitest-environment node
/**
 * Mask editing end to end, minus the network: a mask connected to the Generate
 * Image node's `image-1` socket (an Annotation node's Mask output) reaches the
 * provider as dynamicInputs.mask and is NOT sent a second time as a reference.
 */
import sharp from "sharp";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { WorkflowEdge, WorkflowNode } from "@/types";
import { getConnectedInputsPure, nodeReadinessPure } from "@/store/utils/connectedInputs";
import { NB3_INPUT_SCHEMA } from "@/lib/providers/nanoBanana3";
import { generateWithGeminiNb3 } from "@/app/api/generate/providers/gemini-nb3";
import { generateImageInputSockets } from "@/components/nodes/ui/imageSockets";

const mockFetch = vi.fn();

vi.mock("@/app/api/generate/providers/longRequest", () => ({
  postJsonLong: (url: string, init: { headers: Record<string, string>; body: string; signal?: AbortSignal }) =>
    fetch(url, { method: "POST", headers: init.headers, body: init.body, signal: init.signal }),
}));
const node = (id: string, type: string, data: Record<string, unknown>) => ({ id, type, position: { x: 0, y: 0 }, data }) as WorkflowNode;
const edge = (source: string, sourceHandle: string, target: string, targetHandle: string) =>
  ({ id: `${source}-${sourceHandle}-${target}-${targetHandle}`, source, sourceHandle, target, targetHandle }) as WorkflowEdge;

async function dataUrl(width: number, height: number, background: string): Promise<string> {
  const buffer = await sharp({ create: { width, height, channels: 3, background } }).png().toBuffer();
  return `data:image/png;base64,${buffer.toString("base64")}`;
}

beforeEach(() => {
  mockFetch.mockReset();
  vi.stubGlobal("fetch", mockFetch);
  vi.spyOn(console, "log").mockImplementation(() => undefined);
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("Nano Banana 3 sockets and mask routing", () => {
  it("shows Image and Mask sockets (image, image-1) plus the prompt", () => {
    const sockets = generateImageInputSockets(
      NB3_INPUT_SCHEMA,
      "gemini",
      { id: "text", type: "text", label: "Prompt" },
      [{ id: "image", type: "image", label: "Image" }],
    );
    expect(sockets.map((s) => [s.id, s.label, s.schemaName])).toEqual([
      ["image", "Image", "image"],
      ["image-1", "Mask", "mask"],
      ["text", "Prompt", undefined],
    ]);
  });

  it("delivers the mask from image-1 as dynamicInputs.mask and the base from image", async () => {
    const base = await dataUrl(640, 480, "#224466");
    const mask = await dataUrl(640, 480, "#ffffff");
    const nodes = [
      node("src", "imageInput", { image: base }),
      node("ann", "annotation", { outputImage: base, maskImage: mask, overlayImage: "data:image/png;base64,OVER" }),
      node("gen", "nanoBanana", { inputSchema: NB3_INPUT_SCHEMA, selectedModel: { provider: "gemini", modelId: "nano-banana-3" }, parameters: {} }),
    ];
    const edges = [edge("src", "image", "gen", "image"), edge("ann", "mask", "gen", "image-1")];
    const connected = getConnectedInputsPure("gen", nodes, edges);
    // The top-level list holds both (the contract of the named-socket plumbing)...
    expect(connected.images).toEqual([base, mask]);
    // ...and the named slots keep them apart.
    expect(connected.dynamicInputs.image).toBe(base);
    expect(connected.dynamicInputs.mask).toBe(mask);

    mockFetch.mockResolvedValue(
      new Response(JSON.stringify({ status: "completed", steps: [{ type: "model_output", content: [{ type: "image", data: "RURJVEVE", mime_type: "image/png" }] }] })),
    );
    const result = await generateWithGeminiNb3({
      apiKey: "k",
      prompt: "Turn the masked mug terracotta",
      images: connected.images,
      dynamicInputs: connected.dynamicInputs,
      parameters: { resolution: "2K" },
    });
    expect(result.success).toBe(true);
    const body = JSON.parse(mockFetch.mock.calls[0][1].body as string);
    const parts = body.input as Array<Record<string, any>>;
    expect(parts.map((p) => p.type)).toEqual(["image", "image", "text"]);
    expect(parts[0].annotations[0].reference_type).toBe("base_image");
    expect(parts[1].annotations[0].reference_type).toBe("mask");
    expect(parts[0].data).toBe(base.split(",")[1]);
    expect(parts[1].data).toBe(mask.split(",")[1]);
    // the mask appears exactly once
    expect(parts.filter((p) => p.data === mask.split(",")[1])).toHaveLength(1);
  });

  it("a mask of the wrong size is refused before any request", async () => {
    const base = await dataUrl(640, 480, "#224466");
    const mask = await dataUrl(320, 240, "#ffffff");
    const nodes = [
      node("src", "imageInput", { image: base }),
      node("ann", "annotation", { outputImage: base, maskImage: mask }),
      node("gen", "nanoBanana", { inputSchema: NB3_INPUT_SCHEMA }),
    ];
    const connected = getConnectedInputsPure("gen", nodes, [edge("src", "image", "gen", "image"), edge("ann", "mask", "gen", "image-1")]);
    const result = await generateWithGeminiNb3({ apiKey: "k", prompt: "edit", images: connected.images, dynamicInputs: connected.dynamicInputs, parameters: {} });
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/320x240/);
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("several images on the Image socket stay in connection order, as references", async () => {
    const [a, b, c] = await Promise.all([dataUrl(64, 64, "#ff0000"), dataUrl(64, 64, "#00ff00"), dataUrl(64, 64, "#0000ff")]);
    const nodes = [
      node("a", "imageInput", { image: a }),
      node("b", "imageInput", { image: b }),
      node("c", "imageInput", { image: c }),
      node("gen", "nanoBanana", { inputSchema: NB3_INPUT_SCHEMA }),
    ];
    const connected = getConnectedInputsPure("gen", nodes, [edge("a", "image", "gen", "image"), edge("b", "image", "gen", "image"), edge("c", "image", "gen", "image")]);
    mockFetch.mockResolvedValue(new Response(JSON.stringify({ status: "completed", steps: [{ type: "model_output", content: [{ type: "image", data: "QQ==", mime_type: "image/png" }] }] })));
    await generateWithGeminiNb3({ apiKey: "k", prompt: "group photo", images: connected.images, dynamicInputs: connected.dynamicInputs, parameters: {} });
    const parts = JSON.parse(mockFetch.mock.calls[0][1].body as string).input as Array<Record<string, any>>;
    expect(parts.slice(0, 3).map((p) => p.data)).toEqual([a, b, c].map((url) => url.split(",")[1]));
    expect(parts[0].annotations).toBeUndefined();
  });

  it("an upscale node needs an image, not a prompt, to be ready", () => {
    const upscale = node("up", "nanoBanana", { selectedModel: { provider: "gemini", modelId: "nano-banana-3" }, parameters: { task: "upscale" } });
    expect(nodeReadinessPure([upscale], [])).toEqual({ up: expect.objectContaining({ hint: "needs an image" }) });
    expect(nodeReadinessPure([upscale, node("img", "imageInput", {})], [edge("img", "image", "up", "image")])).toEqual({});
    const plain = node("g", "nanoBanana", { selectedModel: { provider: "gemini", modelId: "nano-banana-3" }, parameters: {} });
    expect(nodeReadinessPure([plain], [])).toEqual({ g: expect.objectContaining({ hint: "needs a prompt" }) });
  });
});
