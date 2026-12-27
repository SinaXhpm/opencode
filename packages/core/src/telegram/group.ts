export * as TelegramGroup from "./group.js"

import path from "node:path"
import { Clock, Effect, Fiber, Option, Schema, Semaphore, Stream } from "effect"
import { FileDiff } from "@opencode/schema/file-diff"
import { Bus } from "../bus.js"
import { Form } from "../form.js"
import { Instance } from "../instance/service.js"
import { Job } from "../job.js"
import { KV } from "../kv.js"
import { Permission } from "../permission.js"
import { Project } from "../project.js"
import { Session } from "../session.js"
import { SessionBackground } from "../session/background.js"
import { SessionEvent } from "../session/event.js"
import { TelegramApi } from "./api.js"
import { TelegramFormat } from "./format.js"

export interface Link {
  readonly api: TelegramApi.Interface
  /** The bot's username, without the @. */
  readonly bot: string
  readonly groupID: string
  /** Each chat has a topic of its own. Without topics, messages go to the chat used last or the one replied to. */
  readonly topics: boolean
}

type Choice = Extract<Form.Field, { readonly type: "string" | "multiselect" }>

interface Question {
  readonly title: string
  readonly fields: ReadonlyArray<Choice>
  /** The field being asked, and the options ticked on it so far when it takes several. */
  readonly index: number
  readonly ticked: ReadonlyArray<string>
  readonly answer: Form.Answer
}

/** A question or permission request waiting in the group. */
interface Request {
  readonly id: string
  /** The session that asked, which may be a subagent's, and the chat it shows under. */
  readonly asker: Session.ID
  readonly chat: Session.ID
  readonly message: number
  /** What stays in the message once the request is settled. */
  readonly html: string
  readonly question?: Question
}

/** How many of the bot's messages a reply still finds its chat through, where the group has no topics. */
const REPLIES = 500
/** A message that took this long to arrive was sent to a server that was off or asleep. */
const STALE = 10 * 60_000
/** A client that accepts permissions on its own answers at once, before anyone has to be asked here. */
const GRACE = "1 second"

const commands = [
  { command: "chats", description: "Pick a chat, or search them" },
  { command: "new", description: "Start a new chat" },
  { command: "stop", description: "Stop what the agent is doing" },
  { command: "help", description: "How this works" },
]

const watched = [
  Form.Event.Created,
  Form.Event.Replied,
  Form.Event.Cancelled,
  Permission.Event.Asked,
  Permission.Event.Replied,
  SessionEvent.Renamed,
  SessionEvent.Deleted,
  SessionEvent.Step.Started,
  SessionEvent.Execution.Succeeded,
  SessionEvent.Execution.Failed,
  SessionEvent.Execution.Interrupted,
] as const

const outcomes: Record<Permission.Reply, string> = {
  once: "✅ Allowed once",
  always: "✅ Always allowed",
  reject: "🚫 Rejected",
}

const decodeReplies = Schema.decodeUnknownOption(Schema.Array(Schema.Tuple([Schema.Number, Session.ID])))
const decodeSessionID = Schema.decodeUnknownOption(Session.ID)
const decodeReply = Schema.decodeUnknownOption(Permission.Reply)
const decodeFiles = Schema.decodeUnknownOption(Schema.Struct({ files: Schema.Array(FileDiff.Info) }))

/** The bot command `text` starts with, unless it names another bot. A path such as /etc/hosts is no command. */
export const parseCommand = (text: string, bot: string) => {
  const match = /^\/([\w-]+)(?:@(\w+))?(?:\s+([\s\S]*))?$/.exec(text.trim())
  if (!match || (match[2] && match[2].toLowerCase() !== bot.toLowerCase())) return undefined
  return { name: match[1], text: match[3]?.trim() ?? "" }
}

/** Runs the chats of this server in one Telegram group. */
export const make = Effect.fn("TelegramGroup.make")(function* (link: Link) {
  const bus = yield* Bus.Service
  const instances = yield* Instance.Service
  const jobs = yield* Job.Service
  const kv = yield* KV.Service
  const projects = yield* Project.Service
  const sessions = yield* Session.Service

  const keys = {
    current: `telegram:current:${link.groupID}`,
    replies: `telegram:replies:${link.groupID}`,
    topic: (thread: number) => `telegram:topic:${link.groupID}:${thread}`,
    thread: (sessionID: string) => `telegram:thread:${link.groupID}:${sessionID}`,
  }
  const open = new Map<string, Request>()
  /** The message that prompted each busy chat. Its answer replies to it, which notifies even in a muted group. */
  const prompts = new Map<string, number>()
  const stepped = new Set<string>()
  /** Pickers already used, so a second tap doesn't start a second chat. */
  const used = new Set<number>()
  const replies = new Map(Option.getOrElse(decodeReplies(yield* kv.get(keys.replies)), () => []))
  // What the bot posts on its own comes from server events and, on connecting, from what already waits. One at a time,
  // so nothing is asked twice and the messages of one answer stay together.
  const posting = Semaphore.makeUnsafe(1)
  const creating = Semaphore.makeUnsafe(1)

  const sessionAt = (key: string) => Effect.map(kv.get(key), (value) => Option.getOrUndefined(decodeSessionID(value)))

  const topLevel = Effect.fnUntraced(function* (sessionID: Session.ID) {
    let session = yield* sessions.get(sessionID)
    while (session.parentID) session = yield* sessions.get(session.parentID)
    return session
  })

  const inSession =
    (sessionID: Session.ID) =>
    <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      Effect.flatMap(sessions.get(sessionID), (session) => effect.pipe(instances.provide(session)))

  const bind = (sessionID: Session.ID, thread: number) =>
    kv.set(keys.thread(sessionID), thread).pipe(Effect.andThen(kv.set(keys.topic(thread), sessionID)))

  const unbind = Effect.fnUntraced(function* (sessionID: string) {
    const thread = yield* kv.get(keys.thread(sessionID))
    if (typeof thread === "number") yield* kv.remove(keys.topic(thread))
    yield* kv.remove(keys.thread(sessionID))
  })

  const topicOf = (session: Session.Info) =>
    creating.withPermit(
      Effect.gen(function* () {
        const thread = yield* kv.get(keys.thread(session.id))
        if (typeof thread === "number") return thread
        const created = yield* link.api.createTopic(link.groupID, titleOf(session))
        yield* bind(session.id, created)
        return created
      }),
    )

  const topicURL = (thread: number) => `https://t.me/c/${link.groupID.replace(/^-100/, "")}/${thread}`

  const heading = (session: Session.Info) =>
    link.topics ? "" : `<b>${TelegramFormat.text(titleOf(session), 200)}</b>\n`

  /** Posts in a chat: in its topic, or in the group with the chat's name on it. */
  const post = Effect.fnUntraced(function* (
    session: Session.Info,
    message: Omit<Parameters<TelegramApi.Interface["send"]>[0], "chat" | "thread">,
  ) {
    const send = (thread?: number) => link.api.send({ ...message, chat: link.groupID, thread })
    const inTopic = Effect.flatMap(topicOf(session), send)
    const id = yield* link.topics
      ? inTopic.pipe(
          // Someone deleted the topic, so the chat gets another one.
          Effect.catchIf(
            (error) => error.message.includes("thread not found"),
            () => unbind(session.id).pipe(Effect.andThen(inTopic)),
          ),
        )
      : send()
    replies.set(id, session.id)
    for (const old of replies.keys()) {
      if (replies.size <= REPLIES) break
      replies.delete(old)
    }
    yield* kv.set(keys.replies, Array.from(replies))
    return id
  })

  /** Answers a message where it was written. */
  const respond = (message: TelegramApi.Message, html: string, keyboard?: TelegramApi.Keyboard) =>
    link.api.send({
      chat: link.groupID,
      thread: message.is_topic_message ? message.message_thread_id : undefined,
      replyTo: message.message_id,
      html,
      keyboard,
    })

  const lastAnswer = Effect.fnUntraced(function* (sessionID: Session.ID) {
    const [last] = yield* sessions.messages({ sessionID, type: "assistant", order: "desc", limit: 1 })
    if (last?.type !== "assistant") return ""
    return last.content
      .flatMap((part) => (part.type === "text" ? [part.text] : []))
      .join("\n\n")
      .trim()
  })

  const postParts = Effect.fnUntraced(function* (
    session: Session.Info,
    parts: ReadonlyArray<TelegramFormat.Part>,
    replyTo?: number,
  ) {
    for (const [index, part] of parts.entries())
      yield* post(session, index > 0 ? part : { ...part, html: heading(session) + part.html, replyTo })
  })

  const showPermission = Effect.fnUntraced(function* (request: Permission.Request) {
    if (open.has(request.id)) return
    yield* Effect.sleep(GRACE)
    const pending = yield* Permission.Service.use((permission) => permission.get(request.id)).pipe(
      inSession(request.sessionID),
    )
    if (!pending) return
    const session = yield* topLevel(request.sessionID)
    const html = heading(session) + describe(request)
    const message = yield* post(session, {
      html,
      keyboard: [
        [
          { text: "Allow once", callback_data: `p:once:0:${request.id}` },
          ...(request.save?.length ? [{ text: "Always allow", callback_data: `p:always:0:${request.id}` }] : []),
        ],
        [{ text: "Reject", callback_data: `p:reject:0:${request.id}` }],
      ],
    })
    open.set(request.id, { id: request.id, asker: request.sessionID, chat: session.id, message, html })
  })

  const showForm = Effect.fnUntraced(function* (form: Form.Info) {
    // An MCP server's form may belong to no session at all.
    const asker = Option.getOrUndefined(decodeSessionID(form.sessionID))
    if (!asker || open.has(form.id)) return
    const session = yield* topLevel(asker)
    const fields = choices(form)
    if (!fields) {
      // Other forms sign in to services or ask for secrets, which don't belong in a Telegram group.
      const title = TelegramFormat.text(form.title, 300)
      return yield* post(session, { html: `${heading(session)}📝 The agent needs you in OpenCode: <b>${title}</b>` })
    }
    const question: Question = { title: form.title, fields, index: 0, ticked: [], answer: {} }
    const html = heading(session)
    const message = yield* post(session, asking(form.id, html, question))
    open.set(form.id, { id: form.id, asker, chat: session.id, message, html, question })
  })

  const showPending = Effect.fnUntraced(function* (sessionID: Session.ID) {
    const session = yield* sessions.get(sessionID)
    // Forms and permission requests live in memory, so a session whose services aren't running has none.
    if (instances.live && !(yield* instances.live(session))) return
    const waiting = yield* Effect.all({
      forms: Form.Service.use((forms) => forms.list({ sessionID })),
      permissions: Permission.Service.use((permission) => permission.forSession(sessionID)),
    }).pipe(instances.provide(session))
    yield* Effect.forEach(waiting.forms, showForm, { discard: true })
    yield* Effect.forEach(waiting.permissions, showPermission, { discard: true })
  })

  /** Takes a request off the list and its buttons off the message, which then says how it ended. */
  const settle = (request: Request, html: string) => {
    open.delete(request.id)
    return link.api.edit({ chat: link.groupID, message: request.message, html })
  }

  const finished = Effect.fnUntraced(function* (sessionID: Session.ID, error?: { readonly message: string }) {
    const session = yield* sessions.get(sessionID)
    if (session.parentID) return
    const running = yield* SessionBackground.outstanding(
      jobs,
      { get: (id) => sessions.get(id).pipe(Effect.option, Effect.map(Option.getOrUndefined)) },
      sessionID,
      yield* sessions.active,
    )
    // A running subagent's report starts another turn, so this one isn't the last.
    if (!error && running.some((job) => job.kind === "subagent" && job.sessionID === sessionID)) return
    const replyTo = prompts.get(sessionID)
    prompts.delete(sessionID)
    if (!error)
      return yield* postParts(session, TelegramFormat.parts((yield* lastAnswer(sessionID)) || "✅ Done."), replyTo)
    const reason = TelegramFormat.text(error.message || "Unknown error", 1500)
    yield* post(session, { html: `${heading(session)}⚠️ The agent stopped with an error: ${reason}`, replyTo })
  })

  const onEvent = Effect.fnUntraced(function* (event: Bus.SubscribePayload<typeof watched>) {
    if (event.type === "form.created") return yield* showForm(event.data.form)
    if (event.type === "permission.asked") return yield* showPermission(event.data)
    if (event.type === "form.replied" || event.type === "form.cancelled") {
      const request = open.get(event.data.id)
      if (!request) return
      return yield* settle(
        request,
        event.type === "form.replied"
          ? answered(request, event.data.answer)
          : `${request.html}❓ This question was dismissed.`,
      )
    }
    if (event.type === "permission.replied") {
      const request = open.get(event.data.requestID)
      return request && (yield* settle(request, `${request.html}\n\n${outcomes[event.data.reply]}`))
    }
    if (event.type === "session.step.started") return stepped.add(event.data.sessionID)
    if (event.type === "session.renamed") {
      const thread = link.topics ? yield* kv.get(keys.thread(event.data.sessionID)) : undefined
      if (typeof thread !== "number") return
      return yield* link.api.renameTopic(link.groupID, thread, event.data.title).pipe(Effect.ignore)
    }
    if (event.type === "session.deleted") {
      prompts.delete(event.data.sessionID)
      stepped.delete(event.data.sessionID)
      if ((yield* sessionAt(keys.current)) === event.data.sessionID) yield* kv.remove(keys.current)
      return yield* unbind(event.data.sessionID)
    }
    // An interrupted permission request gets no reply of its own; the end of the run is what settles it.
    const left = Array.from(open.values()).filter((request) => request.asker === event.data.sessionID)
    yield* Effect.forEach(left, (request) => settle(request, `${request.html}\n\nNo longer needed.`), { discard: true })
    // A busy period without a model step, such as a revert, is not a finished turn.
    const ran = stepped.delete(event.data.sessionID)
    if (event.type === "session.execution.failed") return yield* finished(event.data.sessionID, event.data.error)
    if (event.type === "session.execution.succeeded" && ran) return yield* finished(event.data.sessionID)
  })

  const attachments = Effect.fnUntraced(function* (message: TelegramApi.Message) {
    // Telegram lists a photo's sizes from the smallest.
    const photo = message.photo?.at(-1)
    const file =
      message.document ?? (photo && { ...photo, file_name: "photo.jpg", mime_type: "image/jpeg", file_size: 0 })
    if (!file) return undefined
    if ((file.file_size ?? 0) > TelegramApi.MAX_FILE)
      return yield* new TelegramApi.ApiError({ code: 400, message: "Telegram lets bots read files up to 20 MB." })
    const data = Buffer.from(yield* link.api.download(file.file_id)).toString("base64")
    return [{ uri: `data:${file.mime_type ?? "application/octet-stream"};base64,${data}`, name: file.file_name }]
  })

  const accepted = Effect.fnUntraced(function* (sessionID: Session.ID, message: TelegramApi.Message) {
    prompts.set(sessionID, message.message_id)
    if (!link.topics) yield* kv.set(keys.current, sessionID)
    yield* link.api.react(link.groupID, message.message_id, "👀").pipe(Effect.ignore)
  })

  const prompt = Effect.fnUntraced(function* (sessionID: Session.ID, message: TelegramApi.Message, text: string) {
    yield* sessions.prompt({ sessionID, text, files: yield* attachments(message) })
    yield* accepted(sessionID, message)
  })

  /** The folders chats worked in most recently, each with its newest chat. */
  const places = Effect.gen(function* () {
    const known = new Map((yield* projects.list()).map((project) => [project.id, project]))
    const recent = (yield* sessions.list({ parentID: null, limit: 200 }).pipe(Effect.orDie)).data
    const newest = new Map(recent.toReversed().map((session) => [session.location.directory, session.id]))
    return (
      recent
        .filter((session) => newest.get(session.location.directory) === session.id)
        // A chat without a project has a folder of its own, which no other chat shares.
        .filter((session) => !session.projectID.startsWith("scratch-"))
        .slice(0, 10)
        .map((session) => {
          const folder = path.basename(session.location.directory)
          const project = known.get(session.projectID)
          if (!project || project.id === Project.ID.global) return { sessionID: session.id, label: folder }
          const name = project.name || path.basename(project.canonical)
          const main = project.canonical === session.location.directory
          return { sessionID: session.id, label: main ? name : `${name} · ${folder}` }
        })
    )
  })

  /** Starts a chat in the folder, and on the model, of `like`, with what `message` says after any /new. */
  const start = Effect.fnUntraced(function* (message: TelegramApi.Message, like: Session.ID) {
    const said = textOf(message)
    const command = parseCommand(said, link.bot)
    const text = command?.name === "new" ? command.text : said
    const sample = yield* sessions.get(like)
    const session = yield* sessions.create({ location: sample.location, model: sample.model })
    const asked = text !== "" || hasFile(message)
    const here = message.is_topic_message ? message.message_thread_id : undefined
    // A topic someone made for this becomes the chat; from anywhere else the chat gets its own.
    const fresh = here !== undefined && (yield* sessionAt(keys.topic(here))) === undefined ? here : undefined
    const thread = link.topics
      ? (fresh ?? (yield* link.api.createTopic(link.groupID, TelegramFormat.shorten(text || "New chat", 60))))
      : undefined
    if (thread !== undefined) yield* bind(session.id, thread)
    if (thread === undefined) yield* kv.set(keys.current, session.id)
    if (asked) yield* prompt(session.id, message, text)
    if (thread === undefined || fresh !== undefined)
      return asked ? "Started a new chat." : "Started a new chat. Send your first message."
    // The answer arrives in another topic, where it can't reply to this message.
    prompts.delete(session.id)
    return `Started a new chat: <a href="${topicURL(thread)}">open its topic</a>.`
  })

  const offer = Effect.fnUntraced(function* (message: TelegramApi.Message) {
    const found = yield* places
    if (found.length === 0)
      return yield* respond(message, "Start a chat in OpenCode first, so the bot knows a project to work in.")
    if (found.length === 1) return yield* respond(message, yield* start(message, found[0].sessionID))
    const buttons = found.map((place) => [{ text: place.label, callback_data: `n:0:0:${place.sessionID}` }])
    return yield* respond(message, "Where should the new chat work?", buttons)
  })

  const list = Effect.fnUntraced(function* (message: TelegramApi.Message, search: string) {
    const input = { parentID: null, archived: false, limit: 10, ...(search && { search }) }
    const found = (yield* sessions.list(input).pipe(Effect.orDie)).data
    if (found.length === 0) return yield* respond(message, search ? "No chat matches that." : "There are no chats yet.")
    const active = yield* sessions.active
    const waiting = new Set(Array.from(open.values(), (request) => request.chat))
    const current = link.topics ? undefined : yield* sessionAt(keys.current)
    const mark = (session: Session.Info) => {
      if (waiting.has(session.id)) return "❓ "
      if (active.has(session.id)) return "⏳ "
      return session.id === current ? "✓ " : ""
    }
    const buttons = yield* Effect.forEach(found, (session) =>
      Effect.gen(function* () {
        const text = mark(session) + TelegramFormat.shorten(titleOf(session), 60)
        const thread = link.topics ? yield* kv.get(keys.thread(session.id)) : undefined
        if (typeof thread === "number") return [{ text, url: topicURL(thread) }]
        return [{ text, callback_data: `c:0:0:${session.id}` }]
      }),
    )
    return yield* respond(message, "Tap a chat to open it. ❓ waits for you, ⏳ is working.", buttons)
  })

  const openChat = Effect.fnUntraced(function* (message: TelegramApi.Message, sessionID: Session.ID) {
    const session = yield* sessions.get(sessionID)
    const last = TelegramFormat.parts((yield* lastAnswer(sessionID)) || "Nothing here yet.").slice(0, 1)
    yield* postParts(session, last)
    yield* posting.withPermit(showPending(sessionID))
    if (link.topics) {
      const url = topicURL(yield* topicOf(session))
      yield* respond(message, `<a href="${url}">Open ${TelegramFormat.text(titleOf(session), 200)}</a>`)
      return undefined
    }
    yield* kv.set(keys.current, sessionID)
    return `Your messages now go to ${titleOf(session)}`
  })

  const help = [
    "<b>OpenCode is connected to this group.</b>",
    "Write a message to prompt the agent, with a photo or file if you like. Its answers, questions and permission requests arrive here.",
    link.topics
      ? "Each chat has its own topic. Make a topic yourself, or write in General, to start a new chat."
      : "Messages go to the chat you used last. Reply to a message to answer in that chat. To give each chat its own topic, use a group with Topics turned on and make the bot an admin that can manage topics.",
    "",
    ...commands.map((item) => `/${item.command} · ${item.description}`),
    "Other OpenCode commands, such as /init, run in the chat you are in.",
  ].join("\n")

  /** The request `message` answers: the one it replies to, or the chat's newest question that takes typed answers. */
  const requestFor = (message: TelegramApi.Message, sessionID: Session.ID | undefined) => {
    const requests = Array.from(open.values())
    const target = requests.find((request) => request.message === message.reply_to_message?.message_id)
    if (target) return target
    return requests.findLast((request) => request.chat === sessionID && request.question && typed(request.question))
  }

  /**
   * Sends an answer and says in the group who gave it. The request leaves the list first, so the event the answer
   * causes doesn't settle it too, and one from another client at the same moment is never credited to this person.
   */
  const submit = <E, R>(request: Request, html: string, by: string, send: Effect.Effect<void, E, R>) =>
    Effect.gen(function* () {
      open.delete(request.id)
      yield* send.pipe(
        inSession(request.asker),
        Effect.tapError(() => link.api.clearKeyboard(link.groupID, request.message).pipe(Effect.ignore)),
      )
      // The answer counts even when someone deleted the message it was given on.
      yield* settle(request, `${html} · ${TelegramFormat.text(by, 100)}`).pipe(Effect.ignore)
    })

  const decide = (request: Request, reply: Permission.Reply, by: string, message?: string) =>
    submit(
      request,
      `${request.html}\n\n${outcomes[reply]}`,
      by,
      Permission.Service.use((permission) =>
        permission.reply({ requestID: Permission.ID.make(request.id), reply, message }),
      ),
    )

  const redraw = (request: Request, question: Question) => {
    open.set(request.id, { ...request, question })
    return link.api.edit({
      chat: link.groupID,
      message: request.message,
      ...asking(request.id, request.html, question),
    })
  }

  /** Fills in the question on screen, then asks the next one or sends the answers. */
  const fill = (request: Request, question: Question, value: Form.Answer[string], by: string) => {
    const answer = { ...question.answer, [question.fields[question.index].key]: value }
    if (question.index + 1 < question.fields.length)
      return redraw(request, { ...question, answer, index: question.index + 1, ticked: [] })
    return submit(
      request,
      answered(request, answer),
      by,
      Form.Service.use((forms) => forms.reply({ id: Form.ID.make(request.id), answer })),
    )
  }

  const onMessage = Effect.fnUntraced(function* (message: TelegramApi.Message) {
    // An admin who stays anonymous writes as the group. Other bots and a linked channel's posts aren't people here.
    const person = message.sender_chat ? message.sender_chat.id === message.chat.id : message.from?.is_bot === false
    const text = textOf(message)
    if (!person || (!text && !hasFile(message))) return
    if (message.date !== undefined && (yield* Clock.currentTimeMillis) - message.date * 1000 > STALE)
      return yield* respond(
        message,
        "OpenCode wasn't running when you sent this, so it was skipped. Send it again to run it.",
      )
    const command = parseCommand(text, link.bot)
    // A command for another bot in the group.
    if (!command && /^\/\w+@/.test(text)) return
    const topic = message.is_topic_message ? message.message_thread_id : undefined
    const sessionID =
      topic === undefined
        ? (replies.get(message.reply_to_message?.message_id ?? 0) ??
          (link.topics ? undefined : yield* sessionAt(keys.current)))
        : yield* sessionAt(keys.topic(topic))
    if (command?.name === "start" || command?.name === "help") return yield* respond(message, help)
    if (command?.name === "chats") return yield* list(message, command.text)
    if (command?.name === "new") return yield* offer(message)
    if (command?.name === "stop") {
      if (!sessionID) return yield* respond(message, "Which chat? Reply /stop to one of its messages.")
      return yield* respond(
        message,
        (yield* sessions.interrupt(sessionID)) ? "Stopped." : "Nothing is running in this chat.",
      )
    }
    if (command) {
      if (!sessionID) return yield* respond(message, "Open a chat with /chats first, then send the command there.")
      yield* sessions.command({ sessionID, command: command.name, text: command.text })
      return yield* accepted(sessionID, message)
    }
    const by = message.from?.first_name ?? "Admin"
    const request = text ? requestFor(message, sessionID) : undefined
    if (request?.question) {
      if (!typed(request.question)) return yield* respond(message, "Tap one of the answers above.")
      const several = request.question.fields[request.question.index].type === "multiselect"
      return yield* fill(request, request.question, several ? [...request.question.ticked, text] : text, by)
    }
    // Words in reply to a permission request turn it down and tell the agent what to do instead.
    if (request) return yield* decide(request, "reject", by, text)
    if (!sessionID) return yield* offer(message)
    return yield* prompt(sessionID, message, text)
  })

  /** Handles a tap, giving what to show the person who tapped. */
  const onCallback = Effect.fnUntraced(function* (callback: TelegramApi.Callback, message: TelegramApi.Message) {
    const [action, first, second, id] = (callback.data ?? "").split(":")
    const sessionID = Option.getOrUndefined(decodeSessionID(id))
    if (action === "c" && sessionID) return yield* openChat(message, sessionID)
    if (action === "n" && sessionID) {
      const source = message.reply_to_message
      if (!source || used.has(message.message_id)) return undefined
      used.add(message.message_id)
      const html = yield* start(source, sessionID)
      yield* link.api.edit({ chat: link.groupID, message: message.message_id, html })
      return undefined
    }
    const request = open.get(id)
    if (!request) {
      yield* link.api.clearKeyboard(link.groupID, message.message_id).pipe(Effect.ignore)
      return "This was already settled."
    }
    const reply = action === "p" ? Option.getOrUndefined(decodeReply(first)) : undefined
    if (reply) yield* decide(request, reply, callback.from.first_name)
    const question = request.question
    // A tap on the question before this one comes from a phone that hasn't caught up.
    if (!question || Number(first) !== question.index) return undefined
    if (action === "d") yield* fill(request, question, question.ticked, callback.from.first_name)
    const field = question.fields[question.index]
    const option = action === "q" ? field.options?.[Number(second)] : undefined
    if (!option) return undefined
    if (field.type === "string") yield* fill(request, question, option.value, callback.from.first_name)
    if (field.type === "multiselect")
      yield* redraw(request, {
        ...question,
        ticked: question.ticked.includes(option.value)
          ? question.ticked.filter((value) => value !== option.value)
          : [...question.ticked, option.value],
      })
    return undefined
  })

  /** Handles one update from the group. What goes wrong is told where it was asked. */
  const handle = Effect.fn("TelegramGroup.handle")(function* (update: TelegramApi.Update) {
    if (update.message) {
      const message = update.message
      yield* onMessage(message).pipe(
        Effect.catch((error) => respond(message, `⚠️ ${TelegramFormat.text(explain(error), 1000)}`)),
      )
    }
    const callback = update.callback_query
    if (!callback?.message) return
    const notice = yield* onCallback(callback, callback.message).pipe(
      Effect.catch((error) => Effect.succeed(explain(error))),
    )
    // Telegram forgets a tap after a while, which leaves nothing to answer.
    yield* link.api.answer(callback.id, notice && TelegramFormat.shorten(notice, 200)).pipe(Effect.ignore)
  })

  const watch = Effect.gen(function* () {
    const listening = yield* bus.subscribe(watched).pipe(
      Stream.runForEach((event) => posting.withPermit(contain(onEvent(event)))),
      Effect.forkScoped({ startImmediately: true }),
    )
    yield* link.api.commands(link.groupID, commands).pipe(Effect.ignore)
    // Asked before the bot connected, and still waiting.
    yield* Effect.forEach(yield* sessions.active, (sessionID) => posting.withPermit(contain(showPending(sessionID))), {
      discard: true,
    })
    return yield* Fiber.join(listening)
  }).pipe(Effect.scoped)

  return { handle, watch, greet: Effect.asVoid(link.api.send({ chat: link.groupID, html: help })) }
})

/** Logs what went wrong with one update or event and goes on, unless the bot lost its token or its group. */
export const contain = <A, E extends { readonly _tag: string; readonly message: string }, R>(
  effect: Effect.Effect<A, E, R>,
): Effect.Effect<void, TelegramApi.ApiError, R> =>
  effect.pipe(
    Effect.asVoid,
    Effect.catch((error) =>
      error instanceof TelegramApi.ApiError && (error.code === 401 || error.code === 403)
        ? Effect.fail(error)
        : Effect.logWarning("telegram update failed", { error: error._tag, message: error.message }),
    ),
    Effect.catchDefect((defect) => Effect.logWarning("telegram update failed", { defect })),
  )

const titleOf = (session: Session.Info) => session.title || "New chat"

const textOf = (message: TelegramApi.Message) => (message.text ?? message.caption ?? "").trim()

const hasFile = (message: TelegramApi.Message) => message.photo !== undefined || message.document !== undefined

/** The fields of a form the bot can ask: questions with answers to pick or type. */
function choices(form: Form.Info) {
  if (form.metadata?.kind !== "question") return undefined
  const fields = form.fields.filter(
    (field): field is Choice => (field.type === "string" || field.type === "multiselect") && !field.when,
  )
  return fields.length === form.fields.length ? fields : undefined
}

/** Whether the question on screen takes an answer of one's own. */
const typed = (question: Question) => {
  const field = question.fields[question.index]
  return field.custom === true || !field.options?.length
}

function asking(id: string, heading: string, question: Question) {
  const field = question.fields[question.index]
  const options = field.options ?? []
  const several = field.type === "multiselect"
  const count = question.fields.length > 1 ? ` (${question.index + 1} of ${question.fields.length})` : ""
  // However many options there are, the message stays within Telegram's 4096 characters.
  const width = Math.floor(2200 / Math.max(options.length, 1))
  const hints = [
    ...(options.length > 0 ? [several ? "tick what applies, then tap Done" : "tap an answer"] : []),
    ...(typed(question) ? ["reply with your own"] : []),
  ].join(", or ")
  return {
    html: [
      `${heading}❓ <b>${TelegramFormat.text(field.description || field.title || question.title, 1200)}</b>${count}`,
      ...options.map(
        (option) =>
          `• ${TelegramFormat.text(option.description ? `${option.label}: ${option.description}` : option.label, width)}`,
      ),
      `<i>${hints[0].toUpperCase()}${hints.slice(1)}.</i>`,
    ].join("\n"),
    keyboard: [
      ...options.map((option, index) => [
        {
          text: `${several ? (question.ticked.includes(option.value) ? "☑ " : "☐ ") : ""}${TelegramFormat.shorten(option.label, 60)}`,
          callback_data: `q:${question.index}:${index}:${id}`,
        },
      ]),
      ...(several && options.length > 0 ? [[{ text: "Done", callback_data: `d:${question.index}:0:${id}` }]] : []),
    ],
  }
}

function answered(request: Request, answer: Form.Answer) {
  const fields = request.question?.fields ?? []
  const width = Math.floor(1700 / Math.max(fields.length, 1))
  const lines = fields.map((field) => {
    const value = answer[field.key]
    const words = Array.isArray(value) ? value.join(", ") : String(value ?? "")
    const title = TelegramFormat.text(field.description || field.title || "", width)
    return `❓ ${title}\n✅ <b>${TelegramFormat.text(words || "No answer", width)}</b>`
  })
  return request.html + lines.join("\n")
}

function describe(request: Permission.Request) {
  const files = Option.getOrUndefined(decodeFiles(request.metadata))?.files ?? []
  const diff = files.map((file) => file.patch).join("\n")
  const always = request.save?.join(", ")
  return [
    `🔐 The agent wants to use <b>${TelegramFormat.text(request.action, 100)}</b>`,
    `<pre>${TelegramFormat.text(request.resources.join("\n"), 1200)}</pre>`,
    ...(diff ? [`<pre><code class="language-diff">${TelegramFormat.text(diff, 1700)}</code></pre>`] : []),
    ...(request.message ? [TelegramFormat.text(request.message, 300)] : []),
    ...(always ? [`<i>Always allow covers</i> <code>${TelegramFormat.text(always, 300)}</code>`] : []),
  ].join("\n")
}

function explain(error: { readonly _tag: string; readonly message: string }) {
  if (error._tag === "Session.NotFoundError") return "This chat was deleted."
  if (["Permission.NotFoundError", "Form.NotFoundError", "Form.AlreadySettledError"].includes(error._tag))
    return "This was already settled."
  return error.message || "That didn't work."
}
