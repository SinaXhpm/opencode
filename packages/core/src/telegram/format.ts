export * as TelegramFormat from "./format.js"

/** Telegram refuses a message past 4096 UTF-16 units of visible text; this leaves room for a header. */
const LIMIT = 3800
/** How many messages one answer may take. Telegram allows about 20 a minute in a group. */
const MAX_PARTS = 6

export interface Part {
  readonly html: string
  /** The Markdown it came from, for when Telegram can't parse the HTML. */
  readonly plain: string
}

export const escape = (text: string) => text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")

/** `text` cut to `length` UTF-16 units, never through the middle of a character. */
export const shorten = (text: string, length: number) => {
  if (text.length <= length) return text
  const cut = text.slice(0, length - 1)
  return `${/[\uD800-\uDBFF]$/.test(cut) ? cut.slice(0, -1) : cut}…`
}

/** Plain text for Telegram's HTML, cut to `length` before escaping so no entity is split. */
export const text = (value: string, length: number) => escape(shorten(value, length))

/** An answer's Markdown as the messages that show it, cut between lines with code blocks kept closed. */
export const parts = (markdown: string): ReadonlyArray<Part> => {
  const all = split(markdown.trim()).map((plain) => ({ plain, html: html(plain) }))
  if (all.length <= MAX_PARTS) return all
  const cut = "… Open the chat in OpenCode to read the rest."
  return [...all.slice(0, MAX_PARTS), { plain: cut, html: cut }]
}

const fence = /^\s*(`{3,}|~{3,})\s*([\w+#.-]*)/

function split(markdown: string) {
  const chunks: string[] = []
  let lines: string[] = []
  let size = 0
  let open: string | undefined
  const flush = () => {
    if (lines.length === 0) return
    chunks.push([...lines, ...(open ? [fenceOf(open)] : [])].join("\n"))
    lines = open ? [open] : []
    size = open ? open.length + 1 : 0
  }
  for (const line of markdown.split("\n").flatMap(pieces)) {
    const mark = fence.test(line)
    // A closing fence stays with its block: alone in the next message it would make an empty one, which Telegram refuses.
    if (size + line.length + 1 > LIMIT && !(open && mark)) flush()
    lines.push(line)
    size += line.length + 1
    if (mark) open = open ? undefined : line
  }
  open = undefined
  flush()
  return chunks
}

const fenceOf = (line: string) => fence.exec(line)?.[1] ?? "```"

// A single line longer than a message, such as minified output, has no better place to be cut.
const pieces = (line: string): string[] => {
  const widest = LIMIT - 200
  if (line.length <= widest) return [line]
  const end = /[\uD800-\uDBFF]/.test(line[widest - 1]) ? widest - 1 : widest
  return [line.slice(0, end), ...pieces(line.slice(end))]
}

/** Markdown as the subset of HTML Telegram shows. What it has no tag for, such as a table, keeps its layout as code. */
export function html(markdown: string) {
  const out: string[] = []
  let code: { language: string; lines: string[] } | undefined
  let table: string[] = []
  const endTable = () => {
    if (table.length > 0) out.push(`<pre>${escape(table.join("\n"))}</pre>`)
    table = []
  }
  const endCode = () => {
    if (!code) return
    const body = escape(code.lines.join("\n"))
    out.push(code.language ? `<pre><code class="language-${code.language}">${body}</code></pre>` : `<pre>${body}</pre>`)
    code = undefined
  }
  for (const line of markdown.split("\n")) {
    const mark = fence.exec(line)
    if (code) {
      if (mark) endCode()
      else code.lines.push(line)
      continue
    }
    if (mark) {
      endTable()
      code = { language: mark[2], lines: [] }
      continue
    }
    if (/^\s*\|/.test(line)) {
      table.push(line)
      continue
    }
    endTable()
    const heading = /^#{1,6}\s+(.+)$/.exec(line)
    out.push(
      heading ? `<b>${inline(heading[1].replaceAll("**", ""))}</b>` : inline(line.replace(/^(\s*)[-*+] /, "$1• ")),
    )
  }
  endCode()
  endTable()
  return out.join("\n")
}

// Code spans keep their characters as they are, so everything else is styled around them.
const inline = (line: string) =>
  line
    .split(/(`[^`]+`)/)
    .map((part, index) => (index % 2 ? `<code>${escape(part.slice(1, -1))}</code>` : styled(escape(part))))
    .join("")

const styled = (text: string) =>
  text
    .replace(/\[([^\]]+)\]\((https?:\/\/[^\s)"]+)\)/g, '<a href="$2">$1</a>')
    // A link into the project opens nothing from Telegram, so only its words stay.
    .replace(/\[([^\]]+)\]\((?!https?:)[^)\s]+\)/g, "$1")
    .replace(/\*\*(\S(?:.*?\S)?)\*\*/g, "<b>$1</b>")
    .replace(/~~(\S(?:.*?\S)?)~~/g, "<s>$1</s>")
    .replace(/(^|[\s(])\*(?=\S)([^*\n]+?)\*(?=$|[\s).,;:!?])/g, "$1<i>$2</i>")
