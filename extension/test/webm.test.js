// WebM(VP9 영상·Opus 소리)을 받으면서 mp4 로 옮겨 담는지, 라이브와 일반 영상 모두에서 확인한다.
//
// 라이브 조각은 유튜브의 것과 같은 모양으로 짓는다(2026-12-25 실측): Segment·Cluster 의 크기는
// "모름"이고, 시각은 ms 로 반올림돼 있고, 마지막 장만 BlockGroup 인데 길이가 장보다 먼저 온다.
import { assert, assertAlmostEquals, assertEquals, assertThrows } from "jsr:@std/assert@1";

import { downloadSection } from "../src/download.js";
import { readFormats } from "../src/innertube.js";
import { readIndex } from "../src/mp4index.js";
import { concat, findPath, listBoxes, mediaTimescaleOf, readSamples, splitLiveSegment } from "../src/mp4mux.js";
import { directTransport, useTransport } from "../src/net.js";
import { openMemory } from "../src/store.js";
import { liveWebmToMp4 } from "../src/webm.js";
import { liveSegment } from "./live-fixture.js";
import { answer, big, block, ebml, openEbml, OPUS_HEAD, picture, readTracks, webmFile, webmTrack } from "./media-fixture.js";

const RATES = [24000 / 1001, 24, 25, 30000 / 1001, 30, 48, 50, 60000 / 1001, 60];
const WHY = "WebM 조각을 읽지 못했습니다";
const text = (value) => new TextEncoder().encode(value);
const hex = (bytes) => [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("");

/**
 * `first` 번째 장부터 `count` 장을 담은 라이브 WebM 조각.
 * @param msOf 몇 번째 장의 시각(ms). 유튜브처럼 반올림한 값이다.
 */
function webmSegment({
  fps = 60, first = 0, count = 120, msOf = (n) => Math.round((n * 1000) / fps), frameNs = Math.floor(1e9 / fps),
  profile = 0, flags = 0, grouped = true, beforeTime = [], ...track
}) {
  const at = msOf(first);
  const frames = Array.from({ length: count }, (_, i) => first + i);
  const blocks = frames.map((n, i) => {
    const body = picture(n, { profile, sync: !i });
    if (!grouped || i < count - 1) return ebml(0xa3, block(msOf(n) - at, (i ? 0 : 0x80) | flags, body));
    return ebml(0xa0, ebml(0x9b, big(msOf(n + 1) - msOf(n), 1)), ebml(0xfb, [0xef]), ebml(0xa1, block(msOf(n) - at, 0, body)));
  });
  return concat([
    ebml(0x1a45dfa3, ebml(0x4282, text("webm"))),
    openEbml(0x18538067),
    ebml(0x1254c367, ebml(0x7373, [])),
    ebml(0x1549a966, ebml(0x2ad7b1, big(1000000, 3))),
    webmTrack({ kind: "vp9", frameNs, width: 2560, height: 1440, ...track }),
    openEbml(0x1f43b675),
    ...beforeTime,
    ebml(0xe7, big(at, 8)),
    ...blocks,
  ]);
}

function convert(options) {
  const { init, media } = splitLiveSegment(liveWebmToMp4(webmSegment(options)));
  return { init, media, ...readSamples(media) };
}

/** 코덱 설명 한 칸(stsd 의 첫 항목). `boxes` 는 그 안에 든 상자들의 내용이다. */
function readEntry(init, fixed) {
  const { start } = findPath(init, ["moov", "trak", "mdia", "minf", "stbl", "stsd"]);
  const [entry] = listBoxes(init, start + 16);
  const boxes = listBoxes(init, entry.start + fixed, entry.end)
    .map((box) => [box.type, hex(init.subarray(box.start + 8, box.end))]);
  return { type: entry.type, boxes: Object.fromEntries(boxes), at: entry.start };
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
    assertEquals([...media.subarray(sample.at, sample.at + sample.size)], picture(179906 + i, { sync: !i }));
  });
});

Deno.test("어떤 주사율이든 10시간 뒤에도 시각이 밀리지 않고 다음 조각과 맞닿는다", () => {
  for (const fps of RATES) {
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

Deno.test("정확한 간격 위에 있지 않은 시각은 짐작하지 않고 적힌 ms 를 그대로 쓴다", () => {
  const drift = (n) => Math.round((n * 1000) / 60) + (n > 5 ? 4 : 0);
  const { samples } = convert({ count: 12, msOf: drift });
  samples.forEach((sample, n) => {
    assertEquals(sample.dts, n > 5 ? drift(n) * 90 : n * 1500);
    // 어느 쪽이든 적힌 시각에서 반올림 폭 넘게 벗어나지 않는다.
    assertAlmostEquals(sample.dts / 90, drift(n), 1.01);
  });
});

Deno.test("마지막 장의 길이가 따로 없으면 한 장 길이로 본다", () => {
  const { samples } = convert({ count: 30, grouped: false });
  assertEquals(samples.at(-1).duration, 1500);
});

Deno.test("코덱 설명이 ffmpeg 가 같은 영상에 적는 것과 같다", () => {
  const { init } = convert({});
  const { type, boxes, at } = readEntry(init, 86);
  assertEquals(type, "vp09");
  assertEquals(hex(init.subarray(at + 32, at + 36)), "0a0005a0"); // 2560×1440
  // 같은 조각을 `ffmpeg -c copy` 로 옮긴 파일에서 읽은 값: profile 0, level 5.0, 8비트 4:2:0, BT.709
  assertEquals(boxes, { vpcC: "01000000" + "00328201010100" + "00", colr: "6e636c78" + "000100010001" + "00" });
});

/** HDR 을 만든 화면의 색과 밝기, 그리고 가장 밝은 곳(maxLight·maxAverage). */
const float = (value) => {
  const bytes = new Uint8Array(4);
  new DataView(bytes.buffer).setFloat32(0, value);
  return bytes;
};
const LIGHT = [
  ebml(0x55bc, big(1000, 2)), ebml(0x55bd, big(400, 2)),
  // 빨강·초록·파랑·흰색의 (x, y), 최대·최소 밝기
  ebml(0x55d0, ...[0.68, 0.32, 0.26498, 0.69, 0.15, 0.06, 0.3127, 0.329, 1000, 0.005].map((value, i) => ebml(0x55d1 + i, float(value)))),
];
const LIGHT_BOXES = {
  mdcv: "33c186c4" + "1d4c0bb8" + "84d03e80" + "3d134042" + "00989680" + "00000032",
  clli: "03e80190",
};

Deno.test("HDR 은 10비트·색·밝기 정보를 잃지 않는다", () => {
  // 유튜브 HDR 라이브의 mp4 조각에서 읽은 값과 같다(HLG = 18, PQ = 16).
  for (const [transfer, code] of [[18, "12"], [16, "10"]]) {
    const colour = [9, 1, transfer, 9];
    const live = convert({ profile: 2, colour, light: LIGHT });
    const { bytes, format } = webmFile({ profile: 2, colour, light: LIGHT, fps: 60, setup: [1, 1, 2, 2, 1, 40, 3, 1, 10, 4, 1, 1] });
    for (const init of [live.init, openIndex({ bytes, format }).index.init]) {
      const { boxes } = readEntry(init, 86);
      assertEquals(boxes.colr, "6e636c78" + `000900${code}0009` + "00");
      assertEquals(boxes.vpcC.slice(0, 10), "01000000" + "02");
      assertEquals(boxes.vpcC.slice(12), "a2" + `09${code}09` + "0000");
      assertEquals({ mdcv: boxes.mdcv, clli: boxes.clli }, LIGHT_BOXES);
    }
  }
});

Deno.test("360° 영상은 초기 방향과 생략된 전체 화면 경계를 보존한다", () => {
  const sphere = (projection) => [
    ebml(0x53b8, [1]),
    ebml(0x7670, ebml(0x7671, [projection]), ebml(0x7673, float(-90.5)),
      ebml(0x7674, float(22.25)), ebml(0x7675, float(-0.5))),
  ];
  for (const kind of [1, 2, 3]) {
    const track = { sphere: sphere(kind) };
    for (const init of [openIndex(webmFile(track)).index.init, convert(track).init]) {
      const { boxes } = readEntry(init, 86);
      if (kind === 1) {
        assertEquals(boxes.st3d, "0000000002");
        assert(boxes.sv3d.includes(hex(text("prhd")) + "00000000ffa5800000164000ffff8000"));
        assert(boxes.sv3d.endsWith(hex(text("equi")) + "00".repeat(20)));
      } else {
        assertEquals(boxes.sv3d, undefined);
      }
    }
  }
});

Deno.test("360° 영상은 펼치는 법을 그대로 옮긴다", () => {
  const shape = Array.from({ length: 40 }, (_, i) => i);
  for (const [stereo, eyes] of [[0, "00"], [1, "02"], [3, "01"]]) {
    for (const [projection, name] of [[1, "equi"], [2, "cbmp"], [3, "mshp"]]) {
      const { index: { init } } = openIndex(webmFile({
        sphere: [ebml(0x53b8, [stereo]), ebml(0x7670, ebml(0x7671, [projection]), ebml(0x7672, shape))],
      }));
      const { boxes } = readEntry(init, 86);
      assertEquals(boxes.st3d, "00000000" + eyes);
      assert(boxes.sv3d.endsWith(hex(text(name)) + hex(shape)), boxes.sv3d);
    }
  }
  // 평범한 영상에는 붙이지 않는다.
  assertEquals(Object.keys(readEntry(openIndex(webmFile({})).index.init, 86).boxes), ["vpcC", "colr"]);
});

Deno.test("Opus 는 채널 배치를 그대로 옮기고, 앞에서 버릴 길이는 편집 목록에만 적는다", () => {
  // 설명(PreSkip)에도 적으면 크롬이 두 번 버리거나 소리를 몇 초 늦춘다(실측).
  const cases = [
    [OPUS_HEAD(2), "00" + "02" + "0000" + "0000bb80" + "0000" + "00"],
    // 4채널(앰비소닉) — 스피커 배치표가 뒤에 붙는다
    [OPUS_HEAD(4, [2, 2, 0, 1, 2, 3]), "00" + "04" + "0000" + "0000bb80" + "0000" + "01" + "020200010203"],
  ];
  for (const [setup, dOps] of cases) {
    const { index: { init } } = openIndex(webmFile({ kind: "opus", count: 100, per: 50, setup }));
    const { type, boxes } = readEntry(init, 36);
    assertEquals([type, boxes], ["Opus", { dOps }]);
    assertEquals(mediaTimescaleOf(init), 48000);
    const elst = findPath(init, ["moov", "trak", "edts", "elst"]);
    assertEquals(new DataView(init.buffer, init.byteOffset).getUint32(elst.start + 20), 312);
  }
});

Deno.test("모르는 모양은 추측하지 않고 이유를 말한다", () => {
  const good = webmSegment({ count: 5 });
  const huge = concat([good, new Uint8Array([0xa3, 0x08, 0x7f, 0xff, 0xff, 0xff])]);
  const cases = {
    "빈 것": new Uint8Array(),
    "WebM 이 아닌 것": new Uint8Array(64),
    "장 가운데서 잘린 것": good.subarray(0, good.length - 2),
    "크기가 조각을 벗어난 것": huge,
    "크기를 모르는 장": concat([good, new Uint8Array([0xa3]), openEbml(0x81).subarray(1), new Uint8Array([0x81, 0, 0, 0, 1])]),
    "설명 없는 소리": webmSegment({ codec: "A_OPUS" }),
    "다른 코덱": webmSegment({ codec: "V_AV1" }),
    "색을 줄이지 않은 VP9": webmSegment({ profile: 1 }),
    "여러 장을 묶은 블록": webmSegment({ flags: 0x02 }),
    "잠긴 트랙": webmSegment({ extra: [ebml(0x6d80, [])] }),
    "시각보다 먼저 온 장": webmSegment({ beforeTime: [ebml(0xa3, block(0, 0x80, picture(1)))] }),
    "시각이 거꾸로 가는 것": webmSegment({ count: 5, msOf: (n) => 100 - n * 10 }),
    "화면 크기가 없는 것": webmSegment({ width: 0 }),
  };
  for (const [name, bytes] of Object.entries(cases)) assertThrows(() => liveWebmToMp4(bytes), Error, WHY, name);
});

/** 바이트를 마구 망가뜨려 가며 `read` 에 넣는다. 받아들이거나 정해진 말로 거절해야 한다. */
function batter(good, headEnd, read) {
  let seed = 20261225;
  const random = (limit) => {
    seed = (Math.imul(seed, 1103515245) + 12345) >>> 0;
    return (seed >>> 8) % limit;
  };
  let refused = 0;
  for (let round = 0; round < 4000; round += 1) {
    const bytes = good.slice(0, round % 3 ? good.length : random(good.length));
    for (let hits = 0; hits <= round % 4; hits += 1) bytes[random(round % 2 ? headEnd : bytes.length)] = random(256);
    try {
      read(bytes);
    } catch (error) {
      assert(error.message.startsWith(WHY), `뜻밖의 오류: ${error.stack}`);
      refused += 1;
    }
  }
  return refused;
}

Deno.test("망가진 바이트에도 멈추거나 조각 밖을 읽지 않는다", () => {
  const good = webmSegment({ count: 12 });
  // 받아들였다면 담긴 장은 모두 받은 바이트 안에서 온 것이라 더 커질 수 없다.
  const sizeOf = (media) => readSamples(media).samples.reduce((sum, sample) => sum + sample.size, 0);
  const refused = batter(good, good.length - 12 * 20, (bytes) => {
    assert(sizeOf(splitLiveSegment(liveWebmToMp4(bytes)).media) < good.length);
  });
  assert(refused > 1000, `거의 다 받아들였다(${refused})`);

  for (const file of [webmFile({ count: 60, per: 20 }), webmFile({ kind: "opus", count: 90, per: 30 })]) {
    const { format, index } = openIndex(file);
    const [segment] = index.segments;
    const head = file.bytes.slice(0, format.indexRange.end + 1);
    assert(batter(head, head.length, (bytes) => {
      // 받아들인 색인은 앞에서 뒤로 이어진다.
      const { segments } = readIndex(format, bytes);
      segments.forEach(({ start, end, duration }) => assert(end > start && duration > 0));
    }) > 1000);
    const part = file.bytes.slice(segment.start, segment.end + 1);
    assert(batter(part, 40, (bytes) => assert(sizeOf(index.toMp4(bytes, segment)) < part.length)) > 1000);
  }
});

// --- 일반 영상 ---

/** 파일의 앞머리를 읽어, 고를 수 있는 포맷과 색인을 준다. */
function openIndex({ bytes, format: given }) {
  const { video, audio } = readFormats(answer([{ ...given, url: "u" }]));
  const [format] = [...video, ...audio];
  return { format, index: readIndex(format, bytes.slice(0, format.indexRange.end + 1)) };
}

/** 모든 조각을 옮겨 담아 샘플을 한 줄로 늘어놓는다. */
function readAll({ bytes }, { segments, toMp4, init }) {
  const scale = mediaTimescaleOf(init);
  return segments.flatMap((segment) => {
    const media = toMp4(bytes.subarray(segment.start, segment.end + 1), segment);
    const { samples } = readSamples(media);
    assertAlmostEquals(samples[0].dts / scale, segment.time, 1e-9);
    // 파일의 전체 길이는 ms 로 적혀 있어, 마지막 조각의 길이는 색인만 봐서는 1ms 안쪽까지만 안다.
    const end = segment === segments.at(-1) ? 1.01e-3 : 1e-9;
    assertAlmostEquals(samples.reduce((sum, { duration }) => sum + duration, 0) / scale, segment.duration, end);
    return samples.map((sample) => ({
      at: sample.dts / scale, until: (sample.dts + sample.duration) / scale, sync: sample.sync,
      body: [...media.subarray(sample.at, sample.at + sample.size)],
    }));
  });
}

Deno.test("일반 영상은 색인대로 빈틈없이 나뉘고, 어떤 주사율에서도 장의 시각이 정확하다", () => {
  for (const fps of RATES) {
    const file = webmFile({ fps, count: 700, per: 250 });
    const { index } = openIndex(file);
    index.segments.forEach(({ start }, i) => assertEquals(start, i ? index.segments[i - 1].end + 1 : start));
    assertEquals(index.segments.at(-1).end, file.bytes.length - 1);
    const samples = readAll(file, index);
    samples.forEach((sample, n) => {
      assertAlmostEquals(sample.at, n / fps, 1e-9, `${fps}fps ${n}번째 장`);
      assertAlmostEquals(sample.until, (n + 1) / fps, 1e-9, `${fps}fps ${n}번째 장의 끝`);
      assertEquals(sample.sync, n % 250 === 0);
      assertEquals(sample.body, picture(n, { sync: n % 250 === 0 }));
    });
    assertEquals(samples.length, 700);
  }
});

Deno.test("Opus 의 꾸러미는 정확히 20ms 씩이고, 마지막에서 버릴 만큼은 뺀다", () => {
  const file = webmFile({ kind: "opus", count: 130, per: 50, discard: 13_500_000 });
  const samples = readAll(file, openIndex(file).index);
  assertEquals(samples.length, 130);
  samples.forEach(({ at, until, sync }, n) => {
    assert(sync);
    assertAlmostEquals(at, n * 0.02, 1e-9);
    assertAlmostEquals(until, n === 129 ? 2.6 - 0.0135 : (n + 1) * 0.02, 1e-9);
  });
});

Deno.test("주사율이 고르지 않은 영상은 적힌 시각을 지킨다", () => {
  // 화면 녹화처럼 장 사이가 들쭉날쭉하다.
  const times = [0];
  for (let n = 1; n < 300; n += 1) times.push(times.at(-1) + 11 + ((n * 7919) % 53));
  const file = webmFile({ count: 300, per: 100, fps: 30, exact: (n) => times[n] ?? times.at(-1) + 1000 / 30 });
  readAll(file, openIndex(file).index).forEach(({ at }, n) => assertAlmostEquals(at * 1000, times[n], 1.011));
});

Deno.test("색인과 다른 조각이나 앞머리와 다른 영상은 담지 않는다", () => {
  const { bytes, ...file } = webmFile({ count: 90, per: 30 });
  const { format, index } = openIndex({ bytes, ...file });
  const [first, second] = index.segments;
  const partOf = (source, { start, end }) => source.subarray(start, end + 1);
  assertThrows(() => index.toMp4(partOf(bytes, second), first), Error, "색인과 다른 조각");
  assertThrows(() => index.toMp4(partOf(bytes, first).subarray(0, 60), first), Error, WHY);
  const hdr = webmFile({ count: 90, per: 30, profile: 2 });
  assertThrows(() => index.toMp4(partOf(hdr.bytes, openIndex(hdr).index.segments[0]), first), Error, "앞머리와 다른 VP9");
  // 색인이 없거나 다른 파일의 앞머리면 받기 전에 멈춘다.
  assertThrows(() => readIndex(format, bytes.slice(0, format.initRange.end + 1)), Error, WHY);
  assertThrows(() => readIndex(format, new Uint8Array(200)), Error, WHY);
});

// --- 라이브 받기 ---

const live = (itag, mimeType, height) => ({
  itag, mimeType, height, url: `https://r1.googlevideo.com/videoplayback?itag=${itag}`, targetDurationSec: 2,
  bitrate: 100000, qualityLabel: height ? `${height}p60` : undefined,
});

/** 2초 조각으로 나뉜 1440p60 라이브. `msOf` 로 장의 시각을 바꿀 수 있다. */
async function saveLive({ clips, videoOnly = false, store = openMemory(), ...segment }) {
  const seen = [];
  useTransport({
    bytes: (url) => {
      const { searchParams } = new URL(url);
      const sq = Number(searchParams.get("sq"));
      seen.push(`${searchParams.get("itag")}/${sq}`);
      return Promise.resolve(searchParams.get("itag") === "308"
        ? webmSegment({ first: sq * 120, ...segment })
        : liveSegment({ time: sq * 2, duration: 2, count: 100, timescale: 48000 }));
    },
  });
  try {
    const { video, audio } = readFormats(answer([
      live(308, 'video/webm; codecs="vp9"', 1440), live(140, 'audio/mp4; codecs="mp4a.40.2"'),
    ]));
    const result = await downloadSection({ videoFormat: video[0], audioFormat: videoOnly ? null : audio[0], clips, store });
    const bytes = new Uint8Array(await result.file.arrayBuffer());
    return { ...result, seen, store, bytes, video: readTracks(bytes)[0] };
  } finally {
    useTransport(directTransport());
  }
}

const range = (from, to) => Array.from({ length: to - from }, (_, i) => from + i);

for (const videoOnly of [false, true]) {
  const name = videoOnly ? "영상만" : "영상+소리";
  Deno.test(`1440p 라이브 구간이 고른 장에서 시작해 고른 데서 끝나는 mp4 로 나온다 (${name})`, async () => {
    const clips = [{ start: 2999, end: 3005 }];
    const saved = await saveLive({ clips, videoOnly });
    assertAlmostEquals(saved.mediaStart, 2999, 1e-6);
    assertAlmostEquals(saved.mediaEnd, 3005, 1e-6);

    // 조각 경계(2998초)부터 담기고, 앞 60장은 편집 목록이 가린다.
    const { samples, shown, edits } = saved.video;
    assertEquals(samples.map(({ number }) => number), range(2998 * 60, 3005 * 60));
    assertEquals(new Set(samples.map(({ length }) => length)), new Set([1500]));
    assertEquals(edits, [{ mediaTime: 90000, seconds: 6 }]);
    assertEquals(shown.map(({ number }) => number), range(2999 * 60, 3005 * 60));

    // 받아둔 조각은 옮겨 담은 채로 남아, 다시 눌러도 새로 받지 않는다.
    const again = await saveLive({ clips, videoOnly, store: saved.store });
    assertEquals(again.seen, []);
    assertEquals(again.bytes, saved.bytes);
  });
}

Deno.test("라이브도 여러 구간을 이어 붙인다", async () => {
  const { video, mediaSeconds } = await saveLive({ clips: [{ start: 3011, end: 3012.5 }, { start: 2999, end: 3001 }] });
  const seen = video.shown.filter(({ lasts }) => lasts > 1e-3);
  assertEquals(seen.map(({ number }) => number), [...range(2999 * 60, 3001 * 60), ...range(3011 * 60, 3012.5 * 60)]);
  seen.forEach(({ at }, i) => assertAlmostEquals(at, i / 60, 1e-3));
  assertAlmostEquals(mediaSeconds, 3.5, 1e-6);
});

Deno.test("일부 조각의 시각이 ms 로만 적혀 있어도 이음매에서 끊기거나 밀리지 않는다", async () => {
  // 3000초 조각부터 장의 자리가 3.4ms 옮겨졌다. 그 조각은 ms 그대로, 앞 조각은 정확한 시각으로 옮겨진다.
  // 이음매가 1ms 넘게 벌어지면 누락으로 보므로, 옮겨진 폭을 조각 하나에 걸쳐 조금씩 늘린다.
  const drift = (n) => Math.min(3.4, Math.max(0, (n - 3000 * 60) * 0.03));
  const msOf = (n) => Math.round((n * 1000) / 60 + drift(n));
  const { video: { shown } } = await saveLive({ clips: [{ start: 2998, end: 3012 }], msOf });
  assertEquals(shown.map(({ number }) => number), range(2998 * 60, 3012 * 60));
  shown.forEach(({ number, at }, i) => assertAlmostEquals(at * 1000, msOf(number) - msOf(2998 * 60), 1.02, `${i}번째 장`));
});

Deno.test("WebM 조각이 반올림돼 0.33ms 늦어도 경계의 첫 장을 저장한다", async () => {
  // 조각이 121번째 장에서 시작하는데 그 시각이 2016.67ms → 2017ms 로 적혔다. 고른 자리는 정확한 시각이다.
  useTransport({ bytes: (url) => {
    const sq = Number(new URL(url).searchParams.get("sq"));
    return Promise.resolve(webmSegment({ first: 1 + sq * 120, frameNs: 0 }));
  } });
  try {
    const [videoFormat] = readFormats(answer([live(308, 'video/webm; codecs="vp9"', 1440)])).video;
    const saved = await downloadSection({ videoFormat, start: 121 / 60, end: 3 });
    const [{ shown }] = readTracks(new Uint8Array(await saved.file.arrayBuffer()));
    assertEquals(shown[0].number, 121);
    assertAlmostEquals(saved.mediaStart, 121 / 60, 0.001);
  } finally {
    useTransport(directTransport());
  }
});
