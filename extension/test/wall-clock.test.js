import { assert, assertAlmostEquals, assertEquals } from "jsr:@std/assert@1";
import {
  aimTyped,
  clockOf,
  INSIDE,
  measureSkew,
  panelOf,
  readWall,
  showWall,
  skewOf,
  steadyZero,
  wallDate,
  wallLabel,
  wallOf,
  zeroOf,
} from "../src/wall-clock.js";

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
  const kept = { zero: 1794334198.077, at: now - 60_000, skew: 0.3 };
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
  const kept = { zero: 1794334198.077, at: now - 60_000, skew: 0.3 };
  // 다시 시작한 방송은 시간축이 몇 시간씩 달라진다.
  assertEquals(steadyZero(1794335000, kept, now), { zero: 1794335000, at: now });
  const old = { zero: 1794334198.077, at: now - 13 * 3600 * 1000, skew: 0.3 };
  assertEquals(steadyZero(1794334194.432, old, now), { zero: 1794334194.432, at: now });
});

Deno.test("이 컴퓨터 시계와의 차이 없이 적힌 옛 원점은 쓰지 않는다", () => {
  const now = 1798081117705;
  const old = { zero: 1798078748.7743375, at: 1798080957691 }; // 예전 판이 남긴 기록 그대로
  assertEquals(steadyZero(1798078748.7664, old, now), { zero: 1798078748.7664, at: now });
  assertEquals(steadyZero(null, old, now), null);
  const progress = { current: 2154.6667, offset: 0, ingestion: 1798080903.441, live: true };
  assertEquals(clockOf(progress, old), null);
  assertEquals(clockOf(progress, { ...old, skew: 2.97 }), { zero: old.zero + 2.97, offset: 0 });
});

Deno.test("라이브가 아니면 방송 시각으로 적지 않는다 — 라이브 표시가 비어도 offset 이 있으면 라이브다", () => {
  const kept = { zero: 1794334198.077, at: 0, skew: -1.5 };
  assertEquals(clockOf({ current: 10, offset: 0, ingestion: 0, live: false }, kept), null);
  assertEquals(clockOf({ current: 10, offset: 2506813.533, ingestion: 0, live: false }, kept), {
    zero: 1794334196.577,
    offset: 2506813.533,
  });
  assertEquals(clockOf(null, kept), null);
  assertEquals(clockOf({ current: 10, offset: 0, ingestion: 1, live: true }, null), null);
});

Deno.test("서버의 `Date` 몇 번으로 이 컴퓨터 시계가 얼마나 빠른지 안다", () => {
  // 방송하던 컴퓨터에서 유튜브에 물은 네 번 그대로. 같은 때 NTP 로 잰 값은 2.965초였다.
  const samples = [
    { sent: 1798081542.412, got: 1798081542.528, server: 1798081539 },
    { sent: 1798081542.764, got: 1798081542.804, server: 1798081539 },
    { sent: 1798081543.041, got: 1798081543.078, server: 1798081540 },
    { sent: 1798081543.315, got: 1798081543.354, server: 1798081540 },
  ];
  assertAlmostEquals(skewOf(samples), 2.965, 0.05);
  // 한 번이면 1초 넓이의 가운데다.
  assertAlmostEquals(skewOf(samples.slice(0, 1)), 2.97, 0.6);
  assertEquals(skewOf([]), null);
  // 재는 사이 시계가 고쳐지면(3초 뒤로) 겹치는 자리가 없다. 틀린 값을 내느니 모른다고 한다.
  assertEquals(skewOf([...samples, { sent: 1798081540.6, got: 1798081540.64, server: 1798081540 }]), null);
});

Deno.test("빠르든 느리든, 어느 순간에 묻든 차이를 0.25초 안쪽으로 잰다", () => {
  for (const skew of [-7200.4, -3.3, -0.05, 0, 0.41, 2.965, 86400.7]) {
    for (const trip of [0.02, 0.09, 0.2]) {
      for (let phase = 0; phase < 1; phase += 0.037) {
        const samples = [];
        let sent = 1798081542 + phase;
        for (let at = 0; at < 6; at += 1) {
          // 서버는 묻고 답을 받는 사이 어딘가에서 제 시각을 초 단위로 버려 적는다.
          samples.push({ sent, got: sent + trip, server: Math.floor(sent + trip * 0.7 - skew) });
          sent += trip + 0.17;
        }
        assertAlmostEquals(skewOf(samples), skew, 0.25, `${skew} ${trip} ${phase}`);
      }
    }
  }
});

Deno.test("답을 못 받은 물음은 빼고 재고, 하나도 못 받으면 모른다", async () => {
  let turn = 0;
  const flaky = async () => {
    turn += 1;
    if (turn % 2) throw new TypeError("Failed to fetch");
    return turn === 2 ? null : Math.floor(Date.now() / 1000 - 5);
  };
  const [some, none] = await Promise.all([
    measureSkew(flaky),
    measureSkew(() => Promise.reject(new Error("막힘"))),
  ]);
  assertAlmostEquals(some, 5, 0.6);
  assertEquals(none, null);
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

// 장 시작 시각들(`phase + i × 길이`) 가운데 `t` 를 담은 장의 번호.
const frameAt = (t, phase, length) => Math.floor((t - phase) / length);

Deno.test("칸에 보이는 시각을 그대로 다시 적으면 같은 장으로 간다", () => {
  const clock = { zero: 1794334198.093267, offset: 2508868.533 };
  const near = wallOf(45333, clock);
  // 실측: 16:40:00.00 을 적어 닿은 장(패널 45333.3737 을 담은 30fps 장)이 `16:39:59.99` 로 보였고,
  // 그 숫자 그대로 옮기면 앞 장(`16:39:59.96`)이 떴다. 그 장은 …59.9933 에 시작한다.
  const first = 45333.373733 - 0.0067;
  // 시·분은 시험을 돌리는 컴퓨터의 시간대마다 다르다(한국에서는 16:39).
  const shown = showWall(wallOf(first, clock), 2);
  assert(shown.endsWith(":59.99"), shown);
  const before = panelOf(readWall(shown, near), clock);
  assertEquals(frameAt(before, first, 1 / 30), -1);
  assertEquals(frameAt(panelOf(aimTyped(readWall(shown, near), shown), clock), first, 1 / 30), 0);

  let edge = 0;
  for (const fps of [30, 60, 30000 / 1001, 25, 24]) {
    const step = 1 / fps;
    for (let i = 0; i < 2000; i += 1) {
      const wall = wallOf(first + i * step, clock);
      // 반올림 경계 바로 앞(겨누는 자리보다 뒤)에서 시작하는 장은 앞 장에 닿는다 — 알고 둔 한계.
      if ((Math.round(wall * 100) + 0.5) / 100 - wall < 2 * INSIDE) {
        edge += 1;
        continue;
      }
      const text = showWall(wall, 2);
      const aim = panelOf(aimTyped(readWall(text, near), text), clock);
      assertEquals(frameAt(aim, first, step), i, `${fps}fps ${text}`);
    }
  }
  assert(edge <= 10, `경계 바로 앞에서 시작한 장이 너무 많다: ${edge}`);
});

Deno.test("일반 영상의 시각도 같다(1/100초 반올림)", () => {
  const shown = (t) => Math.round(t * 100) / 100;
  for (const step of [1 / 24, 1 / 30, 1 / 60]) {
    for (let i = 0; i < 600; i += 1) {
      const start = 0.0123 + i * step;
      const value = shown(start);
      assertEquals(frameAt(aimTyped(value, value.toFixed(2)), 0.0123, step), i);
    }
  }
});

Deno.test("장 경계가 없는 시각은 그 시각을 담은 장으로, 셋째 자리까지 적으면 그대로 간다", () => {
  const step = 1 / 30;
  // 16:40:00.00 근처에는 장이 시작하지 않는다(…59.9933, …00.0267) — 00.00 을 담은 장으로.
  assertEquals(frameAt(aimTyped(10, "10.00"), 9.9933, step), frameAt(10, 9.9933, step));
  assertEquals(frameAt(aimTyped(10, "10"), 9.9933, step), frameAt(10, 9.9933, step));
  assertEquals(aimTyped(10.123, "00:10.123"), 10.123);
  assertEquals(aimTyped(null, ""), null);
});
