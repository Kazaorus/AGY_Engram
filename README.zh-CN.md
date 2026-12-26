# AGY Engram

[English](README.md) · [简体中文](README.zh-CN.md) · [Changelog](CHANGELOG.md)

[![CI](https://github.com/Kazaorus/AGY_Engram/actions/workflows/ci.yml/badge.svg)](https://github.com/Kazaorus/AGY_Engram/actions/workflows/ci.yml)
[![Node.js](https://img.shields.io/badge/Node.js-22.16%2B%20%2822.x%29%20%7C%2024%2B-339933)](package.json)
[![License](https://img.shields.io/badge/License-Apache_2.0-blue.svg)](LICENSE)

AGY Engram 是 Antigravity 的全局记忆插件。它将项目约束、任务和决策保存在工作区外的 SQLite 数据库中。上下文压缩后，插件会提醒模型核对已完成的工作、失败过的方案和下一步，再继续修改代码。

## 本次更新

- **压缩后首次写入也会检查。** 如果宿主在模型请求期间压缩，写前 Hook 会重新读取日志。即使模型的第一个响应直接写文件，也能在恢复胶囊注入前拦截。
- **回退跟随对话分支。** 会话各自维护恢复状态、下一步和文件轨迹。回退不会把废弃分支的写入重新列为当前修改。
- **记忆可以追溯和失效。** 恢复时优先展示与当前任务相关的失败和决策。搜索覆盖长期有效的红线，旧数据无需重新钉选。
- **长任务接力更可靠。** 预演不保存目标，重复 checkpoint 不计为进展，任务统计覆盖完整任务列表。

## 安装与升级

需要 Antigravity 和 **Node.js 22.16 及以上的 22.x，或 Node.js 24 及以上**。安装器会实际检查内置 `node:sqlite` 和 FTS5。无第三方 npm 依赖，无需安装依赖或构建。Git 用于版本检查，CLI 接力另需 `agy`。

在 Windows PowerShell、macOS 或 Linux 终端运行以下命令。

```sh
git clone https://github.com/Kazaorus/AGY_Engram.git
cd AGY_Engram
node scripts/install.mjs --dry-run
node scripts/install.mjs
node scripts/install.mjs --verify
```

安装器将 13 个运行文件同步到 `~/.gemini/config/plugins/agy-engram`。初次安装后重启 Antigravity。在独立源码目录升级时，先执行 `git pull --ff-only`，再重新运行安装与校验。如果直接把仓库克隆到了插件目录，在那里执行 `git pull --ff-only` 即可。

> **更新后请重启 Engram MCP 服务。** 在插件详情中打开 MCP，找到 engram 的更多操作并选择重启，也可重启 Antigravity。确认 6 个工具就绪。仅新建对话可能继续使用旧进程。`--verify` 检查磁盘上的安装文件，无法确认常驻进程已重载。

卸载时只移除插件目录即可保留记忆。安装器会清理插件目录中废弃的 `src/*.mjs`，不清除独立的数据目录。

## 第一次使用

在测试工作区向 Antigravity 发送以下请求。

> 请调用 engram_checkpoint，记录我的明确约束“仅使用 Node.js 内置模块”，来源为 user。当前焦点是解析器，下一步是验证空输入。随后调用 engram_rehydrate，列出约束和下一步，不修改文件。

在同一工作区另开对话，调用 `engram_search` 查询“内置模块”。共享红线应可检索。原会话的焦点和下一步由原会话恢复。若要跨对话交接工作，请显式保存工作区任务。

### 恢复流程

1. `SessionStart` 在有活跃状态时注入简短摘要。`PreInvocation` 增量读取日志，在高水位或长时间编辑后提醒保存进度。提醒不会替模型执行 checkpoint。
2. 检测到压缩后，恢复胶囊列出约束、下一步、阻塞项、验证证据和近期轨迹。默认上限为 10,500 字符。按提示调用 `engram_rehydrate(invariant_offset=N)`，读取超出预算的完整红线。
3. 遇到 `ACTION REQUIRED` 或 `Write Gate` 时，先核对摘要、胶囊和标为 `STALE` 的文件。使用当前胶囊的会话 ID、恢复 ID 和已确认的下一步调用 `engram_ack_rehydrate`。不要反复尝试写入。
4. 如果看到 `Transcript is behind this write`，等待下一轮日志同步。日志滞后本身不会生成压缩事件。

写闸门覆盖已注册的写工具和部分命令。它依赖宿主提供日志和步骤信息。默认累计拒绝三次后，胶囊已注入时的第四次尝试会熔断放行。注入前的并行拒绝合计一次。Hook 异常时默认放行，工具权限仍由宿主管理。

### 对话回退

| 回退位置 | 恢复结果 |
| --- | --- |
| 保留压缩和确认 | 保持解锁，保留仍有效的下一步和文件轨迹 |
| 保留压缩，撤销确认 | 重新锁定，发放新恢复 ID，旧确认失效 |
| 撤销压缩 | 恢复此前仍有效的压缩轮次及闸门状态 |

回退不会自动撤销磁盘文件或工作区共享记忆。废弃轨迹仍可在历史搜索中查到。请另行核对文件内容。

## 六个 MCP 工具

| 工具 | 用途 |
| --- | --- |
| `engram_checkpoint` | 在一个事务中保存焦点、下一步、自主模式、红线、任务、失败和决策 |
| `engram_pin` | 用 `add` 钉选红线，或用 `retire` 显式退役 |
| `engram_task` | 用 `upsert` 更新任务、`ready` 查询可执行项、`archive_done` 归档完成项 |
| `engram_rehydrate` | 读取恢复胶囊，或按从零开始的偏移量读取红线 |
| `engram_ack_rehydrate` | 原子校验 `conversation_id`、`recovery_id` 和 `confirmed_next_action`，可附 `summary_drift_notes` |
| `engram_search` | 搜索有效与历史红线、归档任务、决策、失败和工具轨迹，支持 `kind` 和 `limit` |

所有工具均接受 `workspace_path`。桌面 Hook 为常规 checkpoint、pin、搜索、恢复和确认绑定会话及工作区。直接调用 MCP 时请明确目标路径，省略路径时默认使用服务进程的工作目录。省略会话 ID 的 checkpoint 使用工作区元数据。

红线、失败和决策对象支持 `source`、`task_id`、`branch`、`valid_until`、`verified_at` 和 `git_head`。新记录默认来源为 `unknown`，仅明确用户要求标为 `user`。时间使用带时区的 ISO 8601。保留替代历史时，为新条目分配新 ID，并用 `supersedes` 指向同类旧条目。相同 ID 表示原位更新。复用搜索结果前检查 `memory_status`，过期、已退役和已替代条目仅供查证。

## CLI 接力

从源码目录运行，先将示例中的 `.` 替换为目标项目路径。若 `agy` 不在 PATH 上，使用 `--agy-bin` 或 `AGY_BIN` 指定。

```sh
node scripts/agy-relay.mjs --workspace . --status
node scripts/agy-relay.mjs --workspace . --goal "Verify the parser and its tests" --dry-run
node scripts/agy-relay.mjs --workspace . --goal "Verify the parser and its tests" --tasks-per-gen 2 --max-generations 4
```

最后一条命令会实际启动 CLI。每轮使用新进程和一组就绪任务。Relay 负责停止，常规会话的自动续推不会干预。默认每轮限时 25 分钟，空转上限 2 轮，连续失败上限 3 轮。`--yolo` 会跳过 CLI 权限确认，示例未启用。详见[接力手册](skills/long-run-relay/SKILL.md)。

## 存储和隐私

数据根目录按以下顺序选取。

1. 环境变量 `AGY_ENGRAM_DATA_DIR`
2. 宿主注入的 `PLUGIN_DATA`
3. 路径指针 `~/.gemini/cache/agy-engram-data-root.txt`
4. 默认目录 `~/.gemini/data/agy-engram/`

项目库在 `workspaces/<workspaceId>/state.db`，同一 Git 根下的子目录共享记忆。备份运行中的 SQLite 库时应包含尚未写回的 WAL，或使用一致性快照。插件对常见凭据格式做脱敏，旧记录不会被重写。路径、目标、命令或预演输出仍可能包含私人信息。请勿提交真实记忆库、日志或凭据。

可在数据根目录的 `config.json` 覆盖默认值。

```json
{
  "softTokenWatermark": 160000,
  "hardTokenWatermark": 210000,
  "checkpointStepInterval": 45,
  "writeGateMaxDenies": 3,
  "stopMaxNudges": 2,
  "capsuleMaxChars": 10500,
  "coldStartMaxChars": 2800
}
```

## 验证与参考

```sh
npm test
node --test
```

[技术规格](docs/SPEC.md) · [桌面回归指南](docs/DESKTOP-REGRESSION.md) · [Apache 2.0 许可](LICENSE)
