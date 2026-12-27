//! What letting go makes, said under the tab another is held over: a new group, or the one it
//! joins, in that group's color.

use opencode_i18n::t;
use rune::{Align, Cx, El, Side, row, text};

use super::{Bar, Cell, LABEL};
use crate::App;
use crate::palette::{Elevate as _, Pal, pal};
use crate::tabs::Tab;
use crate::tabs::sections as sec;
use crate::view::sidebar::sections as look;

pub(super) enum Target {
    Tab(String),
    Group(String),
}

/// What stands at `at` in the bar, when a tab can be dropped onto it.
pub(super) fn target(s: &App, at: usize) -> Option<Target> {
    if let Some(bar) = Bar::of(s) {
        return match *bar.cells.get(at)? {
            Cell::Tab(i, _) => s.tabs.get(i).map(|t| Target::Tab(t.uid())),
            Cell::Label(g) => Some(Target::Group(bar.groups[g].section.id.clone())),
            Cell::End(_) => None,
        };
    }
    let (shown, _) = crate::shell::navigation::tabs::horizontal_strip_indices(s);
    shown.get(at).and_then(|&i| s.tabs.get(i)).map(|t| Target::Tab(t.uid()))
}

pub(crate) fn overlay(s: &App, cx: &mut Cx<App>) -> Vec<El> {
    let drag = &*s.gestures.tab_drag;
    let Some(at) = drag.drop_onto_target().or_else(|| drag.incoming_target()).filter(|_| sec::top(s)) else {
        return Vec::new();
    };
    let p = &pal(s.dark(cx));
    let said = match target(s, at) {
        Some(Target::Tab(uid)) => s.tab(&uid).map(|t| (uid.clone(), sec::joined(s, t), grouped(s, t))),
        Some(Target::Group(id)) => sec::state(s).doc.get(&id).map(|x| (format!("{LABEL}{id}"), x.clone(), true)),
        None => None,
    };
    said.map(|(id, section, joins)| {
        bubble(p, &section, joins).key("tab-group-hint").anchored(format!("t-{id}"), Side::Bottom, Align::Center, 8.0).inert()
    })
    .into_iter()
    .collect()
}

fn grouped(s: &App, t: &Tab) -> bool {
    sec::state(s).doc.section_of(t.uid_str()).is_some()
}

/// `section` in its color: the one a tab `joins`, or the new one it starts.
pub(crate) fn bubble(p: &Pal, section: &sec::Section, joins: bool) -> El {
    let words = if joins { t!("rune.sections.joins", name = section.name.clone()) } else { t!("rune.sections.new").to_owned() };
    row()
        .h(28.0)
        .pl(6.0)
        .pr(10.0)
        .gap(4.0)
        .center_y()
        .radius(8.0)
        .fill(p.layer1)
        .elevate(p.floating)
        .children(look::color::square(p, section.color))
        .child(text(words).font(crate::view::UI_MED).color(p.text))
}
