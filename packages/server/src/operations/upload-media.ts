import { attachmentKindOf, type MediaAttachment, matchesMediaSignature, toAttachmentMimeType } from "@siteping/core";
import { ERROR_MESSAGES } from "../constants.js";
import { maxBytesFor, type ResolvedMedia } from "../media.js";
import type { Pipeline, Scope } from "../pipeline.js";
import { mediaUploadQuerySchema } from "../validation.js";

interface UploadMediaDependencies<Principal> {
  media: ResolvedMedia | null;
  pipeline: Pipeline<Principal>;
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
 * the limit of its kind, and the access policy's word (`uploadMedia`).
 */
export function uploadMediaOperation<Principal>({ media, pipeline }: UploadMediaDependencies<Principal>) {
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

      const bytes = await pipeline.readBytes(scope, maxBytesFor(media, mimeType));
      if (bytes === null) return pipeline.error(scope, 413, ERROR_MESSAGES.attachmentTooLarge);
      if (bytes.byteLength === 0) return pipeline.error(scope, 400, ERROR_MESSAGES.attachmentEmpty);
      if (!matchesMediaSignature(bytes, mimeType)) {
        return pipeline.error(scope, 415, ERROR_MESSAGES.attachmentSignatureMismatch);
      }

      const { url } = await media.storage.upload(bytes, { mimeType, projectName, clientId });
      const attachment: MediaAttachment = {
        url,
        mimeType,
        kind: attachmentKindOf(mimeType),
        name,
        size: bytes.byteLength,
      };
      return pipeline.json(scope, attachment, { status: 201 });
    } catch (error) {
      return pipeline.fail(scope, "[siteping] Failed to store an attachment", error);
    }
  };
}
