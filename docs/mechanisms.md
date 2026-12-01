# Taskbus mechanisms

For shortcuts, configuration, and tool input examples, see the [usage reference](./usage.md).

## Work attribution and confidence

The agent supplies a leaf task ID and a pending checkpoint ID to `task_run`, together with the work tool and its original arguments. The gateway preserves tool validation, permission checks, streaming, and cancellation. Nested in-process tools, including registered MCP tools, inherit the binding. Independent subagents count at the delegation boundary, and model-only tools require a dedicated adapter. Manual shell commands and extensions operating directly through Node.js are outside the tool event chain.

Each executed leaf call counts as one effort unit, including calls that return errors. A tool call blocked by validation, permissions, or cancellation before execution counts zero. An orchestration call with executed children keeps an audit entry; its leaf calls supply the effort.

Checkpoint confidence is `decay ^ effort`, starting at 100% with zero effort. The default decay is `0.95`. Task confidence is the effort-weighted mean of active descendant checkpoints, including completed ones, with weight `max(1, effort)`. The default reminders trigger below 60% and 30% after counted calls, with a five-unit repeat interval. A separate reminder suggests splitting tasks with more than eight checkpoints.

Completion records a result summary and freezes the confidence score. Reopening requires a reason and retains effort. A checkpoint split archives the original and distributes historical effort among its replacements. A task split keeps the checkpoint IDs and assigns each active checkpoint to one child. Progress uses `(done + ignored) / total` for current checkpoints, so checkpoint splits can change the denominator.

## Durable state

Pages are virtual roots with globally unique P-/T-/CP- IDs. A default page receives historical top-level tasks without changing their IDs. The journal keeps its v1 envelope; historical events replay in compatibility mode, while newly emitted task creation requires an explicit pageId for top-level tasks. No delete, drop, cancel, or replacement action removes node history. Archived split checkpoints remain inspectable and cannot execute, satisfy prerequisites, or be new dependency targets.

Task state replays from the current Pi session branch; the envelope includes a semantic revision to preserve interpretation of older events. Work records go to a write-ahead recovery journal before session persistence, and a failed write pauses attribution until recovery. Pi’s session records hold the original tool arguments and results.

Each node stores its own ignore switch, prerequisite edges (strict/soft), and direct dirty reasons. Certainty, effective ignore, aggregate dirty, completion, and blockers are derived. An ignored ancestor masks descendants without overwriting their independent switches or original completion bits. Restoring ignore sets the restored subtree dirty and retains completion evidence until refresh explicitly keeps or reopens it.

## Derived states

Checkpoint certainty is certain or ignored, independently of pending/done/archived/timed out. A task is ignored when explicitly/inherited ignored or all nonempty children are ignored, certain when all children are certain, otherwise uncertain. Empty leaves remain certain and unplanned, never done; an unplanned descendant blocks ancestor completion. Nonignored tasks become done when every descendant checkpoint is done or ignored and no nonignored empty leaf remains. Progress counts done plus ignored, with separate counts; ignored nodes never satisfy done prerequisites.

## Dependencies and invalidation

Strict prerequisites must be certain when assigned and remain certain; soft prerequisites must remain nonignored. Ignore operations are simulated atomically and rejected if any retained prerequisite violates its certainty invariant. Execution checks checkpoint, owning task, and all ancestors: strict prerequisite clean+certainly done, soft prerequisite clean+done (certain or uncertain). Dirty prerequisites may be assigned but immediately dirty the dependent. Archived prerequisites retained after split block refresh until explicitly removed/replaced.

Cycle validation combines task-to-child completion edges and explicit dependency edges, including effective inherited prerequisite requirements, to reject containment-mediated deadlocks. Dependencies may cross pages.

Ignore/restore, split, reopen, dependency changes, and adding work invalidate prior dependents, including dependents of aggregate ancestors. Dirty propagation reaches a fixed point through explicit dependents, affected descendants, and ancestor aggregation. Direct task invalidation records dirty on its existing descendants as well, so reviewing the task never confirms their results in bulk. Ignored descendants retain their reasons but do not contribute aggregate dirty until restored. Only direct/ancestor-direct dirty blocks a healthy descendant's execution; aggregate-only dirty prevents using a task as a prerequisite but does not block healthy siblings. Running work reserves its task ancestry and prerequisite evidence; mutations that would affect an active target's validity/evidence are rejected before persistence.

## Deadlines and journal replay

A checkpoint's budget is set on creation and capped at the session's `maxBudgetSeconds` (default 300). Confidence is `decay ^ effort`. The allocation cap also applies to split parts and backfills; historical allocations retain their original durations. The first admitted gateway records the original wall-clock deadline, which continues to elapse while Pi is closed. A forced countdown takes precedence over that deadline, even when prerequisites block the checkpoint. Cancelling it resumes the original deadline, or leaves a previously timed-out checkpoint timed out. Completion and archival remove the active countdown from the scheduler. Reopening retains the original budget and deadline if one was started.

The scheduler compares absolute deadlines with the wall clock, persists expiration, and rechecks before work admission and management. Timed-out checkpoints reject work and refresh; a user-started forced countdown is the way to resume. An admitted tool's result can still be audited after expiration. Forced start, cancellation, expiration, and the original budget start replay from journal timestamps. Older journals replay with their original evidence and timers. Budgetless checkpoints require a one-time `checkpoint_budget_set` event before future work admission. New checkpoints and split parts require an explicit budget. Backfill preserves effort and leaves the normal clock unstarted. The session receives forced-start, cancellation, and timeout notices. The tool-finalization hook sends per-call snapshots of running countdowns, including for nested and rejected calls.

Elapsed time is accumulated from intervals when the checkpoint has an active normal or forced countdown. Completion and timeout freeze the value; timeout counts only up to the effective deadline, and revived or reopened countdowns add further time without counting gaps. A current checkpoint completed without starting a timer has zero recorded time. Older completions without timing evidence remain unknown. Tasks and pages sum elapsed milliseconds across their current checkpoints; their total combines the original budgets for unfinished checkpoints and recorded time for completed checkpoints. Parallel checkpoints contribute separately. For example, a checkpoint completed in 45s, a 90s checkpoint that has run for 30s, and an unstarted 60s checkpoint add up to `75.0s / 195.0s`. A missing budget or unrecorded completion time is marked unknown. While a timer runs, both trees refresh every 100 ms. They show countdowns rounded up to tenths and time totals rounded to the nearest tenth.

On timeout, a checkpoint keeps its elapsed contribution and its original budget in task/page totals. For example, a 90s budget that expires normally still contributes `90.0s / 90.0s`; if a 30s forced countdown expires before any other time has accrued, the contribution is `30.0s / 90.0s`. A forced countdown can also make elapsed time exceed the original budget. The purple `0.0s` in the row is time remaining; the details show elapsed time at timeout.

## Refresh and queries

Refresh is atomic per node, requires a review summary, and can replace the complete prerequisite set. It rejects archived/ignored/dirty prerequisites, allows clean pending prerequisites, and requires a done checkpoint to explicitly choose keep or reopen. Task completion stays derived. A kept result with a clean pending prerequisite still cannot unblock downstream work: admission recursively checks the prerequisites of the evidence being consumed. Aggregate dirty cannot be cleared by refreshing the ancestor: its dirty descendants must be handled. A material dependency/result change invalidates successors; unchanged acknowledgment clears only direct dirty. Changing a task's prerequisites during refresh leaves descendants dirty for independent review. An available query returns globally referenceable leaf-task/checkpoint pairs, plus detailed blockers for waiting/ignored/dirty/done/archived/unplanned or running work when requested, with optional page/task filters. Archived checkpoints are historical and appear in `list.archived` and history rather than the active available-work pairs.

## Views

Browsing page is independent of execution and creation. New top-level tasks explicitly specify pageId; descendants inherit it. Old pages/nodes remain. Page switching wraps with Alt+Shift+h/l in the resident tree and Shift+h/l in the full tree, preserving selection, folding, and search for each page. The trees use English labels, symbols, and colors to distinguish status, focus, and confidence. User-authored task text retains its language. Built-in tool renderers retain their native previews, diffs, and streaming output; other extension tools use a collapsible text fallback.
