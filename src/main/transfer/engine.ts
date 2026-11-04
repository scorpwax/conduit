import { EventEmitter } from 'events'
import type { Readable } from 'stream'
import { getSettings, describeTransferSettings } from '../settings'
import type { TransferItem, TransferRequest } from '@shared/types'
import { getProvider, type Provider } from '../providers'
import { connectionStore } from '../store'
import { log } from '../logger'

// Adaptive Connection Speed: back off concurrency when repeated timeout/connection
// errors happen in a short window, and ease it back up once things are quiet again.
const ADAPTIVE_ERROR_RE = /timeout|timed out|ETIMEDOUT|ECONNRESET|ECONNABORTED|EPIPE|EHOSTUNREACH|socket hang up|network/i
const ADAPTIVE_WINDOW_MS = 60_000
const ADAPTIVE_FAILURE_THRESHOLD = 3
const ADAPTIVE_RECOVERY_COOLDOWN_MS = 45_000
const ADAPTIVE_RECOVERY_STEP_MS = 20_000

// Errors worth retrying automatically after a pause: dropped/slow connections, throttling,
// server hiccups, a briefly-missing destination folder, or a memory spike.
const TRANSIENT_ERROR_RE = /timeout|timed out|ETIMEDOUT|ECONNRESET|ECONNABORTED|EPIPE|EHOSTUNREACH|ENOTFOUND|EAI_AGAIN|socket hang up|network|\b(429|500|502|503|504)\b|allocate memory|Entity with ID/i
const AUTO_RETRY_DELAYS_MS = [30_000, 120_000, 300_000]
// After this many connection failures in a row (with no success in between) the queue pauses.
const OUTAGE_FAILURE_STREAK = 6
const OUTAGE_PAUSE_START_MS = 60_000
const OUTAGE_PAUSE_MAX_MS = 300_000
const RESOURCE_LOG_MS = 60_000

function fmtBytes(bytes: number): string {
  if (!bytes || bytes < 0) return '0 B'
  const units = ['B', 'KB', 'MB', 'GB', 'TB']
  let i = 0
  let n = bytes
  while (n >= 1000 && i < units.length - 1) {
    n /= 1000
    i++
  }
  return `${n >= 100 || i === 0 ? Math.round(n) : n.toFixed(1)} ${units[i]}`
}

/**
 * Queue-based transfer engine. Each enqueued item is a single file copy;
 * directories are expanded into their constituent files up front. Files are
 * streamed source→dest so large transfers never buffer fully in memory.
 *
 * Emits:
 *   'update'  (item: TransferItem)   — progress / status change for one item
 *   'added'   (items: TransferItem[]) — new items appended to the queue
 */
class TransferEngine extends EventEmitter {
  private queue: TransferItem[] = []
  private byId = new Map<string, TransferItem>()
  private canceled = new Set<string>()
  private activeStreams = new Map<string, import('stream').Readable>()
  private running = 0
  private concurrency = 5
  /** Files running per destination connection, for per-destination caps (e.g. Frame.io). */
  private runningByDest = new Map<string, number>()
  /** Providers seen at enqueue time, so pump() can look up a destination's cap synchronously. */
  private providers = new Map<string, Provider>()
  private directEnabled = true
  /** Queue pause after repeated connection failures. */
  private pausedUntil = 0
  private pauseMs = OUTAGE_PAUSE_START_MS
  private netFailStreak = 0
  private pauseTimer: ReturnType<typeof setTimeout> | null = null
  /** Automatic retries used so far, keyed by destination (the item id changes on manual retry). */
  private autoRetryCount = new Map<string, number>()
  private autoRetrying = new Set<string>()
  private lastResourceLog = 0
  /** Connections whose login was rejected: their files wait (not fail) until sign-in works again. */
  private authHold = new Set<string>()
  private authProbeTimer: ReturnType<typeof setInterval> | null = null
  /** Learned Frame.io remote-fetch speed (bytes/sec), used only for the progress estimate. */
  private directFetchBps = 20 * 1024 * 1024
  private seq = 0
  private progressTimer: ReturnType<typeof setInterval> | null = null

  // Adaptive Connection Speed state. `baseConcurrency` is the user's configured
  // ceiling; `concurrency` (above) is the effective value the queue actually runs
  // at, which adaptive mode may temporarily reduce below the ceiling.
  private adaptiveEnabled = false
  private baseConcurrency = 5
  private backedOff = false
  private failureWindow: number[] = []
  private lastBackoffAt = 0
  private lastRecoveryStepAt = 0

  /** Update the max simultaneous transfers at runtime (persisted by caller). */
  setConcurrency(n: number): void {
    this.baseConcurrency = Math.max(1, Math.min(20, n))
    if (!this.backedOff) this.concurrency = this.baseConcurrency
    this.pump()
  }

  /** Mirror the "Direct Wasabi → Frame.io" setting so pump() can size per-destination caps. */
  setDirectEnabled(enabled: boolean): void {
    this.directEnabled = enabled
    this.pump()
  }

  /** Effective concurrency right now (adaptive back-off may have lowered it). */
  getEffectiveConcurrency(): number {
    return this.concurrency
  }

  /** Enable/disable Adaptive Connection Speed (persisted by caller). */
  setAdaptive(enabled: boolean): void {
    this.adaptiveEnabled = enabled
    if (!enabled) {
      this.backedOff = false
      this.failureWindow = []
      this.concurrency = this.baseConcurrency
      this.pump()
    }
  }

  /** Record a transfer failure; backs off concurrency if timeouts/connection errors cluster. */
  private recordAdaptiveFailure(message: string | undefined): void {
    if (!this.adaptiveEnabled || !message || !ADAPTIVE_ERROR_RE.test(message)) return
    const now = Date.now()
    this.failureWindow = [...this.failureWindow, now].filter((t) => t > now - ADAPTIVE_WINDOW_MS)
    if (this.failureWindow.length < ADAPTIVE_FAILURE_THRESHOLD || this.concurrency <= 1) return

    const prev = this.concurrency
    this.concurrency = Math.max(1, Math.ceil(this.concurrency / 2))
    this.backedOff = true
    this.lastBackoffAt = now
    this.lastRecoveryStepAt = now
    this.failureWindow = []
    if (this.concurrency !== prev) {
      log.warn(
        'connection',
        `Adaptive Connection Speed: reduced concurrency from ${prev} to ${this.concurrency} after repeated timeouts/connection errors`
      )
      this.pump()
    }
  }

  /** Step concurrency back up toward the base ceiling once errors have quieted down. */
  private maybeAdaptiveRecover(): void {
    if (!this.adaptiveEnabled || !this.backedOff) return
    const now = Date.now()
    if (now - this.lastBackoffAt < ADAPTIVE_RECOVERY_COOLDOWN_MS) return
    if (now - this.lastRecoveryStepAt < ADAPTIVE_RECOVERY_STEP_MS) return
    if (this.failureWindow.length > 0) return

    this.lastRecoveryStepAt = now
    this.concurrency = Math.min(this.baseConcurrency, this.concurrency + 1)
    if (this.concurrency >= this.baseConcurrency) {
      this.backedOff = false
      log.info('connection', `Adaptive Connection Speed: connection stable, restored concurrency to ${this.concurrency}`)
    } else {
      log.info('connection', `Adaptive Connection Speed: connection stable, increasing concurrency to ${this.concurrency}`)
    }
    this.pump()
  }

  /** Poll active items every 250 ms and emit a batch update to the renderer.
   *  Cyberduck uses the same timer-based approach: I/O threads only update
   *  counters, a separate timer reads them and pushes to the UI. */
  private startProgressTimer(): void {
    if (this.progressTimer !== null) return
    this.progressTimer = setInterval(() => {
      const active = this.queue.filter((it) => it.status === 'transferring')
      if (active.length === 0) {
        this.stopProgressTimer()
        return
      }
      this.maybeAdaptiveRecover()
      this.logResources(active.length)
      this.emit('update', active)
    }, 250)
  }

  /** Once a minute while transfers run, note memory use — so a crash leaves a trail to read. */
  private logResources(running: number): void {
    const now = Date.now()
    if (now - this.lastResourceLog < RESOURCE_LOG_MS) return
    this.lastResourceLog = now
    const m = process.memoryUsage()
    const queued = this.queue.filter((it) => it.status === 'queued').length
    log.info('app', `Resources: memory ${fmtBytes(m.rss)} (heap ${fmtBytes(m.heapUsed)}, buffers ${fmtBytes(m.external + m.arrayBuffers)}); ${running} transferring, ${queued} waiting`)
  }

  private stopProgressTimer(): void {
    if (this.progressTimer !== null) {
      clearInterval(this.progressTimer)
      this.progressTimer = null
    }
  }

  private nextId(): string {
    this.seq += 1
    return `t${Date.now().toString(36)}-${this.seq}`
  }

  getAll(): TransferItem[] {
    return [...this.queue]
  }

  /**
   * Expand a request into file-level items and start processing.
   * Returns immediately — discovery walks in the background, streaming items
   * via 'added' events so the app stays responsive with large directories.
   */
  async enqueue(req: TransferRequest): Promise<void> {
    void this.walkAndEnqueue(req)
  }

  private async walkAndEnqueue(req: TransferRequest): Promise<void> {
    let source: Provider
    let dest: Provider
    try {
      source = await getProvider(req.sourceConnectionId)
      dest = await getProvider(req.destConnectionId)
    } catch (err) {
      log.error('transfer', `Cannot resolve providers: ${(err as Error).message}`)
      return
    }
    this.providers.set(req.sourceConnectionId, source)
    this.providers.set(req.destConnectionId, dest)
    this.directEnabled = (await getSettings()).directCloudTransfer !== false
    // Record the Settings → Transfers options with every transfer, so a log file on its own
    // shows how Conduit was configured (the startup line may be in an older log).
    log.info('transfer', `Transfer settings: ${describeTransferSettings(await getSettings(), this.concurrency)}`)

    const pending: TransferItem[] = []
    let flushTimer: ReturnType<typeof setTimeout> | null = null

    const flush = (): void => {
      if (flushTimer !== null) { clearTimeout(flushTimer); flushTimer = null }
      if (!pending.length) return
      const batch = pending.splice(0)

      // Dedup: skip anything whose dest path is already in the queue.
      const existingDests = new Set(
        this.queue
          .filter((it) => it.status !== 'error' && it.status !== 'canceled')
          .map((it) => it.dest.path)
      )
      const deduped = batch.filter((it) => !existingDests.has(it.dest.path))
      const skipped = batch.length - deduped.length
      if (skipped > 0) log.info('transfer', `Skipped ${skipped} already-queued/done file(s)`)
      if (!deduped.length) return

      this.queue.push(...deduped)
      for (const it of deduped) this.byId.set(it.id, it)
      this.emit('added', deduped)
      this.pump()
    }

    const add = (item: TransferItem): void => {
      pending.push(item)
      // Flush in batches of 50 or after 100 ms, whichever comes first.
      if (pending.length >= 50) {
        flush()
      } else if (flushTimer === null) {
        flushTimer = setTimeout(flush, 100)
      }
    }

    try {
      for (const srcPath of req.sourcePaths) {
        const stat = await source.stat(srcPath)
        let baseName = stat.name
        if (req.conflictPolicy === 'keepBoth') {
          baseName = await this.uniqueName(dest, req.destDir, baseName)
        }
        if (stat.kind === 'file') {
          add(this.makeItem(req, source, dest, srcPath, dest.join(req.destDir, baseName), baseName, stat.size))
        } else {
          await this.walkStream(source, dest, srcPath, dest.join(req.destDir, baseName), req, add)
        }
      }
    } catch (err) {
      log.error('transfer', `Failed to enumerate source paths: ${(err as Error).message}`)
    } finally {
      flush()
      const policy = req.conflictPolicy ? ` (${req.conflictPolicy === 'keepBoth' ? 'keep both' : 'replace'})` : ''
      log.info('transfer', `Enumeration complete → "${req.destDir || '/'}"${policy}`)
    }
  }

  private async walkStream(
    source: Provider,
    dest: Provider,
    srcDir: string,
    destDir: string,
    req: TransferRequest,
    add: (item: TransferItem) => void
  ): Promise<void> {
    const { entries } = await source.list(srcDir)
    if (entries.length === 0) {
      await dest.mkdir(destDir)
      return
    }
    for (const entry of entries) {
      const destPath = dest.join(destDir, entry.name)
      if (entry.kind === 'directory') {
        await this.walkStream(source, dest, entry.path, destPath, req, add)
      } else {
        add(this.makeItem(req, source, dest, entry.path, destPath, entry.name, entry.size))
      }
    }
  }

  private makeItem(
    req: TransferRequest,
    _source: Provider,
    _dest: Provider,
    srcPath: string,
    destPath: string,
    name: string,
    size: number
  ): TransferItem {
    return {
      id: this.nextId(),
      name,
      source: { connectionId: req.sourceConnectionId, path: srcPath },
      dest: { connectionId: req.destConnectionId, path: destPath },
      kind: 'file',
      bytesTotal: size,
      bytesDone: req.resumeFromOffset ?? 0,
      status: 'queued',
      resumeFromOffset: req.resumeFromOffset,
      deleteSourceAfter: req.deleteSourceAfter
    }
  }

  /** Find a destination name that doesn't collide (e.g. "clip 2.mov"). */
  private async uniqueName(dest: Provider, dir: string, name: string): Promise<string> {
    if (!(await dest.exists(dest.join(dir, name)))) return name
    const dot = name.lastIndexOf('.')
    const base = dot > 0 ? name.slice(0, dot) : name
    const ext = dot > 0 ? name.slice(dot) : ''
    for (let i = 2; i < 1000; i++) {
      const candidate = `${base} ${i}${ext}`
      if (!(await dest.exists(dest.join(dir, candidate)))) return candidate
    }
    return `${base} ${Date.now()}${ext}`
  }

  /** Remove a finished item from engine memory after a delay to bound RAM usage. */
  private scheduleEviction(id: string): void {
    setTimeout(() => {
      const item = this.byId.get(id)
      if (!item || item.status === 'queued' || item.status === 'transferring' || this.autoRetrying.has(id)) return
      const idx = this.queue.indexOf(item)
      if (idx >= 0) this.queue.splice(idx, 1)
      this.byId.delete(id)
      this.canceled.delete(id)
    }, 90_000)
  }

  cancel(id: string): void {
    this.canceled.add(id)
    // Immediately destroy any in-flight stream so the transfer stops without
    // waiting for the next onProgress callback (which may never fire if stalled).
    this.activeStreams.get(id)?.destroy(new Error('canceled'))
    this.activeStreams.delete(id)
    const item = this.byId.get(id)
    if (item && (item.status === 'queued' || item.status === 'transferring')) {
      item.status = 'canceled'
      item.finishedAt = Date.now()
      this.emit('update', [item])
      this.scheduleEviction(id)
    }
  }

  cancelAll(): void {
    for (const it of this.queue) {
      if (it.status === 'queued' || it.status === 'transferring') this.cancel(it.id)
    }
  }

  /** Re-enqueue a failed or canceled item, resuming from a partial file if available. */
  retry(id: string): void {
    const item = this.byId.get(id)
    if (!item || item.kind !== 'file') return
    if (item.status !== 'error' && item.status !== 'canceled') return
    void this.retryAsync(item)
  }

  private async retryAsync(item: TransferItem): Promise<void> {
    // Stat the partial destination file to find how many bytes were written.
    // This is more reliable than item.bytesDone which may reflect buffered-but-
    // not-yet-flushed bytes at the time of failure.
    let resumeFromOffset = 0
    try {
      const dest = await getProvider(item.dest.connectionId)
      const partial = await dest.stat(item.dest.path)
      if (partial.size && partial.size > 0 && partial.size < item.bytesTotal) {
        resumeFromOffset = partial.size
        log.info('transfer', `Resuming "${item.name}" from ${fmtBytes(resumeFromOffset)} (partial file detected)`)
      }
    } catch {
      // Destination file doesn't exist or can't be stat'd — start fresh
    }
    const sep = item.dest.path.includes('/') ? '/' : '\\'
    void this.enqueue({
      sourceConnectionId: item.source.connectionId,
      destConnectionId: item.dest.connectionId,
      sourcePaths: [item.source.path],
      destDir: item.dest.path.includes(sep)
        ? item.dest.path.substring(0, item.dest.path.lastIndexOf(sep))
        : '',
      conflictPolicy: 'replace',
      resumeFromOffset
    })
  }

  /** Remove finished/errored/canceled items from the visible queue. */
  clearFinished(): void {
    this.queue = this.queue.filter(
      (it) => it.status === 'queued' || it.status === 'transferring'
    )
  }

  /** The most files that may run at once to this item's destination (Infinity = no extra cap). */
  private destCap(item: TransferItem): number {
    const dest = this.providers.get(item.dest.connectionId)
    if (!dest?.writeConcurrencyLimit) return Infinity
    const src = this.providers.get(item.source.connectionId)
    const viaDirect = !!(src?.getDownloadUrl && dest.importFromUrl && this.directEnabled && !item.resumeFromOffset)
    return dest.writeConcurrencyLimit(viaDirect)
  }

  private pump(): void {
    if (Date.now() < this.pausedUntil) return
    while (this.running < this.concurrency) {
      const next = this.queue.find(
        (it) =>
          it.status === 'queued' &&
          !this.canceled.has(it.id) &&
          !this.authHold.has(it.dest.connectionId) &&
          !this.authHold.has(it.source.connectionId) &&
          (this.runningByDest.get(it.dest.connectionId) ?? 0) < this.destCap(it)
      )
      if (!next) break
      this.running += 1
      const destId = next.dest.connectionId
      this.runningByDest.set(destId, (this.runningByDest.get(destId) ?? 0) + 1)
      void this.run(next).finally(() => {
        this.running -= 1
        this.runningByDest.set(destId, Math.max(0, (this.runningByDest.get(destId) ?? 1) - 1))
        this.pump()
      })
    }
  }

  /** Count a connection-type failure; after a run of them with no success, pause the queue. */
  private noteConnectionFailure(message: string): void {
    if (!ADAPTIVE_ERROR_RE.test(message)) return
    this.netFailStreak += 1
    if (this.netFailStreak < OUTAGE_FAILURE_STREAK || Date.now() < this.pausedUntil) return
    const secs = Math.round(this.pauseMs / 1000)
    this.pausedUntil = Date.now() + this.pauseMs
    log.warn('connection', `${this.netFailStreak} connection failures in a row — pausing the queue for ${secs}s to let the connection recover (files already running continue)`)
    if (this.pauseTimer) clearTimeout(this.pauseTimer)
    void this.logConnectionCheck()
    this.pauseTimer = setTimeout(() => { this.pauseTimer = null; this.pump() }, this.pauseMs + 50)
    this.pauseMs = Math.min(this.pauseMs * 2, OUTAGE_PAUSE_MAX_MS)
    this.netFailStreak = 0
  }

  /** Log what's reachable right now, so a long run of timeouts can be told apart: network vs. server vs. Conduit. */
  private async logConnectionCheck(): Promise<void> {
    for (const [id, provider] of this.providers) {
      if (!provider.diagnose) continue
      try {
        const name = await this.resolveConnName(id)
        log.info('connection', `Connection check for "${name}": ${await provider.diagnose()}`)
      } catch (err) {
        log.warn('connection', `Connection check failed to run: ${(err as Error).message}`)
      }
    }
  }

  /** A connection's login was rejected: park its files (don't fail them) and watch for sign-in to work again. */
  private holdForSignIn(connectionId: string): void {
    if (this.authHold.has(connectionId)) return
    this.authHold.add(connectionId)
    void this.resolveConnName(connectionId).then((name) => {
      log.error('connection', `"${name}" needs you to sign in again — its queued transfers are paused (not failed) and will resume by themselves once sign-in works`)
      this.emit('auth-needed', connectionId, name)
    })
    for (const it of this.queue) {
      if (it.status === 'queued' && (it.dest.connectionId === connectionId || it.source.connectionId === connectionId)) {
        it.note = 'Paused — sign in again'
        this.emit('update', [it])
      }
    }
    if (!this.authProbeTimer) this.authProbeTimer = setInterval(() => void this.recheckHeld(), 60_000)
  }

  /** Try each held connection; release the ones that work again and resume their files. */
  async recheckHeld(): Promise<void> {
    for (const id of [...this.authHold]) {
      try {
        const provider = await getProvider(id)
        const res = await provider.test()
        if (!res.ok) continue
      } catch {
        continue
      }
      this.authHold.delete(id)
      const name = await this.resolveConnName(id)
      log.info('connection', `"${name}" is signed in again — resuming its queued transfers`)
      for (const it of this.queue) {
        if (it.status === 'queued' && it.note === 'Paused — sign in again') {
          it.note = undefined
          this.emit('update', [it])
        }
      }
    }
    if (this.authHold.size === 0 && this.authProbeTimer) {
      clearInterval(this.authProbeTimer)
      this.authProbeTimer = null
    }
    this.pump()
  }

  /** Put a failed item back in the queue after a pause, up to three times. Returns true if scheduled. */
  private scheduleAutoRetry(item: TransferItem): boolean {
    const key = `${item.dest.connectionId}|${item.dest.path}`
    const used = this.autoRetryCount.get(key) ?? 0
    if (used >= AUTO_RETRY_DELAYS_MS.length) return false
    const delay = AUTO_RETRY_DELAYS_MS[used]
    this.autoRetryCount.set(key, used + 1)
    this.autoRetrying.add(item.id)
    item.error = `${item.error} — retrying automatically in ${Math.round(delay / 1000)}s (attempt ${used + 2} of ${AUTO_RETRY_DELAYS_MS.length + 1})`
    log.info('transfer', `Will retry "${item.name}" automatically in ${Math.round(delay / 1000)}s (attempt ${used + 2} of ${AUTO_RETRY_DELAYS_MS.length + 1})`)
    setTimeout(() => {
      this.autoRetrying.delete(item.id)
      if (this.byId.get(item.id) !== item || item.status !== 'error') return // canceled, cleared or retried by hand
      item.status = 'queued'
      item.error = undefined
      item.bytesDone = 0
      item.speed = undefined
      item.resumeFromOffset = undefined
      item.startedAt = undefined
      item.finishedAt = undefined
      this.emit('update', [item])
      this.pump()
    }, delay)
    return true
  }

  /**
   * Track a fast filesystem operation (delete, rename, mkdir) as a transfer-panel
   * item so the user can see every mutation in one place.
   *
   * @param dedupKey  Optional unique key (e.g. the source path). If an existing
   *                  non-failed operation with the same key is already in the queue,
   *                  this call is skipped to prevent duplicate entries.
   */
  async trackOperation(
    label: string,
    action: (onProgress: (done: number, total: number) => void) => Promise<void>,
    dedupKey = '',
    operationType?: TransferItem['operationType']
  ): Promise<void> {
    if (dedupKey) {
      const already = this.queue.find(
        (it) =>
          it.kind === 'operation' &&
          it.source.path === dedupKey &&
          it.status !== 'error' &&
          it.status !== 'canceled'
      )
      if (already) {
        log.info('transfer', `Skipped duplicate operation: ${label}`)
        return
      }
    }

    const item: TransferItem = {
      id: this.nextId(),
      name: label,
      source: { connectionId: '', path: dedupKey },
      dest: { connectionId: '', path: '' },
      kind: 'operation',
      operationType,
      bytesTotal: 0,
      bytesDone: 0,
      status: 'transferring',
      startedAt: Date.now()
    }
    this.queue.push(item)
    this.byId.set(item.id, item)
    this.emit('added', [item])

    // Throttle progress emits the same way file transfers are (see the
    // progressTimer above) — a large folder delete can report hundreds of
    // batches; there's no need to push an IPC event for every single one.
    let lastEmit = 0
    const onProgress = (done: number, total: number): void => {
      item.itemsDone = done
      item.itemsTotal = total
      const now = Date.now()
      if (now - lastEmit < 200 && done < total) return
      lastEmit = now
      this.emit('update', [item])
    }

    try {
      await action(onProgress)
      item.status = 'done'
    } catch (err) {
      item.status = 'error'
      item.error = (err as Error).message
      throw err
    } finally {
      item.finishedAt = Date.now()
      this.emit('update', [item])
    }
  }

  private connNameCache = new Map<string, string>()

  private async resolveConnName(id: string): Promise<string> {
    if (this.connNameCache.has(id)) return this.connNameCache.get(id)!
    try {
      const all = await connectionStore.getAll()
      for (const c of all) this.connNameCache.set(c.id, c.name)
      return this.connNameCache.get(id) ?? id
    } catch {
      return id
    }
  }

  /**
   * Have the destination fetch the file straight from the source's signed URL.
   *
   * The signed link is as short-lived as we can make it (a signed URL can't be revoked,
   * only left to expire): the transfer's expected duration plus a margin. It lives only
   * in a local variable for one attempt — never stored, logged, or reused. A retry (or the
   * second attempt here) always signs a brand-new link. Returns false when the caller
   * should fall back to the normal relay; nothing is left behind in that case.
   */
  private async tryDirect(item: TransferItem, source: Provider, dest: Provider): Promise<boolean> {
    const isCanceled = (): boolean => this.canceled.has(item.id)
    let noteTimer: ReturnType<typeof setInterval> | null = null
    try {
      const before = await source.stat(item.source.path)
      const total = before.size ?? item.bytesTotal
      if (!(total > 0)) return false

      // Frame.io reports no byte progress for a remote fetch, so show an *estimated* percentage
      // (elapsed time × the fetch speed measured on earlier files, capped at 95%) to make it
      // visible that work is happening. The real completion still comes from Frame.io.
      const beganAt = Date.now()
      const setNote = (): void => {
        const est = Math.min(0.95, ((Date.now() - beganAt) / 1000) * this.directFetchBps / total)
        item.note = `Frame.io is fetching directly from Wasabi · ~${Math.round(est * 100)}% (estimate)`
        this.emit('update', [item])
      }
      setNote()
      noteTimer = setInterval(setNote, 2000)
      log.info('transfer', `Direct transfer started for "${item.name}" (${(total / 1e9).toFixed(1)} GB) — the destination is fetching it; no byte progress is reported until it finishes`)
      for (let attempt = 1; attempt <= 2; attempt++) {
        // Expected duration at a pessimistic 25 MB/s, plus a 5-minute margin; 5–60 min overall.
        const ttl = Math.min(3600, 300 + Math.ceil(total / (25 * 1024 * 1024)))
        let url: string | null = await source.getDownloadUrl!(item.source.path, ttl)
        let ok = false
        try {
          ok = await dest.importFromUrl!(item.dest.path, url, total, (n) => { item.bytesDone = n }, isCanceled)
        } finally {
          url = null // drop our only reference the moment the attempt ends, success or not
        }
        if (isCanceled()) throw new Error('canceled')
        if (!ok) {
          if (attempt < 2) log.info('transfer', `Direct transfer of "${item.name}" did not complete — retrying with a new link`)
          continue
        }

        // Confirm the source wasn't changed underneath the transfer.
        const after = await source.stat(item.source.path)
        if (after.size !== before.size || after.modified !== before.modified || (after.etag ?? null) !== (before.etag ?? null)) {
          try { await dest.delete(item.dest.path, 'file') } catch { /* best effort */ }
          throw new Error('Source file changed during the transfer — the partial copy was removed; try again')
        }
        item.bytesTotal = total
        // Learn how fast Frame.io fetches so later estimates are realistic.
        const secs = (Date.now() - beganAt) / 1000
        if (secs > 5) this.directFetchBps = Math.round(this.directFetchBps * 0.5 + (total / secs) * 0.5)
        return true
      }
    } catch (err) {
      if (isCanceled() || /changed during the transfer/.test((err as Error).message)) throw err
      log.warn('transfer', `Direct transfer of "${item.name}" unavailable (${(err as Error).message}) — relaying instead`)
    } finally {
      if (noteTimer) clearInterval(noteTimer)
      item.note = undefined
    }
    return false
  }

  private async run(item: TransferItem): Promise<void> {
    if (this.canceled.has(item.id)) return
    item.status = 'transferring'
    item.startedAt = Date.now()
    const resumeOffset = item.resumeFromOffset ?? 0
    item.bytesDone = resumeOffset
    // Immediate emit so the row shows "transferring" without waiting for first timer tick.
    this.emit('update', [item])
    this.startProgressTimer()
    let requeued = false

    try {
      const source = await getProvider(item.source.connectionId)
      const dest = await getProvider(item.dest.connectionId)
      this.providers.set(item.source.connectionId, source)
      this.providers.set(item.dest.connectionId, dest)

      // Direct cloud → cloud: when the destination can fetch from a URL (Frame.io) and the
      // source can mint one (S3/Wasabi), the destination pulls the file itself — nothing
      // passes through this computer. Any failure falls back to the normal relay below.
      const direct =
        resumeOffset === 0 && source.getDownloadUrl && dest.importFromUrl && (await getSettings()).directCloudTransfer !== false
          ? await this.tryDirect(item, source, dest)
          : false

      let stream: Readable | null = null
      let size = item.bytesTotal
      if (!direct) {
        const opened = await source.createReadStream(item.source.path, resumeOffset)
        stream = opened.stream
        size = opened.size
      }
      // Prefer the size from createReadStream (re-stats the file) over the enqueue-time
      // stat, which can be stale or zero if the file was briefly inaccessible.
      if (size) item.bytesTotal = size
      if (stream) this.activeStreams.set(item.id, stream)

      // The progress callback ONLY updates counters — no emit, no downstream work.
      // The progressTimer reads these counters every 250 ms and batches the update.
      // This completely decouples I/O throughput from UI update frequency.
      const speedWindow: Array<[number, number]> = [] // [timestamp_ms, cumulative_bytes]
      const SPEED_WINDOW_MS = 5000
      const onProgress = (written: number): void => {
        if (this.canceled.has(item.id)) {
          stream?.destroy(new Error('canceled'))
          return
        }
        item.bytesDone = written
        const now = Date.now()
        speedWindow.push([now, written])
        while (speedWindow.length > 1 && speedWindow[0][0] < now - SPEED_WINDOW_MS) speedWindow.shift()
        if (speedWindow.length > 1) {
          const dt = (now - speedWindow[0][0]) / 1000
          const db = written - speedWindow[0][1]
          item.speed = dt > 0.2 ? db / dt : undefined
        }
      }

      if (!direct && stream) await dest.writeFile(item.dest.path, stream, item.bytesTotal, onProgress, resumeOffset)

      if (this.canceled.has(item.id)) {
        item.status = 'canceled'
        log.warn('transfer', `Canceled "${item.name}"`)
      } else {
        // Size verification: confirm destination received exactly what we sent.
        if (item.bytesTotal > 0) {
          try {
            const destStat = await dest.stat(item.dest.path)
            if (destStat.size !== undefined && destStat.size !== item.bytesTotal) {
              log.warn('transfer', `Size mismatch for "${item.name}": sent ${fmtBytes(item.bytesTotal)}, destination reports ${fmtBytes(destStat.size)} — transfer may be incomplete`)
            }
          } catch {
            // stat after write is best-effort; don't fail the transfer
          }
        }
        item.status = 'done'
        item.bytesDone = item.bytesTotal
        this.netFailStreak = 0
        this.pauseMs = OUTAGE_PAUSE_START_MS

        // Cross-connection move: delete the source file now that it's safely copied.
        if (item.deleteSourceAfter) {
          try {
            const src = await getProvider(item.source.connectionId)
            await src.delete(item.source.path, 'file')
            log.info('transfer', `Deleted source "${item.source.path}" after move`)
          } catch (delErr) {
            log.warn('transfer', `Move complete but could not delete source "${item.source.path}": ${(delErr as Error).message}`)
          }
        }

        const durationMs = item.startedAt ? Date.now() - item.startedAt : undefined
        const avgSpeedBps = (durationMs && durationMs > 0 && item.bytesTotal > 0)
          ? Math.round(item.bytesTotal / (durationMs / 1000))
          : undefined
        const [srcName, dstName] = await Promise.all([
          this.resolveConnName(item.source.connectionId),
          this.resolveConnName(item.dest.connectionId)
        ])
        log.success('transfer', `Copied "${item.name}" (${fmtBytes(item.bytesTotal)})`, {
          route: `${srcName} → ${dstName}`,
          bytes: item.bytesTotal,
          speedBps: avgSpeedBps,
          durationMs
        })
      }
    } catch (err) {
      if (this.canceled.has(item.id)) {
        item.status = 'canceled'
        log.warn('transfer', `Canceled "${item.name}"`)
      } else {
        // A provider flags files that exist but can't be fetched yet (e.g. a Frame.io
        // file still processing) with code NOT_READY: skip it with a warning, keep the
        // batch moving, and don't treat it as a connection problem. Retry still works.
        const code = (err as { code?: string }).code
        const notReady = code === 'NOT_READY'
        const authExpired = code === 'AUTH_EXPIRED'
        if (authExpired) {
          // Not this file's fault: put it back in line and pause everything that needs this login.
          const connId = (err as { connectionId?: string }).connectionId ?? item.dest.connectionId
          this.holdForSignIn(connId)
          item.status = 'queued'
          item.error = undefined
          item.note = 'Paused — sign in again'
          item.bytesDone = 0
          item.speed = undefined
          requeued = true
          return
        }
        item.status = 'error'
        item.error = notReady ? `Skipped — ${(err as Error).message}` : (err as Error).message
        if (!notReady && !authExpired) {
          this.recordAdaptiveFailure(item.error)
          this.noteConnectionFailure(item.error)
        }
        const [srcName, dstName] = await Promise.all([
          this.resolveConnName(item.source.connectionId),
          this.resolveConnName(item.dest.connectionId)
        ])
        const logFn = notReady ? log.warn : log.error
        logFn('transfer', notReady ? `Skipped "${item.name}": ${(err as Error).message}` : `Failed "${item.name}": ${item.error}`, {
          route: `${srcName} → ${dstName}`,
          bytes: item.bytesTotal
        })
        if (!notReady && !authExpired && TRANSIENT_ERROR_RE.test(item.error ?? '')) this.scheduleAutoRetry(item)
      }
    } finally {
      this.activeStreams.delete(item.id)
      if (!requeued) item.finishedAt = Date.now()
      // Final emit so done/error/canceled status reaches the renderer immediately.
      this.emit('update', [item])
      this.scheduleEviction(item.id)
    }
  }
}

export const transferEngine = new TransferEngine()
