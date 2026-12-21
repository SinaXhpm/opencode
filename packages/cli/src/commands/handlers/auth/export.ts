import { writeFile } from "node:fs/promises"
import { EOL } from "node:os"
import { Effect, Option } from "effect"
import { Vault } from "@opencode/util/vault"
import { Commands } from "../../commands"
import { Runtime } from "../../../framework/runtime"
import { createClient, exportPassword, loadIntegrations, request, resolveIntegration } from "./shared"
import { errorMessage } from "../../../util/error"

export default Runtime.handler(
  Commands.commands.auth.commands.export,
  Effect.fn("cli.auth.export")(
    function* (input) {
      const output = Option.getOrUndefined(input.output)
      // Encrypted bytes on a terminal are noise, and Windows PowerShell 5 re-encodes what `>` redirects.
      if (!input.plain && !output && process.stdout.isTTY)
        return yield* Effect.fail(new Error("Pass --output <file>, as in: opencode auth export --output accounts.ocvault"))
      const password = input.plain ? undefined : yield* exportPassword({ choose: true })
      const client = yield* createClient()
      const target = Option.getOrUndefined(input.target)
      const integrationID = target ? (yield* resolveIntegration(yield* loadIntegrations(client), target)).id : undefined
      const credentials = (yield* request((signal) => client.credential.list({ signal }))).filter(
        (credential) => !integrationID || credential.integrationID === integrationID,
      )
      const json = JSON.stringify(credentials, null, 2) + EOL
      if (password === undefined && !output && process.stdout.isTTY)
        process.stderr.write(
          "Warning: the output contains secrets; redirect it to a file or pipe it to auth import" + EOL,
        )
      const data =
        password === undefined
          ? Buffer.from(json)
          : yield* Effect.promise(() => Vault.seal({ kind: "accounts", password, data: Buffer.from(json) }))
      if (output) yield* request(() => writeFile(output, data, { mode: 0o600 }))
      else process.stdout.write(data)
      process.stderr.write(
        `Exported ${credentials.length} ${credentials.length === 1 ? "credential" : "credentials"}` +
          (password === undefined ? " unencrypted" : ", encrypted") +
          EOL,
      )
    },
    Effect.catch((error) =>
      Effect.sync(() => {
        process.stderr.write((typeof error === "symbol" ? "Cancelled" : errorMessage(error)) + EOL)
        process.exitCode = 1
      }),
    ),
  ),
)
