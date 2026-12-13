// @vitest-environment jsdom

import { SitepingNetworkError } from "@siteping/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { uploadDirect, uploadFile } from "../../src/upload.js";

/** An `XMLHttpRequest` the test answers: `respond`, `fail`, `progress`. */
class FakeXhr {
  static last: FakeXhr | undefined;
  static all: FakeXhr[] = [];
  method = "";
  url = "";
  headers: Record<string, string> = {};
  body: unknown;
  status = 0;
  responseText = "";
  aborted = false;
  readonly upload = new EventTarget();
  private readonly events = new EventTarget();
  constructor() {
    FakeXhr.last = this;
    FakeXhr.all.push(this);
  }
  open(method: string, url: string) {
    this.method = method;
    this.url = url;
  }
  setRequestHeader(name: string, value: string) {
    this.headers[name] = value;
  }
  send(body: unknown) {
    this.body = body;
  }
  abort() {
    this.aborted = true;
    this.events.dispatchEvent(new Event("abort"));
  }
  addEventListener(type: string, listener: EventListener) {
    this.events.addEventListener(type, listener);
  }
  respond(status: number, body: unknown) {
    this.status = status;
    this.responseText = typeof body === "string" ? body : JSON.stringify(body);
    this.events.dispatchEvent(new Event("load"));
  }
  fail() {
    this.events.dispatchEvent(new Event("error"));
  }
  progress(loaded: number, total: number) {
    const event = Object.assign(new Event("progress"), { lengthComputable: true, loaded, total });
    this.upload.dispatchEvent(event);
  }
}

const attachment = {
  url: "https://media.example.com/a.mp4",
  mimeType: "video/mp4",
  kind: "video",
  name: "a.mp4",
  size: 3,
};
const file = new Blob([new Uint8Array([1, 2, 3])], { type: "video/mp4" });
const LABEL = "Failed to upload attachment";

beforeEach(() => {
  FakeXhr.last = undefined;
  FakeXhr.all = [];
  vi.stubGlobal("XMLHttpRequest", FakeXhr);
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("uploadFile", () => {
  it("POSTs the file with its type, over any Content-Type the host sets, and resolves the attachment", async () => {
    const done = uploadFile(
      "https://app.example.com/api/siteping?projectName=p",
      { Authorization: "Bearer k", "content-type": "application/json" },
      file,
      { mimeType: "video/mp4", clientId: "c" },
      LABEL,
    );
    const xhr = FakeXhr.last as FakeXhr;
    expect(xhr.method).toBe("POST");
    expect(xhr.headers).toEqual({ Authorization: "Bearer k", "Content-Type": "video/mp4" });
    expect(xhr.body).toBe(file);
    xhr.respond(201, attachment);
    await expect(done).resolves.toEqual(attachment);
  });

  it("reports progress as a fraction", () => {
    const onProgress = vi.fn();
    void uploadFile("/u", {}, file, { mimeType: "video/mp4", clientId: "c", onProgress }, LABEL).catch(() => undefined);
    FakeXhr.last?.progress(1, 4);
    expect(onProgress).toHaveBeenCalledWith(0.25);
  });

  it("rejects with the server's error for a refused upload", async () => {
    const done = uploadFile("/u", {}, file, { mimeType: "video/mp4", clientId: "c" }, LABEL);
    FakeXhr.last?.respond(413, { error: "The file is too large" });
    await expect(done).rejects.toMatchObject({ status: 413 });
  });

  it("rejects as a network error when the connection fails", async () => {
    const done = uploadFile("/u", {}, file, { mimeType: "video/mp4", clientId: "c" }, LABEL);
    FakeXhr.last?.fail();
    await expect(done).rejects.toBeInstanceOf(SitepingNetworkError);
  });

  it("rejects a 2xx whose body is not JSON", async () => {
    const done = uploadFile("/u", {}, file, { mimeType: "video/mp4", clientId: "c" }, LABEL);
    FakeXhr.last?.respond(201, "<html>");
    await expect(done).rejects.toBeInstanceOf(SitepingNetworkError);
  });

  it("aborts the request when its signal does", async () => {
    const controller = new AbortController();
    const done = uploadFile("/u", {}, file, { mimeType: "video/mp4", clientId: "c", signal: controller.signal }, LABEL);
    controller.abort();
    await expect(done).rejects.toThrow(/aborted/);
    expect(FakeXhr.last?.aborted).toBe(true);
  });

  it("never starts with a signal already aborted", async () => {
    const controller = new AbortController();
    controller.abort();
    const done = uploadFile("/u", {}, file, { mimeType: "video/mp4", clientId: "c", signal: controller.signal }, LABEL);
    await expect(done).rejects.toThrow(/aborted/);
    expect(FakeXhr.last).toBeUndefined();
  });

  it("gives up on an upload that makes no progress for 45 seconds", async () => {
    vi.useFakeTimers();
    const done = uploadFile("/u", {}, file, { mimeType: "video/mp4", clientId: "c" }, LABEL);
    const rejected = expect(done).rejects.toThrow(/aborted/);
    vi.advanceTimersByTime(30_000);
    FakeXhr.last?.progress(1, 3); // progress re-arms the clock
    vi.advanceTimersByTime(30_000);
    expect(FakeXhr.last?.aborted).toBe(false);
    vi.advanceTimersByTime(15_001);
    await rejected;
  });
});

describe("uploadDirect", () => {
  const signed = {
    url: "https://media.example.com/siteping-media-ab.mp4",
    upload: {
      method: "PUT",
      url: "https://bucket.example.com/siteping-media-ab.mp4?X-Amz-Signature=s",
      headers: { "content-type": "video/mp4", "cache-control": "public, max-age=31536000, immutable" },
      expiresAt: "2026-12-13T00:10:00.000Z",
    },
  };
  const target = { projectName: "p", clientId: "c", name: "a.mp4" };
  const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });

  it("signs, PUTs the file with the signed headers only, then finishes with the URL", async () => {
    const post = vi.fn(async (body: Record<string, unknown>) =>
      body.upload === "start" ? json(201, signed) : json(201, attachment),
    );
    const done = uploadDirect(post, target, file, { mimeType: "video/mp4", clientId: "c" }, LABEL);
    await vi.waitFor(() => expect(FakeXhr.last).toBeDefined());
    const xhr = FakeXhr.last as FakeXhr;
    expect(xhr.method).toBe("PUT");
    expect(xhr.url).toBe(signed.upload.url);
    expect(xhr.headers).toEqual({
      "cache-control": signed.upload.headers["cache-control"],
      "Content-Type": "video/mp4",
    });
    xhr.respond(200, "");
    await expect(done).resolves.toEqual(attachment);
    expect(post.mock.calls.map(([body]) => body)).toEqual([
      { upload: "start", ...target, mimeType: "video/mp4", size: 3 },
      { upload: "finish", ...target, mimeType: "video/mp4", url: signed.url },
    ]);
  });

  it("rejects as retryable when the endpoint will not sign past the upload budget", async () => {
    const post = vi.fn(async () => json(429, { error: "Too many uploads, try again later" }));
    await expect(
      uploadDirect(post, target, file, { mimeType: "video/mp4", clientId: "c" }, LABEL),
    ).rejects.toMatchObject({
      code: "SERVER",
      retryable: true,
    });
    expect(FakeXhr.last).toBeUndefined();
  });

  it("rejects, without finishing, when the bucket refuses the file", async () => {
    const post = vi.fn(async () => json(201, signed));
    const done = uploadDirect(post, target, file, { mimeType: "video/mp4", clientId: "c" }, LABEL);
    await vi.waitFor(() => expect(FakeXhr.last).toBeDefined());
    FakeXhr.last?.respond(403, "<Error><Code>SignatureDoesNotMatch</Code></Error>");
    await expect(done).rejects.toMatchObject({ status: 403 });
    expect(post).toHaveBeenCalledTimes(1);
  });

  it("rejects with the endpoint's error when what arrived is refused", async () => {
    const post = vi.fn(async (body: Record<string, unknown>) =>
      body.upload === "start" ? json(201, signed) : json(415, { error: "The file's content does not match its type" }),
    );
    const done = uploadDirect(post, target, file, { mimeType: "video/mp4", clientId: "c" }, LABEL);
    await vi.waitFor(() => expect(FakeXhr.last).toBeDefined());
    FakeXhr.last?.respond(200, "");
    await expect(done).rejects.toMatchObject({ status: 415 });
  });

  it("does not send the file when aborted while the upload was being signed", async () => {
    const controller = new AbortController();
    const post = vi.fn(async () => {
      controller.abort();
      return json(201, signed);
    });
    const done = uploadDirect(
      post,
      target,
      file,
      { mimeType: "video/mp4", clientId: "c", signal: controller.signal },
      LABEL,
    );
    await expect(done).rejects.toThrow(/aborted/);
    expect(FakeXhr.last).toBeUndefined();
  });
});
