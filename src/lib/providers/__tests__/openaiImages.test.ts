import { describe, it, expect } from "vitest";
import { OPENAI_GPT_IMAGE_MODELS, openAIImageInputs, openAIImageSupportsMarkup, validateOpenAIMarkup, describeGptImageModel, isOpenAIGptImage, openAIImageOutputFormats, openAIImageRequestSettings, openAIImageSupportsSvgGif, openAIGptImageParameters, openAIImageSupportsComplexity, validateOpenAIImageParameters, validateOpenAIImageSize } from "../openaiImages";

describe("OpenAI image settings validation", () => {
  it.each(["auto", "1024x1024", "1536x864", "2048x1152", "3840x2160", "2160x3840"])("accepts supported size %s", size => {
    expect(validateOpenAIImageSize(size)).toBeNull();
  });
  it.each(["1025x1024", "0x1024", "4096x2048", "512x512", "3840x3840", "3072x768", "1024×1024", "bad", null])("rejects invalid size %s", size => {
    expect(validateOpenAIImageSize(size)).toBeTruthy();
  });
  it("restricts higher quality to 2.5 and rejects unsupported combinations", () => {
    expect(validateOpenAIImageParameters("gpt-image-2.5-flare", { quality: "max" })).toBeNull();
    expect(validateOpenAIImageParameters("gpt-image-1", { quality: "max" })).toBeTruthy();
    expect(validateOpenAIImageParameters("gpt-image-2.5-flare", { background: "transparent", output_format: "jpeg" })).toContain("PNG or WebP");
    expect(validateOpenAIImageParameters("gpt-image-2.5-flare", { n: 2 })).toBeNull();
    expect(validateOpenAIImageParameters("gpt-image-2.5-flare", { n: 10 })).toBeNull();
    for (const bad of [0, 11, 1.5, "2", null]) expect(validateOpenAIImageParameters("gpt-image-2.5-flare", { n: bad })).toContain("from 1 to 10");
    expect(validateOpenAIImageParameters("gpt-image-2.5-flare", { output_compression: 101 })).toBeTruthy();
  });
});

describe("GPT Image 2.5 usage cost", () => {
  it.each(["sunburst", "flare"])("estimates %s from usage with the documented token rates", async variant => {
    const { estimateOpenAIGptImageCost } = await import("../openaiImages");
    const cost = estimateOpenAIGptImageCost(`gpt-image-2.5-${variant}`, { textInputTokens: 100, imageInputTokens: 250, imageOutputTokens: 1000 });
    expect(cost).toEqual({ amount: 0.0325, currency: "USD", estimated: true });
  });
  it("does not invent zero cost for missing or invalid usage, or reprice legacy models", async () => {
    const { estimateOpenAIGptImageCost } = await import("../openaiImages");
    expect(estimateOpenAIGptImageCost("gpt-image-2.5-flare")).toBeUndefined();
    expect(estimateOpenAIGptImageCost("gpt-image-2.5-flare", { textInputTokens: NaN, imageInputTokens: 0, imageOutputTokens: 0 })).toBeUndefined();
    expect(estimateOpenAIGptImageCost("gpt-image-1", { textInputTokens: 100, imageInputTokens: 0, imageOutputTokens: 1000 })).toBeUndefined();
    expect(estimateOpenAIGptImageCost("gpt-image-2.5-flare", { textInputTokens: 0, imageInputTokens: 0, imageOutputTokens: 0 })?.amount).toBe(0);
  });
});

describe("GPT Image 2.6", () => {
  it("lists 2.6 first, then 2.5, each with Sunburst and Flare", () => {
    expect(OPENAI_GPT_IMAGE_MODELS.map(m => m.id)).toEqual([
      "gpt-image-2.6-sunburst", "gpt-image-2.6-flare", "gpt-image-2.5-sunburst", "gpt-image-2.5-flare",
    ]);
    expect(OPENAI_GPT_IMAGE_MODELS.map(m => m.name)).toContain("GPT Image 2.6 Flare");
  });
  it.each(["gpt-image-2.6-flare", "gpt-image-2.6-sunburst", "gpt-image-2.5-flare", "gpt-image-2.5-sunburst-2026-09-08"])("treats %s as a GPT Image 2.x model", id => {
    expect(isOpenAIGptImage(id)).toBe(true);
  });
  it.each(["gpt-image-1", "gpt-image-2", "gpt-image-1.5", "dall-e-3", "gpt-image-2.6", "gpt-image-2.6-luna"])("does not treat %s as one", id => {
    expect(isOpenAIGptImage(id)).toBe(false);
  });
  it("offers complexity only from 2.6 on", () => {
    expect(openAIImageSupportsComplexity("gpt-image-2.6-flare")).toBe(true);
    expect(openAIImageSupportsComplexity("gpt-image-2.7-sunburst")).toBe(true);
    expect(openAIImageSupportsComplexity("gpt-image-2.5-flare")).toBe(false);
    expect(openAIGptImageParameters("gpt-image-2.6-sunburst").map(p => p.name)).toContain("complexity");
    expect(openAIGptImageParameters("gpt-image-2.5-sunburst").map(p => p.name)).not.toContain("complexity");
  });
  it("validates complexity", () => {
    expect(validateOpenAIImageParameters("gpt-image-2.6-flare", { complexity: "medium", quality: "xhigh" })).toBeNull();
    expect(validateOpenAIImageParameters("gpt-image-2.6-flare", { complexity: "extreme" })).toBeTruthy();
    expect(validateOpenAIImageParameters("gpt-image-2.5-flare", { complexity: "low" })).toContain("2.6");
    expect(validateOpenAIImageParameters("gpt-image-2.6-sunburst", { size: "1536x864" })).toBeNull();
  });
  it("estimates cost with the same token rates as 2.5", async () => {
    const { estimateOpenAIGptImageCost } = await import("../openaiImages");
    const usage = { textInputTokens: 100, imageInputTokens: 250, imageOutputTokens: 1000 };
    expect(estimateOpenAIGptImageCost("gpt-image-2.6-flare", usage)).toEqual({ amount: 0.0325, currency: "USD", estimated: true });
  });
});

describe("GPT Image 2.6 SVG and GIF settings", () => {
  const names = (id: string) => openAIGptImageParameters(id).map(p => p.name);
  const byName = (id: string, name: string) => openAIGptImageParameters(id).find(p => p.name === name)!;

  it("offers SVG and GIF, and their settings, from 2.6 on only", () => {
    expect(openAIImageOutputFormats("gpt-image-2.6-flare")).toEqual(["png", "jpeg", "webp", "svg", "gif"]);
    expect(openAIImageOutputFormats("gpt-image-2.7-sunburst")).toEqual(["png", "jpeg", "webp", "svg", "gif"]);
    expect(openAIImageOutputFormats("gpt-image-2.5-flare")).toEqual(["png", "jpeg", "webp"]);
    expect(openAIImageOutputFormats("gpt-image-1")).toEqual(["png", "jpeg", "webp"]);
    expect(openAIImageSupportsSvgGif("gpt-image-2.6-sunburst")).toBe(true);
    expect(openAIImageSupportsSvgGif("gpt-image-2.5-sunburst")).toBe(false);
    expect(names("gpt-image-2.6-flare")).toEqual(expect.arrayContaining(["frame_count", "frame_duration_ms", "svg_model", "svg_reasoning_effort"]));
    expect(names("gpt-image-2.5-flare")).toEqual(["size", "quality", "background", "output_format", "output_compression"]);
  });

  it("declares each conditional setting's range and the format that shows it", () => {
    expect(byName("gpt-image-2.6-flare", "output_compression").visibleWhen).toEqual({ param: "output_format", in: ["jpeg", "webp"] });
    expect(byName("gpt-image-2.6-flare", "frame_count")).toMatchObject({ type: "integer", minimum: 2, maximum: 16, default: 9, visibleWhen: { param: "output_format", in: ["gif"] } });
    expect(byName("gpt-image-2.6-flare", "frame_duration_ms")).toMatchObject({ type: "integer", minimum: 20, default: 200, visibleWhen: { param: "output_format", in: ["gif"] } });
    expect(byName("gpt-image-2.6-flare", "svg_model")).toMatchObject({ type: "string", visibleWhen: { param: "output_format", in: ["svg"] } });
    expect(byName("gpt-image-2.6-flare", "svg_model").default).toBeUndefined();
    expect(byName("gpt-image-2.6-flare", "svg_reasoning_effort").enum).toEqual(["none", "minimal", "low", "medium", "high", "xhigh", "max"]);
  });

  it("derives name, description and page for an unlisted 2.x release", () => {
    expect(describeGptImageModel("gpt-image-2.7-sunburst")).toMatchObject({ id: "gpt-image-2.7-sunburst", name: "GPT Image 2.7 Sunburst", provider: "openai", capabilities: ["text-to-image", "image-to-image"], pageUrl: "https://developers.openai.com/api/docs/models/gpt-image-2.7-sunburst" });
    expect(describeGptImageModel("gpt-image-2.7-flare-2027-01-02")?.name).toBe("GPT Image 2.7 Flare (2027-01-02)");
    expect(describeGptImageModel("gpt-image-1")).toBeNull();
  });

  const model = "gpt-image-2.6-flare";
  it.each([
    [{ output_format: "svg" }, null],
    [{ output_format: "svg", background: "transparent" }, null],
    [{ output_format: "svg", svg_model: "gpt-5.5", svg_reasoning_effort: "xhigh" }, null],
    [{ output_format: "svg", svg_model: "gpt-5.5", svg_reasoning_effort: "turbo" }, "Unsupported SVG reasoning effort."],
    [{ output_format: "svg", svg_reasoning_effort: "low" }, "Choose an SVG author model to set its reasoning effort."],
    [{ output_format: "svg", svg_model: 5 }, "SVG author model must be a model id of at most 200 characters."],
    [{ output_format: "svg", n: 2 }, "SVG output makes one image per request (OpenAI requires n=1). Set images per run to 1 or pick another output format."],
    [{ output_format: "gif" }, null],
    [{ output_format: "gif", frame_count: 2, frame_duration_ms: 20 }, null],
    [{ output_format: "gif", frame_count: 16, frame_duration_ms: 2000, size: "auto" }, null],
    [{ output_format: "gif", size: "256x256" }, null],
    [{ output_format: "gif", frame_count: 1 }, "Frame count must be an integer from 2 to 16."],
    [{ output_format: "gif", frame_count: 17 }, "Frame count must be an integer from 2 to 16."],
    [{ output_format: "gif", frame_count: "9" }, "Frame count must be an integer from 2 to 16."],
    [{ output_format: "gif", frame_duration_ms: 19 }, "Frame duration must be an integer from 20 to 2000 ms."],
    [{ output_format: "gif", frame_duration_ms: 20.5 }, "Frame duration must be an integer from 20 to 2000 ms."],
    [{ output_format: "gif", size: "250x256" }, "GIF frame width and height must be positive multiples of 16, at most 3840 pixels."],
    [{ output_format: "gif", background: "transparent" }, expect.stringContaining("PNG or WebP")],
    [{ output_format: "jpeg", background: "transparent" }, expect.stringContaining("PNG or WebP")],
    [{ output_format: "webp", background: "transparent" }, null],
    [{ output_format: "png", background: "transparent" }, null],
    [{ output_format: "bmp" }, "Unsupported OpenAI output_format."],
    // Settings of another format are ignored, not rejected: the panel keeps their defaults in the node
    [{ output_format: "png", frame_count: 99, frame_duration_ms: 1, svg_model: 3, svg_reasoning_effort: "bad" }, null],
    [{ output_format: "svg", frame_count: 99 }, null],
    [{ output_format: "gif", svg_reasoning_effort: "bad" }, null],
    [{ output_format: "png", output_compression: 100 }, null],
    [{ output_format: "gif", output_compression: 100 }, null],
    [{ output_format: "jpeg", output_compression: 101 }, "Output compression must be an integer from 0 to 100."],
  ])("validates %j on 2.6", (params, expected) => {
    const result = validateOpenAIImageParameters(model, params as Record<string, unknown>);
    if (expected === null) expect(result).toBeNull();
    else expect(result).toEqual(expected);
  });

  it("names the release when SVG or GIF is requested from an older model", () => {
    expect(validateOpenAIImageParameters("gpt-image-2.5-flare", { output_format: "svg" })).toBe("SVG output needs GPT Image 2.6 or newer.");
    expect(validateOpenAIImageParameters("gpt-image-2.5-flare", { output_format: "gif" })).toBe("GIF output needs GPT Image 2.6 or newer.");
    expect(validateOpenAIImageParameters("gpt-image-1", { output_format: "svg" })).toBe("SVG output needs GPT Image 2.6 or newer.");
  });

  it("applies the still-image size rules to SVG but the frame rules to GIF", () => {
    expect(validateOpenAIImageSize("256x256", "svg")).toBeTruthy();
    expect(validateOpenAIImageSize("256x256", "png")).toBeTruthy();
    expect(validateOpenAIImageSize("256x256", "gif")).toBeNull();
    expect(validateOpenAIImageSize("256x16", "gif")).toBeNull();
    expect(validateOpenAIImageSize("4096x16", "gif")).toBeTruthy();
    expect(validateOpenAIImageSize("auto", "gif")).toBeNull();
  });

  it("builds request settings only from keys that apply to the output format", () => {
    const all = { frame_count: 5, frame_duration_ms: 100, output_compression: 40, svg_model: " m ", svg_reasoning_effort: "low", complexity: "low" };
    expect(openAIImageRequestSettings(model, { ...all, output_format: "gif" })).toEqual({ size: "auto", quality: "auto", background: "auto", output_format: "gif", n: 1, complexity: "low", frame_count: 5, frame_duration_ms: 100 });
    expect(openAIImageRequestSettings(model, { ...all, output_format: "svg" })).toEqual({ size: "auto", quality: "auto", background: "auto", output_format: "svg", n: 1, complexity: "low", svg_model: "m", svg_reasoning_effort: "low" });
    expect(openAIImageRequestSettings(model, { ...all, output_format: "svg", svg_model: "  " })).not.toHaveProperty("svg_reasoning_effort");
    expect(openAIImageRequestSettings(model, { ...all, output_format: "webp" })).toEqual({ size: "auto", quality: "auto", background: "auto", output_format: "webp", n: 1, complexity: "low", output_compression: 40 });
    expect(openAIImageRequestSettings(model, { ...all, output_format: "png" })).toEqual({ size: "auto", quality: "auto", background: "auto", output_format: "png", n: 1, complexity: "low" });
    expect(openAIImageRequestSettings(model, {})).toEqual({ size: "auto", quality: "auto", background: "auto", output_format: "png", n: 1 });
    expect(openAIImageRequestSettings("gpt-image-2.5-flare", { output_format: "gif", frame_count: 5 })).not.toHaveProperty("frame_count");
  });

  it("reports no cost for SVG output and keeps the token estimate for the other formats", async () => {
    const { estimateOpenAIGptImageCost } = await import("../openaiImages");
    const usage = { textInputTokens: 100, imageInputTokens: 250, imageOutputTokens: 1000 };
    expect(estimateOpenAIGptImageCost(model, usage, "svg")).toBeUndefined();
    for (const format of ["png", "jpeg", "webp", "gif", undefined]) expect(estimateOpenAIGptImageCost(model, usage, format)).toEqual({ amount: 0.0325, currency: "USD", estimated: true });
  });
});

describe("OpenAI markup edits", () => {
  const facts = (over: Record<string, unknown> = {}) => ({ referenceCount: 1, overlay: { width: 64, height: 48, bytes: 1000, hasAlpha: true }, base: { width: 64, height: 48 }, ...over });
  const model = "gpt-image-2.6-flare";

  it("is supported from GPT Image 2.5 on", () => {
    for (const id of ["gpt-image-2.5-flare", "gpt-image-2.5-sunburst-2026-09-08", "gpt-image-2.6-sunburst", "gpt-image-2.7-flare"]) expect(openAIImageSupportsMarkup(id)).toBe(true);
    for (const id of ["gpt-image-1", "gpt-image-1-mini", "gpt-image-2", "chatgpt-image-latest"]) expect(openAIImageSupportsMarkup(id)).toBe(false);
  });

  it("adds the optional single-image Markup overlay input only where supported", () => {
    const markup = openAIImageInputs("gpt-image-2.5-flare").find(i => i.name === "markup");
    expect(markup).toMatchObject({ type: "image", required: false, label: "Markup overlay", description: expect.stringContaining("Overlay output") });
    expect(markup?.isArray).toBeUndefined();
    expect(openAIImageInputs(model).map(i => i.name)).toEqual(["prompt", "image", "markup"]);
    expect(openAIImageInputs("gpt-image-1").map(i => i.name)).toEqual(["prompt", "image"]);
    expect(openAIImageInputs("gpt-image-1").filter(i => i.type === "image")).toHaveLength(1);
  });

  it.each([
    [{}, null],
    [{ referenceCount: 0 }, expect.stringContaining("needs an input image")],
    [{ overlay: { width: 64, height: 48, bytes: 1, hasAlpha: false } }, expect.stringContaining("PNG with transparency")],
    [{ overlay: { width: 64, height: 48, bytes: 50 * 1024 * 1024 + 1, hasAlpha: true } }, expect.stringContaining("50 MB")],
    [{ overlay: { width: 4096, height: 4096, bytes: 1, hasAlpha: true }, base: { width: 4096, height: 4096 } }, null],
    [{ overlay: { width: 4097, height: 4096, bytes: 1, hasAlpha: true }, base: { width: 4097, height: 4096 } }, expect.stringContaining("16,777,216")],
    [{ base: { width: 5000, height: 4000 }, overlay: { width: 5000, height: 4000, bytes: 1, hasAlpha: true } }, expect.stringContaining("16,777,216")],
    [{ base: { width: 48, height: 64 } }, expect.stringContaining("64×48 but the first image is 48×64")],
    [{ base: null }, null],
  ])("validates %j", (over, expected) => {
    const result = validateOpenAIMarkup(model, facts(over));
    if (expected === null) expect(result).toBeNull(); else expect(result).toEqual(expected);
  });

  it("refuses older models", () => {
    expect(validateOpenAIMarkup("gpt-image-1", facts())).toContain("GPT Image 2.5 or newer");
  });

  it("does not forbid SVG or GIF output with markup: the docs name no such conflict", () => {
    for (const output_format of ["svg", "gif"]) expect(validateOpenAIImageParameters(model, { output_format })).toBeNull();
  });
});
