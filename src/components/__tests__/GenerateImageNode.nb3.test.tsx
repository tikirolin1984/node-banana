import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, waitFor, within } from "@testing-library/react";
import { GenerateImageNode } from "@/components/nodes/GenerateImageNode";
import { ReactFlowProvider } from "@xyflow/react";
import type { NanoBananaNodeData } from "@/types";
import { NB3_INPUT_SCHEMA } from "@/lib/providers/nanoBanana3";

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

global.fetch = vi.fn().mockResolvedValue({ ok: true, json: () => Promise.resolve({ models: [], success: true }) });

const NB3 = { provider: "gemini" as const, modelId: "nano-banana-3", displayName: "Nano Banana 3" };

const props = (data: Partial<NanoBananaNodeData> = {}) => ({
  id: "nb3-node",
  type: "nanoBanana" as const,
  data: {
    inputImages: [],
    inputPrompt: null,
    outputImage: null,
    aspectRatio: "1:1",
    resolution: "2K",
    model: "nano-banana-3",
    selectedModel: NB3,
    useGoogleSearch: false,
    useImageSearch: false,
    status: "idle",
    error: null,
    imageHistory: [],
    selectedHistoryIndex: 0,
    inputSchema: NB3_INPUT_SCHEMA,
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

beforeEach(() => {
  vi.clearAllMocks();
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

describe("Nano Banana 3 node settings", () => {
  it("shows model, task with its description, framing, search and the NB3 settings for the default task", () => {
    renderNode();
    for (const label of ["Model", "Task", "Aspect ratio", "Resolution", "Google Search", "Image Search", "Background", "Format", "Thinking"]) {
      expect(has(label), label).toBe(true);
    }
    expect(screen.getByTestId("nb3-task-hint").textContent).toMatch(/hard mask editing/);
  });

  it("names the Image and Mask sockets", () => {
    renderNode();
    expect(screen.getAllByText("Image").length).toBeGreaterThan(0);
    expect(screen.getByText("Mask")).toBeInTheDocument();
    expect(screen.getByText("Prompt")).toBeInTheDocument();
  });

  it("hides background, aspect ratio, search and thinking for upscale, and offers only 2K/4K/8K", () => {
    renderNode({ parameters: { task: "upscale" } });
    expect(has("Background")).toBe(false);
    expect(has("Aspect ratio")).toBe(false);
    expect(has("Google Search")).toBe(false);
    expect(has("Image Search")).toBe(false);
    expect(has("Thinking")).toBe(false);
    expect(has("Format")).toBe(true);
    expect(has("Resolution")).toBe(true);
    expect(screen.getByTestId("nb3-task-hint").textContent).toMatch(/No prompt needed/);
    fireEvent.click(screen.getAllByRole("combobox").find((el) => el.textContent === "2K")!);
    const options = within(screen.getByRole("listbox")).getAllByRole("option").map((o) => o.textContent);
    expect(options).toEqual(["2K", "4K", "8K"]);
  });

  it("generate offers 1K to 8K", () => {
    renderNode();
    fireEvent.click(screen.getAllByRole("combobox").find((el) => el.textContent === "2K")!);
    expect(within(screen.getByRole("listbox")).getAllByRole("option").map((o) => o.textContent)).toEqual(["1K", "2K", "4K", "8K"]);
  });

  it("recipes fix background and format; thinking shows the recipe's default", () => {
    renderNode({ parameters: { task: "object_segmentation" } });
    expect(has("Background")).toBe(false);
    expect(has("Format")).toBe(false);
    expect(has("Aspect ratio")).toBe(false);
    expect(has("Thinking")).toBe(true);
    expect(screen.getAllByRole("combobox").some((el) => el.textContent === "High")).toBe(true);
  });

  it("layered SVG keeps the aspect ratio but drops search, background and format", () => {
    renderNode({ parameters: { task: "svg_layering" }, useGoogleSearch: true });
    expect(has("Aspect ratio")).toBe(true);
    expect(has("Google Search")).toBe(false);
    expect(has("Background")).toBe(false);
    expect(has("Format")).toBe(false);
    expect(screen.getByText(/Search grounding is off for this task/)).toBeInTheDocument();
  });

  it("choosing Upscale writes the task and moves 1K to 2K", async () => {
    renderNode({ resolution: "1K" });
    fireEvent.click(screen.getAllByRole("combobox").find((el) => el.textContent === "Generate / edit")!);
    fireEvent.click(within(screen.getByRole("listbox")).getByText("Upscale"));
    await waitFor(() => expect(mockUpdateNodeData).toHaveBeenCalledWith("nb3-node", { parameters: { task: "upscale" }, resolution: "2K" }));
  });

  it("choosing a transparent background clears a JPEG format", async () => {
    renderNode({ parameters: { outputFormat: "jpeg" } });
    fireEvent.click(screen.getAllByRole("combobox").find((el) => el.textContent === "Auto" )!);
    fireEvent.click(within(screen.getByRole("listbox")).getByText("Transparent"));
    await waitFor(() =>
      expect(mockUpdateNodeData).toHaveBeenCalledWith("nb3-node", { parameters: { outputFormat: "auto", background: "transparent" } }),
    );
  });

  it("gives a node without a saved schema its Image/Mask sockets, and a legacy model none", async () => {
    renderNode({ inputSchema: undefined });
    await waitFor(() => expect(mockUpdateNodeData).toHaveBeenCalledWith("nb3-node", { inputSchema: NB3_INPUT_SCHEMA }));
    mockUpdateNodeData.mockClear();
    renderNode({ model: "nano-banana-pro", selectedModel: { provider: "gemini", modelId: "nano-banana-pro", displayName: "Nano Banana Pro" }, inputSchema: NB3_INPUT_SCHEMA });
    await waitFor(() => expect(mockUpdateNodeData).toHaveBeenCalledWith("nb3-node", { inputSchema: [] }));
  });

  it("other Gemini models show none of the NB3 settings", () => {
    renderNode({ model: "nano-banana-2.1", selectedModel: { provider: "gemini", modelId: "nano-banana-2.1", displayName: "Nano Banana 2.1" }, inputSchema: undefined });
    for (const label of ["Task", "Background", "Format", "Thinking"]) expect(has(label), label).toBe(false);
    expect(has("Aspect ratio")).toBe(true);
    expect(has("Google Search")).toBe(true);
  });
});
