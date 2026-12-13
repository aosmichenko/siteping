// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createEndpointSource } from "../../src/source.js";

const ENDPOINT = "https://app.example.com/api/siteping";
const attachment = {
  url: "https://media.example.com/a.png",
  mimeType: "image/png",
  kind: "image",
  name: "a.png",
  size: 3,
};
const file = new File([new Uint8Array([1, 2, 3])], "a.png", { type: "image/png" });
const signed = {
  url: "https://media.example.com/siteping-media-ab.png",
  upload: {
    method: "PUT",
    url: "https://bucket.example.com/siteping-media-ab.png?X-Amz-Signature=s",
    headers: { "content-type": "image/png", "cache-control": "public, max-age=31536000, immutable" },
    expiresAt: "2026-12-13T00:10:00.000Z",
  },
};
const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

/** An `XMLHttpRequest` that answers every request at once with `answer(method, url)`. */
function fakeXhr(answer: (method: string, url: string) => { status: number; body: string }) {
  const sent: Array<{ method: string; url: string; headers: Record<string, string>; body: unknown }> = [];
  class FakeXhr {
    private method = "";
    private url = "";
    private readonly headers: Record<string, string> = {};
    private readonly events = new EventTarget();
    readonly upload = new EventTarget();
    status = 0;
    responseText = "";
    open(method: string, url: string) {
      this.method = method;
      this.url = url;
    }
    setRequestHeader(name: string, value: string) {
      this.headers[name] = value;
    }
    addEventListener(type: string, listener: EventListener) {
      this.events.addEventListener(type, listener);
    }
    abort() {
      this.events.dispatchEvent(new Event("abort"));
    }
    send(body: unknown) {
      sent.push({ method: this.method, url: this.url, headers: this.headers, body });
      const { status, body: text } = answer(this.method, this.url);
      this.upload.dispatchEvent(Object.assign(new Event("progress"), { lengthComputable: true, loaded: 3, total: 3 }));
      this.status = status;
      this.responseText = text;
      queueMicrotask(() => this.events.dispatchEvent(new Event("load")));
    }
  }
  vi.stubGlobal("XMLHttpRequest", FakeXhr);
  return sent;
}

beforeEach(() => {
  vi.unstubAllGlobals();
});
afterEach(() => {
  vi.unstubAllGlobals();
});

describe("createEndpointSource — uploadAttachment through the media route", () => {
  it("POSTs the file with its type, the key, and the reply's clientId in the query, with progress", async () => {
    const sent = fakeXhr(() => ({ status: 201, body: JSON.stringify(attachment) }));
    const source = createEndpointSource({ endpoint: ENDPOINT, apiKey: "k" });
    const onProgress = vi.fn();
    const result = await source.uploadAttachment?.(file, "p", { mimeType: "image/png", clientId: "r-1", onProgress });
    expect(result).toEqual(attachment);
    const [request] = sent;
    expect(request?.method).toBe("POST");
    expect(Object.fromEntries(new URL(request?.url ?? "").searchParams)).toEqual({
      projectName: "p",
      clientId: "r-1",
      name: "a.png",
    });
    expect(request?.headers).toEqual({ Authorization: "Bearer k", "Content-Type": "image/png" });
    expect(onProgress).toHaveBeenCalledWith(1);
  });

  it("rejects with the server's error", async () => {
    fakeXhr(() => ({ status: 415, body: JSON.stringify({ error: "This file type cannot be attached" }) }));
    const source = createEndpointSource({ endpoint: ENDPOINT });
    await expect(source.uploadAttachment?.(file, "p", { mimeType: "image/png", clientId: "r" })).rejects.toMatchObject({
      status: 415,
    });
  });

  it("goes through a custom fetchFn when one is given, reporting completion as progress", async () => {
    const fetchFn = vi.fn(async () => json(201, attachment));
    const source = createEndpointSource({ endpoint: ENDPOINT, fetchFn });
    const onProgress = vi.fn();
    await expect(
      source.uploadAttachment?.(file, "p", { mimeType: "image/png", clientId: "r", onProgress }),
    ).resolves.toEqual(attachment);
    const [, init] = fetchFn.mock.calls[0] as unknown as [string, RequestInit];
    expect(init.body).toBe(file);
    expect(init.headers).toEqual({ "Content-Type": "image/png" });
    expect(onProgress).toHaveBeenCalledWith(1);
  });
});

describe("createEndpointSource — uploadAttachment straight to the storage", () => {
  it("signs, PUTs to the bucket with its headers only, and finishes", async () => {
    const sent = fakeXhr(() => ({ status: 200, body: "" }));
    const fetchFn = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) =>
      JSON.parse(String(init?.body)).upload === "start" ? json(201, signed) : json(201, attachment),
    );
    const source = createEndpointSource({ endpoint: ENDPOINT, apiKey: "k", fetchFn });
    const result = await source.uploadAttachment?.(file, "p", { mimeType: "image/png", clientId: "r-1", direct: true });
    expect(result).toEqual(attachment);
    expect(fetchFn.mock.calls.map(([, init]) => JSON.parse(String(init?.body)))).toEqual([
      { upload: "start", projectName: "p", clientId: "r-1", name: "a.png", mimeType: "image/png", size: 3 },
      { upload: "finish", projectName: "p", clientId: "r-1", name: "a.png", mimeType: "image/png", url: signed.url },
    ]);
    // The bucket never sees the endpoint's key.
    expect(sent).toEqual([{ method: "PUT", url: signed.upload.url, headers: signed.upload.headers, body: file }]);
  });

  it("uses fetch for the PUT where there is no XMLHttpRequest", async () => {
    vi.stubGlobal("XMLHttpRequest", undefined);
    const put = vi.fn(async () => new Response(null, { status: 200 }));
    vi.stubGlobal("fetch", put);
    const fetchFn = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) =>
      JSON.parse(String(init?.body)).upload === "start" ? json(201, signed) : json(201, attachment),
    );
    const source = createEndpointSource({ endpoint: ENDPOINT, fetchFn });
    const onProgress = vi.fn();
    await source.uploadAttachment?.(file, "p", { mimeType: "image/png", clientId: "r", direct: true, onProgress });
    expect(put).toHaveBeenCalledWith(
      signed.upload.url,
      expect.objectContaining({ method: "PUT", headers: signed.upload.headers }),
    );
    expect(onProgress).toHaveBeenCalledWith(1);
  });

  it("rejects without finishing when the bucket refuses the file", async () => {
    fakeXhr(() => ({ status: 403, body: "<Error><Code>SignatureDoesNotMatch</Code></Error>" }));
    const fetchFn = vi.fn(async () => json(201, signed));
    const source = createEndpointSource({ endpoint: ENDPOINT, fetchFn });
    await expect(
      source.uploadAttachment?.(file, "p", { mimeType: "image/png", clientId: "r", direct: true }),
    ).rejects.toMatchObject({ status: 403 });
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });

  it("rejects without fetch when the bucket refuses the file", async () => {
    vi.stubGlobal("XMLHttpRequest", undefined);
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(null, { status: 403 })),
    );
    const source = createEndpointSource({ endpoint: ENDPOINT, fetchFn: vi.fn(async () => json(201, signed)) });
    await expect(
      source.uploadAttachment?.(file, "p", { mimeType: "image/png", clientId: "r", direct: true }),
    ).rejects.toMatchObject({ status: 403 });
  });

  it("rejects with the endpoint's error when it will not sign", async () => {
    const fetchFn = vi.fn(async () => json(413, { error: "The file is too large" }));
    const source = createEndpointSource({ endpoint: ENDPOINT, fetchFn });
    await expect(
      source.uploadAttachment?.(file, "p", { mimeType: "image/png", clientId: "r", direct: true }),
    ).rejects.toMatchObject({ status: 413 });
  });
});
