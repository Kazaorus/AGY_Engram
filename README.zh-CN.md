# AGY Engram（`agy-engram`）

[English](README.md) · [简体中文](README.zh-CN.md) · [Changelog](CHANGELOG.md)

[![0.2.0](https://img.shields.io/badge/AGY_Engram-0.2.0-blue)](CHANGELOG.md)
[![CI](https://github.com/Kazaorus/AGY_Engram/actions/workflows/ci.yml/badge.svg)](https://github.com/Kazaorus/AGY_Engram/actions/workflows/ci.yml)
[![Node.js](https://img.shields.io/badge/Node.js-22.16%2B%20%2822.x%29%20%7C%2024%2B-339933)](package.json)
[![Zero Dependencies](https://img.shields.io/badge/dependencies-0-brightgreen)](package.json)
[![Platforms](https://img.shields.io/badge/platforms-Windows%20%7C%20macOS%20%7C%20Linux-blue)](.github/workflows/ci.yml)
[![License](https://img.shields.io/badge/License-Apache_2.0-blue.svg)](LICENSE)

AGY Engram 是 Antigravity 的全局记忆插件。它将项目约束、任务和决策保存在工作区外的 SQLite 数据库中。上下文压缩后，插件会提醒模型核对已完成的工作、失败过的方案和下一步，再继续修改代码。

---

## 为什么需要 AGY Engram？

长时间开发中，自动压缩或 `/compact` 生成的摘要可能只留下“解析器已修复”，却漏掉触发错误的输入、通过的测试，以及不能引入新依赖的约束。AGY Engram 让模型在继续工作前能重新查到这些依据。

- **全局安装，项目无需初始化。** 插件仅使用 Node.js 内置模块，默认在仓库外保存记忆，无需创建项目级 `.agents/` 或修改全局 Gemini 指令。
- **工作区共享记忆，对话独立恢复。** 任务、钉选红线、失败记录和决策归工作区共享。每个对话分别保存焦点、下一步、文件写入轨迹和恢复状态。
- **压缩前提醒保存。** 有效 token 数达到 160K、210K，或距离上次保存满 45 步且期间有代码写入时，提醒模型保存进度。阈值可配置。
- **压缩后恢复与写入保护。** 增量读取会话日志，通过显式压缩步骤和 token 骤降两种信号识别压缩。插件组装恢复胶囊，并在受保护的写入执行前复查日志，覆盖自动压缩后的首次响应。
- **编辑历史消息与对话回退。** 根据保留的步骤恢复下一步和文件轨迹，重置 token 峰值，使被撤销步骤中的确认失效。
- **跨会话 CLI 接力。** 长任务可由新的 `agy` 进程从同一数据库接手一组就绪任务。接力器限制每轮时长、连续失败和空转次数。

---

## 整体架构

```mermaid
flowchart TD
    T["transcript.jsonl"] --> P["PreInvocation · 识别压缩与回退"]
    T --> G["PreToolUse · 写入前复查"]
    P <-->|"游标和写闸门"| D[("工作区 SQLite · WAL + FTS5")]
    G <--> D
    P -->|"保存提醒或恢复胶囊"| A["Antigravity 智能体"]
    A -->|"受保护的写入请求"| G
    G -->|"允许或拒绝"| H["Antigravity 宿主"]
    H -->|"工具执行结果"| O["PostToolUse · 记录轨迹与步骤"]
    O --> D
    A <-->|"按需加载六个工具"| M["Stdio MCP 服务"]
    M <-->|"保存、搜索、恢复与原子确认"| D
    R["CLI 接力器"] <--> D
```

---

## 环境要求

需要 Antigravity 和 **Node.js 22.16 及以上的 22.x，或 Node.js 24 及以上**。安装器会实际检查内置 `node:sqlite` 和 FTS5。无第三方 npm 依赖，无需安装依赖或构建。Git 用于版本检查，CLI 接力另需 `agy`。

---

## 快速安装

### 方式一 · 使用内置安装器（推荐）

在 Windows PowerShell、macOS 或 Linux 终端运行以下命令。

```sh
git clone https://github.com/Kazaorus/AGY_Engram.git
cd AGY_Engram
node scripts/install.mjs --dry-run
node scripts/install.mjs
node scripts/install.mjs --verify
```

安装器会检查插件清单，将 13 个运行文件复制到 `~/.gemini/config/plugins/agy-engram`。测试和文档保留在源码目录。

### 方式二 · 直接克隆到全局插件目录

首次安装也可以把整个仓库放在插件目录。两种方式任选其一。

```bash
git clone https://github.com/Kazaorus/AGY_Engram.git ~/.gemini/config/plugins/agy-engram
```

首次安装后重启 Antigravity，确认 engram MCP 服务列出全部六个工具。

### 更新与卸载

使用安装器时，在源码目录执行 `git pull --ff-only`，然后重新安装并校验。直接克隆时，在插件目录执行 `git pull --ff-only` 即可。升级前请备份数据目录。首次正常打开旧库时，插件会补齐缺失的表和视图。

> **更新后请重启 Engram MCP 服务。** 在插件详情中打开 MCP，找到 engram 的更多操作并选择重启，也可重启 Antigravity。确认 6 个工具就绪。仅新建对话可能继续使用旧进程。`--verify` 检查磁盘上的安装文件，无法确认常驻进程已重载。

卸载时只移除插件目录即可保留记忆。安装器会清理插件目录中废弃的 `src/*.mjs`，不清除独立的数据目录。

---

## 第一次使用

在测试工作区向 Antigravity 发送以下请求。

> 请调用 engram_checkpoint，记录我的明确约束“仅使用 Node.js 内置模块”，来源为 user。当前焦点是解析器，下一步是验证空输入。随后调用 engram_rehydrate，列出约束和下一步，不修改文件。

在同一工作区另开对话，调用 `engram_search` 查询“内置模块”。共享红线应可检索。原会话的焦点和下一步由原会话恢复。若要跨对话交接工作，请显式保存工作区任务。

---

## MCP 工具一览（六个，按需加载）

所有工具均接受 `workspace_path`。桌面 Hook 为常规 checkpoint、pin、搜索、恢复和确认绑定当前会话，并在未指定路径时补全工作区。直接调用 MCP 时请明确目标路径，省略路径时默认使用服务进程的工作目录。省略会话 ID 的 checkpoint 使用工作区元数据。

| 工具名 | 功能说明 |
| :--- | :--- |
| `engram_checkpoint` | 在一个事务内保存 `focus`、`next_action`、`autonomous_mode`、`invariants_add`、`tasks_upsert`、`failures_add` 和 `decisions_add`。 |
| `engram_pin` | 用 `action="add"` 钉选红线，用 `action="retire"` 显式退役。退役后仍可检索。 |
| `engram_task` | 用 `upsert` 维护任务依赖图，用 `ready` 查询依赖已满足的任务，用 `archive_done` 归档完成项。 |
| `engram_rehydrate` | 主动读取带实时 Git 信息的恢复胶囊，或通过从零开始的 `invariant_offset` 分页读取完整红线。 |
| `engram_ack_rehydrate` | 校验 `conversation_id`、单次有效的 `recovery_id` 和非空 `confirmed_next_action`。保存下一步与解锁在同一事务内完成，可附 `summary_drift_notes`。 |
| `engram_search` | 通过 FTS5 检索有效和历史红线、归档任务、决策、失败及工具轨迹。支持 `kind` 和 `limit`。 |

### 记忆历史与搜索

搜索覆盖旧库中未建立索引的永久红线。含汉字的查询在全文检索无匹配时，会继续尝试正文子串匹配。

红线、失败和决策对象支持 `source`、`task_id`、`branch`、`valid_until`、`verified_at` 和 `git_head`。新记录默认来源为 `unknown`，仅明确用户要求标为 `user`。时间使用带时区的 ISO 8601。保留替代历史时，为新条目分配新 ID，并用 `supersedes` 指向同类旧条目。相同 ID 表示原位更新。复用搜索结果前检查 `memory_status`，过期、已退役和已替代条目仅供查证。

---

## 生命周期 Hook 说明

[hooks.json](hooks.json) 注册五类事件。每个 Hook 从标准输入读取 JSON，并按宿主的 protojson 格式返回结果。

| Hook 事件 | 职责说明 |
| :--- | :--- |
| `SessionStart` | 无可恢复状态时返回 `{}`。有活跃状态时注入精简冷启动摘要，默认预算为 2,800 字符。 |
| `PreInvocation` | 按字节增量读取 `transcript.jsonl`，捕获初始目标，发出保存提醒，在模型请求前处理压缩和回退。 |
| `PreToolUse` | 识别直接调用与 `call_mcp_tool` 包装调用。在受保护的编辑和命令执行前复查日志，放行已确认仅写入 Artifact 目录的编辑及允许列表内的命令。 |
| `PostToolUse` | 在 `auto_trace` 中记录工具执行结果，校正已提交动作的宿主步骤，定期刷新 Git 缓存。解锁由 MCP 服务在 ACK 事务中完成。 |
| `Stop` | 自主模式下，智能体完全空闲且仍有待办或进行中任务时，默认最多提醒继续两次。任务或验证证据变化后重置计数。接力器自行决定停机。 |

### 恢复胶囊包含什么？

胶囊首先列出恢复指令和初始目标（P0）。展示钉选红线（P1）时会为下一步预留空间，随后按预算列出焦点和阻塞项（P2）、按验证证据分组的完成项（P3）、相关失败记录（P4）、文件改动、命令和决策（P5），以及就绪任务（P6）。

与当前任务、依赖项、修改文件、分支或对话相关的失败记录和决策优先展示。`STALE` 表示关联文件状态或 Git 版本发生变化。写入失败的文件不会计入已观测修改。

### 恢复流程

1. `SessionStart` 在有活跃状态时注入简短摘要。`PreInvocation` 增量读取日志，在高水位或长时间编辑后提醒保存进度。提醒不会替模型执行 checkpoint。
2. 检测到压缩后，恢复胶囊列出约束、下一步、阻塞项、验证证据和近期轨迹。默认上限为 10,500 字符。按提示调用 `engram_rehydrate(invariant_offset=N)`，读取超出预算的完整红线。
3. 遇到 `ACTION REQUIRED` 或 `Write Gate` 时，如未收到胶囊，先调用 `engram_rehydrate`。核对摘要、胶囊和标为 `STALE` 的文件。使用当前胶囊的会话 ID、恢复 ID 和已确认的下一步调用 `engram_ack_rehydrate`。不要反复尝试写入。
4. 如果看到 `Transcript is behind this write`，等待下一轮日志同步。日志滞后本身不会生成压缩事件。

写闸门覆盖 `edit_file`、`write_file`、`mcp_agy-fast_fast_apply_edits` 和部分 `run_command` 调用。它依赖宿主提供日志和步骤信息。默认累计拒绝三次后，胶囊已注入时的第四次尝试会熔断放行。注入前的并行拒绝合计一次。Hook 异常时默认放行，工具权限仍由宿主管理。

### 对话回退

| 回退位置 | 恢复结果 |
| --- | --- |
| 保留压缩及确认或熔断解锁 | 保持解锁，保留仍有效的下一步和文件轨迹 |
| 保留压缩，撤销解锁 | 重新锁定，发放新恢复 ID，旧确认失效 |
| 撤销压缩 | 恢复此前仍有效的压缩轮次及闸门状态 |

回退不会自动撤销磁盘文件或工作区共享记忆。废弃轨迹仍可在历史搜索中查到。请另行核对文件内容。

---

## CLI 跨会话接力器（`scripts/agy-relay.mjs`）

对话经历两轮压缩且仍有待办或进行中任务时，胶囊可能提示 `[RELAY_ADVISORY]`。可按[接力手册](skills/long-run-relay/SKILL.md)将长任务拆成有依赖关系的子任务。每轮启动新的 `agy` 进程，读取胶囊并接手一组就绪任务。

从源码目录运行，先替换示例中的工作区路径。第一条命令查看状态，第二条预演提示词，最后一条实际启动接力。预演不会启动 `agy`、创建工作区数据库或保存目标。

**macOS / Linux**

```bash
node scripts/agy-relay.mjs --workspace "/path/to/repo" --status
node scripts/agy-relay.mjs --workspace "/path/to/repo" --goal "Verify the parser and its tests" --dry-run
node scripts/agy-relay.mjs --workspace "/path/to/repo" \
  --goal "Verify the parser and its tests" \
  --max-generations 12 \
  --tasks-per-gen 2 \
  --gen-timeout-min 25 \
  --max-stall-gens 2 \
  --max-failures 3
```

**Windows (PowerShell)**

```powershell
node scripts/agy-relay.mjs --workspace "C:\path\to\repo" --status
node scripts/agy-relay.mjs --workspace "C:\path\to\repo" --goal "Verify the parser and its tests" --dry-run
node scripts/agy-relay.mjs --workspace "C:\path\to\repo" `
  --goal "Verify the parser and its tests" `
  --max-generations 12 `
  --tasks-per-gen 2 `
  --gen-timeout-min 25 `
  --max-stall-gens 2 `
  --max-failures 3
```

若 `agy` 不在 PATH 中，用 `--agy-bin` 或 `AGY_BIN` 指定路径。可用 `--model` 选择 CLI 支持的模型。可选的 `--yolo` 会跳过 CLI 权限确认。目标按 `--goal`、`--goal-file`、已保存目标的顺序选取。

接力器统计完整任务队列。任务或验证证据变化、有效的 checkpoint 内容变化和新 Git 提交计为进展。查询就绪任务、重复保存相同的 checkpoint 都不会重置空转计数。

### 接力退出码

| 退出码 | 状态 | 含义 |
| :--- | :--- | :--- |
| `0` | `COMPLETED` | 所有任务均已完成或归档。帮助、状态查询及预演成功也返回 0。 |
| `1` | `USAGE_ERROR` | 参数非法，或工作区无任务且未指定或保存目标。 |
| `2` | `STALLED` | 无就绪任务或达到空转上限。 |
| `3` | `ERROR_LIMIT` | 连续失败或超时达到上限，或末轮进程在标记任务全部完成后失败。 |
| `4` | `MAX_GENERATIONS` | 达到接力轮数上限，仍有未完成任务。 |

---

## 存储隔离与配置

数据根目录按以下顺序选取。

1. 环境变量 `AGY_ENGRAM_DATA_DIR`
2. 宿主注入的 `PLUGIN_DATA`
3. 路径指针 `~/.gemini/cache/agy-engram-data-root.txt`
4. 默认目录 `~/.gemini/data/agy-engram/`

插件将 `PLUGIN_DATA` 缓存至指针文件，方便 CLI 定位同一数据目录。工作区 ID 取规范化 Git 根目录路径的 SHA-256 前 16 位十六进制字符。非 Git 工作区使用目录本身。会话游标保存在 SQLite 中，旧版 JSON 游标仅用于迁移。

```text
<DATA_ROOT>/
├── config.json                              # 可选阈值覆盖配置
├── registry.json                            # Workspace ID -> 规范路径映射表
├── cursors/                                 # 旧版 JSON 游标
└── workspaces/<workspaceId>/
    ├── state.db                             # SQLite WAL + FTS5 状态库
    └── relay-logs/
        ├── gen-001.log
        ├── latest-summary.json
        └── relay-summary.json
```

项目库在 `workspaces/<workspaceId>/state.db`，同一 Git 根下的子目录共享记忆。备份运行中的 SQLite 库时应包含尚未写回的 WAL，或使用一致性快照。插件对常见凭据格式做脱敏，旧记录不会被重写。路径、目标、命令或预演输出仍可能包含私人信息。请勿提交真实记忆库、日志或凭据。

可在数据根目录的 `config.json` 覆盖默认值。

```json
{
  "softTokenWatermark": 160000,
  "hardTokenWatermark": 210000,
  "checkpointStepInterval": 45,
  "tokenCliffMinPeak": 80000,
  "tokenCliffDropRatio": 0.7,
  "tokenCliffMinDelta": 30000,
  "writeGateMaxDenies": 3,
  "stopMaxNudges": 2,
  "capsuleMaxChars": 10500,
  "coldStartMaxChars": 2800,
  "maxPinnedInvariants": 15
}
```

---

## 开发与测试

```sh
npm test
node --test
node scripts/install.mjs --dry-run
```

[技术规格](docs/SPEC.md) · [桌面回归指南](docs/DESKTOP-REGRESSION.md)

---

## 开源协议

本项目基于 [Apache License 2.0](LICENSE) 开源。
