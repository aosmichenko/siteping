/**
 * The attachment tray of the widget's composers — the feedback form and the
 * reply box of a thread: an Attach button, the picked files as tiles with
 * their upload progress, drag and drop and paste onto the text field.
 *
 * Each file uploads as soon as it is picked (`AttachmentSource.upload`), so
 * Send only waits for what is still in flight. Styled inline (CSSOM): the
 * feedback form lives on the host page, outside the Shadow DOM's stylesheet.
 * Loaded on demand, once the server advertises attachments.
 */

// Subpaths, not the `@siteping/core` barrel: the barrel sits in the first-load
// chunk, and esbuild re-exports through it whatever a lazy chunk imports from
// it — which would ship this lazy-only code to every visitor.
import {
  type AttachmentCapabilities,
  type AttachmentMimeType,
  attachmentKindOf,
  attachmentTypeOfFile,
  formatByteSize,
  type MediaAttachment,
} from "@siteping/core/attachments";
import { el, focusRing, parseSvg, setText } from "./dom-utils.js";
import { type TFunction, tWithParams } from "./i18n/index.js";
import { ICON_CLOSE } from "./icons.js";
import type { ThemeColors } from "./styles/theme.js";

/** Where the composers upload, and what the server takes. */
export interface AttachmentSource {
  capabilities: AttachmentCapabilities;
  upload(
    file: File,
    options: {
      mimeType: AttachmentMimeType;
      /** The `clientId` of the message the file is for: the server admits the file on that message only. */
      clientId: string;
      onProgress?: (fraction: number) => void;
      signal?: AbortSignal;
      /** Straight to the storage (`capabilities.directUpload`). */
      direct?: boolean;
    },
  ): Promise<MediaAttachment>;
}

export interface AttachmentTray {
  /** The tiles, and the tray's message line — place it above the composer's buttons. */
  readonly element: HTMLElement;
  /** The Attach button — place it in the composer's button row. */
  readonly button: HTMLButtonElement;
  /**
   * The Record button — place it right after `button` — or `null` when the
   * server takes no recording (`capabilities.recording`) or this browser
   * cannot record the screen (phones).
   */
  readonly recordButton: HTMLButtonElement | null;
  /** The uploaded attachments, in the order they were picked. */
  attachments(): MediaAttachment[];
  /** Whether an upload, or a screen recording, is still running: Send waits for it. */
  busy(): boolean;
  /** Pick files: each one is checked, then uploads. */
  addFiles(files: Iterable<File>): void;
  /** Take files dropped on, or pasted into, `target` (the text field). Returns the unbinding. */
  bindDropTarget(target: HTMLElement): () => void;
  /** Freeze the tray while the message is being sent. */
  setDisabled(disabled: boolean): void;
  /** Drop every file — after a send, or when the composer closes. */
  clear(): void;
  /** Called whenever the files, or their uploads, change. */
  onChange(listener: () => void): void;
  /** Re-read the labels after the locale dictionary loads. */
  refreshLabels(): void;
}

/** Longest file name sent; the server keeps at most 200 characters. */
const NAME_MAX = 200;

const ICON_PAPERCLIP = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m21.44 11.05-9.19 9.19a6 6 0 0 1-8.49-8.49l8.57-8.57A4 4 0 1 1 18 8.84l-8.59 8.57a2 2 0 0 1-2.83-2.83l8.49-8.48"/></svg>`;
const ICON_PLAY = `<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M8 5v14l11-7z"/></svg>`;
const ICON_STOP = `<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><rect x="6" y="6" width="12" height="12" rx="2"/></svg>`;
const ICON_RECORD = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><circle cx="12" cy="12" r="9"/><circle cx="12" cy="12" r="4" fill="currentColor" stroke="none"/></svg>`;
/** Red of the dot while recording — the universal "on air" colour, whatever the theme. */
const RECORDING_RED = "#e5484d";

/**
 * Whether this browser can record the screen: desktop browsers can, phones'
 * cannot. Checked here so the recorder itself loads on the first click only.
 */
function canRecordScreen(): boolean {
  return (
    typeof navigator !== "undefined" &&
    typeof navigator.mediaDevices?.getDisplayMedia === "function" &&
    typeof MediaRecorder === "function"
  );
}

/**
 * What the Record button asks `getDisplayMedia` for: this tab offered first
 * (the page the feedback is about), no sound. Kept here, not in the
 * recorder, which loads after the click. Members a browser does not know
 * are ignored.
 */
const DISPLAY_MEDIA_REQUEST = {
  video: { frameRate: { ideal: 30, max: 30 } },
  audio: false,
  preferCurrentTab: true,
  selfBrowserSurface: "include",
  surfaceSwitching: "exclude",
} as DisplayMediaStreamOptions;

/** `1:05` */
function formatElapsed(ms: number): string {
  const seconds = Math.floor(ms / 1000);
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}

type ItemState = "uploading" | "done" | "error";

interface TrayItem {
  file: File;
  name: string;
  state: ItemState;
  attachment: MediaAttachment | null;
  previewUrl: string | null;
  controller: AbortController;
  tile: HTMLElement;
  bar: HTMLElement;
  remove: HTMLButtonElement;
  /** Over a failed upload's tile: a button, so a keyboard reaches the retry too. */
  retry: HTMLButtonElement;
}

/** Build a tray over `source`. */
export function createAttachmentTray({
  source,
  t,
  colors,
  locale,
  clientId,
}: {
  source: AttachmentSource;
  t: TFunction;
  colors: ThemeColors;
  locale?: string | undefined;
  /** The `clientId` of the message the picked files are for — read at each upload. */
  clientId: () => string;
}): AttachmentTray {
  const { capabilities } = source;
  const items: TrayItem[] = [];
  const listeners: Array<() => void> = [];
  let disabled = false;

  // Never `display: none`: it holds the live region, which must stay in the
  // accessibility tree to announce the last file's removal.
  const element = el("div", { style: "position:relative;margin-top:0;" });
  const tiles = el("div", { role: "list", style: "display:flex;flex-wrap:wrap;gap:6px;" });
  // Announced when a file is refused or fails: the tiles carry the detail.
  const message = el("div", {
    role: "alert",
    style: `font-size:12px;line-height:1.35;color:${colors.surface.danger};margin-top:6px;min-height:0;`,
  });
  // Announced politely: a file starting to upload, attached, removed.
  const status = el("div", {
    role: "status",
    style:
      "position:absolute;width:1px;height:1px;margin:-1px;padding:0;overflow:hidden;clip:rect(0 0 0 0);white-space:nowrap;border:0;",
  });
  element.append(tiles, message, status);

  const input = document.createElement("input");
  input.type = "file";
  input.multiple = true;
  input.accept = capabilities.mimeTypes.join(",");
  input.tabIndex = -1;
  input.style.cssText = "display:none;";
  input.addEventListener("change", () => {
    if (input.files) addFiles(Array.from(input.files));
    input.value = "";
  });

  // Icon-only, named by its `aria-label` and its tooltip: beside the shortcut
  // hint and Send, a worded button wraps the composer's footer outside en,
  // ja and ko (348 px in the panel), and pushes Send out of it in ru.
  const button = document.createElement("button");
  button.type = "button";
  button.style.cssText = /* css */ `
    width:34px;height:34px;padding:0;margin-right:auto;border:none;border-radius:9999px;flex-shrink:0;
    display:inline-flex;align-items:center;justify-content:center;cursor:pointer;
    background:transparent;color:${colors.textSecondary};
    transition:background-color 0.15s ease,color 0.15s ease;
  `;
  const clip = parseSvg(ICON_PAPERCLIP);
  clip.style.cssText = "width:16px;height:16px;flex-shrink:0;";
  button.append(clip);
  // A sibling of the tiles: an input inside the button would be interactive
  // content nested in interactive content.
  element.appendChild(input);
  button.addEventListener("click", () => {
    if (!disabled) input.click();
  });
  button.addEventListener("mouseenter", () => {
    if (!disabled) button.style.background = colors.surface.fill;
  });
  button.addEventListener("mouseleave", () => {
    button.style.background = "transparent";
  });
  focusRing(button, colors.accent);

  // Record the screen: the recording joins the files like a picked video.
  const recordable =
    capabilities.recording === true &&
    capabilities.mimeTypes.some((type) => type === "video/mp4" || type === "video/webm") &&
    canRecordScreen();
  let recording: { stop(): void; cancel(): void } | null = null;
  let recordingStarts = false;
  let recordingElapsed = 0;
  let recordButton: HTMLButtonElement | null = null;
  const recordIcon = parseSvg(ICON_RECORD);
  const stopIcon = parseSvg(ICON_STOP);
  // The running time, beside the button while it records: seen, not read out
  // every second (the button's name says "Stop recording").
  const recordTime = document.createElement("span");
  recordTime.setAttribute("aria-hidden", "true");
  if (recordable) {
    recordButton = document.createElement("button");
    recordButton.type = "button";
    recordButton.style.cssText = button.style.cssText;
    // It, not Attach, pushes the rest of the row aside.
    button.style.marginRight = "0";
    recordIcon.style.cssText = "width:16px;height:16px;flex-shrink:0;";
    stopIcon.style.cssText = `width:16px;height:16px;flex-shrink:0;color:${RECORDING_RED};`;
    recordTime.style.cssText = `font-size:13px;font-weight:500;line-height:1;font-variant-numeric:tabular-nums;color:${colors.textSecondary};`;
    recordButton.append(recordIcon);
    const recordHost = recordButton;
    recordButton.addEventListener("click", () => {
      if (disabled || recordingStarts) return;
      if (recording) {
        recording.stop();
        return;
      }
      // In the click itself: Safari (and Chrome) let a page ask for the
      // screen only from a user gesture, which any await before it would end.
      let shared: Promise<MediaStream>;
      try {
        shared = navigator.mediaDevices.getDisplayMedia(DISPLAY_MEDIA_REQUEST);
      } catch (error) {
        shared = Promise.reject(error);
      }
      void startRecording(shared);
    });
    recordButton.addEventListener("mouseenter", () => {
      if (!disabled) recordHost.style.background = colors.surface.fill;
    });
    recordButton.addEventListener("mouseleave", () => {
      recordHost.style.background = "transparent";
    });
    focusRing(recordButton, colors.accent);
  }

  const paintRecordButton = (): void => {
    if (!recordButton) return;
    const on = recording !== null;
    // A red square while it records: a click stops it.
    const icon = on ? stopIcon : recordIcon;
    if (recordButton.firstChild !== icon) recordButton.replaceChildren(icon);
    setText(recordTime, formatElapsed(recordingElapsed));
    if (on && !recordTime.isConnected) {
      recordButton.after(recordTime);
      // The time, not the button, now pushes the rest of the row aside.
      recordTime.style.marginRight = recordButton.style.marginRight;
      recordButton.style.marginRight = "0";
    } else if (!on && recordTime.isConnected) {
      recordButton.style.marginRight = recordTime.style.marginRight;
      recordTime.remove();
    }
    const label = on ? t("attachments.recordStop") : t("attachments.recordAria");
    recordButton.setAttribute("aria-label", label);
    recordButton.title = label;
    recordButton.setAttribute("aria-pressed", String(on));
  };

  const startRecording = async (shared: Promise<MediaStream>): Promise<void> => {
    recordingStarts = true;
    setText(message, "");
    changed();
    try {
      const stream = await shared;
      let recorder: typeof import("./screen-recorder.js");
      try {
        recorder = await import("./screen-recorder.js");
      } catch (error) {
        for (const track of stream.getTracks()) track.stop();
        throw error;
      }
      recordingElapsed = 0;
      recording = recorder.recordScreen(stream, {
        accepted: capabilities.mimeTypes,
        maxBytes: capabilities.maxVideoBytes,
        onTick: (elapsed) => {
          recordingElapsed = elapsed;
          paintRecordButton();
        },
        onFinish: (file, end) => {
          recording = null;
          paintRecordButton();
          if (end === "limit") setText(message, t("attachments.recordLimit"));
          if (file) addFiles([file]);
          else changed();
        },
      });
      announce(t("attachments.recording"));
    } catch (error) {
      // The visitor closing the browser's picker is no failure.
      if (!(error instanceof DOMException && error.name === "NotAllowedError")) {
        console.warn("[siteping] Screen recording failed:", error);
        setText(message, t("attachments.recordFailed"));
      }
    } finally {
      recordingStarts = false;
      paintRecordButton();
      changed();
    }
  };

  const changed = (): void => {
    const shown = items.length > 0 || !!message.textContent;
    element.style.marginTop = shown ? "8px" : "0";
    tiles.style.display = items.length > 0 ? "flex" : "none";
    // A message carries so many files: past it, nothing more to pick.
    const full = items.length >= capabilities.maxPerMessage;
    button.style.display = full ? "none" : "inline-flex";
    if (recordButton) recordButton.style.display = full && !recording ? "none" : "inline-flex";
    // Each name carries its place when there are several: it changes as files come and go.
    for (const item of items) labelItem(item);
    for (const listener of listeners) listener();
  };
  const announce = (text: string): void => setText(status, text);

  const say = (text: string): void => {
    setText(message, text);
    changed();
  };

  const refreshLabels = (): void => {
    button.setAttribute("aria-label", t("attachments.addAria"));
    button.title = t("attachments.addAria");
    tiles.setAttribute("aria-label", t("attachments.label"));
    for (const item of items) labelItem(item);
    paintRecordButton();
  };

  const labelItem = (item: TrayItem): void => {
    // Two files of one name get two names: a pasted screenshot is always `image.png`.
    const name =
      items.length > 1
        ? tWithParams(t, "attachments.numbered", {
            name: item.name,
            index: items.indexOf(item) + 1,
            count: items.length,
          })
        : item.name;
    const status =
      item.state === "uploading" ? t("attachments.uploading") : item.state === "error" ? t("attachments.failed") : "";
    item.tile.title = status ? `${name} — ${status}` : `${name} (${formatByteSize(item.file.size, locale)})`;
    item.tile.setAttribute("aria-label", item.tile.title);
    item.remove.setAttribute("aria-label", tWithParams(t, "attachments.remove", { name }));
    item.retry.setAttribute("aria-label", `${name} — ${t("attachments.failed")}`);
  };

  const paint = (item: TrayItem): void => {
    item.tile.style.outline = item.state === "error" ? `2px solid ${colors.surface.danger}` : "none";
    item.tile.style.opacity = item.state === "uploading" ? "0.75" : "1";
    item.bar.parentElement?.style.setProperty("display", item.state === "uploading" ? "block" : "none");
    item.retry.style.display = item.state === "error" ? "flex" : "none";
    labelItem(item);
  };

  const removeItem = (item: TrayItem, announced = true): void => {
    if (announced) announce(tWithParams(t, "attachments.removed", { name: item.name }));
    item.controller.abort();
    if (item.previewUrl) URL.revokeObjectURL(item.previewUrl);
    item.tile.remove();
    items.splice(items.indexOf(item), 1);
    if (items.every((other) => other.state !== "error")) setText(message, "");
    changed();
  };

  const buildTile = (
    file: File,
    mimeType: AttachmentMimeType,
  ): Omit<TrayItem, "state" | "attachment" | "controller"> => {
    const kind = attachmentKindOf(mimeType);
    const tile = el("div", {
      role: "listitem",
      style: /* css */ `
        position:relative;width:56px;height:56px;border-radius:10px;overflow:hidden;flex-shrink:0;
        background:${colors.surface.fillStrong};color:${colors.textSecondary};
        display:flex;align-items:center;justify-content:center;
      `,
    });
    let previewUrl: string | null = null;
    try {
      // A blob of the checked attachment type, never the file's own: whatever
      // type the file claimed, its preview URL can only be an image or a video.
      previewUrl = URL.createObjectURL(new Blob([file], { type: mimeType }));
    } catch {
      previewUrl = null;
    }
    if (previewUrl) {
      const media =
        kind === "image"
          ? document.createElement("img")
          : Object.assign(document.createElement("video"), { muted: true });
      if (media instanceof HTMLVideoElement) {
        media.preload = "metadata";
        media.playsInline = true;
      } else {
        media.alt = "";
      }
      media.src = previewUrl;
      media.style.cssText = "width:100%;height:100%;object-fit:cover;display:block;";
      // A page whose CSP refuses blob: URLs still gets a plain tile.
      media.addEventListener("error", () => media.remove());
      tile.appendChild(media);
    }
    if (kind === "video") {
      const play = parseSvg(ICON_PLAY);
      play.style.cssText =
        "position:absolute;width:20px;height:20px;padding:4px;border-radius:9999px;color:#fff;background:rgba(0,0,0,0.55);";
      tile.appendChild(play);
    }
    const track = el("div", {
      style:
        "position:absolute;left:4px;right:4px;bottom:4px;height:4px;border-radius:2px;background:rgba(0,0,0,0.35);",
    });
    const bar = el("div", {
      style: `height:100%;width:0%;border-radius:2px;background:${colors.accent};transition:width 0.2s ease;`,
    });
    track.appendChild(bar);
    tile.appendChild(track);
    const remove = document.createElement("button");
    remove.type = "button";
    remove.style.cssText = /* css */ `
      position:absolute;top:2px;right:2px;width:20px;height:20px;padding:3px;border:none;border-radius:9999px;
      background:rgba(0,0,0,0.6);color:#fff;cursor:pointer;display:flex;align-items:center;justify-content:center;
    `;
    const cross = parseSvg(ICON_CLOSE);
    cross.style.cssText = "width:14px;height:14px;";
    remove.appendChild(cross);
    focusRing(remove, colors.accent);
    // Covers the tile once its upload failed; hidden otherwise.
    const retry = document.createElement("button");
    retry.type = "button";
    retry.style.cssText = /* css */ `
      position:absolute;inset:0;display:none;align-items:center;justify-content:center;
      border:none;border-radius:10px;padding:0;cursor:pointer;
      background:rgba(0,0,0,0.35);color:#fff;font-size:20px;font-weight:700;line-height:1;
    `;
    retry.textContent = "\u21bb";
    focusRing(retry, colors.accent);
    tile.appendChild(retry);
    // Above the retry overlay: a failed file can still be removed.
    tile.appendChild(remove);
    const name = file.name.slice(0, NAME_MAX) || "attachment";
    return { file, name, previewUrl, tile, bar, remove, retry };
  };

  const start = (item: TrayItem, mimeType: AttachmentMimeType): void => {
    item.state = "uploading";
    item.controller = new AbortController();
    paint(item);
    changed();
    const { signal } = item.controller;
    announce(`${item.name} — ${t("attachments.uploading")}`);
    // Cleaned first: a photo's EXIF (its GPS position), a phone video's
    // location and the like never leave the browser.
    // Loaded with the first file: most visitors attach nothing.
    import("@siteping/core/strip-metadata")
      .then(({ cleanAttachmentFile }) => cleanAttachmentFile(item.file, mimeType))
      .then((clean) =>
        source.upload(
          clean.blob === item.file ? item.file : new File([clean.blob], item.file.name, { type: clean.mimeType }),
          {
            mimeType: clean.mimeType,
            clientId: clientId(),
            signal,
            direct: source.capabilities.directUpload === true,
            onProgress: (fraction) => {
              item.bar.style.width = `${Math.round(Math.min(1, fraction) * 100)}%`;
            },
          },
        ),
      )
      .then((attachment) => {
        if (signal.aborted) return;
        item.attachment = attachment;
        item.state = "done";
        paint(item);
        announce(tWithParams(t, "attachments.added", { name: item.name }));
        changed();
      })
      .catch(() => {
        if (signal.aborted) return;
        item.state = "error";
        paint(item);
        say(tWithParams(t, "attachments.uploadFailed", { name: item.name }));
      });
  };

  function addFiles(files: Iterable<File>): void {
    if (disabled) return;
    const refusals: string[] = [];
    for (const file of files) {
      if (items.length >= capabilities.maxPerMessage) {
        refusals.push(tWithParams(t, "attachments.tooMany", { count: capabilities.maxPerMessage }));
        break;
      }
      const mimeType = attachmentTypeOfFile(file);
      if (!mimeType || !capabilities.mimeTypes.includes(mimeType)) {
        refusals.push(tWithParams(t, "attachments.unsupported", { name: file.name }));
        continue;
      }
      const limit = attachmentKindOf(mimeType) === "video" ? capabilities.maxVideoBytes : capabilities.maxImageBytes;
      if (file.size > limit) {
        refusals.push(tWithParams(t, "attachments.tooLarge", { name: file.name, size: formatByteSize(limit, locale) }));
        continue;
      }
      const built = buildTile(file, mimeType);
      const item: TrayItem = { ...built, state: "uploading", attachment: null, controller: new AbortController() };
      built.remove.addEventListener("click", () => {
        if (!disabled) removeItem(item);
      });
      // A failed upload retries from the button over its tile.
      built.retry.addEventListener("click", () => {
        if (disabled || item.state !== "error") return;
        start(item, mimeType);
      });
      items.push(item);
      tiles.appendChild(built.tile);
      start(item, mimeType);
    }
    setText(message, refusals.join(" "));
    changed();
  }

  /** Files carried by a drag or a paste, or `null` when it carries none. */
  const filesOf = (transfer: DataTransfer | null): File[] | null => {
    const files = transfer ? Array.from(transfer.files) : [];
    return files.length > 0 ? files : null;
  };

  refreshLabels();

  return {
    element,
    button,
    recordButton,
    attachments: () => items.flatMap((item) => (item.state === "done" && item.attachment ? [item.attachment] : [])),
    busy: () => recording !== null || recordingStarts || items.some((item) => item.state === "uploading"),
    addFiles,
    bindDropTarget(target) {
      const onDragOver = (event: DragEvent): void => {
        if (disabled || !event.dataTransfer?.types.includes("Files")) return;
        event.preventDefault();
        event.dataTransfer.dropEffect = "copy";
      };
      const onDrop = (event: DragEvent): void => {
        const files = filesOf(event.dataTransfer);
        if (disabled || !files) return;
        event.preventDefault();
        addFiles(files);
      };
      // Text pastes stay text; a pasted screenshot becomes an attachment.
      const onPaste = (event: ClipboardEvent): void => {
        const files = filesOf(event.clipboardData);
        if (disabled || !files) return;
        event.preventDefault();
        addFiles(files);
      };
      target.addEventListener("dragover", onDragOver);
      target.addEventListener("drop", onDrop);
      target.addEventListener("paste", onPaste);
      return () => {
        target.removeEventListener("dragover", onDragOver);
        target.removeEventListener("drop", onDrop);
        target.removeEventListener("paste", onPaste);
      };
    },
    setDisabled(next) {
      disabled = next;
      button.disabled = next;
      button.style.opacity = next ? "0.5" : "1";
      button.style.cursor = next ? "not-allowed" : "pointer";
      if (recordButton) {
        recordButton.disabled = next;
        recordButton.style.opacity = next ? "0.5" : "1";
        recordButton.style.cursor = next ? "not-allowed" : "pointer";
      }
      for (const item of items) item.remove.style.display = next ? "none" : "flex";
    },
    clear() {
      // A recording still running is dropped with the draft.
      recording?.cancel();
      recording = null;
      paintRecordButton();
      for (const item of [...items]) removeItem(item, false);
      setText(message, "");
      changed();
    },
    onChange(listener) {
      listeners.push(listener);
    },
    refreshLabels,
  };
}
