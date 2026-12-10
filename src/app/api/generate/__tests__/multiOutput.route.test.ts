/**
 * Every provider branch of /api/generate (and the poll route) answers with ALL
 * image outputs of a run as `images`, `image` staying the first.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import { NextRequest } from "next/server";

const { replicate, fal, wavespeed, openai, comfySync, comfyFetch, kieFetch } = vi.hoisted(() => ({
  replicate: vi.fn(),
  fal: vi.fn(),
  wavespeed: vi.fn(),
  openai: vi.fn(),
  comfySync: vi.fn(),
  comfyFetch: vi.fn(),
  kieFetch: vi.fn(),
}));

vi.mock("../providers/replicate", () => ({ generateWithReplicate: replicate }));
vi.mock("../providers/fal", () => ({ generateWithFalQueue: fal, clearFalInputMappingCache: vi.fn() }));
vi.mock("../providers/wavespeed", () => ({ generateWithWaveSpeed: wavespeed }));
vi.mock("../providers/openai", () => ({ generateWithOpenAI: openai }));
vi.mock("../providers/comfy", () => ({
  COMFY_ROUTER_HEADER: "X-Comfy-Router-Key",
  resolveComfyRouterKey: (header: string | null) => header,
  comfyRunsSynchronously: () => true,
  runComfySynchronously: comfySync,
  submitComfyTask: vi.fn(),
  checkComfyTaskOnce: vi.fn().mockResolvedValue({ status: "completed" }),
  fetchComfyMediaResult: comfyFetch,
}));
vi.mock("../providers/kie", () => ({
  submitKieTask: vi.fn(),
  checkKieTaskOnce: vi.fn().mockResolvedValue({ status: "completed", data: {} }),
  fetchKieMediaResult: kieFetch,
  isVeoModel: () => false,
}));

import { POST } from "../route";
import { POST as POLL } from "../poll/route";
import { buildMediaResponse } from "../shared";

const img = (n: number) => ({ type: "image", data: `data:image/png;base64,IMG${n}` });
const three = { success: true, outputs: [img(1), img(2), img(3)] };
const expectedImages = ["data:image/png;base64,IMG1", "data:image/png;base64,IMG2", "data:image/png;base64,IMG3"];

function request(body: unknown, headers: Record<string, string> = {}): NextRequest {
  return { json: vi.fn().mockResolvedValue(body), headers: new Headers(headers) } as unknown as NextRequest;
}

const model = (provider: string) => ({ provider, modelId: "some/model", displayName: "Some Model" });

describe("buildMediaResponse", () => {
  it("returns every image in order, image being the first", async () => {
    const body = await buildMediaResponse([img(1), img(2)]).json();
    expect(body).toEqual({ success: true, image: "data:image/png;base64,IMG1", images: ["data:image/png;base64,IMG1", "data:image/png;base64,IMG2"], contentType: "image" });
  });

  it("a single output still answers with image, plus a one-entry images list", async () => {
    const body = await buildMediaResponse(img(1)).json();
    expect(body.image).toBe("data:image/png;base64,IMG1");
    expect(body.images).toEqual(["data:image/png;base64,IMG1"]);
  });

  it("falls back to an output's url, and skips empty outputs", async () => {
    const body = await buildMediaResponse([{ type: "image", data: "", url: "https://x/y.png" }, { type: "image", data: "" }, img(2)]).json();
    expect(body.images).toEqual(["https://x/y.png", "data:image/png;base64,IMG2"]);
    expect(body.image).toBe("https://x/y.png");
  });

  it("keeps generation metadata", async () => {
    const generation = { modelId: "gpt-image", parameters: {} };
    const body = await buildMediaResponse([img(1), img(2)], generation).json();
    expect(body.generation).toEqual(generation);
  });

  it("video, audio and 3d answers carry only the first output", async () => {
    const video = await buildMediaResponse([{ type: "video", data: "data:video/mp4;base64,A" }, { type: "video", data: "data:video/mp4;base64,B" }]).json();
    expect(video).toEqual({ success: true, video: "data:video/mp4;base64,A", contentType: "video" });
    const audio = await buildMediaResponse([{ type: "audio", data: "", url: "https://a/1.mp3" }, { type: "audio", data: "x" }]).json();
    expect(audio).toEqual({ success: true, audioUrl: "https://a/1.mp3", contentType: "audio" });
    const model3d = await buildMediaResponse([{ type: "3d", data: "", url: "https://m/1.glb" }]).json();
    expect(model3d).toEqual({ success: true, model3dUrl: "https://m/1.glb", contentType: "3d" });
  });
});

describe("/api/generate returns every image of the run", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    process.env.REPLICATE_API_KEY = "r";
    process.env.WAVESPEED_API_KEY = "w";
    process.env.OPENAI_API_KEY = "o";
  });

  const cases: Array<[string, ReturnType<typeof vi.fn>]> = [
    ["replicate", replicate],
    ["fal", fal],
    ["wavespeed", wavespeed],
    ["openai", openai],
  ];

  it.each(cases)("%s branch", async (provider, mock) => {
    mock.mockResolvedValue(three);
    const response = await POST(request({ prompt: "a cat", selectedModel: model(provider) }, { "X-Fal-API-Key": "f" }));
    const body = await response.json();
    expect(body.success).toBe(true);
    expect(body.images).toEqual(expectedImages);
    expect(body.image).toBe(expectedImages[0]);
  });

  it("openai keeps its generation metadata beside the images", async () => {
    const generation = { modelId: "gpt-image-1", parameters: { size: "1024x1024" } };
    openai.mockResolvedValue({ ...three, generation });
    const body = await (await POST(request({ prompt: "a cat", selectedModel: model("openai") }))).json();
    expect(body.generation).toEqual(generation);
    expect(body.images).toHaveLength(3);
  });

  it("comfy synchronous branch", async () => {
    comfySync.mockResolvedValue(three);
    const body = await (await POST(request({ prompt: "a cat", selectedModel: model("comfy") }, { "X-Comfy-Router-Key": "k" }))).json();
    expect(body.images).toEqual(expectedImages);
    expect(body.image).toBe(expectedImages[0]);
  });

  it("a video run still answers with the first video only", async () => {
    replicate.mockResolvedValue({ success: true, outputs: [{ type: "video", data: "data:video/mp4;base64,A" }, { type: "video", data: "data:video/mp4;base64,B" }] });
    const body = await (await POST(request({ prompt: "a cat", mediaType: "video", selectedModel: model("replicate") }))).json();
    expect(body.video).toBe("data:video/mp4;base64,A");
    expect(body.images).toBeUndefined();
  });
});

describe("/api/generate/poll returns every image of the run", () => {
  beforeEach(() => vi.clearAllMocks());

  it("comfy", async () => {
    comfyFetch.mockResolvedValue(three);
    const body = await (await POLL(request({ taskId: "t", provider: "comfy", modelId: "m", modelName: "M", mediaType: "image" }, { "X-Comfy-Router-Key": "k" }))).json();
    expect(body.images).toEqual(expectedImages);
    expect(body.image).toBe(expectedImages[0]);
  });

  it("kie", async () => {
    kieFetch.mockResolvedValue(three);
    const body = await (await POLL(request({ taskId: "t", provider: "kie", modelId: "m", modelName: "M", mediaType: "image" }, { "X-Kie-Key": "k" }))).json();
    expect(body.images).toEqual(expectedImages);
  });
});
