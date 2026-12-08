import { createHash } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { readFile } from 'node:fs/promises'
import { createServer, type IncomingMessage, type Server } from 'node:http'
import type { Duplex } from 'node:stream'
import { basename, dirname, isAbsolute, relative, resolve } from 'node:path'
import type { FunscriptAxis } from '@shared/constants'
import { parseFunscriptAxes, type FunscriptAction, type ParsedFunscriptAxes } from '@shared/funscript'
import type { ScriptVersion } from '@shared/schemas/media-meta'
import type { MfpOfsStatus } from '@shared/schemas/playback'
import { mediaBasename } from '../library/companion-grouping'
import type { MediaSourceReading } from './sources/port'

/**
 * MultiFunPlayer OFS WebSocket media-source bridge for the built-in video player.
 *
 * MultiFunPlayer has a built-in OFS (`ws://127.0.0.1:<port>/ofs`) WebSocket
 * media source that requires no C# plugin, performs no process-name check on
 * localhost, accepts any configured port, and natively speaks both real-time
 * playback telemetry (`media_change`, `duration_change`, `playbackspeed_change`,
 * `time_change`, `play_change`, `project_change`), exact per-axis script push
 * (`funscript_change`, `funscript_remove`), and reverse transport commands
 * (`change_play`, `change_time`).
 *
 * The server listens only while MultiFunPlayer is the selected script driver
 * and the built-in video player is the active video source. Switching away
 * closes every socket and stops listening so MultiFunPlayer automatically
 * disconnects and attaches to an external player (mpv, MPC-HC, HereSphere).
 */

export const DEFAULT_MFP_OFS_PORT = 8080

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11'
/** Commands from MFP are tiny JSON objects; cap frames well above anything valid. */
const MAX_INCOMING_BYTES = 1024 * 1024
/** Sync cadence while playing; MFP extrapolates at ~500 Hz between updates. */
const SYNC_INTERVAL_MS = 200

const OFS_AXES: readonly FunscriptAxis[] = ['main', 'surge', 'sway', 'twist', 'roll', 'pitch']

/**
 * Axis filename suffixes recognised by MultiFunPlayer's `DeviceAxisUtils`.
 * If a video's basename happens to end with one of these tokens (e.g.
 * `barrel.roll.mp4`), the primary axis name must be disambiguated so MFP routes
 * it to L0 (`*`) instead of the matching secondary axis.
 */
const MFP_AXIS_SUFFIXES = new Set([
  'surge',
  'sway',
  'twist',
  'roll',
  'pitch',
  'raw',
  'vib',
  'pump',
  'suck',
  'lube',
  'l0',
  'l1',
  'l2',
  'r0',
  'r1',
  'r2',
  'v0',
  'v1',
  'a0',
  'a1',
  'a2'
])

export interface OfsFunscriptPayload {
  version: '1.0'
  inverted: false
  actions: FunscriptAction[]
}

export type OfsAxisScripts = Partial<Record<FunscriptAxis, OfsFunscriptPayload>>

export interface MfpOfsBridgeHooks {
  /** Read the built-in player's current clock state. */
  read: () => MediaSourceReading
  /** MFP asked to pause or resume playback. */
  onSetPaused: (paused: boolean) => void
  /** MFP asked to seek to a position (milliseconds). */
  onSeek: (positionMs: number) => void
}

export interface MfpOfsBridgeEvents {
  status: (status: MfpOfsStatus) => void
}

/** Build an OFS script name that MultiFunPlayer routes to the intended axis. */
export function ofsScriptName(mediaPath: string, axis: FunscriptAxis): string {
  const rawBase = mediaBasename(basename(mediaPath)).trim() || 'video'
  if (axis !== 'main') return `${rawBase}.${axis}.funscript`
  const dot = rawBase.lastIndexOf('.')
  const tail = dot >= 0 ? rawBase.slice(dot + 1).toLowerCase() : ''
  const safeBase = MFP_AXIS_SUFFIXES.has(tail) ? `${rawBase}_main` : rawBase
  return `${safeBase}.funscript`
}

/**
 * Load and normalise a script version's axes into inline JSON payloads for
 * OFS `funscript_change`, respecting library boundaries and embedded tracks
 * inside merged multi-axis `.funscript` files.
 */
export async function loadOfsScripts(
  libraryRoot: string,
  mediaAbsPath: string,
  version: ScriptVersion | null
): Promise<OfsAxisScripts> {
  if (!version) return {}
  const mediaDir = dirname(mediaAbsPath)
  const documents = new Map<string, ParsedFunscriptAxes>()
  const out: OfsAxisScripts = {}
  for (const [axisKey, rel] of Object.entries(version.files)) {
    if (!rel) continue
    const axis = axisKey as FunscriptAxis
    if (!OFS_AXES.includes(axis)) continue
    const src = resolve(mediaDir, rel)
    const relToRoot = relative(libraryRoot, src)
    if (relToRoot.startsWith('..') || isAbsolute(relToRoot)) continue
    let axes = documents.get(src)
    if (!axes) {
      try {
        axes = parseFunscriptAxes(await readFile(src, 'utf-8'))
      } catch {
        axes = {}
      }
      documents.set(src, axes)
    }
    const sourceAxis = version.fileAxes?.[axis] ?? 'main'
    const parsed = axes[sourceAxis]
    if (!parsed) continue
    out[axis] = { version: '1.0', inverted: false, actions: parsed.actions }
  }
  return out
}

/** Encode an unmasked RFC 6455 server frame (supports payloads > 64 KiB). */
function encodeWsFrame(opcode: number, payload: Buffer): Buffer {
  const len = payload.length
  let header: Buffer
  if (len < 126) {
    header = Buffer.allocUnsafe(2)
    header[0] = 0x80 | (opcode & 0x0f)
    header[1] = len
  } else if (len < 65536) {
    header = Buffer.allocUnsafe(4)
    header[0] = 0x80 | (opcode & 0x0f)
    header[1] = 126
    header.writeUInt16BE(len, 2)
  } else {
    header = Buffer.allocUnsafe(10)
    header[0] = 0x80 | (opcode & 0x0f)
    header[1] = 127
    header.writeBigUInt64BE(BigInt(len), 2)
  }
  return Buffer.concat([header, payload])
}

class WsClient {
  private buffer: Buffer = Buffer.alloc(0)
  private fragments: Buffer[] = []
  private fragmentBytes = 0
  private fragmentOpcode: number | null = null
  private closed = false

  constructor(
    private readonly socket: Duplex,
    private readonly onText: (text: string) => void,
    private readonly onClose: () => void
  ) {
    socket.on('data', (chunk: Buffer) => this.onData(chunk))
    const finish = (): void => {
      if (this.closed) return
      this.closed = true
      this.onClose()
    }
    socket.on('close', finish)
    socket.on('error', finish)
    socket.on('end', finish)
  }

  feed(head: Buffer): void {
    if (head.length > 0) this.onData(head)
  }

  sendText(text: string): void {
    if (this.closed || this.socket.destroyed) return
    try {
      this.socket.write(encodeWsFrame(0x1, Buffer.from(text, 'utf-8')))
    } catch {
      this.destroy()
    }
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    try {
      if (!this.socket.destroyed) {
        this.socket.write(encodeWsFrame(0x8, Buffer.alloc(0)))
        this.socket.end()
      }
    } catch {
      // ignore close write errors on torn-down sockets
    }
    this.socket.destroy()
  }

  private destroy(): void {
    if (this.closed) return
    this.closed = true
    this.socket.destroy()
    this.onClose()
  }

  private onData(chunk: Buffer): void {
    if (this.closed) return
    this.buffer = this.buffer.length === 0 ? chunk : Buffer.concat([this.buffer, chunk])
    for (;;) {
      if (this.buffer.length < 2) return
      const b0 = this.buffer[0]!
      const b1 = this.buffer[1]!
      const fin = (b0 & 0x80) !== 0
      const opcode = b0 & 0x0f
      const masked = (b1 & 0x80) !== 0
      let payloadLen = b1 & 0x7f
      let offset = 2

      if (payloadLen === 126) {
        if (this.buffer.length < offset + 2) return
        payloadLen = this.buffer.readUInt16BE(offset)
        offset += 2
      } else if (payloadLen === 127) {
        if (this.buffer.length < offset + 8) return
        const big = this.buffer.readBigUInt64BE(offset)
        if (big > BigInt(MAX_INCOMING_BYTES)) {
          this.destroy()
          return
        }
        payloadLen = Number(big)
        offset += 8
      }

      if (payloadLen > MAX_INCOMING_BYTES) {
        this.destroy()
        return
      }

      const maskOffset = offset
      if (masked) offset += 4
      if (this.buffer.length < offset + payloadLen) return

      const payload = Buffer.from(this.buffer.subarray(offset, offset + payloadLen))
      if (masked) {
        for (let i = 0; i < payload.length; i++) {
          payload[i] = payload[i]! ^ this.buffer[maskOffset + (i & 3)]!
        }
      }
      this.buffer = this.buffer.subarray(offset + payloadLen)

      // Control frames (close, ping, pong) may be interleaved with fragments.
      if (opcode === 0x8) {
        try {
          if (!this.socket.destroyed) this.socket.write(encodeWsFrame(0x8, Buffer.alloc(0)))
        } catch {
          // ignore
        }
        this.destroy()
        return
      }
      if (opcode === 0x9) {
        try {
          if (!this.socket.destroyed) this.socket.write(encodeWsFrame(0x0a, payload))
        } catch {
          // ignore
        }
        continue
      }
      if (opcode === 0x0a) continue

      if (opcode === 0x1 || opcode === 0x2) {
        if (fin) {
          this.fragments = []
          this.fragmentBytes = 0
          this.fragmentOpcode = null
          if (opcode === 0x1) this.onText(payload.toString('utf-8'))
        } else {
          this.fragments = [payload]
          this.fragmentBytes = payload.length
          this.fragmentOpcode = opcode
        }
        continue
      }

      if (opcode === 0x0 && this.fragmentOpcode !== null) {
        this.fragmentBytes += payload.length
        if (this.fragmentBytes > MAX_INCOMING_BYTES) {
          this.destroy()
          return
        }
        this.fragments.push(payload)
        if (fin) {
          const full = Buffer.concat(this.fragments)
          const origOpcode = this.fragmentOpcode
          this.fragments = []
          this.fragmentBytes = 0
          this.fragmentOpcode = null
          if (origOpcode === 0x1) this.onText(full.toString('utf-8'))
        }
      }
    }
  }
}

export class MfpOfsBridge extends EventEmitter {
  private server: Server | null = null
  private readonly clients = new Set<WsClient>()
  private syncTimer: NodeJS.Timeout | null = null
  private hooks: MfpOfsBridgeHooks | null = null

  private enabled = false
  private configuredPort = DEFAULT_MFP_OFS_PORT
  private activePort = DEFAULT_MFP_OFS_PORT
  private errorCode: MfpOfsStatus['error'] = null
  private configSeq = 0
  private pendingConfig: Promise<void> = Promise.resolve()

  // Current playback session owned by the built-in player.
  private sessionPath: string | null = null
  private sessionScripts: OfsAxisScripts = {}

  // Last telemetry pushed to connected clients, so only deltas are sent.
  private announcedPath: string | null = null
  private lastDurationSec: number | null = null
  private lastSpeed: number | null = null
  private lastPlaying: boolean | null = null
  private lastPositionSec: number | null = null
  private lastTimeSentAtMs = 0

  override on<K extends keyof MfpOfsBridgeEvents>(e: K, l: MfpOfsBridgeEvents[K]): this {
    return super.on(e, l)
  }
  override emit<K extends keyof MfpOfsBridgeEvents>(
    e: K,
    ...args: Parameters<MfpOfsBridgeEvents[K]>
  ): boolean {
    return super.emit(e, ...args)
  }

  /** Wire the playback hooks once during playback-service initialisation. */
  attach(hooks: MfpOfsBridgeHooks): void {
    this.hooks = hooks
  }

  status(): MfpOfsStatus {
    const port = this.server ? this.activePort : this.configuredPort
    let state: MfpOfsStatus['state'] = 'off'
    if (this.enabled) {
      if (this.errorCode !== null) state = 'error'
      else if (this.clients.size > 0) state = 'connected'
      else if (this.server !== null) state = 'listening'
    }
    return {
      state,
      port,
      url: `ws://127.0.0.1:${port}/ofs`,
      clients: this.clients.size,
      error: this.errorCode
    }
  }

  /**
   * Enable or disable the server and apply port changes.
   * Serialised so rapid settings saves or player switches never leave a stale
   * socket open on the old port.
   */
  configure(opts: { enabled: boolean; port: number }): Promise<void> {
    const seq = ++this.configSeq
    this.pendingConfig = this.pendingConfig.then(() => this.applyConfigure(seq, opts))
    return this.pendingConfig
  }

  private async applyConfigure(seq: number, opts: { enabled: boolean; port: number }): Promise<void> {
    if (seq !== this.configSeq) return
    const port = Math.trunc(opts.port)
    const alreadyRunning =
      opts.enabled &&
      this.enabled &&
      this.server !== null &&
      this.configuredPort === port &&
      this.errorCode === null
    if (alreadyRunning) return

    this.enabled = opts.enabled
    this.configuredPort = port
    this.errorCode = null

    await this.stopServer()
    if (seq !== this.configSeq) return

    if (!opts.enabled) {
      this.emitStatus()
      return
    }

    await this.startServer(port)
    this.emitStatus()
  }

  private startServer(port: number): Promise<void> {
    return new Promise((resolve) => {
      const server = createServer((_req, res) => {
        res.statusCode = 426
        res.setHeader('Content-Type', 'text/plain')
        res.end('Upgrade Required')
      })

      const onStartupError = (err: NodeJS.ErrnoException): void => {
        this.errorCode = err.code === 'EADDRINUSE' ? 'port_in_use' : 'listen_failed'
        console.error(`[mfp-ofs] failed to listen on 127.0.0.1:${port}:`, err.message)
        try {
          server.close()
        } catch {
          // ignore
        }
        resolve()
      }

      server.once('error', onStartupError)
      server.on('upgrade', (req, socket, head) => this.handleUpgrade(req, socket, head))

      server.listen(port, '127.0.0.1', () => {
        server.off('error', onStartupError)
        const addr = server.address()
        this.activePort = typeof addr === 'object' && addr ? addr.port : port
        this.server = server
        this.errorCode = null
        console.log(`[mfp-ofs] listening on ws://127.0.0.1:${this.activePort}/ofs`)
        resolve()
      })
    })
  }

  private stopServer(): Promise<void> {
    this.stopSyncLoop()
    for (const client of this.clients) client.close()
    this.clients.clear()
    this.resetTelemetry()
    const server = this.server
    this.server = null
    if (!server) return Promise.resolve()
    return new Promise((resolve) => {
      server.close(() => resolve())
    })
  }

  private handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): void {
    const pathname = (req.url ?? '/').split('?')[0]?.replace(/\/+$/, '') || '/'
    const upgrade = String(req.headers.upgrade ?? '').toLowerCase()
    const key = req.headers['sec-websocket-key']

    if (
      upgrade !== 'websocket' ||
      typeof key !== 'string' ||
      !key.trim() ||
      (pathname !== '/ofs' && pathname !== '/')
    ) {
      socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n')
      socket.destroy()
      return
    }

    const accept = createHash('sha1').update(`${key.trim()}${WS_GUID}`).digest('base64')
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\n' +
        'Upgrade: websocket\r\n' +
        'Connection: Upgrade\r\n' +
        `Sec-WebSocket-Accept: ${accept}\r\n\r\n`
    )

    const client = new WsClient(
      socket,
      (text) => this.handleClientMessage(text),
      () => {
        if (!this.clients.delete(client)) return
        if (this.clients.size === 0) {
          this.stopSyncLoop()
          this.resetTelemetry()
        }
        this.emitStatus()
      }
    )

    this.clients.add(client)
    client.feed(head)
    this.sendSnapshot(client)
    this.ensureSyncLoop()
    this.emitStatus()
  }

  private handleClientMessage(raw: string): void {
    let parsed: unknown
    try {
      parsed = JSON.parse(raw)
    } catch {
      return
    }
    if (!parsed || typeof parsed !== 'object') return
    const msg = parsed as { type?: unknown; name?: unknown; data?: Record<string, unknown> }
    if (msg.type !== 'command' || typeof msg.name !== 'string' || !msg.data || typeof msg.data !== 'object') {
      return
    }
    if (msg.name === 'change_play' && typeof msg.data['playing'] === 'boolean') {
      this.hooks?.onSetPaused(!msg.data['playing'])
      return
    }
    if (msg.name === 'change_time') {
      const seconds = msg.data['time']
      if (typeof seconds === 'number' && Number.isFinite(seconds) && seconds >= 0) {
        this.hooks?.onSeek(seconds * 1000)
      }
    }
  }

  /**
   * Announce the media file and resolved per-axis scripts currently driven by
   * the built-in player. Passing the same `mediaPath` again updates only the
   * scripts so an in-place version switch preserves MFP's playback position.
   */
  setSession(mediaPath: string | null, scripts: OfsAxisScripts): void {
    const sameMedia =
      mediaPath !== null &&
      this.sessionPath !== null &&
      mediaPath.toLowerCase() === this.sessionPath.toLowerCase()
    this.sessionPath = mediaPath
    this.sessionScripts = scripts

    if (this.clients.size === 0) return

    if (mediaPath === null) {
      this.broadcastReset()
      return
    }

    if (!sameMedia || this.announcedPath === null) {
      this.broadcastEvent('media_change', { path: mediaPath })
      this.announcedPath = mediaPath
      this.lastDurationSec = null
      this.lastSpeed = null
      this.lastPlaying = null
      this.lastPositionSec = null
    }

    this.broadcastScripts(mediaPath, scripts)
    this.syncNow(true)
  }

  /** Clear the active media in MFP (e.g. when the built-in player closes). */
  clearSession(): void {
    this.sessionPath = null
    this.sessionScripts = {}
    if (this.clients.size > 0) this.broadcastReset()
  }

  /** Push the latest built-in player reading immediately (on pause, seek, open). */
  syncNow(forcePosition = false): void {
    if (this.clients.size === 0 || !this.hooks) return
    const reading = this.hooks.read()

    if (reading.path === null) {
      if (this.announcedPath !== null) this.broadcastReset()
      return
    }

    if (
      this.announcedPath === null ||
      this.announcedPath.toLowerCase() !== reading.path.toLowerCase()
    ) {
      this.broadcastEvent('media_change', { path: reading.path })
      this.announcedPath = reading.path
      this.lastDurationSec = null
      this.lastSpeed = null
      this.lastPlaying = null
      this.lastPositionSec = null
      if (
        this.sessionPath !== null &&
        this.sessionPath.toLowerCase() === reading.path.toLowerCase()
      ) {
        this.broadcastScripts(reading.path, this.sessionScripts)
      }
    }

    if (reading.durationMs !== null && Number.isFinite(reading.durationMs) && reading.durationMs >= 0) {
      const durationSec = reading.durationMs / 1000
      if (this.lastDurationSec === null || Math.abs(durationSec - this.lastDurationSec) > 0.05) {
        this.broadcastEvent('duration_change', { duration: durationSec })
        this.lastDurationSec = durationSec
      }
    }

    const speed = reading.playbackRate ?? 1
    if (Number.isFinite(speed) && speed > 0) {
      if (this.lastSpeed === null || Math.abs(speed - this.lastSpeed) > 0.001) {
        this.broadcastEvent('playbackspeed_change', { speed })
        this.lastSpeed = speed
      }
    }

    const playing = reading.paused === false

    if (reading.positionMs !== null && Number.isFinite(reading.positionMs) && reading.positionMs >= 0) {
      const positionSec = reading.positionMs / 1000
      const nowMs = performance.now()
      const movedWhilePaused =
        !playing && (this.lastPositionSec === null || Math.abs(positionSec - this.lastPositionSec) > 0.02)
      const stateChanging = this.lastPlaying !== playing
      const playingDue =
        playing &&
        (this.lastPositionSec === null ||
          nowMs - this.lastTimeSentAtMs >= SYNC_INTERVAL_MS - 30 ||
          Math.abs(positionSec - this.lastPositionSec) > 0.5)
      if (forcePosition || playingDue || movedWhilePaused || stateChanging) {
        this.broadcastEvent('time_change', { time: positionSec })
        this.lastPositionSec = positionSec
        this.lastTimeSentAtMs = nowMs
      }
    }

    if (this.lastPlaying !== playing) {
      this.broadcastEvent('play_change', { playing })
      this.lastPlaying = playing
    }
  }

  private sendSnapshot(client: WsClient): void {
    const reading = this.hooks?.read()
    const path = reading?.path ?? this.sessionPath
    if (!path) return

    this.sendEvent(client, 'media_change', { path })
    if (this.sessionPath !== null && this.sessionPath.toLowerCase() === path.toLowerCase()) {
      this.sendScripts(client, path, this.sessionScripts)
    }

    if (reading && reading.path !== null) {
      if (reading.durationMs !== null && Number.isFinite(reading.durationMs) && reading.durationMs >= 0) {
        const duration = reading.durationMs / 1000
        this.sendEvent(client, 'duration_change', { duration })
        this.lastDurationSec = duration
      }
      const speed = reading.playbackRate ?? 1
      if (Number.isFinite(speed) && speed > 0) {
        this.sendEvent(client, 'playbackspeed_change', { speed })
        this.lastSpeed = speed
      }
      if (reading.positionMs !== null && Number.isFinite(reading.positionMs) && reading.positionMs >= 0) {
        const time = reading.positionMs / 1000
        this.sendEvent(client, 'time_change', { time })
        this.lastPositionSec = time
        this.lastTimeSentAtMs = performance.now()
      }
      const playing = reading.paused === false
      this.sendEvent(client, 'play_change', { playing })
      this.lastPlaying = playing
    }
    this.announcedPath = path
  }

  private broadcastScripts(mediaPath: string, scripts: OfsAxisScripts): void {
    for (const client of this.clients) this.sendScripts(client, mediaPath, scripts)
  }

  private sendScripts(client: WsClient, mediaPath: string, scripts: OfsAxisScripts): void {
    for (const axis of OFS_AXES) {
      const name = ofsScriptName(mediaPath, axis)
      const funscript = scripts[axis]
      if (funscript) {
        this.sendEvent(client, 'funscript_change', { name, funscript })
      } else {
        this.sendEvent(client, 'funscript_remove', { name })
      }
    }
  }

  private broadcastReset(): void {
    if (this.lastPlaying === true) {
      this.broadcastEvent('play_change', { playing: false })
    }
    this.broadcastEvent('media_change', { path: '' })
    this.resetTelemetry()
  }

  private resetTelemetry(): void {
    this.announcedPath = null
    this.lastDurationSec = null
    this.lastSpeed = null
    this.lastPlaying = null
    this.lastPositionSec = null
    this.lastTimeSentAtMs = 0
  }

  private broadcastEvent(name: string, data: Record<string, unknown>): void {
    const payload = JSON.stringify({ type: 'event', name, data })
    for (const client of this.clients) client.sendText(payload)
  }

  private sendEvent(client: WsClient, name: string, data: Record<string, unknown>): void {
    client.sendText(JSON.stringify({ type: 'event', name, data }))
  }

  private ensureSyncLoop(): void {
    if (this.syncTimer) return
    this.syncTimer = setInterval(() => this.syncNow(false), SYNC_INTERVAL_MS)
    this.syncTimer.unref()
  }

  private stopSyncLoop(): void {
    if (!this.syncTimer) return
    clearInterval(this.syncTimer)
    this.syncTimer = null
  }

  private emitStatus(): void {
    this.emit('status', this.status())
  }

  async dispose(): Promise<void> {
    this.enabled = false
    this.sessionPath = null
    this.sessionScripts = {}
    await this.stopServer()
  }
}

export const mfpOfsBridge = new MfpOfsBridge()
