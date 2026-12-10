"use client";

import React, { useCallback, useState, useEffect, useMemo, useRef } from "react";
import { NodeProps, Node } from "@xyflow/react";
import { NodeShell } from "./NodeShell";
import { ModelParameters } from "./ModelParameters";
import { useWorkflowStore, saveNanoBananaDefaults, useProviderApiKeys } from "@/store/workflowStore";
import { deduplicatedFetch } from "@/utils/deduplicatedFetch";
import { NanoBananaNodeData, AspectRatio, Resolution, MODEL_DISPLAY_NAMES, ProviderType, SelectedModel, ModelInputDef, GEMINI_IMAGE_MODELS, ModelType, geminiImageOptions } from "@/types";
import { ProviderModel, ModelCapability, ModelParameter } from "@/lib/providers/types";
import { capabilityMax, detectImageCountParam, effectiveImagesPerRun, imageCountCapability, imageCountHint, normalizeImagesPerRun } from "@/lib/providers/imageCount";
import { ModelSearchDialog } from "@/components/modals/ModelSearchDialog";
import { modelSelectionData } from "@/store/utils/modelSelection";
import { ProviderBadge } from "./ProviderBadge";
import { SettingsTabBar } from "./SettingsTabBar";
import { browseRegistry } from "@/utils/browseRegistry";
import { useAdaptiveImageSrc } from "@/hooks/useAdaptiveImageSrc";
import { downloadMedia } from "@/utils/downloadMedia";
import { useLoadGenerationById } from "@/hooks/useLoadGenerationById";
import { useGenerationCarousel } from "@/hooks/useGenerationCarousel";
import { useErrorToast } from "@/hooks/useErrorToast";
import { parseAspectRatio } from "@/utils/nodeDimensions";
import { calculateGenerationCost, formatCost } from "@/utils/costCalculator";
import {
  CarouselControls,
  RunBatchChip,
  CheckboxField,
  ControlsCard,
  EmptyState,
  ErrorMessage,
  ErrorOverlay,
  NumberField,
  PendingTaskNotice,
  LoadingOverlay,
  SelectField,
  Spinner,
  SummaryValues,
  sameInputSchema,
  type SocketSpec,
} from "./ui";
import { Download, X } from "lucide-react";
import { useShallow } from "zustand/shallow";
import { extraImageOutputIndex, generateImageInputSockets, generateImageOutputSockets } from "./ui/imageSockets";
import {
  NB3_BACKGROUNDS,
  NB3_INPUT_SCHEMA,
  NB3_OUTPUT_FORMATS,
  NB3_TASKS,
  NB3_THINKING_LEVELS,
  isNanoBanana3,
  nb3ResolutionOptions,
  nb3TaskOf,
} from "@/lib/providers/nanoBanana3";

const titleCase = (value: string) => value.charAt(0).toUpperCase() + value.slice(1);
const NB3_FORMAT_LABELS: Record<string, string> = { auto: "Auto", png: "PNG", jpeg: "JPEG" };

const INPUT_SOCKETS: SocketSpec[] = [
  { id: "image", type: "image", label: "Image" },
  { id: "text", type: "text", label: "Prompt", dataTutorial: "generate-text-input-handle" },
];
const OUTPUT_SOCKETS: SocketSpec[] = [{ id: "image", type: "image", label: "Image" }];

// Image generation capabilities
const IMAGE_CAPABILITIES: ModelCapability[] = ["text-to-image", "image-to-image"];

type NanoBananaNodeType = Node<NanoBananaNodeData, "nanoBanana">;

export function GenerateImageNode({ id, data, selected }: NodeProps<NanoBananaNodeType>) {
  const nodeData = data;
  const adaptiveOutputImage = useAdaptiveImageSrc(data.outputImage, id);
  const updateNodeData = useWorkflowStore((state) => state.updateNodeData);
  // Use stable selector for API keys to prevent unnecessary re-fetches
  const { replicateApiKey, falApiKey, kieApiKey, openaiApiKey, comfyApiKey, comfyEnabled, replicateEnabled, kieEnabled, openaiEnabled } = useProviderApiKeys();
  const [externalModels, setExternalModels] = useState<ProviderModel[]>([]);
  const [isLoadingModels, setIsLoadingModels] = useState(false);
  const [modelsFetchError, setModelsFetchError] = useState<string | null>(null);
  const [isBrowseDialogOpen, setIsBrowseDialogOpen] = useState(false);
  const [settingsTab, setSettingsTab] = useState<"primary" | "fallback">("primary");

  useEffect(() => {
    if (!nodeData.fallbackModel && settingsTab === "fallback") {
      setSettingsTab("primary");
    }
  }, [nodeData.fallbackModel, settingsTab]);

  // The clip follows the generated image's real proportions once it has
  // loaded; until then (and with no image) it follows the configured ratio.
  const [loadedAspect, setLoadedAspect] = useState<{ src: string; aspect: number } | null>(null);
  // A model that declares several image inputs (a mask, a markup, a garment)
  // gets a named socket for each: the first uses the fixed "image" socket and
  // the rest `image-N`, which connectedInputs maps to the Nth image input.
  // Models with one image input keep the node's static image and prompt sockets.
  const inputSockets = useMemo<SocketSpec[]>(
    () => generateImageInputSockets(nodeData.inputSchema, nodeData.selectedModel?.provider, INPUT_SOCKETS[1], INPUT_SOCKETS),
    [nodeData.inputSchema, nodeData.selectedModel?.provider],
  );

  // A run that returned several images also offers `image-1`… outputs. Edges
  // that still leave from one the last run did not return keep their socket.
  const connectedOutputHandles = useWorkflowStore(
    useShallow((state) => (state.edges ?? []).filter((edge) => edge.source === id && extraImageOutputIndex(edge.sourceHandle) !== null).map((edge) => edge.sourceHandle)),
  );
  const outputSockets = useMemo<SocketSpec[]>(
    () => (data.outputImages || connectedOutputHandles.length > 0 ? generateImageOutputSockets(data.outputImages?.length ?? 0, connectedOutputHandles) : OUTPUT_SOCKETS),
    [data.outputImages, connectedOutputHandles],
  );

  // Register browse callback for floating header button
  useEffect(() => {
    browseRegistry.register(id, () => setIsBrowseDialogOpen(true));
    return () => { browseRegistry.unregister(id); };
  }, [id]);

  // Get the current selected provider (default to gemini)
  const currentProvider: ProviderType = nodeData.selectedModel?.provider || "gemini";

  // Get enabled providers
  const enabledProviders = useMemo(() => {
    const providers: { id: ProviderType; name: string }[] = [];
    // Gemini is always available
    providers.push({ id: "gemini", name: "Gemini" });
    // fal.ai is always available (works without key but rate limited)
    providers.push({ id: "fal", name: "fal.ai" });
    // Add Replicate if configured
    if (replicateEnabled && replicateApiKey) {
      providers.push({ id: "replicate", name: "Replicate" });
    }
    // Add Kie.ai if configured
    if (kieEnabled && kieApiKey) {
      providers.push({ id: "kie", name: "Kie.ai" });
    }
    // Add OpenAI if configured
    if (openaiEnabled && openaiApiKey) {
      providers.push({ id: "openai", name: "OpenAI" });
    }
    // Add ComfyUI (Comfy Router) if a key is available (its own or the Comfy Cloud key)
    if (comfyEnabled && comfyApiKey) {
      providers.push({ id: "comfy", name: "ComfyUI" });
    }
    return providers;
  }, [replicateEnabled, replicateApiKey, kieEnabled, kieApiKey, openaiEnabled, openaiApiKey, comfyEnabled, comfyApiKey]);

  // Migrate legacy data: derive selectedModel from model field if missing
  useEffect(() => {
    if (nodeData.model && !nodeData.selectedModel) {
      const displayName = MODEL_DISPLAY_NAMES[nodeData.model] || nodeData.model;
      const newSelectedModel: SelectedModel = {
        provider: "gemini",
        modelId: nodeData.model,
        displayName,
      };
      updateNodeData(id, { selectedModel: newSelectedModel });
    }
  }, [id, nodeData.model, nodeData.selectedModel, updateNodeData]);

  // Fetch models from external providers when provider changes
  const fetchModels = useCallback(async () => {
    if (currentProvider === "gemini") {
      setExternalModels([]);
      setModelsFetchError(null);
      return;
    }

    setIsLoadingModels(true);
    setModelsFetchError(null);
    try {
      const capabilities = IMAGE_CAPABILITIES.join(",");
      const headers: HeadersInit = {};
      if (replicateApiKey) {
        headers["X-Replicate-Key"] = replicateApiKey;
      }
      if (falApiKey) {
        headers["X-Fal-Key"] = falApiKey;
      }
      if (kieApiKey) {
        headers["X-Kie-Key"] = kieApiKey;
      }
      if (openaiApiKey) {
        headers["X-OpenAI-API-Key"] = openaiApiKey;
      }
      if (comfyApiKey) {
        headers["X-Comfy-Router-Key"] = comfyApiKey;
      }
      const response = await deduplicatedFetch(`/api/models?provider=${currentProvider}&capabilities=${capabilities}`, { headers });
      if (response.ok) {
        const data = await response.json();
        setExternalModels(data.models || []);
        setModelsFetchError(null);
      } else {
        const errorData = await response.json().catch(() => ({}));
        const errorMsg = errorData.error || `Failed to load models (${response.status})`;
        setExternalModels([]);
        setModelsFetchError(
          currentProvider === "replicate" && response.status === 401
            ? "Invalid Replicate API key. Check your settings."
            : errorMsg
        );
      }
    } catch (error) {
      console.error("Failed to fetch models:", error);
      setExternalModels([]);
      setModelsFetchError("Failed to load models. Check your connection.");
    } finally {
      setIsLoadingModels(false);
    }
  }, [currentProvider, replicateApiKey, falApiKey, kieApiKey, openaiApiKey, comfyApiKey]);

  useEffect(() => {
    fetchModels();
  }, [fetchModels]);

  // Inline parameters: compute collapse state and toggle handler
  const isParamsExpanded = nodeData.parametersExpanded ?? true; // default expanded

  const handleToggleParams = useCallback(() => {
    updateNodeData(id, { parametersExpanded: !isParamsExpanded });
  }, [id, isParamsExpanded, updateNodeData]);

  const handleAspectRatioChange = useCallback(
    (value: string) => {
      const aspectRatio = value as AspectRatio;
      updateNodeData(id, { aspectRatio });
      saveNanoBananaDefaults({ aspectRatio });
    },
    [id, updateNodeData]
  );

  const handleResolutionChange = useCallback(
    (value: string) => {
      const resolution = value as Resolution;
      updateNodeData(id, { resolution });
      saveNanoBananaDefaults({ resolution });
    },
    [id, updateNodeData]
  );

  const handleModelChange = useCallback(
    (value: string) => {
      const model = value as ModelType;
      updateNodeData(id, { model });
      saveNanoBananaDefaults({ model });

      // Also update selectedModel for consistency
      const newSelectedModel: SelectedModel = {
        provider: "gemini",
        modelId: model,
        displayName: GEMINI_IMAGE_MODELS.find(m => m.value === model)?.label || model,
      };
      // Nano Banana 3 has a second image input (the mask): its schema names the sockets.
      updateNodeData(id, { selectedModel: newSelectedModel, inputSchema: isNanoBanana3(model) ? NB3_INPUT_SCHEMA : [], imageCountParam: null });
    },
    [id, updateNodeData]
  );

  const handleGoogleSearchToggle = useCallback(
    (useGoogleSearch: boolean) => {
      updateNodeData(id, { useGoogleSearch });
      saveNanoBananaDefaults({ useGoogleSearch });
    },
    [id, updateNodeData]
  );

  const handleImageSearchToggle = useCallback(
    (useImageSearch: boolean) => {
      updateNodeData(id, { useImageSearch });
      saveNanoBananaDefaults({ useImageSearch });
    },
    [id, updateNodeData]
  );

  const handleParametersChange = useCallback(
    (parameters: Record<string, unknown>) => {
      updateNodeData(id, { parameters });
    },
    [id, updateNodeData]
  );

  // Nano Banana 3's own settings live in `parameters` (framing and search stay node fields).
  const handleNb3Setting = useCallback(
    (name: string, value: string) => {
      const next: Record<string, unknown> = { ...(nodeData.parameters ?? {}), [name]: value };
      // A transparent result needs PNG, and a JPEG can't be transparent: keep the pair valid.
      if (name === "background" && value === "transparent" && next.outputFormat === "jpeg") next.outputFormat = "auto";
      if (name === "outputFormat" && value === "jpeg" && next.background === "transparent") next.background = "auto";
      const patch: Record<string, unknown> = { parameters: next };
      if (name === "task") {
        // Upscaling targets 2K, 4K or 8K: move off 1K rather than send a size it rejects.
        const allowed = nb3ResolutionOptions(value as never);
        if (!allowed.includes(nodeData.resolution)) patch.resolution = "2K";
      }
      updateNodeData(id, patch);
    },
    [id, nodeData.parameters, nodeData.resolution, updateNodeData]
  );


  // Handle inputs loaded from schema
  // Read through a ref so the callback stays stable: it is a dependency of
  // ModelParameters' schema effect, and a new identity would refetch.
  const inputSchemaRef = useRef(nodeData.inputSchema);
  inputSchemaRef.current = nodeData.inputSchema;
  const handleInputsLoaded = useCallback(
    (inputs: ModelInputDef[]) => {
      // ModelParameters reports on every mount, and a culled node remounts on
      // every pan; a schema the node already has must not dirty the workflow.
      if (sameInputSchema(inputSchemaRef.current, inputs)) return;
      updateNodeData(id, { inputSchema: inputs });
    },
    [id, updateNodeData]
  );

  // The model's own "how many images" setting, read from its schema: the node's
  // Images per run drives it, so it is not listed a second time in the settings.
  const imageCountParamRef = useRef(nodeData.imageCountParam);
  imageCountParamRef.current = nodeData.imageCountParam;
  const handleParametersLoaded = useCallback(
    (params: ModelParameter[]) => {
      const found = detectImageCountParam(params);
      const current = imageCountParamRef.current;
      if ((found?.name ?? null) === (current?.name ?? null) && found?.min === current?.min && found?.max === current?.max) return;
      updateNodeData(id, { imageCountParam: found });
    },
    [id, updateNodeData],
  );

  const handleImagesPerRunChange = useCallback(
    (value: number | undefined) => {
      updateNodeData(id, { imagesPerRun: normalizeImagesPerRun(value) });
    },
    [id, updateNodeData],
  );

  const handleClearImage = useCallback(() => {
    updateNodeData(id, { outputImage: null, outputImages: undefined, outputImageRefs: undefined, status: "idle", error: null });
  }, [id, updateNodeData]);

  const regenerateNode = useWorkflowStore((state) => state.regenerateNode);
  const isRunning = useWorkflowStore((state) => state.isRunning);
  const resumeGeneration = useWorkflowStore((state) => state.resumeGeneration);
  // A provider request the node stopped waiting on, offered to pick up again
  const pendingTask = nodeData.status === "loading" ? undefined : nodeData.pendingTask;

  const handleRegenerate = useCallback(() => {
    regenerateNode(id);
  }, [id, regenerateNode]);

  const loadImageById = useLoadGenerationById("image", "Image");

  const {
    isLoading: isLoadingCarouselImage,
    handlePrevious: handleCarouselPrevious,
    handleNext: handleCarouselNext,
  } = useGenerationCarousel({
    nodeId: id,
    history: nodeData.imageHistory,
    currentIndex: nodeData.selectedHistoryIndex,
    loadFn: loadImageById,
    buildUpdate: (image, newIndex) => ({
      outputImage: image,
      selectedHistoryIndex: newIndex,
      status: "idle",
      error: null,
    }),
  });

  // Handle model selection from browse dialog
  const handleBrowseModelSelect = useCallback((model: ProviderModel) => {
    updateNodeData(id, modelSelectionData("nanoBanana", model));
    setIsBrowseDialogOpen(false);
  }, [id, updateNodeData]);

  const isGeminiProvider = currentProvider === "gemini";

  // Dynamic title based on selected model - just the model name
  const displayTitle = useMemo(() => {
    if (nodeData.selectedModel?.displayName && nodeData.selectedModel.modelId) {
      return nodeData.selectedModel.displayName;
    }
    // Fallback for legacy data or no model selected
    if (nodeData.model) {
      return GEMINI_IMAGE_MODELS.find(m => m.value === nodeData.model)?.label || nodeData.model;
    }
    return "Select model...";
  }, [nodeData.selectedModel?.displayName, nodeData.selectedModel?.modelId, nodeData.model]);

  // Use selectedModel.modelId for Gemini models, fallback to legacy model field
  const currentModelId = isGeminiProvider ? (nodeData.selectedModel?.modelId || nodeData.model) : null;
  const modelOptions = geminiImageOptions(currentModelId);
  const isNb3 = isGeminiProvider && isNanoBanana3(currentModelId);
  const nb3Params = (nodeData.parameters ?? {}) as Record<string, unknown>;
  const nb3Task = nb3TaskOf(nb3Params);
  const nb3Background = typeof nb3Params.background === "string" ? nb3Params.background : "auto";
  const nb3Format = typeof nb3Params.outputFormat === "string" ? nb3Params.outputFormat : "auto";
  const nb3Thinking = typeof nb3Params.thinkingLevel === "string" ? nb3Params.thinkingLevel : nb3Task.defaultThinking;
  const resolutionOptions = isNb3 ? nb3ResolutionOptions(nb3Task) : modelOptions.resolutions;
  const supportsResolution = modelOptions.resolutions.length > 0;

  // Keep the model's input schema in step with the model: Nano Banana 3's names its
  // Image and Mask sockets, any other Gemini image model has plain sockets.
  useEffect(() => {
    if (!isGeminiProvider) return;
    if (isNb3) {
      if (!sameInputSchema(nodeData.inputSchema, NB3_INPUT_SCHEMA)) updateNodeData(id, { inputSchema: NB3_INPUT_SCHEMA });
    } else if (nodeData.inputSchema?.length && sameInputSchema(nodeData.inputSchema, NB3_INPUT_SCHEMA)) {
      updateNodeData(id, { inputSchema: [] });
    }
  }, [id, isGeminiProvider, isNb3, nodeData.inputSchema, updateNodeData]);
  const hasCarouselImages = (nodeData.imageHistory || []).length > 1;

  // Show toast when generation fails
  useErrorToast(nodeData.status, nodeData.error, "Generation failed");

  const selectedHistoryItem = (nodeData.imageHistory || [])[nodeData.selectedHistoryIndex || 0];
  const openaiSize = nodeData.selectedModel?.provider === "openai" && typeof nodeData.parameters?.size === "string" && nodeData.parameters.size !== "auto"
    ? nodeData.parameters.size : undefined;
  const configuredAspect = parseAspectRatio(
    (nodeData.outputImage && (selectedHistoryItem?.generation?.size || selectedHistoryItem?.aspectRatio)) || openaiSize || nodeData.aspectRatio || "1:1"
  );
  const mediaAspect =
    nodeData.outputImage && loadedAspect?.src === nodeData.outputImage ? loadedAspect.aspect : configuredAspect;

  // Images per run: one request with the model's count setting, or several requests at once
  const imageCapability = useMemo(
    () => imageCountCapability({
      provider: currentProvider,
      modelId: nodeData.selectedModel?.modelId ?? nodeData.model,
      parameters: nodeData.parameters,
      countParam: nodeData.imageCountParam,
    }),
    [currentProvider, nodeData.selectedModel?.modelId, nodeData.model, nodeData.parameters, nodeData.imageCountParam],
  );
  const imagesPerRun = effectiveImagesPerRun(nodeData.imagesPerRun, imageCapability);
  // A model's own count setting is replaced by the node's control (OpenAI's n is not a listed setting)
  const hiddenParameters = useMemo(
    () => (imageCapability.mode === "native" && !isGeminiProvider ? [imageCapability.paramName] : []),
    [imageCapability, isGeminiProvider],
  );

  const estimatedCost = useMemo(() => {
    if (!isGeminiProvider || !currentModelId) return null;
    try {
      return formatCost(calculateGenerationCost(currentModelId as ModelType, nodeData.resolution || "2K") * imagesPerRun);
    } catch {
      return null;
    }
  }, [isGeminiProvider, currentModelId, nodeData.resolution, imagesPerRun]);

  const summaryValues = [
    ...(isGeminiProvider
      ? [
          isNb3 && nb3Task.id !== "generate" ? nb3Task.label : null,
          !isNb3 || nb3Task.aspect === "setting" ? nodeData.aspectRatio || "1:1" : null,
          supportsResolution ? nodeData.resolution || "2K" : null,
        ]
      : []),
    imagesPerRun > 1 ? `${imagesPerRun} images` : null,
  ];

  const imagesPerRunField = imageCapability.mode !== "single" ? (
    <NumberField
      label="Images per run"
      hint={imageCountHint(imageCapability)}
      value={imagesPerRun}
      min={1}
      max={capabilityMax(imageCapability)}
      integer
      allowEmpty={false}
      onChange={handleImagesPerRunChange}
    />
  ) : null;

  const hasSettings = Boolean(
    (isGeminiProvider && currentModelId) || (!isGeminiProvider && nodeData.selectedModel?.modelId) || nodeData.fallbackModel
  );

  const settings = hasSettings ? (
    <>
      {nodeData.fallbackModel && (
        <SettingsTabBar
          activeTab={settingsTab}
          onTabChange={setSettingsTab}
          primaryLabel={nodeData.selectedModel?.displayName || "Primary"}
          fallbackLabel={nodeData.fallbackModel.displayName}
        />
      )}

      {settingsTab === "primary" && isGeminiProvider && currentModelId && (
        <>
          <SelectField
            label="Model"
            value={currentModelId}
            options={GEMINI_IMAGE_MODELS.map((m) => ({ value: m.value, label: m.label }))}
            onChange={handleModelChange}
            data-tutorial="generate-model-selector"
          />
          {isNb3 && (
            <>
              <SelectField
                label="Task"
                hint={nb3Task.description}
                value={nb3Task.id}
                options={NB3_TASKS.map((task) => ({ value: task.id, label: task.label }))}
                onChange={(value) => handleNb3Setting("task", value)}
              />
              <p className="text-[10px] leading-[1.35] text-neutral-500" data-testid="nb3-task-hint">
                {nb3Task.description}
              </p>
            </>
          )}
          {(!isNb3 || nb3Task.aspect === "setting") && (
            <SelectField
              label="Aspect ratio"
              value={nodeData.aspectRatio || "1:1"}
              options={modelOptions.aspectRatios}
              onChange={handleAspectRatioChange}
            />
          )}
          {supportsResolution && (
            <SelectField
              label="Resolution"
              value={nodeData.resolution || "2K"}
              options={resolutionOptions}
              onChange={handleResolutionChange}
            />
          )}
          {imagesPerRunField}
          {modelOptions.googleSearch && (!isNb3 || nb3Task.tools) && (
            <CheckboxField label="Google Search" checked={nodeData.useGoogleSearch || false} onChange={handleGoogleSearchToggle} />
          )}
          {modelOptions.imageSearch && (!isNb3 || nb3Task.tools) && (
            <CheckboxField label="Image Search" checked={nodeData.useImageSearch || false} onChange={handleImageSearchToggle} />
          )}
          {isNb3 && nb3Task.background === "setting" && (
            <SelectField
              label="Background"
              hint="Auto lets the model choose; Transparent returns an RGBA PNG; Opaque forces a solid background."
              value={nb3Background}
              options={NB3_BACKGROUNDS.map((value) => ({ value, label: titleCase(value) }))}
              onChange={(value) => handleNb3Setting("background", value)}
            />
          )}
          {isNb3 && nb3Task.format === "setting" && (
            <SelectField
              label="Format"
              hint="Output format. Auto gives PNG for transparent results and JPEG otherwise."
              value={nb3Format}
              options={NB3_OUTPUT_FORMATS.map((value) => ({ value, label: NB3_FORMAT_LABELS[value] }))}
              onChange={(value) => handleNb3Setting("outputFormat", value)}
            />
          )}
          {isNb3 && nb3Task.thinking === "setting" && (
            <SelectField
              label="Thinking"
              hint="Minimal is fastest; high helps dense layouts, many objects and layer splits."
              value={nb3Thinking}
              options={NB3_THINKING_LEVELS.map((value) => ({ value, label: titleCase(value) }))}
              onChange={(value) => handleNb3Setting("thinkingLevel", value)}
            />
          )}
          {isNb3 && !nb3Task.tools && (nodeData.useGoogleSearch || nodeData.useImageSearch) && (
            <p className="text-[10px] leading-[1.35] text-neutral-500">Search grounding is off for this task.</p>
          )}
        </>
      )}

      {settingsTab === "primary" && !isGeminiProvider && nodeData.selectedModel?.modelId && (
        <>
          {imagesPerRunField}
          <ModelParameters
            modelId={nodeData.selectedModel.modelId}
            provider={currentProvider}
            parameters={nodeData.parameters || {}}
            onParametersChange={handleParametersChange}
            onInputsLoaded={handleInputsLoaded}
            onParametersLoaded={handleParametersLoaded}
            hiddenParameters={hiddenParameters}
          />
        </>
      )}

      {settingsTab === "fallback" && nodeData.fallbackModel && (
        <ModelParameters
          modelId={nodeData.fallbackModel.modelId}
          provider={nodeData.fallbackModel.provider}
          parameters={nodeData.fallbackParameters || {}}
          onParametersChange={(p) => updateNodeData(id, { fallbackParameters: p })}
        />
      )}
    </>
  ) : undefined;

  return (
    <>
    <NodeShell
      id={id}
      selected={selected}
      isExecuting={isRunning}
      hasError={nodeData.status === "error" && !pendingTask}
      dataTutorial="generate-image-node"
      media={{ kind: "aspect", aspect: mediaAspect }}
      inputs={inputSockets}
      outputs={outputSockets}
      mediaClassName="group"
      gap={
        hasCarouselImages ? (
          <CarouselControls
            index={nodeData.selectedHistoryIndex || 0}
            count={(nodeData.imageHistory || []).length}
            onPrev={handleCarouselPrevious}
            onNext={handleCarouselNext}
            loading={isLoadingCarouselImage}
            noun="image"
          />
        ) : undefined
      }
      controls={
        <ControlsCard
          id={id}
          summary={{
            icon: <ProviderBadge provider={currentProvider} />,
            title: displayTitle,
            values: <SummaryValues items={summaryValues} />,
          }}
          expanded={isParamsExpanded}
          onToggle={handleToggleParams}
        >
          {settings}
        </ControlsCard>
      }
    >
      <div className="absolute inset-0" data-tutorial="generate-output-area">
        {nodeData.outputImage ? (
          <>
            <img
              src={adaptiveOutputImage ?? undefined}
              alt="Generated"
              className="absolute inset-0 w-full h-full object-cover"
              onLoad={(e) => {
                const img = e.currentTarget;
                if (img.naturalWidth > 0 && img.naturalHeight > 0 && nodeData.outputImage) {
                  setLoadedAspect({ src: nodeData.outputImage, aspect: img.naturalWidth / img.naturalHeight });
                }
              }}
            />
            {nodeData.__usedFallback && (
              <div
                className="absolute top-1 left-1 px-1.5 py-0.5 rounded bg-emerald-900/70 text-emerald-300 text-[9px] font-medium pointer-events-auto z-10"
                title={`Primary failed: ${nodeData.__primaryError ?? "unknown"}\nUsed fallback: ${nodeData.__fallbackModelUsed ?? ""}`}
              >
                Fallback used
              </div>
            )}
            {nodeData.runNote && nodeData.status !== "loading" && (
              <div
                role="status"
                data-testid="run-note"
                className="absolute bottom-1 left-1 right-1 px-1.5 py-0.5 rounded bg-amber-900/80 text-amber-200 text-[9px] leading-[1.35] line-clamp-2 pointer-events-auto z-10"
                title={nodeData.runNote}
              >
                {nodeData.runNote}
              </div>
            )}
            {nodeData.status === "loading" && <LoadingOverlay />}
            {nodeData.status === "error" && !pendingTask && <ErrorOverlay />}
            {isLoadingCarouselImage && <LoadingOverlay size={16} dim="light" />}
            <RunBatchChip batch={selectedHistoryItem?.batch} timestamp={selectedHistoryItem?.timestamp} />
            {pendingTask && <PendingTaskNotice task={pendingTask} onPickUp={() => resumeGeneration(id)} disabled={isRunning} />}
            <div className="absolute top-1 right-1 flex items-center gap-0.5 opacity-0 group-hover:opacity-100 focus-within:opacity-100 transition-opacity">
              <button
                onClick={() => downloadMedia(nodeData.outputImage!, "image").catch(() => {})}
                className="w-5 h-5 bg-neutral-900/80 hover:bg-neutral-700 rounded flex items-center justify-center text-neutral-400 hover:text-white transition-colors"
                title="Download image"
              >
                <Download size={12} strokeWidth={2} />
              </button>
              <button
                onClick={handleClearImage}
                className="w-5 h-5 bg-neutral-900/80 hover:bg-red-600/80 rounded flex items-center justify-center text-neutral-400 hover:text-white transition-colors"
                title="Clear image"
              >
                <X size={12} strokeWidth={2} />
              </button>
            </div>
          </>
        ) : pendingTask ? (
          <PendingTaskNotice task={pendingTask} onPickUp={() => resumeGeneration(id)} disabled={isRunning} />
        ) : nodeData.status === "loading" ? (
          <div className="absolute inset-0 flex items-center justify-center bg-neutral-900/40">
            <Spinner className="text-neutral-400" />
          </div>
        ) : nodeData.status === "error" ? (
          <ErrorMessage message={nodeData.error || "Failed"} />
        ) : (
          <EmptyState message="Run to generate" hint="Connect inputs and run" meta={estimatedCost ? `~${estimatedCost}${imagesPerRun > 1 ? ` for ${imagesPerRun} images` : ""}` : undefined} />
        )}
      </div>
    </NodeShell>

    {/* Model browse dialog */}
    {isBrowseDialogOpen && (
      <ModelSearchDialog
        isOpen={isBrowseDialogOpen}
        onClose={() => setIsBrowseDialogOpen(false)}
        onModelSelected={handleBrowseModelSelect}
        initialCapabilityFilter="image"
      />
    )}
    </>
  );
}

/**
 * @deprecated Use `GenerateImageNode` instead. This alias is kept for backward compatibility
 * with existing workflows but will be removed in a future version.
 */
export { GenerateImageNode as NanoBananaNode };
