// @vitest-environment jsdom

import type { MediaAttachment } from "@siteping/core";
import { describe, expect, it } from "vitest";
import { buildAttachmentGallery } from "../../src/attachment-gallery.js";
import { createT } from "../../src/i18n/index.js";

const t = createT("en");

const video: MediaAttachment = {
  url: "https://app.example.com/api/siteping/media/siteping-media-clip.mov",
  mimeType: "video/quicktime",
  kind: "video",
  name: "IMG_0042.MOV",
  size: 1_048_576,
};

describe("buildAttachmentGallery", () => {
  it("shows a video as a player", () => {
    const gallery = buildAttachmentGallery([video], t);
    const player = gallery?.querySelector("video");
    expect(player?.getAttribute("src")).toBe(video.url);
    expect(gallery?.querySelector(".sp-attachment-unplayable")).toBeNull();
  });

  it("offers the file instead of a player the browser cannot use", () => {
    const gallery = buildAttachmentGallery([video], t);
    gallery?.querySelector("video")?.dispatchEvent(new Event("error"));

    expect(gallery?.querySelector("video")).toBeNull();
    const fallback = gallery?.querySelector(".sp-attachment-unplayable");
    expect(fallback?.textContent).toContain("This video can't be played here.");
    const download = fallback?.querySelector("a");
    expect(download?.getAttribute("href")).toBe(video.url);
    expect(download?.getAttribute("download")).toBe(video.name);
    expect(download?.getAttribute("aria-label")).toBe("Download IMG_0042.MOV");
    expect(download?.getAttribute("rel")).toBe("noopener noreferrer");
    expect(download?.textContent).toBe("Download");
    // The caption that opens the original stays.
    expect(gallery?.querySelector(".sp-attachment-name")?.getAttribute("href")).toBe(video.url);
  });

  it("does not put a fallback in place of an image that fails", () => {
    const image: MediaAttachment = { ...video, mimeType: "image/png", kind: "image", name: "shot.png" };
    const gallery = buildAttachmentGallery([image], t);
    gallery?.querySelector("img")?.dispatchEvent(new Event("error"));
    expect(gallery?.querySelector(".sp-attachment-unplayable")).toBeNull();
    expect(gallery?.querySelector("img")).not.toBeNull();
  });
});
