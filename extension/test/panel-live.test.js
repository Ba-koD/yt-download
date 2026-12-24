// 패널이 라이브 시각을 칸에 어떻게 적는지 끝까지 본다(플레이어 → 페이지 다리 → 패널 글자).
//   deno test --allow-read extension/test/
import { assert, assertAlmostEquals, assertEquals } from "jsr:@std/assert@1";
import { openPanel } from "./fake-page.js";
import { readWall, showWall } from "../src/wall-clock.js";

// 자기 PC 에서 방송 화면에 시계를 찍어 내보낸 라이브(2026-12-24)에서 잰 값.
// 그 PC 의 시계는 표준시보다 2.97초 빨랐다(NTP·`Date`·`X-Walltime-Ms` 세 가지로 확인).
// 화면의 시계가 11:55:06 으로 넘어가는 장이 패널 시각 2154.6667(60fps 의 129280번째 장)이었다.
const LIVE = { videoId: "LIVE0000000", zero: 1798078748.7743, at: 129280 / 60, end: 2340, fast: 2.97 };
const ON_SCREEN = 1798080906;
// 화면이 유튜브에 닿기까지 걸린 시간. 이만큼은 패널이 늦게 적는다.
const DELAY = 0.41;
// 서버 시각을 초 단위로만 알 수 있어서 남는 오차.
const CLOSE = 0.2;
// 한 장(1/60초)을 1/100초로 적었을 때 벌어질 수 있는 만큼.
const FRAME = 0.021;

const isWall = (text) => /^\d\d:\d\d:\d\d\.\d\d$/.test(text);
const wall = (text) => readWall(text, ON_SCREEN);

Deno.test("라이브 시각은 이 컴퓨터 시계로 적는다 — 화면에 찍힌 시계와 맞는다", async () => {
  const page = await openPanel(LIVE);
  try {
    await page.until(() => isWall(page.head().now));
    // 고치기 전에는 11:55:03.44 로, 화면보다 2.56초 앞선 시각이 떴다.
    assertAlmostEquals(wall(page.head().now), ON_SCREEN + DELAY, CLOSE);

    // 머리줄의 지금과 끝은 같은 축이다. 전에는 `12:00:11.48 / 41:32.20` 처럼 시각과 길이가 섞였다.
    const { now, end } = page.head();
    assert(isWall(end), end);
    assertAlmostEquals(wall(end) - wall(now), LIVE.end - LIVE.at, 0.02);

    // 시작·끝 칸도 같은 시계다. 손대지 않은 구간은 방송 맨 앞부터 끝까지(끝 칸은 빈칸)다.
    await page.until(() => page.range().end === "");
    assertAlmostEquals(wall(now) - wall(page.range().start), LIVE.at, 0.02);

    // 다른 자리를 보다가 칸에 보이던 숫자를 적으면 바로 그 장으로 돌아온다.
    page.video.currentTime = LIVE.at - 600;
    await page.until(() => page.head().now !== now);
    assertAlmostEquals(wall(now) - wall(page.head().now), 600, 0.02);
    await page.type("start", now);
    assertAlmostEquals(page.video.currentTime, LIVE.at, FRAME);
    assertAlmostEquals(wall(page.range().start), wall(now), FRAME);

    // 화면에 찍힌 시계를 읽고 적으면 그 장면 근처로 간다. 전에는 2.56초 뒤 장면이었다.
    await page.type("start", showWall(ON_SCREEN));
    assertAlmostEquals(page.video.currentTime, LIVE.at, DELAY + CLOSE);
  } finally {
    await page.close();
  }
});

Deno.test("라이브 맨 끝을 보고 있어도 지금이 끝을 앞서지 않는다", async () => {
  // 끝은 0.4초마다만 온다. 실측: 지금 12:33:11.49 에 끝은 12:33:11.38 이었다.
  const page = await openPanel({ ...LIVE, at: LIVE.end + 0.11 });
  try {
    await page.until(() => isWall(page.head().now));
    assertEquals(page.head().end, page.head().now);
    // 되감으면 받을 수 있는 끝을 적는다.
    page.video.currentTime = LIVE.end - 30;
    await page.until(() => page.head().now !== page.head().end);
    assertAlmostEquals(wall(page.head().end) - wall(page.head().now), 30, FRAME);
  } finally {
    await page.close();
  }
});

Deno.test("보정 없이 기억한 옛 원점은 다시 재고, 한 번 잰 뒤로는 새로고침해도 같은 숫자다", async () => {
  // 예전 판이 이 방송에 남긴 기록 그대로다(`ytdl-live-zero`).
  const storage = {
    "ytdl-live-zero": JSON.stringify({ [LIVE.videoId]: { zero: LIVE.zero, at: Date.now() - 60_000 } }),
  };
  const first = await openPanel({ ...LIVE, storage });
  let shown;
  try {
    await first.until(() => isWall(first.head().now));
    shown = first.head().now;
    assertAlmostEquals(wall(shown), ON_SCREEN + DELAY, CLOSE);
    assert(first.asked.length > 0);
  } finally {
    await first.close();
  }

  // 새로고침하면 offset 이 바뀐다. 같은 장면은 패널 시각만 달라진다.
  const again = await openPanel({ ...LIVE, offset: 125, at: LIVE.at - 125, end: LIVE.end - 125, storage });
  try {
    await again.until(() => isWall(again.head().now));
    assertEquals(again.head().now, shown);
    assertEquals(again.asked.length, 0);
  } finally {
    await again.close();
  }
});

Deno.test("서버 시각을 물을 수 없으면 유튜브가 준 시각 그대로 적고, 기억하지 않는다", async () => {
  const page = await openPanel({ ...LIVE, serverDown: true });
  try {
    await page.until(() => isWall(page.head().now));
    assertAlmostEquals(wall(page.head().now), LIVE.zero + LIVE.at, 0.02);
    assertEquals(page.storage["ytdl-live-zero"], undefined);
  } finally {
    await page.close();
  }
});

Deno.test("다른 영상으로 옮겨도 이전 방송의 시각이 남지 않는다", async () => {
  const page = await openPanel(LIVE);
  try {
    await page.until(() => isWall(page.head().now));
    const fast = wall(page.head().now) - LIVE.zero - LIVE.at;
    const asked = page.asked.length;

    // 두 시간 뒤에 시작한 다른 라이브. 주소가 바뀐 뒤에도 플레이어는 한동안 이전 방송의 값을 준다.
    const other = { videoId: "bbbbbbbbbbb", zero: LIVE.zero + 7200, at: 100, end: 160 };
    await page.go(other, 1600);
    await page.settle(900); // 재생 상태는 0.4초마다 온다
    assertAlmostEquals(wall(page.head().now), other.zero + fast + other.at, 0.02);
    assertAlmostEquals(wall(page.head().end), other.zero + fast + other.end, 0.02);
    // 시계 차이는 영상이 아니라 이 컴퓨터의 것이다. 방송마다 다시 묻지 않는다.
    assertEquals(page.asked.length, asked);

    // 일반 영상으로 옮기면 지금 위치와 길이다.
    await page.go({ videoId: "ccccccccccc", at: 213.35, end: 634.6 }, 1600);
    await page.settle(900);
    assertEquals(page.head(), { now: "03:33.35", end: "10:34.60" });
  } finally {
    await page.close();
  }
});

Deno.test("시계 차이를 재는 사이 다른 방송으로 옮기면 새 방송의 원점으로 적는다", async () => {
  const page = await openPanel(LIVE);
  try {
    await page.until(() => page.asked.length > 0);
    const other = { videoId: "bbbbbbbbbbb", zero: LIVE.zero + 7200, at: 100, end: 160 };
    await page.go(other, 0);
    await page.until(() => isWall(page.head().now) && page.range().end === "");
    await page.settle(500);
    assertAlmostEquals(wall(page.head().now), other.zero + LIVE.fast + other.at, CLOSE);
    const { zero } = JSON.parse(page.storage["ytdl-live-zero"])[other.videoId];
    assertAlmostEquals(zero, other.zero, 0.01);
  } finally {
    await page.close();
  }
});

Deno.test("일반 영상의 머리줄은 예전처럼 지금 위치와 길이다", async () => {
  const page = await openPanel({ videoId: "aaaaaaaaaaa", at: 213.35, end: 634.6 });
  try {
    await page.until(() => page.head().end !== "");
    assertEquals(page.head(), { now: "03:33.35", end: "10:34.60" });
    assertEquals(page.asked.length, 0);
  } finally {
    await page.close();
  }
});
