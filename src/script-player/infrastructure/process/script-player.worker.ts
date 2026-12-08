import { isIP } from 'node:net'
import { Dispatcher, ProxyAgent, getGlobalDispatcher, setGlobalDispatcher } from 'undici'
import { ScriptPlayerSession } from '../../application/services/script-player-session'
import { createOutputTransport } from '../outputs/factory'
import { SerialTCodeTransport } from '../outputs/serial'
import { loadScriptFile, loadScriptFiles, scriptFiles } from '../scripts/load-scripts'
import { RemotePlaybackClock } from './remote-clock'
import type { WorkerInboundMessage, WorkerOutboundMessage } from './protocol'

/**
 * Isolated Electron utilityProcess hosting the built-in script player.
 *
 * Running the 3ms axis pipeline and serial/network outputs in a dedicated OS
 * process gives it its own V8 isolate, GC and libuv default event loop (which
 * Windows serialport writes require), keeping device timing immune to library
 * scans, SQLite commits and downloads in the main process.
 */

const parentPort = process.parentPort
if (!parentPort) {
  throw new Error('script-player worker must run inside an Electron utilityProcess')
}

function post(message: WorkerOutboundMessage): void {
  parentPort!.postMessage(message)
}

function isLocalHost(hostname: string): boolean {
  const host = hostname.replace(/^\[|\]$/g, '').toLowerCase()
  const family = isIP(host)
  if (family === 4) {
    const [a = 0, b = 0] = host.split('.').map(Number)
    return (
      a === 127 ||
      a === 10 ||
      a === 0 ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 169 && b === 254)
    )
  }
  if (family === 6) return host === '::1' || /^f[cd]/.test(host) || /^fe[89ab]/.test(host)
  return host === 'localhost' || host.endsWith('.localhost') || !host.includes('.')
}

function isLocalOrigin(origin: string | URL | undefined): boolean {
  if (!origin) return false
  try {
    return isLocalHost(new URL(String(origin)).hostname)
  } catch {
    return false
  }
}

let directDispatcher: Dispatcher | null = null
let activeProxyUrl = ''
let activeProxyAgent: ProxyAgent | null = null

class WorkerRoutingDispatcher extends Dispatcher {
  override dispatch(options: Dispatcher.DispatchOptions, handler: Dispatcher.DispatchHandler): boolean {
    const useProxy = activeProxyAgent !== null && !isLocalOrigin(options.origin)
    return (useProxy ? activeProxyAgent! : directDispatcher!).dispatch(options, handler)
  }
}

function applyProxy(proxyUrl: string): void {
  const next = proxyUrl.trim()
  if (next === activeProxyUrl) return
  if (!directDispatcher) {
    directDispatcher = getGlobalDispatcher()
    setGlobalDispatcher(new WorkerRoutingDispatcher())
  }
  const previous = activeProxyAgent
  activeProxyUrl = next
  activeProxyAgent = next ? new ProxyAgent(next) : null
  if (previous) void previous.close().catch(() => {})
}

const clock = new RemotePlaybackClock()
const session = new ScriptPlayerSession(createOutputTransport, scriptFiles)
session.setClock(clock)
session.on('changed', (status) => post({ type: 'status', status }))

/** Bumped on every load/clear so a slow file read cannot land after a newer one. */
let loadGeneration = 0

async function handleRpc(msg: Extract<WorkerInboundMessage, { type: 'rpc' }>): Promise<unknown> {
  switch (msg.method) {
    case 'connect':
      await session.connect(msg.id)
      return session.status()
    case 'disconnect':
      await session.disconnect(msg.id)
      return session.status()
    case 'load': {
      const generation = ++loadGeneration
      const scripts = await loadScriptFiles(msg.payload.files, msg.payload.fileAxes)
      if (generation !== loadGeneration) return session.status()
      session.load(msg.payload.mediaId, msg.payload.scriptVersionId, scripts)
      return session.status()
    }
    case 'axis-load': {
      const file = await loadScriptFile(msg.path, msg.axis, true)
      if (!file) {
        const error = new Error('script unreadable') as Error & { code?: string }
        error.code = 'script_unreadable'
        throw error
      }
      session.loadAxisScript(msg.axis, file)
      return session.status()
    }
    case 'axis-clear':
      session.clearAxisScript(msg.axis)
      return session.status()
    case 'axis-reload':
      session.reloadAxisScript(msg.axis)
      return session.status()
    case 'axis-lock':
      session.setAxisLocked(msg.axis, msg.locked)
      return session.status()
    case 'list-serial-ports':
      return SerialTCodeTransport.list()
    case 'dispose':
      await session.dispose()
      if (activeProxyAgent) {
        await activeProxyAgent.close().catch(() => {})
        activeProxyAgent = null
      }
      return undefined
  }
}

parentPort.on('message', (event) => {
  const msg = event.data as WorkerInboundMessage
  switch (msg.type) {
    case 'set-enabled':
      session.setEnabled(msg.enabled)
      break
    case 'configure':
      applyProxy(msg.proxyUrl)
      session.configure(msg.settings)
      break
    case 'set-proxy':
      applyProxy(msg.proxyUrl)
      break
    case 'clock':
      clock.apply(msg.clock)
      break
    case 'clear':
      ++loadGeneration
      session.clear()
      break
    case 'preview-ranges':
      session.previewRanges(msg.id, msg.ranges)
      break
    case 'reset-curve':
      session.resetCurve(msg.axis)
      break
    case 'rpc':
      void handleRpc(msg)
        .then((value) => {
          post({ type: 'response', reqId: msg.reqId, ok: true, value })
          if (msg.method === 'dispose') process.exit(0)
        })
        .catch((error: unknown) => {
          const code = typeof (error as { code?: unknown } | null)?.code === 'string'
            ? (error as { code: string }).code
            : undefined
          post({
            type: 'response',
            reqId: msg.reqId,
            ok: false,
            ...(code ? { code } : {}),
            message: error instanceof Error ? error.message : String(error)
          })
          if (msg.method === 'dispose') process.exit(0)
        })
      break
  }
})

process.on('uncaughtException', (error) => {
  console.error('[script-player-worker] uncaught exception:', error)
})

process.on('unhandledRejection', (reason) => {
  console.error('[script-player-worker] unhandled rejection:', reason)
})
