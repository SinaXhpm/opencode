//! What one session runs on besides its model: its own account of an integration, where it isn't
//! the active one, and its own proxy (`experimental.session_credential`). A prompt that starts a
//! session carries them ([`crate::prompt::Prompt::setup`]), so they're set before anything it
//! sends goes out.

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use crate::client::{Server, encode_component};
use crate::model::SessionInfo;
use crate::prompt::Prompt;
use crate::wire_error::{WireError, WireKind};

#[derive(Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
pub struct SessionSetup {
    /// The account of each integration that has its own here, by integration ID.
    pub accounts: BTreeMap<String, String>,
    pub proxy: Option<String>,
}

impl SessionSetup {
    pub fn is_empty(&self) -> bool {
        *self == Self::default()
    }
}

/// Leaves out the proxy's address, which may hold a password.
impl std::fmt::Debug for SessionSetup {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("SessionSetup").field("accounts", &self.accounts).field("proxy", &self.proxy.is_some()).finish()
    }
}

/// Whether a session can use another account of `integration` than its active one: the server
/// sets these up from the active one and refuses (`integration/pin.ts` `activeOnly`).
pub fn takes_session_account(integration: &str) -> bool {
    !matches!(
        integration,
        "amazon-bedrock"
            | "azure"
            | "bifrost"
            | "claude-agent"
            | "cloudflare-ai-gateway"
            | "cloudflare-workers-ai"
            | "gitlab"
            | "google-ai-plan"
            | "google-vertex"
            | "kong"
            | "litellm"
            | "opencode"
            | "portkey"
            | "snowflake-cortex"
    )
}

fn accounts(session: &Value) -> BTreeMap<String, String> {
    let session = session.get("data").unwrap_or(session);
    let pinned = session["experimental"]["credentials"].as_object();
    pinned.into_iter().flatten().filter_map(|(id, account)| Some((id.clone(), account.as_str()?.to_owned()))).collect()
}

impl Server {
    /// What `session` itself is set to; what it only has from its parent isn't here. A proxy the
    /// server can no longer decrypt reads as an empty address, so any change replaces it, and
    /// comes with the server's words.
    pub async fn session_setup(&self, session: &str) -> Result<(SessionSetup, Option<WireError>), WireError> {
        let id = encode_component(session);
        let info = self.write("GET", &format!("/api/session/{id}"), None).await?;
        let accounts = accounts(&info);
        match self.write("GET", &format!("/api/experimental/session/{id}/proxy"), None).await {
            Ok(read) => Ok((SessionSetup { accounts, proxy: read["data"]["proxy"].as_str().map(str::to_owned) }, None)),
            Err(e) if matches!(e.kind, WireKind::Status { status: 409, .. }) => {
                Ok((SessionSetup { accounts, proxy: Some(String::new()) }, Some(e)))
            }
            Err(e) => Err(e),
        }
    }

    /// Changes `session` from `from` to `to`, sending only what differs.
    pub async fn change_session_setup(&self, session: &str, from: &SessionSetup, to: &SessionSetup) -> Result<(), WireError> {
        let base = format!("/api/experimental/session/{}", encode_component(session));
        if from.proxy != to.proxy {
            self.write("POST", &format!("{base}/proxy"), Some(json!({ "proxy": to.proxy }))).await?;
        }
        let cleared = from.accounts.keys().filter(|id| !to.accounts.contains_key(*id)).map(|id| (id, None));
        let picked = to.accounts.iter().filter(|(id, account)| from.accounts.get(*id) != Some(account)).map(|(id, account)| (id, Some(account)));
        for (integration, account) in cleared.chain(picked) {
            let body = json!({ "integrationID": integration, "credentialID": account });
            self.write("POST", &format!("{base}/credential"), Some(body)).await?;
        }
        Ok(())
    }

    /// [`Self::create_session`] for `prompt`, set to what it carries.
    pub(crate) async fn create_session_for(&self, directory: &str, prompt: &Prompt) -> Result<SessionInfo, WireError> {
        let info = self.create_session(directory).await?;
        self.set_up_session(&info.id, prompt.setup.as_ref()).await?;
        Ok(info)
    }

    /// Sets the session just made for a prompt to what the prompt carries, or fails its start: the
    /// prompt mustn't leave by another account or proxy. A session the server refuses to set goes
    /// again. After any other failure it stays, as a retry may find its prompt already there.
    pub(crate) async fn set_up_session(&self, session: &str, setup: Option<&SessionSetup>) -> Result<(), WireError> {
        let Some(setup) = setup else { return Ok(()) };
        let done = self.change_session_setup(session, &SessionSetup::default(), setup).await;
        if done.as_ref().is_err_and(|e| matches!(e.kind, WireKind::Status { status, .. } if (400..500).contains(&status) && ![408, 409, 425, 429].contains(&status))) {
            self.delete_session(session).await.ok();
        }
        done
    }
}
