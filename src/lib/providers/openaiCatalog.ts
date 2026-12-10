/**
 * OpenAI's image model list: a curated table (names, descriptions, pricing
 * notes we vouch for) merged with what GET /v1/models says the key can use, so
 * a release OpenAI ships (gpt-image-2.7-sunburst, say) appears with the right
 * settings without a code change. Server only; the list lives in the shared
 * provider catalog (./catalog): stored on disk, served stale while refreshing,
 * and a failed fetch leaves the curated list in place with the error reported.
 */

import { getProviderCatalog, type CatalogFetcher } from "./catalog";
import { OPENAI_GPT_IMAGE_MODELS, describeGptImageModel } from "./openaiImages";
import type { ProviderModel } from "./types";

const OPENAI_MODELS_URL = "https://api.openai.com/v1/models";

/** A discovery that takes longer than this is abandoned (the curated list is shown meanwhile). */
export const OPENAI_DISCOVERY_TIMEOUT_MS = 8_000;

/**
 * Hand-written entries win over discovered ones. `pricing.amount` on the
 * older models is a flat per-run ESTIMATE (OpenAI prices by size and quality);
 * GPT Image 2.x entries carry none because their cost comes from usage tokens.
 */
export const OPENAI_CURATED_MODELS: ProviderModel[] = [
  ...OPENAI_GPT_IMAGE_MODELS,
  {
    id: "gpt-image-2",
    name: "GPT Image 2",
    description: "OpenAI's state-of-the-art image generation model (gpt-image-2). Best-in-class text rendering, photorealism, and precise editing. Supports text-to-image and image-to-image.",
    provider: "openai",
    capabilities: ["text-to-image", "image-to-image"],
    coverImage: undefined,
    pricing: { type: "per-run", amount: 0.05, currency: "USD" },
    pageUrl: "https://platform.openai.com/docs/guides/images",
  },
  {
    id: "gpt-image-1",
    name: "GPT Image 1",
    description: "OpenAI's gpt-image-1 model for high-quality image generation. Supports text-to-image and image-to-image with size, quality, and background controls.",
    provider: "openai",
    capabilities: ["text-to-image", "image-to-image"],
    coverImage: undefined,
    pricing: { type: "per-run", amount: 0.05, currency: "USD" },
    pageUrl: "https://platform.openai.com/docs/guides/images",
  },
];

/** Image model ids in OpenAI's list: the gpt-image family and ChatGPT's image aliases. */
export function isOpenAIImageModelId(id: string): boolean {
  return /^(?:gpt-image-|chatgpt-image-)/.test(id);
}

const DATED_SNAPSHOT = /^(.+)-(\d{4}-\d{2}-\d{2})$/;

const WORD_CASE: Record<string, string> = { gpt: "GPT", chatgpt: "ChatGPT" };

/** An entry for a discovered id the curated table lacks. GPT Image 2.x ids get the family's name and settings; others a generic one. */
export function deriveOpenAIModel(id: string): ProviderModel {
  const family = describeGptImageModel(id);
  if (family) return family;
  const dated = DATED_SNAPSHOT.exec(id);
  const words = (dated ? dated[1] : id).split("-").map(word => WORD_CASE[word] ?? word.charAt(0).toUpperCase() + word.slice(1));
  return {
    id,
    name: `${words.join(" ")}${dated ? ` (${dated[2]})` : ""}`,
    description: `OpenAI image model ${id}, found on your OpenAI account. Text-to-image and image-to-image with size, quality and background controls.`,
    provider: "openai",
    capabilities: ["text-to-image", "image-to-image"],
    pageUrl: `https://developers.openai.com/api/docs/models/${id}`,
  };
}

/** Image model ids from OpenAI's /v1/models body; dated snapshots are dropped when their undated alias is listed (here or curated). */
export function imageModelIdsFromList(body: unknown, known: Iterable<string> = []): string[] {
  const data = (body as { data?: unknown })?.data;
  if (!Array.isArray(data)) throw new Error("OpenAI returned an unexpected model list.");
  const ids = new Set<string>();
  for (const entry of data) {
    const id = (entry as { id?: unknown })?.id;
    if (typeof id === "string" && isOpenAIImageModelId(id)) ids.add(id);
  }
  const aliases = new Set([...ids, ...known]);
  return [...ids].filter(id => {
    const dated = DATED_SNAPSHOT.exec(id);
    return !(dated && aliases.has(dated[1]));
  });
}

/** Curated entries first, in their order; discovered ones the table lacks after them, newest id first. */
export function mergeOpenAIModels(curated: ProviderModel[], discovered: ProviderModel[]): ProviderModel[] {
  const known = new Set(curated.map(model => model.id));
  const extra = discovered
    .filter(model => !known.has(model.id))
    .sort((a, b) => b.id.localeCompare(a.id, "en", { numeric: true }));
  return [...curated, ...extra];
}

async function upstreamMessage(response: Response): Promise<string> {
  try {
    const data = JSON.parse(await response.text());
    if (typeof data?.error?.message === "string") return data.error.message;
  } catch {
    // Not JSON: the status says enough.
  }
  return "";
}

/** GET /v1/models, reduced to image models. Throws with OpenAI's own message when it refuses. */
export function openAIModelsFetcher(apiKey: string): CatalogFetcher {
  return async signal => {
    const response = await fetch(OPENAI_MODELS_URL, { headers: { Authorization: `Bearer ${apiKey}` }, signal });
    if (!response.ok) {
      const message = await upstreamMessage(response);
      const hint = response.status === 401 || response.status === 403 ? " The key may be invalid or lack permission to list models." : "";
      throw new Error(`OpenAI model list failed (HTTP ${response.status})${message ? `: ${message}` : ""}.${hint}`.replace(/\.\./g, "."));
    }
    const ids = imageModelIdsFromList(await response.json(), OPENAI_CURATED_MODELS.map(model => model.id));
    return ids.map(deriveOpenAIModel);
  };
}

export interface OpenAIModelList {
  models: ProviderModel[];
  cached: boolean;
  fetchedAt: number | null;
  stale: boolean;
  refreshing: boolean;
  /** Discovery failed (or its last refresh did); the models are the stored discovery merged with the curated table, or the curated table alone. */
  error?: string;
}

/**
 * The OpenAI image models for a key: curated + discovered. Never throws; a
 * failed discovery returns the curated list with `error` set.
 */
export async function getOpenAIModels(apiKey: string, { refresh = false, timeoutMs = OPENAI_DISCOVERY_TIMEOUT_MS }: { refresh?: boolean; timeoutMs?: number } = {}): Promise<OpenAIModelList> {
  try {
    const catalog = await getProviderCatalog("openai", openAIModelsFetcher(apiKey), { refresh, timeoutMs: Math.min(timeoutMs, OPENAI_DISCOVERY_TIMEOUT_MS) });
    return {
      models: mergeOpenAIModels(OPENAI_CURATED_MODELS, catalog.models),
      cached: catalog.cached,
      fetchedAt: catalog.fetchedAt,
      stale: catalog.stale,
      refreshing: catalog.refreshing,
      ...(catalog.error ? { error: catalog.error } : {}),
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.warn(`[Models] openai discovery: ${message}`);
    return { models: [...OPENAI_CURATED_MODELS], cached: true, fetchedAt: null, stale: false, refreshing: false, error: message };
  }
}
