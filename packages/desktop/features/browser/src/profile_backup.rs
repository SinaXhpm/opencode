//! Settings › Browser › Export and Import browser data: the built-in browser's profile folder
//! (cookies and sign-ins, site storage, IndexedDB, extension state, preferences) in a
//! password-encrypted `opencode-vault` of kind `browser-profile`. Caches, logs, locks and the
//! engine's scratch folders stay behind.
//!
//! The engine is stopped first, so nothing writes the folder while it is read or replaced, and the
//! open tabs come back on a new engine afterwards. Chromium encrypts cookie values with a key the
//! operating system protects for one user on one machine (DPAPI on Windows), so a Windows export
//! carries that key itself, sealed with the file's password, and the import protects it again for
//! whoever imports it. An import is written beside the profile and swapped in only once the whole
//! file has decrypted and authenticated, so a wrong password or a damaged file changes nothing.

use std::path::PathBuf;
use std::sync::{Arc, Mutex};

use rune::machine::Effects;
use rune::{FileDialogOptions, Tx};
use rune_psychoscript::{Completer, Data};

use super::host::BrowserSurfaceHost;
use super::profile_archive::{Outcome, export, import};

const MIN_PASSWORD: usize = 8;

type Slot = Arc<Mutex<Option<Outcome>>>;

/// One export or import at a time.
#[derive(Default)]
pub enum State {
    #[default]
    Idle,
    /// A Save or Open dialog is up.
    Choosing,
    /// The engine was asked to stop and a worker reads or replaces the profile.
    Working { done: Completer, reopen: bool, outcome: Slot },
}

pub enum Event {
    Choose,
    Dismissed,
    Started { done: Completer, reopen: bool, outcome: Slot },
    Finished(Outcome),
}

pub enum Effect {
    Settle { done: Completer, outcome: Outcome, reopen: bool },
}

impl State {
    pub fn step(&mut self, event: Event) -> Effects<Effect> {
        match (std::mem::take(self), event) {
            (State::Idle, Event::Choose) => {
                *self = State::Choosing;
                Effects::none()
            }
            (State::Choosing, Event::Dismissed) => Effects::none(),
            (State::Choosing, Event::Started { done, reopen, outcome }) => {
                *self = State::Working { done, reopen, outcome };
                Effects::none()
            }
            (State::Working { done, reopen, .. }, Event::Finished(outcome)) => {
                Effects::one(Effect::Settle { done, outcome, reopen })
            }
            (state, _) => {
                *self = state;
                Effects::none()
            }
        }
    }

    pub fn is_idle(&self) -> bool {
        matches!(self, State::Idle)
    }
}

/// Asks where to save, then exports; `done` gets `{ ok, files }`, `{ error }` or `{ cancelled }`.
/// `error` is one of `busy`, `password`, `unsupported`, `empty`, `read`, `write`, `dialog`.
pub fn start_export(app: &mut dyn BrowserSurfaceHost, title: String, password: String, done: Completer, tx: &mut Tx) {
    let profile = match begin_choosing(app, &password) {
        Ok(profile) => profile,
        Err(reason) => return done.complete(failure(reason)),
    };
    let options = FileDialogOptions { title: clean(title), file_name: Some("opencode-browser.ocvault".into()), ..Default::default() }
        .filter("OpenCode", &["ocvault"]);
    app.save_file_dialog(options, tx, Box::new(move |s, picked, _tx| match picked {
        Ok(Some(path)) => start_worker(s, done, move || export(&profile, &path, &password)),
        other => dismiss(s, done, other.is_ok()),
    }));
}

/// Asks for the file, then imports it over the profile; `done` answers as [`start_export`]'s, with
/// `error` also `kind` (not a browser export) or `format` (damaged).
pub fn start_import(app: &mut dyn BrowserSurfaceHost, title: String, password: String, done: Completer, tx: &mut Tx) {
    let profile = match begin_choosing(app, &password) {
        Ok(profile) => profile,
        Err(reason) => return done.complete(failure(reason)),
    };
    let options = FileDialogOptions { title: clean(title), ..Default::default() }.filter("OpenCode", &["ocvault"]);
    app.open_file_dialog(options, tx, Box::new(move |s, picked, _tx| match picked {
        Ok(Some(path)) => start_worker(s, done, move || import(&profile, &path, &password)),
        other => dismiss(s, done, other.is_ok()),
    }));
}

/// Settles a finished export or import and brings the tabs back. True when it did.
pub fn pump(app: &mut dyn BrowserSurfaceHost) -> bool {
    let State::Working { outcome, .. } = &app.browser().cookies.backup else { return false };
    let finished = outcome.lock().ok().and_then(|mut slot| slot.take());
    let Some(finished) = finished else { return false };
    for Effect::Settle { done, outcome, reopen } in app.browser_mut().cookies.backup.step(Event::Finished(finished)) {
        if reopen {
            app.browser_mut().host.reopen_tabs_after_stop();
        }
        done.complete(match outcome {
            Ok(files) => map([("ok", Data::Bool(true)), ("files", Data::Number(files as f64))]),
            Err(reason) => failure(reason),
        });
    }
    true
}

fn begin_choosing(app: &mut dyn BrowserSurfaceHost, password: &str) -> Result<PathBuf, &'static str> {
    if !app.browser().cookies.backup.is_idle() {
        return Err("busy");
    }
    if app.use_mock_browser() || app.browser_unsupported() {
        return Err("unsupported");
    }
    if password.chars().count() < MIN_PASSWORD {
        return Err("password");
    }
    let profile = app.browser().host.engine_profile_dir().ok_or("unsupported")?;
    let _ = app.browser_mut().cookies.backup.step(Event::Choose);
    Ok(profile)
}

fn dismiss(app: &mut dyn BrowserSurfaceHost, done: Completer, cancelled: bool) {
    let _ = app.browser_mut().cookies.backup.step(Event::Dismissed);
    done.complete(if cancelled { map([("cancelled", Data::Bool(true))]) } else { failure("dialog") });
}

/// Stops the engine and runs `work` on its own thread, which wakes the app once it is done.
fn start_worker(app: &mut dyn BrowserSurfaceHost, done: Completer, work: impl FnOnce() -> Outcome + Send + 'static) {
    let host = &mut app.browser_mut().host;
    let reopen = !host.tabs().is_empty();
    host.shutdown_sidecar();
    let outcome: Slot = Arc::default();
    let filled = Arc::clone(&outcome);
    let waker = app.raw_waker();
    let spawned = std::thread::Builder::new().name("browser-profile-backup".into()).spawn(move || {
        let result = work();
        if let Ok(mut slot) = filled.lock() {
            *slot = Some(result);
        }
        if let Some(wake) = &waker {
            wake();
        }
    });
    if spawned.is_err() {
        let _ = app.browser_mut().cookies.backup.step(Event::Dismissed);
        if reopen {
            app.browser_mut().host.reopen_tabs_after_stop();
        }
        return done.complete(failure("busy"));
    }
    let _ = app.browser_mut().cookies.backup.step(Event::Started { done, reopen, outcome });
}

fn clean(title: String) -> String {
    title.chars().filter(|c| !c.is_control()).take(200).collect()
}

fn map<const N: usize>(pairs: [(&str, Data); N]) -> Data {
    Data::Map(pairs.into_iter().map(|(k, v)| (k.to_owned(), v)).collect())
}

fn failure(reason: &str) -> Data {
    map([("error", Data::String(reason.into()))])
}
