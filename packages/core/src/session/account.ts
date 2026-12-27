export * as SessionAccount from "./account.js"

import type { Credential } from "@opencode/schema/credential"
import type { IntegrationID } from "@opencode/schema/integration-id"
import { makeGlobalNode } from "@opencode/util/effect/app-node"
import { and, eq } from "drizzle-orm"
import { Cause, Context, Effect, Layer, Schema } from "effect"
import { CredentialKey } from "../credential/key.js"
import { Database } from "../database/database.js"
import { ErrorSummary } from "../util/error-summary.js"
import type { SessionSchema } from "./schema.js"
import { SessionProxyTable, SessionTable } from "./sql.js"

/** What a session's model requests run on: its own settings, else those of its nearest ancestor that has them. */
export interface Selection {
  /** The saved account per integration; an integration without one uses its active account. */
  readonly credentials: Readonly<Record<IntegrationID, Credential.ID>>
  /** The proxy its model requests go through, ahead of the account's and the provider's own. */
  readonly proxy?: string
}

export interface Current extends Selection {
  /** The session's own account for the resolved model's provider, for hooks that would otherwise read the active one. */
  readonly credential?: Credential.Value
}

/**
 * The selection of the session a model request runs for. Model resolution, the provider plugins' session hooks and
 * tools read it; undefined outside a session, and for a session with nothing set.
 */
export const Current = Context.Reference<Current | undefined>("@opencode/SessionAccount/Current", {
  defaultValue: () => undefined,
})

/** The session's proxy is encrypted with a key this server doesn't have, so its requests must not go out without it. */
export class ProxyUnreadableError extends Schema.TaggedError<ProxyUnreadableError>()(
  "SessionAccount.ProxyUnreadableError",
  { sessionID: Schema.String },
) {
  override get message() {
    return "This session's proxy can't be decrypted on this server. Set it again or remove it."
  }
}

export interface Interface {
  /** What the session's model requests use, inherited settings included. */
  readonly get: (sessionID: SessionSchema.ID) => Effect.Effect<Selection, ProxyUnreadableError>
  /** The proxy set on the session itself. */
  readonly proxy: (sessionID: SessionSchema.ID) => Effect.Effect<string | undefined, ProxyUnreadableError>
  /** Sets the session's own proxy, or removes it with null. The caller checks the address. */
  readonly setProxy: (sessionID: SessionSchema.ID, proxy: string | null) => Effect.Effect<void>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/SessionAccount") {}

/** The selection as stored, with the proxy still sealed. The projector copies it to a fork, which has no parent. */
export const stored = Effect.fnUntraced(function* (db: Database.Interface["db"], sessionID: SessionSchema.ID) {
  let credentials: Record<IntegrationID, Credential.ID> = {}
  let proxy: { readonly sessionID: SessionSchema.ID; readonly value: string } | undefined
  const seen = new Set<SessionSchema.ID>()
  let id: SessionSchema.ID | null = sessionID
  while (id !== null && !seen.has(id)) {
    seen.add(id)
    const row: Row | undefined = yield* db
      .select({
        parentID: SessionTable.parent_id,
        credentials: SessionTable.credentials,
        proxy: SessionProxyTable.proxy,
      })
      .from(SessionTable)
      .leftJoin(SessionProxyTable, eq(SessionProxyTable.session_id, SessionTable.id))
      .where(eq(SessionTable.id, id))
      .get()
      .pipe(Effect.orDie)
    if (!row) break
    credentials = { ...row.credentials, ...credentials }
    if (proxy === undefined && row.proxy !== null) proxy = { sessionID: id, value: row.proxy }
    id = row.parentID
  }
  return { credentials, proxy }
})

interface Row {
  readonly parentID: SessionSchema.ID | null
  readonly credentials: Record<IntegrationID, Credential.ID> | null
  readonly proxy: string | null
}

// The same for every session, so a fork keeps a sealed proxy as it is.
const field = "session:proxy"

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const db = (yield* Database.Service).db
    const keys = yield* CredentialKey.Service
    const open = Effect.fnUntraced(function* (sessionID: SessionSchema.ID, value: string) {
      if (!CredentialKey.isSealed(value)) return value
      return (yield* keys.open(value, field)) ?? (yield* new ProxyUnreadableError({ sessionID }))
    })
    const seal = (proxy: string) => (keys.encrypt ? keys.seal(proxy, field) : Effect.succeed(proxy))

    // Encrypts the proxies saved before encryption was turned on; one that changes meanwhile keeps its change.
    if (keys.encrypt)
      yield* Effect.gen(function* () {
        const rows = yield* db.select().from(SessionProxyTable).all()
        yield* Effect.forEach(
          rows.filter((row) => !CredentialKey.isSealed(row.proxy)),
          (row) =>
            Effect.flatMap(seal(row.proxy), (proxy) =>
              db
                .update(SessionProxyTable)
                .set({ proxy })
                .where(and(eq(SessionProxyTable.session_id, row.session_id), eq(SessionProxyTable.proxy, row.proxy)))
                .run(),
            ),
          { discard: true },
        )
      }).pipe(
        Effect.catchCause((cause) =>
          Effect.logError("session proxy encryption failed", { errors: ErrorSummary.from(Cause.squash(cause)) }),
        ),
      )

    return Service.of({
      get: Effect.fn("SessionAccount.get")(function* (sessionID) {
        const found = yield* stored(db, sessionID)
        if (!found.proxy) return { credentials: found.credentials }
        return { credentials: found.credentials, proxy: yield* open(found.proxy.sessionID, found.proxy.value) }
      }),
      proxy: Effect.fn("SessionAccount.proxy")(function* (sessionID) {
        const row = yield* db
          .select({ proxy: SessionProxyTable.proxy })
          .from(SessionProxyTable)
          .where(eq(SessionProxyTable.session_id, sessionID))
          .get()
          .pipe(Effect.orDie)
        return row ? yield* open(sessionID, row.proxy) : undefined
      }),
      setProxy: Effect.fn("SessionAccount.setProxy")(function* (sessionID, proxy) {
        if (proxy === null) {
          yield* db
            .delete(SessionProxyTable)
            .where(eq(SessionProxyTable.session_id, sessionID))
            .run()
            .pipe(Effect.orDie)
          return
        }
        const value = yield* seal(proxy)
        yield* db
          .insert(SessionProxyTable)
          .values({ session_id: sessionID, proxy: value })
          .onConflictDoUpdate({ target: SessionProxyTable.session_id, set: { proxy: value } })
          .run()
          .pipe(Effect.orDie)
      }),
    })
  }),
)

export const node = makeGlobalNode({ service: Service, layer, deps: [Database.node, CredentialKey.node] })
