// @vitest-environment jsdom

import type { MediaAttachment } from "@siteping/core";
import { cleanup, fireEvent, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { AttachmentGallery } from "../../src/components/attachments.js";
import { renderWithUi } from "../render.js";

const video: MediaAttachment = {
  url: "https://app.example.com/api/siteping/media/siteping-media-clip.mov",
  mimeType: "video/quicktime",
  kind: "video",
  name: "IMG_0042.MOV",
  size: 1_048_576,
};

afterEach(cleanup);

describe("AttachmentGallery", () => {
  it("shows a video as a player", () => {
    const { container } = renderWithUi(<AttachmentGallery attachments={[video]} />);
    expect(container.querySelector("video")?.getAttribute("src")).toBe(video.url);
    expect(container.querySelector(".spd-attachment-unplayable")).toBeNull();
  });

  it("offers the file instead of a player the browser cannot use", () => {
    const { container } = renderWithUi(<AttachmentGallery attachments={[video]} />);
    const player = container.querySelector("video");
    if (!player) throw new Error("no player");
    fireEvent.error(player);

    expect(container.querySelector("video")).toBeNull();
    expect(screen.getByText("This video can't be played here.")).toBeTruthy();
    const download = screen.getByRole("link", { name: "Download IMG_0042.MOV" });
    expect(download.getAttribute("href")).toBe(video.url);
    expect(download.getAttribute("download")).toBe(video.name);
    expect(download.getAttribute("rel")).toBe("noopener noreferrer");
    expect(download.textContent).toBe("Download");
    // The caption that opens the original stays.
    expect(screen.getByRole("link", { name: "Open IMG_0042.MOV" }).getAttribute("href")).toBe(video.url);
  });

  it("numbers the names of several files, so two of one name differ (pasted screenshots)", () => {
    const image: MediaAttachment = { ...video, mimeType: "image/png", kind: "image", name: "image.png" };
    renderWithUi(<AttachmentGallery attachments={[image, { ...image, url: `${image.url}?2` }]} />);
    expect(screen.getByRole("button", { name: "Enlarge image.png (1 of 2)" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Enlarge image.png (2 of 2)" })).toBeTruthy();
  });

  it("leaves out a stored value that is not an attachment, rather than fail the drawer", () => {
    const stored = [null, "x", { url: 42 }, video] as unknown as MediaAttachment[];
    const { container } = renderWithUi(<AttachmentGallery attachments={stored} />);
    expect(container.querySelectorAll(".spd-attachment")).toHaveLength(1);
    cleanup();
    const none = renderWithUi(<AttachmentGallery attachments={"x" as unknown as MediaAttachment[]} />);
    expect(none.container.firstChild).toBeNull();
  });
});
