//! The custom provider form over a provider that already exists (Settings › Providers › Edit
//! provider): its ID stays, and an empty API key keeps the one in use.

use opencode_i18n::t;
use opencode_kit::integration::CustomProvider;
use opencode_kit::servers::ServerKey;
use rune::{TextEdit, Tx};

use super::{Discovery, DiscoveryFormat, Form, HeaderRow, IdMode, ModelRow, Package};
use crate::dialog::Event;
use crate::{ConnectHost, Open};

impl Form {
    /// The form filled with a saved provider.
    fn of(saved: &CustomProvider) -> Self {
        let mut form = Self::default();
        if saved.package == Package::AnthropicCompatible.as_str() {
            form.package = Package::AnthropicCompatible;
        }
        form.name = TextEdit::new(&saved.name);
        form.name.focused = true;
        form.id = TextEdit::new(&saved.id);
        form.id_mode = IdMode::Saved;
        form.base_url = TextEdit::new(&saved.base_url);
        for (name, value) in &saved.headers {
            let id = form.alloc_row();
            form.headers.push(HeaderRow { id, name: TextEdit::new(name), value: TextEdit::new(value) });
        }
        if let Some((format, path)) = &saved.discovery {
            let format = [DiscoveryFormat::OpenRouter, DiscoveryFormat::LiteLlm]
                .into_iter()
                .find(|f| f.as_str() == format)
                .unwrap_or_default();
            form.discovery = Discovery::On { format, path: Box::new(TextEdit::new(path.as_deref().unwrap_or_default())) };
        }
        for model in &saved.models {
            let id = form.alloc_row();
            let blank = ModelRow::blank(id, &model.id);
            let limit = |value: Option<u32>| TextEdit::new(value.map(|n| n.to_string()).unwrap_or_default());
            form.models.push(ModelRow {
                name: TextEdit::new(model.name.as_deref().unwrap_or_default()),
                context: limit(model.context),
                output: limit(model.output),
                tools: model.tools.unwrap_or(blank.tools),
                images: model.images.unwrap_or(blank.images),
                reasoning: model.reasoning.unwrap_or(blank.reasoning),
                custom_caps: model.tools.is_some() || model.images.is_some() || model.reasoning.is_some(),
                ..blank
            });
        }
        form
    }

    /// Whether the form changes a saved provider rather than adding one.
    pub fn is_saved(&self) -> bool {
        self.id_mode == IdMode::Saved
    }
}

/// The form's name in the dialog's title and breadcrumb.
pub(crate) fn title(open: &Open) -> &'static str {
    if open.custom.as_deref().is_some_and(Form::is_saved) { t!("rune.connect.custom.edit.title") } else { t!("rune.connect.custom.title") }
}

/// Opens the Connect dialog on `saved`'s form, with no way back to the provider list.
pub fn open(host: &mut dyn ConnectHost, saved: &CustomProvider, tx: &mut Tx) {
    crate::open(host, None, true, tx);
    if let Some(open) = host.connect_mut().dialog_mut() {
        open.dialog.standalone = true;
    }
    crate::connect_event(host, Event::CustomOpened, tx);
    if let Some(open) = host.connect_mut().dialog_mut() {
        open.custom = Some(Box::new(Form::of(saved)));
    }
}

/// Closes the dialog once the changes of `session`'s saved provider are written: it is connected
/// already, so there are no models to wait for or pick from. Returns `false` for a new provider.
pub(crate) fn finish(host: &mut dyn ConnectHost, server: &ServerKey, session: u32, tx: &mut Tx) -> bool {
    let Some(name) = host
        .connect()
        .dialog()
        .filter(|o| o.dialog.session == session)
        .and_then(|o| o.custom.as_deref())
        .filter(|form| form.is_saved())
        .map(|form| form.name.text.trim().to_owned())
    else {
        return false;
    };
    crate::steps::custom::run_sync(host, server, None);
    host.toast_succeed(t!("rune.connect.custom.edit.saved", provider = name), t!("rune.connect.custom.edit.saved.description").to_owned());
    crate::close(host, tx);
    true
}
