export * as TelegramSettings from "./settings.js"

import { isDeepStrictEqual } from "node:util"
import { Context, Effect, Latch, Layer, Option, Schema, Semaphore } from "effect"
import { Telegram } from "@opencode/schema/telegram"
import { makeGlobalNode } from "@opencode/util/effect/app-node"
import { App } from "../app.js"
import { Bus } from "../bus.js"
import { CredentialKey } from "../credential/key.js"
import { FlagResolve } from "../flag/resolve.js"
import { KV } from "../kv.js"

export class DisabledError extends Schema.TaggedError<DisabledError>()("TelegramSettings.DisabledError", {}) {
  override get message() {
    return "Telegram remote control is disabled; start the server without -telegram in OPENCODE_FLAGS."
  }
}

/** Never quotes what was entered: a mistyped token is still most of a secret. */
export class InvalidError extends Schema.TaggedError<InvalidError>()("TelegramSettings.InvalidError", {
  field: Schema.Literals(["token", "groupID"]),
  message: Schema.String,
}) {}

/** What the bot connects with. */
export interface Connection {
  readonly token: string
  readonly groupID?: string
}

export interface Interface {
  readonly info: Effect.Effect<Telegram.Info, DisabledError>
  readonly update: (input: Telegram.Update) => Effect.Effect<Telegram.Info, DisabledError | InvalidError>
  /** Nothing while the remote control is off or has no token. */
  readonly connection: Effect.Effect<Connection | undefined>
  /** Follows a group Telegram gave a new ID, as it does when a group turns into a supergroup. */
  readonly moveGroup: (groupID: string) => Effect.Effect<void>
  readonly report: (status: Telegram.Status) => Effect.Effect<void>
  /** Open once the bot has to connect again: the settings changed, or what it may do in the group did. */
  readonly changed: Latch.Latch
}

export class Service extends Context.Service<Service, Interface>()("@opencode/TelegramSettings") {}

const key = "telegram:settings"
const Stored = Schema.Struct({
  enabled: Schema.Boolean,
  /** Sealed like a saved account while credentials are encrypted. */
  token: Schema.optionalKey(Schema.String),
  groupID: Schema.optionalKey(Schema.String),
})
type Stored = typeof Stored.Type
const decode = Schema.decodeUnknownOption(Stored)

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const app = yield* App.Service
    const bus = yield* Bus.Service
    const keys = yield* CredentialKey.Service
    const kv = yield* KV.Service
    const changed = yield* Latch.make()
    const lock = Semaphore.makeUnsafe(1)
    const available = FlagResolve.resolve({
      entries: [],
      channel: app.channel,
      overrides: yield* FlagResolve.Overrides,
    }).telegram.enabled
    let status: Telegram.Status = { type: "off" }

    const read = Effect.fn("TelegramSettings.read")(function* () {
      const { token, ...stored } = Option.getOrElse(decode(yield* kv.get(key)), (): Stored => ({ enabled: false }))
      const opened = token && CredentialKey.isSealed(token) ? yield* keys.open(token, key) : token
      return { ...stored, ...(opened && { token: opened }) }
    })

    const announce = bus.publish(Telegram.Event.Updated, {}, { global: true })

    const report = Effect.fn("TelegramSettings.report")(function* (next: Telegram.Status) {
      if (isDeepStrictEqual(status, next)) return
      status = next
      yield* announce
    })

    const write = Effect.fn("TelegramSettings.write")(function* (next: Stored) {
      const token = next.token && keys.encrypt ? yield* keys.seal(next.token, key) : next.token
      yield* kv.set(key, { ...next, ...(token && { token }) })
      status = { type: next.enabled && next.token ? "connecting" : "off" }
      yield* changed.open
      yield* announce
    })

    const describe = (stored: Stored): Telegram.Info => ({
      enabled: stored.enabled,
      hasToken: stored.token !== undefined,
      ...(stored.groupID && { groupID: stored.groupID }),
      status,
    })

    const update = Effect.fn("TelegramSettings.update")(function* (input: Telegram.Update) {
      if (!available) return yield* new DisabledError()
      const current = yield* read()
      const token = input.token === undefined ? current.token : input.token?.trim()
      if (token && !/^\d+:[\w-]{30,}$/.test(token))
        return yield* new InvalidError({
          field: "token",
          message: "That isn't a bot token. @BotFather sends one when you create a bot, such as 123456789:AAExample…",
        })
      const groupID = input.groupID === undefined ? current.groupID : input.groupID?.trim()
      if (groupID && !/^-?\d+$/.test(groupID))
        return yield* new InvalidError({
          field: "groupID",
          message: "A group ID is a number, such as -1001234567890. Send /id in the group and the bot answers with it.",
        })
      const next: Stored = {
        enabled: input.enabled ?? current.enabled,
        ...(token && { token }),
        ...(groupID && { groupID }),
      }
      yield* write(next)
      return describe(next)
    })

    return Service.of({
      info: Effect.suspend(() => (available ? Effect.map(read(), describe) : Effect.fail(new DisabledError()))),
      update: (input) => lock.withPermit(update(input)),
      connection: Effect.suspend(() => (available ? read() : Effect.succeed<Stored>({ enabled: false }))).pipe(
        Effect.map(({ enabled, token, groupID }) =>
          enabled && token ? { token, ...(groupID && { groupID }) } : undefined,
        ),
      ),
      moveGroup: (groupID) => lock.withPermit(Effect.flatMap(read(), (stored) => write({ ...stored, groupID }))),
      report,
      changed,
    })
  }),
)

export const node = makeGlobalNode({
  service: Service,
  layer,
  deps: [App.node, Bus.node, CredentialKey.node, KV.node],
})
