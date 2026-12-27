//! A section's color, drawn as the pinned area's groups draw theirs: a square before its name and
//! in the menus, and a thin rail beside its rows.

use super::super::pinned_area::{group_colors, group_square};
use super::super::section_head;
use super::*;
use crate::popup::{Item, Menu};
use crate::tabs::pins::{AUTO_COLORS, PinColor};

/// What runs down beside a section's rows.
pub(crate) enum Rail {
    /// Under a project's or a server's icon, the rows indented past it.
    Guide(Color),
    /// In a person's section's color, in the list's gutter, the rows where they'd be without it.
    Section(Color),
}

impl Rail {
    fn section(p: &Pal, color: PinColor) -> Rail {
        Rail::Section(solid(p, color))
    }

    /// `section`'s own, in the list and under the pointer.
    pub(super) fn beside(p: &Pal, section: &sec::Section) -> Option<Rail> {
        if sec::model::is_group(&section.id) {
            return Some(Rail::Guide(p.border_muted));
        }
        section.color.map(|c| Rail::section(p, c))
    }

    /// Section `id`'s, in the Recent sidebar.
    pub(crate) fn of_section(s: &App, p: &Pal, id: &str) -> Option<Rail> {
        sec::state(s).doc.get(id)?.color.map(|c| Rail::section(p, c))
    }
}

/// `color` itself, as its square's filled.
pub(crate) fn solid(p: &Pal, color: PinColor) -> Color {
    group_colors(color, p.dark).0
}

/// The square before a section's name, on the 16 pt icon grid.
pub(crate) fn square(p: &Pal, color: Option<PinColor>) -> Option<El> {
    color.map(|c| section_head::project_badge_slot(group_square(c, p.dark)))
}

pub(super) fn swatch(item: Item, color: Option<PinColor>) -> Item {
    let Some(c) = color else { return item };
    let ((light, light_edge, _), (dark, dark_edge, _)) = (group_colors(c, false), group_colors(c, true));
    item.swatch([light, light_edge], [dark, dark_edge])
}

/// Adds Group color to a header's `menu`.
pub(super) fn submenu(menu: Menu, current: Option<PinColor>) -> Menu {
    let colors = AUTO_COLORS.into_iter().fold(Menu::new(t!("tabs.groups.color")).min_width(144.0), |m, c| {
        m.item(swatch(Item::new(format!("color:{}", c.name()), c.label()), Some(c)).radio(Some(c) == current))
    });
    menu.submenu("color", t!("tabs.groups.color"), colors)
}

/// Runs an item [`submenu`] added to section `id`'s menu.
pub(super) fn pick(s: &mut App, id: &str, picked: &str) {
    if let Some(color) = picked.strip_prefix("color:").and_then(|c| PinColor::parse(Some(c))) {
        sec::recolor(s, id, color);
    }
}