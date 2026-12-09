/** A message entering a step, as far as this plugin reads it. */
export interface StepMessage {
  readonly id?: string
  readonly role?: string
  readonly content?: readonly StepBlock[]
  readonly source?: {
    readonly kind?: string
    readonly form?: string
    readonly summary?: string
    readonly senderSessionId?: string
    readonly stopReason?: string
  }
}

/** One model-facing block of a claimed message. */
export interface StepBlock {
  readonly type?: string
  readonly text?: string
  readonly [key: string]: unknown
}

/** The accepted shape of `agent/pre-step`'s waterfall result. */
export type PreStepDecision =
  | { kind: 'reject' }
  | { kind: 'enter'; messages: StepMessage[]; startsRequestSeries?: true }

/** How far one session got, as counted from the events it committed. */
export interface ProgressEntry {
  /** `tool/call` events published for the session. */
  readonly calls: number
  /** `tool/result` events published for the session. */
  readonly results: number
  /** Results that recorded a failure. */
  readonly failures: number
  /** Name of the last tool called, reduced to one line; empty when none was named. */
  readonly lastTool: string
}

/** The per-mount table of session progress. */
export interface ProgressLedger {
  /**
   * Fold one published session event into that session's entry.
   * @param session - the session the event belongs to.
   * @param event - the committed event, exactly as published.
   */
  observe(session: { readonly id?: string } | null | undefined, event: unknown): void
  /**
   * Read one session's count.
   * @param id - the session id to look up.
   * @returns a copy of the count, or `undefined` when no event was seen.
   */
  read(id: string | undefined): ProgressEntry | undefined
  /** How many sessions are remembered now. */
  size(): number
}

/** Values the `progress` setting accepts. */
export type ProgressMode = 'failures' | 'off'

/** Resolved plugin settings. */
export interface Settings {
  /** Characters one settlement notice may spend on the blocks after its summary line. */
  readonly maxNoticeChars: number
  /** Characters all settlement notices of one step may spend together. */
  readonly maxBatchChars: number
  /** Fraction of a block's allowance kept from its start; the rest is kept from its end. */
  readonly headShare: number
  /** Directory receiving the full text of each capped notice; empty disables archiving. */
  readonly archiveDir: string
  /** When to state a child's observed progress; `failures` adds it to stop notices only. */
  readonly progress: ProgressMode
}

/** Plugin name mounted by the Cordis loader. */
export declare const name: 'subagent-notice-budget'

/** The plugin asks for no service. */
export declare const inject: readonly string[]

/** Source kind the subagent manager stamps on a settlement notice. */
export declare const SETTLED_KIND: 'subagent-settled'

/** Prefix of the block this plugin adds after capping a notice. */
export declare const MARKER: '[subagent-notice-budget]'

/** Prefix of the progress block; also the guard against adding it twice. */
export declare const PROGRESS_PREFIX: '[subagent-notice-budget] Before it stopped, the child'

/** Sessions whose tool activity is remembered; the oldest entry is dropped first. */
export declare const MAX_TRACKED_SESSIONS: 128

/** Settings applied when the mounted row carries no config. */
export declare const DEFAULTS: Readonly<Settings>

/** Plugin settings, validated by the loader through `Config['~standard']`. */
export declare const Config: {
  '~standard': {
    readonly version: 1
    readonly vendor: 'dsh-subagent-notice-budget'
    validate(value: unknown): { value: Settings } | { issues: { message: string }[] }
  }
}

/** Register the event observer and the outer `agent/pre-step` layer. */
export declare function apply(ctx: {
  on(
    event: 'agent/pre-step',
    listener: (
      payload: { messages: StepMessage[]; turn: number; step: number; signal: AbortSignal },
      next: () => Promise<PreStepDecision>,
    ) => Promise<PreStepDecision>,
    options?: { prepend?: boolean },
  ): () => void
  on(
    event: 'session/event',
    listener: (session: { readonly id?: string }, event: unknown) => void,
  ): () => void
}, config?: Partial<Settings>): void

/** Create the per-mount table of session progress. */
export declare function createProgressLedger(limit?: number): ProgressLedger

/** Fill absent settings with their defaults. */
export declare function resolveSettings(config?: Partial<Settings> | null): Settings

/** Cap every settlement notice in one step's claimed batch and state progress. */
export declare function capBatch(messages: StepMessage[], settings: Settings, ledger?: ProgressLedger): StepMessage[]

/** State one child's progress in a single line. */
export declare function progressText(entry: ProgressEntry): string

/** Cut a text to `head + tail` code points. */
export declare function sliceText(text: string, head: number, tail: number): string

/** Split a budget across items so no item takes more than it needs. */
export declare function allocate(sizes: number[], budget: number): number[]
