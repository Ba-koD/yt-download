import { assert, assertAlmostEquals, assertEquals, assertRejects } from "jsr:@std/assert@1";
import { downloadTrack, fetchLiveSegments } from "../src/download.js";
import { findPath, readSamples, splitLiveSegment } from "../src/mp4mux.js";
import { useTransport } from "../src/net.js";
import { openMemory } from "../src/store.js";
import { liveSegment } from "./live-fixture.js";

const format = { itag: 401, url: "https://example.com/video?id=live", segmentSeconds: 5 };
function serve(make) {
  const seen = [];
  useTransport({ bytes: async (url) => {
    const sq = Number(new URL(url).searchParams.get("sq"));
    seen.push(sq);
    return make(sq);
  } });
  return seen;
}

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
    const result = await downloadTrack({ format, kind: "video", start: 4884.01, end: 4892.89 });
    const bytes = new Uint8Array(await result.file.arrayBuffer());
    const elst = findPath(bytes, ["moov", "trak", "edts", "elst"]);
    const mediaTime = new DataView(bytes.buffer).getInt32(elst.start + 20);
    assertAlmostEquals(4880.266666666667 + mediaTime / 90000, 4884);
    assertAlmostEquals(result.mediaStart, 4884);
    assertAlmostEquals(result.mediaEnd, 4892.89);
  }
});

Deno.test("오래 이어진 라이브는 플레이어 offset 을 더해 같은 프레임을 찾는다", async () => {
  // 타임스퀘어 24시간 방송 실측(2026-12-10): 패널 시각 + offset = tfdt,
  // 번호 × 5 와는 51.467초 차이. offset 은 실제로 …5333 인데 플레이어는 ms 로 반올림해 준다.
  const seen = serve((sq) => liveSegment({ time: sq * 5 - 51.466666666667, count: 150 }));
  const result = await downloadTrack({
    format, kind: "video", start: 46494.1, end: 46506.1, liveOffset: 2499833.533,
  });
  // 46494.1 은 30fps 프레임 시작이다. 반올림 0.33ms 때문에 한 장 앞으로 밀리면 안 된다.
  assertAlmostEquals(result.mediaStart, 46494.1, 1e-3);
  assertAlmostEquals(result.mediaEnd, 46506.1, 1e-3);
  assert(seen.every((sq) => sq > 500000), "패널 시각을 그대로 조각 번호로 쓰면 404 다");
});

Deno.test("실제 시각이 없으면 번호를 시각인 것처럼 저장하지 않는다", async () => {
  serve((sq) => liveSegment({ time: sq * 5, timestamp: false }));
  await assertRejects(() => downloadTrack({ format, kind: "video", start: 10, end: 11 }),
    Error, "실제 시각");
});

Deno.test("조각 사이에 누락이 있으면 당겨 붙여 잘못된 구간을 만들지 않는다", async () => {
  serve((sq) => liveSegment({ time: sq * 5 + (sq >= 3 ? 1 : 0) }));
  for (const end of [15.5, 19]) {
    await assertRejects(() => downloadTrack({ format, kind: "video", start: 11, end }),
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
