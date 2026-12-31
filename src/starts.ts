// The start messages of the tasks that dispatch gave out (board task
// a6b9f9f4): each is watched until the worker has it. An office restart can
// lose a message that the office took, and a worker that waits for one holds
// its task and does nothing.
//
// "Has it" is the worker's own log or queue, not whether it is in a turn: a
// worker can have read the message and ended its turn (it waits on its
// reviewer), and one in a turn can be at work on something else. It is also
// what keeps a second send from arriving twice: POST /api/app/message takes no
// clientMessageId.

import { join } from "node:path";
import { START_CHECK_MS, START_GIVE_UP_MS } from "./config";
import { readJson, writeJson } from "./json-file";
import { holds, parseTag } from "./loop";
import type { Office } from "./office";

export type Start = {
  agentId: string;
  worker: string;
  taskId: string;
  text: string;
  // The first and the last try, and how many the office took.
  since: number;
  at: number;
  taken: number;
};

// What a start message begins with; no other message does.
export const startLine = (taskId: string) => `/isomux-loop-worker ${taskId}`;

export class Starts {
  private file: string;
  private items: Start[];

  constructor(dataDir: string) {
    this.file = join(dataDir, "starts.json");
    this.items = readJson<Start[]>(this.file, []);
  }

  list(): Start[] {
    return [...this.items];
  }

  // Before the send, so an end of the app in between loses nothing.
  add(s: Pick<Start, "agentId" | "worker" | "taskId" | "text">, now: number): Start {
    const start: Start = { ...s, since: now, at: now, taken: 0 };
    this.items = [...this.items.filter((x) => x.taskId !== s.taskId), start];
    this.save();
    return start;
  }

  sent(start: Start, now: number, ok: boolean): void {
    start.at = now;
    if (ok) start.taken++;
    this.save();
  }

  drop(start: Start): void {
    this.items = this.items.filter((x) => x !== start);
    this.save();
  }

  private save(): void {
    writeJson(this.file, this.items);
  }
}

export type StartsResult = { resent: { worker: string; taskId: string }[]; errors: string[] };

// Sends a start message again when neither the worker's log nor its queue has
// it: once, after the office took the first; a send that the office refused
// does not count. The hourly tick is what is left after that.
export async function checkStarts(office: Office, starts: Starts, now: number): Promise<StartsResult> {
  const out: StartsResult = { resent: [], errors: [] };
  if (!office.hasMessage) return out;
  for (const s of starts.list()) {
    if (now - s.at < START_CHECK_MS) continue;
    try {
      const t = await office.task(s.taskId);
      // Handed off, parked or taken back: no start is missing.
      if (t.status !== "in_progress" || !holds(t, { id: s.agentId, name: s.worker }) || parseTag(t.title)?.state !== "ready") {
        starts.drop(s);
        continue;
      }
      const has = await office.hasMessage(s.agentId, startLine(s.taskId), s.since);
      if (has === "queued") continue;
      if (has === "read") starts.drop(s);
      else if (s.taken >= 2) {
        starts.drop(s);
        out.errors.push(`${s.worker} did not get the start message of ${s.taskId}, sent twice`);
      } else {
        const ok = await office.message(s.text, s.agentId);
        starts.sent(s, now, ok);
        if (ok) out.resent.push({ worker: s.worker, taskId: s.taskId });
        else out.errors.push(`the start message of ${s.taskId} to ${s.worker} failed again; the next dispatch tries it again`);
      }
    } catch (err) {
      out.errors.push(`start of ${s.taskId} by ${s.worker} not checked (${err instanceof Error ? err.message : String(err)})`);
      if (now - s.since >= START_GIVE_UP_MS) starts.drop(s);
    }
  }
  return out;
}
