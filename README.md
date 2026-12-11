# Personal Memory

透明、本地优先、无黑箱的个人长期记忆 MCP 服务与多端采集器，适用于在 Antigravity、Codex 与 DSH 之间统一沉淀与检索长期记忆。

## 核心功能

- **纯 Markdown 数据层**：长期记忆存放在 `data/digest/`（`personal/`、`projects/`、`reference/`、`archive/`），每日增量笔记存放在 `data/daily/`，全部为标准 Markdown + YAML Frontmatter，可用 Git 自动提交留痕与一键回滚。
- **可重建混合索引**：`state/index.sqlite` 基于 Node 24 原生 `node:sqlite`（中文双字分词 FTS5 + 可选云端向量检索），删除 `state/` 后可随时从 Markdown 秒级重建。
- **三层渐进式披露 MCP（5 个安全工具）**：`memory_index`（轻量目录清单）、`memory_search`（优先命中活跃 `digest/`、片段截断控长）、`memory_read`（按需读原文）、`memory_write_daily`、`memory_update_digest`。破坏性操作不进日常工具面。
- **内置 Web 管理界面**：服务启动后访问 `http://127.0.0.1:2433`，可浏览目录、检索、在线编辑 Markdown 笔记并查看变更日志。
- **后台自动采集与两阶段整理**：
  - `collect`：按游标扫描本地会话（静默满 15 分钟），内置常见凭据脱敏，并识别任意用户消息开头的 `#skip` / `#drop` / `#不记录` / `#临时` / `#作废` 免记录口令（中途作废时自动撤回仅属于该会话的 `daily/` 草稿）。
  - `consolidate`：通过 `prompts/consolidate-plan.md` 与 `prompts/consolidate-digest.md` 规划并合并近期 `daily/` 到 `digest/`，有实际变更时自动 Git 提交并推送简短通知。
- **免费额度 + 付费兜底（可选）**：支持同时配置主 Key 与 `LLM_PAID_API_KEY`（可选 `LLM_PAID_MODEL` / `EMBEDDING_PAID_API_KEY`），免费额度受限时自动切换兜底。

---

## 前置要求

- **Node.js 24 及以上版本**（必需：服务端使用了 Node 24 原生 `node:sqlite` 与 Zstd 解压）。
  - macOS 可通过 Homebrew 安装：`brew install node@24`
- **LLM API Key（按需配置）**：若仅使用 Antigravity 手动读写与本地全文检索，装完即可直接用；若需要后台自动提炼（`collect`）、每日整理（`consolidate`）或向量检索，可在 `.env` 中填入 Gemini 或 OpenAI 兼容的 API Key。

---

## macOS 安装与更新（Antigravity 插件）

### 首次安装

```bash
git clone https://github.com/guenislee/personal-memory.git ~/personal-memory
cd ~/personal-memory
bash install.sh
```

`install.sh` 会自动完成以下操作：
1. 检查本机 Node.js 版本（要求 `>= 24`）。
2. 初始化 `data/`、`state/`、`logs/`、`.env` 与 `config.json`（已存在时保留不覆盖）。
3. 安装依赖、编译 TypeScript，并执行 `node dist/cli.js reindex --no-embed` 初始化本地索引。
4. 将 Antigravity 插件安装到 `~/.gemini/config/plugins/personal-memory/`（包含 `mcp_config.json` 与三层披露使用规范 `rules/AGENTS.md`）。
5. 在 `~/Library/LaunchAgents/` 注册并启动三个后台任务（常驻 MCP/Web 服务、每 15 分钟采集、每天凌晨 03:30 整理）。

### 拉取更新

```bash
cd ~/personal-memory
git pull
bash install.sh
```

`git pull` 与 `install.sh` 不会覆盖你的 `data/` 笔记库、`.env` 和 `config.json`。

### 卸载

```bash
cd ~/personal-memory
bash uninstall.sh
```

会停用后台任务并移除 Antigravity 插件，同时保留 `~/personal-memory/data` 中的所有笔记。

---

## Windows / 手动运行

1. 克隆仓库并安装依赖、编译与测试：
   ```powershell
   git clone https://github.com/guenislee/personal-memory.git
   cd personal-memory
   npm install
   npm run build
   npm test
   ```
2. 复制 `.env.example` 为 `.env`，复制 `config.example.json` 为 `config.json` 并按需修改本机路径。
3. 初始化索引并启动服务：
   ```powershell
   node dist/cli.js reindex --no-embed
   node dist/cli.js serve
   ```
4. `scripts/` 目录下提供静默启动、重启、停止以及采集/整理批处理脚本，可直接用于 Windows 计划任务。
5. 将 `antigravity-plugin/` 目录内容安装到 `~/.gemini/config/plugins/personal-memory/`（或在 Antigravity Customizations 中接入 `http://127.0.0.1:2433/mcp`）。

---

## `.env` 配置说明

编辑 `.env` 开启自动提炼、整理或向量检索：

- **LLM 配置**：默认 `LLM_PROVIDER=gemini`（可设为 `openai-compatible` 并配置 `LLM_BASE_URL`、`LLM_MODEL`、`LLM_FALLBACK_MODEL`），填入 `LLM_API_KEY`。
- **付费兜底（可选）**：配置 `LLM_PAID_API_KEY`（以及可选的 `LLM_PAID_MODEL`、`LLM_PAID_FALLBACK_MODEL`、`LLM_PAID_BASE_URL`）；当 `EMBEDDING_PROVIDER` 与 `LLM_PROVIDER` 一致时，`EMBEDDING_PAID_API_KEY` 默认继承 `LLM_PAID_API_KEY`。
- **向量检索（可选）**：默认 `EMBEDDING_PROVIDER=none`（纯本地 FTS5 检索）；填入 Key 后可改为 `gemini` 或 `openai-compatible`，随后重启服务并重建索引：
  ```bash
  # macOS 重启服务并重建向量索引
  launchctl kickstart -k "gui/$(id -u)/com.personal-memory.server"
  cd ~/personal-memory && node dist/cli.js reindex
  ```

---

## Docker / Synology NAS 部署

项目自带 `Dockerfile` 与 `docker-compose.yml`。将仓库同步到 NAS 后配置 `.env`（建议设置 `MEMORY_AUTH_TOKEN`），执行：

```bash
docker compose up -d
```

多台设备可通过 Tailscale 内网地址 `http://<NAS-Tailscale-IP>:2433/mcp` 接入同一份集中式记忆服务。更多架构细节与客户端接入规范可参阅 [ANTIGRAVITY_MEMORY_GUIDE.md](./ANTIGRAVITY_MEMORY_GUIDE.md)。
