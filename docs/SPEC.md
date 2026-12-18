# `AGY_Engram`（`agy-engram`）全局抗上下文压缩遗忘方案（定稿技术规格）

> [!NOTE]
> **状态：定稿待开发（Spec Locked）**。本文档已整合全部确认决策，作为独立开发规格书使用；**不在当前会话与工作区直接部署**，可直接带入新项目工作区按第 8 节分阶段开发并安装到全局插件目录。

---

## 1. 定稿决策与运行环境基线

### 1.1 已确认架构决策

| 决策项 | 定稿选择 | 落地约束 |
| :--- | :--- | :--- |
| **1. 状态存储位置** | **A — 纯全局隔离库（彻底零污染）** | 所有项目状态按工作区哈希隔离存入全局数据目录，**绝不向任何项目目录创建 `.agents/` 或修改 `.gitignore`**。 |
| **2. 存储后端** | **A — 纯 Node.js 零外部依赖** | 使用 Node.js 原生内置 `node:sqlite`（WAL + FTS5），无 `npm` 运行时依赖、无 Python/Rust/外部 CLI 依赖。 |
| **3. 压缩后写闸门** | **A — 严格先拦后放 + 3 次熔断** | 检测到压缩后通过 `PreToolUse` 阻断代码写操作，直至模型调用 `engram_ack_rehydrate` 核对解锁；连续拦截 3 次触发熔断防死锁。 |
| **4. 超长跨夜接力** | **包含 `agy-relay.mjs` CLI 接力器** | 同步交付插件内置“薄主编排 + 清新子代理”能力，以及外层无感清新上下文接力脚本 `scripts/agy-relay.mjs`。 |
| **5. 全局 `GEMINI.md`** | **保持解耦，互不影响** | 全局 `~/.gemini/GEMINI.md` 仅保留语言规范，本插件完全通过 `~/.gemini/config/plugins/agy-engram/` 自包含加载，不修改 `GEMINI.md`。 |

### 1.2 本机实测运行基线（已验证）

- **Node.js**：本机实测 `v22.24.0`，原生内置 `node:sqlite`（`DatabaseSync`）且 **FTS5 全文检索模块可用**；启动参数附加 `--disable-warning=ExperimentalWarning` 可彻底消除 stderr 实验警告。
- **Antigravity Hook 契约**：支持 6 个同步事件（`SessionStart`、`PreInvocation`、`PostInvocation`、`PreToolUse`、`PostToolUse`、`Stop`），无原生 `PreCompact`/`PostCompact`；严格 protojson（camelCase）校验，异常 fail-open；Hook 与 MCP 共享 `PLUGIN_ROOT` 和 `PLUGIN_DATA` 环境变量。
- **Transcript 数据实测**：`transcript.jsonl` 每条 `PLANNER_RESPONSE` 实测包含 `input_tokens`、`cache_read_tokens`、`output_tokens`，压缩点记录为 `CHECKPOINT` / `COMPACTION` 类型步骤，支撑毫秒级增量尾读与双信号压缩检测。
- **Antigravity CLI（`agy`）**：官方非交互参数为 `-p` / `--print`、`--output-format json|stream-json|text`、`--model`、`--dangerously-skip-permissions`（全自动免确认）。注：当前机器 `PATH` 中暂未检测到 `agy` 可执行文件，`agy-relay.mjs` 将支持自动探测 + `--agy-bin` 显式配置 + `--dry-run` 预演模式，安装 `agy` CLI 后即插即用。

---

## 2. 总体五层纵深架构

面向**“长时间无人工介入自主运行”**场景，单一记忆层无法同时解决噪音稀释、有损摘要、压缩后盲改与多轮递归失真。`agy-engram` 采用五层纵深防御，全部打包在单个全局插件内，新项目/新会话零初始化自动生效：

```mermaid
flowchart TD
    L1["Layer 1: 源头减噪与隔离 (子代理卸载脏活 + agy-fast 紧凑检索 + 静态前缀保 KV-Cache)"]
    L2["Layer 2: 外部单一真相源 (node:sqlite WAL + FTS5 四桶模型 + PostToolUse 被动观测)"]
    L3["Layer 3: Hook 压缩全周期闭环 (水位预疏散 -> 双信号瞬时捕获 -> 胶囊回注 -> PreToolUse 写闸门 -> Stop 护栏)"]
    L4["Layer 4: 超越单会话压缩 (薄主编排 + 清新子代理 / CLI agy-relay.mjs 跨会话清新接力)"]
    L5["Layer 5: 跨会话冷启动与防腐败 (SessionStart 无感恢复 + 文件鲜度校验 + 归档检索)"]

    L1 --> L2
    L2 --> L3
    L3 --> L4
    L4 --> L5
    L5 -. "新会话/新世代零初始化接管" .-> L1
```

### 自动压缩瞬时自愈闭环（无人工介入）

```mermaid
sequenceDiagram
    participant T as transcript.jsonl
    participant H as hook-entry.mjs (PreInvocation / PreToolUse / PostToolUse)
    participant DB as SQLite 状态库 (WAL)
    participant M as Antigravity 模型与工具层

    Note over T,M: 1. 压缩前高水位主动疏散（替代 PreCompact）
    H->>T: PreInvocation 增量尾读新增字节（< 10ms）
    H->>H: 检测到有效 Prompt Token 越过 160K / 210K（每周期仅触发 1 次）
    H-->>M: injectSteps 一次性注入预疏散指令 -> 模型调用 engram_checkpoint 落盘

    Note over T,M: 2. 压缩触发与瞬时双信号捕获（替代 PostCompact）
    M->>T: Antigravity 执行自动压缩，写入 CHECKPOINT 且 Token 骤降
    H->>T: 下一轮 PreInvocation 命中信号 A (CHECKPOINT) 或信号 B (Token 骤降 >30% 且 >30K)
    H->>DB: 读取四桶状态 + auto_trace + 最新 Git 实态，组装 <= 3000 tokens 恢复胶囊
    H->>H: 置位本地游标 writeGate.locked = true (epoch+1, denyCount=0)
    H-->>M: 在压缩后首轮思考前强制注入 Ground-Truth 恢复胶囊

    Note over H,M: 3. 写前自检闸门与自动解锁（替代人工核对）
    M->>H: 若未核对直接尝试 edit_file / write_file / apply_edits
    H-->>M: PreToolUse 返回 deny (1/3)：先核对胶囊与摘要差异并调用 engram_ack_rehydrate
    M->>DB: 调用 engram_ack_rehydrate（记录核对结论与下一步）
    H->>H: PostToolUse 捕获 ack 成功 -> 立即清除 writeGate.locked = false
    M->>M: 闸门解锁，零偏差恢复自主编码
```

---

## 3. 全局存储引擎设计（零污染、零外部依赖、多进程并发安全）

### 3.1 数据目录统一解析（Hook / MCP / CLI 共享同一物理库）

由于插件内的 `hook-entry.mjs` 和 `mcp-server.mjs` 可获得宿主注入的 `PLUGIN_DATA`，而独立运行的 `agy-relay.mjs` 不在插件宿主进程中，为避免“插件写 A 目录、CLI 读 B 目录”的割裂，三者共用 `src/paths.mjs` 的确定性路径解析规则：

1. 若设置环境变量 `AGY_ENGRAM_DATA_DIR`，最高优先级采用该路径（同时便于单元测试隔离临时目录）。
2. 否则，若 `PLUGIN_DATA` 存在，采用 `PLUGIN_DATA`，并在首次初始化时将该绝对路径写入单行指针文件 `~/.gemini/cache/agy-engram-data-root.txt`。
3. 否则（如脱离宿主直接运行 `agy-relay.mjs`），优先读取指针文件 `~/.gemini/cache/agy-engram-data-root.txt`；若指针不存在则回退到 `~/.gemini/data/agy-engram/`。

### 3.2 工作区自动隔离键（Workspace Keying）

- **快速定位项目根（热路径零子进程）**：从 `cwd`（或 `workspacePaths[0]`）沿父目录用纯 `fs.existsSync` 向上查找 `.git` 文件或目录（耗时 `< 0.3ms`）；若不在 Git 仓库内，直接以规范化后的 `cwd` 为根。
- **跨平台规范化**：解析真实路径（`fs.realpathSync.native`，失败则回退 `path.resolve`）、Windows 盘符统一小写、分隔符统一 `/`、去除末尾 `/`。
- **隔离键生成**：`workspaceId = sha256(canonicalRoot).slice(0, 16)`。
- **物理布局**：
  ```text
  <DATA_ROOT>/
  ├── config.json                        # 全局可调参数（水位阈值、熔断次数、胶囊预算）
  ├── registry.json                      # workspaceId -> { rootPath, lastSeenAt, gitBranch } 索引
  └── workspaces/
      └── <workspaceId>/
          ├── state.db                   # SQLite 主库（WAL 模式）
          ├── state.db-wal / -shm
          └── relay-logs/                # agy-relay.mjs 历次接力日志与 summary.json
  ```

### 3.3 SQLite Schema 设计（`node:sqlite` WAL + FTS5）

打开数据库时固定执行：
```sql
PRAGMA journal_mode = WAL;
PRAGMA busy_timeout = 3000;
PRAGMA synchronous = NORMAL;
PRAGMA foreign_keys = ON;
```

核心数据表（严格分桶 + 归档全文检索）：

| 表名 | 用途 | 关键字段 |
| :--- | :--- | :--- |
| `workspace_meta` | 工作区级元信息与自主运行状态 | `key` (PK), `value` (`initial_goal`, `autonomous_mode`, `current_branch`, `active_focus`, `next_action`, `last_checkpoint_at`, `last_ack_epoch`) |
| `invariants` | **桶 1：钉选硬约束与红线** | `id` (PK), `content`, `scope`, `source` (`user`/`test`/`discovery`), `pinned` (0/1), `active` (0/1), `retired_reason`, `created_at`, `updated_at` |
| `tasks` | **桶 2：结构化任务 DAG** | `id` (PK), `title`, `status` (`pending`/`in_progress`/`done`/`blocked`/`archived`), `depends_on_json`, `priority`, `verified_by`, `notes`, `branch`, `updated_at` |
| `failures` | **桶 3：踩坑与否决方案账本** | `id` (PK), `approach`, `why_failed`, `do_not_retry_unless`, `related_files_json`, `active` (0/1), `created_at` |
| `decisions` | **桶 4：架构与实现因果决策** | `id` (PK), `decision`, `rationale`, `affected_files_json`, `file_mtimes_json`, `active` (0/1), `created_at` |
| `auto_trace` | **被动观测机械轨迹** | `id` (AUTOINCREMENT), `conversation_id`, `step_idx`, `tool_name`, `paths_json`, `command`, `ok` (0/1), `error_summary`, `git_head`, `created_at` |
| `compaction_events` | 压缩与闸门审计日志 | `id`, `conversation_id`, `epoch`, `signal` (`step_type`/`token_cliff`), `tokens_before`, `tokens_after`, `acked_at`, `drift_notes`, `breaker_tripped` |
| `archive_fts` | **FTS5 归档全文索引** | `VIRTUAL TABLE archive_fts USING fts5(kind, ref_id, scope, body)`（自动收录归档任务、历史决策、退役红线与关键轨迹，供 `engram_search` 毫秒精确查回） |

---

## 4. Antigravity 原生 Hook 引擎设计（`src/hook-entry.mjs`）

单一入口处理全部 5 类事件（从 `stdin` 读取 `hookEventName` 分发），全路径包裹 `try/catch` 确保任何异常下严格输出 `{}`（fail-open），热路径目标耗时 `< 15ms`。

### 4.1 `hooks.json` 配置

```json
{
  "agy-engram": {
    "SessionStart": [
      {
        "type": "command",
        "command": "node --disable-warning=ExperimentalWarning src/hook-entry.mjs",
        "timeout": 5
      }
    ],
    "PreInvocation": [
      {
        "type": "command",
        "command": "node --disable-warning=ExperimentalWarning src/hook-entry.mjs",
        "timeout": 5
      }
    ],
    "PreToolUse": [
      {
        "matcher": "edit_file|write_file|mcp_agy-fast_fast_apply_edits|run_command",
        "hooks": [
          {
            "type": "command",
            "command": "node --disable-warning=ExperimentalWarning src/hook-entry.mjs",
            "timeout": 5
          }
        ]
      }
    ],
    "PostToolUse": [
      {
        "matcher": "edit_file|write_file|mcp_agy-fast_fast_apply_edits|run_command|.*engram_.*",
        "hooks": [
          {
            "type": "command",
            "command": "node --disable-warning=ExperimentalWarning src/hook-entry.mjs",
            "timeout": 5
          }
        ]
      }
    ],
    "Stop": [
      {
        "type": "command",
        "command": "node --disable-warning=ExperimentalWarning src/hook-entry.mjs",
        "timeout": 5
      }
    ]
  }
}
```

### 4.2 各生命周期事件精确行为

1. **`SessionStart`（冷启动无感接管）**：
   - 计算 `workspaceId` 并懒注册到 `registry.json`（不新建无用表记录，除非已有状态或后续产生写操作）。
   - 若该工作区已存在有效 `invariants`、`in_progress`/`pending` 任务或活跃 `failures`，注入精简冷启动摘要（硬上限 `800 tokens`），包含钉选红线、活跃任务概览与“调用 `engram_rehydrate` 获取完整上下文”的提示。
   - 若为全新空项目，直接返回 `{}`，零噪音、零初始化。
2. **`PreInvocation`（增量尾读 + 水位预疏散 + 压缩瞬时检测与胶囊回注）**：
   - 游标文件存放于 `path.join(artifactDirectoryPath, 'scratch', '.engram_cursor.json')`（若无 `artifactDirectoryPath` 则退回 `<DATA_ROOT>/cursors/<conversationId>.json`）。
   - **增量尾读 `transcriptPath`**：若文件长度 `< cursor.byteOffset`（发生重写/回滚），自动归零重扫；否则只用 `fs.openSync` + `fs.readSync` 读取 `[byteOffset, fileSize]` 增量片段。
   - **首步目标捕获**：若 `step_index === 0` 且为 `USER_INPUT`，自动截断保存前 1,200 字符作为 `initial_goal` 写入 SQLite（仅在未人工设定目标时兜底）。
   - **Token 水位计算**：从新增的 `PLANNER_RESPONSE` 行提取 `effectiveTokens = (input_tokens || 0) + (cache_read_tokens || 0) + (cache_write_tokens || 0)`，更新 `peakTokens`。
   - **双信号压缩判定**：
     - **信号 A**：新增步骤 `type` 匹配 `/(CHECKPOINT|COMPACT)/i` 且 `step_index > cursor.lastCompactionStep`。
     - **信号 B**：`cursor.peakTokens >= 80_000` 且 `effectiveTokens < cursor.peakTokens * 0.70` 且 `(cursor.peakTokens - effectiveTokens) >= 30_000`。
     - 命中任意信号 → `compactionEpoch++`、重置 `peakTokens` 与水位标记、开启写闸门 `writeGate = { locked: true, lockedAtEpoch: compactionEpoch, denyCount: 0, maxDenies: 3 }`、记录 `compaction_events`，并**立即通过 `injectSteps` 注入确定性恢复胶囊**。若 `compactionEpoch >= 2` 且任务未清零，附加 `[RELAY_ADVISORY]` 建议改用子代理隔离或跨会话接力。
   - **高水位预疏散（未压缩时）**：
     - 软水位 `160,000` tokens（每周期仅触发 1 次）：温和提示在下一个里程碑前同步 `engram_checkpoint`。
     - 硬水位 `210,000` tokens（每周期仅触发 1 次）：强烈建议立即暂停新改动，将当前未落盘的红线、已验证完成项、踩坑原因与下一步坐标通过 `engram_checkpoint` 刷入外部库。
     - 兜底步数阈值：距上次 `engram_checkpoint` 超过 `45` 步且期间发生过代码修改时，触发一次去重提醒。
3. **`PreToolUse`（决策 3A：严格写前自检闸门 + 3 次熔断）**：
   - 极速放行路径（`< 3ms`）：读取游标文件，若 `!cursor.writeGate?.locked`，直接返回 `{"decision": "allow"}`。
   - 闸门锁定期间的分类放行策略：
     - **写文件工具**（`edit_file`、`write_file`、`mcp_agy-fast_fast_apply_edits`）：若目标路径全部位于 `artifactDirectoryPath` 内（如临时脚本/计划文档），放行；否则拦截。
     - **`run_command` 读写分流**：匹配纯只读探测白名单（`git status|diff|log|show|rev-parse`、`Get-Content|Select-String|Test-Path|Get-ChildItem`、`node --test`、`pytest` 等且不含重定向 `>`/`>>` 及破坏性关键字）直接放行；涉及写盘、提交、安装或破坏性操作的命令一律拦截。
   - 拦截响应与防死锁熔断：
     - `denyCount++`；当 `denyCount <= 3` 时返回 `{"decision": "deny", "reason": "...明确指示先对照恢复胶囊与摘要差异，再调用 engram_ack_rehydrate 解锁..."}`。
     - 当 `denyCount > 3` 时自动解锁写闸门、记录 `breaker_tripped = 1` 并放行，确保无人值守循环永不死锁。
4. **`PostToolUse`（被动机械观测 + 闸门即时解锁）**：
   - 若 `toolCall.name` 匹配 `/engram_ack_rehydrate$/` 且无 `error`：立刻把当前会话游标的 `writeGate.locked` 置为 `false`（实现“调用即解锁”的双保险）。
   - 对 `edit_file`、`write_file`、`mcp_agy-fast_fast_apply_edits`、`run_command`：提取修改的文件路径列表、命令前 240 字符及成败状态（`!stdin.error`），写入 `auto_trace`；每累计 5 次写操作或执行 `git commit`/测试命令时，节流刷新一次 `git rev-parse --short HEAD` 与 `git status --short` 缓存。
5. **`Stop`（自主任务防提前假完工护栏）**：
   - 仅当同时满足：`terminationReason === "NO_TOOL_CALL"`、`continuationActive === false`、`fullyIdle === true`、SQLite `autonomous_mode === "true"`、存在未完成 `pending`/`in_progress` 任务、且连续续推计数 `stopNudgeCount < 2`（只要有任务状态推进即清零）时，返回 `{"decision": "continue", "reason": "...提醒继续执行下一就绪任务或显式标记任务完成/阻塞..."}`。
   - 普通问答与非自主开发任务 `autonomous_mode` 默认为 `false`，直接返回 `{}` 零干扰。

---

## 5. 确定性恢复胶囊与本地 MCP Server 契约

### 5.1 恢复胶囊组装规则（`src/capsule.mjs`，硬上限 `<= 3,000 tokens` / `10,500 chars`）

按严格优先级截断填充，保证最致命的信息永不被挤掉：

1. **P0 — 恢复协议头与初始目标**（`initial_goal` + 当前 `compaction_epoch` + 分支与 `git HEAD`）
2. **P1 — 钉选硬约束与红线（`invariants`，最多 15 条，不截断核心条文）**
3. **P2 — 当前活跃焦点与下一步精确锚点（`active_focus` + `next_action` + 当前 `in_progress` 任务）**
4. **P3 — 已验证完成清单（最近 `done` 任务 + `verified_by` 证据，防止重做与误判已修 Bug）**
5. **P4 — 踩坑与否决账本（活跃 `failures`，防止重踩老坑）**
6. **P5 — 机械实态与鲜度校验（被动观测改动文件列表 + `git status --short` + 近 5 次命令成败；对 `decisions` 中引用的文件检查 `mtime`，若已变更自动加注 `[STALE: 已变更，需重读]`）**
7. **P6 — 待办就绪队列（`ready` 任务摘要 + 归档检索入口提示）**

### 5.2 MCP Server 6 工具契约（`src/mcp-server.mjs`，零依赖 Stdio JSON-RPC 2.0）

纯 Node.js 实现标准 MCP Stdio（newline-delimited JSON-RPC 2.0，支持 `initialize`、`notifications/initialized`、`tools/list`、`tools/call`），所有工具均接收可选 `workspace_path`（缺省自动取当前进程 `cwd`）：

| 工具名 | 核心参数 | 功能与抗遗忘作用 |
| :--- | :--- | :--- |
| `engram_checkpoint` | `focus?, next_action?, autonomous_mode?, invariants_add?, tasks_upsert?, failures_add?, decisions_add?` | **一站式批量落盘**，减少模型多次往返工具调用；高水位疏散与阶段收尾首选。 |
| `engram_pin` | `action ("add"\|"retire"), content\|id, scope?, source?, reason?` | 单独钉选不可妥协的红线，或显式退役过时约束（退役项自动归档入 FTS5）。 |
| `engram_task` | `action ("upsert"\|"ready"\|"archive_done"), id?, title?, status?, depends_on?, verified_by?, notes?` | 维护任务 DAG；`action="ready"` 返回所有前置依赖已完成的当前可执行任务。 |
| `engram_rehydrate` | `include_trace_limit?, include_git?` | 按需主动拉取最新完整恢复胶囊（适合跨会话恢复或主动核对实态）。 |
| `engram_ack_rehydrate` | `summary_drift_notes?, confirmed_next_action` | **压缩后写闸门解锁工具**：确认已对齐恢复胶囊与摘要差异、记录任何被压缩漏掉的细节，并写明核对后的下一步动作。 |
| `engram_search` | `query, kind?, limit?` | 基于 SQLite FTS5 在已归档任务、历史决策、退役红线与全量 `auto_trace` 中做精准全文检索。 |

---

## 6. CLI 无人值守清新接力脚本设计（`scripts/agy-relay.mjs`）

针对持续数小时甚至跨夜的超长自主任务，单纯依赖单会话内不断压缩终会触发注意力退化。`agy-relay.mjs` 基于 **Ralph Wiggum Fresh-Context Loop + `agy-engram` 外部 SQLite 状态库** 实现无人值守跨世代接力：

### 6.1 命令行接口

```bash
node scripts/agy-relay.mjs \
  --workspace "D:\Projects\my-app" \
  --goal "Complete auth refactor and ensure full test suite passes" \
  --max-generations 12 \
  --tasks-per-gen 2 \
  --gen-timeout-min 25 \
  --max-stall-gens 2 \
  --max-failures 3 \
  --model "pro" \
  --yolo \
  [--agy-bin "agy"] \
  [--dry-run] \
  [--status]
```

### 6.2 单世代执行与安全熔断流程

1. **读取真相源**：直接通过 `src/store.mjs` 打开目标工作区的 SQLite 数据库（与插件 100% 同源）；若传入 `--goal` / `--goal-file` 且库内无活跃目标，则写入初始目标并开启 `autonomous_mode = true`。
2. **就绪任务切片**：查询 `ready` 任务（无阻塞前置依赖）；若全部完成则输出 `relay-summary.json` 并以退出码 `0` 正常结束。
3. **构造清新世代引导词**：使用 `src/capsule.mjs` 生成最新恢复胶囊 + 本世代目标切片（最多 `--tasks-per-gen` 个任务）+ 明确停机契约（完成本切片验证测试、更新 `engram_task` 与 `engram_checkpoint` 后立即结束会话，让下一代以全新 0-token 上下文接棒）。
4. **拉起全新 `agy` 子进程**：
   - 执行 `<agyBin> -p <bootstrapPrompt> --output-format json [--model ...] [--dangerously-skip-permissions]`（`cwd` 设为目标工作区）。
   - 所有输出实时落盘到 `<DATA_ROOT>/workspaces/<id>/relay-logs/gen-NNN.log`，受 `--gen-timeout-min` 硬超时保护（超时温和终止并标记本世代失败）。
5. **世代后进度校验与熔断（严防无人值守死循环空烧配额）**：
   - 对比世代前后的 SQLite 快照与 `git rev-parse HEAD` / `git diff --stat`。
   - **空转熔断**：若连续 `--max-stall-gens`（默认 2）个世代既无任务状态推进、也无新的 `checkpoint` 或 Git 提交 → 自动停机（退出码 `2: STALLED`）。
   - **异常熔断**：若连续 `--max-failures`（默认 3）个世代进程非零退出或超时 → 自动停机（退出码 `3: ERROR_LIMIT`）。
   - **全链路留痕**：每世代更新 `<DATA_ROOT>/workspaces/<id>/relay-logs/latest-summary.json`，便于事后一眼复盘每个世代完成了哪些任务、耗时多少、是否触发过压缩。

---

## 7. 评估结论：是否需要引入 GSD Core（`open-gsd/gsd-core`）辅助开发本插件？

经联网核验 `open-gsd/gsd-core` 的架构机制（5 步 Spec-Driven 循环 `Discuss → Plan → Execute → Verify → Ship`、`.planning/` 多文档状态体系、`/gsd-*` 命名空间路由、多套 PreToolUse/PostToolUse 守卫 Hook）并与 `agy-engram` 自身工程体量对比后，结论明确如下：

> [!IMPORTANT]
> **明确结论：不建议在开发 `agy-engram` 时引入 GSD Core。**

### 7.1 五项核心工程判断依据

1. **体量与流程仪式严重倒挂（负 ROI）**：
   - `agy-engram` 属于高度聚焦的基础设施插件，核心代码约 **1,300–1,800 行纯 ESM JavaScript**（外加 ~600 行 `node:test` 单测），模块职责边界完全正交（存储 / 胶囊 / 尾读 / Hook / MCP / Relay）。
   - GSD Core 是为跨越数周、多服务、需求未收敛的大型工程设计的重型框架；为不足 2,000 行的明确工具引入整套 `.planning/` 目录与 5 阶段仪式，会产生大量模板文档和 Token 损耗，反而拖慢交付。
2. **本规格书已完成 GSD 前半段的核心工作**：
   - GSD Core 最具价值的环节是前期 `Discuss` 与 `Plan` 需求收敛；本文档定稿后，数据表、Hook 协议、写闸门状态机、MCP 工具签名与 CLI 接力机制已经全部拍板，再引入 GSD 跑一遍 Discuss/Plan 属于重复建设。
3. **Hook 叠加污染风险（开发 Hook 插件的大忌）**：
   - `agy-engram` 本身就是一套需要精确观测 `PreInvocation` / `PreToolUse` / `PostToolUse` 延迟（`< 15ms`）和拦截行为的 Antigravity Hook 插件。
   - GSD Core 会注册多套自带守卫 Hook（如 `gsd-workflow-guard`、`gsd-read-injection-scanner`、`gsd-validate-commit`），在开发和调试阶段与 `agy-engram` 以及本机已装的 `agy-vitals`、`agy-fast` 叠加，不仅会侵占 `20,000 tokens` 的全局 Rules 预算，还会在调试写闸门与 Hook 时序时制造干扰噪声。
4. **开发阶段已有更轻、更精准的内置纪律替代方案**：
   - **唯一规格源**：将本定稿方案拷贝为新工作区的 `docs/SPEC.md`；
   - **强验证门禁**：使用 Node.js 内置 `node --test` 编写全模块自动化契约测试（每个 Phase 必须 100% 绿灯才进入下一 Phase）；
   - **原生上下文纪律**：每个 Phase 结束后执行 1 次原子 Git Commit，按需用 Antigravity 原生 `invoke_subagent` 做独立 Code Review 或直接切新会话进入下一 Phase，零额外依赖即可彻底避免开发期 Context Rot。
5. **未来如何看待 GSD Core 与 `agy-engram` 的关系？**
   - 二者处于**不同抽象层**：GSD Core 是面向大型复杂业务项目的**研发流程层（SDD Workflow）**，`agy-engram` 是面向所有项目的**底层运行时抗遗忘基础设施（Memory & Compaction Shield）**。未来若你在其他超大型多模块业务仓库里开发（数万行代码、需求持续演进），可以仅在该项目局部按需引入 GSD Core，而不必在全局或小型工具开发中挂载。

---

## 8. 面向新工作区的分阶段开发与验收蓝图

建议在新工作区以独立 Git 仓库开发（便于版本管理、运行 `node --test`、随时回滚），最后通过仓库自带的 `scripts/install.mjs` 一键同步安装到全局插件目录 `~/.gemini/config/plugins/agy-engram/`。

### 8.1 开发仓库与安装后目录结构

```text
AGY_Engram/                            # 新工作区独立 Git 仓库（插件 ID: agy-engram，显示名: AGY Engram）
├── package.json                       # "type": "module", engines: node >= 22.5, 无 runtime dependencies
├── plugin.json                        # Antigravity 插件清单（name: "agy-engram", displayName: "AGY Engram"）
├── hooks.json                         # 5 类生命周期 Hook 注册
├── mcp_config.json                    # 本地 Stdio MCP 注册
├── rules/
│   └── AGENTS.md                      # 全局静态极简行为规则（严格控制 < 1.5 KB）
├── skills/
│   └── long-run-relay/
│       └── SKILL.md                   # 薄主编排 + 清新子代理 + 跨会话接力按需手册
├── src/
│   ├── paths.mjs                      # DATA_ROOT 统一解析 + Workspace 规范化哈希
│   ├── store.mjs                      # node:sqlite WAL + FTS5 四桶状态与被动轨迹引擎
│   ├── capsule.mjs                    # <= 3000 tokens 确定性恢复胶囊组装 + 文件鲜度检查
│   ├── transcript.mjs                 # transcript.jsonl 增量字节尾读 + 双信号压缩检测
│   ├── hook-entry.mjs                 # 统一 Hook 路由、水位预警、写闸门与 Stop 护栏
│   └── mcp-server.mjs                 # 零依赖 Stdio JSON-RPC 2.0 MCP Server（6 工具）
├── scripts/
│   ├── agy-relay.mjs                  # CLI 无人值守清新上下文跨世代接力器
│   └── install.mjs                    # 一键安装/更新至 ~/.gemini/config/plugins/agy-engram/
└── tests/
    ├── store.test.mjs                 # SQLite WAL 并发、四桶 CRUD、FTS5 检索、路径隔离
    ├── transcript.test.mjs            # 增量尾读、文件截断恢复、信号 A/B 压缩检测
    ├── hooks.test.mjs                 # 模拟 stdin 测试 5 类 Hook、protojson 契约、写闸门+3次熔断
    ├── mcp.test.mjs                   # 真实子进程 Stdio JSON-RPC 握手与 6 工具端到端测试
    └── relay.test.mjs                 # Mock agy CLI 跑通多世代接力、完成停机、空转与报错熔断
```

*(注：因采用纯 ESM 且无需外部依赖，`hooks.json` 与 `mcp_config.json` 可直接指向 `src/hook-entry.mjs` 与 `src/mcp-server.mjs`，免去打包构建步，极简且零构建链路故障。)*

### 8.2 四阶段开发里程碑与硬验收门禁

| 阶段 | 开发内容 | 强制验收标准（全部通过才提交进入下一阶段） |
| :--- | :--- | :--- |
| **Phase 1：存储引擎与恢复胶囊** | `paths.mjs`、`store.mjs`、`capsule.mjs` + `tests/store.test.mjs` | 1. 两个并发 Node 子进程同时读写同一 `state.db` 无 `SQLITE_BUSY` 报错；<br>2. 胶囊在塞入超长数据时严格 `<= 10,500 chars` 且 P0/P1 红线零截断；<br>3. 文件修改后胶囊自动标注 `[STALE]`；<br>4. 目标工作区目录内零新增文件。 |
| **Phase 2：零依赖 MCP Server** | `mcp-server.mjs` + `tests/mcp.test.mjs` | 1. Stdio 通道无任何 stderr 杂音（`--disable-warning=ExperimentalWarning` 生效）；<br>2. `initialize` → `tools/list` → 6 个工具全链路调用与边界错误测试 100% 通过；<br>3. `engram_search` 可准确通过 FTS5 查回已归档任务与历史决策。 |
| **Phase 3：Hook 全周期自愈闭环** | `transcript.mjs`、`hook-entry.mjs`、`hooks.json`、`rules/AGENTS.md` + `tests/transcript.test.mjs`、`tests/hooks.test.mjs` | 1. 模拟 `PreInvocation` 100 次增量尾读平均耗时 `< 15ms`；<br>2. 信号 A（`CHECKPOINT`）与信号 B（Token 骤降）均准确触发胶囊回注并锁闸门；<br>3. 锁闸门期间读操作放行、写操作被拦（前 3 次 `deny`、第 4 次熔断放行）；<br>4. `PostToolUse` 捕获 `engram_ack_rehydrate` 后立刻解锁；<br>5. `rules/AGENTS.md` 实测 `< 1.5 KB`；所有 Hook 返回严格符合 protojson Schema。 |
| **Phase 4：CLI 接力器、安装脚本与真机实测** | `scripts/agy-relay.mjs`、`scripts/install.mjs`、`skills/long-run-relay/SKILL.md` + `tests/relay.test.mjs` | 1. Mock CLI 测试覆盖：多世代正常跑完退出 `0`、空转 2 轮触发 `STALLED`、连续报错触发 `ERROR_LIMIT`、`--dry-run` 与 `--status`；<br>2. 运行 `node scripts/install.mjs` 安装至全局插件目录后重启/开新会话，在全新空目录验证零初始化生效；<br>3. 在测试会话钉选一条红线并手动执行 `/compact`，验证首轮自动回注胶囊 + 写闸门拦截 + 解锁闭环成功，且与 `agy-fast`、`agy-vitals`、`antigravity-pulse` 无任何冲突。 |

### 8.3 新工作区启动提示词模板（可直接复制使用）

当你打开新工作区准备开始开发时，可将本文件复制为新仓库的 `docs/SPEC.md`，并用下面这段话直接开跑：

> 请阅读 `docs/SPEC.md`，严格按照第 8 节的 Phase 1 → Phase 4 顺序开发 `AGY_Engram`（插件 ID: `agy-engram`，显示名: `AGY Engram`）全局 Antigravity 插件。要求：纯 Node.js (>=22.5) ESM 零运行时依赖、不要引入 GSD Core、每完成一个 Phase 必须运行 `node --test` 全部通过并做一次原子 Git Commit 后再推进下一 Phase；在 Phase 4 执行全局安装前请向我确认。
