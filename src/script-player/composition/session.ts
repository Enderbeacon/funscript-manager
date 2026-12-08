import type { ScriptPlayerAxis, ScriptPlayerSettings } from '../shared/config'
import { ScriptPlayerClient } from '../infrastructure/process/script-player-client'

export const scriptPlayerSession = new ScriptPlayerClient()

/**
 * `enabled` is false when the app's script route points at MultiFunPlayer
 * instead; this player then lets go of every device rather than competing for
 * ports MFP is about to open. Deliberately a plain flag: which other program
 * is in charge is the caller's business, not this module's.
 */
export function configureScriptPlayer(
  settings: ScriptPlayerSettings,
  enabled: boolean
): void {
  scriptPlayerSession.setEnabled(enabled)
  scriptPlayerSession.configure(settings)
}

export async function loadScriptPlayer(
  mediaId: string,
  scriptVersionId: string,
  files: Partial<Record<ScriptPlayerAxis, string>>,
  fileAxes?: Partial<Record<ScriptPlayerAxis, ScriptPlayerAxis>>
): Promise<void> {
  await scriptPlayerSession.load(mediaId, scriptVersionId, files, fileAxes)
}

export function clearScriptPlayer(): void {
  scriptPlayerSession.clear()
}

export function syncScriptPlayerClock(discontinuity = false): void {
  scriptPlayerSession.syncClock(discontinuity)
}

export function setScriptPlayerProxy(proxyUrl: string): void {
  scriptPlayerSession.setProxy(proxyUrl)
}

export async function disposeScriptPlayer(): Promise<void> {
  await scriptPlayerSession.dispose()
}
