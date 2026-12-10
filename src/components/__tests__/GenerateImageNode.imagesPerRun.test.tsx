import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import { GenerateImageNode } from "@/components/nodes/GenerateImageNode";
import { ReactFlowProvider } from "@xyflow/react";
import type { NanoBananaNodeData } from "@/types";
import { NB3_INPUT_SCHEMA } from "@/lib/providers/nanoBanana3";
import { openAIGptImageParameters } from "@/lib/providers/openaiImages";

vi.mock("@/utils/deduplicatedFetch", () => ({
  deduplicatedFetch: (...args: Parameters<typeof fetch>) => fetch(...args),
  clearFetchCache: vi.fn(),
}));

const mockUpdateNodeData = vi.fn();
const mockUseWorkflowStore = vi.fn();

vi.mock("@/store/workflowStore", () => ({
  useWorkflowStore: (selector?: (state: unknown) => unknown) => (selector ? mockUseWorkflowStore(selector) : mockUseWorkflowStore((s: unknown) => s)),
  useProviderApiKeys: () => ({ replicateApiKey: "", falApiKey: "", kieApiKey: "", wavespeedApiKey: "", replicateEnabled: false, kieEnabled: false }),
  saveNanoBananaDefaults: vi.fn(),
}));

vi.mock("@xyflow/react", async () => {
  const actual = await vi.importActual("@xyflow/react");
  return { ...actual, useReactFlow: () => ({ getNodes: vi.fn(() => []), setNodes: vi.fn(), screenToFlowPosition: (pos: unknown) => pos }) };
});
vi.mock("@/components/Toast", () => ({ useToast: { getState: () => ({ show: vi.fn() }) } }));
vi.mock("react-dom", async () => {
  const actual = await vi.importActual("react-dom");
  return { ...actual, createPortal: (node: React.ReactNode) => node };
});

const FAL_SCHEMA = {
  parameters: [
    { name: "image_size", type: "string", enum: ["square", "landscape_4_3"], default: "square" },
    { name: "num_images", type: "integer", minimum: 1, maximum: 4, default: 1, description: "How many images" },
  ],
  inputs: [],
};

function mockFetch(schema: unknown = FAL_SCHEMA) {
  global.fetch = vi.fn(async (url: string | URL | Request) => {
    const text = String(url);
    return { ok: true, json: async () => (text.includes("/api/models/") ? schema : { models: [], success: true }) } as Response;
  }) as typeof fetch;
}

const props = (data: Partial<NanoBananaNodeData> = {}) => ({
  id: "gen-node",
  type: "nanoBanana" as const,
  data: {
    inputImages: [],
    inputPrompt: null,
    outputImage: null,
    aspectRatio: "1:1",
    resolution: "1K",
    model: "nano-banana-pro",
    selectedModel: { provider: "gemini", modelId: "nano-banana-pro", displayName: "Nano Banana Pro" },
    useGoogleSearch: false,
    useImageSearch: false,
    status: "idle",
    error: null,
    imageHistory: [],
    selectedHistoryIndex: 0,
    parameters: {},
    ...data,
  } as NanoBananaNodeData,
  selected: false,
  dragging: false,
  zIndex: 0,
  selectable: true,
  deletable: true,
  draggable: true,
  isConnectable: true,
  positionAbsoluteX: 0,
  positionAbsoluteY: 0,
});

const renderNode = (data: Partial<NanoBananaNodeData> = {}) =>
  render(
    <ReactFlowProvider>
      <GenerateImageNode {...props(data)} />
    </ReactFlowProvider>,
  );

const has = (text: string) => screen.queryByText(text) !== null;
const hint = () => screen.getByText("Images per run").getAttribute("title") ?? "";
const field = () => screen.getByLabelText("Images per run") as HTMLInputElement;

const FAL = { provider: "fal" as const, modelId: "fal-ai/flux/dev", displayName: "Flux Dev" };
const OPENAI = { provider: "openai" as const, modelId: "gpt-image-2.6-flare", displayName: "GPT Image 2.6 Flare" };
const NB3 = { provider: "gemini" as const, modelId: "nano-banana-3", displayName: "Nano Banana 3" };

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  mockFetch();
  mockUseWorkflowStore.mockImplementation((selector) =>
    selector({
      updateNodeData: mockUpdateNodeData,
      regenerateNode: vi.fn(),
      addNode: vi.fn(),
      incrementModalCount: vi.fn(),
      decrementModalCount: vi.fn(),
      providerSettings: {},
      generationsPath: null,
      isRunning: false,
      currentNodeIds: [],
      groups: {},
      nodes: [],
      edges: [],
      recentModels: [],
      trackModelUsage: vi.fn(),
    }),
  );
});
afterEach(() => vi.restoreAllMocks());

describe("Images per run on the Generate Image node", () => {
  it("is shown for a Gemini model, starts at 1 and explains the several requests", () => {
    renderNode();
    expect(field().value).toBe("1");
    expect(hint()).toMatch(/N requests at once/);
    expect(field().max).toBe("10");
  });

  it("stores the number typed, within 1 to 10", () => {
    renderNode();
    fireEvent.focus(field());
    fireEvent.change(field(), { target: { value: "4" } });
    fireEvent.blur(field());
    expect(mockUpdateNodeData).toHaveBeenCalledWith("gen-node", { imagesPerRun: 4 });
    fireEvent.focus(field());
    fireEvent.change(field(), { target: { value: "25" } });
    fireEvent.blur(field());
    expect(mockUpdateNodeData).toHaveBeenLastCalledWith("gen-node", { imagesPerRun: 10 });
  });

  it("shows the stored value and an estimated cost times N", () => {
    renderNode({ imagesPerRun: 3 });
    expect(field().value).toBe("3");
    // one image of the default model costs the same as `calculateGenerationCost`; the card says "for 3 images"
    expect(screen.getByText(/for 3 images/)).toBeInTheDocument();
  });

  it("is hidden for Nano Banana 3 tasks that return their own set, shown for generate", () => {
    renderNode({ selectedModel: NB3, model: "nano-banana-3", inputSchema: NB3_INPUT_SCHEMA, parameters: { task: "upscale" } });
    expect(has("Images per run")).toBe(false);
    document.body.innerHTML = "";
    renderNode({ selectedModel: NB3, model: "nano-banana-3", inputSchema: NB3_INPUT_SCHEMA, parameters: { task: "generate" } });
    expect(has("Images per run")).toBe(true);
  });

  it("is shown for OpenAI (native n, not a listed setting) and hidden for SVG output", async () => {
    mockFetch({ parameters: openAIGptImageParameters("gpt-image-2.6-flare"), inputs: [] });
    renderNode({ selectedModel: OPENAI, parameters: { output_format: "png" } });
    expect(field()).toBeInTheDocument();
    expect(hint()).toMatch(/one request/i);
    // OpenAI's own settings list never offers n, so there is no second control
    await waitFor(() => expect(has("Quality")).toBe(true));
    expect(screen.queryAllByText(/^N$/i)).toHaveLength(0);
    document.body.innerHTML = "";
    renderNode({ selectedModel: OPENAI, parameters: { output_format: "svg" } });
    expect(has("Images per run")).toBe(false);
  });

  it("reads the model's own count setting from its schema and remembers its name", async () => {
    renderNode({ selectedModel: FAL, parameters: { image_size: "square", num_images: 1 } });
    await waitFor(() => expect(has("Image Size")).toBe(true));
    await waitFor(() => expect(mockUpdateNodeData).toHaveBeenCalledWith("gen-node", { imageCountParam: { name: "num_images", min: 1, max: 4 } }));
  });

  it("replaces that setting: one control, the schema's field is not listed a second time", async () => {
    renderNode({ selectedModel: FAL, parameters: { image_size: "square", num_images: 1 }, imageCountParam: { name: "num_images", min: 1, max: 4 } });
    await waitFor(() => expect(has("Image Size")).toBe(true));
    expect(has("Num Images")).toBe(false);
    expect(screen.getAllByText("Images per run")).toHaveLength(1);
    expect(hint()).toMatch(/one request/i);
    // fal can be asked again for the rest, so the control still goes to 10
    expect(field().max).toBe("10");
    expect(mockUpdateNodeData).not.toHaveBeenCalled();
  });

  it("still lists the schema's count setting while the node has not read it (nothing is hidden by guesswork)", async () => {
    renderNode({ selectedModel: FAL, parameters: {} });
    await waitFor(() => expect(has("Num Images")).toBe(true));
  });

  it("falls back to several requests for a model whose schema has no count, and keeps its other settings", async () => {
    mockFetch({ parameters: [{ name: "image_size", type: "string", enum: ["square"], default: "square" }], inputs: [] });
    renderNode({ selectedModel: FAL, parameters: {} });
    await waitFor(() => expect(has("Image Size")).toBe(true));
    expect(hint()).toMatch(/N requests at once/);
    expect(mockUpdateNodeData).not.toHaveBeenCalledWith("gen-node", expect.objectContaining({ imageCountParam: expect.anything() }));
  });

  it("is hidden for a polled provider's model with no count setting", async () => {
    mockFetch({ parameters: [{ name: "aspect_ratio", type: "string", enum: ["1:1"], default: "1:1" }], inputs: [] });
    renderNode({ selectedModel: { provider: "kie", modelId: "flux-2/pro-text-to-image", displayName: "Flux 2" } });
    await waitFor(() => expect(has("Aspect Ratio")).toBe(true));
    expect(has("Images per run")).toBe(false);
  });

  it("shows the note of a run that lost some images", () => {
    renderNode({ outputImage: "data:image/png;base64,AAAA", outputImages: ["data:image/png;base64,AAAA", "data:image/png;base64,BBBB"], status: "complete", runNote: "2 of 4 images succeeded: Overloaded" });
    expect(screen.getByTestId("run-note").textContent).toBe("2 of 4 images succeeded: Overloaded");
  });
});
