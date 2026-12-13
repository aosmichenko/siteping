/**
 * A message's attachments in the panel — the feedback's own under its text,
 * each reply's under its body: images as thumbnails that enlarge in place on
 * a click (their name opens the original in a new tab), videos as players.
 * Imported by the panel only (lazy chunk); its CSS lives in `DETAIL_CSS`.
 */

// A subpath, not the barrel: see attachment-tray.ts.
import { isSafeAttachmentUrl, type MediaAttachment } from "@siteping/core/attachments";
import { el, setText } from "./dom-utils.js";
import { type TFunction, tWithParams } from "./i18n/index.js";

/** What stands in for a video this browser cannot play: why, and the file to download. */
function buildUnplayable(attachment: MediaAttachment, label: string, t: TFunction): HTMLElement {
  const box = el("div", { class: "sp-attachment-unplayable" });
  const message = el("span");
  setText(message, t("attachments.unplayable"));
  const download = el("a", {
    class: "sp-attachment-download",
    href: attachment.url,
    download: attachment.name,
    target: "_blank",
    rel: "noopener noreferrer",
    "aria-label": tWithParams(t, "attachments.download", { name: label }),
  });
  setText(download, t("attachments.downloadShort"));
  box.append(message, download);
  return box;
}

/** Whether a stored entry is an attachment the panel can show: an object with a safe URL and a name. */
function isShowable(value: unknown): value is MediaAttachment {
  if (value === null || typeof value !== "object") return false;
  const { url, name } = value as Partial<Record<keyof MediaAttachment, unknown>>;
  return typeof url === "string" && typeof name === "string" && isSafeAttachmentUrl(url);
}

/** The attachments as a gallery, or `null` when there is nothing safe to show. */
export function buildAttachmentGallery(
  attachments: readonly MediaAttachment[] | undefined,
  t: TFunction,
): HTMLElement | null {
  // A store can hold anything: only well-formed entries whose URL is https
  // (or a dev machine's http) load — a malformed one is left out, not thrown on.
  const shown = (Array.isArray(attachments) ? attachments : []).filter(isShowable);
  if (shown.length === 0) return null;

  const gallery = el("div", { class: "sp-attachments", role: "list", "aria-label": t("attachments.label") });
  for (const [index, attachment] of shown.entries()) {
    // Two files of one name get two names: a pasted screenshot is always `image.png`.
    const label =
      shown.length > 1
        ? tWithParams(t, "attachments.numbered", { name: attachment.name, index: index + 1, count: shown.length })
        : attachment.name;
    const item = el("div", { class: "sp-attachment", role: "listitem", "data-kind": attachment.kind });
    if (attachment.kind === "video") {
      const video = document.createElement("video");
      video.className = "sp-attachment-video";
      video.src = attachment.url;
      video.controls = true;
      video.preload = "metadata";
      video.playsInline = true;
      video.setAttribute("aria-label", label);
      // Not the viewer's page URL to whoever hosts the file.
      video.setAttribute("referrerpolicy", "no-referrer");
      // A codec the browser lacks (an iPhone's HEVC in Firefox) or a file
      // gone: a black box with dead controls — offer the file instead.
      video.addEventListener("error", () => video.replaceWith(buildUnplayable(attachment, label, t)), { once: true });
      item.appendChild(video);
    } else {
      // Enlarges in place — the panel keeps its place — and Escape shrinks it
      // back before it would close the detail view.
      const zoom = el("button", {
        type: "button",
        class: "sp-attachment-link",
        "aria-expanded": "false",
        "aria-label": tWithParams(t, "attachments.enlarge", { name: label }),
      });
      const image = document.createElement("img");
      image.className = "sp-attachment-image";
      image.src = attachment.url;
      image.alt = "";
      image.loading = "lazy";
      image.referrerPolicy = "no-referrer";
      zoom.appendChild(image);
      const toggle = (open: boolean): void => {
        zoom.setAttribute("aria-expanded", String(open));
        item.toggleAttribute("data-expanded", open);
      };
      zoom.addEventListener("click", () => toggle(zoom.getAttribute("aria-expanded") !== "true"));
      zoom.addEventListener("keydown", (event) => {
        if (event.key === "Escape" && zoom.getAttribute("aria-expanded") === "true") {
          event.preventDefault();
          event.stopPropagation();
          toggle(false);
        }
      });
      item.appendChild(zoom);
    }
    // The name opens the original in a new tab.
    const caption = el("a", {
      class: "sp-attachment-name",
      href: attachment.url,
      target: "_blank",
      rel: "noopener noreferrer",
      title: attachment.name,
      "aria-label": tWithParams(t, "attachments.open", { name: label }),
    });
    setText(caption, attachment.name);
    item.appendChild(caption);
    gallery.appendChild(item);
  }
  return gallery;
}
