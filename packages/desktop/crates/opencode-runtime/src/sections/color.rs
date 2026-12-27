//! A section's color, from the palette the pinned area's groups use.

use super::model::{Doc, Section};
use crate::pins::{AUTO_COLORS, PinColor};

impl Doc {
    /// Gives each section without a color the first one the fewest sections have, so neighbours
    /// tell apart. Sections saved before they had colors get theirs in the same order every time.
    pub fn color_rest(&mut self) {
        for i in 0..self.sections.len() {
            if self.sections[i].color.is_none() {
                self.sections[i].color = fewest(&self.sections);
            }
        }
    }
}

fn fewest(sections: &[Section]) -> Option<PinColor> {
    AUTO_COLORS.into_iter().min_by_key(|c| sections.iter().filter(|s| s.color == Some(*c)).count())
}