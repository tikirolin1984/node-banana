// @vitest-environment node
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { listModels, type ListModelsResult, type ListModelsSuccess } from "../registry";
import { getModelSchema } from "../schema";
import { CATALOG_DIR_ENV, catalogRefreshInFlight, resetCatalog } from "../catalog";
import { OPENAI_CURATED_MODELS, deriveOpenAIModel, imageModelIdsFromList, isOpenAIImageModelId, mergeOpenAIModels } from "../openaiCatalog";

const mockFetch = vi.fn();
let catalogDir: string;

const ok = (body: unknown) => ({ ok: true, status: 200, json: () => Promise.resolve(body), text: () => Promise.resolve(JSON.stringify(body)) });
const failure = (status: number, message: string) => ({ ok: false, status, json: () => Promise.resolve({ error: { message } }), text: () => Promise.resolve(JSON.stringify({ error: { message } })) });
const list = (...ids: string[]) => ok({ object: "list", data: ids.map(id => ({ id, object: "model" })) });
const expectOk = (result: ListModelsResult): ListModelsSuccess => {
  if (!result.ok) throw new Error(`expected ok, got ${result.status}: ${result.error}`);
  return result;
};
const openaiCalls = () => mockFetch.mock.calls.filter(call => String(call[0]) === "https://api.openai.com/v1/models");

beforeEach(() => {
  mockFetch.mockReset();
  vi.stubGlobal("fetch", mockFetch);
  catalogDir = fs.mkdtempSync(path.join(os.tmpdir(), "nb-openai-"));
  process.env[CATALOG_DIR_ENV] = catalogDir;
  resetCatalog();
  vi.spyOn(console, "warn").mockImplementation(() => {});
});

afterEach(() => {
  resetCatalog();
  delete process.env[CATALOG_DIR_ENV];
  fs.rmSync(catalogDir, { recursive: true, force: true });
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("OpenAI model discovery helpers", () => {
  it("keeps image model ids only", () => {
    for (const id of ["gpt-image-1", "gpt-image-2.6-flare", "chatgpt-image-latest"]) expect(isOpenAIImageModelId(id)).toBe(true);
    for (const id of ["gpt-4o", "dall-e-3", "text-embedding-3-small", "sora-2", "my-gpt-image-1"]) expect(isOpenAIImageModelId(id)).toBe(false);
  });

  it("drops dated snapshots when the alias is listed or curated, keeps them otherwise", () => {
    const body = { data: [
      { id: "gpt-image-2.7-sunburst" }, { id: "gpt-image-2.7-sunburst-2027-01-02" },
      { id: "gpt-image-1-mini-2025-10-06" },
      { id: "gpt-image-2.6-flare-2026-12-01" },
      { id: "gpt-4o" }, { id: "gpt-image-1" }, { id: "gpt-image-1-2025-04-23" },
    ] };
    expect(imageModelIdsFromList(body, OPENAI_CURATED_MODELS.map(m => m.id))).toEqual(["gpt-image-2.7-sunburst", "gpt-image-1-mini-2025-10-06", "gpt-image-1"]);
  });

  it("rejects a body that is not a model list", () => {
    expect(() => imageModelIdsFromList({ error: "x" })).toThrow("unexpected model list");
  });

  it("derives a GPT Image 2.x name and a generic one for other image models", () => {
    expect(deriveOpenAIModel("gpt-image-2.7-sunburst")).toMatchObject({ name: "GPT Image 2.7 Sunburst", provider: "openai" });
    expect(deriveOpenAIModel("gpt-image-1-mini")).toMatchObject({ name: "GPT Image 1 Mini", capabilities: ["text-to-image", "image-to-image"] });
    expect(deriveOpenAIModel("gpt-image-1.5").name).toBe("GPT Image 1.5");
    expect(deriveOpenAIModel("chatgpt-image-latest").name).toBe("ChatGPT Image Latest");
    expect(deriveOpenAIModel("gpt-image-1-mini-2025-10-06").name).toBe("GPT Image 1 Mini (2025-10-06)");
  });

  it("lets curated entries win and appends the rest, newest first", () => {
    const renamed = { ...deriveOpenAIModel("gpt-image-1"), name: "From OpenAI" };
    const merged = mergeOpenAIModels(OPENAI_CURATED_MODELS, [renamed, deriveOpenAIModel("gpt-image-2.7-flare"), deriveOpenAIModel("gpt-image-2.8-flare")]);
    expect(merged.find(m => m.id === "gpt-image-1")?.name).toBe("GPT Image 1");
    expect(merged.slice(0, OPENAI_CURATED_MODELS.length)).toEqual(OPENAI_CURATED_MODELS);
    expect(merged.slice(OPENAI_CURATED_MODELS.length).map(m => m.id)).toEqual(["gpt-image-2.8-flare", "gpt-image-2.7-flare"]);
  });
});

describe("OpenAI discovery through listModels", () => {
  it("asks /v1/models with the key and merges new image models into the curated list", async () => {
    mockFetch.mockResolvedValue(list("gpt-image-2.7-sunburst", "gpt-image-2.7-sunburst-2027-01-02", "gpt-image-1-mini", "gpt-4o", "gpt-image-2.6-flare"));
    const result = expectOk(await listModels({ provider: "openai" }, { openai: "sk-live" }));
    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(mockFetch.mock.calls[0][0]).toBe("https://api.openai.com/v1/models");
    expect(mockFetch.mock.calls[0][1].headers).toEqual({ Authorization: "Bearer sk-live" });
    const ids = result.models.map(m => m.id);
    expect(ids).toEqual(expect.arrayContaining([...OPENAI_CURATED_MODELS.map(m => m.id), "gpt-image-2.7-sunburst", "gpt-image-1-mini"]));
    expect(ids).not.toContain("gpt-4o");
    expect(ids).not.toContain("gpt-image-2.7-sunburst-2027-01-02");
    expect(ids.filter(id => id === "gpt-image-2.6-flare")).toHaveLength(1);
    expect(result.models.find(m => m.id === "gpt-image-2.7-sunburst")?.name).toBe("GPT Image 2.7 Sunburst");
    expect(result.models.find(m => m.id === "gpt-image-2.6-flare")?.name).toBe("GPT Image 2.6 Flare");
    expect(result.providers.openai).toMatchObject({ success: true, count: result.models.length, cached: false });
    expect(result.providers.openai.error).toBeUndefined();
    expect(result.cached).toBe(false);
  });

  it("gives a discovered 2.x release the 2.6 settings and other image models the generic ones", async () => {
    const sunburst = await getModelSchema("openai", "gpt-image-2.7-sunburst", {});
    expect(sunburst.ok && sunburst.parameters.map(p => p.name)).toEqual(expect.arrayContaining(["complexity", "frame_count", "svg_model"]));
    const mini = await getModelSchema("openai", "gpt-image-1-mini", {});
    expect(mini.ok && mini.parameters.map(p => p.name)).toEqual(["size", "quality", "background"]);
    const chat = await getModelSchema("openai", "chatgpt-image-latest", {});
    expect(chat.ok && chat.parameters.map(p => p.name)).toEqual(["size", "quality", "background"]);
    const unknown = await getModelSchema("openai", "whisper-1", {});
    expect(unknown.ok && unknown.parameters).toEqual([]);
  });

  it("serves a stored discovery without asking again, and refresh=true asks again", async () => {
    mockFetch.mockResolvedValue(list("gpt-image-2.7-flare"));
    await listModels({ provider: "openai" }, { openai: "k" });
    const second = expectOk(await listModels({ provider: "openai" }, { openai: "k" }));
    expect(openaiCalls()).toHaveLength(1);
    expect(second.providers.openai).toMatchObject({ cached: true, stale: false });
    expect(second.models.map(m => m.id)).toContain("gpt-image-2.7-flare");

    mockFetch.mockResolvedValue(list("gpt-image-2.8-flare"));
    const refreshed = expectOk(await listModels({ provider: "openai", refresh: true }, { openai: "k" }));
    expect(openaiCalls()).toHaveLength(2);
    expect(refreshed.models.map(m => m.id)).toContain("gpt-image-2.8-flare");
    expect(refreshed.models.map(m => m.id)).not.toContain("gpt-image-2.7-flare");
  });

  it("serves the stored list stale and refreshes behind the request", async () => {
    mockFetch.mockResolvedValue(list("gpt-image-2.7-flare"));
    await listModels({ provider: "openai" }, { openai: "k" });
    // Age the stored list on disk, then forget the in-memory copy
    const file = path.join(catalogDir, "openai.json");
    await vi.waitFor(() => expect(fs.existsSync(file)).toBe(true));
    const stored = JSON.parse(fs.readFileSync(file, "utf8"));
    fs.writeFileSync(file, JSON.stringify({ ...stored, fetchedAt: Date.now() - 7 * 60 * 60 * 1000 }));
    resetCatalog();
    mockFetch.mockResolvedValue(list("gpt-image-2.8-flare"));
    const stale = expectOk(await listModels({ provider: "openai" }, { openai: "k" }));
    expect(stale.models.map(m => m.id)).toContain("gpt-image-2.7-flare");
    expect(stale.providers.openai).toMatchObject({ cached: true, stale: true, refreshing: true });
    await catalogRefreshInFlight("openai");
    const next = expectOk(await listModels({ provider: "openai" }, { openai: "k" }));
    expect(next.models.map(m => m.id)).toContain("gpt-image-2.8-flare");
  });

  it.each([
    [403, "You have insufficient permissions for this operation. Missing scopes: api.models.read."],
    [401, "Incorrect API key provided."],
    [500, ""],
  ])("falls back to the curated list and reports HTTP %i beside it", async (status, message) => {
    mockFetch.mockResolvedValue(failure(status, message));
    const result = expectOk(await listModels({ provider: "openai" }, { openai: "k" }));
    expect(result.models.map(m => m.id)).toEqual(expect.arrayContaining(OPENAI_CURATED_MODELS.map(m => m.id)));
    expect(result.models).toHaveLength(OPENAI_CURATED_MODELS.length);
    expect(result.providers.openai.success).toBe(true);
    expect(result.providers.openai.error).toContain(`HTTP ${status}`);
    if (message) expect(result.providers.openai.error).toContain(message);
    expect(result.errors).toBeUndefined();
  });

  it("falls back when the request throws or the body is not a model list", async () => {
    mockFetch.mockRejectedValue(new Error("connect ECONNREFUSED"));
    let result = expectOk(await listModels({ provider: "openai" }, { openai: "k" }));
    expect(result.models).toHaveLength(OPENAI_CURATED_MODELS.length);
    expect(result.providers.openai.error).toContain("ECONNREFUSED");
    resetCatalog();
    mockFetch.mockResolvedValue(ok({ nope: true }));
    result = expectOk(await listModels({ provider: "openai" }, { openai: "k" }));
    expect(result.providers.openai.error).toContain("unexpected model list");
  });

  it("keeps the previous discovery when a later refresh fails", async () => {
    mockFetch.mockResolvedValue(list("gpt-image-2.7-flare"));
    await listModels({ provider: "openai" }, { openai: "k" });
    mockFetch.mockResolvedValue(failure(500, "down"));
    const result = expectOk(await listModels({ provider: "openai", refresh: true }, { openai: "k" }));
    expect(result.models.map(m => m.id)).toContain("gpt-image-2.7-flare");
    expect(result.providers.openai.error).toContain("HTTP 500");
  });

  it("does not ask OpenAI without a key, and the aggregate lists OpenAI in its usual place", async () => {
    mockFetch.mockResolvedValue(list("gpt-image-2.7-flare"));
    expect(expectOk(await listModels({}, {})).availableProviders).toEqual(["gemini"]);
    expect(openaiCalls()).toHaveLength(0);
    const all = expectOk(await listModels({}, { kie: "k", openai: "o" }));
    expect(Object.keys(all.providers)).toEqual(["gemini", "kie", "openai"]);
    expect(openaiCalls()).toHaveLength(1);
  });

  it("filters discovered models by search like the curated ones", async () => {
    mockFetch.mockResolvedValue(list("gpt-image-2.7-flare", "gpt-image-1-mini"));
    const result = expectOk(await listModels({ provider: "openai", search: "mini" }, { openai: "k" }));
    expect(result.models.map(m => m.id)).toEqual(["gpt-image-1-mini"]);
    expect(result.providers.openai.count).toBe(1);
  });

  it("gives up on a hung discovery under the caller's deadline and serves the curated list", async () => {
    mockFetch.mockImplementation((_url, init) => new Promise((_resolve, reject) => init.signal.addEventListener("abort", () => reject(new Error("aborted")))));
    const result = expectOk(await listModels({ provider: "openai" }, { openai: "k" }, { providerTimeoutMs: 30 }));
    expect(result.models).toHaveLength(OPENAI_CURATED_MODELS.length);
    expect(result.providers.openai.error).toBeTruthy();
  });
});
