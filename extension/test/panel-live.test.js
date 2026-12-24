// 재생 정보 → 페이지 다리 → 패널 → 다운로드 요청·파일 이름을 검사한다.
//   deno test --allow-read extension/test/
import { assert, assertAlmostEquals, assertEquals } from "jsr:@std/assert@1";
import { openPanel } from "./fake-page.js";

const LIVE = { videoId: "LIVE0000000", zero: 1798078748.7743, at: 6950, end: 12757.61 };
const HEAD = { now: "1:55:50.00", end: "3:32:37.61" };

for (const [kind, source] of [
  ["라이브", LIVE],
  ["종료된 방송", { ...LIVE, onAir: false }],
  ["일반 영상", { ...LIVE, zero: null }],
]) {
  Deno.test(`${kind}의 현재 위치·구간·목록·파일명은 모두 영상 경과 시간이다`, async () => {
    // 예전 판은 유튜브에서 1:55:50을 골라도 시계 보정값을 더해 23:56:25.44 등으로 적었다.
    const cached = JSON.stringify({ [source.videoId]: { zero: LIVE.zero, skew: 2.97, at: Date.now() } });
    const page = await openPanel({ ...source, storage: { "ytdl-live-zero": cached } });
    try {
      await page.until(() => page.head().end !== "" && page.range().end === "");
      assertEquals(page.head(), HEAD);
      assertEquals(page.range(), { start: "00:00.00", end: "" });
      await page.type("now", "1:54:59");
      assertAlmostEquals(page.video.currentTime, 6899, 0.01);
      await page.type("start", "1:55:50");
      assertAlmostEquals(page.video.currentTime, LIVE.at, 0.01);
      await page.type("end", "1:56:00");
      assertEquals(page.range(), { start: "1:55:50.00", end: "1:56:00.00" });
      page.addClip();
      assertEquals(page.clips(), ["1:55:50.00~1:56:00.00"]);
      page.save();
      await page.until(() => page.files.length > 0);
      assertEquals(page.requests, [{ start: 6950, end: 6960, liveOffset: 0 }]);
      assertEquals(page.files, ["[1080p60 H.264] 시험 영상 [01-55-50.00~01-56-00.00].mp4"]);
      assert(page.status().includes("1:55:50.00~1:56:00.00 (00:10.00)"), page.status());
      assertEquals(page.storage["ytdl-live-zero"], cached);
      assertEquals(page.asked, []);
    } finally {
      await page.close();
    }
  });
}

Deno.test("라이브 끝을 보고 있으면 지금 위치가 끝을 앞서지 않는다", async () => {
  const page = await openPanel({ ...LIVE, at: LIVE.end + 0.11 });
  try {
    await page.until(() => page.head().end !== "");
    assertEquals(page.head(), { now: "3:32:37.72", end: "3:32:37.72" });
    page.video.currentTime = LIVE.at;
    await page.until(() => page.head().now === HEAD.now);
    assertEquals(page.head(), HEAD);
  } finally {
    await page.close();
  }
});

Deno.test("송출 시각이 늦게 오거나 방송이 끝나도 구간과 머리줄의 기준은 바뀌지 않는다", async () => {
  const page = await openPanel({ ...LIVE, zero: null, onAir: true });
  try {
    await page.until(() => page.head().end !== "" && page.range().end === "");
    await page.type("start", HEAD.now);
    for (const onAir of [true, false]) {
      const end = LIVE.end + (onAir ? 1 : 2);
      await page.go({ ...LIVE, end, onAir }, 0);
      await page.until(() => page.head().end === (onAir ? "3:32:38.61" : "3:32:39.61"));
      assertEquals(page.head().now, HEAD.now);
      assertEquals(page.range(), { start: HEAD.now, end: "" });
    }
    assertEquals(page.asked, []);
    assertEquals(page.storage["ytdl-live-zero"], undefined);
  } finally {
    await page.close();
  }
});

Deno.test("긴 라이브는 유튜브의 경과 시간으로 편집하고, 저장 구간은 되감기 창이 밀려도 같은 장면이다", async () => {
  const storage = { "ytdl-live-zero": "{" };
  const offset = 2506813.533;
  const page = await openPanel({ ...LIVE, offset, storage });
  try {
    await page.until(() => page.head().end !== "" && page.range().end === "");
    assertEquals(page.head(), HEAD);
    await page.type("start", "1:55:50");
    await page.type("end", "1:56:00");
    page.addClip();
    page.save();
    await page.until(() => page.files.length > 0 && storage["ytdl-sections"]);
    assertEquals(page.requests, [{ start: 6950, end: 6960, liveOffset: offset }]);
    assertEquals(page.files, ["[1080p60 H.264] 시험 영상 [01-55-50.00~01-56-00.00].mp4"]);
    for (const saved of [
      JSON.parse(storage["ytdl-sections"])[LIVE.videoId],
      JSON.parse(storage["ytdl-clips"])[LIVE.videoId].clips[0],
    ]) {
      assertEquals(saved.axis, "player");
      assertAlmostEquals(saved.start, offset + 6950, 1e-6);
      assertAlmostEquals(saved.end, offset + 6960, 1e-6);
    }
  } finally {
    await page.close();
  }

  const again = await openPanel({ ...LIVE, offset: offset + 125, at: LIVE.at - 125, storage });
  try {
    await again.until(() => again.clips().length > 0);
    assertEquals(again.head().now, "1:53:45.00");
    assertEquals(again.range(), { start: "1:53:45.00", end: "1:53:55.00" });
    assertEquals(again.clips(), ["1:53:45.00~1:53:55.00"]);
  } finally {
    await again.close();
  }
});

Deno.test("다른 영상으로 전환할 때 이전 플레이어의 offset 으로 새 구간을 잘라내지 않는다", async () => {
  const next = { videoId: "bbbbbbbbbbb", offset: 2000000, at: 100, end: 160 };
  const storage = {
    "ytdl-sections": JSON.stringify({
      [next.videoId]: { axis: "player", start: 2000025, end: 2000040, toEnd: false },
    }),
  };
  const page = await openPanel({ ...LIVE, offset: 2500000, storage });
  try {
    await page.until(() => page.head().end !== "" && page.range().end === "");
    // 구간 저장을 0.4초 미루는 사이에 영상이 바뀐다. 두 영상의 기록이 모두 남아야 한다.
    await page.type("start", "1:55:50");
    await page.go(next, 800);
    const saved = JSON.parse(storage["ytdl-sections"]);
    assertEquals(saved[LIVE.videoId].start, 2506950);
    assertEquals(saved[next.videoId].start, 2000025);
    await page.until(() => page.head().end === "02:40.00");
    assertEquals(page.head().now, "01:40.00");
    assertEquals(page.range(), { start: "00:25.00", end: "00:40.00" });
    await page.go({ videoId: "ccccccccccc", at: 213.35, end: 634.6 }, 0);
    await page.until(() => page.head().end === "10:34.60");
    assertEquals(page.head().now, "03:33.35");
  } finally {
    await page.close();
  }
});
