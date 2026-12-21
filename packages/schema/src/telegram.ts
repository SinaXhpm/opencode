export * as Telegram from "./telegram.js"

import { Schema } from "effect"
import { ephemeral, inventory } from "./event.js"
import { optional } from "./schema.js"

export const Status = Schema.Union([
  Schema.Struct({ type: Schema.tag("off") }),
  Schema.Struct({ type: Schema.tag("connecting") }),
  Schema.Struct({
    type: Schema.tag("connected"),
    bot: Schema.String.annotate({ description: "The bot's username, without the @" }),
    /** Unset until a group is chosen: the bot then only answers /id with the ID to enter. */
    group: Schema.String.pipe(optional).annotate({ description: "The group's title" }),
    topics: Schema.Boolean.annotate({ description: "Whether each chat gets its own topic in the group" }),
    limited: Schema.Boolean.annotate({
      description:
        "Whether Telegram only shows the bot commands and replies: it is neither an admin nor free of privacy mode",
    }),
  }),
  /** Another server on the same database is connected; Telegram allows one connection per bot. */
  Schema.Struct({ type: Schema.tag("standby") }),
  Schema.Struct({ type: Schema.tag("failed"), message: Schema.String }),
])
  .pipe(Schema.toTaggedUnion("type"))
  .annotate({ identifier: "Telegram.Status" })
export type Status = typeof Status.Type

export interface Info extends Schema.Schema.Type<typeof Info> {}
export const Info = Schema.Struct({
  enabled: Schema.Boolean,
  hasToken: Schema.Boolean.annotate({
    description: "Whether a bot token is saved. The token itself is never returned.",
  }),
  groupID: Schema.String.pipe(optional),
  status: Status,
}).annotate({ identifier: "Telegram.Info" })

export interface Update extends Schema.Schema.Type<typeof Update> {}
export const Update = Schema.Struct({
  enabled: Schema.Boolean.pipe(optional),
  token: Schema.NullOr(Schema.String)
    .pipe(optional)
    .annotate({ description: "The bot token from @BotFather; null removes the saved one" }),
  groupID: Schema.NullOr(Schema.String)
    .pipe(optional)
    .annotate({ description: "The numeric ID of the Telegram group; null removes the saved one" }),
}).annotate({ identifier: "Telegram.Update" })

const Updated = ephemeral({ type: "experimental.telegram.updated", schema: {} })
export const Event = { Updated, Definitions: inventory(Updated) }
