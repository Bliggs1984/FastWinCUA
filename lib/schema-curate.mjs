/**
 * Curated MCP schema compaction & host playbook injection for FastWinCUA.
 *
 * - Default `compact` profile hides 24 dead-weight/deprecated/cosmetic tools and
 *   strips verbose `outputSchema` bloat so Antigravity ACP (~55 KB global eager cap)
 *   never drops core tools while preserving crisp fast-path hints across Gemini,
 *   Claude, and Codex.
 * - `CUA_PROXY_PROFILE=full` restores all 63 upstream tools + composite tools.
 * - Adds `fast_web_open` (1-call background web open & extract in the user's Edge),
 *   `fast_app_open` (1-call background launch/find + park + lean UIA read for ANY
 *   Windows desktop app), and `fast_reflex` (opt-in TypeSafe Jev helper).
 */

import { agentDisplaySummary } from "./agent-display.mjs";

export const TOTAL_BUDGET_BYTES = 38000;

export const HIDDEN_COMPACT_TOOLS = new Set([
  "get_accessibility_tree",
  "replay_trajectory",
  "install_ffmpeg",
  "move_cursor",
  "set_agent_cursor_enabled",
  "set_agent_cursor_motion",
  "get_agent_cursor_state",
  "set_agent_cursor_theme",
  "set_agent_cursor_badge",
  "get_cursor_position",
  "start_recording",
  "stop_recording",
  "get_recording_state",
  "check_for_update",
  "install_extension",
  "parse_visual_regions",
  "health_report",
  "check_permissions",
  "debug_window_info",
  "get_config",
  "set_config",
  "list_sessions",
  "get_session",
  "list_apps",
]);

export const HOST_PLAYBOOK_INSTRUCTIONS = [
  "",
  "## FastWinCUA Sub-10s Fast Path (Windows Host)",
  `- Window placement: ${agentDisplaySummary()} Never probe monitors via PowerShell.`,
  "- WEB PAGES: use the `fastwincua` server's `web_open({url})` (isolated, signed-out browser). `fast_web_open` opens a window in the USER'S OWN logged-in Edge: use it ONLY when the user asks to use their open/logged-in browser. It takes `{url, extract_query?, filter_goal?}` with deep-link query params; local $0 triage (Jev opt-in via `use_jev:true`).",
  "- ANY DESKTOP APP (1 call, $0, background launch): Call `fast_app_open({app, path?, query?, park?})` to find/launch any Windows app in the background and return its lean UIA tree (`include_screenshot:false`) in one call.",
  "- UIA LOOPS (1 call): Use `run_script` (UIA/native tools ONLY, not browser_*). API: `cua.getApp({pid,windowId})`, `app.query({role?,name?})` -> `[{element_token,label,role}]`, `app.click({element_token})` (pass ONLY the token, never the whole query row), `app.typeText(s,t?)`, `app.scroll(t,dir,amt)`, `app.waitFor(...)`, `app.getState({include_screenshot:false,since:'latest'})`.",
  "- LEAN READS: Always pass `include_screenshot:false` + narrow `query` + `since:'latest'` on re-reads; never follow `run_steps(..., observe:{})` with a duplicate `get_window_state`.",
  "- BROWSER ROUTE: Skip `browser_prepare` unless `--grant existing-profile` is active. In the user's own Edge (only when asked) use `fast_web_open`, `page(get_text)`, and `run_script`/UIA.",
].join("\n");

const CORE_TOP_DESCRIPTIONS = {
  get_window_state:
    "Read a window's UIA tree as compact Markdown (`[N]` -> `<snapshot_id>:N`). FAST PATH: pass `include_screenshot:false`, narrow `query` (`a|b`), and `since:'latest'` on re-reads to avoid spillover.",
  run_steps:
    "Batch multiple UIA/native actions in ONE call (stops on first failure). `observe:{}` already defaults to `since:'latest'` + `include_screenshot:false` — never follow with a duplicate `get_window_state`. Keep `delay_ms` 50-200.",
  run_script:
    "Run async JS inside Cua Driver in ONE call (UIA/native tools ONLY, not browser_*). API: `const app = await cua.getApp({pid,windowId})`; `app.query({role?,name?})` -> `[{element_token,label,role}]`, `app.click({element_token: r[0].element_token})` (token ONLY, not the whole row), `app.typeText(s,t?)`, `app.scroll(t,dir,amt)`, `app.waitFor(...)`, `app.getState({include_screenshot:false,since:'latest'})`, `cua.sleep(ms)`. Return JSON.",
  launch_app:
    "Launch a Windows app hidden (SW_SHOWNOACTIVATE, no focus steal). Prefer `fast_app_open` for desktop apps; for web pages use the `fastwincua` server's `web_open`.",
  set_window_frame:
    `Move/resize a top-level window without stealing focus. ${agentDisplaySummary()}`,
  page:
    "Read visible text (`action:'get_text'`) or query DOM (`action:'query_dom'`) on Edge/Chrome via UIA with NO CDP consent required and NO screenshot overhead.",
  get_browser_state:
    "Inspect a CDP-attached browser tab (requires `--grant existing-profile`). Use `include_screenshot:false` and `snapshot_format:'semantic_v2'` when attached.",
  browser_prepare:
    "Attach CDP browser tools. Requires `--grant existing-profile` for existing Edge; skip and use `page`/UIA (or `fast_web_open` if the user asked for their own browser) if not granted.",
  click:
    "Left-click via `element_token` (`<snapshot_id>:N`, background UIA) or screenshot `(x,y)`. Prefer `run_steps` or `run_script` for multi-step flows.",
  verify_state:
    "Verify expected UIA element/window predicates at checkpoints without taking a screenshot.",
};

const CORE_PROP_HINTS = {
  get_window_state: {
    pid: "Process ID from list_windows",
    window_id: "HWND from list_windows",
    include_screenshot: "Set false for fast tree-only reads (avoids PNG bloat)",
    query: "Case-insensitive substring (`a|b`); non-matches cost nothing",
    since: "Pass 'latest' or prior snapshot_id for tiny diff re-reads",
    max_elements: "Cap nodes walked (saved default 150)",
    max_depth: "Cap tree depth (saved default 12)",
    timeout_ms: "Walk budget ms (default 1000)",
    tree_format: "'markdown' (compact), 'elements', or 'both'",
  },
  run_steps: {
    pid: "Target process ID",
    window_id: "Target HWND",
    steps: "Ordered actions [{tool, args, wait_for?, expect?}]",
    delay_ms: "Pause between steps ms (use 50-200)",
    delivery_mode: "'background' (default, no focus steal) or 'foreground'",
    observe: "Pass {} for diff-only end read (no screenshot); omit duplicate get_window_state",
  },
  run_script: {
    script: "Async JS function body using `cua` API; `return` JSON result",
    timeout_ms: "Max ms (default 30000, max 120000)",
    max_calls: "Max internal driver calls (default 100, max 500)",
    session: "Short session label",
  },
  launch_app: {
    launch_path: "Exact .exe path or shell:appsFolder AUMID",
    path: "Executable path",
    aumid: "Packaged Win11 app AUMID",
    additional_arguments: "CLI args",
    start_minimized: "Launch minimized (background UIA still works)",
  },
  page: {
    action: "'get_text' (visible text, no CDP needed) or 'query_dom'",
    pid: "Edge/Chrome pid",
    window_id: "Target HWND",
    css_selector: "Selector for query_dom (e.g. 'a', 'h2', 'button')",
  },
};

export const COMPOSITE_TOOLS = [
  {
    name: "fast_web_open",
    description:
      `Opens a page in the USER'S OWN logged-in Edge. Use ONLY when the user asks to use their open/logged-in browser; for every other web page use the \`fastwincua\` server's \`web_open\`. Opens a new proxy-owned Edge window (proven by a URL marker) in the background (parked only if this machine configures a park frame), waits for render, runs local $0 triage, returns bounded text, requested_url, final_url and focus_changed. ok:false on browser error pages.`,
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["url"],
      properties: {
        url: { type: "string", description: "Full http(s) URL (deep-link search filters in query params)" },
        max_wait_ms: { type: "integer", minimum: 500, maximum: 15000, description: "Max render wait ms (default 6000)" },
        min_chars: { type: "integer", minimum: 50, maximum: 5000, description: "Text threshold to settle early (default 350)" },
        max_chars: { type: "integer", minimum: 500, maximum: 24000, description: "Max text chars returned (default 12000)" },
        extract_query: { type: "string", description: "Optional UIA substring (`a|b`) to also return clickable element tokens" },
        filter_goal: { type: "string", description: "Optional goal to rank text chunks locally ($0) or via Jev if use_jev:true" },
        triage: { type: "boolean", description: "Run <1ms local page-state check (default true, $0)" },
        use_jev: { type: "boolean", description: "Opt-in paid TypeSafe Jev (~300ms, privacy-blocklisted); default false" },
        close_previous: { type: "boolean", description: "Close prior proxy-owned Edge window in background (default true)" },
        session: { type: "string", description: "Optional short Cua session label" },
      },
    },
  },
  {
    name: "fast_app_open",
    description:
      `1-call sub-2s desktop app open/find & lean UIA read for ANY Windows app (Notepad, Calculator, Settings, Explorer, DaVinci Resolve, Electron). Background launch (SW_SHOWNOACTIVATE) if needed, parks windows it created only if this machine configures a park frame, reports focus_changed, and returns clickable UIA tokens (no screenshot).`,
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["app"],
      properties: {
        app: { type: "string", description: "App name or exe substring to find/launch (e.g. 'notepad', 'calc', 'Resolve')" },
        path: { type: "string", description: "Optional full .exe path for launching if not running" },
        aumid: { type: "string", description: "Optional Win11 packaged app AUMID (e.g. Microsoft.WindowsCalculator_8wekyb3d8bbwe!App)" },
        args: { type: "array", items: { type: "string" }, description: "Optional CLI arguments when launching" },
        park: { type: "boolean", description: "Park a window this call created in the machine's configured park frame (default true; no-op when none is configured)" },
        park_existing: { type: "boolean", description: "Also park a pre-existing (user) window when parking is configured (default false)" },
        reuse_existing: { type: "boolean", description: "Reuse an existing non-minimized matching window (default true)" },
        query: { type: "string", description: "Optional UIA substring filter (`a|b`) for initial tree read" },
        max_elements: { type: "integer", minimum: 10, maximum: 400, description: "Max UIA elements (default 150)" },
        max_depth: { type: "integer", minimum: 2, maximum: 20, description: "Max UIA depth (default 12)" },
        wait_ms: { type: "integer", minimum: 500, maximum: 10000, description: "Max wait for launched window ms (default 3500)" },
        session: { type: "string", description: "Optional short Cua session label" },
      },
    },
  },
  {
    name: "fast_reflex",
    description:
      "Opt-in (~300ms, paid) TypeSafe Jev System-One judgment for fuzzy triage, picking a UIA element token, or ranking text items. Protected by a full-payload keyword/host privacy blocklist.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["mode"],
      properties: {
        mode: { type: "string", enum: ["triage_page", "pick_element", "rank_items"], description: "Reflex type" },
        goal: { type: "string", description: "Goal for pick_element or rank_items" },
        url: { type: "string", description: "Source page URL; required for Jev (privacy blocklist). Omitted -> local-only result" },
        title: { type: "string", description: "Window/page title" },
        text: { type: "string", description: "Page text sample for triage_page" },
        elements: {
          type: "array",
          description: "Candidate UIA elements [{element_token, role, label, value?}] for pick_element",
          items: { type: "object" },
        },
        items: {
          type: "array",
          description: "Candidate text items (max 15) for rank_items",
          items: { type: "string" },
        },
      },
    },
  },
];

export function trimText(text, maxLen) {
  if (typeof text !== "string") return text;
  const normalized = text.replace(/\s+/g, " ").trim();
  if (normalized.length <= maxLen) return normalized;
  if (maxLen <= 12) return normalized.slice(0, maxLen);
  const slice = normalized.slice(0, maxLen - 1);
  const lastPeriod = slice.lastIndexOf(". ");
  if (lastPeriod >= Math.floor(maxLen * 0.45)) {
    return slice.slice(0, lastPeriod + 1);
  }
  const lastSpace = slice.lastIndexOf(" ");
  const cut = lastSpace >= Math.floor(maxLen * 0.5) ? slice.slice(0, lastSpace) : slice;
  return cut.replace(/[,;:\s]+$/, "") + "…";
}

export function compactSchemaNode(node, propDescMax, propHintMap = null) {
  if (!node || typeof node !== "object" || Array.isArray(node)) return node;

  const out = {};
  for (const [k, v] of Object.entries(node)) {
    if (k === "description" && typeof v === "string") {
      if (propDescMax > 0) out[k] = trimText(v, propDescMax);
      continue;
    }
    if (k === "default" || k === "const" || k === "enum" || k === "examples") {
      out[k] = v;
      continue;
    }
    if (k === "properties" && v && typeof v === "object" && !Array.isArray(v)) {
      const propsOut = {};
      for (const [propName, propSchema] of Object.entries(v)) {
        const compactedProp = compactSchemaNode(propSchema, propDescMax, null);
        if (propHintMap && propHintMap[propName] && compactedProp && typeof compactedProp === "object") {
          compactedProp.description = propHintMap[propName];
        }
        propsOut[propName] = compactedProp;
      }
      out[k] = propsOut;
      continue;
    }
    if (k === "items") {
      out[k] = Array.isArray(v)
        ? v.map((item) => compactSchemaNode(item, propDescMax, null))
        : compactSchemaNode(v, propDescMax, null);
      continue;
    }
    if ((k === "anyOf" || k === "oneOf" || k === "allOf") && Array.isArray(v)) {
      out[k] = v.map((branch) => compactSchemaNode(branch, propDescMax, null));
      continue;
    }
    if (k === "additionalProperties" && v && typeof v === "object") {
      out[k] = compactSchemaNode(v, propDescMax, null);
      continue;
    }
    out[k] = v;
  }
  return out;
}

export function measureTool(tool) {
  return Buffer.byteLength(
    JSON.stringify({
      name: tool.name,
      description: tool.description,
      parameters: tool.inputSchema,
    }),
    "utf8"
  );
}

export function measureAll(tools) {
  let sum = 0;
  for (const t of tools) sum += measureTool(t);
  return sum;
}

export function curateTools(rawTools, { profile = "compact", budgetBytes = TOTAL_BUDGET_BYTES } = {}) {
  const filtered =
    profile === "full"
      ? rawTools
      : rawTools.filter((t) => !HIDDEN_COMPACT_TOOLS.has(t.name));

  const existingNames = new Set(filtered.map((t) => t.name));
  const combined = [...COMPOSITE_TOOLS.filter((t) => !existingNames.has(t.name)), ...filtered];

  const passes = [
    { otherTopMax: 160, otherPropMax: 55, keepCoreHints: true },
    { otherTopMax: 120, otherPropMax: 30, keepCoreHints: true },
    { otherTopMax: 95, otherPropMax: 0, keepCoreHints: true },
    { otherTopMax: 70, otherPropMax: 0, keepCoreHints: true },
    { otherTopMax: 55, otherPropMax: 0, keepCoreHints: false },
  ];

  let result = combined;
  for (const { otherTopMax, otherPropMax, keepCoreHints } of passes) {
    result = combined.map((tool) => {
      if (tool.name === "fast_web_open" || tool.name === "fast_app_open" || tool.name === "fast_reflex") {
        return tool;
      }
      const isCore = Object.prototype.hasOwnProperty.call(CORE_TOP_DESCRIPTIONS, tool.name);
      const topDesc = isCore
        ? CORE_TOP_DESCRIPTIONS[tool.name]
        : typeof tool.description === "string"
          ? trimText(tool.description, otherTopMax)
          : tool.description;
      const hintMap = keepCoreHints ? CORE_PROP_HINTS[tool.name] || null : null;
      const schema = tool.inputSchema
        ? compactSchemaNode(tool.inputSchema, isCore ? 0 : otherPropMax, hintMap)
        : tool.inputSchema;

      // Strip verbose outputSchema in compact mode (saves ~36 KB of wire JSON).
      const { outputSchema, ...rest } = tool;
      return {
        ...(profile === "full" ? tool : rest),
        description: topDesc,
        inputSchema: schema,
      };
    });

    if (measureAll(result) <= budgetBytes) {
      return result;
    }
  }
  return result;
}
