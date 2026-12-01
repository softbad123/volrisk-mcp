/**
 * eval/run_eval.mjs -- contract-level evaluation.
 * Spawns the real server over stdio with the official MCP client and
 * asserts tool outputs against the reproducible reference values from
 * github.com/softbad123/tesla-volatility-evt (TSLA 2019-08-01..2025-12-31).
 *
 * Run: npm run eval
 */
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { writeFileSync, copyFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, "..");
const CACHE_DIR = process.env.VOLRISK_CACHE_DIR ?? path.join(tmpdir(), "volrisk-mcp-cache");

const SERIES = { ticker: "TSLA", start: "2019-08-01", end: "2025-12-31" };
const SID = "TSLA_2019-08-01_2025-12-31";

// Two-tier design:
//   case 1  = LIVE contract test (network, loose tolerances, any data source)
//   cases 2-4 = REGRESSION tests against a frozen Yahoo fixture (exact values
//               from github.com/softbad123/tesla-volatility-evt), seeded into
//               the cache so they are deterministic and network-independent.

const near = (x, target, tol) => Math.abs(x - target) <= tol;
const results = [];
let failures = 0;

function record(caseId, name, pass, detail) {
  results.push({ case: caseId, check: name, pass, detail });
  if (!pass) failures++;
  console.log(`${pass ? "PASS" : "FAIL"}  [${caseId}] ${name}  (${detail})`);
}

const client = new Client({ name: "volrisk-eval", version: "0.1.0" });
const transport = new StdioClientTransport({
  command: process.execPath,
  args: [path.join(root, "dist", "index.js")],
});
await client.connect(transport);

async function call(name, args) {
  const t0 = Date.now();
  const res = await client.callTool({ name, arguments: args }, undefined, { timeout: 300_000 });
  const ms = Date.now() - t0;
  const text = res.content?.[0]?.text ?? "";
  let json = null;
  try { json = JSON.parse(text); } catch { /* keep null */ }
  return { isError: !!res.isError, json, text, ms };
}

// ---- case 1: LIVE get_returns contract (loose; source may be yahoo or tencent) ----
{
  const r = await call("get_returns", SERIES);
  record("get_returns_live", "no error", !r.isError, `${r.ms}ms, source=${r.json?.source}`);
  record("get_returns_live", "n_returns in [1550,1650]", r.json?.n_returns >= 1550 && r.json?.n_returns <= 1650, `got ${r.json?.n_returns}`);
  record("get_returns_live", "sd_pct in [3.8,4.4]", r.json?.sd_pct >= 3.8 && r.json?.sd_pct <= 4.4, `got ${r.json?.sd_pct?.toFixed(4)}`);
  record("get_returns_live", "series_id contract", r.json?.series_id === SID, `got ${r.json?.series_id}`);
}

// ---- seed the frozen Yahoo fixture for deterministic regression cases ----
mkdirSync(CACHE_DIR, { recursive: true });
copyFileSync(path.join(__dirname, "fixtures", `${SID}.csv`), path.join(CACHE_DIR, `${SID}.csv`));
console.log(`-- seeded fixture ${SID} into cache for regression cases --`);

// ---- case 2: detect_break reproduces break + robustness tests ----
{
  const r = await call("detect_break", { series_id: SID, n_sim: 1000 });
  record("detect_break", "no error", !r.isError, `${r.ms}ms`);
  record("detect_break", "break_date == 2021-03-18", r.json?.break_date === "2021-03-18", `got ${r.json?.break_date}`);
  record("detect_break", "BF F ~= 15.34", near(r.json?.brown_forsythe_F ?? NaN, 15.34, 0.1), `got ${r.json?.brown_forsythe_F?.toFixed(3)}`);
  record("detect_break", "placebo p <= 0.01", (r.json?.placebo_p ?? 1) <= 0.01, `got ${r.json?.placebo_p}`);
  record("detect_break", "stage1 ann.vol ~= 78.9", near(r.json?.stage1?.ann_vol_pct ?? NaN, 78.9, 0.5), `got ${r.json?.stage1?.ann_vol_pct?.toFixed(2)}`);
  record("detect_break", "stage2 ann.vol ~= 59.7", near(r.json?.stage2?.ann_vol_pct ?? NaN, 59.7, 0.5), `got ${r.json?.stage2?.ann_vol_pct?.toFixed(2)}`);
}

// ---- case 3: fit_volatility reproduces stage-2 GARCH & null asymmetry ----
{
  const r = await call("fit_volatility", { series_id: SID });
  const s2 = r.json?.stage2?.sgarch_t;
  record("fit_volatility", "no error", !r.isError, `${r.ms}ms`);
  record("fit_volatility", "stage2 beta1 in [0.93,0.97]", s2?.beta1 >= 0.93 && s2?.beta1 <= 0.97, `got ${s2?.beta1?.toFixed(4)}`);
  record("fit_volatility", "stage2 nu in [4.5,6.5]", s2?.nu >= 4.5 && s2?.nu <= 6.5, `got ${s2?.nu?.toFixed(2)}`);
  const g1 = Math.abs(r.json?.stage1?.gjr_t?.gamma_t_stat ?? 99);
  const g2 = Math.abs(r.json?.stage2?.gjr_t?.gamma_t_stat ?? 99);
  record("fit_volatility", "gamma insignificant both stages (|t|<2)", g1 < 2 && g2 < 2, `t1=${g1.toFixed(2)}, t2=${g2.toFixed(2)}`);
}

// ---- case 4: var_es_backtest reproduces the 703-day coverage results ----
{
  const r = await call("var_es_backtest", { series_id: SID, window: 500, refit_every: 21 });
  const bt = r.json?.rolling_backtest;
  const find = (lvl, model) => bt?.models?.find((m) => m.level === lvl && m.model === model);
  record("var_es_backtest", "no error", !r.isError, `${r.ms}ms`);
  record("var_es_backtest", "oos_days == 703", bt?.oos_days === 703, `got ${bt?.oos_days}`);
  record("var_es_backtest", "xi diff insignificant (p>0.05)", (r.json?.gpd?.xi_diff_p ?? 0) > 0.05, `got ${r.json?.gpd?.xi_diff_p?.toFixed(3)}`);
  const e99 = find("99%", "evt");
  record("var_es_backtest", "EVT 99% hits == 7", e99?.hits === 7, `got ${e99?.hits}`);
  record("var_es_backtest", "EVT 99% Kupiec p > 0.9", (e99?.kupiec_p ?? 0) > 0.9, `got ${e99?.kupiec_p?.toFixed(4)}`);
  record("var_es_backtest", "normal 95% hits == 23", find("95%", "normal")?.hits === 23, `got ${find("95%", "normal")?.hits}`);
  record("var_es_backtest", "normal 99% hits == 13", find("99%", "normal")?.hits === 13, `got ${find("99%", "normal")?.hits}`);
  record("var_es_backtest", "EVT 95% passes Kupiec", find("95%", "evt")?.passes_kupiec_5pct === true, `p=${find("95%", "evt")?.kupiec_p?.toFixed(4)}`);
}

// ---- case 5: error contract -- unknown series tells agent what to do ----
{
  const r = await call("detect_break", { series_id: "FAKE_2020-01-01_2020-12-31", n_sim: 100 });
  record("error_contract", "isError set", r.isError, `isError=${r.isError}`);
  record("error_contract", "code SERIES_NOT_FOUND", r.json?.error === "SERIES_NOT_FOUND", `got ${r.json?.error}`);
  record("error_contract", "message points to get_returns", /get_returns/.test(r.json?.message ?? ""), "actionable recovery hint");
}

// ---- case 6: schema contract -- bad date format rejected before R runs ----
{
  const r = await call("get_returns", { ticker: "TSLA", start: "2019/08/01", end: "2025-12-31" });
  record("schema_contract", "bad date rejected", r.isError, `isError=${r.isError}`);
  record("schema_contract", "rejected fast (<5s, no R spawn)", r.ms < 5000, `${r.ms}ms`);
}

await client.close();

const summary = { total: results.length, passed: results.length - failures, failed: failures, ran_at: new Date().toISOString() };
writeFileSync(path.join(__dirname, "results.json"), JSON.stringify({ summary, results }, null, 2));
console.log(`\n${summary.passed}/${summary.total} checks passed.`);
process.exit(failures > 0 ? 1 : 0);
