//! Local last-good optimizer bundle, separate from account data.
use base64::Engine;
use flate2::read::GzDecoder;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{collections::{BTreeMap, BTreeSet}, fs, io::Read, path::{Path, PathBuf}, sync::Mutex, time::{Duration, Instant}};
use tauri::{AppHandle, Manager};

type Result<T> = std::result::Result<T, String>;
const LIMIT: usize = 24_000_000;
const BANNER_LIMIT: usize = 1_500_000;
static LOCK: Mutex<()> = Mutex::new(());

#[derive(Serialize, Deserialize)]
pub struct Bundle { id: String, json: String }

const MOBILE_LIMIT: usize = 18_000_000;
const HOSTED_MOBILE_URL: &str = "https://raw.githubusercontent.com/totallynottuco/hololive-dreams-planner-media/mobile-scoring/latest.json";
const HOSTED_PUBLIC_KEY: &str = "ZBy09wnGPa4jVXKENI0sIIgfPugklydIfvtiUIbNvP8=";
static STAGED_MOBILE: Mutex<Option<(Instant, MobileBundle)>> = Mutex::new(None);

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct MobileFeed {
    public_key: String,
    url: Option<String>,
    // Only for reading already verified releases during a signing-key change.
    previous_public_key: Option<String>,
}

#[derive(Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct MobileBundle {
    id: String,
    json: String,
    #[serde(default)]
    public_key: String,
}

fn mobile_feed(dir: &Path) -> Result<MobileFeed> {
    let path = dir.join("mobile-feed.json");
    match fs::symlink_metadata(&path) {
        Ok(metadata) if metadata.is_file() && metadata.len() <= 4096 => (),
        Ok(_) => return Err("Invalid Mobile scoring feed settings file.".into()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(MobileFeed {
            public_key: HOSTED_PUBLIC_KEY.into(),
            url: Some(HOSTED_MOBILE_URL.into()),
            previous_public_key: None,
        }),
        Err(error) => return Err(err(error)),
    }
    let bytes = fs::read(&path).map_err(err)?;
    let feed: MobileFeed = serde_json::from_slice(&bytes).map_err(err)?;
    for key in std::iter::once(&feed.public_key).chain(feed.previous_public_key.iter()) {
        if base64::engine::general_purpose::STANDARD.decode(key).map_err(err)?.len() != 32 {
            return Err("Invalid Mobile scoring feed public key.".into());
        }
    }
    Ok(feed)
}

fn read_mobile(path: &Path, feed: &MobileFeed) -> Option<MobileBundle> {
    if fs::metadata(path).ok()?.len() > LIMIT as u64 { return None; }
    let mut record: MobileBundle = serde_json::from_slice(&fs::read(path).ok()?).ok()?;
    if record.json.len() > MOBILE_LIMIT || digest(&record.json) != record.id { return None; }
    // Legacy caches had no key. New caches record the signer, but only keys
    // pinned by the current configuration are trusted by the verifier.
    if record.public_key.is_empty() {
        record.public_key = feed.previous_public_key.as_ref().unwrap_or(&feed.public_key).clone();
    }
    (record.public_key == feed.public_key || feed.previous_public_key.as_ref() == Some(&record.public_key))
        .then_some(record)
}

fn active_mobile(dir: &Path, feed: &MobileFeed) -> Option<MobileBundle> {
    read_mobile(&dir.join("mobile-last-good.json"),feed)
        .or_else(|| read_mobile(&dir.join("mobile-last-good.bak"),feed))
}

#[tauri::command]
pub async fn desktop_mobile_scoring_read(app: AppHandle) -> Result<Option<MobileBundle>> {
    tauri::async_runtime::spawn_blocking(move || {
        let _guard = LOCK.lock().map_err(err)?;
        let dir = folder(&app.state::<crate::Native>().root);
        Ok(active_mobile(&dir,&mobile_feed(&dir)?))
    }).await.map_err(err)?
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct MobileIndex {
    schema: u8,
    revision: u64,
    sha256: String,
    bytes: usize,
    compressed_bytes: usize,
}

// The manifest only identifies the download. The worker still verifies the
// signed envelope, its model and coverage before the native commit.
fn hosted_mobile_download(
    index_path: &str, active_id: Option<&str>, fetch: impl Fn(&str,usize) -> Result<Vec<u8>>,
) -> Result<Option<String>> {
    let index: MobileIndex = serde_json::from_slice(&fetch(index_path,4096)?).map_err(err)?;
    if index.schema != 1 || index.revision == 0 || index.revision > 9_007_199_254_740_991
        || !(1..=MOBILE_LIMIT).contains(&index.bytes) || !(1..=MOBILE_LIMIT).contains(&index.compressed_bytes)
        || index.sha256.len() != 64 || !index.sha256.bytes().all(|c| c.is_ascii_digit() || (b'a'..=b'f').contains(&c)) {
        return Err("Invalid Mobile scoring update index.".into());
    }
    if active_id == Some(index.sha256.as_str()) { return Ok(None); }
    let directory = index_path.strip_suffix("latest.json").ok_or("Invalid Mobile scoring index path.")?;
    let data = fetch(&format!("{directory}{}.json.gz",index.sha256),index.compressed_bytes)?;
    if data.len() != index.compressed_bytes { return Err("Incomplete Mobile scoring download.".into()); }
    let mut json = String::with_capacity(index.bytes);
    GzDecoder::new(data.as_slice()).take(index.bytes as u64 + 1).read_to_string(&mut json).map_err(err)?;
    if json.len() != index.bytes || digest(&json) != index.sha256 {
        return Err("The Mobile scoring download does not match its index.".into());
    }
    #[derive(Deserialize)]
    struct Envelope { payload: String }
    #[derive(Deserialize)]
    struct Revision { revision: u64 }
    let envelope: Envelope = serde_json::from_str(&json).map_err(err)?;
    if serde_json::from_str::<Revision>(&envelope.payload).map_err(err)?.revision != index.revision {
        return Err("The Mobile scoring revision does not match its index.".into());
    }
    Ok(Some(json))
}

fn mobile_download(dir: &Path, feed: &MobileFeed, active_id: Option<&str>) -> Result<Option<String>> {
    if let Some(url) = &feed.url {
        let url = tauri::Url::parse(url).map_err(err)?;
        if url.scheme() != "https" || url.host_str() != Some("raw.githubusercontent.com")
            || !url.username().is_empty() || url.password().is_some() || url.port().is_some()
            || url.query().is_some() || url.fragment().is_some() {
            return Err("Use a raw.githubusercontent.com HTTPS URL for the Mobile scoring feed.".into());
        }
        let get = |path: &str, limit| crate::catalog_update::fetch_with_headers("raw.githubusercontent.com",path,limit,"");
        if url.as_str() == HOSTED_MOBILE_URL {
            return hosted_mobile_download(url.path(),active_id,get);
        }
        let bytes = get(url.path(),MOBILE_LIMIT)?;
        return String::from_utf8(bytes).map(Some).map_err(err);
    }
    let path = dir.join("mobile-update.json");
    match fs::metadata(&path) {
        Ok(metadata) if metadata.is_file() && metadata.len() <= MOBILE_LIMIT as u64 => fs::read_to_string(path).map(Some).map_err(err),
        Ok(_) => Err("Invalid Mobile scoring update file.".into()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(err(error)),
    }
}

#[tauri::command]
pub async fn desktop_mobile_scoring_stage(app: AppHandle) -> Result<Option<MobileBundle>> {
    tauri::async_runtime::spawn_blocking(move || {
        let dir = folder(&app.state::<crate::Native>().root);
        let feed = mobile_feed(&dir)?;
        let active_id = {
            let _guard = LOCK.lock().map_err(err)?;
            // Retire the old disk staging area; active and recovery files are independent.
            for name in ["mobile-pending.json","mobile-pending.bak","mobile-pending.tmp"] {
                let _ = fs::remove_file(dir.join(name));
            }
            active_mobile(&dir,&feed).map(|record| record.id)
        };
        let Some(json) = mobile_download(&dir,&feed,active_id.as_deref())? else { return Ok(None); };
        let id = digest(&json);
        if active_id.as_ref() == Some(&id) { return Ok(None); }
        let bundle = MobileBundle { id, json, public_key:feed.public_key };
        // Verification times out after 30s. Bound memory even if that worker
        // fails or the user cancels before the commit command is sent.
        let started = Instant::now();
        let mut pending = STAGED_MOBILE.lock().map_err(err)?;
        std::thread::Builder::new().name("mobile-cache-expiry".into()).spawn(move || {
            std::thread::sleep(Duration::from_secs(60));
            if let Ok(mut slot) = STAGED_MOBILE.lock() {
                if slot.as_ref().is_some_and(|(at,_)| *at == started) { *slot = None; }
            }
        }).map_err(err)?;
        *pending = Some((started,bundle.clone()));
        Ok(Some(bundle))
    }).await.map_err(err)?
}

fn save_mobile(dir: &Path, feed: &MobileFeed, bundle: &MobileBundle) -> Result<()> {
    let bytes = serde_json::to_vec(bundle).map_err(err)?;
    if bytes.len() > LIMIT { return Err("Mobile scoring release exceeds the local cache limit.".into()); }
    fs::create_dir_all(dir).map_err(err)?;
    let path = dir.join("mobile-last-good.json");
    let backup = path.with_extension("bak");
    if path.exists() && read_mobile(&path,feed).is_none() && read_mobile(&backup,feed).is_some() {
        fs::copy(backup,&path).map_err(err)?;
    }
    crate::store::atomic(&path,&bytes)
}

#[tauri::command]
pub async fn desktop_mobile_scoring_commit(app: AppHandle, id: String, public_key: String) -> Result<()> {
    tauri::async_runtime::spawn_blocking(move || {
        let dir = folder(&app.state::<crate::Native>().root);
        let bundle = {
            let _guard = LOCK.lock().map_err(err)?;
            let mut pending = STAGED_MOBILE.lock().map_err(err)?;
            if !pending.as_ref().is_some_and(|(_,record)| record.id == id && record.public_key == public_key) {
                return Err("The verified Mobile scoring release is no longer staged.".into());
            }
            let (_,bundle) = pending.take().ok_or("No Mobile scoring release is staged.")?;
            drop(pending);
            let feed = mobile_feed(&dir)?;
            if feed.public_key != public_key {
                return Err("The Mobile scoring feed changed during verification.".into());
            }
            save_mobile(&dir,&feed,&bundle)?;
            bundle
        };
        tauri::async_runtime::spawn_blocking(move || cache_game_event_banners(&dir, &bundle.json));
        Ok(())
    }).await.map_err(err)?
}

#[cfg(test)]
mod mobile_tests {
    use super::*;
    use flate2::{write::GzEncoder, Compression};
    use std::{io::Write, time::{SystemTime, UNIX_EPOCH}};

    #[test]
    fn hosted_index_only_fetches_changed_verified_bytes() {
        let index_path = "/mobile-scoring/latest.json";
        let envelope = json!({"payload":"{\"revision\":28}","signature":"test"}).to_string();
        let id = digest(&envelope);
        let mut encoder = GzEncoder::new(Vec::new(),Compression::fast());
        encoder.write_all(envelope.as_bytes()).unwrap();
        let gzip = encoder.finish().unwrap();
        let pointer = json!({"schema":1,"revision":28,"sha256":id,"bytes":envelope.len(),"compressedBytes":gzip.len()});
        let unchanged = hosted_mobile_download(index_path,Some(&id),|path,limit| {
            assert_eq!(path,index_path);
            assert_eq!(limit,4096);
            Ok(pointer.to_string().into_bytes())
        }).unwrap();
        assert!(unchanged.is_none());
        let download = |index: &Value, bytes: &[u8]| hosted_mobile_download(index_path,None,|path,limit| {
            if path == index_path { return Ok(index.to_string().into_bytes()); }
            assert_eq!(path,format!("/mobile-scoring/{}.json.gz",index["sha256"].as_str().unwrap()));
            assert_eq!(limit,index["compressedBytes"].as_u64().unwrap() as usize);
            Ok(bytes.to_vec())
        });
        assert_eq!(download(&pointer,&gzip).unwrap(),Some(envelope));
        assert!(download(&pointer,&gzip[1..]).is_err());
        for (field,value) in [
            ("bytes",json!(1)), ("bytes",json!(MOBILE_LIMIT+1)), ("compressedBytes",json!(MOBILE_LIMIT+1)),
            ("sha256",json!("0".repeat(64))), ("revision",json!(29)), ("schema",json!(2)),
        ] {
            let mut invalid = pointer.clone();
            invalid[field] = value;
            assert!(download(&invalid,&gzip).is_err());
        }
    }

    #[test]
    fn explicit_feed_migration_keeps_previous_signer_and_recovers_offline() {
        let dir = std::env::temp_dir().join(format!("planner-scoring-{}-{}",std::process::id(),
            SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos()));
        let default = mobile_feed(&dir).unwrap();
        assert_eq!(default.url.as_deref(),Some(HOSTED_MOBILE_URL));
        assert_eq!(default.public_key,HOSTED_PUBLIC_KEY);
        let current = MobileBundle { id:digest("new"), json:"new".into(), public_key:default.public_key.clone() };
        save_mobile(&dir,&default,&current).unwrap();
        assert_eq!(active_mobile(&dir,&default).unwrap().id,current.id);
        let config = dir.join("mobile-feed.json");
        let old_key = base64::engine::general_purpose::STANDARD.encode([1u8;32]);
        fs::write(&config,json!({"publicKey":old_key}).to_string()).unwrap();
        let custom = mobile_feed(&dir).unwrap();
        assert!(custom.url.is_none());
        assert!(active_mobile(&dir,&custom).is_none());
        let active = dir.join("mobile-last-good.json");
        fs::write(&active,json!({"id":digest("old"),"json":"old"}).to_string()).unwrap();
        fs::write(&config,json!({"publicKey":HOSTED_PUBLIC_KEY,"previousPublicKey":old_key,"url":HOSTED_MOBILE_URL}).to_string()).unwrap();
        let migration = mobile_feed(&dir).unwrap();
        assert_eq!(active_mobile(&dir,&migration).unwrap().public_key,old_key);
        save_mobile(&dir,&migration,&current).unwrap();
        assert_eq!(active_mobile(&dir,&migration).unwrap().public_key,HOSTED_PUBLIC_KEY);
        fs::write(&active,"corrupt").unwrap();
        assert_eq!(active_mobile(&dir,&migration).unwrap().public_key,old_key);
        save_mobile(&dir,&migration,&current).unwrap();
        assert_eq!(read_mobile(&active.with_extension("bak"),&migration).unwrap().json,"old");
        fs::remove_file(active.with_extension("bak")).unwrap();
        fs::remove_file(active).unwrap();
        fs::remove_file(config).unwrap();
        fs::remove_dir(dir).unwrap();
    }
}

#[derive(Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct EventDisplay {
    #[serde(skip_serializing_if = "Option::is_none")]
    title: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    banner_hash: Option<String>,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EventWindow { id: String, start_time: u64, end_time: u64 }

#[tauri::command]
pub async fn desktop_optimizer_event_windows(app: AppHandle) -> Result<Option<Vec<EventWindow>>> {
    #[derive(Deserialize)]
    struct Schedule { events: Vec<EventWindow> }
    #[derive(Deserialize)]
    struct Catalog { events: Schedule }
    tauri::async_runtime::spawn_blocking(move || {
        let _guard = LOCK.lock().map_err(err)?;
        Ok(active(&folder(&app.state::<crate::Native>().root))
            .and_then(|bundle| serde_json::from_str::<Catalog>(&bundle.json).ok())
            .map(|catalog| catalog.events.events))
    }).await.map_err(err)?
}
fn digest(value: &str) -> String { format!("{:x}", Sha256::digest(value.as_bytes())) }
fn err(error: impl std::fmt::Display) -> String { error.to_string() }
fn folder(root: &Path) -> PathBuf { root.join("optimizer-catalog") }
fn read(path: &Path) -> Option<Bundle> {
    if fs::metadata(path).ok()?.len() > LIMIT as u64 { return None; }
    let record: Bundle = serde_json::from_slice(&fs::read(path).ok()?).ok()?;
    (digest(&record.json) == record.id).then_some(record)
}
fn active(dir: &Path) -> Option<Bundle> {
    read(&dir.join("last-good.json")).or_else(|| read(&dir.join("last-good.bak")))
}

#[tauri::command]
pub async fn desktop_optimizer_catalog_bytes(app: AppHandle, mobile: bool) -> Result<tauri::ipc::Response> {
    tauri::async_runtime::spawn_blocking(move || {
        let dir = folder(&app.state::<crate::Native>().root);
        let _guard = LOCK.lock().map_err(err)?;
        let record = if mobile {
            active_mobile(&dir,&mobile_feed(&dir)?).map(|bundle| (bundle.id,bundle.json,Some(bundle.public_key)))
        } else {
            active(&dir).map(|bundle| (bundle.id,bundle.json,None))
        };
        let Some((id,data,key)) = record else {
            return Ok(tauri::ipc::Response::new(Vec::<u8>::new()));
        };
        let mut bytes = serde_json::to_vec(&json!({"id":id,"publicKey":key})).map_err(err)?;
        bytes.reserve(1 + data.len());
        bytes.push(b'\n');
        bytes.extend(data.into_bytes());
        Ok(tauri::ipc::Response::new(bytes))
    }).await.map_err(err)?
}

fn banner_path(dir: &Path, hash: &str) -> Option<PathBuf> {
    (hash.len() == 64 && hash.bytes().all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte)))
        .then(|| dir.join("event-banners").join(format!("{hash}.webp")))
}

fn read_banner(dir: &Path, hash: &str) -> Option<Vec<u8>> {
    let path = banner_path(dir, hash)?;
    let metadata = fs::symlink_metadata(&path).ok()?;
    if !metadata.is_file() || metadata.len() > BANNER_LIMIT as u64 { return None; }
    let bytes = fs::read(path).ok()?;
    (format!("{:x}", Sha256::digest(&bytes)) == hash).then_some(bytes)
}

#[tauri::command]
pub async fn desktop_optimizer_event_banner(app: AppHandle, hash: String) -> Result<Option<String>> {
    tauri::async_runtime::spawn_blocking(move || {
        let dir = folder(&app.state::<crate::Native>().root);
        Ok(read_banner(&dir, &hash).map(|bytes| format!("data:image/webp;base64,{}",
            base64::engine::general_purpose::STANDARD.encode(bytes))))
    }).await.map_err(err)?
}

fn game_event_banner_source(id: &str) -> Option<String> {
    let suffix = id.strip_prefix("marathon_event-relay-").or_else(|| id.strip_prefix("marathon_event-normal-"))?;
    if suffix.len() != 3 || !suffix.bytes().all(|byte| byte.is_ascii_digit()) { return None; }
    let key = format!("img_banner_full_{id}_lang-eng");
    Some(format!("/assets/assetbundles/{key}/{key}_unsquished.webp"))
}

fn signed_game_event_ids(json: &str) -> Vec<String> {
    #[derive(Deserialize)]
    struct SignedRelease { payload: String }
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Payload { game_events: Option<Vec<GameEvent>> }
    #[derive(Deserialize)]
    struct GameEvent { id: String }
    serde_json::from_str::<SignedRelease>(json).ok()
        .and_then(|envelope| serde_json::from_str::<Payload>(&envelope.payload).ok())
        .and_then(|payload| payload.game_events)
        .unwrap_or_default().into_iter().map(|event| event.id).collect()
}

fn game_event_banner_pointer(dir: &Path, id: &str) -> PathBuf {
    dir.join("event-banners").join(format!("{id}.sha256"))
}

fn read_game_event_banner(dir: &Path, id: &str) -> Option<Vec<u8>> {
    let pointer = game_event_banner_pointer(dir, id);
    let meta = fs::symlink_metadata(&pointer).ok()?;
    if !meta.is_file() || meta.len() != 64 { return None; }
    read_banner(dir, &fs::read_to_string(&pointer).ok()?)
}

fn cache_game_event_banners(dir: &Path, json: &str) {
    let bundled: Value = serde_json::from_str(include_str!("../../evidence/team-optimizer/reference/event-titles.json")).unwrap_or_default();
    for id in signed_game_event_ids(json).into_iter().take(20) {
        let Some(path) = game_event_banner_source(&id) else { continue; };
        if bundled.get(&id).is_some() || read_game_event_banner(dir, &id).is_some() { continue; }
        if let Ok(hash) = cache_banner(dir, &path) {
            let _ = crate::store::atomic(&game_event_banner_pointer(dir, &id), hash.as_bytes());
        }
    }
}

#[tauri::command]
pub async fn desktop_optimizer_game_event_banner(app: AppHandle, event_id: String, release_id: String) -> Result<Option<String>> {
    tauri::async_runtime::spawn_blocking(move || {
        if game_event_banner_source(&event_id).is_none() { return Ok(None); }
        let dir = folder(&app.state::<crate::Native>().root);
        let release = {
            let _guard = LOCK.lock().map_err(err)?;
            active_mobile(&dir,&mobile_feed(&dir)?).filter(|bundle| bundle.id == release_id)
        };
        // A candidate reaches the active file only after the catalog worker
        // checks its trusted signature, checksum and event identities.
        let authorized = release.is_some_and(|bundle| signed_game_event_ids(&bundle.json).contains(&event_id));
        if !authorized { return Ok(None); }
        Ok(read_game_event_banner(&dir, &event_id).map(|bytes|
            format!("data:image/webp;base64,{}", base64::engine::general_purpose::STANDARD.encode(bytes))))
    }).await.map_err(err)?
}

fn event_title(event: &Value, notices: &Value) -> Option<String> {
    let id = event["id"].as_str()?;
    let notice_id = format!("notice-{id}");
    let asset_id = format!("img_banner_full_{id}");
    let title = notices["categories"].as_array()?.iter()
        .filter_map(|category| category["notices"].as_array()).flatten()
        .filter(|notice| notice["type"] == 2)
        .find(|notice| notice["id"] == notice_id || notice["bannerAssetId"] == asset_id)?["title"].as_str()?;
    let name = title.split_once('"').and_then(|(_, rest)| rest.split_once('"'))
        .or_else(|| title.split_once('“').and_then(|(_, rest)| rest.split_once('”')))?.0.trim();
    (!name.is_empty() && name.len() <= 240 && !name.chars().any(char::is_control) &&
        !matches!(name.to_ascii_lowercase().as_str(), "score challenge event" | "point rally event" | "spotlight event"))
        .then(|| name.to_owned())
}

fn event_banner_source(id: &str, metadata: &Value) -> Option<String> {
    if !id.starts_with("marathon_event-") || id.len() > 80 ||
        !id.bytes().all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || matches!(byte, b'_' | b'-')) {
        return None;
    }
    let banner = metadata["events"].as_array()?.iter().find(|row| row["eventId"] == id)?["banner"].as_str()?;
    let key = format!("img_banner_full_{id}_lang-eng");
    (banner == format!("assetbundles/{key}/{key}")).then(|| format!("/assets/{banner}_unsquished.webp"))
}

fn cache_banner(dir: &Path, path: &str) -> Result<String> {
    let bytes = crate::catalog_update::fetch_with_headers("cdn.holodori.dev", path, BANNER_LIMIT, "")?;
    let (width, height) = crate::catalog_update::webp_size(&bytes)?;
    if width == 0 || height == 0 || width > 4096 || height > 4096 { return Err("Invalid event banner size.".into()); }
    let hash = format!("{:x}", Sha256::digest(&bytes));
    let destination = banner_path(dir, &hash).ok_or("Invalid event banner hash.")?;
    fs::create_dir_all(destination.parent().ok_or("Missing event banner directory.")?).map_err(err)?;
    crate::store::atomic(&destination, &bytes)?;
    Ok(hash)
}

fn archive_events(fresh: &[Value], previous: &Value) -> Vec<Value> {
    let mut seen = BTreeSet::new();
    fresh.iter().chain(previous["events"]["events"].as_array().into_iter().flatten())
        .filter(|event| event["id"].as_str().is_some_and(|id| seen.insert(id)))
        .cloned().collect()
}

fn refresh_event_display(dir: &Path, fresh: &[Value], public: &Value, previous: &Value) -> BTreeMap<String, EventDisplay> {
    let mut display: BTreeMap<String, EventDisplay> = serde_json::from_value(previous["eventDisplay"].clone()).unwrap_or_default();
    let bundled: Value = serde_json::from_str(include_str!("../../evidence/team-optimizer/reference/event-titles.json")).unwrap_or_default();
    for event in fresh {
        let Some(id) = event["id"].as_str() else { continue; };
        let entry = display.entry(id.to_owned()).or_default();
        if let Some(title) = event_title(event, &public["notices"]) { entry.title = Some(title); }
        if bundled.get(id).is_none() && entry.banner_hash.as_ref().and_then(|hash| read_banner(dir, hash)).is_none() {
            if let Some(path) = event_banner_source(id, &public["eventList"]) {
                if let Ok(hash) = cache_banner(dir, &path) { entry.banner_hash = Some(hash); }
            }
        }
    }
    display.retain(|_, entry| entry.title.is_some() || entry.banner_hash.is_some());
    display
}

#[tauri::command]
pub async fn desktop_optimizer_catalog_read(app: AppHandle) -> Result<Option<Bundle>> {
    tauri::async_runtime::spawn_blocking(move || {
        let _guard = LOCK.lock().map_err(err)?;
        Ok(active(&folder(&app.state::<crate::Native>().root)))
    }).await.map_err(err)?
}

#[tauri::command]
pub async fn desktop_optimizer_catalog_stage(app: AppHandle) -> Result<Option<Bundle>> {
    tauri::async_runtime::spawn_blocking(move || {
        let public = fetch_public(&app)?;
        let data = public.get("data").filter(|value| value.is_object()).ok_or("Optimizer data is missing.")?;
        let songs = public["songs"].as_array().filter(|rows| !rows.is_empty() && rows.len() <= 10_000)
            .ok_or("Song unlock catalog is missing.")?;
        let fresh_events = public["events"]["events"].as_array().ok_or("Optimizer event data is missing.")?;
        let dir = folder(&app.state::<crate::Native>().root);
        let previous = {
            let _guard = LOCK.lock().map_err(err)?;
            active(&dir).and_then(|record| serde_json::from_str::<Value>(&record.json).ok()).unwrap_or_default()
        };
        let mut lengths = serde_json::Map::new();
        let mut unlocks = serde_json::Map::new();
        for row in songs {
            let id = row["id"].as_str().filter(|id| id.len() == 5 && id.starts_with('m') && id[1..].bytes().all(|c| c.is_ascii_digit()))
                .ok_or("Invalid song identity.")?;
            let auto_given = row["autoGiven"].as_bool().ok_or("Missing automatic song unlock rule.")?;
            for key in ["mainQuestUnlock", "holomemUnlock"] {
                if row.get(key).is_none() { return Err("Missing song unlock rule.".into()); }
            }
            let length = row["length"].as_f64().filter(|n| *n > 0.0 && *n <= 3600.0).ok_or("Invalid song length.")?;
            if unlocks.insert(id.into(),json!({"autoGiven":auto_given,"mainQuestUnlock":row["mainQuestUnlock"],"holomemUnlock":row["holomemUnlock"]})).is_some() {
                return Err("Duplicate song unlock rule.".into());
            }
            lengths.insert(id.into(),json!(length));
        }
        let event_display = refresh_event_display(&dir, fresh_events, &public, &previous);
        let events = archive_events(fresh_events, &previous);
        let bundle = json!({"schema":1,"data":data,"events":{"events":events},
            "eventDisplay":event_display,"unlocks":unlocks,"lengths":lengths});
        let json = serde_json::to_string(&bundle).map_err(err)?;
        let id = digest(&json);
        let _guard = LOCK.lock().map_err(err)?;
        if active(&dir).is_some_and(|record| record.id == id) { return Ok(None); }
        let bundle = Bundle { id, json };
        let bytes = serde_json::to_vec(&bundle).map_err(err)?;
        if bytes.len() > LIMIT { return Err("Optimizer catalog exceeds the local cache limit.".into()); }
        fs::create_dir_all(&dir).map_err(err)?;
        crate::store::atomic(&dir.join("pending.json"), &bytes)?;
        Ok(Some(bundle))
    }).await.map_err(err)?
}

#[tauri::command]
pub async fn desktop_optimizer_catalog_commit(app: AppHandle, id: String) -> Result<()> {
    tauri::async_runtime::spawn_blocking(move || {
        let _guard = LOCK.lock().map_err(err)?;
        let dir = folder(&app.state::<crate::Native>().root);
        let bundle = read(&dir.join("pending.json")).filter(|record| record.id == id)
            .ok_or("The verified optimizer download is no longer staged.")?;
        let path=dir.join("last-good.json");
        // Repair a damaged primary from the backup before rotating the files.
        if path.exists() && read(&path).is_none() && read(&dir.join("last-good.bak")).is_some() {
            fs::copy(dir.join("last-good.bak"),&path).map_err(err)?;
        }
        crate::store::atomic(&path, &serde_json::to_vec(&bundle).map_err(err)?)
    }).await.map_err(err)?
}

#[cfg(not(windows))]
fn fetch_public(_: &AppHandle) -> Result<Value> { Err("Optimizer updates require WebView2.".into()) }

#[cfg(windows)]
fn fetch_public(app: &AppHandle) -> Result<Value> {
    use std::{sync::mpsc, thread, time::{Duration, Instant}};
    use tauri::{webview::{NewWindowResponse, PageLoadEvent}, WebviewUrl, WebviewWindowBuilder};
    use webview2_com::{CoTaskMemPWSTR, ExecuteScriptCompletedHandler};
    const PAGE: &str = "https://holodori.best/robots.txt";
    const SCRIPT: &str = r#"
      if (window.top === window && location.href === "https://holodori.best/robots.txt") {
        (async () => {
          const fetchPublic = async (path, maxBytes) => {
            const response = await fetch("https://api.holodori.best" + path, {
              credentials: "omit", redirect: "error", signal: AbortSignal.timeout(12000)
            });
            if (!response.ok || !response.headers.get("content-type")?.includes("json")) throw Error("Public catalog unavailable");
            const reader = response.body.getReader();
            const decoder = new TextDecoder();
            const parts = [];
            let bytes = 0;
            while (true) {
              const {done,value} = await reader.read();
              if (done) break;
              bytes += value.byteLength;
              if (bytes > maxBytes) { await reader.cancel(); throw Error("Public catalog too large"); }
              parts.push(decoder.decode(value,{stream:true}));
            }
            return JSON.parse(parts.join("") + decoder.decode());
          };
          try {
            const [data,songs,events,eventList,notices] = await Promise.all([
              fetchPublic("/api/optimizer?lang=eng",16_000_000),
              fetchPublic("/api/songs?lang=eng",3_000_000),
              fetchPublic("/api/optimizer/events",3_000_000),
              fetchPublic("/api/events/list?region=us&language=eng",3_000_000).catch(()=>null),
              fetchPublic("/api/announcements?lang=eng",3_000_000).catch(()=>null)
            ]);
            globalThis.__holodoriPublicOptimizerResult = {data,songs,events,eventList,notices};
          } catch { globalThis.__holodoriPublicOptimizerResult = {error:true}; }
        })();
      }
    "#;
    let url = PAGE.parse::<tauri::Url>().map_err(err)?;
    let window = WebviewWindowBuilder::new(app, "optimizer-catalog-fetch", WebviewUrl::External("about:blank".parse().map_err(err)?))
        .visible(false).focused(false).incognito(true)
        .on_navigation(|url| matches!(url.as_str(), "about:blank" | PAGE))
        .on_page_load(|window, page| {
            if page.event() == PageLoadEvent::Finished && page.url().as_str() == PAGE {
                let _ = window.eval(SCRIPT);
            }
        })
        .on_new_window(|_,_| NewWindowResponse::Deny)
        .on_download(|_,_| false)
        .build().map_err(err)?;
    let outcome = (|| {
        window.navigate(url).map_err(err)?;
        let deadline=Instant::now()+Duration::from_secs(28);
        let probe = r#"location.href === "https://holodori.best/robots.txt" ? globalThis.__holodoriPublicOptimizerResult ?? null : null"#;
        while Instant::now()<deadline {
            let (send,receive)=mpsc::sync_channel(1);
            window.with_webview(move |platform| {
                let fallback=send.clone();
                let submitted=(|| unsafe {
                    let view=platform.controller().CoreWebView2()?;
                    let script=CoTaskMemPWSTR::from(probe);
                    view.ExecuteScript(*script.as_ref().as_pcwstr(),&ExecuteScriptCompletedHandler::create(Box::new(move |status,result|{
                        let _=send.try_send(status.map(|_|result).map_err(err));
                        Ok(())
                    })))
                })();
                if let Err(error)=submitted { let _=fallback.try_send(Err(err(error))); }
            }).map_err(err)?;
            if let Ok(Ok(raw))=receive.recv_timeout(Duration::from_secs(3)) {
                if raw=="null" || raw.is_empty() {
                    thread::sleep(Duration::from_millis(250));
                    continue;
                }
                if raw.len()>LIMIT { return Err("Public optimizer catalog exceeds the download limit.".into()); }
                let value:Value=serde_json::from_str(&raw).map_err(err)?;
                if value["error"]==true { return Err("Public optimizer data could not be reached.".into()); }
                return Ok(value);
            }
            thread::sleep(Duration::from_millis(250));
        }
        Err("Public optimizer catalog download timed out.".into())
    })();
    let _ = window.destroy();
    outcome
}
