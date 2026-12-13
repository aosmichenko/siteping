import type {
  AttachmentMimeType,
  CommentPayload,
  CommentRecord,
  FeedbackCreateInput,
  FeedbackRecord,
  MediaStorage,
  SitepingLogger,
  SitepingStore,
} from "@siteping/core";
import type { SweepMediaOptions, SweepMediaResult } from "./media-sweep.js";
import type { UploadLimitOptions } from "./upload-limit.js";
import type { WebhookConfig } from "./webhooks.js";

/** HTTP methods served by `createSitepingHandler`. */
export type SitepingHttpMethod = "GET" | "POST" | "PATCH" | "DELETE" | "OPTIONS";

/** What a request does, as `SitepingAccessControl.authorize` sees it. */
export type SitepingAction =
  | "create"
  | "list"
  | "update"
  | "delete"
  | "deleteAll"
  | "createComment"
  | "deleteComment"
  | "uploadMedia";

/** The request being served, and who sent it. */
export interface SitepingRequestContext<Principal> {
  request: Request;
  /** Whoever `access.authenticate` resolved — always `null` under the `apiKey` policy. */
  principal: Principal;
}

/**
 * The project a response is about, and the request it answers — what
 * `canReadAuthorEmail` and `canCommentAsTeam` decide for, beside the
 * principal.
 */
export interface SitepingProjectContext {
  request: Request;
  /** Project of the records the response carries, or of the thread a comment joins. */
  projectName: string;
}

/** What `SitepingAccessControl.authorize` decides about. */
export interface SitepingAuthorizationContext<Principal> extends SitepingRequestContext<Principal> {
  action: SitepingAction;
  /** Project the request targets: the body's for writes, the query's for reads. */
  projectName: string;
  /** Target record of `update` and `delete`; the feedback whose thread `createComment` and `deleteComment` target. */
  feedbackId?: string;
  /**
   * Target comment of `deleteComment`. A `dryRun` asks first without one,
   * for the feedback's whole thread; when that answer is `false`, it asks
   * again for each comment of the thread, with its id.
   */
  commentId?: string;
  /**
   * `true` when nothing is being done: the handler fills in the
   * `permissions` of a response — see `SitepingAccessControl.authorize`.
   * `request` is then the response's own (a `GET`, `POST` or `PATCH`),
   * whatever `action` asks about: decide by `action`, not `request.method`.
   */
  dryRun?: boolean;
}

/**
 * Who `access.authenticate` may resolve: a user object, an id, a token's
 * claims. Never a boolean — a `false` check would read as a signed-in caller.
 */
export type SitepingPrincipal = object | string | number;

/**
 * A custom access policy — sessions, JWTs, roles — resolved from the standard
 * `Request` (a cookie, a header, a proxy identity…), in place of `apiKey`.
 *
 * - `authenticate` resolving a falsy value (`null`, `undefined`, `""`, `0`,
 *   or `false` from plain JavaScript) → 401, on every method but `OPTIONS`.
 * - `authorize` resolving `false` → 403. Defaults to allowing every
 *   authenticated principal. When set, the store must implement
 *   `verifyProjectOwnership`: PATCH/DELETE address records by id, and the
 *   check is what binds the authorized `projectName` to the record. It is
 *   also asked, with `dryRun: true`, to fill in the `permissions` of every
 *   feedback a response carries — `update`, `delete`, `createComment` and
 *   `deleteComment` (without a `commentId`, for the whole thread) per
 *   feedback, plus `deleteAll` once per list — so clients hide what it
 *   would refuse. When the thread-wide `deleteComment` answer is `false`,
 *   each comment is asked about with its `commentId`, for its own
 *   `permissions`. A dry run that throws refuses that permission (logged)
 *   rather than failing the response. Keep it fast: a page of 50 feedbacks
 *   takes 201 dry runs, plus one per comment of a thread it refuses
 *   wholesale, 8 at a time, sharing the one `request` — cache lookups per
 *   request. That request is the response's whatever the action, and
 *   `authenticate` is not asked again: a principal it admits on some
 *   methods only needs `authorize` to refuse it the other actions.
 * - `canReadAuthorEmail` decides whether responses include `authorEmail`
 *   (reviewer PII), on feedbacks and their comments — the list, the PATCH
 *   answer and the POST answer alike. It is asked once per request, for the
 *   project the request targets (`context.projectName`). Only `true`
 *   includes it: without the callback, every response blanks it. A policy
 *   that serves anonymous visitors resolves a principal for them too, so
 *   being authenticated says nothing about who may read reviewers' emails.
 * - `canCommentAsTeam` decides whether a comment that asks for the `team`
 *   role keeps it, in the project of its thread; otherwise it is stamped
 *   `client`. Defaults to the principal's `canReadAuthorEmail` answer for
 *   that project (whoever may read reviewer emails is on the project side),
 *   so a policy that sets neither never lets a caller speak as the team.
 *   Once set, anything but `true` (`undefined` from plain JavaScript
 *   included) refuses.
 *
 * A throw from any of them answers a logged 500, before anything is written.
 */
export interface SitepingAccessControl<Principal extends SitepingPrincipal> {
  authenticate(request: Request): Principal | null | undefined | Promise<Principal | null | undefined>;
  authorize?(context: SitepingAuthorizationContext<Principal>): boolean | Promise<boolean>;
  canReadAuthorEmail?(principal: Principal, context: SitepingProjectContext): boolean | Promise<boolean>;
  canCommentAsTeam?(principal: Principal, context: SitepingProjectContext): boolean | Promise<boolean>;
}

/**
 * What a DELETE removes: one record, or a whole project (`deleteAll`) —
 * never a comment, whose deletion runs no hook.
 */
export type SitepingDeletionTarget =
  | { kind: "single"; id: string; projectName: string }
  | { kind: "project"; projectName: string };

/**
 * A stored reply, as `onCommentCreated` and the `comment.created` webhook
 * receive it: the comment record plus the project of its feedback — the one
 * the request named, checked against the feedback when the store implements
 * `verifyProjectOwnership`.
 */
export interface SitepingCreatedComment extends CommentRecord {
  projectName: string;
}

/**
 * Side effects around persistence — issue trackers, chat notifications,
 * search indexes, audit logs. Hooks receive the stored record, `clientId` and
 * `authorEmail` included.
 *
 * `onCreated`, `onUpdated`, `onDeleted` and `onCommentCreated` are awaited
 * before the response (so serverless runtimes do not freeze them
 * mid-flight); a throw is logged and never fails the request — the write
 * already happened. `onCreated` runs once per inserted feedback and
 * `onCommentCreated` once per inserted reply, never for a replayed
 * `clientId`; `onCommentCreated` needs a store implementing
 * `addCommentIfAbsent`, which tells the two apart (the handler refuses to
 * start without it).
 * `onDeleting` runs before the delete: throw to abort it (the record is kept
 * and the request answers 502), e.g. when a resource tied to the feedback
 * could not be cleaned up and the delete must be retried.
 */
export interface SitepingLifecycleHooks<Principal> {
  onCreated?(feedback: FeedbackRecord, context: SitepingRequestContext<Principal>): void | Promise<void>;
  onUpdated?(feedback: FeedbackRecord, context: SitepingRequestContext<Principal>): void | Promise<void>;
  onDeleting?(target: SitepingDeletionTarget, context: SitepingRequestContext<Principal>): void | Promise<void>;
  onDeleted?(target: SitepingDeletionTarget, context: SitepingRequestContext<Principal>): void | Promise<void>;
  onCommentCreated?(comment: SitepingCreatedComment, context: SitepingRequestContext<Principal>): void | Promise<void>;
}

/**
 * Image and video attachments — what `createSitepingHandler` accepts on its
 * media route and lets feedbacks and replies carry.
 *
 * The route is a `POST` to the endpoint whose body is the file itself, its
 * `Content-Type` an accepted type, with `?projectName=<project>&name=<file
 * name>`. The handler checks the type against the file's first bytes and the
 * size against the limits, asks the access policy (`action: "uploadMedia"`),
 * stores it through `storage` and answers `201` with the `MediaAttachment`
 * to send with the message. A message's attachments must then be ones this
 * storage `owns`.
 */
export interface SitepingMediaOptions {
  /** Where the files go — `createMediaStorage` from `@siteping/screenshot-storage`, or your own. */
  storage: MediaStorage;
  /**
   * Accepted content types — every `ATTACHMENT_MIME_TYPES` entry by default.
   * A subset only (no SVG, ever: opened directly, it runs scripts with the
   * origin that serves it); anything else refuses to start.
   */
  mimeTypes?: ReadonlyArray<AttachmentMimeType> | undefined;
  /**
   * Largest image accepted, in bytes — 10 MiB by default, a phone photo with
   * room to spare (the widget redraws photos at 4096 px at most). Through
   * the media route, an upload is held in this process's memory while it is
   * checked and stored: this is also the memory one image upload may take.
   */
  maxImageBytes?: number | undefined;
  /**
   * Largest video accepted, in bytes — 100 MiB by default, a few minutes of
   * screen recording. Through the media route, each upload in flight holds
   * up to this much memory: lower it on a small server, or send files
   * straight to the bucket (`createMediaStorage(s3, { directUpload: true })`).
   * 4 MiB by default on a serverless platform, see `recording`.
   */
  maxVideoBytes?: number | undefined;
  /**
   * Whether clients may offer to record the screen (the widget's Record
   * button), the recording sent as a video within `maxVideoBytes`. On by
   * default — except on a serverless platform without direct uploads, see
   * below.
   *
   * **Serverless platforms** (Vercel, Netlify, AWS Lambda — recognised by
   * the `VERCEL`, `NETLIFY` or `AWS_LAMBDA_FUNCTION_NAME` variable) cap a
   * request body at a few megabytes. Over a storage without direct uploads
   * (`createMediaStorage(s3, { directUpload: true })`), files go through
   * this handler, so the defaults follow the cap: `maxImageBytes` and
   * `maxVideoBytes` become 4 MiB and `recording` is off, and the handler
   * says so once at startup. Options you set are kept as they are.
   */
  recording?: boolean | undefined;
  /**
   * The upload budget: 500 uploads and 2 GiB per project and hour by
   * default, counted in this process. Past it, the media route answers `429`
   * with `Retry-After`. Uploads the access policy lets speak as the team
   * (the `apiKey`, `canCommentAsTeam`) are not counted. `false` turns it off
   * — for a limiter you already run in front of the endpoint.
   */
  uploadLimit?: UploadLimitOptions | false | undefined;
  /**
   * The clean-up of uploads no message holds — files uploaded for a
   * feedback or a reply that was never sent. On by default when the storage
   * can list and delete its files (`createMediaStorage` over the S3,
   * filesystem, database or memory backends): after an upload, the handler
   * starts one in the background when the last one in this process is older
   * than `everyMs`, and removes the unreferenced files older than
   * `olderThanMs`. Run it from a cron job instead with `handler.sweepMedia()`
   * — on serverless platforms, where a process seldom lives that long — and
   * turn this off with `false`.
   */
  sweep?: SitepingMediaSweepOptions | false | undefined;
}

/** When the automatic media sweep runs — see `SitepingMediaOptions.sweep`. */
export interface SitepingMediaSweepOptions {
  /** Least time between two automatic sweeps of one process, in milliseconds — six hours by default. */
  everyMs?: number | undefined;
  /**
   * Leave uploads younger than this alone, in milliseconds — 24 hours by
   * default: a visitor may still be writing the message the file is for. A
   * draft left open longer loses its files.
   */
  olderThanMs?: number | undefined;
}

/** Options shared by both access policies. */
export interface SitepingHandlerBaseOptions<Principal> {
  /** Persistence backend — any `SitepingStore` (Prisma, Drizzle, memory, your own). */
  store: SitepingStore;
  /**
   * Allowed CORS origins (exact match) — when set, only these origins get CORS
   * headers. When unset, no CORS headers are emitted and browsers block
   * cross-origin widgets. Under `access`, it also bounds which origins may
   * send POST/PATCH/DELETE.
   */
  allowedOrigins?: ReadonlyArray<string> | undefined;
  /**
   * Image and video attachments on feedbacks and replies — see
   * `SitepingMediaOptions`. Without it, the media route answers `501` and a
   * message carrying attachments `400`.
   */
  media?: SitepingMediaOptions | undefined;
  /**
   * Largest JSON request body accepted, in bytes — 4 MiB by default, twice the
   * largest submission the validation accepts. A longer body answers 413:
   * refused on its `Content-Length`, or once that many bytes have streamed
   * in, before any of it is parsed.
   */
  maxBodyBytes?: number | undefined;
  /**
   * Outgoing webhooks fired after a write succeeds — by default when a
   * feedback is stored; each config's `events` opts into status changes,
   * deletions and replies (see `WebhookEvent`).
   *
   * Pass a single config or an array — every entry subscribed to an event
   * receives a POST with a type-specific payload (Slack, Discord, or generic
   * JSON) and an `X-Siteping-Event` header naming it. Dispatch is
   * fire-and-forget: the HTTP response is returned to the widget before
   * webhook delivery completes, so a slow receiver never blocks the client.
   * Provide `onError` on each config to observe failures. A `comment.created`
   * subscription needs a store implementing `addCommentIfAbsent` (the
   * handler refuses to start without it).
   */
  webhooks?: WebhookConfig | ReadonlyArray<WebhookConfig>;
  /**
   * Hand the webhook deliveries to the runtime, which may otherwise freeze
   * or cancel them once the response is sent (serverless functions, edge
   * workers): Next.js `after`, `waitUntil` from `@vercel/functions` or from
   * `cloudflare:workers` — a standalone function, not an unbound method.
   * Called once per notified event with a promise that never rejects; a
   * throw is logged and the delivery still runs.
   */
  waitUntil?: ((promise: Promise<unknown>) => void) | undefined;
  /**
   * Rewrite the validated input before it is stored: impose the project or
   * the author from the session, redact secrets from free text, drop fields
   * you do not keep. Runs before `access.authorize`, which sees the effective
   * `projectName`. A throw answers a logged 500 and stores nothing.
   */
  beforeCreate?(
    input: FeedbackCreateInput,
    context: SitepingRequestContext<Principal>,
  ): FeedbackCreateInput | Promise<FeedbackCreateInput>;
  /**
   * `beforeCreate` for the replies of a thread: rewrite the validated comment
   * before it is stored — impose the author from the session, redact secrets
   * from its body, pin the project. Runs before `access.authorize`, which
   * sees the effective `projectName` and `feedbackId`, so before the feedback
   * is looked up too: it may run for a feedback that turns out not to exist.
   * The `authorRole` it returns is still a claim: `team` is kept only for a
   * caller the policy vouches for. A throw answers a logged 500 and stores
   * nothing.
   */
  beforeComment?(
    input: CommentPayload,
    context: SitepingRequestContext<Principal>,
  ): CommentPayload | Promise<CommentPayload>;
  /**
   * Transform each record right before it is serialized in a response, e.g.
   * read-time redaction. It receives the record as the store returned it,
   * columns of your own included. Afterwards, only the documented fields
   * are sent (never `clientId`, nor a key the store or this callback adds),
   * and `authorEmail` is blanked when the requester may not read it, on the
   * record and on each comment of its thread.
   */
  presentFeedback?(feedback: FeedbackRecord, context: SitepingRequestContext<Principal>): FeedbackRecord;
  /** Lifecycle side effects — see `SitepingLifecycleHooks`. */
  hooks?: SitepingLifecycleHooks<Principal>;
  /**
   * Where unexpected failures are reported, through `error` — the one level
   * the handler uses, so `{ error }` alone is enough. Defaults to
   * `console.error`. A logger that throws, or returns a promise that rejects
   * (a log shipper down), falls back to `console.error`: it never fails the
   * request, nor leaves a rejection unhandled. adapter-prisma also hands it
   * to the `PrismaStore` it builds when it takes warnings (`warn`).
   */
  logger?: SitepingLogger | undefined;
  /**
   * Map an unexpected failure to the `error` string sent to the client.
   * Return `undefined` for the default (`"Internal server error"`). Store
   * adapters use it for setup hints (e.g. "table not found, run migrations");
   * never return the failure's own details, which may leak internals.
   */
  describeError?(error: unknown): string | undefined;
}

/** The built-in shared-secret policy — `adapter-prisma`'s historical behaviour. */
export interface SitepingApiKeyHandlerOptions extends SitepingHandlerBaseOptions<null> {
  /**
   * Shared secret expected as `Authorization: Bearer {apiKey}`.
   *
   * - **When set:** every request not listed in `publicEndpoints` must include
   *   it. Requests without a valid token receive a 401 Unauthorized response.
   *   Only a request carrying it may post a comment as the `team`; any other
   *   comment is stamped `client`.
   * - **When not set:** the API is public — anyone can create and read
   *   feedbacks, and update or delete them once `requireAuthForDestructive`
   *   is turned off.
   * - **Recommendation:** always set `apiKey` in production environments.
   */
  apiKey?: string | undefined;
  /**
   * HTTP methods that don't require API key authentication.
   * Defaults to `['POST', 'OPTIONS']` when `apiKey` is set — POST must stay open
   * because the browser widget submits feedback from unauthenticated contexts.
   */
  publicEndpoints?: ReadonlyArray<SitepingHttpMethod>;
  /**
   * Whether destructive endpoints (DELETE, PATCH) require `apiKey`.
   *
   * Defaults to `true`:
   * - `NODE_ENV === "production"` without `apiKey` throws at startup: the
   *   factory refuses to return an unauthenticated destructive surface by
   *   accident.
   * - `NODE_ENV !== "production"` without `apiKey` keeps the handler running
   *   for local dev/tests, but DELETE/PATCH return 401 until you set
   *   `apiKey` or explicitly opt out with `requireAuthForDestructive: false`.
   *
   * `false` lifts both, in production too: without `apiKey`, anyone who
   * reaches the endpoint may then PATCH and DELETE, `deleteAll` included.
   * Set it only behind your own middleware that authenticates every method
   * (session, OAuth, etc.).
   */
  requireAuthForDestructive?: boolean;
  /**
   * Blank `authorEmail` — of feedbacks and of their comments — in GET/PATCH
   * responses to requests that do not carry a valid
   * `Authorization: Bearer <apiKey>` header. Defaults to `true`:
   * reviewer emails are PII and the widget needs GET to be reachable, so an
   * unauthenticated response must not enumerate them (issue #105).
   *
   * Set to `false` ONLY when the handler sits behind your own auth layer
   * that covers GET as well (e.g. `requireAuthForDestructive: false` behind
   * session middleware) — the handler cannot see that layer, and without it
   * every visitor who can reach the endpoint can read reviewer emails.
   * `clientId` is stripped from responses regardless of this option.
   */
  redactUnauthenticatedEmails?: boolean;
  /** Use either the `apiKey` policy or `access`, never both. */
  access?: never;
}

/** A custom access policy (sessions, JWTs, roles) in place of `apiKey`. */
export interface SitepingAccessHandlerOptions<Principal extends SitepingPrincipal>
  extends SitepingHandlerBaseOptions<Principal> {
  /**
   * Who is calling and what they may do — see `SitepingAccessControl`.
   *
   * Such a policy may authenticate with cookies, which browsers attach to
   * forged cross-site requests too, so POST/PATCH/DELETE are guarded against
   * CSRF before anything else runs: a body that is not `application/json`
   * answers 415 (only JSON forces a CORS preflight), and with
   * `allowedOrigins` an `Origin` that is neither listed nor the endpoint's
   * own answers 403. Requests without an `Origin` (server-to-server, curl)
   * pass. Behind a proxy that rewrites `request.url`, list your public origin
   * in `allowedOrigins`. Lists are sent with `Cache-Control: no-store`: they
   * depend on the principal, which the browser cache cannot tell apart.
   */
  access: SitepingAccessControl<Principal>;
  /** `apiKey` policy only. */
  apiKey?: never;
  /** `apiKey` policy only. */
  publicEndpoints?: never;
  /** `apiKey` policy only. */
  requireAuthForDestructive?: never;
  /** `apiKey` policy only — use `access.canReadAuthorEmail`. */
  redactUnauthenticatedEmails?: never;
}

/** Options of `createSitepingHandler`: the `apiKey` policy XOR a custom `access` policy. */
export type SitepingHandlerOptions<Principal extends SitepingPrincipal = SitepingPrincipal> =
  | SitepingApiKeyHandlerOptions
  | SitepingAccessHandlerOptions<Principal>;

/**
 * Object returned by `createSitepingHandler` — one handler per HTTP method.
 */
export interface SitepingHandler {
  OPTIONS: (request: Request) => Response;
  POST: (request: Request) => Promise<Response>;
  GET: (request: Request) => Promise<Response>;
  PATCH: (request: Request) => Promise<Response>;
  DELETE: (request: Request) => Promise<Response>;
  /**
   * Remove the uploads no message holds, now — for a cron job (Vercel Cron,
   * GitHub Actions, a system crontab calling your route). One run at a time
   * per process. Rejects without `media`, or when its storage cannot list or
   * delete files. Skips (`skipped: "not-migrated"`) while the database lacks
   * the `attachments` columns, where every file would look unattached.
   */
  sweepMedia(options?: SweepMediaOptions): Promise<SweepMediaResult>;
}
