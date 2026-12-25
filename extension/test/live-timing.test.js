import { assert, assertAlmostEquals, assertEquals, assertRejects } from "jsr:@std/assert@1";
import { downloadSection, fetchLiveSegments } from "../src/download.js";
import { findPath, readSamples, splitLiveSegment } from "../src/mp4mux.js";
import { directTransport, pageTransport, request, useTransport } from "../src/net.js";
import { openMemory } from "../src/store.js";
import { liveSegment } from "./live-fixture.js";
import { readTracks } from "./media-fixture.js";

const format = { id: "401", itag: 401, url: "https://example.com/video?id=live", segmentSeconds: 5 };
function serve(make, head) {
  const seen = [];
  useTransport({ head, bytes: async (url) => {
    const sq = Number(new URL(url).searchParams.get("sq"));
    seen.push(sq);
    return make(sq);
  } });
  return seen;
}

const missing = () => { throw new Error("조각을 받지 못했습니다 (HTTP 404)"); };

Deno.test("북마클릿과 확장 모두 같은 최신 조각 번호와 밀리초를 읽는다", async () => {
  const source = await Deno.readTextFile(new URL("../src/page-fetch.js", import.meta.url));
  const page = new EventTarget();
  page.postMessage = (data) =>
    queueMicrotask(() => page.dispatchEvent(Object.assign(new Event("message"), { source: page, data })));
  const real = globalThis.fetch;
  const calls = [];
  globalThis.fetch = (url, { method, credentials, cache }) => {
    calls.push([url, method, credentials, cache]);
    return Promise.resolve(new Response(null, { headers: {
      "X-Head-Seqnum": "5055876", "X-Head-Time-Millis": "25279643466", "X-Head-Time-Sec": "25279643",
    } }));
  };
  try {
    new Function("window", "location", source)(page, { href: "https://www.youtube.com/" });
    for (const transport of [directTransport(), pageTransport(page, 20)]) {
      useTransport(transport);
      assertEquals(await request.liveHead(format.url), { sq: 5055876, time: 25279643.466 });
    }
    assertEquals(calls, Array(2).fill([`${format.url}&sq=0`, "HEAD", "omit", "no-store"]));
  } finally {
    page.__ytdlPageTeardown?.();
    globalThis.fetch = real;
    useTransport(directTransport());
    await new Promise((done) => setTimeout(done, 25));
  }
});

Deno.test("장기 방송의 최근 구간은 최신 번호와 시각을 기준으로 찾는다", async () => {
  // 도쿄 라이브 실측. 5초로 나누면 실제 조각보다 52개 뒤, 최신 번호보다 40개 뒤라 404였다.
  const latest = 5055876;
  const time = 25279643.466;
  const at = time - 60;
  for (const headers of [
    { "x-head-seqnum": latest, "x-head-time-millis": time * 1000 },
    { "x-head-seqnum": latest, "x-head-time-sec": Math.floor(time) },
    // 오래된 머리글의 최신 번호가 지금 받고 싶은 구간보다도 앞선다.
    { "x-head-seqnum": latest - 15, "x-head-time-sec": Math.floor(time) - 75 },
  ]) {
    const heads = [];
    const seen = serve((sq) => sq > latest ? missing() : liveSegment({
      time: time - (latest - sq) * 5, count: 150,
    }), (url) => {
      heads.push(url);
      return new Headers(headers);
    });
    const result = await downloadSection({
      videoFormat: format, start: 42001, end: 42008, liveOffset: at - 42000,
    });
    assertEquals(heads, [`${format.url}&sq=0`]);
    assert(seen.every((sq) => sq <= latest));
    assertEquals(seen.slice(-2), [latest - 12, latest - 11]);
    assertAlmostEquals(result.mediaStart, 42001, 1e-5);
    assertAlmostEquals(result.mediaEnd, 42008, 1e-5);
  }
});

Deno.test("최신 번호가 없거나 조회에 실패해도 404 양쪽에서 실제 시작을 찾는다", async () => {
  for (const head of [
    undefined, () => new Headers({ "x-head-time-sec": "25279643" }),
    () => new Headers({ "x-head-seqnum": "oops", "x-head-time-sec": "0" }),
    () => { throw new Error("Failed to fetch"); },
  ]) {
    for (const shift of [263, -263]) {
      const seen = serve((sq) => Math.abs(sq - 500000) <= 24
        ? liveSegment({ time: sq * 5 + shift }) : missing(), head);
      const from = 2500000 + shift + 1;
      const saved = await fetchLiveSegments(format, from, from + 1, null, null, await openMemory().track(401));
      assertEquals(saved.segments.map((s) => s.name), ["q500000"]);
      assert(seen.length <= 4);
    }
  }
});

Deno.test("끝을 이미 덮은 여분 조각만 생략하고 실제 중간·끝 누락은 실패한다", async () => {
  const times = [0, 5, 10.04, 15.04];
  const run = (end) => downloadSection({ videoFormat: format, start: 1, end });
  serve((sq) => sq >= 3 ? missing() : liveSegment({ time: times[sq], duration: times[sq + 1] - times[sq] }));
  assertAlmostEquals((await run(15.02)).mediaEnd, 15.02);
  await assertRejects(() => run(15.1), Error, "HTTP 404");
  serve((sq) => sq === 1 ? missing() : liveSegment({ time: sq * 5 }));
  await assertRejects(() => run(13), Error, "HTTP 404");
});

Deno.test("시작점을 못 찾는 404 탐색은 유한하고 다른 오류는 그대로 전달한다", async () => {
  for (const status of [404, 403, 500]) {
    const seen = serve(() => { throw new Error(`HTTP ${status}`); });
    await assertRejects(() => downloadSection({ videoFormat: format, start: 2500000, end: 2500001 }),
      Error, `HTTP ${status}`);
    assertEquals(seen.length, status === 404 ? 5 : 1);
    assertEquals(new Set(seen).size, seen.length);
  }
});

Deno.test("라이브 조각 번호가 4.733초 어긋나도 실제 요청 구간을 찾는다", async () => {
  // 보고된 라이브: sq=976을 4880초로 보았으나 실제 tfdt는 4875.266666초였다.
  const seen = serve((sq) => liveSegment({ time: sq * 5 - 4.733333333333 }));
  const store = openMemory();
  const cache = await store.track(401);
  const result = await fetchLiveSegments(format, 4884.01, 4892.89, null, null, cache);
  assertEquals(result.segments.map(s => s.name), ["q977", "q978", "q979"]);
  assertAlmostEquals(result.firstTime, 4880.266666666667);
  assert(result.segments.at(-1).time + result.segments.at(-1).duration >= 4892.89);
  assertEquals(new Set(seen).size, seen.length, "보정에 쓴 조각을 다시 받으면 안 된다");
  const before = seen.length;
  await fetchLiveSegments(format, 4884.01, 4892.89, null, null, cache);
  assertEquals(seen.length, before, "이어받기도 실제 시각으로 맞춰야 한다");
});

Deno.test("긴 라이브에서 조각 길이 오차가 쌓여도 앞뒤를 실제 시각으로 찾는다", async () => {
  for (const step of [4.995, 5.005]) {
    serve((sq) => liveSegment({ time: sq * step, duration: step }));
    const cache = await openMemory().track(401);
    const result = await fetchLiveSegments(format, 57000.01, 57008.89, null, null, cache);
    assert(result.firstTime <= 57000.01);
    assert(result.firstTime + result.segments[0].duration > 57000.01);
    const last = result.segments.at(-1);
    assert(last.time + last.duration >= 57008.89);
  }
});

Deno.test("실제 끝을 덮지 못하면 다음 조각도 받는다", async () => {
  const starts = [0, 5.02, 10, 14.98, 20];
  serve((sq) => liveSegment({ time: starts[sq], duration: starts[sq + 1] - starts[sq] }));
  const cache = await openMemory().track(401);
  const result = await fetchLiveSegments(format, 1, 15, null, null, cache);
  assertEquals(result.segments.map(s => s.name), ["q0", "q1", "q2", "q3"]);
});

Deno.test("방송 첫 조각만 짧아도 필요한 조각 수를 과도하게 늘리지 않는다", async () => {
  const seen = serve((sq) => liveSegment({
    time: sq === 0 ? 0 : (sq - 1) * 5 + 0.266666666667,
    duration: sq === 0 ? 0.266666666667 : 5,
  }));
  const result = await fetchLiveSegments(format, 0, 8.89, null, null, await openMemory().track(401));
  assertEquals(seen, [0, 1, 2]);
  assertEquals(result.firstTime, 0);
});

Deno.test("완성 파일의 편집 목록이 요청한 원본 프레임을 가리킨다", async () => {
  for (const edit of [0, 1024]) {
    serve((sq) => liveSegment({ time: sq * 5 - 4.733333333333, count: 300, edit }));
    const result = await downloadSection({ videoFormat: format, start: 4884.01, end: 4892.89 });
    const bytes = new Uint8Array(await result.file.arrayBuffer());
    const elst = findPath(bytes, ["moov", "trak", "edts", "elst"]);
    const mediaTime = new DataView(bytes.buffer).getInt32(elst.start + 20);
    assertAlmostEquals(4880.266666666667 + mediaTime / 90000, 4884.01);
    assertAlmostEquals(result.mediaStart, 4884.01);
    assertAlmostEquals(result.mediaSeconds, 8.88, 1e-6);
    assertAlmostEquals(result.mediaEnd, 4892.89);
  }
});

Deno.test("라이브 AAC-LC는 조각 첫머리의 이음매에서 앞 조각의 마지막 패킷을 쓴다", async () => {
  const step = 1024 / 44100;
  const duration = 100 * step;
  const audioFormat = { ...format, id: "140", itag: 140, codec: "mp4a.40.2", segmentSeconds: duration };
  const seen = serve((sq) => liveSegment({ time: sq * duration, duration, timescale: 44100, count: 100, total: 8192 }));
  try {
    const result = await downloadSection({
      audioFormat, clips: [{ start: 10 * step, end: 40.75 * step }, { start: 200 * step, end: 220.25 * step }],
    });
    const [track] = readTracks(new Uint8Array(await result.file.arrayBuffer()));
    assertEquals(seen, [0, 1, 2]);
    // 모의 조각은 조각 안의 패킷 번호를 매 바이트에 반복한다.
    assertEquals(track.shown.slice(29, 32).map((s) => s.number & 255), [39, 99, 0]);
    assertAlmostEquals(track.seconds, 51 * step, 1e-6);
  } finally {
    useTransport(directTransport());
  }
});

Deno.test("오래 이어진 라이브는 플레이어 offset 을 더해 같은 프레임을 찾는다", async () => {
  // 타임스퀘어 24시간 방송 실측(2026-12-10): 패널 시각 + offset = tfdt,
  // 번호 × 5 와는 51.467초 차이. offset 은 실제로 …5333 인데 플레이어는 ms 로 반올림해 준다.
  const seen = serve((sq) => liveSegment({ time: sq * 5 - 51.466666666667, count: 150 }));
  const result = await downloadSection({
    videoFormat: format, start: 46494.1, end: 46506.1, liveOffset: 2499833.533,
  });
  // 46494.1 은 30fps 프레임 시작이다. 반올림 0.33ms 때문에 한 장 앞으로 밀리면 안 된다.
  assertAlmostEquals(result.mediaStart, 46494.1, 1e-3);
  assertAlmostEquals(result.mediaEnd, 46506.1, 1e-3);
  assert(seen.every((sq) => sq > 500000), "패널 시각을 그대로 조각 번호로 쓰면 404 다");
});

Deno.test("실제 시각이 없으면 번호를 시각인 것처럼 저장하지 않는다", async () => {
  serve((sq) => liveSegment({ time: sq * 5, timestamp: false }));
  await assertRejects(() => downloadSection({ videoFormat: format, start: 10, end: 11 }),
    Error, "실제 시각");
});

Deno.test("조각 사이에 누락이 있으면 당겨 붙여 잘못된 구간을 만들지 않는다", async () => {
  serve((sq) => liveSegment({ time: sq * 5 + (sq >= 3 ? 1 : 0) }));
  for (const end of [15.5, 19]) {
    await assertRejects(() => downloadSection({ videoFormat: format, start: 11, end }),
      Error, "누락된 구간");
  }
});

Deno.test("tfdt는 32비트를 넘어도 정확히 읽는다", () => {
  const { media } = splitLiveSegment(liveSegment({ time: 60000 }));
  const read = readSamples(media);
  assertEquals(read.hasDecodeTime, true);
  assertEquals(read.decodeTime, 5400000000);
  assertEquals(read.samples[1].dts, 5400090000);
});
