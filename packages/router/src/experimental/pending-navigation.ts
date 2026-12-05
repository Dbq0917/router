import { START_LOCATION_NORMALIZED } from '../location'
import type { Router } from '../router'

/**
 * A navigation target persisted while its guards are still pending. It allows
 * resuming the navigation if the page is reloaded before the navigation
 * completes.
 */
export interface PendingNavigationEntry {
  /**
   * `fullPath` of the location that was being navigated to.
   */
  to: string

  /**
   * Timestamp in milliseconds when the navigation started.
   */
  at: number

  /**
   * Integrity checksum of {@link to} and {@link at}. Entries whose checksum
   * does not match are considered tampered with and are never resumed.
   */
  sum: string
}

/**
 * Options of {@link createPendingNavigationStorage}.
 */
export interface PendingNavigationStorageOptions {
  /**
   * Storage used to persist pending navigations. Defaults to
   * `sessionStorage` when available. Pass `null` to explicitly disable
   * persistence (e.g. during SSR): every method becomes a no-op.
   *
   * @defaultValue `sessionStorage`
   */
  storage?: Storage | null

  /**
   * Prefix of the storage keys. Pending entries are stored per path prefix
   * (the first segment of the path), so navigations under the same section
   * share a single slot and a newer one overwrites the previous one.
   *
   * @defaultValue `'vue-router:pending:'`
   */
  keyPrefix?: string

  /**
   * Maximum age in milliseconds of a pending entry to be resumed. Older
   * entries are discarded instead of being resumed.
   *
   * @defaultValue `30_000`
   */
  maxAge?: number

  /**
   * Current time in milliseconds. Mostly useful for testing.
   *
   * @defaultValue `Date.now`
   */
  now?: () => number
}

/**
 * Storage of pending navigation entries created by
 * {@link createPendingNavigationStorage}.
 */
export interface PendingNavigationStorage {
  /**
   * Persists the target of a navigation that just started. Overwrites any
   * previous entry stored under the same path prefix.
   *
   * @param to - `fullPath` of the location being navigated to
   */
  save(to: string): void

  /**
   * Removes the entry of the given target, but only if it is still the
   * stored one: a newer navigation may have already overwritten it.
   *
   * @param to - `fullPath` of the settled location
   */
  remove(to: string): void

  /**
   * Removes all pending entries.
   */
  clear(): void

  /**
   * Consumes all pending entries and returns the newest valid one, if any.
   * Entries that are corrupted, tampered with, or older than `maxAge` are
   * discarded. Since only one navigation can be pending at a time, every
   * other entry is a leftover and is removed as well, so an entry can never
   * be resumed twice.
   */
  take(): PendingNavigationEntry | null
}

const KEY_PREFIX_DEFAULT = 'vue-router:pending:'
const MAX_AGE_DEFAULT = 30_000

/**
 * Integrity checksum of a pending entry. Not meant to be cryptographic, only
 * to detect corrupted or manually edited entries.
 */
function checksumOf(to: string, at: number): string {
  const payload = to + '\n' + at
  // FNV-1a 32 bits
  let hash = 0x811c9dc5
  for (let i = 0; i < payload.length; i++) {
    hash ^= payload.charCodeAt(i)
    hash = Math.imul(hash, 0x01000193)
  }
  return (hash >>> 0).toString(36)
}

/**
 * Storage key of the pending entry for a given `fullPath`. Entries are
 * normalized by path prefix: all locations under the same first path segment
 * share one slot.
 */
function keyOf(fullPath: string, keyPrefix: string): string {
  let end = fullPath.length
  const queryIndex = fullPath.indexOf('?')
  const hashIndex = fullPath.indexOf('#')
  if (queryIndex >= 0 && queryIndex < end) end = queryIndex
  if (hashIndex >= 0 && hashIndex < end) end = hashIndex
  const firstSegment = fullPath.slice(0, end).split('/').filter(Boolean)[0]
  return keyPrefix + (firstSegment || '')
}

/**
 * Creates the storage of pending navigation entries used by
 * {@link setupPendingNavigation}. Exposed separately to allow custom
 * integrations and testing.
 *
 * @param options - {@link PendingNavigationStorageOptions}
 */
export function createPendingNavigationStorage(
  options: PendingNavigationStorageOptions = {}
): PendingNavigationStorage {
  const {
    keyPrefix = KEY_PREFIX_DEFAULT,
    maxAge = MAX_AGE_DEFAULT,
    now = Date.now,
  } = options
  const storage =
    options.storage === undefined
      ? typeof sessionStorage !== 'undefined'
        ? sessionStorage
        : null
      : options.storage

  function parseEntry(raw: string | null): PendingNavigationEntry | null {
    if (!raw) return null
    try {
      const entry = JSON.parse(raw)
      if (
        !entry ||
        typeof entry.to !== 'string' ||
        typeof entry.at !== 'number' ||
        entry.sum !== checksumOf(entry.to, entry.at)
      ) {
        return null
      }
      return entry
    } catch {
      return null
    }
  }

  function isFresh(entry: PendingNavigationEntry): boolean {
    const age = now() - entry.at
    return age >= 0 && age <= maxAge
  }

  // collects the keys first because removing items mutates `storage.length`
  function collectKeys(): string[] {
    if (!storage) return []
    const keys: string[] = []
    try {
      for (let i = 0; i < storage.length; i++) {
        const key = storage.key(i)
        if (key && key.startsWith(keyPrefix)) keys.push(key)
      }
    } catch {
      // storage can throw (security, quota, etc.): ignore
    }
    return keys
  }

  function save(to: string): void {
    if (!storage) return
    const at = now()
    const entry: PendingNavigationEntry = { to, at, sum: checksumOf(to, at) }
    try {
      storage.setItem(keyOf(to, keyPrefix), JSON.stringify(entry))
    } catch {
      // storage can throw (security, quota, etc.): ignore
    }
  }

  function remove(to: string): void {
    if (!storage) return
    const key = keyOf(to, keyPrefix)
    try {
      const entry = parseEntry(storage.getItem(key))
      // remove corrupted entries and entries that still point to `to`, but
      // keep entries overwritten by a newer navigation
      if (!entry || entry.to === to) storage.removeItem(key)
    } catch {
      // storage can throw (security, quota, etc.): ignore
    }
  }

  function clear(): void {
    if (!storage) return
    for (const key of collectKeys()) {
      try {
        storage.removeItem(key)
      } catch {
        // storage can throw (security, quota, etc.): ignore
      }
    }
  }

  function take(): PendingNavigationEntry | null {
    if (!storage) return null
    let newest: PendingNavigationEntry | null = null
    for (const key of collectKeys()) {
      try {
        const entry = parseEntry(storage.getItem(key))
        // consume every entry so none of them can be resumed again
        storage.removeItem(key)
        if (entry && isFresh(entry) && (!newest || entry.at > newest.at)) {
          newest = entry
        }
      } catch {
        // storage can throw (security, quota, etc.): ignore
      }
    }
    return newest
  }

  return { save, remove, clear, take }
}

/**
 * Options of {@link setupPendingNavigation}.
 */
export interface PendingNavigationOptions extends PendingNavigationStorageOptions {}

/**
 * Returned by {@link setupPendingNavigation}.
 */
export interface PendingNavigationContext {
  /**
   * Resumes the newest pending navigation, if any. Meant to be called once
   * when the app starts. Resolves to `true` if a pending navigation was
   * found and triggered again, `false` otherwise. Concurrent or repeated
   * calls share the same resumption: the navigation is triggered at most
   * once.
   */
  resume(): Promise<boolean>

  /**
   * Removes the hooks added to the router.
   */
  stop(): void
}

/**
 * Persists the target of navigations while their guards are pending so they
 * can be resumed with {@link PendingNavigationContext.resume} if the page is
 * reloaded before they complete (e.g. while a guard is awaiting a fetch).
 *
 * @param router - the router instance
 * @param options - {@link PendingNavigationOptions}
 */
export function setupPendingNavigation(
  router: Router,
  options: PendingNavigationOptions = {}
): PendingNavigationContext {
  const pending = createPendingNavigationStorage(options)

  // Record the target of every navigation as soon as it starts: if the page
  // is reloaded while a guard is pending, this is the location to resume.
  // The initial navigation is skipped because its target is the location
  // already confirmed by the browser, and it must not discard the pending
  // entry left by the previous session.
  const removeBeforeEach = router.beforeEach((to, from) => {
    if (from === START_LOCATION_NORMALIZED) return
    // only one navigation can be in flight at a time, so a new navigation
    // supersedes any interrupted one
    pending.clear()
    pending.save(to.fullPath)
  })

  // Whatever happened to the navigation (completed, aborted, cancelled, or
  // duplicated), it is not pending anymore. `remove()` only drops the entry
  // if it still points to this target, so a cancelled navigation never
  // discards the entry of the newer navigation that replaced it.
  const removeAfterEach = router.afterEach(to => {
    pending.remove(to.fullPath)
  })

  let resumePromise: Promise<boolean> | null = null

  function resume(): Promise<boolean> {
    // resume at most once per session and dedupe concurrent calls
    if (!resumePromise) {
      resumePromise = resumeOnce()
    }
    return resumePromise
  }

  async function resumeOnce(): Promise<boolean> {
    const entry = pending.take()
    if (!entry) return false
    // let the initial navigation settle on the last confirmed location
    await router.isReady()
    // already there: nothing to resume
    if (entry.to === router.currentRoute.value.fullPath) return false
    // replace because the user already triggered this navigation: it should
    // not add a new history entry
    await router.replace(entry.to)
    return true
  }

  function stop(): void {
    removeBeforeEach()
    removeAfterEach()
  }

  return { resume, stop }
}
