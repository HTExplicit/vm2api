use super::*;
use shardx::{FingerprintLibrary, Runtime};
use std::fs;
use std::sync::atomic::{AtomicBool, Ordering};
use tokio::process::Command;

static INSTALLING: AtomicBool = AtomicBool::new(false);
static RELEASE: LazyLock<parking_lot::Mutex<Value>> = LazyLock::new(Default::default);
pub(super) fn busy() -> bool {
    INSTALLING.load(Ordering::Acquire)
}
fn cache(data: &Path) -> PathBuf {
    data.join("browser-runtime/shardbrowser")
}
fn read(path: &Path) -> Value {
    fs::read(path)
        .ok()
        .and_then(|b| serde_json::from_slice(&b).ok())
        .unwrap_or_default()
}
async fn install(dir: PathBuf) -> Result<()> {
    let rt = Runtime::new(Some(dir), None, None).map_err(|_| FAILED)?;
    rt.install(true)
        .await
        .map_err(|_| "browser_install_failed")?;
    let result = Command::new(rt.binary_path())
        .arg("--version")
        .kill_on_drop(true)
        .output()
        .await
        .map_err(|_| FAILED)?;
    let v = rt.chromium_version();
    if !result.status.success()
        || v.is_empty()
        || !String::from_utf8_lossy(&result.stdout).contains(&v)
        || !rt.installed()
    {
        return Err("browser_version_mismatch");
    }
    Ok(())
}
pub(super) async fn manage(data: &Path, action: &str, running: bool) -> Response {
    let dir = cache(data);
    if action == "check" {
        let release = async {
            let client = reqwest::Client::builder()
                .https_only(true)
                .timeout(Duration::from_secs(12))
                .build()
                .ok()?;
            client
                .get("https://raw.githubusercontent.com/ProxyShard/ShardBrowser/main/runtime.json")
                .send()
                .await
                .ok()?
                .error_for_status()
                .ok()?
                .json::<Value>()
                .await
                .ok()
        }
        .await;
        let Some(v) =
            release.filter(|v| v["chromium_version"].is_string() && v["archives"].is_object())
        else {
            return error(StatusCode::BAD_GATEWAY, "browser_update_check_failed");
        };
        *RELEASE.lock() = json!({"version":v["chromium_version"],"build":v["engine_build"].as_str().map(str::to_owned).unwrap_or_else(||v["engine_build"].to_string()),"archives":v["archives"],"checked":CpRoutesState::now_iso()});
    }
    if action == "install" {
        if running || INSTALLING.swap(true, Ordering::AcqRel) {
            return error(StatusCode::CONFLICT, "browser_busy");
        }
        let dest = dir.clone();
        tokio::spawn(async move {
            let result = timeout(Duration::from_secs(600), install(dest)).await;
            let mut release = RELEASE.lock();
            if !release.is_object() {
                *release = json!({});
            }
            release["error"] = if matches!(result, Ok(Ok(()))) {
                Value::Null
            } else {
                json!({"code":"browser_install_failed","message":"浏览器组件安装失败，请检查下载和版本后重试。"})
            };
            INSTALLING.store(false, Ordering::Release);
        });
    }
    let m = read(&dir.join("manifest.json"));
    let installed = dir.join("ShardX-Linux/chrome").is_file();
    let version = &m["installed_chromium_version"];
    let build = fs::read_to_string(dir.join("ShardX-Linux/shardx-build"))
        .ok()
        .map(|v| v.trim().to_owned())
        .unwrap_or_else(|| {
            m["installed_engine_build"]
                .as_str()
                .unwrap_or_default()
                .to_owned()
        });
    let latest = RELEASE.lock();
    let phase = if busy() { "installing" } else { "idle" };
    let update = if latest["error"].is_object() {
        "retry_required"
    } else if !installed {
        "not_installed"
    } else if latest["version"].is_null() {
        "unchecked"
    } else if latest["version"] != *version || latest["build"] != build {
        "update_available"
    } else if [
        ("browser_etag", "ShardX-Linux.zip"),
        ("fingerprints_etag", "ShardX-Fingerprints.zip"),
        ("widevine_etag", "ShardX-Widevine-Linux.zip"),
    ]
    .iter()
    .any(|(key, name)| m[*key] != latest["archives"][*name])
    {
        "components_available"
    } else {
        "current"
    };
    success(
        json!({"launcher_version":"2.1.9","installed_version":version,"installed_build":build,"running_version":running.then_some(version),
        "latest_version":latest["version"],"latest_build":latest["build"],"checked_at":latest["checked"],
        "update_status":update,"installing":busy(),"phase":phase,"progress":null,"last_error":latest["error"],"browser_busy":running}),
    )
}

pub(super) fn paths(ctx: &Context) -> Result<(PathBuf, PathBuf)> {
    use std::os::unix::fs::{DirBuilderExt, OpenOptionsExt};
    let rt = Arc::new(Runtime::new(Some(cache(&ctx.cp.data_dir)), None, None).map_err(|_| FAILED)?);
    let bin = rt.binary_path();
    if !bin.is_file() {
        return Err("browser_not_installed");
    }
    let dir = ctx
        .cp
        .project_root
        .join("vms")
        .join(&ctx.id)
        .join("browser-profile");
    if dir.is_symlink() || dir.parent().is_none_or(|p| p.is_symlink() || !p.is_dir()) {
        return Err(FAILED);
    }
    if !dir.is_dir() {
        fs::DirBuilder::new()
            .mode(0o700)
            .create(&dir)
            .map_err(|_| FAILED)?;
    }
    let file = dir.join("fingerprint.json");
    if file.is_symlink() {
        return Err(FAILED);
    }
    if !file.exists() {
        let lib = FingerprintLibrary::new(rt);
        let templates = lib.filter(Some("linux"));
        let i = Uuid::new_v4()
            .as_u128()
            .checked_rem(templates.len() as u128)
            .ok_or("browser_profile_unavailable")? as usize;
        let profile = lib.load(&templates[i]).map_err(|_| FAILED)?;
        let mut out = fs::OpenOptions::new()
            .create_new(true)
            .write(true)
            .mode(0o600)
            .open(file)
            .map_err(|_| FAILED)?;
        serde_json::to_writer(&mut out, &profile.config).map_err(|_| FAILED)?;
        out.sync_all().map_err(|_| FAILED)?;
    } else if !read(&file).is_object() {
        return Err("browser_profile_unavailable");
    }
    Ok((bin, dir))
}
