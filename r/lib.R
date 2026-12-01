# ============================================================
#  r/lib.R  --  parameterized volatility / tail-risk toolkit
#  Extracted from the reproducible pipeline at
#  github.com/softbad123/tesla-volatility-evt (revised spec).
#  All returns are in PERCENT.
# ============================================================

suppressPackageStartupMessages({
  library(jsonlite); library(xts); library(zoo); library(tseries)
  library(moments); library(strucchange); library(rugarch); library(evd)
})

SEED_DEFAULT <- 2026L
H_TRIM       <- 0.15
MAX_BREAKS   <- 5L
POT_Q        <- 0.90

## ---------------- data ----------------
## Source priority: Yahoo chart API (split+dividend adjusted) ->
## Tencent usfqkline (split-adjusted, chunked backwards, 800-row cap).
## Yahoo intermittently returns 403/429 challenge pages; the Tencent
## fallback keeps the tool usable on CN networks. Tencent qfq prices are
## rounded to 2 decimals, so returns differ from Yahoo by <~0.1pp.

options(HTTPUserAgent = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36")

fetch_yahoo <- function(ticker, start, end) {
  from <- as.integer(as.POSIXct(paste0(start, " 00:00:00"), tz = "UTC"))
  to   <- as.integer(as.POSIXct(paste0(end,   " 00:00:00"), tz = "UTC")) + 86400L
  for (host in c("query1", "query2")) {
    url <- sprintf(
      "https://%s.finance.yahoo.com/v8/finance/chart/%s?period1=%d&period2=%d&interval=1d&events=div%%2Csplit",
      host, ticker, from, to)
    js <- tryCatch(jsonlite::fromJSON(url), error = function(e) NULL)
    res <- js$chart$result
    if (!is.null(res) && !is.null(res$timestamp)) {
      ts  <- as.POSIXct(res$timestamp, origin = "1970-01-01", tz = "UTC")
      q   <- res$indicators$quote[[1]]
      adj <- res$indicators$adjclose[[1]]$adjclose
      out <- data.frame(Date = as.Date(ts), Open = q$open, High = q$high,
                        Low = q$low, Close = q$close, AdjClose = adj, Volume = q$volume)
      out <- out[stats::complete.cases(out), ]
      out <- out[out$Date >= as.Date(start) & out$Date <= as.Date(end), ]
      if (nrow(out) > 0) return(list(prices = out[order(out$Date), ], source = "yahoo"))
    }
  }
  NULL
}

fetch_tencent <- function(ticker, start, end) {
  ## NASDAQ tickers use .OQ, NYSE use .N; try both.
  for (suffix in c(".OQ", ".N")) {
    sym <- paste0("us", ticker, suffix)
    all_rows <- list()
    chunk_end <- as.Date(end)
    ok <- FALSE
    for (i in 1:12) {                       # 12 chunks x 800 rows ~ 38 years
      url <- sprintf(
        "https://web.ifzq.gtimg.cn/appstock/app/usfqkline/get?param=%s,day,%s,%s,800,qfq",
        sym, start, as.character(chunk_end))
      j <- tryCatch(jsonlite::fromJSON(url, simplifyVector = FALSE), error = function(e) NULL)
      k <- j$data[[sym]]$qfqday
      if (is.null(k) || length(k) == 0) break
      ok <- TRUE
      rows <- do.call(rbind, lapply(k, function(x) as.character(unlist(x))[1:6]))
      all_rows[[length(all_rows) + 1]] <- rows
      oldest <- min(as.Date(rows[, 1]))
      if (oldest <= as.Date(start)) break
      chunk_end <- oldest - 1
    }
    if (!ok) next
    rows <- do.call(rbind, all_rows)
    out <- data.frame(Date = as.Date(rows[, 1]),
                      Open = as.numeric(rows[, 2]),
                      AdjClose = as.numeric(rows[, 3]),
                      High = as.numeric(rows[, 4]),
                      Low = as.numeric(rows[, 5]),
                      Volume = as.numeric(rows[, 6]))
    out$Close <- out$AdjClose               # qfq close IS the adjusted close
    out <- out[!duplicated(out$Date), ]
    out <- out[out$Date >= as.Date(start) & out$Date <= as.Date(end), ]
    out <- out[order(out$Date), c("Date", "Open", "High", "Low", "Close", "AdjClose", "Volume")]
    if (nrow(out) > 0) return(list(prices = out, source = "tencent_qfq"))
  }
  NULL
}

fetch_returns <- function(ticker, start, end) {
  got <- fetch_yahoo(ticker, start, end)
  if (is.null(got)) got <- fetch_tencent(ticker, start, end)
  if (is.null(got))
    stop("DATA_FETCH_ERROR: both Yahoo Finance and Tencent returned no data. Check the ticker symbol (US stocks, e.g. TSLA, AAPL, MSFT) and the date range, then retry. If Yahoo is rate-limiting, wait a minute.")
  attr(got$prices, "source") <- got$source
  got
}

series_from_prices <- function(prices) {
  px    <- xts(prices$AdjClose, prices$Date)
  lr    <- na.omit(diff(log(px)))
  list(r = as.numeric(lr) * 100, dates = index(lr))
}

## ---------------- structural break ----------------

bf_test <- function(a, b) {
  za <- abs(a - median(a)); zb <- abs(b - median(b))
  z  <- c(za, zb); gm <- mean(z)
  ssb <- length(za) * (mean(za) - gm)^2 + length(zb) * (mean(zb) - gm)^2
  ssw <- sum((za - mean(za))^2) + sum((zb - mean(zb))^2)
  F <- ssb / (ssw / (length(z) - 2))
  c(F = F, p = pf(F, 1, length(z) - 2, lower.tail = FALSE))
}

detect_break_impl <- function(r, dates, n_sim = 1000L, seed = SEED_DEFAULT) {
  n <- length(r)
  if (n < 100)
    stop(sprintf("INSUFFICIENT_DATA: break detection needs >= 100 returns, got %d. Widen the date range in get_returns.", n))
  abs_r  <- abs(r)
  ts_abs <- ts(abs_r)
  bic_null <- BIC(lm(abs_r ~ 1))
  bic_m <- sapply(seq_len(MAX_BREAKS), function(m)
    BIC(breakpoints(ts_abs ~ 1, breaks = m, h = H_TRIM)))
  m_best <- which.min(c(bic_null, bic_m)) - 1L
  if (m_best == 0L)
    return(list(break_found = FALSE, m_star = 0L,
                message = "BIC prefers the no-break model; the series shows no significant structural break."))
  bp_obj <- breakpoints(ts_abs ~ 1, breaks = m_best, h = H_TRIM)
  i1     <- bp_obj$breakpoints[1]
  bf     <- bf_test(r[1:i1], r[(i1 + 1):n])
  set.seed(seed)
  ks  <- sample(floor(0.20 * n):floor(0.80 * n), n_sim, replace = TRUE)
  sim <- vapply(ks, function(k) bf_test(r[1:k], r[(k + 1):n])[["F"]], numeric(1))
  list(
    break_found = TRUE, m_star = m_best,
    break_index = i1, break_date = as.character(dates[i1]),
    brown_forsythe_F = unname(bf[["F"]]), brown_forsythe_p = unname(bf[["p"]]),
    placebo_n = n_sim, placebo_exceed = sum(sim >= bf[["F"]]),
    placebo_p = mean(sim >= bf[["F"]]),
    stage1 = list(n = i1,     sd_pct = sd(r[1:i1]),
                  ann_vol_pct = sd(r[1:i1]) * sqrt(252), skewness = skewness(r[1:i1])),
    stage2 = list(n = n - i1, sd_pct = sd(r[(i1 + 1):n]),
                  ann_vol_pct = sd(r[(i1 + 1):n]) * sqrt(252), skewness = skewness(r[(i1 + 1):n]))
  )
}

## ---------------- GARCH ----------------

spec_sgarch <- function() ugarchspec(
  variance.model = list(model = "sGARCH", garchOrder = c(1, 1)),
  mean.model = list(armaOrder = c(0, 0), include.mean = TRUE),
  distribution.model = "std")

spec_gjr <- function() ugarchspec(
  variance.model = list(model = "gjrGARCH", garchOrder = c(1, 1)),
  mean.model = list(armaOrder = c(0, 0), include.mean = TRUE),
  distribution.model = "std")

named_se <- function(f) { s <- f@fit$se.coef; names(s) <- names(coef(f)); s }

fit_stage <- function(x, label) {
  fs <- ugarchfit(spec_sgarch(), data = x, solver = "hybrid")
  fg <- ugarchfit(spec_gjr(),    data = x, solver = "hybrid")
  cs <- coef(fs); cg <- coef(fg)
  ps <- unname(cs[["alpha1"]] + cs[["beta1"]])
  pg <- unname(cg[["alpha1"]] + cg[["beta1"]] + 0.5 * cg[["gamma1"]])
  z_gamma <- cg[["gamma1"]] / named_se(fg)[["gamma1"]]
  list(
    stage = label, n = length(x),
    sgarch_t = list(mu = cs[["mu"]], omega = cs[["omega"]],
                    alpha1 = cs[["alpha1"]], beta1 = cs[["beta1"]], nu = cs[["shape"]],
                    persistence = ps,
                    half_life_days = if (ps < 1) log(0.5) / log(ps) else Inf),
    gjr_t = list(mu = cg[["mu"]], omega = cg[["omega"]],
                 alpha1 = cg[["alpha1"]], beta1 = cg[["beta1"]],
                 gamma1 = cg[["gamma1"]], gamma_t_stat = z_gamma, nu = cg[["shape"]],
                 persistence = pg,
                 half_life_days = if (pg < 1) log(0.5) / log(pg) else Inf)
  )
}

## ---------------- EVT ----------------

fit_gpd <- function(losses, q = POT_Q) {
  u <- as.numeric(quantile(losses, q))
  g <- fpot(losses, threshold = u, std.err = TRUE)
  list(u = u, n = length(losses), Nu = sum(losses > u),
       xi = as.numeric(g$estimate["shape"]),
       beta = as.numeric(g$estimate["scale"]),
       se_xi = as.numeric(g$std.err["shape"]))
}

pot_var_es <- function(p, alpha) {
  with(p, {
    var <- u + (beta / xi) * (((n / Nu) * (1 - alpha))^(-xi) - 1)
    es  <- (var + beta - xi * u) / (1 - xi)
    c(VaR = var, ES = es)
  })
}

## ---------------- backtest ----------------

cond_var <- function(x, mu, om, al, be) {
  s2 <- numeric(length(x)); s2[1] <- stats::var(x)
  for (i in seq(2, length(x))) s2[i] <- om + al * (x[i - 1] - mu)^2 + be * s2[i - 1]
  s2
}

qt_std <- function(p, nu) qt(p, df = nu) * sqrt((nu - 2) / nu)

xlog <- function(cnt, p) if (cnt == 0) 0 else cnt * log(p)

kupiec_p <- function(hits, m, alpha) {
  p <- 1 - alpha
  x <- sum(hits)
  if (x == 0) return(pchisq(-2 * m * log(1 - p), 1, lower.tail = FALSE))
  if (x == m) return(NA_real_)
  pi_hat <- x / m
  lr <- -2 * ((m - x) * log(1 - p) + x * log(p) -
              (m - x) * log(1 - pi_hat) - x * log(pi_hat))
  pchisq(lr, df = 1, lower.tail = FALSE)
}

christoffersen_p <- function(hits) {
  h  <- as.integer(hits)
  h1 <- h[-1]; h0 <- h[-length(h)]
  n00 <- sum(h1 == 0 & h0 == 0); n01 <- sum(h1 == 1 & h0 == 0)
  n10 <- sum(h1 == 0 & h0 == 1); n11 <- sum(h1 == 1 & h0 == 1)
  if (n00 + n01 == 0 || n10 + n11 == 0) return(NA_real_)
  p01 <- n01 / (n00 + n01); p11 <- n11 / (n10 + n11)
  pi  <- (n01 + n11) / length(h)
  if (pi %in% c(0, 1)) return(NA_real_)
  ll0 <- xlog(n00 + n10, 1 - pi) + xlog(n01 + n11, pi)
  ll1 <- xlog(n00, 1 - p01) + xlog(n01, p01) +
         xlog(n10, 1 - p11) + xlog(n11, p11)
  pchisq(-2 * (ll0 - ll1), df = 1, lower.tail = FALSE)
}

backtest_impl <- function(r, dates, i1, W = 500L, step = 21L) {
  n <- length(r)
  bt_start <- i1 + W
  if (bt_start + step >= n)
    stop(sprintf("INSUFFICIENT_DATA: rolling backtest needs > %d returns after the break (have %d). Use a longer date range or a smaller window.", W + step, n - i1))
  oos_idx <- (bt_start + 1):n
  m_oos   <- length(oos_idx)
  actual  <- r[oos_idx]

  mk <- function() rep(NA_real_, m_oos)
  V95 <- list(normal = mk(), garch_t = mk(), evt = mk())
  V99 <- list(normal = mk(), garch_t = mk(), evt = mk())
  E95 <- mk()

  pos <- 1L
  for (t0 in seq(bt_start, n - 1L, by = step)) {
    win <- r[(t0 - W + 1):t0]
    fit <- try(ugarchfit(spec_sgarch(), data = win, solver = "hybrid"), silent = TRUE)
    if (inherits(fit, "try-error")) next
    cf <- coef(fit)
    mu <- cf[["mu"]]; om <- cf[["omega"]]; al <- cf[["alpha1"]]
    be <- cf[["beta1"]]; nu <- cf[["shape"]]
    s2_win <- cond_var(win, mu, om, al, be)
    z <- (win - mu) / sqrt(s2_win)
    g <- fit_gpd(-z)
    q95 <- pot_var_es(g, 0.95); q99 <- pot_var_es(g, 0.99)
    sd_w <- sd(win); mu_w <- mean(win)
    s2 <- om + al * (win[length(win)] - mu)^2 + be * stats::var(win)
    for (t in t0:min(t0 + step - 1L, n - 1L)) {
      s <- sqrt(s2)
      V95$normal[pos]  <- sd_w * qnorm(0.95) - mu_w
      V95$garch_t[pos] <- s * qt_std(0.95, nu) - mu
      V95$evt[pos]     <- s * q95[["VaR"]] - mu
      V99$normal[pos]  <- sd_w * qnorm(0.99) - mu_w
      V99$garch_t[pos] <- s * qt_std(0.99, nu) - mu
      V99$evt[pos]     <- s * q99[["VaR"]] - mu
      E95[pos]         <- s * q95[["ES"]] - mu
      s2 <- om + al * (r[t] - mu)^2 + be * s2
      pos <- pos + 1L
      if (pos > m_oos) break
    }
    if (pos > m_oos) break
  }

  rows <- list()
  for (lvl in c("95", "99")) {
    alpha <- if (lvl == "95") 0.95 else 0.99
    for (mname in c("normal", "garch_t", "evt")) {
      v  <- if (lvl == "95") V95[[mname]] else V99[[mname]]
      ok <- is.finite(v)
      hit <- actual[ok] < -v[ok]
      es_ratio <- if (lvl == "95" && mname == "evt" && any(hit))
        mean(E95[ok][hit]) / mean(-actual[ok][hit]) else NA_real_
      rows[[length(rows) + 1]] <- list(
        level = paste0(lvl, "%"), model = mname, n = sum(ok),
        hits = sum(hit), hit_rate_pct = 100 * mean(hit),
        expected_hits = sum(ok) * (1 - alpha),
        kupiec_p = kupiec_p(hit, sum(ok), alpha),
        christoffersen_p = christoffersen_p(hit),
        es_ratio = es_ratio,
        passes_kupiec_5pct = kupiec_p(hit, sum(ok), alpha) > 0.05
      )
    }
  }
  list(oos_start = as.character(dates[oos_idx[1]]),
       oos_end = as.character(dates[n]), oos_days = m_oos,
       window = W, refit_every = step, models = rows)
}
