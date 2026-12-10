import { describe, it, expect, vi, beforeEach } from "vitest";
import { executeNanoBanana } from "../nanoBananaExecutor";
import type { NodeExecutionContext } from "../types";
import type { WorkflowNode } from "@/types";

// Mock fetch globally
const mockFetch = vi.fn();
vi.stubGlobal("fetch", mockFetch);

// Mock calculateGenerationCost
vi.mock("@/utils/costCalculator", () => ({
  calculateGenerationCost: vi.fn().mockReturnValue(0.05),
}));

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
      resolution: "1024x1024",
      model: "nano-banana",
      useGoogleSearch: false,
      useImageSearch: false,
      selectedModel: { provider: "gemini", modelId: "nano-banana", displayName: "Nano Banana" },
      parameters: {},
      imageHistory: [],
      selectedHistoryIndex: 0,
      ...data,
    },
  } as WorkflowNode;
}

const defaultProviderSettings = {
  providers: {
    gemini: { apiKey: "" },
    replicate: { apiKey: "" },
    fal: { apiKey: "" },
    kie: { apiKey: "" },
    wavespeed: { apiKey: "" },
    openai: { apiKey: "" },
  },
} as any;

function makeCtx(
  node: WorkflowNode,
  overrides: Partial<NodeExecutionContext> = {}
): NodeExecutionContext {
  return {
    node,
    getConnectedInputs: vi.fn().mockReturnValue({
      images: [],
      videos: [],
      audio: [],
      text: "test prompt",
      dynamicInputs: {},
      easeCurve: null,
    }),
    updateNodeData: vi.fn(),
    getFreshNode: vi.fn().mockReturnValue(node),
    getEdges: vi.fn().mockReturnValue([]),
    getNodes: vi.fn().mockReturnValue([node]),
    providerSettings: defaultProviderSettings,
    addIncurredCost: vi.fn(),
    addToGlobalHistory: vi.fn(),
    generationsPath: null,
    saveDirectoryPath: null,
    trackSaveGeneration: vi.fn(),
    appendOutputGalleryImage: vi.fn(),
    get: vi.fn().mockReturnValue({
      edges: [],
      nodes: [node],
      addToGlobalHistory: vi.fn(),
      addIncurredCost: vi.fn(),
      generationsPath: null,
    }),
    ...overrides,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe("executeNanoBanana", () => {
  it("should throw when no text input is provided", async () => {
    const node = makeNode();
    const ctx = makeCtx(node, {
      getConnectedInputs: vi.fn().mockReturnValue({
        images: [],
        videos: [],
        audio: [],
        text: null,
        dynamicInputs: {},
        easeCurve: null,
      }),
    });

    await expect(executeNanoBanana(ctx)).rejects.toThrow("Missing text input");

    expect(ctx.updateNodeData).toHaveBeenCalledWith("gen-1", {
      status: "skipped",
      error: "Missing text input",
    });
  });

  it("should set loading status before API call", async () => {
    const node = makeNode();
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: () => Promise.resolve({ success: true, image: "data:image/png;base64,result" }),
    });

    const ctx = makeCtx(node);
    await executeNanoBanana(ctx);

    // Check that loading was set
    const calls = (ctx.updateNodeData as ReturnType<typeof vi.fn>).mock.calls;
    const loadingCall = calls.find(
      (c: unknown[]) => (c[1] as Record<string, unknown>).status === "loading"
    );
    expect(loadingCall).toBeDefined();
  });

  it("should call /api/generate with correct payload", async () => {
    const node = makeNode();
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: () => Promise.resolve({ success: true, image: "data:image/png;base64,result" }),
    });

    const ctx = makeCtx(node);
    await executeNanoBanana(ctx);

    expect(mockFetch).toHaveBeenCalledWith(
      "/api/generate",
      expect.objectContaining({
        method: "POST",
        body: expect.stringContaining('"prompt":"test prompt"'),
      })
    );
  });

  it("should update node with result on success", async () => {
    const node = makeNode();
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: () => Promise.resolve({ success: true, image: "data:image/png;base64,result" }),
    });

    const ctx = makeCtx(node);
    await executeNanoBanana(ctx);

    const calls = (ctx.updateNodeData as ReturnType<typeof vi.fn>).mock.calls;
    const completeCall = calls.find(
      (c: unknown[]) => (c[1] as Record<string, unknown>).status === "complete"
    );
    expect(completeCall).toBeDefined();
    expect((completeCall![1] as Record<string, unknown>).outputImage).toBe("data:image/png;base64,result");
  });

  it("should add to global history on success", async () => {
    const node = makeNode();
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: () => Promise.resolve({ success: true, image: "data:image/png;base64,result" }),
    });

    const ctx = makeCtx(node);
    await executeNanoBanana(ctx);

    expect(ctx.addToGlobalHistory).toHaveBeenCalledWith(
      expect.objectContaining({
        image: "data:image/png;base64,result",
        prompt: "test prompt",
      })
    );
  });

  it("should track cost for gemini provider", async () => {
    const node = makeNode();
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: () => Promise.resolve({ success: true, image: "data:image/png;base64,result" }),
    });

    const ctx = makeCtx(node);
    await executeNanoBanana(ctx);

    expect(ctx.addIncurredCost).toHaveBeenCalledWith(0.05);
  });

  it("should track cost for fal provider", async () => {
    const node = makeNode({
      selectedModel: { provider: "fal", modelId: "fal-model", displayName: "Fal", pricing: { amount: 0.10 } },
    });
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: () => Promise.resolve({ success: true, image: "data:image/png;base64,result" }),
    });

    const ctx = makeCtx(node, {
      getFreshNode: vi.fn().mockReturnValue(node),
    });
    await executeNanoBanana(ctx);

    expect(ctx.addIncurredCost).toHaveBeenCalledWith(0.10);
  });

  it("should throw on HTTP error", async () => {
    const node = makeNode();
    mockFetch.mockResolvedValueOnce({
      ok: false,
      status: 500,
      statusText: "Internal Server Error",
      text: () => Promise.resolve('{"error": "Server exploded"}'),
    });

    const ctx = makeCtx(node);
    await expect(executeNanoBanana(ctx)).rejects.toThrow("Server exploded");

    const calls = (ctx.updateNodeData as ReturnType<typeof vi.fn>).mock.calls;
    const errorCall = calls.find(
      (c: unknown[]) => (c[1] as Record<string, unknown>).status === "error"
    );
    expect(errorCall).toBeDefined();
  });

  it("should throw on API failure (success=false)", async () => {
    const node = makeNode();
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: () => Promise.resolve({ success: false, error: "Bad prompt" }),
    });

    const ctx = makeCtx(node);
    await expect(executeNanoBanana(ctx)).rejects.toThrow("Bad prompt");
  });

  it("should use text from dynamicInputs.prompt when no direct text", async () => {
    const node = makeNode();
    const ctx = makeCtx(node, {
      getConnectedInputs: vi.fn().mockReturnValue({
        images: [],
        videos: [],
        audio: [],
        text: null,
        dynamicInputs: { prompt: "dynamic prompt" },
        easeCurve: null,
      }),
    });
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: () => Promise.resolve({ success: true, image: "data:image/png;base64,result" }),
    });

    await executeNanoBanana(ctx);

    expect(mockFetch).toHaveBeenCalledWith(
      "/api/generate",
      expect.objectContaining({
        body: expect.stringContaining('"prompt":"dynamic prompt"'),
      })
    );
  });

  it("should pass images in request payload", async () => {
    const node = makeNode();
    const ctx = makeCtx(node, {
      getConnectedInputs: vi.fn().mockReturnValue({
        images: ["data:image/png;base64,img1"],
        videos: [],
        audio: [],
        text: "with image",
        dynamicInputs: {},
        easeCurve: null,
      }),
    });
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: () => Promise.resolve({ success: true, image: "data:image/png;base64,result" }),
    });

    await executeNanoBanana(ctx);

    const body = JSON.parse(mockFetch.mock.calls[0][1].body);
    expect(body.images).toEqual(["data:image/png;base64,img1"]);
  });

  it("should fall back to stored inputs in regenerate mode", async () => {
    const node = makeNode({
      inputImages: ["stored-img.png"],
      inputPrompt: "stored prompt",
    });
    const ctx = makeCtx(node, {
      getConnectedInputs: vi.fn().mockReturnValue({
        images: [],
        videos: [],
        audio: [],
        text: null,
        dynamicInputs: {},
        easeCurve: null,
      }),
    });
    // Enable regenerate mode: fallback to stored inputs
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: () => Promise.resolve({ success: true, image: "data:image/png;base64,result" }),
    });

    await executeNanoBanana(ctx, { useStoredFallback: true });

    const body = JSON.parse(mockFetch.mock.calls[0][1].body);
    expect(body.images).toEqual(["stored-img.png"]);
    expect(body.prompt).toBe("stored prompt");
  });

  it("should push to downstream outputGallery nodes", async () => {
    const node = makeNode();
    const galleryNode = {
      id: "gal-1",
      type: "outputGallery",
      data: { images: ["old.png"] },
    } as WorkflowNode;

    const ctx = makeCtx(node, {
      getEdges: vi.fn().mockReturnValue([
        { id: "e1", source: "gen-1", target: "gal-1" },
      ]),
      getNodes: vi.fn().mockReturnValue([node, galleryNode]),
    });

    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: () => Promise.resolve({ success: true, image: "data:image/png;base64,result" }),
    });

    await executeNanoBanana(ctx);

    expect(ctx.appendOutputGalleryImage).toHaveBeenCalledWith("gal-1", "data:image/png;base64,result");
  });

  it("falls back on primary failure and stamps metadata", async () => {
    const node = makeNode({
      fallbackModel: {
        provider: "replicate",
        modelId: "flux-dev",
        displayName: "Flux Dev",
      },
    });

    // Primary fails, fallback succeeds
    mockFetch
      .mockResolvedValueOnce({
        ok: true,
        json: () => Promise.resolve({ success: false, error: "Primary boom" }),
      })
      .mockResolvedValueOnce({
        ok: true,
        json: () => Promise.resolve({ success: true, image: "data:image/png;base64,fallback" }),
      });

    const ctx = makeCtx(node);
    await executeNanoBanana(ctx);

    expect(mockFetch).toHaveBeenCalledTimes(2);

    // Second fetch should carry the fallback model
    const secondBody = JSON.parse(mockFetch.mock.calls[1][1].body);
    expect(secondBody.selectedModel.modelId).toBe("flux-dev");

    // Metadata stamp should be present in the final updateNodeData call
    const calls = (ctx.updateNodeData as ReturnType<typeof vi.fn>).mock.calls;
    const stampCall = calls.find(
      (c: unknown[]) => (c[1] as Record<string, unknown>).__usedFallback === true
    );
    expect(stampCall).toBeDefined();
    expect((stampCall![1] as Record<string, unknown>).__fallbackModelUsed).toBe("Flux Dev");
    expect((stampCall![1] as Record<string, unknown>).__primaryError).toBe("Primary boom");
  });
});

describe("carousel history", () => {
  it("records no entry when there is no generations folder to reload it from", async () => {
    const node = makeNode({ imageHistory: [{ id: "old", timestamp: 1, prompt: "p", aspectRatio: "1:1", model: "m" }] });
    mockFetch.mockResolvedValueOnce({ ok: true, json: async () => ({ success: true, image: "data:image/png;base64,new" }) });
    const ctx = makeCtx(node, { generationsPath: null });
    await executeNanoBanana(ctx);

    const complete = (ctx.updateNodeData as ReturnType<typeof vi.fn>).mock.calls.find(
      (c: unknown[]) => (c[1] as Record<string, unknown>).status === "complete"
    );
    expect(complete?.[1]).toMatchObject({ outputImage: "data:image/png;base64,new" });
    expect(complete?.[1]).not.toHaveProperty("imageHistory");
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });
});

describe("OpenAI generation usage and history", () => {
  it("records usage cost once and preserves the selected variant and output settings", async () => {
    const node = makeNode({ selectedModel: { provider: "openai", modelId: "gpt-image-2.5-flare", displayName: "GPT Image 2.5 Flare", pricing: { amount: 0.05 } } });
    const generation = { modelId: "gpt-image-2.5-flare", size: "1536x864", outputFormat: "webp", parameters: { quality: "max" }, cost: { amount: 0.0325, currency: "USD", estimated: true } };
    mockFetch.mockResolvedValueOnce({ ok: true, json: async () => ({ success: true, image: "data:image/webp;base64,result", generation }) });
    // The save to the generations folder that a configured path triggers
    mockFetch.mockResolvedValue({ ok: true, json: async () => ({ success: true }) });
    const ctx = makeCtx(node, { generationsPath: "/proj/generations" });
    await executeNanoBanana(ctx);
    expect(ctx.addIncurredCost).toHaveBeenCalledExactlyOnceWith(0.0325);
    expect(ctx.addToGlobalHistory).toHaveBeenCalledWith(expect.objectContaining({ model: "GPT Image 2.5 Flare", generation }));
    expect(ctx.updateNodeData).toHaveBeenCalledWith(node.id, expect.objectContaining({ imageHistory: [expect.objectContaining({ model: "GPT Image 2.5 Flare", generation })] }));
  });

  it("tags the carousel entry with its run when the run is one of a batch", async () => {
    const node = makeNode({ selectedModel: { provider: "openai", modelId: "gpt-image-2.5-flare", displayName: "GPT Image 2.5 Flare", pricing: { amount: 0.05 } } });
    mockFetch.mockResolvedValueOnce({ ok: true, json: async () => ({ success: true, image: "data:image/webp;base64,result" }) });
    mockFetch.mockResolvedValue({ ok: true, json: async () => ({ success: true }) });
    const batch = { id: "batch-1", index: 2, count: 5 };
    const ctx = makeCtx(node, { generationsPath: "/proj/generations", batch });
    await executeNanoBanana(ctx);
    expect(ctx.updateNodeData).toHaveBeenCalledWith(node.id, expect.objectContaining({ imageHistory: [expect.objectContaining({ batch })] }));
  });

  it("does not substitute a flat or Gemini cost when 2.5 usage is missing", async () => {
    const node = makeNode({ selectedModel: { provider: "openai", modelId: "gpt-image-2.5-sunburst", displayName: "GPT Image 2.5 Sunburst", pricing: { amount: 0.05 } } });
    mockFetch.mockResolvedValueOnce({ ok: true, json: async () => ({ success: true, image: "data:image/png;base64,result" }) });
    const ctx = makeCtx(node);
    await executeNanoBanana(ctx);
    expect(ctx.addIncurredCost).not.toHaveBeenCalled();
  });

  it("keeps the existing estimate for older OpenAI models", async () => {
    const node = makeNode({ selectedModel: { provider: "openai", modelId: "gpt-image-1", displayName: "GPT Image 1", pricing: { amount: 0.05 } } });
    mockFetch.mockResolvedValueOnce({ ok: true, json: async () => ({ success: true, image: "data:image/png;base64,result" }) });
    const ctx = makeCtx(node);
    await executeNanoBanana(ctx);
    expect(ctx.addIncurredCost).toHaveBeenCalledExactlyOnceWith(0.05);
  });
});

describe("multi-image runs", () => {
  const imgs = ["data:image/png;base64,one", "data:image/png;base64,two", "data:image/png;base64,three"];
  const recorder = () => {
    let n = 0;
    return vi.fn().mockImplementation(() => ({ assetId: `asset-${++n}`, done: Promise.resolve({ asset: {} }) }));
  };
  const completeCall = (ctx: NodeExecutionContext) =>
    (ctx.updateNodeData as ReturnType<typeof vi.fn>).mock.calls.find(
      (c: unknown[]) => (c[1] as Record<string, unknown>).status === "complete",
    )?.[1] as Record<string, unknown>;

  it("keeps every image on the node: outputImage is the first, outputImages all of them", async () => {
    const node = makeNode();
    mockFetch.mockResolvedValueOnce({ ok: true, json: async () => ({ success: true, image: imgs[0], images: imgs }) });
    const ctx = makeCtx(node);
    await executeNanoBanana(ctx);

    const complete = completeCall(ctx);
    expect(complete.outputImage).toBe(imgs[0]);
    expect(complete.outputImages).toEqual(imgs);
    expect(complete).toHaveProperty("outputImageRefs", undefined);
  });

  it("records every image to the asset library under the same run, and counts the cost once", async () => {
    const node = makeNode({ selectedModel: { provider: "fal", modelId: "m", displayName: "M", pricing: { amount: 0.2 } } });
    mockFetch.mockResolvedValueOnce({ ok: true, json: async () => ({ success: true, image: imgs[0], images: imgs }) });
    const recordAsset = recorder();
    const assetRun = { runId: "run-1", workflowId: "w", workflowName: null, projectDir: null, startedAt: 1 };
    const ctx = makeCtx(node, { recordAsset, assetRun });
    await executeNanoBanana(ctx);

    expect(recordAsset).toHaveBeenCalledTimes(3);
    expect(recordAsset.mock.calls.map((c) => c[0].media)).toEqual(imgs);
    expect(recordAsset.mock.calls.map((c) => c[0].cost)).toEqual([{ amount: 0.2, currency: "USD", estimated: true }, undefined, undefined]);
    expect(ctx.addIncurredCost).toHaveBeenCalledExactlyOnceWith(0.2);
    expect(ctx.addToGlobalHistory).toHaveBeenCalledTimes(3);
  });

  it("puts every image into the carousel as consecutive entries, the first selected", async () => {
    const old = { id: "old", assetId: "asset-old", timestamp: 1, prompt: "p", aspectRatio: "1:1", model: "m" };
    const node = makeNode({ imageHistory: [old] });
    mockFetch.mockResolvedValueOnce({ ok: true, json: async () => ({ success: true, image: imgs[0], images: imgs }) });
    const ctx = makeCtx(node, { recordAsset: recorder() });
    await executeNanoBanana(ctx);

    const complete = completeCall(ctx);
    const history = complete.imageHistory as Array<{ id: string; assetId: string }>;
    expect(history.map((h) => h.assetId)).toEqual(["asset-1", "asset-2", "asset-3", "asset-old"]);
    expect(new Set(history.map((h) => h.id)).size).toBe(4);
    expect(complete.selectedHistoryIndex).toBe(0);
  });

  it("saves each image to the generations folder when there is no library", async () => {
    const node = makeNode();
    mockFetch.mockResolvedValueOnce({ ok: true, json: async () => ({ success: true, image: imgs[0], images: imgs }) });
    mockFetch.mockResolvedValue({ ok: true, json: async () => ({ success: true }) });
    const ctx = makeCtx(node, { generationsPath: "/proj/generations" });
    await executeNanoBanana(ctx);

    const saves = mockFetch.mock.calls.filter((c) => c[0] === "/api/save-generation").map((c) => JSON.parse(c[1].body));
    expect(saves.map((s) => s.image)).toEqual(imgs);
    expect(new Set(saves.map((s) => s.imageId)).size).toBe(3);
    expect(completeCall(ctx).imageHistory).toHaveLength(3);
  });

  it("caps a run at 16 images", async () => {
    const many = Array.from({ length: 20 }, (_, i) => `data:image/png;base64,${i}`);
    const node = makeNode();
    mockFetch.mockResolvedValueOnce({ ok: true, json: async () => ({ success: true, image: many[0], images: many }) });
    const ctx = makeCtx(node);
    await executeNanoBanana(ctx);
    expect((completeCall(ctx).outputImages as string[]).length).toBe(16);
  });

  it("sends an extra gallery edge its own image", async () => {
    const node = makeNode();
    const gallery = { id: "gal-1", type: "outputGallery", data: {} } as WorkflowNode;
    mockFetch.mockResolvedValueOnce({ ok: true, json: async () => ({ success: true, image: imgs[0], images: imgs }) });
    const ctx = makeCtx(node, {
      getEdges: vi.fn().mockReturnValue([{ id: "e", source: "gen-1", sourceHandle: "image-2", target: "gal-1" }]),
      getNodes: vi.fn().mockReturnValue([node, gallery]),
    });
    await executeNanoBanana(ctx);
    expect(ctx.appendOutputGalleryImage).toHaveBeenCalledExactlyOnceWith("gal-1", imgs[2]);
  });

  it("sends a gallery on the main output every image of the run, first image first", async () => {
    const node = makeNode();
    const gallery = { id: "gal-1", type: "outputGallery", data: {} } as WorkflowNode;
    mockFetch.mockResolvedValueOnce({ ok: true, json: async () => ({ success: true, image: imgs[0], images: imgs }) });
    const ctx = makeCtx(node, {
      getEdges: vi.fn().mockReturnValue([{ id: "e", source: "gen-1", sourceHandle: "image", target: "gal-1" }]),
      getNodes: vi.fn().mockReturnValue([node, gallery]),
    });
    await executeNanoBanana(ctx);
    // the gallery puts each new entry first, so the run is added last to first
    expect((ctx.appendOutputGalleryImage as ReturnType<typeof vi.fn>).mock.calls.map((c) => c[1])).toEqual([...imgs].reverse());
  });

  it("clears the extra images when a later run returns one", async () => {
    const node = makeNode({ outputImages: imgs, outputImage: imgs[0] });
    mockFetch.mockResolvedValueOnce({ ok: true, json: async () => ({ success: true, image: "data:image/png;base64,solo", images: ["data:image/png;base64,solo"] }) });
    const ctx = makeCtx(node);
    await executeNanoBanana(ctx);
    const complete = completeCall(ctx);
    expect(complete.outputImage).toBe("data:image/png;base64,solo");
    expect(complete.outputImages).toBeUndefined();
    expect(complete).toHaveProperty("outputImages");
    expect(ctx.addToGlobalHistory).toHaveBeenCalledTimes(1);
  });

  it("an answer with only `image` (the legacy Gemini path) behaves as a single-image run", async () => {
    const node = makeNode();
    mockFetch.mockResolvedValueOnce({ ok: true, json: async () => ({ success: true, image: imgs[0] }) });
    const recordAsset = recorder();
    const ctx = makeCtx(node, { recordAsset });
    await executeNanoBanana(ctx);
    expect(recordAsset).toHaveBeenCalledTimes(1);
    const complete = completeCall(ctx);
    expect(complete.outputImages).toBeUndefined();
    expect(complete.imageHistory).toHaveLength(1);
  });

  it("forwards named image inputs to /api/generate in dynamicInputs, for any provider", async () => {
    const node = makeNode({ selectedModel: { provider: "fal", modelId: "m", displayName: "M" } });
    mockFetch.mockResolvedValueOnce({ ok: true, json: async () => ({ success: true, image: imgs[0], images: [imgs[0]] }) });
    const ctx = makeCtx(node, {
      getConnectedInputs: vi.fn().mockReturnValue({
        images: ["data:image/png;base64,src", "data:image/png;base64,mask"],
        videos: [],
        audio: [],
        text: "test prompt",
        dynamicInputs: { image_url: "data:image/png;base64,src", mask_url: "data:image/png;base64,mask", prompt: "test prompt" },
        easeCurve: null,
      }),
    });
    await executeNanoBanana(ctx);
    const sent = JSON.parse(mockFetch.mock.calls[0][1].body);
    expect(sent.dynamicInputs).toEqual({ image_url: "data:image/png;base64,src", mask_url: "data:image/png;base64,mask" });
  });
});
