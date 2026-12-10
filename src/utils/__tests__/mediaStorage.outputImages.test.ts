import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

import { externalizeWorkflowMedia, hydrateWorkflowMedia } from "../mediaStorage";
import type { WorkflowFile } from "@/store/workflowStore";

const A = "data:image/png;base64,AAAA";
const B = "data:image/png;base64,BBBB";
const C = "data:image/png;base64,CCCC";

const workflow = (data: Record<string, unknown>): WorkflowFile =>
  ({
    version: 1,
    name: "t",
    edges: [],
    nodes: [{ id: "gen", type: "nanoBanana", position: { x: 0, y: 0 }, data: { inputImages: [], imageHistory: [], selectedHistoryIndex: 0, ...data } }],
  }) as unknown as WorkflowFile;

describe("nanoBanana outputImages storage", () => {
  const files = new Map<string, string>();
  const originalFetch = global.fetch;

  beforeEach(() => {
    files.clear();
    global.fetch = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      const u = String(url);
      const json = (body: unknown) => ({ ok: true, status: 200, json: async () => body }) as unknown as Response;
      if (u.includes("list=1")) return json({ success: false });
      if (init?.method === "POST") {
        const body = JSON.parse(String(init.body));
        files.set(body.imageId, body.imageData);
        return json({ success: true });
      }
      const id = new URL(u, "http://x").searchParams.get("imageId") ?? "";
      return json(files.has(id) ? { success: true, image: files.get(id) } : { success: false, error: "missing" });
    }) as unknown as typeof fetch;
  });
  afterEach(() => {
    global.fetch = originalFetch;
  });

  it("externalises every image of a multi-image run and hydrates them back in order", async () => {
    const saved = await externalizeWorkflowMedia(workflow({ outputImage: A, outputImages: [A, B, C] }), "/proj");
    const data = saved.nodes[0].data as Record<string, unknown>;
    expect(data.outputImage).toBeNull();
    expect(data.outputImages).toEqual(["", "", ""]);
    const refs = data.outputImageRefs as string[];
    expect(refs).toHaveLength(3);
    expect(refs.every((r) => r.length > 0)).toBe(true);
    // The first image shares the output image's file
    expect(refs[0]).toBe(data.outputImageRef);
    expect(JSON.stringify(saved)).not.toContain("base64");

    const loaded = await hydrateWorkflowMedia(saved, "/proj");
    const hydrated = loaded.nodes[0].data as Record<string, unknown>;
    expect(hydrated.outputImage).toBe(A);
    expect(hydrated.outputImages).toEqual([A, B, C]);
  });

  it("leaves a single-image run untouched", async () => {
    const saved = await externalizeWorkflowMedia(workflow({ outputImage: A }), "/proj");
    const data = saved.nodes[0].data as Record<string, unknown>;
    expect(data).not.toHaveProperty("outputImages");
    expect(data.outputImageRef).toBeTruthy();
    const loaded = await hydrateWorkflowMedia(saved, "/proj");
    const hydrated = loaded.nodes[0].data as Record<string, unknown>;
    expect(hydrated.outputImage).toBe(A);
    expect(hydrated.outputImages).toBeUndefined();
  });

  it("keeps entries that are not data URLs inline", async () => {
    const saved = await externalizeWorkflowMedia(workflow({ outputImage: A, outputImages: [A, "https://x/y.png"] }), "/proj");
    const data = saved.nodes[0].data as Record<string, unknown>;
    expect(data.outputImages).toEqual(["", "https://x/y.png"]);
    const loaded = await hydrateWorkflowMedia(saved, "/proj");
    expect((loaded.nodes[0].data as Record<string, unknown>).outputImages).toEqual([A, "https://x/y.png"]);
  });
});
