/**
 * Optional, legacy interjection folding. Only a known, unprotected, compiled
 * ui-chat entry qualifies. Packaged TypeScript and source maps are not code
 * loaded by the browser; never search the entire archive for patch markers.
 */
import { execFile } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

export const FOLD_PATCH_ROUTE = '/dsh-interim-narration/fold-patch'
export const FOLD_PATCH_BACKUP_SUFFIX = '.bak-interleaved'
export const FOLD_PATCH_META_SUFFIX = '.interleaved.json'
export const FOLD_PATCH_REPLACEMENTS = [
  {
    id: 'always-open',
    original: 'liveProcess || interleavedInput || turnProcessAlwaysOpen(routedNode)',
    patched: 'liveProcess || false            || turnProcessAlwaysOpen(routedNode)',
  },
  {
    id: 'group-open',
    original: 'presentation?.hasInterleavedInput === true',
    patched: 'false                                     ',
  },
  {
    id: 'content',
    original: 'hasContent: !interleavedInput &&',
    patched: 'hasContent: true              &&',
  },
]

const CLI_PATH = fileURLToPath(new URL('./fold-patch-cli.mjs', import.meta.url))
const CLIENT_ENTRY = 'dsh/node_modules/@deepseek-ai/dsh-client-ui-chat/lib/client.js'
const MAX_SECTION = 16 * 1024 * 1024
const inFlight = new Map()

export class FoldPatchError extends Error {
  constructor(message, status = 400) {
    super(message)
    this.name = 'FoldPatchError'
    this.status = status
  }
}

// Only the helper disables Electron's ASAR filesystem. Never wait synchronously
// for it on the DSH event loop, even when the archive is locked or unavailable.
function launch(action, file) {
  return new Promise((resolve, reject) => {
    execFile(process.execPath, [CLI_PATH, action, file], {
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
      encoding: 'utf8', windowsHide: true, maxBuffer: 128 * 1024,
      timeout: action === 'status' ? 15_000 : 90_000,
    }, (error, stdout) => {
      let result
      try { result = JSON.parse(stdout) } catch { /* missing or incomplete result */ }
      if (error || !result || result.ok === false || typeof result.state !== 'string') {
        reject(new FoldPatchError(result?.error ?? '无法确认补丁操作结果，请重新检查状态。', error?.killed ? 504 : 400))
        return
      }
      resolve(result)
    })
  })
}

export function runPatchAction(action, file) {
  const key = path.resolve(file)
  const pending = inFlight.get(key)
  if (pending) {
    if (action === 'status' && pending.action === 'status') return pending.promise
    return Promise.reject(new FoldPatchError('已有操作进行中，请稍后重新检查。', 409))
  }
  const promise = launch(action, key).finally(() => inFlight.delete(key))
  inFlight.set(key, { action, promise })
  return promise
}

export function resolveAsarPath(configured) {
  const explicit = typeof configured === 'string' ? configured.trim() : ''
  if (explicit) return explicit
  return path.join(process.resourcesPath || path.join(path.dirname(process.execPath), 'resources'), 'app.asar')
}

export function backupPathFor(file) { return `${file}${FOLD_PATCH_BACKUP_SUFFIX}` }
export function metaPathFor(file) { return `${file}${FOLD_PATCH_META_SUFFIX}` }

function regularFile(file) {
  const stat = fs.lstatSync(file, { throwIfNoEntry: false })
  if (!stat?.isFile() || stat.nlink !== 1) return null
  return stat
}

export function readFoldPatchMeta(file) {
  try {
    const name = metaPathFor(file)
    const stat = regularFile(name)
    if (!stat || stat.size > 4096) return null
    const { patchedAt, mtimeMs, bytes } = JSON.parse(fs.readFileSync(name, 'utf8'))
    return typeof patchedAt === 'string' && Number.isFinite(mtimeMs) && Number.isSafeInteger(bytes)
      ? { patchedAt, mtimeMs, bytes } : null
  } catch { return null }
}

function updateMeta(file, applying) {
  // The sidecar is an optional hint, never authority to overwrite an archive.
  try {
    const name = metaPathFor(file)
    if (readFoldPatchMeta(file)) fs.unlinkSync(name)
    if (applying) {
      const { size, mtimeMs } = fs.statSync(file)
      fs.writeFileSync(name, JSON.stringify({ bytes: size, mtimeMs, patchedAt: new Date().toISOString() }), { flag: 'wx' })
    }
  } catch { /* a failed or unavailable sidecar must not change the result */ }
}

function readAt(fd, position, buffer) {
  let done = 0
  while (done < buffer.length) {
    const n = fs.readSync(fd, buffer, done, buffer.length - done, position + done)
    if (!n) throw new FoldPatchError('归档读取不完整')
    done += n
  }
  return buffer
}

// Only read the header and the runtime entry. A partial, oversized, redirected
// or unfamiliar archive is never treated as a raw JavaScript fixture.
function readClient(fd, size) {
  if (size < 16) return null
  const prefix = readAt(fd, 0, Buffer.alloc(16))
  const headerSize = prefix.readUInt32LE(4)
  const length = prefix.readUInt32LE(12)
  if (prefix.readUInt32LE(0) !== 4 || headerSize !== prefix.readUInt32LE(8) + 4 ||
      headerSize !== Math.ceil(length / 4) * 4 + 8 || headerSize > MAX_SECTION || 8 + headerSize > size) return null
  let entry = JSON.parse(readAt(fd, 16, Buffer.alloc(length)).toString('utf8'))
  for (const key of CLIENT_ENTRY.split('/')) {
    entry = entry?.files?.[key]
    if (!entry || entry.unpacked || entry.link != null) return null
  }
  if (!/^\d+$/.test(entry.offset) || !Number.isSafeInteger(entry.size) || entry.size <= 0 || entry.size > MAX_SECTION) return null
  const position = 8 + headerSize + Number(entry.offset)
  if (!Number.isSafeInteger(position) || position > size - entry.size) return null
  return { position, bytes: readAt(fd, position, Buffer.alloc(entry.size)), protected: 'integrity' in entry }
}

export function countOccurrences(haystack, needle) {
  if (!needle.length) return 0
  let count = 0
  for (let at = haystack.indexOf(needle); at !== -1; at = haystack.indexOf(needle, at + needle.length)) count++
  return count
}

function sameFile(a, b) {
  return !!a && !!b && a.dev === b.dev && a.ino === b.ino && a.size === b.size &&
    a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs
}

// A backup from an earlier DSH release can have the same size and markers.
// Check every byte outside the three known differences, in bounded chunks.
function matchesOriginal(file, stat, entry, original) {
  const backup = backupPathFor(file)
  if (regularFile(backup)?.size !== stat.size) return false
  const live = fs.openSync(file, 'r')
  try {
    const saved = fs.openSync(backup, 'r')
    try {
      const a = Buffer.alloc(1024 * 1024), b = Buffer.alloc(a.length)
      for (let offset = 0; offset < stat.size; offset += a.length) {
        const length = Math.min(a.length, stat.size - offset)
        const current = readAt(live, offset, a.subarray(0, length))
        const start = Math.max(offset, entry.position)
        const end = Math.min(offset + length, entry.position + original.length)
        if (start < end) original.copy(current, start - offset, start - entry.position, end - entry.position)
        if (!current.equals(readAt(saved, offset, b.subarray(0, length)))) return false
      }
      return sameFile(stat, regularFile(file))
    } finally { fs.closeSync(saved) }
  } finally { fs.closeSync(live) }
}

function inspectArchive(file) {
  const status = { file, exists: false, bytes: 0, backup: backupPathFor(file), backupExists: false,
    state: 'missing', replacements: [], meta: null, stale: false, canApply: false, canRevert: false }
  try {
    const stat = regularFile(file)
    if (!stat) return { status }
    status.exists = true
    status.state = 'unknown'
    status.bytes = stat.size
    status.meta = readFoldPatchMeta(file)
    status.backupExists = !!fs.lstatSync(status.backup, { throwIfNoEntry: false })
    const fd = fs.openSync(file, 'r')
    let entry
    try { entry = readClient(fd, stat.size) } finally { fs.closeSync(fd) }
    if (!entry) return { status }
    status.replacements = FOLD_PATCH_REPLACEMENTS.map(({ id, original, patched }) => ({
      id, original: countOccurrences(entry.bytes, original), patched: countOccurrences(entry.bytes, patched),
    }))
    const allOriginal = status.replacements.every(r => r.original === 1 && r.patched === 0)
    const allPatched = status.replacements.every(r => r.original === 0 && r.patched === 1)
    if (!allOriginal && !allPatched) {
      if (status.replacements.some(r => r.original || r.patched)) status.state = 'mixed'
      return { status }
    }
    status.state = allOriginal ? 'original' : 'patched'
    status.stale = allOriginal && !!status.meta
    if (entry.protected) return { status }
    const next = Buffer.from(entry.bytes)
    for (const { original, patched } of FOLD_PATCH_REPLACEMENTS) {
      const from = allOriginal ? original : patched
      const to = allOriginal ? patched : original
      const at = entry.bytes.indexOf(from)
      if (Buffer.byteLength(to) !== Buffer.byteLength(from)) return { status }
      next.write(to, at, 'utf8')
    }
    if (status.backupExists && !matchesOriginal(file, stat, entry, allOriginal ? entry.bytes : next)) return { status }
    if (!sameFile(stat, regularFile(file))) return { status }
    status.canApply = allOriginal
    status.canRevert = allPatched && status.backupExists
    return { status, stat, entry, next }
  } catch {
    // A failed read, invalid JSON or a concurrent updater is not permission to write.
    return { status }
  }
}

export function foldPatchStatus(file) { return inspectArchive(file).status }

// Stage a complete sibling before the atomic rename. Never overwrite the live
// file incrementally, and never copy an old backup over a newer installation.
function changeFoldPatch(file, applying) {
  const { status, stat, entry, next } = inspectArchive(file)
  if (applying ? !status.canApply : !status.canRevert) {
    throw new FoldPatchError('当前 DSH 版本或备份未通过兼容检查，未修改安装文件。')
  }
  const staged = `${file}.interleaved.tmp`
  fs.copyFileSync(file, staged, fs.constants.COPYFILE_EXCL)
  try {
    if (!sameFile(stat, regularFile(file))) throw new FoldPatchError('安装文件已变化，请重新检查。')
    if (applying && !status.backupExists) fs.copyFileSync(file, status.backup, fs.constants.COPYFILE_EXCL)
    const fd = fs.openSync(staged, 'r+')
    try {
      if (fs.writeSync(fd, next, 0, next.length, entry.position) !== next.length) throw new FoldPatchError('写入不完整')
      fs.fsyncSync(fd)
    } finally { fs.closeSync(fd) }
    const check = foldPatchStatus(staged)
    if (check.state !== (applying ? 'patched' : 'original') ||
        !matchesOriginal(file, stat, entry, applying ? entry.bytes : next) || !sameFile(stat, regularFile(file))) {
      throw new FoldPatchError('安装文件或备份已变化，已取消操作。')
    }
    fs.renameSync(staged, file)
  } finally {
    try { fs.unlinkSync(staged) } catch { /* successfully renamed or already removed */ }
  }
  updateMeta(file, applying)
  const after = foldPatchStatus(file)
  if (applying ? !after.canRevert : !after.canApply) throw new FoldPatchError('操作结果未确认，请重新检查状态。')
  return { ...after, changed: true, ...(!applying && { restoredFrom: 'verified-original' }) }
}

export function applyFoldPatch(file) { return changeFoldPatch(file, true) }
export function revertFoldPatch(file) { return changeFoldPatch(file, false) }

/** Legacy clients may still submit actions. Re-check eligibility in the helper. */
export async function foldPatchHandler(req, res, resolveFile) {
  function send(code, payload) {
    if (res.destroyed || res.writableEnded) return
    const body = Buffer.from(JSON.stringify(payload))
    res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'content-length': body.length })
    res.end(req.method === 'HEAD' ? undefined : body)
  }
  if (!['GET', 'HEAD', 'POST'].includes(req.method)) return send(405, { ok: false, error: 'method not allowed' })
  try {
    const file = resolveAsarPath(resolveFile())
    let action = 'status'
    if (req.method === 'POST') {
      if (!/^application\/json(?:\s*;|$)/i.test(req.headers?.['content-type'] ?? '')) {
        return send(415, { ok: false, error: 'application/json required' })
      }
      const body = await readJsonBody(req)
      action = body?.action
      if (action !== 'apply' && action !== 'revert') throw new FoldPatchError('action must be "apply" or "revert"')
    }
    if (req.aborted || res.destroyed) return
    const result = await runPatchAction(action, file)
    send(200, { ...result, ok: true })
  } catch (error) {
    send(error instanceof FoldPatchError ? error.status : 500, { ok: false, error: error instanceof FoldPatchError ? error.message : '补丁操作失败' })
  }
}

export function readJsonBody(req, limit = 64 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    req.on('data', data => {
      if (size > limit) return
      const chunk = Buffer.isBuffer(data) ? data : Buffer.from(data)
      size += chunk.length
      if (size > limit) return reject(new FoldPatchError('请求体过大', 413))
      chunks.push(chunk)
    })
    req.on('aborted', () => reject(new FoldPatchError('请求已取消')))
    req.on('error', reject)
    req.on('end', () => {
      if (size > limit) return
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))) }
      catch { reject(new FoldPatchError('请求体不是合法 JSON')) }
    })
  })
}
