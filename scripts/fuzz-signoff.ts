// Random test of the push rules (board task 7a6d1659). Not part of "bun test":
//   bun scripts/fuzz-signoff.ts <first seed> <seconds>
// An honest Isomux Main and a random Nil work on a small in-memory git, with a
// release candidate beside main. Whatever the store lets out must be approved,
// or reverted, in that git ("bad"), and every history must be able to end
// ("stuck"). Run it after a change to src/signoff.ts.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SignoffStore, signoffState } from "../src/signoff";

let seed = Number(process.argv[2] ?? 1);
const end = Date.now() + Number(process.argv[3] ?? 20) * 1000;
const T = join(tmpdir(), "loop-fuzz-");
let withRevert = 0, withMain = 0; let runs = 0, pushes = 0, goes = 0, cand = 0, stuck = 0, split = 0, race = 0;
const bad: string[] = [];
while (Date.now() < end && bad.length < 3) {
  let st = ++seed * 7919;
  const rnd = (n: number) => { st = (Math.imul(st, 1103515245) + 12345) & 0x7fffffff; return (st >> 8) % n; };
  const dir = mkdtempSync(T);
  const log: string[] = [];
  let n = 0;
  type C = { task: string; of?: string[]; name: string };
  const info = new Map<string, C>();
  // A small git in memory: a commit has its history and the files of its tree.
  type N = { h: Set<string>; files: Set<string>; parents: string[] };
  const G = new Map<string, N>();
  let head = "";
  const add = (parents: string[], files: Set<string>) => {
    const id = (++n).toString(16).padStart(40, "0").replace(/^0{8}/, "abcdef00").split("").reverse().join("");
    const h = new Set<string>([id]);
    for (const p of parents) for (const x of G.get(p)!.h) h.add(x);
    G.set(id, { h, files, parents });
    return id;
  };
  const commit = (task: string) => { const f = `f${n + 1}`; head = add(head ? [head] : [], new Set([...(head ? G.get(head)!.files : []), f])); file.set(head, f); info.set(head, { task, name: `${task}:${f}` }); return head; };
  const file = new Map<string, string>();
  const base = commit("base");
  info.delete(base);
  const contains = (a: string, b: string) => Boolean(G.get(a)?.h.has(b));
  let origin = base;
  const setOrigin = (c: string) => { origin = c; };
  const f = {
    inMain: (c: string) => contains(main, c), contains,
    brings: (a: string, b: string) => { const g = G.get(a)!; return g.parents.length === 2 && g.h.has(b) && !contains(g.parents[0], b); },
    undone: (a: string, b: string) => (G.get(a)!.files.has(file.get(b)!) ? "no" : "yes"),
    own: (b: string, t: string) => [...G.get(t)!.h].filter((c) => !contains(b, c) && !contains(origin, c) && G.get(c)!.parents.length < 2),
  };
  const s = new SignoffStore(join(dir, "d"), () => 1, (c: string) => c, () => null, () => true, (c: string) => contains(origin, c), f);
  const on = <X>(p: string, fn: () => X) => { const was = head; head = p; try { return fn(); } finally { head = was; } };
  const revert = (task: string, of: string[]) => {
    const files = new Set(G.get(head)!.files);
    for (const o of of) files.delete(file.get(o)!);
    head = add([head], files);
    info.set(head, { task, of, name: `R(${of.map((o) => info.get(o)!.name)})` });
    return head;
  };
  const merge = (tip: string) => {
    const a = G.get(head)!, b = G.get(tip)!;
    const common = [...a.h].filter((c) => b.h.has(c)).sort((x, y) => G.get(y)!.h.size - G.get(x)!.h.size)[0];
    const o = G.get(common)!.files;
    head = add([head, tip], new Set([...a.files, ...b.files].filter((x) => (o.has(x) ? a.files.has(x) && b.files.has(x) : true))));
    return head;
  };
  const nm = (c?: string | null) => (c ? (info.get(c)?.name ?? c.slice(0, 6)) : String(c));
  const hist = (tip: string) => G.get(tip)!.h;
  // The truth: what Nil approved, and which of it needs a changes task.
  const ok = new Set<string>();
  const edits = new Map<string, string>();
  let X = base, F = base, inF: string[] = [], main = base;
  const reported = [base];
  s.merged("base", { commit: base, signoff: "none" });
  const post = (t: string) => { try { s.put({ taskId: t, title: t, copy: [{ where: "a", old: "a", new: "b" }] }); } catch {} };
  const undoneIn = (h: Set<string>, c: string) => [...h].some((r) => info.get(r)?.of?.includes(c));
  let closed = false;
  let go: string | null = null;
  const check = (tip: string, what: string) => {
    const h = hist(tip), o = hist(origin);
    const fail = (why: string) => bad.push(`seed ${seed} ${what}: ${why}\n  ${log.join("\n  ")}`);
    for (const c of h) {
      const i = info.get(c);
      if (!i || i.of || o.has(c) || undoneIn(h, c)) continue;
      if (!ok.has(c)) return void fail(`${i.name} goes out unapproved`);
      const e = closed ? undefined : edits.get(c);
      if (e && ![...h].some((x) => info.get(x)?.task === e && !info.get(x)!.of && !undoneIn(h, x))) return void fail(`${i.name} goes out without ${e}`);
    }
  };
  const tasks = ["a", "b", "c"];
  const cov = (t: string): string[] => [...(s.get(t)?.covered ?? [])];
  const say = (x: string, fn: () => unknown): string => {
    let r: string;
    try { r = JSON.stringify(fn()); } catch (e) {
      const err = e as Error;
      if (err.constructor.name !== "ValidationError") throw e;
      r = "refused: " + err.message.replace(/[0-9a-f]{40}/g, (c) => nm(c));
    }
    log.push(`${x} -> ${(r ?? "").slice(0, 230)}`);
    return r ?? "";
  };
  const bring = () => {
    if (f.contains(main, F)) return;
    main = merge(F);
    reported.push(main);
    for (const c of inF) { const i = info.get(c)!; say(`bring ${nm(c)}`, () => (i.of ? s.reverted(i.task, { commit: main }) : s.merged(i.task, { commit: main }))); }
    inF = [];
  };
  const toRevert = (t: string, tip: string) => { const h = hist(tip); return cov(t).filter((c) => h.has(c) && !undoneIn(h, c)); };
  // Merges of an open rejection with no revert: it left the candidate (/left
  // named them), or it is not whole yet.
  const bare = (t: string, tip: string) => { const h = hist(tip); return ((s as any).state.spans ?? []).filter((x: any) => x.taskId === t && x.to === Number.MAX_SAFE_INTEGER).flatMap((x: any) => x.of ?? []).filter((c: string) => h.has(c) && !undoneIn(h, c) && !undoneIn(hist(F), c)); };
  const rejected = (t: string) => { const i = s.get(t); return Boolean(i && signoffState(i) === "rejected"); };
  const mainRevert = (t: string) => {
    const of = [...new Set([...(rejected(t) ? toRevert(t, main) : []), ...bare(t, main)])] as string[];
    if (!of.length) return;
    main = revert(t, of);
    reported.push(main);
    say(`main revert ${nm(main)}`, () => s.reverted(t, { commit: main }));
  };
  const nil = (t: string, d: number) => {
    const i = s.get(t);
    if (!i?.merged) return;
    const c = cov(t);
    if (d < 4) {
      const e = d === 0 ? tasks[(tasks.indexOf(t) + 1) % 3] : undefined;
      if (say(`approve ${t}${e ? " with changes " + e : ""}`, () => (s.approve(t, e), "ok")) === '"ok"') for (const x of c) { ok.add(x); if (e) edits.set(x, e); }
    } else if (d < 6) {
      if (say(`reject ${t}`, () => { s.checkReject(t, { note: "no" }); s.recordReject(t, "no"); return "ok"; }) === '"ok"') for (const x of c) ok.delete(x);
    } else if (say(`undo ${t}`, () => (s.undo(t), "ok")) === '"ok"') for (const x of c) { ok.delete(x); edits.delete(x); }
  };
  const report = (t: string, c: string, what: string) => {
    say(`${what} ${nm(c)}`, () => s.merged(t, { commit: c }));
    if (!s.get(t)?.merged) { post(t); say(`again ${nm(c)}`, () => s.merged(t, { commit: c })); }
  };
  try {
    const turn = 4 + rnd(12);
    for (let step = 0; step < 45 && !bad.length; step++) {
      const t = tasks[rnd(3)];
      if (step === turn && !inF.length) { const o = reported.filter((c) => f.contains(c, origin)); X = F = o[rnd(o.length)]; log.push(`X = ${nm(X)}`); }
      const op = rnd(16);
      if (op < 3) { main = commit(t); reported.push(main); if (rnd(2)) post(t); report(t, main, "main"); }
      else if (op < 5) { const c = on(F, () => commit(t)); F = c; inF.push(c); report(t, c, "late"); }
      else if (op < 8) nil(t, [0, 1, 1, 1, 1, 4, 4, 6][rnd(8)]);
      else if (op === 8) mainRevert(t);
      else if (op === 9 || op === 10) {
        // All at once, or one commit for each.
        const all = [...new Set([...(rejected(t) ? toRevert(t, F) : []), ...bare(t, F)])] as string[];
        const of = rnd(2) && all.length ? [all[rnd(all.length)]] : all;
        if (of.length < all.length) split++;
        if (of.length) { const r = on(F, () => revert(t, of)); F = r; inF.push(r); say(`late revert ${nm(r)}`, () => s.reverted(t, { commit: r })); }
      } else if (op === 11) {
        if (inF.length && !contains(origin, inF.at(-1)!)) {
          const gone = inF.pop()!;
          F = inF.at(-1) ?? X;
          const task = info.get(gone)!.task;
          say(`left ${nm(gone)}`, () => s.left(task, { commit: gone }));
        }
      } else if (op === 12) {
        if (rnd(3) === 0) bring();
        else if (!inF.length) { const o = reported.filter((c) => f.contains(c, origin)); if (o.length) { X = F = o[rnd(o.length)]; log.push(`X = ${nm(X)}`); } }
      } else if (op === 13) {
        if (F !== X && f.contains(F, origin)) {
          const names = [...new Set(inF.map((c) => info.get(c)!.task))];
          // Nil clears the way for most pushes.
          if (rnd(4)) for (const x of tasks) { const i = s.get(x); if (i?.merged && signoffState(i) === "waiting") nil(x, rnd(5) ? 1 : 0); }
          const r = say(`push X=${nm(X)} F=${nm(F)} ${names}`, () => s.pushStart({ commit: X, as: F, carries: names }));
          if (!r.startsWith("refused")) { check(F, "candidate"); cand++; if (inF.some((c) => info.get(c)!.of)) withRevert++; if (X !== base) withMain++; setOrigin(F); say("pushed", () => s.pushed({ commit: X })); X = F; }
        }
      } else if (op === 15) {
        // Main takes a task out on its own: Nil rejected nothing.
        const of = cov(t).filter((c) => !contains(origin, c));
        if (of.length && !rejected(t) && of.every((c) => contains(main, c) && !undoneIn(hist(main), c)) && !inF.some((c) => info.get(c)!.task === t) && !bare(t, main).length) {
          main = revert(t, of);
          reported.push(main);
          // Nil can reject the item before the report comes.
          if (rnd(2)) nil(t, 4);
          if (rejected(t)) race++;
          say(`main's own revert ${nm(main)}`, () => s.reverted(t, { commit: main }));
        }
      } else {
        const c = s.pushCheck(() => false);
        // Nil's Push button: Main takes that point at a later step.
        if (go) {
          const point = go;
          go = null;
          const r = say(`push of the go ${nm(point)}`, () => s.pushStart({ commit: point }));
          if (!r.startsWith("refused")) { check(point, "push go"); goes++; setOrigin(point); s.pushed({ commit: point }); }
        } else if (c.ok && rnd(3) === 0 && f.contains(c.sha!, origin)) { log.push(`push go ${nm(c.sha)}`); go = c.sha; s.recordPushGo(go!); }
        else if (c.ok && f.contains(c.sha!, origin)) { log.push(`push point ${nm(c.sha)}`); s.pushStart({ commit: c.sha }); check(c.sha!, "push point"); pushes++; setOrigin(c.sha!); s.pushed({ commit: c.sha }); }
      }
      // No rejection stays open that could end now.
      const spans = JSON.stringify((s as any).state.spans);
      (s as any).closeSpans();
      if (JSON.stringify((s as any).state.spans) !== spans) bad.push(`seed ${seed} a rejection ends late\n  ${log.join("\n  ")}`);
      const c = s.pushCheck(() => false);
      if (c.sha) check(c.sha, `push.sha ${nm(c.sha)} after`);
    }
    // Every honest history can end: all fixed up, main's tip goes out.
    if (!bad.length) {
      bring();
      for (let k = 0; k < 4; k++) for (const t of tasks) { mainRevert(t); const i = s.get(t); if (i?.merged && signoffState(i) === "waiting") nil(t, 1); }
      closed = true;
      const c = s.pushCheck(() => true);
      const left = s.unpushedList();
      if ((left.length || c.blockers.length) && c.sha !== reported.at(-1)) {
        stuck++;
        if (stuck <= 2) console.log(`STUCK seed ${seed}: ${c.reason} ${JSON.stringify(c.blockers)} left ${left.map((u: { taskId: string }) => u.taskId)}\n  ${log.join("\n  ")}`);
      } else if (c.sha) check(c.sha, "end");
    }
  } catch (e) { bad.push(`seed ${seed} crashed ${(e as Error).stack}\n  ${log.join("\n  ")}`); }
  rmSync(dir, { recursive: true, force: true });
  runs++;
}
console.log(`runs ${runs} candidate pushes ${cand} (with a revert ${withRevert}, split reverts ${split}, own reverts that met a rejection ${race}, X past the start ${withMain}) point pushes ${pushes} pushes of a go ${goes} bad ${bad.length} stuck ${stuck}`);
for (const b of bad.slice(0, 1)) console.log(b);
process.exit(bad.length || stuck ? 1 : 0);
