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
});
