//! Password-encrypted `OCVAULT` files, the format the CLI's `opencode auth export` writes
//! (`packages/util/src/vault.ts`); keep the two byte-for-byte identical.
//!
//! The password goes through Argon2id (RFC 9106's second recommended setting: 64 MiB, 3 passes,
//! 4 lanes) into an AES-256-GCM key. The data is cut into 64 KiB segments, each sealed on its own
//! with a nonce of a random 7-byte prefix, a 32-bit segment counter and a last-segment flag (the
//! STREAM construction), so a large file is read and written in pieces and a reordered, truncated
//! or extended file fails to open. Every segment authenticates the whole header, so a file of one
//! kind can't be opened as another and its key-derivation settings can't be changed.
//!
//! ```text
//! "OCVAULT" 0x01 | kind length (u8) | kind (ASCII) | 0x01 (Argon2id v1.3) | memory KiB (u32 BE)
//! | passes (u32 BE) | lanes (u32 BE) | salt (16) | nonce prefix (7) | segments: ciphertext + tag
//! ```

#![forbid(unsafe_code)]

use std::fmt;
use std::io::{self, Read, Write};

use aes_gcm::aead::{Aead, KeyInit, Payload};
use aes_gcm::{Aes256Gcm, Key, Nonce};

const MAGIC: &[u8; 8] = b"OCVAULT\x01";
const ARGON2ID: u8 = 1;
/// Plaintext bytes per segment.
const SEGMENT: usize = 64 * 1024;
const TAG: usize = 16;
const SALT: usize = 16;
const PREFIX: usize = 7;
const MEMORY_KIB: u32 = 64 * 1024;
const PASSES: u32 = 3;
const LANES: u32 = 4;

/// What a vault holds; a vault opens only as the kind it was written as.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Kind {
    /// Saved provider accounts: the JSON array `GET /api/credential` returns.
    Accounts,
    /// The built-in browser's profile folder.
    BrowserProfile,
}

impl Kind {
    const fn as_str(self) -> &'static str {
        match self {
            Self::Accounts => "accounts",
            Self::BrowserProfile => "browser-profile",
        }
    }
}

/// Why a vault didn't open.
#[derive(Debug)]
pub enum Error {
    /// Not a vault, a vault from a newer version, or one with settings this build refuses.
    Format(&'static str),
    /// A vault of another kind, such as a browser profile offered as accounts.
    Kind(Box<str>),
    /// The first segment didn't authenticate: a wrong password (or a damaged start).
    Password,
    /// A later segment didn't authenticate, or the file ends early.
    Damaged,
    Io(io::Error),
}

impl fmt::Display for Error {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Format(why) => f.write_str(why),
            Self::Kind(kind) => write!(f, "this file holds {kind}, not what was asked for"),
            Self::Password => f.write_str("wrong password, or the file is damaged"),
            Self::Damaged => f.write_str("the file is damaged"),
            Self::Io(error) => write!(f, "{error}"),
        }
    }
}

impl std::error::Error for Error {}

impl From<io::Error> for Error {
    fn from(error: io::Error) -> Self {
        Self::Io(error)
    }
}

impl From<Error> for io::Error {
    fn from(error: Error) -> Self {
        match error {
            Error::Io(error) => error,
            other => io::Error::new(io::ErrorKind::InvalidData, other),
        }
    }
}

/// Whether `data` starts like a vault, to tell one from an older plain export.
pub fn is_vault(data: &[u8]) -> bool {
    data.starts_with(MAGIC)
}

/// Encrypts `data` in memory, for small payloads such as accounts.
pub fn seal(kind: Kind, password: &str, data: &[u8]) -> io::Result<Vec<u8>> {
    let mut out = Vec::with_capacity(data.len() + data.len() / SEGMENT * TAG + 128);
    let mut writer = Writer::new(&mut out, kind, password)?;
    writer.write_all(data)?;
    writer.finish()?;
    Ok(out)
}

/// Decrypts a vault of `kind` held in memory.
pub fn open(kind: Kind, password: &str, data: &[u8]) -> Result<Vec<u8>, Error> {
    let mut input = data;
    let mut reader = Reader::new(&mut input, kind, password)?;
    let mut out = Vec::with_capacity(data.len());
    reader.read_to_end(&mut out).map_err(unwrap_io)?;
    Ok(out)
}

/// Writes a vault: everything written goes into sealed segments, and [`Writer::finish`] seals the
/// last one. Dropping a writer without finishing leaves a file that fails to open.
pub struct Writer<'w> {
    out: &'w mut dyn Write,
    cipher: Aes256Gcm,
    header: Box<[u8]>,
    counter: u32,
    pending: Vec<u8>,
}

impl<'w> Writer<'w> {
    pub fn new(out: &'w mut dyn Write, kind: Kind, password: &str) -> io::Result<Self> {
        let mut salt = [0u8; SALT];
        let mut prefix = [0u8; PREFIX];
        getrandom::fill(&mut salt).map_err(io::Error::other)?;
        getrandom::fill(&mut prefix).map_err(io::Error::other)?;
        let header = header(kind, MEMORY_KIB, PASSES, LANES, &salt, &prefix);
        let cipher = derive(password, &salt, MEMORY_KIB, PASSES, LANES)?;
        out.write_all(&header)?;
        Ok(Self { out, cipher, header, counter: 0, pending: Vec::with_capacity(SEGMENT) })
    }

    /// Seals the last segment, which may be empty, and flushes.
    pub fn finish(mut self) -> io::Result<()> {
        self.seal_segment(true)?;
        self.out.flush()
    }

    fn seal_segment(&mut self, last: bool) -> io::Result<()> {
        let nonce = nonce(&self.header, self.counter, last);
        let sealed = self
            .cipher
            .encrypt(&Nonce::from(nonce), Payload { msg: &self.pending, aad: &self.header })
            .map_err(|_| io::Error::other("vault segment could not be sealed"))?;
        self.out.write_all(&sealed)?;
        self.pending.clear();
        self.counter = self
            .counter
            .checked_add(1)
            .ok_or_else(|| io::Error::other("vault is larger than 256 TiB"))?;
        Ok(())
    }
}

impl Write for Writer<'_> {
    fn write(&mut self, data: &[u8]) -> io::Result<usize> {
        // A full segment is sealed only once more data arrives, so the last one is always known.
        if self.pending.len() == SEGMENT && !data.is_empty() {
            self.seal_segment(false)?;
        }
        let take = data.len().min(SEGMENT - self.pending.len());
        self.pending.extend_from_slice(&data[..take]);
        Ok(take)
    }

    fn flush(&mut self) -> io::Result<()> {
        self.out.flush()
    }
}

/// Reads a vault. [`Reader::new`] checks the password on the first segment, so a wrong one fails
/// before any data is handed out; a later damaged segment fails the read that reaches it.
pub struct Reader<'r> {
    input: &'r mut dyn Read,
    cipher: Aes256Gcm,
    header: Box<[u8]>,
    counter: u32,
    plain: Vec<u8>,
    at: usize,
    /// The first byte of the next segment, read to learn that the current one wasn't the last.
    carry: Option<u8>,
    done: bool,
}

impl<'r> Reader<'r> {
    pub fn new(input: &'r mut dyn Read, kind: Kind, password: &str) -> Result<Self, Error> {
        let parsed = read_header(input)?;
        if &*parsed.kind != kind.as_str() {
            return Err(Error::Kind(parsed.kind));
        }
        let cipher = derive(password, &parsed.salt, parsed.memory, parsed.passes, parsed.lanes)?;
        let mut reader = Self {
            input,
            cipher,
            header: parsed.bytes,
            counter: 0,
            plain: Vec::with_capacity(SEGMENT),
            at: 0,
            carry: None,
            done: false,
        };
        reader.next_segment()?;
        Ok(reader)
    }

    fn next_segment(&mut self) -> Result<(), Error> {
        let mut sealed = Vec::with_capacity(SEGMENT + TAG);
        sealed.extend(self.carry.take());
        let wanted = SEGMENT + TAG - sealed.len();
        (&mut *self.input).take(wanted as u64).read_to_end(&mut sealed)?;
        // A full segment is the last one only when nothing follows it.
        let last = sealed.len() < SEGMENT + TAG || {
            let mut byte = [0u8; 1];
            let read = read_some(self.input, &mut byte)?;
            self.carry = (read == 1).then_some(byte[0]);
            read == 0
        };
        if sealed.len() < TAG {
            return Err(if self.counter == 0 { Error::Format("the file is cut short") } else { Error::Damaged });
        }
        let nonce = nonce(&self.header, self.counter, last);
        self.plain = self
            .cipher
            .decrypt(&Nonce::from(nonce), Payload { msg: &sealed, aad: &self.header })
            .map_err(|_| if self.counter == 0 { Error::Password } else { Error::Damaged })?;
        self.at = 0;
        self.done = last;
        self.counter = self.counter.checked_add(1).ok_or(Error::Damaged)?;
        Ok(())
    }
}

impl Read for Reader<'_> {
    fn read(&mut self, out: &mut [u8]) -> io::Result<usize> {
        while self.at == self.plain.len() {
            if self.done || out.is_empty() {
                return Ok(0);
            }
            self.next_segment()?;
        }
        let count = out.len().min(self.plain.len() - self.at);
        out[..count].copy_from_slice(&self.plain[self.at..self.at + count]);
        self.at += count;
        Ok(count)
    }
}

struct Header {
    bytes: Box<[u8]>,
    kind: Box<str>,
    memory: u32,
    passes: u32,
    lanes: u32,
    salt: [u8; SALT],
}

fn header(kind: Kind, memory: u32, passes: u32, lanes: u32, salt: &[u8; SALT], prefix: &[u8; PREFIX]) -> Box<[u8]> {
    let kind = kind.as_str().as_bytes();
    let mut bytes = Vec::with_capacity(MAGIC.len() + 1 + kind.len() + 1 + 12 + SALT + PREFIX);
    bytes.extend_from_slice(MAGIC);
    bytes.push(kind.len() as u8);
    bytes.extend_from_slice(kind);
    bytes.push(ARGON2ID);
    bytes.extend_from_slice(&memory.to_be_bytes());
    bytes.extend_from_slice(&passes.to_be_bytes());
    bytes.extend_from_slice(&lanes.to_be_bytes());
    bytes.extend_from_slice(salt);
    bytes.extend_from_slice(prefix);
    bytes.into_boxed_slice()
}

fn read_header(input: &mut dyn Read) -> Result<Header, Error> {
    let mut start = [0u8; 9];
    read_exact(input, &mut start)?;
    if &start[..8] != MAGIC {
        return Err(Error::Format("not an OpenCode encrypted file, or one from a newer version"));
    }
    let mut rest = vec![0u8; start[8] as usize + 1 + 12 + SALT + PREFIX];
    read_exact(input, &mut rest)?;
    let kind_len = start[8] as usize;
    let kind = std::str::from_utf8(&rest[..kind_len]).map_err(|_| Error::Format("the file names no kind"))?;
    if rest[kind_len] != ARGON2ID {
        return Err(Error::Format("the file uses an unknown password scheme"));
    }
    let field = |at: usize| u32::from_be_bytes([rest[at], rest[at + 1], rest[at + 2], rest[at + 3]]);
    let (memory, passes, lanes) = (field(kind_len + 1), field(kind_len + 5), field(kind_len + 9));
    // Bounds keep a crafted file from asking for unbounded memory or time before the password is
    // checked; they match the CLI's.
    if !(8 * 1024..=1024 * 1024).contains(&memory) || memory < 8 * lanes {
        return Err(Error::Format("the file asks for an unsupported amount of memory"));
    }
    if !(1..=16).contains(&passes) || !(1..=16).contains(&lanes) {
        return Err(Error::Format("the file uses unsupported password settings"));
    }
    let mut salt = [0u8; SALT];
    salt.copy_from_slice(&rest[kind_len + 13..kind_len + 13 + SALT]);
    let mut bytes = Vec::with_capacity(start.len() + rest.len());
    bytes.extend_from_slice(&start);
    bytes.extend_from_slice(&rest);
    Ok(Header { kind: kind.into(), bytes: bytes.into_boxed_slice(), memory, passes, lanes, salt })
}

fn derive(password: &str, salt: &[u8], memory: u32, passes: u32, lanes: u32) -> io::Result<Aes256Gcm> {
    let params = argon2::Params::new(memory, passes, lanes, Some(32))
        .map_err(|error| io::Error::new(io::ErrorKind::InvalidInput, error.to_string()))?;
    let mut key = [0u8; 32];
    argon2::Argon2::new(argon2::Algorithm::Argon2id, argon2::Version::V0x13, params)
        .hash_password_into(password.as_bytes(), salt, &mut key)
        .map_err(|error| io::Error::other(error.to_string()))?;
    let cipher = Aes256Gcm::new(&Key::<Aes256Gcm>::from(key));
    key.fill(0);
    Ok(cipher)
}

fn nonce(header: &[u8], counter: u32, last: bool) -> [u8; 12] {
    let mut nonce = [0u8; 12];
    nonce[..PREFIX].copy_from_slice(&header[header.len() - PREFIX..]);
    nonce[PREFIX..PREFIX + 4].copy_from_slice(&counter.to_be_bytes());
    nonce[11] = u8::from(last);
    nonce
}

fn read_exact(input: &mut dyn Read, out: &mut [u8]) -> Result<(), Error> {
    input.read_exact(out).map_err(|error| match error.kind() {
        io::ErrorKind::UnexpectedEof => Error::Format("the file is cut short"),
        _ => Error::Io(error),
    })
}

fn read_some(input: &mut dyn Read, out: &mut [u8]) -> io::Result<usize> {
    loop {
        match input.read(out) {
            Err(error) if error.kind() == io::ErrorKind::Interrupted => {}
            other => return other,
        }
    }
}

fn unwrap_io(error: io::Error) -> Error {
    match error.downcast::<Error>() {
        Ok(error) => error,
        Err(error) => Error::Io(error),
    }
}
