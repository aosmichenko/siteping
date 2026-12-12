import type { MediaAttachment, SitepingStore } from "@siteping/core";
import { attachmentKindOf, matchesMediaSignature, toAttachmentMimeType } from "@siteping/core/attachments";
import { stripMetadata } from "@siteping/core/strip-metadata";
import { ERROR_MESSAGES } from "../constants.js";
import { attachmentsReady, maxBytesFor, type ResolvedMedia } from "../media.js";
import type { MediaSweeper } from "../media-sweep.js";
import type { Pipeline, Scope } from "../pipeline.js";
import { mediaUploadQuerySchema } from "../validation.js";

interface UploadMediaDependencies<Principal> {
  store: SitepingStore;
  media: ResolvedMedia | null;
  sweeper: MediaSweeper;
  pipeline: Pipeline<Principal>;
}

/**
 * `null` when the upload budget lets `bytes` more through for the project,
 * its `429` (with `Retry-After`) otherwise. The project side is not counted.
 */
export async function budgetRefusal<Principal>(
  scope: Scope<Principal>,
  media: ResolvedMedia,
  pipeline: Pipeline<Principal>,
  projectName: string,
  bytes: number,
): Promise<Response | null> {
  if (!media.uploadLimit || (await pipeline.canCommentAsTeam(scope, projectName))) return null;
  const key = await media.uploadLimit.key(scope.context.request, projectName);
  const retryAfterMs = await media.uploadLimit.limiter.take(key, bytes);
  if (retryAfterMs === null) return null;
  return pipeline.json(
    scope,
    { error: ERROR_MESSAGES.tooManyUploads },
    { status: 429, headers: { "Retry-After": String(Math.max(1, Math.ceil(retryAfterMs / 1000))) } },
  );
}

/** The upload query's parameters, as raw strings — everything else is ignored. */
function readUploadQuery(request: Request): Record<string, string> {
  const searchParams = new URL(request.url).searchParams;
  const query: Record<string, string> = {};
  for (const key of ["projectName", "clientId", "name"] as const) {
    const value = searchParams.get(key);
    if (value !== null) query[key] = value;
  }
  return query;
}

/**
 * `POST` whose body is an image or a video — store it and answer the
 * attachment a feedback or a reply then carries. Checked before anything is
 * stored: an accepted type, the file's first bytes matching it, a size within
 * the limit of its kind, and the access policy's word (`uploadMedia`). Stored
 * without its capture location (see `stripMetadata`).
 */
export function uploadMediaOperation<Principal>({
  store,
  media,
  sweeper,
  pipeline,
}: UploadMediaDependencies<Principal>) {
  return async (scope: Scope<Principal>): Promise<Response> => {
    const { request } = scope.context;
    if (!media) return pipeline.error(scope, 501, ERROR_MESSAGES.mediaUnsupported);

    const mimeType = toAttachmentMimeType(request.headers.get("Content-Type"));
    if (!mimeType || !media.mimeTypes.includes(mimeType)) {
      return pipeline.error(scope, 415, ERROR_MESSAGES.attachmentTypeUnsupported);
    }
    const query = pipeline.validate(scope, mediaUploadQuerySchema, readUploadQuery(request));
    if (!query.ok) return query.response;
    const { projectName, clientId, name } = query.value;

    try {
      const refusal = await pipeline.authorize(scope, { action: "uploadMedia", projectName });
      if (refusal) return refusal;
      // No file goes to the storage that no message could hold yet.
      if (!(await attachmentsReady(store))) return pipeline.error(scope, 503, ERROR_MESSAGES.attachmentsNotMigrated);

      const maxBytes = maxBytesFor(media, mimeType);
      // The budget, before any byte is read: what the upload announces, or the
      // most it may be.
      const declared = Number(request.headers.get("Content-Length"));
      const announced = Number.isSafeInteger(declared) && declared > 0 ? Math.min(declared, maxBytes) : maxBytes;
      const overBudget = await budgetRefusal(scope, media, pipeline, projectName, announced);
      if (overBudget) return overBudget;

      const bytes = await pipeline.readBytes(scope, maxBytes);
      if (bytes === null) return pipeline.error(scope, 413, ERROR_MESSAGES.attachmentTooLarge);
      if (bytes.byteLength === 0) return pipeline.error(scope, 400, ERROR_MESSAGES.attachmentEmpty);
      if (!matchesMediaSignature(bytes, mimeType)) {
        return pipeline.error(scope, 415, ERROR_MESSAGES.attachmentSignatureMismatch);
      }
      // The widget cleans files before they leave the browser; anything else
      // posting here may not have. In place: the size stays.
      stripMetadata(bytes, mimeType);

      const { url } = await media.storage.upload(bytes, { mimeType, projectName, clientId });
      const attachment: MediaAttachment = {
        url,
        mimeType,
        kind: attachmentKindOf(mimeType),
        name,
        size: bytes.byteLength,
      };
      // Uploads are what leaves files behind: the clean-up runs when one is due.
      sweeper.maybeRun();
      return pipeline.json(scope, attachment, { status: 201 });
    } catch (error) {
      return pipeline.fail(scope, "[siteping] Failed to store an attachment", error);
    }
  };
}
