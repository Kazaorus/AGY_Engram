# AGY Engram（`agy-engram`）

[English](README.md) | [简体中文](README.zh-CN.md)

[![Node.js >= 22.5](https://img.shields.io/badge/node-%3E%3D22.5-339933?logo=node.js&logoColor=white)](https://nodejs.org/)
[![Zero Dependencies](https://img.shields.io/badge/dependencies-0-brightgreen)](#)
[![Platforms](https://img.shields.io/badge/platforms-Windows%20%7C%20macOS%20%7C%20Linux-blue)](#)
[![License: Apache-2.0](https://img.shields.io/badge/License-Apache_2.0-blue.svg)](LICENSE)

**纯 Node.js 零依赖的全局 Antigravity 抗上下文压缩遗忘插件：提供外部 SQLite 单一真相源、确定性恢复胶囊、压缩后写闸门、对话回退兼容与跨会话清新上下文 CLI 接力器。**

---

## 为什么需要 AGY Engram？

在长时间自主开发会话中，一旦触发上下文压缩（`/compact` 或自动压缩），有损摘要很容易丢失硬约束红线、已验证完成的任务清单或曾踩坑否决的方案，导致模型在压缩后重复踩坑或基于漂移记忆盲改代码。

**AGY Engram** 在全局插件层构建了一套自包含、零污染的外部记忆与 Hook 防御闭环，所有新老项目无需任何初始化即可自动生效：

- **工作区彻底零污染**：所有状态按工作区路径哈希隔离存入全局 SQLite 数据库（`node:sqlite` WAL + FTS5，位于 `~/.gemini/data/agy-engram/` 或 `PLUGIN_DATA`），**绝不在目标项目内创建 `.agents/` 或任何状态文件**，也不修改 `~/.gemini/GEMINI.md`。
- **零运行时依赖**：纯 Node.js（`>= 22.5`）ESM，直接使用内置 `node:sqlite`，无需 `npm install`、无需打包构建、无需 Python/Rust 或其他外部工具。
- **压缩全周期自愈闭环**：
  - **压缩前高水位预疏散**：在有效 Token 越过 `160K`（软水位）、`210K`（硬水位）或连续 45 步含代码写操作时，每周期仅注入一次 `engram_checkpoint` 落盘提醒。
  - **毫秒级双信号压缩捕获**：对 `transcript.jsonl` 执行增量字节尾读（均值 `< 10ms`），同时监测显式 `CHECKPOINT`/`COMPACTION` 步骤（信号 A）与 Prompt Token 断崖骤降（信号 B）。
  - **确定性 `<= 3,000 tokens` 恢复胶囊**：按 P0–P6 严格优先级组装，确保钉选红线（P1）零截断，同时涵盖当前焦点（P2）、已验证完成项（P3）、踩坑否决账本（P4）、机械改动轨迹与决策文件 `[STALE]` 鲜度自动校验（P5）及就绪队列（P6）。
  - **写闸门 + 3 次防死锁熔断**：压缩后立即通过 `PreToolUse` 锁定工作区代码写入（放行只读命令与 Artifact 规划写入），强制模型先调用 `engram_ack_rehydrate` 核对差异后再解锁；若连续拦截 3 次，第 4 次自动熔断放行防止无人值守死锁。
- **对话回退 / 编辑历史消息兼容（Rewind Safety）**：自动识别 Antigravity 追加式 `transcript.jsonl` 中的 `step_index` 倒退（及 `initialNumSteps` 轨迹收缩），按结构化 `compactionHistory` 精确对齐状态——回退到压缩后解锁前自动重锁闸门并重注胶囊，回退到压缩前自动解锁，回退到已解锁后保持放行并防止废弃分支的高 Token 峰值误触信号 B。
- **跨会话清新上下文接力（`scripts/agy-relay.mjs`）**：面对超长或跨夜自主任务，按 SQLite 任务 DAG 切片拉起 0-token 全新上下文世代，内置空转、连续报错与单代硬超时熔断。

---

## 整体架构

```mermaid
flowchart TD
    T["transcript.jsonl（追加式日志）"] --> H["PreInvocation Hook（< 10ms 增量尾读）"]
    H -->|"160K / 210K 水位"| W["一次性 Checkpoint 预疏散提醒"]
    H -->|"CHECKPOINT / Token 骤降 / 对话回退"| DB[("全局隔离 SQLite WAL + FTS5")]
    DB --> C["确定性 <= 3,000 tokens 恢复胶囊（P0-P6 + STALE 校验）"]
    C -->|"injectSteps + 锁定写闸门"| M["Antigravity Agent"]
    M -->|"edit_file / write_file"| G["PreToolUse 写闸门（3 次熔断保护）"]
    M -->|"engram_ack_rehydrate"| P["PostToolUse：即时解锁 + 被动轨迹记录"]
    DB <-->|"6 个 Eager MCP 工具"| MCP["零依赖 Stdio MCP Server"]
    DB <-->|"0-Token 清新上下文世代"| R["scripts/agy-relay.mjs"]
```

---

## 环境要求

- **Node.js `>= 22.5.0`**（需内置 `node:sqlite` 及 FTS5 模块）
- **Antigravity**（Desktop / IDE / CLI），支持 Windows、macOS、Linux

---

## 快速安装

### 方式一：克隆仓库并运行内置安装脚本（推荐）

安装脚本会自动校验 Node.js 版本与插件清单，仅同步 13 个运行时文件到 `~/.gemini/config/plugins/agy-engram`（不包含 `tests/` 和 `docs/`）。

**macOS / Linux（`bash` / `zsh`）：**

```bash
git clone https://github.com/Kazaorus/AGY_Engram.git
cd AGY_Engram
node scripts/install.mjs
node scripts/install.mjs --verify
```

**Windows（PowerShell）：**

```powershell
git clone https://github.com/Kazaorus/AGY_Engram.git
cd AGY_Engram
node scripts/install.mjs
node scripts/install.mjs --verify
```

### 方式二：直接克隆到 Antigravity 全局插件目录

```bash
git clone https://github.com/Kazaorus/AGY_Engram.git ~/.gemini/config/plugins/agy-engram
```

安装完成后，**重启 Antigravity**（或重载插件并开启新会话）即可生效。未启用 Engram 的空白工作区将保持完全静默（`{}`），零上下文开销。

### 更新与卸载

- **更新**：在源码目录执行 `git pull` 后重新运行 `node scripts/install.mjs`（自动清理旧版 `src/*.mjs` 残留，不影响已存储的 SQLite 数据）。
- **卸载**：删除 `~/.gemini/config/plugins/agy-engram` 目录即可（如需一并清除历史记忆库，再删除 `~/.gemini/data/agy-engram`）。

---

## MCP 工具一览（6 个 Eager 工具）

所有工具均支持可选参数 `workspace_path`（缺省自动取当前工作区根目录）。

| 工具名 | 功能说明 |
| :--- | :--- |
| `engram_checkpoint` | 一站式原子批量落盘：`focus`、`next_action`、`autonomous_mode`、`invariants_add`、`tasks_upsert`、`failures_add`、`decisions_add`。 |
| `engram_pin` | 单独钉选不可妥协的硬约束红线（`action="add"`），或显式退役过时约束（`action="retire"`，自动归档入 FTS5）。 |
| `engram_task` | 维护带前置依赖的任务 DAG（`action="upsert"`、`action="ready"`、`action="archive_done"`）。 |
| `engram_rehydrate` | 主动拉取最新完整的 Ground-Truth 恢复胶囊，附带实时 Git 状态与决策文件 `[STALE]` 鲜度校验。 |
| `engram_ack_rehydrate` | 压缩后确认已对齐恢复胶囊与摘要差异（记录 `confirmed_next_action` 与可选 `summary_drift_notes`），并立即解锁写闸门。 |
| `engram_search` | 基于 SQLite FTS5 全文检索已归档任务、退役红线、历史决策、失败记录与全量 `auto_trace` 日志。 |

---

## 生命周期 Hook 说明

通过 [`hooks.json`](hooks.json) 注册全部 5 类事件，严格遵循 Antigravity protojson 契约且异常自动 fail-open：

| Hook 事件 | 职责说明 |
| :--- | :--- |
| `SessionStart` | 空白工作区直接返回 `{}`；存在活跃红线/任务/踩坑记录时注入精简冷启动摘要（`<= 2,800 chars`）。 |
| `PreInvocation` | 增量字节尾读 `transcript.jsonl`；自动捕获第 0 步 `initial_goal`，触发 160K/210K 水位与 45 步落盘提醒，捕获双信号压缩及对话回退并注入恢复胶囊与管理写闸门锁。 |
| `PreToolUse` | 未锁闸门时 `< 3ms` 快速放行；锁闸门期间放行 Artifact 目录写入与白名单只读命令，拦截工作区代码写操作（前 3 次 `deny`，第 4 次触发防死锁熔断放行）。 |
| `PostToolUse` | 监听到 `engram_ack_rehydrate` 成功时立即解锁写闸门；被动记录写文件与命令执行轨迹（`auto_trace`）并节流刷新 Git 缓存。 |
| `Stop` | 仅当 `autonomous_mode === "true"` 且存在未完成任务时介入，最多续推 2 次（有任务推进即清零），防止长任务提前假完工。 |

---

## CLI 清新上下文接力器（`scripts/agy-relay.mjs`）

当单会话经历多次压缩（胶囊出现 `[RELAY_ADVISORY]`）或执行跨夜自主开发任务时，可通过 `agy-relay.mjs` 驱动全新 0-token 世代接力，并与插件共享同一份 SQLite 状态库：

**macOS / Linux：**

```bash
# 预演下一世代的任务切片与引导词（不启动 agy）
node scripts/agy-relay.mjs --workspace "/path/to/repo" --dry-run

# 查看当前工作区 SQLite 状态与最近接力摘要
node scripts/agy-relay.mjs --workspace "/path/to/repo" --status

# 启动无人值守跨世代接力
node scripts/agy-relay.mjs \
  --workspace "/path/to/repo" \
  --goal "Complete auth refactor and ensure full test suite passes" \
  --max-generations 12 \
  --tasks-per-gen 2 \
  --gen-timeout-min 25 \
  --max-stall-gens 2 \
  --max-failures 3 \
  --model "pro" \
  --yolo
```

**Windows（PowerShell）：**

```powershell
node scripts/agy-relay.mjs `
  --workspace "C:\path\to\repo" `
  --goal "Complete auth refactor and ensure full test suite passes" `
  --max-generations 12 `
  --tasks-per-gen 2 `
  --model "pro" `
  --yolo
```

若 `agy` 不在系统 `PATH` 中，可通过 `--agy-bin "/path/to/agy"`（或环境变量 `AGY_BIN`）显式指定路径。

### 接力退出码

| 退出码 | 状态 | 含义 |
| :--- | :--- | :--- |
| `0` | `COMPLETED` | 工作区所有任务均已 `done` 或 `archived`（或 `--dry-run` / `--status` 正常完成）。 |
| `1` | `USAGE_ERROR` | 参数非法，或空工作区未提供 `--goal`。 |
| `2` | `STALLED` | 连续 `--max-stall-gens` 个世代无任务推进、无新 checkpoint 且无新 Git 提交，或剩余任务全部阻塞。 |
| `3` | `ERROR_LIMIT` | 连续 `--max-failures` 个世代进程非零退出或超时。 |
| `4` | `MAX_GENERATIONS` | 达到 `--max-generations` 上限且仍有未完成任务。 |

---

## 存储隔离与配置

数据根目录解析优先级（[`src/paths.mjs`](src/paths.mjs)）：

1. 环境变量 `AGY_ENGRAM_DATA_DIR`
2. 环境变量 `PLUGIN_DATA`（由 Antigravity 注入，并自动持久化路径指针至 `~/.gemini/cache/agy-engram-data-root.txt` 供 CLI 共享）
3. 指针文件 `~/.gemini/cache/agy-engram-data-root.txt`
4. 默认回退目录 `~/.gemini/data/agy-engram/`

各工作区以规范化 Git 根目录（或目录路径）的 16 位 SHA-256 哈希隔离：

```text
<DATA_ROOT>/
├── config.json                              # 可选阈值覆盖配置
├── registry.json                            # Workspace ID -> 规范路径映射表
├── cursors/                                 # Hook 游标回退目录
└── workspaces/<workspaceId>/
    ├── state.db                             # SQLite WAL + FTS5 状态库
    └── relay-logs/
        ├── gen-001.log
        ├── latest-summary.json
        └── relay-summary.json
```

可在 `<DATA_ROOT>/config.json` 中按需覆盖默认阈值：

```json
{
  "softTokenWatermark": 160000,
  "hardTokenWatermark": 210000,
  "checkpointStepInterval": 45,
  "writeGateMaxDenies": 3,
  "stopMaxNudges": 2,
  "capsuleMaxChars": 10500
}
```

---

## 开发与测试

```bash
# 运行全量测试（屏蔽 Node SQLite 实验警告）
npm test

# 直接运行内置测试运行器
node --test

# 预演安装器同步清单（不写入磁盘）
node scripts/install.mjs --dry-run
```

完整架构与设计规格请参阅 [`docs/SPEC.md`](docs/SPEC.md)。

---

## 开源协议

本项目基于 [Apache License 2.0](LICENSE) 开源。
