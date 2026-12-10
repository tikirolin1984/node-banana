import type { ModelInputDef, ProviderType } from "@/types";
import type { SocketSpec } from "./Socket";

/**
 * Sockets of the Generate Image (nanoBanana) node that depend on the model and
 * on the run's results. Pure, so the node, the agent's graph tools and the
 * tests all read the same rules.
 *
 * INPUTS. A model whose input schema declares several image inputs (a mask, a
 * markup, a garment) gets one named socket per image input: the first is
 * `image`, the others `image-1`, `image-2`… in schema order, each labelled
 * from the schema and carrying the schema name. `getConnectedInputsPure`
 * resolves `image-N` to the Nth image input of the schema and files its value
 * under `dynamicInputs[schemaName]`. Models with one image input (or none)
 * keep the static `image` + `text` sockets. Comfy Router models have always
 * been named, even with a single image input, and stay so.
 *
 * OUTPUTS. `image` is the node's output image. A run that returned N > 1
 * images also exposes `image-1` … `image-(N-1)`, labelled "Image 2"…, which
 * carry `outputImages[K]`.
 */

/** A run keeps at most this many images; image-1…image-15 are the extra output sockets. */
export const MAX_GENERATED_IMAGES = 16;

export function imageInputsOf(schema: ReadonlyArray<ModelInputDef> | undefined): ModelInputDef[] {
  return (schema ?? []).filter((input) => input.type === "image");
}

/** The model's image inputs when they get named sockets, else null (static sockets). */
export function namedImageInputs(
  schema: ReadonlyArray<ModelInputDef> | undefined,
  provider: ProviderType | undefined,
): ModelInputDef[] | null {
  const images = imageInputsOf(schema);
  if (images.length === 0) return null;
  if (images.length === 1 && provider !== "comfy") return null;
  return images;
}

/** The socket id of the Nth image input (the first is the fixed `image`). */
export function imageInputSocketId(index: number): string {
  return index === 0 ? "image" : `image-${index}`;
}

/** `image-K` (K >= 1) → K; anything else → null. */
export function extraImageOutputIndex(handleId: string | null | undefined): number | null {
  const match = handleId?.match(/^image-(\d+)$/);
  if (!match) return null;
  const index = Number(match[1]);
  return Number.isInteger(index) && index >= 1 ? index : null;
}

/**
 * How many extra output sockets (`image-1`…) the node shows: one per extra
 * image of the last run, plus any a saved edge still leaves from, so a
 * connection to an image the latest run did not return stays visible (and
 * empty) instead of vanishing.
 */
export function extraOutputCount(
  producedImages: number,
  connectedSourceHandles: ReadonlyArray<string | null | undefined> = [],
): number {
  const fromRun = Math.max(0, Math.min(producedImages, MAX_GENERATED_IMAGES) - 1);
  let highest = 0;
  for (const handle of connectedSourceHandles) {
    const index = extraImageOutputIndex(handle);
    if (index !== null) highest = Math.max(highest, index);
  }
  return Math.min(Math.max(fromRun, highest), MAX_GENERATED_IMAGES - 1);
}

export function generateImageInputSockets(
  schema: ReadonlyArray<ModelInputDef> | undefined,
  provider: ProviderType | undefined,
  prompt: SocketSpec,
  fallback: SocketSpec[],
): SocketSpec[] {
  const images = namedImageInputs(schema, provider);
  if (!images) return fallback;
  return [
    ...images.map(
      (input, index): SocketSpec => ({
        id: imageInputSocketId(index),
        type: "image",
        label: input.label,
        schemaName: input.name,
        title: input.description || input.label,
      }),
    ),
    prompt,
  ];
}

/** `image`, then `image-1`… for the extra images; those the last run did not return are dimmed. */
export function generateImageOutputSockets(
  producedImages: number,
  connectedSourceHandles: ReadonlyArray<string | null | undefined> = [],
): SocketSpec[] {
  const sockets: SocketSpec[] = [{ id: "image", type: "image", label: "Image" }];
  const extra = extraOutputCount(producedImages, connectedSourceHandles);
  const produced = Math.min(producedImages, MAX_GENERATED_IMAGES);
  for (let k = 1; k <= extra; k++) {
    sockets.push({
      id: `image-${k}`,
      type: "image",
      label: `Image ${k + 1}`,
      ...(k >= produced ? { placeholder: true, title: "The last run returned no image here" } : {}),
    });
  }
  return sockets;
}
