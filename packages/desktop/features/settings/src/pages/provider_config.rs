//! What the server's global config says about its providers, for Settings › Providers and Settings ›
//! Proxy: the custom providers that can be edited and each provider's own proxy. The changes both
//! pages make to a provider or an account go through here too.

use std::collections::BTreeMap;

use opencode_i18n::t;
use opencode_kit::client::Server;
use opencode_kit::integration::{AccountChange, CustomProvider};
use opencode_kit::servers::ServerKey;
use rune::Tx;

use super::{Page, account_edit};
use crate::host::SettingsHost;
use crate::jobs::{SettingsJob, SettingsRequest};

/// The config of the server the per-server pages show, as last read.
#[derive(Default)]
pub struct State {
    server: Option<ServerKey>,
    custom: Vec<CustomProvider>,
    proxies: BTreeMap<String, String>,
}

impl State {
    pub fn custom(&self, id: &str) -> Option<&CustomProvider> {
        self.custom.iter().find(|provider| provider.id == id)
    }

    /// The proxy of each provider that has its own, by provider ID.
    pub fn proxies(&self) -> &BTreeMap<String, String> {
        &self.proxies
    }
}

/// Whose proxy a field on the Proxy page sets.
#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub enum Owner {
    /// By provider ID.
    Provider(String),
    /// By credential ID.
    Account(String),
}

#[derive(Clone, Debug)]
pub enum Request {
    Load,
    /// An empty `proxy` removes it.
    SetProxy { owner: Owner, proxy: String },
    EditAccount { credential: String, change: AccountChange },
    RemoveCustom { id: String, name: String },
}

#[derive(Clone, Debug)]
pub enum Reply {
    /// What a server from before these routes fails to answer stays as it was.
    Loaded { custom: Option<Vec<CustomProvider>>, proxies: Option<BTreeMap<String, String>> },
    ProxySaved { owner: Owner, proxy: String, result: Result<(), String> },
    AccountEdited(Result<(), String>),
    CustomRemoved { name: String, result: Result<(), String> },
}

/// Reads the config of the server the per-server pages show.
pub fn load(s: &mut dyn SettingsHost) {
    let server = s.settings_pages().server.key.clone();
    if s.settings_pages().provider_config.server.as_ref() != Some(&server) {
        s.settings_pages_mut().provider_config = State { server: Some(server), ..State::default() };
    }
    run(s, Request::Load);
}

/// The config changed on the server, maybe by one of these pages.
pub fn on_config_updated(s: &mut dyn SettingsHost) {
    if s.settings_open() && matches!(s.settings_pages().page, Page::Providers | Page::Network) {
        load(s);
    }
}

pub fn run(s: &mut dyn SettingsHost, request: Request) {
    let server = s.settings_pages().server.key.clone();
    s.spawn_job(SettingsJob::ForServer { server: server.clone(), request: SettingsRequest::ProviderConfig { server, request } });
}

/// The typed address as the server takes it: one without a scheme is an HTTP proxy, as it is for
/// the main one.
pub fn address(typed: &str) -> String {
    let typed = typed.trim();
    if typed.is_empty() || typed.contains("://") { typed.to_owned() } else { format!("http://{typed}") }
}

/// Runs a [`Request`] off the UI thread.
pub async fn execute(srv: &Server, request: Request) -> Reply {
    match request {
        Request::Load => Reply::Loaded { custom: srv.custom_providers().await.ok(), proxies: srv.provider_proxies().await.ok() },
        Request::SetProxy { owner, proxy } => {
            let value = (!proxy.is_empty()).then(|| proxy.clone());
            let result = match &owner {
                Owner::Provider(id) => srv.set_provider_proxy(id, value.as_deref()).await,
                Owner::Account(id) => srv.credential_update(id, &AccountChange { proxy: Some(value), ..AccountChange::default() }).await,
            };
            Reply::ProxySaved { owner, proxy, result }
        }
        Request::EditAccount { credential, change } => Reply::AccountEdited(srv.credential_update(&credential, &change).await),
        Request::RemoveCustom { id, name } => Reply::CustomRemoved { name, result: srv.remove_custom_provider(&id).await },
    }
}

/// Applies a [`Reply`] on the UI thread.
pub fn apply(s: &mut dyn SettingsHost, server: ServerKey, reply: Reply, tx: &mut Tx) {
    tx.instant();
    match reply {
        Reply::Loaded { custom, proxies } => {
            let st = &mut s.settings_pages_mut().provider_config;
            if st.server.as_ref() != Some(&server) {
                return;
            }
            if let Some(custom) = custom {
                st.custom = custom;
            }
            if let Some(proxies) = proxies {
                st.proxies = proxies;
            }
        }
        Reply::ProxySaved { owner, proxy, result } => {
            if result.is_ok()
                && let Owner::Provider(id) = &owner
                && s.settings_pages().provider_config.server.as_ref() == Some(&server)
            {
                let proxies = &mut s.settings_pages_mut().provider_config.proxies;
                if proxy.is_empty() {
                    proxies.remove(id);
                } else {
                    proxies.insert(id.clone(), proxy.clone());
                }
            }
            let failure = result.as_ref().err().cloned();
            let shown = s.settings_pages_mut().network.own.settle(&owner, &proxy, result);
            match failure {
                None => s.sync_catalogs(None),
                // The page was left before the server refused.
                Some(error) if !shown => s.toast_fail(t!("common.requestFailed").into(), error),
                Some(_) => {}
            }
        }
        Reply::AccountEdited(result) => account_edit::dispatch(s, account_edit::Event::Finished { server, result }, tx),
        Reply::CustomRemoved { name, result } => {
            match result {
                Ok(()) => s.toast_succeed(
                    t!("rune.settings.providers.custom.removed.title", provider = name),
                    t!("rune.settings.providers.custom.removed.description").into(),
                ),
                Err(error) => s.toast_fail(t!("common.requestFailed").into(), error),
            }
            s.sync_catalogs(None);
            load(s);
        }
    }
}
