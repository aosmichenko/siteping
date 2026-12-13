// @vitest-environment jsdom

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { AttachmentCapabilities, MediaAttachment } from "@siteping/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type AttachmentSource, createAttachmentTray } from "../../src/attachment-tray.js";
import { createT } from "../../src/i18n/index.js";
import { buildThemeColors } from "../../src/styles/theme.js";

const t = createT("en");

/**
 * core's JPEG fixture with a GPS position (see strip-metadata.test.ts), from
 * the working directory: under jsdom `import.meta.url` is a Vite URL, and the
 * suite runs from the repository root or from this package.
 */
const PHOTO_WITH_GPS = [
  join(process.cwd(), "packages/core/__tests__/fixtures/metadata/photo.jpg"),
  join(process.cwd(), "../core/__tests__/fixtures/metadata/photo.jpg"),
].find((path) => existsSync(path)) as string;
const colors = buildThemeColors("#0066ff", "light");

const capabilities = (overrides: Partial<AttachmentCapabilities> = {}): AttachmentCapabilities => ({
  mimeTypes: ["image/png", "image/gif", "image/jpeg", "video/mp4"],
  maxImageBytes: 1024,
  maxVideoBytes: 4096,
  maxPerMessage: 3,
  ...overrides,
});

const gif = (name = "shot.gif", size = 10) => new File([new Uint8Array(size).fill(0x47)], name, { type: "image/gif" });

/** An upload the test settles: `resolve`, `reject`, `progress`. */
interface PendingUpload {
  file: File;
  options: Parameters<AttachmentSource["upload"]>[1];
  resolve(attachment: MediaAttachment): void;
  reject(error: unknown): void;
}

function setup(caps: AttachmentCapabilities = capabilities()) {
  const uploads: PendingUpload[] = [];
  const upload = vi.fn(
    (file: File, options: Parameters<AttachmentSource["upload"]>[1]) =>
      new Promise<MediaAttachment>((resolve, reject) => uploads.push({ file, options, resolve, reject })),
  );
  const tray = createAttachmentTray({ source: { capabilities: caps, upload }, t, colors, clientId: () => "c-1" });
  document.body.appendChild(tray.element);
  const alert = () => tray.element.querySelector("[role='alert']")?.textContent ?? "";
  const status = () => tray.element.querySelector("[role='status']")?.textContent ?? "";
  const tiles = () => [...tray.element.querySelectorAll<HTMLElement>("[role='listitem']")];
  return { tray, upload, uploads, alert, status, tiles };
}

const attached = (name: string): MediaAttachment => ({
  url: `https://media.example.com/${name}`,
  mimeType: "image/gif",
  kind: "image",
  name,
  size: 10,
});

afterEach(() => {
  document.body.innerHTML = "";
});

describe("attachment tray — picking", () => {
  it("offers the server's types to the file picker, opened by Attach", () => {
    const { tray } = setup();
    const input = tray.element.querySelector<HTMLInputElement>("input[type='file']");
    expect(input?.accept).toBe("image/png,image/gif,image/jpeg,video/mp4");
    const click = vi.spyOn(input as HTMLInputElement, "click").mockImplementation(() => undefined);
    tray.button.click();
    expect(click).toHaveBeenCalledTimes(1);
  });

  it("uploads a picked file for the message's clientId", async () => {
    const { tray, upload } = setup();
    tray.addFiles([gif()]);
    await vi.waitFor(() => expect(upload).toHaveBeenCalledTimes(1));
    expect(upload.mock.calls[0]?.[1]).toMatchObject({ mimeType: "image/gif", clientId: "c-1", direct: false });
  });

  it("asks for a direct upload when the server signs them", async () => {
    const { tray, upload } = setup(capabilities({ directUpload: true }));
    tray.addFiles([gif()]);
    await vi.waitFor(() => expect(upload).toHaveBeenCalledTimes(1));
    expect(upload.mock.calls[0]?.[1]).toMatchObject({ direct: true });
  });

  it("refuses a type the server does not take, naming the file", () => {
    const { tray, upload, alert } = setup();
    tray.addFiles([new File(["<svg/>"], "logo.svg", { type: "image/svg+xml" })]);
    expect(alert()).toBe("logo.svg: this file type can't be attached.");
    expect(upload).not.toHaveBeenCalled();
  });

  it("refuses a file over the limit of its kind, naming the limit", () => {
    const { tray, upload, alert } = setup();
    tray.addFiles([gif("big.gif", 2048)]);
    expect(alert()).toBe("big.gif is too large (max 1 KB).");
    expect(upload).not.toHaveBeenCalled();
  });

  it("takes a video up to the video limit, larger than the image one", async () => {
    const { tray, upload } = setup();
    tray.addFiles([new File([new Uint8Array(3000)], "clip.mp4", { type: "video/mp4" })]);
    await vi.waitFor(() => expect(upload).toHaveBeenCalledTimes(1));
  });

  it("stops at the files a message carries, says so, and hides Attach", () => {
    const { tray, alert, tiles } = setup();
    tray.addFiles([gif("1.gif"), gif("2.gif"), gif("3.gif"), gif("4.gif")]);
    expect(tiles()).toHaveLength(3);
    expect(alert()).toBe("Up to 3 files per message.");
    expect(tray.button.style.display).toBe("none");
  });
});

describe("attachment tray — uploading", () => {
  it("is busy while a file uploads, then lists its attachment", async () => {
    const { tray, uploads } = setup();
    tray.addFiles([gif()]);
    expect(tray.busy()).toBe(true);
    await vi.waitFor(() => expect(uploads).toHaveLength(1));
    uploads[0]?.resolve(attached("shot.gif"));
    await vi.waitFor(() => expect(tray.busy()).toBe(false));
    expect(tray.attachments()).toEqual([attached("shot.gif")]);
  });

  it("fills the tile's bar with the upload's progress", async () => {
    const { tray, uploads, tiles } = setup();
    tray.addFiles([gif()]);
    await vi.waitFor(() => expect(uploads).toHaveLength(1));
    uploads[0]?.options.onProgress?.(0.4);
    expect(tiles()[0]?.innerHTML).toContain("width: 40%");
  });

  it("announces a file starting to upload, then attached", async () => {
    const { tray, uploads, status } = setup();
    tray.addFiles([gif()]);
    expect(status()).toBe("shot.gif — Uploading...");
    await vi.waitFor(() => expect(uploads).toHaveLength(1));
    uploads[0]?.resolve(attached("shot.gif"));
    await vi.waitFor(() => expect(status()).toBe("shot.gif attached"));
  });

  it("marks a failed upload and says how to retry", async () => {
    const { tray, uploads, alert, tiles } = setup();
    tray.addFiles([gif()]);
    await vi.waitFor(() => expect(uploads).toHaveLength(1));
    uploads[0]?.reject(new Error("offline"));
    await vi.waitFor(() => expect(alert()).toBe("shot.gif could not be uploaded. Click it to retry."));
    expect(tiles()[0]?.getAttribute("aria-label")).toBe("shot.gif — Upload failed, click to retry");
    expect(tray.attachments()).toEqual([]);
    expect(tray.busy()).toBe(false);
  });

  it("retries a failed upload from a button over its tile, reachable by keyboard", async () => {
    const { tray, uploads, tiles } = setup();
    tray.addFiles([gif()]);
    await vi.waitFor(() => expect(uploads).toHaveLength(1));
    uploads[0]?.reject(new Error("offline"));
    await vi.waitFor(() => expect(tiles()[0]?.getAttribute("aria-label")).toContain("Upload failed"));
    const retry = tiles()[0]?.querySelector<HTMLButtonElement>(
      "button[aria-label='shot.gif — Upload failed, click to retry']",
    );
    expect(retry?.style.display).toBe("flex");
    retry?.click();
    await vi.waitFor(() => expect(uploads).toHaveLength(2));
    uploads[1]?.resolve(attached("shot.gif"));
    await vi.waitFor(() => expect(tray.attachments()).toHaveLength(1));
  });

  it("hides the retry button of an upload still running, and ignores a click on it", async () => {
    const { tray, uploads, tiles } = setup();
    tray.addFiles([gif()]);
    await vi.waitFor(() => expect(uploads).toHaveLength(1));
    const retry = tiles()[0]?.querySelector<HTMLButtonElement>("button[aria-label$='click to retry']");
    expect(retry?.style.display).toBe("none");
    retry?.click();
    await Promise.resolve();
    expect(uploads).toHaveLength(1);
  });

  it("sends a photo without its GPS position", async () => {
    const { tray, uploads } = setup(capabilities({ maxImageBytes: 10_000 }));
    const photo = readFileSync(PHOTO_WITH_GPS);
    tray.addFiles([new File([photo], "photo.jpg", { type: "image/jpeg" })]);
    await vi.waitFor(() => expect(uploads).toHaveLength(1));
    const sent = Buffer.from(await (uploads[0] as PendingUpload).file.arrayBuffer());
    expect(photo.includes(Buffer.from("2026:12:12"))).toBe(true);
    expect(sent.includes(Buffer.from("2026:12:12"))).toBe(false);
    expect(sent.length).toBe(photo.length);
    expect(uploads[0]?.file.name).toBe("photo.jpg");
  });
});

describe("attachment tray — removing", () => {
  it("aborts the upload of a file removed while it runs", async () => {
    const { tray, uploads, tiles } = setup();
    tray.addFiles([gif()]);
    await vi.waitFor(() => expect(uploads).toHaveLength(1));
    tiles()[0]?.querySelector<HTMLButtonElement>("button[aria-label^='Remove']")?.click();
    expect(uploads[0]?.options.signal?.aborted).toBe(true);
    expect(tiles()).toHaveLength(0);
    expect(tray.busy()).toBe(false);
  });

  it("drops a removed file from the message, and announces it", async () => {
    const { tray, uploads, tiles, status } = setup();
    tray.addFiles([gif()]);
    await vi.waitFor(() => expect(uploads).toHaveLength(1));
    uploads[0]?.resolve(attached("shot.gif"));
    await vi.waitFor(() => expect(tray.attachments()).toHaveLength(1));
    tiles()[0]?.querySelector<HTMLButtonElement>("button[aria-label^='Remove']")?.click();
    expect(tray.attachments()).toEqual([]);
    expect(status()).toBe("shot.gif removed");
  });

  it("names a lone file's remove button after the file", () => {
    const { tray, tiles } = setup();
    tray.addFiles([gif("a.gif")]);
    expect(tiles()[0]?.querySelector("button[aria-label^='Remove']")?.getAttribute("aria-label")).toBe("Remove a.gif");
  });

  it("numbers the names of several files, so two of one name differ (pasted screenshots)", () => {
    const { tray, tiles } = setup();
    tray.addFiles([gif("image.gif"), gif("image.gif")]);
    expect(
      tiles().map((tile) => tile.querySelector("button[aria-label^='Remove']")?.getAttribute("aria-label")),
    ).toEqual(["Remove image.gif (1 of 2)", "Remove image.gif (2 of 2)"]);
  });

  it("renumbers the files left after one is removed", () => {
    const { tray, tiles } = setup();
    tray.addFiles([gif("a.gif"), gif("b.gif")]);
    tiles()[0]?.querySelector<HTMLButtonElement>("button[aria-label^='Remove']")?.click();
    expect(tiles()[0]?.querySelector("button[aria-label^='Remove']")?.getAttribute("aria-label")).toBe("Remove b.gif");
  });

  it("clears every file without announcing each one", async () => {
    const { tray, uploads, tiles, status } = setup();
    tray.addFiles([gif("a.gif"), gif("b.gif")]);
    await vi.waitFor(() => expect(uploads).toHaveLength(2));
    tray.clear();
    expect(tiles()).toHaveLength(0);
    expect(uploads.every((upload) => upload.options.signal?.aborted)).toBe(true);
    expect(status()).not.toMatch(/removed/);
  });
});

describe("attachment tray — drop and paste", () => {
  const withFiles = (type: string, files: File[], key: "dataTransfer" | "clipboardData") => {
    const event = new Event(type, { bubbles: true, cancelable: true });
    Object.defineProperty(event, key, {
      value: { files, types: files.length > 0 ? ["Files"] : ["text/plain"], dropEffect: "" },
    });
    return event;
  };

  it("takes files dropped on the text field", () => {
    const { tray, tiles } = setup();
    const field = document.createElement("textarea");
    tray.bindDropTarget(field);
    const drop = withFiles("drop", [gif()], "dataTransfer");
    field.dispatchEvent(drop);
    expect(drop.defaultPrevented).toBe(true);
    expect(tiles()).toHaveLength(1);
  });

  it("accepts a drag carrying files", () => {
    const { tray } = setup();
    const field = document.createElement("textarea");
    tray.bindDropTarget(field);
    const over = withFiles("dragover", [gif()], "dataTransfer");
    field.dispatchEvent(over);
    expect(over.defaultPrevented).toBe(true);
  });

  it("takes a pasted screenshot, and leaves a text paste to the field", () => {
    const { tray, tiles } = setup();
    const field = document.createElement("textarea");
    tray.bindDropTarget(field);
    const text = withFiles("paste", [], "clipboardData");
    field.dispatchEvent(text);
    expect(text.defaultPrevented).toBe(false);
    const image = withFiles("paste", [gif("pasted.gif")], "clipboardData");
    field.dispatchEvent(image);
    expect(image.defaultPrevented).toBe(true);
    expect(tiles()).toHaveLength(1);
  });

  it("stops listening once unbound", () => {
    const { tray, tiles } = setup();
    const field = document.createElement("textarea");
    const unbind = tray.bindDropTarget(field);
    unbind();
    field.dispatchEvent(withFiles("drop", [gif()], "dataTransfer"));
    expect(tiles()).toHaveLength(0);
  });
});

describe("attachment tray — while the message is sent", () => {
  it("takes no file, and hides each remove button", async () => {
    const { tray, tiles, upload } = setup();
    tray.addFiles([gif("a.gif")]);
    await vi.waitFor(() => expect(upload).toHaveBeenCalledTimes(1));
    tray.setDisabled(true);
    tray.addFiles([gif("b.gif")]);
    expect(tiles()).toHaveLength(1);
    expect(tray.button.disabled).toBe(true);
    expect(tiles()[0]?.querySelector<HTMLButtonElement>("button[aria-label^='Remove']")?.style.display).toBe("none");
  });

  it("does not open the picker", () => {
    const { tray } = setup();
    const input = tray.element.querySelector<HTMLInputElement>("input[type='file']") as HTMLInputElement;
    const click = vi.spyOn(input, "click").mockImplementation(() => undefined);
    tray.setDisabled(true);
    tray.button.click();
    expect(click).not.toHaveBeenCalled();
  });
});

describe("attachment tray — labels", () => {
  it("shows Attach as an icon, named by its label and its tooltip", () => {
    const { tray } = setup();
    expect(tray.button.textContent).toBe("");
    expect(tray.button.getAttribute("aria-label")).toBe("Attach images or videos");
    expect(tray.button.title).toBe("Attach images or videos");
  });

  it("re-reads its labels once the locale dictionary loads", () => {
    const frenchT = createT("fr");
    const tray = createAttachmentTray({
      source: { capabilities: capabilities(), upload: vi.fn() },
      t: (key) => frenchT(key),
      colors,
      clientId: () => "c",
    });
    tray.refreshLabels();
    expect(tray.button.getAttribute("aria-label")).toBe(frenchT("attachments.addAria"));
  });

  it("tells its listeners when the files change", () => {
    const { tray } = setup();
    const listener = vi.fn();
    tray.onChange(listener);
    tray.addFiles([gif()]);
    expect(listener).toHaveBeenCalled();
  });
});
