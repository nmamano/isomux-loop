import { afterAll, setDefaultTimeout } from "bun:test";
import { cpSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { candidateGit } from "../src/candidate-git";
import { SignoffStore } from "../src/signoff";
import { tempDir } from "./tmp";

// Board task fd2760c8, on a real repository: local main holds x1 (task src),
// x (the candidate X, task other) and later (task next, after X). A late fix
// is a commit on X.
// Many git processes: slow on a busy machine.
setDefaultTimeout(30_000);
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

export function setup(paths: string[] | null = null) {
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
  // One commit that reverts others, newest first, on top of a commit or of main.
  let reverts = 0;
  const undoMain = (...shas: string[]) => {
    git("revert", "-n", ...shas);
    // Each its own message: two equal reverts in one second are one commit.
    git("commit", "-q", "--allow-empty", "-m", `revert ${++reverts}`);
    return git("rev-parse", "HEAD");
  };
  const undo = (parent: string, ...shas: string[]) => {
    git("checkout", "-q", "--detach", parent);
    const sha = undoMain(...shas);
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
  return { git, facts, s, open, post, on, undo, undoMain, intoMain, push, x1, x, later, commit, ids, wait: (ms: number) => (now += ms) };
}
// The usual case: Nil asked for a change to src, and the task fix made it on X.
export function withFix() {
  const k = setup();
  k.s.approve("src", "fix", "change it");
  const f = k.on(k.x, "fix");
  k.post("fix");
  k.s.merged("fix", { commit: f });
  return { ...k, f };
}
export const start = (k: { s: SignoffStore; x: string }, as: string, carries: string[], more = {}) => k.s.pushStart({ commit: k.x, as, carries, ...more });
