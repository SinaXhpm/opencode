export * as CredentialKey from "./key.js"

import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto"
import { mkdir, readFile, writeFile } from "node:fs/promises"
import path from "node:path"
import { Context, Duration, Effect, Layer, Schema } from "effect"
import { makeGlobalNode } from "@opencode/util/effect/app-node"
import { EffectFlock } from "@opencode/util/effect-flock"
import { Global } from "@opencode/util/global"
import { keystore } from "#credential-keystore"
import { App } from "../app.js"
import { FlagResolve } from "../flag/resolve.js"

export const Options = Schema.Struct({
  /**
   * Encrypt saved credentials with a key kept in the operating system's credential store (Windows Credential Manager,
   * the macOS Keychain or the Linux Secret Service), or in a key file in the data directory where there is none.
   * Without it nothing is encrypted, and credentials that were can't be read.
   */
  keystore: Schema.optional(Schema.Boolean),
})
export type Options = typeof Options.Type

export interface Interface {
  /** Whether credentials are encrypted as they are written; encrypted ones stay readable either way. */
  readonly encrypt: boolean
  /** Encrypts `plaintext` for one field of one credential, named by `context`. */
  readonly seal: (plaintext: string, context: string) => Effect.Effect<string>
  /** Decrypts what `seal` wrote for the same `context`, or undefined when no available key opens it. */
  readonly open: (sealed: string, context: string) => Effect.Effect<string | undefined>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/CredentialKey") {}

/** Marks a sealed field: AES-256-GCM, base64 of nonce, ciphertext and tag. Proxy URLs and JSON never start with it. */
const prefix = "ocenc1:"
const keystoreService = "opencode"
const keystoreName = "credential-key"

export const isSealed = (value: string) => value.startsWith(prefix)

/** A server that keeps no key: nothing is encrypted and encrypted credentials can't be read. */
const none = Service.of({
  encrypt: false,
  seal: () => Effect.die(new Error("No credential key is configured")),
  open: () => Effect.succeed(undefined),
})

export function layer(options: Options = {}) {
  return Layer.effect(
    Service,
    Effect.gen(function* () {
      if (!options.keystore) return none
      const global = yield* Global.Service
      const flock = yield* EffectFlock.Service
      const app = yield* App.Service
      const encrypt = FlagResolve.resolve({
        entries: [],
        channel: app.channel,
        overrides: yield* FlagResolve.Overrides,
      }).credential_encryption.enabled
      // Loaded on first use, so a server that never touches a credential never asks the credential store.
      const keys = yield* Effect.cached(
        load(path.join(global.data, "credential.key")).pipe(flock.withLock("credential-key"), Effect.orDie),
      )
      return make({ encrypt, keys })
    }),
  )
}

/** Encrypts with `key`, held in memory by an embedder that keeps its own key. */
export function fixed(key: Uint8Array) {
  if (key.length !== 32) throw new Error("A credential key is 32 bytes")
  return Layer.succeed(Service, make({ encrypt: true, keys: Effect.succeed([Buffer.from(key)]) }))
}

export function configured(options?: Options) {
  return makeGlobalNode({
    service: Service,
    layer: layer(options),
    deps: [Global.node, EffectFlock.node, App.node],
  })
}

export const node = configured()

function make(input: { readonly encrypt: boolean; readonly keys: Effect.Effect<readonly Uint8Array[]> }) {
  return Service.of({
    encrypt: input.encrypt,
    seal: (plaintext, context) =>
      Effect.map(input.keys, (keys) => {
        const nonce = randomBytes(12)
        const cipher = createCipheriv("aes-256-gcm", keys[0]!, nonce)
        cipher.setAAD(Buffer.from(context, "utf8"))
        const sealed = Buffer.concat([nonce, cipher.update(plaintext, "utf8"), cipher.final(), cipher.getAuthTag()])
        return prefix + sealed.toString("base64")
      }),
    open: (sealed, context) =>
      Effect.map(input.keys, (keys) => {
        if (!isSealed(sealed)) return undefined
        const bytes = Buffer.from(sealed.slice(prefix.length), "base64")
        if (bytes.length < 28) return undefined
        return keys.map((key) => decrypt(key, bytes, context)).find((plaintext) => plaintext !== undefined)
      }),
  })
}

// GCM checks the tag in `final`, which throws when the key, the context or the bytes don't match.
function decrypt(key: Uint8Array, bytes: Buffer, context: string) {
  const decipher = createDecipheriv("aes-256-gcm", key, bytes.subarray(0, 12))
  decipher.setAAD(Buffer.from(context, "utf8"))
  decipher.setAuthTag(bytes.subarray(bytes.length - 16))
  try {
    return Buffer.concat([decipher.update(bytes.subarray(12, bytes.length - 16)), decipher.final()]).toString("utf8")
  } catch {
    return undefined
  }
}

/**
 * The keys that may have sealed a credential, the one to seal with first: the credential store's and a key file's.
 * Both exist only when the store was out of reach once (a locked Linux keyring) and a key file was made meanwhile, so
 * credentials sealed with either stay readable. A missing key is created in the store, or in the file when the store
 * isn't available. Runs under a cross-process lock so two servers never create different keys.
 */
const load = Effect.fnUntraced(function* (file: string) {
  const stored = yield* readKeystore
  const saved = yield* Effect.promise(() => readFile(file).catch(() => undefined)).pipe(
    Effect.map((bytes) => (bytes?.length === 32 ? bytes : undefined)),
  )
  const keys = [stored, saved].filter((key) => key !== undefined)
  if (keys.length > 0) return keys
  const created = randomBytes(32)
  if (yield* writeKeystore(created.toString("base64"))) return [created]
  yield* Effect.logWarning("credential key stored in a file: the operating system's credential store is unavailable")
  yield* Effect.promise(async () => {
    await mkdir(path.dirname(file), { recursive: true })
    await writeFile(file, created, { mode: 0o600, flag: "wx" })
  })
  return [created]
})

// A store that doesn't answer (a keyring waiting to be unlocked) counts as unavailable.
const readKeystore = Effect.gen(function* () {
  if (!keystore) return undefined
  const binding = keystore
  const stored = yield* Effect.tryPromise(() => binding.read(keystoreService, keystoreName)).pipe(
    Effect.timeout(Duration.seconds(10)),
    Effect.catch((error) =>
      Effect.logWarning("credential store unavailable", { error: String(error) }).pipe(Effect.as(null)),
    ),
  )
  const key = stored ? Buffer.from(stored, "base64") : undefined
  return key?.length === 32 ? key : undefined
})

const writeKeystore = (value: string) =>
  Effect.gen(function* () {
    if (!keystore) return false
    const binding = keystore
    return yield* Effect.tryPromise(() => binding.write(keystoreService, keystoreName, value)).pipe(
      Effect.timeout(Duration.seconds(10)),
      Effect.as(true),
      Effect.catch((error) =>
        Effect.logWarning("credential store unavailable", { error: String(error) }).pipe(Effect.as(false)),
      ),
    )
  })
