import { describe, expect, test } from "bun:test";
import { START_CHECK_MS, START_GIVE_UP_MS } from "../src/config";
import { dispatch } from "../src/loop";
import { httpOffice, type Agent, type Office, type Task } from "../src/office";
import { checkStarts, Starts } from "../src/starts";
import { tempDir } from "./tmp";

// Board task a6b9f9f4: one ready task and one free worker.
function setup() {
  const task: Task = { id: "abcd1234", title: "[go | ready] A task", status: "open", priority: "P1", createdAt: 1, version: "v1" };
  const worker: Agent = { id: "w1", name: "Isomux Worker 1", inFlightTurn: null };
  const world = { has: "no" as "no" | "queued" | "read" | "unreadable", takes: true, sent: [] as string[], since: 0 };
  const office = {
    tasks: async () => [task],
    agents: async () => [worker],
    task: async () => task,
    lastEdited: async () => null,
    newConversation: async () => ({ ok: true, status: 204 }),
    patchTask: async (_: string, body: Record<string, unknown>) => (Object.assign(task, body), { ok: true, task }),
    message: async (text: string) => (world.takes && world.sent.push(text), world.takes),
    hasMessage: async (_: string, text: string, since: number) => {
      if (world.has === "unreadable") throw new Error("403");
      expect(world.sent.every((x) => x.startsWith(text))).toBe(true);
      world.since = since;
      return world.has;
    },
  } as unknown as Office;
  const dir = tempDir();
  const starts = new Starts(dir);
  const T = 1_000_000;
  const add = () => starts.add({ agentId: "w1", worker: "Isomux Worker 1", taskId: task.id, text: "/isomux-loop-worker abcd1234" }, T);
  const give = () => dispatch(office, 1, T, null, undefined, starts);
  // Read from disk each time, as after an app restart.
  const check = (after: number) => checkStarts(office, new Starts(dir), T + after);
  const left = () => new Starts(dir).list().length;
  return { task, world, add, give, check, left, T };
}
const M = START_CHECK_MS;

describe("start messages", () => {
  test("a message the office took and lost is sent again once, also after an app restart", async () => {
    const k = setup();
    await k.give();
    expect((await k.check(M - 1)).resent).toEqual([]);
    expect((await k.check(M)).resent).toEqual([{ worker: "Isomux Worker 1", taskId: "abcd1234" }]);
    expect(k.world.since).toBe(k.T);
    expect(k.world.sent).toEqual([k.world.sent[0], k.world.sent[0]]);
    expect((await k.check(M + 1)).resent).toEqual([]);
    const last = await k.check(2 * M);
    // The first one counts too when it turns up late.
    expect(k.world.since).toBe(k.T);
    expect([last.resent, last.errors.length, k.world.sent.length, k.left()]).toEqual([[], 1, 2, 0]);
  });

  test("a start the app did not get to send before it ended is sent after its restart", async () => {
    const k = setup();
    Object.assign(k.task, { status: "in_progress", assignee: "Isomux Worker 1" });
    k.add();
    expect((await k.check(M)).resent).toHaveLength(1);
  });

  test("a message in the worker's log or queue is not sent again; a queued one is still watched", async () => {
    const k = setup();
    await k.give();
    k.world.has = "queued";
    await k.check(M);
    expect([k.world.sent.length, k.left()]).toEqual([1, 1]);
    k.world.has = "read";
    await k.check(2 * M);
    expect([k.world.sent.length, k.left()]).toEqual([1, 0]);
  });

  test("a send the office refused is tried until one is taken", async () => {
    const k = setup();
    k.world.takes = false;
    expect((await k.give()).assigned).toMatchObject([{ messaged: false }]);
    for (const n of [1, 2, 3]) expect((await k.check(n * M)).errors).toHaveLength(1);
    k.world.takes = true;
    await k.check(4 * M);
    // That was the first one taken: one more may follow.
    await k.check(5 * M);
    await k.check(6 * M);
    expect([k.world.sent.length, k.left()]).toEqual([2, 0]);
  });

  test("a task that was handed off, parked or given to another needs no start", async () => {
    for (const change of [{ title: "[go | merging] A task" }, { status: "open" }, { assignee: "Isomux Worker 2" }]) {
      const k = setup();
      await k.give();
      Object.assign(k.task, change);
      await k.check(M);
      expect([k.world.sent.length, k.left()]).toEqual([1, 0]);
    }
  });

  test("an unreadable log sends nothing, and the watch ends", async () => {
    const k = setup();
    await k.give();
    k.world.has = "unreadable";
    expect((await k.check(M)).errors).toHaveLength(1);
    expect([k.world.sent.length, k.left()]).toEqual([1, 1]);
    await k.check(START_GIVE_UP_MS);
    expect([k.world.sent.length, k.left()]).toEqual([1, 0]);
  });

  test("the office's queue and log say where a message is", async () => {
    const replies = { queue: [] as { text: string }[], logs: {} as Record<string, unknown> };
    const asked: URL[] = [];
    const server = Bun.serve({
      port: 0,
      fetch(req) {
        const url = new URL(req.url);
        asked.push(url);
        return Response.json(url.pathname.endsWith("/queue") ? { queue: replies.queue } : replies.logs);
      },
    });
    try {
      const has = () => httpOffice("t", `http://127.0.0.1:${server.port}`).hasMessage!("w1", "/isomux-loop-worker abcd1234", 500);
      replies.logs = { totalMatches: 0 };
      expect(await has()).toBe("no");
      const q = asked.at(-1)!.searchParams;
      expect([q.get("q"), q.get("kind"), q.get("after")]).toEqual(["/isomux-loop-worker abcd1234", "user_message", "499"]);
      replies.logs = { totalMatches: 1 };
      expect(await has()).toBe("read");
      replies.logs = { totalMatches: null, timedOut: true, matchesFoundBeforeTimeout: 0 };
      await expect(has()).rejects.toThrow();
      replies.queue = [{ text: "/isomux-loop-worker abcd1234\n[go | ready] A task" }];
      expect(await has()).toBe("queued");
    } finally {
      server.stop(true);
    }
  });
});
