// Sign-off before the push: a worker posts the copy and visible changes of a
// task at hand-off, Isomux Main marks it merged, and Nil approves or rejects
// it here. Only merged items show. A rejection asks Main for a revert; the
// item stays until Main reports the revert. The revert request waits
// REVERT_HOLD_MS first, so Nil can undo the rejection (Nil, 2026-10-24).

import { join } from "node:path";
import type { CandidateGit } from "./candidate-git";
import { PUSH_LOCK_MS, REVERT_HOLD_MS, REVERT_RETRY_MS } from "./config";
import { checkTaskId, ImageDir, type Image } from "./images";
import { readJson, writeJson } from "./json-file";
import type { Office, Task } from "./office";
import { ValidationError } from "./store";

// audience (Nil, 2026-10-20): "member" for what a person reads (UI, site,
// docs, emails, GitHub comments), "agent" for what agents read (system
// prompt, agent reference, skills, API errors, logs). Without it the app
// guesses from where, and says so (guessed).
export type Audience = "member" | "agent";
export type CopyEntry = { where: string; old: string; new: string; audience?: Audience; guessed?: boolean };

// Member paths first (a UI file about skills is still UI), then agent ones.
const MEMBER_WHERE = /(^|[\/\s])(ui|site|docs)\/|shared\/i18n/i;
const AGENT_WHERE = /system-prompt|agent-reference|\bskills?\b|SKILL\.md/i;
export function guessAudience(where: string): Audience {
  return !MEMBER_WHERE.test(where) && AGENT_WHERE.test(where) ? "agent" : "member";
}
// An entry stored before audiences existed gets the guess when it is read.
export function withAudience(c: CopyEntry): CopyEntry {
  return c.audience ? c : { ...c, audience: guessAudience(c.where), guessed: true };
}
// Nil's per-entry comments: a note, or the exact new text in quotes.
export type Comments = { copy: Record<string, string>; images: Record<string, string> };
export type SignoffItem = {
  taskId: string;
  title: string;
  summary: string;
  copy: CopyEntry[];
  images: Image[];
  comments?: Comments;
  postedAt: number;
  // seq: the merge's place in Main's report order (missing on older items).
  // late: see Part.
  merged: { commit: string; at: number; seq?: number; late?: string } | null;
  // edits: the Sign-off changes task an approval with comments filed (Nil,
  // 2026-10-19: approve and request edits are one case, approved with 0 or
  // more edits). editsMerged: when Main reported that task's merge.
  // typed: what Nil wrote in the note (a rejection's note adds his comments).
  // revert: a rejection's request to Main, held until due; sent when Main got
  // it. A rejection stored before the hold has none: it was sent at once.
  decision: {
    approved: boolean;
    note: string;
    typed?: string;
    at: number;
    edits?: string;
    editsMerged?: number;
    // begun: a part of it is reverted already, so no undo.
    revert?: { due: number; sent?: number; error?: string; begun?: true };
  } | null;
  reverted: { commit: string; at: number } | null;
  scout?: Scout;
  // Sign-off changes tasks of earlier decisions on this task: a new post or
  // an undo keeps them, so the next approval still waits for them (board
  // task e9ec0fc8: fail closed).
  holds?: string[];
  // Every merge of the task this item has covered, oldest first, pushed ones
  // too (board task 284b8482, gap pushedPart: a push can take the first part
  // of a task while its item stays for the next).
  covered?: string[];
};
export type SignoffState = "unmerged" | "waiting" | "approved" | "rejected";

// Isomux Sign-off Scout's prediction (Nil, 2026-10-21): stamp = he approves
// as is, look = normal review, pushback = something seems off. Suggestions
// are comments he may write, by entry index; the page never fills a field.
export const VERDICTS = ["stamp", "look", "pushback"] as const;
export type Scout = {
  verdict: (typeof VERDICTS)[number];
  reason: string;
  suggestions: Comments;
  at: number;
};
// One of Nil's sign-off decisions with the Scout's verdict, kept after the
// item leaves the list, so the Scout can compare.
export type PastDecision = {
  taskId: string;
  title: string;
  commit: string;
  approved: boolean;
  note: string;
  comments: Comments;
  edits?: string;
  scout: Scout | null;
  at: number;
};
const HISTORY_MAX = 300;

type State = {
  items: Record<string, SignoffItem>;
  // The main sha from Main's latest merged or reverted call, and the last one
  // Nil gave a push go for.
  lastSha: { commit: string; at: number } | null;
  lastPushGo: { commit: string; at: number } | null;
  // Every merge Main reported that is not pushed yet, by task (an item or
  // not), and every sha Main reported since the last push, in order: a push
  // of one sha takes everything reported up to it (Nil, 2026-10-19).
  // none: Main said the merge has nothing to sign off; signed: its approved
  // item left before the push (a site-only merge pushed alone, or data from
  // when a push go took the items). Without either, a merge waits for its merged item
  // (Isomux PM, 2026-11-01: fail closed). first: the task's earliest merge
  // not pushed and not cleared, when it has more than one; one item covers
  // them all, so it holds the push back from there (Isomux PM, 2026-11-01).
  // parts: with first, every unpushed merge of the task, oldest first: a
  // rejection reverts them all (board task 284b8482).
  // site: the sha Main pushed alone for an approved site-only merge (its
  // cherry-pick onto origin/main); the merge stays here until a push passes it.
  unpushed?: Record<string, Unpushed>;
  shas?: { commit: string; seq: number }[];
  seq?: number;
  // A rejected merge and its revert (Nil, 2026-10-20): a push point between
  // them would ship the merge without its revert.
  // main: the revert's commit in local main. A revert made on a release
  // candidate has its commits there in late, and "to" is LATE until local main
  // has them. of: the merges it reverts, all of them older than the revert.
  spans?: Span[];
  history?: PastDecision[];
  // Isomux Main's push in flight (pushStart): until it reports the push, or
  // until, an approval it takes cannot be undone (board task 284b8482).
  // as, carries: a push of a release candidate (board task fd2760c8), the
  // commit that goes out and the tasks it carries on top of the push point.
  // They stay after until, for a push report that comes late.
  pushing?: Pushing;
  // Commits a candidate's push took before Main reported their merge into
  // local main, by task: that report is no new merge.
  landed?: Record<string, string[]>;
};
type Pushing = { commit: string; seq: number; until: number; as?: string; carries?: string[] };
type Span = { from: number; to: number; taskId?: string; main?: string; late?: string[]; of?: string[] };
// late: the merge is a fix made on a release candidate, and this is its commit
// there. Until local main has it, commit is the same and seq is LATE; then
// commit is the main commit that brought it.
type Part = { commit: string; seq: number; late?: string };
type Unpushed = { commit: string; at: number; seq: number; late?: string; first?: number; parts?: Part[]; none?: true; signed?: true; site?: string };

// After every merge in local main: no push point takes it.
export const LATE = Number.MAX_SAFE_INTEGER;
// The commit that holds a merge's own change.
const changeOf = (p: { commit: string; late?: string }): string => p.late ?? p.commit;

export type PushCheck = {
  ok: boolean;
  reason: string;
  // The push point: the newest reported sha with every item merged at or
  // before it approved (or nothing to sign off), and not inside a span.
  sha: string | null;
  seq: number | null;
  approved: string[];
  // Every merge the push point takes, item or not.
  tasks: string[];
  // Distinct commits Main reported (merges and reverts) up to the push point,
  // and all of them since the last push. A task with no code is reported with
  // the main sha of the time, so it adds no commit.
  commits: number;
  unpushedCommits: number;
  // Items that hold the push point back, oldest first: it stays before them.
  // "edits": approved with comments, and its Sign-off changes task (edits) is
  // neither merged nor closed (Nil, 2026-10-21: a "remove this before it
  // ships" comment must not go out with the next push).
  // "noitem": a merge with no merged item and no "signoff":"none" from Main;
  // itemPosted when its item came after the merge report.
  blockers: { taskId: string; state: "waiting" | "rejected" | "edits" | "noitem"; seq: number; edits?: string; itemPosted?: boolean }[];
  // Approved site-only merges past the push point (Nil, 2026-11-10: "copy
  // updates on the site *don't* need to wait for product pushes"): Main
  // pushes each alone and reports it with /pushed {"commit","site":taskId}.
  site: { taskId: string; commit: string }[];
  // Approved site-only merges that wait for the normal push instead, and why
  // (board task 743c7642: a site code change can need an unpushed product
  // merge, so its site push fails CI on origin/main).
  siteWaits: { taskId: string; commit: string; reason: string }[];
};

// A merge goes out alone only when every path it changes is the site's:
// site/, a file only the site demo uses (board task 4a99bf16), or the README,
// docs/ and internal-docs/, which need no restart or release (board task
// a542d465: a landing merge also changed internal-docs/documentation.md).
const SITE_PATHS = [/^site\//, /^ui\/demo[-.][^/]*$/, /^scripts\/build-demo\.ts$/, /^README\.md$/, /^docs\//, /^internal-docs\//];
export function siteOnly(paths: string[] | null): boolean {
  return Boolean(paths && paths.length > 0 && paths.every((p) => SITE_PATHS.some((r) => r.test(p))));
}
// Text a build does not read: the README, docs/, internal-docs/, and site/
// files that are not code. Any other site path (ui/demo-*, scripts/build-demo.ts,
// site code) is code: it can need a product merge (board task 743c7642).
const TEXT_PATHS = [/^README\.md$/, /^docs\//, /^internal-docs\//, /^site\/.*\.(html|css|md|txt|svg|png|jpe?g|webp|gif|ico|xml|json|webmanifest|mp4|webm|woff2?)$/i];
export function textOnly(paths: string[] | null): boolean {
  return Boolean(paths && paths.length > 0 && paths.every((p) => TEXT_PATHS.some((r) => r.test(p))));
}

export function signoffState(i: SignoffItem): SignoffState {
  if (!i.merged) return "unmerged";
  if (!i.decision) return "waiting";
  return i.decision.approved ? "approved" : "rejected";
}

// A before/after pair has one comment field, on its first image: a comment or
// suggestion keyed on either image of the pair moves there (both texts, if
// both images have one).
export function onPairFirst(images: Image[], byIndex: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, t] of Object.entries(byIndex)) {
    const im = images[Number(k)];
    const key = im?.pair ? String(images.findIndex((x) => x.pair === im.pair)) : k;
    out[key] = out[key] ? out[key] + "\n" + t : t;
  }
  return out;
}

function text(v: unknown, field: string, max: number, required = true): string {
  if (v === undefined || v === null || v === "") {
    if (required) throw new ValidationError(`${field} is required`);
    return "";
  }
  if (typeof v !== "string") throw new ValidationError(`${field} must be a string`);
  if (v.length > max) throw new ValidationError(`${field} is longer than ${max} characters`);
  return v;
}

// A short sha matches its long form either way.
function sameSha(a: string, b: string): boolean {
  return a.startsWith(b) || b.startsWith(a);
}

function commitOf(raw: unknown): string {
  const c = text((raw as Record<string, unknown> | null)?.commit, "commit", 64);
  if (!/^[0-9a-f]{7,64}$/.test(c)) throw new ValidationError("commit must be a git sha");
  return c;
}

export class SignoffStore {
  private file: string;
  private state: State;
  readonly images: ImageDir;

  // resolve: a reported sha to the full sha of a commit in main's repository,
  // or null when it names none (Isomux PM, 2026-10-27: a wrong short sha
  // became an unresolvable push point).
  constructor(
    dataDir: string,
    private now: () => number = Date.now,
    private resolve: (sha: string) => string | null = (sha) => sha,
    // The paths a merge commit changes; null when unknown (not site-only).
    private paths: (sha: string) => string[] | null = () => null,
    // Whether the merge's change applies cleanly on origin/main (Main's
    // cherry-pick of a site push); unknown counts as no.
    private applies: (sha: string) => boolean = () => true,
    // Whether origin/main has the commit (as of Main's last fetch).
    private onOrigin: (sha: string) => boolean = () => false,
    private git: CandidateGit = { inMain: () => true, contains: () => true, brings: () => false, undone: () => "yes", own: () => null },
  ) {
    this.file = join(dataDir, "signoff.json");
    this.state = readJson<State>(this.file, { items: {}, lastSha: null, lastPushGo: null });
    this.images = new ImageDir(join(dataDir, "images", "signoff"));
    if (!this.state.unpushed) this.seedUnpushed();
    // Items that took a pushed merge from an earlier post (the defect above):
    // posted after that merge and still waiting, they wait for their own merge.
    for (const i of Object.values(this.state.items))
      if (signoffState(i) === "waiting" && this.pushedMerge(i) && i.postedAt > i.merged!.at) i.merged = null;
    // Keys stored before the fold below (Nil, 2026-10-23: a suggestion on a
    // pair's after image showed in no field).
    for (const i of Object.values(this.state.items)) {
      if (i.comments) i.comments.images = onPairFirst(i.images, i.comments.images);
      if (i.scout) i.scout.suggestions.images = onPairFirst(i.images, i.scout.suggestions.images);
    }
  }

  // Data from before the push record: merged items that are not rejected,
  // then Main's last sha, count as not pushed.
  private seedUnpushed(): void {
    this.state.unpushed = {};
    this.state.shas = [];
    this.state.seq = 0;
    for (const i of this.visible())
      if (signoffState(i) !== "rejected") this.record(i.taskId, i.merged!.commit, i.merged!.at);
    if (this.state.lastSha) this.state.shas.push({ commit: this.state.lastSha.commit, seq: ++this.state.seq });
    this.save();
  }

  // late: the commit is on a release candidate and not in local main, so it is
  // no push point and has no place in main's order yet. A commit that a
  // recorded merge brought into main has that merge's place.
  private record(taskId: string | null, commit: string, at: number, late = false): Part {
    const host = late ? undefined : this.hostOf(commit);
    const seq = late ? LATE : (host?.seq ?? (this.state.seq = (this.state.seq ?? 0) + 1));
    const part: Part = { commit: host?.commit ?? commit, seq, ...(late || host ? { late: commit } : {}) };
    if (!late && !host) this.settle(commit, seq);
    if (taskId) {
      // An earlier merge of the task that is not pushed stays held with this
      // one, unless Main marked it "none" or its approved item left (signed).
      const u = this.state.unpushed![taskId];
      // A late fix stays in any case: the candidate has its commit.
      const held = u && !u.none && !u.signed;
      this.setParts(taskId, { at }, [...(u ? this.partsOf(u).filter((p) => held || p.late) : []), part]);
    }
    if (!late && !host) this.state.shas!.push({ commit, seq });
    this.closeSpans();
    return part;
  }

  // The recorded main commit that brought this one into main.
  private hostOf(commit: string): { commit: string; seq: number } | undefined {
    return this.state.shas!.find((x) => this.git.brings(x.commit, commit));
  }

  // Writes a task's unpushed merges, in push order.
  private setParts(taskId: string, u: Pick<Unpushed, "at" | "none" | "signed" | "site">, parts: Part[]): void {
    const sorted = [...parts].sort((a, b) => a.seq - b.seq);
    this.state.unpushed![taskId] = {
      ...sorted.at(-1)!,
      at: u.at,
      ...(sorted.length > 1 ? { first: sorted[0].seq, parts: sorted } : {}),
      ...(u.none ? { none: u.none } : {}),
      ...(u.signed ? { signed: u.signed } : {}),
      ...(u.site ? { site: u.site } : {}),
    };
  }

  // Local main has this commit now: the late fixes and reverts it contains
  // take its place in the push order. An approval stays: it is the same change.
  private settle(commit: string, seq: number): void {
    for (const [id, u] of Object.entries(this.state.unpushed ?? {})) {
      const here = (p: Part) => p.seq === LATE && this.git.contains(commit, p.late!);
      const parts = this.partsOf(u);
      const moved = parts.filter(here);
      if (!moved.length) continue;
      this.setParts(id, u, parts.map((p) => (moved.includes(p) ? { commit, seq, late: p.late } : p)));
    }
    for (const i of Object.values(this.state.items))
      if (i.merged?.seq === LATE && this.git.contains(commit, changeOf(i.merged))) i.merged = { commit, at: i.merged.at, seq, late: changeOf(i.merged) };
    // A rejected late fix, with or without its revert.
    for (const sp of this.state.spans ?? []) if (sp.from === LATE && sp.of?.some((o) => this.git.contains(commit, o))) sp.from = seq;
  }

  // Whether the reported commits of a candidate's revert undo all it is for.
  // "unknown" passes: a later part of the task may have changed the same lines.
  private stillIn(sp: Span): string | undefined {
    return (sp.of ?? []).find((o) => !sp.late?.some((r) => this.git.undone(r, o) !== "no"));
  }

  // A candidate's revert ends its rejection in main at the first main commit
  // that has all of it.
  private closeSpans(): void {
    for (const sp of this.state.spans ?? []) {
      if (sp.to !== LATE || !sp.late?.length) continue;
      const has = (x?: { commit: string }) => Boolean(x) && sp.late!.every((c) => this.git.contains(x!.commit, c));
      // What the newest does not have, no older one has.
      const hit = has(this.state.shas!.at(-1)) ? this.state.shas!.find(has) : undefined;
      if (hit && !this.stillIn(sp)) Object.assign(sp, { to: hit.seq, main: hit.commit });
    }
  }

  // The task's rejected merges that this commit undoes, by open rejection.
  // Each merge counts alone: some may be in main and others on the candidate
  // only. sure: only what git confirms. late: a commit on the candidate, so
  // only the merges that no commit there undoes yet.
  private undoes(taskId: string, commit: string, sure: boolean, late: boolean): { sp: Span; of: string[] }[] {
    const hit = (sp: Span, o: string) => {
      if (!this.git.contains(commit, o) || (late && sp.late?.some((r) => this.git.undone(r, o) !== "no"))) return false;
      const u = this.git.undone(commit, o);
      return u === "yes" || (!sure && u === "unknown");
    };
    return (this.state.spans ?? [])
      .filter((sp) => sp.taskId === taskId && sp.to === LATE)
      .map((sp) => ({ sp, of: (sp.of ?? []).filter((o) => hit(sp, o)) }))
      .filter((x) => x.of.length);
  }

  // Ends an open rejection for some of its merges; the rest stays open.
  private endPart(sp: Span, of: string[], end: Pick<Span, "to" | "main" | "late">): void {
    const rest = sp.of!.filter((o) => !of.includes(o));
    if (rest.length) this.state.spans!.push({ ...sp, of: rest, from: Math.min(...rest.map((o) => this.placeOf(o))) });
    Object.assign(sp, { of }, end);
  }
  // The first reported main commit that has this one.
  private placeOf(commit: string): number {
    return this.state.shas!.find((x) => this.git.contains(x.commit, commit))?.seq ?? LATE;
  }

  // A revert made in main by itself ends the task's open rejections too, but
  // only what git confirms. Returns how many.
  private closeBy(taskId: string, commit: string, seq: () => number): number {
    const hits = this.undoes(taskId, commit, true, false);
    for (const { sp, of } of hits) this.endPart(sp, of, { to: seq(), main: commit });
    return hits.length;
  }

  // A main commit that adds no merge of its own to the push.
  private recordMain(commit: string): void {
    if (this.state.shas!.some((x) => sameSha(x.commit, commit))) return;
    const at = this.now();
    this.state.lastSha = { commit, at };
    this.record(null, commit, at);
  }

  // Whether a candidate's push took this commit of the task already, or the
  // commit is the merge that brings it into local main.
  private hasLanded(taskId: string, commit: string): boolean {
    return (this.state.landed?.[taskId] ?? []).some((c) => sameSha(c, commit) || this.git.brings(commit, c));
  }
  private land(taskId: string, commits: string[]): void {
    if (commits.length) (this.state.landed ??= {})[taskId] = [...(this.state.landed[taskId] ?? []), ...commits];
  }

  // Every unpushed merge of a task, oldest first. An entry stored before parts
  // existed knows only its first merge and its last.
  private partsOf(u: Unpushed): Part[] {
    if (u.parts) return u.parts;
    const last: Part = { commit: u.commit, seq: u.seq, ...(u.late ? { late: u.late } : {}) };
    const first = u.first === undefined ? undefined : (this.state.shas ?? []).find((x) => x.seq === u.first);
    return first && first.seq !== u.seq ? [first, last] : [last];
  }

  // Task ids merged and not pushed yet.
  unpushedIds(): Set<string> {
    return new Set(Object.keys(this.state.unpushed ?? {}));
  }

  private save(): void {
    writeJson(this.file, this.state);
  }

  // A new post replaces the task's item, unless Nil rejected it and Main has
  // not reverted it yet: that revert must happen first. It keeps the old
  // item's images unless the body says "clearImages": true (as packets do;
  // board task a3a7f8b0: a worker cannot read an image back to post it again).
  // It keeps the merged mark too (board task cf2d87d1: a task merged in parts
  // posts one item for all of them after the last merge report); the new item
  // waits for Nil again.
  put(raw: unknown): SignoffItem {
    const r = (raw ?? {}) as Record<string, unknown>;
    const taskId = checkTaskId(text(r.taskId, "taskId", 64));
    const old = this.state.items[taskId];
    if (old && signoffState(old) === "rejected")
      throw new ValidationError("Nil rejected this task's last item; Isomux Main must report the revert first");
    if (old) this.checkNotPushing(old, "post its item again after the push");
    const copy = r.copy === undefined ? [] : r.copy;
    if (!Array.isArray(copy) || copy.length > 50) throw new ValidationError("copy must be an array of at most 50 entries");
    const item: SignoffItem = {
      taskId,
      title: text(r.title, "title", 500),
      summary: text(r.summary, "summary", 20_000, false),
      copy: copy.map((c, n) => {
        const x = (c ?? {}) as Record<string, unknown>;
        if (x.audience !== undefined && x.audience !== "member" && x.audience !== "agent")
          throw new ValidationError(`copy[${n}].audience must be member or agent`);
        // old "" is new copy, new "" a deleted line (board task 4d7b04d3).
        const entry = {
          where: text(x.where, `copy[${n}].where`, 500),
          old: text(x.old, `copy[${n}].old`, 100_000, false),
          new: text(x.new, `copy[${n}].new`, 100_000, false),
        };
        if (!entry.old && !entry.new) throw new ValidationError(`copy[${n}]: old and new cannot both be empty`);
        return withAudience({
          ...entry,
          ...(x.audience ? { audience: x.audience as Audience } : {}),
        });
      }),
      images: r.clearImages === true ? [] : (old?.images ?? []),
      postedAt: this.now(),
      // Only a merge not pushed yet: a pushed one belongs to an earlier part
      // (board task 78733adf, 2026-11-16: a slice's new item took the pushed
      // merge of the slice before and held every push).
      merged: old?.merged && !this.pushedMerge(old) ? old.merged : null,
      ...(old?.merged && !this.pushedMerge(old) ? { covered: this.coveredCommits(old) } : {}),
      decision: null,
      reverted: null,
      ...holdsOf(old),
    };
    if (r.clearImages === true || !old) this.images.clear(taskId);
    this.state.items[taskId] = item;
    this.save();
    return item;
  }

  // pair and side are optional: a pair is one before and one after image.
  addImage(taskId: string, bytes: Uint8Array, caption: string, pair?: string | null, side?: string | null): Image {
    const i = this.state.items[taskId];
    if (!i) throw new ValidationError("no sign-off item for this task");
    if (pair || side) {
      if (!pair || !/^[A-Za-z0-9 _.-]{1,60}$/.test(pair)) throw new ValidationError("pair must be a short name (letters, digits, space, _ . -)");
      if (side !== "before" && side !== "after") throw new ValidationError("side must be before or after");
      if (i.images.some((im) => im.pair === pair && im.side === side)) throw new ValidationError(`pair "${pair}" already has its ${side} image`);
    }
    const img = this.images.save(taskId, i.images, bytes, caption);
    if (pair) Object.assign(img, { pair, side });
    i.images.push(img);
    this.save();
    return img;
  }

  private resolved(raw: unknown): string {
    const sha = commitOf(raw);
    const full = this.resolve(sha);
    if (!full) throw new ValidationError(`commit ${sha} is not a commit in main's repository; report the sha git rev-parse gives`);
    return full;
  }

  // Main calls this after every merge, with or without an item: the sha is
  // what a push go names.
  // A commit that is not in local main is a late fix on a release candidate
  // (board task fd2760c8): Nil signs it off like any merge, and it goes out
  // with a push that names its task. The merge that brings it into local main
  // is reported too, before or after that push.
  merged(taskId: string, raw: unknown): { signoff: boolean; late?: true; landed?: true; reverted?: true } {
    checkTaskId(taskId);
    const commit = this.resolved(raw);
    const mark = (raw as Record<string, unknown> | null)?.signoff;
    if (mark !== undefined && mark !== "none" && mark !== "item") throw new ValidationError('signoff must be "none" or "item"');
    if (this.hasLanded(taskId, commit)) {
      if (this.git.inMain(commit)) this.recordMain(commit);
      this.save();
      return { signoff: false, landed: true };
    }
    const i = this.state.items[taskId];
    const partsNow = () => (this.state.unpushed?.[taskId] ? this.partsOf(this.state.unpushed[taskId]) : []);
    // The merge of the candidate, reported for a fix it brings.
    if (partsNow().some((p) => p.seq === LATE && (sameSha(p.commit, commit) ? this.git.inMain(commit) : this.git.brings(commit, p.late!)))) this.recordMain(commit);
    // The other order: that merge was reported first, now the fix in it.
    const brought = partsNow().find((p) => !p.late && this.git.brings(p.commit, commit));
    if (brought) {
      this.setParts(taskId, this.state.unpushed![taskId], partsNow().map((p) => (p.commit === brought.commit ? { ...p, late: commit } : p)));
      if (i?.merged && i.merged.commit === brought.commit) i.merged.late = commit;
      if (i?.covered) i.covered = i.covered.map((c) => (c === brought.commit ? commit : c));
    }
    const u = this.state.unpushed?.[taskId];
    if (u && (sameSha(u.commit, commit) || this.partsOf(u).some((p) => p.late && (sameSha(p.late, commit) || sameSha(p.commit, commit))))) {
      // The same merge reported again (an item posted after the first
      // report, or the "none" mark): it keeps its place in push order.
      if (mark === "none") u.none = true;
      if (mark === "item") delete u.none;
      if (i && signoffState(i) !== "rejected") {
        i.merged = { commit: u.commit, at: u.at, seq: u.seq, ...(u.late ? { late: u.late } : {}) };
        i.covered = this.coveredCommits(i);
      }
      this.save();
      return { signoff: Boolean(i), ...(u.seq === LATE ? { late: true } : {}) };
    }
    const at = this.now();
    const late = !this.git.inMain(commit);
    // A late fix that Nil rejected and a revert undoes: no new merge.
    const undone = (o: string) => (sameSha(o, commit) ? late || Boolean(this.hostOf(commit)) : this.git.brings(commit, o));
    if ((this.state.spans ?? []).some((sp) => sp.taskId === taskId && sp.of?.some(undone))) {
      if (!late && !this.hostOf(commit)) this.recordMain(commit);
      this.save();
      return { signoff: false, reverted: true };
    }
    // "none" for a further late commit says nothing of one that waits.
    const waits = late && u && !u.none && !u.signed;
    const part = this.record(taskId, commit, at, late);
    if (!part.late) this.state.lastSha = { commit, at };
    if (mark === "none" && !waits) this.state.unpushed![taskId].none = true;
    // A re-merge (after a red CI, say) moves the item to the new commit. A new
    // merge was not part of what Nil approved: an approved item waits for him
    // again (board task 284b8482: fail closed), and keeps its Sign-off changes
    // tasks.
    // A rejected item moves too: its rejection covers the new part, and an
    // undo of it must hold the push back from the task's first part (board
    // task 284b8482, gap rejectedPart).
    if (i) {
      if (i.decision?.approved) {
        Object.assign(i, holdsOf(i));
        i.decision = null;
      }
      // Covered before the move keeps the merge it leaves.
      i.covered = this.coveredCommits(i);
      // The last in push order: a late fix stays behind a merge in main.
      const last = this.state.unpushed![taskId];
      i.merged = { commit: last.commit, at, seq: last.seq, ...(last.late ? { late: last.late } : {}) };
      i.covered = this.coveredCommits(i);
    }
    // This merge may be the Sign-off changes task an approval waits for.
    for (const x of Object.values(this.state.items)) if (x.decision?.edits === taskId && !x.decision.editsMerged) x.decision.editsMerged = at;
    this.save();
    return { signoff: Boolean(i), ...(late ? { late: true } : {}) };
  }

  // A revert made on a release candidate is late, as in merged(). One task's
  // revert may be several commits there: Main reports each. removed: nothing
  // of the rejection is left to revert.
  reverted(taskId: string, raw: unknown): { removed: boolean; late?: true; landed?: true } {
    checkTaskId(taskId);
    const commit = this.resolved(raw);
    const late = !this.git.inMain(commit);
    const answer = (removed: boolean) => {
      this.save();
      return { removed, ...(late ? { late: true as const } : {}) };
    };
    if (this.hasLanded(taskId, commit)) {
      if (!late) this.recordMain(commit);
      this.save();
      return { removed: false, landed: true };
    }
    const spans = (this.state.spans ?? []).filter((sp) => sp.taskId === taskId);
    const open = spans.filter((sp) => sp.to === LATE);
    // Reported again, or the merge that brings the revert into local main.
    if (spans.some((sp) => (sp.main && sameSha(sp.main, commit)) || sp.late?.some((c) => sameSha(c, commit)))) return answer(false);
    if (!late && open.some((sp) => sp.late?.some((c) => this.git.brings(commit, c)))) {
      this.recordMain(commit);
      return answer(false);
    }
    const i = this.state.items[taskId];
    const onCandidate = late || Boolean(this.hostOf(commit));
    const rejected = Boolean(i && signoffState(i) === "rejected");
    // The open rejections it reverts. Beside a rejected item, only for sure.
    const hits = this.undoes(taskId, commit, rejected || !onCandidate, onCandidate);
    const addTo = () => {
      for (const { sp, of } of hits)
        if (sp.late?.length) sp.late.push(commit);
        else this.endPart(sp, of, { to: LATE, late: [commit] });
    };
    // The item's rejection is one of its own. A commit that reverts only
    // merges of earlier ones leaves the item as it is.
    if (i && rejected && (!hits.length || this.coveredCommits(i).some((c) => this.git.contains(commit, c) && this.git.undone(commit, c) !== "no"))) {
      const removed = this.revertItem(i, commit, late);
      if (onCandidate) {
        addTo();
        this.closeSpans();
      }
      return answer(removed);
    }
    if (onCandidate) {
      addTo();
      // Else one more commit of a revert that is not whole yet.
      const known = spans.filter((sp) => sp.late?.length || (sp.main && this.git.brings(sp.main, commit)));
      const more = hits.length ? undefined : (known.filter((sp) => this.stillIn(sp)).at(-1) ?? known.at(-1));
      if (more) {
        const above = more.of?.find((o) => !this.git.contains(commit, o));
        if (above) throw new ValidationError(`${commit} cannot revert ${above}, which is not below it`);
        (more.late ??= []).push(commit);
      }
      if (hits.length || more) {
        this.closeSpans();
        return answer(false);
      }
    }
    if (late) throw new ValidationError(`${commit} is not in local main, and Nil rejected no item of ${taskId}: report a late fix with /merged`);
    if (open.length) {
      const at = () => (this.recordMain(commit), this.shaSeq(commit)!);
      if (!this.closeBy(taskId, commit, at))
        throw new ValidationError(`${commit} does not revert ${open.flatMap((sp) => sp.of ?? []).join(", ")}: report the revert's own commit, or the merge that brings it into local main. For a commit that left the candidate, use /left`);
      return answer(false);
    }
    const u = this.state.unpushed?.[taskId];
    if (u && this.partsOf(u).some((p) => p.seq === LATE)) throw new ValidationError(`${taskId} has a late fix that is not in local main: when it left the candidate, report it with /left {"commit":"<the fix's commit>"}`);
    // A revert Nil did not ask for: the task left main and goes back to ready.
    // No push point may take its merge without the revert.
    const from = u ? (u.first ?? u.seq) : null;
    const part = this.record(null, commit, this.now());
    if (!part.late) this.state.lastSha = { commit, at: this.now() };
    if (from !== null && from < part.seq) (this.state.spans ??= []).push({ from, to: part.seq, taskId, main: part.commit });
    delete this.state.unpushed![taskId];
    // Nothing of it is left to sign off. As the item of a merge, Nil could
    // still reject it, and that would wait for a second revert for good.
    if (i?.merged) {
      Object.assign(i, holdsOf(i));
      Object.assign(i, { merged: null, decision: null });
      delete i.covered;
    }
    return answer(false);
  }

  // The revert of a rejected item: a span from its first merge to the revert,
  // since a push point between them would ship the merge. It covers only the
  // merges below the revert (board task 7a6d1659), and in main only those git
  // does not see there any more; while others are left, the item stays rejected
  // for them. Returns whether none is left.
  private revertItem(i: SignoffItem, commit: string, late: boolean): boolean {
    const id = i.taskId;
    const covered = this.coveredCommits(i);
    let of = covered.filter((c) => this.git.contains(commit, c));
    if (!of.length) throw new ValidationError(`${commit} is not on top of a merge that Nil rejected (${covered.join(", ")})`);
    const u = this.state.unpushed?.[id];
    const parts = u ? this.partsOf(u) : [];
    if (!late) {
      const gone = of.filter((o) => this.git.undone(commit, o) !== "no");
      // Beside a candidate, main's sha may be reported by mistake. Else Main's
      // word counts: a revert made by hand can keep some lines.
      if (!gone.length && (parts.some((p) => p.late) || (this.state.spans ?? []).some((sp) => sp.taskId === id && sp.to === LATE)))
        throw new ValidationError(`${commit} does not revert ${of.join(", ")}: report the revert's own commit. For a commit that left the candidate, use /left`);
      if (gone.length) of = gone;
    }
    const left = covered.filter((c) => !of.includes(c));
    const off = late ? parts.find((p) => p.seq === LATE && left.includes(changeOf(p))) : undefined;
    if (off) throw new ValidationError(`the late fix ${changeOf(off)} is not below ${commit}: when it left the candidate, report it with /left first`);
    const mine = parts.filter((p) => of.includes(changeOf(p))).map((p) => p.seq);
    const from = left.length ? Math.min(LATE, ...mine) : this.holdSeq(i);
    const part = this.record(null, commit, this.now(), late);
    if (!part.late) this.state.lastSha = { commit, at: this.now() };
    (this.state.spans ??= []).push(part.late ? { from, to: LATE, taskId: id, of, late: [part.late] } : { from, to: part.seq, taskId: id, of, main: part.commit });
    this.closeSpans();
    if (!late) this.closeBy(id, commit, () => part.seq);
    if (left.length) {
      i.covered = left;
      // The request for the rest still goes out, if Main has none yet.
      if (i.decision!.revert) i.decision!.revert.begun = true;
      this.keepParts(i, (p) => !of.includes(changeOf(p)));
      return false;
    }
    delete this.state.unpushed![id];
    delete this.state.items[id];
    this.images.clear(id);
    return true;
  }

  // Leaves the task only the parts that stay, and its item the last of them.
  private keepParts(i: SignoffItem | undefined, stays: (p: Part) => boolean, id = i!.taskId): void {
    const u = this.state.unpushed?.[id];
    const rest = u ? this.partsOf(u).filter(stays) : [];
    if (rest.length) this.setParts(id, u!, rest);
    else delete this.state.unpushed![id];
    if (!i?.merged || rest.some((p) => p.commit === i.merged!.commit)) return;
    const { at } = i.merged;
    const last = rest.length ? this.partsOf(this.state.unpushed![id]).at(-1)! : undefined;
    const next = i.covered?.at(-1);
    // A rejected merge on GitHub that local main does not have yet.
    i.merged = last ? { ...last, at } : signoffState(i) === "rejected" && next ? { commit: next, at, seq: LATE, late: next } : null;
  }

  // A late commit that is not in the release candidate any more (it was made
  // again, or left out). Only that commit: the task's merges in main, its
  // rejection and its reverts stay as they are. Nil approved the task's merges
  // together, so what is left of an approved item waits for him again.
  // unreverted: the rejected merges that have no revert now.
  left(taskId: string, raw: unknown): { left: "fix" | "revert"; unreverted?: string[] } {
    checkTaskId(taskId);
    const commit = commitOf(raw);
    const same = (c?: string) => Boolean(c && sameSha(c, commit));
    if (this.pushingNow() && this.state.pushing!.carries?.includes(taskId)) throw new ValidationError(`Isomux Main is pushing ${taskId} with the candidate now; report it after the push`);
    // What main has goes out with main, whatever the candidate does.
    if (this.git.inMain(commit)) throw new ValidationError(`${commit} is in local main already; it cannot leave. Report the merge that brought it there, if you have not`);
    const span = (this.state.spans ?? []).find((sp) => sp.taskId === taskId && sp.to === LATE && sp.late?.some(same));
    if (span) {
      span.late = span.late!.filter((c) => !same(c));
      // Main may have all of what is left already.
      this.closeSpans();
      this.save();
      return { left: "revert", ...(span.late.length ? {} : { unreverted: span.of }) };
    }
    // A rejected fix whose revert was reported.
    const undone = (this.state.spans ?? []).find((sp) => sp.taskId === taskId && sp.to === LATE && sp.of?.some(same));
    if (undone) {
      undone.of = undone.of!.filter((c) => !same(c));
      if (!undone.of.length) this.state.spans = this.state.spans!.filter((sp) => sp !== undone);
      this.save();
      return { left: "fix" };
    }
    const u = this.state.unpushed?.[taskId];
    const part = u && this.partsOf(u).find((p) => p.seq === LATE && same(p.late));
    if (!part) throw new ValidationError(`${taskId} has no late fix or revert ${commit} that is not in local main`);
    const i = this.state.items[taskId];
    if (i?.covered) i.covered = i.covered.filter((c) => !same(c));
    if (i?.decision?.approved) {
      Object.assign(i, holdsOf(i));
      i.decision = null;
    }
    this.keepParts(i, (p) => p.late !== part.late, taskId);
    // Nothing is left to revert.
    if (i?.decision && !i.merged) {
      delete this.state.items[taskId];
      this.images.clear(taskId);
    }
    this.save();
    return { left: "fix" };
  }

  visible(): SignoffItem[] {
    return Object.values(this.state.items)
      .filter((i) => i.merged)
      .sort((a, b) => a.merged!.at - b.merged!.at);
  }

  get(taskId: string): SignoffItem | undefined {
    return this.state.items[taskId];
  }

  private mergedItem(taskId: string): SignoffItem {
    const i = this.state.items[taskId];
    if (!i || !i.merged) throw new ValidationError("no merged sign-off item for this task");
    return i;
  }

  // Saves Nil's comments as he types; only while the item waits for him.
  setComments(taskId: string, raw: unknown): SignoffItem {
    const i = this.mergedItem(taskId);
    if (signoffState(i) !== "waiting") throw new ValidationError("comments are only for an item that waits for you");
    const r = (raw ?? {}) as Record<string, unknown>;
    const pick = (v: unknown, count: number, what: string): Record<string, string> => {
      const out: Record<string, string> = {};
      for (const [k, t] of Object.entries((v ?? {}) as Record<string, unknown>)) {
        const n = Number(k);
        if (!Number.isInteger(n) || n < 0 || n >= count) throw new ValidationError(`no ${what} ${k}`);
        const s = text(t, `comment on ${what} ${k}`, 4000, false).trim();
        if (s) out[String(n)] = s;
      }
      return out;
    };
    i.comments = { copy: pick(r.copy, i.copy.length, "copy entry"), images: onPairFirst(i.images, pick(r.images, i.images.length, "image")) };
    this.save();
    return i;
  }

  // The comments as plain lines, for the revert note and the edits task.
  commentLines(i: SignoffItem, withCurrent: boolean): string[] {
    const c = i.comments ?? { copy: {}, images: {} };
    const lines: string[] = [];
    i.copy.forEach((e, n) => {
      const note = c.copy[String(n)];
      if (!note) return;
      lines.push(withCurrent ? `- ${e.where}\n  Current text: ${e.new || "(removed)"}\n  Nil's comment: ${note}` : `${e.where}: ${note}`);
    });
    i.images.forEach((im, n) => {
      const note = c.images[String(n)];
      if (!note) return;
      // A pair's one comment is kept on its first image.
      const name = im.pair ? `screenshots "${im.pair}" (before and after)` : `image ${n + 1}${im.caption ? ` (${im.caption})` : ""}`;
      lines.push(withCurrent ? `- ${name}\n  Nil's comment: ${note}` : `${name}: ${note}`);
    });
    return lines;
  }

  // Approve. With comments or a note (Nil, 2026-10-23: his notes must never be
  // lost) the caller files a Sign-off changes task first and passes its id; the
  // push waits until that task is merged or closed.
  checkApprove(taskId: string, raw?: unknown): { item: SignoffItem; note: string; filesTask: boolean } {
    const i = this.mergedItem(taskId);
    if (signoffState(i) !== "waiting") throw new ValidationError("only an item that waits for you can be approved");
    const note = text((raw as Record<string, unknown> | null)?.note, "note", 4000, false).trim();
    const filesTask = Boolean(note) || this.commentLines(i, false).length > 0;
    // Changes asked for now would not go out with the push in flight.
    if (filesTask) this.checkNotPushing(i, "approve it without a note or comments, or wait for the push");
    return { item: i, note, filesTask };
  }

  // The Sign-off changes task's description: Nil's note word for word, then his comments.
  editsDescription(i: SignoffItem, note: string, day: string): string {
    return [
      `Changes Nil asked for when he approved this at sign-off in the loop app (${day}): copy, or anything else he commented on. The push waits for this task: the merged commit does not go out until this task is merged or closed. The changes come as their own commit with their own sign-off item.`,
      `Source task: ${i.taskId}. Merged commit: ${i.merged!.commit}.`,
      "",
      "Rule: Nil's quoted text goes in verbatim; for a note, make the change it asks for and create a sign-off item for it.",
      ...(note ? ["", "Nil's note (written in the note field when he approved):", note] : []),
      "",
      ...this.commentLines(i, true),
    ].join("\n");
  }

  approve(taskId: string, editsTaskId?: string, note = ""): SignoffItem {
    const i = this.mergedItem(taskId);
    if (signoffState(i) !== "waiting") throw new ValidationError("only an item that waits for you can be approved");
    if (editsTaskId) this.checkNotPushing(i, "approve it without a note or comments, or wait for the push");
    i.decision = { approved: true, note, at: this.now(), ...(editsTaskId ? { edits: editsTaskId } : {}) };
    this.remember(i);
    this.save();
    return i;
  }

  // A Sign-off changes task filed by hand for an approved item (Isomux
  // Curator, 2026-10-21): the push waits for it as for one Approve filed.
  linkEdits(taskId: string, editsTaskId: string): SignoffItem {
    const i = this.mergedItem(taskId);
    checkTaskId(editsTaskId);
    if (signoffState(i) !== "approved") throw new ValidationError("only an approved item takes a Sign-off changes task");
    if (i.decision!.edits) throw new ValidationError(`the item already waits for ${i.decision!.edits}`);
    if (editsTaskId === taskId) throw new ValidationError("an item cannot wait for its own task");
    i.decision = { ...i.decision!, edits: editsTaskId };
    const past = (this.state.history ?? []).find((x) => x.taskId === taskId && x.at === i.decision!.at);
    if (past) past.edits = editsTaskId;
    this.save();
    return i;
  }

  // Checks only; the caller messages Main and then records the rejection.
  checkReject(taskId: string, raw: unknown): { item: SignoffItem; note: string; typed: string } {
    const i = this.mergedItem(taskId);
    if (signoffState(i) !== "waiting") throw new ValidationError("only an item that waits for you can be rejected");
    this.checkNotPushing(i, "reject it after the push");
    this.checkNotOnGitHub(i, "it cannot be rejected");
    const typed = text((raw as Record<string, unknown> | null)?.note, "note", 4000).trim();
    if (!typed) throw new ValidationError("a rejection needs a note");
    const comments = this.commentLines(i, false);
    return { item: i, note: comments.length ? `${typed} Comments: ${comments.join("; ")}` : typed, typed };
  }

  // The revert request waits REVERT_HOLD_MS (sendDueReverts sends it).
  recordReject(taskId: string, note: string, typed = note): SignoffItem {
    const i = this.mergedItem(taskId);
    this.checkNotPushing(i, "reject it after the push");
    this.checkNotOnGitHub(i, "it cannot be rejected");
    const at = this.now();
    i.decision = { approved: false, note, typed, at, revert: { due: at + REVERT_HOLD_MS } };
    this.remember(i);
    this.save();
    return i;
  }

  // Nil's decision, with the Scout's verdict, into the history (newest last).
  private remember(i: SignoffItem): void {
    const h = (this.state.history ??= []);
    h.push({
      taskId: i.taskId,
      title: i.title,
      commit: i.merged!.commit,
      approved: i.decision!.approved,
      note: i.decision!.note,
      comments: i.comments ?? { copy: {}, images: {} },
      ...(i.decision!.edits ? { edits: i.decision!.edits } : {}),
      scout: i.scout ?? null,
      at: i.decision!.at,
    });
    if (h.length > HISTORY_MAX) h.splice(0, h.length - HISTORY_MAX);
  }

  // Newest first.
  history(limit = 50): PastDecision[] {
    return [...(this.state.history ?? [])].reverse().slice(0, Math.max(1, Math.min(HISTORY_MAX, limit)));
  }

  // The Scout's verdict on a merged item; a new one replaces the old.
  setScout(taskId: string, raw: unknown): SignoffItem {
    const i = this.mergedItem(taskId);
    const r = (raw ?? {}) as Record<string, unknown>;
    if (!(VERDICTS as readonly unknown[]).includes(r.verdict)) throw new ValidationError(`verdict must be one of ${VERDICTS.join(", ")}`);
    const reason = text(r.reason, "reason", 300).trim();
    const s = (r.suggestions ?? {}) as Record<string, unknown>;
    const pick = (kind: "copy" | "images", count: number): Record<string, string> => {
      const v = (s[kind] ?? {}) as Record<string, unknown>;
      if (typeof v !== "object" || Array.isArray(v)) throw new ValidationError(`suggestions.${kind} must be an object by entry index`);
      const out: Record<string, string> = {};
      for (const [k, x] of Object.entries(v)) {
        if (!/^\d+$/.test(k) || Number(k) >= count) throw new ValidationError(`suggestions.${kind}.${k}: no such entry`);
        const t = text(x, `suggestions.${kind}.${k}`, 2000, false).trim();
        if (t) out[k] = t;
      }
      return out;
    };
    i.scout = { verdict: r.verdict as Scout["verdict"], reason, suggestions: { copy: pick("copy", i.copy.length), images: onPairFirst(i.images, pick("images", i.images.length)) }, at: this.now() };
    this.save();
    return i;
  }

  // Checks only (an approval, or a rejection whose revert Main has not got).
  checkUndo(taskId: string): SignoffItem {
    const i = this.mergedItem(taskId);
    const st = signoffState(i);
    if (st === "rejected") {
      const r = i.decision!.revert;
      if (r?.begun) throw new ValidationError("Isomux Main has reverted a part of it already; this rejection cannot be undone");
      if (!r || r.sent || this.sending.has(taskId)) throw new ValidationError("Isomux Main has the revert request already; this rejection cannot be undone");
    } else if (st !== "approved") throw new ValidationError("only an approval or a rejection can be undone");
    else if (this.pushedMerge(i)) throw new ValidationError("this merge is on GitHub already; it cannot be undone");
    else {
      this.checkNotPushing(i, "it cannot be undone");
      // Every part the approval covered, also one a push took already.
      if (this.coveredCommits(i).some((c) => this.onOrigin(c)))
        throw new ValidationError("a merge this approval covers is on GitHub already; it cannot be undone");
    }
    return i;
  }

  // The item's covered merges, then its task's unpushed parts and its own
  // merge (an item stored before covered existed has only those).
  private coveredCommits(i: SignoffItem): string[] {
    const u = this.state.unpushed?.[i.taskId];
    const out = [...(i.covered ?? [])];
    for (const c of [...(u ? this.partsOf(u).map(changeOf) : []), ...(i.merged ? [changeOf(i.merged)] : [])])
      if (!out.some((x) => sameSha(x, c))) out.push(c);
    return out;
  }

  // A merge Main pushed whose /pushed report has not come yet (board task
  // 284b8482, gap lateReport): origin/main has its merge or one of its parts.
  private checkNotOnGitHub(i: SignoffItem, then: string): void {
    const u = this.state.unpushed?.[i.taskId];
    const commits = [changeOf(i.merged!), ...(u ? this.partsOf(u).map(changeOf) : [])];
    if (commits.some((c) => this.onOrigin(c))) throw new ValidationError(`this task's merge is on GitHub already; ${then}`);
  }

  // While Isomux Main's push is in flight, nothing may change the decision on
  // a merge it takes (board task 284b8482, gap decideDuringPush).
  private checkNotPushing(i: SignoffItem, then: string): void {
    const p = this.pushingNow() ? this.state.pushing! : null;
    if (i.merged && !this.pushedMerge(i) && p && (this.holdSeq(i) <= p.seq || p.carries?.includes(i.taskId)))
      throw new ValidationError(`Isomux Main is pushing this task's merge to GitHub now; ${then}`);
  }

  // The item waits for Nil again; the note comes back for his field. A
  // filed Sign-off changes task is the caller's (undoDecision).
  undo(taskId: string): { item: SignoffItem; note: string } {
    const i = this.checkUndo(taskId);
    // An undone decision leaves the history: it was not his decision after all.
    const h = this.state.history ?? [];
    const at = h.map((x) => x.taskId === taskId && x.at === i.decision!.at).lastIndexOf(true);
    if (at >= 0) h.splice(at, 1);
    const note = i.decision!.typed ?? i.decision!.note;
    Object.assign(i, holdsOf(i));
    i.decision = null;
    this.save();
    return { item: i, note };
  }

  // Rejections whose revert request is due, and not on its way.
  dueReverts(): SignoffItem[] {
    const now = this.now();
    return this.visible().filter((i) => {
      const r = i.decision?.approved === false ? i.decision.revert : undefined;
      return r && !r.sent && r.due <= now && !this.sending.has(i.taskId);
    });
  }

  // The message to Main for a rejection: every merge the item covers (board
  // task 284b8482: one item covers a task merged in parts).
  // Pushed parts too (gap pushedPart): the task leaves main as a whole.
  revertText(i: SignoffItem): string {
    const commits = this.coveredCommits(i);
    return `/isomux-main revert ${i.taskId} (${commits.join(" ")}): Nil rejected it at sign-off: ${i.decision!.note}`;
  }

  // In memory only: after a restart mid-send the request goes again (a
  // repeated revert request is safer than a lost one).
  private sending = new Set<string>();
  revertSending(taskId: string, on: boolean): void {
    if (on) this.sending.add(taskId);
    else this.sending.delete(taskId);
  }

  // Main got the request, or it failed and is tried again REVERT_RETRY_MS later.
  revertResult(taskId: string, error: string | null): void {
    const r = this.state.items[taskId]?.decision?.revert;
    if (!r) return;
    if (error) Object.assign(r, { due: this.now() + REVERT_RETRY_MS, error });
    else {
      r.sent = this.now();
      delete r.error;
    }
    this.save();
  }

  // Whether Main pushed the item's merge already: its task has no unpushed
  // merge with that commit (a push or a sweep took it).
  private pushedMerge(i: SignoffItem): boolean {
    const u = this.state.unpushed?.[i.taskId];
    return Boolean(i.merged) && !(u && this.partsOf(u).some((p) => sameSha(p.commit, i.merged!.commit)));
  }

  // An item's merge in report order. Items from before seq existed: their
  // task's unpushed entry, else their commit in the sha list, else 0, which
  // holds every later merge back (the safe side).
  private itemSeq(i: SignoffItem): number {
    if (i.merged?.seq !== undefined) return i.merged.seq;
    const u = this.state.unpushed?.[i.taskId];
    if (u && i.merged && u.commit === i.merged.commit) return u.seq;
    const s = (this.state.shas ?? []).find((x) => i.merged && sameSha(x.commit, i.merged.commit));
    return s ? s.seq : 0;
  }
  // Where an item holds the push back: its merge, or its task's earliest
  // merge not pushed when that is earlier (one item for several merges).
  private holdSeq(i: SignoffItem): number {
    const first = this.state.unpushed?.[i.taskId]?.first;
    return first === undefined ? this.itemSeq(i) : Math.min(first, this.itemSeq(i));
  }
  private shaSeq(commit: string | undefined): number | undefined {
    if (!commit) return undefined;
    return [...(this.state.shas ?? [])].reverse().find((x) => sameSha(x.commit, commit))?.seq;
  }

  // Main is linear, so a push is "everything up to sha X" (Nil, 2026-10-20):
  // push along the way, up to the first item that still waits for Nil (or
  // for its revert). Later merges wait for the next push.
  // closed: whether the board says a task is done or obsolete (or gone); the
  // caller reads the board. Unknown (no reader) counts as open: the safe side.
  pushCheck(closed: (taskId: string) => boolean = () => false): PushCheck {
    const blockers = this.holdBacks(closed);
    const limit = blockers.length ? blockers[0].seq : Infinity;
    const best = this.bestPoint(limit);
    const seq = best ? best.seq : null;
    const tasks = seq === null ? [] : Object.entries(this.state.unpushed ?? {}).filter(([, u]) => u.seq <= seq).sort((a, b) => a[1].seq - b[1].seq).map(([id]) => id);
    const approved = this.visible().filter((i) => signoffState(i) === "approved" && seq !== null && this.itemSeq(i) <= seq).map((i) => i.taskId);
    const distinct = (xs: { commit: string }[]) => xs.filter((x, k) => !xs.slice(0, k).some((y) => sameSha(x.commit, y.commit))).length;
    const shas = this.state.shas ?? [];
    const commits = seq === null ? 0 : distinct(shas.filter((x) => x.seq <= seq));
    const goSeq = this.shaSeq(this.state.lastPushGo?.commit);
    const b = blockers[0];
    const open = (this.state.spans ?? []).find((sp) => sp.taskId && sp.to === LATE && sp.from !== LATE);
    let reason = "";
    if (!this.state.lastSha) reason = "Isomux Main has reported no merge yet";
    else if (seq === null)
      reason = b
        ? b.state === "rejected"
          ? `rejected ${b.taskId} waits for its revert`
          : b.state === "edits"
            ? this.state.unpushed?.[b.edits!]
              ? `${b.taskId} goes out only with its Sign-off changes task ${b.edits}, which cannot go out yet`
              : `${b.taskId} waits for its Sign-off changes task ${b.edits} to merge`
            : b.state === "noitem"
              ? b.itemPosted
                ? `${b.taskId}'s sign-off item came after its merge report: Isomux Main reports the merge again`
                : `${b.taskId} was merged and waits for its sign-off item, or for Isomux Main to report it again with "signoff":"none"`
              : `${b.taskId}, the oldest item, waits for your approve or reject`
        : open
          ? `a rejected merge of ${open.taskId} waits for its revert in local main`
          : "nothing new to push";
    else if (goSeq !== undefined && goSeq >= seq) reason = `the push go for ${best!.commit.slice(0, 8)} is sent; it waits for Isomux Main`;
    const candidates = this.visible().filter((i) => this.siteReady(i) && (seq === null || this.itemSeq(i) > seq) && !blockers.some((b) => b.taskId === i.taskId));
    const site: PushCheck["site"] = [];
    const siteWaits: PushCheck["siteWaits"] = [];
    for (const i of candidates) {
      const needs = this.siteNeeds(i);
      if (needs) siteWaits.push({ taskId: i.taskId, commit: i.merged!.commit, reason: `it changes code and comes after unpushed product merge ${needs}: it goes out with the normal push` });
      else site.push({ taskId: i.taskId, commit: i.merged!.commit });
    }
    return { ok: reason === "", reason, sha: best ? best.commit : null, seq, approved, tasks, commits, unpushedCommits: distinct(shas), blockers, site, siteWaits };
  }

  // The items that hold the push point back, oldest first.
  // cap: the seq just past a sha Main pushes, when it is older than the
  // point: a Sign-off changes task merged after the sha holds its item back
  // (board task 284b8482, gap oldPointEdits).
  // whole: the tasks whose fix goes out whole with a release candidate on top
  // of that sha.
  private holdBacks(closed: (taskId: string) => boolean, cap = Infinity, whole: string[] = [], reverted: Span[] = []): PushCheck["blockers"] {
    const blockers: PushCheck["blockers"] = this.visible()
      // A waiting item whose merge is pushed already holds nothing back.
      .filter((i) => signoffState(i) === "rejected" || (signoffState(i) === "waiting" && !this.pushedMerge(i)))
      .map((i): PushCheck["blockers"][number] => ({ taskId: i.taskId, state: signoffState(i) as "waiting" | "rejected", seq: this.holdSeq(i) }))
      // Fail closed (Isomux PM, 2026-11-01): a merge counts as signed off only
      // through its merged item, or Main's "signoff":"none". A merge reported
      // before its item was posted must not read as nothing to sign off.
      .concat(
        Object.entries(this.state.unpushed ?? {})
          .filter(([id, u]) => !u.none && !u.signed && !this.state.items[id]?.merged)
          .map(([id, u]) => ({ taskId: id, state: "noitem" as const, seq: u.first ?? u.seq, itemPosted: Boolean(this.state.items[id]) })),
      )
      .sort((a, b) => a.seq - b.seq);
    // An approved item goes out only with its Sign-off changes tasks (Nil,
    // 2026-10-21; board task e9ec0fc8): one not merged holds it back until the
    // board closes it, a merged one until the push point takes that merge.
    // Each new hold can lower the point, so repeat until none is added. An
    // item Main pushed already has nothing left to hold. The point is the one
    // that goes out: it can be far below the first hold, before a rejected
    // merge whose revert is past that hold (board task 7a6d1659).
    const point = () => this.bestPoint(Math.min(cap, ...blockers.map((b) => b.seq)), reverted)?.seq ?? 0;
    for (let added = true; added; ) {
      added = false;
      const at = point();
      for (const i of this.visible()) {
        if (signoffState(i) !== "approved" || !this.state.unpushed?.[i.taskId] || blockers.some((b) => b.taskId === i.taskId)) continue;
        const edits = (holdsOf(i).holds ?? []).find((id) => {
          const u = this.state.unpushed?.[id];
          return !whole.includes(id) && (u ? u.seq > at : !closed(id));
        });
        if (edits) {
          blockers.push({ taskId: i.taskId, state: "edits", seq: this.holdSeq(i), edits });
          added = true;
        }
      }
    }
    // A late fix is in no push point, so its item holds none back.
    return blockers.filter((b) => b.seq !== LATE).sort((a, b) => a.seq - b.seq);
  }

  // A sha Main may push: before every item that holds the push back, and not
  // between a rejected merge and its revert.
  // reverted: the spans whose revert a release candidate carries.
  private pushable(seq: number, limit: number, reverted: Span[] = []): boolean {
    return seq < limit && !(this.state.spans ?? []).some((sp) => sp.from <= seq && seq < sp.to && !reverted.includes(sp));
  }

  // The newest reported sha Main may push below the limit.
  private bestPoint(limit: number, reverted: Span[] = []): { commit: string; seq: number } | null {
    return (this.state.shas ?? [])
      .filter((x) => this.pushable(x.seq, limit, reverted))
      .reduce<{ commit: string; seq: number } | null>((a, b) => (!a || b.seq > a.seq ? b : a), null);
  }

  // A site merge that changes code goes alone only when every merge before
  // it is on origin/main or is site-only too; else the task id of the first
  // unpushed product merge before it.
  private siteNeeds(i: SignoffItem): string | null {
    const paths = this.paths(i.merged!.commit);
    if (textOnly(paths)) return null;
    const at = this.itemSeq(i);
    for (const [id, u] of Object.entries(this.state.unpushed ?? {}).sort((a, b) => a[1].seq - b[1].seq)) {
      if (id === i.taskId) continue;
      if (this.partsOf(u).some((p) => p.seq < at && !siteOnly(this.paths(p.commit)))) return id;
    }
    return null;
  }

  // An approved item Main may push alone: one merge not pushed, no Sign-off
  // changes task (it must go out with it), a site-only diff, and a change
  // that applies on origin/main (board task 3c299bd5: a changes task that
  // edits a line an unpushed merge added goes out with that merge).
  // checkApply: false when only Main's report of a push it made is checked.
  private siteReady(i: SignoffItem, checkApply = true): boolean {
    const u = this.state.unpushed?.[i.taskId];
    return (
      signoffState(i) === "approved" &&
      Boolean(u && sameSha(u.commit, i.merged!.commit) && u.first === undefined && !u.site && !u.signed && !u.late) &&
      !holdsOf(i).holds &&
      siteOnly(this.paths(i.merged!.commit)) &&
      (!checkApply || this.applies(i.merged!.commit))
    );
  }

  // After Main got the message. The approved items stay until Main reports
  // the push: until it starts, a revert of a Sign-off changes task or an undo
  // must still hold them back (board task 7a6d1659).
  recordPushGo(sha: string): void {
    this.state.lastPushGo = { commit: sha, at: this.now() };
    this.save();
  }

  // The merges not pushed yet (the diagram's Push stage), oldest first. sent:
  // the last push go included it, so it waits for Main's push report. parts:
  // a task merged in parts, every unpushed merge of it, oldest first.
  // late: the commit of a late fix on its release candidate.
  unpushedList(): { taskId: string; commit: string; at: number; seq: number; sent: boolean; late?: string; site?: string; parts?: string[] }[] {
    const go = this.state.lastPushGo?.commit;
    const same = (a: string) => Boolean(go) && (a.startsWith(go!) || go!.startsWith(a));
    const goSeq = [...(this.state.shas ?? [])].reverse().find((x) => same(x.commit))?.seq;
    return Object.entries(this.state.unpushed ?? {})
      .sort((a, b) => a[1].seq - b[1].seq)
      .map(([taskId, u]) => {
        const parts = this.partsOf(u);
        return { taskId, commit: u.commit, at: u.at, seq: u.seq, sent: goSeq !== undefined && u.seq <= goSeq, ...(u.late ? { late: u.late } : {}), ...(u.site ? { site: u.site } : {}), ...(parts.length > 1 ? { parts: parts.map((p) => p.commit) } : {}) };
      });
  }

  // Isomux Main's push unit, after its CI and right before git push (board
  // task 284b8482: an undo during the CI must stop the push). Refused unless
  // the sha is still one Main may push; then an undo of an approval it takes
  // is refused until Main reports the push (pushed), ends it (pushEnd), or
  // PUSH_LOCK_MS passes.
  // With "as" and "carries", the push is a release candidate: see candidate().
  // "check": true answers the same and starts nothing.
  pushStart(raw: unknown, closed: (taskId: string) => boolean = () => false): Pushing {
    const commit = commitOf(raw);
    const r = raw as Record<string, unknown>;
    const names = r.carries === undefined ? null : r.carries;
    let hit = [...(this.state.shas ?? [])].reverse().find((x) => sameSha(x.commit, commit));
    // A late fix on a candidate that is on GitHub already: no merge of main's
    // order goes out with it.
    const pushedPoint = !hit && names !== null && this.onOrigin(commit);
    if (pushedPoint) hit = { commit, seq: 0 };
    if (!hit) throw new ValidationError("no merge or revert reported this commit, or it is pushed already; read push.sha again");
    let more: { as: string; carries: string[] } | null = null;
    let reverted: Span[] = [];
    let whole: string[] = [];
    if (names !== null)
      try {
        ({ reverted, whole, ...more } = this.candidate(hit, r.as, names, closed));
      } catch (err) {
        this.dropPushGo(commit);
        throw err;
      }
    const blockers = pushedPoint ? [] : this.holdBacks(closed, hit.seq + 1, whole, reverted);
    if (!this.pushable(hit.seq, blockers.length ? blockers[0].seq : Infinity, reverted)) {
      this.dropPushGo(commit);
      const b = blockers[0];
      const why = b && b.seq <= hit.seq ? (b.state === "edits" ? `${b.taskId} waits for its Sign-off changes task ${b.edits}` : `${b.taskId} is ${b.state}`) : "it is between a rejected merge and its revert";
      throw new ValidationError(`${commit} is not signed off now (${why}); do not push it`);
    }
    const pushing: Pushing = { commit: hit.commit, seq: hit.seq, until: this.now() + PUSH_LOCK_MS, ...more };
    if (r.check === true) return pushing;
    this.state.pushing = pushing;
    this.save();
    return pushing;
  }

  // A release candidate (board task fd2760c8): "as" is the push point plus the
  // fixes and reverts of the tasks in "carries". A name alone lifts no hold:
  // what Nil approved for the task must be in the candidate, and the candidate
  // may hold no commit that is not one of them. reverted: the rejections whose
  // revert it has. whole: the tasks with every merge in it. Only such a task
  // ends the wait of an item for its Sign-off changes task (board task
  // 7a6d1659: a revert, or a part of the fix, is not the change Nil asked for).
  private candidate(point: { commit: string; seq: number }, rawAs: unknown, rawNames: unknown, closed: (taskId: string) => boolean): { as: string; carries: string[]; reverted: Span[]; whole: string[] } {
    if (!Array.isArray(rawNames) || !rawNames.length || rawNames.length > 50) throw new ValidationError("carries must be an array of 1 to 50 task ids");
    const carries = [...new Set(rawNames.map((x) => checkTaskId(String(x))))];
    const as = this.resolved({ commit: rawAs });
    if (sameSha(as, point.commit) || !this.git.contains(as, point.commit)) throw new ValidationError(`${as} is not a commit on top of ${point.commit}`);
    const no = (id: string, why: string) => new ValidationError(`${as} cannot carry ${id}: ${why}; do not push it`);
    const inIt = (c: string) => this.git.contains(as, c);
    const reverted: Span[] = [];
    const accounted: string[] = [];
    const whole = carries.filter((id) => {
      const u = this.state.unpushed?.[id];
      return u && this.partsOf(u).every((p) => p.seq <= point.seq || (p.late && inIt(p.late)));
    });
    for (const id of carries) {
      const u = this.state.unpushed?.[id];
      const i = this.state.items[id];
      const parts = u ? this.partsOf(u).filter((p) => p.seq > point.seq) : [];
      const fixes = parts.flatMap((p) => p.late ?? []);
      const allReverts = (this.state.spans ?? []).filter((sp) => sp.taskId === id);
      const reverts = allReverts.filter((sp) => sp.late?.length && sp.late.every(inIt));
      // A rejected merge outside the candidate waits for its revert in main.
      const rejected = i && signoffState(i) === "rejected" ? this.coveredCommits(i).find(inIt) : undefined;
      if (rejected) throw no(id, `Nil rejected ${rejected}, and no revert is reported`);
      const partly = reverts.map((sp) => this.stillIn(sp)).find(Boolean);
      if (partly) throw no(id, `its reported revert leaves ${partly} in; report every commit of the revert`);
      if (!fixes.length && !reverts.length)
        throw no(
          id,
          parts.length || allReverts.length
            ? "its fix or revert is reported only with a commit that is not in the candidate; report the commit that is"
            : "no fix or revert is reported for it; report its commit in the candidate",
        );
      if (fixes.length) {
        const missing = fixes.find((c) => !inIt(c));
        if (missing) throw no(id, `its fix ${missing} is not in the candidate`);
        if (i?.merged ? signoffState(i) !== "approved" : !u!.none && !u!.signed) throw no(id, i?.merged ? "its sign-off waits for Nil" : 'it has no merged sign-off item and no "signoff":"none"');
        const open = (holdsOf(i).holds ?? []).find((h) => {
          const x = this.state.unpushed?.[h];
          return !whole.includes(h) && (x ? x.seq > point.seq : !closed(h));
        });
        if (open) throw no(id, `it waits for its Sign-off changes task ${open}`);
      }
      reverted.push(...reverts);
      accounted.push(...fixes, ...reverts.flatMap((sp) => [...sp.late!, ...(sp.of ?? [])]));
    }
    const own = this.git.own(point.commit, as);
    if (!own) throw new ValidationError(`git cannot list the commits of ${as} on top of ${point.commit}; do not push it`);
    const extra = own.find((c) => !accounted.some((x) => sameSha(x, c)));
    if (extra) {
      const whose = Object.entries(this.state.unpushed ?? {}).find(([, u]) => this.partsOf(u).some((p) => p.late === extra))?.[0];
      throw new ValidationError(`${as} also has ${extra}, ${whose ? `the fix of ${whose}: name it too` : "which no named task reported"}; do not push it`);
    }
    return { as, carries, reverted, whole };
  }

  // The push did not happen (git push failed): undo works again.
  pushEnd(raw: unknown): { ended: boolean } {
    const commit = commitOf(raw);
    this.dropPushGo(commit);
    const p = this.state.pushing;
    if (!p || !sameSha(p.commit, commit)) {
      this.save();
      return { ended: false };
    }
    delete this.state.pushing;
    this.save();
    return { ended: true };
  }

  // A push go for a sha that did not go out: push.ok and the tick's wake
  // come back for it (board task 284b8482, gap failedGo).
  private dropPushGo(commit: string): void {
    const go = this.state.lastPushGo;
    if (go && sameSha(go.commit, commit)) {
      this.state.lastPushGo = null;
      this.save();
    }
  }

  private pushingNow(): boolean {
    return Boolean(this.state.pushing && this.state.pushing.until > this.now());
  }

  // Main pushed this sha: every merge and revert reported up to it is pushed.
  // With "site": a site-only merge Main pushed alone (commit: the sha on
  // origin): only that item leaves, and its merge stays until a push passes it.
  pushed(raw: unknown): { pushed: string[]; site?: string } {
    const commit = commitOf(raw);
    const siteTask = (raw as Record<string, unknown> | null)?.site;
    if (siteTask !== undefined) {
      const taskId = checkTaskId(String(siteTask));
      const i = this.state.items[taskId];
      if (!i || !this.siteReady(i, false)) throw new ValidationError(`${taskId} is not an approved site-only item waiting to go out alone (GET /api/signoff push.site)`);
      Object.assign(this.state.unpushed![taskId], { site: commit, signed: true });
      delete this.state.items[taskId];
      this.images.clear(taskId);
      this.save();
      return { pushed: [], site: taskId };
    }
    const p = this.state.pushing;
    const candidate = p?.as && p.carries && sameSha(p.commit, commit) ? { as: p.as, carries: p.carries } : null;
    if (candidate && !this.onOrigin(candidate.as))
      throw new ValidationError(`origin/main does not have ${candidate.as}, the candidate of this push: git fetch and report again, or end the push with /push-end`);
    const same = (a: string) => a.startsWith(commit) || commit.startsWith(a);
    const hit = [...this.state.shas!].reverse().find((x) => same(x.commit)) ?? (candidate ? { commit, seq: p!.seq } : undefined);
    if (!hit) throw new ValidationError("no merge or revert reported this commit; push the sha of the push go");
    // The approved items it takes leave the list: it is on
    // GitHub, so an undo has nothing left to stop (board task 284b8482).
    for (const i of this.visible())
      if (signoffState(i) === "approved" && this.itemSeq(i) <= hit.seq) {
        delete this.state.items[i.taskId];
        this.images.clear(i.taskId);
      }
    const out: string[] = [];
    for (const [id, u] of Object.entries(this.state.unpushed!))
      if (u.seq <= hit.seq) {
        delete this.state.unpushed![id];
        out.push(id);
      } else if (u.first !== undefined && u.first <= hit.seq) {
        // The parts it took are pushed; the rest stay held together.
        const parts = this.partsOf(u).filter((p) => p.seq > hit.seq);
        delete u.first;
        delete u.parts;
        if (parts.length > 1) Object.assign(u, { first: parts[0].seq, parts });
      }
    if (candidate) for (const id of candidate.carries) if (this.takeCarried(id, candidate.as) && !out.includes(id)) out.push(id);
    this.state.shas = this.state.shas!.filter((x) => x.seq > hit.seq);
    delete this.state.pushing;
    this.state.spans = (this.state.spans ?? []).filter((sp) => sp.to > hit.seq);
    this.save();
    return { pushed: out };
  }

  // The candidate as is on GitHub: the task's fixes and reverts in it leave
  // every list. A main commit that brought them stays a push point: it is not
  // on GitHub. Returns whether the task has nothing left to push.
  private takeCarried(id: string, as: string): boolean {
    const inIt = (c: string) => this.git.contains(as, c);
    const gone = (this.state.spans ?? []).filter((sp) => sp.taskId === id && sp.late?.length && sp.late.every(inIt) && !this.stillIn(sp));
    this.state.spans = (this.state.spans ?? []).filter((sp) => !gone.includes(sp));
    this.land(id, gone.flatMap((sp) => sp.late!));
    const u = this.state.unpushed?.[id];
    if (!u) return true;
    const took = this.partsOf(u).filter((p) => p.late && inIt(p.late));
    this.land(id, took.map((p) => p.late!));
    const i = this.state.items[id];
    if (took.length < this.partsOf(u).length) {
      this.keepParts(i, (p) => !(p.late && inIt(p.late)), id);
      return false;
    }
    delete this.state.unpushed![id];
    if (i && signoffState(i) === "approved") {
      delete this.state.items[id];
      this.images.clear(id);
    }
    return true;
  }

  // Merges whose change origin/main has already, for example a P0 fix Main
  // cherry-picked and pushed alone under another sha (board task 5e5af4b7):
  // they leave the unpushed list, and an approved item the list. Only a merge
  // that needs nothing more from Nil: "signoff":"none", signed off, or
  // approved with no Sign-off changes task; a task with several unpushed
  // merges stays. inOrigin: whether applying the merge's change to
  // origin/main changes nothing. Returns the task ids it took.
  sweepOnOrigin(inOrigin: (commit: string) => boolean): string[] {
    const out: string[] = [];
    for (const [id, u] of Object.entries(this.state.unpushed ?? {})) {
      if (u.first !== undefined) continue;
      const i = this.state.items[id];
      const done = i
        ? signoffState(i) === "approved" && sameSha(u.commit, i.merged!.commit) && !holdsOf(i).holds
        : Boolean(u.none || u.signed);
      if (!done || !inOrigin(u.commit)) continue;
      if (u.late) this.land(id, [u.late]);
      delete this.state.unpushed![id];
      if (i) {
        delete this.state.items[id];
        this.images.clear(id);
      }
      out.push(id);
    }
    if (out.length) this.save();
    return out;
  }

  // pushing: Isomux Main's push in flight (pushStart), or null.
  meta(): { lastSha: State["lastSha"]; lastPushGo: State["lastPushGo"]; pushing: State["pushing"] | null } {
    return { lastSha: this.state.lastSha, lastPushGo: this.state.lastPushGo, pushing: this.pushingNow() ? this.state.pushing! : null };
  }
}

// The Sign-off changes tasks an item goes out with: its decision's, then
// those earlier decisions left (holds).
function holdsOf(i: SignoffItem | undefined): { holds?: string[] } {
  if (!i) return {};
  const d = i.decision;
  const ids = [...(d?.approved && d.edits ? [d.edits] : []), ...(i.holds ?? [])];
  const out = ids.filter((id, k) => ids.indexOf(id) === k);
  return out.length ? { holds: out } : {};
}

// A Sign-off changes task no worker has started: open, no assignee, still
// tagged [go | ready].
export function editsUnstarted(t: Task): boolean {
  return t.status === "open" && !t.assignee && /^\[go \| ready\]/.test(t.title);
}

export type EditsOutcome = { id: string; closed: boolean; why: string };

// Undo of an approval or a rejection (Nil, 2026-10-24). An approval that
// filed a Sign-off changes task closes that task as obsolete if no worker has
// started it; else the task stays and the outcome says why.
export async function undoDecision(
  s: SignoffStore,
  office: Pick<Office, "task" | "patchTask">,
  taskId: string,
  today: string,
): Promise<{ item: SignoffItem; note: string; edits: EditsOutcome | null }> {
  const d = s.checkUndo(taskId).decision!;
  let edits: EditsOutcome | null = null;
  if (d.approved && d.edits) {
    const id = d.edits;
    let t: Task;
    try {
      t = await office.task(id);
    } catch {
      throw new ValidationError(`the board did not give the Sign-off changes task ${id}; nothing was undone`);
    }
    if (["done", "obsolete"].includes(t.status)) edits = { id, closed: false, why: `it is ${t.status} already` };
    else if (d.editsMerged) edits = { id, closed: false, why: "Isomux Main merged it" };
    else if (!editsUnstarted(t)) edits = { id, closed: false, why: t.assignee ? `${t.assignee} has it` : "a worker started it" };
    else {
      const reason = `Obsolete (${today}): Nil undid the approval of ${taskId} at sign-off, so these changes are not asked for. His note and comments are back on the item's sign-off card.`;
      const res = await office.patchTask(id, { version: t.version, status: "obsolete", description: `${reason}\n\n${t.description ?? ""}`.trimEnd() });
      if (!res.ok) throw new ValidationError(`the board refused to close the Sign-off changes task ${id} (${res.status}); nothing was undone`);
      edits = { id, closed: true, why: "no worker had started it" };
    }
  }
  return { ...s.undo(taskId), edits };
}

// Sends each due revert request to Main (sendDueReverts runs every few seconds).
export async function sendDueReverts(s: SignoffStore, message: (text: string) => Promise<boolean>): Promise<string[]> {
  const sent: string[] = [];
  for (const i of s.dueReverts()) {
    s.revertSending(i.taskId, true);
    let error: string | null = null;
    try {
      if (!(await message(s.revertText(i)))) error = "the message to Isomux Main failed";
    } catch (err) {
      error = String(err instanceof Error ? err.message : err);
    } finally {
      s.revertSending(i.taskId, false);
    }
    s.revertResult(i.taskId, error);
    if (!error) sent.push(i.taskId);
  }
  return sent;
}
