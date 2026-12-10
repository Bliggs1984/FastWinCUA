/**
 * Opt-in System-One Decision Model (TypeSafe Jev) reflex layer for FastWinCUA.
 *
 * NOT used by default (local <1 ms triage in lib/triage-local.mjs is default and free).
 * Only invoked when caller explicitly passes `use_jev: true` or calls `fast_reflex`.
 *
 * Privacy guard:
 * - A source `url` is required for every Jev call (no url -> no call, local only).
 * - Keyword & host blocklist enforced inside `askJev()` over the ENTIRE serialized
 *   outbound JSON payload (state + questions) and its raw unescaped field values,
 *   plus explicit URL/title checks.
 * - Fails closed on sensitive hosts, local networks, non-HTTP schemes, or secret patterns.
 */

import fs from "node:fs";
import { CONFIG_PATH } from "./agent-display.mjs";

const TYPESAFE_URL = "https://api.typesafe.ai/v1/systemone";
const DEFAULT_MODEL = "jev-latest";
const PRICE_PER_MTOK_USD = 0.042;
const MAX_CALL_COST_USD = 0.05;

// Host / URL / title blocklist (checked strictly against URL + window title).
const BLOCKED_ORIGIN_PATTERNS = [
  /^(?:file|edge|chrome|about|view-source|data|javascript):/i,
  /\b(xero|commbank|netbank|anz|westpac|nab|bankwest|stgeorge|st\.?\s*george|macquarie|ing\.com\.au|up\.com\.au|ibkr|interactivebrokers|amex|paypal|stripe)\b/i,
  /\b(mail\.google\.com|gmail|outlook\.live|outlook\.office|fastmail|proton\.me|protonmail)\b/i,
  /\b(my\.gov\.au|ato\.gov\.au|medicare|servicesaustralia|myhealthrecord)\b/i,
  /(?:\b(?:localhost|127\.\d+\.\d+\.\d+|0\.0\.0\.0|169\.254\.\d+\.\d+)\b|\[::1?\]|\/\/::1?(?:[:/]|$)|\[::ffff:|\[(?:fc|fd)[0-9a-f]{2}:|\[fe[89ab][0-9a-f]:)/i,
  /\b(192\.168\.\d+\.\d+|10\.\d+\.\d+\.\d+|172\.(?:1[6-9]|2\d|3[01])\.\d+\.\d+|100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d+\.\d+)\b/i,
  /\.(?:local|lan|internal|home|ts\.net)\b/i,
  /\/\/[^/\s@]+:[^/\s@]+@/i, // Embedded URL credentials user:pass@
  /[?&](?:access_token|id_token|refresh_token|api_key|apikey|token|secret|auth|code)=/i,
];

// Full-payload secret / private-data blocklist (scanned across 100% of serialized outbound JSON).
const BLOCKED_PAYLOAD_PATTERNS = [
  /\b(tax\s+return|tax\s+file\s+number|\btfn\b|medicare\s+number|superannuation\s+account)\b/i,
  /\b(bsb\s*[:#-]?\s*\d{3}[-\s]?\d{3}|account\s+number\s*[:#-]?\s*\d{6,})\b/i,
  /\b(private[\s_-]?key|-----begin\s+(?:rsa|ec|openssh|pgp)\s+private\s+key|bearer\s+[a-z0-9._-]{20,})\b/i,
  /\b(sk-[a-z0-9]{20,}|ghp_[a-z0-9]{20,}|akia[0-9a-z]{16})\b/i,
  /\b(one[-\s]?time\s+passcode|2fa\s+code|recovery\s+codes?|seed\s+phrase)\b/i,
  /\b(netbank|bankwest|st\.?\s*george|interactive\s+brokers|ibkr|xero\.com)\b/i,
];

// Your own private words (project names, folder names, family names) that must never leave this PC.
// Set FASTWINCUA_PRIVACY_BLOCK (";"-separated) or `privacy_block` (array) in %USERPROFILE%\.fastwincua\config.json.
let _userBlock;
function userBlockPattern() {
  if (_userBlock !== undefined) return _userBlock;
  let words = String(process.env.FASTWINCUA_PRIVACY_BLOCK || "").split(";");
  try {
    if (fs.existsSync(CONFIG_PATH)) {
      const cfg = JSON.parse(fs.readFileSync(CONFIG_PATH, "utf8").replace(/^\uFEFF/, ""));
      if (Array.isArray(cfg?.privacy_block)) words = words.concat(cfg.privacy_block.map(String));
    }
  } catch { /* a broken config file must not disable the built-in blocklist */ }
  words = words.map((w) => w.trim()).filter(Boolean);
  _userBlock = words.length ? new RegExp(words.map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|"), "i") : null;
  return _userBlock;
}

export function isValidHttpUrl(raw) {
  const s = String(raw || "").trim();
  if (!s || !/^https?:\/\/[^/\s\\]/i.test(s)) return false;
  try {
    const parsed = new URL(s);
    return (parsed.protocol === "http:" || parsed.protocol === "https:") && Boolean(parsed.hostname);
  } catch {
    return false;
  }
}

export function checkPrivacyBlocklist({ url = "", title = "", payloadText = "" }) {
  const cleanUrl = String(url || "").trim();
  let parsedHost = "";
  if (cleanUrl) {
    if (!isValidHttpUrl(cleanUrl)) {
      return {
        allowed: false,
        reason: `Blocked by privacy blocklist: invalid or non-http(s) URL (${cleanUrl.slice(0, 40)}).`,
      };
    }
    const parsed = new URL(cleanUrl);
    if (parsed.username || parsed.password) {
      return {
        allowed: false,
        reason: "Blocked by privacy blocklist: URL contains embedded credentials.",
      };
    }
    parsedHost = parsed.hostname;
    const hostNoTrail = parsedHost.replace(/\.+$/, "");
    if (!hostNoTrail.includes(".") && !hostNoTrail.startsWith("[")) {
      return {
        allowed: false,
        reason: `Blocked by privacy blocklist: single-label intranet hostname (${parsedHost.slice(0, 40)}).`,
      };
    }
  }

  const originText = `${cleanUrl}\n${parsedHost}\n${String(title || "")}`;
  for (const re of [...BLOCKED_ORIGIN_PATTERNS, userBlockPattern()].filter(Boolean)) {
    if (re.test(originText)) {
      return {
        allowed: false,
        reason: `Blocked by privacy blocklist (origin/title matched ${re.source}).`,
      };
    }
  }

  const fullBody = String(payloadText || "");
  for (const re of [...BLOCKED_PAYLOAD_PATTERNS, userBlockPattern()].filter(Boolean)) {
    if (re.test(fullBody)) {
      return {
        allowed: false,
        reason: `Blocked by privacy blocklist (outbound payload matched ${re.source}).`,
      };
    }
  }
  return { allowed: true };
}

function collectStrings(val, out = [], depth = 0) {
  if (depth > 16 || val === null || val === undefined) return out;
  if (typeof val === "string") out.push(val);
  else if (Array.isArray(val)) for (const v of val) collectStrings(v, out, depth + 1);
  else if (typeof val === "object") {
    for (const [k, v] of Object.entries(val)) {
      out.push(k);
      collectStrings(v, out, depth + 1);
    }
  }
  return out;
}

function getApiKey() {
  return process.env.TYPESAFE_API_KEY || null;
}

function estimateTokens(serializedBody) {
  return Math.ceil(serializedBody.length / 2) + 1;
}

function safeNum(val, fallback = 0) {
  return typeof val === "number" && Number.isFinite(val) ? val : fallback;
}

function sanitizeField(val, maxLen) {
  return String(val ?? "")
    .replace(/[\r\n\t]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, maxLen);
}

export async function askJev({
  state,
  questions,
  url = "",
  title = "",
  model = DEFAULT_MODEL,
  timeoutMs = 4500,
  signal = undefined,
}) {
  const key = getApiKey();
  if (!key) {
    return { ok: false, skipped: true, reason: "TYPESAFE_API_KEY not set in environment" };
  }

  // A source URL is mandatory: the host blocklist cannot vouch for content of unknown origin.
  const cleanUrl = String(url || "").trim();
  if (!cleanUrl) {
    return {
      ok: false,
      skipped: true,
      local_only: true,
      reason: "No source `url` given, so Jev was not called (privacy host check needs it). Use local triage.",
    };
  }
  if (!isValidHttpUrl(cleanUrl)) {
    return {
      ok: false,
      blocked: true,
      reason: `Blocked by privacy blocklist: invalid or non-http(s) source url (${cleanUrl.slice(0, 40)}).`,
    };
  }

  const bodyObj = { state, model, questions };
  const serialized = JSON.stringify(bodyObj);

  // Fail-closed privacy scan across the exact serialized outbound payload AND the raw (unescaped)
  // field values, so `\s+` patterns still match text that JSON escaping turned into `\n`/`\t`.
  const rawValues = collectStrings(bodyObj).join("\n");
  const guard = checkPrivacyBlocklist({ url: cleanUrl, title, payloadText: `${serialized}\n${rawValues}` });
  if (!guard.allowed) {
    return { ok: false, blocked: true, reason: guard.reason };
  }

  const estTokens = estimateTokens(serialized);
  const estCostUsd = (estTokens / 1e6) * PRICE_PER_MTOK_USD;
  if (estCostUsd > MAX_CALL_COST_USD) {
    return {
      ok: false,
      skipped: true,
      reason: `Estimated cost $${estCostUsd.toFixed(5)} exceeds per-call cap $${MAX_CALL_COST_USD}`,
    };
  }

  const t0 = performance.now();
  const controller = new AbortController();
  const onAbort = () => controller.abort();
  if (signal) {
    if (signal.aborted) return { ok: false, cancelled: true, reason: "Cancelled before Jev call" };
    signal.addEventListener("abort", onAbort, { once: true });
  }
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const resp = await fetch(TYPESAFE_URL, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${key}`,
        "Content-Type": "application/json",
      },
      body: serialized,
      signal: controller.signal,
    });
    if (!resp.ok) {
      const detail = (await resp.text()).slice(0, 300);
      return { ok: false, error: `HTTP ${resp.status}: ${detail}`, ms: Math.round(performance.now() - t0) };
    }
    const data = await resp.json();
    const answers = data && typeof data.answers === "object" && data.answers ? data.answers : null;
    if (!answers) {
      return { ok: false, error: "Unexpected Jev response shape (missing answers)", ms: Math.round(performance.now() - t0) };
    }
    return {
      ok: true,
      answers,
      ms: Math.round(performance.now() - t0),
      estTokens,
      estCostUsd: Number(estCostUsd.toFixed(6)),
    };
  } catch (err) {
    return {
      ok: false,
      cancelled: Boolean(signal?.aborted),
      error: err.name === "AbortError" ? (signal?.aborted ? "Cancelled" : `Jev timed out after ${timeoutMs}ms`) : err.message,
      ms: Math.round(performance.now() - t0),
    };
  } finally {
    clearTimeout(timer);
    if (signal) signal.removeEventListener("abort", onAbort);
  }
}

export async function triagePage({ url = "", title = "", text = "", signal } = {}) {
  const state = {
    url: sanitizeField(url, 300),
    title: sanitizeField(title, 200),
    text_sample: String(text || "").slice(0, 2200),
    text_length: String(text || "").length,
  };

  const questions = {
    page_state: {
      type: "choice",
      instructions: "What is the current visible state of this web page based on `url`, `title`, and `text_sample`?",
      criteria: {
        content_ready: "Real page content, search results, listings, or articles are visible and readable.",
        loading_skeleton: "The page is still loading, blank, or only showing chrome/navigation without main results.",
        login_wall: "A sign-in, join, or authentication prompt blocks access to the requested content.",
        captcha_or_bot_check: "A CAPTCHA, security verification, Cloudflare Turnstile, or anti-bot challenge blocks the page.",
        error_or_empty: "An error page (404/500/network error) or an explicit 'no results found' message is shown.",
      },
    },
    needs_human_gate: {
      type: "noul",
      instructions: "Does this page require a human to sign in or pass a CAPTCHA/security check before reading content?",
    },
  };

  const res = await askJev({ state, questions, url, title, signal });
  if (!res.ok) return res;

  const ps = res.answers.page_state || {};
  const gate = res.answers.needs_human_gate || {};
  const gateProb = safeNum(gate.noul, 1); // Fail safe on missing gate probability.
  const stateLabel = typeof ps.choice === "string" ? ps.choice : "unknown";
  const stopForHuman =
    stateLabel === "login_wall" ||
    stateLabel === "captcha_or_bot_check" ||
    stateLabel === "unknown" ||
    gateProb >= 0.7;

  return {
    ok: true,
    engine: "jev",
    page_state: stateLabel,
    page_state_conf: Number(safeNum(ps.confidence, 0).toFixed(2)),
    needs_human_prob: Number(gateProb.toFixed(3)),
    decision: stopForHuman ? "stop_for_human" : stateLabel === "loading_skeleton" ? "wait_more" : "proceed",
    ms: res.ms,
    estCostUsd: res.estCostUsd,
  };
}

/**
 * Pick the best UI element from candidate UIA rows.
 * Both `has_match` and `best_element` read sanitized candidates from shared `state.elements`
 * (untrusted UI labels never enter `questions.*.criteria`).
 */
export async function pickElement({ goal, elements = [], url = "", title = "", signal } = {}) {
  const capped = Array.isArray(elements) ? elements.slice(0, 25) : [];
  if (capped.length === 0) {
    return { ok: true, matched: false, reason: "No candidate elements supplied", ms: 0, estCostUsd: 0 };
  }

  const stateElements = {};
  const criteria = {};
  const keyToElement = new Map();

  capped.forEach((el, idx) => {
    const cleanRole = sanitizeField(el?.role || "control", 24).replace(/[^a-zA-Z0-9]+/g, "_").toLowerCase() || "control";
    const optKey = `el_${idx}_${cleanRole}`;
    stateElements[optKey] = {
      role: sanitizeField(el?.role || "control", 32),
      label: sanitizeField(el?.label || "", 100),
      ...(el?.value ? { value: sanitizeField(el.value, 60) } : {}),
    };
    criteria[optKey] = `The UI element stored at \`elements.${optKey}\` best advances \`user_goal\`.`;
    keyToElement.set(optKey, el);
  });

  const state = {
    user_goal: sanitizeField(goal, 240),
    window_title: sanitizeField(title, 160),
    elements: stateElements,
  };

  const questions = {
    has_match: {
      type: "noul",
      instructions: "Does any UI element in `elements` clearly match and advance `user_goal`?",
    },
    best_element: {
      type: "choice",
      instructions: "Which UI element key in `elements` best advances `user_goal`?",
      criteria,
    },
  };

  const res = await askJev({ state, questions, url, title, signal });
  if (!res.ok) return res;

  const hasMatchProb = safeNum(res.answers.has_match?.noul, 0);
  const chosenKey = res.answers.best_element?.choice;
  const chosenConf = Number(safeNum(res.answers.best_element?.confidence, 0).toFixed(2));
  const matched = hasMatchProb >= 0.6 && typeof chosenKey === "string" && keyToElement.has(chosenKey);

  return {
    ok: true,
    engine: "jev",
    matched,
    has_match_prob: Number(hasMatchProb.toFixed(3)),
    confidence: chosenConf,
    selected: matched ? keyToElement.get(chosenKey) : null,
    ms: res.ms,
    estCostUsd: res.estCostUsd,
  };
}

export async function rankItems({ goal, items = [], url = "", title = "", signal } = {}) {
  const capped = (Array.isArray(items) ? items : []).slice(0, 15).map((it, idx) => ({
    id: `item_${idx}`,
    text: sanitizeField(it, 450),
  }));
  if (capped.length === 0) {
    return { ok: true, engine: "jev", matches: [], ms: 0, estCostUsd: 0 };
  }

  const state = { goal: sanitizeField(goal, 240) };
  const questions = {};
  for (const entry of capped) {
    state[entry.id] = entry.text;
    questions[entry.id] = {
      type: "noul",
      instructions: `Does \`${entry.id}\` strongly match \`goal\`?`,
    };
  }

  const res = await askJev({ state, questions, url, title, signal });
  if (!res.ok) return res;

  const scored = capped
    .map((entry, idx) => ({
      index: idx,
      prob: Number(safeNum(res.answers[entry.id]?.noul, 0).toFixed(3)),
      text: entry.text,
    }))
    .sort((a, b) => b.prob - a.prob);

  return {
    ok: true,
    engine: "jev",
    matches: scored.filter((s) => s.prob >= 0.6),
    all_scores: scored.map(({ index, prob }) => ({ index, prob })),
    ms: res.ms,
    estCostUsd: res.estCostUsd,
  };
}
