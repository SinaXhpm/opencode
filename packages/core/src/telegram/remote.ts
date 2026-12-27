export * as TelegramRemote from "./remote.js"

import { randomUUID } from "node:crypto"
import { isDeepStrictEqual } from "node:util"
import { Cause, Clock, Duration, Effect, Layer, Schedule } from "effect"
import { HttpClient } from "effect/http"
import type { Telegram } from "@opencode/schema/telegram"
import { makeGlobalNode } from "@opencode/util/effect/app-node"
import { httpClient } from "@opencode/util/effect/app-node-platform"
import { Bus } from "../bus.js"
import { Database } from "../database/database.js"
import { Instance } from "../instance/service.js"
import { Job } from "../job.js"
import { KV } from "../kv.js"
import { LeaderLease } from "../kv/lease.js"
import { Project } from "../project.js"
import { Session } from "../session.js"
import { TelegramApi } from "./api.js"
import { TelegramGroup } from "./group.js"
import { TelegramSettings } from "./settings.js"

/** How long another server on this database waits before it takes over the bot from one that stopped answering. */
const LEASE = Duration.minutes(1)
/** How long a connection that Telegram refused waits before it tries again. */
const RETRY = "15 seconds"

/** Keeps the bot connected while the remote control is on, and hands its updates to the group. */
const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const http = yield* HttpClient.HttpClient
    const kv = yield* KV.Service
    const settings = yield* TelegramSettings.Service
    // Telegram drops a bot's older connection when another opens, so two servers on one database would keep cutting
    // each other off. One of them holds the bot.
    const lease = yield* LeaderLease.make({
      key: "telegram:leader",
      owner: randomUUID(),
      ttl: Duration.toMillis(LEASE),
    })
    const claim = Effect.flatMap(Clock.currentTimeMillis, lease.claim)

    const join = Effect.fnUntraced(function* (
      api: TelegramApi.Interface,
      bot: { readonly id: number; readonly can_read_all_group_messages?: boolean },
      groupID: string,
    ) {
      const chat = yield* api.chat(groupID)
      const forum = chat.is_forum === true
      // A private chat with the bot works like a group without topics.
      if (chat.type === "private") return { title: chat.first_name ?? groupID, forum, topics: false, limited: false }
      if (chat.type === "channel")
        return yield* new TelegramApi.ApiError({ code: 400, message: "This is the ID of a channel. Use a group." })
      const member = yield* api.member(groupID, bot.id)
      const admin = member.status === "administrator"
      return {
        title: chat.title ?? groupID,
        forum,
        topics: forum && admin && member.can_manage_topics === true,
        limited: !admin && !bot.can_read_all_group_messages,
      }
    })

    const connect = Effect.fn("TelegramRemote.connect")(function* (input: TelegramSettings.Connection) {
      const api = TelegramApi.make(http, input.token)
      const bot = yield* api.me
      const joined = input.groupID === undefined ? undefined : yield* join(api, bot, input.groupID)
      const connected: Telegram.Status = {
        type: "connected",
        bot: bot.username,
        ...(joined && { group: joined.title }),
        topics: joined?.topics ?? false,
        limited: joined?.limited ?? false,
      }
      const group =
        joined && input.groupID !== undefined
          ? yield* TelegramGroup.make({ api, bot: bot.username, groupID: input.groupID, topics: joined.topics })
          : undefined
      yield* settings.report(connected)

      const greeted = `telegram:greeted:${input.groupID}`
      if (group && (yield* kv.get(greeted)) !== bot.id) {
        yield* group.greet
        yield* kv.set(greeted, bot.id)
      }

      const handle = Effect.fnUntraced(function* (update: TelegramApi.Update) {
        const message = update.message ?? update.callback_query?.message
        const chatID = message?.chat.id ?? update.my_chat_member?.chat.id
        const ours = chatID !== undefined && String(chatID) === input.groupID
        // Anyone can find a bot and write to it, so elsewhere it only helps to set it up.
        if (update.message && TelegramGroup.parseCommand(update.message.text ?? "", bot.username)?.name === "id")
          return yield* api
            .send({
              chat: String(update.message.chat.id),
              replyTo: update.message.message_id,
              html: `The ID of this chat is <code>${update.message.chat.id}</code>. Enter it in OpenCode, under Settings › Telegram.`,
            })
            // Whoever asked may have blocked the bot since, which says nothing about the group.
            .pipe(Effect.ignore)
        if (!ours) return
        // Turning on topics makes a small group a supergroup, which has another ID.
        if (update.message?.migrate_to_chat_id !== undefined)
          return yield* settings.moveGroup(String(update.message.migrate_to_chat_id))
        // The bot became an admin or left, which changes what it can do here.
        if (update.my_chat_member) return yield* settings.changed.open
        return yield* group ? group.handle(update) : Effect.void
      })

      // Telegram doesn't tell a bot that someone turned topics on or off, but the next message shows it. One sent
      // before that shows how the group was then, so the group itself has the last word.
      const switchedTopics = Effect.fnUntraced(function* (message: TelegramApi.Message | undefined) {
        if (!message || !joined || String(message.chat.id) !== input.groupID) return false
        if ((message.chat.is_forum === true) === joined.forum) return false
        const now = yield* api.chat(input.groupID)
        return (now.is_forum === true) !== joined.forum
      })

      const poll = Effect.gen(function* () {
        const key = `telegram:offset:${bot.id}`
        // A bot connected for the first time may have a day of messages waiting that weren't meant for OpenCode.
        if ((yield* kv.get(key)) === undefined) yield* kv.set(key, yield* api.skip)
        while (true) {
          const updates = yield* api.updates(Number(yield* kv.get(key))).pipe(
            Effect.tapError((error) =>
              TelegramApi.unreachable(error)
                ? settings.report({ type: "failed", message: explain(error) })
                : Effect.void,
            ),
            Effect.retry({ while: TelegramApi.unreachable, schedule: Schedule.spaced("5 seconds") }),
          )
          yield* settings.report(connected)
          for (const item of updates) {
            // Left unread, so the new connection answers it in the right topic.
            if (yield* switchedTopics(item.update.message).pipe(Effect.orElseSucceed(() => false)))
              return yield* settings.changed.open
            yield* TelegramGroup.contain(handle(item.update)).pipe(
              // One stuck request, such as a prompt to a machine that is away, must not hold up /stop for good.
              Effect.timeoutOrElse({
                duration: "2 minutes",
                orElse: () => Effect.logWarning("telegram update timed out", { updateID: item.id }),
              }),
              // Also when a changed setting cuts this off, so a prompt never runs twice.
              Effect.ensuring(kv.set(key, item.id + 1)),
            )
          }
        }
      })

      yield* Effect.all(group ? [poll, group.watch] : [poll], { concurrency: "unbounded", discard: true })
    })

    /** Holds the lease, ending when another server took it, and notices settings that server changed. */
    const hold = (input: TelegramSettings.Connection) =>
      Effect.gen(function* () {
        yield* Effect.sleep(Duration.toMillis(LEASE) / 3)
        if (!isDeepStrictEqual(yield* settings.connection, input)) yield* settings.changed.open
        return yield* claim
      }).pipe(Effect.repeat({ while: (held) => held }), Effect.asVoid)

    const stay = (input: TelegramSettings.Connection) =>
      Effect.gen(function* () {
        if (!(yield* claim)) {
          yield* settings.report({ type: "standby" })
          return yield* Effect.sleep(Duration.toMillis(LEASE) / 3)
        }
        yield* connect(input).pipe(
          Effect.raceFirst(hold(input)),
          Effect.catchTag("Telegram.ApiError", (error) =>
            settings.report({ type: "failed", message: explain(error) }).pipe(Effect.andThen(Effect.sleep(RETRY))),
          ),
          Effect.ensuring(lease.release),
        )
      }).pipe(Effect.forever)

    yield* Effect.gen(function* () {
      yield* settings.changed.close
      const input = yield* settings.connection
      yield* settings.report({ type: input ? "connecting" : "off" })
      yield* input ? Effect.raceFirst(stay(input), settings.changed.await) : settings.changed.await
    }).pipe(
      Effect.catchCauseIf(
        (cause) => !Cause.hasInterrupts(cause),
        (cause) => Effect.logError("telegram connection failed", { cause }).pipe(Effect.andThen(Effect.sleep(RETRY))),
      ),
      Effect.forever,
      Effect.forkScoped,
    )
  }),
)

function explain(error: TelegramApi.ApiError) {
  if (error.code === 401 || error.code === 404)
    return "Telegram doesn't accept the bot token. Copy it again from @BotFather."
  if (error.code === 403) return "The bot was removed from the group. Add it again."
  if (error.code === 409) return "Another program is connected to this bot. Create a bot just for OpenCode."
  if (error.message.includes("chat not found"))
    return "The bot isn't in this group, or the group ID is wrong. Add the bot, then send /id in the group."
  return error.message
}

export const node = makeGlobalNode({
  name: "telegram-remote",
  layer,
  deps: [
    Bus.node,
    Database.node,
    Instance.node,
    Job.node,
    KV.node,
    Project.node,
    Session.node,
    TelegramSettings.node,
    httpClient,
  ],
})
