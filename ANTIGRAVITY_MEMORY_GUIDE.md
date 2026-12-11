# Personal Memory 共享记忆系统接入与架构说明（供另一台电脑的 Antigravity 阅读）

本文档用于向另一台电脑上的 Antigravity 介绍用户目前正在使用的自建跨端长期记忆系统 `personal-memory`，包含系统架构、数据分层、MCP 工具规范、自动化流水线以及在新设备上接入或协同的配置方式。

---

## 1. 系统定位与核心架构

`personal-memory` 是一套透明、本地优先、无黑箱的个人长期记忆服务（2026-11-24 上线，已替代原 ReMe），用于跨 Antigravity、Codex 和 DSH 三个客户端统一维护长期记忆。

- **技术栈**：Node.js v24 + TypeScript，基于 Node 24 原生 `node:sqlite` 与原生 Zstd 解压，通过 `@modelcontextprotocol/sdk` 提供 Streamable HTTP MCP 接口。
- **主机项目路径**：`~/personal-memory`（或你克隆仓库的本地路径）
- **默认监听地址**：`http://127.0.0.1:2433`（跨机部署时可通过 Synology NAS Docker + Tailscale 暴露为 `http://<Tailscale-IP>:2433`）
- **HTTP 端点**：
  - `POST/GET/DELETE /mcp`：Streamable HTTP MCP 入口（若服务端配置了 `MEMORY_AUTH_TOKEN`，需携带 `Authorization: Bearer <TOKEN>`）。
  - `GET /`：内置零依赖暗色 Web 界面，可直接浏览目录、搜索、在线编辑 Markdown 笔记并查看变更日志（对应 `/api/tree`、`/api/search`、`/api/note`、`/api/changelog`）。
  - `GET /health`：健康检查，返回鉴权状态与当前记忆库统计信息。

---

## 2. 数据分层与检索机制

底层记忆全部以纯 Markdown + YAML Frontmatter 存储，索引完全可丢弃重建：

1. **长期沉淀层（`data/digest/`）**：高信噪比、持续维护的结构化长期记忆，按作用域划分为三个活跃子目录与一个归档目录：
   - `digest/personal/`：跨项目个人画像、通用沟通与证据偏好、活跃项目总览、跨项目通用原则。
   - `digest/projects/`：按具体项目或核心工作领域聚合的规范、实操手册与内部机制。
   - `digest/reference/`：不隶属于单一自建项目的外部平台规律与通用工具参考。
   - `digest/archive/`：已停用或被替代系统的历史归档文档（不进入 `memory_index`、默认 `memory_search` 与每日自动整理，仍可通过 `memory_read` 或 Web 端查看）。
   - 每篇笔记包含 YAML Frontmatter：`name`、`description`、`kind`、`memory_tags`（及更新时间戳 `updated_at`）。
2. **每日增量层（`data/daily/`）**：按日期存放的短期日志与会话要点，由后台采集器自动抽取或通过 MCP 显式写入。
3. **可重建索引层（`state/index.sqlite`）**：
   - 使用中文双字分词 FTS5 全文检索 + 云端向量 Embedding 混合检索。
   - 当前检索权重配置（`config.json`）：`vectorWeight: 0.6`、`ftsWeight: 0.4`、`digestBoost: 1.6`、`defaultLimit: 5`、`maxSnippetChars: 600`。
   - 删掉 `state/` 目录后可通过 `node dist/cli.js reindex` 从 `data/` 下的 Markdown 秒级重建。

---

## 3. MCP 工具面与三层渐进式披露规则

服务端仅暴露 5 个安全工具（破坏性删除不进入日常 MCP 工具面，需在 Web UI 或本地文件系统执行）：

| 工具名 | 用途 | 核心参数 |
| :--- | :--- | :--- |
| `memory_index` | **第一层**：获取活跃 `digest/` 轻量清单（`personal` / `projects` / `reference`，排除 `archive`） | 无 |
| `memory_search` | **第二层**：混合检索，默认优先命中活跃 `digest/`（排除 `archive`，不足时回退 `daily/`），返回截断片段 | `query`（必填）、`scope`（`digest`/`daily`/`all`）、`limit`（1–15，默认 5） |
| `memory_read` | **第三层**：按相对路径读取指定 Markdown 原文（含 `archive`） | `path`（如 `digest/personal/user-profile-overview.md`） |
| `memory_write_daily` | 向 `daily/` 写入一条精简日志 | `slug`、`name`、`description`、`body`、可选 `tags`、`date`（`YYYY-MM-DD`） |
| `memory_update_digest` | 创建或更新 `digest/{personal\|projects\|reference\|archive}/<file>.md` | `path`（需匹配该正则）、`name`、`description`、`body`、可选 `kind`、`tags` |

### Agent 使用规范

- **检索策略**：当问题涉及既有项目约定、历史技术决定或个人工作流时，优先按“目录清单 → 定向检索 → 按需读全文”的三层顺序调用，避免一次性把大量无关笔记塞进上下文。检索结果作为背景证据自然融入回答，禁用“根据你的记忆 / Based on your memories”等生硬检索口吻；未命中时如实说明。
- **写入克制**：长期记忆只记录稳定模式、偏好、长期特征与跨会话项目边界，不记录零碎闲聊、单次语法点或流水账。仅在用户明确要求记住，或敲定值得长期保留的重要决定时调用 `memory_write_daily` 或 `memory_update_digest`。
- **免记录口令**：用户在任意一条消息开头输入 `#skip`、`#drop`、`#不记录`、`#临时` 或 `#作废`，以及路径包含 `scratch-secret`、`private-temp` 的会话，会被采集器自动跳过；若中途作废且此前已为该单一会话生成过 `daily/` 草稿，采集器会自动撤回删除该草稿并同步索引（已与其他会话合并的笔记不删）。

---

## 4. 后台自动化流水线（主机现状）

主电脑上已通过当前用户级 Windows 计划任务实现全自动维护：

- **`PersonalMemory-Server`**：用户登录时通过 `scripts/start-server-hidden.vbs` 静默启动常驻 MCP/Web 服务。
- **`PersonalMemory-Collect`**：每 15 分钟通过 `scripts/run-collect-hidden.vbs` 运行一次采集。按 `state/collector-state.json` 游标扫描 Antigravity（`~/.gemini/antigravity/brain`）、Codex（`~/.codex/sessions`）与 DSH（`~/.dsh/sessions`）中静默满 15 分钟的新增会话，内置常见凭据脱敏，调用 LLM 按 `prompts/extract-daily.md` 提炼写入 `data/daily/`。
- **`PersonalMemory-Consolidate`**：每天 `03:30` 通过 `scripts/run-consolidate-hidden.vbs` 整理近 2 天新增/更新的 `daily/`，按 `prompts/consolidate-digest.md` 合并进 `data/digest/`，有变更时写入 `state/changelog.log` 并弹出通知（若 `data/.git` 存在还会自动提交）。
- **模型配置（`.env`）**：当前 LLM 使用 Gemini `gemini-4-hydrogen`，Embedding 使用 `gemini-embedding-2`（Gemini Developer API，亦支持配置 `openai-compatible` 或 `none`）。
- **手动管理脚本（`scripts/`）**：`restart-server.cmd`（重启并健康检查）、`stop-server.cmd`、`run-collect.cmd`、`run-consolidate.cmd`。

---

## 5. 另一台电脑的 Antigravity 接入指南

### 步骤一：配置 MCP 连接（`~/.gemini/config/mcp_config.json`）

根据实际部署形态二选一：

**方式 A：直连共享服务端（推荐，例如 Synology NAS Docker 或主力机通过 Tailscale 暴露）**

```json
{
  "mcpServers": {
    "personal-memory": {
      "url": "http://<NAS-OR-HOST-TAILSCALE-IP>:2433/mcp"
    }
  }
}
```

> 若服务端在 `.env` 中设置了 `MEMORY_AUTH_TOKEN`，需在客户端 MCP 配置中补充 `Authorization: Bearer <TOKEN>` 请求头（具体字段名以当前 Antigravity 版本的 `mcp_config.json` 规范为准）。

**方式 B：在本机独立运行服务端**

1. 将 `personal-memory` 项目目录复制到本机，安装 Node.js v24+。
2. 复制 `.env.example` 为 `.env` 并填入 `LLM_API_KEY`（以及可选的 `EMBEDDING_API_KEY`、`MEMORY_AUTH_TOKEN`）；复制 `config.example.json` 为 `config.json` 并将 `collector.sources.*.dir` 调整为本机用户名路径。
3. 在项目根目录执行：
   ```powershell
   npm install
   npm run build
   node dist/cli.js reindex
   node dist/cli.js serve
   ```
4. 在 `~/.gemini/config/mcp_config.json` 中配置：
   ```json
   {
     "mcpServers": {
       "personal-memory": {
         "url": "http://127.0.0.1:2433/mcp"
       }
     }
   }
   ```

### 步骤二：在 `~/.gemini/config/GEMINI.md` 中添加记忆使用规则

可将以下规则段落写入另一台电脑的 `~/.gemini/config/GEMINI.md`（按实际连接地址调整括号内的 URL 与路径说明）：

```markdown
## 共享长期记忆（personal-memory）使用规则
本机已通过 MCP 接入自建共享记忆服务（`personal-memory`，`http://<服务地址>:2433/mcp`）。

当问题涉及既有项目约定（如个人工作偏好、既有项目规范、历史技术决定或常用操作流程）时，按三层渐进式披露调用工具：需要全局了解库内主题时先调用 `memory_index`，定向查询先调用 `memory_search`（默认优先命中 `digest/`），确需完整细节时再用 `memory_read` 读取目标文件；把检索结果当作背景证据，未找到时如实说明。

写入保持克制：长期记忆侧重模式、倾向、稳定特征与跨会话项目边界，不记录零碎闲聊、单次语法点或细碎流水账；仅在用户明确要求记住或敲定值得长期保留的重要决定时调用 `memory_write_daily`（或显式更新 `memory_update_digest`）。
```

### 步骤三：验证接入

重启或刷新 Antigravity MCP 连接后，依次验证：

1. 调用 `memory_index`，确认能够返回 `digest/` 目录下的长期记忆清单。
2. 调用 `memory_search` 查询一个既有主题（如 `personal-memory`），确认返回正常片段。

---

## 6. 多机协作注意事项

- **推荐单点共享架构**：项目自带 `Dockerfile` 与 `docker-compose.yml`，多台电脑长期共用时建议将服务端单点部署在 Synology NAS Docker 上并配置随机 `MEMORY_AUTH_TOKEN`，各设备通过 Tailscale 内网地址直连，避免多份 `data/` 独立演化产生冲突。
- **切勿直接同步 `state/` 目录**：如果采用文件同步（如 Syncthing / Git）方式在多机间同步记忆库，只应同步纯 Markdown 的 `data/` 目录；`state/index.sqlite`（SQLite WAL 文件）与 `state/collector-state.json`（单机采集游标）属于机器私有状态，同步它们会导致数据库损坏或游标错乱。
- **避免双端同时跑自动整理**：如果多台电脑共享同一份 `data/`，只应在一台机器（或 NAS）上启用 `PersonalMemory-Consolidate`，防止并发改写 `digest/`。

---

## 7. 常用 CLI 速查

```powershell
node dist/cli.js serve                      # 启动 MCP 与 Web 服务（默认 2433 端口）
node dist/cli.js reindex [--no-embed]       # 从 data/ 重建 SQLite FTS5 + 向量索引
node dist/cli.js index                      # 输出 digest/ 目录清单
node dist/cli.js search <query> [--scope=all] # 命令行混合检索
node dist/cli.js collect [--dry-run]        # 扫描本机三端会话并提炼到 daily/
node dist/cli.js consolidate [--days=2]     # 合并近 N 天 daily/ 到 digest/
node dist/cli.js status                     # 查看存储与模型状态
```
