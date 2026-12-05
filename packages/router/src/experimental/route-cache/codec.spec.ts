import { describe, expect, it } from 'vitest'
import {
  ROUTE_ARCHIVE_VERSION,
  RouteArchiveCodecError,
  createRouteArchiveCodec,
  decodeRouteArchive,
  encodeLegacyRouteArchive,
  encodeRouteArchive,
  routeArchiveChecksum,
  type RouteArchiveEntry,
} from './codec'

interface ArticleSnapshot {
  id: string
  title: string
  body: string[]
}

const article: ArticleSnapshot = {
  id: 'article-42',
  title: '秋天的第一杯奶茶',
  body: ['第一段：天气转凉。', '第二段：读者翻到这里。'],
}

const entry: RouteArchiveEntry<ArticleSnapshot> = {
  key: 'route:article:{"id":"42"}',
  data: article,
  savedAt: 1_700_000_000_000,
  revision: 'rev-7',
}

function expectCodecError(
  raw: string,
  code: RouteArchiveCodecError['code']
): RouteArchiveCodecError {
  try {
    decodeRouteArchive(raw)
    throw new Error(`expected decode to fail with ${code}`)
  } catch (error) {
    expect(error).toBeInstanceOf(RouteArchiveCodecError)
    const codecError = error as RouteArchiveCodecError
    expect(codecError.code).toBe(code)
    return codecError
  }
}

describe('route archive codec', () => {
  it('round-trips the current envelope with all fields', () => {
    const raw = encodeRouteArchive(entry)
    const decoded = decodeRouteArchive<ArticleSnapshot>(raw)
    expect(decoded).toEqual(entry)
    expect(raw).toContain(`"version":${ROUTE_ARCHIVE_VERSION}`)
    expect(raw).toContain('"sum":')
  })

  it('omits the revision field when absent', () => {
    const raw = encodeRouteArchive({ key: 'k', data: { ok: true }, savedAt: 1 })
    expect(raw).not.toContain('revision')
    expect(decodeRouteArchive(raw)).toEqual({
      key: 'k',
      data: { ok: true },
      savedAt: 1,
    })
  })

  it('is independent of JSON key order when verifying checksums', () => {
    const raw = encodeRouteArchive(entry)
    const parsed = JSON.parse(raw) as Record<string, unknown>
    const reordered = JSON.stringify({
      sum: parsed.sum,
      data: parsed.data,
      savedAt: parsed.savedAt,
      key: parsed.key,
      version: parsed.version,
      format: parsed.format,
      revision: parsed.revision,
    })
    expect(decodeRouteArchive<ArticleSnapshot>(reordered).data).toEqual(article)
  })

  it('produces a stable checksum for the same canonical content', () => {
    expect(routeArchiveChecksum('abc')).toBe(routeArchiveChecksum('abc'))
    expect(routeArchiveChecksum('abc')).not.toBe(routeArchiveChecksum('abd'))
  })

  it('rejects truncated JSON as invalid-json without returning partial data', () => {
    const raw = encodeRouteArchive(entry)
    const truncated = raw.slice(0, Math.floor(raw.length * 0.55))
    const error = expectCodecError(truncated, 'invalid-json')
    expect(error.message).toMatch(/JSON/)
  })

  it('rejects a cut-off paragraph array as invalid-json', () => {
    const halfWritten =
      '{"format":"vue-router:route-loader-archive","version":2,"key":"k","savedAt":1,' +
      '"data":{"id":"a","title":"旧稿","body":["第一段","第二段被截断'
    expectCodecError(halfWritten, 'invalid-json')
  })

  it('rejects tampered content whose checksum no longer matches', () => {
    const raw = encodeRouteArchive(entry)
    const parsed = JSON.parse(raw) as { data: ArticleSnapshot; sum: string }
    parsed.data.title = '编辑在另一台机器改的标题'
    const tampered = JSON.stringify(parsed)
    expectCodecError(tampered, 'checksum-mismatch')
  })

  it('rejects a missing or wrong checksum', () => {
    const raw = encodeRouteArchive(entry).replace(
      /"sum":"[0-9a-f]+"/,
      '"sum":"deadbeef"'
    )
    expectCodecError(raw, 'checksum-mismatch')
    expectCodecError(
      JSON.stringify({
        format: 'x',
        version: 2,
        key: 'k',
        savedAt: 1,
        data: {},
      }),
      'invalid-envelope'
    )
  })

  it('rejects envelopes that are not objects or lack key/timestamp/data', () => {
    expectCodecError('[1,2,3]', 'invalid-envelope')
    expectCodecError('"just a string"', 'invalid-envelope')
    expectCodecError(
      JSON.stringify({ version: 2, savedAt: 1, data: {} }),
      'invalid-envelope'
    )
    expectCodecError(
      JSON.stringify({ version: 2, key: 'k', data: {} }),
      'invalid-envelope'
    )
    expectCodecError(
      JSON.stringify({ version: 2, key: 'k', savedAt: 'now', data: {} }),
      'invalid-envelope'
    )
  })

  it('rejects unknown future versions instead of guessing', () => {
    const future = JSON.stringify({
      format: 'vue-router:route-loader-archive',
      version: 99,
      key: 'k',
      savedAt: 1,
      data: {},
      sum: '00000000',
    })
    expectCodecError(future, 'unsupported-version')
  })

  it('migrates a legacy v1 envelope with renamed fields and article schema', () => {
    const legacyArticle = {
      id: 'article-42',
      headline: '升级前的标题',
      paragraphs: ['旧第一段', '旧第二段'],
    }
    const legacyRaw = encodeLegacyRouteArchive({
      key: 'route:article:{"id":"42"}',
      data: legacyArticle,
      savedAt: 1_600_000_000_000,
      revision: 'old-tag',
    })
    expect(legacyRaw).toContain('"version":1')
    expect(legacyRaw).toContain('routeKey')
    expect(legacyRaw).toContain('paragraphs')

    const decoded = decodeRouteArchive<{
      id: string
      title: string
      body: string[]
    }>(legacyRaw)
    expect(decoded).toEqual({
      key: 'route:article:{"id":"42"}',
      savedAt: 1_600_000_000_000,
      revision: 'old-tag',
      data: {
        id: 'article-42',
        title: '升级前的标题',
        body: ['旧第一段', '旧第二段'],
      },
    })
  })

  it('does not migrate generic payloads that lack legacy article fields', () => {
    const legacyRaw = encodeLegacyRouteArchive({
      key: 'k',
      data: { count: 3, nested: { value: true } },
      savedAt: 1,
    })
    expect(decodeRouteArchive(legacyRaw).data).toEqual({
      count: 3,
      nested: { value: true },
    })
  })

  it('rejects a tampered legacy archive before migration', () => {
    const legacyRaw = encodeLegacyRouteArchive({
      key: 'k',
      data: { headline: 't', paragraphs: ['p'] },
      savedAt: 1,
    })
    const parsed = JSON.parse(legacyRaw) as { value: { paragraphs: string[] } }
    parsed.value.paragraphs.push('被塞进来的半截')
    expectCodecError(JSON.stringify(parsed), 'checksum-mismatch')
  })

  it('applies data validation and rejects incomplete paragraph payloads', () => {
    const isValidArticle = (data: unknown): data is ArticleSnapshot =>
      typeof data === 'object' &&
      data !== null &&
      typeof (data as ArticleSnapshot).title === 'string' &&
      Array.isArray((data as ArticleSnapshot).body) &&
      (data as ArticleSnapshot).body.every(
        paragraph => typeof paragraph === 'string'
      )

    const validRaw = encodeRouteArchive(entry)
    expect(
      decodeRouteArchive<ArticleSnapshot>(validRaw, {
        validateData: isValidArticle,
      }).data
    ).toEqual(article)

    const brokenRaw = encodeRouteArchive({
      key: 'k',
      savedAt: 1,
      data: { id: 'a', title: '坏稿', body: ['完整段', 42] },
    })
    expect(() =>
      decodeRouteArchive(brokenRaw, { validateData: isValidArticle })
    ).toThrowError(RouteArchiveCodecError)
    try {
      decodeRouteArchive(brokenRaw, { validateData: isValidArticle })
      throw new Error('expected validation failure')
    } catch (error) {
      expect(error).toBeInstanceOf(RouteArchiveCodecError)
      expect((error as RouteArchiveCodecError).code).toBe('invalid-data')
    }

    const missingBodyRaw = encodeRouteArchive({
      key: 'k',
      savedAt: 1,
      data: { id: 'a', title: '坏稿' },
    })
    expect(() =>
      decodeRouteArchive(missingBodyRaw, { validateData: isValidArticle })
    ).toThrowError(RouteArchiveCodecError)
  })

  it('wraps non-serializable data in a codec error', () => {
    const cyclic: Record<string, unknown> = { title: 'cycle' }
    cyclic.self = cyclic
    expect(() =>
      encodeRouteArchive({ key: 'k', data: cyclic, savedAt: 1 })
    ).toThrowError(RouteArchiveCodecError)
  })

  it('exposes a reusable codec bundle', () => {
    const codec = createRouteArchiveCodec<ArticleSnapshot>()
    const raw = codec.encode(entry)
    expect(codec.decode(raw)).toEqual(entry)
  })
})
