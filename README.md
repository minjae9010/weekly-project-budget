# Project Budget for Orca

Give each local Orca project a weekly allocation for Codex, Claude Code and Gemini CLI. The sidebar follows the active workspace. Set an agent's project share, or turn enforcement off to keep measuring without blocking launches. The panel is in Korean.

## Install

In Orca's plugin installer, enter `minjae9010/weekly-project-budget@v0.3.0`. Review the trusted worker and open **프로젝트 예산**. Requires Orca 1.4.281 or later.

| Agent | Weekly budget | Measurement |
| --- | --- | --- |
| Codex | The active local default account's reported weekly allowance | Estimated project share of changes in account usage, weighted by local session tokens. The worker checks the account about once a minute and handles manual resets. |
| Claude Code | User-defined token total, shared across projects | Input, output, cache creation and cache read tokens in local assistant messages. Repeated message IDs count once. |
| Gemini CLI | User-defined token total, shared across projects | Recorded total tokens in local Gemini chat messages, grouped by project root or recorded project hash. |

Select the agent and project. For Claude or Gemini, set **전체 프로젝트 주간 토큰 예산**, then set **주간 한도 (%)**. For example, a 100,000-token total and a 20% share allocate 20,000 tokens to that project. The defaults are a 20% project share and a zero token total for newly configured token-based agents. Zero disables that agent's limit. The week for token budgets begins at local midnight on Monday. Codex follows its provider reset time. Shares are independent caps and do not need to add up to 100%.

## Enforce limits

The worker checks local workspace activity about every five seconds. Orca's launch hook checks supported agent terminal launches. For prompts and tool calls within existing CLI sessions and native chats that run the agent's own hooks, install the optional native hooks. An already-running request can finish before the next check. SSH, WSL, cloud sessions, additional account homes and other machines need separate accounting.

From a checkout of this release, with Node.js on PATH, run the following command for the agents you use:

```sh
node setup-hooks.mjs codex claude gemini
```

The command merges dedicated handlers into the selected agents' user hook files and copies a versioned guard into `~/.orca-project-budget`. It preserves other hooks and does not grant trust. In Codex, review the new **UserPromptSubmit** and **PreToolUse** entries in `/hooks`. Restart sessions so the agents load their updated settings. Claude uses **UserPromptSubmit** and **PreToolUse**; Gemini uses **BeforeAgent** and **BeforeTool**. A disabled or stale Orca policy lets requests proceed. To remove the hooks, remove the command entries referencing `.orca-project-budget` from the corresponding agent settings.

## Local data and permissions

The worker reads local agent session files and keeps usage metadata in memory. Codex account usage is queried through the signed-in Codex app server. The plugin writes its current local enforcement policy to `~/.orca-project-budget/policy.json`; project allocations and preferences are stored in Orca's plugin storage. It does not publish prompts or transcripts. Archives, missing logs, account activity elsewhere and different models can affect attribution. Claude and Gemini figures use recorded tokens and the budget you choose.

Orca requests workspace read access for project mapping, private storage for settings, and terminal control to close previously registered terminals from older versions. The launch hook only checks recognized agents in mapped local projects. The optional hook setup requires separate action.

## 한국어

**프로젝트 예산** 패널에서 AI 에이전트를 선택하세요. Codex는 계정 주간 한도에 대한 프로젝트별 사용률을 추정합니다. Claude Code와 Gemini CLI는 직접 설정한 주간 토큰 총량과 프로젝트 배분율을 사용합니다. 예산을 끄면 사용량만 집계합니다. 일반 채팅과 터미널에서 진행 중인 작업의 다음 요청까지 제한하려면 위의 에이전트별 훅 설정이 필요합니다.

## Check a checkout

```sh
orca plugin types .
orca plugin validate .
orca plugin test .
orca plugin check .
```
