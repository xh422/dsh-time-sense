import test from 'node:test'
import assert from 'node:assert/strict'
import { apply } from '../index.js'

function createCtx(state) {
  const handlers = []
  const tools = []
  const effects = []
  const skills = []
  const ctx = {
    sessionProjections: {
      async register(definition) {
        assert.equal(definition.key, 'dshTimeSense')
        return { stateOf: () => state }
      },
    },
    tools: {
      register(tool) {
        tools.push(tool)
        return () => {}
      },
    },
    inject(_services, callback) {
      callback({
        effect(fn) {
          return fn()
        },
        skills: {
          register(skill) {
            skills.push(skill)
            return () => {}
          },
        },
      })
    },
    effect(fn, label) {
      effects.push(label)
      return fn()
    },
    on(event, listener, options) {
      handlers.push({ event, listener, options })
    },
    logger: { info() {} },
  }
  return { ctx, handlers, tools, effects, skills }
}

test('registers the five time tools and the time skill', async () => {
  const { ctx, tools, skills } = createCtx({})
  await apply(ctx, { timeZone: 'Asia/Shanghai', timeSource: 'device' })
  assert.deepEqual(
    tools.map((tool) => tool.name).sort(),
    ['date_add', 'time_convert', 'time_diff', 'time_now', 'time_parse'],
  )
  assert.equal(skills.length, 1)
  assert.equal(skills[0].name, 'time')
  assert.equal(skills[0].source, 'runtime')
  assert.match(skills[0].content, /time_now/)
  assert.equal(skills[0].resourceBase.kind, 'directory')
})

test('pre-step replaces the built-in time-context reminder with one time-sense reminder', async () => {
  const state = {
    sessionCreatedAt: Date.now() - 60 * 60 * 1000,
    firstUserAt: Date.now() - 50 * 60 * 1000,
    lastUserAt: Date.now() - 60 * 1000,
    activityBeforeLastUserAt: null,
    lastActivityAt: Date.now() - 5 * 1000,
  }
  const { ctx, handlers } = createCtx(state)
  await apply(ctx, { timeZone: 'Asia/Shanghai', refreshIntervalMs: 0, timeSource: 'device' })
  const handler = handlers.find((item) => item.event === 'agent/pre-step')
  assert.equal(handler.options.prepend, true)

  const claimed = {
    id: 'u1',
    role: 'user',
    content: [{ type: 'text', text: 'hello' }],
    source: { kind: 'user' },
  }
  const builtin = {
    id: 't1',
    role: 'user',
    content: [{ type: 'text', text: '<system-reminder>old</system-reminder>' }],
    source: { kind: 'time-context', form: 'snapshot', sections: [] },
  }
  const decision = { kind: 'enter', messages: [claimed, builtin] }
  const result = await handler.listener(
    { agent: { session: {} }, signal: { aborted: false } },
    async () => decision,
  )
  assert.equal(result.kind, 'enter')
  assert.equal(result.messages.filter((message) => message.source.kind === 'time-context').length, 0)
  const injected = result.messages.filter((message) => message.source.kind === 'dsh-time-sense')
  assert.equal(injected.length, 1)
  assert.equal(injected[0].role, 'user')
  const text = injected[0].content[0].text
  assert.match(text, /^<system-reminder>\nCurrent time: /)
  assert.match(text, /Asia\/Shanghai/)
  assert.match(text, new RegExp(formatToday()))
  assert.match(text, /未校准 \(device clock\)/)
  assert.equal(text.split('\n').length, 4)
})

function fakeFetch({ body = '', date = null, contentType = 'text/html', ok = true, status = 200 } = {}) {
  return async () => {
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
}

function fakeDeps(fetchImpl, { deviceNow = Date.UTC(2000, 0, 1), mono = 1000 } = {}) {
  const clockState = { mono }
  return {
    deps: {
      fetch: fetchImpl,
      now: () => deviceNow,
      monoNow: () => clockState.mono,
      logger: { info() {}, warn() {} },
    },
    clockState,
    deviceNow,
  }
}

test('official time drives time_now and injected context instead of the device clock', async () => {
  const state = {
    sessionCreatedAt: null,
    firstUserAt: null,
    lastUserAt: null,
    activityBeforeLastUserAt: null,
    lastActivityAt: null,
  }
  const { ctx, handlers, tools } = createCtx(state)
  const deps = fakeDeps(fakeFetch({ date: 'Wed, 23 Dec 2026 15:30:00 GMT' }))
  await apply(ctx, {
    timeZone: 'Asia/Shanghai',
    refreshIntervalMs: 0,
    timeSource: 'official',
    officialTimeUrls: ['https://time.example.test/'],
    cacheTtlMs: 600000,
    fallbackMode: 'strict',
  }, deps.deps)
  const nowTool = tools.find((tool) => tool.name === 'time_now')
  const reading = await nowTool.execute({})
  assert.equal(reading.local, '2026-12-23 23:30:00')
  assert.equal(reading.calibrated, true)
  assert.equal(reading.timeSource, 'official')
  assert.equal(reading.sourceUrl, 'https://time.example.test/')
  const parseTool = tools.find((tool) => tool.name === 'time_parse')
  const parsed = await parseTool.execute({ text: '明天' })
  assert.equal(parsed.local, '2026-12-24 00:00:00')
  assert.equal(parsed.calibrated, true)
  assert.equal(parsed.timeSource, 'official')
  const handler = handlers.find((item) => item.event === 'agent/pre-step')
  const result = await handler.listener(
    { agent: { session: {} }, signal: { aborted: false } },
    async () => ({ kind: 'enter', messages: [] }),
  )
  const text = result.messages[0].content[0].text
  assert.match(text, /2026-12-23 23:30:00/)
  assert.match(text, /official time, synced 23:30:00/)
  assert.doesNotMatch(text, /2000-01-01/)
})

test('strict official failure injects an explicit error and refuses device time', async () => {
  const { ctx, handlers, tools } = createCtx({})
  const deps = fakeDeps(fakeFetch({ ok: false, status: 503 }), { deviceNow: Date.UTC(2020, 0, 2, 3, 4, 5) })
  await apply(ctx, {
    timeZone: 'Asia/Shanghai',
    timeSource: 'official',
    officialTimeUrls: ['https://time.example.test/'],
    fallbackMode: 'strict',
  }, deps.deps)
  const nowTool = tools.find((tool) => tool.name === 'time_now')
  await assert.rejects(() => nowTool.execute({}), /official time unavailable/i)
  const handler = handlers.find((item) => item.event === 'agent/pre-step')
  const result = await handler.listener(
    { agent: { session: {} }, signal: { aborted: false } },
    async () => ({ kind: 'enter', messages: [] }),
  )
  const text = result.messages[0].content[0].text
  assert.match(text, /Official time unavailable:/)
  assert.match(text, /Device clock fallback is disabled \(strict mode\)/)
  assert.doesNotMatch(text, /2020-01-02/)
})

test('downgrade mode uses and marks the device clock as uncalibrated when official time fails', async () => {
  const { ctx, handlers } = createCtx({})
  const deps = fakeDeps(fakeFetch({ ok: false, status: 503 }), { deviceNow: Date.UTC(2020, 0, 2, 3, 4, 5) })
  await apply(ctx, {
    timeZone: 'Asia/Shanghai',
    timeSource: 'official',
    officialTimeUrls: ['https://time.example.test/'],
    fallbackMode: 'downgrade',
  }, deps.deps)
  const handler = handlers.find((item) => item.event === 'agent/pre-step')
  const result = await handler.listener(
    { agent: { session: {} }, signal: { aborted: false } },
    async () => ({ kind: 'enter', messages: [] }),
  )
  const text = result.messages[0].content[0].text
  assert.match(text, /2020-01-02 11:04:05/)
  assert.match(text, /未校准 \(official time unavailable; device clock fallback\)/)
})

test('configuration rejects non-HTTPS official time URLs', async () => {
  const { ctx } = createCtx({})
  await assert.rejects(
    () => apply(ctx, { timeSource: 'official', officialTimeUrls: ['http://time.example.test/'] }),
    /must use https/,
  )
})

test('default contextMode injects the reminder once per conversation session', async () => {
  const state = {
    sessionCreatedAt: Date.UTC(2026, 11, 24, 0, 0, 0),
    firstUserAt: Date.UTC(2026, 11, 24, 0, 0, 1),
    lastUserAt: Date.UTC(2026, 11, 24, 0, 0, 1),
    activityBeforeLastUserAt: null,
    lastActivityAt: Date.UTC(2026, 11, 24, 0, 0, 2),
    timeSenseInjected: false,
  }
  const { ctx, handlers } = createCtx(state)
  const deps = fakeDeps(fakeFetch({ date: 'Thu, 24 Dec 2026 00:00:03 GMT' }))
  await apply(ctx, { timeZone: 'Asia/Shanghai', timeSource: 'device' }, deps.deps)
  const handler = handlers.find((item) => item.event === 'agent/pre-step')
  const agent = { session: {} }
  const freshUser = { id: 'u1', role: 'user', content: [{ type: 'text', text: 'hi' }], source: { kind: 'user' } }

  const first = await handler.listener(
    { agent, signal: { aborted: false } },
    async () => ({ kind: 'enter', messages: [freshUser] }),
  )
  assert.equal(first.messages.filter((message) => message.source.kind === 'dsh-time-sense').length, 1)

  const second = await handler.listener(
    { agent, signal: { aborted: false } },
    async () => ({ kind: 'enter', messages: [freshUser] }),
  )
  assert.equal(second.messages.filter((message) => message.source.kind === 'dsh-time-sense').length, 0)

  const restored = createCtx({ ...state, timeSenseInjected: true })
  await apply(restored.ctx, { timeZone: 'Asia/Shanghai', timeSource: 'device' }, deps.deps)
  const restoredHandler = restored.handlers.find((item) => item.event === 'agent/pre-step')
  const resumed = await restoredHandler.listener(
    { agent: { session: {} }, signal: { aborted: false } },
    async () => ({ kind: 'enter', messages: [] }),
  )
  assert.equal(resumed.messages.filter((message) => message.source.kind === 'dsh-time-sense').length, 0)
})

test('post-execute appends one time confirmation after a web search tool call', async () => {
  const state = {
    sessionCreatedAt: Date.UTC(2026, 11, 24, 0, 0, 0),
    firstUserAt: Date.UTC(2026, 11, 24, 0, 0, 1),
    lastUserAt: Date.UTC(2026, 11, 24, 0, 0, 1),
    activityBeforeLastUserAt: null,
    lastActivityAt: Date.UTC(2026, 11, 24, 0, 0, 2),
    timeSenseInjected: false,
  }
  const { ctx, handlers } = createCtx(state)
  const deps = fakeDeps(fakeFetch({ date: 'Thu, 24 Dec 2026 00:00:03 GMT' }))
  await apply(ctx, { timeZone: 'Asia/Shanghai', timeSource: 'device', contextMode: 'once' }, deps.deps)
  const post = handlers.find((item) => item.event === 'tools/post-execute')
  assert.ok(post)
  const toolStep = {}
  const exec = { name: 'web_search', agent: { session: {} }, toolStep }
  const first = await post.listener(exec, { isError: false }, async () => ({ kind: 'accept' }))
  assert.equal(first.kind, 'accept')
  assert.equal(first.additionalContexts.length, 1)
  assert.equal(first.additionalContexts[0].source.kind, 'dsh-time-sense')
  assert.match(first.additionalContexts[0].content[0].text, /Current time: /)

  const second = await post.listener(exec, { isError: false }, async () => ({ kind: 'accept' }))
  assert.equal(second.additionalContexts, undefined)

  const other = await post.listener(
    { name: 'read_image', agent: { session: {} }, toolStep: {} },
    { isError: false },
    async () => ({ kind: 'accept' }),
  )
  assert.equal(other.additionalContexts, undefined)
})

function formatToday() {
  const now = new Date()
  const y = now.getFullYear()
  const m = String(now.getMonth() + 1).padStart(2, '0')
  const d = String(now.getDate()).padStart(2, '0')
  return `${y}-${m}-${d}`
}
