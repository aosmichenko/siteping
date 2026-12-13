/**
 * The inbox's uploads over HTTP — through `XMLHttpRequest`, which reports
 * upload progress: to the media route, or straight to the storage when the
 * server signs direct uploads. Split from `source.ts` and loaded with the
 * first upload: most inbox sessions attach nothing.
 */

import {
  type DirectUpload,
  errorFromResponse,
  type MediaAttachment,
  networkErrorFromException,
  withSearchParams,
} from "@siteping/core";
import type { InboxUploadOptions } from "./types.js";

/** What the endpoint source lends the upload: where, its headers, its error-mapping request. */
export interface UploadContext {
  endpoint: string;
  buildHeaders(json: boolean): Promise<Record<string, string>>;
  request(label: string, url: string, init: RequestInit): Promise<Response>;
  /** A custom `fetchFn` (auth, tracing) is honoured over `XMLHttpRequest` on the media route. */
  customFetch: boolean;
}

/** Parse a JSON body and assert its TypeScript shape — server-side Zod is the source of truth. */
async function parseJsonAs<T>(response: Response): Promise<T> {
  return (await response.json()) as T;
}

/**
 * Send `file` as the body of a `method` request through `XMLHttpRequest`,
 * which reports upload progress. Resolves the status and text, whatever the
 * status; rejects on a network error or an abort.
 */
function sendWithProgress(
  method: "POST" | "PUT",
  url: string,
  file: File,
  headers: Record<string, string>,
  { onProgress, signal }: InboxUploadOptions,
  label: string,
): Promise<{ status: number; text: string }> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    const onAbort = (): void => xhr.abort();
    const settle = (): void => signal?.removeEventListener("abort", onAbort);
    xhr.open(method, url);
    for (const [name, value] of Object.entries(headers)) xhr.setRequestHeader(name, value);
    xhr.upload.addEventListener("progress", (event) => {
      if (event.lengthComputable && event.total > 0) onProgress?.(event.loaded / event.total);
    });
    xhr.addEventListener("load", () => {
      settle();
      resolve({ status: xhr.status, text: xhr.responseText });
    });
    xhr.addEventListener("error", () => {
      settle();
      reject(networkErrorFromException(new Error("network error"), label));
    });
    xhr.addEventListener("abort", () => {
      settle();
      reject(networkErrorFromException(new Error("aborted"), label));
    });
    if (signal?.aborted) {
      reject(networkErrorFromException(new Error("aborted"), label));
      return;
    }
    signal?.addEventListener("abort", onAbort);
    xhr.send(file);
  });
}

async function uploadWithProgress(
  url: string,
  file: File,
  headers: Record<string, string>,
  options: InboxUploadOptions,
  label: string,
): Promise<MediaAttachment> {
  const { status, text } = await sendWithProgress("POST", url, file, headers, options, label);
  if (status < 200 || status >= 300) throw await errorFromResponse(new Response(text || null, { status }), label);
  try {
    return JSON.parse(text) as MediaAttachment;
  } catch (error) {
    throw networkErrorFromException(error, label);
  }
}

/** Upload `file` for the reply `options.clientId` names — see `InboxSource.uploadAttachment`. */
export async function uploadOverHttp(
  file: File,
  projectName: string,
  options: InboxUploadOptions,
  { endpoint, buildHeaders, request, customFetch }: UploadContext,
): Promise<MediaAttachment> {
  const label = "Failed to upload attachment";
  const name = file.name.slice(0, 200) || "attachment";
  if (options.direct) {
    const step = { projectName, clientId: options.clientId, name, mimeType: options.mimeType };
    const post = async (body: Record<string, unknown>) =>
      request(label, endpoint, {
        method: "POST",
        headers: await buildHeaders(true),
        body: JSON.stringify(body),
        ...(options.signal ? { signal: options.signal } : {}),
      });
    const started = await post({ upload: "start", ...step, size: file.size });
    const { url, upload } = await parseJsonAs<DirectUpload>(started);
    // To the storage: its signed headers only — never the endpoint's
    // credentials, nor a custom `fetchFn` that may add them.
    if (typeof XMLHttpRequest === "undefined") {
      const sent = await globalThis
        .fetch(upload.url, {
          method: upload.method,
          headers: upload.headers,
          body: file,
          ...(options.signal ? { signal: options.signal } : {}),
        })
        .catch((error: unknown) => {
          throw networkErrorFromException(error, label);
        });
      if (!sent.ok) throw await errorFromResponse(new Response(null, { status: sent.status }), label);
      options.onProgress?.(1);
    } else {
      const sent = await sendWithProgress(upload.method, upload.url, file, upload.headers, options, label);
      if (sent.status < 200 || sent.status >= 300) {
        throw await errorFromResponse(new Response(null, { status: sent.status }), label);
      }
    }
    return parseJsonAs<MediaAttachment>(await post({ upload: "finish", ...step, url }));
  }
  const url = withSearchParams(endpoint, new URLSearchParams({ projectName, clientId: options.clientId, name }));
  const fileHeaders = Object.fromEntries(
    Object.entries(await buildHeaders(false)).filter(([name]) => name.toLowerCase() !== "content-type"),
  );
  fileHeaders["Content-Type"] = options.mimeType;
  // `XMLHttpRequest` reports upload progress; a custom `fetchFn` (auth,
  // tracing) is honoured over it.
  if (customFetch || typeof XMLHttpRequest === "undefined") {
    const response = await request(label, url, {
      method: "POST",
      headers: fileHeaders,
      body: file,
      ...(options.signal ? { signal: options.signal } : {}),
    });
    options.onProgress?.(1);
    return parseJsonAs<MediaAttachment>(response);
  }
  return uploadWithProgress(url, file, fileHeaders, options, label);
}
