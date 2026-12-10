import { beforeEach, describe, expect, it, vi } from "vitest";
import { executeNanoBanana } from "../nanoBananaExecutor";
import type { NodeExecutionContext } from "../types";
import type { WorkflowNode } from "@/types";

const mockFetch = vi.fn();
vi.stubGlobal("fetch", mockFetch);

vi.mock("@/utils/costCalculator", () => ({
  calculateGenerationCost: vi.fn().mockReturnValue(0.0336),
}));

const NB3 = { provider: "gemini", modelId: "nano-banana-3", displayName: "Nano Banana 3" };

function makeNode(data: Record<string, unknown> = {}): WorkflowNode {
  return {
    id: "gen-1",
    type: "nanoBanana",
    position: { x: 0, y: 0 },
    data: {
      outputImage: null,
      inputImages: [],
      inputPrompt: null,
      status: null,
      error: null,
      aspectRatio: "1:1",
      resolution: "2K",
      model: "nano-banana-3",
      useGoogleSearch: false,
      useImageSearch: false,
      selectedModel: NB3,
      parameters: {},
      imageHistory: [],
      selectedHistoryIndex: 0,
      ...data,
    },
  } as WorkflowNode;
}

function makeCtx(node: WorkflowNode, connected: Record<string, unknown> = {}): NodeExecutionContext {
  return {
    node,
    getConnectedInputs: vi.fn().mockReturnValue({ images: [], videos: [], audio: [], text: "a prompt", dynamicInputs: {}, easeCurve: null, ...connected }),
    updateNodeData: vi.fn(),
    getFreshNode: vi.fn().mockReturnValue(node),
    getEdges: vi.fn().mockReturnValue([]),
    getNodes: vi.fn().mockReturnValue([node]),
    providerSettings: { providers: { gemini: { apiKey: "" } } } as never,
    addIncurredCost: vi.fn(),
    addToGlobalHistory: vi.fn(),
    generationsPath: null,
    saveDirectoryPath: null,
    trackSaveGeneration: vi.fn(),
    appendOutputGalleryImage: vi.fn(),
    get: vi.fn().mockReturnValue({ edges: [], nodes: [node], addToGlobalHistory: vi.fn(), addIncurredCost: vi.fn(), generationsPath: null }),
  } as unknown as NodeExecutionContext;
}

const completeCall = (ctx: NodeExecutionContext) =>
  (ctx.updateNodeData as ReturnType<typeof vi.fn>).mock.calls.find((c: unknown[]) => (c[1] as Record<string, unknown>).status === "complete")![1] as Record<string, unknown>;

beforeEach(() => vi.clearAllMocks());

describe("executeNanoBanana with Nano Banana 3", () => {
  it("sends parameters, named inputs and the framing fields to /api/generate", async () => {
    mockFetch.mockResolvedValueOnce({ ok: true, json: async () => ({ success: true, image: "data:image/png;base64,A", images: ["data:image/png;base64,A"] }) });
    const node = makeNode({ parameters: { task: "generate", background: "transparent", thinkingLevel: "high" }, useGoogleSearch: true, resolution: "4K", aspectRatio: "16:9" });
    const ctx = makeCtx(node, { images: ["data:image/png;base64,BASE", "data:image/png;base64,MASK"], dynamicInputs: { prompt: "a prompt", image: "data:image/png;base64,BASE", mask: "data:image/png;base64,MASK" } });
    await executeNanoBanana(ctx);
    const body = JSON.parse(mockFetch.mock.calls[0][1].body);
    expect(body).toMatchObject({
      prompt: "a prompt",
      aspectRatio: "16:9",
      resolution: "4K",
      useGoogleSearch: true,
      selectedModel: NB3,
      parameters: { task: "generate", background: "transparent", thinkingLevel: "high" },
      dynamicInputs: { image: "data:image/png;base64,BASE", mask: "data:image/png;base64,MASK" },
    });
    // the prompt travels top-level only
    expect(body.dynamicInputs.prompt).toBeUndefined();
  });

  it("records every image of a multi-output run (layers) with the estimated run cost once", async () => {
    const layers = ["data:image/png;base64,L0", "data:image/png;base64,L1", "data:image/png;base64,L2", "data:image/png;base64,L3"];
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        success: true,
        image: layers[0],
        images: layers,
        generation: { modelId: "gemini-nano-banana-3", parameters: { task: "layer_decomposition" }, cost: { amount: 0.2016, currency: "USD", estimated: true } },
      }),
    });
    const node = makeNode({ parameters: { task: "layer_decomposition" } });
    const ctx = makeCtx(node, { images: ["data:image/png;base64,SRC"], dynamicInputs: { image: "data:image/png;base64,SRC" } });
    await executeNanoBanana(ctx);
    const complete = completeCall(ctx);
    expect(complete.outputImage).toBe(layers[0]);
    expect(complete.outputImages).toEqual(layers);
    expect(ctx.addToGlobalHistory).toHaveBeenCalledTimes(4);
    expect(ctx.addIncurredCost).toHaveBeenCalledTimes(1);
    expect(ctx.addIncurredCost).toHaveBeenCalledWith(0.2016);
  });

  it("an upscale runs from images alone and is recorded under the task's name", async () => {
    mockFetch.mockResolvedValueOnce({ ok: true, json: async () => ({ success: true, image: "data:image/png;base64,U1", images: ["data:image/png;base64,U1", "data:image/png;base64,U2"] }) });
    const node = makeNode({ parameters: { task: "upscale" }, resolution: "4K" });
    const ctx = makeCtx(node, { images: ["data:image/png;base64,I1", "data:image/png;base64,I2"], text: null, dynamicInputs: { image: ["data:image/png;base64,I1", "data:image/png;base64,I2"] } });
    await executeNanoBanana(ctx);
    const body = JSON.parse(mockFetch.mock.calls[0][1].body);
    expect(body.prompt).toBe("");
    expect(body.parameters).toEqual({ task: "upscale" });
    expect(completeCall(ctx).outputImages).toHaveLength(2);
    expect(ctx.addToGlobalHistory).toHaveBeenCalledWith(expect.objectContaining({ prompt: "Upscale" }));
  });

  it("an upscale with no image is skipped; generate with no prompt still is", async () => {
    const upscale = makeNode({ parameters: { task: "upscale" } });
    await expect(executeNanoBanana(makeCtx(upscale, { text: null }))).rejects.toThrow("Missing image input");
    const generate = makeNode({ parameters: {} });
    await expect(executeNanoBanana(makeCtx(generate, { text: null }))).rejects.toThrow("Missing text input");
    // another Gemini model never gets the exemption, whatever its parameters say
    const other = makeNode({ selectedModel: { provider: "gemini", modelId: "nano-banana-pro", displayName: "Pro" }, model: "nano-banana-pro", parameters: { task: "upscale" } });
    await expect(executeNanoBanana(makeCtx(other, { text: null }))).rejects.toThrow("Missing text input");
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("surfaces the provider's error text on the node", async () => {
    mockFetch.mockResolvedValueOnce({ ok: false, status: 403, text: async () => JSON.stringify({ error: "Nano Banana 3 has no free tier" }) });
    const ctx = makeCtx(makeNode());
    await expect(executeNanoBanana(ctx)).rejects.toThrow("no free tier");
    expect(ctx.updateNodeData).toHaveBeenCalledWith("gen-1", expect.objectContaining({ status: "error", error: "Nano Banana 3 has no free tier" }));
  });

  it("legacy Gemini models are unchanged: no generation metadata, cost from the table", async () => {
    mockFetch.mockResolvedValueOnce({ ok: true, json: async () => ({ success: true, image: "data:image/png;base64,OLD" }) });
    const node = makeNode({ selectedModel: { provider: "gemini", modelId: "nano-banana-pro", displayName: "Pro" }, model: "nano-banana-pro" });
    const ctx = makeCtx(node);
    await executeNanoBanana(ctx);
    expect(ctx.addIncurredCost).toHaveBeenCalledWith(0.0336);
    expect(ctx.addToGlobalHistory).toHaveBeenCalledWith(expect.not.objectContaining({ generation: expect.anything() }));
  });
});
