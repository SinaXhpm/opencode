import { describe, expect, test } from "bun:test"
import { Credential } from "@opencode/core/credential"
import { Integration } from "@opencode/core/integration"
import { IntegrationPin } from "@opencode/core/integration/pin"
import { Model } from "@opencode/core/model"
import { Plugin } from "@opencode/core/plugin"
import { PluginHooks } from "@opencode/core/plugin/hooks"
import { PluginHost } from "@opencode/core/plugin/host"
import { ChatGPTPlugin } from "@opencode/core/plugin/provider/chatgpt"
import { GithubCopilotPlugin } from "@opencode/core/plugin/provider/github-copilot"
import { OpenAIPlugin } from "@opencode/core/plugin/provider/openai"
import { PinnedAccount } from "@opencode/core/plugin/provider/pinned-account"
import { Provider } from "@opencode/core/provider"
import { SessionAccount } from "@opencode/core/session/account"
import { Agent } from "@opencode/schema/agent"
import { Session } from "@opencode/schema/session"
import { Cause, Effect, Exit } from "effect"
import { testEffect } from "../lib/effect"
import { PluginTestLayer } from "./fixture"

const it = testEffect(PluginTestLayer)

const oauth = (methodID: string, metadata: Record<string, string> = {}) =>
  Credential.OAuth.make({
    type: "oauth",
    methodID: Integration.MethodID.make(methodID),
    access: "access",
    refresh: "refresh",
    expires: Number.MAX_SAFE_INTEGER,
    metadata,
  })
const apiKey = Credential.Key.make({ type: "key", key: "sk-test" })
const codex = oauth("chatgpt-browser", { accountID: "acct_pinned" })
const sharing = oauth("chatgpt-token-sharing")
const codexURL = "https://chatgpt.com/backend-api/codex"
const publicURL = "https://api.openai.com/v1"

const model = (providerID: Provider.ID, settings: Model.Info["settings"], headers?: Record<string, string>) =>
  Model.Info.make({
    id: Model.ID.make("gpt-6-sol"),
    modelID: Model.ID.make("gpt-6-sol"),
    providerID,
    name: "Test model",
    settings,
    headers,
    capabilities: { tools: true, input: ["text"], output: ["text"] },
    variants: [],
    time: { released: 0 },
    cost: [],
    status: "active",
    enabled: true,
    limit: { context: 100, output: 20 },
  })

describe("PinnedAccount.adapt", () => {
  // The catalog as each kind of active OpenAI account leaves it.
  const catalogs = {
    key: model(Provider.ID.openai, {}, { "x-own": "kept" }),
    codex: model(
      Provider.ID.openai,
      { baseURL: codexURL, encoding: "zstd" },
      {
        "x-own": "kept",
        originator: "opencode",
        "x-codex-beta-features": "remote_compaction_v2",
        "chatgpt-account-id": "acct_active",
      },
    ),
    sharing: model(
      Provider.ID.openai,
      { baseURL: publicURL, encoding: "zstd", compaction: { type: "summary" } },
      { "x-own": "kept" },
    ),
  }

  test.each(Object.entries(catalogs))("sends a Codex sign-in to ChatGPT while a %s account is active", (_, catalog) => {
    const adapted = PinnedAccount.adapt(catalog, codex)
    expect(adapted.settings).toMatchObject({ baseURL: codexURL, encoding: "zstd" })
    expect(adapted.headers).toEqual({
      "x-own": "kept",
      originator: "opencode",
      "x-codex-beta-features": "remote_compaction_v2",
      "chatgpt-account-id": "acct_pinned",
    })
  })

  test.each(Object.entries(catalogs))(
    "sends an API key to the public API while a %s account is active",
    (_, catalog) => {
      const adapted = PinnedAccount.adapt(catalog, apiKey)
      expect(adapted.settings?.baseURL ?? publicURL).toBe(publicURL)
      expect(adapted.settings?.encoding).toBeUndefined()
      expect(adapted.headers).toEqual({ "x-own": "kept" })
    },
  )

  test.each(Object.entries(catalogs))("keeps token sharing's safeguards while a %s account is active", (_, catalog) => {
    const adapted = PinnedAccount.adapt(catalog, sharing)
    expect(adapted.settings).toMatchObject({ baseURL: publicURL, compaction: { type: "summary" } })
    expect(adapted.compatibility?.supportsEffortUpdates).toBe(false)
    expect(adapted.headers).toEqual({ "x-own": "kept" })
    expect(PinnedAccount.httpOnly(Provider.ID.openai, sharing)).toBe(true)
  })

  test("leaves a configured endpoint in place", () => {
    const configured = model(Provider.ID.openai, { baseURL: "https://gateway.example/v1" })
    for (const account of [apiKey, codex, sharing])
      expect(PinnedAccount.adapt(configured, account).settings?.baseURL).toBe("https://gateway.example/v1")
  })

  test("sends a Copilot sign-in to its own plan's endpoint", () => {
    const business = oauth("device", { apiEndpoint: "https://api.business.githubcopilot.com" })
    const at = (baseURL: string) =>
      PinnedAccount.adapt(model(Provider.ID.githubCopilot, { baseURL }), business).settings?.baseURL
    expect(at("https://api.individual.githubcopilot.com")).toBe("https://api.business.githubcopilot.com")
    expect(at("https://api.individual.githubcopilot.com/v1")).toBe("https://api.business.githubcopilot.com/v1")
    expect(at("https://copilot.example")).toBe("https://copilot.example")
  })

  test("leaves other providers alone", () => {
    const other = model(Provider.ID.anthropic, { baseURL: "https://api.anthropic.com/v1" })
    expect(PinnedAccount.adapt(other, apiKey)).toBe(other)
  })
})

describe("IntegrationPin.refusal", () => {
  const key = (metadata?: Record<string, string>) => Credential.Key.make({ type: "key", key: "sk", metadata })

  test("refuses what is set up from the active account", () => {
    expect(IntegrationPin.refusal("azure", key(), key())).toContain("set up from its active account")
    expect(IntegrationPin.refusal("claude-agent", key(), key())).toContain("set up from its active account")
    expect(IntegrationPin.refusal("anthropic", key(), key())).toBeUndefined()
  })

  test("refuses a key saved with other settings than the active account's", () => {
    expect(IntegrationPin.refusal("custom", key({ region: "eu" }), key({ region: "eu" }))).toBeUndefined()
    expect(IntegrationPin.refusal("custom", key({ region: "eu" }), key({ region: "us" }))).toContain("other settings")
    // A sign-in's metadata names the account.
    expect(IntegrationPin.refusal("openai", codex, oauth("chatgpt-browser", { accountID: "other" }))).toBeUndefined()
  })
})

describe("provider hooks for a session's own account", () => {
  const sessionID = Session.ID.make("ses_pinned")
  const agent = Agent.ID.make("build")
  const integration = { openai: Integration.ID.make("openai"), copilot: Integration.ID.make("github-copilot") }

  const start = Effect.fnUntraced(function* <R>(
    plugin: {
      readonly effect: (host: Effect.Success<ReturnType<typeof PluginHost.make>>) => Effect.Effect<void, never, R>
    },
    integrationID: Integration.ID,
    active: Credential.Value,
  ) {
    const credentials = yield* Credential.Service
    const plugins = yield* Plugin.Service
    const created = yield* credentials.create({ integrationID, value: active })
    yield* plugin.effect(yield* PluginHost.make(plugins, "test"))
    return created.id
  })
  const pinned = (integrationID: Integration.ID, credential: Credential.Value, id = "cred_pinned") =>
    Effect.provideService(SessionAccount.Current, {
      credentials: { [integrationID]: Credential.ID.make(id) },
      credential,
    })
  const request = Effect.fnUntraced(function* (providerID: Provider.ID, baseURL?: string) {
    const hooks = yield* PluginHooks.Service
    return yield* hooks.trigger("session", "model.request", {
      sessionID,
      agent,
      model: Model.Ref.make({ providerID, id: Model.ID.make("gpt-6-sol") }),
      kind: "primary",
      baseURL,
      headers: {},
    })
  })

  it.effect("sends an API key's requests as an API key's while a ChatGPT sign-in is active", () =>
    Effect.gen(function* () {
      yield* start(OpenAIPlugin, integration.openai, codex)
      expect((yield* request(Provider.ID.openai, publicURL)).baseURL).toBe(codexURL)
      const event = yield* request(Provider.ID.openai, publicURL).pipe(pinned(integration.openai, apiKey))
      expect(event.baseURL).toBe(publicURL)
      expect(event.headers).toEqual({})
    }),
  )

  it.effect("sends a ChatGPT sign-in's requests to ChatGPT while an API key is active", () =>
    Effect.gen(function* () {
      yield* start(OpenAIPlugin, integration.openai, apiKey)
      expect((yield* request(Provider.ID.openai, publicURL)).headers).toEqual({})
      const event = yield* request(Provider.ID.openai, publicURL).pipe(pinned(integration.openai, codex))
      expect(event.baseURL).toBe(codexURL)
      expect(Object.keys(event.headers)).not.toEqual([])
    }),
  )

  it.effect("stops retrying token sharing's final failures for the session on it", () =>
    Effect.gen(function* () {
      yield* start(ChatGPTPlugin, integration.openai, apiKey)
      const hooks = yield* PluginHooks.Service
      const retry = hooks
        .trigger("session", "retry", {
          sessionID,
          agent,
          model: Model.Ref.make({ providerID: Provider.ID.openai, id: Model.ID.make("gpt-6-sol") }),
          error: {
            type: "provider.rate-limit",
            message: "Rate limit exceeded",
            status: 429,
            response: { body: '{"error":{"code":"subscription_sharing_usage_limit_exceeded"}}' },
          },
          attempt: 2,
          decision: { retry: true, delay: 1000 },
        })
        .pipe(Effect.map((event) => event.decision.retry))
      expect(yield* retry).toBe(true)
      expect(yield* retry.pipe(pinned(integration.openai, sharing))).toBe(false)
    }),
  )

  it.effect("refuses Copilot Auto for an account other than the active one", () =>
    Effect.gen(function* () {
      const active = yield* start(GithubCopilotPlugin, integration.copilot, oauth("device"))
      const hooks = yield* PluginHooks.Service
      const resolve = hooks
        .trigger("session", "experimental.model.resolve", {
          sessionID,
          agent,
          kind: "primary",
          model: Model.Ref.make({ providerID: Provider.ID.githubCopilot, id: Model.ID.make("auto") }),
        })
        .pipe(
          Effect.exit,
          Effect.map((exit) => (Exit.isFailure(exit) ? String(Cause.squash(exit.cause)) : "")),
        )
      const refusal = "Copilot Auto only works with the active account"
      expect(yield* resolve.pipe(pinned(integration.copilot, oauth("device")))).toContain(refusal)
      expect(yield* resolve.pipe(pinned(integration.copilot, oauth("device"), active))).not.toContain(refusal)
    }),
  )
})
