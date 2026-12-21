export * as TelegramApi from "./api.js"

import { Duration, Effect, Option, Schedule, Schema } from "effect"
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http"

const endpoint = "https://api.telegram.org"

/** How long Telegram holds a poll open while there is nothing new. */
const POLL_SECONDS = 50
/** The largest file `getFile` serves to a bot. */
export const MAX_FILE = 20 * 1024 * 1024

export class ApiError extends Schema.TaggedError<ApiError>()("Telegram.ApiError", {
  /** Telegram's error code, or 0 when it couldn't be reached. */
  code: Schema.Number,
  message: Schema.String,
  retryAfter: Schema.optional(Schema.Number),
}) {}

/** The network or Telegram itself is down, so the same request can work later. */
export const unreachable = (error: ApiError) => error.code === 0 || error.code >= 500

const Envelope = Schema.Struct({
  ok: Schema.Boolean,
  result: Schema.optional(Schema.Unknown),
  error_code: Schema.optional(Schema.Number),
  description: Schema.optional(Schema.String),
  parameters: Schema.optional(Schema.Struct({ retry_after: Schema.optional(Schema.Number) })),
})

const User = Schema.Struct({
  id: Schema.Number,
  is_bot: Schema.Boolean,
  first_name: Schema.String,
})

const Bot = Schema.Struct({
  id: Schema.Number,
  username: Schema.String,
  can_read_all_group_messages: Schema.optional(Schema.Boolean),
})

const Chat = Schema.Struct({
  id: Schema.Number,
  type: Schema.String,
  title: Schema.optional(Schema.String),
  first_name: Schema.optional(Schema.String),
  is_forum: Schema.optional(Schema.Boolean),
})

const Member = Schema.Struct({ status: Schema.String, can_manage_topics: Schema.optional(Schema.Boolean) })

const message = {
  message_id: Schema.Number,
  /** When it was sent, in seconds since the epoch. */
  date: Schema.optional(Schema.Number),
  chat: Chat,
  from: Schema.optional(User),
  sender_chat: Schema.optional(Schema.Struct({ id: Schema.Number })),
  message_thread_id: Schema.optional(Schema.Number),
  is_topic_message: Schema.optional(Schema.Boolean),
  text: Schema.optional(Schema.String),
  caption: Schema.optional(Schema.String),
  photo: Schema.optional(Schema.Array(Schema.Struct({ file_id: Schema.String }))),
  document: Schema.optional(
    Schema.Struct({
      file_id: Schema.String,
      file_name: Schema.optional(Schema.String),
      mime_type: Schema.optional(Schema.String),
      file_size: Schema.optional(Schema.Number),
    }),
  ),
  migrate_to_chat_id: Schema.optional(Schema.Number),
}

export interface Message extends Schema.Schema.Type<typeof Message> {}
export const Message = Schema.Struct({ ...message, reply_to_message: Schema.optional(Schema.Struct(message)) })

export interface Callback extends Schema.Schema.Type<typeof Callback> {}
export const Callback = Schema.Struct({
  id: Schema.String,
  from: User,
  data: Schema.optional(Schema.String),
  message: Schema.optional(Message),
})

const Update = Schema.Struct({
  message: Schema.optional(Message),
  callback_query: Schema.optional(Callback),
  /** The bot itself was added, removed or given other rights. */
  my_chat_member: Schema.optional(Schema.Struct({ chat: Schema.Struct({ id: Schema.Number }) })),
})
export type Update = typeof Update.Type

// Telegram adds fields and kinds of updates over time. One this can't read is skipped, never polled again.
const decodeUpdate = Schema.decodeUnknownOption(Update)

export type Button = { readonly text: string } & ({ readonly callback_data: string } | { readonly url: string })
export type Keyboard = ReadonlyArray<ReadonlyArray<Button>>

export interface Text {
  readonly chat: string
  readonly html: string
  /** Sent instead when Telegram can't parse `html`. */
  readonly plain?: string
  readonly keyboard?: Keyboard
}

export interface Interface {
  readonly me: Effect.Effect<typeof Bot.Type, ApiError>
  readonly chat: (chat: string) => Effect.Effect<typeof Chat.Type, ApiError>
  readonly member: (chat: string, user: number) => Effect.Effect<typeof Member.Type, ApiError>
  readonly commands: (
    chat: string,
    commands: ReadonlyArray<{ readonly command: string; readonly description: string }>,
  ) => Effect.Effect<void, ApiError>
  /** Waits for updates from `offset` on, which also marks the ones before it as received. */
  readonly updates: (
    offset: number,
  ) => Effect.Effect<ReadonlyArray<{ readonly id: number; readonly update: Update }>, ApiError>
  /** Leaves out what was sent before now, giving the offset the next update has at least. */
  readonly skip: Effect.Effect<number, ApiError>
  /** Sends a message, waiting for as long as Telegram can't be reached, and gives its ID. */
  readonly send: (
    text: Text & { readonly thread?: number; readonly replyTo?: number },
  ) => Effect.Effect<number, ApiError>
  readonly edit: (text: Text & { readonly message: number }) => Effect.Effect<void, ApiError>
  readonly clearKeyboard: (chat: string, message: number) => Effect.Effect<void, ApiError>
  readonly react: (chat: string, message: number, emoji: string) => Effect.Effect<void, ApiError>
  /** Stops the spinner on a tapped button, showing `text` for a moment. */
  readonly answer: (callback: string, text?: string) => Effect.Effect<void, ApiError>
  readonly createTopic: (chat: string, name: string) => Effect.Effect<number, ApiError>
  readonly renameTopic: (chat: string, thread: number, name: string) => Effect.Effect<void, ApiError>
  readonly download: (file: string) => Effect.Effect<Uint8Array, ApiError>
}

/**
 * The Telegram Bot API for one bot. The token is part of every URL, so requests are never traced and a failure says
 * only that Telegram couldn't be reached.
 */
export const make = (http: HttpClient.HttpClient, token: string): Interface => {
  const offline = new ApiError({ code: 0, message: "Telegram can't be reached" })
  const execute = <A, E>(
    request: HttpClientRequest.HttpClientRequest,
    read: (response: HttpClientResponse.HttpClientResponse) => Effect.Effect<A, E>,
    timeout: Duration.Input,
  ) =>
    http.execute(request).pipe(
      Effect.flatMap(read),
      Effect.timeout(timeout),
      Effect.provideService(HttpClient.TracerDisabledWhen, () => true),
      Effect.mapError(() => offline),
    )

  const attempt = (method: string, body: Record<string, unknown>, timeout: Duration.Input) =>
    execute(
      HttpClientRequest.post(`${endpoint}/bot${token}/${method}`).pipe(HttpClientRequest.bodyJsonUnsafe(body)),
      HttpClientResponse.schemaBodyJson(Envelope),
      timeout,
    ).pipe(
      Effect.flatMap((envelope) =>
        envelope.ok
          ? Effect.succeed(envelope.result)
          : Effect.fail(
              new ApiError({
                code: envelope.error_code ?? 500,
                message: envelope.description ?? "Telegram refused the request",
                retryAfter: envelope.parameters?.retry_after,
              }),
            ),
      ),
    )

  // Telegram allows about 20 messages a minute in a group and says how long to wait past that.
  const raw = (method: string, body: Record<string, unknown>, timeout: Duration.Input = "30 seconds") =>
    attempt(method, body, timeout).pipe(
      Effect.tapError((error) =>
        error.retryAfter === undefined ? Effect.void : Effect.sleep(Duration.seconds(error.retryAfter)),
      ),
      Effect.retry({ while: (error) => error.retryAfter !== undefined, times: 5 }),
    )

  const call = <S extends Schema.Codec<unknown, unknown>>(
    method: string,
    body: Record<string, unknown>,
    result: S,
  ): Effect.Effect<S["Type"], ApiError> =>
    raw(method, body).pipe(
      Effect.flatMap((value) =>
        Schema.decodeUnknownEffect(result)(value).pipe(
          Effect.mapError(() => new ApiError({ code: 500, message: `Telegram's ${method} answer can't be read` })),
        ),
      ),
    )

  const markup = (keyboard: Keyboard | undefined) => (keyboard ? { reply_markup: { inline_keyboard: keyboard } } : {})

  // Markdown converted to Telegram's HTML can still be nested in a way it refuses; the same text goes out plain then.
  const text = <A>(input: Text, request: (body: Record<string, unknown>) => Effect.Effect<A, ApiError>) => {
    const preview = { link_preview_options: { is_disabled: true } }
    return request({ text: input.html, parse_mode: "HTML", ...preview }).pipe(
      Effect.catchIf(
        (error) => input.plain !== undefined && error.code === 400 && error.message.includes("can't parse entities"),
        () => request({ text: input.plain, ...preview }),
      ),
    )
  }

  const poll = (offset: number, seconds: number) =>
    raw(
      "getUpdates",
      { offset, timeout: seconds, allowed_updates: ["message", "callback_query", "my_chat_member"] },
      Duration.seconds(seconds + 15),
    ).pipe(
      Effect.map((list) =>
        (Array.isArray(list) ? list : []).flatMap((item: unknown) => {
          if (typeof item !== "object" || item === null || !("update_id" in item)) return []
          if (typeof item.update_id !== "number") return []
          return [{ id: item.update_id, update: Option.getOrElse(decodeUpdate(item), () => ({})) }]
        }),
      ),
    )

  const patiently = <A>(effect: Effect.Effect<A, ApiError>) =>
    effect.pipe(Effect.retry({ while: unreachable, schedule: Schedule.spaced("5 seconds") }))

  return {
    me: call("getMe", {}, Bot),
    chat: (chat) => call("getChat", { chat_id: chat }, Chat),
    member: (chat, user) => call("getChatMember", { chat_id: chat, user_id: user }, Member),
    commands: (chat, commands) =>
      raw("setMyCommands", { commands, scope: { type: "chat", chat_id: chat } }).pipe(Effect.asVoid),
    updates: (offset) => poll(offset, POLL_SECONDS),
    // -1 asks for the newest update alone and drops the ones before it.
    skip: Effect.map(poll(-1, 0), (updates) => (updates.at(-1)?.id ?? -1) + 1),
    send: (input) =>
      patiently(
        text(input, (body) =>
          call(
            "sendMessage",
            {
              chat_id: input.chat,
              message_thread_id: input.thread,
              ...(input.replyTo && {
                reply_parameters: { message_id: input.replyTo, allow_sending_without_reply: true },
              }),
              ...markup(input.keyboard),
              ...body,
            },
            Schema.Struct({ message_id: Schema.Number }),
          ),
        ),
      ).pipe(Effect.map((sent) => sent.message_id)),
    edit: (input) =>
      patiently(
        text(input, (body) =>
          raw("editMessageText", {
            chat_id: input.chat,
            message_id: input.message,
            ...markup(input.keyboard),
            ...body,
          }),
        ),
      ).pipe(Effect.asVoid),
    clearKeyboard: (chat, id) => raw("editMessageReplyMarkup", { chat_id: chat, message_id: id }).pipe(Effect.asVoid),
    react: (chat, id, emoji) =>
      raw("setMessageReaction", { chat_id: chat, message_id: id, reaction: [{ type: "emoji", emoji }] }).pipe(
        Effect.asVoid,
      ),
    answer: (callback, text) => raw("answerCallbackQuery", { callback_query_id: callback, text }).pipe(Effect.asVoid),
    createTopic: (chat, name) =>
      patiently(
        call(
          "createForumTopic",
          { chat_id: chat, name: name.slice(0, 128) },
          Schema.Struct({ message_thread_id: Schema.Number }),
        ),
      ).pipe(Effect.map((topic) => topic.message_thread_id)),
    renameTopic: (chat, thread, name) =>
      raw("editForumTopic", { chat_id: chat, message_thread_id: thread, name: name.slice(0, 128) }).pipe(Effect.asVoid),
    download: (file) =>
      call("getFile", { file_id: file }, Schema.Struct({ file_path: Schema.String })).pipe(
        Effect.flatMap((found) =>
          execute(
            HttpClientRequest.get(`${endpoint}/file/bot${token}/${found.file_path}`),
            HttpClientResponse.matchStatus({
              "2xx": (response) => response.arrayBuffer,
              orElse: () => Effect.fail(offline),
            }),
            "2 minutes",
          ),
        ),
        Effect.map((bytes) => new Uint8Array(bytes)),
      ),
  }
}
