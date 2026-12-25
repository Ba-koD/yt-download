// 고른 구간만 받아서 재생 가능한 mp4 하나로 만든다.
//
// 브라우저 API(fetch)만 쓴다. 확장의 content script 는 youtube.com 오리진에서 돌기 때문에
// InnerTube 는 동일 출처로, googlevideo 는 Range 를 허용하는 CORS 로 그대로 부를 수 있다.
//
// 받은 조각은 저장소(store.js — 되도록 OPFS 디스크)에 조각 단위로 쌓는다. 그래서
//  - 메모리에는 한 번에 조각 하나 크기만 남고(전에는 완성본까지 통째로 들고 있었다),
//  - 받다 죽어도 조각이 남아, 같은 구간을 다시 받으면 없는 것만 마저 받는다(이어받기).

import { DETOURS, fetchOthers, fetchPlayerResponse, fetchVisitorData, groupBy, readFormats } from "./innertube.js";
import { mergeRanges, readIndex, segmentsForRange } from "./mp4index.js";
import { httpStatusOf, isRefused, request } from "./net.js";
import { openMemory } from "./store.js";
import { decodeBase64Url, openSession } from "./sabr.js";
import { buildHead, editStartOf, fillChunkOffsets, mdatHeader, waveHeader } from "./mp4file.js";
import { decodePcm, planPcm } from "./pcm.js";
import { codecOf, mediaTimescaleOf, readSamples, splitLiveSegment } from "./mp4mux.js";
import { liveWebmToMp4 } from "./webm.js";

/** 한 번에 보내는 요청 수. 너무 늘리면 유튜브가 속도를 깎는다. */
const CONCURRENCY = 6;

/** 웹 계열 클라이언트가 준 주소인가. 이쪽만 PO 토큰이 통한다. */
const isWebUrl = (url) => /[?&]c=(WEB|TVHTML5)/.test(url);

/**
 * 받을 수 있는 포맷을 모두 모은다.
 *
 * @param page 유튜브 페이지에 시키는 일들(page-fetch.js). `session()` 은 `{sts, visitor}` 를, `unlock(주소들)` 은
 *   `n` 을 푼 주소들을, `mint(값)` 은 그 값에 묶은 PO 토큰을 준다.
 * @param client 갈아탈 곳. 주면 그곳의 답만 본다.
 */
export async function getFormats(videoId, page, client) {
  const { sts, visitor = await fetchVisitorData() } = await page.session();
  // PO 토큰은 묶은 값이 맞아야 통한다. 틀리면 없는 것과 같아서 앞 60초쯤까지만 받힌다(게스트로 실측).
  // `TVHTML5_SIMPLY` 는 물을 때 적은 방문자에, `WEB` 계열은 영상 번호에 묶는다.
  const mint = (url) => page.mint(/[?&]c=TVHTML5/.test(url) ? visitor : videoId);
  const player = await fetchPlayerResponse(videoId, visitor, { client, sts });
  // 재생 불가 응답은 여기서 바로 안내한다. 다른 화질을 추가로 묻지 않는다.
  if (player?.playabilityStatus?.status && player.playabilityStatus.status !== "OK") return readFormats(player);
  const [potError, others] = await Promise.all([
    unlockUrls(player, page.unlock, mint),
    client ? [] : fetchOthers(videoId, visitor, player, sts),
  ]);
  const formats = readFormats(player, others, (url, config) => openSabr(url, config, page.unlock, mint));
  return { ...formats, potError };
}

/** 답에 담긴 주소들을 바로 쓸 수 있게 만든다. 토큰을 못 만들었으면 그 이유를 돌려준다. */
async function unlockUrls(player, unlock, mint) {
  // 앱 계열의 주소는 그대로 쓴다. `n` 이 없고, 토큰은 붙여봐야 통하지 않는다.
  const tracks = (player?.streamingData?.adaptiveFormats || []).filter(({ url }) => url && isWebUrl(url));
  if (!tracks.length) return undefined;
  // 웹 계열이 주는 주소에는 `n` 이 붙어 있고, 풀지 않으면 403 이다.
  const solved = await unlock(tracks.map(({ url }) => url));
  let pot = "";
  let potError;
  try {
    pot = `&pot=${encodeURIComponent(await mint(solved[0]))}`;
  } catch (error) {
    // 앞부분이라도 받게 두고 넘어간다. 그 너머에서 거절당하면 새로 물을 때 다시 만들어 본다(`createRenewal`).
    potError = String(error?.message || error);
  }
  tracks.forEach((track, i) => {
    track.url = solved[i] + pot;
  });
  return potError;
}

/** 주소 대신 SABR 로 받을 준비. 조각을 받으려면 주소의 `n` 을 풀고 PO 토큰을 함께 보내야 한다. */
async function openSabr(url, config, unlock, mint) {
  const [solved] = await unlock([url]);
  // 토큰은 없으면 없는 대로 해본다.
  const token = await mint(url).catch(() => null);
  return { url: solved, config: decodeBase64Url(config), poToken: decodeBase64Url(token) };
}

/**
 * 유튜브가 조각을 거절했을 때 포맷들의 주소를 새로 받아 오는 함수를 만든다.
 *
 * 먼저 처음과 똑같이 묻는다. 탭을 오래 열어 둬 주소가 만료됐거나(6시간), 페이지가 덜 뜬 때라 토큰을 못
 * 만들었던 것은 이걸로 풀린다. 그래도 거절하면 다른 곳에 묻는다(`DETOURS`). 크기까지 같은 파일만 바꿔
 * 끼우므로 받던 자리에서 이어진다.
 *
 * @param formats `getFormats` 가 준 것. 담긴 포맷들을 그 자리에서 고친다.
 * @returns `(받을 포맷들) => 고친 것이 있는지`. 부를 때마다 다음 길로 묻는다. 더 물을 곳이 없으면 거짓이다.
 */
export function createRenewal(videoId, formats, page, onStep) {
  const routes = [undefined, ...DETOURS];
  const rejectedLive = new Set();
  formats.playbackNotice = "";
  return async (wanted) => {
    for (const format of wanted) {
      if (!format.indexRange && format.segmentSeconds) rejectedLive.add(format.url);
    }
    while (routes.length) {
      const client = routes.shift();
      onStep?.(client ? `${client.clientName} 로 갈아타 이어받습니다` : "주소를 새로 받아 이어받습니다");
      let fresh;
      try {
        fresh = await getFormats(videoId, page, client);
      } catch (error) {
        // 주소를 갱신하는 동안 영상 상태가 바뀌면 현재 요청에 한해 그 사유를 알린다.
        if (!client && error?.playbackNotice) {
          formats.playbackNotice = error.playbackNotice;
          return false;
        }
        continue; // 이 길로는 답을 못 얻었다.
      }
      if (!client) {
        formats.potError = fresh.potError;
        formats.postLive = fresh.postLive;
      }
      const table = new Map([...fresh.video, ...fresh.audio].map((format) => [format.id, format]));
      const renewed = new Set();
      for (const format of [...formats.video, ...formats.audio]) {
        const same = table.get(format.id);
        if (!same || same.contentLength !== format.contentLength || !!same.indexRange !== !!format.indexRange) continue;
        // 라이브에서 같은 주소가 여러 응답에 들어 있어도 갱신으로 세지 않는다.
        if (!format.indexRange && same.url && rejectedLive.has(same.url)) continue;
        Object.assign(format, { url: same.url, sabr: same.sabr, lastModified: same.lastModified });
        renewed.add(format);
      }
      if (wanted.some((format) => renewed.has(format)) && !wanted.some((format) => rejectedLive.has(format.url))) return true;
    }
    return false;
  };
}

function fetchRange(url, start, end) {
  return request.bytes(url, { Range: `bytes=${start}-${end}` });
}

// 라이브 조각 파일의 이름. 이 이름이 곧 이어받기의 근거다(일반 영상은 `readIndex` 가 붙인다).
const liveName = (sq) => `q${sq}`;

// offset 과 WebM 시각이 ms 단위로 반올림될 때도 경계의 첫 장을 찾는다(`slackOf` 와 같은 허용치).
const LIVE_SLACK = 0.001;

/**
 * 오래 켜 둔 방송은 시각을 목표 길이로 나눈 번호가 아직 나오지 않은 조각일 수 있다.
 * 최신 조각에서 거꾸로 세면 방송 초반부터 쌓인 오차를 피한다. 머리글은 첫 추정에만 쓰고
 * 시작점은 반드시 실제 조각에서 확인한다.
 */
function liveProbes(from, step, edge) {
  const nominal = Math.floor(from / step);
  const candidates = new Set();
  if (edge) {
    const back = Math.max(0, Math.ceil((edge.time - from) / step));
    candidates.add(Math.max(0, edge.sq - back));
  }
  candidates.add(nominal);
  // 머리글을 못 읽고 첫 추정이 되감기 범위를 벗어난 경우에만 양쪽에서 표본을 찾는다.
  if (!edge) {
    for (const seconds of [300, 3600]) {
      const distance = Math.ceil(seconds / step);
      if (nominal < distance) continue;
      candidates.add(nominal - distance);
      candidates.add(nominal + distance);
    }
  }
  return candidates;
}

async function findLiveStart(from, step, edge, get) {
  const candidates = liveProbes(from, step, edge).values();
  let lower = 0;
  let upper = Infinity;
  let sq = candidates.next().value;
  let lastRead;
  for (let attempt = 0; attempt < 32; attempt += 1) {
    let part;
    try {
      part = await get(sq);
    } catch (error) {
      if (httpStatusOf(error) !== 404) throw error;
      if (lastRead === undefined) {
        sq = candidates.next().value;
        if (sq === undefined) throw error;
        continue;
      }
      // 보정하다 범위를 넘어갔으면 마지막으로 읽힌 조각 쪽으로 좁힌다.
      if (sq > lastRead) upper = sq - 1;
      else lower = sq + 1;
      if (lower > upper) throw error;
      sq = Math.floor((lower + upper) / 2);
      continue;
    }
    lastRead = sq;
    if (part.time <= from + LIVE_SLACK && from < part.time + part.duration) return { first: sq, head: part };
    if (part.time > from) upper = sq - 1;
    else lower = sq + 1;
    if (lower > upper) throw new Error("선택한 시작 시각에 라이브 영상이 없습니다");
    // 오디오는 한 조각의 길이가 번갈아 달라진다. 멀리 뛸 때는 목표 길이로 센다.
    const estimated = sq + Math.floor((from - part.time) / step);
    sq = Math.max(lower, Math.min(estimated, upper));
  }
  throw new Error("선택한 라이브 구간의 시작을 찾지 못했습니다");
}

/**
 * 라이브 조각을 번호로 받아 저장소에 쌓는다.
 *
 * targetDurationSec는 번호를 어림하는 데만 쓴다. 첫 조각이 짧거나 실제 길이가
 * 다를 수 있어 번호 × 길이는 재생 시각이 아니다. tfdt와 샘플 표로 실제 구간을
 * 읽고, 고른 시작과 끝을 모두 덮을 때까지 필요한 조각을 찾는다.
 */
export async function fetchLiveSegments(format, start, end, onProgress, control, track) {
  const step = format.segmentSeconds;
  if (!Number.isFinite(step) || !(step > 0)) throw new Error("조각 길이를 알 수 없습니다");

  const from = Math.min(start, end);
  const to = Math.max(start, end);
  if (!Number.isFinite(from) || !Number.isFinite(to) || from < 0 || to <= from) {
    throw new Error("받을 시간 구간이 올바르지 않습니다");
  }
  const measured = new Map();
  const get = async (sq) => {
    if (measured.has(sq)) return measured.get(sq);
    await control?.gate();
    const name = liveName(sq);
    let bytes;
    if (track.has(name)) bytes = await track.read(name);
    else {
      try {
        bytes = await request.bytes(`${format.url}&sq=${sq}`, {});
      } catch (error) {
        if (isRefused(error)) control?.rejected?.add(format);
        throw error;
      }
      if (format.webm) bytes = liveWebmToMp4(bytes);
      await track.write(name, bytes);
    }
    const { init, media } = splitLiveSegment(bytes);
    const scale = init && mediaTimescaleOf(init);
    const read = scale && readSamples(media);
    if (!read?.hasDecodeTime) throw new Error("라이브 조각의 실제 시각을 읽지 못했습니다");
    let first = Infinity;
    let last = -Infinity;
    for (const sample of read.samples) {
      first = Math.min(first, sample.dts + sample.cto);
      last = Math.max(last, sample.dts + sample.cto + sample.duration);
    }
    const time = (first - editStartOf(init)) / scale;
    const duration = (last - first) / scale;
    if (!Number.isFinite(time) || !(duration > 0)) {
      throw new Error("라이브 조각의 시간 정보가 올바르지 않습니다");
    }
    const part = { init, time, duration, name, live: true, bytes: bytes.length };
    measured.set(sq, part);
    return part;
  };

  await control?.gate();
  const nominal = Math.floor(from / step);
  const edge = nominal && !track.has(liveName(nominal)) ? await request.liveHead(format.url) : null;
  const { first, head } = await findLiveStart(from, step, edge, get);

  // 방송 첫 조각만 짧을 수 있다. 그 길이를 모든 조각에 곱해 과도하게 받지 않는다.
  let last = first + Math.max(0, Math.ceil((to - head.time) / Math.max(step, head.duration)) - 1);
  if (edge && edge.sq >= first) last = Math.min(last, edge.sq);
  const numbers = [];
  for (let sq = first; sq <= last; sq += 1) numbers.push(sq);

  // 이미 받아둔 조각은 건너뛴다. 진행률에는 처음부터 받은 것으로 잡힌다.
  const have = numbers.filter((sq) => track.has(liveName(sq)));
  let done = have.length;

  // 전체 용량 어림. 크기를 아는 조각은 실제 값을 그대로 쓰고, 아직 모르는 조각만
  // 지금까지의 평균으로 메운다. 그래서 받을수록 어림이 실제 크기로 수렴하고,
  // 다 받으면 어림이 아니라 실측이 된다.
  //
  // 앞머리 몇 개만 보고 평균을 고정하면 안 된다. 영상 조각은 화면이 얼마나 움직이느냐에
  // 따라 크기가 배로 오르내리고(균일한 것은 소리뿐이다), 동시에 여러 개를 받으므로
  // 먼저 끝나는 작은 것부터 표본에 들어와 어림이 낮은 쪽으로 치우친다.
  let gotBytes = 0;
  let known = 0;
  // 이어받은 조각도 디스크에서 크기를 읽어 표본에 넣는다. 이러지 않으면 받은 양이
  // 이번에 새로 받은 것만 세어, 진행률은 100%인데 용량은 절반으로 보인다.
  const cached = await Promise.all(have.map((sq) => track.size?.(liveName(sq))));
  for (const size of cached) {
    if (size > 0) {
      gotBytes += size;
      known += 1;
    }
  }
  const sizeReport = () => ({
    bytes: gotBytes,
    estimated: known > 0 ? gotBytes + (gotBytes / known) * (numbers.length - known) : 0,
  });
  onProgress?.(done, numbers.length, sizeReport());

  let tailError;
  await mapWithLimit(numbers, CONCURRENCY, async (sq) => {
    let part;
    try {
      part = await get(sq);
    } catch (error) {
      if (sq !== last || httpStatusOf(error) !== 404) throw error;
      tailError = error;
      return;
    }
    if (!have.includes(sq)) {
      done += 1;
      gotBytes += part.bytes;
      known += 1;
      onProgress?.(done, numbers.length, sizeReport());
    }
  }, control);

  // 마지막 조각 수를 하나 많게 어림했을 때만 404 를 무시한다. 실제로 필요한 조각은 빼지 않는다.
  if (tailError) {
    const prev = measured.get(last - 1);
    if (!prev || prev.time + prev.duration < to - 1e-7) throw tailError;
    numbers.pop();
    last -= 1;
    onProgress?.(done, numbers.length, sizeReport());
  }

  // 오디오 조각은 샘플 수 때문에 길이가 번갈아 달라진다. 예상 개수로 끝내지 않는다.
  let tail = measured.get(last);
  while (tail.time + tail.duration < to - 1e-7) {
    numbers.push(++last);
    onProgress?.(done, numbers.length, sizeReport());
    const next = await get(last);
    if (next.time + next.duration <= tail.time + tail.duration) {
      throw new Error("라이브 조각의 시각이 이어지지 않습니다");
    }
    tail = next;
    done += 1;
    gotBytes += tail.bytes;
    known += 1;
    onProgress?.(done, numbers.length, sizeReport());
  }

  const segments = numbers.map((sq) => {
    const { time, duration, name, live } = measured.get(sq);
    return { time, duration, name, live };
  });
  return { init: head.init, segments, firstTime: head.time };
}

/** 앞머리(init)와 조각 색인을 한 번에 받아 온다. 둘이 파일 맨 앞에 붙어 있다. */
async function fetchIndex(format) {
  return readIndex(format, await fetchRange(format.url, 0, format.indexRange.end));
}

/**
 * 한 요청이 실패하면 새 작업을 막고, 이미 시작한 요청과 저장은 끝까지 기다린다.
 * Promise.all 만 쓰면 다른 쪽이 조각을 쓰는 동안 같은 조각을 다시 요청하기도 한다.
 * 트랙끼리뿐 아니라 트랙 안에서 동시에 받는 조각에도 같은 규칙을 적용한다.
 */
async function together(tasks, control) {
  try {
    return await Promise.all(tasks);
  } catch (error) {
    control?.fail?.(error);
    await Promise.allSettled(tasks);
    throw error;
  }
}

/** 여러 요청을 동시에 보내되, 결과 순서는 그대로 지킨다. */
async function mapWithLimit(items, limit, worker, control) {
  const results = new Array(items.length);
  let next = 0;
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      // 차례는 기다리기 전에 집는다. gate() 를 먼저 기다리면 그 사이에 다른 일꾼이
      // 마지막 것을 가져가, 목록에 없는 자리(undefined)까지 집어 오게 된다.
      const index = next;
      next += 1;
      // 조각을 새로 받기 직전에만 멈춘다. 이미 나간 요청은 그대로 끝나게 둔다.
      await control?.gate();
      results[index] = await worker(items[index], index);
    }
  });
  await together(runners, control);
  return results;
}

/** 받기를 그만뒀을 때 던진다. 실패와 구분해서 조용히 끝내려는 것이다. */
export class Stopped extends Error {
  constructor() {
    super("받기를 멈췄습니다");
    this.name = "Stopped";
  }
}

/**
 * 받는 도중 잠깐 멈추거나 아예 그만두게 해준다.
 *
 * 이미 나간 요청을 중간에 끊지는 않는다. 조각 하나는 길어야 몇 초라,
 * 다음 조각을 집지 않는 것만으로 충분히 빨리 멈춘다.
 */
export function createControl() {
  let waiting = null;
  let stopped = false;
  let wake = null;

  const release = () => {
    waiting = null;
    wake?.();
    wake = null;
  };

  return {
    get paused() {
      return waiting !== null;
    },
    get stopped() {
      return stopped;
    },
    pause() {
      // 영상·소리의 여러 요청이 함께 기다리므로 전부 같은 약속으로 깨운다.
      if (!stopped) waiting ??= new Promise((resolve) => { wake = resolve; });
    },
    resume() {
      release();
    },
    stop() {
      stopped = true;
      release();
    },
    async gate() {
      while (waiting) await waiting;
      if (stopped) throw new Stopped();
    },
  };
}

const bytesOf = (segments) => segments.reduce((sum, segment) => sum + segment.bytes, 0);

/**
 * 색인에서 고른 조각들을 받아 저장소에 쌓는다. 이미 있는 것은 건너뛰되 진행률에는 처음부터 넣는다.
 *
 * 이어진 조각은 한 요청으로 묶어 받고(8MB 상한 — mergeRanges), 받은 뒤 조각별로
 * 쪼개 저장한다. 조각 단위로 저장해야 다음에 다른 구간을 받아도 겹치는 만큼 다시 쓴다.
 *
 * @param track {format, index, wanted, cache}
 */
export async function fetchSegments({ format, index, wanted, cache }, onProgress, control) {
  const missing = wanted.filter((segment) => !cache.has(segment.name));
  const total = bytesOf(wanted);
  let done = total - bytesOf(missing);
  onProgress?.(done, total);

  await mapWithLimit(mergeRanges(missing), CONCURRENCY, async (range) => {
    const bytes = await fetchRange(format.url, range.start, range.end);
    if (bytes.length !== range.end - range.start + 1) throw new Error("조각이 잘려서 왔습니다");
    for (const segment of missing) {
      if (segment.start < range.start || segment.end > range.end) continue;
      const from = segment.start - range.start;
      await cache.write(segment.name, index.toMp4(bytes.subarray(from, from + segment.bytes), segment));
    }
    done += bytes.length;
    onProgress?.(done, total);
  }, control);
}

/** 저장해 둔 조각에서 본체(moof+mdat)만 꺼낸다. 라이브 조각에는 앞머리가 붙어 있다. */
async function readMedia(cache, segment) {
  const bytes = await cache.read(segment.name);
  return segment.live ? splitLiveSegment(bytes).media : bytes;
}

/**
 * 트랙의 조각들을 훑어 샘플 표를 만든다. 바이트는 아직 옮기지 않는다.
 *
 * 여기서 나오는 `c0` 이 편집 목록의 기준점이다. 화면에 처음 나오는 시각(= 조각의 시작
 * 시각)이 미디어 시간축에서 어디인지를 뜻한다. B프레임이 있으면 0이 아니다 — 디코딩
 * 순서의 첫 샘플이 화면에서는 첫 장이 아니기 때문이다(유튜브 H.264 는 256, AV1 은 0).
 *
 * `runs` 는 "이어 붙은 샘플 묶음"이다. 대개 조각 하나가 묶음 하나지만, 라이브 조각은
 * moof+mdat 짝이 여럿이라 여러 묶음으로 갈린다. 이 묶음이 곧 mp4 의 덩어리(chunk)다.
 */
async function indexTrack(track, control) {
  const timescale = mediaTimescaleOf(track.init);
  if (!timescale) throw new Error("트랙의 시간 단위를 읽지 못했습니다");

  const samples = [];
  const runs = [];
  const slack = slackOf({ timescale });
  let decodeTime = 0;
  let c0 = Infinity;
  let liveOrigin = null;

  for (const segment of track.segments) {
    await control?.gate();
    const read = readSamples(await readMedia(track.cache, segment));
    if (!read) throw new Error("조각의 샘플 표를 읽지 못했습니다");
    let run = null;
    for (const sample of read.samples) {
      if (segment.live) {
        liveOrigin ??= sample.dts;
        // stts로 이어 담을 수 없는 누락 구간을 조용히 당겨 붙이지 않는다.
        const gap = sample.dts - liveOrigin - decodeTime;
        if (!read.hasDecodeTime || Math.abs(gap) > slack) {
          throw new Error("라이브 조각 사이에 누락된 구간이 있어 정확하게 저장할 수 없습니다");
        }
        // WebM 에서 옮긴 조각은 시각이 ms 로 반올림돼 와서 이음매가 1ms 안에서 어긋날 수 있다.
        // 그대로 이으면 조각마다 쌓이므로, 앞 장의 길이로 메워 실제 시각을 지킨다.
        if (gap && samples.length) {
          samples[samples.length - 1].duration += gap;
          decodeTime += gap;
        }
      }
      const cts = decodeTime + sample.cto;
      if (cts < c0) c0 = cts;
      decodeTime += sample.duration;
      if (run && sample.at === run.at + run.bytes) {
        run.bytes += sample.size;
        run.count += 1;
      } else {
        if (run) runs.push(run);
        run = { segment, at: sample.at, bytes: sample.size, count: 1, time: segment.time };
      }
      samples.push({
        size: sample.size,
        duration: sample.duration,
        cto: sample.cto,
        sync: sample.sync,
        cts,
      });
    }
    if (run) runs.push(run);
  }
  if (!samples.length) throw new Error("해당 구간에 담을 샘플이 없습니다");
  // 조각의 시작 시각이 미디어 시간축에서 어디인가. 우리가 잰 값(c0)과 앞머리가 적어둔
  // 값 중 큰 쪽을 쓴다. 둘은 같은 뜻이지만 한쪽만 있을 때가 있다 — 유튜브 H.264 는
  // 둘 다 256, AV1 은 앞머리에 없어서 c0(0)만, AAC 는 c0 가 0이라 앞머리 값이 있어야 한다.
  // 라이브는 firstTime에 원본 편집 목록까지 이미 반영했다. 중간 조각에 다시 빼지 않는다.
  return {
    ...track, timescale, samples, runs,
    c0: liveOrigin === null ? Math.max(c0, editStartOf(track.init)) : c0,
  };
}

/**
 * 초를 트랙의 눈금(미디어 시간 단위)으로 바꾼다.
 *
 * 반올림해서 센다. 초를 곱해 얻은 값은 아주 조금씩 어긋나서 (13초가 36095.9995 처럼 나온다),
 * 그대로 비교하면 경계에 딱 맞춘 요청이 프레임 하나만큼 밀린다. 눈금 하나는 0.065ms 라
 * 반올림해도 잃을 것이 없다.
 */
const tickOf = (track, time) => Math.round(track.c0 + (time - track.firstTime) * track.timescale);
const timeOf = (track, tick) => track.firstTime + (tick - track.c0) / track.timescale;

/**
 * 프레임 경계를 견줄 때 같은 자리로 볼 너비(눈금). 1ms 다.
 *
 * 라이브는 패널 시각에 플레이어 offset 을 더해 조각 시각을 얻는데, 그 offset 이 ms 로
 * 반올림돼 온다(2499833.533 인데 실제로는 …5333). 그대로 견주면 프레임 시작에 딱 맞춰
 * 고른 지점이 0.33ms 모자라 **한 장 앞 프레임**에서 시작했다(실측). 프레임 간격은
 * 가장 짧아도 수 ms 라 1ms 안쪽을 같은 자리로 봐도 다른 장과 헷갈릴 일이 없다.
 */
const slackOf = (track) => Math.ceil(track.timescale / 1000);

/** 트랙에 담긴 것이 끝나는 자리(눈금). */
const lastTickOf = (track) => track.samples.reduce((last, { cts, duration }) => Math.max(last, cts + duration), 0);

/** 그 순간 화면에 떠 있는 프레임이 시작하는 자리. 없으면 첫 프레임이다. */
function frameAt(track, tick) {
  let best = track.c0;
  for (const { cts } of track.samples) if (cts <= tick + slackOf(track) && cts > best) best = cts;
  return best;
}

/** 가장 가까운 샘플 경계. 소리는 샘플(1024개 묶음 따위) 단위로만 깔끔하게 끊긴다. */
function nearestEdge(track, tick) {
  let best = lastTickOf(track);
  for (const { cts } of track.samples) if (Math.abs(cts - tick) < Math.abs(best - tick)) best = cts;
  return best;
}

/** AAC-LC는 다음 패킷을 풀 때 앞 패킷의 소리가 겹친다. 경계가 패킷 안에 있으면
 * 그 패킷부터 다음 구간을 넣어 소리의 전환이 한 패킷 가까이 늦어지지 않게 한다.
 * 첫 구간이 한 패킷의 일부라면 그 패킷은 남긴다. 파일 끝에서는 보정하지 않는다. */
function audioEnd(track, begin, stop, last) {
  const end = lastTickOf(track);
  if (last || stop >= end) return Math.min(stop, end);
  if (!track.aacLc) return nearestEdge(track, stop);
  const edge = track.samples.findLast(({ cts }) => cts <= stop);
  if (edge && edge.cts >= begin) return edge.cts;
  return track.samples.find(({ cts }) => cts >= begin)?.cts ?? end;
}

/**
 * 트랙에서 `from`~`to`(눈금)를 보여주는 데 필요한 샘플만 남긴다.
 *
 * 뒤는 실제로 버린다. 화면 순서(CTS)로 골라야 B프레임을 빠뜨리지 않는다. 손실은 없다 —
 * 프레임은 디코딩 순서상 자기보다 **앞**의 것만 참조하므로, 뒤를 버려도 남은 것들은 참조할
 * 것을 모두 갖고 있다. 앞은 그럴 수 없어서 담되 보이지 않게 한다(`settle`).
 *
 * @param head 이보다 앞은 버린다(눈금). 어디서든 끊을 수 있는 소리에만 준다.
 */
function cutTrack(track, from, to, head = -Infinity, preroll = 0) {
  const { samples, runs } = track;
  const limit = to - slackOf(track);
  let keep = 0;
  let skip = 0;
  samples.forEach((sample, i) => {
    if (sample.cts < limit) keep = i + 1;
    if (skip === i && sample.cts + sample.duration <= head) skip += 1;
  });
  if (skip < keep) skip = Math.max(0, skip - preroll);

  const sizeOf = (first, last) => {
    let bytes = 0;
    for (let i = first; i < last; i += 1) bytes += samples[i].size;
    return bytes;
  };
  const kept = [];
  let at = 0;
  for (const run of runs) {
    const first = Math.max(at, skip);
    const last = Math.min(at + run.count, keep);
    if (first < last) {
      kept.push({ ...run, at: run.at + sizeOf(at, first), bytes: sizeOf(first, last), count: last - first });
    }
    at += run.count;
  }
  return { from, to, samples: samples.slice(skip, keep), runs: kept };
}

/**
 * 소리를 고른 지점보다 이만큼(초) 앞에서부터 담는다. 소리 코덱은 앞 꾸러미의 끝을 물고 소리를 만들어서
 * 고른 지점부터 담으면 첫머리가 뭉개진다. 편집 목록이 가리므로 들리지는 않는다.
 */
const AUDIO_LEAD = 0.2;
// AAC-LC 이음매를 조각 경계에 걸쳐 옮길 때 쓸 앞 패킷 한두 개(초).
const AAC_LEAD = 0.05;
// 소리가 안정된 뒤부터 자르도록 구간 앞쪽도 디코딩한다.
const PCM_LEAD = 0.5;

// HE-AAC의 고주파 복원에는 바로 앞의 원본 소리가 필요하다.
// 다른 구간의 마지막 패킷에서 곧장 시작하면 이음매의 두 패킷까지 달라질 수 있다.
const HE_AAC_PREROLL = 4;
export function canSmoothHeAac(audio, clips) {
  return /^mp4a\.40\.(5|29)$/.test(audio?.codec) && clips.length > 1 && tidyClips(clips).length > 1;
}

/** 겹친 구간은 합쳐서 세며 실제 이음매와 소리가 있을 때만 선택할 수 있다. */
export function canPreciseJoin(audio, clips) {
  return /^(mp4a(?:\.40\.(2|5|29))?|opus)$/i.test(audio?.codec) &&
    (!audio.channels || [1, 2, 6].includes(audio.channels)) && clips.length > 1 && tidyClips(clips).length > 1;
}

/**
 * 구간 하나를 샘플 단위로 잘라낸다. 실제로 담기는 시각(초)도 함께 준다.
 *
 * 영상은 장 단위로, 소리는 꾸러미(AAC 21ms, Opus 20ms) 단위로만 끊긴다. 화면은 고른 장들이 고른 간격 그대로
 * 나온다. 소리는 첫 구간만 앞을 가려서 정확히 맞추고, 이어지는 구간은 여태 담은 소리에 바로 붙여야 하므로 가장
 * 가까운 꾸러미에서 시작한다. 어긋남은 반 꾸러미 안쪽이고, 여태 담은 길이(`end`)로 자리를 셈하므로 쌓이지 않는다.
 *
 * Opus 는 첫 구간도 가리지 않는다. 가려진 Opus 를 영상과 함께 담으면 크롬이 소리를 몇 초씩 늦춘다(실측).
 * 소리는 가장 가까운 꾸러미부터 담되 그 경계에 맞추려고 고른 영상 시각을 바꾸지 않는다.
 *
 * @param lanes 트랙마다, 여태 담은 것
 * @param done 앞 구간들의 길이(초)
 * @param last 마지막 구간인지
 */
async function cutPiece({ start, end, tracks }, lanes, done, last, control) {
  const indexed = [];
  for (const track of tracks) indexed.push(await indexTrack(track, control));
  const first = done === 0;

  // 두 트랙이 같은 지점에서 끝나야 한다. 소리 쪽이 더 길면 화면이 멈춘 채 소리만 남는다.
  const earliest = Math.max(0, ...indexed.map((track) => track.firstTime));
  const from = Math.max(start, earliest);
  const to = Math.min(end, ...indexed.map((track) => timeOf(track, lastTickOf(track))));
  if (to <= from) throw new Error("영상과 소리에 공통으로 담을 구간이 없습니다");
  const bare = first && indexed.find((_, i) => lanes[i].opus);
  // Opus 첫 꾸러미는 앞에서 버릴 길이만큼 조각보다 일찍 시작할 수 있다.
  // 꾸러미는 통째로 두되 영상의 편집 시작과 파일 이름은 조각의 시작보다 앞당기지 않는다.
  const firstPacket = bare ? nearestEdge(bare, tickOf(bare, from)) : null;
  // 영상은 프레임 단위로만 존재한다(60fps 면 16.67ms 마다 한 장). 고른 지점이 프레임
  // 한가운데면, 그 순간 화면에 떠 있던 프레임부터 시작해야 한다. 그러지 않으면 재생기가
  // "지정 시각 이상인 첫 프레임"을 골라 그 장을 통째로 건너뛴다(실측으로 확인했다).
  const anchor = indexed.find((track) => track.snap);
  // 소리도 영상 조각이 시작하는 자리부터 담는다. 편집 목록을 모르는 재생기에서도 둘이 맞는다.
  const head = Math.min(anchor?.firstTime ?? Infinity, from - AUDIO_LEAD);

  const cuts = indexed.map((track, i) => {
    if (track.precise) return planPcm(track, from, to, done);
    const { end: at } = lanes[i];
    const ticks = (seconds) => Math.round(seconds * track.timescale);
    if (track.snap) {
      const requested = track.c0 + (from - track.firstTime) * track.timescale;
      const frame = frameAt(track, Math.round(requested));
      // 첫 장은 선택 시점에 남은 시간만, 마지막 장은 끝점까지만 보여준다.
      // 구간마다 프레임 길이를 더하거나 눈금을 반올림하면 짧은 구간을 많이 이을수록 길어진다.
      return {
        ...cutTrack(track, frame, tickOf(track, to)),
        at: done * track.timescale + Math.min(0, frame - requested),
        until: (done + (to - from)) * track.timescale,
      };
    }
    // 여태 담은 소리 바로 뒤에서 들려야 할 원본의 자리
    const wish = tickOf(track, from) + at - ticks(done);
    const begin = first ? (firstPacket ?? wish) : nearestEdge(track, wish);
    const stop = begin + ticks(done + to - from) - at;
    return {
      ...cutTrack(track, begin, audioEnd(track, begin, stop, last),
        first && !bare ? tickOf(track, head) : begin, !first && lanes[i].edits ? HE_AAC_PREROLL : 0),
      at,
    };
  });
  return { start: from, end: to, cuts };
}

/**
 * 잘라낸 구간을 트랙 뒤에 붙인다. `cts` 는 이때부터 완성본의 시각(눈금)이다.
 *
 * @param at 구간의 첫 샘플이 놓일 자리
 * @param press 보이면 안 되는 장을 이음매에 눌러 담을지(`settle`). 아니면 원래 간격대로 앞에 두고 가린다
 */
function append(lane, { from, to, at, until, samples, runs, pcm }, place, press) {
  if (pcm) {
    const { sampleRate, numberOfChannels } = pcm.config;
    if (lane.pcm && (lane.rate !== sampleRate || lane.channels !== numberOfChannels)) {
      throw new Error("구간마다 소리 형식이 달라 정밀하게 이어붙일 수 없습니다");
    }
    lane.pcm = true;
    lane.rate = sampleRate;
    lane.channels = numberOfChannels;
    lane.end += pcm.count;
    for (const run of runs) lane.runs.push({ ...run, ...place });
    return;
  }
  // HE-AAC만 구간마다 디코딩에 필요한 앞 패킷을 보존한다. 패킷 길이는 그대로 두고
  // 편집 목록에서 들리는 부분만 고른다. 한 눈금으로 줄이면 소리가 실제로 밀린다.
  if (lane.edits) {
    if (to <= from || !samples.length) return;
    lane.end = at + to - from;
    lane.edits.push({ mediaTime: lane.written + from - samples[0].cts, end: lane.end });
    for (const run of runs) lane.runs.push({ ...run, ...place });
    for (const sample of samples) {
      lane.samples.push(sample);
      lane.written += sample.duration;
    }
    return;
  }
  const inOrder = (keep) => samples.filter(keep).sort((a, b) => a.cts - b.cts);
  const early = inOrder(({ cts }) => cts < from);
  if (press) lane.pressed.push({ at: Math.max(at, lane.end), frames: [...lane.late, ...early] });
  lane.late = inOrder(({ cts }) => cts >= to);

  for (const run of runs) lane.runs.push({ ...run, ...place });
  // 샘플은 수십만 개일 수 있어 한꺼번에 펼치지(push(...)) 않는다.
  for (const sample of samples) {
    // 첫 프레임 한가운데서 자른 경우에도 해당 장면이 구간의 첫 순간부터 보인다.
    sample.cts = sample.cts === from ? Math.max(at, lane.end) : at + sample.cts - from;
    lane.samples.push(sample);
  }
  lane.end = until ?? (at + to - from);
}

/** 100ns 단위까지 세분해 이음매의 디코딩용 장이 화면 갱신 시점에 걸리는 구간을 줄인다. */
const FINE_SCALE = 10_000_000;

/**
 * 다 이어 붙인 트랙의 시각을 매듭짓는다.
 *
 * 구간마다 보이면 안 되는 장이 딸려 온다(키프레임부터 고른 장까지, 그리고 끝 장이 참조하는 뒤의 장).
 * 그림을 풀려면 있어야 하는데, 편집 목록을 구간마다 두어 가리면 재생기마다 다르게 어긋난다 — 윈도우는 가린
 * 장을 풀지도 않아 다음 키프레임까지 화면이 깨지고, 크롬은 파일 끝에서 몇 초 멈춘다(실측). 그래서 편집
 * 목록은 파일 맨 앞에만 쓰고, 이음매의 것은 바로 앞 장의 끝자락에 한 눈금씩 눌러 담는다. 풀리기는 하지만
 * 화면에 나올 틈이 없다.
 *
 * 디코딩 시각은 늘 커져야 하므로 뒤에서부터 매기고, 자리가 모자라면 앞당긴다.
 */
function settle({ init, timescale, samples, pressed, runs, end, edits, pcm, rate, channels }) {
  if (pcm) return {
    init, pcm, timescale: rate, channels, chunks: runs.map((run) => run.count), mediaTime: 0, length: end,
  };
  if (!samples.length) throw new Error("해당 구간에 담을 샘플이 없습니다");
  if (edits) return { init, samples, timescale, chunks: runs.map((run) => run.count), edits, length: end };
  const last = samples.at(-1);
  // 길이는 32비트에 담겨야 한다. 여러 시간짜리면 그만큼만 쪼갠다.
  const room = 0xffffffff / (last.cts + last.duration - Math.min(0, samples[0].cts - samples[0].cto));
  const fine = pressed.some(({ frames }) => frames.length)
    ? Math.max(1, Math.floor(Math.min(FINE_SCALE / timescale, room))) : 1;
  // 원본 눈금에서 먼저 반올림하면 2.56초가 2.560026초가 되어 그 사이에 참조 장이 보인다.
  // 최종 눈금에서 한 번만 내린다. 정확한 경계가 부동소수점 오차로 앞당겨지는 것만 막는다.
  const floorTick = (value) => Math.floor(value * fine + 1e-6);
  for (const sample of samples) {
    sample.cts = floorTick(sample.cts);
    sample.cto *= fine;
    sample.duration *= fine;
  }
  for (const { at, frames } of pressed) {
    frames.forEach((frame, i) => Object.assign(frame, { cts: floorTick(at) - frames.length + i, cto: 0 }));
  }
  let next = null;
  for (let i = samples.length - 1; i >= 0; i -= 1) {
    const sample = samples[i];
    const natural = sample.cts - sample.cto;
    const dts = next === null ? natural : Math.min(natural, next - 1);
    if (next !== null) sample.duration = next - dts;
    sample.cto = sample.cts - dts;
    next = dts;
  }
  return {
    init, samples, timescale: timescale * fine, chunks: runs.map((run) => run.count),
    mediaTime: -next, length: Math.round(end * fine),
  };
}

/**
 * 받아 둔 조각들을 일반 mp4 하나로 엮어 출력에 흘려 쓴다. 구간이 여럿이면 차례로 이어 붙인다.
 *
 * 앞은 편집 목록으로 가리고(바이트를 지키면서 정확해지는 길은 이것뿐이다),
 * 뒤는 실제로 잘라낸다(무손실이고, 편집 목록을 무시하는 재생기에서도 정확해진다).
 *
 * 덩어리는 두 트랙을 시간 순서로 번갈아 놓는다. 한쪽을 몰아 놓으면 재생기가 소리를
 * 찾으러 파일 저편까지 건너뛰어야 한다.
 *
 * @param pieces 구간마다 `{start, end, tracks: [{cache, init, segments, firstTime, snap}]}`. 트랙 순서는 모두 같다.
 * @returns {Array<{start: number, end: number}>} 구간마다 실제로 담긴 시각(초)
 */
export async function writeProgressive(output, pieces, control, onStep) {
  const lanes = pieces[0].tracks.map(({ init, heAac, precise }) => ({
    init, timescale: mediaTimescaleOf(init), opus: !precise && codecOf(init) === "Opus",
    samples: [], runs: [], pressed: [], late: [], end: 0,
    edits: heAac && pieces.length > 1 ? [] : null, written: 0,
  }));
  // Opus 는 앞을 가리지 않으므로 영상의 앞머리도 눌러 담는다. 편집 목록을 모르는 재생기에서도 둘이 맞는다.
  const bare = lanes.some(({ opus }) => opus);
  const spans = [];
  let total = 0;
  for (const [number, piece] of pieces.entries()) {
    if (piece.tracks.some(({ init }, i) => mediaTimescaleOf(init) !== lanes[i].timescale)) {
      throw new Error("구간마다 영상 형식이 달라 이어붙일 수 없습니다");
    }
    const { start, end, cuts } = await cutPiece(piece, lanes, total, number === pieces.length - 1, control);
    cuts.forEach((cut, i) => append(lanes[i], cut, { number, cache: piece.tracks[i].cache }, number > 0 || bare));
    spans.push({ start, end });
    total += end - start;
  }
  const tracks = lanes.map(settle);

  // 4GB 를 넘으면 덩어리 위치를 32비트에 못 담는다. 넘칠 것 같으면 64비트 표를 쓴다.
  const totalBytes = lanes.reduce((sum, { runs }) => sum + bytesOf(runs), 0);
  const wave = tracks.length === 1 && tracks[0].pcm;
  const head = wave
    ? waveHeader(tracks[0].timescale, tracks[0].channels, tracks[0].length)
    : buildHead(tracks, totalBytes > 0xf0000000);
  const mdat = wave ? null : mdatHeader(totalBytes);

  // 덩어리를 시간 순서로 늘어놓고 자리를 매긴다. 같은 시각이면 영상을 먼저 둔다.
  const order = lanes.flatMap(({ runs }, track) => runs.map((run, at) => ({ track, at, run })));
  order.sort((a, b) => a.run.number - b.run.number || a.run.time - b.run.time || a.track - b.track);
  const offsets = lanes.map(({ runs }) => new Array(runs.length));
  let cursor = head.length + (mdat?.length ?? 0);
  for (const item of order) {
    offsets[item.track][item.at] = cursor;
    cursor += item.run.bytes;
  }
  if (!wave) fillChunkOffsets(head, offsets);

  await output.write(head);
  if (mdat) await output.write(mdat);
  // 바이트는 여기서 처음이자 마지막으로 옮겨진다. 조각 하나씩 읽어 쓰므로
  // 메모리에는 한 번에 조각 하나만 올라온다.
  let written = 0;
  let open = null;
  let decoder;
  let current;
  try {
    for (const { run } of order) {
      await control?.gate();
      if (run.pcm) {
        if (current !== run.pcm) {
          await decoder?.return();
          current = run.pcm;
          decoder = decodePcm(current, readMedia, control);
        }
        const { value } = await decoder.next();
        await control?.gate();
        if (value?.length !== run.bytes) throw new Error("정밀 이어붙이기 중 소리 샘플 수가 맞지 않습니다");
        await output.write(value);
      } else {
        // 같은 조각의 묶음이 이어지면 다시 읽지 않는다(라이브 조각이 그렇다).
        if (open?.segment !== run.segment) {
          open = { segment: run.segment, bytes: await readMedia(run.cache, run.segment) };
        }
        await output.write(open.bytes.subarray(run.at, run.at + run.bytes));
      }
      written += 1;
      onStep?.(written, order.length);
    }
  } finally {
    await decoder?.return();
  }
  return spans;
}

/** 파일 이름에 쓸 수 없는 글자를 지운다. */
export function safeFileName(text, fallback = "video") {
  const cleaned = String(text || "")
    .replace(/[\\/:*?"<>|]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 80);
  return cleaned || fallback;
}

/**
 * 파일 이름에 쓸 시각. 1/100초까지 적는다 — 같은 초 안에서 여러 구간을 받아도
 * 이름이 겹치지 않고, 어디를 잘랐는지 이름만 봐도 알 수 있다.
 *
 * 콜론은 파일 이름에 못 쓰므로 하이픈으로, 소수점은 그대로 쓴다(예: `00-01-23.45`).
 */
export function clockLabel(seconds) {
  // 반올림은 쪼개기 전에 한 번만. 나중에 하면 59.996초가 `59.100` 으로 적힌다.
  const total = Math.round(Math.max(0, Number(seconds) || 0) * 100) / 100;
  const whole = Math.floor(total);
  const h = String(Math.floor(whole / 3600)).padStart(2, "0");
  const m = String(Math.floor((whole % 3600) / 60)).padStart(2, "0");
  const s = String(whole % 60).padStart(2, "0");
  const frac = String(Math.round((total - whole) * 100)).padStart(2, "0");
  return `${h}-${m}-${s}.${frac}`;
}

/**
 * 여러 갈래의 진행을 하나로 더해 알린다.
 *
 * 전체 용량 어림은 갈래별로 따로 낸 것을 더한다. 영상·음성 조각은 크기가 크게 달라서,
 * 섞어서 평균을 내면 작은 음성이 먼저 끝난 뒤 평균이 계속 올라가 어림값이 불어난다.
 *
 * @param totals 갈래마다 받을 양의 어림. 첫 보고가 오기 전까지 쓴다.
 * @returns 갈래마다 `(받은 양, 전체 양, {bytes, estimated})` 를 알릴 함수
 */
function joinProgress(totals, onProgress) {
  const lanes = totals.map((total) => ({ done: 0, total, size: null }));
  const sum = (read) => lanes.reduce((all, lane) => all + read(lane), 0);
  return lanes.map((lane) => (done, total, size) => {
    Object.assign(lane, { done, total, size });
    onProgress?.(sum((one) => one.done), sum((one) => one.total), "받는 중", size && {
      got: sum((one) => one.size?.bytes ?? 0),
      // 아직 시작하지 않은 갈래가 있으면 전체 용량을 말할 수 없다.
      estimated: lanes.every((one) => one.size) ? sum((one) => one.size.estimated) : 0,
    });
  });
}

/** 시간 순으로 세우고, 겹치거나 맞닿은 구간은 하나로 합친다. 같은 장면이 두 번 담기지 않는다. */
export function tidyClips(clips) {
  const tidy = [];
  for (const { start, end } of [...clips].sort((a, b) => a.start - b.start)) {
    const last = tidy.at(-1);
    if (last && start <= last.end) last.end = Math.max(last.end, end);
    else tidy.push({ start, end });
  }
  return tidy;
}

/** 색인 없이 조각 번호로 받는 라이브를 구간마다 받는다. */
async function receiveLive(tracks, sections, onProgress, control) {
  onProgress?.(0, 1, "조각 받는 중");
  const lanes = sections.flatMap((section) =>
    tracks.map(({ format }) => Math.ceil((section.end - section.start) / format.segmentSeconds) + 1));
  const reports = joinProgress(lanes, onProgress);
  const pieces = [];
  for (const { start, end } of sections) {
    // 각 트랙이 실제 시각으로 시작점을 포함하는 조각을 찾고, 합칠 때 같은 지점으로 자른다.
    const got = await together(tracks.map(async ({ format, cache, snap, heAac, aacLc, precise }) => {
      const report = reports.shift();
      const lead = precise ? PCM_LEAD : pieces.length && aacLc ? AAC_LEAD : 0;
      const seek = Math.max(0, start - lead);
      return { cache, snap, heAac, aacLc, precise, ...await fetchLiveSegments(format, seek, end, report, control, cache) };
    }), control);
    pieces.push({ start, end, tracks: got });
  }
  return pieces;
}

/** 색인이 있는 영상을 받는다. 주소를 준 포맷은 바이트 범위로, 아닌 것은 SABR 로 받는다. */
async function receiveIndexed(tracks, sections, onProgress, control) {
  onProgress?.(0, 1, "색인 읽는 중");
  const byUrl = tracks.filter(({ format }) => format.url).map((track) => ({
    async open() {
      track.index = await fetchIndex(track.format);
    },
    fetch: (report) => fetchSegments(track, report, control),
  }));
  // 같은 답에서 온 영상과 소리는 한 판에 함께 묻는다. 서버가 둘을 같이 준다.
  const bySabr = groupBy(tracks.filter(({ format }) => !format.url), ({ format }) => format.sabr);
  const sources = byUrl.concat(await together(
    [...bySabr].map(async ([open, group]) => openSession(await open(), group, control)),
    control,
  ));
  await together(sources.map((source) => source.open(sections[0].start)), control);

  const plan = sections.map(({ start, end }, number) => {
    let from = start;
    return tracks.map(({ index, snap, heAac, aacLc, precise }) => {
      // 다음 구간이 소리 조각의 맨 앞이면 디코딩에 쓸 앞 패킷도 가져온다.
      // 정밀 모드의 디코딩 시작점은 영상 키프레임에 맞추지 않는다. 같은 AAC라도
      // 어느 패킷에서 풀기 시작했느냐에 따라 잡음 복원 값이 달라져 WAV와 MP4가 달라진다.
      const lead = heAac ? AUDIO_LEAD + 0.1 : aacLc ? AAC_LEAD : 0;
      const seek = precise ? Math.max(0, start - 5)
        : number && lead ? Math.min(from, Math.max(0, start - lead)) : from;
      // Opus의 첫 샘플은 PreSkip만큼 색인보다 앞선다. 끝이 조각 경계면 다음 조각도 필요하다.
      const tail = precise ? editStartOf(index.init) / mediaTimescaleOf(index.init) : 0;
      const picked = segmentsForRange(index.segments, seek, end + tail);
      // 영상은 조각 경계에서만 시작할 수 있다. 소리도 그 지점부터 받아야 두 트랙이 같은 곳에서 시작한다.
      if (snap) from = Math.min(from, picked[0].time);
      return picked;
    });
  });
  tracks.forEach((track, at) => {
    track.wanted = [...new Set(plan.flatMap((picked) => picked[at]))];
  });

  const reports = joinProgress(sources.map(() => 0), onProgress);
  await together(sources.map((source, at) => source.fetch(reports[at])), control);
  return sections.map((section, number) => ({
    ...section,
    tracks: tracks.map(({ cache, snap, index, heAac, aacLc, precise }, at) => {
      const segments = plan[number][at];
      return { cache, snap, heAac, aacLc, precise, init: index.init, segments, firstTime: segments[0].time };
    }),
  }));
}

/**
 * 조각을 다 받을 때까지 판을 거듭한다. 유튜브가 거절하면 새 주소를 받아 다음 판을 연다. 받은 조각은
 * 저장소에 남아 있어 없는 것만 마저 받는다.
 */
async function receiveAll(receive, tracks, sections, onProgress, control, renew) {
  for (;;) {
    let failure;
    // 모든 트랙과 조각이 첫 실패를 공유한다. 대기 중이던 요청도 재개 직후 다시 확인한다.
    const gate = {
      rejected: new Set(),
      fail(error) {
        failure ??= error;
      },
      async gate() {
        if (failure) throw failure;
        await control?.gate();
        if (failure) throw failure;
      },
    };
    try {
      return await receive(tracks, sections, (...report) => failure || onProgress?.(...report), gate);
    } catch (error) {
      await control?.gate();
      const cause = failure ?? error;
      // 영상 주소가 거절됐는데 소리 주소만 바뀐 경우에는 같은 영상 요청을 반복하지 않는다.
      const wanted = gate.rejected.size ? [...gate.rejected] : tracks.map(({ format }) => format);
      if (!isRefused(cause) || !(await renew?.(wanted))) throw cause;
      await control?.gate();
    }
  }
}

/**
 * 고른 구간을 받아 파일(Blob)을 만든다. 구간이 여럿이면(`clips`) 시간 순으로 이어 붙인다.
 *
 * 영상과 소리 중 하나만 줘도 된다. 앞머리는 원본 그대로라 트랙을 합칠 일이 없을 뿐이다.
 *
 * @param store 저장소(store.js). 안 주면 메모리 저장소를 쓴다(이어받기 없음).
 * @param smoothHeAac HE-AAC 구간마다 앞 패킷을 보존한다. 일부 재생기는 다중 편집 목록을 읽지 못하므로 선택 사항이다.
 * @param preciseJoin 구간별 소리를 PCM으로 풀어 샘플 단위로 자른다. 소리만 받으면 WAV로 쓴다.
 * @param onProgress (받은 양, 전체 양, 단계 이름, {got, estimated})
 * @param renew 유튜브가 거절했을 때 포맷들의 주소를 새로 받아 올 함수(`createRenewal`). 안 주면 거기서 그만둔다.
 * @param liveOffset 라이브일 때 플레이어의 offset(초). `start`·`end` 와 돌려주는 시각은
 *   패널 축 그대로이고, 조각을 찾을 때만 더한다.
 *
 *   패널이 쓰는 시각은 플레이어의 `current − offset` 이다(영상 요소의 currentTime 과 같다).
 *   그런데 조각의 tfdt 는 `current` 쪽 절대 시각이다. 막 시작한 방송은 offset 이 0 이라
 *   둘이 같지만, 오래 이어진 방송은 크게 다르다 — 타임스퀘어 24시간 방송에서 2499833.533초
 *   (실측). 이걸 빼먹으면 조각 번호를 엉뚱하게 잡아 404 가 난다.
 * @returns {{file: Blob, mediaStart: number, mediaEnd: number, mediaSeconds: number}}
 *   저장소가 디스크(OPFS)면 file 은 디스크 기반이라 커도 메모리를 먹지 않는다.
 */
export async function downloadSection({
  videoFormat,
  audioFormat,
  start,
  end,
  clips = [{ start, end }],
  smoothHeAac = false,
  preciseJoin = false,
  onProgress,
  control,
  store,
  renew,
  liveOffset,
}) {
  if (preciseJoin) {
    if (!canPreciseJoin(audioFormat, clips)) throw new Error("정밀 이어붙이기는 AAC 또는 Opus 소리가 있는 떨어진 두 구간 이상에서 사용할 수 있습니다");
    if (typeof AudioDecoder !== "function" || typeof EncodedAudioChunk !== "function") {
      throw new Error("이 브라우저는 정밀 이어붙이기에 필요한 소리 디코더를 지원하지 않습니다");
    }
  }
  const media = store || openMemory();
  const tracks = [];
  for (const [format, snap] of [[videoFormat, true], [audioFormat, false]]) {
    if (!format) continue;
    const heAac = !snap && !preciseJoin && smoothHeAac && canSmoothHeAac(format, clips);
    const aacLc = !snap && format.codec === "mp4a.40.2";
    const precise = !snap && preciseJoin ? { codec: format.codec, channels: format.channels } : null;
    tracks.push({ format, snap, heAac, aacLc, precise, cache: await media.track(format.id) });
  }
  const { segmentSeconds, indexRange } = tracks[0].format;
  const live = segmentSeconds > 0 && !indexRange;
  const shift = live ? Number(liveOffset) || 0 : 0;
  const sections = tidyClips(clips).map((clip) => ({ start: clip.start + shift, end: clip.end + shift }));

  const pieces = await receiveAll(live ? receiveLive : receiveIndexed, tracks, sections, onProgress, control, renew);

  onProgress?.(0, 1, "합치는 중");
  const output = await media.output();
  try {
    const spans = await writeProgressive(output, pieces, control, (step, steps) => onProgress?.(step, steps, "합치는 중"));
    // 조각은 통째로 받지만 파일은 고른 구간만 내놓는다(앞은 편집 목록, 뒤는 실제로 잘라냄).
    // 원본의 앞이나 뒤가 모자랄 때는 실제로 담을 수 있었던 시각을 알린다.
    await control?.gate();
    const file = await output.close();
    return {
      file: preciseJoin && !videoFormat ? file.slice(0, file.size, "audio/wav") : file,
      mediaStart: spans[0].start - shift,
      mediaEnd: spans.at(-1).end - shift,
      mediaSeconds: spans.reduce((sum, span) => sum + span.end - span.start, 0),
    };
  } catch (error) {
    await output.abort();
    throw error;
  }
}
