//! The storybook's `Pickers/Model picker`: Desktop's model dialog with several providers, one
//! model under three of them, and three recent models under Recent. Its group headers say the
//! providers' names ("Anomaly / RITB"), as the live list's do. Its Efforts variant opens the lit
//! model's flyout beside it; its Favorite variant stars one model, so Favorites leads the list.
//! Its Starred variants add Nimbus 3 under three providers with the free one starred: under
//! Favorites with no search, by provider with a search, and with ⌘F starring a second as it
//! searches. R replays; O opens or closes the flyout; F presses ⌘F on the lit model.

use crate::pickers::{EffortFlyout as _, PickerHost as _};
use rune::Play;

use crate::App;
use crate::pickers::Kind;
use crate::stories::{Story, Trigger, replay};

const CURRENT: &str = "opencode:claude-opus-4-1";

const KEYS: &[Trigger] = &[
    replay(open),
    Trigger { key: 'o', label: "Open or close the efforts", run: |s, _| {
        if let Some(key) = s.picker_active() { s.toggle_effort_flyout(&key); }
    } },
    Trigger { key: 'f', label: "Press ⌘F on the lit model", run: |s, _| favorite_key(s) },
];

const VARIANTS: &[(&str, usize)] = &[
    ("List", 0), ("Efforts", 1), ("Favorite", 2), ("Keyboard budget", 3), ("Manage", 4),
    ("Starred", 5), ("Starred, searched", 6), ("Starred, ⌘F searching", 7),
];

/// The Starred variants' favorite: the free Nimbus 3, so its star sits beside Free.
const STARRED: &str = "opencode:nimbus-3";

/// ⌘F on the lit row, through the dialog's own keys.
fn favorite_key(s: &mut App) {
    let ev = rune::KeyEvent { key: rune::Key::Command('f'), mods: rune::Mods { cmd: true, ..Default::default() } };
    s.picker_key(&ev, &mut rune::Tx::default());
}

fn open(s: &mut App, _: &mut Play<App>) {
    s.finish_stream();
    let efforts = serde_json::json!([{"id": "low"}, {"id": "medium"}, {"id": "high"}, {"id": "xhigh"}]);
    let model = |id: &str, provider: &str, name: &str| serde_json::json!({"id": id, "providerID": provider, "name": name, "variants": efforts, "cost": [{"input": 3.0}]});
    let free = |id: &str, provider: &str, name: &str| serde_json::json!({"id": id, "providerID": provider, "name": name, "variants": efforts, "cost": [{"input": 0.0}]});
    let variant = *s.fixture_run.variant;
    let starred = variant >= 5;
    let mut models = serde_json::json!([
        model("claude-opus-4-1", "opencode", "Claude Opus 4.1"),
        model("claude-sonnet-4-5", "opencode", "Claude Sonnet 4.5"),
        model("gpt-5", "github-copilot", "GPT-5"),
        model("gpt-5", "openai", "GPT-5"),
        model("gpt-5-mini", "openai", "GPT-5 Mini"),
        model("gpt-5", "console-openai-test", "GPT-5"),
        model("kimi-k2.5", "console-moonshot-ai", "Kimi K2.5"),
        model("gemini-2.5-pro", "console-google", "Gemini 2.5 Pro"),
        model("grok-4", "xai", "Grok 4"),
    ]);
    if starred && let Some(list) = models.as_array_mut() {
        list.extend([
            free("nimbus-3", "opencode", "Nimbus 3"),
            model("nimbus-3", "acme", "Nimbus 3"),
            model("nimbus-3", "console-acme", "Nimbus 3"),
            model("nimbus-3-mini", "acme", "Nimbus 3 Mini"),
        ]);
    }
    s.composer_ext.pickers.load_live(&models, &serde_json::json!([{"id": "build"}]));
    // What the group headers say: `/api/provider`'s names, not the ids `/api/model` gives.
    s.composer_ext.pickers.load_providers(&serde_json::json!([
        { "id": "opencode", "name": "Anomaly / OpenCode" },
        { "id": "github-copilot", "name": "GitHub Copilot" },
        { "id": "openai", "name": "OpenAI" },
        { "id": "console-openai-test", "name": "Anomaly / RITB" },
        { "id": "console-moonshot-ai", "name": "Anomaly / Moonshot AI" },
        { "id": "console-google", "name": "Anomaly / Google" },
        { "id": "xai", "name": "xAI" },
        { "id": "acme", "name": "Acme" },
        { "id": "console-acme", "name": "Anomaly / Acme" },
    ]));
    s.composer_ext.pickers.prefs = Default::default();
    s.open_picker(Kind::Model);
    s.composer_ext.pickers.stage_effort(CURRENT, "xhigh");
    s.choose_picker(CURRENT);
    // `Vec::from` moves the owned array in; `.to_vec()` would clone each `String` once more.
    s.composer_ext.pickers.prefs.recent = Vec::from(["console-openai-test:gpt-5", "openai:gpt-5-mini", "xai:grok-4"].map(str::to_owned));
    if variant == 2 {
        s.composer_ext.pickers.prefs.favorites = vec!["openai:gpt-5-mini".to_owned()];
    }
    if starred {
        s.composer_ext.pickers.prefs.favorites = vec![STARRED.to_owned()];
    }
    s.composer.focused = false;
    if variant == 3 {
        let label = opencode_i18n::t!("usage.budget.left", amount = opencode_i18n::usd(72.0, 2));
        let mut badges = std::collections::HashMap::with_capacity(2);
        for id in ["opencode:claude-opus-4-1", "opencode:claude-sonnet-4-5"] {
            badges.insert(id.to_owned(), (label.clone(), false, Some(72.0)));
        }
        s.plugins.set_model_badges("story", 0, badges);
    } else {
        s.plugins.clear_model_badges("story", None);
    }
    s.open_picker(Kind::Model);
    if variant == 1 {
        s.toggle_effort_flyout(CURRENT);
    }
    if variant == 3 {
        s.composer_ext.pickers.activate(CURRENT.into());
        s.picker_key(&rune::KeyEvent { key: rune::Key::Right, mods: Default::default() }, &mut rune::Tx::default());
    }
    if variant == 4 {
        s.close_picker(false);
        s.composer_ext.pickers.open_manage();
    }
    if variant >= 6 {
        *s.composer_ext.pickers.search = rune::TextEdit::new("nimbus");
        s.composer_ext.pickers.search.focused = true;
        s.composer_ext.pickers.query_changed();
    }
    if variant == 7 {
        s.composer_ext.pickers.activate("acme:nimbus-3".into());
        favorite_key(s);
    }
}

fn seed_free_group_catalog(s: &mut App) {
    use crate::connect::catalog::ProviderInfo;
    use opencode_kit::integration::{Connection, Integration};

    crate::open_scene(s);
    s.finish_stream();
    let efforts = serde_json::json!([{"id": "low"}, {"id": "high"}]);
    let paid = |id: &str, provider: &str, name: &str| {
        serde_json::json!({"id": id, "providerID": provider, "name": name, "variants": efforts, "cost": [{"input": 3.0}]})
    };
    let free = |id: &str, provider: &str, name: &str| {
        serde_json::json!({"id": id, "providerID": provider, "name": name, "variants": efforts, "cost": [{"input": 0.0}]})
    };
    let models = serde_json::json!([
        paid("kimi", "opencode-go", "Kimi K2.5"),
        free("big-pickle", "opencode", "Big Pickle"),
        paid("claude-opus", "opencode", "Claude Opus 4.6"),
        paid("sonnet", "anthropic", "Claude Sonnet 4.6"),
        paid("gemini", "console-google", "Gemini 3.1 Pro"),
    ]);
    let providers = serde_json::json!([
        { "id": "opencode-go", "name": "NVIDIA / OpenCode Go", "integrationID": "opencode" },
        { "id": "opencode", "name": "NVIDIA / OpenCode", "integrationID": "opencode" },
        { "id": "anthropic", "name": "Anthropic", "integrationID": "anthropic" },
        { "id": "console-google", "name": "NVIDIA / Google", "integrationID": "opencode" },
    ]);
    s.composer_ext.pickers.load_live(&models, &serde_json::json!([{"id": "build"}]));
    s.composer_ext.pickers.load_providers(&providers);
    s.composer_ext.pickers.prefs = Default::default();
    s.composer.focused = false;
    s.seed_catalogs(
        vec![
            Integration {
                id: "opencode".into(),
                name: "OpenCode".into(),
                connections: vec![Connection { credential: true, id: "cred-nvidia".into(), label: "NVIDIA".into(), method: "oauth".into(), status: None, identity: None }],
                ..Default::default()
            },
            Integration { id: "anthropic".into(), name: "Anthropic".into(), ..Default::default() },
        ],
        vec![
            ProviderInfo { id: "opencode-go".into(), name: "NVIDIA / OpenCode Go".into(), integration: Some("opencode".into()) },
            ProviderInfo { id: "opencode".into(), name: "NVIDIA / OpenCode".into(), integration: Some("opencode".into()) },
            ProviderInfo { id: "anthropic".into(), name: "Anthropic".into(), integration: Some("anthropic".into()) },
            ProviderInfo { id: "console-google".into(), name: "NVIDIA / Google".into(), integration: Some("opencode".into()) },
        ],
    );
}

/// Claude Agent with two logins and OpenAI with two ChatGPT sign-ins, so each of their sections
/// has an account switcher, and Google with one API key, whose section has none.
fn seed_accounts_catalog(s: &mut App) {
    use crate::connect::catalog::ProviderInfo;
    use opencode_kit::integration::{Connection, Integration};

    crate::open_scene(s);
    s.finish_stream();
    let efforts = serde_json::json!([{"id": "low"}, {"id": "high"}]);
    let model = |id: &str, provider: &str, name: &str| {
        serde_json::json!({"id": id, "providerID": provider, "name": name, "variants": efforts, "cost": [{"input": 3.0}]})
    };
    let models = serde_json::json!([
        model("opus", "claude-agent", "Claude Opus 4.6"),
        model("sonnet", "claude-agent", "Claude Sonnet 4.6"),
        model("gpt-5.5", "openai", "GPT-5.5"),
        model("gpt-5.5-mini", "openai", "GPT-5.5 Mini"),
        model("gemini", "google", "Gemini 3.1 Pro"),
    ]);
    let providers = [("claude-agent", "Claude Agent"), ("openai", "OpenAI"), ("google", "Google")];
    let listed: Vec<serde_json::Value> =
        providers.iter().map(|(id, name)| serde_json::json!({ "id": id, "name": name, "integrationID": id })).collect();
    s.composer_ext.pickers.load_live(&models, &serde_json::json!([{"id": "build"}]));
    s.composer_ext.pickers.load_providers(&serde_json::Value::Array(listed));
    s.composer_ext.pickers.prefs = Default::default();
    s.composer.focused = false;
    let account = |id: &str, label: &str, method: &str| Connection {
        credential: true,
        id: id.into(),
        label: label.into(),
        method: method.into(),
        status: None,
        identity: None,
    };
    let integration = |id: &str, name: &str, connections| Integration { id: id.into(), name: name.into(), connections, ..Default::default() };
    s.seed_catalogs(
        vec![
            integration("claude-agent", "Claude Agent", vec![account("cred-work", "Work", "external"), account("cred-home", "Personal", "external")]),
            integration("openai", "OpenAI", vec![account("cred-b", "b@example.com", "oauth"), account("cred-a", "a@example.com", "oauth")]),
            integration("google", "Google", vec![account("cred-key", "Google", "key")]),
        ],
        providers
            .iter()
            .map(|(id, name)| ProviderInfo { id: (*id).into(), name: (*name).into(), integration: Some((*id).into()) })
            .collect(),
    );
}

rune_register::register!(crate::stories::STORY_LIST: Story = [
    Story::composer("Pickers/Model picker", KEYS).variants(VARIANTS),
]);

rune_register::register!(crate::scenes::SCENE_LIST: crate::scenes::Scene = [
    ("model-picker-free-group", |s| {
        seed_free_group_catalog(s);
        s.open_picker(Kind::Model);
    }),
    ("manage-models-free-group", |s| {
        seed_free_group_catalog(s);
        s.composer_ext.pickers.open_manage();
    }),
    ("settings-models-free-group", |s| {
        seed_free_group_catalog(s);
        s.open_settings_at(opencode_feature_settings::pages::Page::Models);
    }),
    ("model-picker-accounts", |s| {
        seed_accounts_catalog(s);
        s.open_picker(Kind::Model);
    }),
    ("model-picker-accounts-menu", |s| {
        seed_accounts_catalog(s);
        s.open_picker(Kind::Model);
        s.composer_ext.pickers.header_menu =
            crate::pickers::workspace::HeaderMenu::ProviderAccounts { integration: "claude-agent".into(), active: None };
    }),
    // A provider's own model list is the full dialog, whose section header switches the same way.
    ("model-dialog-accounts", |s| {
        seed_accounts_catalog(s);
        crate::pickers::PickerHost::open_model_picker_for_provider(s, "claude-agent", &mut rune::Tx::default());
    }),
    ("palette-accounts", |s| {
        seed_accounts_catalog(s);
        s.open_switcher();
        let sw = s.kernel.slots.get_mut(&crate::switcher::SWITCHER);
        sw.search = rune::TextEdit::new("account");
        sw.search.focused = true;
    }),
]);
