// 로그인 브라우저와 도구 상태.

import { api } from "./api.js";
import { hasChosenBrowser } from "./settings.js";
import { el } from "./state.js";
import { browserLabel, setMessage } from "./ui.js";

export async function closeSelectedBrowser() {
  const browser = el.cookieBrowser.value;
  if (!browser || browser === "none") {
    setMessage("종료할 브라우저를 먼저 고르세요.", true);
    return;
  }

  try {
    setMessage(`브라우저(${browserLabel(browser)})를 종료하는 중…`);
    const result = await api("/api/close-browser", {
      method: "POST",
      body: JSON.stringify({ cookies_browser: browser }),
    });
    setMessage(`브라우저(${browserLabel(result.browser)})를 종료했습니다. 다시 불러오거나 받아 보세요.`);
  } catch (error) {
    setMessage(error.message, true);
  }
}

export async function openAppLoginBrowser() {
  const browser = el.cookieBrowser.value;
  if (!browser || browser === "none") {
    setMessage("로그인할 브라우저(Chrome, Edge, Brave 등)를 먼저 고르세요.", true);
    return;
  }
  if (browser === "firefox") {
    setMessage("앱 로그인은 Chromium 계열 브라우저만 됩니다. Firefox 는 고급 설정의 쿠키 파일을 쓰세요.", true);
    return;
  }

  try {
    setMessage(`${browserLabel(browser)} 로그인 창을 여는 중…`);
    await api("/api/app-login", {
      method: "POST",
      body: JSON.stringify({ cookies_browser: browser }),
    });
    setMessage("열린 창에서 YouTube 에 로그인한 뒤, 앱으로 돌아와 '로그인 적용'을 누르세요.");
  } catch (error) {
    setMessage(error.message, true);
  }
}

export async function applyAppLogin() {
  const browser = el.cookieBrowser.value;
  if (!browser || browser === "none") {
    setMessage("로그인할 브라우저를 먼저 고르세요.", true);
    return;
  }

  try {
    setMessage("로그인을 저장하는 중…");
    const result = await api("/api/export-login", {
      method: "POST",
      body: JSON.stringify({ cookies_browser: browser }),
    });
    el.cookiesFile.value = result.cookies_file;
    // 손으로 고쳤을 때와 같은 길로 알린다: 설정 저장, 로그인 표시, 내 영상 안내가 함께 바뀐다.
    el.cookiesFile.dispatchEvent(new Event("change"));
    if (!result.auth_cookie_count) {
      setMessage("쿠키 파일은 저장됐지만 Google 인증 쿠키를 찾지 못했습니다. 열린 창에서 로그인을 다시 확인하세요.", true);
      return;
    }
    // 구글에만 로그인하고 유튜브를 한 번도 열지 않으면 youtube.com 쪽 세션 쿠키가 없다.
    // 이 상태로는 내 영상 목록도, 비공개 영상도 불러오지 못한다.
    if (!result.youtube_session_cookie_count) {
      setMessage(
        "Google 로그인은 확인됐지만 YouTube 세션 쿠키가 없습니다. 열린 창에서 youtube.com 에 접속해 내 계정으로 보이는지 확인한 뒤 다시 적용하세요.",
        true,
      );
      return;
    }
    setMessage(
      `로그인을 저장했습니다. 쿠키 ${result.cookie_count}개, YouTube 세션 쿠키 ${result.youtube_session_cookie_count}개.`,
    );
  } catch (error) {
    setMessage(error.message, true);
  }
}

export async function refreshHealth() {
  try {
    const health = await api("/api/health");
    if (el.appVersion && health.version) el.appVersion.textContent = `v${health.version}`;
    renderTools([
      ["yt-dlp", health.yt_dlp, health.yt_dlp_update],
      ["ffmpeg", health.ffmpeg],
    ]);
    if (!el.outputDir.value) el.outputDir.value = health.default_output_dir;
    applyDefaultBrowser(health.default_browser);
    if (!health.yt_dlp.available) {
      setMessage("yt-dlp 를 찾지 못했습니다. 로그인 탭의 고급 설정에서 경로를 넣거나 내장 도구를 확인하세요.", true);
    }
  } catch (error) {
    if (el.toolStatus) {
      el.toolStatus.className = "status-pill bad";
      el.toolStatus.textContent = "도구 확인 실패";
      el.toolStatus.title = error.message;
    }
    setMessage(error.message, true);
  }
}

/**
 * 도구 상태는 알약 하나로 줄인다. 평소에는 "도구 준비됨"이면 충분하고,
 * 버전과 경로는 마우스를 올리면 보인다. 빠진 도구가 있을 때만 이름을 크게 적는다.
 * 세 번째 칸 update 는 yt-dlp 를 새것으로 바꾸는 일의 결과다(서버 tool_update). 확인 중이거나
 * 이번에 새로 받았을 때만 알약 글자에 덧붙이고, 결과 메모는 마우스를 올렸을 때 보인다.
 */
export function renderTools(tools) {
  if (!el.toolStatus) return;
  const missing = tools.filter(([, status]) => !status?.available).map(([name]) => name);
  const flags = tools
    .map(([name, , update]) => (update?.checking ? `${name} 새 버전 확인 중` : update?.updated ? `${name} 새로 받음` : ""))
    .filter(Boolean);
  el.toolStatus.classList.toggle("ok", missing.length === 0);
  el.toolStatus.classList.toggle("bad", missing.length > 0);
  const text = missing.length ? `${missing.join("·")} 없음` : "도구 준비됨";
  el.toolStatus.textContent = [text, ...flags].join(" · ");
  el.toolStatus.title = tools
    .map(([name, status, update]) => {
      const head = status?.available ? `${name} ${shortVersion(status.version)}` : `${name} 없음`;
      return [head, status?.path, status?.error, update?.note].filter(Boolean).join("\n  ");
    })
    .join("\n");
}

/** 로그인 탭 맨 위의 한 줄과 탭의 점. 쿠키 파일이 있으면 로그인한 것으로 본다. */
export function renderLoginState() {
  const file = el.cookiesFile?.value.trim();
  const direct = el.useBrowserCookies?.checked;
  const signedIn = Boolean(file || direct);
  if (el.loginDot) el.loginDot.hidden = !signedIn;
  if (!el.loginState) return;
  el.loginState.classList.toggle("ok", signedIn);
  if (direct) {
    el.loginState.textContent = `${browserLabel(el.cookieBrowser.value)} 의 쿠키를 직접 읽습니다.`;
  } else if (file) {
    el.loginState.textContent = "로그인되어 있습니다. 비공개 영상과 내 영상 목록을 쓸 수 있습니다.";
  } else {
    el.loginState.textContent = "아직 로그인하지 않았습니다. 공개 영상은 로그인 없이 받을 수 있습니다.";
  }
}

// 처음 켰을 때 브라우저 칸을 이 컴퓨터의 기본 브라우저로 채워준다.
// 한 번이라도 직접 고른 적이 있으면 건드리지 않는다.
function applyDefaultBrowser(name) {
  if (!name || hasChosenBrowser()) return;
  const option = [...el.cookieBrowser.options].find((item) => item.value === name);
  if (!option) return;
  el.cookieBrowser.value = name;
  option.textContent = `${option.textContent} (기본)`;
}

// 버전 문자열이 길어서(ffmpeg는 "ffmpeg version N-125881-g946272b79a-20260801 Copyright…"
// 처럼 빌드 정보까지 붙는다) 알아볼 수 있는 짧은 조각만 남긴다.
function shortVersion(version) {
  if (!version) return "OK";
  const text = String(version).trim();
  const token = text.replace(/^\S+\s+version\s+/i, "").split(/\s+/)[0] || text;
  const semver = token.match(/^\d+(\.\d+)+/);
  if (semver) return semver[0];
  // 정식 릴리스가 아닌 빌드(N-125881-g946272…)는 빌드 번호까지만 보여준다.
  if (token.startsWith("N-")) return token.split("-").slice(0, 2).join("-");
  return token.slice(0, 14);
}
