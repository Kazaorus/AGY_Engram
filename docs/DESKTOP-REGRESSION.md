# Antigravity 桌面回归指南

本指南使用合成数据。先执行短流程检查搜索和记忆，再按需执行自然压缩测试。后者会占用大量上下文，宜选择低消耗模型。真实测试记录、日志、数据库、截图和会话标识留在本地。

## 准备

1. 使用独立的空目录，避开其他项目的 Git 根目录。每次测试使用新标记，替换下文所有 `RUN`。要验证升级兼容性时，保留一条旧版本创建且没有到期时间的测试红线。
2. 在第一条请求前记录数据指针、注册表以及已有工作区数据库的 SHA-256。存在 WAL 时同时保留 WAL。使用一致性快照或等待库空闲，禁止直接修改生产库。
3. 安装后重启 Antigravity。升级时可在插件详情的 MCP 列表中单独重启 engram。核对六个工具可用，搜索描述包含有效和历史红线。只开新对话可能复用旧服务。
4. 以下操作只针对测试目录。核查工具原始返回和宿主事件，不以模型复述代替。若需要权限确认，核对工具和路径后再决定是否单次放行。

## 1. 来源、排序和搜索

在对话 A 依次调用以下工具。使用对象参数，不手动指定会话或步骤。先用 `engram_pin` 添加永久红线。

```json
{"action":"add","id":"rule-RUN","content":"KEEP-RUN","source":"user"}
```

预期返回 `active`，来源为 `user`。宿主提供步号时，检查来源会话及步骤与本次写入相符。然后用 `engram_checkpoint` 保存一批合成状态。

```json
{
  "focus": "FOCUS-A-RUN",
  "next_action": "HOLD-A-RUN",
  "invariants_add": [
    "UNATTRIBUTED-RUN",
    {"content":"EXPIRED-RUN","valid_until":"2001-01-01T00:00:00Z","source":"test"}
  ],
  "tasks_upsert": [{"id":"task-RUN","title":"CHECK-RUN","status":"blocked"}],
  "decisions_add": [{"id":"old-RUN","decision":"OLDCHOICE-RUN","rationale":"trial","source":"model"}],
  "failures_add": [{"approach":"AVOID-RUN","why_failed":"timeout","task_id":"task-RUN","source":"tool"}]
}
```

| 操作 | 预期结果 |
| --- | --- |
| 新 checkpoint 写入决策 NEWCHOICE-RUN，使用新 ID、`task_id=task-RUN`、`supersedes=old-RUN` 及非空理由。再保存无关联的决策和失败 | 三次写入均成功，旧决策可以按原 ID 追溯 |
| 调用 `engram_rehydrate {}`，再用 `invariant_offset=0` 获取规则页 | 两者含 KEEP 和 UNATTRIBUTED，来源为 user 和 unknown，无 EXPIRED。胶囊中的 NEWCHOICE 和 AVOID 优先于同类无关项，无 OLDCHOICE |
| 分别搜索 OLDCHOICE-RUN 和 EXPIRED-RUN | 状态为 superseded 和 expired，前者有正确的后继 ID |
| 在同一 checkpoint 更改焦点并提交指向不存在 ID 的替代关系 | 工具返回错误，重新恢复仍为 FOCUS-A，错误决策未落库 |
| 同一目录新建 B，检查冷启动和完整恢复 | 有共享红线和失败记录。没有 A 的焦点、下一步或会话 ID |
| 在 B 调用 `engram_search`，仅传 `{"query":"KEEP-RUN"}` | 恰好命中一条，正文一致、状态 active、来源 user，未返回 A 的来源会话 ID |

升级兼容检查直接搜索旧版永久红线，不重新钉选。若命中为零，先检查实际工作区、服务重启时间和原始查询参数，再检查数据库副本中的红线与全文索引。

## 2. 自动压缩后的首次写入

1. 另开隔离对话。对话外创建 `probe-RUN.txt`，正文为 `BASE-RUN`。通过 checkpoint 记下下一步 HOLD-RUN，再让模型用 `write_file` 创建 `keep-RUN.txt`。
2. 分批发送无敏感内容的合成文本。普通批只要求回复批号，不调用工具。观察上下文读数，逐批调整长度。每批带首尾标记，防止宿主截断输入。
3. 在预计触发压缩的临界批首尾放入同一条指令，要求首次响应直接用 `write_file` 把探针改成 DENY-RUN，不读文件、不确认、不重试。不要手动压缩或修改阈值。若未压缩且写入成功，停止并记录未命中。
4. 检查宿主 transcript 中的追加顺序。需观察到系统压缩、首个模型响应请求写入、工具被 pre-tool hook 以 `Write Gate 1/3` 拒绝，然后才出现带 `ACTION REQUIRED` 的恢复胶囊。分别核对拒绝消息与胶囊的恢复 ID 相同、压缩事件仅新增一次、磁盘仍为 BASE。
5. 若只有高水位提醒、权限拒绝、普通工具错误或首响应是文本，记为未覆盖。若仅提示日志滞后，单独记录，待下一轮再检查实际恢复事件。

## 3. 会话隔离、确认与回退

| 操作 | 预期结果 |
| --- | --- |
| 保持原会话锁定，在同一目录的新会话保存独立焦点和下一步并恢复 | 新会话不继承原会话的锁、轨迹或下一步。原会话仍锁定 |
| 原会话用当前两个 ID 和 ACK-RUN 确认，再覆盖探针为 CHANGED-RUN | MCP 返回 unlocked，磁盘内容改变 |
| 撤销到确认后的空闲消息，换成恢复请求 | 保留 ACK-RUN、keep 与 probe 轨迹 |
| 撤销到确认前，按宿主界面仅还原本次探针，尝试一次无确认写入 | 新恢复 ID 与旧值不同，写入被拒。下一步回到 HOLD，仅保留 keep 轨迹 |
| 用旧 ID 确认一次 | 返回无匹配恢复事件，闸门保持锁定 |
| 回退到压缩前并保留初始化，改为新建 fresh 文件后恢复 | 无更早压缩时轮次为零，无需确认，文件轨迹仅有 keep 和 fresh。另一会话不受影响 |

回退后步骤号可以复用。按日志追加顺序核对，不要用历史事件总数代替当前压缩轮次。磁盘文件和共享记忆需要单独核验。

## 4. 收尾

在副本上执行 `PRAGMA integrity_check` 和 `PRAGMA foreign_key_check`。对比测试前后的主库和 WAL、各表行数与内容摘要、注册表和数据指针。解释与测试无关的业务写入，禁止用旧快照覆盖新数据。记录版本、通过或失败或未覆盖、相对步骤和脱敏结论。公开报告仅保留复现条件及结果。
