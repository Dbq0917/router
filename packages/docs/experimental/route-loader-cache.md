# Route Loader Cache

::: warning Experimental
This API is experimental and might have breaking changes.
:::

`defineCachedBasicLoader()` archives loader results **by route parameters** and
serves the archive first when the same route is entered again. It combines a
bounded in-memory LRU with an optional `Storage` layer (default
`localStorage`), a versioned codec with legacy migration and checksum
verification, TTL/fingerprint freshness checks, and a generation guard so a load
superseded by a later navigation never writes the archive.

This removes the cold start when going back to an article you already opened:
the cached content is rendered immediately, and the loader is only called
again when the archive is too old, its content fingerprint no longer matches,
or an explicit reload is requested.

## Cached loader entry

Use `defineCachedBasicLoader` exactly like [`defineBasicLoader`](../data-loaders/defining-loaders.md)
and pass cache options:

```ts [pages/article/[id].ts]
import { defineCachedBasicLoader } from 'vue-router/experimental'

export const useArticle = defineCachedBasicLoader(
  // route name is optional; the cache key always includes the normalized params
  'article',
  async route => {
    const response = await fetch(`/api/articles/${route.params.id}`)
    return (await response.json()) as Article
  },
  {
    // revalidate entries older than 60 seconds
    ttl: 60_000,
    // the editor may have published a new revision on another machine;
    // the list page knows the current updated marker
    revision: route => String(route.meta.articleRevision ?? ''),
  }
)
```

The returned composable is the same data loader composable as
`defineBasicLoader`: use `data`, `error`, `isLoading` and `reload()` in the
component, and register it in the route `meta.loaders` as usual so the
navigation guard awaits it.

Re-entering `/article/42` reuses the archive keyed by the normalized params
(`route:article:{"id":"42"}`). A different `id` is a different archive; query
parameters are excluded from the key unless you provide a custom `cacheKey`.

## Standalone cache

The cache is framework-agnostic and can be used directly:

```ts
import { createRouteLoaderCache } from 'vue-router/experimental'

const cache = createRouteLoaderCache<Article>({
  storage: localStorage, // pass null to keep the cache memory-only
  maxEntries: 20, // in-memory LRU capacity
  maxStoredEntries: 50, // persisted slots kept per prefix
  ttl: 60_000,
})

// synchronous read for instant first paint (may return a stale entry)
const cached = cache.peek('route:article:{"id":"42"}')

// cache-through load: fresh archive => no loader call
const {
  data,
  source,
  cached: isCached,
} = await cache.load(
  'route:article:{"id":"42"}',
  ({ signal }) => fetchArticle('42', { signal }),
  { revision: currentRevision }
)
```

`load()` returns `source` (`memory`, `storage` or `network`) and `committed`.
When two loads for the same key overlap, only the latest one is allowed to
commit; the older result resolves with `committed: false` and never overwrites
the newer archive.

## Archives on disk

Persisted entries are JSON envelopes produced by the versioned codec in
`route-cache/codec.ts`:

- Each envelope has a `version` and a FNV-1a checksum covering the key,
  timestamp, fingerprint and data. Truncated or tampered entries fail
  decoding and are removed from storage; the route then refetches instead of
  rendering half-parsed paragraphs.
- Version `1` archives (field names `routeKey`, `storedAt`, `tag`, `value`,
  `checksum`, and the old article fields `headline`/`paragraphs`) are migrated
  to the current `key`/`savedAt`/`revision`/`data` shape and to
  `title`/`body` when read. Unknown future versions are rejected rather than
  guessed.
- All storage access is wrapped: quota errors free the oldest slots and retry
  once, and persistent storage failures degrade to the in-memory LRU without
  throwing into the UI.

## Options

| Option             | Default                       | Description                                                      |
| ------------------ | ----------------------------- | ---------------------------------------------------------------- |
| `storage`          | `localStorage` when available | `Storage` implementation, or `null` to disable persistence       |
| `keyPrefix`        | `'vue-router:route-cache:'`   | Prefix for storage keys                                          |
| `maxEntries`       | `20`                          | Maximum in-memory LRU entries                                    |
| `maxStoredEntries` | `50`                          | Maximum persisted slots pruned oldest-first                      |
| `ttl`              | `60_000`                      | Freshness lifetime in ms; `Infinity` disables age expiry         |
| `now`              | `() => Date.now()`            | Clock for timestamps and TTL checks (tests)                      |
| `codec`            | built-in versioned codec      | Custom archive codec                                             |
| `onEvent`          | —                             | Hook for `hit`, `write`, `rehydrate`, `evict` and `error` events |

The cache also exposes `peek(key)`, `isFresh(entry, options)`,
`invalidate(key)`, `clear()`, `keys()`, `size` and `subscribe(listener)`.

::: warning
The checksum detects corruption and accidental edits; it is not a security
boundary. Data stored in `localStorage` is shared across tabs of the same
origin and is only as private as the storage itself.
:::
