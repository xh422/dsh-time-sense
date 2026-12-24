/**
 * Pure date/time helpers for @local/dsh-time-sense.
 * All functions take an IANA time zone and epoch milliseconds (no dependence
 * on the host's local time zone).
 */

export const WEEKDAYS_ZH = ['星期日', '星期一', '星期二', '星期三', '星期四', '星期五', '星期六']
export const WEEKDAYS_EN = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday']

/** Coerce a wall-clock timestamp (number ms, Date, or ISO string) to epoch ms. */
export function toMs(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (value instanceof Date) {
    const t = value.getTime()
    return Number.isFinite(t) ? t : null
  }
  if (typeof value === 'string') {
    const t = Date.parse(value)
    return Number.isFinite(t) ? t : null
  }
  return null
}

/** Validate an IANA zone name and return it. */
export function validateTimeZone(zone, label = 'timeZone') {
  if (typeof zone !== 'string' || zone.trim() === '') {
    throw new TypeError(`${label} must be a non-empty IANA time zone name`)
  }
  const name = zone.trim()
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: name }).format(0)
  } catch {
    throw new TypeError(`${label}: invalid IANA time zone ${JSON.stringify(name)}`)
  }
  return name
}

/** Local calendar/clock fields of an instant in a zone (h23). */
export function getZoneParts(epochMs, timeZone) {
  const fmt = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  })
  const out = {}
  for (const part of fmt.formatToParts(epochMs)) out[part.type] = part.value
  return {
    year: Number(out.year),
    month: Number(out.month),
    day: Number(out.day),
    hour: Number(out.hour),
    minute: Number(out.minute),
    second: Number(out.second),
  }
}

/** UTC offset in milliseconds at an instant for a zone. */
export function zoneOffsetMs(epochMs, timeZone) {
  const p = getZoneParts(epochMs, timeZone)
  const base = Math.floor(epochMs / 1000) * 1000
  return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - base
}

/** Human UTC offset label, e.g. `UTC+08:00` or `UTC`. */
export function offsetLabel(epochMs, timeZone) {
  const fmt = new Intl.DateTimeFormat('en-US', { timeZone, timeZoneName: 'longOffset' })
  const name = fmt.formatToParts(epochMs).find((part) => part.type === 'timeZoneName')?.value ?? 'GMT'
  const label = name.replace(/^GMT/, 'UTC')
  return /^UTC(?:[+-]00:00)?$/.test(label) ? 'UTC' : label
}

/** ISO-style UTC offset, e.g. `+08:00` / `+00:00`. */
export function isoOffset(epochMs, timeZone) {
  const label = offsetLabel(epochMs, timeZone)
  const m = label.match(/^UTC([+-]\d{2}:\d{2})$/)
  return m ? m[1] : '+00:00'
}

/** Convert local wall-clock fields in a zone to epoch ms. */
export function wallTimeToEpoch(fields, timeZone) {
  const { year, month, day, hour = 0, minute = 0, second = 0 } = fields
  const guess = Date.UTC(year, month - 1, day, hour, minute, second)
  let candidate = guess - zoneOffsetMs(guess, timeZone)
  candidate = guess - zoneOffsetMs(candidate, timeZone)
  return candidate
}

/** Weekday name for an instant/zone. */
export function weekdayName(epochMs, timeZone, chinese = true) {
  const p = getZoneParts(epochMs, timeZone)
  const dow = new Date(Date.UTC(p.year, p.month - 1, p.day)).getUTCDay()
  return chinese ? WEEKDAYS_ZH[dow] : WEEKDAYS_EN[dow]
}

/** Format date/time in a zone. */
export function formatLocal(epochMs, timeZone, { use24Hour = true } = {}) {
  const p = getZoneParts(epochMs, timeZone)
  const pad = (n) => String(n).padStart(2, '0')
  let clock
  if (use24Hour) {
    clock = `${pad(p.hour)}:${pad(p.minute)}:${pad(p.second)}`
  } else {
    const period = p.hour < 12 ? 'AM' : 'PM'
    const h12 = p.hour % 12 === 0 ? 12 : p.hour % 12
    clock = `${pad(h12)}:${pad(p.minute)}:${pad(p.second)} ${period}`
  }
  return {
    date: `${p.year}-${pad(p.month)}-${pad(p.day)}`,
    time: clock,
    local: `${p.year}-${pad(p.month)}-${pad(p.day)} ${clock}`,
    parts: p,
  }
}

/** Format a moment with zone metadata. */
export function formatMoment(epochMs, timeZone, { use24Hour = true, chineseWeekday = true } = {}) {
  const f = formatLocal(epochMs, timeZone, { use24Hour })
  const offset = isoOffset(epochMs, timeZone)
  const p = f.parts
  const pad = (n) => String(n).padStart(2, '0')
  return {
    timeZone,
    local: f.local,
    date: f.date,
    iso: `${p.year}-${pad(p.month)}-${pad(p.day)}T${pad(p.hour)}:${pad(p.minute)}:${pad(p.second)}${offset}`,
    weekday: weekdayName(epochMs, timeZone, chineseWeekday),
    utcOffset: offsetLabel(epochMs, timeZone),
    epochMs,
  }
}

/** Compact duration with at most two significant units. */
export function formatDuration(ms) {
  const negative = ms < 0 && Math.floor(Math.abs(ms) / 1000) > 0
  const total = Math.floor(Math.abs(ms) / 1000)
  const d = Math.floor(total / 86400)
  const h = Math.floor((total % 86400) / 3600)
  const m = Math.floor((total % 3600) / 60)
  const s = total % 60
  let out
  if (d > 0) out = h ? `${d}d ${h}h` : `${d}d`
  else if (h > 0) out = m ? `${h}h ${m}m` : `${h}h`
  else if (m > 0) out = s ? `${m}m ${s}s` : `${m}m`
  else out = `${s}s`
  return negative ? `-${out}` : out
}

function daysInMonth(year, month) {
  return new Date(Date.UTC(year, month, 0)).getUTCDate()
}

function validParts(p) {
  if (!Number.isInteger(p.year) || p.year < 1 || p.year > 9999) return false
  if (!Number.isInteger(p.month) || p.month < 1 || p.month > 12) return false
  if (!Number.isInteger(p.day) || p.day < 1 || p.day > daysInMonth(p.year, p.month)) return false
  if (p.hour !== undefined && (!Number.isInteger(p.hour) || p.hour < 0 || p.hour > 23)) return false
  if (p.minute !== undefined && (!Number.isInteger(p.minute) || p.minute < 0 || p.minute > 59)) return false
  if (p.second !== undefined && (!Number.isInteger(p.second) || p.second < 0 || p.second > 59)) return false
  return true
}

/**
 * Parse `YYYY-MM-DD`, `YYYY-MM-DD HH:mm[:ss]`, `YYYY-MM-DDTHH:mm[:ss]` or
 * ISO strings carrying `Z`/an explicit ±HH:MM offset.
 * Naive inputs are interpreted in `defaultTimeZone`.
 */
export function parseDateTimeInput(input, defaultTimeZone) {
  if (typeof input !== 'string' || input.trim() === '') throw new TypeError('time must be a non-empty string')
  const text = input.trim()
  if (/^\d{13}$/.test(text)) return Number(text)
  if (/(?:Z|[+-]\d{2}:\d{2})$/i.test(text)) {
    const t = Date.parse(text)
    if (!Number.isFinite(t)) throw new TypeError(`invalid ISO time: ${JSON.stringify(input)}`)
    return t
  }
  const m = text.match(/^(\d{4})-(\d{1,2})-(\d{1,2})(?:[T ](\d{1,2}):(\d{2})(?::(\d{2}))?)?$/)
  if (!m) throw new TypeError(`invalid time ${JSON.stringify(input)}; use ISO 8601 or YYYY-MM-DD HH:mm[:ss]`)
  const fields = {
    year: Number(m[1]),
    month: Number(m[2]),
    day: Number(m[3]),
    hour: m[4] === undefined ? 0 : Number(m[4]),
    minute: m[5] === undefined ? 0 : Number(m[5]),
    second: m[6] === undefined ? 0 : Number(m[6]),
  }
  if (!validParts(fields)) throw new TypeError(`invalid date/time ${JSON.stringify(input)}`)
  return wallTimeToEpoch(fields, defaultTimeZone)
}

/** Add a calendar/elapsed offset to an instant. */
export function addToEpoch(epochMs, amount, unit, timeZone) {
  if (!Number.isFinite(amount)) throw new TypeError('amount must be a finite number')
  const n = Number.isInteger(amount) ? amount : amount
  switch (unit) {
    case 'second':
      return epochMs + n * 1000
    case 'minute':
      return epochMs + n * 60000
    case 'hour':
      return epochMs + n * 3600000
    case 'day':
    case 'week': {
      const days = unit === 'week' ? n * 7 : n
      const p = getZoneParts(epochMs, timeZone)
      const t = new Date(Date.UTC(p.year, p.month - 1, p.day + days, p.hour, p.minute, p.second))
      return wallTimeToEpoch({
        year: t.getUTCFullYear(), month: t.getUTCMonth() + 1, day: t.getUTCDate(),
        hour: t.getUTCHours(), minute: t.getUTCMinutes(), second: t.getUTCSeconds(),
      }, timeZone)
    }
    case 'month':
    case 'year': {
      if (!Number.isInteger(n)) throw new TypeError(`${unit} amount must be an integer`)
      const p = getZoneParts(epochMs, timeZone)
      const months = unit === 'year' ? n * 12 : n
      const total = (p.year * 12 + (p.month - 1)) + months
      const y = Math.floor(total / 12)
      const mo = (total % 12 + 12) % 12 + 1
      const d = Math.min(p.day, daysInMonth(y, mo))
      return wallTimeToEpoch({ year: y, month: mo, day: d, hour: p.hour, minute: p.minute, second: p.second }, timeZone)
    }
    default:
      throw new TypeError(`unsupported unit ${JSON.stringify(unit)}`)
  }
}

/** Map Chinese numerals (0-99) and Arabic numerals to an integer. */
export function parseCnNumber(input) {
  const s = String(input).trim()
  if (/^\d+$/.test(s)) return Number(s)
  const digits = { 零: 0, 〇: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 }
  if (s === '十') return 10
  const tenIdx = s.indexOf('十')
  if (tenIdx >= 0) {
    const left = s.slice(0, tenIdx)
    const right = s.slice(tenIdx + 1)
    const tens = left === '' ? 1 : digits[left]
    const ones = right === '' ? 0 : digits[right]
    if (tens === undefined || ones === undefined) throw new TypeError(`invalid Chinese number: ${JSON.stringify(input)}`)
    return tens * 10 + ones
  }
  if (s.length === 1 && digits[s] !== undefined) return digits[s]
  throw new TypeError(`invalid Chinese number: ${JSON.stringify(input)}`)
}

function normalizeText(text) {
  return text
    .replace(/[０-９]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xFEE0))
    .replace(/：/g, ':')
    .replace(/\s+/g, ' ')
    .trim()
}

function addDaysToParts(parts, days) {
  const t = new Date(Date.UTC(parts.year, parts.month - 1, parts.day + days))
  return { year: t.getUTCFullYear(), month: t.getUTCMonth() + 1, day: t.getUTCDate() }
}

function wallFieldsFromParts(p) {
  return { year: p.year, month: p.month, day: p.day, hour: p.hour, minute: p.minute, second: p.second }
}

/**
 * Parse a small set of Chinese natural-language times deterministically.
 * Supports: 现在/now, absolute ISO date-times, 今天/明天/后天/昨天/前天,
 * 本周/下周/下下周 + 星期X, N天/小时/分钟/秒(后|前), and [上午/下午/晚上]N点[半|N分].
 * Naive times are interpreted in `timeZone` (default zone).
 */
export function parseNaturalLanguage(input, { now = Date.now(), timeZone = 'Asia/Shanghai' } = {}) {
  if (typeof input !== 'string' || input.trim() === '') throw new TypeError('text must be a non-empty string')
  const original = input.trim()
  const text = normalizeText(original)
  if (/^(现在|now|right now)$/i.test(text)) return { epochMs: now, assumedTimeZone: true, hasTime: true, hasDate: true }

  const abs = text.match(/^(\d{4})-(\d{1,2})-(\d{1,2})(?:[T ](\d{1,2}):(\d{2})(?::(\d{2}))?)?(Z|[+-]\d{2}:\d{2})?$/i)
  if (abs) {
    const ms = parseDateTimeInput(text, timeZone)
    return { epochMs: ms, assumedTimeZone: !abs[7], hasTime: abs[4] !== undefined, hasDate: true }
  }

  const nowParts = getZoneParts(now, timeZone)
  let date = { year: nowParts.year, month: nowParts.month, day: nowParts.day }
  let hasDate = false
  let hasTime = false
  let hour = 0
  let minute = 0
  let second = 0

  const rel = text.match(/(\d+|[零〇一二两三四五六七八九十]+)\s*(天|日|小时|分钟|秒钟)\s*(后|以后|之后|前|以前|之前)/)
  if (rel) {
    const n = parseCnNumber(rel[1])
    const sign = /前/.test(rel[3]) ? -1 : 1
    const unitMap = { 天: 'day', 日: 'day', 小时: 'hour', 分钟: 'minute', 秒钟: 'second' }
    const ms = addToEpoch(now, sign * n, unitMap[rel[2]], timeZone)
    return { epochMs: ms, assumedTimeZone: true, hasTime: true, hasDate: true }
  }

  const dayWords = { 大后天: 3, 后天: 2, 明天: 1, 今天: 0, 今日: 0, 昨天: -1, 前天: -2 }
  for (const word of Object.keys(dayWords)) {
    if (text.includes(word)) {
      date = addDaysToParts(date, dayWords[word])
      hasDate = true
      text.replace(word, '')
      break
    }
  }

  // Weekday pattern: [本周|这周|下周|下下周] 周X / 星期X / 礼拜X
  const wd = text.replace(new RegExp(Object.keys(dayWords).join('|'), 'g'), '').match(/(下下|下|本|这)?\s*(?:周|星期|礼拜)\s*([一二三四五六日天])/)
  if (wd) {
    const targetMap = { 一: 0, 二: 1, 三: 2, 四: 3, 五: 4, 六: 5, 日: 6, 天: 6 }
    const targetIdx = targetMap[wd[2]]
    const todayDow = new Date(Date.UTC(nowParts.year, nowParts.month - 1, nowParts.day)).getUTCDay()
    const todayIdx = (todayDow + 6) % 7
    let delta
    if (wd[1] === '下下') delta = (targetIdx - todayIdx) + 14
    else if (wd[1] === '下') delta = (targetIdx - todayIdx) + 7
    else if (wd[1] === '本' || wd[1] === '这') delta = targetIdx - todayIdx
    else delta = (targetIdx - todayIdx + 7) % 7
    date = addDaysToParts(date, delta)
    hasDate = true
  }

  const hhmm = text.match(/(\d{1,2})\s*:\s*(\d{2})(?:\s*:\s*(\d{2}))?/)
  if (hhmm) {
    hour = Number(hhmm[1])
    minute = Number(hhmm[2])
    second = hhmm[3] === undefined ? 0 : Number(hhmm[3])
    hasTime = true
  } else {
    const cn = text.match(/(凌晨|早上|上午|中午|下午|傍晚|晚上|夜里)?\s*(\d+|[零〇一二两三四五六七八九十]+)\s*[点時时](?:\s*(半|一刻|三刻|(\d{1,2})\s*分?))?/)
    if (cn) {
      const period = cn[1] ?? ''
      hour = parseCnNumber(cn[2])
      if (cn[3] === '半') minute = 30
      else if (cn[3] === '一刻') minute = 15
      else if (cn[3] === '三刻') minute = 45
      else if (cn[4] !== undefined) minute = Number(cn[4])
      if ((period === '下午' || period === '傍晚' || period === '晚上' || period === '夜里') && hour < 12) hour += 12
      if (period === '中午' && hour < 11) hour += 12
      if ((period === '凌晨' || period === '早上' || period === '上午') && hour === 12) hour = 0
      hasTime = true
    }
  }

  if (!hasDate && !hasTime) throw new Error(`cannot parse time expression ${JSON.stringify(original)}`)
  if (!hasTime) { hour = 0; minute = 0; second = 0 }
  const fields = { ...date, hour, minute, second }
  if (!validParts(fields)) throw new Error(`parsed time is out of range: ${JSON.stringify(original)}`)
  return { epochMs: wallTimeToEpoch(fields, timeZone), assumedTimeZone: true, hasTime, hasDate }
}

/** Human-readable label for where the current time came from. */
export function describeTimeSource(reading, { timeZone, use24Hour = true } = {}) {
  if (!reading || typeof reading.source !== 'string') return ''
  if (reading.source === 'official') {
    const sync = Number.isFinite(reading.syncedAt)
      ? formatLocal(reading.syncedAt, timeZone, { use24Hour }).time
      : null
    return sync ? `official time, synced ${sync}` : 'official time'
  }
  if (reading.source === 'device-fallback') {
    return '未校准 (official time unavailable; device clock fallback)'
  }
  if (reading.source === 'device') return '未校准 (device clock)'
  return reading.source
}

/** Build the model-facing two-line time reminder. */
export function renderTimeContext(now, state, opts) {
  const { timeZone, use24Hour, chineseWeekday, showElapsed, hasFreshUser = false, sourceLabel = '', elapsedNow = now } = opts
  const f = formatMoment(now, timeZone, { use24Hour, chineseWeekday })
  const lines = [`Current time: ${f.local} ${f.weekday} (${f.timeZone}, ${f.utcOffset})`]
  if (sourceLabel) lines[0] += ` [${sourceLabel}]`
  if (showElapsed) {
    const start = state?.firstUserAt ?? state?.sessionCreatedAt ?? null
    const parts = []
    if (start !== null) parts.push(`conversation ${formatDuration(elapsedNow - start)}`)
    const lastUser = hasFreshUser ? elapsedNow : state?.lastUserAt ?? null
    if (lastUser !== null) parts.push(`last user message ${formatDuration(elapsedNow - lastUser)} ago`)
    const lastActivity = state?.lastActivityAt ?? null
    if (lastActivity !== null) parts.push(`previous activity ${formatDuration(elapsedNow - lastActivity)} ago`)
    if (parts.length > 0) lines.push(`Elapsed: ${parts.join('; ')}`)
  }
  return lines.join('\n')
}

/** Reminder used in strict mode when no trustworthy time can be obtained. */
export function renderTimeUnavailable(message) {
  return `Official time unavailable: ${message} Device clock fallback is disabled (strict mode).`
}

/** Initial projection state for a new session. */
export function createTimeState(header) {
  return {
    sessionCreatedAt: toMs(header?.createdAt),
    firstUserAt: null,
    lastUserAt: null,
    activityBeforeLastUserAt: null,
    lastActivityAt: null,
    timeSenseInjected: false,
  }
}

/** Fold one committed session event into the time projection. */
export function applyTimeEvent(state, event) {
  const at = toMs(event?.time)
  if (at === null) return state
  switch (event.type) {
    case 'user/message': {
      const kind = event.data?.source?.kind
      if (kind === 'user') {
        return {
          ...state,
          firstUserAt: state.firstUserAt ?? at,
          lastUserAt: at,
          activityBeforeLastUserAt: state.lastActivityAt,
          lastActivityAt: at,
        }
      }
      if (kind === 'dsh-time-sense') return { ...state, timeSenseInjected: true }
      if (kind === 'time-context') return state
      return { ...state, lastActivityAt: at }
    }
    case 'assistant/message':
    case 'tool/result':
      return { ...state, lastActivityAt: at }
    default:
      return state
  }
}
