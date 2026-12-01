# HarnessL3 安装与更新

按本文从 GitHub 安装或更新 **`harnessl3`** 命令，并将 [运行时 skill](agent-skills/harnessl3/SKILL.md) 及其参考附件安装到 Codex 和 Claude Code 的全局技能目录。让 agent 阅读本页即可执行安装。日常调用见 [CLI 使用说明](docs/USAGE.md)。

运行时 skill 引导 agent 为任务选择上下文与技能，并在连续任务中复用选择。首次使用前，请新建或刷新宿主会话。

## 安装来源与前提

- GitHub 仓库：<https://github.com/LChJo/HarnessL3>。
- Windows、macOS、Linux 从源码安装均需 **Node.js >=24.12.0 且 <25**、随附 npm、Git，以及 GitHub/npm registry 网络访问。普通目录运行只需对应 Node.js；Git 项目运行仍需 Git。已有安装包可通过 npm 安装，无需为普通目录另建 Git 仓库。先运行 `node --version`、`npm --version`、`git --version`；缺少依赖时先安装，不忽略引擎约束。
- npm 全局 prefix 必须可写，并将其命令目录加入 PATH；不要自动使用管理员权限。私有仓库需要使用机器已有的 GitHub 认证，不能将凭证写入命令或日志。

**首次安装和更新使用同一段命令**。脚本在独立临时目录下载源码、安装依赖、构建并全局安装 CLI，再从安装包复制运行时 skill，并在原宿主环境完成实际命令、服务及隔离任务验收。若由 agent 执行，明确要求安装/更新后应实际完成这些步骤，不只提供命令；确认失败环节、按授权恢复并重新验证。显式选定本地安装包时，沿用备份、停止、全局安装、复制和完整验收步骤，仅用指定包替换下载、构建和打包。

## Windows：PowerShell

将以下代码作为一个脚本块执行。使用 `npm.cmd` 避免依赖 PowerShell 的 npm.ps1 执行策略。

```powershell
& {
    $ErrorActionPreference = 'Stop'
    function Invoke-L3Step([string]$Executable, [string[]]$Arguments) {
        & $Executable @Arguments
        if ($LASTEXITCODE -ne 0) { throw "$Executable failed: $LASTEXITCODE" }
    }
    Invoke-L3Step node @('-e', 'const [a,b]=process.versions.node.split(/\./).map(Number); process.exit(a===24 && b>=12 ? 0 : 1)')
    $ref = 'main'
    $stage = Join-Path ([IO.Path]::GetTempPath()) ('harnessl3-install-' + [guid]::NewGuid())
    New-Item -ItemType Directory -Path $stage | Out-Null
    Write-Host "Install workspace: $stage"
    Invoke-L3Step git @('clone', '--depth', '1', '--single-branch', '--branch', $ref, 'https://github.com/LChJo/HarnessL3.git', (Join-Path $stage 'source'))
    Push-Location (Join-Path $stage 'source')
    try {
        $sourceCommit = (& git rev-parse HEAD).Trim()
        if ($LASTEXITCODE -ne 0) { throw 'Cannot identify the downloaded source commit' }
        Invoke-L3Step npm.cmd @('ci', '--include=dev', '--ignore-scripts', '--no-audit', '--no-fund')
        Invoke-L3Step npm.cmd @('run', 'build')
        Invoke-L3Step npm.cmd @('pack', '--ignore-scripts', '--pack-destination', $stage)
        $packages = @(Get-ChildItem -LiteralPath $stage -Filter 'harnessl3-*.tgz' -File)
        if ($packages.Count -ne 1) { throw 'Expected exactly one HarnessL3 package' }
        $prefix = (& npm.cmd prefix -g).Trim()
        if ($LASTEXITCODE -ne 0) { throw 'Cannot resolve npm global prefix' }
        $modules = (& npm.cmd root -g).Trim()
        if ($LASTEXITCODE -ne 0) { throw 'Cannot resolve installed package root' }
        $installed = Join-Path $modules 'harnessl3'
        if (Test-Path -LiteralPath (Join-Path $installed 'package.json')) {
            $previous = Join-Path $stage 'previous'
            New-Item -ItemType Directory -Path $previous | Out-Null
            Invoke-L3Step npm.cmd @('pack', $installed, '--ignore-scripts', '--pack-destination', $previous)
            Write-Host "Previous package: $previous"
        }
        $binary = Join-Path $prefix 'harnessl3.cmd'
        if (Test-Path -LiteralPath $binary) {
            Invoke-L3Step $binary @('serve', 'stop', '--json')
        }
        Invoke-L3Step npm.cmd @('install', '-g', $packages[0].FullName, '--omit=dev', '--ignore-scripts', '--no-audit', '--no-fund')
        Invoke-L3Step $binary @('--version')
        Invoke-L3Step $binary @('--help')
        $skillCopy = (& node (Join-Path $modules 'harnessl3/scripts/install-agent-skills.mjs'))
        if ($LASTEXITCODE -ne 0) { throw 'Runtime skill copy failed; inspect the actual installer diagnostics' }
        $skillResult = ($skillCopy -join "`n") | ConvertFrom-Json
        if (-not $skillResult.ok -or @($skillResult.results).Count -ne 2) { throw 'Runtime skill copy incomplete' }
        [IO.File]::WriteAllText((Join-Path $stage 'skill-copy.json'), ($skillCopy -join "`n"), [Text.UTF8Encoding]::new($false))
    } finally {
        Pop-Location
    }
    $verificationFile = Join-Path $stage 'verification.json'
    Invoke-L3Step node @((Join-Path $modules 'harnessl3/scripts/verify-install.mjs'), '--mode', 'full', '--expected-commit', $sourceCommit, '--report', $verificationFile)
    $verified = Get-Content -Raw -Encoding UTF8 $verificationFile | ConvertFrom-Json
    if (-not $verified.ok -or $verified.pathCheck -ne 'passed' -or $verified.smoke.status -ne 'passed') { throw 'Full installation verification is incomplete' }
    $resolved = Get-Command harnessl3 -ErrorAction Stop
    if ($resolved.CommandType -notin @('Application', 'ExternalScript') -or -not $resolved.Source) { throw 'PATH harnessl3 is shadowed by a shell alias or function' }
    $pathVersion = (& harnessl3 --version)
    if ($LASTEXITCODE -ne 0 -or ($pathVersion -join "`n").Trim() -ne $verified.build.packageVersion) { throw 'PATH harnessl3 version mismatch' }
    $pathHelp = (& harnessl3 --help)
    if ($LASTEXITCODE -ne 0) { throw 'PATH harnessl3 help failed' }
    $expectedHelp = (& $binary --help)
    if ($LASTEXITCODE -ne 0 -or ($pathHelp -join "`n") -cne ($expectedHelp -join "`n")) { throw 'PATH harnessl3 build/help mismatch' }
    $statusText = (& harnessl3 serve status --json)
    if ($LASTEXITCODE -ne 0) { throw 'PATH harnessl3 service check failed' }
    $status = ($statusText -join "`n") | ConvertFrom-Json
    if (-not $status.ok -or $status.data.result.state -ne 'running' -or $status.data.result.instanceId -ne $verified.service.instanceId -or $status.data.result.build.runtimeHash -ne $verified.build.runtimeHash) { throw 'PATH harnessl3 service identity mismatch' }
    $rpcText = (& harnessl3 project list --json)
    if ($LASTEXITCODE -ne 0) { throw 'PATH harnessl3 RPC failed' }
    $rpc = ($rpcText -join "`n") | ConvertFrom-Json
    if (-not $rpc.ok -or $rpc.data.operation -ne 'project list' -or $rpc.data.status -ne 'complete') { throw 'PATH harnessl3 RPC incomplete' }
    [IO.File]::WriteAllText((Join-Path $stage 'shell-path.json'), ([ordered]@{ok=$true; command=$resolved.Source; version=$verified.build.packageVersion; runtimeHash=$verified.build.runtimeHash; instanceId=$verified.service.instanceId} | ConvertTo-Json), [Text.UTF8Encoding]::new($false))
    Write-Host "Installed and verified command: $($resolved.Source)"
}
```

## macOS / Linux：Bash

在 Bash 中执行以下整个脚本块；括号将目录和变量变更限制在子 shell。

```bash
(
    set -euo pipefail
    node -e 'const [a,b]=process.versions.node.split(/\./).map(Number); process.exit(a===24 && b>=12 ? 0 : 1)'
    original_cwd=$(pwd -P)
    ref='main'
    stage=$(mktemp -d "${TMPDIR:-/tmp}/harnessl3-install-XXXXXXXX")
    printf 'Install workspace: %s\n' "$stage"
    git clone --depth 1 --single-branch --branch "$ref" \
        https://github.com/LChJo/HarnessL3.git "$stage/source"
    cd "$stage/source"
    source_commit=$(git rev-parse HEAD)
    npm ci --include=dev --ignore-scripts --no-audit --no-fund
    npm run build
    npm pack --ignore-scripts --pack-destination "$stage"
    packages=("$stage"/harnessl3-*.tgz)
    test "${#packages[@]}" -eq 1
    test -f "${packages[0]}"
    prefix=$(npm prefix -g)
    package_root="$(npm root -g)/harnessl3"
    if test -f "$package_root/package.json"; then
        mkdir "$stage/previous"
        npm pack "$package_root" --ignore-scripts --pack-destination "$stage/previous"
        printf 'Previous package: %s\n' "$stage/previous"
    fi
    binary="$prefix/bin/harnessl3"
    if test -x "$binary"; then
        "$binary" serve stop --json
    fi
    npm install -g "${packages[0]}" --omit=dev --ignore-scripts --no-audit --no-fund
    "$binary" --version
    "$binary" --help
    node "$package_root/scripts/install-agent-skills.mjs" > "$stage/skill-copy.json"
    node -e 'const r=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")); if(!r.ok||r.results.length!==2) process.exit(1)' "$stage/skill-copy.json"
    cd "$original_cwd"
    hash -r
    node "$package_root/scripts/verify-install.mjs" --mode full --expected-commit "$source_commit" --report "$stage/verification.json"
    resolved=$(command -v harnessl3)
    test -x "$resolved"
    path_version=$(harnessl3 --version)
    expected_version=$("$binary" --version)
    test "$path_version" = "$expected_version"
    path_help=$(harnessl3 --help)
    expected_help=$("$binary" --help)
    test "$path_help" = "$expected_help"
    harnessl3 serve status --json | node -e 'const fs=require("fs"),s=JSON.parse(fs.readFileSync(0,"utf8")),v=JSON.parse(fs.readFileSync(process.argv[1],"utf8")); if(!v.ok||v.pathCheck!=="passed"||v.smoke.status!=="passed"||!s.ok||s.data.result.state!=="running"||s.data.result.instanceId!==v.service.instanceId||s.data.result.build.runtimeHash!==v.build.runtimeHash) process.exit(1)' "$stage/verification.json"
    harnessl3 project list --json | node -e 'const r=JSON.parse(require("fs").readFileSync(0,"utf8")); if(!r.ok||r.data.operation!=="project list"||r.data.status!=="complete") process.exit(1)'
    node -e 'const fs=require("fs"),v=JSON.parse(fs.readFileSync(process.argv[1],"utf8"));fs.writeFileSync(process.argv[2],JSON.stringify({ok:true,command:process.argv[3],version:v.build.packageVersion,runtimeHash:v.build.runtimeHash,instanceId:v.service.instanceId},null,2)+"\n")' "$stage/verification.json" "$stage/shell-path.json" "$resolved"
    printf 'Installed and verified command: %s\n' "$resolved"
)
```

安装后的命令不依赖临时源码目录。`verification.json` 记录源提交、依赖锁指纹、实际运行文件指纹、PATH 命令、服务构建身份、RPC 和隔离任务验证；`shell-path.json` 记录原宿主shell实际执行的命令与版本、服务身份。`--version` 保留包版本，`--help` 另显示构建源提交。只有两份检查均成功、技能复制已核对，才输出安装完成。安装脚本不静默修改永久PATH；若裸命令失败或有旧命令遮蔽，按实际 `Get-Command harnessl3 -All` / `type -a harnessl3` 和 npm prefix 修复，回到原宿主重跑验证。需要保留验证凭据和回滚包时，请先将它们存放到项目源码以外的长期位置，再回收本次临时目录。

## 运行时 skill 的复制与调用

安装脚本最后显式运行包内的 `scripts/install-agent-skills.mjs`，复制单独分发的整个 `agent-skills/harnessl3/`（含 `SKILL.md` 和 `references/`），不使用 npm postinstall。默认目标为：

| 宿主 | 全局 skill 文件 |
| --- | --- |
| Codex | `~/.agents/skills/harnessl3/SKILL.md` |
| Claude Code | `~/.claude/skills/harnessl3/SKILL.md`；设置 `CLAUDE_CONFIG_DIR` 时使用该目录下的 `skills/harnessl3/SKILL.md` |

Codex 使用当前官方的[用户级技能目录](https://learn.chatgpt.com/docs/build-skills#where-codex-loads-local-skills)，Claude Code 使用其[个人技能目录](https://code.claude.com/docs/en/skills#choose-where-skills-load)。Windows 的 `~` 对应当前用户主目录。尚未安装宿主也会创建目标目录；不会自动安装或启动宿主。

Codex 统一使用 `~/.agents/skills`。仅在用户明确指定其它自定义技能根时，给最后的复制命令加上 `--codex-skills-dir <全局skills绝对路径>`；Claude Code 可用 `--claude-skills-dir <全局skills绝对路径>` 覆盖。可单独重跑这一步，例如：

```text
node <已安装harnessl3包绝对路径>/scripts/install-agent-skills.mjs --codex-skills-dir <Codex全局skills绝对路径> --claude-skills-dir <Claude全局skills绝对路径>
```

复制程序输出 JSON：`ok:true` 时，两条 `results` 分别给出主入口路径、目录级 `installed` / `unchanged` / `updated`，以及 `files` 中的每文件结果；每次成功后都会核对主入口和全部附件字节。更新已有文件前，将原字节按相对路径备份到 skills 根的同级 `.harnessl3-skill-backups/<UUID>/`，对应文件结果给出 `backup` 路径；其它 skill 和未被本包覆盖的用户附件保留。备份不放进技能扫描目录，避免出现重复 skill。写入前核查整个待复制文件清单；目标 skill 或附件路径是 symlink/junction 时，程序报错保留原件，先核对该路径的用途，不跟随链接替换。

退出码非0或 `ok:false` 时不要报告“两宿主接入完成”；`results` 只包含已经完成的宿主复制，`current.files` 列出失败宿主中已核对完成的文件，可按错误修正目录后重跑。CLI 可能已安装成功，skill 复制仍可能失败，需分别报告。

新建或刷新宿主会话后，Codex 可用 `$harnessl3`，Claude Code 可用 `/harnessl3`，也可按描述自动发现。示例请求：“用 harnessl3 取得当前项目上下文，完成这个修复，并核验源码与模型同步。”如果会话中找不到 skill，先检查上表中的文件是否存在，再刷新会话。

skill 的安装更新、项目接入、运行细节与子任务说明位于 `references/`，由 agent 按需读取。具体命令参数可通过 `harnessl3 --help` 逐层查看。运行时 skill 与 Skill Hub 中的普通技能分开存放。

## 更新、验证与故障处理

### 在受限 agent 中运行

安装授权与宿主执行权限分开。安装会写入实际 npm prefix、上表中的宿主技能根及同级备份目录；运行需要读取包和参考文件，访问原机器数据根、当前项目及所选技能的实际路径，并连接本机回环服务；首次启动服务还需要创建本机服务进程。请按失败的具体命令、路径或回环访问，在宿主允许的审批机制中授权。无需全面放开沙箱，也不要把整个用户目录设为可写。宿主禁止审批或没有审批工具时，agent应说明被阻塞的步骤，继续可独立执行的工作。

若报错为 `Failed to create unified exec process`、`sandbox provisioning failed` 或 `helper_sandbox_lock_failed`，命令尚未启动，L3 无法输出错误封套或触发宿主审批。先用一个无关的简单命令确认宿主是否能启动进程，并检查宿主有效权限配置和该错误路径的系统权限；仅测试命令启动成功后，再重试原 L3 步骤。参考文件可用宿主已允许的文件读取工具读取。修复宿主启动故障应按宿主自身的设置/支持流程处理；L3 不自动重装、修改 `.codex` ACL 或关闭整个沙箱。Codex 的权限与审批为两层控制，相关排查见[官方 Windows 沙箱说明](https://learn.chatgpt.com/docs/windows/windows-sandbox)和[审批说明](https://learn.chatgpt.com/docs/agent-approvals-security)。

若 L3 已启动并返回 `IO_ERROR`、`details.reason:"permission-denied"`，核对 `systemCode` 及可用的 `path` / `syscall`，按实际操作处理沙箱或系统权限；该错误本身不能判定是哪一层拒绝。技能复制失败同样保留这些字段及已完成的 `results/current`。不要更换 `--data-dir`、删除锁、技能或历史来绕过权限；新数据根会得到另一套服务与档案。若写请求执行结果不明，先核对原 requestId 回执，再决定是否重试。普通终端或全面放开权限后的成功，不等于受限宿主已通过验收。

### 更新与验证

1. 更新前确认原安装所用的 Node/npm prefix 和数据根。若显式使用多个 `--data-dir`，先分别执行旧 CLI 的 `serve stop --data-dir <绝对路径> --json`；脚本只停止默认或 `HARNESSL3_HOME` 指向的数据根中的服务。
2. 重新执行本平台脚本，同时更新 CLI 与运行时 skill。更新期间暂缓其它 agent 对同一安装的调用；后续 CLI 调用按需启动新服务。
3. 在原工作目录执行 `harnessl3 --version` 和 `harnessl3 --help`，确认 PATH 命令与脚本输出一致，构建源提交符合下载记录。Windows 用 `Get-Command harnessl3 -All`，macOS/Linux 用 `type -a harnessl3` 排查多个安装。找不到命令时，将 Windows 的 `npm prefix -g` 或 macOS/Linux 的 `$(npm prefix -g)/bin` 加入 PATH，或使用脚本输出的绝对命令路径。
4. 检查运行时 skill 复制结果，确认两个宿主都返回成功，再新建或刷新宿主会话。

完整运行时验证使用 `--mode full`，先核对 PATH 版本与完整帮助，再启动或复用当前数据根的服务，核对实际运行构建及 PATH 命令连接的同一服务并执行只读 RPC。随后在独立临时普通目录及独立数据根中运行机械任务链：init夹具、task start/select、精确上下文、所选技能原字节读取、签发no-open链接、close和原handoff比较；不改用户项目或真实任务、技能库及数据根，不打开浏览器。正常停止夹具服务后回收成功夹具，失败保留目录和具体阶段，不强制删除。只有 `ok:true`、`pathCheck:passed`、`smoke.status:passed` 且原宿主裸命令复验通过才算完整安装验收。缺省 `basic` 模式保留轻量包/服务诊断，不等于完整验收。默认总等待上限120秒（另留最多15秒用于安全停止隔离夹具），可通过验证工具的 `--timeout-ms <毫秒>` 调整，最长600秒。初始化中的活锁显示 `unavailable` 和 `startup-in-progress`，应等待同一启动进程；不要删除锁或强杀未知进程。进度写入 stderr，最终只输出一个 JSON 结果。`checks` 仅列成功阶段；验证失败不意味着包替换或技能复制未发生。

服务运行状态与后台档案恢复进度分别记录。控制端点运行不表示每个工作区都已完成恢复；已知任务的历史交接以原包比较结果为准，失败或未检查范围保留在报告中。

更新前已有明确的 L3 任务时，在停止旧服务前将 `task handoff <实际taskId> --json` 的完整结果以 UTF-8 保存到项目外。更新后回到该任务所属的原工作目录，执行：

```text
node <已安装harnessl3包绝对路径>/scripts/verify-install.mjs --mode full --handoff-before <更新前handoff.json> --report <本机核验结果.json>
```

显式数据根加上 `--data-dir <原绝对路径>`。工具按该结果中的真实 task/worktree ID 只读恢复并比较上下文包、技能计划与版本绑定，不创建任务、不续期。成功返回 `historyCheck:"matched-before-update"`；未提供旧包时返回 `"not-requested"`，不能据此声称历史交接已核验。响应丢失或归档读取失败会保留错误，不自动重发业务请求。

任一步失败即停止，保留报错和临时目录。下载失败时检查网络和已有 GitHub 认证，构建失败时检查 Node.js 版本。安装失败后，重新检查现有 `harnessl3` 命令是否可用；修复问题后重跑脚本。需要回退时，先确认相应服务已停止，再用 `npm install -g <previous中实际旧包.tgz> --omit=dev --ignore-scripts --no-audit --no-fund` 恢复 CLI；从旧包重新复制运行时 skill，按该版本能力重新核验。回退包不回写或恢复历史数据，旧版本不支持当前格式时保留数据并报告版本错误。

更新程序保留原机器数据根（`HARNESSL3_HOME` 或系统默认位置）、项目 `.harness`、任务/快照/历史和用户技能。不要删除数据根、执行 GC/迁移或重置技能库来完成更新。默认 `skills` 可能是 symlink/junction，同级 `.skills-library-<UUID>` 是活动用户内容，也必须保留；更新包不会覆盖已有技能库。存储边界见[存储规格](docs/spec/storage.md)。

## 安装后进入用户项目

安装成功不等于已经初始化项目。只有用户要求接入某个项目时，才在该**已有普通目录或 Git worktree** 中执行：

```text
harnessl3 init --name "项目名称" --json
harnessl3 model validate --json
```

`init` 会创建缺失的项目上下文文件并登记当前 worktree，不创建或切换 Git 分支。接着按 [CLI 使用说明](docs/USAGE.md)执行任务选择和读取；只有需要浏览器界面时才执行 `harnessl3 web open`。
