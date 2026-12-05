/**
 * @vitest-environment happy-dom
 */
import { describe, expect, it, vi } from 'vitest'
import { NavigationFailureType } from '../errors'
import { createMemoryHistory } from '../history/memory'
import { createRouter } from '../router'
import type { RouteRecordRaw } from '../types'
import {
  createPendingNavigationStorage,
  setupPendingNavigation,
} from './pending-navigation'

const component = { template: '<div />' }

const routes: RouteRecordRaw[] = [
  { path: '/', component },
  { path: '/a', component },
  { path: '/b', component },
  { path: '/app/x', component },
  { path: '/app/y', component },
  { path: '/other', component },
]

const KEY_PREFIX = 'vue-router:pending:'

function createMemoryStorage(): Storage {
  const map = new Map<string, string>()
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
  }
}

function readPendingTargets(storage: Storage): string[] {
  const targets: string[] = []
  for (let i = 0; i < storage.length; i++) {
    const key = storage.key(i)!
    if (key.startsWith(KEY_PREFIX)) {
      targets.push(JSON.parse(storage.getItem(key)!).to)
    }
  }
  return targets
}

const tick = () => new Promise(resolve => setTimeout(resolve, 0))

describe('createPendingNavigationStorage', () => {
  it('takes a saved entry only once', () => {
    const pending = createPendingNavigationStorage({
      storage: createMemoryStorage(),
    })
    pending.save('/a')
    expect(pending.take()).toMatchObject({ to: '/a' })
    expect(pending.take()).toBeNull()
  })

  it('overwrites entries under the same path prefix', () => {
    const storage = createMemoryStorage()
    const pending = createPendingNavigationStorage({ storage })
    pending.save('/app/a')
    pending.save('/app/b')
    expect(storage.length).toBe(1)
    expect(pending.take()).toMatchObject({ to: '/app/b' })
    expect(storage.length).toBe(0)
  })

  it('keeps only the newest entry across prefixes and consumes the rest', () => {
    const storage = createMemoryStorage()
    let time = 1000
    const pending = createPendingNavigationStorage({
      storage,
      now: () => time,
    })
    pending.save('/app/x')
    time = 2000
    pending.save('/other/y')
    expect(pending.take()).toMatchObject({ to: '/other/y' })
    // no leftover can pop up later
    expect(storage.length).toBe(0)
  })

  it('discards entries older than maxAge', () => {
    const storage = createMemoryStorage()
    let time = 1000
    const pending = createPendingNavigationStorage({
      storage,
      maxAge: 100,
      now: () => time,
    })
    pending.save('/a')
    time += 101
    expect(pending.take()).toBeNull()
    expect(storage.length).toBe(0)
  })

  it('discards entries with a timestamp in the future', () => {
    const storage = createMemoryStorage()
    let time = 1000
    const pending = createPendingNavigationStorage({
      storage,
      now: () => time,
    })
    pending.save('/a')
    time -= 1
    expect(pending.take()).toBeNull()
  })

  it('discards entries whose content was tampered with', () => {
    const storage = createMemoryStorage()
    const pending = createPendingNavigationStorage({ storage })
    pending.save('/a')
    const entry = JSON.parse(storage.getItem(KEY_PREFIX + 'a')!)
    entry.to = '/somewhere-else'
    storage.setItem(KEY_PREFIX + 'a', JSON.stringify(entry))
    expect(pending.take()).toBeNull()
    expect(storage.length).toBe(0)
  })

  it('discards corrupted entries', () => {
    const storage = createMemoryStorage()
    const pending = createPendingNavigationStorage({ storage })
    storage.setItem(KEY_PREFIX + 'a', '{corrupted')
    expect(pending.take()).toBeNull()
    expect(storage.length).toBe(0)
  })

  it('remove() only drops the entry if it still points to the given target', () => {
    const storage = createMemoryStorage()
    const pending = createPendingNavigationStorage({ storage })
    pending.save('/app/a')
    pending.remove('/app/b')
    expect(pending.take()).toMatchObject({ to: '/app/a' })

    pending.save('/app/a')
    pending.save('/app/b')
    // the entry was overwritten by a newer navigation: kept
    pending.remove('/app/a')
    expect(pending.take()).toMatchObject({ to: '/app/b' })

    pending.save('/app/c')
    pending.remove('/app/c')
    expect(pending.take()).toBeNull()
  })

  it('clear() removes all entries', () => {
    const storage = createMemoryStorage()
    const pending = createPendingNavigationStorage({ storage })
    pending.save('/app/x')
    pending.save('/other/y')
    pending.clear()
    expect(storage.length).toBe(0)
  })

  it('is a no-op without storage', () => {
    const pending = createPendingNavigationStorage({ storage: null })
    expect(() => {
      pending.save('/a')
      pending.remove('/a')
      pending.clear()
    }).not.toThrow()
    expect(pending.take()).toBeNull()
  })
})

describe('setupPendingNavigation', () => {
  function setup(storage: Storage = createMemoryStorage()) {
    const history = createMemoryHistory()
    const router = createRouter({ history, routes })
    const ctx = setupPendingNavigation(router, { storage })
    const pending = createPendingNavigationStorage({ storage })
    return { router, history, ctx, storage, pending }
  }

  it('leaves no entry after a normal navigation', async () => {
    const { router, storage } = setup()
    await router.push('/')
    await router.push('/a')
    await router.push('/app/x')
    expect(storage.length).toBe(0)
  })

  it('stores the target while a guard is pending and clears it once done', async () => {
    const { router, storage } = setup()
    const gate = Promise.withResolvers<void>()
    router.beforeEach(to => {
      if (to.fullPath === '/a') return gate.promise
      return undefined
    })
    await router.push('/')
    const nav = router.push('/a')
    await tick()
    expect(readPendingTargets(storage)).toEqual(['/a'])
    gate.resolve()
    await nav
    expect(storage.length).toBe(0)
  })

  it('lets a newer navigation overwrite an interrupted one', async () => {
    const { router, storage } = setup()
    const gateX = Promise.withResolvers<void>()
    const gateY = Promise.withResolvers<void>()
    router.beforeEach(to => {
      if (to.fullPath === '/app/x') return gateX.promise
      if (to.fullPath === '/app/y') return gateY.promise
      return undefined
    })
    await router.push('/')
    const navX = router.push('/app/x')
    await tick()
    expect(readPendingTargets(storage)).toEqual(['/app/x'])

    const navY = router.push('/app/y')
    await tick()
    // the newer target replaced the interrupted one
    expect(readPendingTargets(storage)).toEqual(['/app/y'])
    // the cancelled navigation settles while the newer one is still pending:
    // it must not discard the newer entry
    gateX.resolve()
    await expect(navX).resolves.toMatchObject({
      type: NavigationFailureType.cancelled,
    })
    expect(readPendingTargets(storage)).toEqual(['/app/y'])
    gateY.resolve()
    await navY
    expect(storage.length).toBe(0)
    expect(router.currentRoute.value.fullPath).toBe('/app/y')
  })

  it('drops the old target when cancelled by a navigation under another prefix', async () => {
    const { router, storage } = setup()
    const gate = Promise.withResolvers<void>()
    router.beforeEach(to => {
      if (to.fullPath === '/app/x') return gate.promise
      return undefined
    })
    await router.push('/')
    const navX = router.push('/app/x')
    await tick()
    expect(readPendingTargets(storage)).toEqual(['/app/x'])

    await router.push('/other')
    gate.resolve()
    await expect(navX).resolves.toMatchObject({
      type: NavigationFailureType.cancelled,
    })
    // the interrupted target must not linger and pop up on a later resume
    expect(storage.length).toBe(0)
  })

  it('clears the entry of a navigation redirected by a guard', async () => {
    const { router, storage } = setup()
    router.beforeEach(to => {
      if (to.fullPath === '/a') return '/b'
      return undefined
    })
    await router.push('/')
    await router.push('/a')
    expect(router.currentRoute.value.fullPath).toBe('/b')
    expect(storage.length).toBe(0)
  })

  it('stores nothing for duplicated navigations', async () => {
    const { router, storage } = setup()
    await router.push('/')
    await router.push('/a')
    await expect(router.push('/a')).resolves.toMatchObject({
      type: NavigationFailureType.duplicated,
    })
    expect(storage.length).toBe(0)
  })

  it('stops recording after stop()', async () => {
    const { router, storage, ctx } = setup()
    const gate = Promise.withResolvers<void>()
    router.beforeEach(to => {
      if (to.fullPath === '/a') return gate.promise
      return undefined
    })
    ctx.stop()
    await router.push('/')
    const nav = router.push('/a')
    await tick()
    expect(storage.length).toBe(0)
    gate.resolve()
    await nav
  })

  describe('resume', () => {
    it('resumes a pending navigation only once', async () => {
      const { router, ctx, storage, pending } = setup()
      let guardRuns = 0
      router.beforeEach(to => {
        if (to.fullPath === '/a') guardRuns++
      })
      await router.push('/')
      pending.save('/a')

      await expect(ctx.resume()).resolves.toBe(true)
      expect(router.currentRoute.value.fullPath).toBe('/a')
      expect(guardRuns).toBe(1)
      expect(storage.length).toBe(0)

      // repeated calls share the same resumption and never navigate again
      await expect(ctx.resume()).resolves.toBe(true)
      expect(guardRuns).toBe(1)
    })

    it('dedupes concurrent resume calls into a single navigation', async () => {
      const { router, ctx, pending } = setup()
      let guardRuns = 0
      router.beforeEach(to => {
        if (to.fullPath === '/a') guardRuns++
      })
      await router.push('/')
      pending.save('/a')

      const [first, second] = await Promise.all([ctx.resume(), ctx.resume()])
      expect(first).toBe(true)
      expect(second).toBe(true)
      expect(guardRuns).toBe(1)
      expect(router.currentRoute.value.fullPath).toBe('/a')
    })

    it('replaces instead of pushing to avoid an extra history entry', async () => {
      const { router, history, ctx, pending } = setup()
      const replaceSpy = vi.spyOn(history, 'replace')
      const pushSpy = vi.spyOn(history, 'push')
      await router.push('/')
      pending.save('/a')
      await expect(ctx.resume()).resolves.toBe(true)
      expect(replaceSpy.mock.lastCall?.[0]).toBe('/a')
      expect(pushSpy).not.toHaveBeenCalled()
    })

    it('does not resume expired entries', async () => {
      const storage = createMemoryStorage()
      const { router, ctx } = setup(storage)
      createPendingNavigationStorage({ storage, now: () => 1000 }).save('/a')
      await router.push('/')
      await expect(ctx.resume()).resolves.toBe(false)
      expect(router.currentRoute.value.fullPath).toBe('/')
      expect(storage.length).toBe(0)
    })

    it('does not resume tampered entries', async () => {
      const storage = createMemoryStorage()
      const { router, ctx, pending } = setup(storage)
      await router.push('/')
      pending.save('/a')
      storage.setItem(KEY_PREFIX + 'a', '{"to":"/a","at":"tampered"}')
      await expect(ctx.resume()).resolves.toBe(false)
      expect(router.currentRoute.value.fullPath).toBe('/')
      expect(storage.length).toBe(0)
    })

    it('does not resume the current location', async () => {
      const { router, ctx, pending } = setup()
      let guardRuns = 0
      router.beforeEach(to => {
        if (to.fullPath === '/a') guardRuns++
      })
      await router.push('/')
      await router.push('/a')
      expect(guardRuns).toBe(1)
      pending.save('/a')
      await expect(ctx.resume()).resolves.toBe(false)
      expect(guardRuns).toBe(1)
    })

    it('survives the initial navigation and resumes after it', async () => {
      const { router, ctx, pending } = setup()
      // seeded before the app starts, like a leftover from a previous session
      pending.save('/a')
      const initial = router.push('/')
      const resumed = ctx.resume()
      await initial
      await expect(resumed).resolves.toBe(true)
      expect(router.currentRoute.value.fullPath).toBe('/a')
    })

    it('lets only one of two contexts sharing a storage resume', async () => {
      const storage = createMemoryStorage()
      const first = setup(storage)
      const second = setup(storage)
      createPendingNavigationStorage({ storage }).save('/a')
      await first.router.push('/')
      await second.router.push('/')

      const [firstResumed, secondResumed] = await Promise.all([
        first.ctx.resume(),
        second.ctx.resume(),
      ])
      expect([firstResumed, secondResumed].sort()).toEqual([false, true])
    })
  })
})
