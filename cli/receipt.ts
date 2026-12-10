import type { DatabaseSync } from 'node:sqlite'
import { existsSync, mkdirSync } from 'node:fs'
import path from 'node:path'
import { canonicalJson, sha256 } from '../core/json.js'
import { HarnessError } from '../core/errors.js'
import type { Envelope, ReceiptProjection } from '../core/types.js'

const KiB = 1024
const MiB = 1024 * KiB
const controlBudget = 8 * KiB
const fallbackBudget = 16 * KiB
const maxCacheBytes = 64 * MiB
const maxEntryBytes = 32 * MiB
const maxEntries = 64
const ttlMs = 24 * 60 * 60 * 1000
const controls = new Set(['sync status', 'sync verify', 'model validate', 'model maintain', 'task close', 'request status'])
const otherControls = new Set(['init', 'project register', 'project show', 'project unregister', 'worktree register', 'worktree show', 'worktree unregister', 'agent bind', 'agent unbind', 'agent status', 'archive audit', 'runtime diagnostics', 'gc', 'migrate prototype'])
const byteLength = (value: unknown) => Buffer.byteLength(canonicalJson(value))
const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value)

let sqlite: typeof import('node:sqlite') | undefined
function sqliteRuntime(): typeof import('node:sqlite') {
  if (sqlite) return sqlite
  // Node 24.12 emits this one known opt-in diagnostic synchronously while
  // loading SQLite. Keep ordinary CLI stderr clean and load the cache only
  // when needed; forward every other warning and restore the emitter at once.
  const emitWarning = process.emitWarning
  process.emitWarning = ((warning: string | Error, ...args: unknown[]) => {
    if (warning === 'SQLite is an experimental feature and might change at any time' && args[0] === 'ExperimentalWarning') return
    Reflect.apply(emitWarning, process, [warning, ...args])
  }) as typeof process.emitWarning
  try {
    sqlite = process.getBuiltinModule('node:sqlite') as typeof import('node:sqlite')
    return sqlite
  } finally { process.emitWarning = emitWarning }
}

function prefix(text: string, maxBytes: number): string {
  let bytes = 0, result = ''
  for (const ch of text) {
    const size = Buffer.byteLength(ch)
    if (bytes + size > maxBytes) break
    result += ch; bytes += size
  }
  return result
}
function dbAt(root: string) {
  mkdirSync(root, { recursive: true })
  const db = new (sqliteRuntime().DatabaseSync)(path.join(root, 'cli-receipts.sqlite'))
  try {
    db.exec('PRAGMA busy_timeout=3000; PRAGMA auto_vacuum=FULL; CREATE TABLE IF NOT EXISTS receipts (hash TEXT PRIMARY KEY, requestId TEXT NOT NULL, created INTEGER NOT NULL, bytes INTEGER NOT NULL, body TEXT NOT NULL)')
    return db
  } catch (error) { db.close(); throw error }
}
/** This is a bounded, disposable CLI delivery cache, never business history. */
function cacheReceipt(root: string, response: Envelope, raw: string, hash: string): ReceiptProjection['recovery'] {
  const bytes = Buffer.byteLength(raw)
  if (bytes > maxEntryBytes) return { state: 'unavailable', reason: 'receipt-exceeds-cache-entry-limit' }
  let db: DatabaseSync | undefined
  try {
    db = dbAt(root)
    db.exec('BEGIN IMMEDIATE')
    const now = Date.now()
    db.prepare('DELETE FROM receipts WHERE created <= ?').run(now - ttlMs)
    if (!db.prepare('SELECT 1 FROM receipts WHERE hash = ?').get(hash)) {
      for (;;) {
        const { count, size } = db.prepare('SELECT count(*) AS count, coalesce(sum(bytes),0) AS size FROM receipts').get() as { count: number; size: number }
        if (count < maxEntries && size + bytes <= maxCacheBytes) break
        db.exec('DELETE FROM receipts WHERE hash = (SELECT hash FROM receipts ORDER BY created, hash LIMIT 1)')
      }
      db.prepare('INSERT INTO receipts(hash, requestId, created, bytes, body) VALUES (?, ?, ?, ?, ?)').run(hash, response.requestId, now, bytes, raw)
    }
    const row = db.prepare('SELECT created FROM receipts WHERE hash = ?').get(hash) as { created: number }
    db.exec('COMMIT')
    return { state: 'cached', expiresAt: new Date(row.created + ttlMs).toISOString(),
      command: ['harnessl3', 'receipt', 'show', response.requestId, '--hash', hash, '--full', '--json', ...(Buffer.byteLength(root) <= 1024 ? ['--data-dir', root] : [])] }
  } catch {
    return { state: 'unavailable', reason: 'receipt-cache-write-failed' }
  } finally { try { db?.close() } catch { /* An optional delivery cache must not replace the operation result. */ } }
}
export function readReceipt(root: string, requestId: string, hash: string): Envelope {
  const location = path.join(root, 'cli-receipts.sqlite')
  if (!existsSync(location)) throw new HarnessError('NOT_FOUND', 'No cached CLI receipt is available in this data root.', { requestId, sha256: hash, outcome: 'unknown' })
  const db = new (sqliteRuntime().DatabaseSync)(location, { readOnly: true })
  try {
    db.exec('PRAGMA busy_timeout=3000')
    const row = db.prepare('SELECT created, body FROM receipts WHERE hash = ? AND requestId = ?').get(hash, requestId) as { created: number; body: string } | undefined
    if (!row || row.created + ttlMs <= Date.now()) throw new HarnessError('NOT_FOUND', 'The bounded CLI receipt cache no longer contains this exact receipt. Archived operations may still be recovered by request status --full.', { requestId, sha256: hash, outcome: 'unknown' })
    if (sha256(row.body) !== hash) throw new HarnessError('ARCHIVE_CORRUPT', 'Cached CLI receipt hash mismatch.', { requestId, sha256: hash })
    return JSON.parse(row.body) as Envelope
  } finally { db.close() }
}

function preview(value: unknown, depth = 0): unknown {
  if (typeof value === 'string') return Buffer.byteLength(value) > 512 ? prefix(value, 509) + '…' : value
  if (depth >= 7) return '[detail omitted]'
  if (Array.isArray(value)) return arrayPreview(value, depth + 1)
  if (record(value)) return projectRecord(value, depth + 1)
  return value
}
function arrayPreview(values: unknown[], depth: number): unknown[] {
  const items: unknown[] = []
  for (const value of values.slice(0, 20)) {
    const item = preview(value, depth)
    if (byteLength([...items, item]) > 2048) break
    items.push(item)
  }
  return items
}
function projectRecord(value: Record<string, unknown>, depth = 0): Record<string, unknown> {
  const entries: [string, unknown][] = []
  for (const [key, item] of Object.entries(value)) {
    if (key.length > 128) continue
    if (key === 'receipt' && record(item) && byteLength(item) > 2048) {
      const projected = projectRecord(item, depth + 1)
      entries.push(['receiptPreview', byteLength(projected) <= 2048 ? projected : essentials(projected)], ['receiptOriginalBytes', byteLength(item)])
    } else if (Array.isArray(item) && (item.length > 20 || byteLength(item) > 2048)) {
      entries.push([key === 'pendingPaths' ? 'pendingCount' : key === 'diagnostics' ? 'diagnosticCount' : key + 'Count', item.length],
        [key + 'Preview', arrayPreview(item, depth + 1)])
    } else if (typeof item === 'string' && Buffer.byteLength(item) > 512) {
      entries.push([key + 'Preview', prefix(item, 509) + '…'], [key + 'OriginalBytes', Buffer.byteLength(item)])
    } else if (record(item) && depth < 7) entries.push([key, projectRecord(item, depth + 1)])
    else if (record(item)) entries.push([key + 'Omitted', true])
    else entries.push([key, item])
  }
  return Object.fromEntries(entries)
}
const important = new Set(['state', 'sourceEpoch', 'sourceVersion', 'sourceScanRevision', 'modelRevision', 'attemptedModelRevision', 'modelState', 'modelPending', 'pendingWorkspace', 'unattested', 'unattestedReason', 'sourceScope', 'includePatterns', 'excludePatterns', 'scanPending', 'pendingCount', 'diagnosticCount', 'proofId', 'scopeStatus', 'taskId', 'closedAt', 'requestId', 'operation', 'phase', 'outcome', 'valid', 'code', 'cause', 'reviewRequired', 'nextAction', 'reuseRequestId', 'reviewScope', 'current', 'conflicts', 'recovery', 'syncStatus', 'result', 'observedSource', 'receipt', 'receiptPreview', 'receiptOriginalBytes', 'data', 'details', 'kind', 'status', 'paths', 'entities', 'pathsCount', 'entitiesCount', 'pendingPathsPreview', 'retryable', 'ok', 'error', 'message', 'systemCode', 'reason', 'path', 'syscall'])
function essentials(value: Record<string, unknown>, depth = 0): Record<string, unknown> {
  return Object.fromEntries(Object.entries(value).filter(([key]) => important.has(key)).flatMap(([key, item]) => {
    if (record(item) && depth < 5) {
      if (byteLength(item) <= 512) return [[key, item]]
      const selected = essentials(item, depth + 1)
      return Object.keys(selected).length ? [[key, { ...selected, projectionIncomplete: true }]] : [[key + 'Omitted', true]]
    }
    if (byteLength(item) <= 512) return [[key, item]]
    return []
  }))
}
/** Pure presentation boundary: no request fingerprints, stored receipts or internal state are modified. */
export function receiptBudget(operation: string, ok: boolean): number | null {
  return !ok || controls.has(operation) ? controlBudget : otherControls.has(operation) ? fallbackBudget : null
}
export function boundedReceipt(response: Envelope, operation: string, root?: string): Envelope {
  const budget = receiptBudget(operation, response.ok)
  if (budget === null) return response
  const raw = canonicalJson(response) + '\n'
  if (Buffer.byteLength(raw) <= budget) return response
  const sha = sha256(raw)
  const projection: ReceiptProjection = {
    complete: false, originalBytes: Buffer.byteLength(raw), sha256: sha, operation,
    budgetBytes: budget, recovery: root ? cacheReceipt(root, response, raw, sha) : { state: 'unavailable', reason: 'data-root-unavailable' },
  }
  const base = { schemaVersion: response.schemaVersion, requestId: response.requestId, target: response.target, replayed: response.replayed, projection }
  let out: Envelope
  if (response.ok) {
    const data = response.data as { kind: string; status: string; operation: string; result: Record<string, unknown> }
    out = { ...base, ok: true, data: { ...data, result: projectRecord(data.result) } }
    if (byteLength(out) + 1 > budget) out = { ...base, ok: true, data: { ...data, result: essentials(projectRecord(data.result)) } }
    if (byteLength(out) + 1 > budget) out = { ...base, ok: true, data: { kind: 'command-result', status: 'complete', operation, result: {} } }
  } else {
    const error = { ...response.error, message: prefix(response.error.message, 512), details: projectRecord(response.error.details) }
    out = { ...base, ok: false, error }
    if (byteLength(out) + 1 > budget) out = { ...base, ok: false, error: { ...error, details: essentials(error.details) } }
    if (byteLength(out) + 1 > budget) out = { ...base, ok: false, error: { ...error, details: {} } }
  }
  return out
}

function atPointer(value: unknown, pointer: string): unknown {
  if (!pointer.startsWith('/') || /~(?![01])/u.test(pointer)) throw new HarnessError('INVALID_ARGUMENT', 'Use a valid nonempty JSON Pointer for --field.')
  for (const token of pointer.slice(1).split('/')) {
    const key = token.replace(/~1/g, '/').replace(/~0/g, '~')
    if ((!record(value) && !Array.isArray(value)) || !Object.hasOwn(value, key)) throw new HarnessError('NOT_FOUND', 'The original receipt has no such field.', { field: pointer })
    value = (value as Record<string, unknown>)[key]
  }
  return value
}
export function receiptPage(response: Envelope, hash: string, field: string, offset: number, limit?: number) {
  if (byteLength(field) > 1024) throw new HarnessError('INVALID_ARGUMENT', 'The field pointer is too long.')
  const value = atPointer(response, field)
  const base = { requestId: response.requestId, sha256: hash, field, offset }
  if (Array.isArray(value)) {
    const items: unknown[] = []
    for (let index = offset; index < Math.min(value.length, offset + (limit ?? 20)); index++) {
      let item = value[index]
      if (byteLength(item) > 4096) item = { oversized: true, field: field + '/' + index, originalBytes: byteLength(item) }
      if (byteLength([...items, item]) > 4096) break
      items.push(item)
    }
    const next = offset + items.length
    return { ...base, total: value.length, items, nextOffset: next < value.length ? next : null }
  }
  if (typeof value === 'string') {
    let total = 0, text = '', count = 0, pageFull = false
    for (const ch of value) {
      if (total >= offset && !pageFull && count < (limit ?? 2048)) {
        if (byteLength(text + ch) <= 4096) { text += ch; count++ }
        else pageFull = true
      }
      total++
    }
    const next = offset + count
    return { ...base, offsetUnit: 'unicode-code-point', total, text, nextOffset: next < total ? next : null }
  }
  if (byteLength(value) > 4096) throw new HarnessError('INVALID_ARGUMENT', 'Select a smaller nested field or recover the full receipt with --full.', { field })
  return { ...base, value, nextOffset: null }
}
