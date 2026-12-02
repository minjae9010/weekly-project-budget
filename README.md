# Project Budget for Orca

Give each local Orca project a weekly allocation for Codex, Claude Code and Gemini CLI. The sidebar follows the active workspace. It shows usage, the project's remaining allowance and the next reset. Panel text follows Orca's language (Korean or English, with English as the fallback). Numbers and dates follow the selected locale.

## Install

Install this checkout with `orca plugin install .`, or enter `minjae9010/weekly-project-budget` in Orca's plugin installer for the latest published release. Review the trusted worker and open **Project Budget**. Requires Orca 1.4.281 or later.

| Agent | Weekly budget | Measurement |
| --- | --- | --- |
| Codex | The active local default account's reported weekly allowance | Estimated project share of changes in account usage, weighted by local session tokens. The worker checks the account about once a minute and handles manual resets. |
| Claude Code | User-defined token total, shared across projects | Input, output, cache creation and cache read tokens in local assistant messages. Repeated message IDs count once. |
| Gemini CLI | User-defined token total, shared across projects | Recorded total tokens in local Gemini chat messages, grouped by project root or recorded project hash. |

Select the project and agent. Open **Budget settings** to edit **Project share (%)**. For Claude or Gemini, set **Weekly tokens across all projects** first. For example, a 100,000-token total and a 20% share allocate 20,000 tokens to that project. The defaults are a 20% project share and a zero token total for newly configured token-based agents. Zero disables that agent's limit. The week for token budgets begins at local midnight on Monday. Codex follows its provider reset time. Shares are independent caps and do not need to add up to 100%.

## Enforce limits

The overview shows weekly usage, project limit and remaining budget as percentages of the same weekly total. With a 20% project share and 4.7% used, 15.3% remains. For Claude Code and Gemini CLI the reference is the weekly budget you set for each agent. **All local projects** combines usage from mapped projects for that agent. Until you set its weekly total, the panel shows a dash for unavailable percentages. Raw token amounts are only needed in **Budget settings**.

Each agent has its own enforcement switch across local projects. Turning it off keeps tracking usage. When upgrading from the single switch, all three agents start with its previous setting. The worker checks local workspace activity about every five seconds. Orca's launch hook checks supported agent terminal launches. For prompts and tool calls within existing CLI sessions and native chats that run the agent's own hooks, install the optional native hooks. An already-running request can finish before the next check. SSH, WSL, cloud sessions, additional account homes and other machines need separate accounting.

From a checkout of this release, with Node.js on PATH, run the following command for the agents you use:

```sh
node setup-hooks.mjs codex claude gemini
```

The command merges dedicated handlers into the selected agents' user hook files and copies a versioned guard into `~/.orca-project-budget`. It preserves other hooks and does not grant trust. In Codex, review the new **UserPromptSubmit** and **PreToolUse** entries in `/hooks`. Restart sessions so the agents load their updated settings. Claude uses **UserPromptSubmit** and **PreToolUse**; Gemini uses **BeforeAgent** and **BeforeTool**. A disabled or stale Orca policy lets requests proceed. To remove the hooks, remove the command entries referencing `.orca-project-budget` from the corresponding agent settings.

## Local data and permissions

The worker reads local agent session files and keeps usage metadata in memory. Codex account usage is queried through the signed-in Codex app server. The plugin writes its current local enforcement policy to `~/.orca-project-budget/policy.json`; project allocations and preferences are stored in Orca's plugin storage. It does not publish prompts or transcripts. Archives, missing logs, account activity elsewhere and different models can affect attribution. Claude and Gemini figures use recorded tokens and the budget you choose.

Orca requests workspace read access for project mapping, private storage for settings, and terminal control to close previously registered terminals from older versions. The launch hook only checks recognized agents in mapped local projects. The optional hook setup requires separate action.

## 한국어

**Project Budget** 패널에서 에이전트를 선택하면 현재 프로젝트의 사용량과 남은 예산이 표시됩니다. **예산 설정**에서 프로젝트 배분율을 바꿀 수 있습니다. Codex는 계정 주간 총량 중 프로젝트가 사용한 비율을 추정합니다. Claude Code와 Gemini CLI는 직접 설정한 주간 토큰 예산을 사용합니다. 각 에이전트의 **한도 적용** 스위치는 해당 에이전트의 모든 로컬 프로젝트에 적용됩니다. 스위치를 끄면 그 에이전트의 사용량만 계속 집계합니다. 기존 세션의 다음 요청도 제한하려면 위의 에이전트별 훅을 설치하세요. 이전에 설치한 훅의 차단 메시지도 새 언어 설정을 따르게 하려면 같은 명령으로 해당 훅을 업데이트하세요.

## Check a checkout

```sh
orca plugin types .
orca plugin validate .
orca plugin test .
orca plugin check .
```
