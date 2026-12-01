import { test } from "node:test";
import assert from "node:assert/strict";
import { DEFAULT_CONFIG } from "../src/config.ts";
import { TaskStore, confidence, countdownDeadline, elapsedTimeMs, metrics, availableWork, validateTarget, type Envelope } from "../src/model.ts";

function setup() {
  const config = { ...DEFAULT_CONFIG, maxBudgetSeconds: 900 };
  const store = new TaskStore(config, () => {});
  store.commit({ type: "initialized", config }, 1000);
  store.commit({ type: "task_created", pageId: "P-1", title: "Work", checkpoints: [
    { title: "Start", budgetSeconds: 900 },
    { title: "Follow-up", budgetSeconds: 30, dependencies: [{ id: "CP-1", kind: "strict" }] },
  ] }, 1000);
  return { store, cp: (id = "CP-1") => store.state.checkpoints[id] };
}

const refresh = { type: "node_refreshed", id: "CP-1", summary: "Review" } as const;
const split = { type: "checkpoint_split", id: "CP-1", parts: [{ title: "A", budgetSeconds: 5 }, { title: "B", budgetSeconds: 5 }] } as const;

test("budgets are required for all new checkpoints; legacy work requires backfill", () => {
  const { store } = setup();
  const before = store.state;
  for (const budgetSeconds of [undefined, 0, -1, 1.2, Infinity, NaN, 2 ** 31]) {
    assert.throws(() => store.commit({ type: "checkpoint_added", taskId: "T-1", title: "Invalid", budgetSeconds }), /budgetSeconds/);
  }
  assert.throws(() => store.commit({ type: "task_created", pageId: "P-1", title: "Missing", checkpoints: ["Old syntax"] }), /budgetSeconds/);
  assert.throws(() => store.commit({ ...split, parts: [split.parts[0], { title: "Missing" }] }), /budgetSeconds/);
  assert.equal(store.state, before);

  const old: Envelope = { version: 1, semantics: 2, revision: 1, timestamp: "1970-01-01T00:00:00.000Z",
    event: { type: "task_created", pageId: "P-1", title: "Old", checkpoints: ["Legacy"] } };
  const mixed = TaskStore.restore([old], DEFAULT_CONFIG, () => {});
  assert.equal(confidence(mixed.state.checkpoints["CP-1"], DEFAULT_CONFIG), 1);
  assert.throws(() => mixed.commit({ type: "checkpoint_added", taskId: "T-1", title: "Still required" }), /budgetSeconds/);
  assert.deepEqual(availableWork(mixed.state), []);
  assert.match(availableWork(mixed.state, { includeBlocked: true })[0].blockers.join(" "), /budget_set/);
  assert.throws(() => validateTarget(mixed.state, "T-1", "CP-1", 1000), /budget_set/);
  assert.throws(() => mixed.commit({ type: "forced_countdown_started", id: "CP-1", seconds: 60 }, 1000), /budget_set/);
  assert.throws(() => mixed.commit({ type: "checkpoint_budget_set", id: "CP-1", budgetSeconds: 0 }, 1000), /positive integer/);
  assert.throws(() => mixed.commit({ type: "checkpoint_budget_set", id: "CP-1", budgetSeconds: 301 }, 1000), /max 300/);
  mixed.commit({ type: "checkpoint_budget_set", id: "CP-1", budgetSeconds: 300 }, 1000);
  const checkpoint = mixed.state.checkpoints["CP-1"];
  assert.equal(confidence(checkpoint, DEFAULT_CONFIG), 1);
  assert.equal(countdownDeadline(checkpoint), undefined);
  assert.equal(availableWork(mixed.state).length, 1);
  validateTarget(mixed.state, "T-1", "CP-1", 2000);
  assert.throws(() => mixed.commit({ type: "checkpoint_budget_set", id: "CP-1", budgetSeconds: 20 }, 2000), /already has/);
  assert.deepEqual(TaskStore.restore(mixed.history, DEFAULT_CONFIG, () => {}).state, mixed.state);
});

test("allocation enforces the session cap for task creation, additions and splits", () => {
  const store = new TaskStore(DEFAULT_CONFIG, () => {});
  const task = { type: "task_created", pageId: "P-1", title: "Budgeted" } as const;
  const spec = (budgetSeconds: number) => ({ title: "Work", budgetSeconds });
  assert.throws(() => store.commit({ ...task, checkpoints: [spec(301)] }), /max 300/);
  store.commit({ ...task, checkpoints: [spec(1), spec(300)] });
  assert.equal(metrics(store.state).confidence, 1);
  assert.throws(() => store.commit({ type: "checkpoint_added", taskId: "T-1", ...spec(301) }), /max 300/);
  const before = store.state;
  assert.throws(() => store.commit({ ...split, parts: [spec(300), spec(301)] }), /max 300/);
  assert.equal(store.state, before);
  store.commit({ ...split, parts: [spec(300), spec(299)] });
  assert.equal(metrics(store.state).confidence, 1);
  store.commit({ type: "forced_countdown_started", id: "CP-2", seconds: 600 }, 1000);
  assert.equal(countdownDeadline(store.state.checkpoints["CP-2"]), 601_000);
});

test("older journals keep existing above-cap budgets and apply the cap to new allocations", () => {
  const { decay, checkpointLimit, reminderEvery, thresholds } = DEFAULT_CONFIG;
  const historical = [
    { version: 1, semantics: 4, revision: 1, timestamp: new Date(1000).toISOString(), event: { type: "initialized", config: { decay, checkpointLimit, reminderEvery, thresholds } } },
    { version: 1, semantics: 4, revision: 2, timestamp: new Date(2000).toISOString(), event: { type: "task_created", pageId: "P-1", title: "Old plan", checkpoints: [{ title: "Work", budgetSeconds: 900 }] } },
    { version: 1, semantics: 4, revision: 3, timestamp: new Date(3000).toISOString(), event: { type: "budget_started", id: "CP-1" } },
  ];
  const store = TaskStore.restore(historical, DEFAULT_CONFIG, () => {});
  const checkpoint = store.state.checkpoints["CP-1"];
  assert.equal(store.state.config.maxBudgetSeconds, 300);
  assert.equal(checkpoint.budgetSeconds, 900);
  assert.equal(countdownDeadline(checkpoint), 903_000);
  assert.equal(confidence(checkpoint, store.state.config), 1);
  assert.throws(() => store.commit({ type: "checkpoint_added", taskId: "T-1", title: "New work", budgetSeconds: 301 }), /max 300/);
});

test("journal replay preserves legacy results and timers while gating new work", () => {
  const dated = (revision: number, event: Envelope["event"]): Envelope => ({ version: 1, semantics: 3, revision, timestamp: new Date(revision * 1000).toISOString(), event });
  const old: Envelope = { version: 1, revision: 1, timestamp: "legacy", event: { type: "task_created", title: "Old", checkpoints: ["Pending", "Done"] } };
  const store = TaskStore.restore([
    old,
    dated(2, { type: "forced_countdown_started", id: "CP-1", seconds: 60 }),
    dated(3, { type: "work_recorded", taskId: "T-1", checkpointId: "CP-1", callId: "old", tool: "read", units: 1, isError: false, durationMs: 1 }),
    dated(4, { type: "checkpoint_completed", id: "CP-2", summary: "Old result" }),
  ], DEFAULT_CONFIG, () => {});
  assert.equal(store.state.checkpoints["CP-1"].effort, 1);
  assert.equal(store.state.checkpoints["CP-2"].status, "done");
  assert.equal(store.state.checkpoints["CP-2"].summary, "Old result");
  assert.equal(store.state.checkpoints["CP-2"].elapsedMs, undefined);
  assert.equal(metrics(store.state, "T-1", 5000).unknownTimeCount, 2);
  assert.equal(countdownDeadline(store.state.checkpoints["CP-1"]), 62_000);
  assert.throws(() => validateTarget(store.state, "T-1", "CP-1", 5000), /budget_set/);
  store.expire(62_000);
  store.commit({ type: "checkpoint_budget_set", id: "CP-1", budgetSeconds: 10 }, 63_000);
  assert.throws(() => validateTarget(store.state, "T-1", "CP-1", 64_000), /timed out/);
  store.commit({ type: "forced_countdown_started", id: "CP-1", seconds: 5 }, 64_000);
  assert.doesNotThrow(() => validateTarget(store.state, "T-1", "CP-1", 65_000));
  assert.deepEqual(TaskStore.restore(store.history, DEFAULT_CONFIG, () => {}).state, store.state);
});

test("task time totals use the original budget until completion, then actual elapsed time", () => {
  const { store, cp } = setup();
  store.commit({ type: "checkpoint_added", taskId: "T-1", title: "Parallel review", budgetSeconds: 60 }, 1000);
  store.commit({ type: "budget_started", id: "CP-1" }, 2000);
  store.commit({ type: "budget_started", id: "CP-3" }, 17_000);
  const totals = (now: number) => {
    const { usedMs, totalMs } = metrics(store.state, "T-1", now);
    return [usedMs, totalMs];
  };
  assert.deepEqual(totals(47_000), [75_000, 990_000]);
  store.commit({ type: "checkpoint_completed", id: "CP-1", summary: "Verified" }, 47_000);
  assert.equal(cp().elapsedMs, 45_000);
  assert.deepEqual(totals(47_000), [75_000, 135_000]);
  store.commit({ type: "checkpoint_completed", id: "CP-3", summary: "Reviewed" }, 67_000);
  assert.deepEqual(totals(69_000), [95_000, 125_000]);
  store.commit({ type: "checkpoint_completed", id: "CP-2", summary: "Verified without a timer" }, 69_000);
  assert.equal(cp("CP-2").elapsedMs, 0);
  assert.deepEqual(totals(70_000), [95_000, 95_000]);
  assert.deepEqual(TaskStore.restore(store.history, DEFAULT_CONFIG, () => {}).state, store.state);
});

test("elapsed time freezes at expiry and completion and resumes on revival or reopen", () => {
  const { store, cp } = setup();
  store.commit({ type: "budget_started", id: "CP-1" }, 1000);
  store.commit({ type: "forced_countdown_started", id: "CP-1", seconds: 2 }, 3000);
  assert.equal(elapsedTimeMs(cp(), 7000), 4000);
  store.expire(9000);
  assert.equal(elapsedTimeMs(cp(), 10_000), 4000);
  store.commit({ type: "forced_countdown_started", id: "CP-1", seconds: 20 }, 20_000);
  store.commit({ type: "checkpoint_completed", id: "CP-1", summary: "Verified" }, 25_000);
  assert.equal(cp().elapsedMs, 9000);
  assert.equal(elapsedTimeMs(cp(), 29_000), 9000);
  store.commit({ type: "node_refreshed", id: "CP-1", outcome: "reopen", summary: "Recheck" }, 30_000);
  store.commit({ type: "checkpoint_completed", id: "CP-1", summary: "Rechecked" }, 33_000);
  assert.equal(cp().elapsedMs, 12_000);
  assert.deepEqual(TaskStore.restore(store.history, DEFAULT_CONFIG, () => {}).state, store.state);
});

test("a cancelled force-only window pauses elapsed time without spending the normal budget", () => {
  const { store, cp } = setup();
  store.commit({ type: "forced_countdown_started", id: "CP-1", seconds: 20 }, 1000);
  store.commit({ type: "forced_countdown_cancelled", id: "CP-1" }, 3000);
  assert.equal(elapsedTimeMs(cp(), 6000), 2000);
  assert.equal(cp().budgetDeadline, undefined);
  store.commit({ type: "budget_started", id: "CP-1" }, 6000);
  assert.equal(elapsedTimeMs(cp(), 7000), 3000);
});

test("normal budget starts once on admission and expires at the exact deadline", () => {
  const { store, cp } = setup();
  assert.equal(confidence(cp(), DEFAULT_CONFIG), 1);
  assert.equal(countdownDeadline(cp()), undefined);
  assert.throws(() => store.commit({ type: "budget_started", id: "CP-2" }, 2000), /requires strict/);
  assert.equal(countdownDeadline(cp("CP-2")), undefined);
  assert.deepEqual(store.expire(10_000), []);
  store.commit({ type: "budget_started", id: "CP-1" }, 10_000);
  assert.equal(countdownDeadline(cp()), 910_000);
  assert.throws(() => store.commit({ type: "budget_started", id: "CP-1" }, 20_000), /unstarted/);
  store.commit({ type: "work_recorded", taskId: "T-1", checkpointId: "CP-1", callId: "read", tool: "read", units: 1, isError: false, durationMs: 1 }, 20_000);
  assert.equal(confidence(cp(), DEFAULT_CONFIG), DEFAULT_CONFIG.decay);
  validateTarget(store.state, "T-1", "CP-1", 909_999);
  assert.throws(() => validateTarget(store.state, "T-1", "CP-1", 910_000), /timed out/);
  assert.throws(() => store.commit(refresh, 910_000), /timed out/);
  assert.throws(() => store.commit({ ...split, parts: [...split.parts] }, 910_000), /timed out/);
  const beforeExpiry = metrics(store.state, "T-1", 910_000);
  assert.deepEqual(store.expire(910_000), ["CP-1"]);
  assert.deepEqual(store.expire(911_000), []);
  assert.equal(cp().status, "timed_out");
  assert.equal(cp().elapsedMs, 900_000);
  assert.equal(beforeExpiry.usedMs, 900_000);
  assert.equal(beforeExpiry.totalMs, 930_000);
  assert.deepEqual(metrics(store.state, "T-1", 920_000), beforeExpiry);
  assert.throws(() => store.commit({ type: "checkpoint_reopened", id: "CP-1", reason: "Retry" }, 911_000), /completed/);
  const available = availableWork(store.state, { includeBlocked: true });
  assert.match(available[1].blockers.join(" "), /CP-1 is timed out/);
  assert.deepEqual(TaskStore.restore(store.history, DEFAULT_CONFIG, () => {}).state, store.state);
});

test("forced countdown overrides the original deadline until cancelled, without resetting confidence", () => {
  const { store, cp } = setup();
  store.commit({ type: "forced_countdown_started", id: "CP-1", seconds: 1500 }, 2000);
  store.commit({ type: "budget_started", id: "CP-1" }, 3000);
  assert.equal(cp().budgetDeadline, 903_000);
  assert.equal(countdownDeadline(cp()), 1_502_000);
  assert.equal(confidence(cp(), DEFAULT_CONFIG), 1);
  store.commit({ type: "forced_countdown_cancelled", id: "CP-1" }, 4000);
  assert.equal(countdownDeadline(cp()), 903_000);
  store.commit({ type: "forced_countdown_started", id: "CP-1", seconds: 120 }, 850_000);
  validateTarget(store.state, "T-1", "CP-1", 920_000);
  store.commit({ type: "forced_countdown_cancelled", id: "CP-1" }, 920_000);
  assert.equal(cp().status, "timed_out");
  store.commit({ type: "forced_countdown_started", id: "CP-1", seconds: 180 }, 921_000);
  validateTarget(store.state, "T-1", "CP-1", 922_000);
  store.commit({ type: "forced_countdown_cancelled", id: "CP-1" }, 923_000);
  assert.equal(cp().status, "timed_out");
});

test("extra budget starts from approval time, accumulates cost, and replays", () => {
  const { store, cp } = setup();
  const extend = { type: "checkpoint_budget_extended", id: "CP-1", budgetSeconds: 120 } as const;
  assert.equal(confidence(cp(), DEFAULT_CONFIG), 1);
  assert.throws(() => store.commit(extend, 2000), /Only timed-out/);
  store.commit({ type: "budget_started", id: "CP-1" }, 2000);
  store.commit({ type: "work_recorded", taskId: "T-1", checkpointId: "CP-1", callId: "call", tool: "read", units: 1, isError: false, durationMs: 1 }, 3000);
  store.expire(902_000);
  assert.throws(() => store.commit({ ...extend, budgetSeconds: 901 }, 920_000), /max 900/);
  const previous = confidence(cp(), DEFAULT_CONFIG);
  store.commit(extend, 920_000);
  assert.equal(cp().status, "pending");
  assert.equal(cp().budgetSeconds, 900);
  assert.equal(cp().extraBudgetSeconds, 120);
  assert.equal(countdownDeadline(cp()), 1_040_000);
  assert.equal(elapsedTimeMs(cp(), 920_000), 900_000);
  assert.equal(confidence(cp(), DEFAULT_CONFIG), previous * 0.6 ** (120 / 900));
  assert.equal(metrics(store.state, "T-1", 920_000).totalMs, 1_050_000);
  assert.throws(() => store.commit(extend, 920_000), /Only timed-out/);
  store.expire(1_040_000);
  store.commit({ ...extend, budgetSeconds: 60 }, 1_050_000);
  assert.equal(confidence(cp(), DEFAULT_CONFIG), previous * 0.6 ** (180 / 900));
  store.commit({ type: "checkpoint_completed", id: "CP-1", summary: "Verified" }, 1_070_000);
  assert.equal(cp().elapsedMs, 1_040_000);
  assert.equal(metrics(store.state, "T-1", 1_080_000).totalMs, 1_070_000);
  assert.throws(() => store.commit(extend, 1_080_000), /Only timed-out/);
  assert.deepEqual(TaskStore.restore(store.history, DEFAULT_CONFIG, () => {}).state, store.state);
});

test("extra budget preserves prerequisites and distributes its confidence cost on split", () => {
  const { store, cp } = setup();
  const extend = { type: "checkpoint_budget_extended", id: "CP-2", budgetSeconds: 120 } as const;
  store.commit({ type: "forced_countdown_started", id: "CP-2", seconds: 2 }, 2000);
  store.expire(4000);
  store.commit({ type: "ignore_changed", id: "CP-2", ignored: true, reason: "Pause work" }, 5000);
  assert.throws(() => store.commit(extend, 5000), /ignored/);
  store.commit({ type: "ignore_changed", id: "CP-2", ignored: false, reason: "Restore work" }, 5000);
  store.commit(extend, 5000);
  assert.equal(countdownDeadline(cp("CP-2")), 125_000);
  assert.throws(() => validateTarget(store.state, "T-1", "CP-2", 5000), /requires strict/);
  const { ids } = store.commit({ ...split, id: "CP-2", parts: split.parts.map((part) => ({ ...part })) }, 6000);
  assert.deepEqual(ids.map((id) => cp(id).budgetPenaltySeconds), [60, 60]);
  assert.deepEqual(ids.map((id) => cp(id).extraBudgetSeconds), [undefined, undefined]);
  for (const id of ids) assert.equal(confidence(cp(id), DEFAULT_CONFIG), 0.6 ** (60 / 900));
});

test("blocked checkpoints expire without gaining access, and revival still requires prerequisites", () => {
  const { store, cp } = setup();
  store.commit({ type: "forced_countdown_started", id: "CP-2", seconds: 2 }, 2000);
  assert.throws(() => validateTarget(store.state, "T-1", "CP-2", 2500), /requires strict/);
  assert.deepEqual(store.expire(4000), ["CP-2"]);
  assert.equal(cp("CP-2").status, "timed_out");
  store.commit({ type: "forced_countdown_started", id: "CP-2", seconds: 5 }, 5000);
  assert.throws(() => validateTarget(store.state, "T-1", "CP-2", 5500), /requires strict/);
  store.commit({ type: "checkpoint_completed", id: "CP-1", summary: "Verified" }, 6000);
  validateTarget(store.state, "T-1", "CP-2", 6500);
  store.commit({ type: "checkpoint_completed", id: "CP-2", summary: "Verified" }, 6500);
  assert.equal(countdownDeadline(cp("CP-2")), undefined);
  assert.deepEqual(store.expire(10_000), []);
});
