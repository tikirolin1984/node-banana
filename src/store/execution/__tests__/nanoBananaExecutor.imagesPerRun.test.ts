import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { executeNanoBanana } from "../nanoBananaExecutor";
import { mergeOutcomes, runRequests } from "../imageFanout";
import type { NodeExecutionContext } from "../types";
import type { WorkflowNode } from "@/types";

const mockFetch = vi.fn();
vi.stubGlobal("fetch", mockFetch);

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
      resolution: "1K",
      model: "nano-banana-pro",
      useGoogleSearch: false,
      useImageSearch: false,
      selectedModel: { provider: "gemini", modelId: "nano-banana-pro", displayName: "Nano Banana Pro" },
      parameters: {},
      imageHistory: [],
      selectedHistoryIndex: 0,
      ...data,
    },
  } as WorkflowNode;
}

function makeCtx(node: WorkflowNode, overrides: Partial<NodeExecutionContext> = {}): NodeExecutionContext {
  return {
    node,
    getConnectedInputs: vi.fn().mockReturnValue({ images: [], videos: [], audio: [], text: "a cat", dynamicInputs: {}, easeCurve: null }),
    updateNodeData: vi.fn(),
    getFreshNode: vi.fn().mockReturnValue(node),
    getEdges: vi.fn().mockReturnValue([]),
    getNodes: vi.fn().mockReturnValue([node]),
    providerSettings: { providers: { gemini: { apiKey: "" }, openai: { apiKey: "" }, fal: { apiKey: "" }, replicate: { apiKey: "" }, kie: { apiKey: "" } } } as never,
    addIncurredCost: vi.fn(),
    addToGlobalHistory: vi.fn(),
    generationsPath: null,
    saveDirectoryPath: null,
    trackSaveGeneration: vi.fn(),
    appendOutputGalleryImage: vi.fn(),
    get: vi.fn().mockReturnValue({ edges: [], nodes: [node] }),
    ...overrides,
  } as unknown as NodeExecutionContext;
}

const ok = (...images: string[]) => ({ ok: true, json: async () => ({ success: true, image: images[0], images, contentType: "image" }) });
const fail = (message: string, status = 500) => ({ ok: false, status, text: async () => JSON.stringify({ error: message }) });
const sentBodies = () => mockFetch.mock.calls.map(call => JSON.parse(call[1].body));
const lastUpdate = (ctx: NodeExecutionContext) => (ctx.updateNodeData as ReturnType<typeof vi.fn>).mock.calls.map(call => call[1]).filter(patch => patch.status === "complete").pop();

beforeEach(() => {
  mockFetch.mockReset();
});

describe("executeNanoBanana: images per run, one request with the model's count (native)", () => {
  it("sends OpenAI's n and records every image of the one answer", async () => {
    mockFetch.mockResolvedValue({ ok: true, json: async () => ({ success: true, image: "img-a", images: ["img-a", "img-b", "img-c"], contentType: "image", generation: { modelId: "gpt-image-2.6-flare", parameters: {}, cost: { amount: 0.3, currency: "USD", estimated: true } } }) });
    const node = makeNode({ imagesPerRun: 3, selectedModel: { provider: "openai", modelId: "gpt-image-2.6-flare", displayName: "GPT Image 2.6 Flare" }, parameters: { quality: "high" } });
    const ctx = makeCtx(node);
    await executeNanoBanana(ctx);

    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(sentBodies()[0].parameters).toEqual({ quality: "high", n: 3 });
    const done = lastUpdate(ctx);
    expect(done).toMatchObject({ outputImage: "img-a", outputImages: ["img-a", "img-b", "img-c"], status: "complete" });
    expect(ctx.addToGlobalHistory).toHaveBeenCalledTimes(3);
    // The provider's own figure covers the whole request: counted once
    expect(ctx.addIncurredCost).toHaveBeenCalledTimes(1);
    expect(ctx.addIncurredCost).toHaveBeenCalledWith(0.3);
  });

  it("keeps n=1 for SVG output however many images are asked for", async () => {
    mockFetch.mockResolvedValue(ok("svg-1"));
    const node = makeNode({ imagesPerRun: 4, selectedModel: { provider: "openai", modelId: "gpt-image-2.6-flare", displayName: "GPT Image 2.6 Flare" }, parameters: { output_format: "svg" } });
    await executeNanoBanana(makeCtx(node));
    expect(mockFetch).toHaveBeenCalledTimes(1);
    // No count goes out: the provider's own default is one image (and it refuses SVG with more)
    expect(sentBodies()[0].parameters).toEqual({ output_format: "svg" });
  });

  it("fills the schema's own count setting (and overwrites a stale value), and prices fal per image", async () => {
    mockFetch.mockResolvedValue(ok("a", "b", "c"));
    const node = makeNode({
      imagesPerRun: 3,
      imageCountParam: { name: "num_images", min: 1, max: 4 },
      selectedModel: { provider: "fal", modelId: "fal-ai/flux/dev", displayName: "Flux Dev", pricing: { type: "per-run", amount: 0.025, currency: "USD" } },
      parameters: { num_images: 1, image_size: "square" },
    });
    const ctx = makeCtx(node);
    await executeNanoBanana(ctx);
    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(sentBodies()[0].parameters).toEqual({ num_images: 3, image_size: "square" });
    expect(lastUpdate(ctx)).toMatchObject({ outputImages: ["a", "b", "c"] });
    expect(ctx.addIncurredCost).toHaveBeenCalledWith(expect.closeTo(0.075));
  });

  it("splits a count over the model's maximum into requests of at most that many", async () => {
    mockFetch.mockImplementation(async (_url, init) => ok(...Array.from({ length: JSON.parse(init.body).parameters.num_images }, (_, i) => `img-${JSON.parse(init.body).parameters.num_images}-${i}`)));
    const node = makeNode({
      imagesPerRun: 6,
      imageCountParam: { name: "num_images", min: 1, max: 4 },
      selectedModel: { provider: "replicate", modelId: "owner/model", displayName: "Model" },
    });
    const ctx = makeCtx(node);
    await executeNanoBanana(ctx);
    expect(sentBodies().map(body => body.parameters.num_images)).toEqual([4, 2]);
    expect(lastUpdate(ctx).outputImages).toHaveLength(6);
  });

  it("sends a polled provider one request, held to the model's maximum", async () => {
    mockFetch.mockResolvedValue(ok("k1", "k2"));
    const node = makeNode({
      imagesPerRun: 9,
      imageCountParam: { name: "num_images", min: 1, max: 4 },
      selectedModel: { provider: "kie", modelId: "google/imagen4-fast", displayName: "Imagen 4 Fast" },
    });
    await executeNanoBanana(makeCtx(node));
    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(sentBodies()[0].parameters.num_images).toBe(4);
  });

  it("leaves a model with no count setting and one image alone", async () => {
    mockFetch.mockResolvedValue(ok("only"));
    const node = makeNode({ selectedModel: { provider: "kie", modelId: "flux-2/pro-text-to-image", displayName: "Flux 2" }, parameters: { aspect_ratio: "1:1" }, imagesPerRun: 5 });
    await executeNanoBanana(makeCtx(node));
    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(sentBodies()[0].parameters).toEqual({ aspect_ratio: "1:1" });
  });
});

describe("executeNanoBanana: images per run, several requests at once (fanout)", () => {
  afterEach(() => vi.useRealTimers());

  it("sends N independent requests for a Gemini model and merges the images in order", async () => {
    let call = 0;
    mockFetch.mockImplementation(async () => {
      const n = call++;
      // Later requests finish first: the merged order must still be the request order
      await new Promise(resolve => setTimeout(resolve, (4 - n) * 5));
      return ok(`img-${n}`);
    });
    const node = makeNode({ imagesPerRun: 4 });
    const ctx = makeCtx(node);
    await executeNanoBanana(ctx);

    expect(mockFetch).toHaveBeenCalledTimes(4);
    for (const body of sentBodies()) expect(body.parameters).toEqual({});
    expect(lastUpdate(ctx)).toMatchObject({ outputImage: "img-0", outputImages: ["img-0", "img-1", "img-2", "img-3"], status: "complete", error: null });
    expect(ctx.addToGlobalHistory).toHaveBeenCalledTimes(4);
    // Each request's image is billed: 4 x the model's price
    expect(ctx.addIncurredCost).toHaveBeenCalledTimes(1);
    expect(ctx.addIncurredCost).toHaveBeenCalledWith(expect.closeTo(0.2));
  });

  it("gives each request of a run its own seed when the model has one", async () => {
    mockFetch.mockResolvedValue(ok("x"));
    await executeNanoBanana(makeCtx(makeNode({ imagesPerRun: 3, parameters: { seed: 100 } })));
    expect(sentBodies().map(body => body.parameters.seed).sort()).toEqual([100, 101, 102]);
  });

  it("never has more than three requests in flight", async () => {
    let inFlight = 0;
    let peak = 0;
    mockFetch.mockImplementation(async () => {
      inFlight++;
      peak = Math.max(peak, inFlight);
      await new Promise(resolve => setTimeout(resolve, 5));
      inFlight--;
      return ok("x");
    });
    await executeNanoBanana(makeCtx(makeNode({ imagesPerRun: 10 })));
    expect(mockFetch).toHaveBeenCalledTimes(10);
    expect(peak).toBe(3);
  });

  it("keeps the images that came back and notes how many were lost; cost counts the successes", async () => {
    let call = 0;
    mockFetch.mockImplementation(async () => {
      const n = call++;
      return n === 1 || n === 3 ? fail(n === 1 ? "Safety filter blocked the image" : "Overloaded") : ok(`img-${n}`);
    });
    const ctx = makeCtx(makeNode({ imagesPerRun: 4 }));
    await executeNanoBanana(ctx);
    expect(lastUpdate(ctx)).toMatchObject({
      status: "complete",
      outputImages: ["img-0", "img-2"],
      runNote: "2 of 4 images succeeded: Safety filter blocked the image",
    });
    expect(ctx.addIncurredCost).toHaveBeenCalledWith(expect.closeTo(0.1));
  });

  it("is an error when every request fails, and counts no cost", async () => {
    mockFetch.mockResolvedValue(fail("Quota exceeded", 429));
    const ctx = makeCtx(makeNode({ imagesPerRun: 3 }));
    await expect(executeNanoBanana(ctx)).rejects.toThrow("All 3 images failed: Quota exceeded");
    expect(ctx.updateNodeData).toHaveBeenCalledWith("gen-1", { status: "error", error: "All 3 images failed: Quota exceeded" });
    expect(ctx.addIncurredCost).not.toHaveBeenCalled();
  });

  it("stops at the user's Stop: no new request starts and the run ends as stopped", async () => {
    const controller = new AbortController();
    mockFetch.mockImplementation((_url, init) => new Promise((_resolve, reject) => {
      init.signal.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
    }));
    const ctx = makeCtx(makeNode({ imagesPerRun: 8 }), { signal: controller.signal });
    const run = executeNanoBanana(ctx);
    await vi.waitFor(() => expect(mockFetch).toHaveBeenCalledTimes(3));
    controller.abort();
    await expect(run).rejects.toMatchObject({ name: "AbortError" });
    expect(mockFetch).toHaveBeenCalledTimes(3);
    expect(ctx.addIncurredCost).not.toHaveBeenCalled();
    expect(ctx.updateNodeData).not.toHaveBeenCalledWith("gen-1", expect.objectContaining({ status: "complete" }));
  });

  it("sends Nano Banana 3 generate as several requests but leaves its other tasks to one", async () => {
    mockFetch.mockResolvedValue(ok("nb3"));
    const nb3 = { provider: "gemini", modelId: "nano-banana-3", displayName: "Nano Banana 3" };
    await executeNanoBanana(makeCtx(makeNode({ imagesPerRun: 3, selectedModel: nb3, model: "nano-banana-3", parameters: { task: "generate" } })));
    expect(mockFetch).toHaveBeenCalledTimes(3);
    mockFetch.mockClear();
    await executeNanoBanana(makeCtx(makeNode({ imagesPerRun: 3, selectedModel: nb3, model: "nano-banana-3", parameters: { task: "upscale" } }), {
      getConnectedInputs: vi.fn().mockReturnValue({ images: ["data:image/png;base64,AAAA"], videos: [], audio: [], text: null, dynamicInputs: {}, easeCurve: null }),
    }));
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it("never leaves a pending request on the node, and does not poll", async () => {
    mockFetch.mockResolvedValue({ ok: true, json: async () => ({ success: true, polling: true, taskId: "t1", pollProvider: "kie" }) });
    const node = makeNode({ imagesPerRun: 3, selectedModel: { provider: "fal", modelId: "fal-ai/other", displayName: "Other" } });
    const ctx = makeCtx(node);
    await expect(executeNanoBanana(ctx)).rejects.toThrow(/cannot be sent several at once/);
    const patches = (ctx.updateNodeData as ReturnType<typeof vi.fn>).mock.calls.map(call => call[1]);
    expect(patches.some(patch => patch.pendingTask)).toBe(false);
  });

  it("falls back to the fallback model when every request of the primary fails, with the same count", async () => {
    mockFetch.mockImplementation(async (_url, init) => (JSON.parse(init.body).selectedModel.provider === "gemini" ? fail("down") : ok("fb")));
    const node = makeNode({ imagesPerRun: 2, fallbackModel: { provider: "fal", modelId: "fal-ai/other", displayName: "Other" } });
    const ctx = makeCtx(node);
    await executeNanoBanana(ctx);
    expect(mockFetch).toHaveBeenCalledTimes(4);
    const withImages = (ctx.updateNodeData as ReturnType<typeof vi.fn>).mock.calls.map(call => call[1]).filter(patch => patch.outputImages);
    expect(withImages.pop()).toMatchObject({ outputImages: ["fb", "fb"] });
    expect(lastUpdate(ctx)).toMatchObject({ __usedFallback: true });
  });

  it("composes with the run bar's batch tag: every image's carousel entry carries it", async () => {
    mockFetch.mockImplementation(async (url: string) => (url === "/api/save-generation" ? { ok: true, json: async () => ({ success: true }) } : ok("x")));
    const batch = { id: "b1", index: 2, total: 5 } as never;
    const ctx = makeCtx(makeNode({ imagesPerRun: 2 }), { batch, generationsPath: "/tmp/generations" });
    await executeNanoBanana(ctx);
    const patch = lastUpdate(ctx);
    expect(patch.outputImages).toHaveLength(2);
    expect(patch.imageHistory).toHaveLength(2);
    for (const entry of patch.imageHistory) expect(entry.batch).toEqual(batch);
  });

  it("runs as one request when the setting is 1 or unset", async () => {
    mockFetch.mockResolvedValue(ok("solo"));
    await executeNanoBanana(makeCtx(makeNode()));
    await executeNanoBanana(makeCtx(makeNode({ imagesPerRun: 1 })));
    expect(mockFetch).toHaveBeenCalledTimes(2);
  });
});

describe("runRequests and mergeOutcomes", () => {
  it("keeps request order and the in-flight limit", async () => {
    let inFlight = 0;
    let peak = 0;
    const outcomes = await runRequests([1, 1, 1, 1, 1, 1], async (_count, index) => {
      inFlight++;
      peak = Math.max(peak, inFlight);
      await new Promise(resolve => setTimeout(resolve, (6 - index) * 2));
      inFlight--;
      return { success: true, image: `i${index}` };
    }, { limit: 2 });
    expect(peak).toBe(2);
    expect(outcomes.map(outcome => (outcome.ok ? outcome.result.image : null))).toEqual(["i0", "i1", "i2", "i3", "i4", "i5"]);
  });

  it("merges generation metadata: cost and usage added up", () => {
    const generation = (amount: number) => ({ modelId: "m", parameters: {}, usage: { textInputTokens: 10, imageInputTokens: 0, imageOutputTokens: 100 }, cost: { amount, currency: "USD" as const, estimated: true } });
    const merged = mergeOutcomes([
      { ok: true, count: 1, result: { success: true, image: "a", images: ["a"], generation: generation(0.1) } },
      { ok: true, count: 1, result: { success: true, image: "b", images: ["b"], generation: generation(0.2) } },
    ]);
    expect(merged.result.images).toEqual(["a", "b"]);
    expect(merged.result.generation?.cost?.amount).toBeCloseTo(0.3);
    expect(merged.result.generation?.usage?.imageOutputTokens).toBe(200);
    expect(merged.note).toBeUndefined();
  });

  it("drops a cost that not every request reported", () => {
    const merged = mergeOutcomes([
      { ok: true, count: 1, result: { success: true, image: "a", images: ["a"], generation: { modelId: "m", parameters: {}, cost: { amount: 0.1, currency: "USD", estimated: true } } } },
      { ok: true, count: 1, result: { success: true, image: "b", images: ["b"], generation: { modelId: "m", parameters: {} } } },
    ]);
    expect(merged.result.generation?.cost).toBeUndefined();
  });

  it("reads a request that succeeded without an image as a loss", () => {
    const merged = mergeOutcomes([
      { ok: true, count: 1, result: { success: true, image: "a", images: ["a"] } },
      { ok: true, count: 1, result: { success: true } },
    ]);
    expect(merged.note).toBe("1 of 2 images succeeded: A request returned no image.");
    expect(merged.succeededUnits).toBe(1);
  });
});
