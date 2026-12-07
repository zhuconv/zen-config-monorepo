// The Claude backend for run-mcp.mjs (--provider anthropic): the same MCP tools, prompt
// and limits as the chat-completions loop, through the Messages API.
//
// The base URL and key come from an env file (default ~/.env, ANTHROPIC_BASE_URL and
// ANTHROPIC_API_KEY) and go to the client only: never into process.env, so neither the
// MCP server nor the Claude Code judge can see them, and never into a log.
import Anthropic from "@anthropic-ai/sdk";
import { readEnvFile } from "./env-file.mjs";

// List prices in USD per million tokens. The spend cap is measured in these; a router
// in front of the API may bill its own rates.
const PRICES = {
  "claude-opus-5-5": { input: 4, write5m: 5, write1h: 8, read: 0.2, output: 20 },
};

export function makeClient(envFile) {
  const env = readEnvFile(envFile);
  if (!env.ANTHROPIC_API_KEY) throw new Error(`no ANTHROPIC_API_KEY in ${envFile}`);
  return new Anthropic({
    apiKey: env.ANTHROPIC_API_KEY,
    // The SDK adds /v1/messages itself, so a base URL written with /v1 would double it.
    ...(env.ANTHROPIC_BASE_URL && { baseURL: env.ANTHROPIC_BASE_URL.replace(/\/v1\/?$/, "") }),
    maxRetries: 4,
    timeout: 15 * 60_000,
  });
}

export function costUsd(model, u) {
  const p = PRICES[model];
  if (!p || !u) return null;
  const written = u.cache_creation_input_tokens ?? 0;
  const written1h = u.cache_creation?.ephemeral_1h_input_tokens ?? 0;
  return ((u.input_tokens ?? 0) * p.input + (written - written1h) * p.write5m + written1h * p.write1h + (u.cache_read_input_tokens ?? 0) * p.read + (u.output_tokens ?? 0) * p.output) / 1e6;
}

function request({ model, system, tools, messages, effort, maxTokens }) {
  return {
    model,
    max_tokens: maxTokens,
    // Opus 5.5 always thinks; effort sets how much. Summaries keep failures readable in the transcript.
    thinking: { type: "adaptive", display: "summarized" },
    output_config: { effort },
    // No cache_control here: the router in front of the API adds its own 1-hour markers, and a
    // marker of ours with another TTL on the same block is a 400. Caching shows in the usage.
    system,
    ...(tools.length && { tools }),
    messages,
  };
}

/** One model turn, streamed (long thinking turns would outlast a plain request's timeout). */
async function turnOnce(client, body) {
  for (let attempt = 1; ; attempt++) {
    try {
      return await client.messages.stream(body).finalMessage();
    } catch (e) {
      // The SDK has already retried API errors; a stream that broke off mid-turn is retried here.
      if (e instanceof Anthropic.APIError || attempt >= 3) throw e;
    }
  }
}

const textOf = (content) =>
  content
    .filter((b) => b.type === "text")
    .map((b) => b.text)
    .join("\n")
    .trim();

/**
 * One task's agent loop. It fills `messages`, `steps`, `turns` and `usage` in place and
 * keeps `st` ({ answer, stopReason, agentFinished, cost }) current, so the caller still
 * has everything if a turn throws. The history is append-only: Opus 5.5 ties its
 * thinking blocks to the exact conversation prefix, so nothing earlier is ever edited.
 */
export async function runLoop({ client, model, system, prompt, mcpTools, toolNames, callTool, effort, maxTokens, maxTurns, deadline, overBudget, messages, steps, turns, usage, st }) {
  const tools = mcpTools.map((t) => {
    const { $schema, ...input_schema } = t.inputSchema ?? { type: "object", properties: {} };
    return { name: t.name, description: t.description ?? "", input_schema };
  });
  messages.push({ role: "user", content: prompt });
  let emptyTurns = 0;
  for (let turn = 1; ; turn++) {
    if (turn > maxTurns) return void (st.stopReason = "max_turns");
    if (Date.now() > deadline) return void (st.stopReason = "max_time");
    if (overBudget()) return void (st.stopReason = "spend_cap");
    const t0 = Date.now();
    const msg = await turnOnce(client, request({ model, system, tools, messages, effort, maxTokens }));
    const u = msg.usage ?? {};
    const cached = u.cache_read_input_tokens ?? 0;
    const written = u.cache_creation_input_tokens ?? 0;
    usage.prompt_tokens += (u.input_tokens ?? 0) + cached + written;
    usage.cached_tokens += cached;
    usage.cache_write_tokens = (usage.cache_write_tokens ?? 0) + written;
    usage.completion_tokens += u.output_tokens ?? 0;
    st.cost += costUsd(model, u) ?? 0;
    const calls = msg.content.filter((b) => b.type === "tool_use");
    const text = textOf(msg.content);
    turns.push({ turn, ms: Date.now() - t0, finish: msg.stop_reason, calls: calls.length, contentChars: text.length, thinkingBlocks: msg.content.filter((b) => b.type === "thinking").length, usage: u });
    messages.push({ role: "assistant", content: msg.content });
    if (text) st.answer = text;
    if (msg.stop_reason === "refusal") {
      st.stopReason = "refusal";
      st.refusal = msg.stop_details ?? null;
      return;
    }
    // A turn cut off at max_tokens may hold a truncated tool input: never run it.
    if (msg.stop_reason === "max_tokens") return void (st.stopReason = "max_tokens");
    if (msg.stop_reason === "model_context_window_exceeded") return void (st.stopReason = "context_full");
    if (!calls.length) {
      if (st.answer) return void (st.stopReason = "answer");
      if (++emptyTurns > 2) return void (st.stopReason = "no_answer");
      messages.push({ role: "user", content: "Continue: call a tool, or give the final answer." });
      continue;
    }
    const results = [];
    for (const call of calls) {
      const args = call.input;
      let r;
      if (!args || typeof args !== "object" || Array.isArray(args)) r = { output: `The arguments aren't a JSON object: ${JSON.stringify(args).slice(0, 200)}`, isError: true, ms: 0 };
      else if (!toolNames.has(call.name)) r = { output: `There is no tool named "${call.name}". The tools are: ${[...toolNames].join(", ")}.`, isError: true, ms: 0 };
      else r = await callTool(call.name, args);
      if (call.name === "finish" && !r.isError) st.agentFinished = true;
      steps.push({ tool: call.name, input: JSON.stringify(args), output: r.output, isError: r.isError, images: [], ms: r.ms, turn });
      results.push({ type: "tool_result", tool_use_id: call.id, content: r.output || "(no output)", ...(r.isError && { is_error: true }) });
    }
    // Every result of a turn goes back in one user message.
    messages.push({ role: "user", content: results });
  }
}

/** A cheap check that the key, the base URL, the model id, effort, and a tool round trip all work. */
export async function ping(client, model, effort, log) {
  const tools = [{ name: "get_time", description: "Returns the current time in UTC.", input_schema: { type: "object", properties: {} } }];
  const messages = [{ role: "user", content: "What time is it in UTC? Use the get_time tool, then answer in one short sentence." }];
  // Long enough to be cached (the minimum is 512 tokens), so the second turn shows whether caching works.
  const system = `You are a terse assistant.\n\n${"This paragraph is filler for a cache test; ignore it. ".repeat(250)}`;
  let cost = 0;
  for (let turn = 1; turn <= 3; turn++) {
    const t0 = Date.now();
    const msg = await turnOnce(client, request({ model, system, tools, messages, effort, maxTokens: 4096 }));
    cost += costUsd(model, msg.usage) ?? 0;
    const kinds = msg.content.map((b) => b.type + (b.type === "thinking" ? `(${b.thinking.length} chars${b.signature ? ", signed" : ""})` : "")).join(" ");
    log(`turn ${turn}: ${msg.stop_reason} in ${Date.now() - t0} ms; served as ${msg.model}; blocks ${kinds}; usage ${JSON.stringify(msg.usage)}`);
    messages.push({ role: "assistant", content: msg.content });
    const calls = msg.content.filter((b) => b.type === "tool_use");
    if (!calls.length) {
      log(`answer: "${textOf(msg.content).slice(0, 120)}"; about $${cost.toFixed(4)} at list price`);
      return;
    }
    messages.push({ role: "user", content: calls.map((c) => ({ type: "tool_result", tool_use_id: c.id, content: new Date().toISOString() })) });
  }
  throw new Error("no answer after three turns");
}
