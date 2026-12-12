/**
 * Removes where a photo or a video was taken from its bytes — and, for a
 * video, the rest of what it says about its capture — in place, without
 * moving a byte: an MP4's chunk offsets and a JPEG's segments keep pointing
 * where they did, so the file plays and decodes exactly as before.
 *
 * - **JPEG**: the EXIF GPS block is emptied (the rest of EXIF stays: the
 *   orientation a photo needs to stand upright), XMP is blanked, and so is
 *   Photoshop's IPTC block (city, country).
 * - **PNG**: the same for an `eXIf` chunk; XMP and raw-profile text chunks
 *   become an unknown ancillary chunk every decoder skips.
 * - **WebP**: the same for its `EXIF` chunk; its `XMP ` chunk is blanked.
 * - **MP4 / QuickTime**: the `udta` and `meta` boxes of the movie and of each
 *   track — a phone's position (`©xyz`, 3GPP `loci`,
 *   `com.apple.quicktime.location.ISO6709`), make, model, software — and XMP
 *   `uuid` boxes are zeroed and become `free` boxes, which every player skips.
 * - **GIF** and **WebM** carry no position: left as they are.
 *
 * Used by the server on each upload it receives, and by the widget and the
 * dashboard on a video before it leaves the browser (an image is redrawn
 * there instead, see `reencode-image`).
 */

import type { AttachmentMimeType } from "./attachments.js";
import { reencodeImage } from "./reencode-image.js";

const EXIF_HEADER = "Exif\0\0";
const XMP_NAMESPACE = "http://ns.adobe.com/xap/1.0/\0";
const XMP_EXTENSION_NAMESPACE = "http://ns.adobe.com/xmp/extension/\0";
const PHOTOSHOP_HEADER = "Photoshop 3.0\0";
const SPACE = 0x20;

/** TIFF tag of the GPS IFD pointer. */
const GPS_IFD_TAG = 0x8825;
/** Bytes per value of each TIFF field type (1–12); unknown types count as 1. */
const TIFF_TYPE_SIZES = [0, 1, 1, 2, 4, 8, 1, 1, 2, 4, 8, 4, 8];
const TIFF_ENTRY_BYTES = 12;

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
/** Text chunks carrying metadata: XMP, and ImageMagick's raw EXIF/XMP/IPTC profiles. */
const PNG_METADATA_KEYWORD = /^(XML:com\.adobe\.xmp|Raw profile type (exif|xmp|iptc|APP1))$/i;
/**
 * What a PNG metadata text chunk is renamed to: ancillary (lowercase first
 * letter — a decoder that does not know it skips it), private, unregistered.
 */
const PNG_SKIPPED_CHUNK = "spSk";

/** Boxes of an MP4 or a QuickTime movie walked into, at most this deep. */
const ISO_CONTAINER_BOXES = new Set(["moov", "trak"]);
const ISO_METADATA_BOXES = new Set(["udta", "meta"]);
const ISO_MAX_DEPTH = 3;
/** The `uuid` box XMP is stored under in an ISO media file. */
const XMP_UUID = [0xbe, 0x7a, 0xcf, 0xcb, 0x97, 0xa9, 0x42, 0xe8, 0x9c, 0x71, 0x99, 0x94, 0x91, 0xe3, 0xaf, 0xac];

/**
 * A `moov` larger than this is left as is by {@link stripMetadataFromFile}
 * rather than read into memory: a movie's index is a few megabytes even
 * for an hour of video.
 */
const MAX_MOVIE_BOX_BYTES = 64 * 1024 * 1024;

function startsWithAscii(bytes: Uint8Array, offset: number, text: string): boolean {
  if (offset + text.length > bytes.length) return false;
  for (let index = 0; index < text.length; index++) {
    if (bytes[offset + index] !== text.charCodeAt(index)) return false;
  }
  return true;
}

function asciiAt(bytes: Uint8Array, offset: number, length: number): string {
  let text = "";
  for (let index = offset; index < offset + length && index < bytes.length; index++) {
    text += String.fromCharCode(bytes[index] as number);
  }
  return text;
}

function writeAscii(bytes: Uint8Array, offset: number, text: string): void {
  for (let index = 0; index < text.length; index++) bytes[offset + index] = text.charCodeAt(index);
}

/** Set `bytes[start, end)` to `value`; whether any of them held something else. */
function overwrite(bytes: Uint8Array, value: number, start: number, end: number): boolean {
  let changed = false;
  for (let index = start; index < end && index < bytes.length; index++) {
    if (bytes[index] !== value) {
      bytes[index] = value;
      changed = true;
    }
  }
  return changed;
}

function viewOf(bytes: Uint8Array): DataView {
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

/**
 * Empty the GPS IFD of the TIFF structure (EXIF) in `bytes[start, end)`:
 * every value it points to zeroed, then its entries, count and next-IFD
 * pointer — an IFD with no entries, which every reader accepts.
 *
 * @returns Whether the GPS IFD held anything.
 */
function blankTiffLocation(bytes: Uint8Array, start: number, end: number): boolean {
  const length = end - start;
  if (length < 8) return false;
  const little = bytes[start] === 0x49 && bytes[start + 1] === 0x49;
  const big = bytes[start] === 0x4d && bytes[start + 1] === 0x4d;
  if (!little && !big) return false;
  const view = new DataView(bytes.buffer, bytes.byteOffset + start, length);
  const u16 = (offset: number) => view.getUint16(offset, little);
  const u32 = (offset: number) => view.getUint32(offset, little);
  if (u16(2) !== 42) return false;
  const ifd0 = u32(4);
  if (ifd0 + 2 > length) return false;
  let changed = false;
  for (let index = 0; index < u16(ifd0); index++) {
    const entry = ifd0 + 2 + index * TIFF_ENTRY_BYTES;
    if (entry + TIFF_ENTRY_BYTES > length) break;
    if (u16(entry) !== GPS_IFD_TAG) continue;
    const gps = u32(entry + 8);
    if (gps + 2 > length) continue;
    const count = u16(gps);
    for (let field = 0; field < count; field++) {
      const gpsEntry = gps + 2 + field * TIFF_ENTRY_BYTES;
      if (gpsEntry + TIFF_ENTRY_BYTES > length) break;
      const size = (TIFF_TYPE_SIZES[u16(gpsEntry + 2)] ?? 1) * u32(gpsEntry + 4);
      // Values of more than 4 bytes live elsewhere; smaller ones sit in the entry.
      if (size > 4) {
        const valueOffset = u32(gpsEntry + 8);
        if (valueOffset < length) {
          changed = overwrite(bytes, 0, start + valueOffset, start + Math.min(valueOffset + size, length)) || changed;
        }
      }
    }
    changed =
      overwrite(bytes, 0, start + gps, start + Math.min(gps + 2 + count * TIFF_ENTRY_BYTES + 4, length)) || changed;
  }
  return changed;
}

function stripJpeg(bytes: Uint8Array): boolean {
  if (bytes[0] !== 0xff || bytes[1] !== 0xd8) return false;
  let changed = false;
  let offset = 2;
  while (offset + 4 <= bytes.length && bytes[offset] === 0xff) {
    const marker = bytes[offset + 1] as number;
    if (marker === 0xff) {
      offset += 1; // fill byte
      continue;
    }
    // Metadata comes before the scan: stop at its start (or the end of the image).
    if (marker === 0xda || marker === 0xd9) break;
    if ((marker >= 0xd0 && marker <= 0xd7) || marker === 0x01) {
      offset += 2;
      continue;
    }
    const segmentLength = ((bytes[offset + 2] as number) << 8) | (bytes[offset + 3] as number);
    if (segmentLength < 2) break;
    const start = offset + 4;
    const end = Math.min(offset + 2 + segmentLength, bytes.length);
    if (marker === 0xe1) {
      if (startsWithAscii(bytes, start, EXIF_HEADER)) {
        changed = blankTiffLocation(bytes, start + EXIF_HEADER.length, end) || changed;
      } else if (startsWithAscii(bytes, start, XMP_NAMESPACE)) {
        changed = overwrite(bytes, SPACE, start + XMP_NAMESPACE.length, end) || changed;
      } else if (startsWithAscii(bytes, start, XMP_EXTENSION_NAMESPACE)) {
        changed = overwrite(bytes, SPACE, start + XMP_EXTENSION_NAMESPACE.length, end) || changed;
      }
    } else if (marker === 0xed && startsWithAscii(bytes, start, PHOTOSHOP_HEADER)) {
      changed = overwrite(bytes, 0, start + PHOTOSHOP_HEADER.length, end) || changed;
    }
    offset += 2 + segmentLength;
  }
  return changed;
}

let crcTable: Uint32Array | undefined;

/** CRC-32 of a PNG chunk's type and data. */
function crc32(bytes: Uint8Array, start: number, end: number): number {
  if (!crcTable) {
    crcTable = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      crcTable[n] = c >>> 0;
    }
  }
  let crc = 0xffffffff;
  for (let index = start; index < end; index++) {
    crc = (crcTable[(crc ^ (bytes[index] as number)) & 0xff] as number) ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function stripPng(bytes: Uint8Array): boolean {
  if (!PNG_SIGNATURE.every((byte, index) => bytes[index] === byte)) return false;
  const view = viewOf(bytes);
  let changed = false;
  let offset = PNG_SIGNATURE.length;
  while (offset + 12 <= bytes.length) {
    const dataLength = view.getUint32(offset);
    const type = asciiAt(bytes, offset + 4, 4);
    const dataStart = offset + 8;
    const dataEnd = dataStart + dataLength;
    if (dataEnd + 4 > bytes.length) break;
    let touched = false;
    if (type === "eXIf") {
      touched = blankTiffLocation(bytes, dataStart, dataEnd);
    } else if (type === "tEXt" || type === "zTXt" || type === "iTXt") {
      const keywordEnd = bytes.indexOf(0, dataStart);
      if (keywordEnd > dataStart && keywordEnd < dataEnd) {
        if (PNG_METADATA_KEYWORD.test(asciiAt(bytes, dataStart, keywordEnd - dataStart))) {
          bytes.fill(0, dataStart, dataEnd);
          writeAscii(bytes, offset + 4, PNG_SKIPPED_CHUNK);
          touched = true;
        }
      }
    }
    if (touched) {
      view.setUint32(dataEnd, crc32(bytes, offset + 4, dataEnd));
      changed = true;
    }
    if (type === "IEND") break;
    offset = dataEnd + 4;
  }
  return changed;
}

function stripWebp(bytes: Uint8Array): boolean {
  if (!startsWithAscii(bytes, 0, "RIFF") || !startsWithAscii(bytes, 8, "WEBP")) return false;
  const view = viewOf(bytes);
  let changed = false;
  let offset = 12;
  while (offset + 8 <= bytes.length) {
    const type = asciiAt(bytes, offset, 4);
    const size = view.getUint32(offset + 4, true);
    const dataStart = offset + 8;
    const dataEnd = Math.min(dataStart + size, bytes.length);
    if (type === "EXIF") {
      // Some writers keep JPEG's `Exif\0\0` header in front of the TIFF data.
      const tiff = startsWithAscii(bytes, dataStart, EXIF_HEADER) ? dataStart + EXIF_HEADER.length : dataStart;
      changed = blankTiffLocation(bytes, tiff, dataEnd) || changed;
    } else if (type === "XMP ") {
      changed = overwrite(bytes, SPACE, dataStart, dataEnd) || changed;
    }
    offset = dataStart + size + (size % 2);
  }
  return changed;
}

/** Size and header length of the ISO box at `offset`, or `null` past what `bytes` holds. */
function isoBoxAt(bytes: Uint8Array, offset: number, end: number): { size: number; header: number } | null {
  if (offset + 8 > end) return null;
  const view = viewOf(bytes);
  let size = view.getUint32(offset);
  let header = 8;
  if (size === 1) {
    if (offset + 16 > end) return null;
    size = Number(view.getBigUint64(offset + 8));
    header = 16;
  } else if (size === 0) {
    size = end - offset; // to the end of the file
  }
  return size >= header ? { size, header } : null;
}

function isMetadataBox(bytes: Uint8Array, offset: number, header: number, type: string): boolean {
  return (
    ISO_METADATA_BOXES.has(type) ||
    (type === "uuid" && XMP_UUID.every((byte, index) => bytes[offset + header + index] === byte))
  );
}

/** Turn the metadata boxes in `bytes[start, end)` into `free` boxes, walking into the movie and its tracks. */
function stripIsoBoxes(bytes: Uint8Array, start: number, end: number, depth: number): boolean {
  let changed = false;
  let offset = start;
  for (let box = isoBoxAt(bytes, offset, end); box; box = isoBoxAt(bytes, offset, end)) {
    const type = asciiAt(bytes, offset + 4, 4);
    const boxEnd = Math.min(offset + box.size, end);
    if (isMetadataBox(bytes, offset, box.header, type)) {
      // Zeroed, not only renamed: a reader of the raw bytes would still find them.
      bytes.fill(0, offset + box.header, boxEnd);
      writeAscii(bytes, offset + 4, "free");
      changed = true;
    } else if (ISO_CONTAINER_BOXES.has(type) && depth < ISO_MAX_DEPTH) {
      changed = stripIsoBoxes(bytes, offset + box.header, boxEnd, depth + 1) || changed;
    }
    offset += box.size;
  }
  return changed;
}

/**
 * Remove the capture location (and a video's other capture metadata) from
 * `bytes`, in place — see the module's comment for what each format loses.
 * Bytes that are not of `mimeType`, or truncated, are left as they are past
 * the point they stop making sense.
 *
 * @returns Whether anything was removed.
 */
export function stripMetadata(bytes: Uint8Array, mimeType: AttachmentMimeType): boolean {
  switch (mimeType) {
    case "image/jpeg":
      return stripJpeg(bytes);
    case "image/png":
      return stripPng(bytes);
    case "image/webp":
      return stripWebp(bytes);
    case "video/mp4":
    case "video/quicktime":
      return stripIsoBoxes(bytes, 0, bytes.length, 0);
    default:
      return false;
  }
}

async function readSlice(file: Blob, start: number, end: number): Promise<Uint8Array> {
  return new Uint8Array(await file.slice(start, end).arrayBuffer());
}

/**
 * {@link stripMetadata} over a file in the browser, before it is uploaded.
 * A video is never read whole: its top-level boxes are walked from their
 * headers, and only the movie box (its index, a few megabytes) and stray
 * metadata boxes are read, rewritten and spliced back between slices of the
 * original. An image (at most a few megabytes) is read whole.
 *
 * @returns `file` itself when nothing was removed, else a new `Blob` of the same type and size.
 */
export async function stripMetadataFromFile(file: Blob, mimeType: AttachmentMimeType): Promise<Blob> {
  if (mimeType === "video/mp4" || mimeType === "video/quicktime") {
    const parts: BlobPart[] = [];
    let copiedTo = 0;
    let offset = 0;
    while (offset + 8 <= file.size) {
      const head = await readSlice(file, offset, Math.min(offset + 32, file.size));
      const box = isoBoxAt(head, 0, file.size - offset);
      if (!box) break;
      const type = asciiAt(head, 4, 4);
      const walked = type === "moov" || isMetadataBox(head, 0, box.header, type);
      if (walked && box.size <= MAX_MOVIE_BOX_BYTES) {
        const bytes = await readSlice(file, offset, offset + box.size);
        if (stripIsoBoxes(bytes, 0, bytes.length, 0)) {
          parts.push(file.slice(copiedTo, offset), bytes as Uint8Array<ArrayBuffer>);
          copiedTo = offset + box.size;
        }
      }
      offset += box.size;
    }
    if (parts.length === 0) return file;
    parts.push(file.slice(copiedTo));
    return new Blob(parts, { type: file.type });
  }
  if (mimeType === "image/jpeg" || mimeType === "image/png" || mimeType === "image/webp") {
    const bytes = new Uint8Array(await file.arrayBuffer());
    return stripMetadata(bytes, mimeType) ? new Blob([bytes], { type: file.type }) : file;
  }
  return file;
}

/**
 * A file made ready to leave the browser: a still image redrawn without its
 * metadata (`reencodeImage`), anything else — a video, a GIF, an image the
 * browser cannot decode — stripped of it in place ({@link stripMetadataFromFile}).
 * Shared by the widget and the dashboard.
 *
 * @returns The bytes to upload and their type, which a redrawn image may change (a WebP the browser cannot encode becomes a PNG).
 */
export async function cleanAttachmentFile(
  file: Blob,
  mimeType: AttachmentMimeType,
): Promise<{ blob: Blob; mimeType: AttachmentMimeType }> {
  const redrawn = await reencodeImage(file, mimeType);
  if (redrawn) return redrawn;
  return { blob: await stripMetadataFromFile(file, mimeType), mimeType };
}
