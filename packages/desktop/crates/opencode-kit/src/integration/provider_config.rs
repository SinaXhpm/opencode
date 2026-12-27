//! What the server's global config says about its providers beyond the catalog: the custom ones
//! that can be edited (`/api/experimental/provider/custom`) and each provider's own proxy
//! (`/api/experimental/provider/proxy`), with the account changes `PATCH /api/credential/:id` takes.

use std::collections::BTreeMap;

use serde_json::{Map, Value, json};

use super::{CustomProviderModel, list, s};
use crate::client::{Server, encode_component};

/// A custom provider as the config has it. Its API key is a stored credential, so it isn't here.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CustomProvider {
    pub id: String,
    pub name: String,
    pub package: String,
    pub base_url: String,
    pub headers: Vec<(String, String)>,
    /// The gateway's model list format and its path, when the server discovers the models.
    pub discovery: Option<(String, Option<String>)>,
    pub models: Vec<CustomProviderModel>,
}

/// Changes to a stored account; what is `None` stays as it is.
#[derive(Clone, Default, PartialEq, Eq)]
pub struct AccountChange {
    pub label: Option<String>,
    /// Replaces the API key of an account that has one.
    pub key: Option<String>,
    /// The account's own proxy, or `Some(None)` to remove it.
    pub proxy: Option<Option<String>>,
}

impl AccountChange {
    pub fn is_empty(&self) -> bool {
        *self == Self::default()
    }
}

/// Leaves out what may hold a secret: the key, and a proxy address with its password.
impl std::fmt::Debug for AccountChange {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("AccountChange")
            .field("label", &self.label)
            .field("key", &self.key.is_some())
            .field("proxy", &self.proxy.is_some())
            .finish()
    }
}

/// Whether the server sends everything an account of `integration` does through the account's own
/// proxy, so it accepts one (`Credential.proxyIntegrations`).
pub fn takes_account_proxy(integration: &str) -> bool {
    matches!(integration, "openai" | "anthropic" | "claude-agent" | "github-copilot")
}

fn parse_custom_provider(v: &Value) -> Option<CustomProvider> {
    let limit = |m: &Value, key: &str| m[key].as_u64().and_then(|n| u32::try_from(n).ok());
    Some(CustomProvider {
        id: s(v, "id")?,
        name: s(v, "name")?,
        package: s(v, "package")?,
        base_url: s(v, "baseURL")?,
        headers: v["headers"]
            .as_object()
            .into_iter()
            .flatten()
            .filter_map(|(name, value)| Some((name.clone(), value.as_str()?.to_owned())))
            .collect(),
        discovery: s(&v["discovery"], "format").map(|format| (format, s(&v["discovery"], "path"))),
        models: v["models"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|m| {
                Some(CustomProviderModel {
                    id: s(m, "id")?,
                    name: s(m, "name"),
                    context: limit(m, "context"),
                    output: limit(m, "output"),
                    tools: m["tools"].as_bool(),
                    images: m["images"].as_bool(),
                    reasoning: m["reasoning"].as_bool(),
                })
            })
            .collect(),
    })
}

impl Server {
    pub async fn custom_providers(&self) -> Result<Vec<CustomProvider>, String> {
        self.call("GET", "/api/experimental/provider/custom", None).await.map(|v| list(&v).iter().filter_map(parse_custom_provider).collect())
    }

    /// Removes a custom provider from the config, with its proxy and its accounts.
    pub async fn remove_custom_provider(&self, id: &str) -> Result<(), String> {
        self.call("DELETE", &format!("/api/experimental/provider/custom/{}", encode_component(id)), None).await.map(|_| ())
    }

    /// The proxy of each provider that has its own, by provider ID.
    pub async fn provider_proxies(&self) -> Result<BTreeMap<String, String>, String> {
        self.call("GET", "/api/experimental/provider/proxy", None).await.map(|v| {
            v["data"].as_object().into_iter().flatten().filter_map(|(id, proxy)| Some((id.clone(), proxy.as_str()?.to_owned()))).collect()
        })
    }

    /// Sets the proxy of one provider's requests, or removes it.
    pub async fn set_provider_proxy(&self, id: &str, proxy: Option<&str>) -> Result<(), String> {
        let path = format!("/api/experimental/provider/proxy/{}", encode_component(id));
        self.call("PUT", &path, Some(json!({ "proxy": proxy }))).await.map(|_| ())
    }

    pub async fn credential_update(&self, credential: &str, change: &AccountChange) -> Result<(), String> {
        let mut body = Map::new();
        if let Some(label) = &change.label {
            body.insert("label".into(), json!(label));
        }
        let mut experimental = Map::new();
        if let Some(key) = &change.key {
            experimental.insert("key".into(), json!(key));
        }
        if let Some(proxy) = &change.proxy {
            experimental.insert("proxy".into(), json!(proxy));
        }
        if !experimental.is_empty() {
            body.insert("experimental".into(), Value::Object(experimental));
        }
        self.call("PATCH", &format!("/api/credential/{}", encode_component(credential)), Some(Value::Object(body))).await.map(|_| ())
    }
}
