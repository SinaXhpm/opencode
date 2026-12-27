//! `--scene tab-settings`: the open session's settings, its provider signed in with two accounts.

use opencode_kit::integration::{Connection, Integration};
use rune::Tx;

use crate::App;
use crate::pickers::PickerHost as _;

fn scene(s: &mut App) {
    crate::open_scene(s);
    s.finish_stream();
    let directory = Some(s.composer_directory()).filter(|dir| !dir.is_empty());
    crate::session::meta::flags::set_fixture(s, directory, "session_credential", true);
    let provider = s.selection().model.provider;
    let account = |id: &str, label: &str| Connection {
        credential: true,
        id: id.into(),
        label: label.into(),
        method: "oauth".into(),
        status: None,
        identity: None,
        proxy: None,
    };
    let connections = vec![account("cred-work", "Work"), account("cred-home", "Personal")];
    s.seed_catalogs(vec![Integration { id: provider.clone(), name: provider, connections, ..Default::default() }], vec![]);
    if let Some(uid) = s.current_tab() {
        super::open(s, &uid, &mut Tx::default());
    }
}

rune_register::register!(crate::scenes::SCENE_LIST: crate::scenes::Scene = [
    ("tab-settings", scene),
]);
