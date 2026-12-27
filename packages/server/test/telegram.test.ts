import path from "node:path"
import { expect } from "bun:test"
import { OpenCode } from "@opencode/client"
import { Flag } from "@opencode/core/flag"
import { Effect } from "effect"
import { tmpdirScoped } from "../../core/test/fixture/tmpdir"
import { waitUntil } from "../../core/test/lib/eventually"
import { it } from "../../core/test/lib/effect"
import { ServerFetch } from "../src/fetch"

const token = "123456789:AAExampleExampleExampleExampleExample"
const person = { id: 7, is_bot: false, first_name: "Ada" }
const pixel = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=="

interface Shown {
  readonly id: number
  readonly chat: number
  readonly thread?: number
  readonly replyTo?: number
  text: string
  buttons: ReadonlyArray<{ readonly text: string; readonly callback_data?: string; readonly url?: string }>
}

/** What the server sends, for the methods the group answers. */
interface Body {
  readonly chat_id: string
  readonly message_id: number
  readonly message_thread_id?: number
  readonly text: string
  readonly name: string
  readonly file_id: string
  readonly offset: number
  readonly timeout: number
  readonly reaction: ReadonlyArray<{ readonly emoji: string }>
  readonly reply_parameters?: { readonly message_id: number }
  readonly reply_markup?: { readonly inline_keyboard: ReadonlyArray<Shown["buttons"]> }
}

const refuse = (description: string) => ({ ok: false, error_code: 400, description: `Bad Request: ${description}` })

/** Telegram as the people in the group see it, behind the Bot API the server calls. */
const makeTelegram = (group: { readonly id: number; readonly forum?: boolean; readonly admin?: boolean }) => {
  const shown = new Map<number, Shown>()
  const said = new Map<number, Record<string, unknown>>()
  const topics = new Map<number, string>()
  const reactions = new Map<number, string>()
  const notices: string[] = []
  const updates: Array<{ readonly update_id: number }> = []
  const files = new Map<string, Uint8Array<ArrayBuffer>>()
  let wake = Promise.withResolvers<void>()
  let next = 100

  const push = (update: Record<string, unknown>) => {
    updates.push({ update_id: next++, ...update })
    wake.resolve()
    wake = Promise.withResolvers<void>()
  }
  const chat = { id: group.id, type: "supergroup", title: "Ops", is_forum: group.forum ?? false }
  const buttons = (body: Body) => body.reply_markup?.inline_keyboard.flat() ?? []
  const ok = (result: unknown = true) => ({ ok: true, result })
  const answers: Record<string, (body: Body) => unknown> = {
    getMe: () => ok({ id: 1, username: "ops_bot", can_read_all_group_messages: false }),
    getChat: (body) => (body.chat_id === String(chat.id) ? ok(chat) : refuse("chat not found")),
    getChatMember: () =>
      ok(group.admin === false ? { status: "member" } : { status: "administrator", can_manage_topics: true }),
    sendMessage: (body) => {
      const id = next++
      if (body.message_thread_id && !topics.has(body.message_thread_id)) return refuse("message thread not found")
      shown.set(id, {
        id,
        chat: Number(body.chat_id),
        thread: body.message_thread_id,
        replyTo: body.reply_parameters?.message_id,
        text: body.text,
        buttons: buttons(body),
      })
      return ok({ message_id: id })
    },
    editMessageText: (body) => {
      Object.assign(shown.get(body.message_id)!, { text: body.text, buttons: buttons(body) })
      return ok()
    },
    editMessageReplyMarkup: (body) => {
      Object.assign(shown.get(body.message_id)!, { buttons: buttons(body) })
      return ok()
    },
    createForumTopic: (body) => {
      const id = next++
      topics.set(id, body.name)
      return ok({ message_thread_id: id })
    },
    setMessageReaction: (body) => {
      reactions.set(body.message_id, body.reaction[0].emoji)
      return ok()
    },
    answerCallbackQuery: (body) => {
      if (body.text) notices.push(body.text)
      return ok()
    },
    getFile: (body) => ok({ file_path: `photos/${body.file_id}` }),
  }

  const fetch = async (input: Request | string | URL, init?: RequestInit) => {
    const request = new Request(input, init)
    const url = new URL(request.url)
    const name = url.pathname.split("/").at(-1)!
    if (url.pathname.startsWith("/file/")) return new Response(files.get(name))
    if (!url.pathname.startsWith(`/bot${token}/`))
      return Response.json({ ok: false, error_code: 401, description: "Unauthorized" }, { status: 401 })
    const body = (await request.json()) as Body
    if (name !== "getUpdates") return Response.json(answers[name]?.(body) ?? ok())
    const waiting = () =>
      body.offset < 0 ? updates.slice(body.offset) : updates.filter((update) => update.update_id >= body.offset)
    if (waiting().length === 0 && body.timeout > 0)
      await Promise.race([
        wake.promise,
        new Promise((_, reject) => request.signal.addEventListener("abort", () => reject(new Error("aborted")))),
      ])
    return Response.json(ok(waiting()))
  }

  const say = (text: string, options: Record<string, unknown> = {}) => {
    const { replyTo, topic, ...rest } = options as { replyTo?: Shown; topic?: number }
    const message = {
      message_id: next++,
      date: Math.floor(Date.now() / 1000),
      chat,
      from: person,
      text,
      ...(topic && { message_thread_id: topic, is_topic_message: true }),
      ...(replyTo && { reply_to_message: { message_id: replyTo.id, chat } }),
      ...rest,
    }
    said.set(message.message_id, message)
    push({ message })
    return message.message_id
  }
  const tap = (message: Shown, label: string) => {
    const button = message.buttons.find((item) => item.text === label)
    if (!button?.callback_data) throw new Error(`No button ${label} on: ${JSON.stringify(message)}`)
    push({
      callback_query: {
        id: String(next++),
        from: person,
        data: button.callback_data,
        message: {
          message_id: message.id,
          chat,
          ...(message.thread && { message_thread_id: message.thread, is_topic_message: true }),
          ...(message.replyTo && { reply_to_message: said.get(message.replyTo) }),
        },
      },
    })
  }
  /** Waits for a message showing `text`, newer than `after`. */
  const seen = (text: string, after?: Shown) =>
    Effect.gen(function* () {
      const find = () =>
        Array.from(shown.values()).findLast((message) => message.id > (after?.id ?? 0) && message.text.includes(text))
      yield* waitUntil(Effect.sync(() => find() !== undefined)).pipe(
        Effect.mapError(
          () => new Error(`Never saw ${text} in: ${JSON.stringify(Array.from(shown.values()), null, 2)}`),
        ),
      )
      return find()!
    })

  return { fetch, say, tap, push, seen, shown, topics, reactions, notices, files, chat }
}

// Each test boots a whole server and runs model turns on it, which outlast Bun's 5 seconds on a busy Windows runner.
const turns = { timeout: 30_000 }

type Telegram = ReturnType<typeof makeTelegram>
type Reply = string | { readonly tool: string; readonly input: unknown }
type Message = { readonly role: string; readonly content: unknown }

const stream = (reply: Reply) => {
  const chunks =
    typeof reply === "string"
      ? [{ choices: [{ delta: { role: "assistant", content: reply }, finish_reason: "stop" }] }]
      : [
          {
            choices: [
              {
                delta: {
                  role: "assistant",
                  tool_calls: [
                    {
                      index: 0,
                      id: "call_1",
                      type: "function",
                      function: { name: reply.tool, arguments: JSON.stringify(reply.input) },
                    },
                  ],
                },
                finish_reason: "tool_calls",
              },
            ],
          },
        ]
  return new Response(`${chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("")}data: [DONE]\n\n`, {
    headers: { "content-type": "text/event-stream" },
  })
}

/** The whole server, with Telegram and the model behind its fetch. `model` answers each conversation as sent to it. */
const start = Effect.fnUntraced(function* (
  telegram: Telegram,
  model: (messages: ReadonlyArray<Message>) => Reply = () => "Done.",
  database = ":memory:",
) {
  const directory = (yield* tmpdirScoped("opencode-telegram-")).path
  const config = {
    model: "test/model",
    permissions: [{ action: "shell", resource: "*", effect: "ask" }],
    providers: {
      test: {
        name: "Test",
        package: "aisdk:@ai-sdk/openai-compatible",
        settings: { apiKey: "test-key", baseURL: "https://model.invalid/v1" },
        models: {
          model: {
            name: "Test Model",
            capabilities: { tools: true, input: ["text", "image"], output: ["text"] },
            cost: { input: 0, output: 0 },
            limit: { context: 100_000, output: 10_000 },
          },
        },
      },
    },
  }
  const handler = yield* ServerFetch.make({
    app: { version: "test", channel: "local" },
    database: { path: database },
    models: { fetch: false },
    fs: { filewatcher: false },
    config: { directory, project: false, claude: false, content: JSON.stringify(config) },
    fetch: async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : input)
      if (url.hostname === "api.telegram.org") return telegram.fetch(input, init)
      if (url.hostname !== "model.invalid") return new Response("Not found", { status: 404 })
      const body = (await new Request(input, init).json()) as { tools?: unknown; messages: ReadonlyArray<Message> }
      // Titles are a request of their own, without tools.
      return stream(body.tools ? model(body.messages) : "Fix the login bug")
    },
  })
  const client = OpenCode.make({
    baseUrl: "http://opencode.local",
    fetch: Object.assign((input: string | URL | Request, init?: RequestInit) => handler(new Request(input, init)), {
      preconnect: fetch.preconnect,
    }),
  })
  const connect = Effect.fnUntraced(function* (groupID = String(telegram.chat.id)) {
    yield* Effect.promise(() => client.experimental.telegram.update({ enabled: true, token, groupID }))
    yield* telegram.seen("OpenCode is connected to this group")
  })
  const chat = (title: string) => Effect.promise(() => client.session.create({ location: { directory }, title }))
  return { client, connect, chat, directory }
})

it.live("is set up through the API, which never returns the bot token", () =>
  Effect.gen(function* () {
    const telegram = makeTelegram({ id: -1001, admin: false })
    const { client } = yield* start(telegram)
    const settings = client.experimental.telegram

    expect(yield* Effect.promise(() => settings.get())).toEqual({
      enabled: false,
      hasToken: false,
      status: { type: "off" },
    })
    const mistyped = yield* Effect.promise(() => settings.update({ token: "123456789:short" }).catch((error) => error))
    expect(mistyped).toMatchObject({ _tag: "InvalidRequestError", field: "token" })
    expect(JSON.stringify(mistyped)).not.toContain("short")
    const named = yield* Effect.promise(() => settings.update({ groupID: "@ops" }).catch((error) => error))
    expect(named).toMatchObject({ _tag: "InvalidRequestError", field: "groupID" })

    // With only a token the bot helps to find the group's ID, and does nothing else.
    yield* Effect.promise(() => settings.update({ enabled: true, token }))
    const connected = () =>
      Effect.promise(() => settings.get()).pipe(Effect.map((info) => info.status.type === "connected"))
    yield* waitUntil(connected())
    telegram.say("hello")
    telegram.say("/id@ops_bot")
    yield* telegram.seen("<code>-1001</code>")
    expect(telegram.shown.size).toBe(1)

    yield* Effect.promise(() => settings.update({ groupID: " -1001 " }))
    yield* telegram.seen("OpenCode is connected to this group")
    const info = yield* Effect.promise(() => settings.get())
    expect(info).toEqual({
      enabled: true,
      hasToken: true,
      groupID: "-1001",
      status: { type: "connected", bot: "ops_bot", group: "Ops", topics: false, limited: true },
    })
    expect(JSON.stringify(info)).not.toContain(token)

    const failed = (message: string) =>
      waitUntil(
        Effect.promise(() => settings.get()).pipe(
          Effect.map((info) => info.status.type === "failed" && info.status.message.includes(message)),
        ),
      )
    yield* Effect.promise(() => settings.update({ groupID: "-1002" }))
    yield* failed("isn't in this group")
    yield* Effect.promise(() => settings.update({ token: `987654321${token.slice(9)}` }))
    yield* failed("doesn't accept the bot token")

    // Turning on topics makes a small group a supergroup, which gives it another ID.
    yield* Effect.promise(() => settings.update({ token, groupID: "-1001" }))
    yield* waitUntil(connected())
    telegram.chat.id = -1002
    telegram.push({ message: { message_id: 1, chat: { id: -1001, type: "group" }, migrate_to_chat_id: -1002 } })
    yield* waitUntil(
      Effect.promise(() => settings.get()).pipe(
        Effect.map((info) => info.groupID === "-1002" && info.status.type === "connected"),
      ),
    )

    const removed = yield* Effect.promise(() => settings.update({ enabled: false, token: null, groupID: null }))
    expect(removed).toEqual({ enabled: false, hasToken: false, status: { type: "off" } })
  }),
)

it.live("leaves the bot to one of the servers that share a database", () =>
  Effect.gen(function* () {
    const telegram = makeTelegram({ id: -1001 })
    const database = path.join((yield* tmpdirScoped("opencode-telegram-db-")).path, "opencode.db")
    const first = yield* start(telegram, undefined, database)
    yield* first.connect()
    const second = yield* start(telegram, undefined, database)
    yield* waitUntil(
      Effect.promise(() => second.client.experimental.telegram.get()).pipe(
        Effect.map((info) => info.status.type === "standby"),
      ),
    )
    expect((yield* Effect.promise(() => first.client.experimental.telegram.get())).status.type).toBe("connected")
    expect(Array.from(telegram.shown.values())).toHaveLength(1)
  }),
)

it.live("is unavailable while the telegram flag is off", () =>
  Effect.gen(function* () {
    const handler = yield* ServerFetch.make({
      app: { version: "1.0.0", channel: "latest" },
      database: { path: ":memory:" },
      models: { fetch: false },
      fs: { filewatcher: false },
    })
    const response = yield* Effect.promise(() =>
      handler(new Request("http://opencode.local/api/experimental/telegram")),
    )
    expect(response.status).toBe(403)
  }).pipe(Effect.provideService(Flag.Overrides, "-telegram")),
)

it.live(
  "prompts chats from the group and posts each finished turn",
  () =>
    Effect.gen(function* () {
      const telegram = makeTelegram({ id: -1001 })
      const prompts: unknown[] = []
      const server = yield* start(telegram, (messages) => {
        prompts.push(messages.at(-1)?.content)
        return "Fixed **it** in `login.ts`:\n\n```ts\nif (a < b) return\n```"
      })
      yield* server.chat("Tidy the docs")
      const login = yield* server.chat("Login bug")
      yield* server.connect()

      telegram.say("/chats login")
      const list = yield* telegram.seen("Tap a chat to open it")
      expect(list.buttons.map((button) => button.text)).toEqual(["Login bug"])
      telegram.tap(list, "Login bug")
      yield* telegram.seen("Nothing here yet.")
      yield* waitUntil(Effect.sync(() => telegram.notices.includes("Your messages now go to Login bug")))

      const asked = telegram.say("Fix the login bug")
      const answer = yield* telegram.seen("Fixed")
      expect(answer.text).toBe(
        '<b>Login bug</b>\nFixed <b>it</b> in <code>login.ts</code>:\n\n<pre><code class="language-ts">if (a &lt; b) return</code></pre>',
      )
      expect(answer.replyTo).toBe(asked)
      expect(telegram.reactions.get(asked)).toBe("👀")
      expect(JSON.stringify(prompts)).toContain("Fix the login bug")

      // A photo goes along with its caption, and a reply finds the chat again.
      telegram.files.set("large", new Uint8Array(Buffer.from(pixel, "base64")))
      telegram.say("", {
        text: undefined,
        caption: "Like this",
        photo: [{ file_id: "small" }, { file_id: "large" }],
        replyTo: answer,
      })
      yield* waitUntil(Effect.sync(() => prompts.length === 2))
      expect(JSON.stringify(prompts[1])).toContain("Like this")
      expect(JSON.stringify(prompts[1])).toContain(pixel)

      const messages = yield* Effect.promise(() => server.client.message.list({ sessionID: login.id }))
      expect(messages.data.filter((message) => message.type === "user")).toHaveLength(2)
    }),
  turns,
)

it.live(
  "asks for permission, and takes an answer or other instructions",
  () =>
    Effect.gen(function* () {
      const telegram = makeTelegram({ id: -1001 })
      const server = yield* start(telegram, (messages) => {
        if (messages.at(-1)?.role === "tool") return `Result: ${JSON.stringify(messages.at(-1)?.content)}`
        return { tool: "shell", input: { command: "echo hello-from-shell", description: "Say hello" } }
      })
      yield* server.chat("Greeting")
      yield* server.connect()

      // The only project there is, so the bot doesn't ask for one.
      telegram.say("/new say hello")
      yield* telegram.seen("Started a new chat")
      const first = yield* telegram.seen("wants to use <b>shell</b>")
      expect(first.text).toContain("<pre>echo hello-from-shell</pre>")
      expect(first.buttons.map((button) => button.text)).toEqual(["Allow once", "Always allow", "Reject"])
      const stale = { ...first }
      telegram.tap(first, "Allow once")
      expect((yield* telegram.seen("Result:")).text).toContain("hello-from-shell")
      expect(first.text).toContain("✅ Allowed once · Ada")
      expect(first.buttons).toEqual([])
      // A phone that hasn't caught up still shows the buttons.
      telegram.tap(stale, "Allow once")
      yield* waitUntil(Effect.sync(() => telegram.notices.includes("This was already settled.")))

      // Words in reply turn the request down, and the agent goes on with them.
      telegram.say("again")
      const second = yield* telegram.seen("wants to use <b>shell</b>", first)
      telegram.say("Use printf instead", { replyTo: second })
      expect((yield* telegram.seen("Result:", second)).text).toContain("Use printf instead")
      expect(second.text).toContain("🚫 Rejected · Ada")
    }),
  turns,
)

it.live(
  "asks questions one at a time, answered by a tap or in words",
  () =>
    Effect.gen(function* () {
      const telegram = makeTelegram({ id: -1001 })
      const option = (label: string) => ({ label, description: `Use ${label}` })
      const server = yield* start(telegram, (messages) => {
        if (messages.at(-1)?.role === "tool") return String(messages.at(-1)?.content)
        return {
          tool: "question",
          input: {
            questions: [
              { question: "Which database?", header: "Database", options: [option("Postgres"), option("SQLite")] },
              {
                question: "Which <checks>?",
                header: "Checks",
                multiple: true,
                options: [option("Lint"), option("Tests")],
              },
              { question: "What name?", header: "Name", options: [option("Shop")] },
            ],
          },
        }
      })
      yield* server.chat("Setup")
      yield* server.connect()
      telegram.say("set it up")
      const question = yield* telegram.seen("Which database?")
      expect(question.text).toContain("(1 of 3)")
      expect(question.text).toContain("• SQLite: Use SQLite")
      telegram.tap(question, "SQLite")

      // The same message goes on to the next question.
      yield* waitUntil(Effect.sync(() => question.text.includes("Which &lt;checks&gt;?")))
      telegram.tap(question, "☐ Tests")
      yield* waitUntil(Effect.sync(() => question.buttons.some((button) => button.text === "☑ Tests")))
      telegram.tap(question, "Done")

      yield* waitUntil(Effect.sync(() => question.text.includes("What name?")))
      telegram.say("Corner store")
      yield* telegram.seen('"Which database?"="SQLite", "Which &lt;checks&gt;?"="Tests", "What name?"="Corner store"')
      expect(question.buttons).toEqual([])
      expect(question.text).toContain("❓ Which database?\n✅ <b>SQLite</b>")
      expect(question.text).toContain("❓ What name?\n✅ <b>Corner store</b> · Ada")
    }),
  turns,
)

it.live(
  "leaves requests settled elsewhere alone, and only listens to people in its group",
  () =>
    Effect.gen(function* () {
      const telegram = makeTelegram({ id: -1001 })
      const prompts: string[] = []
      const server = yield* start(telegram, (messages) => {
        prompts.push(JSON.stringify(messages.at(-1)?.content))
        return "Done."
      })
      const session = yield* server.chat("Watched")
      yield* server.connect()
      // Plugin activation installs the config's permissions; asking before then allows everything.
      yield* waitUntil(
        Effect.promise(() => server.client.agent.list({ location: { directory: server.directory } })).pipe(
          Effect.map((agents) =>
            agents.data.some((agent) =>
              agent.permissions.some((rule) => rule.action === "shell" && rule.effect === "ask"),
            ),
          ),
        ),
      )
      const ask = (id: string) =>
        Effect.promise(() =>
          server.client.permission.create({ sessionID: session.id, id, action: "shell", resources: [id] }),
        )
      const reply = (id: string) =>
        Effect.promise(() => server.client.permission.reply({ sessionID: session.id, requestID: id, decision: "once" }))

      // A client that accepts permissions on its own answers before the group is asked.
      yield* ask("per_quick")
      yield* reply("per_quick")
      yield* ask("per_slow")
      const request = yield* telegram.seen("per_slow")
      yield* reply("per_slow")
      yield* waitUntil(Effect.sync(() => request.text.endsWith("✅ Allowed once")))
      expect(Array.from(telegram.shown.values()).filter((message) => message.text.includes("per_quick"))).toEqual([])

      const stranger = { chat: { id: 7, type: "private", first_name: "Eve" } }
      telegram.say("/new from a stranger", stranger)
      telegram.say("/new from another bot", { from: { ...person, is_bot: true } })
      telegram.say("/new from a linked channel", { sender_chat: { id: -1009 } })
      telegram.say("/new for another bot", { text: "/new@other_bot hello" })
      telegram.say("/new from yesterday", { date: Math.floor(Date.now() / 1000) - 86_400 })
      yield* telegram.seen("OpenCode wasn't running when you sent this")
      telegram.say("/new from an anonymous admin", { from: { ...person, is_bot: true }, sender_chat: { id: -1001 } })
      yield* telegram.seen("Done.")
      expect(prompts).toEqual(['"from an anonymous admin"'])
    }),
  turns,
)

it.live(
  "gives each chat its own topic in a group that has them",
  () =>
    Effect.gen(function* () {
      const telegram = makeTelegram({ id: -1001, forum: true })
      const server = yield* start(telegram, (messages) => `You said ${messages.at(-1)?.content}`)
      const existing = yield* server.chat("Tidy the docs")
      yield* server.connect()

      // Prompted from another client, so the chat's topic starts with the answer.
      yield* Effect.promise(() => server.client.session.prompt({ sessionID: existing.id, text: "from the desktop" }))
      const answer = yield* telegram.seen("You said from the desktop")
      expect(answer.text).not.toContain("Tidy the docs")
      expect(telegram.topics.get(answer.thread!)).toBe("Tidy the docs")
      telegram.say("from the topic", { topic: answer.thread })
      expect((yield* telegram.seen("You said from the topic")).thread).toBe(answer.thread)

      // General starts a chat with a topic of its own, and links to it.
      telegram.say("fix the login")
      const started = yield* telegram.seen("open its topic")
      expect(started.thread).toBeUndefined()
      const login = yield* telegram.seen("You said fix the login")
      expect(started.text).toContain(`https://t.me/c/1/${login.thread}`)

      // A topic made in Telegram becomes the chat, and one deleted there is made again.
      const made = 5000
      telegram.topics.set(made, "Made here")
      telegram.say("write a poem", { topic: made })
      expect((yield* telegram.seen("You said write a poem")).thread).toBe(made)
      telegram.topics.delete(made)
      telegram.topics.delete(answer.thread!)
      yield* Effect.promise(() => server.client.session.prompt({ sessionID: existing.id, text: "once more" }))
      const again = yield* telegram.seen("You said once more")
      expect(again.thread).not.toBe(answer.thread)
      expect(telegram.topics.get(again.thread!)).toBe("Tidy the docs")

      telegram.say("/chats")
      const list = yield* telegram.seen("Tap a chat to open it")
      expect(list.buttons.find((button) => button.text === "✓ Tidy the docs")).toBeUndefined()
      expect(list.buttons.find((button) => button.text.includes("Tidy the docs"))?.url).toBe(
        `https://t.me/c/1/${again.thread}`,
      )
    }),
  turns,
)

it.live(
  "moves to topics when they are turned on while the bot is connected",
  () =>
    Effect.gen(function* () {
      const telegram = makeTelegram({ id: -1001 })
      const server = yield* start(telegram, (messages) => `You said ${messages.at(-1)?.content}`)
      const existing = yield* server.chat("Tidy the docs")
      yield* server.connect()
      yield* Effect.promise(() => server.client.session.prompt({ sessionID: existing.id, text: "all in one" }))
      expect((yield* telegram.seen("You said all in one")).thread).toBeUndefined()

      // Telegram says nothing about the switch itself; the message that shows it already gets its own topic.
      telegram.chat.is_forum = true
      const made = 5000
      telegram.topics.set(made, "Made here")
      telegram.say("write a poem", { topic: made })
      expect((yield* telegram.seen("You said write a poem")).thread).toBe(made)
      yield* Effect.promise(() => server.client.session.prompt({ sessionID: existing.id, text: "now apart" }))
      const apart = yield* telegram.seen("You said now apart")
      expect(telegram.topics.get(apart.thread!)).toBe("Tidy the docs")

      // A message from before the switch doesn't undo it, and is still answered.
      telegram.say("from before", { topic: made, chat: { ...telegram.chat, is_forum: false } })
      expect((yield* telegram.seen("You said from before")).thread).toBe(made)
    }),
  turns,
)
