import { describe, expect, it } from "vitest";
import { bufferAhead, collectStats, formatBitrate, type StatsHls, type StatsVideo } from "./stats";

const ranges = (...r: [number, number][]) => ({
  length: r.length,
  start: (i: number) => r[i]![0],
  end: (i: number) => r[i]![1],
});

const video = (over: Partial<StatsVideo> = {}): StatsVideo => ({
  videoWidth: 1280,
  videoHeight: 720,
  currentTime: 10,
  playbackRate: 1,
  buffered: ranges([0, 40]),
  ...over,
});

const hls = (over: Partial<StatsHls> = {}): StatsHls => ({
  levels: [{ height: 480, bitrate: 1_200_000 }, { height: 720, bitrate: 2_800_000 }],
  currentLevel: 1,
  autoLevelEnabled: true,
  bandwidthEstimate: 9_500_000,
  audioTrack: 1,
  audioTracks: [{ name: "Italian" }, { name: "English" }],
  subtitleTrack: -1,
  subtitleTracks: [{ name: "Italian" }],
  ...over,
});

describe("playback stats", () => {
  it("formats bitrates and treats unknown as a dash", () => {
    expect(formatBitrate(2_800_000)).toBe("2.8 Mb/s");
    expect(formatBitrate(640_000)).toBe("640 kb/s");
    expect(formatBitrate(0)).toBe("—");
    expect(formatBitrate(NaN)).toBe("—");
    expect(formatBitrate(undefined)).toBe("—");
  });

  it("measures the buffer from the range that holds the playhead", () => {
    expect(bufferAhead(ranges([0, 40]), 10)).toBe(30);
    expect(bufferAhead(ranges([0, 5], [20, 60]), 25)).toBe(35);
    expect(bufferAhead(ranges([0, 5]), 30)).toBe(0); // playhead outside every range
    expect(bufferAhead(ranges(), 3)).toBe(0);
  });

  it("reports an HLS stream's quality, track and connection", () => {
    const rows = Object.fromEntries(collectStats({ video: video(), hls: hls(), viaProxy: false }));
    expect(rows["Resolution"]).toBe("1280×720");
    expect(rows["Quality"]).toBe("720p (auto)");
    expect(rows["Stream bitrate"]).toBe("2.8 Mb/s");
    expect(rows["Connection"]).toBe("9.5 Mb/s");
    expect(rows["Buffer"]).toBe("30.0 s");
    expect(rows["Audio"]).toBe("English");
    expect(rows["Subtitles"]).toBe("off");
    expect(rows["Delivery"]).toBe("direct");
  });

  it("marks a manual choice, a proxied stream and an active subtitle", () => {
    const rows = Object.fromEntries(
      collectStats({ video: video(), hls: hls({ autoLevelEnabled: false, subtitleTrack: 0 }), viaProxy: true }),
    );
    expect(rows["Quality"]).toBe("720p (manual)");
    expect(rows["Subtitles"]).toBe("Italian");
    expect(rows["Delivery"]).toBe("via server proxy");
  });

  it("copes with a plain file: no levels, no tracks, no frame counters", () => {
    const rows = collectStats({ video: video({ videoWidth: 0, videoHeight: 0 }), hls: null, viaProxy: false });
    const map = Object.fromEntries(rows);
    expect(map["Resolution"]).toBe("—");
    expect(map["Stream"]).toMatch(/single file/);
    expect("Audio" in map).toBe(false);
    expect("Dropped frames" in map).toBe(false);
  });

  it("includes dropped frames when the browser reports them", () => {
    const rows = Object.fromEntries(
      collectStats({
        video: video({ getVideoPlaybackQuality: () => ({ droppedVideoFrames: 3, totalVideoFrames: 900 }) }),
        hls: null,
        viaProxy: false,
      }),
    );
    expect(rows["Dropped frames"]).toBe("3 / 900");
  });
});
