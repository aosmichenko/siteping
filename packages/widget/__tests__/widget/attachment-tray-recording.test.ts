// @vitest-environment jsdom

import type { AttachmentCapabilities } from "@siteping/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createAttachmentTray } from "../../src/attachment-tray.js";
import { createT } from "../../src/i18n/index.js";
import { buildThemeColors } from "../../src/styles/theme.js";

const t = createT("en");
const colors = buildThemeColors("#0066ff", "light");

const capabilities = (overrides: Partial<AttachmentCapabilities> = {}): AttachmentCapabilities => ({
  mimeTypes: ["image/png", "video/mp4", "video/webm"],
  maxImageBytes: 10 * 1024 * 1024,
  maxVideoBytes: 100 * 1024 * 1024,
  maxPerMessage: 6,
  recording: true,
  ...overrides,
});

const trayWith = (caps: AttachmentCapabilities) =>
  createAttachmentTray({
    source: { capabilities: caps, upload: vi.fn() },
    t,
    colors,
    clientId: () => "c-1",
  });

describe("attachment tray — Record", () => {
  let getDisplayMedia: ReturnType<typeof vi.fn>;
  beforeEach(() => {
    getDisplayMedia = vi.fn();
    Object.defineProperty(navigator, "mediaDevices", { value: { getDisplayMedia }, configurable: true });
    vi.stubGlobal("MediaRecorder", class {});
  });
  afterEach(() => {
    Reflect.deleteProperty(navigator, "mediaDevices");
    vi.unstubAllGlobals();
  });

  it("offers Record when the server takes recordings and the browser can make them", () => {
    const tray = trayWith(capabilities());
    expect(tray.recordButton?.getAttribute("aria-label")).toBe("Record the screen as a video");
    expect(tray.recordButton?.title).toBe("Record the screen as a video");
    // An icon: no visible word for the name to hold (WCAG 2.5.3).
    expect(tray.recordButton?.textContent).toBe("");
    expect(tray.recordButton?.getAttribute("aria-pressed")).toBe("false");
  });

  it("offers nothing when the server takes no recording, or no video it could record", () => {
    const { recording: _recording, ...noRecording } = capabilities();
    expect(trayWith(noRecording).recordButton).toBeNull();
    expect(trayWith(capabilities({ recording: false })).recordButton).toBeNull();
    expect(trayWith(capabilities({ mimeTypes: ["image/png", "video/quicktime"] })).recordButton).toBeNull();
  });

  it("offers nothing in a browser that cannot share its screen (phones)", () => {
    Reflect.deleteProperty(navigator, "mediaDevices");
    expect(trayWith(capabilities()).recordButton).toBeNull();
    Object.defineProperty(navigator, "mediaDevices", { value: { getDisplayMedia }, configurable: true });
    vi.stubGlobal("MediaRecorder", undefined);
    expect(trayWith(capabilities()).recordButton).toBeNull();
  });

  it("asks for the screen within the click, and keeps Send waiting meanwhile", () => {
    getDisplayMedia.mockReturnValue(new Promise(() => undefined));
    const tray = trayWith(capabilities());
    tray.recordButton?.click();
    // Synchronously: Safari refuses the request once the click's task is over.
    expect(getDisplayMedia).toHaveBeenCalledTimes(1);
    expect(getDisplayMedia.mock.calls[0]?.[0]).toMatchObject({ audio: false, preferCurrentTab: true });
    expect(tray.busy()).toBe(true);
    tray.recordButton?.click();
    expect(getDisplayMedia).toHaveBeenCalledTimes(1);
  });

  it("says nothing when the visitor closes the browser's picker, and why otherwise", async () => {
    getDisplayMedia.mockRejectedValueOnce(new DOMException("Permission denied", "NotAllowedError"));
    const tray = trayWith(capabilities());
    tray.recordButton?.click();
    await vi.waitFor(() => expect(tray.busy()).toBe(false));
    expect(tray.element.querySelector("[role='alert']")?.textContent).toBe("");

    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    getDisplayMedia.mockRejectedValueOnce(new DOMException("Capture failed", "AbortError"));
    tray.recordButton?.click();
    await vi.waitFor(() => expect(tray.busy()).toBe(false));
    expect(tray.element.querySelector("[role='alert']")?.textContent).toBe("The screen could not be recorded.");
    expect(warn).toHaveBeenCalled();
  });

  it("is frozen with the rest of the tray while the message is sent", () => {
    const tray = trayWith(capabilities());
    tray.setDisabled(true);
    tray.recordButton?.click();
    expect(getDisplayMedia).not.toHaveBeenCalled();
    expect(tray.recordButton?.disabled).toBe(true);
  });
});
