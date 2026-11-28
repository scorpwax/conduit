import { app } from 'electron'
import { execFile } from 'child_process'
import { promises as fs } from 'fs'
import { join } from 'path'
import type { ColorLabel } from '@shared/types'

/**
 * Color labels.
 *  - Local files on macOS: read/write the real Finder tags (xattr
 *    com.apple.metadata:_kMDItemUserTags), so Finder and Conduit stay in sync.
 *  - Everything else (Windows/Linux local files, S3, SFTP, …): a Conduit-only
 *    store in userData, keyed by connection id + path. Explorer has no color tags.
 */

const TAG_ATTR = 'com.apple.metadata:_kMDItemUserTags'
/** Finder's color index → label (0 = no color). */
const INDEX_TO_COLOR: Record<number, ColorLabel> = {
  1: 'gray', 2: 'green', 3: 'purple', 4: 'blue', 5: 'yellow', 6: 'red', 7: 'orange'
}
const COLOR_TO_INDEX: Record<ColorLabel, number> = {
  gray: 1, green: 2, purple: 3, blue: 4, yellow: 5, red: 6, orange: 7
}
const COLOR_NAME: Record<ColorLabel, string> = {
  gray: 'Gray', green: 'Green', purple: 'Purple', blue: 'Blue', yellow: 'Yellow', red: 'Red', orange: 'Orange'
}

export const nativeTagsAvailable = process.platform === 'darwin'

function run(cmd: string, args: string[], input?: string): Promise<{ stdout: string; ok: boolean }> {
  return new Promise((resolve) => {
    const child = execFile(cmd, args, { maxBuffer: 32 * 1024 * 1024 }, (err, stdout) =>
      resolve({ stdout: String(stdout ?? ''), ok: !err })
    )
    if (input !== undefined) child.stdin?.end(input)
  })
}

/** Minimal binary-plist reader: only what's needed for an array of strings. */
function parseTagPlist(buf: Buffer): string[] {
  if (buf.length < 40 || buf.toString('latin1', 0, 8) !== 'bplist00') return []
  const t = buf.length - 32
  const offSize = buf[t + 6]
  const refSize = buf[t + 7]
  const numObjs = Number(buf.readBigUInt64BE(t + 8))
  const top = Number(buf.readBigUInt64BE(t + 16))
  const tableAt = Number(buf.readBigUInt64BE(t + 24))
  const readInt = (at: number, n: number): number => {
    let v = 0
    for (let i = 0; i < n; i++) v = v * 256 + buf[at + i]
    return v
  }
  const offsetOf = (i: number): number => readInt(tableAt + i * offSize, offSize)
  const header = (at: number): { type: number; len: number; start: number } => {
    const b = buf[at]
    let len = b & 0x0f
    let start = at + 1
    if (len === 0x0f) {
      const n = 1 << (buf[start] & 0x0f)
      len = readInt(start + 1, n)
      start += 1 + n
    }
    return { type: b >> 4, len, start }
  }
  const str = (i: number): string | null => {
    const h = header(offsetOf(i))
    if (h.type === 0x5) return buf.toString('latin1', h.start, h.start + h.len)
    if (h.type === 0x6) return Buffer.from(buf.subarray(h.start, h.start + h.len * 2)).swap16().toString('utf16le')
    return null
  }
  if (top >= numObjs) return []
  const arr = header(offsetOf(top))
  if (arr.type !== 0xa) return []
  const out: string[] = []
  for (let k = 0; k < arr.len; k++) {
    const s = str(readInt(arr.start + k * refSize, refSize))
    if (s !== null) out.push(s)
  }
  return out
}

function colorOfTags(tags: string[]): ColorLabel | null {
  for (const tag of tags) {
    const [name, num] = tag.split('\n')
    const idx = num ? parseInt(num, 10) : NaN
    if (idx >= 1 && idx <= 7) return INDEX_TO_COLOR[idx]
    const byName = (Object.keys(COLOR_NAME) as ColorLabel[]).find((c) => COLOR_NAME[c] === name)
    if (byName) return byName
  }
  return null
}

function hexToBuf(hex: string): Buffer {
  return Buffer.from(hex.replace(/[^0-9A-Fa-f]/g, ''), 'hex')
}

/** Read Finder color tags for many local paths (batched `xattr`). */
async function readNative(paths: string[]): Promise<Map<string, ColorLabel>> {
  const result = new Map<string, ColorLabel>()
  const CHUNK = 100
  for (let i = 0; i < paths.length; i += CHUNK) {
    const chunk = paths.slice(i, i + CHUNK)
    const { stdout } = await run('/usr/bin/xattr', ['-p', '-x', TAG_ATTR, ...chunk])
    const known = new Set(chunk)
    const hexByPath = new Map<string, string>()
    if (chunk.length === 1) {
      hexByPath.set(chunk[0], stdout)
    } else {
      let cur: string | null = null
      for (const line of stdout.split('\n')) {
        if (line.startsWith('/')) {
          cur = null
          let at = line.indexOf(': ')
          while (at !== -1) {
            const p = line.slice(0, at)
            if (known.has(p)) { cur = p; hexByPath.set(p, line.slice(at + 2)); break }
            at = line.indexOf(': ', at + 2)
          }
        } else if (cur) {
          hexByPath.set(cur, hexByPath.get(cur) + ' ' + line)
        }
      }
    }
    for (const [p, hex] of hexByPath) {
      const color = colorOfTags(parseTagPlist(hexToBuf(hex)))
      if (color) result.set(p, color)
    }
  }
  return result
}

async function writeNative(path: string, label: ColorLabel | null): Promise<void> {
  const cur = await run('/usr/bin/xattr', ['-p', '-x', TAG_ATTR, path])
  const existing = cur.ok ? parseTagPlist(hexToBuf(cur.stdout)) : []
  // Keep non-color tags; drop Finder's color ones.
  const kept = existing.filter((tag) => {
    const [name, num] = tag.split('\n')
    const idx = num ? parseInt(num, 10) : NaN
    if (idx >= 1 && idx <= 7) return false
    return !(Object.keys(COLOR_NAME) as ColorLabel[]).some((c) => COLOR_NAME[c] === name && !num)
  })
  if (label) kept.push(`${COLOR_NAME[label]}\n${COLOR_TO_INDEX[label]}`)
  if (kept.length === 0) {
    await run('/usr/bin/xattr', ['-d', TAG_ATTR, path])
    return
  }
  const esc = (s: string): string => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  const xml =
    '<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><array>' +
    kept.map((t) => `<string>${esc(t)}</string>`).join('') +
    '</array></plist>'
  const bin = await new Promise<Buffer>((resolve, reject) => {
    const child = execFile('/usr/bin/plutil', ['-convert', 'binary1', '-o', '-', '-'], { encoding: 'buffer' }, (err, stdout) =>
      err ? reject(err) : resolve(stdout as Buffer)
    )
    child.stdin?.end(xml)
  })
  const res = await run('/usr/bin/xattr', ['-w', '-x', TAG_ATTR, bin.toString('hex'), path])
  if (!res.ok) throw new Error(`Couldn't write the Finder tag on ${path}`)
}

// ---- Conduit-only store ----
type Store = Record<string, Record<string, ColorLabel>>
let cache: Store | null = null
const storeFile = (): string => join(app.getPath('userData'), 'conduit-labels.json')

async function loadStore(): Promise<Store> {
  if (cache) return cache
  try {
    cache = JSON.parse(await fs.readFile(storeFile(), 'utf-8')) as Store
  } catch {
    cache = {}
  }
  return cache
}

/** Colors for the given entry paths in a directory listing. */
export async function getLabels(connectionId: string, isLocal: boolean, paths: string[]): Promise<Map<string, ColorLabel>> {
  if (isLocal && nativeTagsAvailable) return readNative(paths)
  const store = (await loadStore())[connectionId] ?? {}
  const out = new Map<string, ColorLabel>()
  for (const p of paths) if (store[p]) out.set(p, store[p])
  return out
}

export async function setLabels(connectionId: string, isLocal: boolean, paths: string[], label: ColorLabel | null): Promise<void> {
  if (isLocal && nativeTagsAvailable) {
    for (const p of paths) await writeNative(p, label)
    return
  }
  const store = await loadStore()
  const conn = (store[connectionId] ??= {})
  for (const p of paths) {
    if (label) conn[p] = label
    else delete conn[p]
  }
  if (Object.keys(conn).length === 0) delete store[connectionId]
  await fs.writeFile(storeFile(), JSON.stringify(store), 'utf-8')
}
