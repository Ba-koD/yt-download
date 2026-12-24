// 라이브 시각을 실제 방송 시각(이 컴퓨터 시계의 시:분:초)으로 적고 읽는다.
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
//
// 끝으로, `ingestionTime` 은 **유튜브 서버의 시계**다. 사람이 견주는 것은 **이 컴퓨터의 시계**다 —
// 작업 표시줄의 시계, 그리고 자기 방송이면 화면에 찍어 둔 시계. 컴퓨터 시계는 맞춰 주지 않으면
// 하루 1~2초씩 벌어진다. 2.97초 빠른 컴퓨터에서 방송했더니, 화면의 시계가 11:55:06 으로 넘어가는
// 장이 패널에는 11:55:03.44 로 떴다. 그래서 서버에 시각을 물어 이 컴퓨터가 얼마나 빠른지(`skew`)
// 재고, 원점과 함께 기억해 더한다. 그러고도 화면이 유튜브에 닿기까지 걸린 시간만큼은 늦게
// 적힌다(같은 방송에서 0.41초).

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
 * 쓸 원점(`{zero, at, skew}`)을 고른다. 기억한 것(`remembered`)이 같은 시간축이고 오래되지 않았으면
 * 그대로, 아니면 새로 잰 것(`fresh`)을 `now`(ms) 시각으로 적어 돌려준다. 둘 다 없으면 null.
 *
 * 새로 잰 것에는 `skew` 가 없다 — 부르는 쪽이 `measureSkew` 로 잰 값을 채워야 쓸 수 있다.
 * 기억한 것에 `skew` 가 없으면 서버 시계로 적던 예전 판의 기록이다. 버리고 다시 잰다.
 */
export function steadyZero(fresh, remembered, now) {
  const kept = Number.isFinite(remembered?.zero) && Number.isFinite(remembered?.skew) ? remembered : null;
  if (!Number.isFinite(fresh)) return kept;
  if (kept && Math.abs(fresh - kept.zero) <= RESTART_GAP && now - (kept.at || 0) < MAX_AGE_MS) return kept;
  return { zero: fresh, at: now };
}

// 서버에 시각을 몇 번, 얼마나 띄워 물을지(ms). 답은 초 단위라 한 번 물어서는 1초 넓이로밖에 모른다.
// 1초에 걸쳐 흩어 물으면 그 간격만큼 좁아진다(실측: 네 번에 2.76~3.08초, NTP 로 잰 값 2.96초).
const SKEW_TRIES = 6;
const SKEW_GAP_MS = 170;

/**
 * 이 컴퓨터 시계가 서버보다 얼마나 빠른지(초). 느리면 음수, 모르면 null.
 *
 * `samples` 는 `{sent, got, server}` 다: 묻고 답을 받은 때(이 컴퓨터 시계, 초)와 답에 적힌 서버
 * 시각(초 단위로 버린 값). 서버가 시각을 적은 순간은 묻고 받은 사이이고, 버려진 소수점은 1초가
 * 안 된다. 그래서 답 하나가 차이를 `sent − server − 1` 과 `got − server` 사이로 묶고, 여럿이
 * 겹치는 자리의 가운데가 답이다. 재는 사이 시계가 고쳐져 겹치는 자리가 없으면 모르는 것으로 친다.
 */
export function skewOf(samples) {
  const low = Math.max(...samples.map(({ sent, server }) => sent - server - 1));
  const high = Math.min(...samples.map(({ got, server }) => got - server));
  return Number.isFinite(low + high) && low <= high ? (low + high) / 2 : null;
}

/** 서버 시각(유닉스 초)을 주는 `ask` 를 여러 번 불러 `skewOf` 를 구한다. 답을 못 받으면 null. */
export async function measureSkew(ask) {
  const samples = [];
  for (let at = 0; at < SKEW_TRIES; at += 1) {
    if (at) await new Promise((done) => setTimeout(done, SKEW_GAP_MS));
    const sent = Date.now() / 1000;
    const server = await ask().catch(() => null);
    if (Number.isFinite(server)) samples.push({ sent, got: Date.now() / 1000, server });
  }
  return skewOf(samples);
}

/**
 * 방송 시각으로 옮길 재료(`{zero, offset}`). 라이브가 아니거나 원점(`kept`)을 아직 모르면 null.
 *
 * 페이지를 연 직후 몇 초는 플레이어가 라이브라는 표시(`ingestionTime`)를 비워 둔다. 그래도
 * 전에 이 방송의 원점을 기억해 뒀으면 offset 만으로 바로 방송 시각을 적을 수 있다.
 */
export function clockOf(progress, kept) {
  if (!progress || !Number.isFinite(kept?.zero) || !Number.isFinite(kept?.skew)) return null;
  if (!(progress.ingestion > 0 || progress.live || progress.offset !== 0)) return null;
  return { zero: kept.zero + kept.skew, offset: progress.offset };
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

// 칸은 시각을 1/100초로 **반올림해** 적는다(`showWall`, 일반 영상은 content.js 의 `showClock`).
// 그래서 칸에 `59.99` 로 보이는 장은 59.985 부터 59.995 바로 앞까지 어디서든 시작할 수 있다.
const SHOWN_HALF = 0.005;
// 겨누는 자리를 반올림 경계에서 이만큼 안쪽으로 둔다. 시각 계산 오차(방송 시각 18억 초를 오가도
// 1µs 미만, 브라우저는 µs 단위로 옮긴다)보다 넉넉히 커야 하고, 작을수록 좋다 — 장이 경계의 이
// 안쪽에서 시작하면 앞 장에 닿는다(60fps 에서 1700번에 한 번꼴).
export const INSIDE = 1e-5;

/**
 * 사람이 적은 시각(`text`, 읽은 값 `seconds`)으로 옮길 자리를 정한다.
 *
 * 칸에 보이는 숫자를 그대로 다시 적으면 그 장으로 돌아가야 한다. 그런데 그 숫자는 반올림한
 * 값이라 장이 시작하는 시각보다 조금 이를 수 있고(장 시작 59.9933 → `59.99`), 그 자리로
 * 옮기면 바로 앞 장이 뜬다(실측: `16:39:59.99` 를 적었더니 `16:39:59.96`).
 *
 * 그래서 소수점 둘째 자리까지 적었으면 "그렇게 적히는 장"으로 본다 — 반올림해 그 숫자가 되는
 * 범위의 끝 바로 앞으로 겨눈다. 그런 장이 있으면 거기에 닿고, 없으면 적은 시각을 담은 장에
 * 닿는다(그 범위 안에 장의 경계가 없으니 같은 장이다). 셋째 자리부터 적었으면 정확한 시각을
 * 뜻한 것으로 보고 그대로 둔다.
 */
export function aimTyped(seconds, text) {
  if (!Number.isFinite(seconds)) return seconds;
  const decimals = (String(text).trim().split(".")[1] || "").length;
  return decimals > 2 ? seconds : seconds + SHOWN_HALF - INSIDE;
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
