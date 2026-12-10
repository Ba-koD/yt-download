import { assert, assertAlmostEquals, assertEquals } from "jsr:@std/assert@1";
import { panelOf, readWall, showWall, steadyZero, wallDate, wallLabel, wallOf, zeroOf } from "../src/wall-clock.js";

// 타임스퀘어 24시간 방송(ZxCeWQ3Lcig)에서 잰 값. 패널 시각 = current − offset.
const head = { current: 2555083.5229024943 - 2506813.533, offset: 2506813.533, ingestion: 1796889281.548191 };
const back90m = { current: 2549683.636689 - 2506813.533, offset: 2506813.533, ingestion: 1796883881.638295 };

// 이 컴퓨터 시간대로 만든 시각(유닉스 초). 시험이 어느 시간대에서 돌든 같은 뜻이 되게 한다.
const local = (y, mo, d, h, mi, s) => new Date(y, mo - 1, d, h, mi, Math.floor(s)).getTime() / 1000 + (s % 1);

Deno.test("ingestionTime − 절대 시각이 원점이고, 90분 되돌려도 70ms 안쪽이다", () => {
  assertAlmostEquals(zeroOf(head), 1794334198.025, 1e-3);
  assertAlmostEquals(zeroOf(back90m), zeroOf(head), 0.07);
  // 라이브 표시가 없거나(처음 몇 초) 일반 영상이면 모른다.
  assertEquals(zeroOf({ current: 10, offset: 0, ingestion: null }), null);
  assertEquals(zeroOf(null), null);
});

Deno.test("기억한 원점을 계속 쓴다 — 창 안의 계단(3.7초)이 있어도 숫자가 흔들리지 않게", () => {
  const now = 1796889712396;
  const kept = { zero: 1794334198.077, at: now - 60_000 };
  assertEquals(steadyZero(1794334198.07, kept, now), kept);
  // 실측: 같은 방송을 07시 자리에서 다시 재면 3.6초 작게 나왔다. 그래도 바꾸지 않는다.
  assertEquals(steadyZero(1794334194.432, kept, now), kept);
  // 처음이면 새로 잰 것을, 재지 못했으면 기억한 것을 쓴다.
  assertEquals(steadyZero(1794334198.07, null, now), { zero: 1794334198.07, at: now });
  assertEquals(steadyZero(null, kept, now), kept);
  assertEquals(steadyZero(null, null, now), null);
});

Deno.test("방송을 새로 시작했거나 되감기 창보다 오래됐으면 다시 잰다", () => {
  const now = 1796889712396;
  const kept = { zero: 1794334198.077, at: now - 60_000 };
  // 다시 시작한 방송은 시간축이 몇 시간씩 달라진다.
  assertEquals(steadyZero(1794335000, kept, now), { zero: 1794335000, at: now });
  const old = { zero: 1794334198.077, at: now - 13 * 3600 * 1000 };
  assertEquals(steadyZero(1794334194.432, old, now), { zero: 1794334194.432, at: now });
});

Deno.test("새로고침으로 offset 이 바뀌어도 같은 장면은 같은 실제 시각이다", () => {
  const zero = 1794334198.025;
  const before = { zero, offset: 2506333.533 };
  const after = { zero, offset: 2506458.533 }; // 2분 뒤 새로고침(실측 +125초)
  // 패널 45060 과 44935 는 같은 장면이었다(프레임 평균 절대차 0).
  assertAlmostEquals(wallOf(45060, before), wallOf(44935, after), 1e-6);
  assertAlmostEquals(panelOf(wallOf(45060, before), after), 44935, 1e-6);
});

Deno.test("적은 대로 다시 읽힌다(1/100초)", () => {
  for (const wall of [1796889281.548191, local(2026, 12, 10, 0, 0, 0.004), local(2026, 12, 10, 23, 59, 59.996)]) {
    const text = showWall(wall, 2);
    assertAlmostEquals(readWall(text, wall), Math.round(wall * 100) / 100, 1e-6);
  }
});

Deno.test("시는 늘 두 자리고, 반올림은 쪼개기 전에 한 번만 한다", () => {
  assertEquals(showWall(local(2026, 12, 10, 0, 12, 5.5), 2), "00:12:05.50");
  assertEquals(showWall(local(2026, 12, 10, 16, 3, 59.996), 2), "16:04:00.00");
  assertEquals(showWall(local(2026, 12, 10, 16, 3, 59.4)), "16:03:59");
  assertEquals(wallLabel(local(2026, 12, 10, 16, 3, 9.25)), "16-03-09.25");
  assertEquals(wallDate(local(2026, 1, 2, 3, 4, 5)), "2026-01-02");
});

Deno.test("날짜가 없으니 지금 보는 자리에서 가장 가까운 날로 본다", () => {
  const justAfterMidnight = local(2026, 12, 10, 0, 0, 30);
  assertEquals(readWall("23:59:50.00", justAfterMidnight), local(2026, 12, 9, 23, 59, 50));
  assertEquals(readWall("00:01:00", justAfterMidnight), local(2026, 12, 10, 0, 1, 0));
  const lateEvening = local(2026, 12, 10, 23, 50, 0);
  assertEquals(readWall("00:10:00", lateEvening), local(2026, 12, 11, 0, 10, 0));
});

Deno.test("시·분·초를 다 적지 않았거나 말이 안 되는 시각은 거절한다", () => {
  const near = local(2026, 12, 10, 12, 0, 0);
  for (const text of ["", "12:05", "1:02:03:04", "24:00:00", "12:60:00", "12:00:60", "a:b:c", "-1:00:00", "12::00", "1.5:00:00"]) {
    assertEquals(readWall(text, near), null, text);
  }
  assert(readWall(" 9:05:03.5 ", near) !== null);
});
