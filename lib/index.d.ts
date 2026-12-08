/** A message entering a step, as far as this plugin reads it. */
export interface StepMessage {
  readonly id?: string
  readonly role?: string
  readonly content?: readonly StepBlock[]
  readonly source?: { readonly kind?: string; readonly form?: string; readonly summary?: string; readonly senderSessionId?: string }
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
}

/** Plugin name mounted by the Cordis loader. */
export declare const name: 'subagent-notice-budget'

/** The plugin asks for no service. */
export declare const inject: readonly string[]

/** Source kind the subagent manager stamps on a settlement notice. */
export declare const SETTLED_KIND: 'subagent-settled'

/** Prefix of the block this plugin adds after capping a notice. */
export declare const MARKER: '[subagent-notice-budget]'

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

/** Register the outer `agent/pre-step` layer. */
export declare function apply(ctx: {
  on(
    event: 'agent/pre-step',
    listener: (
      payload: { messages: StepMessage[]; turn: number; step: number; signal: AbortSignal },
      next: () => Promise<PreStepDecision>,
    ) => Promise<PreStepDecision>,
    options?: { prepend?: boolean },
  ): () => void
}, config?: Partial<Settings>): void

/** Fill absent settings with their defaults. */
export declare function resolveSettings(config?: Partial<Settings> | null): Settings

/** Cap every settlement notice in one step's claimed batch. */
export declare function capBatch(messages: StepMessage[], settings: Settings): StepMessage[]

/** Cut a text to `head + tail` code points. */
export declare function sliceText(text: string, head: number, tail: number): string

/** Split a budget across items so no item takes more than it needs. */
export declare function allocate(sizes: number[], budget: number): number[]
