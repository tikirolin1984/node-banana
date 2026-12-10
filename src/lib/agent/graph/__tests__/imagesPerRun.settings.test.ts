import { describe, expect, it } from "vitest";
import { createDefaultNodeData } from "@/store/utils/nodeDefaults";
import { pickAgentData } from "../../graph/nodeData";
import { resolveSettings } from "../../graph/settings";
import { NODE_CATALOG } from "../../graph/catalog";
import { openAIGptImageParameters } from "@/lib/providers/openaiImages";
import type { ModelParameter, ProviderModel } from "@/lib/providers/types";
import type { AgentModelResolver, ModelSchemaLike } from "../models";

const FAL_MODEL: ProviderModel = { id: "fal-ai/flux/dev", name: "Flux Dev", description: null, provider: "fal", capabilities: ["text-to-image"] };
const FAL_PARAMETERS: ModelParameter[] = [
  { name: "image_size", type: "string", default: "square" },
  { name: "num_images", type: "integer", minimum: 1, maximum: 4, default: 1 },
];
const schemas: Record<string, ModelSchemaLike> = {
  "openai:gpt-image-2.6-flare": { parameters: openAIGptImageParameters("gpt-image-2.6-flare"), inputs: [] },
  "fal:fal-ai/flux/dev": { parameters: FAL_PARAMETERS, inputs: [] },
};
const models: AgentModelResolver = {
  resolve: (_type, value) => (value === "fal-ai/flux/dev" ? { ok: true, resolved: { model: FAL_MODEL, schema: schemas["fal:fal-ai/flux/dev"] } } : undefined),
  schema: (provider, modelId) => (schemas[`${provider}:${modelId}`] ? { ok: true, schema: schemas[`${provider}:${modelId}`] } : undefined),
};
const context = { newId: () => "n000001", models };

function nanoBanana(data: Record<string, unknown> = {}) {
  return { id: "nanoBanana-1", type: "nanoBanana" as const, data: { ...pickAgentData("nanoBanana", createDefaultNodeData("nanoBanana") as Record<string, unknown>), ...data } };
}
const openai = (data: Record<string, unknown> = {}) =>
  nanoBanana({ model: "nano-banana-pro", selectedModel: { provider: "openai", modelId: "gpt-image-2.6-flare", displayName: "GPT Image 2.6 Flare" }, parameters: { output_format: "png" }, ...data });
const nb3 = (data: Record<string, unknown> = {}) =>
  nanoBanana({ model: "nano-banana-3", selectedModel: { provider: "gemini", modelId: "nano-banana-3", displayName: "Nano Banana 3" }, ...data });

describe("agent: imagesPerRun on a Generate Image node", () => {
  it("is a catalog setting the agent can read back", () => {
    const setting = NODE_CATALOG.nanoBanana.settings.find(entry => entry.field === "imagesPerRun");
    expect(setting).toMatchObject({ kind: "integer", min: 1, max: 10 });
    expect(NODE_CATALOG.nanoBanana.dataFields).toContain("imagesPerRun");
    expect(pickAgentData("nanoBanana", { imagesPerRun: 4 })).toMatchObject({ imagesPerRun: 4 });
  });

  it("sets it on a Gemini model (several requests) and on OpenAI (one request)", () => {
    for (const node of [nanoBanana(), openai()]) {
      const out = resolveSettings(node, { imagesPerRun: 4 }, context);
      expect(out.errors).toEqual([]);
      expect(out.patch).toEqual({ imagesPerRun: 4 });
      expect(out.changes).toEqual(["imagesPerRun=4"]);
    }
  });

  it("accepts a numeric string and resets with 1", () => {
    expect(resolveSettings(nanoBanana({ imagesPerRun: 4 }), { imagesPerRun: "2" }, context).patch).toEqual({ imagesPerRun: 2 });
    expect(resolveSettings(nanoBanana({ imagesPerRun: 4 }), { imagesPerRun: 1 }, context).patch).toEqual({ imagesPerRun: 1 });
  });

  it("rejects values outside 1-10 or not whole", () => {
    for (const bad of [0, 11, 2.5, "many", null]) {
      const out = resolveSettings(nanoBanana(), { imagesPerRun: bad }, context);
      expect(out.errors, String(bad)).toHaveLength(1);
      expect(out.patch).toEqual({});
    }
  });

  it("refuses more than one image for SVG output, saying why", () => {
    const out = resolveSettings(openai({ parameters: { output_format: "svg" } }), { imagesPerRun: 3 }, context);
    expect(out.errors).toEqual([expect.stringMatching(/cannot make 3 images.*SVG.*n=1/)]);
    expect(resolveSettings(openai({ parameters: { output_format: "svg" } }), { imagesPerRun: 1 }, context).errors).toEqual([]);
  });

  it("judges the model and settings as they will be after the same call", () => {
    // SVG chosen in the same call as the count
    const svg = resolveSettings(openai(), { modelParameters: { output_format: "svg" }, imagesPerRun: 2 }, context);
    expect(svg.errors.join(" ")).toMatch(/SVG/);
    // a Nano Banana 3 task chosen in the same call
    const upscale = resolveSettings(nb3(), { modelParameters: { task: "upscale" }, imagesPerRun: 2 }, context);
    expect(upscale.errors.join(" ")).toMatch(/cannot make 2 images.*Upscale/);
    const generate = resolveSettings(nb3({ parameters: { task: "upscale" } }), { modelParameters: { task: "generate" }, imagesPerRun: 2 }, context);
    expect(generate.errors).toEqual([]);
    expect(generate.patch.imagesPerRun).toBe(2);
  });

  it("works together with a Gemini model chosen in the same call (the old model's SVG setting no longer applies)", () => {
    const out = resolveSettings(openai({ parameters: { output_format: "svg" } }), { model: "nano-banana-pro", imagesPerRun: 5 }, { newId: context.newId });
    expect(out.errors).toEqual([]);
    expect(out.patch).toMatchObject({ model: "nano-banana-pro", imagesPerRun: 5 });
  });

  it("refuses to set a schema's count through modelParameters; imagesPerRun drives it", () => {
    const fal = nanoBanana({ selectedModel: { provider: "fal", modelId: "fal-ai/flux/dev", displayName: "Flux Dev" }, parameters: {} });
    const out = resolveSettings(fal, { modelParameters: { num_images: 3 } }, context);
    expect(out.errors).toEqual([expect.stringContaining("num_images is the number of images; set imagesPerRun instead")]);
    expect(resolveSettings(fal, { modelParameters: { image_size: "landscape" } }, context).errors).toEqual([]);
  });

  it("reads a chosen provider model's count setting from its schema, and judges the count by it", () => {
    const out = resolveSettings(nanoBanana(), { model: "fal-ai/flux/dev", imagesPerRun: 3 }, context);
    expect(out.errors).toEqual([]);
    expect(out.patch).toMatchObject({ imagesPerRun: 3, imageCountParam: { name: "num_images", min: 1, max: 4 } });
  });

  it("a polled model's own maximum bounds the count", () => {
    const kie = nanoBanana({ selectedModel: { provider: "kie", modelId: "google/imagen4-fast", displayName: "Imagen 4 Fast" }, imageCountParam: { name: "num_images", min: 1, max: 4 } });
    expect(resolveSettings(kie, { imagesPerRun: 6 }, context).errors).toEqual([expect.stringContaining("at most 4")]);
    expect(resolveSettings(kie, { imagesPerRun: 4 }, context).errors).toEqual([]);
  });
});
