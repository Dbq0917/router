import { describe, expect, it, vi } from 'vitest'
import {
  createRouteLoaderCache,
  routeCacheKey,
  type RouteCacheEvent,
  type RouteLoaderCache,
} from './route-cache'
import { encodeLegacyRouteArchive } from './codec'

/**
 * In-memory `Storage` double matching the browser contract.
 */
function createMemoryStorage(initial: Record<string, string> = {}) {
  const map = new Map<string, string>(Object.entries(initial))
  return {
    get length() {
      return map.size
    },
    clear() {
      map.clear()
    },
    getItem(key: string) {
      return map.has(key) ? map.get(key)! : null
    },
    key(index: number) {
      return Array.from(map.keys())[index] ?? null
    },
    removeItem(key: string) {
      map.delete(key)
    },
    setItem(key: string, value: string) {
      map.set(key, String(value))
    },
    _map: map,
  } satisfies Storage & { _map: Map<string, string> }
}

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function createClock(start = 1_000_000) {
  let current = start
  return {
    now: () => current,
    advance(ms: number) {
      current += ms
    },
    set(value: number) {
      current = value
    },
  }
}

const KEY_A = routeCacheKey({ name: 'article', params: { id: '1' } })
const KEY_B = routeCacheKey({ name: 'article', params: { id: '2' } })

describe('routeCacheKey', () => {
  it('normalizes route name and params into a stable key', () => {
    expect(routeCacheKey({ name: 'article', params: { id: '42' } })).toBe(
      'route:article:{"id":"42"}'
    )
    expect(
      routeCacheKey({ name: 'article', params: { lang: 'en', id: '42' } })
    ).toBe(routeCacheKey({ name: 'article', params: { id: '42', lang: 'en' } }))
  })

  it('distinguishes param values and array params', () => {
    const base = { name: 'article', params: { id: '1' } }
    expect(routeCacheKey(base)).not.toBe(
      routeCacheKey({ name: 'article', params: { id: '2' } })
    )
    expect(routeCacheKey({ name: 'tags', params: { tag: ['a', 'b'] } })).toBe(
      routeCacheKey({ name: 'tags', params: { tag: ['a', 'b'] } })
    )
    expect(
      routeCacheKey({ name: 'tags', params: { tag: ['a', 'b'] } })
    ).not.toBe(routeCacheKey({ name: 'tags', params: { tag: ['b', 'a'] } }))
  })

  it('excludes query by default and includes it on request', () => {
    const input = {
      name: 'article',
      params: { id: '1' },
      query: { ref: 'home' },
    }
    expect(routeCacheKey(input)).toBe('route:article:{"id":"1"}')
    expect(routeCacheKey({ ...input, includeQuery: true })).toContain(
      '"ref":"home"'
    )
  })

  it('works with a route-like location through the cache keyFor', () => {
    const cache = createRouteLoaderCache({ storage: null })
    expect(
      cache.keyFor({ name: 'article', params: { id: '7' }, query: {} } as never)
    ).toBe(routeCacheKey({ name: 'article', params: { id: '7' } }))
  })
})

describe('createRouteLoaderCache - cache hits', () => {
  it('fetches once and serves the archive on re-entry without calling the loader', async () => {
    const storage = createMemoryStorage()
    const clock = createClock()
    const cache = createRouteLoaderCache<{ title: string }>({
      storage,
      now: clock.now,
      ttl: 60_000,
    })
    const loader = vi.fn(async () => ({ title: '第一篇' }))

    const first = await cache.load(KEY_A, loader)
    expect(first).toMatchObject({
      source: 'network',
      cached: false,
      committed: true,
    })
    expect(first.data).toEqual({ title: '第一篇' })
    expect(loader).toHaveBeenCalledTimes(1)

    const second = await cache.load(KEY_A, loader)
    expect(second).toMatchObject({
      source: 'memory',
      cached: true,
      committed: true,
    })
    expect(second.data).toEqual({ title: '第一篇' })
    expect(loader).toHaveBeenCalledTimes(1)
    expect(cache.size).toBe(1)
    expect(cache.peek(KEY_A)?.data).toEqual({ title: '第一篇' })
  })

  it('rehydrates archives from storage in a new cache instance', async () => {
    const storage = createMemoryStorage()
    const clock = createClock()
    const firstCache = createRouteLoaderCache<{ title: string }>({
      storage,
      now: clock.now,
    })
    await firstCache.load(KEY_A, async () => ({ title: '跨会话旧稿' }))
    expect(storage._map.size).toBe(1)

    const secondCache = createRouteLoaderCache<{ title: string }>({
      storage,
      now: clock.now,
    })
    const loader = vi.fn(async () => ({ title: '不应被调用' }))
    const result = await secondCache.load(KEY_A, loader)
    expect(result.source).toBe('storage')
    expect(result.cached).toBe(true)
    expect(result.data).toEqual({ title: '跨会话旧稿' })
    expect(loader).not.toHaveBeenCalled()
  })

  it('returns cached content immediately via peek even when stale', async () => {
    const clock = createClock()
    const cache = createRouteLoaderCache<{ title: string }>({
      storage: null,
      now: clock.now,
      ttl: 1_000,
    })
    await cache.load(KEY_A, async () => ({ title: '旧内容' }))
    clock.advance(5_000)
    // peek is synchronous and still exposes the archived content for instant paint
    expect(cache.peek(KEY_A)?.data).toEqual({ title: '旧内容' })
    expect(cache.isFresh(cache.peek(KEY_A)!)).toBe(false)
  })
})

describe('createRouteLoaderCache - freshness', () => {
  it('refetches after the TTL expires but not at the boundary', async () => {
    const clock = createClock(0)
    const cache = createRouteLoaderCache<number>({
      storage: null,
      now: clock.now,
      ttl: 1_000,
    })
    const loader = vi.fn(async () => Math.random())

    await cache.load(KEY_A, loader)
    expect(loader).toHaveBeenCalledTimes(1)

    clock.advance(1_000)
    await cache.load(KEY_A, loader)
    expect(loader).toHaveBeenCalledTimes(1)

    clock.advance(1)
    await cache.load(KEY_A, loader)
    expect(loader).toHaveBeenCalledTimes(2)
  })

  it('refetches when the revision fingerprint does not match', async () => {
    const clock = createClock()
    const cache = createRouteLoaderCache<{ title: string }>({
      storage: null,
      now: clock.now,
      ttl: Infinity,
    })
    const loader = vi
      .fn()
      .mockResolvedValueOnce({ title: '机器A的标题' })
      .mockResolvedValueOnce({ title: '机器B改的标题' })

    await cache.load(KEY_A, loader, { revision: 'rev-1' })
    await cache.load(KEY_A, loader, { revision: 'rev-1' })
    expect(loader).toHaveBeenCalledTimes(1)

    const mismatched = await cache.load(KEY_A, loader, { revision: 'rev-2' })
    expect(mismatched.cached).toBe(false)
    expect(mismatched.data.title).toBe('机器B改的标题')
    expect(loader).toHaveBeenCalledTimes(2)

    const matched = await cache.load(KEY_A, loader, { revision: 'rev-2' })
    expect(matched.cached).toBe(true)
    expect(loader).toHaveBeenCalledTimes(2)
  })

  it('forces a refetch with force even for a fresh entry', async () => {
    const cache = createRouteLoaderCache<number>({ storage: null })
    const loader = vi.fn(async () => Date.now())
    await cache.load(KEY_A, loader)
    await cache.load(KEY_A, loader, { force: true })
    expect(loader).toHaveBeenCalledTimes(2)
  })
})

describe('createRouteLoaderCache - navigation race guard', () => {
  it('never writes the result of a load superseded by a later load for the same key', async () => {
    const events: RouteCacheEvent[] = []
    const cache = createRouteLoaderCache<{ title: string }>({
      storage: null,
      onEvent: event => events.push(event),
    })

    const loadA = deferred<{ title: string }>()
    const loadB = deferred<{ title: string }>()

    const promiseA = cache.load(KEY_A, () => loadA.promise)
    const promiseB = cache.load(KEY_A, () => loadB.promise)

    // The newer navigation resolves first and commits its archive.
    loadB.resolve({ title: '后一次导航的内容' })
    const resultB = await promiseB
    expect(resultB.committed).toBe(true)
    expect(cache.peek(KEY_A)?.data).toEqual({ title: '后一次导航的内容' })

    // The superseded older load settles late with stale content.
    loadA.resolve({ title: '被顶掉的旧内容' })
    const resultA = await promiseA
    expect(resultA.committed).toBe(false)

    // The stale result must not overwrite the newer archive.
    expect(cache.peek(KEY_A)?.data).toEqual({ title: '后一次导航的内容' })
    const writes = events.filter(event => event.type === 'write')
    expect(writes).toHaveLength(1)
    expect(writes[0]).toMatchObject({ type: 'write', key: KEY_A })
    if (writes[0]?.type === 'write') {
      expect(writes[0].entry.data).toEqual({ title: '后一次导航的内容' })
    }
  })

  it('keeps archives for different route params independent', async () => {
    const cache = createRouteLoaderCache<{ id: string }>({ storage: null })
    const slowA = deferred<{ id: string }>()
    const fastB = deferred<{ id: string }>()

    const promiseA = cache.load(KEY_A, () => slowA.promise)
    const promiseB = cache.load(KEY_B, () => fastB.promise)

    fastB.resolve({ id: '2' })
    await promiseB
    slowA.resolve({ id: '1' })
    await promiseA

    expect(cache.peek(KEY_A)?.data).toEqual({ id: '1' })
    expect(cache.peek(KEY_B)?.data).toEqual({ id: '2' })
  })
})

describe('createRouteLoaderCache - capacity', () => {
  it('evicts the least recently used memory entries beyond maxEntries', async () => {
    const evictions: string[] = []
    const cache = createRouteLoaderCache<number>({
      storage: null,
      maxEntries: 3,
      onEvent: event => {
        if (event.type === 'evict' && event.reason === 'lru')
          evictions.push(event.key)
      },
    })

    await cache.load(KEY_A, async () => 1)
    await cache.load(
      routeCacheKey({ name: 'article', params: { id: '3' } }),
      async () => 3
    )
    await cache.load(KEY_B, async () => 2)
    // Touch KEY_A so it becomes the most recently used.
    expect(cache.peek(KEY_A)).not.toBeNull()

    const keyD = routeCacheKey({ name: 'article', params: { id: '4' } })
    await cache.load(keyD, async () => 4)

    expect(cache.size).toBe(3)
    // keys() is ordered least-recently-used first: KEY_B, the touched KEY_A, then KEY_D.
    expect(cache.keys()).toEqual([KEY_B, KEY_A, keyD])
    // KEY for id=3 was the oldest and got evicted.
    expect(
      cache.peek(routeCacheKey({ name: 'article', params: { id: '3' } }))
    ).toBeNull()
    expect(cache.peek(KEY_A)).not.toBeNull()
    expect(cache.peek(KEY_B)).not.toBeNull()
    expect(evictions).toContain(
      routeCacheKey({ name: 'article', params: { id: '3' } })
    )
  })

  it('prunes persisted slots beyond maxStoredEntries oldest-first', async () => {
    const storage = createMemoryStorage()
    const cache = createRouteLoaderCache<number>({
      storage,
      maxEntries: 100,
      maxStoredEntries: 2,
      now: (() => {
        let t = 0
        return () => ++t
      })(),
    })
    await cache.load(
      routeCacheKey({ name: 'a', params: { id: '1' } }),
      async () => 1
    )
    await cache.load(
      routeCacheKey({ name: 'a', params: { id: '2' } }),
      async () => 2
    )
    await cache.load(
      routeCacheKey({ name: 'a', params: { id: '3' } }),
      async () => 3
    )

    const prefixKeys = Array.from(storage._map.keys()).filter(key =>
      key.startsWith('vue-router:route-cache:')
    )
    expect(prefixKeys).toHaveLength(2)
    const firstKey =
      'vue-router:route-cache:' +
      encodeURIComponent(routeCacheKey({ name: 'a', params: { id: '1' } }))
    expect(storage._map.has(firstKey)).toBe(false)
  })

  it('survives storage quota failures without breaking loads or the UI', async () => {
    const storage = createMemoryStorage()
    const originalSetItem = storage.setItem.bind(storage)
    let calls = 0
    storage.setItem = (key: string, value: string) => {
      calls++
      if (calls === 1) {
        throw Object.assign(new Error('quota exceeded'), {
          name: 'QuotaExceededError',
        })
      }
      originalSetItem(key, value)
    }
    const errors: unknown[] = []
    const cache = createRouteLoaderCache<{ title: string }>({
      storage,
      onEvent: event => {
        if (event.type === 'error') errors.push(event.error)
      },
    })

    // First write hits the simulated quota error; the retry after freeing
    // room succeeds, so the load still returns and the entry is cached in memory.
    const result = await cache.load(KEY_A, async () => ({
      title: '容量不足也能看',
    }))
    expect(result.data).toEqual({ title: '容量不足也能看' })
    expect(cache.peek(KEY_A)?.data).toEqual({ title: '容量不足也能看' })
    expect(errors.length).toBeGreaterThan(0)

    // Subsequent loads keep working from memory.
    const again = await cache.load(KEY_A, async () => ({ title: '不应取到' }))
    expect(again.cached).toBe(true)
    expect(again.data.title).toBe('容量不足也能看')
  })

  it('keeps working memory-only when persistence permanently fails', async () => {
    const storage = createMemoryStorage()
    storage.setItem = () => {
      throw Object.assign(new Error('blocked'), { name: 'SecurityError' })
    }
    const cache = createRouteLoaderCache<number>({ storage })
    const result = await cache.load(KEY_A, async () => 1)
    expect(result.data).toBe(1)
    expect(cache.peek(KEY_A)?.data).toBe(1)
    // A second distinct key must not throw either.
    await expect(cache.load(KEY_B, async () => 2)).resolves.toMatchObject({
      data: 2,
    })
  })
})

describe('createRouteLoaderCache - corrupt and legacy archives', () => {
  const storageKeyFor = (key: string) =>
    'vue-router:route-cache:' + encodeURIComponent(key)

  it('evicts unparseable leftovers and refetches the route', async () => {
    const storage = createMemoryStorage({
      [storageKeyFor(KEY_A)]: '{这不是JSON，段落只剩半截',
    })
    const events: RouteCacheEvent[] = []
    const cache = createRouteLoaderCache<{ title: string }>({
      storage,
      onEvent: event => events.push(event),
    })

    expect(cache.peek(KEY_A)).toBeNull()
    expect(storage._map.has(storageKeyFor(KEY_A))).toBe(false)
    expect(
      events.some(event => event.type === 'evict' && event.reason === 'corrupt')
    ).toBe(true)

    const loader = vi.fn(async () => ({ title: '重新取到的完整稿' }))
    const result = await cache.load(KEY_A, loader)
    expect(loader).toHaveBeenCalledTimes(1)
    expect(result.data.title).toBe('重新取到的完整稿')
    expect(cache.peek(KEY_A)?.data).toEqual({ title: '重新取到的完整稿' })
  })

  it('evicts checksum-broken archives instead of returning partial content', () => {
    const valid = encodeLegacyRouteArchive({
      key: KEY_A,
      data: { headline: '旧标题', paragraphs: ['p1', 'p2'] },
      savedAt: 100,
    })
    const tampered = valid.replace('旧标题', '被改过的标题但校验和没更新')
    const storage = createMemoryStorage({ [storageKeyFor(KEY_A)]: tampered })
    const cache = createRouteLoaderCache({ storage })
    expect(cache.peek(KEY_A)).toBeNull()
    expect(storage._map.has(storageKeyFor(KEY_A))).toBe(false)
  })

  it('reads and migrates a compatible v1 archive still hanging on the route', async () => {
    const legacyRaw = encodeLegacyRouteArchive<{
      id: string
      headline: string
      paragraphs: string[]
    }>({
      key: KEY_A,
      data: {
        id: '1',
        headline: '老版本标题',
        paragraphs: ['老段落一', '老段落二'],
      },
      savedAt: 500,
      revision: 'old-rev',
    })
    const storage = createMemoryStorage({ [storageKeyFor(KEY_A)]: legacyRaw })
    const clock = createClock(1_000)
    const cache = createRouteLoaderCache<{
      id: string
      title: string
      body: string[]
    }>({ storage, now: clock.now, ttl: Infinity })

    const peeked = cache.peek(KEY_A)
    expect(peeked?.data).toEqual({
      id: '1',
      title: '老版本标题',
      body: ['老段落一', '老段落二'],
    })
    expect(peeked?.revision).toBe('old-rev')

    const loader = vi.fn(async () => ({ id: '1', title: 'new', body: ['new'] }))
    // A fresh instance reads straight from storage (the peek above promoted the
    // entry into the first cache's memory layer).
    const storageCache = createRouteLoaderCache<{
      id: string
      title: string
      body: string[]
    }>({ storage, now: clock.now, ttl: Infinity })
    const fresh = await storageCache.load(KEY_A, loader, {
      revision: 'old-rev',
    })
    expect(fresh.source).toBe('storage')
    expect(fresh.cached).toBe(true)
    expect(loader).not.toHaveBeenCalled()

    const changed = await storageCache.load(KEY_A, loader, {
      revision: 'new-rev',
    })
    expect(changed.cached).toBe(false)
    expect(loader).toHaveBeenCalledTimes(1)
  })
})

describe('createRouteLoaderCache - invalidation and subscriptions', () => {
  it('invalidates one key in memory and storage', async () => {
    const storage = createMemoryStorage()
    const cache = createRouteLoaderCache<number>({ storage })
    await cache.load(KEY_A, async () => 1)
    await cache.load(KEY_B, async () => 2)

    cache.invalidate(KEY_A)
    expect(cache.peek(KEY_A)).toBeNull()
    expect(cache.peek(KEY_B)).not.toBeNull()
    expect(
      storage._map.has('vue-router:route-cache:' + encodeURIComponent(KEY_A))
    ).toBe(false)
    expect(
      storage._map.has('vue-router:route-cache:' + encodeURIComponent(KEY_B))
    ).toBe(true)
  })

  it('clears every owned slot and notifies subscribers', async () => {
    const storage = createMemoryStorage()
    const cache = createRouteLoaderCache<number>({ storage })
    const events: RouteCacheEvent[] = []
    const unsubscribe = cache.subscribe(event => events.push(event))
    await cache.load(KEY_A, async () => 1)
    await cache.load(KEY_B, async () => 2)
    expect(events.some(event => event.type === 'write')).toBe(true)

    cache.clear()
    expect(cache.size).toBe(0)
    expect(storage._map.size).toBe(0)
    expect(events.some(event => event.type === 'clear')).toBe(true)

    unsubscribe()
    await cache.load(KEY_A, async () => 3)
    const writesAfterUnsubscribe = events.filter(
      event =>
        event.type === 'write' && event.key === KEY_A && event.entry?.data === 3
    )
    expect(writesAfterUnsubscribe).toHaveLength(0)
  })

  it('isolates listener exceptions from cache operation', async () => {
    const cache: RouteLoaderCache<number> = createRouteLoaderCache({
      storage: null,
    })
    cache.subscribe(() => {
      throw new Error('listener boom')
    })
    await expect(cache.load(KEY_A, async () => 1)).resolves.toMatchObject({
      data: 1,
    })
  })
})
