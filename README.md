# volrisk-mcp

把一套可复现的金融风控管线封装成 4 个 MCP 工具，供任意 LLM Agent 调用。
能力：结构断点检测（Bai-Perron + 安慰剂）→ sGARCH/GJR 波动建模 → POT-GPD 尾部 → 703 天级滚动 VaR/ES 回测。
内核与 [tesla-volatility-evt](https://github.com/softbad123/tesla-volatility-evt)（本科毕业论文修订版复现）同源，全部数字可对照。
契约级 eval **27/27 通过**：`npm run eval`（约 3 分钟，含完整样本外回测）。

---

## Architecture

```
LLM Agent (Claude / Cursor / 任意 MCP host)
        │  stdio (MCP)
        ▼
src/index.ts ── src/tools.ts        4 tools, zod-constrained schemas
        │       src/rbridge.ts      spawn Rscript, JSON in/out,
        │                           timeout + actionable error mapping
        ▼
r/worker.R ── r/lib.R               parameterized R pipeline
        │                           (rugarch / strucchange / evd)
        ▼
data: Yahoo chart API → Tencent usfqkline fallback (CN-friendly)
```

## Tools

| tool | 做什么 | 关键输出 |
|---|---|---|
| `get_returns` | 取复权日线并算对数收益率（%），**必须先调它** | `series_id`、n、sd、年化波动、偏度峰度、数据源 |
| `detect_break` | Bai-Perron 断点（BIC 选阶）+ Brown-Forsythe + 蒙特卡洛时间安慰剂 | `break_date`、F/p、安慰剂 p、两阶段波动 |
| `fit_volatility` | 两阶段分别拟合 sGARCH(1,1)-t 与 GJR(1,1)-t | α/β/ν、持续性、半衰期、杠杆 γ 及 t 值 |
| `var_es_backtest` | POT-GPD 静态 VaR/ES（95/99/99.5）+ 滚动样本外回测（W=500，每 21 日重估），正态/GARCH-t/双层 EVT 三模型 × 两置信水平 | Kupiec/Christoffersen p 值、击穿次数、ES 校准比 |

工具设计原则（为什么模型能"一次调对"）见 [`docs/TOOL_DESIGN.md`](docs/TOOL_DESIGN.md)。

## Quickstart

前置：Node ≥ 18、R ≥ 4.3（包：`xts zoo tseries moments strucchange rugarch evd jsonlite`）。

```bash
git clone https://github.com/softbad123/volrisk-mcp.git
cd volrisk-mcp
npm install
npm run build
npm run eval        # 27 checks: live contract + frozen-fixture regression
```

接入 Claude Desktop / Cursor（`mcp.json`）：

```json
{
  "mcpServers": {
    "volrisk": {
      "command": "node",
      "args": ["C:/path/to/volrisk-mcp/dist/index.js"],
      "env": { "RSCRIPT_PATH": "C:/Program Files/R/R-4.3.2/bin/Rscript.exe" }
    }
  }
}
```

`RSCRIPT_PATH` 可省略：桥接层会依次尝试 PATH 与 `C:\Program Files\R\` 下最新版本。

然后直接对 Agent 说：

> “用工具找出 TSLA 2019-08-01 到 2025-12-31 波动结构断点，并判断机构化后尾部风险是变厚还是变薄。”

## Evaluation（两层设计）

| 层 | 怎么跑 | 测什么 |
|---|---|---|
| **契约级**（无需 LLM） | `npm run eval` | 官方 MCP client 直连 server：实时取数契约（宽容差）+ 冻结 Yahoo 夹具上的精确回归（断点 2021-03-18、BF F=15.34、安慰剂 p=0.002、703 天回测 EVT 99% 击穿 7 次 Kupiec p=0.991、正态 23/13 次）+ 错误契约 + schema 契约 |
| **端到端**（真实 LLM） | `LLM_API_KEY=... npm run eval:llm` | 给模型自然语言任务，检查①是否按正确顺序调对工具②最终回答是否包含统计上正确的结论（3 个案例：断点定位 / 尾部之问 / 不对称之问） |

最近一次契约级运行：**27/27 通过**（明细见 `eval/results.json`）。端到端层需要你自己的 API key（OpenAI 兼容接口，`LLM_BASE_URL` / `LLM_MODEL` 可配）。

## Honest notes

- 本项目为 **AI 辅助协作开发**：骨架由 AI 生成，工具 schema、错误分类法与 eval 断言值由作者设计并逐项验证；统计内核来自作者毕业论文的独立复现仓库。
- 开发中真实踩到并修掉的坑（Yahoo 403/429 反爬、腾讯普通接口返回未复权价、`usfqkline` 800 行上限需反向分页、Kupiec 概率口径等）记录在 `docs/TOOL_DESIGN.md` 第 4 节——这些就是"能发现 AI 错误"的证据。
- 数据：Yahoo 优先（含分红复权），腾讯前复权兜底（仅拆股复权、2 位小数舍入）。TSLA 无分红，两源收益率 sd 差 < 0.001pp；对分红股两源会有可见差异，输出中的 `source` 字段标明实际来源。
- 仅支持美股；仅用于学术与作品展示，**不构成投资建议**。

## License

MIT
