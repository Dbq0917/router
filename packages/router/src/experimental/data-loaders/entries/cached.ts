import type {
  DefineLoaderFn,
  DefineDataLoaderOptionsBase_LaxData,
} from '../createDataLoader'
import { createDataLoader } from '../createDataLoader'
import { ABORT_CONTROLLER_KEY, INITIAL_DATA_KEY } from '../symbols'
import type { ErrorDefault } from '../types-config'
import type {
  DataLoaderContext,
  DataLoaderBasicEntry,
  DefineDataLoaderOptions_DefinedData,
  DefineDataLoaderOptions_LaxData,
  UseDataLoaderBasic_DefinedData,
  UseDataLoaderBasic_LaxData,
} from '../defineLoader'
import {
  createRouteLoaderCache,
  type CreateRouteLoaderCacheOptions,
  type RouteLoaderCache,
} from '../../route-cache'
import type {
  RouteMap,
  RouteLocationNormalizedLoaded,
} from '../../../typed-routes'

/**
 * Options of {@link defineCachedBasicLoader}. They extend the basic loader
 * options with the route-param archive cache configuration.
 *
 * @typeParam Data - loader result type
 * @typeParam Route - normalized route location passed to the loader
 */
export interface DefineCachedLoaderOptions<
  Data = unknown,
  Route extends RouteLocationNormalizedLoaded = RouteLocationNormalizedLoaded,
> extends DefineDataLoaderOptions_LaxData {
  /**
   * SSR state key. When present, server-rendered initial data is consumed
   * before any cache read, matching {@link defineBasicLoader}.
   */
  key?: string
  /**
   * Shared cache instance, or options used to create one per loader. Pass the
   * same instance to several loaders or pages to share one bounded archive.
   * When omitted, a new cache with default settings is created.
   */
  cache?: RouteLoaderCache<Data> | CreateRouteLoaderCacheOptions<Data>
  /**
   * Freshness lifetime in milliseconds for archived entries. Overrides the
   * cache-wide default for this loader.
   */
  ttl?: number
  /**
   * Returns the current content fingerprint (revision/etag/updated marker)
   * for the route. When it differs from the archived fingerprint, the loader
   * refetches even if the entry is young.
   */
  revision?: (to: Route) => string | number | null | undefined
  /**
   * Custom cache key. Defaults to the normalized route name plus params.
   */
  cacheKey?: (to: Route) => string
}

/**
 * Creates a basic data loader whose results are archived by route params in a
 * {@link RouteLoaderCache}: re-entering the same route serves the archive
 * immediately, entries older than `ttl` or with a mismatched `revision` are
 * refetched, superseded loads never write, and the cache is bounded and
 * storage-failure safe.
 *
 * @param name - name of the route
 * @param loader - function that returns the article/route data
 * @param options - cache and loader options
 */
export function defineCachedBasicLoader<Name extends keyof RouteMap, Data>(
  name: Name,
  loader: DefineLoaderFn<
    Data,
    DataLoaderContext,
    RouteLocationNormalizedLoaded<Name>
  >,
  options?: DefineCachedLoaderOptions<
    Data,
    RouteLocationNormalizedLoaded<Name>
  > &
    DefineDataLoaderOptions_DefinedData
): UseDataLoaderBasic_DefinedData<Data>

/**
 * Creates a cached basic data loader where `data` can be `undefined`
 * (e.g. with `lazy: true`).
 */
export function defineCachedBasicLoader<Name extends keyof RouteMap, Data>(
  name: Name,
  loader: DefineLoaderFn<
    Data,
    DataLoaderContext,
    RouteLocationNormalizedLoaded<Name>
  >,
  options: DefineCachedLoaderOptions<
    Data,
    RouteLocationNormalizedLoaded<Name>
  > &
    DefineDataLoaderOptions_LaxData
): UseDataLoaderBasic_LaxData<Data>

/**
 * Creates a cached basic data loader without a route name.
 */
export function defineCachedBasicLoader<Data>(
  loader: DefineLoaderFn<
    Data,
    DataLoaderContext,
    RouteLocationNormalizedLoaded
  >,
  options?: DefineCachedLoaderOptions<Data> &
    DefineDataLoaderOptions_DefinedData
): UseDataLoaderBasic_DefinedData<Data>

/**
 * Creates a cached basic data loader without a route name and with possibly
 * undefined data.
 */
export function defineCachedBasicLoader<Data>(
  loader: DefineLoaderFn<
    Data,
    DataLoaderContext,
    RouteLocationNormalizedLoaded
  >,
  options: DefineCachedLoaderOptions<Data> & DefineDataLoaderOptions_LaxData
): UseDataLoaderBasic_LaxData<Data>

export function defineCachedBasicLoader<Data>(
  nameOrLoader:
    | keyof RouteMap
    | DefineLoaderFn<Data, DataLoaderContext, RouteLocationNormalizedLoaded>,
  loaderOrOptions?:
    | DefineCachedLoaderOptions<Data>
    | DefineDataLoaderOptionsBase_LaxData
    | DefineLoaderFn<Data, DataLoaderContext, RouteLocationNormalizedLoaded>,
  maybeOptions?:
    | DefineCachedLoaderOptions<Data>
    | DefineDataLoaderOptionsBase_LaxData
): UseDataLoaderBasic_LaxData<Data> | UseDataLoaderBasic_DefinedData<Data> {
  const loader = (
    typeof nameOrLoader === 'function' ? nameOrLoader : loaderOrOptions
  ) as DefineLoaderFn<Data, DataLoaderContext, RouteLocationNormalizedLoaded>
  const options = (
    typeof loaderOrOptions === 'object' ? loaderOrOptions : maybeOptions
  ) as DefineCachedLoaderOptions<Data> | undefined
  const resolvedOptions: DefineCachedLoaderOptions<Data> = options ?? {}

  const cache: RouteLoaderCache<Data> = isRouteLoaderCache(
    resolvedOptions.cache
  )
    ? resolvedOptions.cache
    : createRouteLoaderCache<Data>(resolvedOptions.cache ?? {})

  return createDataLoader<Data, DataLoaderBasicEntry<Data, ErrorDefault>>(
    resolvedOptions as DefineDataLoaderOptionsBase_LaxData & { key?: unknown },
    {
      initial(_entry, to, router) {
        // Keep SSR hydration parity with defineBasicLoader.
        const initialData = router[INITIAL_DATA_KEY]
        const key = resolvedOptions.key
        let data: Data | undefined
        if (key && initialData && key in initialData) {
          data = initialData[key] as Data
          delete initialData[key]
        }
        return data
      },
      fetch: (_entry, to, _router, reload) => {
        const cacheKey = resolvedOptions.cacheKey
          ? resolvedOptions.cacheKey(to)
          : cache.keyFor(to)
        const revisionValue = resolvedOptions.revision?.(to)
        const navigationSignal = to.meta[ABORT_CONTROLLER_KEY]?.signal
        return cache
          .load(
            cacheKey,
            ({ signal }) =>
              loader(to, {
                signal: navigationSignal ?? signal,
              }),
            {
              ttl: resolvedOptions.ttl,
              revision:
                revisionValue === undefined || revisionValue === null
                  ? undefined
                  : String(revisionValue),
              force: reload,
              signal: navigationSignal,
            }
          )
          .then(result => result.data)
      },
    }
  ) as UseDataLoaderBasic_LaxData<Data> | UseDataLoaderBasic_DefinedData<Data>
}

function isRouteLoaderCache<Data>(
  value:
    | RouteLoaderCache<Data>
    | CreateRouteLoaderCacheOptions<Data>
    | undefined
): value is RouteLoaderCache<Data> {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as RouteLoaderCache<Data>).load === 'function' &&
    typeof (value as RouteLoaderCache<Data>).peek === 'function'
  )
}

// Re-export the cache contract so the loader entry and its archive layers are
// reachable from one import site.
export {
  createRouteLoaderCache,
  routeCacheKey,
  routeLocationCacheKey,
  RouteArchiveCodecError,
  encodeRouteArchive,
  decodeRouteArchive,
  type RouteLoaderCache,
  type RouteCacheEvent,
  type RouteCacheLoadResult,
  type CreateRouteLoaderCacheOptions,
  type RouteArchiveEntry,
} from '../../route-cache'
