import { describe, expect, it } from "vitest";
import { createDefaultNodeData } from "@/store/utils/nodeDefaults";
import { NB3_INPUT_SCHEMA } from "@/lib/providers/nanoBanana3";
import { getModelSchema } from "@/lib/providers/schema";
import { pickAgentData } from "../../graph/nodeData";
import { resolveSettings } from "../../graph/settings";
import { IMAGE_MODELS, NODE_CATALOG } from "../../graph/catalog";
import { geminiModelDetails } from "../../graph/describe";

const context = { newId: () => "n000001" };

function nanoBanana(data: Record<string, unknown> = {}) {
  return { id: "nanoBanana-1", type: "nanoBanana" as const, data: { ...pickAgentData("nanoBanana", createDefaultNodeData("nanoBanana") as Record<string, unknown>), ...data } };
}
const nb3 = (data: Record<string, unknown> = {}) =>
  nanoBanana({ model: "nano-banana-3", selectedModel: { provider: "gemini", modelId: "nano-banana-3", displayName: "Nano Banana 3" }, ...data });

describe("agent settings for Nano Banana 3", () => {
  it("setting the model gives the node its Image/Mask schema (and leaving drops it)", () => {
    const set = resolveSettings(nanoBanana(), { model: "gemini-nano-banana-3" }, context);
    expect(set.errors).toEqual([]);
    expect(set.patch).toMatchObject({ model: "nano-banana-3", inputSchema: NB3_INPUT_SCHEMA });
    expect(set.handlesMayChange).toBe(true);

    const leave = resolveSettings(nb3({ inputSchema: NB3_INPUT_SCHEMA }), { model: "nano-banana-2.1" }, context);
    expect(leave.patch).toMatchObject({ model: "nano-banana-2.1", inputSchema: [] });
  });

  it("sets task, background, outputFormat and thinkingLevel through modelParameters", () => {
    const out = resolveSettings(
      nb3(),
      { modelParameters: { task: "Object Segmentation", background: "transparent", format: "PNG", thinking: "high" } },
      context,
    );
    expect(out.errors).toEqual([]);
    expect(out.patch.parameters).toEqual({ task: "object_segmentation", background: "transparent", outputFormat: "png", thinkingLevel: "high" });
    expect(out.changes).toEqual(["task=object_segmentation", "background=transparent", "outputFormat=png", "thinkingLevel=high"]);
  });

  it("keeps the parameters already on the node and resets one with null", () => {
    const out = resolveSettings(nb3({ parameters: { task: "svg_layering", thinkingLevel: "minimal" } }), { modelParameters: { thinkingLevel: null, background: "opaque" } }, context);
    expect(out.errors).toEqual([]);
    expect(out.patch.parameters).toEqual({ task: "svg_layering", background: "opaque" });
  });

  it("works in the same call as the model", () => {
    const out = resolveSettings(nanoBanana(), { model: "nano-banana-3", modelParameters: { task: "upscale" }, resolution: "8K" }, context);
    expect(out.errors).toEqual([]);
    expect(out.patch.parameters).toEqual({ task: "upscale" });
    expect(out.patch.resolution).toBe("8K");
  });

  it("an upscale moves a 1K node to 2K and says so", () => {
    const out = resolveSettings(nb3({ resolution: "1K" }), { modelParameters: { task: "upscale" } }, context);
    expect(out.patch.resolution).toBe("2K");
    expect(out.warnings[0]).toContain("upscale targets 2K, 4K or 8K");
  });

  it("rejects bad values with the allowed ones, consistently", () => {
    expect(resolveSettings(nb3(), { modelParameters: { task: "paint" } }, context).errors).toEqual([
      expect.stringContaining("task must be one of: generate, upscale, svg_layering, layer_decomposition, object_segmentation, instance_segmentation, depth_map, surface_normals on nano-banana-3"),
    ]);
    expect(resolveSettings(nb3(), { modelParameters: { background: "glass" } }, context).errors[0]).toContain("background must be one of: auto, opaque, transparent");
    expect(resolveSettings(nb3(), { modelParameters: { seed: 3 } }, context).errors[0]).toContain('nano-banana-3 has no parameter "seed"');
    expect(resolveSettings(nb3(), { modelParameters: "nope" }, context).errors[0]).toContain("modelParameters must be an object");
  });

  it("rejects a transparent JPEG combination", () => {
    const out = resolveSettings(nb3(), { modelParameters: { background: "transparent", outputFormat: "jpeg" } }, context);
    expect(out.errors[0]).toMatch(/transparent background needs PNG/i);
    expect(out.patch.parameters).toBeUndefined();
  });

  it("other Gemini image models still refuse modelParameters", () => {
    const out = resolveSettings(nanoBanana({ model: "nano-banana-pro" }), { modelParameters: { task: "upscale" } }, context);
    expect(out.errors[0]).toContain("has no modelParameters");
  });

  it("accepts 8K as a resolution on nano-banana-3 only", () => {
    expect(resolveSettings(nb3(), { resolution: "8K" }, context).patch.resolution).toBe("8K");
    expect(resolveSettings(nanoBanana({ model: "nano-banana-pro" }), { resolution: "8K" }, context).errors[0]).toContain("not available on nano-banana-pro");
  });

  it("the catalog describes the new settings (no new catalog fields, so the system prompt stays short)", () => {
    const model = IMAGE_MODELS.find((m) => m.id === "nano-banana-3")!;
    expect(model.note).toContain("paid Gemini API plan");
    for (const word of ["task", "upscale", "svg_layering", "layer_decomposition", "depth_map", "background", "outputFormat", "thinkingLevel", "mask"]) {
      expect(model.note).toContain(word);
    }
    expect(geminiModelDetails("nano-banana-3")).toContain("svg_layering");
    const fields = NODE_CATALOG.nanoBanana.settings.map((s) => s.field);
    expect(fields).toContain("modelParameters");
    expect(NODE_CATALOG.nanoBanana.settings.find((s) => s.field === "modelParameters")!.description).toContain("nano-banana-3");
  });
});

describe("Nano Banana 3 schema (/api/models/[id]?provider=gemini)", () => {
  it("serves the task settings, framing, search and the Image/Mask inputs", async () => {
    const result = await getModelSchema("gemini", "nano-banana-3", {});
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.parameters.map((p) => p.name)).toEqual([
      "task",
      "aspectRatio",
      "resolution",
      "useGoogleSearch",
      "useImageSearch",
      "background",
      "outputFormat",
      "thinkingLevel",
    ]);
    expect(result.parameters.find((p) => p.name === "resolution")!.enum).toEqual(["1K", "2K", "4K", "8K"]);
    expect(result.parameters.find((p) => p.name === "task")!.default).toBe("generate");
    expect(result.parameters.find((p) => p.name === "thinkingLevel")).toMatchObject({ enum: ["minimal", "medium", "high"], default: "medium" });
    expect(result.inputs.map((i) => `${i.name}:${i.type}`)).toEqual(["prompt:text", "image:image", "mask:image"]);
  });

  it("the API id serves the same schema; other Gemini models are unchanged", async () => {
    const byApiId = await getModelSchema("gemini", "gemini-nano-banana-3", {});
    expect(byApiId.ok && byApiId.parameters.map((p) => p.name)).toBeTruthy();
    const pro = await getModelSchema("gemini", "nano-banana-pro", {});
    expect(pro.ok && pro.parameters.map((p) => p.name)).toEqual(["aspectRatio", "resolution", "useGoogleSearch"]);
  });
});
