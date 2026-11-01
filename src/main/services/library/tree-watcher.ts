import { watch, type FSWatcher } from 'node:fs'
import { stat } from 'node:fs/promises'
import { join, sep } from 'node:path'
import chokidar from 'chokidar'

/**
 * Change notification for whole folder trees.
 *
 * Windows and macOS watch a tree natively: one watch covers every folder in
 * it and starts at once, however large the tree. Elsewhere a tree can only be
 * watched folder by folder, which means visiting every file in it before the
 * first change can be reported; chokidar does that there.
 *
 * `onChange` gets the path that changed: a file once it has stopped changing,
 * a folder that appeared, or anything that went away. When the system drops
 * changes it could not keep up with, it gets the root.
 */

export interface WatchRoot {
  path: string
  /** Paths under `path` that are not reported. An ignored folder hides everything in it. */
  ignored: (path: string) => boolean
}

export interface TreeWatcher {
  close(): Promise<void>
}

/** A file is reported once its size and modified time have held this long. */
const SETTLE_MS = 2000
const SETTLE_POLL_MS = 500

export function watchTrees(
  roots: WatchRoot[],
  onChange: (path: string) => void,
  onError: (error: unknown) => void
): TreeWatcher {
  return process.platform === 'win32' || process.platform === 'darwin'
    ? watchNatively(roots, onChange, onError)
    : watchWithChokidar(roots, onChange, onError)
}

/** Whether `rel`, or a folder it is in, is ignored under `root`. */
function isIgnored(root: WatchRoot, rel: string): boolean {
  let path = root.path
  for (const part of rel.split(sep)) {
    if (!part) continue
    path = join(path, part)
    if (root.ignored(path)) return true
  }
  return false
}

function watchNatively(
  roots: WatchRoot[],
  onChange: (path: string) => void,
  onError: (error: unknown) => void
): TreeWatcher {
  const startedAt = Date.now()
  /** Files still being written: the size and time last seen, and since when. */
  const settling = new Map<string, { size: number; mtimeMs: number; since: number }>()
  /** Files reported, with the size and time they were reported at. */
  const reported = new Map<string, { size: number; mtimeMs: number }>()
  /** Paths being looked at; the value says whether another event came in meanwhile. */
  const examining = new Map<string, { again: boolean; renamed: boolean }>()
  const watchers: FSWatcher[] = []
  let timer: NodeJS.Timeout | null = null
  let closed = false

  const report = (path: string): void => {
    if (!closed) onChange(path)
  }

  const poll = async (): Promise<void> => {
    for (const [path, seen] of settling) {
      if (closed) return
      const info = await stat(path).catch(() => null)
      if (!info?.isFile()) {
        settling.delete(path)
        reported.delete(path)
        report(path)
      } else if (info.size !== seen.size || info.mtimeMs !== seen.mtimeMs) {
        settling.set(path, { size: info.size, mtimeMs: info.mtimeMs, since: Date.now() })
      } else if (Date.now() - seen.since >= SETTLE_MS) {
        settling.delete(path)
        reported.set(path, { size: info.size, mtimeMs: info.mtimeMs })
        report(path)
      }
    }
  }

  const schedule = (): void => {
    if (timer || closed || settling.size === 0) return
    timer = setTimeout(() => {
      void poll().catch(onError).finally(() => {
        timer = null
        schedule()
      })
    }, SETTLE_POLL_MS)
  }

  /** `renamed`: the path appeared, went away or was renamed, rather than changed in place. */
  const examine = async (path: string, renamed: boolean): Promise<void> => {
    const info = await stat(path).catch(() => null)
    if (!info) {
      reported.delete(path)
      report(path)
      return
    }
    // A folder's own changes are those of the entries in it, reported for each entry.
    if (info.isDirectory()) {
      if (renamed) report(path)
      return
    }
    if (!info.isFile()) return
    if (!renamed) {
      // Reading a file or changing its attributes is reported as a change
      // too. Only a write moves the modified time.
      if (info.mtimeMs < startedAt) return
      const last = reported.get(path)
      if (last && last.size === info.size && last.mtimeMs === info.mtimeMs) return
    }
    if (!settling.has(path)) settling.set(path, { size: info.size, mtimeMs: info.mtimeMs, since: Date.now() })
    schedule()
  }

  const run = (path: string, renamed: boolean): void => {
    examining.set(path, { again: false, renamed: false })
    void examine(path, renamed).catch(onError).finally(() => {
      const next = examining.get(path)
      examining.delete(path)
      if (next?.again && !closed) run(path, next.renamed)
    })
  }

  const onEvent = (root: WatchRoot, event: string, filename: string | null): void => {
    if (closed) return
    if (filename === null) {
      report(root.path)
      return
    }
    if (isIgnored(root, filename)) return
    const path = join(root.path, filename)
    if (settling.has(path)) return
    const renamed = event === 'rename'
    const busy = examining.get(path)
    if (busy) {
      busy.again = true
      busy.renamed ||= renamed
      return
    }
    run(path, renamed)
  }

  for (const root of roots) {
    try {
      const watcher = watch(root.path, { recursive: true, persistent: true }, (event, filename) => {
        onEvent(root, event, filename)
      })
      watcher.on('error', onError)
      watchers.push(watcher)
    } catch (error) {
      // A folder that is not there has nothing to report; the scan says so.
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') onError(error)
    }
  }

  return {
    async close() {
      closed = true
      if (timer) clearTimeout(timer)
      for (const watcher of watchers) watcher.close()
      settling.clear()
      reported.clear()
    }
  }
}

function watchWithChokidar(
  roots: WatchRoot[],
  onChange: (path: string) => void,
  onError: (error: unknown) => void
): TreeWatcher {
  const watchers = roots.map((root) => {
    const watcher = chokidar.watch(root.path, {
      ignored: root.ignored,
      followSymlinks: false,
      persistent: true,
      // The scan that follows a start already covers what is there.
      ignoreInitial: true,
      awaitWriteFinish: { stabilityThreshold: SETTLE_MS, pollInterval: 100 }
    })
    watcher.on('all', (_event, path) => onChange(path))
    watcher.on('error', onError)
    return watcher
  })
  return {
    async close() {
      await Promise.all(watchers.map((watcher) => watcher.close()))
    }
  }
}
