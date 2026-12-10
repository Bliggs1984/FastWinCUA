// Page-side code for the isolated browser (split out of cdp-client.mjs, refactor plan 2026-12-10 step 3).
// No imports and no Node-only names: the page functions are stringified and run inside the page.
// Node-side only: the pageFnSrc cache and pageExpr, which build the expression (verify-proxy checks this).

// ---------------------------------------------------------------------------------------------
// Page-side code. These functions are never called in Node: they are stringified and evaluated in
// the page as `fn(H, args)`, where H is the object pageHelpers() returns. Nothing is left on `window`.
// ---------------------------------------------------------------------------------------------

export function pageHelpers() {
  const MAX_DEPTH = 4; // nesting of open shadow roots / same-origin iframes we follow
  const INTERACTIVE =
    "a,button,input,textarea,select,summary,[role=button],[role=link],[role=textbox],[role=searchbox],[role=tab],[role=option],[role=menuitem],[role=checkbox],[role=radio],[role=switch],[role=combobox],[contenteditable=true]";
  const CLICKABLE = INTERACTIVE + ",label";
  const EDITABLE = "input:not([type=hidden]),textarea,[contenteditable=true],[contenteditable=''],[role=textbox],[role=searchbox],[role=combobox]";

  const squash = (s) => String(s == null ? "" : s).replace(/\s+/g, " ").trim();
  const attr = (el, name) => (el.getAttribute && el.getAttribute(name)) || "";
  const winOf = (node) => (node.nodeType === 9 ? node.defaultView : node.ownerDocument && node.ownerDocument.defaultView) || window;
  const isFrame = (el) => el.localName === "iframe" || el.localName === "frame";
  const frameDoc = (el) => {
    try {
      const d = el.contentDocument;
      return d && d.documentElement ? d : null;
    } catch (e) {
      return null; // cross-origin
    }
  };
  // Where a frame's own viewport starts inside its parent's viewport (border and padding included).
  const frameInset = (fe) => {
    const r = fe.getBoundingClientRect();
    const cs = winOf(fe).getComputedStyle(fe);
    return {
      left: r.left + fe.clientLeft + (parseFloat(cs.paddingLeft) || 0),
      top: r.top + fe.clientTop + (parseFloat(cs.paddingTop) || 0),
      width: r.width,
      height: r.height,
    };
  };
  // Shadow-including "a contains b".
  const incl = (a, b) => {
    for (let n = b; n; n = n.parentNode || n.host) if (n === a) return true;
    return false;
  };

  // Every tree we can see into: the document, open shadow roots, same-origin iframe documents.
  const roots = () => {
    const out = [];
    const walk = (root, depth) => {
      out.push(root);
      if (depth >= MAX_DEPTH) return;
      const all = root.querySelectorAll("*");
      for (let i = 0; i < all.length; i++) {
        const el = all[i];
        if (el.shadowRoot) walk(el.shadowRoot, depth + 1);
        else if (isFrame(el)) {
          const d = frameDoc(el);
          if (d) walk(d, depth + 1);
        }
      }
    };
    walk(document, 0);
    return out;
  };
  // The main document first (fast path), then shadow roots and frames. Throws on an invalid selector.
  const deepQuery = (sel) => {
    const hit = document.querySelector(sel);
    if (hit) return hit;
    const rs = roots();
    for (let i = 1; i < rs.length; i++) {
      const el = rs[i].querySelector(sel);
      if (el) return el;
    }
    return null;
  };
  const deepQueryAll = (sel) => {
    const out = [];
    const rs = roots();
    for (let i = 0; i < rs.length; i++) {
      const list = rs[i].querySelectorAll(sel);
      for (let j = 0; j < list.length; j++) out.push(list[j]);
    }
    return out;
  };

  const visible = (el) => {
    const r = el.getBoundingClientRect();
    if (r.width === 0 || r.height === 0) return false;
    const cs = winOf(el).getComputedStyle(el);
    return cs.display !== "none" && cs.visibility !== "hidden" && cs.visibility !== "collapse";
  };

  // Names a form field goes by: aria-label, <label>, aria-labelledby, placeholder, title, name, id.
  const fieldLabels = (el) => {
    const out = [attr(el, "aria-label")];
    if (el.labels) for (let i = 0; i < el.labels.length; i++) out.push(el.labels[i].innerText);
    const by = attr(el, "aria-labelledby");
    if (by) {
      const root = el.getRootNode();
      for (const id of by.split(/\s+/)) {
        const n = root.getElementById ? root.getElementById(id) : null;
        if (n) out.push(n.innerText);
      }
    }
    out.push(el.placeholder, el.title, attr(el, "name"), el.id);
    return out.map(squash).filter(Boolean);
  };
  const label = (el) => {
    const tag = el.localName;
    const type = String(el.type || "").toLowerCase();
    if (tag === "input" && (type === "submit" || type === "button" || type === "reset")) return squash(el.value || attr(el, "aria-label") || el.title || type);
    if (tag === "input" && type === "image") return squash(el.alt || attr(el, "aria-label") || el.title);
    if (tag === "input" || tag === "select" || tag === "textarea") return fieldLabels(el)[0] || "";
    const role = attr(el, "role");
    if (el.isContentEditable || role === "textbox" || role === "searchbox" || role === "combobox") {
      const named = fieldLabels(el)[0];
      if (named) return named;
    }
    let s = squash(el.innerText);
    if (!s) s = squash(attr(el, "aria-label") || el.title);
    if (!s && el.querySelector) {
      const pic = el.querySelector("img[alt],svg[aria-label],[aria-label]");
      if (pic) s = squash(pic.getAttribute("alt") || pic.getAttribute("aria-label"));
    }
    return s || fieldLabels(el)[0] || "";
  };

  // mode: "click" (anything clickable), "edit" (text fields), "select" (<select>), "file" (file inputs).
  const findByText = (text, mode) => {
    const want = squash(text).toLowerCase();
    if (!want) return null;
    const sel = mode === "edit" ? EDITABLE : mode === "select" ? "select" : mode === "file" ? "input[type=file]" : CLICKABLE;
    const els = deepQueryAll(sel);
    let partial = null;
    for (let i = 0; i < els.length; i++) {
      const el = els[i];
      // Visibility first: a hidden twin (mobile nav, collapsed menu) must never shadow the visible control.
      if (mode !== "file" && !visible(el)) continue;
      let names;
      if (mode === "click") {
        const tag = el.localName;
        // A value names a button, never a text field: clicking "Electro" must not hit the box the user typed it into.
        const valueNames = tag === "button" || (tag === "input" && /^(submit|button|reset)$/i.test(el.type || ""));
        names = [label(el), squash(attr(el, "aria-label")), squash(el.title), valueNames ? squash(el.value) : ""];
      } else {
        names = fieldLabels(el);
      }
      let exact = false;
      let part = false;
      for (let j = 0; j < names.length; j++) {
        const n = names[j].toLowerCase();
        if (!n) continue;
        if (n === want) { exact = true; break; }
        if (n.includes(want)) part = true;
      }
      if (exact) return el;
      if (part && !partial) partial = el;
    }
    return partial;
  };

  const find = (t) => {
    if (!t) return null;
    if (t.kind === "ref") return deepQuery('[data-fwc-ref="' + t.ref + '"]');
    if (t.kind === "legacy_index") return deepQuery('[data-fwc-i="' + t.index + '"]');
    if (t.kind === "selector") return deepQuery(t.selector);
    if (t.kind === "text") return findByText(t.text, t.mode || "click");
    return null;
  };

  const describe = (el) => (el.localName + (el.id ? "#" + el.id : "") + " " + squash(el.innerText).slice(0, 40)).trim();

  // Click point for an element, in top-level viewport coordinates, plus whether it is really on top there.
  const point = (el) => {
    let b = el.getBoundingClientRect();
    if ((b.width === 0 || b.height === 0) && el.firstElementChild) b = el.firstElementChild.getBoundingClientRect();
    if (b.width === 0 || b.height === 0) return { zero_size: true };
    // A wrapped inline link is several line boxes: aim at the first real one, not the gap its bounding box covers.
    const rects = el.getClientRects();
    for (let i = 0; i < rects.length; i++) {
      if (rects[i].width > 0 && rects[i].height > 0) { b = rects[i]; break; }
    }
    const win = winOf(el);
    const l = Math.max(b.left, 0), r = Math.min(b.right, win.innerWidth);
    const t = Math.max(b.top, 0), bt = Math.min(b.bottom, win.innerHeight);
    const lx = r > l ? (l + r) / 2 : b.left + b.width / 2;
    const ly = bt > t ? (t + bt) / 2 : b.top + b.height / 2;

    // Occlusion is judged inside the element's own tree (document or shadow root), in its own frame.
    let cover = null;
    const root = el.getRootNode();
    const hit = root && root.elementFromPoint ? root.elementFromPoint(lx, ly) : null;
    if (!hit) cover = "nothing clickable (the point is outside the visible viewport)";
    else if (!(incl(el, hit) || incl(hit, el))) {
      const lab = hit.closest ? hit.closest("label") : null;
      if (!(lab && lab.control === el)) cover = describe(hit);
    }
    // Walk out through enclosing same-origin iframes: add each frame's offset and check the frame is on top.
    let x = lx, y = ly, w = win, guard = 0;
    while (w && w !== window && guard++ < 8) {
      let fe = null;
      try { fe = w.frameElement; } catch (e) {}
      if (!fe) break;
      const ins = frameInset(fe);
      x += ins.left;
      y += ins.top;
      if (!cover) {
        const froot = fe.getRootNode();
        const fhit = froot && froot.elementFromPoint ? froot.elementFromPoint(x, y) : null;
        if (!fhit) cover = "nothing clickable (its iframe is outside the visible viewport)";
        else if (!(incl(fe, fhit) || incl(fhit, fe))) cover = describe(fhit);
      }
      w = winOf(fe);
    }
    return { x, y, topmost: !cover, covered_by: cover };
  };

  // The really focused element: follow focus into shadow roots and same-origin iframes.
  const deepActive = () => {
    let a = document.activeElement, guard = 0;
    while (a && guard++ < 12) {
      if (a.shadowRoot && a.shadowRoot.activeElement) a = a.shadowRoot.activeElement;
      else if (isFrame(a)) {
        const d = frameDoc(a);
        if (d && d.activeElement) a = d.activeElement;
        else break;
      } else break;
    }
    return a;
  };

  // The innermost element at a top-level viewport point, looking into shadow roots and same-origin iframes.
  const deepAt = (x, y) => {
    let el = document.elementFromPoint(x, y);
    let lx = x, ly = y, guard = 0;
    while (el && guard++ < 12) {
      if (el.shadowRoot) {
        const inner = el.shadowRoot.elementFromPoint(lx, ly);
        if (inner && inner !== el && incl(el, inner)) { el = inner; continue; }
        break;
      }
      if (isFrame(el)) {
        const d = frameDoc(el);
        if (!d) break;
        const ins = frameInset(el);
        const inner = d.elementFromPoint(lx - ins.left, ly - ins.top);
        if (!inner) break;
        lx -= ins.left;
        ly -= ins.top;
        el = inner;
        continue;
      }
      break;
    }
    return el;
  };
  // An element and everything it sits inside, innermost first, out through shadow hosts and iframes.
  const chain = (el) => {
    const out = [];
    let n = el, guard = 0;
    while (n && guard++ < 400) {
      if (n.nodeType === 1) out.push(n);
      let next = n.parentNode || n.host || null;
      if (!next && n.nodeType === 9 && n.defaultView && n.defaultView !== window) {
        try { next = n.defaultView.frameElement; } catch (e) { next = null; }
      }
      n = next;
    }
    return out;
  };

  // Visible text inside this document's open shadow roots, which innerText never reaches: a page rendered inside
  // Web Components would otherwise read as empty. "" when there are no shadow roots. Each root's text is one
  // block, in document order of its host. Slotted content is not repeated: it is light DOM, so
  // document.body.innerText already has it.
  const shadowText = () => {
    const SKIP = /^(style|script|template|noscript|link|meta)$/;
    const blocks = [];
    const rng = document.createRange();
    let seen = 0;
    // innerText of an element that is not rendered returns its raw textContent (CSS source, hidden copy), so only
    // rendered nodes are read: an element with a box, or the children of a display:contents wrapper (a <slot>).
    const collect = (nodes, owner, depth) => {
      let buf = "";
      let shown = null;
      for (let i = 0; i < nodes.length; i++) {
        const n = nodes[i];
        if (n.nodeType === 3) {
          if (!/\S/.test(n.nodeValue)) continue;
          rng.selectNodeContents(n);
          if (!rng.getClientRects().length) continue;
          if (shown === null) shown = getComputedStyle(owner).visibility === "visible";
          if (shown) buf += n.nodeValue.replace(/\s+/g, " ");
        } else if (n.nodeType === 1 && !SKIP.test(n.localName)) {
          if (n.getClientRects().length) {
            const t = n.innerText;
            if (!t) continue;
            if (/^inline/.test(getComputedStyle(n).display)) buf += t;
            else buf += (buf && !buf.endsWith("\n") ? "\n" : "") + t + "\n";
          } else if (depth < 6 && getComputedStyle(n).display === "contents") {
            buf += collect(n.childNodes, n, depth + 1);
          }
        }
      }
      return buf;
    };
    const walk = (root, depth) => {
      const all = root.querySelectorAll("*");
      for (let i = 0; i < all.length; i++) {
        const sr = all[i].shadowRoot;
        if (!sr || seen >= 4000) continue;
        seen++;
        const t = collect(sr.childNodes, all[i], 0).trim();
        if (t) blocks.push(t);
        if (depth < 12) walk(sr, depth + 1); // text is cheap: follow nesting deeper than element refs do
      }
    };
    walk(document, 0);
    return blocks.join("\n");
  };

  return { MAX_DEPTH, INTERACTIVE, squash, attr, winOf, isFrame, frameDoc, frameInset, incl, roots, deepQuery, deepQueryAll, visible, fieldLabels, label, find, describe, point, deepActive, deepAt, chain, shadowText };
}

export function pageSnapshot(H, a) {
  let text = ((document.body && document.body.innerText) || "").trim();
  // innerText stops at shadow boundaries. Without shadow roots this stays exactly document.body.innerText.
  const shadowText = document.body ? H.shadowText() : "";
  if (shadowText) text = text ? text + "\n" + shadowText : shadowText;
  const out = {
    url: location.href,
    title: document.title || "",
    ready_state: document.readyState,
    stale: a.mark ? window.__fwcMark === a.mark : false,
    text_chars: text.length,
    text: text.length > a.max_chars ? text.slice(0, a.max_chars) + (a.marker === false ? "" : "\n…[truncated]") : text,
    viewport: {
      width: innerWidth,
      height: innerHeight,
      devicePixelRatio: devicePixelRatio,
      scroll_x: Math.round(scrollX),
      scroll_y: Math.round(scrollY),
      page_height: document.documentElement ? document.documentElement.scrollHeight : 0,
    },
  };
  if (a.include_links) {
    out.links = Array.from(document.querySelectorAll("a[href]"))
      .map((l) => ({ text: H.squash(l.innerText || l.getAttribute("aria-label")).slice(0, 100), href: l.href }))
      .filter((l) => l.text.length >= 4 && /^https?:/i.test(l.href))
      .slice(0, 40);
  }
  if (a.include_elements) {
    const vw = innerWidth, vh = innerHeight;
    const inView = [];
    const rest = [];
    let seq = 0;
    let total = 0;
    let frameSeq = 0;
    let scanned = 0;

    const consider = (el, win, ox, oy, frame) => {
      const r = el.getBoundingClientRect();
      if (r.width === 0 || r.height === 0) return;
      const index = seq++; // document order over sized candidates: does not shift when the page scrolls
      const left = r.left + ox, top = r.top + oy;
      const inV = top < vh && top + r.height > 0 && left < vw && left + r.width > 0 && (!frame || (r.top < win.innerHeight && r.bottom > 0));
      const bucket = inV ? inView : rest;
      if (bucket.length >= a.max_elements) { total++; return; }
      const cs = win.getComputedStyle(el);
      if (cs.visibility === "hidden" || cs.visibility === "collapse" || cs.display === "none") return;
      total++;
      bucket.push({ el, index, inV, frame });
    };

    const walk = (root, depth, ox, oy, frame, hidden) => {
      // Stale tags go first, in every tree we can reach, so an old ref can never resolve to a new element.
      const old = root.querySelectorAll("[data-fwc-ref],[data-fwc-i]");
      for (let i = 0; i < old.length; i++) {
        old[i].removeAttribute("data-fwc-ref");
        old[i].removeAttribute("data-fwc-i");
      }
      const win = H.winOf(root);
      const cand = hidden ? null : new Set(root.querySelectorAll(H.INTERACTIVE));
      const all = root.querySelectorAll("*");
      for (let i = 0; i < all.length; i++) {
        const el = all[i];
        if (cand && cand.has(el) && scanned < 6000) {
          scanned++;
          consider(el, win, ox, oy, frame);
        }
        if (depth >= H.MAX_DEPTH) continue;
        if (el.shadowRoot) walk(el.shadowRoot, depth + 1, ox, oy, frame, hidden);
        else if (H.isFrame(el)) {
          const d = H.frameDoc(el);
          if (!d) continue;
          const ins = H.frameInset(el);
          const shown = !hidden && ins.width > 0 && ins.height > 0;
          walk(d, depth + 1, ox + ins.left, oy + ins.top, shown ? ++frameSeq : frame, !shown);
        }
      }
    };
    walk(document, 0, 0, 0, 0, false);

    // In-viewport elements first; whatever room is left goes to the rest of the page.
    const chosen = inView.concat(rest).slice(0, a.max_elements);
    out.snapshot_id = a.snap_id;
    out.element_count = total;
    out.elements = chosen.map((c) => {
      const el = c.el;
      const tag = el.localName;
      const ref = a.snap_id + ":" + c.index;
      el.setAttribute("data-fwc-ref", ref);
      el.setAttribute("data-fwc-i", String(c.index));
      const o = { ref, index: c.index, tag, role: el.getAttribute("role") || el.type || tag, label: H.label(el).slice(0, 80), in_view: c.inV };
      if (tag === "input" || tag === "textarea") {
        const type = String(el.type || "").toLowerCase();
        if (type === "checkbox" || type === "radio") o.checked = !!el.checked;
        else if (type === "password") { if (el.value) o.value = "••••"; }
        else if (type === "file") { if (el.files && el.files.length) o.value = el.files.length + " file(s)"; }
        else if (el.value) o.value = String(el.value).slice(0, 80);
      } else if (tag === "select") {
        o.value = el.value;
        const so = el.selectedOptions && el.selectedOptions[0];
        if (so) o.selected = H.squash(so.label || so.text).slice(0, 60);
        o.options = Array.from(el.options).slice(0, 12).map((op) => H.squash(op.label || op.text).slice(0, 40));
        if (el.options.length > 12) o.options_total = el.options.length;
      } else {
        const ac = el.getAttribute("aria-checked");
        if (ac !== null) o.checked = ac === "true";
        if (el.getAttribute("aria-selected") === "true") o.selected = true;
      }
      if (el.disabled || el.getAttribute("aria-disabled") === "true") o.disabled = true;
      if (c.frame) o.frame = c.frame;
      return o;
    });
  }
  return out;
}

export function pageState() {
  return { url: location.href, ready_state: document.readyState };
}

export function pageLocate(H, a) {
  const el = H.find(a.target);
  if (!el || !el.isConnected) return null;
  if (a.scroll !== false) {
    const how = a.scroll === "nearest" ? "nearest" : "center";
    el.scrollIntoView({ block: how, inline: how, behavior: "instant" });
  }
  const p = H.point(el);
  if (!p.zero_size) {
    p.tag = el.localName;
    p.draggable = !!(el.closest && el.closest('[draggable="true"],a[href],img'));
  }
  return p;
}

// Focus the target (or check what already has focus) and describe it for `type`.
export function pageFocus(H, a) {
  const info = (el) => {
    const tag = el.localName;
    const type = String(el.type || "").toLowerCase();
    const role = H.attr(el, "role");
    const editable =
      el.isContentEditable ||
      tag === "textarea" ||
      (tag === "input" && !/^(button|submit|reset|checkbox|radio|file|image|range|color|hidden)$/.test(type)) ||
      role === "textbox" || role === "searchbox" || role === "combobox";
    const chars = typeof el.value === "string" ? el.value.length : el.isContentEditable ? (el.textContent || "").length : 0;
    const r = el.getBoundingClientRect(); // its centre marks the agent's cursor overlay (swarm plan step 5)
    return { status: "ok", tag, editable, has_content: chars > 0, cx: r.left + r.width / 2, cy: r.top + r.height / 2 };
  };
  const real = (el) => !!el && el !== el.ownerDocument.body && el !== el.ownerDocument.documentElement;
  if (!a.target) {
    const cur = H.deepActive();
    return real(cur) ? info(cur) : { status: "nofocus" };
  }
  const el = H.find(a.target);
  if (!el || !el.isConnected) return { status: "missing" };
  if (!a.after_click && typeof el.focus === "function") el.focus();
  const cur = H.deepActive();
  if (real(cur) && (cur === el || H.incl(el, cur))) return info(cur);
  if (!a.after_click) return { status: "unfocused" };
  // After a real click on the target, focus must be in it: inside it (through shadow roots and iframes), on the
  // control of a <label> target, or on the editing host that contains it. Anything else is another field.
  if (real(cur)) {
    const ctl = el.localName === "label" ? el.control : null;
    if (H.chain(cur).indexOf(el) >= 0 || (ctl && (cur === ctl || H.incl(ctl, cur))) || (cur.isContentEditable && H.incl(cur, el))) return info(cur);
  }
  return { status: "elsewhere", focused: real(cur) ? H.describe(cur) : "" };
}

// After Ctrl+A + Backspace: confirm the focused field is empty; if a widget swallowed the keys, clear it directly.
export function pageEnsureCleared(H) {
  const el = H.deepActive();
  if (!el) return "none";
  const w = H.winOf(el);
  if (typeof el.value === "string") {
    if (!el.value) return "keys";
    const proto = el.localName === "textarea" ? w.HTMLTextAreaElement : el.localName === "input" ? w.HTMLInputElement : null;
    const desc = proto ? Object.getOwnPropertyDescriptor(proto.prototype, "value") : null;
    if (desc && desc.set) desc.set.call(el, "");
    else el.value = "";
    el.dispatchEvent(new w.Event("input", { bubbles: true }));
    return "setter";
  }
  if (el.isContentEditable) {
    if (!(el.textContent || "").length) return "keys";
    el.ownerDocument.execCommand("selectAll");
    el.ownerDocument.execCommand("delete");
    return "command";
  }
  return "none";
}

// Native <select>: choose by value or label through the prototype setter and fire input + change. No OS popup.
export function pageSelect(H, a) {
  let el = H.find(a.target);
  if (!el || !el.isConnected) return { status: "missing" };
  if (el.localName !== "select") {
    const inner = (el.control && el.control.localName === "select" && el.control) || (el.querySelector && el.querySelector("select"));
    if (inner) el = inner;
  }
  if (el.localName !== "select") {
    return { error: "target is <" + el.localName + ">, not a native <select>. For a custom dropdown, click it and then click the option." };
  }
  if (el.disabled) return { error: "the <select> is disabled" };
  const opts = Array.from(el.options);
  const text = (o) => H.squash(o.label || o.text);
  const byValue = (v) => opts.find((o) => o.value === String(v));
  const byLabel = (v) => {
    const want = H.squash(v).toLowerCase();
    return opts.find((o) => text(o).toLowerCase() === want) || opts.find((o) => want && text(o).toLowerCase().includes(want));
  };
  let opt = null;
  if (a.value != null) opt = byValue(a.value);
  if (!opt && a.label != null) opt = byLabel(a.label) || byValue(a.label);
  if (!opt && a.value != null) opt = byLabel(a.value);
  if (!opt) return { error: "no option matches " + JSON.stringify(a.label != null ? a.label : a.value), options: opts.slice(0, 12).map(text) };
  if (opt.disabled) return { error: "that option is disabled" };
  const w = H.winOf(el);
  if (el.multiple) {
    if (!a.add) for (const o of opts) o.selected = false;
    opt.selected = true;
  } else {
    const proto = w.HTMLSelectElement.prototype;
    Object.getOwnPropertyDescriptor(proto, "value").set.call(el, opt.value);
    if (el.selectedIndex !== opt.index) Object.getOwnPropertyDescriptor(proto, "selectedIndex").set.call(el, opt.index);
  }
  el.dispatchEvent(new w.Event("input", { bubbles: true }));
  el.dispatchEvent(new w.Event("change", { bubbles: true }));
  return { status: "ok", value: el.value, label: text(opt) };
}

// Returns the <input type=file> element itself (kept by reference), or a string saying why not.
export function pageFileInput(H, a) {
  let el = H.find(a.target);
  if (!el || !el.isConnected) return "no matching <input type=file> on the page";
  const isFile = (e) => !!e && e.localName === "input" && String(e.type || "").toLowerCase() === "file";
  if (!isFile(el)) {
    const inner = (isFile(el.control) && el.control) || (el.querySelector && el.querySelector("input[type=file]"));
    if (inner) el = inner;
  }
  if (!isFile(el)) return "target is <" + el.localName + ">, not an <input type=file>";
  if (a.count > 1 && !el.multiple) return "this file input accepts one file, got " + a.count;
  return el;
}

export function pageWait(H, a) {
  if (a.text) {
    if (((document.body && document.body.innerText) || "").toLowerCase().includes(a.text)) return true;
    const rs = H.roots();
    for (let i = 1; i < rs.length; i++) {
      const r = rs[i];
      const t = r.nodeType === 9 ? r.body && r.body.innerText : r.textContent;
      if (t && t.toLowerCase().includes(a.text)) return true;
    }
    return false;
  }
  return !!H.deepQuery(a.selector || "body");
}

// Scroll position of everything under a point (its scrollable ancestors, shadow hosts and frames included).
export function pageScrollState(H, a) {
  const x = a && a.x != null ? a.x : innerWidth / 2;
  const y = a && a.y != null ? a.y : innerHeight / 2;
  let sum = scrollX + scrollY;
  for (const n of H.chain(H.deepAt(x, y))) {
    sum += n.scrollTop + n.scrollLeft;
    if (n.localName === "html") { const w = H.winOf(n); sum += w.scrollX + w.scrollY; }
  }
  return { x, y, sig: Math.round(sum), scroll_y: Math.round(scrollY), hidden: document.visibilityState === "hidden" };
}

// Scripted scroll for when a wheel event cannot do it: the nearest container under the point that moves, else the window.
export function pageScrollBy(H, a) {
  for (const n of H.chain(H.deepAt(a.x, a.y))) {
    const before = n.scrollTop + n.scrollLeft;
    n.scrollBy({ left: a.dx, top: a.dy, behavior: "instant" });
    if (n.scrollTop + n.scrollLeft !== before) return true;
  }
  const before = scrollX + scrollY;
  window.scrollBy({ left: a.dx, top: a.dy, behavior: "instant" });
  return scrollX + scrollY !== before;
}

// A right-click's native browser menu is useless to automation and is a real OS popup: keep it from opening.
// Bubble phase on window, so a page's own context-menu handler still runs first and untouched.
export function pageSuppressContextMenu(H) {
  const wins = new Set([window]);
  for (const r of H.roots()) if (r.nodeType === 9 && r.defaultView) wins.add(r.defaultView);
  for (const w of wins) {
    const h = (e) => e.preventDefault();
    w.addEventListener("contextmenu", h, false);
    setTimeout(() => w.removeEventListener("contextmenu", h, false), 1500);
  }
  return true;
}

export const HELPERS_SRC = pageHelpers.toString();
const pageFnSrc = new Map();
export function pageExpr(fn, args) {
  let src = pageFnSrc.get(fn);
  if (!src) pageFnSrc.set(fn, (src = fn.toString()));
  return `(() => { const H = (${HELPERS_SRC})(); return (${src})(H, ${JSON.stringify(args ?? null)}); })()`;
}
