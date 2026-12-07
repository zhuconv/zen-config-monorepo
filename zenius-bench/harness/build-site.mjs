#!/usr/bin/env node
// Builds site/data.json from data/board.json (the models, the benchmarks and the
// third-party scores, each with its source) and the runs in runs/r*/results.jsonl.
//
//   node harness/build-site.mjs [--runs runs] [--out site/data.json]
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const HERE = dirname(new URL(import.meta.url).pathname);
const BENCH = resolve(HERE, "..");
const argv = process.argv.slice(2);
const arg = (name, fallback) => {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : fallback;
};
const RUNS = resolve(arg("--runs", join(BENCH, "runs")));
const OUT = resolve(arg("--out", join(BENCH, "site", "data.json")));
// Inputs the repo deliberately does not carry: the answer keys, so the tasks cannot be
// memorised from it, and the zenius checkout the easy split's tasks come from. Without them
// a build would quietly score fewer tasks, so it stops instead.
const LOCAL_ONLY = ["zenius/tests/live/tasks.mjs", "zenius/tests/live/keys-2026-11-21-r2.json", "tasks/keys-hard.json"].map((p) => join(BENCH, p));
const missing = LOCAL_ONLY.filter((p) => !existsSync(p));
if (missing.length) {
  console.error(`cannot build: ${missing.map((p) => relative(BENCH, p)).join(", ")} ${missing.length === 1 ? "is" : "are"} kept out of the repo, so the scores here would not be the published ones. site/data.json as committed is the published build.`);
  process.exit(2);
}
const { TASKS } = await import(pathToFileURL(join(BENCH, "zenius", "tests", "live", "tasks.mjs")).href);

const board = JSON.parse(readFileSync(join(BENCH, "data", "board.json"), "utf8"));

// ---------------------------------------------------------------------------
// The third-party columns, read live from their sources at every build. A source
// that can't be read leaves board.json's last value in place, marked as such.
const UA = { headers: { "user-agent": "Mozilla/5.0 (zenius-bench board builder)" } };
const text = async (url) => {
  const res = await fetch(url, { ...UA, signal: AbortSignal.timeout(45_000) });
  if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
  return res.text();
};
const unescapeHtml = (s) => s.replace(/&quot;/g, '"').replace(/&#x27;|&#39;/g, "'").replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">");

/** LiveBench: the newest release named in the site's bundle, and that release's table. */
async function liveBench() {
  const index = await text("https://livebench.ai/");
  const js = /src="\.?\/?(static\/js\/main\.[0-9a-f]+\.js)"/.exec(index)?.[1];
  if (!js) throw new Error("livebench.ai: no main bundle in the page");
  const bundle = await text(`https://livebench.ai/${js}`);
  const releases = JSON.parse(/[,;\s(]Yt=(\[[^\]]*\])/.exec(bundle)?.[1] ?? "[]");
  const release = releases.at(-1);
  if (!release) throw new Error("livebench.ai: no 2.0 release list in the bundle");
  const csv = await text(`https://livebench.ai/data/${release}/table.csv`);
  const [head, ...lines] = csv.trim().split("\n");
  const cols = head.split(",");
  const rows = lines.map((l) => Object.fromEntries(l.split(",").map((v, i) => [cols[i], v])));
  const display = (id) => {
    const m = new RegExp(`["']?${id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}["']?:\\{[^{}]*?displayName:"([^"]+)"`).exec(bundle);
    return m ? m[1] : id;
  };
  const scored = rows.filter((r) => r.browser !== "" && !Number.isNaN(Number(r.browser)));
  const best = scored.reduce((a, r) => (Number(r.browser) > Number(a.browser) ? r : a), scored[0]);
  return {
    release: `${release.slice(0, 4)}-${release.slice(4, 6)}-${release.slice(6, 8)}`,
    url: `https://livebench.ai/data/${release}/table.csv`,
    browser: (id) => {
      const r = rows.find((x) => x.model === id);
      return r && r.browser !== "" ? Number(r.browser) : null;
    },
    best: { value: Number(best.browser), label: display(best.model) },
  };
}

/** Artificial Analysis: a model page's own "AutomationBench-AA (57.9%)" line. */
async function aaScore(slug) {
  const page = unescapeHtml((await text(`https://artificialanalysis.ai/models/${slug}`)).replace(/<[^>]+>/g, " "));
  const m = /AutomationBench-AA \((\d+(?:\.\d+)?)%\)/.exec(page);
  return m ? Number(m[1]) : null;
}

/** Artificial Analysis: the top AutomationBench-AA score on its evaluation page, with the model's name. */
async function aaBest() {
  const page = unescapeHtml(await text("https://artificialanalysis.ai/evaluations/automationbench-aa")).replace(/\\"/g, '"');
  let best = null;
  for (const m of page.matchAll(/"automationBenchPartialScore":([0-9.]+)/g)) {
    const v = Number(m[1]);
    if (best && v <= best.value / 100) continue;
    const seg = page.slice(Math.max(0, m.index - 3000), m.index);
    const names = [...seg.matchAll(/"name":"([^"]{2,90}\([^"]+\))"/g)];
    best = { value: Math.round(v * 1000) / 10, label: names.length ? names.at(-1)[1] : "?" };
  }
  if (!best) throw new Error("artificialanalysis.ai: no AutomationBench-AA scores on the page");
  return best;
}

const fetchedAt = new Date().toISOString();
const benchById = Object.fromEntries(board.benchmarks.map((b) => [b.id, b]));
try {
  const lb = await liveBench();
  benchById.lb.frontier = { ...benchById.lb.frontier, value: lb.best.value, label: lb.best.label, note: `Top Browser Use score in LiveBench's release of ${lb.release}.` };
  benchById.lb.asOf = `LiveBench release ${lb.release}, read ${fetchedAt.slice(0, 16).replace("T", " ")} UTC`;
  benchById.lb.release = lb.release;
  benchById.lb.sources = (benchById.lb.sources ?? []).map((s) => (s.label === "Data" ? { ...s, url: lb.url } : s));
  for (const m of board.models.filter((x) => x.livebenchId)) {
    const v = lb.browser(m.livebenchId);
    m.scores.lb = v === null ? { value: null, status: "not listed", note: `Not in LiveBench's release of ${lb.release} yet.`, url: lb.url } : { value: v, note: `LiveBench release ${lb.release}`, url: lb.url };
  }
  console.log(`LiveBench ${lb.release}: best ${lb.best.label} ${lb.best.value}; ${board.models.map((m) => `${m.name} ${m.scores.lb?.value ?? "—"}`).join(", ")}`);
} catch (e) {
  benchById.lb.asOf = `${benchById.lb.asOf ?? ""} (live read failed at ${fetchedAt.slice(0, 16)} UTC; last known values shown)`;
  benchById.lb.stale = true;
  console.warn(`LiveBench not read: ${e.message}`);
}
try {
  const best = await aaBest();
  benchById.aa.frontier = { ...benchById.aa.frontier, value: best.value, label: best.label, note: "Top of the board." };
  for (const m of board.models.filter((x) => x.aaSlug)) {
    const url = `https://artificialanalysis.ai/models/${m.aaSlug}`;
    const v = await aaScore(m.aaSlug);
    if (v !== null) m.scores.aa = { ...m.scores.aa, value: v, url };
    else if (!m.scores.aa) m.scores.aa = { value: null, status: "not listed", note: "No AutomationBench-AA score on its model page.", url };
  }
  benchById.aa.asOf = `Read ${fetchedAt.slice(0, 16).replace("T", " ")} UTC`;
  console.log(`AA: best ${best.label} ${best.value}; ${board.models.map((m) => `${m.name} ${m.scores.aa?.value ?? "—"}`).join(", ")}`);
} catch (e) {
  benchById.aa.asOf = `${benchById.aa.asOf ?? ""} (live read failed at ${fetchedAt.slice(0, 16)} UTC; last known values shown)`;
  benchById.aa.stale = true;
  console.warn(`Artificial Analysis not read: ${e.message}`);
}
/** Every run record in runs/<prefix><round>/results.jsonl. */
function loadResults(prefix) {
  const out = [];
  if (!existsSync(RUNS)) return out;
  for (const dir of readdirSync(RUNS).filter((d) => new RegExp(`^${prefix}\\d+$`).test(d)).sort()) {
    const file = join(RUNS, dir, "results.jsonl");
    if (!existsSync(file)) continue;
    for (const line of readFileSync(file, "utf8").split("\n").filter(Boolean)) {
      try {
        out.push(JSON.parse(line));
      } catch {
        // a torn line from an interrupted run
      }
    }
  }
  return out;
}

const mean = (xs) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null);
const median = (xs) => {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  return s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2;
};
const round1 = (x) => (x === null ? null : Math.round(x * 10) / 10);

/**
 * One of our own task sets, scored for every model: the latest run of each (task, round)
 * counts, a task without an answer key is left out (and the page says why), and grading
 * fixes made after the runs apply to every model alike.
 */
function scoreSet({ tasksById, keys, results, rounds, regrades = [], models = board.models }) {
  const ids = Object.keys(tasksById);
  const keyed = ids.filter((id) => !(tasksById[id].rubric.some((i) => i.type === "fixed") && (!keys[id] || "pending" in keys[id])));
  const expected = keyed.length * rounds;
  for (const r of results) {
    // A rejudged item's new verdicts are already in the run files; only its note is shown.
    for (const g of regrades.filter((x) => x.task === r.task && !x.rejudged)) {
      const item = r.items?.find((i) => i.id === g.item);
      const def = tasksById[r.task]?.rubric.find((i) => i.id === g.item);
      if (!item || item.pass !== false) continue;
      // useLog: a trajectory check moved to the tool log passes on the log's verdict, stored with each run.
      const passes = g.useLog ? item.byLog === true : Boolean(def?.check?.(String(r.answer ?? ""), { ...keys[r.task], ...g.key }));
      if (passes) {
        Object.assign(item, { pass: true, regraded: true });
        r.success = r.items.every((i) => i.pass === true);
        r.rubricAverage = r.items.filter((i) => i.pass === true).length / r.items.length;
      }
    }
  }
  const tasks = ids.map((id) => ({
    id,
    title: tasksById[id].title,
    items: tasksById[id].rubric.map((i) => ({ id: i.id, text: i.text })),
    ...(keyed.includes(id) ? {} : { skipped: keys[id]?.pending ? "its site was down when the answer keys were recorded." : "it has no answer key yet." }),
  }));
  const scores = {};
  for (const model of models) {
    const latest = new Map();
    for (const r of results.filter((x) => x.model === model.id && !x.harnessError && keyed.includes(x.task))) latest.set(`${r.task}/${r.round}`, r);
    const runs = [...latest.values()];
    const full = runs.filter((r) => r.success).length;
    const perTask = {};
    for (const r of runs.sort((a, b) => a.round - b.round)) {
      (perTask[r.task] ??= []).push({
        round: r.round,
        success: r.success,
        passed: r.items.filter((i) => i.pass === true).length,
        items: r.items.length,
        failed: r.items.filter((i) => i.pass === false).map((i) => i.id),
        regraded: r.items.filter((i) => i.regraded).map((i) => i.id),
        turns: r.turns,
        wallS: Math.round(r.wallMs / 1000),
        stop: r.stopReason,
      });
    }
    scores[model.id] = !runs.length
      ? { value: null, status: "not run", expected, runs: 0, full: 0, complete: false }
      : {
          value: round1((100 * full) / runs.length),
          full,
          runs: runs.length,
          expected,
          complete: runs.length >= expected,
          rounds: [...new Set(runs.map((r) => r.round))].sort(),
          rubricAverage: round1(100 * mean(runs.map((r) => r.rubricAverage))),
          meanTurns: round1(mean(runs.map((r) => r.turns))),
          medianWallS: Math.round(median(runs.map((r) => r.wallMs / 1000))),
          costPollen: Math.round(runs.reduce((a, r) => a + (r.costPollen ?? 0), 0) * 1000) / 1000,
          unjudged: runs.filter((r) => r.items.some((i) => i.pass === null)).length,
          settings: runs[0].settings,
          firstRun: runs.map((r) => r.at).sort()[0],
          lastRun: runs.map((r) => r.at).sort().at(-1),
          perTask,
        };
  }
  return { tasks, scores, regrades: regrades.map(({ task, item, note }) => ({ task, item, note })) };
}

// Rubric C's live tasks, from the zenius checkout, in runs/r1, runs/r2.
const KEYS = JSON.parse(readFileSync(join(BENCH, "zenius", "tests", "live", "keys-2026-11-21-r2.json"), "utf8"));
const sets = {
  zlive: scoreSet({
    tasksById: TASKS,
    keys: KEYS,
    results: loadResults("r"),
    rounds: board.plannedRounds ?? 2,
    regrades: [
      {
        task: "T4",
        item: "count",
        key: { count: "63" },
        note: "T4 asks for papers submitted in 2024, and arXiv's form has two submission dates: the latest version's (its default, 47 results, the recorded key) and the original's (63). The prompt doesn't say which, so both counts pass.",
      },
    ],
  }),
};
// The hard split, from this repo's tasks/hard.mjs and its keys, in runs/h1, runs/h2 for the
// candidates and runs/oh1, runs/oh2 for the Claude reference, which ran the same tasks and tools.
const zenBench = board.benchmarks.find((b) => b.id === "zen");
const hardMeta = zenBench?.splits?.find((s) => s.id === "zhard");
/** The hard split at another reasoning effort, kept per model for its row's detail panel. */
const efforts = {};
if (hardMeta && existsSync(join(BENCH, "tasks", "hard.mjs"))) {
  const hard = await import(pathToFileURL(join(BENCH, "tasks", "hard.mjs")).href);
  const hardKeys = JSON.parse(readFileSync(join(BENCH, "tasks", "keys-hard.json"), "utf8"));
  const rounds = zenBench.rounds ?? board.plannedRounds ?? 2;
  const score = (results, models) => scoreSet({ tasksById: hard.TASKS, keys: hardKeys, results, rounds, regrades: hard.REGRADES ?? [], ...(models ? { models } : {}) });
  sets.zhard = score(loadResults("h"));
  const ref = score(loadResults("oh")).scores;
  for (const m of board.models) if (!sets.zhard.scores[m.id]?.runs && ref[m.id]?.runs) sets.zhard.scores[m.id] = ref[m.id];
  // runs/hh1, runs/hh2: the candidates at high effort on this split only. One row a model, so these
  // numbers live in the row's detail panel instead of rows of their own.
  const high = loadResults("hh");
  if (high.length) {
    const hs = score(high).scores;
    for (const m of board.models) if (hs[m.id]?.runs) (efforts[m.id] ??= {}).high = { zhard: hs[m.id] };
  }
}
for (const model of board.models) {
  for (const [id, set] of Object.entries(sets)) if (set.scores[model.id]) model.scores[id] = set.scores[model.id];
  // Our own benchmark is one value over two splits: runs fully solved, out of runs made.
  if (!zenBench) continue;
  const parts = zenBench.splits.map((s) => [s.id, model.scores[s.id]]).filter(([, v]) => v);
  const ran = parts.filter(([, v]) => v.runs > 0);
  const sum = (f) => ran.reduce((a, [, v]) => a + f(v), 0);
  const expected = parts.reduce((a, [, v]) => a + (v.expected ?? 0), 0);
  const splits = Object.fromEntries(parts);
  const effort = ran.map(([, v]) => v.settings?.effort).find(Boolean);
  if (effort) model.effort = effort;
  if (efforts[model.id]) model.efforts = efforts[model.id];
  model.scores.zen = ran.length
    ? { value: round1((100 * sum((v) => v.full)) / sum((v) => v.runs)), full: sum((v) => v.full), runs: sum((v) => v.runs), expected, complete: sum((v) => v.runs) >= expected, coverage: ran.map(([id]) => id), splits }
    : { value: null, status: "not run", runs: 0, full: 0, expected, complete: false, coverage: [], splits };
  for (const [id] of parts) delete model.scores[id];
}
board.benchmarks = board.benchmarks.filter((b) => !b.own || b.splits?.some((s) => sets[s.id]));

const data = {
  ...board,
  sets: Object.fromEntries(Object.entries(sets).map(([id, set]) => [id, { tasks: set.tasks, regrades: set.regrades }])),
  built: new Date().toISOString(),
};
writeFileSync(OUT, JSON.stringify(data, null, 1) + "\n");
const col = (m, id) => `${m.scores[id]?.value ?? "—"}`;
console.log(`wrote ${OUT}\n${board.models.map((m) => `  ${m.name.padEnd(16)} zen ${col(m, "zen").padStart(5)} (${m.scores.zen?.runs ?? 0} runs${m.scores.zen?.coverage?.length === 1 ? `, ${m.scores.zen.coverage[0]} only` : ""})  aa ${col(m, "aa").padStart(5)}  lb ${col(m, "lb").padStart(5)}${m.efforts ? `  [+${Object.keys(m.efforts).join(",")} effort]` : ""}`).join("\n")}`);
