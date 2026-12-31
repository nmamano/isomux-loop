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
  // The commits tip has on top of base that origin/main lacks, without merge
  // commits; null when git cannot tell.
  own(base: string, tip: string): string[] | null;
};

export function candidateGit(repo: string): CandidateGit {
  const git = (...args: string[]) => Bun.spawnSync(["git", "-C", repo, ...args]);
  const contains = (sha: string, older: string) => git("merge-base", "--is-ancestor", older, sha).exitCode === 0;
  return {
    inMain: (sha) => contains("refs/heads/main", sha),
    contains,
    // Exit 1 is git's "no"; any other failure must not count as one.
    brings: (sha, other) =>
      git("rev-parse", "--verify", "-q", `${sha}^2`).exitCode === 0 && contains(sha, other) && git("merge-base", "--is-ancestor", other, `${sha}^1`).exitCode === 1,
    own: (base, tip) => {
      const r = git("rev-list", "--no-merges", tip, `^${base}`, "^refs/remotes/origin/main");
      return r.exitCode === 0 ? r.stdout.toString().split("\n").filter(Boolean) : null;
    },
  };
}
