// Dispatch and tick. The board is the loop's only state: every run reads it
// fresh and keeps nothing between runs.

import { DECIDER, EDITS_BATCH, EDITS_MAX_WAIT_MS, EDITS_QUIET_MS, LOOP_PRIORITIES, MAIN_NAME, ROOM_ID, STALL_MS, WORKER_NAMES } from "./config";
import type { Agent, Office, Task } from "./office";
import type { Author } from "./returns";
import { startLine, type Starts } from "./starts";

// "auto" and "decide" are the old names of go and design (Nil, 2026-10-19);
// old tags still count.
const DISPATCH_CLASSES = ["go", "design", "auto", "decide"];

export type Tag = { class: string; state: string; rest: string };

// `[go | ready] Title` -> {class: "go", state: "ready", rest: "Title"}
export function parseTag(title: string): Tag | null {
  const m = title.match(/^\[\s*([a-z]+)\s*\|\s*([^\]]*?)\s*\]\s*(.*)$/s);
  return m ? { class: m[1], state: m[2], rest: m[3] } : null;
}

function inRoom(t: Task): boolean {
  return t.roomId === undefined || t.roomId === ROOM_ID;
}

// floor: the lowest priority dispatch takes ("P1": P0 and P1); null takes all.
export function readyQueue(tasks: Task[], floor: string | null = null): Task[] {
  const allowed = floor === null ? LOOP_PRIORITIES : LOOP_PRIORITIES.slice(0, LOOP_PRIORITIES.indexOf(floor) + 1);
  return tasks
    .filter((t) => {
      const tag = parseTag(t.title);
      return (
        inRoom(t) &&
        t.status === "open" &&
        !t.assignee &&
        allowed.includes(t.priority ?? "") &&
        tag !== null &&
        tag.state === "ready" &&
        DISPATCH_CLASSES.includes(tag.class)
      );
    })
    .sort((a, b) => (a.priority ?? "").localeCompare(b.priority ?? "") || a.createdAt - b.createdAt);
}

// Smart dispatch (Nil, 2026-11-06, board task 168fe215): two tasks that
// change the same code area do not run at once. A task names its areas in
// one description line, "Areas: server/agent-manager, ui/chat" (paths or
// short names, comma-separated); the Curator writes it at triage, a worker
// may correct it. Two areas overlap when they are equal or one is a folder
// of the other. A task with no Areas line overlaps nothing.
export function areasOf(t: Task): string[] {
  const m = (t.description ?? "").match(/^[ \t]*areas:[ \t]*(.*)$/im);
  if (!m) return [];
  return m[1]
    .split(",")
    .map((a) => a.trim().toLowerCase().replace(/^\.\//, "").replace(/\/+$/, ""))
    .filter(Boolean);
}

export function areasOverlap(a: string[], b: string[]): boolean {
  return a.some((x) => b.some((y) => x === y || x.startsWith(y + "/") || y.startsWith(x + "/")));
}

// The tasks a new task must not overlap: held (in progress) or merging.
function active(tasks: Task[]): Task[] {
  return tasks.filter((t) => inRoom(t) && (t.status === "in_progress" || parseTag(t.title)?.state === "merging"));
}

// The first of others that shares an area with t, or undefined.
export function blockerOf(t: Task, others: Task[]): Task | undefined {
  const mine = areasOf(t);
  if (!mine.length) return undefined;
  return others.find((x) => x.id !== t.id && areasOverlap(mine, areasOf(x)));
}

// The state dispatch gives a ready task that waits for an overlapping task,
// and takes back to ready when that task is no longer in progress.
const WAITS = /^waits for (\S+)$/;
export const waitsState = (id: string) => `waits for ${id}`;

export function retag(title: string, state: string): string {
  const t = parseTag(title)!;
  return `[${t.class} | ${state}] ${t.rest}`;
}

// Open loop tasks that dispatch set to wait, with the blocker they name.
export function areaWaits(tasks: Task[]): { task: Task; blocker: string }[] {
  return tasks.flatMap((t) => {
    const tag = parseTag(t.title);
    const m = tag && DISPATCH_CLASSES.includes(tag.class) ? tag.state.match(WAITS) : null;
    return m && inRoom(t) && t.status === "open" && !t.assignee ? [{ task: t, blocker: m[1] }] : [];
  });
}

export type Holding = { worker: Agent; task: Task };

// Workers 1..n that exist; all of them when n is omitted.
function workers(agents: Agent[], n = WORKER_NAMES.length): Agent[] {
  return WORKER_NAMES.slice(0, n).map((name) => agents.find((a) => a.name === name)).filter(
    (a): a is Agent => a !== undefined,
  );
}

// Since isomux task 83f71be9 a task carries its holder's agent id: a new
// worker with a killed worker's name does not hold the killed one's task.
// A row with no id matches by name, as before.
export function holds(t: Task, worker: Pick<Agent, "id" | "name">): boolean {
  return t.assigneeAgentId ? t.assigneeAgentId === worker.id : t.assignee === worker.name;
}

function heldBy(tasks: Task[], worker: Agent): Task[] {
  return tasks
    .filter((t) => inRoom(t) && t.status === "in_progress" && holds(t, worker))
    .sort((a, b) => (a.priority ?? "").localeCompare(b.priority ?? "") || a.createdAt - b.createdAt);
}

// A task a worker holds outside the loop's claim (board task 1612d805: the
// pitch video, tagged [go | with Isomux Worker 1] with no assignee, sat 6
// hours while dispatch gave that worker two other tasks): an open or
// in-progress task tagged "with <worker>", or an open task assigned to it.
// It keeps the worker busy for dispatch; the tick leaves it alone.
function heldOutside(tasks: Task[], worker: Agent): Task[] {
  const loop = new Set(heldBy(tasks, worker).map((t) => t.id));
  const tag = `with ${worker.name}`.toLowerCase();
  return tasks.filter(
    (t) =>
      inRoom(t) &&
      !loop.has(t.id) &&
      (t.status === "open" || t.status === "in_progress") &&
      (parseTag(t.title)?.state.toLowerCase() === tag || (t.status === "open" && holds(t, worker))),
  );
}
function held(tasks: Task[], worker: Agent): Task[] {
  return [...heldBy(tasks, worker), ...heldOutside(tasks, worker)];
}
function busyWith(tasks: Task[], worker: Agent): boolean {
  return held(tasks, worker).length > 0;
}

export function holdings(agents: Agent[], tasks: Task[]): Holding[] {
  return workers(agents).flatMap((w) => heldBy(tasks, w).map((task) => ({ worker: w, task })));
}

// A task whose state waits: for Nil ("nil"), or for a task, a date or an
// outside step ("after <task id>", "after 12-30", "S4 (B) after push").
const WAIT_STATE = /^nil$|(^|\s)after\s/i;
function stateWaits(t: Task | undefined): boolean {
  return WAIT_STATE.test(parseTag(t?.title ?? "")?.state ?? "");
}

// n is how many workers work at once. A worker that only waits (an open ask
// for Nil, or only tasks whose state waits) holds no slot (Isomux PM,
// 2026-12-05: three parked workers held every slot while four tasks were
// ready; 2026-12-29, board task f0579734: two workers whose tasks waited for
// a date did, while two P0 tasks were ready), so a spare worker above n takes its slot, up to the workers that
// exist. A free worker has no task in progress and no open ask for Nil (Nil,
// 2026-11-08, board task 1158cd7e: a worker that waits on him for one task
// must not take another of his tasks); lower numbers first. A worker that
// holds a task and has an open ask for Nil holds its slot only while it or
// its reviewer runs (Isomux PM, 2026-12-23): an ask need not stop the work.
// waits: worker id -> its oldest open ask for Nil. engaged: workers that
// work and hold no task on the board (between the parts of a task, or given
// a task in this dispatch).
// parked: workers that take no task and hold no slot (between the parts of
// a task that waits).
export function freeWorkers(
  agents: Agent[],
  tasks: Task[],
  n: number,
  waits: Map<string, string> = new Map(),
  engaged: Set<string> = new Set(),
  parked: Set<string> = new Set(),
): Agent[] {
  return workers(agents)
    .filter((w) => !engaged.has(w.id) && !parked.has(w.id) && !busyWith(tasks, w) && !waits.has(w.id))
    .slice(0, slotsLeft(agents, tasks, n, waits, engaged, parked));
}

function slotsLeft(agents: Agent[], tasks: Task[], n: number, waits: Map<string, string>, engaged: Set<string>, parked: Set<string>): number {
  const onNil = (w: Agent) => waits.has(w.id) && !pairActive(agents, w);
  const working = workers(agents).filter((w) => engaged.has(w.id) || (!parked.has(w.id) && !onNil(w) && works(tasks, w))).length;
  return Math.max(0, n - working);
}

// The workers that take a second task when no free worker is left (Isomux PM,
// 2026-12-30, board task eb0341e2: all ten workers held a task, most of them
// waited, and a ready task went to nobody): each holds only tasks that wait
// for a date or an outside step. Fewest held tasks first. The arguments are
// those of freeWorkers, which goes first.
export function secondTaskWorkers(
  agents: Agent[],
  tasks: Task[],
  n: number,
  waits: Map<string, string> = new Map(),
  engaged: Set<string> = new Set(),
  parked: Set<string> = new Set(),
): Agent[] {
  const left = slotsLeft(agents, tasks, n, waits, engaged, parked) - freeWorkers(agents, tasks, n, waits, engaged, parked).length;
  return workers(agents)
    .filter((w) => !engaged.has(w.id) && !parked.has(w.id) && takesSecond(agents, tasks, w, waits))
    .sort((a, b) => held(tasks, a).length - held(tasks, b).length)
    .slice(0, Math.max(0, left));
}

// Every task the worker holds waits, none of them for Nil (Nil, 2026-11-08: a
// worker that waits on him for one task takes no other), and none says "no
// other task" in its state (a test at a fixed time, say). Nor does the worker
// or its reviewer run: a new conversation ends what runs.
function takesSecond(agents: Agent[], tasks: Task[], w: Agent, waits: Map<string, string>): boolean {
  const mine = held(tasks, w);
  return (
    mine.length > 0 &&
    !waits.has(w.id) &&
    !pairActive(agents, w) &&
    mine.every((t) => stateWaits(t) && !/^nil$|\bno other task\b/i.test(parseTag(t.title)!.state))
  );
}

// The line on a waiting task that names the conversation about it, before a
// new one starts for a second task.
const NOTE_START = "Loop app, ";
export function conversationNote(worker: Agent, session: string, now: number): string {
  return (
    `${NOTE_START}${new Date(now).toISOString().slice(0, 10)}: ${worker.name} takes another task while this one waits. ` +
    `The conversation about this task: GET /api/agents/${worker.id}/logs?session=${session}`
  );
}

// A worker that holds a slot: it holds a task, in the loop's claim or outside
// it, whose state does not wait.
function works(tasks: Task[], worker: Agent): boolean {
  return held(tasks, worker).some((t) => !stateWaits(t));
}

// Each worker with an open ask for Nil, by id, with that ask's id.
// An unreadable ask log leaves the worker out and names it in errors: the
// worker then counts as free, as before this rule.
export async function nilAsks(office: Pick<Office, "openAsks">, agents: Agent[], errors: string[] = []): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  if (!office.openAsks) return out;
  for (const w of workers(agents)) {
    try {
      const ask = (await office.openAsks(w.id)).find((a) => a.members.includes(DECIDER));
      if (ask) out.set(w.id, ask.id);
    } catch (err) {
      errors.push(`open asks of ${w.name} unreadable (${err instanceof Error ? err.message : String(err)}); it counts as free`);
    }
  }
  return out;
}

export function withState(tasks: Task[], state: string): Task[] {
  return tasks.filter((t) => inRoom(t) && parseTag(t.title)?.state === state);
}

export type DispatchResult = {
  // second: the worker also holds tasks that wait (secondTaskWorkers).
  // batch: one of several Sign-off changes tasks the worker got in one message.
  assigned: { worker: string; taskId: string; messaged: boolean; part?: true; second?: true; batch?: true }[];
  conflicts: string[];
  // Ready tasks the server refused because their holder is a killed agent.
  killed: string[];
  // Free workers left out because they were in a turn: a clear would cut it.
  inTurn: string[];
  // Ready tasks set to wait for an overlapping task, and waiting tasks set
  // back to ready (smart dispatch).
  waits?: { taskId: string; blocker: string }[];
  readied?: string[];
  // Start messages sent again (starts.ts).
  resent?: { worker: string; taskId: string }[];
  errors: string[];
};

// The task's age for the worker (Nil, 2026-10-20: an old task may be stale
// and need reinterpretation). Only a description edit counts as a change: a
// retag or a new priority leaves the text as old as it was.
const DAY_MS = 86_400_000;
function ago(at: number, now: number): string {
  const d = Math.floor((now - at) / DAY_MS);
  const date = new Date(at).toISOString().slice(0, 10);
  return (d < 1 ? "today" : d === 1 ? "1 day ago" : `${d} days ago`) + ` (${date})`;
}
export function ageLine(createdAt: number, editedAt: number | null | undefined, now: number): string {
  const edit =
    editedAt === undefined ? "" : editedAt === null ? "; no description edit on record" : `; description last edited ${ago(editedAt, now)}`;
  return `Filed ${ago(createdAt, now)}${edit}.`;
}

// The live agent a packet's author names (by id when the record has one), or
// undefined when that author is gone.
// Workers between the parts of a task (Author.part), by id, with the task:
// a task still on the board whose part merged and that no worker holds now.
export function partHolders(tasks: Task[], agents: Agent[], returnTo: (taskId: string) => Author | undefined): Map<string, string> {
  const out = new Map<string, string>();
  for (const t of tasks) {
    const a = returnTo(t.id);
    if (!a?.part || !inRoom(t) || (t.status !== "open" && t.status !== "in_progress") || t.assignee) continue;
    const w = liveAuthor(a, agents);
    if (w && !out.has(w.id)) out.set(w.id, t.id);
  }
  return out;
}

// A task between parts whose state waits (stateWaits) holds no slot: its worker takes no other task,
// but a spare worker above n takes the slot (Isomux PM, 2026-12-16: Worker 4
// held a slot for days on a part that waited for a push). Splits
// partHolders into the workers that hold a slot and the parked ones.
export function partSlots(tasks: Task[], parts: Map<string, string>): { engaged: Set<string>; parked: Set<string> } {
  const engaged = new Set<string>();
  const parked = new Set<string>();
  for (const [worker, id] of parts) {
    (stateWaits(tasks.find((t) => t.id === id)) ? parked : engaged).add(worker);
  }
  return { engaged, parked };
}

export function liveAuthor(author: Author | undefined, agents: Agent[]): Agent | undefined {
  if (!author || !WORKER_NAMES.includes(author.name)) return undefined;
  return agents.find((a) => (author.agentId ? a.id === author.agentId : a.name === author.name));
}

// The Sign-off changes tasks the server files when Nil approves an item with
// a comment (board task a6b9f9f4: five small ones took five workers and five
// gates). One worker gets those that are ready together.
export const EDITS_TITLE = "Sign-off changes: ";
export function isEdits(t: Task): boolean {
  return Boolean(parseTag(t.title)?.rest.startsWith(EDITS_TITLE));
}
// Whether more of a burst may still come.
export function editsCollect(edits: Task[], now: number): boolean {
  const at = edits.map((t) => t.createdAt);
  return at.length > 0 && now - Math.max(...at) < EDITS_QUIET_MS && now - Math.min(...at) < EDITS_MAX_WAIT_MS;
}

// Each worker starts its task in a fresh conversation: dispatch clears it
// first, and leaves out a worker in a turn or one whose clear failed, so no
// task lands on top of earlier work (Isomux PM, 2026-11-05). The next
// dispatch tries it again.
// returnTo: who wrote the task's design packet. Such a task goes back to its
// author, also a worker above n, and waits while the author holds another
// task that does not wait; only a gone author lets another worker take it
// (task 8307e0fb).
// starts: the start messages the app watches until the worker has them.
export async function dispatch(
  office: Office,
  n: number,
  now = Date.now(),
  floor: string | null = null,
  returnTo: (taskId: string) => Author | undefined = () => undefined,
  starts?: Starts,
): Promise<DispatchResult> {
  const out: DispatchResult = { assigned: [], conflicts: [], killed: [], inTurn: [], waits: [], readied: [], errors: [] };
  const [tasks, agents] = await Promise.all([office.tasks(), office.agents()]);
  const running = active(tasks);

  // Smart dispatch: the state part of the tag says why a task waits, and
  // follows the board. A 409 means someone changed the task: the next run
  // reads it again.
  async function setState(t: Task, state: string): Promise<boolean> {
    const res = await office.patchTask(t.id, { version: t.version, title: retag(t.title, state) });
    if (!res.ok && res.status !== 409) out.errors.push(`PATCH ${t.id} (state ${state}) answered ${res.status}`);
    return res.ok;
  }
  for (const { task, blocker } of areaWaits(tasks)) {
    const b = blockerOf(task, running);
    if (!b) {
      if (await setState(task, "ready")) out.readied!.push(task.id);
    } else if (b.id !== blocker && (await setState(task, waitsState(b.id)))) out.waits!.push({ taskId: task.id, blocker: b.id });
  }
  const parked = new Set<string>();
  for (const t of readyQueue(tasks)) {
    const b = blockerOf(t, running);
    if (!b) continue;
    parked.add(t.id);
    if (await setState(t, waitsState(b.id))) out.waits!.push({ taskId: t.id, blocker: b.id });
  }
  const queue = readyQueue(tasks, floor).filter((t) => !parked.has(t.id));
  // Tasks this run gave out: a later task that overlaps one stays ready, and
  // the next run sets it to wait.
  const given: Task[] = [];
  const author = new Map(queue.map((t) => [t.id, liveAuthor(returnTo(t.id), agents)]));
  const waits = queue.length ? await nilAsks(office, agents, out.errors) : new Map<string, string>();
  const second = new Set(workers(agents).filter((w) => takesSecond(agents, tasks, w, waits)).map((w) => w.id));
  const busy = new Set(workers(agents).filter((w) => busyWith(tasks, w) && !second.has(w.id)).map((w) => w.id));

  // Before a second task: each waiting task names the conversation about it,
  // so the worker can read it again after the clear. Without that, no clear.
  async function noteConversation(worker: Agent): Promise<boolean> {
    try {
      const session = await office.conversationId!(worker.id);
      if (!session) return true;
      for (const { id } of held(tasks, worker)) {
        const t = await office.task(id);
        // The line is still on top: nobody worked on the task since.
        if (t.description?.startsWith(NOTE_START)) continue;
        const res = await office.patchTask(id, { version: t.version, description: `${conversationNote(worker, session, now)}\n\n${t.description ?? ""}`.trimEnd() });
        if (!res.ok) throw new Error(`PATCH ${id} answered ${res.status}`);
      }
      return true;
    } catch (err) {
      out.errors.push(`no second task for ${worker.name}: its conversation is not on its waiting task (${err instanceof Error ? err.message : String(err)})`);
      return false;
    }
  }

  // Clears the worker's conversation once per dispatch; true when it is clear.
  const cleared = new Map<string, boolean>();
  async function clear(worker: Agent): Promise<boolean> {
    const done = cleared.get(worker.id);
    if (done !== undefined) return done;
    let ok = false;
    if (worker.inFlightTurn || worker.pendingPrompt) out.inTurn.push(worker.name);
    else if (!second.has(worker.id) || (await noteConversation(worker))) {
      const res = await office.newConversation(worker.id);
      ok = res.ok;
      if (!ok) out.errors.push(`new conversation for ${worker.name} answered ${res.status}; it gets no task until one succeeds`);
    }
    cleared.set(worker.id, ok);
    return ok;
  }

  // One claim; true when the worker got the task.
  async function claim(worker: Agent, task: Task): Promise<boolean> {
    const res = await office.patchTask(task.id, {
      version: task.version,
      assignee: worker.name,
      status: "in_progress",
    });
    if (!res.ok) {
      // 409: someone changed the task since our read, or its holder is a
      // killed agent; either way it is not ours to take.
      if (res.status === 409 && res.killed) out.killed.push(task.id);
      else if (res.status === 409) out.conflicts.push(task.id);
      else out.errors.push(`PATCH ${task.id} answered ${res.status}`);
      return false;
    }
    busy.add(worker.id);
    given.push(task);
    return true;
  }

  // The message that starts a claimed task, or a batch of them. part: the
  // worker goes on with the next part of its task in the conversation it has.
  // It gets a message too (board task a6b9f9f4: Worker 8 waited 32 minutes
  // for one).
  async function start(worker: Agent, batch: Task[], part = false): Promise<void> {
    const task = batch[0];
    // An unreadable history leaves the edit out, not the dispatch.
    const many = batch.length > 1;
    const edited = part || many ? undefined : await office.lastEdited(task.id).catch(() => undefined);
    const also = part ? { part: true as const } : second.has(worker.id) ? { second: true as const } : {};
    const text =
      `${startLine(task.id)}\n` +
      (many ? `A batch of ${batch.length} sign-off changes tasks, all yours: see "A batch" in the skill.\n` : "") +
      batch.map((t) => `${many ? `${t.id} ` : ""}${t.title}\n`).join("") +
      (many
        ? ""
        : part
        ? "The next part of this task starts now, in the conversation you have: go on with what the task says is left. If you are at work on it already, this message changes nothing."
        : ageLine(task.createdAt, edited, now)) +
      ("second" in also ? `\nYou also hold ${held(tasks, worker).map((t) => t.id).join(", ")}, which waits: see "A second task" in the skill.` : "");
    const watch = starts?.add({ agentId: worker.id, worker: worker.name, taskId: task.id, text }, now);
    const messaged = await office.message(text, worker.id);
    if (watch) starts!.sent(watch, now, messaged);
    if (!messaged) out.errors.push(`message to ${worker.name} about ${task.id} failed; the next dispatch sends it again`);
    for (const t of batch) out.assigned.push({ worker: worker.name, taskId: t.id, messaged, ...also, ...(many ? { batch: true as const } : {}) });
  }

  // A free author takes its own task first, before any new one.
  for (const task of queue) {
    const w = author.get(task.id);
    if (!w || busy.has(w.id) || blockerOf(task, given)) continue;
    const part = Boolean(returnTo(task.id)?.part);
    if ((part || (await clear(w))) && (await claim(w, task))) await start(w, [task], part);
  }
  // A worker between the parts of a task takes no other task.
  // One whose task waits (partSlots) holds no slot.
  const between = partSlots(tasks, partHolders(tasks, agents, returnTo));
  const engaged = new Set([...between.engaged, ...out.assigned.map((a) => agents.find((x) => x.name === a.worker)!.id)]);
  for (const id of [...engaged, ...between.parked]) busy.add(id);
  // The rest go in queue order; a task whose author lives waits for it.
  const unowned = queue.filter((t) => !author.get(t.id));
  const hold = editsCollect(unowned.filter(isEdits), now);
  const rest = unowned.filter((t) => !(hold && isEdits(t)));
  const free = freeWorkers(agents, tasks, n, waits, engaged, between.parked);
  for (const worker of [...free, ...secondTaskWorkers(agents, tasks, n, waits, engaged, between.parked)]) {
    if (busy.has(worker.id)) continue;
    // Nothing left to give: no clear for nothing.
    if (!rest.some((t) => !blockerOf(t, given))) break;
    if (!(await clear(worker))) continue;
    while (rest.length > 0) {
      const t = rest.shift()!;
      if (blockerOf(t, given)) continue;
      // Tasks of one batch may overlap: one worker does them one by one.
      const more = isEdits(t) ? rest.filter((x) => isEdits(x) && !blockerOf(x, given)).slice(0, EDITS_BATCH - 1) : [];
      const got: Task[] = [];
      for (const x of [t, ...more]) if (await claim(worker, x)) got.push(x);
      rest.splice(0, rest.length, ...rest.filter((x) => !more.includes(x)));
      if (!got.length) continue;
      await start(worker, got);
      break;
    }
  }
  return out;
}

// How long until a run that is due every everyMs, after the last one at
// lastAt (null: never ran). 0 when it is due now.
export function dueIn(lastAt: number | null, now: number, everyMs: number): number {
  return lastAt === null ? 0 : Math.max(0, lastAt + everyMs - now);
}

// push: the push point the tick woke Isomux Main for, or null.
// scout: the sign-off items the tick told the Scout about (batchAsks).
// site: the site-only merges the tick told Main to push alone.
export type TickResult = { nudged: { worker: string; taskId: string }[]; main: number | null; push?: string | null; site?: string[]; scout?: string[]; errors: string[] };

// The push point the tick wakes Isomux Main for (Isomux PM, 2026-11-01): Main
// pushes signed-off push points on its own at the tick (Nil, 2026-10-31), so
// the app wakes it when push.ok holds at a sha that is not on origin/main.
// At every tick, not once per sha (board task 284b8482: a wake Main let pass,
// for a restart that waits, was not sent again), except while Main's push is
// in flight (pushing).
export function pushToWake(check: { ok: boolean; sha: string | null }, pushing: boolean, onOrigin: (sha: string) => boolean): string | null {
  if (!check.ok || !check.sha || pushing || onOrigin(check.sha)) return null;
  return check.sha;
}

export function pushWakeText(sha: string): string {
  return (
    `/isomux-main tick: push point ${sha} is signed off and not on origin/main (GET /api/signoff push.ok). ` +
    "Push it as your skill's push step says; if merged server changes wait for a restart, push after it."
  );
}

// The site-only merges to wake Main for: each once (woken holds "task:commit").
export function siteToWake(site: { taskId: string; commit: string }[], woken: string[]): { taskId: string; commit: string }[] {
  return site.filter((x) => !woken.includes(`${x.taskId}:${x.commit}`));
}

export function siteWakeText(site: { taskId: string; commit: string }[]): string {
  return (
    `/isomux-main tick: signed-off site-only merges go out alone (GET /api/signoff push.site): ${site.map((x) => `${x.taskId} (${x.commit.slice(0, 10)})`).join(", ")}. ` +
    'Push each as your skill\'s site step says, and report it with POST /api/signoff/pushed {"commit":"<sha you pushed>","site":"<taskId>"}.'
  );
}

export function workerTickText(taskId: string): string {
  return (
    `/isomux-loop-worker tick ${taskId}: if your work on it stopped short of its next hand-off, continue it. ` +
    "If you wait on your reviewer, check that it is working and nudge it if it stopped. Otherwise end the turn."
  );
}

// Workers 1..n get the nudge for any task they hold. A worker above n (after
// Nil lowered n) keeps it only while it holds a loop-tagged task, so it can
// finish; batch work outside the loop is untagged and gets no nudge.
// push: a push point to wake Isomux Main for (pushToWake). Main gets it even
// when busy, as a queued message, so the wake is not lost.
export async function tick(office: Office, n: number, push: string | null = null, site: { taskId: string; commit: string }[] = []): Promise<TickResult> {
  const out: TickResult = { nudged: [], main: null, push: null, site: [], errors: [] };
  const [tasks, agents] = await Promise.all([office.tasks(), office.agents()]);
  for (const w of workers(agents)) {
    const inLoop = WORKER_NAMES.indexOf(w.name) < n;
    // A tick for a task whose state waits costs a turn that only finds it
    // still waiting (board tasks e76eb0c9, f0579734): Nil's reply, or the
    // message the worker scheduled for itself, wakes it.
    const held = heldBy(tasks, w).filter(
      (t) => (inLoop || DISPATCH_CLASSES.includes(parseTag(t.title)?.class ?? "")) && !stateWaits(t),
    );
    if (held.length === 0 || w.inFlightTurn) continue;
    if (await office.message(workerTickText(held[0].id), w.id))
      out.nudged.push({ worker: w.name, taskId: held[0].id });
    else out.errors.push(`tick message to ${w.name} failed`);
  }
  const merging = withState(tasks, "merging").length;
  const main = agents.find((a) => a.name === MAIN_NAME);
  const toMerge = merging > 0 && main && !main.inFlightTurn;
  if (main && (toMerge || push || site.length)) {
    const text = [toMerge ? `/isomux-main tick: ${merging} tasks wait to merge.` : "", push ? pushWakeText(push) : "", site.length ? siteWakeText(site) : ""].filter(Boolean).join("\n");
    if (await office.message(text, main.id)) {
      if (toMerge) out.main = merging;
      out.push = push;
      out.site = site.map((x) => `${x.taskId}:${x.commit}`);
    } else out.errors.push("tick message to Isomux Main failed");
  } else if (push || site.length) out.errors.push("Isomux Main is not in the office: no push wake");
  return out;
}

export type Status = {
  // What dispatch takes: the ready tasks at the floor or higher.
  ready: Task[];
  // Ready tasks that wait for their packet's author: task id -> worker name.
  returnTo: Record<string, string>;
  // Ready tasks below the floor, which wait until it is lowered.
  belowFloor: number;
  holding: { worker: string; task: Task }[];
  freeWorkers: string[];
  // Workers that only wait and take a second task when no free one is left.
  secondTaskWorkers: string[];
  // Workers without a task that wait on Nil: they take no new task.
  waitsOnNil: { worker: string; ask: string }[];
  // Tasks workers hold outside the loop's claim: they take no new task.
  heldOutside: { worker: string; task: string }[];
  // Workers between the parts of a task: they get it back, and no other task.
  betweenParts: { worker: string; task: string }[];
  merging: Task[];
  // Tasks that wait for an overlapping task (smart dispatch): id, the
  // blocker, and the task's areas.
  areaWaits: { id: string; blocker: string; areas: string[] }[];
};

export function status(
  agents: Agent[],
  tasks: Task[],
  n: number,
  floor: string | null = null,
  returnTo: (taskId: string) => Author | undefined = () => undefined,
  waits: Map<string, string> = new Map(),
): Status {
  const ready = readyQueue(tasks, floor);
  const parts = partHolders(tasks, agents, returnTo);
  const between = partSlots(tasks, parts);
  const back = ready.flatMap((t) => {
    const w = liveAuthor(returnTo(t.id), agents);
    return w ? [[t.id, w.name] as const] : [];
  });
  return {
    ready,
    returnTo: Object.fromEntries(back),
    belowFloor: readyQueue(tasks).length - ready.length,
    holding: holdings(agents, tasks).map((h) => ({ worker: h.worker.name, task: h.task })),
    freeWorkers: freeWorkers(agents, tasks, n, waits, between.engaged, between.parked).map((w) => w.name),
    secondTaskWorkers: secondTaskWorkers(agents, tasks, n, waits, between.engaged, between.parked).map((w) => w.name),
    betweenParts: workers(agents).flatMap((w) => (parts.has(w.id) ? [{ worker: w.name, task: parts.get(w.id)! }] : [])),
    waitsOnNil: workers(agents).flatMap((w) => (waits.has(w.id) && !busyWith(tasks, w) ? [{ worker: w.name, ask: waits.get(w.id)! }] : [])),
    heldOutside: workers(agents).flatMap((w) => heldOutside(tasks, w).map((t) => ({ worker: w.name, task: t.id }))),
    merging: withState(tasks, "merging"),
    areaWaits: areaWaits(tasks).map(({ task, blocker }) => ({ id: task.id, blocker, areas: areasOf(task) })),
  };
}

// Open tasks with no [<class> | <state>] tag and no card in the app (a
// proposal or packet not written to the board yet): the curator has not
// proposed them. P4 (backlog) is left out: it gets a card only when the
// curator proposes to promote it (Nil, 2026-10-19).
export function unclassified(tasks: Task[], cards: Set<string>): Task[] {
  return tasks
    .filter((t) => inRoom(t) && t.status === "open" && t.priority !== "P4" && parseTag(t.title) === null && !cards.has(t.id))
    .sort((a, b) => a.createdAt - b.createdAt);
}

// Backlog tasks (P4, no card) the curator has not recommended and Nil has
// not kept: the curator wake asks for their recommendation (Isomux PM,
// 2026-10-23), so a new backlog task does not wait for a chance read.
export function unrecommended(backlog: Task[], hasRec: (id: string) => boolean, kept: (t: Task) => boolean): Task[] {
  return backlog.filter((t) => !hasRec(t.id) && !kept(t));
}

// The curator wake's one message; null when neither part has a task.
export function wakeText(found: string[], backlog: string[], api: string): string | null {
  if (!found.length && !backlog.length) return null;
  const n = (k: number, one: string, many: string) => `${k} ${k === 1 ? one : many}`;
  const parts: string[] = [];
  if (found.length)
    parts.push(
      `${n(found.length, "open task", "open tasks")} in the Isomux room ha${found.length === 1 ? "s" : "ve"} no tag and no card in the loop app; propose ${found.length === 1 ? "it" : "them"}: ${found.join(", ")}.`,
    );
  if (backlog.length)
    parts.push(
      `${n(backlog.length, "backlog (P4) task has", "backlog (P4) tasks have")} no recommendation; recommend ${backlog.length === 1 ? "it" : "them"} (POST /api/proposals with the P4 task as it is, any choice; it shows on the Backlog tab): ${backlog.join(", ")}.`,
    );
  return `/isomux-curator ${parts.join(" ")} API: curl -s ${api}/api/help`;
}

// The ids among taskIds that cannot carry a card, given every task of the
// room: gone (the room's list does not have it: another room, global or
// deleted) and closed (done or obsolete).
export function offBoard(taskIds: string[], tasks: Task[]): { gone: string[]; closed: string[] } {
  const byId = new Map(tasks.map((t) => [t.id, t]));
  const out = { gone: [] as string[], closed: [] as string[] };
  for (const id of taskIds) {
    const t = byId.get(id);
    if (!t) out.gone.push(id);
    else if (t.status === "done" || t.status === "obsolete") out.closed.push(id);
  }
  return out;
}

// Undecided triage cards whose task closed (done or obsolete) or left the
// board: Nil should not triage them. A decided card stays: it is his.
export function staleCards(openCardIds: string[], tasks: Task[]): string[] {
  const { gone, closed } = offBoard(openCardIds, tasks);
  return openCardIds.filter((id) => gone.includes(id) || closed.includes(id));
}

// The log line for withdrawn cards, which tells the two causes apart.
export function withdrawLine(ids: string[], tasks: Task[]): string {
  const { gone, closed } = offBoard(ids, tasks);
  const parts: string[] = [];
  if (closed.length) parts.push(`closed (done or obsolete): ${closed.join(", ")}`);
  if (gone.length) parts.push(`gone from the room's task list: ${gone.join(", ")}`);
  return `withdrew cards; ${parts.join("; ")}`;
}

// Why POST /api/proposals refuses these tasks, or null when it takes them all.
// A card for a task outside the room is withdrawn at the next board read.
export function proposalRefusal(taskIds: string[], tasks: Task[], roomId: string): string | null {
  const { gone, closed } = offBoard(taskIds, tasks);
  const parts: string[] = [];
  if (gone.length)
    parts.push(`not in the loop's room (${roomId}): ${gone.join(", ")}. Move each task to the room (PATCH /api/tasks/<id> with its version and "roomId":"${roomId}") and propose again`);
  if (closed.length) parts.push(`closed (done or obsolete): ${closed.join(", ")}`);
  return parts.length ? `no proposals were taken; tasks ${parts.join("; tasks ")}` : null;
}

// The stall alarm (Isomux PM, 2026-12-05: at 18:20Z no worker worked while
// four tasks were ready, and only Nil saw it). Two kinds, each an episode
// that starts when its condition first holds at a dispatch and ends when it
// no longer holds; Isomux PM gets one message per episode, after STALL_MS:
// - short: a ready task waits and fewer workers are in a turn than n (or
//   than the workers that exist, when fewer exist);
// - idle: a ready task waits and no worker is in a turn.
// A worker counts as in a turn while it, or its reviewer (Isomux Reviewer
// <same number>), runs a turn, has a prompt queued, or runs a background
// command (Isomux PM, 2026-12-05: a reviewer's desktop model run): a worker
// that waits for its review is working.
export type StallEpisode = { since: number; alarmed?: true };
export type StallState = { short?: StallEpisode; idle?: StallEpisode };
export type StallAlarm = { kind: "short" | "idle"; text: string };

function inTurn(a: Agent | undefined): boolean {
  return Boolean(a && (a.inFlightTurn || a.pendingPrompt || a.backgroundTasks?.length));
}
// The worker or its reviewer runs.
function pairActive(agents: Agent[], w: Agent): boolean {
  return inTurn(w) || inTurn(agents.find((a) => a.name === w.name.replace("Worker", "Reviewer")));
}

export function stallCheck(
  agents: Agent[],
  tasks: Task[],
  n: number,
  floor: string | null,
  returnTo: (taskId: string) => Author | undefined,
  waits: Map<string, string>,
  now: number,
  state: StallState,
): { state: StallState; alarm: StallAlarm | null } {
  const ready = readyQueue(tasks, floor);
  const all = workers(agents);
  const busy = (w: Agent) => pairActive(agents, w);
  const active = all.filter(busy).length;
  const cap = Math.min(n, all.length);
  const next: StallState = {};
  const episode = (holds: boolean, old: StallEpisode | undefined): StallEpisode | undefined =>
    holds ? (old ?? { since: now }) : undefined;
  next.short = episode(ready.length > 0 && active < cap, state.short);
  next.idle = episode(ready.length > 0 && all.length > 0 && active === 0, state.idle);
  const due = (e: StallEpisode | undefined) => Boolean(e && !e.alarmed && now - e.since >= STALL_MS);
  const kind = due(next.idle) ? "idle" : due(next.short) ? "short" : null;
  if (!kind) return { state: next, alarm: null };
  const since = next[kind]!.since;
  const parts = partHolders(tasks, agents, returnTo);
  const between = partSlots(tasks, parts);
  const free = new Set(freeWorkers(agents, tasks, n, waits, between.engaged, between.parked).map((w) => w.id));
  const second = new Set(secondTaskWorkers(agents, tasks, n, waits, between.engaged, between.parked).map((w) => w.id));
  const lines = all.map((w) => {
    const held = heldBy(tasks, w).map((t) => `${t.id} [${parseTag(t.title)?.state ?? "untagged"}]`);
    const outside = heldOutside(tasks, w).map((t) => t.id);
    const why = [
      held.length ? `holds ${held.join(", ")}` : "",
      outside.length ? `holds outside the loop ${outside.join(", ")}` : "",
      busyWith(tasks, w) && !works(tasks, w) ? `only waits; no slot${second.has(w.id) ? "; can take a second task" : ""}` : "",
      parts.has(w.id) ? `between the parts of ${parts.get(w.id)}${between.parked.has(w.id) ? " (it waits; no slot)" : ""}` : "",
      waits.has(w.id) ? `parked on Nil's ask ${waits.get(w.id)}` : "",
      free.has(w.id) ? "free" : "",
    ].filter(Boolean);
    return `- ${w.name}: ${busy(w) ? "in a turn" : "not in a turn"}; ${why.join("; ") || "no slot (above the cap)"}`;
  });
  const minutes = Math.round((now - since) / 60_000);
  const text = [
    kind === "idle"
      ? `Loop stall: no worker has been in a turn for ${minutes} minutes while ${ready.length} task(s) are ready.`
      : `Loop stall: for ${minutes} minutes, ${ready.length} task(s) are ready and fewer workers are in a turn than the cap allows (${active} of ${cap}; workers setting ${n}).`,
    `Ready: ${ready.slice(0, 8).map((t) => t.id).join(", ")}${ready.length > 8 ? ", ..." : ""}${floor ? ` (floor ${floor})` : ""}.`,
    "Workers (a worker parked on Nil, holding only tasks in state nil or \"after ...\", or between the parts of such a task, holds no slot):",
    ...lines,
    "One message per episode: the next comes after this stall ends and a new one lasts 30 minutes. GET /api/status on the loop app has the details.",
  ].join("\n");
  next[kind] = { since, alarmed: true };
  // The idle alarm covers the short one.
  if (kind === "idle" && next.short) next.short = { ...next.short, alarmed: true };
  return { state: next, alarm: { kind, text } };
}
