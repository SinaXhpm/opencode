//! The bar with groups in it: the strip `tab_strip::strip` draws, its labels and ends between the
//! tabs, every width worked out here.

use std::hash::{Hash, Hasher};
use std::rc::Rc;

use rune::{El, Tx};
use rune_kit::shell::{
    BAND_PAST, TabDragMode, TabDragPhase, TabOrientation, TabOverflow, TabSlot, TabStrip, TearOutSpec,
};
use rune_kit::Kit;
use rustc_hash::FxHasher;

use super::super::{MATCHED, StripCtx, cache, compute_tab_meta, menu_matches_tab, slot, tab_drag_incoming_active, tab_words, target};
use super::chip::{self, Look};
use super::{Bar, Cell, DWELL, GAP, Key, dropped_onto, group_at, labeled, moved, together};
use crate::App;
use crate::Route;
use crate::palette::Pal;
use crate::session_menu::Spot;
use crate::tabs::Tab;
use crate::tabs::sections as sec;
use rune_theme_opencode::icons as ic;

/// The width of each of `tabs` tabs: what the strip gives them without groups, less `taken`.
fn tab_width(k: &Kit, viewport: Option<f32>, tabs: usize, taken: f32) -> f32 {
    let TabOverflow::ShrinkThenScroll { min_width, max_width, pinned_width, fade_width } = TabOverflow::HORIZONTAL_DEFAULT else {
        return 0.0;
    };
    let Some(viewport) = viewport else { return k.text_size(max_width) };
    let trailing = k.text_size(28.0) + GAP;
    TabOverflow::ShrinkThenScroll {
        min_width: k.text_size(min_width),
        max_width: k.text_size(max_width),
        pinned_width: k.text_size(pinned_width),
        fade_width: k.text_size(fade_width),
    }
    .with_title_floor(TabOverflow::TITLE_FLOOR, k.text_scale())
    .tab_width(viewport - trailing - taken, tabs, 0, GAP)
}

/// The strip keyed `key` over `bar`, sharing `viewport` points, `trailing` after its last tab.
pub(crate) fn strip(s: &App, p: &Pal, key: &str, viewport: Option<f32>, trailing: El, mut bar: Bar) -> El {
    let k = crate::palette::kit(p);
    let tabs: &[Tab] = &s.tabs;
    // As the plain strip: a project's icon may still be loading.
    let _ = &*s.appearance_state.icons;
    let drag = &*s.gestures.tab_drag;
    let tab_w = drag.width_lock.unwrap_or_else(|| tab_width(&k, viewport, bar.tabs(), bar.taken()));
    let held = drag.dragging().and_then(|i| bar.cells.get(i).copied());
    // A label is dragged alone, its group behind it.
    if let Some(Cell::Label(g)) = held {
        bar.lift(g);
    }
    let keys: Rc<[Key]> = bar.keys(tabs).into();
    let ids: Rc<[String]> = keys.iter().map(Key::id).collect();
    let widths: Vec<f32> = bar
        .cells
        .iter()
        .map(|c| match c {
            Cell::Label(g) => bar.groups[*g].width,
            Cell::Tab(..) => tab_w,
            Cell::End(_) => super::END_W,
        })
        .collect();
    let count = ids.len();
    // The dragged tab wears the line of the group it would land in.
    let landing = match drag.phase() {
        TabDragPhase::Dragging(TabDragMode::Reorder { from, to, .. }) if from < count && matches!(held, Some(Cell::Tab(..))) => {
            let mut rest = keys.to_vec();
            rest.remove(from);
            group_at(&rest, to).and_then(|id| bar.groups.iter().position(|g| g.section.id == id))
        }
        _ => None,
    };

    let current = if s.settings_open() { None } else { s.current_tab_str() };
    let active_index = current.and_then(|uid| ids.iter().position(|id| id == uid));
    let menus = s.kernel.slots.get(&crate::session_menu::MENUS);
    let renaming_any = menus.renaming().is_some_and(|r| r.spot == Spot::Tab);
    let banded = count > BAND_PAST;
    let previewed = banded.then(|| s.previewed_tab()).flatten();
    let show_hints = crate::tab_hints::shown(s);
    let numbered = show_hints.then(|| s.nav_order());
    let routed_session = match &*s.route {
        Route::Session { id, server } => Some((server, s.root_of(id))),
        _ => None,
    };
    let touch_controls = session_view::style::touch_controls();
    let hover_none = session_view::style::hover_none();
    let can_tear = s.can_tear() && !matches!(held, Some(Cell::Label(_)));
    let hash = |f: &dyn Fn(&mut FxHasher)| {
        let mut h = FxHasher::default();
        f(&mut h);
        h.finish()
    };
    let ctx = StripCtx {
        pal_key: (p.theme, p.generation, p.dark, p.forced, p.readable, opencode_ui::readability::stamp()),
        icons_ver: cache::cell_ver(&s.appearance_state.icons),
        scale_bits: session_view::scroller::device_scale().to_bits(),
        locale_id: opencode_i18n::locale().id(),
        vertical: false,
        count,
        viewport_bits: viewport.map(f32::to_bits),
        width_lock_bits: drag.width_lock.map(f32::to_bits),
        nav_ids_ver: hash(&|h| ids.hash(h)),
        // Every width: a drag measures the whole bar.
        order_ver: hash(&|h| widths.iter().for_each(|w| w.to_bits().hash(h))),
        active_index,
        menu_on: menus.on.as_ref(),
        dragging_idx: drag.dragging(),
        drag_active: matches!(drag.phase(), TabDragPhase::Dragging(_) | TabDragPhase::Dropping { .. }) || tab_drag_incoming_active(s, drag),
        drag_pressed: matches!(drag.phase(), TabDragPhase::Pressed { .. }),
        renaming_any,
        switching: s.switching_layout(),
        spring: s.switch_spring(),
        routed_session,
        show_hints,
        sel_on: false,
        sel_mod: false,
        sel_active: false,
        can_tear,
        touch_controls,
        hover_none,
        heard: s.browser_heard_stamp(),
        look: None,
    };

    let slots = bar
        .cells
        .iter()
        .zip(ids.iter())
        .zip(&widths)
        .map(|((cell, id), w)| {
            let keep = banded
                && match cell {
                    Cell::Label(g) => chip::naming(s, &bar.groups[*g].section.id).is_some(),
                    Cell::Tab(i, _) => {
                        menu_matches_tab(menus.on.as_ref(), &tabs[*i]) || menus.renames(&target(s, &tabs[*i])) || previewed == Some(id)
                    }
                    Cell::End(_) => false,
                };
            TabSlot::new(id.clone()).width(*w).keep(keep)
        })
        .collect();
    let marks = s.marks_snapshot();
    let places = slot::BreakPlan::new(count, false, Vec::new());
    let doc = &sec::state(s).doc;
    let nav_ids = Rc::clone(&ids);
    let build = move |index: usize| {
        let cell = bar.cells[index];
        // What may be dropped onto it: nothing it already shares a group with.
        let takes = match (held, cell) {
            (Some(Cell::Label(_) | Cell::End(_)), _) | (_, Cell::End(_)) => false,
            (Some(Cell::Tab(from, _)), Cell::Label(g)) => !bar.groups[g].tabs.contains(&from),
            (Some(Cell::Tab(from, _)), Cell::Tab(i, _)) => !together(doc, &tabs[from], &tabs[i]),
            (None, _) => true,
        };
        let on = |g: usize| matches!(bar.cells.get(index + 1), Some(Cell::Tab(_, Some(next))) if *next == g);
        match cell {
            Cell::Label(g) => {
                let line = on(g).then(|| bar.line(g, true)).flatten();
                chip::label(s, p, &bar.groups[g], line, tab_w).allow_drop_onto(takes)
            }
            Cell::End(g) => chip::end(&bar.groups[g].section.id),
            Cell::Tab(i, group) => {
                let t = &tabs[i];
                let uid = t.uid_str();
                let line = if held == Some(cell) {
                    landing.and_then(|g| bar.line(g, false))
                } else {
                    group.and_then(|g| bar.line(g, on(g)))
                };
                let apart = matches!(index.checked_sub(1).map(|i| bar.cells[i]), Some(Cell::Label(_) | Cell::End(_)));
                let meta = compute_tab_meta(s, t, uid, active_index == Some(index), ctx, Some(&marks));
                let shortcut = numbered.as_ref().and_then(|order| order.iter().take(9).position(|u| u == uid)).map(|i| i + 1);
                slot::item(
                    s,
                    p,
                    key,
                    t,
                    &meta,
                    uid,
                    index,
                    i,
                    Rc::clone(&nav_ids),
                    false,
                    None,
                    shortcut,
                    Some(places.for_tab(index)),
                    StripCtx { look: Some(Look { line, apart }), ..ctx },
                )
                .width(tab_w)
                .allow_drop_onto(takes)
            }
        }
    };

    let mut strip = TabStrip::new(key, TabOrientation::Horizontal)
        .words(tab_words())
        .lazy_tabs(slots, build)
        .active(current)
        .viewport_width(viewport)
        .overflow(TabOverflow::Scroll { fade_width: k.text_size(24.0) })
        .tab_min_width(0.0)
        .tab_max_width(f32::INFINITY)
        .fill(p.bg_deep)
        .close_icon(&ic::XMARK_SMALL)
        .close_tab_stop(true)
        .busy_indicator(|k| session_view::style::tab_busy_glyph(k, 14.0))
        .matched_prefix(Some(MATCHED))
        .label(opencode_i18n::t!("titlebar.tabs"))
        .select_on_drag_start(!touch_controls)
        .hover_none(hover_none)
        .allow_drop_onto(true)
        .drop_onto_dwell(DWELL)
        .drag_state(drag, |s: &mut App| &mut s.gestures.tab_drag)
        // A label takes its own presses.
        .on_select(|s: &mut App, id, tx| {
            if labeled(id).is_none() {
                s.select_tab_from_tablist(id, tx);
            }
        })
        .on_close(move |s: &mut App, id, tx| {
            if !tx.by_keys() {
                s.gestures.tab_drag.width_lock = Some(tab_w);
            }
            s.close_tab_animated(id, tx);
        })
        .on_double_click(|s: &mut App, id, tx| {
            tx.instant();
            if let Some(group) = labeled(id) {
                sec::start_rename(s, group, tx);
            } else if let Some(target) = s.tab(id).map(|t| target(s, t)) {
                s.begin_rename(&target);
            }
        })
        .on_hover(|s: &mut App, id, inside, tx| {
            if labeled(id).is_some() {
                return tx.live_only();
            }
            s.hover_prefetch(id, inside, tx);
            s.preview_hover(id, inside, tx);
        })
        .on_reorder(move |s: &mut App, r, _| moved(s, &keys, r.from, r.to))
        .on_drop_onto_tx(|s: &mut App, onto, tx: &mut Tx| dropped_onto(s, &onto.id, &onto.target_id, tx))
        .trailing_action(trailing);
    if can_tear {
        strip = strip
            .tear_out(Some(TearOutSpec { detach_distance: 36.0, lone: true, ..TearOutSpec::default() }))
            .on_tear_move(|s: &mut App, m, tx| {
                if labeled(&m.id).is_none() {
                    s.tear_move(m, tx);
                }
            })
            .on_tear_out(|s: &mut App, t, tx| {
                if labeled(&t.id).is_none() {
                    s.tear_release(t, tx);
                }
            });
    }
    strip
        .build(&k)
        .on_wheel(|s: &mut App, _, tx: &mut Tx| {
            s.preview_scroll_wheel(tx);
            false
        })
        .on_pointer_move_local(|s: &mut App, p: rune::PointerEvent, tx: &mut Tx| {
            s.preview_pointer_moved([p.window_x, p.window_y], tx);
        })
        .on_layout_tx(|s: &mut App, r: [f32; 4], tx: &mut Tx| {
            tx.live_only();
            s.strip_laid_out(r);
        })
}
