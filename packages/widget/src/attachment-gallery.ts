/**
 * A message's attachments in the panel — the feedback's own under its text,
 * each reply's under its body: images as thumbnails that open full size in a
 * new tab, videos as players. Imported by the panel only (lazy chunk); its
 * CSS lives in `DETAIL_CSS`.
 */

import { isSafeAttachmentUrl, type MediaAttachment } from "@siteping/core";
import { el, setText } from "./dom-utils.js";
import { type TFunction, tWithParams } from "./i18n/index.js";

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
      item.appendChild(video);
    } else {
      const link = el("a", {
        class: "sp-attachment-link",
        href: attachment.url,
        target: "_blank",
        rel: "noopener noreferrer",
        "aria-label": tWithParams(t, "attachments.open", { name: attachment.name }),
      });
      const image = document.createElement("img");
      image.className = "sp-attachment-image";
      image.src = attachment.url;
      image.alt = attachment.name;
      image.loading = "lazy";
      image.referrerPolicy = "no-referrer";
      link.appendChild(image);
      item.appendChild(link);
    }
    const caption = el("span", { class: "sp-attachment-name" });
    setText(caption, attachment.name);
    caption.title = attachment.name;
    item.appendChild(caption);
    gallery.appendChild(item);
  }
  return gallery;
}
