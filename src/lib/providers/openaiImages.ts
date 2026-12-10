import type { ModelInput, ModelParameter, ProviderModel } from "./types";

/**
 * GPT Image 2.x family (Sunburst = detail and edit precision, Flare = speed).
 * To add the next release, add its minor number to GPT_IMAGE_RELEASES below;
 * the id pattern, settings, validation and cost estimate all follow from it.
 */
const GPT_IMAGE_ID = /^gpt-image-2\.(\d+)-(sunburst|flare)(-\d{4}-\d{2}-\d{2})?$/;

/** First release with the `complexity` setting (planning effort before rendering). */
const COMPLEXITY_SINCE_MINOR = 6;

/** First release that can answer with SVG or animated GIF output. */
const SVG_GIF_SINCE_MINOR = 6;

/**
 * First release that takes a `markup` overlay on edits. Guide: "For markup-guided edits with supported
 * GPT-Image-2.5 and GPT-Image-2.6 models"; edits reference: "Supports GPT Image 2.5."
 */
const MARKUP_SINCE_MINOR = 5;

/** Newest first; the model menu lists them in this order. */
const GPT_IMAGE_RELEASES = [6, 5] as const;

const GPT_IMAGE_VARIANTS = {
  sunburst: { name: "Sunburst", description: "OpenAI image generation and editing with a focus on quality and editing precision." },
  flare: { name: "Flare", description: "OpenAI image generation and editing with a focus on speed for everyday use." },
} as const;

/**
 * A GPT Image 2.x model from its id alone: the curated table below and live
 * discovery both build their entries here, so a release OpenAI ships before
 * this file knows it still gets a name, description and the right settings.
 */
export function describeGptImageModel(modelId: string): ProviderModel | null {
  const match = GPT_IMAGE_ID.exec(modelId);
  if (!match) return null;
  const variant = GPT_IMAGE_VARIANTS[match[2] as keyof typeof GPT_IMAGE_VARIANTS];
  const alias = `gpt-image-2.${match[1]}-${match[2]}`;
  return {
    id: modelId,
    name: `GPT Image 2.${match[1]} ${variant.name}${match[3] ? ` (${match[3].slice(1)})` : ""}`,
    description: variant.description,
    provider: "openai",
    capabilities: ["text-to-image", "image-to-image"],
    pageUrl: `https://developers.openai.com/api/docs/models/${alias}`,
  };
}

export const OPENAI_GPT_IMAGE_MODELS: ProviderModel[] = GPT_IMAGE_RELEASES.flatMap(minor =>
  (Object.keys(GPT_IMAGE_VARIANTS) as Array<keyof typeof GPT_IMAGE_VARIANTS>).map(variant => describeGptImageModel(`gpt-image-2.${minor}-${variant}`)!),
);

function gptImageMinor(modelId: string): number | null {
  const match = GPT_IMAGE_ID.exec(modelId);
  return match ? Number(match[1]) : null;
}

/** True for any GPT Image 2.x model: arbitrary sizes, extra quality levels, token-based cost. */
export function isOpenAIGptImage(modelId: string): boolean {
  return gptImageMinor(modelId) !== null;
}

/** True when the model takes the `complexity` setting (GPT Image 2.6 and later). */
export function openAIImageSupportsComplexity(modelId: string): boolean {
  const minor = gptImageMinor(modelId);
  return minor !== null && minor >= COMPLEXITY_SINCE_MINOR;
}

/** True when the model can answer with `svg` or animated `gif` output (GPT Image 2.6 and later). */
export function openAIImageSupportsSvgGif(modelId: string): boolean {
  const minor = gptImageMinor(modelId);
  return minor !== null && minor >= SVG_GIF_SINCE_MINOR;
}

/** True when the model takes a `markup` overlay on image edits (GPT Image 2.5 and later). */
export function openAIImageSupportsMarkup(modelId: string): boolean {
  const minor = gptImageMinor(modelId);
  return minor !== null && minor >= MARKUP_SINCE_MINOR;
}

/** Schema name of the markup socket; the generate route files its image under `dynamicInputs.markup`. */
export const OPENAI_MARKUP_INPUT = "markup";

/** The limits the guide documents: "at most 16,777,216 pixels" for the first image and the overlay, 50 MB for the annotation file. */
export const OPENAI_MARKUP_MAX_PIXELS = 16_777_216;
export const OPENAI_MARKUP_MAX_BYTES = 50 * 1024 * 1024;

/** One line for the settings panel: what a markup edit needs from the prompt. */
export const OPENAI_MARKUP_PROMPT_HINT =
  "Markup edit: wire an Annotation node's Overlay output into the Markup socket, then say in the prompt what to do with the marks, e.g. \"Recolor the object inside the red circle to blue; keep everything else unchanged.\"";

/** The inputs an OpenAI image model shows: prompt, reference images, and (2.5+) the markup overlay as its own socket. */
export function openAIImageInputs(modelId: string): ModelInput[] {
  const inputs: ModelInput[] = [
    { name: "prompt", type: "text", required: true, label: "Prompt" },
    { name: "image", type: "image", required: false, label: "Image", isArray: true },
  ];
  if (openAIImageSupportsMarkup(modelId)) {
    inputs.push({
      name: OPENAI_MARKUP_INPUT,
      type: "image",
      required: false,
      label: "Markup overlay",
      description: "Transparent PNG of circles, arrows or sketches, the same pixel size as the first image. Wire the Annotation node's Overlay output here and describe the change in the prompt.",
    });
  }
  return inputs;
}

/** Facts about a markup request, measured by the caller (pixel sizes need the image bytes). */
export interface OpenAIMarkupFacts {
  /** Reference images that will be sent as `image[]`; markup applies to the first. */
  referenceCount: number;
  /** The overlay's bytes (a PNG) and whether it carries an alpha channel. */
  overlay: { width: number; height: number; bytes: number; hasAlpha: boolean };
  /** First reference image after orientation; null when its size could not be read. */
  base: { width: number; height: number; bytes?: number } | null;
}

/**
 * Cross-field rules of a markup edit, checked before any request: the model must support it, there must be a
 * first image for it to apply to, the overlay must have transparency and match that image's pixel size, and
 * both stay inside the documented limits. The guide does not forbid SVG or GIF output with markup, so those
 * formats are left to OpenAI to accept or refuse. Null when fine.
 */
export function validateOpenAIMarkup(modelId: string, facts: OpenAIMarkupFacts): string | null {
  if (!openAIImageSupportsMarkup(modelId)) return "Markup edits need GPT Image 2.5 or newer. Disconnect the Markup socket or pick another model.";
  if (facts.referenceCount < 1) return "A markup edit needs an input image for the marks to apply to. Connect the original image to the first image socket.";
  const { overlay, base } = facts;
  if (!overlay.hasAlpha) return "The markup overlay must be a PNG with transparency. Use the Annotation node's Overlay output, not the flattened image.";
  if (overlay.bytes > OPENAI_MARKUP_MAX_BYTES) return "The markup overlay file must be smaller than 50 MB.";
  if (overlay.width * overlay.height > OPENAI_MARKUP_MAX_PIXELS) return "The markup overlay can have at most 16,777,216 pixels.";
  if (base) {
    if (base.width * base.height > OPENAI_MARKUP_MAX_PIXELS) return "The first input image can have at most 16,777,216 pixels when used with markup.";
    if (base.width !== overlay.width || base.height !== overlay.height) {
      return `The markup overlay is ${overlay.width}×${overlay.height} but the first image is ${base.width}×${base.height}. They must be the same size; draw the marks on that image in an Annotation node and use its Overlay output.`;
    }
  }
  return null;
}

const RASTER_OUTPUT_FORMATS = ["png", "jpeg", "webp"] as const;

/** The `output_format` values OpenAI accepts for the model. */
export function openAIImageOutputFormats(modelId: string): string[] {
  return openAIImageSupportsSvgGif(modelId) ? [...RASTER_OUTPUT_FORMATS, "svg", "gif"] : [...RASTER_OUTPUT_FORMATS];
}

export const OPENAI_IMAGE_SIZE_PRESETS = [
  "auto", "1024x1024", "1536x1024", "1024x1536", "1536x864", "864x1536",
  "2048x1152", "1152x2048", "2048x2048", "3840x2160", "2160x3840",
];

const OUTPUT_FORMAT_PARAMETER_BASE: Omit<ModelParameter, "enum"> = { name: "output_format", type: "string", default: "png" };

/** Settings every GPT Image 2.x model shows; the output-format list and conditional settings are added per model. */
const OPENAI_GPT_IMAGE_PARAMETERS: ModelParameter[] = [
  { name: "size", type: "string", description: "Output dimensions. Sizes above 2560×1440 are experimental.", default: "auto" },
  { name: "quality", type: "string", enum: ["auto", "low", "medium", "high", "xhigh", "max"], default: "auto" },
  { name: "background", type: "string", enum: ["auto", "opaque", "transparent"], default: "auto" },
];

const COMPRESSION_PARAMETER: ModelParameter = {
  name: "output_compression", type: "integer", description: "JPEG or WebP compression quality", minimum: 0, maximum: 100, default: 100,
  visibleWhen: { param: "output_format", in: ["jpeg", "webp"] },
};

/** GIF limits, from the Images API reference (`frame_count`, `frame_duration_ms`) and the image generation guide. */
const GIF_FRAME_COUNT = { minimum: 2, maximum: 16, default: 9 } as const;
const GIF_FRAME_DURATION_MS = { minimum: 20, maximum: 2000, default: 200 } as const;

const GIF_PARAMETERS: ModelParameter[] = [
  { name: "frame_count", type: "integer", description: "Frames in the animated GIF.", ...GIF_FRAME_COUNT, visibleWhen: { param: "output_format", in: ["gif"] } },
  { name: "frame_duration_ms", type: "integer", description: "Milliseconds each frame shows (rounded to 10 ms).", ...GIF_FRAME_DURATION_MS, visibleWhen: { param: "output_format", in: ["gif"] } },
];

/** Efforts the Images API accepts for the SVG author's reasoning (`svg.reasoning.effort`). */
export const OPENAI_SVG_REASONING_EFFORTS = ["none", "minimal", "low", "medium", "high", "xhigh", "max"] as const;

const SVG_PARAMETERS: ModelParameter[] = [
  { name: "svg_model", type: "string", description: "Model that writes the SVG. Leave empty unless your OpenAI project has SVG model selection enabled.", visibleWhen: { param: "output_format", in: ["svg"] } },
  { name: "svg_reasoning_effort", type: "string", description: "Reasoning effort of the SVG author model (needs an SVG author model).", enum: [...OPENAI_SVG_REASONING_EFFORTS], visibleWhen: { param: "output_format", in: ["svg"] } },
];

const COMPLEXITY_LEVELS = ["low", "medium", "high"] as const;

const COMPLEXITY_PARAMETER: ModelParameter = {
  name: "complexity",
  type: "string",
  description: "How much the model plans before rendering. Higher suits dense text and layouts; lower suits small edits. No extra cost.",
  enum: [...COMPLEXITY_LEVELS],
  default: "high",
};

/** The settings a GPT Image 2.x model shows, so each model offers only what OpenAI accepts for it. */
export function openAIGptImageParameters(modelId: string): ModelParameter[] {
  const svgGif = openAIImageSupportsSvgGif(modelId);
  return [
    ...OPENAI_GPT_IMAGE_PARAMETERS,
    { ...OUTPUT_FORMAT_PARAMETER_BASE, enum: openAIImageOutputFormats(modelId) },
    COMPRESSION_PARAMETER,
    ...(svgGif ? [...GIF_PARAMETERS, ...SVG_PARAMETERS] : []),
    ...(openAIImageSupportsComplexity(modelId) ? [COMPLEXITY_PARAMETER] : []),
  ];
}

/**
 * Shared by the settings UI and API so invalid custom sizes never reach OpenAI.
 * GIF sizes describe one frame: OpenAI documents only "positive dimensions that
 * are multiples of 16" for them, so the still-image ratio and pixel-count
 * rules are not applied (the API enforces the model's frame limits itself).
 */
export function validateOpenAIImageSize(size: unknown, outputFormat?: unknown): string | null {
  if (size === "auto") return null;
  if (typeof size !== "string" || !/^\d+x\d+$/.test(size)) {
    return "Use auto or dimensions such as 1536x864.";
  }
  const [width, height] = size.split("x").map(Number);
  if (outputFormat === "gif") {
    if (!width || !height || width % 16 || height % 16 || width > 3840 || height > 3840) {
      return "GIF frame width and height must be positive multiples of 16, at most 3840 pixels.";
    }
    return null;
  }
  if (!width || !height || width % 16 || height % 16 || width > 3840 || height > 3840) {
    return "Width and height must be positive multiples of 16, at most 3840 pixels.";
  }
  if (width / height > 3 || height / width > 3) {
    return "Aspect ratio must be between 1:3 and 3:1.";
  }
  if (width * height < 655_360 || width * height > 8_294_400) {
    return "Image size must be between 655,360 and 8,294,400 pixels.";
  }
  return null;
}

/** Images API reference for `n` (generations and edits): "minimum: 1, maximum: 10". */
export const OPENAI_MAX_IMAGES = 10;

function integerInRange(value: unknown, minimum: number, maximum: number): boolean {
  return typeof value === "number" && Number.isInteger(value) && value >= minimum && value <= maximum;
}

export function validateOpenAIImageParameters(modelId: string, params: Record<string, unknown>): string | null {
  const format = params.output_format ?? "png";
  if (params.n !== undefined) {
    // Images API reference: "The number of images to generate. Must be between 1 and 10."
    if (!integerInRange(params.n, 1, OPENAI_MAX_IMAGES)) return `OpenAI's image count (n) must be a whole number from 1 to ${OPENAI_MAX_IMAGES}.`;
    // Guide and reference: "SVG generation requires n=1".
    if (format === "svg" && params.n !== 1) return "SVG output makes one image per request (OpenAI requires n=1). Set images per run to 1 or pick another output format.";
  }
  if (params.size !== undefined && isOpenAIGptImage(modelId)) {
    const error = validateOpenAIImageSize(params.size, format);
    if (error) return error;
  }
  const quality = isOpenAIGptImage(modelId)
    ? ["auto", "low", "medium", "high", "xhigh", "max"]
    : ["auto", "low", "medium", "high"];
  for (const [key, allowed] of Object.entries({ quality, background: ["auto", "opaque", "transparent"], output_format: openAIImageOutputFormats(modelId) })) {
    if (params[key] === undefined || allowed.includes(params[key] as string)) continue;
    if (key === "output_format" && (params[key] === "svg" || params[key] === "gif")) {
      return `${String(params[key]).toUpperCase()} output needs GPT Image 2.6 or newer.`;
    }
    return `Unsupported OpenAI ${key}.`;
  }
  if (params.complexity !== undefined) {
    if (!openAIImageSupportsComplexity(modelId)) return "Complexity needs GPT Image 2.6 or newer.";
    if (!(COMPLEXITY_LEVELS as readonly string[]).includes(params.complexity as string)) return "Unsupported OpenAI complexity.";
  }
  if (params.background === "transparent" && (format === "jpeg" || format === "gif")) {
    return "Transparent backgrounds require PNG or WebP output, or SVG on GPT Image 2.6 and newer. Change the output format or background.";
  }
  const compression = params.output_compression;
  if (compression !== undefined && !integerInRange(compression, 0, 100)) {
    return "Output compression must be an integer from 0 to 100.";
  }
  // Settings of another output format are ignored (and never sent), not rejected:
  // the settings panel keeps their defaults in the node while their fields are hidden.
  if (format === "gif") {
    if (params.frame_count !== undefined && !integerInRange(params.frame_count, GIF_FRAME_COUNT.minimum, GIF_FRAME_COUNT.maximum)) {
      return `Frame count must be an integer from ${GIF_FRAME_COUNT.minimum} to ${GIF_FRAME_COUNT.maximum}.`;
    }
    if (params.frame_duration_ms !== undefined && !integerInRange(params.frame_duration_ms, GIF_FRAME_DURATION_MS.minimum, GIF_FRAME_DURATION_MS.maximum)) {
      return `Frame duration must be an integer from ${GIF_FRAME_DURATION_MS.minimum} to ${GIF_FRAME_DURATION_MS.maximum} ms.`;
    }
  }
  if (format === "svg") {
    const { svg_model: svgModel, svg_reasoning_effort: effort } = params;
    if (svgModel !== undefined && (typeof svgModel !== "string" || svgModel.length > 200)) return "SVG author model must be a model id of at most 200 characters.";
    if (effort !== undefined && effort !== "" && !(OPENAI_SVG_REASONING_EFFORTS as readonly string[]).includes(effort as string)) return "Unsupported SVG reasoning effort.";
    if (effort !== undefined && effort !== "" && !(typeof svgModel === "string" && svgModel.trim())) {
      return "Choose an SVG author model to set its reasoning effort.";
    }
  }
  return null;
}

/**
 * The settings OpenAI should receive, from a node's stored parameters: only
 * the keys that apply to the chosen output format (a stale `frame_count`
 * after switching GIF to PNG is dropped), with the same defaults the
 * generations route has always used. Assumes validateOpenAIImageParameters passed.
 */
export function openAIImageRequestSettings(modelId: string, params: Record<string, unknown>): Record<string, unknown> {
  const settings: Record<string, unknown> = { size: "auto", quality: "auto", background: "auto", output_format: "png", n: 1 };
  for (const key of ["size", "quality", "background", "output_format", "complexity", "n"] as const) {
    if (params[key] !== undefined) settings[key] = params[key];
  }
  const format = settings.output_format;
  if ((format === "jpeg" || format === "webp") && params.output_compression !== undefined) {
    settings.output_compression = params.output_compression;
  }
  if (format === "gif" && openAIImageSupportsSvgGif(modelId)) {
    for (const key of ["frame_count", "frame_duration_ms"] as const) {
      if (params[key] !== undefined) settings[key] = params[key];
    }
  }
  if (format === "svg" && openAIImageSupportsSvgGif(modelId)) {
    const svgModel = typeof params.svg_model === "string" ? params.svg_model.trim() : "";
    if (svgModel) {
      settings.svg_model = svgModel;
      if (typeof params.svg_reasoning_effort === "string" && params.svg_reasoning_effort) settings.svg_reasoning_effort = params.svg_reasoning_effort;
    }
  }
  return settings;
}

/**
 * USD token rates for GPT Image 2.5 (verified 2026-09-09) and 2.6 (verified 2026-12-09) on the Sunburst/Flare model pages; both releases list the same rates.
 * The Images response does not document a reliable cache breakdown, so this
 * uses uncached rates and remains an estimate even though token counts are real.
 */
export function estimateOpenAIGptImageCost(
  modelId: string,
  usage?: import("@/types/api").ImageGenerationMetadata["usage"],
  outputFormat?: string,
): import("@/types/api").ImageGenerationMetadata["cost"] {
  if (!isOpenAIGptImage(modelId) || !usage) return undefined;
  // SVG output is billed twice: the image model's rate for the reference image
  // (`usage`) plus the SVG author model's rate for the tokens it writes
  // (`svg_usage`, priced per author model, which this app does not know). Any
  // number computed from `usage` alone would look exact and be too low, so no
  // cost is reported for SVG; the token counts are still returned as usage.
  if (outputFormat === "svg") return undefined;
  const { textInputTokens, imageInputTokens, imageOutputTokens } = usage;
  if (![textInputTokens, imageInputTokens, imageOutputTokens].every(value => Number.isSafeInteger(value) && value >= 0)) return undefined;
  return {
    amount: (textInputTokens * 5 + imageInputTokens * 8 + imageOutputTokens * 30) / 1_000_000,
    currency: "USD",
    estimated: true,
  };
}
