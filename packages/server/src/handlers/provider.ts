import { Config } from "@opencode/core/config"
import { Credential } from "@opencode/core/credential"
import { Integration } from "@opencode/core/integration"
import { ManagedPolicy } from "@opencode/core/managed-policy"
import { owned } from "@opencode/core/plugin/provider/discovery"
import { Provider } from "@opencode/core/provider"
import { ProviderProxy } from "@opencode/core/provider-proxy"
import { ConflictError, InvalidRequestError, ProviderNotFoundError } from "@opencode/protocol/errors"
import type { ConfigProvider } from "@opencode/schema/config/provider"
import { CustomInfo, type Custom, type CustomModel } from "@opencode/schema/provider"
import { Effect, Option, Schema } from "effect"
import { HttpApiBuilder, HttpApiSchema } from "effect/http-api"
import { Api } from "../api"
import { response } from "../location"
import { requireConnectable } from "./integration"

const DEFAULT_EFFORTS = ["low", "medium", "high"] as const

type EncodedProvider = typeof ConfigProvider.Info.Encoded
type EncodedModel = NonNullable<EncodedProvider["models"]>[string]

/** The model as config has it, over `written`: what the form doesn't show, such as its cost, stays as it was. */
function toModelConfig(model: CustomModel, written: EncodedModel = {}): EncodedModel {
  const { name: _name, limit: writtenLimit, capabilities: writtenCapabilities, ...rest } = written
  const { context: _context, output: _output, ...otherLimits } = writtenLimit ?? {}
  const { tools: _tools, input, reasoning, ...otherCapabilities } = writtenCapabilities ?? {}
  const limit = {
    ...otherLimits,
    ...(model.context !== undefined ? { context: model.context } : {}),
    ...(model.output !== undefined ? { output: model.output } : {}),
  }
  const capabilities = {
    ...otherCapabilities,
    ...(model.tools !== undefined ? { tools: model.tools } : {}),
    ...(model.images !== undefined
      ? { input: model.images === input?.includes("image") ? input : model.images ? ["text", "image"] : ["text"] }
      : {}),
    ...(model.reasoning !== undefined
      ? {
          reasoning:
            model.reasoning === reasoning?.supported
              ? reasoning
              : model.reasoning
                ? ({ supported: true, effort: [...DEFAULT_EFFORTS] } as const)
                : ({ supported: false } as const),
        }
      : {}),
  }
  return {
    ...rest,
    ...(model.name !== undefined ? { name: model.name } : {}),
    ...(Object.keys(limit).length > 0 ? { limit } : {}),
    ...(Object.keys(capabilities).length > 0 ? { capabilities } : {}),
  }
}

/** The provider as config has it, over `written` for one that is being edited. */
function toProviderConfig(input: Omit<Custom, "id" | "apiKey">, written: EncodedProvider = {}): EncodedProvider {
  const { headers: _headers, discovery: _discovery, models: writtenModels, ...rest } = written
  const models = input.models ?? []
  return {
    ...rest,
    name: input.name,
    package: input.package,
    settings: { ...written.settings, baseURL: input.baseURL },
    ...(input.headers && Object.keys(input.headers).length > 0 ? { headers: input.headers } : {}),
    ...(input.discovery !== undefined
      ? {
          discovery: {
            format: input.discovery.format,
            ...(input.discovery.path !== undefined ? { path: input.discovery.path } : {}),
          },
        }
      : {}),
    ...(models.length > 0
      ? { models: Object.fromEntries(models.map((model) => [model.id, toModelConfig(model, writtenModels?.[model.id])])) }
      : {}),
  }
}

// The type side, where a setting that isn't written may be undefined.
const decodeCustom = Schema.decodeUnknownOption(Schema.toType(CustomInfo))

/** What the form shows for a configured provider, or none when it can't: a catalog provider, or another package. */
function toCustom(id: string, written: EncodedProvider | undefined) {
  if (!written) return Option.none<CustomInfo>()
  return decodeCustom({
    id,
    name: written.name ?? id,
    package: written.package,
    baseURL: written.settings?.baseURL,
    headers: written.headers,
    discovery: written.discovery,
    models: Object.entries(written.models ?? {}).map(([id, model]) => ({
      id,
      name: model.name,
      context: model.limit?.context,
      output: model.limit?.output,
      tools: model.capabilities?.tools,
      images: model.capabilities?.input?.includes("image"),
      reasoning: model.capabilities?.reasoning?.supported,
    })),
  })
}

const requireValid = Effect.fnUntraced(function* (id: string, input: Omit<Custom, "id" | "apiKey">) {
  yield* Effect.try({
    try: () => new Headers(input.headers),
    catch: (cause) =>
      new InvalidRequestError({ message: cause instanceof Error ? cause.message : "Invalid header" }),
  })
  if (input.discovery === undefined && !input.models?.length)
    return yield* new InvalidRequestError({ message: "Enable discovery or add at least one model" })
  if (input.discovery !== undefined && owned.has(id))
    return yield* new InvalidRequestError({
      message: `Model discovery works differently for the provider ID ${id}, choose another ID`,
    })
})

const configWrite = (error: Error) => new InvalidRequestError({ message: error.message, kind: "config_write" })

/** Config's writers, which only a server reading config from files has. */
const requireWriters = Effect.fnUntraced(function* () {
  const config = yield* Config.Service
  if (!config.globalProviders || !config.provider || !config.providerProxy)
    return yield* Effect.die(new Error("Config updates are unavailable"))
  return { globalProviders: config.globalProviders, provider: config.provider, providerProxy: config.providerProxy }
})

const requireCustom = Effect.fnUntraced(function* (id: Provider.ID) {
  const writers = yield* requireWriters()
  const written = (yield* writers.globalProviders().pipe(Effect.mapError(configWrite)))[id]
  if (Option.isNone(toCustom(id, written)))
    return yield* new ProviderNotFoundError({ providerID: id, message: `Not a custom provider: ${id}` })
  return writers
})

export const ProviderHandler = HttpApiBuilder.group(Api, "server.provider", (handlers) =>
  Effect.gen(function* () {
    return handlers
      .handle(
        "provider.list",
        Effect.fnUntraced(function* () {
          const providers = yield* Provider.Service
          return yield* response(providers.available())
        }),
      )
      .handle(
        "provider.get",
        Effect.fnUntraced(function* (ctx) {
          const providers = yield* Provider.Service
          const provider = yield* providers.get(ctx.params.providerID)
          if (!provider)
            return yield* new ProviderNotFoundError({
              providerID: ctx.params.providerID,
              message: `Provider not found: ${ctx.params.providerID}`,
            })
          return yield* response(Effect.succeed(provider))
        }),
      )
      .handle(
        "provider.custom.create",
        Effect.fn(function* (ctx) {
          const input = ctx.payload
          yield* requireValid(input.id, input)
          const providers = yield* Provider.Service
          const integrations = yield* Integration.Service
          const config = yield* Config.Service
          const providerID = Provider.ID.make(input.id)
          const integrationID = Integration.ID.make(input.id)
          const entries = yield* config.entries()
          const configured = entries.some(
            (entry) =>
              entry.type === "document" &&
              entry.info.providers !== undefined &&
              Object.hasOwn(entry.info.providers, input.id),
          )
          // Only new IDs: reusing a catalog or configured ID would send its stored credentials to this endpoint.
          if (configured || (yield* providers.get(providerID)) || (yield* integrations.get(integrationID)))
            return yield* new ConflictError({ resource: input.id, message: `Provider already exists: ${input.id}` })
          yield* requireConnectable(integrationID)
          const denied = ManagedPolicy.match(ManagedPolicy.statements(entries), "provider.use", input.id)
          if (denied?.effect === "deny")
            return yield* new InvalidRequestError({
              message: `${denied.message}: provider ${input.id} is not allowed`,
              kind: "integration_policy",
            })
          const writers = yield* requireWriters()
          const credentials = yield* Credential.Service
          const save = writers.provider(input.id, () => toProviderConfig(input))
          // The key is stored first, and a client that gives up midway doesn't stop the rest: a provider written without
          // its key would make a retry fail as already existing.
          yield* Effect.gen(function* () {
            const credential = input.apiKey
              ? yield* credentials.create({
                  integrationID,
                  label: input.name,
                  value: { type: "key", key: input.apiKey },
                })
              : undefined
            yield* save.pipe(
              Effect.mapError(configWrite),
              Effect.onError(() => (credential ? credentials.remove(credential.id) : Effect.void)),
            )
          }).pipe(Effect.uninterruptible)
          return HttpApiSchema.NoContent.make()
        }),
      )
      .handle(
        "provider.custom.list",
        Effect.fnUntraced(function* () {
          const writers = yield* requireWriters()
          const written = yield* writers.globalProviders().pipe(Effect.mapError(configWrite))
          return { data: Object.entries(written).flatMap(([id, info]) => Option.toArray(toCustom(id, info))) }
        }),
      )
      .handle(
        "provider.custom.update",
        Effect.fn(function* (ctx) {
          const id = ctx.params.providerID
          const input = ctx.payload
          yield* requireValid(id, input)
          const writers = yield* requireCustom(id)
          const credentials = yield* Credential.Service
          yield* Effect.gen(function* () {
            yield* writers.provider(id, (written) => toProviderConfig(input, written)).pipe(Effect.mapError(configWrite))
            if (!input.apiKey) return
            const integrationID = Integration.ID.make(id)
            // The account in use is listed last.
            const current = (yield* credentials.list(integrationID)).at(-1)
            if (current?.value.type === "key")
              return yield* credentials.update(current.id, { value: { ...current.value, key: input.apiKey } })
            yield* credentials.create({
              integrationID,
              label: input.name,
              value: { type: "key", key: input.apiKey },
            })
          }).pipe(Effect.uninterruptible)
          return HttpApiSchema.NoContent.make()
        }),
      )
      .handle(
        "provider.custom.remove",
        Effect.fn(function* (ctx) {
          const id = ctx.params.providerID
          const writers = yield* requireCustom(id)
          const credentials = yield* Credential.Service
          yield* Effect.gen(function* () {
            yield* writers.provider(id, () => undefined).pipe(Effect.mapError(configWrite))
            yield* writers.providerProxy(id, undefined).pipe(Effect.mapError(configWrite))
            const saved = yield* credentials.list(Integration.ID.make(id))
            yield* Effect.forEach(saved, (credential) => credentials.remove(credential.id), { discard: true })
          }).pipe(Effect.uninterruptible)
          return HttpApiSchema.NoContent.make()
        }),
      )
      .handle(
        "provider.proxy.list",
        Effect.fnUntraced(function* () {
          const config = yield* Config.Service
          return { data: ProviderProxy.all(yield* config.entries()) }
        }),
      )
      .handle(
        "provider.proxy.update",
        Effect.fn(function* (ctx) {
          const proxy = ctx.payload.proxy?.trim() || undefined
          const invalid = proxy === undefined ? undefined : Credential.proxyURLError(proxy)
          if (invalid) return yield* new InvalidRequestError({ message: invalid, field: "proxy" })
          const writers = yield* requireWriters()
          yield* writers.providerProxy(ctx.params.providerID, proxy).pipe(Effect.mapError(configWrite))
          return HttpApiSchema.NoContent.make()
        }),
      )
  }),
)
