import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core"
import { Timestamps } from "../database/schema.sql.js"
import type { Credential } from "../credential.js"

export const CredentialTable = sqliteTable("credential", {
  id: text().$type<Credential.ID>().primaryKey(),
  integration_id: text().$type<Credential.Info["integrationID"]>(),
  label: text().notNull(),
  value: text({ mode: "json" }).$type<Credential.Value>().notNull(),
  connector_id: text(),
  method_id: text(),
  active: integer({ mode: "boolean" }),
  /** The HTTP or HTTPS proxy the account's own requests go through, instead of the server's. Sealed when encrypted. */
  proxy: text(),
  /**
   * The value, sealed with the machine's credential key, while `value` holds a copy without its secrets that older
   * releases read as a signed-out account. A `value` with secrets wins: an older release signed in again.
   */
  secret: text(),
  ...Timestamps,
})
