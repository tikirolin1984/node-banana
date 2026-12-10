import { describe, it, expect, vi, afterEach } from "vitest";
import { generateThumbnail } from "../imageThumbnail";
import { getImageDimensions } from "../nodeDimensions";

describe("generateThumbnail leaves GIF and SVG alone", () => {
  it.each([
    "data:image/gif;base64,R0lGODlhAQABAAAAACw=",
    "data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciLz4=",
    "data:IMAGE/GIF;base64,R0lGODlhAQABAAAAACw=",
  ])("returns %s unchanged (no re-encode to a still JPEG)", async (url) => {
    await expect(generateThumbnail(url, 64)).resolves.toBe(url);
  });
});

describe("getImageDimensions", () => {
  const original = globalThis.Image;
  afterEach(() => { globalThis.Image = original; vi.restoreAllMocks(); });

  function mockImage(width: number, height: number) {
    class FakeImage {
      naturalWidth = width; naturalHeight = height;
      onload: (() => void) | null = null; onerror: (() => void) | null = null;
      set src(value: string) { if (value) queueMicrotask(() => this.onload?.()); }
    }
    globalThis.Image = FakeImage as unknown as typeof Image;
  }

  it("reports the size of a normal image", async () => {
    mockImage(640, 480);
    await expect(getImageDimensions("data:image/png;base64,AAAA")).resolves.toEqual({ width: 640, height: 480 });
  });

  it("reports unknown (null) for an SVG that declares no size, never 0x0", async () => {
    mockImage(0, 0);
    await expect(getImageDimensions("data:image/svg+xml;base64,AAAA")).resolves.toBeNull();
  });
});
