'use strict';
/*
 * Language: Vietnamese (the source language of every text) or English. Loaded first, before any other script.
 * English is a translation layer over the rendered page instead of keys in the code: a MutationObserver translates every
 * text node and the title / placeholder / aria-label attributes as they appear, with the dictionary in i18n/en.js
 * (whole texts first, then patterns with numbers / names inside (window.I18N_EN_RE: [regex, replacement]), then known
 * phrases inside longer texts, e.g. "8 mục" → "8 items"). Code-like areas (YAML editor,
 * logs, terminal) are left alone. Strings drawn outside the DOM (graph cards, dialogs) go through window.tr().
 * The choice is kept in localStorage ("k8s-studio.lang"); switching reloads the page.
 */
(() => {
  const KEY = 'k8s-studio.lang';
  let lang = null;
  try { lang = new URLSearchParams(location.search).get('lang') || localStorage.getItem(KEY); } catch {}
  lang = lang === 'en' ? 'en' : 'vi';
  window.LANG = lang;
  window.LOCALE = lang === 'en' ? 'en-GB' : 'vi-VN';
  document.documentElement.lang = lang;
  window.setLang = l => { try { localStorage.setItem(KEY, l); } catch {} const u = new URL(location); u.searchParams.delete('lang'); location.replace(u); };
  window.tr = s => s;
  if (lang !== 'en') return;

  const DICT = window.I18N_EN || {};
  const VI = /[àáạảãâầấậẩẫăằắặẳẵèéẹẻẽêềếệểễìíịỉĩòóọỏõôồốộổỗơờớợởỡùúụủũưừứựửữỳýỵỷỹđ]/i;
  const exact = new Map(Object.entries(DICT));
  const lower = new Map(Object.entries(DICT).map(([k, v]) => [k.toLowerCase(), v]));
  const reEsc = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  // longest phrases first; a phrase only matches as whole words
  const phrases = Object.keys(DICT).filter(k => k.length > 1).sort((a, b) => b.length - a.length);
  const RE = new RegExp(`(?<![\\p{L}\\p{N}])(?:${phrases.map(reEsc).join('|')})(?![\\p{L}\\p{N}])`, 'giu');
  const cap = (src, t) => (/^\p{Lu}/u.test(src) && /^\p{Ll}/u.test(t) ? t[0].toUpperCase() + t.slice(1) : t);
  const look = w => exact.get(w) ?? lower.get(w.toLowerCase());
  const cache = new Map();
  // texts with a number or a name inside ("Xoá 3 tag", "trong 10 image mới nhất"): regex → English with $1…
  const PATS = (window.I18N_EN_RE || []).map(([re, to]) => [new RegExp(re, 'gu'), to]);
  const pats = x => { for (const [re, to] of PATS) x = x.replace(re, to); return x; };

  function tr(s) {
    if (s == null) return s;
    s = String(s);
    if (!VI.test(s)) { // a few words have no diacritics ("trang"): whole-text matches only
      const m0 = /^([\s·:,(]*)(.*?)([\s·:,)]*)$/s.exec(s), x = m0 && m0[2] && exact.get(m0[2]);
      return x ? m0[1] + x + m0[3] : PATS.length ? pats(s) : s;
    }
    let r = cache.get(s);
    if (r !== undefined) return r;
    // leading separators (": …", " · …", ". …", "; …") are kept as they are; the text after them is what has a key
    const m = /^([\s·:;,.(]*)([\s\S]*?)(\s*)$/.exec(s);
    let t = look(m[2]);
    if (t === undefined) { const x = pats(m[2]); t = VI.test(x) ? x.replace(RE, w => { const y = look(w); return y === undefined ? w : cap(w, y); }) : x; }
    else t = cap(m[2], t);
    r = m[1] + t + m[3];
    if (cache.size > 20000) cache.clear();
    cache.set(s, r);
    return r;
  }
  window.tr = tr;

  // never translate code, logs, YAML, terminals, or what the user types
  const SKIP = 'script,style,textarea,code,.CodeMirror,.xterm,.logs-body,.ll,.yaml-view,.mf-editor,.hi-values,.df-table,.no-i18n';
  const ATTRS = ['title', 'placeholder', 'aria-label', 'alt'];
  const skipEl = el => el && el.closest && el.closest(SKIP);
  const doText = n => { const v = n.data; if (v.trim()) { const t = tr(v); if (t !== v) n.data = t; } };
  const doAttrs = el => { for (const a of ATTRS) { const v = el.getAttribute(a); if (v) { const t = tr(v); if (t !== v) el.setAttribute(a, t); } } };
  function walk(root) {
    if (root.nodeType === 3) { if (!skipEl(root.parentElement)) doText(root); return; }
    if (root.nodeType !== 1 || skipEl(root)) return;
    doAttrs(root);
    const w = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, {
      acceptNode: n => (n.nodeType === 1 && n.matches(SKIP) ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT) });
    for (let n = w.nextNode(); n; n = w.nextNode()) n.nodeType === 3 ? doText(n) : doAttrs(n);
  }
  new MutationObserver(list => {
    for (const m of list) {
      if (m.type === 'childList') m.addedNodes.forEach(walk);
      else if (m.type === 'characterData') { if (!skipEl(m.target.parentElement)) doText(m.target); }
      else if (m.type === 'attributes' && !skipEl(m.target)) doAttrs(m.target);
    }
  }).observe(document.documentElement, { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ATTRS });
  document.addEventListener('DOMContentLoaded', () => { walk(document.head); walk(document.body); });

  // native dialogs
  for (const f of ['alert', 'confirm', 'prompt']) { const o = window[f].bind(window); window[f] = (msg, ...a) => o(tr(msg), ...a); }
})();
