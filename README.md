# @argszero/dsh-subagent-notice-budget

Keeps a background subagent's settlement notice inside a character budget before the parent's next request carries it, and tells the parent how far a child that stopped early had got. The stop reason and the source marker stay exactly as the runtime wrote them; the child's oversized closing text is elided, counted, and stated in one marker block.

Answers [discussion #15168](https://github.com/deepseek-ai/deepseek-harness/discussions/15168) and the second half of [discussion #15170](https://github.com/deepseek-ai/deepseek-harness/discussions/15170).

## The gap

When a background child settles, `@deepseek-ai/dsh-subagent` builds one user-role notice for its direct parent. The first block is the runtime's own one-line account of how the child ended; the blocks after it carry the child's nonempty text output verbatim, then an optional `Structured result: <JSON>` block and an optional diagnostic. Only the first block is bounded by construction.

So the size of that notice is whatever the child wrote. A child that closes with 80,000 characters hands the parent an 80,000-character user message, and a parent that is busy while three children settle receives all three in its next request.

A child that failed says even less. Its notice reads `Background subagent agent-1 failed before it finished.` / `It left no closing message.` — the parent cannot tell a child that died on its first step from one that ran four tools and then hit a provider error, so it cannot choose between retrying, reading the partial work, and taking the task over. `0.2.3-alpha.4` added the failure reason to that notice (`Subagent failure (code: …; HTTP status: …)`); the progress half is what this plugin adds.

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

### Progress of a child that stopped early

The plugin also listens on `session/event`. A session's committed events are the only record that outlives it: the subagent manager disposes the child's activation handle before it builds the settlement notice, so by the time the notice exists there is no session left to read. The feed carries every session's events to an untagged listener, which is what lets a root-mounted plugin see a child at all.

It counts `tool/call` and `tool/result` per session id, and remembers every session that published anything, at most 128 of them (the oldest entry is dropped first). Remembering on first event rather than on first tool call is what lets a child that died on its first step be told apart from a child this process never saw: the first gains `made no tool calls`, the second keeps the notice the runtime built. A notice whose `source.stopReason` is anything but `completed` gains one last block:

```
[subagent-notice-budget] Before it stopped, the child made 3 tool calls (1 of them returned an error); the last was `bash`.
```

The block is added after capping, so a budget with nothing left still spends it: it is the one block that says what the child achieved, and truncating it would leave the parent exactly as uninformed as before. A notice for a child this process never observed — an external provider, a restored session — is left exactly as the runtime built it, because a zero the plugin cannot vouch for is worse than silence. The line is not added twice, and a model-chosen tool name is reduced to one line before it reaches the parent's prompt.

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
        progress: failures
```

| Key | Type | Default | Meaning |
|---|---|---|---|
| `maxNoticeChars` | integer ≥ 200 | `8000` | Per-notice budget |
| `maxBatchChars` | integer ≥ 200 | `20000` | Budget shared by one step's notices |
| `headShare` | number 0–1 | `0.6` | Fraction of each block's allowance kept from its start; the rest is kept from its end |
| `archiveDir` | string | `''` | When set, the full text of each capped notice is written to this directory and the marker names the file |
| `progress` | `failures` \| `off` | `failures` | `failures` adds the progress line to a notice whose child stopped before completing; `off` leaves every notice as the runtime built it |

An unknown key is reported as a validation issue rather than ignored, so a typo in a profile patch fails at load instead of doing nothing.

## What it changes, and what it does not

**It changes the durable record too.** The agent loop appends the decision's own `messages` to the parent Session, so the capped notice is what the log keeps — which is the point, because an uncapped notice left in the log is replayed into every later request of that Session. The child's own session keeps the full output, and SDK lifecycle notifications carry the complete child result independently of this notice.

**It does not change what the notice says happened.** `source` passes through untouched, so a consumer that discriminates on `source.kind`, reads `source.summary`, or groups by `source.stopReason` sees what it saw before.

**It does not fabricate a result.** A notice for a child that failed, was stopped, ran out of room or declined the task is capped the same way as one for a child that finished, and its diagnostic block is spent out of the same budget rather than dropped. The progress line is added to such a notice without touching the runtime's own blocks or `source`.

## Blind spots

- It caps a notice; it does not decide whether one is sent. A parent that needs the full text of a child that exceeded the budget gets it from the child's own session, or from `archiveDir` when that is configured.
- It only touches messages with `source.kind === 'subagent-settled'`. Tool results, user messages and adjacent-agent messages have their own budgets, if any.
- Cutting inside a grapheme cluster (a combining accent, a ZWJ sequence) is possible; code points are the boundary it protects, because that is the one a provider rejects.
- It runs per step. A notice is claimed once, so a message is capped once; a rewrite is never re-applied to an already capped notice.
- The progress count covers this process. A child run by an external provider, or a child session resumed from disk, publishes nothing here, so its notice keeps the runtime's blocks and gains no line. Reloading the profile starts the count over.
- The line counts `tool/call` events, not calls that succeeded: a call whose result never returned is counted among the calls but not among the errors.
- At most 128 sessions are remembered at once. Past that the oldest entry is dropped, so a child whose notice arrives after 128 newer sessions have published keeps the notice the runtime built.

## Verification

The suite runs against the plugin's own `lib/index.js` through a harness shaped like Cordis waterfall and event dispatch, with notice fixtures copied block-for-block from `@deepseek-ai/dsh-subagent@0.2.2-rc.5` and its `0.2.3-alpha.4` successor, including the `omitClosingText` variant. `test/budget.spec.mjs` covers capping, `test/progress.spec.mjs` covers the progress line; the second file imports only names that already existed in 0.1.0, so running it against 0.1.0 fails on the behaviour it asserts rather than on a missing export (measured: 8 of its 13 cases fail on 0.1.0, the 5 that pass are the negative controls).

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
