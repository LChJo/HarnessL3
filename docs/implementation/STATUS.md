# 正式首版实施状态

## v0.67 Git 查询与 Windows 文件读取（2026-12-12）

Windows、Node 24.22.3 下，Joi-pi 的 28 个范围内文件采集中位数从 1533 降至 718 毫秒。未跟踪小文件夹具中，一万文件三轮核验中位数从 5687 降至 3845 毫秒。十万文件单轮冷查询从 95026 降至 38995 毫秒，核验从 48683 降至 33653 毫秒，峰值 RSS 为 672 MiB。见[实测方法与限制](SYNC_PERFORMANCE_SPEC.md)。CLI 和 Web 构建通过。15 个定向测试文件首轮通过 183 项，Windows 跳过两项 POSIX 文件名用例。新增 64 KiB 边界用例后重跑来源批处理测试，11 项全通过，合计 184 个不同用例通过。已覆盖 Git 分类管道异常、忽略规则变动、祖先替换、短读与提前结束、冷枚举失效、原声明重放和服务线程池覆盖。未做跨平台或长时验收。

## v0.66 双遍核验与提交队列（2026-12-12）

Windows、Node 24.22.3 下，一万文件的共享队列占用中位数从 5913 降至 2922 毫秒，核验总耗时从 5913 降至 5687 毫秒。十万文件单轮占用从 51086 降至 25292 毫秒，核验仍需 48683 毫秒。两个工作区各一万文件并发时，各占用约 4.6 秒。[分项实测与复现命令](SYNC_PERFORMANCE_SPEC.md)列出采集次数、计时口径与限制。CLI 和 Web 构建通过。14 个定向测试文件共 169 项，167 项通过，Windows 跳过两项 POSIX 文件名用例。另测 1,001 个已跟踪文件，单次核验完整读取 2,002 次。未做跨平台、长时或真实生产仓库验收。

## v0.65 同步采集与任务复用（2026-12-12）

[两轮实测](SYNC_PERFORMANCE_SPEC.md)覆盖 Windows 8,801 条目、九个声明文件、扫描中通知、过期声明和重新核验。首次定向回归 153 项通过，Windows 跳过 POSIX 非 UTF-8 文件名用例。另行验证真实 Runtime 中 verified 任务准备阶段复用 status、提交阶段独立采集，snapshot 不触发采集。未执行跨平台和十万文件验收。

## v0.64 同步性能与增量核验（2026-12-10）

用户授权[联合规格](SYNC_PERFORMANCE_SPEC.md)并确认 D-A 至 D-D。本轮只验证 Windows 本地候选（Node.js 24.22.3，git 2.51.0.windows.1）。

Joi-pi 工作区（7,192 个条目）直接调用 `scanSource` 的实测：

| 项 | 优化前 | 当前 |
| --- | ---: | ---: |
| 单次完整采集 | 38.3–40.9 秒 | 6.9–7.4 秒 |
| `lstat` 调用 | 约 280,000 | 约 106,000 |
| `check-ignore` 进程 | 64 | 22 |

实现：

- 采集：两遍条目捕获有界并发（默认 8，超过 16 MiB 的文件串行）；候选超过 1000 时整工作区一次 `git status`；祖先目录每遍只读一次，遍末重新读取，变为链接或被替换则该遍以 `SOURCE_SCAN_RACE` 失败；未跟踪发现保持逐项检查祖先；`ignore` 查询批次由 32 个目录提高到 512 个目录，stdin 上限仍为 64 KiB；源码条目读取不再做 realpath（祖先检查和文件身份检查不变）。
- verify：提交队列内一次完整采集。
- pending：只增加字节或条目类型变化的路径；策略变化或无字节变化的 Git 版本/状态变化仍重挂整个范围；覆盖缺口设置 `unattested` 与 `unattestedReason`，成功 verify 清除；策略变化时被新策略移出范围的路径离开 pending；每次采集后仍存在但不在当前 manifest 且未被当前实体引用的路径离开 pending，已不存在的路径保留供删除核验。
- 范围：`source.includePatterns` 可选配置；未配置项目策略摘要不变。
- 回执：`unattested`、`unattestedReason`、`sourceScope`；帮助文本补充采集与 pending 语义。

测试：新增 7 项失败测试（include 范围、字节变化 pending、覆盖缺口 unattested、重启 unattested、收窄策略移出 pending、收窄策略保留被引用路径、范围外存在与已删除路径），实现前均失败、实现后通过。`TC08 verification rechecks source inside the shared commit queue` 保持通过；`repeated no-op fetches` 的采集次数断言由 2 改为 1。定向回归通过：`source.test.mjs` 21 通过 1 平台跳过，`source-batching` 与 `source-observation` 30 通过 1 跳过，`freshness.test.mjs` 48 通过，`sync-cli`、`directory-workspace`、`foundation`、`contract-diagnostics`、`receipt-budget`、`current-state`、`git-project`、`model-maintenance` 共 49 通过。契约校验 14 个 Schema、17 个示例、42 个反例通过。

完整 `tests/v1` 全量（`node scripts/v1/test-runner.mjs --formal`）：435 项，431 通过、4 平台跳过、0 失败。未运行：Linux/macOS、三平台门禁与发布。Joi-pi 侧 P2–P6 已随 `1db64f6` 同步到 `1.8.0-agent.7` 并完成隔离实包验证与全局更新；本提交的策略收窄清理需要下一轮同步。

## Windows Git fetch 同步竞态修正（2026-12-09）

在 Windows（Node.js 24.22.3）的临时 Git 仓库中复现了无更新的 `git fetch`：除 `FETCH_HEAD` 和锁文件外，监听器还收到 `.git`、`.git/objects` 和远端 refs 目录的 `change` 通知。旧实现误把这些伴随通知当成覆盖缺口，导致 `SYNC_RACE`。当前候选仅过滤 Windows 上确认是普通目录的此类通知，保留真实 Git 状态文件、目录重命名、未知覆盖缺口、证据变化及严格 CAS。竞态回执增加最近失效路径和最多 8 条观测。

新增 2 项回归在修正前均失败，修正后通过。`npm run build:cli` 和 11 项定向测试通过，涵盖真实重复 fetch、关键 Git 元数据、源码字节回退、提交队列内复核、覆盖错误、CLI 核验和有界回执。本轮仅验证本地候选；未更新全局包、Joi 内置包，未执行三平台完整门禁或发布。

## v0.63 有界 CLI 回执（2026-12-08）

用户授权本轮整改。当前候选在 CLI 显示边界限制六类高风险操作及错误封套为 8 KiB，其他控制操作为 16 KiB。完整业务状态、RPC 服务封套、proof/CAS 和旧档案不改。超预算结果带原字节 SHA-256 与明确预览，`receipt show` 支持有界缓存的原字节恢复及分页；`--full` 是纯客户端显示选项。契约见[有界回执](../spec/cli-contract.md#有界回执)。

Windows 独立数据根实测（5,880 个文件、175,000 字符的非法模型片段）：

| 操作 | 优化前字节 | 候选实测字节 |
| --- | ---: | ---: |
| sync status | 319,364 | 3,489 |
| sync verify / SYNC_RACE | 321,693 | 5,818 |
| task close | 319,354 | 3,478 |
| model validate | 526,452 | 2,370 |
| sync verify 原请求重放 | 321,690 | 5,815 |
| request status | 321,879 | 6,007 |

规模验收通过后进一步细化 request status 的嵌套回执为明确 receiptPreview；原状态、错误、关闭和查询的完整封套在停止隔离服务后按 SHA-256 恢复成功，最后一页返回全部 5,880 路径中的最后 20 条。旧 proof 仍拒绝，局部有效 proof 仅清除已核验路径。缓存拒绝过期、损坏、异哈希和超单项限制；容量、Unicode 分页和写失败回归通过。精确请求恢复与 Agent 流程测试改用显式 --full。最终定向回归 28/28 通过（回执、同步、诊断、帮助、请求恢复、Agent 流程、模型维护）；CLI/Web 构建通过。独立契约校验 14 个 Schema、17 个示例、39 个反例通过。当前仅 Windows 候选，不声称全局安装、真实宿主新 skill 加载、三平台或发布已通过。

较早候选启动的正式全量回归运行 425 项，420 通过、4 平台跳过、1 项旧精确回执断言失败；该断言改为 --full 后，最终定向回归已通过。由于全量运行期间候选仍在演进，不将该次运行标为最终候选全量门禁通过。npm pack --dry-run 检查 176 个文件，包含新 CLI 模块和投影示例。

原始规模输出、恢复字节、指纹及测试日志集中在 `I:/AI/HarnessL3-local/validation/v063-receipt-budget`。

**本机真实全局更新（2026-12-08）**：用户明确授权安装当前已验证的本地候选。包版本 0.1.10，源提交 `9f5f760bd964947a07e64a9fbf717c8ba8f29c4c`，sourceDirty:true，runtimeHash `7d365a3523503fa97b2ba89348b3feda2c26f13abd43574224de59b8bdf70e1e`。旧包与原任务交接备份后正常停止原服务，更新全局包。Codex/Claude Code 各 5 文件复制并逐字节核对，原活动技能实体和 55 文件指纹不变。同一数据根服务、PATH 裸命令和 RPC 核对通过；full 验收 16.592 秒，pathCheck:passed、smoke.status:passed、cleanup:removed、historyCheck:matched-before-update。全局实际包在独立 256 路径夹具上验证 status 3,485 B、SYNC_RACE 5,814 B、request status 2,867 B、close 3,474 B、超长诊断 2,368 B，5 份完整回执 SHA-256 匹配，分页末页 20 个路径，确认停止后回收夹具。安装与回滚证据位于 `I:/AI/HarnessL3-local/validation/v063-global-install-1796705069557`。新宿主会话加载、最终候选三平台与发布仍未验证。

**首轮原生 CI（2026-12-08）**：[GitHub Actions #47991166441](https://github.com/LChJo/HarnessL3/actions/runs/47991166441) 对提交 `8f32eb04d8682ad622e783b9f87a6b5c4eb35dfd` 的结论为 Failure。Windows/Linux 各 465 通过、2 失败、4 跳过，macOS 463 通过、2 失败、6 跳过；三平台均为 Node 24.12 的 SQLite ExperimentalWarning 污染 CLI stderr。同版本本机复现 7 通过/2 失败；修正为按需加载 SQLite，仅过滤同步加载阶段的固定警告并保留其余警告，新增回归。Node 24.12.0 定向 22/22 通过。

**修复后的原生 CI（2026-12-08）**：[GitHub Actions #47992741143](https://github.com/LChJo/HarnessL3/actions/runs/47992741143) 对修复提交 `7aca6a4eac716bd13fb92845ffabf28ed67c5f38` 的最终结论为 Success，耗时 15 分 40 秒，3/3 matrix job 全部成功。Windows、Ubuntu 各 472 项测试，468 通过、4 平台跳过；macOS 472 项，466 通过、6 平台跳过，三平台零失败及零取消。构建、完整程序测试、浏览器和隔离安装包验收均通过，三个 native-validation 工件已生成。实际轮询、最终页面快照和 Node 24.12.0 红/绿回归保留在 `I:/AI/HarnessL3-local/validation/v063-ci-1796706092304`；最终检查基于实际工作流状态。未发布 npm，真实新会话 skill 加载另行观察。

## v0.62 本机短链接与CLI生成卡片（2026-12-04）

当前Windows工作区候选实现：22字符128位随机短码，五位回环端口时完整链接48字符；原任务示例长链接395字符。新增本机web-links.sqlite保存密钥/origin绑定摘要、原目标和绝对截止时间，启动及每小时清理到期行。CLI返回与url一致的cardMarkdown；新skill原样输出，旧签名链接保持兼容。详情见[Web规格](../spec/web.md#本机短链接)。

Node v24.22.3 CLI/Web构建通过、41项定向程序测试全部通过（含新旧链接、批次绑定、过期及重启清理、Cookie及初次接入、安装验证与服务浏览）。Edge 158原任务重启/重复登录与登录恢复隔离流程通过，无页面异常且任务记录保持。真实隔离npm消费者173文件、27方法、两个宿主各5文件，full安装验收通过（9.849秒，short-web-link-target、真实PATH和原handoff匹配、成功回收），普通目录Edge浏览通过。报告位于 `I:/AI/HarnessL3-local/validation/short-link-1796350493576`。本轮候选验证为Windows范围，三平台本轮未执行，未发布。

**本机真实全局更新（2026-12-04）**：用户明确授权全局安装，采用已通过隔离包验收的本地候选（0.1.10，源提交a4bc94fa64b6f4170139a86fd2239cf0a8cb2b23，sourceDirty:true，runtimeHash 9d805eb65c82a907c1506d6bd52b1bf75ddcf594dfa3950c082427ca18659d02；包SHA512与隔离报告一致）。保留旧包、旧任务handoff与活动库指纹，正常停止旧服务后安装。原宿主裸命令与新服务同一构建/实例，full验收18.880秒通过，pathCheck:passed、smoke.status:passed、cleanup:removed、historyCheck:matched-before-update。Codex/Claude Code各5文件复制核对成功（各1更新、4不变）；原活动技能实体路径及55文件指纹相同，16个工作区订阅恢复零失败。升级前实际签发的旧长链接和升级后实际48字符短链接均成功兑换，任务定位、原回环地址及CLI卡片精确匹配。安装记录和回滚包位于 `I:/AI/HarnessL3-local/validation/v062-global-install-1796351041896`。宿主新会话加载需独立观察。

**原生三平台CI（2026-12-04）**：[GitHub Actions #47282018291](https://github.com/LChJo/HarnessL3/actions/runs/47282018291) 对功能提交 `0dc5f5b8c9c17fbf84bb6e0cdcfb94286bf4238b` 的最终结论为 Success，耗时16分22秒。Windows、Ubuntu及macOS三项 native job 均成功，包含构建、完整程序验证、浏览器及隔离安装包验收，三份原生验证工件均已生成。通过公开工作流状态和各job结果确认，未取得逐项测试日志计数。实际轮询、最终页面快照与job结果保存在 `I:/AI/HarnessL3-local/validation/ci-v062-1796365984596`。完整24h长时门禁和发布仍未执行。

## v0.61 来源摘要与原图定位（2026-12-04）

本地候选在来源卡内按当时已返回的正文列出分类和数量。点击类别定位原对象或关系，条目详情可打开证据并返回。完整来源目录仍可搜索、分页。D03/D10、FR07、TC21 的行为见[Web 规格](../spec/web.md#来源摘要)。

Windows、Node v24.22.3 和 Edge 158。来源投影新增用例先复现旧画布仍生成来源子节点，改动后 CLI/Web 构建、25 项 Web 投影/服务/登录相关程序检查通过。隔离服务的画布、手动请求和目录流程通过。Edge 实际操作覆盖三条事实正文、两条事实与一条推断关系、桌面与 390 × 844 窄屏定位和清除。针对空包的大目录探针得到 215 个可浏览来源目录项，画布保持 8 个可见上下文节点，浏览前后任务记录一致。截图及核验结果位于 `I:/AI/HarnessL3-local/validation/source-summary-1796349306283`。本次验证范围为 Windows 工作区候选构建。

## v0.60：完整安装引导与验收闭环（2026-12-01）

用户复查并确认优化安装入口。主skill显式安装/更新/核验优先路由，包含已有CLI情形；安装参考识别用户实际给定的checkout/skill目录和统一INSTALL指南。安装完成要求包及来源、双宿主技能复制、原宿主shell裸命令、实际服务构建/RPC和隔离任务闭环，失败按具体阶段恢复；真实用户项目接入和宿主加载仍独立。0.1.10候选新增 `verify-install --mode full`，保留basic诊断与原handoff比较。full实测PATH版本及完整help、同一服务实例及RPC，独立普通目录/数据根运行任务、上下文、技能原字节、no-open签发、关闭及原handoff；临时目录处于真实项目/数据根或卷根时拒绝，成功确认夹具服务退出后才回收，失败保留，不触碰用户真实档案，不记录签发凭证。统一Windows/Bash指南分别留下skill-copy、verification及shell-path检查结果。

Windows / Node v24.22.3：旧验证程序新增2项用例实跑失败（不认识full）；候选CLI/Web构建通过，安装验证、双宿主复制、任务CLI等22项定向测试均通过，最后的保护边界细化后4项安装验证再通过。14个Schema、16个示例、36个拒绝反例及跨字段检查通过。第一轮实际包检查期间安装参考仍在编辑，复制源/包字节不一致而真实失败；源码稳定后重新运行真实0.1.10 npm包消费者通过（173文件、27方法、双宿主各5文件、实际npm shim、`pathCheck:passed`、`smoke.status:passed`、`cleanup:removed`、历史`matched-before-update`、完整验收约10.253秒、普通目录Edge157浏览器流程）。PowerShell/Bash安装代码块语法检查通过。真实双宿主新会话加载、原生三平台新候选CI、全新机器的从源安装仍未执行，包消费者不冒充真实宿主行为。

**本机真实安装及远端验收补充（2026-12-01）**：用户明确授权提交推送及本机升级，`b8b92f952d173848020f66b2ff402f27554e070e` 已推送main。按更新后的INSTALL PowerShell流程实际从GitHub隔离clone干净提交、npm ci、CLI/Web构建、打包、旧包备份、正常停止旧服务、global安装、双宿主复制和完整验收。实际PATH为全局 `harnessl3.ps1` 0.1.10，build source为上述提交、`sourceDirty:false`；`verification.json` full通过（16.313秒），`shell-path.json`通过，两个宿主各5文件与已装包一致（各2更新、3不变）；原活动技能junction及55文件SHA256不变，16个显式订阅工作区恢复零失败。随后用更新前原任务handoff再次执行full（11.675秒），`historyCheck:matched-before-update`、`pathCheck:passed`、`smoke.status:passed`、`cleanup:removed`。备份、源码、执行脚本、报告及CI原始页面位于 `I:\AI\HarnessL3-local\validation\v060-global-install-20261201-192218`。真实Windows原宿主安装链已验证，未自动初始化用户项目或替换用户技能库。

[GitHub原生三平台验证 #46635687156](https://github.com/LChJo/HarnessL3/actions/runs/46635687156) 对上述功能提交最终结论 Success，耗时16分37秒；Windows、Ubuntu各458通过/4跳过，macOS 456通过/6跳过，均462项、零失败。3/3个构建、完整程序、浏览器、隔离包（含full安装验证）及工件上传任务均成功，3份工件已生成。当前补足0.1.10三平台程序与包验收及本机实际从干净源码安装；独立双宿主新会话加载、完整24h长时与npm发布仍未执行，不将包/CLI验收扩称宿主采纳效果。

## v0.59：已授权任务执行连续性（2026-12-01）

按用户确认优化[开工与技能采用规格](SKILL_ADOPTION_SPEC.md#已授权任务的执行连续性v059)。运行时入口、运行参考及 skill-hub/4 优先识别实施授权，必要短计划在进度中展示后同轮继续，真实未决事项只暂停依赖操作；明确真实阻塞与可继续范围，禁止以计划/承诺结束授权实施。CLI 仍仅交付指导文本，无宿主权限控制和 Schema 改动，原回执及用户库保持。

Windows / Node v24.22.3：旧构建执行 TC22 新增路由版本断言实际失败；候选 CLI 构建通过，task-cli/agent-flow 11项及 agent-skills/context/contract-diagnostics 43项通过，合计54项（0失败）。覆盖实际 start/prompt、单次文本显示、原请求回放、连续阶段、归档正文、双宿主隔离复制/备份和错误回执。契约校验14个Schema、16个示例、36个拒绝反例及跨字段检查均通过。0.1.9 CLI/Web完整构建、173文件/27方法隔离npm消费者、双宿主复制、无Git目录生命周期、原档案交接与Edge157浏览器流程均通过。

用户明确授权本机全局更新，旧服务正常停止，备份0.1.8包和原任务handoff后安装0.1.9。实际PATH版本、服务构建（runtimeHash `18b52664fa310083459589f06967351108a9db7dd819da6491f87d176c2d5e85`）、RPC及更新前后原任务交接核对通过（`historyCheck=matched-before-update`）；16个显式观测订阅工作区恢复零失败。Codex及Claude Code各5文件中2更新3不变，修改前原字节已备份；本机活动用户库junction及55文件逐字节SHA256不变。验证工件及回滚包位于 `I:\AI\HarnessL3-local\validation\v059-continuation-20261201-151407`。构建来自未提交的当前工作树，未提交/推送/发布。尚未执行新版本双宿主独立真实对照及其他平台，不以文件交付证明真实宿主行为。

实际PATH命令在原登记工作区新建独立验证任务，start/prompt返回一致的skill-hub/4完整规则，空选方案标记skill-hub/4；验证任务已关闭。双宿主各5个已装文件与实际npm包逐文件SHA256一致。模型验证27对象、39关系、零诊断。

2026-12-01两轴审查（工作区vs 29367db，19文件）独立复核：54项测试、14 Schema/16示例/36拒绝反例、27对象/39关系零诊断、15个变更文件证据SHA-256全部一致。按审查建议实施：TC27改为源文件措辞并新增router/入口/运行参考跨表面短语一致性断言；TC22恢复首段位置断言；AGENTS.md v0.59补充段移至v0.58之前；main.c4行尾归一为LF（无语义变化，模型实体ID与版本保留）。修改后复跑同54项测试、契约与模型校验，并按D08提交范围sync verify。真实宿主5场景对照及其他平台仍未执行、不标passed；审查时未提交/推送/发布。提交前核对新增被证据引用的优化规格显式固定LF，确保不同平台检出后的SHA-256一致。

**远端验收补充（2026-12-01）**：用户授权提交并持续监控后，`3a9b55a7a10391e7177119a6436e4fe2fb4c8354` 已推送 `main`，[GitHub原生三平台验证 #46607999120](https://github.com/LChJo/HarnessL3/actions/runs/46607999120) 最终结论 Success，耗时10分42秒。Windows、Ubuntu各454通过/4跳过，macOS 452通过/6跳过，均458项、0失败；三个实际任务均通过依赖/CLI与Web构建、完整程序测试、真实浏览器、隔离安装包及工件上传，3份工件已生成。页面与各平台任务核验原始记录保留在前述本机验证目录。此结果补足v0.59三平台功能及安装验收；独立真实双宿主行为对照、完整24h长时和npm发布仍未执行，不以CI证明宿主采纳效果。

## v0.58：多worktree模型共享与分支分组（2026-11-26）

按用户确认实施。当前模型采集继续读取实际目标原字节和证据/Git归属，按原modelRevision复用不可变解析结构、C4布局及目录索引，合并并发解析；有界缓存最多16版本/32 MiB估算序列化大小，空闲清理。重复证据路径每次检查只读一次。Web按项目内实际分支分组，UUID和历史绑定独立。无存储迁移或磁盘格式改动。

本机Windows Node 24.22.3，隔离真实Git仓库、8个分支/worktree、120对象、1视图、相同27355字节模型源与同文件两条证据，第二工作区证据文件内容有本地变动。以HEAD原model.ts编译成独立测试模块作对照，候选使用正常编译模块；各一次新进程，连续加载并保留8份快照，第一份及末尾执行GC采样（非生产服务峰值）。原始样本ms：基线572.02/355.32/318.94/257.51/301.48/258.55/222.40/254.60；候选542.92/63.51/60.54/58.62/127.39/67.68/62.42/68.76。第一份RSS增量75,800,576→73,715,712字节，8份181,424,128→70,762,496字节；堆增量11,176,376→5,934,544字节。独立结构8→1，候选解析1/命中7，热样本P50 258.55→63.51ms，最近秩P95 355.32→127.39ms；候选采集模型及JSON 223,000字节，证据8次/127字节（基线相同路径每条各读一次，16次/254字节按夹具内容计算）。这些是单组逻辑读取及进程测量，未测物理磁盘I/O、全服务任务start的延迟或更大生产工作负载。首次RED断言独立结构8不等于1，候选通过同版本、本地证据、源码修改及回退、并发和正常CLI任务绑定/handoff验证。

实际CLI/常驻服务另作同条件对照：均为隔离新packed数据根、8个登记并依次task start的worktree，注册时间另计，start包含CLI进程及实际RPC。基线以HEAD的model/runtime编译字节临时作为本机测试构建，其余运行模块一致；候选为最终正常构建。冷及7次后续start样本ms：基线1126.55/885.19/856.03/820.93/831.54/827.71/810.19/774.47；候选1099.34/646.33/663.55/645.16/722.38/645.29/632.42/645.15。后续P50 827.71→645.29ms、最近秩P95 885.19→722.38ms。服务RSS首个加载232,337,408→235,069,440字节，8个加载443,564,032→290,603,008字节；新增7个资源的RSS差值211,226,624→55,533,568字节。候选成功解析1/命中7、模型输入223,184字节、重复证据8次/127字节、保留版本1，8个独立worktree任务绑定及旧任务handoff正确。此为一次Windows隔离服务对照、RSS瞬时采样，非生产峰值或长期SLA。

Windows相关程序回归127/127（模型、上下文、同步、Git关联、packed档案含25 worktree、资源释放、Web投影/服务）通过；最终构建后模型及资源释放26/26复测通过，新增8-worktree复用、并发、证据诊断、非法模型、回退和16版本容量边界通过。CLI及Web构建通过，Schema 14/示例16/负例36检验通过；Windows Edge 157.0.4341.60真实隔离Web三个gate通过，包括main/parallel分组和目标切换、历史、目录生命周期，3个事件展示样本P50 374ms/P95 390ms。新三平台CI及发布仍待执行。

**本机全局升级通过（2026-11-26 16:34 +08，用户明确授权）**：从本轮实际未提交工作树重新构建、打包0.1.8，原安装包和完整交接备份在 `I:\AI\HarnessL3-local\maintenance\install-v058-20261126-163120`。旧服务正常停止，npm全局安装成功；实际PATH CLI、运行服务与候选的运行指纹均为`b284e1b55bc3c88f6adf255fb4601e9403e55302180484f19eb20ad3111464e6`，源提交9cff1284、sourceDirty=true；原回环端口53287复用。verify-install八项检查通过（10649ms），原任务9a1768ce-60d4-4f26-b400-ec290eb0977c的packet/plan/binding一致（historyCheck=matched-before-update）；Codex/Claude Code各5个运行时文件unchanged且核对成功。默认逻辑junction仍为C盘原入口指向I盘生产数据根，registry原字节SHA256匹配及25条登记保持，15个显式观测订阅恢复零失败。真实PATH model validate通过（27对象、39关系、诊断0）。完整安装验证及目录核对见同目录verification.json、after-root-check.json、skill-copy.json；未执行存储迁移、GC、提交、推送或新三平台CI。

## v0.57：运行架构重设计（2026-11-26，本机基准收尾、三平台原生CI通过）

用户批准[实施规格](ARCHITECTURE_REDESIGN_SPEC.md)。现场文件逻辑长度约290.384 GiB，snapshots 284.387 GiB/约125万项；最大工作区随机100个快照皆后台freshness回执，pendingPaths样本字节占99.34%。安装0.1.8隔离夹具重复10次同路径通知产生10个完整快照、3,846,411字节，路径集合未变。真实snapshot task start在30秒内重放283,121,084字节journal并进入45,277条提交归档核验后超时，原requestId查询最终完成。原生事件风暴确切来源及物理IO仍待补证。

S0：新增`tests/v1/freshness.test.mjs`的TC28重复通知回归，执行`node --test --test-name-pattern='TC28 repeated notifications' tests/v1/freshness.test.mjs`，退出1（实际新增10条业务提交，期望0），未修改产品代码。请求现有服务正常停止返回BUSY（仍排空accepted requests），后续`serve status`实测draining；不宣称已停，不强杀。全部原历史保持，未执行迁移、删除、发布或三平台验收；S1–S5待实施和验证。

**本轮实施进展（候选源码，未部署）**：

- S1：取消普通watch/增量全态历史提交；按5分钟租约释放、路径合并/未知范围pending与有界分类，原proof仍严格CAS。首轮隔离TC28–30通过（10,010次重复通知无新增业务提交或快照、租约到期、重启旧proof失效）；第一轮直接运行freshness、同步CLI、目录、Web、观测88项全通过。后续加入高基数路径与当前态、扩大回归，完整程序测试第一轮442项437通过/4跳过/1失败（原生忽略输出误被重复分类失效）；已针对重复路径合并与类型复核修补，最终结果须另测。
- S2：旧journal结构和新packed事务头/目标定位与完整历史审计分离。普通task entry、handoff不读取无关snapshot/blob，不依赖冷派生索引；新`archive audit`检查全部历史，未请求完整性为unknown。TC31隔离损坏的无关旧正文不阻塞新任务，显式audit仍报ARCHIVE_CORRUPT；与原历史的交接/恢复测试和当前态隔离用例共5项通过。
- S3：每工作区`current-state.sqlite`事务替换当前模型/来源/状态，显式status不保存独立完整快照或业务行；proof保留必要归档。新packed数据根SQLite保存原始记录/内容、独立事务头及可重构原字节，内容定义块共享；task-delta/1后续记录仅增量，不重复物化文件；派生索引忽略旧普通状态噪声，资源空闲释放与`runtime diagnostics`已入候选代码。配对迁移、原字节/回执、增量与分块去重隔离测试第二轮10项通过。效果需最终全量/长期及实际数据验收，不将前一构建的测试继承给后续修改。
- S4：用户确认目标`I:\HarnessL3-data`。实际dry-run退出0，25工作区/1,254,578个文件/311,870,997,357逻辑字节，其中1,253,618个快照/305,431,685,947字节，目标卷可用1,529,677,729,792字节；未创建目标或修改源。隔离工具保留原journal/内容原字节、原ID与技能库，损坏引用阻止发布格式。旧已安装服务仍为draining；已通过真实status确认并请求用户决定是否允许针对该已核实旧实例终止，不据等待视为授权。在退出/无写者确认前不执行实际转换或切换，不删除C盘历史。

  实际源只读压缩样本：`ai_mana_front` 最近300个不同freshness快照（平均8974条pending路径），原始155,411,400字节，分块压缩有效载荷3,484,038字节，完整SQLite容器4,120,576字节（较样本原大小减少97.35%）；300份内容哈希全部复核通过。工件`I:\AI\HarnessL3-local\maintenance\migration-v057-20261126-0311\validation-evidence\HarnessL3-validation-v057-real-sample-20261126\report.json`与对应独立SQLite保留。仅为同一工作区最近连续样本，不将该降幅外推为整个档案的精确节省，未修改源或执行迁移。
- S5：CLI/Web构建通过；候选定向回归17/17通过（含第一轮完整套件中的原生忽略输出回归）。Windows/Node v24.22.3、Edge 157.0.4341.60 的真实浏览器三组门禁均通过，3次提交到显示样本p50=599ms/p95=618ms；截图保存在`I:\AI\HarnessL3-local\maintenance\migration-v057-20261126-0311\validation-evidence\HarnessL3-validation-v057-browser-20261126`，未回写项目历史图。隔离真实npm消费者验证173文件/27方法、两宿主各5份运行时文件、bin shim、真实服务构建/RPC、原任务交接、无Git目录及浏览器、compact和分发迁移工具，均通过；构建指纹`95a5007d2d67dd7b25f1ea3082981d5cb61436e6bf4c20f112cb76bd793afec9`，非全局安装。实际CLI/service两工作区短被动soak及1,000旧状态记录的混合真实任务start/select/handoff规模冒烟通过；25工作区激活→空闲→24h soak、百万合成元数据混合历史正在独立I盘夹具运行，报告分别为`I:\AI\HarnessL3-local\maintenance\migration-v057-20261126-0311\validation-evidence\HarnessL3-validation-v057-soak-20261126-0227\soak-report.json`、`I:\AI\HarnessL3-local\maintenance\migration-v057-20261126-0311\validation-evidence\HarnessL3-validation-v057-scale-20261126-0230\packed-history-benchmark.json`。最终完整程序、长时、三平台及真实安装迁移结果仍需逐一登记，尚未全部验收。

同一候选最终完整程序回归（先前原生忽略输出修补、模型字节回退与迁移断点续传用例均包含）：`npm test`退出0，448项为444通过、4平台能力跳过、零失败，耗时484547.8ms；原始JUnit位于`.harness-local/validation/tests-win32.xml`。另补充TC32跨25个Git worktree的真实业务记录与20次增量批次专项用例，单独实跑1/1通过（45281.8ms），确认唯一项目ID、25工作区ID、70条业务提交、不可变内容共享、原批与重启后的交接字节语义一致；不将该用例计入此前448项。长时、百万规模完整运行、Linux/macOS、本机真实转换/切换及旧副本回收仍未标passed。

Linux原生验证独立复制候选至现有WSL2 Ubuntu ext4夹具，以固定Node v24.12.0实跑现有`linux-full-verify.sh`；Windows checkout的shell脚本CRLF导致首次命令失败，已固定`*.sh`为LF并重新运行，CLI/Web构建、完整程序、真实浏览器及隔离包验收均退出0；不等同macOS或GitHub三平台CI。

TC31百万规模实际Windows测试已退出0：在与业务任务混合的1,000,000条合成旧背景状态历史上实际CLI冷start 1947.4ms，四次热start 551.1–583.8ms，五次select 532.3–544.9ms，五次handoff 367.8–390.0ms，跨越全部噪声历史的原任务handoff 405.8ms。最终1,000,012条commit，归档诊断共读取58快照/24记录/0 blob、逻辑读802,028字节；10次新业务提交逻辑写245,260字节。合成库初始物理文件1,867,546,624字节，服务RSS 375,173,120字节（单次样本）；生成时间567442.8ms不计入任务延迟。实际服务构建指纹与上述Windows候选一致。此为共享小状态的元数据规模实验，不是现场305GB原始内容的迁移、配对耗时或全量审计。

TC29 25工作区长时Windows实测已进入被动阶段（2026-11-26 02:32:16 +08），首5个分钟采样均为109个运行文件、635,849字节、相同全文件指纹、0加载工作区；同一服务进程跨一次采样窗口的OS I/O计数增量为68次读、40,994字节及0次写、0字节（进程I/O不等于磁盘物理量），服务日志长度0。短时阶段结果不替代24小时最终报告。Linux完整套件449项443通过、6平台能力跳过、零失败（153639.6ms）；Chromium 156三组真实门禁通过，3次提交显示样本224/258ms。Linux真实隔离npm消费者173文件/27方法、双宿主运行时复制、实际服务/RPC/原交接匹配、无Git目录及浏览器全部通过，运行构建指纹与Windows一致（`95a5007d...`）；完整报告在`.harness-local/validation/native-linux/`，不是全局安装或macOS验收。

最后R03复盘补齐仅只读`archive audit`的协作取消：真实HTTP连接断开会停止审计、按原requestId返回CANCELLED而非ARCHIVE_CORRUPT，不修改原packed数据库，不影响已受理的写事务；重新审计使用新ID全量核对。新专门回归TC31实际1/1通过（5027.8ms），并增加长循环事件循环让渡。旧构建24h soak在12个相同指纹分钟采样/725939ms后按新构建替代而正常停止独立fixture服务，原报告及`superseded.json`保留，不计为24h通过。最新构建`e5559d43995703722fb457741b8a2efaa2f9d4fe1580a358da4e540f121ae11b`完成CLI/Web构建；重新运行Windows/Linux全量、包和浏览器门禁，最新25工作区24h报告`I:\AI\HarnessL3-local\maintenance\migration-v057-20261126-0311\validation-evidence\HarnessL3-validation-v057-final-soak-20261126-0246\soak-report.json`。先前`95a5007d...`结果仅对其构建适用，不继承为最新结果。真实C旧服务仍draining，尚未执行迁移或处置旧档案。

进一步对百万合成库实际显式全量审计（旧`95a5007d...`）在约308秒收到`UND_ERR_HEADERS_TIMEOUT`，即使CLI设置3600000ms；原requestId `f24b52fa-b7ec-438d-b3a9-04aaeb14cf5f`结果未能立即查询，保留独立`full-audit*.json*`原件，不盲重发。修复认证RPC使用Node内置HTTP与调用方显式取消/等待预算，短健康/进度仍用短超时；旧操作的原requestId/响应丢失分类不变。新增TC23实际传输门禁，最新候选构建`9652f69a0c45daeae8c03265959f2e1d2020df1745f50912837099f3b2305f5e`；`e5559d...`的长时独立fixture在被动基线前正常停止并保留状态，不混用旧运行证据。最新24h报告`I:\HarnessL3-validation-v057-verified-soak-20261126-0252\soak-report.json`；最终各门禁与长审计结果另行登记。

原失响应审计随后按原requestId查回实际完成回执，服务耗时889650ms、seq=1000012、freshnessRecords=1000000、taskRecords=12、workspaceIntegrity=ready、零诊断；原始丢响应结果与恢复回执独立保存在规模夹具`full-audit.recovered-receipt.json`等文件，正常停该独立测试服务。最新`9652f69a...`定向服务/历史17/17通过（82740ms）。将同一合成库的registry、格式和SQLite原字节（1,867,673,600字节，SHA256核对）复制至另一独立I盘夹具，不复制服务描述或凭证，最新构建以一小时等待预算重新实跑完整审计，测试期间实际原历史handoff在726.9ms成功；完整最终结果待记录。报告`I:\AI\HarnessL3-local\maintenance\migration-v057-20261126-0311\validation-evidence\HarnessL3-validation-v057-audit-final-20261126-0256\full-audit-status.json`。真实现场C盘历史与此合成副本无关。

最新`9652f69a...` Windows真实Edge157三组门禁、3样本p50=658ms/p95=745ms，真实npm消费者173文件/27方法及服务指纹/原交接全部通过；工件`I:\AI\HarnessL3-local\maintenance\migration-v057-20261126-0311\validation-evidence\HarnessL3-validation-v057-9652f69a-artifacts-20261126`。Linux最新完整程序451项445通过、6平台能力跳过、零失败（217217.2ms），浏览器/包消费待该轮完成。在重新审计的百万记录完整链检查结束后、同步态检查阶段，原任务handoff实际5994.9ms仍可返回，不能将一次并行负载延迟样本作为SLA。最新24h被动基线起于2026-11-26 02:58:41 +08，最新4个分钟采样均109文件、636299字节、相同指纹、0已加载工作区；按足24小时验收。旧构建和中途构建变化的全量结果分别保留，不作为最新Windows全量结论；稳定`9652f69a...`全量重跑进行中。

同一最新构建Linux实际Chromium 156三组门禁通过（3样本345/389ms），真实隔离npm消费者、原交接、服务指纹、无Git目录与包复制全部通过，`linux-full-verify.sh`退出0。额外使用已验收Linux tarball及固定Node 24.12.0，在同一WSL2原生ext4的独立小型25工作区fixture启动24h测试；首次wrapper BOM提示已纠正，npm离线安装65项成功、实际soak进入初始化。实时报告`/root/.cache/harnessl3-validation/runs/v057-long-native-fixture-20261126-0306/soak-report.json`，完成后复制至`I:\AI\HarnessL3-local\maintenance\migration-v057-20261126-0311\validation-evidence\HarnessL3-validation-v057-linux-soak-20261126-0306`。只有测试原生文件系统的小型独立fixture位于WSL ext4，不迁移或复制真实C盘档案；连续24h结果及采样覆盖尚未完成。

**截至2026-11-26 03:10 +08 最新稳定候选 `9652f69a...` 验收**：

- Windows完整程序451项447通过、4平台能力跳过、零失败，`npm test`退出0，耗时441896.6ms；Linux完整程序451项445通过、6平台能力跳过、零失败。两平台实际浏览器、173文件/27方法真实独立包消费者及服务/旧交接验证全部通过，原始报告分别在`.harness-local/validation/tests-win32.xml`及`.harness-local/validation/native-linux/`，不是全局安装。
- 当前候选实际百万记录显式审计退出0，正确执行710012ms（超过旧5分钟固定响应头期限），结果seq=1000012、freshnessRecords=1000000、taskRecords=12、workspaceIntegrity=ready、diagnostics=[]；阶段进度可读、并发只读handoff返回，测试服务正常停止，审计前后1,867,673,600字节SQLite原文件SHA256完全一致（`375d29fedca2b1d02924b51648663b0fbebf1c3d5be69f040e29dce039190787`）。报告见上述独立audit fixture，非现场全档案验证。
- 最新候选复用原合成百万库、实际新建及选择五个任务，最终1,000,022条提交；冷start 1681.1ms，热start 485.4–596.4ms，select 457.3–497.3ms，handoff 327.7–364.2ms、原任务handoff 335.9ms；只读取58个快照、无关历史正文未全重放。实际报告`I:\AI\HarnessL3-local\maintenance\migration-v057-20261126-0311\validation-evidence\HarnessL3-validation-v057-scale-20261126-0230\latest-build-benchmark.json`，不是现场305GB完整迁移/配对性能。
- 仍待实际验收：Windows/Linux各25工作区完整24小时采样（独立进程运行中）、macOS/真实三平台、真实C→I全量转换/逐字节核验/原任务回放、全局安装和切换及经授权的旧副本回收。没有Git提交、推送或npm发布。不能把候选程序通过表述为真实部署完成。

**真实迁移已开始（2026-11-26 03:11 +08）**：旧生产服务在03:01仍draining，03:10再次真实`serve status`返回stopped，已核实旧PID 47176退出、原service.lock/service.json均不存在、最后journal实测写入03:01:54，原registry v1、目标不存在、I盘可用1,525,909,458,944字节。未强杀。依已确认目标`I:\HarnessL3-data`运行`migrate-packed-storage.mjs --source <原LOCALAPPDATA/HarnessL3> --target I:\HarnessL3-data --apply`，实际迁移PID 53240占有原根独占临时guard，目标已创建但未发布新格式。首个工作区原内容、3,782行journal及语义核验通过，下一工作区进行中；报告/实际进度`I:\AI\HarnessL3-local\maintenance\migration-v057-20261126-0311\run-status.json`、`migration.stdout.jsonl`、`migration.stderr.jsonl`。原C盘完整保留，待所有验证完成才安装切换。原已装包实际重新打包备份、旧/新构建指纹核对及原任务`966f7fcd...`之前真实selection/skill读取回执保存在同运行目录`rollback/`；原环境HARNESSL3_HOME未设置。原selection不是完整handoff，不冒称`verify-install --handoff-before`结果，切换后按原批实际对照其packet/plan/binding及原技能字节另留证。

04:05 +08实际迁移阶段检查：10/25工作区完成各自内容、journal及语义核验，累计原快照105,326,332,510字节、目标SQLite约3,084,374,016字节（含下一工作区开始转换），迁移错误日志0字节。此不是最终体积或切换通过，后续结果仍以全量报告为准。Windows和Linux最新候选被动样本分别持续至67/52个，均保持各自基线不变，尚未足24小时。

用户后续明确本轮仅Windows本机验证、暂不提交/推送或触发GitHub CI；保留已取得Linux程序/浏览器/包消费者实测作为补充，macOS及正式三平台验收延后，不标passed。05:41停止Linux独立24h驱动并正常停止其fixture服务，已完成142个被动样本、8895785ms、原指纹保持，报告和scope-change留在`I:\AI\HarnessL3-local\maintenance\migration-v057-20261126-0311\validation-evidence\HarnessL3-validation-v057-linux-soak-20261126-0306`，不计24h通过。Windows独立24h仍继续。用户也补充授权旧PID终止，但该实例早已自行正常退出，未执行终止生产进程。

**真实迁移与全局切换已成功（06:15–06:19 +08）**：`--apply`退出0，耗时11059169ms；`I:\HarnessL3-data/migration-report.json`状态verified-copy，25/25工作区、1,254,119个原内容逻辑文件、1,253,920个独立原内容逐字节复核、1,253,706条原commit；原始内容305,455,039,500字节、journal 3,753,314,727字节，未知/未归属异常0。复制必要文件、保留原registry和历史，排除43个可重建派生文件（原件仍在C盘）。实际源清单逻辑311,894,257,636字节（290.474 GiB）、约1,254,948个文件，迁移时目标15,293,574,749字节（14.243 GiB）、767个文件；逻辑容量减少95.097%（276.231 GiB），不是已释放C盘空间或物理写入量。报告原字节与日志均保留。

切换期间另有独占源guard（PID 12128）保护旧档案；候选预验收与实际全局安装后均重新核对25工作区UUID/原registry、所有原journal SHA256、活动技能实体和55个文件、原任务`966f7fcd...`指定批次packet/plan/binding、原selection及两份技能文件回执，全部通过。首次预验收读取旧PowerShell回执时发现UTF-16LE BOM，保留原失败报告/原字节并按真实编码解码后通过。已正常停止候选预验收服务，以实际已核验候选tgz全局安装（65包更新），PATH版本0.1.8、运行指纹`9652f69a...`；Codex/Claude各5运行时文件均unchanged。实际全局`verify-install`以迁移后、全局安装前的真实目标handoff比较成功（matched-before-update，5083ms），原C回执另有独立原/目标精确对照。当前用户持久环境`HARNESSL3_HOME=I:\HarnessL3-data`，实际PATH默认诊断已指向I盘25工作区、服务实际实例`f781d4de-d7b1-4bda-be21-95ad92be58b2`、15个显式观测订阅恢复零失败。已启动的新宿主继承新环境；本轮旧宿主仍须显式`--data-dir`或刷新/重启宿主，不能声称所有既有进程环境都自动更新。原C数据仍完整，等待实际新任务/Web验证和独立回收授权；Windows24h测试继续。

实际全局I盘当前项目新任务`d72ea56c-9a4d-47a2-998c-11d1e916e800`：model validate有效（27对象/39关系、仅新Spec未跟踪提示），start=966.6ms且来源unknown/scanRevision=null，select=711.9ms，handoff=444.6ms、原选择packet/binding一致。真实Edge157分别在独立无Cookie会话打开新任务和原历史任务，认证及首屏1630.1/3569.2ms，输出节点各1、刷新成功、零页面异常，截图及完整RPC留证于迁移运行目录。I盘切换与真实新旧任务/Web验收通过；已向用户请求对具体C盘已核实冗余副本的独立回收授权，尚未删除。实际释放C盘字节与新运行空间增长须按后续实测报告。

**S4实际回收通过（07:50–07:55 +08）**：用户明确授权仅回收已核实的C盘旧冗余副本。源guard正常释放后再独占取得原源所有权，原根转为独立退役目录，并建立`C:\Users\Bry\AppData\Local\HarnessL3` → `I:\HarnessL3-data` Windows junction；实际未设置HARNESSL3_HOME的CLI仍解析为I盘同一服务、25工作区。只删除经路径边界检查的退役物理目录，1个旧junction单独不跟随目标移除，32组已核实目录/文件逐项回收，退役路径不存在，I盘原档案未删。实际C卷可用空间由87,928,090,624→403,500,449,792字节（81.9→375.789 GiB），回收窗口观察增加315,572,359,168字节（293.900 GiB，包含卷分配开销及窗口内其它变化，不等于逻辑文件长度）。回收报告`I:\AI\HarnessL3-local\maintenance\migration-v057-20261126-0311/old-replica-reclamation.json`；回收后再次通过原历史任务packet/plan/binding、旧技能回执、新任务handoff及真实默认入口诊断、同一已装服务指纹，报告`after-reclaim-check.json`。目标保持实际1,253,706条旧commit加4条本轮真实新增业务记录，没有永久清除历史。旧包、原回执与迁移报告仍在I盘独立回退目录；旧程序不能直接打开v2格式，回退需按实际已验证归档和原包兼容边界执行，不宣称C盘原松散物理副本还存在。

实际本轮源码/模型局部校验先收到observation-changed的SYNC_RACE，保留原回执，随后按原声明范围重新读53个文件、144个证据指纹、模型与来源版本，用新requestId获得proof `ecfaafc7-37c0-4141-aaff-72762be8a7c1`，53路径/19模型对象声明范围全部通过；原486条其它待核验路径保留。此proof对应当时字节，回收/长时结果后的文档更新仍重新核验。当前唯一未到时的本轮Windows门禁为25工作区24小时连续采样；用户明确不推送，macOS正式验收延期。

08:03 +08收尾：I盘原15个已完成隔离夹具、已停止的旧soak及临时产物，经检查无服务锁/进程，逐份保留报告及截图并校验SHA256，集中至`I:\AI\HarnessL3-local\maintenance\migration-v057-20261126-0311/validation-evidence/<原目录名>`；上文对应的原验证夹具报告现从此归档路径读取，原始路径留作当时实际运行记录。最大的两个合成百万记录数据库已回收，原真实压缩样本4.12MB完整保留。净去除3,745,090,067逻辑字节（3.488 GiB），I卷观察增加3.49 GiB；清单`validation-cleanup-report.json`。I盘根目录只余生产`HarnessL3-data`、迁移回退/验证证据目录、仍运行的Windows24h夹具；生产及活跃测试未刪。原物理副本回收后再证明全部1,254,119原始逻辑文件仍按原清单哈希精确匹配（`rollback-original-mapping-check.json`），760个非packed原始文件与原registry共35,310,105字节另做逐字节回退备份，单一原link描述保留。不是已执行完整v1反向解包。

真实I盘工作负载额外观察：06:28→08:03间当前数据根仍为771文件、15,294,107,902字节（含服务临时件），SQLite 15,258,312,704字节未增长；08:03实际诊断25登记工作区、0加载/租约/显式轮询、1,253,710提交（原记录加本轮4条业务提交）、RSS 136,945,664字节。隔离Windows 24h约5小时、300个采样均无文件指纹变化，最终24小时尚未到时。Windows普通安装默认`%LOCALAPPDATA%/HarnessL3`；用户明确确认仅恢复默认逻辑入口、物理留I。已移除本机用户`HARNESSL3_HOME`设置，用户/机器/当前进程覆盖均为空；实际PATH命令未显式指定数据根仍经原默认junction解析`I:\HarnessL3-data`，确认同一服务实例/25工作区/1,253,710提交与原运行指纹，未重新复制或迁回C盘。报告`restored-default-entry.json`。后续正常安装无需额外环境变量；显式--data-dir仍优先，普通新Windows安装没有本机此junction时物理数据按平台默认目录保存。

用户进一步要求必要运维工件不放卷根。I盘根原`HarnessL3-migration-run-20261126-0311`为本次人工迁移/验收的独立工件，不是新运行机制自动生成；检查无活跃写者后同卷移动到`I:\AI\HarnessL3-local\maintenance\migration-v057-20261126-0311`，913文件/42,836,503字节的全文件路径及SHA256指纹前后一致，`evidence-relocation.json`留证。本轮未来本机验收统一在`I:\AI\HarnessL3-local\validation`（生产根和源码之外）按明确scope创建，迁移/回退工件统一maintenance子目录，不在盘符根产生新的工程产物。现在I根仅已确认的生产`HarnessL3-data`和活跃Windows24h临时夹具；该夹具结束后归档报告并回收，不搬移运行中根而损害连续验收。正常用户日常新任务仅使用解析后的生产根，不自动产生上述外部人工验证目录。

**本轮用户确认按当前实测基准收尾（12:26 +08）**：用户明确“以当前数据做基准收尾吧”，不再等待完整24h。实际Windows被动连续34,033,123ms（9小时27分13秒）、563次有效采样，最大采样间隔60,966ms；109文件、636,299字节、同一全文件指纹、0加载工作区全程保持，实际时长内通过。完整24小时未执行完，保留为正式规格后续可独立复验门禁，**不标作24h passed**；macOS/正式三平台与发布按用户选择延期。准确停止独立测试驱动和收尾辅助进程、正常停止隔离fixture服务，原running报告原字节SHA256 `5b9bc8e518f676a61483d0ae42767ca5c0de4a0b272a484c6985dbfdc0b5bfe0`及用户收尾状态归档`I:\AI\HarnessL3-local\validation\v057-windows-24h/soak-report.json`和`finalization-status.json`，清理最后I卷根隔离夹具（913,000逻辑字节）。I卷根现在仅保留用户确认的生产`HarnessL3-data`，运维证据均在非卷根目录。S0–S4、本轮Windows已实际执行的功能、真实迁移、部署、性能、回退证据及收尾均完成；S5按本轮用户确认范围收尾，不声称原完整24h或三平台/发布门禁已全过。最终本机生产数据根保持I盘、默认逻辑入口保持C盘junction、无自定义环境变量，无Git暂存/提交/推送或npm发布。

**远端验收补充（2026-11-26，用户后续授权提交推送）**：`7a3d2f597fb3ea698b6d33e9385f1930518c24b5` 已推送 `main`，[GitHub Actions 原生三平台验证 #45756492421](https://github.com/LChJo/HarnessL3/actions/runs/45756492421) 最终结论为 Success。Ubuntu、macOS、Windows 均通过依赖安装、CLI/Web构建、完整 `npm test`、测试诊断、Chromium安装、真实浏览器、隔离安装包消费者和工件上传；分别于12:43:45、12:46:48、12:49:56（+08）完成最后工作步骤。每平台14个步骤均为 success。该三平台功能/安装门禁补足此前延期范围，不代表完成24小时长时门禁或真实双宿主全新会话语义验收，未发布npm。原始GitHub任务页及逐步状态本机归档于 `I:\AI\HarnessL3-local\validation\v057-github-ci`，不写生产数据根。

## v0.56：本机24小时访问链接（2026-11-23）

`web open` 签发可重复使用的本机链接，每条从签发起独立计时，到期不接受该链接，清除Cookie可再用原始链接建立会话。持久化的签名密钥和首选本机端口支持正常重启；签发目标和期限均验签。浏览器保留临时故障与Cookie未保存时可重试的链接，拒绝后保留目标并清除无效凭证。

Windows / Node24.12.0 通过 CLI/Web 构建、契约检查及正式程序套件（383通过、4跳过、0失败）。HTTP以模拟时钟核对原5分钟后重开、两条链接的独立到期、错误目标与根隔离以及跨服务重启。真实 Edge 核对无Cookie重开同一链接、清除地址栏凭证后刷新、同一链接跨服务重启、缺Cookie重试和任务记录保持一致。隔离端口占用检查确认原监听继续服务、新端口在下次启动保留。全新npm包消费者通过，包含正式CLI、两个宿主的技能复制及无Git目录浏览。报告位于 `.harness-local/validation/` 和 `.harness-local/artifacts/`。

0.1.8已从当前工作树构建并安装于本机。旧版正常退出后，新服务使用原回环端口。实际 PATH 命令与服务均为0.1.8，运行指纹与隔离包匹配。本机原任务以两个独立会话重复打开同一签发链接成功，后签发的链接具有独立到期时间。实际用户链接签发后5.49分钟仍能在无Cookie会话认证并读取原任务。更新后的完整档案读取超过首次等待预算，查回原已受理请求的完成回执后，旧任务packet、skillPlan和binding与更新前完全一致。Codex、Claude Code各五份运行时文件与已装包逐字节匹配。本轮未运行macOS/Linux或发布。

## v0.55：复杂任务开工与技能采用（2026-11-22）

按用户确认的[优化规格](SKILL_ADOPTION_SPEC.md)更新运行时入口、运行参考和 skill-hub/3。复杂改动先检查范围和验收是否已经确认，未决事项先讨论，缺方案先提交可审阅计划。所选方法正文用于当前阶段的动作、等待和交付。原回执、compact 累计包和指定批次恢复继续使用现有 CLI v1 接口。随包调整 grilling、to-spec、implement 和 implement-spec，用户库首建与既有库保留规则继续生效。

Windows / Node24.12.0：新增路由断言在旧 skill-hub/2 实跑失败，候选完成 CLI/Web 构建，定向回归 80 项全部通过。扩展用例覆盖 42 项目录、约 70 KB 方法、正文尾部、partial 成功项及原回执、compact 包哈希和换阶段后读原版本。契约检查通过 14 个 Schema、16 份示例、36 个拒绝反例及跨字段检查。

在隔离 npm 消费者验证 0.1.6 候选包的 164 个文件、27 项默认方法、start/prompt 新路由及真实正文返回。以已装版生成隔离旧档案，再用候选恢复 skill-hub/2 原路由回执和方法原字节，核对通过。临时 Codex、Claude Code 目录各 5 份入口文件与包一致。构建和隔离验证记录在 `.harness-local/validation/skill-adoption/`。

[已有本机调研](../research/local-skill-adoption-2026-11-22.md)提供真实会话基线，另保存本次旧入口回执及入口文本。规格已列隔离对照步骤；SA03 配对会话及 SA04 真实压缩、跨模型行为仍待运行，程序返回和复制结果只覆盖交付与恢复契约。本轮运行范围为 Windows 候选包和隔离数据，常驻安装使用原版本；发布、其它平台与真实宿主时序按后续实际结果登记。

按用户要求随后从提交前工作树构建并更新本机 CLI 至 0.1.7。已备份旧包和原任务交接，等待旧实例停止后替换。实际 PATH 命令、新服务运行指纹 `3fcf56290d55c6129b78be3da3be5cc11f93145a26664637aac73cbe2fb88a20` 与构建一致，实际 RPC 和旧任务交接比较通过，`historyCheck=matched-before-update`。Codex、Claude Code 各五份运行时文件与包一致；活动用户库的 junction 目标和文件指纹保持一致。GitHub 三平台 CI 结果以对应提交的实际工作流为准。

## v0.54：恢复 grill-me 与技能采用待办（2026-11-17）

本轮分发版本提升为0.1.6，用于区分新增默认方法与旧0.1.5包；用户已授权提交、推送及本机更新。0.1.6候选在Windows完成CLI/Web构建、25项技能测试和164文件/27方法的真实npm包消费者验收，服务/RPC/旧交接及普通目录Edge157流程通过。推送后干净源码的本机安装结果在后续留证，尚未实施的技能采用优化保持待办。

发布提交[f2b7635](https://github.com/LChJo/HarnessL3/commit/f2b7635756d84eb4bd23d96934e359f140a7f8fa)已推送main。本机从GitHub独立临时clone该干净提交，npm ci、CLI/Web构建、打包和全局安装0.1.6完成。实际命令和服务均为该提交、sourceDirty=false、runtimeHash=5ec62323…；包/运行指纹/帮助/服务构建/RPC/原任务交接检查通过，historyCheck=matched-before-update，2份上下文/1项技能的原packet、plan和binding匹配，核验63678ms。两个宿主各5份运行时文件均unchanged且字节核对通过；活动用户库原junction及全部55个文件字节保持，当前CLI目录27项。

首次停止旧服务返回BUSY，随后只读查询同一实例，确认正常停止后才替换包；没有强杀或删除锁，也未重新生成原始更新前交接。旧包、干净源码、原UTF-8交接及安装报告保留在worktree外harnessl3-install-016-vf5aej31。新服务的14个显式观测订阅工作区恢复完成、零失败；这不代表14处当前源码语义已核验。GitHub CI结果本轮未取得，未将Windows本机结果外推为三平台通过。

用户明确要求恢复指定只读参考中的 grill-me，并确定后续优化项。[五项待办](SKILL_ADOPTION_PLAN.md)已记录优先级、依赖及验收：P0完整交付/阶段采用，P1真实宿主对照/原版本恢复，P2条件原生适配；这些优化尚未实施。本轮恢复[discovery/grill-me](../../skills/discovery/grill-me/SKILL.md)，内联已适配的访谈正文，显式grill-me/grillme请求可选；grilling与grill-with-docs保留，默认7类27项，未复制宿主Skill转调或agents元数据。

Windows / Node24.12.0：先实跑两个失败检查，分别发现原目录只有26项、grill-me不存在；恢复后技能/播种/独立归档25项全部通过，CLI构建通过。真实npm包消费者通过，164文件/27方法，含双宿主运行时文件复制、服务构建/RPC、旧交接、普通目录生命周期及Edge157页面；未运行新方法的真实模型访谈或其它平台，不继承旧平台结论。CLI在本机活动库发现27项、零目录诊断，实际select --stage及固定批次read返回1526 UTF-8字节，SHA-256为638bcb699640e7b3eeffc465a9d9ef29a3fdcd7206bae414e6b0f5a6c5e3e335。原截图任务仍保留26项目录、原grilling文件哈希及开放状态，没有回写历史。

方法增补阶段先完整备份本机活动实体至worktree外harnessl3-grillme-restore-sbhvmx。原junction保持；54→55文件，仅新增方法并同步两份原本未修改的导航，其余52个文件字节一致，E盘参考文件未变。正常安装不覆盖已有库的机制未改；方法增补时未重装全局CLI，之后按上文授权更新0.1.6。基准、AGENTS、规格、来源导航及现有模型实体/证据同阶段维护，未新建重复模型对象。

## 技能后续采用调研（2026-11-17）

[CLI 技能采用调研](../research/cli-skill-activation-2026-11-17.md)只读复核截图对应任务及一条 Claude Code 2.1.212 会话（日志模型标签 deepseek-flash）：1549 字节归档正文哈希匹配，随后两轮 AskUserQuestion，第一轮真实回答先于第二轮。说明正文已交付且部分方法行为可观察，不能归因于单一来源、声称全部遵循或外推跨模型效果。当前普通方法为 discovery/grilling，采用独立问题分轮；旧 grill-me 的逐问预期与当前版本不同。已记录响应截断风险、采用指引及可选原生适配的验证方案；本次未改产品代码、运行时技能、用户库或当前契约，未实跑对照与压缩恢复验收。

## v0.53：跨项目只读浏览（2026-11-16）

候选0.1.5实现Web列表/视图与完整资源恢复分离，browse-index只定位原日志记录；目标任务/模型/引用原字节仍校验，完整CLI恢复继续发现范围外损坏。SSE不初始化同步历史，当前状态只取最近观测；切回按worktree/task/batch有界复用归档并后台刷新，明确错误清缓存。索引缺失/坏字节重建，合法新增提交从原末端校验追加范围；浏览scope=requested，全工作区完整性unknown。

Windows/Node24.12.0：首个隔离复现在旧构建实际失败；初轮构建的正式回归378项为374通过/4平台跳过/零失败。随后对齐main 92707b6并保留v0.52身份/旧ID规则，最终正式回归385项为381通过/4平台跳过/零失败（462119ms）；浏览/身份归组/服务的18项定向组合另全部通过，含7项浏览专门场景。CLI/Web构建、Edge157三组门禁及新增跨项目缓存/迟到响应检查通过，页面无异常。npm打包预检163文件，通过不等于已安装/发布。

实际完整历史副本配对：旧列表+视图47398/11053ms，缺索引首次6807/5234ms，重建Runtime并复用索引252/283ms，返回任务/模型指纹及原journal字节一致；对齐主分支后并行测试负载中的六次后端读取为494–688ms，原task指纹仍一致。条件和限制见[性能记录](PERFORMANCE.md#v053-跨项目浏览2026-11-16)。模型22对象/31关系/3视图，126条证据字节核对，无遗漏叶对象或诊断；改动Markdown的本地链接已检查。保留本机临时目录harnessl3-web-browse-20261116中的前后报告、stdout/stderr与同步回执。

用户随后授权合并、提交、推送、patch升级及本机更新。发布提交ece5030已快进合并并推送main，版本0.1.4→0.1.5；从GitHub独立临时clone的干净提交构建并全局安装。163文件真实npm包消费者、CLI/Web构建、服务指纹/RPC及更新前任务交接核对通过；本机实际服务runtimeHash=5ec62323…，11个订阅工作区全部恢复、零失败。Codex/Claude Code运行时skill及附件字节一致，原活动技能junction实体与54文件指纹保持；旧包和原交接留存，未清历史、重新初始化或发布npm。首轮安装核验因PowerShell保存的交接为UTF-16而拒绝，原件保留并转写UTF-8副本后验证通过，没有重新生成更新前交接。

安装后的真实Edge157页面：MGRP初次认证及显示1966ms，首次切到Codux703ms，切回已浏览的MGRP/Codux分别约30/24ms显示归档，无页面异常。这是本机单次可见结果样本，缓存显示不等于后台刷新完成或数值SLA。发布范围proof 65dfbd30-b712-4e34-a04b-c98d39b49762对27路径/13实体通过，422条范围外pending保留；后续工程留证仍按最终字节重新核验。

发布提交ece5030的[三平台原生CI](https://github.com/LChJo/HarnessL3/actions/runs/43820559107)已全部成功：每平台432项，Windows/Linux各428通过/4能力跳过，macOS426通过/6能力跳过，均零失败；三平台CLI/Web构建、浏览器和真实npm包消费者门禁通过。本机干净clone额外启用CRLF种子的Edge三组浏览器门禁通过，工程留证与发布代码分开提交，不借用旧平台结论。25个发布路径与下载源码原字节一致，当前模型/证据及99个本地链接核对通过；最终来源范围回执和任务关闭记录保留在本机任务/终端总结。

## v0.52：共享项目只注册与本机仓库归组（2026-11-16）

候选0.1.4采用用户确认的稳定共享projectId、本机Git关联与旧ID兼容。注册已有上下文不改项目文件，同仓库旧记录归为一个项目入口，保留工作区/任务UUID与历史。普通目录、不同origin复用UUID和已知origin漂移保持隔离；严格来源/模型/代次核验不变。Windows/Node24.12.0：CLI/Web构建通过；新机器仅register、任务/verified来源、旧ID重登记和重启等5项隔离回归全部通过。首次完整npm回归425项为420通过/4平台能力跳过/1新增断言失败；取消登记返回含项目与工作区ID，断言纠正后5项重跑通过，其余420项不变。Edge157的三项既有页面门禁与新增一个项目/三个工作区、跨clone切换、后退/重载通过。163文件真实npm包、消费者安装/服务指纹/旧交接一致、差异拒绝和无Git目录浏览通过。模型22对象/31关系/123条证据，三个视图无遗漏叶对象，152个改动文档本地链接核对。新提交三平台、本机干净包升级与真实AI Mana登记结果在后续完成后记录；当前不继承旧平台结论，未发布npm。

干净代码提交6a4e67e的0.1.4已全局安装，实际服务runtimeHash=1f346f63…，原任务交接核对一致，安装验收247299ms（含本机历史冷恢复）；原活动技能实体54文件字节保留。三处AI Mana工作目录普通register后，实际列表和Edge页面只有一个AI Mana Front入口、三个可用工作区；保留两个旧项目UUID、全部原工作区UUID、原journal字节前缀和全部.harness文件字节。没有初始化、修改业务项目文件或清除原pending。大历史恢复完成与身份登记成功分开观测。

首轮[三平台CI](https://github.com/LChJo/HarnessL3/actions/runs/43813014986)的macOS在425项中418通过/6跳过，既有TC17快照入口检查因固定2秒deadline失败，当前不标三平台通过。该测试改为直接拒绝来源恢复依赖：snapshot/handoff必须完全不调用ready，当前sync必须调用并被同一拒绝拦截；无2秒性能门槛。Windows相关历史恢复4项重跑全部通过。后续提交仅修订验证与工程留证，最终新CI及阶段proof结果另行记录。

最终验证提交f9a9e3d的[三平台原生CI](https://github.com/LChJo/HarnessL3/actions/runs/43813922053)已全部成功：Windows/Linux各425项为421通过/4平台能力跳过/零失败，macOS为419通过/6跳过/零失败；每个平台均完成CLI/Web构建、浏览器和真实npm包消费者门禁。此结论覆盖本轮代码及修正后的断言，取代首轮macOS失败的验收状态。实际AI Mana页面在历史恢复后完整加载，保留原历史任务，项目入口一个、工作区三个，无页面异常。没有在其他检出改写配置或模型；用户技能、原登记UUID、历史前缀及.harness字节核对保持。

本机大量既有历史的首次冷恢复仍慢：安装验收的旧交接恢复为247299ms，当前同步还须完整恢复36146条状态并复核来源。控制端点已就绪、登记可用、档案可读和全部同步恢复分别表达；响应丢失后查询原requestId确认仍运行，不重发未知请求。该耗时保留为后续性能问题，不以跳过历史、来源全检、清pending或重初始化规避。本次只声明实际维护范围的proof，外部并行修改与其他历史pending不宣称已核验；未运行双宿主全新会话语义加载，未发布npm。

92707b6留证范围在SOURCE_CHANGING后保留原回执；后续验收输出改存worktree外，等待静止、重读最终文件/模型/证据并完成完整来源核验。proof请求60d7b11d-a311-46c5-a90b-2e020e702431返回scopeStatus=passed，覆盖28个文件、18个模型实体；全局state=pending，492条其他历史待核验路径保留，未仅修改epoch或回写旧proof。服务同一实例的10个订阅工作区恢复完成、零恢复失败；此结果不等于外部项目当前语义已核验。最终结果留证之后的范围复核及任务关闭记录保存在本机任务/终端总结。

## v0.51：实际使用驱动的六项优化（2026-11-16）

候选0.1.3按[六项计划](USAGE_OPTIMIZATION.md)修复目录消失后的原生通知风暴、历史恢复的串行读取和无订阅项目的启动预读，增加可选compact选择输出、独立scopeStatus及显式工件效果报告。严格来源/模型/代次CAS、历史原字节和用户技能保留。跨项目模型维护只覆盖实际审查的结构、证据与视图，正在发生的业务修改继续pending。计划页持续记录失败复现、阶段回归、最终安装/身份恢复及实际尚未验证范围，不从夹具或单平台推出业务因果收益。

Windows / Node24.12.0：核心正式371项为367通过/4平台能力跳过/0失败；最后测量命令junction入口修复另验3项通过。163文件真实npm包、CLI/Web构建、消费者的compact/显式测量、旧交接一致及差异拒绝、无Git目录和Edge157浏览通过。干净提交2d5125c的0.1.3已在本机全局更新，实际服务构建/RPC/更新前交接一致验证通过（68389ms），同一活动技能实体54文件字节保留；备份及失败回执留在忽略目录。实际身份修复查原回执为applied，配置及原字节备份匹配；六个项目维护范围的proof通过，其余pending与外部切换分支检出保留。[该提交三平台原生CI](https://github.com/LChJo/HarnessL3/actions/runs/43806525425)已通过完整npm test、构建、浏览器及安装包门禁：Windows/Ubuntu各418项中414通过/4跳过/零失败，macOS 418项中412通过/6跳过/零失败。后续提交只更新工程结果和对应证据；当前模型22对象/31关系、121条证据及三个视图核对无遗漏叶对象。未运行双宿主全新会话语义加载或业务因果A/B，未发布npm。

## v0.50：同仓库配置身份冲突的显式恢复（2026-11-15）

用户确认修复同Git仓库多个worktree因检出配置projectId不同而无法登记的边界。沿用UUID持久身份及canonical common-dir项目归属，普通目录仍按根定位；普通调用拒绝冲突并返回可审核的实际路径、双方ID、配置原字节哈希及含原数据根的恢复命令。project/worktree register的配对修复参数只允许恢复该common-dir已登记ID，不能合并独立clone/普通目录。先保存原字节与prepared/applied本机修复记录，已有工作区在写配置前持久pending，再复核Git和配置版本后校正当前projectId，保留其他设置、其他检出、原worktree UUID与旧任务字节。重启后旧proof不能因字节恢复重新生效；身份校正仍需当前模型/来源核验。配置与registry没有跨文件事务，中断按记录和实际状态恢复，不盲重发未知管理写入。

Windows / Node24.12.0：三个新增隔离回归先在旧构建实际失败。首轮登记/目录/CLI相关37项全部通过；补充失败守卫、冷服务及旧proof检查后，身份恢复与帮助9项全部通过，轮次不合并。最终`npm run test:v1`共361项，357通过、4平台能力跳过、零失败（339835ms）。新增夹具覆盖误带独立仓库ID的新worktree、已登记工作区ID被改、原字节备份、错误ID/过时哈希、备份失败、修复期间新编辑、只读旧档案、冷服务修复、重启和旧proof拒绝；真实用户项目、技能实体和历史未用作破坏性夹具。输出与stderr分别在`.harness-local/validation/identity-repair-formal.stdout.txt`和`identity-repair-formal.stderr.txt`，JUnit为本轮`tests-win32.xml`。

基准/spec/AGENTS/使用说明及运行时恢复参考已同步，现有模型对象和关系身份保留，登记与同步关系说明已修订；模型22对象/31关系，三个现有视图无未覆盖叶对象、无诊断。改动Markdown本地链接检查与diff空白检查通过。未运行本轮Linux/macOS、浏览器或安装包消费者，不继承旧平台结果；未更新本机全局CLI/宿主skill或实际处理截图中的其他项目登记，未提交、推送或发布。

## v0.49：同步通知收敛与可执行恢复（2026-11-12）

候选0.1.2过滤确定的Git临时维护通知，保留HEAD/index/refs/配置/忽略及未知通知失效；只读status有界重做完整采集，持续活动返回pending与SOURCE_CHANGING。SYNC_RACE保留严格CAS及旧回执，新增原因、原声明范围和当次状态；help、任务提示与运行时skill指导agent重新核对后提交新声明。没有新增运行模块、Hook、agent或自动语义重基。原因、复现及实际验证范围见[可靠性记录](RELIABILITY.md)。

Windows / Node24.12.0：两项隔离复现先失败；修复后针对性五项及同步/CLI/安装器51项检查通过。完整npm test共402项，398通过、4平台能力跳过、零失败（399787ms）。原生CLI差分中，旧2257c91构建在156次持续reflog写入下因相同源码版本返回SYNC_RACE，修复版在98次持续写入下成功verified。模型22对象/31关系，原实体及视图保留，无未覆盖叶对象。包、实际安装及原生三平台后续结果以同提交CI、本机报告和终端总结为准，尚不宣称截图所在其它项目或全新宿主语义加载已验收。

本机真实npm包162文件/409062字节，候选构建明确标记modified source；隔离消费者的0.1.2 bin、26方法、两宿主各5文件复制/重装、服务构建/RPC、旧handoff一致与差异拒绝、无Git目录及Edge157浏览均通过。正常安装仍保留已有用户库；后续从干净GitHub提交更新本机和最终原生平台结果另以实际报告为准。

## v0.48：26项稳定技能与内置路由（2026-11-11）

默认库21项升级为7类26项，候选0.1.1；按上游1.3.2/4ae2317与L3既有适配逐项核对，新增7项、移除2项，保留quick及历史字节。ask-matt和阶段判断仅贡献内置skill-hub/2原则，分类、真实附件、内联依赖及授权边界保留。来源和取舍见[随包审计](../../skills/UPSTREAM.md)，交付与故障留证见[本轮记录](SKILLS_UPGRADE.md)。

Windows / Node24.12.0：完整npm test共398项，394通过、4平台能力跳过、0失败（650699ms）。CLI/Web构建、26方法逐项独立归档、54份库文件、当前Markdown本地链接和两份Bash模板语法通过。最终真实npm包162文件/407018字节，26方法、两宿主各5文件复制/重装、运行及服务指纹、旧交接匹配和差异拒绝、无Git目录CLI/Edge157浏览通过；技能详情桌面/手机另验0页面错误、原方案与批次不变。22对象/31关系及三个视图保留实体身份，无遗漏叶对象；两个新增文档的未跟踪提示不授权暂存。

本机全局CLI与双宿主runtime skill已更新为0.1.1。首次旧服务返回BUSY/draining，等待其退出；间隙另一个调用启动的新实例也核对身份并正常排空，未强杀或删锁。活动库在原junction实体内39次写入、4个旧路径退役，54文件与最终种子一致。实际服务指纹374af29e39eeac519759eb1bfc82a9f1ab587c8f8ca8859fb46d4bf9e5c427fa，原handoff匹配（219757ms）；同任务新增阶段后，旧批次writing-great-skills原字节仍可读，新implement/writing-for-agents与源码一致。

备份在`.harness-local/backups/skills-upgrade-20261111/`，验证在`.harness-local/validation/skills-upgrade/`，包在`.harness-local/artifacts/harnessl3-0.1.1.tgz`，构建标记modified source。未运行本轮Linux/macOS或双宿主新会话语义加载验收，不继承旧三平台结论。升级验收时尚未暂存、提交、推送或发布；后续授权的提交前核对见[清理记录](CLEANUP.md)。

提交后原生CI补充：063c768的Windows/macOS任务通过，Ubuntu程序测试394通过/4跳过，但Playwright附加字体的apt下载被Ubuntu镜像DNS故障阻断。修复移除无条件`--with-deps`，保留真实浏览器与包验证门禁；原因、上游依据及后续结果入口见[CI修复记录](SKILLS_UPGRADE.md#原生ci安装故障与修复2026-11-12)。这与双宿主新会话语义加载验收分开。

## v0.47：初始化与模型演进（2026-11-11）

用户授权优化初始化建模并提供补充/修订/重建接口。`model maintain`返回版本化当前agent指引、模型拓扑、视图覆盖提示和最近来源观测；init共用指引，task路由/sync status提示结构演进。当前agent通过文件工具维护文本，简单项目随实现逐步补齐，保留实体身份和历史图；指引不改文件、不请求来源全扫、不清pending或替代完整proof。设计、实际范围与限制见[本轮记录](MODEL_EVOLUTION.md)。

Windows / Node24.12.0：最终完整程序回归398项，394通过、4平台能力跳过、0失败（393448ms）；首轮2项原生通知代次竞态及quiet-window夹具修正单列于本轮记录，严格CAS不变。CLI/Web构建、最终CLI变动后的初始化/CLI帮助/模型演进17项、14份Schema/16例/36反例、182处本地文档链接均通过。154文件真实npm包的隔离安装、Git/无Git目录维护入口、两宿主skill复制/重装、运行与服务指纹、旧交接与差异拒绝及Edge157浏览检查通过。模型22对象/31关系，49个既有实体身份/定位保留、三个视图无叶对象遗漏；当前新工程记录/Schema未跟踪建议不自动暂存。尚未更新全局安装或运行Linux/macOS增量及真实全新项目agent语义覆盖验收，不继承旧三平台结论。

## v0.46：Agent CLI可靠性与可恢复调用（2026-11-10）

用户授权按审查建议充分修复，机制与边界见[可靠性修复](RELIABILITY.md)。默认入口改为模型snapshot，不以源码全扫阻塞上下文；显式verified与sync仍完整核验。CLI接受批量快捷参数和任务自有缺省字段，归档文件哈希可从原方案解析，同任务--stage追加技能但保留各旧批次。stderr先返回ID/阶段并持续报告，默认120秒可配置总等待；超时不取消已接受工作，request status在明确目标内查询原回执/在途状态。启动错误保留单JSON，权限拒绝保留原生诊断。流式日志恢复、按需正文、有界任务/响应缓存及紧凑批次索引减轻旧历史内存压力，仍校验完整日志、原引用与各历史任务契约。原地转Git另修复旧在途目录刷新被新身份复用的竞态。

Windows / Node24.12.0：一次完整npm test共393项，389通过、4平台能力跳过、0失败（final2，529379ms）。四项跳过沿用两项POSIX信号、一项大小写不同路径和一项非法UTF-8路径能力边界。此前完整轮391项中386通过、1竞态失败、4跳过，不计通过；修复并补可控交错回归后全量通过。全量启动后另调整等待预算及安装校验的预算传递，最终CLI/help/请求恢复10/10通过；不将分次范围称为最终源码单次全量。13份Schema/15例/32反例校验、技能格式和200处当前Markdown本地链接检查通过；模型valid、21对象/28关系，保留三个新增证据文件未跟踪提示，不自动暂存。

最终Windows真实150文件npm包通过隔离安装、两宿主各5文件复制/重装、运行文件指纹/实际服务构建/RPC、旧handoff匹配和改坏对照拒绝；覆盖无Git目录CLI、快捷参数、阶段及旧批次字节、重启后原requestId查询。Edge157.0.4341.42实际显示目录标签、五类/C4/历史/Hub，0页面错误、0浏览读取请求；独立浏览器交互验证另通过3个gate和3个显示样本（1073/1361ms的P50/P95只属于该小样本）。CLI/Web构建通过。

Linux / WSL2 Ubuntu原生临时目录、Node24.12.0：最终主修复10文件132项，127通过、5平台能力跳过、0失败，真实150文件包/无GitCLI/Chromium156.0.8078.4和旧handoff消费者通过；该轮在最后预算传递小修补前，预算补丁定向10/10通过（linux-budget）；未另重跑Linux包。未运行本轮macOS、Linux完整npm test或真实受限宿主进程创建/审批允许与禁止链；自建Windows ACL负例不能替代它们，不宣称本轮三平台全通过或原宿主启动故障已修复。

本机全局CLI与两宿主runtime skill已更新到本轮候选，保留原安装包、原handoff、数据根、UUID与用户技能实体；真实服务按单实例排空后更新，不强杀或删除锁。最终全局安装验证通过（143210ms），原任务08d0b0ef的packet/plan/binding匹配，historyCheck=matched-before-update；运行时指纹782f427f437148dd1c45e97ceb3db032acaabc6c001b3ac9ad1067edca58955f。结果在`.harness-local/validation/reliability/global-install.json`。AI Mana目标原实现一次151917ms静默复现；候选首次恢复58051ms，后续1114/1388ms，四个配置/模型文件SHA-256不变。最终全局候选再次以默认参数调用，三次均成功（19963/1130/1177ms，mana-final-default）。不是同一冷启动控制实验；完整旧历史恢复仍可能较慢，不宣称数秒冷启动。初次旧handoff校验因子CLI30秒预算超时，原ID查得成功回执后修复预算传递，不重发写请求或重写原历史。

验证记录在`.harness-local/validation/reliability/`（final2、budget-delta、linux-final、linux-budget、package-budget及浏览器/真实项目报告）；最终候选在`.harness-local/artifacts/`，源构建明确标记modified source。原模型实体/关系/证据身份保留；本轮不发布npm，不提交或推送。终端summary记录最终交付及尚未验证范围。

## v0.45：受限宿主与CLI权限恢复（2026-11-10）

用户报告读取运行时参考前出现`Failed to create unified exec process / helper_sandbox_lock_failed`，错误路径为宿主`.codex/.sandbox-bin`。该结果表明请求的命令尚未启动，不能归为L3执行或参考文件读取失败。本轮只读查看该目录ACL，未修改宿主ACL/配置，也未在受限会话重现或修复该启动故障。官方权限/审批说明已核对；不根据当前全面权限执行成功推断受限模式通过。

修复L3自身的诊断缺口：原生EACCES/EPERM映射保留`IO_ERROR`和退出码1，增加permission-denied、可用path/syscall与恢复提示；服务描述文件/启动锁读取拒绝不再丢为身份冲突，spawn错误保留可用系统诊断。技能复制保留旧error字符串、results/current及用户字节，权限拒绝增加code/details。运行时skill与INSTALL区分安装授权、执行权限、宿主启动和CLI失败；只在工具/策略允许时申请具体命令/路径审批，无审批能力或拒绝后报告阻塞并继续独立工作。D14/D15、FR12/15及TC22/26/27同步；既有数据根、UUID、历史、单实例与未知写结果边界保持。

Windows / Node24.12.0：CLI构建通过；最终五文件定向回归32/32通过、0跳过，含CLI/服务连接与恢复、技能复制/备份、EACCES/EPERM映射。真实ACL负例仅在自建临时目录中拒绝描述文件/锁读取与技能子目录创建，随后恢复原ACL；检查CLI单封套/原requestId/退出码、安装错误JSON及原文件字节。首轮映射检查2失败，修复后通过；早期POSIX用例在Windows跳过，后补Windows ACL覆盖。ACL用例首次因清理回调先删除目录导致恢复失败，改为先恢复再清理后通过；失败轮不计最终通过。技能格式校验通过。最终日志位于`.harness-local/permission-build.log`、`permission-final.log`及`permission-acl.log`（stderr另存）。

未运行本轮Linux/macOS、完整npm test、真实受限宿主审批允许/禁止链或受限安装闭环；不宣称原宿主启动故障已修复或三平台增量通过。未替换全局CLI、已安装宿主skill和常驻服务，未发布npm，未提交或推送。当前模型和证据保持身份，按本轮实际核验范围维护。

模型校验为valid、21对象/28关系，但另有本轮未修改的`tests/v1/directory-workspace.test.mjs`证据哈希不匹配警告（9a02944d-cbb2-46da-b77f-9c0182486781）；已核对实际字节与LF/CRLF候选，均不等于既存记录，未用新哈希覆盖未审核范围。该范围保留pending，本轮局部同步不声称全项目无诊断。新增权限测试和core/errors固定LF以保留跨检出字节。

## v0.44：普通目录工作区（2026-11-10）

用户已确认非Git目录完整接入。登记/定位按最近项目或Git边界处理，新增directory类型及可空Git字段；缺kind的旧登记按Git读取。新目录配置包含八项可编辑默认排除，已有配置不覆盖。目录扫描使用直接生产依赖ignore@7.0.14处理各层.gitignore，复用原字节/链接叶条目与完整核验；成功为unversioned，失败保持unknown。两遍枚举及字节检查后再次核查目录身份/规则字节，防止最后一遍读字节期间的新规则或目录变化成为完整结果；这些元数据守卫不替代字节检查。监听新路径复用规则链，显式证据、增量观测、严格epoch/CAS继续保留。

同一常驻Runtime内原地启用Git，registry原子更新项目/工作区类型及common-dir，保留两个UUID、同一资源、旧任务/回执及历史；当前来源重新pending，旧绑定不能取得新来源。已登记Git缺工具或损坏不降级。Web普通目录标签/详情、五类画布、C4、技能和历史沿用原交互；普通目录提示随项目备份长期上下文。基准、D05/D06/D14/D15、相关规格/Schema、验收及运行时指引已同步，不替换本机全局CLI/服务，未发布npm；Git提交与推送按用户后续授权执行。

Windows / Node24.12.0：本轮一次完整npm test共376项，372通过、4平台能力跳过、0失败；该次全量后继续补充转换/扫描末尾竞态，最终受影响回归16/16及目录专项7/7通过（分次范围，不称最终源码一次全量）。四项Windows跳过为两项POSIX信号、一项大小写不同路径及一项非法UTF-8路径。CLI/Web构建及11份Schema/15例/32反例校验通过。真实146文件npm包通过隔离消费者安装、两宿主各5文件复制/重装、构建/实际服务/RPC/旧handoff一致与差异负例；空PATH下普通目录初始化、子目录任务、上下文/技能、同步、重启交接通过。Edge157.0.4341.42实际显示目录标签/未使用Git、五类/C4/历史/Hub，0页面错误、0浏览读取请求。

Linux / WSL2 Ubuntu、原生/tmp文件系统、Node24.12.0：目录/工作区/来源/首次接入四文件50项定向验证通过，旧Git/worktree/unborn/detached与故障边界包含在该范围；真实npm包及无Git目录CLI/Chromium156.0.8078.4浏览器闭环通过。最终扫描末尾竞态修补另以同范围重新运行并保存结果，不以Windows或旧三平台结论替代。macOS未运行，Linux未运行本轮完整npm test，真实宿主首次同意/拒绝和语义建模未另造场景验收；不宣称三平台本轮全通过或完整产品发布。

验证日志在`.harness-local/directory-*.log`、`.harness-local/validation/tests-win32.xml`和`validation/directory-linux-verified/`；安装报告/候选包在`.harness-local/artifacts/`。中间一次目录测试使用rm删除空目录失败，已改用rmdir；无Git恢复用例补齐显式原worktree UUID以遵守既有归档定位契约。WSL的CRLF脚本及跨shell参数转义失败不计为测试成功，最终使用UTF-8/LF独立驱动在原生临时目录运行。当前模型保留21对象/28关系/3视图与身份，仅维护受影响说明/证据；新增Schema未跟踪提示保留，不自动暂存。

用户随后授权移除临时文件并提交/推送全部变更，清理实际范围、保留证据和自动审批拒绝见[提交前清理](CLEANUP.md#v044-提交前清理2026-11-10)；源码Git结果以实际提交及终端summary为准。新增证据文本固定LF，现有源码按原LF属性规范化后重新核验当前证据；历史字节不重写。

## v0.43：初始化错误链复盘与恢复（2026-11-10）

按[初始化复盘](INITIALIZATION_REVIEW.md)修复建模契约发现、格式错误的连锁诊断、嵌套仓库边界提示和同步竞态差异。原回执只读核对显示epoch 141→151而来源/模型指纹相同，后续155声明已保存；本轮保留完整代次/CAS，不重写MLDesigner模型、来源范围及历史。运行时参考要求使用帮助实际路径，修复保留UUID，失败停止依赖data的步骤。

Windows / Node24.12.0：CLI构建通过。首批五项回归实现前5失败，实现后5通过；扩大到9文件103场景时101通过、1失败、1平台跳过，失败发现新增使用说明示例使用了LikeC4禁止的父子直连，已改为合法端点。修正及补充CLI冲突字段断言后，受影响4文件34场景最终34/34通过；按场景去重的最终观察为102通过、1项Windows无法创建原始非法UTF-8文件名的能力跳过（跨次结果，不宣称一次全量通过）。覆盖来源边界、链接、字节回退、局部proof、旧回执、Schema发现、失败封套与实际PowerShell保护。

真实npm包144文件，通过中文链接目录下离线缓存安装、bin、递归引用Schema及模型使用说明可读、两宿主各5个runtime文件复制/重装、任务/技能正文/交接、实际服务构建/RPC和旧handoff比较，改坏对照原包的负例仍被拒绝。首轮联网安装长时间未返回，停止本轮自有npm子进程后使用已有缓存完成真实安装，不将首轮计为成功。最终包与记录位于`.harness-local/artifacts/`；受影响范围JUnit和核验汇总位于`.harness-local/validation/initialization-recovery/`。

当前知识模型保留21对象/28关系/3视图及既有身份，补充复盘/失败链测试证据；验证阶段的新复盘文档未跟踪提示单列，不自动暂存。后续用户授权提交与推送，状态以Git历史及终端summary为准。未更换全局安装和用户常驻服务、未发布npm；未重跑Linux/macOS、真实首次窗口或MLDesigner运行时，本轮不继承既有三平台/真实宿主验收结论。

2026-11-07，基准0.21的M1–M4首版本地候选0.1.0已实现并完成下述既有范围验收；功能提交`f8eb2a4`的最终三平台CI全部成功。当前[基准](../PROJECT_BASELINE.md)为0.44，新增普通目录接入并保留初始化契约发现和错误恢复，并保留首次接入的原生询问工具调用；保留0.41的观察复盘与路径增量观测，保留0.40的每轮技能路由/正文返回与上下文复用分离；0.39的省略项计数修复及0.38的调用防错/字段诊断、0.37的连续对话复用、0.36的安装验收/恢复优化及此前稳定连接/技能/文档/输出卡片边界保留。TC27未实跑宿主范围仍待验收。本页记录代码与实际范围，旧三平台结果不覆盖本次增量。

> v0.39/v0.40/v0.41各节保留实施阶段的验证与Git状态；后续提交、合并与推送结果以Git历史及终端summary为准。

## v0.42 原生询问工具调用（2026-11-10）

根据用户截图，主入口原有“question UI, or ask in conversation”允许直接输出文本选项；project-init引用块示例容易被直接输出。参考grilling逐个问题、建议及等待回答的原则，主技能新增统一提问动作：查当前宿主实际暴露且获当前模式允许的工具并按其Schema调用，一次一问，所需决策保持待答；异步返回不等于回答。接入参考改为工具字段内容要求，不再提供可直接当作已提问的引用块。保留已授权不重问、拒绝/取消本任务回退和CLI非交互。

本次仅更新文件型指引与相关契约，不增加工具、Hook或agent启动。Windows/Node24.12.0：skill-creator格式校验通过；现有隔离安装/备份/链接保护9/9通过；10份改动Markdown的118个本地链接目标有效。已用现有安装器把当前worktree的主技能和参考同步到本机Codex/Claude Code，各5份文件与源码字节一致，修改前原文件在技能扫描根外备份；CLI包和常驻服务仍为59badf1，源码改动尚未提交或发布。既有用户方法库和历史不回写。核验材料在`.harness-local/validation/question-tool-c2aa23e1/`。本轮没有真实接入决策，不为测试虚构问题/弹窗或启动宿主；真实AskQuestion等工具触发与同意/拒绝链仍待下一次有实际需要时验收，格式校验和复制不证明宿主行为。

## v0.41 观察复盘与增量观测（2026-11-09）

审查修复（main，2026-11-09）：按用户授权直接修复两处TC21边界。上次任务不在首屏50条时，按记住的ID查询同一可见历史索引并逐页精确匹配；继续使用60天边界、正式/导入档案和原批次，确认不可见后才回退最近任务，查询失败保留原记忆并报告错误。工作区视图保留最近有效模型快照，但仅已观测为valid的模型返回valid；parsing/unknown映射为unknown，沿用最近有效版本标签，不触发浏览来源全扫。本次恢复既有D07/D09/D10、FR07和TC21要求，不改变基准0.41、持久格式、CLI命令或留存契约。

本次Windows/Node24.12.0验证：新增模型状态用例先实际RED（valid与unknown不符），旧浏览代码在首页外任务恢复场景超时RED；修复后的Web服务6项与投影10项合计16/16通过，无失败或跳过。中间一轮15/16的失败是既有后台队列测试假定固定工作区先执行，已改为任一先进入都必须串行的门控；浏览集成首次使用不支持搜索的task list失败，改用既有history list后最终通过。Edge157.0.4341.42实跑首页外任务/批次、搜索结果跨页精确ID、查询失败保留记忆、不可见回退、原档案字节不变与既有复盘流程，0页面异常；首页50条及搜索碰撞由隔离响应夹具构造，不冒充51份真实开发任务。加载去重门禁独立通过：延迟首响应1次请求、未覆盖提交2次请求、0取消/异常。CLI构建与最终Web构建通过，模型21对象/28关系/3视图无诊断，两份改动Markdown的18个本地链接目标有效。RED/中间失败/最终日志及浏览报告保留在`.harness-local/validation/review-fixes-6cd61327/`。未运行本次完整程序、Linux/macOS或真实宿主路由验收，未替换全局安装/常驻服务；提交与同步回执以Git和终端summary为准。

用户授权落实切换项目性能调查后的方案。在独立worktree `perf/observe-incremental` 实现：Web恢复会话内上次查看的工作区/可见任务/批次，无记录选择最近真实任务，无任务保持空状态；明确选择当前工作区时只读最近观测模型/状态。视图不触发来源全扫、任务创建或读取续期；SSE首响应已覆盖序号不补取，任务列表共享在途读取并按相关事件刷新，固定历史只提示新任务提交。

FreshnessManager以路径合并后台叶条目读取，立即待核验，sourceObservation保留实际范围/指纹/时间/代次，不覆盖上次完整sourceVersion、不清scanPending。普通已知文件变更不重读无关源码；目录/策略/身份/事件缺口做完整补偿，显式证据在排除前处理，忽略输出不推进来源代次，watcher失败使旧代次失效并保留覆盖诊断。后台按服务有界排队，同目标status共享在途完整检查；严格任务绑定、sync status/verify及提交前两遍原字节/Git状态核对保留，未以mtime或TTL信任源码缓存。CatalogObserver仅为浏览复用已检查目录，原生通知/显式刷新/补偿更新，严格技能捕获独立进行。

新写入freshness-state日志以stateHash引用原receipt状态快照，减少journal内重复的完整状态；兼容读取原inline state，旧journal和快照不改写。兼容方向是新读取实现支持旧数据，旧实现不识别新增stateHash记录，不得在更新后直接混用旧读取实现。通用事件索引只存提交头/回执引用，连续缺口在同一事务增量追赶；旧投影格式仅重建派生索引，迁移/不可用场景保留原恢复边界。

Windows / Node24.12.0：CLI与Web构建通过。实际回归覆盖增量叶条目与完整扫描一致、祖先链接不跟随、A→B→A和证据/局部proof、紧凑状态与旧格式恢复、同目标合并、跨worktree后台排队、索引追赶与重建等价、任务/源码/技能版本隔离及关闭/重启。测试文件、每次执行和失败修正范围独立记录在独立实现worktree的 `.harness-local/observe-targeted.log`、`observe-final-extensions.log`、`observe-final-checks.log`、`observe-recovery-final.log`；前两轮分别有一项测试夹具/通知静止断言失败，修正后对应新增测试通过，不把失败轮计为整轮通过。四份记录去重后91项案例的最终已观察结果均通过（跨多次有范围的执行，不是一次全量运行），清单见 `validation/observe-incremental/verification.json`。既有来源/上下文/索引组合回归的97项中94通过/1平台跳过/2失败，两个失败已分别修复并重跑对应范围；不宣称最终全量程序或三平台通过。

真实Edge隔离浏览：延迟首响应跨过SSE reset仍只有一次视图请求；另一场景在旧响应送达前追加真实CLI批次，仍会补取尚未覆盖的提交（共两次），无取消、无页面异常；恢复任务/工作区、无任务、最近任务默认选择、固定历史更新提示与任务原字节不变均实跑。最近一次项目返回约1.46秒，单样本含浏览器调度，不是SLA。报告位于 `.harness-local/validation/web-loading-browser.json` 和 `validation/observe-incremental/browser.json`，截图已保留。

Codux实际211206160字节journal的只读隔离副本（2022个归档文件、4个任务）：冷工作区视图17.898秒、热工作区0.514秒、热任务0.413秒、任务列表0.356秒；新建紧凑索引1806336字节，单README路径定向观测7毫秒。冷恢复完整性校验仍保留，复制准备不计入请求耗时；每操作只有一个样本，不把组合时间或热读取代替冷启动结果。原journal和副本journal指纹均未改变，所有恢复/索引写入仅在已验证临时副本，测量后只删除自己的副本。报告在 `validation/observe-incremental/copied-history-benchmark.json`。上述独立实现阶段未更换全局安装/真实常驻服务，当时未暂存、提交或推送。

合并核验（2026-11-09）：将性能提交`0553200`整合到含省略计数及逐轮技能路由的main `e829d7c`，解决AGENTS、基准、实施状态、主模型和证据共5份冲突。保留两边行为、对象/证据身份和历史字节；本优化基准由独立实现阶段的0.39顺延为0.41，既有计数0.39与技能路由0.40保留。新增证据引用文件补齐LF检出规则，避免跨工作区换行导致哈希失配。

main上CLI/Web构建通过；归档、索引、增量来源、目录缓存、CLI任务/技能阶段、投影及Web服务46/46通过，另5项增量/共享采集/紧凑恢复/watcher及忽略目录回归5/5通过，均无失败或跳过。Edge157.0.4341.42的加载去重/未覆盖提交追赶、项目任务恢复、完整省略计数三组门禁通过且无页面异常；恢复项目单样本1.423秒，不是SLA。npm打包预检144文件，包含catalog与worker，不含本机历史。当前模型21对象/28关系/3视图无诊断，149个实际Markdown本地链接有效（代码示例除外）。main本轮日志与核验汇总位于`.harness-local/validation/observe-merge/`；该范围不代替完整程序、Linux/macOS或真实宿主验收，未提交正式sync proof，未替换全局安装和常驻服务。最终提交、推送标识以Git历史及终端summary为准。

## v0.40：逐轮技能路由与项目上下文复用分开（2026-11-09）

按用户确认的兼容方案，主skill的description、首段和复用分支改为每轮先按当前操作重判技能并读取所选正文；项目上下文独立复用。同技能/合适版本沿用原选择，to-tickets转implement等技能集合变化（含转为空选）或所需版本变化时使用现有start/select/read新建阶段任务，只选择缺失项目上下文。新task不继承旧packet或跨任务known，原task仍一次选择，历史group/ID/字节不回写。调用细节留在现有runtime引用，父交接保留范围与选择。D15/FR15/TC27、使用说明及当前模型简述/证据同步；本轮没有新增CLI命令、字段或修改核心协议。

Windows / Node24.12.0：新增1项真实进程的隔离CLI流程通过，覆盖临时票据/实现方法、空上下文阶段选择、两次独立requestId返回同技能正文、批次/留存基准不变、空技能及早期任务完整记录不变。另4项上下文/归档边界检查和9项安装复制检查通过，共14项；安装检查逐字节比较包内5份文件与隔离Codex/Claude目录，覆盖中文链接路径、备份和重装不改字节。CLI/Web完整构建通过。主SKILL按包含换行的UTF-8解码字符数由7395降为7319，98行降为97行；这是文件体积核对，不外推为token或宿主效果测量。

本worktree验证报告位于`.harness-local/validation/skill-routing/`，本轮维护原有app/runtimeSkill/quality身份及关系，核对实际文档/证据范围。CLI测试中的技能选择由测试调用方明确给出，证明命令组合可用，不冒充真实模型已在未来各轮正确路由；本轮agent已实际空选项目上下文、选择并读取implement和writing-great-skills正文。安装验证仅使用临时目录；本机全局入口/包及常驻服务未替换，真实宿主新会话的连续ticket到implement与同技能再次注入仍待独立验收。没有新增Linux/macOS验证或全套产品验收。原省略计数修复保留，改动仍在`fix/overflow-counts`，尚未提交或合并。

## v0.39：省略项累计完整隐藏分支（2026-11-09）

用户截图中对象、关系、来源、证据分别显示“其余1/1/1/2项”。`layoutMindmap`此前使用直属未命中子项数量，整棵多层分支只算一个根或分组；独立层级夹具实际复现相同数字。现以临时栈累计省略入口覆盖的完整目录节点，包含隐藏根、分组及后代；已可见命中分支和生成的正文叶子不纳入，隐藏的已保存展开状态不泄露节点。只改变派生数量，不新增画布节点或修改模型/任务事实。技能实现原本按未选方法累计，保留方法数语义，并补充跨文件夹/附件回归。D10/FR07与TC20/21、当前Web说明及模型/证据同步。

Windows / Node24.12.0：首轮10项投影检查中3项因旧计数失败；修复后10/10通过，CLI/Web完整构建通过。新增隔离Edge157.0.4341.42浏览检查：在原生临时服务上注入200个未命中后代，四类“其余207/3/215/4项”分别与独立列表总数及未命中筛选一致，画布仍只有5个分类及4个省略节点；每页最多50项，能搜到深层节点。技能Hub/文件夹省略数18/3与未选方法相符；1440×1000和390×844截图已检查，浏览前后原生task完整记录一致，无context query/task select/task read请求或页面异常。该浏览数据为合成投影，不声称已复验用户MGRP现场计数、真实业务规模性能或物理手机。

浏览报告和截图在本worktree的`.harness-local/validation/overflow-counts/`，投影RED/GREEN仅保留终端实际输出，不补造JUnit；当前模型21对象/28关系无诊断，7份改动Markdown的68个本地链接目标有效。本轮没有运行完整程序/既有全部浏览门禁或新增Linux/macOS验证；未替换全局安装/常驻服务，也未改写用户原任务。代码位于`fix/overflow-counts`独立worktree，尚未提交或合并。

## v0.38 选择请求诊断与调用防错（2026-11-09）

用户授权实施截图报错排查后的三项优化。在独立worktree `fix/selection-diagnostics`中，`core/contract.ts`为Schema错误增加具体JSON Pointer、约束位置/参数和安装包Schema路径，主message带首条诊断，完整错误保留；缺字段/未知字段/非法映射键均定位到具体字段，转义`~`与`/`，不回显请求值。`known`用途说明保存在共享Schema，选择/查询帮助及适用错误提示复用，通常使用空对象，非空仅表示同任务已返回并保留的正文哈希。原格式校验、同任务首次正文保护、请求身份、partial、未知写结果与历史回执保持。

截图中的Python为宿主临时生成的调用代码，仓库没有同名固定调用程序。运行时skill、CLI帮助及使用说明现要求先判ok、分开stdout/stderr、保存CLI退出码和完整错误；新增可实际执行的Node读取示例，失败不再索引data，部分成功保留已返回项和退出码4。仅修改包内调用指引和程序，不代表已更新全局安装或真实宿主已加载；不以文档/程序切片保证未来每次生成的命令都正确。

Windows / Node24.12.0：首轮新增/扩展的6项针对性检查实际有5项失败，修复后6/6通过。随后上下文、CLI、基础契约、帮助及文档读取器合计49/49通过，技能复制/备份另9/9通过；9个Schema、15个示例、32个拒绝反例及跨字段检查通过。CLI/Web完整构建及独立npm安装消费者通过，包142文件、21方法、双临时宿主各5份运行时文件，核对实际服务构建/RPC和旧交接一致；不将临时目录复制等同真实宿主加载。文档PowerShell AST、Git Bash语法和11份改动Markdown的124个本地链接目标核查通过。当前模型21对象/28关系有效，无诊断；保留稳定身份并维护相关简述、关系及证据，不声明本轮已跑全量程序/浏览门禁或全项目语义同步。

正式夹具使用外部临时Git和隔离数据根，原截图任务未重放或改写，不使用真实历史注入故障。包消费者报告和tgz位于本worktree的`.harness-local/artifacts/`，runtimeHash为`fb5ad089e59000a5d6f51c6c590e3557cd1948443b3f26011bd1c744ef0fe007`；初轮及49项检查仅保留终端实际输出，不补造JUnit。上述独立实现阶段未替换全局CLI、真实宿主skill或常驻服务，当时未暂存/提交/推送；没有新增macOS/Linux结果，不复用旧三平台结论。

合并核验：整合`main`的`acc4127`来源扫描及连续对话更新，解决6份文件的内容冲突，保留英文运行时入口/四份参考及两边语义；诊断优化基准顺延为0.38。两边独立新增的证据编号出现一次冲突，保留main的原编号，将诊断契约证据改为`800efe39-40f9-47b8-a70b-d1819705009e`并修复当前引用；任务档案不回写。Windows完整构建、16项针对性诊断/帮助/技能复制回归、9个Schema/15个示例/32个拒绝反例通过，模型21对象/28关系无诊断，11份改动Markdown的121个本地链接目标有效。合并核验没有扩大为完整程序、宿主或三平台验收；未替换全局安装和常驻服务。

> v0.37的“正文足够时零额外CLI调用”是当时记录，当前逐轮技能路由以v0.40为准。

## v0.37：连续对话复用与入口决策树（2026-11-09）

按用户反馈明确D15/FR15与TC27：主skill先在当前上下文判断实际目标是否连续，执行上轮待办、规划转实现和确认继续复用有效任务及已返回正文；材料足够时零额外L3调用，丢失才恢复一次handoff，确实缺新内容才差量query/read。版本变化或不同技能集合需要当前新材料时仍按原契约建立新绑定，旧档案不冒充当前。计划、待办和一轮回复结束不自动close，保留任务直到实际范围完成/取消并记录同步状态。

主入口及四份按需参考改为英文说明；按顺序组织为“决定是否/如何复用→仅在需要CLI时解决前提→执行所选请求并处理结果”，不再使用含糊的“新入口分流”标题。缺失/不兼容CLI引导安装参考并区分安装授权，缺项目配置引导确认初始化，已有配置但未登记引导确认登记；注册状态未知时由实际CLI的onboarding返回进入同一接入步骤。已有材料足够时后续两步均不执行；只读归档恢复不要求重新初始化当前工程。首次接入仅拒绝/取消才回退，未回复不初始化；初始化仍包括当前大模型阅读/建模/覆盖核查。英文正文继续要求面向用户按其语言询问/报告，规定的输出卡片中文文案保留。

保留UTF-8、版本/回执、父交接、阶段同步、卡片一次及文档/Git边界。旧中文稿字符变化不作为当前英文稿token/宿主命中率指标。同步基准、AGENTS、使用说明、产品/验收规格、运行参考及现有模型/证据身份。用户要求停止测试后不再运行测试套件或宿主行为测试；真实连续对话、缺失CLI/项目的宿主路由仍待观察，不能据提示词修改宣称已保证命中。

已通过现有安装器同步本机Codex/Claude Code的主入口和四份参考，旧正文保存在两宿主技能扫描根之外的独立备份中；复制后核对实际写入。CLI核心安装和真实常驻服务保持原版本。

## 来源扫描批量化（2026-11-09）

在独立分支`perf/source-git-batching`落实D07/D08/D14、FR09/14和TC07/08/12/17/22。原实现为各目录分别启动Git忽略查询，并将stdin属性查询沿用较小的argv分块。现将普通目录同层查询按最多32个目录或64KiB UTF-8目标字节合并，属性查询同样独立按stdin字节分块；单个超长路径独立处理，保留既有可接受输入。命令行状态查询继续沿用原平台安全分块，忽略目录先判定再剪枝，不并发启动写实例。

来源扫描的前后Git/忽略规则核对、两遍原始文件读取、有界重试、任务准备及提交队列中的当前版本核对均保留，未引入TTL/mtime内容缓存。等待批次中的路径在交给Git前复查祖先，判定后下钻也复查；stdin错误返回来源unknown，避免未处理的流错误使进程退出。manifest、scannerVersion、协议和历史绑定不变。新增回归通过进程内故障注入覆盖宽目录/Unicode字节分块、一次及持续写入、忽略规则变化、两种祖先链接替换时点和管道失败。

停止测试前，最终代码CLI/Web构建及Windows新增7项回归通过；原生Linux/WSL的来源/同步/上下文84项中82通过、2平台跳过、零失败。较早的完整Windows342项为338通过/4跳过，但不含最后增加的分类前祖先复查；最终完整Windows复跑按用户要求中断，不计全量通过。隔离CLI端到端与最终MGRP只读比较尚未运行，无本次实现的142s前后结论。报告保存在`.harness-local/validation/source-batching/`，`full-before-parent-guard.xml`与`full-interrupted.xml`分别保留先前完整结果和中断记录；不更换真实常驻服务、不回写用户历史。

## 首次接入询问分流修复（2026-11-09）

用户在另一个未接入工程中收到`TARGET_REQUIRED.details.onboarding`后，宿主agent直接跳过，没有展示初始化询问。该错误表示目标尚未登记；原契约已要求确认，但主skill的通用故障回退未明确排除待接入状态，且CLI只给出未限定条件的fallback字段。本次在`fix/init-prompt`前置主skill分流，明确有onboarding时先读接入参考并询问，只有拒绝/取消才回退；旧CLI字段同样适用。CLI额外返回`nextAction:ask-user`、含实际路径/影响的question及`fallbackWhen:[declined,cancelled]`，保留原字段、TARGET_REQUIRED/3及JSON非交互边界；不替用户初始化，不启动或改写宿主询问UI。D15/FR02/15和TC03/27要求不变，基准仍为0.36。

Windows/Node24.12.0：两个新增指引检查先因缺少ask-user失败；修复后首次入口、机械初始化、工作区隔离及技能复制/备份共34项通过，零失败/跳过，CLI构建及skill格式校验通过。报告位于本worktree的`.harness-local/validation/init-prompt/red.xml`及`green.xml`。本机Codex/Claude Code入口及接入参考已通过原有复制程序更新并备份，兼容已安装CLI；全局CLI与常驻服务本轮未替换。用户MGRP工作区未写入。宿主新会话实际显示询问、同意/拒绝/取消行为未实跑，不将程序结果或skill文本核对计为TC27宿主验收，也未新跑macOS/Linux。

## Web登录恢复修复（2026-11-09）

在独立分支`fix/web-login-recovery`修复认证未完成就清除登录码的缺口。首次认证或Cookie确认请求中断、临时失败及无效响应保留原链接，显示登录未完成及重试；认证成功并确认浏览会话后才清码，明确401拒绝仍清理不可重用的凭证并保留精确目标。Cookie未保存、缺少会话、码过期和无效/已用码按实际证据提示，不将所有401说成自然到期。同一标签页收到只改变片段的新登录链接会重新加载认证，避免旧错误页吞掉新链接；不持久保存登录码或自动重放业务写请求。

保留D14/D15、FR12及TC23既有的5分钟一次性码、12小时会话、同源校验、重复链接不轮换/续期与浏览不改任务的边界，基准仍为0.36。程序回归先复现去码过早、未确认Cookie、拒绝原因丢失及无码地址跳过会话核对；真实Edge故障注入还捕获了新片段不重新认证的失败，修复后通过。截图首次401的原始触发原因仍未取得现场证据，本次不将其认定为自然过期。

Windows / Node24.12.0：CLI/Web构建通过；新增7项客户端回归和1项真实隔离HTTP检查通过，过期场景使用测试时钟；完整程序检查336项中332通过、4项平台能力跳过、零失败。新增Edge登录恢复门禁与既有正文/重复链接门禁均通过：首次/确认请求中断后重试、同页新链接、Cookie缺失提示及新链接恢复、目标保留、会话不续期、明确拒绝后清码和任务档案不变；两组均无页面异常，恢复前后截图已检查。实际报告在`.harness-local/validation/web-login-recovery/`及`.harness-local/validation/hit-session-browser.json`；不是本轮Linux/macOS或真实用户浏览器现场复现。

修复阶段的对象、关系与证据同步维护，模型21对象/28关系有效；只核验本次变更范围，其余初始pending保留。本节记录该阶段的本机验证，后续提交、合并与推送以实际Git记录和终端summary为准；全局安装未替换，真实共享服务和用户历史未重启或改写。

## v0.36 安装与累计历史恢复（2026-11-09）

按用户授权实施安装复盘中的优化，基于`34f3dde`，在独立分支`perf/startup-history-20261109`工作。活启动锁不再被status和stop误报为已停止；start有界等待原所有者，不另起竞争进程。路径隔离预检后发布控制端点，档案/显式订阅在后台恢复，健康诊断单列恢复进度与失败；目标请求仍等待自己的完整验证，关闭等待在途恢复，恢复与GC apply互斥，订阅恢复和取消登记串行。

同一Runtime中的启动恢复、任务资源及普通legacy列表复用已验证Archive；记录按类型/任务派生定位，迭代固定调用边界，头与引用查询不复制无关正文。恢复轮次内共享引用验证，之后读取仍复核原字节，不放宽哈希链、任务契约、损坏区域、幂等或保留期。安装指南保留旧包，构建时记录Git来源/dirty或unknown、依赖锁及实际运行文件指纹；显式验证工具核对实际服务构建/RPC，适用时与更新前UTF-8交接原包比较，不创建用户任务或自动重发未知业务请求。

新增失败回归依次观察到：活锁被报stopped、已有启动所有者直接BUSY、首访同档案三遍恢复、16条提交重复读取共享内容、按已知ID复制无关历史，以及阻塞恢复时控制就绪超时和清理请求等待；修复后通过。状态构建字段还按允许字段投影，扩展既有凭据不泄露测试；安装工具直接入口使用`import.meta.main`，真实中文链接消费者先捕获空输出，再通过。测试使用合成Git/数据根，不在真实开发档案上注入故障。

Windows / Node24.12.0：完整构建通过；`node scripts/v1/test-runner.mjs`共328项，324通过、4项平台能力跳过、零失败。Edge157.0.4341.42在CRLF夹具下的3组既有浏览门禁通过；3个提交到绘制样本P50/P95为675/774ms，仅本轮功能验证样本。真实npm安装消费者通过：142包文件、21方法、两个临时宿主目录各5份运行时文件、入口/Schema/归档/登录/离线资源，以及服务构建、旧交接比较、改动对照包/运行字节后的拒绝；这些不是两宿主实际发现或执行验证。PowerShell指南通过AST语法检查，Bash指南通过`bash -n`；未把未提交源码当作最新GitHub安装实跑。

双worktree完整合成历史共407227038字节，每边702任务、每任务8批次、711提交。已安装基线与候选分别用相同档案测3个新服务进程：控制就绪P50为44.37s→1.50s，启动至首次交接总P50为104.61s→24.77s，进程lifetime峰RSS为3.26GiB→1.30GiB，journal指纹及交接包保持不变。后续请求可能与另一工作区恢复重叠，不能当作无后台竞争的稳态结果；补测与原始方法/限制见[性能记录](PERFORMANCE.md)。运行代码指纹为`cbda17aed1b64a1dda2d322b1fed11757a0bc3633f89131df3320baadfdb9dd4`。

本机证据保存在`.harness-local/validation/startup-history-v036/`，安装包在`.harness-local/artifacts/`。模型/关系/当前证据按实际范围维护，保留无关`web/main.tsx`既有证据警告及其余pending，不宣称全工作区同步。提交准备补齐本轮证据文本的显式LF约束，核对工作区、Git暂存和隔离检出字节，避免跨平台行尾转换造成证据失配。上述本机验证针对未提交的0.1.0候选（sourceDirty:true），当时未替换全局包或重启真实常驻服务，也未新增Linux/macOS原生CI验证；后续提交、推送与三平台门禁以对应Git提交、Actions实际运行及终端summary记录为准，不借用旧结果。

## 主干CI修复：原型模型监听遗漏通知（2026-11-08）

审查`main`提交`bcb39b8`的[GitHub运行42480303563](https://github.com/LChJo/HarnessL3/actions/runs/42480303563)：Windows/Linux构建、程序、浏览和安装全部通过；macOS程序320项中314通过、1失败、5项平台能力跳过，浏览和安装未执行。唯一失败为`tests/prototype.test.mjs`的真实文件监听更新在7秒内未返回新模型；公开注释未能确定macOS底层通知丢失或延迟的具体原因，不能将本次超时直接归因于服务恢复代码。

原型工作台此前仅依赖原生`fs.watch`通知。新增隔离回归保留真实文件、LikeC4解析和缓存落盘，仅抑制原生通知：等长文件内容修改稳定复现旧模型不更新，随后增加每秒模型内容核对后通过。未变化时不重新解析或发布事件，关闭时取消定时核对并等待在途核对结束；原生监听及原7秒门禁保持。当前保留原型的修复与冻结归档分支分开，不扩展正式CLI产品契约或改变基准0.35。

Windows / Node24.12.0：原有6项原型检查先通过；新增遗漏通知回归先实际失败，再与原有检查合计7/7通过。随后完整构建通过，完整程序321项中317通过、4项平台能力跳过、零失败。当前模型有效（21对象/28关系），本次3份证据和15个本地文档链接核对通过；保留无关`core/context.ts`及`web/main.tsx`既有证据警告。RED/GREEN与本轮报告保存在`.harness-local/validation/ci-watch-20261108/`。推送后的完整三平台门禁以对应Actions实际运行及终端summary记录为准，逐平台核对构建、程序、浏览及安装，不以本机结果代替远端验收。关系和正式规格无语义变化，基准保持0.35；本机L3服务不可用时的阶段同步按上述范围人工核查，不宣称全项目同步。

## v0.35 本机服务连接稳定性（2026-11-08）

用户确认本地CLI以稳定连接、自动恢复和数据完整性优先。普通命令读取本地描述后直接认证RPC，移除原先每命令一次健康检查的硬门槛；服务在业务分派前核对可选实例/数据根头和协议，仍兼容协议1旧客户端。健康检查只用于状态/启动诊断，返回running、draining、unavailable或conflict，PID只作恢复线索；超时/连接失败/服务排空不再统一报身份冲突。`serve status`保留具体原因，查询完成不等于服务正在运行；`serve stop`直接请求并跟随定位更新，不再被探活阻断。

连接拒绝或分派前HTTP拒绝才允许有界重连，重读描述并保持原requestId；确认死亡且端点拒绝连接时进入现有启动锁流程，不强杀未知进程或并起第二个写实例。请求发出后响应丢失、损坏或requestId不符保留outcome:unknown，不自动重发；业务幂等仍由各自已有归档/回执契约约束。超时/重试参数为内部默认值，不新增SLA或远程服务能力。

[新增CLI/HTTP回归](../../tests/v1/service-stability.test.mjs)覆盖探活不可用但初始化/RPC正常、慢响应和临时失败、PID独立判断、状态分类与凭据不泄露、端点/停止定位轮转、同requestId准入重试、死亡恢复、分派前身份/数据根/协议拒绝；真实临时档案在服务提交任务后丢弃响应，核对CLI不重复创建任务且原requestId回放同一回执。前三条缺口及停止轮转先分别观察失败，再修复；其余作为恢复与提交一致性保护检查。全部夹具使用独立临时Git/数据根，不使用真实用户档案或技能作测试数据。

Windows / Node24.12.0：完整`npm test`共320项，316通过、4项平台跳过、零失败，包含最终9项新增服务稳定性回归。此前18项相关服务/CLI/Web服务检查通过，停止轮转另先失败后通过；Web构建及完整安装消费者通过，包含独立npm安装入口、21方法、双宿主技能文件、任务/归档往返、登录与2项离线资源。当前LikeC4模型有效；本次CLI/服务/基准/存储与新增回归证据按实际阅读维护，保留无关`core/context.ts`和`web/main.tsx`既有证据警告，未宣称全工作区语义同步。证据保存于`.harness-local/validation/service-stability-v035/`。本轮未运行新的Linux/macOS原生门禁或浏览器交互；未提交/推送、发布或替换本机全局安装，共享常驻服务未重启。

## 主干CI修复：macOS安装包Schema路径（2026-11-08）

检查提交`2ab1298`的[GitHub运行42445211495](https://github.com/LChJo/HarnessL3/actions/runs/42445211495)：Windows/Linux三平台门禁中的各自构建、程序、浏览和安装均通过；macOS构建、311项程序检查（306通过/5平台跳过）及浏览通过，安装消费者进一步在Schema路径断言失败。帮助返回真实的`/private/var/...`路径，夹具预期仍为同一位置的`/var/...`别名；上轮安装器入口修复已生效，不能将这次失败仍描述为空stdout。

首个修订`4ecf09a`的[GitHub运行42446942003](https://github.com/LChJo/HarnessL3/actions/runs/42446942003)中，Linux/macOS全部通过；Windows的构建、311项程序（307通过/4跳过）及浏览通过，安装消费者进一步发现`RUNNER~1`与`runneradmin`短/长目录名差异。只解析预期路径仍不够：Node帮助可能保留合法短目录名，文件系统解析则返回长目录名。本机通过真实8.3短临时目录再次复现了同类失败。

安装消费者现固定通过工作区外临时夹具中的中文目录链接进行npm安装和CLI调用，使三平台都覆盖路径别名。帮助路径必须为绝对路径，帮助与预期两侧都经`realpath`解析后核对，仍要求精确指向该安装包内实际存在且可读取的Schema；不放宽为文件名或路径后缀匹配。既有安装、双宿主技能原字节、任务/归档、登录和离线资源检查保留，清理只限独立临时夹具。本轮仅修改验证脚本及相关当前模型/证据，D05/D06/D09/D14、FR12及TC22/26契约不变。

Windows与WSL2原生Linux / Node24.12.0的完整安装消费者均通过新增中文链接目录场景，Linux安装器既有回归另9/9通过；短目录名补充修复另在Windows真实8.3临时目录和Linux分别完成完整消费者验证。程序/浏览器代码未改变，本轮完整三平台门禁由后续Actions实跑核对。本轮验证输出独立保存在`.harness-local/validation/ci-all-green-20261108/`，包含GitHub运行/任务/检查注释、两种路径别名RED和完整消费者结果；后续提交的三平台结果以对应Actions实际记录和终端summary为准，不以本地通过代替。既有`core/context.ts`及`cli/help.ts`证据警告保留，用户技能和任务历史未改写。

## 主干CI修复：安装器入口与安装包帮助（2026-11-08）

检查`main`提交`391f54b`的[GitHub运行42394263217](https://github.com/LChJo/HarnessL3/actions/runs/42394263217)公开检查注释：三平台程序测试均零失败，最后的`package-smoke`失败。Windows/Linux仍断言旧的`task select <task-id>`帮助，实际契约已允许`task select [<task-id>]`；macOS在解析安装器stdout时得到空内容。本轮落实既定D05/D06/D09/D14、FR12及TC22/26，不改变基准0.34或产品契约。

Windows真实安装消费者先复现帮助断言失败。另用中文/空格的目录链接调用独立安装器，稳定复现进程退出0却没有JSON或安装结果：原入口比较`process.argv[1]`与模块真实路径，链接别名不相等时跳过执行；macOS临时目录也可能经`/var`与`/private/var`表达同一位置。现使用正式最低版本Node24.12.0支持的`import.meta.main`判断直接执行，模块导入不触发安装；帮助断言对齐已有可选任务ID契约。新增回归检查链接入口的JSON、两宿主五文件原字节、重复安装及非法参数失败；不改变目标链接检查、用户文件备份或复制范围。相关新增源码证据固定LF以保持跨平台指纹。

Windows与WSL2原生Linux / Node24.12.0安装器回归各9/9通过；Windows CLI/Web构建及完整`npm test`共311项：307通过、4项平台跳过、零失败。Windows/Linux完整安装消费者均通过，覆盖npm bin、21方法、两宿主技能、任务/归档往返、精确登录链接和2项离线资源；LF规范化后的最终Windows包另复跑通过。此次未重跑完整Linux程序矩阵或浏览器交互，不借用旧结果扩大范围。

证据独立保存在`.harness-local/validation/ci-latest-20261108/`，包括公开Actions检查摘录、两个RED、回归、构建及安装输出；本机历史和用户技能不作测试数据。模型维护既有Agent入口/隔离验证实体及证据，身份和拓扑保留；既有`core/context.ts`与`cli/help.ts`证据哈希不匹配未借本轮刷新。未运行原生macOS或推送后GitHub三平台复跑，未提交/推送、发布或更新本机全局安装。

## 主干CI修复：路径规范化与目录事件（2026-11-08）

检查`main`提交`1f1d011`的[GitHub运行42388180203](https://github.com/LChJo/HarnessL3/actions/runs/42388180203)：三平台构建成功，Windows/macOS在安装器回归的附件状态断言失败，Linux在TC08链接证据修复后仍为pending；浏览和安装步骤因此跳过。本轮落实既定D06/D08、FR09/12和TC07/08/26，不改变v0.34目标或验收契约。

安装器将目标根目录解析为真实路径，原测试用输入路径查找返回文件，遇到链接或系统路径规范化时得到undefined。现按稳定的`relativePath`查找，再核对安装器返回的规范化绝对路径；新增链接技能根场景，继续检查自定义正文原字节备份和其它用户文件保留。安装器行为未改。Windows临时目录链接和新增回归均已先复现同一错误。

Linux原生文件监听会以链接目录名报告目标变动。原实现同时留下`ignored/alias`目录及其引用文件的pending，单文件proof只能清除文件。现将目录通知映射到实际受影响的引用文件，仍推进代次和核对模型；不增加不可由单文件声明清除的目录范围。新增同目录双证据回归，确认核验一份文件后另一份仍pending。Linux原有TC08及新增回归均先失败，修复后Windows/Linux四项针对性检查各4/4通过。

Windows/Node24.12.0完成CLI/Web构建、完整`npm test`共307项：303通过、4项平台跳过、零失败；Edge157的三组浏览检查和真实消费者安装冒烟通过。Linux/WSL2、Node24.12.0完成同样构建及307项测试：304通过、3项平台跳过、零失败；Chromium156的三组浏览检查和真实消费者安装冒烟通过。两项新增测试作为模型依据固定为LF；与Linux副本的换行差异单独核对，统一后四项针对性检查再次通过，核心源码原字节一致。

本轮证据在`.harness-local/validation/ci-main-20261108-824251e8/`，包括已观察GitHub检查注释摘录、RED/GREEN、完整测试及浏览/安装报告；既有默认报告、截图及候选包已先另存。本次模型检查为21对象/28关系、38条依据，维护同步说明而保留身份与拓扑；阶段声明只核验本任务改动，其余既有pending保留。本轮未运行macOS增量或推送后GitHub三平台复跑，未暂存/commit/push、发布或更新本机全局CLI/用户技能；原任务历史不回写。

完整验证结束后，当前worktree另有`core/context.ts`、`core/contract.ts`并发改动，未包含在上述结果中，本任务保留且不改写。首次收尾声明因此返回`SYNC_RACE`，未冒报同步完成；后续按最新版本仅处理本任务范围，证据与未解决状态分别留存。

## 未提交审查修复：引用路径与输出帮助（2026-11-07）

按用户授权修复上轮审查的四项问题，落实既定D08/D15、FR09/12及TC07/08/27，不改变当前v0.34的产品范围。显式引用在`.harness`等目录分流前处理，未被引用的模型/技能/输出保留原规则；观测索引同时记录声明路径及边界检查后的真实目标，目标暂缺时保留最后安全目标用于观测重建。修改和字节回退推进代次，旧proof被拒绝，来源manifest不扩展。核验范围及pending清理统一使用真实路径和平台大小写语义，经过另一条工作区内链接也不能绕过异常证据；范围解析期间的新变更仍拒绝提交。`web open --help`移除旧单行链接指引，遵循运行时skill在上下文和必要技能正文返回后的进度输出卡片约定。

三个运行缺口均先以真实临时Git/独立数据根回归复现失败，再修复通过；另补链接目标目录删除/重建及其它链接入口的范围检查，共新增5项回归。Windows / Node24.12.0实际完成CLI/Web构建及完整正式程序260项：256通过、4项平台跳过、无失败；跳过为两项POSIX SIGINT、POSIX大小写独立文件和非法UTF-8文件名，不借用旧平台结果。9 Schema/15正例/32预期拒绝反例通过，当前模型21对象/28关系/35证据无诊断。保留对象/证据身份、关系及历史；本次范围外73个已有变更文件的哈希不变。

证据独立保存在`.harness-local/validation/repair-f45c4a57-d2aa-404e-bd85-669564abe904/`，包含三个RED、针对性GREEN、完整`formal.log`/`formal.xml`及构建结果，未覆盖原验证产物。本轮未重跑Linux/macOS、浏览器或完整真实宿主验收，未更新全局CLI/常驻服务、未发布或暂存/commit/push；修复在当前工作区。

## v0.34：技能引用与选择理由编码

原任务选择理由实际保存为`??HEAD…`，已复现Windows PowerShell默认ASCII原生管道在CLI收到前丢失中文；CLI的UTF-8解码无法恢复合法问号。入口、按需参考、使用说明及CLI帮助改为中文JSON优先明确的UTF-8文件，UTF-8字节stdin继续支持。网页对替代字符或明显问号模式给疑似损坏提示，可展开完整原文；节点、正式及旧格式详情共用规则，普通中文、提问与`??`/`?.`保持原样，不拒绝请求或猜写历史。

完整库中的跨方法目标实际存在，但仅选择单个方法时不会归档兄弟目录或根维护说明。现移除20份通用头中的根说明链接和11份related清单，25个方法/附件文件中的跨技能指引改为必要的自包含行为；保留同方法真实附件、MIT与来源。21项逐一捕获后本地链接全部落在自己的归档中，库导航另去掉2个未随库提供的原型文档链接；用户自有related能力仍兼容，不扩张自动选择/归档。当前模型维护既有CLI/Web/入口/技能对象，新增4条源码/验证依据，21对象/28关系/35证据无诊断。

Windows / Node24.12.0：49项相关程序检查通过，另新增导航回归1项通过，共50项、无跳过或失败；并非重跑全量正式矩阵。涵盖UTF-8文件/BOM/中文路径及字节stdin选择后重启恢复、用户related兼容、单方法归档、自定义入口备份和历史投影。CLI/Web构建、9 Schema/15正例/32预期拒绝及运行时skill格式检查通过。Edge156实跑1440×1000和390×844详情、原文展开、真实归档预览及节点提示，方案/批次不变，无页面错误；本机截图原任务也已只读复验，未发选择/读取写请求。证据为`.harness-local/validation/skill-content-v034.json`、`skill-content-v034-tests.xml`、`skill-content-browser.json`及`skill-content-*.png`。

本机按用户本次要求定向清理活动junction所指技能实体的25个方法/附件和2个库导航文件；其它自定义内容及原README附加内容保留，旧字节先备份。已同步随包模板和两宿主入口（各2更新/3不变），网页2资产及index热更新，CLI帮助只替换编码提示；旧网页资产保留，后台instanceId/startedAt不变。未重启服务或替换核心服务代码，v0.33新核心机制仍以候选包为准；旧任务正文和理由仍是原始档案，当前技能修复不反写历史。

新候选独立保存在`.harness-local/artifacts/skill-content-20261107/harnessl3-0.1.0.tgz`，345071字节/140文件；全新隔离消费者安装/重装、21方法、归档往返、入口skill和2个离线资产通过，原v0.33候选保留。SHA512为`Hzk6WjLxXU/JJryxz0oXLWbBlT/QIYW7/6qd9v5naIp/ZKojqQCZMuO1/odR/ZHVLY4cQItDkHFsPfv+0daTYA==`。本轮未重跑Linux/macOS、完整宿主语义验收或全局CLI核心升级，未暂存/commit/push或发布。

## v0.33：文档留存与上下文闭环

审查已复现两个缺口：成功模型加载的证据警告未进入同步状态；显式引用的忽略文件变化未被即时观测。现保留带evidenceId的changed/missing/unreadable诊断，命中异常的proof路径/实体范围返回SYNC_UNRESOLVED；无关局部核验可保存，未解决范围仍pending，未引用记录不阻塞当前工作。显式本地引用在Git忽略/项目排除之外仍观测并推进代次，字节回退不能复用旧proof；来源manifest/策略不扩展，普通未引用技能及输出仍按原排除规则处理。

新增references核心模块批量只读检查本地document证据的Git归属。已跟踪文件不受ignore误报，未跟踪/被忽略/无法核查只提示，不强制先暂存或提交。入口及14项普通方法补充相应文档维护衔接，规格/任务Markdown/决策/研究/交接沿用项目权威；移动修复当前引用、保留身份，删除/替代清理当前引用而保留历史。quick在需核查长期关联时退出，CONTEXT附件不再无条件创建第二份权威。用户技能库和历史未被批量覆盖或迁移。

Windows / Node24.12.0：正式程序248项，244通过、4项明确平台跳过；另有新增CLI端到端和Windows大小写引用各1项通过，共246通过/4跳过。覆盖证据变更/缺失/不可读、移动修复、历史不变、无关局部proof、同文件孤立证据、忽略/排除引用、字节回退、Git索引原字节不变及未知Git降级。新增测试中的路径参数及重放字段预期已按真实接口修正，最终回归通过；未改产品错误契约或放宽证据检查。CLI/Web构建、9 Schema/15正例/32预期拒绝反例、运行时skill格式、21方法目录与255个本地链接核对通过；项目模型为21对象/28关系、31条证据无诊断，34个模型/依据文件的工作区与Git清洁转换字节一致。

候选包344280字节/140文件，全新隔离消费者的bin、安装/重装、21方法、归档往返、登录链接和2个离线Web资产通过；SHA512为`9M/h9ak5vUoraDWiR6TFASJ5khRLGbsPqowB6FZpVmtT9GDz+a+T9AEalT+tOXFqh7MbaTQKTzFahc84Q6CFSw==`。既有包已先保留，新包与验证结果分别保存在`.harness-local/artifacts/harnessl3-0.1.0.tgz`及`.harness-local/validation/document-lifecycle-v033.json`，完整正式程序报告另存同名前缀XML。既有31个受保护产品文件（包括先前未提交的Web/服务变更）原字节不变。本轮未重跑Linux/macOS或宣称完整宿主语义验收，未提交/发布、未替换全局CLI或重启共享服务；已有用户库按不覆盖约定保留。

## v0.32：恢复上下文返回后的提示

按用户最新要求撤回v0.31的完成后发送约束：实际上下文和必要技能正文返回当前agent后，取得真实链接，在进度消息中展示一次“查看HarnessL3的输出”卡片，再继续用户工作，最终答复不重复。引用块、加粗标题、空白引用行和箭头链接保持原样。运行时skill及两份参考、AGENTS、当前基准/D15、FR12/15、TC27和使用/架构/Web/CLI规格同步；模型仅更新Agent入口对象的时机说明。

本次入口的两次联合选择均因并行源码变化返回SOURCE_CHANGED，未产生有效交接或卡片；按运行时skill回退普通执行，不继续创建任务或伪报接入。Windows运行时skill格式校验通过，原安装器已同步本机Codex/Claude Code各5文件（各3更新/2不变），旧文件已备份；本轮核对124个本地Markdown链接。模型可解析为20对象/27关系，本轮更新的基准/skill证据匹配；core/model.ts、core/context.ts、core/freshness.ts和docs/spec/model-context.md四条证据因并行变化告警，属本任务范围之外，未替其它工作刷新或宣称全项目同步。提示/文档调整不新增文案镜像测试；证据保存在`.harness-local/validation/output-card-v032.json`。其它TUI/Claude Code真实行为及三平台呈现未验证。

## v0.31：完成后展示输出卡片（历史，时机已由v0.32替代）

提示来源为`agent-skills/harnessl3/SKILL.md`及运行参考/项目接入参考，项目AGENTS和规格重复约束；链接由现有agent调用`web open --no-open`取得后在宿主中输出。CLI提供真实URL及单个JSON封套，不渲染这张卡片。按用户要求，入口取得上下文和必要技能后继续工作，完成用户工作及必要核验后才在最终答复末尾展示一次，文案改为“查看HarnessL3的输出”。采用Markdown引用块、加粗标题、空白引用行及箭头链接，不包代码围栏或附裸网址；收尾时再取新链接，避免长任务提前生成登录码。空选择遵守同一时机，上下文返回或task close不冒充用户工作完成。

运行时skill、两份按需参考、当前基准/D15、AGENTS、使用说明、FR12/15、TC27及架构/Web/CLI规格同步；历史版本记录和任务回执保留。模型只更新Agent入口对象的提示义务，不改变关系或历史。Windows实跑skill-creator格式校验和7项既有安装程序检查全部通过；原有安装器已更新本机Codex/Claude Code运行时skill，每宿主3文件更新、2文件不变，旧字节分别备份到技能扫描根以外。不重装CLI或重启服务。本轮当前agent按用户要求把卡片留到最终答复；其它TUI渲染/点击、Claude Code真实宿主行为及三平台呈现仍待独立验证，不以文件校验代替TC27宿主验收。

## v0.30：精简任务创建与关闭标签

按用户要求，任务输入卡片与历史栏移除新建入口，空白工作区移除创建表单，相关前端创建/重试分支一并清除；标题、任务下拉与历史列表不显示“已关闭”。任务仍由现有agent通过CLI建立，网页现有任务的显式正文/技能选择与历史只读规则不变。旧关闭记录、服务状态与用户档案未改写。手动选择浏览门禁改用CLI预建的隔离任务，不再依赖网页创建。

Windows/Node24.12.0构建通过；Edge156在原关闭任务、任务下拉、历史列表/固定历史与空白工作区实际核对上述入口/标签均已移除，浏览前后原任务深比较不变，无写请求和页面错误。原任务正文叶子、输出连线及重复链接仍通过。截图已检查，证据为`.harness-local/validation/task-ui-browser.json`及`task-ui-*.png`。50个CLI/core/service构建文件与改动前原字节一致，仅更新本机网页资源及随包规格README，后台instanceId/startedAt保持不变。

既有手动选择浏览门禁已在隔离夹具中通过：两个任务由真实CLI建立，网页联合选择目录/两项正文/三个带理由技能，后续已知内容复用、真实提交后丢响应的同ID重试、三批不重复及显式空选均保持；无页面错误。证据为`task-ui-manual.json`。

新候选独立保存在`.harness-local/artifacts/task-ui-20261107/harnessl3-0.1.0.tgz`，337639字节/138文件；本机137文件原字节匹配，bin仅npm首行换行修正，两宿主10个入口文件一致，旧网页资产保留供已打开页面使用。SHA512为`fgBxOuMC1/pLzJF39Noiw14pjdP0hLRjN5tCgjU6ORIZNxsQtMNXCULM5eK9k5+MIL1BE9nkJvCyCsWKJ8H6eA==`；证据为`task-ui-package.json`、`task-ui-global-install.json`及`task-ui-hot-update.json`。本次未重启服务、未新验三平台或发布npm。

## v0.29：父对象正文命中与重复访问链接

原任务`fd21da4a-bcf3-4504-a215-583f743eedbc`实际只返回HarnessL3父对象自身的一项正文，并没有返回9个子对象。原布局展开后只有未命中聚合叶子，正文的绿色输出路径丢失。现为实际已返回且含子对象的父对象生成指向原实体的正文叶子，详情使用同一归档正文，不重复计数、点亮未读子对象或改写历史。仅后代命中的聚合祖先不生成正文叶子，收起后仍保留命中路径。

重复点击原URL时，前端原先再次兑换已消费登录码，即使cookie仍有效也返回401。服务现优先复用合法同源的有效浏览会话，不轮换cookie或延长12小时期限；新码仍被消费，无有效会话仍要求未过期/未消费码。Web将401显示为重新登录及重新生成入口的恢复状态，清除地址栏凭证时保留原目标，不再显示服务不可用。服务仍按用户数据根常驻，无空闲超时；5分钟一次性码和12小时会话均非进程寿命。

Windows/Node24.12.0实际验证：两个新增断言先分别以“没有命中叶子”和“401而非200”失败；修复后投影、Web服务、初始化及首次入口共16项通过，正式构建通过。Edge156实跑父对象叶子/原文/输出路径、重复原链接两次200、cookie及到期时间不变、刷新、匿名401准确提示、目标保留、新码恢复与任务前后深比较不变；另有3个既有浏览门禁及各10000未命中上下文/技能的合成投影通过，9/6个画布节点和50行分页边界保持。证据：`hit-session-browser.json`、`hit-session-existing-browser-gates.json`、`hit-session-large-nodes-browser.json`及同目录截图。

候选包337800字节/138文件，安装消费者往返、21方法、两宿主入口及离线资源通过。本机全局安装137文件原字节一致，bin仅npm首行换行修正，两宿主10个入口文件与包一致；SHA512为`/qQOdIxIVtFLq8XCQ4GmC3c5XGeoM/LmEoGy2bHbXxDzDQC9ccP7+mRcVAFsAh/yoW8krOSunHlPgqG17uDluA==`。已安装版本在上述原任务实跑同样通过，9个未读子对象仍聚合、精确正文原字节与历史记录不变，重复原链接均200，页面错误0且仅本机资源；证据为`hit-session-global-install.json`、`hit-session-actual.json`及截图。

更新服务时正常排空后停止并重启；首次启动触发CLI就绪期限BUSY，首次浏览读取也超过脚本默认30秒。确认原启动进程随后就绪再复验通过，没有强杀进程或清理用户档案。冷启动恢复迟缓未在本轮修复，不将暖态复验视为冷启动性能通过。本轮未发布npm，未新跑macOS/Linux或完整真实宿主入口验收。

## v0.28：命中节点与独立目录页

用户反馈展开后未命中节点过多。正式画布保留初始五类，各层只布局命中及其祖先，未命中兄弟合并为一个“…”；技能Hub只展示含已选技能的文件夹及已选成员，其余文件夹/成员采用相同入口。父层计数保留完整范围与已选数，未命中入口不点亮；布局只计算可见前沿并复用高度/技能投影，不复制未选文件引用用于画布。

DirectoryPage在独立URL页面中展示完整分支后代或技能目录，支持搜索、命中筛选和每页50项。刷新、浏览器前进/后退、返回相机、手机布局及详情定位可用；正文/目录/技能仍需显式候选和原批量提交，未选技能没有归档预览权限。当前目录变化在列表更新，历史继续使用当时模型/catalog和所选group/ID/字节，不补当前缺失内容。

Windows/Node24.12.0实际验证：4个初始投影场景因铺开未命中节点或缺少聚合入口失败，实现后连同显式空选共5项通过；正式构建、3个既有浏览门禁（手动选择/幂等重试、历史/手机/离线、技能目录生命周期）及首屏延迟回归通过。合成渲染负载在独立本机服务响应上注入各10000个未命中上下文/技能，展开区域分别9和6个节点，列表最多50行；搜索、分页、文件夹范围、刷新链接、前进/后退、相机、未选归档拒读和手机布局通过，原任务前后深比较不变。该最终合成首屏就绪样本2419ms含认证和网络响应处理，不是大仓库后端基准或SLA；截图已检查。证据为`.harness-local/validation/matched-nodes-browser.json`及同名前缀截图，既有门禁为`browser-win32.json`，首屏回归为`web-loading-browser.json`。

候选包337028字节/138文件，21方法及安装后上下文往返/离线资源验证通过；本机全局安装138文件中137原字节一致，bin仅npm首行换行修正，两宿主10个入口文件匹配且未重写。SHA512为`8Cu0ImmBR3EvF1B5+E3BcB5RgiezeAONLjdmXRQKStwupdu98SicYQMZBf5P8MTZOeLyCxX9+xQaQ8PET6sD4Q==`。17份改动Markdown的157个本地链接、26条证据哈希及模型20对象/27关系核对通过，拓扑未新增；本次未发布npm或新跑macOS/Linux增量验收。

实际已安装版本另用本机原Git建议任务（4项正文）只读复验：展开对象/核心层及技能文件夹，非类别实体节点均为真实命中，未命中入口可打开完整列表；脑图/列表/C4截图已检查，任务前后深比较不变，页面错误为0且只请求本机资源。3次暖`/view`为472/430/421ms，浏览器登录至任务就绪1752ms；只记录本机样本，不与另一个任务的旧基准作比较。证据为`matched-nodes-actual.json`及其截图，本机包字节核对为`matched-nodes-global-install.json`。

提交前核查发现本机`core.autocrlf=true`使24条当前证据的工作区原字节与Git暂存字节不同。当前仓库新增`.gitattributes`，仅将`.harness`和26个证据引用的项目文本固定为LF；先规范实际工作区字节再重新计算当前指纹，不使用Git blob替换已观察历史，也不改任务归档或用户技能库。26条证据现同时匹配工作区与暂存区，53个构建输出文件前后原字节一致；初始化/首次接入/投影12项回归、构建及暂存差异检查通过。基准正文同时对齐已确认v0.28的命中投影与列表交互，无新增产品决策或模型拓扑。

## v0.27：CLI上下文的Git提交范围

实际已安装CLI的start/prompt原先只给筛选规则，未提C4提交Git；D06的边界仅存在文档。现将模型目录（.c4/.likec4、specification/views）、项目配置、证据、别名与相关源码一并版本管理的建议加入返回规则和运行时skill。项目文档及仓库内真实技能/附件/许可证按归属纳入；本机登记、journal/历史/快照/归档技能、SQLite/缓存/布局、日志、机器配置及凭证排除但保留，不复制全局库或外部链接实体。提交建议不授权暂存/commit/push；封套、技能选择及旧幂等回执不改。

Windows/Node24.12.0实际验证：新增文件范围断言先因缺少`.harness/model/`失败，修改后通过；context、agent-skills、cli-help共38项及task-cli的文本/JSON/重启/隔离4项全部通过，正式构建通过。17份改动Markdown的156个真实本地链接和23条证据哈希核对通过。隔离消费者安装、21方法、上下文/技能往返、宿主skill重复安装及离线资源验证通过；本机全局安装138文件中137原字节一致，bin仅npm首行换行修正，两宿主共10文件匹配。实际已安装CLI在独立临时Git仓库的start/prompt均返回新规则，前后HEAD、工作区状态及暂存清单一致，证据在`.harness-local/validation/context-git-installed-cli.json`与`context-git-global-install.json`。候选包332868字节，SHA512为`WZs1sM/q/37bRt221sqmQCVzUg3FRjMi4Axph+H2CNcW73T04kttwt3AGWBb1lSEKO/pIsaNjby9rEgD2TZxbw==`；未发布npm，未新跑三平台或真实宿主全量入口验收。

## v0.26：任务入口加载与单行文字链接

真实本机已运行服务的同一历史任务`/view`实测15443ms，项目/工作区/任务列表分别59/243/292ms。定位到MigrationService.has为每次格式判断新建只读Archive，重复读取整个journal及全部快照/技能引用。现复用所属Runtime已加载的日志进行格式判断，所请求任务的归档校验仍保留；显式迁移检查保持独立只读路径。

前端原SSE reset在首个view未返回时取消它并重发，等待期间画出零命中和空任务。现同目标在途请求合并、完成后补取，切换目标仍取消旧请求并拒收旧结果；首屏数据未到只显示加载状态，首次相机定位在绘制前完成。运行时skill/参考/AGENTS及规格统一为实际上下文及必要方法正文返回后，仅输出单独一行“查看可视化过程”文字超链，不附使用或选择说明。

用户进一步要求清除正式产品中的注释性描述。主页去除CONTEXT/同一画布标签、泛化宣传标题、展开指导、来源/执行边界说明、计数解释、输入输出说明与手势说明；技能、结构、历史及旧格式详情去除固定注释，改为简短的实际状态与字段。保留任务名称、领域简述、选择理由、必要连接/加载/错误状态、原文及用户明确请求的诊断；不改动历史归档字节。AGENTS及Web/产品规格同步此交付约定。

Windows/Node24.12.0/Edge156.0.4314.58：后端和浏览器两条回归均实际RED→GREEN。程序相关回归50/50通过，包括归档损坏仍失败、迁移/GC、上下文与skill复制；帮助检查另3/3通过。浏览器注入首屏延迟跨过SSE reset时保持1个在途请求、0取消，输入/输出隐藏而加载提示可见，返回后2项正文、五类闭合和Hub闭合，0页面异常。证据在`.harness-local/validation/web-loading-{red,regression}.txt`、`web-loading-browser-{red,green}.txt`、`web-loading-browser.json`和`web-loading-fixed.png`。

清理文案后的完整三组浏览门禁通过：桌面/手机触摸/离线、历史与跨工作区隔离、手工选择/丢响应重试、技能目录生命周期；0页面异常。测试从旧说明文案定位改为连接状态/更新标记及当前操作名，未改产品行为以迁就测试。3个提交到绘制样本为928/855/887ms，P50/P95为887/928ms；只是本机三个样本，不宣称SLA。报告`.harness-local/validation/browser-win32.json`。随后移除结构视图的模型说明段落，以最终安装页面与结构弹窗补做视觉核对，截图为`web-loading-actual.png`与`web-loading-actual-structure.png`。

最终包完成全新中文/空格消费者安装、真实npm bin、21方法、两宿主skill复制/重复不改写、任务/归档正文/关闭及2离线资产检查。正常停服后更新本机全局CLI；138包文件中137原字节一致，bin仅npm首行CRLF→LF修正，两宿主10文件一致。SHA-512为`4scBGCOxeZNOSyj2xMlsIHEsDsK/LB4u/aEVlzrD7+vFtv+5b1vP7M2XhMcHUFtcM1PSDNGg0+6i6/O/OAFDXA==`，报告`web-loading-global-install.json`及`.harness-local/artifacts/package-smoke-win32.json`。更新前包和报告保存在`.harness-local/artifacts/before-web-loading-20261107-102825/`。

本机原任务复测：同一`/view`的三个热读取为482/424/396ms，浏览器登录到正确任务就绪871ms，任务原归档逐字段不变、0页面异常、仅本地资源。报告`.harness-local/validation/web-loading-actual.json`。前一次重启曾因历史恢复超过CLI就绪等待而返回BUSY，后台完成后只读重试成功；最终包此次重启未重试。这些结果证明本次已运行服务下的任务打开切片，不覆盖所有冷启动或大规模历史性能。

本次未运行新的macOS/Linux或Claude Code宿主行为，不能借旧三平台结果扩大TC21/27的通过范围；未推送或发布npm。

## v0.25：当前agent建模、结构完善与生命周期说明

调查确认旧init仅创建4份模板/配置并登记，不调用大模型；上一阶段实际模型只有1对象、0关系、0子层，未完成语义建模，不能用当时机械成功证明项目初始化完整。当前CLI增加initialization结果：scaffold-ready、not-assessed、实际对象/关系/视图数量及model-project/review-project-model动作，由当前agent继续真实阅读和直接写模型。主skill及接入参考要求阅读→建模→校验进度、覆盖核查及缺口披露，不引入另一个模型、agent启动或语义生成脚本；机械存储/解析/索引保留。

当前agent依据实际入口、核心资源装配、文件模块及正式/原型边界，直接编写`.harness/model/main.c4`、`02-relations.c4`和`03-views.c4`，保留原app UUID，补为20对象、27条静态依赖/指导/验证关系、3结构视图及23份来源证据。模型解析实际有效；覆盖正式主模块与关键依赖，不声称逐函数或全项目语义完整。证据指纹仅核对所引用文件，不替代语义审查，旧任务/历史不改写为新结构。

可视化提示从每组命令前改为实际上下文返回且必要skill正文读取之后，只显示harnessl3提示与“查看可视化过程”Markdown链接，不另附裸网址或常规有效期文案。当前会话已在实际读取上下文及所选方法正文/交接之后显示链接；安装文件文本核对不能替代其它宿主自动遵守的验收。

服务调查确认：默认用户数据根跨项目/任务复用常驻单实例，无空闲退出时限；显式数据根隔离继续有效。网页一次登录码5分钟/一次性、成功浏览会话12小时一直是访问凭证期限，非服务寿命。serve结果新增startedAt/scope/lifetime，web open分别返回service和login；使用已消费/过期码的错误也明确不表示后台退出。未放宽认证或改为固定端口。

本机Windows/Node24.12.0的两个新增接口切片分别实际RED→GREEN：init语义后续动作、服务/登录期限分离；随后手工文件型模型保留与真实拓扑数量切片通过，3/3。证据在`.harness-local/validation/agent-init-red-20261107.xml`、`service-lifetime-red-20261107.xml`及`agent-authored-model-green-20261107.xml`。相关回归49/49、CLI/Web构建、skill校验、15份变动Markdown的146个本地链接和diff检查通过；报告`agent-init-regression-20261107.xml`。新平台/宿主范围不沿用旧证据。

全新中文/空格消费者安装、真实npm bin、两宿主各5文件及重装不重写、21方法、任务/交接/归档正文/关闭和2个离线资产通过；新增scaffold语义后续动作及service/login结果也通过。用户此前的本机更新授权沿用，正常停旧服务后更新全局CLI和两宿主skill；138包文件中137原字节匹配，bin仅npm首行换行修正，两宿主10文件均匹配。包SHA-512为`Q/8Vt9xiAHW1nl6u+b2Tm8teYhLY6glFaudpHfesoXqZ0Dv1NSyIEtGmEpMp/Ty/JuSEfLYo8Yk+WKqxzmX4Yw==`；报告`agent-init-global-install-20261107.json`与`package-smoke-win32.json`。已安装CLI实际返回当前模型20对象/27关系/3视图和review-project-model，仍不伪报机器评估了语义。

当前agent按新版本任务实际取得12项模型正文、2项目录、0读取错误后再提示格式化链接。Edge156.0.4314.58实跑对象逐层展开、3视图切换及核心图14节点/20边，0页面异常、0浏览触发的读取；23份证据指纹全部匹配。视图采用既有紧凑节点样式以避免长局部说明撑大C4布局，旧模型任务仍保留当时结构，新版本另建档。首个浏览脚本使用显示文本“结构”定位失败，按实际无障碍名“项目结构”修正后通过，不把脚本定位问题记为产品失败。证据`agent-init-actual-web-20261107.json`与`agent-init-structure-*.png`；覆盖正式主要模块/关键依赖，不作逐函数或全项目语义完成声明。没有运行本次macOS/Linux或Claude Code自动发现/交互，TC27不标完整passed；未提交、推送或发布npm。

## v0.24：首次接入询问与调用前可视化链接

用户反馈未登记只报错退出。当前CLI在无显式目标且cwd为未登记Git worktree时，以`TARGET_REQUIRED.details.onboarding`返回实际根路径、初始化/登记命令、需确认和拒绝回退指引；不自动写入工作区。无Git目录或显式目标不全/冲突不产生首次接入建议。`web open --no-open`返回现有短时一次性浏览登录链接及`opened:false`，不启动浏览器；显式task失败不降级成无目标链接，认证与读取计量保持。

主skill及接入/运行参考要求使用agent通用询问窗口，展示路径与影响，同意后接入并恢复任务，拒绝/取消后本任务普通执行且不再询问；已有授权复用，无回复不算同意。首次CLI调用前说明使用harnessl3和正在获取地址，取得真实链接后每组任务命令前展示名称与链接；Web失败不阻断可用CLI。D15/FR02/12/15、TC27、基准和AGENTS已同步；无新增Hook、agent启动、宿主或自动Git生命周期。

本机Windows/Node24.12.0的隔离行为测试先出现3项实际RED（缺接入指引两项、--no-open未知参数一项），修复后4/4通过，涵盖未同意不写入、显式初始化后恢复任务、已有配置保留、错误目标及可登录/精确task链接，浏览不续期。证据：`.harness-local/validation/first-use-red-20261107.txt`与`first-use-green-20261107.xml`。这些程序调用不模拟用户的真实拒绝流程；拒绝/取消及Claude Code宿主行为仍需独立实跑，不能借旧三平台CI或skill文字核对宣称TC27完整通过。

本次真实Codux/Codex会话通过通用询问窗口收到用户同意；在`I:/AI/HarnessL3`当前main完成init（4份缺失文件、首次默认技能库）及模型校验，执行前在agent输出流展示实际后台Web链接。首个task start连接中断后先查询得到任务列表为空，再用原requestId重试，建档及一次显式空选择成功；未盲目换ID重复建档。当前项目仅有人工维护的项目边界模型，内部模块未建模，保持needs-review；本次局部同步不证明全项目已核验。

相关Windows回归46/46通过；帮助增加--no-open发现性断言后另3/3通过，轮次不合并。CLI/Web构建、skill-creator校验、14份变动Markdown的137个本地链接及git diff --check通过。最新包的全新中文/空格消费者安装、真实npm bin、两宿主各5份skill及重复复制、21项Hub方法、init/start/select/handoff/read/close和2个离线资源均通过；新增后台初始链接和精确task链接也通过。包报告`.harness-local/artifacts/package-smoke-win32.json`，相关回归报告`first-use-regression-20261107.xml`。

实际任务链接在本机Edge156.0.4314.58中打开后，任务标题与归档一致、URL定位同一task、0页面异常；证据为`.harness-local/validation/first-use-actual-web-20261107.json`及PNG。默认Playwright Chromium未安装，改用已有Edge；首个Edge脚本的中文经PowerShell stdin变成问号而超时，改为从归档取预期标题后验证通过，不记为产品浏览失败或三平台结果。

用户另外明确同意将此修复包更新本机全局CLI及两宿主skill。更新前正常停服，安装包为`.harness-local/artifacts/harnessl3-0.1.0.tgz`；138包文件中137原字节相同，bin仅首行CRLF→LF符合npm修正，两个宿主共10份skill与包字节一致，旧skill已按安装器规则备份。已安装CLI支持--no-open并定位原任务，模型校验及归档handoff通过；全局安装证据在`first-use-global-install-20261107.json`及`first-use-installed-skills-20261107.json`。安装包SHA-512为`lmHcpvu/nz2kjV5Lx0iC1sIrOoQWXdvyxWYDF0iPOW3fPCpm3RuX0BRCqnrxBFxmFmXTtgcrkHXPJ8N3vH5ZpA==`。未推送或发布npm；真实拒绝/取消、Claude Code加载/询问及新macOS/Linux增量未运行，TC27不标完整passed。

## v0.23：GitHub真实本机安装与更新

本轮按[安装指南](../../INSTALL.md)在Windows/Node24.12.0/npm11.6.2/Git2.51.0执行真实全局安装。旧指南的审阅分支已删除，原样HTTPS浅clone退出128；核实GitHub主干内容后修正安装来源。首次安装取得`b0b8415`；按用户要求精简面向使用者的文案后，从GitHub下载`804d152`的INSTALL原文，再执行其完整PowerShell代码块完成更新。下载内容的Git blob与来源提交一致，未以本地开发目录或预先构建包替代。

- 两次流程均实际完成独立HTTPS克隆、`npm ci`、CLI/Web构建、打包、真实npm全局安装和两宿主skill复制。命令位于默认全局prefix，已在PATH，`harnessl3 --version`返回`0.1.0`；帮助给出的Schema路径属于已安装包。
- 最终包138文件，安装目录为实体而非临时源码链接。137文件SHA-256与包内原字节一致；唯一差异为`bin/harnessl3.mjs`的shebang首行CRLF→LF，563→562字节，已核对本机npm的`bin-links/lib/fix-bin.js`及严格首行变换，其余字节一致。没有用全文件换行归一化掩盖差异。
- Codex的`~/.agents/skills/harnessl3`及Claude Code的`~/.claude/skills/harnessl3`各5文件与安装包字节一致。更新时仅变动的安装参考文件被替换并按原规则备份；再运行复制程序，两宿主及全部10文件均为`unchanged`。
- 用全局`harnessl3.cmd`在本次独立克隆及其旁侧独立数据根执行init、模型校验、task start/select/handoff/read、history list及task close：目录实际21方法，读取1个上下文，选择`development/quick`，归档正文SHA与原引用一致。8个业务调用通过，自有服务已正常停止；当前用户项目未初始化，真实机器技能库和原85条任务未用于测试。
- 同一安装的Web入口及2个本地JS/CSS资产HTTP均返回200；没有运行浏览器交互或启动Codex/Claude Code。文件复制及本次手动调用不证明真实宿主已加载或自动触发skill，TC27仍保持待验收。此次没有新增原生macOS/Linux结果；PowerShell语法与Git Bash的Bash语法检查通过。

skill复制回归7/7通过。完整脚本记录、来源/包摘要、10文件核对、逐命令响应和停服结果在本机忽略目录`.harness-local/validation/github-install-20261106-172532/`；未提交真实安装目录、机器数据或宿主备份。安装和使用文档已清除日期、候选状态、分支迁移及内部验收过程，这些事实仅在本工程记录留存。

## 普通方法引入阶段：quick

新增 [development/quick](../../skills/development/quick/SKILL.md)，用于简单询问及目标、位置、改法已明确的小范围代码或文档修改。L3 入口与技能筛选后直接完成，不额外创建过程记录、不安排测试或其它验证；已有入口记录和宿主日志保留。方法不改变 CLI 持久化、同步机制或宿主启动边界。当前库为7类21项方法，导航、当前分发说明及既有数量断言同步；引入阶段仅维护方法文件及引用，当时未运行测试、构建或安装包验证。当前真实21方法安装验证另见上方v0.23；下列20方法的包与三平台结果保留为此前实际证据。

## v0.22增量：全任务入口与路由去重

用户确认D15/FR15：安装运行时skill后所有任务先经L3组织上下文/筛选技能，参考本机harnesslite的1%门槛；问答、研究、规划、实施、审查、继续、交接等均覆盖，不因轻量/只读绕过。连续有效任务复用，空选择合法；已有父L3交接的subagent继承范围与选择，无可用交接的独立子任务单独建档。新增`references/subagent.md`，父任务关闭/重选限制为工作约定，CLI未实现专属权限隔离或父子字段。不增Hook/agent启动/自动worktree；入口恢复不递归，缺有效目标/能力真实报告。主skill、基准0.22、AGENTS、FR15与TC27已同步；真实Codex/Claude Code的触发和委派行为尚未运行，不能标TC27完整passed。

`routingPrompt`已去掉任务身份/目的/绑定/目录/catalog的内嵌副本，只保留规则并指向结构化返回；任务目的在档案中保留，旧幂等回执不重写。非JSON模式展示规则后不在数据中重复打印同一规则，JSON封套及字段保持。隔离单夹具实测提示2574→1043字节、序列化入口JSON（不含末尾换行）4363→2700字节；不外推数值SLA或模型效果。新增提示去重及文本去重均有实际RED；当前API支持的父交接读取/一次选择、独立子任务与父任务生命周期分开也有程序切片检查。本轮Windows回归47项全部通过，CLI编译、skill校验、9Schema/15示例/32拒绝反例及跨字段核对通过；17份改动Markdown的128个本地链接目标核查通过。最新包消费者137文件、20项Hub方法，两宿主各5文件（主入口+4参考）字节匹配且重复安装不重写；已安装CLI的去重入口、帮助定位、init/start/select/handoff/read/close及离线资源通过，证据为`.harness-local/artifacts/package-smoke-win32.json`。TC27完整宿主行为仍待验收，不借旧三平台CI背书。

## 后续增量：宿主运行时 skill（2026-11-06）

新增独立文件型 [harnessl3 skill](../../agent-skills/harnessl3/SKILL.md)，主入口负责何时调用、返回含义与后续使用，保留少量启动示例；安装更新、项目初始化、复杂运行细节放在按需参考中，v0.22另加子任务参考。首次[职责核对](CLI_SKILL_REVIEW.md)移出接口字段与参数教学时，主文件不含换行字符由3801降为1176（约69%，为该轮记录，不是当前长度/token/模型效果指标）。现有CLI的 `--help` 支持总览/组/具体命令，参数及必需项复用解析器，具体请求契约及示例路径指向当前安装包，未改变业务命令和JSON封套。包内显式[复制程序](../../scripts/install-agent-skills.mjs)由根目录[安装指南](../../INSTALL.md)在程序安装/更新后调用，复制整个skill及附件，默认目标为 Codex 的 `~/.agents/skills/harnessl3` 和 Claude Code 的 `~/.claude/skills/harnessl3`。原有 Hub 仍为7类20项方法；D01–D14的权威/接入边界不变，当前基准0.22另增D15。

该阶段仅有本机 Windows/Node24.12.0 的实际结果：初版6项复制测试通过，附件扩展后7项目录复制/重装/逐文件备份/嵌套链接预检/部分失败/参数校验测试通过；缺模块、继承属性参数、附件目录复制缺失的失败到修复通过均实际运行。skill-creator 校验、构建与包消费者安装通过。初轮附件包为133文件/每宿主3文件，帮助修补及运行参考后的上一阶段包为136文件，仍含原20项 Hub 方法；两宿主各4个文件（主入口与3份参考）字节匹配、重复复制不重写，已安装 CLI 的子命令帮助给出的请求Schema路径确认属于安装包，init/start/select/handoff/read/close 与离线资源检查通过。当前0.22最新包与回归另列于上方；测试始终只使用隔离前缀、数据根、仓库和宿主技能目录。

本轮帮助修补另有3项真实RED→GREEN；与CLI服务/任务/源码同步及技能复制合并回归18项全部通过，`build:cli`通过。9个Schema、15个示例、32个预期拒绝反例及跨字段检查、skill校验与文档本地链接核对通过。Windows PowerShell/Bash安装代码块语法此前已核对；Bash为 Git Bash 语法检查。本增量未在原生 macOS/Linux运行，未启动真实 Codex/Claude Code验证其加载或模型选择行为，不能借下文 `f8eb2a4` 的三平台结果替此增量背书。当前改动尚未提交/推送或发布，只有上传后的源码才可经 GitHub 安装取得新 skill。

## 已有实现

| 范围 | 当前行为 | 主要代码/检查 |
| --- | --- | --- |
| 工程与工作区 | Node24.12/TS ESM；多项目及已有worktree登记；UUID/common-dir身份、目标及数据根隔离；init/seed不覆盖 | core/workspace.ts、paths.ts；workspace、cli-service、service-recovery |
| 文本模型 | 真实LikeC41.60解析、稳定UUID、别名/证据及多视图；无效模型保留有版本标记的有效结构 | core/model.ts；model、context、web-service |
| 上下文/技能 | 多目录/精确正文/跨层、首次known保护、partial、一次联合技能选择及显式空集；归档文件按需读 | core/context.ts、skills.ts；context、skills、task-cli |
| 持久化/历史 | 文件journal/不可变归档、幂等回执、提交恢复、worker SQLite重建；60天包含边界、分页及批次恢复 | core/archive.ts、index*.ts；archive、index、context |
| 源码同步 | 原始字节/忽略规则/策略、watcher epoch及扫描、模型与来源两轴、局部proof/CAS及真实失败 | core/source.ts、freshness.ts；source、freshness、sync-cli |
| 只读日志 | 显式绑定两宿主已核验子集；结果匹配、检查点、轮转/缺口/未知；不保存聊天正文或执行日志命令 | core/observation.ts；observation、observation-replay、agent-cli |
| 正式Web | Slate统一脑图、五类/Hub文件夹、真实批量选择、项目/worktree、历史/C4、SSE、锚点/触摸/离线 | web/；verify-fixture、verify-manual、verify-directory |
| 维护与包 | legacy复制导入/dry-run/幂等/冲突；保守GC；此前本地tgz的20项技能及离线资源已验，当前seed新增quick为21项，包未重验 | core/maintenance.ts；maintenance、maintenance-cli、package-smoke |

调用顺序见[使用说明](../USAGE.md)。现有agent主动调用；CLI不启动agent、不执行技能、不管理Git worktree生命周期。当前本地候选版本0.1.0，未向npm发布。

源码/知识同步核对：正式模块与命令已对照架构、CLI及存储契约；本轮轮询、截断和字面量字段界限同步到[观测规格](../spec/observation-sync.md)。MGRP示例模型/证据及普通技能没有改动，原字节列入保护核验；本轮不对其外部业务源码作新的语义同步声明。

## 本轮实际结果

测试使用外部临时Git、数据根、日志与技能副本。真实85份开发任务不是恢复/迁移/GC夹具；202个受保护文件已再次核对SHA-256全部一致。

| 环境/检查 | 实际结果与范围 |
| --- | --- |
| Windows程序全量轮次 | 242项：239通过、0失败、3项明确平台跳过；197项正式检查与45项原型回归分开。首次after清理EBUSY已修；中间新增真实fixture的RED也单独保留，最终使用完整固定夹具重跑通过。后补原生FS专项另列 |
| Windows日志幂等修复 | 先2项RED，修复后19/19通过；已提交alias路径失效先重放回执。bind-replay-red.xml / bind-replay-green.xml留存 |
| Windows正式浏览器 | browser-smoke统一三组通过、0 page errors。含三技能联合选择、空集、丢响应后同ID重试、目录增改删/恢复、固定历史、legacy/C4、目标竞态、触摸/离线；[命令和JSON](../../web/README.md) |
| Windows本地包 | 全新中文/空格消费者安装、实际npm bin shim、任务→选择→归档文件读取均通过；128文件、20技能、2本地Web资产、sha512核验 |
| 原生Linux首次完整程序 | 239项：238通过、1失败、0跳过。实际recursive fs.watch返回string，被误按Buffer解码而unknown；已保留RED并修复 |
| 原生Linux最终完整程序 | 修复后241/241通过、0跳过；随后新增的真实Codex失败样本连同日志/alias在独立19/19中通过。两次报告分开，不拼称一次242项报告；freshness/source32/32的RED→GREEN另存 |
| 原生Linux浏览器/包 | Chromium156的三组browser-smoke通过、0 page errors；中文/空格消费者安装、实际npm bin shim及归档任务链通过。128文件、20技能、2资产及sha512核验 |
| TC26原生FS专项 | 后补2项：Windows真实FileShare.None外部持锁下原子替换拒绝/旧字节不变，释放后成功；Linux同目录大小写文件的Git路径/哈希/变更分离。两平台各1通过/1明确能力跳过，无sleep；不拼入先前完整轮次数字 |
| 历史三平台CI程序 | 第三轮每平台244项（199正式+45原型回归）：Windows240通过/4平台跳过，Linux243通过/1跳过，macOS241通过/3能力跳过，全部0失败；不是终版轮次的数量 |
| 最终三平台CI | 第六轮每平台256项（211正式检查+45原型回归）：Windows252通过/4平台跳过、Linux255通过/1跳过、macOS253通过/3能力跳过，全部0失败。三平台构建、显式CRLF浏览、安装和证据上传全部成功；第五轮也独立成功，轮次不合并 |
| Windows CRLF浏览回归 | 第四轮准确定位textarea的LF显示值与CRLF归档比较失败；在Chromium156、TEMP/TMP junction和显式CRLF种子下复现RED。分开校验API原字节/原引用SHA-256/长度与显示换行后，同条件三组全部通过、0页面异常；未修改生产前端 |
| 双日志补充回归 | Claude真实失败/Glob/有限Read/literal Bash/歧义中断，Codex有限Read/搜索/异步完成及空poll已加入最小脱敏夹具。空poll匹配及跨帧截断先4项行为RED，修复后observation29+replay2+agent CLI1在Windows/Linux各32/32通过。继承字段误归因另有实际1项RED，无原型解码修复后相同32项在两平台全部通过，并进入最终三平台通过轮次 |
| 性能 | 全量基线四规模112冷热组、336/336样本成功，28文件指纹在该轮一致。10000对象完整CLI混合读冷/热P50为99.59s/102.51s，最高RSS 2.73GiB。其后只有观测模块指纹改变，两个修复阶段分别独立复测日志积压8组24样本，均全部成功；[完整方法、表格及限制](PERFORMANCE.md)，不混样本、不声明SLA |

Windows使用Node24.12.0/npm11.6.2/Git2.51、Edge156；Linux使用WSL Ubuntu内原生Node24.12.0/Git2.43/Chromium，非Windows可执行文件透传。手机是390×844触摸仿真，不代表全部物理设备。原生Linux早期139项核心通过仅有命令输出，首次JUnit因临时目录清空未保留；后续脚本均退出前回存报告，不编造缺失报告。

已观察的平台能力跳过分开保留：Windows四项为两项POSIX信号取消、原始非法UTF-8文件名和POSIX大小写文件夹具（Windows原生取消另有ConPTY验证）；Linux一项为Windows独占文件共享锁；macOS三项为Windows锁、创建非法UTF-8文件名报EILSEQ、当前卷不能同时创建大小写不同的文件。其它平台已实际执行相应原生断言，未用这些跳过掩盖通用扫描或归档失败。

JUnit/浏览报告在本机`.harness-local/validation/`；阶段RED/GREEN、保护清单及性能原始样本在`.harness-local/implementation-20261105/`；最终包与安装报告在`.harness-local/artifacts/`。上述本机产物不随Git提交。

本地交付文件为`.harness-local/artifacts/harnessl3-0.1.0.tgz`：306989字节、解包1082537字节，128文件/20技能/2资产；最终SHA-512为`bkNVHjgJQ70wAlxflgEXA9ipBbM5eMAX2c7CKO7nUjWSrcMptcthxf0yGfScMqHaHgkMOBM3jVK4YSItFCKvow==`。归档摘要、全新安装、实际bin shim与任务读取链均已核验。使用Node24.12及Git，按[使用说明](../USAGE.md)安装和初始化；该tgz保留在本机，未发布公共npm。

## 原生CI运行记录

源代码、规格与测试已推至`codex/harnessl3-v1-20261106`，独立审阅worktree为`I:/AI/HarnessL3-review-v1-20261106`；原工作区main未切换，本机任务/日志/缓存未上传，未合并或发布npm。

- [首轮42066774412](https://github.com/LChJo/HarnessL3/actions/runs/42066774412)，`9f020fb`：整体失败；Ubuntu全部成功，Windows在npm test失败、浏览和安装因此未执行，macOS测试阶段长时间等待。实际失败保留，不能用本机通过掩盖。
- macOS路径前提已在Linux原生symlink TMPDIR下复现：取消测试用字面临时路径生成fake服务身份，而CLI使用canonical路径，导致等待服务接受无限挂起。原测试8秒超时RED；仅修夹具canonicalization、提前退出检测及20秒有界超时，同一前提2/2 GREEN，产品代码未改。
- [第二轮42069264423](https://github.com/LChJo/HarnessL3/actions/runs/42069264423)，`a389e40`：Ubuntu全通过；Windows237通过/3失败/4跳过，macOS238通过/4失败/2跳过。失败是fixture把Windows 8.3或macOS `/var`别名与canonical路径直接比较，另有Darwin不允许创建非法UTF-8文件名。新增JUnit摘要取得了准确断言；macOS上传报告另遇网络超时，未隐藏。
- foundation与maintenance夹具统一真实路径后，同样alias前提在Linux和Windows回归。Darwin只在创建非法文件名报`EILSEQ`时明确能力跳过；Linux仍真实执行编码诊断断言，未跳过扫描错误或放宽GC竞态断言。
- [第三轮42070719498](https://github.com/LChJo/HarnessL3/actions/runs/42070719498)，`2904010`：三平台程序全通过；Linux/macOS所有步骤成功，Windows browser-smoke失败。第四轮`73fb8ee`增加浏览/安装步骤的脱敏失败注释，继续定位，不把通用exit1猜成某个产品问题。
- [第四轮42073640063](https://github.com/LChJo/HarnessL3/actions/runs/42073640063)，`73fb8ee`：Linux/macOS全部成功；Windows程序通过、浏览失败。注释取得了准确的CRLF/LF断言，同条件本机RED→GREEN后，仅修验证脚本，并在第五轮三个平台显式注入CRLF种子。
- [第五轮42077870795](https://github.com/LChJo/HarnessL3/actions/runs/42077870795)，`5172157`：三平台全部成功，每平台256项程序检查；含日志空poll及跨帧截断修复、额外真实夹具、显式CRLF浏览归档字节核验及全新消费者安装。其后新增的继承字段保护由第六轮独立验证。
- [第六轮42079069041](https://github.com/LChJo/HarnessL3/actions/runs/42079069041)，`f8eb2a4`：最终三平台全部成功；每平台256项程序检查，浏览器与全新消费者安装均实际运行。字面量继承字段保护修复在本机Windows及原生Linux各32项通过后推送；最终公开结果和三份平台证据已生成。本机状态查询的一次网络超时没有被记为产品测试失败。

## 验收证据导航

下表列出首版验收的实际证据范围；工具子集和平台能力限制不补成完整覆盖。

| 场景 | 验证入口 | 当前边界 |
| --- | --- | --- |
| TC01–03、22–23 | workspace、cli-service、service-recovery、task-cli、cancellation | 三平台原生CI程序已实跑通过。Windows真实ConPTY另确认CLI子进程exit130；POSIX两项取消在Linux/macOS CI通过，Windows明确跳过POSIX信号夹具 |
| TC04–06、09、13–16、18–19 | model、skills、archive、index、context、task-cli及浏览器 | 精确读取、幂等/恢复、旧模型/技能/批次均从归档验证；三平台最终程序及浏览通过 |
| TC07–08 | source、freshness、sync-cli | 外部Git过滤器保守unknown，不执行用户脚本；Linux watcher实际差异已修复 |
| TC10–12 | observation、observation-replay、agent-cli及脱敏fixtures | 两宿主真实成功/失败、搜索、有限读取、受控迟到结果及自然完成空poll均有明确范围；歧义中断保留失败/未知类别。直接poll语法和未截断完成链仍synthetic-only；动态/聚合无法归因、非空poll及未验证格式保持未知，不泛称全部宿主工具覆盖。见[样本说明](../../tests/v1/fixtures/observation/README.md) |
| TC15、20–21 | web/verify-all.mjs三组 | Windows Edge及三平台Chromium通过；本机Windows显式CRLF/目录别名回归通过，最终三平台CI均显式使用CRLF种子 |
| TC17 | benchmark及browser-smoke commit→paint | 四规模/冷热/双worktree/恢复采样；明确共享机器负载与OS页缓存未清空，报告无SLA |
| TC24–25 | maintenance、maintenance-cli | 仅合成legacy复制，真实85任务不变；GC重算引用/租约，不删历史、技能实体或未知文件 |
| TC26 | build、browser-smoke、package-smoke、原生CI | 三平台最终构建/浏览/全新安装通过；Windows锁、Linux大小写原生断言有独立证据，能力跳过见上。手机为触摸仿真；未扩称所有物理设备通过 |

## 留痕与交付边界

早期M1/M2独立里程碑已写终端summary 8abe226e-29df-41cb-a3ce-08c5b48d97ce并读回；未修改共享notes。原型45项程序与正式程序分开统计，不用原型历史报告替代正式验收。

此前文档检查覆盖33份Markdown的249个内部链接/锚点；本轮当前文档范围25份/229链接最终检查通过，两次范围分开。9个Schema、15个正例、32个预期拒绝反例及跨字段检查通过，15正例另用核心Ajv2020全部验证。保护SHA清单核查202项无变化。

早期Windows Edge事件到可见输出三样本P50/P95为1668/1668ms，Linux Chromium为976/1236ms；最终Windows Chromium在显式CRLF与临时目录别名下为1156/1361ms。各轮不合并：定义是journal提交时间到准确输出数可见后的双requestAnimationFrame，含刷新/绘制调度、同机壁钟且每轮仅三样本，不是稳定长尾SLA。

第二个独立里程碑summary cda7ceb7-5c04-4d99-904b-8fd9896f05cf已写并读回。该里程碑正式首版范围的实现、原生CI、安装和测量均有实际结果，交付时基准v0.21；当前0.22的入口增量另列于上方，原型独立归档见当前基准，不改变首版验证范围。日志兼容范围已经逐项注明，未能归因的真实行为保留unknown，不能扩称完整宿主覆盖。数值SLA、更多宿主格式、公共npm发布及物理设备兼容属于后续范围；部分自建合成文件因自动审批拒绝删除而保留，见[清理记录](CLEANUP.md)。最终留痕在完成文档/保护复核后写入终端summary，不修改共享notes。
