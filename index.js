/**
 * @local/dsh-time-sense — local time context, deterministic time tools and a
 * matching `time` skill for DeepSeek Harness.
 *
 * By default a two-line, model-facing time reminder is injected once per
 * conversation (at its first eligible step), then once more after a web search
 * or browser tool call. The built-in `time-context` reminder is still stripped
 * from every step so the model never sees two time readings.
 */
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { performance } from 'node:perf_hooks'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  addToEpoch,
  applyTimeEvent,
  createTimeState,
  describeTimeSource,
  formatDuration,
  formatMoment,
  parseDateTimeInput,
  parseNaturalLanguage,
  renderTimeContext,
  renderTimeUnavailable,
  toMs,
  validateTimeZone,
} from './lib/time.js'
import { createTimeSource } from './lib/official-time.js'

export const name = 'dsh-time-sense'
export const inject = ['sessionProjections', 'tools']

const SOURCE_KIND = 'dsh-time-sense'
const BUILTIN_TIME_KIND = 'time-context'
const PLUGIN_DIR = dirname(fileURLToPath(import.meta.url))
const TIME_SKILL_DIR = join(PLUGIN_DIR, 'skills', 'time')
const TIME_SKILL_DESCRIPTION = '涉及当前时间、日期计算、工作日/时长、时区换算或“下周三下午三点”这类时间解析时使用；必须调用 dsh-time-sense 提供的时间工具，不要靠心算或猜测。'
const DEFAULT_WEB_SEARCH_TOOLS = [
  'web_search',
  'web_fetch',
  'browser_open',
  'browser_read',
  'browser_act',
  'browser_find',
  'browser_capture',
  'browser_annotate',
  'browser_network_requests',
  'browser_upload',
  'browser_webmcp_list',
  'browser_webmcp_call',
]

function readSkillBody() {
  const source = readFileSync(join(TIME_SKILL_DIR, 'SKILL.md'), 'utf8')
  return source.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/, '')
}

function normalizeConfig(raw = {}) {
  const timeZone = validateTimeZone(raw.timeZone ?? raw.defaultTimeZone ?? 'Asia/Shanghai', 'timeZone')
  const refreshIntervalMs = raw.refreshIntervalMs ?? 60000
  if (!Number.isSafeInteger(refreshIntervalMs) || refreshIntervalMs < 0) {
    throw new TypeError(`dsh-time-sense: refreshIntervalMs must be a non-negative safe integer, got ${String(raw.refreshIntervalMs)}`)
  }
  // Backward compatibility: callers that only set refreshIntervalMs keep the
  // old semantics (0 = every step); otherwise the default is once per session.
  const contextMode = raw.contextMode ?? (
    raw.refreshIntervalMs !== undefined
      ? (raw.refreshIntervalMs === 0 ? 'every-step' : 'interval')
      : 'once'
  )
  if (contextMode !== 'once' && contextMode !== 'every-step' && contextMode !== 'interval') {
    throw new TypeError(`dsh-time-sense: contextMode must be "once", "every-step" or "interval", got ${JSON.stringify(raw.contextMode)}`)
  }
  if (contextMode === 'interval' && refreshIntervalMs <= 0) {
    throw new TypeError('dsh-time-sense: refreshIntervalMs must be > 0 when contextMode is "interval"')
  }
  const confirmOnWeb = raw.confirmOnWeb !== false
  const rawWebTools = raw.webSearchTools ?? DEFAULT_WEB_SEARCH_TOOLS
  if (!Array.isArray(rawWebTools) || rawWebTools.length === 0 || rawWebTools.some((value) => typeof value !== 'string' || value.trim() === '')) {
    throw new TypeError('dsh-time-sense: webSearchTools must be a non-empty array of tool names')
  }
  const webSearchTools = [...new Set(rawWebTools.map((value) => value.trim()))]
  const timeSource = raw.timeSource ?? 'official'
  if (timeSource !== 'official' && timeSource !== 'device') {
    throw new TypeError(`dsh-time-sense: timeSource must be "official" or "device", got ${JSON.stringify(raw.timeSource)}`)
  }
  const rawUrls = raw.officialTimeUrls ?? raw.officialTimeUrl ?? ['https://www.ntsc.ac.cn/']
  const urlList = typeof rawUrls === 'string' ? [rawUrls] : rawUrls
  if (!Array.isArray(urlList) || urlList.length === 0) {
    throw new TypeError('dsh-time-sense: officialTimeUrls must be a non-empty array of https URLs')
  }
  const officialTimeUrls = urlList.map((value) => {
    if (typeof value !== 'string' || value.trim() === '') {
      throw new TypeError('dsh-time-sense: each officialTimeUrls entry must be a non-empty string')
    }
    let parsed
    try {
      parsed = new URL(value.trim())
    } catch {
      throw new TypeError(`dsh-time-sense: invalid official time URL ${JSON.stringify(value)}`)
    }
    if (parsed.protocol !== 'https:') {
      throw new TypeError(`dsh-time-sense: official time URL must use https://, got ${JSON.stringify(value)}`)
    }
    return parsed.href
  })
  const officialTimeoutMs = raw.officialTimeoutMs ?? 3000
  if (!Number.isSafeInteger(officialTimeoutMs) || officialTimeoutMs < 100 || officialTimeoutMs > 60000) {
    throw new TypeError('dsh-time-sense: officialTimeoutMs must be an integer between 100 and 60000')
  }
  const cacheTtlMs = raw.cacheTtlMs ?? 600000
  if (!Number.isSafeInteger(cacheTtlMs) || cacheTtlMs < 0) {
    throw new TypeError('dsh-time-sense: cacheTtlMs must be a non-negative safe integer')
  }
  const fallbackMode = raw.fallbackMode ?? (raw.strict === false ? 'downgrade' : 'strict')
  if (fallbackMode !== 'strict' && fallbackMode !== 'downgrade') {
    throw new TypeError(`dsh-time-sense: fallbackMode must be "strict" or "downgrade", got ${JSON.stringify(raw.fallbackMode)}`)
  }
  return {
    timeZone,
    contextMode,
    refreshIntervalMs,
    confirmOnWeb,
    webSearchTools,
    timeSource,
    officialTimeUrls,
    officialTimeoutMs,
    cacheTtlMs,
    fallbackMode,
    use24Hour: raw.use24Hour !== false,
    chineseWeekday: raw.chineseWeekday !== false,
    showElapsed: raw.showElapsed !== false,
    dedupeBuiltin: raw.dedupeBuiltin !== false,
    refreshOnNewUserMessage: raw.refreshOnNewUserMessage !== false,
    refreshOnMinuteBoundary: raw.refreshOnMinuteBoundary === true,
  }
}

function createTimeMessage(text) {
  return {
    id: randomUUID(),
    role: 'user',
    content: [{ type: 'text', text: `<system-reminder>\n${text}\n</system-reminder>` }],
    source: { kind: SOURCE_KIND, form: 'snapshot', sections: [{ name: 'time-sense', text }] },
  }
}

function output(schema = { type: 'object' }) {
  return {
    schema,
    render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }],
  }
}

function sourceFields(reading) {
  return {
    timeSource: reading.source,
    calibrated: reading.calibrated,
    ...(reading.stale ? { stale: true } : {}),
    ...(reading.sourceUrl ? { sourceUrl: reading.sourceUrl } : {}),
    ...(Number.isFinite(reading.syncedAt) ? { syncedAt: new Date(reading.syncedAt).toISOString() } : {}),
    ...(reading.warning ? { warning: reading.warning } : {}),
  }
}

function makeTools(config, clock) {
  const timeZoneError = (zone, label) => validateTimeZone(zone, label)

  const timeNow = {
    name: 'time_now',
    description: 'Return the current local date, time, weekday and UTC offset for an IANA time zone. Uses the configured time zone when timeZone is omitted. The current instant comes from the configured time source (official HTTPS time by default); strict mode errors instead of falling back to the device clock.',
    host: 'independent',
    parameters: {
      type: 'object',
      properties: {
        timeZone: { type: 'string', description: 'IANA time zone name such as Asia/Shanghai. Defaults to the configured time zone.' },
      },
      additionalProperties: false,
    },
    output: output(),
    async execute(args = {}) {
      const zone = args.timeZone === undefined ? config.timeZone : timeZoneError(args.timeZone, 'timeZone')
      const reading = await clock.getNow()
      return {
        ...formatMoment(reading.epochMs, zone, { use24Hour: config.use24Hour, chineseWeekday: config.chineseWeekday }),
        ...sourceFields(reading),
      }
    },
  }

  const timeConvert = {
    name: 'time_convert',
    description: 'Convert a moment between IANA time zones. `time` may be ISO 8601 (with Z/offset), YYYY-MM-DD HH:mm[:ss] (naive, read in fromTimeZone), or date only (midnight). Returns the local time, ISO instant, weekday and UTC offset in toTimeZone.',
    host: 'independent',
    parameters: {
      type: 'object',
      properties: {
        time: { type: 'string', description: 'Moment to convert: ISO 8601 or YYYY-MM-DD HH:mm[:ss].' },
        fromTimeZone: { type: 'string', description: 'IANA source zone for naive inputs.' },
        toTimeZone: { type: 'string', description: 'IANA target zone.' },
      },
      required: ['time', 'fromTimeZone', 'toTimeZone'],
      additionalProperties: false,
    },
    output: output(),
    async execute(args) {
      const fromZone = timeZoneError(args.fromTimeZone, 'fromTimeZone')
      const toZone = timeZoneError(args.toTimeZone, 'toTimeZone')
      const ms = parseDateTimeInput(args.time, fromZone)
      return formatMoment(ms, toZone, { use24Hour: config.use24Hour, chineseWeekday: config.chineseWeekday })
    },
  }

  const timeDiff = {
    name: 'time_diff',
    description: 'Compute the exact duration between two moments. Naive times are interpreted in timeZone (default: configured zone).',
    host: 'independent',
    parameters: {
      type: 'object',
      properties: {
        start: { type: 'string', description: 'Start moment: ISO 8601 or YYYY-MM-DD HH:mm[:ss].' },
        end: { type: 'string', description: 'End moment: ISO 8601 or YYYY-MM-DD HH:mm[:ss].' },
        timeZone: { type: 'string', description: 'IANA zone for naive times. Defaults to the configured zone.' },
      },
      required: ['start', 'end'],
      additionalProperties: false,
    },
    output: output(),
    async execute(args) {
      const zone = args.timeZone === undefined ? config.timeZone : timeZoneError(args.timeZone, 'timeZone')
      const startMs = parseDateTimeInput(args.start, zone)
      const endMs = parseDateTimeInput(args.end, zone)
      const ms = endMs - startMs
      return {
        start: args.start,
        end: args.end,
        timeZone: zone,
        milliseconds: ms,
        seconds: ms / 1000,
        minutes: ms / 60000,
        hours: ms / 3600000,
        days: ms / 86400000,
        human: formatDuration(ms),
      }
    },
  }

  const dateAdd = {
    name: 'date_add',
    description: 'Add or subtract a calendar offset from a base moment. Supports second, minute, hour, day, week, month and year (negative amounts subtract). Calendar units are applied in timeZone. Returns the resolved local time.',
    host: 'independent',
    parameters: {
      type: 'object',
      properties: {
        base: { type: 'string', description: 'Base moment: ISO 8601 or YYYY-MM-DD HH:mm[:ss]; date-only means midnight.' },
        amount: { type: 'integer', description: 'Signed number of units to add (negative subtracts).' },
        unit: { type: 'string', enum: ['second', 'minute', 'hour', 'day', 'week', 'month', 'year'], description: 'Unit of the offset.' },
        timeZone: { type: 'string', description: 'IANA zone for naive base input and calendar arithmetic. Defaults to configured zone.' },
      },
      required: ['base', 'amount', 'unit'],
      additionalProperties: false,
    },
    output: output(),
    async execute(args) {
      const zone = args.timeZone === undefined ? config.timeZone : timeZoneError(args.timeZone, 'timeZone')
      const baseMs = parseDateTimeInput(args.base, zone)
      const ms = addToEpoch(baseMs, args.amount, args.unit, zone)
      return {
        base: args.base,
        amount: args.amount,
        unit: args.unit,
        ...formatMoment(ms, zone, { use24Hour: config.use24Hour, chineseWeekday: config.chineseWeekday }),
      }
    },
  }

  const timeParse = {
    name: 'time_parse',
    description: 'Resolve a Chinese natural-language time expression (for example 明天上午9点半, 下周三下午三点, 3天后) to a concrete local time in an IANA time zone. Relative expressions use the configured current-time source. Uses deterministic rules, not an LLM.',
    host: 'independent',
    parameters: {
      type: 'object',
      properties: {
        text: { type: 'string', description: 'Natural-language time expression (Chinese or simple English such as now).' },
        timeZone: { type: 'string', description: 'IANA zone for interpreting the expression and returned time. Defaults to configured zone.' },
      },
      required: ['text'],
      additionalProperties: false,
    },
    output: output(),
    async execute(args) {
      const zone = args.timeZone === undefined ? config.timeZone : timeZoneError(args.timeZone, 'timeZone')
      const reading = await clock.getNow()
      const parsed = parseNaturalLanguage(args.text, { now: reading.epochMs, timeZone: zone })
      const moment = formatMoment(parsed.epochMs, zone, {
        use24Hour: config.use24Hour,
        chineseWeekday: config.chineseWeekday,
      })
      return {
        text: args.text,
        ...moment,
        assumedTimeZone: parsed.assumedTimeZone,
        hasDate: parsed.hasDate,
        hasTime: parsed.hasTime,
        ...sourceFields(reading),
      }
    },
  }

  return [timeNow, timeConvert, timeDiff, dateAdd, timeParse]
}

export async function apply(ctx, rawConfig = {}, deps = {}) {
  const config = normalizeConfig(rawConfig)
  const clock = createTimeSource(config, { ...deps, logger: ctx.logger })
  const monoNow = deps.monoNow ?? (() => performance.now())
  const deviceNow = deps.now ?? (() => Date.now())
  const samples = new WeakMap()

  const projection = await ctx.sessionProjections.register({
    key: 'dshTimeSense',
    stateVersion: 2,
    stateSchema: { parse: (value) => value },
    init: (header) => createTimeState(header),
    apply: (state, event) => applyTimeEvent(state, event),
  })

  for (const tool of makeTools(config, clock)) {
    ctx.effect(() => ctx.tools.register(tool), `dsh-time-sense: tool ${tool.name}`)
  }

  ctx.inject(['skills'], (skillsCtx) => {
    const content = readSkillBody()
    skillsCtx.effect(() => skillsCtx.skills.register({
      name: 'time',
      description: TIME_SKILL_DESCRIPTION,
      content,
      resourceBase: { kind: 'directory', path: TIME_SKILL_DIR },
      source: 'runtime',
    }), 'dsh-time-sense: skill time')
  })

  ctx.on('agent/pre-step', async (payload, next) => {
    const decision = await next()
    if (decision.kind !== 'enter' || payload.signal?.aborted) return decision
    const incoming = Array.isArray(decision.messages) ? decision.messages : []
    const messages = config.dedupeBuiltin
      ? incoming.filter((message) => message?.source?.kind !== BUILTIN_TIME_KIND)
      : [...incoming]
    const hasFreshUser = messages.some((message) => message?.role === 'user' && message?.source?.kind === 'user')
    const mono = monoNow()
    const state = projection.stateOf(payload.agent.session)
    const cached = samples.get(payload.agent)
    let shouldSample = false
    if (config.contextMode === 'once') {
      shouldSample = cached === undefined && state?.timeSenseInjected !== true
    } else if (cached === undefined) {
      shouldSample = true
    } else if (config.contextMode === 'every-step' || config.refreshIntervalMs === 0) {
      shouldSample = true
    } else if (hasFreshUser && config.refreshOnNewUserMessage) {
      shouldSample = true
    } else if (mono - cached.at >= config.refreshIntervalMs) {
      shouldSample = true
    }
    let reading = null
    let sourceError = null
    if (shouldSample || config.refreshOnMinuteBoundary) {
      try {
        reading = await clock.getNow()
      } catch (err) {
        sourceError = err
      }
    }
    if (config.contextMode !== 'once' && config.refreshOnMinuteBoundary && reading !== null && cached !== undefined && !shouldSample) {
      if (Math.floor(reading.epochMs / 60000) !== Math.floor(cached.minute ?? 0)) shouldSample = true
    }
    if (shouldSample) {
      let text
      if (sourceError !== null || reading === null) {
        text = renderTimeUnavailable(sourceError?.message ?? 'time source returned no reading')
        samples.set(payload.agent, { at: mono, text })
      } else {
        const sourceLabel = describeTimeSource(reading, {
          timeZone: config.timeZone,
          use24Hour: config.use24Hour,
        })
        text = renderTimeContext(reading.epochMs, state, {
          timeZone: config.timeZone,
          use24Hour: config.use24Hour,
          chineseWeekday: config.chineseWeekday,
          showElapsed: config.showElapsed,
          hasFreshUser,
          sourceLabel,
          elapsedNow: deviceNow(),
        })
        samples.set(payload.agent, { at: mono, text, minute: Math.floor(reading.epochMs / 60000) })
      }
      messages.push(createTimeMessage(text))
    }
    return { ...decision, messages }
  }, { prepend: true })

  if (config.confirmOnWeb) {
    const webTools = new Set(config.webSearchTools)
    const notifiedSteps = new WeakSet()
    ctx.on('tools/post-execute', async (exec, _result, next) => {
      const decision = await next()
      if (!webTools.has(exec?.name)) return decision
      if (exec.toolStep !== undefined && notifiedSteps.has(exec.toolStep)) return decision
      let text
      try {
        const reading = await clock.getNow()
        const state = exec.agent?.session ? projection.stateOf(exec.agent.session) : {}
        const sourceLabel = describeTimeSource(reading, {
          timeZone: config.timeZone,
          use24Hour: config.use24Hour,
        })
        text = renderTimeContext(reading.epochMs, state, {
          timeZone: config.timeZone,
          use24Hour: config.use24Hour,
          chineseWeekday: config.chineseWeekday,
          showElapsed: config.showElapsed,
          hasFreshUser: false,
          sourceLabel,
          elapsedNow: deviceNow(),
        })
      } catch (err) {
        text = renderTimeUnavailable(err?.message ?? 'time source returned no reading')
      }
      if (exec.toolStep !== undefined) notifiedSteps.add(exec.toolStep)
      const message = createTimeMessage(text)
      if (decision.kind === 'accept' || decision.kind === 'block') {
        return { ...decision, additionalContexts: [...(decision.additionalContexts ?? []), message] }
      }
      return decision
    })
  }

  ctx.logger?.info?.(
    `dsh-time-sense: active (timeZone ${config.timeZone}, contextMode ${config.contextMode}, confirmOnWeb ${config.confirmOnWeb}, timeSource ${config.timeSource}${config.timeSource === 'official' ? `, officialTimeUrls ${config.officialTimeUrls.join(',')}, fallbackMode ${config.fallbackMode}, cacheTtlMs ${config.cacheTtlMs}` : ''})`,
  )
}
