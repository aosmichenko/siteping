import { HTTP_STATUS_FORBIDDEN, HTTP_STATUS_NOT_FOUND, HTTP_STATUS_RANGE_NOT_SATISFIABLE } from "../constants/http.js";
import {
  S3_ACCESS_DENIED_ERROR_CODE,
  S3_DEFAULT_REGION,
  S3_ERROR_CODE_PATTERN,
  S3_ERROR_MESSAGE_PATTERN,
} from "../constants/s3.js";
import { DEFAULT_SERVED_SCREENSHOT_CACHE_CONTROL } from "../constants/screenshots.js";
import { normalizeBaseUrl } from "../core/base-url.js";
import { ObjectStoreRequestError, sendBackendRequest } from "../core/http.js";
import type { ScreenshotObjectStore } from "../core/object-store.js";
import { assertHeaderValue, assertRequiredString, assertTimeoutMs } from "../core/option-checks.js";
import { createPublicUrlMapping } from "../core/public-url.js";
import { encodeRfc3986, presignS3Request, type SigV4Credentials, sha256Hex, signS3Request } from "./sigv4.js";

export interface S3ObjectStoreOptions extends SigV4Credentials {
  /**
   * S3 API endpoint, without the bucket: `https://s3.<region>.amazonaws.com`,
   * `https://<account>.r2.cloudflarestorage.com` (`<account>.eu.r2…` for the
   * EU jurisdiction), `https://s3.<region>.backblazeb2.com`, your MinIO URL…
   */
  endpoint: string;
  bucket: string;
  /** Signing region. Defaults to `auto` (Cloudflare R2); use the bucket's region on AWS and B2. */
  region?: string | undefined;
  /**
   * Public URL objects are read from: the bucket's public domain, a CDN in
   * front of it, or `createScreenshotServeHandler` when the bucket is private.
   * An absolute URL, https in production: the widget's panel only shows
   * https screenshots, and plain http ones on this machine.
   */
  publicBaseUrl: string;
  fetch?: typeof fetch | undefined;
  /** Budget of each call in milliseconds, retries and response body included: an integer from 1 to 2147483647. Defaults to 5000. */
  timeoutMs?: number | undefined;
  /**
   * Clock read once per request to sign it (`x-amz-date` and credential scope).
   * Defaults to the host clock; supply a corrected one when the host clock is
   * skewed, since S3 rejects signatures more than a few minutes off.
   */
  now?: (() => Date) | undefined;
  /**
   * Read a `403 AccessDenied` on GET as a missing object. Enable it when the
   * credentials have `s3:GetObject` but not `s3:ListBucket` (a common
   * least-privilege IAM policy): S3 then answers a missing key with
   * `403 AccessDenied` instead of `404 NoSuchKey`, so the serve handler would
   * return `500` instead of `404`. Only the `AccessDenied` code is mapped —
   * credential failures (`SignatureDoesNotMatch`, `InvalidAccessKeyId`,
   * `ExpiredToken`, `RequestTimeTooSkewed`…) still throw. Trade-off: a policy
   * that also lacks `s3:GetObject` then shows as `404` rather than failing.
   * Deletes need no mapping (S3 answers `204` for a missing key). Defaults to `false`.
   */
  treatAccessDeniedAsMissing?: boolean | undefined;
  /**
   * `Cache-Control` stored with each object, which a public bucket and a CDN
   * in front of it send with the screenshot. Defaults to
   * `public, max-age=31536000, immutable`: a key is never reused, so any cache
   * may keep it, but `delete` cannot reach those copies. Shorten it (e.g.
   * `public, max-age=86400`) when a deleted screenshot must stop being served
   * sooner, such as for erasure requests. Written into each object at upload:
   * a change only applies to later uploads. Printable ASCII on one line. A
   * private bucket served by `createScreenshotServeHandler` answers with the
   * handler's `cacheControl` instead.
   */
  cacheControl?: string | undefined;
}

/**
 * Whether an S3 error body carries the `AccessDenied` code — a permission
 * denial, as opposed to a credential or signing failure.
 *
 * @param errorBody - Raw XML error body of the response.
 */
function isAccessDeniedError(errorBody: string): boolean {
  return S3_ERROR_CODE_PATTERN.exec(errorBody)?.[1] === S3_ACCESS_DENIED_ERROR_CODE;
}

/**
 * The `<Code>` and `<Message>` of an S3 error body, and nothing else of it:
 * a `SignatureDoesNotMatch` body also echoes the canonical request, whose
 * signed headers include the `x-amz-security-token` of temporary credentials.
 *
 * @param errorBody - Raw XML error body of the response.
 * @returns `Code: Message`, the code alone, or `undefined` for a body without a code.
 */
function describeS3Error(errorBody: string): string | undefined {
  const code = S3_ERROR_CODE_PATTERN.exec(errorBody)?.[1];
  if (code === undefined) return undefined;
  const message = S3_ERROR_MESSAGE_PATTERN.exec(errorBody)?.[1]?.trim();
  return message ? `${code}: ${message}` : code;
}

/** The total size a `Content-Range` header ends with (`bytes 0-63/12345`), `null` when absent or unknown. */
function totalOfContentRange(header: string | null): number | null {
  const total = /\/(\d+)\s*$/.exec(header ?? "")?.[1];
  return total === undefined ? null : Number(total);
}

/** At most `length` first bytes of a body, the rest left unread. */
async function readHead(response: Response, length: number): Promise<Uint8Array> {
  const reader = response.body?.getReader();
  if (!reader) return new Uint8Array();
  const head = new Uint8Array(length);
  let filled = 0;
  try {
    while (filled < length) {
      const { done, value } = await reader.read();
      if (done) break;
      const take = value.subarray(0, length - filled);
      head.set(take, filled);
      filled += take.length;
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  return head.slice(0, filled);
}

/** Decode the five XML entities an S3 listing escapes. */
function xmlText(value: string): string {
  return value
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&");
}

/** The keys, store times and continuation token of one `ListObjectsV2` page. */
export function parseS3ListPage(xml: string): {
  objects: Array<{ key: string; storedAt: Date }>;
  nextContinuationToken: string | null;
} {
  const objects: Array<{ key: string; storedAt: Date }> = [];
  for (const [, contents = ""] of xml.matchAll(/<Contents>([\s\S]*?)<\/Contents>/g)) {
    const key = /<Key>([\s\S]*?)<\/Key>/.exec(contents)?.[1];
    const modified = /<LastModified>([^<]*)<\/LastModified>/.exec(contents)?.[1];
    const storedAt = modified ? new Date(modified) : new Date(Number.NaN);
    if (key !== undefined && !Number.isNaN(storedAt.getTime())) objects.push({ key: xmlText(key), storedAt });
  }
  const truncated = /<IsTruncated>\s*true\s*<\/IsTruncated>/.test(xml);
  const token = /<NextContinuationToken>([^<]*)<\/NextContinuationToken>/.exec(xml)?.[1];
  return { objects, nextContinuationToken: truncated && token ? xmlText(token) : null };
}

/**
 * Screenshots in any S3-compatible bucket — AWS S3, Cloudflare R2, Backblaze
 * B2, MinIO, DigitalOcean Spaces… Requests are signed with SigV4 over
 * WebCrypto, so no AWS SDK is needed and it runs on edge runtimes too.
 * Uses path-style URLs (`<endpoint>/<bucket>/<key>`), supported by all of them.
 */
export function createS3ObjectStore({
  endpoint,
  bucket,
  region = S3_DEFAULT_REGION,
  publicBaseUrl,
  accessKeyId,
  secretAccessKey,
  sessionToken,
  fetch = globalThis.fetch,
  timeoutMs,
  now = () => new Date(),
  treatAccessDeniedAsMissing = false,
  cacheControl = DEFAULT_SERVED_SCREENSHOT_CACHE_CONTROL,
}: S3ObjectStoreOptions): ScreenshotObjectStore {
  const factory = "createS3ObjectStore";
  assertRequiredString(factory, "bucket", bucket);
  assertRequiredString(factory, "region", region);
  assertRequiredString(factory, "accessKeyId", accessKeyId);
  assertRequiredString(factory, "secretAccessKey", secretAccessKey);
  assertTimeoutMs(factory, timeoutMs);
  assertHeaderValue(factory, "cacheControl", cacheControl);
  const credentials: SigV4Credentials = { accessKeyId, secretAccessKey, ...(sessionToken ? { sessionToken } : {}) };
  const endpointBase = normalizeBaseUrl(endpoint, "endpoint");
  // R2's dashboard shows its S3 API URL with the bucket appended: pasted as is,
  // every object lands under `<bucket>/<key>`, and every screenshot URL 404s.
  if (new URL(endpointBase).pathname.endsWith(`/${encodeRfc3986(bucket)}`)) {
    console.warn(
      `[siteping] endpoint ends with the bucket name "${bucket}": objects would be stored under "${bucket}/<key>", ` +
        "not where publicBaseUrl reads them — remove the bucket from endpoint",
    );
  }
  // Without ListBucket, S3 hides a missing key behind 403 — see treatAccessDeniedAsMissing.
  const getMissingStatuses = treatAccessDeniedAsMissing
    ? [HTTP_STATUS_NOT_FOUND, HTTP_STATUS_FORBIDDEN]
    : [HTTP_STATUS_NOT_FOUND];
  const objectUrl = (key: string) => new URL(`${endpointBase}/${encodeRfc3986(bucket)}/${encodeRfc3986(key)}`);

  const send = async (
    method: "PUT" | "DELETE" | "GET",
    key: string,
    options: {
      body?: Uint8Array<ArrayBuffer>;
      headers?: Record<string, string>;
      /** Sent but left out of the signature, as the AWS SDK does for headers a proxy may rewrite. */
      unsignedHeaders?: Record<string, string>;
      acceptStatuses?: number[];
      isUpload?: boolean;
    } = {},
  ) => {
    const url = objectUrl(key);
    const headers = await signS3Request(
      { method, url, headers: options.headers ?? {}, payloadHash: await sha256Hex(options.body ?? new Uint8Array()) },
      credentials,
      region,
      now(),
    );
    return sendBackendRequest({
      backend: "S3",
      url,
      init: {
        method,
        headers: { ...options.unsignedHeaders, ...headers },
        ...(options.body ? { body: options.body } : {}),
      },
      fetch,
      ...(timeoutMs === undefined ? {} : { timeoutMs }),
      // A PUT sends the same bytes under the same fresh key: repeating it stores the same object.
      idempotent: true,
      ...(options.acceptStatuses ? { acceptStatuses: options.acceptStatuses } : {}),
      ...(options.isUpload ? { isUpload: true } : {}),
      describeError: describeS3Error,
    });
  };

  return {
    name: "S3",
    ...createPublicUrlMapping(publicBaseUrl),

    async put({ key, bytes, contentType }) {
      await send("PUT", key, {
        body: bytes,
        headers: { "content-type": contentType },
        unsignedHeaders: { "cache-control": cacheControl },
        isUpload: true,
      });
    },

    async remove(key) {
      // S3 answers 204 for a missing key; other implementations may answer 404.
      await send("DELETE", key, { acceptStatuses: [HTTP_STATUS_NOT_FOUND] });
    },

    // `ListObjectsV2`, a page of up to 1,000 keys at a time — for `sweepUnattachedMedia`.
    async *list(prefix) {
      let continuationToken: string | null = null;
      do {
        const url = new URL(`${endpointBase}/${encodeRfc3986(bucket)}`);
        url.searchParams.set("list-type", "2");
        url.searchParams.set("prefix", prefix);
        if (continuationToken) url.searchParams.set("continuation-token", continuationToken);
        const headers = await signS3Request(
          { method: "GET", url, headers: {}, payloadHash: await sha256Hex(new Uint8Array()) },
          credentials,
          region,
          now(),
        );
        const response = await sendBackendRequest({
          backend: "S3",
          url,
          init: { method: "GET", headers },
          fetch,
          ...(timeoutMs === undefined ? {} : { timeoutMs }),
          idempotent: true,
          describeError: describeS3Error,
        });
        const page = parseS3ListPage(await response.text());
        yield* page.objects;
        continuationToken = page.nextContinuationToken;
      } while (continuationToken);
    },

    // A browser upload straight to the bucket (createMediaStorage's directUpload).
    // Content-Type and Content-Length are signed, so S3 refuses another type
    // or size; a browser sets Content-Length itself (script may not), so it is
    // not handed over. Cache-Control goes unsigned, as the AWS SDK leaves it:
    // a browser or a proxy may rewrite it.
    async presignPut({ key, contentType, contentLength }, expiresInSeconds) {
      const url = await presignS3Request(
        {
          method: "PUT",
          url: objectUrl(key),
          headers: { "content-type": contentType, "content-length": String(contentLength) },
          expiresInSeconds,
        },
        credentials,
        region,
        now(),
      );
      return { url: url.toString(), headers: { "content-type": contentType, "cache-control": cacheControl } };
    },

    // A ranged GET: the size from Content-Range, and the first bytes only.
    async peek(key, length) {
      const response = await send("GET", key, {
        headers: { range: `bytes=0-${Math.max(0, length - 1)}` },
        // 416: an empty object has no byte 0.
        acceptStatuses: [...getMissingStatuses, HTTP_STATUS_RANGE_NOT_SATISFIABLE],
      });
      if (response.status === HTTP_STATUS_NOT_FOUND) return null;
      if (response.status === HTTP_STATUS_FORBIDDEN) {
        const errorBody = await response.text().catch(() => "");
        if (isAccessDeniedError(errorBody)) return null;
        throw new ObjectStoreRequestError("S3", "GET", objectUrl(key).pathname, response.status, {
          cause: describeS3Error(errorBody),
        });
      }
      if (response.status === HTTP_STATUS_RANGE_NOT_SATISFIABLE) {
        await response.body?.cancel().catch(() => undefined);
        return { size: totalOfContentRange(response.headers.get("content-range")) ?? 0, head: new Uint8Array() };
      }
      const ranged = totalOfContentRange(response.headers.get("content-range"));
      // A 200 is the whole object, its size the Content-Length.
      const size = ranged ?? Number(response.headers.get("content-length") ?? Number.NaN);
      const head = await readHead(response, length);
      return { size: Number.isFinite(size) ? size : head.length, head };
    },

    // Lets a private bucket be served through createScreenshotServeHandler.
    async get(key) {
      const response = await send("GET", key, { acceptStatuses: getMissingStatuses });
      if (response.status === HTTP_STATUS_NOT_FOUND) return null;
      // The request timeout also cuts the body short: a failed read is a failed request.
      const failure = (cause: unknown) =>
        new ObjectStoreRequestError("S3", "GET", objectUrl(key).pathname, response.status, { cause });
      const read = <T>(body: Promise<T>): Promise<T> =>
        body.catch((cause: unknown) => {
          throw failure(cause);
        });
      if (response.status === HTTP_STATUS_FORBIDDEN) {
        const errorBody = await read(response.text());
        if (isAccessDeniedError(errorBody)) return null;
        throw failure(describeS3Error(errorBody));
      }
      return {
        bytes: new Uint8Array(await read(response.arrayBuffer())),
        contentType: response.headers.get("content-type") ?? "application/octet-stream",
      };
    },
  };
}

export type { ScreenshotObjectStore } from "../core/object-store.js";
