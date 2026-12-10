// @vitest-environment node
/**
 * fal, WaveSpeed and Kie used to keep only the first of several images an
 * answer listed. With "Images per run" a request can ask for several, so
 * every image is returned (first = the run's, the rest follow), up to 16.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { generateWithFalQueue, clearFalInputMappingCache } from "../fal";
import { generateWithWaveSpeed } from "../wavespeed";
import { fetchKieMediaResult } from "../kie";
import { MAX_OUTPUTS, fetchMoreImages, outputContentType } from "../imageOutputs";
import type { GenerationInput } from "@/lib/providers/types";

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]);
const GIF = Buffer.concat([Buffer.from("GIF89a"), Buffer.from([1, 0, 1, 0, 0x80, 0, 0, 0, 0, 0, 0x3b])]);
const SVG = Buffer.from('<?xml version="1.0"?><svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 8 8"><rect width="8" height="8"/></svg>');

type Route = (url: string, init?: RequestInit) => Response | undefined;
const fetchMock = vi.fn();
const media = (bytes: Buffer, type: string | null = "image/png") => new Response(new Uint8Array(bytes), { status: 200, headers: type ? { "content-type": type } : {} });

function route(...routes: Route[]) {
  fetchMock.mockImplementation(async (url: string | URL | Request, init?: RequestInit) => {
    const text = typeof url === "string" ? url : url instanceof URL ? url.toString() : url.url;
    for (const handler of routes) {
      const response = handler(text, init);
      if (response) return response;
    }
    return new Response("Not Found", { status: 404 });
  });
}

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  clearFalInputMappingCache();
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

const model = (provider: "fal" | "wavespeed" | "kie", capabilities: string[] = ["text-to-image"]) =>
  ({ id: `${provider}/model`, name: "Test Model", description: null, provider, capabilities }) as unknown as GenerationInput["model"];

describe("fal: every image of a result", () => {
  const input = (): GenerationInput => ({ model: { ...model("fal"), id: "fal-ai/test-model" }, prompt: "a cat", images: [], parameters: { num_images: 3 } });
  const queue = (result: unknown): Route[] => [
    (url, init) => (url.includes("queue.fal.run/fal-ai/test-model") && init?.method === "POST" && !url.includes("/requests/")
      ? new Response(JSON.stringify({ request_id: "r1", status_url: "https://queue.fal.run/fal-ai/test-model/requests/r1/status", response_url: "https://queue.fal.run/fal-ai/test-model/requests/r1" })) : undefined),
    url => (url.endsWith("/requests/r1/status") ? new Response(JSON.stringify({ status: "COMPLETED" })) : undefined),
    url => (url.endsWith("/requests/r1") ? new Response(JSON.stringify(result)) : undefined),
  ];

  it("returns all listed images in order, with the type the bytes have", async () => {
    route(
      ...queue({ images: [{ url: "https://cdn.fal.ai/a.png" }, { url: "https://cdn.fal.ai/b.gif" }, { url: "https://cdn.fal.ai/c.svg" }] }),
      url => (url.endsWith("a.png") ? media(PNG) : undefined),
      // header says PNG, bytes say GIF; no header at all for the SVG
      url => (url.endsWith("b.gif") ? media(GIF, "image/png") : undefined),
      url => (url.endsWith("c.svg") ? media(SVG, null) : undefined),
    );
    const result = await generateWithFalQueue("t", "key", input());
    expect(result.success).toBe(true);
    expect(result.outputs?.map(output => [output.type, output.url, output.data.slice(0, 18)])).toEqual([
      ["image", "https://cdn.fal.ai/a.png", "data:image/png;bas"],
      ["image", "https://cdn.fal.ai/b.gif", "data:image/gif;bas"],
      ["image", "https://cdn.fal.ai/c.svg", "data:image/svg+xml"],
    ]);
  });

  it("leaves out an extra image that cannot be fetched, but keeps the run", async () => {
    route(
      ...queue({ images: [{ url: "https://cdn.fal.ai/a.png" }, { url: "https://cdn.fal.ai/gone.png" }, { url: "http://127.0.0.1/internal.png" }, { url: "https://cdn.fal.ai/d.png" }] }),
      url => (url.endsWith("gone.png") ? new Response("no", { status: 404 }) : undefined),
      url => (url.endsWith("a.png") || url.endsWith("d.png") ? media(PNG) : undefined),
    );
    const result = await generateWithFalQueue("t", "key", input());
    expect(result.outputs?.map(output => output.url)).toEqual(["https://cdn.fal.ai/a.png", "https://cdn.fal.ai/d.png"]);
    // The SSRF check applies to every image, not only the first
    expect(fetchMock.mock.calls.some(call => String(call[0]).includes("127.0.0.1"))).toBe(false);
  });

  it("fails the run when the first image cannot be fetched (it decides the run)", async () => {
    route(
      ...queue({ images: [{ url: "https://cdn.fal.ai/a.png" }, { url: "https://cdn.fal.ai/b.png" }] }),
      url => (url.endsWith("a.png") ? new Response("no", { status: 500 }) : undefined),
      url => (url.endsWith("b.png") ? media(PNG) : undefined),
    );
    expect(await generateWithFalQueue("t", "key", input())).toMatchObject({ success: false, error: "Failed to fetch output: 500" });
  });

  it("keeps a one-image result, and a video result, as one output", async () => {
    route(...queue({ images: [{ url: "https://cdn.fal.ai/a.png" }] }), url => (url.endsWith("a.png") ? media(PNG) : undefined));
    expect((await generateWithFalQueue("t", "key", input())).outputs).toHaveLength(1);

    route(...queue({ video: { url: "https://cdn.fal.ai/v.mp4" }, images: [{ url: "https://cdn.fal.ai/a.png" }] }), url => (url.endsWith("v.mp4") ? media(Buffer.from("video"), "video/mp4") : undefined));
    const video = await generateWithFalQueue("t", "key", { ...input(), model: { ...model("fal", ["text-to-video"]), id: "fal-ai/test-model" } });
    expect(video.outputs).toHaveLength(1);
    expect(video.outputs?.[0].type).toBe("video");
  });
});

describe("WaveSpeed: every image of a result", () => {
  const input = (): GenerationInput => ({ model: { ...model("wavespeed"), id: "wavespeed-ai/test" }, prompt: "a cat", images: [], parameters: { num_images: 2 } });
  const task = (outputs: unknown[]): Route[] => [
    (url, init) => (url === "https://api.wavespeed.ai/api/v3/wavespeed-ai/test" && init?.method === "POST"
      ? new Response(JSON.stringify({ data: { id: "w1", urls: { get: "https://api.wavespeed.ai/api/v3/predictions/w1/result" } } })) : undefined),
    url => (url.endsWith("/predictions/w1/result") ? new Response(JSON.stringify({ data: { status: "completed", outputs } })) : undefined),
  ];

  async function run(outputs: unknown[], extra: Route[], request = input()) {
    vi.useFakeTimers();
    route(...task(outputs), ...extra);
    const pending = generateWithWaveSpeed("t", "key", request);
    await vi.advanceTimersByTimeAsync(2000);
    return pending;
  }

  it("returns all outputs of a completed task, de-duplicated and in order", async () => {
    const result = await run(
      ["https://cdn.wavespeed.ai/1.png", "https://cdn.wavespeed.ai/2.png", "https://cdn.wavespeed.ai/1.png", "https://cdn.wavespeed.ai/3.png"],
      [url => (url.startsWith("https://cdn.wavespeed.ai/") ? media(PNG) : undefined)],
    );
    expect(result.outputs?.map(output => output.url)).toEqual(["https://cdn.wavespeed.ai/1.png", "https://cdn.wavespeed.ai/2.png", "https://cdn.wavespeed.ai/3.png"]);
    expect(JSON.parse(fetchMock.mock.calls[0][1].body).num_images).toBe(2);
  });

  it("caps a runaway list at the run's limit", async () => {
    const urls = Array.from({ length: 30 }, (_, i) => `https://cdn.wavespeed.ai/${i}.png`);
    const result = await run(urls, [url => (url.startsWith("https://cdn.wavespeed.ai/") ? media(PNG) : undefined)]);
    expect(result.outputs).toHaveLength(MAX_OUTPUTS);
    expect(result.outputs?.[15].url).toBe("https://cdn.wavespeed.ai/15.png");
  });

  it("does not widen a video model's answer", async () => {
    const result = await run(
      ["https://cdn.wavespeed.ai/1.mp4", "https://cdn.wavespeed.ai/2.mp4"],
      [url => (url.startsWith("https://cdn.wavespeed.ai/") ? media(Buffer.from("v"), "video/mp4") : undefined)],
      { ...input(), model: { ...model("wavespeed", ["text-to-video"]), id: "wavespeed-ai/test" } },
    );
    expect(result.outputs).toHaveLength(1);
  });
});

describe("Kie: every image of a task", () => {
  const info = (resultUrls: string[], capabilities = ["text-to-image"]) => ({ pollData: { resultJson: JSON.stringify({ resultUrls }) }, isVeo: false, modelName: "Imagen", capabilities });

  it("returns every URL of resultUrls in order", async () => {
    route(url => (url.startsWith("https://tempfile.kie.ai/") ? media(url.endsWith("2.jpg") ? Buffer.from([0xff, 0xd8, 0xff, 0xe0]) : PNG, url.endsWith("2.jpg") ? "image/jpeg" : "image/png") : undefined));
    const result = await fetchKieMediaResult("t", info(["https://tempfile.kie.ai/1.png", "https://tempfile.kie.ai/2.jpg", "https://tempfile.kie.ai/3.png"]));
    expect(result.outputs?.map(output => [output.url, output.data.split(",")[0]])).toEqual([
      ["https://tempfile.kie.ai/1.png", "data:image/png;base64"],
      ["https://tempfile.kie.ai/2.jpg", "data:image/jpeg;base64"],
      ["https://tempfile.kie.ai/3.png", "data:image/png;base64"],
    ]);
  });

  it("keeps one output for a video task and for a one-URL task", async () => {
    route(url => (url.endsWith(".mp4") ? media(Buffer.from("v"), "video/mp4") : url.startsWith("https://tempfile.kie.ai/") ? media(PNG) : undefined));
    expect((await fetchKieMediaResult("t", info(["https://tempfile.kie.ai/1.mp4", "https://tempfile.kie.ai/2.mp4"], ["text-to-video"]))).outputs).toHaveLength(1);
    expect((await fetchKieMediaResult("t", info(["https://tempfile.kie.ai/1.png"]))).outputs).toHaveLength(1);
  });
});

describe("shared image output helpers", () => {
  it("skips non-images among the extras", async () => {
    route(url => (url.endsWith("b.mp4") ? media(Buffer.from("v"), "video/mp4") : media(PNG)));
    const more = await fetchMoreImages("t", ["https://cdn.example.com/a.png", "https://cdn.example.com/b.mp4", "https://cdn.example.com/c.png"]);
    expect(more.map(output => output.url)).toEqual(["https://cdn.example.com/c.png"]);
  });

  it("types an output by its bytes when the header is generic", () => {
    expect(outputContentType("application/octet-stream", GIF, "https://x/y")).toBe("image/gif");
    expect(outputContentType(null, new Uint8Array([1, 2, 3]), "https://x/y.webp")).toBe("image/webp");
    expect(outputContentType(null, new Uint8Array([1, 2, 3]), "https://x/y")).toBe("image/png");
  });
});
