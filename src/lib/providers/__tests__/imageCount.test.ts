import { describe, expect, it } from "vitest";
import {
  FANOUT_CONCURRENCY,
  MAX_IMAGES_PER_RUN,
  capabilityMax,
  detectImageCountParam,
  effectiveImagesPerRun,
  imageCountCapability,
  imageCountHint,
  normalizeImagesPerRun,
  planImageRequests,
  validateImagesPerRun,
  withImageCount,
} from "../imageCount";

const native = (paramName: string, min: number, max: number, splittable = true) => ({ mode: "native", paramName, min, max, splittable });

describe("imageCountCapability", () => {
  it.each([
    // Gemini: no count setting in Google's docs, so a run is sent as several requests
    ["gemini", "nano-banana-pro", {}, null, { mode: "fanout", max: 10 }],
    ["gemini", "nano-banana-2", {}, null, { mode: "fanout", max: 10 }],
    ["gemini", "nano-banana", undefined, null, { mode: "fanout", max: 10 }],
    ["gemini", "nano-banana-3", { task: "generate" }, null, { mode: "fanout", max: 10 }],
    ["gemini", "nano-banana-3", undefined, null, { mode: "fanout", max: 10 }],
    // Nano Banana 3 tasks that already return a set (or a map) stay one run, one result set
    ["gemini", "nano-banana-3", { task: "upscale" }, null, { mode: "single" }],
    ["gemini", "nano-banana-3", { task: "svg_layering" }, null, { mode: "single" }],
    ["gemini", "nano-banana-3", { task: "layer_decomposition" }, null, { mode: "single" }],
    ["gemini", "nano-banana-3", { task: "depth_map" }, null, { mode: "single" }],
    // OpenAI: `n` (1-10) on generations and edits; SVG needs n=1
    ["openai", "gpt-image-2.6-flare", {}, null, native("n", 1, 10)],
    ["openai", "gpt-image-2.5-sunburst", { output_format: "webp" }, null, native("n", 1, 10)],
    ["openai", "gpt-image-2.6-flare", { output_format: "gif" }, null, native("n", 1, 10)],
    ["openai", "gpt-image-2.6-flare", { output_format: "svg" }, null, { mode: "single" }],
    ["openai", "dall-e-3", {}, null, { mode: "single" }],
    // Schema-driven providers: native when the model's schema lists a count, else several requests
    ["replicate", "openai/gpt-image-2.6-flare", {}, { name: "number_of_images", min: 1, max: 10 }, native("number_of_images", 1, 10)],
    ["replicate", "black-forest-labs/flux-schnell", {}, null, { mode: "fanout", max: 10 }],
    ["fal", "fal-ai/flux/dev", {}, { name: "num_images", min: 1, max: 4 }, native("num_images", 1, 4)],
    ["fal", "fal-ai/recraft/v3", {}, undefined, { mode: "fanout", max: 10 }],
    ["wavespeed", "wavespeed-ai/flux-dev", {}, { name: "num_images", min: 1, max: 4 }, native("num_images", 1, 4)],
    ["wavespeed", "wavespeed-ai/other", {}, null, { mode: "fanout", max: 10 }],
    // Polled providers have one request to wait on: native when they can, otherwise single
    ["kie", "google/imagen4-fast", {}, { name: "num_images", min: 1, max: 4 }, native("num_images", 1, 4, false)],
    ["kie", "flux-2/pro-text-to-image", {}, null, { mode: "single" }],
    ["comfy", "bfl/flux-pro", {}, null, { mode: "single" }],
    ["comfy", "openai/gpt-image-1", {}, { name: "n", min: 1, max: 10 }, native("n", 1, 10, false)],
  ])("%s %s %j -> %j", (provider, modelId, parameters, countParam, expected) => {
    expect(imageCountCapability({ provider, modelId, parameters: parameters as Record<string, unknown>, countParam })).toMatchObject(expected as object);
  });

  it("explains why a model is single", () => {
    const svg = imageCountCapability({ provider: "openai", modelId: "gpt-image-2.6-flare", parameters: { output_format: "svg" } });
    expect(svg).toMatchObject({ mode: "single" });
    expect(imageCountHint(svg)).toMatch(/n=1/);
  });

  it("explains native and fanout in the tooltip", () => {
    expect(imageCountHint({ mode: "native", paramName: "n", min: 1, max: 10, splittable: true })).toMatch(/one request/i);
    expect(imageCountHint({ mode: "fanout", max: 10 })).toMatch(/N requests at once/);
  });
});

describe("detectImageCountParam", () => {
  it.each([
    [{ name: "number_of_images", type: "integer", minimum: 1, maximum: 10 }, { name: "number_of_images", min: 1, max: 10 }],
    [{ name: "num_images", type: "integer", minimum: 1, maximum: 4 }, { name: "num_images", min: 1, max: 4 }],
    [{ name: "num_outputs", type: "integer", minimum: 1, maximum: 4 }, { name: "num_outputs", min: 1, max: 4 }],
    [{ name: "num_images", type: "integer" }, { name: "num_images", min: 1, max: 10 }],
    [{ name: "num_images", type: "integer", minimum: 1, maximum: 40 }, { name: "num_images", min: 1, max: 10 }],
    [{ name: "n", type: "integer", minimum: 1, maximum: 4, description: "Number of images to generate" }, { name: "n", min: 1, max: 4 }],
  ])("finds %j", (parameter, expected) => {
    expect(detectImageCountParam([{ name: "prompt", type: "string" }, parameter as never])).toEqual(expected);
  });

  it.each([
    [{ name: "n", type: "integer", description: "Noise steps" }],
    [{ name: "num_images", type: "string" }],
    [{ name: "num_images", type: "integer", enum: [1, 2, 4] }],
    [{ name: "num_images", type: "integer", minimum: 1, maximum: 1 }],
    [{ name: "num_inference_steps", type: "integer", minimum: 1, maximum: 50 }],
    [{ name: "max_images", type: "integer", minimum: 1, maximum: 6 }],
  ])("ignores %j", (parameter) => {
    expect(detectImageCountParam([parameter as never])).toBeNull();
  });

  it("copes with no schema", () => {
    expect(detectImageCountParam(undefined)).toBeNull();
    expect(detectImageCountParam([])).toBeNull();
  });
});

describe("planning a run", () => {
  const fanout = { mode: "fanout", max: 10 } as const;
  it("sends one request per image when the model has no count setting", () => {
    expect(planImageRequests(fanout, 4)).toEqual([1, 1, 1, 1]);
    expect(planImageRequests(fanout, undefined)).toEqual([1]);
  });

  it("sends one request carrying the count when the model takes one", () => {
    expect(planImageRequests(native("n", 1, 10) as never, 6)).toEqual([6]);
    expect(planImageRequests(native("n", 1, 10) as never, 1)).toEqual([1]);
  });

  it("splits a count over the model's maximum into requests, or holds a polled provider to it", () => {
    expect(planImageRequests(native("num_images", 1, 4) as never, 10)).toEqual([4, 4, 2]);
    expect(planImageRequests(native("num_images", 1, 4, false) as never, 10)).toEqual([4]);
  });

  it("is one image for a single model whatever was asked", () => {
    expect(planImageRequests({ mode: "single" }, 7)).toEqual([1]);
  });

  it("reads bad values as 1 and holds to 10", () => {
    expect(normalizeImagesPerRun(undefined)).toBe(1);
    expect(normalizeImagesPerRun("abc")).toBe(1);
    expect(normalizeImagesPerRun(0)).toBe(1);
    expect(normalizeImagesPerRun(3.6)).toBe(4);
    expect(normalizeImagesPerRun(99)).toBe(MAX_IMAGES_PER_RUN);
    expect(planImageRequests(fanout, 99)).toHaveLength(MAX_IMAGES_PER_RUN);
  });

  it("shows the value the model allows", () => {
    expect(effectiveImagesPerRun(8, native("num_images", 1, 4, false) as never)).toBe(4);
    expect(effectiveImagesPerRun(8, native("num_images", 1, 4) as never)).toBe(8);
    expect(effectiveImagesPerRun(8, { mode: "single" })).toBe(1);
    expect(capabilityMax({ mode: "single" })).toBe(1);
  });

  it("keeps the concurrency small", () => {
    expect(FANOUT_CONCURRENCY).toBeGreaterThanOrEqual(3);
    expect(FANOUT_CONCURRENCY).toBeLessThanOrEqual(4);
  });
});

describe("validateImagesPerRun", () => {
  it("accepts 1 everywhere and counts the model allows", () => {
    expect(validateImagesPerRun(1, { mode: "single" })).toBeNull();
    expect(validateImagesPerRun(4, { mode: "fanout", max: 10 })).toBeNull();
    expect(validateImagesPerRun(10, native("n", 1, 10) as never)).toBeNull();
  });

  it("says why a single model cannot", () => {
    const svg = imageCountCapability({ provider: "openai", modelId: "gpt-image-2.6-flare", parameters: { output_format: "svg" } });
    expect(validateImagesPerRun(3, svg)).toMatch(/cannot make 3 images.*n=1/);
  });

  it("rejects out-of-range and non-integer values", () => {
    for (const bad of [0, 11, 2.5, "3", null]) expect(validateImagesPerRun(bad, { mode: "fanout", max: 10 })).toMatch(/1 to 10/);
  });

  it("holds a polled model to its own maximum", () => {
    expect(validateImagesPerRun(6, native("num_images", 1, 4, false) as never)).toMatch(/at most 4/);
  });
});

describe("withImageCount", () => {
  it("overwrites a stale count in the node's settings", () => {
    expect(withImageCount({ num_images: 3, size: "1k" }, native("num_images", 1, 4) as never, 2)).toEqual({ num_images: 2, size: "1k" });
    expect(withImageCount(undefined, native("n", 1, 10) as never, 5)).toEqual({ n: 5 });
  });

  it("leaves settings alone for models without a count setting", () => {
    const parameters = { size: "1k" };
    expect(withImageCount(parameters, { mode: "fanout", max: 10 }, 1)).toBe(parameters);
  });
});
