import { assertAlmostEquals, assertEquals } from "jsr:@std/assert@1";
import { fitWindow, fromSaved, PLAYER_AXIS, restoreClips, restoreRange, toSaved } from "../src/saved-time.js";

// 타임스퀘어 24시간 방송(ZxCeWQ3Lcig)에서 7분 사이 새로고침 전후로 잰 offset.
const before = { start: 0, end: 43200, current: 43000, live: true, offset: 2499833.533 };
const after = { start: 0, end: 43200, current: 43000, live: true, offset: 2500258.533 };
const shift = after.offset - before.offset; // 425초 — 같은 장면이 패널에서 이만큼 앞당겨진다
const edge = (progress) => ({ start: progress.start, end: progress.end });

Deno.test("라이브 구간은 절대 시각으로 저장하고 새로고침 뒤 offset 으로 되돌린다", () => {
  const saved = toSaved({ start: 30000.1, end: 30012.6, toEnd: false, at: 1 }, before);
  assertEquals(saved.axis, PLAYER_AXIS);
  assertAlmostEquals(saved.start, 2529833.633, 1e-6);
  assertEquals(saved.at, 1);

  const restored = restoreRange(saved, after, edge(after));
  assertAlmostEquals(restored.start, 30000.1 - shift, 1e-6);
  assertAlmostEquals(restored.end, 30012.6 - shift, 1e-6);
  assertEquals(restored.cut, false);
  assertEquals(restored.gone, false);
  // 같은 페이지에서 저장했다 되살리면 같은 숫자로 돌아온다.
  assertAlmostEquals(restoreRange(saved, before, edge(before)).start, 30000.1, 1e-6);
});

Deno.test("JSON 으로 저장했다 읽어도 1ms 안쪽으로 같은 장면이다", () => {
  const saved = JSON.parse(JSON.stringify(toSaved({ start: 12.345678, end: 20 }, before)));
  const restored = fromSaved(saved, before);
  assertAlmostEquals(restored.start, 12.345678, 1e-6);
  assertEquals("axis" in restored, false);
});

Deno.test("일반 영상과 옛 저장은 예전 그대로다", () => {
  const vod = { start: 0, end: 600, current: 10, live: false, offset: 0 };
  const saved = toSaved({ start: 5, end: 9, toEnd: false, at: 1 }, vod);
  assertEquals(saved, { start: 5, end: 9, toEnd: false, at: 1 });
  // 재생 상태를 아직 몰라도 기다릴 것 없이 되살린다.
  assertEquals(restoreRange(saved, null, { start: 0, end: 600 }), {
    start: 5, end: 9, toEnd: false, cut: false, gone: false,
  });
  // 표시 없이 저장돼 있던 라이브 구간도 예전처럼 숫자 그대로, 범위에 맞추지 않고 넘긴다.
  const old = { start: -5, end: 3, toEnd: false };
  assertEquals(restoreRange(old, after, edge(after)), { start: -5, end: 3, toEnd: false, cut: false, gone: false });
  // 재생 상태가 없으면 라이브인지 모르니 패널 시각 그대로 둔다.
  assertEquals(toSaved({ start: 1, end: 2 }, null), { start: 1, end: 2 });
});

Deno.test("페이지를 연 직후 라이브 표시가 비어 있어도 offset 이 있으면 절대 시각으로 적는다", () => {
  // 실측: 처음 몇 초는 ingestionTime 이 null 이라 live 가 거짓으로 온다.
  const early = { ...before, live: false };
  const saved = toSaved({ start: 30000, end: 30010 }, early);
  assertEquals(saved.axis, PLAYER_AXIS);
  assertAlmostEquals(restoreRange(saved, after, edge(after)).start, 30000 - shift, 1e-6);
  // 막 시작한 방송은 offset 이 0 이어도 라이브면 표시를 붙인다(뒤에 offset 이 생겨도 맞게).
  assertEquals(toSaved({ start: 10, end: 20 }, { live: true, offset: 0 }).axis, PLAYER_AXIS);
});

Deno.test("offset 을 아직 모르면 기다리라고 한다", () => {
  const saved = toSaved({ start: 100, end: 110 }, before);
  assertEquals(restoreRange(saved, null, { start: 0, end: 0 }), { waiting: true });
  assertEquals(restoreClips([saved], null, { start: 0, end: 0 }), { waiting: true });
  assertEquals(fromSaved(saved, undefined), null);
});

Deno.test("끝까지로 저장한 라이브 구간은 지금의 끝까지 늘어난다", () => {
  const saved = toSaved({ start: 43000, end: 43200, toEnd: true }, before);
  const now = { ...after, end: 43600 };
  const restored = restoreRange(saved, now, edge(now));
  assertAlmostEquals(restored.start, 43000 - shift, 1e-6);
  assertEquals(restored.end, 43600);
  assertEquals(restored.toEnd, true);
  assertEquals(restored.cut, false);
});

Deno.test("되감기 범위를 벗어난 앞부분은 잘리고, 다 벗어나면 없어진 것으로 본다", () => {
  const now = { ...after, start: 300 };
  // 425초 앞당겨지므로 400~800 은 -25~375 가 된다 → 300 부터만 남는다.
  const cut = restoreRange(toSaved({ start: 400, end: 800 }, before), now, edge(now));
  assertAlmostEquals(cut.start, 300, 1e-9);
  assertAlmostEquals(cut.end, 800 - shift, 1e-6);
  assertEquals(cut.cut, true);
  assertEquals(cut.gone, false);

  const gone = restoreRange(toSaved({ start: 100, end: 200 }, before), now, edge(now));
  assertEquals(gone.gone, true);
});

Deno.test("ms 로 반올림된 offset 만큼의 어긋남은 잘린 것으로 치지 않는다", () => {
  assertEquals(fitWindow(99.9995, 120, { start: 100, end: 200 }).cut, false);
  assertEquals(fitWindow(99.99, 120, { start: 100, end: 200 }).cut, true);
  // 원래 짧았던 구간은 짧아도 남긴다. 잘려서 거의 안 남은 것만 없어진 것이다.
  assertEquals(fitWindow(150, 150.02, { start: 100, end: 200 }).gone, false);
  assertEquals(fitWindow(99, 100.02, { start: 100, end: 200 }).gone, true);
  // 범위를 모르면 손대지 않는다.
  assertEquals(fitWindow(-5, 3, { start: 0, end: 0 }), { start: -5, end: 3, cut: false, gone: false });
});

Deno.test("담아둔 라이브 구간 목록도 같은 장면으로 되살리고, 벗어난 것은 세어 알린다", () => {
  const clips = [
    { start: 100, end: 200, picked: true, mode: "merged", itag: "137" }, // 다 벗어남
    { start: 400, end: 800, picked: false, mode: "audio", itag: "140" }, // 앞이 잘림
    { start: 30000, end: 30010, picked: true, mode: "video", itag: "299" }, // 그대로
  ].map((clip) => toSaved(clip, before));
  const now = { ...after, start: 300 };
  const result = restoreClips(clips, now, edge(now));
  assertEquals(result.dropped, 1);
  assertEquals(result.trimmed, 1);
  assertEquals(result.clips.length, 2);
  assertEquals(result.clips[0].start, 300);
  assertEquals(result.clips[0].mode, "audio");
  assertEquals(result.clips[0].picked, false);
  assertAlmostEquals(result.clips[1].start, 30000 - shift, 1e-6);
  assertEquals(result.clips[1].itag, "299");
  assertEquals("axis" in result.clips[1], false);
});

Deno.test("표시 없는 구간 목록은 예전처럼 걸러서 그대로 넘긴다", () => {
  const saved = [
    { start: 1, end: 2, picked: true },
    { start: 5, end: 4 }, // 뒤집힌 것은 버린다(예전과 같다)
    { start: "x", end: 3 },
  ];
  assertEquals(restoreClips(saved, null, { start: 0, end: 0 }), {
    clips: [{ start: 1, end: 2, picked: true }], dropped: 0, trimmed: 0,
  });
  assertEquals(restoreClips(undefined, null, { start: 0, end: 0 }), { clips: [], dropped: 0, trimmed: 0 });
});
