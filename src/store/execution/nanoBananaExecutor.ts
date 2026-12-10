/**
 * NanoBanana Executor
 *
 * Unified executor for nanoBanana (image generation) nodes.
 * Used by both executeWorkflow and regenerateNode.
 */

import type {
  NanoBananaNodeData,
  GenerateResponse,
  ImageGenerationMetadata,
  ModelType,
  Resolution,
  SelectedModel,
} from "@/types";
import { isOpenAIGptImage } from "@/lib/providers/openaiImages";
import { imageCountCapability, planImageRequests, withImageCount } from "@/lib/providers/imageCount";
import { isNanoBanana3, nb3PromptOptional, nb3TaskOf } from "@/lib/providers/nanoBanana3";
import { calculateGenerationCost } from "@/utils/costCalculator";
import { buildGenerateHeaders } from "@/store/utils/buildApiHeaders";
import { GenerationStillRunningError } from "./pollTaskCompletion";
import { pendingTaskFrom, waitForPendingTask } from "./pendingTask";
import { runWithFallback } from "./runWithFallback";
import { mergeOutcomes, runRequests } from "./imageFanout";
import type { GenerationRequest, NodeExecutionContext } from "./types";
import { MissingInputError } from "./missingInput";
import { MAX_GENERATED_IMAGES, extraImageOutputIndex } from "@/components/nodes/ui/imageSockets";
import {
  assetCost,
  assetModel,
  assetParameters,
  assetProducer,
  followRecording,
  parameterFraming,
  recordOutput,
  sizeFromString,
} from "./assetRecording";

export interface NanoBananaOptions {
  /** When true, falls back to stored inputImages/inputPrompt if no connections provide them. */
  useStoredFallback?: boolean;
}

export async function executeNanoBanana(
  ctx: NodeExecutionContext,
  options: NanoBananaOptions = {}
): Promise<void> {
  const {
    node,
    getConnectedInputs,
    updateNodeData,
    getFreshNode,
    signal,
    providerSettings,
  } = ctx;

  const { useStoredFallback = false } = options;

  const { images: connectedImages, text: connectedText, dynamicInputs } = getConnectedInputs(node.id);

  // Get fresh node data from store
  const freshNode = getFreshNode(node.id);
  const nodeData = (freshNode?.data || node.data) as NanoBananaNodeData;

  // Determine images and text (with optional fallback to stored values)
  let images: string[];
  let promptText: string | null;

  if (useStoredFallback) {
    images = connectedImages.length > 0 ? connectedImages : nodeData.inputImages;
    promptText = connectedText ?? nodeData.inputPrompt;
  } else {
    images = connectedImages;
    // For dynamic inputs, check if we have at least a prompt
    const promptFromDynamic = Array.isArray(dynamicInputs.prompt)
      ? dynamicInputs.prompt[0]
      : dynamicInputs.prompt;
    promptText = connectedText || promptFromDynamic || null;
  }

  // Defensive: ensure promptText is actually a string at runtime
  // (Guards against corrupted node data or race conditions in parallel execution)
  if (promptText !== null && typeof promptText !== 'string') {
    const raw: unknown = promptText;
    console.warn('[nanoBanana] promptText was not a string, coercing:', typeof raw, Array.isArray(raw) ? `<redacted array length=${raw.length}>` : '<redacted>');
    promptText = Array.isArray(raw) ? (raw as string[])[0] ?? null : null;
  }

  // Nano Banana 3 upscaling (and the recipes with a default prompt) run on images alone.
  const primaryModelId = nodeData.selectedModel?.modelId ?? nodeData.model;
  const promptOptional = (nodeData.selectedModel?.provider ?? "gemini") === "gemini" && nb3PromptOptional(primaryModelId, nodeData.parameters);
  if (!promptText && !promptOptional) {
    updateNodeData(node.id, {
      status: "skipped",
      error: "Missing text input",
    });
    throw new MissingInputError("Missing text input");
  }
  if (!promptText && promptOptional && images.length === 0 && !dynamicInputs.image) {
    updateNodeData(node.id, {
      status: "skipped",
      error: "Missing image input",
    });
    throw new MissingInputError("Missing image input");
  }

  // Capture promptText as a definitely-non-null string for use inside the closure.
  const finalPrompt: string = promptText ?? "";

  updateNodeData(node.id, {
    inputImages: images,
    inputPrompt: finalPrompt,
    status: "loading",
    error: null,
    // A new run lets go of any request an earlier one left to pick up
    pendingTask: undefined,
    runNote: undefined,
  });

  // Inner runOnce: performs the actual fetch/process/history work for a given model.
  // Extracted so runWithFallback can invoke it twice (primary, then fallback) if needed.
  const runOnce = async (modelToUse: SelectedModel, parametersOverride?: Record<string, unknown>): Promise<void> => {
    const provider = modelToUse.provider;
    const headers = buildGenerateHeaders(provider, providerSettings);

    // Sanitize dynamicInputs: remove prompt since it's already sent as the top-level
    // `prompt` field in requestPayload. Keeping both can cause providers like Replicate
    // to prefer dynamicInputs.prompt over the authoritative top-level value.
    const sanitizedDynamicInputs = { ...dynamicInputs };
    delete sanitizedDynamicInputs.prompt;

    // "Images per run": the model's own count setting (one request) or several
    // requests at once, decided by the capability table. Only the primary
    // model's schema is known, so a fallback model is judged by its provider.
    const isPrimary = modelToUse === primaryModel;
    const baseParameters = parametersOverride ?? nodeData.parameters;
    const capability = imageCountCapability({
      provider,
      modelId: modelToUse.modelId,
      parameters: baseParameters,
      countParam: isPrimary ? nodeData.imageCountParam : null,
    });
    const plan = planImageRequests(capability, nodeData.imagesPerRun);

    const requestPayload = {
      images,
      prompt: finalPrompt,
      aspectRatio: (parametersOverride?.aspectRatio as string) ?? nodeData.aspectRatio,
      resolution: (parametersOverride?.resolution as string) ?? nodeData.resolution,
      model: nodeData.model,
      useGoogleSearch: (parametersOverride?.useGoogleSearch as boolean) ?? nodeData.useGoogleSearch,
      useImageSearch: (parametersOverride?.useImageSearch as boolean) ?? nodeData.useImageSearch,
      selectedModel: modelToUse,
      parameters: plan.length === 1 ? withImageCount(baseParameters, capability, plan[0]) : baseParameters,
      dynamicInputs: sanitizedDynamicInputs,
    };

    // Final guard: assert that prompt is a string before sending to API
    if (typeof requestPayload.prompt !== 'string') {
      const errorMsg = `Internal error: prompt is ${typeof requestPayload.prompt}, expected string`;
      console.error('[nanoBanana]', errorMsg);
      updateNodeData(node.id, { status: 'error', error: errorMsg });
      throw new Error(errorMsg);
    }

    /** One request to /api/generate, polled to its answer when the provider takes long. */
    const requestOnce = async (payload: typeof requestPayload, mayPoll: boolean): Promise<GenerateResponse> => {
      const response = await fetch("/api/generate", {
        method: "POST",
        headers,
        body: JSON.stringify(payload),
        ...(signal ? { signal } : {}),
      });

      if (!response.ok) {
        const errorText = await response.text();
        let errorMessage = `HTTP ${response.status}`;
        try {
          const errorJson = JSON.parse(errorText);
          errorMessage = errorJson.error || errorMessage;
        } catch {
          if (errorText) errorMessage += ` - ${errorText.substring(0, 200)}`;
        }
        throw new Error(errorMessage);
      }

      let result: GenerateResponse = await response.json();

      // A long-running request (Kie, Comfy Router): poll it, kept on the node meanwhile.
      // Only a run of one request does this: the node keeps one request to pick up again.
      if (result.polling) {
        if (!mayPoll) throw new Error("This model's requests cannot be sent several at once. Set Images per run to 1.");
        result = await waitForPendingTask(ctx, pendingTaskFrom(result), headers);
        if (!result.success) throw new Error(result.error || "Generation failed");
      }
      return result;
    };

    // A request of a several-request run: its own count, and its own seed when the model has one
    // (the same seed would make every image alike).
    const parametersForRequest = (count: number, index: number): Record<string, unknown> | undefined => {
      const parameters = withImageCount(baseParameters, capability, count);
      const seed = capability.mode === "fanout" ? Number(parameters?.seed) : NaN;
      return Number.isFinite(seed) && parameters?.seed !== "" && parameters?.seed !== null ? { ...parameters, seed: seed + index } : parameters;
    };

    try {
      if (plan.length === 1) {
        finishNanoBanana(ctx, await requestOnce(requestPayload, true), { ...requestPayload, costUnits: plan[0] });
        return;
      }

      // Several requests at once: what comes back is merged, in request order, into one run.
      const outcomes = await runRequests(
        plan,
        (count, index) => requestOnce({ ...requestPayload, parameters: parametersForRequest(count, index) }, false),
        { signal },
      );
      const merged = mergeOutcomes(outcomes);
      if (!merged.result.success) throw new Error(merged.result.error || "Generation failed");
      finishNanoBanana(ctx, merged.result, { ...requestPayload, costUnits: merged.succeededUnits, note: merged.note });
    } catch (error) {
      if (error instanceof DOMException && error.name === "AbortError") {
        throw error;
      }

      // Convert network errors to user-friendly messages
      let errorMessage = "Generation failed";
      if (error instanceof TypeError && error.message.includes("NetworkError")) {
        errorMessage = "Network error. Check your connection and try again.";
      } else if (error instanceof TypeError) {
        errorMessage = `Network error: ${error.message}`;
      } else if (error instanceof Error) {
        errorMessage = error.message;
      }

      updateNodeData(node.id, {
        status: "error",
        error: errorMessage,
      });
      // Still running on the provider: no fallback, and the node keeps the request
      throw error instanceof GenerationStillRunningError ? error : new Error(errorMessage);
    }
  };

  // Synthesize a SelectedModel for the primary from legacy fields if selectedModel is missing.
  const primaryModel: SelectedModel = nodeData.selectedModel ?? {
    provider: "gemini",
    modelId: nodeData.model,
    displayName: nodeData.model,
  };

  await runWithFallback({
    nodeId: node.id,
    primary: primaryModel,
    fallback: nodeData.fallbackModel,
    fallbackParameters: nodeData.fallbackParameters,
    updateNodeData,
    runOnce,
    clearOutput: { outputImage: null, outputImages: undefined, outputImageRefs: undefined },
  });
}

/** What an image run asked for: Gemini's framing and search fields as well. */
export interface NanoBananaRequest extends GenerationRequest {
  prompt: string;
  aspectRatio: string;
  resolution: string;
  useGoogleSearch: boolean;
  useImageSearch: boolean;
  /**
   * Images the provider was asked for, and delivered, for the run (default 1):
   * a price per image is paid this many times. Several requests of one run
   * count only the ones that came back.
   */
  costUnits?: number;
  /** A note for the node when the run lost some of its images ("3 of 4 images succeeded: ..."). */
  note?: string;
}

/**
 * Put a finished run's image on the node: the recent generations, the asset
 * library, the carousel, downstream galleries, the cost and the generations
 * folder. Throws when the answer holds none. A run ends here, and so does a
 * request picked up again (resumeGeneration).
 */
export function finishNanoBanana(ctx: NodeExecutionContext, result: GenerateResponse, request: NanoBananaRequest): void {
  const {
    node,
    updateNodeData,
    getFreshNode,
    getEdges,
    getNodes,
    addIncurredCost,
    addToGlobalHistory,
    generationsPath,
    trackSaveGeneration,
    appendOutputGalleryImage,
  } = ctx;
  const { selectedModel: modelToUse } = request;
  const provider = modelToUse.provider;
  // A run without a prompt (Nano Banana 3 upscale…) is recorded under its task's name.
  const finalPrompt = request.prompt || (provider === "gemini" && isNanoBanana3(modelToUse.modelId) ? nb3TaskOf(request.parameters).label : "");
  const nodeData = (getFreshNode(node.id)?.data || node.data) as NanoBananaNodeData;

  // Every image the run returned, in the provider's order (an answer without
  // `images` - the legacy Gemini path - carries just `image`).
  const returned = Array.isArray(result.images) && result.images.length > 0 ? result.images : result.image ? [result.image] : [];
  const images = returned.filter((entry): entry is string => typeof entry === "string" && entry.length > 0).slice(0, MAX_GENERATED_IMAGES);
  const image = images[0];
  if (!result.success || !image) {
    updateNodeData(node.id, {
      status: "error",
      error: result.error || "Generation failed",
    });
    throw new Error(result.error || "Generation failed");
  }

  const timestamp = Date.now();
  // Image 0 keeps the run's id; the others are numbered after it
  const imageIdOf = (index: number) => (index === 0 ? `${timestamp}` : `${timestamp}-${index}`);

  // Nano Banana 3 reports its own metadata (task, size, estimated cost) like OpenAI does.
  const isNb3Run = provider === "gemini" && isNanoBanana3(modelToUse.modelId) && Boolean(result.generation);
  const generation: ImageGenerationMetadata | undefined = provider === "openai" || isNb3Run ? result.generation : undefined;
  // The model that ran. The legacy `model` field only ever names a Gemini
  // model, so it is wrong for any other pick and after a fallback.
  const historyModel = provider === "gemini" ? modelToUse.modelId : modelToUse.displayName || modelToUse.modelId;

  // What the run cost: the provider's own figure when it reports one (it covers every image of its answer)
  const costUnits = Math.max(1, request.costUnits ?? 1);
  let runCost: number | null = null;
  let costEstimated = true;
  if ((provider === "openai" || isNb3Run) && generation?.cost && Number.isFinite(generation.cost.amount) && generation.cost.amount >= 0) {
    runCost = generation.cost.amount;
    costEstimated = generation.cost.estimated;
  } else if ((provider === "fal" || (provider === "openai" && !isOpenAIGptImage(modelToUse.modelId))) && modelToUse.pricing) {
    runCost = modelToUse.pricing.amount * costUnits;
  } else if (modelToUse.provider === "gemini") {
    runCost = calculateGenerationCost(modelToUse.modelId as ModelType, request.resolution as Resolution) * costUnits;
  }

  // Aspect ratio, resolution and search grounding are Gemini request
  // fields; other providers carry their framing in their parameters.
  const sentParameters = provider === "gemini"
    ? {
        ...request.parameters,
        ...(request.useGoogleSearch ? { useGoogleSearch: true } : {}),
        ...(request.useImageSearch ? { useImageSearch: true } : {}),
      }
    : request.parameters;
  const framing = provider === "gemini"
    ? { aspectRatio: request.aspectRatio, resolution: request.resolution }
    : parameterFraming(request.parameters);

  // Each image gets its own recent-generations entry, asset and carousel
  // entry. The run is one cost: the first asset carries it, the others none.
  const recordings = images.map((entry, index) => {
    addToGlobalHistory({
      image: entry,
      timestamp,
      prompt: finalPrompt,
      aspectRatio: nodeData.aspectRatio,
      model: historyModel,
      ...(generation ? { generation } : {}),
    });
    return recordOutput(ctx, {
      kind: "image",
      origin: "generated",
      media: entry,
      prompt: finalPrompt,
      model: assetModel(modelToUse),
      parameters: assetParameters(sentParameters),
      ...framing,
      ...(index === 0 ? { cost: assetCost(runCost, costEstimated) } : {}),
      producer: assetProducer(ctx),
      ...sizeFromString(generation?.size),
    });
  });

  // The carousel reloads its entries from the asset library, or from the
  // generations folder, so only a generation saved to one gets an entry.
  // A run's images sit side by side, the first on top, so the first is the
  // selected one and the user can step through the rest.
  const newHistoryItems = images.flatMap((_, index) => {
    const recorded = recordings[index];
    if (!generationsPath && !recorded) return [];
    return [
      {
        id: imageIdOf(index),
        ...(recorded ? { assetId: recorded.assetId } : {}),
        timestamp,
        prompt: finalPrompt,
        aspectRatio: nodeData.aspectRatio,
        model: historyModel,
        ...(generation ? { generation } : {}),
        ...(ctx.batch ? { batch: ctx.batch } : {}),
      },
    ];
  });
  const updatedHistory = [...newHistoryItems, ...(nodeData.imageHistory || [])].slice(0, 50);

  updateNodeData(node.id, {
    outputImage: image,
    // The extra outputs (`image-1`…) exist only for a run that returned several
    outputImages: images.length > 1 ? images : undefined,
    outputImageRefs: undefined,
    status: "complete",
    error: null,
    // A run that lost some of its images says so; any other clears the last run's note
    runNote: request.note,
    ...(newHistoryItems.length > 0
      ? { imageHistory: updatedHistory, selectedHistoryIndex: newHistoryItems[0].id === imageIdOf(0) ? 0 : -1 }
      : {}),
  });

  // Push new images to connected downstream outputGallery nodes (atomic append):
  // an edge from `image-K` brings that image, any other the first
  const edges = getEdges();
  const nodes = getNodes();
  edges
    .filter((e) => e.source === node.id)
    .forEach((e) => {
      const target = nodes.find((n) => n.id === e.target);
      if (target?.type === "outputGallery") {
        const extra = extraImageOutputIndex(e.sourceHandle);
        if (extra !== null) {
          // An `image-K` socket brings that one image
          appendOutputGalleryImage(target.id, images[extra] ?? image);
        } else {
          // The main output brings the whole run. The gallery puts the newest
          // entry first, so add them last to first to keep the run's order.
          for (let i = images.length - 1; i >= 0; i--) appendOutputGalleryImage(target.id, images[i]);
        }
      }
    });

  // Track cost: once per run, however many images it returned
  if (runCost !== null) {
    addIncurredCost(runCost);
  }

  images.forEach((entry, index) => {
    const imageId = imageIdOf(index);
    const recorded = recordings[index];
    // The save to the generations folder: a project's only save without
    // the asset library, and its fallback when a recording fails
    const saveToFolder = generationsPath
      ? () =>
          fetch("/api/save-generation", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              directoryPath: generationsPath,
              image: entry,
              prompt: finalPrompt,
              imageId,
            }),
          })
            .then((res) => res.json())
            .then((saveResult) => {
              if (saveResult.success && saveResult.imageId && saveResult.imageId !== imageId) {
                const currentNode = getNodes().find((n) => n.id === node.id);
                if (currentNode) {
                  const currentData = currentNode.data as NanoBananaNodeData;
                  const histCopy = [...(currentData.imageHistory || [])];
                  const entryIndex = histCopy.findIndex((h) => h.id === imageId);
                  if (entryIndex !== -1) {
                    histCopy[entryIndex] = { ...histCopy[entryIndex], id: saveResult.imageId };
                    updateNodeData(node.id, { imageHistory: histCopy });
                  }
                }
              }
            })
            .catch((err) => {
              console.error("Failed to save generation:", err);
            })
      : null;

    if (recorded) {
      // The recorder writes a project's generations into its folder; the
      // carousel entry then takes the file's name, as a save there always did.
      followRecording(ctx, "imageHistory", imageId, recorded, saveToFolder);
    } else if (saveToFolder) {
      // No asset library: auto-save to the generations folder
      trackSaveGeneration(imageId, saveToFolder());
    }
  });
}
