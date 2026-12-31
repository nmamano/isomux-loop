// Constants of this office's loop (design: isomux internal-docs/continuous-loop-design.md).

export const OFFICE = "http://localhost:4000";
export const ROOM_ID = "e6818e47";
// N workers work at once (freeWorkers); Nil sets N on the status page (1 to
// MAX_WORKERS). Worker K pairs with Isomux Reviewer K.
export const WORKER_NAMES = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map((n) => `Isomux Worker ${n}`);
export const MAX_WORKERS = WORKER_NAMES.length;
export const DEFAULT_WORKERS = 2;
// The priorities the loop dispatches, highest first.
export const LOOP_PRIORITIES = ["P0", "P1", "P2", "P3"];
// The member who decides on the app's pages; a kept mark names him.
export const DECIDER = "Nil";
export const MAIN_NAME = "Isomux Main";
// Who gets the stall alarm (Nil, 2026-12-05: "you need to build in checks for this").
export const PM_NAME = "Isomux PM";
// Main's checkout: a reported merge or revert sha must resolve there.
export const MAIN_REPO = "/home/nil/nil/isomux";
// Reads each merged sign-off item and predicts Nil's decision (Nil, 2026-10-21).
export const SCOUT_NAME = "Isomux Sign-off Scout";

export const DISPATCH_MS = 2 * 60_000;
// Nil approves with small comments in bursts, a few minutes apart, and each
// comment files a Sign-off changes task. Dispatch holds them until none has
// come for EDITS_QUIET_MS, or the oldest waits EDITS_MAX_WAIT_MS, then gives
// one worker up to EDITS_BATCH of them.
export const EDITS_QUIET_MS = 5 * 60_000;
export const EDITS_MAX_WAIT_MS = 15 * 60_000;
export const EDITS_BATCH = 8;
// A start message has this long to reach the worker's log or queue before the
// app sends it again; a start it cannot check is dropped after the second time.
export const START_CHECK_MS = 60_000;
export const START_GIVE_UP_MS = 30 * 60_000;
// The 5-hour guard reads the usage window this often (usage-guard.ts).
export const USAGE_MS = 5 * 60_000;
export const TICK_MS = 60 * 60_000;
// With batchAsks, the held Scout and Curator wakes go out this often (Nil,
// 2026-11-15: "batch 10 min"; before, at the hourly tick).
export const ASK_BATCH_MS = 10 * 60_000;
// Nil decides in bursts; the curator hears once he has paused this long.
export const TRIAGE_QUIET_MS = 3 * 60_000;
// Untagged P0-P3 triage moved to Antifeed (Nil, 2026-10-28): the curator wake
// no longer announces those tasks. Set true to roll back.
export const ANNOUNCE_UNTAGGED = false;
// The new-task wake-up reads the board this often (new-tasks.ts).
export const NEW_TASKS_MS = 60_000;
// How often the app looks for open tasks the curator has not proposed yet.
export const CLASSIFY_MS = 10 * 60_000;
// An unproposed task is announced again after this long.
export const CLASSIFY_REMIND_MS = 60 * 60_000;
// The status view reads the board at most this often.
export const STATUS_CACHE_MS = 20_000;
// A rejection's revert request waits this long, so Nil can undo it (Nil,
// 2026-10-24); a failed request is tried again after REVERT_RETRY_MS.
export const REVERT_HOLD_MS = 60_000;
export const REVERT_RETRY_MS = 30_000;
// How long an undo of an approval waits on Isomux Main's push once it starts
// (pushStart), when Main reports neither the push nor its end (board task
// 284b8482). Its push unit gives git push 5 minutes.
export const PUSH_LOCK_MS = 10 * 60_000;
// A stall lasts this long before the app messages Isomux PM (stallCheck).
export const STALL_MS = 30 * 60_000;
// The 5-hour guard is off until this time (epoch ms) and comes back on by
// itself; 0: on. Isomux PM, 2026-12-06: back on now (Nil asked to slow down
// on the office-wide sign-in).
export const USAGE_GUARD_OFF_UNTIL = 0;
