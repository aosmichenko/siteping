import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import type { AttachmentMimeType } from "../src/attachments.js";
import { stripMetadata, stripMetadataFromFile } from "../src/strip-metadata.js";

/**
 * Fixtures made with Pillow (photos: EXIF orientation 6, make, a GPS IFD with
 * a position and a date stamp, the position again in XMP) and ffmpeg (1 s
 * H.264 clips: an MP4 with a 3GPP `loci` position, a QuickTime movie with
 * Apple's `com.apple.quicktime.location.ISO6709` and make, an MP4 with its
 * movie box first). Each was checked to decode after stripping (ffmpeg,
 * Pillow, macOS ImageIO) when the fixtures were made.
 */
const fixture = (name: string) => new Uint8Array(readFileSync(new URL(`./fixtures/metadata/${name}`, import.meta.url)));

const ascii = (text: string) => new TextEncoder().encode(text);

function indexOf(bytes: Uint8Array, needle: Uint8Array): number {
  outer: for (let index = 0; index + needle.length <= bytes.length; index++) {
    for (let offset = 0; offset < needle.length; offset++) {
      if (bytes[index + offset] !== needle[offset]) continue outer;
    }
    return index;
  }
  return -1;
}

/** Orientation and number of GPS fields of the first TIFF structure (EXIF) in `bytes`. */
function readExif(bytes: Uint8Array): { orientation: number | undefined; gpsFields: number | undefined } {
  const little = indexOf(bytes, Uint8Array.of(0x49, 0x49, 0x2a, 0x00));
  const big = indexOf(bytes, Uint8Array.of(0x4d, 0x4d, 0x00, 0x2a));
  const start = little >= 0 ? little : big;
  if (start < 0) throw new Error("no TIFF structure");
  const view = new DataView(bytes.buffer, bytes.byteOffset + start);
  const isLittle = little >= 0;
  const ifd0 = view.getUint32(4, isLittle);
  let orientation: number | undefined;
  let gpsFields: number | undefined;
  for (let index = 0; index < view.getUint16(ifd0, isLittle); index++) {
    const entry = ifd0 + 2 + index * 12;
    const tag = view.getUint16(entry, isLittle);
    if (tag === 0x0112) orientation = view.getUint16(entry + 8, isLittle);
    if (tag === 0x8825) gpsFields = view.getUint16(view.getUint32(entry + 8, isLittle), isLittle);
  }
  return { orientation, gpsFields };
}

/** Top-level boxes of an ISO media file, and the children of its movie box. */
function isoBoxes(bytes: Uint8Array): { top: string[]; movie: string[] } {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const walk = (start: number, end: number) => {
    const boxes: Array<{ type: string; start: number; size: number }> = [];
    for (let offset = start; offset + 8 <= end; ) {
      const size = view.getUint32(offset);
      boxes.push({ type: new TextDecoder().decode(bytes.subarray(offset + 4, offset + 8)), start: offset, size });
      if (size < 8) break;
      offset += size;
    }
    return boxes;
  };
  const top = walk(0, bytes.length);
  const moov = top.find((box) => box.type === "moov");
  return {
    top: top.map((box) => box.type),
    movie: moov ? walk(moov.start + 8, moov.start + moov.size).map((box) => box.type) : [],
  };
}

function pngChunksValid(bytes: Uint8Array): boolean {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const table = Array.from({ length: 256 }, (_, n) => {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    return c >>> 0;
  });
  for (let offset = 8; offset + 12 <= bytes.length; ) {
    const length = view.getUint32(offset);
    let crc = 0xffffffff;
    for (let index = offset + 4; index < offset + 8 + length; index++) {
      crc = (table[(crc ^ (bytes[index] as number)) & 0xff] as number) ^ (crc >>> 8);
    }
    if ((crc ^ 0xffffffff) >>> 0 !== view.getUint32(offset + 8 + length)) return false;
    offset += 12 + length;
  }
  return true;
}

const PHOTOS: Array<[string, AttachmentMimeType]> = [
  ["photo.jpg", "image/jpeg"],
  ["photo.png", "image/png"],
  ["photo.webp", "image/webp"],
];
const CLIPS: Array<[string, AttachmentMimeType]> = [
  ["clip-location.mp4", "video/mp4"],
  ["clip-location.mov", "video/quicktime"],
  ["clip-faststart.mp4", "video/mp4"],
];

describe("stripMetadata — photos", () => {
  it.each(PHOTOS)("%s loses its GPS position and XMP, keeps its orientation and size", (name, mimeType) => {
    const original = fixture(name);
    expect(readExif(original)).toEqual({ orientation: 6, gpsFields: 5 });
    expect(indexOf(original, ascii("2026:12:12"))).toBeGreaterThan(0);
    expect(indexOf(original, ascii("GPSLatitude"))).toBeGreaterThan(0);

    const bytes = original.slice();
    expect(stripMetadata(bytes, mimeType)).toBe(true);

    expect(bytes.length).toBe(original.length);
    expect(readExif(bytes)).toEqual({ orientation: 6, gpsFields: 0 });
    // The GPS date stamp lives outside the IFD's entries: zeroed too.
    expect(indexOf(bytes, ascii("2026:12:12"))).toBe(-1);
    expect(indexOf(bytes, ascii("GPSLatitude"))).toBe(-1);
    // The device stays: it says nothing of where.
    expect(indexOf(bytes, ascii("SitePingPhone"))).toBeGreaterThan(0);
  });

  it("keeps every PNG chunk's CRC valid", () => {
    const bytes = fixture("photo.png");
    stripMetadata(bytes, "image/png");
    expect(pngChunksValid(bytes)).toBe(true);
  });

  it("renames the PNG XMP chunk to one decoders skip", () => {
    const bytes = fixture("photo.png");
    expect(indexOf(bytes, ascii("iTXt"))).toBeGreaterThan(0);
    stripMetadata(bytes, "image/png");
    expect(indexOf(bytes, ascii("iTXt"))).toBe(-1);
    expect(indexOf(bytes, ascii("spSk"))).toBeGreaterThan(0);
  });
});

describe("stripMetadata — videos", () => {
  it.each(CLIPS)("%s loses its position and capture metadata, keeps its boxes and size", (name, mimeType) => {
    const original = fixture(name);
    expect(isoBoxes(original).movie).toContain("udta");
    const bytes = original.slice();
    expect(stripMetadata(bytes, mimeType)).toBe(true);

    expect(bytes.length).toBe(original.length);
    for (const marker of ["48.8584", "loci", "SitePingPhone", "ISO6709"]) {
      expect(indexOf(bytes, ascii(marker))).toBe(-1);
    }
    const before = isoBoxes(original);
    const after = isoBoxes(bytes);
    expect(after.top).toEqual(before.top);
    expect(after.movie).toEqual(before.movie.map((type) => (type === "udta" || type === "meta" ? "free" : type)));
  });

  it("follows a 64-bit box size", () => {
    const udta = Uint8Array.of(0, 0, 0, 16, ...ascii("udta"), ...ascii("SECRET!!"));
    const moov = new Uint8Array(16 + udta.length);
    const view = new DataView(moov.buffer);
    view.setUint32(0, 1);
    moov.set(ascii("moov"), 4);
    view.setBigUint64(8, BigInt(moov.length));
    moov.set(udta, 16);
    expect(stripMetadata(moov, "video/mp4")).toBe(true);
    expect(indexOf(moov, ascii("SECRET"))).toBe(-1);
    expect(indexOf(moov, ascii("free"))).toBe(20);
  });

  it("zeroes an XMP uuid box", () => {
    const xmpUuid = [0xbe, 0x7a, 0xcf, 0xcb, 0x97, 0xa9, 0x42, 0xe8, 0x9c, 0x71, 0x99, 0x94, 0x91, 0xe3, 0xaf, 0xac];
    const box = Uint8Array.of(0, 0, 0, 32, ...ascii("uuid"), ...xmpUuid, ...ascii("GPS=1,2!"));
    expect(stripMetadata(box, "video/mp4")).toBe(true);
    expect(indexOf(box, ascii("GPS"))).toBe(-1);
    expect(indexOf(box, ascii("free"))).toBe(4);
  });
});

describe("stripMetadata — anything else", () => {
  it.each([...PHOTOS, ...CLIPS])("%s: a second pass finds nothing", (name, mimeType) => {
    const bytes = fixture(name);
    stripMetadata(bytes, mimeType);
    const once = bytes.slice();
    expect(stripMetadata(bytes, mimeType)).toBe(false);
    expect(bytes).toEqual(once);
  });

  it("leaves GIF and WebM alone", () => {
    const gif = ascii("GIF89a....");
    expect(stripMetadata(gif, "image/gif")).toBe(false);
    const webm = Uint8Array.of(0x1a, 0x45, 0xdf, 0xa3, 1, 2, 3);
    expect(stripMetadata(webm, "video/webm")).toBe(false);
  });

  it("leaves a file of another format than its label alone", () => {
    const png = fixture("photo.png");
    const copy = png.slice();
    expect(stripMetadata(copy, "image/jpeg")).toBe(false);
    expect(copy).toEqual(png);
  });

  it.each([...PHOTOS, ...CLIPS])("%s: never throws nor resizes on a truncated copy", (name, mimeType) => {
    const original = fixture(name);
    for (let length = 0; length < original.length; length += 7) {
      const truncated = original.slice(0, length);
      expect(() => stripMetadata(truncated, mimeType)).not.toThrow();
      expect(truncated.length).toBe(length);
    }
  });

  it("never throws on noise", () => {
    let seed = 7;
    const next = () => {
      seed = (seed * 1103515245 + 12345) % 2 ** 31;
      return seed & 0xff;
    };
    const types: AttachmentMimeType[] = ["image/jpeg", "image/png", "image/webp", "video/mp4", "video/quicktime"];
    for (let round = 0; round < 300; round++) {
      const bytes = Uint8Array.from({ length: 64 + (round % 200) }, next);
      // Real headers in front, so the walkers go past the signature.
      if (round % 5 === 0) bytes.set([0xff, 0xd8], 0);
      if (round % 5 === 1) bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
      if (round % 5 === 2) bytes.set([...ascii("RIFF"), 0, 0, 0, 0, ...ascii("WEBP")], 0);
      expect(() => stripMetadata(bytes, types[round % types.length] as AttachmentMimeType)).not.toThrow();
    }
  });
});

describe("stripMetadataFromFile", () => {
  it.each([...PHOTOS, ...CLIPS])("%s: the same bytes as stripMetadata, the same type", async (name, mimeType) => {
    const expected = fixture(name);
    stripMetadata(expected, mimeType);
    const file = new Blob([fixture(name)], { type: mimeType });
    const stripped = await stripMetadataFromFile(file, mimeType);
    expect(stripped).not.toBe(file);
    expect(stripped.type).toBe(mimeType);
    expect(new Uint8Array(await stripped.arrayBuffer())).toEqual(expected);
  });

  it("returns the file itself when there is nothing to remove", async () => {
    const clean = fixture("clip-location.mp4");
    stripMetadata(clean, "video/mp4");
    const file = new Blob([clean], { type: "video/mp4" });
    expect(await stripMetadataFromFile(file, "video/mp4")).toBe(file);
    const gif = new Blob([ascii("GIF89a")], { type: "image/gif" });
    expect(await stripMetadataFromFile(gif, "image/gif")).toBe(gif);
  });
});
