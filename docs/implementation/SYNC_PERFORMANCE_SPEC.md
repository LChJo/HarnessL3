# 同步性能与增量核验联合规格

- 当前进展见第 12 节。前九节保留 v0.64 的设计、决策和当时实测。
- 范围：HarnessL3（`I:\AI\HarnessL3`）与 Joi-pi（`I:\AI\Joi-pi`）两侧。
- 关联：`docs/spec/observation-sync.md`、`docs/spec/cli-contract.md`、`docs/spec/acceptance.md`（TC07/08/17/22/23/27）、`docs/implementation/ARCHITECTURE_REDESIGN_SPEC.md`、D07/D08/D09/D14。
- 起因：Joi-pi 仓库的同步状态长期 pending，`sync status` 单次约 43 秒，首次冷调用超过 CLI 120 秒等待预算，`sync verify` 需要两次全量采集。

## 1. 实测事实

环境：Windows，Node 24.22.3，git 2.51.0.windows.1，Joi-pi 工作区 7,195 个 tracked 文件、906 个目录。

| 观测 | 数值 | 来源 |
| --- | --- | --- |
| `sync status`（热） | 约 43 秒 | 实际 CLI 调用 |
| `sync status`（服务冷启动后首次） | 超过 120 秒，返回 `REQUEST_TIMEOUT` | 实际 CLI 调用 |
| `sync verify` | 两次全量采集（preflight + current），约 86 秒以上 | `core/freshness.ts` `verify()` |
| pending 路径 | 7,202，等于整个仓库 | `sync status` 回执 |
| `verifiedAt` | null，登记以来从未通过 verify | `sync status` 回执 |
| watcher 租约 | 5 分钟，到期调用 `gap()` | `core/freshness.ts` `activate()` |
| gap 之后 | 下一次采集把整个 manifest 合并回 pending | `core/freshness.ts` `apply()` |

同一工作区的微基线（串行、热缓存）：

| 操作 | 耗时 |
| --- | --- |
| 全部文件读取加 SHA-256，串行 | 4.9 秒 |
| 同上，并发 8 | 1.3 秒 |
| `git status` 分块 pathspec（每批 100 条，72 次进程） | 4.6 秒 |
| `git status` 整工作区一次 | 0.07 秒 |
| 全部文件 `lstat` | 0.23 秒 |
| 全部文件 `realpath` | 0.76 秒 |
| 每文件逐级 `lstat` 祖先（`checkParents`） | 0.77 秒 |

结论：采集时间主要花在元数据系统调用和 git 进程启动上，不是哈希。两遍 `sourceEntry` 各自重复 `checkParents` 和两次 `realpath`，`gitState` 前后各做一次分块 `git status`。

## 2. 目标与非目标

目标：

- G1 单次全量采集成本下降一个量级，10 万文件仓库可在分钟级完成。
- G2 pending 只表示"字节与上次核验不同或未被核验"，不再因空闲或重启把整个仓库标为待核验。
- G3 扫描范围可以等于建模范围，范围外文件不进入 manifest。
- G4 Joi-pi 不在热路径调用扫描；每个任务阶段最多一次核验循环，耗时操作落在空闲或低频点。
- G5 所有改动可逐项回退，不改 manifest 和策略的既有编码。

非目标：

- 不削弱 verified 绑定和 proof 的完整来源核验：两遍原字节核验、前后 Git 状态检查、提交前版本检查和严格 CAS 全部保留。
- 不用 mtime、TTL 或增量观测替代当前内容。
- 不引入后台周期全扫、Hook 或自动语义审核。
- 不改 `sourceVersion`、manifest 和策略的既有字段含义。

## 3. HarnessL3 侧改动

### S1 整工作区一次 `git status`

问题：`gitState` 把 tracked 路径按每批 100 条拼 pathspec 调用 `git status`，7,195 个文件需要 72 次 git 进程，前后两次 `gitState` 共约 9 秒。

方案：候选数超过阈值（实施值 1000）时改为一次不带 pathspec 的整工作区 `git status`，再按 `included()` 过滤记录；候选数不超过阈值时保留分块。`statusTokens` 仍只包含范围内的记录，`dirty` 判定和 token 含义不变。

理由：整工作区 status 由 git 自身 stat 缓存完成，实测 0.07 秒；分块方案的进程启动成本随文件数线性增长。

验收：范围内外混合的 dirty/untracked 样本，`dirty` 与 token 与分块实现一致；`GIT_OPTIONAL_LOCKS=0` 保持，扫描不改写索引。

### S2 每遍目录缓存

问题：`checkParents` 对每个候选逐级 `lstat` 祖先，`sourceEntry` 在读文件前后各调用一次，`gitState` 和 untracked 遍历也各调用一次。同一目录在一遍内被重复检查数百次。

方案：每遍采集建立 `Map<目录, Promise<检查结果>>`，同一遍内复用；该遍结束后重新读取所有用过的目录，变为链接、被替换或消失则以 `SOURCE_SCAN_RACE` 失败并重扫。源码条目读取不再做 `realpath`，祖先检查和文件身份检查不变。未跟踪发现在分类和下钻前仍逐项重新检查祖先，不使用缓存。

理由：链接祖先的检测目标不变。遍末复核发生在所有读取之后，持久替换一定被发现；缓存只消除同一遍内的重复系统调用。未跟踪发现是"下钻前必须重新确认"的边界，保持逐项检查。

验收：链接祖先、junction、目录替换为链接、扫描期间目录消失的既有负例全部保持；每遍目录级 `lstat` 次数与目录数同阶。

### S3 有界并发 `sourceEntry`

问题：两遍 `sourceEntry` 完全串行，读取加哈希占每遍大部分时间。

方案：两遍都用有界并发（实施值 8）处理候选，结果按路径排序后进入 manifest；超过 16 MiB 的文件串行读取，使峰值内存不随最大文件增长。失败时只继续更低序号的任务，报告的失败与串行一致。并发只影响调度，不影响条目内容、排序和两遍比对。

理由：实测并发 8 把读取加哈希从 4.9 秒降到 1.3 秒，且不改变任何语义。

验收：同一夹具的 manifest 与串行实现逐字节一致；`SOURCE_SCAN_RACE` 注入仍被两遍比对发现；峰值 RSS 有界并记录。

### S4 `sync verify` 单次采集（决策 D-A）

问题：`verify()` 在进入写队列前做一次 preflight 采集，进入队列后再做一次 current 采集，并比较两者的 epoch、generation、sourceVersion、sourceScanRevision 和 modelRevision。两次全量采集使 verify 成本翻倍。

方案：只在写队列内做一次采集，保留与 proof 绑定的全部比较（`sourceEpoch`、`expectedSourceVersion`、`expectedModelRevision`、`sourceScanRevision`）和采集前后的 generation 比较。

理由：preflight 与 current 的比较只覆盖"请求到达与进入队列之间发生的变化"。这类变化若被 watcher 观察到，会推进 epoch 和 generation，proof 绑定比较即可拒绝；若没被观察到，它已经包含在 current 采集里，而 `sourceVersion.treeHash` 是整个 manifest 的摘要，proof 绑定比较同样拒绝。因此单次采集不降低检出能力。

验收：请求排队期间注入文件写入、模型写入、gap 和字节回退，全部仍返回 `SYNC_RACE` 且 `recovery` 字段完整；失败回执可按原 requestId 重放。

### S5 gap 之后按字节差异计算 pending（决策 D-B）

问题：watcher 租约到期、服务重启、watcher 错误或未知事件都会调用 `gap()`，把 `pendingWorkspace` 置真。下一次完整采集把上一份和当前 manifest 的全部条目合并进 pending。空闲 5 分钟或重启一次，整个仓库重新变成待核验。

方案：

1. gap 仍然推进 `sourceEpoch`，旧 proof 仍然不能跨 epoch 生效。
2. 下一次完整采集后，pending 只增加"与上一份完整 manifest 相比字节或条目类型变化的路径"，加上此前已 pending 的路径和证据异常路径。上一份 manifest 不可用时保持现有行为。
3. 新增状态字段 `unattested: boolean` 和 `unattestedReason`（`service-restart`、`lease-expired`、`watcher-error`、`git-state`、`config-changed`、`identity-changed`、`state-store-error`、`unknown-event`）。`unattested` 为真时 `state` 保持 `pending`，即使 pending 路径为空。
4. 一次成功的 `sync verify` 清除 `unattested`。
5. 策略变化时，新范围整体待核验，被新策略移出范围的路径离开 pending。每次采集后，仍存在但不在当前 manifest 且未被当前实体引用的路径离开 pending；已不存在的路径保留供删除核验。没有这一条，收窄范围后旧范围的 pending 会永久保留。

理由：gap 之后本来就做完整采集，逐条比较 manifest 与"重新读取全部字节"同样安全。未变化的路径此前已被核验过，把它们重新标为待核验只产生无法完成的义务：7,202 条路径无法逐条诚实声明，`verified` 实际不可达。`unattested` 保证停机间隙不会被误报为 verified，同时让"需要重新声明"与"字节确实变了"在回执里可区分。

验收：gap 后无字节变化时 pending 为空、`state=pending`、`unattested=true`；有变化时 pending 只含变化路径；A→B→A 字节回退在 gap 后仍不报 verified；旧 proof 在新 epoch 下仍被拒绝。

### S6 `source.includePatterns`（决策 D-C）

问题：扫描策略固定 `includePatterns: ["**"]`，项目只能用 `excludePatterns` 排除。要把范围收到建模范围，必须逐个列出其余所有目录，新增目录会重新进入扫描。

方案：`project.json` 的 `source` 增加可选 `includePatterns`，语义与 `excludePatterns` 同一受限 posix-glob-v1 方言，根锚定、区分大小写、不支持否定。路径被包含的条件是它本身或任一祖先匹配某个 include 模式，且未被排除。策略编码始终写入 `includePatterns`（未配置时为 `["**"]`），未配置项目的摘要与现有完全一致。

理由：建模范围是"模型声明覆盖的路径"，用 include 表达比用 exclude 反向表达稳定。策略变化仍递增 epoch 并待核验，范围缩小不会被当作"源码没变"。

验收：未配置项目 `sourceScanRevision` 不变；配置后范围外文件不进入 manifest、不产生 pending；显式证据引用的范围外文件仍被观测并保持待核验；策略变更使旧 proof 失效；`sync status` 回执能看到生效的 include/exclude 模式。

### S7 回执与帮助

- `sync status` 和 `sync verify` 回执增加 `unattested`、`unattestedReason`、生效的 `source.includePatterns` / `source.excludePatterns`。
- `sync status --help` 说明采集是全量的，以及 `scanPending` / `SOURCE_CHANGING` 的等待语义。
- 有界回执投影把新增字段列入重要字段集合。

### S8 不改的部分

- watcher 租约仍为 5 分钟。S5 之后租约到期的代价只是 `unattested`，不再重挂整个仓库。
- 两遍原字节核验不变。
- 增量观测仍只用于 pending，不用于 status、verify 或任务绑定。
- 不新增"缓存 status"或"非绑定 status"命令。

## 4. Joi-pi 侧改动

### P1 扫描范围对齐建模范围

依赖 S6。Joi-pi 的 `.harness/project.json` 改为声明 `source.includePatterns`，范围是 `packages/coding-agent/src/joi`、两个被证据引用的测试文件和 `AGENTS.md`。S6 落地前用 `excludePatterns` 过渡。

效果：采集成本、pending 规模和 gap 重置范围都从"整个仓库"降到"建模范围"。范围外的改动不再进入 pending，它们本来也没有模型声明。

### P2 超时预算

`packages/coding-agent/src/joi/harness-runtime.ts` 的 exec 超时固定 125 秒，CLI 默认等待 120 秒，大仓库冷启动必然超时。改为：

- 允许调用方传 `--timeout-ms`，exec 超时取 `max(125 秒, timeoutMs + 5 秒)`。
- `sync status`、`sync verify` 的工具描述说明大仓库需要显式提高预算。
- 超时回执保持 `timedOut` 和 `request status` 找回路径。

### P3 提示词改为低频核验

`harness-workflow.ts` 的 `workflow` 文本当前写"修改源代码或长期文档后按实际范围维护项目模型及证据、sync status / sync verify"，等于每次改动触发一次扫描。改为：

- 写完所有文件（源码、`.harness/model`、`evidence.json`、aliases）之后再取 status；status 与 verify 之间不写任何文件。
- 每个任务阶段最多一次核验循环，声明范围是本次实际改动的路径与 pending 的交集。
- `SYNC_RACE`、`scanPending`、`SOURCE_CHANGING` 视为推迟信号，不立即重试。
- 工作区 pending 是设计结果；报告"scope passed，另有 N 条 pending"，不把 pending 当失败。
- `projection.complete=false` 时用 `args: ["--full"]` 取完整 pending 列表；现有 `joiCompaction.fullOutputPath` 指引只覆盖 Joi 自己压缩的回执。
- scoped verify 通过后 `modelPending` 变 false，工作区仍可 pending。

### P4 渲染

`renderHarnessReceipt` 现在只显示"pending"，没有规模和原因。改为：

- 同时读取 CLI 投影字段 `pendingCount` 和 Joi 压缩字段 `pendingPathCount` / `pendingPaths`。
- 显示 `modelState`、`modelMaintenance.state`、`unattested` 和 `scopeStatus`。
- 工作区级 pending 用 muted 色；只有 verify 的 `scopeStatus` 用 success/warning。
- `REQUEST_TIMEOUT` 且 `nextAction=query-request` 渲染为 running，不渲染为 failed。

### P5 空闲预采集

- 扩展在 `agent_settled` 后、确认本会话有未核验写入时，延迟 30 秒启动一次后台 `sync status`（长 `--timeout-ms`，不绑定回合信号），保存 requestId。
- 下一轮通过 `before_agent_start` 告知 requestId，agent 用 `request status` 取回；请求仍在运行时立即返回 `running`。
- 扩展跟踪本会话写过的路径，与回执 pending 求交集，作为声明范围的建议；声明和 `checks` 仍由 agent 写。
- 后台采集不替代绑定。verify 仍然在提交时做全量采集。

### P6 依赖同步

`scripts/downstream/agent-edition/` 的配方：

1. 在 `I:\AI\HarnessL3` 完成改动并提交，`npm run build` 与 `npm test` 通过。
2. 更新 `package.json` 的 `joiHarnessCommit`；若 `cli/args.ts` 变动导致 `harness-embed.patch` 不再适用，先重做补丁并更新 `joiHarnessPatchSha256`。
3. 提升 `@joi-pi/joi` 版本，运行 `npm run build:offline`、`pack.mjs`、`verify-release.mjs <新证据目录>`。
4. 只在隔离 consumer 根验证，不改全局安装。

## 5. 需要维护者确认的决策

| ID | 决策 | 建议 | 影响 |
| --- | --- | --- | --- |
| D-A | `sync verify` 单次采集 | 接受 | verify 成本减半；改动 CAS 路径 |
| D-B | gap 后按字节差异计算 pending 加 `unattested` | 接受 | pending 语义变化；`verified` 从不可达变为可达 |
| D-C | `source.includePatterns` | 接受 | 新增可选配置和策略字段；未配置项目不变 |
| D-D | Joi-pi 空闲后台采集 | 接受 | 新增后台进程生命周期和会话级脏标记 |

D-B 若不接受，替代方案是保留整仓 pending，只在回执里区分 `unattested` 与真实变化。成本和"pending 永远清不掉"的问题保留。

## 6. 实施顺序

1. S1、S2、S3：纯性能，不改语义。先测量，再决定是否继续。
2. S5、S6：语义与配置改动，各自独立提交。
3. S4：CAS 路径改动，独立提交。
4. S7：回执字段与帮助。
5. P2、P3、P4：不依赖上游，可并行。
6. P1：依赖 S6；S6 之前用 `excludePatterns` 过渡。
7. P5：单独一轮。
8. P6：最后同步依赖并验证实包。

每一步独立可回退。L3 侧每步跑 `npm test`；Joi-pi 侧每步跑 `npm run check` 和 `packages/coding-agent` 的相关测试。

## 7. 验收

HarnessL3：

- 既有 `tests/v1` 全部通过，重点是 `source.test.mjs`、`source-batching.test.mjs`、`freshness.test.mjs`、`sync-cli.test.mjs`、`git-project.test.mjs`、`directory-workspace.test.mjs`。
- 新增失败测试：S1 的 token 一致性；S2 的链接祖先负例；S3 的 manifest 逐字节一致与竞态注入；S4 的排队期间变化注入；S5 的 gap 后 pending 与 `unattested`；S6 的 include 语义与策略摘要不变。
- 性能：7 千与 10 万文件两个规模，记录 P50/P95、峰值 RSS、扫描前后 Git 状态检查次数。目标 7 千文件单次采集不超过 10 秒；10 万文件单次采集不超过 2 分钟。数值以实测为准，不预先宣称达标。
- 平台：Windows 实测先行；Linux/macOS 未实跑前不标通过。

Joi-pi：

- `npm run check` 无错误、警告和提示。
- `packages/coding-agent/test/suite/joi-agent.test.ts` 与 `test/joi/harness-render.test.ts` 通过。
- 实包 `verify-release.mjs` 在隔离 consumer 根通过。

## 8. 风险与回退

| 风险 | 缓解 |
| --- | --- |
| 并发引入顺序或竞态 | 结果按路径排序；两遍比对和前后 Git 状态检查不变 |
| 目录缓存漏掉扫描期间的链接替换 | 缓存只在一遍内有效，第二遍重建并重新校验 |
| gap 语义变化误报 verified | `unattested` 阻止 verified，直到新声明成功 |
| include 范围被用来掩盖变化 | 策略变化仍递增 epoch 并待核验；回执显示生效模式；配置随 Git 版本管理 |
| 旧回执与旧历史 | 新增字段只出现在新回执；策略编码未配置时不变；旧 proof 绑定不重写 |
| verify 单次采集降低检出 | 依赖 proof 绑定比较和 `treeHash` 全 manifest 摘要；用注入测试证明 |

## 9. 实施记录

Joi-pi 工作区（7,192 个条目）直接调用 `scanSource` 的实测，Windows、Node.js 24.22.3：

| 项 | 优化前 | 当前 |
| --- | ---: | ---: |
| 单次完整采集 | 38.3–40.9 秒 | 6.9–7.4 秒 |
| `lstat` 调用 | 约 280,000 | 约 106,000 |
| `check-ignore` 进程 | 64 | 22 |

与提案的偏差：

- S1 的阈值由 200 改为 1000：范围很小的项目保留分块，避免整工作区状态查询。
- S2 增加遍末复核，并保留未跟踪发现的逐项检查。
- S3 的并发固定为 8，不提供配置项。
- 额外实施：`ignore` 查询批次由 32 个目录提高到 512 个目录（stdin 上限仍为 64 KiB），源码条目读取不再做 `realpath`。
- S8 增加：覆盖缺口原因细分为八类。
- S5 补充（收窄范围后的实测发现）：策略变化时移出范围的路径离开 pending，仍被实体引用的路径保留；每次采集后范围外仍存在的未引用路径离开 pending，已不存在的路径保留。

当时未完成 10 万文件规模实测、Linux/macOS 和完整 tests/v1 验证。

## 10. v0.65 两轮优化与复测（2026-12-12）

在 Windows、Node 24.22.3 上创建隔离的 Git 仓库，包含 88 个目录各 100 个未跟踪的小型 TypeScript 文件和一个 package.json。使用 operational Archive 与 CurrentStateStore，首次 status 后连续三轮，每轮声明九个文件。下表是直接调用 FreshnessManager 的中位数，单位为毫秒，不含 CLI 进程及网络开销。

| 操作 | 964ef86 | 两轮后 |
| --- | ---: | ---: |
| 热 status | 8192 | 5205 |
| verify 启动 100 ms 后注入 package.json 通知 | 7964 | 341 |
| 使用旧 epoch 和新请求 ID | 8002 | 128 |
| 刷新后成功 verify | 7352 | 5555 |

原请求重放仍返回原回执。过期声明的三次采集均被省去，三次中途通知均中断采集。单次运行的源码采集累计约 59.18 秒，模型读取 0.36 秒，应用结果 0.49 秒，证明提交 1.18 秒。各计数器为进程内累计值。并发状态请求共用在途工作，重试共享三次预算。每次 Git ignore 输入前按不同父路径检查，目录下钻仍重新核对。源码、规则、目录复核和证据的并发叶任务共用 16 个名额。verified 任务准备复用本次稳定 status，提交时独立采集。

Joi 集成使用原回执分页和空闲预采集失效保护。两边通过显式同步交接已提交的构建包，具体操作以 Joi 仓库发行说明为准。后续优先分解两遍字节读取和 Git 枚举成本并测量队列等待。在没有并发排队和局部证明安全性的实测前，不更改全局版本绑定或放宽成功条件。三个样本不能说明尾延迟。

## 11. v0.66 分段核验与队列占用（2026-12-12）

同工作区的任务写入、观测提交和同步核验共享一条队列。原先一万文件的完整核验占用队列约六秒。现在同一工作区的声明按顺序准备，每次只保留一份第一遍结果。首遍枚举与字节读取在共享队列外执行，第二遍独立枚举和原字节读取、模型与证据检查、范围校验、版本比较和归档在队列内完成。两遍之间的变化即使没有文件通知也会导致核验失败。没有增加跨请求字节缓存。结果清单按 UTF-16 路径顺序逐字段归并，仍按原格式生成 SHA-256。

Windows、Node 24.22.3、隔离 Git 仓库，每目录 100 个未跟踪的小文件，每次声明 9 条路径。执行 `npm run build:cli` 后用 `node scripts/v1/sync-benchmark.mjs --files 10000 --rounds 3`，另测 `--files 100000 --rounds 1` 和 `--files 10000 --workspaces 2 --rounds 1`。冷启动单列，热查询及核验取三次中位数或单轮值。脚本同时验证来源版本、待核验数量和声明结果。表中单位均为毫秒，不含 CLI、RPC 和夹具创建。单工作区基线为 888c04c，双工作区基线仅加计时器。

| 工作区与文件数 | 热 status 前 → 后 | verify 前 → 后 | 核验占用共享队列前 → 后 | 扫描开始后插入的操作等待前 → 后 |
| --- | ---: | ---: | ---: | ---: |
| 1 × 10,000 | 5644 → 5515 | 5913 → 5687 | 5913 → 2922 | 5881 → 0 |
| 1 × 100,000 | 51017 → 48728 | 51106 → 48683 | 51086 → 25292 | 51065 → 0 |
| 2 × 10,000（各工作区） | 8786–8995 → 8424–8484 | 10806–10860 → 8757–8780 | 10805–10851 → 4611–4620 | 10780–10825 → 0 |

探针每 20 毫秒检查是否开始采集，发现后立即提交空操作。0 表示等待四舍五入不足 1 毫秒。在第二遍开始后入队的操作仍可能等到归档完成。十万文件冷启动前后分别用时 101523 和 95026 毫秒，都采集两次。前后两组一万、十万文件的清单哈希完全一致，分别带有 `eefdf4e89ef5`、`56da2d33a3a3` 前缀。十万文件进程峰值 RSS 为 787 → 676 MiB，包含夹具生成和历史归档。

十万文件核验时，两次枚举与规则处理合计 9508 毫秒，两遍原字节阶段分别耗时 18700 和 18725 毫秒。普通文件读取 200000 次，共 4377780 字节。按并发读取任务的操作分别累计，打开文件 143286 毫秒、读取 42478 毫秒、哈希 774 毫秒。打开与读取包含调度和等待，不能直接相加推算墙钟时间或物理磁盘耗时。阶段计时只累计已完成的阶段，文件操作按已完成调用计数。源码计时扣除两遍间的排队时间。

本轮主要收益是减少其它提交受到的阻塞。样本不足以估计尾延迟或多平台收益。后续优先比较已跟踪文件、不同文件大小和并发度下的打开开销，保持全局版本绑定与双遍校验。

## 12. v0.67 单遍 Git 查询、文件读取与冷启动（2026-12-12）

在 Joi-pi 的 ecd3b0b 工作区，7,198 个跟踪文件中有 28 个文件纳入来源范围。直接调用 `scanSource`，预热一次后取五次中位数，耗时从 1533 降至 718 毫秒，Git 子进程从 28 减至 18。每次读取 56 个文件实例，共 525040 字节，清单哈希仍以 `2ec5897967b5` 开头。这里仅测来源采集，不包含模型、RPC 或工具渲染。

- 仅在一遍枚举内复用 `git check-ignore -v -n -z --no-index --stdin`。每批输入最多 64 KiB，检查父路径后发出，收到完整响应才发下一批。检查四字段记录、路径顺序、结束状态和管道错误。两遍分别启动进程。合并仓库路径查询，独立查询可并行。范围有明确的安全字面前缀时缩小 HEAD 和索引列表，其余情况保留全列表和原筛选规则。
- 2,400 个小文件的普通目录实验比较两遍文件阶段，取三次中位数。在 4 个线程下，4、8、12、16 个并发任务分别用时 1086、855、891、879 毫秒。16 个任务配 8 和 16 个线程分别为 703 和 711 毫秒。8 个任务配 4 个线程时，直接读和原读取方式的差异较小。最终只在 Windows 自动启动且无显式设置时给子进程配置 8 个线程。大工作区可使用已有的 16 个共享槽位。超过 16 MiB 的文件继续串行读取。
- 旧版万文件冷查询中，首次遍历期间收到 202 次目录变动通知，已失效的一次采集仍跑完两遍，重试后总计读取 4 万次。现在首次枚举结束就检查失效，保留原通知和三次尝试预算。万文件和十万文件冷查询各中断一次，分别读取 2 万和 20 万次。新通知仍可使后续采集失效。

隔离 Git 工作区的口径沿用第 11 节。Windows、Node 24.22.3，基线 21ec4d1。构建 CLI 后在独立 PowerShell 进程中设置 `$env:UV_THREADPOOL_SIZE='8'`，执行第 11 节的命令，模拟新后台服务的线程池。附加组用 `node scripts/v1/sync-benchmark.mjs --files 10000 --tracked --rounds 1` 将文件加入索引，未创建 HEAD。附加组基线在独立进程中从 21ec4d1 加载原扫描、调度和基准代码。单位为毫秒，单工作区万文件未跟踪组取三轮热中位数，其他组和冷启动为单轮。

| 场景 | 冷 status 前 → 后 | 热 status 前 → 后 | verify 前 → 后 | 核验占用队列前 → 后 |
| --- | ---: | ---: | ---: | ---: |
| 1 × 10,000 未跟踪 | 12083 → 5310 | 5515 → 3721 | 5687 → 3845 | 2922 → 2012 |
| 1 × 100,000 未跟踪 | 95026 → 38995 | 48728 → 33453 | 48683 → 33653 | 25292 → 17360 |
| 2 × 10,000 未跟踪，每工作区 | 未记录 → 7094–7327 | 8424–8484 → 5488–5572 | 8757–8780 → 6045–6085 | 4611–4620 → 3149–3150 |
| 1 × 10,000 已加入索引 | 6588 → 4678 | 5737 → 4424 | 6431 → 4432 | 3510 → 2322 |

十万文件核验时，枚举与规则处理合计 4199 毫秒，两遍文件阶段分别为 14189 和 13631 毫秒。峰值 RSS 为 672 MiB。两组清单哈希与第 11 节一致。每次成功核验均独立完成两遍全范围读取。Git 活动时间统计同次采集中重叠查询的并集，分命令用时、文件检查、打开、读取、关闭和共享槽位等待按并发任务累计，不能相加推算墙钟时间。多工作区仍共用 16 个槽位。

万文件未跟踪组单次核验范围为 3762–4075 毫秒。中位数低于 4 秒，不能保证每次低于 4 秒。样本主要是小文件，未覆盖其他平台、长时运行、磁盘压力或大文件混合负载。
