# Project Budget for Orca

**Give every local Orca project its own weekly AI quota share — before one repository burns through your entire account allowance.**

Project Budget adds a dedicated sidebar panel and status bar indicator to Orca for **Codex**, **Claude Code**, and **Antigravity**. It follows your active workspace, separates each project's estimated weekly usage from your overall account quota, and automatically blocks new requests when a project reaches its limit.

![Project Budget overview](assets/cover.png)

## Highlights

- **Per-project weekly share (1–100%)** — Assign each local project a percentage of your weekly account quota (default `20%`) and monitor remaining budget alongside reset times.
- **Connected AI agents, one panel** — Automatically shows tabs only for currently connected agents (**Codex**, **Claude Code**, and **Antigravity**), each with independent project limits, provider quota windows, and enforcement toggles.
- **Automatic enforcement** — Block new agent launches, Orca-dispatched prompts, and supported tool calls at the limit, or leave enforcement off for tracking-only mode.
- **Optional native chat hooks** — Register and manage user-level hooks right from the panel to also block prompts typed directly into agent chats and terminals, with transparent Codex approval and clean one-click removal.
- **Native Orca experience** — Supports dark and light themes and follows Orca's display language (English and Korean) and locale formatting.

---

## Quick Start

> **Requires:** Orca `1.4.281` or later.

### 1. Install the plugin

- **From Orca Plugins:** Open [Project Budget on orca.dev](https://orca.dev/plugins/minjae9010/weekly-project-budget) and click **Open in Orca**, or search for **Project Budget** in **Settings → Plugins** (after adding the community catalog).
- **From GitHub or CLI:** Enter `minjae9010/weekly-project-budget` in Orca's plugin installer, or install a local checkout with:
  ```sh
  orca plugin install .
  ```
- Review the trusted-worker permissions prompt and approve installation. With a workspace open, click **Weekly budget** in the status bar or select **Project Budget** in the right sidebar.

### 2. Choose your project and agent tab

The panel automatically follows your active local Orca workspace, or you can pick any local project from the **Project** dropdown. Only agents currently connected in Orca (or locally configured) appear as tabs so you can inspect each connected agent separately.

![Weekly project share and limit enforcement](assets/screenshot-overview.png)

### 3. Set project shares (%) — default weekly or per-window limits

1. Expand **Budget settings** at the bottom of the panel.
2. Enter a whole number from **1 to 100** in **Project share (%)** (default is `20%`) and click **Save share**. By default, this applies to weekly limits.
3. *(Optional)* When an agent exposes multiple quota windows (such as **5-hour limits**, **weekly limits**, or **model-group limits**), turn on **Customize limits per window** to choose which windows are enforced and set a separate percentage for each. Turning it off returns to the default weekly limit.
4. Turn on **Enforce {agent} limits** inside the project card when you want requests to be blocked at the limit.
   - Turning enforcement **off** keeps collecting usage in **Tracking only** mode without blocking requests.

### 4. (Optional) Connect native chat-blocking hooks

Out of the box, Orca hooks block new launches, Orca-sent prompts (such as orchestration dispatches), and Claude Code tool calls in local terminals. To also block **prompts you type directly** into an agent chat or terminal:

1. Open the desired agent tab. If hooks are not yet registered, the panel shows a **Chat blocking hooks not registered** banner along with the exact settings file it will update.
2. Click **Register chat blocking hooks**.
3. For **Codex**, review the displayed hooks in the panel and click **Approve shown hooks** (or approve them via `/hooks` in a Codex terminal using the same Codex home).
4. Reopen any already-open chats or terminals so the agent loads the updated hooks.

![Guided native hook setup and Codex approval](assets/screenshot-hooks.png)

---

## Multi-Agent Tracking

Each agent tab displays two separate cards: **This project this week** (the selected project's estimated share against its configured cap) and **Account usage** (overall quota windows and reset times).

![Codex, Claude Code, and Antigravity tabs side by side](assets/screenshot-agents.png)

| Agent | Weekly Quota Source | How Project Share Is Estimated | Reset Schedule |
| --- | --- | --- | --- |
| **Codex** | Active local default account rate limits via `codex app-server` | Estimates each project's share of account usage changes, weighted by local session tokens. Polls roughly once per minute and handles manual resets. | Provider weekly reset |
| **Claude Code** | Weekly account allowance reported by Orca | Weights Orca's reported weekly usage by the project's share of observed local Claude session tokens in that window. Also displays an **All local projects** total. | Provider weekly reset (plus 5-hour window in Account usage) |
| **Antigravity** | Weekly quota per model group reported by Orca | Estimates project shares of quota increases observed after installing Antigravity hooks, weighted by completed local model invocations. Enforces against each recognized weekly model group and displays the highest share. | Provider weekly reset per model group |

> **Notes on estimation:**
> - **Claude Code** may show a waiting message until Orca reports the current account window and local session usage is observed.
> - **Antigravity** needs its hooks installed to attribute quota increases to a project; the first observation in a window establishes a baseline.
> - Project Budget enforces **individual project limits** — overall account usage or the sum of all projects alone does not trigger a project block.
> - SSH, WSL, cloud sessions, additional account homes, and other machines are accounted for separately.

---

## Enforcement & Native Hooks

### What gets blocked

| Scope | Built-in Orca Hooks (Default) | + Optional Native Agent Hooks |
| --- | --- | --- |
| New supported CLI launches | Blocked at limit | Blocked at limit |
| Prompts sent by Orca (e.g. orchestration dispatches) | Blocked at limit | Blocked at limit |
| Claude Code tool calls in local Orca terminals | Blocked at limit | Blocked at limit |
| Prompts & tool calls typed directly in chat / terminal | Not blocked | Blocked at limit *(in runtimes that load hooks)* |

The worker refreshes local workspace activity about every 5 seconds. An already-running request can finish before the next check.

### Where native hooks are written

Native hooks are written **only** to each agent's default user settings file:

| Agent | Settings File | Hook Events Used |
| --- | --- | --- |
| **Codex** | `$CODEX_HOME/hooks.json` *(default `~/.codex/hooks.json`)* | `UserPromptSubmit`, `PreToolUse` |
| **Claude Code** | `$CLAUDE_CONFIG_DIR/settings.json` *(default `~/.claude/settings.json`)* | `UserPromptSubmit`, `PreToolUse` |
| **Antigravity** | `$GEMINI_HOME/config/hooks.json` *(default `~/.gemini/config/hooks.json`)* | `PreInvocation`, `PreToolUse`, `PostInvocation` |

- **Backups & permissions:** Before first modifying any settings file, Project Budget saves a backup next to it as `<file>.orca-project-budget.bak`. File permissions are preserved, and symlinks are updated at their target rather than replaced.
- **Sessions outside Orca:** Because agents load native hooks themselves, the guard also runs in non-Orca sessions. When no Orca session environment variables are present, the guard exits immediately without reading policy, blocking requests, or recording data.
- **Orca-managed account profiles:** Project Budget never reads or modifies account profiles stored inside Orca's own data folder and rejects settings paths pointing there. Sessions using an Orca-managed account rely only on Orca's built-in launch, prompt, and tool checks.

### CLI hook management (optional)

If you prefer managing hooks from a local checkout (requires Node.js on `PATH`):

```sh
# Register hooks for one or more agents
node setup-hooks.mjs codex claude antigravity

# Register with a custom Codex home (paths inside Orca's data folder are rejected)
node setup-hooks.mjs codex --codex-home "/absolute/path"

# Remove hooks
node setup-hooks.mjs --remove           # all agents
node setup-hooks.mjs --remove codex     # one agent only
```

The command merges dedicated handlers into the selected settings files, copies a versioned guard into `~/.orca-project-budget`, preserves all other hooks, and never auto-grants trust. For Codex, review the added entries via `/hooks` (or inside the panel) and restart sessions to load them.

---

## Settings & Clean Removal

![Dedicated Settings tab and light theme with Remaining display](assets/screenshot-settings.png)

Inside an agent tab, expand **Budget settings** to edit a project's default weekly share or set separate limits for each quota window.

The separate **Settings** tab is available even when no agents are connected:

1. **Usage display** — Switch the project card and all **Account usage** cards between **Used (%)** and **Remaining (%)**.
2. **Remove all Project Budget hooks** — Cleanly remove all handlers before uninstalling the plugin.

### Removing hooks before uninstalling

You can remove hooks per agent via **Remove hooks** on the agent tab, or all at once via **Remove all Project Budget hooks** on the **Settings** tab (both ask for confirmation).

Removal:
- Deletes **only** Project Budget handlers (including the `orca-project-budget` group in Antigravity's `config/hooks.json`) and prunes empty groups/events while keeping all other hooks intact.
- Reverts Codex `hooks.state` approvals recorded by the panel in `~/.orca-project-budget/codex-trust.json` *(approvals you granted manually with `/hooks` remain under Codex's control)*.
- Deletes guard scripts in `~/.orca-project-budget` once no settings file references them.

> **Tip:** Remove hooks **before** uninstalling the plugin. After uninstalling, you can also delete `~/.orca-project-budget`, which then contains only the enforcement policy file and Antigravity invocation log. If Codex was unavailable and hook approvals remain, open Codex in Orca and try removing the hooks again.

---

## Local Data, Privacy & Permissions

Project Budget runs locally on your machine and requests only two Orca capabilities:

- **`workspace:read`** — Maps local workspaces to projects and inspects local terminals.
- **`storage:own`** — Stores plugin settings and assigned quota totals.

### How data is handled

- **No prompt logging or external telemetry:** Antigravity hooks record only a directory, timestamp, model group, and hashed invocation identifier in `~/.orca-project-budget`. No prompts or transcripts are stored or published.
- **Policy file:** `~/.orca-project-budget/policy.json` is written only while a Project Budget guard script is installed. A disabled or stale policy always allows requests to proceed.
- **Codex usage and hook status:** Uses `codex app-server` directly (no shell). Project Budget detects the installed runtime Orca is using, or uses the newest complete Orca runtime when there is no active version hint. If Orca has no usable runtime, it searches absolute `PATH` entries and standard install directories, including Windows global npm installs. This does not use Orca-managed account homes.
- **Claude Code & Antigravity usage lookup:** Reads Orca's local endpoint and `authToken` from `orca-runtime.json` in Orca's user data folder (`ORCA_USER_DATA_PATH`, `%APPDATA%\orca` on Windows, `~/Library/Application Support/orca` on macOS, or `$XDG_CONFIG_HOME/orca` on Linux) and sends one `accounts.list` request with `refreshUsage: false` about every 30 seconds over Orca's local named pipe or Unix socket. On macOS/Linux, ownership and private permissions on the metadata file, socket, and parent folder are verified. The token is held only for that request — never stored, logged, or sent elsewhere — and no provider refresh is triggered.

<details>
<summary><strong>Upgrading from v0.8.4–v0.8.7 (Orca-managed profile cleanup note)</strong></summary>

Versions `0.8.4–0.8.7` could write hooks into Orca-managed account profiles. Current versions never read or modify those profiles and leave any older hooks untouched. Once guard scripts are removed, an agent may report those leftover entries as failed hooks without blocking the session. To silence those warnings, remove any handlers referencing `.orca-project-budget` from those profiles' hook files.

</details>

---

## Development & Verification

```sh
orca plugin types .
orca plugin validate .
orca plugin test .
orca plugin check .
```

## License

[MIT](LICENSE)
