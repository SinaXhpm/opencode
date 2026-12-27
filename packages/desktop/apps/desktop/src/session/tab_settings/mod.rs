//! Tab settings…, in every tab's menu and a session's header ([`button`]): the provider and
//! model the tab uses, which of the provider's accounts, and the proxy its messages go through.
//! The server keeps a session's account and proxy ([`SessionSetup`]); a new-session tab's wait
//! here for its first prompt ([`draft`]). The model is the composer's own pick, made from here.

mod button;
mod draft;
#[cfg(all(not(target_arch = "wasm32"), feature = "stories"))]
mod story;
mod view;

use opencode_feature_settings::pages::provider_config;
use opencode_i18n::t;
use opencode_kernel::{AppOverlays as _, Feature, KernelBuilder, OverlayRegistration, Slot};
use opencode_kit::model::ModelRef;
use opencode_kit::servers::ServerKey;
use opencode_kit::session_setup::SessionSetup;
use opencode_kit::wire_error::WireError;
use rune::{TextEdit, Tx};

use crate::pickers::{Effort, PickerHost as _, Selection};
use crate::session_menu::Line;
use crate::{App, popup};

pub(crate) use button::button;
pub(crate) use draft::for_prompt;

const OVERLAY_ID: &str = "dialog.tab_settings";
const MENU_ID: &str = "tab-settings";

static TAB_SETTINGS: Slot<State> = Slot::new();

#[derive(Default)]
enum State {
    #[default]
    Closed,
    Reading(Box<Form>),
    Editing(Box<Form>),
    Saving(Box<Form>),
}

struct Form {
    server: ServerKey,
    /// The session's ID, or the draft's.
    id: String,
    draft: bool,
    agent: String,
    /// The model picked here; none while the tab keeps its own.
    model: Option<ModelRef>,
    /// The account and proxy the tab has; none until they're read, or when they can't be.
    saved: Option<SessionSetup>,
    /// `saved` with the accounts picked here. Its proxy is in the field.
    setup: SessionSetup,
    proxy: TextEdit,
    error: Option<String>,
}

impl State {
    fn form(&self) -> Option<&Form> {
        match self {
            State::Closed => None,
            State::Reading(form) | State::Editing(form) | State::Saving(form) => Some(form),
        }
    }

    fn editing(&mut self) -> Option<&mut Form> {
        match self {
            State::Editing(form) => Some(form),
            _ => None,
        }
    }

    /// The form waiting for `id`'s answer from `server`; it's closed until it's put back.
    fn take_waiting(&mut self, server: &ServerKey, id: &str) -> Option<Box<Form>> {
        match self {
            State::Reading(form) | State::Saving(form) if form.server == *server && form.id == id => {}
            _ => return None,
        }
        match std::mem::take(self) {
            State::Reading(form) | State::Saving(form) => Some(form),
            State::Closed | State::Editing(_) => None,
        }
    }
}

impl Form {
    fn show(&mut self, setup: SessionSetup) {
        self.proxy = TextEdit::new(setup.proxy.as_deref().unwrap_or_default());
        self.setup = setup.clone();
        self.saved = Some(setup);
    }

    /// What Save sets the tab to.
    fn wanted(&self) -> SessionSetup {
        let proxy = provider_config::address(&self.proxy.text);
        SessionSetup { accounts: self.setup.accounts.clone(), proxy: (!proxy.is_empty()).then_some(proxy) }
    }
}

pub(crate) fn menu_line() -> Line {
    Line::Extra(popup::Item::new(MENU_ID, t!("rune.tabs.settings")))
}

/// Runs [`menu_line`]; `false` for another ID.
pub(crate) fn run_menu(s: &mut App, uid: &str, id: &str, tx: &mut Tx) -> bool {
    if id != MENU_ID {
        return false;
    }
    open(s, uid, tx);
    true
}

/// Shows tab `uid` with its settings over it: the models listed are the shown tab's.
fn open(s: &mut App, uid: &str, tx: &mut Tx) {
    let Some(tab) = s.tab(uid).cloned() else { return };
    s.select_tab(uid, tx);
    tx.instant();
    s.composer.focused = false;
    s.search.focused = false;
    let draft = tab.is_draft();
    let mut form = Box::new(Form {
        agent: s.selection().agent,
        server: tab.server.clone(),
        id: tab.id.clone(),
        draft,
        model: None,
        saved: None,
        setup: SessionSetup::default(),
        proxy: TextEdit::new(""),
        error: None,
    });
    let read = draft.then(|| draft::read(&form.id)).or_else(|| (!s.live()).then(SessionSetup::default));
    let state = s.kernel.slots.get_mut(&TAB_SETTINGS);
    match read {
        Some(setup) => {
            form.show(setup);
            *state = State::Editing(form);
        }
        None => {
            let (server, id) = (form.server.clone(), form.id.clone());
            *state = State::Reading(form);
            s.job_async(move |srv| async move {
                let read = srv.session_setup(&id).await;
                Box::new(move |s: &mut App, tx: &mut Tx| read_answered(s, &server, &id, read, tx)) as crate::jobs::Apply
            });
        }
    }
    s.on_overlay_opened(OVERLAY_ID, None);
}

fn read_answered(s: &mut App, server: &ServerKey, id: &str, read: Result<(SessionSetup, Option<WireError>), WireError>, tx: &mut Tx) {
    let Some(mut form) = s.kernel.slots.get_mut(&TAB_SETTINGS).take_waiting(server, id) else { return };
    tx.instant();
    let problem = match read {
        Ok((setup, unreadable)) => {
            form.show(setup);
            unreadable
        }
        Err(e) => Some(e),
    };
    form.error = problem.map(|e| crate::errors::said(s, "", &e));
    *s.kernel.slots.get_mut(&TAB_SETTINGS) = State::Editing(form);
}

fn submit(s: &mut App, tx: &mut Tx) {
    let (read_only, supported) = (s.live() && !s.can_write(), supported(s));
    let Some(form) = s.kernel.slots.get_mut(&TAB_SETTINGS).editing() else { return };
    tx.instant();
    form.error = None;
    let wanted = form.wanted();
    let Some(saved) = form.saved.clone().filter(|saved| supported && *saved != wanted) else { return finish(s) };
    if wanted.proxy.as_deref().is_some_and(|proxy| !is_proxy(proxy)) {
        form.error = Some(t!("rune.tabs.settings.proxy.invalid").into());
        return;
    }
    if read_only {
        form.error = Some(t!("rune.jobs.readOnly").into());
        return;
    }
    let (server, id) = (form.server.clone(), form.id.clone());
    if form.draft {
        draft::write(s, &id, &wanted);
        return finish(s);
    }
    let state = s.kernel.slots.get_mut(&TAB_SETTINGS);
    if let State::Editing(form) = std::mem::take(state) {
        *state = State::Saving(form);
    }
    s.job_async(move |srv| async move {
        let done = match srv.change_session_setup(&id, &saved, &wanted).await {
            Ok(()) => Ok(()),
            // Part of it may be saved, which the next Save starts from.
            Err(e) => Err((e, srv.session_setup(&id).await.ok().map(|(now, _)| now))),
        };
        Box::new(move |s: &mut App, tx: &mut Tx| save_answered(s, &server, &id, done, tx)) as crate::jobs::Apply
    });
}

fn save_answered(s: &mut App, server: &ServerKey, id: &str, done: Result<(), (WireError, Option<SessionSetup>)>, tx: &mut Tx) {
    let Some(mut form) = s.kernel.slots.get_mut(&TAB_SETTINGS).take_waiting(server, id) else { return };
    tx.instant();
    let saved = done.is_ok();
    if let Err((e, now)) = done {
        form.error = Some(crate::errors::said(s, "", &e));
        form.saved = now.or(form.saved);
    }
    *s.kernel.slots.get_mut(&TAB_SETTINGS) = State::Editing(form);
    if saved {
        finish(s);
    }
}

/// Gives the tab the model picked here, now that the rest is saved, and closes the dialog.
fn finish(s: &mut App) {
    if let State::Editing(form) = std::mem::take(s.kernel.slots.get_mut(&TAB_SETTINGS))
        && let Some(model) = form.model
    {
        s.composer_ext.pickers.pick(form.id.clone(), Selection { model, agent: form.agent, effort: Effort::Inherited }, form.draft);
        s.picker_changed(&form.id);
    }
    s.on_overlay_closed(OVERLAY_ID);
}

fn cancel(s: &mut App, tx: &mut Tx) {
    if matches!(s.kernel.slots.get(&TAB_SETTINGS), State::Closed | State::Saving(_)) {
        return;
    }
    tx.instant();
    *s.kernel.slots.get_mut(&TAB_SETTINGS) = State::Closed;
    s.on_overlay_closed(OVERLAY_ID);
}

/// Whether the shown tab's server keeps an account and a proxy per session.
fn supported(s: &App) -> bool {
    const FLAG: &str = "session_credential";
    let Some(form) = s.kernel.slots.get(&TAB_SETTINGS).form() else { return false };
    if !form.draft {
        return crate::session::meta::flags::flag(s, &form.id, FLAG);
    }
    let flags = s.kernel.slots.get(&crate::session::meta::flags::FLAGS);
    flags.flags_for(&form.server, Some(s.draft_dir()).filter(|dir| !dir.is_empty())).and_then(|flags| flags.get(FLAG).copied()).unwrap_or(false)
}

/// Whether the server takes `address` as a proxy: a new session's is only sent with its prompt.
fn is_proxy(address: &str) -> bool {
    let rest = address.strip_prefix("http://").or_else(|| address.strip_prefix("https://"));
    let host = rest.map(|rest| rest.strip_suffix('/').unwrap_or(rest)).map(|rest| rest.rsplit_once('@').map_or(rest, |(_, host)| host));
    host.is_some_and(|host| !host.is_empty() && !host.starts_with(':') && !host.contains(['/', '?', '#', ' ']))
}

pub(crate) struct TabSettingsFeature;

impl Feature<App> for TabSettingsFeature {
    fn id(&self) -> &'static str {
        "feature.tab_settings"
    }

    fn register(&self, builder: &mut KernelBuilder<App>) {
        builder.register_slot(&TAB_SETTINGS);
        builder.register_overlay(
            OverlayRegistration::<App>::new(OVERLAY_ID)
                .with_is_open(|s| s.kernel.slots.get(&TAB_SETTINGS).form().is_some())
                .with_render(crate::overlays::layer::ACTION_DIALOG, |s, cx| view::dialog(s, &crate::palette::pal(s.dark(cx)), cx))
                .above(crate::session_menu::RENAME_OVERLAY_ID)
                .with_dismiss(cancel),
        );
    }
}
