# Project Budget for Orca

Give each local Orca project a weekly allocation for Codex, Claude Code and Antigravity. The sidebar follows the active workspace. It shows usage, the project's remaining allowance and the next reset. Panel text follows Orca's language (Korean or English, with English as the fallback). Numbers and dates follow the selected locale.

## Install

Install this checkout with `orca plugin install .`, or enter `minjae9010/weekly-project-budget` in Orca's plugin installer for the latest published release. Review the trusted worker and open **Project Budget**. Requires Orca 1.4.281 or later.

| Agent | Weekly budget | Measurement |
| --- | --- | --- |
| Codex | The active local default account's reported weekly allowance | Estimated project share of changes in account usage, weighted by local session tokens. The worker checks the account about once a minute and handles manual resets. |
| Claude Code | User-defined token total, shared across projects | Input, output, cache creation and cache read tokens in local assistant messages. Repeated message IDs count once. |
| Antigravity | Orca's reported weekly quota for each model group | Estimates project shares of increases observed after installing the Antigravity hooks, weighted by completed local model invocations. |

Select the project and agent. Open **Budget settings** to edit **Project share (%)**. For Claude, set **Weekly tokens across all projects** first. For example, a 100,000-token total and a 20% share allocate 20,000 tokens to that project. The defaults are a 20% project share and a zero token total for Claude. A zero total leaves Claude in tracking mode. The week for Claude's project budget begins at local midnight on Monday. Codex and Antigravity follow their provider reset times.

Claude Code and Antigravity also show the account usage that Orca already has, including any reported quota windows and reset times. The worker reads the current snapshot through the local Orca runtime without requesting a provider refresh. Claude can show a waiting message until its next run. Antigravity enforces the project share against each recognized weekly model group and shows the largest estimated share in the project card. Without recent hook activity, quota increases cannot be attributed. The first observation in a window establishes a starting point.

## Enforce limits

Switch between Codex, Claude Code and Antigravity with the agent tabs. Each tab separates the project budget from the overall account usage. With a 20% project share and 4.7% used, 15.3% remains. For Claude Code the reference is the weekly budget you set, and **All local projects** combines usage from mapped projects for display. Project Budget enforces individual project limits, not the account or all-projects total. Raw token amounts are only needed in Claude's **Budget settings**.

Each agent has its own enforcement switch across local projects. Turning it off keeps tracking usage. When upgrading from the single switch, all three agents start with its previous setting. The worker checks local workspace activity about every five seconds. Orca's hooks can block supported CLI launches and prompts that Orca sends to existing agent terminals, such as orchestration dispatches. Orca can also stop Claude Code tool calls in local terminals when it runs its blocking tool hook. Directly typed input and native chat prompts need the optional agent hooks in runtimes that load them. An already-running request can finish before the next check. SSH, WSL, cloud sessions, additional account homes and other machines need separate accounting.

Select an agent tab in **Project Budget**. If its chat-blocking hooks are missing, the panel shows a registration action for the default and existing local Orca-managed profiles. After registration it checks the settings again. For pending Codex hooks, review the displayed hooks and approve them in the panel or use `/hooks` in the matching Codex terminal. The setup controls disappear once the required hooks are configured and any required Codex approvals are confirmed. Reopen an existing chat or terminal to load newly configured hooks.

You can also register from a checkout with Node.js on PATH:

```sh
node setup-hooks.mjs codex claude antigravity
```

The command merges dedicated handlers into the selected agents' user hook files and copies a versioned guard into `~/.orca-project-budget`. It preserves other hooks and does not grant trust. In Codex, review the new **UserPromptSubmit** and **PreToolUse** entries in `/hooks`. Restart sessions so the agents load their updated settings. Claude uses **UserPromptSubmit** and **PreToolUse**. Antigravity uses **PostInvocation** to record completed calls and **PreInvocation** and **PreToolUse** to block subsequent model calls or tools. This requires an Antigravity runtime that loads those hooks. A disabled or stale Orca policy lets requests proceed. To remove the hooks, remove the plugin's handlers referencing `.orca-project-budget` from the corresponding agent settings and the `orca-project-budget` group from Antigravity's `config/hooks.json`.

For an Orca Codex chat using a managed account, install and review the hooks in that chat's Codex home. Pass the managed account home explicitly when running setup from another terminal:

```sh
node setup-hooks.mjs codex --codex-home "/absolute/path/to/the/account/home"
```

In the panel, check that the selected agent's **Enforce limits** switch is on. Saving a project share while enforcement is off keeps collecting usage and leaves requests allowed.

## Local data and permissions

The worker reads local agent session files and keeps usage metadata in memory. Codex account usage is queried through the signed-in Codex app server. The plugin writes its local enforcement policy to `~/.orca-project-budget/policy.json`. Antigravity hooks record a directory, timestamp, model group and hashed invocation identifier in the same folder. Orca plugin storage contains settings and assigned quota totals. No prompts are recorded by the Antigravity hooks, and the plugin does not publish transcripts. Missing hooks, unobserved account usage, delayed refreshes and different model costs can affect attribution.

Orca requests workspace read access for project mapping, private storage for settings, and terminal control to close previously registered terminals from older versions. The launch hook only checks recognized agents in mapped local projects. The optional hook setup requires separate action.

## 한국어

에이전트 탭에서 프로젝트 예산과 계정 전체 사용량을 따로 볼 수 있습니다. **예산 설정**에서 에이전트별 프로젝트 배분율을 바꿀 수 있습니다. Codex와 Antigravity의 프로젝트 사용률은 추정치이며, Claude Code는 직접 설정한 주간 토큰 예산을 사용합니다. **한도 적용**을 끄면 사용량만 집계하며, 계정 전체 또는 프로젝트 합계만으로는 차단하지 않습니다.

채팅 차단 훅이 빠진 에이전트 탭에는 등록 안내가 표시됩니다. 등록하면 패널이 로컬 프로필 설정을 다시 확인합니다. Codex의 승인 대기 훅은 패널에서 검토·승인하거나 같은 계정의 Codex 터미널에서 `/hooks`로 승인할 수 있습니다. 설정이 완료되면 등록·승인 안내가 사라집니다. 기존 채팅이나 터미널에는 다시 열 때 새 훅이 적용됩니다.

## Check a checkout

```sh
orca plugin types .
orca plugin validate .
orca plugin test .
orca plugin check .
```
