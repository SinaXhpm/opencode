//! Settings › Proxy › Providers and accounts: a proxy for each provider, and for each account that
//! can have its own. A field saves when it's left or Enter is pressed, and one the server refuses
//! keeps what was typed with the reason under it.

use std::collections::{BTreeMap, BTreeSet};

use opencode_i18n::t;
use opencode_kit::integration::takes_account_proxy;
use opencode_ui::palette::{Pal, kit};
use rune::{El, TextEdit, Tx, col, text};

use crate::host::SettingsHost;
use crate::pages::provider_config::{self, Owner, Request};
use crate::pages::{BODY, NAME_REGULAR, models, section};
use crate::{list, setting_with};

/// The fields touched since the page opened. The others show what the server has.
#[derive(Default)]
pub struct Fields(BTreeMap<Owner, Field>);

struct Field {
    edit: TextEdit,
    /// What the server had when the field was touched, or the last address it took since.
    saved: String,
    phase: Phase,
}

enum Phase {
    Editing,
    Saving(String),
    Saved,
    Failed(String),
}

impl Field {
    /// The address the server has, or is about to.
    fn current(&self) -> &str {
        match &self.phase {
            Phase::Saving(proxy) => proxy,
            Phase::Editing | Phase::Saved | Phase::Failed(_) => &self.saved,
        }
    }

    /// Left as the server has it, so what the server has now is shown instead.
    fn untouched(&self) -> bool {
        !self.edit.focused && matches!(self.phase, Phase::Editing) && self.edit.text == self.saved
    }
}

impl Fields {
    fn edit_mut(&mut self, owner: &Owner, saved: &str) -> &mut TextEdit {
        let field = || Field { edit: TextEdit::new(saved), saved: saved.to_owned(), phase: Phase::Editing };
        let entry = self.0.entry(owner.clone()).or_insert_with(field);
        // The config changed on the server since.
        if entry.untouched() && entry.saved != saved {
            *entry = field();
        }
        &mut entry.edit
    }

    fn typed(&mut self, owner: &Owner) {
        if let Some(field) = self.0.get_mut(owner)
            && matches!(field.phase, Phase::Failed(_))
        {
            field.phase = Phase::Editing;
        }
    }

    /// The field was left: the address to save, if it's another one.
    fn commit(&mut self, owner: &Owner) -> Option<String> {
        let field = self.0.get_mut(owner)?;
        let proxy = provider_config::address(&field.edit.text);
        if field.edit.text != proxy {
            let focused = field.edit.focused;
            field.edit = TextEdit::new(&proxy);
            field.edit.focused = focused;
        }
        if field.current() == proxy {
            if matches!(field.phase, Phase::Failed(_)) {
                field.phase = Phase::Editing;
            }
            return None;
        }
        field.phase = Phase::Saving(proxy.clone());
        Some(proxy)
    }

    /// The save of `proxy` finished. Returns whether the field is still there to show it.
    pub fn settle(&mut self, owner: &Owner, proxy: &str, result: Result<(), String>) -> bool {
        let Some(field) = self.0.get_mut(owner) else { return false };
        if matches!(&field.phase, Phase::Saving(sent) if sent == proxy) {
            field.phase = match result {
                Ok(()) => {
                    field.saved = proxy.to_owned();
                    Phase::Saved
                }
                Err(error) => Phase::Failed(error),
            };
        }
        true
    }

    pub fn blur(&mut self) {
        for field in self.0.values_mut() {
            field.edit.focused = false;
        }
    }
}

struct Line {
    owner: Owner,
    title: String,
    about: String,
    placeholder: &'static str,
    saved: String,
}

/// Each provider in use with its accounts, then the ones that may need a proxy to sign in at all.
fn lines(s: &dyn SettingsHost) -> Vec<Line> {
    let proxies = s.settings_pages().provider_config.proxies();
    let integrations = s.integrations(None).unwrap_or_default();
    let provider = |id: &str, name: &str, about: &str| Line {
        owner: Owner::Provider(id.to_owned()),
        title: name.to_owned(),
        about: about.to_owned(),
        placeholder: t!("rune.settings.network.own.provider.placeholder"),
        saved: proxies.get(id).cloned().unwrap_or_default(),
    };
    let mut lines = Vec::new();
    let (mut providers, mut accounts) = (BTreeSet::new(), BTreeSet::new());
    for row in s.provider_rows(None) {
        lines.push(provider(&row.id, &row.name, ""));
        let id = row.integration.as_deref().unwrap_or(&row.id);
        if takes_account_proxy(id)
            && accounts.insert(id.to_owned())
            && let Some(integration) = integrations.iter().find(|i| i.id == id)
        {
            // By name, so using another account doesn't move the fields.
            let mut listed = integration.accounts();
            listed.sort_unstable_by(|a, b| rune::text::compare_names(&a.label, &b.label).then_with(|| a.id.cmp(&b.id)));
            lines.extend(listed.into_iter().map(|account| Line {
                owner: Owner::Account(account.id.clone()),
                title: account.label.clone(),
                about: t!("rune.settings.network.own.account.description", provider = row.name),
                placeholder: t!("rune.settings.network.own.account.placeholder"),
                saved: account.proxy.clone().unwrap_or_default(),
            }));
        }
        providers.insert(row.id);
    }
    let waiting = integrations.iter().filter(|i| models::POPULAR.contains(&i.id.as_str()) || proxies.contains_key(&i.id));
    for integration in waiting {
        if providers.insert(integration.id.clone()) {
            lines.push(provider(&integration.id, &integration.name, t!("rune.settings.network.own.notConnected")));
        }
    }
    for id in proxies.keys() {
        if !providers.contains(id) {
            lines.push(provider(id, id, t!("rune.settings.network.own.notConnected")));
        }
    }
    lines
}

/// The section, once the server's providers are known.
pub(super) fn view<H: SettingsHost + 'static>(s: &H, p: &Pal) -> Option<El> {
    let lines = lines(s);
    if lines.is_empty() {
        return None;
    }
    let rows = lines.into_iter().map(|line| line_row::<H>(s, p, line)).collect();
    let content = col()
        .w_full()
        .gap(16.0)
        .child(text(t!("rune.settings.network.own.description")).font(BODY).color(p.muted).wrap())
        .child(list(p, "network-own-list", rows));
    let section = section(p, "settings-proxy-own-section", Some(t!("rune.settings.network.own.title")), content);
    Some(crate::pages::revealable(s, p, "settings-proxy-own", 8.0, section))
}

fn line_row<H: SettingsHost + 'static>(s: &H, p: &Pal, line: Line) -> El {
    let (kind, id) = match &line.owner {
        Owner::Provider(id) => ("provider", id),
        Owner::Account(id) => ("account", id),
    };
    let key = format!("settings-proxy-{kind}-{id}");
    let field = s.settings_pages().network.own.0.get(&line.owner).filter(|field| !field.untouched());
    let failed = field.and_then(|field| match &field.phase {
        Phase::Failed(error) => Some(error.clone()),
        _ => None,
    });
    let saved = TextEdit::new(&line.saved);
    let edit = field.map_or(&saved, |field| &field.edit);
    let input = input::<H>(p, &format!("{key}-input"), edit, &line, failed.is_some(), !s.can_write());
    let about = col()
        .gap(4.0)
        .children((!line.about.is_empty()).then(|| text(line.about.clone()).font(BODY).color(p.muted).wrap()))
        .children(failed.map(|error| text(error).role("alert").font(BODY).color(p.danger).wrap()));
    let row = setting_with(p, &key, &line.title, about, input, true);
    if matches!(line.owner, Owner::Account(_)) { row.pl(24.0) } else { row }
}

fn input<H: SettingsHost + 'static>(p: &Pal, key: &str, edit: &TextEdit, line: &Line, invalid: bool, disabled: bool) -> El {
    let (edited, saved) = (line.owner.clone(), line.saved.clone());
    let (typed, entered, left) = (line.owner.clone(), line.owner.clone(), line.owner.clone());
    rune_kit::TextInput::new(edit)
        .placeholder(line.placeholder)
        .label(t!("rune.settings.network.own.label", name = line.title))
        .width(if crate::rows_wrap() { None } else { Some(220.0) })
        .text_style(NAME_REGULAR)
        .height(28.0)
        .spellcheck(false)
        .invalid(invalid)
        .disabled(disabled)
        .selection_style(p.field_selection)
        .on_edit_opt(move |s: &mut H| Some(s.settings_pages_mut().network.own.edit_mut(&edited, &saved)))
        .on_change(move |s: &mut H, tx: &mut Tx| {
            tx.instant();
            s.settings_pages_mut().network.own.typed(&typed);
        })
        .on_submit(move |s: &mut H, tx: &mut Tx| commit(s, &entered, tx))
        .on_blur(move |s: &mut H, tx: &mut Tx| commit(s, &left, tx))
        .build(&kit(p))
        .key(key.to_owned())
}

fn commit(s: &mut dyn SettingsHost, owner: &Owner, tx: &mut Tx) {
    tx.instant();
    if !s.can_write() {
        return;
    }
    if let Some(proxy) = s.settings_pages_mut().network.own.commit(owner) {
        provider_config::run(s, Request::SetProxy { owner: owner.clone(), proxy });
    }
}
