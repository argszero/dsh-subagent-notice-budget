import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import {
  allocate,
  apply,
  capBatch,
  Config,
  DEFAULTS,
  inject,
  MARKER,
  name as pluginName,
  resolveSettings,
  SETTLED_KIND,
  sliceText,
} from '../lib/index.js'

/** The exact dispatch shape of Cordis `waterfall` and `emit`, reduced to what a test needs. */
function makeContext() {
  const hooks = []
  const registrations = []
  const observers = []
  const ctx = {
    hooks,
    registrations,
    observers,
    on(event, callback, options) {
      if (event === 'session/event') {
        observers.push(callback)
        return () => {}
      }
      assert.equal(event, 'agent/pre-step')
      registrations.push(options)
      if (options?.prepend) hooks.unshift(callback)
      else hooks.push(callback)
      return () => {}
    },
    /** Publish one committed session event to every registered observer. */
    emit(session, event) {
      for (const observer of observers) observer(session, event)
    },
  }
  return ctx
}

/** Run a pre-step waterfall whose innermost step returns `inner()`. */
async function dispatch(hooks, payload, inner = () => ({ kind: 'enter', messages: payload.messages })) {
  const queue = [...hooks]
  const step = () => {
    const callback = queue.shift()
    if (!callback) return inner()
    let called = false
    const next = () => {
      if (called) throw new Error('next() called multiple times')
      called = true
      return step()
    }
    return callback(payload, next)
  }
  return step()
}

const SUMMARY = 'Background subagent sub-1 finished and will do no further work unless you send it more.'

/** A settlement notice shaped exactly as the shipped manager builds one. */
function notice({
  child = 'sub-1',
  summary = SUMMARY,
  closing = null,
  structured,
  diagnostic,
  id = 'm1',
  stopReason = 'completed',
} = {}) {
  const content = [{ type: 'text', text: summary }]
  if (closing === null) content.push({ type: 'text', text: 'It left no closing message.' })
  else content.push({ type: 'text', text: 'Its closing message:' }, ...closing.map(text => ({ type: 'text', text })))
  if (structured !== undefined) content.push({ type: 'text', text: `Structured result: ${JSON.stringify(structured)}` })
  if (diagnostic !== undefined) content.push({ type: 'text', text: diagnostic })
  return {
    id,
    role: 'user',
    content,
    source: { kind: SETTLED_KIND, form: 'notice', summary, stopReason, senderSessionId: child },
  }
}

/** Billable characters of one message: everything after its first text block. */
function billable(message) {
  const blocks = message.content.slice(1)
  return blocks.reduce((sum, block) => sum + (typeof block.text === 'string' ? block.text.length : 0), 0)
}

function textOf(message) {
  return message.content.map(block => (typeof block.text === 'string' ? block.text : '')).join('\n')
}

const BIG = 'A'.repeat(60000) + 'TAILMARK' + 'B'.repeat(20000)

test('the plugin announces the name the loader reports and asks for no service', () => {
  assert.equal(pluginName, 'subagent-notice-budget')
  assert.deepEqual([...inject], [])
})

test('apply registers one outer pre-step layer', () => {
  const ctx = makeContext()
  apply(ctx)
  assert.equal(ctx.hooks.length, 1)
  assert.deepEqual(ctx.registrations, [{ prepend: true }])
})

test('a batch with no settlement notice passes through as the same array', async () => {
  const ctx = makeContext()
  apply(ctx)
  const plain = { id: 'u1', role: 'user', content: [{ type: 'text', text: 'hello' }], source: { kind: 'user' } }
  const payload = { messages: [plain], turn: 1, step: 1, signal: new AbortController().signal }
  const decision = await dispatch(ctx.hooks, payload)
  assert.equal(decision.kind, 'enter')
  assert.equal(decision.messages, payload.messages)
})

test('a notice that already fits keeps its identity', async () => {
  const ctx = makeContext()
  apply(ctx)
  const small = notice({ closing: ['done'] })
  const payload = { messages: [small], turn: 1, step: 1, signal: new AbortController().signal }
  const decision = await dispatch(ctx.hooks, payload)
  assert.equal(decision.messages, payload.messages)
  assert.equal(decision.messages[0], small)
})

test('an oversized closing message is capped inside the per-notice budget', async () => {
  const ctx = makeContext()
  apply(ctx)
  const message = notice({ closing: [BIG] })
  const payload = { messages: [message], turn: 1, step: 1, signal: new AbortController().signal }
  const decision = await dispatch(ctx.hooks, payload)
  const capped = decision.messages[0]
  assert.notEqual(capped, message)
  assert.ok(billable(capped) <= DEFAULTS.maxNoticeChars, `billable ${billable(capped)}`)
  const text = textOf(capped)
  assert.ok(text.includes(MARKER))
  // Both ends of the child's text survive: it opens with A and closes with B.
  assert.ok(text.includes('A'.repeat(100)))
  assert.ok(text.includes('B'.repeat(100)))
  const elided = text.match(/(\d+) characters elided/)
  assert.ok(elided, 'marker states how much was elided')
  assert.ok(Number(elided[1]) > 50000)
})

test('the capping never alters what identifies the notice', async () => {
  const ctx = makeContext()
  apply(ctx)
  const message = notice({ closing: [BIG], id: 'm-42', child: 'sub-9', stopReason: 'max-tokens' })
  const payload = { messages: [message], turn: 1, step: 1, signal: new AbortController().signal }
  const capped = (await dispatch(ctx.hooks, payload)).messages[0]
  assert.equal(capped.id, 'm-42')
  assert.equal(capped.role, 'user')
  assert.equal(capped.source, message.source)
  assert.deepEqual(capped.source, {
    kind: 'subagent-settled',
    form: 'notice',
    summary: SUMMARY,
    stopReason: 'max-tokens',
    senderSessionId: 'sub-9',
  })
  assert.equal(capped.content[0].text, SUMMARY)
  assert.equal(capped.content[1].text, 'Its closing message:')
})

test('a short diagnostic survives while the closing text absorbs the cut', async () => {
  const ctx = makeContext()
  apply(ctx)
  const message = notice({
    closing: [BIG],
    structured: { ok: true },
    diagnostic: 'Subagent failure (provider: DSH SDK; stage: session-run; category: child-error)',
  })
  const payload = { messages: [message], turn: 1, step: 1, signal: new AbortController().signal }
  const capped = (await dispatch(ctx.hooks, payload)).messages[0]
  const texts = capped.content.map(block => block.text)
  assert.ok(texts.includes('Subagent failure (provider: DSH SDK; stage: session-run; category: child-error)'))
  assert.ok(texts.includes(`Structured result: ${JSON.stringify({ ok: true })}`))
  assert.ok(billable(capped) <= DEFAULTS.maxNoticeChars)
})

test('a notice exactly at the budget is left alone', async () => {
  const settings = { ...DEFAULTS, maxNoticeChars: 4000, maxBatchChars: 4000 }
  const head = 'Its closing message:'
  const filler = 'x'.repeat(4000 - head.length)
  const message = notice({ closing: [filler] })
  assert.equal(billable(message), 4000)
  const out = capBatch([message], settings)
  assert.equal(out[0], message)
})

test('a starved budget still keeps the summary line and says how much it dropped', async () => {
  const ctx = makeContext()
  apply(ctx, { maxNoticeChars: 220, maxBatchChars: 220 })
  const message = notice({ closing: [BIG] })
  const payload = { messages: [message], turn: 1, step: 1, signal: new AbortController().signal }
  const capped = (await dispatch(ctx.hooks, payload)).messages[0]
  // The one block the parent cannot do without: what happened to the child.
  assert.equal(capped.content[0].text, SUMMARY)
  assert.equal(capped.content[1].text, 'Its closing message:')
  const marker = capped.content.at(-1).text
  assert.ok(marker.includes(MARKER))
  assert.ok(/\d+ dropped/.test(marker))
})

test('three children settling at once share the batch budget', async () => {
  const ctx = makeContext()
  apply(ctx)
  const batch = [1, 2, 3].map(child => notice({ child: `sub-${child}`, id: `m${child}`, closing: ['Z'.repeat(90000)] }))
  const payload = { messages: batch, turn: 1, step: 1, signal: new AbortController().signal }
  const decision = await dispatch(ctx.hooks, payload)
  assert.equal(decision.messages.length, 3)
  const total = decision.messages.reduce((sum, message) => sum + billable(message), 0)
  assert.ok(total <= DEFAULTS.maxBatchChars, `batch billable ${total}`)
  // Every child still settles visibly: its summary block and source survive by identity.
  for (let index = 0; index < batch.length; index++) {
    assert.equal(decision.messages[index].content[0], batch[index].content[0])
    assert.equal(decision.messages[index].source, batch[index].source)
  }
})

test('one huge notice does not starve two small ones', () => {
  const settings = { ...DEFAULTS }
  const big = notice({ child: 'a', id: 'a1', closing: [BIG] })
  const small = notice({ child: 'b', id: 'b1', closing: ['short answer'] })
  const tiny = notice({ child: 'c', id: 'c1', closing: ['ok'] })
  const out = capBatch([big, small, tiny], settings)
  assert.equal(out[0].content.length < big.content.length + 2, true)
  assert.equal(out[1], small)
  assert.equal(out[2], tiny)
})

test('non-text blocks are carried through untouched', () => {
  const settings = { ...DEFAULTS }
  const message = notice({ closing: [BIG] })
  const image = { type: 'image', source: { kind: 'attachment', id: 'img-1' } }
  message.content.push(image)
  const out = capBatch([message], settings)
  assert.ok(out[0].content.includes(image))
})

test('a rejected decision is returned as the same object', async () => {
  const ctx = makeContext()
  apply(ctx)
  const rejected = { kind: 'reject' }
  const payload = { messages: [notice({ closing: [BIG] })], turn: 1, step: 1, signal: new AbortController().signal }
  const decision = await dispatch(ctx.hooks, payload, () => rejected)
  assert.equal(decision, rejected)
})

test('messages appended by an inner listener keep their place', async () => {
  const ctx = makeContext()
  apply(ctx)
  const inner = { id: 'ctx', role: 'user', content: [{ type: 'text', text: 'runtime context' }], source: { kind: 'runtime-context' } }
  const payload = { messages: [notice({ closing: [BIG] })], turn: 1, step: 1, signal: new AbortController().signal }
  const decision = await dispatch(ctx.hooks, payload, () => ({
    kind: 'enter',
    messages: [...payload.messages, inner],
  }))
  assert.equal(decision.messages.length, 2)
  assert.equal(decision.messages[1], inner)
  assert.ok(billable(decision.messages[0]) <= DEFAULTS.maxNoticeChars)
})

test('the listener calls next() exactly once', async () => {
  const ctx = makeContext()
  apply(ctx)
  const payload = { messages: [notice({ closing: [BIG] })], turn: 1, step: 1, signal: new AbortController().signal }
  await dispatch(ctx.hooks, payload) // the harness throws on a second next()
})

test('slicing never leaves a lone surrogate behind', () => {
  const text = '😀'.repeat(500) // each emoji is a surrogate pair in UTF-16
  // Both parities on both ends: a cut that happens to be even is the case a
  // UTF-16 slice survives by luck, so the matrix covers odd heads and tails.
  for (const [head, tail] of [[3, 4], [4, 5], [1, 1], [7, 2], [2, 7]]) {
    const cut = sliceText(text, head, tail)
    assert.equal(Array.from(cut).length, head + tail, `code points head=${head} tail=${tail}`)
    assert.equal(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(cut), false, `high surrogate head=${head}`)
    assert.equal(/(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(cut), false, `low surrogate tail=${tail}`)
  }
  assert.equal(sliceText(text, 3, 4), '😀'.repeat(7))
})

test('a capped emoji notice stays valid UTF-16', async () => {
  const ctx = makeContext()
  apply(ctx)
  const message = notice({ closing: ['🙂'.repeat(9000)] })
  const payload = { messages: [message], turn: 1, step: 1, signal: new AbortController().signal }
  const capped = (await dispatch(ctx.hooks, payload)).messages[0]
  const text = textOf(capped)
  assert.equal(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(text), false)
  assert.equal(/(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(text), false)
})

test('sliceText returns the original when it already fits', () => {
  assert.equal(sliceText('abc', 2, 2), 'abc')
})

test('allocate settles small items and redistributes the rest', () => {
  const allowances = allocate([70000, 500, 200], 8000)
  assert.equal(allowances[1], 500)
  assert.equal(allowances[2], 200)
  assert.equal(allowances[0], 7300)
  assert.ok(allowances.reduce((a, b) => a + b, 0) <= 8000)
})

test('allocate hands out nothing when the budget is zero', () => {
  assert.deepEqual(allocate([10, 20], 0), [0, 0])
})

test('config defaults apply when the row carries none', () => {
  assert.deepEqual(Config['~standard'].validate(undefined).value, { ...DEFAULTS })
  assert.deepEqual(resolveSettings(null), { ...DEFAULTS })
})

test('config rejects values the loader should not accept', () => {
  const bad = [
    { maxNoticeChars: 10 },
    { maxNoticeChars: 'big' },
    { maxBatchChars: 1.5 },
    { headShare: 2 },
    { archiveDir: 7 },
    { maxNoticeChar: 100 },
  ]
  for (const value of bad) {
    const result = Config['~standard'].validate(value)
    assert.ok(Array.isArray(result.issues) && result.issues.length > 0, JSON.stringify(value))
  }
  const good = Config['~standard'].validate({ maxNoticeChars: 4000, headShare: 0.5 })
  assert.deepEqual(good.value, { ...DEFAULTS, maxNoticeChars: 4000, headShare: 0.5 })
})

test('a configured archive keeps the full text and names the file', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'notice-budget-'))
  try {
    const ctx = makeContext()
    apply(ctx, { archiveDir: dir })
    const message = notice({ closing: [BIG] })
    const payload = { messages: [message], turn: 1, step: 1, signal: new AbortController().signal }
    const capped = (await dispatch(ctx.hooks, payload)).messages[0]
    const marker = capped.content.at(-1).text
    assert.ok(marker.includes(dir))
    const file = marker.match(/archived at (\S+)\.$/)[1]
    const archived = readFileSync(file, 'utf8')
    assert.ok(archived.includes('TAILMARK'))
    assert.equal(archived.length > 80000, true)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('an unwritable archive fails open and says so', async () => {
  const ctx = makeContext()
  // A path under a regular file can never be created as a directory.
  apply(ctx, { archiveDir: '/dev/null/not-a-directory' })
  const message = notice({ closing: [BIG] })
  const payload = { messages: [message], turn: 1, step: 1, signal: new AbortController().signal }
  const capped = (await dispatch(ctx.hooks, payload)).messages[0]
  const marker = capped.content.at(-1).text
  assert.ok(marker.includes('could not be archived'))
  assert.ok(billable(capped) <= DEFAULTS.maxNoticeChars)
})

test('a decision carrying startsRequestSeries keeps it', async () => {
  const ctx = makeContext()
  apply(ctx)
  const payload = { messages: [notice({ closing: [BIG] })], turn: 1, step: 1, signal: new AbortController().signal }
  const decision = await dispatch(ctx.hooks, payload, () => ({
    kind: 'enter',
    messages: payload.messages,
    startsRequestSeries: true,
  }))
  assert.equal(decision.startsRequestSeries, true)
})

test('a notice with no closing text is never touched', () => {
  const message = notice()
  assert.equal(capBatch([message], { ...DEFAULTS })[0], message)
})

test('the omitClosingText variant is recognised and left alone', () => {
  const summary = 'Background subagent sub-2 finished and will do no further work unless you send it more.'
  const message = {
    id: 'm2',
    role: 'user',
    content: [
      { type: 'text', text: summary },
      { type: 'text', text: 'It sent you a message just before finishing, so its closing message is omitted.' },
    ],
    source: { kind: SETTLED_KIND, form: 'notice', summary, senderSessionId: 'sub-2' },
  }
  assert.equal(capBatch([message], { ...DEFAULTS })[0], message)
})
