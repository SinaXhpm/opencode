//! The account switcher in the model picker's header of a provider section whose integration
//! holds several saved accounts, such as two Claude Agent logins or two ChatGPT sign-ins: the
//! active account, and a menu to switch to another, add one, or manage them. The OpenCode
//! group's own switcher, with its workspace and Go usage, is in `workspace`.

use opencode_ui::focus::FocusExt as _;
use opencode_ui::palette::Pal;
use opencode_ui::popover::{self as pop, MENU};
use rune::{Align, Color, El, EscapeBand, Side, Transition, Tx, icon, row, text};
use rune_theme_opencode::icons as ic;

use super::workspace::{
    ACCOUNT_MAX_W, HeaderMenu, HeaderMenuEvent, WorkspaceAccount, account_menu_body_head, dispatch_header_menu,
    finish_account_menu, sorted_accounts,
};
use super::{PickerHost, Pickers};

/// An integration's saved accounts, for the account switcher in the model picker section header
/// of each provider that connects through it. Hosts list only integrations with more than one.
#[derive(Clone, Debug, PartialEq)]
pub struct ProviderAccounts {
    /// The integration that holds the accounts.
    pub integration: String,
    /// The integration's name, as a switch's confirmation says it.
    pub name: String,
    /// The accounts, the active one first.
    pub accounts: Vec<WorkspaceAccount>,
    /// Whether the menu offers Add account: a company identity has just its one sign-in.
    pub can_add: bool,
}

/// The accounts behind the provider section `group`, when its integration has several.
pub(super) fn for_group<'a>(pk: &Pickers, groups: &'a [ProviderAccounts], group: &str) -> Option<&'a ProviderAccounts> {
    let integration = pk.catalog.provider_integrations.get(group).map_or(group, String::as_str);
    groups.iter().find(|g| g.integration == integration)
}

/// A row of the menu, in the order it lists them.
enum Pick {
    Account { id: String, label: String, active: bool },
    Connect { manage: bool },
}

/// The accounts by name, so rows stay put when a switch moves the active one first, then Add
/// account and Manage accounts.
fn picks(info: &ProviderAccounts) -> Vec<Pick> {
    let current = info.accounts.first().map(|a| a.id.as_str());
    sorted_accounts(&info.accounts)
        .into_iter()
        .map(|a| Pick::Account { active: current == Some(a.id.as_str()), id: a.id, label: a.label })
        .chain(info.can_add.then_some(Pick::Connect { manage: false }))
        .chain(std::iter::once(Pick::Connect { manage: true }))
        .collect()
}

fn find<S: PickerHost>(s: &S, integration: &str) -> Option<ProviderAccounts> {
    s.picker_account_groups().into_iter().find(|g| g.integration == integration)
}

/// How many rows the open menu of `integration` has, for the arrow keys.
pub(super) fn menu_len<S: PickerHost>(s: &S, integration: &str) -> usize {
    find(s, integration).map_or(0, |info| picks(&info).len())
}

/// Enter or Space on the lit row of `integration`'s open menu.
pub(super) fn activate_lit<S: PickerHost>(s: &mut S, integration: &str, lit: Option<usize>, tx: &mut Tx) {
    let Some(idx) = lit else { return };
    let Some(info) = find(s, integration) else {
        s.pickers_mut().header_menu.close();
        return;
    };
    if let Some(pick) = picks(&info).into_iter().nth(idx) {
        run(s, &info.integration, &info.name, &pick, tx);
    }
}

fn run<S: PickerHost>(s: &mut S, integration: &str, name: &str, pick: &Pick, tx: &mut Tx) {
    match pick {
        Pick::Account { id, label, active } => {
            dispatch_header_menu(s, HeaderMenuEvent::Close, tx);
            if !active {
                s.picker_activate_account(name, id, label, tx);
            }
        }
        Pick::Connect { manage } => {
            s.pickers_mut().header_menu.close();
            s.picker_connect_integration(integration, *manage, tx);
        }
    }
}

fn trigger_key(integration: &str) -> String {
    format!("model-dialog-account-{integration}")
}

/// The header of a provider section with several accounts in the model dialog: the provider's
/// name, then its active account, which opens the menu.
pub(super) fn header<S: PickerHost>(s: &S, p: &Pal, info: &ProviderAccounts, heading: &str, first_row_key: Option<String>) -> El {
    header_frame(p, heading, trigger(s, p, info, first_row_key))
}

/// The integration's active account as a button that opens its menu. Focusing it scrolls
/// `first_row_key` into view, when given, so its section shows.
pub(super) fn trigger<S: PickerHost>(s: &S, p: &Pal, info: &ProviderAccounts, first_row_key: Option<String>) -> El {
    let key = trigger_key(&info.integration);
    let lit = match &s.pickers().header_menu {
        HeaderMenu::ProviderAccounts { integration, active } if *integration == info.integration => Some(*active),
        _ => None,
    };
    let integration = info.integration.clone();
    let mut trigger = trigger_face(p, key.clone(), info, lit.is_some()).on_press(move |s: &mut S, tx: &mut Tx| {
        tx.instant();
        dispatch_header_menu(s, HeaderMenuEvent::ToggleProviderAccounts(integration.clone()), tx);
    });
    if let Some(scroll_key) = first_row_key {
        trigger = trigger.on_focus_change(move |_: &mut S, focused: bool, tx: &mut Tx| {
            if focused && tx.focus_visible() {
                tx.scroll_into_view_in("picker-scroll", scroll_key.clone());
            }
            tx.live_only();
        });
    }
    if let Some(lit) = lit {
        let scrim = pop::scrim::<S>(s.knobs(), "model-account-scrim", |s: &mut S, tx: &mut Tx| {
            dispatch_header_menu(s, HeaderMenuEvent::Close, tx);
        })
        .a11y_hidden();
        let back = key.clone();
        let surface = menu_surface::<S>(p, info, lit).escape_band(EscapeBand::POPOVER).on_escape(move |s: &mut S, tx: &mut Tx| {
            tx.instant();
            dispatch_header_menu(s, HeaderMenuEvent::Close, tx);
            if tx.focused() != Some("picker-search") {
                tx.return_focus(back.clone(), tx.focus_visible());
            }
        });
        let placed = pop::place(s.knobs(), surface, &key, Side::Bottom, Align::Start, 6.0);
        trigger = trigger.portal(opencode_ui::portal::POPOVERS, scrim).portal(opencode_ui::portal::POPOVERS, placed);
    }
    trigger
}

#[inline(never)]
fn header_frame(p: &Pal, heading: &str, trigger: El) -> El {
    row()
        .w_full()
        .h(pop::HEADER_H)
        .gap(6.0)
        .center_y()
        .child(text(heading.to_owned()).font(pop::HEADER).color(p.faint).shrink().min_w(0.0).truncate())
        .child(trigger)
}

#[inline(never)]
fn trigger_face(p: &Pal, key: String, info: &ProviderAccounts, open: bool) -> El {
    let label = info.accounts.first().map_or("", |a| a.label.as_str());
    let aria = opencode_i18n::t!("dialog.model.account.title", provider = info.name.as_str(), account = label);
    row()
        .key(key)
        .role("button")
        .label(aria)
        .h(20.0)
        .max_w(ACCOUNT_MAX_W)
        .pl(4.0)
        .pr(2.0)
        .gap(4.0)
        .center_y()
        .radius(4.0)
        .shrink()
        .min_w(0.0)
        .focusable(true)
        .focus_inset(p)
        .fill(if open { p.hover } else { Color::TRANSPARENT })
        .hover(p.hover)
        .press(p.pressed)
        .transition(Transition::none())
        .child(text(label.to_owned()).font(pop::HEADER).color(p.text).shrink().min_w(0.0).truncate())
        .child(icon(&ic::CHEVRON_DOWN, 14.0).color(p.icon_muted))
}

fn menu_surface<S: PickerHost>(p: &Pal, info: &ProviderAccounts, lit: Option<usize>) -> El {
    let mut body = account_menu_body_head(p);
    let mut tail = Vec::with_capacity(2);
    for (idx, pick) in picks(info).into_iter().enumerate() {
        let opt = match &pick {
            Pick::Account { id, label, active } => {
                pop::Opt::new(format!("account-{id}"), label.clone()).role("menuitemradio").checked(*active)
            }
            Pick::Connect { manage: false } => pop::Opt::new("account-add", opencode_i18n::t!("settings.providers.account.add")),
            Pick::Connect { manage: true } => pop::Opt::new("account-manage", opencode_i18n::t!("dialog.model.account.manage")),
        }
        .active(lit == Some(idx));
        let account = matches!(pick, Pick::Account { .. });
        let (integration, name) = (info.integration.clone(), info.name.clone());
        let option = pop::option::<S>(
            p,
            MENU,
            opt,
            move |s: &mut S| s.pickers_mut().header_menu.hover(idx),
            move |s: &mut S, tx: &mut Tx| {
                tx.instant();
                run(s, &integration, &name, &pick, tx);
            },
        );
        if account {
            body = body.child(option);
        } else {
            tail.push(option);
        }
    }
    let surface = pop::surface::<S>(p, MENU, "model-account-menu", opencode_i18n::t!("settings.providers.account.group"));
    finish_account_menu(p, surface, body, tail)
}
