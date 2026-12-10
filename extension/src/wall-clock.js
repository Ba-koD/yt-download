// 라이브 시각을 실제 방송 시각(이 컴퓨터 시간대의 시:분:초)으로 적고 읽는다.
//
// 패널 시각은 "이번에 연 되감기 창의 맨 앞부터 몇 초"라서(`current − offset`), 오래 이어진
// 라이브에서는 새로고침할 때마다 같은 장면이 다른 숫자로 보인다(2분 뒤 12:31:00 → 12:28:55).
// 저장은 절대 시각으로 해서 장면은 맞지만, 사람이 보기에는 저장이 틀어진 것 같다.
//
// 플레이어의 `getProgressState().ingestionTime` 은 지금 재생 중인 자리를 유튜브가 받은
// 시각(유닉스 초)이다. `ingestionTime − current` 는 방송 시간축 0 초의 실제 시각(`zero`)이고,
// 여기에 절대 시각을 더하면 실제 시각이 된다.
//
// 그런데 이 값은 **재생 위치에 따라 조금씩 다르다.** 조각마다 받은 시각이 따로 적혀 있어서다.
// 90분 안에서는 70ms 안쪽이었지만(타임스퀘어·서울 한강·LA 방송), 12시간 되감기 창 안에서
// 3.7초 계단이 있었다(타임스퀘어: 07~11시 자리 …194.3, 16~17시 자리 …198.0 — 방송이 한 번
// 끊겼다 이어진 듯하다). 정확한 값은 재생 중인 자리에서만 알 수 있다.
//
// 그래서 **숫자가 흔들리지 않는 쪽을 택한다.** 처음 잰 값을 영상별로 기억해 두고 계속 쓴다.
// 새로고침해도 같은 장면은 같은 숫자로 보이고, 실제 시각과는 몇 초 어긋날 수 있다.

// 새로 잰 원점이 기억한 것과 이만큼 넘게 다르면 다른 시간축(방송을 새로 시작)으로 본다.
// 창 안의 계단(실측 3.7초)보다 훨씬 크고, 다시 시작한 방송의 차이(몇 시간)보다 훨씬 작다.
const RESTART_GAP = 60;

// 기억한 원점은 되감기 창 길이만큼 지나면 다시 잰다. 그동안 끊김이 쌓여 실제 시각과 멀어지는데,
// 창이 지나면 그때 골라둔 구간도 이미 창 밖이라 숫자가 바뀌어도 잃을 것이 없다.
// 유튜브 라이브의 되감기 창은 12시간이다(`maxDvrDurationSec` 43200, 실측).
const MAX_AGE_MS = 12 * 3600 * 1000;

/**
 * 방송 시간축 0 초의 실제 시각(유닉스 초). 모르면 null.
 *
 * `progress` 는 패널이 받는 재생 상태다: `current` 는 패널 시각, `offset` 을 더하면 절대 시각,
 * `ingestion` 은 플레이어의 `ingestionTime`.
 */
export function zeroOf(progress) {
  const ingestion = Number(progress?.ingestion);
  const current = Number(progress?.current);
  const offset = Number(progress?.offset) || 0;
  if (!(ingestion > 0) || !Number.isFinite(current)) return null;
  return ingestion - (current + offset);
}

/**
 * 쓸 원점(`{zero, at}`)을 고른다. 기억한 것(`remembered`)이 같은 시간축이고 오래되지 않았으면
 * 그대로, 아니면 새로 잰 것(`fresh`)을 `now`(ms) 시각으로 적어 돌려준다. 둘 다 없으면 null.
 */
export function steadyZero(fresh, remembered, now) {
  const kept = Number.isFinite(remembered?.zero) ? remembered : null;
  if (!Number.isFinite(fresh)) return kept;
  if (kept && Math.abs(fresh - kept.zero) <= RESTART_GAP && now - (kept.at || 0) < MAX_AGE_MS) return kept;
  return { zero: fresh, at: now };
}

/** 패널 시각 → 실제 시각(유닉스 초). */
export const wallOf = (panel, clock) => clock.zero + clock.offset + panel;

/** 실제 시각(유닉스 초) → 패널 시각. */
export const panelOf = (wall, clock) => wall - clock.zero - clock.offset;

/** 1/100 초로 반올림한 뒤 이 컴퓨터 시간대로 쪼갠다. 반올림을 먼저 해야 59.996초가 `59.100` 이 안 된다. */
function split(wall) {
  const centis = Math.round(wall * 100);
  const date = new Date(Math.floor(centis / 100) * 1000);
  return { date, centis: ((centis % 100) + 100) % 100 };
}

const two = (n) => String(n).padStart(2, "0");

/**
 * 실제 시각을 `시:분:초` 로 적는다. 시는 늘 두 자리로 적는다 — 0시대에 `12:05` 처럼 줄이면
 * 분:초로 읽혀 버린다. `decimals` 는 0 또는 2.
 */
export function showWall(wall, decimals = 0) {
  const { date, centis } = split(wall);
  const clock = `${two(date.getHours())}:${two(date.getMinutes())}:${two(date.getSeconds())}`;
  if (decimals <= 0) return clock;
  return `${clock}.${two(centis)}`;
}

/** 파일 이름에 넣을 꼴. 윈도우는 `:` 를 못 쓰므로 `-` 로 잇는다(예: `16-12-05.33`). */
export function wallLabel(wall) {
  return showWall(wall, 2).replace(/:/g, "-");
}

/** 날짜(`2026-12-10`). 24시간 방송은 같은 시각이 날마다 있어서 파일 이름에 함께 적는다. */
export function wallDate(wall) {
  const { date } = split(wall);
  return `${date.getFullYear()}-${two(date.getMonth() + 1)}-${two(date.getDate())}`;
}

/**
 * 사람이 적은 `시:분:초` 를 실제 시각으로 읽는다. 날짜는 적지 않으므로 `near`(지금 보는 자리의
 * 실제 시각)에서 가장 가까운 날의 그 시각으로 본다. 되감기 창은 12시간이라 하루 안에서
 * 헷갈릴 일이 없다. 못 읽으면 null.
 *
 * 시·분·초 셋을 모두 적어야 한다. `12:05` 를 시:분으로 볼지 분:초로 볼지 알 수 없어서다.
 */
export function readWall(text, near) {
  const parts = String(text).trim().split(":");
  if (parts.length !== 3 || parts.some((part) => !part.trim())) return null;
  const [h, m, s] = parts.map(Number);
  if (![h, m, s].every((n) => Number.isFinite(n) && n >= 0)) return null;
  if (h > 23 || m > 59 || s >= 60 || !Number.isInteger(h) || !Number.isInteger(m)) return null;
  let best = null;
  for (const day of [-1, 0, 1]) {
    // 시간대·서머타임은 Date 가 알아서 맞춘다(자정에 초를 더하면 서머타임 날 한 시간 틀린다).
    const date = new Date(near * 1000);
    date.setDate(date.getDate() + day);
    date.setHours(h, m, Math.floor(s), 0);
    const wall = date.getTime() / 1000 + (s - Math.floor(s));
    if (best === null || Math.abs(wall - near) < Math.abs(best - near)) best = wall;
  }
  return best;
}
