import { Provider } from "@opencode/schema/provider"
import { Location } from "@opencode/schema/location"
import { Schema } from "effect"
import { HttpApiEndpoint, HttpApiGroup, HttpApiSchema, OpenApi } from "effect/http-api"
import { ConflictError, InvalidRequestError, ProviderNotFoundError, ServiceUnavailableError } from "../errors.js"
import { LocationQuery, locationQueryOpenApi } from "./location.js"

export const ProviderGroup = HttpApiGroup.make("server.provider")
  .add(
    HttpApiEndpoint.get("provider.list", "/api/provider", {
      query: LocationQuery,
      success: Location.response(Schema.Array(Provider.Info)),
      error: ServiceUnavailableError,
    })
      .annotateMerge(locationQueryOpenApi)
      .annotateMerge(
        OpenApi.annotations({
          identifier: "provider.list",
          summary: "List providers",
          description: "Retrieve active AI providers so clients can show provider availability and configuration.",
        }),
      ),
  )
  .add(
    HttpApiEndpoint.get("provider.get", "/api/provider/:providerID", {
      params: { providerID: Provider.ID },
      query: LocationQuery,
      success: Location.response(Provider.Info),
      error: [ProviderNotFoundError, ServiceUnavailableError],
    })
      .annotateMerge(locationQueryOpenApi)
      .annotateMerge(
        OpenApi.annotations({
          identifier: "provider.get",
          summary: "Get provider",
          description: "Retrieve a single AI provider so clients can inspect its availability and endpoint settings.",
        }),
      ),
  )
  .add(
    HttpApiEndpoint.post("provider.custom.create", "/api/experimental/provider/custom", {
      query: LocationQuery,
      payload: Provider.Custom,
      success: HttpApiSchema.NoContent,
      error: [InvalidRequestError, ConflictError],
    })
      .annotateMerge(locationQueryOpenApi)
      .annotateMerge(
        OpenApi.annotations({
          identifier: "experimental.provider.custom.create",
          summary: "Create custom provider",
          description:
            "Add an OpenAI- or Anthropic-compatible provider to the global configuration and store its API key as a credential. Experimental: may change without compatibility guarantees.",
        }),
      ),
  )
  .add(
    HttpApiEndpoint.get("provider.custom.list", "/api/experimental/provider/custom", {
      query: LocationQuery,
      success: Schema.Struct({ data: Schema.Array(Provider.CustomInfo) }),
      error: InvalidRequestError,
    })
      .annotateMerge(locationQueryOpenApi)
      .annotateMerge(
        OpenApi.annotations({
          identifier: "experimental.provider.custom.list",
          summary: "List custom providers",
          description:
            "List the OpenAI- and Anthropic-compatible providers of the global configuration that can be edited, without their API keys. Experimental: may change without compatibility guarantees.",
        }),
      ),
  )
  .add(
    HttpApiEndpoint.put("provider.custom.update", "/api/experimental/provider/custom/:providerID", {
      params: { providerID: Provider.ID },
      query: LocationQuery,
      payload: Provider.CustomUpdate,
      success: HttpApiSchema.NoContent,
      error: [InvalidRequestError, ProviderNotFoundError],
    })
      .annotateMerge(locationQueryOpenApi)
      .annotateMerge(
        OpenApi.annotations({
          identifier: "experimental.provider.custom.update",
          summary: "Update custom provider",
          description:
            "Replace a custom provider's settings and models in the global configuration, keeping any other settings written there by hand. An API key replaces the one in use. Experimental: may change without compatibility guarantees.",
        }),
      ),
  )
  .add(
    HttpApiEndpoint.delete("provider.custom.remove", "/api/experimental/provider/custom/:providerID", {
      params: { providerID: Provider.ID },
      query: LocationQuery,
      success: HttpApiSchema.NoContent,
      error: [InvalidRequestError, ProviderNotFoundError],
    })
      .annotateMerge(locationQueryOpenApi)
      .annotateMerge(
        OpenApi.annotations({
          identifier: "experimental.provider.custom.remove",
          summary: "Remove custom provider",
          description:
            "Remove a custom provider from the global configuration, with its proxy and its stored credentials. Experimental: may change without compatibility guarantees.",
        }),
      ),
  )
  .add(
    HttpApiEndpoint.get("provider.proxy.list", "/api/experimental/provider/proxy", {
      query: LocationQuery,
      success: Schema.Struct({ data: Schema.Record(Schema.String, Schema.String) }),
    })
      .annotateMerge(locationQueryOpenApi)
      .annotateMerge(
        OpenApi.annotations({
          identifier: "experimental.provider.proxy.list",
          summary: "List provider proxies",
          description:
            "The proxy each provider's requests go through, by provider ID, for the providers that have their own. Experimental: may change without compatibility guarantees.",
        }),
      ),
  )
  .add(
    HttpApiEndpoint.put("provider.proxy.update", "/api/experimental/provider/proxy/:providerID", {
      params: { providerID: Provider.ID },
      query: LocationQuery,
      payload: Schema.Struct({ proxy: Schema.NullOr(Schema.String) }),
      success: HttpApiSchema.NoContent,
      error: InvalidRequestError,
    })
      .annotateMerge(locationQueryOpenApi)
      .annotateMerge(
        OpenApi.annotations({
          identifier: "experimental.provider.proxy.update",
          summary: "Set provider proxy",
          description:
            "Set the HTTP or HTTPS proxy of one provider's requests in the global configuration. `null` removes it, so they take the server's own route. An account's own proxy still comes first. Experimental: may change without compatibility guarantees.",
        }),
      ),
  )
  .annotateMerge(
    OpenApi.annotations({
      title: "provider",
      description: "Experimental provider routes.",
    }),
  )
