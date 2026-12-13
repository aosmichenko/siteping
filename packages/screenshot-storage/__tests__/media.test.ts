import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AttachmentScope } from "@siteping/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createFilesystemObjectStore } from "../src/backends/filesystem.js";
import { createMemoryObjectStore } from "../src/backends/memory.js";
import { createS3ObjectStore, parseS3ListPage } from "../src/backends/s3.js";
import {
  createMediaServeHandler,
  createMediaStorage,
  createScreenshotStorage,
  sweepUnattachedMedia,
} from "../src/index.js";
import { createFakeS3 } from "./fake-backends.js";

const BASE = "https://app.example.com/api/siteping/media";
const MP4 = Uint8Array.from([0, 0, 0, 0x18, ...new TextEncoder().encode("ftypisom"), 1, 2, 3, 4, 5, 6, 7, 8]);
const PNG = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 9, 9]);
const KEY = /^siteping-media-[a-f0-9]{64}\.[a-z0-9]+$/;

const get = (url: string, headers: Record<string, string> = {}) => new Request(url, { headers });
const forMessage = (clientId: string, mimeType: "video/mp4" | "image/png" | "video/quicktime" = "video/mp4") => ({
  mimeType,
  projectName: "p",
  clientId,
});

describe("createMediaStorage", () => {
  it("stores under a fresh key per upload, with the type's extension", async () => {
    const objects = createMemoryObjectStore({ publicBaseUrl: BASE });
    const storage = createMediaStorage(objects);
    const first = await storage.upload(MP4.slice(), forMessage("c1"));
    const second = await storage.upload(MP4.slice(), forMessage("c1"));
    const mov = await storage.upload(MP4.slice(), forMessage("c1", "video/quicktime"));
    expect(first.url).not.toBe(second.url);
    expect(objects.keyFromUrl(first.url)).toMatch(KEY);
    expect(first.url).toMatch(/\.mp4$/);
    expect(mov.url).toMatch(/\.mov$/);
    expect(objects.keys()).toHaveLength(3);
  });

  it("binds each file to its message: owned for that clientId only, which the URL never reveals", async () => {
    const storage = createMediaStorage(createMemoryObjectStore({ publicBaseUrl: BASE }));
    const { url } = await storage.upload(PNG.slice(), forMessage("message-a", "image/png"));
    expect(await storage.owns(url, "message-a")).toBe(true);
    expect(await storage.owns(url, "message-b")).toBe(false);
    expect(url).not.toContain("message-a");
  });

  it("owns only its own URLs: not another host, nor screenshots of the same backend", async () => {
    const objects = createMemoryObjectStore({ publicBaseUrl: BASE });
    const media = createMediaStorage(objects);
    const screenshots = createScreenshotStorage(objects);
    const screenshot = await screenshots.upload(`data:image/png;base64,${btoa(String.fromCharCode(...PNG))}`, {
      feedbackId: "f",
      mimeType: "image/png",
    });
    expect(await media.owns(screenshot.url, "c")).toBe(false);
    expect(await media.owns(`https://evil.example/siteping-media-${"0".repeat(64)}.png`, "c")).toBe(false);
    expect(await media.owns(`${BASE}/../etc/passwd`, "c")).toBe(false);
    expect(await media.owns("not a url", "c")).toBe(false);
  });

  it("deletes its own files and refuses anything else, with a warning", async () => {
    const objects = createMemoryObjectStore({ publicBaseUrl: BASE });
    const warn = vi.fn();
    const storage = createMediaStorage(objects, { logger: { warn } });
    const { url } = await storage.upload(PNG.slice(), forMessage("c", "image/png"));
    await storage.delete?.("https://evil.example/x.png");
    expect(warn).toHaveBeenCalledOnce();
    expect(objects.keys()).toHaveLength(1);
    await storage.delete?.(url);
    expect(objects.keys()).toHaveLength(0);
  });

  it("lists its own files — URLs and store times — for the server's sweep, and nothing else", async () => {
    const objects = createMemoryObjectStore({ publicBaseUrl: BASE });
    const storage = createMediaStorage(objects);
    const { url } = await storage.upload(PNG.slice(), forMessage("c", "image/png"));
    await createScreenshotStorage(objects).upload(`data:image/png;base64,${btoa(String.fromCharCode(...PNG))}`, {
      feedbackId: "f",
      mimeType: "image/png",
    });
    const listed = [];
    for await (const file of storage.listFiles?.() ?? []) listed.push(file);
    expect(listed).toEqual([{ url, storedAt: expect.any(Date) }]);

    // A backend that cannot list gives a storage that cannot either.
    const { list: _list, ...unlistable } = objects;
    expect(createMediaStorage(unlistable).listFiles).toBeUndefined();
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
      const { url } = await createMediaStorage(objects).upload(MP4.slice(), forMessage("c"));
      expect(await readdir(directory)).toHaveLength(2);
      const response = await createMediaServeHandler(objects).GET(get(url));
      expect(response.status).toBe(200);
      expect(response.headers.get("Content-Type")).toBe("video/mp4");
      expect(new Uint8Array(await response.arrayBuffer())).toEqual(MP4);
    });

    it("lists nothing in a directory that does not exist yet", async () => {
      // Under a fresh private directory: a fixed path in the shared temp
      // directory is one another user could create first.
      directory = await mkdtemp(join(tmpdir(), "siteping-media-"));
      const objects = createFilesystemObjectStore({
        directory: join(directory, "not-created-yet"),
        publicBaseUrl: BASE,
      });
      const listed = [];
      for await (const object of objects.list?.("siteping-media-") ?? []) listed.push(object);
      expect(listed).toEqual([]);
    });
  });
});

describe("createMediaServeHandler", () => {
  async function stored(mimeType: "video/mp4" | "image/png" = "video/mp4", bytes = MP4) {
    const objects = createMemoryObjectStore({ publicBaseUrl: BASE });
    const { url } = await createMediaStorage(objects).upload(bytes.slice(), forMessage("c", mimeType));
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

    const key = `siteping-media-${"ab".repeat(32)}.svg`;
    await objects.put({ key, bytes: new TextEncoder().encode("<svg/>"), contentType: "image/svg+xml" });
    const svg = await handler.GET(get(`${BASE}/${key}`));
    expect(svg.headers.get("Content-Type")).toBe("application/octet-stream");
    expect(svg.headers.get("Content-Disposition")).toBe("attachment");
  });

  it("asks `authorize`, and keeps authorized files out of shared caches", async () => {
    const objects = createMemoryObjectStore({ publicBaseUrl: BASE });
    const { url } = await createMediaStorage(objects).upload(PNG.slice(), forMessage("c", "image/png"));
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

describe("sweepUnattachedMedia", () => {
  const DAY = 24 * 60 * 60 * 1000;

  /** A store whose messages reference `urls`. */
  const storeReferencing = (urls: () => string[]) => ({
    attachmentUrls: vi.fn(async (_scope: AttachmentScope) => urls()),
  });

  async function setup() {
    const objects = createMemoryObjectStore({ publicBaseUrl: BASE });
    const media = createMediaStorage(objects);
    const upload = async (clientId: string) => (await media.upload(PNG.slice(), forMessage(clientId, "image/png"))).url;
    return { objects, upload };
  }

  it("removes old uploads no message holds, and keeps attached and recent ones", async () => {
    const { objects, upload } = await setup();
    const attached = await upload("sent");
    const abandoned = await upload("never-sent");
    const store = storeReferencing(() => [attached]);

    // Just uploaded: within the grace period, nothing goes.
    expect((await sweepUnattachedMedia({ objectStore: objects, store })).removed).toEqual([]);

    const later = new Date(Date.now() + DAY + 1000);
    const dry = await sweepUnattachedMedia({ objectStore: objects, store, now: later, dryRun: true });
    expect(dry.removed).toEqual([objects.keyFromUrl(abandoned)]);
    expect(objects.keys()).toHaveLength(2);

    const result = await sweepUnattachedMedia({ objectStore: objects, store, now: later });
    expect(result).toEqual({ scanned: 2, removed: [objects.keyFromUrl(abandoned)], failed: [] });
    expect(objects.keys()).toEqual([objects.keyFromUrl(attached)]);
    expect(store.attachmentUrls).toHaveBeenCalledWith({ kind: "all" });
  });

  it("matches files by key, so a changed public base URL never makes an attached file look unattached", async () => {
    const { objects, upload } = await setup();
    const url = await upload("sent");
    const movedBase = url.replace("https://app.example.com/api/siteping/media", "https://cdn.example.net/files");
    const result = await sweepUnattachedMedia({
      objectStore: objects,
      store: storeReferencing(() => [movedBase]),
      now: new Date(Date.now() + 2 * DAY),
    });
    expect(result.removed).toEqual([]);
    expect(objects.keys()).toHaveLength(1);
  });

  it("leaves screenshots and other keys of the backend alone", async () => {
    const { objects } = await setup();
    await createScreenshotStorage(objects).upload(`data:image/png;base64,${btoa(String.fromCharCode(...PNG))}`, {
      feedbackId: "f",
      mimeType: "image/png",
    });
    await objects.put({ key: "siteping-media-notours.png", bytes: PNG.slice(), contentType: "image/png" });
    const result = await sweepUnattachedMedia({
      objectStore: objects,
      store: storeReferencing(() => []),
      now: new Date(Date.now() + 2 * DAY),
    });
    expect(result).toEqual({ scanned: 0, removed: [], failed: [] });
    expect(objects.keys()).toHaveLength(2);
  });

  it("logs a failed removal and goes on", async () => {
    const { objects, upload } = await setup();
    await upload("a");
    await upload("b");
    const remove = objects.remove.bind(objects);
    let calls = 0;
    objects.remove = async (key) => {
      calls += 1;
      if (calls === 1) throw new Error("bucket down");
      await remove(key);
    };
    const warn = vi.fn();
    const result = await sweepUnattachedMedia({
      objectStore: objects,
      store: storeReferencing(() => []),
      now: new Date(Date.now() + 2 * DAY),
      logger: { warn },
    });
    expect(result.removed).toHaveLength(1);
    expect(result.failed).toHaveLength(1);
    expect(warn).toHaveBeenCalledOnce();
  });

  it("refuses a store whose database lacks the attachments columns: every file would look unattached", async () => {
    const { objects, upload } = await setup();
    await upload("sent");
    const store = { attachmentUrls: async () => [], canKeepAttachments: async () => false };
    await expect(
      sweepUnattachedMedia({ objectStore: objects, store, now: new Date(Date.now() + 2 * DAY) }),
    ).rejects.toThrow(/migrate it first/);
    expect(objects.keys()).toHaveLength(1);
  });

  it("refuses to run without a listing on either side, removing nothing", async () => {
    const { objects } = await setup();
    const { list: _list, ...unlistable } = objects;
    await expect(sweepUnattachedMedia({ objectStore: unlistable, store: storeReferencing(() => []) })).rejects.toThrow(
      /cannot list/,
    );
    await expect(sweepUnattachedMedia({ objectStore: objects, store: {} })).rejects.toThrow(/keeps no attachments/);
    await expect(
      sweepUnattachedMedia({ objectStore: objects, store: storeReferencing(() => []), olderThanMs: Number.NaN }),
    ).rejects.toThrow(/olderThanMs/);
  });
});

describe("parseS3ListPage", () => {
  it("reads keys, store times and the continuation token, entities decoded", () => {
    const page = parseS3ListPage(
      '<?xml version="1.0"?><ListBucketResult><Contents><Key>a&amp;b</Key><LastModified>2026-12-01T10:00:00.000Z</LastModified></Contents>' +
        "<Contents><Key>c</Key><LastModified>not a date</LastModified></Contents>" +
        "<IsTruncated>true</IsTruncated><NextContinuationToken>tok&lt;1</NextContinuationToken></ListBucketResult>",
    );
    expect(page.objects).toEqual([{ key: "a&b", storedAt: new Date("2026-12-01T10:00:00.000Z") }]);
    expect(page.nextContinuationToken).toBe("tok<1");
    expect(parseS3ListPage("<ListBucketResult><IsTruncated>false</IsTruncated></ListBucketResult>")).toEqual({
      objects: [],
      nextContinuationToken: null,
    });
  });
});

describe("createMediaStorage — direct uploads", () => {
  const s3Credentials = { accessKeyId: "AKIDEXAMPLE", secretAccessKey: "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY" };
  const setup = () => {
    const fake = createFakeS3({ bucket: "media", region: "auto", ...s3Credentials });
    const objectStore = createS3ObjectStore({
      endpoint: "https://account.r2.cloudflarestorage.com",
      bucket: "media",
      publicBaseUrl: "https://media.example.com",
      ...s3Credentials,
      fetch: fake.fetch,
    });
    return { fake, storage: createMediaStorage(objectStore, { directUpload: true }) };
  };
  /** What a browser sends: the signed URL, the headers as given, the body — its length set by the browser. */
  const browserPut = (
    fake: ReturnType<typeof createFakeS3>,
    upload: { url: string; headers: Record<string, string> },
    body: Uint8Array,
  ) => fake.fetch(upload.url, { method: "PUT", headers: upload.headers, body: body as Uint8Array<ArrayBuffer> });

  it("signs a PUT the bucket accepts, under a key bound to the message, and reads back what arrived", async () => {
    const { fake, storage } = setup();
    const signed = await storage.createUpload?.({
      mimeType: "video/mp4",
      size: MP4.length,
      projectName: "p",
      clientId: "m-1",
    });
    if (!signed) throw new Error("no direct upload");
    expect(signed.upload.method).toBe("PUT");
    expect(signed.upload.headers).toEqual({
      "content-type": "video/mp4",
      "cache-control": "public, max-age=31536000, immutable",
    });
    expect(Date.parse(signed.upload.expiresAt) - Date.now()).toBeGreaterThan(590_000);
    expect(new URL(signed.upload.url).searchParams.get("X-Amz-SignedHeaders")).toBe("content-length;content-type;host");
    expect(await storage.owns(signed.url, "m-1")).toBe(true);
    expect(await storage.owns(signed.url, "m-2")).toBe(false);
    expect(await storage.inspect?.(signed.url)).toBeNull(); // nothing there yet

    expect((await browserPut(fake, signed.upload, MP4)).status).toBe(200);
    const found = await storage.inspect?.(signed.url);
    expect(found?.size).toBe(MP4.length);
    expect(found?.head).toEqual(MP4);
    const [stored] = [...fake.objects.values()];
    expect(stored?.contentType).toBe("video/mp4");
    expect(stored?.cacheControl).toBe("public, max-age=31536000, immutable");
  });

  it("is refused by the bucket for another size or type than signed", async () => {
    const { fake, storage } = setup();
    const signed = await storage.createUpload?.({
      mimeType: "video/mp4",
      size: MP4.length,
      projectName: "p",
      clientId: "m-1",
    });
    if (!signed) throw new Error("no direct upload");
    expect((await browserPut(fake, signed.upload, new Uint8Array([...MP4, 0]))).status).toBe(403);
    const wrongType = { ...signed.upload, headers: { ...signed.upload.headers, "content-type": "text/html" } };
    expect((await browserPut(fake, wrongType, MP4)).status).toBe(403);
    expect(fake.objects.size).toBe(0);
  });

  it("reads only the first bytes of a large file, and the size of an empty one", async () => {
    const { fake, storage } = setup();
    const large = new Uint8Array(5000).fill(7);
    large.set(MP4);
    const signed = await storage.createUpload?.({
      mimeType: "video/mp4",
      size: large.length,
      projectName: "p",
      clientId: "m-1",
    });
    if (!signed) throw new Error("no direct upload");
    await browserPut(fake, signed.upload, large);
    const found = await storage.inspect?.(signed.url);
    expect(found?.size).toBe(5000);
    expect(found?.head.length).toBe(64);
    expect(fake.requests.at(-1)?.headers.get("range")).toBe("bytes=0-63");

    const empty = await storage.createUpload?.({ mimeType: "video/mp4", size: 0, projectName: "p", clientId: "m-1" });
    if (!empty) throw new Error("no direct upload");
    await browserPut(fake, empty.upload, new Uint8Array());
    expect(await storage.inspect?.(empty.url)).toEqual({ size: 0, head: new Uint8Array() });
  });

  it("inspects nothing but its own URLs", async () => {
    const { storage } = setup();
    expect(await storage.inspect?.("https://elsewhere.example.com/siteping-media-x.mp4")).toBeNull();
  });

  it("is off by default, and refused over a backend that cannot sign uploads or for a validity out of range", () => {
    const memory = createMemoryObjectStore({ publicBaseUrl: BASE });
    expect(createMediaStorage(memory).createUpload).toBeUndefined();
    expect(() => createMediaStorage(memory, { directUpload: true })).toThrow(/signs uploads/);
    const s3 = createS3ObjectStore({
      endpoint: "https://account.r2.cloudflarestorage.com",
      bucket: "media",
      publicBaseUrl: "https://media.example.com",
      ...s3Credentials,
    });
    expect(() => createMediaStorage(s3, { directUpload: { expiresInSeconds: 30 } })).toThrow(/from 60 to 3600/);
    expect(createMediaStorage(s3, { directUpload: { expiresInSeconds: 3600 } }).createUpload).toBeTypeOf("function");
  });
});
