// @vitest-environment node
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { generateWithReplicate } from "../replicate";
import type { GenerationInput } from "@/lib/providers/types";

const SVG = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="4" height="4"><rect width="4" height="4"/></svg>');
const GIF = Buffer.concat([Buffer.from("GIF89a"), Buffer.from([1, 0, 1, 0, 0x80, 0, 0, 0, 0, 0, 0x3b])]);
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]);
const WEBP = Buffer.concat([Buffer.from("RIFF"), Buffer.from([4, 0, 0, 0]), Buffer.from("WEBPVP8 ")]);

const makeInput = (id = "openai/gpt-image-2.6-flare"): GenerationInput => ({
  model: { id, name: "GPT Image 2.6 Flare", description: null, provider: "replicate", capabilities: ["text-to-image"] },
  prompt: "a lantern", images: [], parameters: {},
});

/** Replicate: model lookup, an instantly succeeded prediction with these output URLs, and media at each URL. */
function replicateFetch(outputs: unknown, media: Record<string, { body: Buffer; type?: string; status?: number }>) {
  return vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    const href = String(url instanceof Request ? url.url : url);
    if (href.includes("/predictions") && init?.method === "POST") return new Response(JSON.stringify({ id: "p1", status: "succeeded", output: outputs }), { status: 201 });
    if (href.includes("/models/")) return new Response(JSON.stringify({ latest_version: { id: "v1", openapi_schema: { components: { schemas: { Input: { properties: { prompt: { type: "string" } } } } } } } }), { status: 200 });
    const file = media[href];
    if (file) return new Response(new Uint8Array(file.body), { status: file.status ?? 200, headers: file.type ? { "content-type": file.type } : {} });
    return new Response("nope", { status: 404 });
  });
}

describe("Replicate image outputs", () => {
  beforeEach(() => { vi.spyOn(console, "log").mockImplementation(() => {}); vi.spyOn(console, "warn").mockImplementation(() => {}); });
  afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

  it("returns every output of a multi-image run, in order, each with its own type", async () => {
    const urls = Array.from({ length: 10 }, (_, i) => `https://replicate.delivery/p/out-${i}.webp`);
    vi.stubGlobal("fetch", replicateFetch(urls, Object.fromEntries(urls.map(u => [u, { body: WEBP, type: "image/webp" }]))));
    const result = await generateWithReplicate("r", "key", makeInput());
    expect(result.success).toBe(true);
    expect(result.outputs).toHaveLength(10);
    expect(result.outputs!.map(o => o.url)).toEqual(urls);
    expect(result.outputs!.every(o => o.type === "image" && o.data === `data:image/webp;base64,${WEBP.toString("base64")}`)).toBe(true);
  });

  it("keeps SVG and GIF labelled as such, whatever generic header the CDN sends", async () => {
    const media = {
      "https://replicate.delivery/p/a.svg": { body: SVG, type: "image/svg+xml" },
      "https://replicate.delivery/p/b.svg": { body: SVG, type: "application/octet-stream" },
      "https://replicate.delivery/p/c.svg": { body: SVG, type: "text/xml; charset=utf-8" },
      "https://replicate.delivery/p/d.gif": { body: GIF, type: "image/gif" },
      "https://replicate.delivery/p/e.gif": { body: GIF, type: "binary/octet-stream" },
      "https://replicate.delivery/p/f.gif": { body: GIF, type: "image/png" },
      "https://replicate.delivery/p/g.gif": { body: GIF },
    };
    vi.stubGlobal("fetch", replicateFetch(Object.keys(media), media));
    const result = await generateWithReplicate("r", "key", makeInput());
    expect(result.outputs!.map(o => o.data.slice(0, o.data.indexOf(";")))).toEqual([
      "data:image/svg+xml", "data:image/svg+xml", "data:image/svg+xml", "data:image/gif", "data:image/gif", "data:image/gif", "data:image/gif",
    ]);
    expect(Buffer.from(result.outputs![0].data.split(",")[1], "base64").equals(SVG)).toBe(true);
    expect(Buffer.from(result.outputs![3].data.split(",")[1], "base64").equals(GIF)).toBe(true);
  });

  it("falls back to the URL's extension when neither the header nor the bytes say, and to PNG with nothing at all", async () => {
    const media = {
      "https://replicate.delivery/p/x.svg?sig=1": { body: Buffer.from("not recognisable"), type: "application/octet-stream" },
      "https://replicate.delivery/p/y": { body: Buffer.from("not recognisable") },
      "https://replicate.delivery/p/z.png": { body: Buffer.from("fake"), type: "image/png" },
    };
    vi.stubGlobal("fetch", replicateFetch(Object.keys(media), media));
    const result = await generateWithReplicate("r", "key", makeInput());
    expect(result.outputs!.map(o => o.data.slice(0, o.data.indexOf(";")))).toEqual(["data:image/svg+xml", "data:image/png", "data:image/png"]);
  });

  it("returns a single string output as before, and accepts a PNG whose header is right", async () => {
    const url = "https://replicate.delivery/p/one.png";
    vi.stubGlobal("fetch", replicateFetch(url, { [url]: { body: PNG, type: "image/png" } }));
    const result = await generateWithReplicate("r", "key", makeInput());
    expect(result).toEqual({ success: true, outputs: [{ type: "image", data: `data:image/png;base64,${PNG.toString("base64")}`, url }] });
  });

  it("fails when the first output cannot be fetched, but keeps the rest when only a later one fails", async () => {
    const [a, b, c] = ["a", "b", "c"].map(n => `https://replicate.delivery/p/${n}.png`);
    vi.stubGlobal("fetch", replicateFetch([a, b, c], { [a]: { body: PNG, type: "image/png" }, [b]: { body: PNG, status: 500 }, [c]: { body: PNG, type: "image/png" } }));
    const partial = await generateWithReplicate("r", "key", makeInput());
    expect(partial.outputs!.map(o => o.url)).toEqual([a, c]);
    vi.stubGlobal("fetch", replicateFetch([a, b], { [a]: { body: PNG, status: 404 }, [b]: { body: PNG, type: "image/png" } }));
    expect(await generateWithReplicate("r", "key", makeInput())).toEqual({ success: false, error: "Failed to fetch output: 404" });
  });

  it("rejects an output URL that fails validation before fetching any of them", async () => {
    const ok = "https://replicate.delivery/p/a.png";
    const fetchMock = replicateFetch([ok, "http://169.254.169.254/latest"], { [ok]: { body: PNG, type: "image/png" } });
    vi.stubGlobal("fetch", fetchMock);
    const result = await generateWithReplicate("r", "key", makeInput());
    expect(result.success).toBe(false);
    expect(result.error).toContain("Invalid media URL");
    expect(fetchMock.mock.calls.some(call => String(call[0]).includes("/p/a.png"))).toBe(false);
  });
});
