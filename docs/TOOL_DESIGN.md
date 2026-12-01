# 工具设计笔记（TOOL_DESIGN）

这份文档回答一个问题：**为什么这套 schema 能让模型"一次调对"，而不是靠重试碰运气。**
这也是 MCP 工具开发与"随便包个 API"的区别所在。

## 1. 最小工具面

只暴露 4 个工具，且构成一条单向工作流：

```
get_returns → detect_break → fit_volatility → var_es_backtest
```

- 不做 40 个重叠工具（那会显著降低 Agent 选择准确率）。
- 每个工具的 description 里写明**前置依赖**（"Requires series_id from get_returns"）和**禁止条件**（"If break_found is false, do NOT call fit_volatility"）——把编排规则写进工具自描述，而不是指望模型记住 system prompt。
- 慢工具明确标注耗时（"about 1 minute"），让 Agent 能向用户解释等待。

## 2. 约束式参数设计

用 zod 把"模型容易猜错的东西"全部约束死：

| 参数 | 约束 | 防的错 |
|---|---|---|
| `start` / `end` | 正则 `YYYY-MM-DD` | 模型爱写 `2019/08/01` 或 `Aug 2019` |
| `series_id` | 正则 `TICKER_日期_日期` | 模型爱编造 "tsla" 或 "1" 当 id |
| `n_sim` | 整数 100–5000，默认 1000 | 防模型传 1e6 把 R 跑死 |
| `window` | 250–1000，默认 500 | 防窗口小于 GARCH 收敛所需样本 |
| `refit_every` | 5–63，默认 21 | 防逐日重估（耗时 ×21） |

每个参数带 `.describe()`，默认值即论文口径——模型不传参数也能得到可发表的结果。

## 3. 可行动的错误分类法

错误不是字符串，是**给 Agent 的下一步指令**：

| code | 触发 | message 告诉 Agent 做什么 |
|---|---|---|
| `SERIES_NOT_FOUND` | 未先取数 | "Call get_returns first (it returns a series_id)" |
| `INSUFFICIENT_DATA` | 样本太短 | 给出所需最小样本量 + "Widen the date range" |
| `NO_BREAK` | BIC 选 0 断点 | "Inspect detect_break output first"（阻止无意义下游调用） |
| `DATA_FETCH_ERROR` | 两数据源都失败 | 检查 ticker / 等待限流恢复 |
| `TIMEOUT` | R 超时 | "Try a shorter range or fewer placebo simulations" |
| `R_NOT_FOUND` | 环境缺 R | 给出完整 install.packages 命令 |
| schema 拒绝 | 参数格式错 | zod 在进 R 之前 2ms 内拒绝，附正确格式示例 |

对照：一个返回 `"Error: subscript out of bounds"` 的工具会让 Agent 陷入盲目重试循环；上表每一行都给出恢复路径。

## 4. 开发中真实踩到并修掉的坑（审计痕迹）

1. **Yahoo 反爬**：chart API 对 R 默认 UA 返回 403，对 Node fetch 返回 JS 挑战页，cookie+crumb 流程也 403/429。→ 实现腾讯 `usfqkline` 兜底（国内网络反而更稳）。
2. **腾讯普通 `fqkline` 接口是陷阱**：`qfqday` 字段为空、`day` 返回**未复权**原始价——直接用它算收益率会在 2020 年 5:1 拆股日得到 −160.9% 的假收益（= ln(1/5)）。必须用美股专用 `usfqkline` 端点。这个坑是 eval 的 sd 断言（6.18 vs 4.11）抓出来的。
3. **`usfqkline` 800 行上限**：请求 2000 行返回 null，且忽略起始日期、只从截止日往前取 N 行。→ 反向分页拼接（每页 800，直到覆盖起始日）。
4. **Kupiec 概率口径**（继承自论文复现）：LR 公式代入的是击穿概率 1−α，不是置信水平 α；x=0 需解析式、0·log0 := 0。
5. **t 分位数标准化**（同上）：rugarch 的 std 是单位方差 t，分位数须乘 √((ν−2)/ν)。
6. **`uGARCHfit@fit$se.coef` 无名字**：须按 coef() 顺序恢复命名。

## 5. 两层 eval 的设计理由

- **契约级**（`npm run eval`，无 LLM）：把"工具本身对不对"与"模型会不会用"解耦。实时取数用宽容差（数据源可替换），精确回归用**冻结的 Yahoo 夹具**（`eval/fixtures/`）——网络波动、数据商舍入都不影响回归判定。断言值全部来自论文复现仓库的公开数字，任何人可对照。
- **端到端**（`npm run eval:llm`）：只测两件事——工具调用序列是否正确、最终结论是否统计正确（正则匹配关键数字与结论词）。不测文风，不测废话。

当前状态：契约级 27/27 通过；端到端 3 案例已备好，需运行者自备 API key。
