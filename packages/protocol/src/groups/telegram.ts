import { Telegram } from "@opencode/schema/telegram"
import { Schema } from "effect"
import { HttpApiEndpoint, OpenApi } from "effect/http-api"
import { ForbiddenError, InvalidRequestError } from "../errors.js"

const EXPERIMENTAL = "Experimental: may change without compatibility guarantees."

const annotations = (identifier: string, summary: string, description: string) =>
  OpenApi.annotations({
    identifier: `experimental.telegram.${identifier}`,
    summary,
    description: `${description} ${EXPERIMENTAL}`,
    transform: (operation) => ({ ...operation, tags: ["experimental"] }),
  })

/** Lives in the `server.experimental` group (see `groups/experimental.ts`). */
export const TelegramEndpoints = [
  HttpApiEndpoint.get("telegram.get", "/api/experimental/telegram", {
    success: Schema.Struct({ data: Telegram.Info }),
    error: [ForbiddenError],
  }).annotateMerge(
    annotations(
      "get",
      "Get Telegram remote control",
      "Read the Telegram remote control settings and whether the bot is connected. Never returns the bot token.",
    ),
  ),
  HttpApiEndpoint.patch("telegram.update", "/api/experimental/telegram", {
    payload: Telegram.Update,
    success: Schema.Struct({ data: Telegram.Info }),
    error: [ForbiddenError, InvalidRequestError],
  }).annotateMerge(
    annotations(
      "update",
      "Update Telegram remote control",
      "Turn the Telegram remote control on or off, or change its bot token or group. The bot reconnects at once. Everyone in the group can send prompts and answer permission requests.",
    ),
  ),
] as const
