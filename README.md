# Project Budget for Orca

Give each local Orca project a weekly allocation for Codex, Claude Code and Antigravity. The sidebar follows the active workspace. It shows usage, the project's remaining allowance and the next reset. Panel text follows Orca's language (Korean or English, with English as the fallback). Numbers and dates follow the selected locale.

## Install

Install this checkout with `orca plugin install .`, or enter `minjae9010/weekly-project-budget` in Orca's plugin installer for the latest published release. Review the trusted worker and open **Project Budget**. Requires Orca 1.4.281 or later.

| Agent | Weekly budget | Measurement |
| --- | --- | --- |
| Codex | The active local default account's reported weekly allowance | Estimated project share of changes in account usage, weighted by local session tokens. The worker checks the account about once a minute and handles manual resets. |
| Claude Code | Weekly account allowance reported by Orca | Estimates the project share by weighting account usage by the project’s share of observed local Claude tokens in that provider window. |
| Antigravity | Orca's reported weekly quota for each model group | Estimates project shares of increases observed after installing the Antigravity hooks, weighted by completed local model invocations. |

Select the project and agent. Open **Budget settings** to edit **Project share (%)**. Enter 1–100 for any agent. The default allocation is 20% of that agent’s weekly account allowance. Each agent follows its provider reset time.

Claude Code and Antigravity also show the account usage that Orca already has, including any reported quota windows and reset times. To get it, the worker reads the local endpoint and `authToken` from Orca's `orca-runtime.json` and sends one `accounts.list` request with `refreshUsage: false` only to Orca's local named pipe or Unix socket, so no provider refresh is requested (see [Local data and permissions](#local-data-and-permissions)). Claude can show a waiting message until its next run. Antigravity enforces the project share against each recognized weekly model group and shows the largest estimated share in the project card. Without recent hook activity, quota increases cannot be attributed. The first observation in a window establishes a starting point.

## Enforce limits

Switch between Codex, Claude Code and Antigravity with the agent tabs. Each tab separates the project budget from the overall account usage. With a 20% project share and 4.7% used, 15.3% remains. The Claude all-projects figure combines the estimated shares of mapped local projects. Project Budget enforces individual project limits.

Each agent has its own enforcement switch across local projects. Turning it off keeps tracking usage. When upgrading from the single switch, all three agents start with its previous setting. The worker checks local workspace activity about every five seconds. Orca's hooks can block supported CLI launches and prompts that Orca sends to existing agent terminals, such as orchestration dispatches. Orca can also stop Claude Code tool calls in local terminals when it runs its blocking tool hook. Directly typed input and native chat prompts need the optional agent hooks in runtimes that load them. An already-running request can finish before the next check. SSH, WSL, cloud sessions, additional account homes and other machines need separate accounting.

Select an agent tab in **Project Budget**. If its chat-blocking hooks are missing, the panel shows a registration action and the settings file it will change. After registration it checks the settings again. For pending Codex hooks, review the displayed hooks and approve them in the panel or use `/hooks` in a Codex terminal that uses the same Codex home. The setup controls disappear once the required hooks are configured and any required Codex approvals are confirmed. Reopen an existing chat or terminal to load newly configured hooks.

### Where the native hooks go

The optional hooks are written only to each agent's default user settings file:

| Agent | Settings file |
| --- | --- |
| Codex | `$CODEX_HOME/hooks.json` (default `~/.codex/hooks.json`) |
| Claude Code | `$CLAUDE_CONFIG_DIR/settings.json` (default `~/.claude/settings.json`) |
| Antigravity | `$GEMINI_HOME/config/hooks.json` (default `~/.gemini/config/hooks.json`) |

Project Budget never reads or changes the account profiles that Orca manages inside its own data folder, and it refuses a settings folder located there. Sessions that use an Orca-managed account are limited only by Orca's own launch, prompt and tool checks. Hooks that versions 0.8.4–0.8.7 added to those profiles are left untouched. Once the guard scripts are removed they can no longer run the guard, and the agent reports them as failed hooks without blocking the session. To stop that, delete the handlers that reference `.orca-project-budget` from those profiles' hook files.

Native hooks are loaded by the agent itself, so the agent also runs them in sessions started outside Orca. In those sessions the guard finds no Orca session variables and exits immediately: it does not read the policy, block anything or record any data.

You can also register from a checkout with Node.js on PATH:

```sh
node setup-hooks.mjs codex claude antigravity
```

The command merges dedicated handlers into the selected agents' default user settings and copies a versioned guard into `~/.orca-project-budget`. It preserves other hooks and does not grant trust. In Codex, review the new **UserPromptSubmit** and **PreToolUse** entries in `/hooks`. Restart sessions so the agents load their updated settings. Claude uses **UserPromptSubmit** and **PreToolUse**. Antigravity uses **PostInvocation** to record completed calls and **PreInvocation** and **PreToolUse** to block subsequent model calls or tools. This requires an Antigravity runtime that loads those hooks. A disabled or stale Orca policy lets requests proceed. To use a different Codex home of your own, pass `--codex-home "/absolute/path"`. Paths inside Orca's data folder are rejected.

### Remove the hooks

Use **Remove hooks** on an agent tab, or **Remove all Project Budget hooks** in **Budget settings**. Both ask for confirmation first. From a checkout you can run:

```sh
node setup-hooks.mjs --remove           # every agent
node setup-hooks.mjs --remove codex     # one agent
```

Before Project Budget first changes an agent settings file, it saves a copy next to it as `<file>.orca-project-budget.bak`. Writes keep the file's permissions, and a symbolic link to the settings file is updated at its target instead of being replaced. Removal deletes only the Project Budget handlers (and the plugin's `orca-project-budget` group in Antigravity's `config/hooks.json`), drops hook groups and events it leaves empty and keeps every other hook. It also removes the Codex `hooks.state` approvals that the panel recorded in `~/.orca-project-budget/codex-trust.json`, then deletes the guard scripts in `~/.orca-project-budget` once no settings file refers to them. Approvals you granted yourself with `/hooks` remain under Codex's control. Removing approvals needs Codex to run. If it cannot, the panel says how many approvals are left: fix the Codex executable in **Budget settings** and run the removal again, or delete those entries from `hooks.state` in the Codex `config.toml`. Codex's `/hooks` list may no longer show them once the hook entries are gone. Remove the hooks before uninstalling the plugin. After uninstalling, you can delete the `~/.orca-project-budget` folder, which then holds only the enforcement policy and the Antigravity call log.

In the panel, check that the selected agent's **Enforce limits** switch is on. Saving a project share while enforcement is off keeps collecting usage and leaves requests allowed.

## Local data and permissions

The worker reads local agent session files and keeps usage metadata in memory. The plugin writes its local enforcement policy to `~/.orca-project-budget/policy.json`. Antigravity hooks record a directory, timestamp, model group and hashed invocation identifier in the same folder. Orca plugin storage contains settings, the optional Codex executable path and assigned quota totals. No prompts are recorded by the Antigravity hooks, and the plugin does not publish transcripts. Missing hooks, unobserved account usage, delayed refreshes and different model costs can affect attribution.

**Codex account usage.** The worker runs `codex app-server` and asks the signed-in Codex account for its rate limits. The executable is the absolute path set in **Budget settings** (Codex tab), otherwise the absolute path in the `PROJECT_BUDGET_CODEX_PATH` environment variable, otherwise the first `codex` (`codex.exe` on Windows) found in an absolute `PATH` entry. Relative `PATH` entries are skipped and no shell is used. The plugin does not use the Codex runtime that Orca keeps in its own data folder, and it rejects paths inside that folder. If no executable is found, the panel asks you to set one and nothing is started.

**Claude Code and Antigravity account usage.** To read the usage that Orca already has, the worker opens Orca's runtime metadata file `orca-runtime.json` in Orca's user data folder (`ORCA_USER_DATA_PATH`, or `%APPDATA%\orca` on Windows, `~/Library/Application Support/orca` on macOS and `$XDG_CONFIG_HOME/orca` on Linux). From it the worker takes the local endpoint and the `authToken`, and sends one `accounts.list` request with `refreshUsage: false` about every 30 seconds. The token is sent only to Orca's local named pipe (`\\.\pipe\orca…` on Windows) or Unix socket. On macOS and Linux the metadata file, the socket and its folder must belong to you and be private to you. The token is held only for that request. It is never stored, logged or sent anywhere else, and no provider refresh is requested.

Orca grants only two capabilities: `workspace:read` for project mapping and terminal lookup, and `storage:own` for settings. The launch hook only checks recognized agents in mapped local projects. The enforcement policy file is written only while a Project Budget guard script is installed. Native hook setup, approval and removal run only when you choose them in the panel or run `setup-hooks.mjs`.

## 한국어

에이전트 탭에서 프로젝트 예산과 계정 전체 사용량을 따로 볼 수 있습니다. **예산 설정**에서 에이전트별 프로젝트 배분율을 바꿀 수 있습니다. 세 에이전트 모두 계정 주간 한도를 기준으로 프로젝트 배분율(1~100%)을 설정합니다. Claude Code는 같은 주간 창에서 관측된 로컬 토큰 비중으로 프로젝트 사용률을 추정합니다. **한도 적용**을 끄면 사용량만 집계하며, 계정 전체 또는 프로젝트 합계만으로는 차단하지 않습니다.

채팅 차단 훅이 빠진 에이전트 탭에는 등록 안내와 변경할 설정 파일이 표시됩니다. 등록하면 패널이 설정을 다시 확인합니다. Codex의 승인 대기 훅은 패널에서 검토·승인하거나 같은 Codex 홈을 쓰는 Codex 터미널에서 `/hooks`로 승인할 수 있습니다. 설정이 완료되면 등록·승인 안내가 사라집니다. 기존 채팅이나 터미널에는 다시 열 때 새 훅이 적용됩니다.

네이티브 훅은 각 에이전트의 기본 사용자 설정 파일에만 등록됩니다: Codex는 `$CODEX_HOME/hooks.json`(기본 `~/.codex`), Claude Code는 `$CLAUDE_CONFIG_DIR/settings.json`(기본 `~/.claude`), Antigravity는 `$GEMINI_HOME/config/hooks.json`(기본 `~/.gemini`). Orca가 자체 데이터 폴더에서 관리하는 계정 프로필은 읽거나 수정하지 않으며, 그 안을 가리키는 설정 폴더는 거부합니다. Orca 관리 계정 세션에는 Orca 자체의 실행·요청·도구 검사만 적용됩니다. 0.8.4~0.8.7이 해당 프로필에 추가한 훅은 그대로 두므로, 가드 스크립트를 삭제한 뒤 실패한 훅으로 표시되면 그 프로필의 훅 파일에서 `.orca-project-budget`을 참조하는 핸들러를 삭제하세요.

네이티브 훅은 에이전트가 직접 불러오므로 Orca 밖에서 시작한 세션에서도 실행됩니다. 이 경우 Orca 세션 환경 변수가 없으므로 가드는 정책을 읽거나 차단·기록하지 않고 즉시 종료합니다.

훅은 에이전트 탭의 **훅 제거**, **예산 설정**의 **모든 Project Budget 훅 제거**(둘 다 한 번 더 확인), 또는 `node setup-hooks.mjs --remove [에이전트]`로 한 번에 제거할 수 있습니다. 이 플러그인의 핸들러(Antigravity의 `orca-project-budget` 그룹 포함)만 삭제하고 비게 된 그룹과 이벤트를 정리하며 다른 훅은 유지합니다. 패널이 `~/.orca-project-budget/codex-trust.json`에 기록한 Codex `hooks.state` 승인도 되돌리고, 더 이상 참조되지 않는 `~/.orca-project-budget`의 가드 스크립트를 삭제합니다. `/hooks`에서 직접 승인한 항목은 Codex가 관리합니다. 승인을 지우려면 Codex를 실행해야 하므로, 남은 승인이 표시되면 **예산 설정**에서 Codex 실행 파일을 확인한 뒤 제거를 다시 실행하거나 Codex `config.toml`의 `hooks.state`에서 해당 항목을 지우세요. 설정 파일을 처음 수정하기 전에는 같은 폴더에 `<파일>.orca-project-budget.bak` 백업을 만들고, 파일 권한과 심볼릭 링크를 유지합니다. 플러그인을 삭제하기 전에 훅을 제거하세요. 플러그인 삭제 후에는 정책 파일과 Antigravity 호출 기록만 남은 `~/.orca-project-budget` 폴더를 삭제해도 됩니다.

Codex 사용률은 **예산 설정**(Codex 탭)에서 지정한 절대 경로, `PROJECT_BUDGET_CODEX_PATH` 환경 변수의 절대 경로, 또는 `PATH`의 절대 경로 항목에서 찾은 `codex`(Windows는 `codex.exe`)로 셸 없이 `codex app-server`를 실행해 조회합니다. Orca 데이터 폴더의 내장 Codex 런타임은 사용하지 않습니다.

Claude Code·Antigravity 계정 사용량은 Orca 사용자 데이터 폴더의 `orca-runtime.json`에서 로컬 엔드포인트와 `authToken`을 읽어 `accounts.list` 요청(`refreshUsage: false`)으로 가져옵니다. 토큰은 Orca의 로컬 명명된 파이프(Windows) 또는 Unix 소켓으로만 전송되며 저장·로그 기록·외부 전송되지 않습니다.

플러그인은 `workspace:read`(프로젝트 매핑과 터미널 확인)와 `storage:own`(설정 저장) 권한만 요청합니다. 정책 파일은 가드 스크립트가 설치되어 있을 때만 기록합니다.

## Check a checkout

```sh
orca plugin types .
orca plugin validate .
orca plugin test .
orca plugin check .
```
