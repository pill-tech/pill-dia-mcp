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
tar -xzf pill-dia-mcp-v0.1.17.tar.gz
pill-dia-mcp/bin/pill-dia-mcp --version
```

Register it with any MCP client as a stdio server:

```json
{ "command": "/path/to/pill-dia-mcp/bin/pill-dia-mcp" }
```

In [Pill](https://pill.dev) it is the built-in **Dia Browser** integration.

## Setup

1. **Automation permission.** The first call asks macOS to let the app that runs the server control Dia. Allow it under System Settings › Privacy & Security › Automation. A call made while that prompt is open times out after 25 s; answer the prompt and call again.
2. **Debug mode.** Dia exposes its DevTools endpoint only when started with `--remote-debugging-port`, so Dia needs it again after every normal launch (Dock, login, reboot). When the endpoint refuses connections, a **Standard** tool runs `bin/dia-ensure-debug` once: it waits up to 30 s for a 10 s pause in your typing (then goes ahead anyway), quits Dia gracefully and relaunches it in debug mode, and your tabs come back. The quit and relaunch run in their own session, so stopping the server mid-restart never leaves Dia closed. Read-only tools never do this. Set `DIA_AUTO_HEAL=0` to turn it off, and run it yourself:

   ```sh
   pill-dia-mcp --ensure-debug          # no-op when debug mode is already on
   pill-dia-mcp --ensure-debug --force  # do not wait for an idle pause
   ```

## Tools

| Tool | Level | What it does |
|---|---|---|
| `dia_profiles` | read-only | One row per profile: DevTools context, window and tab counts. `detail: "full"` adds every window's tabs, paged |
| `dia_windows` | read-only | One row per window with its owner (`user`, `this_session`, `other_agent`, `orphaned_agent`), profile, tab count and active tab; filter by `profile` and `owner`. `detail: "full"` returns every field, paged |
| `dia_page_state` | read-only | URL, title and document state of an exact page (on a browser error page, the address it tried to load, with `isErrorPage`) |
| `dia_screenshot` | read-only | PNG/JPEG capture of an exact page |
| `dia_window_create` | standard | Agent window for a profile, behind your windows |
| `dia_tab_create` | standard | New tab, by default in this session's agent window |
| `dia_tab_activate` | standard | Select a tab inside its window without bringing Dia forward |
| `dia_tab_focus` | standard | Bring Dia and a tab to the front (OAuth approval, 2FA, payment); `focused` is true only once Dia is the frontmost app, the tab's window is Dia's front window and the tab is its active tab |
| `dia_profile_focus` | standard | Switch your main window to a profile and bring Dia to the front; `focused` is true only once Dia is the frontmost app and that window is Dia's front window |
| `dia_window_close` | standard, destructive | Close an agent window; your windows are refused |
| `dia_tab_close` | standard, destructive | Close an exact tab or page target |
| `dia_tab_recreate` | standard, destructive | Replace a hung tab at the same URL |
| `dia_navigate` | standard, open world | Navigate an exact page |
| `dia_evaluate` | standard, open world | Run JavaScript in a page |
| `dia_tab_execute` | standard, open world | Run JavaScript through Dia's AppleScript API |
| `dia_cdp` | standard, open world | Send any DevTools Protocol command to a page and get its reply; overrides (emulation, network, injected scripts, permissions) stay applied across calls (see [`dia_cdp` state](#dia_cdp-state)) |
| `dia_upload` | standard, open world | Set files on an `input[type=file]` |

Every tool carries MCP `annotations` (`readOnlyHint`, `destructiveHint`, `idempotentHint`, `openWorldHint`), so clients can offer a read-only level that exposes only the first four.

Both listing tools answer compactly by default, so a Dia with many windows and tabs still fits in one tool result. With `detail: "full"` they return the complete listing in pages of about 24 KB (`DIA_LIST_PAGE_BYTES`); pass a reply's `next` back as `cursor` for the following page. Pages after the first reuse this server's latest scan of Dia instead of scanning again, while that scan is under a minute old (`DIA_LIST_PAGE_REUSE_MS`) and no window or tab has changed through this server since (changes made directly in Dia are not seen until the next scan). A `dia_profiles` page scans again instead when that scan shows tabs its walk has not yet mapped, such as ones a `dia_windows` call found since. A call without a cursor scans again unless the latest scan is under 2 seconds old (`DIA_INVENTORY_HOT_MS`). If a scan fails and a page falls back to an older one, that page and every later page of the walk carry the same `inventory: "stale (…)"` note until a scan succeeds. Either way a cursor never skips or repeats a row: when a newer scan shows the windows it continues have changed, it is refused; start again without one. Compact `dia_windows` stays under 4 KB however many windows are open: agent windows are kept first (kept rows stay in listing order), and whenever rows have to be left out, even agent ones, `omitted` says how many (narrow with `owner` or `profile`, or use `detail: "full"`).

The four read-only tools never launch, quit or restart Dia. If Dia is closed they say so (`Dia Browser is not running`). If Dia runs without debug mode, `dia_profiles` and `dia_windows` still list profiles, windows and tabs through AppleScript, with `cdp.reachable: false` and no context mappings, and `dia_page_state` and `dia_screenshot` return an error pointing to a Standard call or `pill-dia-mcp --ensure-debug`.

Screenshots are written to a private folder (`pill-dia-XXXXXX/`, `0700`), each file `0600`; captures older than an hour are removed, and the folder goes when the server exits. On macOS it is under `~/Library/Caches/pill-dia-mcp/captures/`, elsewhere under the system temporary directory (`$TMPDIR`). `DIA_CAPTURE_DIR` puts it under a folder you choose.

### `dia_cdp` state

Before each capture (`dia_screenshot`, and `dia_cdp` with `Page.captureScreenshot`), card number, security code, expiry and password fields are turned into dots in the page, in its open shadow roots and in its iframes of any origin, and turned back right after. Fields are found by their name, label or `autocomplete`, or because they hold a valid card number; what they hold never leaves the page. The image is taken only once Chromium reports that each page and iframe with such a field was drawn with the dots. A tab in the background draws only while it believes it is in front, so it is told that until the image is taken; the page can notice, and nothing moves on screen. Chromium also draws such a tab only for something that films it, so a screencast runs meanwhile that never sends a frame, and an invisible dot is animated in the page. Chromium may still never finish the image, and the call then times out without one. If a JavaScript dialog opens meanwhile, the page is uncovered as soon as the dialog is answered. An iframe that does not answer, or is too busy to draw, is left out of the image, as are iframes past the first 16 or nested more than three origins deep. If that happens to the page itself, or to a known payment provider's iframe that would be in the image, no screenshot is returned and the error says so. In a full-page image that includes one further down than the tab shows, which Chromium does not draw until it is scrolled into view. The same goes for a page that adds or reloads iframes, brings one that was left out into view, or shows new card fields, during each of three tries. Text outside form fields, and fields in closed shadow roots, are captured as they are.

The same is done before `dia_cdp` makes a PDF with `Page.printToPDF`, with two differences. A field that cannot be turned into dots, such as a list, is left out of the PDF, as the digits of invisible text could still be copied from it. And the fields are checked again when the page is told that it is printed, once its styles for print apply, and after any change it makes from then on. No PDF is returned if one could show: also when the page, as it is printed, uncovers a field, takes a filled one out or adds an iframe, which cannot be covered anymore. A page that took a filled field out, or that did not tell whether it did (it was too busy, or a dialog held it), is then neither printed nor captured again until it is loaded anew, as it may have left the digits as text. Only the server that made the PDF knows this, and only until it ends: another one, or the same one started again, does not refuse the page, and its PDF or screenshot can hold the digits. It cannot be noted in the page, which could see or remove the note, so load a page again after a refused PDF before another server captures it. A PDF holds the page's title, or its address when it has none, and with `displayHeaderFooter` its address too, so it is refused when those hold what would be redacted in a reply. `transferMode: "ReturnAsStream"` is refused, as the stream could be read before that is known.

`dia_cdp` keeps one DevTools connection per MCP session and tab for commands whose effect lasts only while their connection stays open, so later `dia_evaluate`, `dia_screenshot`, `dia_navigate` and `dia_cdp` calls see them:

- Tab overrides (`Emulation.*`, `Network.*`, injected scripts, `DeviceOrientation.*`, `WebAuthn.*` and the like) stay on that tab until you clear them, or until the tab closes, the MCP session ends or the server exits.
- `Browser.*` permission and download overrides and `Storage.overrideQuotaForOrigin` apply to a whole browser profile, not just the tab, until you reset them or their connection ends (the tab closes, the MCP session ends, the server exits or Dia drops it). `Storage.overrideQuotaForOrigin` acts on the tab's own profile.
- `Browser.grantPermissions`, `Browser.setPermission`, `Browser.resetPermissions`, `Browser.setDownloadBehavior` and `Browser.cancelDownload` work only when the tab is in Chromium's default profile (the one last used) or in a context that `Target.getBrowserContexts` lists. `dia_cdp` always sends them with the tab's own `browserContextId`, so they cannot reach another profile. Chromium cannot address other regular Dia profiles, so `dia_cdp` refuses these commands there, before sending anything.
- If the default profile changes while a permission override is active, closing the connection may not reset the override, and `Browser.resetPermissions` is refused until that profile is the default again.
- `Storage.getCookies`, `Storage.setCookies` and `Storage.clearCookies` are refused on every tab: Chromium rejects a `browserContextId` for them there, and without one they can act on the default profile's cookies. Use `Network.getAllCookies`, `Network.setCookies`, `Network.setCookie`, `Network.deleteCookies` and `Network.clearBrowserCookies`, which act on the tab's own profile.
- Replies hide the value of a cookie named like a secret, such as `session_token` or `csrf_token`, as `[redacted]`, and show `••••` for a number in any cookie that looks like a card's, which some timestamps do. `Network.setCookie` and `Network.setCookies` refuse a value holding either, since it would overwrite the real cookie.
- All `Target.*` commands are refused: they act on the whole browser, so they can list, open, attach to and close tabs of every profile and skip the window ownership checks. Use `dia_profiles`, `dia_windows` and `dia_page_state` to look, and the `dia_tab_*` and `dia_window_*` tools to act.
- `Browser.*` is limited to a fixed list: the five permission and download commands above, `Browser.getWindowForTarget`, `Browser.getVersion`, `Browser.getWindowBounds`, `Browser.setWindowBounds` and `Browser.setContentsSize`. The last three need `params.windowId` to be the selected tab's own window, as `Browser.getWindowForTarget` reports it; any other is refused, since these ids are easy to guess and work across profiles. Everything else in `Browser.*` is refused because it acts on the whole browser: `Browser.close` and `Browser.crash` end Dia for every profile (use `dia_tab_close` or `dia_window_close`).
- `Tracing.*` is refused: a trace started from one tab records other profiles' addresses and titles, and Chromium runs only one trace at a time. `SystemInfo.*`, `Memory.simulatePressureNotification`, `Memory.setPressureNotificationsSuppressed` and `Memory.getBrowserSamplingProfile` are refused because they read or change what every profile shares, `Tethering.*` and `PWA.*` because they open ports or manage web apps on the Mac itself, and `Memory.prepareForLeakDetection` and `Memory.getDOMCountersForLeakDetection` because they crash the tab. The other `Memory.*` commands act on the tab's own page.
- `LayerTree.*`, `Cast.*`, `HeadlessExperimental.*`, `Page.startScreenRecording` and `Page.stopScreenRecording` are refused: they draw, record or mirror the page with its card and password fields as they are. So is `Page.getAnnotatedPageContent`, whose encoded reply can hold what was typed into them.
- `DOMSnapshot.*`, `DOM.getFlattenedDocument`, `Page.captureSnapshot` (MHTML) and `Accessibility.*`, except `Accessibility.enable` and `Accessibility.disable`, are refused: their replies can hold what is in card and password fields, in a form it could not be reliably cut from. To read a page's text, use `dia_evaluate`, for example with `document.body.innerText`, which leaves out what its fields hold. `DOM.getDocument` and `DOM.describeNode` work, also with `pierce`, but the text inside a field's own shadow root shows as `[redacted]`, whatever the field is, and the nodes in there come without their ids. `DOM.getOuterHTML` leaves that text out.
- That holds when the field, or something around it, is asked for. It does not for one of the nodes inside the field: `DOM.describeNode` and `DOM.getOuterHTML` show the text of one whose id is known some other way, such as by guessing. So the options that give these ids are refused, unless left out or `false`: `pierce` of `DOM.getNodesForSubtreeByStyle`, and `includeUserAgentShadowDOM` of `DOM.getNodeForLocation` and `DOM.performSearch`. `CSS.takeComputedStyleUpdates` and `DOM.pushNodeByPathToFrontend` can give them without any option, so they are always refused: use `CSS.getComputedStyleForNode` and `DOM.querySelector`.
- `Page.navigate` to Dia's own debugging endpoint or to `chrome://inspect` is refused, as in `dia_navigate`, `dia_window_create`, `dia_tab_create` and `dia_tab_recreate` (see [Security](#security)).
- `params.browserContextId` and `params.targetId` can be left out. Any method given one that is not the selected tab's own, or that is blank or not a string, is refused.
- Clearing an override reverts it; the connection itself stays open until the tab closes, the MCP session ends, the server exits or Dia drops it (the next command opens a new one).
- Chromium resets the emulated media type, default background color, OS text scale, ad highlighting and the navigator platform (of a user agent or navigator override) whenever another of this server's DevTools connections leaves the page; `dia_cdp` sends them again automatically. Media features survive such a detach, but an emulated media type is re-sent together with the features of the same call, since `Emulation.setEmulatedMedia` replaces both.
- Mouse and touch sequences (`Input.dispatchMouseEvent`, `Input.dispatchTouchEvent`) keep their state from one call to the next. A drag made with `mousePressed`, `mouseMoved` and `mouseReleased` stays inside the page: it never becomes a macOS drag, which would block Dia until someone pressed Escape. If the page starts its drag only after the release, that drag is cancelled and the reply says `dragCancelled: true`. Send at least two `mouseMoved` events over the drop target: many pages accept a drop only after a `dragover`, and the first move there may fire only `dragenter`. Two drags at once in different frames of one tab are not supported, even from different sessions.
- Domains you enable (`Network.enable`, `DOM.getDocument`, `Log.enable`...) stay enabled, and keep buffering, until you disable them or the tab or session closes.

`dia_cdp` sends one command and returns its reply; it has no event stream. Commands that pause the page until an event is answered are refused, since the tab would stall: `Fetch.*`, `Network.setRequestInterception` and `Security.setOverrideCertificateErrors`. Use `Network.setBlockedURLs`, `Network.setExtraHTTPHeaders` or `Security.setIgnoreCertificateErrors` instead. `Input.setInterceptDrags` is refused for the same reason (an intercepted drag leaves the page ignoring all input), and `Input.emulateTouchFromMouseEvent` because a drag it starts would become a macOS one; use `Input.dispatchMouseEvent` or `Input.dispatchTouchEvent`.

### JavaScript dialogs

`alert`, `confirm`, `prompt` and `beforeunload` dialogs stop the page: it runs nothing until one is answered, and `breakHang` cannot end one. While a dialog is open:

- Page tools fail at once with `modal_dialog`, which quotes the dialog and says whether the command had already been sent. One that had (such as the click that opened the dialog) takes its course once the dialog is answered, so do not repeat it. One that had not is never sent late.
- `dia_page_state` still answers, with the address, the title and `pendingDialog` (`type`, `message`, `url` and, for a prompt, `defaultPrompt`).
- `dia_cdp` `Page.handleJavaScriptDialog` answers it: `{"accept": true}` or `{"accept": false}`, and `promptText` for a prompt. Nothing is ever answered for you, as accepting can delete, buy or sign out.

Chromium lets only connections that were there before the dialog opened answer it, so one that was already open when the server first used the tab can only be answered by a person in Dia. To get the tab back without an answer, send it to an address with `dia_navigate`, its current one included; this works in any tab, while `dia_tab_recreate` needs your own agent window. Navigating dismisses the dialog (`confirm` returns false, `prompt` null), the old page's script then runs on until the page is gone, as may a script that had timed out there, and whatever was typed into the page is lost. If that script opens another dialog, `dia_navigate` can report success while the tab stays stuck: repeat it, or go to a different site. In a person's own tab, ask them first.

### Agent windows

`dia_window_create` opens a window over DevTools without activating Dia, creates the profile tab in it, and returns `windowId`, `tabId` and `targetId` for the page tools. Close it with `dia_window_close` when finished. Ownership is one small JSON file per window under the state directory, shared by every server process on the Mac; a server closes its windows on exit (unless they are named, below) and sweeps windows of sessions that died, starting after its first tool call (an idle server makes no AppleScript calls).

Clients that start a new server for every turn of one conversation can name that conversation with `DIA_OWNER_ID` (or `PILL_THREAD_ID`, which Pill sets). Windows then belong to that name, not to one process: they stay open when a turn's server exits, and the next turn's server with the same name sees them as its own. Another conversation sees them as another live agent's windows: it cannot reuse them, and closing one needs `force: true`. A named window whose server has exited and that nobody has used for `DIA_ORPHAN_GRACE_MS` is swept as an orphan by the next clean-up pass, whichever conversation runs it (its own conversation can still reuse it until then); `dia_window_close` still closes it at once, and a window in which the user navigated a page is kept open for them. Pending creations and closes belong to the server process that started them, so a turn that died mid-creation never blocks the next one. A server without such a name that crashed keeps its windows for `DIA_PID_ORPHAN_GRACE_MS` after their last use, then they are swept. `DIA_OWNER_ID` overrides `PILL_THREAD_ID`: set it per conversation, never once for every server, or all conversations share one name and their windows.

Background clicks can be ignored by controls that need real user activation (OAuth consent, some payment forms). Use `dia_tab_focus` for those steps only.

### Timeouts

Every call settles. DevTools HTTP 5 s, socket open 5 s, each DevTools command 30 s, AppleScript 25 s, whole tool 90 s. A page tool retries once only when the command was never sent.

## Configuration

| Variable | Default | |
|---|---|---|
| `DIA_CDP_PORT` | `9222` | DevTools port (loopback only), used both to relaunch Dia and to connect |
| `DIA_CDP_ENDPOINT` | `http://127.0.0.1:$DIA_CDP_PORT` | Full DevTools endpoint, if not the loopback port |
| `DIA_AUTO_HEAL` | on | `0` never restarts Dia automatically |
| `DIA_STATE_DIR` | `$XDG_STATE_HOME/pill-dia-mcp`, else `~/.local/state/pill-dia-mcp` | Window ownership, profile context, and cross-server focus intent markers |
| `DIA_TOOL_LOG_DIR` | `<state>/logs` | Local structured tool logs; `off` disables them |
| `DIA_CAPTURE_DIR` | `~/Library/Caches/pill-dia-mcp/captures` on macOS, else `$TMPDIR` | Folder that holds each server's private screenshot folder; `~/` is expanded. It is created if missing and made `0700` (your home and `~/Library/Caches` keep their modes). A symlink, a folder you don't own, or a sticky or world-writable one is refused |
| `DIA_LOG_PROFILES` | empty | Comma-separated profile names logs may record; others are logged as `other` |
| `DIA_ENSURE_LOG` | `~/Library/Logs/pill-dia-mcp-debug.log` | Debug-mode launcher log |
| `DIA_TOOL_TIMEOUT_MS` | `90000` | Whole-tool deadline |
| `DIA_OSASCRIPT_TIMEOUT_MS` | `25000` | Deadline for each AppleScript call (at most 600000); a slow start under heavy load, an unresponsive Dia or an open Automation prompt end there |
| `DIA_INVENTORY_TIMEOUT_COOLDOWN_MS` | `15000` | After an AppleScript scan times out, read-only tools answer from the last good scan for this long instead of each waiting for another timeout (`0` scans every time). Servers sharing a state folder share the timeout too, so one server's timeout holds the others back. Tools that change windows or tabs always scan; so does a page tool after another server's timeout, when that scan does not prove its tab or its window is frozen |
| `DIA_LIST_PAGE_BYTES` | `24000` | Page size budget for `detail: "full"` listings (at least 1000) |
| `DIA_LIST_PAGE_REUSE_MS` | `60000` | A `detail: "full"` page asked for with a `cursor` reuses this server's latest native read while it is younger than this, instead of another AppleScript scan of every window and tab (at most 600000; `0` reads afresh for every page) |
| `DIA_OWNER_ID` | `PILL_THREAD_ID`, else none | Names the conversation that owns this server's agent windows across server restarts (up to 256 characters; a longer one is ignored). Set it per conversation: one value shared by every server makes all conversations one owner |
| `DIA_ORPHAN_GRACE_MS` | `1800000` | A named owner's window stays reserved, once its creating server has exited, for this long after its last use (at most 7 days; `0` turns it off) |
| `DIA_PID_ORPHAN_GRACE_MS` | `60000` | How long a crashed unnamed server's window is kept after its last use (at most 30 minutes; `0` turns it off) |

Logs stay on your Mac. They hold metadata only (tools, timings, failure classes, hosts and opaque hashes), never page text, scripts, cookies or full URLs, with one file per day capped at 50 MB. Nothing is sent anywhere.

`node src/log-report.js --day YYYY-MM-DD` (from a source checkout) summarizes calls, failure classes and latency per tool.

## Security

- The server speaks MCP over stdio only and talks to Dia over loopback.
- **Debug mode is a local, unauthenticated DevTools endpoint.** While Dia runs with `--remote-debugging-port`, any process of any user on this Mac that can reach `127.0.0.1:9222` can drive every signed-in profile, including other apps and agents' shell tools, which no MCP-level read-only setting can stop. Run debug mode only on a Mac you trust; quitting Dia and opening it normally closes the endpoint. (A random port through `DevToolsActivePort` is planned.)
- **No tool opens a tab on that endpoint, or on `chrome://inspect`.** A page loaded from the endpoint can control every profile, and the inspect page lists every profile's tabs and can close them or open DevTools on them, so `dia_navigate`, `dia_cdp` `Page.navigate`, `dia_window_create`, `dia_tab_create` and `dia_tab_recreate` refuse both, also behind `view-source:`. The endpoint is refused at `DIA_CDP_ENDPOINT` and, on its port and on `$DIA_CDP_PORT`, under any loopback name; the inspect page as `chrome://inspect` or `dia://inspect`, however it is written. Other local ports are fine. This checks the address a tool is given, not where the page goes next: a redirect, a link, or script in the page (`dia_evaluate`, `dia_tab_execute`, `Runtime.evaluate`) can still take a tab to either. The planned random port will make the endpoint harder to find; either way, treat page scripting as access to every profile.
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
