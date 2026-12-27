//! What a Connected row's options menu adds for editing: an account's details, another account's,
//! and a custom provider's form or removal. The browser build has none of it.

use opencode_i18n::t;
use opencode_kit::integration::{Connection, Integration};
use opencode_ui::popup::{Item, Menu};
use rune::Tx;

use super::{Event, Removal};
use crate::host::SettingsHost;
use crate::pages::{account_edit, provider_config};

/// What can be edited from the options menu of one row.
#[derive(Default)]
pub(super) struct Editable {
    account: bool,
    /// The provider's other accounts, as `(id, label)`.
    others: Vec<(String, String)>,
    provider: bool,
}

pub(super) fn is_custom(s: &dyn SettingsHost, provider: &str) -> bool {
    cfg!(not(target_arch = "wasm32")) && s.settings_pages().provider_config.custom(provider).is_some()
}

/// `active` is the ID of the account in use, empty when the provider has none.
pub(super) fn editable(s: &dyn SettingsHost, provider: &str, active: &str) -> Editable {
    if cfg!(target_arch = "wasm32") {
        return Editable::default();
    }
    let others = find(s, active).map(|(integration, _)| {
        let mut others: Vec<_> = integration.accounts().into_iter().filter(|a| a.id != active).map(|a| (a.id.clone(), a.label.clone())).collect();
        others.sort_unstable_by(|a, b| rune::text::compare_names(&a.1, &b.1).then_with(|| a.0.cmp(&b.0)));
        others
    });
    Editable { account: others.is_some(), others: others.unwrap_or_default(), provider: is_custom(s, provider) }
}

fn find<'a>(s: &'a dyn SettingsHost, credential: &str) -> Option<(&'a Integration, &'a Connection)> {
    s.integrations(None)?.iter().find_map(|i| Some((i.as_ref(), i.connections.iter().find(|c| c.credential && c.id == credential)?)))
}

impl Editable {
    /// Edit, above the account's other options.
    pub(super) fn account_item(&self, menu: Menu) -> Menu {
        if self.account { menu.item(Item::new("edit", t!("common.edit"))) } else { menu }
    }

    /// The other accounts and the provider itself, below the options of the account in use.
    pub(super) fn below(&self, mut menu: Menu, has_account: bool) -> Menu {
        if !self.others.is_empty() {
            menu = menu.separator().group(t!("rune.settings.providers.account.edit.others"));
            menu = menu.items(self.others.iter().map(|(id, label)| Item::new(format!("edit:{id}"), label.clone())));
        }
        if !self.provider {
            return menu;
        }
        if has_account {
            menu = menu.separator();
        }
        menu.item(Item::new("provider-edit", t!("rune.connect.custom.edit.title")))
            .item(Item::new("provider-remove", t!("rune.settings.providers.custom.remove")))
    }
}

/// Runs the picked option, when it's one of these.
pub(super) fn pick(s: &mut dyn SettingsHost, picked: &str, active: &str, provider: &str, name: &str, tx: &mut Tx) {
    match picked {
        "edit" => edit_account(s, active, tx),
        "provider-edit" => {
            if let Some(saved) = s.settings_pages().provider_config.custom(provider).cloned() {
                s.edit_custom_provider(&saved, tx);
            }
        }
        "provider-remove" => {
            super::step_accounts(s, Event::Ask(Removal::Custom { id: provider.to_owned(), name: name.to_owned() }), tx);
        }
        _ => {
            if let Some(other) = picked.strip_prefix("edit:") {
                edit_account(s, other, tx);
            }
        }
    }
}

fn edit_account(s: &mut dyn SettingsHost, credential: &str, tx: &mut Tx) {
    let form = find(s, credential).map(|(integration, account)| Box::new(account_edit::Form::of(&integration.id, account)));
    if let Some(form) = form {
        account_edit::dispatch(s, account_edit::Event::Open(form), tx);
    }
}

pub(super) fn remove_custom(s: &mut dyn SettingsHost, id: &str, name: &str) {
    provider_config::run(s, provider_config::Request::RemoveCustom { id: id.to_owned(), name: name.to_owned() });
}

pub(super) fn removal_copy(name: &str) -> (String, String, &'static str) {
    (
        t!("rune.settings.providers.custom.remove.title", provider = name),
        t!("rune.settings.providers.custom.remove.description").to_owned(),
        t!("dialog.provider.accounts.remove"),
    )
}
