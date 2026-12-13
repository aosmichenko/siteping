import type { AttachmentCapabilities, AttachmentMimeType, MediaAttachment } from "@siteping/core";
import {
  attachmentKindOf,
  attachmentTypeOfFile,
  formatByteSize,
  isSafeAttachmentUrl,
} from "@siteping/core/attachments";
import type { ClipboardEvent, DragEvent, ReactElement } from "react";
import { useCallback, useEffect, useRef, useState } from "react";
import { tWithParams } from "../i18n/index.js";
import type { InboxUploadOptions } from "../types.js";
import { useInboxUi } from "./context.js";

/** Whether a stored entry is an attachment the inbox can show: an object with a safe URL and a name. */
function isShowable(value: unknown): value is MediaAttachment {
  if (value === null || typeof value !== "object") return false;
  const { url, name } = value as Partial<Record<keyof MediaAttachment, unknown>>;
  return typeof url === "string" && typeof name === "string" && isSafeAttachmentUrl(url);
}

/**
 * A video player, or — when the browser cannot play the file (a codec it
 * lacks, such as an iPhone's HEVC in Firefox, or a file gone) — why, and the
 * file to download instead of a black box with dead controls.
 */
function AttachmentVideo({ attachment, label }: { attachment: MediaAttachment; label: string }): ReactElement {
  const { t } = useInboxUi();
  const [unplayable, setUnplayable] = useState(false);
  if (unplayable) {
    return (
      <div className="spd-attachment-unplayable">
        <span>{t("attachments.unplayable")}</span>
        <a
          className="spd-attachment-download"
          href={attachment.url}
          download={attachment.name}
          target="_blank"
          rel="noopener noreferrer"
          aria-label={tWithParams(t, "attachments.download", { name: label })}
        >
          {t("attachments.downloadShort")}
        </a>
      </div>
    );
  }
  return (
    // biome-ignore lint/a11y/useMediaCaption: feedback recordings come without captions
    <video
      className="spd-attachment-video"
      src={attachment.url}
      controls
      preload="metadata"
      playsInline
      aria-label={label}
      onError={() => setUnplayable(true)}
    />
  );
}

/**
 * A message's attachments: images as thumbnails that enlarge in place on a
 * click (Esc shrinks one back without closing the drawer; the name opens the
 * original in a new tab), videos as players. URLs a store holds are checked
 * first: only https (or a dev machine's http) loads.
 */
export function AttachmentGallery({
  attachments,
}: {
  attachments?: readonly MediaAttachment[] | undefined;
}): ReactElement | null {
  const { t } = useInboxUi();
  const [zoomed, setZoomed] = useState<string | null>(null);
  // A store can hold anything: only well-formed entries with a safe URL show —
  // a malformed one is left out, not thrown on.
  const shown = (Array.isArray(attachments) ? attachments : []).filter(isShowable);
  if (shown.length === 0) return null;
  // Two files of one name get two names: a pasted screenshot is always `image.png`.
  const labelOf = (name: string, index: number) =>
    shown.length > 1 ? tWithParams(t, "attachments.numbered", { name, index: index + 1, count: shown.length }) : name;
  return (
    <ul className="spd-attachments" aria-label={t("attachments.label")}>
      {shown.map((attachment, index) => (
        <li
          key={attachment.url}
          className="spd-attachment"
          data-kind={attachment.kind}
          data-expanded={zoomed === attachment.url ? "" : undefined}
        >
          {attachment.kind === "video" ? (
            <AttachmentVideo attachment={attachment} label={labelOf(attachment.name, index)} />
          ) : (
            <button
              type="button"
              className="spd-attachment-link"
              aria-expanded={zoomed === attachment.url}
              aria-label={tWithParams(t, "attachments.enlarge", { name: labelOf(attachment.name, index) })}
              onClick={() => setZoomed(zoomed === attachment.url ? null : attachment.url)}
              onKeyDown={(event) => {
                // Esc shrinks the image without bubbling up to close the drawer.
                if (event.key === "Escape" && zoomed === attachment.url) {
                  event.stopPropagation();
                  event.preventDefault();
                  setZoomed(null);
                }
              }}
            >
              <img
                className="spd-attachment-image"
                src={attachment.url}
                alt=""
                loading="lazy"
                referrerPolicy="no-referrer"
              />
            </button>
          )}
          <a
            className="spd-attachment-name"
            href={attachment.url}
            target="_blank"
            rel="noopener noreferrer"
            title={attachment.name}
            aria-label={tWithParams(t, "attachments.open", { name: labelOf(attachment.name, index) })}
          >
            {attachment.name}
          </a>
        </li>
      ))}
    </ul>
  );
}

/** A file picked for a reply, and its upload. */
interface PickedFile {
  key: number;
  file: File;
  mimeType: AttachmentMimeType;
  previewUrl: string | null;
  state: "uploading" | "done" | "error";
  progress: number;
  attachment: MediaAttachment | null;
  controller: AbortController;
}

export interface AttachmentPicker {
  files: readonly PickedFile[];
  /** Refusals and failures, for the composer's alert. */
  message: string;
  /** Progress news — a file uploading, attached, removed — for the composer's status. */
  status: string;
  /** Whether an upload is still running: Send waits for it. */
  busy: boolean;
  add(files: Iterable<File>): void;
  remove(key: number): void;
  retry(key: number): void;
  clear(): void;
  /** The uploaded attachments, in the order they were picked. */
  attachments(): MediaAttachment[];
}

let fileKeys = 0;

/**
 * The picked files of one composer, uploading each as soon as it is picked,
 * for the reply `clientId()` names.
 */
export function useAttachmentPicker(
  capabilities: AttachmentCapabilities | null,
  upload: (file: File, options: InboxUploadOptions) => Promise<MediaAttachment>,
  clientId: () => string,
): AttachmentPicker {
  const { t, locale } = useInboxUi();
  const [files, setFiles] = useState<PickedFile[]>([]);
  const [message, setMessage] = useState("");
  /** Announced politely: a file uploading, attached, removed. */
  const [status, setStatus] = useState("");
  const filesRef = useRef(files);
  filesRef.current = files;

  const patch = useCallback((key: number, change: Partial<PickedFile>) => {
    setFiles((current) => current.map((file) => (file.key === key ? { ...file, ...change } : file)));
  }, []);

  const start = useCallback(
    (picked: PickedFile) => {
      const controller = new AbortController();
      patch(picked.key, { state: "uploading", progress: 0, controller });
      setStatus(`${picked.file.name} — ${t("attachments.uploading")}`);
      // Cleaned first: a photo's EXIF (its GPS position), a phone video's
      // location and the like never leave the browser.
      // Loaded with the first file: most replies attach nothing.
      import("@siteping/core/strip-metadata")
        .then(({ cleanAttachmentFile }) => cleanAttachmentFile(picked.file, picked.mimeType))
        .then((clean) =>
          upload(
            clean.blob === picked.file
              ? picked.file
              : new File([clean.blob], picked.file.name, { type: clean.mimeType }),
            {
              mimeType: clean.mimeType,
              clientId: clientId(),
              signal: controller.signal,
              direct: capabilities?.directUpload === true,
              onProgress: (progress) => patch(picked.key, { progress }),
            },
          ),
        )
        .then((attachment) => {
          if (controller.signal.aborted) return;
          patch(picked.key, { state: "done", progress: 1, attachment });
          setStatus(tWithParams(t, "attachments.added", { name: picked.file.name }));
        })
        .catch(() => {
          if (controller.signal.aborted) return;
          patch(picked.key, { state: "error" });
          setMessage(tWithParams(t, "attachments.uploadFailed", { name: picked.file.name }));
        });
    },
    [patch, t, upload, clientId, capabilities],
  );

  const add = useCallback(
    (incoming: Iterable<File>) => {
      if (!capabilities) return;
      const refusals: string[] = [];
      const accepted: PickedFile[] = [];
      let count = filesRef.current.length;
      for (const file of incoming) {
        if (count >= capabilities.maxPerMessage) {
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
          refusals.push(
            tWithParams(t, "attachments.tooLarge", { name: file.name, size: formatByteSize(limit, locale) }),
          );
          continue;
        }
        let previewUrl: string | null = null;
        try {
          // A blob of the checked attachment type, never the file's own: whatever
          // type the file claimed, its preview URL can only be an image or a video.
          previewUrl = URL.createObjectURL(new Blob([file], { type: mimeType }));
        } catch {
          previewUrl = null;
        }
        count += 1;
        accepted.push({
          key: ++fileKeys,
          file,
          mimeType,
          previewUrl,
          state: "uploading",
          progress: 0,
          attachment: null,
          controller: new AbortController(),
        });
      }
      setMessage(refusals.join(" "));
      if (accepted.length === 0) return;
      setFiles((current) => [...current, ...accepted]);
      for (const picked of accepted) start(picked);
    },
    [capabilities, locale, start, t],
  );

  const drop = useCallback((picked: PickedFile) => {
    picked.controller.abort();
    if (picked.previewUrl) URL.revokeObjectURL(picked.previewUrl);
  }, []);

  const remove = useCallback(
    (key: number) => {
      const picked = filesRef.current.find((file) => file.key === key);
      if (picked) {
        drop(picked);
        setStatus(tWithParams(t, "attachments.removed", { name: picked.file.name }));
      }
      setFiles((current) => current.filter((file) => file.key !== key));
      setMessage("");
    },
    [drop, t],
  );

  const retry = useCallback(
    (key: number) => {
      const picked = filesRef.current.find((file) => file.key === key);
      if (picked?.state === "error") start(picked);
    },
    [start],
  );

  const clear = useCallback(() => {
    for (const picked of filesRef.current) drop(picked);
    setFiles([]);
    setMessage("");
  }, [drop]);

  // Unmounted (another feedback opened): stop the uploads, free the previews.
  useEffect(
    () => () => {
      for (const picked of filesRef.current) drop(picked);
    },
    [drop],
  );

  return {
    files,
    message,
    status,
    busy: files.some((file) => file.state === "uploading"),
    add,
    remove,
    retry,
    clear,
    attachments: () =>
      filesRef.current.flatMap((file) => (file.state === "done" && file.attachment ? [file.attachment] : [])),
  };
}

/** Paste and drop handlers that hand files to `picker` — text pastes stay text. */
export function fileDropHandlers(picker: AttachmentPicker, enabled: boolean) {
  return {
    onPaste(event: ClipboardEvent<HTMLElement>) {
      const files = Array.from(event.clipboardData?.files ?? []);
      if (!enabled || files.length === 0) return;
      event.preventDefault();
      picker.add(files);
    },
    onDragOver(event: DragEvent<HTMLElement>) {
      if (!enabled || !event.dataTransfer.types.includes("Files")) return;
      event.preventDefault();
      event.dataTransfer.dropEffect = "copy";
    },
    onDrop(event: DragEvent<HTMLElement>) {
      const files = Array.from(event.dataTransfer.files);
      if (!enabled || files.length === 0) return;
      event.preventDefault();
      picker.add(files);
    },
  };
}

/** The Attach button: a file picker for the accepted types. */
export function AttachButton({
  picker,
  capabilities,
  disabled,
}: {
  picker: AttachmentPicker;
  capabilities: AttachmentCapabilities;
  disabled: boolean;
}): ReactElement | null {
  const { t } = useInboxUi();
  const inputRef = useRef<HTMLInputElement | null>(null);
  // A message carries so many files: past it, nothing more to pick.
  if (picker.files.length >= capabilities.maxPerMessage) return null;
  return (
    <>
      <button
        type="button"
        className="spd-btn-ghost spd-attach-btn"
        aria-label={t("attachments.addAria")}
        title={t("attachments.addAria")}
        aria-disabled={disabled}
        onClick={() => {
          if (!disabled) inputRef.current?.click();
        }}
      >
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
          <path
            strokeLinecap="round"
            strokeLinejoin="round"
            d="m21.44 11.05-9.19 9.19a6 6 0 0 1-8.49-8.49l8.57-8.57A4 4 0 1 1 18 8.84l-8.59 8.57a2 2 0 0 1-2.83-2.83l8.49-8.48"
          />
        </svg>
        {t("attachments.add")}
      </button>
      <input
        ref={inputRef}
        type="file"
        multiple
        hidden
        tabIndex={-1}
        accept={capabilities.mimeTypes.join(",")}
        onChange={(event) => {
          if (event.target.files) picker.add(Array.from(event.target.files));
          event.target.value = "";
        }}
      />
    </>
  );
}

/** The picked files as tiles: preview, progress, remove — a failed one retries on click. */
export function AttachmentTiles({
  picker,
  disabled,
}: {
  picker: AttachmentPicker;
  disabled: boolean;
}): ReactElement | null {
  const { t, locale } = useInboxUi();
  if (picker.files.length === 0 && !picker.message) return null;
  return (
    <div className="spd-attach-tray">
      {picker.files.length > 0 ? (
        <ul className="spd-attach-tiles" aria-label={t("attachments.label")}>
          {picker.files.map((picked, index) => {
            const name =
              picker.files.length > 1
                ? tWithParams(t, "attachments.numbered", {
                    name: picked.file.name,
                    index: index + 1,
                    count: picker.files.length,
                  })
                : picked.file.name;
            const status =
              picked.state === "uploading"
                ? t("attachments.uploading")
                : picked.state === "error"
                  ? t("attachments.failed")
                  : formatByteSize(picked.file.size, locale);
            return (
              <li key={picked.key} className="spd-attach-tile" data-state={picked.state} title={`${name} — ${status}`}>
                {picked.previewUrl ? (
                  attachmentKindOf(picked.mimeType) === "video" ? (
                    <video src={picked.previewUrl} muted preload="metadata" playsInline tabIndex={-1} />
                  ) : (
                    <img src={picked.previewUrl} alt="" />
                  )
                ) : null}
                {picked.state === "error" ? (
                  <button
                    type="button"
                    className="spd-attach-retry"
                    aria-label={`${name} — ${status}`}
                    onClick={() => !disabled && picker.retry(picked.key)}
                  >
                    !
                  </button>
                ) : null}
                {picked.state === "uploading" ? (
                  <span className="spd-attach-progress" aria-hidden="true">
                    <span style={{ width: `${Math.round(picked.progress * 100)}%` }} />
                  </span>
                ) : null}
                {disabled ? null : (
                  <button
                    type="button"
                    className="spd-attach-remove"
                    aria-label={tWithParams(t, "attachments.remove", { name })}
                    onClick={() => picker.remove(picked.key)}
                  >
                    ×
                  </button>
                )}
              </li>
            );
          })}
        </ul>
      ) : null}
      <p className="spd-thread-error" role="alert">
        {picker.message}
      </p>
    </div>
  );
}
