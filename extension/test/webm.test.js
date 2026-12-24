// 라이브의 1440p 이상(WebM·VP9)을 목록에 올리고, 받으면서 mp4 로 옮겨 담는지 확인한다.
//
// 조각은 유튜브 라이브의 것과 같은 모양으로 짓는다(2026-12-25 실측): Segment·Cluster 의 크기는
// "모름"이고, 시각은 ms 로 반올림돼 있고, 마지막 장만 BlockGroup 인데 길이가 장보다 먼저 온다.
import { assert, assertAlmostEquals, assertEquals, assertThrows } from "jsr:@std/assert@1";

import { downloadSection, downloadTrack, getFormats } from "../src/download.js";
import { addLiveVp9, formatLabel, readFormats } from "../src/innertube.js";
import { concat, findPath, mediaTimescaleOf, readSamples, splitLiveSegment } from "../src/mp4mux.js";
import { directTransport, useTransport } from "../src/net.js";
import { openMemory } from "../src/store.js";
import { liveWebmToMp4 } from "../src/webm.js";
import { liveSegment } from "./live-fixture.js";

const UNKNOWN = [0x01, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff];

/** 숫자를 큰 자리부터 담는다. */
function big(value, width) {
  const out = [];
  for (let left = value, i = 0; i < width; i += 1, left = Math.floor(left / 256)) out.unshift(left % 256);
  return out;
}

const idBytes = (id) => big(id, id > 0xffffff ? 4 : id > 0xffff ? 3 : id > 0xff ? 2 : 1);
/** 상자 하나. 크기는 늘 4바이트로 적는다. */
const box = (id, ...parts) => {
  const body = concat(parts.map((part) => new Uint8Array(part)));
  return concat([new Uint8Array([...idBytes(id), ...big(0x10000000 + body.length, 4)]), body]);
};
const open = (id) => new Uint8Array([...idBytes(id), ...UNKNOWN]);
const block = (shift, flags, payload) => [0x81, ...big(shift & 0xffff, 2), flags, ...payload];

/** 장의 내용. 첫 바이트는 VP9 앞머리(8비트), 나머지는 몇 번째 장인지다. */
const picture = (n, profile = 0) => [0x82 | (profile << 4), ...big(n, 4), ...new Array(n % 7).fill(n % 251)];

/**
 * `first` 번째 장부터 `count` 장을 담은 라이브 WebM 조각.
 * @param msOf 몇 번째 장의 시각(ms). 유튜브처럼 반올림한 값이다.
 */
function webmSegment({
  fps = 60, first = 0, count = 120, msOf = (n) => Math.round((n * 1000) / fps), frameNs = Math.floor(1e9 / fps),
  codec = "V_VP9", profile = 0, flags = 0, extraTrack = [], grouped = true, beforeTime = [],
}) {
  const at = msOf(first);
  const frames = Array.from({ length: count }, (_, i) => first + i);
  const blocks = frames.map((n, i) => {
    const body = picture(n, i ? 0 : profile);
    if (!grouped || i < count - 1) return box(0xa3, block(msOf(n) - at, (i ? 0 : 0x80) | flags, body));
    return box(0xa0, box(0x9b, big(msOf(n + 1) - msOf(n), 1)), box(0xfb, [0xef]), box(0xa1, block(msOf(n) - at, 0, body)));
  });
  return concat([
    box(0x1a45dfa3, box(0x4282, new TextEncoder().encode("webm"))),
    open(0x18538067),
    box(0x1254c367, box(0x7373, [])),
    box(0x1549a966, box(0x2ad7b1, big(1000000, 3))),
    box(0x1654ae6b, box(0xae, box(0xd7, [1]), box(0x83, [1]), box(0x23e383, big(frameNs, 4)),
      box(0x86, new TextEncoder().encode(codec)),
      box(0xe0, box(0xb0, big(2560, 2)), box(0xba, big(1440, 2)),
        box(0x55b0, box(0x55b1, [1]), box(0x55b9, [1]), box(0x55ba, [1]), box(0x55bb, [1]))), ...extraTrack)),
    open(0x1f43b675),
    ...beforeTime,
    box(0xe7, big(at, 8)),
    ...blocks,
  ]);
}

function convert(options) {
  const bytes = liveWebmToMp4(webmSegment(options));
  const { init, media } = splitLiveSegment(bytes);
  return { bytes, init, media, ...readSamples(media) };
}

Deno.test("장의 바이트는 그대로고, 시각은 유튜브가 주는 mp4 조각과 같다", () => {
  // 실측 sq=1500: mp4 의 tfdt 는 269859000(90000 단위), 모든 장이 1500 눈금, 키프레임은 첫 장뿐이다.
  const { init, media, decodeTime, samples } = convert({ first: 179906 });
  assertEquals(mediaTimescaleOf(init), 90000);
  assertEquals(decodeTime, 269859000);
  assertEquals(samples.length, 120);
  samples.forEach((sample, i) => {
    assertEquals(sample.dts, 269859000 + i * 1500);
    assertEquals(sample.duration, 1500);
    assertEquals(sample.cto, 0);
    assertEquals(sample.sync, i === 0);
    assertEquals([...media.subarray(sample.at, sample.at + sample.size)], picture(179906 + i));
  });
});

Deno.test("어떤 주사율이든 10시간 뒤에도 시각이 밀리지 않고 다음 조각과 맞닿는다", () => {
  for (const fps of [24000 / 1001, 24, 25, 30000 / 1001, 30, 48, 50, 60000 / 1001, 60]) {
    const first = Math.round(36000 * fps);
    const one = convert({ fps, first, count: 100 });
    const two = convert({ fps, first: first + 100, count: 100 });
    const exact = (n) => (n * 90000) / fps;
    one.samples.forEach((sample, i) => assertAlmostEquals(sample.dts, exact(first + i), 0.51, `${fps}fps ${i}번째 장`));
    const last = one.samples.at(-1);
    assertEquals(last.dts + last.duration, two.decodeTime, `${fps}fps 이음매`);
  }
});

Deno.test("장이 빠졌으면 빠진 만큼 앞 장이 길어진다", () => {
  const skip = (n) => Math.round(((n < 10 ? n : n + 3) * 1000) / 60);
  const { samples } = convert({ count: 20, msOf: skip });
  assertEquals(samples.map((sample) => sample.duration), samples.map((_, i) => (i === 9 ? 6000 : 1500)));
});

Deno.test("정확한 간격 위에 있지 않으면 짐작하지 않고 적힌 ms 를 그대로 쓴다", () => {
  const drift = (n) => Math.round((n * 1000) / 60) + (n > 5 ? 4 : 0);
  const { samples } = convert({ count: 12, msOf: drift });
  samples.forEach((sample, n) => assertEquals(sample.dts, drift(n) * 90));
});

Deno.test("마지막 장의 길이가 따로 없으면 한 장 길이로 본다", () => {
  const { samples } = convert({ count: 30, grouped: false });
  assertEquals(samples.at(-1).duration, 1500);
});

Deno.test("코덱 설명이 ffmpeg 가 같은 영상에 적는 것과 같다", () => {
  const { init } = convert({});
  const stsd = findPath(init, ["moov", "trak", "mdia", "minf", "stbl", "stsd"]);
  const entry = init.subarray(stsd.start + 16, stsd.end);
  const hex = [...entry].map((byte) => byte.toString(16).padStart(2, "0")).join("");
  assertEquals(new TextDecoder().decode(entry.subarray(4, 8)), "vp09");
  assertEquals(hex.slice(64, 72), "0a0005a0"); // 2560×1440
  // 같은 조각을 `ffmpeg -c copy` 로 옮긴 파일에서 읽은 값: profile 0, level 5.0, 8비트 4:2:0, BT.709
  assert(hex.includes("0000001476706343" + "01000000" + "00328201010100" + "00"), hex);
  assert(hex.includes("636f6c72" + "6e636c78" + "000100010001" + "00"), hex);
});

Deno.test("모르는 모양은 추측하지 않고 이유를 말한다", () => {
  const good = webmSegment({ count: 5 });
  const huge = concat([good, new Uint8Array([0xa3, 0x08, 0x7f, 0xff, 0xff, 0xff])]);
  const cases = {
    "빈 것": new Uint8Array(),
    "WebM 이 아닌 것": new Uint8Array(64),
    "장 가운데서 잘린 것": good.subarray(0, good.length - 2),
    "크기가 조각을 벗어난 것": huge,
    "크기를 모르는 장": concat([good, new Uint8Array([0xa3, ...UNKNOWN, 0x81, 0, 0, 0, 1])]),
    "소리": webmSegment({ codec: "A_OPUS" }),
    "다른 코덱": webmSegment({ codec: "V_AV1" }),
    "10비트 VP9": webmSegment({ profile: 1 }),
    "여러 장을 묶은 블록": webmSegment({ flags: 0x02 }),
    "잠긴 트랙": webmSegment({ extraTrack: [box(0x6d80, [])] }),
    "시각보다 먼저 온 장": webmSegment({ beforeTime: [box(0xa3, block(0, 0x80, picture(1)))] }),
    "시각이 거꾸로 가는 것": webmSegment({ count: 5, msOf: (n) => 100 - n * 10 }),
  };
  for (const [name, bytes] of Object.entries(cases)) {
    assertThrows(() => liveWebmToMp4(bytes), Error, "WebM 조각을 읽지 못했습니다", name);
  }
});

Deno.test("망가진 바이트에도 멈추거나 조각 밖을 읽지 않는다", () => {
  const good = webmSegment({ count: 12 });
  let seed = 20261225;
  const random = (limit) => {
    seed = (Math.imul(seed, 1103515245) + 12345) >>> 0;
    return (seed >>> 8) % limit;
  };
  const headEnd = good.length - 12 * 20;
  let refused = 0;
  for (let round = 0; round < 4000; round += 1) {
    const bytes = good.slice(0, round % 3 ? good.length : random(good.length));
    for (let hits = 0; hits <= round % 4; hits += 1) bytes[random(round % 2 ? headEnd : bytes.length)] = random(256);
    try {
      const { media } = splitLiveSegment(liveWebmToMp4(bytes));
      // 받아들였다면 담긴 장은 모두 받은 바이트 안에서 온 것이라 더 커질 수 없다.
      assert(readSamples(media).samples.reduce((sum, sample) => sum + sample.size, 0) < good.length);
    } catch (error) {
      assert(error.message.startsWith("WebM 조각을 읽지 못했습니다"), `뜻밖의 오류: ${error.stack}`);
      refused += 1;
    }
  }
  assert(refused > 1000, `거의 다 받아들였다(${refused})`);
});

// --- 화질 목록 ---

const live = (itag, mimeType, height, extra = {}) => ({
  itag, mimeType, height, url: `https://r1.googlevideo.com/videoplayback?itag=${itag}`, targetDurationSec: 2,
  bitrate: height * 1000, qualityLabel: height ? `${height}p60` : undefined, ...extra,
});
const H264 = 'video/mp4; codecs="avc1.4D402A"';
const VP9 = 'video/webm; codecs="vp9"';
const AAC = 'audio/mp4; codecs="mp4a.40.2"';
const answer = (...adaptiveFormats) => ({ playabilityStatus: { status: "OK" }, streamingData: { adaptiveFormats } });

Deno.test("라이브는 mp4 에 없는 화질만 WebM 에서 가져온다", () => {
  const { video, audio } = readFormats(answer(
    live(299, H264, 1080), live(303, VP9, 1080), live(298, H264, 720), live(302, VP9, 720),
    live(308, 'video/webm; codecs="vp09.00.50.08"', 1440), live(315, VP9, 2160),
    // 옮겨 담을 줄 모르는 HDR 과 소리, 색인으로 받는 일반 영상의 WebM 은 뺀다.
    live(337, 'video/webm; codecs="vp9.2"', 2160), live(336, 'video/webm; codecs="vp09.02.51.10"', 1440),
    live(251, 'audio/webm; codecs="opus"', undefined), live(140, AAC, undefined),
    live(313, VP9, 4320, { targetDurationSec: undefined, initRange: {}, indexRange: {} }),
  ));
  assertEquals(video.map(formatLabel), ["2160p60 VP9", "1440p60 VP9", "1080p60 H.264", "720p60 H.264"]);
  assertEquals(video.map((format) => format.webm), [true, true, false, false]);
  assertEquals(audio.map((format) => format.itag), [140]);
});

/** 클라이언트마다 다른 답을 주는 가짜 InnerTube. */
async function askFormats(table) {
  const asked = [];
  useTransport({
    json: async (url, init) => {
      const { clientName } = JSON.parse(init.body).context.client;
      asked.push({ clientName, url, headers: init.headers });
      const given = table[clientName];
      if (!given) throw new Error("요청 실패 (HTTP 400)");
      return structuredClone(given);
    },
    text: async () => "",
  });
  try {
    const formats = await getFormats("v1", "VISITOR", null, undefined, null, 20690);
    return { asked, labels: formats.video.map(formatLabel) };
  } finally {
    useTransport(directTransport());
  }
}

Deno.test("첫 클라이언트가 라이브의 1440p 를 빼고 알려주면 다른 클라이언트에 묻는다", async () => {
  const mp4Only = answer(live(299, H264, 1080), live(140, AAC, undefined));
  const all = answer(live(308, VP9, 1440), live(299, H264, 1080), live(303, VP9, 1080), live(140, AAC, undefined));
  const names = (asked) => asked.map(({ clientName }) => clientName);

  const found = await askFormats({ TVHTML5_SIMPLY: mp4Only, IOS: all });
  assertEquals(names(found.asked), ["TVHTML5_SIMPLY", "IOS"]);
  assertEquals(found.labels, ["1440p60 VP9", "1080p60 H.264"]);
  // 유튜브에만, 로그인 증명 없이 묻는다.
  for (const { url, headers } of found.asked) {
    assertEquals(new URL(url).origin, "https://www.youtube.com");
    assertEquals(Object.keys(headers).sort(), ["Content-Type", "X-Goog-Visitor-Id"]);
  }

  const second = await askFormats({ TVHTML5_SIMPLY: mp4Only, ANDROID: all });
  assertEquals(names(second.asked), ["TVHTML5_SIMPLY", "IOS", "ANDROID"]);
  assertEquals(second.labels, ["1440p60 VP9", "1080p60 H.264"]);

  // 이미 있는 1080p만 돌아와도 다음 클라이언트의 1440p를 놓치지 않는다.
  const duplicate = await askFormats({
    TVHTML5_SIMPLY: mp4Only, IOS: answer(live(303, VP9, 1080)), ANDROID: all,
  });
  assertEquals(duplicate.labels, second.labels);

  // 끝내 못 얻어도 받을 수 있는 화질은 그대로 보여준다.
  assertEquals((await askFormats({ TVHTML5_SIMPLY: mp4Only })).labels, ["1080p60 H.264"]);
});

Deno.test("일반 영상이면 더 묻지 않는다", async () => {
  const indexed = { targetDurationSec: undefined, initRange: { start: "0", end: "1" }, indexRange: { start: "2", end: "3" } };
  const { asked } = await askFormats({
    TVHTML5_SIMPLY: answer(live(299, H264, 1080, indexed), live(140, AAC, undefined, indexed)),
  });
  assertEquals(asked.length, 1);
});

Deno.test("주소 없이 SABR 로만 주는 답에는 주소를 섞지 않는다", async () => {
  // 주소가 하나라도 섞이면 주소로 받는 영상으로 보여, 주소 없는 소리가 걸러지고 아무것도 못 받는다.
  const bare = (...formats) => answer(...formats.map((format) => ({ ...format, url: undefined })));
  const player = bare(live(299, H264, 1080), live(140, AAC, undefined));
  useTransport({ json: () => Promise.resolve(answer(live(308, VP9, 1440))) });
  try {
    await addLiveVp9(player, "v1", "VISITOR");
  } finally {
    useTransport(directTransport());
  }
  assertEquals(player.streamingData.adaptiveFormats.map((format) => format.itag), [299, 140]);
});

// --- 받기 ---

/** 2초 조각으로 나뉜 1440p60 라이브. `msOf` 로 장의 시각을 바꿀 수 있다. */
async function saveLive({ start, end, msOf, videoOnly = false, store = openMemory() }) {
  const seen = [];
  useTransport({
    bytes: async (url) => {
      const { searchParams } = new URL(url);
      const sq = Number(searchParams.get("sq"));
      seen.push(`${searchParams.get("itag")}/${sq}`);
      return searchParams.get("itag") === "308"
        ? webmSegment({ first: sq * 120, msOf })
        : liveSegment({ time: sq * 2, duration: 2, count: 100, timescale: 48000 });
    },
  });
  try {
    const { video, audio } = readFormats(answer(live(308, VP9, 1440), live(140, AAC, undefined)));
    const result = videoOnly
      ? await downloadTrack({ format: video[0], kind: "video", start, end, store })
      : await downloadSection({ videoFormat: video[0], audioFormat: audio[0], start, end, store });
    return { ...result, seen, store, bytes: new Uint8Array(await result.file.arrayBuffer()) };
  } finally {
    useTransport(directTransport());
  }
}

/** 완성본의 영상 트랙을 표대로 읽는다: 장마다 내용과 시각(초). 편집 목록이 가린 만큼은 음수다. */
function readVideo(bytes) {
  const view = new DataView(bytes.buffer);
  const trak = findPath(bytes, ["moov", "trak"]);
  const table = (path) => findPath(bytes, path, trak.start + 8, trak.end).start + 8;
  const list = (path, width) => {
    const at = table(path);
    return Array.from({ length: view.getUint32(at + 4) }, (_, i) => at + 8 + i * width);
  };
  const stbl = ["mdia", "minf", "stbl"];
  const scale = view.getUint32(table(["mdia", "mdhd"]) + 12);
  const skipped = view.getInt32(table(["edts", "elst"]) + 12);
  const lengths = list([...stbl, "stts"], 8).flatMap((at) => new Array(view.getUint32(at)).fill(view.getUint32(at + 4)));
  const sizes = Array.from({ length: lengths.length }, (_, i) => view.getUint32(table([...stbl, "stsz"]) + 12 + i * 4));
  const chunks = list([...stbl, "stco"], 4).map((at) => view.getUint32(at));
  const runs = list([...stbl, "stsc"], 12).map((at) => ({ from: view.getUint32(at) - 1, count: view.getUint32(at + 4) }));
  const frames = [];
  let clock = -skipped;
  chunks.forEach((offset, chunk) => {
    let at = offset;
    for (let i = runs.findLast((run) => run.from <= chunk).count; i > 0; i -= 1) {
      const n = frames.length;
      frames.push({ at: clock / scale, number: view.getUint32(at + 1), head: bytes[at] });
      at += sizes[n];
      clock += lengths[n];
    }
  });
  return { frames, lengths, end: clock / scale };
}

for (const videoOnly of [false, true]) {
  const name = videoOnly ? "영상만" : "영상+소리";
  Deno.test(`1440p 라이브 구간이 고른 장에서 시작해 고른 데서 끝나는 mp4 로 나온다 (${name})`, async () => {
    const saved = await saveLive({ start: 2999, end: 3005, videoOnly });
    assertAlmostEquals(saved.mediaStart, 2999, 1e-6);
    assertAlmostEquals(saved.mediaEnd, 3005, 1e-6);

    const { frames, lengths, end } = readVideo(saved.bytes);
    // 조각 경계(2998초)부터 담기고, 앞 60장은 편집 목록이 가린다.
    frames.forEach((frame, i) => {
      assertEquals(frame.number, 2998 * 60 + i);
      assertEquals(frame.head, 0x82);
      assertAlmostEquals(frame.at, i / 60 - 1, 1e-6);
    });
    assertEquals(new Set(lengths), new Set([1500]));
    assertAlmostEquals(end, 6, 1e-6);

    // 받아둔 조각은 옮겨 담은 채로 남아, 다시 눌러도 새로 받지 않는다.
    const again = await saveLive({ start: 2999, end: 3005, videoOnly, store: saved.store });
    assertEquals(again.seen, []);
    assertEquals(again.bytes, saved.bytes);
  });
}

Deno.test("일부 조각의 시각이 ms 로만 적혀 있어도 이음매에서 끊기거나 밀리지 않는다", async () => {
  // 3000초 조각부터 장의 자리가 0.4ms 옮겨졌다. 그 조각은 ms 그대로, 앞 조각은 정확한 시각으로 옮겨진다.
  const msOf = (n) => Math.round((n * 1000) / 60 + (n >= 3000 * 60 ? 0.4 : 0));
  const saved = await saveLive({ start: 2998, end: 3012, msOf });
  const { frames } = readVideo(saved.bytes);
  assertEquals(frames.length, 14 * 60);
  frames.forEach((frame, i) => assertAlmostEquals(frame.at, i / 60, 1e-3, `${i}번째 장`));
});

Deno.test("WebM 조각이 반올림돼 0.33ms 늦어도 경계의 첫 장을 저장한다", async () => {
  useTransport({ bytes: async (url) => {
    const sq = Number(new URL(url).searchParams.get("sq"));
    return webmSegment({
      first: 1 + sq * 120,
      msOf: (n) => Math.round(n * 1000 / 60 + (sq ? 0.4 : 0)),
    });
  } });
  try {
    const [format] = readFormats(answer(live(308, VP9, 1440))).video;
    const saved = await downloadTrack({ format, kind: "video", start: 121 / 60, end: 3 });
    const { frames } = readVideo(new Uint8Array(await saved.file.arrayBuffer()));
    assertEquals(frames[0].number, 121);
    assertAlmostEquals(saved.mediaStart, 121 / 60, 0.001);
  } finally {
    useTransport(directTransport());
  }
});
