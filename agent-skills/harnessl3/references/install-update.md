# Installation and updates

Read for an explicit installation, update or installation-verification request, even when the CLI already works, or for a missing/incompatible CLI. Ordinary task/context/sync calls do not require this reference. If given this skill directory and asked to install, use the real installation route below rather than only describing commands or starting an ordinary L3 task.

## Establish what is missing

When not already known, check the relevant prerequisites:

```text
node --version
npm --version
harnessl3 --version
```

Requires Node.js >=24.12.0 and <25 and npm. Git is needed for source installation and managed Git projects; plain-directory runtime does not require it. A missing command is an installation issue, not an uninitialized project. If installation was not authorized, explain what is missing and offer to install; do not change the machine silently. While awaiting an answer, do independent work only. Reuse existing explicit authorization.

Check git --version only when source installation or a managed Git target actually requires it.

## Use the maintained installation guide

Installation requires writes outside the project: the actual npm prefix, selected host skill roots and their sibling backup directories. Request the specific installer command/paths through host approval only if the current host/policy permits it; user consent to install is not an OS or sandbox grant. If approval is unavailable or denied, report which stage is blocked and continue independent work. A host process-creation failure means the installer never ran; use the main skill's host-startup recovery, not a full-access requirement. Package, skill-copy and service/RPC verification results remain separate.

The repository-root INSTALL.md is the single maintained procedure; do not maintain a second installer here.

- For an existing global package, locate harnessl3/INSTALL.md with npm root -g. Use it only if its procedure still matches the intended GitHub source; updates use that source's current guide.
- If the user supplies an actual HarnessL3 checkout or the `agent-skills/harnessl3` directory within it, locate and read the maintained `INSTALL.md` at that checkout root. Check the package identity and requested source; otherwise use the current upstream guide.
- If unavailable or outdated, retrieve and read the [GitHub guide](https://github.com/LChJo/HarnessL3/blob/main/INSTALL.md), or its [raw Markdown](https://raw.githubusercontent.com/LChJo/HarnessL3/main/INSTALL.md), with available web/file tools. Download outside the user's project.
- Run the guide's complete PowerShell or Bash procedure for the actual platform: isolated temporary clone, npm ci, build, package, global installation, copying the entire runtime skill with references, and full verification in the original host environment. Explicit install/update authorization covers ordinary installation steps; resolve real missing prerequisites and narrowly scoped permission requirements instead of ending at a command list.

For an existing package explicitly chosen by the user, follow the same guide's backup, stop, global installation, skill-copy and full-verification stages; use that package in place of the clone/build/pack steps. Do not skip the verification or replace the original service's data root. A verification-only request performs checks without replacing an installation.

Resolve real paths through npm prefix/root; never execute placeholders. Default targets are ~/.agents/skills/harnessl3 for Codex and ~/.claude/skills/harnessl3 for Claude Code, or CLAUDE_CONFIG_DIR/skills/harnessl3. Copying files and the host actually loading them are separate observations. Do not launch the host.

## Preserve data and check the actual update

Before updating, capture any existing task handoff while the old service is reachable, using its actual taskId. Write the full response as UTF-8 outside the worktree; preserve it as the before-update original. An envelope requestId or timestamp is not a taskId.

Stop the old service for the actual data root with harnessl3 serve stop --json; handle explicit --data-dir roots separately. Preserve npm prefix, machine data, project .harness, all user skills, the active .skills-library-<UUID> entity and all history. Updates do not require GC, migration or project reinitialization. BUSY/startup-in-progress means wait for the same owner, not successful stop; do not remove a live lock or force unknown processes.

After installation, require the following distinct evidence in the current host before declaring installation complete:

1. The actual installed package and runtime fingerprint, its intended version/build, and successful copy results for the entire runtime skill and references to the selected host roots. For verification-only requests, compare every shipped runtime skill file byte-for-byte with the actual selected host copies without reinstalling or modifying them.
2. Run the installed `scripts/verify-install.mjs --mode full` as documented in INSTALL.md. Require `ok:true`, `pathCheck:passed`, `smoke.status:passed`, and its actual checks; this validates the PATH-resolved command, the resident service build and RPC, and a separate synthetic task cycle (init fixture, context/skill selection, archived skill bytes, signed no-open Web link, close, handoff). The fixture must not register a user project or change the original data root; only the isolated fixture is cleaned up after confirmed stop.
3. In the original shell/work directory, actually run bare `harnessl3 --version`, `harnessl3 --help`, `harnessl3 serve status --json` and `harnessl3 project list --json`; compare the version, help, service instance and build with the verified install. A missing/shadowed PATH command or host permission failure leaves installation incomplete even if the absolute package executable works. Inspect the actual npm prefix/command resolution and recover within authorization; do not silently change persistent shell or system settings.
4. If updating a known existing task, compare the saved handoff in the original task worktree using the installed verifier's `--handoff-before <actual-UTF-8-file>` with the original `--data-dir` if any. Only `historyCheck:matched-before-update` confirms that comparison; missing input means `not-requested`. Do not replace the original with the new response or resend unknown business writes.

The basic verification mode is for package/service diagnosis, not a substitute for full installation acceptance. The isolated lifecycle is mechanical, not semantic onboarding of a user's project. Record the actual host skill-copy and CLI checks separately from whether a refreshed/new session has actually loaded the skill. If the original host cannot execute commands, explain the exact limitation; do not use success in another shell as proof of that host.

Retain failures and actual completed scope. The installer retains the previous package in its temporary previous directory and reports per-file skill backup paths. Refresh or start a new host session to load updated skill instructions, then resume the original operation without recursively starting a setup task.
