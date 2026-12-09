/**
 * The media route's upload, through `XMLHttpRequest` — the one browser API
 * that reports upload progress. Split from `api-client.ts` and loaded with
 * the first upload: most visitors attach nothing.
 */

import { errorFromResponse, networkErrorFromException, SitepingNetworkError } from "@siteping/core";
import type { MediaAttachment } from "@siteping/core/attachments";
import type { UploadAttachmentOptions } from "./api-client.js";

/**
 * How long an upload may go without progress before it is abandoned. No
 * bound on the whole upload: a large video over a slow link takes minutes.
 */
const UPLOAD_STALL_MS = 45_000;

/**
 * `POST` `file` to `url` with `headers`, its type as `Content-Type`. Not
 * retried: the visitor sees a failure on the file's tile and retries it there.
 */
export function uploadFile(
  url: string,
  headers: Record<string, string>,
  file: Blob,
  { mimeType, onProgress, signal }: UploadAttachmentOptions,
  label: string,
): Promise<MediaAttachment> {
  return new Promise<MediaAttachment>((resolve, reject) => {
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
    xhr.open("POST", url);
    for (const [name, value] of Object.entries(headers)) {
      // The file's own type wins over any a host header sets.
      if (name.toLowerCase() !== "content-type") xhr.setRequestHeader(name, value);
    }
    xhr.setRequestHeader("Content-Type", mimeType);
    xhr.upload.addEventListener("progress", (event) => {
      arm();
      if (event.lengthComputable && event.total > 0) onProgress?.(event.loaded / event.total);
    });
    xhr.addEventListener("load", () => {
      settle();
      if (xhr.status >= 200 && xhr.status < 300) {
        try {
          resolve(JSON.parse(xhr.responseText) as MediaAttachment);
        } catch (error) {
          reject(networkErrorFromException(error, label));
        }
        return;
      }
      errorFromResponse(new Response(xhr.responseText || null, { status: xhr.status }), label).then(reject, reject);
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
