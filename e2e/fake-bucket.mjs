/**
 * An S3-compatible bucket for the e2e stack, on its own origin, as strict as
 * S3 where direct uploads lean on it (attachments.spec.ts):
 *
 * - Every request is signed: header-signed calls from the server (reads,
 *   deletes) and presigned `PUT`s from the browser are both checked against
 *   the AWS SDK's own signer, over the headers the request actually carries
 *   and the body's real length — so a browser that rewrote the signed
 *   `Content-Type`, or a body of another size, is refused (403), as on S3.
 * - CORS as a bucket rule allowing `PUT` from one site origin: the preflight
 *   is answered for that origin only.
 * - Byte ranges on `GET` (Safari plays a `<video>` only from a server that
 *   honours them), unauthenticated reads (a public bucket).
 */

import { createServer } from "node:http";
import { createRequire } from "node:module";
import { join } from "node:path";

/**
 * @param {{ port: number, bucket: string, region: string, accessKeyId: string, secretAccessKey: string,
 *   allowedOrigin: string, storageDir: string }} options - `storageDir`: the package whose node_modules hold the AWS SDK signer.
 */
export function startFakeBucket({ port, bucket, region, accessKeyId, secretAccessKey, allowedOrigin, storageDir }) {
  // The AWS SDK's signer, from the package whose tests use it (isolated installs).
  const load = createRequire(join(storageDir, "package.json"));
  const { SignatureV4 } = load("@smithy/signature-v4");
  const { Sha256 } = load("@aws-crypto/sha256-js");
  const signer = new SignatureV4({
    credentials: { accessKeyId, secretAccessKey },
    region,
    service: "s3",
    sha256: Sha256,
    uriEscapePath: false,
  });
  /** @type {Map<string, { bytes: Buffer, contentType: string, cacheControl: string | null, storedAt: Date }>} */
  const objects = new Map();
  const origin = `http://localhost:${port}`;

  const dateOf = (amzDate) =>
    new Date(
      `${amzDate.slice(0, 4)}-${amzDate.slice(4, 6)}-${amzDate.slice(6, 8)}T${amzDate.slice(9, 11)}:${amzDate.slice(11, 13)}:${amzDate.slice(13, 15)}Z`,
    );

  async function presignedSignatureMatches(req, url, body) {
    const signingDate = dateOf(url.searchParams.get("X-Amz-Date") ?? "");
    const expiresIn = Number(url.searchParams.get("X-Amz-Expires"));
    if (!(signingDate.getTime() + expiresIn * 1000 > Date.now())) return false;
    const signedNames = (url.searchParams.get("X-Amz-SignedHeaders") ?? "").split(";");
    const actual = { ...req.headers, host: url.host, "content-length": String(body.length) };
    const headers = Object.fromEntries(signedNames.map((name) => [name, String(actual[name] ?? "")]));
    const query = Object.fromEntries([...url.searchParams].filter(([name]) => !name.startsWith("X-Amz-")));
    const unsigned = new Set(["x-amz-content-sha256"]);
    const presigned = await signer.presign(
      {
        method: req.method,
        protocol: url.protocol,
        hostname: url.hostname,
        port: Number(url.port),
        path: url.pathname,
        query,
        headers: { ...headers, "x-amz-content-sha256": "UNSIGNED-PAYLOAD" },
      },
      { signingDate, expiresIn, unsignableHeaders: unsigned, unhoistableHeaders: unsigned },
    );
    return presigned.query?.["X-Amz-Signature"] === url.searchParams.get("X-Amz-Signature");
  }

  async function headerSignatureMatches(req, url, body) {
    const authorization = req.headers.authorization;
    if (!authorization) return false;
    const headers = { host: url.host };
    for (const [name, value] of Object.entries(req.headers)) {
      if (name !== "authorization" && typeof value === "string") headers[name] = value;
    }
    const signedNames = /SignedHeaders=([^,]+)/.exec(authorization)?.[1]?.split(";") ?? [];
    const signed = await signer.sign(
      {
        method: req.method,
        protocol: url.protocol,
        hostname: url.hostname,
        port: Number(url.port),
        path: url.pathname,
        query: Object.fromEntries(url.searchParams),
        headers: Object.fromEntries(signedNames.map((name) => [name, headers[name] ?? ""])),
        body,
      },
      { signingDate: dateOf(String(req.headers["x-amz-date"] ?? "")) },
    );
    return signed.headers.authorization === authorization;
  }

  const cors = (req) =>
    req.headers.origin === allowedOrigin
      ? { "Access-Control-Allow-Origin": allowedOrigin, "Access-Control-Expose-Headers": "ETag", Vary: "Origin" }
      : { Vary: "Origin" };

  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", origin);
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = Buffer.concat(chunks);
    const prefix = `/${bucket}/`;
    const key = url.pathname.startsWith(prefix) ? decodeURIComponent(url.pathname.slice(prefix.length)) : null;

    if (req.method === "OPTIONS") {
      const allowed = req.headers.origin === allowedOrigin && req.headers["access-control-request-method"] === "PUT";
      res.writeHead(allowed ? 200 : 403, {
        ...cors(req),
        ...(allowed && {
          "Access-Control-Allow-Methods": "PUT",
          "Access-Control-Allow-Headers": "content-type, cache-control",
          "Access-Control-Max-Age": "600",
        }),
      });
      res.end();
      return;
    }
    // ListObjectsV2, one page: the sweep of unattached uploads lists the bucket.
    if (req.method === "GET" && url.pathname === `/${bucket}` && url.searchParams.get("list-type") === "2") {
      if (!(await headerSignatureMatches(req, url, body))) {
        res.writeHead(403).end();
        return;
      }
      const listPrefix = url.searchParams.get("prefix") ?? "";
      const contents = [...objects]
        .filter(([name]) => name.startsWith(listPrefix))
        .map(
          ([name, object]) =>
            `<Contents><Key>${name}</Key><LastModified>${object.storedAt.toISOString()}</LastModified></Contents>`,
        )
        .join("");
      res.writeHead(200, { "Content-Type": "application/xml" });
      res.end(`<ListBucketResult>${contents}<IsTruncated>false</IsTruncated></ListBucketResult>`);
      return;
    }
    if (!key) {
      res.writeHead(404, cors(req)).end();
      return;
    }

    if (req.method === "PUT") {
      const authentic = url.searchParams.has("X-Amz-Signature")
        ? await presignedSignatureMatches(req, url, body)
        : await headerSignatureMatches(req, url, body);
      if (!authentic) {
        res.writeHead(403, { ...cors(req), "Content-Type": "application/xml" });
        res.end("<Error><Code>SignatureDoesNotMatch</Code></Error>");
        return;
      }
      objects.set(key, {
        bytes: body,
        contentType: String(req.headers["content-type"] ?? "application/octet-stream"),
        cacheControl: typeof req.headers["cache-control"] === "string" ? req.headers["cache-control"] : null,
        storedAt: new Date(),
      });
      res.writeHead(200, { ...cors(req), ETag: `"${body.length}"` }).end();
      return;
    }
    if (req.method === "DELETE") {
      if (!(await headerSignatureMatches(req, url, body))) {
        res.writeHead(403).end();
        return;
      }
      objects.delete(key);
      res.writeHead(204).end();
      return;
    }
    if (req.method === "GET" || req.method === "HEAD") {
      // A public bucket: reads need no signature (the server's are signed, and accepted alike).
      const object = objects.get(key);
      if (!object) {
        res.writeHead(404, cors(req)).end("<Error><Code>NoSuchKey</Code></Error>");
        return;
      }
      const size = object.bytes.length;
      const headers = {
        ...cors(req),
        "Content-Type": object.contentType,
        "Accept-Ranges": "bytes",
        ...(object.cacheControl ? { "Cache-Control": object.cacheControl } : {}),
      };
      const range = /^bytes=(\d+)-(\d*)$/.exec(String(req.headers.range ?? ""));
      if (range) {
        const first = Number(range[1]);
        if (first >= size) {
          res.writeHead(416, { ...headers, "Content-Range": `bytes */${size}` }).end();
          return;
        }
        const last = Math.min(range[2] ? Number(range[2]) : size - 1, size - 1);
        res.writeHead(206, {
          ...headers,
          "Content-Range": `bytes ${first}-${last}/${size}`,
          "Content-Length": last - first + 1,
        });
        res.end(req.method === "HEAD" ? undefined : object.bytes.subarray(first, last + 1));
        return;
      }
      res.writeHead(200, { ...headers, "Content-Length": size });
      res.end(req.method === "HEAD" ? undefined : object.bytes);
      return;
    }
    res.writeHead(405).end();
  });
  server.listen(port, "127.0.0.1");
  return { origin, objects, server };
}
