import { describe, expect, it } from "vitest";
import {
  ATTACHMENT_MIME_TYPES,
  attachmentKindOf,
  attachmentTypeOfFile,
  formatByteSize,
  isAttachmentMimeType,
  isSafeAttachmentUrl,
  matchesMediaSignature,
  toAttachmentMimeType,
} from "../src/attachments.js";

const ascii = (text: string) => Array.from(text, (character) => character.charCodeAt(0));
const bytes = (...parts: number[][]) => Uint8Array.from(parts.flat());

describe("isAttachmentMimeType", () => {
  it.each(ATTACHMENT_MIME_TYPES)("accepts %s", (type) => {
    expect(isAttachmentMimeType(type)).toBe(true);
  });

  it.each(["image/svg+xml", "text/html", "video/x-msvideo", "IMAGE/PNG", ""])("refuses %j", (type) => {
    expect(isAttachmentMimeType(type)).toBe(false);
  });
});

describe("toAttachmentMimeType", () => {
  it("drops the parameters and the case of a Content-Type", () => {
    expect(toAttachmentMimeType("Video/MP4; codecs=avc1")).toBe("video/mp4");
  });

  it("answers null for a type an attachment may not have", () => {
    expect(toAttachmentMimeType("image/svg+xml")).toBeNull();
  });

  it("answers null without a Content-Type", () => {
    expect(toAttachmentMimeType(null)).toBeNull();
    expect(toAttachmentMimeType(undefined)).toBeNull();
  });
});

describe("attachmentTypeOfFile", () => {
  it("takes the type the browser reports", () => {
    expect(attachmentTypeOfFile({ type: "image/png", name: "shot.jpg" })).toBe("image/png");
  });

  it.each([
    ["clip.MOV", "video/quicktime"],
    ["photo.jpeg", "image/jpeg"],
    ["screen.m4v", "video/mp4"],
  ])("falls back on the extension of %s when the browser reports no type", (name, type) => {
    expect(attachmentTypeOfFile({ type: "", name })).toBe(type);
  });

  it("falls back on the extension when the browser reports a generic type", () => {
    expect(attachmentTypeOfFile({ type: "application/octet-stream", name: "clip.webm" })).toBe("video/webm");
  });

  it("answers null for a file that is neither", () => {
    expect(attachmentTypeOfFile({ type: "text/plain", name: "notes.txt" })).toBeNull();
    expect(attachmentTypeOfFile({ type: "", name: "README" })).toBeNull();
  });
});

describe("attachmentKindOf", () => {
  it("names videos and images", () => {
    expect(attachmentKindOf("video/quicktime")).toBe("video");
    expect(attachmentKindOf("image/gif")).toBe("image");
  });
});

describe("matchesMediaSignature", () => {
  const signatures: Array<[string, Uint8Array, (typeof ATTACHMENT_MIME_TYPES)[number]]> = [
    ["JPEG", bytes([0xff, 0xd8, 0xff, 0xe0]), "image/jpeg"],
    ["PNG", bytes([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), "image/png"],
    ["GIF87a", bytes(ascii("GIF87a")), "image/gif"],
    ["GIF89a", bytes(ascii("GIF89a")), "image/gif"],
    ["WebP", bytes(ascii("RIFF"), [0, 0, 0, 0], ascii("WEBP")), "image/webp"],
    ["WebM", bytes([0x1a, 0x45, 0xdf, 0xa3]), "video/webm"],
    ["MP4 (ftyp)", bytes([0, 0, 0, 0x18], ascii("ftypisom")), "video/mp4"],
    ["QuickTime (moov first)", bytes([0, 0, 0, 0x08], ascii("moov")), "video/quicktime"],
  ];

  it.each(signatures)("accepts a %s file under its own type", (_name, file, type) => {
    expect(matchesMediaSignature(file, type)).toBe(true);
  });

  it("accepts an MP4 labelled QuickTime and the reverse: browsers mix them up", () => {
    const mp4 = bytes([0, 0, 0, 0x18], ascii("ftypisom"));
    expect(matchesMediaSignature(mp4, "video/quicktime")).toBe(true);
    const mov = bytes([0, 0, 0, 0x14], ascii("ftypqt  "));
    expect(matchesMediaSignature(mov, "video/mp4")).toBe(true);
  });

  it("refuses an HTML page labelled as an image", () => {
    expect(matchesMediaSignature(bytes(ascii("<!doctype html>")), "image/png")).toBe(false);
  });

  it("refuses a RIFF file that is not a WebP (a WAV)", () => {
    expect(matchesMediaSignature(bytes(ascii("RIFF"), [0, 0, 0, 0], ascii("WAVE")), "image/webp")).toBe(false);
  });

  it("refuses a file shorter than its signature", () => {
    expect(matchesMediaSignature(bytes([0x89, 0x50]), "image/png")).toBe(false);
    expect(matchesMediaSignature(new Uint8Array(), "image/jpeg")).toBe(false);
  });
});

describe("isSafeAttachmentUrl", () => {
  it("accepts https", () => {
    expect(isSafeAttachmentUrl("https://media.example.com/a.png")).toBe(true);
  });

  it.each([
    "http://localhost:3000/a.png",
    "http://app.localhost/a.png",
    "http://127.0.0.1/a.png",
    "http://[::1]/a.png",
  ])("accepts plain http on this machine: %s", (url) => {
    expect(isSafeAttachmentUrl(url)).toBe(true);
  });

  it.each([
    "http://media.example.com/a.png",
    "javascript:alert(1)",
    "data:image/png;base64,AAAA",
    "blob:https://example.com/1",
    "not a url",
  ])("refuses %s", (url) => {
    expect(isSafeAttachmentUrl(url)).toBe(false);
  });
});

describe("formatByteSize", () => {
  it.each([
    [512, "512 B"],
    [840 * 1024, "840 KB"],
    [Math.round(12.4 * 1024 * 1024), "12.4 MB"],
    [3 * 1024 * 1024 * 1024, "3 GB"],
  ])("formats %d bytes as %s", (size, text) => {
    expect(formatByteSize(size, "en")).toBe(text);
  });

  it("formats with the locale's decimal separator", () => {
    expect(formatByteSize(Math.round(1.5 * 1024 * 1024), "fr")).toBe("1,5 MB");
  });
});
