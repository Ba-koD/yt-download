// 받기 시작과 진행 상황 표시.

import { api, apiToken, baseRequest } from "./api.js";
import { clamp, formatClock, formatSpan } from "./format.js";
import { syncLiveDuration } from "./player.js";
import { saveSettings } from "./settings.js";
import { el, state } from "./state.js";
import { selectedCoversWholeVideo } from "./timeline.js";
import { requestNotificationPermission, setMessage, showSystemNotification, showToast } from "./ui.js";
import { isActiveLiveMetadata } from "./video.js";

export async function startDownload() {
  const url = el.urlInput.value.trim();
  if (!url) {
    setMessage("영상 주소를 먼저 넣으세요.", true);
    return;
  }

  saveSettings();
  requestNotificationPermission();
  syncLiveDuration();
  resetJobUi();
  state.jobStarting = true;
  syncDownloadButton();
  showJobCard("시작", "작업을 만드는 중…");
  setMessage("");

  try {
    const start = state.range.start;
    const end = state.range.end;
    const wholeVideo = selectedCoversWholeVideo(start, end);
    const payload = baseRequest({
      url,
      start_seconds: !wholeVideo && Number.isFinite(start) ? start : null,
      end_seconds: !wholeVideo && Number.isFinite(end) ? end : null,
      live_from_start: el.liveFromStart.checked,
      is_live: isActiveLiveMetadata(),
      output_dir: el.outputDir.value.trim() || null,
      format_mode: el.formatMode.value,
      media_mode: el.mediaMode.value,
      max_height: Number(el.qualityMode.value) || null,
      accurate_cut: el.accurateCut.checked,
    });
    const data = await api("/api/download", {
      method: "POST",
      body: JSON.stringify(payload),
    });
    state.jobStarting = false;
    pollJob(data.job_id);
  } catch (error) {
    state.jobStarting = false;
    resetJobUi();
    syncDownloadButton();
    setMessage(error.message, true);
    showToast("받기를 시작하지 못했습니다", error.message, true);
  }
}

/**
 * 받기 버튼의 글자와 눌림 여부를 지금 상태에 맞춘다.
 *
 * 무엇을 받게 되는지(구간·전체·라이브 녹화)를 버튼에 그대로 적어 둔다.
 * 누르기 전에 "이 구간이 맞나"를 한 번 더 볼 수 있게.
 */
export function syncDownloadButton() {
  if (!el.downloadButton || !el.downloadLabel || !el.downloadSub) return;
  const busy = Boolean(state.jobId || state.jobStarting);
  const ready = Boolean(state.metadata);
  el.downloadButton.disabled = busy || !ready;

  if (busy) {
    setDownloadText("받는 중…", "");
    return;
  }
  if (!ready) {
    setDownloadText("영상을 먼저 불러오세요", "");
    return;
  }

  const { start, end } = state.range;
  if (selectedCoversWholeVideo(start, end)) {
    if (isActiveLiveMetadata()) {
      const from = el.liveFromStart?.checked ? "방송 처음부터" : "지금부터";
      setDownloadText("라이브 녹화 시작", `${from} · 중지하면 저장`);
      return;
    }
    setDownloadText("전체 받기", `처음부터 끝까지 · ${formatSpan(end - start)}`);
    return;
  }
  setDownloadText("구간 받기", `${formatClock(start)} → ${formatClock(end)} (${formatSpan(end - start)})`);
}

function setDownloadText(label, sub) {
  el.downloadLabel.textContent = label;
  el.downloadSub.textContent = sub;
}

// 로그는 앱 창을 좁히지 않도록 별도 창에서 본다. 브라우저 모드에서는 새 탭으로 연다.
export function openConsoleWindow() {
  if (window.ipc && typeof window.ipc.postMessage === "function") {
    window.ipc.postMessage("open-console");
    return;
  }
  // 콘솔 창은 세션 저장소를 공유하지 않으므로 토큰을 주소로 넘긴다.
  const token = apiToken();
  const query = token ? `?token=${encodeURIComponent(token)}` : "";
  window.open(`/console${query}`, "yt-download-console", "width=820,height=560");
}

export async function cancelCurrentJob() {
  if (!state.jobId) return;
  el.cancelButton.disabled = true;
  try {
    await api(`/api/jobs/${encodeURIComponent(state.jobId)}/cancel`, { method: "POST" });
    setMessage("중지했습니다. 받은 부분을 정리하는 중입니다.");
  } catch (error) {
    setMessage(error.message, true);
    el.cancelButton.disabled = false;
  }
}

export function pollJob(jobId) {
  clearInterval(state.jobTimer);
  state.jobId = jobId;
  el.cancelButton.hidden = false;
  el.cancelButton.disabled = false;
  syncDownloadButton();
  const finish = () => {
    clearInterval(state.jobTimer);
    el.cancelButton.hidden = true;
    state.jobId = null;
    document.title = "yt-download";
    syncDownloadButton();
  };
  const tick = async () => {
    try {
      const job = await api(`/api/jobs/${encodeURIComponent(jobId)}`);
      renderJob(job);
      if (job.state !== "running") {
        finish();
        if (!state.notifiedJobs.has(job.id)) {
          state.notifiedJobs.add(job.id);
          const ok = job.state === "done";
          const title = ok ? "받기 완료" : "받기 실패";
          const body = ok && job.output_path ? job.output_path : failureReason(job);
          showToast(title, body, !ok);
          showSystemNotification(title, body);
        }
      }
    } catch (error) {
      finish();
      setMessage(error.message, true);
      showToast("진행 상황을 확인하지 못했습니다", error.message, true);
    }
  };
  tick();
  state.jobTimer = setInterval(tick, 1000);
}

export function renderJob(job) {
  const progress = Number.isFinite(job.progress) ? clamp(job.progress, 0, 100) : job.state === "done" ? 100 : 0;
  showJobCard(renderState(job.state), "");
  el.jobState.dataset.state = job.state;
  if (el.jobCard) el.jobCard.dataset.state = job.state;
  el.miniJobPercent.textContent = `${Math.round(progress)}%`;
  el.miniJobProgressBar.style.width = `${progress}%`;

  // 진행 줄에는 숫자(속도·남은 시간)만, 아래 알림 줄에는 문장만 둔다. 같은 말을 두 번 하지 않는다.
  const details = [];
  if (looksLikeSpeed(job.speed)) details.push(job.speed);
  if (job.eta) details.push(`남은 시간 ${job.eta}`);
  el.miniJobDetails.textContent = details.join(" · ");

  let message = job.message;
  if (job.output_path) message = `저장했습니다: ${job.output_path}`;
  else if (job.state === "failed") message = `받지 못했습니다. ${failureReason(job)}`;
  setMessage(message, job.state === "failed");
  if (job.state === "running") {
    document.title = `${Math.round(progress)}% · yt-download`;
  }
}

// 서버의 속도 칸에는 가끔 속도가 아닌 글자가 섞여 온다(" at " 이 든 제목 등).
// 숫자 단위로 끝나는 것만 속도로 보여준다.
function looksLikeSpeed(value) {
  return typeof value === "string" && /^[\d.,]+\s*[KMG]?i?B\/s$|^[\d.]+x$/i.test(value.trim());
}

// 서버가 사정을 적어 준 실패(한국어 안내)는 그대로 쓴다. 그런데 "yt-dlp exited with status 1"
// 같은 종료 코드만 왔으면, 그 앞의 마지막 ERROR 줄이 실제 이유다.
export function failureReason(job) {
  const message = String(job.message || "");
  if (message && !/exited with (status|code)/i.test(message)) return message;
  const lines = Array.isArray(job.log) ? job.log : [];
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const match = /^ERROR:\s*(.+)$/.exec(String(lines[i]).trim());
    if (match && !/exited with (status|code)/i.test(match[1])) return match[1];
  }
  return message;
}

function showJobCard(stateLabel, details) {
  if (el.jobCard) el.jobCard.hidden = false;
  if (el.jobConsoleButton) el.jobConsoleButton.hidden = false;
  el.jobState.textContent = stateLabel;
  if (details) el.miniJobDetails.textContent = details;
}

// 받은 적이 없으면 진행 칸을 아예 숨긴다. "대기 0%"는 아무것도 알려주지 않는다.
export function resetJobUi() {
  if (el.jobCard) {
    el.jobCard.hidden = true;
    el.jobCard.dataset.state = "idle";
  }
  if (el.jobConsoleButton) el.jobConsoleButton.hidden = true;
  el.jobState.textContent = "대기";
  el.jobState.dataset.state = "idle";
  el.miniJobPercent.textContent = "0%";
  el.miniJobDetails.textContent = "";
  el.miniJobProgressBar.style.width = "0%";
}

export function renderState(value) {
  if (value === "running") return "받는 중";
  if (value === "done") return "완료";
  if (value === "failed") return "실패";
  return value;
}
