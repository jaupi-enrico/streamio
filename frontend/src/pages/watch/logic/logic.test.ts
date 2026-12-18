import { describe, expect, it } from "vitest";
import {
  episodeBadges,
  episodeProgressWidth,
  episodeStateClass,
  episodeTitle,
  initialCompact,
  overlayProgress,
  seasonTabs,
  toEpisodeCard,
  viewRevealing,
  visibleEpisodes,
  type EpisodeCard,
  type ProgressEntry,
} from "./episodes";
import {
  defaultQualityLevel,
  findActiveSkipSegment,
  formatTime,
  isEffectivelyFinished,
  preferredAudioIndex,
  preferredSubtitleIndex,
  qualityRows,
  retryDelayMs,
  steppedRate,
} from "./playback";
import { cueAt, parseThumbsVtt, thumbsUrlFor } from "./thumbs";
import { decodeManifestSource, isProgressiveSource, needsSourceProxy, playableSource, readRefererHeader } from "./stream";

describe("stream", () => {
  it("proxies http on https, and anything carrying headers", () => {
    expect(needsSourceProxy("http://cdn/x.m3u8", {}, "https:")).toBe(true);
    expect(needsSourceProxy("http://cdn/x.m3u8", {}, "http:")).toBe(false);
    expect(needsSourceProxy("https://cdn/x.m3u8", { headers: { Referer: "https://a/" } }, "https:")).toBe(true);
    expect(needsSourceProxy("https://cdn/x.m3u8", { headers: {} }, "https:")).toBe(false);
  });

  it("forwards a Referer in any spelling, and only an http(s) one", () => {
    expect(readRefererHeader({ headers: { REFERER: "https://a/" } })).toBe("https://a/");
    expect(readRefererHeader({ headers: { referer: "javascript:x" } })).toBe("");
    const src = playableSource({ playlistUrl: "https://cdn/x.m3u8", headers: { referer: "https://a/" } }, "https:");
    expect(src).toEqual({
      kind: "url",
      url: "/api/cast-proxy?direct=1&ref=" + encodeURIComponent("https://a/") + "&url=" + encodeURIComponent("https://cdn/x.m3u8"),
    });
  });

  it("recognises inline manifests, plain and data:", () => {
    expect(playableSource({ source: "#EXTM3U\n#x" }, "https:")).toEqual({ kind: "manifest", text: "#EXTM3U\n#x" });
    const b64 = "data:application/vnd.apple.mpegurl;base64," + btoa("#EXTM3U\nseg.ts");
    expect(playableSource({ url: b64 }, "https:")).toEqual({ kind: "manifest", text: "#EXTM3U\nseg.ts" });
    expect(decodeManifestSource("data:text/plain,https%3A%2F%2Fa%2Fb")).toBe("https://a/b");
    expect(playableSource({}, "https:")).toEqual({ kind: "none" });
  });

  it("sends only progressive files past hls.js", () => {
    expect(isProgressiveSource("https://a/film.mp4?sig=1", undefined)).toBe(true);
    expect(isProgressiveSource("https://a/x", "video/mp4")).toBe(true);
    expect(isProgressiveSource("https://a/x.m3u8", "video/mp4")).toBe(false);
    expect(isProgressiveSource("/api/local-media/1/master.m3u8", undefined)).toBe(false);
  });
});

const season = { id: "s1", number: 1 };
const ep = (n: number, extra: Partial<EpisodeCard> = {}): EpisodeCard => ({
  ...toEpisodeCard({ id: `e${n}`, number: n, title: `Title ${n}` }, season),
  ...extra,
});

describe("overlayProgress", () => {
  const eps = [
    { id: "b1", seasonNum: 1, episodeNum: 1 },
    { id: "b2", seasonNum: 1, episodeNum: 2 },
  ];
  const row = (label: string | null, completed = true) => ({
    episode_id: "old-" + label,
    episode_label: label,
    completed,
    progress_seconds: 50,
    duration_seconds: 100,
  });

  it("maps source rows onto backup ids by S{n}E{m}", () => {
    const map = new Map<string, ProgressEntry>();
    expect(overlayProgress(map, [row("S1E2")], eps)).toBe(1);
    expect(map.get("b2")).toMatchObject({ episode_id: "b2", completed: true, progress_seconds: 50 });
  });

  it("skips unlabelled and unmatched rows, and keeps the own entry without timestamps", () => {
    const own: ProgressEntry = { episode_id: "b1", completed: false, progress_seconds: 9, duration_seconds: 10 };
    const map = new Map<string, ProgressEntry>([["b1", own]]);
    expect(overlayProgress(map, [row(null), row("S9E9"), row("s1e1")], eps)).toBe(0);
    expect(map.get("b1")).toBe(own);
  });

  it("falls back to the episode number when seasons are numbered differently", () => {
    const noSeason = [
      { id: "x1", seasonNum: "?", episodeNum: 1 },
      { id: "x2", seasonNum: "?", episodeNum: 2 },
    ];
    const map = new Map<string, ProgressEntry>();
    expect(overlayProgress(map, [row("S1E2")], noSeason)).toBe(1);
    expect(map.get("x2")).toBeDefined();
    // Two seasons both numbered unknown: episode 1 is ambiguous, so nothing is guessed.
    const twoSeasons = [...noSeason, { id: "y1", seasonNum: "?", episodeNum: 1 }];
    const none = new Map<string, ProgressEntry>();
    expect(overlayProgress(none, [row("S1E1")], twoSeasons)).toBe(0);
  });

  it("the more recently watched side wins", () => {
    const own: ProgressEntry = {
      episode_id: "b1", completed: false, progress_seconds: 9, duration_seconds: 10, watched_at: "2026-01-02T00:00:00Z",
    };
    const older = { ...row("S1E1"), watched_at: "2026-01-01T00:00:00Z" };
    const newer = { ...row("S1E1"), watched_at: "2026-01-03T00:00:00Z" };
    const keep = new Map<string, ProgressEntry>([["b1", own]]);
    expect(overlayProgress(keep, [older], eps)).toBe(0);
    expect(keep.get("b1")).toBe(own);
    const swap = new Map<string, ProgressEntry>([["b1", own]]);
    expect(overlayProgress(swap, [newer], eps)).toBe(1);
    expect(swap.get("b1")).toMatchObject({ progress_seconds: 50, completed: true });
  });
});

describe("episodes", () => {
  it("fills the card shape the way the vanilla page did", () => {
    expect(toEpisodeCard({ number: 3 }, season)).toMatchObject({ id: "s1-e3", title: "Episode", seasonNum: 1, episodeNum: 3 });
    expect(toEpisodeCard({}, { id: "x" })).toMatchObject({ seasonNum: "?", episodeNum: "?" });
  });

  it("drops titles that only repeat the number — with the vanilla regex's quirk", () => {
    expect(episodeTitle({ title: "Episode", episodeNum: 1 })).toBe("");
    expect(episodeTitle({ title: "4", episodeNum: 4 })).toBe("");
    expect(episodeTitle({ title: "The Pilot", episodeNum: 1 })).toBe("The Pilot");
    // The doubled escapes demand a literal backslash, so this is kept on both pages.
    expect(episodeTitle({ title: "Episodio 5", episodeNum: 5 })).toBe("Episodio 5");
  });

  it("lists badges in order and drops missing ones", () => {
    expect(episodeBadges({ runtime: 24, quality: null, dubIta: true, subIta: false })).toEqual(["24 min", "ITA"]);
  });

  it("derives watched state and bar width from progress", () => {
    const map = new Map<string, ProgressEntry>([
      ["a", { episode_id: "a", completed: true, progress_seconds: 100, duration_seconds: 100 }],
      ["b", { episode_id: "b", completed: false, progress_seconds: 30, duration_seconds: 120 }],
      ["c", { episode_id: "c", completed: false, progress_seconds: 5, duration_seconds: 120 }],
    ]);
    expect(episodeStateClass(map, "a")).toBe("completed");
    expect(episodeStateClass(map, "b")).toBe("in-progress");
    expect(episodeStateClass(map, "c")).toBe("");
    expect(episodeProgressWidth(map, "a")).toBe("");
    expect(episodeProgressWidth(map, "b")).toBe("25%");
    expect(episodeProgressWidth(map, "zz")).toBe("");
  });

  it("filters by season and query", () => {
    const list = Array.from({ length: 20 }, (_, i) => ep(i + 1));
    const all = { seasonId: "all", query: "", compact: false };
    // "Exactly" is the vanilla comment's word; its second clause matches
    // inside "s1e17" too, and the port keeps that.
    expect(visibleEpisodes(list, { ...all, query: "7" }).map((e) => e.episodeNum)).toEqual([7, 17]);
    expect(visibleEpisodes(list, { ...all, query: "title 1" }).length).toBe(11); // 1, 10-19
    expect(visibleEpisodes(list, { ...all, seasonId: "other" })).toEqual([]);
  });

  it("builds season tabs only for more than one season", () => {
    const s2 = { id: "s2", number: 2 };
    const list = [ep(1), { ...ep(2), seasonId: "s2" }];
    expect(seasonTabs([season], list)).toEqual([]);
    expect(seasonTabs([season, s2, { id: "s3", title: "Empty" }], list)).toEqual([
      { id: "all", label: "All", count: 2 },
      { id: "s1", label: "Season 1", count: 1 },
      { id: "s2", label: "Season 2", count: 1 },
    ]);
  });

  it("reveals a hidden episode by clearing the filter and opening its season", () => {
    const e2 = { ...ep(2), seasonId: "s2" };
    const list = [ep(1), e2];
    const view = { seasonId: "s1", query: "1", compact: true };
    expect(viewRevealing(list, view, e2)).toEqual({ seasonId: "s2", query: "", compact: true });
    const visible = { seasonId: "all", query: "", compact: false };
    expect(viewRevealing(list, visible, e2)).toBe(visible);
  });

  it("opens long runs compact under the auto layout", () => {
    expect(initialCompact("auto", 61)).toBe(true);
    expect(initialCompact("auto", 60)).toBe(false);
    expect(initialCompact("compact", 3)).toBe(true);
    expect(initialCompact("cards", 999)).toBe(false);
  });
});

describe("playback", () => {
  it("formats times with an hour component", () => {
    expect(formatTime(0)).toBe("0:00");
    expect(formatTime(125)).toBe("2:05");
    expect(formatTime(3723)).toBe("1:02:03");
    expect(formatTime(NaN)).toBe("0:00");
  });

  it("treats the last five seconds as finished, never a live stream", () => {
    expect(isEffectivelyFinished(100, 95)).toBe(true);
    expect(isEffectivelyFinished(100, 94)).toBe(false);
    expect(isEffectivelyFinished(Infinity, 1e9)).toBe(false);
  });

  it("backs off retries up to 8s", () => {
    expect([1, 2, 3, 4, 5].map(retryDelayMs)).toEqual([1000, 2000, 4000, 8000, 8000]);
  });

  it("finds the active skip segment, intro first", () => {
    const data = { intro: [{ startMs: 0, endMs: 1000 }], credits: [{ startMs: 5000, endMs: null }] };
    expect(findActiveSkipSegment(data, 500, 9000)).toEqual({ type: "intro", start: 0, end: 1000, runsToEnd: false });
    expect(findActiveSkipSegment(data, 6000, 9000)).toEqual({ type: "credits", start: 5000, end: 9000, runsToEnd: true });
    expect(findActiveSkipSegment(data, 2000, 9000)).toBeNull();
  });

  it("starts subtitles per the preferences", () => {
    expect(preferredSubtitleIndex(["en", "it"], { subtitles: false, preferred_lang: "it" })).toBe(-1);
    expect(preferredSubtitleIndex(["en", "it-IT"], { subtitles: true, preferred_lang: "it" })).toBe(1);
    expect(preferredSubtitleIndex(["en"], { subtitles: true, preferred_lang: "it" }, 0)).toBe(0);
  });

  it("pins the default quality", () => {
    const levels = [{ height: 360 }, { height: 1080 }, { height: 720 }];
    expect(defaultQualityLevel(levels, "auto")).toBeNull();
    expect(defaultQualityLevel(levels, "highest")).toBe(1);
    expect(defaultQualityLevel(levels, "720")).toBe(2);
    expect(defaultQualityLevel(levels, "240")).toBe(0);
    expect(defaultQualityLevel([{ height: 720 }], "360")).toBeNull();
  });

  it("lists qualities highest first, disambiguating equal heights", () => {
    expect(qualityRows([{ height: 720, bitrate: 2e6 }, { height: 720, bitrate: 3e6 }, { height: 1080 }])).toEqual([
      { level: -1, label: "Auto" },
      { level: 2, label: "1080p" },
      { level: 1, label: "720p (3000 kbps)" },
      { level: 0, label: "720p (2000 kbps)" },
    ]);
  });

  it("steps speed through the same list the menu shows", () => {
    expect(steppedRate(1, 1)).toBe(1.25);
    expect(steppedRate(2, 1)).toBe(2);
    expect(steppedRate(1.1, -1)).toBe(0.75);
  });
});

describe("preferredAudioIndex", () => {
  it("leaves the stream's own default alone when no language is preferred", () => {
    expect(preferredAudioIndex(["en", "it"], "")).toBe(-1);
  });
  it("picks the first rendition in the preferred language", () => {
    expect(preferredAudioIndex(["en", "it", "it-IT"], "it")).toBe(1);
    expect(preferredAudioIndex(["EN-us"], "en")).toBe(0);
  });
  it("is -1 when the language isn't offered, so playback keeps the default", () => {
    expect(preferredAudioIndex(["en", "fr"], "it")).toBe(-1);
    expect(preferredAudioIndex([undefined, null], "it")).toBe(-1);
  });
});

describe("seek thumbnails", () => {
  it("derives the VTT url only for a local title's master playlist", () => {
    expect(thumbsUrlFor("https://h/streamio/api/local-media/abc-123/master.m3u8")).toBe(
      "https://h/streamio/api/local-media/abc-123/thumbs/thumbs.vtt",
    );
    expect(thumbsUrlFor("https://h/api/local-media/abc/master.m3u8?x=1")).toBe(
      "https://h/api/local-media/abc/thumbs/thumbs.vtt",
    );
    expect(thumbsUrlFor("https://cdn/x/master.m3u8")).toBeNull();
    expect(thumbsUrlFor("not a url")).toBeNull();
    expect(thumbsUrlFor(null)).toBeNull();
  });

  const VTT = [
    "WEBVTT", "",
    "00:00:00.000 --> 00:00:10.000", "sprite_1.jpg#xywh=0,0,160,90", "",
    "00:00:10.000 --> 00:00:20.000", "sprite_1.jpg#xywh=160,0,160,90", "",
    "garbage --> line", "nothing", "",
    "00:01:40.000 --> 00:01:50.000", "sprite_2.jpg#xywh=0,0,160,90", "",
  ].join("\n");

  it("parses cues, resolves sprite urls and skips malformed ones", () => {
    const cues = parseThumbsVtt(VTT, "https://h/api/local-media/abc/thumbs/thumbs.vtt");
    expect(cues).toHaveLength(3);
    expect(cues[1]).toMatchObject({ start: 10, end: 20, x: 160, y: 0, w: 160, h: 90 });
    expect(cues[1]!.url).toBe("https://h/api/local-media/abc/thumbs/sprite_1.jpg");
    expect(cues[2]!.start).toBe(100);
  });

  it("finds the cue under a time and clamps past the end", () => {
    const cues = parseThumbsVtt(VTT, "https://h/t/thumbs.vtt");
    expect(cueAt(cues, 0)!.x).toBe(0);
    expect(cueAt(cues, 15)!.x).toBe(160);
    expect(cueAt(cues, 99999)!.url).toContain("sprite_2.jpg");
    expect(cueAt([], 5)).toBeNull();
  });
});
