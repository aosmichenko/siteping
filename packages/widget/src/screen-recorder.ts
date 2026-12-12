/**
 * The screen, recorded in the browser as a video attachment — built-in APIs
 * only: `getDisplayMedia` (the browser asks the visitor what to share: this
 * tab, a window, the screen) and `MediaRecorder`. Loaded on the first click
 * on Record: most visitors never record. The tray asks for the screen in
 * the click itself (Safari refuses it once anything was awaited) and hands
 * the stream over.
 *
 * MP4 where the browser records it (Chrome, Edge, Safari), WebM elsewhere
 * (Firefox): Chrome's own WebM has no duration, so it cannot be sought.
 * Bounded by length and by the server's video limit; the bitrate is chosen
 * so the longest recording fits.
 */

import type { AttachmentMimeType } from "@siteping/core/attachments";

/** Longest recording, in seconds. */
export const MAX_RECORDING_SECONDS = 180;
/** Bitrate bounds, in bits per second: readable text at the low end, sharp at the high end. */
const MIN_BITRATE = 250_000;
const MAX_BITRATE = 2_500_000;
/** Share of the video limit a recording may fill — container overhead and the last chunk fit in the rest. */
const SIZE_HEADROOM = 0.9;
/** How often the recorder hands over data, and the clock ticks, in milliseconds. */
const TIMESLICE_MS = 1000;
const TICK_MS = 250;

/**
 * Recorder formats, best first: H.264 in MP4 plays everywhere; MP4 with
 * whatever codec the browser picks; then WebM.
 */
const CANDIDATES: ReadonlyArray<{ recorderType: string; mimeType: AttachmentMimeType }> = [
  { recorderType: "video/mp4;codecs=avc1", mimeType: "video/mp4" },
  { recorderType: "video/mp4", mimeType: "video/mp4" },
  { recorderType: "video/webm;codecs=vp9", mimeType: "video/webm" },
  { recorderType: "video/webm;codecs=vp8", mimeType: "video/webm" },
  { recorderType: "video/webm", mimeType: "video/webm" },
];

/**
 * The format to record in: the first candidate the server takes, the
 * browser records, and the browser can play back (Chromium without H.264
 * decoding records it, then could not show it) — or `null`.
 */
export function pickRecordingType(
  accepted: readonly AttachmentMimeType[],
  canRecord: (type: string) => boolean,
  canPlay: (type: string) => boolean,
): { recorderType: string; mimeType: AttachmentMimeType } | null {
  return (
    CANDIDATES.find(
      ({ recorderType, mimeType }) => accepted.includes(mimeType) && canRecord(recorderType) && canPlay(recorderType),
    ) ?? null
  );
}

/** Bitrate and length of a recording that fits `maxBytes`. */
export function recordingBudget(maxBytes: number): { bitsPerSecond: number; maxSeconds: number } {
  const usable = maxBytes * 8 * SIZE_HEADROOM;
  const bitsPerSecond = Math.round(Math.min(MAX_BITRATE, Math.max(MIN_BITRATE, usable / MAX_RECORDING_SECONDS)));
  return {
    bitsPerSecond,
    maxSeconds: Math.max(1, Math.min(MAX_RECORDING_SECONDS, Math.floor(usable / bitsPerSecond))),
  };
}

/** Why a recording ended. */
export type RecordingEnd = "stopped" | "limit" | "shared-ended";

export interface ScreenRecording {
  /** Stop recording; `onFinish` then receives the file. */
  stop(): void;
  /** Stop and drop what was recorded: `onFinish` is not called. */
  cancel(): void;
}

export interface ScreenRecordingOptions {
  /** Types the server takes. */
  accepted: readonly AttachmentMimeType[];
  /** The server's video limit, in bytes. */
  maxBytes: number;
  /** Elapsed time, a few times a second. */
  onTick?: ((elapsedMs: number) => void) | undefined;
  /**
   * Once, when the recording ends — the visitor stopped it, it reached its
   * limit, or the visitor stopped sharing from the browser's own bar — with
   * the file, or `null` when nothing was recorded.
   */
  onFinish(file: File | null, end: RecordingEnd): void;
  /** Clock, for tests. */
  now?: (() => number) | undefined;
}

/** `screen-recording-2026-12-12-1430.mp4` */
function fileName(mimeType: AttachmentMimeType, at: Date): string {
  const pad = (value: number) => String(value).padStart(2, "0");
  const stamp = `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())}-${pad(at.getHours())}${pad(at.getMinutes())}`;
  return `screen-recording-${stamp}.${mimeType === "video/mp4" ? "mp4" : "webm"}`;
}

/**
 * Record `stream` — the screen the visitor shared. Throws `NotSupportedError`
 * when no format fits (the stream is then released).
 */
export function recordScreen(
  stream: MediaStream,
  { accepted, maxBytes, onTick, onFinish, now = () => Date.now() }: ScreenRecordingOptions,
): ScreenRecording {
  const format = pickRecordingType(
    accepted,
    (type) => MediaRecorder.isTypeSupported(type),
    (type) => document.createElement("video").canPlayType(type) !== "",
  );
  if (!format) {
    for (const track of stream.getTracks()) track.stop();
    throw new DOMException("No recording format the server takes", "NotSupportedError");
  }
  const { bitsPerSecond, maxSeconds } = recordingBudget(maxBytes);

  const recorder = new MediaRecorder(stream, { mimeType: format.recorderType, videoBitsPerSecond: bitsPerSecond });
  const chunks: Blob[] = [];
  let recordedBytes = 0;
  const startedAt = now();
  let end: RecordingEnd = "stopped";
  let cancelled = false;
  let finished = false;

  const release = (): void => {
    clearInterval(clock);
    for (const track of stream.getTracks()) track.stop();
  };
  const finish = (reason: RecordingEnd): void => {
    if (recorder.state === "inactive") return;
    end = reason;
    recorder.stop();
  };

  recorder.addEventListener("dataavailable", (event) => {
    if (event.data.size === 0) return;
    chunks.push(event.data);
    recordedBytes += event.data.size;
    if (recordedBytes >= maxBytes * SIZE_HEADROOM) finish("limit");
  });
  recorder.addEventListener("stop", () => {
    release();
    if (cancelled || finished) return;
    finished = true;
    const at = new Date(startedAt);
    const blob = new Blob(chunks, { type: format.mimeType });
    onFinish(blob.size > 0 ? new File([blob], fileName(format.mimeType, at), { type: format.mimeType }) : null, end);
  });
  // The browser's own "Stop sharing" ends the track.
  stream.getVideoTracks()[0]?.addEventListener("ended", () => finish("shared-ended"));

  const clock = setInterval(() => {
    const elapsed = now() - startedAt;
    onTick?.(elapsed);
    if (elapsed >= maxSeconds * 1000) finish("limit");
  }, TICK_MS);
  recorder.start(TIMESLICE_MS);
  onTick?.(0);

  return {
    stop: () => finish("stopped"),
    cancel() {
      cancelled = true;
      if (recorder.state === "inactive") release();
      else recorder.stop();
    },
  };
}
