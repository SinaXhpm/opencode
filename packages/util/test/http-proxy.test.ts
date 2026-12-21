import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import { HttpClient } from "effect/http"
import { LayerNodePlatform } from "../src/effect/app-node-platform.js"
import { LayerNode } from "../src/effect/layer-node.js"

describe("httpClient", () => {
  test("sends a request made inside an account's proxy through it, and others as before", async () => {
    const seen: string[] = []
    // The proxy and the target answer alike, so only what each saw tells them apart.
    const answer = (name: string) => (request: Request) => {
      seen.push(`${name} ${request.method} ${request.url}`)
      return new Response(name)
    }
    const proxy = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: answer("proxy") })
    const target = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: answer("target") })
    try {
      const url = `http://127.0.0.1:${target.port}/models`
      const get = HttpClient.HttpClient.pipe(
        Effect.flatMap((client) => client.get(url)),
        Effect.flatMap((response) => response.text),
      )
      const layer = LayerNode.compile(LayerNode.group([LayerNodePlatform.httpClient]))

      const [proxied, direct] = await Effect.runPromise(
        Effect.all([
          get.pipe(Effect.provideService(LayerNodePlatform.CurrentProxy, `http://127.0.0.1:${proxy.port}`)),
          get,
        ]).pipe(Effect.provide(layer)),
      )

      expect([proxied, direct]).toEqual(["proxy", "target"])
      expect(seen).toEqual([`proxy GET ${url}`, `target GET ${url}`])
    } finally {
      proxy.stop(true)
      target.stop(true)
    }
  })
})

describe("withProxy", () => {
  // Bun connects directly to a host NO_PROXY lists even when a request names a proxy, so such a request is refused.
  const outcome = (noProxy: string | undefined, url: string) => {
    const saved = process.env.NO_PROXY
    if (noProxy === undefined) delete process.env.NO_PROXY
    else process.env.NO_PROXY = noProxy
    try {
      const proxied = LayerNodePlatform.withProxy({}, "http://127.0.0.1:8080", url)
      return "refused" in proxied ? "refused" : "proxied"
    } finally {
      if (saved === undefined) delete process.env.NO_PROXY
      else process.env.NO_PROXY = saved
    }
  }

  test("refuses a host NO_PROXY would send around the proxy, at least as broadly as Bun matches", () => {
    const api = "https://api.openai.com/v1/responses"
    expect(
      [undefined, "", "*", "api.openai.com", ".openai.com", "openai.com", "*.openai.com", "OPENAI.COM", " com "].map(
        (value) => outcome(value, api),
      ),
    ).toEqual(["proxied", "proxied", "refused", "refused", "refused", "refused", "refused", "refused", "refused"])
    // A port-qualified entry is refused for every port, and a match is whole labels only.
    expect([outcome("openai.com:8443", api), outcome("penai.com", api), outcome("other.com,openai.com", api)]).toEqual([
      "refused",
      "proxied",
      "refused",
    ])
    // An address range refuses every IP address, and loopback never leaves the machine.
    expect([
      outcome("10.0.0.0/8", "https://10.1.2.3/"),
      outcome("10.0.0.0/8", api),
      outcome("*", "http://127.0.0.1:4096/"),
      outcome("*", "http://localhost:4096/"),
      outcome("*", "http://[::1]:4096/"),
    ]).toEqual(["refused", "proxied", "proxied", "proxied", "proxied"])
  })
})
