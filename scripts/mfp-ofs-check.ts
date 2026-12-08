import { createServer } from 'node:http'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  loadOfsScripts,
  MfpOfsBridge,
  ofsScriptName,
  type OfsAxisScripts
} from '../src/main/services/playback/mfp-ofs-bridge'
import { EMPTY_READING, type MediaSourceReading } from '../src/main/services/playback/sources/port'
import type { ScriptVersion } from '../src/shared/schemas/media-meta'

/**
 * Protocol and lifecycle checks for the built-in player's OFS WebSocket bridge
 * used by MultiFunPlayer. Exercises real RFC 6455 framing (including >64 KiB
 * funscript payloads), axis disambiguation, in-place script switching, reverse
 * transport commands, late-connecting snapshots, and port conflicts.
 */

let failures = 0

function check(name: string, ok: boolean, detail?: unknown): void {
  if (ok) {
    console.log(`  ok   ${name}`)
    return
  }
  failures++
  console.log(`  FAIL ${name}${detail === undefined ? '' : ` — ${JSON.stringify(detail)}`}`)
}

const wait = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))

interface ReceivedEvent {
  type: string
  name: string
  data: Record<string, unknown>
}

async function openWs(url: string): Promise<{
  ws: WebSocket
  events: ReceivedEvent[]
  waitFor: (pred: (e: ReceivedEvent) => boolean, timeoutMs?: number) => Promise<ReceivedEvent | null>
  closed: Promise<void>
}> {
  const ws = new WebSocket(url)
  const events: ReceivedEvent[] = []
  const waiters: Array<{ pred: (e: ReceivedEvent) => boolean; resolve: (e: ReceivedEvent) => void }> = []
  let resolveClosed!: () => void
  const closed = new Promise<void>((r) => {
    resolveClosed = r
  })

  ws.addEventListener('message', (ev) => {
    const parsed = JSON.parse(String(ev.data)) as ReceivedEvent
    events.push(parsed)
    for (let i = waiters.length - 1; i >= 0; i--) {
      if (waiters[i]!.pred(parsed)) {
        const w = waiters.splice(i, 1)[0]!
        w.resolve(parsed)
      }
    }
  })
  ws.addEventListener('close', () => resolveClosed())

  await new Promise<void>((resolve, reject) => {
    ws.addEventListener('open', () => resolve(), { once: true })
    ws.addEventListener('error', (e) => reject(e), { once: true })
  })

  const waitFor = (
    pred: (e: ReceivedEvent) => boolean,
    timeoutMs = 2000
  ): Promise<ReceivedEvent | null> => {
    const existing = events.find(pred)
    if (existing) return Promise.resolve(existing)
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        const idx = waiters.findIndex((w) => w.resolve === onMatch)
        if (idx >= 0) waiters.splice(idx, 1)
        resolve(null)
      }, timeoutMs)
      const onMatch = (e: ReceivedEvent): void => {
        clearTimeout(timer)
        resolve(e)
      }
      waiters.push({ pred, resolve: onMatch })
    })
  }

  return { ws, events, waitFor, closed }
}

async function axisNamingAndLoading(): Promise<void> {
  console.log('mfp-ofs naming and script loading')

  check('plain video main axis', ofsScriptName('D:/lib/clip.mp4', 'main') === 'clip.funscript')
  check('plain video roll axis', ofsScriptName('D:/lib/clip.mp4', 'roll') === 'clip.roll.funscript')
  check(
    'basename ending with axis suffix disambiguates main axis',
    ofsScriptName('D:/lib/barrel.roll.mp4', 'main') === 'barrel.roll_main.funscript'
  )

  const root = await mkdtemp(join(tmpdir(), 'fsmgr-ofs-lib-'))
  try {
    const video = join(root, 'scene.mp4')
    const merged = join(root, 'scene.funscript')
    const outside = join(tmpdir(), 'outside.funscript')
    await writeFile(
      merged,
      JSON.stringify({
        version: '1.0',
        actions: [
          { at: 0, pos: 10 },
          { at: 1000, pos: 90 }
        ],
        axes: [
          {
            id: 'R1',
            actions: [
              { at: 0, pos: 50 },
              { at: 1000, pos: 20 }
            ]
          }
        ]
      })
    )
    await writeFile(outside, JSON.stringify({ actions: [{ at: 0, pos: 50 }] }))

    const version: ScriptVersion = {
      id: 'v1',
      name: 'Default',
      isDefault: true,
      files: { main: 'scene.funscript', roll: 'scene.funscript', pitch: '../outside.funscript' },
      fileAxes: { roll: 'roll' }
    }
    const loaded = await loadOfsScripts(root, video, version)
    check('loads main track from merged file', loaded.main?.actions.length === 2, loaded.main)
    check(
      'extracts embedded roll track via fileAxes',
      loaded.roll?.actions[1]?.pos === 20,
      loaded.roll
    )
    check('rejects script paths escaping the library', loaded.pitch === undefined)

    const empty = await loadOfsScripts(root, video, null)
    check('null version yields empty script map', Object.keys(empty).length === 0)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}

async function protocolFlow(): Promise<void> {
  console.log('mfp-ofs WebSocket protocol')

  const bridge = new MfpOfsBridge()
  let reading: MediaSourceReading = { ...EMPTY_READING }
  const pauseCalls: boolean[] = []
  const seekCalls: number[] = []

  bridge.attach({
    read: () => reading,
    onSetPaused: (p) => pauseCalls.push(p),
    onSeek: (ms) => seekCalls.push(ms)
  })

  check('starts off', bridge.status().state === 'off')
  await bridge.configure({ enabled: true, port: 0 })
  const listening = bridge.status()
  check('transitions to listening on ephemeral port', listening.state === 'listening' && listening.port > 0, listening)

  const client1 = await openWs(listening.url)
  await wait(40)
  check('transitions to connected when MFP attaches', bridge.status().state === 'connected')

  // Large funscript (> 70 KiB) exercises 64-bit WebSocket framing (> 65535 bytes).
  const bigActions = Array.from({ length: 3500 }, (_, i) => ({
    at: i * 50,
    pos: (i * 17) % 101
  }))
  const multiScripts: OfsAxisScripts = {
    main: { version: '1.0', inverted: false, actions: bigActions },
    roll: { version: '1.0', inverted: false, actions: [{ at: 0, pos: 50 }, { at: 500, pos: 80 }] }
  }

  const mediaPath = 'D:/lib/demo.mp4'
  reading = {
    path: mediaPath,
    positionMs: 12_500,
    durationMs: 180_000,
    paused: false,
    playbackRate: 1.25,
    volume: 100
  }
  bridge.setSession(mediaPath, multiScripts)

  const mediaEv = await client1.waitFor((e) => e.name === 'media_change')
  check('pushes media_change with path', mediaEv?.data['path'] === mediaPath, mediaEv)

  const mainEv = await client1.waitFor(
    (e) => e.name === 'funscript_change' && e.data['name'] === 'demo.funscript'
  )
  const mainObj = mainEv?.data['funscript'] as { actions?: unknown[] } | undefined
  check('pushes >64 KiB funscript payload intact', mainObj?.actions?.length === 3500, mainObj?.actions?.length)

  const rollEv = await client1.waitFor(
    (e) => e.name === 'funscript_change' && e.data['name'] === 'demo.roll.funscript'
  )
  check('pushes secondary roll axis', Boolean(rollEv))

  const pitchRemove = await client1.waitFor(
    (e) => e.name === 'funscript_remove' && e.data['name'] === 'demo.pitch.funscript'
  )
  check('clears unused axes via funscript_remove', Boolean(pitchRemove))

  const durEv = await client1.waitFor((e) => e.name === 'duration_change')
  check('pushes duration in seconds', durEv?.data['duration'] === 180, durEv)

  const speedEv = await client1.waitFor((e) => e.name === 'playbackspeed_change')
  check('pushes playback speed', speedEv?.data['speed'] === 1.25, speedEv)

  const timeEv = await client1.waitFor((e) => e.name === 'time_change')
  check('pushes position in seconds', timeEv?.data['time'] === 12.5, timeEv)

  const playEv = await client1.waitFor((e) => e.name === 'play_change')
  check('pushes play state', playEv?.data['playing'] === true, playEv)

  // In-place switch to single-axis version should NOT re-send media_change, and must remove roll.
  const beforeSwitchCount = client1.events.filter((e) => e.name === 'media_change').length
  client1.events.length = 0
  bridge.setSession(mediaPath, { main: multiScripts.main })
  const rollRemoved = await client1.waitFor(
    (e) => e.name === 'funscript_remove' && e.data['name'] === 'demo.roll.funscript'
  )
  check('in-place version switch removes dropped axis', Boolean(rollRemoved))
  check(
    'in-place version switch keeps media session without media_change',
    client1.events.filter((e) => e.name === 'media_change').length === 0 && beforeSwitchCount === 1
  )

  // Video-only switch clears all axes including main.
  client1.events.length = 0
  bridge.setSession(mediaPath, {})
  const mainRemoved = await client1.waitFor(
    (e) => e.name === 'funscript_remove' && e.data['name'] === 'demo.funscript'
  )
  check('video-only switch clears main axis', Boolean(mainRemoved))

  // Late-connecting client receives full snapshot immediately.
  bridge.setSession(mediaPath, { main: multiScripts.main })
  const client2 = await openWs(listening.url)
  const snapMedia = await client2.waitFor((e) => e.name === 'media_change')
  const snapScript = await client2.waitFor(
    (e) => e.name === 'funscript_change' && e.data['name'] === 'demo.funscript'
  )
  const snapPlay = await client2.waitFor((e) => e.name === 'play_change')
  check(
    'late-connecting client gets full snapshot',
    snapMedia?.data['path'] === mediaPath && Boolean(snapScript) && snapPlay?.data['playing'] === true
  )

  // Reverse commands from MFP -> built-in player.
  client1.ws.send(JSON.stringify({ type: 'command', name: 'change_play', data: { playing: false } }))
  client1.ws.send(JSON.stringify({ type: 'command', name: 'change_time', data: { time: 42.5 } }))
  await wait(50)
  check('reverse change_play calls onSetPaused(true)', pauseCalls[0] === true, pauseCalls)
  check('reverse change_time calls onSeek(42500)', seekCalls[0] === 42_500, seekCalls)

  // Clearing session resets MFP (play_change false + empty media_change).
  client1.events.length = 0
  reading = { ...EMPTY_READING }
  bridge.clearSession()
  const resetPlay = await client1.waitFor((e) => e.name === 'play_change' && e.data['playing'] === false)
  const resetMedia = await client1.waitFor((e) => e.name === 'media_change' && e.data['path'] === '')
  check('clearSession pauses and resets MFP', Boolean(resetPlay) && Boolean(resetMedia))

  // Disabling bridge disconnects clients and stops listening.
  await bridge.configure({ enabled: false, port: listening.port })
  await Promise.all([client1.closed, client2.closed])
  check('disabling bridge drops clients and sets state off', bridge.status().state === 'off')

  // Port conflict reports port_in_use instead of throwing.
  const blocker = createServer()
  await new Promise<void>((r) => blocker.listen(0, '127.0.0.1', () => r()))
  const blockedPort = (blocker.address() as { port: number }).port
  try {
    await bridge.configure({ enabled: true, port: blockedPort })
    const errStatus = bridge.status()
    check(
      'port conflict reports error port_in_use cleanly',
      errStatus.state === 'error' && errStatus.error === 'port_in_use',
      errStatus
    )
  } finally {
    await bridge.dispose()
    await new Promise<void>((r) => blocker.close(() => r()))
  }
}

await axisNamingAndLoading()
await protocolFlow()

if (failures > 0) {
  console.error(`\nmfp-ofs-check: ${failures} failed`)
  process.exit(1)
}
console.log('\nmfp-ofs-check: all passed')
