import { afterEach, describe, expect, it, vi } from "vitest";
import { REENCODED_IMAGE_MAX_SIDE, reencodeImage } from "../src/reencode-image.js";

/** A browser stand-in: `createImageBitmap` decoding to `width`×`height`, a canvas encoding to `encodesAs`. */
function fakeBrowser({ width, height, encodesAs }: { width: number; height: number; encodesAs?: string }) {
  const close = vi.fn();
  const drawn: Array<{ width: number; height: number }> = [];
  const filled: string[] = [];
  const encoded: Array<{ type: string; quality: unknown }> = [];
  const canvas = {
    width: 0,
    height: 0,
    getContext: () => ({
      set fillStyle(value: string) {
        filled.push(value);
      },
      fillRect: () => {},
      drawImage: (_image: unknown, _x: number, _y: number, w: number, h: number) => drawn.push({ width: w, height: h }),
    }),
    toBlob: (callback: (blob: Blob | null) => void, type: string, quality?: number) => {
      encoded.push({ type, quality });
      callback(new Blob([new Uint8Array(4)], { type: encodesAs ?? type }));
    },
  };
  vi.stubGlobal(
    "createImageBitmap",
    vi.fn(async () => ({ width, height, close })),
  );
  vi.stubGlobal("document", { createElement: () => canvas });
  return { canvas, close, drawn, filled, encoded };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("reencodeImage", () => {
  it("redraws a photo in its own type, scaled to the longest side, and frees the bitmap", async () => {
    const browser = fakeBrowser({ width: 8000, height: 4000 });
    const result = await reencodeImage(new Blob([new Uint8Array(10)], { type: "image/jpeg" }), "image/jpeg");
    expect(result?.mimeType).toBe("image/jpeg");
    expect(browser.canvas.width).toBe(REENCODED_IMAGE_MAX_SIDE);
    expect(browser.canvas.height).toBe(REENCODED_IMAGE_MAX_SIDE / 2);
    expect(browser.drawn).toEqual([{ width: 4096, height: 2048 }]);
    // JPEG has no transparency: the canvas starts white.
    expect(browser.filled).toEqual(["#fff"]);
    expect(browser.encoded).toEqual([{ type: "image/jpeg", quality: 0.92 }]);
    expect(browser.close).toHaveBeenCalledOnce();
  });

  it("keeps a small image's size, a PNG lossless, and applies the EXIF orientation before dropping it", async () => {
    const browser = fakeBrowser({ width: 300, height: 200 });
    const result = await reencodeImage(new Blob([], { type: "image/png" }), "image/png");
    expect(result?.mimeType).toBe("image/png");
    expect(browser.drawn).toEqual([{ width: 300, height: 200 }]);
    expect(browser.filled).toEqual([]);
    expect(browser.encoded).toEqual([{ type: "image/png", quality: undefined }]);
    expect(createImageBitmap).toHaveBeenCalledWith(expect.any(Blob), { imageOrientation: "from-image" });
  });

  it("follows what the browser could encode: a WebP it cannot write comes back as PNG", async () => {
    fakeBrowser({ width: 10, height: 10, encodesAs: "image/png" });
    expect((await reencodeImage(new Blob(), "image/webp"))?.mimeType).toBe("image/png");
  });

  it("leaves videos, GIFs, undecodable files and non-browsers alone", async () => {
    expect(await reencodeImage(new Blob(), "image/png")).toBeNull(); // no browser here
    fakeBrowser({ width: 10, height: 10 });
    expect(await reencodeImage(new Blob(), "video/mp4")).toBeNull();
    expect(await reencodeImage(new Blob(), "image/gif")).toBeNull();
    vi.stubGlobal(
      "createImageBitmap",
      vi.fn(async () => {
        throw new Error("cannot decode");
      }),
    );
    expect(await reencodeImage(new Blob(), "image/jpeg")).toBeNull();
  });
});
