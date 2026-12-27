//! Tab groups in the top tab bar: the sections side tabs and the Recent sidebar list, laid out
//! along the bar (`view::tab_strip::groups`). Nothing is selected there, so a group starts with a
//! tab dropped onto another, or from a tab's menu.

use opencode_i18n::t;
use opencode_kernel::{KernelBuilder, OverlayRegistration};
use rune::Tx;

use super::model::{self, Doc, Drop, Entry, Laid, Section};
use super::{naming, ops, state, state_mut};
use crate::App;
use crate::tabs::Tab;
use crate::tabs::actions::NavSurface;

/// Registers what letting go of a tab held over another makes, said under it.
pub(super) fn register(builder: &mut KernelBuilder<App>) {
    builder.register_overlay(OverlayRegistration::<App>::new("tabs.group_hint").with_render(
        crate::overlays::layer::SURFACE_POPOVER,
        crate::view::tab_strip::groups::hint::overlay,
    ));
}

/// Whether the open tabs are listed in their groups now, down the side or across the top.
pub fn shows(s: &App) -> bool {
    s.nav_surface() == NavSurface::Tabs
}

/// Whether the top tab bar lists them.
pub fn top(s: &App) -> bool {
    shows(s) && !s.settings.new_navigation.manual_list()
}

/// The tabs `laid` shows, in order. The top bar keeps the open tab of a folded group in sight,
/// after its label.
pub fn reachable<'a>(s: &'a App, laid: &'a Laid) -> impl Iterator<Item = usize> + 'a {
    let open = top(s).then(|| s.current_tab_str()).flatten();
    laid.entries.iter().flat_map(move |e| {
        let (tabs, folded) = match e {
            Entry::Tab(i) => (std::slice::from_ref(i), false),
            Entry::Section(sec, tabs) => (tabs.as_slice(), sec.collapsed),
        };
        tabs.iter().copied().filter(move |&i| {
            !folded || open.is_some_and(|uid| s.tabs.get(i).is_some_and(|t| t.uid_eq(uid)))
        })
    })
}

/// Side tabs `uids` let go at `drop`.
pub(super) fn dropped(s: &mut App, uids: &[String], drop: &Drop, tx: &mut Tx) {
    match drop {
        Drop::Onto(onto) => join(s, uids, onto, tx),
        _ => ops::land(s, uids, drop),
    }
}

/// Tabs `uids` let go on tab `onto`: into its group, just after it, or all of them into a new
/// group where `onto` stands, its name field open.
pub fn join(s: &mut App, uids: &[String], onto: &str, tx: &mut Tx) {
    if s.tab(onto).is_none() || uids.iter().any(|uid| uid == onto || s.tab(uid).is_none()) {
        return;
    }
    let after = Drop::After(onto.to_owned());
    if state(s).doc.section_of(onto).is_some() {
        return ops::land(s, uids, &after);
    }
    let mut both = vec![onto.to_owned()];
    both.extend_from_slice(uids);
    let before = ops::capture_snapshot(s, true, None);
    state_mut(s).history.push(before);
    let guess = ops::shared_name(s, &both);
    let id = crate::windows::store::new_id();
    let name = state(s).doc.unique_name(guess.as_deref().unwrap_or(t!("rune.sections.new")), &id);
    let section = Section { id: id.clone(), name: name.clone(), ..Section::default() };
    ops::rearrange(s, |items| {
        model::land(items, uids, &after);
        model::gather(items, &both, section);
    });
    ops::clear_selection(s);
    let text = if guess.is_some() { name.as_str() } else { "" };
    super::naming_step(s, naming::Event::Start { section: &id, text, before: &name, created: true }, tx);
}

/// What letting go of a tab on tab `onto` makes, for its preview: the group it goes into, or the
/// new one in the color it would get.
pub fn joined(s: &App, onto: &Tab) -> Section {
    let doc = &state(s).doc;
    if let Some(section) = doc.section_of(onto.uid_str()) {
        return section.clone();
    }
    let mut next: Doc = doc.clone();
    next.sections.push(Section { members: vec![onto.uid()], ..Section::default() });
    next.color_rest();
    next.sections.pop().unwrap_or_default()
}
