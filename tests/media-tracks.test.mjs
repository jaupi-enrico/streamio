#!/usr/bin/env node
/**
 * Unit tests for the pure track/thumbnail logic (`services/media-tracks.ts`).
 * No ffmpeg needed; `transcode.test.mjs` covers the real encode.
 *
 * These pin the cases a synthetic clip can't easily produce: cover art listed
 * as a "video" stream, bitmap subtitles, an undetermined language, and a master
 * that has to survive being rebuilt repeatedly.
 */
import assert from "node:assert/strict";
import {
  buildMaster,
  buildThumbsVtt,
  buildVarStreamMap,
  defaultAudioIndex,
  normalizeLang,
  summarizeProbe,
  thumbHeight,
  thumbInterval,
  trackLabel,
} from "../dist/services/media-tracks.js";

let failures = 0;
function test(name, fn) {
  try {
    fn();
    console.log(`PASS  ${name}`);
  } catch (err) {
    failures++;
    console.log(`FAIL  ${name}\n      ${err.message}`);
  }
}

test("normalizeLang maps 639-2 to two letters and keeps the unknown", () => {
  assert.equal(normalizeLang("ita"), "it");
  assert.equal(normalizeLang("FRE"), "fr");
  assert.equal(normalizeLang("pt-BR"), "pt-br");
  assert.equal(normalizeLang("xyz"), "xyz");
  assert.equal(normalizeLang(""), "und");
  assert.equal(normalizeLang(undefined), "und");
  assert.equal(normalizeLang("und"), "und");
});

test("trackLabel prefers a title that adds information", () => {
  assert.equal(trackLabel("en", null, "Audio 1"), "English");
  assert.equal(trackLabel("en", "Commentary", "Audio 1"), "English — Commentary");
  assert.equal(trackLabel("en", "English 5.1", "Audio 1"), "English 5.1");
  assert.equal(trackLabel("und", null, "Audio 3"), "Audio 3");
});

const probe = (streams) => ({ format: { duration: "120.4", format_name: "matroska,webm" }, streams });

test("summarizeProbe skips cover art when choosing the video", () => {
  const { info, videoRelIndex } = summarizeProbe(probe([
    { codec_type: "video", codec_name: "mjpeg", width: 600, height: 900, disposition: { attached_pic: 1 } },
    { codec_type: "video", codec_name: "h264", width: 1920, height: 1080, avg_frame_rate: "24000/1001" },
  ]));
  assert.equal(videoRelIndex, 1);
  assert.equal(info.video.height, 1080);
  assert.equal(info.video.fps, 23.98);
});

test("summarizeProbe flags bitmap subtitles as not extractable", () => {
  const { info } = summarizeProbe(probe([
    { codec_type: "video", codec_name: "h264", width: 1280, height: 720 },
    { codec_type: "subtitle", codec_name: "subrip", tags: { language: "eng" } },
    { codec_type: "subtitle", codec_name: "hdmv_pgs_subtitle", tags: { language: "ita" } },
  ]));
  assert.deepEqual(info.subtitles.map((s) => s.text), [true, false]);
});

test("summarizeProbe returns null without a usable duration", () => {
  assert.equal(summarizeProbe({ format: {}, streams: [] }), null);
});

test("summarizeProbe caps audio tracks at 8", () => {
  const audio = Array.from({ length: 12 }, () => ({ codec_type: "audio", codec_name: "aac" }));
  assert.equal(summarizeProbe(probe(audio)).info.audio.length, 8);
});

test("var stream map: silent source has no audio entries", () => {
  assert.equal(buildVarStreamMap(["720p", "480p"], []), "v:0,name:720p v:1,name:480p");
});

test("var stream map: one audio group shared by every rung, one default", () => {
  const audio = [
    { language: "en", default: false },
    { language: "it", default: true },
  ];
  const map = buildVarStreamMap(["720p", "480p"], audio);
  assert.match(map, /v:0,agroup:aud,name:720p/);
  assert.match(map, /v:1,agroup:aud,name:480p/);
  assert.match(map, /a:1,agroup:aud,name:audio_1,language:it,default:yes/);
  assert.match(map, /a:0,agroup:aud,name:audio_0,language:en,default:no/);
  assert.equal(defaultAudioIndex(audio), 1);
});

const BASE = `#EXTM3U
#EXT-X-VERSION:6
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="g",NAME="audio_1",DEFAULT=YES,LANGUAGE="it",URI="audio_0/index.m3u8"
#EXT-X-STREAM-INF:BANDWIDTH=1,AUDIO="g"
720p/index.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=2,AUDIO="g"
480p/index.m3u8
`;

test("buildMaster adds subtitles to the group and every variant", () => {
  const out = buildMaster(BASE, { subtitles: [{ id: "a", lang: "it", label: "Italian" }], audioLabels: ["Italiano"] });
  assert.equal(out.match(/TYPE=SUBTITLES/g).length, 1);
  assert.equal(out.match(/SUBTITLES="subs"/g).length, 2);
  assert.match(out, /NAME="Italiano"/);
  assert.ok(out.indexOf("TYPE=SUBTITLES") < out.indexOf("#EXT-X-STREAM-INF"));
});

test("buildMaster is idempotent and can remove everything again", () => {
  const subs = [{ id: "a", lang: "it", label: "Italian" }, { id: "b", lang: "en", label: "English" }];
  const once = buildMaster(BASE, { subtitles: subs, audioLabels: ["Italiano"] });
  assert.equal(buildMaster(once, { subtitles: subs, audioLabels: ["Italiano"] }), once);
  const none = buildMaster(once, { subtitles: [], audioLabels: ["Italiano"] });
  assert.ok(!none.includes("SUBTITLES"));
});

test("buildMaster keeps quotes out of attribute values", () => {
  const out = buildMaster(BASE, { subtitles: [{ id: "a", lang: "it", label: 'He said "hi"' }], audioLabels: [] });
  assert.match(out, /NAME="He said 'hi'"/);
});

test("thumbnail interval and height", () => {
  assert.equal(thumbInterval(7200), 10);
  assert.equal(thumbInterval(30), 1);
  assert.equal(thumbHeight(1920, 1080), 90);
  assert.equal(thumbHeight(0, 0), 90);
  assert.equal(thumbHeight(1000, 1001) % 2, 0);
});

test("thumbs.vtt spans the duration and rolls onto a second sheet", () => {
  const { vtt, sheets, count } = buildThumbsVtt({ durationSeconds: 1500, interval: 10, thumbH: 90 });
  assert.equal(count, 150);
  assert.equal(sheets, 2);
  assert.match(vtt, /^WEBVTT/);
  assert.match(vtt, /00:00:00\.000 --> 00:00:10\.000\nsprite_1\.jpg#xywh=0,0,160,90/);
  assert.match(vtt, /sprite_2\.jpg#xywh=0,0,160,90/);
  assert.match(vtt, /--> 00:25:00\.000/);
});

console.log(failures ? `\n${failures} test(s) failed` : "\nall tests passed");
process.exit(failures ? 1 : 0);
