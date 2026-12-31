import { afterAll, describe, expect, test } from "bun:test";
import { cpSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { candidateGit } from "../src/candidate-git";
import { PUSH_LOCK_MS } from "../src/config";
import { SignoffStore, signoffState } from "../src/signoff";
import { ValidationError } from "../src/store";
import { tempDir } from "./tmp";

// Board task fd2760c8, on a real repository: local main holds x1 (task src),
// x (the candidate X, task other) and later (task next, after X). A late fix
// is a commit on X.
const roots: string[] = [];
afterAll(() => roots.forEach((r) => rmSync(r, { recursive: true, force: true })));

function scratch(): string {
  const dir = mkdtempSync(join(tmpdir(), "loop-candidate-"));
  roots.push(dir);
  return dir;
}
function tools(repo: string) {
  const git = (...args: string[]) => {
    const r = Bun.spawnSync(["git", "-C", repo, "-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args]);
    if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
    return r.stdout.toString().trim();
  };
  const commit = (name: string) => {
    writeFileSync(join(repo, name), name);
    git("add", name);
    git("commit", "-q", "-m", name);
    return git("rev-parse", "HEAD");
  };
  return { git, commit };
}
// The same start for every test, made once.
const start0 = scratch();
const [base, x1, x, later] = (() => {
  const { git, commit } = tools(start0);
  git("init", "-q", "-b", "main");
  return ["base", "x1", "x", "later"].map(commit);
})();

function setup(paths: string[] | null = null) {
  const repo = scratch();
  cpSync(start0, repo, { recursive: true });
  const { git, commit } = tools(repo);
  // A commit on top of another, off main.
  const on = (parent: string, name: string) => {
    git("checkout", "-q", "--detach", parent);
    const sha = commit(name);
    git("checkout", "-q", "main");
    return sha;
  };
  const intoMain = (tip: string) => {
    git("merge", "-q", "--no-ff", "-m", "merge the candidate", tip);
    return git("rev-parse", "HEAD");
  };
  const push = (sha: string) => git("update-ref", "refs/remotes/origin/main", sha);
  push(base);
  const facts = candidateGit(repo);
  let now = 1;
  const dir = tempDir();
  const open = () => new SignoffStore(dir, () => now, (c) => c, () => paths, () => true, (c) => facts.contains("refs/remotes/origin/main", c), facts);
  const s = open();
  const post = (taskId: string) => s.put({ taskId, title: taskId, copy: [{ where: "docs/a.md", old: "a", new: "b" }] });
  for (const [id, sha] of [["src", x1], ["other", x], ["next", later]]) {
    post(id);
    s.merged(id, { commit: sha });
  }
  s.approve("other");
  s.approve("next");
  const ids = () => s.unpushedList().map((u) => u.taskId);
  return { git, facts, s, open, post, on, intoMain, push, x1, x, later, commit, ids, wait: (ms: number) => (now += ms) };
}
// The usual case: Nil asked for a change to src, and the task fix made it on X.
function withFix() {
  const k = setup();
  k.s.approve("src", "fix", "change it");
  const f = k.on(k.x, "fix");
  k.post("fix");
  k.s.merged("fix", { commit: f });
  return { ...k, f };
}
const start = (k: { s: SignoffStore; x: string }, as: string, carries: string[], more = {}) => k.s.pushStart({ commit: k.x, as, carries, ...more });

describe("release candidate", () => {
  test("a late fix waits for Nil, is no push point, and holds no push of main back", () => {
    const k = setup();
    k.s.approve("src");
    const f = k.on(k.x, "fix");
    k.post("fix");
    expect(k.s.merged("fix", { commit: f })).toEqual({ signoff: true, late: true });
    expect(k.s.visible().map((i) => [i.taskId, signoffState(i)])).toContainEqual(["fix", "waiting"]);
    expect(k.s.pushCheck()).toMatchObject({ ok: true, sha: k.later, blockers: [], tasks: ["src", "other", "next"] });
    // A plain push of main takes what is in main, not the fix.
    k.push(k.later);
    expect(k.s.pushed({ commit: k.later }).pushed).toEqual(["src", "other", "next"]);
    expect(k.ids()).toEqual(["fix"]);
  });

  test("a named signed-off fix lifts the hold of its Sign-off changes task, and only then", () => {
    const k = withFix();
    expect(k.s.pushCheck()).toMatchObject({ ok: false, blockers: [{ taskId: "src", state: "edits", edits: "fix" }] });
    expect(() => start(k, k.f, ["fix"])).toThrow("waits for Nil");
    k.s.approve("fix");
    expect(k.s.pushCheck()).toMatchObject({ sha: null, blockers: [{ taskId: "src", state: "edits", edits: "fix" }] });
    expect(() => k.s.pushStart({ commit: k.x })).toThrow(ValidationError);
    expect(start(k, k.f, ["fix"], { check: true })).toMatchObject({ as: k.f });
    expect(k.s.meta().pushing).toBeNull();
    expect(start(k, k.f, ["fix"])).toMatchObject({ commit: k.x, as: k.f, carries: ["fix"] });
    k.push(k.f);
    expect(k.s.pushed({ commit: k.x }).pushed.sort()).toEqual(["fix", "other", "src"]);
    expect([k.ids(), k.s.visible().map((i) => i.taskId)]).toEqual([["next"], ["next"]]);
    expect(k.s.pushCheck()).toMatchObject({ ok: true, sha: k.later });
  });

  test("the merge into main after the push is no new merge, but a push point", () => {
    const k = withFix();
    k.s.approve("fix");
    start(k, k.f, ["fix"]);
    k.push(k.f);
    k.s.pushed({ commit: k.x });
    const m = k.intoMain(k.f);
    const s = k.open();
    expect(s.merged("fix", { commit: m })).toEqual({ signoff: false, landed: true });
    expect(s.merged("fix", { commit: m })).toEqual({ signoff: false, landed: true });
    expect(s.pushCheck()).toMatchObject({ ok: true, sha: m, tasks: ["next"], commits: 2 });
    // The task's next own merge is one again, also on top of that merge.
    const n = k.commit("n");
    expect(s.merged("fix", { commit: n })).toEqual({ signoff: false });
    expect(s.pushCheck()).toMatchObject({ sha: m, blockers: [{ taskId: "fix", state: "noitem" }] });
  });

  test("the merge into main before the push keeps the approval and gives the fix its place in main", () => {
    const k = withFix();
    k.s.approve("fix");
    const m = k.intoMain(k.f);
    expect(k.s.merged("fix", { commit: m })).toEqual({ signoff: true });
    expect(k.s.get("fix")).toMatchObject({ decision: { approved: true }, merged: { commit: m }, covered: [k.f] });
    expect(k.s.pushCheck()).toMatchObject({ ok: true, sha: m, tasks: ["src", "other", "next", "fix"] });
    start(k, k.f, ["fix"]);
    k.push(k.f);
    k.s.pushed({ commit: k.x });
    expect(k.s.pushCheck()).toMatchObject({ ok: true, sha: m, tasks: ["next"] });
    expect(k.s.merged("fix", { commit: m })).toEqual({ signoff: false, landed: true });
  });

  test("a merge into main that is reported first names no fix; the fix's own commit then does", () => {
    const k = setup();
    k.s.approve("src", "fix", "change it");
    const f = k.on(k.x, "fix");
    const m = k.intoMain(f);
    k.post("fix");
    k.s.merged("fix", { commit: m });
    k.s.approve("fix");
    expect(() => start(k, f, ["fix"])).toThrow("not in the candidate");
    expect(k.s.merged("fix", { commit: f })).toEqual({ signoff: true });
    expect(signoffState(k.s.get("fix")!)).toBe("approved");
    expect(start(k, f, ["fix"])).toMatchObject({ as: f });
    k.push(f);
    k.s.pushed({ commit: k.x });
    expect(k.s.pushCheck()).toMatchObject({ ok: true, sha: m, tasks: ["next"] });
  });

  test("a merge that brings two fixes holds the push of main until both are signed off", () => {
    const k = withFix();
    const g = k.on(k.f, "second");
    k.post("second");
    k.s.merged("second", { commit: g });
    k.s.approve("fix");
    const m = k.intoMain(g);
    k.s.merged("fix", { commit: m });
    expect(k.s.pushCheck()).toMatchObject({ sha: null, blockers: [{ taskId: "src" }, { taskId: "second", state: "waiting" }] });
    // A third fix in it, reported only now, has the merge's place too.
    k.s.approve("second");
    expect(k.s.pushCheck().sha).toBe(m);
  });

  test("a fix first reported after main has the merge takes the merge's place and is no push point", () => {
    const k = withFix();
    const g = k.on(k.f, "second");
    const m = k.intoMain(g);
    k.s.approve("fix");
    k.s.merged("fix", { commit: m });
    k.s.merged("second", { commit: g });
    expect(k.s.meta().lastSha!.commit).toBe(m);
    expect(k.s.pushCheck()).toMatchObject({ sha: null, blockers: [{ taskId: "src" }, { taskId: "second", state: "noitem" }] });
    k.s.merged("second", { commit: g, signoff: "none" });
    expect(k.s.pushCheck()).toMatchObject({ ok: true, sha: m });
  });

  test("a name does not help when the candidate is not what Nil approved", () => {
    const k = withFix();
    k.s.approve("fix");
    const without = k.on(k.x, "unrelated");
    expect(() => start(k, without, ["fix"])).toThrow("is not in the candidate");
    // A newer commit on top of the approved one, reported or not.
    const newer = k.on(k.f, "newer");
    expect(() => start(k, newer, ["fix"])).toThrow("no named task reported");
    k.s.merged("newer", { commit: newer, signoff: "none" });
    expect(() => start(k, newer, ["fix"])).toThrow("newer");
    expect(start(k, newer, ["fix", "newer"], { check: true })).toMatchObject({ as: newer });
    // As a second commit of the same task it needs Nil again.
    const again = k.on(k.f, "again");
    k.s.merged("fix", { commit: again });
    expect(() => start(k, again, ["fix"])).toThrow("waits for Nil");
    k.s.approve("fix");
    expect(() => start(k, k.f, ["fix"])).toThrow("is not in the candidate");
    expect(start(k, again, ["fix"])).toMatchObject({ as: again });
  });

  test("refused: no report, no item, a candidate that is not on top of X, a bad list", () => {
    const k = setup();
    k.s.approve("src", "fix", "change it");
    const f = k.on(k.x, "fix");
    expect(() => start(k, f, ["fix"])).toThrow(ValidationError);
    k.s.merged("fix", { commit: f });
    expect(() => start(k, f, ["fix"])).toThrow("no merged sign-off item");
    k.s.merged("fix", { commit: f, signoff: "none" });
    const below = k.on(k.x1, "below");
    for (const as of [below, k.x, undefined]) expect(() => k.s.pushStart({ commit: k.x, as, carries: ["fix"] })).toThrow(ValidationError);
    for (const carries of [[], "fix", ["../x"]]) expect(() => k.s.pushStart({ commit: k.x, as: f, carries })).toThrow(ValidationError);
    // A task in main has no fix in the candidate.
    expect(() => start(k, f, ["fix", "next"])).toThrow("next");
    expect(start(k, f, ["fix"])).toMatchObject({ as: f });
  });

  test("refused: a fix that is not on top of X, and an X that was never reported", () => {
    const k = setup();
    k.s.approve("src");
    const f = k.on(k.x1, "fix");
    k.s.merged("fix", { commit: f, signoff: "none" });
    expect(() => start(k, f, ["fix"])).toThrow("not a commit on top of");
    const unreported = k.commit("unreported");
    const g = k.on(unreported, "second");
    k.s.merged("second", { commit: g, signoff: "none" });
    expect(() => k.s.pushStart({ commit: unreported, as: g, carries: ["second"] })).toThrow("no merge or revert reported");
  });

  test("a fix commit made again needs the old one off the list and a new sign-off", () => {
    const k = withFix();
    k.s.approve("fix");
    k.s.reverted("fix", { commit: k.later });
    const again = k.on(k.x, "fix-again");
    k.s.merged("fix", { commit: again });
    expect(() => start(k, again, ["fix"])).toThrow("waits for Nil");
    k.s.approve("fix");
    expect(start(k, again, ["fix"])).toMatchObject({ as: again });
  });

  test("a candidate may also hold what is on origin/main already", () => {
    const k = withFix();
    k.s.approve("fix");
    const picked = k.on(k.git("rev-parse", "refs/remotes/origin/main"), "site");
    k.push(picked);
    k.git("checkout", "-q", "--detach", k.f);
    const both = k.intoMain(picked);
    k.git("checkout", "-q", "main");
    expect(start(k, both, ["fix"])).toMatchObject({ as: both });
  });

  test("a late site fix is not offered as a site push of its own", () => {
    const k = setup(["site/index.html"]);
    k.s.approve("src");
    k.post("fix");
    k.s.merged("fix", { commit: k.on(k.x, "fix") });
    k.s.approve("fix");
    expect(k.s.pushCheck()).toMatchObject({ sha: k.later, site: [], siteWaits: [] });
  });

  test("only the merge commit that adds a commit to its first parent brings it", () => {
    const k = setup();
    const f = k.on(k.x, "fix");
    const m = k.intoMain(f);
    const after = k.commit("after");
    const m2 = k.intoMain(k.on(f, "second"));
    expect([m, after, m2, f].map((c) => k.facts.brings(c, f))).toEqual([true, false, false, false]);
    // A plain merge reported again is no late fix.
    k.s.merged("next", { commit: k.later });
    expect(k.s.unpushedList().some((u) => u.late)).toBe(false);
  });

  test("a named fix lifts no other hold", () => {
    const k = withFix();
    k.s.approve("fix");
    k.s.undo("other");
    expect(() => start(k, k.f, ["fix"])).toThrow("other is waiting");
    k.s.approve("other", "fix2", "and this");
    expect(() => start(k, k.f, ["fix"])).toThrow("fix2");
    k.s.undo("other");
    k.s.approve("other");
    // src itself waits for a second changes task.
    k.s.undo("src");
    k.s.approve("src", "fix3", "more");
    k.s.undo("src");
    k.s.approve("src", "fix", "change it");
    expect(k.s.get("src")!.holds).toContain("fix3");
    expect(() => start(k, k.f, ["fix"])).toThrow("fix3");
    expect(k.s.pushStart({ commit: k.x, as: k.f, carries: ["fix"], check: true }, (id) => id !== "fix")).toMatchObject({ as: k.f });
  });

  test("a fix with an open Sign-off changes task of its own goes out only with it", () => {
    const k = withFix();
    k.s.approve("fix", "fix2", "one more");
    expect(() => start(k, k.f, ["fix"])).toThrow("fix2");
    const f2 = k.on(k.f, "fix2");
    k.post("fix2");
    k.s.merged("fix2", { commit: f2 });
    k.s.approve("fix2");
    expect(() => start(k, f2, ["fix"])).toThrow("fix2");
    expect(start(k, f2, ["fix", "fix2"])).toMatchObject({ as: f2 });
  });

  test("while the push is in flight Nil's buttons wait for the named items too", () => {
    const k = withFix();
    k.s.approve("fix");
    start(k, k.f, ["fix"]);
    expect(() => k.s.checkUndo("fix")).toThrow("is pushing");
    expect(() => k.post("fix")).toThrow("is pushing");
    expect(k.s.checkUndo("next").taskId).toBe("next");
    k.s.pushEnd({ commit: k.x });
    expect(k.s.checkUndo("fix").taskId).toBe("fix");
  });

  test("a push report after the lock's end, by hand and after a restart, still takes the named fix; not before GitHub has it", () => {
    const k = withFix();
    k.s.approve("fix");
    start(k, k.f, ["fix"]);
    k.wait(PUSH_LOCK_MS + 1);
    const s = k.open();
    expect(() => s.pushed({ commit: k.x })).toThrow("origin/main does not have");
    k.push(k.f);
    expect(s.pushed({ commit: k.x }).pushed.sort()).toEqual(["fix", "other", "src"]);
    expect(s.get("fix")).toBeUndefined();
  });

  test("a named revert on the candidate: X goes out with it, and the rejection holds no later push", () => {
    const k = setup();
    k.s.recordReject("src", "no");
    const r = k.on(k.x, "revert");
    expect(() => start(k, r, ["src"])).toThrow("Nil rejected it");
    expect(() => k.s.reverted("other", { commit: r })).toThrow(ValidationError);
    expect(k.s.reverted("src", { commit: r })).toEqual({ removed: true, late: true });
    expect(k.s.pushCheck().sha).toBeNull();
    expect(() => k.s.pushStart({ commit: k.x })).toThrow("between a rejected merge and its revert");
    const r2 = k.on(r, "revert2");
    expect(() => start(k, r2, ["src"])).toThrow("no named task reported");
    k.s.reverted("src", { commit: r2 });
    expect(() => start(k, r, ["src"])).toThrow("not in the candidate");
    start(k, r2, ["src"]);
    k.push(r2);
    k.s.pushed({ commit: k.x });
    expect(k.s.pushCheck()).toMatchObject({ ok: true, sha: k.later });
    const m = k.intoMain(r2);
    expect(k.s.reverted("src", { commit: m })).toEqual({ removed: false, landed: true });
    expect(k.s.pushCheck()).toMatchObject({ ok: true, sha: m, tasks: ["next"] });
  });

  test("a candidate's revert that reaches main before the push ends the rejection there, and can still be named", () => {
    for (const mainFirst of [false, true]) {
      const k = setup();
      k.s.recordReject("src", "no");
      const r = k.on(k.x, "revert");
      if (!mainFirst) k.s.reverted("src", { commit: r });
      const m = k.intoMain(r);
      k.s.reverted("src", { commit: m });
      if (mainFirst) k.s.reverted("src", { commit: r });
      expect(k.s.pushCheck()).toMatchObject({ ok: true, sha: m });
      expect(() => k.s.pushStart({ commit: k.later })).toThrow(ValidationError);
      start(k, r, ["src"]);
      k.push(r);
      k.s.pushed({ commit: k.x });
      expect(k.s.pushStart({ commit: k.later })).toMatchObject({ commit: k.later });
    }
  });

  test("a named revert lifts no other rejection", () => {
    const k = setup();
    k.s.undo("other");
    for (const id of ["src", "other"]) k.s.recordReject(id, "no");
    const r = k.on(k.x, "revert");
    k.s.reverted("src", { commit: r });
    k.s.reverted("other", { commit: k.commit("revert-other") });
    expect(() => start(k, r, ["src"])).toThrow("between a rejected merge and its revert");
  });

  test("main takes a candidate's revert with the merge reported for another task, or as a new revert", () => {
    const k = withFix();
    k.s.undo("src");
    k.s.recordReject("src", "no");
    const r = k.on(k.f, "revert");
    k.s.reverted("src", { commit: r });
    k.s.approve("fix");
    const m = k.intoMain(r);
    k.s.merged("fix", { commit: m });
    expect(k.s.pushCheck()).toMatchObject({ ok: true, sha: m });

    const j = setup();
    j.s.recordReject("src", "no");
    j.s.reverted("src", { commit: j.on(j.x, "revert") });
    const again = j.commit("revert-in-main");
    j.s.reverted("src", { commit: again });
    expect(j.s.pushCheck()).toMatchObject({ ok: true, sha: again });
  });

  test("a rejected task whose revert and new fix are both on the candidate goes out under its one name", () => {
    const k = setup();
    k.s.recordReject("src", "no");
    const r = k.on(k.x, "revert");
    k.s.reverted("src", { commit: r });
    const f = k.on(r, "redone");
    k.post("src");
    k.s.merged("src", { commit: f });
    expect(() => start(k, f, ["src"])).toThrow("waits for Nil");
    k.s.approve("src");
    start(k, f, ["src"]);
    k.push(f);
    k.s.pushed({ commit: k.x });
    expect([k.ids(), k.s.pushCheck().sha]).toEqual([["next"], k.later]);
  });

  test("a rejected late fix: its revert stays in the candidate, or the candidate goes on without it", () => {
    const k = withFix();
    k.s.recordReject("fix", "no");
    expect(k.s.revertText(k.s.get("fix")!)).toContain(k.f);
    const r = k.on(k.f, "revert");
    k.s.reverted("fix", { commit: r });
    // src still waits for its change on the board; once that task is closed, both commits are accounted for.
    expect(k.s.pushStart({ commit: k.x, as: r, carries: ["fix"], check: true }, () => true)).toMatchObject({ as: r });

    const j = withFix();
    j.s.recordReject("fix", "no");
    j.s.reverted("fix", { commit: j.later });
    expect([j.s.get("fix"), j.ids()]).toEqual([undefined, ["src", "other", "next"]]);
    expect(j.s.pushCheck(() => true)).toMatchObject({ ok: true, sha: j.later });
  });

  test("X on GitHub already: a late fix goes out by name and takes nothing of main with it", () => {
    const k = setup();
    k.s.approve("src");
    k.push(k.x);
    k.s.pushed({ commit: k.x });
    const f = k.on(k.x, "fix");
    k.post("fix");
    k.s.merged("fix", { commit: f });
    expect(() => start(k, f, ["fix"])).toThrow("waits for Nil");
    k.s.approve("fix");
    expect(() => k.s.pushStart({ commit: k.x })).toThrow(ValidationError);
    start(k, f, ["fix"]);
    expect(() => k.s.checkUndo("fix")).toThrow("is pushing");
    k.push(f);
    expect(k.s.pushed({ commit: k.x }).pushed).toEqual(["fix"]);
    expect(k.ids()).toEqual(["next"]);
    const m = k.intoMain(f);
    expect(k.s.merged("fix", { commit: m })).toEqual({ signoff: false, landed: true });
  });

  test("a fix pushed without its name leaves by itself, and its merge into main is no new merge", () => {
    const k = setup();
    k.s.approve("src");
    const f = k.on(k.x, "fix");
    k.s.merged("fix", { commit: f, signoff: "none" });
    k.push(f);
    expect(k.s.sweepOnOrigin((c) => c === f)).toEqual(["fix"]);
    expect(k.s.merged("fix", { commit: k.intoMain(f) })).toEqual({ signoff: false, landed: true });
  });

  test("a task with a part in main after X keeps that part when its fix goes out", () => {
    const k = setup();
    k.s.approve("src", "fix", "change it");
    const f = k.on(k.x, "fix");
    const p2 = k.commit("part2");
    k.post("fix");
    k.s.merged("fix", { commit: p2 });
    k.s.merged("fix", { commit: f });
    k.s.approve("fix");
    start(k, f, ["fix"]);
    k.push(f);
    expect(k.s.pushed({ commit: k.x }).pushed.sort()).toEqual(["other", "src"]);
    expect(k.s.unpushedList().map((u) => [u.taskId, u.commit])).toEqual([["next", k.later], ["fix", p2]]);
    expect(k.s.get("fix")).toMatchObject({ merged: { commit: p2 }, decision: { approved: true } });
    expect(k.s.pushCheck().sha).toBe(p2);
  });
});
