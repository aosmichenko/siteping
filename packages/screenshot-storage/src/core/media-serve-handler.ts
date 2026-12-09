import { toAttachmentMimeType } from "@siteping/core/attachments";
import {
  AUTHORIZED_SERVED_SCREENSHOT_CACHE_CONTROL,
  DEFAULT_MEDIA_KEY_PREFIX,
  DEFAULT_SERVED_SCREENSHOT_CACHE_CONTROL,
  DOWNLOAD_ONLY_CONTENT_TYPE,
  SERVED_MEDIA_CONTENT_SECURITY_POLICY,
} from "../constants/screenshots.js";
import { assertKeyPrefix } from "./generated-key.js";
import { isGeneratedMediaKey } from "./media-storage.js";
import type { ScreenshotObjectStore } from "./object-store.js";
import { assertHeaderValue } from "./option-checks.js";
import { safeDecodeURIComponent } from "./safe-decode-uri-component.js";

/** The attachment a request asks for, handed to `authorize`. */
export interface MediaServeRequestTarget {
  /** Generated key of the requested file, already inside `keyPrefix`. */
  key: string;
}

export interface MediaServeHandlerOptions {
  /**
   * Decide whether the request may read attachments — see
   * `ScreenshotServeHandlerOptions.authorize`. Defaults to public: keys are
   * unguessable. When set, responses are `Cache-Control: private, no-cache`.
   */
  authorize?: ((request: Request, target: MediaServeRequestTarget) => boolean | Promise<boolean>) | undefined;
  /**
   * `Cache-Control` without `authorize` — `public, max-age=31536000, immutable`
   * by default: a key names the same bytes forever.
   */
  cacheControl?: string | undefined;
  /** Namespace served — the `keyPrefix` given to `createMediaStorage` (`siteping-media-` by default). */
  keyPrefix?: string | undefined;
}

/** A satisfiable byte range of an object, both ends inclusive. */
interface ByteRange {
  start: number;
  end: number;
}

/**
 * The single byte range a `Range` header asks for within `size` bytes:
 * `null` when there is none to honour (no header, another unit, several
 * ranges — the whole object is sent then, as RFC 9110 allows), `"unsatisfiable"`
 * when it starts past the end.
 */
function parseRange(header: string | null, size: number): ByteRange | null | "unsatisfiable" {
  if (!header) return null;
  const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!match) return null;
  const [, first = "", last = ""] = match;
  if (first === "" && last === "") return null;
  if (first === "") {
    // A suffix: the last N bytes.
    const length = Number(last);
    if (length === 0) return "unsatisfiable";
    return { start: Math.max(0, size - length), end: size - 1 };
  }
  const start = Number(first);
  if (start >= size) return "unsatisfiable";
  const end = last === "" ? size - 1 : Math.min(Number(last), size - 1);
  if (end < start) return null;
  return { start, end };
}

/**
 * `GET` and `HEAD` handler serving attachments from backends without their own
 * public URL (filesystem, database, memory). Mount it on the path the
 * backend's `publicBaseUrl` points at, taking the key from the last path
 * segment:
 *
 * ```ts
 * // app/api/siteping/media/[key]/route.ts
 * export const { GET, HEAD } = createMediaServeHandler(objectStore);
 * ```
 *
 * Like `createScreenshotServeHandler`, it only reads keys `createMediaStorage`
 * generated under `keyPrefix`, sandboxes every response
 * (`Content-Security-Policy`, `nosniff`) and serves inline only the attachment
 * types (raster images and MP4/WebM/QuickTime video) — anything else is a
 * download. It also answers byte ranges (`206 Partial Content`): Safari plays
 * a `<video>` only from a server that does.
 */
export function createMediaServeHandler(
  objectStore: ScreenshotObjectStore,
  {
    authorize,
    cacheControl = DEFAULT_SERVED_SCREENSHOT_CACHE_CONTROL,
    keyPrefix = DEFAULT_MEDIA_KEY_PREFIX,
  }: MediaServeHandlerOptions = {},
): { GET: (request: Request) => Promise<Response>; HEAD: (request: Request) => Promise<Response> } {
  assertKeyPrefix(keyPrefix, "createMediaServeHandler");
  assertHeaderValue("createMediaServeHandler", "cacheControl", cacheControl);
  const read = objectStore.get?.bind(objectStore);
  if (!read) {
    throw new Error(
      `[siteping] createMediaServeHandler: ${objectStore.name} has no get() — it serves attachments from its own URLs`,
    );
  }
  const responseCacheControl = authorize ? AUTHORIZED_SERVED_SCREENSHOT_CACHE_CONTROL : cacheControl;

  const serve = async (request: Request, withBody: boolean): Promise<Response> => {
    const key = safeDecodeURIComponent(new URL(request.url).pathname.split("/").pop() ?? "");
    if (key === null || !isGeneratedMediaKey(key, keyPrefix)) return new Response(null, { status: 404 });
    if (authorize && !(await authorize(request, { key }))) return new Response(null, { status: 403 });
    const etag = `"${key}"`;
    const cacheHeaders = { "Cache-Control": responseCacheControl, ETag: etag, "Accept-Ranges": "bytes" };
    const ifNoneMatch = (request.headers.get("If-None-Match") ?? "")
      .split(",")
      .map((tag) => tag.trim().replace(/^W\//, ""));
    if (authorize && ifNoneMatch.includes(etag)) return new Response(null, { status: 304, headers: cacheHeaders });

    const object = await read(key);
    if (!object) return new Response(null, { status: 404 });
    if (ifNoneMatch.includes(etag) || ifNoneMatch.includes("*")) {
      return new Response(null, { status: 304, headers: cacheHeaders });
    }

    const inertType = toAttachmentMimeType(object.contentType);
    const headers: Record<string, string> = {
      ...cacheHeaders,
      ...(inertType
        ? { "Content-Type": inertType }
        : { "Content-Type": DOWNLOAD_ONLY_CONTENT_TYPE, "Content-Disposition": "attachment" }),
      "Content-Security-Policy": SERVED_MEDIA_CONTENT_SECURITY_POLICY,
      "X-Content-Type-Options": "nosniff",
    };
    const size = object.bytes.byteLength;
    // `If-Range` naming another version means "send it whole": keys never change, so only ours matches.
    const ifRange = request.headers.get("If-Range");
    const range = ifRange && ifRange !== etag ? null : parseRange(request.headers.get("Range"), size);
    if (range === "unsatisfiable") {
      return new Response(null, { status: 416, headers: { ...headers, "Content-Range": `bytes */${size}` } });
    }
    if (range) {
      const part = object.bytes.slice(range.start, range.end + 1);
      return new Response(withBody ? part : null, {
        status: 206,
        headers: {
          ...headers,
          "Content-Range": `bytes ${range.start}-${range.end}/${size}`,
          "Content-Length": String(part.byteLength),
        },
      });
    }
    return new Response(withBody ? object.bytes : null, {
      headers: { ...headers, "Content-Length": String(size) },
    });
  };

  return {
    GET: (request) => serve(request, true),
    HEAD: (request) => serve(request, false),
  };
}
