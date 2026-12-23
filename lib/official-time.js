/**
 * Official (remote) HTTPS time source for @local/dsh-time-sense.
 *
 * The source is an ordinary read-only HTTPS GET.  Time is taken from a
 * recognizable JSON/text body when present, otherwise from the HTTP `Date`
 * response header.  A successful reading is cached for `cacheTtlMs`; while
 * cached (or between sync points) elapsed time is advanced with the host's
 * monotonic clock, never the device wall clock.
 */
import { performance } from 'node:perf_hooks'

const PRIORITY_KEYS = [
  'timestamp',
  't',
  'now',
  'utc',
  'time',
  'datetime',
  'servertime',
  'server_time',
  'currenttime',
  'current_time',
  'date',
]

export class OfficialTimeError extends Error {
  constructor(message, options = {}) {
    super(message)
    this.name = 'OfficialTimeError'
    this.code = 'OFFICIAL_TIME_UNAVAILABLE'
    this.details = Array.isArray(options.details) ? options.details : []
  }
}

/** Parse an HTTP Date response header to epoch milliseconds. */
export function parseHttpDateHeader(value) {
  if (typeof value !== 'string' || value.trim() === '') return null
  const ms = Date.parse(value)
  return Number.isFinite(ms) ? ms : null
}

/** Parse a number/string time value (epoch seconds/ms/us/ns or a date string). */
export function parseTimeValue(value) {
  if (typeof value === 'number') return numericEpoch(value)
  if (typeof value === 'string') {
    const text = value.trim()
    if (text === '') return null
    if (/^[+-]?\d+(?:\.\d+)?$/.test(text)) {
      const n = numericEpoch(text)
      if (n !== null) return n
    }
    const ms = Date.parse(text)
    return Number.isFinite(ms) ? ms : null
  }
  return null
}

function numericEpoch(value) {
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return null
  } else if (typeof value === 'string' && /^[+-]?\d+(?:\.\d+)?$/.test(value.trim())) {
    value = Number(value)
  } else {
    return null
  }
  const abs = Math.abs(value)
  // 2026 epoch approximations: s=1.8e9, ms=1.8e12, us=1.8e15, ns=1.8e18.
  if (abs < 1e11) return Math.round(value * 1000)
  if (abs < 1e14) return Math.round(value)
  if (abs < 1e17) return Math.round(value / 1000)
  if (abs < 1e20) return Math.round(value / 1e6)
  return null
}

function readKeyCaseInsensitive(obj, wanted) {
  if (obj === null || typeof obj !== 'object') return undefined
  if (Object.prototype.hasOwnProperty.call(obj, wanted)) return obj[wanted]
  for (const key of Object.keys(obj)) {
    if (key.toLowerCase() === wanted) return obj[key]
  }
  return undefined
}

function walkJson(node, depth) {
  if (depth > 6 || node === null || typeof node !== 'object') return null
  if (Array.isArray(node)) {
    for (const item of node) {
      const hit = walkJson(item, depth + 1)
      if (hit !== null) return hit
    }
    return null
  }
  for (const key of PRIORITY_KEYS) {
    const value = readKeyCaseInsensitive(node, key)
    if (value !== undefined && (typeof value === 'string' || typeof value === 'number')) {
      const ms = parseTimeValue(value)
      if (ms !== null) return ms
    }
  }
  for (const key of Object.keys(node)) {
    const value = node[key]
    if (value !== null && typeof value === 'object') {
      const hit = walkJson(value, depth + 1)
      if (hit !== null) return hit
    }
  }
  return null
}

/** Extract epoch ms from a JSON or plain-text response body, if possible. */
export function parseBodyTime(body) {
  if (typeof body !== 'string') return null
  const text = body.trim()
  if (text === '') return null
  if (text[0] === '{' || text[0] === '[') {
    try {
      const json = JSON.parse(text)
      return walkJson(json, 0)
    } catch {
      // fall through to plain text
    }
  }
  if (text.length <= 200) {
    if (/^[+-]?\d+(?:\.\d+)?$/.test(text)) return numericEpoch(text)
    const ms = Date.parse(text)
    if (Number.isFinite(ms)) return ms
  }
  return null
}

/**
 * Parse a remote time from the response body and/or HTTP Date header.
 * A recognizable body timestamp wins over the lower-resolution Date header.
 */
export function parseRemoteTime({ body = '', dateHeader = null } = {}) {
  const fromBody = parseBodyTime(body)
  if (fromBody !== null) return { epochMs: fromBody, from: 'body' }
  const fromHeader = parseHttpDateHeader(dateHeader)
  if (fromHeader !== null) return { epochMs: fromHeader, from: 'date-header' }
  return null
}

/**
 * Create the configured time source used by both context injection and tools.
 *
 * config: normalized time plugin config (timeSource, officialTimeUrls,
 *         officialTimeoutMs, cacheTtlMs, fallbackMode).
 * deps:   optional { fetch, now, monoNow, logger } injection points for tests.
 */
export function createTimeSource(config, deps = {}) {
  const fetchImpl = deps.fetch ?? globalThis.fetch
  const now = deps.now ?? (() => Date.now())
  const monoNow = deps.monoNow ?? (() => performance.now())
  const logger = deps.logger
  const { timeSource = 'official', officialTimeUrls, officialTimeoutMs, cacheTtlMs, fallbackMode } = config
  const failureBackoffMs = Math.min(60000, Math.max(5000, officialTimeoutMs * 4))

  let cache = null
  let pending = null
  let failure = null

  function labelError(err, url) {
    if (err?.name === 'TimeoutError' || err?.name === 'AbortError') {
      return `${url}: timeout after ${officialTimeoutMs}ms`
    }
    return `${url}: ${err?.message ?? String(err)}`
  }

  function fetchOnce(url) {
    if (typeof fetchImpl !== 'function') {
      return Promise.reject(new OfficialTimeError('HTTP client is unavailable'))
    }
    return (async () => {
      const signal = AbortSignal.timeout(officialTimeoutMs)
      const res = await fetchImpl(url, {
        method: 'GET',
        redirect: 'follow',
        signal,
        headers: {
          accept: 'application/json, text/plain;q=0.9, */*;q=0.1',
          'cache-control': 'no-cache',
          pragma: 'no-cache',
        },
      })
      const contentType = String(res.headers?.get?.('content-type') ?? '').toLowerCase()
      const dateHeader = res.headers?.get?.('date') ?? null
      let body = ''
      if (/json|text\/plain|text\/x-/.test(contentType)) {
        body = await res.text()
        if (body.length > 200000) body = body.slice(0, 200000)
      } else if (res.body && typeof res.body.cancel === 'function') {
        await res.body.cancel().catch(() => {})
      }
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      const parsed = parseRemoteTime({ body, dateHeader })
      if (parsed === null) {
        throw new Error('no recognizable time in response (expected JSON/text time or an HTTP Date header)')
      }
      return {
        remoteEpochMs: parsed.epochMs,
        monoAt: monoNow(),
        url,
        from: parsed.from,
      }
    })()
  }

  async function refresh() {
    const errors = []
    for (const url of officialTimeUrls) {
      try {
        const entry = await fetchOnce(url)
        logger?.info?.(`dsh-time-sense: official time synced from ${url} (${entry.from})`)
        return entry
      } catch (err) {
        const reason = labelError(err, url)
        errors.push(reason)
        logger?.warn?.(`dsh-time-sense: official time source failed: ${reason}`)
      }
    }
    throw new OfficialTimeError(`official time unavailable (${errors.join('; ')})`, { details: errors })
  }

  function fromCache(entry) {
    const elapsed = monoNow() - entry.monoAt
    return {
      epochMs: entry.remoteEpochMs + elapsed,
      source: 'official',
      calibrated: true,
      stale: false,
      sourceUrl: entry.url,
      syncedAt: entry.remoteEpochMs,
      resolution: entry.from,
    }
  }

  function deviceReading(source, warning) {
    return {
      epochMs: now(),
      source,
      calibrated: false,
      stale: false,
      ...(warning === undefined ? {} : { warning }),
    }
  }

  async function getNow() {
    if (timeSource === 'device') {
      return deviceReading('device', '未校准 (device clock): official time source is disabled')
    }
    const mono = monoNow()
    if (cache !== null && mono - cache.monoAt < cacheTtlMs) {
      return fromCache(cache)
    }
    if (failure !== null && mono - failure.monoAt < failureBackoffMs) {
      if (fallbackMode === 'downgrade') {
        return deviceReading('device-fallback', `未校准 (uncalibrated device clock fallback): ${failure.error.message}`)
      }
      throw failure.error
    }
    if (pending === null) {
      pending = refresh()
        .then((entry) => {
          cache = entry
          failure = null
          return entry
        })
        .finally(() => {
          pending = null
        })
    }
    try {
      await pending
      return fromCache(cache)
    } catch (err) {
      const message = err instanceof OfficialTimeError ? err.message : `official time unavailable (${err?.message ?? String(err)})`
      const officialError = err instanceof OfficialTimeError
        ? err
        : new OfficialTimeError(message, { details: [message] })
      failure = { monoAt: monoNow(), error: officialError }
      if (fallbackMode === 'downgrade') {
        return deviceReading('device-fallback', `未校准 (uncalibrated device clock fallback): ${message}`)
      }
      throw officialError
    }
  }

  return { getNow }
}
