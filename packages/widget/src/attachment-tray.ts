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
  /** The uploaded attachments, in the order they were picked. */
  attachments(): MediaAttachment[];
  /** Whether an upload is still running: Send waits for it. */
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

  const button = document.createElement("button");
  button.type = "button";
  button.style.cssText = /* css */ `
    height:34px;padding:0 10px;margin-right:auto;border:none;border-radius:9999px;
    display:inline-flex;align-items:center;gap:6px;cursor:pointer;
    background:transparent;color:${colors.textSecondary};
    font:500 13px/1 inherit;letter-spacing:-0.005em;
    transition:background-color 0.15s ease,color 0.15s ease;
  `;
  const clip = parseSvg(ICON_PAPERCLIP);
  clip.style.cssText = "width:16px;height:16px;flex-shrink:0;";
  const buttonLabel = document.createElement("span");
  button.append(clip, buttonLabel);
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

  const changed = (): void => {
    const shown = items.length > 0 || !!message.textContent;
    element.style.marginTop = shown ? "8px" : "0";
    tiles.style.display = items.length > 0 ? "flex" : "none";
    // A message carries so many files: past it, nothing more to pick.
    button.style.display = items.length >= capabilities.maxPerMessage ? "none" : "inline-flex";
    for (const listener of listeners) listener();
  };
  const announce = (text: string): void => setText(status, text);

  const say = (text: string): void => {
    setText(message, text);
    changed();
  };

  const refreshLabels = (): void => {
    setText(buttonLabel, t("attachments.add"));
    button.setAttribute("aria-label", t("attachments.addAria"));
    button.title = t("attachments.addAria");
    tiles.setAttribute("aria-label", t("attachments.label"));
    for (const item of items) labelItem(item);
  };

  const labelItem = (item: TrayItem): void => {
    const status =
      item.state === "uploading" ? t("attachments.uploading") : item.state === "error" ? t("attachments.failed") : "";
    item.tile.title = status ? `${item.name} — ${status}` : `${item.name} (${formatByteSize(item.file.size, locale)})`;
    item.tile.setAttribute("aria-label", item.tile.title);
    item.remove.setAttribute("aria-label", tWithParams(t, "attachments.remove", { name: item.name }));
  };

  const paint = (item: TrayItem): void => {
    item.tile.style.outline = item.state === "error" ? `2px solid ${colors.surface.danger}` : "none";
    item.tile.style.opacity = item.state === "uploading" ? "0.75" : "1";
    item.bar.parentElement?.style.setProperty("display", item.state === "uploading" ? "block" : "none");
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
      previewUrl = URL.createObjectURL(file);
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
    tile.appendChild(remove);
    const name = file.name.slice(0, NAME_MAX) || "attachment";
    return { file, name, previewUrl, tile, bar, remove };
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
      // A failed upload retries on a click on its tile.
      built.tile.addEventListener("click", (event) => {
        if (disabled || item.state !== "error" || built.remove.contains(event.target as Node)) return;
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
    attachments: () => items.flatMap((item) => (item.state === "done" && item.attachment ? [item.attachment] : [])),
    busy: () => items.some((item) => item.state === "uploading"),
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
      for (const item of items) item.remove.style.display = next ? "none" : "flex";
    },
    clear() {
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
