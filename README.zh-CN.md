# MemoryLite

> **面向 AI Coding Agent 的本地优先渐进式 MCP 代理与零失忆记忆引擎。**  
> 将多上游 MCP 工具的上下文 Token 税压缩 **98.0%**，用超长输出防爆盾将冗长日志压降 **97.5%**，并在 **<3.5ms** 内自动召回项目决策、历史踩坑与多跳代码关联——零云端依赖、零 C++ 原生编译。

[English](README.md) · [简体中文](README.zh-CN.md) · [架构设计](docs/ARCHITECTURE.md) · [实测基准](docs/BENCHMARKS.md)

[![CI](https://github.com/Achivily/MemoryLite/actions/workflows/ci.yml/badge.svg)](https://github.com/Achivily/MemoryLite/actions/workflows/ci.yml)
[![Node >=22.13](https://img.shields.io/badge/node-%3E%3D22.13-brightgreen.svg)](https://nodejs.org)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

---

## 为什么做 MemoryLite？

目前开源生态里的同类工具大多只解决了**一半**问题：

- **纯 MCP 懒加载代理**（如 `lazy-mcp`、`metamcp`）：只做工具延迟加载，**没有记忆引擎**——无法沉淀工具调用洞察、无法拦截动辄几十 KB 的超长输出、无法解决跨会话失忆。
- **纯记忆 MCP Server**（如 `claude-mem`、`memento`、`mcp-memory-service`）：只做记忆读写，**不是 MCP 代理**——自身反而会多占一截工具上下文，更管不到你挂载的其他十几个上游 MCP Server。

**MemoryLite 把「渐进式 MCP 代理」与「零失忆认知记忆引擎」合二为一**，作为唯一本地入口挡在 AI Coding Agent（Claude Code / Cursor / Windsurf / Codex / Cline / Antigravity）和所有上游 MCP Server 之间：

| 核心能力 | 直连多个 MCP | 普通懒加载代理 | 普通记忆 MCP | **MemoryLite** |
| :--- | :---: | :---: | :---: | :---: |
| 95%+ MCP Schema 上下文压缩（固定 6 原语） | ❌ | ✅ | ❌ | ✅（**实测 97.98%**） |
| Hybrid Pin 混合透传模式（高频工具免发现） | — | ⚠️ 极少 | ❌ | ✅ |
| 离线目录缓存 + 懒启动 + 闲置子进程自动回收 | ❌ | ⚠️ 部分 | ❌ | ✅ |
| **超长输出防爆盾**（73KB 日志 → 500 tokens + FTS5 落盘） | ❌ | ❌ | ❌ | ✅（**实测省 97.49%**） |
| **被动自动记忆捕获**（拦截上游工具调用与报错） | ❌ | ❌ | ⚠️ 仅钩子 | ✅（代理拦截 + 钩子双轨） |
| **调前/报错自动注入历史坑点**（Just-in-Time Recall） | ❌ | ❌ | ❌ | ✅ |
| 四路混合检索（代码/中文 BM25 + 向量 + 2-Hop 图谱 + 遗忘衰减） | ❌ | ❌ | ⚠️ 部分 | ✅（**P95 < 3ms**） |
| 3 层渐进式披露（`index` → `timeline` → `full` + 硬预算） | ❌ | ❌ | ⚠️ 部分 | ✅ |
| 双时态冲突覆盖（`supersedes` 淘汰过时决策） | ❌ | ❌ | ⚠️ 极少 | ✅ |
| 写入前自动密钥脱敏（API Key / JWT / PEM / DB 密码） | ❌ | ❌ | ⚠️ 极少 | ✅ |
| 零原生 C++ 编译依赖（Node 内置 `node:sqlite` WAL + FTS5） | ✅ | ✅ | ❌ 常卡 `node-gyp` | ✅ |
| 内置本地 Web Studio 控制台 + Markdown 镜像导出 | ❌ | ⚠️ 重型 Docker | ⚠️ 独立服务 | ✅（单包直启，0 Docker） |

---

## 真实可复现性能基准

直接运行 `npm run bench` 即可在本机复现（Node.js v24 + 内置 `node:sqlite`，完整数据见 [docs/BENCHMARKS.md](docs/BENCHMARKS.md)）：

- **97.98% Schema 上下文降幅**：5 个上游服务器共 150 个真实复杂度工具，从 **46,514 tokens 压缩至 939 tokens**（每轮会话净省 **45,575 tokens**）。
- **97.49% 超长输出防爆盾节流**：73 KB CI 报错日志从 **19,916 tokens 压降至 500 tokens**，同时保留头尾与报错关键行，完整原文自动落盘 FTS5 随时 `excerpt_query` 精准定位。
- **100% Top-3 双语工具发现命中率**（150 英文工具目录 + 20 条中英混合查询，Top-1 `95.0%`，MRR `0.9750`，**P50 1.59ms / P95 2.55ms**）。
- **100% Recall@3 & Recall@5 记忆召回率**（约 300 条噪音语料下覆盖 8 大维度：英文语义、中文踩坑、`camelCase` 代码符号、2-Hop 知识图谱多跳、冲突覆盖、分支隔离、时间过滤与 Artifact 精确片段定位，**P50 2.73ms / P95 3.43ms**）。
- **7,888.2 memories/sec** 本地 SQLite WAL 写入吞吐，冷启动初始化仅 **1.44ms**。

---

## 30 秒极速上手

### 1. 安装与构建
仅需 **Node.js >= 22.13**（原生内置 `node:sqlite`，告别 C++ 编译报错）：

```bash
git clone https://github.com/Achivily/MemoryLite.git
cd MemoryLite
npm install && npm run build
npm link   # 注册全局 memorylite 命令
```

### 2. 初始化并一键接管现有 MCP 配置
支持自动扫描 Claude Code、Cursor、Windsurf、Claude Desktop、Antigravity 现有配置：

```bash
# 初始化 ~/.memorylite/config.json 与 SQLite WAL 数据库
memorylite init

# 预览发现的上游 MCP Server（安全 dry-run）
memorylite import

# 一键导入并改写客户端配置为 MemoryLite 统一入口（自动备份原文件！）
memorylite import --apply

# 拉取上游工具目录建立本地索引（之后冷启动 0 子进程，调用时才懒启动）
memorylite sync
```

也可手动添加任意 `stdio` 或 `Streamable HTTP / SSE` 上游服务器：

```bash
memorylite add github -- npx -y @modelcontextprotocol/server-github
memorylite add postgres --policy readonly -- npx -y @modelcontextprotocol/server-postgres "$DATABASE_URL"
memorylite add linear --url https://mcp.linear.app/sse
memorylite sync
```

### 3. 接入任意 AI Coding Agent

只需在 Claude Code / Cursor / Windsurf / Codex / Cline / Antigravity 中配置这**唯一一个** MCP 入口：

```json
{
  "mcpServers": {
    "memorylite": {
      "command": "memorylite",
      "args": ["serve"]
    }
  }
}
```

多 Agent 共享常驻网关（Streamable HTTP 模式）：

```bash
memorylite serve --transport http --port 3847
# MCP 端点：http://127.0.0.1:3847/mcp
```

### 4. 安装防压缩失忆钩子（推荐）

在新会话启动（`SessionStart`）时自动注入 `<400` tokens 精简项目简报，在上下文压缩（`PreCompact`）前自动存档检查点：

```bash
memorylite hooks install --agent claude-code
# 或生成通用 Shell 钩子：
memorylite hooks install --agent generic
```

### 5. 打开本地 Web Studio 控制台

实时查看累计节省 Token 数、测试四路混合检索、浏览工具目录与交互式本地知识图谱（仅监听 `127.0.0.1`）：

```bash
memorylite ui
# 访问 http://127.0.0.1:3848
```

---

## 暴露给 Agent 的 6 个极简原语工具

| 原语工具 | 职责 |
| :--- | :--- |
| `ml_discover` | 按需混合搜索上游 MCP 工具（不塞冗长 Schema），并同步返回高相关历史记忆微卡片（JIT Recall）。 |
| `ml_inspect` | 按需获取单个目标工具的瘦身版 JSON Schema、最近一次成功调用参数模板及历史踩坑提示。 |
| `ml_invoke` | 经安全策略校验后懒启动上游并执行；超长输出自动触发防爆盾落盘，高信号结果与报错自动沉淀记忆。 |
| `ml_recall` | 3 层渐进式记忆召回（`index` 索引 → `timeline` 时序链 → `full` 全文/片段精确提取），严格遵守 `max_tokens` 硬预算。 |
| `ml_remember` | 写入 `decision` / `gotcha` / `fact` / `procedure` / `preference` / `task` 记忆，内置密钥脱敏、自动去重、实体图谱建边与 `supersedes` 冲突覆盖。 |
| `ml_session` | 拉取 `<400` tokens 项目简报（`brief`）、保存防失忆检查点（`checkpoint`）、查看省流遥测与上游状态（`status`）、或遗忘记忆（`forget`）。 |

---

## 本地校验与测试

```bash
npm run typecheck   # 严格 TypeScript 类型检查
npm run build       # 构建 ESM 产物与 CLI
npm test            # 单元测试 + 集成测试 + 真实多上游 Stdio / HTTP 端到端测试
npm run bench       # 复现压缩率、防爆盾、工具搜索与记忆召回性能基准
```

---

## 开源协议

[MIT](LICENSE) © 2026 VeyFlux (Achivily)
