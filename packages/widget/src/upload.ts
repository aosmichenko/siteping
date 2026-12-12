/**
 * Uploads, through `XMLHttpRequest` — the one browser API that reports
 * upload progress: to the media route, or straight to the storage when the
 * server signs direct uploads. Split from `api-client.ts` and loaded with
 * the first upload: most visitors attach nothing.
 */

import { errorFromResponse, networkErrorFromException, SitepingNetworkError } from "@siteping/core";
import type { DirectUpload, MediaAttachment } from "@siteping/core/attachments";
import type { UploadAttachmentOptions } from "./api-client.js";

/**
 * How long an upload may go without progress before it is abandoned. No
 * bound on the whole upload: a large video over a slow link takes minutes.
 */
const UPLOAD_STALL_MS = 45_000;

/**
 * Send `file` as the body of a `method` request with progress, its
 * `Content-Type` `contentType` (over any the headers set). Resolves the
 * response's status and text, whatever the status; rejects on a network
 * error, an abort or a stall.
 */
function sendWithProgress(
  method: "POST" | "PUT",
  url: string,
  headers: Record<string, string>,
  file: Blob,
  contentType: string,
  { onProgress, signal }: Pick<UploadAttachmentOptions, "onProgress" | "signal">,
  label: string,
): Promise<{ status: number; text: string }> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new SitepingNetworkError(`${label}: aborted`));
      return;
    }
    const xhr = new XMLHttpRequest();
    let stall: ReturnType<typeof setTimeout> | undefined;
    const arm = (): void => {
      clearTimeout(stall);
      stall = setTimeout(() => xhr.abort(), UPLOAD_STALL_MS);
    };
    const onAbort = (): void => xhr.abort();
    const settle = (): void => {
      clearTimeout(stall);
      signal?.removeEventListener("abort", onAbort);
    };
    xhr.open(method, url);
    for (const [name, value] of Object.entries(headers)) {
      // The file's own type wins over any a host header sets.
      if (name.toLowerCase() !== "content-type") xhr.setRequestHeader(name, value);
    }
    xhr.setRequestHeader("Content-Type", contentType);
    xhr.upload.addEventListener("progress", (event) => {
      arm();
      if (event.lengthComputable && event.total > 0) onProgress?.(event.loaded / event.total);
    });
    xhr.addEventListener("load", () => {
      settle();
      resolve({ status: xhr.status, text: xhr.responseText });
    });
    xhr.addEventListener("error", () => {
      settle();
      reject(new SitepingNetworkError(`${label}: network error`));
    });
    xhr.addEventListener("abort", () => {
      settle();
      reject(new SitepingNetworkError(`${label}: aborted`));
    });
    signal?.addEventListener("abort", onAbort);
    arm();
    xhr.send(file);
  });
}

async function parseOk<T>({ status, text }: { status: number; text: string }, label: string): Promise<T> {
  if (status < 200 || status >= 300) throw await errorFromResponse(new Response(text || null, { status }), label);
  try {
    return JSON.parse(text) as T;
  } catch (error) {
    throw networkErrorFromException(error, label);
  }
}

/**
 * `POST` `file` to `url` with `headers`, its type as `Content-Type`. Not
 * retried: the visitor sees a failure on the file's tile and retries it there.
 */
export async function uploadFile(
  url: string,
  headers: Record<string, string>,
  file: Blob,
  options: UploadAttachmentOptions,
  label: string,
): Promise<MediaAttachment> {
  const response = await sendWithProgress("POST", url, headers, file, options.mimeType, options, label);
  return parseOk<MediaAttachment>(response, label);
}

/** What a direct upload's steps name besides their step. */
export interface DirectUploadTarget {
  projectName: string;
  clientId: string;
  name: string;
}

/**
 * A file straight to the storage: the endpoint signs the upload (`start`),
 * the file goes to the signed URL — with the signed headers only, never the
 * endpoint's credentials — and the endpoint checks what arrived (`finish`),
 * answering the attachment. `post` sends a step's JSON to the endpoint.
 */
export async function uploadDirect(
  post: (body: Record<string, unknown>) => Promise<Response>,
  target: DirectUploadTarget,
  file: Blob,
  options: UploadAttachmentOptions,
  label: string,
): Promise<MediaAttachment> {
  const step = { ...target, mimeType: options.mimeType };
  const started = await post({ upload: "start", ...step, size: file.size });
  if (!started.ok) throw await errorFromResponse(started, label);
  const { url, upload } = (await started.json()) as DirectUpload;
  if (options.signal?.aborted) throw new SitepingNetworkError(`${label}: aborted`);
  const contentType = upload.headers["content-type"] ?? options.mimeType;
  const sent = await sendWithProgress(upload.method, upload.url, upload.headers, file, contentType, options, label);
  if (sent.status < 200 || sent.status >= 300) {
    // The storage's own error body (S3 XML), not the endpoint's JSON.
    throw await errorFromResponse(new Response(null, { status: sent.status }), label);
  }
  const finished = await post({ upload: "finish", ...step, url });
  if (!finished.ok) throw await errorFromResponse(finished, label);
  return (await finished.json()) as MediaAttachment;
}
