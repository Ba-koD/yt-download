// 주소 대신 SABR 로 조각을 받는 길. 서버가 조각을 아무렇게나 쪼개고, 미루고, 옮기고, 거절해도
// 필요한 조각만 온전히 쌓이거나 이유를 말하고 멈추는지 확인한다.
import { assert, assertEquals, assertRejects } from "jsr:@std/assert@1";

import { createControl, downloadSection, Stopped } from "../src/download.js";
import { readFormats } from "../src/innertube.js";
import { readIndex } from "../src/mp4index.js";
import { concat } from "../src/mp4mux.js";
import { directTransport, isRefused, useTransport } from "../src/net.js";
import { decodeBase64Url } from "../src/sabr.js";
import { openMemory } from "../src/store.js";
import {
  answer, bytesField, mp4File, numberField, readTracks, sabrAnswer, sabrServer, umpPart, webmFile,
} from "./media-fixture.js";

const VIDEO = webmFile({ count: 1800, per: 150 });
const SOUND = webmFile({ kind: "opus", count: 3000, per: 500 });
const HOME = "https://r1.googlevideo.com/sabr?expire=1&n=solved";
const TOKEN = "BAUG";

/** SABR 로만 내어주는 영상을 하나 세우고 구간을 받는다. */
async function run({ files = [VIDEO, SOUND], twist, ahead, mode = "merged", post, ...options }) {
  const { video, audio } = readFormats(answer(files.map(({ format }) => format), HOME), [],
    (url, config) => Promise.resolve({ url, config: decodeBase64Url(config), poToken: decodeBase64Url(TOKEN) }));
  for (const file of files) {
    const mine = [...video, ...audio].find(({ itag }) => itag === file.format.itag);
    file.index = readIndex(mine, file.bytes.slice(0, Number(file.format.indexRange.end) + 1));
  }
  const server = sabrServer(files, { twist, ahead });
  useTransport({ post: (url, body) => Promise.resolve((post ?? server.post)(url, body)) });
  const store = options.store ?? openMemory();
  const progress = [];
  try {
    const saved = await downloadSection({
      videoFormat: mode === "audio" ? null : video[0], audioFormat: mode === "video" ? null : audio[0],
      start: 21, end: 33, store, onProgress: (...report) => progress.push(report), ...options,
    });
    return { ...saved, asked: server.asked, store, progress, tracks: readTracks(new Uint8Array(await saved.file.arrayBuffer())) };
  } catch (error) {
    error.asked = server.asked;
    throw error;
  } finally {
    useTransport(directTransport());
  }
}

Deno.test("요청에 고른 포맷·설정·토큰이 들어가고, 소리만이면 그렇게 말한다", async () => {
  const { asked } = await run({});
  const [first] = asked;
  assertEquals(first.wanted, [VIDEO, SOUND].map(({ format }) => (
    { itag: format.itag, lastModified: Number(format.lastModified), xtags: undefined })).toSorted((a, b) => b.itag - a.itag));
  assertEquals([...first.config], [1, 2, 3]);
  assertEquals([...first.poToken], [4, 5, 6]);
  assertEquals(first.audioOnly, false);
  assert(first.time > 21 && first.time < 21.01, `시작점을 묻지 않는다: ${first.time}`);
  // 원래 주소에 붙어 있던 것은 그대로 두고 재생 한 번을 가리키는 값만 더한다.
  asked.forEach(({ url }, i) => {
    assertEquals(url.searchParams.get("n"), "solved");
    assertEquals(url.searchParams.get("rn"), String(i));
    assertEquals(url.searchParams.get("cpn"), first.url.searchParams.get("cpn"));
  });
  assertEquals(first.url.searchParams.get("cpn").length, 16);

  const sound = await run({ mode: "audio" });
  assert(sound.asked.every(({ audioOnly, wanted }) => audioOnly && wanted.length === 1));
  const picture = await run({ mode: "video" });
  assert(picture.asked.every(({ audioOnly, wanted }) => !audioOnly && wanted.length === 1));
});

Deno.test("더빙처럼 번호가 같은 소리는 표시까지 적어 묻는다", async () => {
  const original = mp4File({ kind: "soun", scale: 48000, length: 1024, count: 2000, per: 470 });
  const dub = mp4File({ kind: "soun", scale: 48000, length: 1024, count: 2000, per: 470 });
  const xtags = btoa("\n\x10\n\x05acont\x12\x07dubbed-\n\x0a\n\x04lang\x12\x02ko");
  Object.assign(dub.format, { itag: original.format.itag, xtags, audioTrack: { id: "ko.3", displayName: "Korean" } });
  const files = [original, dub];
  const { audio } = readFormats(answer(files.map(({ format }) => format), HOME), [], () => {});
  assertEquals(audio.map(({ id }) => id), [String(original.format.itag), `${original.format.itag}-ko.3`]);
  const server = sabrServer(files);
  for (const file of files) file.index = readIndex(audio[0], file.bytes.slice(0, Number(file.format.indexRange.end) + 1));
  useTransport({ post: (url, body) => Promise.resolve(server.post(url, body)) });
  await downloadSection({ audioFormat: { ...audio[1], sabr: () => Promise.resolve({ url: HOME, config: [1] }) }, start: 1, end: 2 });
  useTransport(directTransport());
  assertEquals(server.asked[0].wanted[0].xtags, xtags);
  assertEquals(server.asked[0].wanted[0].lastModified, Number(dub.format.lastModified));
});

Deno.test("구간에 걸친 조각만 저장하고, 다시 받으면 앞머리만 묻는다", async () => {
  const first = await run({});
  const names = async (id) => {
    const cache = await first.store.track(id);
    return [VIDEO, SOUND].flatMap(({ index, format }) => (String(format.itag) === id
      ? index.segments.filter((segment) => cache.has(segment.name)).map(({ time }) => time) : []));
  };
  assertEquals(await names(String(VIDEO.format.itag)), [20, 25, 30]);
  assertEquals(await names(String(SOUND.format.itag)), [20, 30]);
  // 진행률은 늘기만 하고 끝에서 꽉 찬다.
  const got = first.progress.filter(([, , stage]) => stage === "받는 중");
  got.forEach(([done, total], i) => assert(done <= total && (!i || done >= got[i - 1][0])));
  assertEquals(got.at(-1)[0], got.at(-1)[1]);

  const again = await run({ store: first.store });
  assertEquals(again.asked.length, 1, "색인만 읽으면 된다");
  assertEquals(again.tracks, first.tracks);

  // 가운데 하나만 없으면 그 자리를 묻는다. 다 받은 소리는 다시 달라고 하지 않는다.
  const store = openMemory();
  for (const { format, index, bytes } of [VIDEO, SOUND]) {
    const cache = await store.track(String(format.itag));
    for (const segment of index.segments) {
      if (format === VIDEO.format && segment.time === 25) continue;
      await cache.write(segment.name, index.toMp4(bytes.subarray(segment.start, segment.end + 1), segment));
    }
  }
  const rest = await run({ store, ahead: 3 });
  assertEquals(rest.asked.length, 2);
  assertEquals(rest.asked[1].wanted.map(({ itag }) => itag), [VIDEO.format.itag]);
  assert(rest.asked[1].time >= 25 && rest.asked[1].time < 25.01);
  assertEquals(rest.tracks, first.tracks);
});

/** 다시 묻기 전에 쉬는 시간을 건너뛴다. 쉬었다고 치고 시계만 그만큼 돌린다. */
async function withoutWaiting(work) {
  const { setTimeout: later } = globalThis;
  const { now } = Date;
  let skipped = 0;
  Date.now = () => now() + skipped;
  globalThis.setTimeout = (done, ms) => later(() => {
    skipped += ms;
    done();
  }, 0);
  try {
    return { ...await work(), waited: skipped };
  } finally {
    Date.now = now;
    globalThis.setTimeout = later;
  }
}

Deno.test("잘렸거나 자리가 다른 조각은 버리고 다시 묻는다", async () => {
  const good = await run({ mode: "video" });
  const { index, bytes, format } = VIDEO;
  const wanted = index.segments.find(({ time }) => time === 20);
  const head = { file: VIDEO, start: 0, bytes: bytes.subarray(0, Number(format.indexRange.end) + 1) };
  const bad = [
    { file: VIDEO, start: wanted.start, bytes: bytes.subarray(wanted.start, wanted.end - 40) },
    { file: VIDEO, start: wanted.start + 1, bytes: bytes.subarray(wanted.start + 1, wanted.end + 2) },
    // 번호는 같은데 다른 판본(올린 뒤 다시 만든 것)
    { file: { format: { ...format, lastModified: "5" } }, start: wanted.start, bytes: bytes.slice(wanted.start, wanted.end + 1).fill(7) },
  ];
  const saved = await withoutWaiting(() => run({
    mode: "video",
    twist: (n) => (n === 0 ? concat(sabrAnswer([head, bad[0]])) : n <= 2 ? concat(sabrAnswer([bad[n]])) : null),
  }));
  assertEquals(saved.tracks[0], good.tracks[0]);
  assert(saved.asked.length >= 4);
});

Deno.test("서버가 옮기라고 하면 따라가되, 유튜브 미디어 서버가 아니면 따라가지 않는다", async () => {
  const moveTo = (address) => umpPart(43, bytesField(1, address));
  const moved = await run({ twist: (n) => (n === 0 ? moveTo("https://r9.googlevideo.com/sabr?expire=2") : null) });
  assertEquals(moved.asked.map(({ url }) => url.hostname).slice(0, 2), ["r1.googlevideo.com", "r9.googlevideo.com"]);
  assert(moved.asked.slice(1).every(({ url }) => url.hostname === "r9.googlevideo.com" && url.searchParams.get("cpn")));

  for (const address of [
    "https://example.com/sabr", "https://googlevideo.com.example.com/sabr", "http://r9.googlevideo.com/sabr",
    "https://evilgooglevideo.com/sabr", "https://r9.googlevideo.com@example.com/sabr",
  ]) {
    const error = await run({ twist: () => moveTo(address) }).catch((e) => e);
    assert(/모르는 곳/.test(error.message), `${address}: ${error.message}`);
    assertEquals(error.asked.length, 1);
  }
  const spun = await run({ twist: (n) => moveTo(`https://r${n + 2}.googlevideo.com/sabr`) }).catch((e) => e);
  assert(/너무 여러 번/.test(spun.message));
  assert(spun.asked.length <= 5);
});

Deno.test("거절하면 끝없이 묻지 않고 이유를 보여준다", async () => {
  const cases = [
    [umpPart(44, [...bytesField(1, "sabr.media_serving_enforcement_id_error"), ...numberField(2, 7)]), /sabr\.media_serving_enforcement_id_error 7/],
    [umpPart(58, numberField(1, 2)), /PO 토큰/],
    [umpPart(58, numberField(1, 3)), /PO 토큰/],
    // 통과했다고 적혀 있는데도 조각이 없으면 토큰 탓이 아니다.
    [umpPart(58, numberField(1, 1)), /\(SABR\)$/],
    [new Uint8Array(), /조각을 받지 못했습니다/],
    [new Uint8Array([20, 200, 1, 2, 3]), /조각을 받지 못했습니다/],
  ];
  const refused = (options) => withoutWaiting(() => run(options).then(() => assert(false, "받았다고 한다"), (error) => ({ error })));
  for (const [body, message] of cases) {
    const { error, waited } = await refused({ twist: () => body });
    assert(message.test(error.message), error.message);
    assert(isRefused(error), "새로 물어볼 만한 실패라고 알리지 않는다");
    assert(error.asked.length <= 6 && waited < 10_000);
  }
  // 받다가 막혀도 모자란 파일을 만들지 않는다.
  const { error, waited } = await refused({ twist: (n) => (n ? new Uint8Array() : null), end: 55 });
  assert(/조각을 받지 못했습니다/.test(error.message), error.message);
  assert(error.asked.length <= 10 && waited > 1000 && waited < 10_000, `쉬는 시간 ${waited}ms`);
});

Deno.test("서버가 준 값을 다음 요청부터 되돌려준다", async () => {
  const note = [...numberField(1, 5), ...bytesField(3, [9, 9])];
  const { asked } = await run({ twist: (n) => (n === 0 ? umpPart(57, note) : null) });
  assertEquals(asked[0].contexts, []);
  assertEquals(asked[1].contexts, [{ 1: [5], 2: [new Uint8Array([9, 9])] }]);
});

Deno.test("쉬라는 동안에도 정지·일시정지가 바로 듣는다", async () => {
  const control = createControl();
  const wait = umpPart(35, numberField(4, 20_000));
  const started = performance.now();
  setTimeout(() => control.stop(), 60);
  await assertRejects(() => run({ control, twist: () => wait }), Stopped);
  assert(performance.now() - started < 1500, "정지를 누르고도 오래 붙들렸다");

  // 잠깐 쉬라는 것은 지키고 나서 이어 받는다.
  const at = [];
  await run({ twist: (n) => {
    at.push(performance.now());
    return n === 0 ? umpPart(35, numberField(4, 300)) : null;
  } });
  assert(at[1] - at[0] >= 280, `쉬지 않고 물었다 (${(at[1] - at[0]).toFixed()}ms)`);
});
