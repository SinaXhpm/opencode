import { Credential } from "@opencode/core/credential"
import { FileSystem } from "@opencode/core/filesystem"
import { Integration } from "@opencode/core/integration"
import { Location } from "@opencode/core/location"
import { LocationServiceMap } from "@opencode/core/location-service-map"
import { AbsolutePath } from "@opencode/core/schema"
import { ConflictError, InvalidRequestError } from "@opencode/protocol/errors"
import { Global } from "@opencode/util/global"
import { Effect } from "effect"
import { HttpApiBuilder, HttpApiSchema } from "effect/http-api"
import { Api } from "../api"
import { requireConnectable } from "./integration"

export const CredentialHandler = HttpApiBuilder.group(Api, "server.credential", (handlers) =>
  Effect.gen(function* () {
    const global = yield* Global.Service
    const locations = yield* LocationServiceMap.Service
    // Credentials are global, so `integration.connect` is read from the global config Location, which carries managed
    // policy, the Console document, and user config.
    const services = locations.get(Location.Ref.make({ directory: AbsolutePath.make(global.config) }))
    return handlers
      .handle(
        "credential.list",
        Effect.fnUntraced(function* () {
          const credential = yield* Credential.Service
          return { data: entries(yield* credential.all()) }
        }),
      )
      .handle(
        "credential.create",
        Effect.fnUntraced(function* (ctx) {
          yield* requireConnectable(ctx.payload.integrationID).pipe(
            Effect.provide(services),
            // The global config directory always exists.
            Effect.catchIf((error) => error instanceof FileSystem.DirectoryNotFoundError, Effect.die),
          )
          const proxy = ctx.payload.experimental?.proxy
          const invalid = proxy === undefined ? undefined : Credential.proxyError(ctx.payload.integrationID, proxy)
          if (invalid) return yield* new InvalidRequestError({ message: invalid, field: "experimental.proxy" })
          const credential = yield* Credential.Service
          if (ctx.payload.id && (yield* credential.get(ctx.payload.id)))
            return yield* new ConflictError({
              resource: ctx.payload.id,
              message: `Credential already exists: ${ctx.payload.id}`,
            })
          const created = yield* credential.create({ ...ctx.payload, proxy })
          const entry = entries(yield* credential.list(created.integrationID)).find((item) => item.id === created.id)
          return { data: entry ?? { ...created, active: false } }
        }),
      )
      .handle(
        "credential.update",
        Effect.fnUntraced(function* (ctx) {
          const credential = yield* Credential.Service
          const proxy = ctx.payload.experimental?.proxy
          const key = ctx.payload.experimental?.key
          // An unknown credential has nothing to change; the update below skips it.
          const current =
            typeof proxy === "string" || key !== undefined ? yield* credential.get(ctx.params.credentialID) : undefined
          const invalid =
            typeof proxy === "string" && current ? Credential.proxyError(current.integrationID, proxy) : undefined
          if (invalid) return yield* new InvalidRequestError({ message: invalid, field: "experimental.proxy" })
          if (key !== undefined && current && current.value.type !== "key")
            return yield* new InvalidRequestError({
              message: "This account is a sign-in, not an API key; sign in again to replace it",
              field: "experimental.key",
            })
          yield* credential.update(ctx.params.credentialID, {
            label: ctx.payload.label,
            proxy,
            ...(key !== undefined && current?.value.type === "key" ? { value: { ...current.value, key } } : {}),
          })
          return HttpApiSchema.NoContent.make()
        }),
      )
      .handle(
        "credential.activate",
        Effect.fnUntraced(function* (ctx) {
          const credential = yield* Credential.Service
          yield* credential.activate(ctx.params.credentialID)
          return HttpApiSchema.NoContent.make()
        }),
      )
      .handle(
        "credential.remove",
        Effect.fnUntraced(function* (ctx) {
          // Removal goes through Integration so a sign-in method can revoke the credential remotely first.
          // The global config directory always exists.
          const integrations = yield* Integration.Service.pipe(Effect.provide(services), Effect.orDie)
          yield* integrations.connection.remove(ctx.params.credentialID)
          return HttpApiSchema.NoContent.make()
        }),
      )
  }),
)

// Credential listings order each integration's selected credential last.
function entries(credentials: Credential.Info[]) {
  const selected = new Map(credentials.map((item) => [item.integrationID, item.id]))
  return credentials.map((item) => ({
    id: item.id,
    integrationID: item.integrationID,
    label: item.label,
    active: selected.get(item.integrationID) === item.id,
    value: item.value,
    ...(item.proxy ? { experimental: { proxy: item.proxy } } : {}),
  }))
}
