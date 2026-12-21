import { describe, expect } from "bun:test"
import path from "path"
import { eq, sql } from "drizzle-orm"
import { Effect } from "effect"
import { Bus } from "@opencode/core/bus"
import { Credential } from "@opencode/core/credential"
import { CredentialKey } from "@opencode/core/credential/key"
import { CredentialTable } from "@opencode/core/credential/sql"
import { Database } from "@opencode/core/database/database"
import { Integration } from "@opencode/core/integration"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { tmpdirScoped } from "./fixture/tmpdir"
import { testEffect } from "./lib/effect"

const it = testEffect(LayerNode.compile(LayerNode.group([Bus.node])))

const keyA = new Uint8Array(32).fill(7)
const keyB = new Uint8Array(32).fill(9)
const integrationID = Integration.ID.make("openai")

/** Runs `body` against the database file, encrypting with `key`, or without a key at all. */
const session = <A, E>(
  file: string,
  key: Uint8Array | undefined,
  body: Effect.Effect<A, E, Credential.Service | Database.Service>,
) =>
  body.pipe(
    Effect.provide(
      LayerNode.compile(LayerNode.group([Credential.node, Database.node]), {
        replacements: [
          Database.node.replace(Database.configured({ path: file })),
          ...(key ? [CredentialKey.node.replace(CredentialKey.fixed(key))] : []),
        ],
      }),
    ),
    Effect.scoped,
  )

const raw = (id: Credential.ID) =>
  Effect.gen(function* () {
    const db = (yield* Database.Service).db
    return yield* db.select().from(CredentialTable).where(eq(CredentialTable.id, id)).get().pipe(Effect.orDie)
  })

describe("Credential encryption", () => {
  it.live("stores the value and proxy sealed and reads them back", () =>
    Effect.gen(function* () {
      const file = path.join((yield* tmpdirScoped()).path, "opencode.db")
      const value = Credential.Key.make({ type: "key", key: "sk-secret", metadata: { email: "a@example.com" } })
      const { created, row } = yield* session(
        file,
        keyA,
        Effect.gen(function* () {
          const credentials = yield* Credential.Service
          const created = yield* credentials.create({ integrationID, value, proxy: "http://user:pw@127.0.0.1:8080" })
          return { created, row: yield* raw(created.id) }
        }),
      )
      // An older release sees a signed-out key, and nothing in the row reveals the secret, metadata or proxy.
      expect(row?.value).toEqual({ type: "key", key: "" })
      expect(row?.secret).toStartWith("ocenc1:")
      expect(row?.proxy).toStartWith("ocenc1:")
      expect(JSON.stringify(row)).not.toContain("sk-secret")
      expect(JSON.stringify(row)).not.toContain("a@example.com")
      expect(JSON.stringify(row)).not.toContain("user:pw")

      const after = yield* session(
        file,
        keyA,
        Effect.gen(function* () {
          const credentials = yield* Credential.Service
          const read = yield* credentials.get(created.id)
          yield* credentials.update(created.id, {
            value: Credential.Key.make({ type: "key", key: "sk-rotated" }),
            proxy: "https://proxy.example:3128",
          })
          return { read, updated: yield* credentials.get(created.id), row: yield* raw(created.id) }
        }),
      )
      expect(after.read).toEqual(expect.objectContaining({ value, proxy: "http://user:pw@127.0.0.1:8080" }))
      expect(after.updated).toEqual(
        expect.objectContaining({ value: { type: "key", key: "sk-rotated" }, proxy: "https://proxy.example:3128" }),
      )
      expect(JSON.stringify(after.row)).not.toContain("sk-rotated")
    }),
  )

  it.live("encrypts credentials stored before encryption, and those an older release wrote again", () =>
    Effect.gen(function* () {
      const file = path.join((yield* tmpdirScoped()).path, "opencode.db")
      const oauth = Credential.OAuth.make({
        type: "oauth",
        methodID: Integration.MethodID.make("oauth"),
        access: "access-1",
        refresh: "refresh-1",
        expires: 100,
      })
      const created = yield* session(
        file,
        undefined,
        Effect.flatMap(Credential.Service, (credentials) =>
          credentials.create({ integrationID, value: oauth, proxy: "http://127.0.0.1:8080" }),
        ),
      )
      const encrypted = yield* session(
        file,
        keyA,
        Effect.gen(function* () {
          const credentials = yield* Credential.Service
          return { row: yield* raw(created.id), read: yield* credentials.get(created.id) }
        }),
      )
      expect(encrypted.row?.value).toEqual({
        type: "oauth",
        methodID: oauth.methodID,
        refresh: "",
        access: "",
        expires: 0,
      })
      expect(encrypted.row?.secret).toStartWith("ocenc1:")
      expect(encrypted.row?.proxy).toStartWith("ocenc1:")
      expect(encrypted.read).toEqual(expect.objectContaining({ value: oauth, proxy: "http://127.0.0.1:8080" }))

      // An older release knows nothing of `secret` and stores a new sign-in in `value` alone.
      const renewed = { ...oauth, access: "access-2", refresh: "refresh-2" }
      yield* session(
        file,
        undefined,
        Effect.flatMap(Database.Service, (database) =>
          database.db.run(
            sql`UPDATE credential SET value = ${JSON.stringify(renewed)}, time_updated = 1 WHERE id = ${created.id}`,
          ),
        ),
      )
      const reread = yield* session(
        file,
        keyA,
        Effect.gen(function* () {
          const credentials = yield* Credential.Service
          return { read: yield* credentials.get(created.id), row: yield* raw(created.id) }
        }),
      )
      expect(reread.read?.value).toEqual(renewed)
      expect(JSON.stringify(reread.row)).not.toContain("access-2")
    }),
  )

  it.live("reads an account sealed with another key as signed out, and leaves it sealed", () =>
    Effect.gen(function* () {
      const file = path.join((yield* tmpdirScoped()).path, "opencode.db")
      const created = yield* session(
        file,
        keyA,
        Effect.flatMap(Credential.Service, (credentials) =>
          credentials.create({ integrationID, value: Credential.Key.make({ type: "key", key: "sk-secret" }) }),
        ),
      )
      const before = yield* session(file, keyA, raw(created.id))
      const other = yield* session(
        file,
        keyB,
        Effect.gen(function* () {
          const credentials = yield* Credential.Service
          return { read: yield* credentials.get(created.id), row: yield* raw(created.id) }
        }),
      )
      expect(other.read?.value).toEqual({ type: "key", key: "" })
      expect(other.row?.secret).toBe(before?.secret ?? "")
      expect((yield* session(file, keyA, Effect.flatMap(Credential.Service, (c) => c.get(created.id))))?.value).toEqual(
        { type: "key", key: "sk-secret" },
      )
    }),
  )
})
