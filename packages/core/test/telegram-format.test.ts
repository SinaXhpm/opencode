import { describe, expect, test } from "bun:test"
import { TelegramFormat } from "@opencode/core/telegram/format"

describe("TelegramFormat", () => {
  test("turns Markdown into the HTML Telegram shows", () => {
    expect(
      TelegramFormat.html(
        [
          "## Result **now**",
          "- **Bold**, *italic*, ~~gone~~ and `a < b && c`",
          "* [docs](https://example.com/a?b=1&c=2) and [login.ts:4](src/login.ts#L4)",
          "2 * 3 * 4 stays, and so does snake_case_name",
        ].join("\n"),
      ),
    ).toBe(
      [
        "<b>Result now</b>",
        "• <b>Bold</b>, <i>italic</i>, <s>gone</s> and <code>a &lt; b &amp;&amp; c</code>",
        '• <a href="https://example.com/a?b=1&amp;c=2">docs</a> and login.ts:4',
        "2 * 3 * 4 stays, and so does snake_case_name",
      ].join("\n"),
    )
  })

  test("keeps code and tables as they are", () => {
    expect(TelegramFormat.html("```ts\nconst a = `**x**`\n```\n| a | b |\n|---|---|\n| 1 | <2> |\nend")).toBe(
      '<pre><code class="language-ts">const a = `**x**`</code></pre>\n<pre>| a | b |\n|---|---|\n| 1 | &lt;2&gt; |</pre>\nend',
    )
    // An answer cut off inside a code block still closes it.
    expect(TelegramFormat.html("```\nx")).toBe("<pre>x</pre>")
  })

  test("splits a long answer between lines, with code blocks closed and opened again", () => {
    const line = `const value = "${"x".repeat(80)}"`
    const parts = TelegramFormat.parts(`Before\n\`\`\`ts\n${Array.from({ length: 90 }, () => line).join("\n")}\n\`\`\``)
    expect(parts.length).toBe(3)
    for (const part of parts) {
      expect(part.plain.length).toBeLessThan(4096)
      expect(part.html.match(/<pre>/g)).toHaveLength(1)
      expect(part.html).toEndWith("</code></pre>")
    }
    expect(parts.flatMap((part) => part.plain.split("\n")).filter((item) => item === line)).toHaveLength(90)
  })

  test("never sends a code block with nothing in it", () => {
    // Every length around the limit, so one of them puts the closing fence just past it.
    for (let length = 3700; length < 3900; length++) {
      const code = Array.from({ length: Math.ceil(length / 100) }, () => "y".repeat(99))
        .join("\n")
        .slice(0, length)
      const parts = TelegramFormat.parts(`\`\`\`ts\n${code}\n\`\`\``)
      expect(parts.filter((part) => part.html.includes("></code>"))).toEqual([])
    }
  })

  test("cuts lines and answers that are too long without breaking a character", () => {
    const wide = TelegramFormat.parts("😀".repeat(4000))
    expect(wide.map((part) => part.plain).join("")).toBe("😀".repeat(4000))
    expect(wide.every((part) => part.plain.length < 4096 && part.plain.isWellFormed())).toBe(true)

    const endless = TelegramFormat.parts(
      Array.from({ length: 2000 }, (_, index) => `Line ${index} ${"z".repeat(50)}`).join("\n"),
    )
    expect(endless).toHaveLength(7)
    expect(endless.at(-1)?.plain).toContain("Open the chat in OpenCode")
    expect(TelegramFormat.shorten("ab😀cd", 4)).toBe("ab…")
    expect(TelegramFormat.text("<b>&", 10)).toBe("&lt;b&gt;&amp;")
  })
})
