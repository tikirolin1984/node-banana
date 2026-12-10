// @vitest-environment node
import sharp from "sharp";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { generateWithGeminiNb3 } from "../gemini-nb3";

const mockFetch = vi.fn();

// The transport (node:https, no 5-minute header limit) is tested in longRequest.test.ts;
// here it stands in for fetch so the requests and answers can be scripted.
vi.mock("../longRequest", () => ({
  postJsonLong: (url: string, init: { headers: Record<string, string>; body: string; signal?: AbortSignal }) =>
    fetch(url, { method: "POST", headers: init.headers, body: init.body, signal: init.signal }),
}));

async function png(width: number, height: number, channels: 3 | 4 = 3): Promise<string> {
  const buffer = await sharp({ create: { width, height, channels, background: { r: 10, g: 120, b: 200, alpha: 1 } } }).png().toBuffer();
  return `data:image/png;base64,${buffer.toString("base64")}`;
}
async function jpeg(width: number, height: number): Promise<string> {
  const buffer = await sharp({ create: { width, height, channels: 3, background: "#336699" } }).jpeg().toBuffer();
  return `data:image/jpeg;base64,${buffer.toString("base64")}`;
}

const ok = (steps: unknown[], extra: Record<string, unknown> = {}) =>
  new Response(JSON.stringify({ status: "completed", steps, ...extra }), { status: 200, headers: { "Content-Type": "application/json" } });
const imagesStep = (...parts: Array<[string, string]>) => ({
  type: "model_output",
  content: parts.map(([data, mime_type]) => ({ type: "image", data, mime_type })),
});
const sent = (call = 0) => JSON.parse(mockFetch.mock.calls[call][1].body as string) as Record<string, any>;

beforeEach(() => {
  process.env.NODE_BANANA_RETRY_DELAY_MS = "0";
  mockFetch.mockReset();
  vi.stubGlobal("fetch", mockFetch);
  vi.spyOn(console, "log").mockImplementation(() => undefined);
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  delete process.env.NODE_BANANA_RETRY_DELAY_MS;
});

describe("Nano Banana 3 provider", () => {
  it("posts to the Interactions API with the key and API revision, and returns the image", async () => {
    mockFetch.mockResolvedValue(ok([imagesStep(["UE5H", "image/png"])]));
    const result = await generateWithGeminiNb3({
      apiKey: "key-1",
      prompt: "a brass compass",
      parameters: { aspectRatio: "1:1", resolution: "2K", background: "transparent", outputFormat: "png" },
    });
    expect(mockFetch).toHaveBeenCalledTimes(1);
    const [url, init] = mockFetch.mock.calls[0];
    expect(url).toBe("https://generativelanguage.googleapis.com/v1beta/interactions");
    expect(init.method).toBe("POST");
    expect(init.headers).toEqual({ "Content-Type": "application/json", "x-goog-api-key": "key-1", "Api-Revision": "2026-05-20" });
    expect(sent()).toEqual({
      model: "gemini-nano-banana-3",
      input: [{ type: "text", text: "a brass compass" }],
      store: false,
      response_modalities: ["text", "image"],
      generation_config: { thinking_level: "medium" },
      response_format: { type: "image", aspect_ratio: "1:1", image_size: "2K", background: "transparent", mime_type: "image/png" },
    });
    expect(result.success).toBe(true);
    expect(result.outputs).toEqual([{ type: "image", data: "data:image/png;base64,UE5H" }]);
    expect(result.generation).toMatchObject({
      modelId: "gemini-nano-banana-3",
      background: "transparent",
      outputFormat: "png",
      cost: { amount: 0.0504, currency: "USD", estimated: true },
      parameters: { task: "generate", imageSize: "2K" },
    });
  });

  it("returns every image of the run, in order (layer decomposition)", async () => {
    mockFetch.mockResolvedValue(
      ok([
        imagesStep(["TDA=", "image/png"]),
        { type: "model_output", content: [{ type: "text", text: "Layers" }, { type: "image", data: "TDE=", mime_type: "image/png" }, { type: "image", data: "TDI=", mime_type: "image/png" }] },
      ]),
    );
    const result = await generateWithGeminiNb3({
      apiKey: "k",
      prompt: "background, the cat",
      images: [await png(1500, 2000)],
      parameters: { task: "layer_decomposition", resolution: "2K" },
    });
    expect(result.outputs?.map((o) => o.data)).toEqual(["data:image/png;base64,TDA=", "data:image/png;base64,TDE=", "data:image/png;base64,TDI="]);
    expect(sent().response_format).toEqual({ type: "image", aspect_ratio: "3:4", image_size: "2K", mime_type: "image/png" });
    expect(result.generation?.cost?.amount).toBeCloseTo(3 * 0.0504, 6);
  });

  it("returns the PNG preview first and the SVG second for a layered SVG", async () => {
    mockFetch.mockResolvedValue(ok([imagesStep(["PHN2Zz4=", "image/svg+xml"], ["UE5H", "image/png"])]));
    const result = await generateWithGeminiNb3({ apiKey: "k", prompt: "a jazz poster", parameters: { task: "svg_layering", aspectRatio: "3:4", resolution: "2K", useGoogleSearch: true } });
    expect(result.outputs?.map((o) => o.data)).toEqual(["data:image/png;base64,UE5H", "data:image/svg+xml;base64,PHN2Zz4="]);
    const body = sent();
    expect(body.generation_config).toEqual({ image_config: { task: "svg_layering" }, thinking_level: "medium" });
    expect(body.tools).toBeUndefined();
    expect(result.generation?.outputFormat).toBe("png");
  });

  it("upscales every input in order, sends no text and no aspect ratio", async () => {
    mockFetch.mockResolvedValue(ok([imagesStep(["VVAx", "image/png"], ["VVAy", "image/png"])]));
    const first = await png(640, 480);
    const second = await jpeg(512, 512);
    const result = await generateWithGeminiNb3({
      apiKey: "k",
      prompt: "should not be sent",
      images: [first, second],
      parameters: { task: "upscale", resolution: "4K", aspectRatio: "16:9", useImageSearch: true },
    });
    const body = sent();
    expect(body.input.map((p: { type: string; mime_type?: string }) => [p.type, p.mime_type])).toEqual([["image", "image/png"], ["image", "image/jpeg"]]);
    expect(body.generation_config).toEqual({ image_config: { task: "upscale" } });
    expect(body.response_format).toEqual({ type: "image", image_size: "4K" });
    expect(body.tools).toBeUndefined();
    expect(JSON.stringify(body)).not.toContain("should not be sent");
    expect(result.outputs).toHaveLength(2);
    // two outputs at 4K plus the 1,120 input tokens of each upscaled image
    expect(result.generation?.cost?.amount).toBeCloseTo(2 * 0.113 + 2 * 0.00168, 6);
  });

  it("rejects an 8K upscale of a small input before calling Google", async () => {
    const result = await generateWithGeminiNb3({ apiKey: "k", prompt: "", images: [await png(1024, 1024)], parameters: { task: "upscale", resolution: "8K" } });
    expect(result).toMatchObject({ success: false, statusCode: 400 });
    expect(result.error).toMatch(/too small for 8K/);
    expect(mockFetch).not.toHaveBeenCalled();
  });

  describe("mask editing", () => {
    it("annotates base_image and mask, and sends the mask once (not as a reference)", async () => {
      mockFetch.mockResolvedValue(ok([imagesStep(["RURJVA==", "image/png"])]));
      const base = await png(800, 600);
      const mask = await png(800, 600);
      const result = await generateWithGeminiNb3({
        apiKey: "k",
        prompt: "Replace the mug inside the masked area",
        // the executor's `images` holds every connected image, the mask too
        images: [base, mask],
        dynamicInputs: { image: base, mask },
        parameters: { aspectRatio: "1:1", resolution: "2K" },
      });
      expect(result.success).toBe(true);
      const input = sent().input as Array<Record<string, any>>;
      expect(input.map((p) => p.type)).toEqual(["image", "image", "text"]);
      expect(input[0].annotations).toEqual([{ type: "image_metadata", reference_type: "base_image" }]);
      expect(input[1].annotations).toEqual([{ type: "image_metadata", reference_type: "mask" }]);
      expect(input[0].data).toBe(base.split(",")[1]);
      expect(input[1].data).toBe(mask.split(",")[1]);
      expect(sent().response_format).toEqual({ type: "image", image_size: "2K" });
    });

    it("without a schema the mask is taken out of the top-level images list", async () => {
      mockFetch.mockResolvedValue(ok([imagesStep(["QQ==", "image/png"])]));
      const base = await png(640, 640);
      const mask = await png(640, 640, 4);
      await generateWithGeminiNb3({ apiKey: "k", prompt: "edit", images: [base, mask], dynamicInputs: { mask }, parameters: {} });
      expect((sent().input as unknown[]).length).toBe(3);
    });

    it("rejects a mask whose pixel size differs from the image", async () => {
      const result = await generateWithGeminiNb3({
        apiKey: "k",
        prompt: "edit",
        images: [await png(800, 600), await png(800, 601)],
        dynamicInputs: { image: await png(800, 600), mask: await png(800, 601) },
        parameters: {},
      });
      expect(result).toMatchObject({ success: false, statusCode: 400 });
      expect(result.error).toMatch(/mask is 800x601 px but the image is 800x600 px/);
      expect(mockFetch).not.toHaveBeenCalled();
    });

    it("rejects a mask with several base images, and a JPEG mask", async () => {
      const a = await png(100, 100);
      const several = await generateWithGeminiNb3({ apiKey: "k", prompt: "edit", dynamicInputs: { image: [a, a], mask: a }, parameters: {} });
      expect(several.error).toMatch(/exactly one base image/);
      const jpegMask = await generateWithGeminiNb3({ apiKey: "k", prompt: "edit", dynamicInputs: { image: a, mask: await jpeg(100, 100) }, parameters: {} });
      expect(jpegMask.error).toMatch(/lossless PNG/);
      expect(mockFetch).not.toHaveBeenCalled();
    });
  });

  describe("failures", () => {
    const run = (parameters: Record<string, unknown> = {}) => generateWithGeminiNb3({ apiKey: "k", prompt: "a fox", parameters });
    const failure = (status: number, message: string, headers: Record<string, string> = {}) =>
      new Response(JSON.stringify({ error: { code: status, message, status: "X" } }), { status, headers });

    it("explains a text-only answer (a refusal)", async () => {
      mockFetch.mockResolvedValue(ok([{ type: "model_output", content: [{ type: "text", text: "I can't help with that image." }] }]));
      const result = await run();
      expect(result).toMatchObject({ success: false, errorCode: "no_image" });
      expect(result.error).toBe("Nano Banana 3 returned no image: I can't help with that image.");
    });

    it("401/403 name the key and the missing free tier", async () => {
      mockFetch.mockResolvedValue(failure(403, "API key not valid"));
      const result = await run();
      expect(result).toMatchObject({ success: false, statusCode: 403, errorCode: "auth" });
      expect(result.error).toMatch(/no free tier/);
      expect(result.error).toMatch(/paid Gemini API plan/);
      mockFetch.mockResolvedValue(failure(401, "Unauthorized"));
      expect((await run()).statusCode).toBe(401);
      expect(mockFetch).toHaveBeenCalledTimes(2);
    });

    it("429 reports Retry-After and is not retried", async () => {
      mockFetch.mockResolvedValue(failure(429, "Quota exceeded", { "Retry-After": "17" }));
      const result = await run();
      expect(result).toMatchObject({ success: false, statusCode: 429, errorCode: "rate_limited", retryAfter: "17" });
      expect(result.error).toMatch(/Try again in 17 s/);
      expect(mockFetch).toHaveBeenCalledTimes(1);
    });

    it("retries a transient 503 and then succeeds", async () => {
      mockFetch.mockResolvedValueOnce(failure(503, "overloaded")).mockResolvedValueOnce(failure(502, "bad gateway")).mockResolvedValueOnce(ok([imagesStep(["QQ==", "image/png"])]));
      const result = await run();
      expect(result.success).toBe(true);
      expect(mockFetch).toHaveBeenCalledTimes(3);
    });

    it("gives up on a persistent 503 with the last answer", async () => {
      mockFetch.mockImplementation(async () => failure(503, "The model is overloaded"));
      const result = await run();
      expect(result).toMatchObject({ success: false, statusCode: 503, errorCode: "upstream_unavailable" });
      expect(result.error).toMatch(/temporarily unavailable/);
      expect(mockFetch).toHaveBeenCalledTimes(3);
    });

    it("a 400 carries Google's message and is final", async () => {
      mockFetch.mockResolvedValue(failure(400, "Invalid value at response_format"));
      const result = await run();
      expect(result).toMatchObject({ success: false, statusCode: 400 });
      expect(result.error).toMatch(/Invalid value at response_format/);
      expect(mockFetch).toHaveBeenCalledTimes(1);
    });

    it("an unfinished interaction is an error even with a body", async () => {
      mockFetch.mockResolvedValue(new Response(JSON.stringify({ status: "failed", error: { message: "blocked" }, steps: [] })));
      const result = await run();
      expect(result.success).toBe(false);
      expect(result.error).toMatch(/blocked/);
    });

    it("cancellation by the caller answers 499 and passes the signal to fetch", async () => {
      const controller = new AbortController();
      mockFetch.mockImplementation(
        (_url: string, init: RequestInit) =>
          new Promise((_resolve, reject) => {
            init.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")));
          }),
      );
      const pending = generateWithGeminiNb3({ apiKey: "k", prompt: "a fox", parameters: {}, signal: controller.signal });
      await vi.waitFor(() => expect(mockFetch).toHaveBeenCalled());
      controller.abort();
      const result = await pending;
      expect(result).toMatchObject({ success: false, statusCode: 499, errorCode: "cancelled" });
    });

    it("a request that outlives its deadline answers 504", async () => {
      const timeout = vi.spyOn(AbortSignal, "timeout").mockImplementation(() => {
        const controller = new AbortController();
        controller.abort(new DOMException("timed out", "TimeoutError"));
        return controller.signal;
      });
      mockFetch.mockImplementation((_url: string, init: RequestInit) => Promise.reject(init.signal?.reason ?? new DOMException("timed out", "TimeoutError")));
      const result = await run();
      expect(result).toMatchObject({ success: false, statusCode: 504, errorCode: "timeout" });
      expect(result.error).toMatch(/timed out after 5 minutes/);
      timeout.mockRestore();
    });

    it("layer decomposition and layered SVG get 9 minutes, generation 5", async () => {
      const timeouts: number[] = [];
      const real = AbortSignal.timeout.bind(AbortSignal);
      vi.spyOn(AbortSignal, "timeout").mockImplementation((ms: number) => {
        timeouts.push(ms);
        return real(ms);
      });
      mockFetch.mockImplementation(async () => ok([imagesStep(["QQ==", "image/png"])]));
      await run();
      await run({ task: "svg_layering" });
      await generateWithGeminiNb3({ apiKey: "k", prompt: "", images: [await png(300, 300)], parameters: { task: "layer_decomposition" } });
      // each run first bounds the input reads (2 minutes where images are read), then the request
      expect(timeouts.filter((ms) => ms >= 300_000)).toEqual([5 * 60_000, 9 * 60_000, 9 * 60_000]);
    });

    it("refuses an unreadable image input", async () => {
      const result = await generateWithGeminiNb3({ apiKey: "k", prompt: "edit", images: ["data:text/plain;base64,aGVsbG8="], parameters: {} });
      expect(result).toMatchObject({ success: false, statusCode: 400 });
      expect(result.error).toMatch(/Image 1/);
    });
  });
});
