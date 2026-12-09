/**
 * Keep a background subagent's settlement notice inside a character budget
 * before the parent's next request carries it, and tell the parent how far a
 * child that stopped early had got.
 *
 * A settling child hands its direct parent one user-role notice built by
 * `createSettlementMessage` in `@deepseek-ai/dsh-subagent`: the runtime's own
 * one-line account of how the child ended, then the child's nonempty closing
 * text blocks verbatim, then an optional `Structured result: <JSON>` block and
 * an optional diagnostic. Only the first block is bounded by construction; the
 * rest carry whatever the child produced, so one 80,000-character closing
 * message becomes an 80,000-character user message in the parent's next
 * request, and three children finishing while the parent is busy land all
 * three in the same request.
 *
 * The seam is `agent/pre-step`. That waterfall hands a listener the messages a
 * step has claimed and accepts a replacement batch, and the agent loop appends
 * the decision's own `messages` to the Session — so capping here bounds both
 * the request and the durable record, which matters because an uncapped notice
 * left in the log is replayed into every later request of that Session.
 *
 * The same seam answers the second half of the report: a child that stopped
 * early is torn down before its notice is built, so by the time the notice
 * exists nothing can be read off the child. Its committed `tool/call` and
 * `tool/result` events are counted as they are published, though, and the
 * count survives the child's disposal. A stop notice therefore gains one line
 * saying how many tool calls the child made before it stopped — the fact the
 * parent needs in order to decide between retrying, reading the child's
 * partial work, and taking the task over. A child this process never observed
 * (an external provider, a resumed session) leaves the notice untouched.
 *
 * The cap never touches what identifies the notice. `source` (`kind`, `form`,
 * `summary`, and where the line declares it, `stopReason` and
 * `senderSessionId`), `id` and `role` pass through unchanged, the first block
 * keeps the runtime's own account of how the child ended, and block text is
 * cut at code-point boundaries so a slice never splits a surrogate pair. What
 * is elided is counted and stated in one marker block.
 *
 * @module @argszero/dsh-subagent-notice-budget
 */

import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

/** Cordis plugin name, as the loader reports it. */
export const name = 'subagent-notice-budget'

/** No service is required: the step's own decision and the event feed are the whole input. */
export const inject = []

/** Source kind the subagent manager stamps on a settlement notice. */
export const SETTLED_KIND = 'subagent-settled'

/** Prefix of the block this plugin adds, so a reader can find it. */
export const MARKER = '[subagent-notice-budget]'

/**
 * Prefix of the progress block. It is also the guard that keeps a second pass
 * over the same notice from adding a third one.
 */
export const PROGRESS_PREFIX = `${MARKER} Before it stopped, the child`

/** Sessions whose tool activity is remembered; the oldest entry is dropped first. */
export const MAX_TRACKED_SESSIONS = 128

/** Settings applied when the mounted row carries no config. */
export const DEFAULTS = Object.freeze({
  maxNoticeChars: 8000,
  maxBatchChars: 20000,
  headShare: 0.6,
  archiveDir: '',
  progress: 'failures',
})

/** Smallest value `maxNoticeChars` / `maxBatchChars` may take. */
const MIN_BUDGET = 200

/** Values the `progress` setting accepts. */
const PROGRESS_MODES = ['failures', 'off']

/** Build a validation failure in the shape a Standard Schema reports. */
function fail(message) {
  return { issues: [{ message }] }
}

/**
 * Validate the mounted config.
 *
 * Hand-written rather than imported: the loader entry must not runtime-import
 * a package the tarball does not ship, and a plain install should not carry a
 * schema library for five keys. An unknown key is an issue rather than a
 * silent no-op, so a typo in a profile patch is reported instead of ignored.
 * @param value - whatever the loader read from the patch row.
 * @returns the resolved settings, or the issues that reject them.
 */
function validate(value) {
  if (value === undefined || value === null) return { value: { ...DEFAULTS } }
  if (typeof value !== 'object' || Array.isArray(value)) return fail('config must be an object')
  const settings = { ...DEFAULTS }
  const issues = []
  for (const [key, raw] of Object.entries(value)) {
    if (key === 'maxNoticeChars' || key === 'maxBatchChars') {
      if (!Number.isInteger(raw) || raw < MIN_BUDGET) {
        issues.push({ message: `${key} must be an integer of at least ${MIN_BUDGET}` })
        continue
      }
      settings[key] = raw
      continue
    }
    if (key === 'headShare') {
      if (typeof raw !== 'number' || !Number.isFinite(raw) || raw < 0 || raw > 1) {
        issues.push({ message: 'headShare must be a number between 0 and 1' })
        continue
      }
      settings.headShare = raw
      continue
    }
    if (key === 'archiveDir') {
      if (typeof raw !== 'string') {
        issues.push({ message: 'archiveDir must be a string' })
        continue
      }
      settings.archiveDir = raw
      continue
    }
    if (key === 'progress') {
      if (!PROGRESS_MODES.includes(raw)) {
        issues.push({ message: `progress must be one of ${PROGRESS_MODES.map(mode => `"${mode}"`).join(', ')}` })
        continue
      }
      settings.progress = raw
      continue
    }
    issues.push({ message: `unknown config key "${key}"` })
  }
  return issues.length > 0 ? { issues } : { value: settings }
}

/** Plugin settings, validated by the loader through `Config['~standard']`. */
export const Config = {
  '~standard': {
    version: 1,
    vendor: 'dsh-subagent-notice-budget',
    validate,
  },
}

/**
 * Remember how far each session got, from the events it commits.
 *
 * A session's committed events are the only record that outlives it: the
 * subagent manager disposes the child's activation handle before it builds the
 * settlement notice, so a notice-time lookup finds nothing. The feed carries
 * every session's events to an untagged listener (`@deepseek-ai/dsh-scope`
 * admits an untagged listener for every dispatch key), which is what lets a
 * root-mounted plugin see a child at all.
 *
 * The table is bounded: one entry per session id, oldest dropped first. A
 * parent with more than {@link MAX_TRACKED_SESSIONS} children between one
 * child's last tool call and its notice is the only case that can lose a
 * count, and it loses the count rather than the notice.
 * @param limit - how many sessions may be remembered at once.
 * @returns the ledger: `observe` one published event, `read` one session's count.
 */
export function createProgressLedger(limit = MAX_TRACKED_SESSIONS) {
  const entries = new Map()
  const bound = Number.isInteger(limit) && limit > 0 ? limit : MAX_TRACKED_SESSIONS
  return {
    /**
     * Fold one published session event into that session's entry.
     * @param session - the session the event belongs to.
     * @param event - the committed event, exactly as published.
     */
    observe(session, event) {
      const id = session !== null && typeof session === 'object' ? session.id : undefined
      if (typeof id !== 'string' || id === '') return
      if (event === null || typeof event !== 'object' || typeof event.type !== 'string') return
      let entry = entries.get(id)
      if (entry === undefined) {
        entry = { calls: 0, results: 0, failures: 0, lastTool: '' }
        entries.set(id, entry)
        if (entries.size > bound) {
          const oldest = entries.keys().next()
          if (oldest.done !== true) entries.delete(oldest.value)
        }
      }
      if (event.type === 'tool/call') {
        entry.calls += 1
        const label = toolLabel(event.data?.name)
        if (label !== '') entry.lastTool = label
        return
      }
      if (event.type !== 'tool/result') return
      entry.results += 1
      if (failedResult(event)) entry.failures += 1
    },
    /**
     * Read one session's count.
     * @param id - the session id to look up.
     * @returns a copy of the count, or `undefined` when no event was seen.
     */
    read(id) {
      const entry = typeof id === 'string' ? entries.get(id) : undefined
      return entry === undefined ? undefined : { ...entry }
    },
    /** How many sessions are remembered now. */
    size() {
      return entries.size
    },
  }
}

/** Whether one `tool/result` recorded a failed call. */
function failedResult(event) {
  const data = event.data
  if (data === null || typeof data !== 'object') return false
  if (data.error !== undefined && data.error !== null) return true
  const message = data.message
  return message !== null && typeof message === 'object' && message.isError === true
}

/**
 * Reduce a model-chosen tool name to something that fits one line.
 * The name reaches the parent's prompt, so it is stripped of the characters
 * that would let it reshape the sentence around it.
 */
function toolLabel(name) {
  if (typeof name !== 'string' || name.length === 0) return ''
  const reduced = name.replace(/[^A-Za-z0-9._:-]/g, '')
  return reduced.slice(0, 64)
}

/**
 * Register the event observer and the outer `agent/pre-step` layer.
 *
 * `{ prepend: true }` makes this the outermost waterfall layer: it runs first,
 * its `await next()` runs every other listener, and what comes back is the
 * fully assembled decision — including notices appended by listeners that ran
 * after this one.
 * @param ctx - the Cordis context this plugin is mounted in.
 * @param config - the validated row config.
 */
export function apply(ctx, config) {
  const settings = resolveSettings(config)
  const ledger = createProgressLedger()
  ctx.on('session/event', (session, event) => {
    ledger.observe(session, event)
  })
  ctx.on('agent/pre-step', async (_payload, next) => {
    const decision = await next()
    if (decision === null || typeof decision !== 'object') return decision
    if (decision.kind !== 'enter') return decision
    if (!Array.isArray(decision.messages)) return decision
    const messages = capBatch(decision.messages, settings, ledger)
    return messages === decision.messages ? decision : { ...decision, messages }
  }, { prepend: true })
}

/**
 * Settings for one mounted instance: the loader has already validated the row,
 * and a direct call without a config keeps the defaults.
 * @param config - the row config, validated or absent.
 * @returns the resolved settings.
 */
export function resolveSettings(config) {
  if (config === null || typeof config !== 'object') return { ...DEFAULTS }
  return { ...DEFAULTS, ...config }
}

/**
 * Cap every settlement notice in one step's claimed batch, and state the
 * progress of the ones that stopped early.
 *
 * Two budgets apply: `maxBatchChars` is shared by all notices a step carries,
 * so three children finishing at once cannot each spend the whole allowance,
 * and `maxNoticeChars` bounds any single notice. Both are first blocks of
 * their own — a notice keeps its summary line whatever the budget is — so a
 * starved batch still tells the parent that each child settled and how.
 *
 * Capping runs before the progress line is added, so the line survives a
 * budget that has nothing left: it is the one block that says what the child
 * achieved, and truncating it would leave the parent exactly as uninformed as
 * before.
 * @param messages - the messages the step is about to enter with.
 * @param settings - resolved settings.
 * @param ledger - the progress count, when one is being kept.
 * @returns the messages to enter with; the input array when nothing changed.
 */
export function capBatch(messages, settings, ledger = undefined) {
  const notices = []
  for (let index = 0; index < messages.length; index++) {
    const message = messages[index]
    if (!isSettlementNotice(message)) continue
    notices.push({ index, message, plan: planNotice(message) })
  }
  if (notices.length === 0) return messages
  const cappable = notices.filter(notice => notice.plan !== null)
  const allowances = allocate(cappable.map(notice => notice.plan.billable), settings.maxBatchChars)
  const next = messages.slice()
  let changed = false
  let position = 0
  for (const notice of notices) {
    let message = notice.message
    if (notice.plan !== null) {
      const budget = Math.min(allowances[position], settings.maxNoticeChars)
      position += 1
      const capped = capNotice(notice.plan, budget, settings)
      if (capped !== null) message = capped
    }
    const withProgress = addProgress(message, settings, ledger)
    if (message === notice.message && withProgress === message) continue
    next[notice.index] = withProgress
    changed = true
  }
  return changed ? next : messages
}

/** Whether one claimed message is a settlement notice. */
function isSettlementNotice(message) {
  if (message === null || typeof message !== 'object') return false
  const source = message.source
  return source !== null && typeof source === 'object' && source.kind === SETTLED_KIND
}

/**
 * Read one message as something to cap.
 *
 * The first text block is the runtime's own account of how the child ended and
 * is bounded by construction, so it is excluded from the billable size and
 * always kept. Everything after it — the child's closing text, the structured
 * JSON, the diagnostic — is billable.
 * @param message - one claimed message.
 * @returns the plan for this notice, or `null` when it has nothing to cap.
 */
function planNotice(message) {
  if (!isSettlementNotice(message)) return null
  const source = message.source
  const content = message.content
  if (!Array.isArray(content) || content.length === 0) return null
  const kept = content[0] !== null && typeof content[0] === 'object' && content[0].type === 'text' ? 0 : -1
  const billableBlocks = []
  for (let index = 0; index < content.length; index++) {
    if (index === kept) continue
    const block = content[index]
    if (block === null || typeof block !== 'object' || block.type !== 'text') continue
    if (typeof block.text !== 'string' || block.text.length === 0) continue
    billableBlocks.push({ index, block, size: block.text.length })
  }
  const billable = billableBlocks.reduce((sum, entry) => sum + entry.size, 0)
  if (billable === 0) return null
  return { message, source, content, kept, billableBlocks, billable }
}

/**
 * Append the child's observed progress to a notice that stopped early.
 *
 * Only a stop notice gains the block: a child that completed already told the
 * parent what it did, in its own words. A notice whose child this process
 * never observed is returned unchanged rather than filled with a zero the
 * plugin cannot vouch for.
 * @param message - the notice, capped or not.
 * @param settings - resolved settings.
 * @param ledger - the progress count, when one is being kept.
 * @returns the notice with one progress block, or the same message.
 */
function addProgress(message, settings, ledger) {
  if (settings.progress !== 'failures' || ledger === undefined) return message
  const source = message.source
  const stopReason = source.stopReason
  if (typeof stopReason !== 'string' || stopReason === 'completed') return message
  const content = message.content
  if (!Array.isArray(content)) return message
  for (const block of content) {
    if (block !== null && typeof block === 'object' && typeof block.text === 'string'
      && block.text.startsWith(PROGRESS_PREFIX)) return message
  }
  const entry = ledger.read(source.senderSessionId)
  if (entry === undefined) return message
  return { ...message, content: [...content, { type: 'text', text: progressText(entry) }] }
}

/**
 * State one child's progress in a single line.
 *
 * The failure count is stated only when it is nonzero, and the last tool name
 * only when the child named one, so a one-call child does not read like a
 * template with empty slots.
 * @param entry - the child's observed count.
 * @returns the block text.
 */
export function progressText(entry) {
  if (entry.calls === 0) return `${PROGRESS_PREFIX} made no tool calls.`
  const calls = `${entry.calls} tool call${entry.calls === 1 ? '' : 's'}`
  const failures = entry.failures === 0 ? '' : ` (${entry.failures} of them returned an error)`
  const last = entry.lastTool === '' ? '' : `; the last was \`${entry.lastTool}\``
  return `${PROGRESS_PREFIX} made ${calls}${failures}${last}.`
}

/**
 * Replace one notice with a bounded copy, keeping its identity.
 *
 * @param plan - the notice's plan.
 * @param budget - characters this notice may spend on billable text.
 * @param settings - resolved settings.
 * @returns the replacement message, or `null` when no capping is needed.
 */
function capNotice(plan, budget, settings) {
  if (budget >= plan.billable) return null
  const archived = archive(plan, settings)
  const reserve = markerText(plan, plan.billable, plan.billableBlocks.length, plan.billableBlocks.length, archived).length
  const available = Math.max(0, budget - reserve)
  const allowances = allocate(plan.billableBlocks.map(entry => entry.size), available)
  const replacements = new Map()
  let elided = 0
  let shortened = 0
  let dropped = 0
  for (let position = 0; position < plan.billableBlocks.length; position++) {
    const entry = plan.billableBlocks[position]
    const allowance = allowances[position]
    if (allowance >= entry.size) continue
    elided += entry.size - allowance
    if (allowance < 2) {
      replacements.set(entry.index, null)
      dropped += 1
      continue
    }
    const head = Math.floor(allowance * settings.headShare)
    const tail = allowance - head
    replacements.set(entry.index, { ...entry.block, text: sliceText(entry.block.text, head, tail) })
    shortened += 1
  }
  if (shortened === 0 && dropped === 0) return null
  const content = []
  for (let index = 0; index < plan.content.length; index++) {
    if (!replacements.has(index)) {
      content.push(plan.content[index])
      continue
    }
    const replacement = replacements.get(index)
    if (replacement !== null) content.push(replacement)
  }
  content.push({ type: 'text', text: markerText(plan, elided, shortened, dropped, archived) })
  return { ...plan.message, content }
}

/**
 * Write the notice's full text beside the session, when a directory is set.
 *
 * Best effort: a failed write never fails the cap, and the marker says so. The
 * default is no archive at all — dropping text is the one thing this plugin
 * cannot undo, so keeping a copy is opt-in and names its own location.
 * @param plan - the notice's plan.
 * @param settings - resolved settings.
 * @returns the sentence to append to the marker, or `''`.
 */
function archive(plan, settings) {
  if (settings.archiveDir === '') return ''
  try {
    mkdirSync(settings.archiveDir, { recursive: true })
    const child = safeSegment(plan.source.senderSessionId, 'child')
    const id = safeSegment(plan.message.id, 'notice')
    const path = join(settings.archiveDir, `${child}-${id}.txt`)
    const lines = plan.content
      .filter(block => block !== null && typeof block === 'object' && block.type === 'text' && typeof block.text === 'string')
      .map(block => block.text)
    writeFileSync(path, lines.join('\n\n'), 'utf8')
    return ` The elided text is archived at ${path}.`
  } catch (error) {
    const code = error !== null && typeof error === 'object' && typeof error.code === 'string' ? error.code : 'write failed'
    return ` The elided text could not be archived (${code}).`
  }
}

/** Reduce one identifier to a filename segment. */
function safeSegment(value, fallback) {
  if (typeof value !== 'string' || value === '') return fallback
  const reduced = value.replace(/[^A-Za-z0-9._-]/g, '_')
  return reduced === '' ? fallback : reduced.slice(0, 96)
}

/** The one block this plugin adds after capping a notice. */
function markerText(plan, elided, shortened, dropped, archived) {
  const child = typeof plan.source.senderSessionId === 'string' ? plan.source.senderSessionId : 'the child'
  return `${MARKER} ${elided} characters elided to keep this request inside the notice budget`
    + ` (${shortened} block${shortened === 1 ? '' : 's'} shortened, ${dropped} dropped).`
    + ` The child session ${child} keeps the full text.${archived}`
}

/**
 * Cut a text down to `head + tail` characters without splitting a surrogate
 * pair: slices are taken over code points, not UTF-16 units, so neither end
 * can produce a lone surrogate that a provider rejects.
 * @param text - the original text.
 * @param head - code points to keep from the start.
 * @param tail - code points to keep from the end.
 * @returns the two kept ends joined; the original text when it already fits.
 */
export function sliceText(text, head, tail) {
  const points = Array.from(text)
  if (points.length <= head + tail) return text
  return points.slice(0, head).join('') + points.slice(points.length - tail).join('')
}

/**
 * Split a budget across items so no item takes more than it needs.
 *
 * Equal shares first; an item smaller than its share is settled at its own
 * size and the remainder is redistributed among the open ones. That is what
 * keeps a short diagnostic intact while the one huge closing text absorbs the
 * rest, instead of every block being cut to the same length.
 * @param sizes - the size of each item.
 * @param budget - characters to hand out.
 * @returns one allowance per item, summing to at most the budget.
 */
export function allocate(sizes, budget) {
  const allowances = new Array(sizes.length).fill(0)
  const settled = new Array(sizes.length).fill(false)
  let remaining = Math.max(0, budget)
  let open = sizes.length
  while (open > 0) {
    const share = Math.floor(remaining / open)
    let progressed = false
    for (let index = 0; index < sizes.length; index++) {
      if (settled[index]) continue
      if (sizes[index] <= share) {
        allowances[index] = sizes[index]
        remaining -= sizes[index]
        settled[index] = true
        open -= 1
        progressed = true
      }
    }
    if (progressed) continue
    for (let index = 0; index < sizes.length; index++) {
      if (!settled[index]) allowances[index] = share
    }
    break
  }
  return allowances
}
