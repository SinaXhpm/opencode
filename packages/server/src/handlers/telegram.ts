import { Effect } from "effect"
import { TelegramSettings } from "@opencode/core/telegram/settings"
import { ForbiddenError, InvalidRequestError } from "@opencode/protocol/errors"
import type { Telegram } from "@opencode/schema/telegram"

/** `telegram.*` in the `server.experimental` group. Requires the `telegram` flag. */
export const makeTelegram = Effect.gen(function* () {
  const settings = yield* TelegramSettings.Service
  const disabled = (error: TelegramSettings.DisabledError) => new ForbiddenError({ message: error.message })

  return {
    get: Effect.fn("TelegramHandler.get")(function* () {
      return { data: yield* settings.info.pipe(Effect.mapError(disabled)) }
    }),
    update: Effect.fn("TelegramHandler.update")(function* (payload: Telegram.Update) {
      return {
        data: yield* settings.update(payload).pipe(
          Effect.catchTags({
            "TelegramSettings.DisabledError": (error) => Effect.fail(disabled(error)),
            "TelegramSettings.InvalidError": (error) =>
              Effect.fail(new InvalidRequestError({ message: error.message, field: error.field })),
          }),
        ),
      }
    }),
  }
})
