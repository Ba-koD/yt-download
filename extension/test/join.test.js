// 고른 구간이 어떤 코덱·받는 길·저장 모드에서든 원본의 바로 그 장들로, 어긋남 없이 나오는지 확인한다.
//   deno test --allow-read extension/test/
import { assert, assertAlmostEquals, assertEquals } from "jsr:@std/assert@1";

import { downloadSection } from "../src/download.js";
import { readFormats } from "../src/innertube.js";
import { readIndex } from "../src/mp4index.js";
import { directTransport, useTransport } from "../src/net.js";
import { decodeBase64Url } from "../src/sabr.js";
import { answer, mp4File, readTracks, sabrServer, webmFile } from "./media-fixture.js";

const NTSC = 60000 / 1001;
/** 영상: 파일과, n 번째 장이 화면에 나오는 때. */
const VIDEOS = {
  "H.264(B프레임)": { file: mp4File({ reorder: true }), fps: 30 },
  "AV1": { file: mp4File({ codec: "av01.0.05M.08" }), fps: 30 },
  "VP9": { file: webmFile({ count: 610, per: 151 }), fps: 30 },
  "VP9 59.94fps": { file: webmFile({ count: 1200, per: 320, fps: NTSC }), fps: NTSC },
};
/** 소리: 파일과, 꾸러미 하나의 길이·앞에서 버리는 길이(초). Opus 는 파일이 꾸러미가 시작하는 자리에서 시작한다. */
const SOUNDS = {
  "AAC": { file: mp4File({ kind: "soun", scale: 44100, length: 1024, skip: 1024, count: 880, per: 430 }), step: 1024 / 44100, skip: 1024 / 44100 },
  "Opus": { file: webmFile({ kind: "opus", count: 1010, per: 500 }), step: 0.02, skip: 312 / 48000, onEdge: true },
};
const CLIPS = {
  "한 구간": [{ start: 3.21, end: 7.9 }],
  // 키프레임에서 시작하는 것, 뒤의 장을 참조하는 데서 끝나는 것, 같은 조각 안에 둘, 소리 꾸러미보다 짧은 것, 조각 경계를 넘는 것.
  "여러 구간": [
    { start: 1, end: 2.31 }, { start: 4.0666666667, end: 6.41 }, { start: 9, end: 9.4 }, { start: 9.6, end: 9.7 },
    { start: 11.002, end: 11.006 }, { start: 12.21, end: 15 }, { start: 16.05, end: 17.77 },
  ],
  "짧은 구간으로 끝나는 것": [{ start: 1, end: 2.31 }, { start: 3.3, end: 3.42 }, { start: 11.002, end: 11.004 }],
};

/** 파일들을 주소로 또는 SABR 로 내어주는 서버를 세우고, 고를 수 있는 포맷을 준다. */
function serve(files, route) {
  const seen = [];
  const formats = readFormats(
    answer(files.map(({ format }) => (route === "SABR" ? format : { ...format, url: `https://r1.googlevideo.com/${format.itag}` })),
      "https://r1.googlevideo.com/sabr?a=1"),
    [], (url, config) => Promise.resolve({ url, config: decodeBase64Url(config), poToken: null }));
  for (const file of files) {
    const mine = [...formats.video, ...formats.audio].find(({ itag }) => itag === file.format.itag);
    file.index = readIndex(mine, file.bytes.slice(0, Number(file.format.indexRange.end) + 1));
  }
  const sabr = sabrServer(files);
  useTransport({
    post: (url, body) => {
      seen.push("SABR");
      return Promise.resolve(sabr.post(url, body));
    },
    bytes: (url, { Range }) => {
      const [, from, to] = Range.match(/bytes=(\d+)-(\d+)/).map(Number);
      seen.push(Range);
      return Promise.resolve(files.find(({ format }) => url.endsWith(`/${format.itag}`)).bytes.slice(from, to + 1));
    },
  });
  return { ...formats, seen };
}

async function save(options) {
  const result = await downloadSection(options);
  return { ...result, tracks: readTracks(new Uint8Array(await result.file.arrayBuffer())) };
}

/**
 * 구간마다 원본의 어디(`from`)가 완성본의 어디(`at`~`until`)에 놓여야 하는지.
 * 코덱과 무관하게 선택한 시간만 더한다.
 */
function layOut(clips) {
  let until = 0;
  return clips.map(({ start: from, end: to }) => ({ from, to, at: until, until: until += to - from }));
}

/** 편집 목록은 맨 앞에 하나뿐이고, 고른 길이만큼만 보여준다. 여러 개면 재생기마다 다르게 어긋난다(실측). */
function checkTrack({ samples, edits, seconds }, spans, name) {
  assertEquals(edits.length, 1, name);
  assertAlmostEquals(edits[0].seconds, spans.at(-1).until, 1e-3, `${name}: 보여주는 길이`);
  assertAlmostEquals(seconds, edits[0].seconds, 1e-6, `${name}: tkhd 길이`);
  assertEquals(new Set(samples.map(({ cts }) => cts)).size, samples.length, `${name}: 두 샘플이 한 자리에 있다`);
  samples.forEach(({ dts, cts }, i) => {
    assert(cts >= dts, `${name}: ${i}번 샘플이 디코딩되기 전에 나온다`);
    assert(!i || dts > samples[i - 1].dts, `${name}: ${i}번 샘플의 디코딩 시각이 늘지 않는다`);
  });
}

function checkVideo(track, { fps }, spans, name) {
  checkTrack(track, spans, name);
  // 이음매의 보이면 안 되는 장들은 다 합쳐도 1ms 가 안 되게 눌려 있다.
  const seen = track.shown.filter(({ lasts }) => lasts > 1e-3);
  const pressed = track.shown.filter(({ lasts }) => lasts <= 1e-3).reduce((sum, { lasts }) => sum + lasts, 0);
  assert(pressed < 1e-3 * spans.length, `${name}: 보이면 안 되는 장이 ${pressed * 1000}ms 나온다`);
  const meant = spans.flatMap(({ from, to, at }) => {
    const first = Math.floor((from + 1e-3) * fps + 1e-6);
    return Array.from({ length: Math.ceil((to - 1e-3) * fps - 1e-6) - first },
      (_, i) => ({ number: first + i, at: at + Math.max(0, (first + i) / fps - from) }));
  });
  assertEquals(seen.map(({ number }) => number), meant.map(({ number }) => number), `${name}: 나온 장`);
  seen.forEach(({ at }, i) => assertAlmostEquals(at, meant[i].at, 2e-3, `${name}: ${i}번째 장의 시각`));
}

/** 첫 구간의 소리는 정확한 자리에, 나머지는 반 꾸러미 안에 있고, 빈틈없이 이어지는지. */
function checkSound(track, { step, skip, onEdge }, spans, name) {
  checkTrack(track, spans, name);
  if (onEdge) assertEquals([track.edits[0].mediaTime, track.samples[0].cts], [0, 0], `${name}: 앞을 가렸다`);
  let jumps = 0;
  track.shown.forEach(({ number, at }, i) => {
    const next = track.shown[i + 1];
    if (next && next.number !== number + 1) jumps += 1;
    if (next && i) assertAlmostEquals(next.at - at, step, 1e-3, `${name}: ${at.toFixed(3)}초의 꾸러미 길이`);
    if (!i) return; // 가려진 채 걸친 꾸러미다. 바로 뒤의 것으로 확인한다.
    const off = Math.min(...spans.map((span, clip) => {
      const edge = clip || onEdge ? step / 2 + 1e-3 : 0;
      // AAC-LC는 경계에 걸친 패킷에서 다음 소리를 섞기 시작한다. 그 패킷의
      // 시작점은 최대 한 패킷 빠르지만 원본과의 차이는 여전히 반 패킷 이내다.
      const here = at > span.at - (onEdge ? step / 2 : step) - 1e-3 && at < span.until + (onEdge ? step / 2 : 0) + 1e-3;
      const gap = Math.abs(number * step - skip - (span.from + at - span.at));
      return here && gap <= (edge || 1e-4) ? gap : Infinity;
    }));
    assert(off < Infinity, `${name}: ${at.toFixed(3)}초에 ${(number * step - skip).toFixed(3)}초의 소리가 난다`);
  });
  assert(jumps < spans.length, `${name}: 소리가 ${jumps}번 건너뛴다`);
}

for (const [videoName, video] of Object.entries(VIDEOS)) {
  for (const [soundName, sound] of Object.entries(SOUNDS)) {
    Deno.test(`${videoName} + ${soundName}: 어느 길·모드·구간 수에서도 원본과 같은 자리다`, async () => {
      for (const route of ["주소", "SABR"]) {
        for (const [kind, clips] of Object.entries(CLIPS)) {
          const formats = serve([video.file, sound.file], route);
          const [videoFormat] = formats.video;
          const [audioFormat] = formats.audio;
          const name = `${route}, ${kind}`;

          const both = await save({ videoFormat, audioFormat, clips });
          assertEquals(both.tracks.map(({ kind }) => kind), ["vide", "soun"], name);
          const spans = layOut(clips);
          checkVideo(both.tracks[0], video, spans, name);
          checkSound(both.tracks[1], sound, spans, name);
          for (const [key, value] of [["mediaStart", spans[0].from], ["mediaEnd", spans.at(-1).to], ["mediaSeconds", spans.at(-1).until]]) {
            assertAlmostEquals(both[key], value, 1e-3, `${name}: ${key}`);
          }

          const silent = await save({ videoFormat, clips });
          assertEquals(silent.tracks.map(({ kind }) => kind), ["vide"], name);
          checkVideo(silent.tracks[0], video, spans, `${name}, 영상만`);

          const only = await save({ audioFormat, clips });
          assertEquals(only.tracks.map(({ kind }) => kind), ["soun"], name);
          checkSound(only.tracks[0], sound, spans, `${name}, 소리만`);

          assertEquals(new Set(formats.seen.map((one) => one === "SABR")), new Set([route === "SABR"]), "고른 길로만 받는다");
        }
      }
      useTransport(directTransport());
    });
  }
}

Deno.test("AAC-LC는 이음매를 포함하는 패킷부터 전환하고 조각 경계의 앞 패킷도 챙긴다", async () => {
  const step = 1024 / 44100;
  const file = mp4File({ kind: "soun", scale: 44100, length: 1024, per: 100, count: 300 });
  try {
    for (const route of ["주소", "SABR"]) {
      const { audio: [audioFormat] } = serve([file], route);
      for (const [until, next] of [[40, 100], [40.75, 99]]) {
        const clips = [{ start: 10 * step, end: until * step }, { start: 100 * step, end: 120.25 * step }];
        const { tracks: [track] } = await save({ audioFormat, clips });
        checkSound(track, { step, skip: 0 }, layOut(clips), route);
        assertEquals(track.shown[29].number, 39);
        assertEquals(track.shown[30].number, next);
        assertAlmostEquals(track.shown[30].at, 30 * step, 1e-6);
        assertAlmostEquals(track.seconds, (until - 10 + 20.25) * step, 1e-6);
      }
    }
  } finally {
    useTransport(directTransport());
  }
});

Deno.test("HE-AAC 이음매 앞의 원본 패킷은 미리 풀되 들리는 길이에 넣지 않는다", async () => {
  const length = 2048;
  const scale = 48000;
  const at = (n) => n * length / scale;
  const clips = [{ start: at(12), end: at(40) }, { start: at(100), end: at(140) }, { start: at(207), end: at(230) }];
  try {
    for (const codec of ["mp4a.40.5", "mp4a.40.29"]) {
      const sound = mp4File({ kind: "soun", scale, length, count: 300, per: 100, codec });
      for (const route of ["주소", "SABR"]) {
        const { audio: [audioFormat], video: [video] } = serve([VIDEOS.VP9.file, sound], route);
        for (const videoFormat of [null, video]) {
          const basic = await save({ audioFormat, videoFormat, clips });
          assertEquals(basic.tracks.at(-1).edits.length, 1);
          const { tracks, mediaSeconds } = await save({ audioFormat, videoFormat, clips, smoothHeAac: true });
          assertAlmostEquals(mediaSeconds, basic.mediaSeconds, 1e-6);
          const result = tracks.at(-1);
          assertEquals(result.edits.length, 3);
          assertAlmostEquals(result.seconds, mediaSeconds, 1e-3);
          assertAlmostEquals(result.edits.reduce((sum, edit) => sum + edit.seconds, 0), result.seconds, 1e-6);
          assert(result.samples.every((s, i) => s.length === length && s.dts === i * length));
          for (const [i, number] of [[1, 100], [2, 207]]) {
            const first = result.edits[i].mediaTime / length;
            const start = result.samples[first].number;
            assertAlmostEquals(start, number, 1);
            assertEquals(result.samples.slice(first - 4, first).map((s) => s.number),
              [start - 4, start - 3, start - 2, start - 1]);
            assert(!result.shown.some((s) => s.number >= start - 4 && s.number < start));
          }
          if (!videoFormat) {
            assertEquals(result.shown.map((s) => s.number), [[12, 40], [100, 140], [207, 230]].flatMap(
              ([first, last]) => Array.from({ length: last - first }, (_, i) => first + i),
            ));
          }
        }
        const single = await save({ audioFormat, clips: clips.slice(0, 1), smoothHeAac: true });
        assertEquals(single.tracks[0].edits.length, 1);
      }
    }
  } finally {
    useTransport(directTransport());
  }
});

Deno.test("Opus 첫 꾸러미가 0초나 조각 경계에 걸쳐도 편집 시작을 음수로 적지 않는다", async () => {
  // 첫 꾸러미는 312/48000초(6.5ms) 앞에서 시작한다. 5초 조각 경계에서도 마찬가지다.
  const video = webmFile({ count: 300, per: 150 });
  const audio = webmFile({ kind: "opus", count: 500, per: 250 });
  try {
    for (const route of ["주소", "SABR"]) {
      const { video: [picture], audio: [audioFormat] } = serve([video, audio], route);
      for (const videoFormat of [picture, undefined]) {
        for (const start of [0, 5]) {
          for (const rest of [[], [{ start: 8, end: 8.2 }]]) {
            const clips = [{ start, end: start + 0.2 }, ...rest];
            const { tracks, mediaStart, mediaSeconds } = await save({ videoFormat, audioFormat, clips });
            assertEquals(mediaStart, start);
            assertAlmostEquals(mediaSeconds, clips.length * 0.2, 1e-6);
            for (const track of tracks) {
              const fps = track.kind === "soun" ? 50 : 30;
              assertEquals(track.edits[0].mediaTime, 0);
              assertAlmostEquals(track.seconds, mediaSeconds, 1e-4);
              assertEquals(track.shown[0].at, 0);
              assertEquals(track.shown[0].number, start * fps);
              if (rest.length) {
                const joined = track.shown.find(({ number }) => number === 8 * fps);
                assertAlmostEquals(joined.at, 0.2, 1e-4);
              }
            }
          }
        }
      }
    }
    // 소리 조각이 더 길어 앞 꾸러미를 쓸 수 있어도 사용자가 정한 5초와 길이를 지킨다.
    const { video: [videoFormat], audio: [audioFormat] } = serve([video, webmFile({ kind: "opus", count: 500, per: 500 })], "주소");
    const sound = await save({ audioFormat, start: 5, end: 5.2 });
    assertEquals(sound.mediaStart, 5);
    assertAlmostEquals(sound.tracks[0].seconds, 0.2, 1e-6);
    const both = await save({ videoFormat, audioFormat, start: 5, end: 5.2 });
    assertEquals(both.mediaStart, 5);
    assertEquals(both.tracks.map((track) => track.edits[0].mediaTime), [0, 0]);
    assertEquals(both.tracks.map((track) => track.shown[0].number), [150, 250]);
  } finally {
    useTransport(directTransport());
  }
});

Deno.test("겹치거나 뒤섞인 구간은 시간 순으로 한 번씩만 담는다", async () => {
  const { file, fps } = VIDEOS.VP9;
  const { video: [videoFormat] } = serve([file], "주소");
  const { tracks: [track] } = await save({
    videoFormat, clips: [{ start: 8, end: 9 }, { start: 2, end: 4 }, { start: 3, end: 5 }, { start: 5, end: 6 }],
  });
  checkVideo(track, { fps }, layOut([{ start: 2, end: 6 }, { start: 8, end: 9 }]), "합친 구간");
  useTransport(directTransport());
});

Deno.test("60fps 영상을 이을 때 50Hz와 144Hz의 경계 시점에 참조 프레임이 보이지 않는다", async () => {
  const file = mp4File({ scale: 15360, length: 256, count: 903, per: 301, reorder: true });
  const clips = [{ start: 0.37, end: 2.93 }, { start: 8.16, end: 9.76 }, { start: 9.98, end: 12.66 }];
  try {
    const { video: [videoFormat] } = serve([file], "주소");
    const { tracks: [track] } = await save({ videoFormat, clips });
    checkVideo(track, { fps: 60 }, layOut(clips), "60fps 이음매");
    // 매우 짧게 표시되는 참조 장도 포함해서 재생 시점의 장을 확인한다.
    const at = (seconds) => track.shown.findLast((s) => s.at <= seconds + 1e-9).number;
    assertEquals(at(128 / 50), Math.floor(8.16 * 60));
    assertEquals(at(599 / 144), Math.floor((8.16 + 599 / 144 - 2.56) * 60));
    assertEquals(at(208 / 50), Math.floor(9.98 * 60));
  } finally {
    useTransport(directTransport());
  }
});

Deno.test("백 구간을 이어도 소리가 밀리지 않는다", async () => {
  const video = VIDEOS["H.264(B프레임)"];
  const clips = Array.from({ length: 100 }, (_, i) => ({ start: i * 0.2 + 0.013, end: i * 0.2 + 0.131 }));
  for (const [name, sound] of Object.entries(SOUNDS)) {
    const { video: [videoFormat], audio: [audioFormat] } = serve([video.file, sound.file], "주소");
    const { tracks } = await save({ videoFormat, audioFormat, clips });
    const spans = layOut(clips);
    for (const track of tracks) assertAlmostEquals(track.seconds, 11.8, 0.0001, name);
    checkVideo(tracks[0], video, spans, name);
    checkSound(tracks[1], sound, spans, name);
  }
  useTransport(directTransport());
});
