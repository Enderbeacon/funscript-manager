import { randomUUID } from 'node:crypto'
import { existsSync, type Stats } from 'node:fs'
import { rm, stat } from 'node:fs/promises'
import { shell } from 'electron'
import { basename, dirname, join, relative, sep } from 'node:path'
import { LIBRARY_CACHE_DIR, SIDECAR_SUFFIX, type CompanionMatchLevel } from '@shared/constants'
import { AppError } from '@shared/errors'
import type { RegisteredLibrary } from '@shared/schemas/app-config'
import type { SyncPhase } from '@shared/schemas/media-index'
import { MEDIA_META_VERSION, type MediaMeta } from '@shared/schemas/media-meta'
import type { LibraryIndexDb, SidecarUpsertEntry } from '../db/index-db'
import { groupCompanions, isMediaFile } from './companion-grouping'
import { entryFileTimes } from './file-times'
import { computeFingerprint } from './fingerprint'
import { IgnoreList } from './ignore-list'
import { getSettings } from '../config/config-service'
import { awaitingPairKeys, isBusyFor } from '../downloaders/queue'
import { mergeLateCompanions, orphanScriptGroups } from './late-companions'
import { probeMedia } from './probe'
import { scriptAuthorsUpdate } from './script-authors'
import { loadOrCreateLibraryJson } from './library-json'
import { buildNewSidecar, isSidecarFile, mediaPathForSidecar, type SidecarReadResult } from './sidecar'
import { isOutsideMirror, type SidecarStore } from './sidecar-store'
import { assertLibraryAvailable, readDirectory } from './directory-reader'
import { sidecarStamp, type DirectoryEntry, type LibraryScanCache } from '../db/scan-cache'

/**
 * Startup sync:
 *   1. load/create library.json
 *   2. list the media files, and the sidecars wherever the library may keep
 *      them (beside the media, or in a mirror folder: see SidecarStore)
 *   3. changed/new sidecars → reparse → update index
 *   4. media files: no sidecar → create one; moved (fingerprint match against
 *      an orphaned sidecar) → relocate the sidecar and update the path
 *   5. index rows whose files are gone → missing (sidecar kept) or removed
 *   6–7. placeholders and scripts without a video (see there)
 *   8. sidecars not in the library's chosen location → moved there
 *
 * The same code path doubles as the full rebuild: with an empty index.db
 * every sidecar reads as "new".
 */

export interface ScanProgress {
  phase: SyncPhase
  processed: number
  total: number
}

export interface SyncSummary {
  mediaTotal: number
  added: number
  updated: number
  relocated: number
  missing: number
  removed: number
  invalidSidecars: number
  /** Sidecars written by a newer build: skipped, and never written to. */
  newerSidecars: number
  /** Media files that threw on the way in; skipped, retried next scan. */
  failedFiles: number
  /** Media whose sidecar gained a script or subtitle that arrived later. */
  companionsAttached: number
  /** Entries created for scripts whose media file is not in the library. */
  scriptOnlyEntries: number
  /** Entries that were waiting for a file and found it in place. */
  wantedFilled: number
  /** Placeholders dropped because every script they held now has a real owner. */
  placeholdersReclaimed: number
  /** Media whose script-author list was derived from their versions. */
  scriptAuthorsFilled: number
  /** Sidecars moved to the library's chosen location. */
  sidecarsMoved: number
  /** Sidecars still to move: the move was cut short, or a file could not be moved. */
  sidecarsPending: number
}

const FINGERPRINT_CONCURRENCY = 8
/** Upserts grouped per SQLite WAL transaction during a scan. */
const UPSERT_BATCH_SIZE = 25
/** Yield to the event loop after this many loop iterations to keep IPC responsive. */
const YIELD_EVERY = 50
const yieldLoop = (): Promise<void> => new Promise((resolve) => setImmediate(resolve))
/**
 * Folder reads in flight at once. A hard disk serves reads queued together in
 * fewer seeks than the same reads one after another; past four they only wait
 * in line, since Node runs at most four file operations at a time.
 */
const DIRECTORY_CONCURRENCY = 4

interface WalkResult {
  /** rel media path → absolute path */
  mediaFiles: Map<string, string>
  /** rel media path (sidecar minus suffix) → the sidecar the library reads */
  sidecars: Map<string, string>
  /**
   * rel media path → every copy of its sidecar, the one read first. More than
   * one only while the library is moving them, or when a copy was left behind.
   * Includes entries the user removed from the library: their sidecars are
   * never read, but they still move with the rest.
   */
  copies: Map<string, string[]>
  /** rel dir path → filenames in that dir (for companion grouping) */
  dirListings: Map<string, string[]>
}

function toRel(root: string, absPath: string): string {
  return relative(root, absPath).split(sep).join('/')
}

/**
 * The listing of `root` and of every folder below it that `enters` accepts,
 * read DIRECTORY_CONCURRENCY at a time. The first folder that cannot be read
 * fails the whole listing, once the reads already started have finished.
 */
async function listTree(
  root: string,
  cache: LibraryScanCache,
  enters: (dir: string, name: string) => boolean,
  optionalRoot = false
): Promise<Map<string, DirectoryEntry[]>> {
  const listings = new Map<string, DirectoryEntry[]>()
  const queue = [root]
  let active = 0
  let failed = false
  let failure: unknown
  await new Promise<void>((resolve, reject) => {
    const pump = (): void => {
      if (failed || queue.length === 0) {
        if (active > 0) return
        if (failed) reject(failure)
        else resolve()
        return
      }
      while (active < DIRECTORY_CONCURRENCY && queue.length > 0) {
        const dir = queue.pop()!
        active += 1
        readDirectory(dir, cache, optionalRoot && dir === root)
          .then((entries) => {
            listings.set(dir, entries)
            for (const entry of entries) {
              if (entry.kind === 'directory' && enters(dir, entry.name)) queue.push(join(dir, entry.name))
            }
          }, (error: unknown) => {
            if (!failed) failure = error
            failed = true
          })
          .finally(() => {
            active -= 1
            pump()
          })
      }
    }
    pump()
  })
  return listings
}

/**
 * Recursively list media files + sidecars, skipping dot-dirs (incl. the cache dir).
 *
 * Files the user removed from the library are dropped here rather than skipped
 * later, so that nothing downstream can see them: an ignored video left in the
 * directory listing would still count as the owner of its scripts, and the
 * scripts would then never become a placeholder entry even when the user asked
 * to keep them. Ignored by path only — a fingerprint needs the file read, which
 * is what step 4 is for.
 */
async function walk(root: string, ignored: IgnoreList, store: SidecarStore, cache: LibraryScanCache): Promise<WalkResult> {
  const result: WalkResult = {
    mediaFiles: new Map(),
    sidecars: new Map(),
    copies: new Map(),
    dirListings: new Map()
  }
  /** rel media path → sidecar copies found, in no particular order yet. */
  const found = new Map<string, string[]>()
  const note = (mediaRel: string, sidecarAbs: string): void => {
    found.set(mediaRel, [...(found.get(mediaRel) ?? []), sidecarAbs])
  }
  /** Removed entries' sidecars: moved with the rest, never read. */
  const ignoredRels = new Set<string>()
  // Hidden entries and the cache dir are invisible to the scanner.
  const visible = (name: string): boolean => !name.startsWith('.') && name !== LIBRARY_CACHE_DIR
  // Another library's sidecar folder is its business, not media of ours.
  const enters = (dir: string, name: string): boolean => visible(name) && !isOutsideMirror(join(dir, name))
  const listings = await listTree(root, cache, enters)
  // Folders are read in whatever order the disk answers, and filed in the
  // order of a plain depth-first walk: two copies of a moved file always meet
  // its sidecar in the same order.
  const stack = [root]
  while (stack.length > 0) {
    const dir = stack.pop()!
    const entries = listings.get(dir)!
    const names: string[] = []
    for (const entry of entries) {
      if (!visible(entry.name)) continue
      if (entry.kind === 'directory') {
        if (enters(dir, entry.name)) stack.push(join(dir, entry.name))
        continue
      }
      if (entry.kind !== 'file') continue
      const abs = join(dir, entry.name)
      const rel = toRel(root, abs)
      if (isSidecarFile(entry.name)) {
        // A removed entry keeps its sidecar — that is where the title, tags and
        // rating live, and putting the entry back should bring them with it.
        // Which means the sidecar has to be stepped over here too, or the very
        // next scan would read it and index the entry straight back in.
        const mediaRel = toRel(root, mediaPathForSidecar(abs))
        note(mediaRel, abs)
        if (ignored.hasPath(mediaRel)) ignoredRels.add(mediaRel)
        else names.push(entry.name)
        continue
      }
      if (ignored.hasPath(rel) || ignored.hasCompanion(rel)) continue
      names.push(entry.name)
      if (isMediaFile(entry.name)) result.mediaFiles.set(rel, abs)
    }
    result.dirListings.set(toRel(root, dir), names)
  }

  // Sidecars kept in mirror folders. Their names go into the listing of the
  // folder their media is in, as if they sat beside it: a placeholder claims
  // the scripts next to it by its sidecar's name, wherever the file itself is.
  for (const mirror of store.mirrors()) {
    for (const [mediaRel, abs] of await walkMirror(mirror, cache)) {
      note(mediaRel, abs)
      if (ignored.hasPath(mediaRel)) {
        ignoredRels.add(mediaRel)
        continue
      }
      const cut = mediaRel.lastIndexOf('/')
      const listing = result.dirListings.get(cut === -1 ? '' : mediaRel.slice(0, cut))
      const name = basename(abs)
      if (listing && !listing.includes(name)) listing.push(name)
    }
  }

  for (const [mediaRel, paths] of found) {
    const mediaAbs = join(root, ...mediaRel.split('/'))
    const order = store.candidates(mediaAbs).map((p) => p.toLowerCase())
    const rank = (p: string): number => {
      const at = order.indexOf(p.toLowerCase())
      return at === -1 ? order.length : at
    }
    const sorted = [...paths].sort((a, b) => rank(a) - rank(b))
    result.copies.set(mediaRel, sorted)
    if (!ignoredRels.has(mediaRel)) result.sidecars.set(mediaRel, sorted[0]!)
  }
  return result
}

/**
 * Sidecars under a mirror folder, by the library-relative path of their media.
 * Unlike the library walk, dot-folders are entered: the mirror has one wherever
 * the library does.
 */
async function walkMirror(mirror: string, cache: LibraryScanCache): Promise<Map<string, string>> {
  const out = new Map<string, string>()
  const listings = await listTree(mirror, cache, () => true, true)
  const stack = [mirror]
  while (stack.length > 0) {
    const dir = stack.pop()!
    const entries = listings.get(dir)!
    for (const entry of entries) {
      const abs = join(dir, entry.name)
      if (entry.kind === 'directory') stack.push(abs)
      else if (entry.kind === 'file' && isSidecarFile(entry.name)) {
        out.set(toRel(mirror, abs.slice(0, abs.length - SIDECAR_SUFFIX.length)), abs)
      }
    }
  }
  return out
}

/** Map with bounded concurrency (fingerprint batches). */
async function mapLimit<T>(items: T[], limit: number, fn: (item: T) => Promise<void>): Promise<void> {
  let next = 0
  const lanes = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const item = items[next++]!
      await fn(item)
    }
  })
  await Promise.all(lanes)
}

export async function syncLibrary(
  library: RegisteredLibrary,
  db: LibraryIndexDb,
  ignored: IgnoreList,
  store: SidecarStore,
  onProgress?: (p: ScanProgress) => void,
  /** Checked between sidecar moves, the one step long enough to need it. */
  shouldStop: () => boolean = () => false,
  onInventory?: (directories: Map<string, string[]>) => void
): Promise<SyncSummary> {
  const root = library.rootPath
  await assertLibraryAvailable(root)

  // Without every sidecar in view, the entries whose sidecars are missing from
  // it would be taken for new files and given blank ones.
  await store.dropVanishedLeftovers()
  const unreachable = store.unreachable()
  if (unreachable.length > 0) {
    throw new AppError('meta_folder_unavailable', { folder: unreachable[0]! })
  }

  // Read once: a setting that changed mid-scan would file half the library by
  // one rule and half by another.
  const matchLevel = (await getSettings()).library.companionMatch
  const summary: SyncSummary = {
    mediaTotal: 0,
    added: 0,
    updated: 0,
    relocated: 0,
    missing: 0,
    removed: 0,
    invalidSidecars: 0,
    newerSidecars: 0,
    failedFiles: 0,
    companionsAttached: 0,
    scriptOnlyEntries: 0,
    wantedFilled: 0,
    placeholdersReclaimed: 0,
    scriptAuthorsFilled: 0,
    sidecarsMoved: 0,
    sidecarsPending: 0
  }

  // Step 1: library.json, plus the list of things the user removed from the
  // library but kept on disk — every later step has to know not to re-add them.
  await loadOrCreateLibraryJson(root)

  // Step 2: enumerate the tree
  onProgress?.({ phase: 'listing', processed: 0, total: 0 })
  const tree = await walk(root, ignored, store, db.scanCache)
  summary.mediaTotal = tree.mediaFiles.size

  const indexed = db.listIndexed()
  const indexedByPath = new Map(indexed.map((r) => [r.filePath, r]))

  // Orphaned sidecars (media file gone), keyed by fingerprint for move detection.
  const orphansByFingerprint = new Map<string, { meta: MediaMeta; sidecarAbs: string; relPath: string }>()

  // Step 3: reparse changed/new sidecars
  const sidecarEntries = [...tree.sidecars.entries()]
  const sidecarReads = new Map<string, SidecarReadResult>()
  const sidecarStats = new Map<string, Stats>()
  const pendingSidecarUpserts: SidecarUpsertEntry[] = []
  const flushSidecarUpserts = (): void => {
    if (pendingSidecarUpserts.length === 0) return
    db.upsertManyFromSidecars(pendingSidecarUpserts)
    pendingSidecarUpserts.length = 0
  }
  let processed = 0
  for (const [relPath, sidecarAbs] of sidecarEntries) {
    onProgress?.({ phase: 'sidecars', processed: ++processed, total: sidecarEntries.length })
    if (processed % YIELD_EVERY === 0) await yieldLoop()
    let mtime: number
    try {
      const info = await stat(sidecarAbs)
      sidecarStats.set(sidecarAbs, info)
      mtime = Math.floor(info.mtimeMs)
    } catch {
      continue
    }
    const row = indexedByPath.get(relPath)
    const mediaExists = tree.mediaFiles.has(relPath)
    const info = sidecarStats.get(sidecarAbs)!
    const cached = db.scanCache.sidecar(sidecarAbs, sidecarStamp(info))
    const unchanged = row?.sidecarMtime === mtime && cached !== null

    if (cached) {
      sidecarReads.set(sidecarAbs, { ok: true, meta: cached })
      db.scanCache.counters.sidecarsReused++
    }
    if (unchanged && !row!.missing && mediaExists) continue

    const read = sidecarReads.get(sidecarAbs) ?? await store.readAt(sidecarAbs, info)
    sidecarReads.set(sidecarAbs, read)
    if (!read.ok) {
      if (read.error === 'newer') summary.newerSidecars += 1
      else summary.invalidSidecars += 1
      continue
    }

    const axesChanged = !mediaExists && await store.discoverScriptAxes(join(root, relPath), read.meta)
    if (axesChanged) {
      try {
        const written = await store.write(join(root, relPath), read.meta)
        tree.sidecars.set(relPath, written)
        mtime = Math.floor((await stat(written)).mtimeMs)
      } catch (e) {
        summary.failedFiles += 1
        console.error(`[library] could not update script axes for ${relPath}:`, e)
        continue
      }
    }
    if (!unchanged || axesChanged || (row!.missing && mediaExists)) {
      pendingSidecarUpserts.push({
        meta: read.meta,
        relPath,
        sidecarMtime: mtime,
        times: await entryFileTimes(root, relPath, read.meta)
      })
      if (pendingSidecarUpserts.length >= UPSERT_BATCH_SIZE) flushSidecarUpserts()
      if (row) summary.updated += 1
      else summary.added += 1
    }

    if (!mediaExists) {
      // Orphan: candidate for move re-association in step 4, else missing.
      const key = `${read.meta.fileFingerprint.size}:${read.meta.fileFingerprint.blake3Head}`
      orphansByFingerprint.set(key, { meta: read.meta, sidecarAbs: tree.sidecars.get(relPath) ?? sidecarAbs, relPath })
      if (!row?.missing) {
        flushSidecarUpserts()
        db.setMissing(read.meta.id, true)
      }
    }
  }
  flushSidecarUpserts()

  // Step 4: media files — new sidecars, fingerprint refresh, move detection
  const scriptOwners = db.scriptOwners()
  const mediaEntries = [...tree.mediaFiles.entries()]
  const pendingMediaUpserts: SidecarUpsertEntry[] = []
  const queueMediaUpsert = (entry: SidecarUpsertEntry): void => {
    pendingMediaUpserts.push(entry)
    if (pendingMediaUpserts.length >= UPSERT_BATCH_SIZE) {
      db.upsertManyFromSidecars(pendingMediaUpserts)
      pendingMediaUpserts.length = 0
    }
  }
  let mediaProcessed = 0
  const ingestMediaFile = async ([relPath, abs]: [string, string]): Promise<void> => {
    onProgress?.({ phase: 'media', processed: ++mediaProcessed, total: mediaEntries.length })
    if (mediaProcessed % YIELD_EVERY === 0) await yieldLoop()
    const sidecarAbs = tree.sidecars.get(relPath)

    const dirRel = relPath.includes('/') ? relPath.slice(0, relPath.lastIndexOf('/')) : ''
    const mediaName = relPath.split('/').pop()!
    const existingId = db.findIdByRelPath(relPath)
    const siblings = (tree.dirListings.get(dirRel) ?? []).filter((name) => {
      const path = (dirRel ? `${dirRel}/${name}` : name).toLowerCase()
      const owners = scriptOwners.get(path)
      return !owners || (owners.size === 1 && existingId !== null && owners.has(existingId))
    })

    if (sidecarAbs) {
      // Sidecar present: recompute the fingerprint only when the size changed
      // — rehashing every file on every start would read the whole library. A changed fingerprint means the file was
      // replaced; the sidecar records the new one.
      const read = sidecarReads.get(sidecarAbs) ?? await store.readAt(sidecarAbs, sidecarStats.get(sidecarAbs))
      if (!read.ok) return
      const axesChanged = await store.discoverScriptAxes(abs, read.meta)
      let size: number
      try {
        size = (await stat(abs)).size
      } catch {
        return
      }
      // Companions dropped in after the first ingest are picked up here — the
      // directory listing is already in hand and the sidecar is already read.
      const withCompanions = mergeLateCompanions(
        read.meta,
        mediaName,
        dirname(abs),
        siblings,
        matchLevel
      )
      const replaced = size !== read.meta.fileFingerprint.size
      // An entry that was waiting for its file has it now: this loop only ever
      // sees media files that exist. Dropping the block is what tells the
      // detail page to stop offering ways to supply one.
      const arrived = read.meta.wanted !== undefined
      // Who wrote each script version is recorded on the version; the media's
      // own author list is a summary of that, and nothing used to compute it.
      // Doing it here catches the whole existing library on the next scan, and
      // keeps working for versions edited by hand in the sidecar.
      const authors = scriptAuthorsUpdate(withCompanions ?? read.meta)
      if (
        !replaced &&
        !withCompanions &&
        !axesChanged &&
        !arrived &&
        authors === null &&
        read.meta.mediaInfo !== undefined
      ) {
        return
      }
      if (withCompanions) summary.companionsAttached += 1
      if (arrived) summary.wantedFilled += 1
      if (authors !== null) summary.scriptAuthorsFilled += 1

      const { wanted: _wanted, ...withoutWanted } = withCompanions ?? read.meta
      const base = arrived ? (withoutWanted as MediaMeta) : (withCompanions ?? read.meta)
      // Probe when the file changed, and once for anything indexed before
      // probing existed — the sidecar keeps it, so this is paid only once.
      const needsProbe = replaced || read.meta.mediaInfo === undefined
      const probed = needsProbe ? await probeMedia(abs) : null
      const meta: MediaMeta = {
        ...base,
        ...(authors !== null ? { scriptAuthors: authors } : {}),
        ...(needsProbe ? { mediaInfo: probed ?? {} } : {}),
        ...(replaced
          ? { fileFingerprint: await computeFingerprint(abs), updatedAt: new Date().toISOString() }
          : {})
      }
      const written = await store.write(abs, meta)
      tree.sidecars.set(relPath, written)
      queueMediaUpsert({
        meta,
        relPath,
        sidecarMtime: Math.floor((await stat(written)).mtimeMs),
        times: await entryFileTimes(root, relPath, meta)
      })
      summary.updated += 1
      return
    }

    // No sidecar: fingerprint, then either re-associate an orphan (move) or ingest as new.
    let fp
    try {
      fp = await computeFingerprint(abs)
    } catch {
      return // unreadable file (locked/permission): retried on next sync
    }
    const key = `${fp.size}:${fp.blake3Head}`
    // A removed file that turned up under a new name. The walk could not know —
    // it only had the path — so the check lands here, where the hash already
    // exists. Matching also records the new path, so the next walk sees it.
    if (await ignored.matchFingerprint(key, relPath)) return

    const orphan = orphansByFingerprint.get(key)
    if (orphan) {
      // The media file moved without its sidecar: move the sidecar to the
      // media's new path, and drop any other copy at the old one.
      orphansByFingerprint.delete(key)
      const newSidecarAbs = store.target(abs)
      const moved = await store.move(orphan.sidecarAbs, newSidecarAbs).catch(() => 'failed' as const)
      if (moved !== 'moved') await store.write(abs, orphan.meta)
      for (const copy of tree.copies.get(orphan.relPath) ?? []) {
        if (copy !== orphan.sidecarAbs) await store.dropCopy(copy, orphan.meta.id)
      }
      tree.copies.delete(orphan.relPath)
      tree.sidecars.delete(orphan.relPath)
      tree.sidecars.set(relPath, newSidecarAbs)
      queueMediaUpsert({
        meta: orphan.meta,
        relPath,
        sidecarMtime: Math.floor((await stat(newSidecarAbs)).mtimeMs),
        times: await entryFileTimes(root, relPath, orphan.meta)
      })
      summary.relocated += 1
      return
    }

    // Fresh ingest: group companions in the same directory, write the sidecar.
    const probed = await probeMedia(abs)
    const meta = buildNewSidecar(fp, groupCompanions(mediaName, siblings, matchLevel), probed ?? {})
    const newSidecarAbs = await store.write(abs, meta)
    tree.sidecars.set(relPath, newSidecarAbs)
    queueMediaUpsert({
      meta,
      relPath,
      sidecarMtime: Math.floor((await stat(newSidecarAbs)).mtimeMs),
      times: await entryFileTimes(root, relPath, meta)
    })
    summary.added += 1
  }

  // One file must not take the scan down with it: the lanes run under
  // Promise.all, so an unhandled throw here abandoned every remaining file in
  // the library — a single unwritable sidecar left a whole library unscanned.
  await mapLimit(mediaEntries, FINGERPRINT_CONCURRENCY, async (entry) => {
    try {
      await ingestMediaFile(entry)
    } catch (e) {
      summary.failedFiles += 1
      console.error(`[library] skipped ${entry[0]}:`, e)
    }
  })
  if (pendingMediaUpserts.length > 0) {
    db.upsertManyFromSidecars(pendingMediaUpserts)
    pendingMediaUpserts.length = 0
  }

  // Step 5: cleanup — rows whose media file is gone
  await assertLibraryAvailable(root)
  onProgress?.({ phase: 'cleanup', processed: 0, total: 0 })
  let cleanupCount = 0
  for (const row of db.listIndexed()) {
    if (++cleanupCount % YIELD_EVERY === 0) await yieldLoop()
    if (tree.mediaFiles.has(row.filePath)) continue
    if (tree.sidecars.has(row.filePath)) {
      // Sidecar kept, media gone (and not re-associated) → missing.
      if (!row.missing) {
        db.setMissing(row.id, true)
        summary.missing += 1
      }
    } else {
      db.remove(row.id)
      summary.removed += 1
    }
  }

  // Step 6: placeholders with nothing left to hold. A "wanted" entry exists to
  // give a set of scripts somewhere to live until their video turns up; once
  // every one of those scripts is named by a sidecar that does have a file, the
  // placeholder is a duplicate of that entry with none of its content. Only the
  // sidecar goes — the scripts belong to the real media now.
  //
  // Runs before the orphan pass so the reclaimed sidecars are gone before
  // anything asks who owns their scripts, and the answer is the real media.
  for (const placeholderId of db.reclaimablePlaceholderIds()) {
    const relPath = db.getMediaRelPath(placeholderId)
    if (!relPath) continue
    const sidecarAbs = tree.sidecars.get(relPath)
    if (!sidecarAbs) continue
    try {
      // Recycle bin rather than unlink: a placeholder the user had got as far
      // as titling or rating is still a duplicate, but it is not the app's to
      // destroy on a judgement call made during a background scan.
      await shell.trashItem(sidecarAbs)
    } catch {
      // The Recycle Bin goes through the Windows shell, which normalises the
      // path and so cannot reach a file whose folder name ends with a space or
      // a dot — `\\?\` does not help, the shell rejects it outright. Node's own
      // fs has no such trouble, so the choice is between deleting this one
      // outright and leaving an entry that can never be cleared and re-reports
      // itself on every scan. The file is a placeholder holding scripts that
      // now belong to a real entry: a duplicate with nothing of its own.
      try {
        await rm(sidecarAbs)
        console.warn(`[library] reclaimed placeholder ${relPath} without the recycle bin`)
      } catch (e) {
        console.error(`[library] could not reclaim placeholder ${relPath}:`, e)
        continue
      }
    }
    for (const copy of tree.copies.get(relPath) ?? []) {
      if (copy !== sidecarAbs) await store.discard(copy)
    }
    tree.sidecars.delete(relPath)
    tree.copies.delete(relPath)
    db.remove(placeholderId)
    summary.placeholdersReclaimed += 1
  }

  // Step 7: scripts nobody owns. Runs after cleanup so the entries created here
  // are not immediately taken for rows whose file went away — and not at all
  // while a download is in flight, because a script whose video is still
  // downloading has an owner, it just has not arrived yet (see queue.isBusyFor).
  //
  // "Owns" now means "some sidecar names this file", read off the index, rather
  // than "some file next door has a matching name". The name test still decides
  // for scripts nothing has filed yet, which is the only case where the name is
  // all there is to go on.
  const claimed = db.referencedPathKeys()
  // A downloaded script still waiting for the user to pick its video is owned
  // too, by an answer that has not been given yet.
  for (const key of awaitingPairKeys(library.id, root)) claimed.add(key)
  for (const [dirRel, names] of tree.dirListings) {
    if (isBusyFor(library.id)) break
    const dirAbs = dirRel ? join(root, ...dirRel.split('/')) : root
    const isClaimed = (name: string): boolean =>
      claimed.has((dirRel ? `${dirRel}/${name}` : name).toLowerCase())
    for (const [base, scripts] of orphanScriptGroups(names, isClaimed, matchLevel)) {
      if (scripts.every(isClaimed)) continue
      const available = names.filter((name) => !isClaimed(name))
      const created = await createScriptOnlyEntry(store, dirAbs, base, available, matchLevel).catch((e) => {
        console.error(`[library] could not file ${scripts[0]}:`, e)
        return null
      })
      if (!created) continue
      for (const version of created.meta.scriptVersions) {
        for (const file of Object.values(version.files)) {
          if (file) claimed.add((dirRel ? `${dirRel}/${file}` : file).toLowerCase())
        }
      }
      const relPath = dirRel ? `${dirRel}/${created.mediaName}` : created.mediaName
      db.upsertFromSidecar(
        created.meta,
        relPath,
        created.sidecarMtime,
        await entryFileTimes(root, relPath, created.meta)
      )
      summary.scriptOnlyEntries += 1
    }
  }

  // Step 8: sidecars not where the library keeps them now. Last, so that the
  // library is complete on screen before any of this starts: nothing needs a
  // sidecar to be in its new place to be read, only to be written.
  await moveMisplacedSidecars(root, tree, store, summary, onProgress, shouldStop)

  if (summary.newerSidecars > 0) {
    // Their media is missing from the library until a build that understands
    // them runs again — which is better than reading half of one and writing
    // that half back.
    console.warn(
      `[scan] ${summary.newerSidecars} file(s) were written by a newer version of the app and were skipped`
    )
  }
  onProgress?.({ phase: 'done', processed: summary.mediaTotal, total: summary.mediaTotal })
  onInventory?.(new Map([...tree.dirListings].map(([dir, names]) => [dir ? join(root, ...dir.split('/')) : root, names])))
  return summary
}

/**
 * An entry for scripts whose video is not here: on EroScripts the script is
 * often the free half and the video is bought elsewhere, so the scripts arrive
 * alone and would otherwise sit in the library as files nothing can reach.
 *
 * This is the same shape the download flow already creates for a paid post — a
 * sidecar with no media file and a `wanted` block saying the file never
 * arrived — so the library page, the detail panel and the "is this it?" prompt
 * all handle it without knowing where it came from.
 */
async function createScriptOnlyEntry(
  store: SidecarStore,
  dirAbs: string,
  base: string,
  siblingNames: string[],
  level: CompanionMatchLevel
): Promise<{ mediaName: string; meta: MediaMeta; sidecarMtime: number } | null> {
  // `.mp4` is a placeholder extension: it is replaced by whatever the user
  // supplies later, and the sidecar is renamed to match.
  const mediaName = `${base}.mp4`
  const mediaAbs = join(dirAbs, mediaName)
  // Nothing here should exist — an owner would have claimed the scripts — but
  // never write over a file on the strength of that.
  if (existsSync(mediaAbs) || store.exists(mediaAbs)) return null

  const companions = groupCompanions(mediaName, siblingNames, level)
  if (companions.scriptVersions.length === 0) return null

  const now = new Date().toISOString()
  const meta: MediaMeta = {
    schemaVersion: MEDIA_META_VERSION,
    id: randomUUID(),
    // No file, so no fingerprint; it is written the moment one is attached.
    fileFingerprint: { size: 0, blake3Head: '' },
    wanted: { sources: [], dismissed: [], addedAt: now },
    // No title: the entry is named after the scripts that made it, which is
    // what the file name already says. Claiming it as a title would put a
    // script's name on the scene the day this placeholder is merged into one.
    tags: [],
    videoAuthors: [],
    scriptAuthors: [],
    studios: [],
    playlists: [],
    playlistRanks: {},
    sources: [],
    postLinks: [],
    scriptVersions: companions.scriptVersions,
    subtitles: companions.subtitles,
    userMeta: {},
    createdAt: now,
    updatedAt: now
  }
  const sidecarAbs = await store.write(mediaAbs, meta)
  return { mediaName, meta, sidecarMtime: Math.floor((await stat(sidecarAbs)).mtimeMs) }
}

/**
 * Move every sidecar copy that is not in the library's chosen location there.
 *
 * A copy whose place is already taken is dropped instead (see
 * SidecarStore.move). The move stops as soon as the location changes again or
 * the library is closed; what is left is found by the next scan, which carries
 * on from there — the files are their own record of what remains.
 */
async function moveMisplacedSidecars(
  root: string,
  tree: WalkResult,
  store: SidecarStore,
  summary: SyncSummary,
  onProgress: ((p: ScanProgress) => void) | undefined,
  shouldStop: () => boolean
): Promise<void> {
  const generation = store.generation
  const moves: { from: string; to: string }[] = []
  for (const [mediaRel, copies] of tree.copies) {
    const target = store.target(join(root, ...mediaRel.split('/')))
    for (const copy of copies) {
      if (copy.toLowerCase() !== target.toLowerCase()) moves.push({ from: copy, to: target })
    }
  }

  let done = 0
  for (const { from, to } of moves) {
    if (shouldStop() || store.generation !== generation) break
    if (done % 50 === 0) onProgress?.({ phase: 'moving', processed: done, total: moves.length })
    try {
      if ((await store.move(from, to)) === 'moved') summary.sidecarsMoved += 1
    } catch (e) {
      console.error(`[library] could not move ${from} to ${to}:`, e)
    }
    done += 1
  }
  // Recounted rather than subtracted: a failed move leaves its file in place.
  summary.sidecarsPending = moves.filter(({ from }) => existsSync(from)).length
  store.pending = summary.sidecarsPending
  if (summary.sidecarsPending === 0 && store.generation === generation) {
    await store.retireEmptyMirrors()
  }
}
