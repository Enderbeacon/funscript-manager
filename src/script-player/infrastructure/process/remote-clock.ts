import type { PlaybackClockPort, PlaybackSample } from '../../application/ports/playback-clock'
import type { ClockSyncPayload } from './protocol'

interface ClockAnchor {
  positionMs: number
  atMs: number
  speed: number
  paused: boolean
  correctionMs: number
  correctionDurationMs: number
}

const CORRECTION_MS = 250
const DISCONTINUITY_MS = 250

/**
 * Local playback clock inside the script-player utility process.
 *
 * The main process pushes position anchors as playback state changes and at a
 * low heartbeat during playback. Between anchors, this clock extrapolates
 * monotonically on the utility process's own timer so main-process work
 * (library scans, SQLite writes, downloads, GC pauses) never freezes or steps
 * device motion. Small drift is eased out monotonically rather than stepping
 * backwards.
 */
export class RemotePlaybackClock implements PlaybackClockPort {
  private mediaId: string | null = null
  private scriptVersionId: string | null = null
  private pausedFlag: boolean | null = null
  private rate = 1
  private anchor: ClockAnchor | null = null

  apply(msg: ClockSyncPayload): void {
    const now = performance.now()
    const mediaChanged =
      msg.mediaId !== this.mediaId || msg.scriptVersionId !== this.scriptVersionId
    const nextPaused = msg.paused
    const nextRate = Number.isFinite(msg.playbackRate) && msg.playbackRate > 0 ? msg.playbackRate : 1
    const current = this.extrapolatedPosition(now)

    this.mediaId = msg.mediaId
    this.scriptVersionId = msg.scriptVersionId

    if (msg.positionMs === null || !Number.isFinite(msg.positionMs)) {
      this.anchor = null
      this.pausedFlag = nextPaused
      this.rate = nextRate
      return
    }

    const paused = nextPaused ?? true
    const stateChanged =
      mediaChanged ||
      this.anchor === null ||
      current === null ||
      paused ||
      this.pausedFlag !== nextPaused ||
      this.rate !== nextRate ||
      msg.discontinuity ||
      Math.abs(msg.positionMs - current) > DISCONTINUITY_MS

    if (stateChanged) {
      this.anchor = {
        positionMs: msg.positionMs,
        atMs: now,
        speed: nextRate,
        paused,
        correctionMs: 0,
        correctionDurationMs: 1
      }
    } else {
      const error = msg.positionMs - current
      this.anchor = {
        positionMs: current,
        atMs: now,
        speed: nextRate,
        paused: false,
        correctionMs: error,
        // Cap backward corrections to at most half the playback rate so time
        // never reverses on minor IPC jitter.
        correctionDurationMs: Math.max(CORRECTION_MS, Math.abs(error) / (nextRate * 0.5))
      }
    }

    this.pausedFlag = nextPaused
    this.rate = nextRate
  }

  private extrapolatedPosition(now: number): number | null {
    if (!this.anchor) return null
    if (this.anchor.paused) return this.anchor.positionMs
    const elapsed = Math.max(0, now - this.anchor.atMs)
    const correction =
      this.anchor.correctionMs * Math.min(1, elapsed / this.anchor.correctionDurationMs)
    return this.anchor.positionMs + elapsed * this.anchor.speed + correction
  }

  sample(): PlaybackSample {
    return {
      mediaId: this.mediaId,
      scriptVersionId: this.scriptVersionId,
      positionMs: this.extrapolatedPosition(performance.now()),
      paused: this.pausedFlag,
      playbackRate: this.rate
    }
  }
}
