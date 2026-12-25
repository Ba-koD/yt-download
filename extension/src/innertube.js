// 유튜브 내부 API(InnerTube)에서 받을 수 있는 포맷과 받는 길을 알아 온다.
//
// 어떤 클라이언트라고 말하고 묻느냐에 따라 주는 것이 다르다. 포맷마다 주소를 주기도 하고, 주소 없이 SABR 만
// 주기도 한다(sabr.js).
//
// - 웹 계열(`TVHTML5_SIMPLY`·`WEB`…)은 페이지에서 만든 PO 토큰을 붙이면 영상 끝까지 준다.
// - 앱 계열(`ANDROID_VR`·`IOS`·`ANDROID`)은 브라우저에서 만들 수 없는 토큰을 요구한다. 그게 없으면 라이브가 아닌
//   영상은 앞 60초쯤까지만 주고 그 너머는 언제나 403 이다. 세 곳의 경계가 바이트까지 같고, 기다려도 안 열린다.
//
// 같은 번호(itag)면 어디서 받든 같은 파일이다(크기·색인·바이트를 견주어 확인했다). 그래서 받다가 갈아타도 이어진다.

import { request } from "./net.js";

const PLAYER_ENDPOINT = "https://www.youtube.com/youtubei/v1/player?prettyPrint=false";

// 클라이언트 정보가 낡으면 유튜브가 주소를 주지 않는다. 가장 먼저 의심할 곳이다.

/**
 * 포맷마다 주소를 주는 웹 계열. 게스트·무료·프리미엄 모두 이 길이 가장 빠르다.
 * **인증 없이** 물어야 한다(붙이면 HTTP 400). 공식 뮤직비디오 따위는 여기서도 SABR 만 준다.
 */
const TV_CLIENT = { clientName: "TVHTML5_SIMPLY", clientVersion: "1.0", hl: "en", gl: "US" };

/** 로그인해야 볼 수 있는 영상(비공개·멤버 전용)의 주소를 준다. */
const CREATOR_CLIENT = { clientName: "WEB_CREATOR", clientVersion: "1.20250219.00.00", hl: "ko", gl: "KR" };

/** 유튜브 화면이 쓰는 것. 이 페이지에서 볼 수 있는 영상이면 답하지만 SABR 만 준다. */
const WEB_CLIENT = { clientName: "WEB", clientVersion: "2.20260826.01.00", hl: "en", gl: "US" };
const MUSIC_CLIENT = { clientName: "WEB_REMIX", clientVersion: "1.20261215.01.00", hl: "en", gl: "US" };

export const VR_CLIENT = {
  clientName: "ANDROID_VR",
  clientVersion: "1.65.10",
  deviceMake: "Oculus",
  deviceModel: "Quest 3",
  androidSdkVersion: 32,
  osName: "Android",
  osVersion: "12L",
  hl: "en",
  gl: "US",
};
const IOS_CLIENT = {
  clientName: "IOS",
  clientVersion: "20.10.4",
  deviceMake: "Apple",
  deviceModel: "iPhone16,2",
  osName: "iPhone",
  osVersion: "18.3.2.22D82",
  hl: "en",
  gl: "US",
};
const ANDROID_CLIENT = {
  clientName: "ANDROID",
  clientVersion: "20.10.38",
  androidSdkVersion: 34,
  osName: "Android",
  osVersion: "14",
  hl: "en",
  gl: "US",
};

/**
 * 처음 받은 길이 거절당했을 때 차례로 물어볼 곳. `WEB` 은 받는 방법도 토큰을 묶는 값도 달라서 다른 길이 막혀도
 * 통한다. 앱 계열은 토큰을 아예 못 만들 때 앞 60초라도 받으려고 둔다.
 */
export const DETOURS = [WEB_CLIENT, IOS_CLIENT, ANDROID_CLIENT];

/** 웹 계열은 `sts`(signatureTimestamp)가 없으면 `UNPLAYABLE` 로 끝나고 주소를 하나도 주지 않는다. */
const isWeb = ({ clientName }) => /^(WEB|TVHTML5)/.test(clientName);

/** 로그인 증명을 함께 보내는 곳. 필요 없는 곳에는 보내지 않는다. */
const WITH_LOGIN = [CREATOR_CLIENT, WEB_CLIENT, MUSIC_CLIENT];

export function buildPlayerRequest(videoId, visitorData, client = VR_CLIENT, sts) {
  const body = {
    videoId,
    context: { client: { ...client, visitorData: visitorData || "" } },
    contentCheckOk: true,
    racyCheckOk: true,
  };
  if (sts) {
    body.playbackContext = {
      contentPlaybackContext: { html5Preference: "HTML5_PREF_WANTS", signatureTimestamp: sts },
    };
  }
  return body;
}

/** 유튜브 첫 화면에서 방문자 ID를 얻는다. 이게 없으면 로그인하라는 답이 온다. */
export async function fetchVisitorData() {
  return extractVisitorData(await request.text("https://www.youtube.com/"));
}

export function extractVisitorData(html) {
  const match =
    html.match(/"VISITOR_DATA"\s*:\s*"([^"]+)"/) || html.match(/"visitorData"\s*:\s*"([^"]+)"/);
  return match ? match[1] : null;
}

const ORIGIN = "https://www.youtube.com";

/** 유튜브가 직접 알려 준 사유만 분류한다. 403 자체나 방송 종료 시각으로 추정하지 않는다. */
function playbackNotice(player) {
  const status = player?.playabilityStatus;
  if (!status || status.status === "OK") return "";
  const renderer = status.errorScreen?.playerErrorMessageRenderer;
  const label = (text) => text?.simpleText || text?.runs?.map((run) => run.text).join("") || "";
  const reason = [status.reason, label(renderer?.reason), label(renderer?.subreason)].filter(Boolean).join(" ");
  if (/회원 전용|멤버십 전용|members[- ]only|join this channel to get access/i.test(reason)) {
    return "유튜브에서 회원 전용으로 표시됩니다. 현재 계정으로 영상을 재생할 수 있는지 확인하세요";
  }
  if (/처리\s*중|처리하고 있|processing (?:this|the|your) video|(?:video|live ?stream(?: recording)?) is (?:still )?being processed/i.test(reason)) {
    return "유튜브에서 영상을 처리 중입니다. 잠시 후 유튜브 탭을 새로고침하세요";
  }
  return "";
}

/**
 * 영상의 포맷을 물어본다. 차례로 물어, 받을 거리를 처음 준 답을 쓴다.
 *
 * `WEB` 은 거의 모든 영상에 답하지만 조각을 차례차례만 줘서 뒤에 둔다. `ANDROID_VR` 은 다 안 될 때 남는
 * 길이다. 이 답까지 오면 앞 60초쯤까지만 받힌다. 볼 수 없는 영상이면 그 이유도 여기서 얻는다.
 *
 * @param client 갈아탈 곳. 주면 그곳에만 묻는다.
 * @param sts 페이지의 `STS`. 없으면 웹 계열에는 묻지 않는다.
 */
export async function fetchPlayerResponse(videoId, visitorData, { client, sts } = {}) {
  const auth = await authHeaders().catch(() => null);
  const ask = (who) => requestPlayer(videoId, visitorData, who, { auth, sts });
  if (client) return ask(client);

  let unavailable;
  for (const who of sts ? [TV_CLIENT, auth && CREATOR_CLIENT, WEB_CLIENT].filter(Boolean) : []) {
    try {
      const answer = await ask(who);
      if (answer?.playabilityStatus?.status === "OK" && hasMedia(answer)) return answer;
      // 재생 가능한 답이 하나도 없을 때만 웹에서 확인한 구체적인 안내를 쓴다.
      if (playbackNotice(answer)) unavailable = answer;
    } catch {
      // 이 길이 막혔으면 다음에 묻는다.
    }
  }
  try {
    const last = await ask(VR_CLIENT);
    return unavailable && last?.playabilityStatus?.status !== "OK" ? unavailable : last;
  } catch (error) {
    if (unavailable) return unavailable;
    throw error;
  }
}

function requestPlayer(videoId, visitorData, client, { auth, sts, signal } = {}) {
  return request.json(PLAYER_ENDPOINT, {
    signal,
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Goog-Visitor-Id": visitorData || "",
      ...(WITH_LOGIN.includes(client) ? auth : {}),
    },
    body: JSON.stringify(buildPlayerRequest(videoId, visitorData, client, isWeb(client) ? sts : undefined)),
  });
}

/** 색인 없이 조각 번호로 받는 포맷인지. 라이브와 막 끝난 라이브가 그렇다. */
const isSegmented = (format) => !format.indexRange && format.targetDurationSec > 0;

/**
 * 먼저 물은 클라이언트가 빼고 알려주는 포맷을 다른 클라이언트에게서 얻는다(실측: 일반 영상 192편, 라이브 54개).
 *
 * - **라이브**: `TVHTML5_SIMPLY` 는 VP9 와 HDR 을 빼거나 주소를 아예 주지 않는다. 그 답만 믿으면 QHD
 *   방송이 1080p 까지로 보인다. `ANDROID` 가 가장 많이 알려주고 `IOS` 는 HDR 을 뺀다. 둘의 주소는 `n`
 *   해독도 PO 토큰도 없이 방송 처음부터 끝까지 받힌다.
 * - **일반 영상**: 프리미엄 1080p·360°·4채널 소리·음성 품질 개선은 `WEB` 에만, 고음질 음악(256kbps)은
 *   로그인한 `WEB_REMIX`(유튜브 뮤직)에만 있다.
 *
 * 덤으로 묻는 것이라, 못 얻거나 늦으면 먼저 받은 것만으로 그대로 간다.
 */
export async function fetchOthers(videoId, visitorData, player, sts) {
  const auth = await authHeaders().catch(() => null);
  const ask = async (client) => {
    try {
      return await requestPlayer(videoId, visitorData, client, { auth, sts, signal: AbortSignal.timeout(8000) });
    } catch {
      return null;
    }
  };
  if (player?.streamingData?.adaptiveFormats?.some(isSegmented)) return Promise.all([ANDROID_CLIENT, IOS_CLIENT].map(ask));
  return sts ? Promise.all([WEB_CLIENT, auth && MUSIC_CLIENT].filter(Boolean).map(ask)) : [];
}

/**
 * 받을 거리가 있는 답인지.
 *
 * 포맷마다 주소를 줬거나(보통), 주소는 없어도 `serverAbrStreamingUrl` 을 줬으면(뮤직비디오)
 * 받을 수 있다. 후자는 SABR 로 조각을 받는다(`sabr.js`).
 */
function hasMedia(playerResponse) {
  const formats = playerResponse?.streamingData?.adaptiveFormats || [];
  if (formats.some((format) => format.url)) return true;
  return Boolean(
    playerResponse?.streamingData?.serverAbrStreamingUrl &&
      playerResponse?.playerConfig?.mediaCommonConfig?.mediaUstreamerRequestConfig
        ?.videoPlaybackUstreamerConfig,
  );
}

/**
 * 유튜브가 로그인으로 인정하는 인증 헤더.
 *
 * 쿠키만 보내면 로그인으로 쳐주지 않는다. `SAPISID` 쿠키와 지금 시각을 섞어
 * SHA-1 로 해시한 값을 함께 보내야 내 계정으로 물어본 것이 된다.
 * 브라우저 밖(테스트)에서는 쿠키가 없으므로 `null` 을 돌려주고 조용히 넘어간다.
 */
export async function authHeaders() {
  const sapisid = readCookie("SAPISID") || readCookie("__Secure-3PAPISID");
  if (!sapisid || typeof crypto === "undefined" || !crypto.subtle) return null;

  const stamp = Math.floor(Date.now() / 1000);
  const digest = await sha1(`${stamp} ${sapisid} ${ORIGIN}`);
  return {
    Authorization: `SAPISIDHASH ${stamp}_${digest}`,
    "X-Origin": ORIGIN,
    "X-Goog-AuthUser": "0",
  };
}

function readCookie(name) {
  if (typeof document === "undefined") return null;
  const prefix = `${name}=`;
  const found = document.cookie.split("; ").find((pair) => pair.startsWith(prefix));
  return found ? found.slice(prefix.length) : null;
}

export async function sha1(text) {
  const digest = await crypto.subtle.digest("SHA-1", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

/**
 * 받아서 mp4 로 담을 수 있는 포맷인지.
 *
 * mp4 로 오는 것은 코덱을 가리지 않는다 — 코덱 설명을 그대로 옮겨 담는다. WebM 은 VP9 와 Opus 를
 * 받으면서 mp4 로 바꿔 담는다(webm.js). 조각을 고를 수 있어야 하므로 색인이나 조각 번호가 있어야 한다.
 */
const canSave = (format) =>
  /^(video|audio)\/(mp4;|webm;\s*codecs="(vp9(\.[02])?"|vp09\.0[02]\.|opus"))/.test(format.mimeType) &&
  !format.drmFamilies &&
  Boolean(isSegmented(format) || (format.indexRange && format.initRange));

/**
 * 답들에서 받을 수 있는 포맷을 모아 고르기 좋게 정리한다.
 *
 * 받는 길은 포맷마다 다르다.
 * - 일반 영상: 파일 하나에 색인이 있어 필요한 바이트만 집어온다.
 * - 라이브: 색인이 없고 조각 번호(`&sq=N`)로 하나씩 받는다. 실제 시각은 조각에서 읽는다.
 * - 주소(`url`)를 안 준 것: `sabr` 로 연 자리에서 조각을 받는다(sabr.js). 색인이 있을 때만 된다.
 *
 * @param others 덤으로 물은 답들. 앞선 답에 없는 포맷만 보탠다.
 * @param openSabr `(주소, 설정) => Promise<{url, config, poToken}>`. 안 주면 주소가 있는 것만 쓴다.
 */
export function readFormats(playerResponse, others = [], openSabr = null) {
  const status = playerResponse?.playabilityStatus?.status;
  if (status && status !== "OK") {
    const notice = playbackNotice(playerResponse);
    if (notice) throw Object.assign(new Error(notice), { playbackNotice: notice });
    const reason = playerResponse.playabilityStatus.reason || status;
    throw new Error(`재생할 수 없는 영상입니다: ${reason}`);
  }

  // 방송 종료 직후에는 한쪽은 라이브 조각, 다른 쪽은 다시보기 색인을 줄 수 있다.
  // 같은 시간축에서 함께 받을 수 있는 영상과 소리만 한 목록에 둔다.
  const groups = new Map();
  let primary;
  for (const player of [playerResponse, ...others]) {
    const { adaptiveFormats = [], serverAbrStreamingUrl } = player?.streamingData || {};
    const config = player?.playerConfig?.mediaCommonConfig?.mediaUstreamerRequestConfig?.videoPlaybackUstreamerConfig;
    // 준비(n 풀기, 토큰)에 시간이 들어 정말 받을 때 연다. 영상과 소리가 같은 답에서 왔으면 함께 쓴다.
    let opened;
    const sabr = openSabr && serverAbrStreamingUrl && config && (() => {
      opened ??= openSabr(serverAbrStreamingUrl, config).catch((error) => {
        opened = null;
        throw error;
      });
      return opened;
    });
    for (const format of adaptiveFormats) {
      if (!canSave(format) || !(format.url || (sabr && format.indexRange))) continue;
      const one = { ...describe(format), sabr: format.url ? null : sabr, extra: player !== playerResponse };
      const live = isSegmented(format);
      if (!groups.has(live)) groups.set(live, new Map());
      const group = groups.get(live);
      if (!group.has(one.id)) group.set(one.id, one);
      if (one.mimeType.startsWith("video/")) primary ??= group;
    }
  }
  const found = primary ?? groups.values().next().value ?? new Map();
  const details = playerResponse?.videoDetails;
  const broadcast = playerResponse?.microformat?.playerMicroformatRenderer?.liveBroadcastDetails;
  // 방송은 끝났지만 아직 조각 번호로 제공되는 경우에만 다시보기 전환 가능성을 안내한다.
  const postLive = found === groups.get(true) && !details?.isLive && !broadcast?.isLiveNow &&
    Boolean(details?.isPostLiveDvr || broadcast?.endTimestamp);
  const pick = (kind, ...keys) =>
    withLabels(inOrder([...found.values()].filter((format) => format.mimeType.startsWith(kind)), keys));

  return {
    video: pick("video/",
      (f) => -f.height || 0,
      (f) => /HDR/.test(f.qualityLabel), // HDR 은 볼 수 있는 화면이 따로 있어 먼저 고르지 않는다
      (f) => -f.fps || 0,
      (f) => rankOf(["H.264", "AV1", "VP9"], f),
      (f) => f.marks.length,
      (f) => -f.bitrate || 0),
    // 맨 앞의 것이 "영상+소리"의 기본 소리다. 원본이고 어디서나 재생되는 것이어야 한다.
    audio: pick("audio/",
      (f) => (f.dub ? (f.dub.startsWith("한국어") ? 1 : 2) : 0),
      (f) => f.dub,
      (f) => f.marks.length,
      (f) => f.extra,
      (f) => f.channels > 2,
      (f) => rankOf(["AAC", "Opus"], f),
      (f) => -f.bitrate || 0),
    postLive,
    durationSeconds: Number(details?.lengthSeconds || 0),
    title: details?.title || "",
  };
}

/** 앞 기준이 같으면 다음 기준으로 견주어 세운다. */
function inOrder(list, keys) {
  return list.sort((a, b) => {
    for (const key of keys) {
      const [x, y] = [key(a), key(b)];
      if (x < y) return -1;
      if (x > y) return 1;
    }
    return 0;
  });
}

const rankOf = (names, format) => (names.indexOf(shortCodec(format.codec)) + 1) || names.length + 1;

/**
 * 같은 번호(itag)의 변형을 가르는 표시를 읽는다. `{acont: "original", lang: "en-US", drc: "1"}` 처럼 된다.
 * 짧은 protobuf 가 base64 로 온다: 항목마다 `이름(1) 값(2)` 이고 둘 다 글자다.
 * 읽을 줄 모르는 표시면 원본과 섞이지 않게 표시 자체를 값으로 삼는다.
 */
function readTags(xtags) {
  if (!xtags) return {};
  let raw = "";
  try {
    raw = atob(decodeURIComponent(xtags).replace(/-/g, "+").replace(/_/g, "/"));
  } catch {
    // 아래에서 못 읽은 것으로 다룬다.
  }
  // deno-lint-ignore no-control-regex -- 0x12는 protobuf 두 번째 문자열 필드의 키다.
  const tags = [...raw.matchAll(/\n[^]\n[^]([\w-]+)\x12[^]([\w.-]+)/g)].map(([, name, value]) => [name, value]);
  return tags.length ? Object.fromEntries(tags) : { 변형: xtags };
}

/** 표시에 붙인 이름. 유튜브 한국어 화면이 쓰는 말이다. */
const MARK_NAMES = { drc: "안정적인 볼륨", vb: "음성 품질 개선", sr: "초해상도", vproj: "360°" };
const TRACK_KINDS = { dubbed: "더빙", "dubbed-auto": "자동 더빙", descriptive: "화면 해설" };

/** 원본이 아닌 소리면 무엇인지("영어(미국) 자동 더빙"). 원본이면 빈 글자다. */
function dubName(track, { acont }) {
  // `audioIsDefault` 는 믿을 수 없다. 묻는 언어에 맞춘 더빙이 기본으로 오기도 한다(실측).
  if (!track || (acont ? acont === "original" : track.audioIsDefault)) return "";
  let language = track.displayName;
  try {
    language = new Intl.DisplayNames(["ko"], { type: "language" }).of(track.id.split(".")[0]);
  } catch {
    // 모르는 언어면 유튜브가 준 이름을 그대로 쓴다.
  }
  return [language, TRACK_KINDS[acont]].filter(Boolean).join(" ");
}

function describe(format) {
  const { acont, lang: _lang, ...variant } = readTags(format.xtags);
  const dub = dubName(format.audioTrack, { acont });
  const marks = Object.entries(variant);
  return {
    // 받아 둔 조각과 담아 둔 구간이 포맷을 가리키는 이름. 원본은 번호(itag) 그대로다.
    id: [format.itag, dub && format.audioTrack.id, ...marks.map(([name, value]) => (value === "1" ? name : value))]
      .filter(Boolean).join("-").replace(/[^\w.-]/g, "_"),
    itag: format.itag,
    url: format.url,
    // SABR 요청에서 포맷을 가리킬 때 itag 와 함께 보내야 하는 값들.
    lastModified: format.lastModified || 0,
    xtags: format.xtags,
    mimeType: format.mimeType,
    // 받은 조각을 mp4 로 옮겨 담아야 하는지.
    webm: format.mimeType.includes("/webm"),
    codec: (format.mimeType.match(/codecs="([^"]+)"/) || [])[1] || "",
    width: format.width,
    height: format.height,
    fps: format.fps,
    bitrate: format.bitrate,
    qualityLabel: format.qualityLabel,
    channels: format.audioChannels,
    dub,
    marks: marks.map(([name]) => MARK_NAMES[name] || name),
    contentLength: Number(format.contentLength || 0),
    initRange: numericRange(format.initRange),
    indexRange: numericRange(format.indexRange),
    // 라이브 조각의 목표 길이(초). 번호를 어림할 때만 쓰며 실제 시각은 tfdt에서 읽는다.
    segmentSeconds: Number(format.targetDurationSec) || 0,
  };
}

function numericRange(range) {
  return range ? { start: Number(range.start), end: Number(range.end) } : null;
}

const kbps = (format) => `${Math.round((format.bitrate || 0) / 1000)}kbps`;

/** Map.groupBy 가 없는 브라우저에서도 같은 이름이나 같은 수신 경로끼리 묶는다. */
export function groupBy(items, keyOf) {
  const groups = new Map();
  for (const item of items) {
    const key = keyOf(item);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(item);
  }
  return groups;
}

/** 목록에서 서로 다른 이름이 되게 한다. 유튜브는 1080×608 을 "480p" 라고 적어 보내기도 한다. */
function withLabels(list) {
  for (const format of list) format.label = formatLabel(format);
  for (const detail of [(format) => `${format.width}×${format.height}`, kbps]) {
    const seen = groupBy(list, (format) => format.label);
    for (const same of seen.values()) {
      if (new Set(same.map(detail)).size > 1) for (const format of same) format.label += ` ${detail(format)}`;
    }
  }
  return list;
}

/** 화면에 보여줄 짧은 이름. */
export function formatLabel(format) {
  if (format.label) return format.label;
  const marks = format.marks || [];
  if (format.mimeType.startsWith("audio/")) {
    const channels = { 4: "4채널", 6: "5.1", 8: "7.1" }[format.channels];
    return [format.dub, kbps(format), shortCodec(format.codec), channels, ...marks].filter(Boolean).join(" ");
  }
  // qualityLabel 은 "2160p60" 처럼 주사율까지 담고 있다. 그게 없을 때만 직접 붙인다.
  const fallback = `${format.height}p${format.fps > 30 ? format.fps : ""}`;
  return [format.qualityLabel || fallback, shortCodec(format.codec), ...marks].join(" ");
}

const CODEC_NAMES = [
  [/^avc[13]/, "H.264"], [/^av01/, "AV1"], [/^vp0?9/, "VP9"], [/^mp4a\.40\.(5|29)$/, "HE-AAC"], [/^mp4a/, "AAC"],
  [/^opus/, "Opus"], [/^ac-3/, "AC-3"], [/^ec-3/, "E-AC-3"],
];

export function shortCodec(codec) {
  return CODEC_NAMES.find(([shape]) => shape.test(codec))?.[1] ?? codec;
}
