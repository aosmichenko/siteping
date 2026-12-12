// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  MAX_RECORDING_SECONDS,
  pickRecordingType,
  type RecordingEnd,
  recordingBudget,
  recordScreen,
} from "../../src/screen-recorder.js";

describe("pickRecordingType", () => {
  const all = () => true;

  it("prefers H.264 in MP4, which plays everywhere", () => {
    expect(pickRecordingType(["video/mp4", "video/webm"], all, all)).toEqual({
      recorderType: "video/mp4;codecs=avc1",
      mimeType: "video/mp4",
    });
  });

  it("skips what the browser records but cannot play back (Chromium without H.264)", () => {
    const canPlay = (type: string) => type !== "video/mp4;codecs=avc1";
    expect(pickRecordingType(["video/mp4", "video/webm"], all, canPlay)?.recorderType).toBe("video/mp4");
  });

  it("falls back to WebM where MP4 is not recorded (Firefox)", () => {
    const canRecord = (type: string) => type.startsWith("video/webm");
    expect(pickRecordingType(["video/mp4", "video/webm"], canRecord, all)).toEqual({
      recorderType: "video/webm;codecs=vp9",
      mimeType: "video/webm",
    });
  });

  it("only picks what the server takes, or nothing", () => {
    expect(pickRecordingType(["video/webm"], all, all)?.mimeType).toBe("video/webm");
    expect(pickRecordingType(["image/png", "video/quicktime"], all, all)).toBeNull();
  });
});

describe("recordingBudget", () => {
  it("records the longest length at a sharp bitrate under the usual limit", () => {
    expect(recordingBudget(100 * 1024 * 1024)).toEqual({ bitsPerSecond: 2_500_000, maxSeconds: MAX_RECORDING_SECONDS });
  });

  it("lowers the bitrate, then the length, to fit a small limit", () => {
    const { bitsPerSecond, maxSeconds } = recordingBudget(4 * 1024 * 1024);
    expect(bitsPerSecond).toBe(250_000);
    expect(maxSeconds).toBe(120);
    expect((bitsPerSecond / 8) * maxSeconds).toBeLessThanOrEqual(4 * 1024 * 1024);
  });
});

/** A `MediaRecorder` driven by the test: `emit` hands over a chunk. */
class FakeRecorder extends EventTarget {
  static last: FakeRecorder | undefined;
  static isTypeSupported = (type: string) => type.startsWith("video/webm");
  state: "inactive" | "recording" = "inactive";
  constructor(
    readonly stream: MediaStream,
    readonly options: MediaRecorderOptions,
  ) {
    super();
    FakeRecorder.last = this;
  }
  start() {
    this.state = "recording";
  }
  stop() {
    this.state = "inactive";
    this.dispatchEvent(new Event("stop"));
  }
  emit(size: number) {
    const event = new Event("dataavailable") as Event & { data: Blob };
    event.data = new Blob([new Uint8Array(size)]);
    this.dispatchEvent(event);
  }
}

function fakeStream() {
  const track = Object.assign(new EventTarget(), { stop: vi.fn() });
  const stream = { getTracks: () => [track], getVideoTracks: () => [track] } as unknown as MediaStream;
  return { stream, track };
}

describe("recordScreen", () => {
  let clock = 0;
  beforeEach(() => {
    vi.useFakeTimers();
    clock = Date.parse("2026-12-12T14:30:00");
    vi.stubGlobal("MediaRecorder", FakeRecorder);
    HTMLMediaElement.prototype.canPlayType = () => "maybe";
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  const start = (maxBytes = 100 * 1024 * 1024) => {
    const { stream, track } = fakeStream();
    const finished: Array<[File | null, RecordingEnd]> = [];
    const ticks: number[] = [];
    const recording = recordScreen(stream, {
      accepted: ["video/mp4", "video/webm"],
      maxBytes,
      onTick: (elapsed) => ticks.push(elapsed),
      onFinish: (file, end) => finished.push([file, end]),
      now: () => clock,
    });
    const recorder = FakeRecorder.last;
    if (!recorder) throw new Error("no recorder");
    return { recording, recorder, track, finished, ticks };
  };

  it("records at the budget's bitrate and hands over a named file of the server's type", () => {
    const { recording, recorder, track, finished } = start();
    expect(recorder.options).toEqual({ mimeType: "video/webm;codecs=vp9", videoBitsPerSecond: 2_500_000 });
    recorder.emit(5000);
    recording.stop();
    expect(track.stop).toHaveBeenCalled();
    const [[file, end] = []] = finished;
    expect(end).toBe("stopped");
    expect(file?.name).toBe("screen-recording-2026-12-12-1430.webm");
    expect(file?.type).toBe("video/webm");
    expect(file?.size).toBe(5000);
  });

  it("stops at the longest length, and ticks the elapsed time meanwhile", () => {
    const { recorder, finished, ticks } = start();
    recorder.emit(100);
    clock += 30_000;
    vi.advanceTimersByTime(250);
    expect(ticks.at(-1)).toBe(30_000);
    expect(finished).toEqual([]);
    clock += MAX_RECORDING_SECONDS * 1000;
    vi.advanceTimersByTime(250);
    expect(finished.map(([, end]) => end)).toEqual(["limit"]);
  });

  it("stops before the recording outgrows the server's limit", () => {
    const { recorder, finished } = start(10_000);
    recorder.emit(8000);
    expect(finished).toEqual([]);
    recorder.emit(1500);
    expect(finished.map(([file, end]) => [file?.size, end])).toEqual([[9500, "limit"]]);
  });

  it("ends when the visitor stops sharing from the browser's own bar", () => {
    const { recorder, track, finished } = start();
    recorder.emit(100);
    track.dispatchEvent(new Event("ended"));
    expect(finished.map(([, end]) => end)).toEqual(["shared-ended"]);
  });

  it("hands over nothing when nothing was recorded, and nothing at all once cancelled", () => {
    const empty = start();
    empty.recording.stop();
    expect(empty.finished).toEqual([[null, "stopped"]]);

    const cancelled = start();
    cancelled.recorder.emit(100);
    cancelled.recording.cancel();
    expect(cancelled.finished).toEqual([]);
    expect(cancelled.track.stop).toHaveBeenCalled();
  });

  it("releases the screen and refuses when no format fits", () => {
    const { stream, track } = fakeStream();
    expect(() =>
      recordScreen(stream, { accepted: ["video/quicktime"], maxBytes: 1000, onFinish: () => undefined }),
    ).toThrow(/No recording format/);
    expect(track.stop).toHaveBeenCalled();
  });
});
