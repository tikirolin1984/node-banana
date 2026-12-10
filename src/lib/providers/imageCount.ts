/**
 * "Images per run": how one run of a Generate Image node can return several
 * images, decided in one place for the node, the executor and the agent.
 *
 *  - native: the provider makes N images in ONE request through a count
 *    setting (OpenAI `n`, Replicate `number_of_images`, fal `num_images`...).
 *  - fanout: the model has no count setting, so the app sends N independent
 *    requests side by side and merges the images (Gemini, Nano Banana 3 generate).
 *  - single: one image per run; the control is hidden (SVG output, Nano Banana 3
 *    tasks that already return a set, providers that are polled and have no count).
 *
 * To support a new provider: give it a branch in `imageCountCapability`. A
 * provider whose models list their settings needs nothing here when the count
 * setting is named in COUNT_PARAMETER_NAMES (the schema decides, not the model id).
 */

import type { ModelParameter } from "./types";
import { isNanoBanana3, nb3TaskOf } from "./nanoBanana3";
import { isOpenAIGptImage } from "./openaiImages";

/** The most images one run of the node asks for. */
export const MAX_IMAGES_PER_RUN = 10;

/** Requests in flight at once when a run is sent as several. */
export const FANOUT_CONCURRENCY = 3;

/**
 * Setting names that mean "how many images". `n` counts only for an integer
 * setting whose text talks about images, since `n` alone is ambiguous.
 */
const COUNT_PARAMETER_NAMES = ["number_of_images", "num_images", "numimages", "num_outputs", "n_images", "image_count", "images_count", "number_of_outputs"];

/** A model's own "how many images" setting, found in its parameter schema. */
export interface ImageCountParam {
  name: string;
  min: number;
  max: number;
}

export type ImageCountCapability =
  | { mode: "native"; paramName: string; min: number; max: number; /** False when the provider's request is polled: one request only. */ splittable: boolean }
  | { mode: "fanout"; max: number }
  | { mode: "single"; reason?: string };

export interface ImageCountSubject {
  provider: string;
  modelId: string;
  /** The node's model settings (the Nano Banana 3 task, the OpenAI output format). */
  parameters?: Record<string, unknown>;
  /** The count setting the model's schema declares, when the schema is known. */
  countParam?: ImageCountParam | null;
}

type SchemaParameter = Pick<ModelParameter, "name" | "type" | "minimum" | "maximum" | "description" | "enum">;

/** The model's count setting from its parameter list, or null. Pure; the schema decides. */
export function detectImageCountParam(parameters: ReadonlyArray<SchemaParameter> | null | undefined): ImageCountParam | null {
  for (const parameter of parameters ?? []) {
    if (parameter.type !== "integer" && parameter.type !== "number") continue;
    const name = parameter.name.toLowerCase().replace(/[-\s]/g, "_");
    const named = COUNT_PARAMETER_NAMES.includes(name);
    const bareN = name === "n" && /image|output|generat/i.test(parameter.description ?? "");
    if (!named && !bareN) continue;
    // An enum of counts (1, 2, 4) cannot take every number between: leave those to the settings list.
    if (parameter.enum && parameter.enum.length > 0) continue;
    const min = Math.max(1, Math.ceil(typeof parameter.minimum === "number" ? parameter.minimum : 1));
    const max = Math.min(MAX_IMAGES_PER_RUN, Math.floor(typeof parameter.maximum === "number" ? parameter.maximum : MAX_IMAGES_PER_RUN));
    if (max < min || max < 2) continue;
    return { name: parameter.name, min, max };
  }
  return null;
}

/** Providers whose request is polled from the app: only one such request can wait on a node. */
const POLLED_PROVIDERS = ["kie", "comfy"];

/** What one run of the node can do for a model: the single source of truth for the control and the executor. */
export function imageCountCapability(subject: ImageCountSubject): ImageCountCapability {
  const { provider, modelId, parameters, countParam } = subject;

  if (provider === "gemini") {
    if (isNanoBanana3(modelId)) {
      const task = nb3TaskOf(parameters);
      // Every other task already returns a set (layers, one per input) or is a single deterministic map.
      if (task.id !== "generate") return { mode: "single", reason: `The ${task.label} task makes its own set of results.` };
    }
    return { mode: "fanout", max: MAX_IMAGES_PER_RUN };
  }

  if (provider === "openai") {
    if (!isOpenAIGptImage(modelId)) return { mode: "single", reason: "This OpenAI model makes one image per request." };
    if (parameters?.output_format === "svg") return { mode: "single", reason: "SVG output makes one image per request (OpenAI requires n=1)." };
    return { mode: "native", paramName: "n", min: 1, max: MAX_IMAGES_PER_RUN, splittable: true };
  }

  const polled = POLLED_PROVIDERS.includes(provider);
  if (countParam) return { mode: "native", paramName: countParam.name, min: countParam.min, max: countParam.max, splittable: !polled };
  if (polled) return { mode: "single", reason: "This model has no image-count setting and its requests cannot be sent side by side." };
  if (provider === "replicate" || provider === "fal" || provider === "wavespeed") return { mode: "fanout", max: MAX_IMAGES_PER_RUN };
  return { mode: "single", reason: "This provider is not set up for several images per run." };
}

/** The most images a capability allows in one run. */
export function capabilityMax(capability: ImageCountCapability): number {
  if (capability.mode === "single") return 1;
  return capability.mode === "native" && !capability.splittable ? capability.max : MAX_IMAGES_PER_RUN;
}

/** A stored value as a whole number from 1 to the run limit (anything else reads as 1). */
export function normalizeImagesPerRun(value: unknown): number {
  const count = typeof value === "number" ? value : typeof value === "string" && value.trim() ? Number(value) : 1;
  if (!Number.isFinite(count)) return 1;
  return Math.min(MAX_IMAGES_PER_RUN, Math.max(1, Math.round(count)));
}

/** The images per run a node will really ask for: its setting, held to what the model allows. */
export function effectiveImagesPerRun(value: unknown, capability: ImageCountCapability): number {
  return Math.min(normalizeImagesPerRun(value), capabilityMax(capability));
}

/**
 * The requests of one run, each with the number of images it asks for: one
 * request carrying the count (native), several of one image (fanout), or one.
 * A native model that takes at most 4 and is asked for 6 gets 4 + 2; a polled
 * provider only ever gets one request, so it is held to its maximum.
 */
export function planImageRequests(capability: ImageCountCapability, requested: unknown): number[] {
  const wanted = normalizeImagesPerRun(requested);
  if (capability.mode === "single") return [1];
  if (capability.mode === "fanout") return Array.from({ length: wanted }, () => 1);
  if (wanted <= capability.max) return [Math.max(wanted, capability.min)];
  if (!capability.splittable) return [capability.max];
  const counts: number[] = [];
  for (let left = wanted; left > 0; left -= capability.max) counts.push(Math.min(capability.max, left));
  return counts;
}

/** A friendly reason a value cannot be used for the model, or null. For the agent and the API. */
export function validateImagesPerRun(value: unknown, capability: ImageCountCapability): string | null {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > MAX_IMAGES_PER_RUN) {
    return `imagesPerRun must be a whole number from 1 to ${MAX_IMAGES_PER_RUN}.`;
  }
  if (value === 1) return null;
  if (capability.mode === "single") return `This model cannot make ${value} images in one run. ${capability.reason ?? ""}`.trim();
  const max = capabilityMax(capability);
  if (value > max) return `This model makes at most ${max} images per request here; set imagesPerRun to ${max} or less.`;
  return null;
}

/** The count setting a request should carry for one native request: the node's value, never a stale schema value. */
export function withImageCount(parameters: Record<string, unknown> | undefined, capability: ImageCountCapability, count: number): Record<string, unknown> | undefined {
  if (capability.mode !== "native") return parameters;
  return { ...(parameters ?? {}), [capability.paramName]: count };
}

/** One-line explanation of the control, for its tooltip. */
export function imageCountHint(capability: ImageCountCapability): string {
  if (capability.mode === "native") return `This model makes all the images in one request. Cost is about N times one image.`;
  if (capability.mode === "fanout") return `This model makes one image per request, so a run is sent as N requests at once (up to ${FANOUT_CONCURRENCY} in flight). Cost is N times one image.`;
  return capability.reason ?? "";
}
