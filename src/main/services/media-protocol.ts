import { randomUUID } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { stat } from 'node:fs/promises'
import { extname, join } from 'node:path'
import { Readable } from 'node:stream'
import { protocol } from 'electron'
import { findByAbsPath, getMediaLocation } from './library/library-manager'

/**
 * `fsmgr-media://` — a loopback streaming scheme so the renderer can play a
 * media file inline (hover preview on cards, auto-preview in the detail panel)
 * without exposing arbitrary file:// access. URLs carry only ids:
 *   fsmgr-media://media/?lib=<libraryId>&id=<mediaId>
 * The handler resolves them to an absolute path via the library index and
 * streams the bytes with HTTP range support (so <video> can seek/stream large
 * files instead of buffering the whole thing). The scheme is already allowed in
 * the renderer CSP (img-src/media-src). Everything degrades to a 404 so a bad
 * id just falls back to the static thumbnail.
 */

export const MEDIA_SCHEME = 'fsmgr-media'

/**
 * Types for the containers that have a registered one. Anything else goes out
 * as octet-stream and Chromium looks at the bytes, which is how MKV plays:
 * naming it `video/x-matroska` would only give Chromium a type it says it does
 * not support.
 */
const MIME: Record<string, string> = {
  '.mp4': 'video/mp4',
  '.m4v': 'video/mp4',
  '.mov': 'video/quicktime',
  '.webm': 'video/webm',
  '.ogv': 'video/ogg',
  '.ogg': 'video/ogg'
}

/**
 * A key every URL of this scheme has to carry, new each run.
 *
 * The scheme is CORS-enabled so the built-in player can draw a video's frames
 * with WebGL, which refuses frames from a cross-origin video. That also lets
 * a page `fetch` the bytes, and the default session loads outside pages too
 * (site login, hidden page readers). The key is handed only to the app's own
 * pages over IPC, so a URL without it is a 404.
 */
const ACCESS_KEY = randomUUID()

export function mediaAccessKey(): string {
  return ACCESS_KEY
}

/** Must run before app `ready` (privileged-scheme registration is one-shot). */
export function registerMediaScheme(): void {
  protocol.registerSchemesAsPrivileged([
    {
      scheme: MEDIA_SCHEME,
      privileges: {
        standard: true,
        secure: true,
        stream: true,
        supportFetchAPI: true,
        corsEnabled: true
      }
    }
  ])
}

/**
 * Two ways to name a file, both resolved through the library index.
 *
 * `media/?lib=&id=` is how the pages address a library entry they are already
 * holding. `file/?p=` is how the built-in player addresses one, because the
 * player port speaks paths — every player is told a path, and this is the only
 * place that has to know what a library is.
 *
 * Neither form opens a file the index does not know: a path outside every
 * registered library resolves to null and comes back as a 404, so this stays a
 * view of the library rather than general file access.
 */
/**
 * Short-lived URL → resolved file path cache.
 *
 * Chromium issues many Range requests against the same media URL while playing
 * or scrubbing; caching avoids hitting synchronous SQLite lookups on every
 * range chunk while staying bounded and expiring promptly on moves/deletes.
 */
const RESOLVED_CACHE_MAX = 64
const RESOLVED_CACHE_TTL_MS = 10_000
const resolvedCache = new Map<string, { abs: string; at: number }>()

function resolvePath(rawUrl: string): string | null {
  try {
    const url = new URL(rawUrl)
    if (url.searchParams.get('k') !== ACCESS_KEY) return null
    const now = Date.now()
    const cached = resolvedCache.get(rawUrl)
    if (cached && now - cached.at < RESOLVED_CACHE_TTL_MS) return cached.abs

    let resolved: string | null = null
    const path = url.searchParams.get('p')
    if (path) {
      const found = findByAbsPath(path)
      resolved = found ? join(found.libraryRoot, found.mediaRelPath) : null
    } else {
      const libraryId = url.searchParams.get('lib')
      const mediaId = url.searchParams.get('id')
      if (!libraryId || !mediaId) return null
      const loc = getMediaLocation(libraryId, mediaId)
      resolved = join(loc.libraryRoot, loc.mediaRelPath)
    }
    if (resolved) {
      if (resolvedCache.size >= RESOLVED_CACHE_MAX) {
        const oldest = resolvedCache.keys().next().value
        if (oldest !== undefined) resolvedCache.delete(oldest)
      }
      resolvedCache.set(rawUrl, { abs: resolved, at: now })
    }
    return resolved
  } catch {
    // Library not started / media not found → no preview.
    return null
  }
}

function toWebStream(abs: string, start?: number, end?: number): ReadableStream {
  const node = createReadStream(abs, start === undefined ? {} : { start, end })
  return Readable.toWeb(node) as unknown as ReadableStream
}

/** Register the handler; call once after app `ready`. */
export function registerMediaProtocol(): void {
  protocol.handle(MEDIA_SCHEME, async (request) => {
    const abs = resolvePath(request.url)
    if (!abs) return new Response(null, { status: 404 })

    let size: number
    try {
      size = (await stat(abs)).size
    } catch {
      resolvedCache.delete(request.url)
      return new Response(null, { status: 404 })
    }

    const type = MIME[extname(abs).toLowerCase()] ?? 'application/octet-stream'
    const range = request.headers.get('range')
    const match = range ? /bytes=(\d*)-(\d*)/.exec(range) : null

    if (match) {
      const start = match[1] ? parseInt(match[1], 10) : 0
      const end = match[2] ? Math.min(parseInt(match[2], 10), size - 1) : size - 1
      if (Number.isNaN(start) || start > end || start >= size) {
        return new Response(null, { status: 416, headers: { 'Content-Range': `bytes */${size}` } })
      }
      return new Response(toWebStream(abs, start, end), {
        status: 206,
        headers: {
          'Content-Type': type,
          'Content-Length': String(end - start + 1),
          'Content-Range': `bytes ${start}-${end}/${size}`,
          'Accept-Ranges': 'bytes'
        }
      })
    }

    return new Response(toWebStream(abs), {
      status: 200,
      headers: {
        'Content-Type': type,
        'Content-Length': String(size),
        'Accept-Ranges': 'bytes'
      }
    })
  })
}
