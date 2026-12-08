import type { ScriptPlayerStatus } from '../../application/services/script-player-session'
import type { ScriptPlayerAxis, ScriptPlayerSettings, TCodeOutputProfile } from '../../shared/config'

/**
 * Snapshot of the active media source's clock, pushed from the main process to
 * the script-player utility process. The utility process extrapolates locally
 * between updates so main-process stalls never interrupt device timing.
 */
export interface ClockSyncPayload {
  mediaId: string | null
  scriptVersionId: string | null
  positionMs: number | null
  paused: boolean | null
  playbackRate: number
  /** True on explicit seeks or state changes that must snap immediately. */
  discontinuity: boolean
}

export interface LoadScriptsPayload {
  mediaId: string
  scriptVersionId: string
  files: Partial<Record<ScriptPlayerAxis, string>>
  fileAxes?: Partial<Record<ScriptPlayerAxis, ScriptPlayerAxis>>
}

export type WorkerRpcMethod =
  | { method: 'connect'; id: string }
  | { method: 'disconnect'; id: string }
  | { method: 'load'; payload: LoadScriptsPayload }
  | { method: 'axis-load'; axis: ScriptPlayerAxis; path: string }
  | { method: 'axis-clear'; axis: ScriptPlayerAxis }
  | { method: 'axis-reload'; axis: ScriptPlayerAxis }
  | { method: 'axis-lock'; axis: ScriptPlayerAxis; locked: boolean }
  | { method: 'list-serial-ports' }
  | { method: 'dispose' }

export type WorkerInboundMessage =
  | { type: 'set-enabled'; enabled: boolean }
  | { type: 'configure'; settings: ScriptPlayerSettings; proxyUrl: string }
  | { type: 'set-proxy'; proxyUrl: string }
  | { type: 'clock'; clock: ClockSyncPayload }
  | { type: 'clear' }
  | { type: 'preview-ranges'; id: string; ranges: TCodeOutputProfile['ranges'] }
  | { type: 'reset-curve'; axis: ScriptPlayerAxis }
  | ({ type: 'rpc'; reqId: number } & WorkerRpcMethod)

export type WorkerOutboundMessage =
  | { type: 'status'; status: ScriptPlayerStatus }
  | { type: 'response'; reqId: number; ok: true; value: unknown }
  | { type: 'response'; reqId: number; ok: false; code?: string; message: string }
