// 시작점: 이벤트를 연결하고 첫 화면을 준비한다.

import { rememberTokenFromUrl } from "./api.js";
import { cancelCurrentJob, openConsoleWindow, resetJobUi, startDownload, syncDownloadButton } from "./jobs.js";
import { bindLibraryFilters, loadLibrary, renderLibrary } from "./library.js";
import {
  applyAppLogin,
  closeSelectedBrowser,
  openAppLoginBrowser,
  refreshHealth,
  renderLoginState,
} from "./login.js";
import {
  markFromPlayer,
  playSelectedSegment,
  syncPlayheadFromPlayer,
  togglePlayPause,
} from "./player.js";
import { restoreSettings, saveSettings } from "./settings.js";
import { el, state } from "./state.js";
import { bindTimeline, fitViewToSelection, nudgeTime, resetView, setRangeValues, updateFromText, zoomBy } from "./timeline.js";
import { selectSideTab } from "./ui.js";
import { bindUpdate, checkUpdate, watchToolUpdate } from "./update.js";
import { loadMetadata, watchUrlInput } from "./video.js";

// 유튜브 iframe API가 준비되면 부르는 전역 콜백(플레이어는 필요할 때 만든다).
window.onYouTubeIframeAPIReady = () => {};

export function boot() {
  // 첫 API 호출 전에 주소의 접근 토큰부터 챙긴다(브라우저 모드).
  rememberTokenFromUrl();
  bindEvents();
  refreshHealth();
  restoreSettings();
  syncMediaMode();
  renderLoginState();
  renderLibrary();
  selectSideTab(state.sideTab);
  setRangeValues(0, state.duration);
  resetView();
  // 영상이 오기 전에는 임시 길이(100초)로 만든 값을 보여주지 않는다.
  el.startInput.value = "";
  el.endInput.value = "";
  el.selectionDuration.textContent = "--:--:--";
  resetJobUi();
  syncDownloadButton();
  // 새 버전이 있는지는 조용히 본다. 인터넷이 없어도 앱은 그대로 쓸 수 있어야 한다.
  checkUpdate({ quiet: true });
  watchToolUpdate();
  setInterval(syncPlayheadFromPlayer, 500);
}

export function bindEvents() {
  el.loadButton.addEventListener("click", loadMetadata);
  el.urlInput.addEventListener("keydown", (event) => {
    if (event.key === "Enter") loadMetadata();
  });
  watchUrlInput();
  el.openLoginButton.addEventListener("click", openAppLoginBrowser);
  el.applyLoginButton.addEventListener("click", applyAppLogin);
  el.closeBrowserButton.addEventListener("click", closeSelectedBrowser);
  bindTimeline();
  el.startInput.addEventListener("change", () => updateFromText("start"));
  el.endInput.addEventListener("change", () => updateFromText("end"));
  el.playSegmentButton.addEventListener("click", playSelectedSegment);
  el.playPauseButton.addEventListener("click", togglePlayPause);
  el.markStartButton.addEventListener("click", () => markFromPlayer("start"));
  el.markEndButton.addEventListener("click", () => markFromPlayer("end"));
  el.nudgeStartBack.addEventListener("click", () => nudgeTime("start", -1));
  el.nudgeStartForward.addEventListener("click", () => nudgeTime("start", 1));
  el.nudgeEndBack.addEventListener("click", () => nudgeTime("end", -1));
  el.nudgeEndForward.addEventListener("click", () => nudgeTime("end", 1));
  el.downloadButton.addEventListener("click", startDownload);
  el.cancelButton.addEventListener("click", cancelCurrentJob);
  el.openConsoleButton.addEventListener("click", openConsoleWindow);
  el.jobConsoleButton.addEventListener("click", openConsoleWindow);
  bindUpdate();
  el.loadLibraryButton.addEventListener("click", loadLibrary);
  bindLibraryFilters();
  el.zoomInButton.addEventListener("click", () => zoomBy(0.55));
  el.zoomOutButton.addEventListener("click", () => zoomBy(1.8));
  el.fitSelectionButton.addEventListener("click", fitViewToSelection);
  el.viewAllButton.addEventListener("click", () => {
    resetView();
  });

  for (const tab of el.libraryTabs) {
    tab.addEventListener("click", () => {
      state.libraryTab = tab.dataset.libraryTab;
      renderLibrary();
    });
  }

  for (const tab of el.sideTabs) {
    tab.addEventListener("click", () => selectSideTab(tab.dataset.sideTab));
  }

  // "받을 것" 단추는 숨은 select 의 값을 바꾸고 change 를 알린다. 저장과 요청은 select 를 읽는다.
  for (const button of el.mediaSegments) {
    button.addEventListener("click", () => {
      if (el.mediaMode.value === button.dataset.media) return;
      el.mediaMode.value = button.dataset.media;
      el.mediaMode.dispatchEvent(new Event("change"));
    });
  }

  for (const item of [
    el.cookieBrowser,
    el.cookiesFile,
    el.outputDir,
    el.ytDlpPath,
    el.formatMode,
    el.qualityMode,
    el.mediaMode,
    el.accurateCut,
    el.liveFromStart,
  ]) {
    item.addEventListener("change", saveSettings);
  }
  el.mediaMode.addEventListener("change", syncMediaMode);
  el.liveFromStart.addEventListener("change", syncDownloadButton);
  for (const item of [el.cookiesFile, el.useBrowserCookies, el.cookieBrowser]) {
    item.addEventListener("change", () => {
      renderLoginState();
      renderLibrary();
    });
  }
}

// 출력 모드에 따라 화질 선택을 잠그고, 어떤 파일이 만들어지는지 알려준다.
function syncMediaMode() {
  const mode = el.mediaMode.value;
  for (const button of el.mediaSegments) {
    button.setAttribute("aria-checked", String(button.dataset.media === mode));
  }
  el.qualityMode.disabled = mode === "audio";
  const hints = {
    video_only: "소리 없는 영상 파일 하나를 저장합니다.",
    audio: "소리 파일(m4a) 하나를 저장합니다. 화질은 쓰지 않습니다.",
  };
  el.mediaModeHint.textContent = hints[mode] || "";
  el.mediaModeHint.hidden = !hints[mode];
}

boot();
