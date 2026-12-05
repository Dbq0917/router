/**
 * Versioned codec for route-loader archives persisted by
 * {@link createRouteLoaderCache}.
 *
 * Every archive is a JSON envelope carrying a format version and an integrity
 * checksum. When the on-disk structure is renamed in a newer release,
 * {@link decodeRouteArchive} migrates the previous shape before handing the
 * entry to the caller. Payloads that are truncated, tampered with, or encoded
 * with an unknown version fail with {@link RouteArchiveCodecError} so callers
 * never receive a half-parsed result.
 */

/**
 * Format identifier stored in every archive envelope.
 */
export const ROUTE_ARCHIVE_FORMAT = 'vue-router:route-loader-archive'

/**
 * Current archive format version. Bump it when the envelope shape changes and
 * extend {@link migrateLegacyEnvelope} with the previous version migration.
 */
export const ROUTE_ARCHIVE_VERSION = 2

/**
 * First shipped archive version. It used the field names `routeKey`,
 * `storedAt`, `tag`, `value` and `checksum`; version 2 renamed them to
 * `key`, `savedAt`, `revision`, `data` and `sum`.
 */
export const ROUTE_ARCHIVE_LEGACY_VERSION = 1

/**
 * Reason why an archive could not be decoded.
 */
export type RouteArchiveCodecErrorCode =
  | 'invalid-json'
  | 'invalid-envelope'
  | 'checksum-mismatch'
  | 'unsupported-version'
  | 'invalid-data'

/**
 * Error thrown when a persisted route archive cannot be decoded safely.
 * Callers (the cache) treat every such error as a cache miss and remove the
 * offending archive instead of surfacing partial data.
 */
export class RouteArchiveCodecError extends Error {
  readonly code: RouteArchiveCodecErrorCode
  readonly archiveKey?: string

  constructor(
    code: RouteArchiveCodecErrorCode,
    message: string,
    options?: { key?: string; cause?: unknown }
  ) {
    super(
      message,
      options?.cause === undefined ? undefined : { cause: options.cause }
    )
    this.name = 'RouteArchiveCodecError'
    this.code = code
    if (options?.key !== undefined) this.archiveKey = options.key
  }
}

/**
 * One archived loader result. The entry is the unit stored in memory and on
 * disk.
 *
 * @typeParam T - loader result type
 */
export interface RouteArchiveEntry<T = unknown> {
  /**
   * Normalized route-param key the result is archived under.
   */
  key: string
  /**
   * Loader result. It must be JSON-serializable when persistence is enabled.
   */
  data: T
  /**
   * Epoch milliseconds at which the entry was written. Used by the TTL check.
   */
  savedAt: number
  /**
   * Optional content fingerprint (revision, etag, version). An entry whose
   * fingerprint does not match the current one is considered stale.
   */
  revision?: string
}

/**
 * Options of {@link decodeRouteArchive}.
 */
export interface DecodeRouteArchiveOptions<T = unknown> {
  /**
   * Optional semantic validation of the decoded (and migrated) data. Return
   * `false` or throw to reject the archive with `invalid-data`.
   */
  validateData?: (data: unknown) => data is T | boolean
}

interface RouteArchiveEnvelopeV2 {
  format: typeof ROUTE_ARCHIVE_FORMAT
  version: typeof ROUTE_ARCHIVE_VERSION
  key: unknown
  savedAt: unknown
  revision?: unknown
  data: unknown
  sum: unknown
}

/**
 * Legacy version 1 envelope. Field names were renamed in version 2.
 */
interface RouteArchiveEnvelopeV1 {
  format?: unknown
  version: typeof ROUTE_ARCHIVE_LEGACY_VERSION
  routeKey: unknown
  storedAt: unknown
  tag?: unknown
  value: unknown
  checksum: unknown
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Deterministic FNV-1a (32-bit) checksum rendered as hex. It is not a
 * cryptographic hash; its job is to detect truncation and accidental or
 * deliberate corruption of an archive.
 */
export function routeArchiveChecksum(input: string): string {
  let hash = 0x811c9dc5
  for (let index = 0; index < input.length; index++) {
    hash ^= input.charCodeAt(index)
    hash = Math.imul(hash, 0x01000193)
  }
  return (hash >>> 0).toString(16).padStart(8, '0')
}

/**
 * Stable JSON serialization with object keys sorted recursively, so checksums
 * are independent of the key order produced by `JSON.parse`.
 */
function canonicalJson(value: unknown): string {
  return JSON.stringify(canonicalize(value))
}

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize)
  if (isRecord(value)) {
    const sorted: Record<string, unknown> = {}
    for (const key of Object.keys(value).sort()) {
      sorted[key] = canonicalize(value[key])
    }
    return sorted
  }
  return value
}

function checksumOf(value: unknown): string {
  return routeArchiveChecksum(canonicalJson(value))
}

/**
 * Migrates the legacy article snapshot shape shipped by version 1 archives.
 * The content fields were renamed together with the envelope:
 * `headline` → `title` and `paragraphs` → `body`. The migration is duck-typed
 * so generic loader payloads are left untouched.
 */
function migrateLegacyData(data: unknown): unknown {
  if (!isRecord(data)) return data
  const migrated: Record<string, unknown> = { ...data }
  if (typeof migrated.headline === 'string' && migrated.title === undefined) {
    migrated.title = migrated.headline
    delete migrated.headline
  }
  if (Array.isArray(migrated.paragraphs) && migrated.body === undefined) {
    migrated.body = migrated.paragraphs
    delete migrated.paragraphs
  }
  return migrated
}

function assertValidEntryShape(
  key: unknown,
  savedAt: unknown
): { key: string; savedAt: number } {
  if (typeof key !== 'string' || key.length === 0) {
    throw new RouteArchiveCodecError(
      'invalid-envelope',
      'Route archive is missing a valid key'
    )
  }
  if (typeof savedAt !== 'number' || !Number.isFinite(savedAt)) {
    throw new RouteArchiveCodecError(
      'invalid-envelope',
      'Route archive is missing a valid timestamp'
    )
  }
  return { key, savedAt }
}

function runDataValidation<T>(
  data: unknown,
  options: DecodeRouteArchiveOptions<T>,
  key: string
): void {
  if (!options.validateData) return
  let valid: boolean
  try {
    valid = options.validateData(data)
  } catch (cause) {
    throw new RouteArchiveCodecError(
      'invalid-data',
      'Route archive data failed validation',
      {
        key,
        cause,
      }
    )
  }
  if (valid !== true) {
    throw new RouteArchiveCodecError(
      'invalid-data',
      'Route archive data is incomplete or invalid',
      {
        key,
      }
    )
  }
}

/**
 * Encodes an entry into the current versioned archive format.
 *
 * @param entry - entry to serialize
 * @returns the archive string to persist
 * @throws {@link RouteArchiveCodecError} when the data cannot be serialized
 */
export function encodeRouteArchive<T>(entry: RouteArchiveEntry<T>): string {
  const signed: RouteArchiveEnvelopeV2 = {
    format: ROUTE_ARCHIVE_FORMAT,
    version: ROUTE_ARCHIVE_VERSION,
    key: entry.key,
    savedAt: entry.savedAt,
    ...(entry.revision !== undefined ? { revision: entry.revision } : {}),
    data: entry.data,
    sum: '',
  }
  try {
    const sum = checksumOf({ ...signed, sum: undefined })
    return JSON.stringify({ ...signed, sum })
  } catch (cause) {
    throw new RouteArchiveCodecError(
      'invalid-envelope',
      'Route archive data is not JSON-serializable',
      {
        key: entry.key,
        cause,
      }
    )
  }
}

/**
 * Encodes an entry using the legacy version 1 envelope. This exists to craft
 * and verify compatibility with archives written by older releases.
 *
 * @param entry - entry to serialize in the old shape
 * @returns the legacy archive string
 */
export function encodeLegacyRouteArchive<T>(
  entry: RouteArchiveEntry<T>
): string {
  const signed: RouteArchiveEnvelopeV1 = {
    version: ROUTE_ARCHIVE_LEGACY_VERSION,
    routeKey: entry.key,
    storedAt: entry.savedAt,
    ...(entry.revision !== undefined ? { tag: entry.revision } : {}),
    value: entry.data,
    checksum: '',
  }
  const checksum = checksumOf({ ...signed, checksum: undefined })
  return JSON.stringify({ ...signed, checksum })
}

/**
 * Decodes a versioned archive string, verifying its checksum and migrating
 * legacy versions.
 *
 * @param raw - archive string read from storage
 * @param options - optional data validation
 * @returns the decoded entry in the current shape
 * @throws {@link RouteArchiveCodecError} when the archive is unreadable,
 *   corrupt, tampered, or from an unsupported version
 */
export function decodeRouteArchive<T = unknown>(
  raw: string,
  options: DecodeRouteArchiveOptions<T> = {}
): RouteArchiveEntry<T> {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch (cause) {
    throw new RouteArchiveCodecError(
      'invalid-json',
      'Route archive is not valid JSON',
      { cause }
    )
  }
  if (!isRecord(parsed)) {
    throw new RouteArchiveCodecError(
      'invalid-envelope',
      'Route archive envelope must be a JSON object'
    )
  }

  const version = parsed.version
  if (version === ROUTE_ARCHIVE_VERSION)
    return decodeCurrentEnvelope<T>(parsed, options)
  if (version === ROUTE_ARCHIVE_LEGACY_VERSION)
    return decodeLegacyEnvelope<T>(parsed, options)
  throw new RouteArchiveCodecError(
    'unsupported-version',
    `Unsupported route archive version: ${JSON.stringify(version)}`
  )
}

function decodeCurrentEnvelope<T>(
  envelope: Record<string, unknown>,
  options: DecodeRouteArchiveOptions<T>
): RouteArchiveEntry<T> {
  const sum = envelope.sum
  if (typeof sum !== 'string') {
    throw new RouteArchiveCodecError(
      'invalid-envelope',
      'Current route archive is missing its checksum'
    )
  }
  const signed: Record<string, unknown> = { ...envelope }
  delete signed.sum
  if (checksumOf(signed) !== sum) {
    throw new RouteArchiveCodecError(
      'checksum-mismatch',
      'Route archive checksum mismatch'
    )
  }

  const { key, savedAt } = assertValidEntryShape(envelope.key, envelope.savedAt)
  if (!('data' in envelope)) {
    throw new RouteArchiveCodecError(
      'invalid-envelope',
      'Route archive is missing its data'
    )
  }
  runDataValidation<T>(envelope.data, options, key)

  const entry: RouteArchiveEntry<T> = {
    key,
    savedAt,
    data: envelope.data as T,
  }
  if (typeof envelope.revision === 'string') entry.revision = envelope.revision
  return entry
}

function decodeLegacyEnvelope<T>(
  envelope: Record<string, unknown>,
  options: DecodeRouteArchiveOptions<T>
): RouteArchiveEntry<T> {
  const checksum = envelope.checksum
  if (typeof checksum !== 'string') {
    throw new RouteArchiveCodecError(
      'invalid-envelope',
      'Legacy route archive is missing its checksum'
    )
  }
  const signed: RouteArchiveEnvelopeV1 = {
    format: envelope.format,
    version: ROUTE_ARCHIVE_LEGACY_VERSION,
    routeKey: envelope.routeKey,
    storedAt: envelope.storedAt,
    tag: envelope.tag,
    value: envelope.value,
    checksum: '',
  }
  if (checksumOf({ ...signed, checksum: undefined }) !== checksum) {
    throw new RouteArchiveCodecError(
      'checksum-mismatch',
      'Legacy route archive checksum mismatch; the old entry is corrupt or tampered'
    )
  }

  const { key, savedAt } = assertValidEntryShape(
    envelope.routeKey,
    envelope.storedAt
  )
  const data = migrateLegacyData(envelope.value)
  runDataValidation<T>(data, options, key)

  const entry: RouteArchiveEntry<T> = {
    key,
    savedAt,
    data: data as T,
  }
  if (typeof envelope.tag === 'string') entry.revision = envelope.tag
  return entry
}

/**
 * A reusable codec bundle implementing the {@link RouteArchiveCodec} contract.
 * Most callers can use the standalone {@link encodeRouteArchive} and
 * {@link decodeRouteArchive} functions directly.
 */
export interface RouteArchiveCodec<T = unknown> {
  encode(entry: RouteArchiveEntry<T>): string
  decode(raw: string): RouteArchiveEntry<T>
}

/**
 * Creates a codec with optional data validation applied on decode.
 *
 * @param options - optional `validateData` hook
 */
export function createRouteArchiveCodec<T = unknown>(
  options: {
    validateData?: DecodeRouteArchiveOptions<T>['validateData']
  } = {}
): RouteArchiveCodec<T> {
  return {
    encode: encodeRouteArchive<T>,
    decode: raw =>
      decodeRouteArchive<T>(raw, { validateData: options.validateData }),
  }
}
