//! The Tab settings dialog: its provider, model and account selects and its proxy field.

use std::collections::HashSet;

use opencode_i18n::t;
use opencode_kit::model::ModelRef;
use opencode_kit::session_setup::takes_session_account;
use opencode_search::case_fold::{contains_fold, lower_query};
use opencode_ui::dialog::TITLE;
use opencode_ui::widgets::{BODY, DialogKind, DialogSize, Fit, button, dialog_card, dialog_window, not_allowed, sized_modal};
use rune::{Align, Cx, El, TextStyle, Tx, col, row, spacer, text};
use rune_kit::{ButtonVariant, Select, SelectAppearance, TextInput};

use super::{Form, State, TAB_SETTINGS};
use crate::palette::{Pal, kit};
use crate::pickers::{PickerHost as _, Pickers};
use crate::popup::{self, Menu, MenuButton as _};
use crate::App;

const LABEL: TextStyle = TextStyle::new(13.0, 530.0).lh(16.0);
/// A list longer than this opens under a search field.
const SEARCH_FROM: usize = 12;

struct Choice {
    key: &'static str,
    label: &'static str,
    /// Names the search field; none for a list that's never long.
    search: Option<&'static str>,
    options: Vec<(String, String)>,
    current: String,
    enabled: bool,
    pick: fn(&mut App, &str),
}

pub(super) fn dialog(s: &App, p: &Pal, cx: &Cx<App>) -> Vec<El> {
    let state = s.kernel.slots.get(&TAB_SETTINGS);
    let Some(form) = state.form() else { return vec![] };
    let editing = matches!(state, State::Editing(_));
    let saving = matches!(state, State::Saving(_));
    let k = &kit(p);
    let model = form.model.clone().unwrap_or_else(|| s.selection().model);
    let supported = super::supported(s);
    let own = editing && form.saved.is_some();

    let mut body = col()
        .w_full()
        .px(16.0)
        .gap(16.0)
        .child(field(p, t!("rune.tabs.settings.provider"), select(s, p, providers(s, &model, editing))))
        .child(field(p, t!("rune.tabs.settings.model"), select(s, p, models(s, &model, editing))));
    if supported {
        body = body
            .children(accounts(s, form, &model.provider, own).map(|choice| field(p, choice.label, select(s, p, choice))))
            .child(proxy(p, form, own));
    }
    body = body.children(form.error.clone().map(|error| text(error).role("alert").font(BODY).color(p.danger).wrap().key("tab-settings-error")));

    let cancel = button(t!("common.cancel"), ButtonVariant::Ghost)
        .disabled(saving)
        .on_press(|s: &mut App, tx: &mut Tx| super::cancel(s, tx))
        .build(k)
        .key("tab-settings-cancel");
    let save = button(t!("common.save"), if saving { ButtonVariant::Loading } else { ButtonVariant::Contrast })
        .disabled(!editing)
        .on_press(|s: &mut App, tx: &mut Tx| super::submit(s, tx))
        .build(k)
        .key("tab-settings-save");
    let title = t!("rune.tabs.settings.title");
    let card = dialog_card(p, DialogKind::Form)
        .key("tab-settings")
        .role("dialog")
        .label(title)
        .described_by("tab-settings-description")
        .clip_soft(0.0)
        .modal_tx(true, |s: &mut App, tx: &mut Tx| super::cancel(s, tx))
        .child(
            col()
                .w_full()
                .padding(16.0)
                .gap(4.0)
                .child(text(title).font(TITLE).color(p.text))
                .child(text(t!("rune.tabs.settings.description")).key("tab-settings-description").font(BODY).color(p.muted).wrap().w_full()),
        )
        .child(body)
        .child(row().w_full().padding(16.0).gap(8.0).child(spacer()).child(cancel).child(save));
    sized_modal("tab-settings-modal", p, DialogSize::Normal, Fit::Content, dialog_window(cx, s.effective_zoom()), card)
}

fn field(p: &Pal, label: &str, control: El) -> El {
    col().w_full().gap(6.0).child(text(label.to_owned()).font(LABEL).color(p.text)).child(control)
}

fn proxy(p: &Pal, form: &Form, enabled: bool) -> El {
    let label = t!("rune.settings.providers.account.edit.proxy");
    let input = TextInput::new(&form.proxy)
        .large()
        .width(None)
        .label(label)
        .placeholder("http://127.0.0.1:8080")
        .spellcheck(false)
        .disabled(!enabled)
        .selection_style(p.field_selection)
        .on_edit_opt(|s: &mut App| s.kernel.slots.get_mut(&TAB_SETTINGS).editing().map(|form| &mut form.proxy))
        .on_submit(|s: &mut App, tx: &mut Tx| super::submit(s, tx))
        .build(&kit(p))
        .key("tab-settings-proxy");
    field(p, label, input).child(text(t!("rune.tabs.settings.proxy.description")).font(BODY).color(p.muted).wrap())
}

fn select(s: &App, p: &Pal, choice: Choice) -> El {
    let Choice { key, label, search, options, current, enabled, pick } = choice;
    let anchor = format!("{key}-trigger");
    let shown = options.iter().find(|(id, _)| *id == current).map(|(_, name)| name.clone()).unwrap_or_default();
    let face = Select::new(key, &[shown.as_str()])
        .appearance(SelectAppearance::Field)
        .fill()
        .current(Some(&shown))
        .label(label)
        .open(s.popup.open_at(&anchor))
        .trigger(&kit(p));
    if !enabled {
        return not_allowed(face.disabled(true).layer_opacity(0.5), true);
    }
    face.menu_button(anchor.clone(), move |s: &mut App, tx: &mut Tx| {
        tx.instant();
        let picked = move |s: &mut App, id: Option<&str>, tx: &mut Tx| {
            tx.instant();
            if let Some(id) = id {
                pick(s, id);
            }
        };
        match search.filter(|_| options.len() > SEARCH_FROM) {
            Some(placeholder) => {
                let (options, current) = (options.clone(), current.clone());
                let rows = move |_: &App, query: &str| {
                    let query = lower_query(query.trim());
                    menu(label, options.iter().filter(|(_, name)| query.is_empty() || contains_fold(name, &query)).cloned(), &current)
                };
                popup::open_searchable(s, placeholder, rows, anchor.clone(), tx, picked);
            }
            None => popup::open(s, menu(label, options.iter().cloned(), &current), anchor.clone(), tx, picked),
        }
    })
}

fn menu(label: &str, options: impl Iterator<Item = (String, String)>, current: &str) -> Menu {
    Menu::picker_some(label, options.map(|(id, name)| (id, name, true)), current).align(Align::Start)
}

fn change(s: &mut App, change: impl FnOnce(&mut Form)) {
    if let Some(form) = s.kernel.slots.get_mut(&TAB_SETTINGS).editing() {
        form.error = None;
        change(form);
    }
}

fn provider_name(pickers: &Pickers, id: &str) -> String {
    pickers.catalog.providers.get(id).cloned().unwrap_or_else(|| id.to_owned())
}

/// The connected providers with a model to show, by name.
fn providers(s: &App, current: &ModelRef, enabled: bool) -> Choice {
    let pickers = &s.composer_ext.pickers;
    let mut ids: Vec<&str> = Vec::new();
    for model in pickers.catalog.models.iter().filter(|m| !m.is_speed() && pickers.visible(m)) {
        if !ids.contains(&model.provider()) {
            ids.push(model.provider());
        }
    }
    if !current.provider.is_empty() && !ids.contains(&current.provider.as_str()) {
        ids.push(&current.provider);
    }
    let mut options: Vec<(String, String)> = ids.into_iter().map(|id| (id.to_owned(), provider_name(pickers, id))).collect();
    options.sort_by_cached_key(|(_, name)| name.to_lowercase());
    Choice {
        key: "tab-settings-provider",
        label: t!("rune.tabs.settings.provider"),
        search: Some(t!("rune.tabs.settings.provider.search")),
        options,
        current: current.provider.clone(),
        enabled,
        pick: |s, provider| {
            let current = shown_model(s);
            if current.provider == provider {
                return;
            }
            let Some(id) = first_model(&s.composer_ext.pickers, provider, &current.id) else { return };
            let model = ModelRef { id, provider: provider.to_owned(), variant: String::new() };
            change(s, |form| form.model = Some(model));
        },
    }
}

fn shown_model(s: &App) -> ModelRef {
    let picked = s.kernel.slots.get(&TAB_SETTINGS).form().and_then(|form| form.model.clone());
    picked.unwrap_or_else(|| s.selection().model)
}

/// The model a tab gets with `provider`: the one it has now when that provider has it too, else
/// the last one used there, else its newest.
fn first_model(pickers: &Pickers, provider: &str, current: &str) -> Option<String> {
    let listed = listed(pickers, provider, current);
    if listed.iter().any(|(id, _)| id == current) {
        return Some(current.to_owned());
    }
    let recent = pickers.prefs.recent.iter().filter_map(|key| key.strip_prefix(provider)?.strip_prefix(':'));
    recent.into_iter().find(|id| listed.iter().any(|(listed, _)| listed == id)).map(str::to_owned).or_else(|| listed.into_iter().next().map(|(id, _)| id))
}

/// `provider`'s models, newest first, one of each name.
fn listed(pickers: &Pickers, provider: &str, current: &str) -> Vec<(String, String)> {
    let mut models: Vec<_> =
        pickers.catalog.models.iter().filter(|m| m.provider() == provider && !m.is_speed() && (pickers.visible(m) || m.id() == current)).collect();
    models.sort_by_key(|m| std::cmp::Reverse(m.released));
    let mut names: HashSet<&str> = models.iter().filter(|m| m.id() == current).map(|m| &*m.name).collect();
    models.retain(|m| m.id() == current || names.insert(&m.name));
    models.into_iter().map(|m| (m.id().to_owned(), m.name.to_string())).collect()
}

fn models(s: &App, current: &ModelRef, enabled: bool) -> Choice {
    let pickers = &s.composer_ext.pickers;
    // A speed is its model's own choice in the composer, so its model shows here.
    let standard = pickers.standard_key(&current.key());
    let id = standard.strip_prefix(current.provider.as_str()).and_then(|id| id.strip_prefix(':')).unwrap_or(&current.id).to_owned();
    let mut options = listed(pickers, &current.provider, &id);
    if !options.iter().any(|(listed, _)| *listed == id) {
        options.insert(0, (id.clone(), pickers.model_name(current)));
    }
    Choice {
        key: "tab-settings-model",
        label: t!("rune.tabs.settings.model"),
        search: Some(t!("dialog.model.search.placeholder")),
        options,
        current: id,
        enabled,
        pick: |s, id| {
            let model = ModelRef { id: id.to_owned(), provider: shown_model(s).provider, variant: String::new() };
            change(s, |form| form.model = Some(model));
        },
    }
}

/// The accounts of `provider` the tab can use, its active one first; none while there's nothing
/// to choose.
fn accounts(s: &App, form: &Form, provider: &str, enabled: bool) -> Option<Choice> {
    let integration = integration_of(s, provider);
    if !takes_session_account(integration) {
        return None;
    }
    let directory = s.composer_directory();
    let integrations = s.integrations(Some(directory.as_str()).filter(|dir| !dir.is_empty()))?;
    let saved = integrations.iter().find(|i| i.id == integration)?.accounts();
    let current = form.setup.accounts.get(integration).cloned().unwrap_or_default();
    if saved.len() < 2 && current.is_empty() {
        return None;
    }
    let active = saved.first().map_or_else(String::new, |account| t!("rune.tabs.settings.account.active", account = account.label));
    let mut options = vec![(String::new(), active)];
    options.extend(saved.iter().map(|account| (account.id.clone(), account.label.clone())));
    if !options.iter().any(|(id, _)| *id == current) {
        options.push((current.clone(), t!("rune.tabs.settings.account.removed").to_owned()));
    }
    Some(Choice {
        key: "tab-settings-account",
        label: t!("rune.tabs.settings.account"),
        search: None,
        options,
        current,
        enabled,
        pick: |s, account| {
            let integration = integration_of(s, &shown_model(s).provider).to_owned();
            change(s, |form| {
                if account.is_empty() {
                    form.setup.accounts.remove(&integration);
                } else {
                    form.setup.accounts.insert(integration, account.to_owned());
                }
            });
        },
    })
}

fn integration_of<'a>(s: &'a App, provider: &'a str) -> &'a str {
    s.composer_ext.pickers.catalog.provider_integrations.get(provider).map_or(provider, String::as_str)
}
