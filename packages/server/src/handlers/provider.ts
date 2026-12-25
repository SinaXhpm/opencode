import { Config } from "@opencode/core/config"
import { Credential } from "@opencode/core/credential"
import { Integration } from "@opencode/core/integration"
import { ManagedPolicy } from "@opencode/core/managed-policy"
import { owned } from "@opencode/core/plugin/provider/discovery"
import { Provider } from "@opencode/core/provider"
import { ConflictError, InvalidRequestError, ProviderNotFoundError } from "@opencode/protocol/errors"
import type { ConfigProvider } from "@opencode/schema/config/provider"
import type { CustomModel } from "@opencode/schema/provider"
import { Effect } from "effect"
import { HttpApiBuilder, HttpApiSchema } from "effect/http-api"
import { Api } from "../api"
import { response } from "../location"
import { requireConnectable } from "./integration"

const DEFAULT_EFFORTS = ["low", "medium", "high"] as const

type EncodedModel = NonNullable<typeof ConfigProvider.Info.Encoded.models>[string]

function toModelConfig(model: CustomModel): EncodedModel {
  const limit =
    model.context !== undefined || model.output !== undefined
      ? {
          ...(model.context !== undefined ? { context: model.context } : {}),
          ...(model.output !== undefined ? { output: model.output } : {}),
        }
      : undefined
  const capabilities =
    model.tools !== undefined || model.images !== undefined || model.reasoning !== undefined
      ? {
          ...(model.tools !== undefined ? { tools: model.tools } : {}),
          ...(model.images !== undefined ? { input: model.images ? ["text", "image"] : ["text"] } : {}),
          ...(model.reasoning !== undefined
            ? {
                reasoning: model.reasoning
                  ? ({ supported: true, effort: [...DEFAULT_EFFORTS] } as const)
                  : ({ supported: false } as const),
              }
            : {}),
        }
      : undefined
  return {
    ...(model.name !== undefined ? { name: model.name } : {}),
    ...(limit !== undefined ? { limit } : {}),
    ...(capabilities !== undefined ? { capabilities } : {}),
  }
}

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
          yield* Effect.try({
            try: () => new Headers(input.headers),
            catch: (cause) =>
              new InvalidRequestError({ message: cause instanceof Error ? cause.message : "Invalid header" }),
          })
          const models = input.models ?? []
          if (input.discovery === undefined && models.length === 0)
            return yield* new InvalidRequestError({ message: "Enable discovery or add at least one model" })
          if (input.discovery !== undefined && owned.has(input.id))
            return yield* new InvalidRequestError({
              message: `Model discovery works differently for the provider ID ${input.id}, choose another ID`,
            })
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
          if (!config.provider) return yield* Effect.die(new Error("Config updates are unavailable"))
          const discovery =
            input.discovery !== undefined
              ? {
                  format: input.discovery.format,
                  ...(input.discovery.path !== undefined ? { path: input.discovery.path } : {}),
                }
              : undefined
          const credentials = yield* Credential.Service
          const save = config.provider(input.id, {
            name: input.name,
            package: input.package,
            settings: { baseURL: input.baseURL },
            ...(input.headers ? { headers: input.headers } : {}),
            ...(discovery !== undefined ? { discovery } : {}),
            ...(models.length > 0
              ? { models: Object.fromEntries(models.map((model) => [model.id, toModelConfig(model)])) }
              : {}),
          })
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
              Effect.mapError((error) => new InvalidRequestError({ message: error.message, kind: "config_write" })),
              Effect.onError(() => (credential ? credentials.remove(credential.id) : Effect.void)),
            )
          }).pipe(Effect.uninterruptible)
          return HttpApiSchema.NoContent.make()
        }),
      )
  }),
)
