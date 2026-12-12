/** All translatable string keys used by the widget. */
export interface Translations {
  // Panel
  "panel.title": string;
  "panel.ariaLabel": string;
  "panel.feedbackList": string;
  "panel.loading": string;
  "panel.close": string;
  "panel.deleteAll": string;
  "panel.deleteAllConfirmTitle": string;
  "panel.deleteAllConfirmMessage": string;
  "panel.search": string;
  "panel.searchAria": string;
  "panel.filterAll": string;
  "panel.loadError": string;
  "panel.retry": string;
  "panel.empty": string;
  "panel.showMore": string;
  /** A feedback of this page whose pin can't be placed (its element is gone or hidden). */
  "panel.notOnPage": string;
  "panel.showLess": string;
  "panel.resolve": string;
  "panel.reopen": string;
  "panel.delete": string;
  "panel.cancel": string;
  "panel.confirmDelete": string;
  "panel.loadMore": string;

  // Status filter labels
  "panel.statusAll": string;
  "panel.statusOpen": string;
  "panel.statusResolved": string;
  "panel.statusInProgress": string;
  "panel.statusWontFix": string;
  "panel.statusClosed": string;

  // Feedback type labels (UI display only)
  "type.label": string;
  "type.question": string;
  "type.change": string;
  "type.bug": string;
  "type.other": string;

  // Status segmented control label
  "status.label": string;

  // Page scope segmented control — keep panel results focused on the current
  // page or expand to the same template / all pages
  "scope.label": string;
  "scope.thisPage": string;
  "scope.thisType": string;
  "scope.all": string;

  // "Mine" toggle — only the feedback sent from this browser
  "panel.filterMine": string;
  "panel.filterMineHint": string;

  // FAB menu
  "fab.aria": string;
  "fab.messages": string;
  "fab.annotate": string;
  "fab.annotations": string;

  // Annotator
  "annotator.instruction": string;
  "annotator.instantInstruction": string;
  "annotator.touchInstruction": string;
  "annotator.cancel": string;

  // Popup (annotation form)
  "popup.placeholder": string;
  "popup.textareaAria": string;
  "popup.submitHintMac": string;
  "popup.submitHintOther": string;
  "popup.ariaLabel": string;
  "popup.cancel": string;
  "popup.submit": string;

  // Identity modal
  "identity.title": string;
  "identity.nameLabel": string;
  "identity.namePlaceholder": string;
  "identity.emailLabel": string;
  "identity.emailPlaceholder": string;
  "identity.cancel": string;
  "identity.submit": string;

  // Markers
  "marker.approximate": string;
  "marker.aria": string;
  "marker.count": string;

  // FAB badge
  "fab.badge": string;

  // Accessibility — screen reader announcements
  "feedback.sent.confirmation": string;
  "feedback.error.message": string;
  /** A failed send saved on the device for the next page load. */
  "feedback.queued": string;
  "feedback.deleted.confirmation": string;

  // Badge
  "badge.count": string;

  // Bulk actions toolbar
  "bulk.aria": string;
  "bulk.selectAll": string;
  /** A card's selection checkbox; `{label}` is the card's accessible name. */
  "bulk.selectFeedback": string;
  "bulk.selected": string;
  "bulk.resolve": string;
  "bulk.delete": string;
  "bulk.deselect": string;

  // Sort and group controls
  "sort.newest": string;
  "sort.oldest": string;
  "sort.byType": string;
  "sort.openFirst": string;
  "sort.label": string;
  "group.byPage": string;
  "group.feedbacks": string;

  // Stats bar
  "stats.aria": string;
  "stats.open": string;
  "stats.closed": string;
  "stats.bugs": string;
  "stats.progress": string;

  // Detail view
  "detail.back": string;
  "detail.aria": string;
  "detail.title": string;
  "detail.status": string;
  "detail.message": string;
  "detail.screenshot": string;
  "detail.screenshotAlt": string;
  "detail.metadata": string;
  "detail.annotation": string;
  "detail.page": string;
  "detail.author": string;
  "detail.date": string;
  "detail.viewport": string;
  "detail.browser": string;
  "detail.resolvedAt": string;
  /** Closure-date label for won't-fix feedbacks. */
  "detail.closedAt": string;
  "detail.goToAnnotation": string;
  "detail.element": string;
  "detail.selector": string;
  "detail.position": string;
  "detail.resolve": string;
  "detail.reopen": string;
  "detail.delete": string;
  "detail.diagnostics": string;
  "detail.diagnostics.console": string;
  "detail.diagnostics.network": string;
  "detail.diagnostics.expand": string;
  "detail.diagnostics.collapse": string;
  "detail.diagnostics.noEntries": string;

  // Discussion thread (detail view) — the composer reuses "popup.submit" and
  // the "popup.submitHint*" keys
  /** Accessible name of the list of replies. */
  "comments.title": string;
  "comments.placeholder": string;
  "comments.error": string;
  /** A reply refused because the thread holds its most client replies. */
  "comments.full": string;
  /** Badge on a reply from the project team. */
  "comments.team": string;

  // Attachments — images and videos on a feedback or a reply
  /** Accessible name of a message's attachments, and of the composer's tray. */
  "attachments.label": string;
  /** The composers' Attach button. */
  "attachments.add": string;
  /** Accessible name and tooltip of the Attach button. */
  "attachments.addAria": string;
  /** Remove one picked file — `{name}` is its file name. */
  "attachments.remove": string;
  /** A picked file still uploading. */
  "attachments.uploading": string;
  /** A picked file whose upload failed; a click on it retries. */
  "attachments.failed": string;
  /** Announced when a file's upload fails. */
  "attachments.uploadFailed": string;
  /** A picked file of a type the server does not take. */
  "attachments.unsupported": string;
  /** A picked file over the server's limit — `{size}` like `10 MB`. */
  "attachments.tooLarge": string;
  /** Files past the most one message carries. */
  "attachments.tooMany": string;
  /** Accessible name of an image attachment's link (opens it full size). */
  "attachments.open": string;
  /** Announced once a picked file is uploaded. */
  "attachments.added": string;
  /** Announced when a picked file is removed. */
  "attachments.removed": string;
  /** Accessible name of an image attachment: a click enlarges it in place. */
  "attachments.enlarge": string;
  /** In place of a video the browser cannot play (a codec it lacks, a file gone). */
  "attachments.unplayable": string;
  "attachments.download": string;
  "attachments.downloadShort": string;
  /** The Record button: the screen, recorded as a video attachment. */
  "attachments.record": string;
  "attachments.recordAria": string;
  "attachments.recordStop": string;
  /** Visible on the Record button while recording, beside the timer: a word of attachments.recordStop (WCAG 2.5.3, label in name). */
  "attachments.recordStopShort": string;
  "attachments.recording": string;
  "attachments.recordFailed": string;
  "attachments.recordLimit": string;

  // Keyboard shortcuts overlay
  "shortcuts.title": string;
  "shortcuts.navigate": string;
  "shortcuts.resolve": string;
  "shortcuts.delete": string;
  "shortcuts.search": string;
  "shortcuts.select": string;
  "shortcuts.help": string;
  "shortcuts.close": string;
  "shortcuts.hint": string;

  // Export controls
  "export.label": string;
  "export.csv": string;
  "export.json": string;
}

/** Every valid key of `Translations` as a string-literal union. */
export type TranslationKey = keyof Translations;

/** A translate function that returns the string for a given key. */
export type TFunction = (key: TranslationKey) => string;
