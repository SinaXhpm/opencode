import { expect, setDefaultTimeout } from "bun:test"
import { Flag } from "@opencode/core/flag"
import { Effect } from "effect"
import { tmpdirScoped } from "../../core/test/fixture/tmpdir"
import { it } from "../../core/test/lib/effect"
import { serveRoutes } from "./fixture/routes"

// Every test boots a server and a Location with its plugins.
setDefaultTimeout(30_000)

interface Hit {
  readonly via: string
  readonly key: string | null
}

const answer = () =>
  new Response(
    `data: ${JSON.stringify({
      id: "completion",
      object: "chat.completion.chunk",
      created: 1,
      model: "chat",
      choices: [{ index: 0, delta: { content: "OK" }, finish_reason: "stop" }],
    })}\n\ndata: [DONE]\n\n`,
    { headers: { "content-type": "text/event-stream" } },
  )

/** An address that answers model requests itself, as the provider or as a proxy in front of it, and records them. */
const listen = (via: string, hits: Hit[]) =>
  Effect.acquireRelease(
    Effect.sync(() =>
      Bun.serve({
        port: 0,
        hostname: "127.0.0.1",
        fetch: (request) => {
          hits.push({ via, key: request.headers.get("authorization") })
          return answer()
        },
      }),
    ),
    (server) => Effect.promise(() => server.stop(true)),
  ).pipe(Effect.map((server) => `http://127.0.0.1:${server.port}`))

/** A server whose `anthropic` provider answers on this machine, with two saved accounts of which "one" is active. */
const setup = Effect.fnUntraced(function* (input: { providerProxy?: boolean; flags?: string } = {}) {
  const tmp = yield* tmpdirScoped("opencode-session-account-")
  const hits: Hit[] = []
  const proxies = {
    session: yield* listen("session", hits),
    account: yield* listen("account", hits),
    provider: yield* listen("provider", hits),
  }
  const upstream = yield* listen("direct", hits)
  const routes = yield* serveRoutes({
    database: { path: ":memory:" },
    models: { fetch: false },
    fs: { filewatcher: false },
    config: {
      directory: tmp.path,
      project: false,
      content: JSON.stringify({
        model: "anthropic/chat",
        providers: {
          anthropic: {
            package: "@opencode/ai/providers/openai-compatible",
            settings: { baseURL: `${upstream}/v1` },
            models: { chat: {} },
          },
        },
        ...(input.providerProxy ? { experimental: { provider_proxies: { anthropic: proxies.provider } } } : {}),
      }),
    },
  }).pipe(Effect.provideService(Flag.Overrides, input.flags))
  yield* routes.pluginsLoaded(tmp.path)
  const request = (method: string, path: string, body?: unknown) =>
    Effect.promise(async () => {
      const response = await routes.fetch(`http://opencode.local${path}`, {
        method,
        headers: { "content-type": "application/json", "x-opencode-directory": encodeURIComponent(tmp.path) },
        body: body === undefined ? undefined : JSON.stringify(body),
      })
      const text = await response.text()
      return { status: response.status, text, body: text.startsWith("{") ? JSON.parse(text) : undefined }
    })
  const save = (key: string, integrationID = "anthropic") =>
    request("POST", "/api/credential", {
      integrationID,
      label: key,
      value: { type: "key", key },
      activate: false,
    }).pipe(Effect.map((response): string => response.body.data.id))
  const one = yield* save("one")
  const two = yield* save("two")
  return {
    proxies,
    one,
    two,
    request,
    save,
    create: (parentID?: string) =>
      request("POST", "/api/session", { parentID, location: { directory: tmp.path } }).pipe(
        Effect.map((response): string => response.body.data.id),
      ),
    pin: (sessionID: string, credentialID: string | null, integrationID = "anthropic") =>
      request("POST", `/api/experimental/session/${sessionID}/credential`, { integrationID, credentialID }),
    proxy: (sessionID: string, proxy: string | null) =>
      request("POST", `/api/experimental/session/${sessionID}/proxy`, { proxy }),
    /** Where a session's request goes and the key it carries. */
    sent: Effect.fnUntraced(function* (sessionID: string) {
      hits.length = 0
      const response = yield* request("POST", `/api/session/${sessionID}/generate`, { prompt: "Hi" })
      expect(response.body?.data?.text ?? response.text).toBe("OK")
      return hits.splice(0)
    }),
    /** Every request a whole turn sends, its title's included, and those of a compaction after it. */
    turn: Effect.fnUntraced(function* (sessionID: string) {
      hits.length = 0
      yield* request("POST", `/api/session/${sessionID}/prompt`, { text: "Hi" })
      yield* request("POST", `/api/experimental/session/${sessionID}/wait`)
      const prompted = hits.splice(0)
      yield* request("POST", `/api/session/${sessionID}/compact`, {})
      yield* request("POST", `/api/experimental/session/${sessionID}/wait`)
      return { prompted, compacted: hits.splice(0) }
    }),
  }
})

const via = (name: string, key: string): Hit => ({ via: name, key: `Bearer ${key}` })

it.live("runs two sessions on two accounts of one provider", () =>
  Effect.gen(function* () {
    const server = yield* setup()
    const active = yield* server.create()
    const pinned = yield* server.create()
    expect((yield* server.pin(pinned, server.two)).status).toBe(204)

    expect(yield* server.sent(pinned)).toEqual([via("direct", "two")])
    expect(yield* server.sent(active)).toEqual([via("direct", "one")])
    expect((yield* server.request("GET", `/api/session/${pinned}`)).body.data.experimental).toEqual({
      credentials: { anthropic: server.two },
    })

    // The active account changing moves the session that follows it, not the pinned one.
    yield* server.pin(pinned, server.one)
    yield* server.request("POST", `/api/credential/${server.two}/activate`)
    expect(yield* server.sent(active)).toEqual([via("direct", "two")])
    expect(yield* server.sent(pinned)).toEqual([via("direct", "one")])

    expect((yield* server.pin(pinned, null)).status).toBe(204)
    expect(yield* server.sent(pinned)).toEqual([via("direct", "two")])
    expect((yield* server.request("GET", `/api/session/${pinned}`)).body.data.experimental?.credentials).toBeUndefined()
  }),
)

it.live("sends a session through its own proxy ahead of its account's and its provider's", () =>
  Effect.gen(function* () {
    const server = yield* setup({ providerProxy: true })
    const session = yield* server.create()
    const other = yield* server.create()
    expect(yield* server.sent(session)).toEqual([via("provider", "one")])
    yield* server.request("PATCH", `/api/credential/${server.one}`, { experimental: { proxy: server.proxies.account } })
    expect(yield* server.sent(session)).toEqual([via("account", "one")])

    expect((yield* server.proxy(session, server.proxies.session)).status).toBe(204)
    expect((yield* server.request("GET", `/api/experimental/session/${session}/proxy`)).body).toEqual({
      data: { proxy: server.proxies.session },
    })
    expect(yield* server.sent(session)).toEqual([via("session", "one")])
    expect(yield* server.sent(other)).toEqual([via("account", "one")])

    expect((yield* server.proxy(session, null)).status).toBe(204)
    expect((yield* server.request("GET", `/api/experimental/session/${session}/proxy`)).body).toEqual({
      data: { proxy: null },
    })
    expect(yield* server.sent(session)).toEqual([via("account", "one")])
  }),
)

it.live("sends a turn, its title and its compaction on the session's account and proxy", () =>
  Effect.gen(function* () {
    const server = yield* setup()
    const session = yield* server.create()
    yield* server.pin(session, server.two)
    yield* server.proxy(session, server.proxies.session)

    const sent = yield* server.turn(session)
    expect(sent.prompted.length).toBeGreaterThanOrEqual(2)
    expect(sent.compacted.length).toBeGreaterThanOrEqual(1)
    expect(new Set([...sent.prompted, ...sent.compacted].map((hit) => JSON.stringify(hit)))).toEqual(
      new Set([JSON.stringify(via("session", "two"))]),
    )
  }),
)

it.live("gives subagents and forks their session's account and proxy", () =>
  Effect.gen(function* () {
    const server = yield* setup()
    const root = yield* server.create()
    yield* server.pin(root, server.two)
    yield* server.proxy(root, server.proxies.session)
    const child = yield* server.create(root)
    const grandchild = yield* server.create(child)
    expect(yield* server.sent(grandchild)).toEqual([via("session", "two")])
    // Inherited, so not a setting of its own.
    expect((yield* server.request("GET", `/api/experimental/session/${grandchild}/proxy`)).body.data.proxy).toBeNull()

    yield* server.pin(child, server.one)
    expect(yield* server.sent(grandchild)).toEqual([via("session", "one")])
    yield* server.proxy(child, server.proxies.account)
    expect(yield* server.sent(grandchild)).toEqual([via("account", "one")])
    expect(yield* server.sent(root)).toEqual([via("session", "two")])

    // An empty session can't be forked.
    yield* server.turn(root)
    const forked: string = (yield* server.request("POST", `/api/session/${root}/fork`, {})).body.data.id
    yield* server.pin(root, null)
    yield* server.proxy(root, null)
    expect(yield* server.sent(root)).toEqual([via("direct", "one")])
    expect(yield* server.sent(forked)).toEqual([via("session", "two")])
  }),
)

it.live("keeps a session's proxy out of everything else that shows the session", () =>
  Effect.gen(function* () {
    const server = yield* setup()
    const session = yield* server.create()
    const secret = server.proxies.session.replace("http://", "http://zoe:hunter2@")
    expect((yield* server.proxy(session, secret)).status).toBe(204)
    yield* server.pin(session, server.two)
    yield* server.turn(session)
    const forked: string = (yield* server.request("POST", `/api/session/${session}/fork`, {})).body.data.id

    expect((yield* server.request("GET", `/api/experimental/session/${forked}/proxy`)).body.data.proxy).toBe(secret)
    for (const id of [session, forked])
      for (const path of [
        `/api/session/${id}`,
        "/api/session",
        `/api/experimental/session/${id}/log`,
        `/api/experimental/session/${id}/export`,
        `/api/session/${id}/context`,
      ]) {
        const shown = yield* server.request("GET", path)
        expect({ path, status: shown.status }).toEqual({ path, status: 200 })
        expect(shown.text).not.toContain("hunter2")
        expect(shown.text).not.toContain(new URL(secret).host)
      }
  }),
)

it.live("refuses accounts and proxies a session can't use", () =>
  Effect.gen(function* () {
    const server = yield* setup()
    const session = yield* server.create()
    const refused = [
      ["socks5://127.0.0.1:1080", "Only HTTP and HTTPS proxies are supported, not socks5"],
      ["127.0.0.1", "Not a proxy URL: 127.0.0.1"],
      ["http://127.0.0.1:8080/path", "A proxy URL is a host and port only: http://127.0.0.1:8080/path"],
    ] as const
    for (const [address, message] of refused) {
      const response = yield* server.proxy(session, address)
      expect(response.status).toBe(400)
      expect(response.body).toEqual({ _tag: "InvalidRequestError", message, kind: "invalid_proxy", field: "proxy" })
    }
    expect((yield* server.request("GET", `/api/experimental/session/${session}/proxy`)).body.data.proxy).toBeNull()

    const unknown = yield* server.pin(session, "cred_missing")
    expect(unknown.status).toBe(400)
    expect(unknown.body).toMatchObject({ _tag: "InvalidRequestError", kind: "credential_not_found" })
    const foreign = yield* server.pin(session, yield* server.save("google", "google"))
    expect(foreign.body).toMatchObject({ _tag: "InvalidRequestError", kind: "credential_not_found" })
    yield* server.save("active", "azure")
    const gateway = yield* server.pin(session, yield* server.save("other", "azure"), "azure")
    expect(gateway.status).toBe(400)
    expect(gateway.body).toEqual({
      _tag: "InvalidRequestError",
      message: "azure is set up from its active account, so a session can't use another one",
      kind: "credential_unsupported",
      field: "credentialID",
    })
    expect(
      (yield* server.request("GET", `/api/session/${session}`)).body.data.experimental?.credentials,
    ).toBeUndefined()

    for (const response of [
      yield* server.request("GET", "/api/experimental/session/ses_missing/proxy"),
      yield* server.proxy("ses_missing", null),
      yield* server.pin("ses_missing", server.two),
    ]) {
      expect(response.status).toBe(404)
      expect(response.body._tag).toBe("SessionNotFoundError")
    }
  }),
)

it.live("fails a pinned session whose account was removed instead of using another", () =>
  Effect.gen(function* () {
    const server = yield* setup()
    const session = yield* server.create()
    yield* server.pin(session, server.two)
    yield* server.request("DELETE", `/api/credential/${server.two}`)
    const response = yield* server.request("POST", `/api/session/${session}/generate`, { prompt: "Hi" })
    expect(response.status).not.toBe(200)
    expect(response.text).toContain("no longer available")
  }),
)

it.live("refuses both settings when session_credential is off", () =>
  Effect.gen(function* () {
    const server = yield* setup({ flags: "-session_credential" })
    const session = yield* server.create()
    for (const response of [
      yield* server.pin(session, server.two),
      yield* server.proxy(session, server.proxies.session),
      yield* server.request("GET", `/api/experimental/session/${session}/proxy`),
    ]) {
      expect(response.status).toBe(403)
      expect(response.body._tag).toBe("ForbiddenError")
    }
  }),
)
