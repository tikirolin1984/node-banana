import { describe, it, expect } from "vitest";

import { getConnectedInputsPure, getSourceOutput, nodeReadinessPure, validateWorkflowPure } from "../connectedInputs";
import {
  extraOutputCount,
  generateImageInputSockets,
  generateImageOutputSockets,
  namedImageInputs,
} from "@/components/nodes/ui/imageSockets";
import type { WorkflowEdge, WorkflowNode } from "@/types";

const A = "data:image/png;base64,A";
const B = "data:image/png;base64,B";
const C = "data:image/png;base64,C";

const gen = (data: Record<string, unknown>, id = "gen"): WorkflowNode =>
  ({ id, type: "nanoBanana", position: { x: 0, y: 0 }, data: { outputImage: null, ...data } }) as unknown as WorkflowNode;

const edge = (source: string, sourceHandle: string, target: string, targetHandle: string): WorkflowEdge =>
  ({ id: `${source}-${sourceHandle}-${target}-${targetHandle}`, source, sourceHandle, target, targetHandle }) as WorkflowEdge;

describe("getSourceOutput for a Generate Image node with several images", () => {
  const node = gen({ outputImage: A, outputImages: [A, B, C] });

  it("image is the node output; image-K is the run's Kth image", () => {
    expect(getSourceOutput(node, "image")).toEqual({ type: "image", value: A });
    expect(getSourceOutput(node, "image-1")).toEqual({ type: "image", value: B });
    expect(getSourceOutput(node, "image-2")).toEqual({ type: "image", value: C });
  });

  it("image follows the selected carousel image while image-K stay the run's", () => {
    const browsed = gen({ outputImage: C, outputImages: [A, B, C] });
    expect(getSourceOutput(browsed, "image").value).toBe(C);
    expect(getSourceOutput(browsed, "image-1").value).toBe(B);
  });

  it("carries nothing (null) for an image the last run did not return", () => {
    expect(getSourceOutput(node, "image-3")).toEqual({ type: "image", value: null });
    expect(getSourceOutput(gen({ outputImage: A }), "image-1")).toEqual({ type: "image", value: null });
  });

  it("an unnumbered or missing handle gives the node output, as before", () => {
    expect(getSourceOutput(node, null).value).toBe(A);
    expect(getSourceOutput(node, undefined).value).toBe(A);
  });
});

describe("getConnectedInputsPure with extra image outputs", () => {
  const target = (id: string): WorkflowNode =>
    ({ id, type: "output", position: { x: 0, y: 0 }, data: {} }) as unknown as WorkflowNode;
  const source = gen({ outputImage: A, outputImages: [A, B], status: "complete" });

  it("feeds each downstream node the image its socket names", () => {
    const nodes = [source, target("t0"), target("t1")];
    const edges = [edge("gen", "image", "t0", "image"), edge("gen", "image-1", "t1", "image")];
    expect(getConnectedInputsPure("t0", nodes, edges).images).toEqual([A]);
    expect(getConnectedInputsPure("t1", nodes, edges).images).toEqual([B]);
  });

  it("an edge from a socket that no longer exists gives no value and is not dropped", () => {
    const fewer = gen({ outputImage: A, status: "complete" });
    const nodes = [fewer, target("t1")];
    const edges = [edge("gen", "image-1", "t1", "image")];
    expect(getConnectedInputsPure("t1", nodes, edges).images).toEqual([]);
    expect(edges).toHaveLength(1);
  });

  it("readiness flags a target wired to an image the node's last run did not return", () => {
    const fewer = gen({ outputImage: A, status: "complete" });
    const nodes = [fewer, target("t1")];
    const edges = [edge("gen", "image-1", "t1", "image")];
    expect(nodeReadinessPure(nodes, edges).t1).toMatchObject({ hint: "needs an image" });
    expect(validateWorkflowPure(nodes, edges).errors.join(" ")).toContain("t1");
    // The run returned it: ready
    expect(nodeReadinessPure([source, target("t1")], edges).t1).toBeUndefined();
    // Not run yet: nothing to judge
    expect(nodeReadinessPure([gen({}), target("t1")], edges).t1).toBeUndefined();
  });
});

describe("named image sockets on a Generate Image node of any provider", () => {
  const schema = [
    { name: "image_url", type: "image" as const, required: true, label: "Image" },
    { name: "mask_url", type: "image" as const, required: false, label: "Mask" },
    { name: "markup", type: "image" as const, required: false, label: "Markup" },
    { name: "prompt", type: "text" as const, required: true, label: "Prompt" },
  ];
  const node = (provider: string, inputSchema = schema): WorkflowNode =>
    ({ id: "gen2", type: "nanoBanana", position: { x: 0, y: 0 }, data: { selectedModel: { provider }, inputSchema } }) as unknown as WorkflowNode;
  const imageNode = (id: string, image: string): WorkflowNode =>
    ({ id, type: "imageInput", position: { x: 0, y: 0 }, data: { image } }) as unknown as WorkflowNode;
  const promptNode = { id: "p", type: "prompt", position: { x: 0, y: 0 }, data: { prompt: "a cat" } } as unknown as WorkflowNode;

  it.each(["fal", "replicate", "kie", "wavespeed", "openai", "comfy"])("%s: image, image-1, image-2 fill the schema's image inputs by name", (provider) => {
    const nodes = [node(provider), imageNode("i0", A), imageNode("i1", B), imageNode("i2", C), promptNode];
    const edges = [
      edge("i0", "image", "gen2", "image"),
      edge("i1", "image", "gen2", "image-1"),
      edge("i2", "image", "gen2", "image-2"),
      edge("p", "text", "gen2", "text"),
    ];
    const inputs = getConnectedInputsPure("gen2", nodes, edges);
    expect(inputs.dynamicInputs).toEqual({ image_url: A, mask_url: B, markup: C, prompt: "a cat" });
    expect(inputs.text).toBe("a cat");
  });

  it("the first socket takes several connections into a list", () => {
    const nodes = [node("fal"), imageNode("i0", A), imageNode("i1", B)];
    const edges = [edge("i0", "image", "gen2", "image"), edge("i1", "image", "gen2", "image")];
    expect(getConnectedInputsPure("gen2", nodes, edges).dynamicInputs.image_url).toEqual([A, B]);
  });

  it("socket rules: several image inputs are named; one stays static (Comfy stays named)", () => {
    expect(namedImageInputs(schema, "fal")).toHaveLength(3);
    expect(namedImageInputs([schema[0], schema[3]], "fal")).toBeNull();
    expect(namedImageInputs([schema[0], schema[3]], "comfy")).toHaveLength(1);
    expect(namedImageInputs([schema[3]], "comfy")).toBeNull();
    expect(namedImageInputs(undefined, "fal")).toBeNull();

    const prompt = { id: "text", type: "text" as const, label: "Prompt" };
    const fallback = [{ id: "image", type: "image" as const, label: "Image" }, prompt];
    expect(generateImageInputSockets([schema[0], schema[3]], "fal", prompt, fallback)).toBe(fallback);
    const named = generateImageInputSockets(schema, "fal", prompt, fallback);
    expect(named.map((s) => `${s.id}:${s.label}:${s.schemaName}`)).toEqual([
      "image:Image:image_url",
      "image-1:Mask:mask_url",
      "image-2:Markup:markup",
      "text:Prompt:undefined",
    ]);
  });
});

describe("extra output sockets", () => {
  it("none for a single image; one per extra image otherwise, capped at 16 images", () => {
    expect(generateImageOutputSockets(0).map((s) => s.id)).toEqual(["image"]);
    expect(generateImageOutputSockets(1).map((s) => s.id)).toEqual(["image"]);
    const sockets = generateImageOutputSockets(3);
    expect(sockets.map((s) => `${s.id}:${s.label}`)).toEqual(["image:Image", "image-1:Image 2", "image-2:Image 3"]);
    expect(sockets.some((s) => s.placeholder)).toBe(false);
    expect(generateImageOutputSockets(40)).toHaveLength(16);
  });

  it("an edge still leaving from a socket the last run did not return keeps it, dimmed", () => {
    expect(extraOutputCount(1, ["image-3", "image", null])).toBe(3);
    const sockets = generateImageOutputSockets(2, ["image-3"]);
    expect(sockets.map((s) => s.id)).toEqual(["image", "image-1", "image-2", "image-3"]);
    expect(sockets.filter((s) => s.placeholder).map((s) => s.id)).toEqual(["image-2", "image-3"]);
  });
});

describe("an Output Gallery fed by a Generate Image node", () => {
  const gallery = { id: "gal", type: "outputGallery", position: { x: 0, y: 0 }, data: {} } as unknown as WorkflowNode;
  const run = gen({ outputImage: A, outputImages: [A, B, C], status: "complete" });

  it("takes every image of the run from the main output, in order", () => {
    const edges = [edge("gen", "image", "gal", "image")];
    expect(getConnectedInputsPure("gal", [run, gallery], edges).images).toEqual([A, B, C]);
  });

  it("takes only that image from an image-K socket", () => {
    const edges = [edge("gen", "image-2", "gal", "image")];
    expect(getConnectedInputsPure("gal", [run, gallery], edges).images).toEqual([C]);
  });

  it("a single-image run still gives one image", () => {
    const solo = gen({ outputImage: A, status: "complete" });
    const edges = [edge("gen", "image", "gal", "image")];
    expect(getConnectedInputsPure("gal", [solo, gallery], edges).images).toEqual([A]);
  });

  it("other nodes still get one image from the main output", () => {
    const out = { id: "o", type: "output", position: { x: 0, y: 0 }, data: {} } as unknown as WorkflowNode;
    const edges = [edge("gen", "image", "o", "image")];
    expect(getConnectedInputsPure("o", [run, out], edges).images).toEqual([A]);
  });
});
