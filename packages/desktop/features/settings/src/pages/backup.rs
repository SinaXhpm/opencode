//! Settings › Providers › Export accounts and Import accounts: the server's saved accounts (keys,
//! sign-ins and their proxies, as `GET /api/credential` lists them) written to a password-encrypted
//! file and read back. The file is an `opencode-vault` of kind `accounts`, the format of the CLI's
//! `opencode auth export`, so either side opens the other's; an unencrypted `auth export --plain`
//! file imports too.

use std::path::PathBuf;
use std::sync::Arc;

use opencode_i18n::t;
use opencode_kit::client::Server;
use opencode_ui::palette::{Pal, kit};
use opencode_ui::widgets::{self, DialogSize, Fit, button, dialog_window, sized_modal};
use rune::machine::Effects;
use rune::{Cx, El, TextEdit, TextStyle, Tx, col, row, spacer, text};
use rune_kit::ButtonVariant;
use rune_theme_opencode::icons as ic;
use serde_json::{Value, json};

use super::BODY;
use crate::ACCOUNT_BACKUP_OVERLAY_ID;
use crate::host::SettingsHost;
use crate::jobs::{SettingsJob, SettingsRequest};

const DIALOG_TITLE: TextStyle = TextStyle::new(15.0, 530.0).lh(20.0).tracking(-0.13);
/// An accounts file is a few KiB; anything far larger is not one.
const MAX_FILE: usize = 16 * 1024 * 1024;
const MIN_PASSWORD: usize = 8;

/// The export or import dialog. Nothing is on screen while a file dialog is open.
#[derive(Default)]
pub enum State {
    #[default]
    Idle,
    /// Choosing the password of an export to `path`.
    Export { path: PathBuf, password: Box<TextEdit>, repeat: Box<TextEdit>, error: Option<&'static str> },
    /// Typing the password of the encrypted file `data`.
    Import { data: Arc<[u8]>, password: Box<TextEdit>, error: Option<&'static str> },
    /// The export or import runs off the UI thread; an import keeps its file to ask again.
    Working(Job),
}

pub enum Job {
    Export,
    Import { data: Arc<[u8]> },
}

pub enum Event {
    /// The Save dialog picked where the export goes.
    ExportTo(PathBuf),
    /// The picked file was read: encrypted, so its password is asked, or plain and imported now.
    Read(Arc<[u8]>),
    Submit,
    Cancel,
    Finished(Outcome),
}

#[derive(Clone, Debug)]
pub enum Outcome {
    Exported(usize),
    Imported { imported: usize, skipped: usize },
    WrongPassword,
    Failed(String),
}

pub enum Effect {
    Run(Request),
    Notify(Outcome),
}

/// Off-thread work, run through [`SettingsRequest::AccountBackup`].
#[derive(Clone, Debug)]
pub enum Request {
    Read { handle: rune::FileHandle },
    Export { path: PathBuf, password: Password },
    Import { data: Arc<[u8]>, password: Option<Password> },
}

#[derive(Clone, Debug)]
pub enum Reply {
    Read(Result<Arc<[u8]>, String>),
    Finished(Outcome),
}

/// A typed password, kept out of `Debug` output.
#[derive(Clone)]
pub struct Password(Arc<str>);

impl std::fmt::Debug for Password {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("Password(..)")
    }
}

impl State {
    pub fn step(&mut self, event: Event) -> Effects<Effect> {
        match (std::mem::take(self), event) {
            (State::Idle, Event::ExportTo(path)) => {
                *self = State::Export { path, password: focused(), repeat: Box::default(), error: None };
                Effects::none()
            }
            (State::Idle, Event::Read(data)) if opencode_vault::is_vault(&data) => {
                *self = State::Import { data, password: focused(), error: None };
                Effects::none()
            }
            (State::Idle, Event::Read(data)) => {
                *self = State::Working(Job::Import { data: data.clone() });
                Effects::one(Effect::Run(Request::Import { data, password: None }))
            }
            (State::Export { path, password, repeat, .. }, Event::Submit) => {
                let error = if password.text.chars().count() < MIN_PASSWORD {
                    Some(t!("rune.settings.providers.backup.tooShort"))
                } else if password.text != repeat.text {
                    Some(t!("rune.settings.providers.backup.mismatch"))
                } else {
                    None
                };
                if error.is_some() {
                    *self = State::Export { path, password, repeat, error };
                    return Effects::none();
                }
                *self = State::Working(Job::Export);
                Effects::one(Effect::Run(Request::Export { path, password: secret(password) }))
            }
            (State::Import { data, password, .. }, Event::Submit) if !password.text.is_empty() => {
                *self = State::Working(Job::Import { data: data.clone() });
                Effects::one(Effect::Run(Request::Import { data, password: Some(secret(password)) }))
            }
            (State::Working(Job::Import { data }), Event::Finished(Outcome::WrongPassword)) => {
                let error = Some(t!("rune.settings.providers.backup.wrongPassword"));
                *self = State::Import { data, password: focused(), error };
                Effects::none()
            }
            (State::Working(_), Event::Finished(outcome)) => Effects::one(Effect::Notify(outcome)),
            (State::Export { .. } | State::Import { .. }, Event::Cancel) => Effects::none(),
            (state, _) => {
                *self = state;
                Effects::none()
            }
        }
    }

    pub fn blur(&mut self) {
        match self {
            State::Export { password, repeat, .. } => {
                password.focused = false;
                repeat.focused = false;
            }
            State::Import { password, .. } => password.focused = false,
            State::Idle | State::Working(_) => {}
        }
    }

    fn field_mut(&mut self, second: bool) -> Option<&mut TextEdit> {
        match self {
            State::Export { repeat, .. } if second => Some(repeat),
            State::Export { password, .. } | State::Import { password, .. } => Some(password),
            State::Idle | State::Working(_) => None,
        }
    }

    fn open(&self) -> bool {
        !matches!(self, State::Idle)
    }
}

fn focused() -> Box<TextEdit> {
    let mut field = TextEdit::new("");
    field.focused = true;
    Box::new(field)
}

/// Takes the typed password out of its field, which is dropped with it.
fn secret(field: Box<TextEdit>) -> Password {
    Password(Arc::from(field.text.as_str()))
}

/// Steps the dialog and runs what it asks for: the overlay, the off-thread job, the toast.
pub fn dispatch(s: &mut dyn SettingsHost, event: Event, tx: &mut Tx) {
    tx.instant();
    let was_open = s.settings_pages().backup.open();
    let effects = s.settings_pages_mut().backup.step(event);
    let is_open = s.settings_pages().backup.open();
    if !was_open && is_open {
        s.on_overlay_opened(ACCOUNT_BACKUP_OVERLAY_ID, tx.focused().map(str::to_owned));
    } else if was_open && !is_open {
        s.on_overlay_closed(ACCOUNT_BACKUP_OVERLAY_ID);
    }
    for effect in effects {
        match effect {
            Effect::Run(request) => run(s, request),
            Effect::Notify(outcome) => notify(s, outcome),
        }
    }
}

fn run(s: &mut dyn SettingsHost, request: Request) {
    let server = s.settings_pages().server.key.clone();
    s.spawn_job(SettingsJob::ForServer { server, request: SettingsRequest::AccountBackup(request) });
}

fn notify(s: &mut dyn SettingsHost, outcome: Outcome) {
    match outcome {
        Outcome::Exported(count) => s.toast_succeed(
            t!("rune.settings.providers.backup.exported.title").into(),
            t!("rune.settings.providers.backup.exported.description", count = count),
        ),
        Outcome::Imported { imported, skipped } => {
            s.toast_succeed(
                t!("rune.settings.providers.backup.imported.title").into(),
                t!("rune.settings.providers.backup.imported.description", imported = imported, skipped = skipped),
            );
            s.sync_catalogs(None);
        }
        Outcome::WrongPassword => s.toast_fail(
            t!("common.requestFailed").into(),
            t!("rune.settings.providers.backup.wrongPassword").into(),
        ),
        Outcome::Failed(error) => s.toast_fail(t!("common.requestFailed").into(), error),
    }
}

/// Applies a [`Reply`] on the UI thread.
pub fn apply(s: &mut dyn SettingsHost, reply: Reply, tx: &mut Tx) {
    match reply {
        Reply::Read(Ok(data)) => dispatch(s, Event::Read(data), tx),
        Reply::Read(Err(error)) => s.toast_fail(t!("common.requestFailed").into(), error),
        Reply::Finished(outcome) => dispatch(s, Event::Finished(outcome), tx),
    }
}

/// The header's Export and Import buttons; the browser build has neither.
pub fn actions<H: SettingsHost + 'static>(p: &Pal) -> Option<El> {
    if cfg!(target_arch = "wasm32") {
        return None;
    }
    let k = &kit(p);
    let export = button(t!("rune.settings.providers.backup.export"), ButtonVariant::Neutral)
        .icon(&ic::DOWNLOAD)
        .on_press(|s: &mut H, tx: &mut Tx| choose_export::<H>(s, tx))
        .build(k)
        .key("settings-accounts-export");
    let import = button(t!("rune.settings.providers.backup.import"), ButtonVariant::Neutral)
        .on_press(|s: &mut H, tx: &mut Tx| choose_import::<H>(s, tx))
        .build(k)
        .key("settings-accounts-import");
    Some(row().center_y().gap(8.0).child(import).child(export))
}

fn choose_export<H: SettingsHost + 'static>(s: &mut H, tx: &mut Tx) {
    if !matches!(s.settings_pages().backup, State::Idle) {
        return;
    }
    let options = rune::FileDialogOptions {
        title: t!("rune.settings.providers.backup.exportTitle").into(),
        file_name: Some("opencode-accounts.ocvault".into()),
        ..Default::default()
    }
    .filter(t!("rune.settings.providers.backup.fileType"), &["ocvault"]);
    tx.save_file(options, |s: &mut H, answer, tx: &mut Tx| match answer {
        Ok(Some(path)) => dispatch(s, Event::ExportTo(path), tx),
        Ok(None) => {}
        Err(error) => s.toast_fail(t!("rune.status.filePickerFailed").into(), error.to_string()),
    });
}

fn choose_import<H: SettingsHost + 'static>(s: &mut H, tx: &mut Tx) {
    if !matches!(s.settings_pages().backup, State::Idle) {
        return;
    }
    let options = rune::FileDialogOptions {
        title: t!("rune.settings.providers.backup.importTitle").into(),
        ..Default::default()
    }
    .filter(t!("rune.settings.providers.backup.fileType"), &["ocvault", "json"]);
    tx.pick_file(options, |s: &mut H, answer, _tx: &mut Tx| match answer {
        Ok(Some(handle)) => run(s, Request::Read { handle }),
        Ok(None) => {}
        Err(error) => s.toast_fail(t!("rune.status.filePickerFailed").into(), error.to_string()),
    });
}

/// The dialog, while one is open.
pub fn dialog<H: SettingsHost + 'static>(s: &H, p: &Pal, cx: &Cx<H>) -> Vec<El> {
    let (title, description, fields, error, busy) = match &s.settings_pages().backup {
        State::Idle => return vec![],
        State::Export { password, repeat, error, .. } => (
            t!("rune.settings.providers.backup.exportTitle"),
            t!("rune.settings.providers.backup.exportDescription"),
            vec![field::<H>(p, password, false, t!("rune.settings.providers.backup.password")), field::<H>(p, repeat, true, t!("rune.settings.providers.backup.repeat"))],
            *error,
            false,
        ),
        State::Import { password, error, .. } => (
            t!("rune.settings.providers.backup.importTitle"),
            t!("rune.settings.providers.backup.importDescription"),
            vec![field::<H>(p, password, false, t!("rune.settings.providers.backup.password"))],
            *error,
            false,
        ),
        State::Working(Job::Export) => (t!("rune.settings.providers.backup.exportTitle"), t!("rune.settings.providers.backup.working"), vec![], None, true),
        State::Working(Job::Import { .. }) => (t!("rune.settings.providers.backup.importTitle"), t!("rune.settings.providers.backup.working"), vec![], None, true),
    };
    let k = &kit(p);
    let cancel = |s: &mut H, tx: &mut Tx| dispatch(s, Event::Cancel, tx);
    let cancel_btn = button(t!("common.cancel"), ButtonVariant::Ghost).disabled(busy).on_press(cancel).build(k).key("account-backup-cancel");
    let action = if matches!(s.settings_pages().backup, State::Export { .. } | State::Working(Job::Export)) {
        t!("rune.settings.providers.backup.export")
    } else {
        t!("rune.settings.providers.backup.import")
    };
    let submit_btn = button(action, if busy { ButtonVariant::Loading } else { ButtonVariant::Contrast })
        .disabled(busy)
        .on_press(|s: &mut H, tx: &mut Tx| dispatch(s, Event::Submit, tx))
        .build(k)
        .key("account-backup-submit");
    let body = col().w_full().px(16.0).gap(12.0)
        .child(text(description).font(BODY).color(p.muted).wrap())
        .children(fields)
        .children(error.map(|error| text(error).font(BODY).color(p.danger).wrap().key("account-backup-error")));
    let card = widgets::overlay(p, col())
        .key("account-backup")
        .role("dialog")
        .label_static(title)
        .radius(12.0)
        .fill(p.layer1)
        .modal_tx(true, cancel)
        .child(row().w_full().padding(16.0).child(text(title).font(DIALOG_TITLE).color(p.text)))
        .child(body)
        .child(row().w_full().padding(16.0).gap(8.0).child(spacer()).child(cancel_btn).child(submit_btn));
    sized_modal("account-backup-modal", p, DialogSize::Normal, Fit::Content, dialog_window(cx, s.zoom()), card)
}

fn field<H: SettingsHost + 'static>(p: &Pal, edit: &TextEdit, second: bool, label: &'static str) -> El {
    rune_kit::TextInput::new(edit)
        .large()
        .width(None)
        .label(label)
        .placeholder(label)
        .spellcheck(false)
        .selection_style(p.field_selection)
        .secure()
        .on_edit_opt(move |s: &mut H| s.settings_pages_mut().backup.field_mut(second))
        .on_submit(|s: &mut H, tx: &mut Tx| dispatch(s, Event::Submit, tx))
        .build(&kit(p))
        .key(if second { "account-backup-repeat" } else { "account-backup-password" })
}

/// Runs a [`Request`] off the UI thread.
pub async fn execute(srv: &Server, request: Request) -> Reply {
    match request {
        Request::Read { handle } => Reply::Read(match handle.read_range(0, MAX_FILE + 1).await {
            Ok(bytes) if bytes.len() > MAX_FILE => Err(t!("rune.settings.providers.backup.notAccounts").into()),
            Ok(bytes) => Ok(bytes.into()),
            Err(error) => Err(error.to_string()),
        }),
        Request::Export { path, password } => Reply::Finished(match export(srv, path, &password.0).await {
            Ok(count) => Outcome::Exported(count),
            Err(error) => Outcome::Failed(error),
        }),
        Request::Import { data, password } => Reply::Finished(import(srv, &data, password.as_ref().map(|p| &*p.0)).await),
    }
}

async fn export(srv: &Server, path: PathBuf, password: &str) -> Result<usize, String> {
    let listed = srv.call("GET", "/api/credential", None).await?;
    let accounts = listed.get("data").and_then(Value::as_array).ok_or_else(|| t!("common.requestFailed").to_owned())?;
    let json = serde_json::to_vec_pretty(accounts).map_err(|e| e.to_string())?;
    let sealed = seal(password, &json)?;
    write_private(&path, &sealed).map_err(|e| e.to_string())?;
    Ok(accounts.len())
}

fn seal(password: &str, json: &[u8]) -> Result<Vec<u8>, String> {
    opencode_vault::seal(opencode_vault::Kind::Accounts, password, json).map_err(|e| e.to_string())
}

/// Writes the export readable by its owner only where the system has such modes.
fn write_private(path: &std::path::Path, data: &[u8]) -> std::io::Result<()> {
    use std::io::Write as _;
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create(true).truncate(true);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
    let mut file = options.open(path)?;
    file.write_all(data)?;
    file.sync_all()
}

/// Creates each account the server doesn't have yet, keeping its current selections: only an
/// integration new to it adopts the file's selected account.
async fn import(srv: &Server, data: &[u8], password: Option<&str>) -> Outcome {
    let json = match password {
        Some(password) => match open(password, data) {
            Ok(json) => json,
            Err(outcome) => return outcome,
        },
        None => data.to_vec(),
    };
    let Ok(Value::Array(entries)) = serde_json::from_slice::<Value>(&json) else {
        return Outcome::Failed(t!("rune.settings.providers.backup.notAccounts").into());
    };
    let existing = match srv.call("GET", "/api/credential", None).await {
        Ok(listed) => listed.get("data").and_then(Value::as_array).cloned().unwrap_or_default(),
        Err(error) => return Outcome::Failed(error),
    };
    let field = |entry: &Value, key: &str| entry.get(key).and_then(Value::as_str).map(str::to_owned);
    let ids: Vec<String> = existing.iter().filter_map(|e| field(e, "id")).collect();
    let integrations: Vec<String> = existing.iter().filter_map(|e| field(e, "integrationID")).collect();
    let (mut imported, mut skipped) = (0, 0);
    for entry in &entries {
        let (Some(id), Some(integration), Some(value)) = (field(entry, "id"), field(entry, "integrationID"), entry.get("value")) else {
            return Outcome::Failed(t!("rune.settings.providers.backup.notAccounts").into());
        };
        if ids.contains(&id) {
            skipped += 1;
            continue;
        }
        let active = entry.get("active").and_then(Value::as_bool).unwrap_or(false);
        let mut body = json!({
            "id": id,
            "integrationID": integration,
            "label": field(entry, "label").unwrap_or_else(|| "default".into()),
            "value": value,
            "activate": active && !integrations.contains(&integration),
        });
        if let Some(proxy) = entry.pointer("/experimental/proxy").and_then(Value::as_str) {
            body["experimental"] = json!({ "proxy": proxy });
        }
        if let Err(error) = srv.call("POST", "/api/credential", Some(body)).await {
            return Outcome::Failed(error);
        }
        imported += 1;
    }
    Outcome::Imported { imported, skipped }
}

fn open(password: &str, data: &[u8]) -> Result<Vec<u8>, Outcome> {
    opencode_vault::open(opencode_vault::Kind::Accounts, password, data).map_err(|error| match error {
        opencode_vault::Error::Password => Outcome::WrongPassword,
        opencode_vault::Error::Kind(_) => Outcome::Failed(t!("rune.settings.providers.backup.notAccounts").into()),
        other => Outcome::Failed(other.to_string()),
    })
}
