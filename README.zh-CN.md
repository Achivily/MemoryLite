<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./assets/banner-zh-dark.svg">
  <source media="(prefers-color-scheme: light)" srcset="./assets/banner-zh-light.svg">
  <img alt="MemoryLite" src="./assets/banner-zh-dark.svg" width="840">
</picture>

<br/>

<p>
  <a href="https://github.com/Achivily/MemoryLite/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/Achivily/MemoryLite/ci.yml?branch=main&style=flat-square&logo=githubactions&logoColor=white&label=CI" alt="CI Status"/></a>
  <a href="https://nodejs.org"><img src="https://img.shields.io/badge/Node.js-%3E%3D22.16-339933?style=flat-square&logo=node.js&logoColor=white" alt="Node.js >= 22.16"/></a>
  <a href="https://www.typescriptlang.org"><img src="https://img.shields.io/badge/TypeScript-Strict%20ESM-3178C6?style=flat-square&logo=typescript&logoColor=white" alt="TypeScript"/></a>
  <a href="docs/BENCHMARKS.md"><img src="https://img.shields.io/badge/%E4%B8%8A%E4%B8%8B%E6%96%87%E8%8A%82%E7%9C%81-98%25-10b981?style=flat-square" alt="上下文节省 98%"/></a>
  <a href="#为什么用-memorylite"><img src="https://img.shields.io/badge/%E6%9C%AC%E5%9C%B0%E5%AD%98%E5%82%A8-SQLite-0ea5e9?style=flat-square&logo=sqlite&logoColor=white" alt="本地 SQLite"/></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-MIT-64748b?style=flat-square" alt="MIT License"/></a>
</p>

<p>
  <a href="README.md">English</a> ·
  <strong>简体中文</strong> ·
  <a href="#一键安装">一键安装</a> ·
  <a href="#支持哪些-agent">支持的 Agent</a> ·
  <a href="#一键接入mcpjson">.mcp.json</a> ·
  <a href="#实测数据">实测数据</a>
</p>

<h3>把 MCP 上下文占用压掉 98%，同时给你的 AI 编程工具加上自动本地记忆。</h3>

<p>
  <img src="./assets/demo.gif" alt="MemoryLite 前后上下文占用动态对比 — 从 66,430 tokens 降至 1,439 tokens（节省 97.8%）" width="840"/>
</p>

</div>

---

## 一键安装

唯一前提：**Node.js 22.16+**（直接用 Node 自带的 SQLite + FTS5，无需 Docker、无需云账号、无需 C++ 编译）。

```bash
curl -fsSL https://raw.githubusercontent.com/Achivily/MemoryLite/main/scripts/install.sh | bash
```

装完后 10 秒接管现有 MCP 配置：

```bash
memorylite init            # 生成本地配置与 SQLite 数据库
memorylite import --apply  # 自动扫描并接管现有 MCP 服务（自动备份原文件）
memorylite sync            # 提前缓存工具清单，之后按需唤醒
```

<details>
<summary>想用 git 手动安装？点这里</summary>

```bash
git clone https://github.com/Achivily/MemoryLite.git
cd MemoryLite
npm install && npm run build && npm link
```

</details>

---

## 支持哪些 Agent

MemoryLite 遵循标准 MCP 协议（支持 `stdio` 和 `Streamable HTTP`），主流 AI 编程工具全部开箱即用：

| Agent / IDE | 接入方式 | 一键导入配置 | 防失忆钩子 |
| :--- | :---: | :---: | :---: |
| **Claude Code** | `stdio` / `HTTP` | ✅ | ✅（`SessionStart` + `PreCompact`） |
| **OpenCode** | `stdio` / `HTTP` | ✅（`--file`） | ✅（通用 Shell 钩子） |
| **Cursor** | `stdio` / `HTTP` | ✅ | ✅（通用 Shell 钩子） |
| **Windsurf** | `stdio` / `HTTP` | ✅ | ✅（通用 Shell 钩子） |
| **Codex CLI** | `stdio` / `HTTP` | ✅（`--file`） | ✅（通用 Shell 钩子） |
| **Cline / Roo Code** | `stdio` / `HTTP` | ✅（`--file`） | ✅（通用 Shell 钩子） |
| **Antigravity** | `stdio` / `HTTP` | ✅ | ✅（通用 Shell 钩子） |
| **VS Code Copilot** | `stdio` / `HTTP` | ✅（`--file`） | ✅（通用 Shell 钩子） |

---

## 一键接入（`.mcp.json`）

在项目根目录新建 `.mcp.json`（或直接复制 [`.mcp.json.example`](.mcp.json.example)），即可让 Claude Code、OpenCode、Cursor 一键接入：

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

如果想手动添加上游 MCP 服务（不用 `memorylite import`）：

```bash
# 本地 stdio MCP 服务
memorylite add github -- npx -y @modelcontextprotocol/server-github

# 数据库加只读保护，防止误删误改
memorylite add postgres --policy readonly -- npx -y @modelcontextprotocol/server-postgres "$DATABASE_URL"

# 远程 HTTP / SSE MCP 服务
memorylite add linear --url https://mcp.linear.app/sse

memorylite sync
```

---

## 为什么用 MemoryLite？

<div align="center">
<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./assets/workflow-zh-dark.svg">
  <source media="(prefers-color-scheme: light)" srcset="./assets/workflow-zh-light.svg">
  <img alt="使用 MemoryLite 前后对比" src="./assets/workflow-zh-dark.svg" width="840">
</picture>
</div>

- **工具平时收在抽屉里，用哪个拿哪个。** 150 个工具不再一上来就吃掉 `46,514 tokens`，AI 面前只有 6 个极轻入口（`939 tokens`），需要时现搜现看参数。
- **用到才启动，闲着自动关。** 上游 MCP 服务调用时才拉起，闲置几分钟自动回收释放内存。
- **长日志自动拦住，绝不撑爆窗口。** 遇到 73 KB 构建日志或大查询，原文先存本地 SQLite，只回传 `500 tokens` 重点预览（开头、结尾、报错行）和检索编号。
- **干活顺手记，换窗口不失忆。** 踩过的坑、拍过的板、报错原因自动存本地；第二天新开会话或搜索相关工具时，历史提醒直接跟着冒出来。
- **密钥自动打码。** API Key、GitHub Token、JWT、私钥和数据库密码在写盘前自动脱敏，绝不明文落库。

---

## 实测数据

全部数字由本机真实跑出，随时运行 `npm run bench` 即可复现（[查看完整评测](docs/BENCHMARKS.md)）：

| 场景 | 不用 MemoryLite | 用上 MemoryLite | 实际效果 |
| :--- | :---: | :---: | :---: |
| 挂载 5 个服务、150 个工具（首轮加载） | 46,514 tokens | **939 tokens** | **立省 97.98%** |
| 工具返回 73 KB 构建报错日志 | 19,916 tokens | **500 tokens** | **立省 97.49%** |
| 150 个英文工具里搜目标（含中文提问） | — | **Top-3 100%**（首位 95%） | **2.35 ms 响应** |
| 约 300 条噪音记录里找历史记忆（8 类测试） | — | **Recall@3 100%** | **3.05 ms 响应** |
| 本地写入速度与冷启动耗时 | — | **8,294 条/秒** | **1.26 ms 启动** |

---

## 几个很顺手的小工具

- **本地可视化面板**：运行 `memorylite ui` 打开 `http://127.0.0.1:3848`，实时查看累计省了多少 Token、检索本地记忆、浏览工具目录与项目实体关系图。
- **防失忆钩子**：运行 `memorylite hooks install --agent claude-code`，新会话自动注入 `<400 tokens` 项目简报，上下文压缩前自动存档快照。
- **导出成 Markdown 笔记**：运行 `memorylite export --dir ./memories`，一键把本地记忆导出为干净可读、适合 Git 管理的 Markdown 文件。

---

## AI 看到的 6 个工具

| 工具名 | 干什么用 |
| :--- | :--- |
| `ml_discover` | 按意图搜工具（中英文都行），顺带把相关的历史坑点一起带出来。 |
| `ml_inspect` | 只查这一个目标工具的参数格式，不浪费多余上下文。 |
| `ml_invoke` | 真正执行工具（按需启动服务、自动拦住超长日志、自动记下有价值的结论和报错）。 |
| `ml_recall` | 先看简短记忆目录，挑中哪条再展开全文或查日志里的某几行。 |
| `ml_remember` | 手动记下重要决定、踩坑经验、个人偏好或待办，支持用新决定覆盖旧结论。 |
| `ml_session` | 一键拿新会话简报、存阶段快照、看省了多少 Token，或删掉不需要的记忆。 |

---

<details>
<summary><strong>进阶用法：固定常用工具、HTTP 共享网关、接入 Ollama 与完整命令列表</strong></summary>

### 把最常用的两三个工具直接钉在外面（`hybrid` 模式）
高频工具免去搜索步骤、长尾工具继续按需加载：

```bash
memorylite serve --mode hybrid
```

在 `~/.memorylite/config.json` 的 `proxy.pinnedTools` 里填入工具名即可（例如 `["github__create_pull_request"]`）。

### 多个 Agent 共用同一个本地网关（HTTP 模式）
```bash
memorylite serve --transport http --port 3847
# MCP 地址：http://127.0.0.1:3847/mcp
# 如需非本机访问，必须通过 --token <密钥> 开启鉴权
```

### 可选接入本地 Ollama / 兼容 OpenAI 的向量模型
默认 100% 离线免下载；如需叠加本地神经向量模型，修改 `~/.memorylite/config.json` 即可（断网自动回退）：

```json
{
  "embedding": {
    "provider": "ollama",
    "baseUrl": "http://127.0.0.1:11434",
    "model": "nomic-embed-text"
  }
}
```

### 常用命令速查
```bash
memorylite init                       # 初始化配置文件和本地数据库
memorylite import [--apply]           # 扫描并迁移已有 MCP 客户端配置
memorylite add <id> -- <cmd...>       # 添加 stdio 上游服务
memorylite add <id> --url <url>       # 添加 HTTP / SSE 上游服务
memorylite remove <id>                # 移除上游服务
memorylite list                       # 查看已配服务和缓存的工具数
memorylite sync [serverId]            # 刷新本地工具缓存
memorylite serve [--transport http]   # 启动代理服务（默认 stdio）
memorylite remember "<内容>"           # 终端随手记一条记忆
memorylite recall "<关键词>"           # 终端检索本地记忆
memorylite brief                      # 打印精简项目简报
memorylite export --dir ./memories    # 导出成可读 Markdown 笔记
memorylite hooks install              # 安装防失忆钩子
memorylite stats                      # 查看累计省下的 Token 统计
memorylite ui                         # 打开本地可视化面板（127.0.0.1:3848）
memorylite doctor                     # 自检运行环境和数据库健康度
```

</details>

---

## 本地开发与文档

```bash
npm run typecheck && npm run build && npm test && npm run bench
```

更多说明见 [架构设计](docs/ARCHITECTURE.md)、[评测细节](docs/BENCHMARKS.md)、[安全说明](SECURITY.md) 与 [贡献指南](CONTRIBUTING.md)。

## 开源协议

[MIT](LICENSE) © 2026 VeyFlux
