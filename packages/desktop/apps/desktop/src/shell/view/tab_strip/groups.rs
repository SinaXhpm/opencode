//! Tab groups in the top tab bar: a group's label in its color, then its tabs over a line of that
//! color, anywhere among the other tabs. A press on a label folds its group, a drag carries it, a
//! right-click opens its menu. A tab let go inside a group joins it, and one held over another tab
//! makes a group of the two (`hint` says so beforehand).
//!
//! The strip knows only tabs, so a label is one to it. So is the end of each open group, unseen
//! and 2 points wide: a tab let go before it is the group's last, one let go after it is in none.

mod chip;
pub(crate) mod hint;
mod strip;

use std::time::Duration;

use rune::Tx;

use chip::Line;
use crate::App;
use crate::tabs::Tab;
use crate::tabs::sections::{self as sec, Drop, Section, model};

pub(super) use chip::Look;
pub(crate) use strip::strip;

/// How long a tab is held over another before letting go groups them.
pub(super) const DWELL: Duration = Duration::from_millis(500);
/// Points between two tabs of the bar.
const GAP: f32 = 6.0;
/// An open group's end.
const END_W: f32 = 2.0;

const LABEL: &str = "group:";
const END: &str = "group-end:";

/// What stands in the bar.
#[derive(Clone, Debug, PartialEq, Eq)]
enum Key {
    Label(String),
    Tab(String),
    End(String),
}

impl Key {
    /// Its id in the strip.
    fn id(&self) -> String {
        match self {
            Key::Label(id) => format!("{LABEL}{id}"),
            Key::Tab(uid) => uid.clone(),
            Key::End(id) => format!("{END}{id}"),
        }
    }
}

/// The group whose label has strip id `id`.
fn labeled(id: &str) -> Option<&str> {
    id.strip_prefix(LABEL)
}

/// One place in the bar: a group by its place in [`Bar::groups`], a tab by its place in the
/// window's.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Cell {
    Label(usize),
    Tab(usize, Option<usize>),
    End(usize),
}

struct Group {
    section: Section,
    /// Its open tabs, in order.
    tabs: Vec<usize>,
    /// How wide its label is.
    width: f32,
}

/// The bar while it has a group in it.
pub(crate) struct Bar {
    groups: Vec<Group>,
    cells: Vec<Cell>,
}

impl Bar {
    pub(crate) fn of(s: &App) -> Option<Bar> {
        if !sec::top(s) || sec::state(s).doc.sections.is_empty() {
            return None;
        }
        let open = s.current_tab_str();
        let mut bar = Bar { groups: Vec::new(), cells: Vec::new() };
        for entry in sec::laid(s).entries {
            let (section, tabs) = match entry {
                sec::Entry::Tab(i) => {
                    bar.cells.push(Cell::Tab(i, None));
                    continue;
                }
                sec::Entry::Section(section, tabs) => (section, tabs),
            };
            let g = bar.groups.len();
            bar.cells.push(Cell::Label(g));
            let shows = |i: usize| !section.collapsed || open.is_some_and(|uid| s.tabs.get(i).is_some_and(|t| t.uid_eq(uid)));
            let before = bar.cells.len();
            bar.cells.extend(tabs.iter().filter(|&&i| shows(i)).map(|&i| Cell::Tab(i, Some(g))));
            if bar.cells.len() > before {
                bar.cells.push(Cell::End(g));
            }
            let width = chip::width(s, &section, &tabs);
            bar.groups.push(Group { section, tabs, width });
        }
        (!bar.groups.is_empty()).then_some(bar)
    }

    /// How many tabs share its width.
    pub(crate) fn tabs(&self) -> usize {
        self.cells.iter().filter(|c| matches!(c, Cell::Tab(..))).count()
    }

    /// The points its labels and ends take, with the gap after each.
    pub(crate) fn taken(&self) -> f32 {
        self.cells
            .iter()
            .map(|c| match c {
                Cell::Label(g) => self.groups[*g].width + GAP,
                Cell::End(_) => END_W + GAP,
                Cell::Tab(..) => 0.0,
            })
            .sum()
    }

    /// Leaves group `g` only its label, as while that's dragged.
    fn lift(&mut self, g: usize) {
        self.cells.retain(|c| !matches!(c, Cell::Tab(_, Some(at)) | Cell::End(at) if *at == g));
    }

    fn keys(&self, tabs: &[Tab]) -> Vec<Key> {
        self.cells
            .iter()
            .map(|c| match c {
                Cell::Label(g) => Key::Label(self.groups[*g].section.id.clone()),
                Cell::End(g) => Key::End(self.groups[*g].section.id.clone()),
                Cell::Tab(i, _) => Key::Tab(tabs.get(*i).map(Tab::uid).unwrap_or_default()),
            })
            .collect()
    }

    fn line(&self, g: usize, on: bool) -> Option<Line> {
        self.groups[g].section.color.map(|color| Line { color, on })
    }
}

/// The open group a tab let go at `at` among `rest` is in.
fn group_at(rest: &[Key], at: usize) -> Option<&str> {
    let label = rest[..at.min(rest.len())].iter().rev().find_map(|k| match k {
        Key::Label(id) => Some(Some(id)),
        Key::End(_) => Some(None),
        Key::Tab(_) => None,
    });
    label.flatten().filter(|id| rest.iter().any(|k| matches!(k, Key::End(end) if end == *id))).map(String::as_str)
}

/// Where a tab let go at `at` goes, `rest` being the bar without it.
fn drop_at(rest: &[Key], at: usize) -> Drop {
    let at = at.min(rest.len());
    let inside = group_at(rest, at);
    match at.checked_sub(1).map(|i| &rest[i]) {
        Some(Key::Tab(uid)) => return Drop::After(uid.clone()),
        Some(Key::Label(id)) if inside == Some(id.as_str()) => return Drop::Into { id: id.clone(), prepend: true },
        _ => {}
    }
    match rest.get(at) {
        Some(Key::Tab(uid)) => Drop::Before(uid.clone()),
        Some(Key::Label(id)) => Drop::BeforeSection(id.clone()),
        Some(Key::End(_)) | None => Drop::End,
    }
}

/// How many groups and tabs in none stand before `at`.
fn units(rest: &[Key], at: usize) -> usize {
    (0..at.min(rest.len()))
        .filter(|&i| match &rest[i] {
            Key::Label(_) => true,
            Key::Tab(_) => group_at(rest, i).is_none(),
            Key::End(_) => false,
        })
        .count()
}

/// Which place among the groups and loose tabs a label let go at `at` takes, `rest` being the bar
/// without its group. Inside another group, it goes to the nearer side of that one.
fn unit_at(rest: &[Key], at: usize) -> usize {
    let at = at.min(rest.len());
    let before = units(rest, at);
    let Some(id) = group_at(rest, at) else { return before };
    let place = |want: &Key| rest.iter().position(|k| k == want).unwrap_or(at);
    let (label, end) = (place(&Key::Label(id.to_owned())), place(&Key::End(id.to_owned())));
    if (at - label) * 2 <= end - label { before - 1 } else { before }
}

/// The strip moved what's at `from` to `to`.
fn moved(s: &mut App, keys: &[Key], from: usize, to: usize) {
    if from == to || from >= keys.len() || to >= keys.len() {
        return;
    }
    let mut rest = keys.to_vec();
    match rest.remove(from) {
        Key::Tab(uid) => {
            let drop = drop_at(&rest, to);
            sec::land(s, &[uid], &drop);
        }
        // Its tabs show only when a key moved it: one place either way.
        Key::Label(id) if keys.contains(&Key::End(id.clone())) => {
            let place = units(keys, from);
            sec::reorder_section(s, &id, if to > from { place + 1 } else { place.saturating_sub(1) });
        }
        Key::Label(id) => {
            let place = unit_at(&rest, to);
            sec::reorder_section(s, &id, place);
        }
        Key::End(_) => {}
    }
}

/// Tab `id` was let go on `onto`, a tab or a group's label.
pub(super) fn dropped_onto(s: &mut App, id: &str, onto: &str, tx: &mut Tx) {
    if labeled(id).is_some() {
        return;
    }
    match labeled(onto) {
        Some(group) => sec::move_to(s, &[id.to_owned()], group),
        None => sec::join(s, &[id.to_owned()], onto, tx),
    }
}

/// Where a tab from another window goes in this one's bar.
#[cfg(not(target_arch = "wasm32"))]
pub(crate) enum Incoming {
    At(Drop),
    Onto(String),
}

/// Where a tab from another window lands, let go now: `None` when the strip's own place for it
/// says it all.
#[cfg(not(target_arch = "wasm32"))]
pub(crate) fn incoming(s: &App) -> Option<Incoming> {
    if !sec::top(s) {
        return None;
    }
    let drag = &*s.gestures.tab_drag;
    if let Some(at) = drag.incoming_target() {
        return hint::target(s, at).map(|t| match t {
            hint::Target::Group(id) => Incoming::At(Drop::Into { id, prepend: false }),
            hint::Target::Tab(uid) => Incoming::Onto(uid),
        });
    }
    let at = drag.incoming_slot()?;
    Some(Incoming::At(drop_at(&Bar::of(s)?.keys(&s.tabs), at)))
}

/// Whether two tabs of the window are in one group.
fn together(doc: &model::Doc, a: &Tab, b: &Tab) -> bool {
    doc.section_of(a.uid_str()).is_some_and(|x| x.members.iter().any(|m| b.uid_eq(m)))
}
