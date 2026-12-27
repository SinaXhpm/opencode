//! Settings › Providers › an account's Edit: its name, its API key when it signs in with one, and
//! its own proxy where the provider's accounts can have one.

use opencode_i18n::t;
use opencode_kit::integration::{AccountChange, Connection, takes_account_proxy};
use opencode_kit::servers::ServerKey;
use opencode_ui::palette::{Pal, kit};
use opencode_ui::widgets::{self, DialogSize, Fit, button, dialog_window, sized_modal};
use rune::machine::Effects;
use rune::{Cx, El, TextEdit, TextStyle, Tx, col, row, spacer, text};
use rune_kit::ButtonVariant;

use super::{BODY, NAME, provider_config};
use crate::ACCOUNT_EDIT_OVERLAY_ID;
use crate::host::SettingsHost;

const DIALOG_TITLE: TextStyle = TextStyle::new(15.0, 530.0).lh(20.0).tracking(-0.13);

#[derive(Default)]
pub enum State {
    #[default]
    Idle,
    Editing(Box<Form>),
    Saving(Box<Form>),
}

pub struct Form {
    credential: String,
    saved_label: String,
    saved_proxy: String,
    label: TextEdit,
    /// Empty keeps the key in use; none for an account that signs in another way.
    key: Option<TextEdit>,
    /// None where the provider's accounts can't have their own proxy.
    proxy: Option<TextEdit>,
    /// Why the server refused the last save.
    error: Option<String>,
}

#[derive(Clone, Copy)]
enum Input {
    Label,
    Key,
    Proxy,
}

pub enum Event {
    Open(Box<Form>),
    Submit,
    Cancel,
    Finished { server: ServerKey, result: Result<(), String> },
}

pub enum Effect {
    Save { credential: String, change: AccountChange },
    Saved { server: ServerKey, label: String },
}

impl Form {
    pub fn of(integration: &str, account: &Connection) -> Self {
        let proxy = account.proxy.clone().unwrap_or_default();
        let mut label = TextEdit::new(&account.label);
        label.focused = true;
        Self {
            credential: account.id.clone(),
            saved_label: account.label.clone(),
            label,
            key: (account.method == "key").then(|| TextEdit::new("")),
            proxy: takes_account_proxy(integration).then(|| TextEdit::new(&proxy)),
            saved_proxy: proxy,
            error: None,
        }
    }

    fn change(&self) -> AccountChange {
        let label = self.label.text.trim();
        AccountChange {
            label: (!label.is_empty() && label != self.saved_label).then(|| label.to_owned()),
            key: self.key.as_ref().map(|key| key.text.trim().to_owned()).filter(|key| !key.is_empty()),
            proxy: self
                .proxy
                .as_ref()
                .map(|proxy| provider_config::address(&proxy.text))
                .filter(|proxy| *proxy != self.saved_proxy)
                .map(|proxy| (!proxy.is_empty()).then_some(proxy)),
        }
    }
}

impl State {
    pub fn step(&mut self, event: Event) -> Effects<Effect> {
        match (std::mem::take(self), event) {
            (State::Idle, Event::Open(form)) => {
                *self = State::Editing(form);
                Effects::none()
            }
            (State::Editing(mut form), Event::Submit) => {
                let change = form.change();
                if change.is_empty() {
                    return Effects::none();
                }
                form.error = None;
                let credential = form.credential.clone();
                *self = State::Saving(form);
                Effects::one(Effect::Save { credential, change })
            }
            (State::Saving(form), Event::Finished { server, result: Ok(()) }) => {
                let typed = form.label.text.trim();
                let label = if typed.is_empty() { form.saved_label.clone() } else { typed.to_owned() };
                Effects::one(Effect::Saved { server, label })
            }
            (State::Saving(mut form), Event::Finished { result: Err(error), .. }) => {
                form.error = Some(error);
                *self = State::Editing(form);
                Effects::none()
            }
            (State::Editing(_), Event::Cancel) => Effects::none(),
            (state, _) => {
                *self = state;
                Effects::none()
            }
        }
    }

    pub fn blur(&mut self) {
        for input in [Input::Label, Input::Key, Input::Proxy] {
            if let Some(edit) = self.input_mut(input) {
                edit.focused = false;
            }
        }
    }

    fn input_mut(&mut self, input: Input) -> Option<&mut TextEdit> {
        let State::Editing(form) = self else { return None };
        match input {
            Input::Label => Some(&mut form.label),
            Input::Key => form.key.as_mut(),
            Input::Proxy => form.proxy.as_mut(),
        }
    }

    fn open(&self) -> bool {
        !matches!(self, State::Idle)
    }
}

/// Steps the dialog and runs what it asks for: the overlay, the save, the toast.
pub fn dispatch(s: &mut dyn SettingsHost, event: Event, tx: &mut Tx) {
    tx.instant();
    let was_open = s.settings_pages().account_edit.open();
    let effects = s.settings_pages_mut().account_edit.step(event);
    let is_open = s.settings_pages().account_edit.open();
    if !was_open && is_open {
        s.on_overlay_opened(ACCOUNT_EDIT_OVERLAY_ID, tx.focused().map(str::to_owned));
    } else if was_open && !is_open {
        s.on_overlay_closed(ACCOUNT_EDIT_OVERLAY_ID);
    }
    for effect in effects {
        match effect {
            Effect::Save { credential, change } => provider_config::run(s, provider_config::Request::EditAccount { credential, change }),
            Effect::Saved { server, label } => {
                s.toast_succeed(
                    t!("rune.settings.providers.account.saved", account = label),
                    t!("rune.settings.providers.account.saved.description").into(),
                );
                super::go_usage::invalidate(s, &server);
                s.sync_catalogs(None);
            }
        }
    }
}

/// The dialog, while one is open.
pub fn dialog<H: SettingsHost + 'static>(s: &H, p: &Pal, cx: &Cx<H>) -> Vec<El> {
    let (form, busy) = match &s.settings_pages().account_edit {
        State::Idle => return vec![],
        State::Editing(form) => (form, false),
        State::Saving(form) => (form, true),
    };
    let k = &kit(p);
    let title = t!("rune.settings.providers.account.edit.title", account = form.saved_label);
    let cancel = |s: &mut H, tx: &mut Tx| dispatch(s, Event::Cancel, tx);
    let cancel_btn = button(t!("common.cancel"), ButtonVariant::Ghost).disabled(busy).on_press(cancel).build(k).key("account-edit-cancel");
    let submit_btn = button(t!("common.save"), if busy { ButtonVariant::Loading } else { ButtonVariant::Contrast })
        .disabled(busy)
        .on_press(|s: &mut H, tx: &mut Tx| dispatch(s, Event::Submit, tx))
        .build(k)
        .key("account-edit-submit");
    let body = col().w_full().px(16.0).gap(16.0)
        .child(field::<H>(p, &form.label, Input::Label, busy))
        .children(form.key.as_ref().map(|edit| field::<H>(p, edit, Input::Key, busy)))
        .children(form.proxy.as_ref().map(|edit| field::<H>(p, edit, Input::Proxy, busy)))
        .children(form.error.clone().map(|error| text(error).role("alert").font(BODY).color(p.danger).wrap().key("account-edit-error")));
    let card = widgets::overlay(p, col())
        .key("account-edit")
        .role("dialog")
        .label(title.clone())
        .radius(12.0)
        .fill(p.layer1)
        .modal_tx(true, cancel)
        .child(row().w_full().padding(16.0).child(text(title).font(DIALOG_TITLE).color(p.text).wrap()))
        .child(body)
        .child(row().w_full().padding(16.0).gap(8.0).child(spacer()).child(cancel_btn).child(submit_btn));
    sized_modal("account-edit-modal", p, DialogSize::Normal, Fit::Content, dialog_window(cx, s.zoom()), card)
}

fn field<H: SettingsHost + 'static>(p: &Pal, edit: &TextEdit, input: Input, busy: bool) -> El {
    let (key, label, placeholder, hint) = match input {
        Input::Label => ("account-edit-name", t!("settings.providers.account.name"), "", None),
        Input::Key => (
            "account-edit-key",
            t!("provider.connect.method.apiKey"),
            t!("rune.settings.providers.account.edit.key.placeholder"),
            None,
        ),
        Input::Proxy => (
            "account-edit-proxy",
            t!("rune.settings.providers.account.edit.proxy"),
            "http://127.0.0.1:8080",
            Some(t!("rune.settings.providers.account.edit.proxy.description")),
        ),
    };
    let text_input = rune_kit::TextInput::new(edit)
        .large()
        .width(None)
        .label(label)
        .placeholder(placeholder)
        .spellcheck(false)
        .disabled(busy)
        .selection_style(p.field_selection)
        .on_edit_opt(move |s: &mut H| s.settings_pages_mut().account_edit.input_mut(input))
        .on_submit(|s: &mut H, tx: &mut Tx| dispatch(s, Event::Submit, tx));
    let text_input = if matches!(input, Input::Key) { text_input.secure() } else { text_input };
    col()
        .w_full()
        .gap(6.0)
        .child(text(label).font(NAME).color(p.text))
        .child(text_input.build(&kit(p)).key(key))
        .children(hint.map(|hint| text(hint).font(BODY).color(p.muted).wrap()))
}
