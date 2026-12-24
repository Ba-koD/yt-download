// 일반 영상과 라이브 모두 유튜브에서 재생하는 영상의 경과 시간을 쓴다.
// 긴 라이브의 offset 은 구간 저장과 조각 찾기에서만 다룬다.

/** 재생 위치나 길이를 분:초 또는 시:분:초로 적는다. 24시간이 넘어도 시간 수를 그대로 쓴다. */
export function showClock(seconds, decimals = 0) {
  // 반올림은 쪼개기 전에 한 번만 한다. 59.996초가 59.100으로 적히는 일을 막는다.
  const step = 10 ** decimals;
  const ticks = Math.round(Math.max(0, Number(seconds) || 0) * step);
  const whole = Math.floor(ticks / step);
  const h = Math.floor(whole / 3600);
  const m = String(Math.floor((whole % 3600) / 60)).padStart(2, "0");
  const s = String(whole % 60).padStart(2, "0");
  const clock = h ? `${h}:${m}:${s}` : `${m}:${s}`;
  if (decimals <= 0) return clock;
  return `${clock}.${String(ticks % step).padStart(decimals, "0")}`;
}

/**
 * 직접 적은 경과 시간(1:02:03.5, 1:03.16, 63.16)을 옮겨 갈 재생 위치로 읽는다.
 *
 * 칸의 숫자는 1/100초로 반올림한다. 59.9933초에 시작하는 장은 59.99로 보이지만
 * 그대로 59.99초로 옮기면 바로 앞 장이 뜬다. 소수점 둘째 자리까지 적었으면 그 숫자로
 * 반올림되는 구간의 끝보다 10µs 앞을 겨눈다. 셋째 자리부터는 적은 값 그대로 쓴다.
 */
export function readTime(text) {
  const parts = String(text).trim().split(":");
  if (parts.length > 3 || parts.some((part) => !part.trim())) return null;
  const numbers = parts.map(Number);
  if (numbers.some((part) => !Number.isFinite(part) || part < 0)) return null;
  const seconds = numbers.reduce((total, part) => total * 60 + part, 0);
  if (!Number.isFinite(seconds)) return null;
  const decimals = (parts.at(-1).split(".")[1] || "").length;
  return decimals > 2 ? seconds : seconds + 0.005 - 1e-5;
}
