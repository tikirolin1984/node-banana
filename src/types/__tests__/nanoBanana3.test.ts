import { describe, it, expect } from "vitest";
import { GEMINI_IMAGE_MODELS, geminiImageOptions } from "@/types";
import { MODEL_MAP } from "@/app/api/generate/providers/gemini";
import { calculateGenerationCost, priceAt } from "@/utils/costCalculator";

describe("Nano Banana 3", () => {
  it("is in the model menu and maps to Google's model id", () => {
    expect(GEMINI_IMAGE_MODELS.some(m => m.value === "nano-banana-3" && m.label === "Nano Banana 3")).toBe(true);
    expect(MODEL_MAP["nano-banana-3"]).toBe("gemini-nano-banana-3");
  });
  it("takes 1K to 8K and both kinds of search", () => {
    const options = geminiImageOptions("nano-banana-3");
    expect(options.resolutions).toEqual(["1K", "2K", "4K", "8K"]);
    expect(options.googleSearch && options.imageSearch).toBe(true);
    expect(options.aspectRatios).toContain("8:1");
  });
  it("prices each resolution from Google's per-image figures", () => {
    expect(calculateGenerationCost("nano-banana-3", "1K")).toBe(0.0336);
    expect(calculateGenerationCost("nano-banana-3", "2K")).toBe(0.0504);
    expect(calculateGenerationCost("nano-banana-3", "4K")).toBe(0.113);
    expect(calculateGenerationCost("nano-banana-3", "8K")).toBe(0.3402);
  });
  it("prices an 8K request on a model that stops at 4K as 4K, never undefined", () => {
    expect(priceAt("nano-banana-2.1", "8K")).toBe(0.113);
    expect(priceAt("nano-banana", "8K")).toBe(0.039);
  });
});
