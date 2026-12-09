/**
 * Zero-cost (<1 ms), 100% local page triage & chunk ranking.
 * No network calls, no API fees, zero privacy exposure.
 */

const CAPTCHA_RE =
  /\b(verify you are human|are you a robot|captcha|recaptcha|hcaptcha|cloudflare turnstile|security verification|unusual traffic|complete the security check|bot detection|press & hold)\b/i;

const LOGIN_URL_RE = /\/(login|signin|sign-in|authwall|uas\/login|checkpoint\/challenge|accounts\/login)\b/i;
const LOGIN_TEXT_RE =
  /\b(sign in to continue|log in to continue|join now to view|enter your password|sign in with your account|create an account to continue|sign in or join)\b/i;

const ERROR_TEXT_RE =
  /\b(404 not found|page not found|500 internal server error|this page isn'?t working|err_name_not_resolved|err_connection_refused|no matching jobs found|no results found|something went wrong)\b/i;

// Browser-generated network/navigation error pages (Edge/Chrome). Navigation failed: never "proceed".
const BROWSER_ERROR_RE =
  /(?:\bERR_[A-Z_]{4,}\b|DNS_PROBE_[A-Z_]+|can[’']t reach this page|this site can[’']t be reached|this page isn[’']t working|took too long to respond|^\s*Hmm+(?:\.{2,}|…)\s*can[’']t\b)/im;

// Browser error pages are short; a long page that merely mentions "ERR_CONNECTION_REFUSED" is content.
const BROWSER_ERROR_MAX_CHARS = 3000;

export function isBrowserErrorPage(text = "", title = "") {
  const t = String(text || "");
  if (t.trim().length > BROWSER_ERROR_MAX_CHARS) return false;
  const head = `${String(title || "")}\n${t.slice(0, 1500)}`;
  return BROWSER_ERROR_RE.test(head);
}

// The URL a Chromium browser reports for its own network-error page (only visible over CDP).
const BROWSER_ERROR_URL_RE = /^(?:chrome|edge)-error:/i;

export function isBrowserErrorUrl(url = "") {
  return BROWSER_ERROR_URL_RE.test(String(url || "").trim());
}

/**
 * Browser error check for callers that know the real document URL (CDP: pass `is_cdp: true`).
 * An error URL is always an error page. The text heuristic then only runs where there is no real
 * document (empty / about: URL), so an https page that merely quotes "ERR_CONNECTION_REFUSED" is content.
 * Without `is_cdp` (UIA text, URL unknown or unreliable) the text heuristic decides, as before.
 */
export function isBrowserErrorDocument({ url = "", title = "", text = "", is_cdp = false } = {}) {
  if (!is_cdp) return isBrowserErrorPage(text, title);
  const u = String(url || "").trim();
  if (isBrowserErrorUrl(u)) return true;
  if (!u || /^about:/i.test(u)) return isBrowserErrorPage(text, title);
  return false;
}

const BLANK_OR_NTP_RE =/^(?:new tab|top sites|edge:\/\/|about:blank|untitled|\s)*$/i;

export function isBlankOrNtp(text = "", title = "") {
  const t = String(text || "").trim();
  const ti = String(title || "").trim();
  if (!t) return true;
  if (BLANK_OR_NTP_RE.test(t)) return true;
  if (/^(?:new tab|about:blank|untitled)/i.test(ti) && t.length < 600) return true;
  if (/top sites|quick links|microsoft start/i.test(t.slice(0, 250)) && t.length < 550) return true;
  return false;
}

/**
 * Deterministic <1 ms page state check.
 * Returns the exact same decision contract as Jev triagePage (`proceed` | `wait_more` | `stop_for_human`),
 * plus `error_page` / `stop` for browser network-error pages (navigation failed).
 * Optional `ready_state`: when "complete", short non-blank text counts as content_ready, not wait_more.
 * Optional `is_cdp`: `url` is the real document URL read over CDP, so the browser-error check trusts the
 * URL scheme instead of guessing from page text (see isBrowserErrorDocument). Default false = unchanged.
 */
export function localTriagePage({ url = "", title = "", text = "", ready_state = undefined, is_cdp = false }) {
  const t0 = performance.now();
  const cleanText = String(text || "").trim();
  const head = `${title}\n${cleanText.slice(0, 2500)}`;

  let page_state = "content_ready";
  let reason = "Readable content extracted.";
  let decision = "proceed";

  if (isBrowserErrorDocument({ url, title, text: cleanText, is_cdp })) {
    page_state = "error_page";
    reason = "Browser network/navigation error page (navigation failed).";
    decision = "stop";
  } else if (CAPTCHA_RE.test(head)) {
    page_state = "captcha_or_bot_check";
    reason = "Detected CAPTCHA or anti-bot verification text.";
    decision = "stop_for_human";
  } else if (isBlankOrNtp(cleanText, title) || cleanText.length < 180) {
    if (ERROR_TEXT_RE.test(head)) {
      page_state = "error_or_empty";
      reason = "Detected error or empty-results page.";
      decision = "proceed";
    } else if (LOGIN_URL_RE.test(url) || LOGIN_TEXT_RE.test(head)) {
      page_state = "login_wall";
      reason = "Detected login wall on short/gated page.";
      decision = "stop_for_human";
    } else if (ready_state === "complete" && !isBlankOrNtp(cleanText, title)) {
      page_state = "content_ready";
      reason = `Short page fully loaded (${cleanText.length} chars, readyState complete).`;
      decision = "proceed";
    } else {
      page_state = "loading_skeleton";
      reason = `Page text still short/blank (${cleanText.length} chars).`;
      decision = "wait_more";
    }
  } else if (
    (/^(?:log\s*in|sign\s*in)\b/i.test(String(title || "").trim()) &&
      (LOGIN_TEXT_RE.test(cleanText.slice(0, 1200)) || /\b(sign in with|join now|forgot password)\b/i.test(cleanText.slice(0, 1200)))) ||
    ((LOGIN_URL_RE.test(url) || LOGIN_TEXT_RE.test(cleanText.slice(0, 800))) && cleanText.length < 1400)
  ) {
    page_state = "login_wall";
    reason = "Page appears gated behind a sign-in prompt.";
    decision = "stop_for_human";
  } else if (ERROR_TEXT_RE.test(cleanText.slice(0, 800)) && cleanText.length < 1000) {
    page_state = "error_or_empty";
    reason = "Detected error or no-results message.";
    decision = "proceed";
  }

  return {
    ok: true,
    engine: "local",
    page_state,
    decision,
    reason,
    ms: Number((performance.now() - t0).toFixed(2)),
    cost_usd: 0,
  };
}

export function splitCandidateChunks(text, maxChunks = 15) {
  const clean = String(text || "");
  const rawBlocks = clean
    .split(/\n{2,}/)
    .map((b) => b.replace(/\s+/g, " ").trim())
    .filter((b) => b.length >= 35);
  if (rawBlocks.length >= 3) return rawBlocks.slice(0, maxChunks);

  const lines = clean.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const chunks = [];
  let buf = "";
  for (const l of lines) {
    if (buf.length + l.length > 280 && buf.length > 40) {
      chunks.push(buf);
      buf = l;
    } else {
      buf = buf ? `${buf} | ${l}` : l;
    }
  }
  if (buf.length > 35) chunks.push(buf);
  return chunks.slice(0, maxChunks);
}

/**
 * Deterministic <1 ms keyword/salary chunk scorer ($0, local only).
 */
export function localRankItems({ goal = "", items = [] }) {
  const t0 = performance.now();
  const stopWords = new Set([
    "the", "and", "for", "that", "with", "from", "this", "have", "are", "was", "were",
    "job", "jobs", "role", "roles", "paying", "pay", "require", "requiring", "requires", "find",
  ]);
  const tokens = String(goal)
    .toLowerCase()
    .match(/[a-z0-9$]+/g)
    ?.filter((w) => w.length >= 2 && !stopWords.has(w)) ?? [];
  const uniqueTokens = [...new Set(tokens)];

  // Detect salary floor in goal (e.g. "150k", "$150,000", "a$150k").
  const salMatch = String(goal).match(/\$?\s*(\d{2,3})\s*k\b|\$?\s*(\d{3}),(\d{3})/i);
  const minSalary = salMatch
    ? salMatch[1]
      ? Number(salMatch[1]) * 1000
      : Number(salMatch[2]) * 1000 + Number(salMatch[3])
    : null;

  const scored = items.slice(0, 15).map((raw, index) => {
    const text = String(raw).slice(0, 450);
    const lower = text.toLowerCase();
    let hits = 0;
    for (const tok of uniqueTokens) {
      if (lower.includes(tok)) hits++;
    }
    let score = uniqueTokens.length > 0 ? hits / uniqueTokens.length : 0;

    if (minSalary) {
      const nums = [...text.matchAll(/(?:a\$|\$)\s*(\d{2,3})(?:,(\d{3})|\s*k\b)/gi)].map((m) =>
        m[2] ? Number(m[1]) * 1000 + Number(m[2]) : Number(m[1]) * 1000
      );
      if (nums.some((n) => n >= minSalary)) score = Math.min(1, score + 0.35);
      else if (nums.length > 0 && nums.every((n) => n < minSalary)) score = Math.max(0, score - 0.25);
    }

    return { index, score: Number(score.toFixed(3)), text };
  });

  scored.sort((a, b) => b.score - a.score);
  return {
    ok: true,
    engine: "local",
    matches: scored.filter((s) => s.score >= 0.35).slice(0, 8),
    ms: Number((performance.now() - t0).toFixed(2)),
    cost_usd: 0,
  };
}
