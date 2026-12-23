import test from 'node:test'
import assert from 'node:assert/strict'
import {
  createTimeSource,
  OfficialTimeError,
  parseBodyTime,
  parseHttpDateHeader,
  parseRemoteTime,
  parseTimeValue,
} from '../lib/official-time.js'

function makeResponse({ body = '', date = null, contentType = 'text/html', ok = true, status = 200 } = {}) {
  const headers = new Headers()
  if (date !== null) headers.set('date', date)
  if (contentType !== null) headers.set('content-type', contentType)
  return {
    ok,
    status,
    headers,
    text: async () => body,
    body: { cancel: async () => {} },
  }
}

function makeConfig(overrides = {}) {
  return {
    timeSource: 'official',
    officialTimeUrls: ['https://time.example.test/'],
    officialTimeoutMs: 3000,
    cacheTtlMs: 600000,
    fallbackMode: 'strict',
    ...overrides,
  }
}

function makeDeps(fetchImpl, { deviceNow = 123, mono = 1000 } = {}) {
  const state = { mono }
  const warnings = []
  return {
    state,
    warnings,
    deps: {
      fetch: fetchImpl,
      now: () => deviceNow,
      monoNow: () => state.mono,
      logger: { info() {}, warn(message) { warnings.push(message) } },
    },
  }
}

test('parseTimeValue accepts epoch seconds, milliseconds, microseconds, nanoseconds and date strings', () => {
  assert.equal(parseTimeValue(1798039800), 1798039800000)
  assert.equal(parseTimeValue('1798039800000'), 1798039800000)
  assert.equal(parseTimeValue(1798039800000000), 1798039800000)
  assert.equal(parseTimeValue(1798039800000000000), 1798039800000)
  assert.equal(parseTimeValue('2026-12-23T15:30:00Z'), Date.UTC(2026, 11, 23, 15, 30, 0))
  assert.equal(parseTimeValue('not a time'), null)
})

test('parseRemoteTime reads JSON timestamp shapes, plain text and the HTTP Date header', () => {
  const expected = Date.UTC(2026, 11, 23, 15, 30, 0)
  assert.equal(parseBodyTime('{"timestamp":1798039800}'), expected)
  assert.equal(parseBodyTime('{"data":{"t":1798039800000}}'), expected)
  assert.equal(parseBodyTime('{"now":"2026-12-23T15:30:00Z"}'), expected)
  assert.equal(parseBodyTime('2026-12-23T15:30:00Z'), expected)
  assert.equal(parseBodyTime('<html><body>not a time</body></html>'), null)
  assert.equal(parseHttpDateHeader('Wed, 23 Dec 2026 15:30:00 GMT'), expected)
  assert.equal(parseHttpDateHeader('garbage'), null)
  assert.deepEqual(
    parseRemoteTime({ body: '{"utc":"2026-12-23T15:30:00Z"}', dateHeader: 'Thu, 01 Jan 2026 00:00:00 GMT' }),
    { epochMs: expected, from: 'body' },
  )
  assert.deepEqual(
    parseRemoteTime({ body: '', dateHeader: 'Wed, 23 Dec 2026 15:30:00 GMT' }),
    { epochMs: expected, from: 'date-header' },
  )
  assert.equal(parseRemoteTime({ body: '', dateHeader: 'invalid' }), null)
})

test('official time is cached for the TTL and advanced with the monotonic clock', async () => {
  const first = Date.UTC(2026, 11, 23, 15, 30, 0)
  const second = Date.UTC(2026, 11, 23, 15, 40, 0)
  let calls = 0
  const fetchImpl = async () => {
    calls += 1
    return makeResponse({
      date: calls === 1 ? 'Wed, 23 Dec 2026 15:30:00 GMT' : 'Wed, 23 Dec 2026 15:40:00 GMT',
    })
  }
  const { deps, state } = makeDeps(fetchImpl, { deviceNow: 0, mono: 1000 })
  const source = createTimeSource(makeConfig(), deps)
  const a = await source.getNow()
  assert.equal(a.epochMs, first)
  assert.equal(a.source, 'official')
  assert.equal(a.calibrated, true)
  assert.equal(a.resolution, 'date-header')
  assert.equal(calls, 1)

  state.mono += 12345
  const b = await source.getNow()
  assert.equal(b.epochMs, first + 12345)
  assert.equal(calls, 1)

  state.mono += 600000
  const c = await source.getNow()
  assert.equal(c.epochMs, second)
  assert.equal(calls, 2)
})

test('concurrent refreshes are coalesced into one request', async () => {
  let release
  let calls = 0
  const gate = new Promise((resolve) => { release = resolve })
  const fetchImpl = async () => {
    calls += 1
    await gate
    return makeResponse({ date: 'Wed, 23 Dec 2026 15:30:00 GMT' })
  }
  const { deps } = makeDeps(fetchImpl)
  const source = createTimeSource(makeConfig(), deps)
  const p1 = source.getNow()
  const p2 = source.getNow()
  assert.equal(calls, 1)
  release()
  const [r1, r2] = await Promise.all([p1, p2])
  assert.equal(calls, 1)
  assert.equal(r1.epochMs, r2.epochMs)
})

test('multiple official URLs are tried in order and the first failure falls through', async () => {
  const attempted = []
  const fetchImpl = async (url) => {
    attempted.push(url)
    if (url === 'https://bad.example.test/') throw new Error('ECONNREFUSED')
    return makeResponse({ body: '{"timestamp":1798039800}', contentType: 'application/json' })
  }
  const { deps, warnings } = makeDeps(fetchImpl)
  const source = createTimeSource(makeConfig({
    officialTimeUrls: ['https://bad.example.test/', 'https://good.example.test/'],
  }), deps)
  const reading = await source.getNow()
  assert.deepEqual(attempted, ['https://bad.example.test/', 'https://good.example.test/'])
  assert.equal(reading.sourceUrl, 'https://good.example.test/')
  assert.equal(reading.epochMs, 1798039800000)
  assert.equal(warnings.length, 1)
  assert.match(warnings[0], /bad\.example\.test/)
})

test('strict mode rejects with a clear error and never returns device time', async () => {
  const fetchImpl = async () => makeResponse({ ok: false, status: 503 })
  const { deps } = makeDeps(fetchImpl, { deviceNow: 123456 })
  const source = createTimeSource(makeConfig(), deps)
  await assert.rejects(
    () => source.getNow(),
    (err) => err instanceof OfficialTimeError && /official time unavailable/.test(err.message) && /HTTP 503/.test(err.message),
  )
})

test('downgrade mode returns an uncalibrated device reading and backs off after a failure', async () => {
  let calls = 0
  const fetchImpl = async () => {
    calls += 1
    throw Object.assign(new Error('timed out'), { name: 'TimeoutError' })
  }
  const { deps, state } = makeDeps(fetchImpl, { deviceNow: 123456, mono: 1000 })
  const source = createTimeSource(makeConfig({ fallbackMode: 'downgrade' }), deps)
  const reading = await source.getNow()
  assert.equal(reading.epochMs, 123456)
  assert.equal(reading.source, 'device-fallback')
  assert.equal(reading.calibrated, false)
  assert.match(reading.warning, /未校准/)
  assert.match(reading.warning, /timeout after 3000ms/)
  assert.equal(calls, 1)

  state.mono += 1000
  const again = await source.getNow()
  assert.equal(again.source, 'device-fallback')
  assert.equal(calls, 1)
})
