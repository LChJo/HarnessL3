# HarnessL3 CLI 使用

## 大回执的读取

同步、模型验证和请求查询等命令默认限制显示大小。收到 `projection.complete=false` 时，预览不是完整数据。先检查结果或错误代码、原命令的退出码，再按需读取缺失字段。

```text
harnessl3 receipt show <request-id> --hash <sha256> --field /data/result/pendingPaths --offset 0 --limit 20 --json
harnessl3 receipt show <request-id> --hash <sha256> --full --json
```

使用实际返回的 requestId、projection.sha256 和同一 data-dir。分页按原回执，不重新扫描；nextOffset 为 null 表示结束。长诊断可用 `/error/details/diagnostics/0/message` 分页。

需要完整原始回执时，按 projection.recovery.command 恢复，或在原调用加 `--full --json` 并重定向到 UTF-8 文件。缓存 24 小时到期，不续期，可能提前淘汰；业务原回执还可通过 `request status <id> --full --json` 查询。缓存缺失不代表业务没有执行。不要把路径预览用于声明完整 scope。

### 本机历史与运行诊断（v0.57候选）

普通新任务只读取当前模型、技能目录和必要事务绑定，历史详情核对实际所请求记录及引用；`task list`/`history list`是metadata查询，`workspaceIntegrity=unknown`不表示完整历史已经验证。需要全量核验已登记工作区时使用`harnessl3 archive audit --worktree <UUID> --json`（可加`--timeout-ms`）；该操作独立于新任务，不扫描当前源码，也不续期或修改历史。可取消这项只读审计，按原requestId查询取消结果；需要继续核验时使用新requestId重新执行。若档案在审计期间发生变化，应在当前写入结束后重新审计。`harnessl3 runtime diagnostics --json`返回本机数据根可用空间、活动工作区/监听/队列、逻辑归档读写、内存及近期延迟，逻辑字节不等于操作系统物理I/O。

新空数据根使用紧凑事务格式；既有旧数据根不会因升级自动转换。转换旧数据根必须显式执行，下列路径均为实际绝对路径，目标与源码和原数据根不重叠：

```text
node <package-root>/scripts/v1/migrate-packed-storage.mjs --source <old-data-root> --target <new-data-root>
harnessl3 serve stop --data-dir <old-data-root> --json
node <package-root>/scripts/v1/migrate-packed-storage.mjs --source <old-data-root> --target <new-data-root> --apply
```

首条仅盘点，不改变源或创建目标。正常停止旧服务并确认原owner退出、目标空间及原服务锁已释放后执行apply；中途中断时保留目标和原档案，确认原owner停止后对同一源/目标加`--resume`。禁止在不明确来源和归属时移除锁。仅当迁移报告为`verified-copy`、目标格式标记已发布、实际服务/任务/历史已验证并具有回退安排，才通过`HARNESSL3_HOME`或显式`--data-dir`切换。原源档案不删除；新机器registry格式版本与旧程序不兼容。保留原始技能实体、原工作区/任务UUID及可复原历史原字节。真实发布状态见[实施状态](implementation/STATUS.md)。

`task select --compact --json`保留当次result正文及skillPlan，以packetRef代替重复累计packet；默认输出和完整历史不变。需要累计内容时在相同目标执行`task handoff <taskId> --batch <packetRef.throughBatchId>`，其packet的`digest("context-packet", packet)`应等于packetRef.contentHash。compact不改变请求身份，同一requestId可取默认完整回执。`sync verify`新结果的scopeStatus表示声明范围，state/pendingPaths表示整个工作区；scopeStatus=passed且state=pending表示还有其他待核验范围。

效果测量可运行随包`node <package-root>/scripts/v1/usage-report.mjs --manifest <samples.json> --out <new-report.json>`。工具仅读取清单指定的工件，新报告路径必须不存在。UTF-8清单为`{"schemaVersion":1,"samples":[{"pairId":"same-workload","condition":"baseline","operation":"task select","elapsedMs":123,"exitCode":0,"stdout":"baseline.stdout.json"}],"outcomes":[]}`；相对路径以清单目录为准，candidate使用同pairId和operation，调用条件由采样者控制。保存原始stdout/stderr、退出码与耗时，不把超时后的在途请求当作失败执行。可选outcomes填写pairId、condition、taskId、status（passed/failed/unknown）和evidence数组（path/sha256）；已知结果必须有匹配字节的验收工件。报告区分声明结果与因果关系，缺基线/日志/真实结果保持未知，字节量不等于token。已有明确日志授权时使用agent bind，不自动发现或猜测会话。

正式首版实现与平台验证进度见仓库的[实施状态](implementation/STATUS.md)。需要Node.js 24.12.0或更新的24.x版本，普通目录运行无需Git；管理Git工作区或从源码安装时需要Git。CLI使用现有agent，不启动模型，不安装Hooks，也不执行所选技能。

## 安装与初始化

从 GitHub 安装或更新时，执行[安装指南](../INSTALL.md)中的脚本。在源码仓库开发时，可执行`npm ci`、`npm run build`，通过`node bin/harnessl3.mjs --help`查看命令。

从GitHub安装/更新及复制宿主skill见根目录[安装指南](../INSTALL.md)。包内另有`agent-skills/harnessl3/SKILL.md`：用于Codex/Claude Code运行时调用本CLI，与下文Skill Hub的方法分开。安装指南在程序安装后显式运行`node <安装包绝对路径>/scripts/install-agent-skills.mjs`，将整个skill目录（含安装更新、项目初始化、运行细节、subagent接入四份按需参考MD）复制到Codex的`~/.agents/skills/harnessl3`和Claude Code的`~/.claude/skills/harnessl3`（支持自定义目录）；不装Hooks，不启动宿主。主入口及四份参考使用英文；先按本轮操作路由技能并独立复用项目上下文，按所需请求处理缺失安装和项目初始化/登记，再执行请求/处理返回。已有接入事实与授权复用，归档恢复不要求当前工程重初始化；参考正文不预读。新会话可分别用`$harnessl3`与`/harnessl3`调用。

安装后每轮先尝试L3，判断当前要调查、讨论、规划还是实施。明确要求实施（如“按建议全修”）后，在已知范围内同轮推进，需要短计划时先展示再执行。仅未获适用授权的复杂改动需先审阅方案，未决事项仅暂停依赖部分。已授权任务继续实际修改和验证，确有阻塞时说明具体原因并完成独立工作；小改可直接完成。宿主权限、接入及其他专项授权不变。

从当前目录选方法，取得完整正文后按该阶段的动作、等待条件和交付物工作。合适正文仍在上下文时复用；截断时从原回执取缺失正文，已丢引用时先按原任务与批次handoff，再读缺少的归档文件。同模型快照内换技能或版本用task select --stage追加，所需模型或完整来源绑定变化时才新建任务。空选有效，父交接保留原范围与选择，独立范围单独建档。

首次发现当前普通目录或Git工作区未登记，`TARGET_REQUIRED`及`error.details.onboarding`表示需要接入确认。agent应使用通用询问窗口展示路径和初始化影响；使用当前宿主/模式允许的原生询问工具并等待回答。同意后先创建缺失配置/登记，再由当前大模型读取项目、直接编写LikeC4对象/关系/证据与结构视图，报告阅读、建模和校验进度；完成覆盖核对后继续原任务。只有拒绝或取消才普通执行，本任务内不重问。已有授权复用，无回复不算同意。CLI的`nextAction:ask-user`与询问内容是给当前agent的指引，不自动初始化，也不在JSON进程内提问；不能因非零退出码直接跳过询问。

本次上下文通过select/query/handoff实际返回且所需技能正文读取后，agent用`web open --no-open --task <task-id> --json`取得result.cardMarkdown，在进度消息中原样显示一次“查看HarnessL3的输出”卡片，再继续用户工作；格式见[运行时skill](../agent-skills/harnessl3/SKILL.md)。卡片使用加粗标题、空白引用行和箭头链接，不包代码围栏；网址只用于链接目标，不另附裸地址、使用/选择说明或常规到期文案。卡片不表示用户工作完成，空选择同样处理，最终答复不重复。Web不可用时仍可继续CLI。

接口发现从`harnessl3 --help`开始；`harnessl3 task --help`列该组命令，`harnessl3 task select --help`给出具体用法、必需/可选参数、请求Schema/示例路径及返回含义。路径指向当前安装包，可用现有文件工具按需读取；嵌套字段由Schema及本地引用定义。帮助/版本仍为静态文本，即使带`--json`也不启动服务或返回业务封套。业务命令只返回当次实际数据，不重复附带完整接口手册。

在一个已经存在的普通目录或Git工作区执行：

```text
harnessl3 init --name "项目名称" --json
harnessl3 model validate --json
harnessl3 web open
```

init只创建缺失的`.harness/project.json`、`.harness/model/*.c4`、证据和别名文件，以及首次全局技能库；不会执行Git init、切换分支或创建worktree。返回的`initialization.stage:scaffold-ready`表示基础接入就绪，`semanticStatus:not-assessed`表示CLI尚未评估语义；同时给出实际模型数量和当前agent的建模/审核动作。当前大模型随后直接阅读来源并维护模型，不另起模型或用生成脚本猜业务语义。已登记但仍是占位模型时也需要补全结构；已有有效内容保留。

团队把.harness/project.json、model、evidence.json和aliases.json与源码一起提交，保留稳定projectId。其他人clone后，或同一台机器使用另一个已有上下文的工作目录时，只执行：

```sh
harnessl3 worktree register <已有项目目录> --json
```

注册不修改项目文件，也不要求重新初始化；默认本机技能库缺失时创建，已有库保留。同一规范Git origin的多个clone/worktree在项目列表归为一个入口，每个工作区仍有独立UUID、任务与历史。旧版本产生不同projectId时，分别重新注册各目录，兼容关系只保存在本机；旧任务/归档不改写。配置被其他人提交为同仓库的旧ID后，核对仓库再普通注册即可，不必为了匹配本机登记改回共享文件。关联不会清除源码待核验状态。

若origin已变更、不同远端复用projectId或普通目录复制相同ID，先核对实际项目和远端，不能借注册混用。没有可识别origin时保持原common-dir隔离。只有缺少.harness上下文才执行init并由当前agent建模。原--repair-project-id/--expected-config-hash仍是明确修改配置时的高级兼容入口，会备份原字节；日常团队接入不需要它。响应丢失先查原requestId，结果未知不盲重发。业务模型与源码本身的并发编辑仍按Git正常合并。

普通目录向上以最近的.harness/project.json或.git为边界；都没有时使用当前目录。嵌套项目独立登记，不借外层身份。新建普通目录默认排除node_modules、.venv、__pycache__、.cache、dist、build、coverage及target（任意层），可在.harness/project.json的source.excludePatterns编辑；已有配置不覆盖。.gitignore在各层按所在目录生效，支持否定规则。普通目录完整来源状态为unversioned，扫描失败为unknown。以后原地git init会保留原projectId/worktreeId和历史，使当前来源重新待核验；旧任务保持原绑定，新来源通过新任务取得。已登记Git项目缺少Git或仓库损坏会报错，不会降级为普通目录。

## 补充、修订与重建结构模型

在已登记项目目录中，由当前agent按需要选择一种操作：

```text
harnessl3 model maintain --mode supplement --json
harnessl3 model maintain --mode revise --json
harnessl3 model maintain --mode rebuild --json
```

`supplement`（默认）补齐新实现或遗漏的模块、关系和视图；`revise`修订既有分层、职责和依赖；`rebuild`重新审核范围并重组模型和视图，同一实体继续使用原UUID。三种操作都返回当前agent的工作指引、模型数量/层级、各视图节点/连线、未在任何视图出现的叶对象及诊断。`stage:guidance-ready`表示指引已返回，`semanticStatus:not-assessed`表示建模尚未完成；不会覆盖文件或替agent运行另一个模型。模型无效时仍可取得修复指引和真实诊断，不能把此成功返回当作模型有效。

agent随后读取必要来源，通过文件工具维护`.harness/model/`、证据和别名，执行`model validate`并检查实际图。根边界图可保留，但复杂项目需要合适的模块/专题视图；`include *`可能仅展示顶层，`app.*`只展示直接子层。未入图提示用于检查遗漏或说明范围，不要求把所有对象放进同一张图。

新项目先表示已实现的结构，后续新增模块、入口、依赖或发生大重构时，在对应开发阶段补充或修订。`sync status`的`modelMaintenance`提示提供维护入口；源码变化仍待核验，更新后用原有完整`sync status`/`sync verify`流程声明实际范围，无语义变化也如实记录。`model maintain`不请求源码全扫，只返回已有活动资源的最近观测（可能未知或过时）；没有活动观测时为null，不为生成指引恢复任务档案。需要新模型上下文时重新`task start`捕获，旧任务保留当时图；不要删除`.harness`或重建项目身份来更新结构。

## 随项目保存上下文

普通目录请将下表的长期上下文、相关源码和实际项目技能共同备份；本机历史与凭证继续隔离保存。

## 随源码提交项目上下文

Git项目建议将以下文件与相关源码变更一并提交，便于其他成员和机器取得同一份项目知识：

| 文件 | 内容 |
| --- | --- |
| `.harness/model/`内的`.c4`、`.likec4` | 对象、关系、specification及views，保留稳定UUID |
| `.harness/project.json` | 项目身份及可移植配置 |
| `.harness/evidence.json`、`.harness/aliases.json` | 证据引用与核验指纹、显式身份迁移 |
| 引用的项目文档、决策记录 | 模型依赖的长期说明 |
| 仓库内真实文件形式的项目技能、附件与许可证 | 项目自行维护的共享方法 |

本机数据根、任务journal/历史/快照、归档技能、SQLite/缓存/布局、日志、机器路径配置及访问凭证不纳入源码仓库；保留原数据。不要为提交复制全局技能库，或跟随symlink/junction收录外部实体。按项目规则检查diff和`.gitignore`，Git暂存、commit及push仍遵守已有授权。

项目自己的任务Markdown、规格、决策、研究和长期交接可以是需要提交的项目材料；CLI自身的task记录和快照留在本机。临时草稿和实验输出按用途判断，`.scratch`或`handoff`名字不决定是否提交。被当前C4引用的本地长期文档应与模型、证据和相关源码共同审阅，准备提交时核对这些文件是否齐全。

## 留存或更新项目文档

沿用项目已有文档位置。agent新增材料时判断应关联哪个现有实体；修改后核对简述、关系和证据主张；移动时保留身份、修复路径及入链；删除或被替代时清理当前失效引用并保留历史。文档正文仍由agent按需显式读取，不因建立引用就视为已读。纯文档任务同样需要完成本次范围的上下文核查。

使用`model validate`或`sync status`查看当前状态：

| 提示 | 处理 |
| --- | --- |
| 证据已变更、缺失或不可读 | 阅读并核对变化，修复当前关联/路径，实际核查后更新依据，再核验对应范围 |
| 文档未被Git跟踪 | 准备提交时将长期文档与相关模型一并审阅；工作中可以保留草稿 |
| 文档被Git忽略 | 核对其留存用途和ignore规则，按项目约定决定是否纳入；提示不会自动改动Git |
| Git归属无法核查 | 检查Git及仓库状态后重试，不将未知解释为已跟踪 |

显式引用的本地文件即使被忽略或排除，发生变化仍会待核验；来源扫描策略保持原样。存在证据异常时，相关范围不能标为已核验，无关局部范围可保存；未解决部分继续显示待核验。修复当前文档不会改写以前任务的引用或快照。

## agent的一次任务

先组织并取得本次实际上下文与所需技能，取得链接并显示输出卡片后继续工作：

```text
harnessl3 task start --title "本次任务目的" --json
harnessl3 task select <task-id> --read <entity-uuid> --skill <group/name> --reason "本阶段需要的方法" --json
harnessl3 task read <task-id> --skill <group/name> --json
harnessl3 web open --no-open --task <task-id> --json
```

task start返回本次绑定、顶层简述、实际技能轻目录和内置Skill Hub路由提示。agent一次选出所需的多个expand/read目标及技能集合；可以跨层直接请求稳定UUID。expand只返回直接子层简述，read只返回精确对象/关系正文与边界引用。祖先、端点或文件引用出现，不表示它们的正文已被读取。

路由提示包含筛选规则和上述Git提交范围建议，指向响应中的结构化taskId/binding/directory/catalog，不把这些数据嵌入提示文本。旧幂等回执/历史仍保留当时原文；规则更新不改任务目的、上下文或技能档案。

默认入口不扫描源码，返回模型快照，来源unknown/扫描策略null；需要完整当前来源绑定时使用task start --mode verified。复杂请求可用UTF-8文件；selection.json可省略binding与空context/skills，CLI从该task解析，显式binding仍检查，requestId可由CLI生成并先在stderr报告。结构见[selection Schema](spec/contracts/selection.schema.json)及[示例](spec/contracts/examples/selection.json)。技能使用实际catalog ID并说明理由；关联方法不会自动加入，空技能集合也有效。同一阶段只选一次；换技能或技能版本用task select <task-id> --stage追加，旧批次和技能字节保持。仍在上下文且适用的正文可跨轮复用，缺失才读取。需要新模型版本另建任务。任务ID可作命令位置参数传入，也可写入selection.json的可选`taskId`字段后省略位置参数；两者都不能缺省。

首次读取通常将`context.known`填为`{}`；后续query的`known`也可为空。非空时，键是实体UUID，值是同任务已返回并仍保留的精确正文`contentHash`（64位小写十六进制SHA-256）。它不是“已经了解”的文字说明，也不使用技能、文件或来源哈希。从另一任务复制哈希不能跳过本任务首次正文读取；只需选择技能、`read:[]`时无需填入缓存条目。具体约束也可从`task select/context query --help`发现。

handoff返回累计实际上下文和版本化技能文件引用。文件正文/附件随后以task read按需读取；--skill默认SKILL.md，--path选择附件，省略expectedHash按所选批次原引用解析，显式哈希仍校验，见[file-read Schema](spec/contracts/file-read.schema.json)。选择与读取技能都不表示已执行。独立的后续上下文可用context query批量请求，见[query Schema](spec/contracts/query.schema.json)。

请求JSON优先使用明确以UTF-8写入的文件；文件输入支持单个UTF-8 BOM。也可使用`--file -`从保证UTF-8字节的stdin传入。Windows PowerShell的默认原生管道可能把中文替换成`?`，因此含中文的请求应先写入UTF-8文件，再传`--file <实际路径>`；已丢失的文字无法靠重新解码恢复。将请求文件放在工作区之外，避免新建未跟踪请求文件改变来源指纹。CLI不会自动把请求文件加入源码排除。

相同requestId及相同语义请求重试会重放已提交回执；不同内容复用同一个ID会冲突。发生取消时，已提交结果仍保留，不要从客户端未收到响应推断未提交。JSON输出只有一个封套；成功0、参数错误2、冲突3、部分成功4、取消130，其它失败1。

## 等待进度与找回结果

等待期间stderr报告requestId及实际阶段；stdout在完成或失败时只返回一个JSON封套。默认等待120秒，确有长核验需要可用--timeout-ms延长；--quiet-progress关闭进度。超时或取消不代表服务未执行，请用原ID查询：

```text
harnessl3 request status <original-request-id> --json
```

结果running表示服务仍在处理，completed附原回执；重启后可从原档案找回任务回执。unknown表示没有足够证据，不能盲目换ID重发写请求；管理操作的非持久暂存结果在重启或淘汰后可能未知。查询仍遵守原worktree归属，必要时显式--worktree；同ID历史歧义可加--task。

## 可靠读取JSON结果

先保存CLI退出码，分别保存stdout与stderr，再解析完整stdout。只有`ok:true`才读取`data`；`ok:false`应保留完整错误封套及`error.code/details`，不能继续索引不存在的`data`。`SCHEMA_INVALID`的`details.schemaFile/example`指向当前安装包，`diagnostics`提供字段JSON Pointer、约束和适用的修正提示。不要截断诊断，也不要把stderr用`2>&1`混入JSON。Bash中管道末端的`head`或解析器成功不代表CLI成功；`pipefail`也不能代替保存CLI自身退出码。

下面的Node读取示例可保存为工作区外的`read-result.mjs`，参数依次是已保存的CLI退出码和stdout文件路径。它在失败时保留原错误，在部分成功时保留返回数据及退出码4：

```javascript
import { readFileSync } from 'node:fs';
const cliCode = Number(process.argv[2]);
const raw = readFileSync(process.argv[3], 'utf8').replace(/^\uFEFF/, '');
let response;
try { response = JSON.parse(raw); }
catch {
  process.stderr.write('Invalid CLI JSON; preserve the response and check the original requestId before retrying.\n' + raw + '\n');
  process.exit(cliCode || 1);
}
if (!response || typeof response.ok !== 'boolean' ||
    (response.ok && !Object.hasOwn(response, 'data')) ||
    (!response.ok && !Object.hasOwn(response, 'error'))) {
  process.stderr.write('Invalid CLI envelope\n' + raw + '\n');
  process.exit(cliCode || 1);
}
if (!response.ok) {
  process.stderr.write(JSON.stringify(response) + '\n');
  process.exit(cliCode || 1);
}
process.stdout.write(JSON.stringify(response.data) + '\n');
process.exitCode = cliCode;
```

将下面的任务ID、输入文件和输出路径替换为实际值，输出及读取器文件放在worktree之外。Bash保存方式如下，stderr另存诊断文件：

```bash
cli_code=0
harnessl3 task select "$task_id" --file "$request_file" --json >"$response_file" 2>"$diagnostic_file" || cli_code=$?
node "$reader_file" "$cli_code" "$response_file"
```

PowerShell保存方式如下，显式写出UTF-8响应，避免默认重定向编码的差异：

```powershell
$responseText = & harnessl3 task select $taskId --file $requestFile --json 2> $diagnosticFile
$cliCode = $LASTEXITCODE
[System.IO.File]::WriteAllText($responseFile, ($responseText -join "`n"), [System.Text.UTF8Encoding]::new($false))
node $readerFile $cliCode $responseFile
```

Windows PowerShell 5.1还有一类与CLI本身无关的假失败：把原生命令输出pipe给`Select-Object -First/-Last N`会在取够N个对象后提前停止管道，原生进程若仍在写stdout则管道被断、进程以-1结束，`$LASTEXITCODE=-1`、powershell.exe整体报exit 255——即使命令本身成功。已用node复现：与是否`2>&1`无关；完整消费输出（赋值变量、`| Out-String`）则exit 0。L3退出码契约只有0/4/1/2/3/130，见到255先怀疑调用写法而非L3故障。因此展示截断只能发生在全量捕获之后，`-First`绝不与原生命令同管道。同理，warning级diagnostics（如`EVIDENCE_CHANGED`）不是命令失败：它只表示证据字节落后于当前文件，在证据修复且scope内verify成功后清除。

```powershell
$out  = harnessl3 model validate --json --quiet-progress   # stdout全量进变量；stderr保持独立
$code = $LASTEXITCODE
$r    = $out | ConvertFrom-Json
if (-not $r.ok) { $r.error.code; $r.error.details | ConvertTo-Json -Depth 6 }
else { $r.data.result.diagnostics | Where-Object { $_.severity -eq 'error' } }
# 展示截断只在捕获之后：($out -join "`n").Substring(0, 1500)
```

失败按错误字段修正请求；响应缺失、损坏或取消则先核对原requestId回执，不由解析失败推断写入未执行。

## 更新上下文与关闭阶段

### 编写与修复模型

先读取 `harnessl3 model validate --help` 和初始化生成的模型。模型仍由当前 agent 通过文件工具维护，下面是可直接校验的最小对象及关系示例：

```likec4
specification {
  element system
  element component
  relationship calls
}
model {
  app = system "Application" {
    metadata {
      harness_id "10000000-0000-4000-8000-000000000001"
      brief "Application boundary"
      source "human"
      status "needs-review"
      evidence "none"
      version "1"
    }
  }
  worker = component "Worker" {
    metadata {
      harness_id "10000000-0000-4000-8000-000000000002"
      brief "Runs work"
      source "human"
      status "needs-review"
      evidence "none"
      version "1"
    }
  }
  app -[calls]-> worker "Dispatch" {
    metadata {
      harness_id "20000000-0000-4000-8000-000000000001"
      brief "Dispatches work"
      source "human"
      status "needs-review"
      evidence "none"
      version "1"
    }
  }
}
views { view overview { include * } }
```

示例 UUID 只用于示例；实际模型保留既有身份，新实体生成独立 UUID。关系必须在 `specification` 声明类型并使用 `-[calls]->` 等相应语法，裸 `->` 不满足 HarnessL3 的类型契约。对象与关系均需完整 metadata。

多条证据使用一个字符串，以**单个空格**分隔唯一 UUID；生成代码使用 `keys.map(k => sources[k]).join(' ')`，不用逗号、数组或重复字段。每个 UUID 必须真实存在于 `.harness/evidence.json`；没有依据使用 `none` 并保持 `needs-review` 或 `unknown`。仅修正格式时直接修复现有文件，不重跑会随机重建全部 UUID 的初始化脚本。文件哈希相同不代表语义核验完成。

### 初始化失败后的处理

- Schema 与示例路径以对应命令 `--help` 返回为准；`Referenced schema` 列出实际本地引用。不要猜测 `project.schema.json`、`task-select.schema.json` 或 `dist/`，安装包不包含开发源码和测试。
- `SOURCE_NESTED_REPOSITORY` 表示入选来源内存在独立 Git 仓库，未递归读取。先检查报错路径的用途；确需排除时，在 `.harness/project.json` 的 `source.excludePatterns` 中显式加入该 worktree 相对路径，再执行原操作。gitlink、特殊文件及冲突索引也保持未知，不自动排除、不删除 `.git`、不改 Git ignore；排除不等于删除，也不覆盖显式证据的校验。
- `sync status` 若仍有 `scanPending:true` 或 `SOURCE_CHANGING`，当前写入尚未稳定；有界等待编辑或构建结束后刷新，保留待核验范围。短时通知由CLI有界重新完整采集，持续活动不会伪报已核验。
- `SYNC_RACE` 表示审核后又检测到变化，本次同步仍待核验。`recovery.cause/reviewScope/current` 给出原因、原声明范围及当次状态，`conflicts` 保留详细期望/实际字段。agent应在授权内刷新状态并重新核对源码、模型与证据，再用新requestId提交；持续变动时说明具体范围及下一步。即使最终指纹相同，字节回退仍使旧声明失效；不能只换epoch，原ID仅重放原回执。

PowerShell 在同一调用作用域内先检查退出码及封套，再访问 `data`；下面展示保存结果后的保护步骤，`$responseText` 与 `$cliCode` 来自前面的调用示例：

```powershell
$response = ($responseText -join "`n") | ConvertFrom-Json -ErrorAction Stop
if ($null -eq $response -or $response.ok -ne $true) {
    throw ($responseText -join "`n")
}
if ($cliCode -ne 0) {
    # Partial results remain available in the saved response; handle them explicitly.
    throw "CLI exit $cliCode; inspect the saved response before continuing."
}
$entry = $response.data
```

失败封套没有成功 `data`；不能继续对空值调用 `Get-Member`、生成选择或 proof。

agent直接使用现有文件工具编辑LikeC4、证据或源码；界面展开不修改这些文件。源码或扫描范围变化使状态pending，模型合法与源码clean/dirty分别显示。旧任务继续保持旧绑定，若需要变化后的上下文，应新建任务。入选路径需要外部Git clean/process过滤器时，扫描保守返回unknown，不启动用户脚本；可显式排除该范围。

```text
harnessl3 sync status --json
harnessl3 sync verify --file <proof.json> --json
harnessl3 task close <task-id> --json
```

proof使用当前status返回的目标、sourceEpoch、sourceVersion和modelRevision，声明路径/对象范围、updated或no-semantic-change及核查依据，见[proof Schema](spec/contracts/sync-proof.schema.json)。服务机械核对版本、范围、模型和checks，不代替调用方的语义判断。局部证明不清除未覆盖变化；并发新变动会拒绝旧证明。关闭任务可以保留pending或failed；历史与已选技能仍可读。

## 技能与只读观测

权限排查见[受限 agent 运行说明](../INSTALL.md#在受限-agent-中运行)：宿主创建进程失败没有CLI封套；已启动CLI的权限拒绝通过`IO_ERROR`及`details.reason:permission-denied`报告可用的路径/操作。只在宿主策略允许时申请具体命令/路径审批，不把接入同意当执行授权，不更换原数据根恢复权限。

画布逐层展示命中节点和祖先路径，其余节点合并为“…”；点击可进入全部节点列表，搜索、筛选或分页浏览。Skill Hub及技能文件夹采用相同处理。列表可打开详情并显式加入正文、目录或技能候选，返回画布后提交批量请求；查看列表本身不产生读取或选择。历史页面使用当时已保存的模型和目录。

只有Skill Hub路由原则内置。普通技能及附件是可编辑文件，当前7类27项方法随包提供。有效根优先级：HARNESS_SKILLS_ROOT绝对路径、项目配置的skills.root相对路径、默认机器技能库。已有库包括空目录都不补写或覆盖；升级不重置用户内容。默认skills入口通过symlink/junction指向同级持久实体，以免并发创建的空目录被覆盖；编辑入口内文件即可，`.skills-library-<UUID>`是活动内容，不能当临时文件删除。

```text
harnessl3 skills list --json
harnessl3 skills refresh --json
harnessl3 agent bind --agent codex --session <session-id> --log-file <absolute-jsonl-path> --task <task-id> --json
harnessl3 agent status --json
harnessl3 agent unbind <binding-id> --json
```

agent取codex或claude-code。只读取显式绑定日志，不自动寻找其它项目会话；task可省略。绑定请求身份使用传入的绝对路径规范化文本，首次新绑定另核查真实文件身份；原requestId重试先重放回执，文件或符号链接目标消失也不影响已提交结果。首批格式为Codex0.162.1、Claude Code2.1.212的已核验子集。动态命令、无法匹配结果、缺口和未验证格式保持unknown/partial；不保存聊天、正文、完整命令或输出，不用当前文件补造历史版本。

## 历史与维护

```text
harnessl3 history list --query "关键词" --limit 20 --offset 0 --json
harnessl3 history show <task-id> --batch <batch-id> --json
harnessl3 migrate prototype --from <absolute-source-directory> --worktree <uuid> --dry-run --json
harnessl3 gc --dry-run --json
```

60天从最后一次实际上下文披露活动计期，无读取用创建时间。浏览、复制、技能读取、日志补采或关闭不续期；恰好60天仍可见，超期退出默认检索，已知ID仍可只读。首版不永久删除历史。

原型迁移默认为dry-run，显式`--apply`复制且保留源；旧ID、日期、分类和原始字节不重写，缺失为unknown。旧任务只读，不能向其中追加新的正式上下文请求。GC默认为dry-run，只能清明确可重建且无活动租约的数据；任务、journal、快照、技能、blob和未知文件保留。

## 目标与本机服务

当前目录必须属于已登记工作区；在其它目录调用时指定`--worktree <uuid>`。显式目标与当前已登记工作区冲突会报错，不使用“最近项目”兜底。project/worktree list可以从任何目录查询。

机器数据根优先级为`--data-dir`绝对路径、HARNESSL3_HOME、平台默认目录：Windows LOCALAPPDATA/HarnessL3，macOS ~/Library/Application Support/HarnessL3，Linux XDG_DATA_HOME/harnessl3或~/.local/share/harnessl3。它与所有登记工作区的目录树必须互不包含。

```text
harnessl3 serve status --json
harnessl3 serve stop --json
```

服务按需启动，只监听本机回环动态端口。默认数据根由同一用户的所有项目/任务共享一份常驻服务，没有空闲退出时限；停止服务、进程退出或关机后结束。显式`--data-dir`可隔离测试或独立实例。serve status返回开始时间、scope:user-data-root及lifetime:until-stopped。

普通命令和停止操作不会因单次健康检查失败被拦截。暂时连接失败会自动重连，服务已退出时自动恢复；仍不可用会返回可重试的BUSY。`serve status`可区分running、stopped、draining、unavailable和conflict，并给出具体原因。若写请求报响应丢失且`details.outcome`为`unknown`，先查看任务或原requestId的结果；需要重试时遵守对应命令的幂等约定，保留原requestId，避免重复写入。

web open默认打开浏览器，--no-open返回本机短链接及可原样输出的cardMarkdown，opened:false。每条链接从生成时起有效24小时，可在本机反复打开。清除Cookie或换本机浏览器后，打开原始链接即可重新进入；页面加载后地址栏保留任务地址，复制给自己稍后使用时应保留原始链接。正常重启后仍可使用原始链接。若端口已被占用而服务改用新端口，或链接超期、属于旧的一次性登录格式，请按原任务重新生成链接。仍有效的24小时签名长链接兼容。service与login分别报告运行状态和链接期限。浏览器打开失败时error.details提供链接，CLI仍可使用。
