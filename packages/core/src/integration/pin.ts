export * as IntegrationPin from "./pin.js"

import type { Credential } from "@opencode/schema/credential"
import { Equal } from "effect"

/** A refusal that tells the user what to change, so it's shown where other authorization failures read generic. */
export class Refused extends Error {}

/**
 * Integrations whose plugin sets the whole provider up from the active account (its endpoint, project, profile or
 * model gateway) or sends requests with that account's token itself. A session's other account would be mixed with it,
 * so it's refused. `claude-agent` runs on the `claude` login of its configured folders, whichever account is saved.
 */
const activeOnly: ReadonlySet<string> = new Set([
  "amazon-bedrock",
  "azure",
  "bifrost",
  "claude-agent",
  "cloudflare-ai-gateway",
  "cloudflare-workers-ai",
  "gitlab",
  "google-ai-plan",
  "google-vertex",
  "kong",
  "litellm",
  "opencode",
  "portkey",
  "snowflake-cortex",
])

/** Why a session can't use `pinned` while `active` is the integration's selected account, if it can't. */
export function refusal(integrationID: string, pinned: Credential.Value, active: Credential.Value | undefined) {
  if (activeOnly.has(integrationID))
    return `${integrationID} is set up from its active account, so a session can't use another one`
  // A plugin may turn the answers of the active account's form into provider settings, which would then go with this
  // account's key.
  if (!Equal.equals(answers(pinned), answers(active)))
    return `This ${integrationID} account was connected with other settings than the active one, so a session can't use it`
  return undefined
}

// An OAuth credential's metadata names the account, not how the provider is set up.
const answers = (value: Credential.Value | undefined) =>
  value === undefined || value.type === "oauth" ? {} : (value.metadata ?? {})
