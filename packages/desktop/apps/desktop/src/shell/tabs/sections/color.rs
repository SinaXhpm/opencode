//! A section's color, picked from its header's menu.

use opencode_runtime::pins::PinColor;

use super::{state, update};
use crate::App;

pub fn recolor(s: &mut App, id: &str, color: PinColor) {
    if state(s).doc.get(id).is_none_or(|x| x.color == Some(color)) {
        return;
    }
    update(s, |d| {
        if let Some(sec) = d.get_mut(id) {
            sec.color = Some(color);
        }
    });
}