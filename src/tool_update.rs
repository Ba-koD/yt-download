//! yt-dlp 를 앱 릴리스 없이 새것으로 바꾼다.
//!
//! 유튜브는 몇 주마다 재생기를 바꾸고 yt-dlp 가 그때마다 따라 고친다. 앱에 담겨 온 yt-dlp 는
//! 앱을 만든 날에 멈춰 있어서, 2026-12 에는 다섯 달 묵은 것(2026.07.04)으로 받기가 전부
//! 403 으로 막혔다. 앱 새 버전을 기다리지 않도록 앱이 직접 yt-dlp 를 받는다.
//!
//! - 앱이 켜지면 뒤에서 한 번, 깃허브의 yt-dlp 최신 릴리스를 본다.
//! - 지금 쓰는 것보다 새것이면 받아서 릴리스의 `SHA2-256SUMS` 와 대조하고, 한 번 돌려
//!   버전이 맞게 나오는지까지 본 뒤에야 쓸 자리에 놓는다.
//! - 받은 것은 버전마다 따로 둔다(`tools/yt-dlp/<대상>/<버전>/`). 임시 폴더에 다 준비하고
//!   이름을 한 번에 바꿔 놓으므로, 반쯤 쓰인 파일을 집어 쓰는 순간이 없다. 받는 중인 작업의
//!   옛 yt-dlp 는 자기 파일을 그대로 쥐고 끝까지 간다(윈도우는 돌고 있는 실행 파일을 덮어쓰지
//!   못한다). 옛 폴더는 확인을 마친 뒤 치우고, 아직 돌고 있으면 다음 확인으로 미룬다.
//! - 인터넷이 없거나 확인이 실패하면 아무것도 바꾸지 않는다. 받아 둔 것이 있으면 그것을,
//!   없으면 앱에 담겨 온 것을 그대로 쓴다.
//! - 앱을 새 버전으로 바꿔서 담겨 온 것이 받아 둔 것보다 새것이 되면 담겨 온 것을 쓴다.

use std::{
    fs,
    path::{Path, PathBuf},
    process::{Command, Stdio},
    time::{Duration, Instant, SystemTime},
};

use anyhow::{anyhow, bail, Context, Result};
use serde::Serialize;
use yt_download_update as update;

use crate::tools::{base_tool_path, build_target, set_executable, tool_filename, tools_root};

/// yt-dlp 릴리스가 올라오는 저장소.
const REPO: &str = "yt-dlp/yt-dlp";

/// yt-dlp 릴리스에 함께 올라오는 체크섬 목록.
const CHECKSUMS: &str = "SHA2-256SUMS";

/// 확인한 결과를 이만큼은 그대로 믿는다. 화면을 새로 고칠 때마다 깃허브를 두드리지 않는다.
const FRESH: Duration = Duration::from_secs(6 * 60 * 60);

/// 실패한 결과는 짧게만 믿는다. 인터넷이 돌아오면 곧 다시 볼 수 있어야 한다.
const FRESH_AFTER_FAILURE: Duration = Duration::from_secs(2 * 60);

/// 받는 중인 임시 폴더 이름 앞머리. 버전 폴더와 헷갈리지 않게 점으로 시작한다.
const STAGING_PREFIX: &str = ".staging-";

#[derive(Debug, Clone, Serialize)]
pub(crate) struct ToolUpdateStatus {
    /// 아직 확인하는 중이다(답이 없다).
    pub(crate) checking: bool,
    /// 이번 확인에서 새로 받아 바꿨다.
    pub(crate) updated: bool,
    /// 확인하지 못했다(인터넷이 없거나 깃허브가 거절했거나 받은 것이 틀렸다).
    /// 이때는 쓰던 것을 그대로 쓴다.
    pub(crate) failed: bool,
    /// 지금 쓰는 yt-dlp 버전.
    pub(crate) current: Option<String>,
    /// 릴리스에 올라온 최신 버전.
    pub(crate) latest: Option<String>,
    pub(crate) note: String,
}

impl ToolUpdateStatus {
    fn checking() -> Self {
        ToolUpdateStatus {
            checking: true,
            updated: false,
            failed: false,
            current: None,
            latest: None,
            note: "새 yt-dlp 가 있는지 보는 중입니다".into(),
        }
    }
}

/// 마지막 확인 결과와 그 시각. 잠겨 있으면 확인하는 중이다.
static LAST: tokio::sync::Mutex<Option<(Instant, ToolUpdateStatus)>> =
    tokio::sync::Mutex::const_new(None);

/// 앱에 담겨 온 yt-dlp 의 버전. 확인할 때 재서 적어 둔다(받아 둔 것과 견주는 기준).
static BASE_VERSION: std::sync::Mutex<Option<String>> = std::sync::Mutex::new(None);

/// 앱이 켜질 때 뒤에서 확인을 건다. 기다리지 않는다.
pub(crate) fn spawn_check(handle: &tokio::runtime::Handle) {
    handle.spawn(async {
        let status = ensure_checked().await;
        eprintln!("yt-dlp update: {}", status.note);
    });
}

/// 확인해서 필요하면 바꾼다. 이미 도는 확인이 있으면 그 답을 기다린다.
pub(crate) async fn ensure_checked() -> ToolUpdateStatus {
    let mut last = LAST.lock().await;
    if let Some((at, status)) = last.as_ref() {
        let fresh = if status.failed {
            FRESH_AFTER_FAILURE
        } else {
            FRESH
        };
        if at.elapsed() < fresh {
            return status.clone();
        }
    }

    let status = crate::update::off_thread(|| Ok(check_now()))
        .await
        .unwrap_or_else(|err| failed(None, &err));
    *last = Some((Instant::now(), status.clone()));
    status
}

/// 화면에 줄 마지막 결과. 확인하는 중이면 그렇다고 답하고, 한 번도 안 봤으면 `None`.
pub(crate) fn snapshot() -> Option<ToolUpdateStatus> {
    match LAST.try_lock() {
        Ok(last) => last.as_ref().map(|(_, status)| status.clone()),
        Err(_) => Some(ToolUpdateStatus::checking()),
    }
}

/// 받아 둔 yt-dlp 중 앱이 써야 할 것. 담겨 온 것이 더 새것이거나 같으면 `None`.
///
/// 담겨 온 것의 버전은 켜진 뒤 첫 확인에서 잰다. 그 몇 초 동안은 받아 둔 것을 쓴다 —
/// 받을 때 최신이었던 것이라, 앱을 새 버전으로 바꾼 직후가 아니면 둘은 같거나 받은 쪽이 새것이다.
pub(crate) fn preferred_yt_dlp() -> Option<PathBuf> {
    let (version, path) = newest_installed(&updates_dir())?;
    let base = BASE_VERSION.lock().ok().and_then(|slot| slot.clone());
    match base {
        Some(base) if !update::is_newer(&version, &base) => None,
        _ => Some(path),
    }
}

/// 받은 yt-dlp 를 두는 곳. 앱 버전과 상관없이 하나다(앱을 바꿔도 받아 둔 것을 잃지 않는다).
fn updates_dir() -> PathBuf {
    tools_root().join("yt-dlp").join(build_target())
}

fn check_now() -> ToolUpdateStatus {
    let dir = updates_dir();

    let base = base_tool_path("yt-dlp").as_deref().and_then(version_of);
    if let Ok(mut slot) = BASE_VERSION.lock() {
        slot.clone_from(&base);
    }
    let installed = newest_installed(&dir).map(|(version, _)| version);
    // 받아 둔 것이 담겨 온 것보다 새것일 때만 그걸 쓴다.
    let active = installed.filter(|version| match &base {
        Some(base) => update::is_newer(version, base),
        None => true,
    });
    let current = active.clone().or(base);

    let status = match update_from_release(&dir, current.as_deref()) {
        Ok(Outcome::UpToDate(latest)) => ToolUpdateStatus {
            checking: false,
            updated: false,
            failed: false,
            note: format!("yt-dlp 가 최신입니다 ({latest})"),
            current,
            latest: Some(latest),
        },
        Ok(Outcome::Updated(latest)) => ToolUpdateStatus {
            checking: false,
            updated: true,
            failed: false,
            note: match &current {
                Some(old) => format!("yt-dlp 를 {old} 에서 {latest} 로 바꿨습니다"),
                None => format!("yt-dlp {latest} 를 받았습니다"),
            },
            current: Some(latest.clone()),
            latest: Some(latest),
        },
        Err(err) => failed(current, &err),
    };

    // 쓰는 것 하나만 남기고 치운다. 이 확인이 끝나기 전에는 받아 둔 것이 쓰일 것으로 보여서
    // 화면이 그 yt-dlp 의 `--version` 을 띄워 둔 참일 수 있고, 돌고 있는 실행 파일은 지울 수
    // 없다(실측: os error 5). 그래서 따로 돌리며 잠깐씩 다시 해 본다. 답은 기다리게 하지 않는다.
    let keep = if status.updated {
        status.latest.clone()
    } else {
        active
    };
    std::thread::spawn(move || tidy(&dir, keep.as_deref()));
    status
}

fn failed(current: Option<String>, err: &anyhow::Error) -> ToolUpdateStatus {
    // 화면에는 맨 위 이유만 낸다(네트워크 오류의 속 사정은 길기만 하다). 전부는 콘솔에 남긴다.
    eprintln!("yt-dlp update failed: {err:#}");
    let keep = match &current {
        Some(version) => format!("쓰던 것({version})을 그대로 씁니다"),
        None => "쓰던 것을 그대로 씁니다".to_string(),
    };
    ToolUpdateStatus {
        checking: false,
        updated: false,
        failed: true,
        note: format!("새 yt-dlp 를 확인하지 못했습니다: {err} · {keep}"),
        current,
        latest: None,
    }
}

enum Outcome {
    UpToDate(String),
    Updated(String),
}

fn update_from_release(dir: &Path, current: Option<&str>) -> Result<Outcome> {
    let agent = crate::update::agent();
    let release = update::latest_release(REPO, &agent)?;
    let latest = release.version.clone();
    // 버전은 폴더 이름이 된다. 숫자와 점이 아니면 받지 않는다.
    if !is_version(&latest) {
        bail!("yt-dlp 릴리스 이름을 알아보지 못했습니다: {}", release.tag);
    }
    if let Some(current) = current {
        if !update::is_newer(&latest, current) {
            return Ok(Outcome::UpToDate(latest));
        }
    }

    let asset = asset_name(build_target()).ok_or_else(|| {
        anyhow!(
            "이 컴퓨터용 yt-dlp 가 릴리스에 없습니다 ({})",
            build_target()
        )
    })?;
    let bytes = update::fetch_checked(&release, asset, CHECKSUMS, &agent)?;
    install(dir, &latest, &bytes, |exe| {
        let reported = version_of(exe).ok_or_else(|| {
            anyhow!("받은 yt-dlp 가 실행되지 않습니다 (백신이 막았을 수 있습니다)")
        })?;
        if !same_version(&reported, &latest) {
            bail!("받은 yt-dlp 가 {reported} 라고 답합니다 ({latest} 이어야 합니다)");
        }
        Ok(())
    })?;
    Ok(Outcome::Updated(latest))
}

/// 릴리스에서 받을 파일. 빌드 스크립트(`scripts/bundle-tools.*`)가 고르는 것과 같다.
fn asset_name(target: &str) -> Option<&'static str> {
    let windows = target.contains("-windows");
    Some(match target {
        _ if windows && target.starts_with("x86_64") => "yt-dlp.exe",
        _ if windows && target.starts_with("aarch64") => "yt-dlp_arm64.exe",
        _ if windows && (target.starts_with("i686") || target.starts_with("i586")) => {
            "yt-dlp_x86.exe"
        }
        _ if target.contains("-apple-darwin") => "yt-dlp_macos",
        "x86_64-unknown-linux-gnu" => "yt-dlp_linux",
        "aarch64-unknown-linux-gnu" => "yt-dlp_linux_aarch64",
        "x86_64-unknown-linux-musl" => "yt-dlp_musllinux",
        "aarch64-unknown-linux-musl" => "yt-dlp_musllinux_aarch64",
        _ => return None,
    })
}

/// 받은 것을 버전 폴더에 놓는다.
///
/// 임시 폴더에 쓰고, `check` 로 돌려 보고, 폴더 이름을 바꿔 한 번에 내놓는다. 어디서
/// 실패하든 임시 폴더만 지우고 끝나므로 쓰던 yt-dlp 는 그대로다.
fn install(
    dir: &Path,
    version: &str,
    bytes: &[u8],
    check: impl Fn(&Path) -> Result<()>,
) -> Result<PathBuf> {
    if !is_version(version) {
        bail!("버전 이름이 이상합니다: {version}");
    }
    fs::create_dir_all(dir)
        .with_context(|| format!("폴더를 만들지 못했습니다: {}", dir.display()))?;
    let exe_name = tool_filename("yt-dlp");
    let staging = dir.join(format!("{STAGING_PREFIX}{}", std::process::id()));
    let target = dir.join(version);
    let _ = fs::remove_dir_all(&staging);

    let placed = (|| -> Result<()> {
        fs::create_dir_all(&staging)?;
        let exe = staging.join(&exe_name);
        write_synced(&exe, bytes)?;
        set_executable(&exe)?;
        check(&exe)?;
        // 같은 이름 폴더가 있으면 실행 파일이 빠진 껍데기다(쓸 만한 것이었다면 받지 않았다).
        if target.exists() && !target.join(&exe_name).is_file() {
            let _ = fs::remove_dir_all(&target);
        }
        rename_patiently(&staging, &target)
    })();

    let _ = fs::remove_dir_all(&staging);
    match placed {
        Ok(()) => Ok(target.join(exe_name)),
        // 같은 순간 다른 창(앱을 둘 켠 경우)이 먼저 놓았으면 그걸로 됐다.
        Err(_) if target.join(&exe_name).is_file() => Ok(target.join(exe_name)),
        Err(err) => Err(err),
    }
}

fn write_synced(path: &Path, bytes: &[u8]) -> Result<()> {
    use std::io::Write;
    let mut file =
        fs::File::create(path).with_context(|| format!("쓰지 못했습니다: {}", path.display()))?;
    file.write_all(bytes)?;
    file.sync_all()?;
    Ok(())
}

/// 이름 바꾸기. 갓 쓴 실행 파일은 백신이 잠깐 붙잡고 있어서 한 번에 안 될 때가 있다.
fn rename_patiently(from: &Path, to: &Path) -> Result<()> {
    let mut tries = 0;
    loop {
        match fs::rename(from, to) {
            Ok(()) => return Ok(()),
            Err(_) if tries < 10 => {
                tries += 1;
                std::thread::sleep(Duration::from_millis(300));
            }
            Err(err) => {
                return Err(err).with_context(|| {
                    format!("새 yt-dlp 를 자리에 놓지 못했습니다: {}", to.display())
                })
            }
        }
    }
}

/// 받아 둔 버전 가운데 실행 파일까지 온전히 있는 가장 새것.
fn newest_installed(dir: &Path) -> Option<(String, PathBuf)> {
    let exe_name = tool_filename("yt-dlp");
    fs::read_dir(dir)
        .ok()?
        .filter_map(|entry| entry.ok())
        .filter_map(|entry| {
            let name = entry.file_name().into_string().ok()?;
            if !is_version(&name) {
                return None;
            }
            let exe = entry.path().join(&exe_name);
            exe.is_file().then_some((name, exe))
        })
        .reduce(|best, next| {
            if update::is_newer(&next.0, &best.0) {
                next
            } else {
                best
            }
        })
}

/// 쓰지 않는 버전 폴더와 버려진 임시 폴더를 치운다.
///
/// 지우지 못해도(그 yt-dlp 가 아직 돌고 있으면 윈도우가 막는다) 그냥 둔다. 다음에 다시 본다.
fn tidy(dir: &Path, keep: Option<&str>) {
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    let stale = SystemTime::now()
        .checked_sub(Duration::from_secs(60 * 60))
        .unwrap_or(SystemTime::UNIX_EPOCH);
    for entry in entries.filter_map(|entry| entry.ok()) {
        let Ok(name) = entry.file_name().into_string() else {
            continue;
        };
        let remove = if is_version(&name) {
            Some(name.as_str()) != keep
        } else if name.starts_with(STAGING_PREFIX) {
            // 다른 창이 받는 중일 수 있다. 한참 지난 것만 버려진 것으로 본다.
            entry
                .metadata()
                .and_then(|meta| meta.modified())
                .map(|when| when < stale)
                .unwrap_or(false)
        } else {
            false
        };
        if remove {
            if let Err(err) = remove_patiently(&entry.path()) {
                eprintln!(
                    "yt-dlp update: could not remove {}: {err}",
                    entry.path().display()
                );
            }
        }
    }
}

/// 폴더를 지운다. 그 안의 yt-dlp 가 막 돌고 있으면 몇 초 기다렸다 다시 해 본다.
/// 그래도 안 되면(긴 녹화가 쓰는 중) 그냥 둔다. 다음 확인 때 다시 본다.
fn remove_patiently(path: &Path) -> std::io::Result<()> {
    let mut tries = 0;
    loop {
        match fs::remove_dir_all(path) {
            Ok(()) => return Ok(()),
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(()),
            Err(_) if tries < 20 => {
                tries += 1;
                std::thread::sleep(Duration::from_millis(500));
            }
            Err(err) => return Err(err),
        }
    }
}

/// `yt-dlp --version` 의 답. 실행되지 않거나 버전 모양이 아니면 `None`.
fn version_of(exe: &Path) -> Option<String> {
    let mut cmd = Command::new(exe);
    crate::proc::hide_std(&mut cmd);
    let mut child = cmd
        .arg("--version")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .ok()?;

    // 갓 받은 파일은 백신 검사로 첫 실행이 몇 초 걸린다. 그래도 끝없이 기다리지는 않는다.
    let deadline = Instant::now() + Duration::from_secs(60);
    loop {
        match child.try_wait() {
            Ok(Some(_)) => break,
            Ok(None) if Instant::now() < deadline => std::thread::sleep(Duration::from_millis(50)),
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                return None;
            }
        }
    }

    let output = child.wait_with_output().ok()?;
    if !output.status.success() {
        return None;
    }
    let text = String::from_utf8_lossy(&output.stdout);
    let version = text.split_whitespace().next()?;
    is_version(version).then(|| version.to_string())
}

/// yt-dlp 버전 모양(`2026.12.06`, 야간 빌드는 `2026.12.06.232831`)인지. 폴더 이름으로 쓴다.
fn is_version(text: &str) -> bool {
    !text.is_empty()
        && text
            .split('.')
            .all(|part| !part.is_empty() && part.bytes().all(|byte| byte.is_ascii_digit()))
}

fn same_version(a: &str, b: &str) -> bool {
    !update::is_newer(a, b) && !update::is_newer(b, a)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn scratch(name: &str) -> PathBuf {
        let dir =
            std::env::temp_dir().join(format!("ytdl-tool-update-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn put(dir: &Path, version: &str, body: &[u8]) {
        let folder = dir.join(version);
        fs::create_dir_all(&folder).unwrap();
        fs::write(folder.join(tool_filename("yt-dlp")), body).unwrap();
    }

    #[test]
    fn 버전_모양만_폴더로_친다() {
        assert!(is_version("2026.12.06"));
        assert!(is_version("2026.12.06.232831"));
        for bad in [
            "",
            ".staging-12",
            "2026..06",
            "v2026.12.06",
            "../2026",
            "2026.12.06 ",
        ] {
            assert!(!is_version(bad), "{bad:?}");
        }
    }

    #[test]
    fn yt_dlp_버전은_날짜_순서로_비교한다() {
        assert!(update::is_newer("2026.12.06", "2026.07.04"));
        assert!(
            update::is_newer("2026.10.01", "2026.9.30"),
            "10월이 9월보다 뒤"
        );
        assert!(update::is_newer("2026.12.06.232831", "2026.12.06"));
        assert!(same_version("2026.12.06", "2026.12.6"));
        assert!(!same_version("2026.12.06", "2026.12.07"));
    }

    #[test]
    fn 실행_파일까지_있는_가장_새_버전을_고른다() {
        let dir = scratch("newest");
        assert!(newest_installed(&dir).is_none());

        put(&dir, "2026.07.04", b"old");
        put(&dir, "2026.9.30", b"sep");
        put(&dir, "2026.10.01", b"oct");
        // 실행 파일이 빠진 폴더, 받는 중인 임시 폴더는 고르지 않는다.
        fs::create_dir_all(dir.join("2026.12.10")).unwrap();
        put(&dir, ".staging-1", b"half");

        let (version, path) = newest_installed(&dir).unwrap();
        assert_eq!(version, "2026.10.01");
        assert_eq!(fs::read(path).unwrap(), b"oct");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn 돌려_보고_통과해야_자리에_놓는다() {
        let dir = scratch("install");
        put(&dir, "2026.07.04", b"old");

        // 돌려 보니 안 되면 놓지 않는다. 쓰던 것은 그대로, 임시 폴더도 남지 않는다.
        let err = install(&dir, "2026.12.06", b"broken", |_| bail!("실행 안 됨")).unwrap_err();
        assert!(err.to_string().contains("실행 안 됨"), "{err}");
        assert!(!dir.join("2026.12.06").exists());
        assert_eq!(newest_installed(&dir).unwrap().0, "2026.07.04");
        assert_eq!(
            fs::read_dir(&dir).unwrap().count(),
            1,
            "임시 폴더가 남았습니다"
        );

        // 통과하면 새 버전 폴더에 놓이고, 그게 다음부터 쓰일 것이 된다.
        let path = install(&dir, "2026.12.06", b"new", |exe| {
            assert_eq!(
                fs::read(exe).unwrap(),
                b"new",
                "돌려 볼 때 이미 다 쓰여 있어야 한다"
            );
            Ok(())
        })
        .unwrap();
        assert_eq!(fs::read(&path).unwrap(), b"new");
        assert_eq!(newest_installed(&dir).unwrap().0, "2026.12.06");

        // 버전 이름이 폴더 밖을 가리키면 아예 쓰지 않는다.
        assert!(install(&dir, "../evil", b"x", |_| Ok(())).is_err());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn 쓰는_것만_남기고_치운다() {
        let dir = scratch("tidy");
        put(&dir, "2026.07.04", b"old");
        put(&dir, "2026.12.06", b"new");
        // 방금 만든 임시 폴더는 다른 창이 받는 중일 수 있어 남긴다.
        put(&dir, ".staging-1", b"half");
        fs::write(dir.join("readme.txt"), b"x").unwrap();

        tidy(&dir, Some("2026.12.06"));
        assert!(!dir.join("2026.07.04").exists());
        assert!(dir.join("2026.12.06").exists());
        assert!(dir.join(".staging-1").exists());
        assert!(
            dir.join("readme.txt").exists(),
            "모르는 것은 건드리지 않는다"
        );

        // 담겨 온 것이 더 새것이면 받아 둔 것을 다 치운다.
        tidy(&dir, None);
        assert!(newest_installed(&dir).is_none());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn 빌드_대상마다_받을_파일이_정해져_있다() {
        assert_eq!(asset_name("x86_64-pc-windows-msvc"), Some("yt-dlp.exe"));
        assert_eq!(asset_name("x86_64-pc-windows-gnu"), Some("yt-dlp.exe"));
        assert_eq!(asset_name("aarch64-apple-darwin"), Some("yt-dlp_macos"));
        assert_eq!(asset_name("x86_64-apple-darwin"), Some("yt-dlp_macos"));
        assert_eq!(asset_name("x86_64-unknown-linux-gnu"), Some("yt-dlp_linux"));
        assert_eq!(
            asset_name("aarch64-unknown-linux-musl"),
            Some("yt-dlp_musllinux_aarch64")
        );
        assert_eq!(asset_name("riscv64gc-unknown-linux-gnu"), None);
        // 지금 빌드하는 대상은 반드시 받을 파일이 있어야 한다(배포하는 세 플랫폼).
        if update::platform_slug().is_some() {
            assert!(asset_name(build_target()).is_some(), "{}", build_target());
        }
    }
}
