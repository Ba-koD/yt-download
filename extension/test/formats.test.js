// 유튜브가 주는 포맷이 종류마다 빠짐없이 목록에 오르고, 이름·차례·번호가 헷갈리지 않는지 확인한다.
//   deno test --allow-read extension/test/
import { assert, assertEquals, assertRejects, assertThrows } from "jsr:@std/assert@1";

import { downloadSection, getFormats } from "../src/download.js";
import { formatLabel, readFormats } from "../src/innertube.js";
import { readIndex } from "../src/mp4index.js";
import { directTransport, useTransport } from "../src/net.js";
import { answer, bytesField, mp4File, readTracks, sabrServer, webmFile } from "./media-fixture.js";

/** 같은 번호의 변형을 가르는 표시. 유튜브처럼 짧은 protobuf 를 base64 로 적는다. */
const tagsOf = (pairs) => btoa(String.fromCharCode(...Object.entries(pairs)
  .flatMap(([name, value]) => bytesField(1, new Uint8Array([...bytesField(1, name), ...bytesField(2, value)])))))
  .replace(/\+/g, "-").replace(/\//g, "_");

const MESH = { vproj: "mesh" };
const ORIGINAL = { acont: "original", lang: "id" };
const DUBBED = { acont: "dubbed", lang: "ko" };
const AUTO = { acont: "dubbed-auto", lang: "en-US" };

/**
 * 실측한 종류(2026-12-25, 일반 영상 192편과 라이브 54개).
 * [번호, 형식, 코덱, 가로, 세로, 주사율, 유튜브가 붙인 이름, 비트율, 표시] → [나와야 할 이름, 부를 이름(번호와 다를 때)]
 */
const VIDEOS = [
  [[133, "mp4", "avc1.4D4015", 426, 240, 25, "240p", 285370], "240p H.264"],
  [[134, "mp4", "avc1.4D401E", 640, 360, 25, "360p", 642871], "360p H.264"],
  [[135, "mp4", "avc1.4D401E", 854, 480, 25, "480p", 1292189], "480p H.264"],
  [[136, "mp4", "avc1.4D401F", 1280, 720, 25, "720p", 2622918], "720p H.264"],
  [[137, "mp4", "avc1.640028", 1920, 1080, 25, "1080p", 4514532], "1080p H.264"],
  [[137, "mp4", "avc1.640028", 1920, 1080, 30, "1080s", 3417179, MESH], "1080s H.264 360°", "137-mesh"],
  [[160, "mp4", "avc1.4D400C", 256, 144, 25, "144p", 115642], "144p H.264"],
  [[298, "mp4", "avc1.4D4020", 1280, 720, 60, "720p60", 3504829], "720p60 H.264"],
  [[299, "mp4", "avc1.64002A", 1920, 1080, 60, "1080p60", 5889664], "1080p60 H.264"],
  [[242, "webm", "vp9", 426, 240, 25, "240p", 252460], "240p VP9"],
  [[243, "webm", "vp9", 640, 360, 25, "360p", 497684], "360p VP9"],
  [[244, "webm", "vp9", 854, 480, 25, "480p", 848559], "480p VP9 854×480"],
  [[247, "webm", "vp9", 1280, 720, 25, "720p", 1667657], "720p VP9"],
  [[248, "webm", "vp9", 1920, 1080, 25, "1080p", 2845748], "1080p VP9"],
  [[248, "webm", "vp9", 1920, 1080, 30, "1080p", 2928749, { sr: "1" }], "1080p VP9 초해상도", "248-sr"],
  [[271, "webm", "vp9", 2560, 1440, 25, "1440p", 9151237], "1440p VP9"],
  [[271, "webm", "vp9", 2048, 1152, 30, "1080s", 5399060, MESH], "1080s VP9 360°", "271-mesh"],
  [[278, "webm", "vp9", 256, 144, 25, "144p", 120310], "144p VP9 120kbps"],
  [[302, "webm", "vp9", 1280, 720, 60, "720p60", 3464320], "720p60 VP9"],
  [[303, "webm", "vp9", 1920, 1080, 60, "1080p60", 7193179], "1080p60 VP9"],
  [[308, "webm", "vp9", 2560, 1440, 60, "1440p60", 13591742], "1440p60 VP9"],
  [[313, "webm", "vp9", 3840, 2160, 25, "2160p", 18011300], "2160p VP9"],
  [[315, "webm", "vp9", 3840, 2160, 60, "2160p60", 26568143], "2160p60 VP9"],
  [[330, "webm", "vp9.2", 256, 144, 60, "144p60 HDR", 243995], "144p60 HDR VP9"],
  [[331, "webm", "vp9.2", 426, 240, 60, "240p60 HDR", 501439], "240p60 HDR VP9"],
  [[332, "webm", "vp9.2", 640, 360, 60, "360p60 HDR", 1060361], "360p60 HDR VP9"],
  [[333, "webm", "vp9.2", 854, 480, 60, "480p60 HDR", 1989514], "480p60 HDR VP9"],
  [[334, "webm", "vp9.2", 1280, 720, 60, "720p60 HDR", 4533197], "720p60 HDR VP9"],
  [[335, "webm", "vp9.2", 1920, 1080, 60, "1080p60 HDR", 7534084], "1080p60 HDR VP9"],
  [[336, "webm", "vp09.02.51.10.01.09.16.09.00", 2560, 1440, 60, "1440p60 HDR", 17128755], "1440p60 HDR VP9"],
  [[337, "webm", "vp9.2", 3840, 2160, 60, "2160p60 HDR", 30892627], "2160p60 HDR VP9"],
  [[356, "webm", "vp9", 1920, 1080, 25, "1080p Premium", 6000000], "1080p Premium VP9"],
  [[394, "mp4", "av01.0.00M.08", 256, 144, 30, "144p", 96552], "144p AV1"],
  [[395, "mp4", "av01.0.00M.08", 426, 240, 30, "240p", 151303], "240p AV1"],
  [[396, "mp4", "av01.0.01M.08", 640, 360, 30, "360p", 317950], "360p AV1"],
  [[397, "mp4", "av01.0.04M.08", 854, 480, 30, "480p", 565602], "480p AV1"],
  [[398, "mp4", "av01.0.05M.08", 1280, 720, 30, "720p", 1270525], "720p AV1"],
  [[399, "mp4", "av01.0.08M.08", 1920, 1080, 30, "1080p", 2057477], "1080p AV1"],
  [[400, "mp4", "av01.0.12M.08", 2560, 1440, 60, "1440p60", 10730014], "1440p60 AV1"],
  [[401, "mp4", "av01.0.13M.08", 3840, 2160, 60, "2160p60", 19988826], "2160p60 AV1"],
  [[571, "mp4", "av01.0.16M.08", 7680, 4320, 60, "4320p60", 40000000], "4320p60 AV1"],
  [[598, "webm", "vp9", 256, 144, 15, "144p", 42645], "144p VP9 43kbps"],
  [[694, "mp4", "av01.0.00M.10.0.110.09.16.09.0", 256, 144, 60, "144p60 HDR", 198915], "144p60 HDR AV1"],
  [[695, "mp4", "av01.0.01M.10.0.110.09.16.09.0", 426, 240, 60, "240p60 HDR", 420918], "240p60 HDR AV1"],
  [[696, "mp4", "av01.0.04M.10.0.110.09.16.09.0", 640, 360, 60, "360p60 HDR", 846346], "360p60 HDR AV1"],
  [[697, "mp4", "av01.0.05M.10.0.110.09.16.09.0", 854, 480, 60, "480p60 HDR", 1537154], "480p60 HDR AV1"],
  [[698, "mp4", "av01.0.08M.10.0.110.09.16.09.0", 1280, 720, 60, "720p60 HDR", 3789322], "720p60 HDR AV1"],
  [[699, "mp4", "av01.0.09M.10.0.110.09.16.09.0", 1920, 1080, 60, "1080p60 HDR", 6917762], "1080p60 HDR AV1"],
  [[700, "mp4", "av01.0.12M.10.0.110.09.16.09.0", 2560, 1440, 60, "1440p60 HDR", 15049876], "1440p60 HDR AV1"],
  [[701, "mp4", "av01.0.13M.10.0.110.09.16.09.0", 3840, 2160, 60, "2160p60 HDR", 26160357], "2160p60 HDR AV1"],
  [[702, "mp4", "av01.0.16M.10.0.110.09.16.09.0", 7680, 4320, 60, "4320p60 HDR", 60000000], "4320p60 HDR AV1"],
  // 유튜브가 "480p" 라고 부르는 1080×608
  [[779, "webm", "vp9", 1080, 608, 24, "480p", 667382], "480p VP9 1080×608 667kbps"],
  [[780, "webm", "vp9", 1080, 608, 24, "480p", 1023224], "480p VP9 1080×608 1023kbps"],
];
/** [번호, 형식, 코덱, 채널, 비트율, 표시] → 위와 같다 */
const AUDIOS = [
  [[139, "mp4", "mp4a.40.5", 2, 48880], "49kbps HE-AAC"],
  [[140, "mp4", "mp4a.40.2", 2, 130830, ORIGINAL], "131kbps AAC"],
  [[140, "mp4", "mp4a.40.2", 2, 130824, { ...ORIGINAL, drc: "1" }], "131kbps AAC 안정적인 볼륨", "140-drc"],
  [[140, "mp4", "mp4a.40.2", 2, 131799, DUBBED], "한국어 더빙 132kbps AAC", "140-ko.3"],
  [[140, "mp4", "mp4a.40.2", 2, 130719, AUTO], "영어(미국) 자동 더빙 131kbps AAC", "140-en-US.10"],
  [[141, "mp4", "mp4a.40.2", 2, 258000], "258kbps AAC"],
  [[249, "webm", "opus", 2, 48462, ORIGINAL], "48kbps Opus"],
  [[250, "webm", "opus", 2, 65000], "65kbps Opus"],
  [[251, "webm", "opus", 2, 127605, ORIGINAL], "128kbps Opus"],
  [[251, "webm", "opus", 2, 128455, { ...ORIGINAL, drc: "1" }], "128kbps Opus 안정적인 볼륨", "251-drc"],
  [[251, "webm", "opus", 2, 129000, { ...ORIGINAL, vb: "1" }], "129kbps Opus 음성 품질 개선", "251-vb"],
  [[251, "webm", "opus", 2, 147633, DUBBED], "한국어 더빙 148kbps Opus", "251-ko.3"],
  [[256, "mp4", "mp4a.40.5", 6, 196292], "196kbps HE-AAC 5.1"],
  [[258, "mp4", "mp4a.40.2", 6, 389400], "389kbps AAC 5.1"],
  [[328, "mp4", "ec-3", 6, 384688], "385kbps E-AC-3 5.1"],
  [[338, "webm", "opus", 4, 296898], "297kbps Opus 4채널"],
  [[380, "mp4", "ac-3", 6, 384686], "385kbps AC-3 5.1"],
  [[599, "mp4", "mp4a.40.5", 2, 34858], "35kbps HE-AAC"],
  [[600, "webm", "opus", 2, 56756], "57kbps Opus"],
  [[774, "webm", "opus", 2, 282000], "282kbps Opus"],
];

const INDEXED = { initRange: { start: "0", end: "1" }, indexRange: { start: "2", end: "3" }, contentLength: "9", url: "u" };
const LIVE = { targetDurationSec: 5, url: "u" };

function videoOf([itag, form, codec, width, height, fps, qualityLabel, bitrate, tags]) {
  return { itag, mimeType: `video/${form}; codecs="${codec}"`, width, height, fps, qualityLabel, bitrate, xtags: tags && tagsOf(tags) };
}
function audioOf([itag, form, codec, audioChannels, bitrate, tags]) {
  const track = tags?.acont && { id: { ko: "ko.3", id: "id.4", "en-US": "en-US.10" }[tags.lang], displayName: tags.lang,
    // 자동 더빙이 기본으로 오기도 한다(실측). 원본인지는 표시로만 알 수 있다.
    audioIsDefault: tags.acont === "dubbed-auto" };
  return { itag, mimeType: `audio/${form}; codecs="${codec}"`, audioChannels, bitrate, xtags: tags && tagsOf(tags), audioTrack: track };
}

for (const [name, how] of [["일반 영상", INDEXED], ["라이브", LIVE]]) {
  Deno.test(`${name}: 유튜브가 주는 포맷은 종류마다 하나도 빠지지 않고 제 이름으로 오른다`, () => {
    // 받은 차례에 기대지 않는지도 보려고 거꾸로도 넣는다.
    for (const turn of [(list) => list, (list) => list.toReversed()]) {
      const given = turn([...VIDEOS.map(([row]) => videoOf(row)), ...AUDIOS.map(([row]) => audioOf(row))]);
      const { video, audio } = readFormats(answer(given.map((format) => ({ ...format, ...how }))));
      const named = (list) => Object.fromEntries(list.map((format) => [format.id, formatLabel(format)]));
      const wanted = (rows) => Object.fromEntries(rows.map(([[itag], label, id]) => [id ?? String(itag), label]));
      assertEquals(named(video), wanted(VIDEOS));
      assertEquals(named(audio), wanted(AUDIOS));
      for (const list of [video, audio]) assertEquals(new Set(list.map(formatLabel)).size, list.length, "이름이 겹친다");
    }
  });
}

Deno.test("큰 화질부터 서고, 기본으로 고르는 것은 어디서나 보이고 들리는 원본이다", () => {
  const list = (rows, of) => rows.map((row) => ({ ...of(row), ...INDEXED }));
  const { video, audio } = readFormats(answer([
    ...list(VIDEOS.map(([row]) => row), videoOf), ...list(AUDIOS.map(([row]) => row), audioOf),
  ].toReversed()));
  const heights = video.map(({ height }) => height);
  assertEquals(heights, heights.toSorted((a, b) => b - a));
  const at = (height) => video.filter((format) => format.height === height).map(({ id }) => id);
  // HDR 은 뒤로, 주사율이 높은 것부터, H.264 → AV1 → VP9, 표시 없는 것부터
  assertEquals(at(2160), ["401", "315", "313", "701", "337"]);
  assertEquals(at(1080), ["299", "303", "137-mesh", "399", "248-sr", "137", "356", "248", "699", "335"]);

  assertEquals(audio[0].id, "141");
  assertEquals(audio.filter(({ dub }) => dub).map(({ id }) => id), ["140-ko.3", "251-ko.3", "140-en-US.10"]);
  assert(audio.slice(-3).every(({ dub }) => dub), "더빙이 원본보다 앞에 선다");
  const plain = audio.filter(({ dub, marks }) => !dub && !marks.length);
  assertEquals(audio.slice(0, plain.length), plain, "가공한 소리가 원본보다 앞에 선다");
  const surround = plain.map(({ channels }) => channels > 2);
  assertEquals(surround, surround.toSorted(), "5.1 이 스테레오보다 앞에 선다");
});

Deno.test("원본인지는 유튜브의 '기본' 표시가 아니라 소리에 적힌 종류로 가린다", () => {
  const track = (id, audioIsDefault) => ({ id, displayName: "?", audioIsDefault });
  const base = { mimeType: 'audio/mp4; codecs="mp4a.40.2"', bitrate: 128000, audioChannels: 2, ...INDEXED };
  const { audio } = readFormats(answer([
    { ...base, itag: 140, xtags: tagsOf(AUTO), audioTrack: track("en-US.10", true) },
    { ...base, itag: 140, xtags: tagsOf({ acont: "descriptive", lang: "ko" }), audioTrack: track("ko.2", false) },
    { ...base, itag: 140, xtags: tagsOf(ORIGINAL), audioTrack: track("id.4", false) },
  ]));
  assertEquals(audio.map(({ id }) => id), ["140", "140-ko.2", "140-en-US.10"]);
  assertEquals(audio.map(formatLabel), [
    "128kbps AAC", "한국어 화면 해설 128kbps AAC", "영어(미국) 자동 더빙 128kbps AAC",
  ]);
  // 종류가 적혀 있지 않으면 유튜브의 말을 믿는다.
  const old = readFormats(answer([
    { ...base, itag: 140, audioTrack: track("ja.3", false) }, { ...base, itag: 140, audioTrack: track("ko.4", true) },
  ]));
  assertEquals(old.audio.map(({ id }) => id), ["140", "140-ja.3"]);
});

Deno.test("읽을 줄 모르는 표시가 와도 목록을 잃지 않고 원본과 섞지 않는다", () => {
  const base = videoOf(VIDEOS[4][0]);
  for (const xtags of ["%", "!!", "CggKAmFi", "AAAA", tagsOf({ "새로운-것": "x" })]) {
    const { video } = readFormats(answer([{ ...base, ...INDEXED, xtags }, { ...base, ...INDEXED }]));
    assertEquals(video.length, 2, xtags);
    assertEquals(video[0].id, "137", xtags);
    assert(/^[\w.-]+$/.test(video[1].id) && video[1].id !== "137", video[1].id);
  }
});

Deno.test("받을 수 없는 것만 뺀다", () => {
  const video = videoOf(VIDEOS[4][0]);
  const refused = {
    "자막(386·387·406)": { itag: 386, mimeType: 'text/mp4; codecs="unknown"', ...LIVE },
    "주소도 SABR 도 없는 것": { ...video, ...INDEXED, url: undefined },
    "색인도 조각 번호도 없는 것": { ...video, url: "u" },
    "잠긴 것(DRM)": { ...video, ...INDEXED, drmFamilies: ["WIDEVINE"] },
    "모르는 WebM 코덱": { ...video, ...INDEXED, mimeType: 'video/webm; codecs="vp8"' },
    "색을 줄이지 않은 VP9": { ...video, ...INDEXED, mimeType: 'video/webm; codecs="vp09.01.40.08"' },
  };
  for (const [name, format] of Object.entries(refused)) {
    const { video: kept, audio } = readFormats(answer([format]));
    assertEquals([kept, audio], [[], []], name);
  }
});

// --- 어디에 묻는가 ---

/** 클라이언트마다 다른 답을 주는 가짜 InnerTube. 표에 없는 클라이언트에는 오류를 준다. */
async function ask(table, { cookie, client, page } = {}) {
  const asked = [];
  useTransport({
    json: (url, init) => {
      const body = JSON.parse(init.body);
      const { clientName } = body.context.client;
      asked.push({ clientName, url, headers: init.headers, sts: body.playbackContext?.contentPlaybackContext?.signatureTimestamp });
      const given = table[clientName];
      return given ? Promise.resolve(structuredClone(given)) : Promise.reject(new Error("요청 실패 (HTTP 400)"));
    },
    text: () => Promise.resolve(""),
  });
  if (cookie) globalThis.document = { cookie };
  try {
    const formats = await getFormats("v1", {
      session: () => Promise.resolve({ sts: 20690, visitor: "VISITOR" }),
      unlock: (urls) => Promise.resolve(urls),
      mint: (binding) => Promise.resolve(btoa(binding)),
      ...page,
    }, client);
    return { ...formats, asked, names: asked.map(({ clientName }) => clientName) };
  } finally {
    delete globalThis.document;
    useTransport(directTransport());
  }
}

const some = (kinds, how) => kinds.map((itag) => {
  const row = VIDEOS.find(([[one]]) => one === itag)?.[0];
  const format = row ? videoOf(row) : audioOf(AUDIOS.find(([[one]]) => one === itag)[0].slice(0, 5));
  return { ...format, ...how, url: how.url && `https://r1.googlevideo.com/v?c=${how.c ?? "ANDROID"}&itag=${itag}` };
});
const ids = (list) => list.map(({ id }) => id);

Deno.test("재생 불가 사유가 명시된 경우에만 처리 중과 회원 전용을 구별한다", () => {
  const processing = "처리 중";
  const members = "회원 전용";
  for (const [text, notice] of [
    ["동영상을 처리 중입니다.", processing],
    ["동영상을 처리하고 있습니다.", processing],
    ["We're processing this video.", processing],
    ["This video is still being processed.", processing],
    ["This live stream recording is being processed. Please check back later.", processing],
    ["This live stream is still being processed.", processing],
    ["회원 전용 동영상입니다.", members],
    ["멤버십 전용 콘텐츠입니다.", members],
    ["Members-only video", members],
    ["Join this channel to get access to members-only content.", members],
  ]) {
    // 같은 안내가 재생 상태, 오류 제목, 여러 조각으로 나뉜 부제에 올 수 있다.
    const screen = (renderer) => ({ errorScreen: { playerErrorMessageRenderer: renderer } });
    for (const fields of [
      { reason: text },
      screen({ reason: { simpleText: text } }),
      screen({ subreason: { runs: [{ text: text.slice(0, 3) }, { text: text.slice(3) }] } }),
    ]) {
      const playabilityStatus = { status: "UNPLAYABLE", ...fields };
      const error = assertThrows(() => readFormats({ playabilityStatus }), Error, notice);
      assertEquals(error.playbackNotice, error.message, text);
      assert(error.message.includes(notice === members ? "계정" : "새로고침"), text);
    }
  }
  for (const reason of [undefined, "HTTP 403", "방송이 종료되었습니다", "This live stream has ended.", "로그인이 필요합니다"]) {
    const playabilityStatus = { status: "LOGIN_REQUIRED", reason };
    const error = assertThrows(() => readFormats({ playabilityStatus }), Error, "재생할 수 없는 영상");
    assertEquals(error.playbackNotice, undefined);
    assert(!/처리 중|회원 전용/.test(error.message), error.message);
  }
});

Deno.test("받을 수 있는 목록이 있으면 앞선 재생 불가 안내를 버리고, 전부 실패하면 구체적인 사유를 남긴다", async () => {
  const blocked = { playabilityStatus: { status: "UNPLAYABLE", reason: "동영상을 처리 중입니다" } };
  const generic = { playabilityStatus: { status: "LOGIN_REQUIRED", reason: "Sign in" } };
  for (const last of [generic, undefined]) {
    const error = await assertRejects(() => ask({ WEB: blocked, ANDROID_VR: last }), Error, "처리 중");
    assertEquals(error.playbackNotice, error.message);
  }
  const ok = answer(some([299, 140], INDEXED));
  ok.playabilityStatus.reason = "Members-only video";
  for (const client of ["WEB", "ANDROID_VR"]) {
    const result = await ask({ TVHTML5_SIMPLY: blocked, [client]: ok });
    assertEquals(ids(result.video), ["299"]);
    assertEquals(result.playbackNotice, undefined);
  }
});

Deno.test("종료 신호와 조각 번호가 함께 있는 방송에만 다시보기 전환 가능성을 표시한다", () => {
  const endTimestamp = "2026-12-24T03:00:00Z";
  for (const [details, broadcast, expected] of [
    [{}, {}, false],
    [{ isLiveContent: true }, { isLiveNow: false }, false],
    [{ isLive: true }, { endTimestamp }, false],
    [{ isPostLiveDvr: true }, { isLiveNow: true }, false],
    [{ isPostLiveDvr: true }, {}, true],
    [{}, { endTimestamp }, true],
  ]) {
    for (const how of [LIVE, INDEXED]) {
      const main = answer(some([299, 140], how));
      main.videoDetails = details;
      main.microformat = { playerMicroformatRenderer: { liveBroadcastDetails: broadcast } };
      const extra = answer(some([308, 251], how === LIVE ? INDEXED : LIVE));
      const list = readFormats(main, [extra]);
      assertEquals(list.postLive, how === LIVE && expected, JSON.stringify({ details, broadcast, how }));
      assertEquals(list.playbackNotice, undefined);
    }
  }
});

Deno.test("방송 종료 직후 라이브 조각과 다시보기 색인을 섞지 않는다", () => {
  for (const [first, second] of [[LIVE, INDEXED], [INDEXED, LIVE]]) {
    const main = answer(some([299, 140], first));
    const extra = answer([...some([308, 251], second), ...some([303, 249], first)]);
    const found = readFormats(main, [extra]);
    assertEquals([ids(found.video), ids(found.audio)], [["299", "303"], ["140", "249"]]);
    const fallback = readFormats(answer(some([140], first)), [answer(some([308, 251], second))]);
    assertEquals([ids(fallback.video), ids(fallback.audio)], [["308"], ["251"]]);
  }
});

Deno.test("첫 클라이언트가 라이브의 화질을 빼고 알려주면 다른 클라이언트의 것을 보탠다", async () => {
  const first = answer(some([299, 140], LIVE));
  const all = answer(some([337, 308, 299, 303, 251, 140], LIVE));
  const found = await ask({ TVHTML5_SIMPLY: first, ANDROID: all, IOS: first });
  assertEquals(found.names, ["TVHTML5_SIMPLY", "ANDROID", "IOS"]);
  assertEquals([ids(found.video), ids(found.audio)], [["337", "308", "299", "303"], ["140", "251"]]);
  // 유튜브에만, 로그인 증명 없이 묻는다.
  const login = await ask({ TVHTML5_SIMPLY: first, ANDROID: all }, { cookie: "SAPISID=abc" });
  for (const { url, headers } of [...found.asked, ...login.asked]) {
    assertEquals(new URL(url).origin, "https://www.youtube.com");
    assertEquals(Object.keys(headers).sort(), ["Content-Type", "X-Goog-Visitor-Id"]);
  }
  // 한쪽이 모자라거나 막혀도 다른 쪽의 것을 놓치지 않는다.
  for (const others of [{ IOS: all }, { ANDROID: first, IOS: all }, { ANDROID: answer([]), IOS: all }, { ANDROID: all, IOS: answer([]) }]) {
    assertEquals(ids((await ask({ TVHTML5_SIMPLY: first, ...others })).video), ids(found.video));
  }
  // 끝내 못 얻어도 받을 수 있는 화질은 그대로 보여준다.
  assertEquals(ids((await ask({ TVHTML5_SIMPLY: first })).video), ["299"]);
});

Deno.test("라이브를 SABR 로만 주면 주소를 주는 클라이언트의 것을 쓴다", async () => {
  const bare = answer(some([299, 140], { ...LIVE, url: null }), "https://r1.googlevideo.com/sabr?c=TVHTML5_SIMPLY");
  const found = await ask({ TVHTML5_SIMPLY: bare, ANDROID: answer(some([308, 299, 140], LIVE)) });
  assertEquals([ids(found.video), ids(found.audio)], [["308", "299"], ["140"]]);
  for (const format of [...found.video, ...found.audio]) assert(format.url && !format.sabr, format.id);
});

Deno.test("일반 영상이면 WEB 에, 로그인했으면 유튜브 뮤직에도 물어 없던 포맷만 보탠다", async () => {
  const main = answer(some([137, 248, 140, 251], { ...INDEXED, c: "TVHTML5_SIMPLY" }));
  const web = answer(some([137, 356, 338, 140], { ...INDEXED, url: null }), "https://r2.googlevideo.com/sabr?c=WEB&n=1");
  const music = answer(some([141, 774, 140], { ...INDEXED, url: null }), "https://r3.googlevideo.com/sabr?c=WEB_REMIX&n=2");
  const table = { TVHTML5_SIMPLY: main, WEB: web, WEB_REMIX: music };

  const guest = await ask(table);
  assertEquals(guest.names, ["TVHTML5_SIMPLY", "WEB"]);
  assertEquals([ids(guest.video), ids(guest.audio)], [["137", "356", "248"], ["140", "251", "338"]]);
  assertEquals(Object.keys(guest.asked[1].headers).sort(), ["Content-Type", "X-Goog-Visitor-Id"]);

  const member = await ask(table, { cookie: "SAPISID=abc" });
  assertEquals(member.names, ["TVHTML5_SIMPLY", "WEB", "WEB_REMIX"]);
  // 기본 소리는 늘 먼저 물은 곳의 것이다. 덤은 뒤에 선다.
  assertEquals(ids(member.audio), ["140", "251", "141", "774", "338"]);
  assert(member.asked.every(({ sts }) => sts === 20690));
  assertEquals(member.asked.map(({ headers }) => Boolean(headers.Authorization)), [false, true, true]);
  // 겹치는 것은 주소를 준 쪽이 이긴다.
  assert([...member.video, ...member.audio].every(({ id, url, sabr }) => (
    ["137", "248", "140", "251"].includes(id) ? url && !sabr : !url && sabr)));

  // 덤을 못 얻어도 그대로 간다.
  assertEquals(ids((await ask({ TVHTML5_SIMPLY: main }, { cookie: "SAPISID=abc" })).video), ["137", "248"]);
  // 갈아탈 주소를 찾을 때는 그 클라이언트에만 묻는다.
  assertEquals((await ask({ IOS: main }, { client: { clientName: "IOS" } })).names, ["IOS"]);
});

Deno.test("주소를 주는 포맷과 SABR 로만 주는 포맷을 섞어 골라도 함께 받는다", async () => {
  // 프리미엄 1080p(WEB 에만 있고 SABR 로만 준다)를 원래 소리와 함께 저장하는 경우다.
  const sound = mp4File({ kind: "soun", scale: 44100, length: 1024, skip: 1024, count: 880, per: 430 });
  const premium = webmFile({ count: 600, per: 150 });
  const web = answer([premium.format], "https://r2.googlevideo.com/sabr?c=WEB&n=locked");
  const main = answer([{ ...sound.format, url: "https://r1.googlevideo.com/v?c=TVHTML5_SIMPLY&n=locked" }]);
  const unlocked = [];
  const unlock = (urls) => {
    unlocked.push(...urls);
    return Promise.resolve(urls.map((url) => url.replace("n=locked", "n=open")));
  };
  const formats = await ask({ TVHTML5_SIMPLY: main, WEB: web }, { page: { unlock } });
  assertEquals(unlocked.length, 1, "고르기 전에는 SABR 주소를 풀지 않는다");

  const [videoFormat] = formats.video;
  const [audioFormat] = formats.audio;
  premium.index = readIndex(videoFormat, premium.bytes.slice(0, videoFormat.indexRange.end + 1));
  const server = sabrServer([premium]);
  const ranges = [];
  useTransport({
    post: (url, body) => Promise.resolve(server.post(url, body)),
    bytes: (url, { Range }) => {
      ranges.push(url);
      const [, from, to] = Range.match(/bytes=(\d+)-(\d+)/).map(Number);
      return Promise.resolve(sound.bytes.slice(from, to + 1));
    },
  });
  const { file } = await downloadSection({ videoFormat, audioFormat, start: 6, end: 9 });
  useTransport(directTransport());
  const [picture, voice] = readTracks(new Uint8Array(await file.arrayBuffer()));
  assertEquals(picture.shown.map(({ number }) => number), Array.from({ length: 90 }, (_, i) => 180 + i));
  assertEquals(voice.kind, "soun");
  // 토큰을 묶는 값이 길마다 다르다. TV 는 물을 때 적은 방문자, WEB 은 영상 번호다.
  assert(ranges.every((url) => /n=open/.test(url) && atob(new URL(url).searchParams.get("pot")) === "VISITOR"));
  assert(server.asked.every(({ url, poToken }) => url.searchParams.get("n") === "open"
    && new TextDecoder().decode(poToken) === "v1"));
});
