import { describe, expect, it } from 'vitest'
import {
  ROUTE_ARCHIVE_VERSION,
  RouteArchiveCodecError,
  createRouteLoaderCache,
  defineCachedBasicLoader,
  decodeRouteArchive,
  encodeLegacyRouteArchive,
  encodeRouteArchive,
  routeCacheKey,
} from '../index'

describe('route-cache public exports', () => {
  it('exports the codec, cache factory and cached loader entry from experimental', () => {
    expect(ROUTE_ARCHIVE_VERSION).toBe(2)
    expect(RouteArchiveCodecError).toBeTypeOf('function')
    expect(encodeRouteArchive).toBeTypeOf('function')
    expect(encodeLegacyRouteArchive).toBeTypeOf('function')
    expect(decodeRouteArchive).toBeTypeOf('function')
    expect(createRouteLoaderCache).toBeTypeOf('function')
    expect(routeCacheKey).toBeTypeOf('function')
    expect(defineCachedBasicLoader).toBeTypeOf('function')
  })

  it('completes a cache round-trip through the barrel exports', async () => {
    const cache = createRouteLoaderCache<{ title: string }>({ storage: null })
    const key = routeCacheKey({ name: 'article', params: { id: '9' } })
    const result = await cache.load(key, async () => ({ title: '出口可用' }))
    expect(result.data.title).toBe('出口可用')
    expect(cache.peek(key)?.data).toEqual({ title: '出口可用' })
  })
})
