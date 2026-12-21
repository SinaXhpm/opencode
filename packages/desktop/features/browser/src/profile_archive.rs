//! The disk side of Settings › Browser's Export and Import browser data (`profile_backup`): the
//! profile folder packed into, and unpacked from, an `opencode-vault` of kind `browser-profile`.
//!
//! Inside the vault: `OCPROF` 0x01, then records until `END`: a file is `FILE`, its path (u16 BE
//! length, `/`-separated, relative to the profile), its size (u64 BE) and its bytes; `KEY` carries
//! Chromium's cookie key (u16 BE length and bytes), unprotected, on Windows only.

use std::fs::{self, File};
use std::io::{self, BufReader, BufWriter, Read, Write};
use std::path::{Path, PathBuf};
use std::time::Duration;

use opencode_vault::{Kind, Reader, Writer};

const MAGIC: &[u8; 7] = b"OCPROF\x01";
const END: u8 = 0;
const FILE: u8 = 1;
const KEY: u8 = 2;
/// How long the engine gets to let go of the profile after it is asked to stop.
const RELEASE_WAIT: Duration = Duration::from_secs(30);
const MAX_PATH: usize = 1024;
/// Rebuilt by the engine, held open by it, or only its own scratch: never exported.
const SKIP_TOP: [&str; 20] = [
    "engine.lock", "debug.log", "engine-host.log", "engine-host.prev.log", "engine-stderr.log",
    "engine-stderr.prev.log", "lockfile", "SingletonLock", "SingletonCookie", "SingletonSocket", "Temp",
    "opencode-page-downloads", "opencode-page-uploads", "Crashpad", "GrShaderCache", "ShaderCache",
    "GraphiteDawnCache", "component_crx_cache", "extensions_crx_cache", "Safe Browsing",
];
const SKIP_ANYWHERE: [&str; 9] = [
    "Cache", "Code Cache", "GPUCache", "DawnCache", "DawnGraphiteCache", "DawnWebGPUCache", "CacheStorage",
    "ScriptCache", "blob_storage",
];

/// Files written or read, or why not: `busy`, `empty`, `read`, `write`, `password`, `kind`, `format`.
pub type Outcome = Result<u64, &'static str>;

pub fn export(profile: &Path, out: &Path, password: &str) -> Outcome {
    if !profile.is_dir() {
        return Err("empty");
    }
    if !browser_pane::profile::wait_until_free(profile, RELEASE_WAIT) {
        return Err("busy");
    }
    // Held while reading, so an engine started meanwhile takes a throwaway profile instead.
    let _lock = browser_pane::profile::try_lock_exclusive(profile).ok_or("busy")?;
    let partial = out.with_extension("ocvault.partial");
    let written = write_export(profile, &partial, password);
    match written {
        Ok(files) => fs::rename(&partial, out).map(|()| files).map_err(|_| "write"),
        Err(reason) => {
            fs::remove_file(&partial).ok();
            Err(reason)
        }
    }
}

fn write_export(profile: &Path, out: &Path, password: &str) -> Outcome {
    let mut file = BufWriter::new(File::create(out).map_err(|_| "write")?);
    let mut vault = Writer::new(&mut file, Kind::BrowserProfile, password).map_err(|_| "write")?;
    vault.write_all(MAGIC).map_err(|_| "write")?;
    if let Some(key) = cookie_key(profile) {
        let len = u16::try_from(key.len()).map_err(|_| "read")?;
        vault.write_all(&[KEY]).and_then(|()| vault.write_all(&len.to_be_bytes())).and_then(|()| vault.write_all(&key)).map_err(|_| "write")?;
    }
    let mut files = 0u64;
    let mut stack = vec![(profile.to_path_buf(), String::new())];
    while let Some((dir, prefix)) = stack.pop() {
        for entry in fs::read_dir(&dir).map_err(|_| "read")? {
            let entry = entry.map_err(|_| "read")?;
            let kind = entry.file_type().map_err(|_| "read")?;
            // A name that isn't Unicode can't be named in the file, and links are not followed.
            let Some(name) = entry.file_name().to_str().map(str::to_owned) else { continue };
            if kind.is_symlink() || skipped(&prefix, &name) {
                continue;
            }
            let rel = if prefix.is_empty() { name } else { [prefix.as_str(), "/", &name].concat() };
            if kind.is_dir() {
                stack.push((entry.path(), rel));
            } else if kind.is_file() {
                write_file(&mut vault, &entry.path(), &rel)?;
                files += 1;
            }
        }
    }
    vault.write_all(&[END]).map_err(|_| "write")?;
    vault.finish().map_err(|_| "write")?;
    file.into_inner().map_err(|_| "write")?.sync_all().map_err(|_| "write")?;
    Ok(files)
}

fn skipped(prefix: &str, name: &str) -> bool {
    (prefix.is_empty() && (SKIP_TOP.contains(&name) || name.starts_with(".ext-exempt-"))) || SKIP_ANYWHERE.contains(&name)
}

fn write_file(vault: &mut Writer<'_>, path: &Path, rel: &str) -> Result<(), &'static str> {
    let source = File::open(path).map_err(|_| "read")?;
    let size = source.metadata().map_err(|_| "read")?.len();
    let len = u16::try_from(rel.len()).ok().filter(|&len| (len as usize) <= MAX_PATH).ok_or("read")?;
    let mut head = Vec::with_capacity(1 + 2 + rel.len() + 8);
    head.push(FILE);
    head.extend_from_slice(&len.to_be_bytes());
    head.extend_from_slice(rel.as_bytes());
    head.extend_from_slice(&size.to_be_bytes());
    vault.write_all(&head).map_err(|_| "write")?;
    let copied = io::copy(&mut source.take(size), vault).map_err(|_| "read")?;
    if copied == size { Ok(()) } else { Err("read") }
}

pub fn import(profile: &Path, input: &Path, password: &str) -> Outcome {
    let staging = sibling(profile, "import");
    fs::remove_dir_all(&staging).ok();
    let unpacked = unpack(input, &staging, password);
    let files = match unpacked {
        Ok(files) => files,
        Err(reason) => {
            fs::remove_dir_all(&staging).ok();
            return Err(reason);
        }
    };
    if !browser_pane::profile::wait_until_free(profile, RELEASE_WAIT) {
        fs::remove_dir_all(&staging).ok();
        return Err("busy");
    }
    // The folder can't be renamed while `engine.lock` in it is open, so it is swapped unlocked
    // right after the engine let go; an engine starting in between keeps it open and the swap fails.
    let replaced = sibling(profile, "replaced");
    fs::remove_dir_all(&replaced).ok();
    if profile.exists() && fs::rename(profile, &replaced).is_err() {
        fs::remove_dir_all(&staging).ok();
        return Err("busy");
    }
    if fs::rename(&staging, profile).is_err() {
        fs::rename(&replaced, profile).ok();
        fs::remove_dir_all(&staging).ok();
        return Err("write");
    }
    fs::remove_dir_all(&replaced).ok();
    Ok(files)
}

fn unpack(input: &Path, staging: &Path, password: &str) -> Outcome {
    let mut file = BufReader::new(File::open(input).map_err(|_| "read")?);
    let mut vault = Reader::new(&mut file, Kind::BrowserProfile, password).map_err(|error| match error {
        opencode_vault::Error::Password => "password",
        opencode_vault::Error::Kind(_) => "kind",
        opencode_vault::Error::Io(_) => "read",
        _ => "format",
    })?;
    let mut magic = [0u8; MAGIC.len()];
    vault.read_exact(&mut magic).map_err(|_| "format")?;
    if &magic != MAGIC {
        return Err("format");
    }
    fs::create_dir_all(staging).map_err(|_| "write")?;
    let (mut files, mut key) = (0u64, None);
    loop {
        match read_array::<1>(&mut vault)?[0] {
            END => break,
            KEY => {
                let len = u16::from_be_bytes(read_array(&mut vault)?) as usize;
                key = Some(read_bytes(&mut vault, len)?);
            }
            FILE => {
                let len = u16::from_be_bytes(read_array(&mut vault)?) as usize;
                let rel = String::from_utf8(read_bytes(&mut vault, len)?).map_err(|_| "format")?;
                let target = safe_join(staging, &rel).ok_or("format")?;
                let size = u64::from_be_bytes(read_array(&mut vault)?);
                if let Some(parent) = target.parent() {
                    fs::create_dir_all(parent).map_err(|_| "write")?;
                }
                let mut out = BufWriter::new(File::create(&target).map_err(|_| "write")?);
                let copied = io::copy(&mut (&mut vault).take(size), &mut out).map_err(|_| "format")?;
                out.flush().map_err(|_| "write")?;
                if copied != size {
                    return Err("format");
                }
                files += 1;
            }
            _ => return Err("format"),
        }
    }
    // Reading to the end authenticates the last segment, so a file cut after `END` fails here.
    if vault.read(&mut [0u8; 1]).map_err(|_| "format")? != 0 {
        return Err("format");
    }
    if let Some(key) = key {
        store_cookie_key(staging, &key)?;
    }
    Ok(files)
}

/// `staging/rel` when every part of `rel` is a plain name, so a crafted file can't write outside.
fn safe_join(staging: &Path, rel: &str) -> Option<PathBuf> {
    if rel.is_empty() || rel.len() > MAX_PATH {
        return None;
    }
    let mut path = staging.to_path_buf();
    for part in rel.split('/') {
        let plain = !part.is_empty()
            && part != "."
            && part != ".."
            && !part.contains(['\\', ':', '\0'])
            && !part.ends_with(['.', ' ']);
        if !plain {
            return None;
        }
        path.push(part);
    }
    Some(path)
}

fn read_array<const N: usize>(input: &mut Reader<'_>) -> Result<[u8; N], &'static str> {
    let mut bytes = [0u8; N];
    input.read_exact(&mut bytes).map_err(|_| "format")?;
    Ok(bytes)
}

fn read_bytes(input: &mut Reader<'_>, len: usize) -> Result<Vec<u8>, &'static str> {
    let mut bytes = vec![0u8; len];
    input.read_exact(&mut bytes).map_err(|_| "format")?;
    Ok(bytes)
}

/// `browser-profile-<tag>.<what>`, beside the profile.
fn sibling(profile: &Path, what: &str) -> PathBuf {
    let mut name = profile.file_name().unwrap_or_default().to_os_string();
    name.push(".");
    name.push(what);
    profile.with_file_name(name)
}

/// Chromium's cookie key from `Local State`, unprotected for this user (Windows only).
#[cfg(windows)]
fn cookie_key(profile: &Path) -> Option<Vec<u8>> {
    use base64::Engine as _;
    let state: serde_json::Value = serde_json::from_slice(&fs::read(profile.join("Local State")).ok()?).ok()?;
    let encoded = state.pointer("/os_crypt/encrypted_key")?.as_str()?;
    let blob = base64::engine::general_purpose::STANDARD.decode(encoded).ok()?;
    browser_pane::cookies::sources::dpapi_unprotect(blob.strip_prefix(b"DPAPI")?)
}

#[cfg(not(windows))]
fn cookie_key(_profile: &Path) -> Option<Vec<u8>> {
    None
}

/// Protects the exported cookie key for this user and writes it into the imported `Local State`.
#[cfg(windows)]
fn store_cookie_key(staging: &Path, key: &[u8]) -> Result<(), &'static str> {
    use base64::Engine as _;
    let path = staging.join("Local State");
    let mut state = fs::read(&path)
        .ok()
        .and_then(|bytes| serde_json::from_slice::<serde_json::Value>(&bytes).ok())
        .filter(serde_json::Value::is_object)
        .unwrap_or_else(|| serde_json::json!({}));
    let protected = browser_pane::cookies::sources::dpapi_protect(key).ok_or("write")?;
    let encoded = base64::engine::general_purpose::STANDARD.encode([b"DPAPI".as_slice(), &protected].concat());
    if !state["os_crypt"].is_object() {
        state["os_crypt"] = serde_json::json!({});
    }
    state["os_crypt"]["encrypted_key"] = serde_json::Value::String(encoded);
    fs::write(&path, serde_json::to_vec(&state).map_err(|_| "write")?).map_err(|_| "write")
}

/// Elsewhere the key lives in the system key store, not the profile, so it isn't carried over.
#[cfg(not(windows))]
fn store_cookie_key(_staging: &Path, _key: &[u8]) -> Result<(), &'static str> {
    Ok(())
}
