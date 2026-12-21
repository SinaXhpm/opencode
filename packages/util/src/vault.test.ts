import { describe, expect, test } from "bun:test"
import { Vault } from "./vault.js"

const reason = (promise: Promise<unknown>) =>
  promise.then(
    () => undefined,
    (error: unknown) => (error instanceof Vault.VaultError ? error.reason : error),
  )

describe("Vault", () => {
  test("opens what it sealed, across segment boundaries and when empty", async () => {
    // 64 KiB segments: an empty file, one exactly full segment, and two and a half segments.
    const sizes = [0, 64 * 1024, 160 * 1024 + 7]
    const sealed = await Promise.all(
      sizes.map(async (size) => {
        const data = new Uint8Array(size).map((_, index) => index % 251)
        const vault = await Vault.seal({ kind: "accounts", password: "correct horse", data })
        return { data, vault }
      }),
    )
    // Each Argon2id derivation takes about half a second, so the files open side by side.
    const opened = await Promise.all(
      sealed.map((item) => Vault.open({ kind: "accounts", password: "correct horse", data: item.vault })),
    )
    expect(sealed.map((item) => Vault.is(item.vault))).toEqual([true, true, true])
    expect(opened).toEqual(sealed.map((item) => Buffer.from(item.data)))
  })

  test("refuses a wrong password, another kind, and plain JSON", async () => {
    const vault = await Vault.seal({ kind: "accounts", password: "pässword", data: Buffer.from("[]") })
    expect(await reason(Vault.open({ kind: "accounts", password: "password", data: vault }))).toBe("password")
    expect(await reason(Vault.open({ kind: "browser-profile", password: "pässword", data: vault }))).toBe("kind")
    expect(Vault.is(Buffer.from("[]"))).toBe(false)
    expect(await reason(Vault.open({ kind: "accounts", password: "pässword", data: Buffer.from("[]") }))).toBe(
      "format",
    )
  })

  test("refuses a file cut at a segment boundary or with a changed header", async () => {
    const vault = await Vault.seal({ kind: "accounts", password: "pw", data: new Uint8Array(100 * 1024) })
    // The header is 8 + 1 + "accounts" + 1 + 12 + 16 + 7 bytes; the first segment is 64 KiB plus its tag.
    const header = 8 + 1 + 8 + 1 + 12 + 16 + 7
    const truncated = vault.subarray(0, header + 64 * 1024 + 16)
    const passes = Buffer.from(vault)
    passes.writeUInt32BE(2, 8 + 1 + 8 + 1 + 4)
    expect(
      await Promise.all(
        [truncated, passes].map((data) => reason(Vault.open({ kind: "accounts", password: "pw", data }))),
      ),
    ).toEqual(["password", "password"])
    const memory = Buffer.from(vault)
    memory.writeUInt32BE(4 * 1024 * 1024, 8 + 1 + 8 + 1)
    expect(await reason(Vault.open({ kind: "accounts", password: "pw", data: memory }))).toBe("format")
  })
})
