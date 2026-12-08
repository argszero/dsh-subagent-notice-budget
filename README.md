# @argszero/dsh-subagent-notice-budget

Keeps a background subagent's settlement notice inside a character budget before the parent's next request carries it. The stop reason and the source marker stay exactly as the runtime wrote them; the child's oversized closing text is elided, counted, and stated in one marker block.

Answers [discussion #15168](https://github.com/deepseek-ai/deepseek-harness/discussions/15168).

## The gap

When a background child settles, `@deepseek-ai/dsh-subagent` builds one user-role notice for its direct parent. The first block is the runtime's own one-line account of how the child ended; the blocks after it carry the child's nonempty text output verbatim, then an optional `Structured result: <JSON>` block and an optional diagnostic. Only the first block is bounded by construction.

So the size of that notice is whatever the child wrote. A child that closes with 80,000 characters hands the parent an 80,000-character user message, and a parent that is busy while three children settle receives all three in its next request.

## What this plugin does

It listens on `agent/pre-step` with `{ prepend: true }`, so it is the outermost waterfall layer: it runs first, `await next()` runs every other listener, and what comes back is the fully assembled decision — including notices appended by listeners that ran after this one. Settlement notices are recognised by `source.kind === 'subagent-settled'`, never by their wording.

Two budgets apply:

| Setting | Default | What it bounds |
|---|---|---|
| `maxNoticeChars` | `8000` | Characters one notice may spend on the blocks after its summary line |
| `maxBatchChars` | `20000` | Characters all settlement notices of one step may spend together |

The first block of every notice is never counted and never cut: whatever the budget is, the parent still learns that a child settled and how. What is billable is the rest, split by an equal-share pass that settles any block smaller than its share at its own size and redistributes the remainder — so a short diagnostic survives intact while the one huge closing text absorbs the rest, instead of every block being cut to the same length.

A capped notice keeps `id`, `role` and the whole `source` object (`kind`, `form`, `summary`, and `stopReason` / `senderSessionId` where the line declares them), keeps the runtime's summary block and the `Its closing message:` marker verbatim, keeps every non-text block, and gains one block:

```
[subagent-notice-budget] 61432 characters elided to keep this request inside the notice budget (1 block shortened, 0 dropped). The child session sub-abc keeps the full text.
```

Text is cut at code-point boundaries, never at UTF-16 units, so a slice cannot leave a lone surrogate for a provider to reject. The kept ends are a head and a tail rather than a head only, because a child's conclusion is usually at the end of what it wrote.

## Configuration

```yaml
- insert:
    - id: subagent-notice-budget
      name: '@argszero/dsh-subagent-notice-budget'
      config:
        maxNoticeChars: 4000
        maxBatchChars: 12000
        headShare: 0.6
        archiveDir: /tmp/dsh-settlements
```

| Key | Type | Default | Meaning |
|---|---|---|---|
| `maxNoticeChars` | integer ≥ 200 | `8000` | Per-notice budget |
| `maxBatchChars` | integer ≥ 200 | `20000` | Budget shared by one step's notices |
| `headShare` | number 0–1 | `0.6` | Fraction of each block's allowance kept from its start; the rest is kept from its end |
| `archiveDir` | string | `''` | When set, the full text of each capped notice is written to this directory and the marker names the file |

An unknown key is reported as a validation issue rather than ignored, so a typo in a profile patch fails at load instead of doing nothing.

## What it changes, and what it does not

**It changes the durable record too.** The agent loop appends the decision's own `messages` to the parent Session, so the capped notice is what the log keeps — which is the point, because an uncapped notice left in the log is replayed into every later request of that Session. The child's own session keeps the full output, and SDK lifecycle notifications carry the complete child result independently of this notice.

**It does not change what the notice says happened.** `source` passes through untouched, so a consumer that discriminates on `source.kind`, reads `source.summary`, or groups by `source.stopReason` sees what it saw before.

**It does not fabricate a result.** A notice for a child that failed, was stopped, ran out of room or declined the task is capped the same way as one for a child that finished, and its diagnostic block is spent out of the same budget rather than dropped.

## Blind spots

- It caps a notice; it does not decide whether one is sent. A parent that needs the full text of a child that exceeded the budget gets it from the child's own session, or from `archiveDir` when that is configured.
- It only touches messages with `source.kind === 'subagent-settled'`. Tool results, user messages and adjacent-agent messages have their own budgets, if any.
- Cutting inside a grapheme cluster (a combining accent, a ZWJ sequence) is possible; code points are the boundary it protects, because that is the one a provider rejects.
- It runs per step. A notice is claimed once, so a message is capped once; a rewrite is never re-applied to an already capped notice.

## Verification

The test suite runs against the plugin's own `lib/index.js` through a waterfall harness shaped like Cordis dispatch, with notice fixtures copied block-for-block from `@deepseek-ai/dsh-subagent@0.2.2-rc.5` and its `0.2.3-alpha.4` successor, including the `omitClosingText` variant.

```sh
node --test "test/*.spec.mjs"
```

The boundary is the pre-step decision: the suite asserts the batch a step would enter with. It does not make a live model request.

## Install

```sh
dsh plugin add @argszero/dsh-subagent-notice-budget
```

The package is delivered through its git channel; `dsh.bundle.patch` declares the single row that mounts it, and the plugin needs no service.

## License

MIT
