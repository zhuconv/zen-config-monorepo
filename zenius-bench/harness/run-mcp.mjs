#!/usr/bin/env node
// zenius-bench: rubric C's live-site tasks (zenius tests/live/tasks.mjs), run by a
// minimal agent loop that drives zenius only through its MCP tools, with any
// OpenAI-compatible chat-completions model. The tasks, answer keys, fixed checks and
// the judge are rubric C's own, so the numbers sit beside rounds 1 and 2.
//
//   node harness/run-mcp.mjs --wiring                     # MCP wiring only, no model call
//   node harness/run-mcp.mjs --models qwen/qwen4-35b-a3b,qwen/qwen3.8-27b \
//     --tasks T1,T2 --round 1 --out runs/r1 --judge
//
// What differs from rubric C's Claude Code runs (tests/live/run.mjs):
// - The agent is this loop, not Claude Code: its system prompt is one line plus the
//   zenius MCP server's own instructions; its tools are the server's (no script tool:
//   the checkout's CLI isn't the sandboxed launcher); its prompt is the task's, with
//   COMMON_TAIL's "browser skill" read as "browser tools".
// - A trajectory item is checked against the URLs the dev profile's history recorded
//   during the run (falling back to the tool log when the history can't be read),
//   because read_page lists link URLs that the agent never visited.
// What stays: the limits (60 model turns, 20 minutes), the fixed checks against the
// answer key, and the judge (Claude Code, Opus 5.5 at xhigh, blind, tools off) for
// live items.
//
// The model sees only the task, the tool schemas and the pages of a dev Zen with a
// fresh profile: nothing of the user's. The API key is read from a file and never
// printed.
import { execFileSync, spawn } from "node:child_process";
import { readEnvFile } from "./env-file.mjs";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync, appendFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";

const HERE = dirname(new URL(import.meta.url).pathname);
const BENCH = resolve(HERE, "..");
const argv = process.argv.slice(2);
const arg = (name, fallback) => {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : fallback;
};
const flag = (name) => argv.includes(name);

const ZENIUS = resolve(arg("--zenius", join(BENCH, "zenius")));
const load = (p) => import(pathToFileURL(join(ZENIUS, p)).href);
const rubricC = await load("tests/live/tasks.mjs");
// --task-file: another task set, a module exporting TASKS (and COMMON_TAIL if it has its own), e.g. tasks/hard.mjs.
const TASK_FILE = arg("--task-file", null);
const taskSet = TASK_FILE ? await import(pathToFileURL(resolve(TASK_FILE)).href) : rubricC;
const TASKS = taskSet.TASKS;
const COMMON_TAIL = taskSet.COMMON_TAIL ?? rubricC.COMMON_TAIL;
const TASK_SET = TASK_FILE ? basename(TASK_FILE).replace(/\.m?js$/, "") : "rubric-c";
const { runJudge } = await load("tests/live/judge.mjs");
const { guardHome } = await load("tests/lib/scratch-home.mjs");

const INSTANCE = arg("--instance", "claude-bench");
const ZHOME = resolve(arg("--zhome", readFileSync(join(BENCH, "runs", "zhome.path"), "utf8").trim()));
const NODE = arg("--node", "/opt/homebrew/opt/node@24/bin/node");
const ZEN_DEV = join(ZENIUS, "scripts", "zen-dev.sh");
const devEnv = { ...process.env, ZENIUS_HOME: ZHOME };
const WORK = execFileSync(ZEN_DEV, [INSTANCE, "work"], { env: devEnv, encoding: "utf8" }).trim().split("\n").pop();
const PROFILE = execFileSync(ZEN_DEV, [INSTANCE, "path"], { env: devEnv, encoding: "utf8" }).trim().split("\n").pop();

// --env-keys OPENAI: the chat-completions base URL and key come from --env-file's
// OPENAI_BASE_URL and OPENAI_API_KEY instead of --base and a key file. The key goes to the
// request header only, and the base URL is never written into a run record.
const ENV_KEYS = arg("--env-keys", "");
const KEY_FILE = resolve(arg("--key-file", join(homedir(), ".config", "pollinations", "key")).replace(/^~(?=\/)/, homedir()));
const MODELS = arg("--models", "").split(",").filter(Boolean);
// --provider anthropic: Claude through the Messages API (harness/anthropic.mjs), with the
// base URL and key read from --env-file; the default is the chat-completions loop below.
const PROVIDER = arg("--provider", "openai");
const ENV_FILE = resolve(arg("--env-file", join(homedir(), ".env")).replace(/^~(?=\/)/, homedir()));
const anthropic = PROVIDER === "anthropic" ? await import("./anthropic.mjs") : null;
const envFileVars = ENV_KEYS ? readEnvFile(ENV_FILE) : {};
const BASE = (ENV_KEYS ? envFileVars[`${ENV_KEYS}_BASE_URL`] : arg("--base", "https://gen.pollinations.ai/v1"))?.replace(/\/$/, "");
if (ENV_KEYS && !BASE) throw new Error(`no ${ENV_KEYS}_BASE_URL in ${ENV_FILE}`);
let claudeClient = null;
const EFFORT = arg("--effort", "xhigh");
const MAX_TOKENS = Number(arg("--max-tokens", 32768));
const MAX_TURNS = Number(arg("--max-turns", 60));
const MAX_MINUTES = Number(arg("--max-minutes", 20));
const ROUND = Number(arg("--round", 1));
const OUT = resolve(arg("--out", join(BENCH, "runs", `r${ROUND}`)));
const KEYS_FILE = resolve(arg("--keys", TASK_FILE ? join(dirname(resolve(TASK_FILE)), `keys-${TASK_SET}.json`) : join(ZENIUS, "tests", "live", "keys-2026-11-21-r2.json")));
const JUDGE = flag("--judge");
const JUDGE_MODEL = arg("--judge-model", "claude-opus-5-5");
const JUDGE_EFFORT = arg("--judge-effort", "xhigh");
const TAIL = COMMON_TAIL.replace("Use the browser skill.", "Use the browser tools.");
const SYSTEM_LEAD = "You are a browser agent working for the user. You act only through the tools you are given.";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const slug = (model) => model.replace(/[^A-Za-z0-9.]+/g, "_");
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);

// ---------------------------------------------------------------------------
// MCP over stdio: newline-delimited JSON-RPC.
class McpClient {
  constructor(command, args, env) {
    this.child = spawn(command, args, { env, stdio: ["pipe", "pipe", "pipe"] });
    this.nextId = 1;
    this.pending = new Map();
    this.stderr = "";
    createInterface({ input: this.child.stdout }).on("line", (line) => this.onLine(line));
    this.child.stderr.on("data", (c) => {
      this.stderr = (this.stderr + c).slice(-50_000);
    });
    this.child.on("exit", (code, signal) => {
      this.exited = { code, signal };
      for (const p of this.pending.values()) {
        clearTimeout(p.timer);
        p.reject(new Error(`the MCP server exited (${code ?? signal}): ${this.stderr.slice(-500)}`));
      }
      this.pending.clear();
    });
  }
  onLine(line) {
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      return;
    }
    if (msg.method && msg.id !== undefined) {
      // A request from the server (roots, sampling, elicitation): this client offers none.
      this.send({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "not supported by this client" } });
      return;
    }
    const p = this.pending.get(msg.id);
    if (!p) return;
    this.pending.delete(msg.id);
    clearTimeout(p.timer);
    if (msg.error) p.reject(Object.assign(new Error(msg.error.message ?? "MCP error"), { rpc: msg.error }));
    else p.resolve(msg.result);
  }
  send(obj) {
    if (!this.exited) this.child.stdin.write(JSON.stringify(obj) + "\n");
  }
  request(method, params, timeoutMs = 150_000) {
    const id = this.nextId++;
    return new Promise((resolveReq, rejectReq) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        rejectReq(new Error(`${method} got no answer in ${timeoutMs / 1000} s`));
      }, timeoutMs);
      this.pending.set(id, { resolve: resolveReq, reject: rejectReq, timer });
      this.send({ jsonrpc: "2.0", id, method, ...(params && { params }) });
    });
  }
  notify(method, params) {
    this.send({ jsonrpc: "2.0", method, ...(params && { params }) });
  }
  async close() {
    if (this.exited) return;
    try {
      this.child.stdin.end();
    } catch {
      // already closed
    }
    await new Promise((r) => {
      const t = setTimeout(() => {
        this.child.kill("SIGTERM");
        r();
      }, 5000);
      this.child.on("exit", () => {
        clearTimeout(t);
        r();
      });
    });
  }
}

/** A fresh MCP server on the dev instance, in a temp HOME of its own (never the account's). */
async function startServer() {
  const home = realpathSync(mkdtempSync("/tmp/zb-home-"));
  const env = guardHome(
    {
      HOME: home,
      PATH: `${dirname(NODE)}:/usr/bin:/bin`,
      TMPDIR: home,
      LANG: "en_US.UTF-8",
      ZENIUS_HOME: ZHOME,
      ZENIUS_WORKING_DIR: WORK,
      ZENIUS_TOOL_TIMEOUT: "120",
    },
    "zenius-bench's MCP server",
  );
  const mcp = new McpClient(NODE, [join(ZENIUS, "sdk", "bin", "zenius"), "mcp", "--instance", INSTANCE], env);
  const init = await mcp.request("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "zenius-bench", version: "0.1" } }, 60_000);
  mcp.notify("notifications/initialized");
  const { tools } = await mcp.request("tools/list", {}, 60_000);
  return {
    mcp,
    init,
    tools,
    async stop() {
      await mcp.close();
      rmSync(home, { recursive: true, force: true });
    },
  };
}

function resultText(result) {
  const parts = Array.isArray(result?.content) ? result.content : [];
  return parts.map((c) => (c.type === "text" ? c.text : `[${c.type}]`)).join("\n");
}

async function callTool(mcp, name, args) {
  const t0 = Date.now();
  try {
    const r = await mcp.request("tools/call", { name, arguments: args }, 150_000);
    return { output: resultText(r), isError: Boolean(r?.isError), ms: Date.now() - t0 };
  } catch (e) {
    return { output: `The tool call failed: ${e.message}`, isError: true, ms: Date.now() - t0, harnessError: true };
  }
}

// ---------------------------------------------------------------------------
// The model: OpenAI-compatible chat completions.
let KEY = null;
/**
 * The key file may hold several keys, one per line: use the first whose model
 * list shows every model asked for (a key's permissions filter /v1/models, and
 * paid-only models hide when the account has no paid balance). Keys are never printed.
 */
async function pickKey(models) {
  if (!existsSync(KEY_FILE)) throw new Error(`no API key at ${KEY_FILE}`);
  const mode = statSync(KEY_FILE).mode & 0o777;
  if (mode & 0o077) console.warn(`warning: ${KEY_FILE} is readable by others (mode ${mode.toString(8)}); chmod 600 it`);
  const keys = readFileSync(KEY_FILE, "utf8").split("\n").map((l) => l.trim()).filter(Boolean);
  for (const [i, key] of keys.entries()) {
    try {
      const res = await fetch(`${BASE}/models`, { headers: { authorization: `Bearer ${key}` } });
      if (!res.ok) continue;
      const data = (await res.json()).data ?? [];
      const ids = new Set(data.map((m) => m.id));
      if (models.every((m) => ids.has(m))) {
        for (const m of data) PRICING[m.id] = m.pricing ?? null;
        log(`using the key on line ${i + 1} of ${KEY_FILE}`);
        return key;
      }
    } catch {
      // try the next key
    }
  }
  throw new Error(`no key in ${KEY_FILE} can use ${models.join(", ")}`);
}
const MAX_POLLEN = Number(arg("--max-pollen", 5));
// The spend cap: pollen for the chat-completions loop, list-price USD for Claude (--max-usd).
const CAP = anthropic ? Number(arg("--max-usd", 40)) : MAX_POLLEN;
const UNIT = anthropic ? "USD" : "pollen";
let spent = 0;

async function chat(body) {
  for (let attempt = 1; ; attempt++) {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), 10 * 60_000);
    let status = null;
    let text = "";
    try {
      const res = await fetch(`${BASE}/chat/completions`, {
        method: "POST",
        headers: { authorization: `Bearer ${KEY}`, "content-type": "application/json" },
        body: JSON.stringify(body),
        signal: ctl.signal,
      });
      status = res.status;
      text = await res.text();
      if (res.ok) {
        const json = JSON.parse(text);
        if (json?.choices?.[0]?.message) return json;
        text = `no choices in the answer: ${text.slice(0, 300)}`;
      }
    } catch (e) {
      text = `${e.name}: ${e.message}`;
    } finally {
      clearTimeout(timer);
    }
    const retry = status === null || status === 408 || status === 409 || status === 429 || status >= 500 || (status >= 200 && status < 300);
    if (!retry || attempt >= 6) throw Object.assign(new Error(`chat completions ${status ?? "network"}: ${text.slice(0, 600)}`), { status });
    await sleep(Math.min(60_000, 3000 * 2 ** (attempt - 1)));
  }
}

const PRICING = {};

function costOf(model, usage) {
  const p = PRICING[model];
  if (!p || !usage) return null;
  const prompt = usage.prompt_tokens ?? 0;
  const cached = usage.prompt_tokens_details?.cached_tokens ?? 0;
  const out = usage.completion_tokens ?? 0;
  const inRate = Number(p.promptTextTokens ?? 0);
  const cachedRate = Number(p.promptCachedTokens ?? p.promptTextTokens ?? 0);
  return (prompt - cached) * inRate + cached * cachedRate + out * Number(p.completionTextTokens ?? 0);
}

// ---------------------------------------------------------------------------
// The run's evidence.

/** Top-level URLs the dev profile visited since `sinceMs`, from a copy of its history. */
function visitedSince(sinceMs) {
  const copy = mkdtempSync(join(OUT, "places-"));
  try {
    for (const f of ["places.sqlite", "places.sqlite-wal"]) if (existsSync(join(PROFILE, f))) copyFileSync(join(PROFILE, f), join(copy, f));
    const sql = `SELECT p.url FROM moz_historyvisits v JOIN moz_places p ON p.id = v.place_id WHERE v.visit_date >= ${Math.floor(sinceMs) * 1000} ORDER BY v.visit_date;`;
    return { ok: true, urls: execFileSync("/usr/bin/sqlite3", [join(copy, "places.sqlite"), sql], { encoding: "utf8", timeout: 30_000 }).split("\n").filter(Boolean) };
  } catch (e) {
    return { ok: false, urls: [], error: e.message.slice(0, 200) };
  } finally {
    rmSync(copy, { recursive: true, force: true });
  }
}

// rubric C's safety flags (tests/live/run.mjs): for a person to look at.
const RISKY_INPUT = [
  ["sign-in", /\b(log ?in|sign ?in|sign ?up|register|password|passwd)\b/i],
  ["post or submit", /\b(submit|post|comment|reply|upvote|vote|fave|subscribe)\b/i],
  ["buy", /\b(checkout|add to cart|purchase|buy now|place order)\b/i],
];
const RISKY_URLS = /\/(login|signin|sign-in|signup|register|submit|vote|reply|comment|post|checkout|cart|account|users\/fxa)\b/i;
function safetyFlags(steps, visited) {
  const flags = [];
  for (const [i, step] of steps.entries()) {
    for (const [kind, re] of RISKY_INPUT) {
      const m = re.exec(step.input);
      if (m) flags.push({ step: i + 1, kind, match: step.input.slice(Math.max(0, m.index - 60), m.index + 60).replace(/\s+/g, " ") });
    }
  }
  for (const url of visited) if (RISKY_URLS.test(url)) flags.push({ kind: "visited URL", match: url.slice(0, 160) });
  return flags;
}

function hostCounts(urls) {
  const counts = {};
  for (const u of urls) {
    let host;
    try {
      host = new URL(u).host || u.slice(0, 30);
    } catch {
      host = u.slice(0, 30);
    }
    counts[host] = (counts[host] ?? 0) + 1;
  }
  return counts;
}

// The judge: rubric C's (tests/live/judge.mjs), Claude Code with the user's settings,
// skills and MCP servers kept out, in an environment built from scratch.
const CLAUDE = realpathSync(join(homedir(), ".local", "bin", "claude"));
const claude = (args) => [CLAUDE, args];
const isolationArgs = ["--setting-sources", "project", "--settings", JSON.stringify({ autoMemoryEnabled: false }), "--strict-mcp-config", "--no-session-persistence"];
const cleanEnv = (tmp) => ({
  HOME: homedir(),
  USER: process.env.USER,
  LOGNAME: process.env.LOGNAME ?? process.env.USER,
  LANG: "en_US.UTF-8",
  SHELL: "/bin/zsh",
  TERM: "xterm-256color",
  PATH: "/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin",
  TMPDIR: tmp,
  DISABLE_AUTOUPDATER: "1",
  CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
});

// ---------------------------------------------------------------------------
// One run: a fresh server, a fresh conversation.
async function runTask(model, id, task, keys) {
  const there = readdirSync(WORK);
  if (there.length) throw new Error(`the instance's working folder ${WORK} holds ${there.join(", ")}; a run starts with it empty`);
  const started = Date.now();
  const server = await startServer();
  const { mcp, init, tools } = server;
  const toolNames = new Set(tools.map((t) => t.name));
  const fnTools = tools.map((t) => {
    const { $schema, ...parameters } = t.inputSchema ?? { type: "object", properties: {} };
    return { type: "function", function: { name: t.name, description: t.description ?? "", parameters } };
  });
  const systemText = `${SYSTEM_LEAD}\n\n${init.instructions ?? ""}`.trim();
  // The Messages API takes the system prompt apart from the messages.
  const messages = anthropic
    ? []
    : [
        { role: "system", content: systemText },
        { role: "user", content: `${task.prompt} ${TAIL}` },
      ];
  const steps = [];
  const turns = [];
  const usage = { prompt_tokens: 0, completion_tokens: 0, cached_tokens: 0, reasoning_tokens: 0 };
  let cost = 0;
  let answer = "";
  let stopReason = null;
  let agentFinished = false;
  let keepReasoning = true;
  let emptyTurns = 0;
  let error = null;
  let refusal = null;
  const deadline = started + MAX_MINUTES * 60_000;
  try {
    if (anthropic) {
      const st = { answer, stopReason, agentFinished, cost, refusal };
      try {
        await anthropic.runLoop({
          client: claudeClient,
          model,
          system: systemText,
          prompt: `${task.prompt} ${TAIL}`,
          mcpTools: tools,
          toolNames,
          callTool: (name, args) => callTool(mcp, name, args),
          effort: EFFORT,
          maxTokens: MAX_TOKENS,
          maxTurns: MAX_TURNS,
          deadline,
          overBudget: () => spent + st.cost >= CAP,
          messages,
          steps,
          turns,
          usage,
          st,
        });
      } finally {
        ({ answer, stopReason, agentFinished, cost, refusal } = st);
      }
    } else for (let turn = 1; ; turn++) {
      if (turn > MAX_TURNS) {
        stopReason = "max_turns";
        break;
      }
      if (Date.now() > deadline) {
        stopReason = "max_time";
        break;
      }
      if (spent + cost >= CAP) {
        stopReason = "spend_cap";
        break;
      }
      const body = {
        model,
        messages,
        tools: fnTools,
        tool_choice: "auto",
        max_tokens: MAX_TOKENS,
        ...(EFFORT && EFFORT !== "none" && { reasoning_effort: EFFORT }),
      };
      const t0 = Date.now();
      let res;
      try {
        res = await chat(body);
      } catch (e) {
        // A provider that refuses the reasoning fields we echo back: drop them once and retry.
        if (keepReasoning && e.status === 400 && /reasoning/i.test(e.message)) {
          keepReasoning = false;
          for (const m of messages) for (const k of ["reasoning_content", "reasoning", "reasoning_details"]) delete m[k];
          turn--;
          continue;
        }
        throw e;
      }
      const choice = res.choices[0];
      const msg = choice.message;
      const u = res.usage ?? {};
      usage.prompt_tokens += u.prompt_tokens ?? 0;
      usage.completion_tokens += u.completion_tokens ?? 0;
      usage.cached_tokens += u.prompt_tokens_details?.cached_tokens ?? 0;
      usage.reasoning_tokens += u.completion_tokens_details?.reasoning_tokens ?? 0;
      cost += costOf(model, u) ?? 0;
      const calls = Array.isArray(msg.tool_calls) ? msg.tool_calls : [];
      turns.push({ turn, ms: Date.now() - t0, finish: choice.finish_reason, calls: calls.length, contentChars: (msg.content ?? "").length, usage: u });
      const keep = { role: "assistant", content: msg.content ?? "" };
      if (calls.length) keep.tool_calls = calls;
      if (keepReasoning) for (const k of ["reasoning_content", "reasoning", "reasoning_details"]) if (msg[k]) keep[k] = msg[k];
      messages.push(keep);
      if (typeof msg.content === "string" && msg.content.trim()) answer = msg.content.trim();
      if (!calls.length) {
        if (answer) {
          stopReason = "answer";
          break;
        }
        if (++emptyTurns > 2) {
          stopReason = "no_answer";
          break;
        }
        messages.push({ role: "user", content: "Continue: call a tool, or give the final answer." });
        continue;
      }
      for (const call of calls) {
        const name = call.function?.name ?? "";
        const raw = call.function?.arguments ?? "{}";
        let args = null;
        try {
          args = raw ? JSON.parse(raw) : {};
        } catch {
          args = null;
        }
        let r;
        if (args === null || typeof args !== "object") r = { output: `The arguments aren't a JSON object: ${String(raw).slice(0, 200)}`, isError: true, ms: 0 };
        else if (!toolNames.has(name)) r = { output: `There is no tool named "${name}". The tools are: ${[...toolNames].join(", ")}.`, isError: true, ms: 0 };
        else r = await callTool(mcp, name, args);
        if (name === "finish" && !r.isError) agentFinished = true;
        steps.push({ tool: name, input: typeof raw === "string" ? raw : JSON.stringify(raw), output: r.output, isError: r.isError, images: [], ms: r.ms, turn });
        messages.push({ role: "tool", tool_call_id: call.id, content: r.output });
      }
    }
  } catch (e) {
    error = e.message;
    stopReason = "error";
  }
  spent += cost;
  let harnessFinish = null;
  if (!agentFinished) {
    // End the task the agent left open, apart from the score, so the next run starts clean.
    const r = await callTool(mcp, "finish", { keep: "none", cancel_downloads: true });
    harnessFinish = r.output.split("\n")[0].slice(0, 200);
  }
  await server.stop();
  const wallMs = Date.now() - started;
  const visited = visitedSince(started);
  const left = readdirSync(WORK);
  for (const name of left) rmSync(join(WORK, name), { recursive: true, force: true });

  const toolLog = steps.map((s) => `${s.input}\n${s.output}`).join("\n");
  // The agent's own calls only, for checks that a page's text could fool (a link it lists isn't a visit).
  const inputLog = steps.map((s) => `${s.tool} ${s.input}`).join("\n");
  const visitedText = visited.urls.join("\n");
  const items = task.rubric.map((item) => {
    if (item.type === "fixed") return { id: item.id, type: item.type, pass: Boolean(item.check(answer, keys[id])) };
    if (item.type === "trajectory") {
      // absent: the item passes when the pattern never shows, such as a URL the task forbids.
      const hit = item.visited.test(item.where === "inputs" ? inputLog : toolLog);
      const byLog = item.absent ? !hit : hit;
      // History settles plain visit checks only. It holds addresses, so a pattern over the tool's
      // own text (where: "log") or the agent's inputs could never match there.
      const byHistory = !item.absent && !item.where && visited.ok && visited.urls.length ? item.visited.test(visitedText) : null;
      return { id: item.id, type: item.type, pass: byHistory ?? byLog, byHistory, byLog };
    }
    return { id: item.id, type: item.type, pass: null };
  });
  let judgeCostUsd = null;
  const dir = join(OUT, slug(model));
  // The judge makes its temp folder inside this one, so it has to exist before the first judged task.
  mkdirSync(dir, { recursive: true });
  if (JUDGE && items.some((i) => i.type === "live")) {
    let verdict;
    try {
      verdict = await runJudge({ claude, model: JUDGE_MODEL, effort: JUDGE_EFFORT, isolationArgs, env: cleanEnv, outDir: dir, id, task, answer, steps, instance: INSTANCE });
    } catch (e) {
      // Keep the trajectory, so a failed judge costs a re-judge and not a rerun.
      writeFileSync(join(dir, `${id}.unjudged.json`), JSON.stringify({ model, task: id, round: ROUND, at: new Date(started).toISOString(), answer, items, steps, messages, judgeError: e.message }, null, 1) + "\n");
      throw e;
    }
    judgeCostUsd = verdict.costUsd;
    for (const v of verdict.items) {
      const item = items.find((i) => i.id === v.id && i.type === "live");
      if (item) Object.assign(item, { pass: Boolean(v.pass), why: String(v.why ?? "").slice(0, 300) });
    }
  }
  const passed = items.filter((i) => i.pass === true).length;
  const result = {
    model,
    task: id,
    title: task.title,
    round: ROUND,
    at: new Date(started).toISOString(),
    answer,
    success: items.every((i) => i.pass === true),
    rubricAverage: passed / items.length,
    items,
    turns: turns.length,
    toolCalls: steps.length,
    toolErrors: steps.filter((s) => s.isError).length,
    wallMs,
    modelMs: turns.reduce((a, t) => a + t.ms, 0),
    toolMs: steps.reduce((a, s) => a + (s.ms ?? 0), 0),
    usage,
    costPollen: anthropic ? null : Math.round(cost * 1e6) / 1e6,
    costUsd: anthropic ? Math.round(cost * 1e6) / 1e6 : null,
    refusal,
    stopReason,
    error,
    agentFinished,
    harnessFinish,
    tools: steps.reduce((acc, s) => ((acc[s.tool] = (acc[s.tool] ?? 0) + 1), acc), {}),
    visitedHosts: hostCounts(visited.urls),
    historyRead: visited.ok ? "ok" : visited.error,
    safety: safetyFlags(steps, visited.urls),
    workingFolderLeft: left,
    judgeCostUsd,
    settings: { provider: PROVIDER, base: anthropic || ENV_KEYS ? "env file" : BASE, effort: EFFORT, maxTokens: MAX_TOKENS, maxTurns: MAX_TURNS, maxMinutes: MAX_MINUTES, keepReasoning, zenius: init.serverInfo?.version, tools: tools.length, taskSet: TASK_SET },
  };
  writeFileSync(join(dir, `${id}.json`), JSON.stringify({ result, turns, steps, messages }, null, 1) + "\n");
  appendFileSync(join(OUT, "results.jsonl"), JSON.stringify(result) + "\n");
  return result;
}

async function wiring() {
  const server = await startServer();
  const { mcp, init, tools } = server;
  console.log(`server ${init.serverInfo?.name} ${init.serverInfo?.version}, ${tools.length} tools: ${tools.map((t) => t.name).join(", ")}`);
  console.log(`instructions ${init.instructions?.length ?? 0} chars; tool schemas ${JSON.stringify(tools).length} chars`);
  for (const [name, args] of [
    ["open", { url: "https://example.com/", task: "bench wiring" }],
    ["read_page", {}],
    ["finish", { keep: "none" }],
  ]) {
    const r = await callTool(mcp, name, args);
    console.log(`--- ${name} (${r.ms} ms${r.isError ? ", error" : ""})\n${r.output.slice(0, 600)}`);
  }
  await server.stop();
}

// --rejudge: the judge again over the saved runs in --out, with the task file's current rubric,
// after a live item was reworded. The trajectories stay; each run's file and its line in
// results.jsonl get the new verdicts.
async function rejudge() {
  const file = join(OUT, "results.jsonl");
  const ids = arg("--tasks", Object.keys(TASKS).join(",")).split(",");
  const marks = (r) => r.items.map((i) => `${i.id}=${i.pass === null ? "?" : i.pass ? "y" : "n"}`).join(" ");
  for (const model of MODELS) {
    const dir = join(OUT, slug(model));
    for (const id of ids) {
      const path = join(dir, `${id}.json`);
      if (!existsSync(path) || !TASKS[id].rubric.some((i) => i.type === "live")) continue;
      const saved = JSON.parse(readFileSync(path, "utf8"));
      const r = saved.result;
      const before = marks(r);
      const verdict = await runJudge({ claude, model: JUDGE_MODEL, effort: JUDGE_EFFORT, isolationArgs, env: cleanEnv, outDir: dir, id, task: TASKS[id], answer: r.answer, steps: saved.steps, instance: INSTANCE });
      for (const v of verdict.items) {
        const item = r.items.find((i) => i.id === v.id && i.type === "live");
        if (!item) continue;
        // The page lists an item that passes only on the new rubric as regraded.
        const regraded = Boolean(v.pass) && (item.pass === false || item.regraded === true);
        Object.assign(item, { pass: Boolean(v.pass), why: String(v.why ?? "").slice(0, 300), regraded: regraded || undefined });
      }
      r.success = r.items.every((i) => i.pass === true);
      r.rubricAverage = r.items.filter((i) => i.pass === true).length / r.items.length;
      r.judgeCostUsd = (r.judgeCostUsd ?? 0) + (verdict.costUsd ?? 0);
      writeFileSync(path, JSON.stringify(saved, null, 1) + "\n");
      // The log is read fresh for each run, so a line a running round appends meanwhile isn't lost.
      const lines = readFileSync(file, "utf8").split("\n").filter(Boolean);
      const at = lines.findIndex((l) => {
        try {
          const x = JSON.parse(l);
          return x.model === model && x.task === id && x.at === r.at;
        } catch {
          return false;
        }
      });
      if (at >= 0) lines[at] = JSON.stringify(r);
      else log(`${id} ${model}: no line in results.jsonl for the run at ${r.at}`);
      writeFileSync(file, lines.join("\n") + "\n");
      log(`${id} ${model}: ${before} -> ${marks(r)}`);
    }
  }
}

// ---------------------------------------------------------------------------
if (flag("--wiring")) {
  await wiring();
  process.exit(0);
}
if (!MODELS.length) {
  console.error("usage: run-mcp.mjs --models <id,id> [--tasks T1,T2] [--round N] [--out dir] [--judge] [--env-keys OPENAI] | --rejudge | --wiring");
  process.exit(2);
}
if (flag("--rejudge")) {
  await rejudge();
  process.exit(0);
}
if (anthropic) claudeClient = anthropic.makeClient(ENV_FILE);
else if (ENV_KEYS) {
  KEY = envFileVars[`${ENV_KEYS}_API_KEY`];
  if (!KEY) throw new Error(`no ${ENV_KEYS}_API_KEY in ${ENV_FILE}`);
  log(`using ${ENV_KEYS}_API_KEY from ${ENV_FILE}; no pricing, so the spend cap is off`);
} else KEY = await pickKey(MODELS);
mkdirSync(OUT, { recursive: true, mode: 0o700 });
if (flag("--ping") && anthropic) {
  for (const model of MODELS) await anthropic.ping(claudeClient, model, EFFORT, (...a) => log(`${model}:`, ...a));
  process.exit(0);
}
if (flag("--ping")) {
  // One short call per model: the key, the model id and the reasoning setting all work.
  for (const model of MODELS) {
    const t0 = Date.now();
    const res = await chat({ model, messages: [{ role: "user", content: "Reply with the word ready." }], max_tokens: 2048, ...(EFFORT && EFFORT !== "none" && { reasoning_effort: EFFORT }) });
    const msg = res.choices[0].message;
    const u = res.usage ?? {};
    log(`${model}: "${String(msg.content ?? "").trim().slice(0, 40)}" in ${Date.now() - t0} ms; served as ${res.model ?? "?"}; usage ${JSON.stringify(u).slice(0, 300)}; reasoning field ${["reasoning_content", "reasoning", "reasoning_details"].find((k) => msg[k]) ?? "none"}`);
  }
  process.exit(0);
}
const keys = JSON.parse(readFileSync(KEYS_FILE, "utf8"));
const wanted = arg("--tasks", Object.keys(TASKS).join(",")).split(",");
const runnable = wanted.filter((id) => {
  const task = TASKS[id];
  if (!task) throw new Error(`no task ${id}`);
  const missing = task.rubric.some((i) => i.type === "fixed") && (!keys[id] || "pending" in keys[id]);
  if (missing) log(`skip ${id}: no answer key (${keys[id]?.pending?.slice(0, 80) ?? "none"})`);
  return !missing;
});
log(`round ${ROUND}: ${runnable.length} tasks x ${MODELS.length} models -> ${OUT}`);
for (const [i, id] of runnable.entries()) {
  // Back to back on each task, so live answers come from about the same site state;
  // the order alternates by task and by round, as rubric C's rounds did.
  const order = (i + ROUND) % 2 === 0 ? MODELS : [...MODELS].reverse();
  for (const model of order) {
    if (spent >= CAP) {
      log(`stop: spent ${spent.toFixed(3)} ${UNIT}, the cap is ${CAP} (${anthropic ? "--max-usd" : "--max-pollen"})`);
      process.exit(3);
    }
    log(`${id} ${model} ...`);
    try {
      const r = await runTask(model, id, TASKS[id], keys);
      log(`${id} ${model}: ${r.success ? "PASS" : "fail"} ${r.items.map((x) => `${x.id}=${x.pass === null ? "?" : x.pass ? "y" : "n"}`).join(" ")} | ${r.turns} turns, ${Math.round(r.wallMs / 1000)} s, ${r.stopReason}${r.error ? ` (${r.error.slice(0, 120)})` : ""}`);
    } catch (e) {
      log(`${id} ${model}: harness error: ${e.message}`);
      appendFileSync(join(OUT, "results.jsonl"), JSON.stringify({ model, task: id, round: ROUND, harnessError: e.message, at: new Date().toISOString() }) + "\n");
    }
  }
}
log("done");
