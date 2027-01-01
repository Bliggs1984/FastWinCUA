# FastWinCUA

Fast computer use on Windows for AI agents. It is an MCP server that lets Claude, Codex, Cursor or any other MCP client open desktop apps, read them, click, type and draw in them, and browse web pages, mostly in the background while you keep working.

- **Desktop apps** through Windows UI Automation: agents act on named controls (buttons, menus, text boxes), not guessed pixel positions. Each action reports whether the window changed.
- **Web pages** in its own signed-out Edge or Chrome profile over the DevTools protocol. It never touches your personal browser profile.
- **Your focus stays yours.** Windows open behind yours, and if an app grabs the foreground the tool hands it back to the window you were using.
- **Several agents at once.** Each agent acts only on the windows it opened (your own windows need `allow_user_window`, and another agent's are always refused). Agents take turns on the real mouse for the few apps that need it, and each draws its own labelled cursor (A1, A2, ...) where it acts.
- **No API cost and no cloud.** Everything runs on your PC. No packages to install: Node.js plus a compiler that ships with Windows.

## How fast

Same model (Codex `gpt-6.2-sol`, medium effort), same task (open Microsoft Paint and draw a stick man), 3 runs per toolset:

| | Codex + FastWinCUA | Codex + its built-in computer use |
|---|---|---|
| Median time | **36.8 s** | 65.1 s |
| Screen actions per run | 7 | 14-20 |
| Drawing correct | 3/3 | 3/3 |
| Focus handed back to the user | 3/3 | 0/3 |

Most of the gain comes from batching: one `win_act` call can carry a whole sequence of strokes or clicks, each checked for effect, where a click-at-a-time tool needs a model round trip per action. This is one task on one PC (Windows 11, two monitors); your numbers will differ.

## Requirements

- Windows 10 or 11 (x64)
- [Node.js](https://nodejs.org) 22 or later
- Microsoft Edge (preinstalled on Windows) or Google Chrome, for web pages
- .NET Framework 4.x, which is part of Windows; its `csc.exe` compiler builds the native worker

## Install

1. Download this repository (green **Code** button, then **Download ZIP**, and unzip it), or `git clone` it. The examples below assume `C:\Tools\FastWinCUA`.
2. Build the native worker (about 5 seconds):
   ```powershell
   powershell -NoProfile -ExecutionPolicy Bypass -File C:\Tools\FastWinCUA\native\build.ps1
   ```
   Or download `fastwincua-win.exe` from the latest [release](../../releases) and put it in the `native` folder. GitHub Actions builds, tests and publishes a release each time the tool changes on `main`, so the latest release matches the current source.
3. Check it works:
   ```powershell
   node C:\Tools\FastWinCUA\scripts\verify-proxy.mjs
   ```
   It should end with `"status": "PASS"`.
4. Add it to your AI tool (below), then restart the tool.

### Claude Code

```powershell
claude mcp add fastwincua -- node C:\Tools\FastWinCUA\native\fastwincua-mcp.mjs
```

### Codex

In `%USERPROFILE%\.codex\config.toml`:

```toml
[mcp_servers.fastwincua]
command = "node"
args = ['C:\Tools\FastWinCUA\native\fastwincua-mcp.mjs']
```

### Claude Desktop, Cursor, and other MCP clients

Add this to the client's MCP settings file (`claude_desktop_config.json`, `.cursor/mcp.json`, ...):

```json
{
  "mcpServers": {
    "fastwincua": {
      "command": "node",
      "args": ["C:\\Tools\\FastWinCUA\\native\\fastwincua-mcp.mjs"]
    }
  }
}
```

Then ask your agent something like "Open Calculator and work out 7 x 6" or "Open example.com and tell me what the page says".

## Tools

| Tool | What it does |
|---|---|
| `win_list` | Lists top-level windows, monitors and whether each app is responding. |
| `win_open` | Opens or finds an app in the background and returns its controls as numbered rows. |
| `win_tree` | Reads a window's controls again, optionally filtered by a query. |
| `win_act` | Runs steps on a window: `invoke`, `set_value`, `toggle`, `select`, `expand`, `collapse`, `set_range`, background clicks, drags, typing and keys, `scroll_bg`, `menu`, `wait_for`, `wait_stable`, `set_frame`, `close`. Each input step reports `effect` (`changed` / `no_change` / `unknown`). In visual apps the reply includes an after picture (see below). |
| `win_screenshot` | Captures one window, for a first look at a visual app such as Paint; clicks can then use screenshot coordinates. |
| `web_open` | Opens a URL in the isolated browser and returns the page text and its interactive elements in one call. |
| `web_read` | Reads the current page again, optionally with a screenshot. |
| `web_act` | Clicks, types, presses keys, selects, uploads, scrolls, handles dialogs, navigates. |
| `web_eval` | Runs a JavaScript expression in the page. |
| `run_batch` | Chains several of the calls above in one request, piping results (`$0.hwnd`). |

## The after picture

In apps you can only work by looking (Paint, games, canvases), `win_act` returns a small JPEG of the window in the same reply, so the agent sees what its action did without a separate `win_screenshot` call. Its next step can use coordinates from that picture with `coord_space: "screenshot"`.

- **When it is sent:** a step used coordinates or a drag, a change was visible only in pixels, or a step seemed to do nothing. Apps that describe their controls well get text only. `observe_image: true` or `false` overrides this for one call.
- **Size:** 768 px on the long side, or the size of the last `win_screenshot` of that window (which in turn keeps that size unless `max_dim` says otherwise), so coordinates from either picture stay right while the window keeps its size (`scale_changed` warns when it did not).
- **Timing:** it is taken once the window stops repainting, or after about 150 ms if it never does (`still_changing: true`).
- **Pauses:** a step's `delay_ms` is a maximum. If the step changed the window, the pause ends once the window is still; a step with no visible change gets the full pause.
- **Dialogs:** if a modal dialog opened, the picture shows the dialog and `dialog_hwnd` is the window to act on.
- **`run_batch`:** back-to-back `win_act` calls on one window share one picture, from the last of them.

Measured in Windows 11 Paint (1800x1570 window, 10 strokes each way): the picture added 11 ms to a 542 ms `win_act` and replaced a 51 ms `win_screenshot` call plus the model turn needed to ask for it.

## Which monitor

By default no monitor is assumed: windows open where Windows puts them, still behind yours. To keep agent windows on a spare screen, pass `monitor` to `win_open` or `web_open`, using a device name from `win_list` (such as `"DISPLAY2"`) or `"primary"`. When several agents share a monitor, each gets its own band of it.

Put your preference in your agent's own instructions (for example `AGENTS.md`, `CLAUDE.md` or a skill): "Open windows with `monitor: 'DISPLAY2'`."

## Settings (all optional)

Put them in `%USERPROFILE%\.fastwincua\config.json`, or set the matching environment variable.

```json
{
  "park_slots": 2,
  "upload_dirs": ["D:\\Shared"],
  "privacy_block": ["my-private-project"]
}
```

| Setting | Env variable | What it does |
|---|---|---|
| `park_slots` | `FASTWINCUA_PARK_SLOTS` | How many bands a `monitor` is split into, one per agent (default 2). |
| `cursor_overlay` | `FASTWINCUA_CURSOR_OVERLAY` | Show each agent's labelled cursor (default `true`). |
| `upload_dirs` | `FASTWINCUA_UPLOAD_DIRS` (`;`-separated) | Extra folders the agent may upload files from. Downloads, Documents, Desktop, Pictures, Videos, Music and temp are allowed by default; key, password, credential and browser-data files are always refused. |
| `privacy_block` | `FASTWINCUA_PRIVACY_BLOCK` (`;`-separated) | Your own private words (project or folder names). Only used by the optional Jev page triage: content containing them is never sent. |
| | `CUA_EDGE_EXE` | Path to the browser if Edge or Chrome is not in the standard place. |

## Safety

This tool lets an AI agent click and type on your computer. Run it only with agents you trust, and watch what they do the first few times.

- The web browser is a separate, signed-out profile (`.fastwincua-profile` in this folder). The agent cannot see your logged-in accounts through it.
- File uploads go through a guard (`lib/upload-guard.mjs`) that refuses secrets and limits uploads to normal user folders.
- Foreground input (a real mouse stroke, used for canvases that ignore background input) runs only when you have been idle briefly, and focus is handed back right after.

## Optional: Cua Driver companion

`cua-driver-mcp-proxy.mjs` is a second MCP server that wraps [Cua Driver](https://github.com/trycua/cua) (MIT, installed separately). It adds `fast_web_open`, which opens pages in your own logged-in Edge when you ask for that (Edge must already be open, and it only reads or closes a window with a single tab), and trims Cua Driver's tool list to fit clients with small tool budgets. Register it the same way as above with `cua-driver-mcp-proxy.mjs` as the script. If Cua Driver is not in its default install folder, set `CUA_DRIVER_EXE`. This project is not affiliated with Cua AI, Inc.

Its optional `use_jev` page triage calls the paid TypeSafe Jev API and is off unless you set `TYPESAFE_API_KEY` and ask for it per call. Local triage is the default and free.

## Tests

```powershell
node scripts\verify-proxy.mjs          # no GUI: schemas, privacy rules, worker self-test
node scripts\live-smoke.mjs            # opens real windows (Notepad, Calculator, a browser)
node tests\live-gapfix-native.mjs      # effect checks, hung apps, refusals, monitor placement
node tests\effect\after-image.mjs      # win_act's after picture (run tests\fixtures\build.ps1 first)
node tests\effect\pause.mjs            # delay_ms ending early (same fixtures)
node scripts\live-smoke-a.mjs          # the Cua Driver proxy, in a throwaway Edge profile
```

The live tests open windows on your screen, so run them when you are not using the PC.

## License

MIT. See [LICENSE](LICENSE).

## Author

Made by [Brett Blignaut](https://brettblignaut.com), a video editor and motion designer in Sydney. See [his other tools](https://brettblignaut.com/ai-work).
