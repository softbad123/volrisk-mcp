/**
 * tools.ts -- the four tools, designed so a model calls them right the
 * first time: constrained arguments, self-describing names/descriptions,
 * and errors that tell the agent exactly what to do next.
 */
import { z } from "zod";
import { tmpdir } from "node:os";
import path from "node:path";
import { runWorker } from "./rbridge.js";

export const CACHE_DIR =
  process.env.VOLRISK_CACHE_DIR ?? path.join(tmpdir(), "volrisk-mcp-cache");

const isoDate = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, "must be YYYY-MM-DD, e.g. 2019-08-01");

const seriesId = z
  .string()
  .regex(/^[A-Z0-9.^-]+_\d{4}-\d{2}-\d{2}_\d{4}-\d{2}-\d{2}$/,
    "must be the series_id returned by get_returns, e.g. TSLA_2019-08-01_2025-12-31");

export const GetReturnsShape = {
  ticker: z.string().min(1).max(12)
    .describe("Yahoo Finance ticker symbol, e.g. TSLA, AAPL, MSFT, ^GSPC. Case-insensitive."),
  start: isoDate.describe("First date of the price window (inclusive)."),
  end: isoDate.describe("Last date of the price window (inclusive). Use a range of 2+ years for break detection and 4+ years for backtesting."),
};

export const DetectBreakShape = {
  series_id: seriesId.describe("series_id returned by get_returns. Call get_returns first if you do not have one."),
  n_sim: z.number().int().min(100).max(5000).default(1000)
    .describe("Monte-Carlo time-placebo replications. 1000 is the publication default; 200 is a fast preview."),
};

export const FitVolatilityShape = {
  series_id: seriesId.describe("series_id returned by get_returns."),
};

export const VarEsBacktestShape = {
  series_id: seriesId.describe("series_id returned by get_returns."),
  window: z.number().int().min(250).max(1000).default(500)
    .describe("Rolling estimation window in trading days. Publication default 500."),
  refit_every: z.number().int().min(5).max(63).default(21)
    .describe("Re-estimate GARCH parameters every N trading days. Publication default 21 (~1 month)."),
};

type ToolResult = {
  content: { type: "text"; text: string }[];
  isError?: boolean;
};

function ok(result: unknown): ToolResult {
  return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
}

function err(code: string, message: string): ToolResult {
  return {
    content: [{ type: "text", text: JSON.stringify({ error: code, message }, null, 2) }],
    isError: true,
  };
}

async function dispatch(tool: string, args: Record<string, unknown>): Promise<ToolResult> {
  const outcome = await runWorker(tool, { ...args, cache_dir: CACHE_DIR });
  if (outcome.ok) return ok(outcome.result);
  return err(outcome.code, outcome.message);
}

export const TOOLS = [
  {
    name: "get_returns",
    description:
      "Fetch split-adjusted daily prices for a US stock ticker (Yahoo Finance, with Tencent qfq fallback when Yahoo rate-limits) and compute daily log returns in percent. " +
      "Returns a series_id plus summary statistics (n, mean, sd, annualized vol, skewness, kurtosis) and the data source used. " +
      "ALWAYS call this first: the other three tools require the series_id it returns. " +
      "Typical workflow: get_returns -> detect_break -> fit_volatility -> var_es_backtest.",
    shape: GetReturnsShape,
    handler: (a: { ticker: string; start: string; end: string }) =>
      dispatch("get_returns", { ticker: a.ticker.toUpperCase(), start: a.start, end: a.end }),
  },
  {
    name: "detect_break",
    description:
      "Detect an endogenous structural break in the volatility of a return series: Bai-Perron least-squares breakpoints with BIC order selection, " +
      "Brown-Forsythe variance-homogeneity test at the break, and a Monte-Carlo time-placebo test (random fake breaks) to rule out data mining. " +
      "Output includes break_date, test statistics/p-values and per-stage volatility. Requires series_id from get_returns. " +
      "If break_found is false, do NOT call fit_volatility or var_es_backtest (they need two stages).",
    shape: DetectBreakShape,
    handler: (a: { series_id: string; n_sim: number }) => dispatch("detect_break", a),
  },
  {
    name: "fit_volatility",
    description:
      "Fit sGARCH(1,1)-t and GJR(1,1)-t models separately to the pre-break and post-break stages of a return series. " +
      "Output: mu/omega/alpha1/beta1/nu, persistence (alpha+beta), half-life in days, and the GJR leverage gamma with its t-statistic " +
      "(|t| < 2 means asymmetry is NOT significant). Requires series_id from get_returns; runs break detection internally.",
    shape: FitVolatilityShape,
    handler: (a: { series_id: string }) => dispatch("fit_volatility", a),
  },
  {
    name: "var_es_backtest",
    description:
      "Full tail-risk analysis: (1) POT-GPD fits to raw losses of each stage with a xi-difference test (p > 0.05 means tail shape did NOT change significantly); " +
      "(2) static VaR/ES at 95/99/99.5 percent; (3) strictly out-of-sample rolling backtest (window=500 days, refit every 21 days) comparing normal VaR, " +
      "GARCH-t VaR and a two-layer EVT VaR (GARCH filter + GPD tail), each judged by Kupiec and Christoffersen coverage tests. " +
      "A model passes when kupiec_p > 0.05. This is the slowest tool (about 1 minute). Requires series_id from get_returns.",
    shape: VarEsBacktestShape,
    handler: (a: { series_id: string; window: number; refit_every: number }) =>
      dispatch("var_es_backtest", a),
  },
] as const;
