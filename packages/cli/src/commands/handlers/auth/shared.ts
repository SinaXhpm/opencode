import { password } from "@clack/prompts"
import { Effect } from "effect"
import { OpenCode, type IntegrationInfo, type IntegrationMethod, type OpenCodeClient } from "@opencode/client"
import { Service } from "@opencode/client/effect/service"
import { ServerConnection } from "../../../services/server-connection"
import { waitForPlugins } from "../../../services/plugin-startup"
import { prompt } from "../../../ui/prompt"

export const location = { directory: process.cwd() }

export const createClient = Effect.fn("cli.auth.client")(function* (input: ServerConnection.Args = {}) {
  const server = yield* ServerConnection.resolve(input)
  return OpenCode.make({ baseUrl: server.endpoint.url, headers: Service.headers(server.endpoint) })
})

export function request<A>(run: (signal: AbortSignal) => Promise<A>) {
  return Effect.tryPromise({ try: run, catch: (cause) => cause })
}

export const loadIntegrations = Effect.fn("cli.auth.integrations")(function* (client: OpenCodeClient) {
  yield* waitForPlugins(client, location.directory)
  return yield* request((signal) => client.integration.list({ location }, { signal })).pipe(
    Effect.map((response) =>
      response.data.toSorted((a, b) => Number(b.id === "opencode-go") - Number(a.id === "opencode-go")),
    ),
  )
})

export const resolveIntegration = Effect.fn("cli.auth.resolve-integration")(function* (
  integrations: IntegrationInfo[],
  target: string,
) {
  const normalized = target.replace(/\/+$/, "")
  const byID = integrations.find((integration) => integration.id === normalized)
  if (byID) return byID
  const matches = integrations.filter((integration) => integration.name.toLowerCase() === normalized.toLowerCase())
  if (matches.length === 1) return matches[0]
  if (matches.length > 1) {
    return yield* Effect.fail(
      new Error(
        `Integration name "${target}" is ambiguous: ${matches.map((integration) => integration.id).join(", ")}`,
      ),
    )
  }
  return yield* Effect.fail(new Error(`Integration not found: ${target}`))
})

export type ConnectMethod = Exclude<IntegrationMethod, { type: "env" }>

export function connectMethods(integration: IntegrationInfo) {
  return integration.methods
    .filter((method): method is ConnectMethod => method.type !== "env")
    .toSorted((a, b) => Number(a.type === "key") - Number(b.type === "key"))
}

export const resolveMethod = Effect.fn("cli.auth.resolve-method")(function* (methods: ConnectMethod[], target: string) {
  const normalized = target.toLowerCase()
  const matches = methods.filter((method) => {
    if (method.type === "key") return normalized === "key" || method.label?.toLowerCase() === normalized
    return method.id === target || method.label.toLowerCase() === normalized
  })
  if (matches.length === 1) return matches[0]
  if (matches.length > 1) return yield* Effect.fail(new Error(`Authentication method "${target}" is ambiguous`))
  const available = methods.map((method) => (method.type === "key" ? "key" : method.id)).join(", ")
  return yield* Effect.fail(
    new Error(`Authentication method not found: ${target}${available ? `. Available: ${available}` : ""}`),
  )
})

/**
 * The password of an encrypted `auth export`: `OPENCODE_EXPORT_PASSWORD`, or typed on the terminal, twice when choosing
 * one. Prompts go to stderr, since stdout may carry the export.
 */
export const exportPassword = Effect.fn("cli.auth.export-password")(function* (input: { readonly choose: boolean }) {
  const valid = (value: string | undefined) =>
    !value ? "Required" : input.choose && value.length < 8 ? "Use at least 8 characters" : undefined
  const supplied = process.env.OPENCODE_EXPORT_PASSWORD
  if (supplied !== undefined) {
    const invalid = valid(supplied)
    if (invalid) return yield* Effect.fail(new Error(`OPENCODE_EXPORT_PASSWORD: ${invalid}`))
    return supplied
  }
  if (!process.stdin.isTTY || !process.stderr.isTTY)
    return yield* Effect.fail(new Error("Set OPENCODE_EXPORT_PASSWORD, or run in a terminal to type the password"))
  const ask = (message: string) =>
    prompt<string>((signal) => password({ message, output: process.stderr, signal, validate: valid }))
  const first = yield* ask(input.choose ? "Choose a password for the export" : "Password of the export")
  if (!input.choose) return first
  if ((yield* ask("Type the password again")) !== first)
    return yield* Effect.fail(new Error("The passwords don't match"))
  return first
})
