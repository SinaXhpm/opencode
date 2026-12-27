//! The gear in a session's header, beside its context and cost.

use opencode_i18n::t;
use rune::{El, Tx, icon, row};
use rune_theme_opencode::icons as ic;

use crate::App;
use crate::palette::Pal;

/// Opens the open tab's settings.
pub(crate) fn button(p: &Pal) -> El {
    let label = t!("rune.tabs.settings.title");
    row()
        .role("button")
        .label(label)
        .has_popup(rune::HasPopup::Dialog)
        .help(label)
        .size(28.0, 28.0)
        .center()
        .radius(6.0)
        .hover(p.hover)
        .press(p.pressed)
        .on_press(|s: &mut App, tx: &mut Tx| {
            if let Some(uid) = s.current_tab() {
                super::open(s, &uid, tx);
            }
        })
        .child(icon(&ic::SETTINGS_GEAR, 16.0).color(p.icon_muted))
}