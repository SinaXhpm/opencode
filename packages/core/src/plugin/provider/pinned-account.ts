export * as PinnedAccount from "./pinned-account.js"

import { Effect, Struct } from "effect"
import { Credential } from "../../credential.js"
import type { RuntimeInfo } from "../../model.js"
import { Provider } from "../../provider.js"
import { SessionAccount } from "../../session/account.js"
import { copilotBaseURL } from "./github-copilot.js"

export const codexBaseURL = "https://chatgpt.com/backend-api/codex"
export const openaiBaseURL = "https://api.openai.com/v1"

/** Whether an OpenAI account is a Codex sign-in, whose requests go to the ChatGPT backend. */
export const isCodex = (value: Credential.Value | undefined): value is Credential.OAuth =>
  value?.type === "oauth" && (value.methodID === "chatgpt-browser" || value.methodID === "chatgpt-headless")

/** Whether an OpenAI account signs in with ChatGPT's token sharing, which the public API serves. */
export const isTokenSharing = (value: Credential.Value | undefined): value is Credential.OAuth =>
  value?.type === "oauth" && value.methodID === "chatgpt-token-sharing"

export const codexHeaders = (account: Credential.OAuth) => ({
  originator: "opencode",
  "x-codex-beta-features": "remote_compaction_v2",
  ...(typeof account.metadata?.accountID === "string" ? { "chatgpt-account-id": account.metadata.accountID } : {}),
})

/** The account a provider's session hook runs for: the session's own when it has one, else the plugin's active one. */
export const forHook = <A extends Credential.Value>(
  active: A | undefined,
  is: (value: Credential.Value | undefined) => value is A,
) =>
  Effect.map(SessionAccount.Current, (session) => {
    if (!session?.credential) return active
    return is(session.credential) ? session.credential : undefined
  })

/**
 * Points a model at the account a session pinned. The provider plugins write the active account's endpoint, headers
 * and price into the catalog, and those would otherwise go out with this account's token.
 */
export function adapt(model: RuntimeInfo, credential: Credential.Value | undefined): RuntimeInfo {
  if (model.providerID === Provider.ID.openai) return openai(model, credential)
  if (model.providerID === Provider.ID.githubCopilot) return copilot(model, credential)
  return model
}

/** Whether an account's requests can't use the WebSocket transport. */
export const httpOnly = (providerID: Provider.ID, credential: Credential.Value | undefined) =>
  providerID === Provider.ID.openai && isTokenSharing(credential)

function openai(model: RuntimeInfo, credential: Credential.Value | undefined): RuntimeInfo {
  const settings = model.settings ?? {}
  // A configured endpoint serves whichever account is used, and may not decode zstd.
  const custom =
    settings.baseURL !== undefined && settings.baseURL !== codexBaseURL && settings.baseURL !== openaiBaseURL
  const headers = Struct.omit(model.headers ?? {}, ["originator", "x-codex-beta-features", "chatgpt-account-id"])
  if (isCodex(credential))
    return {
      ...model,
      headers: Provider.mergeHeaders(headers, codexHeaders(credential)),
      settings: custom ? settings : { ...settings, baseURL: codexBaseURL, encoding: settings.encoding ?? "zstd" },
      cost: [],
    }
  if (isTokenSharing(credential))
    return {
      ...model,
      headers,
      // As the ChatGPT plugin sets them: token sharing has no native compaction and no effort updates.
      settings: {
        ...settings,
        compaction: { type: "summary" },
        ...(custom ? {} : { baseURL: openaiBaseURL, encoding: settings.encoding ?? "zstd" }),
      },
      compatibility: { ...model.compatibility, supportsEffortUpdates: false },
      cost: [],
    }
  if (custom || settings.baseURL === undefined) return { ...model, headers }
  return {
    ...model,
    headers,
    settings: {
      ...(settings.encoding === "zstd" ? Struct.omit(settings, ["encoding"]) : settings),
      baseURL: openaiBaseURL,
    },
  }
}

function copilot(model: RuntimeInfo, credential: Credential.Value | undefined): RuntimeInfo {
  const endpoint = model.settings?.baseURL
  if (credential?.type !== "oauth" || typeof endpoint !== "string" || !isCopilotEndpoint(endpoint)) return model
  const root = copilotBaseURL(credential.metadata)
  return {
    ...model,
    // Messages and Images are served under /v1, the other APIs at the root.
    settings: { ...model.settings, baseURL: endpoint.endsWith("/v1") ? `${root}/v1` : root },
  }
}

// GitHub's own hosts and an Enterprise deployment's; anything else was configured, and serves every account.
function isCopilotEndpoint(endpoint: string) {
  const host = URL.parse(endpoint)?.hostname
  return host !== undefined && (host.endsWith(".githubcopilot.com") || host.startsWith("copilot-api."))
}
