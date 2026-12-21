// Deep imports: the @effect/platform-node barrel eagerly pulls in undici,
// ioredis, and node:sqlite, which runtimes such as workerd cannot load.
import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem"
import * as NodePath from "@effect/platform-node/NodePath"
import { Context, Effect, FileSystem, Layer, Option, Path } from "effect"
import { FetchHttpClient, HttpClient, HttpClientError } from "effect/http"
import { makeGlobalNode } from "./app-node.js"

export const filesystem = makeGlobalNode({ service: FileSystem.FileSystem, layer: NodeFileSystem.layer, deps: [] })
export const path = makeGlobalNode({ service: Path.Path, layer: NodePath.layer, deps: [] })
// `RequestInfo | URL`, spelled out because not every runtime declares `RequestInfo` globally.
export type Fetch = (input: Request | string | URL, init?: RequestInit) => Promise<Response>
/**
 * The fetch behind `httpClient`, AI SDK providers and remote MCP servers: `fetch` when given, so an embedder can route requests through
 * e.g. a Service Binding, otherwise the `FetchHttpClient.Fetch` in scope when the graph is built.
 */
export const fetchLayer = (fetch?: Fetch) =>
  Layer.effect(
    FetchHttpClient.Fetch,
    Effect.gen(function* () {
      // Bun's `typeof fetch` adds `preconnect`, which nothing here calls.
      return fetch ? (fetch as typeof globalThis.fetch) : yield* FetchHttpClient.Fetch
    }),
  )
export const httpFetch = makeGlobalNode({ service: FetchHttpClient.Fetch, layer: fetchLayer(), deps: [] })

/**
 * The HTTP or HTTPS proxy for the requests `httpClient` sends inside it, such as one account's sign-in or token
 * renewal. Outside it, requests take the process's own proxy settings.
 */
export const CurrentProxy = Context.Reference<string | undefined>("@opencode/util/CurrentProxy", {
  defaultValue: () => undefined,
})

/** A request's init sending through an account's proxy, or why the request must fail rather than go around it. */
export type Proxied = { readonly init: RequestInit } | { readonly refused: string }

/**
 * `init` sending the request for `url` through `proxy`, with Bun's per-request `proxy` option. A request that would
 * leave any other way is refused, so an account's traffic never goes out directly: other runtimes' fetch ignores the
 * option, and Bun itself skips it, connecting directly and resolving the name locally, for a host `NO_PROXY` lists.
 */
export const withProxy = (init: RequestInit, proxy: string, url: string | URL | Request): Proxied => {
  if (!("Bun" in globalThis)) return { refused: "A proxy for one account's requests needs the Bun runtime" }
  const host = (url instanceof URL ? url : URL.parse(url instanceof Request ? url.url : url))?.hostname
  if (host === undefined) return { refused: "This account's request has no host to send through its proxy" }
  const listed = noProxyEntry(host)
  if (listed !== undefined)
    return {
      refused: `NO_PROXY lists "${listed}", so this account's request to ${host} would skip its proxy; remove it from NO_PROXY`,
    }
  return { init: { ...init, proxy } as RequestInit }
}

// Bun reads NO_PROXY as it starts and also honours a later lowercase one, so both the values from the start and the
// current ones count. workerd may have no `process`; it gets no proxy anyway.
const environment = () => globalThis.process?.env ?? {}
const startupNoProxy = [environment().NO_PROXY, environment().no_proxy]

/**
 * The `NO_PROXY` entry that makes Bun connect to `host` directly, matched as broadly as Bun does or more: `*`, the
 * host or any parent domain (`.example.com`, `example.com`, `*.example.com`), with any port, and any address range
 * for an IP address. Loopback is never refused: it doesn't leave the machine.
 */
function noProxyEntry(hostname: string) {
  const host = hostname.toLowerCase().replace(/^\[(.*)\]$/, "$1")
  if (host === "localhost" || host.endsWith(".localhost") || host === "::1" || /^127\./.test(host)) return undefined
  return [...startupNoProxy, environment().NO_PROXY, environment().no_proxy]
    .flatMap((value) => (value ?? "").split(","))
    .map((entry) => entry.trim().toLowerCase())
    .find((entry) => {
      if (entry === "") return false
      if (entry === "*") return true
      // An address range: refuse every address rather than work out which fall in it.
      if (entry.includes("/")) return /^[\d.]+$/.test(host) || host.includes(":")
      const name = bareName(entry.replace(/^\*?\./, ""))
      return host === name || host.endsWith(`.${name}`)
    })
}

/** A `NO_PROXY` entry without its port: `[::1]:80` and `example.com:443`, but not a bare IPv6 address. */
function bareName(entry: string) {
  const bracketed = /^\[(.*)\](?::\d+)?$/.exec(entry)
  if (bracketed) return bracketed[1] ?? entry
  return entry.split(":").length === 2 ? entry.replace(/:\d+$/, "") : entry
}

// Provided per request, so a caller's context can't swap `httpFetch` for another fetch.
export const httpClient = makeGlobalNode({
  service: HttpClient.HttpClient,
  layer: Layer.effect(
    HttpClient.HttpClient,
    Effect.gen(function* () {
      const fetch = yield* FetchHttpClient.Fetch
      const client = yield* HttpClient.HttpClient.pipe(Effect.provide(FetchHttpClient.layer))
      const sending = HttpClient.transformResponse(client, Effect.provideService(FetchHttpClient.Fetch, fetch))
      return HttpClient.transform(sending, (effect, request) =>
        Effect.gen(function* () {
          const proxy = yield* CurrentProxy
          if (proxy === undefined) return yield* effect
          const proxied = withProxy(
            Option.getOrElse(yield* Effect.serviceOption(FetchHttpClient.RequestInit), () => ({})),
            proxy,
            request.url,
          )
          if ("refused" in proxied)
            return yield* new HttpClientError.HttpClientError({
              reason: new HttpClientError.TransportError({ request, description: proxied.refused }),
            })
          return yield* effect.pipe(Effect.provideService(FetchHttpClient.RequestInit, proxied.init))
        }),
      )
    }),
  ),
  deps: [httpFetch],
})

export * as LayerNodePlatform from "./app-node-platform.js"
