import { readFileSync } from "node:fs";
import { MemoryStore } from "@siteping/adapter-memory";
import type {
  CommentResponse,
  FeedbackResponse,
  FeedbackResponseList,
  MediaAttachment,
  MediaStorage,
} from "@siteping/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { responseSchemas } from "../scripts/openapi.js";
import {
  createMemoryUploadLimiter,
  createSitepingHandler,
  isSitepingConfigError,
  type SitepingAuthorizationContext,
  type SitepingHandler,
  type SitepingMediaSweepOptions,
} from "../src/index.js";
import { validPayloadNoAnnotations } from "./fixtures.js";

const ENDPOINT = "http://localhost/api/siteping";
const PROJECT = validPayloadNoAnnotations.projectName;
const MEDIA_BASE = "https://media.example.com/files";

// Smallest files each signature check accepts: the magic bytes, then padding.
const PNG = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]);
const JPEG = Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, 0, 16]);
const GIF = new TextEncoder().encode("GIF89a\u0001\u0000");
const WEBP = new TextEncoder().encode("RIFF\u0000\u0000\u0000\u0000WEBPVP8 ");
const MP4 = Uint8Array.from([0, 0, 0, 0x18, ...new TextEncoder().encode("ftypisom"), 0, 0, 0, 0]);
const MOV = Uint8Array.from([0, 0, 0, 0x14, ...new TextEncoder().encode("ftypqt  "), 0, 0, 0, 0]);
const WEBM = Uint8Array.from([0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x86, 0x81]);

/** An in-memory `MediaStorage`: random URLs under `MEDIA_BASE`, owned for the message they were uploaded for. */
function memoryMedia() {
  const files = new Map<
    string,
    { bytes: Uint8Array; mimeType: string; projectName: string; clientId: string; storedAt: Date }
  >();
  let next = 0;
  const storage: MediaStorage & { files: typeof files } = {
    files,
    async upload(bytes, { mimeType, projectName, clientId }) {
      next += 1;
      const url = `${MEDIA_BASE}/file-${next}-${Math.random().toString(16).slice(2)}`;
      files.set(url, { bytes: bytes.slice(), mimeType, projectName, clientId, storedAt: new Date() });
      return { url };
    },
    owns: (url, clientId) => files.get(url)?.clientId === clientId,
    async delete(url) {
      files.delete(url);
    },
    async *listFiles() {
      for (const [url, file] of [...files]) yield { url, storedAt: file.storedAt };
    },
  };
  return storage;
}

const DEFAULT_UPLOAD_CLIENT_ID = "upload-client";

function upload(
  handler: SitepingHandler,
  bytes: Uint8Array,
  contentType: string,
  query: Record<string, string> = { projectName: PROJECT, clientId: DEFAULT_UPLOAD_CLIENT_ID, name: "shot.png" },
  headers: Record<string, string> = {},
): Promise<Response> {
  return handler.POST(
    new Request(`${ENDPOINT}?${new URLSearchParams(query)}`, {
      method: "POST",
      // As an HTTP server hands it over: a Fetch `Request` built here computes no Content-Length.
      headers: { "Content-Type": contentType, "Content-Length": String(bytes.byteLength), ...headers },
      body: bytes.slice(),
    }),
  );
}

function post(handler: SitepingHandler, body: unknown, headers: Record<string, string> = {}): Promise<Response> {
  return handler.POST(
    new Request(ENDPOINT, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...headers },
      body: JSON.stringify(body),
    }),
  );
}

async function uploaded(
  handler: SitepingHandler,
  bytes: Uint8Array,
  contentType: string,
  name: string,
  clientId: string,
) {
  const response = await upload(handler, bytes, contentType, { projectName: PROJECT, clientId, name });
  expect(response.status).toBe(201);
  return (await response.json()) as MediaAttachment;
}

let clientIds = 0;
const nextClientId = () => `media-${++clientIds}`;

async function createFeedback(handler: SitepingHandler, attachments?: MediaAttachment[], clientId = nextClientId()) {
  const response = await post(handler, {
    ...validPayloadNoAnnotations,
    clientId,
    ...(attachments && { attachments }),
  });
  return response;
}

function commentBody(feedbackId: string, overrides: Record<string, unknown> = {}) {
  return {
    projectName: PROJECT,
    feedbackId,
    body: "See the recording",
    authorName: "Bob",
    authorEmail: "bob@example.com",
    clientId: nextClientId(),
    ...overrides,
  };
}

describe("media route — POST with a file body", () => {
  it("stores each accepted type and answers the attachment", async () => {
    const storage = memoryMedia();
    const handler = createSitepingHandler({ store: new MemoryStore(), media: { storage } });
    const cases: Array<[Uint8Array, string, "image" | "video"]> = [
      [PNG, "image/png", "image"],
      [JPEG, "image/jpeg", "image"],
      [GIF, "image/gif", "image"],
      [WEBP, "image/webp", "image"],
      [MP4, "video/mp4", "video"],
      [MOV, "video/quicktime", "video"],
      [MP4, "video/quicktime", "video"],
      [WEBM, "video/webm", "video"],
    ];
    for (const [bytes, mimeType, kind] of cases) {
      const response = await upload(handler, bytes, mimeType, {
        projectName: PROJECT,
        clientId: "c-1",
        name: "  clip  ",
      });
      expect(response.status).toBe(201);
      const attachment = responseSchemas.attachment.parse(await response.json());
      expect(attachment).toEqual({ url: expect.any(String), mimeType, kind, name: "clip", size: bytes.byteLength });
      expect(storage.files.get(attachment.url)).toEqual({
        bytes,
        mimeType,
        projectName: PROJECT,
        clientId: "c-1",
        storedAt: expect.any(Date),
      });
    }
  });

  it("stores a photo without its GPS position and a video without its location, at their size", async () => {
    const storage = memoryMedia();
    const handler = createSitepingHandler({ store: new MemoryStore(), media: { storage } });
    const fixture = (name: string) =>
      new Uint8Array(readFileSync(new URL(`../../core/__tests__/fixtures/metadata/${name}`, import.meta.url)));
    const marker = (bytes: Uint8Array, text: string) => Buffer.from(bytes).includes(Buffer.from(text));
    const cases: Array<[string, string, string]> = [
      ["photo.jpg", "image/jpeg", "GPSLatitude"],
      ["photo.png", "image/png", "GPSLatitude"],
      ["photo.webp", "image/webp", "GPSLatitude"],
      ["clip-location.mov", "video/quicktime", "48.8584"],
      ["clip-location.mp4", "video/mp4", "loci"],
    ];
    for (const [name, mimeType, location] of cases) {
      const original = fixture(name);
      expect(marker(original, location)).toBe(true);
      const attachment = await uploaded(handler, original, mimeType, name, "c-strip");
      const stored = storage.files.get(attachment.url)?.bytes;
      if (!stored) throw new Error(`${name} not stored`);
      expect(marker(stored, location)).toBe(false);
      expect(stored.byteLength).toBe(original.byteLength);
      expect(attachment.size).toBe(original.byteLength);
    }
  });

  it("takes the type's parameters and case in stride", async () => {
    const handler = createSitepingHandler({ store: new MemoryStore(), media: { storage: memoryMedia() } });
    const response = await upload(handler, MP4, "Video/MP4; codecs=avc1");
    expect(response.status).toBe(201);
    expect(await response.json()).toMatchObject({ mimeType: "video/mp4", kind: "video" });
  });

  it("names a file `attachment` when the query names none", async () => {
    const handler = createSitepingHandler({ store: new MemoryStore(), media: { storage: memoryMedia() } });
    const response = await upload(handler, PNG, "image/png", { projectName: PROJECT, clientId: "c" });
    expect(await response.json()).toMatchObject({ name: "attachment" });
  });

  it("refuses a type it does not take, an SVG included, before storing anything", async () => {
    const storage = memoryMedia();
    const handler = createSitepingHandler({
      store: new MemoryStore(),
      media: { storage, mimeTypes: ["image/png"] },
    });
    const svg = new TextEncoder().encode("<svg xmlns='http://www.w3.org/2000/svg'><script>alert(1)</script></svg>");
    expect((await upload(handler, svg, "image/svg+xml")).status).toBe(415);
    expect((await upload(handler, MP4, "video/mp4")).status).toBe(415);
    expect((await upload(handler, JPEG, "image/jpeg")).status).toBe(415);
    expect(storage.files.size).toBe(0);
  });

  it("refuses bytes that are not what their type says", async () => {
    const storage = memoryMedia();
    const handler = createSitepingHandler({ store: new MemoryStore(), media: { storage } });
    const html = new TextEncoder().encode("<!doctype html><script>alert(document.domain)</script>");
    const response = await upload(handler, html, "video/mp4");
    expect(response.status).toBe(415);
    expect(await response.json()).toEqual({ error: "The file's content does not match its type" });
    expect((await upload(handler, PNG, "image/jpeg")).status).toBe(415);
    expect(storage.files.size).toBe(0);
  });

  it("refuses an empty file and a file past the limit of its kind", async () => {
    const storage = memoryMedia();
    const handler = createSitepingHandler({
      store: new MemoryStore(),
      media: { storage, maxImageBytes: 16, maxVideoBytes: 32 },
    });
    expect((await upload(handler, new Uint8Array(0), "image/png")).status).toBe(400);
    const bigImage = new Uint8Array(17);
    bigImage.set(PNG);
    expect((await upload(handler, bigImage, "image/png")).status).toBe(413);
    // A video may be larger than an image.
    const video = new Uint8Array(32);
    video.set(MP4);
    expect((await upload(handler, video, "video/mp4")).status).toBe(201);
    const bigVideo = new Uint8Array(33);
    bigVideo.set(MP4);
    expect((await upload(handler, bigVideo, "video/mp4")).status).toBe(413);
    expect(storage.files.size).toBe(1);
  });

  it("refuses an oversized upload on its Content-Length before reading it", async () => {
    const handler = createSitepingHandler({
      store: new MemoryStore(),
      media: { storage: memoryMedia(), maxImageBytes: 16 },
    });
    const response = await handler.POST(
      new Request(`${ENDPOINT}?projectName=${PROJECT}&clientId=c`, {
        method: "POST",
        headers: { "Content-Type": "image/png", "Content-Length": "1000000" },
        body: PNG.slice(),
      }),
    );
    expect(response.status).toBe(413);
  });

  it("validates the project in the query", async () => {
    const handler = createSitepingHandler({ store: new MemoryStore(), media: { storage: memoryMedia() } });
    expect((await upload(handler, PNG, "image/png", { clientId: "c" })).status).toBe(400);
    expect((await upload(handler, PNG, "image/png", { projectName: "x".repeat(500), clientId: "c" })).status).toBe(400);
    // The message the file is for: required, and a URL-safe id like every clientId.
    expect((await upload(handler, PNG, "image/png", { projectName: PROJECT })).status).toBe(400);
    expect((await upload(handler, PNG, "image/png", { projectName: PROJECT, clientId: "../x" })).status).toBe(400);
  });

  it("answers 501 without media storage", async () => {
    const handler = createSitepingHandler({ store: new MemoryStore() });
    const response = await upload(handler, PNG, "image/png");
    expect(response.status).toBe(501);
    expect(await response.json()).toEqual({ error: "Attachments are not supported by this server" });
  });

  it("asks the access policy, as `uploadMedia` for the project", async () => {
    const authorize = vi.fn((context: SitepingAuthorizationContext<{ id: string }>) => context.projectName === "open");
    const handler = createSitepingHandler({
      store: new MemoryStore(),
      access: { authenticate: () => ({ id: "u1" }), authorize },
      media: { storage: memoryMedia() },
    });
    expect((await upload(handler, PNG, "image/png", { projectName: "open", clientId: "c" })).status).toBe(201);
    expect((await upload(handler, PNG, "image/png", { projectName: "closed", clientId: "c" })).status).toBe(403);
    expect(authorize).toHaveBeenCalledWith(expect.objectContaining({ action: "uploadMedia", projectName: "closed" }));
  });

  it("lets an upload through the CSRF guard of an `access` policy, but not a simple form post", async () => {
    const handler = createSitepingHandler({
      store: new MemoryStore(),
      access: { authenticate: () => ({ id: "u1" }) },
      allowedOrigins: ["https://site.example"],
      media: { storage: memoryMedia() },
    });
    const origin = { Origin: "https://site.example" };
    const query = { projectName: PROJECT, clientId: "c" };
    expect((await upload(handler, PNG, "image/png", query, origin)).status).toBe(201);
    expect((await upload(handler, PNG, "image/png", query, { Origin: "https://evil.example" })).status).toBe(403);
    expect((await upload(handler, PNG, "text/plain", query, origin)).status).toBe(415);
  });

  it("answers 500, logged, when the storage fails", async () => {
    const error = vi.fn();
    const storage = memoryMedia();
    storage.upload = async () => {
      throw new Error("bucket down");
    };
    const handler = createSitepingHandler({ store: new MemoryStore(), media: { storage }, logger: { error } });
    expect((await upload(handler, PNG, "image/png")).status).toBe(500);
    expect(error).toHaveBeenCalledWith("[siteping] Failed to store an attachment", expect.anything());
  });
});

describe("attachments on feedbacks and replies", () => {
  it("stores a feedback's attachments, stamps their kind, and serves them on the list", async () => {
    const handler = createSitepingHandler({ store: new MemoryStore(), media: { storage: memoryMedia() } });
    const image = await uploaded(handler, PNG, "image/png", "header.png", "fb-1");
    const video = await uploaded(handler, MP4, "video/mp4", "checkout.mp4", "fb-1");

    // A client claiming the wrong kind does not get it stored; a file listed twice is stored once.
    const response = await createFeedback(handler, [image, { ...video, kind: "image" }, image], "fb-1");
    expect(response.status).toBe(201);
    const feedback = responseSchemas.feedback.parse(await response.json()) as FeedbackResponse;
    expect(feedback.attachments).toEqual([image, video]);

    const listed = (await (
      await handler.GET(new Request(`${ENDPOINT}?projectName=${PROJECT}`))
    ).json()) as FeedbackResponseList;
    expect(listed.feedbacks[0]?.attachments).toEqual([image, video]);
  });

  it("stores a reply's attachments, and a reply that is only attachments", async () => {
    const handler = createSitepingHandler({ store: new MemoryStore(), media: { storage: memoryMedia() } });
    const feedback = (await (await createFeedback(handler)).json()) as FeedbackResponse;
    expect(feedback.attachments).toEqual([]);
    const video = await uploaded(handler, WEBM, "video/webm", "repro.webm", "reply-1");

    const response = await post(
      handler,
      commentBody(feedback.id, { body: "   ", attachments: [video], clientId: "reply-1" }),
    );
    expect(response.status).toBe(201);
    const comment = responseSchemas.comment.parse(await response.json()) as CommentResponse;
    expect(comment).toMatchObject({ body: "", attachments: [video] });
  });

  it("still refuses a reply with neither text nor attachments", async () => {
    const handler = createSitepingHandler({ store: new MemoryStore(), media: { storage: memoryMedia() } });
    const feedback = (await (await createFeedback(handler)).json()) as FeedbackResponse;
    const response = await post(handler, commentBody(feedback.id, { body: " ", attachments: [] }));
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({
      errors: [{ field: "body", message: "A reply needs text or an attachment" }],
    });
  });

  it("refuses an attachment its storage does not own: a message cannot point viewers elsewhere", async () => {
    const handler = createSitepingHandler({ store: new MemoryStore(), media: { storage: memoryMedia() } });
    const forged: MediaAttachment = {
      url: "https://tracker.evil.example/pixel.png",
      mimeType: "image/png",
      kind: "image",
      name: "pixel.png",
      size: 68,
    };
    const created = await createFeedback(handler, [forged]);
    expect(created.status).toBe(400);
    expect(await created.json()).toEqual({ error: "An attachment was not uploaded to this server" });

    const feedback = (await (await createFeedback(handler)).json()) as FeedbackResponse;
    const replied = await post(handler, commentBody(feedback.id, { attachments: [forged] }));
    expect(replied.status).toBe(400);
  });

  it("refuses attachments a server without media storage could not have stored", async () => {
    const handler = createSitepingHandler({ store: new MemoryStore() });
    const attachment: MediaAttachment = {
      url: `${MEDIA_BASE}/file`,
      mimeType: "image/png",
      kind: "image",
      name: "a.png",
      size: 1,
    };
    const response = await createFeedback(handler, [attachment]);
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: "Attachments are not supported by this server" });
  });

  it("refuses an attachment of a type the server stopped taking", async () => {
    const storage = memoryMedia();
    const before = createSitepingHandler({ store: new MemoryStore(), media: { storage } });
    const video = await uploaded(before, MP4, "video/mp4", "clip.mp4", "fb-2");
    const after = createSitepingHandler({ store: new MemoryStore(), media: { storage, mimeTypes: ["image/png"] } });
    expect((await createFeedback(after, [video], "fb-2")).status).toBe(400);
  });

  it("refuses more attachments than a message carries, and a non-http URL", async () => {
    const storage = memoryMedia();
    const handler = createSitepingHandler({ store: new MemoryStore(), media: { storage } });
    const image = await uploaded(handler, PNG, "image/png", "a.png", "fb-3");
    expect(
      (
        await createFeedback(
          handler,
          Array.from({ length: 7 }, () => image),
          "fb-3",
        )
      ).status,
    ).toBe(400);
    expect((await createFeedback(handler, [{ ...image, url: "javascript:alert(1)" }], "fb-3")).status).toBe(400);
  });

  it("refuses a file uploaded for another message: each file belongs to one record", async () => {
    const handler = createSitepingHandler({ store: new MemoryStore(), media: { storage: memoryMedia() } });
    const image = await uploaded(handler, PNG, "image/png", "a.png", "owner");
    const stolen = await createFeedback(handler, [image], "someone-else");
    expect(stolen.status).toBe(400);
    expect(await stolen.json()).toEqual({ error: "An attachment was not uploaded to this server" });
    expect((await createFeedback(handler, [image], "owner")).status).toBe(201);
    // The owner's replay resolves to the stored record; nobody else may claim the file.
    const feedback = (await (await createFeedback(handler, [], "other")).json()) as FeedbackResponse;
    expect((await post(handler, commentBody(feedback.id, { attachments: [image] }))).status).toBe(400);
  });

  it("advertises what it accepts on the list, and nothing without storage", async () => {
    const withMedia = createSitepingHandler({
      store: new MemoryStore(),
      media: { storage: memoryMedia(), mimeTypes: ["image/png", "video/mp4"], maxVideoBytes: 1024 },
    });
    const listed = responseSchemas.feedbackList.parse(
      await (await withMedia.GET(new Request(`${ENDPOINT}?projectName=${PROJECT}`))).json(),
    );
    expect(listed.protocol).toBe(2);
    expect(listed.capabilities.attachments).toEqual({
      mimeTypes: ["image/png", "video/mp4"],
      maxImageBytes: 10 * 1024 * 1024,
      maxVideoBytes: 1024,
      maxPerMessage: 6,
      recording: true,
    });

    const without = createSitepingHandler({ store: new MemoryStore() });
    const plain = (await (
      await without.GET(new Request(`${ENDPOINT}?projectName=${PROJECT}`))
    ).json()) as FeedbackResponseList;
    expect(plain.capabilities?.attachments).toBeNull();
  });
});

describe("media options", () => {
  const configError = (media: unknown) => {
    try {
      createSitepingHandler({ store: new MemoryStore(), media: media as never });
    } catch (error) {
      return isSitepingConfigError(error) ? error.code : error;
    }
    return null;
  };

  it("refuse a store that keeps no attachments — a Prisma schema not synced, a custom store", () => {
    // A store like any other, but without `attachmentUrls`.
    const store = new Proxy(new MemoryStore(), {
      get: (target, property, receiver) =>
        property === "attachmentUrls" ? undefined : Reflect.get(target, property, receiver),
    });
    try {
      createSitepingHandler({ store, media: { storage: memoryMedia() } });
      expect.unreachable();
    } catch (error) {
      expect(isSitepingConfigError(error) && error.code).toBe("CONFIG_MEDIA_INVALID");
      expect(String(error)).toMatch(/npx @siteping\/cli sync/);
    }
  });

  it("refuse a storage that cannot upload or tell its own URLs", () => {
    expect(configError({ storage: {} })).toBe("CONFIG_MEDIA_INVALID");
    expect(configError({ storage: { upload: async () => ({ url: "" }) } })).toBe("CONFIG_MEDIA_INVALID");
  });

  it("refuse limits that could not enforce anything, and types that are not attachments", () => {
    const storage = memoryMedia();
    expect(configError({ storage, maxImageBytes: Number.NaN })).toBe("CONFIG_MEDIA_INVALID");
    expect(configError({ storage, maxVideoBytes: 0 })).toBe("CONFIG_MEDIA_INVALID");
    expect(configError({ storage, mimeTypes: ["image/svg+xml"] })).toBe("CONFIG_MEDIA_INVALID");
    expect(configError({ storage, mimeTypes: [] })).toBe("CONFIG_MEDIA_INVALID");
    expect(configError({ storage, mimeTypes: ["IMAGE/PNG"] })).toBeNull();
  });
});

describe("attachments go with their messages", () => {
  /** A handler with media over a fresh memory store, and helpers to fill it. */
  async function setup(options: { failDelete?: boolean } = {}) {
    const storage = memoryMedia();
    if (options.failDelete) {
      storage.delete = async () => {
        throw new Error("bucket down");
      };
    }
    const error = vi.fn();
    const handler = createSitepingHandler({
      store: new MemoryStore(),
      media: { storage },
      requireAuthForDestructive: false,
      logger: { error },
    });
    const feedbackWithFiles = async (clientId: string, projectName = PROJECT) => {
      const files = [
        await uploaded(handler, PNG, "image/png", "a.png", clientId),
        await uploaded(handler, MP4, "video/mp4", "b.mp4", clientId),
      ];
      const response = await post(handler, { ...validPayloadNoAnnotations, projectName, clientId, attachments: files });
      expect(response.status).toBe(201);
      return { feedback: (await response.json()) as FeedbackResponse, files };
    };
    const replyWithFile = async (feedbackId: string, clientId: string) => {
      const file = await uploaded(handler, WEBM, "video/webm", "r.webm", clientId);
      const response = await post(handler, commentBody(feedbackId, { attachments: [file], clientId }));
      expect(response.status).toBe(201);
      return { comment: (await response.json()) as CommentResponse, file };
    };
    const remove = (body: unknown) =>
      handler.DELETE(
        new Request(ENDPOINT, {
          method: "DELETE",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        }),
      );
    return { storage, handler, error, feedbackWithFiles, replyWithFile, remove };
  }

  it("deleting a reply deletes its files, and only them", async () => {
    const { storage, feedbackWithFiles, replyWithFile, remove } = await setup();
    const { feedback, files } = await feedbackWithFiles("fb-a");
    const { comment, file } = await replyWithFile(feedback.id, "reply-a");
    expect((await remove({ projectName: PROJECT, feedbackId: feedback.id, commentId: comment.id })).status).toBe(200);
    expect(storage.files.has(file.url)).toBe(false);
    for (const kept of files) expect(storage.files.has(kept.url)).toBe(true);
  });

  it("deleting a feedback deletes its files and its thread's", async () => {
    const { storage, feedbackWithFiles, replyWithFile, remove } = await setup();
    const { feedback, files } = await feedbackWithFiles("fb-b");
    const other = await feedbackWithFiles("fb-c");
    const { file } = await replyWithFile(feedback.id, "reply-b");
    expect((await remove({ projectName: PROJECT, id: feedback.id })).status).toBe(200);
    for (const gone of [...files, file]) expect(storage.files.has(gone.url)).toBe(false);
    for (const kept of other.files) expect(storage.files.has(kept.url)).toBe(true);
  });

  it("deleting a project deletes every file of it, and no other project's", async () => {
    const { storage, feedbackWithFiles, replyWithFile, remove } = await setup();
    const a = await feedbackWithFiles("fb-d");
    const { file } = await replyWithFile(a.feedback.id, "reply-d");
    const elsewhere = await feedbackWithFiles("fb-e", "another-project");
    expect((await remove({ projectName: PROJECT, deleteAll: true })).status).toBe(200);
    for (const gone of [...a.files, file]) expect(storage.files.has(gone.url)).toBe(false);
    for (const kept of elsewhere.files) expect(storage.files.has(kept.url)).toBe(true);
  });

  it("a file that cannot be deleted is logged, and the delete still succeeds", async () => {
    const { feedbackWithFiles, remove, error } = await setup({ failDelete: true });
    const { feedback } = await feedbackWithFiles("fb-f");
    expect((await remove({ projectName: PROJECT, id: feedback.id })).status).toBe(200);
    expect(error).toHaveBeenCalledWith(
      "[siteping] Failed to delete an attachment",
      expect.objectContaining({ url: expect.stringContaining(MEDIA_BASE) }),
    );
  });
});

describe("the upload budget", () => {
  const smallFile = () => upload(handlerUnderTest, PNG, "image/png");
  let handlerUnderTest: SitepingHandler;

  it("refuses past the uploads of the window, per project by default, with Retry-After", async () => {
    handlerUnderTest = createSitepingHandler({
      store: new MemoryStore(),
      media: { storage: memoryMedia(), uploadLimit: { maxUploads: 2 } },
    });
    expect((await smallFile()).status).toBe(201);
    expect((await smallFile()).status).toBe(201);
    const refused = await smallFile();
    expect(refused.status).toBe(429);
    expect(await refused.json()).toEqual({ error: "Too many uploads, try again later" });
    expect(Number(refused.headers.get("Retry-After"))).toBeGreaterThan(3000);
    // Another project has its own budget.
    expect((await upload(handlerUnderTest, PNG, "image/png", { projectName: "elsewhere", clientId: "c" })).status).toBe(
      201,
    );
  });

  it("counts the bytes an upload announces, before reading it", async () => {
    const storage = memoryMedia();
    handlerUnderTest = createSitepingHandler({
      store: new MemoryStore(),
      media: { storage, uploadLimit: { maxBytes: PNG.byteLength * 2 } },
    });
    expect((await smallFile()).status).toBe(201);
    expect((await smallFile()).status).toBe(201);
    expect((await smallFile()).status).toBe(429);
    expect(storage.files.size).toBe(2);
  });

  it("does not count the project side: a request carrying the apiKey", async () => {
    handlerUnderTest = createSitepingHandler({
      store: new MemoryStore(),
      apiKey: "key",
      media: { storage: memoryMedia(), uploadLimit: { maxUploads: 1 } },
    });
    const query = { projectName: PROJECT, clientId: "c" };
    expect((await upload(handlerUnderTest, PNG, "image/png", query)).status).toBe(201);
    expect((await upload(handlerUnderTest, PNG, "image/png", query)).status).toBe(429);
    for (let n = 0; n < 3; n++) {
      expect((await upload(handlerUnderTest, PNG, "image/png", query, { Authorization: "Bearer key" })).status).toBe(
        201,
      );
    }
  });

  it("keys the budget as told — a header the proxy sets — and hands a custom limiter key and bytes", async () => {
    handlerUnderTest = createSitepingHandler({
      store: new MemoryStore(),
      media: {
        storage: memoryMedia(),
        uploadLimit: { maxUploads: 1, key: (request) => request.headers.get("CF-Connecting-IP") ?? "unknown" },
      },
    });
    const from = (ip: string) =>
      upload(handlerUnderTest, PNG, "image/png", { projectName: PROJECT, clientId: "c" }, { "CF-Connecting-IP": ip });
    expect((await from("1.1.1.1")).status).toBe(201);
    expect((await from("1.1.1.1")).status).toBe(429);
    expect((await from("2.2.2.2")).status).toBe(201);

    const take = vi.fn(() => null);
    handlerUnderTest = createSitepingHandler({
      store: new MemoryStore(),
      media: { storage: memoryMedia(), uploadLimit: { limiter: { take } } },
    });
    expect((await smallFile()).status).toBe(201);
    expect(take).toHaveBeenCalledWith(`project:${PROJECT}`, PNG.byteLength);
  });

  it("counts the most an upload may be when it announces no length", async () => {
    const take = vi.fn(() => null);
    handlerUnderTest = createSitepingHandler({
      store: new MemoryStore(),
      media: { storage: memoryMedia(), maxImageBytes: 4096, uploadLimit: { limiter: { take } } },
    });
    const response = await handlerUnderTest.POST(
      new Request(`${ENDPOINT}?projectName=${PROJECT}&clientId=c`, {
        method: "POST",
        headers: { "Content-Type": "image/png" },
        body: PNG.slice(),
      }),
    );
    expect(response.status).toBe(201);
    expect(take).toHaveBeenCalledWith(`project:${PROJECT}`, 4096);
  });

  it("can be turned off", async () => {
    handlerUnderTest = createSitepingHandler({
      store: new MemoryStore(),
      media: { storage: memoryMedia(), uploadLimit: false },
    });
    for (let n = 0; n < 5; n++) expect((await smallFile()).status).toBe(201);
  });

  it("opens a new window once the last one passed, and refuses limits that could not hold", () => {
    let time = 0;
    const limiter = createMemoryUploadLimiter({ maxUploads: 1, windowMs: 1000, now: () => time });
    expect(limiter.take("k", 1)).toBeNull();
    expect(limiter.take("k", 1)).toBe(1000);
    time = 400;
    expect(limiter.take("k", 1)).toBe(600);
    time = 1000;
    expect(limiter.take("k", 1)).toBeNull();
    for (const bad of [{ maxUploads: 0 }, { maxBytes: Number.NaN }, { windowMs: -1 }]) {
      expect(() => createMemoryUploadLimiter(bad)).toThrow(/positive integer/);
    }
    expect(() =>
      createSitepingHandler({
        store: new MemoryStore(),
        media: { storage: memoryMedia(), uploadLimit: { limiter: {} as never } },
      }),
    ).toThrow(/limiter/);
  });
});

describe("a database ahead of its migration", () => {
  /** A memory store whose database "lacks" the attachments columns until `migrated` is set. */
  function storeAwaitingMigration() {
    const state = { migrated: false };
    const memory = new MemoryStore();
    const store = new Proxy(memory, {
      get: (target, property, receiver) =>
        property === "canKeepAttachments"
          ? async () => state.migrated
          : (Reflect.get(target, property, receiver) as unknown),
    });
    return { store, state };
  }

  it("keeps feedback working, advertises no attachments and refuses uploads with 503 — until migrated", async () => {
    const { store, state } = storeAwaitingMigration();
    const storage = memoryMedia();
    const handler = createSitepingHandler({ store, media: { storage } });
    const list = async () =>
      (await (await handler.GET(new Request(`${ENDPOINT}?projectName=${PROJECT}`))).json()) as FeedbackResponseList;

    expect((await createFeedback(handler)).status).toBe(201);
    expect((await list()).capabilities?.attachments).toBeNull();
    const refused = await upload(handler, PNG, "image/png");
    expect(refused.status).toBe(503);
    expect(await refused.json()).toEqual({ error: "Attachments are unavailable until the database is migrated" });
    expect(storage.files.size).toBe(0);

    state.migrated = true;
    expect((await list()).capabilities?.attachments).toMatchObject({ maxPerMessage: 6 });
    const image = await uploaded(handler, PNG, "image/png", "a.png", "after-migration");
    expect((await createFeedback(handler, [image], "after-migration")).status).toBe(201);
  });

  it("answers 503 to a message carrying attachments uploaded before the database went back", async () => {
    const { store, state } = storeAwaitingMigration();
    state.migrated = true;
    const handler = createSitepingHandler({ store, media: { storage: memoryMedia() } });
    const image = await uploaded(handler, PNG, "image/png", "a.png", "stale");
    state.migrated = false;
    const created = await createFeedback(handler, [image], "stale");
    expect(created.status).toBe(503);
    // Without attachments, the same feedback goes through.
    expect((await createFeedback(handler, [], "stale")).status).toBe(201);
  });
});

describe("cleaning up uploads no message holds", () => {
  const HOUR = 60 * 60 * 1000;

  afterEach(() => {
    vi.useRealTimers();
  });

  /** A handler over a memory store and media storage, with a file attached to a feedback and one abandoned. */
  async function setup(sweep?: SitepingMediaSweepOptions | false) {
    const storage = memoryMedia();
    const error = vi.fn();
    const waitUntil = vi.fn();
    const handler = createSitepingHandler({
      store: new MemoryStore(),
      media: { storage, ...(sweep !== undefined && { sweep }) },
      logger: { error },
      waitUntil,
    });
    const kept = await uploaded(handler, PNG, "image/png", "kept.png", "sent");
    expect((await createFeedback(handler, [kept], "sent")).status).toBe(201);
    const abandoned = await uploaded(handler, PNG, "image/png", "abandoned.png", "never-sent");
    return { storage, handler, kept, abandoned, error, waitUntil };
  }

  it("sweepMedia() removes the old files no message references, and keeps the rest", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const { storage, handler, kept, abandoned } = await setup(false);

    // Within the grace period, nothing goes.
    expect(await handler.sweepMedia()).toEqual({ scanned: 2, removed: [], failed: [] });

    vi.setSystemTime(Date.now() + 25 * HOUR);
    expect(await handler.sweepMedia({ dryRun: true })).toEqual({ scanned: 2, removed: [abandoned.url], failed: [] });
    expect(storage.files.size).toBe(2);
    expect(await handler.sweepMedia()).toEqual({ scanned: 2, removed: [abandoned.url], failed: [] });
    expect([...storage.files.keys()]).toEqual([kept.url]);
  });

  it("runs on its own after an upload, at most once per interval, through waitUntil", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const { storage, handler, kept, abandoned, waitUntil } = await setup({ everyMs: 6 * HOUR, olderThanMs: HOUR });
    // The setup's first upload started a sweep (nothing old yet); the second one was within the interval.
    expect(waitUntil).toHaveBeenCalledOnce();
    await waitUntil.mock.calls[0]?.[0];
    expect(storage.files.has(abandoned.url)).toBe(true);

    vi.setSystemTime(Date.now() + 2 * HOUR);
    await uploaded(handler, PNG, "image/png", "c.png", "other");
    expect(waitUntil).toHaveBeenCalledOnce();

    vi.setSystemTime(Date.now() + 5 * HOUR);
    await uploaded(handler, PNG, "image/png", "d.png", "another");
    expect(waitUntil).toHaveBeenCalledTimes(2);
    await waitUntil.mock.calls[1]?.[0];
    expect(storage.files.has(abandoned.url)).toBe(false);
    expect(storage.files.has(kept.url)).toBe(true);
  });

  it("is off with `sweep: false`, and with a storage that cannot list its files", async () => {
    const off = await setup(false);
    expect(off.waitUntil).not.toHaveBeenCalled();

    const storage = memoryMedia();
    const { listFiles: _listFiles, ...unlistable } = storage;
    const handler = createSitepingHandler({ store: new MemoryStore(), media: { storage: unlistable } });
    expect((await upload(handler, PNG, "image/png")).status).toBe(201);
    await expect(handler.sweepMedia()).rejects.toThrow(/cannot list or delete/);
    await expect(createSitepingHandler({ store: new MemoryStore() }).sweepMedia()).rejects.toThrow(/no `media`/);
  });

  it("skips a database without the attachments columns, where every file would look unattached", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const storage = memoryMedia();
    let migrated = true;
    const store = new Proxy(new MemoryStore(), {
      get: (target, property, receiver) =>
        property === "canKeepAttachments" ? async () => migrated : (Reflect.get(target, property, receiver) as unknown),
    });
    const handler = createSitepingHandler({ store, media: { storage, sweep: false } });
    await uploaded(handler, PNG, "image/png", "a.png", "x");
    migrated = false;
    vi.setSystemTime(Date.now() + 25 * HOUR);
    expect(await handler.sweepMedia()).toEqual({ scanned: 0, removed: [], failed: [], skipped: "not-migrated" });
    expect(storage.files.size).toBe(1);
  });

  it("logs the files it could not remove and goes on", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const { storage, handler, error } = await setup(false);
    await uploaded(handler, PNG, "image/png", "e.png", "also-never-sent");
    const remove = storage.delete?.bind(storage);
    let calls = 0;
    storage.delete = async (url) => {
      calls += 1;
      if (calls === 1) throw new Error("bucket down");
      await remove?.(url);
    };
    vi.setSystemTime(Date.now() + 25 * HOUR);
    const result = await handler.sweepMedia();
    expect(result.removed).toHaveLength(1);
    expect(result.failed).toHaveLength(1);
    expect(error).toHaveBeenCalledWith(
      "[siteping] Media sweep: some unattached uploads could not be removed",
      expect.objectContaining({ urls: result.failed }),
    );
  });

  it("refuses an interval or a grace period that could not work", () => {
    for (const sweep of [{ everyMs: 0 }, { olderThanMs: Number.NaN }]) {
      expect(() =>
        createSitepingHandler({ store: new MemoryStore(), media: { storage: memoryMedia(), sweep } }),
      ).toThrow(/must be a positive number/);
    }
  });
});

/**
 * A `memoryMedia` that also signs direct uploads: `createUpload` reserves a
 * URL bound to the message, `arrive` stands in for the browser's PUT to the
 * storage, `inspect` reports what arrived.
 */
function directMedia() {
  const storage = memoryMedia();
  const pending = new Map<string, { clientId: string; mimeType: string; size: number }>();
  const arrived = new Map<string, Uint8Array>();
  const owns = storage.owns;
  return Object.assign(storage, {
    pending,
    arrived,
    async createUpload({ mimeType, size, clientId }: { mimeType: string; size: number; clientId: string }) {
      const url = `${MEDIA_BASE}/direct-${pending.size + 1}`;
      pending.set(url, { clientId, mimeType, size });
      return {
        url,
        upload: {
          method: "PUT" as const,
          url: `https://bucket.example.com/direct-${pending.size}?X-Amz-Signature=fake`,
          headers: { "content-type": mimeType },
          expiresAt: new Date(Date.now() + 600_000).toISOString(),
        },
      };
    },
    arrive(url: string, bytes: Uint8Array) {
      arrived.set(url, bytes);
    },
    async inspect(url: string) {
      const bytes = arrived.get(url);
      return bytes ? { size: bytes.byteLength, head: bytes.slice(0, 64) } : null;
    },
    owns: (url: string, clientId: string) => pending.get(url)?.clientId === clientId || owns(url, clientId),
    async delete(url: string) {
      arrived.delete(url);
      storage.files.delete(url);
    },
  });
}

const startBody = (overrides: Record<string, unknown> = {}) => ({
  upload: "start",
  projectName: PROJECT,
  clientId: "direct-client",
  name: "clip.mp4",
  mimeType: "video/mp4",
  size: MP4.byteLength,
  ...overrides,
});

describe("direct uploads — straight to the storage", () => {
  it("signs an upload, then hands out the attachment for what arrived", async () => {
    const storage = directMedia();
    const handler = createSitepingHandler({ store: new MemoryStore(), media: { storage } });

    const started = await post(handler, startBody());
    expect(started.status).toBe(201);
    const signed = responseSchemas.directUpload.parse(await started.json());
    expect(signed.upload).toMatchObject({ method: "PUT", headers: { "content-type": "video/mp4" } });
    expect(storage.pending.get(signed.url)).toEqual({
      clientId: "direct-client",
      mimeType: "video/mp4",
      size: MP4.byteLength,
    });

    storage.arrive(signed.url, MP4);
    const finished = await post(handler, { ...startBody({ size: undefined }), upload: "finish", url: signed.url });
    expect(finished.status).toBe(201);
    const attachment = responseSchemas.attachment.parse(await finished.json());
    expect(attachment).toEqual({
      url: signed.url,
      mimeType: "video/mp4",
      kind: "video",
      name: "clip.mp4",
      size: MP4.byteLength,
    });

    // The message it was signed for carries it; it shows on the list.
    const created = await createFeedback(handler, [attachment], "direct-client");
    expect(created.status).toBe(201);
    expect(((await created.json()) as FeedbackResponse).attachments).toEqual([attachment]);
  });

  it("advertises direct uploads only over a storage that signs them", async () => {
    const list = async (storage: MediaStorage) => {
      const handler = createSitepingHandler({ store: new MemoryStore(), media: { storage } });
      const response = await handler.GET(new Request(`${ENDPOINT}?projectName=${PROJECT}`));
      return ((await response.json()) as FeedbackResponseList).capabilities?.attachments;
    };
    expect((await list(directMedia()))?.directUpload).toBe(true);
    expect(await list(memoryMedia())).not.toHaveProperty("directUpload");
  });

  it("refuses to start what the media route would refuse", async () => {
    const handler = createSitepingHandler({
      store: new MemoryStore(),
      media: { storage: directMedia(), maxVideoBytes: 1000, mimeTypes: ["video/mp4", "image/png"] },
    });
    expect((await post(handler, startBody({ mimeType: "image/svg+xml" }))).status).toBe(415);
    expect((await post(handler, startBody({ mimeType: "video/webm" }))).status).toBe(415);
    expect((await post(handler, startBody({ size: 1001 }))).status).toBe(413);
    expect((await post(handler, startBody({ size: 0 }))).status).toBe(400);
    expect((await post(handler, startBody({ clientId: "../etc" }))).status).toBe(400);
    expect((await post(handler, startBody({ upload: "resume" }))).status).toBe(400);
    expect((await post(handler, startBody({ size: 1000 }))).status).toBe(201);
  });

  it("leaves a feedback that carries a field named `upload` of its own a feedback", async () => {
    const handler = createSitepingHandler({ store: new MemoryStore(), media: { storage: directMedia() } });
    const response = await post(handler, { ...validPayloadNoAnnotations, clientId: nextClientId(), upload: "v2" });
    expect(response.status).toBe(201);
    expect(((await response.json()) as FeedbackResponse).message).toBe(validPayloadNoAnnotations.message);
  });

  it("answers 501 over a storage that does not sign uploads, and without media", async () => {
    const proxied = createSitepingHandler({ store: new MemoryStore(), media: { storage: memoryMedia() } });
    expect((await post(proxied, startBody())).status).toBe(501);
    const none = createSitepingHandler({ store: new MemoryStore() });
    expect((await post(none, startBody())).status).toBe(501);
  });

  it("counts a start against the upload budget, by its declared size", async () => {
    const handler = createSitepingHandler({
      store: new MemoryStore(),
      media: { storage: directMedia(), uploadLimit: { maxBytes: 100 } },
    });
    expect((await post(handler, startBody({ size: 60 }))).status).toBe(201);
    const refused = await post(handler, startBody({ size: 60 }));
    expect(refused.status).toBe(429);
    expect(Number(refused.headers.get("Retry-After"))).toBeGreaterThan(0);
  });

  it("asks the access policy, as `uploadMedia` for the project, at both steps", async () => {
    const authorize = vi.fn(
      async ({ action }: SitepingAuthorizationContext<{ id: string }>) => action !== "uploadMedia",
    );
    const handler = createSitepingHandler({
      store: new MemoryStore(),
      media: { storage: directMedia() },
      access: { authenticate: async () => ({ id: "u" }), authorize },
      allowedOrigins: ["http://localhost"],
    });
    const headers = { Origin: "http://localhost" };
    expect((await post(handler, startBody(), headers)).status).toBe(403);
    expect((await post(handler, { ...startBody(), upload: "finish", url: `${MEDIA_BASE}/x` }, headers)).status).toBe(
      403,
    );
    expect(authorize).toHaveBeenCalledWith(expect.objectContaining({ action: "uploadMedia", projectName: PROJECT }));
  });

  it("refuses to finish a file signed for another message, or not there", async () => {
    const storage = directMedia();
    const handler = createSitepingHandler({ store: new MemoryStore(), media: { storage } });
    const signed = (await (await post(handler, startBody())).json()) as { url: string };
    const finish = (overrides: Record<string, unknown> = {}) =>
      post(handler, { ...startBody(), upload: "finish", url: signed.url, ...overrides });

    expect((await finish({ clientId: "someone-else" })).status).toBe(400);
    expect((await finish()).status).toBe(404); // not uploaded yet
    storage.arrive(signed.url, MP4);
    expect((await finish()).status).toBe(201);
  });

  it("deletes what arrived when it is empty, too large or not what was declared", async () => {
    const storage = directMedia();
    const handler = createSitepingHandler({ store: new MemoryStore(), media: { storage, maxImageBytes: 64 } });
    const cases: Array<[Uint8Array, string, number]> = [
      [new Uint8Array(), "image/png", 400],
      [Uint8Array.from([...PNG, ...new Uint8Array(100)]), "image/png", 413],
      [MP4, "image/png", 415],
    ];
    for (const [bytes, mimeType, status] of cases) {
      const signed = (await (await post(handler, startBody({ mimeType, size: 10 }))).json()) as { url: string };
      storage.arrive(signed.url, bytes);
      const finished = await post(handler, { ...startBody({ mimeType }), upload: "finish", url: signed.url });
      expect(finished.status).toBe(status);
      expect(storage.arrived.has(signed.url)).toBe(false);
    }
  });

  it("refuse a storage that signs uploads it could not check", () => {
    const { inspect: _inspect, ...halfway } = directMedia();
    expect(() => createSitepingHandler({ store: new MemoryStore(), media: { storage: halfway } })).toThrow(
      /both `createUpload` and `inspect`/,
    );
  });
});

describe("media on a serverless platform", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  const capabilitiesOf = async (media: Parameters<typeof createSitepingHandler>[0]["media"]) => {
    const handler = createSitepingHandler({ store: new MemoryStore(), media });
    const listed = (await (
      await handler.GET(new Request(`${ENDPOINT}?projectName=${PROJECT}`))
    ).json()) as FeedbackResponseList;
    return listed.capabilities?.attachments;
  };

  it.each([
    ["Vercel", "VERCEL", "1"],
    ["Netlify", "NETLIFY", "true"],
    ["AWS Lambda", "AWS_LAMBDA_FUNCTION_NAME", "siteping-api"],
  ])(
    "on %s, through the handler: 4 MiB files and no recording by default, said once",
    async (name, variable, value) => {
      vi.stubEnv(variable, value);
      const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
      const attachments = await capabilitiesOf({ storage: memoryMedia() });
      expect(attachments).toMatchObject({ maxImageBytes: 4 * 1024 * 1024, maxVideoBytes: 4 * 1024 * 1024 });
      expect(attachments).not.toHaveProperty("recording");
      expect(warn).toHaveBeenCalledTimes(1);
      expect(String(warn.mock.calls[0]?.[0])).toContain(`${name} caps request bodies`);
      expect(String(warn.mock.calls[0]?.[0])).toContain("directUpload: true");
    },
  );

  it("refuses at the media route what the platform would have", async () => {
    vi.stubEnv("VERCEL", "1");
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const handler = createSitepingHandler({ store: new MemoryStore(), media: { storage: memoryMedia() } });
    const tooLarge = new Uint8Array(4 * 1024 * 1024 + 1);
    tooLarge.set(MP4);
    expect((await upload(handler, tooLarge, "video/mp4")).status).toBe(413);
  });

  it("keeps the usual defaults over direct uploads: files never cross the platform", async () => {
    vi.stubEnv("VERCEL", "1");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const attachments = await capabilitiesOf({ storage: directMedia() });
    expect(attachments).toMatchObject({
      maxImageBytes: 10 * 1024 * 1024,
      maxVideoBytes: 100 * 1024 * 1024,
      directUpload: true,
      recording: true,
    });
    expect(warn).not.toHaveBeenCalled();
  });

  it("keeps what the options set, and says nothing when they set it all", async () => {
    vi.stubEnv("VERCEL", "1");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const attachments = await capabilitiesOf({
      storage: memoryMedia(),
      maxImageBytes: 2048,
      maxVideoBytes: 3 * 1024 * 1024,
      recording: true,
    });
    expect(attachments).toMatchObject({ maxImageBytes: 2048, maxVideoBytes: 3 * 1024 * 1024, recording: true });
    expect(warn).not.toHaveBeenCalled();
  });

  it("turns recording off when asked, anywhere", async () => {
    const attachments = await capabilitiesOf({ storage: memoryMedia(), recording: false });
    expect(attachments).not.toHaveProperty("recording");
    expect(attachments?.maxVideoBytes).toBe(100 * 1024 * 1024);
  });
});

describe("what a store is handed", () => {
  /** A MemoryStore that records the input of each write. */
  function recordingStore() {
    const store = new MemoryStore();
    const inputs: Array<Record<string, unknown>> = [];
    const createFeedback = store.createFeedback.bind(store);
    store.createFeedback = (data) => {
      inputs.push(data as unknown as Record<string, unknown>);
      return createFeedback(data);
    };
    const createIfAbsent = store.createFeedbackIfAbsent.bind(store);
    store.createFeedbackIfAbsent = (data) => {
      inputs.push(data as unknown as Record<string, unknown>);
      return createIfAbsent(data);
    };
    const addIfAbsent = store.addCommentIfAbsent.bind(store);
    store.addCommentIfAbsent = (feedbackId, data) => {
      inputs.push(data as unknown as Record<string, unknown>);
      return addIfAbsent(feedbackId, data);
    };
    return { store, inputs };
  }

  it("no attachments key for a feedback without attachments: a 1.0 store may not know the column", async () => {
    const { store, inputs } = recordingStore();
    const handler = createSitepingHandler({ store, media: { storage: memoryMedia() } });
    expect((await createFeedback(handler)).status).toBe(201);
    expect(inputs.at(-1)).not.toHaveProperty("attachments");
  });

  it("no attachments key for a feedback that sends an empty list", async () => {
    const { store, inputs } = recordingStore();
    const handler = createSitepingHandler({ store });
    expect((await createFeedback(handler, [])).status).toBe(201);
    expect(inputs.at(-1)).not.toHaveProperty("attachments");
  });

  it("no attachments key for a reply without attachments", async () => {
    const { store, inputs } = recordingStore();
    const handler = createSitepingHandler({ store, media: { storage: memoryMedia() } });
    const feedback = (await (await createFeedback(handler)).json()) as FeedbackResponse;
    expect((await post(handler, commentBody(feedback.id))).status).toBe(201);
    expect(inputs.at(-1)).not.toHaveProperty("attachments");
  });

  it("the attachments of a message that carries some", async () => {
    const { store, inputs } = recordingStore();
    const handler = createSitepingHandler({ store, media: { storage: memoryMedia() } });
    const clientId = nextClientId();
    const attachment = await uploaded(handler, PNG, "image/png", "a.png", clientId);
    expect((await createFeedback(handler, [attachment], clientId)).status).toBe(201);
    expect(inputs.at(-1)?.attachments).toEqual([attachment]);
  });
});
