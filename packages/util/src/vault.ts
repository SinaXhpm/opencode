export * as Vault from "./vault.js"

import { argon2, createCipheriv, createDecipheriv, randomBytes } from "node:crypto"

/**
 * A password-encrypted file that the CLI and the desktop app both read and write (`OCVAULT` version 1).
 *
 * The password goes through Argon2id (RFC 9106's second recommended setting: 64 MiB, 3 passes, 4 lanes) into an
 * AES-256-GCM key. The data is cut into 64 KiB segments, each sealed on its own with a nonce of a random 7-byte prefix,
 * a 32-bit segment counter and a last-segment flag (the STREAM construction), so a large file can be read and written
 * in pieces and a reordered, truncated or extended file fails to open. Every segment authenticates the whole header,
 * so a file of one kind can't be opened as another and its key-derivation settings can't be changed.
 *
 * The desktop app's copy lives in `packages/desktop/crates/opencode-vault`; keep the two byte-for-byte identical.
 *
 * ```text
 * "OCVAULT" 0x01 | kind length (u8) | kind (ASCII) | 0x01 (Argon2id v1.3) | memory KiB (u32 BE) | passes (u32 BE)
 * | lanes (u32 BE) | salt (16) | nonce prefix (7) | segments: ciphertext + 16-byte tag
 * ```
 */
const magic = Buffer.from("OCVAULT\x01", "latin1")
const argon2id = 1
const segment = 64 * 1024
const tag = 16
const defaults = { memory: 64 * 1024, passes: 3, parallelism: 4 }

/** What a vault holds; a vault opens only as the kind it was written as. */
export type Kind = "accounts" | "browser-profile"

export class VaultError extends Error {
  constructor(
    readonly reason: "format" | "kind" | "password",
    message: string,
  ) {
    super(message)
    this.name = "VaultError"
  }
}

/** Whether `data` starts like a vault, so a reader can tell it from an older plain export. */
export const is = (data: Uint8Array) =>
  data.length >= magic.length && Buffer.from(data.buffer, data.byteOffset, magic.length).equals(magic)

/** Encrypts `data` under `password`. */
export async function seal(input: { readonly kind: Kind; readonly password: string; readonly data: Uint8Array }) {
  const salt = randomBytes(16)
  const header = Buffer.concat([
    magic,
    Buffer.from([input.kind.length]),
    Buffer.from(input.kind, "ascii"),
    Buffer.from([argon2id]),
    u32(defaults.memory),
    u32(defaults.passes),
    u32(defaults.parallelism),
    salt,
    randomBytes(7),
  ])
  const key = await derive(input.password, salt, defaults)
  const count = Math.max(1, Math.ceil(input.data.length / segment))
  const segments = Array.from({ length: count }, (_, index) => {
    const cipher = createCipheriv("aes-256-gcm", key, nonce(header, index, index === count - 1))
    cipher.setAAD(header)
    const plaintext = input.data.subarray(index * segment, (index + 1) * segment)
    return Buffer.concat([cipher.update(plaintext), cipher.final(), cipher.getAuthTag()])
  })
  return Buffer.concat([header, ...segments])
}

/** Decrypts a vault of `kind`. Fails with a `VaultError` on a damaged file, another kind or a wrong password. */
export async function open(input: { readonly kind: Kind; readonly password: string; readonly data: Uint8Array }) {
  const data = Buffer.from(input.data.buffer, input.data.byteOffset, input.data.byteLength)
  const header = readHeader(data)
  if (header.kind !== input.kind)
    throw new VaultError("kind", `This file holds ${header.kind === "accounts" ? "accounts" : "a browser profile"}`)
  const key = await derive(input.password, header.salt, header)
  const body = data.subarray(header.bytes.length)
  const count = Math.max(1, Math.ceil(body.length / (segment + tag)))
  const plaintext = Array.from({ length: count }, (_, index) => {
    const sealed = body.subarray(index * (segment + tag), (index + 1) * (segment + tag))
    if (sealed.length < tag) throw new VaultError("format", "The file is cut short")
    const decipher = createDecipheriv("aes-256-gcm", key, nonce(header.bytes, index, index === count - 1))
    decipher.setAAD(header.bytes)
    decipher.setAuthTag(sealed.subarray(sealed.length - tag))
    return Buffer.concat([decipher.update(sealed.subarray(0, sealed.length - tag)), finish(decipher, index)])
  })
  return Buffer.concat(plaintext)
}

function readHeader(data: Buffer) {
  if (!is(data)) throw new VaultError("format", "Not an OpenCode encrypted file, or one from a newer version")
  const kindLength = data[magic.length]
  const kindEnd = magic.length + 1 + (kindLength ?? 0)
  const end = kindEnd + 1 + 12 + 16 + 7
  if (kindLength === undefined || data.length < end) throw new VaultError("format", "The file is cut short")
  if (data[kindEnd] !== argon2id) throw new VaultError("format", "The file uses an unknown password scheme")
  const header = {
    bytes: data.subarray(0, end),
    kind: data.subarray(magic.length + 1, kindEnd).toString("ascii"),
    memory: data.readUInt32BE(kindEnd + 1),
    passes: data.readUInt32BE(kindEnd + 5),
    parallelism: data.readUInt32BE(kindEnd + 9),
    salt: data.subarray(kindEnd + 13, kindEnd + 29),
  }
  // Bounds keep a crafted file from asking for unbounded memory or time before the password is even checked.
  if (header.memory < 8 * 1024 || header.memory > 1024 * 1024 || header.memory < 8 * header.parallelism)
    throw new VaultError("format", "The file asks for an unsupported amount of memory")
  if (header.passes < 1 || header.passes > 16 || header.parallelism < 1 || header.parallelism > 16)
    throw new VaultError("format", "The file uses unsupported password settings")
  return header
}

// GCM only checks the tag in `final`, so a wrong key surfaces here; on the first segment it is the password.
function finish(decipher: ReturnType<typeof createDecipheriv>, index: number) {
  try {
    return decipher.final()
  } catch {
    throw index === 0
      ? new VaultError("password", "Wrong password, or the file is damaged")
      : new VaultError("format", "The file is damaged")
  }
}

const derive = (
  password: string,
  salt: Uint8Array,
  params: { readonly memory: number; readonly passes: number; readonly parallelism: number },
) =>
  new Promise<Buffer>((resolve, reject) =>
    argon2(
      "argon2id",
      {
        message: Buffer.from(password, "utf8"),
        nonce: salt,
        memory: params.memory,
        passes: params.passes,
        parallelism: params.parallelism,
        tagLength: 32,
      },
      (error, key) => (error ? reject(error) : resolve(key)),
    ),
  )

const nonce = (header: Buffer, index: number, last: boolean) =>
  Buffer.concat([header.subarray(header.length - 7), u32(index), Buffer.from([last ? 1 : 0])])

const u32 = (value: number) => {
  const bytes = Buffer.alloc(4)
  bytes.writeUInt32BE(value)
  return bytes
}
