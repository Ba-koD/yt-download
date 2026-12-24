// 유튜브 내부 API(InnerTube)에서 실제 다운로드 주소를 받아온다.
//
// 웹 클라이언트로 물어보면 요즘은 주소를 주지 않는다(SABR 로 넘어갔다).
// 반면 ANDROID_VR 클라이언트로 물어보면 포맷마다 직접 주소를 주고,
// 그 주소에는 속도 제한용 n 파라미터도 붙지 않아 서명 해독이 필요 없다.

import { request } from "./net.js";

const PLAYER_ENDPOINT = "https://www.youtube.com/youtubei/v1/player?prettyPrint=false";

// 이 클라이언트 정보가 낡으면 유튜브가 주소를 주지 않는다. 가장 먼저 의심할 곳이다.
export const CLIENT = {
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

/**
 * 403 이 났을 때 갈아탈 클라이언트들.
 *
 * 주소가 만료된 경우를 잡는 용도다. **60초 벽에는 소용이 없다** — 로그인하지 않으면
 * 유튜브가 앞부분 약 60초까지만 내어주는데, `ANDROID_VR`·`IOS`·`ANDROID` 셋의 경계가
 * 바이트까지 똑같아서(245.7MB 파일에서 셋 다 23.27MB) 갈아타도 그대로 막힌다.
 * 60초 너머를 받으려면 `WEB_CREATOR`(로그인) 나 `TVHTML5_SIMPLY`(로그아웃) 로 물어
 * PO 토큰을 붙여야 한다(`fetchPlayerResponse`).
 *
 * 갈아타도 안전한 이유: 같은 itag 면 세 클라이언트가 **완전히 같은 파일**을 준다.
 * contentLength·initRange·indexRange·lastModified 가 모두 같고, 앞부분 바이트를 받아
 * 견주어도 같았다. 그래서 받다가 중간에 주소만 바꿔 끼워도 이어진다.
 */
export const FALLBACK_CLIENTS = [
  {
    clientName: "IOS",
    clientVersion: "20.10.4",
    deviceMake: "Apple",
    deviceModel: "iPhone16,2",
    osName: "iPhone",
    osVersion: "18.3.2.22D82",
    hl: "en",
    gl: "US",
  },
  {
    clientName: "ANDROID",
    clientVersion: "20.10.38",
    androidSdkVersion: 34,
    osName: "Android",
    osVersion: "14",
    hl: "en",
    gl: "US",
  },
];

/** 기본 클라이언트부터 차례로 돌 목록. 몫이 떨어지면 다음 것으로 갈아탄다. */
export const ROTATION = [CLIENT, ...FALLBACK_CLIENTS];

export function buildPlayerRequest(videoId, visitorData, client = CLIENT, sts) {
  const body = {
    videoId,
    context: { client: { ...client, visitorData: visitorData || "" } },
    contentCheckOk: true,
    racyCheckOk: true,
  };
  // TVHTML5_SIMPLY 는 이게 없으면 UNPLAYABLE 로 끝난다(주소를 하나도 주지 않는다).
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

/**
 * 내 비공개·멤버 전용 영상을 물어볼 때 쓰는 클라이언트.
 *
 * ANDROID_VR 은 로그인 정보를 아예 받아주지 않아서 "Please sign in" 으로 끝난다.
 * 창작자용 클라이언트는 로그인 상태를 인정하지만, 쿠키만으로는 부족하고
 * 아래 SAPISIDHASH 인증 헤더까지 있어야 한다(유튜브 웹 화면이 쓰는 방식과 같다).
 */
const CREATOR_CLIENT = {
  clientName: "WEB_CREATOR",
  clientVersion: "1.20250219.00.00",
  hl: "ko",
  gl: "KR",
};

/**
 * 로그인하지 않았을 때 60초 벽을 넘게 해주는 클라이언트.
 *
 * 로그아웃 상태에서 `WEB` 계열은 이제 평범한 주소를 주지 않고 SABR 만 준다. 그런데
 * `TVHTML5_SIMPLY` 는 **여전히 포맷마다 직접 주소를 준다**(게스트 브라우저에서 실측:
 * 검색으로 뽑은 일반 영상 12개가 모두 주소를 줬다). 주소가 `c=TVHTML5_SIMPLY` 라
 * 웹 계열로 쳐주므로, 여기에 방문자에 묶은 PO 토큰을 `&pot=` 로 붙이면 벽이 사라진다
 * (토큰 없이 65초 → 403, 붙이면 맨 끝까지 206 — 영상 둘로 갈라 확인했다).
 *
 * **`signatureTimestamp` 가 없으면 `UNPLAYABLE` 로 끝나고 주소를 하나도 주지 않는다.**
 * 그래서 이 클라이언트는 STS 를 구할 수 있을 때만 쓴다.
 *
 * 안 되는 것: 공식 뮤직비디오는 이 클라이언트로도 SABR 만 준다(8개 중 7개).
 * 그때는 아래 `CLIENT` 로 떨어져 앞 60초까지만 받힌다.
 */
const TV_CLIENT = {
  clientName: "TVHTML5_SIMPLY",
  clientVersion: "1.0",
  hl: "en",
  gl: "US",
};

const ORIGIN = "https://www.youtube.com";

/**
 * 포맷 주소를 받아 온다. **로그인해 있으면 내 계정으로 먼저 물어본다.**
 *
 * 왜 로그인 쪽이 먼저인가 — 유튜브가 2026-08-02 에 바꿔서, `ANDROID_VR` 같은 클라이언트는
 * PO 토큰 없이는 **영상 앞부분 약 60초까지만** 내어준다. 그 너머는 받은 양과 상관없이
 * 언제나 403 이고, 클라이언트를 갈아타도(IOS·ANDROID) 경계가 바이트까지 똑같다.
 * 기다려도 열리지 않는다 — 위치 제한이지 몫이 아니다.
 *
 * 반면 `WEB_CREATOR` 로 로그인해 물으면 **파일 끝까지 준다**(0%·50%·99% 전부 206 확인).
 * 영상 넷으로 재봤고, `contentLength`·`initRange`·`indexRange` 가 `ANDROID_VR` 것과
 * 완전히 같아서 색인·조각 경계·이어받기가 그대로 맞는다. 대신 주소에 `n` 이 붙어 있어
 * 풀어야 한다(`nsig.js`. 안 풀면 403).
 *
 * **로그인 여부와 상관없이 `TVHTML5_SIMPLY` 를 먼저 본다.** 무료 계정에서는 `WEB_CREATOR` 가
 * PO 토큰을 붙여도 벽을 못 넘는다(실측). 전에 넘었던 것은 프리미엄 면제 덕이었다.
 * `TVHTML5_SIMPLY` 는 무료·게스트 모두 끝까지 준다. 다만 **토큰을 방문자에 묶어야 한다** —
 * 인증 없이 받은 주소라 계정 토큰을 붙이면 403 그대로다.
 *
 * `WEB_CREATOR` 는 이제 비공개·멤버 전용처럼 계정이 있어야 나오는 것만 맡는다.
 * 둘 다 주소를 못 주면(공식 뮤직비디오) 예전대로 `ANDROID_VR` 이라 앞 60초까지만 받힌다.
 *
 * @param options.sts 페이지의 `STS`. TVHTML5_SIMPLY 를 쓰려면 꼭 있어야 한다.
 */
export async function fetchPlayerResponse(videoId, visitorData, client = CLIENT, options = {}) {
  // 부르는 쪽이 클라이언트를 콕 집어 줬으면(갈아타기 중이다) 그대로 따른다.
  if (client === CLIENT) {
    // 로그인 여부와 상관없이 이쪽을 먼저 본다. **인증 없이** 물어야 한다
    // (인증 헤더를 붙이면 HTTP 400 이다 — 실측).
    const sts = await readSts(options.sts);
    if (sts) {
      try {
        const open = await requestPlayer(videoId, visitorData, TV_CLIENT, null, sts);
        // 주소를 실제로 줬을 때만 받아들인다. 뮤직비디오는 status 가 OK 라도
        // SABR 만 주므로, 그때는 아래 길로 떨어지는 편이 낫다.
        if (open?.playabilityStatus?.status === "OK" && hasDirectUrl(open)) return open;
      } catch {
        // 이 길이 막히면 조용히 아래로 간다.
      }
    }

    // 내 비공개·멤버 전용 영상은 계정으로 물어야 나온다. 여기도 STS 가 필요하다 —
    // 없으면 "페이지를 새로고침해야 합니다"(UNPLAYABLE)로 끝난다(실측).
    try {
      const auth = await authHeaders();
      if (auth) {
        const mine = await requestPlayer(videoId, visitorData, CREATOR_CLIENT, auth, sts);
        if (mine?.playabilityStatus?.status === "OK" && hasDirectUrl(mine)) return mine;
      }
    } catch {
      // 로그인 쪽이 안 되면 조용히 아래 길로 간다.
    }
  }

  const first = await requestPlayer(videoId, visitorData, client);
  if (first?.playabilityStatus?.status === "OK") return first;

  // 로그인해야 볼 수 있는 영상이면 내 계정으로 다시 물어본다.
  try {
    const auth = await authHeaders();
    if (!auth) return first;
    const second = await requestPlayer(videoId, visitorData, CREATOR_CLIENT, auth);
    if (second?.playabilityStatus?.status === "OK") return second;
  } catch {
    // 두 번째 시도가 실패해도 첫 번째 결과의 이유를 그대로 보여준다.
  }
  return first;
}

function requestPlayer(videoId, visitorData, client, extraHeaders, sts) {
  return request.json(PLAYER_ENDPOINT, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Goog-Visitor-Id": visitorData || "",
      ...extraHeaders,
    },
    body: JSON.stringify(buildPlayerRequest(videoId, visitorData, client, sts)),
  });
}

/** 색인 없이 조각 번호로 받는 포맷인지. 라이브와 막 끝난 라이브가 그렇다. */
const isSegmented = (format) => !format.indexRange && format.targetDurationSec > 0;

/** WebM 에 담긴 8비트 VP9 인지(`vp9`·`vp09.00.…`). HDR(`vp9.2`)은 옮겨 담을 줄 모른다(webm.js). */
const isPlainVp9 = (format) =>
  /^video\/webm;\s*codecs="(vp9(\.0)?|vp09\.00\.[^"]+)"/.test(format.mimeType);

/**
 * 라이브의 VP9 화질을 답(`player`)에 보탠다.
 *
 * 라이브의 1440p 이상은 VP9 뿐인데, 맨 먼저 묻는 `TVHTML5_SIMPLY` 는 라이브에서 VP9 를 **아예 빼고**
 * 알려준다. 그 답만 믿으면 QHD 방송이 1080p 까지로 보인다(실측). `IOS`·`ANDROID` 는 다 알려주고,
 * 그 주소는 `n` 해독도 PO 토큰도 없이 방송 처음부터 끝까지 받힌다(실측).
 *
 * 로그인 증명(`authHeaders`)은 붙이지 않는다. 못 얻으면 mp4 화질만으로 그대로 간다.
 */
export async function addLiveVp9(player, videoId, visitorData) {
  const formats = player?.streamingData?.adaptiveFormats || [];
  // 주소 없이 SABR 로만 받는 답은 그대로 둔다. 주소가 하나라도 섞이면 소리까지 걸러진다(readFormats).
  const direct = formats.filter((format) => format.url);
  if (!direct.some(isSegmented)) return;
  const heights = new Set(direct.filter(isMp4).map((format) => format.height));
  const addsQuality = (format) =>
    format.url && isSegmented(format) && isPlainVp9(format) && !heights.has(format.height);
  if (direct.some(addsQuality)) return;
  for (const client of FALLBACK_CLIENTS) {
    try {
      const other = await requestPlayer(videoId, visitorData, client);
      const found = (other?.streamingData?.adaptiveFormats || []).filter(addsQuality);
      if (found.length) {
        formats.push(...found);
        return;
      }
    } catch {
      // 다음 클라이언트에 묻는다.
    }
  }
}

/**
 * 받을 거리가 있는 답인지.
 *
 * 포맷마다 주소를 줬거나(보통), 주소는 없어도 `serverAbrStreamingUrl` 을 줬으면(뮤직비디오)
 * 받을 수 있다. 후자는 SABR 로 조각을 받는다(`sabr.js`).
 */
function hasDirectUrl(playerResponse) {
  const formats = playerResponse?.streamingData?.adaptiveFormats || [];
  if (formats.some((format) => format.url)) return true;
  return Boolean(
    playerResponse?.streamingData?.serverAbrStreamingUrl &&
      playerResponse?.playerConfig?.mediaCommonConfig?.mediaUstreamerRequestConfig
        ?.videoPlaybackUstreamerConfig,
  );
}

/**
 * `STS`(signatureTimestamp)를 구한다.
 *
 * 페이지 쪽에만 있는 값이라 부르는 쪽이 다리를 건너 가져다준다. 못 구해도 받기를 막지
 * 않는다 — TVHTML5_SIMPLY 를 건너뛰고 예전 길로 갈 뿐이다.
 */
async function readSts(source) {
  try {
    const value = typeof source === "function" ? await source() : source;
    return Number(value) || null;
  } catch {
    return null;
  }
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
 * 쓸 만한 포맷만 골라 정리한다.
 *
 * mp4 를 쓴다. mp4 는 sidx 색인이 있어서 구간을 바이트로 옮길 수 있고, 여는 프로그램도 가장 많다.
 * 다만 **라이브**는 mp4 가 1080p 에서 끝나고 그 위는 WebM(VP9)뿐이다. 그래서 mp4 에 없는 높이만
 * WebM 에서 가져온다 — 받으면서 mp4 로 옮겨 담는다(webm.js).
 *
 * 색인으로 받는 일반 영상의 WebM 은 색인 방식이 달라 아직 뺀다. AV1 이 없는 영상은 그래서
 * 1080p 까지만 보인다.
 */
export function readFormats(playerResponse) {
  const status = playerResponse?.playabilityStatus?.status;
  if (status && status !== "OK") {
    const reason = playerResponse.playabilityStatus.reason || status;
    throw new Error(`재생할 수 없는 영상입니다: ${reason}`);
  }

  const all = playerResponse?.streamingData?.adaptiveFormats || [];
  // 두 가지 방식이 있다.
  // - 일반 영상: 파일 하나에 색인(sidx)이 있어 필요한 바이트만 집어온다.
  // - 라이브: 색인이 없고 조각 번호(`&sq=N`)로 하나씩 받는다. 실제 시각은 조각에서 읽는다.
  // - 뮤직비디오: 주소를 아예 안 주고 `serverAbrStreamingUrl`(SABR) 만 준다.
  //   이때는 주소가 없어도 쓸 만한 포맷으로 친다 — 조각은 SABR 로 받는다(sabr.js).
  const sabrUrl = playerResponse?.streamingData?.serverAbrStreamingUrl || null;
  const sabrConfig =
    playerResponse?.playerConfig?.mediaCommonConfig?.mediaUstreamerRequestConfig
      ?.videoPlaybackUstreamerConfig || null;
  const viaSabr = Boolean(sabrUrl && sabrConfig && !all.some((format) => format.url));

  const mp4 = all.filter(
    (format) =>
      (format.url || viaSabr) &&
      isMp4(format) &&
      ((format.indexRange && format.initRange) || format.targetDurationSec > 0),
  );
  const heights = new Set(mp4.map((format) => format.height));
  const usable = mp4.concat(
    all.filter(
      (format) =>
        format.url && isSegmented(format) && isPlainVp9(format) && !heights.has(format.height),
    ),
  );

  const video = usable
    .filter((format) => format.mimeType.startsWith("video/"))
    .sort((a, b) => (b.height || 0) - (a.height || 0) || (b.bitrate || 0) - (a.bitrate || 0));
  const audio = usable
    .filter((format) => format.mimeType.startsWith("audio/"))
    .sort((a, b) => (b.bitrate || 0) - (a.bitrate || 0));

  return {
    video: video.map(describe),
    audio: audio.map(describe),
    durationSeconds: Number(playerResponse?.videoDetails?.lengthSeconds || 0),
    title: playerResponse?.videoDetails?.title || "",
    isLive: Boolean(playerResponse?.videoDetails?.isLiveContent),
    // 라이브·지난 라이브는 조각(`&sq=N`) 방식이라 mp4 에 색인이 없다.
    // 왜 못 받는지 구분해서 알려주려고 따로 표시해 둔다.
    liveWithoutIndex: all.length > 0 && usable.length === 0 && all.some(isSegmentedLive),
    // 주소가 없어 SABR 로 받아야 할 때 필요한 것들. 주소의 `n` 은 아직 안 풀린 상태다.
    sabr: viaSabr ? { url: sabrUrl, config: sabrConfig } : null,
  };
}

/// 색인 대신 조각 목록으로 오는 포맷인지. 라이브가 여기에 해당한다.
function isSegmentedLive(format) {
  return Boolean(format.url) && !format.indexRange;
}

function isMp4(format) {
  return format.mimeType.includes("mp4");
}

function describe(format) {
  return {
    itag: format.itag,
    url: format.url,
    // SABR 요청에서 포맷을 가리킬 때 itag 와 함께 보내야 하는 값.
    lastModified: format.lastModified || 0,
    mimeType: format.mimeType,
    // 받은 조각을 mp4 로 옮겨 담아야 하는지.
    webm: format.mimeType.startsWith("video/webm"),
    codec: (format.mimeType.match(/codecs="([^"]+)"/) || [])[1] || "",
    width: format.width,
    height: format.height,
    fps: format.fps,
    bitrate: format.bitrate,
    qualityLabel: format.qualityLabel,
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

/** 화면에 보여줄 짧은 이름. */
export function formatLabel(format) {
  if (format.mimeType.startsWith("audio/")) {
    return `${Math.round((format.bitrate || 0) / 1000)}kbps ${shortCodec(format.codec)}`;
  }
  // qualityLabel 은 "2160p60" 처럼 주사율까지 담고 있다. 그게 없을 때만 직접 붙인다.
  const fallback = `${format.height}p${format.fps > 30 ? format.fps : ""}`;
  return `${format.qualityLabel || fallback} ${shortCodec(format.codec)}`;
}

export function shortCodec(codec) {
  if (codec.startsWith("avc1")) return "H.264";
  if (codec.startsWith("av01")) return "AV1";
  if (codec.startsWith("vp9") || codec.startsWith("vp09")) return "VP9";
  if (codec.startsWith("mp4a")) return "AAC";
  if (codec.startsWith("opus")) return "Opus";
  return codec;
}
