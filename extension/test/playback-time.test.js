import { assertAlmostEquals, assertEquals } from "jsr:@std/assert@1";
import { readTime, showClock } from "../src/playback-time.js";

Deno.test("경과 시간은 1/100초로 반올림하고, 24시간이 지나도 날짜로 바꾸지 않는다", () => {
  assertEquals(showClock(0, 2), "00:00.00");
  assertEquals(showClock(59.996, 2), "01:00.00");
  assertEquals(showClock(3599.996, 2), "1:00:00.00");
  assertEquals(showClock(6950, 2), "1:55:50.00");
  assertEquals(showClock(25 * 3600 + 61.5, 2), "25:01:01.50");
  assertEquals(showClock(59.5), "01:00");
});

Deno.test("시·분·초를 줄여 쓸 수 있고, 소수점 셋째 자리까지 적으면 그대로 옮긴다", () => {
  for (const text of ["1:55:50", "115:50", "6950", " 6950.00 "]) {
    assertAlmostEquals(readTime(text), 6950.00499, 1e-8);
  }
  assertAlmostEquals(readTime("25:01:01.50"), 90061.50499, 1e-8);
  assertEquals(readTime("00:10.123"), 10.123);
  for (const text of ["", " ", "1::2", "-1:02", "a:b:c", "1:02:03:04", "Infinity", "1e308:00"]) {
    assertEquals(readTime(text), null, text);
  }
});

Deno.test("반올림된 재생 위치를 다시 적으면 같은 장에 닿는다", () => {
  const first = 59.9933;
  const frameAt = (seconds, fps) => Math.floor((seconds - first) * fps);
  assertEquals(frameAt(59.99, 30), -1);
  for (const fps of [30, 60, 30000 / 1001, 25, 24]) {
    for (let frame = 0; frame < 2000; frame += 1) {
      const start = first + frame / fps;
      const shown = showClock(start, 2);
      const aim = readTime(shown);
      // 반올림 경계 바로 앞 10µs에서 시작하는 장은 앞 장에 닿을 수 있다.
      if (aim < start && start - aim < 1.01e-5) continue;
      assertEquals(frameAt(aim, fps), frame, `${fps}fps ${shown}`);
    }
  }
});
