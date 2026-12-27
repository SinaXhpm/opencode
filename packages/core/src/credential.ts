export * as Credential from "./credential.js"

import { and, asc, desc, eq, type SQL } from "drizzle-orm"
import { Cause, Clock, Context, Duration, Effect, Fiber, Layer, Schema } from "effect"
import { Credential } from "@opencode/schema/credential"
import { CredentialLegacy } from "@opencode/schema/credential-legacy"
import { Integration } from "@opencode/schema/integration"
import { Database } from "./database/database.js"
import { Bus } from "./bus.js"
import { makeGlobalNode } from "@opencode/util/effect/app-node"
import { LayerNodePlatform } from "@opencode/util/effect/app-node-platform"
import { EffectFlock } from "@opencode/util/effect-flock"
import { CredentialTable } from "./credential/sql.js"
import { CredentialKey } from "./credential/key.js"
import { ErrorSummary } from "./util/error-summary.js"

export const ID = Credential.ID
export type ID = Credential.ID

export const OAuth = Credential.OAuth
export type OAuth = Credential.OAuth

export const Key = Credential.Key
export type Key = Credential.Key

export const External = Credential.External
export type External = Credential.External

export const Value = Credential.Value
export type Value = Credential.Value

export const Event = Credential.Event

/** Whether an access token is due for a refresh. `expires` 0 means the issuer gave no lifetime. */
export const expiring = (value: OAuth, now: number, margin: Duration.Input = Duration.minutes(5)) =>
  value.expires !== 0 && value.expires <= now + Duration.toMillis(margin)

/**
 * The credential a refused refresh leaves: still selected, so no other account takes over, but unusable until a new
 * sign-in replaces it.
 */
export const invalidated = (credential: OAuth): OAuth => ({
  ...credential,
  access: "",
  refresh: "",
  expires: 0,
  metadata: { ...credential.metadata, rejected: true },
})

/** Whether a refused refresh left this credential unusable; see {@link invalidated}. */
export const isInvalidated = (value: Value) => value.type === "oauth" && value.metadata?.rejected === true

export class Info extends Schema.Class<Info>("Credential.Info")({
  id: ID,
  integrationID: Integration.ID,
  label: Schema.String,
  value: Value,
  /** The HTTP or HTTPS proxy the account's own requests go through, instead of the server's. */
  proxy: Schema.optionalKey(Schema.String),
}) {}

/**
 * The proxy of the account whose requests run inside it: its sign-in, token renewal or revocation. The shared HTTP
 * client sends through it; a provider calling `fetch` itself reads it and passes it on.
 */
export const CurrentProxy = LayerNodePlatform.CurrentProxy

/**
 * `init` for a request to `url` through the proxy of the account it runs for, for a provider that calls `fetch`
 * itself. Fails when the request would go around the proxy.
 */
export const requestInit = Effect.fnUntraced(function* (url: string | URL, init: RequestInit) {
  const proxy = yield* CurrentProxy
  if (proxy === undefined) return init
  const proxied = LayerNodePlatform.withProxy(init, proxy, url)
  if ("refused" in proxied) return yield* Effect.fail(new Error(proxied.refused))
  return proxied.init
})

/**
 * The integrations whose every request for an account goes through its proxy: sign-in, renewal and revocation, model
 * calls, and the lookups and helpers their plugins send with its token. Others send some requests on the server's
 * own route (model lists, web search, MCP sessions, voice), and a proxy that covers only some of an account's requests
 * would leak the rest, so they can't take one. Add one only after checking every request its plugin makes.
 */
export const proxyIntegrations: ReadonlySet<string> = new Set(["openai", "anthropic", "claude-agent", "github-copilot"])

/**
 * Why `proxy` can't carry the requests of an account of `integrationID`, if it can't: the integration must be one of
 * `proxyIntegrations`, and the proxy an `http://` or `https://` URL of a host, since the server's HTTP stack has no
 * SOCKS support.
 */
export function proxyError(integrationID: string, proxy: string) {
  if (!proxyIntegrations.has(integrationID))
    return `${integrationID} sends some of an account's requests outside its proxy, so its accounts can't use one`
  return proxyURLError(proxy)
}

/** Why `proxy` isn't an address the server's HTTP stack can send through, if it isn't. */
export function proxyURLError(proxy: string) {
  const url = URL.parse(proxy)
  if (!url) return `Not a proxy URL: ${proxy}`
  if (url.protocol !== "http:" && url.protocol !== "https:")
    return `Only HTTP and HTTPS proxies are supported, not ${url.protocol.slice(0, -1)}`
  if (!url.hostname) return `The proxy URL names no host: ${proxy}`
  if ((url.pathname !== "/" && url.pathname !== "") || url.search || url.hash)
    return `A proxy URL is a host and port only: ${proxy}`
  return undefined
}

export interface Interface {
  /** Returns every stored credential. */
  readonly all: () => Effect.Effect<Info[]>
  /** Returns stored credentials belonging to one integration. */
  readonly list: (integrationID: Integration.ID) => Effect.Effect<Info[]>
  /** Returns one stored credential by ID. */
  readonly get: (id: ID) => Effect.Effect<Info | undefined>
  /**
   * Refreshes a stored OAuth credential and saves the result. Every process and Location sharing the database
   * refreshes a credential one at a time, and concurrent callers share the running refresh, including its
   * failure. The row is read again under the lock: if `stale` is false, another caller already refreshed it and
   * that row is returned. If the row changes while `refresh` runs, the stored row wins. Resolves undefined when
   * the credential is gone.
   */
  readonly refresh: (
    id: ID,
    input: {
      readonly stale: (current: OAuth, now: number) => boolean
      readonly refresh: (current: OAuth) => Effect.Effect<OAuth, unknown>
    },
  ) => Effect.Effect<OAuth | undefined, unknown>
  /**
   * Creates a credential for an integration and returns the new record. The new credential becomes the
   * integration's selection unless `activate` is false and the integration already has a credential.
   */
  readonly create: (input: {
    readonly id?: ID
    readonly integrationID: Integration.ID
    readonly value: Value
    readonly label?: string
    readonly activate?: boolean
    readonly proxy?: string
  }) => Effect.Effect<Info>
  /** Selects a stored credential for its integration. */
  readonly activate: (id: ID) => Effect.Effect<void>
  /** Updates the label, secret value or proxy of a stored credential; a `null` proxy removes it. */
  readonly update: (
    id: ID,
    updates: Partial<Pick<Info, "label" | "value">> & { readonly proxy?: string | null },
  ) => Effect.Effect<void>
  /** Removes a stored credential. */
  readonly remove: (id: ID) => Effect.Effect<void>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/Credential") {}

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const db = (yield* Database.Service).db
    const bus = yield* Bus.Service
    const flock = yield* EffectFlock.Service
    const keys = yield* CredentialKey.Service
    const scope = yield* Effect.scope
    const pending = new Map<ID, Fiber.Fiber<OAuth | undefined, unknown>>()
    // Rows written before v2.1 may carry the old key credential shape.
    const decode = Schema.decodeUnknownSync(CredentialLegacy.Value)
    const decodeSealed = Schema.decodeUnknownSync(Schema.fromJsonString(CredentialLegacy.Value))
    const unreadable = new Set<ID>()
    const stored = Effect.fnUntraced(function* (row: Row) {
      if (!row.integration_id) return
      const plain = decode(row.value)
      const value = row.secret && withoutSecrets(plain) ? yield* openValue(row.id, row.secret, plain) : plain
      const proxy =
        row.proxy && CredentialKey.isSealed(row.proxy) ? yield* keys.open(row.proxy, field(row.id, "proxy")) : row.proxy
      return new Info({
        id: row.id,
        integrationID: row.integration_id,
        label: row.label,
        value,
        ...(proxy ? { proxy } : {}),
      })
    })
    // Without the key that sealed it (the credential store was reset, or the database came from another machine) a
    // credential reads as the copy without secrets: signed out, until it is signed in again or removed.
    const openValue = (id: ID, secret: string, fallback: Value) =>
      Effect.flatMap(keys.open(secret, field(id, "value")), (plaintext) => {
        if (plaintext !== undefined) return Effect.succeed(decodeSealed(plaintext))
        if (unreadable.has(id)) return Effect.succeed(fallback)
        unreadable.add(id)
        return Effect.logWarning("credential unreadable", { credentialID: id, reason: "key_mismatch" }).pipe(
          Effect.as(fallback),
        )
      })
    // The columns that store a value: sealed, with a copy without secrets for older releases, while encrypting.
    const valueColumns = (id: ID, value: Value) =>
      keys.encrypt
        ? Effect.map(keys.seal(JSON.stringify(value), field(id, "value")), (secret) => ({
            value: secretless(value),
            secret,
          }))
        : Effect.succeed({ value, secret: null })
    const proxyColumn = (id: ID, proxy: string | null) =>
      proxy && keys.encrypt ? keys.seal(proxy, field(id, "proxy")) : Effect.succeed(proxy)
    const storedRows = (rows: ReadonlyArray<Row>) =>
      Effect.map(Effect.forEach(rows, stored), (credentials) =>
        credentials.filter((credential): credential is Info => credential !== undefined),
      )
    const rows = (where?: SQL) =>
      db
        .select()
        .from(CredentialTable)
        .where(where)
        .orderBy(asc(CredentialTable.active), asc(CredentialTable.time_created), asc(CredentialTable.id))
        .all()
        .pipe(Effect.orDie, Effect.flatMap(storedRows))
    type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0]
    const currentActive = (tx: Transaction, integrationID: Integration.ID) =>
      tx
        .select({ id: CredentialTable.id, active: CredentialTable.active })
        .from(CredentialTable)
        .where(eq(CredentialTable.integration_id, integrationID))
        .orderBy(desc(CredentialTable.active), desc(CredentialTable.time_created), desc(CredentialTable.id))
        .get()
    const deactivateAll = (tx: Transaction, integrationID: Integration.ID) =>
      tx.update(CredentialTable).set({ active: false }).where(eq(CredentialTable.integration_id, integrationID)).run()
    const switchActive = (tx: Transaction, integrationID: Integration.ID, id: ID) =>
      Effect.gen(function* () {
        yield* deactivateAll(tx, integrationID)
        yield* tx.update(CredentialTable).set({ active: true }).where(eq(CredentialTable.id, id)).run()
      })
    const logFailure =
      (message: string, fields: Record<string, unknown>) =>
      <A, E, R>(effect: Effect.Effect<A, E, R>) =>
        effect.pipe(
          Effect.onError((cause) =>
            Effect.logError(message, { ...fields, errors: ErrorSummary.from(Cause.squash(cause)) }),
          ),
          Effect.orDie,
        )

    const lock = (id: ID, operation: Effect.Effect<OAuth | undefined, unknown>) =>
      Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          const current = pending.get(id)
          if (current) return yield* restore(Fiber.join(current))
          // The global scope owns the operation, not the first Session or Location waiting for it.
          // The file lock extends this to other processes sharing the database.
          const fiber = yield* operation.pipe(
            flock.withLock(`credential-refresh:${id}`),
            Effect.ensuring(Effect.sync(() => pending.delete(id))),
            Effect.forkIn(scope),
          )
          pending.set(id, fiber)
          return yield* restore(Fiber.join(fiber))
        }),
      )

    const service: Interface = Service.of({
      refresh: Effect.fn("Credential.refresh")((id, input) =>
        lock(
          id,
          Effect.gen(function* () {
            const current = yield* service.get(id)
            if (current?.value.type !== "oauth") return undefined
            if (!input.stale(current.value, yield* Clock.currentTimeMillis)) {
              yield* Effect.logInfo("credential refresh skipped", { credentialID: id, reason: "already_refreshed" })
              return current.value
            }
            // The renewal runs under the credential's own proxy, not the context of whichever caller started it:
            // every caller joins this one, so a caller without the account's proxy would otherwise send it direct.
            // Without one it keeps the caller's, which is the provider's.
            const proxy = current.proxy ?? (yield* CurrentProxy)
            const value = yield* input
              .refresh(current.value)
              .pipe(Effect.provideService(CurrentProxy, proxy), Effect.timeout("30 seconds"))
            const latest = yield* service.get(id)
            if (latest?.value.type !== "oauth") return undefined
            if (latest.value.access !== current.value.access || latest.value.refresh !== current.value.refresh) {
              yield* Effect.logWarning("credential refresh discarded", {
                credentialID: id,
                reason: "changed_meanwhile",
              })
              return latest.value
            }
            yield* service.update(id, { value })
            // A routine renewal changes nothing clients show, but one that leaves no token, such as a refresh the
            // issuer refused, turns the connection into one that needs a new sign-in.
            if (!value.access && !value.refresh && (current.value.access || current.value.refresh))
              yield* bus.publish(
                Event.Updated,
                { integrationID: current.integrationID, credentialID: id },
                { global: true },
              )
            return value
          }),
        ),
      ),
      all: () => rows(),
      list: Effect.fn("Credential.list")((integrationID) => rows(eq(CredentialTable.integration_id, integrationID))),
      get: Effect.fn("Credential.get")(function* (id) {
        const row = yield* db.select().from(CredentialTable).where(eq(CredentialTable.id, id)).get().pipe(Effect.orDie)
        return row ? yield* stored(row) : undefined
      }),
      create: Effect.fn("Credential.create")(function* (input) {
        const credential = new Info({
          id: input.id ?? ID.create(),
          integrationID: input.integrationID,
          label: input.label ?? "default",
          value: input.value,
          ...(input.proxy ? { proxy: input.proxy } : {}),
        })
        const columns = yield* valueColumns(credential.id, credential.value)
        const proxy = yield* proxyColumn(credential.id, credential.proxy ?? null)
        const activated = yield* db
          .transaction((tx) =>
            Effect.gen(function* () {
              const current = yield* currentActive(tx, credential.integrationID)
              const activate = input.activate !== false || !current
              if (activate) yield* deactivateAll(tx, credential.integrationID)
              // Legacy rows have no active flag and the newest one is selected, so pin it before inserting a newer row.
              if (!activate && current && !current.active)
                yield* tx.update(CredentialTable).set({ active: true }).where(eq(CredentialTable.id, current.id)).run()
              yield* tx
                .insert(CredentialTable)
                .values({
                  id: credential.id,
                  integration_id: credential.integrationID,
                  label: credential.label,
                  ...columns,
                  active: activate,
                  proxy,
                })
                .run()
              return activate
            }),
          )
          .pipe(
            logFailure("credential create failed", {
              credentialID: credential.id,
              integrationID: credential.integrationID,
            }),
          )
        yield* Effect.logInfo("credential created", {
          credentialID: credential.id,
          integrationID: credential.integrationID,
          type: credential.value.type,
          active: activated,
        })
        yield* bus.publish(
          Event.Updated,
          { integrationID: credential.integrationID, credentialID: credential.id },
          { global: true },
        )
        if (activated)
          yield* bus.publish(
            Event.Switched,
            { integrationID: credential.integrationID, credentialID: credential.id },
            { global: true },
          )
        return credential
      }),
      activate: Effect.fn("Credential.activate")(function* (id) {
        const integrationID = yield* db
          .transaction((tx) =>
            Effect.gen(function* () {
              const credential = yield* tx.select().from(CredentialTable).where(eq(CredentialTable.id, id)).get()
              if (!credential?.integration_id) return
              const active = yield* currentActive(tx, credential.integration_id)
              if (active?.id === id) return
              yield* switchActive(tx, credential.integration_id, id)
              return credential.integration_id
            }),
          )
          .pipe(logFailure("credential activate failed", { credentialID: id }))
        if (integrationID) {
          yield* Effect.logInfo("credential activated", { integrationID, credentialID: id })
          yield* bus.publish(Event.Switched, { integrationID, credentialID: id }, { global: true })
        }
      }),
      update: Effect.fn("Credential.update")(function* (id, updates) {
        if (updates.label === undefined && updates.value === undefined && updates.proxy === undefined) return
        const row = yield* db
          .select()
          .from(CredentialTable)
          .where(eq(CredentialTable.id, id))
          .get()
          .pipe(logFailure("credential update lookup failed", { credentialID: id }))
        const credential = row ? yield* stored(row) : undefined
        if (!credential) {
          yield* Effect.logWarning("credential update skipped", { credentialID: id, reason: "credential_missing" })
          return
        }
        const proxyChanged = updates.proxy !== undefined && (updates.proxy ?? undefined) !== credential.proxy
        if ((updates.label ?? credential.label) === credential.label && updates.value === undefined && !proxyChanged)
          return
        const columns = updates.value === undefined ? {} : yield* valueColumns(id, updates.value)
        const proxy = proxyChanged ? { proxy: yield* proxyColumn(id, updates.proxy ?? null) } : {}
        const updated = yield* db
          .update(CredentialTable)
          .set({ label: updates.label, ...columns, ...proxy })
          .where(eq(CredentialTable.id, id))
          .returning({ id: CredentialTable.id })
          .get()
          .pipe(logFailure("credential update failed", { credentialID: id, integrationID: credential.integrationID }))
        if (!updated) {
          yield* Effect.logWarning("credential update skipped", { credentialID: id, reason: "credential_removed" })
          return
        }
        yield* Effect.logInfo("credential updated", {
          credentialID: id,
          integrationID: credential.integrationID,
          valueChanged: updates.value !== undefined,
          labelChanged: updates.label !== undefined && updates.label !== credential.label,
          proxyChanged,
        })
        if ((updates.label !== undefined && updates.label !== credential.label) || proxyChanged)
          yield* bus.publish(
            Event.Updated,
            { integrationID: credential.integrationID, credentialID: id },
            { global: true },
          )
        // A new API key can reach other models or another workspace, so what loaded with the old one loads again, as
        // it does for another account. A renewed sign-in is the same account and changes nothing.
        if (
          updates.value?.type === "key" &&
          (credential.value.type !== "key" || credential.value.key !== updates.value.key) &&
          (yield* rows(eq(CredentialTable.integration_id, credential.integrationID))).at(-1)?.id === id
        )
          yield* bus.publish(
            Event.Switched,
            { integrationID: credential.integrationID, credentialID: id },
            { global: true },
          )
      }),
      remove: Effect.fn("Credential.remove")(function* (id) {
        const removed = yield* db
          .transaction((tx) =>
            Effect.gen(function* () {
              const credential = yield* tx.select().from(CredentialTable).where(eq(CredentialTable.id, id)).get()
              if (!credential) return
              const active = credential.integration_id ? yield* currentActive(tx, credential.integration_id) : undefined
              yield* tx.delete(CredentialTable).where(eq(CredentialTable.id, id)).run()
              if (!credential.integration_id || active?.id !== id)
                return { switched: false as const, integrationID: credential.integration_id }
              const replacement = yield* tx
                .select({ id: CredentialTable.id })
                .from(CredentialTable)
                .where(eq(CredentialTable.integration_id, credential.integration_id))
                .orderBy(desc(CredentialTable.time_created), desc(CredentialTable.id))
                .get()
              if (replacement) yield* switchActive(tx, credential.integration_id, replacement.id)
              return {
                switched: true as const,
                integrationID: credential.integration_id,
                credentialID: replacement?.id ?? null,
              }
            }),
          )
          .pipe(logFailure("credential remove failed", { credentialID: id }))
        if (!removed) return
        yield* Effect.logInfo("credential removed", {
          credentialID: id,
          integrationID: removed.integrationID,
          active: removed.switched,
          ...(removed.switched ? { replacementID: removed.credentialID } : {}),
        })
        if (removed.integrationID)
          yield* bus.publish(
            Event.Updated,
            { integrationID: removed.integrationID, credentialID: id },
            { global: true },
          )
        if (removed.switched)
          yield* bus.publish(
            Event.Switched,
            { integrationID: removed.integrationID, credentialID: removed.credentialID },
            { global: true },
          )
      }),
    })
    /**
     * Encrypts the credentials stored before encryption was turned on, and those an older release signed in to again.
     * A row that changes meanwhile keeps its change and is encrypted at the next start.
     */
    const encryptStored = Effect.gen(function* () {
      const plain = (yield* db.select().from(CredentialTable).all().pipe(Effect.orDie)).filter(
        (row) =>
          !row.secret || !withoutSecrets(decode(row.value)) || (row.proxy && !CredentialKey.isSealed(row.proxy)),
      )
      const sealed = yield* Effect.forEach(plain, (row) =>
        Effect.gen(function* () {
          const credential = yield* stored(row)
          if (!credential) return 0
          const columns = yield* valueColumns(row.id, credential.value)
          const proxy = yield* proxyColumn(row.id, credential.proxy ?? null)
          const updated = yield* db
            .update(CredentialTable)
            .set({ ...columns, proxy })
            .where(and(eq(CredentialTable.id, row.id), eq(CredentialTable.time_updated, row.time_updated)))
            .returning({ id: CredentialTable.id })
            .get()
            .pipe(Effect.orDie)
          return updated ? 1 : 0
        }),
      )
      const count = sealed.reduce((total: number, item) => total + item, 0)
      if (count > 0) yield* Effect.logInfo("credentials encrypted", { count })
    })
    if (keys.encrypt)
      yield* encryptStored.pipe(
        Effect.catchCause((cause) =>
          Effect.logError("credential encryption failed", { errors: ErrorSummary.from(Cause.squash(cause)) }),
        ),
      )
    return service
  }),
)

type Row = typeof CredentialTable.$inferSelect

const field = (id: ID, name: "value" | "proxy") => `credential:${id}:${name}`

/**
 * What an older release reads in place of an encrypted value: the same kind of credential without its secrets or
 * metadata, which it shows as signed out instead of failing on a shape it can't decode.
 */
const secretless = (value: Value): Value => {
  if (value.type === "oauth") return { type: "oauth", methodID: value.methodID, refresh: "", access: "", expires: 0 }
  if (value.type === "key") return { type: "key", key: "" }
  return { type: "external", methodID: value.methodID }
}

/** Whether `value` is such a copy, as opposed to one an older release wrote with its secrets after signing in again. */
const withoutSecrets = (value: Value) => {
  if (value.metadata !== undefined) return false
  if (value.type === "oauth") return !value.access && !value.refresh && value.expires === 0
  if (value.type === "key") return !value.key
  return true
}

export const node = makeGlobalNode({
  service: Service,
  layer,
  deps: [Database.node, Bus.node, EffectFlock.node, CredentialKey.node],
})
