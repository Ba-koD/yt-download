// 고른 구간만 받아서 재생 가능한 mp4 하나로 만든다.
//
// 브라우저 API(fetch)만 쓴다. 확장의 content script 는 youtube.com 오리진에서 돌기 때문에
// InnerTube 는 동일 출처로, googlevideo 는 Range 를 허용하는 CORS 로 그대로 부를 수 있다.
//
// 받은 조각은 저장소(store.js — 되도록 OPFS 디스크)에 조각 단위로 쌓는다. 그래서
//  - 메모리에는 한 번에 조각 하나 크기만 남고(전에는 완성본까지 통째로 들고 있었다),
//  - 받다 죽어도 조각이 남아, 같은 구간을 다시 받으면 없는 것만 마저 받는다(이어받기).

import { addLiveVp9, fetchPlayerResponse, fetchVisitorData, readFormats } from "./innertube.js";
import { mergeRanges, parseSidx, segmentsForRange } from "./mp4index.js";
import { httpStatusOf, request } from "./net.js";
import { openMemory } from "./store.js";
import { decodeBase64Url, fetchSabrSection, openSession } from "./sabr.js";
import { buildHead, editStartOf, fillChunkOffsets, mdatHeader } from "./mp4file.js";
import { mediaTimescaleOf, readSamples, splitLiveSegment } from "./mp4mux.js";
import { liveWebmToMp4 } from "./webm.js";

/** 한 번에 보내는 요청 수. 너무 늘리면 유튜브가 속도를 깎는다. */
const CONCURRENCY = 6;

/** 웹 계열 클라이언트가 준 주소인가. 이쪽만 PO 토큰이 통한다. */
const isWebUrl = (url) => /[?&]c=(WEB|MWEB|TVHTML5)/.test(url);

export async function getFormats(videoId, visitorData, unlock, client, mintPot, getSts) {
  const visitor = visitorData || (await fetchVisitorData());
  const player = await fetchPlayerResponse(videoId, visitor, client, { sts: getSts });
  await addLiveVp9(player, videoId, visitor);
  const formats = readFormats(player);

  // 웹 계열이 주는 주소에는 `n` 이 붙어 있고, 풀지 않으면 403 이다.
  // 로그아웃일 때 쓰는 TVHTML5_SIMPLY 주소에도 붙어 있다.
  // ANDROID_VR 주소에는 아예 없으므로 이 길로 오지 않는다.
  const tracks = [...formats.video, ...formats.audio];
  // SABR 로 받을 영상은 포맷마다 주소가 없다. 푸는 것은 SABR 주소 하나뿐이라 아래에서 따로 한다.
  const withUrl = tracks.filter((track) => track.url);
  if (unlock && withUrl.some((track) => track.url.includes("n="))) {
    const solved = await unlock(withUrl.map((track) => track.url));
    withUrl.forEach((track, index) => {
      track.url = solved[index];
    });
  }

  // PO 토큰이 없으면 유튜브는 앞부분 약 60초까지만 내어준다. 웹 계열 주소에만 통하므로
  // 그쪽일 때만 붙인다(ANDROID_VR 주소에 붙여봐야 403 그대로다 — 실측).
  // 못 만들어도 받기를 막지는 않는다. 앞 60초까지는 그대로 되니까.
  if (mintPot && withUrl.some((track) => isWebUrl(track.url) && !/[?&]pot=/.test(track.url))) {
    try {
      // 무엇에 묶을지는 주소를 준 클라이언트가 정한다. `TVHTML5_SIMPLY` 는 인증 없이
      // 받은 주소라 **방문자**에 묶어야 한다(계정에 묶으면 로그인 상태에서 403).
      const guestUrl = withUrl.some((track) => /[?&]c=TVHTML5/.test(track.url));
      const token = await mintPot(guestUrl ? "visitor" : undefined);
      if (!token) throw new Error("토큰이 비어 있습니다");
      for (const track of withUrl) {
        if (isWebUrl(track.url) && !/[?&]pot=/.test(track.url)) {
          track.url += `&pot=${encodeURIComponent(token)}`;
        }
      }
    } catch (error) {
      // 발급기가 없거나 아직 안 덥혀졌다. 앞부분만이라도 받게 두고 넘어간다.
      // 다만 이유는 남긴다 — 60초 너머에서 403 이 나면 이것이 진짜 원인이라 화면에 보여준다.
      // (이걸 삼키기만 했더니 발급기 이름이 바뀌었을 때 엉뚱한 안내만 떴다.)
      formats.potError = String(error?.message || error);
    }
  }
  // 주소가 아예 없으면(공식 뮤직비디오) SABR 로 받는다. 조각을 받으려면 주소의 `n` 을 풀고
  // PO 토큰을 함께 보내야 한다. 여기서 준비만 해두고, 실제 요청은 downloadSection 이 한다.
  if (formats.sabr) {
    let url = formats.sabr.url;
    if (unlock) {
      const [solved] = await unlock([url]);
      if (solved) url = typeof solved === "string" ? solved : solved.url || url;
    }
    let poToken = null;
    if (mintPot) {
      try {
        // SABR 주소도 인증 없이 받은 것이라 토큰은 방문자에 묶는다.
        poToken = decodeBase64Url(await mintPot("visitor"));
      } catch {
        // 없으면 없는 대로 해본다.
      }
    }
    const session = { url, config: decodeBase64Url(formats.sabr.config), poToken };
    for (const track of tracks) track.sabr = session;
  }
  return formats;
}

async function fetchRange(url, start, end) {
  return request.bytes(url, { Range: `bytes=${start}-${end}` });
}

/**
 * 조각을 받아 온다. 403 이 나면 주소를 새로 받아 한 번 더 해본다.
 *
 * 403 의 큰 원인은 두 가지다.
 * - **주소 만료.** 새로 받으면 풀린다. 이 갈아타기가 그 경우를 잡는다.
 * - **60초 벽.** PO 토큰이 없으면 유튜브가 앞부분 약 60초까지만 내어준다. 이건 갈아타도
 *   못 넘는다 — 세 클라이언트의 경계가 바이트까지 같다. `WEB_CREATOR`(로그인) 나
 *   `TVHTML5_SIMPLY`(로그아웃) 로 물어 토큰을 붙였으면 끝까지 받으므로 여기 오지 않는다.
 *   공식 뮤직비디오는 로그아웃에서 두 길이 다 막혀 여전히 앞 60초까지다.
 *
 * 영상과 소리가 거의 동시에 403 을 맞으므로 갈아타기는 한 번만 한다(같은 약속을 나눠 쓴다).
 *
 * @param renew 새 주소표를 받아 오는 함수. `(itag) => 새 주소` 를 돌려준다.
 * @returns `(format, run)` — `run(주소)` 로 실제 요청을 만든다.
 */
function makePuller(renew) {
  let pending = null;
  return async (format, run) => {
    // 갈아탈 곳은 몇 군데뿐이지만, 끝없이 도는 일이 없도록 횟수를 묶어 둔다.
    for (let hop = 0; hop < 8; hop += 1) {
      try {
        return await run(format.url);
      } catch (error) {
        if (!renew || httpStatusOf(error) !== 403) throw error;
        if (!pending) {
          pending = Promise.resolve(renew()).finally(() => {
            pending = null;
          });
        }
        const lookup = await pending;
        const fresh = lookup?.(format.itag);
        // 갈아탈 곳이 더 없으면 여기까지다.
        //
        // "받은 주소가 지금 것과 같으면 그만" 같은 검사를 두면 안 된다. 일꾼 여럿이
        // 함께 갈아타므로, 먼저 간 일꾼이 이미 같은 주소를 넣어 둔 상태에서 뒤따르는
        // 일꾼이 그 검사에 걸려 엉뚱하게 포기해 버린다(실제로 그래서 한 번밖에 못 갈아탔다).
        if (!fresh) throw error;
        format.url = fresh;
      }
    }
    return run(format.url);
  };
}

// 조각 파일의 이름. 이 이름이 곧 이어받기의 근거다 —
// 일반 영상은 sidx 가 정한 바이트 경계(세션이 바뀌어도 같다), 라이브는 조각 번호.
const rangeName = (segment) => `s${segment.start}-${segment.end}`;
const liveName = (sq) => `q${sq}`;

// offset 과 WebM 시각이 ms 단위로 반올림될 때도 경계의 첫 장을 찾는다(snapToFrame 과 같은 허용치).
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
export async function fetchLiveSegments(format, start, end, onProgress, control, track, pull) {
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
      const fetchOne = (url) => request.bytes(`${url}&sq=${sq}`, {});
      bytes = pull ? await pull(format, fetchOne) : await fetchOne(format.url);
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

/**
 * 앞머리(init)와 조각 색인(sidx)을 한 번에 받아 온다. 둘이 파일 맨 앞에 붙어 있다.
 *
 * 이 첫 요청도 `pull` 을 거쳐야 한다. 몫이 떨어진 뒤 다시 눌러 이어받을 때 맨 처음
 * 하는 일이 바로 여기라서, 여기서 갈아타지 못하면 조각 받기까지 가보지도 못하고
 * 403 으로 끝난다. 클라이언트가 달라도 initRange/indexRange 는 같으므로(실측) 그대로 쓴다.
 */
export async function fetchIndex(format, pull) {
  const fetchOne = (url) => fetchRange(url, 0, format.indexRange.end);
  const head = pull ? await pull(format, fetchOne) : await fetchOne(format.url);
  const init = head.subarray(format.initRange.start, format.initRange.end + 1);
  const index = parseSidx(head, format.indexRange.end);
  return { init: init.slice(), ...index };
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
  await Promise.all(runners);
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
  let paused = false;
  let stopped = false;
  let wake = null;

  const release = () => {
    const fn = wake;
    wake = null;
    fn?.();
  };

  return {
    get paused() {
      return paused;
    },
    get stopped() {
      return stopped;
    },
    pause() {
      paused = true;
    },
    resume() {
      paused = false;
      release();
    },
    stop() {
      stopped = true;
      paused = false;
      release();
    },
    async gate() {
      if (stopped) throw new Stopped();
      while (paused) {
        await new Promise((resolve) => {
          wake = resolve;
        });
        if (stopped) throw new Stopped();
      }
    },
  };
}

/**
 * 구간에 걸치는 조각들을 받아 저장소에 쌓는다.
 *
 * 이어진 조각은 한 요청으로 묶어 받고(8MB 상한 — mergeRanges), 받은 뒤 조각별로
 * 쪼개 저장한다. 조각 단위로 저장해야 다음에 다른 구간을 받아도 겹치는 만큼 다시 쓴다.
 */
export async function fetchSegments(format, index, start, end, onProgress, control, track, pull) {
  const wanted = segmentsForRange(index.segments, start, end);
  if (!wanted.length) throw new Error("해당 구간에 받을 조각이 없습니다");

  const size = (segment) => segment.end - segment.start + 1;
  const totalBytes = wanted.reduce((sum, s) => sum + size(s), 0);

  // 이미 받아둔 조각은 건너뛴다. 진행률에는 처음부터 받은 것으로 잡힌다.
  const missing = wanted.filter((segment) => !track.has(rangeName(segment)));
  let done = totalBytes - missing.reduce((sum, s) => sum + size(s), 0);
  onProgress?.(done, totalBytes);

  const ranges = mergeRanges(missing);
  await mapWithLimit(ranges, CONCURRENCY, async (range) => {
    const bytes = pull
      ? await pull(format, (url) => fetchRange(url, range.start, range.end))
      : await fetchRange(format.url, range.start, range.end);
    // 묶어 받은 덩어리를 조각 단위로 잘라 저장한다.
    // slice(복사)를 쓴다 — subarray 로 두면 덩어리 전체가 메모리에 붙들린다.
    for (const segment of missing) {
      if (segment.start < range.start || segment.end > range.end) continue;
      const from = segment.start - range.start;
      await track.write(rangeName(segment), bytes.slice(from, from + size(segment)));
    }
    done += bytes.length;
    onProgress?.(done, totalBytes);
  }, control);

  const segments = wanted.map((segment) => ({
    time: segment.time,
    duration: segment.duration,
    name: rangeName(segment),
  }));
  return { segments, totalBytes, firstTime: wanted[0].time };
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
 * 뒤쪽을 실제로 잘라낸다. 화면 순서(CTS)로 골라야 B프레임을 빠뜨리지 않는다.
 *
 * 뒤를 자르는 데는 손실이 없다 — 프레임은 디코딩 순서상 자기보다 **앞**의 것만
 * 참조하므로, 뒤를 버려도 남은 것들은 참조할 것을 모두 갖고 있다.
 * 앞은 그럴 수 없어서 편집 목록으로 가린다.
 */
function trimTail(track, endTime) {
  // 눈금 단위로 반올림해서 센다. 초를 곱해 얻은 값은 아주 조금씩 어긋나서
  // (13초가 36095.9995 처럼 나온다), 그대로 비교하면 경계에 딱 맞춘 요청이
  // 프레임 하나만큼 밀린다. 눈금 하나는 0.065ms 라 반올림해도 잃을 것이 없다.
  const limit = Math.round(
    track.c0 + (endTime - track.firstTime) * track.timescale - slackOf(track),
  );
  let keep = 0;
  for (let i = 0; i < track.samples.length; i += 1) {
    if (track.samples[i].cts < limit) keep = i + 1;
  }
  if (!keep) throw new Error("해당 구간에 담을 샘플이 없습니다");
  if (keep >= track.samples.length) {
    return { ...track, chunks: track.runs.map((run) => run.count) };
  }

  const chunks = [];
  const runs = [];
  let seen = 0;
  for (const run of track.runs) {
    if (seen >= keep) break;
    const take = Math.min(run.count, keep - seen);
    let bytes = 0;
    for (let i = 0; i < take; i += 1) bytes += track.samples[seen + i].size;
    runs.push({ ...run, count: take, bytes });
    chunks.push(take);
    seen += take;
  }
  return { ...track, samples: track.samples.slice(0, keep), runs, chunks };
}

/**
 * 프레임 경계를 견줄 때 같은 자리로 볼 너비(눈금). 1ms 다.
 *
 * 라이브는 패널 시각에 플레이어 offset 을 더해 조각 시각을 얻는데, 그 offset 이 ms 로
 * 반올림돼 온다(2499833.533 인데 실제로는 …5333). 그대로 견주면 프레임 시작에 딱 맞춰
 * 고른 지점이 0.33ms 모자라 **한 장 앞 프레임**에서 시작했다(실측). 프레임 간격은
 * 가장 짧아도 수 ms 라 1ms 안쪽을 같은 자리로 봐도 다른 장과 헷갈릴 일이 없다.
 */
const slackOf = (track) => Math.ceil(track.timescale / 1000);

/** 고른 지점을 담고 있는 프레임의 시작 시각(초). 없으면 첫 프레임으로. */
function snapToFrame(track, time) {
  const target = Math.round(
    track.c0 + (time - track.firstTime) * track.timescale + slackOf(track),
  );
  let best = track.c0;
  for (const sample of track.samples) {
    if (sample.cts <= target && sample.cts > best) best = sample.cts;
  }
  return track.firstTime + (best - track.c0) / track.timescale;
}

/** 트랙이 화면에 내놓는 마지막 시각(초). 두 트랙 중 이른 쪽에서 파일이 끝나야 한다. */
function trackEndTime(track) {
  let last = 0;
  for (const sample of track.samples) last = Math.max(last, sample.cts + sample.duration);
  return track.firstTime + (last - track.c0) / track.timescale;
}

/**
 * 트랙들을 일반 mp4 하나로 엮어 출력에 흘려 쓴다.
 *
 * 앞은 편집 목록으로 가리고(바이트를 지키면서 정확해지는 길은 이것뿐이다),
 * 뒤는 실제로 잘라낸다(무손실이고, 편집 목록을 무시하는 재생기에서도 정확해진다).
 *
 * 덩어리는 두 트랙을 시간 순서로 번갈아 놓는다. 한쪽을 몰아 놓으면 재생기가 소리를
 * 찾으러 파일 저편까지 건너뛰어야 한다.
 *
 * @param tracks [{cache, init, segments, firstTime}]
 * @returns {{start: number, end: number}} 실제로 담긴 구간(초)
 */
export async function writeProgressive(output, tracks, section, control, onStep) {
  const indexed = [];
  for (const track of tracks) indexed.push(await indexTrack(track, control));

  // 두 트랙이 같은 지점에서 끝나야 한다. 소리 쪽이 더 길면 화면이 멈춘 채 소리만 남는다.
  const endTime = Math.min(section.end, ...indexed.map(trackEndTime));
  const wanted = Math.max(section.start, ...indexed.map((track) => track.firstTime));
  // 영상은 프레임 단위로만 존재한다(60fps 면 16.67ms 마다 한 장). 고른 지점이 프레임
  // 한가운데면, 그 순간 화면에 떠 있던 프레임부터 시작해야 한다. 그러지 않으면 재생기가
  // "지정 시각 이상인 첫 프레임"을 골라 그 장을 통째로 건너뛴다(실측으로 확인했다).
  // 소리는 프레임 제약이 없어 여기 맞추기만 하면 샘플 단위로 정확히 따라온다.
  const anchor = indexed.find((track) => track.snap);
  const startTime = anchor ? snapToFrame(anchor, wanted) : wanted;
  const presentSeconds = Math.max(0, endTime - startTime);

  const parts = indexed.map((track) => {
    const cut = trimTail(track, endTime);
    return {
      ...cut,
      // 앞머리에서 건너뛸 만큼. 조각 시작(c0)에서 고른 지점까지의 거리다.
      editMediaTime: Math.round(cut.c0 + Math.max(0, startTime - cut.firstTime) * cut.timescale),
      presentSeconds,
    };
  });

  const totalBytes = parts.reduce(
    (sum, track) => sum + track.runs.reduce((n, run) => n + run.bytes, 0),
    0,
  );
  // 4GB 를 넘으면 덩어리 위치를 32비트에 못 담는다. 넘칠 것 같으면 64비트 표를 쓴다.
  const largeOffsets = totalBytes > 0xf0000000;
  const { head } = buildHead({ tracks: parts, presentSeconds, largeOffsets });
  const mdat = mdatHeader(totalBytes);

  // 덩어리를 시간 순서로 늘어놓고 자리를 매긴다. 같은 시각이면 영상을 먼저 둔다.
  const order = [];
  parts.forEach((track, index) => {
    track.runs.forEach((run, at) => order.push({ track: index, at, time: run.time, run }));
  });
  order.sort((a, b) => a.time - b.time || a.track - b.track);
  const offsets = parts.map((track) => new Array(track.runs.length));
  let cursor = head.length + mdat.length;
  for (const item of order) {
    offsets[item.track][item.at] = cursor;
    cursor += item.run.bytes;
  }
  fillChunkOffsets(head, offsets);

  await output.write(head);
  await output.write(mdat);
  // 바이트는 여기서 처음이자 마지막으로 옮겨진다. 조각 하나씩 읽어 쓰므로
  // 메모리에는 한 번에 조각 하나만 올라온다.
  let written = 0;
  let open = null;
  for (const item of order) {
    await control?.gate();
    const track = parts[item.track];
    // 같은 조각의 묶음이 이어지면 다시 읽지 않는다(라이브 조각이 그렇다).
    if (!open || open.track !== item.track || open.name !== item.run.segment.name) {
      open = {
        track: item.track,
        name: item.run.segment.name,
        bytes: await readMedia(track.cache, item.run.segment),
      };
    }
    await output.write(open.bytes.subarray(item.run.at, item.run.at + item.run.bytes));
    written += 1;
    onStep?.(written, order.length);
  }
  return { start: startTime, end: endTime };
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
 * 라이브 시각을 조각의 시간축으로 옮길 거리(초).
 *
 * 패널이 쓰는 시각은 플레이어의 `current − offset` 이다(영상 요소의 currentTime 과 같다).
 * 그런데 조각의 tfdt 는 `current` 쪽 절대 시각이다. 막 시작한 방송은 offset 이 0 이라
 * 둘이 같지만, 오래 이어진 방송은 크게 다르다 — 타임스퀘어 24시간 방송에서 2499833.533초
 * (실측). 이걸 빼먹으면 조각 번호를 엉뚱하게 잡아 404 가 난다.
 */
const liveShift = (live, offset) => (live && Number.isFinite(Number(offset)) ? Number(offset) : 0);

/**
 * 구간 하나를 받아 파일(Blob)을 만든다.
 *
 * @param store 저장소(store.js). 안 주면 메모리 저장소를 쓴다(이어받기 없음).
 * @param onProgress (받은 양, 전체 양, 단계 이름)
 * @param liveOffset 라이브일 때 플레이어의 offset(초). `start`·`end` 와 돌려주는 시각은
 *   패널 축 그대로이고, 조각을 찾을 때만 더한다(`liveShift`).
 * @returns {{file: Blob, mediaStart: number, mediaSeconds: number}}
 *   저장소가 디스크(OPFS)면 file 은 디스크 기반이라 커도 메모리를 먹지 않는다.
 */
export async function downloadSection({
  videoFormat,
  audioFormat,
  start,
  end,
  onProgress,
  control,
  store,
  renewUrl,
  liveOffset,
}) {
  const media = store || openMemory();
  const pull = makePuller(renewUrl);
  const caches = {
    video: await media.track(videoFormat.itag),
    audio: await media.track(audioFormat.itag),
  };

  // 두 트랙의 진행률을 하나로 합쳐 보여준다.
  const progress = { video: [0, 1, null], audio: [0, 1, null] };
  // 전체 용량 어림은 트랙별로 따로 낸 뒤 합친다. 영상·음성 조각은 크기가 크게 달라서,
  // 섞어서 평균을 내면 작은 음성이 먼저 끝난 뒤 평균이 계속 올라가 어림값이 불어난다.
  const sizeEstimate = () => {
    const tracks = [progress.video, progress.audio];
    if (!tracks.some(([, , size]) => size)) return null;
    let got = 0;
    let estimated = 0;
    for (const [, , size] of tracks) {
      if (!size) continue;
      got += size.bytes;
      estimated += size.estimated;
    }
    return { got, estimated };
  };
  const report = (kind) => (received, expected, size) => {
    progress[kind] = [received, expected, size || null];
    onProgress?.(
      progress.video[0] + progress.audio[0],
      progress.video[1] + progress.audio[1],
      "받는 중",
      sizeEstimate(),
    );
  };

  const live = videoFormat.segmentSeconds > 0 && !videoFormat.indexRange;
  const shift = liveShift(live, liveOffset);
  let video;
  let audio;

  if (videoFormat.sabr) {
    // 주소가 없는 영상(공식 뮤직비디오)이다. 재생 위치를 밀어가며 조각을 받아온다.
    onProgress?.(0, 1, "조각 받는 중");
    const session = openSession(videoFormat.sabr);
    const got = await fetchSabrSection({
      session,
      videoFormat,
      audioFormat,
      start,
      end,
      caches,
      control,
      onProgress: (done, total, size) =>
        onProgress?.(done, total, "받는 중", size && { got: size.bytes, estimated: size.estimated }),
    });
    video = got.video;
    audio = got.audio;
  } else if (live) {
    onProgress?.(0, 1, "조각 받는 중");
    // 각 트랙이 실제 시각으로 시작점을 포함하는 조각을 찾고, 합칠 때 같은 지점으로 자른다.
    [video, audio] = await Promise.all([
      fetchLiveSegments(videoFormat, start + shift, end + shift, report("video"), control, caches.video, pull),
      fetchLiveSegments(audioFormat, start + shift, end + shift, report("audio"), control, caches.audio, pull),
    ]);
  } else {
    onProgress?.(0, 1, "색인 읽는 중");
    const [videoIndex, audioIndex] = await Promise.all([
      fetchIndex(videoFormat, pull),
      fetchIndex(audioFormat, pull),
    ]);
    // 영상은 조각 경계에서만 시작할 수 있다. 소리도 그 지점부터 받아야
    // 두 트랙이 같은 곳에서 시작한다. 그러지 않으면 소리가 늦게 시작해 앞서 간다.
    const videoHead = segmentsForRange(videoIndex.segments, start, end)[0]?.time ?? start;
    const [videoParts, audioParts] = await Promise.all([
      fetchSegments(videoFormat, videoIndex, start, end, report("video"), control, caches.video, pull),
      fetchSegments(audioFormat, audioIndex, videoHead, end, report("audio"), control, caches.audio, pull),
    ]);
    video = { init: videoIndex.init, ...videoParts };
    audio = { init: audioIndex.init, ...audioParts };
  }

  onProgress?.(0, 1, "합치는 중");
  const output = await media.output();
  let file;
  let span;
  try {
    span = await writeProgressive(
      output,
      [
        { ...video, cache: caches.video, snap: true },
        { ...audio, cache: caches.audio },
      ],
      { start: start + shift, end: end + shift },
      control,
      (step, steps) => onProgress?.(step, steps, "합치는 중"),
    );
    file = await output.close();
  } catch (error) {
    output.abort();
    throw error;
  }

  // 조각은 통째로 받지만 파일은 고른 구간만 내놓는다(앞은 편집 목록, 뒤는 실제로 잘라냄).
  // 영상은 프레임 단위라 시작이 한 프레임 안쪽에서 당겨질 수 있어, 실제 값을 그대로 알린다.
  return {
    file,
    mediaStart: span.start - shift,
    mediaEnd: span.end - shift,
    mediaSeconds: Math.max(0, span.end - span.start),
  };
}

/**
 * 고른 구간 여러 개를 **하나로 이어붙여** 받는다.
 *
 * 어떻게 이어지나 — 조각들을 시간 순으로 늘어놓고 한 번에 조립한다. 샘플 시간은 조각을
 * 이어 붙인 순서대로 흐르므로(`indexTrack` 이 길이를 누적한다), 구간 사이의 빈 곳은
 * 저절로 사라지고 고른 데만 이어서 재생된다.
 *
 * **경계는 조각 단위다.** 구간 하나만 받을 때는 뒤를 샘플 단위로 잘라내지만, 여기서는
 * 시간축이 이어지지 않아 그 계산을 쓸 수 없다. 그래서 각 구간이 조각 경계까지 조금
 * 넉넉하게 담긴다(앞쪽 한 번만 편집 목록으로 다듬는다).
 *
 * 라이브와 SABR(뮤직비디오)은 아직 지원하지 않는다 — 색인이 있어야 조각을 고를 수 있다.
 */
export async function downloadClips({
  videoFormat,
  audioFormat,
  clips,
  onProgress,
  control,
  store,
  renewUrl,
}) {
  if (videoFormat.sabr || videoFormat.segmentSeconds > 0 || !videoFormat.indexRange) {
    throw new Error("이 영상은 이어붙이기를 지원하지 않습니다");
  }
  const order = [...clips].sort((a, b) => a.start - b.start);
  if (!order.length) throw new Error("고른 구간이 없습니다");

  const media = store || openMemory();
  const pull = makePuller(renewUrl);
  const caches = {
    video: await media.track(videoFormat.itag),
    audio: await media.track(audioFormat.itag),
  };

  onProgress?.(0, 1, "색인 읽는 중");
  const [videoIndex, audioIndex] = await Promise.all([
    fetchIndex(videoFormat, pull),
    fetchIndex(audioFormat, pull),
  ]);

  const picked = { video: [], audio: [] };
  let done = 0;
  const total = order.length;
  for (const clip of order) {
    // 소리는 영상 조각이 시작하는 곳부터 받아야 두 트랙이 같은 자리에서 시작한다.
    const head = segmentsForRange(videoIndex.segments, clip.start, clip.end)[0]?.time ?? clip.start;
    const [v, a] = await Promise.all([
      fetchSegments(videoFormat, videoIndex, clip.start, clip.end, null, control, caches.video, pull),
      fetchSegments(audioFormat, audioIndex, head, clip.end, null, control, caches.audio, pull),
    ]);
    picked.video.push(...v.segments);
    picked.audio.push(...a.segments);
    done += 1;
    onProgress?.(done, total, "받는 중");
  }

  // 겹치는 구간을 고르면 같은 조각이 두 번 들어온다. 이름으로 걸러 시간 순으로 세운다.
  const tidy = (segments) => {
    const seen = new Map();
    for (const segment of segments) if (!seen.has(segment.name)) seen.set(segment.name, segment);
    return [...seen.values()].sort((x, y) => x.time - y.time);
  };
  const video = { init: videoIndex.init, segments: tidy(picked.video) };
  const audio = { init: audioIndex.init, segments: tidy(picked.audio) };
  video.firstTime = video.segments[0].time;
  audio.firstTime = audio.segments[0].time;

  onProgress?.(0, 1, "합치는 중");
  const output = await media.output();
  let file;
  try {
    // 꼬리를 자르지 않는다(end 를 무한대로) — 구간이 여럿이라 "몇 초까지"가 뜻을 잃는다.
    await writeProgressive(
      output,
      [
        { ...video, cache: caches.video, snap: true },
        { ...audio, cache: caches.audio },
      ],
      { start: order[0].start, end: Infinity },
      control,
      (step, steps) => onProgress?.(step, steps, "합치는 중"),
    );
    file = await output.close();
  } catch (error) {
    output.abort();
    throw error;
  }
  const seconds = video.segments.reduce((sum, segment) => sum + segment.duration, 0);
  return { file, mediaStart: order[0].start, mediaEnd: order[0].start + seconds, mediaSeconds: seconds };
}

/**
 * 트랙 하나만 골라 파일로 만든다. 앞머리는 원본 그대로라 트랙을 합칠 일이 없다.
 *
 * 영상은 키프레임(조각 경계)에서만 자를 수 있어 조각을 통째로 담고,
 * 소리는 샘플 단위로 잘라 요청한 구간에 정확히 맞춘다.
 *
 * @param kind "video" 또는 "audio"
 * @returns downloadSection 과 같은 모양: {file, mediaStart, mediaEnd, mediaSeconds}
 */
export async function downloadTrack({
  format, kind, start, end, onProgress, control, store, renewUrl, liveOffset,
}) {
  const media = store || openMemory();
  const pull = makePuller(renewUrl);
  const cache = await media.track(format.itag);
  const report = (done, total, size) => {
    onProgress?.(done, total, "받는 중", size && { got: size.bytes, estimated: size.estimated });
  };

  const live = format.segmentSeconds > 0 && !format.indexRange;
  const shift = liveShift(live, liveOffset);
  let track;
  if (live) {
    onProgress?.(0, 1, "조각 받는 중");
    track = await fetchLiveSegments(format, start + shift, end + shift, report, control, cache, pull);
  } else {
    onProgress?.(0, 1, "색인 읽는 중");
    const index = await fetchIndex(format, pull);
    const parts = await fetchSegments(format, index, start, end, report, control, cache, pull);
    track = { init: index.init, ...parts };
  }

  onProgress?.(0, 1, "파일 만드는 중");
  const output = await media.output();
  let file;
  let span;
  try {
    span = await writeProgressive(
      output,
      // 영상만 받을 때는 프레임에 맞춰 당기고, 소리만 받을 때는 그럴 것이 없다.
      [{ ...track, cache, snap: kind === "video" }],
      { start: start + shift, end: end + shift },
      control,
      (step, steps) => onProgress?.(step, steps, "파일 만드는 중"),
    );
    file = await output.close();
  } catch (error) {
    output.abort();
    throw error;
  }
  return {
    file,
    mediaStart: span.start - shift,
    mediaEnd: span.end - shift,
    mediaSeconds: Math.max(0, span.end - span.start),
  };
}
