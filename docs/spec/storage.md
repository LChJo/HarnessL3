# 本机存储、事务与历史恢复

v0.63：数据根下的 `cli-receipts.sqlite` 是独立且有界的 CLI 交付缓存，不是业务历史、索引或同步权威。仅超预算封套进入缓存，最多 64 项、64 MiB 原始负载、单项 32 MiB；SQLite 事务串行淘汰旧项，写入时清理 24 小时到期项，读取不续期。丢失或不可写不改变业务结果。完整历史仍按原事务和回执恢复，缓存不计上下文读取或延长任务留存。

v0.57存储格式（本机已实施）：现行兼容reader仍接受v1松散文件；新空数据根及已完整验证的显式迁移使用`runtime-format.json`（`packed-sqlite/1`）与`registry.json` schemaVersion 2。数据根`runtime-archive.sqlite`是事务性本机业务权威，存储原commit行、工作区独立事务头、请求/任务定位、原内容SHA256与逻辑文件映射；大内容以16–128 KiB内容定义块共享并压缩，小内容压缩整体，读取逐块/整文件重构并检查原字节哈希及原snapshot语义。旧数据原始JSON与journal行可精确复原，不复制源码；新任务增量存储（`task-delta/1`、前序commit seq/hash、可变化字段及packet增量、追加批次），旧完整记录兼容；delta链每32次操作落一次全量基线，读取与全量审计的重构成本有界。任务/检查点物化输出不作为新格式权威。每worktree的`current-state.sqlite`是单行可替换状态（含实际源/模型数据及事务seq/指纹），`current-state.format`避免已有状态库丢失后默认为空；status只更新当前态，显式verify将必要依据及原核验回执持久提交。普通运行不承诺全档案核验，显式`archive audit`全检独立执行。搜索索引仍可重建。迁移工具和标记发布顺序见[重设计规格](../implementation/ARCHITECTURE_REDESIGN_SPEC.md)，真实切换和验收状态以STATUS为准。

v0.57（已确认目标、本机实际已落地）：[重设计规格 R01/R03/R04/R06](../implementation/ARCHITECTURE_REDESIGN_SPEC.md)修订旧架构的高频状态归档及全历史恢复耦合，采用本机事务运行状态/业务历史及可验证紧凑内容。以下松散目录和协议是旧0.1.8运行格式及兼容依据；实际本机新格式迁移与默认入口验收见STATUS。旧档案原字节、ID、原回执、引用闭包及60天规则不改；不因压缩/清理建议直接删除历史。迁移、切换及回收以显式清单和验证为准。迁移`--apply`前核对目标可用空间不低于源逻辑体量，空间不足拒绝开始；dry-run清单按journal/snapshots/skill-blobs/tasks/checkpoints/派生索引/未知分层；全量核对逐工作区报告60天窗口内/超期任务计数，转换中目标卷接近写满时停止并允许续传。

v0.52（2026-11-16）：用户确认采用稳定共享projectId、本机Git仓库关联及旧ID兼容。共享配置/模型随Git保存；已有上下文只执行register，无需init。显式登记以规范origin关联多个common-dir及旧配置ID，project list/Web归为一个项目；各工作区UUID、原任务绑定、历史字节与同步隔离保持。普通注册不改项目文件，缺失默认本机技能库时仅创建本机库。已知origin漂移、不同远端复用UUID及普通目录继续拒绝混用；列表读取不自动迁移。严格配置字节/来源/模型/epoch核验及pending保持。D05/06/08/15、FR01/12/15及TC01/02/08/21/22/27，实际验证见实施状态。

启动恢复的范围为显式日志订阅（recovery.scope=observation-subscriptions）。完整journal结构/哈希链检查可判定是否存在observation-state，并可生成可重建的浏览定位索引，不证明snapshot/blob完整；没有订阅的工作区不在后台预读全部历史正文。存在订阅或journal不能完整判定时，仍走原有完整档案恢复；CLI任务、管理、来源及同步请求照常核验完整日志及所有引用。Web浏览按v0.53独立核对所请求范围，不冒充已恢复完整Archive、当前来源核验或业务成功。

v0.53浏览定位：worktrees/<UUID>/browse-index.json是本机派生缓存，保存task/legacy/observation记录、最后同步状态及首尾提交的日志位置与指纹，不保存另一份可编辑正文。日志身份/长度/变更时间只用于失效，不证明内容；使用缓存时读取并重核实际首尾和所请求记录字节，所请求任务的原引用继续完整核对。索引有版本及内容哈希，缺失/无效可重读完整journal链重建；合法追加先核对原首尾指纹，再从原末端校验新增提交；不因缓存替换、修复或截断原journal。完整恢复/提交可更新索引，缓存写入失败不改变已持久提交结果。浏览报告verificationScope=requested、workspaceIntegrity=unknown，未请求的快照完整性保持未知；完整恢复仍检查所有引用并报告损坏。它不供写请求、proof或完整同步历史代次校验使用。

目标Archive完整核验之后，历史读取/历史图与snapshot任务不额外等待旧来源观测状态的逐条语义恢复；其绑定和历史正文仍来自原归档，不冒充当前来源已核验。verified任务、同步、身份失效、当前状态与task close需要时恢复原来源状态，仍按日志顺序检查全部同步记录及代次，保留原有pending和严格proof。

v0.51：日志仍按序完整检查结构、哈希链、幂等身份和引用。独立不可变引用使用单轮共享去重及最多8路读取；同步状态最多8路读取、按日志顺序检查target和单调sourceEpoch，不能跳过中间记录或损坏引用。阶段进度区分recovering-history、verifying-archives、restoring-synchronization。未减少保留数据、未把派生索引或mtime变成信任来源。

v0.50历史身份恢复（普通登记及仓库关联以v0.52为准）：普通目录以canonical项目根定位，Git项目以canonical Git common-dir定位同仓库归属；两者仍使用持久projectId UUID，Git各worktree保持独立worktreeId/档案。common-dir一致而配置ID不同不表示新项目，也不能直接忽略配置。普通调用拒绝并返回当前配置ID、已登记ID、配置原字节SHA-256、实际路径及恢复命令；审核后显式register修复。独立clone的common-dir不同，即使远端、名称或配置UUID相同也不能借此自动合并。

修复必须同时提交已登记ID和预期配置哈希，不能用参数任意重绑定项目。既有路径/技能/元数据边界检查仍适用；先在`<data-root>/identity-repairs/<UUID>/project.json`持久保存原始字节，并写`repair.json`的prepared记录。服务先持久记录已有工作区的pending（不请求来源扫描），再复核Git归属、元数据路径与配置字节，原子替换当前project.json（只改变projectId语义，其余配置保留），最后标记applied并登记。当前文件或Git身份变化时拒绝，保留已生成备份；备份、pending记录或写入失败不报告成功。配置写入与registry并非跨文件事务：中断后按prepared/applied记录和实际配置核对，配置已校正但未登记时执行普通register，不回写旧档案或盲重发未知写请求。记录是本机身份修复历史，不是缓存，不随源码提交或默认GC删除。已有工作区保留两个UUID及历史；新worktree只新增工作区UUID。修复不清pending，字节恢复不能复用旧proof；其他worktree和独立clone配置不自动修改。

v0.48（2026-11-11）：默认文件型方法升级至上游1.3.2/4ae2317的L3适配版，共7类26项，保留quick；退役方法仅退出当前库，历史ID/group/原字节保留。Skill Hub skill-hub/2吸收ask-matt的正文先读与阶段判断，实际目录及同任务--stage仍为准；不恢复跨技能依赖或固定流程，不强制setup/Hook/agent/worktree。正常安装仍不覆盖已有用户库；本次已授权本机库采用备份、逐文件核对及保留修改的一次性迁移。FR06/15、TC19/20/26/27及实际范围见实施状态。

v0.46（2026-11-10）：用户授权按可靠性审查充分修复。默认 task start 为 snapshot：捕获合法模型和技能目录，不扫描源码；binding.mode=snapshot、sourceVersion.status=unknown、sourceScanRevision=null，不声称当前源码已核验。显式 --mode verified 与 sync status/verify 保留完整双遍来源检查、严格代次及 CAS；旧无 mode 绑定仍按 verified 解释。请求进度写 stderr，CLI 等待有界且 request status 可找回原回执；超时不撤销服务已接受的工作。技能变化在同一任务以 --stage 追加，不改旧批次；仍可用且版本合适的正文跨轮复用。下列旧版本记录保留，相关当前要求以本版为准。

v0.44身份：项目及工作区登记的`kind`为`git|directory`，缺失按旧Git读取；directory的`gitCommonDir`及`branch`为空。projectId仍在项目内，worktreeId仍在本机登记/档案路径中。普通目录的`.harness`与源码共同备份，本机历史与凭证保持隔离。原地出现有效Git仓库时在同一原子registry替换中更新项目/工作区类型及Git common-dir，保留两个UUID、停用状态及所有历史字节。当前来源策略/版本重新待核验，旧任务绑定不改写；当前新内容需新任务。复制/搬家身份冲突仍显式处理，不自动合并历史。

v0.41新写入的freshness-state日志以stateHash引用内容寻址的完整状态；普通状态与原有receipt共用同一份字节，恢复同时兼容旧inline state并校验引用、身份及代次。不改写旧journal/snapshot。兼容方向为新实现读取旧inline记录；旧实现不识别新stateHash记录，更新后不能把旧读取实现直接混用于新增记录。

v0.41派生索引：通用提交事件只索引提交头、类型、时间与receiptHash等定位引用，不重复复制freshness等大payload；原journal/snapshot保留且按原要求核对。索引投影格式以inputRevisions标记，旧格式仅重建派生索引；连续提交缺口按原序号增量追赶，任务/技能/批次与事件以同一事务推进索引游标。索引不成为第二套权威，不改写历史或垃圾回收用户内容。

- 状态：正式CLI首版实现契约；实际模块和平台验证见[实施状态](../implementation/STATUS.md)，不把v0.16原型报告当正式验收。
- 规格版本：1；核对日期：2026-11-07。
- 约束：D05–D09、D12–D13；验收：A01、A02、A09、A10。
- 关联：[运行架构](architecture.md)、[CLI 契约](cli-contract.md)、[模型与读取契约](model-context.md)、[日志与同步](observation-sync.md)、[验收矩阵](acceptance.md)。

## 1. 数据权威与身份

稳定projectId继续是共享持久身份；origin仅为本机仓库关联依据，不替代UUID。registry可保存gitRepository（无凭证规范键）、gitCommonDirs及configProjectIds。网络键去掉用户信息、.git尾缀、尾斜杠和默认端口，主机不区分大小写，仓库路径保留大小写；非默认端口/不同主机或路径不合并，无法识别或带query/hash的origin不用于关联。无可用origin时沿用原common-dir边界。只有显式登记建立关联，读取列表不探查所有源码、不写登记。

旧记录按相同已登记gitRepository投影为一个项目，memberProjectIds提供原UUID及配置兼容ID；代表ID取既有登记顺序，原记录不重写。相同共享UUID的其他clone增加本机common-dir，历史不同UUID的同仓库保留原记录及工作区归属。project show/list、worktree过滤及project unregister按组处理；取消登记保留全部历史。worktree/任务绑定仍使用其原projectId，不把代表ID写回源码或档案。工作区返回的configProjectId是本次实际观察且registry认可的精确配置ID；context/source继续核对该ID及完整配置哈希，不能把接受兼容ID变成任意配置替换许可。

登记前后重读Git身份和原配置字节；并发变更拒绝持久化关联。新增本机关联只改registry，不改.git、project.json、模型或证据，不清同步pending。配置变动必须重新核验，旧proof保持原绑定。旧版配对修复参数仍可明确修改当前projectId并备份，但不是日常注册所必需；下文v0.50写配置流程仅描述该显式入口。

业务仓库中的 `.harness/project.json`、`model/*.c4` / `*.likec4`、`evidence.json`、`aliases.json` 是可维护的长期上下文。普通技能仍是技能目录中的文件。运行服务读取这些文件，派生目录、模型投影和索引；数据库不提供第二套可编辑对象，也不把读取历史写回业务仓库。

Git项目的入口筛选提示应建议将`.harness/model/`内的`.c4`/`.likec4`（含specification与views）、`.harness/project.json`、`.harness/evidence.json`、`.harness/aliases.json`与相关源码变更一并版本管理。引用的长期项目文档，以及仓库内以真实文件维护的项目技能、附件和许可证，也按项目规则提交。项目UUID及可移植相对配置随Git保存，机器绝对路径、worktree登记与访问凭证不纳入。

本机数据根中的journal、任务、快照、归档技能字节、SQLite索引、缓存/布局和日志不随源码提交；项目已有的本机输出目录同样按其用途排除。历史与用户技能仍须保留，Git排除不构成删除授权。默认全局技能库及其symlink/junction入口、外部目标不因这条建议被复制或纳入仓库。提示仅提供提交范围建议，暂存、commit和push遵守用户已有授权。

项目任务Markdown、长期交接、规格/决策/研究材料与本机task历史属于不同内容。前者按既有项目约定留存；被当前模型引用的本地长期材料应与模型、证据及相关源码共同审阅和提交。临时草稿和实验输出按用途判断，`.scratch`目录名不构成忽略或删除依据。文档移动/删除/替代只修复当前引用，历史仍保留原组织与字节。`model validate`/`sync status`的Git未跟踪、被忽略或无法核查提示是只读建议，不自动修改索引/ignore、不复制外部目标、不成为暂存前置条件。

项目使用保存在项目内的 `projectId` UUID（Git版本管理或随目录备份）；本机登记为每个已有 worktree 分配 `worktreeId` UUID，并绑定解析后的绝对路径及类型；Git类型同时绑定Git common directory，directory为空。分支名、HEAD、目录拼写均不是主键。分支变化保留 worktree 身份，但重新计算版本并将已有任务保留为原绑定；路径移动必须通过登记流程显式重新定位，不能自动把另一目录的记录接上。取消登记只停用本机绑定，不删除源码目录、任务和快照。

已停用登记仍保留其 UUID 归属和档案定位，显式 worktree UUID 可执行 history list/show、task show/handoff/read；只读档案不要求原目录、HEAD 或当前模型仍存在，仍校验目标归属和完整性。停用目标不能 prompt/select/query/sync 或重新开始活动任务；需重新核验登记后才能处理当前源码。

每个任务冻结 `projectId`、`worktreeId`、模型版本、来源版本和来源扫描策略版本。尚未联合选择时，`task prompt` 可按实际技能目录更新 `catalogRevision` 与筛选材料；`task select` 提交后，技能目录版本、所选 group/ID/文件字节随该方案冻结，后续刷新不改写。历史可保留当时的路径和分支标签，查询不能据此隐式切换 Git 分支。两项目使用相同相对路径、两 worktree 指向相同 HEAD，均不能共享运行状态。

sourceVersion、sourceManifest、sourceScanRevision 的唯一形状与排序见 [来源指纹规范](observation-sync.md#source-manifest)，此处不另造编码。普通文件按实际工作区原字节哈希，不能以 Git blob 或当前索引替换历史内容。

## 2. 目录与文件职责

数据根按以下顺序确定：显式 `--data-dir`、`HARNESSL3_HOME`、平台默认值。平台默认值为 Windows 的 `%LOCALAPPDATA%/HarnessL3`、macOS 的 `~/Library/Application Support/HarnessL3`、Linux 的 `$XDG_DATA_HOME/harnessl3`，Linux 未设置该变量时为 `~/.local/share/harnessl3`。显式配置必须为绝对路径。数据根与每个已登记 worktree 的目录树必须互不包含：不能相等，不能位于 worktree 内，也不能成为 worktree 的祖先。服务启动、init 和登记新 worktree 均核查 canonical/realpath；尚未创建的目录先解析最近存在祖先后再补路径组件。冲突明确拒绝，不隐式迁移数据或通过添加排除规则绕过守卫。

同一用户、同一 canonical 数据根只运行一个服务实例；不同显式数据根用于独立实例和测试，不共享 registry、锁或任务。服务启动后固定其数据根，不随请求环境变化。数据根只在运行架构的本机单写约束内使用，不作为项目源码扫描的一部分。

连接恢复遵循同一单写约束：普通RPC先尝试当前定位，瞬时失败重读服务记录；只有确认旧进程退出且端点连接拒绝时才进入受启动锁保护的恢复，不因超时并起第二实例。传输确认未执行才自动重发并保持原requestId；已发出但响应丢失的请求保留结果未知，依有效commit/原回执核对，不借恢复改写任务或技能历史。

```text
<data-root>/
  registry.json
  web-access.json
  web-links.sqlite
  skills/
  worktrees/<worktreeId>/
    journal.jsonl
    tasks/<taskId>.json
    snapshots/<sha256>.json
    skill-blobs/<sha256>
    index.sqlite
    browse-index.json
    checkpoints/
    cache/
```

| 内容 | 职责及恢复依据 |
| --- | --- |
| `registry.json` | 本机登记、canonical path、Git common directory、停用状态；原子替换，机器路径不随 Git |
| `web-access.json` | 本机私有签名密钥与首选回环端口；在单实例锁内原子写入，独立于运行时描述文件、任务档案及派生缓存 |
| `web-links.sqlite` | 本机短码授权表；密钥与origin绑定的摘要、签发目标、绝对期限。事务写入后签发，启动/每小时清除过期行，无原短码；随数据根保留，独立于项目和任务档案 |
| `skills/` | 默认的机器全局用户可编辑技能来源，包含方法、附件与许可；不是缓存，不能重建覆盖用户编辑 |
| `journal.jsonl` | 按 worktree 单调提交序号保存任务、批次、读取回执、绑定、观测、同步及迁移提交；运行历史的提交依据，只追加 |
| `browse-index.json` | 可重建的Web日志定位缓存；核对所请求原记录，不等于完整档案恢复或来源核验 |
| `tasks/<id>.json` | 任务当前物化结果，含最后提交序号和校验值；从已提交日志与归档重建，不接受 CLI/Web 直接编辑 |
| `snapshots/<sha>.json` | 不可变的当时模型、关系、依据、C4 数据、批次结果及协议响应；按 `kind` 区分用途，不借当前内容补旧历史 |
| `skill-blobs/<sha>` | 当时所选技能及附件的原始字节；按原字节校验，不因目录迁移重新写历史 ID/group |
| `index.sqlite` | 本 worktree 的派生索引；丢失、格式升级或损坏均可重建，不作为任务或运行事件的唯一存本 |
| `checkpoints/` | 日志读取位置、已提交序号及恢复加速点；检查点失效时回退重放，不改变已经观察到的事实 |
| `cache/` | 解析、目录、查询与布局缓存；带输入指纹和生成器版本，可删除重建 |

JSON 使用 UTF-8、无 BOM。所有记录带 `schemaVersion: 1`；结构指纹统一为 `SHA256(UTF8(JCS({schemaVersion:1,kind,content})))`，由共享 core 的 RFC 8785 canonical JSON 实现，拒绝重复键、非法 Unicode 和非有限数，不改变字符串正规化。文件内容指纹直接计算原字节 SHA-256；全部为小写 64 位十六进制。快照外层的捕获时间及校验字段不加入其自身指纹。禁止通过反序列化后随意 `JSON.stringify` 改写旧快照。

本机文件按当前用户权限创建；运行服务是唯一写入者。CLI、Web 和 SQLite worker 通过服务协调，不各自读改写任务文件。数据目录不支持放在网络共享盘上进行多主写入；本机复制出的历史目录也不能作为第二个活动写入端。

技能根解析顺序为 `HARNESS_SKILLS_ROOT`、项目 `.harness/project.json` 的 `skills.root`、`<data-root>/skills`；项目配置路径相对当前 worktree 解析。首次init仅在默认技能根不存在时，将随包21项方法、附件和LICENSE完整复制到同级`.skills-library-<UUID>`持久实体，通过独占创建symlink（Windows junction）原子发布skills入口。POSIX入口使用相对目标，Windows junction使用绝对目标；不使用会替换既有空目录的rename作为发布。发布失败只清理本次创建且能证明未被入口引用的实体，不能确认时保留。已有目录即使为空或并发出现也不合并、不覆盖；升级包不改用户正文。实体是活动用户技能库，不在GC删除范围。入口及实体内仍是普通可编辑文件，刷新只重建目录和诊断，与`skill-blobs`历史副本职责分开。

项目配置的技能根必须是当前 worktree 的 proper descendant，不能等于根或通过链接逃逸。所有技能根都不能等于或包含 worktree 根，不能位于/包含其 `.git`、Git common directory、`.harness` 或运行档案目录；机器数据根内只允许专用 `<data-root>/skills` 及其子目录作为技能来源，不能把整个数据根、registry 或 `worktrees/` 当技能目录。上述检查使用解析后的实际路径；用户目录不存在时同样先核对最近实际祖先。项目内技能根按相对 worktree 的字面前缀固定排除来源扫描，写入 `sourceScanRevision`；普通技能文件修改仅更新 catalog，不增加源码 epoch 或触发 `SOURCE_CHANGED`。根位置配置改变了有效内部排除前缀时，扫描策略改变并需重新核验；纯外部技能根换位不把机器绝对路径混入源码指纹。

## 3. 提交、幂等与崩溃恢复

每个 worktree 有独立的写队列；同一队列串行提交，独立 worktree 可并行工作。读取与哈希可在队列外计算，入队时必须重新核查目标、模型/目录版本及 CAS。长时间日志读取、模型解析和 SQLite 查询不占用提交队列。

所有改变运行记录的请求携带 UUID `requestId`。服务计算规范化请求指纹，并在日志中保存幂等结果：同一 task 内（创建请求则为同一目标 worktree）、同一 `requestId`、相同请求返回第一次提交的归档正文；JSON 封套首返 `replayed: false`、幂等回放 `replayed: true`，重放标签不进入原归档正文和内容指纹。相同 ID 配不同请求拒绝为幂等冲突，不重读新内容、不重复选择、不续期。请求执行中重试只等待该请求结果；网络断开不撤销已经提交的批次。

一次提交顺序如下：

1. 校验目标身份和请求版本，捕获本次实际准备返回的内容。把新快照、结果回执及技能原始字节写入同目录临时文件，刷新文件后原子安装到内容寻址路径；已存在的同指纹文件必须通过校验。
2. 构造一条自足的 commit 记录：`schemaVersion`、`seq`、`operationId`、`requestId`、请求指纹、目标/任务/批次 ID、提交时间、增量、回执引用及新增归档引用。记录带前序记录指纹与自身指纹；`seq` 在 worktree 内严格递增。
3. 追加带换行的完整 commit 并执行文件同步；此时事务生效。提交前需要引用的归档已落盘，不能先记成功再补文件。
4. 原子替换任务物化文件，向 SQLite worker 投影到相同 `seq`，更新检查点，再发布 Web 事件及 CLI 回执。回执的成功表示服务已提交返回内容，不证明宿主模型已接收、理解或执行。

`registry.json` 的全局登记写入另有短队列和原子替换；它不跨 worktree 修改任务。进程互斥由运行架构的单实例锁保证，不能仅靠 SQLite 文件锁替代服务锁。

| 中断位置 | 重启行为 |
| --- | --- |
| 归档临时文件未完成，尚无有效 commit | 尚未提交；可辨认的未提交 staging 标记为可清理，同 requestId 重试可正常执行 |
| 归档完成，尚无有效 commit | 尚未提交；内容作为未引用孤立归档保留，同 requestId 可重做；不能反向推断读取或选择已发生 |
| commit 已同步，任务或索引未更新 | 从已提交 `seq` 重放投影；同请求重试返回原回执 |
| SQLite 更新失败或文件丢失 | 标记 `index: rebuilding/degraded`，保留提交；任务按 ID 可由日志/任务文件读取，搜索索引完成前明确不可用，不返回假空列表 |
| 日志尾部为未完成的一行 | 保留原始尾部诊断副本，仅恢复到最后一个通过校验的完整 commit；不把半行当成功事务 |
| 日志中间损坏、序号缺口或前序指纹断裂 | worktree 进入 `recovery-required`，停止新的运行写入；保留文件并提供已验证范围，不能跳过损坏记录后宣称完整恢复 |
| 有有效 commit，但其快照/技能字节缺失或不匹配 | 提交结果的完整性受损，返回 `ARCHIVE_CORRUPT`；不重新执行选择、不下载新技能或用当前模型替换，其他可验证档案继续只读 |

文件同步及原子替换的具体实现必须在三平台做故障注入验收；不宣称可抵御任意硬件故障。Windows 的目标占用/替换失败要报错并保持旧文件可读，禁止先删除有效目标再尝试写入。日志恢复不能通过重放业务读写命令完成，重放只投影已经记录的结果。

没有有效 commit 的首次选择不能被锁成 `SELECTION_UNKNOWN`。该状态只用于 legacy 或已经保存、但事实仍无法确定的旧记录；禁止覆盖这类未知方案。正式事务按“无 commit 未提交、有完整 commit 回放、有 commit 但档案损坏报错”处理，不以客户端没有收到应答推断未知。日志自身中间损坏仍先进入 recovery-required，不能将不可验证区域当成无 commit 后重做。

## 4. SQLite 派生索引

首版使用 Node 24 工具链的 `node:sqlite`，通过独立 worker 和窄接口封装同步数据库调用；服务主线程不直接执行同步 SQL。worker 只接受固定的索引/查询消息与绑定参数，不接受来自 CLI 或 Web 的任意 SQL。

首版投影覆盖：worktree 内任务目的/ID/声明会话/模型版本/活动日期、批次顺序、实际披露和读取的实体 ID、技能选择引用、观测事件与同步诊断。对象和关系的当前查找索引由 `.c4` / 证据文件派生；五类信息共享同一实体索引，不存五套可维护对象。

索引元数据保存 `schemaVersion`、投影器版本、输入模型/目录版本、最后应用 `seq`。每个 commit 的投影在 SQLite 事务内完成，主键包含其真实归属，重复应用相同 `seq` 无副作用。启动检查索引版本与完整性；不兼容时关闭连接、隔离旧派生文件、从权威文本和有效日志构建新库，完成后替换。重建不得更改日志、任务时间、快照字节或历史 ID。

模型缓存键包含模型版本和解析器版本；布局另含视图、布局引擎版本及显示参数。技能目录缓存键包含实际目录指纹；历史读取只用其归档引用。不能因为当前缓存命中而省略本次实际返回回执，也不能把打开 Web 的展开操作计成模型正文读取。

Runtime内的档案实例及按提交类型/任务ID的定位仅从已校验journal派生，不是新的权威文件。迭代读取固定调用时的提交边界，正文按journal字节偏移按需读取并重核原记录指纹，恢复流式验证而不常驻所有payload；每worktree最新任务正文缓存最多16项/16MiB（内部预算，不是SLA），超出从原journal重读。头信息及引用查询不复制无关任务正文，返回值不能修改内部已提交事实。同一恢复轮次内按kind/hash共享引用验证，但不跨轮次永久信任文件；请求的快照/技能字节仍重新核对，恢复后损坏必须报错。哈希链、序号、全部任务契约及损坏区域边界不因性能优化被跳过。

安装包的`build/build-info.json`记录源码提交/dirty或unknown、依赖锁与实际CLI/core/service运行文件指纹；这是构建工件归属信息，不替代任务的sourceVersion或项目模型证据。安装验证与旧包回退不重写journal、任务、技能或机器数据根；未提供更新前交接原包时，历史比较保持未检查。

Node 24.12.0 官方将 `node:sqlite` 标记为 Stability 1.1 / Active development，`DatabaseSync` 接口同步执行。必须锁定实际验收的 Node 补丁版和适配器测试，不把 LTS 标签当成该 API 已稳定的保证；后续版本状态变化也不代替重新验收。选择该 worker 边界是兼容与阻塞隔离设计，不是已证明的性能优势。([版本化官方文档](https://nodejs.org/download/release/v24.12.0/docs/api/sqlite.html))

## 5. 任务快照与 60 天窗口

任务开始保存初始轻目录及其版本；每批实际披露/返回保存不可变结果和引用。按批次恢复时按已提交顺序截断累积到所选批次，忽略之后的新读取、实时目录与模型变化。上下文输出是当时服务返回的包；技能选择和按需读取分别记录。没有采集的宿主聊天和最终代码产物不自动归档。

快照保存当时模型/关系、来源和证据引用、版本、五类投影所需材料及按需 C4 视图数据；技能保存选择时的 ID、group、路径、文件清单及字节。原始源码不默认复制；历史源码按钮若打开当前文件，必须标注当前预览，不能声称是当时片段。

正式记录分开保存：

| 字段 | 含义 |
| --- | --- |
| `createdAt` | 上下文组织任务首次提交时间 |
| `updatedAt` | 最后一次任务记录变动；绑定、关闭等不能据此延长历史窗口 |
| `lastReadAt` | 最后一次成功或部分成功、且至少实际返回一个上下文目录或正文目标的提交时间；无读取时为空 |
| `retentionBasisAt` | `lastReadAt`，无读取时为 `createdAt`；迁移特殊处理见下一节 |
| `expiresAt` | `retentionBasisAt + 60 × 86400000ms`，按 UTC 绝对时长计算 |

默认历史搜索包含 `now <= expiresAt` 的任务，恰好 60 天仍在窗口内，仅 `now > expiresAt` 才超期退出默认窗口；按日期过滤使用同一个活动基准。浏览/复制旧包、恢复批次、`handoff` 重取既有回执、skill `read`、日志补采、task close、索引重建和幂等重放均不续期。失败或未返回任何目标的批次不续期。实际追加上下文读取可以更新 `lastReadAt`，但不能追加到已关闭或超期的任务；继续工作需新建任务。

超期只退出默认发现窗口；已知任务 ID 仍可只读查看，响应明确 `expired: true`。禁止自动重新激活、清空或永久删除超期任务。关闭任务仅结束上下文组织阶段，不表示宿主 agent 停止执行；关闭时原同步待核验或失败状态必须继续显示。

旧任务完全没有对应快照时，仅从其保存的真实响应恢复已知目录/正文/引用，返回 `partial` 和未知范围；不匹配的现存快照属于 `corrupt/missing` 错误，不能降级伪造为“从当前内容恢复”。

## 6. 原型数据迁移与格式升级

迁移使用显式来源目录和显式目标 worktree，先只读生成清单，再由 `--apply` 提交复制；命令和 JSON 输出见 [CLI 契约](cli-contract.md)。不把 `.harness-local` 目录里的 MGRP 名字或旧路径哈希当成正式项目 UUID。操作者需确认来源与目标对应；迁移不创建/切换 worktree，也不删除或重写原型源文件。

1. 枚举原型 task、context snapshot、选中技能归档，验证 JSON、引用闭包及原有哈希；原始文件另以原字节指纹纳入迁移 manifest。运行中来源必须先停止写入，或在扫描结束重新核对 manifest；变化则整次 apply 拒绝并重新预览。
2. 保留原任务/批次 ID、时间、模型与技能 ID/group/字节。原型 `updatedAt` 原意为读取活动，直接保存为 `legacyRetentionAt` 和初始 `retentionBasisAt`；合法值不能回填为导入时间。旧记录无合法活动日期时保留 unknown，并退出默认日期检索，仍可按已知 ID 查诊断。
3. 正式项目/worktree ID 是新登记身份；同时保存原 `projectId` / `worktreeId`、来源目录指纹与 `legacyBinding`，不冒充旧会话当时已被正式系统绑定。旧源码状态仅有证据文件哈希时保留其有限范围，不制造完整 `treeHash`；缺失的 `sourceScanRevision` 为 null，不取当前策略回填。
4. 迁移结果为 `kind: legacy-archive`、`format: prototype-v0.16`，保存 `completeness`、`throughBatchId`、原有 `record` 和已知/未知绑定字段；用 `kind: legacy-raw` 的快照保存原文件字节的 base64 及原始指纹供核验。旧 dot ID 不伪造成正式 UUID，旧指纹不因新 canonical JSON 规则改变其含义；新增外层快照指纹另计算。缺快照保留 partial；损坏记录逐项列出并阻止该条导入，不以新内容修复。
5. 迁移 ID 由规范化来源身份、源文件 manifest 和目标身份计算；提交日志记录导入清单。重复相同迁移为幂等跳过。目标 task ID 已存在且来源内容不同则冲突，保留两侧数据并报错，不悄悄覆盖或换 ID。

`history`、`task show`、`handoff` 可只读返回 legacy envelope，但不能对旧档案执行正式 `context query`、重新选择或追加读取；后续工作必须创建严格 v1 绑定的新任务。不因可展示旧记录就宣称它符合正式实体身份或同步协议。

首版不对已有正式历史做原地批量重写。格式升级通过版本化解码器读取旧记录，派生索引可重建；需要不兼容迁移时先导出预览和验证源完整性，再另行提供显式迁移版本。读取不支持的新 schema 返回版本错误，不忽略字段后冒充兼容。

## 7. GC、诊断与验收

正式 `gc` 默认 dry-run，只有 `--apply` 才删除清单中的已失效缓存、可重建索引副本和可确认未提交的 staging 文件。每项记录所属 worktree、解析后的绝对路径、大小、引用依据与可重建方式；apply 前重新核对服务锁、引用和路径仍在数据根内，发生变化则跳过并报告。活动 worker/请求正在使用的文件不能删除。

任务、日志、快照、用户可编辑技能库、技能 blob、未知用途文件与迁移原件一律不在首版 GC 删除范围，包含超期和孤立档案。取消登记不是清理授权。自动备份和历史永久 purge 继续范围外，不用“节省空间”推定删除授权；重建索引不等于能恢复丢失的历史。

实现验收必须覆盖：

- 三平台数据根、中文/空格路径、大小写与符号链接解析；同路径名项目及双 worktree 隔离。
- 数据根与新/已有登记 worktree 的祖先、相等、子目录冲突均拒绝；用户技能来源与运行档案不能重叠，默认 data-root/skills 可编辑且不会被 GC。
- 同 requestId 重试、同 ID 异请求冲突、并发读取后版本 CAS 失败；各提交步骤断进程后的恢复和原回执重放。
- 删除/破坏 SQLite 后重建，任务/快照/时间字节不变；日志中间损坏停止写入，尾部未提交与归档缺失各有明确结果。
- 模型/技能后续编辑、删除、重分类后仍能恢复历史批次、C4 和当时文件；旧无快照 partial，损坏不补造。
- 可控时钟覆盖 60 天前/等于/之后、浏览及技能读取不续期、部分返回与全失败、迁移活动日期不回填。
- GC dry-run/apply 清单一致；超期任务、历史及技能 blob 零删除；源路径或引用在预览后变化时停止相应删除。
- 记录冷启动、热查询、重建耗时和空间规模；首版无预设数值 SLA，依据 A10 的实际测量确定后续预算。

上述定义完整测试目标；实际故障注入、平台和包验收范围见[实施状态](../implementation/STATUS.md)。未运行部分不从文档自洽检查推定通过。
