// Types only: the runtime helpers are imported from `@siteping/core/attachments`
// and `@siteping/core/reencode-image`. A value re-exported here would ride in
// the widget's first-load chunk, whatever imports it (see attachment-tray.ts).
export type {
  AttachmentCapabilities,
  AttachmentKind,
  AttachmentMimeType,
  AttachmentScope,
  DirectUpload,
  MediaAttachment,
  MediaStorage,
} from "./attachments.js";
export { settleWithConcurrencyLimit } from "./concurrency.js";
export { buildDeepLink, isSafeImageUrl, parseHttpUrl } from "./deep-link.js";
export { EMAIL_PATTERN, isValidEmail } from "./email.js";
export type { SitepingClientError, SitepingConfigErrorCode, SitepingErrorCode } from "./errors.js";
export {
  isSitepingConfigError,
  isSitepingError,
  SitepingAuthError,
  SitepingConfigError,
  SitepingError,
  SitepingNetworkError,
  SitepingValidationError,
} from "./errors.js";
export type { FilterResult, Pagination } from "./filters.js";
export {
  applyFeedbackFilters,
  clampPagination,
  DEFAULT_PAGE_LIMIT,
  isUnreachableOffset,
  MAX_PAGE_LIMIT,
  matchesFeedbackQuery,
} from "./filters.js";
export type { I18n, LocaleLoaders, TranslateFunction } from "./i18n.js";
export { canonicalizeLocale, createI18n, interpolate, intlLocale, tWithParams } from "./i18n.js";
export type { SitepingLogger, SitepingWarnLogger } from "./logger.js";
export { warnSafely } from "./logger.js";
export type {
  FieldDef,
  IndexDef,
  ModelDef,
  PrismaNativeType,
  PrismaScalarType,
  RelationDef,
  RelationKind,
  RelationOnDelete,
  SitepingModelFieldName,
  SitepingModelName,
} from "./schema.js";
export { isRelationField, isScalarField, SITEPING_MODELS } from "./schema.js";
export { createSchemaProbe, SCHEMA_PROBE_RECHECK_MS, type SchemaProbe } from "./schema-probe.js";
export type { ScreenshotStorage } from "./screenshot-storage.js";
export { SCREENSHOT_DELETE_CONCURRENCY, screenshotMimeType } from "./screenshot-storage.js";
export type { CollectionStore, CollectionStoreBackend } from "./store-helpers.js";
export {
  attachmentUrlsIn,
  buildAnnotationRecord,
  buildCommentRecord,
  buildFeedbackRecord,
  createCollectionStore,
} from "./store-helpers.js";
export {
  DEFAULT_UNATTACHED_MEDIA_GRACE_MS,
  fileKeyOfUrl,
  type SweepResult,
  sweepUnattached,
} from "./sweep-media.js";
export { REPLACEMENT_CHARACTER, toStorableText, toStorableValue, UNSTORABLE_CODE_UNITS } from "./text.js";
export type { AssertEqual, IfEquals, Prettify, Serialized } from "./type-utils.js";
export { hasOwn, isRecord } from "./type-utils.js";
export type {
  AnchorData,
  AnnotationCreateInput,
  AnnotationPayload,
  AnnotationRecord,
  AnnotationResponse,
  BuiltinLocale,
  ClosedFeedbackStatus,
  CommentAuthorRole,
  CommentCreateInput,
  CommentCreateOutcome,
  CommentDeletePayload,
  CommentPayload,
  CommentPermissions,
  CommentRecord,
  CommentResponse,
  ConsoleDiagnosticEntry,
  ConsoleDiagnosticLevel,
  DiagnosticsCaptureOptions,
  DiagnosticsSnapshot,
  FeedbackCreateInput,
  FeedbackCreateOutcome,
  FeedbackListPermissions,
  FeedbackPage,
  FeedbackPayload,
  FeedbackPermissions,
  FeedbackQuery,
  FeedbackRecord,
  FeedbackResponse,
  FeedbackResponseList,
  FeedbackStatus,
  FeedbackType,
  FeedbackUpdateInput,
  NetworkDiagnosticEntry,
  OpenFeedbackStatus,
  PageScope,
  RectData,
  ScreenshotRegion,
  SitepingBaseConfig,
  SitepingCapabilities,
  SitepingConfig,
  SitepingDeepLinkOptions,
  SitepingHeadersOption,
  SitepingHttpConfig,
  SitepingIdentity,
  SitepingInstance,
  SitepingLocale,
  SitepingPanelAction,
  SitepingPanelActionContext,
  SitepingPanelActionFeedback,
  SitepingPanelButtonAction,
  SitepingPanelLinkAction,
  SitepingPosition,
  SitepingPublicEventListener,
  SitepingPublicEvents,
  SitepingSkipReason,
  SitepingStore,
  SitepingStoreConfig,
  SitepingTheme,
  SitepingUnsubscribe,
} from "./types.js";
export {
  ANCHOR_ELEMENT_ID_MAX,
  ANCHOR_ELEMENT_TAG_MAX,
  BUILTIN_LOCALES,
  CLIENT_ID_MAX_LENGTH,
  CLOSED_FEEDBACK_STATUSES,
  COMMENT_AUTHOR_ROLES,
  COMMENT_BODY_MAX_LENGTH,
  CONSOLE_DIAGNOSTIC_LEVELS,
  FEEDBACK_STATUSES,
  FEEDBACK_TYPES,
  flattenAnnotation,
  IDENTITY_FIELD_MAX_LENGTH,
  isClosedStatus,
  isStoreDuplicate,
  isStoreLimit,
  isStoreNotFound,
  isStorePersistence,
  isStoreValueTooLong,
  MAX_COMMENTS_PER_FEEDBACK,
  OPEN_FEEDBACK_STATUSES,
  PROJECT_NAME_MAX_LENGTH,
  SITEPING_PROTOCOL_VERSION,
  StoreDuplicateError,
  StoreLimitError,
  StoreNotFoundError,
  StorePersistenceError,
  StoreValueTooLongError,
  toFeedbackUpdate,
} from "./types.js";
export {
  type CountUpload,
  createSharedUploadLimiter,
  DEFAULT_UPLOAD_LIMIT_BYTES,
  DEFAULT_UPLOAD_LIMIT_COUNT,
  DEFAULT_UPLOAD_LIMIT_WINDOW_MS,
  type SharedUploadLimiter,
  type SharedUploadLimitOptions,
  type UploadWindowCount,
} from "./upload-window.js";
export {
  errorFromResponse,
  feedbackQueryToSearchParams,
  isCommentGone,
  isThreadFull,
  mergeRequestHeaders,
  networkErrorFromException,
  newClientId,
  withSearchParams,
} from "./wire.js";
