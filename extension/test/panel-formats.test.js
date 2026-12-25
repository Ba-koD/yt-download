// 패널에서 고른 화질·소리·내용이 그대로 받기에 넘어가고, 구간마다 기억되는지 확인한다.
//   deno test --allow-read extension/test/
import { assert, assertEquals, assertThrows } from "jsr:@std/assert@1";
import { openPanel } from "./fake-page.js";
import { readFormats } from "../src/innertube.js";
import { discardChunks, listLeftovers, openMemory, outputKey } from "../src/store.js";

const PAGE = { videoId: "FORMATS0000", at: 0, end: 600 };
const video = (id, qualityLabel, codec) => ({
  id, itag: parseInt(id), mimeType: "video/mp4", qualityLabel, codec, contentLength: Number(parseInt(id)) * 100,
});
const audio = (id, label) => ({ id, itag: parseInt(id), mimeType: "audio/mp4", codec: "mp4a", label, contentLength: 5 });
const FORMATS = {
  video: [video("337", "2160p60 HDR", "vp9.2"), video("299", "1080p60", "avc1")],
  audio: [audio("140", "128kbps AAC"), audio("140-drc", "128kbps AAC 안정적인 볼륨"), audio("251-ko.3", "한국어 더빙 148kbps Opus")],
};

/** 패널을 띄우고, 화질 목록이 온 뒤에 `work` 를 한다. */
async function withPanel(options, work) {
  const page = await openPanel({ ...PAGE, formats: () => FORMATS, ...options });
  try {
    // 끝 칸이 비는 것은 "맨 끝까지"라는 뜻이다. 처음 구간이 그렇게 정해진 뒤에 손댄다.
    await page.until(() => page.head().end !== "" && page.range().end === "" && page.select("quality").value !== "");
    await work(page);
  } finally {
    await page.close();
  }
}

/** 받기에 넘어간 포맷들. */
const picked = (order) => [order.videoFormat?.id ?? null, order.audioFormat?.id ?? null];

async function saveOne(page, press = page.save) {
  const before = page.files.length;
  press();
  await page.until(() => page.files.length > before);
  return [picked(page.orders.at(-1)), page.files.at(-1)];
}

Deno.test("화질·소리·내용을 고르면 그 포맷만 받기에 넘어간다", async () => {
  await withPanel({}, async (page) => {
    await page.type("start", "10");
    await page.type("end", "20");
    assertEquals(page.select("quality").labels, ["2160p60 HDR VP9", "1080p60 H.264"]);
    assertEquals(page.select("sound").labels, FORMATS.audio.map(({ label }) => label));
    const span = "시험 영상 [00-00-10.00~00-00-20.00]";
    assertEquals(await saveOne(page), [["337", "140"], `[2160p60 HDR VP9] ${span}.mp4`]);

    page.select("quality").pick("299");
    page.select("sound").pick("251-ko.3");
    assertEquals(await saveOne(page), [["299", "251-ko.3"], `[1080p60 H.264 + 한국어 더빙 148kbps Opus] ${span}.mp4`]);

    // 영상만 받을 때는 소리 칸이 없고, 소리만 받을 때는 화질 칸이 소리 목록이 된다.
    page.select("media").pick("video");
    assert(page.select("sound").hidden);
    assertEquals(await saveOne(page), [["299", null], `[1080p60 H.264] ${span} [영상만].mp4`]);
    page.select("media").pick("audio");
    assert(page.select("sound").hidden);
    page.select("quality").pick("140-drc");
    assertEquals(await saveOne(page), [[null, "140-drc"], `[128kbps AAC 안정적인 볼륨] ${span}.m4a`]);
    page.select("media").pick("merged");
    assert(!page.select("sound").hidden);
  });
});

Deno.test("선택 범위가 원본을 벗어난 경우에만 실제 저장 범위와 제외 안내를 함께 표시한다", async () => {
  for (const [mediaStart, mediaEnd] of [[10, 20], [10.12, 20], [10, 19.87]]) {
    const receive = () => ({ file: new Blob(["video"]), mediaStart, mediaEnd, mediaSeconds: mediaEnd - mediaStart });
    await withPanel({ receive }, async (page) => {
      await page.type("start", "10");
      await page.type("end", "20");
      const [, file] = await saveOne(page);
      assert(file.includes(`[00-00-${mediaStart.toFixed(2)}~00-00-${mediaEnd.toFixed(2)}]`));
      assertEquals(page.status().includes("원본에 없는 부분은 제외했습니다"), mediaStart > 10 || mediaEnd < 20);
    });
  }
});

Deno.test("같은 구간도 화질·더빙·내용이 다르면 완성본을 따로 보관한다", async () => {
  const names = new Map();
  const disk = { ...openMemory(), kind: "disk", rememberName: (key, name) => names.set(key, name) };
  await withPanel({ openBest: () => disk }, async (page) => {
    await page.type("start", "10");
    await page.type("end", "20");
    for (const [what, choice] of [["quality", "337"], ["quality", "299"], ["sound", "251-ko.3"], ["media", "video"]]) {
      page.select(what).pick(choice);
      await saveOne(page);
    }
    assertEquals([...names.values()], page.files);
    await saveOne(page);
    assertEquals(names.size, 4);
  });
});

Deno.test("완성본은 같은 시작점 뒤의 모든 구간과 라이브의 되감기 범위를 구별한다", async () => {
  const key = (end, offset) => outputKey(FORMATS.video[0], null, [{ start: 0, end: 5 }, { start: 10, end }], offset);
  const first = await key(15, 100);
  assert(first !== await key(16, 100));
  assert(first !== await key(15, 101));
  assertEquals(first, await outputKey(FORMATS.video[0], null, [{ start: 100, end: 105 }, { start: 110, end: 115 }], 0));
});

Deno.test("소리가 하나뿐이면 소리 칸을 보이지 않는다", async () => {
  await withPanel({ formats: () => ({ ...FORMATS, audio: FORMATS.audio.slice(0, 1) }) }, (page) => {
    assert(page.select("sound").hidden);
  });
});

Deno.test("소리 없이 올린 영상도 받을 수 있고, 소리만 고르면 없다고 말한다", async () => {
  await withPanel({ formats: () => ({ ...FORMATS, audio: [] }) }, async (page) => {
    await page.type("start", "1");
    assertEquals((await saveOne(page))[0], ["337", null]);
    page.select("media").pick("audio");
    page.save();
    await page.until(() => page.status().includes("소리가 없는 영상"));
    assertEquals(page.orders.length, 1);
  });
});

Deno.test("구간마다 화질·소리·내용을 기억하고, 새로고침해도 그대로 받는다", async () => {
  const storage = {};
  const notes = [
    "2160p60 HDR VP9 · 영상+소리",
    "1080p60 H.264 + 한국어 더빙 148kbps Opus · 영상+소리",
    "128kbps AAC 안정적인 볼륨 · 소리만",
  ];
  await withPanel({ storage }, async (page) => {
    const add = async (start, end, choices) => {
      for (const [which, value] of choices) page.select(which).pick(value);
      await page.type("start", start);
      await page.type("end", end);
      page.addClip();
    };
    await add("10", "20", []);
    await add("30", "40", [["quality", "299"], ["sound", "251-ko.3"]]);
    await add("50", "55", [["media", "audio"], ["quality", "140-drc"]]);
    assertEquals(page.clipNotes(), notes);
  });
  await withPanel({ storage }, async (page) => {
    await page.until(() => page.clips().length === 3);
    assertEquals(page.clipNotes(), notes);
    // 눌러서 편집하면 그 구간의 설정이 칸에 되돌아온다.
    const shown = () => ["media", "quality", "sound"].map((which) => page.select(which).value);
    page.openClip(1);
    assertEquals(shown(), ["merged", "299", "251-ko.3"]);
    page.openClip(0);
    assertEquals(shown(), ["merged", "337", "140"]);
    page.openClip(2);
    assertEquals(shown().slice(0, 2), ["audio", "140-drc"]);
    // 고치면 그 구간에 적힌다.
    page.select("quality").pick("140");
    assertEquals(page.clipNotes()[2], "128kbps AAC · 소리만");

    page.press("따로 저장");
    await page.until(() => page.files.length === 3);
    assertEquals(page.orders.map(picked), [["337", "140"], ["299", "251-ko.3"], [null, "140"]]);
    await page.until(() => page.status().includes("모두 저장"));
  });
});

Deno.test("이어붙이면 첫 구간의 설정으로 맞추고, 달랐으면 알려준다", async () => {
  const clip = (start, end, rest) => ({ start, end, picked: true, axis: "player", ...rest });
  const join = async (clips) => {
    const storage = { "ytdl-clips": JSON.stringify({ [PAGE.videoId]: { clips, at: Date.now() } }) };
    let seen;
    await withPanel({ storage }, async (page) => {
      await page.until(() => page.clips().length === clips.length);
      const [formats, name] = await saveOne(page, () => page.press("이어붙여"));
      await page.until(() => !page.status().includes("중"));
      seen = { formats, name, status: page.status(), clips: page.orders[0].clips.map(({ start, end }) => [start, end]), at: page.requests[0] };
    });
    return seen;
  };
  const dub = { mode: "merged", itag: "299", sound: "251-ko.3" };
  const same = await join([clip(30, 40, dub), clip(10, 20, dub)]);
  assertEquals(same.formats, ["299", "251-ko.3"]);
  assertEquals(same.clips, [[10, 20], [30, 40]]);
  // 화면의 구간이 아니라 고른 구간들의 처음과 끝을 받는다.
  assertEquals(same.at, { start: 10, end: 40, liveOffset: 0 });
  assertEquals(same.name, "[1080p60 H.264 + 한국어 더빙 148kbps Opus] 시험 영상 [00-00-10.00~00-00-40.00] [구간 2개] [정밀 이어붙이기 · PCM].mp4");
  assert(!same.status.includes("설정이 달라"), same.status);

  // 소리만 다른 것도 다른 설정이다.
  const mixed = await join([clip(10, 20, dub), clip(30, 40, { ...dub, sound: "140" })]);
  assertEquals(mixed.formats, ["299", "251-ko.3"]);
  assert(mixed.status.includes("설정이 달라"), mixed.status);

  for (const [mode, itag, formats] of [["video", "337", ["337", null]], ["audio", "140-drc", [null, "140-drc"]]]) {
    assertEquals((await join([clip(10, 20, { mode, itag }), clip(30, 40, { mode, itag })])).formats, formats);
  }
});

Deno.test("예전 판이 담아 둔 구간(번호만 적힌 것)도 같은 화질과 기본 소리로 받는다", async () => {
  const clips = [{ start: 10, end: 20, picked: true, axis: "player", mode: "merged", itag: "299" }];
  const storage = { "ytdl-clips": JSON.stringify({ [PAGE.videoId]: { clips, at: Date.now() } }) };
  await withPanel({ storage }, async (page) => {
    await page.until(() => page.clips().length === 1);
    assertEquals(page.clipNotes(), ["1080p60 H.264 · 영상+소리"]);
    page.select("sound").pick("251-ko.3");
    page.openClip(0);
    assertEquals(page.select("sound").value, "140");
    assertEquals((await saveOne(page, () => page.press("따로 저장")))[0], ["299", "140"]);
  });
});

function storedClips(...settings) {
  const clips = settings.map((setting, i) => ({
    start: 10 + 20 * i, end: 20 + 20 * i, picked: true, mode: "merged", itag: "299", ...setting,
  }));
  return { "ytdl-clips": JSON.stringify({ [PAGE.videoId]: { clips, at: Date.now() } }) };
}

Deno.test("시작과 끝은 현재 위치에서 지정하고 저장 설정과 보관함을 열어도 유지한다", async () => {
  await withPanel({}, async (page) => {
    const ui = page.ui;
    assert(ui("settings").hidden && ui("leftovers").hidden);
    assertEquals(ui("leftovers").parentElement, ui("editor").parentElement);
    const [start, end] = ui("editor").querySelectorAll(".ytdl-mark");
    assertEquals([start.textContent, end.textContent], ["시작점 지정", "끝점 지정"]);
    page.video.currentTime = 21.25;
    start.click();
    page.video.currentTime = 37.5;
    end.click();
    const range = { start: "00:21.25", end: "00:37.50" };
    assertEquals(page.range(), range);
    ui("settings-toggle").click();
    assert(!ui("settings").hidden);
    page.select("quality").pick("299");
    page.select("sound").pick("251-ko.3");
    ui("settings-toggle").click();
    assert(ui("settings").hidden);
    assertEquals(ui("format-summary").textContent, "영상+소리  ·  1080p60 H.264  ·  한국어 더빙 148kbps Opus");
    ui("library-toggle").click();
    assert(ui("editor").hidden && !ui("leftovers").hidden);
    ui("library-toggle").click();
    assert(!ui("editor").hidden && ui("leftovers").hidden);
    assertEquals(page.range(), range);
    for (const edge of ui("editor").querySelectorAll(".ytdl-edge")) edge.click();
    assertEquals(page.range(), { start: "00:00.00", end: "" });
  });
});

Deno.test("구간 목록은 겹친 길이를 한 번만 세고 편집 완료가 구간을 복제하지 않는다", async () => {
  await withPanel({ storage: storedClips({}, { start: 16 }, { start: 42 }) }, async (page) => {
    const ui = page.ui;
    assertEquals(ui("summary").textContent, "3/3개 선택 · 이어붙인 길이 00:48.00");
    // 본문이 길어져도 저장 버튼은 스크롤 영역 밖의 하단에 남는다.
    const footer = ui("side-foot");
    assert(footer.parentElement === ui("panel") && !footer.hidden);
    assert(footer.querySelector(".ytdl-each") && footer.querySelector(".ytdl-join"));
    ui("library-toggle").click();
    assert(footer.hidden);
    ui("library-toggle").click();
    assert(!footer.hidden);
    page.toggleClip(2);
    assertEquals(ui("summary").textContent, "2/3개 선택 · 이어붙인 길이 00:30.00");
    assert(ui("join-note").hidden);
    page.press("전체 선택");
    assert(!ui("join-note").hidden);
    ui("clips-toggle").click();
    assert(ui("clip-content").hidden && footer.hidden);
    ui("clips-toggle").click();
    assert(!footer.hidden);
    page.openClip(0);
    await page.type("start", "12");
    page.addClip();
    assertEquals(page.clips().length, 3);
    assertEquals(page.clips()[0], "00:12.00~00:20.00");
    page.press("전체 해제");
    assertEquals(ui("summary").textContent, "0/3개 선택");
    assert(ui("join").disabled && ui("each").disabled);
  });
});

Deno.test("조각 삭제는 트랙 폴더만 지우고 완성본, 파일명과 다른 영상은 남긴다", async () => {
  const original = Object.getOwnPropertyDescriptor(navigator, "storage");
  const folder = (files) => ({
    kind: "directory",
    entries: () => Object.entries(files),
    getDirectoryHandle: (name) => Promise.resolve(files[name]),
    getFileHandle: (name) => Promise.resolve(files[name]),
    removeEntry: (name) => Promise.resolve(delete files[name]),
  });
  const file = (text) => ({ kind: "file", getFile: () => Promise.resolve(new Blob([text])) });
  const home = {
    140: folder({ q1: file("abc") }), 308: folder({ q2: file("def") }),
    "out-demo.mp4": file("movie"), "out-demo.name": file("완성본.mp4"), stamp: file("12"),
  };
  const root = folder({ "ytdl-media": folder({
    [PAGE.videoId]: folder(home), other: folder({ 251: folder({ q3: file("opus") }) }),
  }) });
  const storage = { getDirectory: () => Promise.resolve(root) };
  Object.defineProperty(navigator, "storage", { configurable: true, value: storage });
  try {
    assertEquals((await listLeftovers()).map((item) => item.chunks), [2, 1]);
    await discardChunks(PAGE.videoId);
    const items = await listLeftovers();
    assertEquals(items.map((item) => item.chunks), [0, 1]);
    assertEquals(items[0].outputs, [{ key: "demo", name: "완성본.mp4", bytes: 5 }]);
    assertEquals(items[0].usedAt, 12);
  } finally {
    if (original) Object.defineProperty(navigator, "storage", original);
    else delete navigator.storage;
  }
});

Deno.test("보관함은 영상별로 구분하고 조각 삭제가 같은 영상의 완성본을 지우지 않는다", async () => {
  const current = { videoId: PAGE.videoId, chunks: 3, bytes: 456, outputs: [{ key: "sample", bytes: 45 }] };
  const other = { videoId: "other", outputs: [{ key: "other", bytes: 32 }] };
  const calls = [];
  const store = {
    listLeftovers: () => Promise.resolve([other, current]),
    discardChunks: (id) => { calls.push(id); current.chunks = 0; },
    discard: () => { throw new Error("영상 전체 삭제 금지"); },
  };
  await withPanel({ store }, async (page) => {
    const ui = page.ui;
    ui("library-toggle").click();
    const list = ui("leftover-list");
    await page.until(() => list.children.length === 2);
    list.children[1].querySelector(".ytdl-clip-del").click();
    await page.until(() => list.children.length === 1);
    assertEquals(calls, [PAGE.videoId]);
    assertEquals(page.outputs().length, 1);
    ui("all-videos").click();
    assertEquals(page.outputs().length, 2);
    ui("this-video").click();
    assertEquals(page.outputs().length, 1);
  });
});

Deno.test("보관함 조회 실패와 빈 목록은 구별하며 늦은 조회가 새 결과를 덮어쓰지 않는다", async () => {
  const pending = Promise.withResolvers();
  let request = 0;
  const store = { listLeftovers: () => {
    request++;
    if (request === 1) return pending.promise;
    if (request === 2) return Promise.reject(new Error("저장소 오류"));
    return Promise.resolve([]);
  } };
  await withPanel({ store }, async (page) => {
    const ui = page.ui;
    const empty = () => ui("empty")?.querySelector(".ytdl-clip-time").textContent;
    ui("library-toggle").click();
    await page.until(() => empty()?.includes("읽지 못했"));
    ui("all-videos").click();
    await page.until(() => empty()?.includes("비어 있습니다"));
    pending.resolve([{ videoId: PAGE.videoId, chunks: 5 }]);
    await pending.promise;
    await Promise.resolve();
    assert(ui("clear").hidden && empty().includes("비어 있습니다"));
  });
});

// OPFS 완성본의 파일 형식은 디스크 내부 이름을 따라 모두 video/mp4로 돌아온다.
function outputStore(outputs) {
  return {
    listLeftovers: () => Promise.resolve([{ videoId: PAGE.videoId, outputs }]),
    readOutput: () => Promise.resolve(new Blob(["a"], { type: "video/mp4" })),
  };
}

Deno.test("이어붙여 저장은 AAC·HE-AAC·Opus를 자동으로 정밀 처리하고 기존 파일도 다시 저장한다", async () => {
  for (const codec of ["mp4a.40.2", "mp4a.40.5", "mp4a.40.29", "opus"]) {
    const track = { ...audio("140", "소리"), codec };
    const formats = () => ({ ...FORMATS, audio: [track] });
    for (const mode of ["audio", "merged"]) {
      const wav = mode === "audio";
      const clip = { mode, itag: wav ? track.id : "299" };
      const outputs = [];
      const disk = { ...openMemory(), kind: "disk", rememberName: (key, name) => outputs.push({ key, name, bytes: 1 }) };
      const store = { ...outputStore(outputs), openBest: () => disk };
      await withPanel({ formats, storage: storedClips(clip, clip), store }, async (page) => {
        await page.until(() => page.clips().length === 2);
        const note = page.ui("join-note");
        assert(!note.hidden && !page.ui("precise") && !page.ui("smooth"));
        assert(note.textContent.includes("무압축 PCM") && note.textContent.includes(wav ? "WAV" : "MP4"));
        const basic = wav ? "이전.m4a" : "이전.mp4";
        const key = await outputKey(wav ? null : FORMATS.video[1], track, JSON.parse(storedClips(clip, clip)["ytdl-clips"])[PAGE.videoId].clips, 0);
        outputs.push({ key, name: basic, bytes: 1 });
        const [, joined] = await saveOne(page, () => page.press("이어붙여"));
        assertEquals(page.orders[0].preciseJoin, true);
        assert(joined.includes("[정밀 이어붙이기 · PCM]") && joined.endsWith(wav ? ".wav" : ".mp4"));
        assert(basic.endsWith(wav ? ".m4a" : ".mp4") && basic !== joined);
        assertEquals(outputs[1].key, outputs[0].key + (wav ? "-wav" : "-pcm"));
        await page.until(() => page.outputs().length === 2);
        assert(page.outputs()[1].note.includes(wav ? "WAV (PCM)" : "MP4 (PCM)"));
        page.outputs()[0].save();
        await page.until(() => page.files.length === 2);
        page.outputs()[1].save();
        await page.until(() => page.files.length === 3);
        assertEquals(page.files.slice(1), [basic, joined]);
        assertEquals(page.fileTypes.slice(1), wav ? ["audio/mp4", "audio/wav"] : ["video/mp4", "video/mp4"]);
      });
    }
  }
});

Deno.test("정밀 이어붙이기는 소리와 이음매가 있는 선택에만 보이고 개별 저장에는 적용하지 않는다", async () => {
  for (const [storage, audio] of [
    [storedClips({})], [storedClips({}, { start: 19 })], [storedClips({}, { start: 20 })],
    [storedClips({ mode: "video" }, {})], [storedClips({}, {}), []],
  ]) {
    await withPanel({ storage, formats: () => ({ ...FORMATS, audio: audio ?? FORMATS.audio }) }, async (page) => {
      await page.until(() => page.clips().length > 0);
      assert(page.ui("join-note").hidden);
      if (page.clips().length === 2) {
        await saveOne(page, () => page.press("이어붙여"));
        assertEquals(page.orders[0].preciseJoin, false);
      }
    });
  }
  await withPanel({ storage: storedClips({}, {}) }, async (page) => {
    await page.until(() => page.clips().length === 2);
    const note = page.ui("join-note");
    page.toggleClip(1);
    assert(note.hidden && page.ui("join").disabled);
    page.press("이어붙여");
    assert(page.canSave());
    page.toggleClip(1);
    assert(!note.hidden);
    await saveOne(page);
    page.press("따로 저장");
    await page.until(() => page.status().includes("모두 저장"));
    assertEquals(page.orders.map((order) => order.preciseJoin), [false, false, false]);
  });
});

Deno.test("정밀 처리할 수 없는 음성에서는 조용히 일반 이어붙이기로 전환하지 않는다", async () => {
  for (const config of [{ codec: "ac-3" }, { codec: "mp4a.40.2", channels: 8 }]) {
    const formats = () => ({ ...FORMATS, audio: [{ ...FORMATS.audio[0], ...config }] });
    await withPanel({ storage: storedClips({}, {}), formats }, (page) => {
      assert(page.ui("join").disabled && page.ui("join-note").textContent.includes("정확히 이을 수 없습니다"));
      page.press("이어붙여");
      assertEquals(page.orders.length, 0);
      assert(!page.ui("each").disabled);
    });
  }
});

Deno.test("정밀 이어붙이기 중 정지하거나 변환에 실패해도 완성본을 저장하지 않고 다시 고를 수 있다", async () => {
  const pending = Promise.withResolvers();
  const receive = () => pending.promise;
  await withPanel({ storage: storedClips({}, {}), receive }, async (page) => {
    await page.until(() => page.clips().length === 2);
    const box = page.ui("join");
    page.press("이어붙여");
    await page.until(() => page.orders.length === 1);
    assert(box.disabled && page.orders[0].preciseJoin);
    page.stop();
    pending.resolve(page.orders[0].control.gate());
    await page.until(() => page.status().includes("받기를 멈췄습니다"));
    assert(!box.disabled && page.canSave());
    assertEquals(page.files, []);
  });
  const error = "이 브라우저는 정밀 이어붙이기를 지원하지 않습니다";
  await withPanel({ storage: storedClips({}, {}), receive: () => Promise.reject(new Error(error)) }, async (page) => {
    await page.until(() => page.clips().length === 2);
    page.press("이어붙여");
    await page.until(() => page.status().includes(error));
    assert(!page.ui("join").disabled && page.canSave());
    assertEquals(page.files, []);
  });
});

Deno.test("완성본 이름이 없어도 WAV 형식으로 다시 저장하고 저장창 취소와 파일 누락을 구분한다", async () => {
  const store = outputStore([{ key: "clip-wav", bytes: 1 }]);
  const dialogs = [];
  const written = [];
  const showSaveFilePicker = (options) => {
    dialogs.push(options);
    if (dialogs.length === 1) throw new DOMException("취소", "AbortError");
    return { createWritable: () => ({ write: (file) => written.push(file.type), close() {} }) };
  };
  await withPanel({ store, showSaveFilePicker }, async (page) => {
    await page.until(() => page.outputs().length === 1);
    page.outputs()[0].save();
    await page.until(() => page.status().includes("취소"));
    assert(page.outputs()[0].note.includes("저장 안 함"));
    assertEquals(written, []);
    page.outputs()[0].save();
    await page.until(() => page.status().includes("저장했습니다"));
    assert(dialogs[1].suggestedName.endsWith(".wav"));
    assertEquals(dialogs[1].types[0].accept, { "audio/wav": [".wav"] });
    assertEquals(written, ["audio/wav"]);
    assert(page.outputs()[0].note.includes("저장함"));
  });
  store.readOutput = () => Promise.reject(new Error("파일 누락"));
  await withPanel({ store, showSaveFilePicker }, async (page) => {
    await page.until(() => page.outputs().length === 1);
    page.outputs()[0].save();
    await page.until(() => page.status().includes("찾지 못했습니다"));
    assertEquals(written.length, 1);
    assertEquals(page.files, []);
  });
});

Deno.test("사라진 화질과 소리는 화면·구간 목록·저장 모두 같은 기본값을 쓴다", async () => {
  const storage = storedClips({ itag: "gone", sound: "gone" }, { itag: 299, sound: "251-ko.3" });
  await withPanel({ storage }, async (page) => {
    await page.until(() => page.clips().length === 2);
    assertEquals(page.clipNotes(), [
      "2160p60 HDR VP9 · 영상+소리",
      "1080p60 H.264 + 한국어 더빙 148kbps Opus · 영상+소리",
    ]);
    const shown = () => [page.select("quality").value, page.select("sound").value];
    page.openClip(1);
    assertEquals(shown(), ["299", "251-ko.3"]);
    page.openClip(0);
    assertEquals(shown(), ["337", "140"]);
    assertEquals((await saveOne(page))[0], shown());
    page.press("따로 저장");
    await page.until(() => page.status().includes("모두 저장"));
    assertEquals(page.orders.slice(1).map(picked), [["337", "140"], ["299", "251-ko.3"]]);
    assertEquals((await saveOne(page, () => page.press("이어붙여")))[0], ["337", "140"]);
  });
});

Deno.test("무음 영상의 소리만 받기가 실패하면 앞 구간이 성공해도 모두 저장했다고 하지 않는다", async () => {
  const storage = storedClips({}, { mode: "audio", itag: "140" }, {});
  await withPanel({ storage, formats: () => ({ ...FORMATS, audio: [] }) }, async (page) => {
    await page.until(() => page.clips().length === 3);
    page.press("따로 저장");
    await page.until(() => page.files.length > 0 && page.canSave());
    assertEquals(page.orders.map(picked), [["299", null]]);
    assertEquals(page.status(), "소리가 없는 영상입니다");
  });
});

Deno.test("따로 저장 중 다른 영상으로 이동하면 이전 요청만 끝내고 새 영상에는 손대지 않는다", async () => {
  for (const fail of [false, true]) {
    const pending = Promise.withResolvers();
    const storage = storedClips({}, {});
    const formats = (videoId) => ({ ...FORMATS, title: videoId });
    await withPanel({ storage, formats, receive: () => pending.promise }, async (page) => {
      await page.until(() => page.clips().length === 2);
      page.press("따로 저장");
      await page.until(() => page.orders.length === 1);
      await page.go({ videoId: "NEXT0000000", at: 0, end: 500 }, 0);
      await page.until(() => page.head().end === "08:20.00" && page.clips().length === 0);
      const status = page.status();
      page.orders[0].onProgress(2, 5, "받는 중");
      page.orders[0].renew[3]("이전 영상 요청");
      assertEquals(page.status(), status);
      if (fail) pending.reject(new Error("이전 영상 저장 실패"));
      else pending.resolve({ file: new Blob(["video"]), mediaStart: 10, mediaEnd: 20, mediaSeconds: 10 });
      await page.until(page.canSave);
      assertEquals(page.orders.map((order) => order.renew[0]), [PAGE.videoId]);
      assertEquals(page.files, fail ? [] : ["[1080p60 H.264] FORMATS0000 [00-00-10.00~00-00-20.00].mp4"]);
      assertEquals(page.status(), status);
      assertEquals(page.range(), { start: "00:00.00", end: "" });
    });
  }
});

Deno.test("막혔을 때 새로 받을 수 있게 이 영상과 목록과 페이지를 함께 넘긴다", async () => {
  let given;
  await withPanel({ formats: (...rest) => {
    given = rest;
    return FORMATS;
  } }, async (page) => {
    await page.type("start", "1");
    await saveOne(page);
    const [videoId, formats, youtube, onStep] = page.orders[0].renew;
    assertEquals([videoId, formats.video, formats.audio], [PAGE.videoId, FORMATS.video, FORMATS.audio]);
    assertEquals(given, [PAGE.videoId, youtube]);
    // 페이지만 아는 값과 페이지만 할 수 있는 일이 다리를 건너온다.
    const { sts, visitor } = await youtube.session();
    assertEquals([sts, visitor], [20690, "VISITOR%3D%3D"]);
    assertEquals(await youtube.mint("영상"), "token:영상");
    assertEquals(await youtube.unlock(["https://r1.googlevideo.com/v?c=IOS"]), ["https://r1.googlevideo.com/v?c=IOS"]);
    onStep("새로 묻는 중");
    assertEquals(page.status(), "새로 묻는 중");
  });
});

Deno.test("403과 503은 방송 상태에 맞게 안내하고 처리 중이나 시간 제한으로 단정하지 않는다", async () => {
  const http = () => new Error("조각을 받지 못했습니다 (HTTP 403)");
  const busy = () => new Error("조각을 받지 못했습니다 (HTTP 503)");
  const sabr = () => Object.assign(new Error("조각을 받지 못했습니다(SABR: PO 토큰 필요)"), { refused: true });
  const potError = "토큰 발급기를 찾지 못했습니다";
  for (const [error, fields, said, unsaid] of [
    [http, { potError }, ["HTTP 403", "PO 토큰", potError, "새로고침"], ["다시보기"]],
    [http, { postLive: false }, ["HTTP 403", "새로고침"], ["다시보기", "PO 토큰"]],
    [http, { postLive: true }, ["HTTP 403", "다시보기를 준비 중일 수 있습니다", "새로고침"], ["PO 토큰"]],
    [busy, { postLive: false }, ["503", "낮은 화질"], ["다시보기"]],
    [busy, { postLive: true }, ["503", "다시보기를 준비 중일 수 있습니다"], []],
    [sabr, {}, ["PO 토큰 필요", "새로고침"], ["다시보기"]],
    // 유튜브가 거절한 것이 아니면 새로고침하라고 하지 않는다.
    [() => new Error("조각이 잘려서 왔습니다"), {}, ["조각이 잘려서 왔습니다"], ["새로고침"]],
  ]) {
    const receive = () => {
      throw error();
    };
    await withPanel({ formats: () => ({ ...FORMATS, ...fields }), receive }, async (page) => {
      await page.type("start", "1");
      page.save();
      await page.until(() => page.status().includes(said[0]));
      for (const words of said) assert(page.status().includes(words), `${words}: ${page.status()}`);
      for (const words of [...unsaid, "60초", "처리 중", "회원 전용"]) {
        assert(!page.status().includes(words), `${words}: ${page.status()}`);
      }
      assertEquals(page.files, []);
    });
  }
});

Deno.test("403을 받은 뒤 유튜브가 알려 준 사유를 이전 토큰 오류나 방송 종료 추정보다 먼저 보여준다", async () => {
  for (const [reason, words] of [
    ["This live stream recording is being processed.", ["처리 중", "새로고침"]],
    ["회원 전용 동영상입니다", ["회원 전용", "계정"]],
  ]) {
    const playabilityStatus = { status: "UNPLAYABLE", reason };
    const { playbackNotice } = assertThrows(() => readFormats({ playabilityStatus }), Error, words[0]);
    const formats = () => ({ ...FORMATS, postLive: true, potError: "이전 오류" });
    const pending = Promise.withResolvers();
    await withPanel({ formats, receive: () => pending.promise }, async (page) => {
      await page.type("start", "1");
      page.save();
      await page.until(() => page.orders.length === 1);
      // 실제 갱신 함수처럼 받는 도중에 바뀐 상태를 현재 목록에 적는다.
      page.orders[0].renew[1].playbackNotice = playbackNotice;
      pending.reject(new Error("조각을 받지 못했습니다 (HTTP 403)"));
      await page.until(() => page.status().includes("HTTP 403"));
      for (const word of words) assert(page.status().includes(word), page.status());
      assert(!/PO 토큰|이전 오류|다시보기|60초/.test(page.status()), page.status());
      assertEquals(page.files, []);
      assert(page.canSave());
    });
  }
});
