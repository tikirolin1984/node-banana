import type { ModelParameter, ProviderModel } from "./types";

/**
 * GPT Image 2.x family (Sunburst = detail and edit precision, Flare = speed).
 * To add the next release, add its minor number to GPT_IMAGE_RELEASES below;
 * the id pattern, settings, validation and cost estimate all follow from it.
 */
const GPT_IMAGE_ID = /^gpt-image-2\.(\d+)-(sunburst|flare)(-\d{4}-\d{2}-\d{2})?$/;

/** First release with the `complexity` setting (planning effort before rendering). */
const COMPLEXITY_SINCE_MINOR = 6;

/** Newest first; the model menu lists them in this order. */
const GPT_IMAGE_RELEASES = [6, 5] as const;

const GPT_IMAGE_VARIANTS = {
  sunburst: { name: "Sunburst", description: "OpenAI image generation and editing with a focus on quality and editing precision." },
  flare: { name: "Flare", description: "OpenAI image generation and editing with a focus on speed for everyday use." },
} as const;

export const OPENAI_GPT_IMAGE_MODELS: ProviderModel[] = GPT_IMAGE_RELEASES.flatMap(minor =>
  (Object.keys(GPT_IMAGE_VARIANTS) as Array<keyof typeof GPT_IMAGE_VARIANTS>).map((variant): ProviderModel => ({
    id: `gpt-image-2.${minor}-${variant}`,
    name: `GPT Image 2.${minor} ${GPT_IMAGE_VARIANTS[variant].name}`,
    description: GPT_IMAGE_VARIANTS[variant].description,
    provider: "openai",
    capabilities: ["text-to-image", "image-to-image"],
    pageUrl: `https://developers.openai.com/api/docs/models/gpt-image-2.${minor}-${variant}`,
  })),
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

export const OPENAI_IMAGE_SIZE_PRESETS = [
  "auto", "1024x1024", "1536x1024", "1024x1536", "1536x864", "864x1536",
  "2048x1152", "1152x2048", "2048x2048", "3840x2160", "2160x3840",
];

const OPENAI_GPT_IMAGE_PARAMETERS: ModelParameter[] = [
  { name: "size", type: "string", description: "Output dimensions. Sizes above 2560×1440 are experimental.", default: "auto" },
  { name: "quality", type: "string", enum: ["auto", "low", "medium", "high", "xhigh", "max"], default: "auto" },
  { name: "background", type: "string", enum: ["auto", "opaque", "transparent"], default: "auto" },
  { name: "output_format", type: "string", enum: ["png", "jpeg", "webp"], default: "png" },
  { name: "output_compression", type: "integer", description: "JPEG or WebP compression quality", minimum: 0, maximum: 100, default: 100 },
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
  return openAIImageSupportsComplexity(modelId)
    ? [...OPENAI_GPT_IMAGE_PARAMETERS, COMPLEXITY_PARAMETER]
    : OPENAI_GPT_IMAGE_PARAMETERS;
}

/** Shared by the settings UI and API so invalid custom sizes never reach OpenAI. */
export function validateOpenAIImageSize(size: unknown): string | null {
  if (size === "auto") return null;
  if (typeof size !== "string" || !/^\d+x\d+$/.test(size)) {
    return "Use auto or dimensions such as 1536x864.";
  }
  const [width, height] = size.split("x").map(Number);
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

export function validateOpenAIImageParameters(modelId: string, params: Record<string, unknown>): string | null {
  if (params.n !== undefined && params.n !== 1) return "OpenAI nodes currently support one output image per run (n=1).";
  if (params.size !== undefined && isOpenAIGptImage(modelId)) {
    const error = validateOpenAIImageSize(params.size);
    if (error) return error;
  }
  const quality = isOpenAIGptImage(modelId)
    ? ["auto", "low", "medium", "high", "xhigh", "max"]
    : ["auto", "low", "medium", "high"];
  for (const [key, allowed] of Object.entries({ quality, background: ["auto", "opaque", "transparent"], output_format: ["png", "jpeg", "webp"] })) {
    if (params[key] !== undefined && !allowed.includes(params[key] as string)) return `Unsupported OpenAI ${key}.`;
  }
  if (params.complexity !== undefined) {
    if (!openAIImageSupportsComplexity(modelId)) return "Complexity needs GPT Image 2.6 or newer.";
    if (!(COMPLEXITY_LEVELS as readonly string[]).includes(params.complexity as string)) return "Unsupported OpenAI complexity.";
  }
  if (params.background === "transparent" && params.output_format === "jpeg") {
    return "Transparent backgrounds require PNG or WebP. Change the output format or background.";
  }
  const compression = params.output_compression;
  if (compression !== undefined && (typeof compression !== "number" || !Number.isInteger(compression) || compression < 0 || compression > 100)) {
    return "Output compression must be an integer from 0 to 100.";
  }
  return null;
}

/**
 * USD token rates for GPT Image 2.5 (verified 2026-09-09) and 2.6 (verified 2026-12-09) on the Sunburst/Flare model pages; both releases list the same rates.
 * The Images response does not document a reliable cache breakdown, so this
 * uses uncached rates and remains an estimate even though token counts are real.
 */
export function estimateOpenAIGptImageCost(modelId: string, usage?: import("@/types/api").ImageGenerationMetadata["usage"]): import("@/types/api").ImageGenerationMetadata["cost"] {
  if (!isOpenAIGptImage(modelId) || !usage) return undefined;
  const { textInputTokens, imageInputTokens, imageOutputTokens } = usage;
  if (![textInputTokens, imageInputTokens, imageOutputTokens].every(value => Number.isSafeInteger(value) && value >= 0)) return undefined;
  return {
    amount: (textInputTokens * 5 + imageInputTokens * 8 + imageOutputTokens * 30) / 1_000_000,
    currency: "USD",
    estimated: true,
  };
}
