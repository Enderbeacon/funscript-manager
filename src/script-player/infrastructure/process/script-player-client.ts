import { EventEmitter } from 'node:events'
import { utilityProcess, type UtilityProcess } from 'electron'
import { AppError, type AppErrorCode } from '@shared/errors'
import type { PlaybackClockPort } from '../../application/ports/playback-clock'
import type {
  AxisScriptStatus,
  OutputRuntimeStatus,
  ScriptPlayerStatus
} from '../../application/services/script-player-session'
import type { AxisActivity } from '../../domain/engine/script-engine'
import {
  DEFAULT_AXIS_MOTION,
  SCRIPT_PLAYER_AXES,
  type ScriptPlayerAxis,
  type ScriptPlayerSettings,
  type TCodeOutputProfile
} from '../../shared/config'
import { isProtectedString, unprotectString } from '../credentials/protected-string'
import { SerialTCodeTransport } from '../outputs/serial'
import type {
  ClockSyncPayload,
  LoadScriptsPayload,
  WorkerInboundMessage,
  WorkerOutboundMessage,
  WorkerRpcMethod
} from './protocol'
import workerPath from './script-player.worker?modulePath'

interface PendingRpc {
  resolve: (value: unknown) => void
  reject: (error: Error) => void
}

const DEFAULT_SETTINGS: ScriptPlayerSettings = {
  syncOffsetMs: 0,
  autoConnectScanDelayMs: 2500,
  autoConnectScanIntervalMs: 5000,
  syncDurationMs: 2500,
  axes: DEFAULT_AXIS_MOTION,
  outputs: []
}

/** Steady-state clock heartbeat while playback is active; discrete state changes push immediately. */
const CLOCK_HEARTBEAT_MS = 100
/** Grace window for DSTOP + serial disconnect before force-killing the worker on shutdown. */
const DISPOSE_TIMEOUT_MS = 2000
/** Delay before respawning after an unexpected worker crash. */
const RESPAWN_DELAY_MS = 1000

function emptyScripts(): Record<ScriptPlayerAxis, AxisScriptStatus> {
  return Object.fromEntries(
    SCRIPT_PLAYER_AXES.map((axis) => [
      axis,
      { name: null, path: null, linkedFrom: null, manual: false, locked: false }
    ])
  ) as Record<ScriptPlayerAxis, AxisScriptStatus>
}

function emptyActivity(): Record<ScriptPlayerAxis, AxisActivity> {
  return Object.fromEntries(
    SCRIPT_PLAYER_AXES.map((axis) => [
      axis,
      { speedLimited: false, smartLimited: false, curveTime: null }
    ])
  ) as Record<ScriptPlayerAxis, AxisActivity>
}

function idleStatus(enabled: boolean, settings: ScriptPlayerSettings): ScriptPlayerStatus {
  return {
    enabled,
    phase: 'idle',
    mediaId: null,
    scriptVersionId: null,
    positionMs: null,
    axes: {},
    syncing: false,
    homing: false,
    scripts: emptyScripts(),
    activity: emptyActivity(),
    outputs: settings.outputs.map(
      (profile): OutputRuntimeStatus => ({
        id: profile.id,
        name: profile.name,
        state: 'disconnected',
        error: null,
        sentMessages: 0,
        receivedMessages: 0,
        lastSentAt: null,
        lastReceivedAt: null,
        lastResponse: null,
        updateRate: 0,
        retrying: false
      })
    )
  }
}

/** Decrypt Handy connection keys on the main process before handing settings to the worker. */
function decryptSettingsForWorker(settings: ScriptPlayerSettings): ScriptPlayerSettings {
  return {
    ...settings,
    outputs: settings.outputs.map((profile) => {
      if (profile.transport !== 'handy' || !profile.connectionKey) return profile
      if (!isProtectedString(profile.connectionKey)) return profile
      try {
        return { ...profile, connectionKey: unprotectString(profile.connectionKey) }
      } catch (error) {
        console.error('[script-player] failed to decrypt Handy connection key:', error)
        return { ...profile, connectionKey: '' }
      }
    })
  }
}

/**
 * Main-process controller for the isolated script-player utilityProcess.
 *
 * The worker is only forked while the internal script route is enabled, so
 * users on the MultiFunPlayer route pay zero extra process overhead and no
 * serial ports are touched by this process.
 */
export class ScriptPlayerClient extends EventEmitter {
  private worker: UtilityProcess | null = null
  private workerGeneration = 0
  private enabled = false
  private disposed = false
  private settings: ScriptPlayerSettings = DEFAULT_SETTINGS
  private proxyUrl = ''
  private loaded: LoadScriptsPayload | null = null
  private clock: PlaybackClockPort = {
    sample: () => ({ mediaId: null, scriptVersionId: null, positionMs: null, paused: null })
  }
  private lastStatus: ScriptPlayerStatus = idleStatus(false, DEFAULT_SETTINGS)
  private nextReqId = 1
  private pending = new Map<number, PendingRpc>()
  private heartbeat: NodeJS.Timeout | null = null
  private respawnTimer: NodeJS.Timeout | null = null
  private lastSentClockKey = ''

  setClock(clock: PlaybackClockPort): void {
    this.clock = clock
  }

  setProxy(proxyUrl: string): void {
    const next = proxyUrl.trim()
    if (next === this.proxyUrl) return
    this.proxyUrl = next
    if (this.worker) this.post({ type: 'set-proxy', proxyUrl: next })
  }

  /**
   * Push the current playback clock to the worker immediately.
   * Called on discrete playback transitions (play, pause, seek, speed, media
   * change) and on a low-frequency heartbeat during active playback.
   */
  syncClock(discontinuity = false): void {
    if (!this.worker || !this.enabled) return
    const sample = this.clock.sample()
    const playbackRate = sample.playbackRate ?? 1
    // Skip redundant idle ticks when nothing is playing or loaded.
    const key = `${sample.mediaId ?? ''}|${sample.scriptVersionId ?? ''}|${sample.paused ?? ''}|${playbackRate}`
    if (!discontinuity && sample.paused !== false && sample.positionMs === null && key === this.lastSentClockKey) {
      return
    }
    this.lastSentClockKey = key
    const clock: ClockSyncPayload = {
      mediaId: sample.mediaId,
      scriptVersionId: sample.scriptVersionId,
      positionMs: sample.positionMs,
      paused: sample.paused,
      playbackRate,
      discontinuity
    }
    this.post({ type: 'clock', clock })
    this.updateHeartbeat(sample.paused === false)
  }

  setEnabled(enabled: boolean): void {
    if (enabled === this.enabled) return
    this.enabled = enabled
    this.clearRespawn()
    if (enabled) {
      this.ensureWorker()
    } else {
      this.loaded = null
      this.stopHeartbeat()
      const current = this.worker
      this.lastStatus = idleStatus(false, this.settings)
      this.emitChanged()
      if (current) void this.shutdownWorker(current)
    }
  }

  configure(settings: ScriptPlayerSettings): void {
    this.settings = settings
    if (!this.enabled) {
      this.lastStatus = idleStatus(false, settings)
      this.emitChanged()
      return
    }
    this.ensureWorker()
    this.post({
      type: 'configure',
      settings: decryptSettingsForWorker(settings),
      proxyUrl: this.proxyUrl
    })
  }

  async load(
    mediaId: string,
    scriptVersionId: string,
    files: Partial<Record<ScriptPlayerAxis, string>>,
    fileAxes?: Partial<Record<ScriptPlayerAxis, ScriptPlayerAxis>>
  ): Promise<void> {
    if (!this.enabled) return
    const payload: LoadScriptsPayload = { mediaId, scriptVersionId, files, fileAxes }
    this.loaded = payload
    this.ensureWorker()
    this.syncClock(true)
    const status = (await this.rpc({ type: 'rpc', method: 'load', payload })) as ScriptPlayerStatus
    this.applyStatus(status)
  }

  clear(): void {
    this.loaded = null
    if (!this.worker) return
    this.post({ type: 'clear' })
    this.syncClock(true)
  }

  status(): ScriptPlayerStatus {
    return this.lastStatus
  }

  previewRanges(id: string, ranges: TCodeOutputProfile['ranges']): void {
    if (!this.worker || !this.enabled) return
    this.post({ type: 'preview-ranges', id, ranges })
  }

  async connect(id: string): Promise<ScriptPlayerStatus> {
    if (!this.enabled) return this.lastStatus
    this.ensureWorker()
    this.syncClock(false)
    const status = (await this.rpc({ type: 'rpc', method: 'connect', id })) as ScriptPlayerStatus
    this.applyStatus(status)
    return status
  }

  async disconnect(id: string): Promise<ScriptPlayerStatus> {
    if (!this.worker) return this.lastStatus
    const status = (await this.rpc({ type: 'rpc', method: 'disconnect', id })) as ScriptPlayerStatus
    this.applyStatus(status)
    return status
  }

  async loadAxisScript(axis: ScriptPlayerAxis, path: string): Promise<ScriptPlayerStatus> {
    if (!this.enabled) return this.lastStatus
    this.ensureWorker()
    this.syncClock(false)
    const status = (await this.rpc({ type: 'rpc', method: 'axis-load', axis, path })) as ScriptPlayerStatus
    this.applyStatus(status)
    return status
  }

  async clearAxisScript(axis: ScriptPlayerAxis): Promise<ScriptPlayerStatus> {
    if (!this.worker) return this.lastStatus
    const status = (await this.rpc({ type: 'rpc', method: 'axis-clear', axis })) as ScriptPlayerStatus
    this.applyStatus(status)
    return status
  }

  async reloadAxisScript(axis: ScriptPlayerAxis): Promise<ScriptPlayerStatus> {
    if (!this.worker) return this.lastStatus
    const status = (await this.rpc({ type: 'rpc', method: 'axis-reload', axis })) as ScriptPlayerStatus
    this.applyStatus(status)
    return status
  }

  async setAxisLocked(axis: ScriptPlayerAxis, locked: boolean): Promise<ScriptPlayerStatus> {
    if (!this.worker) return this.lastStatus
    const status = (await this.rpc({ type: 'rpc', method: 'axis-lock', axis, locked })) as ScriptPlayerStatus
    this.applyStatus(status)
    return status
  }

  axisScriptPath(axis: ScriptPlayerAxis): string | null {
    return this.lastStatus.scripts[axis]?.path ?? null
  }

  resetCurve(axis: ScriptPlayerAxis): void {
    if (!this.worker) return
    this.post({ type: 'reset-curve', axis })
  }

  async listSerialPorts(): Promise<{ path: string; manufacturer: string | null }[]> {
    if (this.worker) {
      return (await this.rpc({ type: 'rpc', method: 'list-serial-ports' })) as {
        path: string
        manufacturer: string | null
      }[]
    }
    return SerialTCodeTransport.list()
  }

  async dispose(): Promise<void> {
    this.disposed = true
    this.enabled = false
    this.clearRespawn()
    this.stopHeartbeat()
    const current = this.worker
    if (current) await this.shutdownWorker(current)
  }

  private ensureWorker(): void {
    if (this.worker || this.disposed || !this.enabled) return
    this.clearRespawn()
    const generation = ++this.workerGeneration
    const child = utilityProcess.fork(workerPath, [], { serviceName: 'ScriptPlayer' })
    this.worker = child
    this.lastSentClockKey = ''

    child.on('message', (raw) => {
      if (generation !== this.workerGeneration) return
      const msg = raw as WorkerOutboundMessage
      if (msg.type === 'status') {
        this.applyStatus(msg.status)
        return
      }
      if (msg.type === 'response') {
        const waiter = this.pending.get(msg.reqId)
        if (!waiter) return
        this.pending.delete(msg.reqId)
        if (msg.ok) waiter.resolve(msg.value)
        else if (msg.code) waiter.reject(new AppError(msg.code as AppErrorCode))
        else waiter.reject(new Error(msg.message))
      }
    })

    child.on('exit', (code) => {
      if (generation !== this.workerGeneration) return
      this.worker = null
      this.stopHeartbeat()
      this.rejectAllPending(new Error(`script-player worker exited (${code})`))
      if (this.disposed || !this.enabled) return
      console.error(`[script-player] utilityProcess exited unexpectedly (code ${code}), restarting`)
      this.lastStatus = {
        ...this.lastStatus,
        phase: 'idle',
        axes: {},
        syncing: false,
        homing: false,
        outputs: this.lastStatus.outputs.map((out) =>
          out.state === 'connected' || out.state === 'connecting'
            ? { ...out, state: 'error', error: 'connection_lost', updateRate: 0 }
            : out
        )
      }
      this.emitChanged()
      this.respawnTimer = setTimeout(() => {
        this.respawnTimer = null
        if (!this.disposed && this.enabled) this.ensureWorker()
      }, RESPAWN_DELAY_MS)
      this.respawnTimer.unref()
    })

    this.post({ type: 'set-enabled', enabled: true })
    this.post({
      type: 'configure',
      settings: decryptSettingsForWorker(this.settings),
      proxyUrl: this.proxyUrl
    })
    if (this.loaded) {
      void this.rpc({ type: 'rpc', method: 'load', payload: this.loaded })
        .then((status) => this.applyStatus(status as ScriptPlayerStatus))
        .catch((error) => console.error('[script-player] reload after spawn failed:', error))
    }
    this.syncClock(true)
  }

  private async shutdownWorker(child: UtilityProcess): Promise<void> {
    const isCurrent = this.worker === child
    if (isCurrent) {
      ++this.workerGeneration
      this.worker = null
      this.rejectAllPending(new Error('script-player worker stopping'))
    }
    await new Promise<void>((resolve) => {
      let settled = false
      const done = (): void => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolve()
      }
      const timer = setTimeout(() => {
        try {
          child.kill()
        } catch {
          // Process already exited.
        }
        done()
      }, DISPOSE_TIMEOUT_MS)
      timer.unref()
      child.once('exit', done)
      try {
        child.postMessage({ type: 'rpc', reqId: 0, method: 'dispose' } satisfies WorkerInboundMessage)
      } catch {
        done()
      }
    })
  }

  private post(message: WorkerInboundMessage): void {
    try {
      this.worker?.postMessage(message)
    } catch (error) {
      console.error('[script-player] failed to post to worker:', error)
    }
  }

  private rpc(call: { type: 'rpc' } & WorkerRpcMethod): Promise<unknown> {
    if (!this.worker) return Promise.reject(new Error('script-player worker is not running'))
    const reqId = this.nextReqId++
    return new Promise<unknown>((resolve, reject) => {
      this.pending.set(reqId, { resolve, reject })
      this.post({ ...call, reqId })
    })
  }

  private rejectAllPending(error: Error): void {
    for (const waiter of this.pending.values()) waiter.reject(error)
    this.pending.clear()
  }

  private applyStatus(status: ScriptPlayerStatus): void {
    this.lastStatus = status
    this.updateHeartbeat(status.phase === 'playing')
    this.emitChanged()
  }

  private updateHeartbeat(playing: boolean): void {
    const needed =
      this.worker !== null &&
      this.enabled &&
      (playing || this.loaded !== null || this.lastStatus.outputs.some((o) => o.state === 'connected'))
    if (needed && !this.heartbeat) {
      this.heartbeat = setInterval(() => this.syncClock(false), CLOCK_HEARTBEAT_MS)
      this.heartbeat.unref()
    } else if (!needed && this.heartbeat) {
      this.stopHeartbeat()
    }
  }

  private stopHeartbeat(): void {
    if (this.heartbeat) clearInterval(this.heartbeat)
    this.heartbeat = null
  }

  private clearRespawn(): void {
    if (this.respawnTimer) clearTimeout(this.respawnTimer)
    this.respawnTimer = null
  }

  private emitChanged(): void {
    this.emit('changed', this.lastStatus)
  }
}
