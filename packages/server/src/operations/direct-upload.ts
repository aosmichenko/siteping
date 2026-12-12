import type { MediaAttachment, SitepingStore } from "@siteping/core";
import { attachmentKindOf, matchesMediaSignature, toAttachmentMimeType } from "@siteping/core/attachments";
import { ERROR_MESSAGES } from "../constants.js";
import { attachmentsReady, maxBytesFor, type ResolvedMedia } from "../media.js";
import type { MediaSweeper } from "../media-sweep.js";
import type { Pipeline, Scope } from "../pipeline.js";
import { directUploadSchema } from "../validation.js";
import { budgetRefusal } from "./upload-media.js";

interface DirectUploadDependencies<Principal> {
  store: SitepingStore;
  media: ResolvedMedia | null;
  sweeper: MediaSweeper;
  pipeline: Pipeline<Principal>;
}

/**
 * A JSON `POST` with `upload` — a file sent straight to the storage
 * (`MediaStorage.createUpload`), in two steps:
 *
 * - `{ upload: "start", projectName, clientId, name, mimeType, size }` checks
 *   the type, the declared size against its kind's limit, the access policy
 *   (`uploadMedia`), the migration and the upload budget, then answers `201`
 *   with the signed request to send the file with and the URL it will have.
 * - `{ upload: "finish", …, url }` once it is sent: the URL must be the
 *   storage's for that `clientId`, and the file there non-empty, within the
 *   limit and of the declared type by its first bytes — a file that is not
 *   is deleted. Answers `201` with the attachment, as the media route does.
 *
 * The server never sees the bytes, so it cannot strip their metadata as it
 * does on the media route: the widget and the dashboard do before sending.
 */
export function directUploadOperation<Principal>({
  store,
  media,
  sweeper,
  pipeline,
}: DirectUploadDependencies<Principal>) {
  return async (scope: Scope<Principal>, body: unknown): Promise<Response> => {
    const storage = media?.storage;
    if (!media || !storage?.createUpload || !storage.inspect) {
      return pipeline.error(scope, 501, ERROR_MESSAGES.directUploadUnsupported);
    }
    const parsed = pipeline.validate(scope, directUploadSchema, body);
    if (!parsed.ok) return parsed.response;
    const step = parsed.value;
    const { projectName, clientId, name } = step;
    const mimeType = toAttachmentMimeType(step.mimeType);
    if (!mimeType || !media.mimeTypes.includes(mimeType)) {
      return pipeline.error(scope, 415, ERROR_MESSAGES.attachmentTypeUnsupported);
    }
    const maxBytes = maxBytesFor(media, mimeType);

    try {
      const refusal = await pipeline.authorize(scope, { action: "uploadMedia", projectName });
      if (refusal) return refusal;
      if (!(await attachmentsReady(store))) return pipeline.error(scope, 503, ERROR_MESSAGES.attachmentsNotMigrated);

      if (step.upload === "start") {
        if (step.size > maxBytes) return pipeline.error(scope, 413, ERROR_MESSAGES.attachmentTooLarge);
        const overBudget = await budgetRefusal(scope, media, pipeline, projectName, step.size);
        if (overBudget) return overBudget;
        const signed = await storage.createUpload({ mimeType, size: step.size, projectName, clientId });
        return pipeline.json(scope, signed, { status: 201 });
      }

      if ((await storage.owns(step.url, clientId)) !== true) {
        return pipeline.error(scope, 400, ERROR_MESSAGES.attachmentNotOwned);
      }
      const found = await storage.inspect(step.url);
      if (!found) return pipeline.error(scope, 404, ERROR_MESSAGES.uploadNotFound);
      // What arrived is not what was declared: nothing may hold it, so it goes now.
      const discard = async (status: 400 | 413 | 415, message: string): Promise<Response> => {
        await storage.delete?.(step.url).catch(() => undefined);
        return pipeline.error(scope, status, message);
      };
      if (found.size === 0) return discard(400, ERROR_MESSAGES.attachmentEmpty);
      if (found.size > maxBytes) return discard(413, ERROR_MESSAGES.attachmentTooLarge);
      if (!matchesMediaSignature(found.head, mimeType)) return discard(415, ERROR_MESSAGES.attachmentSignatureMismatch);

      const attachment: MediaAttachment = {
        url: step.url,
        mimeType,
        kind: attachmentKindOf(mimeType),
        name,
        size: found.size,
      };
      sweeper.maybeRun();
      return pipeline.json(scope, attachment, { status: 201 });
    } catch (error) {
      return pipeline.fail(scope, "[siteping] Failed to handle a direct upload", error);
    }
  };
}
