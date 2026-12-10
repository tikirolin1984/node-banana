/**
 * Replicate Provider for Generate API Route
 *
 * Handles image/video generation using Replicate's prediction API.
 */

import { GenerationInput, GenerationOutput } from "@/lib/providers/types";
import { fetchWithRetry } from "@/lib/providers/retry";
import { validateMediaUrl } from "@/utils/urlValidation";
import { kindOfExtension, mimeOfExtension, sniffExtension } from "@/utils/mediaSniff";
import {
  getParameterTypesFromSchema,
  coerceParameterTypes,
  getInputMappingFromSchema,
} from "../schemaUtils";

/**
 * Generate image using Replicate API
 */
export async function generateWithReplicate(
  requestId: string,
  apiKey: string,
  input: GenerationInput
): Promise<GenerationOutput> {
  console.log(`[API:${requestId}] Replicate generation - Model: ${input.model.id}, Images: ${input.images?.length || 0}, Prompt: ${input.prompt.length} chars`);

  const REPLICATE_API_BASE = "https://api.replicate.com/v1";

  // Get the latest version of the model
  const modelId = input.model.id;
  const [owner, name] = modelId.split("/");

  if (!owner || !name) {
    return {
      success: false,
      error: `Invalid Replicate model ID "${modelId}": expected "owner/name" format`,
    };
  }

  // First, get the model to find the latest version
  const modelResponse = await fetch(
    `${REPLICATE_API_BASE}/models/${owner}/${name}`,
    {
      headers: {
        Authorization: `Bearer ${apiKey}`,
      },
    }
  );

  if (!modelResponse.ok) {
    return {
      success: false,
      error: `Failed to get model info: ${modelResponse.status}`,
    };
  }

  const modelData = await modelResponse.json();
  const version = modelData.latest_version?.id;

  if (!version) {
    return {
      success: false,
      error: "Model has no available version",
    };
  }

  const hasDynamicInputs = input.dynamicInputs && Object.keys(input.dynamicInputs).length > 0;
  console.log(`[API:${requestId}] Model version: ${version}, Dynamic inputs: ${hasDynamicInputs ? Object.keys(input.dynamicInputs!).join(", ") : "none"}`);

  // Get schema for type coercion and input mapping
  const schema = modelData.latest_version?.openapi_schema as Record<string, unknown> | undefined;
  const parameterTypes = getParameterTypesFromSchema(schema);
  const parameters = coerceParameterTypes(input.parameters, parameterTypes);
  // Replicate rejects null arrays even for schemas advertising nullable:true
  // (e.g. Reve 2.1). Treat saved null defaults as unset; keep real arrays intact.
  for (const [key, value] of Object.entries(parameters)) {
    if (value === null && parameterTypes[key] === "array") delete parameters[key];
  }

  // Build input for the prediction - parameters are applied per-path below to avoid double-spreading
  const predictionInput: Record<string, unknown> = {};

  // Add dynamic inputs if provided (these come from schema-mapped connections)
  if (hasDynamicInputs) {
    // Apply coerced parameters first, then dynamic inputs override
    Object.assign(predictionInput, parameters);
    const { paramMap, schemaArrayParams } = getInputMappingFromSchema(schema);

    // Apply array wrapping based on schema type
    for (const [key, value] of Object.entries(input.dynamicInputs!)) {
      if (value !== null && value !== undefined && value !== '') {
        if (schemaArrayParams.has(key) && !Array.isArray(value)) {
          predictionInput[key] = [value];  // Wrap in array
        } else if (!schemaArrayParams.has(key) && Array.isArray(value)) {
          predictionInput[key] = value[0];  // Unwrap array to single value
        } else {
          predictionInput[key] = value;
        }
      }
    }

    // Ensure prompt is included even when dynamicInputs are present
    // (executor sends prompt as top-level field, not in dynamicInputs)
    const promptParam = paramMap.prompt || "prompt";
    if (input.prompt && !predictionInput[promptParam]) {
      predictionInput[promptParam] = input.prompt;
    }
  } else {
    // Fallback: use schema to map generic input names to model-specific parameter names
    const { paramMap, arrayParams } = getInputMappingFromSchema(schema);

    // Apply saved settings first so live connections cannot be overwritten by
    // stale defaults left in workflows created before a schema was recognised.
    for (const [key, value] of Object.entries(parameters)) {
      const mappedKey = paramMap[key] || key;
      predictionInput[mappedKey] = value;
    }

    // Map prompt input
    if (input.prompt) {
      const promptParam = paramMap.prompt || "prompt";
      predictionInput[promptParam] = input.prompt;
    }

    // Map image input - use array or string format based on schema
    if (input.images && input.images.length > 0) {
      const imageParam = paramMap.image || "image";
      if (arrayParams.has("image")) {
        predictionInput[imageParam] = input.images;
      } else {
        predictionInput[imageParam] = input.images[0];
      }
    }
  }

  // Create a prediction
  const createResponse = await fetchWithRetry(`${REPLICATE_API_BASE}/predictions`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      version,
      input: predictionInput,
    }),
  });

  if (!createResponse.ok) {
    const errorText = await createResponse.text();
    let errorDetail = errorText;
    try {
      const errorJson = JSON.parse(errorText);
      errorDetail = errorJson.detail || errorJson.message || errorJson.error || errorText;
    } catch {
      // Keep original text if not JSON
    }

    // Handle rate limits
    if (createResponse.status === 429) {
      return {
        success: false,
        error: `${input.model.name}: Rate limit exceeded. Try again in a moment.`,
      };
    }

    return {
      success: false,
      error: `${input.model.name}: ${errorDetail}`,
    };
  }

  const prediction = await createResponse.json();
  console.log(`[API:${requestId}] Prediction created: ${prediction.id}`);

  // Poll for completion — video models get a longer timeout
  const isVideoModel = input.model.capabilities.some(c => c.includes("video"));
  const maxWaitTime = isVideoModel ? 10 * 60 * 1000 : 5 * 60 * 1000;
  const pollInterval = 1000; // 1 second
  const startTime = Date.now();

  let currentPrediction = prediction;
  let lastStatus = "";

  while (
    currentPrediction.status !== "succeeded" &&
    currentPrediction.status !== "failed" &&
    currentPrediction.status !== "canceled"
  ) {
    if (Date.now() - startTime > maxWaitTime) {
      return {
        success: false,
        error: `${input.model.name}: Generation timed out after ${maxWaitTime / 60000} minutes.`,
      };
    }

    await new Promise((resolve) => setTimeout(resolve, pollInterval));

    const pollResponse = await fetch(
      `${REPLICATE_API_BASE}/predictions/${currentPrediction.id}`,
      {
        headers: {
          Authorization: `Bearer ${apiKey}`,
        },
      }
    );

    if (!pollResponse.ok) {
      return {
        success: false,
        error: `Failed to poll prediction: ${pollResponse.status}`,
      };
    }

    currentPrediction = await pollResponse.json();
    if (currentPrediction.status !== lastStatus) {
      console.log(`[API:${requestId}] Prediction status: ${currentPrediction.status}`);
      lastStatus = currentPrediction.status;
    }
  }

  if (currentPrediction.status === "failed") {
    const failureReason = currentPrediction.error || "Prediction failed";
    return {
      success: false,
      error: `${input.model.name}: ${failureReason}`,
    };
  }

  if (currentPrediction.status === "canceled") {
    return {
      success: false,
      error: "Prediction was canceled",
    };
  }

  // Extract output
  const output = currentPrediction.output;
  if (!output) {
    return {
      success: false,
      error: "No output from prediction",
    };
  }

  // Output can be a single URL string or an array — filter to valid strings only
  const rawOutputs = Array.isArray(output) ? output : [output];
  const outputUrls: string[] = rawOutputs.filter(
    (v): v is string => typeof v === "string" && v.length > 0
  );

  if (outputUrls.length === 0) {
    return {
      success: false,
      error: "No output from prediction",
    };
  }

  // Every output is returned (a model that makes several images lists them all),
  // each validated before it is fetched (SSRF protection).
  const mediaUrls = outputUrls.slice(0, MAX_OUTPUTS);
  for (const mediaUrl of mediaUrls) {
    const mediaUrlCheck = validateMediaUrl(mediaUrl);
    if (!mediaUrlCheck.valid) {
      console.error(`[API:${requestId}] Invalid media URL from Replicate: ${mediaUrl}`);
      return { success: false, error: `Invalid media URL: ${mediaUrlCheck.error}` };
    }
  }

  // Check if this is a 3D model — return URLs directly (GLB files are binary).
  // Short-circuit before fetching so we never download the potentially large GLB binary.
  const is3DModel = input.model.capabilities.some(c => c.includes("3d"));
  if (is3DModel) {
    console.log(`[API:${requestId}] SUCCESS - Returning 3D model URL`);
    return {
      success: true,
      outputs: mediaUrls.map(mediaUrl => ({ type: "3d" as const, data: "", url: mediaUrl })),
    };
  }

  const fetched = await Promise.all(mediaUrls.map(mediaUrl => fetchReplicateOutput(requestId, mediaUrl, input)));
  // The first output decides the run, as it always has; a later one that cannot be fetched is left out.
  if (!fetched[0].success) return { success: false, error: fetched[0].error };
  const outputs: NonNullable<GenerationOutput["outputs"]> = [];
  fetched.forEach((result, index) => {
    if (result.success) outputs.push(result.output);
    else console.warn(`[API:${requestId}] Replicate output ${index + 1} of ${fetched.length} skipped: ${result.error}`);
  });
  return { success: true, outputs };
}

/** Replicate's models take up to ten images per run (number_of_images); this bounds a runaway list. */
const MAX_OUTPUTS = 16;

type FetchedOutput = { success: true; output: NonNullable<GenerationOutput["outputs"]>[number] } | { success: false; error: string };

/**
 * The MIME type of a fetched output. The response header is used when it names
 * concrete media and the bytes do not contradict it (a header of image/png on a
 * GIF, or image/jpg, is corrected); a missing or generic header
 * (application/octet-stream, text/xml) is replaced by what the bytes, then the
 * URL's extension, say, so SVG and GIF results keep their type. Without any
 * evidence it stays image/png, as before.
 */
function outputContentType(header: string | null, bytes: Uint8Array, mediaUrl: string): string {
  const declared = (header || "").split(";")[0].trim().toLowerCase();
  const concrete = declared.startsWith("audio/") || declared.startsWith("video/") || declared.startsWith("image/");
  const sniffed = sniffExtension(bytes);
  const sniffedMime = sniffed ? mimeOfExtension(sniffed) : null;
  if (concrete) {
    // Only a still-image header is second-guessed: a video/audio container's family is ambiguous (mp4 vs m4a)
    if (declared.startsWith("image/") && sniffed && kindOfExtension(sniffed) === "image" && sniffedMime && sniffedMime !== declared) return sniffedMime;
    return header!;
  }
  if (sniffedMime) return sniffedMime;
  let extension: string | undefined;
  try {
    extension = /\.([a-z0-9]{2,5})$/i.exec(new URL(mediaUrl).pathname)?.[1]?.toLowerCase();
  } catch {
    // validateMediaUrl already accepted it; an odd URL just has no extension to read.
  }
  const fromUrl = extension === "jpeg" ? mimeOfExtension("jpg") : extension ? mimeOfExtension(extension) : null;
  return fromUrl || header || "image/png";
}

async function fetchReplicateOutput(requestId: string, mediaUrl: string, input: GenerationInput): Promise<FetchedOutput> {
  console.log(`[API:${requestId}] Fetching output from: ${mediaUrl.substring(0, 80)}...`);
  const mediaResponse = await fetch(mediaUrl);

  if (!mediaResponse.ok) {
    return { success: false, error: `Failed to fetch output: ${mediaResponse.status}` };
  }

  const mediaArrayBuffer = await mediaResponse.arrayBuffer();
  const mediaBytes = new Uint8Array(mediaArrayBuffer);
  // Determine MIME type from response, checked against the bytes
  const rawContentType = mediaResponse.headers.get("content-type");
  const contentType = outputContentType(rawContentType, mediaBytes, mediaUrl);
  const isVideo = contentType.startsWith("video/");
  const isConcreteMedia = contentType.startsWith("audio/") || contentType.startsWith("video/") || contentType.startsWith("image/");
  const isAudio = contentType.startsWith("audio/") ||
    (!isConcreteMedia && input.model.capabilities.some(c => c.includes("audio")));

  const mediaSizeBytes = mediaArrayBuffer.byteLength;
  const mediaSizeMB = mediaSizeBytes / (1024 * 1024);

  console.log(`[API:${requestId}] Output: ${contentType}, ${mediaSizeMB.toFixed(2)}MB`);

  // For very large videos (>20MB), return URL only (data left empty for consumers)
  if (isVideo && mediaSizeMB > 20) {
    console.log(`[API:${requestId}] SUCCESS - Returning URL for large video`);
    return { success: true, output: { type: "video", data: "", url: mediaUrl } };
  }

  const mediaBase64 = Buffer.from(mediaArrayBuffer).toString("base64");

  if (isAudio) {
    const audioContentType = contentType.startsWith("audio/") ? contentType : "audio/mpeg";
    console.log(`[API:${requestId}] SUCCESS - Returning audio`);
    return { success: true, output: { type: "audio", data: `data:${audioContentType};base64,${mediaBase64}`, url: mediaUrl } };
  }

  console.log(`[API:${requestId}] SUCCESS - Returning ${isVideo ? "video" : "image"}`);
  return { success: true, output: { type: isVideo ? "video" : "image", data: `data:${contentType};base64,${mediaBase64}`, url: mediaUrl } };
}
