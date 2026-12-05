/**
 * @vitest-environment happy-dom
 */
import { defineComponent } from 'vue'
import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createRouter } from '../../router'
import { createMemoryHistory } from '../../history/memory'
import RouterViewMock from '../../tests/data-loaders/RouterViewMock.vue'
import { DataLoaderPlugin } from './entries/index'
import { defineCachedBasicLoader } from './entries/cached'
import { createRouteLoaderCache } from '../route-cache'

interface Article {
  id: string
  title: string
  body: string[]
}

function createMemoryStorage(): Storage {
  const map = new Map<string, string>()
  return {
    get length() {
      return map.size
    },
    clear: () => map.clear(),
    getItem: (key: string) => map.get(key) ?? null,
    key: (index: number) => Array.from(map.keys())[index] ?? null,
    removeItem: (key: string) => void map.delete(key),
    setItem: (key: string, value: string) => void map.set(key, value),
  } as Storage
}

function createClock(start = 1_000_000) {
  let current = start
  return {
    now: () => current,
    advance(ms: number) {
      current += ms
    },
  }
}

function setupArticleRoute(options: { ttl?: number } = {}) {
  const storage = createMemoryStorage()
  const clock = createClock()
  const cache = createRouteLoaderCache<Article>({
    storage,
    now: clock.now,
    ttl: options.ttl ?? 60_000,
  })
  const loaderSpy = vi.fn(
    async (to: { params: Record<string, string> }): Promise<Article> => ({
      id: String(to.params.id),
      title: `文章 ${to.params.id}`,
      body: [`这是第 ${to.params.id} 篇的第一段`, '第二段完整内容'],
    })
  )

  const useArticle = defineCachedBasicLoader<Article>(loaderSpy as never, {
    cache,
    key: 'article',
  })

  const ArticleView = defineComponent({
    setup() {
      const { data } = useArticle()
      return { data }
    },
    template: `
      <div class="article">
        <h1 data-test="title">{{ data?.title }}</h1>
        <ul>
          <li v-for="(paragraph, index) in data?.body ?? []" :key="index">{{ paragraph }}</li>
        </ul>
      </div>
    `,
  })

  const router = createRouter({
    history: createMemoryHistory(),
    routes: [
      {
        path: '/',
        component: defineComponent({ template: '<div>目录页</div>' }),
      },
      {
        path: '/article/:id',
        name: 'article',
        component: ArticleView,
        meta: { loaders: [useArticle] },
      },
    ],
  })

  const wrapper = mount(RouterViewMock, {
    global: {
      plugins: [[DataLoaderPlugin, { router }], router],
    },
  })

  return { wrapper, router, loaderSpy, cache, storage, clock }
}

describe('defineCachedBasicLoader', () => {
  enableAutoUnmount(afterEach)

  it('renders the article and archives results per route params', async () => {
    const { wrapper, router, loaderSpy, storage } = setupArticleRoute()

    await router.push('/article/1')
    await flushPromises()
    expect(loaderSpy).toHaveBeenCalledTimes(1)
    expect(wrapper.text()).toContain('文章 1')
    expect(wrapper.text()).toContain('这是第 1 篇的第一段')
    expect(storage.length).toBe(1)

    await router.push('/article/2')
    await flushPromises()
    expect(loaderSpy).toHaveBeenCalledTimes(2)
    expect(wrapper.text()).toContain('文章 2')
    expect(storage.length).toBe(2)
  })

  it('shows the archived article immediately when going back and does not refetch', async () => {
    const { wrapper, router, loaderSpy } = setupArticleRoute()

    await router.push('/article/1')
    await flushPromises()
    expect(wrapper.text()).toContain('文章 1')

    await router.push('/article/2')
    await flushPromises()
    expect(wrapper.text()).toContain('文章 2')

    // Back to the same route params: the archive is served, no cold start.
    await router.push('/article/1')
    await flushPromises()
    expect(loaderSpy).toHaveBeenCalledTimes(2)
    expect(wrapper.text()).toContain('文章 1')
    expect(wrapper.text()).toContain('第二段完整内容')
  })

  it('refetches after the archive TTL elapses on a fresh navigation', async () => {
    const { wrapper, router, loaderSpy, clock } = setupArticleRoute({
      ttl: 1_000,
    })

    await router.push('/article/1')
    await flushPromises()
    expect(loaderSpy).toHaveBeenCalledTimes(1)

    await router.push('/')
    await flushPromises()
    expect(wrapper.text()).toContain('目录页')

    clock.advance(5_000)
    await router.push('/article/1')
    await flushPromises()
    expect(loaderSpy).toHaveBeenCalledTimes(2)
    expect(wrapper.text()).toContain('文章 1')
  })
})
