// 앱 업데이트. 확인 → 받기 → 다시 켜기, 세 걸음을 단추 하나로 밟는다.
//
// 서버가 실제 일을 한다(릴리스 조회, SHA256 대조, 실행 파일 바꿔 끼우기).
// 여기서는 지금 어느 걸음에 있는지만 보여준다.

import { api } from "./api.js";
import { refreshHealth } from "./login.js";
import { el } from "./state.js";

// 지금 어느 걸음인지. "idle" | "ready"(받을 것이 있음) | "restart"(바꿔 끼움)
let step = "idle";

function show(note, { bad = false } = {}) {
  if (!el.updateStatus) return;
  el.updateStatus.hidden = !note;
  el.updateStatus.textContent = note || "";
  el.updateStatus.classList.toggle("bad", bad);
}

function label(text, { busy = false, highlight = false } = {}) {
  if (!el.updateButton) return;
  el.updateButton.textContent = text;
  el.updateButton.disabled = busy;
  el.updateButton.classList.toggle("update-ready", highlight);
}

// 알약은 할 말이 있을 때만 띄운다. 최신이라는 소식은 버전 표기와 겹치므로
// 직접 눌러서 확인했을 때만 잠깐 보여 주고 거둔다. 늘 보고 싶으면 단추 위에 마우스를 올린다.
let hideTimer = null;

function apply(status, { quiet = false } = {}) {
  clearTimeout(hideTimer);
  if (el.updateButton) el.updateButton.title = status.note || "";
  if (status.restart) {
    step = "restart";
    label("다시 켜서 적용", { highlight: true });
    show(status.note);
  } else if (status.available) {
    step = "ready";
    label(`v${status.latest} 업데이트`, { highlight: true });
    show("");
  } else {
    step = "idle";
    label("업데이트 확인");
    show(quiet ? "" : status.note);
    if (!quiet) hideTimer = setTimeout(() => show(""), 4000);
  }
}

/**
 * 새 버전이 있는지 본다.
 *
 * 시작할 때는 조용히 본다. 인터넷이 없거나 저장소가 비공개면 실패하는데,
 * 그건 사용자가 뭘 잘못한 게 아니라서 화면에 붉은 글씨를 띄울 일이 아니다.
 */
export async function checkUpdate({ quiet = false } = {}) {
  if (!el.updateButton) return;
  label("확인 중…", { busy: true });
  try {
    apply(await api("/api/update/check", { method: "POST" }), { quiet });
  } catch (error) {
    step = "idle";
    label("업데이트 확인");
    if (quiet) show("");
    else show(error.message, { bad: true });
  }
}

async function download() {
  label("업데이트 받는 중…", { busy: true });
  show("내려받아 검사하는 중입니다. 다 받은 뒤에 바꿔 끼웁니다");
  try {
    apply(await api("/api/update/apply", { method: "POST" }));
  } catch (error) {
    // 여기서 실패해도 쓰던 실행 파일은 그대로다. 다시 눌러보면 된다.
    step = "ready";
    label("업데이트 다시 시도", { highlight: true });
    show(error.message, { bad: true });
  }
}

async function restart() {
  label("다시 켜는 중…", { busy: true });
  show("새 버전으로 다시 켭니다");
  try {
    await api("/api/update/restart", { method: "POST" });
  } catch (error) {
    label("다시 켜서 적용", { highlight: true });
    show(`${error.message} · 앱을 직접 껐다 켜면 새 버전이 뜹니다`, { bad: true });
  }
}

export function bindUpdate() {
  if (!el.updateButton) return;
  el.updateButton.addEventListener("click", () => {
    if (step === "ready") return download();
    if (step === "restart") return restart();
    return checkUpdate();
  });
}

/**
 * yt-dlp 새것을 기다렸다가 도구 표시를 다시 그린다.
 *
 * 확인은 앱이 켜질 때 서버가 이미 걸어 두었다(유튜브가 바뀌면 묵은 yt-dlp 로는 받기가 통째로
 * 막힌다). 여기서는 그 답을 기다릴 뿐이다. 실패해도 쓰던 yt-dlp 로 계속 되므로, 이유는 표시에
 * 마우스를 올렸을 때만 보인다.
 */
export async function watchToolUpdate() {
  try {
    await api("/api/tools/update", { method: "POST" });
  } catch {
    // 답을 못 받아도 표시는 아래에서 지금 상태로 다시 그린다.
  }
  await refreshHealth();
}
