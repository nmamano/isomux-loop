import { describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { REVERT_HOLD_MS } from "../src/config";
import type { SignoffStore } from "../src/signoff";
import { ValidationError } from "../src/store";
import { setup, start, withFix } from "./candidate-repo";

// Board task 7a6d1659: what leaves a candidate, and what a revert or a name
// covers. Each case let a merge out that Nil had not approved or had rejected,
// or stopped the release for good.
describe("release candidate: reverts and leaves", () => {
  // src has a second part in main after X, and Nil rejects both.
  function twoParts() {
    const k = setup();
    const a2 = k.commit("src-2");
    k.s.merged("src", { commit: a2 });
    k.s.recordReject("src", "no");
    return { ...k, a2, r: k.undo(k.x, k.x1) };
  }
  const rejected = (s: SignoffStore, id: string) => s.get(id)?.decision?.approved === false;

  test("a late fix that leaves takes off only itself: the task's merge in main still waits for Nil", () => {
    const k = setup();
    const f = k.on(k.x, "src-2");
    k.s.merged("src", { commit: f });
    k.s.approve("src");
    k.s.left("src", { commit: f });
    // He approved both together.
    expect(k.s.get("src")).toMatchObject({ merged: { commit: k.x1 }, decision: null, covered: [k.x1] });
    expect(k.s.pushCheck()).toMatchObject({ sha: null, blockers: [{ taskId: "src", state: "waiting" }] });
    k.s.approve("src");
    expect(k.s.pushCheck()).toMatchObject({ ok: true, sha: k.later });
  });

  test("a redone fix that leaves does not end the rejection in main", () => {
    const k = setup();
    k.s.recordReject("src", "no");
    const r = k.undo(k.x, k.x1);
    k.s.reverted("src", { commit: r });
    const f = k.on(r, "redone");
    k.post("src");
    k.s.merged("src", { commit: f });
    for (const wrong of [k.later, k.commit("unrelated")]) expect(() => k.s.reverted("src", { commit: wrong })).toThrow("does not revert");
    k.s.left("src", { commit: f });
    expect(k.s.get("src")).toMatchObject({ merged: null, decision: null });
    expect(k.s.pushCheck()).toMatchObject({ ok: false, sha: null });
    // The candidate is made again: its revert leaves too, and the new one counts.
    k.s.left("src", { commit: r });
    expect(() => start(k, r, ["src"])).toThrow(ValidationError);
    const again = k.undo(k.x, k.x1);
    expect(again).not.toBe(r);
    k.s.reverted("src", { commit: again });
    expect(start(k, again, ["src"])).toMatchObject({ as: again });
  });

  test("nothing leaves while its push is in flight, or once main has it", () => {
    const k = withFix();
    k.s.approve("fix");
    start(k, k.f, ["fix"]);
    expect(() => k.s.left("fix", { commit: k.f })).toThrow("is pushing");
    k.s.pushEnd({ commit: k.x });
    k.s.merged("fix", { commit: k.intoMain(k.f) });
    expect(() => k.s.left("fix", { commit: k.f })).toThrow("in local main already");
  });

  test("a second rejection on the candidate has its own revert", () => {
    const k = setup();
    k.s.recordReject("src", "no");
    const r = k.undo(k.x, k.x1);
    k.s.reverted("src", { commit: r });
    const f = k.on(r, "redone");
    k.post("src");
    k.s.merged("src", { commit: f });
    k.s.recordReject("src", "no again");
    const r2 = k.undo(f, f);
    expect(() => start(k, r2, ["src"])).toThrow("no revert is reported");
    expect(k.s.reverted("src", { commit: r2 })).toEqual({ removed: true, late: true });
    expect(start(k, r2, ["src"])).toMatchObject({ as: r2 });
  });

  test("a second rejection in main has its own revert; the first still needs the candidate's", () => {
    const k = setup();
    k.s.recordReject("src", "no");
    const r = k.undo(k.x, k.x1);
    k.s.reverted("src", { commit: r });
    const redone = k.commit("redone");
    k.post("src");
    k.s.merged("src", { commit: redone });
    k.s.recordReject("src", "no again");
    expect(() => k.s.reverted("src", { commit: k.commit("unrelated") })).toThrow("does not revert");
    expect(k.s.reverted("src", { commit: k.undoMain(redone) })).toEqual({ removed: true });
    // x1 is still in main.
    expect(k.s.pushCheck().sha).toBeNull();
    const m = k.intoMain(r);
    k.s.reverted("src", { commit: m });
    expect(k.s.pushCheck()).toMatchObject({ ok: true, sha: m });
  });

  test("a fix whose revert is on the candidate too is no new merge when main gets both, in either order, before or after the push", () => {
    for (const pushed of [false, true])
      for (const first of ["merged", "reverted"] as const) {
        const k = setup();
        k.s.approve("src");
        const f = k.on(k.x, "fix");
        k.post("fix");
        k.s.merged("fix", { commit: f });
        k.s.recordReject("fix", "no");
        const r = k.undo(f, f);
        k.s.reverted("fix", { commit: r });
        if (pushed) {
          start(k, r, ["fix"]);
          k.push(r);
          k.s.pushed({ commit: k.x });
        }
        const m = k.intoMain(r);
        for (const call of first === "merged" ? (["merged", "reverted"] as const) : (["reverted", "merged"] as const)) k.s[call]("fix", { commit: m });
        expect(k.s.pushCheck()).toMatchObject({ ok: true, sha: m, blockers: [] });
        expect(k.ids()).not.toContain("fix");
      }
  });

  test("a Sign-off changes task that goes out only as a revert does not end its item's wait", () => {
    const k = setup();
    k.s.approve("src", "fix", "change it");
    const e = k.commit("fix");
    k.post("fix");
    k.s.merged("fix", { commit: e });
    k.s.recordReject("fix", "no");
    const r = k.undo(e, e);
    k.s.reverted("fix", { commit: r });
    const go = () => k.s.pushStart({ commit: e, as: r, carries: ["fix"], check: true });
    expect(go).toThrow("src waits for its Sign-off changes task fix");
    // The same for an item that is itself a fix on the candidate.
    const j = setup();
    j.s.approve("src");
    const e2 = j.commit("fix");
    j.post("fix");
    j.s.merged("fix", { commit: e2 });
    j.s.recordReject("fix", "no");
    const r2 = j.undo(e2, e2);
    j.s.reverted("fix", { commit: r2 });
    const own = j.on(r2, "own");
    j.post("own");
    j.s.merged("own", { commit: own });
    const push = () => j.s.pushStart({ commit: e2, as: own, carries: ["fix", "own"], check: true });
    j.s.approve("own", "fix", "and this");
    expect(push).toThrow("it waits for its Sign-off changes task fix");
    j.s.undo("own");
    j.s.approve("own");
    expect(push).toThrow("fix"); // the hold of the first approval stays
  });

  test("a Sign-off changes task with a merge in main after X keeps its item back, also when it is named", () => {
    const k = withFix();
    k.s.merged("fix", { commit: k.commit("fix-2") });
    k.s.approve("fix");
    expect(() => start(k, k.f, ["fix"])).toThrow("src waits for its Sign-off changes task fix");
  });

  test("a candidate's revert covers only the merges below it: the rest stays rejected, before and after the push", () => {
    for (const bringFirst of [true, false]) {
      const k = twoParts();
      expect(k.s.reverted("src", { commit: k.r })).toEqual({ removed: false, late: true });
      expect(k.s.get("src")).toMatchObject({ merged: { commit: k.a2 }, covered: [k.a2] });
      // Half of it is reverted: too late for an undo.
      expect(() => k.s.checkUndo("src")).toThrow("cannot be undone");
      const bring = () => k.s.reverted("src", { commit: k.intoMain(k.r) });
      if (bringFirst) bring();
      start(k, k.r, ["src"]);
      k.push(k.r);
      k.s.pushed({ commit: k.x });
      if (!bringFirst) bring();
      expect(rejected(k.s, "src")).toBe(true);
      // Up to the merge before src-2, never with it.
      expect(k.s.pushCheck()).toMatchObject({ sha: k.later, blockers: [{ taskId: "src", state: "rejected" }] });
      const last = k.undoMain(k.a2);
      expect(k.s.reverted("src", { commit: last })).toEqual({ removed: true });
      expect(k.s.pushCheck()).toMatchObject({ ok: true, sha: last });
    }
  });

  test("a revert in main leaves a rejected fix on the candidate rejected", () => {
    const k = setup();
    const f = k.on(k.x, "src-2");
    k.s.merged("src", { commit: f });
    k.s.recordReject("src", "no");
    expect(k.s.reverted("src", { commit: k.undoMain(k.x1) })).toEqual({ removed: false });
    expect(k.s.get("src")).toMatchObject({ covered: [f] });
    expect(() => start(k, f, ["src"])).toThrow("Nil rejected");
    k.s.left("src", { commit: f });
    expect(k.s.get("src")).toBeUndefined();
    expect(k.s.pushCheck().ok).toBe(true);
  });

  test("a late fix must be below the revert that is reported, or leave first", () => {
    const k = setup();
    const f = k.on(k.x, "src-2");
    k.s.merged("src", { commit: f });
    k.s.recordReject("src", "no");
    const r = k.undo(k.x, k.x1);
    expect(() => k.s.reverted("src", { commit: r })).toThrow("/left first");
    k.s.left("src", { commit: f });
    expect(k.s.reverted("src", { commit: r })).toEqual({ removed: true, late: true });
    // One more commit of that revert, from a line without the merge.
    expect(() => k.s.reverted("src", { commit: k.on(k.git("rev-parse", `${k.x1}^`), "elsewhere") })).toThrow("not below it");
  });

  test("a rejected fix on the candidate and a rejected merge in main each end with their own revert", () => {
    const k = setup();
    k.s.approve("src");
    const a = k.commit("fix");
    k.post("fix");
    k.s.merged("fix", { commit: a });
    const f = k.on(k.x, "fix-2");
    k.s.merged("fix", { commit: f });
    k.s.recordReject("fix", "no");
    const r = k.undo(f, f);
    expect(k.s.reverted("fix", { commit: r })).toEqual({ removed: false, late: true });
    const last = k.undoMain(a);
    expect(k.s.reverted("fix", { commit: last })).toEqual({ removed: true });
    // Main does not have the candidate's fix, so it waits for nothing there.
    expect(k.s.pushCheck()).toMatchObject({ ok: true, sha: last });
    // Both left the candidate: no revert is open any more.
    k.s.left("fix", { commit: r });
    k.s.left("fix", { commit: f });
    expect(() => k.s.reverted("fix", { commit: k.undo(k.later, k.later) })).toThrow("rejected no item");
  });

  test("a rejected task whose fix is on GitHub already stays rejected until main reverts that fix too", () => {
    const k = setup();
    k.s.approve("src");
    const f = k.on(k.x, "fix");
    k.post("fix");
    k.s.merged("fix", { commit: f });
    k.s.approve("fix");
    const a = k.commit("fix-2");
    k.s.merged("fix", { commit: a });
    k.s.approve("fix");
    start(k, f, ["fix"]);
    k.push(f);
    k.s.pushed({ commit: k.x });
    k.s.undo("next");
    k.s.approve("next");
    k.post("fix");
    k.s.recordReject("fix", "no");
    expect(k.s.reverted("fix", { commit: k.undoMain(a) })).toEqual({ removed: false });
    expect(k.s.get("fix")).toMatchObject({ covered: [f], decision: { approved: false } });
    const m = k.intoMain(f);
    expect(k.s.merged("fix", { commit: m })).toEqual({ signoff: false, landed: true });
    expect(k.s.pushCheck().sha).not.toBe(m);
    const last = k.undoMain(f);
    expect(k.s.reverted("fix", { commit: last })).toEqual({ removed: true });
    expect(k.s.pushCheck()).toMatchObject({ ok: true, sha: last });
  });

  test("a revert of several commits counts when all of them are reported", () => {
    const k = setup();
    const x2 = k.commit("src-2");
    k.s.merged("src", { commit: x2 });
    k.s.recordReject("src", "no");
    const r1 = k.undo(x2, x2);
    const r2 = k.undo(r1, k.x1);
    k.s.reverted("src", { commit: r1 });
    const go = (as: string) => k.s.pushStart({ commit: x2, as, carries: ["src"], check: true });
    expect(() => go(r1)).toThrow(`leaves ${k.x1} in`);
    const m = k.intoMain(r1);
    k.s.reverted("src", { commit: m });
    expect(k.s.pushCheck().sha).toBeNull();
    k.s.reverted("src", { commit: r2 });
    expect(go(r2)).toMatchObject({ as: r2 });
    const m2 = k.intoMain(r2);
    k.s.reverted("src", { commit: m2 });
    expect(k.s.pushCheck()).toMatchObject({ ok: true, sha: m2 });
  });

  test("two late commits of a task with nothing to sign off both count; one that waits is not cleared by the other", () => {
    const k = setup();
    k.s.approve("src");
    const f1 = k.on(k.x, "f1");
    const f2 = k.on(f1, "f2");
    k.s.merged("fix", { commit: f1, signoff: "none" });
    k.s.merged("fix", { commit: f2, signoff: "none" });
    expect(start(k, f2, ["fix"], { check: true })).toMatchObject({ as: f2 });
    k.s.merged("two", { commit: f1 });
    k.s.merged("two", { commit: f2, signoff: "none" });
    expect(() => start(k, f2, ["fix", "two"])).toThrow("no merged sign-off item");
  });

  test("a rejected late fix whose revert left is held once main gets it, until main reverts it", () => {
    const k = setup();
    k.s.approve("src");
    const f = k.on(k.x, "fix");
    k.post("fix");
    k.s.merged("fix", { commit: f });
    k.s.recordReject("fix", "no");
    const r = k.undo(f, f);
    k.s.reverted("fix", { commit: r });
    expect(k.s.left("fix", { commit: r })).toEqual({ left: "revert", unreverted: [f] });
    expect(k.s.pushCheck().ok).toBe(true);
    // Main does not have the fix yet, so nothing there reverts it.
    expect(() => k.s.reverted("fix", { commit: k.commit("unrelated") })).toThrow("does not revert");
    const m = k.intoMain(f);
    k.s.merged("fix", { commit: m });
    expect(k.s.pushCheck()).toMatchObject({ sha: k.later });
    const last = k.undoMain(f);
    k.s.reverted("fix", { commit: last });
    expect(k.s.pushCheck()).toMatchObject({ ok: true, sha: last });
  });

  test("a rejected late fix can leave after its revert; a revert in main ends every rejection it undoes", () => {
    const k = setup();
    const f = k.on(k.x, "src-2");
    k.s.merged("src", { commit: f });
    k.s.recordReject("src", "no");
    const r = k.undo(f, k.x1, f);
    k.s.reverted("src", { commit: r });
    k.s.left("src", { commit: r });
    k.s.left("src", { commit: f });
    expect(k.s.pushCheck()).toMatchObject({ ok: false, reason: expect.stringContaining("src") });
    // The task is done again in main, and rejected again: one revert for both.
    const redone = k.commit("redone");
    k.post("src");
    k.s.merged("src", { commit: redone });
    k.s.recordReject("src", "no again");
    const both = k.undoMain(redone, k.x1);
    k.s.reverted("src", { commit: both });
    expect(k.s.pushCheck()).toMatchObject({ ok: true, sha: both });
  });

  test("a push of a task's merge in main keeps its item for the late fix that is still to go out", () => {
    const k = setup();
    const f = k.on(k.x, "src-2");
    k.s.merged("src", { commit: f });
    const p3 = k.commit("src-3");
    k.s.merged("src", { commit: p3 });
    k.s.approve("src");
    k.push(p3);
    k.s.pushed({ commit: p3 });
    expect(k.s.get("src")).toMatchObject({ merged: { commit: f }, decision: { approved: true } });
  });

  test("an item waits for its Sign-off changes task also when a rejected merge keeps the push point below that task", () => {
    const k = setup();
    k.s.approve("src", "fix", "change it");
    k.s.undo("other");
    k.s.recordReject("other", "no");
    const e = k.commit("fix");
    k.s.merged("fix", { commit: e, signoff: "none" });
    const last = k.commit("last");
    k.s.merged("last", { commit: last });
    const r = k.undoMain(k.x);
    k.s.reverted("other", { commit: r });
    // last waits before the revert of other, so only src could go out, without fix.
    expect(k.s.pushCheck()).toMatchObject({ sha: null, blockers: [{ taskId: "src", state: "edits" }, { taskId: "last" }] });
    k.s.merged("last", { commit: last, signoff: "none" });
    expect(k.s.pushCheck()).toMatchObject({ ok: true, sha: r });
  });

  test("a further commit of a revert goes to the rejection that still needs it, and main has it from its merge on", () => {
    const k = setup();
    const x2 = k.commit("src-2");
    k.s.merged("src", { commit: x2 });
    k.s.recordReject("src", "no");
    const r1 = k.undo(x2, x2);
    k.s.reverted("src", { commit: r1 });
    const f = k.on(r1, "redone");
    k.post("src");
    k.s.merged("src", { commit: f });
    k.s.recordReject("src", "no again");
    const r2 = k.undo(f, f);
    k.s.reverted("src", { commit: r2 });
    const r3 = k.undo(r2, k.x1);
    const m = k.intoMain(r3);
    k.s.reverted("src", { commit: m });
    k.s.merged("after", { commit: k.commit("after"), signoff: "none" });
    expect(k.s.pushCheck().sha).toBeNull();
    k.s.reverted("src", { commit: r3 });
    expect(k.s.pushStart({ commit: x2, as: r3, carries: ["src"], check: true })).toMatchObject({ as: r3 });
    expect(k.s.pushStart({ commit: m, check: true })).toMatchObject({ commit: m });
  });

  test("each rejected merge ends with its own revert, wherever that is made", () => {
    // src is rejected with x1 in main and f on the candidate; their common revert left.
    const both = () => {
      const k = setup();
      const f = k.on(k.x, "src-2");
      k.s.merged("src", { commit: f });
      k.s.recordReject("src", "no");
      const r = k.undo(f, k.x1, f);
      k.s.reverted("src", { commit: r });
      k.s.left("src", { commit: r });
      return { ...k, f };
    };
    const k = both();
    const inMain = k.undoMain(k.x1);
    k.s.reverted("src", { commit: inMain });
    // The rest is not in main, so main goes on; it is held once it is there.
    expect(k.s.pushCheck()).toMatchObject({ ok: true, sha: inMain });
    expect(k.s.merged("src", { commit: k.intoMain(k.f) })).toEqual({ signoff: false, reverted: true });
    expect(k.s.pushCheck().sha).toBe(inMain);
    const last = k.undoMain(k.f);
    k.s.reverted("src", { commit: last });
    expect(k.s.pushCheck()).toMatchObject({ ok: true, sha: last });

    // The candidate starts again at X without f, and reverts only x1.
    const j = both();
    const r = j.undo(j.x, j.x1);
    j.s.reverted("src", { commit: r });
    expect(start(j, r, ["src"])).toMatchObject({ as: r });
  });

  // Isomux Worker 3's model of the push rules, gap buttonDropsHold.
  test("a revert of the Sign-off changes task after a push go holds the approved item back", () => {
    const k = setup();
    k.s.approve("src", "fix", "change it");
    const f = k.commit("fix");
    k.post("fix");
    k.s.merged("fix", { commit: f });
    k.s.approve("fix");
    expect(k.s.pushCheck()).toMatchObject({ ok: true, sha: f });
    k.s.recordPushGo(f);
    k.s.reverted("fix", { commit: k.undoMain(f) });
    expect(() => k.s.pushStart({ commit: f })).toThrow(ValidationError);
    expect(k.s.pushCheck()).toMatchObject({ ok: false, sha: null, blockers: [{ taskId: "src", state: "edits", edits: "fix" }] });
  });

  test("a revert Nil did not ask for: no push point has the merge without it", () => {
    const k = setup();
    const r = k.undoMain(k.x1);
    k.s.reverted("src", { commit: r });
    k.s.undo("next");
    expect(k.s.pushCheck().sha).toBeNull();
    k.s.approve("next");
    expect(k.s.pushCheck()).toMatchObject({ ok: true, sha: r });
  });

  test("a revert Nil did not ask for leaves nothing to decide; the task's next merge waits for him, and for its Sign-off changes task", () => {
    const k = setup();
    k.s.approve("src", "fix", "change it");
    k.s.reverted("src", { commit: k.undoMain(k.x1) });
    expect(k.s.visible().map((i) => i.taskId)).toEqual(["other", "next"]);
    expect(() => k.s.checkReject("src", { note: "no" })).toThrow(ValidationError);
    const again = k.commit("src-again");
    k.s.merged("src", { commit: again });
    expect(k.s.get("src")).toMatchObject({ decision: null, covered: [again] });
    expect(k.s.pushCheck().blockers).toMatchObject([{ taskId: "src", state: "waiting" }]);
    k.s.approve("src");
    expect(k.s.pushCheck().blockers).toMatchObject([{ taskId: "src", state: "edits", edits: "fix" }]);
  });

  // Isomux Reviewer 3's cases on the push model: src is rejected, its revert
  // left the candidate, and it is made again and rejected again.
  function rejectedTwice() {
    const k = setup();
    k.s.recordReject("src", "no");
    const r = k.undo(k.x, k.x1);
    k.s.reverted("src", { commit: r });
    const c2 = k.commit("src-again");
    k.post("src");
    k.s.merged("src", { commit: c2 });
    k.s.left("src", { commit: r });
    k.s.recordReject("src", "no");
    return { ...k, c2, go: (as: string) => k.s.pushStart({ commit: c2, as, carries: ["src"], check: true }) };
  }

  test("two rejections of a task on the candidate: a revert of the first leaves the second, and both together go out", () => {
    const k = rejectedTwice();
    const r1 = k.undo(k.c2, k.x1);
    expect(k.s.reverted("src", { commit: r1 })).toEqual({ removed: false, late: true });
    expect(k.s.get("src")).toMatchObject({ covered: [k.c2], decision: { approved: false } });
    expect(() => k.go(r1)).toThrow(ValidationError);
    const r2 = k.undo(r1, k.c2);
    expect(k.s.reverted("src", { commit: r2 })).toEqual({ removed: true, late: true });
    expect(k.go(r2)).toMatchObject({ as: r2 });
    const m = k.intoMain(r2);
    k.s.reverted("src", { commit: m });
    expect(k.s.pushCheck()).toMatchObject({ ok: true, sha: m });
  });

  test("two rejections of a task: one commit on the candidate can revert both, and in main each can have its own", () => {
    const k = rejectedTwice();
    const r = k.undo(k.c2, k.c2, k.x1);
    expect(k.s.reverted("src", { commit: r })).toEqual({ removed: true, late: true });
    expect(k.go(r)).toMatchObject({ as: r });
    const m = rejectedTwice();
    const r1 = m.undoMain(m.x1);
    expect(m.s.reverted("src", { commit: r1 })).toEqual({ removed: false });
    expect(m.s.pushCheck()).toMatchObject({ ok: false, blockers: [{ taskId: "src", state: "rejected" }] });
    const r2 = m.undoMain(m.c2);
    expect(m.s.reverted("src", { commit: r2 })).toEqual({ removed: true });
    expect(m.s.pushCheck()).toMatchObject({ ok: true, sha: r2 });
  });

  test("a revert in two commits that began before a second rejection: its last commit goes to the first", () => {
    const k = setup();
    const a2 = k.commit("src-2");
    k.s.merged("src", { commit: a2 });
    k.s.recordReject("src", "no");
    const p1 = k.undo(a2, a2);
    k.s.reverted("src", { commit: p1 });
    const c2 = k.on(p1, "src-again");
    k.post("src");
    k.s.merged("src", { commit: c2 });
    k.s.recordReject("src", "no");
    const p2 = k.undo(c2, k.x1);
    expect(k.s.reverted("src", { commit: p2 })).toEqual({ removed: false, late: true });
    const p3 = k.undo(p2, c2);
    expect(k.s.reverted("src", { commit: p3 })).toEqual({ removed: true, late: true });
    expect(k.s.pushStart({ commit: a2, as: p3, carries: ["src"], check: true })).toMatchObject({ as: p3 });
  });

  // Isomux Worker 3's model of the push rules: Main reverts part 2 on its own,
  // and Nil rejects the item, part 1 on GitHub too, before the report comes.
  test("a revert of one part that meets a rejection of both: the request for the other part still goes out", () => {
    const k = setup();
    k.s.approve("src");
    k.s.pushStart({ commit: k.x1 });
    const p2 = k.commit("src-2");
    k.s.merged("src", { commit: p2 });
    k.push(k.x1);
    k.s.pushed({ commit: k.x1 });
    const r2 = k.undoMain(p2);
    k.s.recordReject("src", "no");
    expect(k.s.reverted("src", { commit: r2 })).toEqual({ removed: false });
    expect(k.s.get("src")).toMatchObject({ covered: [k.x1], decision: { approved: false } });
    expect(() => k.s.undo("src")).toThrow(ValidationError);
    k.wait(REVERT_HOLD_MS);
    const due = k.s.dueReverts();
    expect(due.map((i) => i.taskId)).toEqual(["src"]);
    expect(k.s.revertText(due[0])).toContain(`(${k.x1})`);
    const r1 = k.undoMain(k.x1);
    expect(k.s.reverted("src", { commit: r1 })).toEqual({ removed: true });
    expect(k.s.pushCheck()).toMatchObject({ ok: true, sha: r1 });
  });

  test("without a candidate, a revert of which git confirms nothing counts as Main reports it", () => {
    const k = setup();
    k.s.recordReject("src", "no");
    expect(k.s.reverted("src", { commit: k.commit("by-hand") })).toEqual({ removed: true });
  });

  // Isomux Worker 3's model of the push rules, liveness.
  test("a rejection ends at once when what main lacks of its revert leaves the candidate", () => {
    const k = setup();
    k.s.recordReject("src", "no");
    const r = k.undo(k.x, k.x1);
    k.s.reverted("src", { commit: r });
    const again = k.undo(k.x, k.x1);
    k.s.reverted("src", { commit: again });
    const m = k.intoMain(r);
    k.s.reverted("src", { commit: m });
    expect(k.s.pushCheck().ok).toBe(false);
    // Main has the first copy for good, also when no candidate has it any more.
    expect(() => k.s.left("src", { commit: r })).toThrow(ValidationError);
    k.s.left("src", { commit: again });
    expect(k.s.pushCheck()).toMatchObject({ ok: true, sha: m });
  });

  test("git says whether a change is undone", () => {
    const k = setup();
    const r = k.undo(k.later, k.x);
    expect([k.facts.undone(r, k.x), k.facts.undone(r, k.x1), k.facts.undone(k.later, k.x)]).toEqual(["yes", "no", "no"]);
    writeFileSync(join(k.git("rev-parse", "--show-toplevel"), "x"), "other text");
    k.git("commit", "-aqm", "changed again");
    expect(k.facts.undone(k.git("rev-parse", "HEAD"), k.x)).toBe("unknown");
  });
});
