import {
  RouteArchiveCodecError,
  createRouteArchiveCodec,
  type RouteArchiveCodec,
  type RouteArchiveEntry,
} from './codec'
import type { RouteLocationNormalizedLoaded } from '../../typed-routes'

/**
 * Default time an archived loader result is considered fresh without a
 * fingerprint mismatch. Entries older than this are refetched on the next
 * load. Set {@link CreateRouteLoaderCacheOptions.ttl} to `Infinity` to disable
 * age-based expiry.
 */
export const DEFAULT_ROUTE_CACHE_TTL = 60_000

/**
 * Default maximum number of route entries kept in the in-memory LRU layer.
 */
export const DEFAULT_ROUTE_CACHE_MAX_ENTRIES = 20

/**
 * Default maximum number of archive slots kept in the backing `Storage`.
 */
export const DEFAULT_ROUTE_CACHE_MAX_STORED_ENTRIES = 50

/**
 * Default prefix for storage keys owned by the cache.
 */
export const DEFAULT_ROUTE_CACHE_KEY_PREFIX = 'vue-router:route-cache:'

/**
 * Minimal shape accepted by {@link routeCacheKey}: a route name plus the
 * params (and optionally query) that identify the loaded resource.
 */
export interface RouteCacheKeyInput {
  name?: unknown
  params?: Record<string, unknown> | null
  query?: Record<string, unknown> | null
  /**
   * Include the normalized query in the key. Route params are always part of
   * the key; query is opt-in because article detail routes are identified by
   * their params.
   *
   * @defaultValue `false`
   */
  includeQuery?: boolean
}

/**
 * Produces a stable, collision-free cache key from a route name and its
 * params. Object keys are sorted and values are canonicalized, so
 * `{ id: 1, lang: 'en' }` and `{ lang: 'en', id: 1 }` share a key while
 * different param values never collide.
 */
export function routeCacheKey(input: RouteCacheKeyInput): string {
  const name = input.name == null ? '_' : String(input.name)
  const paramsPart = canonicalPart(input.params ?? {})
  const queryPart =
    input.includeQuery && input.query ? `:q:${canonicalPart(input.query)}` : ''
  return `route:${name}:${paramsPart}${queryPart}`
}

function canonicalPart(value: Record<string, unknown>): string {
  return JSON.stringify(canonicalize(value))
}

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize)
  if (value !== null && typeof value === 'object') {
    const record = value as Record<string, unknown>
    const sorted: Record<string, unknown> = {}
    for (const key of Object.keys(record).sort()) {
      sorted[key] = canonicalize(record[key])
    }
    return sorted
  }
  return value
}

/**
 * Loader function invoked on a cache miss or stale entry. Receives a signal
 * that is aborted when a newer load for the same key supersedes it.
 */
export type RouteCacheLoader<T> = (context: {
  signal: AbortSignal
}) => Promise<T> | T

/**
 * Options for a single {@link RouteLoaderCache.load} call.
 */
export interface RouteCacheLoadOptions {
  /**
   * Overrides the cache-wide TTL for this load.
   */
  ttl?: number
  /**
   * Current content fingerprint (revision/etag). The archive is fresh only
   * when its stored fingerprint equals this value. A mismatch forces a
   * refetch even if the entry is young.
   */
  revision?: string
  /**
   * Force a network fetch regardless of freshness (e.g. an explicit reload).
   */
  force?: boolean
  /**
   * External abort signal (typically the navigation's signal). Aborting it
   * aborts the in-flight loader attempt.
   */
  signal?: AbortSignal
}

/**
 * Where the returned data came from.
 */
export type RouteCacheSource = 'memory' | 'storage' | 'network'

/**
 * Result of {@link RouteLoaderCache.load}.
 *
 * @typeParam T - loader result type
 */
export interface RouteCacheLoadResult<T> {
  /** The loader data (cached or freshly fetched). */
  data: T
  /** Cache key used for the load. */
  key: string
  /** Layer that satisfied the read, or `network` after a fetch. */
  source: RouteCacheSource
  /**
   * Whether the result was served from a fresh archive and no loader call
   * was made.
   */
  cached: boolean
  /** Epoch milliseconds when the served archive was written. */
  savedAt: number
  /** Fingerprint stored on the archive, if any. */
  revision?: string
  /**
   * Whether a network result was committed to the archive. `false` when the
   * load was superseded by a later load for the same key and therefore must
   * not write.
   */
  committed: boolean
}

/**
 * Events emitted by the cache for observability and UI integration.
 */
export type RouteCacheEvent<T = unknown> =
  | {
      type: 'hit'
      key: string
      source: Exclude<RouteCacheSource, 'network'>
      fresh: boolean
    }
  | {
      type: 'write'
      key: string
      source: 'network'
      entry: RouteArchiveEntry<T>
    }
  | { type: 'rehydrate'; key: string; entry: RouteArchiveEntry<T> }
  | {
      type: 'evict'
      key: string
      reason: 'lru' | 'corrupt' | 'invalidate' | 'storage-capacity'
    }
  | { type: 'clear' }
  | {
      type: 'error'
      key?: string
      phase: 'decode' | 'encode' | 'persist' | 'read-storage'
      error: unknown
    }

/**
 * Options for {@link createRouteLoaderCache}.
 *
 * @typeParam T - loader result type
 */
export interface CreateRouteLoaderCacheOptions<T = unknown> {
  /**
   * Storage used to persist archives across sessions. Defaults to
   * `globalThis.localStorage` when available. Pass `null` to disable
   * persistence (SSR, tests, private modes). All storage failures are caught
   * and the cache keeps working in memory.
   */
  storage?: Storage | null
  /**
   * Prefix for storage keys.
   *
   * @defaultValue `'vue-router:route-cache:'`
   */
  keyPrefix?: string
  /**
   * Maximum number of entries in the in-memory LRU layer. Once full, the
   * least recently used entry is evicted.
   *
   * @defaultValue `20`
   */
  maxEntries?: number
  /**
   * Maximum number of archive slots kept in storage for this prefix. Older
   * slots are pruned after writes.
   *
   * @defaultValue `50`
   */
  maxStoredEntries?: number
  /**
   * Default freshness lifetime in milliseconds. Entries older than this are
   * refetched. `Infinity` disables age-based expiry.
   *
   * @defaultValue `60_000`
   */
  ttl?: number
  /**
   * Clock used for timestamps and TTL checks. Useful for tests.
   *
   * @defaultValue `() => Date.now()`
   */
  now?: () => number
  /**
   * Codec used to serialize and parse archives. Defaults to the built-in
   * versioned codec with legacy migration.
   */
  codec?: RouteArchiveCodec<T>
  /**
   * Optional hook for cache events (logging, metrics, UI updates). Exceptions
   * thrown by listeners are isolated and never affect loading.
   */
  onEvent?: (event: RouteCacheEvent<T>) => void
}

/**
 * A route-param-keyed archive of loader results.
 *
 * Instances are framework-agnostic and safe to share across navigations and
 * components. The memory layer is a bounded LRU; the optional storage layer
 * survives reloads and is decoded through the versioned codec.
 *
 * @typeParam T - loader result type
 */
export interface RouteLoaderCache<T = unknown> {
  /**
   * Computes the normalized cache key for a route location or key input.
   */
  keyFor(route: RouteLocationNormalizedLoaded | RouteCacheKeyInput): string
  /**
   * Returns the archived entry for `key` without fetching. Reads the memory
   * LRU first, then storage (migrating and checksum-verifying). A corrupt or
   * incompatible archive is removed from storage and `null` is returned.
   */
  peek(key: string): RouteArchiveEntry<T> | null
  /**
   * Whether an entry is fresh under the given TTL and fingerprint.
   */
  isFresh(
    entry: RouteArchiveEntry<T>,
    options?: { ttl?: number; revision?: string; now?: number }
  ): boolean
  /**
   * Loads the result for `key`, serving a fresh archive when possible and
   * calling `loader` otherwise. Loads for the same key are ordered by a
   * generation token: a result that settles after a newer load started is
   * discarded and never written to the archive.
   */
  load(
    key: string,
    loader: RouteCacheLoader<T>,
    options?: RouteCacheLoadOptions
  ): Promise<RouteCacheLoadResult<T>>
  /**
   * Removes one key from memory and storage.
   */
  invalidate(key: string): void
  /**
   * Removes every archive owned by this cache from memory and storage.
   */
  clear(): void
  /**
   * Number of entries currently held in the memory LRU.
   */
  readonly size: number
  /**
   * Keys currently held in the memory LRU, most recently used last.
   */
  keys(): string[]
  /**
   * Subscribes to cache change events. Returns an unsubscribe function.
   */
  subscribe(listener: (event: RouteCacheEvent<T>) => void): () => void
}

class BoundedLruMap<V> {
  private readonly values = new Map<string, V>()

  constructor(
    private readonly maxSize: number,
    private readonly onEvict?: (key: string, value: V) => void
  ) {}

  get(key: string): V | undefined {
    const value = this.values.get(key)
    if (value !== undefined && this.values.has(key)) {
      this.values.delete(key)
      this.values.set(key, value)
    }
    return value
  }

  set(key: string, value: V): void {
    if (this.values.has(key)) this.values.delete(key)
    this.values.set(key, value)
    while (this.values.size > this.maxSize) {
      const oldestKey = this.values.keys().next().value
      if (oldestKey === undefined) break
      const oldestValue = this.values.get(oldestKey)
      this.values.delete(oldestKey)
      if (oldestValue !== undefined) this.onEvict?.(oldestKey, oldestValue)
    }
  }

  delete(key: string): boolean {
    return this.values.delete(key)
  }

  clear(): void {
    this.values.clear()
  }

  get size(): number {
    return this.values.size
  }

  keys(): string[] {
    return Array.from(this.values.keys())
  }
}

function resolveDefaultStorage(): Storage | null {
  try {
    const candidate = globalThis.localStorage
    if (
      candidate &&
      typeof candidate.getItem === 'function' &&
      typeof candidate.setItem === 'function' &&
      typeof candidate.removeItem === 'function'
    ) {
      return candidate
    }
  } catch {
    // Accessing localStorage can throw (disabled cookies, sandboxed frames).
  }
  return null
}

/**
 * Creates a route-param-keyed loader archive cache.
 *
 * @param options - cache configuration
 */
export function createRouteLoaderCache<T = unknown>(
  options: CreateRouteLoaderCacheOptions<T> = {}
): RouteLoaderCache<T> {
  const keyPrefix = options.keyPrefix ?? DEFAULT_ROUTE_CACHE_KEY_PREFIX
  const maxEntries = Math.max(
    1,
    options.maxEntries ?? DEFAULT_ROUTE_CACHE_MAX_ENTRIES
  )
  const maxStoredEntries = Math.max(
    1,
    options.maxStoredEntries ?? DEFAULT_ROUTE_CACHE_MAX_STORED_ENTRIES
  )
  const defaultTtl = options.ttl ?? DEFAULT_ROUTE_CACHE_TTL
  const now = options.now ?? (() => Date.now())
  const codec: RouteArchiveCodec<T> =
    options.codec ?? createRouteArchiveCodec<T>()
  const storage: Storage | null =
    options.storage === undefined ? resolveDefaultStorage() : options.storage

  const memory = new BoundedLruMap<RouteArchiveEntry<T>>(maxEntries, key => {
    emit({ type: 'evict', key, reason: 'lru' })
  })
  const generations = new Map<string, number>()
  const controllers = new Map<string, AbortController>()
  const listeners = new Set<(event: RouteCacheEvent<T>) => void>()
  let persistenceDisabled = false

  function emit(event: RouteCacheEvent<T>): void {
    try {
      options.onEvent?.(event)
    } catch {
      // An observability hook must never break loading.
    }
    for (const listener of listeners) {
      try {
        listener(event)
      } catch {
        // Listener errors are isolated.
      }
    }
  }

  function storageKey(key: string): string {
    return keyPrefix + encodeURIComponent(key)
  }

  function storageGet(key: string): string | null {
    if (!storage || persistenceDisabled) return null
    try {
      return storage.getItem(storageKey(key))
    } catch (error) {
      emit({ type: 'error', key, phase: 'read-storage', error })
      return null
    }
  }

  function storageRemoveByStorageKey(rawStorageKey: string): void {
    if (!storage) return
    try {
      storage.removeItem(rawStorageKey)
    } catch (error) {
      emit({ type: 'error', phase: 'persist', error })
    }
  }

  function removeStorageKey(key: string): void {
    storageRemoveByStorageKey(storageKey(key))
  }

  /**
   * Reads an entry from the memory LRU or the backing storage. Corrupt
   * archives are removed so they do not keep hanging on the route.
   */
  function readEntry(
    key: string
  ): { entry: RouteArchiveEntry<T>; source: 'memory' | 'storage' } | null {
    const memoryEntry = memory.get(key)
    if (memoryEntry) return { entry: memoryEntry, source: 'memory' }

    const raw = storageGet(key)
    if (raw == null) return null

    let entry: RouteArchiveEntry<T>
    try {
      entry = codec.decode(raw)
    } catch (error) {
      removeStorageKey(key)
      emit({
        type: 'evict',
        key,
        reason: 'corrupt',
      })
      emit({ type: 'error', key, phase: 'decode', error })
      return null
    }

    // The envelope key must match the slot it was read from; a mismatch means
    // the archive was moved or tampered with.
    if (entry.key !== key) {
      removeStorageKey(key)
      emit({ type: 'evict', key, reason: 'corrupt' })
      emit({
        type: 'error',
        key,
        phase: 'decode',
        error: new RouteArchiveCodecError(
          'invalid-envelope',
          'Archive key does not match its storage slot'
        ),
      })
      return null
    }

    memory.set(key, entry)
    emit({ type: 'rehydrate', key, entry })
    return { entry, source: 'storage' }
  }

  function isFresh(
    entry: RouteArchiveEntry<T>,
    options: { ttl?: number; revision?: string; now?: number } = {}
  ): boolean {
    const ttl = options.ttl ?? defaultTtl
    const currentTime = options.now ?? now()
    if (Number.isFinite(ttl) && currentTime - entry.savedAt > ttl) return false
    if (options.revision !== undefined && entry.revision !== options.revision)
      return false
    return true
  }

  function listPrefixedSlots(): Array<{ storageKey: string; savedAt: number }> {
    if (!storage) return []
    const slots: Array<{ storageKey: string; savedAt: number }> = []
    try {
      for (let index = 0; index < storage.length; index++) {
        const rawKey = storage.key(index)
        if (!rawKey || !rawKey.startsWith(keyPrefix)) continue
        let savedAt = Number.NEGATIVE_INFINITY
        try {
          const parsed = JSON.parse(storage.getItem(rawKey) ?? 'null') as {
            savedAt?: unknown
            storedAt?: unknown
          } | null
          const timestamp = parsed?.savedAt ?? parsed?.storedAt
          if (typeof timestamp === 'number' && Number.isFinite(timestamp)) {
            savedAt = timestamp
          }
        } catch {
          // Unreadable slots are pruned first.
        }
        slots.push({ storageKey: rawKey, savedAt })
      }
    } catch (error) {
      emit({ type: 'error', phase: 'read-storage', error })
    }
    return slots
  }

  function pruneStorage(extraExcludeKey?: string): void {
    const slots = listPrefixedSlots().filter(
      slot => slot.storageKey !== extraExcludeKey
    )
    if (slots.length <= maxStoredEntries) return
    slots.sort((a, b) => a.savedAt - b.savedAt)
    const removeCount = slots.length - maxStoredEntries
    for (let index = 0; index < removeCount; index++) {
      const slot = slots[index]!
      storageRemoveByStorageKey(slot.storageKey)
      emit({
        type: 'evict',
        key: decodeStorageSlotKey(slot.storageKey),
        reason: 'storage-capacity',
      })
    }
  }

  function decodeStorageSlotKey(rawStorageKey: string): string {
    try {
      return decodeURIComponent(rawStorageKey.slice(keyPrefix.length))
    } catch {
      return rawStorageKey
    }
  }

  function persist(entry: RouteArchiveEntry<T>): void {
    if (!storage || persistenceDisabled) return
    const rawStorageKey = storageKey(entry.key)
    let raw: string
    try {
      raw = codec.encode(entry)
    } catch (error) {
      emit({ type: 'error', key: entry.key, phase: 'encode', error })
      return
    }
    try {
      storage.setItem(rawStorageKey, raw)
      pruneStorage()
    } catch (error) {
      emit({ type: 'error', key: entry.key, phase: 'persist', error })
      // Quota or access failure: free the oldest slots (never the one being
      // written) and retry once. If it still fails, stop persisting so the UI
      // is never dragged down by repeated storage errors.
      try {
        const slots = listPrefixedSlots()
          .filter(slot => slot.storageKey !== rawStorageKey)
          .sort((a, b) => a.savedAt - b.savedAt)
        const victim = slots[0]
        if (victim) {
          storageRemoveByStorageKey(victim.storageKey)
          emit({
            type: 'evict',
            key: decodeStorageSlotKey(victim.storageKey),
            reason: 'storage-capacity',
          })
        }
        storage.setItem(rawStorageKey, raw)
        pruneStorage()
      } catch (retryError) {
        persistenceDisabled = true
        emit({
          type: 'error',
          key: entry.key,
          phase: 'persist',
          error: retryError,
        })
      }
    }
  }

  function commit(
    key: string,
    data: T,
    savedAt: number,
    revision: string | undefined
  ): RouteArchiveEntry<T> {
    const entry: RouteArchiveEntry<T> = { key, data, savedAt }
    if (revision !== undefined) entry.revision = revision
    memory.set(key, entry)
    persist(entry)
    emit({ type: 'write', key, source: 'network', entry })
    return entry
  }

  async function load(
    key: string,
    loader: RouteCacheLoader<T>,
    loadOptions: RouteCacheLoadOptions = {}
  ): Promise<RouteCacheLoadResult<T>> {
    const currentTime = now()
    const cached = readEntry(key)
    if (
      cached &&
      !loadOptions.force &&
      isFresh(cached.entry, {
        ttl: loadOptions.ttl,
        revision: loadOptions.revision,
        now: currentTime,
      })
    ) {
      emit({ type: 'hit', key, source: cached.source, fresh: true })
      return {
        data: cached.entry.data,
        key,
        source: cached.source,
        cached: true,
        savedAt: cached.entry.savedAt,
        revision: cached.entry.revision,
        committed: true,
      }
    }

    // Order loads for the same key with a generation token. A later navigation
    // bumps the generation; the older settlement then fails the commit check.
    const generation = (generations.get(key) ?? 0) + 1
    generations.set(key, generation)

    const controller = new AbortController()
    const previousController = controllers.get(key)
    controllers.set(key, controller)
    previousController?.abort()
    if (loadOptions.signal) {
      if (loadOptions.signal.aborted) controller.abort()
      else
        loadOptions.signal.addEventListener('abort', () => controller.abort(), {
          once: true,
        })
    }

    let data: T
    try {
      data = await loader({ signal: controller.signal })
    } catch (error) {
      if (controllers.get(key) === controller) controllers.delete(key)
      throw error
    }
    if (controllers.get(key) === controller) controllers.delete(key)

    // Superseded by a newer load for this key: its result must never write.
    if (generations.get(key) !== generation) {
      return {
        data,
        key,
        source: 'network',
        cached: false,
        savedAt: currentTime,
        revision: loadOptions.revision,
        committed: false,
      }
    }

    const savedAt = now()
    const revision = loadOptions.revision
    const entry = commit(key, data, savedAt, revision)
    return {
      data,
      key,
      source: 'network',
      cached: false,
      savedAt: entry.savedAt,
      revision: entry.revision,
      committed: true,
    }
  }

  function invalidate(key: string): void {
    memory.delete(key)
    generations.delete(key)
    controllers.get(key)?.abort()
    controllers.delete(key)
    removeStorageKey(key)
    emit({ type: 'evict', key, reason: 'invalidate' })
  }

  function clear(): void {
    memory.clear()
    generations.clear()
    for (const controller of controllers.values()) controller.abort()
    controllers.clear()
    if (storage) {
      for (const slot of listPrefixedSlots())
        storageRemoveByStorageKey(slot.storageKey)
    }
    emit({ type: 'clear' })
  }

  return {
    keyFor(route: RouteLocationNormalizedLoaded | RouteCacheKeyInput): string {
      return routeCacheKey(isRouteLike(route) ? routeAsKeyInput(route) : route)
    },
    peek(key: string): RouteArchiveEntry<T> | null {
      return readEntry(key)?.entry ?? null
    },
    isFresh,
    load,
    invalidate,
    clear,
    get size() {
      return memory.size
    },
    keys(): string[] {
      return memory.keys()
    },
    subscribe(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
  }
}

function isRouteLike(value: unknown): value is RouteLocationNormalizedLoaded {
  return (
    typeof value === 'object' &&
    value !== null &&
    ('params' in value || 'name' in value)
  )
}

function routeAsKeyInput(
  route: RouteLocationNormalizedLoaded
): RouteCacheKeyInput {
  return {
    name: route.name,
    params: route.params as Record<string, unknown>,
    query: route.query as Record<string, unknown>,
  }
}

/**
 * Convenience helper that builds a cache key directly from a normalized route
 * location using the same normalization as {@link createRouteLoaderCache}.
 */
export function routeLocationCacheKey(
  route: RouteLocationNormalizedLoaded
): string {
  return routeCacheKey(routeAsKeyInput(route))
}

// Re-exported for convenience so callers only need this module for the loader
// entry and the codec contract.
export {
  RouteArchiveCodecError,
  encodeRouteArchive,
  decodeRouteArchive,
  encodeLegacyRouteArchive,
  routeArchiveChecksum,
  type RouteArchiveEntry,
  type RouteArchiveCodec,
} from './codec'
