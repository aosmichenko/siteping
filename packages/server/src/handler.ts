import { hasOwn, SitepingConfigError, type SitepingLogger } from "@siteping/core";
import { type AccessGate, createAccessGate, createApiKeyGate } from "./access.js";
import { DEFAULT_MAX_BODY_BYTES } from "./constants.js";
import { preflightResponse } from "./cors.js";
import { resolveMedia } from "./media.js";
import { createMediaSweeper } from "./media-sweep.js";
import { createNotifier } from "./notify.js";
import { createCommentOperation } from "./operations/create-comment.js";
import { createFeedbackOperation } from "./operations/create-feedback.js";
import { deleteCommentOperation } from "./operations/delete-comment.js";
import { deleteFeedbackOperation } from "./operations/delete-feedback.js";
import { directUploadOperation } from "./operations/direct-upload.js";
import { listFeedbacksOperation } from "./operations/list-feedbacks.js";
import { updateFeedbackOperation } from "./operations/update-feedback.js";
import { uploadMediaOperation } from "./operations/upload-media.js";
import type {
  SitepingAccessHandlerOptions,
  SitepingApiKeyHandlerOptions,
  SitepingHandler,
  SitepingHandlerBaseOptions,
  SitepingHandlerOptions,
  SitepingHttpMethod,
  SitepingPrincipal,
} from "./options.js";
import { createPipeline, type Pipeline, type Scope } from "./pipeline.js";
import { checkWebhookConfigs, subscribesTo, type WebhookConfig } from "./webhooks.js";

const consoleLogger: Pick<SitepingLogger, "error"> = {
  error(message, context) {
    console.error(message, context);
  },
};

/**
 * `logger`, made safe to call anywhere: a throw, or a rejection of what it
 * returns — unhandled, fatal in Node by default — falls back to `console.error`.
 */
function safeLogger(logger: Pick<SitepingLogger, "error">): Pick<SitepingLogger, "error"> {
  return {
    error(message, context) {
      try {
        Promise.resolve(logger.error(message, context)).catch(() => consoleLogger.error(message, context));
      } catch {
        consoleLogger.error(message, context);
      }
    },
  };
}

/** An operation on a request that passed the access gate, with its JSON body. */
type BodyOperation<Principal> = (scope: Scope<Principal>, body: unknown) => Promise<Response>;

/**
 * One method, two resources: a JSON body carrying `commentKey` targets a
 * comment, any other body a feedback — whose payloads never carry that key.
 */
function routeByBody<Principal>(
  pipeline: Pipeline<Principal>,
  method: SitepingHttpMethod,
  commentKey: "feedbackId" | "commentId",
  comment: BodyOperation<Principal>,
  feedback: BodyOperation<Principal>,
  upload?: BodyOperation<Principal>,
): (request: Request) => Promise<Response> {
  return async (request) => {
    const entry = await pipeline.enter(request, method);
    if (!entry.ok) return entry.response;
    const body = await pipeline.readJson(entry.value);
    if (!body.ok) return body.response;
    // A step of a direct upload names it: `{ upload: "start" | "finish", … }`.
    // Only those two values: a feedback a host extended with its own `upload`
    // field stays a feedback.
    if (upload && isDirectUploadStep(body.value)) return upload(entry.value, body.value);
    return (hasOwn(body.value, commentKey) ? comment : feedback)(entry.value, body.value);
  };
}

/** Whether a JSON body is a step of a direct upload. */
function isDirectUploadStep(body: unknown): boolean {
  if (!hasOwn(body, "upload")) return false;
  const step = (body as { upload?: unknown }).upload;
  return step === "start" || step === "finish";
}

/** A body that is a file rather than JSON: the media route's. */
const FILE_CONTENT_TYPE = /^\s*(image|video)\//i;

/**
 * Create the SitePing HTTP API over any `SitepingStore`, using only the Fetch
 * API (`Request` → `Response`): one handler per method, to mount in Next.js
 * route handlers, Hono, Remix, SvelteKit, Bun, Deno or edge workers.
 *
 * **Rate limiting** is not handled by this library. Apply rate limiting at the
 * framework or reverse-proxy level (e.g. Next.js middleware, Nginx, Cloudflare).
 * The POST endpoint in particular should be rate-limited to prevent abuse, since
 * the widget typically calls it from unauthenticated browser contexts.
 *
 * Access is either the built-in `apiKey` policy or your own `access` policy
 * (sessions, JWTs, roles…) — see `SitepingAccessHandlerOptions`.
 *
 * @throws Error without a `store`; with a `maxBodyBytes` that is not a
 * positive integer, or a webhook `timeoutMs` no timer holds; in production
 * without `apiKey` (see `requireAuthForDestructive`); or with
 * `access.authorize` over a store without `verifyProjectOwnership`, since
 * PATCH/DELETE could then reach a record of a project the caller is not
 * authorized for.
 *
 * @example Next.js App Router — `app/api/siteping/route.ts`
 * ```ts
 * import { createSitepingHandler } from '@siteping/server'
 * import { store } from '@/lib/siteping-store'
 *
 * export const { GET, POST, PATCH, DELETE, OPTIONS } = createSitepingHandler({
 *   store,
 *   apiKey: process.env.SITEPING_API_KEY,
 * })
 * ```
 */
export function createSitepingHandler<Principal extends SitepingPrincipal>(
  options: SitepingAccessHandlerOptions<Principal>,
): SitepingHandler;
export function createSitepingHandler(options: SitepingApiKeyHandlerOptions): SitepingHandler;
/** Options assembled at runtime, either policy. */
export function createSitepingHandler<Principal extends SitepingPrincipal>(
  options: SitepingHandlerOptions<Principal>,
): SitepingHandler;
export function createSitepingHandler<Principal extends SitepingPrincipal>(
  options: SitepingHandlerOptions<Principal>,
): SitepingHandler {
  // Both policies share the callbacks, typed over `Principal` (`null` under apiKey).
  const {
    store,
    allowedOrigins,
    webhooks,
    waitUntil,
    beforeCreate,
    beforeComment,
    presentFeedback,
    hooks = {},
    logger: customLogger,
    describeError,
    maxBodyBytes = DEFAULT_MAX_BODY_BYTES,
    media: mediaOptions,
  } = options as SitepingHandlerBaseOptions<Principal>;
  if (!store) {
    throw new SitepingConfigError("CONFIG_STORE_MISSING", "[siteping] createSitepingHandler requires a `store`.");
  }
  if (!Number.isSafeInteger(maxBodyBytes) || maxBodyBytes <= 0) {
    throw new SitepingConfigError(
      "CONFIG_MAX_BODY_BYTES_INVALID",
      `[siteping] createSitepingHandler: \`maxBodyBytes\` must be a positive integer, got ${maxBodyBytes}.`,
    );
  }
  // A custom `authorize` may scope callers to projects, but PATCH/DELETE
  // address records by id: without the ownership check, the project a caller
  // claims (and is authorized for) need not be the record's. Fail closed.
  if (options.access?.authorize && !store.verifyProjectOwnership) {
    throw new SitepingConfigError(
      "CONFIG_OWNERSHIP_CHECK_MISSING",
      "[siteping] createSitepingHandler: `access.authorize` needs a store implementing `verifyProjectOwnership`. " +
        "Without it, a caller authorized for one project could PATCH or DELETE another project's feedback by id.",
    );
  }

  const media = resolveMedia(mediaOptions, store);

  // The `apiKey` policy never resolves a principal: its scopes carry `null`.
  const gate = options.access
    ? createAccessGate(options.access)
    : (createApiKeyGate(options) as AccessGate<unknown> as AccessGate<Principal>);
  const logger = customLogger ? safeLogger(customLogger) : consoleLogger;
  const pipeline = createPipeline({ gate, allowedOrigins, logger, describeError, presentFeedback, maxBodyBytes });
  // Normalised once so every POST skips the allocation; an empty list
  // short-circuits dispatch.
  const webhookList: ReadonlyArray<WebhookConfig> = webhooks
    ? Array.isArray(webhooks)
      ? (webhooks as ReadonlyArray<WebhookConfig>)
      : [webhooks as WebhookConfig]
    : [];
  checkWebhookConfigs(webhookList);
  // A reply is notified once per insert, which only a store reporting its
  // inserts can tell from a retried post. Fail closed rather than notify every
  // retry (or none, silently).
  if (
    !store.addCommentIfAbsent &&
    (hooks.onCommentCreated || webhookList.some((config) => subscribesTo(config, "comment.created")))
  ) {
    throw new Error(
      "[siteping] createSitepingHandler: `comment.created` webhooks and the `onCommentCreated` hook need a store " +
        "implementing `addCommentIfAbsent`, which tells a new reply from a retried one.",
    );
  }
  const notify = createNotifier(webhookList, waitUntil, pipeline);
  const sweeper = createMediaSweeper({ media, store, logger, waitUntil });
  const directUpload = directUploadOperation({ store, media, sweeper, pipeline });
  const postJson = routeByBody(
    pipeline,
    "POST",
    "feedbackId",
    createCommentOperation({
      store,
      pipeline,
      notify,
      media,
      beforeComment,
      onCommentCreated: hooks.onCommentCreated?.bind(hooks),
    }),
    createFeedbackOperation({
      store,
      pipeline,
      notify,
      media,
      beforeCreate,
      // Bound so hooks written as class methods keep their `this`.
      onCreated: hooks.onCreated?.bind(hooks),
    }),
    directUpload,
  );
  const uploadMedia = uploadMediaOperation({ store, media, sweeper, pipeline });

  return {
    OPTIONS: (request: Request): Response => preflightResponse(request, allowedOrigins),
    // An image or a video body is an upload; anything else is JSON — a step
    // of a direct upload when it names `upload`, a comment when it names a
    // `feedbackId`, else a feedback.
    POST: async (request: Request): Promise<Response> => {
      if (!FILE_CONTENT_TYPE.test(request.headers.get("Content-Type") ?? "")) return postJson(request);
      const entry = await pipeline.enter(request, "POST");
      return entry.ok ? uploadMedia(entry.value) : entry.response;
    },
    GET: listFeedbacksOperation({ store, pipeline, media }),
    PATCH: updateFeedbackOperation({ store, pipeline, notify, onUpdated: hooks.onUpdated?.bind(hooks) }),
    DELETE: routeByBody(
      pipeline,
      "DELETE",
      "commentId",
      deleteCommentOperation({ store, pipeline, media }),
      deleteFeedbackOperation({
        store,
        pipeline,
        notify,
        media,
        onDeleting: hooks.onDeleting?.bind(hooks),
        onDeleted: hooks.onDeleted?.bind(hooks),
      }),
    ),
    sweepMedia: (options) => sweeper.run(options),
  };
}
