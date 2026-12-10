/**
 * Nano Banana 3 (`gemini-nano-banana-3`) through Google's Interactions API.
 *
 * Pure: ids, the task table, the settings schema, validation, the request
 * builder and the response parser. The HTTP call lives in
 * `src/app/api/generate/providers/gemini-nb3.ts`; the node, the agent and the
 * schema route read the same tables, so a new task is one entry in NB3_TASKS.
 *
 * Contract (https://aistudio.google.com/docs/image-generation.md and
 * /docs/models/gemini-nano-banana-3.md): POST /v1beta/interactions with
 * `Api-Revision: 2026-05-20`, `input` as typed parts, `generation_config`
 * ({thinking_level, image_config: {task}}), `response_format`
 * ({type: "image", aspect_ratio, image_size, background, mime_type}) and
 * `tools` for search. Images come back in `steps[].content[]` of the
 * `model_output` steps.
 */

import { EXTENDED_ASPECT_RATIOS } from "@/types/models";
import type { ImageGenerationMetadata } from "@/types/api";
import type { ModelInput, ModelParameter } from "./types";

// --- Identity ---------------------------------------------------------------

/** The model id the API takes. */
export const NB3_MODEL_ID = "gemini-nano-banana-3";
/** The id the app's model list (ModelType) uses. */
export const NB3_APP_MODEL_ID = "nano-banana-3";
export const NB3_ENDPOINT = "https://generativelanguage.googleapis.com/v1beta/interactions";
export const NB3_API_REVISION = "2026-05-20";
/** Inline request bodies are limited to 20 MB; stay a little under it. */
export const NB3_MAX_REQUEST_BYTES = 19 * 1024 * 1024;

export function isNanoBanana3(modelId: string | null | undefined): boolean {
  return modelId === NB3_MODEL_ID || modelId === NB3_APP_MODEL_ID;
}

// --- Settings vocabulary -------------------------------------------------------

export const NB3_BACKGROUNDS = ["auto", "opaque", "transparent"] as const;
export const NB3_OUTPUT_FORMATS = ["auto", "png", "jpeg"] as const;
export const NB3_THINKING_LEVELS = ["minimal", "medium", "high"] as const;
export const NB3_RESOLUTIONS = ["1K", "2K", "4K", "8K"] as const;
export const NB3_UPSCALE_RESOLUTIONS = ["2K", "4K", "8K"] as const;
export const NB3_MAX_IMAGES = 14;

export type Nb3Background = (typeof NB3_BACKGROUNDS)[number];
export type Nb3OutputFormat = (typeof NB3_OUTPUT_FORMATS)[number];
export type Nb3Thinking = (typeof NB3_THINKING_LEVELS)[number];

export type Nb3TaskId =
  | "generate"
  | "upscale"
  | "svg_layering"
  | "layer_decomposition"
  | "object_segmentation"
  | "instance_segmentation"
  | "depth_map"
  | "surface_normals";

/** How a task treats a setting: the user chooses it, the task fixes it, or the request has none. */
type Control = "setting" | "fixed" | "none";

export interface Nb3TaskDef {
  id: Nb3TaskId;
  label: string;
  /** Shown as the hint under the task picker. */
  description: string;
  /** `generation_config.image_config.task`; absent for prompt-driven tasks. */
  apiTask?: "upscale" | "svg_layering";
  minImages: number;
  maxImages: number;
  /** The user must write a prompt (else a default one is used, or none is sent). */
  promptRequired: boolean;
  /** Whether any text goes to the API (direct upscaling rejects text). */
  sendsPrompt: boolean;
  /** Google Search / Image Search grounding may be on. */
  tools: boolean;
  background: Control;
  /** What `fixed` means: "auto" sends nothing, "transparent" sends it. */
  fixedBackground?: Nb3Background;
  format: Control;
  fixedFormat?: "png";
  thinking: Control;
  defaultThinking: Nb3Thinking;
  /** `setting`: the node's aspect ratio; `match`: the nearest supported ratio to the input; `omit`: the model keeps the input's. */
  aspect: "setting" | "match" | "omit";
  resolution: "setting" | "upscale";
  /** What a run returns, for the UI and the agent. */
  expected: string;
  /** Client timeout (the docs ask for at least 300 s on the slow tasks). */
  timeoutMs: number;
  /** Wraps the user's prompt with the documented wording of the feature. */
  prompt?: (user: string, context: { imageCount: number }) => string;
}

const MINUTE = 60_000;

const stripEnd = (text: string) => text.trim().replace(/[.\s]+$/, "");

const DEPTH_PROMPT =
  "Produce a metric depth map of this image using a continuous rainbow gradient: black at 0m, dark red at 0.38m, red at 0.80m, orange at 1.28m, yellow at 1.83m, yellow-green at 2.47m, green at 3.23m, aquamarine at 4.14m, cyan at 5.28m, sky blue at 6.73m, blue at 8.71m, violet at 11.6m, magenta at 16.5m, pink at 27.4m, pale pink at 50m, and white at infinity. Blend depth smoothly without original colors, textures, or shadows.";

const NORMALS_PROMPT =
  "Generate a camera-space 3D surface normal map aligned 1:1 with every pixel of this image (+x right, +y up, +z toward viewer; R = (1 - nx)/2 * 255, G = (1 + ny)/2 * 255, B = (1 + nz)/2 * 255): camera-facing (+Z) is light blue (128, 128, 255), left-facing (-X) is pinkish red (255, 128, 128), right-facing (+X) is teal (0, 128, 128), upward-facing (+Y) is light green (128, 255, 128), downward-facing (-Y) is purple (128, 0, 128), tilted up+camera is pale cyan (128, 218, 218), tilted left+camera is orchid pink (218, 128, 218), and tilted right+camera is medium blue (37, 128, 218), blending smoothly across curves while stripping away all lighting, shadows, and textures.";

/**
 * Every task Nano Banana 3 offers. The prompt-driven ones (the last five) are
 * recipes: they fix the documented settings of the feature and wrap the user's
 * short prompt in the documentation's own wording.
 */
export const NB3_TASKS: readonly Nb3TaskDef[] = [
  {
    id: "generate",
    label: "Generate / edit",
    description:
      "Text-to-image, edits with up to 14 reference images, and hard mask editing: connect a mask (white = editable, same pixel size as the image) to the Mask socket, with exactly one image.",
    minImages: 0,
    maxImages: NB3_MAX_IMAGES,
    promptRequired: true,
    sendsPrompt: true,
    tools: true,
    background: "setting",
    format: "setting",
    thinking: "setting",
    defaultThinking: "medium",
    aspect: "setting",
    resolution: "setting",
    expected: "1 image",
    timeoutMs: 5 * MINUTE,
  },
  {
    id: "upscale",
    label: "Upscale",
    description:
      "Upscales 1-14 connected images to 2K, 4K or 8K (Resolution), keeping composition and aspect ratio; one result per input, in order. No prompt needed (a connected prompt is ignored). 8K needs inputs of at least 2K. Search tools and thinking don't apply.",
    apiTask: "upscale",
    minImages: 1,
    maxImages: NB3_MAX_IMAGES,
    promptRequired: false,
    sendsPrompt: false,
    tools: false,
    background: "none",
    format: "setting",
    thinking: "none",
    defaultThinking: "medium",
    aspect: "omit",
    resolution: "upscale",
    expected: "1 image per input image",
    timeoutMs: 6 * MINUTE,
  },
  {
    id: "svg_layering",
    label: "Layered SVG",
    description:
      "Generates an editable layered SVG (live text, grouped shapes) plus a flattened PNG preview. Image = the PNG preview, Image 2 = the SVG. Takes a few minutes; search tools aren't available.",
    apiTask: "svg_layering",
    minImages: 0,
    maxImages: NB3_MAX_IMAGES,
    promptRequired: true,
    sendsPrompt: true,
    tools: false,
    background: "none",
    format: "none",
    thinking: "setting",
    defaultThinking: "medium",
    aspect: "setting",
    resolution: "setting",
    expected: "PNG preview + SVG",
    timeoutMs: 9 * MINUTE,
  },
  {
    id: "layer_decomposition",
    label: "Layer decomposition",
    description:
      "Splits one image into 3-6 full-canvas layers: Image = the clean background, then each foreground element on a transparent PNG (stack them in order). Name the layers in the prompt (e.g. \"background, the cat, the title\") or leave it empty. Takes a few minutes.",
    minImages: 1,
    maxImages: 1,
    promptRequired: false,
    sendsPrompt: true,
    tools: false,
    background: "fixed",
    fixedBackground: "auto",
    format: "fixed",
    fixedFormat: "png",
    thinking: "setting",
    defaultThinking: "high",
    aspect: "match",
    resolution: "setting",
    expected: "3-6 layers",
    timeoutMs: 9 * MINUTE,
    prompt: (user) =>
      "Decompose this image into separate full-canvas registered layers, keeping every element at its EXACT original pixel coordinates and scale (do not re-center, enlarge, or crop any layer): " +
      "(1) the clean, fully inpainted background with all foreground subjects and text removed, then one layer per element, each isolated at its exact original position and size on a transparent background" +
      (user.trim()
        ? `. Layers to separate: ${stripEnd(user)}.`
        : ", splitting the foreground into 2 to 5 named groups (for example the main subject, midground props and title lettering) so there are 3 to 6 layers in total."),
  },
  {
    id: "object_segmentation",
    label: "Object segmentation",
    description:
      "Cuts the object(s) you name in the prompt out onto a transparent PNG at their original position (one image per object when you name several). With a second image holding a red box, circle or arrow (an Annotation node's flattened image), it cuts out the marked object from the first image.",
    minImages: 1,
    maxImages: 2,
    promptRequired: true,
    sendsPrompt: true,
    tools: false,
    background: "fixed",
    fixedBackground: "transparent",
    format: "fixed",
    fixedFormat: "png",
    thinking: "setting",
    defaultThinking: "high",
    aspect: "omit",
    resolution: "setting",
    expected: "1 cutout per named object",
    timeoutMs: 5 * MINUTE,
    prompt: (user, { imageCount }) =>
      imageCount >= 2
        ? "Image 1 is the clean original photo. Image 2 has a red box, circle or arrow marking one specific object. " +
          `Extract ONLY the object indicated by the markup from Image 1 onto a transparent background, keeping its original canvas position, scale, lighting, and edge detail. Do not include the markup or any neighboring objects.${user.trim() ? ` Hint: ${stripEnd(user)}.` : ""}`
        : `Segment and extract only ${stripEnd(user)} onto a transparent background. Keep each object at its original canvas position, scale, lighting, and edge detail. Remove all other objects, shadows, and background. If several objects are named, return one separate full-canvas transparent cutout per object, in the order named.`,
  },
  {
    id: "instance_segmentation",
    label: "Instance segmentation",
    description:
      "Paints every instance of what you name (default: every distinct object) in its own flat colour on black: a pixel-aligned mask map. PNG output.",
    minImages: 1,
    maxImages: 1,
    promptRequired: false,
    sendsPrompt: true,
    tools: false,
    background: "none",
    format: "fixed",
    fixedFormat: "png",
    thinking: "setting",
    defaultThinking: "high",
    aspect: "omit",
    resolution: "setting",
    expected: "1 colour-coded mask map",
    timeoutMs: 5 * MINUTE,
    prompt: (user) =>
      `Segment each ${stripEnd(user) || "distinct object"} in a distinct solid color, the other pixels will be solid black. No gradients, no borders, just solid colors.`,
  },
  {
    id: "depth_map",
    label: "Depth map",
    description:
      "Metric depth as a rainbow gradient (black 0 m to white infinity). Optional prompt steers ambiguous cases, e.g. \"For transparent surfaces like glass, treat the glass as opaque and predict the depth of the glass surface itself.\" PNG output.",
    minImages: 1,
    maxImages: 1,
    promptRequired: false,
    sendsPrompt: true,
    tools: false,
    background: "none",
    format: "fixed",
    fixedFormat: "png",
    thinking: "setting",
    defaultThinking: "high",
    aspect: "omit",
    resolution: "setting",
    expected: "1 depth map",
    timeoutMs: 5 * MINUTE,
    prompt: (user) =>
      `${DEPTH_PROMPT} ${user.trim() ? stripEnd(user) + "." : "For transparent surfaces like glass, ignore them and predict the depth of the scene behind them."}`,
  },
  {
    id: "surface_normals",
    label: "Surface normals",
    description:
      "Camera-space 3D surface normals mapped to RGB (light blue = facing the camera). Optional prompt says what to predict, e.g. \"Predict only the surface normals of the crumpled paper sheet\". PNG output.",
    minImages: 1,
    maxImages: 1,
    promptRequired: false,
    sendsPrompt: true,
    tools: false,
    background: "none",
    format: "fixed",
    fixedFormat: "png",
    thinking: "setting",
    defaultThinking: "high",
    aspect: "omit",
    resolution: "setting",
    expected: "1 normal map",
    timeoutMs: 5 * MINUTE,
    prompt: (user) =>
      `${NORMALS_PROMPT} ${user.trim() ? stripEnd(user) + "." : "Predict the 3D surface normals of the visible surfaces in the image."}`,
  },
];

export const NB3_TASK_IDS = NB3_TASKS.map((task) => task.id) as Nb3TaskId[];

export function nb3Task(id: unknown): Nb3TaskDef | undefined {
  return NB3_TASKS.find((task) => task.id === id);
}

/** The task a node's parameters select (unset or unknown: generate). */
export function nb3TaskOf(parameters: Record<string, unknown> | undefined | null): Nb3TaskDef {
  return nb3Task(parameters?.task) ?? NB3_TASKS[0];
}

/** Whether a run can go without a connected prompt (upscale and the recipes with a default prompt). */
export function nb3PromptOptional(modelId: string | null | undefined, parameters: Record<string, unknown> | undefined | null): boolean {
  return isNanoBanana3(modelId) && !nb3TaskOf(parameters).promptRequired;
}

/** Resolution options the node offers for the task. */
export function nb3ResolutionOptions(task: Nb3TaskDef | Nb3TaskId): readonly string[] {
  const def = typeof task === "string" ? nb3Task(task) : task;
  return def?.resolution === "upscale" ? NB3_UPSCALE_RESOLUTIONS : NB3_RESOLUTIONS;
}

// --- Parameter schema and inputs -------------------------------------------------

const tasksWhere = (has: (task: Nb3TaskDef) => boolean): Nb3TaskId[] => NB3_TASKS.filter(has).map((task) => task.id);

/** The settings stored in the node's `parameters` (framing and search stay node fields). */
export const NB3_PARAMETERS: ModelParameter[] = [
  {
    name: "task",
    type: "string",
    description: NB3_TASKS.map((task) => `${task.id}: ${task.label}`).join("; "),
    enum: [...NB3_TASK_IDS],
    default: "generate",
  },
  {
    name: "background",
    type: "string",
    description: "auto lets the model choose; transparent returns an RGBA PNG; opaque forces a solid background even when editing a transparent image.",
    enum: [...NB3_BACKGROUNDS],
    default: "auto",
    visibleWhen: { param: "task", in: tasksWhere((task) => task.background === "setting") },
  },
  {
    name: "outputFormat",
    type: "string",
    description: "auto picks PNG for transparent results and JPEG otherwise. Transparent backgrounds need PNG.",
    enum: [...NB3_OUTPUT_FORMATS],
    default: "auto",
    visibleWhen: { param: "task", in: tasksWhere((task) => task.format === "setting") },
  },
  {
    name: "thinkingLevel",
    type: "string",
    description: "How much the model reasons first: minimal is fastest, high helps dense layouts, multi-object work and layer splits. Recipes default to high.",
    enum: [...NB3_THINKING_LEVELS],
    default: "medium",
    visibleWhen: { param: "task", in: tasksWhere((task) => task.thinking === "setting") },
  },
];

/** The model's inputs: the image input takes up to 14 reference images (in order); the mask is optional. */
export const NB3_INPUTS: ModelInput[] = [
  { name: "prompt", type: "text", required: false, label: "Prompt", description: "Describe the image or edit (optional for Upscale)" },
  {
    name: "image",
    type: "image",
    required: false,
    label: "Image",
    isArray: true,
    description: "Reference or source images, sent in connection order (up to 14). Mask editing takes exactly one.",
  },
  {
    name: "mask",
    type: "image",
    required: false,
    label: "Mask",
    description: "Hard-edit mask: white = editable, black = kept. A lossless PNG with exactly the base image's pixel size (an Annotation node's Mask output).",
  },
];

/** The same inputs as the node stores them (inputSchema), so a saved node needs no rewrite. */
export const NB3_INPUT_SCHEMA = NB3_INPUTS.map(({ name, type, required, label, description }) => ({
  name,
  type,
  required,
  label,
  ...(description ? { description } : {}),
}));

/**
 * The Gemini image schema for Nano Banana 3: the shared framing and search
 * parameters (hidden where a task does not use them) plus the task settings.
 */
export function nanoBanana3Parameters(base: readonly ModelParameter[]): ModelParameter[] {
  const decorated = base.map((parameter): ModelParameter => {
    if (parameter.name === "aspectRatio") {
      return { ...parameter, visibleWhen: { param: "task", in: tasksWhere((task) => task.aspect === "setting") } };
    }
    if (parameter.name === "useGoogleSearch" || parameter.name === "useImageSearch") {
      return { ...parameter, visibleWhen: { param: "task", in: tasksWhere((task) => task.tools) } };
    }
    if (parameter.name === "resolution") {
      return { ...parameter, description: "Output resolution; Upscale takes 2K, 4K or 8K" };
    }
    return parameter;
  });
  const [task, ...rest] = NB3_PARAMETERS;
  return [task, ...decorated, ...rest];
}

// --- Validation ----------------------------------------------------------------

export interface Nb3Resolved {
  task: Nb3TaskDef;
  /** Sent as generation_config.thinking_level (undefined: not sent). */
  thinkingLevel?: Nb3Thinking;
  /** Sent as response_format.background (undefined: not sent, i.e. auto). */
  background?: Nb3Background;
  /** Sent as response_format.mime_type (undefined: the API chooses). */
  mimeType?: "image/png" | "image/jpeg";
  /** Sent as response_format.image_size. */
  imageSize?: string;
  /** "match" is resolved from the input's size by the builder. */
  aspectRatio?: string | "match";
  googleSearch: boolean;
  imageSearch: boolean;
  /** Settings the task has no use for that were dropped. */
  ignored: string[];
}

type Result<T> = ({ ok: true } & T) | { ok: false; error: string };

function choice<T extends string>(value: unknown, allowed: readonly T[], fallback: T, label: string): { ok: true; value: T } | { ok: false; error: string } {
  if (value === undefined || value === null || value === "") return { ok: true, value: fallback };
  const text = String(value).trim().toLowerCase();
  const match = allowed.find((entry) => entry === text);
  return match ? { ok: true, value: match } : { ok: false, error: `Invalid ${label} "${String(value)}": choose ${allowed.join(", ")}.` };
}

/**
 * Validates the node's settings: `parameters` (task, background, outputFormat,
 * thinkingLevel) with the node's framing fields (aspectRatio, resolution,
 * useGoogleSearch, useImageSearch) laid over them. Friendly errors name the fix.
 */
export function resolveNb3Settings(raw: Record<string, unknown> = {}): Result<{ settings: Nb3Resolved }> {
  const taskValue = raw.task === undefined || raw.task === null || raw.task === "" ? "generate" : raw.task;
  const task = nb3Task(typeof taskValue === "string" ? taskValue.trim() : taskValue);
  if (!task) return { ok: false, error: `Unknown Nano Banana 3 task "${String(taskValue)}": choose ${NB3_TASK_IDS.join(", ")}.` };

  const ignored: string[] = [];

  // Background and output format: the user's choice, a fixed value, or not sent.
  const wantedBackground = choice(raw.background, NB3_BACKGROUNDS, "auto", "background");
  if (!wantedBackground.ok) return wantedBackground;
  const wantedFormat = choice(raw.outputFormat ?? raw.output_format, NB3_OUTPUT_FORMATS, "auto", "output format");
  if (!wantedFormat.ok) return wantedFormat;
  const wantedThinking = choice(raw.thinkingLevel ?? raw.thinking_level, NB3_THINKING_LEVELS, task.defaultThinking, "thinking level");
  if (!wantedThinking.ok) return wantedThinking;

  let background: Nb3Background | undefined;
  if (task.background === "setting") background = wantedBackground.value;
  else if (task.background === "fixed") background = task.fixedBackground;
  else if (raw.background !== undefined && wantedBackground.value !== "auto") ignored.push("background");
  if (background === "auto") background = undefined; // auto is the API's default: send nothing

  let format: Nb3OutputFormat | undefined;
  if (task.format === "setting") format = wantedFormat.value;
  else if (task.format === "fixed") format = task.fixedFormat;
  else if (raw.outputFormat !== undefined && wantedFormat.value !== "auto") ignored.push("outputFormat");

  if (task.background === "setting" && background === "transparent" && format === "jpeg") {
    return {
      ok: false,
      error: "A transparent background needs PNG: Google rejects transparent JPEG. Set Output format to Auto or PNG, or the background to Auto or Opaque.",
    };
  }

  const mimeType = format === "png" ? "image/png" : format === "jpeg" ? "image/jpeg" : undefined;

  // Thinking has no effect on upscale; the docs say so.
  const thinkingLevel = task.thinking === "none" ? undefined : wantedThinking.value;
  if (task.thinking === "none" && raw.thinkingLevel !== undefined) ignored.push("thinkingLevel");

  // Framing.
  let aspectRatio: string | undefined;
  if (task.aspect === "setting") {
    const aspect = raw.aspectRatio;
    if (aspect !== undefined && aspect !== null && aspect !== "") {
      if (!(EXTENDED_ASPECT_RATIOS as readonly string[]).includes(String(aspect))) {
        return { ok: false, error: `Invalid aspect ratio "${String(aspect)}": choose ${EXTENDED_ASPECT_RATIOS.join(", ")}.` };
      }
      aspectRatio = String(aspect);
    }
  } else if (task.aspect === "match") {
    aspectRatio = "match";
  }

  const allowedSizes = nb3ResolutionOptions(task);
  let imageSize: string | undefined;
  const resolution = raw.resolution === undefined || raw.resolution === null || raw.resolution === "" ? undefined : String(raw.resolution).toUpperCase();
  if (task.resolution === "upscale") {
    // 1K (or nothing) is no upscale target: the documented default is 2K.
    imageSize = resolution && allowedSizes.includes(resolution) ? resolution : "2K";
  } else if (resolution) {
    imageSize = allowedSizes.includes(resolution) ? resolution : "1K";
  }

  const googleSearch = Boolean(raw.useGoogleSearch);
  const imageSearch = Boolean(raw.useImageSearch);
  if (!task.tools && (googleSearch || imageSearch)) ignored.push("search");

  return {
    ok: true,
    settings: {
      task,
      thinkingLevel,
      background,
      mimeType,
      imageSize,
      aspectRatio,
      googleSearch: task.tools && googleSearch,
      imageSearch: task.tools && imageSearch,
      ignored,
    },
  };
}

// --- Request builder -----------------------------------------------------------

export interface Nb3Image {
  mimeType: string;
  /** Base64 payload without the data: prefix. */
  data: string;
  width?: number;
  height?: number;
}

export interface Nb3BuildInput {
  /** The user's prompt (the node's text input). */
  prompt: string;
  /** `parameters` of the node merged with its framing and search fields. */
  settings: Record<string, unknown>;
  /** Reference images in connection order, the mask excluded. */
  images: Nb3Image[];
  mask?: Nb3Image;
}

export interface Nb3Request {
  body: Record<string, unknown>;
  settings: Nb3Resolved;
  timeoutMs: number;
  /** The run's prompt as sent (after the recipe wrapped it), for logs and metadata. */
  sentPrompt?: string;
  maskEditing: boolean;
}

/** The supported aspect ratio nearest to width:height (on a log scale). */
export function nearestAspectRatio(width: number, height: number): string {
  const target = Math.log(width / height);
  let best: string = EXTENDED_ASPECT_RATIOS[0];
  let distance = Infinity;
  for (const candidate of EXTENDED_ASPECT_RATIOS) {
    const [w, h] = candidate.split(":").map(Number);
    const d = Math.abs(Math.log(w / h) - target);
    if (d < distance) {
      best = candidate;
      distance = d;
    }
  }
  return best;
}

const plural = (count: number, noun: string) => `${count} ${noun}${count === 1 ? "" : "s"}`;

function validateUpscaleSizes(images: Nb3Image[], size: string | undefined): string | null {
  for (const [index, image] of images.entries()) {
    const { width, height } = image;
    if (!width || !height) continue;
    const name = `Image ${index + 1} (${width}x${height})`;
    if (Math.min(width, height) < 16 || Math.max(width, height) > 16_384) {
      return `${name}: upscaling takes sides from 16 px to 16,384 px.`;
    }
    if (width * height > 8192 * 8192) return `${name}: upscaling takes at most 8192x8192 pixels (about 67 MP) per image.`;
    if (Math.max(width / height, height / width) > 8) return `${name}: upscaling takes aspect ratios between 1:8 and 8:1.`;
    if (size === "8K") {
      const patches = Math.ceil(width / 32) * Math.ceil(height / 32);
      if (!(patches > 2048 || Math.max(width, height) >= 4096)) {
        return `${name} is too small for 8K: 8K upscaling needs an input of at least 2K (more than 2,048 patches of 32x32 px, or a long side of 4,096 px). Upscale to 2K first, then upscale that to 8K.`;
      }
    }
  }
  return null;
}

/**
 * Builds the Interactions request for a run. Everything the API would reject
 * on its own terms is rejected here with a sentence the user can act on.
 */
export function buildNb3Request(input: Nb3BuildInput): Result<{ request: Nb3Request }> {
  const resolved = resolveNb3Settings(input.settings);
  if (!resolved.ok) return resolved;
  const { settings } = resolved;
  const { task } = settings;
  const userPrompt = (input.prompt ?? "").trim();
  const { images, mask } = input;

  if (mask) {
    if (task.id !== "generate") {
      return { ok: false, error: `A mask only works with the "${NB3_TASKS[0].label}" task, not "${task.label}". Disconnect the mask or switch the task.` };
    }
    if (images.length !== 1) {
      return {
        ok: false,
        error: `Mask editing needs exactly one base image on the Image socket (found ${images.length}). Connect one image next to the mask.`,
      };
    }
    if (mask.mimeType !== "image/png") {
      return { ok: false, error: `The mask must be a lossless PNG (this one is ${mask.mimeType}); Google rejects JPEG masks. Use an Annotation node's Mask output or export the mask as PNG.` };
    }
    const base = images[0];
    if (base.width && base.height && mask.width && mask.height && (base.width !== mask.width || base.height !== mask.height)) {
      return {
        ok: false,
        error: `The mask is ${mask.width}x${mask.height} px but the image is ${base.width}x${base.height} px. They must match exactly (an Annotation node's Mask output has the image's size).`,
      };
    }
  }

  if (images.length < task.minImages) {
    return { ok: false, error: `${task.label} needs ${plural(task.minImages, "image")} connected to the Image socket.` };
  }
  if (images.length > task.maxImages) {
    return {
      ok: false,
      error: `${task.label} takes at most ${plural(task.maxImages, "image")} (${images.length} connected).${task.id === "layer_decomposition" ? " Connect one image." : ""}`,
    };
  }
  // A second image carrying a mark names the object by itself; the prompt is then only a hint.
  const markupSelects = task.id === "object_segmentation" && images.length >= 2;
  if (task.promptRequired && !userPrompt && !markupSelects) {
    return { ok: false, error: `${task.label} needs a prompt: ${task.id === "object_segmentation" ? "name the object(s) to extract." : "describe the image or edit."}` };
  }

  if (task.id === "upscale") {
    const problem = validateUpscaleSizes(images, settings.imageSize);
    if (problem) return { ok: false, error: problem };
  }

  // Input parts: images first (each as the docs show), then the text.
  const parts: Record<string, unknown>[] = images.map((image) => ({
    type: "image",
    mime_type: image.mimeType,
    data: image.data,
    ...(mask ? { annotations: [{ type: "image_metadata", reference_type: "base_image" }] } : {}),
  }));
  if (mask) {
    parts.push({ type: "image", mime_type: mask.mimeType, data: mask.data, annotations: [{ type: "image_metadata", reference_type: "mask" }] });
  }

  let sentPrompt: string | undefined;
  if (task.sendsPrompt) {
    sentPrompt = task.prompt ? task.prompt(userPrompt, { imageCount: images.length }) : userPrompt;
    parts.push({ type: "text", text: sentPrompt });
  }

  // Framing: matched to the input where the docs ask for it, omitted where the model keeps the input's.
  let aspectRatio = settings.aspectRatio;
  if (aspectRatio === "match") {
    const first = images[0];
    aspectRatio = first?.width && first.height ? nearestAspectRatio(first.width, first.height) : undefined;
  }
  const maskEditing = Boolean(mask);
  if (maskEditing) aspectRatio = undefined;

  const responseFormat: Record<string, unknown> = {
    type: "image",
    ...(aspectRatio ? { aspect_ratio: aspectRatio } : {}),
    ...(settings.imageSize ? { image_size: settings.imageSize } : {}),
    ...(settings.background ? { background: settings.background } : {}),
    ...(settings.mimeType ? { mime_type: settings.mimeType } : {}),
  };

  const generationConfig: Record<string, unknown> = {
    ...(settings.thinkingLevel ? { thinking_level: settings.thinkingLevel } : {}),
    ...(task.apiTask ? { image_config: { task: task.apiTask } } : {}),
  };

  const tools = nb3Tools(settings);

  const body: Record<string, unknown> = {
    model: NB3_MODEL_ID,
    input: parts,
    store: false,
    ...(task.id === "upscale" ? {} : { response_modalities: ["text", "image"] }),
    ...(Object.keys(generationConfig).length > 0 ? { generation_config: generationConfig } : {}),
    response_format: responseFormat,
    ...(tools ? { tools } : {}),
  };

  return { ok: true, request: { body, settings: { ...settings, aspectRatio }, timeoutMs: task.timeoutMs, sentPrompt, maskEditing } };
}

/** Grounding tools: web search alone, or with image search (search_types), per the docs. */
function nb3Tools(settings: Nb3Resolved): Record<string, unknown>[] | undefined {
  if (settings.googleSearch && settings.imageSearch) return [{ type: "google_search", search_types: ["web_search", "image_search"] }];
  if (settings.imageSearch) return [{ type: "google_search", search_types: ["image_search"] }];
  if (settings.googleSearch) return [{ type: "google_search" }];
  return undefined;
}

// --- Response ----------------------------------------------------------------------

export interface Nb3ParsedImage {
  mimeType: string;
  data: string;
}

export interface Nb3Parsed {
  images: Nb3ParsedImage[];
  texts: string[];
  status?: string;
  error?: string;
}

interface InteractionPart {
  type?: string;
  data?: string;
  mime_type?: string;
  text?: string;
}

/** Every image of every model_output step, in order; the text parts alongside. */
export function parseNb3Response(json: unknown): Nb3Parsed {
  const result = (json && typeof json === "object" ? json : {}) as {
    status?: string;
    error?: { message?: string };
    steps?: Array<{ type?: string; content?: InteractionPart[] }>;
  };
  const images: Nb3ParsedImage[] = [];
  const texts: string[] = [];
  for (const step of Array.isArray(result.steps) ? result.steps : []) {
    if (step?.type !== "model_output") continue;
    for (const part of Array.isArray(step.content) ? step.content : []) {
      if (part?.type === "image" && typeof part.data === "string" && part.data.length > 0) {
        images.push({ mimeType: part.mime_type || "image/png", data: part.data });
      } else if (part?.type === "text" && typeof part.text === "string" && part.text.trim()) {
        texts.push(part.text.trim());
      }
    }
  }
  return { images, texts, status: result.status, error: result.error?.message };
}

const isSvg = (mimeType: string) => /svg/i.test(mimeType);

/**
 * The run's outputs as data URLs. A layered-SVG run lists the PNG preview
 * first (what the node shows and downstream nodes can use) and the SVG after
 * it; every other run keeps the API's order (layers: background first;
 * upscale: input order).
 */
export function nb3Outputs(parsed: Nb3Parsed, task: Nb3TaskDef): Array<{ type: "image"; data: string }> {
  const ordered = task.id === "svg_layering"
    ? [...parsed.images.filter((image) => !isSvg(image.mimeType)), ...parsed.images.filter((image) => isSvg(image.mimeType))]
    : parsed.images;
  return ordered.map((image) => ({ type: "image" as const, data: `data:${image.mimeType};base64,${image.data}` }));
}

/** Why a run produced no image, in words for the user. */
export function nb3NoImageMessage(parsed: Nb3Parsed): string {
  if (parsed.status && parsed.status !== "completed") {
    return `Nano Banana 3 did not finish (${parsed.status}).${parsed.error ? ` ${parsed.error}` : ""}`;
  }
  if (parsed.texts.length > 0) {
    const text = parsed.texts.join(" ").replace(/\s+/g, " ");
    return `Nano Banana 3 returned no image: ${text.length > 400 ? `${text.slice(0, 400)}…` : text}`;
  }
  return "Nano Banana 3 returned no image. The request may have been blocked by a safety filter; try rewording the prompt.";
}

/** The metadata the run reports: what was asked, in the app's own terms. */
export function nb3Generation(
  request: Nb3Request,
  parsed: Nb3Parsed,
  cost: number,
): ImageGenerationMetadata {
  const { settings } = request;
  const first = parsed.images.find((image) => !isSvg(image.mimeType)) ?? parsed.images[0];
  const format = first ? (isSvg(first.mimeType) ? "svg" : /jpe?g/i.test(first.mimeType) ? "jpeg" : /webp/i.test(first.mimeType) ? "webp" : "png") : undefined;
  return {
    modelId: NB3_MODEL_ID,
    parameters: {
      task: settings.task.id,
      ...(settings.thinkingLevel ? { thinkingLevel: settings.thinkingLevel } : {}),
      ...(settings.background ? { background: settings.background } : {}),
      ...(settings.mimeType ? { mimeType: settings.mimeType } : {}),
      ...(settings.imageSize ? { imageSize: settings.imageSize } : {}),
      ...(typeof settings.aspectRatio === "string" ? { aspectRatio: settings.aspectRatio } : {}),
      ...(settings.googleSearch ? { googleSearch: true } : {}),
      ...(settings.imageSearch ? { imageSearch: true } : {}),
      ...(request.maskEditing ? { maskEditing: true } : {}),
      images: parsed.images.length,
    },
    ...(format ? { outputFormat: format } : {}),
    ...(settings.background ? { background: settings.background } : {}),
    cost: { amount: cost, currency: "USD", estimated: true },
  };
}
