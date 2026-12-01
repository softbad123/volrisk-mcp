/**
 * eval/llm/run_llm_eval.mjs -- end-to-end agent evaluation.
 * Gives a real LLM the four tools via an OpenAI-compatible API and checks:
 *   (a) did it call the right tools (in the right order)?
 *   (b) does its final answer contain the statistically correct conclusion?
 *
 * Requires: LLM_API_KEY, optional LLM_BASE_URL (default OpenAI), LLM_MODEL.
 * Run: npm run eval:llm
 */
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, "..", "..");

const API_KEY = process.env.LLM_API_KEY;
if (!API_KEY) {
  console.error("Set LLM_API_KEY (and optionally LLM_BASE_URL / LLM_MODEL) first. This harness calls a real LLM API.");
  process.exit(2);
}
const BASE_URL = (process.env.LLM_BASE_URL ?? "https://api.openai.com/v1").replace(/\/$/, "");
const MODEL = process.env.LLM_MODEL ?? "gpt-4o-mini";

const cases = JSON.parse(readFileSync(path.join(__dirname, "cases.json"), "utf8"));

const client = new Client({ name: "volrisk-llm-eval", version: "0.1.0" });
await client.connect(new StdioClientTransport({
  command: process.execPath,
  args: [path.join(root, "dist", "index.js")],
}));
const { tools } = await client.listTools();
const openaiTools = tools.map((t) => ({
  type: "function",
  function: { name: t.name, description: t.description, parameters: t.inputSchema },
}));

async function chat(messages) {
  const res = await fetch(`${BASE_URL}/chat/completions`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${API_KEY}` },
    body: JSON.stringify({ model: MODEL, messages, tools: openaiTools, temperature: 0 }),
  });
  if (!res.ok) throw new Error(`LLM API ${res.status}: ${await res.text()}`);
  return (await res.json()).choices[0].message;
}

const results = [];
for (const c of cases) {
  const messages = [
    { role: "system", content: "你是金融风险分析助手。必须用提供的工具获取数据与统计检验结果，禁止编造数字。回答用中文，给出关键统计量。" },
    { role: "user", content: c.prompt },
  ];
  const called = [];
  let finalText = "";
  for (let turn = 0; turn < 8; turn++) {
    const msg = await chat(messages);
    messages.push(msg);
    if (!msg.tool_calls?.length) { finalText = msg.content ?? ""; break; }
    for (const tc of msg.tool_calls) {
      called.push(tc.function.name);
      const args = JSON.parse(tc.function.arguments || "{}");
      const r = await client.callTool({ name: tc.function.name, arguments: args }, undefined, { timeout: 300_000 });
      messages.push({ role: "tool", tool_call_id: tc.id, content: r.content?.[0]?.text ?? "" });
    }
  }
  const toolsOk = c.expected_tools.every((t, i) => called.indexOf(t) !== -1 && (i === 0 || called.indexOf(t) > called.indexOf(c.expected_tools[i - 1])));
  const answerOk = c.answer_patterns.every((p) => new RegExp(p, "i").test(finalText));
  const pass = toolsOk && answerOk;
  results.push({ id: c.id, pass, called, toolsOk, answerOk, finalText });
  console.log(`${pass ? "PASS" : "FAIL"}  [${c.id}] tools=${called.join("->")} toolsOk=${toolsOk} answerOk=${answerOk}`);
}

await client.close();
const passed = results.filter((r) => r.pass).length;
writeFileSync(path.join(__dirname, "results.json"), JSON.stringify({ model: MODEL, passed, total: results.length, results }, null, 2));
console.log(`\n${passed}/${results.length} end-to-end cases passed (model: ${MODEL}).`);
process.exit(passed === results.length ? 0 : 1);
