import { describe, expect } from "bun:test"
import path from "path"
import { ToolDefinition } from "@opencode/ai/effect"
import { ChatCompletions } from "@opencode/ai/apis"
import { AISDK } from "@opencode/core/aisdk"
import { Credential } from "@opencode/core/credential"
import { CredentialKey } from "@opencode/core/credential/key"
import { Database } from "@opencode/core/database/database"
import { Identity } from "@opencode/core/identity"
import { Integration } from "@opencode/core/integration"
import { Location } from "@opencode/core/location"
import { Model } from "@opencode/core/model"
import { ModelResolver } from "@opencode/core/model-resolver"
import { PluginHooks } from "@opencode/core/plugin/hooks"
import { Project } from "@opencode/core/project"
import { ProjectTable } from "@opencode/core/project/sql"
import { Provider } from "@opencode/core/provider"
import { AbsolutePath } from "@opencode/core/schema"
import { SessionAccount } from "@opencode/core/session/account"
import { SessionModelRequest } from "@opencode/core/session/model-request"
import { SessionModelTransport } from "@opencode/core/session/model-transport"
import { SessionRunnerModel } from "@opencode/core/session/runner/model"
import { SessionProxyTable, SessionTable } from "@opencode/core/session/sql"
import { Agent } from "@opencode/schema/agent"
import { Money } from "@opencode/schema/money"
import { Session } from "@opencode/schema/session"
import { SessionMessage } from "@opencode/schema/session-message"
import { CallID } from "@opencode/schema/tool"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Npm } from "@opencode/util/npm"
import { eq } from "drizzle-orm"
import { Context, DateTime, Effect, Layer } from "effect"
import { noIdentities } from "./fixture/identity"
import { tmpdirScoped } from "./fixture/tmpdir"
import { it, testEffect } from "./lib/effect"
import { PluginTestLayer } from "./plugin/fixture"
import { languageModel } from "../../ai/test/lib/model"

const key = new Uint8Array(32).fill(7)
const openai = Integration.ID.make("openai")
const anthropic = Integration.ID.make("anthropic")
const proxy = "http://zoe:hunter2@127.0.0.1:8080"
const root = Session.ID.make("ses_root")
const child = Session.ID.make("ses_child")
const grandchild = Session.ID.make("ses_grandchild")

/** Runs `body` against the database file, encrypting with `secret`, or without a key at all. */
const open = <A, E>(
  file: string,
  secret: Uint8Array | undefined,
  body: Effect.Effect<A, E, SessionAccount.Service | Database.Service>,
) =>
  body.pipe(
    Effect.provide(
      LayerNode.compile(LayerNode.group([SessionAccount.node, Database.node]), {
        replacements: [
          Database.node.replace(Database.configured({ path: file })),
          ...(secret ? [CredentialKey.node.replace(CredentialKey.fixed(secret))] : []),
        ],
      }),
    ),
    Effect.scoped,
  )

const seed = Effect.fnUntraced(function* (
  id: Session.ID,
  parentID?: Session.ID,
  credentials?: Record<Integration.ID, Credential.ID>,
) {
  const db = (yield* Database.Service).db
  yield* db
    .insert(ProjectTable)
    .values({ id: Project.ID.global, worktree: AbsolutePath.make("/project"), sandboxes: [] })
    .onConflictDoNothing()
    .run()
  yield* db
    .insert(SessionTable)
    .values({
      id,
      parent_id: parentID,
      project_id: Project.ID.global,
      directory: "/project",
      slug: id,
      version: "test",
      credentials,
    })
    .run()
})

const raw = (id: Session.ID) =>
  Effect.gen(function* () {
    const db = (yield* Database.Service).db
    return (yield* db.select().from(SessionProxyTable).where(eq(SessionProxyTable.session_id, id)).get())?.proxy
  })

describe("SessionAccount", () => {
  it.live("takes each setting a session doesn't have from its nearest ancestor that does", () =>
    Effect.gen(function* () {
      const file = path.join((yield* tmpdirScoped()).path, "opencode.db")
      yield* open(
        file,
        undefined,
        Effect.gen(function* () {
          const accounts = yield* SessionAccount.Service
          const [a, b, c] = [Credential.ID.make("cred_a"), Credential.ID.make("cred_b"), Credential.ID.make("cred_c")]
          yield* seed(root, undefined, { [openai]: a, [anthropic]: b })
          yield* seed(child, root, { [openai]: c })
          yield* seed(grandchild, child)
          yield* accounts.setProxy(root, proxy)

          expect(yield* accounts.get(root)).toEqual({ credentials: { [openai]: a, [anthropic]: b }, proxy })
          expect(yield* accounts.get(grandchild)).toEqual({ credentials: { [openai]: c, [anthropic]: b }, proxy })
          expect(yield* accounts.proxy(grandchild)).toBeUndefined()

          yield* accounts.setProxy(child, "http://127.0.0.1:9090")
          expect((yield* accounts.get(grandchild)).proxy).toBe("http://127.0.0.1:9090")
          expect((yield* accounts.get(root)).proxy).toBe(proxy)
          yield* accounts.setProxy(child, null)
          expect((yield* accounts.get(grandchild)).proxy).toBe(proxy)
          yield* accounts.setProxy(root, null)
          expect((yield* accounts.get(grandchild)).proxy).toBeUndefined()
        }),
      )
    }),
  )

  it.live("seals the proxy while credentials are encrypted, and never sends around one it can't open", () =>
    Effect.gen(function* () {
      const file = path.join((yield* tmpdirScoped()).path, "opencode.db")
      yield* open(
        file,
        undefined,
        Effect.gen(function* () {
          const accounts = yield* SessionAccount.Service
          yield* seed(root)
          yield* seed(child)
          yield* accounts.setProxy(root, proxy)
          expect(yield* raw(root)).toBe(proxy)
        }),
      )
      yield* open(
        file,
        key,
        Effect.gen(function* () {
          const accounts = yield* SessionAccount.Service
          // Saved before encryption was turned on.
          const sealed = yield* raw(root)
          expect(sealed).toStartWith("ocenc1:")
          expect(yield* accounts.get(root)).toEqual({ credentials: {}, proxy })
          // A fork copies the sealed text.
          const db = (yield* Database.Service).db
          yield* db.insert(SessionProxyTable).values({ session_id: child, proxy: sealed! }).run()
          expect(yield* accounts.proxy(child)).toBe(proxy)
          yield* accounts.setProxy(root, "http://127.0.0.1:9090")
          expect(yield* raw(root)).toStartWith("ocenc1:")
        }),
      )
      yield* open(
        file,
        new Uint8Array(32).fill(9),
        Effect.gen(function* () {
          const accounts = yield* SessionAccount.Service
          expect(yield* accounts.get(root).pipe(Effect.flip)).toBeInstanceOf(SessionAccount.ProxyUnreadableError)
          expect(yield* accounts.proxy(root).pipe(Effect.flip)).toBeInstanceOf(SessionAccount.ProxyUnreadableError)
          yield* accounts.setProxy(root, null)
          expect(yield* accounts.get(root)).toEqual({ credentials: {} })
        }),
      )
    }),
  )

  it.live("forgets a session's proxy with the session", () =>
    Effect.gen(function* () {
      const file = path.join((yield* tmpdirScoped()).path, "opencode.db")
      yield* open(
        file,
        undefined,
        Effect.gen(function* () {
          const accounts = yield* SessionAccount.Service
          yield* seed(root)
          yield* accounts.setProxy(root, proxy)
          const db = (yield* Database.Service).db
          yield* db.delete(SessionTable).where(eq(SessionTable.id, root)).run()
          expect(yield* raw(root)).toBeUndefined()
        }),
      )
    }),
  )
})

describe("model resolution for a session", () => {
  const saved: Record<string, Credential.Value> = {
    cred_active: Credential.OAuth.make({
      type: "oauth",
      methodID: Integration.MethodID.make("chatgpt-browser"),
      access: "codex-token",
      refresh: "refresh",
      expires: 1,
      metadata: { accountID: "acct_active" },
    }),
    cred_key: Credential.Key.make({ type: "key", key: "sk-pinned" }),
  }
  const connection = (id: string) => ({
    type: "credential" as const,
    id: Credential.ID.make(id),
    label: id,
    method: "oauth" as const,
    experimental: { proxy: "http://127.0.0.1:9999" },
  })
  const unused = () => Effect.die("unused")

  /** OpenAI as its plugin leaves it while a ChatGPT sign-in is active, plus an image model. */
  const resolver = (routes: Array<string | undefined>, identity?: string) => {
    const model = Model.Info.make({
      id: Model.ID.make("gpt-6-sol"),
      modelID: Model.ID.make("gpt-6-sol"),
      providerID: Provider.ID.openai,
      name: "GPT",
      capabilities: { tools: true, input: ["text"], output: ["text"] },
      variants: [],
      time: { released: 0 },
      cost: [],
      status: "active",
      limit: { context: 100, output: 20 },
      package: "@opencode/ai/providers/openai",
      settings: { baseURL: "https://chatgpt.com/backend-api/codex", encoding: "zstd" },
      headers: { originator: "opencode", "chatgpt-account-id": "acct_active" },
      enabled: true,
    })
    const image = Model.Info.make({ ...model, id: Model.ID.make("gpt-image-2"), type: "image" })
    const provider = Provider.Info.make({
      ...Provider.Info.empty(Provider.ID.openai),
      activation: "enabled",
      package: "@opencode/ai/providers/openai",
      settings: { transport: "websocket" },
      ...(identity === undefined ? {} : { experimental: { identity } }),
    })
    return ModelResolver.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          Layer.mock(Provider.Service, { get: () => Effect.succeed(provider) }),
          Layer.mock(Model.Service, {
            get: (_, id) => Effect.succeed(id === image.id ? image : model),
            available: () => Effect.succeed([model, image]),
          }),
          Layer.mock(Integration.Service, {
            revision: () => 0,
            connection: {
              active: () => Effect.succeed(connection("cred_active")),
              pinned: (_, id) => Effect.succeed(saved[id] ? connection(id) : undefined),
              resolve: (info) =>
                Effect.gen(function* () {
                  routes.push(yield* Credential.CurrentProxy)
                  return info.type === "credential" ? saved[info.id] : undefined
                }),
              key: unused,
              external: unused,
              activate: unused,
              remove: unused,
              status: unused,
            },
            oauth: { connect: unused, status: unused, complete: unused, cancel: unused },
            command: { connect: unused, status: unused, cancel: unused },
          }),
          identity === undefined ? noIdentities : Layer.mock(Identity.Service, { token: () => Effect.succeed("jwt") }),
          Layer.mock(Npm.Service, { add: unused, which: unused }),
          Layer.mock(AISDK.Service, { hook: { sdk: unused, language: unused }, model: unused }),
        ),
      ),
    )
  }
  const ref = Model.Ref.make({ providerID: Provider.ID.openai, id: Model.ID.make("gpt-6-sol") })
  const pin = (id: string) => ({ credentials: { [openai]: Credential.ID.make(id) } })

  it.effect("points the model at the pinned account instead of the one its plugin set the catalog up for", () =>
    Effect.gen(function* () {
      const models = yield* ModelResolver.Service
      const active = yield* models.resolve(ref)
      expect(active?.credentialID).toBe(Credential.ID.make("cred_active"))
      expect(active?.model.api.baseURL).toBe("https://chatgpt.com/backend-api/codex")
      expect(active?.account).toBeUndefined()

      const pinned = yield* models.resolve(ref).pipe(Effect.provideService(SessionAccount.Current, pin("cred_key")))
      expect(pinned?.credentialID).toBe(Credential.ID.make("cred_key"))
      expect(pinned?.model.api.baseURL).toBe("https://api.openai.com/v1")
      expect(pinned?.model.options?.http?.headers).not.toHaveProperty("chatgpt-account-id")
      expect(pinned?.account?.credential).toEqual(saved.cred_key)

      expect((yield* models.resolve(ref, Credential.ID.make("cred_key")))?.credentialID).toBe(
        Credential.ID.make("cred_key"),
      )
      const gone = yield* models
        .resolve(ref)
        .pipe(Effect.provideService(SessionAccount.Current, pin("cred_gone")), Effect.flip)
      expect(gone.message).toBe("The account this session uses for openai is no longer available")
    }).pipe(Effect.provide(resolver([]))),
  )

  it.effect("renews a token through the session's proxy and keeps the model on HTTP", () => {
    const routes: Array<string | undefined> = []
    return Effect.gen(function* () {
      const models = yield* ModelResolver.Service
      const resolved = yield* models
        .resolve(ref)
        .pipe(Effect.provideService(SessionAccount.Current, { credentials: {}, proxy }))
      expect(resolved?.transport).toBe("http")
      expect(resolved?.fetch).toBeDefined()
      expect(resolved?.account).toEqual({ credentials: {}, proxy })
      expect(routes).toEqual([proxy])
    }).pipe(Effect.provide(resolver(routes)))
  })

  it.effect("says a media model can't use the session's proxy instead of sending around it", () =>
    Effect.gen(function* () {
      const models = yield* ModelResolver.Service
      const error = yield* models
        .resolveImage(Model.Ref.make({ ...ref, id: Model.ID.make("gpt-image-2") }))
        .pipe(Effect.provideService(SessionAccount.Current, { credentials: {}, proxy }), Effect.flip)
      expect(error.message).toBe("image models only send through the main proxy; remove the one set for this session")
    }).pipe(Effect.provide(resolver([]))),
  )

  it.effect("refuses an account for a provider that signs in with an identity", () =>
    Effect.gen(function* () {
      const models = yield* ModelResolver.Service
      const error = yield* models
        .resolve(ref)
        .pipe(Effect.provideService(SessionAccount.Current, pin("cred_key")), Effect.flip)
      expect(error.message).toBe("openai signs in with an identity, so a session can't use its own account")
    }).pipe(Effect.provide(resolver([], "work"))),
  )
})

describe("a session's requests", () => {
  testEffect(PluginTestLayer).effect("run their hooks, retries and tools as the session's account", () =>
    Effect.gen(function* () {
      const account = { credentials: { [openai]: Credential.ID.make("cred_key") }, proxy }
      const seen: Array<readonly [string, unknown]> = []
      const record = (step: string) => Effect.map(SessionAccount.Current, (current) => void seen.push([step, current]))
      const hooks = yield* PluginHooks.Service
      yield* hooks.register("session", "context", () => record("context"))
      yield* hooks.register("session", "model.request", () => record("model.request"))
      yield* hooks.register("session", "retry", () =>
        record("retry").pipe(
          Effect.andThen(Effect.map(Credential.CurrentProxy, (current) => void seen.push(["renewal", current]))),
        ),
      )
      const agent = Agent.ID.make("build")
      const requests = yield* SessionModelRequest.Service.pipe(Effect.provide(SessionModelRequest.layer))
      const prepared = yield* requests.primary({
        session: Session.Info.make({
          id: root,
          projectID: Project.ID.global,
          cost: Money.USD.zero,
          tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
          time: { created: DateTime.makeUnsafe(0), updated: DateTime.makeUnsafe(0) },
          location: Location.Ref.make({ directory: AbsolutePath.make("/project") }),
        }),
        agent,
        model: {
          ...SessionRunnerModel.resolved(
            languageModel({
              id: "gpt-6-sol",
              provider: "openai",
              api: ChatCompletions.with({ baseURL: "https://api.openai.com/v1" }),
            }),
            {
              capabilities: { tools: true, input: ["text"], output: ["text"] },
              cost: [],
              limit: { context: 200_000, output: 32_000 },
            },
          ),
          account,
        },
        system: [],
        messages: [],
        tools: {
          definitions: [new ToolDefinition({ name: "draw", description: "", inputSchema: { type: "object" } })],
          execute: () => record("tool").pipe(Effect.as({ content: [] })),
        },
      })
      yield* prepared.retry({
        sessionID: root,
        agent,
        model: Model.Ref.make({ providerID: Provider.ID.openai, id: Model.ID.make("gpt-6-sol") }),
        error: { type: "provider.auth", message: "Unauthorized", status: 401 },
        attempt: 1,
        decision: { retry: false },
      })
      yield* prepared.executeTool({
        sessionID: root,
        agent,
        messageID: SessionMessage.ID.make("msg_draw"),
        call: { type: "tool-call", id: CallID.make("call_draw"), name: "draw", input: {} },
      })
      expect(seen).toEqual([
        ["context", account],
        ["model.request", account],
        ["retry", account],
        ["renewal", proxy],
        ["tool", account],
      ])
    }).pipe(
      Effect.provideService(
        SessionModelTransport.Service,
        SessionModelTransport.Service.of({
          context: () => Context.empty(),
          close: () => Effect.void,
          closeAll: Effect.void,
        }),
      ),
    ),
  )
})
