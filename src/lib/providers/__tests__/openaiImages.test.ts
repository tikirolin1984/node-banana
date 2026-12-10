import { describe, it, expect } from "vitest";
import { OPENAI_GPT_IMAGE_MODELS, isOpenAIGptImage, openAIGptImageParameters, openAIImageSupportsComplexity, validateOpenAIImageParameters, validateOpenAIImageSize } from "../openaiImages";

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
    expect(validateOpenAIImageParameters("gpt-image-2.5-flare", { n: 2 })).toContain("one output");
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
