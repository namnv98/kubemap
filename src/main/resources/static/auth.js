'use strict';
/*
 * Login (when the server has k8s-studio.auth.enabled): who is signed in + logout in the top bar, and back to the
 * login page as soon as any request says the session is gone (401). Viewers get the UI without write actions
 * (state.writeEnabled comes from /api/config, which already accounts for the role).
 */
const auth = { enabled: false, user: null, admin: true, secretReveal: true };
{
  const origFetch = window.fetch.bind(window);
  window.fetch = async (...args) => {
    const r = await origFetch(...args);
    if (r.status === 401 && auth.enabled && !location.pathname.startsWith('/login')) location.href = '/login.html';
    return r;
  };
}
/* EventSource can't see status codes: on an error, ask /api/me (a 401 there redirects via the fetch wrapper) */
function checkSession() { fetch('/api/me').catch(() => {}); }

fetch('/api/me').then(r => r.json()).then(me => {
  Object.assign(auth, { enabled: !!me.authEnabled, user: me.user, admin: !!me.admin, secretReveal: me.secretReveal !== false });
  if (typeof rg !== 'undefined' && rg.open && typeof renderRegistry === 'function') renderRegistry(); // views drawn before the role was known
  if (!auth.enabled) return;
  const el = document.createElement('div');
  el.className = 'um';
  const lang = typeof LANG === 'string' ? LANG : 'vi';
  const dark = () => document.documentElement.dataset.theme === 'dark';
  const ico = d => `<svg class="i" viewBox="0 0 24 24">${d}</svg>`;
  el.innerHTML = `<button class="um-btn" id="umBtn" aria-haspopup="menu" aria-expanded="false" aria-controls="umPop" title="Tài khoản">
      <span class="um-av">${esc((auth.user || '?').slice(0, 1))}</span><span class="um-n">${esc(auth.user)}</span>
      ${ico('<path d="M6 9l6 6 6-6"/>').replace('class="i"', 'class="i caret"')}</button>
    <div class="um-pop" id="umPop" role="menu" hidden>
      <div class="um-who"><span class="um-av lg">${esc((auth.user || '?').slice(0, 1))}</span>
        <div style="min-width:0"><b>${esc(auth.user)}</b><span class="um-role ${auth.admin ? 'admin' : ''}">${auth.admin ? 'admin' : 'viewer'}</span>
          <small>${auth.admin ? 'Quản trị: xem và thay đổi cluster' : 'Chỉ xem: không được thay đổi cluster'}</small></div></div>
      <div class="um-sep"></div>
      <div class="um-row"><span>Ngôn ngữ</span><span class="um-seg no-i18n"><button data-um-lang="vi" class="${lang === 'vi' ? 'on' : ''}">Tiếng Việt</button><button data-um-lang="en" class="${lang === 'en' ? 'on' : ''}">English</button></span></div>
      <div class="um-row"><span>Giao diện</span><span class="um-seg" id="umTheme"><button data-um-theme="light">Sáng</button><button data-um-theme="dark">Tối</button></span></div>
      <div class="um-sep"></div>
      <a href="/logout" class="um-item danger" role="menuitem">${ico('<path d="M15 3h4a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2h-4M10 17l5-5-5-5M15 12H3"/>')}Đăng xuất</a>
    </div>`;
  $('tbSepMe').after(el);
  document.body.classList.add('has-um');
  const pop = $('umPop'), btn = $('umBtn');
  const syncTheme = () => pop.querySelectorAll('[data-um-theme]').forEach(b => b.classList.toggle('on', (b.dataset.umTheme === 'dark') === dark()));
  const open = o => { pop.hidden = !o; btn.setAttribute('aria-expanded', String(o)); if (o) syncTheme(); };
  btn.onclick = e => { e.stopPropagation(); open(pop.hidden); };
  pop.onclick = e => {
    const l = e.target.closest('[data-um-lang]'); if (l) { if (l.dataset.umLang !== lang) setLang(l.dataset.umLang); return; }
    const t = e.target.closest('[data-um-theme]'); if (t) { const v = t.dataset.umTheme; if ((v === 'dark') !== dark()) { store.set('theme', v); applyTheme(v); } syncTheme(); }
  };
  document.addEventListener('click', e => { if (!pop.hidden && !el.contains(e.target)) open(false); });
  document.addEventListener('keydown', e => { if (e.key === 'Escape' && !pop.hidden) { open(false); btn.focus(); } });
}).catch(() => {});
