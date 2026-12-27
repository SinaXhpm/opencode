import fs from "node:fs/promises"
import path from "node:path"
import { expect } from "bun:test"
import { OpenCode } from "@opencode/client"
import { CatalogEntry } from "@opencode/schema/model"
import { Effect, Schema } from "effect"
import { eventually } from "../../core/test/lib/eventually"
import { tmpdir } from "../../core/test/fixture/tmpdir"
import { it } from "../../core/test/lib/effect"
import { startServer } from "./fixture/server"

const acme = {
  id: "acme",
  name: "Acme Gateway",
  package: "@opencode/ai/providers/openai-compatible",
  baseURL: "https://llm.acme.example/v1",
  apiKey: "sk-acme",
  headers: { "x-team": "core" },
  models: [{ id: "qwen3-coder", name: "Qwen 3 Coder" }, { id: "llama-4" }],
}

// Starts a live server and waits for background plugin reload of /api/model after the config edit.
it.live(
  "creates a custom provider in global config and stores its key as a credential",
  () =>
    Effect.gen(function* () {
      const tmp = yield* Effect.acquireDisposable(Effect.promise(() => tmpdir("opencode-provider-custom-")))
      const config = path.join(tmp.path, "opencode.jsonc")
      yield* Effect.promise(() => fs.writeFile(config, `{\n  // keep this comment\n  "shell": "bash"\n}\n`))
      const server = yield* startServer(tmp.path)
      const url = (route: string) => {
        const result = new URL(route, server.base)
        result.searchParams.set("location[directory]", tmp.path)
        return result
      }
      const create = (body: unknown) =>
        Effect.promise(() =>
          fetch(url("/api/experimental/provider/custom"), {
            method: "POST",
            headers: { ...server.headers, "content-type": "application/json" },
            body: JSON.stringify(body),
          }),
        )
      const get = (route: string) =>
        Effect.promise(() => fetch(url(route), { headers: server.headers }).then((response) => response.json()))

      expect((yield* create(acme)).status).toBe(204)

      const text = yield* Effect.promise(() => fs.readFile(config, "utf8"))
      expect(text).toContain("// keep this comment")
      expect(text).toContain('"shell": "bash"')
      expect(text).not.toContain("sk-acme")
      expect(Bun.JSONC.parse(text)).toMatchObject({
        providers: {
          acme: {
            name: "Acme Gateway",
            package: "@opencode/ai/providers/openai-compatible",
            settings: { baseURL: "https://llm.acme.example/v1" },
            headers: { "x-team": "core" },
            models: { "qwen3-coder": { name: "Qwen 3 Coder" }, "llama-4": {} },
          },
        },
      })
      expect(yield* get("/api/credential")).toMatchObject({
        data: [{ integrationID: "acme", label: "Acme Gateway" }],
      })
      // Providers and models reload from the config change in the background, like a hand edit.
      const models = yield* eventually(get("/api/model"), (body) =>
        JSON.stringify(body).includes('"providerID":"acme"'),
      )
      expect(models).toMatchObject({
        data: expect.arrayContaining([
          expect.objectContaining({ providerID: "acme", id: "qwen3-coder", name: "Qwen 3 Coder" }),
        ]),
      })

      const again = yield* create(acme)
      expect(again.status).toBe(409)
      expect(yield* Effect.promise(() => again.json())).toMatchObject({ _tag: "ConflictError", resource: "acme" })

      // Creating a second provider without an API key or headers succeeds without writing a credential.
      const local = yield* create({
        id: "local-vllm",
        name: "Local vLLM",
        package: "@opencode/ai/providers/anthropic-compatible",
        baseURL: "http://127.0.0.1:8000/v1",
        models: [{ id: "local-model" }],
      })
      expect(local.status).toBe(204)
      const creds = yield* get("/api/credential")
      expect(JSON.stringify(creds)).not.toContain("local-vllm")
    }),
  15_000,
)

// Starts a live server and waits for the catalog plugin to populate `openai` before asserting 409.
it.live(
  "rejects catalog IDs, arbitrary packages and malformed input",
  () =>
    Effect.gen(function* () {
      const tmp = yield* Effect.acquireDisposable(Effect.promise(() => tmpdir("opencode-provider-custom-invalid-")))
      const server = yield* startServer(tmp.path)
      const url = (route: string) => {
        const result = new URL(route, server.base)
        result.searchParams.set("location[directory]", tmp.path)
        return result
      }
      const create = (body: unknown) =>
        Effect.promise(() =>
          fetch(url("/api/experimental/provider/custom"), {
            method: "POST",
            headers: { ...server.headers, "content-type": "application/json" },
            body: JSON.stringify(body),
          }).then((response) => response.status),
        )
      // Catalog integrations come from plugins, which load after the server starts answering.
      yield* eventually(
        Effect.promise(() =>
          fetch(url("/api/integration"), { headers: server.headers }).then((response) => response.text()),
        ),
        (body) => body.includes('"id":"openai"'),
      )

      expect(yield* create({ ...acme, id: "openai" })).toBe(409)
      expect(yield* create({ ...acme, package: "file:///tmp/provider.js" })).toBe(400)
      expect(yield* create({ ...acme, id: "Acme Gateway" })).toBe(400)
      expect(yield* create({ ...acme, baseURL: "llm.acme.example" })).toBe(400)
      expect(yield* create({ ...acme, headers: { "": "value" } })).toBe(400)
      expect(yield* create({ ...acme, headers: { "X Team": "core" } })).toBe(400)
      expect(yield* create({ ...acme, headers: { "x-team": "core\nteam" } })).toBe(400)
      expect(yield* create({ ...acme, models: [] })).toBe(400)
      expect(yield* create({ ...acme, models: undefined })).toBe(400)
      expect(yield* create({ ...acme, models: [{ id: "m", context: 0 }] })).toBe(400)
      expect(yield* create({ ...acme, discovery: { format: "openai", path: "no-leading-slash" }, models: [] })).toBe(
        400,
      )
      expect(yield* create({ ...acme, id: "portkey", discovery: { format: "openai" }, models: [] })).toBe(400)
      expect(yield* Effect.promise(() => fs.readdir(tmp.path))).not.toContain("opencode.jsonc")
    }),
  15_000,
)

// Starts a live server for each global config that would keep a new provider from loading.
for (const { reason, text, kind } of [
  { reason: "malformed", text: `{\n  "shell": "bash",\n  "model": \n`, kind: "config_write" },
  {
    reason: "limited to other providers",
    text: `{ "enabled_providers": ["anthropic"] }\n`,
    kind: "integration_policy",
  },
])
  it.live(
    `saves neither a provider nor its key when the global config is ${reason}`,
    () =>
      Effect.gen(function* () {
        const tmp = yield* Effect.acquireDisposable(Effect.promise(() => tmpdir("opencode-provider-custom-refused-")))
        const config = path.join(tmp.path, "opencode.jsonc")
        yield* Effect.promise(() => fs.writeFile(config, text))
        const server = yield* startServer(tmp.path)
        const url = (route: string) => {
          const result = new URL(route, server.base)
          result.searchParams.set("location[directory]", tmp.path)
          return result
        }
        const response = yield* Effect.promise(() =>
          fetch(url("/api/experimental/provider/custom"), {
            method: "POST",
            headers: { ...server.headers, "content-type": "application/json" },
            body: JSON.stringify(acme),
          }),
        )
        expect(response.status).toBe(400)
        expect(yield* Effect.promise(() => response.json())).toMatchObject({ _tag: "InvalidRequestError", kind })
        expect(yield* Effect.promise(() => fs.readFile(config, "utf8"))).toBe(text)
        const credentials = yield* Effect.promise(() =>
          fetch(url("/api/credential"), { headers: server.headers }).then((result) => result.json()),
        )
        expect(credentials).toMatchObject({ data: [] })
      }),
    15_000,
  )

// Starts a live server and verifies model limits, capabilities, discovery, and models.dev catalog search.
it.live(
  "persists model limits, capabilities, and discovery, and searches the models.dev catalog",
  () =>
    Effect.gen(function* () {
      const tmp = yield* Effect.acquireDisposable(Effect.promise(() => tmpdir("opencode-provider-custom-meta-")))
      const config = path.join(tmp.path, "opencode.jsonc")
      const server = yield* startServer(tmp.path)
      const url = (route: string) => {
        const result = new URL(route, server.base)
        result.searchParams.set("location[directory]", tmp.path)
        return result
      }
      const create = (body: unknown) =>
        Effect.promise(() =>
          fetch(url("/api/experimental/provider/custom"), {
            method: "POST",
            headers: { ...server.headers, "content-type": "application/json" },
            body: JSON.stringify(body),
          }),
        )
      const get = (route: string) =>
        Effect.promise(() => fetch(url(route), { headers: server.headers }).then((response) => response.json()))

      const catalogRaw: unknown = yield* Effect.promise(() =>
        fetch(new URL("/api/experimental/model/catalog?q=claude", server.base), { headers: server.headers }).then((r) =>
          r.json(),
        ),
      )
      const catalog = Schema.decodeUnknownSync(Schema.Array(CatalogEntry))(catalogRaw)
      expect(catalog.length).toBeGreaterThan(0)
      expect(catalog.length).toBeLessThanOrEqual(20)
      expect(catalog[0].id.length).toBeGreaterThan(0)
      expect(catalog[0].context).toBeGreaterThan(0)
      expect(catalog[0].output).toBeGreaterThan(0)
      const ids = catalog.map((item) => item.id.toLowerCase())
      expect(new Set(ids).size).toBe(ids.length)
      const defaultCatalog = Schema.decodeUnknownSync(Schema.Array(CatalogEntry))(
        yield* Effect.promise(() =>
          fetch(new URL("/api/experimental/model/catalog", server.base), { headers: server.headers }).then((r) =>
            r.json(),
          ),
        ),
      )
      expect(defaultCatalog.length).toBeGreaterThan(0)
      expect(defaultCatalog.length).toBeLessThanOrEqual(12)

      const res = yield* create({
        id: "tuned",
        name: "Tuned",
        package: "@opencode/ai/providers/openai-compatible",
        baseURL: "https://tuned.example/v1",
        models: [
          {
            id: "r1-mini",
            name: "R1 Mini",
            context: 65_536,
            output: 8_192,
            tools: false,
            images: false,
            reasoning: true,
          },
          { id: "plain", reasoning: false },
        ],
      })
      expect(res.status).toBe(204)
      const models = yield* eventually(get("/api/model"), (body) =>
        JSON.stringify(body).includes('"providerID":"tuned"'),
      )
      expect(models).toMatchObject({
        data: expect.arrayContaining([
          expect.objectContaining({
            providerID: "tuned",
            id: "r1-mini",
            name: "R1 Mini",
            limit: expect.objectContaining({ context: 65_536, output: 8_192 }),
            capabilities: expect.objectContaining({ tools: false, input: ["text"] }),
            variants: expect.arrayContaining([expect.objectContaining({ id: "medium" })]),
          }),
          expect.objectContaining({
            providerID: "tuned",
            id: "plain",
            variants: [],
          }),
        ]),
      })

      const gateway = yield* Effect.acquireRelease(
        Effect.sync(() =>
          Bun.serve({
            hostname: "127.0.0.1",
            port: 0,
            fetch: (req) => {
              if (new URL(req.url).pathname === "/api/v1/models")
                return Response.json({
                  data: [{ id: "auto-coder", context_length: 131_072, max_output_tokens: 16_384 }],
                })
              return new Response("not found", { status: 404 })
            },
          }),
        ),
        (srv) => Effect.sync(() => srv.stop(true)),
      )
      const disc = yield* create({
        id: "auto-gw",
        name: "Auto Gateway",
        package: "@opencode/ai/providers/openai-compatible",
        baseURL: `http://127.0.0.1:${gateway.port}/v1`,
        discovery: { format: "openrouter", path: "/api/v1/models" },
      })
      expect(disc.status).toBe(204)
      const parsed = Bun.JSONC.parse(yield* Effect.promise(() => fs.readFile(config, "utf8")))
      expect(parsed).toMatchObject({
        providers: {
          "auto-gw": {
            discovery: { format: "openrouter", path: "/api/v1/models" },
          },
        },
      })
      const discovered = yield* eventually(get("/api/model"), (body) =>
        JSON.stringify(body).includes('"providerID":"auto-gw"'),
      )
      expect(discovered).toMatchObject({
        data: expect.arrayContaining([
          expect.objectContaining({
            providerID: "auto-gw",
            id: "auto-coder",
            limit: expect.objectContaining({ context: 131_072, output: 16_384 }),
          }),
        ]),
      })
    }),
  15_000,
)

// Starts a live server and edits, then removes, a provider that was partly written by hand.
it.live(
  "edits a custom provider without losing what was written by hand, and removes it with its key and proxy",
  () =>
    Effect.gen(function* () {
      const tmp = yield* Effect.acquireDisposable(Effect.promise(() => tmpdir("opencode-provider-custom-edit-")))
      const config = path.join(tmp.path, "opencode.jsonc")
      yield* Effect.promise(() =>
        fs.writeFile(
          config,
          `{
  // keep this comment
  "shell": "bash",
  "providers": {
    "acme": {
      "name": "Acme",
      "package": "@opencode/ai/providers/openai-compatible",
      "settings": { "baseURL": "https://old.example/v1", "timeout": 5000 },
      "headers": { "x-team": "{env:ACME_TEAM}" },
      "models": {
        "qwen3-coder": { "name": "Qwen", "cost": { "input": 1, "output": 2 }, "limit": { "context": 1000, "output": 100 } },
        "gone": {}
      }
    },
    "anthropic": { "settings": { "timeout": 1000 } }
  }
}
`,
        ),
      )
      const server = yield* startServer(tmp.path)
      const send = (method: string, route: string, body?: unknown) =>
        Effect.promise(async () => {
          const url = new URL(route, server.base)
          url.searchParams.set("location[directory]", tmp.path)
          const response = await fetch(url, {
            method,
            headers: { ...server.headers, "content-type": "application/json" },
            body: body === undefined ? undefined : JSON.stringify(body),
          })
          const text = await response.text()
          return { status: response.status, body: text ? JSON.parse(text) : undefined }
        })
      const written = Effect.promise(async () => Bun.JSONC.parse(await fs.readFile(config, "utf8")))
      const custom = "/api/experimental/provider/custom"
      const proxy = "/api/experimental/provider/proxy"

      // A setting for a catalog provider isn't a custom provider.
      const listed = (yield* send("GET", custom)).body.data
      expect(listed).toEqual([
        {
          id: "acme",
          name: "Acme",
          package: "@opencode/ai/providers/openai-compatible",
          baseURL: "https://old.example/v1",
          headers: { "x-team": "{env:ACME_TEAM}" },
          models: [{ id: "qwen3-coder", name: "Qwen", context: 1000, output: 100 }, { id: "gone" }],
        },
      ])

      const { id: _id, ...shown } = listed[0]
      const edited = {
        ...shown,
        name: "Acme Gateway",
        baseURL: "https://new.example/v1",
        apiKey: "sk-first",
        models: [{ ...shown.models[0], context: 2000 }, { id: "added" }],
      }
      expect((yield* send("PUT", `${custom}/acme`, edited)).status).toBe(204)
      expect(yield* Effect.promise(() => fs.readFile(config, "utf8"))).toContain("// keep this comment")
      expect(yield* written).toHaveProperty("providers", {
        acme: {
          name: "Acme Gateway",
          package: "@opencode/ai/providers/openai-compatible",
          settings: { baseURL: "https://new.example/v1", timeout: 5000 },
          headers: { "x-team": "{env:ACME_TEAM}" },
          models: {
            "qwen3-coder": { name: "Qwen", cost: { input: 1, output: 2 }, limit: { context: 2000, output: 100 } },
            added: {},
          },
        },
        anthropic: { settings: { timeout: 1000 } },
      })

      // Another key replaces the one in use instead of adding an account, and no key keeps it.
      expect((yield* send("PUT", `${custom}/acme`, { ...edited, apiKey: "sk-second" })).status).toBe(204)
      expect((yield* send("PUT", `${custom}/acme`, { ...edited, apiKey: undefined })).status).toBe(204)
      const accounts = (yield* send("GET", "/api/credential")).body.data
      expect(accounts).toHaveLength(1)

      const patch = (body: unknown) => send("PATCH", `/api/credential/${accounts[0].id}`, body)
      expect((yield* patch({ label: "Work", experimental: { key: "sk-third" } })).status).toBe(204)
      expect((yield* patch({ experimental: { key: "" } })).status).toBe(400)
      expect((yield* send("GET", "/api/credential")).body.data).toMatchObject([{ id: accounts[0].id, label: "Work" }])

      expect((yield* send("PUT", `${proxy}/acme`, { proxy: "socks5://127.0.0.1:1080" })).body).toMatchObject({
        _tag: "InvalidRequestError",
        field: "proxy",
      })
      expect((yield* send("PUT", `${proxy}/acme`, { proxy: " http://127.0.0.1:8080 " })).status).toBe(204)
      expect((yield* send("PUT", `${proxy}/anthropic`, { proxy: "http://127.0.0.1:8081" })).status).toBe(204)
      expect((yield* send("GET", proxy)).body.data).toEqual({
        acme: "http://127.0.0.1:8080",
        anthropic: "http://127.0.0.1:8081",
      })

      expect((yield* send("PUT", `${custom}/anthropic`, edited)).status).toBe(404)
      expect((yield* send("DELETE", `${custom}/anthropic`)).status).toBe(404)
      expect((yield* send("DELETE", `${custom}/acme`)).status).toBe(204)
      expect(yield* written).toEqual({
        shell: "bash",
        providers: { anthropic: { settings: { timeout: 1000 } } },
        experimental: { provider_proxies: { anthropic: "http://127.0.0.1:8081" } },
      })
      expect((yield* send("GET", "/api/credential")).body.data).toEqual([])
      expect((yield* send("PUT", `${proxy}/anthropic`, { proxy: null })).status).toBe(204)
      expect(yield* written).not.toHaveProperty("experimental")
    }),
  15_000,
)

// Starts a live server and a proxy that answers for a host nothing else can reach.
it.live(
  "sends a provider's model list and prompts through its own proxy",
  () =>
    Effect.gen(function* () {
      const tmp = yield* Effect.acquireDisposable(Effect.promise(() => tmpdir("opencode-provider-proxy-")))
      const seen: string[] = []
      const gateway = yield* Effect.acquireRelease(
        Effect.sync(() =>
          Bun.serve({
            hostname: "127.0.0.1",
            port: 0,
            fetch: (request) => {
              const url = new URL(request.url)
              seen.push(`${url.host}${url.pathname}`)
              if (url.pathname.endsWith("/models")) return Response.json({ data: [{ id: "auto-coder" }] })
              const chunk = { choices: [{ delta: { role: "assistant", content: "Proxied." }, finish_reason: "stop" }] }
              return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, {
                headers: { "content-type": "text/event-stream" },
              })
            },
          }),
        ),
        (running) => Effect.sync(() => running.stop(true)),
      )
      yield* Effect.promise(() =>
        fs.writeFile(
          path.join(tmp.path, "opencode.jsonc"),
          JSON.stringify({
            providers: {
              hidden: {
                name: "Hidden",
                package: "@opencode/ai/providers/openai-compatible",
                settings: { baseURL: "http://gateway.invalid/v1", apiKey: "sk-hidden" },
                discovery: { format: "openai" },
              },
            },
            experimental: { provider_proxies: { hidden: `http://127.0.0.1:${gateway.port}` } },
          }),
        ),
      )
      const server = yield* startServer(tmp.path)
      const client = OpenCode.make({ baseUrl: server.base, headers: server.headers })
      yield* eventually(
        Effect.promise(() => client.model.list({ location: { directory: tmp.path } })),
        (models) => JSON.stringify(models).includes("auto-coder"),
      )
      const session = yield* Effect.promise(() =>
        client.session.create({
          location: { directory: tmp.path },
          model: { providerID: "hidden", id: "auto-coder" },
        }),
      )
      yield* Effect.promise(() => client.session.prompt({ sessionID: session.id, text: "hello" }))
      yield* eventually(
        Effect.promise(() => client.message.list({ sessionID: session.id })),
        (messages) => JSON.stringify(messages).includes("Proxied."),
      )
      expect(seen).toContain("gateway.invalid/v1/models")
      expect(seen).toContain("gateway.invalid/v1/chat/completions")
    }),
  15_000,
)
