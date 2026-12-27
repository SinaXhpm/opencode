//! A new-session tab's account and proxy, by its draft's ID: they go with its first prompt, which
//! sets the session it starts to them. An entry stays when its session starts, as a start that
//! fails brings its draft back; the ones written longest ago go once there are more than [`LIMIT`].

use opencode_kit::session_setup::SessionSetup;
use serde_json::{Value, json};

use crate::{App, Route};

const GLOBAL: &str = "opencode.global.dat";
const KEY: &str = "rune.tab-settings";
const LIMIT: usize = 64;

pub(super) fn read(draft: &str) -> SessionSetup {
    let entry = crate::storage::json(GLOBAL, KEY).and_then(|mut saved| saved.get_mut(draft).map(Value::take));
    entry.and_then(|entry| serde_json::from_value(entry).ok()).unwrap_or_default()
}

pub(super) fn write(s: &App, draft: &str, setup: &SessionSetup) {
    if !s.persists() {
        return;
    }
    let at = *s.now_ms;
    crate::storage::update(GLOBAL, KEY, |saved| {
        saved.remove(draft);
        if setup.is_empty() {
            return;
        }
        saved.insert(draft.to_owned(), json!({ "accounts": setup.accounts, "proxy": setup.proxy, "at": at }));
        while saved.len() > LIMIT {
            let Some(oldest) = saved.iter().min_by_key(|(_, e)| e["at"].as_i64().unwrap_or(0)).map(|(k, _)| k.clone()) else { break };
            saved.remove(&oldest);
        }
    });
}

/// What a prompt sent now carries for the session it starts, from a new-session tab.
pub(crate) fn for_prompt(s: &App) -> Option<SessionSetup> {
    let Route::Draft(draft) = &*s.route else { return None };
    Some(read(draft)).filter(|setup| !setup.is_empty())
}
