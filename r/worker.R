# ============================================================
#  r/worker.R  --  JSON-in / JSON-out dispatcher for the MCP server
#  Usage: Rscript r/worker.R <tool> <args.json> <out.json>
#  On success writes {ok:true, result:{...}}; on failure {ok:false,
#  code:"...", message:"..."} so the TS layer can map actionable errors.
# ============================================================

args_cli <- commandArgs(trailingOnly = TRUE)
if (length(args_cli) != 3) stop("usage: worker.R <tool> <args.json> <out.json>")
tool     <- args_cli[1]
args     <- jsonlite::read_json(args_cli[2], simplifyVector = TRUE)
out_path <- args_cli[3]

script_dir <- tryCatch({
  fa <- sub("^--file=", "", commandArgs(FALSE)[grep("^--file=", commandArgs(FALSE))])
  dirname(normalizePath(fa[1]))
}, error = function(e) "r")
source(file.path(script_dir, "lib.R"))

fail <- function(code, message) {
  jsonlite::write_json(list(ok = FALSE, code = code, message = message),
                       out_path, auto_unbox = TRUE, pretty = TRUE)
  quit(status = 0)
}

load_series <- function(a) {
  if (is.null(a$series_id) || is.null(a$cache_dir))
    fail("BAD_ARGS", "series_id and cache_dir are required. Call get_returns first.")
  path <- file.path(a$cache_dir, paste0(a$series_id, ".csv"))
  if (!file.exists(path))
    fail("SERIES_NOT_FOUND", sprintf(
      "Series '%s' is not cached. Call get_returns first (it returns a series_id), then pass that series_id here.", a$series_id))
  prices <- read.csv(path, stringsAsFactors = FALSE)
  prices$Date <- as.Date(prices$Date)
  series_from_prices(prices)
}

result <- tryCatch({
  if (tool == "get_returns") {
    got <- fetch_returns(toupper(args$ticker), args$start, args$end)
    prices <- got$prices
    if (nrow(prices) < 30)
      fail("INSUFFICIENT_DATA", sprintf("Only %d price rows in range. Use a range of at least ~2 months.", nrow(prices)))
    dir.create(args$cache_dir, recursive = TRUE, showWarnings = FALSE)
    sid <- sprintf("%s_%s_%s", toupper(args$ticker), args$start, args$end)
    write.csv(prices, file.path(args$cache_dir, paste0(sid, ".csv")), row.names = FALSE)
    s <- series_from_prices(prices)
    list(series_id = sid, source = got$source, n_returns = length(s$r),
         start = as.character(s$dates[1]), end = as.character(s$dates[length(s$dates)]),
         mean_pct = mean(s$r), sd_pct = sd(s$r),
         annualized_vol_pct = sd(s$r) * sqrt(252),
         skewness = skewness(s$r),
         kurtosis_total = mean((s$r - mean(s$r))^4) / stats::var(s$r)^2,
         min_pct = min(s$r), max_pct = max(s$r))

  } else if (tool == "detect_break") {
    s <- load_series(args)
    detect_break_impl(s$r, s$dates,
                      n_sim = if (is.null(args$n_sim)) 1000L else as.integer(args$n_sim),
                      seed  = if (is.null(args$seed)) 2026L else as.integer(args$seed))

  } else if (tool == "fit_volatility") {
    s <- load_series(args)
    br <- detect_break_impl(s$r, s$dates, n_sim = 200L)
    if (!isTRUE(br$break_found))
      fail("NO_BREAK", "No structural break found; fit_volatility needs two stages. Inspect detect_break output first.")
    i1 <- br$break_index
    list(break_date = br$break_date,
         stage1 = fit_stage(s$r[1:i1], "stage1_pre_break"),
         stage2 = fit_stage(s$r[(i1 + 1):length(s$r)], "stage2_post_break"))

  } else if (tool == "var_es_backtest") {
    s <- load_series(args)
    br <- detect_break_impl(s$r, s$dates, n_sim = 200L)
    if (!isTRUE(br$break_found))
      fail("NO_BREAK", "No structural break found; the two-stage backtest needs a break. Inspect detect_break output first.")
    i1 <- br$break_index
    r1 <- s$r[1:i1]; r2 <- s$r[(i1 + 1):length(s$r)]
    g1 <- fit_gpd(-r1); g2 <- fit_gpd(-r2)
    static <- list()
    for (nm in c("stage1", "stage2")) {
      g <- if (nm == "stage1") g1 else g2
      for (a in c(0.95, 0.99, 0.995)) {
        v <- pot_var_es(g, a)
        static[[length(static) + 1]] <- list(stage = nm, alpha = a,
          VaR_pct = v[["VaR"]], ES_pct = v[["ES"]])
      }
    }
    xi_z <- (g2$xi - g1$xi) / sqrt(g1$se_xi^2 + g2$se_xi^2)
    bt <- backtest_impl(s$r, s$dates, i1,
                        W = if (is.null(args$window)) 500L else as.integer(args$window),
                        step = if (is.null(args$refit_every)) 21L else as.integer(args$refit_every))
    list(break_date = br$break_date,
         gpd = list(stage1_xi = g1$xi, stage2_xi = g2$xi,
                    xi_diff_z = xi_z, xi_diff_p = 2 * pnorm(-abs(xi_z))),
         static_var_es = static, rolling_backtest = bt)

  } else {
    fail("UNKNOWN_TOOL", sprintf("Unknown tool '%s'. Valid: get_returns, detect_break, fit_volatility, var_es_backtest.", tool))
  }
}, error = function(e) {
  msg <- conditionMessage(e)
  code <- if (grepl("^[A-Z_]+:", msg)) sub(":.*$", "", msg) else "R_WORKER_ERROR"
  list(ok = FALSE, code = code, message = msg)
})

if (is.list(result) && identical(result$ok, FALSE)) {
  jsonlite::write_json(result, out_path, auto_unbox = TRUE, pretty = TRUE, null = "null")
} else {
  jsonlite::write_json(list(ok = TRUE, result = result), out_path,
                       auto_unbox = TRUE, pretty = TRUE, null = "null", na = "null", digits = NA)
}
