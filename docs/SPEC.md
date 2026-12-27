# AGY Engram 0.2.0 技术规格

本文说明当前实现。安装与快速上手见[中文 README](../README.zh-CN.md)，行为变化见[更新记录](../CHANGELOG.md)，手工验收见[桌面回归指南](DESKTOP-REGRESSION.md)。

## 1. 运行边界

全局插件由五种 Hook、六个延迟加载的 Stdio MCP 工具和可选的 CLI 接力器组成。三者读写相同格式的工作区数据库。Hook 每次以单独进程运行，MCP 服务可能跨对话驻留。更新插件文件后应重启 Engram MCP 或整个宿主。

```mermaid
flowchart LR
    T["宿主 transcript.jsonl"] --> P["PreInvocation"]
    T --> G["PreToolUse"]
    P <--> D[("工作区 SQLite")]
    G <--> D
    P --> C["恢复胶囊或提醒"]
    G --> W["允许或拒绝工具执行"]
    O["PostToolUse"] --> D
    M["MCP 工具与 ACK"] <--> D
    R["Relay"] <--> D
```

- [安装器](../scripts/install.mjs)要求 Node.js `^22.16.0 || >=24.0.0`，实际创建内存 FTS5 表检验可用性。运行与测试均不需要第三方 npm 包。
- [Hook 清单](../hooks.json)和 [MCP 配置](../mcp_config.json)直接调用 ESM 模块。Hook 通过标准输入接收 JSON，标准输出只写宿主需要的 JSON。异常默认返回 `{}`，避免阻塞宿主。
- Git 用于分支、版本与工作区状态检查。没有可用仓库时仍能恢复 SQLite 记录。实际运行接力才需要 `agy`。

## 2. 存储与迁移

[路径解析](../src/paths.mjs)优先使用 `AGY_ENGRAM_DATA_DIR`，其次使用 `PLUGIN_DATA`、已缓存的路径指针、默认目录 `~/.gemini/data/agy-engram/`。默认指针为 `~/.gemini/cache/agy-engram-data-root.txt`。测试可用 `AGY_ENGRAM_POINTER_FILE` 指向独立文件。

从工作目录向上找到最近的 `.git` 文件或目录，找不到时使用目录本身。对规范化根路径计算 SHA-256，取前 16 个十六进制字符作为工作区 ID。数据根下的 `registry.json` 保存路径映射，`config.json` 可覆盖[默认配置](../src/paths.mjs)。工作区数据库位于 `workspaces/<workspaceId>/state.db`。

[存储层](../src/store.mjs)使用内置 `DatabaseSync`、WAL、`synchronous=NORMAL` 和 3 秒忙等待。写事务通过 `BEGIN IMMEDIATE` 串行化，嵌套写入沿用外层事务。忙锁重试有次数上限。

| 范围 | 表或视图 | 用途 |
| --- | --- | --- |
| 工作区 | `workspace_meta` | 手动或 Relay checkpoint 的全局目标、焦点、下一步、模式及 Git 缓存 |
| 会话 | `conversations` | 以会话 ID 保存 `cursor_json` 和 `meta_json`，会话字段覆盖同名工作区字段 |
| 会话 | `next_actions` | 保存 checkpoint 和 ACK 的下一步、步骤、确认轮次，用于回退 |
| 会话 | `compaction_events` | 保留压缩、重新恢复、确认和熔断事件，当前轮次以游标为准 |
| 项目记忆 | `invariants`、`failures`、`decisions` | 红线、失败原因与重试条件、决策依据及关联文件时间 |
| 项目记忆 | `memory_meta` | 以记忆类型和记录 ID 为联合主键，保存来源、时效和替代关系 |
| 任务 | `tasks` | 任务状态、依赖、优先级、验证证据、备注和分支 |
| 轨迹 | `auto_trace`、`discarded_traces`、`active_traces` | 原始观测、废弃行 ID 和过滤后的有效轨迹视图 |
| 检索 | `archive_fts` | FTS5 索引，覆盖有效和历史红线、归档任务、决策、失败及轨迹 |

正常打开已有库时按需创建缺失的表和视图。旧版 JSON 游标仅在会话缺少 SQLite 游标时作为迁移输入。仍锁定的旧游标需要新的恢复 ID。Relay 预演对已有库使用只读连接，并为旧结构提供临时视图或表，空工作区使用内存库。

## 3. 从提醒到恢复

### 3.1 增量检测

[日志读取器](../src/transcript.mjs)以字节偏移读取新增的 JSONL。末行即使没有换行，只要 JSON 完整就能消费。半行留到下次读取。日志轮换期间空文件本身不会解除已有锁。

有效 token 数为 `input_tokens + cache_read_tokens + cache_write_tokens`，缺失项取零。统计对象是 `PLANNER_RESPONSE`。默认参数如下。

| 参数 | 默认值 | 行为 |
| --- | ---: | --- |
| `softTokenWatermark` | 160000 | 提醒在下个里程碑前保存 |
| `hardTokenWatermark` | 210000 | 提醒立即保存，同轮不再补发软提醒 |
| `checkpointStepInterval` | 45 | 距上次 checkpoint 达到间隔且有成功代码写入时提醒 |
| `tokenCliffMinPeak` | 80000 | 触发骤降判断所需的最小历史峰值 |
| `tokenCliffDropRatio` | 0.7 | 当前值必须严格低于峰值乘此比例 |
| `tokenCliffMinDelta` | 30000 | 峰值与当前值的最小差值 |

步骤类型包含 `CHECKPOINT` 或 `COMPACT` 时产生 `step_type` 信号。没有显式步骤时，三个骤降条件同时满足才产生 `token_cliff`。显式压缩后的首个有效计数建立新峰值，避免同次骤降重复计数。遇到压缩或回退时优先处理恢复，防止旧峰值再次触发提醒。模型调用 `engram_checkpoint` 保存进度本身不代表宿主压缩。

### 3.2 两种到达顺序

[Hook 入口](../src/hook-entry.mjs)在同一工作区事务内读取、更新和保存会话游标。

1. **常规顺序**。若 `PreInvocation` 已能看到压缩，它创建待确认事件、锁定会话并通过 `injectSteps` 注入恢复胶囊。
2. **首响应直接写入**。若宿主在模型请求期间才压缩，`PreToolUse` 会在执行受保护工具前复查日志。优先用本次路径，否则使用同会话记录的路径。命中时先锁定、拒绝，保留空的 `capsuleInjectedAtStep`。下一次 `PreInvocation` 补发同一恢复 ID 的胶囊，事件只记一次。
3. **日志滞后**。发现半行、已跟踪的日志暂时消失或工具步号领先且缺少模型响应时，尚未锁定的写入可被临时拒绝。此时提示 `Transcript is behind this write`，不伪造压缩事件。普通水位提醒仍由 `PreInvocation` 处理。

下图展示一次在模型请求期间发生的自动压缩。首个响应直接请求写文件，下一轮才收到恢复胶囊。

```mermaid
sequenceDiagram
    participant A as Antigravity
    participant H as Hook
    participant T as transcript.jsonl
    participant D as 工作区 SQLite
    participant M as Engram MCP
    A->>H: PreInvocation
    H->>T: 增量读取，尚未发生压缩
    H-->>A: 返回，继续模型请求
    A->>T: 记录自动压缩和首个模型响应
    A->>H: PreToolUse 请求写文件
    H->>T: 复查新增步骤，发现压缩
    H->>D: 建立待确认事件，锁定当前会话
    H-->>A: 拒绝写入，提示核对记忆
    A->>H: 下一轮 PreInvocation
    H->>D: 读取同一恢复 ID，记录注入步骤
    H-->>A: 注入恢复胶囊
    A->>M: engram_ack_rehydrate 提交两个 ID 和下一步
    M->>D: 在同一事务中校验、保存下一步并解锁
    M-->>A: 确认成功，允许继续
    A->>H: PostToolUse
    H->>D: 对齐已提交的 ACK 步骤
```

### 3.3 写闸门与 ACK

受保护工具包括 `edit_file`、`write_file`、`mcp_agy-fast_fast_apply_edits` 和未命中允许列表的 `run_command`。Hook 会解开 `call_mcp_tool` 的对象或 JSON 字符串参数。已知目标路径全部位于宿主 Artifact 目录内的写入可放行。命令分类使用模式匹配，部分测试命令也在允许列表内。测试自身可能产生副作用。

- 待确认状态包含数据库事件行号、恢复轮次及单次恢复 ID。事件行号和恢复 ID 是两个不同的值。
- `engram_ack_rehydrate` 校验会话、当前待确认 ID 和非空下一步，并要求对应事件仍未确认且未熔断。更新事件、解锁和保存下一步在同一事务中完成。`PostToolUse` 只校正已提交操作的步骤，单有工具名无法解锁。
- 胶囊注入前的并行拒绝合计一次。注入后继续累计，默认 `writeGateMaxDenies=3`，第 4 次计数时熔断放行并标记事件。该事件不能再确认。
- 宿主若未提供足够的日志和步骤信息，首写保护可能无法判定。未匹配的工具及异常放行仍受宿主自己的权限控制。

## 4. 对话回退

步骤号倒退、同一步的用户消息替换或 `initialNumSteps` 缩短都可触发回退。按追加顺序扫描，单批多次回退以最早被替换的步骤清理轨迹。重新使用同一步号的新写入拥有新行 ID。

| 最后保留的状态 | 闸门与恢复行为 |
| --- | --- |
| 没有保留任何压缩 | 轮次归零，解除该会话锁定 |
| 保留压缩，未保留 ACK 或熔断 | 生成新的 `rewind_rehydrate` 事件，重新锁定，旧恢复 ID 作废 |
| 保留 ACK 或熔断 | 保持解锁，按保留历史确定下一步 |

删除被替换步骤起的会话下一步记录，回到最近仍有效的动作。无法追溯来源的旧动作不再注入。被废弃的轨迹仅按行 ID 排除，历史仍可查。回退到步骤零还会清除原会话的初始目标、焦点和自主模式。磁盘文件还原由宿主处理，工作区共享任务、红线、失败和决策不会自动回滚。

## 5. 恢复内容与记忆时效

[胶囊生成器](../src/capsule.mjs)以 JavaScript 字符串长度计预算。冷启动默认 2,800，完整胶囊默认 10,500。没有可恢复状态时 `SessionStart` 不注入内容。只有焦点或下一步也能触发摘要。

| 层级 | 内容与取舍 |
| --- | --- |
| P0 | 工作区、会话、恢复协议、轮次、Git 信息与初始目标 |
| P1 | 优先钉选红线，默认最多 15 条。预留下一步和分页提示，规则按整条取舍 |
| P2 | 当前焦点、阻塞与进行中任务 |
| P3 | 已完成任务按是否有 `verified_by` 分组，重开任务会清除旧证据 |
| P4 | 相关失败、原因、重试条件和文件 |
| P5 | 有效成功写入的文件、Git 状态、近期命令和决策鲜度 |
| P6 | 就绪队列与检索提示 |

显式指定 `invariant_offset` 时只返回红线页。单条规则超过预算仍完整返回该条。完整胶囊中，完成清单和失败记录会为后续内容预留空间。实时 Git 状态为空时不恢复旧的脏状态。关联文件时间变化、文件新增或消失、已知 Git 版本不匹配会触发 `STALE`，需重新核对。重放相同决策时保留文件时间基线，更新验证时间后可重新采样。

### 共享记忆

- 红线、失败和决策对象允许设置 `source`，可选 `user`、`model`、`test`、`tool`、`discovery`、`unknown`。新条目默认为 `unknown`。旧红线保留原来源，旧版默认的 `user` 无法追溯是否由用户明示。来源、`verified_at` 和 `git_head` 是记录者提供的线索。宿主可用时补充写入会话和工具步骤。
- `valid_until` 和 `verified_at` 接受带时区的 ISO 8601 时间。读取时达到有效期就停止自动注入。新 ID 通过 `supersedes` 替代同类旧记录。已替代的 ID 不可复用，后继记录到期也不会使旧记录复活。同一 ID 更新不保留旧正文版本。非法时间或无效替代会回滚整批写入。
- 对所有有效失败和决策排序后取最多 25 条失败及 12 条决策。按优先级依次考虑 `task_id` 对应的进行中或阻塞任务、传递依赖、当前会话有效修改文件、分支与来源会话，同分按创建时间倒序。工作区共享范围不因排序而改变。
- 新写入的有效红线进入全文索引。旧库中缺少索引的红线在查询时通过临时 FTS5 表补齐。常规检索无匹配且查询包含汉字时，回退到正文子串查找。三类记忆的搜索结果带有 `active`、`expired`、`retired` 或 `superseded` 状态。只在调用会话匹配来源时返回来源会话 ID。

## 6. MCP 与 Relay

[服务端工具定义](../src/mcp-server.mjs)给出全部参数。直接调用时省略 `workspace_path` 将使用服务进程当前目录。桌面 Hook 通常为 checkpoint、pin、search、rehydrate 和 ACK 补充工作区及会话，拒绝冲突的会话 ID。任务是工作区共享对象。

| 工具 | 关键参数与行为 |
| --- | --- |
| `engram_checkpoint` | `focus`、`next_action`、`initial_goal`、`autonomous_mode`、`current_branch`、`invariants_add`、`tasks_upsert`、`failures_add`、`decisions_add` |
| `engram_pin` | `add` 需要正文，`retire` 需要 ID，可附原因 |
| `engram_task` | `upsert`、`ready`、`archive_done`。所有依赖都为 done 或 archived 时才就绪 |
| `engram_rehydrate` | 可选会话、`max_chars`、`include_git`、`include_trace_limit` 和分页偏移量 |
| `engram_ack_rehydrate` | 必传 `conversation_id`、`recovery_id`、`confirmed_next_action`，可附 `summary_drift_notes` |
| `engram_search` | 必传 `query`，可按 `kind` 过滤。`limit` 默认 10，范围 1–100 |

普通会话的 Stop 仅在启用自主模式、完全空闲、没有后续调用、结束原因为 `NO_TOOL_CALL` 且仍有待办或进行中任务时介入。默认最多续推 2 次。任务 ID、状态或验证证据发生变化时重置计数，查询就绪任务不会重置。

[Relay](../scripts/agy-relay.mjs)通过 `AGY_ENGRAM_RELAY_GEN` 标识子进程。Relay 自行控制停机，不触发交互式 Stop，checkpoint 可使用工作区元数据。目标依次取 `--goal`、`--goal-file`、已保存的初始目标。任务统计覆盖整个列表。新增任务、任务状态或证据变化、选定 checkpoint 内容变化和新 Git 提交计作进展。仅更新时间、出现一次压缩或未提交的文件变化不计入进展。退出码与命令见[接力手册](../skills/long-run-relay/SKILL.md)。

## 7. 数据保护与验证

命令、错误摘要、部分 MCP 自由文本、初始目标等在保存前匹配常见凭据格式。轨迹命令和错误摘要分别截取至 240 和 400 个字符。Relay 日志不保存原始子进程输出。路径、任务 ID、目标和历史记录仍可能含私人信息。脱敏不追溯改写历史，导出前须复核。

备份活动数据库应使用一致性快照，或在无写入时同时保存主库和已有 WAL。只比较主文件大小或表行数无法证明内容一致。升级验证应在副本上执行完整性、外键和逐表内容检查。

[CI 配置](../.github/workflows/ci.yml)覆盖 Windows、macOS、Linux 和两个 Node.js 版本。自动化测试涵盖存储、日志、Hook、Stdio MCP、Relay、安装和跨模块恢复。真实宿主顺序及权限交互需另外执行[桌面回归](DESKTOP-REGRESSION.md)。
