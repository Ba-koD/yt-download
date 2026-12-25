// 유튜브의 60초 벽. 실측한 규칙(2026-12-25)대로 내어주고 거절하는 가짜 유튜브를 세워, 어떤 형편에서도
// 고른 구간을 끝까지 받는지 확인한다.
//   deno test --allow-read extension/test/
import { assert, assertEquals, assertRejects } from "jsr:@std/assert@1";

import { createControl, createRenewal, downloadSection, getFormats, Stopped } from "../src/download.js";
import { readFormats } from "../src/innertube.js";
import { readIndex } from "../src/mp4index.js";
import { concat } from "../src/mp4mux.js";
import { directTransport, isRefused, useTransport } from "../src/net.js";
import { openMemory } from "../src/store.js";
import { liveSegment } from "./live-fixture.js";
import {
  answer, mp4File, numberField, readTracks, sabrAnswer, sabrServer, umpPart, webmFile,
} from "./media-fixture.js";

const VIDEO_ID = "VIDEO_______";
const VISITOR = "VISITOR%3D%3D";
const STS = 20690;
/** 토큰이 틀려도 여기까지는 준다(초). */
const WALL = 60;
/** 토큰을 무엇에 묶어야 통하는지. 앱 계열은 브라우저에서 만든 토큰을 받아주지 않는다. */
const BOUND_TO = { TVHTML5_SIMPLY: "visitor", WEB_CREATOR: "video", WEB: "video", WEB_REMIX: "video" };

/** 2분짜리 영상. 화질 둘과 소리 하나이고, 위의 화질은 `WEB` 만 안다. */
const PICTURE = webmFile({ count: 3600, per: 150 });
const PREMIUM = webmFile({ count: 3600, per: 150, width: 1920, height: 1080 });
const SOUND = mp4File({ kind: "soun", scale: 44100, length: 1024, skip: 1024, count: 5170, per: 430 });
for (const file of [PICTURE, PREMIUM, SOUND]) {
  const { video, audio } = readFormats(answer([{ ...file.format, url: "https://r1.googlevideo.com/" }]));
  file.index = readIndex([...video, ...audio][0], file.bytes.slice(0, Number(file.format.indexRange.end) + 1));
}
const idOf = ({ format }) => String(format.itag);

const refusal = () => Promise.reject(new Error("조각을 받지 못했습니다 (HTTP 403)"));
const later = (ms, value) => new Promise((done) => setTimeout(done, ms, value));

/**
 * 가짜 유튜브. 화면(`page`)과 서버를 함께 흉내 낸다.
 *
 * @param clients 클라이언트마다 답하는 법. "주소"·"SABR" 로 내어주거나, 볼 수 없는 이유를 말한다. 없으면 HTTP 400 이다.
 * @param options.member 로그인했는지
 * @param options.session 페이지가 아는 값들
 * @param options.known 그 클라이언트가 아는 파일들
 * @param options.pace 답하는 데 걸리는 시간(ms)
 */
function openYouTube(clients, {
  member = false, session = { sts: STS, visitor: VISITOR }, known = {}, pace = { player: 0, segment: 0 },
} = {}) {
  const asked = [];
  const served = [];
  const rules = { ...BOUND_TO };
  const files = [PICTURE, PREMIUM, SOUND];
  let age = 0;
  let budget = Infinity;
  /** 포맷마다, 이때부터 준 주소만 통한다. */
  const since = Object.fromEntries(files.map((file) => [idOf(file), 0]));

  /** 이 주소와 토큰으로 `beyond`(60초 너머)까지 받을 수 있는지. */
  const allowed = (address, itags, token, beyond) => {
    const query = new URL(address).searchParams;
    if (query.get("n") === "locked" || itags.some((itag) => query.get("age") < since[itag])) return false;
    budget -= 1;
    if (budget < 0) return youtube.expire() ?? false;
    const owner = { visitor: query.get("visitor"), video: query.get("v") }[rules[query.get("c")]];
    return !beyond || (owner !== undefined && token === owner);
  };

  const sabr = sabrServer(files, {
    twist: (_, { url, time, wanted, poToken }) => {
      const token = poToken && new TextDecoder().decode(poToken);
      if (allowed(url, wanted.map(({ itag }) => itag), token, time >= WALL)) {
        served.push({ client: url.searchParams.get("c"), sabr: time });
        return null;
      }
      // 거절할 때도 앞머리는 준다.
      const heads = wanted.map(({ itag }) => files.find(({ format }) => format.itag === itag))
        .map((file) => ({ file, start: 0, bytes: file.bytes.subarray(0, Number(file.format.indexRange.end) + 1) }));
      return concat([...sabrAnswer(heads), umpPart(58, numberField(1, 2))]);
    },
  });

  useTransport({
    json(url, { headers, body }) {
      const { videoId, context: { client: { clientName, visitorData } }, playbackContext } = JSON.parse(body);
      assertEquals([new URL(url).origin, videoId], ["https://www.youtube.com", VIDEO_ID]);
      assertEquals(headers["X-Goog-Visitor-Id"], visitorData);
      asked.push({ clientName, login: "Authorization" in headers, sts: playbackContext?.contentPlaybackContext.signatureTimestamp });
      const how = clients[clientName];
      if (!how) return Promise.reject(new Error("요청 실패 (HTTP 400)"));
      const query = `c=${clientName}&v=${videoId}&visitor=${encodeURIComponent(visitorData)}&age=${age}`
        + (BOUND_TO[clientName] ? "&n=locked" : "");
      const mine = (known[clientName] ?? (clientName === "WEB" ? files : [PICTURE, SOUND])).map(({ format }) => (
        how === "주소" ? { ...format, url: `https://r1.googlevideo.com/v?itag=${format.itag}&${query}` } : format));
      if (how === "SABR") return Promise.resolve(answer(mine, `https://r1.googlevideo.com/sabr?${query}`));
      return later(pace.player, how === "주소" ? answer(mine) : { playabilityStatus: { status: "LOGIN_REQUIRED", reason: how } });
    },
    text: () => Promise.resolve(`"VISITOR_DATA":"FROM_HTML"`),
    bytes(url, { Range }) {
      const query = new URL(url).searchParams;
      const file = files.find((one) => idOf(one) === query.get("itag"));
      const [, from, to] = Range.match(/bytes=(\d+)-(\d+)/).map(Number);
      const token = query.get("pot") && atob(query.get("pot"));
      if (!allowed(url, [idOf(file)], token, to >= file.index.segments.find(({ time }) => time >= WALL).start)) return refusal();
      served.push({ client: query.get("c"), itag: idOf(file), from, to });
      return later(from ? pace.segment : 0, file.bytes.slice(from, to + 1));
    },
    post: (url, body) => (new URL(url).searchParams.get("n") === "locked" ? refusal() : Promise.resolve(sabr.post(url, body))),
  });
  if (member) globalThis.document = { cookie: "SAPISID=abc" };

  const youtube = {
    asked, served, rules,
    names: () => asked.map(({ clientName }) => clientName),
    /** 이 포맷들(안 주면 모두)의 여태 준 주소를 못 쓰게 한다. */
    expire(...itags) {
      age += 1;
      budget = Infinity;
      for (const itag of itags.length ? itags : files.map(idOf)) since[itag] = age;
    },
    /** 조각을 이만큼만 더 주고 나서 못 쓰게 한다. */
    expireAfter(count) {
      budget = count;
    },
    page: {
      session: () => Promise.resolve(session),
      unlock: (urls) => Promise.resolve(urls.map((url) => url.replace("n=locked", "n=open"))),
      mint: (binding) => Promise.resolve(btoa(binding)),
    },
    close() {
      delete globalThis.document;
      useTransport(directTransport());
    },
  };
  return youtube;
}

async function withYouTube(clients, options, work) {
  const youtube = openYouTube(clients, options);
  try {
    return await work(youtube);
  } finally {
    youtube.close();
  }
}

/** 목록을 받아 구간 하나를 저장하고, 고른 장이 빠짐없이 나왔는지까지 본다. */
async function save(youtube, formats, { video = idOf(PICTURE), start = 70.2, end = 81.7, ...options } = {}) {
  const steps = [];
  const { file } = await downloadSection({
    videoFormat: formats.video.find(({ id }) => id === video), audioFormat: formats.audio[0], start, end,
    renew: createRenewal(VIDEO_ID, formats, youtube.page, (step) => steps.push(step)), ...options,
  });
  const [picture, sound] = readTracks(new Uint8Array(await file.arrayBuffer()));
  const first = Math.floor(start * 30 + 1e-6);
  assertEquals(picture.shown.map(({ number }) => number),
    Array.from({ length: Math.ceil(end * 30 - 1e-6) - first }, (_, i) => first + i));
  assertEquals(sound.kind, "soun");
  return steps;
}

const MAIN = "주소를 새로 받아 이어받습니다";
const MOVE = (name) => `${name} 로 갈아타 이어받습니다`;

// --- 처음부터 막히지 않는다 ---

/** [상황, 클라이언트들, 로그인, 물어야 할 곳들(차례대로)] */
const ROUTES = [
  ["주소를 주는 보통 영상", { TVHTML5_SIMPLY: "주소", WEB: "SABR", ANDROID_VR: "주소" }, false, ["TVHTML5_SIMPLY", "WEB"]],
  ["같은 것을 로그인하고 볼 때", { TVHTML5_SIMPLY: "주소", WEB: "SABR", WEB_REMIX: "SABR" }, true, ["TVHTML5_SIMPLY", "WEB", "WEB_REMIX"]],
  ["SABR 만 주는 뮤직비디오", { TVHTML5_SIMPLY: "SABR", WEB: "SABR", ANDROID_VR: "주소" }, false, ["TVHTML5_SIMPLY", "WEB"]],
  ["로그인해야 볼 수 있는 영상", { TVHTML5_SIMPLY: "로그인하세요", WEB_CREATOR: "주소", WEB: "SABR", ANDROID_VR: "로그인하세요" },
    true, ["TVHTML5_SIMPLY", "WEB_CREATOR", "WEB", "WEB_REMIX"]],
  ["TV 가 막혔고 로그인하지 않았을 때", { WEB: "SABR", ANDROID_VR: "주소" }, false, ["TVHTML5_SIMPLY", "WEB", "WEB"]],
  ["TV 와 CREATOR 가 모두 막혔을 때", { WEB: "SABR", ANDROID_VR: "주소" }, true, ["TVHTML5_SIMPLY", "WEB_CREATOR", "WEB", "WEB", "WEB_REMIX"]],
];
for (const [name, clients, member, names] of ROUTES) {
  Deno.test(`${name}: 60초 너머를 곧바로 받는다`, async () => {
    await withYouTube(clients, { member }, async (youtube) => {
      const formats = await getFormats(VIDEO_ID, youtube.page);
      assertEquals(youtube.names(), names);
      assertEquals(formats.potError, undefined);
      // `WEB` 에만 있는 화질까지 모두, 거절 한 번 없이 받힌다.
      assertEquals(formats.video.map(({ id }) => id), [PREMIUM, PICTURE].map(idOf));
      for (const { id } of formats.video) assertEquals(await save(youtube, formats, { video: id }), []);
      assertEquals(youtube.names(), names, "받는 동안 새로 묻지 않는다");
      // 로그인 증명은 필요한 곳에만 보내고, 웹 계열에는 늘 STS 를 적는다.
      for (const { clientName, login, sts } of youtube.asked) {
        assertEquals(login, member && clientName !== "TVHTML5_SIMPLY", clientName);
        assertEquals(sts, STS, clientName);
      }
    });
  });
}

Deno.test("페이지가 방문자를 모르면 첫 화면에서 얻은 것으로 묻고, 토큰도 거기에 묶는다", async () => {
  await withYouTube({ TVHTML5_SIMPLY: "주소" }, { session: { sts: STS } }, async (youtube) => {
    const formats = await getFormats(VIDEO_ID, youtube.page);
    assert(formats.video[0].url.includes("visitor=FROM_HTML"));
    assertEquals(await save(youtube, formats), []);
  });
});

Deno.test("STS 를 못 구하면 웹 계열에는 묻지 않는다", async () => {
  // STS 없이 물으면 UNPLAYABLE 로 끝나고 주소를 하나도 주지 않는다(실측).
  const clients = { TVHTML5_SIMPLY: "주소", WEB: "SABR", ANDROID_VR: "주소" };
  await withYouTube(clients, { member: true, session: { visitor: VISITOR } }, async (youtube) => {
    await getFormats(VIDEO_ID, youtube.page);
    assertEquals(youtube.asked, [{ clientName: "ANDROID_VR", login: false, sts: undefined }]);
  });
});

Deno.test("어디서도 볼 수 없는 영상이면 유튜브가 말한 이유를 보여준다", async () => {
  const why = "로그인하세요";
  await withYouTube({ TVHTML5_SIMPLY: why, WEB: why, ANDROID_VR: why }, {}, async (youtube) => {
    await assertRejects(() => getFormats(VIDEO_ID, youtube.page), Error, `재생할 수 없는 영상입니다: ${why}`);
  });
});

// --- 막히면 새로 받아 이어받는다 ---

const ALL = { TVHTML5_SIMPLY: "주소", WEB: "SABR", ANDROID_VR: "주소", IOS: "주소", ANDROID: "주소" };

Deno.test("403 뒤 목록 갱신에서 확인된 재생 불가 사유는 이번 받기에만 남긴다", async () => {
  for (const [reason, notice] of [["This video is being processed.", "처리 중"], ["멤버십 전용", "회원 전용"]]) {
    const clients = { TVHTML5_SIMPLY: "주소" };
    await withYouTube(clients, {}, async (youtube) => {
      const formats = await getFormats(VIDEO_ID, youtube.page);
      const before = youtube.asked.length;
      youtube.expire();
      Object.assign(clients, { TVHTML5_SIMPLY: "로그인하세요", WEB: reason, ANDROID_VR: "재생할 수 없습니다" });
      await assertRejects(() => save(youtube, formats), Error, "HTTP 403");
      assert(formats.playbackNotice.includes(notice), formats.playbackNotice);
      assertEquals(youtube.names().slice(before), ["TVHTML5_SIMPLY", "WEB", "ANDROID_VR"]);
      assertEquals(youtube.served, []);

      // 같은 패널에서 다시 눌렀을 때는 목록을 새로 받아 같은 구간을 끝까지 저장한다.
      clients.TVHTML5_SIMPLY = "주소";
      assertEquals(await save(youtube, formats), [MAIN]);
      assertEquals(formats.playbackNotice, "");
      assertEquals(await save(youtube, formats), []);
    });
  }
});

Deno.test("갱신 요청이 실패하거나 한 곳에서만 거절해도 영상 전체의 상태로 단정하지 않는다", async () => {
  const clients = { TVHTML5_SIMPLY: "주소" };
  await withYouTube(clients, {}, async (youtube) => {
    const formats = await getFormats(VIDEO_ID, youtube.page);
    youtube.expire();
    delete clients.TVHTML5_SIMPLY;
    clients.IOS = "Members-only video";
    await assertRejects(() => save(youtube, formats), Error, "HTTP 403");
    assertEquals(youtube.names().slice(-3), ["WEB", "IOS", "ANDROID"]);
    assertEquals(formats.playbackNotice, "");
    assertEquals(formats.postLive, false);
  });
});

Deno.test("탭을 오래 열어 둬 주소가 만료됐으면 새로 받아 잇는다", async () => {
  for (const [how, video] of [["주소", PICTURE], ["SABR", PICTURE], ["주소", PREMIUM]]) {
    await withYouTube({ ...ALL, TVHTML5_SIMPLY: how }, {}, async (youtube) => {
      const formats = await getFormats(VIDEO_ID, youtube.page);
      youtube.expire();
      assertEquals(await save(youtube, formats, { video: idOf(video) }), [MAIN]);
      // 목록의 주소도 새것으로 바뀌어 다음 구간은 막히지 않는다.
      assertEquals(await save(youtube, formats, { video: idOf(video), start: 90, end: 95 }), []);
    });
  }
});

Deno.test("페이지가 덜 떠서 토큰을 못 만들었어도 막히면 다시 만들어 받는다", async () => {
  const why = "토큰 발급기를 찾지 못했습니다";
  for (const how of ["주소", "SABR"]) {
    await withYouTube({ ...ALL, TVHTML5_SIMPLY: how }, {}, async (youtube) => {
      const { mint } = youtube.page;
      let failures = 1;
      youtube.page.mint = (binding) => (failures-- > 0 ? Promise.reject(new Error(why)) : mint(binding));
      const formats = await getFormats(VIDEO_ID, youtube.page);
      if (how === "주소") {
        assertEquals(formats.potError, why);
        assertEquals(await save(youtube, formats, { start: 3, end: 9 }), [], "앞부분은 토큰 없이도 받힌다");
      }
      assertEquals(await save(youtube, formats), [MAIN]);
      assertEquals(formats.potError, undefined);
    });
  }
});

Deno.test("한 길의 규칙이 바뀌어 토큰이 안 통해도 다른 길로 받는다", async () => {
  for (const how of ["주소", "SABR"]) {
    await withYouTube({ ...ALL, TVHTML5_SIMPLY: how }, {}, async (youtube) => {
      youtube.rules.TVHTML5_SIMPLY = undefined;
      const formats = await getFormats(VIDEO_ID, youtube.page);
      assertEquals(await save(youtube, formats), [MAIN, MOVE("WEB")]);
    });
  }
});

Deno.test("받는 도중에 막혀도 받아 둔 조각은 다시 받지 않는다", async () => {
  for (const how of ["주소", "SABR"]) {
    for (const count of [1, 2, 3]) {
      await withYouTube({ ...ALL, TVHTML5_SIMPLY: how }, {}, async (youtube) => {
        const formats = await getFormats(VIDEO_ID, youtube.page);
        const store = openMemory();
        const caches = await Promise.all([PICTURE, SOUND].map((file) => store.track(idOf(file))));
        const twice = [];
        for (const cache of caches) {
          const { write } = cache;
          cache.write = (name, bytes) => {
            if (cache.has(name)) twice.push(name);
            return write(name, bytes);
          };
        }
        store.track = (id) => caches[[PICTURE, SOUND].findIndex((file) => idOf(file) === id)];
        youtube.expireAfter(count);
        const reports = [];
        const onProgress = (done, total, stage) => stage === "받는 중" && reports.push(done / total);
        assertEquals(await save(youtube, formats, { start: 62, end: 98, store, onProgress }), [MAIN]);
        assertEquals(twice, []);
        assertEquals(reports.at(-1), 1);
        assertOnce(youtube);
      });
    }
  }
});

/** 같은 바이트를 두 번 내려받지 않았다(파일 맨 앞의 색인은 다시 읽는다). */
function assertOnce({ served }) {
  for (const ranges of Map.groupBy(served.filter(({ from }) => from), ({ itag }) => itag).values()) {
    ranges.sort((a, b) => a.from - b.from);
    ranges.forEach(({ itag, from }, i) => assert(!i || from > ranges[i - 1].to, `${itag}: 겹쳐 받았다`));
  }
}

Deno.test("한쪽만 막혔을 때 다른 쪽의 옛 요청과 새 요청이 겹치지 않는다", async () => {
  // 나가 있던 요청은 새 주소가 오기 전에 끝나고, 줄 서 있던 것은 그때도 남아 있을 만큼 느리다.
  await withYouTube(ALL, { pace: { player: 20, segment: 30 } }, async (youtube) => {
    const formats = await getFormats(VIDEO_ID, youtube.page);
    // 떨어진 구간 열둘. 화면 조각은 사이가 떠서 요청이 열둘이 되고, 한꺼번에 나가지 못해 줄을 선다.
    const clips = Array.from({ length: 12 }, (_, i) => ({ start: i * 10 + 1, end: i * 10 + 1.5 }));
    let blocked = false;
    const { mediaSeconds } = await downloadSection({
      videoFormat: formats.video.at(-1), audioFormat: formats.audio[0], clips,
      renew: createRenewal(VIDEO_ID, formats, youtube.page),
      onProgress(_done, _total, stage) {
        // 색인까지 읽고 조각을 받으려는 순간 소리의 주소만 막힌다.
        if (blocked || stage !== "받는 중") return;
        blocked = true;
        youtube.expire(idOf(SOUND));
      },
    });
    assertEquals(mediaSeconds.toFixed(3), "6.000");
    assertEquals(youtube.served.filter(({ itag, from }) => from && itag === idOf(PICTURE)).length, clips.length);
    assertOnce(youtube);
  });
});

Deno.test("끝내 막히면 끝없이 묻지 않고, 앞 60초는 토큰 없이도 받는다", async () => {
  const apps = { ANDROID_VR: "주소", IOS: "주소", ANDROID: "주소" };
  await withYouTube(apps, {}, async (youtube) => {
    const formats = await getFormats(VIDEO_ID, youtube.page);
    assertEquals(await save(youtube, formats, { start: 40, end: 50 }), []);
    const steps = [];
    const renew = createRenewal(VIDEO_ID, formats, youtube.page, (step) => steps.push(step));
    const error = await save(youtube, formats, { renew }).catch((e) => e);
    assert(isRefused(error), error);
    assertEquals(steps, [MAIN, MOVE("WEB"), MOVE("IOS"), MOVE("ANDROID")]);
  });
});

Deno.test("같은 번호라도 크기가 다르거나 그 길에 없는 포맷은 바꿔 끼우지 않는다", async () => {
  // IOS 는 화질 하나를 빼고 주고, ANDROID 의 것은 다시 만들어진 다른 파일이다.
  const remade = { format: { ...PICTURE.format, contentLength: "1" } };
  const known = { TVHTML5_SIMPLY: [PREMIUM, PICTURE, SOUND], WEB: [SOUND], IOS: [PREMIUM, SOUND], ANDROID: [remade] };
  await withYouTube(ALL, { known }, async (youtube) => {
    const formats = await getFormats(VIDEO_ID, youtube.page);
    const [premium, picture] = formats.video;
    const renew = createRenewal(VIDEO_ID, formats, youtube.page);
    const from = ({ url, sabr }) => (url ? new URL(url).searchParams.get("c") : sabr && "SABR");
    const seen = [];
    while (await renew([premium, picture])) seen.push([premium, picture, formats.audio[0]].map(from));
    assertEquals(seen, [["TVHTML5_SIMPLY", "TVHTML5_SIMPLY", "TVHTML5_SIMPLY"], ["IOS", "TVHTML5_SIMPLY", "IOS"]]);
    // 받을 것이 하나도 안 바뀌는 길은 건너뛴다.
    assertEquals(youtube.names().slice(-3), ["WEB", "IOS", "ANDROID"]);
  });
});

Deno.test("새 주소를 받는 사이에 멈추면 더 받지 않는다", async () => {
  await withYouTube(ALL, {}, async (youtube) => {
    const formats = await getFormats(VIDEO_ID, youtube.page);
    youtube.expire();
    const control = createControl();
    const before = createRenewal(VIDEO_ID, formats, youtube.page);
    const renew = async (wanted) => {
      control.stop();
      return await before(wanted);
    };
    await assertRejects(() => save(youtube, formats, { control, renew }), Stopped);
    assertEquals(youtube.served, []);
  });
});

Deno.test("라이브에서 갱신한 주소가 같으면 거절한 조각을 다시 요청하지 않는다", async () => {
  const fixed = answer([{
    itag: 308, mimeType: 'video/webm; codecs="vp9"', height: 1440, targetDurationSec: 5,
    url: "https://r1.googlevideo.com/videoplayback?live=1&c=IOS",
  }]);
  let attempts = 0;
  useTransport({
    json: () => Promise.resolve(fixed),
    bytes: () => {
      attempts += 1;
      return refusal();
    },
  });
  try {
    const page = { session: () => Promise.resolve({ sts: STS, visitor: VISITOR }) };
    const list = await getFormats(VIDEO_ID, page);
    await assertRejects(() => downloadSection({
      videoFormat: list.video[0], start: 0, end: 4, renew: createRenewal(VIDEO_ID, list, page),
    }), Error, "HTTP 403");
    assertEquals(attempts, 1);
  } finally {
    useTransport(directTransport());
  }
});

Deno.test("라이브에서 소리 주소만 갱신되거나 거절된 영상 주소가 되돌아와도 중복 요청하지 않는다", async () => {
  let age = 0;
  const pictures = [];
  useTransport({
    json: () => {
      const n = age++;
      const video = n === 1 ? "B" : "A";
      return Promise.resolve(answer([
        { itag: 308, mimeType: 'video/webm; codecs="vp9"', targetDurationSec: 5, url: `https://r1.googlevideo.com/v?pic=${video}` },
        { itag: 140, mimeType: 'audio/mp4; codecs="mp4a.40.2"', targetDurationSec: 5, url: `https://r1.googlevideo.com/v?audio=${n}` },
      ]));
    },
    bytes: (url) => {
      const pic = new URL(url).searchParams.get("pic");
      if (!pic) return Promise.resolve(liveSegment({ time: 0, count: 300 }));
      pictures.push(pic);
      return refusal();
    },
  });
  try {
    const page = { session: () => Promise.resolve({ visitor: VISITOR }) };
    const list = await getFormats(VIDEO_ID, page);
    age = 1;
    await assertRejects(() => downloadSection({
      videoFormat: list.video[0], audioFormat: list.audio[0], start: 0, end: 4, renew: createRenewal(VIDEO_ID, list, page),
    }), Error, "HTTP 403");
    assertEquals(pictures, ["A", "B"]);
  } finally {
    useTransport(directTransport());
  }
});

Deno.test("라이브도 주소가 만료되면 새로 받아 잇는다", async () => {
  const live = (itag, mimeType, rest) => ({ itag, mimeType, targetDurationSec: 5, bitrate: 1000, ...rest });
  let age = 0;
  let left = 3;
  const fetched = [];
  const formats = () => {
    const result = answer([
      live(299, 'video/mp4; codecs="avc1.64002a"', { height: 1080, fps: 60 }), live(140, 'audio/mp4; codecs="mp4a.40.2"', {}),
    ].map((format) => ({ ...format, url: `https://r1.googlevideo.com/v?c=ANDROID&itag=${format.itag}&age=${age}` })));
    result.videoDetails = { isLive: !age, isPostLiveDvr: age > 0 };
    return result;
  };
  useTransport({
    json: () => Promise.resolve(formats()),
    bytes: (url) => {
      const query = new URL(url).searchParams;
      left -= 1;
      if (left === 0) age += 1;
      if (Number(query.get("age")) !== age) return refusal();
      fetched.push(`${query.get("itag")}/${query.get("sq")}`);
      return Promise.resolve(liveSegment({ time: query.get("sq") * 5, count: 300 }));
    },
  });
  try {
    const page = { session: () => Promise.resolve({ sts: STS, visitor: VISITOR }), unlock: (urls) => Promise.resolve(urls), mint: btoa };
    const list = await getFormats(VIDEO_ID, page);
    assertEquals(list.postLive, false);
    const { mediaStart, mediaEnd } = await downloadSection({
      videoFormat: list.video[0], audioFormat: list.audio[0], start: 101, end: 124, renew: createRenewal(VIDEO_ID, list, page),
    });
    assertEquals([mediaStart, mediaEnd].map(Math.round), [101, 124]);
    assertEquals(list.postLive, true);
    assertEquals(list.playbackNotice, "");
    assertEquals(fetched.toSorted(), [299, 140].flatMap((itag) => [20, 21, 22, 23, 24].map((sq) => `${itag}/${sq}`)).toSorted());
  } finally {
    useTransport(directTransport());
  }
});
