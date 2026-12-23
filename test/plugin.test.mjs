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
  await apply(ctx, { timeZone: 'Asia/Shanghai' })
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
  await apply(ctx, { timeZone: 'Asia/Shanghai', refreshIntervalMs: 0 })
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
  assert.equal(text.split('\n').length, 4)
})

function formatToday() {
  const now = new Date()
  const y = now.getFullYear()
  const m = String(now.getMonth() + 1).padStart(2, '0')
  const d = String(now.getDate()).padStart(2, '0')
  return `${y}-${m}-${d}`
}
