/**
 * rbridge.ts -- spawn Rscript, JSON-in/JSON-out, actionable error mapping.
 *
 * Rscript resolution order:
 *   1. env RSCRIPT_PATH
 *   2. "Rscript" on PATH
 *   3. newest C:\Program Files\R\R-*\bin\Rscript.exe (Windows convenience)
 */
import { spawn } from "node:child_process";
import { existsSync, readdirSync, mkdtempSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, "..");

export function resolveRscript(): string {
  const fromEnv = process.env.RSCRIPT_PATH;
  if (fromEnv && existsSync(fromEnv)) return fromEnv;
  const pf = process.env["ProgramFiles"] ?? "C:\\Program Files";
  const rRoot = path.join(pf, "R");
  if (process.platform === "win32" && existsSync(rRoot)) {
    const versions = readdirSync(rRoot)
      .filter((d) => /^R-\d/.test(d))
      .sort()
      .reverse();
    for (const v of versions) {
      const exe = path.join(rRoot, v, "bin", "Rscript.exe");
      if (existsSync(exe)) return exe;
    }
  }
  return "Rscript"; // hope it is on PATH
}

export interface WorkerError {
  ok: false;
  code: string;
  message: string;
}
export interface WorkerSuccess<T = unknown> {
  ok: true;
  result: T;
}
export type WorkerOutcome<T = unknown> = WorkerSuccess<T> | WorkerError;

const TIMEOUTS_MS: Record<string, number> = {
  get_returns: 60_000,
  detect_break: 120_000,
  fit_volatility: 180_000,
  var_es_backtest: 300_000,
};

export function runWorker<T = unknown>(
  tool: string,
  args: Record<string, unknown>
): Promise<WorkerOutcome<T>> {
  return new Promise((resolve) => {
    const dir = mkdtempSync(path.join(tmpdir(), "volrisk-"));
    const argsPath = path.join(dir, "args.json");
    const outPath = path.join(dir, "out.json");
    writeFileSync(argsPath, JSON.stringify(args), "utf8");

    const workerPath = path.join(PROJECT_ROOT, "r", "worker.R");
    const child = spawn(resolveRscript(), ["--vanilla", workerPath, tool, argsPath, outPath], {
      windowsHide: true,
    });

    let stderr = "";
    child.stderr.on("data", (d) => (stderr += String(d)));

    const timer = setTimeout(() => {
      child.kill();
      cleanup();
      resolve({
        ok: false,
        code: "TIMEOUT",
        message: `R worker exceeded ${TIMEOUTS_MS[tool] ?? 120_000}ms for ${tool}. Try a shorter date range or fewer placebo simulations (n_sim).`,
      });
    }, TIMEOUTS_MS[tool] ?? 120_000);

    function cleanup() {
      clearTimeout(timer);
      try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
    }

    child.on("error", (err) => {
      cleanup();
      resolve({
        ok: false,
        code: "R_NOT_FOUND",
        message: `Could not start Rscript (${err.message}). Install R >= 4.3 and set RSCRIPT_PATH to Rscript.exe, then install packages: xts zoo tseries moments strucchange rugarch evd jsonlite.`,
      });
    });

    child.on("close", (code) => {
      let outcome: WorkerOutcome<T>;
      try {
        outcome = JSON.parse(readFileSync(outPath, "utf8")) as WorkerOutcome<T>;
      } catch {
        outcome = {
          ok: false,
          code: "R_WORKER_ERROR",
          message:
            `R worker exited (code ${code}) without valid output. ` +
            (stderr.includes("there is no package called")
              ? `Missing R package. Run: install.packages(c('xts','zoo','tseries','moments','strucchange','rugarch','evd','jsonlite')). Detail: ${stderr.slice(-300)}`
              : `stderr tail: ${stderr.slice(-400) || "(empty)"}`),
        };
      }
      cleanup();
      resolve(outcome);
    });
  });
}
