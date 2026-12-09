import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createFilesystemObjectStore } from "../src/backends/filesystem.js";
import { createMemoryObjectStore } from "../src/backends/memory.js";
import { createMediaServeHandler, createMediaStorage, createScreenshotStorage } from "../src/index.js";

const BASE = "https://app.example.com/api/siteping/media";
const MP4 = Uint8Array.from([0, 0, 0, 0x18, ...new TextEncoder().encode("ftypisom"), 1, 2, 3, 4, 5, 6, 7, 8]);
const PNG = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 9, 9]);

const get = (url: string, headers: Record<string, string> = {}) => new Request(url, { headers });

describe("createMediaStorage", () => {
  it("stores under a fresh key per upload, with the type's extension", async () => {
    const objects = createMemoryObjectStore({ publicBaseUrl: BASE });
    const storage = createMediaStorage(objects);
    const first = await storage.upload(MP4.slice(), { mimeType: "video/mp4", projectName: "p" });
    const second = await storage.upload(MP4.slice(), { mimeType: "video/mp4", projectName: "p" });
    const mov = await storage.upload(MP4.slice(), { mimeType: "video/quicktime", projectName: "p" });
    expect(first.url).not.toBe(second.url);
    expect(first.url).toMatch(new RegExp(`^${BASE}/siteping-media-[a-f0-9]{32}\\.mp4$`));
    expect(mov.url).toMatch(/\.mov$/);
    expect(objects.keys()).toHaveLength(3);
  });

  it("owns only its own URLs: not another host, nor screenshots of the same backend", async () => {
    const objects = createMemoryObjectStore({ publicBaseUrl: BASE });
    const media = createMediaStorage(objects);
    const screenshots = createScreenshotStorage(objects);
    const { url } = await media.upload(PNG.slice(), { mimeType: "image/png", projectName: "p" });
    const screenshot = await screenshots.upload(`data:image/png;base64,${btoa(String.fromCharCode(...PNG))}`, {
      feedbackId: "f",
      mimeType: "image/png",
    });

    expect(media.owns(url)).toBe(true);
    expect(media.owns(screenshot.url)).toBe(false);
    expect(media.owns("https://evil.example/siteping-media-00000000000000000000000000000000.png")).toBe(false);
    expect(media.owns(`${BASE}/../etc/passwd`)).toBe(false);
    expect(media.owns("not a url")).toBe(false);
  });

  it("deletes its own files and refuses anything else, with a warning", async () => {
    const objects = createMemoryObjectStore({ publicBaseUrl: BASE });
    const warn = vi.fn();
    const storage = createMediaStorage(objects, { logger: { warn } });
    const { url } = await storage.upload(PNG.slice(), { mimeType: "image/png", projectName: "p" });
    await storage.delete?.("https://evil.example/x.png");
    expect(warn).toHaveBeenCalledOnce();
    expect(objects.keys()).toHaveLength(1);
    await storage.delete?.(url);
    expect(objects.keys()).toHaveLength(0);
  });

  it("refuses an unsafe key prefix", () => {
    expect(() => createMediaStorage(createMemoryObjectStore({ publicBaseUrl: BASE }), { keyPrefix: "../" })).toThrow(
      /keyPrefix/,
    );
  });

  describe("on the filesystem", () => {
    let directory = "";
    afterEach(async () => {
      if (directory) await rm(directory, { recursive: true, force: true });
    });

    it("writes the file and its type, served back whole", async () => {
      directory = await mkdtemp(join(tmpdir(), "siteping-media-"));
      const objects = createFilesystemObjectStore({ directory, publicBaseUrl: BASE });
      const { url } = await createMediaStorage(objects).upload(MP4.slice(), {
        mimeType: "video/mp4",
        projectName: "p",
      });
      expect(await readdir(directory)).toHaveLength(2);
      const response = await createMediaServeHandler(objects).GET(get(url));
      expect(response.status).toBe(200);
      expect(response.headers.get("Content-Type")).toBe("video/mp4");
      expect(new Uint8Array(await response.arrayBuffer())).toEqual(MP4);
    });
  });
});

describe("createMediaServeHandler", () => {
  async function stored(mimeType: "video/mp4" | "image/png" = "video/mp4", bytes = MP4) {
    const objects = createMemoryObjectStore({ publicBaseUrl: BASE });
    const { url } = await createMediaStorage(objects).upload(bytes.slice(), { mimeType, projectName: "p" });
    return { objects, url, handler: createMediaServeHandler(objects) };
  }

  it("serves a video whole, inline, sandboxed, announcing byte ranges", async () => {
    const { url, handler } = await stored();
    const response = await handler.GET(get(url));
    expect(response.status).toBe(200);
    expect(Object.fromEntries(response.headers)).toMatchObject({
      "content-type": "video/mp4",
      "content-length": String(MP4.byteLength),
      "accept-ranges": "bytes",
      "x-content-type-options": "nosniff",
      "cache-control": "public, max-age=31536000, immutable",
    });
    expect(response.headers.get("Content-Security-Policy")).toContain("sandbox");
    expect(response.headers.get("Content-Disposition")).toBeNull();
  });

  it("answers a byte range with 206 and its Content-Range — how Safari plays video", async () => {
    const { url, handler } = await stored();
    const first = await handler.GET(get(url, { Range: "bytes=0-1" }));
    expect(first.status).toBe(206);
    expect(first.headers.get("Content-Range")).toBe(`bytes 0-1/${MP4.byteLength}`);
    expect(first.headers.get("Content-Length")).toBe("2");
    expect(new Uint8Array(await first.arrayBuffer())).toEqual(MP4.slice(0, 2));

    const open = await handler.GET(get(url, { Range: "bytes=10-" }));
    expect(open.headers.get("Content-Range")).toBe(`bytes 10-${MP4.byteLength - 1}/${MP4.byteLength}`);
    expect(new Uint8Array(await open.arrayBuffer())).toEqual(MP4.slice(10));

    const suffix = await handler.GET(get(url, { Range: "bytes=-4" }));
    expect(new Uint8Array(await suffix.arrayBuffer())).toEqual(MP4.slice(-4));

    const clamped = await handler.GET(get(url, { Range: "bytes=4-999999" }));
    expect(clamped.headers.get("Content-Range")).toBe(`bytes 4-${MP4.byteLength - 1}/${MP4.byteLength}`);
  });

  it("answers 416 for a range past the end, and the whole file for one it does not honour", async () => {
    const { url, handler } = await stored();
    const past = await handler.GET(get(url, { Range: `bytes=${MP4.byteLength}-` }));
    expect(past.status).toBe(416);
    expect(past.headers.get("Content-Range")).toBe(`bytes */${MP4.byteLength}`);
    for (const range of ["bytes=0-1,4-5", "items=0-1", "bytes=5-2"]) {
      expect((await handler.GET(get(url, { Range: range }))).status).toBe(200);
    }
    expect((await handler.GET(get(url, { Range: "bytes=0-1", "If-Range": '"other"' }))).status).toBe(200);
  });

  it("answers HEAD with the headers and no body", async () => {
    const { url, handler } = await stored();
    const response = await handler.HEAD(get(url));
    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Length")).toBe(String(MP4.byteLength));
    expect(await response.text()).toBe("");
  });

  it("revalidates with the key as ETag", async () => {
    const { url, handler } = await stored("image/png", PNG);
    const etag = (await handler.GET(get(url))).headers.get("ETag") ?? "";
    expect((await handler.GET(get(url, { "If-None-Match": etag }))).status).toBe(304);
  });

  it("serves only its namespace, and anything but an attachment type as a download", async () => {
    const objects = createMemoryObjectStore({ publicBaseUrl: BASE });
    const handler = createMediaServeHandler(objects);
    expect((await handler.GET(get(`${BASE}/passwd`))).status).toBe(404);
    expect((await handler.GET(get(`${BASE}/siteping-0123456789abcdef0123456789abcdef.png`))).status).toBe(404);
    expect((await handler.GET(get(`${BASE}/%E0%A4%A`))).status).toBe(404);

    const key = "siteping-media-0123456789abcdef0123456789abcdef.svg";
    await objects.put({ key, bytes: new TextEncoder().encode("<svg/>"), contentType: "image/svg+xml" });
    const svg = await handler.GET(get(`${BASE}/${key}`));
    expect(svg.headers.get("Content-Type")).toBe("application/octet-stream");
    expect(svg.headers.get("Content-Disposition")).toBe("attachment");
  });

  it("asks `authorize`, and keeps authorized files out of shared caches", async () => {
    const objects = createMemoryObjectStore({ publicBaseUrl: BASE });
    const { url } = await createMediaStorage(objects).upload(PNG.slice(), { mimeType: "image/png", projectName: "p" });
    const authorize = vi.fn((request: Request) => request.headers.get("Cookie") === "session=ok");
    const handler = createMediaServeHandler(objects, { authorize });
    expect((await handler.GET(get(url))).status).toBe(403);
    const allowed = await handler.GET(get(url, { Cookie: "session=ok" }));
    expect(allowed.status).toBe(200);
    expect(allowed.headers.get("Cache-Control")).toBe("private, no-cache");
  });

  it("refuses a backend that cannot read files back", () => {
    expect(() =>
      createMediaServeHandler({
        name: "s3",
        put: async () => {},
        remove: async () => {},
        urlFor: (k) => k,
        keyFromUrl: () => null,
      }),
    ).toThrow(/no get\(\)/);
  });
});
