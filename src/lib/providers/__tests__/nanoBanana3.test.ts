import { describe, expect, it } from "vitest";
import {
  NB3_INPUT_SCHEMA,
  NB3_TASKS,
  NB3_TASK_IDS,
  buildNb3Request,
  isNanoBanana3,
  nanoBanana3Parameters,
  nb3Generation,
  nb3NoImageMessage,
  nb3Outputs,
  nb3PromptOptional,
  nb3ResolutionOptions,
  nearestAspectRatio,
  parseNb3Response,
  resolveNb3Settings,
  type Nb3Image,
} from "../nanoBanana3";
import { isParameterVisible } from "../parameterVisibility";

const img = (width = 1024, height = 1024, mimeType = "image/png"): Nb3Image => ({ mimeType, data: "QUJD", width, height });

function build(settings: Record<string, unknown>, extra: Partial<Parameters<typeof buildNb3Request>[0]> = {}) {
  const result = buildNb3Request({ prompt: "a brass compass", settings, images: [], ...extra });
  if (!result.ok) throw new Error(result.error);
  return result.request;
}

function fails(settings: Record<string, unknown>, extra: Partial<Parameters<typeof buildNb3Request>[0]> = {}): string {
  const result = buildNb3Request({ prompt: "a brass compass", settings, images: [], ...extra });
  if (result.ok) throw new Error("expected an error");
  return result.error;
}

describe("nano banana 3 ids", () => {
  it("accepts the app id and the API id", () => {
    expect(isNanoBanana3("nano-banana-3")).toBe(true);
    expect(isNanoBanana3("gemini-nano-banana-3")).toBe(true);
    expect(isNanoBanana3("nano-banana-2.1")).toBe(false);
    expect(isNanoBanana3(undefined)).toBe(false);
  });
});

describe("request body per task", () => {
  it("generate: text only, defaults to documented medium thinking, 2K size and aspect ratio", () => {
    const { body } = build({ aspectRatio: "16:9", resolution: "2K" });
    expect(body).toEqual({
      model: "gemini-nano-banana-3",
      input: [{ type: "text", text: "a brass compass" }],
      store: false,
      response_modalities: ["text", "image"],
      generation_config: { thinking_level: "medium" },
      response_format: { type: "image", aspect_ratio: "16:9", image_size: "2K" },
    });
  });

  it("generate: reference images come first, in order, then the prompt", () => {
    const a = { ...img(), data: "AAA" };
    const b = { ...img(512, 512, "image/jpeg"), data: "BBB" };
    const { body } = build({}, { images: [a, b] });
    expect(body.input).toEqual([
      { type: "image", mime_type: "image/png", data: "AAA" },
      { type: "image", mime_type: "image/jpeg", data: "BBB" },
      { type: "text", text: "a brass compass" },
    ]);
  });

  it("generate: transparent background forces PNG semantics and sends background (mime only when chosen)", () => {
    expect(build({ background: "transparent" }).body.response_format).toEqual({ type: "image", background: "transparent" });
    expect(build({ background: "transparent", outputFormat: "png" }).body.response_format).toEqual({
      type: "image",
      background: "transparent",
      mime_type: "image/png",
    });
    expect(build({ background: "opaque", outputFormat: "jpeg" }).body.response_format).toEqual({
      type: "image",
      background: "opaque",
      mime_type: "image/jpeg",
    });
  });

  it("generate: auto background sends nothing, thinking level is forwarded", () => {
    const { body } = build({ background: "auto", thinkingLevel: "high" });
    expect(body.response_format).toEqual({ type: "image" });
    expect(body.generation_config).toEqual({ thinking_level: "high" });
  });

  it("rejects transparent + JPEG with a fix", () => {
    const error = fails({ background: "transparent", outputFormat: "jpeg" });
    expect(error).toMatch(/transparent background needs PNG/i);
    expect(error).toMatch(/Output format/);
  });

  it("generate: search maps to the documented tools", () => {
    expect(build({ useGoogleSearch: true }).body.tools).toEqual([{ type: "google_search" }]);
    expect(build({ useGoogleSearch: true, useImageSearch: true }).body.tools).toEqual([
      { type: "google_search", search_types: ["web_search", "image_search"] },
    ]);
    expect(build({ useImageSearch: true }).body.tools).toEqual([{ type: "google_search", search_types: ["image_search"] }]);
    expect(build({}).body.tools).toBeUndefined();
  });

  it("generate needs a prompt", () => {
    expect(fails({}, { prompt: "  " })).toMatch(/needs a prompt/);
  });

  it("upscale: image-only input, no text, no aspect ratio, no tools, no thinking", () => {
    const request = build(
      { task: "upscale", resolution: "4K", aspectRatio: "16:9", useGoogleSearch: true, thinkingLevel: "high", background: "transparent" },
      { prompt: "ignored words", images: [{ ...img(2048, 2048), data: "ONE" }, { ...img(800, 600), data: "TWO" }] },
    );
    expect(request.body).toEqual({
      model: "gemini-nano-banana-3",
      input: [
        { type: "image", mime_type: "image/png", data: "ONE" },
        { type: "image", mime_type: "image/png", data: "TWO" },
      ],
      store: false,
      generation_config: { image_config: { task: "upscale" } },
      response_format: { type: "image", image_size: "4K" },
    });
    expect(request.settings.ignored).toEqual(expect.arrayContaining(["search"]));
  });

  it("upscale: defaults to 2K and moves 1K up to 2K; passes a chosen format", () => {
    expect(build({ task: "upscale" }, { images: [img(512, 512)] }).body.response_format).toEqual({ type: "image", image_size: "2K" });
    expect(build({ task: "upscale", resolution: "1K", outputFormat: "png" }, { images: [img(512, 512)] }).body.response_format).toEqual({
      type: "image",
      image_size: "2K",
      mime_type: "image/png",
    });
    expect(nb3ResolutionOptions("upscale")).toEqual(["2K", "4K", "8K"]);
    expect(nb3ResolutionOptions("generate")).toEqual(["1K", "2K", "4K", "8K"]);
  });

  it("upscale rules: 1-14 images, sizes, 8K minimum, aspect limits", () => {
    expect(fails({ task: "upscale" }, { images: [] })).toMatch(/needs 1 image/);
    expect(fails({ task: "upscale" }, { images: Array.from({ length: 15 }, () => img(512, 512)) })).toMatch(/at most 14 images/);
    expect(build({ task: "upscale" }, { images: Array.from({ length: 14 }, () => img(512, 512)) }).body.input).toHaveLength(14);
    expect(fails({ task: "upscale", resolution: "8K" }, { images: [img(1024, 1024)] })).toMatch(/too small for 8K/);
    expect(build({ task: "upscale", resolution: "8K" }, { images: [img(2048, 2048)] }).body.response_format).toMatchObject({ image_size: "8K" });
    expect(build({ task: "upscale", resolution: "8K" }, { images: [img(4096, 512)] }).body.response_format).toMatchObject({ image_size: "8K" });
    expect(fails({ task: "upscale" }, { images: [img(8, 800)] })).toMatch(/16 px/);
    expect(fails({ task: "upscale" }, { images: [img(16000, 8000)] })).toMatch(/8192x8192/);
    expect(fails({ task: "upscale" }, { images: [img(9000, 1000)] })).toMatch(/1:8 and 8:1/);
  });

  it("svg_layering: task in image_config, thinking, no tools, no mime/background, framing kept", () => {
    const request = build({ task: "svg_layering", aspectRatio: "3:4", resolution: "2K", useGoogleSearch: true, background: "transparent", outputFormat: "jpeg" });
    expect(request.body).toEqual({
      model: "gemini-nano-banana-3",
      input: [{ type: "text", text: "a brass compass" }],
      store: false,
      response_modalities: ["text", "image"],
      generation_config: { image_config: { task: "svg_layering" }, thinking_level: "medium" },
      response_format: { type: "image", aspect_ratio: "3:4", image_size: "2K" },
    });
    expect(request.timeoutMs).toBeGreaterThanOrEqual(6 * 60_000);
  });

  it("layer_decomposition: png, auto background, thinking high, aspect ratio nearest to the input", () => {
    const request = build(
      { task: "layer_decomposition", resolution: "2K", background: "transparent", outputFormat: "jpeg", aspectRatio: "1:1" },
      { prompt: "background, the cat, the title", images: [img(1500, 2000)] },
    );
    const body = request.body as { input: Array<{ text?: string }>; generation_config: unknown; response_format: unknown };
    expect(body.response_format).toEqual({ type: "image", aspect_ratio: "3:4", image_size: "2K", mime_type: "image/png" });
    expect(body.generation_config).toEqual({ thinking_level: "high" });
    const text = body.input.at(-1)!.text!;
    expect(text).toMatch(/Decompose this image into separate full-canvas registered layers/);
    expect(text).toMatch(/EXACT original pixel coordinates/);
    expect(text).toContain("background, the cat, the title");
    expect(request.timeoutMs).toBeGreaterThanOrEqual(9 * 60_000);
  });

  it("layer_decomposition works from an empty prompt and takes exactly one image", () => {
    const request = build({ task: "layer_decomposition" }, { prompt: "", images: [img()] });
    expect((request.body.input as Array<{ text?: string }>).at(-1)!.text).toMatch(/3 to 6 layers/);
    expect(fails({ task: "layer_decomposition" }, { prompt: "", images: [] })).toMatch(/needs 1 image/);
    expect(fails({ task: "layer_decomposition" }, { prompt: "", images: [img(), img()] })).toMatch(/at most 1 image/);
  });

  it("object_segmentation: transparent PNG, the user's object in the documented wording", () => {
    const { body } = build({ task: "object_segmentation", resolution: "2K" }, { prompt: "the red espresso machine", images: [img()] });
    expect(body.response_format).toEqual({ type: "image", image_size: "2K", background: "transparent", mime_type: "image/png" });
    expect(body.generation_config).toEqual({ thinking_level: "high" });
    const text = (body.input as Array<{ text?: string }>).at(-1)!.text!;
    expect(text).toContain("Segment and extract only the red espresso machine onto a transparent background.");
    expect(text).toContain("original canvas position, scale, lighting, and edge detail");
    expect(fails({ task: "object_segmentation" }, { prompt: "", images: [img()] })).toMatch(/name the object/);
  });

  it("object_segmentation with a marked second image uses the visual-markup wording", () => {
    const { body } = build({ task: "object_segmentation" }, { prompt: "", images: [img(), img()] });
    const input = body.input as Array<{ type: string; text?: string }>;
    expect(input.map((part) => part.type)).toEqual(["image", "image", "text"]);
    expect(input[2].text).toMatch(/Image 1 is the clean original photo/);
    expect(input[2].text).toMatch(/Extract ONLY the object indicated by the markup from Image 1/);
  });

  it("instance_segmentation / depth_map / surface_normals: png, high thinking, no aspect ratio, documented prompts", () => {
    const instance = build({ task: "instance_segmentation", aspectRatio: "16:9" }, { prompt: "corn kernel", images: [img()] });
    expect(instance.body.response_format).toEqual({ type: "image", mime_type: "image/png" });
    expect(instance.body.generation_config).toEqual({ thinking_level: "high" });
    expect((instance.body.input as Array<{ text?: string }>).at(-1)!.text).toBe(
      "Segment each corn kernel in a distinct solid color, the other pixels will be solid black. No gradients, no borders, just solid colors.",
    );

    const depth = build({ task: "depth_map" }, { prompt: "", images: [img()] });
    const depthText = (depth.body.input as Array<{ text?: string }>).at(-1)!.text!;
    expect(depthText).toMatch(/^Produce a metric depth map of this image using a continuous rainbow gradient: black at 0m, dark red at 0\.38m/);
    expect(depthText).toMatch(/white at infinity\. Blend depth smoothly without original colors, textures, or shadows\./);
    expect(depthText).toMatch(/ignore them and predict the depth of the scene behind them\.$/);
    const steered = build({ task: "depth_map" }, { prompt: "For transparent surfaces like glass, treat the glass as opaque", images: [img()] });
    expect((steered.body.input as Array<{ text?: string }>).at(-1)!.text).toMatch(/treat the glass as opaque\.$/);

    const normals = build({ task: "surface_normals" }, { prompt: "Predict only the surface normals of the sheet", images: [img()] });
    const normalsText = (normals.body.input as Array<{ text?: string }>).at(-1)!.text!;
    expect(normalsText).toMatch(/^Generate a camera-space 3D surface normal map aligned 1:1 with every pixel of this image/);
    expect(normalsText).toContain("R = (1 - nx)/2 * 255, G = (1 + ny)/2 * 255, B = (1 + nz)/2 * 255");
    expect(normalsText).toMatch(/Predict only the surface normals of the sheet\.$/);
    for (const request of [instance, depth, normals]) {
      expect((request.body.response_format as Record<string, unknown>).aspect_ratio).toBeUndefined();
    }
  });

  it("a recipe honours an explicit thinking level, otherwise its documented default", () => {
    expect(build({ task: "depth_map", thinkingLevel: "minimal" }, { images: [img()] }).body.generation_config).toEqual({ thinking_level: "minimal" });
  });

  it("lists every task with a label, a description and an expected output (data-driven table)", () => {
    expect(NB3_TASK_IDS).toEqual(["generate", "upscale", "svg_layering", "layer_decomposition", "object_segmentation", "instance_segmentation", "depth_map", "surface_normals"]);
    for (const task of NB3_TASKS) {
      expect(task.label).toBeTruthy();
      expect(task.description.length).toBeGreaterThan(20);
      expect(task.expected).toBeTruthy();
      expect(task.timeoutMs).toBeGreaterThanOrEqual(300_000);
    }
  });

  it("rejects an unknown task, background, format or thinking level with the choices", () => {
    expect(fails({ task: "paint" })).toMatch(/choose generate, upscale/);
    expect(fails({ background: "glass" })).toMatch(/choose auto, opaque, transparent/);
    expect(fails({ outputFormat: "gif" })).toMatch(/choose auto, png, jpeg/);
    expect(fails({ thinkingLevel: "extreme" })).toMatch(/choose minimal, medium, high/);
    expect(fails({ aspectRatio: "7:5" })).toMatch(/Invalid aspect ratio/);
  });

  it("which tasks need a prompt", () => {
    expect(nb3PromptOptional("nano-banana-3", { task: "upscale" })).toBe(true);
    expect(nb3PromptOptional("gemini-nano-banana-3", { task: "depth_map" })).toBe(true);
    expect(nb3PromptOptional("nano-banana-3", { task: "generate" })).toBe(false);
    expect(nb3PromptOptional("nano-banana-3", undefined)).toBe(false);
    expect(nb3PromptOptional("nano-banana-pro", { task: "upscale" })).toBe(false);
  });
});

describe("hard mask editing", () => {
  const base = { ...img(1024, 768), data: "BASE" };
  const mask = { ...img(1024, 768), data: "MASK" };

  it("annotates the base image and the mask, omits the aspect ratio, keeps the size", () => {
    const { body } = build({ aspectRatio: "1:1", resolution: "2K" }, { prompt: "Replace the mug", images: [base], mask });
    expect(body.input).toEqual([
      { type: "image", mime_type: "image/png", data: "BASE", annotations: [{ type: "image_metadata", reference_type: "base_image" }] },
      { type: "image", mime_type: "image/png", data: "MASK", annotations: [{ type: "image_metadata", reference_type: "mask" }] },
      { type: "text", text: "Replace the mug" },
    ]);
    expect(body.response_format).toEqual({ type: "image", image_size: "2K" });
    expect(body.response_modalities).toEqual(["text", "image"]);
  });

  it("needs exactly one base image", () => {
    expect(fails({}, { images: [], mask })).toMatch(/exactly one base image/);
    expect(fails({}, { images: [base, base], mask })).toMatch(/exactly one base image.*found 2/);
  });

  it("rejects a mask of another pixel size with both sizes named", () => {
    const error = fails({}, { images: [base], mask: img(1024, 1024) });
    expect(error).toContain("1024x1024");
    expect(error).toContain("1024x768");
    expect(error).toMatch(/must match exactly/);
  });

  it("rejects a JPEG mask and a mask on another task", () => {
    expect(fails({}, { images: [base], mask: img(1024, 768, "image/jpeg") })).toMatch(/lossless PNG/);
    expect(fails({ task: "upscale" }, { images: [base], mask })).toMatch(/only works with the "Generate \/ edit" task/);
  });
});

describe("response parsing", () => {
  const response = (steps: unknown[], extra: Record<string, unknown> = {}) => ({ status: "completed", steps, ...extra });

  it("collects every image of every model_output step in order, ignoring thoughts and the input", () => {
    const parsed = parseNb3Response(
      response([
        { type: "user_input", content: [{ type: "image", data: "INPUT", mime_type: "image/png" }] },
        { type: "thought", content: [{ type: "image", data: "THOUGHT", mime_type: "image/png" }] },
        { type: "model_output", content: [{ type: "text", text: "Here you go" }, { type: "image", data: "L0", mime_type: "image/png" }] },
        { type: "model_output", content: [{ type: "image", data: "L1", mime_type: "image/png" }, { type: "image", data: "L2" }] },
      ]),
    );
    expect(parsed.images.map((image) => image.data)).toEqual(["L0", "L1", "L2"]);
    expect(parsed.images[2].mimeType).toBe("image/png");
    expect(parsed.texts).toEqual(["Here you go"]);
  });

  it("returns data URLs; a layered-SVG run lists the PNG preview first and the SVG second", () => {
    const parsed = parseNb3Response(
      response([
        {
          type: "model_output",
          content: [
            { type: "image", data: "U1ZH", mime_type: "image/svg+xml" },
            { type: "image", data: "UE5H", mime_type: "image/png" },
          ],
        },
      ]),
    );
    const svgTask = NB3_TASKS.find((task) => task.id === "svg_layering")!;
    expect(nb3Outputs(parsed, svgTask).map((o) => o.data)).toEqual(["data:image/png;base64,UE5H", "data:image/svg+xml;base64,U1ZH"]);
    const generateTask = NB3_TASKS[0];
    expect(nb3Outputs(parsed, generateTask).map((o) => o.data)[0]).toBe("data:image/svg+xml;base64,U1ZH");
  });

  it("explains a text-only answer and an empty one", () => {
    const refusal = parseNb3Response(response([{ type: "model_output", content: [{ type: "text", text: "I can't create that image." }] }]));
    expect(refusal.images).toEqual([]);
    expect(nb3NoImageMessage(refusal)).toBe("Nano Banana 3 returned no image: I can't create that image.");
    expect(nb3NoImageMessage(parseNb3Response(response([])))).toMatch(/safety filter/);
    expect(nb3NoImageMessage(parseNb3Response({ status: "failed", error: { message: "boom" } }))).toMatch(/did not finish \(failed\)\. boom/);
  });

  it("reports the generation metadata with an estimated cost", () => {
    const request = build({ task: "layer_decomposition", resolution: "2K" }, { images: [img(1000, 1000)] });
    const parsed = parseNb3Response(response([{ type: "model_output", content: [{ type: "image", data: "A", mime_type: "image/png" }, { type: "image", data: "B", mime_type: "image/png" }] }]));
    const generation = nb3Generation(request, parsed, 0.1008);
    expect(generation).toMatchObject({
      modelId: "gemini-nano-banana-3",
      outputFormat: "png",
      cost: { amount: 0.1008, currency: "USD", estimated: true },
      parameters: { task: "layer_decomposition", thinkingLevel: "high", imageSize: "2K", aspectRatio: "1:1", images: 2 },
    });
  });
});

describe("aspect ratio matching", () => {
  it("picks the nearest supported ratio", () => {
    expect(nearestAspectRatio(1500, 2000)).toBe("3:4");
    expect(nearestAspectRatio(1920, 1080)).toBe("16:9");
    expect(nearestAspectRatio(1000, 1000)).toBe("1:1");
    expect(nearestAspectRatio(4000, 520)).toBe("8:1");
  });
});

describe("schema", () => {
  const base = [
    { name: "aspectRatio", type: "string" as const, enum: ["1:1", "16:9"], default: "1:1" },
    { name: "resolution", type: "string" as const, enum: ["1K", "2K", "4K", "8K"], default: "2K" },
    { name: "useGoogleSearch", type: "boolean" as const, default: false },
    { name: "useImageSearch", type: "boolean" as const, default: false },
  ];

  it("adds task, background, outputFormat and thinkingLevel, with visibility by task", () => {
    const parameters = nanoBanana3Parameters(base);
    expect(parameters.map((p) => p.name)).toEqual(["task", "aspectRatio", "resolution", "useGoogleSearch", "useImageSearch", "background", "outputFormat", "thinkingLevel"]);
    const byName = (name: string) => parameters.find((p) => p.name === name)!;
    const visible = (name: string, values: Record<string, unknown>) => isParameterVisible(byName(name), values, parameters);
    expect(visible("background", {})).toBe(true);
    expect(visible("background", { task: "upscale" })).toBe(false);
    expect(visible("background", { task: "object_segmentation" })).toBe(false);
    expect(visible("outputFormat", { task: "upscale" })).toBe(true);
    expect(visible("outputFormat", { task: "depth_map" })).toBe(false);
    expect(visible("thinkingLevel", { task: "upscale" })).toBe(false);
    expect(visible("thinkingLevel", { task: "layer_decomposition" })).toBe(true);
    expect(visible("useGoogleSearch", { task: "svg_layering" })).toBe(false);
    expect(visible("useGoogleSearch", {})).toBe(true);
    expect(visible("aspectRatio", { task: "upscale" })).toBe(false);
    expect(visible("aspectRatio", { task: "svg_layering" })).toBe(true);
    expect(byName("task").enum).toEqual(NB3_TASK_IDS);
  });

  it("names two image inputs, so the node shows Image and Mask sockets", () => {
    expect(NB3_INPUT_SCHEMA.map((i) => `${i.name}:${i.type}`)).toEqual(["prompt:text", "image:image", "mask:image"]);
    expect(NB3_INPUT_SCHEMA.find((i) => i.name === "mask")?.label).toBe("Mask");
  });
});

describe("resolveNb3Settings", () => {
  it("defaults to generate with the documented medium thinking", () => {
    const resolved = resolveNb3Settings({});
    expect(resolved.ok && resolved.settings.task.id).toBe("generate");
    expect(resolved.ok && resolved.settings.thinkingLevel).toBe("medium");
  });
});
