import { describe, expect } from "bun:test"
import { TelegramApi } from "@opencode/core/telegram/api"
import { LayerNodePlatform } from "@opencode/util/effect/app-node-platform"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Effect, Fiber } from "effect"
import { HttpClient } from "effect/http"
import { TestClock } from "effect/testing"
import { testEffect } from "./lib/effect"
import { waitUntil } from "./lib/eventually"

const token = "123456789:AAExampleExampleExampleExampleExample"
const sent: Array<Record<string, unknown>> = []
let answers: Array<() => Response | Promise<Response>> = []

const refuse = (error_code: number, description: string, parameters?: unknown) => () =>
  Response.json({ ok: false, error_code, description, parameters }, { status: error_code })
const accept = () => Response.json({ ok: true, result: { message_id: 7 } })

const it = testEffect(
  LayerNode.compile(LayerNode.group([LayerNodePlatform.httpClient]), {
    replacements: [
      LayerNodePlatform.httpFetch.replace(
        LayerNodePlatform.fetchLayer(async (input, init) => {
          const request = input instanceof Request ? input : new Request(input.toString(), init)
          sent.push((await request.json()) as Record<string, unknown>)
          return answers.shift()!()
        }),
      ),
    ],
  }),
)

const api = Effect.map(HttpClient.HttpClient, (http) => TelegramApi.make(http, token))

describe("TelegramApi", () => {
  it.effect("waits as long as Telegram asks, and for Telegram to come back", () =>
    Effect.gen(function* () {
      sent.length = 0
      answers = [
        refuse(429, "Too Many Requests: retry after 30", { retry_after: 30 }),
        () => Promise.reject(new Error("offline")),
        accept,
      ]
      const message = yield* Effect.forkChild((yield* api).send({ chat: "-1001", html: "hi" }), {
        startImmediately: true,
      })
      yield* waitUntil(Effect.sync(() => sent.length === 1))
      yield* TestClock.withLive(Effect.sleep("20 millis"))
      yield* TestClock.adjust("29 seconds")
      expect(sent).toHaveLength(1)
      yield* TestClock.adjust("1 second")
      yield* waitUntil(Effect.sync(() => sent.length === 2))
      yield* TestClock.withLive(Effect.sleep("20 millis"))
      yield* TestClock.adjust("5 seconds")
      expect(yield* Fiber.join(message)).toBe(7)
    }),
  )

  it.effect("sends plain text when Telegram can't parse the HTML", () =>
    Effect.gen(function* () {
      sent.length = 0
      answers = [refuse(400, "Bad Request: can't parse entities: unexpected end tag"), accept]
      yield* (yield* api).send({ chat: "-1001", html: "<b>broken", plain: "**broken", thread: 3 })
      expect(sent[0]).toMatchObject({ text: "<b>broken", parse_mode: "HTML", message_thread_id: 3 })
      expect(sent[1]).toMatchObject({ text: "**broken", message_thread_id: 3 })
      expect(sent[1]).not.toHaveProperty("parse_mode")
    }),
  )

  it.effect("never puts the token in an error", () =>
    Effect.gen(function* () {
      const telegram = yield* api
      answers = [() => Promise.reject(new Error(`failed: https://api.telegram.org/bot${token}/getMe`))]
      const offline = yield* Effect.flip(telegram.me)
      expect(offline).toMatchObject({ code: 0, message: "Telegram can't be reached" })
      expect(JSON.stringify(offline) + String(offline.cause) + offline.stack).not.toContain(token)
      answers = [() => new Response("<html>502</html>", { status: 502 })]
      expect(TelegramApi.unreachable(yield* Effect.flip(telegram.me))).toBe(true)
      answers = [refuse(401, "Unauthorized")]
      expect(yield* Effect.flip(telegram.me)).toMatchObject({ code: 401, message: "Unauthorized" })
    }),
  )
})
