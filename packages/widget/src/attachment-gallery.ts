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
function buildUnplayable(attachment: MediaAttachment, t: TFunction): HTMLElement {
  const box = el("div", { class: "sp-attachment-unplayable" });
  const message = el("span");
  setText(message, t("attachments.unplayable"));
  const download = el("a", {
    class: "sp-attachment-download",
    href: attachment.url,
    download: attachment.name,
    target: "_blank",
    rel: "noopener noreferrer",
    "aria-label": tWithParams(t, "attachments.download", { name: attachment.name }),
  });
  setText(download, t("attachments.downloadShort"));
  box.append(message, download);
  return box;
}

/** The attachments as a gallery, or `null` when there is nothing safe to show. */
export function buildAttachmentGallery(
  attachments: readonly MediaAttachment[] | undefined,
  t: TFunction,
): HTMLElement | null {
  // A store can hold any string: only https (or a dev machine's http) loads.
  const shown = (attachments ?? []).filter((attachment) => isSafeAttachmentUrl(attachment.url));
  if (shown.length === 0) return null;

  const gallery = el("div", { class: "sp-attachments", role: "list", "aria-label": t("attachments.label") });
  for (const attachment of shown) {
    const item = el("div", { class: "sp-attachment", role: "listitem", "data-kind": attachment.kind });
    if (attachment.kind === "video") {
      const video = document.createElement("video");
      video.className = "sp-attachment-video";
      video.src = attachment.url;
      video.controls = true;
      video.preload = "metadata";
      video.playsInline = true;
      video.setAttribute("aria-label", attachment.name);
      // Not the viewer's page URL to whoever hosts the file.
      video.setAttribute("referrerpolicy", "no-referrer");
      // A codec the browser lacks (an iPhone's HEVC in Firefox) or a file
      // gone: a black box with dead controls — offer the file instead.
      video.addEventListener("error", () => video.replaceWith(buildUnplayable(attachment, t)), { once: true });
      item.appendChild(video);
    } else {
      // Enlarges in place — the panel keeps its place — and Escape shrinks it
      // back before it would close the detail view.
      const zoom = el("button", {
        type: "button",
        class: "sp-attachment-link",
        "aria-expanded": "false",
        "aria-label": tWithParams(t, "attachments.enlarge", { name: attachment.name }),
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
      "aria-label": tWithParams(t, "attachments.open", { name: attachment.name }),
    });
    setText(caption, attachment.name);
    item.appendChild(caption);
    gallery.appendChild(item);
  }
  return gallery;
}
