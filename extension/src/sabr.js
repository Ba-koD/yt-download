// SABR — 주소 대신 "요청을 보내면 조각을 내어주는" 길.
//
// 공식 뮤직비디오를 비롯해 일반 영상 넷 중 하나(191편 중 46편)는 웹 계열 클라이언트가 포맷마다
// 주소를 주지 않고 `serverAbrStreamingUrl` 하나만 준다. 프리미엄 1080p 처럼 이 길로만 나오는
// 포맷도 있다. 그 주소에 protobuf 요청을 POST 하면 UMP 라는 형식으로 조각이 돌아온다.
//
// 왜 이게 필요한가 — 주소를 주는 `ANDROID_VR`·`IOS` 로는 앞 60초까지밖에 못 받는다
// (안드로이드·iOS 토큰을 브라우저에서 만들 수 없어서다). SABR 은 그 벽이 없다.
//
// 돌아오는 조각은 파일을 바이트로 잘라 받은 것과 똑같다. 답마다 파일의 앞머리(색인까지)가 함께
// 오고, 조각은 색인에 적힌 그 자리(시작 바이트)와 크기로 온다(실측). 그래서 색인만 읽으면
// 무엇을 받아야 하는지 처음부터 알고, 받은 것이 맞는지도 확인할 수 있다.

import { readIndex } from "./mp4index.js";
import { concat } from "./mp4mux.js";
import { request } from "./net.js";

/* ── protobuf 쓰기 ─────────────────────────────────────────────── */

function varint(value) {
  const out = [];
  let v = BigInt(value);
  do {
    let byte = Number(v & 0x7fn);
    v >>= 7n;
    if (v) byte |= 0x80;
    out.push(byte);
  } while (v);
  return out;
}

const tag = (field, wire) => varint((BigInt(field) << 3n) | BigInt(wire));
/** 숫자 필드 */
const num = (field, value) => [...tag(field, 0), ...varint(value)];
/** 길이가 붙는 필드(바이트·문자열·중첩) */
const buf = (field, bytes) => [...tag(field, 2), ...varint(bytes.length), ...bytes];
const utf8 = (text) => [...new TextEncoder().encode(text)];

/* ── protobuf 읽기 (필요한 필드만 훑는다) ──────────────────────── */

/**
 * 최상위 필드를 훑어 `{필드번호: 값}` 으로 만든다.
 * 숫자는 Number, 길이 필드는 Uint8Array 로 준다. 같은 번호가 여럿이면 마지막 것을 쓴다
 * (우리가 읽는 곳은 전부 하나씩만 온다).
 */
function readFields(bytes) {
  const out = {};
  let p = 0;
  const readVarint = () => {
    let x = 0n;
    let shift = 0n;
    while (p < bytes.length) {
      const b = bytes[p++];
      x |= BigInt(b & 0x7f) << shift;
      if (!(b & 0x80)) break;
      shift += 7n;
    }
    return x;
  };
  while (p < bytes.length) {
    const key = readVarint();
    const field = Number(key >> 3n);
    const wire = Number(key & 7n);
    if (!field) break;
    if (wire === 0) out[field] = Number(readVarint());
    else if (wire === 2) {
      const len = Number(readVarint());
      out[field] = bytes.subarray(p, p + len);
      p += len;
    } else if (wire === 1) p += 8;
    else if (wire === 5) p += 4;
    else break;
  }
  return out;
}

/* ── UMP 읽기 ──────────────────────────────────────────────────── */

/**
 * UMP 의 길이 앞머리는 **유튜브 고유 varint** 다. 첫 바이트로 몇 바이트짜리인지 가른다.
 * 흔한 little-endian varint 로 읽으면 엉뚱한 데서 어긋난다.
 */
function umpVarint(data, at) {
  const first = data[at];
  const size = first < 128 ? 1 : first < 192 ? 2 : first < 224 ? 3 : first < 240 ? 4 : 5;
  let value;
  if (size === 1) value = first;
  else if (size === 2) value = (first & 0x3f) | (data[at + 1] << 6);
  else if (size === 3) value = (first & 0x1f) | (data[at + 1] << 5) | (data[at + 2] << 13);
  else if (size === 4)
    value = (first & 0x0f) | (data[at + 1] << 4) | (data[at + 2] << 12) | (data[at + 3] << 20);
  else value = data[at + 1] | (data[at + 2] << 8) | (data[at + 3] << 16) | (data[at + 4] << 24);
  return { value: value >>> 0, size };
}

/** 답을 부위별로 가른다. `{type, at, size}` 목록. */
export function readUmp(data) {
  const parts = [];
  let p = 0;
  while (p < data.length) {
    const type = umpVarint(data, p);
    p += type.size;
    if (p >= data.length) break;
    const size = umpVarint(data, p);
    p += size.size;
    if (size.value > data.length - p) break; // 잘려 왔다
    parts.push({ type: type.value, at: p, size: size.value });
    p += size.value;
  }
  return parts;
}

/** UMP 부위 번호. 이름을 붙여두지 않으면 나중에 무슨 뜻인지 알 수 없다. */
const PART = {
  MEDIA_HEADER: 20,
  MEDIA: 21,
  NEXT_REQUEST: 35, // 다음에 언제, 어떻게 물어보라는 안내
  REDIRECT: 43,
  ERROR: 44,
  CONTEXT_UPDATE: 57,
  PROTECTION: 58,
};

/* ── 요청 만들기 ───────────────────────────────────────────────── */

/** 더빙·안정적인 볼륨은 번호(itag)가 원본과 같아서 `xtags` 까지 적어야 가려진다. */
const formatId = ({ itag, lastModified, xtags }) => [
  ...num(1, itag),
  ...num(2, lastModified || 0),
  ...(xtags ? buf(3, utf8(xtags)) : []),
];

const CLIENT_VERSION = "2.20260826.01.00";

const CLIENT_INFO = [
  ...buf(1, utf8("en_US")),
  ...num(16, 1), // WEB
  ...buf(17, utf8(CLIENT_VERSION)),
  ...buf(18, utf8("Windows")),
  ...buf(19, utf8("10.0")),
];

const isVideo = (format) => format.mimeType.startsWith("video/");

/**
 * 재생기 상태. 서버는 이걸 보고 "지금 어디를 보고 있으니 이 조각들을 주자"고 정한다.
 * **f28(재생 위치 ms)이 핵심**이고 나머지는 그럴듯하면 된다(실측으로 확인).
 */
const abrState = (time, formats) => [
  // 조각은 재생 위치를 담고 있는 것부터 온다. 1ms 를 더해 반올림 때문에 앞 조각이 오지 않게 한다.
  ...num(28, Math.ceil(time * 1000) + 1),
  ...num(29, 1),
  ...num(34, 3),
  // 소리만 달라는 뜻. 영상만 달라는 값(2)은 듣지 않는다 — 소리가 함께 온다(실측).
  ...(formats.some(isVideo) ? [] : num(40, 1)),
  ...num(57, 222),
  ...num(59, 8192),
  ...num(71, 1),
  ...num(80, 4),
  ...num(85, 1),
];

/**
 * 한 번 물어볼 요청을 만든다.
 *
 * **선호 포맷(16·17)을 안 주면 서버가 멋대로 고른다.** 우리가 고른 화질이 아닌 것을
 * 받아오게 되므로 반드시 넣는다.
 *
 * **고른 포맷(2)은 일부러 안 보낸다.** 그 자리는 "이 포맷들은 이미 받아뒀다"는 뜻이라,
 * 넣으면 서버가 앞머리(ftyp+moov)를 생략한다. 조각은 `moof`+`mdat` 뿐이라 앞머리가 없으면
 * 파일을 만들 수 없다. 빼두면 어느 재생 위치에서 물어도 앞머리를 함께 준다(실측).
 *
 * @param time 재생 위치(초). 이 자리를 담은 조각부터 온다.
 * @param formats 받을 포맷들. 영상·소리 하나씩까지.
 */
export function buildRequest({ time, formats, config, poToken, contexts = [] }) {
  const out = [...buf(1, abrState(time, formats)), ...buf(5, [...config])];
  for (const format of formats) out.push(...buf(isVideo(format) ? 17 : 16, formatId(format)));

  const context = [...buf(1, CLIENT_INFO)];
  if (poToken) context.push(...buf(2, [...poToken]));
  // 서버가 준 컨텍스트는 그대로 되돌려준다. 웹 클라이언트로 물을 때는 이게 없으면
  // 계속 실패한다(TVHTML5_SIMPLY 는 없어도 바로 준다 — 실측).
  for (const value of contexts) context.push(...buf(5, value));
  out.push(...buf(19, context));
  return new Uint8Array(out);
}

/**
 * base64url 을 바이트로. PO 토큰과 ustreamer 설정이 둘 다 이 꼴로 온다.
 * 요청에는 바이트로 넣어야 한다.
 */
export function decodeBase64Url(text) {
  if (!text) return null;
  const padded = text.replace(/-/g, "+").replace(/_/g, "/");
  const raw = atob(padded + "=".repeat((4 - (padded.length % 4)) % 4));
  return Uint8Array.from(raw, (c) => c.charCodeAt(0));
}

/* ── 답 풀기 ───────────────────────────────────────────────────── */

const readText = (bytes) => new TextDecoder().decode(bytes);

/**
 * 답을 풀어 미디어 덩어리와 안내로 가른다.
 *
 * 미디어 한 조각이 여러 부위에 나뉘어 오므로(32KB 씩), **머리말 번호로 이어 붙인다.**
 * 첫 바이트가 머리말 번호이고 나머지가 내용이다.
 */
function readAnswer(data, contexts) {
  const answer = { media: [], waitMs: 0, redirect: null, refused: "" };
  const headers = new Map();
  for (const part of readUmp(data)) {
    const bytes = data.subarray(part.at, part.at + part.size);
    if (part.type === PART.MEDIA) {
      headers.get(bytes[0])?.chunks.push(bytes.subarray(1));
      continue;
    }
    const f = readFields(bytes);
    if (part.type === PART.MEDIA_HEADER) {
      const media = { itag: f[3], lastModified: f[4], start: f[6] || 0, chunks: [] };
      headers.set(f[1] || 0, media);
      answer.media.push(media);
    } else if (part.type === PART.NEXT_REQUEST) answer.waitMs = f[4] || 0;
    else if (part.type === PART.REDIRECT) answer.redirect = readText(f[1]);
    else if (part.type === PART.ERROR) answer.refused = `${readText(f[1])} ${f[2] ?? ""}`.trim();
    // 1 은 통과, 2 는 앞부분만 주겠다는 뜻, 3 은 거절이다. 토큰이 없거나 묶은 값이 틀렸을 때 2 부터 온다.
    else if (part.type === PART.PROTECTION && f[1] > 1) answer.refused ||= "PO 토큰 필요";
    else if (part.type === PART.CONTEXT_UPDATE && f[3]) {
      // 서버가 "이 값을 다음부터 같이 보내라"고 알려준다.
      contexts.push(new Uint8Array([...num(1, f[1] || 0), ...buf(2, [...f[3]])]));
    }
  }
  for (const media of answer.media) media.bytes = concat(media.chunks);
  return answer;
}

/* ── 구간 받기 ─────────────────────────────────────────────────── */

/** 무작위 16자. 유튜브가 재생 한 번을 가리키는 값(cpn)이다. */
function playbackNonce() {
  const ABC = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => ABC[b & 63]).join("");
}

/** 새로 얻은 것 없이 거듭 물어볼 횟수. */
const MAX_IDLE = 5;

/**
 * SABR 한 판. 같은 답에서 온 트랙들(영상·소리)을 함께 받는다.
 *
 * `open` 이 트랙마다 색인(`index`)을 채우고, 부르는 쪽이 그걸 보고 받을 조각(`wanted`)을 정하면
 * `fetch` 가 받아 저장소에 쌓는다. 조각 이름이 주소로 받을 때와 같아서 이어받기도 똑같이 된다.
 *
 * @param source {url, config, poToken}
 * @param tracks [{format, cache}]
 */
export function openSession({ url, config, poToken }, tracks, control) {
  const contexts = [];
  const cpn = playbackNonce();
  let target;
  let asked = 0;
  let resumeAt = 0;
  let last = { media: [], refused: "" };

  const aim = (address) => {
    target = new URL(address);
    target.searchParams.set("cpn", cpn);
    target.searchParams.set("cver", CLIENT_VERSION);
  };
  aim(url);

  /** 서버가 쉬라고 한 동안 기다린다. 그 사이에도 정지·일시정지는 듣는다. */
  const rest = async () => {
    await control?.gate();
    while (Date.now() < resumeAt) {
      await new Promise((done) => setTimeout(done, Math.min(250, resumeAt - Date.now())));
      await control?.gate();
    }
  };

  /** `time`(초) 자리의 조각들을 달라고 한다. 한 번에 얼마를 줄지(15초쯤)는 서버가 정한다. */
  const ask = async (time, wanting) => {
    const formats = wanting.map(({ format }) => format);
    for (let hop = 0; hop < 4; hop += 1) {
      await rest();
      target.searchParams.set("rn", String(asked));
      asked += 1;
      const body = buildRequest({ time, formats, config, poToken, contexts });
      last = readAnswer(await request.post(target.href, body), contexts);
      resumeAt = Date.now() + Math.min(last.waitMs, 30_000);
      if (!last.redirect) return;
      const next = new URL(last.redirect);
      // 토큰을 실어 보내는 요청이다. 유튜브의 미디어 서버가 아니면 따라가지 않는다.
      if (next.protocol !== "https:" || !next.hostname.endsWith(".googlevideo.com")) {
        throw new Error("서버가 모르는 곳으로 옮기라고 합니다");
      }
      aim(next);
    }
    throw new Error("서버가 안내한 주소가 너무 여러 번 바뀝니다");
  };

  const isFor = ({ format }, media) =>
    media.itag === Number(format.itag) && media.lastModified === Number(format.lastModified);

  /** 마지막 답에서 필요한 조각을 골라 저장한다. 자리와 크기가 색인과 같은 것만 믿는다. */
  const keep = async () => {
    let count = 0;
    for (const media of last.media) {
      const track = tracks.find((one) => isFor(one, media));
      const segment = track?.wanted.find(({ start, bytes }) => start === media.start && bytes === media.bytes.length);
      if (!segment || track.cache.has(segment.name)) continue;
      await track.cache.write(segment.name, track.index.toMp4(media.bytes, segment));
      count += 1;
    }
    return count;
  };

  /** 새로 물으면 풀릴 수 있다고 알린다(net.js 의 `isRefused`). */
  const giveUp = () =>
    Object.assign(new Error(`조각을 받지 못했습니다(SABR${last.refused && `: ${last.refused}`})`), { refused: true });

  return {
    async open(time) {
      for (let tries = 0; tries < MAX_IDLE; tries += 1) {
        await ask(time, tracks);
        for (const track of tracks) {
          const head = last.media.find((media) => media.start === 0 && isFor(track, media));
          if (head?.bytes.length > track.format.indexRange.end) track.index = readIndex(track.format, head.bytes);
        }
        // 앞머리와 함께 온 조각들은 버리지 않는다. `fetch` 가 먼저 챙긴다.
        if (tracks.every((track) => track.index)) return;
      }
      throw giveUp();
    },

    async fetch(report) {
      for (let idle = 0; ; idle += 1) {
        if (await keep()) idle = 0;
        let done = 0;
        let total = 0;
        const missing = [];
        for (const track of tracks) {
          let next = null;
          for (const segment of track.wanted) {
            total += segment.bytes;
            if (track.cache.has(segment.name)) done += segment.bytes;
            else next ??= segment;
          }
          if (next) missing.push({ track, time: next.time });
        }
        report(done, total);
        if (!missing.length) return;
        // 거절이라고 적어 왔으면 거듭 물어도 같다.
        if (idle > (last.refused ? 1 : MAX_IDLE)) throw giveUp();
        if (idle) resumeAt = Math.max(resumeAt, Date.now() + idle * 300);
        // 한참 뒤엣것만 남은 트랙은 이번에 묻지 않는다. 함께 물으면 이미 받은 자리를 또 보내온다.
        const time = Math.min(...missing.map((one) => one.time));
        await ask(time, missing.filter((one) => one.time <= time + 10).map((one) => one.track));
      }
    },
  };
}
