import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { demoteMissingRefs, externalizeWorkflowMedia, hydrateWorkflowMedia } from "../mediaStorage";
import { clearNodeImageRefs } from "@/store/utils/executionUtils";
import type { AnnotationNodeData, WorkflowFile, WorkflowNode } from "@/types";

const OUT = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";
const OVERLAY = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAC0lEQVR42mNgAAIAAAUAAen63NgAAAAASUVORK5CYII=";
const MASK = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGNgYGAAAAAEAAH2FzhVAAAAAElFTkSuQmCC";

const annotationNode = (data: Partial<AnnotationNodeData>): WorkflowNode =>
  ({ id: "ann", type: "annotation", position: { x: 0, y: 0 }, data: { sourceImage: null, annotations: [], outputImage: null, ...data } }) as unknown as WorkflowNode;

const workflow = (node: WorkflowNode): WorkflowFile =>
  ({ version: 1, id: "wf", name: "t", directoryPath: "/p", edges: [], nodes: [node] }) as unknown as WorkflowFile;

describe("annotation overlay/mask persistence", () => {
  const saved: Record<string, string> = {};
  beforeEach(() => {
    for (const k of Object.keys(saved)) delete saved[k];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        const u = String(url);
        if (u.includes("list=1")) return { ok: true, json: async () => ({ success: true, ids: Object.keys(saved) }) };
        if (init?.method === "POST") {
          const body = JSON.parse(String(init.body)) as { imageId: string; imageData: string };
          saved[body.imageId] = body.imageData;
          return { ok: true, status: 200, json: async () => ({ success: true, imageId: body.imageId }) };
        }
        const id = new URLSearchParams(u.split("?")[1]).get("imageId")!;
        return { ok: true, json: async () => (saved[id] ? { success: true, image: saved[id] } : { success: false }) };
      }),
    );
  });
  afterEach(() => vi.unstubAllGlobals());

  it("externalizes overlay and mask like the output image, and hydrates them back", async () => {
    const out = await externalizeWorkflowMedia(
      workflow(annotationNode({ outputImage: OUT, overlayImage: OVERLAY, maskImage: MASK })),
      "/p",
    );
    const d = out.nodes[0].data as AnnotationNodeData;
    expect(d.outputImage).toBeNull();
    expect(d.overlayImage).toBeNull();
    expect(d.maskImage).toBeNull();
    expect(d.outputImageRef).toBeTruthy();
    expect(d.overlayImageRef).toBeTruthy();
    expect(d.maskImageRef).toBeTruthy();
    expect(new Set([d.outputImageRef, d.overlayImageRef, d.maskImageRef]).size).toBe(3);
    expect(saved[d.overlayImageRef!]).toBe(OVERLAY);
    expect(saved[d.maskImageRef!]).toBe(MASK);

    const back = await hydrateWorkflowMedia(out, "/p");
    const h = back.nodes[0].data as AnnotationNodeData;
    expect(h.outputImage).toBe(OUT);
    expect(h.overlayImage).toBe(OVERLAY);
    expect(h.maskImage).toBe(MASK);
  });

  it("does not write a second copy when re-saving a node that already has refs", async () => {
    const first = await externalizeWorkflowMedia(workflow(annotationNode({ overlayImage: OVERLAY, maskImage: MASK })), "/p");
    const hydrated = await hydrateWorkflowMedia(first, "/p");
    const writes = Object.keys(saved).length;
    const again = await externalizeWorkflowMedia(hydrated, "/p");
    const a = again.nodes[0].data as AnnotationNodeData;
    const f = first.nodes[0].data as AnnotationNodeData;
    expect(a.overlayImageRef).toBe(f.overlayImageRef);
    expect(a.maskImageRef).toBe(f.maskImageRef);
    expect(Object.keys(saved)).toHaveLength(writes);
  });

  it("leaves workflows saved before these fields existed alone", async () => {
    const out = await externalizeWorkflowMedia(workflow(annotationNode({ outputImage: OUT })), "/p");
    const d = out.nodes[0].data as AnnotationNodeData;
    expect(d.overlayImage ?? null).toBeNull();
    expect(d.maskImage ?? null).toBeNull();
    expect(d.overlayImageRef).toBeUndefined();
    expect(d.maskImageRef).toBeUndefined();
    const back = await hydrateWorkflowMedia(out, "/p");
    const h = back.nodes[0].data as AnnotationNodeData;
    expect(h.overlayImage ?? null).toBeNull();
    expect(h.maskImage ?? null).toBeNull();
  });

  it("drops a stale overlay/mask ref whose file is gone while the media is embedded", () => {
    const node = annotationNode({ overlayImage: OVERLAY, overlayImageRef: "img-gone", maskImage: MASK, maskImageRef: "img-here" });
    const out = demoteMissingRefs(node, new Set(["img-here"]));
    expect(out.data).toMatchObject({ overlayImage: OVERLAY, maskImage: MASK, maskImageRef: "img-here" });
    expect((out.data as AnnotationNodeData).overlayImageRef).toBeUndefined();
  });

  it("clears the layer refs when saving into another folder", () => {
    const out = clearNodeImageRefs([annotationNode({ overlayImage: OVERLAY, overlayImageRef: "a", maskImage: MASK, maskImageRef: "b" })]);
    const d = out[0].data as AnnotationNodeData;
    expect(d.overlayImageRef).toBeUndefined();
    expect(d.maskImageRef).toBeUndefined();
    expect(d.overlayImage).toBe(OVERLAY);
  });
});
