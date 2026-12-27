<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./assets/banner-zh-dark.svg">
  <source media="(prefers-color-scheme: light)" srcset="./assets/banner-zh-light.svg">
  <img alt="MemoryLite" src="./assets/banner-zh-dark.svg" width="840">
</picture>

<br/>

<p>
  <a href="https://github.com/Achivily/MemoryLite/actions/workflows/ci.yml">
    <img src="https://img.shields.io/github/actions/workflow/status/Achivily/MemoryLite/ci.yml?branch=main&style=flat-square&logo=githubactions&logoColor=white&label=CI" alt="CI Status"/>
  </a>
  <a href="https://nodejs.org">
    <img src="https://img.shields.io/badge/Node.js-%3E%3D22.13-339933?style=flat-square&logo=node.js&logoColor=white" alt="Node.js >= 22.13"/>
  </a>
  <a href="https://www.typescriptlang.org">
    <img src="https://img.shields.io/badge/TypeScript-Strict%20ESM-3178C6?style=flat-square&logo=typescript&logoColor=white" alt="TypeScript"/>
  </a>
  <a href="docs/BENCHMARKS.md">
    <img src="https://img.shields.io/badge/%E4%B8%8A%E4%B8%8B%E6%96%87%E8%8A%82%E7%9C%81-98%25-10b981?style=flat-square" alt="上下文节省 98%"/>
  </a>
  <a href="#它具体帮你做什么">
    <img src="https://img.shields.io/badge/%E6%9C%AC%E5%9C%B0%E5%AD%98%E5%82%A8-SQLite-0ea5e9?style=flat-square&logo=sqlite&logoColor=white" alt="本地 SQLite"/>
  </a>
  <a href="LICENSE">
    <img src="https://img.shields.io/badge/License-MIT-64748b?style=flat-square" alt="MIT License"/>
  </a>
</p>

<p>
  <a href="README.md">English</a> ·
  <strong>简体中文</strong> ·
  <a href="#30-秒装好就能用">快速上手</a> ·
  <a href="#实测数据">实测数据</a> ·
  <a href="docs/ARCHITECTURE.md">技术细节</a>
</p>

</div>

---

当你给 Claude Code、Cursor、Windsurf 或 Codex 接上五六个 MCP 工具后，很快就会遇到两个头疼的问题：

1. **还没开始干活，上下文窗口就已经被吃掉一大半。** 150 个工具的参数说明一加载就要占掉约 4.6 万 tokens；中间查一次报错日志或数据库，又塞进来 2 万 tokens。
2. **一换新窗口，AI 立马失忆。** 昨天刚定好的代码规范、踩了半天修好的坑，隔天或者触发一次上下文压缩，AI 又忘得一干二净，只能重新讲一遍。

**MemoryLite 安安静静地待在你的 AI 编程工具和所有 MCP 服务中间。** 全部数据只存在你电脑里的一个 SQLite 文件里——不用 Docker、不用注册云账号、装包也不编译任何 C++ 扩展。

<div align="center">
<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./assets/workflow-zh-dark.svg">
  <source media="(prefers-color-scheme: light)" srcset="./assets/workflow-zh-light.svg">
  <img alt="使用 MemoryLite 前后对比" src="./assets/workflow-zh-dark.svg" width="840">
</picture>
</div>

---

## 它具体帮你做什么

- **工具平时收进抽屉，用哪个拿哪个。** 不管你挂了多少个 MCP 服务，AI 面前永远只有 6 个极轻的入口（总共约 939 tokens）。需要什么能力，现搜现查参数。
- **用到才启动，闲着自动关。** 工具清单提前缓存在本地，启动瞬间几乎 0 耗时；真正调某个服务时才拉起进程，闲置几分钟后自动关掉省内存。
- **长日志自动拦住，不撑爆对话窗口。** 遇到几十 KB 的构建日志或查询结果，MemoryLite 会把原文存进本地库，只给 AI 看精简预览（开头、结尾、报错行）和一个编号，想看细节随时按关键词精准捞出。
- **干活顺手记，遇到老问题主动提醒。** 调工具踩的坑、项目里的关键决定都会自动按项目和分支存好，并关联到对应文件与函数名；下次 AI 搜相关工具或遇到报错，以前记下的注意事项会直接冒出来提醒。
- **密钥自动打码。** 任何 API Key、GitHub Token、JWT、私钥和数据库密码在写盘前都会自动替换掉，绝不明文落库。

---

## 30 秒装好就能用

唯一前提：**Node.js 22.13 及以上**（直接用 Node 自带的 SQLite，安装极快不报错）。

### 第一步：下载并安装命令

```bash
git clone https://github.com/Achivily/MemoryLite.git
cd MemoryLite
npm install && npm run build
npm link
```

### 第二步：一键导入你现有的 MCP 配置

它会自动扫描本机 Claude Code、Cursor、Windsurf、Claude Desktop 和 Antigravity 里已经配好的 MCP 服务：

```bash
memorylite init            # 生成本地配置和 SQLite 数据库
memorylite import          # 先看看扫描到了哪些服务（只预览不改文件）
memorylite import --apply  # 自动备份原配置，并统一接管到 MemoryLite
memorylite sync            # 把各服务的工具清单缓存到本地
```

如果你想手动一个个加服务，也很简单：

```bash
# 本地命令启动的 MCP 服务
memorylite add github -- npx -y @modelcontextprotocol/server-github

# 数据库可以顺手加个只读保护，防 AI 误删表
memorylite add postgres --policy readonly -- npx -y @modelcontextprotocol/server-postgres "$DATABASE_URL"

# 远程 HTTP / SSE MCP 服务
memorylite add linear --url https://mcp.linear.app/sse

memorylite sync
```

### 第三步：在你的 AI 编程工具里填上唯一入口

如果上一步没用 `--apply` 自动改写，只需要把下面这 6 行粘进你的 MCP 配置文件：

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

搞定！重新打开你的 AI 编程工具，就能直接开始省 Token、不断片地干活了。

---

## 几个很顺手的小工具

### 本地可视化面板（`memorylite ui`）
打开 `http://127.0.0.1:3848`，可以直观看到累计省了多少 Token、随时搜索和增删本地记忆、查看已缓存的工具清单以及项目里的文件/实体关系图（仅本机可访问）。

```bash
memorylite ui
```

### 防失忆钩子（适合 Claude Code 等工具）
每次新开对话自动递上一份不到 400 tokens 的项目近况摘要，每次上下文压缩前自动拍个快照存档：

```bash
memorylite hooks install --agent claude-code
# 其他工具可以生成通用 Shell 脚本：
memorylite hooks install --agent generic
```

### 导出成普通 Markdown 笔记
想用编辑器直接翻看，或者放进 Git 备份自己的项目记忆？

```bash
memorylite export --dir ./memories
```

---

## 实测数据

下面所有数字都不是估算，直接在你的电脑上跑 `npm run bench` 就能复现（[查看完整评测报告](docs/BENCHMARKS.md)）：

| 场景 | 不用 MemoryLite | 用上 MemoryLite | 实际效果 |
| :--- | :---: | :---: | :---: |
| 挂载 5 个服务、150 个工具（首轮加载） | 46,514 tokens | **939 tokens** | **立省 97.98%** |
| 工具返回 73 KB 构建报错日志 | 19,916 tokens | **500 tokens** | **立省 97.49%** |
| 在 150 个英文工具里搜目标（含中文提问） | — | **Top-3 100%**（首位 95%） | **2.35 ms 响应** |
| 在约 300 条噪音记录里找历史记忆（8 类测试） | — | **Recall@3 100%** | **3.05 ms 响应** |
| 本地写入速度与冷启动耗时 | — | **8,294 条/秒** | **1.26 ms 启动** |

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
如果你希望日常高频工具免去搜索步骤、长尾工具继续按需加载，可以这样启动：

```bash
memorylite serve --mode hybrid
```

然后在 `~/.memorylite/config.json` 的 `proxy.pinnedTools` 里写上想固定的工具名（例如 `["github__create_pull_request"]`）。

### 多个 Agent 共用同一个本地网关（HTTP 模式）
```bash
memorylite serve --transport http --port 3847
# MCP 地址：http://127.0.0.1:3847/mcp
# 如需非本机访问，必须通过 --token <密钥> 开启鉴权
```

### 可选接入本地 Ollama / 兼容 OpenAI 的向量模型
默认开箱纯离线、无需下载任何模型；如果你想叠加本地神经向量模型，改一下 `~/.memorylite/config.json` 即可（断网会自动回退）：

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
memorylite import [--apply]           # 扫描并迁移 Claude / Cursor / Windsurf / Antigravity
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

## 本地开发与验证

```bash
npm run typecheck   # TypeScript 严格类型检查
npm run build       # 构建产物与 CLI
npm test            # 运行 35 项单元、安全与端到端测试
npm run bench       # 复现本机实测基准
```

想了解底层实现可以看 [架构设计](docs/ARCHITECTURE.md)，安全说明见 [SECURITY.md](SECURITY.md)，欢迎通过 [CONTRIBUTING.md](CONTRIBUTING.md) 参与共建。

## 开源协议

[MIT](LICENSE) © 2026 VeyFlux
