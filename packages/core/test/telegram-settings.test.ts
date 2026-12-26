import { describe, expect } from "bun:test"
import { App } from "@opencode/core/app"
import { Bus } from "@opencode/core/bus"
import { CredentialKey } from "@opencode/core/credential/key"
import { Flag } from "@opencode/core/flag"
import { KV } from "@opencode/core/kv"
import { TelegramSettings } from "@opencode/core/telegram/settings"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Effect, Layer } from "effect"
import { testEffect } from "./lib/effect"

const token = "123456789:AAExampleExampleExampleExampleExample"

const settings = (key: Layer.Layer<CredentialKey.Service>, flags?: string) =>
  testEffect(
    LayerNode.compile(LayerNode.group([TelegramSettings.node, KV.node, Bus.node]), {
      replacements: [App.node.replace(App.configured({ channel: "latest" })), CredentialKey.node.replace(key)],
    }).pipe(Layer.provide(Layer.succeed(Flag.Overrides, flags))),
  )

describe("TelegramSettings", () => {
  settings(CredentialKey.fixed(new Uint8Array(32)), "telegram").effect(
    "keeps the token encrypted like an account",
    () =>
      Effect.gen(function* () {
        const settings = yield* TelegramSettings.Service
        const kv = yield* KV.Service
        yield* settings.update({ enabled: true, token: ` ${token}\n`, groupID: "-1001" })
        expect(JSON.stringify(yield* kv.get("telegram:settings"))).not.toContain(token)
        expect(yield* settings.connection).toEqual({ token, groupID: "-1001" })

        // Other changes keep the token, and turning it off keeps it for later.
        yield* settings.update({ groupID: null })
        expect(yield* settings.connection).toEqual({ token })
        const off = yield* settings.update({ enabled: false })
        expect(off).toEqual({ enabled: false, hasToken: true, status: { type: "off" } })
        expect(yield* settings.connection).toBeUndefined()
      }),
  )

  settings(Layer.succeed(CredentialKey.Service, unreadable()), "telegram").effect(
    "asks for the token again when its key is gone",
    () =>
      Effect.gen(function* () {
        const settings = yield* TelegramSettings.Service
        const kv = yield* KV.Service
        yield* kv.set("telegram:settings", { enabled: true, token: "ocenc1:AAAA", groupID: "-1001" })
        expect(yield* settings.connection).toBeUndefined()
        expect((yield* settings.info).hasToken).toBe(false)
      }),
  )

  settings(CredentialKey.fixed(new Uint8Array(32)), "-telegram").effect("does nothing while the flag is off", () =>
    Effect.gen(function* () {
      const settings = yield* TelegramSettings.Service
      const kv = yield* KV.Service
      yield* kv.set("telegram:settings", { enabled: true, token, groupID: "-1001" })
      expect(yield* settings.connection).toBeUndefined()
      expect((yield* Effect.flip(settings.info))._tag).toBe("TelegramSettings.DisabledError")
      expect((yield* Effect.flip(settings.update({ enabled: false })))._tag).toBe("TelegramSettings.DisabledError")
    }),
  )
})

/** A credential store that was reset, so what it sealed before can't be opened. */
function unreadable() {
  return CredentialKey.Service.of({
    encrypt: true,
    seal: () => Effect.die(new Error("unused")),
    open: () => Effect.succeed(undefined),
  })
}
