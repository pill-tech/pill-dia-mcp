# pill-dia-mcp

MCP server (stdio) for [Dia Browser](https://www.diabrowser.com) on macOS. Agents use your logged-in Dia profiles in background **agent windows** of their own, so your windows, tabs and selected profile stay untouched.

- Lists Dia profiles, windows and tabs through Dia's AppleScript dictionary.
- Drives pages over Dia's loopback DevTools endpoint (`127.0.0.1:9222`): navigate, read state, evaluate, screenshot, upload, raw CDP.
- Opens agent windows behind your windows and gives focus straight back if Dia takes it.
- Restarts Dia in debug mode when needed, gracefully, with tabs restored.

## Requirements

- macOS with Dia at `/Applications/Dia.app`
- Node.js 20.10 or newer

## Install

Download `pill-dia-mcp-vX.Y.Z.tar.gz` from [Releases](https://github.com/pill-tech/pill-dia-mcp/releases), check it against `SHA256SUMS.txt`, and unpack it anywhere. The archive is self-contained (no `npm install`).

```sh
shasum -a 256 -c SHA256SUMS.txt
tar -xzf pill-dia-mcp-v0.1.0.tar.gz
pill-dia-mcp/bin/pill-dia-mcp --version
```

Register it with any MCP client as a stdio server:

```json
{ "command": "/path/to/pill-dia-mcp/bin/pill-dia-mcp" }
```

In [Pill](https://pill.dev) it is the built-in **Dia Browser** integration.

## Setup

1. **Automation permission.** The first call asks macOS to let the app that runs the server control Dia. Allow it under System Settings › Privacy & Security › Automation.
2. **Debug mode.** Dia exposes its DevTools endpoint only when started with `--remote-debugging-port`. The server runs `bin/dia-ensure-debug` once when the endpoint refuses connections: it waits for a short pause in your typing, quits Dia gracefully and relaunches it in debug mode, and your tabs come back. Set `DIA_AUTO_HEAL=0` to turn this off, and run it yourself:

   ```sh
   pill-dia-mcp --ensure-debug          # no-op when debug mode is already on
   pill-dia-mcp --ensure-debug --force  # do not wait for an idle pause
   ```

## Tools

| Tool | Level | What it does |
|---|---|---|
| `dia_profiles` | read-only | Windows, profiles, tabs and their DevTools contexts |
| `dia_windows` | read-only | Windows with their owner: `user`, `this_session`, `other_agent`, `orphaned_agent` |
| `dia_page_state` | read-only | URL, title and document state of an exact page |
| `dia_screenshot` | read-only | PNG/JPEG capture of an exact page |
| `dia_window_create` | standard | Agent window for a profile, behind your windows |
| `dia_tab_create` | standard | New tab, by default in this session's agent window |
| `dia_tab_activate` | standard | Select a tab inside its window without bringing Dia forward |
| `dia_tab_focus` | standard | Bring a tab forward (OAuth approval, 2FA, payment) |
| `dia_profile_focus` | standard | Switch your main window to a profile |
| `dia_window_close` | standard, destructive | Close an agent window; your windows are refused |
| `dia_tab_close` | standard, destructive | Close an exact tab or page target |
| `dia_tab_recreate` | standard, destructive | Replace a hung tab at the same URL |
| `dia_navigate` | standard, open world | Navigate an exact page |
| `dia_evaluate` | standard, open world | Run JavaScript in a page |
| `dia_tab_execute` | standard, open world | Run JavaScript through Dia's AppleScript API |
| `dia_cdp` | standard, open world | Send any DevTools Protocol command to a page |
| `dia_upload` | standard, open world | Set files on an `input[type=file]` |

Every tool carries MCP `annotations` (`readOnlyHint`, `destructiveHint`, `idempotentHint`, `openWorldHint`), so clients can offer a read-only level that exposes only the first four.

### Agent windows

`dia_window_create` opens a window over DevTools without activating Dia, creates the profile tab in it, and returns `windowId`, `tabId` and `targetId` for the page tools. Close it with `dia_window_close` when finished. Ownership is one small JSON file per window under the state directory, shared by every server process on the Mac; a server closes its windows on exit and sweeps windows of sessions that died.

Background clicks can be ignored by controls that need real user activation (OAuth consent, some payment forms). Use `dia_tab_focus` for those steps only.

### Timeouts

Every call settles. DevTools HTTP 5 s, socket open 5 s, each DevTools command 30 s, AppleScript 15 s, whole tool 90 s. A page tool retries once only when the command was never sent.

## Configuration

| Variable | Default | |
|---|---|---|
| `DIA_CDP_PORT` | `9222` | DevTools port (loopback only) |
| `DIA_AUTO_HEAL` | on | `0` never restarts Dia automatically |
| `DIA_STATE_DIR` | `$XDG_STATE_HOME/pill-dia-mcp`, else `~/.local/state/pill-dia-mcp` | Window ownership and profile context state |
| `DIA_TOOL_LOG_DIR` | `<state>/logs` | Local structured tool logs; `off` disables them |
| `DIA_LOG_PROFILES` | empty | Comma-separated profile names logs may record; others are logged as `other` |
| `DIA_ENSURE_LOG` | `~/Library/Logs/pill-dia-mcp-debug.log` | Debug-mode launcher log |
| `DIA_TOOL_TIMEOUT_MS` | `90000` | Whole-tool deadline |

Logs stay on your Mac. They hold metadata only (tools, timings, failure classes, hosts and opaque hashes), never page text, scripts, cookies or full URLs, with one file per day capped at 50 MB. Nothing is sent anywhere.

`node src/log-report.js --day YYYY-MM-DD` (from a source checkout) summarizes calls, failure classes and latency per tool.

## Security

- The server speaks MCP over stdio only and talks to Dia over loopback.
- `dia_evaluate`, `dia_tab_execute`, `dia_cdp` and `dia_upload` give full page access in your logged-in profiles. Grant them only to agents you trust; read-only clients should allow just the four read-only tools.
- Agent windows never take over your own windows; `dia_window_close` refuses them.

## Development

```sh
npm ci
npm run check
npm test
npm run build                                   # release/pill-dia-mcp-vX.Y.Z.tar.gz + SHA256SUMS.txt
scripts/verify-archive.sh release/pill-dia-mcp-v*.tar.gz
```

Releases are built by GitHub Actions from a `v*` tag.

## License

MIT
