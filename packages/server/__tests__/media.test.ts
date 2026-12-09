import { MemoryStore } from "@siteping/adapter-memory";
import type {
  CommentResponse,
  FeedbackResponse,
  FeedbackResponseList,
  MediaAttachment,
  MediaStorage,
} from "@siteping/core";
import { describe, expect, it, vi } from "vitest";
import { responseSchemas } from "../scripts/openapi.js";
import {
  createSitepingHandler,
  isSitepingConfigError,
  type SitepingAuthorizationContext,
  type SitepingHandler,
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
  const files = new Map<string, { bytes: Uint8Array; mimeType: string; projectName: string; clientId: string }>();
  let next = 0;
  const storage: MediaStorage & { files: typeof files } = {
    files,
    async upload(bytes, { mimeType, projectName, clientId }) {
      next += 1;
      const url = `${MEDIA_BASE}/file-${next}-${Math.random().toString(16).slice(2)}`;
      files.set(url, { bytes: bytes.slice(), mimeType, projectName, clientId });
      return { url };
    },
    owns: (url, clientId) => files.get(url)?.clientId === clientId,
    async delete(url) {
      files.delete(url);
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
      headers: { "Content-Type": contentType, ...headers },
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
      expect(storage.files.get(attachment.url)).toEqual({ bytes, mimeType, projectName: PROJECT, clientId: "c-1" });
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
