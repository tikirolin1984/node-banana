/**
 * Several requests for one run of a Generate Image node ("Images per run").
 *
 * The requests go out side by side (a few at a time), and what comes back is
 * merged into one answer in request order, so the run looks to the rest of
 * the app like a single provider answer that carries several images.
 * Pure of the store and the network: the executor supplies the sender.
 */

import type { GenerateResponse, ImageGenerationMetadata } from "@/types";
import { FANOUT_CONCURRENCY } from "@/lib/providers/imageCount";

export type RequestOutcome =
  | { ok: true; count: number; result: GenerateResponse }
  | { ok: false; count: number; error: string };

function abortError(): DOMException {
  return new DOMException("The run was stopped.", "AbortError");
}

/**
 * Runs `send` for every entry of `counts` with at most `limit` in flight and
 * returns the outcomes in the order of `counts`, whichever finished first.
 * No new request starts once the signal aborts, and the run then ends with an
 * AbortError (the user's Stop), whatever the requests in flight answered.
 */
export async function runRequests(
  counts: readonly number[],
  send: (count: number, index: number) => Promise<GenerateResponse>,
  options: { signal?: AbortSignal; limit?: number } = {},
): Promise<RequestOutcome[]> {
  const { signal, limit = FANOUT_CONCURRENCY } = options;
  const outcomes: Array<RequestOutcome | undefined> = new Array(counts.length).fill(undefined);
  let next = 0;

  const worker = async () => {
    while (next < counts.length) {
      if (signal?.aborted) return;
      const index = next++;
      const count = counts[index];
      try {
        const result = await send(count, index);
        outcomes[index] = result.success ? { ok: true, count, result } : { ok: false, count, error: result.error || "Generation failed" };
      } catch (error) {
        if (signal?.aborted) return;
        outcomes[index] = { ok: false, count, error: error instanceof Error ? error.message : "Generation failed" };
      }
    }
  };

  await Promise.all(Array.from({ length: Math.max(1, Math.min(limit, counts.length)) }, worker));
  if (signal?.aborted) throw abortError();
  return outcomes.map((outcome, index) => outcome ?? { ok: false, count: counts[index], error: "Generation failed" });
}

/** The images an answer carries, in order. */
export function imagesOf(result: GenerateResponse): string[] {
  const list = Array.isArray(result.images) && result.images.length > 0 ? result.images : result.image ? [result.image] : [];
  return list.filter((entry): entry is string => typeof entry === "string" && entry.length > 0);
}

/** The runs' metadata as one: the first's, with cost and token usage added up (a figure is dropped unless every run reported it). */
function mergeGeneration(all: ImageGenerationMetadata[]): ImageGenerationMetadata | undefined {
  if (all.length === 0) return undefined;
  const [first] = all;
  if (all.length === 1) return first;
  const cost = all.every((entry) => entry.cost && Number.isFinite(entry.cost.amount))
    ? { amount: all.reduce((sum, entry) => sum + entry.cost!.amount, 0), currency: first.cost!.currency, estimated: all.some((entry) => entry.cost!.estimated) }
    : undefined;
  const usage = all.every((entry) => entry.usage)
    ? {
        textInputTokens: all.reduce((sum, entry) => sum + entry.usage!.textInputTokens, 0),
        imageInputTokens: all.reduce((sum, entry) => sum + entry.usage!.imageInputTokens, 0),
        imageOutputTokens: all.reduce((sum, entry) => sum + entry.usage!.imageOutputTokens, 0),
      }
    : undefined;
  return { ...first, usage, cost };
}

export interface MergedRun {
  /** What the run returned as one answer (success false, with the error, when nothing came back). */
  result: GenerateResponse;
  /** Requests that returned images, in total images asked of them: what the provider is billed for. */
  succeededUnits: number;
  /** "k of N images succeeded: <first error>" for a run that lost some, else undefined. */
  note?: string;
}

/**
 * One answer from the outcomes of a run's requests: every image of the
 * requests that succeeded, in request order. A run that lost some requests
 * keeps what came back, with a note naming the first error; one that got
 * nothing is an error.
 */
export function mergeOutcomes(outcomes: readonly RequestOutcome[]): MergedRun {
  const requested = outcomes.reduce((sum, outcome) => sum + outcome.count, 0);
  const good = outcomes.filter((outcome): outcome is Extract<RequestOutcome, { ok: true }> => outcome.ok && imagesOf(outcome.result).length > 0);
  const firstError = outcomes.flatMap((outcome) => (outcome.ok ? [] : [outcome.error]))[0]
    ?? (good.length < outcomes.length ? "A request returned no image." : undefined);

  if (good.length === 0) {
    return {
      result: { success: false, error: `${requested === 1 ? "" : `All ${requested} images failed: `}${firstError ?? "Generation failed"}` },
      succeededUnits: 0,
    };
  }

  const images = good.flatMap((outcome) => imagesOf(outcome.result));
  const generation = mergeGeneration(good.flatMap((outcome) => (outcome.result.generation ? [outcome.result.generation] : [])));
  const result: GenerateResponse = {
    success: true,
    image: images[0],
    images,
    contentType: "image",
    ...(generation ? { generation } : {}),
  };
  const lost = good.length < outcomes.length;
  return {
    result,
    succeededUnits: good.reduce((sum, outcome) => sum + outcome.count, 0),
    ...(lost ? { note: `${images.length} of ${requested} images succeeded: ${firstError}` } : {}),
  };
}
