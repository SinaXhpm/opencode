//! How a group shows in the bar: its label, and the line of its color under its tabs.

use opencode_runtime::pins::PinColor;
use rune::{Color, El, PointerPress, TextStyle, Tx, TxHandler, el, row, text};
use rune_kit::shell::{TabDragState, TabItem};

use super::{END_W, GAP, Group};
use crate::App;
use crate::palette::Pal;
use crate::tabs::sections::{self as sec, Section};
use crate::view::sidebar::sections as look;

const FONT: TextStyle = TextStyle::new(12.0, 600.0).lh(16.0);
/// Before and after what a label says.
const PAD: f32 = 8.0;
const BETWEEN: f32 = 5.0;
/// The longest a name shows.
const NAME_W: f32 = 132.0;
/// A label while its name is typed.
const FIELD_W: f32 = 156.0;
const MARK_W: f32 = 14.0;
const RADIUS: f32 = 6.0;

/// A line of a group's color along the bar's foot.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub(super) struct Line {
    pub color: PinColor,
    /// It goes on over the gap to the next tab.
    pub on: bool,
}

impl Line {
    fn el(self, p: &Pal) -> El {
        el().key("group-line")
            .pin(Some(0.0), None, Some(if self.on { -GAP } else { 0.0 }), Some(0.0))
            .h(2.0)
            .fill(look::color::solid(p, self.color))
            .a11y_hidden()
    }
}

/// How one tab stands among the groups.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub(crate) struct Look {
    pub(super) line: Option<Line>,
    /// A label or a group's end stands before it, where a separator would.
    pub(super) apart: bool,
}

impl Look {
    pub(in super::super) fn paint(self, mut slot: El, p: &Pal) -> El {
        if self.apart {
            unseparated(&mut slot);
        }
        slot.children(self.line.map(|l| l.el(p)))
    }
}

fn unseparated(slot: &mut El) {
    slot.children.retain(|c| c.key_ref() != Some("separator"));
}

/// Group `id`'s name field, while it's named.
pub(super) fn naming<'a>(s: &'a App, id: &str) -> Option<&'a rune::TextEdit> {
    sec::state(s).naming.editing().filter(|(at, _)| *at == id).map(|(_, field)| field)
}

fn text_w(words: &str) -> f32 {
    rune::text::measure(words, &[], FONT, None).0.ceil() + 1.0
}

/// The width of `section`'s label.
pub(super) fn width(s: &App, section: &Section, tabs: &[usize]) -> f32 {
    if naming(s, &section.id).is_some() {
        return FIELD_W;
    }
    let name = PAD * 2.0 + text_w(&section.name).min(NAME_W);
    if !section.collapsed {
        return name;
    }
    let mark = if look::head_mark(s, tabs).is_some() { BETWEEN + MARK_W } else { 0.0 };
    name + BETWEEN + text_w(&tabs.len().to_string()) + mark
}

/// What a label shows: the name, and folded, how many tabs it hides and the most pressing of what
/// they're doing.
fn chip(s: &App, p: &Pal, group: &Group) -> El {
    let section = &group.section;
    let tint = section.color.map_or(p.muted, |c| look::color::solid(p, c));
    let count = section.collapsed.then(|| text(group.tabs.len().to_string()).key("count").font(FONT).color(p.muted));
    let mark = section
        .collapsed
        .then(|| look::head_mark(s, &group.tabs))
        .flatten()
        .map(|m| row().key("mark").size(MARK_W, MARK_W).center().a11y_hidden().child(look::status_mark(p, m)));
    row()
        .key("chip")
        .pin(Some(0.0), Some(3.0), Some(0.0), Some(3.0))
        .px(PAD)
        .gap(BETWEEN)
        .center_y()
        .radius(RADIUS)
        .fill(tint.alpha(if p.dark { 0.28 } else { 0.18 }))
        .box_shadow(Pal::ring_in(tint.alpha(0.55)))
        .child(
            el().key("hover")
                .pin(Some(0.0), Some(0.0), Some(0.0), Some(0.0))
                .radius(RADIUS)
                .fill(p.hover)
                .group_opacity(0.0, 1.0)
                .transition(rune::Transition::none())
                .motion_intent(rune::MotionIntent::CUT),
        )
        .child(
            text(section.name.clone())
                .key("name")
                .font(FONT)
                .color(p.text)
                .shrink()
                .min_w(0.0)
                .truncate()
                .dir(rune::Direction::Auto),
        )
        .children(count)
        .children(mark)
}

/// A press on group `id`'s label folds it, or opens it out. The other tabs keep their width
/// `tab_w` while the pointer stays, so a folded group's label is still under it.
fn fold(s: &mut App, id: &str, tab_w: f32, tx: &mut Tx) {
    let folds = sec::state(s).doc.get(id).is_some_and(|x| !x.collapsed);
    *s.gestures.tab_drag = TabDragState::default();
    s.gestures.tab_drag.width_lock = (folds && !tx.by_keys()).then_some(tab_w);
    sec::toggle(s, id, tx);
}

/// `group`'s label, a tab to the strip.
pub(super) fn label<'a>(s: &App, p: &Pal, group: &Group, line: Option<Line>, tab_w: f32) -> TabItem<'a, App> {
    let section = &group.section;
    let title = if section.collapsed { format!("{} ({})", section.name, group.tabs.len()) } else { section.name.clone() };
    let hint = if text_w(&section.name) > NAME_W { section.name.clone() } else { String::new() };
    let field = naming(s, &section.id);
    let body = match field {
        Some(field) => row()
            .key("naming")
            .pin(Some(0.0), Some(0.0), Some(0.0), Some(0.0))
            .center_y()
            .child(look::name_field(p, field, PAD, RADIUS)),
        None => chip(s, p, group),
    };
    let line = line.map(|l| l.el(p));
    let (fold_id, menu_id) = (section.id.clone(), section.id.clone());
    let press = field.is_none().then(|| TxHandler::new(move |s: &mut App, tx: &mut Tx| fold(s, &fold_id, tab_w, tx)));
    let mut item = TabItem::new(super::Key::Label(section.id.clone()).id(), title)
        .closable(false)
        .help(hint)
        .width(group.width)
        .on_secondary_press(move |s: &mut App, press: PointerPress, tx: &mut Tx| look::group_menu(s, &menu_id, press, tx));
    if field.is_some() {
        item = item.editor(el());
    }
    item.decorate(move |mut slot, _| {
        unseparated(&mut slot);
        if let Some(pill) = slot.children.iter_mut().find(|c| c.key_ref() == Some("pill")) {
            pill.children.retain(|c| c.key_ref() == Some("ground"));
            pill.children.push(body);
            if let Some(press) = &press {
                pill.set_on_press(press.clone());
            }
        }
        if let Some(press) = press {
            slot.set_on_press(press);
        }
        slot.hover(Color::TRANSPARENT).children(line)
    })
}

/// Group `id`'s end: nothing to see or press.
pub(super) fn end<'a>(id: &str) -> TabItem<'a, App> {
    TabItem::new(super::Key::End(id.to_owned()).id(), "").closable(false).help("").width(END_W).allow_drop_onto(false).decorate(|mut slot, _| {
        slot.children.clear();
        slot.inert().a11y_hidden()
    })
}
