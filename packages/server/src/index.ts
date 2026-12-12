export type {
  AttachmentCapabilities,
  AttachmentKind,
  AttachmentMimeType,
  CommentCreateInput,
  CommentCreateOutcome,
  CommentPayload,
  CommentRecord,
  CommentResponse,
  DiagnosticsSnapshot,
  FeedbackCreateInput,
  FeedbackListPermissions,
  FeedbackPermissions,
  FeedbackRecord,
  FeedbackResponse,
  FeedbackResponseList,
  FeedbackStatus,
  FeedbackType,
  MediaAttachment,
  MediaStorage,
  ScreenshotRegion,
  SitepingCapabilities,
  SitepingConfigErrorCode,
  SitepingLogger,
  SitepingStore,
} from "@siteping/core";
// The guard, not the class: `createSitepingHandler` throws it for options it
// cannot run with, and adapter-prisma's copy of the class is another one.
// Counts in a table every instance shares — what the database adapters' limiters build on.
export {
  type CountUpload,
  createSharedUploadLimiter,
  isSitepingConfigError,
  type SharedUploadLimitOptions,
  SITEPING_PROTOCOL_VERSION,
  type UploadWindowCount,
} from "@siteping/core";
export { createSitepingHandler } from "./handler.js";
export type { SweepMediaOptions, SweepMediaResult } from "./media-sweep.js";
export type {
  SitepingAccessControl,
  SitepingAccessHandlerOptions,
  SitepingAction,
  SitepingApiKeyHandlerOptions,
  SitepingAuthorizationContext,
  SitepingCreatedComment,
  SitepingDeletionTarget,
  SitepingHandler,
  SitepingHandlerBaseOptions,
  SitepingHandlerOptions,
  SitepingHttpMethod,
  SitepingLifecycleHooks,
  SitepingMediaOptions,
  SitepingMediaSweepOptions,
  SitepingPrincipal,
  SitepingProjectContext,
  SitepingRequestContext,
} from "./options.js";
export type { UploadLimiter, UploadLimitOptions } from "./upload-limit.js";
export { createMemoryUploadLimiter } from "./upload-limit.js";
export type { FeedbackDeleteInput, FeedbackPatchInput, GetQueryInput, ValidationIssue } from "./validation.js";
export type {
  DiscordWebhookPayload,
  GenericWebhookCommentPayload,
  GenericWebhookDeletionPayload,
  GenericWebhookEventMap,
  GenericWebhookPayload,
  SlackWebhookPayload,
  WebhookConfig,
  WebhookDeliveryInfo,
  WebhookEvent,
  WebhookPayloadMap,
  WebhookType,
} from "./webhooks.js";
export { dispatchWebhook, dispatchWebhooks, WEBHOOK_EVENTS } from "./webhooks.js";
