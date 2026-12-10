// 골라둔 구간과 담아둔 구간 목록을 어떤 시간축으로 저장할지.
//
// 패널 시각은 플레이어의 `current − offset` 이다(page-fetch.js `readProgressFrom`).
// 오래 이어진 라이브에서는 이 `offset` 이 새로고침마다 바뀐다(타임스퀘어 24시간 방송에서
// 7분 뒤 2499833.533 → 2500258.533). 패널 시각 그대로 저장하면 다시 열었을 때 같은 숫자가
// 다른 장면을 가리킨다.
//
// 그래서 라이브는 offset 을 더한 절대 시각(플레이어 `current` 쪽, 조각 tfdt 와 같은 축)으로
// 적고 표시(`axis`)를 붙인다. 되살릴 때는 그때의 offset 을 빼서 패널 시각으로 돌린다.
// 표시가 없는 것(옛 저장, 일반 영상)은 예전처럼 패널 시각 그대로 쓴다.

/** 절대 시각으로 저장했다는 표시. */
export const PLAYER_AXIS = "player";

// offset 은 ms 로 반올림돼 온다. 그만큼은 범위 밖으로 나간 것으로 치지 않는다.
const SLACK = 0.002;

// 잘리고 이보다 짧게 남으면 구간이 없어진 것으로 본다(패널이 담을 수 있는 가장 짧은 구간).
const MIN_SPAN = 0.05;

/**
 * 절대 시각으로 적어야 하면 그 offset, 아니면 null.
 *
 * 라이브 표시(`ingestionTime`)는 페이지를 연 직후 잠깐 비어 있다(타임스퀘어 방송에서 처음
 * 몇 초 동안 null 이었다). 그동안에도 offset 은 이미 와 있으므로 offset 이 있으면 라이브로 본다.
 * 일반 영상은 offset 이 0 이라 예전처럼 패널 시각 그대로 적힌다.
 */
function liveOffset(progress) {
  const offset = Number(progress?.offset);
  if (!Number.isFinite(offset)) return null;
  return progress?.live || offset !== 0 ? offset : null;
}

/**
 * 저장할 꼴로 바꾼다. 라이브면 `start`·`end` 를 절대 시각으로 옮기고 표시를 붙인다.
 * 그 밖의 칸(`toEnd`, `itag` …)은 그대로 둔다.
 */
export function toSaved(item, progress) {
  const offset = liveOffset(progress);
  const { axis: _axis, ...rest } = item;
  if (offset === null) return rest;
  return { ...rest, start: item.start + offset, end: item.end + offset, axis: PLAYER_AXIS };
}

/**
 * 저장된 것을 지금 패널 시각으로 되돌린다.
 *
 * 표시가 없으면 그대로 돌려준다. 표시가 있는데 아직 플레이어의 offset 을 모르면 `null` —
 * 부르는 쪽이 재생 상태가 올 때까지 기다려야 한다.
 */
export function fromSaved(item, progress) {
  const { axis, ...rest } = item;
  if (axis !== PLAYER_AXIS) return rest;
  const offset = Number(progress?.offset);
  if (!progress || !Number.isFinite(offset)) return null;
  return { ...rest, start: item.start - offset, end: item.end - offset };
}

/**
 * 되감기 범위(`edge`) 안으로 들인다.
 *
 * `cut` 은 범위 밖이라 잘린 곳이 있는지, `gone` 은 남은 게 없는지다.
 * 범위를 모르면(`edge.end <= edge.start`) 손대지 않는다.
 */
export function fitWindow(start, end, edge) {
  if (!(edge.end > edge.start)) return { start, end, cut: false, gone: false };
  const low = Math.max(edge.start, Math.min(start, edge.end));
  const high = Math.max(edge.start, Math.min(end, edge.end));
  const cut = start < edge.start - SLACK || end > edge.end + SLACK;
  // 원래 짧던 구간은 짧아도 그대로 둔다. 잘려서 거의 안 남은 것만 없어진 것으로 본다.
  const gone = high <= low || (cut && high - low < MIN_SPAN);
  return { start: low, end: high, cut, gone };
}

/**
 * 저장해 둔 구간 하나(`{start, end, toEnd, axis?}`)를 되살린다.
 *
 * 돌려주는 것: `null`(저장된 게 없거나 망가짐), `{ waiting: true }`(offset 을 아직 모름),
 * 아니면 `{ start, end, toEnd, cut, gone }`. `toEnd` 면 끝은 지금 범위의 끝이다(라이브는
 * 그새 늘어난다). 표시가 없는 옛 저장은 예전처럼 범위에 맞추지 않고 그대로 넘긴다.
 */
export function restoreRange(saved, progress, edge) {
  if (!saved || !Number.isFinite(saved.start) || !Number.isFinite(saved.end)) return null;
  if (!(saved.end > saved.start)) return null;
  const times = fromSaved(saved, progress);
  if (!times) return { waiting: true };
  const toEnd = Boolean(saved.toEnd);
  const end = toEnd ? edge.end : times.end;
  if (saved.axis !== PLAYER_AXIS) return { start: times.start, end, toEnd, cut: false, gone: false };
  return { ...fitWindow(times.start, end, edge), toEnd };
}

/**
 * 담아둔 구간 목록을 되살린다.
 *
 * 돌려주는 것: `{ waiting: true }`(절대 시각으로 저장된 게 있는데 offset 을 아직 모름),
 * 아니면 `{ clips, dropped, trimmed }`. 범위를 완전히 벗어난 구간은 빼고(`dropped` 개),
 * 걸친 구간은 범위 안쪽만 남긴다(`trimmed` 개). 표시가 없는 것은 예전처럼 그대로다.
 */
export function restoreClips(saved, progress, edge) {
  const valid = (saved || []).filter(
    (clip) => Number.isFinite(clip.start) && Number.isFinite(clip.end) && clip.end > clip.start,
  );
  const clips = [];
  let dropped = 0;
  let trimmed = 0;
  for (const clip of valid) {
    const times = fromSaved(clip, progress);
    if (!times) return { waiting: true };
    if (clip.axis !== PLAYER_AXIS) {
      clips.push(times);
      continue;
    }
    const fit = fitWindow(times.start, times.end, edge);
    if (fit.gone) {
      dropped += 1;
      continue;
    }
    if (fit.cut) trimmed += 1;
    clips.push({ ...times, start: fit.start, end: fit.end });
  }
  return { clips, dropped, trimmed };
}
