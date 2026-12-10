/**
 * /api/generate dispatch for Nano Banana 3: it runs through the Interactions
 * provider and answers with every image; the other Gemini models keep the
 * generateContent path.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest, NextResponse } from "next/server";

const { nb3, legacy } = vi.hoisted(() => ({ nb3: vi.fn(), legacy: vi.fn() }));

vi.mock("../providers/gemini-nb3", () => ({ generateWithGeminiNb3: nb3 }));
vi.mock("../providers/gemini", () => ({ generateWithGemini: legacy, generateWithGeminiVideo: vi.fn() }));

import { POST } from "../route";

function request(body: unknown, headers: Record<string, string> = { "X-Gemini-API-Key": "gem-key" }): NextRequest {
  return { json: vi.fn().mockResolvedValue(body), headers: new Headers(headers), signal: new AbortController().signal } as unknown as NextRequest;
}
const selected = (modelId: string) => ({ provider: "gemini", modelId, displayName: modelId });

beforeEach(() => {
  nb3.mockReset();
  legacy.mockReset();
  legacy.mockResolvedValue(NextResponse.json({ success: true, image: "data:image/png;base64,OLD" }));
});

describe("Nano Banana 3 dispatch", () => {
  it("sends nano-banana-3 to the Interactions provider with merged parameters and returns every image", async () => {
    nb3.mockResolvedValue({
      success: true,
      outputs: [
        { type: "image", data: "data:image/png;base64,A" },
        { type: "image", data: "data:image/svg+xml;base64,B" },
      ],
      generation: { modelId: "gemini-nano-banana-3", parameters: {}, cost: { amount: 0.05, currency: "USD", estimated: true } },
    });
    const response = await POST(
      request({
        prompt: "a poster",
        images: ["data:image/png;base64,IMG", "data:image/png;base64,MASK"],
        model: "nano-banana-3",
        aspectRatio: "3:4",
        resolution: "2K",
        useGoogleSearch: true,
        useImageSearch: false,
        selectedModel: selected("nano-banana-3"),
        parameters: { task: "svg_layering", thinkingLevel: "high" },
        dynamicInputs: { image: "data:image/png;base64,IMG", mask: "data:image/png;base64,MASK" },
      }),
    );
    expect(legacy).not.toHaveBeenCalled();
    expect(nb3).toHaveBeenCalledTimes(1);
    expect(nb3.mock.calls[0][0]).toMatchObject({
      apiKey: "gem-key",
      prompt: "a poster",
      images: ["data:image/png;base64,IMG", "data:image/png;base64,MASK"],
      dynamicInputs: { image: "data:image/png;base64,IMG", mask: "data:image/png;base64,MASK" },
      parameters: { task: "svg_layering", thinkingLevel: "high", aspectRatio: "3:4", resolution: "2K", useGoogleSearch: true, useImageSearch: false },
    });
    expect(nb3.mock.calls[0][0].signal).toBeInstanceOf(AbortSignal);
    const body = await response.json();
    expect(body).toMatchObject({
      success: true,
      image: "data:image/png;base64,A",
      images: ["data:image/png;base64,A", "data:image/svg+xml;base64,B"],
      contentType: "image",
      generation: { modelId: "gemini-nano-banana-3" },
    });
  });

  it("accepts the API id and a prompt-less upscale with images", async () => {
    nb3.mockResolvedValue({ success: true, outputs: [{ type: "image", data: "data:image/png;base64,UP" }] });
    const response = await POST(
      request({ prompt: "", images: ["data:image/png;base64,IMG"], selectedModel: selected("gemini-nano-banana-3"), parameters: { task: "upscale" } }),
    );
    expect(response.status).toBe(200);
    expect(nb3.mock.calls[0][0].parameters).toMatchObject({ task: "upscale" });
  });

  it("passes the provider's status, error code and Retry-After through", async () => {
    nb3.mockResolvedValue({ success: false, statusCode: 429, error: "Gemini rate limit", errorCode: "rate_limited", retryAfter: "12" });
    const response = await POST(request({ prompt: "x", selectedModel: selected("nano-banana-3") }));
    expect(response.status).toBe(429);
    expect(response.headers.get("Retry-After")).toBe("12");
    expect(await response.json()).toEqual({ success: false, error: "Gemini rate limit", errorCode: "rate_limited", retryAfter: "12" });
  });

  it("reports a provider failure without a status as 500", async () => {
    nb3.mockResolvedValue({ success: false, error: "Nano Banana 3 returned no image: no" });
    const response = await POST(request({ prompt: "x", selectedModel: selected("nano-banana-3") }));
    expect(response.status).toBe(500);
    expect((await response.json()).error).toMatch(/no image/);
  });

  it("without a Gemini key it answers 401 before calling anything", async () => {
    const previous = process.env.GEMINI_API_KEY;
    delete process.env.GEMINI_API_KEY;
    const response = await POST(request({ prompt: "x", selectedModel: selected("nano-banana-3") }, {}));
    expect(response.status).toBe(401);
    expect(nb3).not.toHaveBeenCalled();
    if (previous !== undefined) process.env.GEMINI_API_KEY = previous;
  });

  it.each(["nano-banana", "nano-banana-pro", "nano-banana-2", "nano-banana-2.1", "nano-banana-2-lite"])(
    "keeps %s on the generateContent path",
    async (modelId) => {
      const response = await POST(request({ prompt: "x", model: modelId, selectedModel: selected(modelId), aspectRatio: "1:1", resolution: "2K" }));
      expect(nb3).not.toHaveBeenCalled();
      expect(legacy).toHaveBeenCalledTimes(1);
      expect((await response.json()).image).toBe("data:image/png;base64,OLD");
    },
  );
});
