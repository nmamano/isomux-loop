// What git says about a release candidate (board task fd2760c8). A release
// pushes F: a push point X of local main plus late fixes made on X, while
// local main goes on. F reaches local main later, as a merge commit.

export type CandidateGit = {
  // Whether local main has the commit.
  inMain(sha: string): boolean;
  // Whether sha is older, or comes after it.
  contains(sha: string, older: string): boolean;
  // Whether sha is the merge commit that brought other into its first parent.
  brings(sha: string, other: string): boolean;
  // Whether change, an older commit, is undone at sha: "yes" when taking it
  // back there changes nothing, "no" when that still changes something, and
  // "unknown" when its lines changed again in another way.
  undone(sha: string, change: string): "yes" | "no" | "unknown";
  // The commits tip has on top of base that origin/main lacks, without merge
  // commits; null when git cannot tell.
  own(base: string, tip: string): string[] | null;
};

export function candidateGit(repo: string): CandidateGit {
  const git = (...args: string[]) => Bun.spawnSync(["git", "-C", repo, ...args]);
  const contains = (sha: string, older: string) => {
    const { exitCode } = git("merge-base", "--is-ancestor", older, sha);
    // 1: no. 128: no such commit any more. Anything else is no answer.
    if (exitCode !== 0 && exitCode !== 1 && exitCode !== 128) throw new Error(`git did not say whether ${sha} contains ${older}`);
    return exitCode === 0;
  };
  // A commit does not change, so each is read once.
  const merges = new Map<string, boolean>();
  const isMerge = (sha: string) => {
    if (!merges.has(sha)) merges.set(sha, git("rev-parse", "--verify", "-q", `${sha}^2`).exitCode === 0);
    return merges.get(sha)!;
  };
  return {
    inMain: (sha) => contains("refs/heads/main", sha),
    contains,
    // Exit 1 is git's "no"; any other failure must not count as one.
    brings: (sha, other) =>
      isMerge(sha) && contains(sha, other) && git("merge-base", "--is-ancestor", other, `${sha}^1`).exitCode === 1,
    undone: (sha, change) => {
      const r = git("merge-tree", "--write-tree", `--merge-base=${change}`, sha, `${change}^1`);
      if (r.exitCode !== 0) return "unknown";
      return r.stdout.toString().split("\n")[0].trim() === git("rev-parse", `${sha}^{tree}`).stdout.toString().trim() ? "yes" : "no";
    },
    own: (base, tip) => {
      const r = git("rev-list", "--no-merges", tip, `^${base}`, "^refs/remotes/origin/main");
      return r.exitCode === 0 ? r.stdout.toString().split("\n").filter(Boolean) : null;
    },
  };
}
