import test from 'node:test'
import assert from 'node:assert/strict'
import {
  addToEpoch,
  applyTimeEvent,
  createTimeState,
  formatDuration,
  formatMoment,
  parseDateTimeInput,
  parseNaturalLanguage,
  renderTimeContext,
  validateTimeZone,
} from '../lib/time.js'

const SH = 'Asia/Shanghai'
const NY = 'America/New_York'

test('validateTimeZone accepts IANA zones and rejects invalid ones', () => {
  assert.equal(validateTimeZone(' Asia/Shanghai '), 'Asia/Shanghai')
  assert.throws(() => validateTimeZone('Not/AZone'), /invalid IANA time zone/)
})

test('formatMoment formats date, weekday, offset and ISO instant', () => {
  const ms = Date.UTC(2026, 11, 23, 15, 30, 0) // 23:30 in Shanghai
  const m = formatMoment(ms, SH)
  assert.equal(m.local, '2026-12-23 23:30:00')
  assert.equal(m.weekday, '星期三')
  assert.equal(m.utcOffset, 'UTC+08:00')
  assert.equal(m.iso, '2026-12-23T23:30:00+08:00')
})

test('parseDateTimeInput parses naive local time and explicit offsets', () => {
  const naive = parseDateTimeInput('2026-12-23 23:30', SH)
  assert.equal(naive, Date.UTC(2026, 11, 23, 15, 30))
  const explicit = parseDateTimeInput('2026-12-23T10:30:00-05:00', SH)
  assert.equal(explicit, Date.UTC(2026, 11, 23, 15, 30))
})

test('timezone conversion between Shanghai and New York', () => {
  const ms = parseDateTimeInput('2026-12-23 23:30:00', SH)
  const ny = formatMoment(ms, NY)
  assert.equal(ny.local, '2026-12-23 10:30:00')
  assert.equal(ny.weekday, '星期三')
  assert.equal(ny.utcOffset, 'UTC-05:00')
})

test('date_add handles month-end clamping and day/week arithmetic', () => {
  const jan31 = parseDateTimeInput('2026-01-31', SH)
  const feb = addToEpoch(jan31, 1, 'month', SH)
  assert.equal(formatMoment(feb, SH).local, '2026-02-28 00:00:00')
  const nextWeek = addToEpoch(jan31, 1, 'week', SH)
  assert.equal(formatMoment(nextWeek, SH).local, '2026-02-07 00:00:00')
})

test('parseNaturalLanguage resolves Chinese expressions relative to a fixed now', () => {
  const now = Date.UTC(2026, 11, 23, 7, 0, 0) // Wed 15:00 Shanghai
  const nextWed = parseNaturalLanguage('下周三下午三点', { now, timeZone: SH })
  assert.equal(formatMoment(nextWed.epochMs, SH).local, '2026-12-30 15:00:00')
  const tomorrow = parseNaturalLanguage('明天上午9点半', { now, timeZone: SH })
  assert.equal(formatMoment(tomorrow.epochMs, SH).local, '2026-12-24 09:30:00')
  const later = parseNaturalLanguage('3天后', { now, timeZone: SH })
  assert.equal(later.epochMs, now + 3 * 86400000)
  const today = parseNaturalLanguage('今天', { now, timeZone: SH })
  assert.equal(formatMoment(today.epochMs, SH).local, '2026-12-23 00:00:00')
  const evening = parseNaturalLanguage('晚上8点', { now, timeZone: SH })
  assert.equal(formatMoment(evening.epochMs, SH).local, '2026-12-23 20:00:00')
  assert.throws(() => parseNaturalLanguage('随便什么时候', { now, timeZone: SH }))
})

test('formatDuration keeps at most two units', () => {
  assert.equal(formatDuration(59 * 1000), '59s')
  assert.equal(formatDuration(90 * 1000), '1m 30s')
  assert.equal(formatDuration(2 * 3600000 + 5 * 60000), '2h 5m')
  assert.equal(formatDuration(-1000), '-1s')
  assert.equal(formatDuration(-500), '0s')
})

test('projection rebuilds conversation start and last user message time', () => {
  let s = createTimeState({ createdAt: 1000 })
  assert.equal(s.sessionCreatedAt, 1000)
  s = applyTimeEvent(s, { type: 'user/message', time: 5000, data: { source: { kind: 'user' } } })
  assert.equal(s.firstUserAt, 5000)
  assert.equal(s.lastUserAt, 5000)
  s = applyTimeEvent(s, { type: 'assistant/message', time: 7000, data: {} })
  assert.equal(s.lastActivityAt, 7000)
  s = applyTimeEvent(s, { type: 'user/message', time: 9000, data: { source: { kind: 'dsh-time-sense' } } })
  assert.equal(s.lastActivityAt, 7000)
  assert.equal(s.timeSenseInjected, true)
  s = applyTimeEvent(s, { type: 'user/message', time: 12000, data: { source: { kind: 'user' } } })
  assert.equal(s.firstUserAt, 5000)
  assert.equal(s.lastUserAt, 12000)
  assert.equal(s.activityBeforeLastUserAt, 7000)
})

test('renderTimeContext produces at most two lines with zone/weekday and durations', () => {
  const now = Date.UTC(2026, 11, 23, 15, 30, 0)
  const state = {
    sessionCreatedAt: now - 600000,
    firstUserAt: now - 600000,
    lastUserAt: now - 30000,
    activityBeforeLastUserAt: null,
    lastActivityAt: now - 10000,
  }
  const text = renderTimeContext(now, state, { timeZone: SH, use24Hour: true, chineseWeekday: true, showElapsed: true })
  const lines = text.split('\n')
  assert.equal(lines.length, 2)
  assert.match(lines[0], /2026-12-23 23:30:00 星期三 \(Asia\/Shanghai, UTC\+08:00\)/)
  assert.match(lines[1], /conversation 10m; last user message 30s ago; previous activity 10s ago/)

  const skewed = renderTimeContext(now + 7200000, state, {
    timeZone: SH,
    use24Hour: true,
    chineseWeekday: true,
    showElapsed: true,
    elapsedNow: now,
  })
  assert.match(skewed.split('\n')[1], /conversation 10m; last user message 30s ago; previous activity 10s ago/)
})
