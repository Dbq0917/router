# Pending Navigation

::: warning Experimental
This API is experimental and might have breaking changes.
:::

`setupPendingNavigation()` persists the target of a navigation while its guards are still pending, so it can be resumed if the page is reloaded before the navigation completes — for example while a guard is awaiting a fetch. Without it, only the last confirmed location survives a reload and the pending target is lost.

## Setup

Set it up right after creating the router and call `resume()` when the app starts:

```ts [main.ts]
import { createApp } from 'vue'
import { setupPendingNavigation } from 'vue-router/experimental'
import App from './App.vue'
import { router } from './router'

const pendingNavigation = setupPendingNavigation(router)

const app = createApp(App)
app.use(router)
app.mount('#app')

// resumes at most once, after the initial navigation
pendingNavigation.resume()
```

While a navigation is in flight, its target is written to `sessionStorage`. Once the navigation settles — completed, aborted, cancelled, or duplicated — the entry is removed again, so normal navigations leave nothing behind. If the page is reloaded while a guard is still pending, `resume()` picks the entry up and navigates to it with `router.replace()`, avoiding an extra history entry.

## Guarantees

- **At most once**: an entry is consumed when read, and concurrent or repeated `resume()` calls share a single navigation.
- **Newer wins**: a new navigation supersedes an interrupted one; the stored target is overwritten, never stacked.
- **Nothing stale**: entries older than `maxAge` (30s by default) or whose content was modified are discarded instead of resumed.
- **Grouped by section**: entries are stored per first path segment (`/app/users` and `/app/settings` share one slot), and only the newest entry is resumed.

## Options

```ts
const pendingNavigation = setupPendingNavigation(router, {
  // storage used to persist pending navigations,
  // defaults to sessionStorage, pass null to disable
  storage: sessionStorage,
  // prefix of the storage keys
  keyPrefix: 'vue-router:pending:',
  // entries older than this (ms) are not resumed
  maxAge: 30_000,
})
```

The returned context exposes:

- `resume(): Promise<boolean>` — resolves to `true` if a pending navigation was found and triggered again. Waits for the initial navigation and does nothing if the current location is already the pending target.
- `stop(): void` — removes the router hooks.

The underlying storage is also exposed as `createPendingNavigationStorage(options)` for custom integrations and testing.

::: warning
The integrity checksum only detects corrupted or manually edited entries, it is not a security feature. Note that `sessionStorage` is per tab: pending navigations are not shared across tabs.
:::
