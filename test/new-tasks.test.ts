import { describe, expect, test } from "bun:test";
import { changes, NewTasks, newTasksText, unreported, waits, type Reported } from "../src/new-tasks";
import type { Office, Task } from "../src/office";
import { tempDir } from "./tmp";

const ROOM = "e6818e47";
let seq = 0;
function task(over: Partial<Task> = {}): Task {
  seq++;
  return { id: `n${seq}`, title: `Task ${seq}`, description: "", status: "open", priority: "P2", createdAt: seq, roomId: ROOM, version: `v${seq}`, ...over };
}

function stub(tasks: Task[], deliver = true) {
  const messages: string[] = [];
  const targets: (string | undefined)[] = [];
  const office = {
    tasks: async () => tasks.map((t) => ({ ...t })),
    async message(text: string, to?: string) {
      messages.push(text);
      targets.push(to);
      return deliver;
    },
  } as unknown as Office;
  return { office, messages, targets };
}

// A store whose first run is behind it (the seed), with tasks reported once.
async function reportedOnce(tasks: Task[]) {
  const dir = tempDir();
  const s = new NewTasks(dir);
  const st = stub([...tasks]);
  const hidden = tasks.splice(0);
  await s.run(st.office);
  tasks.push(...hidden);
  const live = stub(tasks);
  await s.run(live.office);
  live.messages.length = 0;
  return { dir, s, st: live };
}

describe("new-task wake-up", () => {
  test("a task waits when open in the room, unassigned, P0-P3 or no priority, and untagged", () => {
    expect(waits(task())).toBe(true);
    expect(waits(task({ priority: null }))).toBe(true);
    expect(waits(task({ priority: undefined }))).toBe(true);
    for (const over of [
      { title: "[go | ready] tagged" },
      { title: "[design | nil] tagged" },
      { assignee: "Isomux Worker 1" },
      { priority: "P4" },
      { status: "in_progress" },
      { status: "done" },
      { roomId: "other" },
    ])
      expect([over, waits(task(over))]).toEqual([over, false]);
  });

  test("unreported keeps the waiting tasks that were not reported, oldest first", () => {
    const keep = task();
    const p0 = task({ priority: "P0", createdAt: 0 });
    const seen = task();
    const reported: Reported = { [seen.id]: { version: seen.version, text: "", waiting: true } };
    expect(unreported([keep, task({ title: "[go | ready] x" }), seen, p0], reported).map((t) => t.id)).toEqual([p0.id, keep.id]);
  });

  test("the message is one line per task with the whole title, to the app's default target", async () => {
    const a = task({ title: "First  task\nwith a break" });
    const b = task({ title: "Second" });
    expect(newTasksText([a, b])).toBe(`/isomux-curator New tasks for triage: ${a.id} First task with a break\n${b.id} Second`);
    const tasks: Task[] = [];
    const dir = tempDir();
    const s = new NewTasks(dir);
    const o = stub(tasks);
    await s.run(o.office);
    tasks.push(a, b);
    expect((await s.run(o.office)).reported).toEqual([a.id, b.id]);
    expect([o.messages, o.targets]).toEqual([[newTasksText([a, b])], [undefined]]);
  });

  test("the first run takes what it finds as reported; later tasks are reported once, also after a restart", async () => {
    const dir = tempDir();
    const tasks = [task({ title: "Reported by Antifeed" })];
    const o = stub(tasks);
    expect(await new NewTasks(dir).run(o.office, 1)).toEqual({ at: 1, reported: [], changed: [], seeded: 1 });
    const fresh = task({ title: "Fresh" });
    tasks.push(fresh);
    const s = new NewTasks(dir);
    expect((await s.run(o.office)).reported).toEqual([fresh.id]);
    expect((await s.run(o.office)).reported).toEqual([]);
    expect((await new NewTasks(dir).run(o.office)).reported).toEqual([]);
    expect(o.messages).toHaveLength(1);
  });

  test("a failed message records nothing, so the next run sends the task again", async () => {
    const dir = tempDir();
    const tasks: Task[] = [];
    const down = stub(tasks, false);
    await new NewTasks(dir).run(down.office);
    const t = task();
    tasks.push(t);
    const s = new NewTasks(dir);
    expect(await s.run(down.office, 5)).toMatchObject({ reported: [], error: expect.any(String) });
    expect((await s.run(stub(tasks).office)).reported).toEqual([t.id]);
  });

  test("a task that stops waiting (assigned, tagged, P4, closed) is reported as stopped, once", async () => {
    const assigned = task({ title: "Assigned" });
    const tagged = task({ title: "Tagged" });
    const backlog = task({ title: "Backlog" });
    const closed = task({ title: "Closed" });
    const tasks = [assigned, tagged, backlog, closed];
    const { s, st } = await reportedOnce(tasks);
    assigned.assignee = "Isomux Worker 1";
    tagged.title = "[go | ready] Tagged";
    backlog.priority = "P4";
    tasks.splice(3, 1); // done: the listing no longer has it
    expect(await s.run(st.office, 3)).toEqual({ at: 3, reported: [], changed: [assigned.id, tagged.id, backlog.id, closed.id] });
    expect(st.messages).toEqual([
      `/isomux-curator Changed tasks: ${assigned.id} stopped | Assigned\n${tagged.id} stopped | [go | ready] Tagged\n${backlog.id} stopped | Backlog\n${closed.id} stopped | (not on the open board)`,
    ]);
    expect((await s.run(st.office)).changed).toEqual([]);
  });

  test("an edit of the title or description while it waits is reported; a new priority is not", async () => {
    const t = task({ title: "Old title" });
    const tasks = [t];
    const { s, st } = await reportedOnce(tasks);
    t.priority = "P1";
    t.version = "y1";
    expect((await s.run(st.office)).changed).toEqual([]);
    t.description = "More detail.";
    t.version = "y2";
    expect((await s.run(st.office)).changed).toEqual([t.id]);
    t.title = "New title";
    expect((await s.run(st.office)).changed).toEqual([t.id]);
    expect(st.messages).toEqual([`/isomux-curator Changed tasks: ${t.id} edited | Old title`, `/isomux-curator Changed tasks: ${t.id} edited | New title`]);
    expect((await s.run(st.office)).changed).toEqual([]);
  });

  test("a task that waits again is reported (its assignee removed, or its tag)", async () => {
    const t = task({ title: "Back" });
    const tasks = [t];
    const { s, st } = await reportedOnce(tasks);
    t.assignee = "Isomux Worker 2";
    await s.run(st.office);
    t.assignee = null;
    expect((await s.run(st.office)).changed).toEqual([t.id]);
    expect(st.messages.at(-1)).toBe(`/isomux-curator Changed tasks: ${t.id} waits again | Back`);
  });

  test("new and changed tasks go in one message, and a failed message records neither", async () => {
    const old = task({ title: "Old" });
    const tasks = [old];
    const { dir } = await reportedOnce(tasks);
    old.status = "obsolete";
    const fresh = task({ title: "Fresh" });
    tasks.push(fresh);
    const down = stub(tasks, false);
    expect(await new NewTasks(dir).run(down.office)).toMatchObject({ reported: [], changed: [], error: expect.any(String) });
    const up = stub(tasks);
    expect(await new NewTasks(dir).run(up.office, 9)).toEqual({ at: 9, reported: [fresh.id], changed: [old.id] });
    expect(up.messages).toEqual([`/isomux-curator New tasks for triage: ${fresh.id} Fresh\nChanged tasks: ${old.id} stopped | Old`]);
  });

  test("changes() reads only reported tasks", () => {
    expect(changes([task()], {})).toEqual([]);
  });

  test("an empty listing while reported tasks wait records nothing and reports no stops", async () => {
    const t = task({ title: "Still there" });
    const { dir } = await reportedOnce([t]);
    const empty = stub([]);
    await expect(new NewTasks(dir).run(empty.office)).rejects.toThrow("empty");
    expect(empty.messages).toEqual([]);
    expect((await new NewTasks(dir).run(stub([t]).office)).changed).toEqual([]);
  });

  test("an old store (id -> version) is taken as it is: the next run records what it sees and reports no change for it", async () => {
    const dir = tempDir();
    const tagged = task({ title: "[go | ready] decided since" });
    const waiting = task({ title: "Still waiting" });
    const gone = "n-gone";
    await Bun.write(`${dir}/new-tasks.json`, JSON.stringify({ [tagged.id]: "old1", [waiting.id]: "old2", [gone]: "old3" }));
    const tasks = [tagged, waiting];
    const fresh = task({ title: "Fresh" });
    tasks.push(fresh);
    const o = stub(tasks);
    const s = new NewTasks(dir);
    expect(await s.run(o.office)).toEqual({ at: expect.any(Number), reported: [fresh.id], changed: [] });
    waiting.description = "edited";
    expect((await new NewTasks(dir).run(o.office)).changed).toEqual([waiting.id]);
    expect(o.messages).toEqual([newTasksText([fresh]), `/isomux-curator Changed tasks: ${waiting.id} edited | Still waiting`]);
  });
});

describe("new-task wake-up with batchAsks", () => {
  test("hold keeps news and changes for the next run without hold", async () => {
    const old = task({ title: "Old" });
    const tasks = [old];
    const { s, st } = await reportedOnce(tasks);
    const fresh = task({ title: "Fresh" });
    tasks.push(fresh);
    old.assignee = "Isomux Worker 1";
    expect(await s.run(st.office, 1, true)).toEqual({ at: 1, reported: [], changed: [], held: 2 });
    expect(await s.run(st.office, 2, true)).toMatchObject({ held: 2 });
    expect(st.messages).toEqual([]);
    expect(await s.run(st.office, 3)).toEqual({ at: 3, reported: [fresh.id], changed: [old.id] });
    expect(st.messages).toHaveLength(1);
    expect(await s.run(st.office, 4, true)).toEqual({ at: 4, reported: [], changed: [] });
  });

  test("a new P0 task sends everything at once, also under hold", async () => {
    const old = task({ title: "Old" });
    const tasks = [old];
    const { s, st } = await reportedOnce(tasks);
    old.title = "Old, edited";
    const urgent = task({ title: "Urgent", priority: "P0" });
    tasks.push(urgent);
    expect(await s.run(st.office, 1, true)).toEqual({ at: 1, reported: [urgent.id], changed: [old.id] });
    expect(st.messages).toHaveLength(1);
  });

  test("an edit to P0 of a reported task is not a new P0 task: it stays held", async () => {
    const old = task({ title: "Old" });
    const tasks = [old];
    const { s, st } = await reportedOnce(tasks);
    old.priority = "P0";
    old.title = "Old, edited";
    expect(await s.run(st.office, 1, true)).toMatchObject({ held: 1 });
    expect(st.messages).toEqual([]);
  });
});

// Isomux Worker 3, task 4d95115d (cut B5): a stopped task's ask needs no Curator turn.
describe("stopped tasks: the app deletes the Curator's ask itself", () => {
  function withAsks(tasks: Task[], asks: { id: string; prompt: string }[], status = 204) {
    const st = stub(tasks);
    const deleted: string[] = [];
    Object.assign(st.office, {
      ownAsks: async () => asks.filter((a) => !deleted.includes(a.id)),
      deleteOwnAsk: async (id: string) => {
        deleted.push(id);
        return status;
      },
    });
    return { ...st, deleted };
  }

  test("an open ask with the task's title is deleted, and the Curator gets no line for it", async () => {
    const a = task({ title: "Fix the card" });
    const b = task({ title: "Other thing" });
    const { s } = await reportedOnce([a, b]);
    a.title = "[go | ready] Fix the card";
    const live = withAsks([a, b], [{ id: "ask-a", prompt: "Fix the card\n\nCurator: go P2." }, { id: "ask-b", prompt: "Other thing\n\nCurator: hold." }]);
    const r = await s.run(live.office);
    expect([live.deleted, live.messages, r.closedAsks]).toEqual([["ask-a"], [], ["ask-a"]]);
    // Recorded: the next run reports nothing.
    const again = withAsks([a, b], []);
    await s.run(again.office);
    expect(again.messages).toEqual([]);
  });

  test("a stopped task with no open ask is dropped, unless the Curator has an ask the app cannot place", async () => {
    const a = task({ title: "Fix the card" });
    const { s } = await reportedOnce([a]);
    a.status = "done";
    const none = withAsks([a], []);
    await s.run(none.office);
    expect(none.messages).toEqual([]);
    const b = task({ title: "Fix the card" });
    const { s: s2 } = await reportedOnce([b]);
    b.status = "done";
    const loose = withAsks([b], [{ id: "x", prompt: "A packet question\n\n..." }]);
    await s2.run(loose.office);
    expect([loose.deleted, loose.messages.length]).toEqual([[], 1]);
    expect(loose.messages[0]).toContain(`${b.id} stopped`);
  });

  test("the line stays with the Curator when a delete fails or a waiting task has the same title", async () => {
    const a = task({ title: "Same" });
    const { s } = await reportedOnce([a]);
    a.assignee = "Someone";
    const busy = withAsks([a], [{ id: "ask-a", prompt: "Same" }], 409);
    await s.run(busy.office);
    expect(busy.messages[0]).toContain(`${a.id} stopped`);
    const b = task({ title: "Twin" });
    const c = task({ title: "Twin" });
    const { s: s2 } = await reportedOnce([b, c]);
    b.status = "obsolete";
    const twin = withAsks([b, c], [{ id: "ask-c", prompt: "Twin" }]);
    await s2.run(twin.office);
    expect([twin.deleted, twin.messages[0]]).toEqual([[], expect.stringContaining(`${b.id} stopped`)]);
  });

  test("an unreadable ask list leaves every line with the Curator", async () => {
    const a = task({ title: "Fix the card" });
    const { s } = await reportedOnce([a]);
    a.priority = "P4";
    const st = stub([a]);
    Object.assign(st.office, { ownAsks: async () => { throw new Error("500"); }, deleteOwnAsk: async () => 204 });
    await s.run(st.office);
    expect(st.messages[0]).toContain(`${a.id} stopped`);
  });
});
