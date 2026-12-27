export * as ProviderProxy from "./provider-proxy.js"

import type { Entry } from "@opencode/schema/config"
import { Effect, Option } from "effect"
import { Config } from "./config.js"

/** Every provider's own proxy, by provider ID, as the config documents set them; a later document wins. */
export function all(entries: readonly Entry[]): Record<string, string> {
  return Object.assign(
    {},
    ...entries.map((entry) => (entry.type === "document" ? entry.info.experimental?.provider_proxies : undefined)),
  )
}

/**
 * Finds the proxy set for the first of some provider IDs that has one. It carries the provider's requests when the
 * account making them has none of its own; without either they take the server's own route. Make it while a service or
 * plugin starts: a hook that runs later may no longer reach config, and its requests would then go around the proxy.
 */
export const finder = Effect.gen(function* () {
  // Tests run many services without config, which then sets no proxy.
  const config = yield* Effect.serviceOption(Config.Service)
  return Effect.fnUntraced(function* (...ids: readonly string[]) {
    if (Option.isNone(config)) return undefined
    const proxies = all(yield* config.value.entries())
    return ids.map((id) => (Object.hasOwn(proxies, id) ? proxies[id] : undefined)).find(Boolean)
  })
})
