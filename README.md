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

The overview shows weekly usage, project limit and remaining budget as percentages of the same weekly total. With a 20% project share and 4.7% used, 15.3% remains. For Claude Code the reference is the weekly budget you set, and **All local projects** combines usage from mapped projects. Raw token amounts are only needed in Claude's **Budget settings**.

Each agent has its own enforcement switch across local projects. Turning it off keeps tracking usage. When upgrading from the single switch, all three agents start with its previous setting. The worker checks local workspace activity about every five seconds. Orca's launch hook checks supported agent terminal launches. For prompts and tool calls within existing CLI sessions and native chats that run the agent's own hooks, install the optional native hooks. An already-running request can finish before the next check. SSH, WSL, cloud sessions, additional account homes and other machines need separate accounting.

From a checkout of this release, with Node.js on PATH, run the following command for the agents you use:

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

**Project Budget**의 **예산 설정**에서 에이전트별 프로젝트 배분율을 바꿀 수 있습니다. Codex와 Antigravity의 프로젝트 사용률은 추정치입니다. Antigravity는 훅으로 기록한 모델 호출에 계정 사용률 증가분을 배분하고, Claude Code는 직접 설정한 주간 토큰 예산을 사용합니다. **한도 적용** 스위치를 끄면 사용량만 집계합니다. 새 CLI 실행은 Orca 훅으로 막고 기존 세션의 다음 호출을 막으려면 위의 에이전트별 훅을 설치하세요.

## Check a checkout

```sh
orca plugin types .
orca plugin validate .
orca plugin test .
orca plugin check .
```
