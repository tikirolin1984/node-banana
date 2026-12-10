// @vitest-environment node
import sharp from "sharp";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { generateWithOpenAI } from "../openai";
import type { GenerationInput } from "@/lib/providers/types";

const mockFetch = vi.fn();
const input = (overrides: Partial<GenerationInput> = {}): GenerationInput => ({
  model: { id: "gpt-image-2.5-sunburst", name: "GPT Image 2.5 Sunburst", provider: "openai", capabilities: ["text-to-image", "image-to-image"], description: null },
  prompt: "A small red house", ...overrides,
});
const success = (extra = {}) => new Response(JSON.stringify({ data: [{ b64_json: "aW1hZ2U=" }], ...extra }));
beforeEach(() => { mockFetch.mockReset(); vi.stubGlobal("fetch", mockFetch); });
afterEach(() => vi.unstubAllGlobals());

describe("OpenAI Images provider", () => {
  it.each(["sunburst", "flare"])("generates with %s and all supported parameters", async variant => {
    const request = input({ parameters: { size: "2048x1152", quality: "xhigh", output_format: "webp", background: "transparent", output_compression: 80, ignored: true } });
    request.model.id = `gpt-image-2.5-${variant}`;
    mockFetch.mockResolvedValue(success({ output_format: "webp", size: "2048x1152", usage: { input_tokens_details: { text_tokens: 100, image_tokens: 0 }, output_tokens: 2000 } }));
    const result = await generateWithOpenAI("test", "test-key", request);
    expect(mockFetch.mock.calls[0][0]).toBe("https://api.openai.com/v1/images/generations");
    expect(JSON.parse(mockFetch.mock.calls[0][1].body)).toEqual({ model: request.model.id, prompt: request.prompt, size: "2048x1152", quality: "xhigh", output_format: "webp", background: "transparent", output_compression: 80, n: 1 });
    expect(result.outputs?.[0].data).toBe("data:image/webp;base64,aW1hZ2U=");
    expect(result.generation?.usage).toEqual({ textInputTokens: 100, imageInputTokens: 0, imageOutputTokens: 2000 });
  });

  it("sends every reference in order with correct MIME types and edit settings", async () => {
    mockFetch.mockResolvedValue(success({ output_format: "jpeg" }));
    const result = await generateWithOpenAI("test", "key", input({
      images: ["data:image/png;base64,b25l", "data:image/webp;base64,dHdv"],
      parameters: { output_format: "jpeg", output_compression: 75, size: "1536x864", quality: "max" },
    }));
    expect(mockFetch.mock.calls[0][0]).toBe("https://api.openai.com/v1/images/edits");
    const form: FormData = mockFetch.mock.calls[0][1].body;
    const files = form.getAll("image[]") as File[];
    expect(files.map(file => [file.name, file.type])).toEqual([["reference-1.png", "image/png"], ["reference-2.webp", "image/webp"]]);
    expect(await Promise.all(files.map(file => file.text()))).toEqual(["one", "two"]);
    expect(form.get("quality")).toBe("max");
    expect(form.get("size")).toBe("1536x864");
    expect(form.get("output_compression")).toBe("75");
    expect(result.outputs?.[0].data).toContain("data:image/jpeg;");
  });

  it("reads a reference with no media type, or with parameters, by its bytes", async () => {
    mockFetch.mockResolvedValue(success());
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]);
    await generateWithOpenAI("test", "key", input({
      images: [`data:;base64,${png.toString("base64")}`, `data:image/png;charset=binary;base64,${png.toString("base64")}`],
    }));
    const files = (mockFetch.mock.calls[0][1].body as FormData).getAll("image[]") as File[];
    expect(files.map(file => [file.name, file.type])).toEqual([["reference-1.png", "image/png"], ["reference-2.png", "image/png"]]);
    expect(Buffer.from(await files[0].arrayBuffer()).equals(png)).toBe(true);
  });

  it("uses schema-connected images when the ordinary images list is empty", async () => {
    mockFetch.mockResolvedValue(success());
    await generateWithOpenAI("test", "key", input({ images: [], dynamicInputs: { image: ["data:image/png;base64,b25l"] } }));
    expect(mockFetch.mock.calls[0][0]).toContain("/edits");
  });

  it.each([
    { parameters: { size: "512x512" } },
    { parameters: { quality: "extreme" } },
    { parameters: { background: "transparent", output_format: "jpeg" } },
    { parameters: { n: 11 } },
    { parameters: { n: 0 } },
    { parameters: { n: 2.5 } },
    { model: { id: "gpt-image-2.6-flare", name: "GPT Image 2.6 Flare", provider: "openai", capabilities: ["text-to-image"], description: null }, parameters: { output_format: "svg", n: 2 } },
    { images: Array(17).fill("data:image/png;base64,b25l") },
    { images: ["https://example.com/image.png"] },
    { images: ["data:text/html;base64,b25l"] },
    { images: ["data:image/png;base64,!!!"] },
    { prompt: "" },
  ])("rejects invalid input without an upstream request: %j", async overrides => {
    const result = await generateWithOpenAI("test", "key", input(overrides));
    expect(result.success).toBe(false);
    expect(result.statusCode).toBe(400);
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("omits compression for PNG and keeps absent usage unknown", async () => {
    mockFetch.mockResolvedValue(success());
    const result = await generateWithOpenAI("test", "key", input({ parameters: { output_compression: 100 } }));
    expect(JSON.parse(mockFetch.mock.calls[0][1].body)).not.toHaveProperty("output_compression");
    expect(result.generation?.usage).toBeUndefined();
  });

  it("preserves moderation status, code and message", async () => {
    mockFetch.mockResolvedValue(new Response(JSON.stringify({ error: { code: "moderation_blocked", type: "image_generation_user_error", message: "Please revise the prompt." } }), { status: 400 }));
    expect(await generateWithOpenAI("test", "key", input())).toMatchObject({ success: false, statusCode: 400, errorCode: "moderation_blocked", error: expect.stringContaining("revise the prompt") });
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it("keeps quota errors distinct from transient rate limits", async () => {
    mockFetch.mockResolvedValue(new Response(JSON.stringify({ error: { code: "insufficient_quota", message: "Check your billing details." } }), { status: 429, headers: { "Retry-After": "30" } }));
    const result = await generateWithOpenAI("test", "key", input());
    expect(result).toMatchObject({ statusCode: 429, errorCode: "insufficient_quota", retryAfter: "30" });
    expect(result.error).not.toContain("Rate limit");
  });

  it("propagates caller cancellation to the upstream fetch", async () => {
    const controller = new AbortController();
    mockFetch.mockImplementation((_url, init) => new Promise((_resolve, reject) => {
      init.signal.addEventListener("abort", () => reject(init.signal.reason));
      controller.abort();
    }));
    expect(await generateWithOpenAI("test", "key", input({ signal: controller.signal }))).toMatchObject({ statusCode: 499, errorCode: "cancelled" });
    expect(mockFetch.mock.calls[0][1].signal.aborted).toBe(true);
  });

  it("does not submit an already cancelled request", async () => {
    expect(await generateWithOpenAI("test", "key", input({ signal: AbortSignal.abort() }))).toMatchObject({ errorCode: "cancelled" });
    expect(mockFetch).not.toHaveBeenCalled();
  });
});

const SVG = '<?xml version="1.0" encoding="UTF-8"?><svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 8 8"><rect width="8" height="8"/></svg>';
const svgB64 = Buffer.from(SVG).toString("base64");
const gifB64 = Buffer.concat([Buffer.from("GIF89a"), Buffer.from([1, 0, 1, 0, 0x80, 0, 0, 0, 0, 0, 0x3b])]).toString("base64");
const pngB64 = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]).toString("base64");
const png = `data:image/png;base64,${pngB64}`;
const model26 = (id = "gpt-image-2.6-flare") => ({ id, name: "GPT Image 2.6 Flare", provider: "openai" as const, capabilities: ["text-to-image" as const, "image-to-image" as const], description: null });
const usage = { input_tokens_details: { text_tokens: 100, image_tokens: 0 }, output_tokens: 1000 };
const body = (call = 0) => JSON.parse(mockFetch.mock.calls[call][1].body);

describe("OpenAI Images provider: SVG output", () => {
  it("requests SVG with no compression, no svg object by default, and returns an svg data URL", async () => {
    mockFetch.mockResolvedValue(success({ data: [{ b64_json: svgB64 }], output_format: "svg", usage }));
    const result = await generateWithOpenAI("t", "k", input({ model: model26(), parameters: { output_format: "svg", output_compression: 80, frame_count: 9, svg_model: "", quality: "high" } }));
    expect(mockFetch.mock.calls[0][0]).toBe("https://api.openai.com/v1/images/generations");
    expect(body()).toEqual({ model: "gpt-image-2.6-flare", prompt: "A small red house", size: "auto", quality: "high", background: "auto", output_format: "svg", n: 1 });
    expect(result.outputs?.[0].data).toBe(`data:image/svg+xml;base64,${svgB64}`);
    expect(Buffer.from(result.outputs![0].data.split(",")[1], "base64").toString("utf8")).toBe(SVG);
    expect(result.generation?.outputFormat).toBe("svg");
  });

  it("sends svg.model and svg.reasoning.effort in JSON only when set", async () => {
    mockFetch.mockResolvedValue(success({ data: [{ b64_json: svgB64 }] }));
    await generateWithOpenAI("t", "k", input({ model: model26(), parameters: { output_format: "svg", svg_model: " gpt-5.5 ", svg_reasoning_effort: "low" } }));
    expect(body().svg).toEqual({ model: "gpt-5.5", reasoning: { effort: "low" } });
    expect(body()).not.toHaveProperty("svg_model");
    mockFetch.mockClear();
    mockFetch.mockResolvedValue(success({ data: [{ b64_json: svgB64 }] }));
    await generateWithOpenAI("t", "k", input({ model: model26(), parameters: { output_format: "svg", svg_model: "gpt-5.5" } }));
    expect(body().svg).toEqual({ model: "gpt-5.5" });
  });

  it("sends svg[model] and svg[reasoning][effort] as multipart fields on edits, with raster references", async () => {
    mockFetch.mockResolvedValue(success({ data: [{ b64_json: svgB64 }] }));
    const result = await generateWithOpenAI("t", "k", input({ model: model26(), images: [png], parameters: { output_format: "svg", svg_model: "gpt-5.5", svg_reasoning_effort: "high", output_compression: 50 } }));
    expect(mockFetch.mock.calls[0][0]).toBe("https://api.openai.com/v1/images/edits");
    const form: FormData = mockFetch.mock.calls[0][1].body;
    expect(form.get("output_format")).toBe("svg");
    expect(form.get("svg[model]")).toBe("gpt-5.5");
    expect(form.get("svg[reasoning][effort]")).toBe("high");
    expect(form.has("output_compression")).toBe(false);
    expect(form.has("svg_model")).toBe(false);
    expect((form.getAll("image[]") as File[]).map(f => f.name)).toEqual(["reference-1.png"]);
    expect(result.outputs?.[0].data).toMatch(/^data:image\/svg\+xml;base64,/);
  });

  it("reports no exact-looking cost for SVG, but still reports the real token usage; other formats keep the estimate", async () => {
    mockFetch.mockResolvedValue(success({ data: [{ b64_json: svgB64 }], usage }));
    const svg = await generateWithOpenAI("t", "k", input({ model: model26(), parameters: { output_format: "svg" } }));
    expect(svg.generation?.cost).toBeUndefined();
    expect(svg.generation?.usage).toEqual({ textInputTokens: 100, imageInputTokens: 0, imageOutputTokens: 1000 });
    mockFetch.mockResolvedValue(success({ data: [{ b64_json: gifB64 }], usage }));
    const gif = await generateWithOpenAI("t", "k", input({ model: model26(), parameters: { output_format: "gif" } }));
    expect(gif.generation?.cost).toEqual({ amount: 0.0305, currency: "USD", estimated: true });
  });

  it("fails clearly when SVG was requested but something else came back", async () => {
    mockFetch.mockResolvedValue(success({ data: [{ b64_json: pngB64 }], output_format: "png" }));
    const result = await generateWithOpenAI("t", "k", input({ model: model26(), parameters: { output_format: "svg" } }));
    expect(result).toMatchObject({ success: false, statusCode: 502, errorCode: "unexpected_output_format", error: expect.stringContaining("SVG output was requested but OpenAI returned PNG") });
    mockFetch.mockResolvedValue(success({ data: [{ b64_json: "aW1hZ2U=" }], output_format: "svg" }));
    expect(await generateWithOpenAI("t", "k", input({ model: model26(), parameters: { output_format: "svg" } }))).toMatchObject({ success: false, error: expect.stringContaining("unrecognised data") });
  });

  it("rejects SVG on models before 2.6, and an SVG reasoning effort without an author model, without a request", async () => {
    for (const parameters of [{ output_format: "svg" }, { output_format: "gif" }]) {
      const result = await generateWithOpenAI("t", "k", input({ parameters }));
      expect(result).toMatchObject({ success: false, statusCode: 400, error: expect.stringContaining("2.6") });
    }
    expect(await generateWithOpenAI("t", "k", input({ model: model26(), parameters: { output_format: "svg", svg_reasoning_effort: "low" } }))).toMatchObject({ success: false, statusCode: 400, error: expect.stringContaining("author model") });
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("explains an SVG reference is not accepted by edits, naming the format", async () => {
    const svgRef = `data:image/svg+xml;base64,${svgB64}`;
    const result = await generateWithOpenAI("t", "k", input({ model: model26(), images: [svgRef], parameters: { output_format: "svg" } }));
    expect(result).toMatchObject({ success: false, statusCode: 400, errorCode: "invalid_image", error: expect.stringContaining("SVG") });
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("keeps OpenAI's message and adds guidance when SVG access is missing", async () => {
    mockFetch.mockResolvedValue(new Response(JSON.stringify({ error: { message: "SVG output is not enabled for this project.", code: "invalid_request_error" } }), { status: 400 }));
    const result = await generateWithOpenAI("t", "k", input({ model: model26(), parameters: { output_format: "svg" } }));
    expect(result.error).toContain("SVG output is not enabled for this project.");
    expect(result.error).toContain("SVG model selection");
  });
});

describe("OpenAI Images provider: animated GIF output", () => {
  it("sends frame_count and frame_duration_ms, never output_compression, and returns a gif data URL", async () => {
    mockFetch.mockResolvedValue(success({ data: [{ b64_json: gifB64 }], output_format: "gif" }));
    const result = await generateWithOpenAI("t", "k", input({ model: model26("gpt-image-2.6-sunburst"), parameters: { output_format: "gif", frame_count: 12, frame_duration_ms: 120, output_compression: 70, svg_model: "x", size: "512x512" } }));
    expect(body()).toEqual({ model: "gpt-image-2.6-sunburst", prompt: "A small red house", size: "512x512", quality: "auto", background: "auto", output_format: "gif", n: 1, frame_count: 12, frame_duration_ms: 120 });
    expect(result.outputs?.[0].data).toBe(`data:image/gif;base64,${gifB64}`);
    expect(result.generation).toMatchObject({ outputFormat: "gif", parameters: { frame_count: 12, frame_duration_ms: 120 } });
  });

  it("sends GIF fields in multipart edits with reference frames", async () => {
    mockFetch.mockResolvedValue(success({ data: [{ b64_json: gifB64 }] }));
    await generateWithOpenAI("t", "k", input({ model: model26(), images: [png], parameters: { output_format: "gif", frame_count: 4 } }));
    const form: FormData = mockFetch.mock.calls[0][1].body;
    expect(form.get("frame_count")).toBe("4");
    expect(form.has("frame_duration_ms")).toBe(false);
    expect(form.get("output_format")).toBe("gif");
  });

  it("does not send stale frame settings after switching from GIF to PNG, nor stale svg ones", async () => {
    mockFetch.mockResolvedValue(success({ data: [{ b64_json: pngB64 }] }));
    await generateWithOpenAI("t", "k", input({ model: model26(), parameters: { output_format: "png", frame_count: 9, frame_duration_ms: 200, svg_model: "gpt-5.5", svg_reasoning_effort: "low", output_compression: 100 } }));
    expect(body()).toEqual({ model: "gpt-image-2.6-flare", prompt: "A small red house", size: "auto", quality: "auto", background: "auto", output_format: "png", n: 1 });
    expect(mockFetch.mock.calls[0][1].body).not.toContain("svg");
  });

  it.each([
    { frame_count: 1 }, { frame_count: 17 }, { frame_count: 2.5 }, { frame_duration_ms: 10 }, { frame_duration_ms: 2001 }, { background: "transparent" }, { size: "1000x1000" },
  ])("rejects an invalid GIF request %j without an upstream call", async extra => {
    const result = await generateWithOpenAI("t", "k", input({ model: model26(), parameters: { output_format: "gif", ...extra } }));
    expect(result).toMatchObject({ success: false, statusCode: 400, errorCode: "invalid_parameters" });
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("accepts small GIF frame sizes that are valid multiples of 16", async () => {
    mockFetch.mockResolvedValue(success({ data: [{ b64_json: gifB64 }] }));
    expect((await generateWithOpenAI("t", "k", input({ model: model26(), parameters: { output_format: "gif", size: "256x256" } }))).success).toBe(true);
  });

  it("explains a GIF access rejection and keeps OpenAI's message", async () => {
    mockFetch.mockResolvedValue(new Response(JSON.stringify({ error: { message: "Requires access to the GIF preview for the selected model.", type: "invalid_request_error" } }), { status: 403 }));
    const result = await generateWithOpenAI("t", "k", input({ model: model26(), parameters: { output_format: "gif" } }));
    expect(result).toMatchObject({ success: false, statusCode: 403 });
    expect(result.error).toContain("GIF preview");
    expect(result.error).toContain("isn't available for this OpenAI project");
    expect(result.error).toContain("Requires access to the GIF preview for the selected model.");
  });

  it("suggests fewer frames or a smaller size when the GIF exceeds limits", async () => {
    mockFetch.mockResolvedValue(new Response(JSON.stringify({ error: { message: "The total pixel budget for this request was exceeded." } }), { status: 400 }));
    const result = await generateWithOpenAI("t", "k", input({ model: model26(), parameters: { output_format: "gif", frame_count: 16, size: "2048x2048" } }));
    expect(result.error).toContain("total pixel budget");
    expect(result.error).toContain("fewer frames");
  });

  it("does not turn PNG errors into SVG/GIF guidance", async () => {
    mockFetch.mockResolvedValue(new Response(JSON.stringify({ error: { message: "access denied" } }), { status: 403 }));
    const result = await generateWithOpenAI("t", "k", input({ model: model26() }));
    expect(result.error).toBe("GPT Image 2.6 Flare: access denied");
  });
});

describe("OpenAI Images provider: returned bytes", () => {
  it("labels a raster result by its bytes, leaving unrecognisable bytes on the declared format", async () => {
    mockFetch.mockResolvedValue(success({ data: [{ b64_json: pngB64 }], output_format: "jpeg" }));
    const result = await generateWithOpenAI("t", "k", input());
    expect(result.outputs?.[0].data).toBe(`data:image/png;base64,${pngB64}`);
    expect(result.generation?.outputFormat).toBe("png");
  });
});

describe("OpenAI Images provider: markup-guided edits", () => {
  const dataUrl = (mime: string, bytes: Buffer) => `data:${mime};base64,${bytes.toString("base64")}`;
  const solid = (width: number, height: number, channels: 3 | 4, background: Record<string, number>) => sharp({ create: { width, height, channels, background } });
  const photoPng = async (w = 64, h = 48) => dataUrl("image/png", await solid(w, h, 3, { r: 200, g: 200, b: 200 }).png().toBuffer());
  const photoJpeg = async (w = 64, h = 48) => dataUrl("image/jpeg", await solid(w, h, 3, { r: 200, g: 200, b: 200 }).jpeg().toBuffer());
  const photoWebp = async (w = 64, h = 48) => dataUrl("image/webp", await solid(w, h, 3, { r: 200, g: 200, b: 200 }).webp().toBuffer());
  const overlayPng = async (w = 64, h = 48) => dataUrl("image/png", await solid(w, h, 4, { r: 255, g: 0, b: 0, alpha: 0 }).png().toBuffer());
  const flatPng = async (w = 64, h = 48) => dataUrl("image/png", await solid(w, h, 3, { r: 255, g: 0, b: 0 }).png().toBuffer());
  const run = (extra: Partial<Parameters<typeof input>[0]>) => generateWithOpenAI("t", "k", input({ model: model26(), prompt: "Recolor the vase inside the red circle to blue", ...extra }));
  const form = (): FormData => mockFetch.mock.calls[0][1].body;
  const ok = () => mockFetch.mockResolvedValue(success({ data: [{ b64_json: pngB64 }] }));

  it("sends the overlay as `markup` and only the references as image[], even though images lists the overlay too", async () => {
    ok();
    const [photo, ref, overlay] = [await photoJpeg(), await photoWebp(30, 30), await overlayPng()];
    const result = await run({ images: [photo, overlay, ref], dynamicInputs: { image: [photo, ref], markup: overlay } });
    expect(result.success).toBe(true);
    expect(mockFetch.mock.calls[0][0]).toBe("https://api.openai.com/v1/images/edits");
    const f = form();
    const images = f.getAll("image[]") as File[];
    expect(images.map(i => [i.name, i.type])).toEqual([["reference-1.jpg", "image/jpeg"], ["reference-2.webp", "image/webp"]]);
    const markup = f.get("markup") as File;
    expect(markup).toBeInstanceOf(Blob);
    expect(markup.name).toBe("markup.png");
    expect(markup.type).toBe("image/png");
    expect(f.getAll("markup")).toHaveLength(1);
    expect(f.has("mask")).toBe(false);
    // the overlay's own bytes, not re-encoded
    expect(Buffer.from(await markup.arrayBuffer()).toString("base64")).toBe(overlay.split(",")[1]);
    expect(f.get("prompt")).toBe("Recolor the vase inside the red circle to blue");
  });

  it("takes the first image from the connected list when the named image socket is absent", async () => {
    ok();
    const [photo, overlay] = [await photoPng(), await overlayPng()];
    expect((await run({ images: [photo, overlay], dynamicInputs: { markup: overlay } })).success).toBe(true);
    expect((form().getAll("image[]") as File[]).map(i => i.name)).toEqual(["reference-1.png"]);
  });

  it("works on 2.5 models, and with a single (non-array) image value", async () => {
    ok();
    const [photo, overlay] = [await photoPng(), await overlayPng()];
    const result = await run({ model: model26("gpt-image-2.5-flare"), images: [photo, overlay], dynamicInputs: { image: photo, markup: overlay } });
    expect(result.success).toBe(true);
    expect(form().has("markup")).toBe(true);
  });

  it("measures a JPEG or WebP first image against the overlay", async () => {
    ok();
    expect((await run({ images: [await photoWebp(80, 40)], dynamicInputs: { markup: await overlayPng(80, 40) } })).success).toBe(true);
    mockFetch.mockClear();
    const result = await run({ images: [await photoWebp(80, 40)], dynamicInputs: { markup: await overlayPng(40, 80) } });
    expect(result).toMatchObject({ success: false, statusCode: 400, errorCode: "invalid_markup", error: expect.stringContaining("40×80 but the first image is 80×40") });
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("reads the first image's size after EXIF orientation", async () => {
    ok();
    const rotated = dataUrl("image/jpeg", await solid(64, 48, 3, { r: 9, g: 9, b: 9 }).jpeg().withMetadata({ orientation: 6 }).toBuffer());
    expect((await run({ images: [rotated], dynamicInputs: { markup: await overlayPng(48, 64) } })).success).toBe(true);
    mockFetch.mockClear();
    expect((await run({ images: [rotated], dynamicInputs: { markup: await overlayPng(64, 48) } })).error).toContain("must be the same size");
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("fails before calling OpenAI when the overlay and first image differ in size", async () => {
    const result = await run({ images: [await photoPng(64, 48)], dynamicInputs: { image: [await photoPng(64, 48)], markup: await overlayPng(32, 24) } });
    expect(result).toMatchObject({ success: false, statusCode: 400, errorCode: "invalid_markup", error: expect.stringContaining("32×24 but the first image is 64×48") });
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("measures the FIRST reference only; a differently sized second reference is fine", async () => {
    ok();
    const result = await run({ images: [await photoPng(64, 48), await photoPng(10, 10)], dynamicInputs: { markup: await overlayPng(64, 48) } });
    expect(result.success).toBe(true);
    expect(form().getAll("image[]")).toHaveLength(2);
  });

  it("requires an input image for the marks to apply to", async () => {
    const overlay = await overlayPng();
    for (const extra of [{ images: [overlay], dynamicInputs: { markup: overlay } }, { images: [], dynamicInputs: { markup: overlay } }]) {
      const result = await run(extra);
      expect(result).toMatchObject({ success: false, statusCode: 400, errorCode: "invalid_markup", error: expect.stringContaining("needs an input image") });
    }
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("rejects an overlay that is not a PNG, naming what it is", async () => {
    const photo = await photoPng();
    const jpeg = await run({ images: [photo], dynamicInputs: { markup: await photoJpeg() } });
    expect(jpeg).toMatchObject({ success: false, errorCode: "invalid_markup", error: expect.stringContaining("must be a PNG with transparency, but this one is JPEG") });
    expect((await run({ images: [photo], dynamicInputs: { markup: await photoWebp() } })).error).toContain("WEBP");
    expect((await run({ images: [photo], dynamicInputs: { markup: dataUrl("image/png", Buffer.from("not an image")) } })).error).toContain("must be a PNG");
    expect((await run({ images: [photo], dynamicInputs: { markup: "https://example.com/o.png" } })).error).toContain("must contain image data");
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("rejects a PNG without an alpha channel (a flattened image), accepts palette PNGs with transparency", async () => {
    const photo = await photoPng();
    const flat = await run({ images: [photo], dynamicInputs: { markup: await flatPng() } });
    expect(flat.error).toContain("PNG with transparency");
    expect(flat.error).toContain("Overlay output");
    expect(mockFetch).not.toHaveBeenCalled();
    ok();
    const palette = dataUrl("image/png", await solid(64, 48, 4, { r: 255, g: 0, b: 0, alpha: 0 }).png({ palette: true }).toBuffer());
    expect((await run({ images: [photo], dynamicInputs: { markup: palette } })).success).toBe(true);
  });

  it("rejects markup on a model before 2.5 without a request", async () => {
    const [photo, overlay] = [await photoPng(), await overlayPng()];
    const result = await run({ model: model26("gpt-image-1"), images: [photo], dynamicInputs: { markup: overlay } });
    expect(result).toMatchObject({ success: false, statusCode: 400, errorCode: "invalid_markup", error: expect.stringContaining("GPT Image 2.5 or newer") });
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("enforces the 16,777,216-pixel limit on the overlay and on the first image", async () => {
    const big = (w: number, h: number) => dataUrl("image/png", Buffer.from(sharpFreeLargePng(w, h)));
    const small = await photoPng();
    const bigOverlay = await run({ images: [small], dynamicInputs: { markup: big(4097, 4097) } });
    expect(bigOverlay.error).toContain("16,777,216 pixels");
    expect(mockFetch).not.toHaveBeenCalled();
    const bigBase = await solid(4097, 4097, 3, { r: 1, g: 1, b: 1 }).png({ compressionLevel: 9 }).toBuffer();
    const result = await run({ images: [dataUrl("image/png", bigBase)], dynamicInputs: { markup: big(4097, 4097) } });
    expect(result.error).toContain("16,777,216 pixels");
  });

  it("allows SVG and GIF output with markup (the docs do not forbid it) and sends their fields too", async () => {
    mockFetch.mockResolvedValue(success({ data: [{ b64_json: svgB64 }] }));
    const [photo, overlay] = [await photoPng(), await overlayPng()];
    const result = await run({ images: [photo], dynamicInputs: { markup: overlay }, parameters: { output_format: "svg", svg_model: "gpt-5.5" } });
    expect(result.success).toBe(true);
    expect(form().has("markup")).toBe(true);
    expect(form().get("svg[model]")).toBe("gpt-5.5");
  });

  it("leaves requests without markup exactly as they were (JSON generations and plain edits)", async () => {
    ok();
    await generateWithOpenAI("t", "k", input({ model: model26(), dynamicInputs: {} }));
    expect(mockFetch.mock.calls[0][1].headers["Content-Type"]).toBe("application/json");
    expect(body()).not.toHaveProperty("markup");
    mockFetch.mockClear();
    ok();
    const photo = await photoPng();
    await generateWithOpenAI("t", "k", input({ model: model26(), images: [photo], dynamicInputs: { image: [photo] } }));
    expect(form().has("markup")).toBe(false);
    expect((form().getAll("image[]") as File[]).map(f => f.name)).toEqual(["reference-1.png"]);
  });

  it("reports an upstream markup rejection with OpenAI's message", async () => {
    mockFetch.mockResolvedValue(new Response(JSON.stringify({ error: { message: "markup must match the first image dimensions" } }), { status: 400 }));
    const [photo, overlay] = [await photoPng(), await overlayPng()];
    expect((await run({ images: [photo], dynamicInputs: { markup: overlay } })).error).toBe("GPT Image 2.6 Flare: markup must match the first image dimensions");
  });
});

/** A PNG header-and-nothing-else of the given size and RGBA type: enough for the header checks, no pixel data needed. */
function sharpFreeLargePng(width: number, height: number): Uint8Array {
  const out = Buffer.alloc(8 + 25 + 12);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(out, 0);
  out.writeUInt32BE(13, 8);
  out.write("IHDR", 12, "ascii");
  out.writeUInt32BE(width, 16);
  out.writeUInt32BE(height, 20);
  out[24] = 8;
  out[25] = 6;
  out.writeUInt32BE(0, 33);
  out.write("IEND", 37, "ascii");
  return out;
}

describe("OpenAI Images provider: several images in one request (n)", () => {
  const two = (extra = {}) => new Response(JSON.stringify({ data: [{ b64_json: pngB64 }, { b64_json: pngB64.replace(/A$/, "B") + "" }], usage, ...extra }));

  it("sends n in a generations JSON body and returns every image in order", async () => {
    mockFetch.mockResolvedValue(new Response(JSON.stringify({ data: [{ b64_json: "aW1hZ2Ux" }, { b64_json: "aW1hZ2Uy" }, { b64_json: "aW1hZ2Uz" }], output_format: "webp", usage })));
    const result = await generateWithOpenAI("t", "k", input({ parameters: { n: 3, output_format: "webp" } }));
    expect(mockFetch.mock.calls[0][0]).toBe("https://api.openai.com/v1/images/generations");
    expect(body().n).toBe(3);
    expect(result.outputs?.map(output => output.data)).toEqual(["aW1hZ2Ux", "aW1hZ2Uy", "aW1hZ2Uz"].map(data => `data:image/webp;base64,${data}`));
    // Token usage covers the whole request, so the one estimate is the run's cost.
    expect(result.generation?.usage).toEqual({ textInputTokens: 100, imageInputTokens: 0, imageOutputTokens: 1000 });
    expect(result.generation?.cost?.amount).toBeCloseTo((100 * 5 + 1000 * 30) / 1_000_000);
  });

  it("sends n as a multipart field on edits", async () => {
    mockFetch.mockResolvedValue(two());
    const result = await generateWithOpenAI("t", "k", input({ images: [png], parameters: { n: 4 } }));
    expect(mockFetch.mock.calls[0][0]).toBe("https://api.openai.com/v1/images/edits");
    expect((mockFetch.mock.calls[0][1].body as FormData).get("n")).toBe("4");
    expect(result.outputs).toHaveLength(2);
  });

  it("defaults to one image and accepts the limits 1 and 10", async () => {
    mockFetch.mockResolvedValue(success());
    await generateWithOpenAI("t", "k", input());
    expect(body().n).toBe(1);
    for (const n of [1, 10]) {
      mockFetch.mockResolvedValue(success());
      expect((await generateWithOpenAI("t", "k", input({ parameters: { n } }))).success).toBe(true);
    }
    expect(body(2).n).toBe(10);
  });

  it("keeps n=1 for SVG and refuses more before any request", async () => {
    mockFetch.mockResolvedValue(success({ data: [{ b64_json: svgB64 }], output_format: "svg" }));
    expect((await generateWithOpenAI("t", "k", input({ model: model26(), parameters: { output_format: "svg", n: 1 } }))).success).toBe(true);
    expect(body().n).toBe(1);
    mockFetch.mockClear();
    const refused = await generateWithOpenAI("t", "k", input({ model: model26(), parameters: { output_format: "svg", n: 3 } }));
    expect(refused).toMatchObject({ success: false, statusCode: 400, errorCode: "invalid_parameters" });
    expect(refused.error).toMatch(/SVG.*n=1/);
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("returns every GIF of an n > 1 request and checks each one's bytes", async () => {
    mockFetch.mockResolvedValue(success({ data: [{ b64_json: gifB64 }, { b64_json: gifB64 }], output_format: "gif" }));
    const result = await generateWithOpenAI("t", "k", input({ model: model26(), parameters: { output_format: "gif", n: 2 } }));
    expect(result.outputs?.map(output => output.data.slice(0, 15))).toEqual(["data:image/gif;", "data:image/gif;"]);
    mockFetch.mockResolvedValue(success({ data: [{ b64_json: gifB64 }, { b64_json: pngB64 }], output_format: "gif" }));
    expect(await generateWithOpenAI("t", "k", input({ model: model26(), parameters: { output_format: "gif", n: 2 } }))).toMatchObject({ success: false, errorCode: "unexpected_output_format" });
  });

  it("gives a request for more images more time, up to the route's limit", async () => {
    const spy = vi.spyOn(AbortSignal, "timeout");
    mockFetch.mockResolvedValue(success());
    await generateWithOpenAI("t", "k", input());
    await generateWithOpenAI("t", "k", input({ parameters: { n: 10 } }));
    expect(spy.mock.calls.map(call => call[0])).toEqual([240_000, 540_000]);
    spy.mockRestore();
  });

  it("skips an empty entry but fails when none carries an image", async () => {
    mockFetch.mockResolvedValue(success({ data: [{ b64_json: "aW1hZ2U=" }, {}] }));
    expect((await generateWithOpenAI("t", "k", input({ parameters: { n: 2 } }))).outputs).toHaveLength(1);
    mockFetch.mockResolvedValue(success({ data: [{}] }));
    expect(await generateWithOpenAI("t", "k", input({ parameters: { n: 2 } }))).toMatchObject({ success: false, error: "No image returned from OpenAI" });
  });
});
