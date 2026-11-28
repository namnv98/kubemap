'use strict';
/*
 * Registry view: the container registries the cluster uses, in four tabs:
 *  - "Tài khoản kéo image": docker-registry Secrets (registry, user; never the password), which ServiceAccounts / Pods use them;
 *    add (create dialog, Docker registry form), open / edit / delete (detail panel), attach to / detach from a ServiceAccount
 *  - "Duyệt registry": repositories → tags (digest, size, platforms, date) of a registry, with one of those accounts
 *    (the server calls the registry; admin only); copy the image, create a Deployment from a tag, delete a tag
 *  - "Image đang chạy": every image the pods run: registry, tag, :latest, pull errors
 *  - "Mirror trên node": each node's distribution / runtime (status.nodeInfo) and where its registry mirrors live (k3s / RKE2
 *    registries.yaml, containerd certs.d, CRI-O registries.conf.d, Docker daemon.json), the files on this machine, commands to edit them
 * Depends on app.js ($, esc, state, store, isAll, currentNs, nsKeep, fmtBytes, svgI), security.js (nameTd, txtTd, kindIc, openObject),
 * actions.js (api, toast, confirmAction, openModal, closeModal), create.js (openCreate), timeline.js (VIEWS, closeOtherViews, backToDefault).
 */
const rg = { open: false, tab: store.get('rg.tab') || 'accounts', q: '', data: {}, timer: null, imgFilter: 'all',
  br: { acct: store.get('rg.acct') || '', server: '', repos: null, repo: null, tags: null, man: {}, err: null, rq: '', loading: false, upto: 0,
    sort: (() => { try { return JSON.parse(store.get('rg.tsort') || 'null') || ['created', -1]; } catch { return ['created', -1]; } })() } };
const RG_DETAIL_STEP = 100;

const RG_IC = {
  reg: '<svg class="i" viewBox="0 0 24 24"><path d="M21 8l-9-5-9 5v8l9 5 9-5z"/><path d="M3 8l9 5 9-5M12 13v8"/></svg>',
  key: '<svg class="i" viewBox="0 0 24 24"><circle cx="8" cy="15" r="4"/><path d="M10.8 12.2L20 3M16 7l3 3M14 9l2 2"/></svg>',
  box: '<svg class="i" viewBox="0 0 24 24"><path d="M3 7l9-4 9 4-9 4z"/><path d="M3 7v10l9 4 9-4V7M12 11v10"/></svg>',
  run: '<svg class="i" viewBox="0 0 24 24"><rect x="3" y="4" width="18" height="12" rx="2"/><path d="M8 20h8M12 16v4"/></svg>',
  mirror: '<svg class="i" viewBox="0 0 24 24"><path d="M14 3h7v7M10 21H3v-7M21 3l-8 8M3 21l8-8"/></svg>',
  copy: '<svg class="i" viewBox="0 0 24 24"><rect x="9" y="9" width="12" height="12" rx="2"/><path d="M5 15V5a2 2 0 0 1 2-2h10"/></svg>',
  del: '<svg class="i" viewBox="0 0 24 24"><path d="M3 6h18M8 6V4h8v2M6 6l1 14h10l1-14"/></svg>',
  plus: '<svg class="i" viewBox="0 0 24 24"><path d="M12 5v14M5 12h14"/></svg>',
  link: '<svg class="i" viewBox="0 0 24 24"><path d="M10 14a5 5 0 0 0 7 0l3-3a5 5 0 0 0-7-7l-1 1"/><path d="M14 10a5 5 0 0 0-7 0l-3 3a5 5 0 0 0 7 7l1-1"/></svg>',
  x: '<svg class="i" viewBox="0 0 24 24"><path d="M6 6l12 12M18 6L6 18"/></svg>',
  deploy: '<svg class="i" viewBox="0 0 24 24"><path d="M12 3l8 4.5v9L12 21l-8-4.5v-9z"/><path d="M12 12l8-4.5M12 12v9M12 12L4 7.5"/></svg>',
  tag: '<svg class="i" viewBox="0 0 24 24"><path d="M3 12V4h8l10 10-8 8z"/><circle cx="7.5" cy="8.5" r="1.5"/></svg>',
  term: '<svg class="i" viewBox="0 0 24 24"><rect x="3" y="4" width="18" height="16" rx="2"/><path d="M7 9l3 3-3 3M12 15h5"/></svg>',
  up: '<svg class="i" viewBox="0 0 24 24"><path d="M12 16V4M7 9l5-5 5 5M4 20h16"/></svg>',
  broom: '<svg class="i" viewBox="0 0 24 24"><path d="M19 3l-7 7M9.5 9.5l5 5M4 21c0-4 2-8 5.5-11.5l5 5C11 18 8 20 4 21z"/><path d="M7 17l2-2"/></svg>',
  disk: '<svg class="i" viewBox="0 0 24 24"><ellipse cx="12" cy="6" rx="8" ry="3"/><path d="M4 6v12c0 1.7 3.6 3 8 3s8-1.3 8-3V6M4 12c0 1.7 3.6 3 8 3s8-1.3 8-3"/></svg>',
  clock: '<svg class="i" viewBox="0 0 24 24"><circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/></svg>',
  check: '<svg class="i" viewBox="0 0 24 24"><path d="M5 12l5 5 9-10"/></svg>',
  globe: '<svg class="i" viewBox="0 0 24 24"><circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3a14 14 0 0 1 0 18M12 3a14 14 0 0 0 0 18"/></svg>',
  refresh: '<svg class="i" viewBox="0 0 24 24"><path d="M20 11a8 8 0 0 0-14.3-4.9L4 8M4 4v4h4M4 13a8 8 0 0 0 14.3 4.9L20 16M20 20v-4h-4"/></svg>',
  warn: '<svg class="i" viewBox="0 0 24 24"><path d="M12 3l9.5 16.5h-19z"/><path d="M12 10v4M12 17h.01"/></svg>',
};
const RG_TABS = [
  ['accounts', 'Tài khoản kéo image', RG_IC.key],
  ['browse', 'Duyệt registry', RG_IC.box],
  ['images', 'Image đang chạy', RG_IC.run],
  ['mirrors', 'Mirror trên node', RG_IC.mirror],
];
const RG_DESC = {
  accounts: 'Secret loại <b>docker-registry</b> chứa tài khoản để node kéo image private. Pod dùng nó qua <code>imagePullSecrets</code>, của chính Pod hoặc của ServiceAccount mà Pod chạy (gắn vào ServiceAccount <code>default</code> là mọi Pod trong namespace đều dùng). Mật khẩu không bao giờ được gửi về trình duyệt.',
  browse: 'Xem repository và tag trong registry qua Docker Registry API v2, bằng một tài khoản ở tab trước (máy chủ Kubemap gọi registry, chỉ admin). Docker Hub và GHCR không cho liệt kê repo: gõ thẳng tên repo.',
  images: 'Mọi image mà Pod đang khai báo, gom theo image. <b>:latest</b> (hoặc không ghi tag) nghĩa là mỗi lần kéo có thể ra bản khác, khó rollback: nên ghim tag phiên bản hoặc digest.',
  mirrors: 'Mirror và đăng nhập registry ở mức node do container runtime trên từng node đọc, nên cách cấu hình tuỳ loại cụm: k3s / RKE2 dùng <code>registries.yaml</code>, kubeadm tuỳ runtime (containerd, CRI-O, Docker). Kubemap nhận ra loại của từng node từ API và hướng dẫn đúng file, đúng lệnh.',
};

$('registry').innerHTML = `
  <div class="gv-body">
    <div class="gv-main">
      <div class="gv-bar rg-bar">
        <div class="hm-title"><span class="hm-logo rg-logo">${RG_IC.reg}</span>Registry</div>
        <div class="seg rg-tabs" id="rgTabs" role="tablist" aria-label="Mục registry"></div>
        <div class="spacer"></div>
        <button class="icon-btn sm" id="rgClose" title="Đóng" aria-label="Đóng registry">${RG_IC.x}</button>
      </div>
      <div class="sx-page rg-page" id="rgPage">
        <p class="sx-desc" id="rgDesc"></p>
        <div id="rgBody"></div>
      </div>
    </div>
  </div>`;

const rgColl = new Intl.Collator('vi', { numeric: true, sensitivity: 'base' });
const rgNsOk = ns => isAll() ? nsKeep({ namespace: ns }) : ns === currentNs();
const rgAgo = iso => { const t = Date.parse(iso); if (isNaN(t)) return ''; const s = Math.max(0, (Date.now() - t) / 1000);
  return s < 90 ? 'vừa xong' : s < 3600 ? Math.round(s / 60) + ' phút' : s < 172800 ? Math.round(s / 3600) + ' giờ' : s < 86400 * 60 ? Math.round(s / 86400) + ' ngày' : Math.round(s / 86400 / 30) + ' tháng'; };
const rgSearch = (id, ph) => `<div class="search sm"><svg class="i lead" viewBox="0 0 24 24"><circle cx="11" cy="11" r="7"/><path d="M20 20l-3.5-3.5"/></svg>
  <input id="${id}" type="search" placeholder="${ph}" autocomplete="off" value="${esc(id === 'rgRq' ? rg.br.rq : rg.q)}" aria-label="${ph}"></div>`;
const rgQ = (...xs) => { const q = rg.q.toLowerCase(); return !q || xs.flat().some(x => String(x || '').toLowerCase().includes(q)); };
const rgEmpty = (msg, sub = '') => `<div class="tl-empty">${msg}${sub ? `<div class="muted">${sub}</div>` : ''}</div>`;
/* accounts as browse choices: "ns/secret|server" */
const rgAcctKey = (a, r) => `${a.namespace}/${a.name}|${r.server}`;
function rgAccounts() { return (rg.data.accounts || []).flatMap(a => a.registries.map(r => ({ key: rgAcctKey(a, r), a, r }))); }

async function rgLoad(tab = rg.tab) {
  const url = { accounts: '/api/registry/accounts', images: '/api/registry/images', mirrors: '/api/registry/mirrors' }[tab];
  if (!url) return;
  try {
    const r = await fetch(url);
    if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error || r.statusText);
    const d = await r.json();
    if (JSON.stringify(d) === JSON.stringify(rg.data[tab])) return;
    rg.data[tab] = d;
    if (rg.open) renderRegistry();
  } catch (e) { rg.data[tab] = { error: e.message }; if (rg.open && rg.tab === tab) renderRegistry(); }
}

function renderRegistry() {
  if (!rg.open) return;
  const imgs = Array.isArray(rg.data.images) ? rg.data.images.filter(i => i.namespaces.some(rgNsOk)) : [];
  const n = { accounts: Array.isArray(rg.data.accounts) ? rg.data.accounts.filter(a => rgNsOk(a.namespace)).length : '', images: imgs.length || '' };
  const bad = imgs.filter(i => i.errors.length).length;
  $('rgTabs').innerHTML = RG_TABS.map(([k, l, ic]) => `<button role="tab" data-rgtab="${k}" class="${rg.tab === k ? 'on' : ''}" aria-selected="${rg.tab === k}">
    ${ic}<span>${l}</span>${n[k] ? `<span class="hn">${n[k]}</span>` : ''}${k === 'images' && bad ? '<i class="rg-bad" title="Có image kéo lỗi"></i>' : ''}</button>`).join('');
  $('rgDesc').innerHTML = RG_DESC[rg.tab];
  $('rgPage').classList.toggle('rg-fill', rg.tab === 'browse'); // browse: fixed frame, the repo list and the tag table scroll on their own
  const ae = document.activeElement, focusId = ae?.id, sel = ae && 'selectionStart' in ae ? [ae.selectionStart, ae.selectionEnd] : null;
  // a re-render replaces the lists: keep where they were scrolled (the tag table only while it shows the same repo)
  const body = $('rgBody'), sc = sel2 => body.querySelector(sel2);
  const keep = { repos: sc('.rg-repos')?.scrollTop, tags: sc('.rg-right > .sx-twrap')?.scrollTop, page: $('rgPage').scrollTop, repo: body.dataset.repo };
  body.dataset.repo = rg.tab === 'browse' ? rg.br.repo || '' : '';
  body.innerHTML = { accounts: rgAccountsHtml, browse: rgBrowseHtml, images: () => rgImagesHtml(imgs), mirrors: rgMirrorsHtml }[rg.tab]();
  if (keep.repos != null && sc('.rg-repos')) sc('.rg-repos').scrollTop = keep.repos;
  if (keep.tags != null && keep.repo === body.dataset.repo && sc('.rg-right > .sx-twrap')) sc('.rg-right > .sx-twrap').scrollTop = keep.tags;
  $('rgPage').scrollTop = keep.page;
  if (focusId && $(focusId) && $(focusId) !== ae) { $(focusId).focus(); if (sel) try { $(focusId).setSelectionRange(...sel); } catch { /* not a text input */ } }
}

/* ------------------------------------------------------------ accounts */
function rgAccountsHtml() {
  const d = rg.data.accounts;
  if (!d) return rgEmpty('Đang tải…');
  if (d.error) return rgEmpty('Không tải được: ' + esc(d.error));
  const rows = d.filter(a => rgNsOk(a.namespace) && rgQ(a.name, a.namespace, a.registries.map(r => [r.server, r.username]), a.serviceAccounts));
  const add = state.writeEnabled ? `<button class="btn primary sm" data-rgadd>${RG_IC.plus}Thêm tài khoản</button>` : '';
  const bar = `<div class="sx-tbar">${rgSearch('rgQ', 'Tìm theo registry, user, Secret…')}<span class="gv-count">${rows.length} tài khoản</span><div class="spacer"></div>${add}</div>`;
  if (!rows.length) return `<section class="sx-tcard rg-card">${bar}${rgEmpty(d.length ? 'Không có tài khoản nào khớp.' : 'Chưa có Secret docker-registry nào' + (isAll() ? '' : ' trong namespace này') + '.',
    'Image public (Docker Hub, ghcr.io public…) không cần tài khoản. Registry private: bấm <b>Thêm tài khoản</b>, hoặc <code>kubectl create secret docker-registry tên --docker-server=… --docker-username=… --docker-password=…</code>')}</section>`;
  const body = rows.map(a => {
    const id = `Secret/${a.namespace}/${a.name}`;
    const regs = a.registries.length ? a.registries.map(r => `<div class="rg-reg"><span class="rg-host" title="${esc(r.server)}">${esc(rgHost(r.server))}</span>
      ${r.username ? `<span class="rg-user">${esc(r.username)}</span>` : '<span class="dash">không user</span>'}${r.hasPassword ? '' : ' <span class="sx-flag">không mật khẩu</span>'}${rgServerWarn(r)}
      <button class="linkbtn" data-rgbrowse="${esc(rgAcctKey(a, r))}" title="Duyệt registry này bằng tài khoản này">Duyệt</button></div>`).join('')
      : '<span class="sx-flag hi">Secret hỏng: không đọc được .dockerconfigjson</span>';
    const sas = a.serviceAccounts.map(s => `<span class="rg-chip">${esc(s)}${state.writeEnabled ? `<button data-rgdetach="${esc(a.namespace)}|${esc(s)}|${esc(a.name)}" title="Gỡ khỏi ServiceAccount ${esc(s)}" aria-label="Gỡ">${RG_IC.x}</button>` : ''}</span>`).join('');
    const attach = state.writeEnabled ? `<button class="rg-chip add" data-rgattach="${esc(a.namespace)}|${esc(a.name)}" title="Gắn vào ServiceAccount">${RG_IC.plus}Gắn</button>` : '';
    return `<tr data-open="${esc(id)}" data-kind="Secret" data-ns="${esc(a.namespace)}" data-name="${esc(a.name)}" class="${a.registries.length ? '' : 'h-error'}">
      ${nameTd(a.name, kindIc('Secret'))}${txtTd(a.namespace, 'txt nsc')}
      <td class="rg-regs">${regs}</td>
      <td class="rg-sas"><div class="rg-chips">${sas}${attach}</div></td>
      <td class="num">${a.pods ? `<span class="sx-cnt" style="--c:var(--accent)">${a.pods}</span>` : '<span class="dash">—</span>'}</td>
      <td class="txt age">${rgAgo(a.created)}</td></tr>`;
  }).join('');
  return `<section class="sx-tcard rg-card">${bar}<div class="sx-twrap"><table class="gv-t dense sx-t rg-t rg-at"><colgroup><col class="w-sec"><col class="w-ns"><col><col class="w-sas"><col class="w-pods"><col class="w-age"></colgroup><thead><tr>
    <th><span>Secret</span></th><th><span>Namespace</span></th><th><span>Registry · user</span></th><th><span>ServiceAccount dùng</span></th>
    <th class="num" title="Pod khai báo imagePullSecrets trực tiếp"><span>Pod</span></th><th class="age"><span>Tuổi</span></th></tr></thead><tbody>${body}</tbody></table></div></section>`;
}
const rgHost = s => s.replace(/^https?:\/\//, '').replace(/\/.*$/, '').replace(/^index\.docker\.io$/, 'Docker Hub');

/* a registry key the kubelet won't match (web address, path after the host), or an email where Docker Hub wants the Docker ID */
function rgServerWarn(r) {
  const sv = r.server || '', host = sv.replace(/^https?:\/\//, '').replace(/\/.*$/, ''), path = sv.replace(/^(https?:\/\/)?[^/]+/, '');
  const hub = /^(hub\.docker\.com|index\.docker\.io|docker\.io|registry-1\.docker\.io)$/.test(host);
  const fix = hub ? 'https://index.docker.io/v1/' : host;
  let w = '';
  if (host === 'hub.docker.com') w = 'Đây là địa chỉ trang web Docker Hub, kubelet không dùng tài khoản này cho image docker.io. Địa chỉ đúng: ' + fix;
  else if (path && !/^\/(v1|v2)?\/?$/.test(path)) w = 'Địa chỉ có đường dẫn phía sau (' + path + '): kubelet so khớp theo host, nên đổi thành ' + fix;
  const flags = w ? ` <span class="sx-flag hi" title="${esc(w)}">sai địa chỉ</span>` : '';
  return flags + (hub && (r.username || '').includes('@') ? ` <span class="sx-flag hi" title="Docker Hub cần Docker ID (tên tài khoản), không phải email">user là email</span>` : '');
}
async function rgAdd() {
  if (typeof openCreate !== 'function') return;
  await openCreate({ key: 'Secret', title: 'Thêm tài khoản registry' });
  // the create dialog opens on the Secret form: switch its type to Docker registry
  const t = $('cfType');
  if (t) { t.value = 'kubernetes.io/dockerconfigjson'; t.dispatchEvent(new Event('change', { bubbles: true })); }
  const nm = $('modalBox')?.querySelector('[data-cfname], #cfName'); if (nm && !nm.value) { nm.value = 'regcred'; nm.dispatchEvent(new Event('input', { bubbles: true })); }
  setTimeout(() => rgLoad('accounts'), 4000);
}

async function rgAttach(ns, secret) {
  let sas = [];
  try { sas = await rgGet('service-accounts', { namespace: ns }); } catch (e) { return toast(e.message, 'err'); }
  const used = new Set((rg.data.accounts || []).find(a => a.namespace === ns && a.name === secret)?.serviceAccounts || []);
  const free = [...new Set(sas)].filter(s => !used.has(s)).sort(rgColl.compare);
  if (!free.length) return toast('Mọi ServiceAccount trong ' + ns + ' đã gắn ' + secret);
  const r = await confirmAction({ title: 'Gắn tài khoản registry vào ServiceAccount', ns,
    body: `<p>Pod tạo mới chạy bằng ServiceAccount được chọn sẽ tự kéo image bằng <code>${esc(secret)}</code> (Pod đang chạy không đổi).
      Chọn ServiceAccount, hoặc <code>default</code> để áp cho mọi Pod không khai báo ServiceAccount riêng.</p>
      <div class="rg-pick">${free.map((s, i) => `<label class="rg-opt"><input type="radio" name="sa" value="${esc(s)}" ${i === 0 ? 'checked' : ''}><span>${esc(s)}</span></label>`).join('')}</div>`,
    confirmLabel: 'Gắn' });
  if (!r || !r.sa) return;
  try { const x = await api('POST', 'registry/attach', { namespace: ns, serviceAccount: r.sa, secret }); toast(x.message); rgLoad('accounts'); }
  catch (e) { toast(e.message, 'err'); }
}
async function rgDetach(ns, sa, secret) {
  const r = await confirmAction({ title: `Gỡ ${secret} khỏi ServiceAccount ${sa}?`, ns,
    body: `<p>Pod tạo mới chạy bằng <code>${esc(sa)}</code> sẽ không còn tài khoản này để kéo image (Pod đang chạy không bị ảnh hưởng tới khi khởi động lại trên node chưa có image).</p>`,
    confirmLabel: 'Gỡ', danger: true });
  if (!r) return;
  try { const x = await api('POST', 'registry/attach', { namespace: ns, serviceAccount: sa, secret, detach: true }); toast(x.message); rgLoad('accounts'); }
  catch (e) { toast(e.message, 'err'); }
}

/* ------------------------------------------------------------ browse */
const rgGet = async (path, params) => {
  const r = await fetch('/api/registry/' + path + '?' + new URLSearchParams(params));
  const d = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(d.error || r.statusText);
  return d;
};
function rgBrParams() {
  const b = rg.br, [sec, server] = b.acct.split('|');
  if (!b.acct) return { server: b.server.trim() };
  const [namespace, secret] = sec.split('/');
  return { server, namespace, secret };
}
async function rgLoadRules() {
  try { const r = await fetch('/api/registry/cleanup-rules'); if (r.ok) { rg.cleanup = await r.json(); if (rg.open) renderRegistry(); } } catch { /* admin only */ }
}
async function rgConnect() {
  const b = rg.br;
  if (!rg.cleanup) rgLoadRules();
  Object.assign(b, { repos: null, repo: null, tags: null, man: {}, err: null, loading: true });
  renderRegistry();
  try { b.repos = (await rgGet('catalog', rgBrParams())).repositories; }
  catch (e) { b.err = e.message; b.repos = []; }
  b.loading = false; renderRegistry();
}
async function rgOpenRepo(repo) {
  const b = rg.br;
  repo = repo.trim().replace(/^\/+|\/+$/g, '');
  if (!repo) return;
  Object.assign(b, { repo, tags: null, man: {}, tagErr: null, access: null, sel: new Set(), tq: '' });
  rgGet('access', { ...rgBrParams(), repo }).then(a => { if (b.repo === repo) { b.access = a; renderRegistry(); } }).catch(() => { if (b.repo === repo) { b.access = { mode: 'unknown' }; renderRegistry(); } });
  renderRegistry();
  try { b.tags = (await rgGet('tags', { ...rgBrParams(), repo })).tags || []; }
  catch (e) { b.tagErr = e.message; b.tags = []; }
  b.upto = 0;
  renderRegistry();
  await rgLoadDetails();
}
/* digest / size / date of the next RG_DETAIL_STEP tags (newest-looking names first), 6 at a time */
async function rgLoadDetails() {
  const b = rg.br, mine = b.repo;
  const order = [...b.tags].sort((x, y) => rgColl.compare(y, x));
  const want = order.filter(t => !b.man[t]).slice(0, RG_DETAIL_STEP);
  b.upto += want.length;
  for (let i = 0; i < want.length; i += 6) {
    await Promise.all(want.slice(i, i + 6).map(async t => {
      try { b.man[t] = await rgGet('manifest', { ...rgBrParams(), repo: mine, tag: t }); } catch (e) { b.man[t] = { error: e.message }; }
    }));
    if (b.repo !== mine || !rg.open) return;
    renderRegistry();
  }
}
const rgDate = iso => { const d = new Date(iso); if (isNaN(d)) return ''; const z = n => String(n).padStart(2, '0');
  return `${z(d.getHours())}:${z(d.getMinutes())} ${z(d.getDate())}/${z(d.getMonth() + 1)}/${d.getFullYear()}`; };
/* the account picker of the browse tab: a button showing the chosen login, a popover listing them (pick = connect) */
function rgAcctPicker(accts) {
  const b = rg.br, cur = accts.find(x => x.key === b.acct);
  const st = b.loading ? 'busy' : b.repos == null ? '' : b.err ? 'err' : 'ok';
  const stT = { busy: 'Đang kết nối…', err: 'Lỗi kết nối: ' + (b.err || ''), ok: 'Đã kết nối', '': 'Chưa kết nối' }[st];
  const face = cur ? `<span class="rg-act"><b>${esc(rgHost(cur.r.server))}</b><small>${esc(cur.r.username || 'không user')} · <span class="mono">${esc(cur.a.namespace)}/${esc(cur.a.name)}</span></small></span>`
    : `<span class="rg-act"><b>Registry public</b><small>không đăng nhập</small></span>`;
  let pop = '';
  if (b.pick) {
    const q = (b.pq || '').toLowerCase();
    const list = accts.filter(x => !q || [x.r.server, x.r.username, x.a.namespace, x.a.name].some(v => (v || '').toLowerCase().includes(q)));
    const item = x => `<button class="rg-aco ${x.key === b.acct ? 'on' : ''}" data-rgacct="${esc(x.key)}" role="option" aria-selected="${x.key === b.acct}">
        <span class="rg-aci">${RG_IC.reg}</span>
        <span class="rg-act"><b>${esc(rgHost(x.r.server))}</b><small>${esc(x.r.username || 'không user')}</small></span>
        <span class="rg-sec mono" title="Secret chứa tài khoản">${esc(x.a.namespace)}/${esc(x.a.name)}</span>
        <span class="rg-chk">${x.key === b.acct ? RG_IC.check : ''}</span></button>`;
    pop = `<div class="rg-acpop" role="listbox" aria-label="Tài khoản registry">
      ${accts.length > 5 ? `<div class="rg-acq">${rgSearch('rgPq', 'Lọc tài khoản…')}</div>` : ''}
      <div class="rg-acl">${list.map(item).join('') || (accts.length ? '<div class="muted rg-pad">Không có tài khoản nào khớp.</div>'
        : '<div class="muted rg-pad">Chưa có tài khoản nào: thêm Secret docker-registry ở tab Tài khoản kéo image.</div>')}</div>
      <div class="rg-acsep"></div>
      <button class="rg-aco ${b.acct ? '' : 'on'}" data-rgacct="" role="option" aria-selected="${!b.acct}">
        <span class="rg-aci pub">${RG_IC.globe}</span><span class="rg-act"><b>Registry public</b><small>không đăng nhập, tự gõ địa chỉ</small></span>
        <span class="rg-chk">${b.acct ? '' : RG_IC.check}</span></button>
      ${state.writeEnabled ? `<button class="rg-acadd" data-rgadd>${RG_IC.plus}Thêm tài khoản</button>` : ''}
    </div>`;
  }
  return `<div class="rg-acw">
    <button class="rg-acb" data-rgpick aria-haspopup="listbox" aria-expanded="${!!b.pick}" title="Đổi tài khoản registry">
      <span class="rg-aci">${cur ? RG_IC.reg : RG_IC.globe}<i class="rg-dot ${st}" title="${esc(stT)}"></i></span>${face}
      <svg class="i rg-car" viewBox="0 0 24 24"><path d="M6 9l6 6 6-6"/></svg></button>${pop}</div>`;
}
function rgBrowseHtml() {
  if (typeof auth !== 'undefined' && auth.enabled && !auth.admin)
    return `<section class="sx-tcard rg-card">${rgEmpty(RG_IC.key + '<b>Duyệt registry cần tài khoản admin</b>', 'Máy chủ Kubemap đăng nhập registry bằng tài khoản lưu trong Secret, nên chỉ admin được dùng. Các tab khác xem được bình thường.')}</section>`;
  const b = rg.br, accts = rgAccounts();
  if (!rg.data.accounts) rgLoad('accounts');
  if (b.acct && !accts.some(x => x.key === b.acct) && rg.data.accounts) b.acct = '';
  // a remembered account connects by itself when the tab opens
  if (b.acct && b.repos == null && !b.loading && !b.autoTried && accts.some(x => x.key === b.acct)) { b.autoTried = true; setTimeout(rgConnect); }
  const conn = `<div class="sx-tbar rg-conn">${rgAcctPicker(accts)}
    ${b.acct ? '' : `<input class="fk-in mono rg-srv" id="rgSrv" placeholder="địa chỉ registry, vd: registry.local:5000" value="${esc(b.server)}" spellcheck="false" autocomplete="off">
      <button class="btn primary sm" data-rgconnect ${b.loading ? 'disabled' : ''}>${b.loading ? 'Đang kết nối…' : 'Kết nối'}</button>`}
    ${b.acct ? `<button class="icon-btn sm rg-refresh ${b.loading ? 'spin' : ''}" data-rgconnect ${b.loading ? 'disabled' : ''} title="Kết nối lại, tải lại danh sách repo" aria-label="Kết nối lại">${RG_IC.refresh}</button>` : ''}
    <div class="spacer"></div>
    ${b.repos != null && !b.loading ? `<button class="btn sm rg-gcbtn" data-rggc title="Xoá tag xong, ổ đĩa chỉ được giải phóng khi registry chạy garbage collect: hướng dẫn cho registry này">${RG_IC.disk}Thu hồi dung lượng</button>` : ''}
    ${rg.cleanup?.rules?.length ? `<button class="btn sm rg-rulesbtn" data-rgrules title="Các quy tắc dọn tag tự động">${RG_IC.clock}Dọn tự động · ${rg.cleanup.rules.length}</button>` : ''}
    ${state.writeEnabled && (b.repos != null || b.acct) ? `<button class="btn primary sm rg-pushbtn" data-rgpush title="Upload file image, copy từ registry khác, hoặc lệnh docker">${RG_IC.up}Đẩy image</button>` : ''}
    <form class="rg-go" data-rggo><input class="fk-in mono" id="rgRepoIn" placeholder="hoặc gõ repo, vd: library/nginx" spellcheck="false" autocomplete="off"><button class="btn sm">Mở</button></form></div>`;
  let left = '';
  if (b.repos == null) left = rgEmpty(b.loading ? 'Đang tải danh sách repo…' : b.acct ? 'Đang chờ kết nối…' : 'Chọn tài khoản, hoặc gõ địa chỉ registry public rồi bấm <b>Kết nối</b>.');
  else {
    const q = b.rq.toLowerCase(), list = b.repos.filter(r => !q || r.toLowerCase().includes(q));
    left = `<div class="rg-rhead">${rgSearch('rgRq', 'Lọc repo…')}<span class="gv-count">${list.length}/${b.repos.length}</span>
      ${state.writeEnabled ? `<button class="icon-btn sm rg-newrepo" data-rgnewrepo title="${rgIsHub() ? 'Tạo repo mới trên Docker Hub' : 'Tạo repo mới: đẩy image lần đầu'}" aria-label="Tạo repo mới">${RG_IC.plus}</button>` : ''}</div>
      ${b.err ? `<div class="rg-err">${RG_IC.warn}<span>${esc(b.err)}</span></div>` : ''}
      <div class="rg-repos">${list.slice(0, 500).map(r => `<button class="rg-repo ${r === b.repo ? 'on' : ''}" data-rgrepo="${esc(r)}" title="${esc(r)}">${RG_IC.box}<span>${esc(r)}</span></button>`).join('')
        || (b.err ? '' : '<div class="muted rg-pad">Không có repo nào.</div>')}</div>`;
  }
  let right;
  if (!b.repo) right = rgEmpty('Chọn một repo để xem tag.');
  else if (b.tags == null) right = rgEmpty('Đang tải tag của ' + esc(b.repo) + '…');
  else {
    const host = rgHost(rgBrParams().server).replace('Docker Hub', 'docker.io');
    const ref = t => `${host === 'docker.io' ? '' : host + '/'}${b.repo.replace(/^library\//, host === 'docker.io' ? '' : 'library/')}:${t}`;
    const busy = Object.keys(b.man).length < b.upto;
    // while details arrive, keep the fetch order (newest-looking names first) so rows don't jump; sort once they are in
    const [sk, sd] = busy && b.sort[0] !== 'tag' ? ['tag', -1] : b.sort, key = t => { const m = b.man[t]; return sk === 'tag' ? t : sk === 'size' ? m?.size : m?.created ? Date.parse(m.created) : undefined; };
    const tq = (b.tq || '').toLowerCase();
    const tags = b.tags.filter(t => !tq || t.toLowerCase().includes(tq)).sort((x, y) => { const a = key(x), c = key(y);
      if (a == null || c == null) return (a == null) - (c == null) || rgColl.compare(y, x);
      return (typeof a === 'number' ? a - c : rgColl.compare(a, c)) * sd || rgColl.compare(y, x); });
    const th = (k, l, cls = '') => { const on = k === b.sort[0], sd = b.sort[1];
      return `<th data-rgsort="${k}" class="${cls} ${on ? 'on' : ''}" aria-sort="${on ? (sd > 0 ? 'ascending' : 'descending') : 'none'}" title="Bấm để sắp xếp"><span>${l}${on
        ? `<svg class="i so" viewBox="0 0 24 24"><path d="${sd > 0 ? 'M7 14l5-5 5 5' : 'M7 10l5 5 5-5'}"/></svg>` : '<svg class="i so idle" viewBox="0 0 24 24"><path d="M8 10l4-4 4 4M8 14l4 4 4-4"/></svg>'}</span></th>`; };
    const left2 = b.tags.length - Object.keys(b.man).length;
    const can = rgCan();
    const rows = tags.map(t => {
      const m = b.man[t];
      const det = !m ? '<td class="muted" colspan="4">…</td>' : m.error ? `<td colspan="4" class="rg-terr" title="${esc(m.error)}">${esc(m.error)}</td>`
        : `<td class="txt mono" title="${esc(m.digest)}"><span class="cv">${esc((m.digest || '').replace('sha256:', '').slice(0, 12))}</span></td>
           <td class="num" title="Dung lượng tải về (nén) của bản ${esc(m.sizePlatform || 'này')}, như Docker Hub hiển thị. Sau khi giải nén trên node thường lớn hơn 2–3 lần (docker images hiện số đó).">${m.size ? fmtBytes(m.size) : '—'}</td>
           <td class="txt">${m.platforms?.length > 1 ? `<span class="cv" title="${esc(m.platforms.join('\n'))}">${m.platforms.length} nền tảng</span>`
             : `<span class="cv mono">${esc(m.platforms?.[0] || m.platform || m.sizePlatform || '—')}</span>`}${m.layers ? ` <span class="muted">· ${m.layers} layer</span>` : ''}</td>
           <td class="txt rg-when">${m.created ? `<span class="cv">${rgAgo(m.created)}</span><small>${rgDate(m.created)}</small>` : '<span class="dash">—</span>'}</td>`;
      const on = b.sel?.has(t);
      return `<tr class="rg-tag ${t === 'latest' ? 'h-warn' : ''} ${on ? 'rg-on' : ''}">${can.del ? `<td class="rg-ck"><input type="checkbox" data-rgsel="${esc(t)}" ${on ? 'checked' : ''} aria-label="Chọn ${esc(t)}"></td>` : ''}<td class="nm"><span class="rg-tg">${esc(t)}</span></td>${det}
        <td class="rg-acts">
          <button class="icon-btn sm" data-rgcopy="${esc(ref(t))}" title="Sao chép ${esc(ref(t))}" aria-label="Sao chép tên image">${RG_IC.copy}</button>
          ${state.writeEnabled ? `<button class="icon-btn sm" data-rgdeploy="${esc(ref(t))}" title="Tạo Deployment từ image này" aria-label="Tạo Deployment">${RG_IC.deploy}</button>` : ''}
          ${can.push ? `<button class="icon-btn sm" data-rgretag="${esc(t)}" title="Gắn tag mới / đổi tên tag" aria-label="Gắn tag mới">${RG_IC.tag}</button>` : ''}
          ${can.del ? `<button class="icon-btn sm danger" data-rgdel="${esc(t)}" title="Xoá tag này khỏi registry" aria-label="Xoá tag">${RG_IC.del}</button>` : ''}</td></tr>`;
    }).join('');
    const nsel = b.sel?.size || 0, allOn = can.del && tags.length > 0 && tags.every(t => b.sel?.has(t));
    right = `<div class="rg-thead"><b class="mono">${esc(b.repo)}</b><span class="gv-count">${tq ? tags.length + '/' : ''}${b.tags.length} tag</span>
      <div class="search sm rg-tq"><svg class="i lead" viewBox="0 0 24 24"><circle cx="11" cy="11" r="7"/><path d="M20 20l-3.5-3.5"/></svg>
        <input id="rgTq" type="search" placeholder="Lọc tag…" autocomplete="off" value="${esc(b.tq || '')}" aria-label="Lọc tag"></div>${busy ? `<span class="muted rg-busy">Đang tải chi tiết ${Object.keys(b.man).length}/${b.upto}…</span>` : ''}
      ${!busy && left2 > 0 ? `<button class="btn sm" data-rgmore>Tải chi tiết thêm ${Math.min(left2, RG_DETAIL_STEP)} tag (còn ${left2})</button>` : ''}
      <span class="spacer"></span>${rgAccessChips()}
      ${rgRuleChip()}
      ${can.del ? `<button class="btn sm" data-rgclean title="Xoá tag cũ theo quy tắc, xem trước trước khi xoá, có thể chạy tự động mỗi ngày">${RG_IC.broom}Dọn tag</button>` : ''}
      ${can.del ? `<button class="btn sm danger-outline" data-rgdelrepo title="Xoá cả repo">${RG_IC.del}Xoá repo</button>` : ''}</div>
      ${nsel ? `<div class="rg-bulk"><b>Đã chọn ${nsel} tag</b><button class="linkbtn" data-rgselnone>Bỏ chọn</button><span class="spacer"></span>
        <button class="btn sm danger" data-rgdelsel>${RG_IC.del}Xoá ${nsel} tag</button></div>` : ''}
      ${b.tagErr ? `<div class="rg-err">${RG_IC.warn}<span>${esc(b.tagErr)}</span></div>` : ''}
      ${b.tags.length ? `<div class="sx-twrap"><table class="gv-t dense sx-t rg-t"><colgroup>${can.del ? '<col class="w-ck">' : ''}<col><col class="w-dig"><col class="w-size"><col class="w-plat"><col class="w-date"><col class="w-act"></colgroup>
        <thead><tr>${can.del ? `<th class="rg-ck"><input type="checkbox" data-rgselall ${allOn ? 'checked' : ''} title="Chọn tất cả tag đang hiện" aria-label="Chọn tất cả"></th>` : ''}${th('tag', 'Tag')}<th><span>Digest</span></th>${th('size', 'Dung lượng nén', 'num')}
        <th><span>Nền tảng</span></th>${th('created', 'Ngày build')}<th aria-label="Thao tác"></th></tr></thead><tbody>${rows || `<tr><td colspan="7" class="muted rg-pad">Không có tag nào khớp "${esc(b.tq)}".</td></tr>`}</tbody></table></div>` : (b.tagErr ? '' : rgEmpty('Repo không có tag nào.'))}`;
  }
  return `<section class="sx-tcard rg-card">${conn}<div class="rg-split"><div class="rg-left">${left}</div><div class="rg-right">${right}</div></div></section>`;
}
/* the chosen account on the open repo: pull / push / delete as the registry granted them (null = it doesn't say) */
const rgIsHub = () => /(^|\/\/)(hub\.docker\.com|index\.docker\.io|docker\.io|registry-1\.docker\.io)(\/|$)/.test(rgBrParams().server || '');
function rgCan() {
  const a = rg.br.access || {};
  return { push: state.writeEnabled && a.push !== false, del: state.writeEnabled && a.delete !== false };
}
function rgAccessChips() {
  const a = rg.br.access;
  if (!a) return '<span class="rg-acc muted">đang kiểm tra quyền…</span>';
  if (a.mode !== 'token') return `<span class="rg-acc muted" title="${a.mode === 'basic' ? 'Registry dùng đăng nhập Basic (Nexus…), không cho biết trước quyền theo repo: thao tác không được phép sẽ bị từ chối khi thực hiện' : 'Registry không cho biết quyền của tài khoản'}">quyền: chưa rõ</span>`;
  const T = { pull: ['Có quyền kéo image (pull)', 'Không có quyền kéo image (pull)'], push: ['Có quyền đẩy image, gắn tag (push)', 'Không có quyền đẩy image, gắn tag (push)'],
    delete: ['Có quyền xoá tag / repo (delete)', 'Không có quyền xoá tag / repo (delete)'] };
  const chip = k => `<span class="rg-perm ${a[k] ? 'on' : 'off'}" title="${T[k][a[k] ? 0 : 1]}">${a[k] ? RG_IC.check : RG_IC.x}${k}</span>`;
  return `<span class="rg-acc">${chip('pull')}${chip('push')}${chip('delete')}</span>`;
}
/* registry writes go through /api/actions (admin, writes on, audited) */
const rgWrite = (path, body) => api('POST', 'registry/' + path, { ...rgBrParams(), ...body });

function rgRetag(tag) {
  const b = rg.br, hub = rgIsHub();
  openModal(`<div class="m-head"><h3>Gắn tag mới cho ${esc(b.repo)}:${esc(tag)}</h3><button class="icon-btn sm" data-x aria-label="Đóng">${RG_IC.x}</button></div>
    <div class="m-body rg-form">
      <label class="rg-fl"><span>Tag mới</span><input class="fk-in mono" id="rgNewTag" placeholder="vd: 1.2.0, prod, stable" spellcheck="false" autocomplete="off" data-autofocus></label>
      <div class="rg-fl"><span>Cách làm</span>
        <label class="rg-opt"><input type="radio" name="rgmode" value="add" checked><span><b>Thêm tag</b><small>giữ tag ${esc(tag)}, image có thêm tên mới</small></span></label>
        <label class="rg-opt ${hub ? '' : 'off'}"><input type="radio" name="rgmode" value="move" ${hub ? '' : 'disabled'}><span><b>Đổi tên</b><small>${hub ? 'gắn tag mới rồi xoá tag ' + esc(tag)
          : 'chỉ Docker Hub: registry này xoá theo digest, xoá tag cũ sẽ mất luôn tag mới'}</small></span></label></div>
      <p class="muted">Không tải lại layer nào: registry chỉ ghi manifest của image dưới tên mới.</p>
    </div>
    <div class="m-foot"><button class="btn" data-x>Huỷ</button><button class="btn primary" data-ok>Gắn tag</button></div>`, box => {
    const go = async () => {
      const nt = box.querySelector('#rgNewTag').value.trim(), move = box.querySelector('[name=rgmode]:checked').value === 'move';
      if (!/^[\w][\w.-]{0,127}$/.test(nt)) { toast('Tag chỉ gồm chữ, số, . _ - (tối đa 128 ký tự)', 'err'); return; }
      const ok = box.querySelector('[data-ok]'); ok.disabled = true; ok.textContent = 'Đang gắn…';
      try { const r = await rgWrite('retag', { repo: b.repo, tag, newTag: nt, move }); closeModal(true); toast(r.message); rgOpenRepo(b.repo); }
      catch (e) { ok.disabled = false; ok.textContent = 'Gắn tag'; toast(e.message, 'err'); }
    };
    box.addEventListener('click', e => { if (e.target.closest('[data-x]')) closeModal(false); if (e.target.closest('[data-ok]')) go(); });
    box.querySelector('#rgNewTag').addEventListener('keydown', e => { if (e.key === 'Enter') go(); });
  }, { icon: RG_IC.tag.replace(/^<svg[^>]*>|<\/svg>$/g, '') });
}

async function rgDeleteRepo() {
  const b = rg.br, p = rgBrParams();
  const r = await confirmAction({ title: `Xoá repo ${b.repo}?`, ns: '', danger: true, confirmLabel: 'Xoá repo', requireText: b.repo,
    body: `<p>Xoá <b>mọi tag</b> (${b.tags?.length ?? '?'} tag) của <code>${esc(b.repo)}</code> trên <b>${esc(rgHost(p.server))}</b>. Không hoàn tác được.
      Pod đang chạy không bị dừng, nhưng không kéo lại được các image này.${rgIsHub() ? '' : ' Dung lượng chỉ được thu hồi khi registry chạy garbage collect.'}</p>` });
  if (!r) return;
  try { const x = await rgWrite('delete-repo', { repo: b.repo }); toast(x.message); Object.assign(b, { repo: null, tags: null }); rgConnect(); }
  catch (e) { toast(e.message, 'err'); }
}

function rgNewRepo() {
  if (!rgIsHub()) return rgPushDialog({ repo: '' });
  const p = rgBrParams(), acct = rgAccounts().find(x => x.key === rg.br.acct), ns = acct?.r.username || '';
  if (!ns) { toast('Chọn một tài khoản Docker Hub để tạo repo', 'err'); return; }
  openModal(`<div class="m-head"><h3>Tạo repo trên Docker Hub</h3><button class="icon-btn sm" data-x aria-label="Đóng">${RG_IC.x}</button></div>
    <div class="m-body rg-form">
      <label class="rg-fl"><span>Tên repo</span><span class="rg-pre"><code>${esc(ns)}/</code><input class="fk-in mono" id="rgRepoName" placeholder="vd: my-app" spellcheck="false" autocomplete="off" data-autofocus></span></label>
      <label class="rg-fl"><span>Mô tả</span><input class="fk-in" id="rgRepoDesc" placeholder="tuỳ chọn" autocomplete="off"></label>
      <div class="rg-fl"><span>Ai xem được</span>
        <label class="rg-opt"><input type="radio" name="rgvis" value="private" checked><span><b>Private</b><small>chỉ tài khoản có quyền; Pod cần imagePullSecrets</small></span></label>
        <label class="rg-opt"><input type="radio" name="rgvis" value="public"><span><b>Public</b><small>ai cũng kéo được</small></span></label></div>
    </div>
    <div class="m-foot"><button class="btn" data-x>Huỷ</button><button class="btn primary" data-ok>Tạo repo</button></div>`, box => {
    const go = async () => {
      const name = box.querySelector('#rgRepoName').value.trim();
      if (!/^[a-z0-9]+(?:[._-][a-z0-9]+)*$/.test(name)) { toast('Tên repo chỉ gồm chữ thường, số và . _ -', 'err'); return; }
      const ok = box.querySelector('[data-ok]'); ok.disabled = true; ok.textContent = 'Đang tạo…';
      try {
        const r = await rgWrite('create-repo', { name, isPrivate: box.querySelector('[name=rgvis]:checked').value === 'private', description: box.querySelector('#rgRepoDesc').value.trim() });
        closeModal(true); toast(r.message); await rgConnect(); rgOpenRepo(ns + '/' + name);
      } catch (e) { ok.disabled = false; ok.textContent = 'Tạo repo'; toast(e.message, 'err'); }
    };
    box.addEventListener('click', e => { if (e.target.closest('[data-x]')) closeModal(false); if (e.target.closest('[data-ok]')) go(); });
    box.querySelector('#rgRepoName').addEventListener('keydown', e => { if (e.key === 'Enter') go(); });
  }, { icon: RG_IC.plus.replace(/^<svg[^>]*>|<\/svg>$/g, '') });
}

/* ------------------------------------------------------------ push: upload a docker-save file, copy from another registry, docker commands
 * Both transfers run on the Kubemap server as jobs (/api/registry/jobs/{id}); the dialog shows their progress and a
 * closed dialog doesn't stop them (a toast says when they end). */
const rgJobs = new Map(); // id → last view, while watched

/* image reference → { host, repo, tag }: nginx:1.27 → docker.io, library/nginx, 1.27 (as the server parses it) */
function rgParseRef(ref) {
  let rest = ref.trim(), digest = null, tag = null;
  const at = rest.indexOf('@'); if (at >= 0) { digest = rest.slice(at + 1); rest = rest.slice(0, at); }
  const sl = rest.lastIndexOf('/'), co = rest.lastIndexOf(':'); if (co > sl) { tag = rest.slice(co + 1); rest = rest.slice(0, co); }
  let host = 'docker.io', repo = rest; const f = rest.indexOf('/');
  if (f > 0) { const h = rest.slice(0, f); if (h.includes('.') || h.includes(':') || h === 'localhost') { host = h; repo = rest.slice(f + 1); } }
  if (host === 'docker.io' && !repo.includes('/')) repo = 'library/' + repo;
  return { host, repo, tag, digest };
}
const rgHubHost = h => /^(hub\.docker\.com|index\.docker\.io|docker\.io|registry-1\.docker\.io|Docker Hub)$/.test(h);
const rgSameHost = (a, b) => a === b || (rgHubHost(a) && rgHubHost(b));

function rgPushDialog(opts = {}) {
  const p = rgBrParams(), hub = rgIsHub(), host = hub ? 'docker.io' : rgHost(p.server);
  const acct = rgAccounts().find(x => x.key === rg.br.acct), user = acct?.r.username || '<user>';
  const st = { tab: opts.tab || store.get('rg.pushTab') || 'upload', file: null, job: null };
  const repo0 = opts.repo ?? rg.br.repo ?? '';
  const dest = `<div class="rg-dest">${RG_IC.reg}<span>Đích: <b>${esc(hub ? 'Docker Hub' : host)}</b>${acct ? ` · ${esc(acct.r.username || 'không user')} <span class="mono muted">(${esc(acct.a.namespace)}/${esc(acct.a.name)})</span>` : ' · <span class="muted">không đăng nhập: thường không có quyền ghi</span>'}</span></div>`;
  const cmd = (t, c) => `<div class="rg-cmd"><span>${t}</span><pre class="mono">${esc(c)}</pre><button class="icon-btn sm" data-rgcopy2="${esc(c)}" title="Sao chép" aria-label="Sao chép">${RG_IC.copy}</button></div>`;
  const ref = (hub ? '' : host + '/') + (repo0 || '<repo>') + ':<tag>';
  const accts = rgAccounts();
  const panes = {
    upload: `${dest}
      <div class="rg-2col"><label class="rg-fl"><span>Repo đích</span><input class="fk-in mono" id="rgUpRepo" value="${esc(repo0)}" placeholder="${hub ? esc(user) + '/my-app' : 'vd: team/my-app'}" spellcheck="false" autocomplete="off"></label>
        <label class="rg-fl"><span>Tag</span><input class="fk-in mono" id="rgUpTag" placeholder="trống: lấy tag trong file" spellcheck="false" autocomplete="off"></label></div>
      <div class="rg-drop" id="rgDrop" tabindex="0"><input type="file" id="rgUpFile" accept=".tar,.gz,.tgz,application/x-tar,application/gzip" hidden>
        <div class="rg-drop-in" id="rgDropIn">${RG_IC.up}<b>Kéo thả file .tar / .tar.gz vào đây</b><small>hoặc <button type="button" class="linkbtn" data-rgpick-file>chọn file</button> · file từ docker save hoặc podman save</small></div></div>
      ${cmd('Tạo file trên máy có image', 'docker save my-app:1.0 -o my-app.tar')}
      <p class="muted">Image lớn: <code>docker save my-app:1.0 | gzip &gt; my-app.tar.gz</code> cho file nhỏ hơn. Kubemap nhận file, nén layer rồi đẩy lên registry; layer nào registry đã có sẽ bỏ qua.</p>`,
    copy: `${dest}
      <label class="rg-fl"><span>Image nguồn</span><input class="fk-in mono" id="rgCpSrc" placeholder="vd: nginx:1.27 · ghcr.io/org/app:1.0 · registry.nvina.com.vn/be-iam:1.0" spellcheck="false" autocomplete="off" data-autofocus></label>
      <label class="rg-fl"><span>Đăng nhập nguồn bằng</span><select class="fk-in" id="rgCpAcct"><option value="">Không đăng nhập (image public)</option>
        ${accts.map(x => `<option value="${esc(x.key)}">${esc(rgHost(x.r.server))} · ${esc(x.r.username || 'không user')} (${esc(x.a.namespace)}/${esc(x.a.name)})</option>`).join('')}</select>
        <small class="muted" id="rgCpHint">Tự chọn theo host của image nguồn.</small></label>
      <div class="rg-2col"><label class="rg-fl"><span>Repo đích</span><input class="fk-in mono" id="rgCpRepo" value="${esc(repo0)}" placeholder="theo tên image nguồn" spellcheck="false" autocomplete="off"></label>
        <label class="rg-fl"><span>Tag đích</span><input class="fk-in mono" id="rgCpTag" placeholder="giống tag nguồn" spellcheck="false" autocomplete="off"></label></div>
      <div class="rg-fl"><span>Nền tảng</span><div class="rg-2col">
        <label class="rg-opt"><input type="radio" name="rgplat" value="all" checked><span><b>Tất cả</b><small>giữ nguyên image nhiều nền tảng (amd64, arm64…), digest giữ nguyên</small></span></label>
        <label class="rg-opt"><input type="radio" name="rgplat" value="amd64"><span><b>Chỉ linux/amd64</b><small>nhẹ hơn, đủ cho cụm chạy máy x86</small></span></label></div></div>`,
    cli: `<p>Đẩy từ máy có Docker (máy build / CI).${opts.repo === '' ? ' Registry này tạo repo mới ngay lần đẩy đầu tiên.' : ''}</p>
      ${cmd('1. Đăng nhập (dán mật khẩu / access token khi được hỏi)', `docker login ${hub ? '' : host + ' '}-u ${user}`)}
      ${cmd('2. Đặt tên image theo registry', `docker tag <image-trên-máy>:<tag> ${ref}`)}
      ${cmd('3. Đẩy lên', `docker push ${ref}`)}
      <p class="muted">Tài khoản đẩy cần quyền ghi (push) trên repo. Đẩy xong bấm ⟳ để thấy tag mới.</p>`,
  };
  const TABS = [['upload', 'Upload file', RG_IC.up], ['copy', 'Copy từ registry khác', RG_IC.copy], ['cli', 'Lệnh docker', RG_IC.term]];
  openModal(`<div class="m-head"><h3>Đẩy image lên ${esc(hub ? 'Docker Hub' : host)}</h3><button class="icon-btn sm" data-x aria-label="Đóng">${RG_IC.x}</button></div>
    <div class="rg-ptabs" role="tablist">${TABS.map(([k, l, ic]) => `<button role="tab" data-ptab="${k}">${ic}${l}</button>`).join('')}</div>
    <div class="m-body rg-form" id="rgPBody"></div>
    <div class="rg-jobw" id="rgJob" hidden></div>
    <div class="m-foot"><button class="btn" data-x>Đóng</button><button class="btn primary" data-go id="rgPGo"></button></div>`, box => {
    const $b = sel => box.querySelector(sel);
    const show = () => {
      box.querySelectorAll('[data-ptab]').forEach(t => { t.classList.toggle('on', t.dataset.ptab === st.tab); t.setAttribute('aria-selected', t.dataset.ptab === st.tab); });
      $b('#rgPBody').innerHTML = panes[st.tab];
      const go = $b('#rgPGo');
      go.hidden = st.tab === 'cli';
      go.textContent = st.tab === 'upload' ? 'Upload & đẩy' : 'Copy';
      go.disabled = !!(st.job && st.job.status === 'running');
      if (st.tab === 'upload') wireUpload();
      if (st.tab === 'copy') wireCopy();
    };
    const setFile = f => {
      st.file = f;
      $b('#rgDropIn').innerHTML = f ? `${RG_IC.box}<b class="mono">${esc(f.name)}</b><small>${fmtBytes(f.size)} · <button type="button" class="linkbtn" data-rgpick-file>đổi file</button></small>`
        : `${RG_IC.up}<b>Kéo thả file .tar / .tar.gz vào đây</b><small>hoặc <button type="button" class="linkbtn" data-rgpick-file>chọn file</button></small>`;
    };
    const wireUpload = () => {
      const drop = $b('#rgDrop');
      if (st.file) setFile(st.file);
      $b('#rgUpFile').addEventListener('change', e => setFile(e.target.files[0] || null));
      ['dragenter', 'dragover'].forEach(ev => drop.addEventListener(ev, e => { e.preventDefault(); drop.classList.add('over'); }));
      ['dragleave', 'drop'].forEach(ev => drop.addEventListener(ev, e => { e.preventDefault(); drop.classList.remove('over'); }));
      drop.addEventListener('drop', e => { const f = e.dataTransfer.files[0]; if (f) setFile(f); });
    };
    const wireCopy = () => {
      const src = $b('#rgCpSrc'), sel = $b('#rgCpAcct'), hint = $b('#rgCpHint');
      let manual = false;
      sel.addEventListener('change', () => { manual = true; });
      src.addEventListener('input', () => {
        const r = rgParseRef(src.value || '');
        if (!src.value.trim()) return;
        if (!$b('#rgCpRepo').dataset.touched) $b('#rgCpRepo').value = rg.br.repo || r.repo.replace(/^library\//, '');
        $b('#rgCpTag').placeholder = r.tag || (r.digest ? 'latest' : 'latest');
        if (manual) return;
        const m = accts.find(x => rgSameHost(rgHost(x.r.server), r.host));
        sel.value = m ? m.key : '';
        hint.textContent = m ? 'Tự chọn theo host ' + r.host + '.' : 'Không có tài khoản cho ' + r.host + ': kéo không đăng nhập (image public).';
      });
      $b('#rgCpRepo').addEventListener('input', e => { e.target.dataset.touched = '1'; });
    };
    // a job's progress, in this dialog while it's open
    const paint = v => {
      const w = $b('#rgJob'); if (!w) return;
      w.hidden = false;
      const pct = v.bytesTotal ? Math.min(100, Math.round(v.bytesDone * 100 / v.bytesTotal)) : (v.status === 'done' ? 100 : 0);
      const up = v.upload != null;
      w.innerHTML = `<div class="rg-jh"><span class="rg-js ${v.status}">${v.status === 'running' ? (up ? 'Đang upload file…' : 'Đang chạy') : v.status === 'done' ? 'Xong' : 'Lỗi'}</span>
          <b class="mono">${esc(v.target || '')}</b><span class="spacer"></span><span class="muted">${up ? v.upload + '%' : `${v.blobsDone}/${v.blobsTotal} blob · ${fmtBytes(v.bytesDone)} / ${fmtBytes(v.bytesTotal)}`}</span></div>
        <div class="rg-bar2"><i style="width:${up ? v.upload : pct}%" class="${v.status}"></i></div>
        <div class="rg-jc">${esc(v.status === 'running' ? v.current : v.message)}</div>
        ${v.log?.length ? `<pre class="rg-jlog mono">${esc(v.log.slice(-8).join('\n'))}</pre>` : ''}`;
      $b('#rgPGo').disabled = v.status === 'running';
    };
    const watch = (id, repo) => rgWatchJob(id, repo, v => { st.job = v; if (document.body.contains(box)) paint(v); });
    const go = async () => {
      if (st.tab === 'upload') {
        const repo = $b('#rgUpRepo').value.trim(), tag = $b('#rgUpTag').value.trim();
        if (!st.file) { toast('Chọn file .tar / .tar.gz', 'err'); return; }
        if (!/^[a-z0-9]+(?:[._/-][a-z0-9]+)*$/.test(repo)) { toast('Nhập repo đích (chữ thường, số, . _ - /)', 'err'); return; }
        if (tag && !/^[\w][\w.-]{0,127}$/.test(tag)) { toast('Tag chỉ gồm chữ, số, . _ -', 'err'); return; }
        st.job = { status: 'running', target: repo + (tag ? ':' + tag : ''), upload: 0, log: [] }; paint(st.job);
        const q = new URLSearchParams({ ...p, repo, tag });
        const xhr = new XMLHttpRequest();
        xhr.open('POST', '/api/actions/registry/upload?' + q);
        xhr.setRequestHeader('X-K8s-Studio', '1');
        xhr.setRequestHeader('Content-Type', 'application/octet-stream');
        xhr.upload.onprogress = e => { if (e.lengthComputable && document.body.contains(box)) paint({ ...st.job, upload: Math.round(e.loaded * 100 / e.total) }); };
        xhr.onload = () => {
          let d = {}; try { d = JSON.parse(xhr.responseText); } catch { /* not JSON */ }
          if (xhr.status === 401) { location.href = '/login.html'; return; }
          if (xhr.status >= 300 || !d.job) { st.job = { status: 'error', target: repo, message: d.error || ('Lỗi ' + xhr.status), log: [] }; paint(st.job); toast(st.job.message, 'err'); return; }
          watch(d.job, repo);
        };
        xhr.onerror = () => { st.job = { status: 'error', target: repo, message: 'Mất kết nối khi upload', log: [] }; paint(st.job); };
        xhr.send(st.file);
      } else if (st.tab === 'copy') {
        const srcImage = $b('#rgCpSrc').value.trim(), r = rgParseRef(srcImage);
        if (!srcImage) { toast('Nhập image nguồn', 'err'); return; }
        const repo = $b('#rgCpRepo').value.trim() || r.repo.replace(/^library\//, ''), tag = $b('#rgCpTag').value.trim();
        if (!/^[a-z0-9]+(?:[._/-][a-z0-9]+)*$/.test(repo)) { toast('Repo đích không hợp lệ', 'err'); return; }
        const ak = $b('#rgCpAcct').value, sa = accts.find(x => x.key === ak);
        try {
          const d = await api('POST', 'registry/copy', { srcImage, srcServer: sa?.r.server || '', srcNamespace: sa?.a.namespace || '', srcSecret: sa?.a.name || '',
            ...p, repo, tag, allPlatforms: box.querySelector('[name=rgplat]:checked').value === 'all' });
          st.job = { status: 'running', target: repo + ':' + d.tag, bytesDone: 0, bytesTotal: 0, blobsDone: 0, blobsTotal: 0, current: 'bắt đầu', log: [] }; paint(st.job);
          watch(d.job, repo);
        } catch (e) { toast(e.message, 'err'); }
      }
    };
    box.addEventListener('click', async e => {
      if (e.target.closest('[data-x]')) { closeModal(false); return; }
      const t = e.target.closest('[data-ptab]');
      if (t) { st.tab = t.dataset.ptab; store.set('rg.pushTab', st.tab); show(); return; }
      if (e.target.closest('[data-rgpick-file]')) { $b('#rgUpFile')?.click(); return; }
      if (e.target.closest('[data-go]')) { go(); return; }
      const c = e.target.closest('[data-rgcopy2]');
      if (c) { try { await navigator.clipboard.writeText(c.dataset.rgcopy2); toast('Đã sao chép'); } catch { toast('Không sao chép được', 'err'); } }
    });
    show();
  }, { icon: RG_IC.up.replace(/^<svg[^>]*>|<\/svg>$/g, '') });
}

/* poll a transfer job until it ends; the end shows as a toast and refreshes the browse tab */
async function rgWatchJob(id, repo, onUpdate) {
  if (rgJobs.has(id)) return;
  rgJobs.set(id, null);
  for (let miss = 0; ;) {
    await new Promise(r => setTimeout(r, 1200));
    let v;
    try { const r = await fetch('/api/registry/jobs/' + id); if (!r.ok) throw new Error(r.status); v = await r.json(); miss = 0; }
    catch { if (++miss > 10) { rgJobs.delete(id); return; } continue; }
    rgJobs.set(id, v);
    onUpdate?.(v);
    if (v.status !== 'running') {
      rgJobs.delete(id);
      toast(v.message, v.status === 'done' ? 'ok' : 'err');
      if (v.status === 'done' && rg.open && rg.tab === 'browse') {
        if (rg.br.repo === repo) rgOpenRepo(repo); else if (rg.br.repos && !rg.br.repos.includes(repo)) { await rgConnect(); }
      }
      return;
    }
  }
}

/* ------------------------------------------------------------ tag cleanup by rule (RegistryCleanup.java)
 * A rule per repo: keep the N newest images, optionally only delete older than D days, only consider tags matching a
 * pattern, never delete protected tags / tags the cluster runs / tags without a build date. Preview first; save it to run
 * every day. */
const RG_PRESETS = [['Mọi tag', ''], ['Tag commit (abc1234, abc1234-12)', '^[0-9a-f]{7,40}(-\\d+)?$'], ['Tag build số (1.0.123, build-45)', '^(v?\\d+\\.\\d+\\.\\d+[-.]?\\d*|build-\\d+)$']];
const rgGlob = pat => new RegExp('^' + pat.split('*').map(x => x.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*') + '$');
const rgRuleFor = () => {
  const p = rgBrParams(), mine = (rg.cleanup?.rules || []).filter(r => r.server === p.server && (r.secret || '') === (p.secret || '') && (r.namespace || '') === (p.namespace || ''));
  return mine.find(r => r.repo === rg.br.repo) || mine.find(r => r.repo.includes('*') && rgGlob(r.repo).test(rg.br.repo || ''));
};
function rgRuleChip() {
  const r = rgRuleFor(); if (!r) return '';
  return `<button class="rg-rulechip ${r.enabled ? 'on' : ''}" data-rgclean title="${esc(r.enabled ? 'Dọn tự động mỗi ngày lúc ' + rg.cleanup.at : 'Quy tắc đang tắt')}${r.lastRun ? ' · lần chạy cuối ' + rgDate(r.lastRun) + ': ' + (r.lastResult || '') : ''}">${RG_IC.clock}${r.enabled ? 'tự dọn' : 'quy tắc tắt'} · giữ ${r.keepLast}</button>`;
}
/* poll a job until it ends, reporting each view */
async function rgPoll(id, onUpdate) {
  for (let miss = 0; ;) {
    await new Promise(r => setTimeout(r, 1000));
    let v;
    try { const r = await fetch('/api/registry/jobs/' + id); if (!r.ok) throw new Error(r.status); v = await r.json(); miss = 0; }
    catch { if (++miss > 10) return null; continue; }
    onUpdate(v);
    if (v.status !== 'running') return v;
  }
}

function rgCleanupDialog() {
  const b = rg.br, p = rgBrParams(), old = rgRuleFor(), at = rg.cleanup?.at || '03:00', defProt = rg.cleanup?.defaultProtect || '^(latest|stable|main|master|prod|production)$';
  const st = { plan: null, onlyDel: true, busy: false };
  const isPat = !!old?.repo.includes('*'), patDef = isPat ? old.repo : (b.repo.includes('/') ? b.repo.replace(/\/[^/]+$/, '/*') : '*');
  const v0 = old || { keepLast: 10, olderThanDays: 0, match: '', protect: defProt, protectInUse: true, enabled: false };
  openModal(`<div class="m-head"><h3>Dọn tag cũ của ${esc(b.repo)}</h3><button class="icon-btn sm" data-x aria-label="Đóng">${RG_IC.x}</button></div>
    <div class="m-body rg-form rg-clean">
      <div class="rg-fl"><span>Áp dụng cho</span><div class="rg-2col">
        <label class="rg-opt"><input type="radio" name="rcScope" value="one" ${isPat ? '' : 'checked'}><span><b>Repo này</b><small class="mono">${esc(b.repo)}</small></span></label>
        <label class="rg-opt"><input type="radio" name="rcScope" value="pat" ${isPat ? 'checked' : ''}><span><b>Mọi repo khớp mẫu</b>
          <input class="fk-in mono rg-patin" id="rcPat" value="${esc(patDef)}" spellcheck="false" autocomplete="off" title="* = mọi ký tự, kể cả /. Ví dụ camdo/prod/* hoặc *"></span></label></div></div>
      <div class="rg-2col">
        <label class="rg-fl"><span>Giữ lại</span><span class="rg-num"><input class="fk-in" type="number" min="1" id="rcKeep" value="${v0.keepLast}"><small>image mới nhất (theo ngày build)</small></span></label>
        <label class="rg-fl"><span>Chỉ xoá image cũ hơn</span><span class="rg-num"><input class="fk-in" type="number" min="0" id="rcDays" value="${v0.olderThanDays}"><small>ngày (0 = không xét tuổi)</small></span></label>
      </div>
      <label class="rg-fl"><span>Chỉ dọn tag khớp mẫu</span><input class="fk-in mono" id="rcMatch" value="${esc(v0.match || '')}" placeholder="trống: xét mọi tag (regex)" spellcheck="false" autocomplete="off">
        <span class="rg-presets">${RG_PRESETS.map(([l, re], i) => `<button type="button" class="rg-chip" data-preset="${i}">${esc(l)}</button>`).join('')}</span></label>
      <label class="rg-fl"><span>Không bao giờ xoá tag khớp</span><input class="fk-in mono" id="rcProt" value="${esc(v0.protect || defProt)}" spellcheck="false" autocomplete="off"></label>
      <label class="rg-ckl"><input type="checkbox" id="rcInUse" ${v0.protectInUse ? 'checked' : ''}><span>Không xoá tag các Pod trong cụm đang chạy <small>(đối chiếu image của mọi Pod)</small></span></label>
      <p class="muted rg-note">Luôn giữ: tag không đọc được ngày build. ${rgIsHub() ? 'Docker Hub xoá theo từng tag.' : 'Registry này xoá theo image: một image chỉ bị xoá khi mọi tag của nó đều nằm trong diện xoá.'}</p>
      <div id="rcOut"></div>
      <div class="rg-auto">
        <label class="rg-ckl"><input type="checkbox" id="rcAuto" ${v0.enabled ? 'checked' : ''}><span><b>Tự chạy mỗi ngày lúc ${esc(at)}</b> theo quy tắc này <small>(máy chạy Kubemap phải đang chạy)</small></span></label>
        ${old?.lastRun ? `<small class="muted">Lần chạy cuối ${esc(rgDate(old.lastRun))}: ${esc(old.lastResult || '')}</small>` : ''}
        <span class="spacer"></span>
        ${old ? `<button class="linkbtn danger" data-rcdel>Xoá quy tắc</button>` : ''}
        <button class="btn sm" data-rcsave>${old ? 'Lưu thay đổi' : 'Lưu quy tắc'}</button>
      </div>
    </div>
    <div class="m-foot"><button class="btn" data-x>Đóng</button><button class="btn" data-rcprev>Xem trước</button><button class="btn danger" data-rcrun disabled>Xoá theo quy tắc</button></div>`, box => {
    const $b = q => box.querySelector(q);
    const scopeRepo = () => box.querySelector('[name=rcScope]:checked').value === 'pat' ? $b('#rcPat').value.trim() : b.repo;
    const rule = () => ({ ...p, repo: scopeRepo(), keepLast: +$b('#rcKeep').value, olderThanDays: +$b('#rcDays').value || 0, match: $b('#rcMatch').value.trim(),
      protect: $b('#rcProt').value.trim(), protectInUse: $b('#rcInUse').checked, enabled: $b('#rcAuto').checked });
    const invalidate = () => { st.plan = null; $b('[data-rcrun]').disabled = true; $b('[data-rcrun]').textContent = 'Xoá theo quy tắc'; if (!st.busy) $b('#rcOut').innerHTML = ''; };
    box.querySelectorAll('#rcKeep, #rcDays, #rcMatch, #rcProt, #rcInUse, #rcPat, [name=rcScope]').forEach(x => { x.addEventListener('input', invalidate); x.addEventListener('change', invalidate); });
    $b('#rcPat').addEventListener('focus', () => { box.querySelector('[name=rcScope][value=pat]').checked = true; invalidate(); });
    const progress = v => { $b('#rcOut').innerHTML = `<div class="rg-jobw in"><div class="rg-jh"><span class="rg-js running">Đang xét</span><span class="muted">${v.blobsDone}/${v.blobsTotal || '?'} tag</span></div>
      <div class="rg-bar2"><i style="width:${v.blobsTotal ? Math.round(v.blobsDone * 100 / v.blobsTotal) : 5}%"></i></div><div class="rg-jc">${esc(v.current || '')}</div></div>`; };
    const showPlan = () => {
      const pl = st.plan, rows = pl.rows.filter(r => !st.onlyDel || r.delete), multi = (pl.repos || []).length > 1 || rule().repo.includes('*');
      $b('#rcOut').innerHTML = `<div class="rg-plan">
        <div class="rg-plan-h"><b class="${pl.deleteTags ? 'del' : ''}">Sẽ xoá ${pl.deleteTags} tag (${pl.deleteImages} image)</b><span class="muted">· giữ ${pl.keepTags} tag</span><span class="spacer"></span>
          <label class="rg-ckl sm"><input type="checkbox" id="rcOnly" ${st.onlyDel ? 'checked' : ''}><span>chỉ hiện tag bị xoá</span></label></div>
        ${multi ? `<div class="muted rg-planrepos">${pl.repos.length} repo: ${esc(pl.repos.slice(0, 12).join(', '))}${pl.repos.length > 12 ? '…' : ''}</div>` : ''}
        <div class="rg-plan-t"><table class="gv-t dense sx-t"><thead><tr>${multi ? '<th><span>Repo</span></th>' : ''}<th><span>Tag</span></th><th><span>Ngày build</span></th><th><span>Kết quả</span></th><th><span>Lý do</span></th></tr></thead>
          <tbody>${rows.map(r => `<tr>${multi ? `<td class="txt mono">${esc(r.repo)}</td>` : ''}<td class="nm"><span class="rg-tg">${esc(r.tag)}</span></td><td class="txt">${r.created ? esc(rgDate(r.created)) : '—'}</td>
            <td><span class="rg-res ${r.delete ? 'del' : 'keep'}">${r.delete ? 'Xoá' : 'Giữ'}</span></td><td class="txt muted">${esc(r.reason)}</td></tr>`).join('')
            || `<tr><td colspan="5" class="muted rg-pad">${pl.deleteTags ? '' : 'Không có tag nào cần xoá theo quy tắc này.'}</td></tr>`}</tbody></table></div>
        ${pl.deleteTags ? `<label class="rg-fl rg-gate"><span>Gõ <code>${pl.deleteTags}</code> để bật nút xoá</span><input class="fk-in" id="rcGate" autocomplete="off"></label>` : ''}</div>`;
      $b('#rcOnly')?.addEventListener('change', e => { st.onlyDel = e.target.checked; showPlan(); });
      $b('#rcGate')?.addEventListener('input', e => { $b('[data-rcrun]').disabled = e.target.value.trim() !== String(pl.deleteTags); });
      $b('[data-rcrun]').textContent = pl.deleteTags ? `Xoá ${pl.deleteTags} tag` : 'Xoá theo quy tắc';
    };
    const preview = async () => {
      if (st.busy) return;
      st.busy = true; $b('[data-rcprev]').disabled = true;
      try {
        const { job } = await api('POST', 'registry/cleanup', { ...rule(), dryRun: true });
        const v = await rgPoll(job, x => { if (x.status === 'running') progress(x); });
        if (!v || v.status !== 'done') throw new Error(v?.message || 'Mất kết nối');
        st.plan = v.result; showPlan();
      } catch (e) { $b('#rcOut').innerHTML = `<div class="rg-err">${RG_IC.warn}<span>${esc(e.message)}</span></div>`; }
      finally { st.busy = false; $b('[data-rcprev]').disabled = false; }
    };
    const runNow = async () => {
      if (!st.plan || st.busy) return;
      st.busy = true; $b('[data-rcrun]').disabled = true; $b('[data-rcprev]').disabled = true;
      try {
        // the server plans again just before deleting: tags may have changed since the preview
        const { job } = await api('POST', 'registry/cleanup', { ...rule(), dryRun: false });
        const v = await rgPoll(job, x => { if (x.status === 'running') progress(x); });
        if (!v || v.status !== 'done') throw new Error(v?.message || 'Mất kết nối');
        toast(v.message); closeModal(true); rgOpenRepo(b.repo); rgLoadRules();
      } catch (e) { toast(e.message, 'err'); st.busy = false; $b('[data-rcprev]').disabled = false; }
    };
    box.addEventListener('click', async e => {
      if (e.target.closest('[data-x]')) { closeModal(false); return; }
      const pr = e.target.closest('[data-preset]');
      if (pr) { $b('#rcMatch').value = RG_PRESETS[+pr.dataset.preset][1]; invalidate(); return; }
      if (e.target.closest('[data-rcprev]')) { preview(); return; }
      if (e.target.closest('[data-rcrun]')) { runNow(); return; }
      if (e.target.closest('[data-rcsave]')) {
        try { const r = await api('POST', 'registry/cleanup-rules', rule()); toast(r.message); await rgLoadRules(); closeModal(true); } catch (x) { toast(x.message, 'err'); }
        return;
      }
      if (e.target.closest('[data-rcdel]')) {
        try { const r = await api('POST', 'registry/cleanup-rules/delete', { id: old.id }); toast(r.message); await rgLoadRules(); closeModal(true); } catch (x) { toast(x.message, 'err'); }
      }
    });
  }, { icon: RG_IC.broom.replace(/^<svg[^>]*>|<\/svg>$/g, '') });
}

/* every saved rule: on / off, run now, delete */
function rgRulesDialog() {
  const list = () => (rg.cleanup?.rules || []).map(r => `<tr>
      <td class="nm"><b class="mono">${esc(r.repo)}</b><div class="muted">${esc(rgHost(r.server))}${r.secret ? ' · ' + esc(r.namespace + '/' + r.secret) : ''}</div></td>
      <td class="txt">giữ ${r.keepLast}${r.olderThanDays ? ', cũ hơn ' + r.olderThanDays + ' ngày' : ''}${r.match ? `<div class="mono muted">${esc(r.match)}</div>` : ''}</td>
      <td class="txt">${r.lastRun ? esc(rgDate(r.lastRun)) + `<div class="muted">${esc(r.lastResult || '')}</div>` : '<span class="muted">chưa chạy</span>'}</td>
      <td><label class="rg-ckl sm"><input type="checkbox" data-rron="${esc(r.id)}" ${r.enabled ? 'checked' : ''}><span>${r.enabled ? 'bật' : 'tắt'}</span></label></td>
      <td class="rg-acts"><button class="linkbtn danger" data-rrdel="${esc(r.id)}">Xoá</button></td></tr>`).join('');
  openModal(`<div class="m-head"><h3>Dọn tag tự động</h3><button class="icon-btn sm" data-x aria-label="Đóng">${RG_IC.x}</button></div>
    <div class="m-body rg-form"><p class="muted">Chạy mỗi ngày lúc <b>${esc(rg.cleanup?.at || '03:00')}</b> trên máy chạy Kubemap, lần lượt từng quy tắc đang bật. Mỗi lần chạy được ghi vào lịch sử thao tác. Sửa quy tắc: mở repo rồi bấm <b>Dọn tag</b>.</p>
      <div class="rg-plan-t"><table class="gv-t dense sx-t"><thead><tr><th><span>Repo</span></th><th><span>Quy tắc</span></th><th><span>Lần chạy cuối</span></th><th><span>Tự chạy</span></th><th></th></tr></thead><tbody id="rrBody">${list()}</tbody></table></div></div>
    <div class="m-foot"><button class="btn primary" data-x>Đóng</button></div>`, box => {
    const redraw = () => { box.querySelector('#rrBody').innerHTML = list(); };
    box.addEventListener('change', async e => {
      const on = e.target.closest('[data-rron]'); if (!on) return;
      const r = rg.cleanup.rules.find(x => x.id === on.dataset.rron);
      try { await api('POST', 'registry/cleanup-rules', { ...r, enabled: on.checked }); await rgLoadRules(); redraw(); toast(on.checked ? 'Đã bật dọn tự động ' + r.repo : 'Đã tắt dọn tự động ' + r.repo); }
      catch (x) { toast(x.message, 'err'); on.checked = !on.checked; }
    });
    box.addEventListener('click', async e => {
      if (e.target.closest('[data-x]')) { closeModal(false); return; }
      const d = e.target.closest('[data-rrdel]');
      if (d) { try { await api('POST', 'registry/cleanup-rules/delete', { id: d.dataset.rrdel }); await rgLoadRules(); redraw(); toast('Đã xoá quy tắc'); if (!rg.cleanup.rules.length) closeModal(true); } catch (x) { toast(x.message, 'err'); } }
    });
  }, { icon: RG_IC.clock.replace(/^<svg[^>]*>|<\/svg>$/g, '') });
}

/* free disk space after deleting: registries only drop unreferenced layers on a garbage collect, which differs per software */
async function rgGcDialog() {
  let info;
  try { info = await rgGet('info', rgBrParams()); } catch (e) { toast(e.message, 'err'); return; }
  const cmd = (t, c) => `<div class="rg-cmd"><span>${t}</span><pre class="mono">${esc(c)}</pre><button class="icon-btn sm" data-rgcopy2="${esc(c)}" title="Sao chép" aria-label="Sao chép">${RG_IC.copy}</button></div>`;
  const step = (n, t) => `<li><span class="rg-stepn">${n}</span><div>${t}</div></li>`;
  const ui = `https://${info.host}`;
  const G = {
    distribution: () => {
      const pods = info.pods || [], cfg = '/etc/docker/registry/config.yml';
      const target = pods.length ? pods.map(x => { const [ns, pod, c] = x.split('/'); return `kubectl -n ${ns} exec ${pod} -c ${c} -- `; }) : ['docker exec <tên-container-registry> '];
      return `<p>Registry chuẩn (<code>registry:2</code> / distribution). Xoá tag chỉ gỡ manifest; layer vẫn nằm trên ổ cho tới khi chạy <code>garbage-collect</code> bên trong container registry.</p>
        ${pods.length ? `<p class="muted">Tìm thấy registry chạy trong cụm: ${pods.map(x => `<code>${esc(x)}</code>`).join(', ')}</p>` : '<p class="muted">Không thấy Pod registry trong cụm: chạy trong container (docker) hoặc máy chủ đang chạy registry.</p>'}
        <ol class="rg-steps">
          ${step(1, 'Nên tạm ngừng đẩy image trong lúc chạy: GC có thể xoá layer của lần đẩy đang dở.')}
          ${step(2, 'Chạy thử, chỉ liệt kê những gì sẽ bị xoá:' + cmd('Chạy thử (--dry-run)', target[0] + `registry garbage-collect --dry-run ${cfg}`))}
          ${step(3, 'Chạy thật:' + cmd('Thu hồi dung lượng', target[0] + `registry garbage-collect ${cfg}`))}
        </ol>
        <div class="rg-also">${RG_IC.warn}<div><b>Không thêm <code>--delete-untagged</code></b> nếu repo có image nhiều nền tảng (amd64 + arm64…): cờ này xoá cả manifest từng nền tảng
          (chúng không có tag riêng), làm hỏng image. Kubemap copy image nhiều nền tảng theo đúng kiểu này.</div></div>
        <p class="muted">Cần <code>REGISTRY_STORAGE_DELETE_ENABLED=true</code> thì mới xoá tag được. File cấu hình có thể ở chỗ khác nếu registry được cài tuỳ chỉnh.</p>`;
    },
    nexus: () => `<p>Nexus Repository ${esc(info.server.replace('Nexus/', ''))}. Xoá tag chỉ đánh dấu xoá mềm; phải chạy 2 task theo đúng thứ tự thì ổ đĩa mới được giải phóng.</p>
      <ol class="rg-steps">
        ${step(1, `Mở <a href="${esc(ui)}/#admin/system/tasks" target="_blank" rel="noopener">${esc(info.host)} → Administration → System → Tasks</a> (cần tài khoản admin Nexus) → <b>Create task</b>.`)}
        ${step(2, '<b>Docker - Delete unused manifests and images</b>: chọn repo Docker (hosted) chứa image → lưu → <b>Run</b>. Task này xoá manifest và layer không còn tag nào trỏ tới.')}
        ${step(3, '<b>Admin - Compact blob store</b>: chọn blob store của repo đó → lưu → <b>Run</b>. Chỉ bước này mới thật sự giải phóng ổ đĩa.')}
        ${step(4, 'Tuỳ chọn: <b>Docker - Delete incomplete uploads</b> dọn các lần đẩy bị đứt giữa chừng.')}
      </ol>
      <p class="muted">Nên đặt lịch cho cả 2 task (ví dụ hằng đêm, compact chạy sau), để việc dọn tag tự động của Kubemap thật sự giảm dung lượng.</p>`,
    harbor: () => `<p>Harbor. Xoá tag xong, chạy Garbage Collection (từ Harbor 2.1 GC chạy trong lúc registry vẫn hoạt động).</p>
      <ol class="rg-steps">
        ${step(1, `Mở <a href="${esc(ui)}/harbor/gc" target="_blank" rel="noopener">${esc(info.host)} → Administration → Clean Up → Garbage Collection</a> (cần quyền system admin).`)}
        ${step(2, 'Bấm <b>GC Now</b>, hoặc đặt lịch chạy. Chỉ bật <i>Allow garbage collection on untagged artifacts</i> nếu chắc không còn dùng image theo digest.')}
      </ol>
      ${cmd('Hoặc qua API', `curl -u admin -X POST "${ui}/api/v2.0/system/gc/schedule" -H 'Content-Type: application/json' -d '{"schedule":{"type":"Manual"},"parameters":{"delete_untagged":false}}'`)}
      <p class="muted">Harbor còn có Tag Retention theo project, tương tự quy tắc dọn tag của Kubemap.</p>`,
    gitlab: () => `<p>GitLab Container Registry.</p>
      <ol class="rg-steps">
        ${step(1, 'gitlab.com: GitLab tự dọn, không cần làm gì.')}
        ${step(2, 'GitLab tự cài (Omnibus): chạy trên máy chủ GitLab, registry tạm dừng trong lúc chạy:' + cmd('Thu hồi dung lượng', 'sudo gitlab-ctl registry-garbage-collect'))}
        ${step(3, 'Có thể đặt <b>Cleanup policy</b> cho từng project: Settings → Packages and registries.')}
      </ol>`,
    managed: name => `<p>${esc(name)} là dịch vụ có quản lý: dung lượng của image đã xoá được tự giải phóng, không cần chạy gì.</p>`,
  };
  const body = info.kind === 'distribution' ? G.distribution() : info.kind === 'nexus' ? G.nexus() : info.kind === 'harbor' ? G.harbor() : info.kind === 'gitlab' ? G.gitlab()
    : info.kind === 'dockerhub' ? G.managed('Docker Hub') : info.kind === 'ghcr' ? G.managed('GitHub Container Registry')
    : info.kind === 'quay' ? G.managed('Quay.io')
    : info.kind === 'ecr' ? G.managed('Amazon ECR') + '<p class="muted">ECR có Lifecycle policy để tự xoá image cũ.</p>'
    : info.kind === 'acr' ? '<p>Azure Container Registry tự giải phóng dung lượng khi xoá manifest. Lưu ý: xoá tag (untag) không xoá manifest; dùng <code>az acr manifest delete</code> hoặc ACR Tasks <code>acr purge</code>.</p>'
    : info.kind === 'gcp' ? G.managed('Google Artifact Registry') + '<p class="muted">Có Cleanup policy theo repository.</p>'
    : `<p>Không nhận ra phần mềm registry (${esc(info.server || 'không có header Server')}). Xem tài liệu của registry về <i>garbage collection</i>.</p>`;
  const label = { distribution: 'registry:2', nexus: 'Nexus', harbor: 'Harbor', gitlab: 'GitLab', dockerhub: 'Docker Hub', ghcr: 'GHCR', quay: 'Quay.io', ecr: 'ECR', acr: 'ACR', gcp: 'Artifact Registry' }[info.kind] || 'không rõ';
  openModal(`<div class="m-head"><h3>Thu hồi dung lượng · ${esc(info.address || info.host)}</h3><button class="icon-btn sm" data-x aria-label="Đóng">${RG_IC.x}</button></div>
    <div class="m-body rg-form rg-gc"><div class="rg-dest">${RG_IC.reg}<span>Nhận ra: <b>${esc(label)}</b>${info.server ? ` <span class="muted mono">(${esc(info.server)})</span>` : ''}</span></div>${body}</div>
    <div class="m-foot"><button class="btn primary" data-x>Đóng</button></div>`, box => {
    box.addEventListener('click', async e => {
      if (e.target.closest('[data-x]')) closeModal(false);
      const c = e.target.closest('[data-rgcopy2]');
      if (c) { try { await navigator.clipboard.writeText(c.dataset.rgcopy2); toast('Đã sao chép'); } catch { toast('Không sao chép được', 'err'); } }
    });
  }, { icon: RG_IC.disk.replace(/^<svg[^>]*>|<\/svg>$/g, '') });
}

async function rgDeleteTag(tag) { return rgDeleteTags([tag]); }

/* delete tags: on registries that delete by digest, first ask which other tags share those digests and list them */
async function rgDeleteTags(list) {
  const b = rg.br, p = rgBrParams(), hub = rgIsHub();
  let plan = { alsoDeleted: [], checked: 0, total: 0, perTag: true };
  if (!hub) {
    toast('Đang kiểm tra các tag cùng digest…');
    try { plan = await api('POST', 'registry/delete-plan', { ...p, repo: b.repo, tags: list }); }
    catch (e) { toast(e.message, 'err'); return; }
  }
  const also = plan.alsoDeleted || [], n = list.length + also.length;
  const chips = xs => `<div class="rg-tglist">${xs.slice(0, 60).map(t => `<span class="rg-tg">${esc(t)}</span>`).join('')}${xs.length > 60 ? `<span class="muted">… và ${xs.length - 60} tag nữa</span>` : ''}</div>`;
  const body = `<p>Xoá ${list.length} tag khỏi <b>${esc(hub ? 'Docker Hub' : rgHost(p.server))}</b> / <code>${esc(b.repo)}</code>:</p>${chips(list)}
    ${also.length ? `<div class="rg-also">${RG_IC.warn}<div><b>Sẽ mất theo ${also.length} tag khác</b> vì trỏ cùng image (cùng digest), registry này xoá theo digest:${chips(also)}
      <small>Muốn giữ chúng thì đừng xoá: tag chỉ là tên, xoá một tên là xoá image dưới mọi tên.</small></div></div>` : ''}
    ${!hub && plan.checked < plan.total ? `<p class="muted">Chỉ kiểm tra ${plan.checked}/${plan.total} tag: có thể còn tag khác cùng digest.</p>` : ''}
    <p class="muted">Pod đang chạy không bị ảnh hưởng, nhưng không kéo lại được các tag này.${hub ? '' : ' Dung lượng chỉ được thu hồi khi registry chạy garbage collect.'}</p>`;
  const gate = n > 1 ? String(n) : list[0];
  const r = await confirmAction({ title: n > 1 ? `Xoá ${n} tag của ${b.repo}?` : `Xoá ${b.repo}:${list[0]}?`, ns: '', danger: true,
    confirmLabel: `Xoá ${n} tag`, requireText: gate, body: body + (n > 1 ? `<p class="muted">Gõ số tag (${n}) để xác nhận.</p>` : '') });
  if (!r) return;
  try {
    const x = list.length === 1 ? await api('POST', 'registry/delete-tag', { ...p, repo: b.repo, tag: list[0] })
      : await api('POST', 'registry/delete-tags', { ...p, repo: b.repo, tags: list });
    toast(x.message); b.sel = new Set(); rgOpenRepo(b.repo);
  } catch (e) { toast(e.message, 'err'); }
}
function rgDeploy(image) {
  if (typeof openCreate !== 'function') return;
  const p = rgBrParams(), name = (image.split('/').pop().split(':')[0] || 'app').replace(/[^a-z0-9-]/g, '-').slice(0, 50);
  const ns = isAll() ? 'default' : currentNs();
  const pull = p.secret && p.namespace === ns ? `\n      imagePullSecrets:\n        - name: ${p.secret}` : '';
  const warn = p.secret && p.namespace !== ns ? `# Lưu ý: Secret ${p.secret} nằm ở namespace ${p.namespace}; namespace của Deployment cần một Secret docker-registry riêng.\n` : '';
  openCreate({ key: 'Deployment', title: 'Tạo Deployment từ ' + image, yaml: `${warn}apiVersion: apps/v1
kind: Deployment
metadata:
  name: ${name}
  namespace: ${ns}
spec:
  replicas: 1
  selector:
    matchLabels:
      app: ${name}
  template:
    metadata:
      labels:
        app: ${name}
    spec:${pull}
      containers:
        - name: ${name}
          image: ${image}
` });
}

/* ------------------------------------------------------------ images in use */
function rgImagesHtml(all) {
  const d = rg.data.images;
  if (!d) return rgEmpty('Đang tải…');
  if (d.error) return rgEmpty('Không tải được: ' + esc(d.error));
  const regs = new Set(all.map(i => i.registry)), latest = all.filter(i => i.latest).length, bad = all.filter(i => i.errors.length).length;
  const f = rg.imgFilter;
  const rows = all.filter(i => (f === 'all' || (f === 'latest' && i.latest) || (f === 'error' && i.errors.length) || (f.startsWith('r:') && i.registry === f.slice(2)))
    && rgQ(i.image, i.namespaces, i.pods)).sort((a, b) => (b.errors.length - a.errors.length) || rgColl.compare(a.image, b.image));
  const kpi = (k, v, l, c) => `<button class="rg-kpi ${f === k ? 'on' : ''}" data-rgf="${k}" style="--c:${c}"><b>${v}</b><span>${l}</span></button>`;
  const regRow = [...regs].sort().map(r => `<button class="rg-chip ${f === 'r:' + r ? 'on' : ''}" data-rgf="r:${esc(r)}">${esc(r)}<span class="hn">${all.filter(i => i.registry === r).length}</span></button>`).join('');
  const body = rows.map(i => {
    const tag = i.digest ? `<span class="rg-tg" title="${esc(i.digest)}">@${esc(i.digest.replace('sha256:', '').slice(0, 10))}</span>` : `<span class="rg-tg ${i.latest ? 'warn' : ''}">${esc(i.tag || 'latest')}</span>${i.tag ? '' : ' <span class="muted">(không ghi)</span>'}`;
    const pods = i.pods.filter(p => rgNsOk(p.split('/')[0]));
    const err = i.errors.length ? `<div class="rg-ierr">${RG_IC.warn}<span><b>${esc(i.errors[0].reason)}</b> · ${esc(i.errors[0].pod)}${i.errors[0].message ? ': ' + esc(i.errors[0].message) : ''}</span></div>` : '';
    return `<tr class="${i.errors.length ? 'h-error' : i.latest ? 'h-warn' : ''}">
      <td class="nm rg-img"><div class="nmw"><span class="ki" style="--c:#0ea5e9">${RG_IC.box}</span><div class="nmt"><span class="t mono" title="${esc(i.image)}">${esc(i.repository.replace(/^library\//, ''))}</span>${err}</div></div></td>
      <td class="txt"><span class="cv">${esc(i.registry)}</span></td><td class="txt">${tag}</td>
      <td class="txt" title="${esc(pods.join('\n'))}"><span class="cv">${pods.length} pod</span> <span class="muted">· ${esc(i.namespaces.filter(rgNsOk).join(', '))}</span></td>
      <td class="txt"><span class="cv">${esc(i.pullPolicy.join(', ') || '—')}</span></td>
      <td class="rg-acts"><button class="icon-btn sm" data-rgcopy="${esc(i.image)}" title="Sao chép ${esc(i.image)}" aria-label="Sao chép">${RG_IC.copy}</button>
        <button class="icon-btn sm" data-rgpods="${esc(i.image)}" title="Xem các pod dùng image này trong bảng" aria-label="Xem pod">${RG_IC.run}</button></td></tr>`;
  }).join('');
  return `<div class="rg-kpis">${kpi('all', all.length, 'image', 'var(--accent)')}${kpi('error', bad, 'kéo lỗi', 'var(--error)')}${kpi('latest', latest, 'dùng :latest', 'var(--warn)')}
      <div class="rg-kpi static" style="--c:#0ea5e9"><b>${regs.size}</b><span>registry</span></div></div>
    <section class="sx-tcard rg-card"><div class="sx-tbar">${rgSearch('rgQ', 'Tìm image, namespace, pod…')}<div class="rg-chips">${regRow}</div><span class="gv-count">${rows.length} image</span></div>
    ${rows.length ? `<div class="sx-twrap"><table class="gv-t dense sx-t rg-t rg-it"><colgroup><col><col class="w-reg"><col class="w-tag"><col class="w-use"><col class="w-pol"><col class="w-act2"></colgroup><thead><tr><th><span>Image</span></th><th><span>Registry</span></th><th><span>Tag</span></th>
      <th><span>Dùng bởi</span></th><th><span>Pull policy</span></th><th aria-label="Thao tác"></th></tr></thead><tbody>${body}</tbody></table></div>`
      : rgEmpty(all.length ? 'Không có image nào khớp bộ lọc. <button class="linkbtn" data-rgf="all">Xoá lọc</button>' : 'Không có Pod nào' + (isAll() ? '' : ' trong namespace này') + '.')}</section>`;
}

/* ------------------------------------------------------------ k3s mirrors */
/* where each kind of node keeps its registry mirrors / logins, an example, and how to apply it */
const RG_REGS_YAML = `mirrors:
  docker.io:
    endpoint:
      - "https://mirror.example.com"
  registry.local:5000:
    endpoint:
      - "http://registry.local:5000"
configs:
  "registry.example.com":
    auth:
      username: user
      password: token
    tls:
      insecure_skip_verify: false`;
const RG_GUIDES = {
  k3s: { title: 'k3s', sub: 'containerd do k3s quản lý', file: '/etc/rancher/k3s/registries.yaml', ex: RG_REGS_YAML,
    note: '<code>mirrors</code>: kéo qua mirror · <code>configs</code>: đăng nhập / TLS cho mọi Pod trên node (không cần imagePullSecrets). k3s chỉ đọc file lúc khởi động.',
    cmds: [['Mở để sửa', 'sudo ${EDITOR:-nano} /etc/rancher/k3s/registries.yaml'],
      ['Áp dụng (Pod đang chạy không bị dừng)', 'sudo systemctl restart k3s        # node agent: sudo systemctl restart k3s-agent'],
      ['Kiểm tra cấu hình containerd sinh ra', 'sudo ls /var/lib/rancher/k3s/agent/etc/containerd/certs.d/']] },
  rke2: { title: 'RKE2', sub: 'containerd do RKE2 quản lý', file: '/etc/rancher/rke2/registries.yaml', ex: RG_REGS_YAML,
    note: 'Cùng định dạng với k3s: <code>mirrors</code> và <code>configs</code> (đăng nhập / TLS). RKE2 chỉ đọc file lúc khởi động.',
    cmds: [['Mở để sửa', 'sudo ${EDITOR:-nano} /etc/rancher/rke2/registries.yaml'],
      ['Áp dụng', 'sudo systemctl restart rke2-server   # node agent: sudo systemctl restart rke2-agent'],
      ['Kiểm tra', 'sudo ls /var/lib/rancher/rke2/agent/etc/containerd/certs.d/']] },
  containerd: { title: 'kubeadm · containerd', sub: 'thư mục hosts.toml của containerd', file: '/etc/containerd/certs.d/docker.io/hosts.toml',
    ex: `# /etc/containerd/certs.d/docker.io/hosts.toml  (mỗi registry một thư mục, tên = host của registry)
server = "https://registry-1.docker.io"

[host."https://mirror.example.com"]
  capabilities = ["pull", "resolve"]

# registry nội bộ chạy http / cert tự ký: /etc/containerd/certs.d/registry.local:5000/hosts.toml
# server = "http://registry.local:5000"
# [host."http://registry.local:5000"]
#   capabilities = ["pull", "resolve", "push"]
#   skip_verify = true`,
    note: 'containerd chỉ đọc thư mục này khi <code>/etc/containerd/config.toml</code> có <code>config_path</code> (bước 1, làm một lần). Sau đó thêm / sửa <code>hosts.toml</code> có hiệu lực ngay, không cần restart. Đăng nhập registry private: dùng imagePullSecrets (tab đầu), hosts.toml không chứa mật khẩu.',
    cmds: [['1a. Xem containerd đã có config_path chưa', 'containerd --version; sudo grep -n -B2 config_path /etc/containerd/config.toml'],
      ['1b. Có dòng config_path rỗng (file sinh bằng containerd config default): điền đường dẫn, rồi restart', `sudo cp /etc/containerd/config.toml /etc/containerd/config.toml.bak
sudo sed -i "s#config_path = ''#config_path = '/etc/containerd/certs.d'#" /etc/containerd/config.toml
sudo sed -i 's#config_path = ""#config_path = "/etc/containerd/certs.d"#' /etc/containerd/config.toml
sudo systemctl restart containerd && systemctl is-active containerd`],
      ['1c. Không có dòng nào: thêm mục này vào config.toml (containerd 2.x; bản 1.x dùng plugins."io.containerd.grpc.v1.cri".registry). Không thêm nếu mục đã tồn tại: trùng mục làm containerd không khởi động được', `[plugins."io.containerd.cri.v1.images".registry]
  config_path = "/etc/containerd/certs.d"`],
      ['2. Tạo cấu hình mirror cho một registry', 'sudo mkdir -p /etc/containerd/certs.d/docker.io && sudo ${EDITOR:-nano} /etc/containerd/certs.d/docker.io/hosts.toml'],
      ['Kiểm tra: kéo thử qua mirror', 'sudo crictl pull docker.io/library/busybox:latest']] },
  'cri-o': { title: 'kubeadm · CRI-O', sub: 'containers-registries.conf', file: '/etc/containers/registries.conf.d/mirror.conf',
    ex: `[[registry]]
prefix = "docker.io"
location = "docker.io"

[[registry.mirror]]
location = "mirror.example.com"

# registry nội bộ http / cert tự ký
[[registry]]
location = "registry.local:5000"
insecure = true`,
    note: 'Thêm file vào <code>/etc/containers/registries.conf.d/</code> thay vì sửa file chính. Đăng nhập registry private: imagePullSecrets, hoặc <code>/var/lib/kubelet/config.json</code> cho cả node.',
    cmds: [['Tạo file', 'sudo ${EDITOR:-nano} /etc/containers/registries.conf.d/mirror.conf'],
      ['Áp dụng (CRI-O đọc lại cấu hình registry khi nhận SIGHUP)', 'sudo systemctl reload crio'],
      ['Kiểm tra', 'sudo crictl pull docker.io/library/busybox:latest']] },
  docker: { title: 'kubeadm · Docker (cri-dockerd)', sub: 'daemon.json của Docker', file: '/etc/docker/daemon.json',
    ex: `{
  "registry-mirrors": ["https://mirror.example.com"],
  "insecure-registries": ["registry.local:5000"]
}`,
    note: '<code>registry-mirrors</code> của Docker chỉ áp cho Docker Hub. Restart Docker sẽ <b>dừng mọi container trên node</b> nếu chưa bật <code>"live-restore": true</code>: nên drain node trước.',
    cmds: [['Mở để sửa', 'sudo ${EDITOR:-nano} /etc/docker/daemon.json'],
      ['Drain node trước (thay tên node)', 'kubectl drain <node> --ignore-daemonsets --delete-emptydir-data'],
      ['Áp dụng rồi mở lại node', 'sudo systemctl restart docker && kubectl uncordon <node>']] },
};
const rgGuideKey = n => n.distro === 'k3s' || n.distro === 'rke2' ? n.distro : n.runtime === 'cri-o' ? 'cri-o' : n.runtime === 'docker' ? 'docker' : n.runtime === 'containerd' ? 'containerd' : 'other';
function rgMirrorsHtml() {
  const d = rg.data.mirrors;
  if (!d) return rgEmpty('Đang tải…');
  if (d.error && !d.nodes) return rgEmpty('Không tải được: ' + esc(d.error));
  const cmd = (t, c) => `<div class="rg-cmd"><span>${t}</span><pre class="mono">${esc(c)}</pre><button class="icon-btn sm" data-rgcopy="${esc(c)}" title="Sao chép" aria-label="Sao chép">${RG_IC.copy}</button></div>`;
  const DISTRO = { k3s: 'k3s', rke2: 'RKE2', kubeadm: 'kubeadm / khác' };
  const nodes = d.nodes || [];
  const nodeRows = nodes.map(n => `<tr><td class="nm"><div class="nmw"><span class="ki" style="--c:${kindInfo({ kind: 'Node' }).color}">${icon(iconKind({ kind: 'Node' }))}</span>
      <div class="nmt"><span class="t">${esc(n.name)}</span></div></div></td>
    <td class="txt"><span class="cv">${esc(n.roles.join(', ') || 'worker')}</span></td>
    <td class="txt"><span class="cv">${esc(DISTRO[n.distro] || n.distro)}</span></td>
    <td class="txt"><span class="cv mono">${esc(n.runtime || '?')} ${esc(n.runtimeVersion)}</span></td>
    <td class="txt mono"><span class="cv">${esc((RG_GUIDES[rgGuideKey(n)] || {}).file || '—')}</span></td>
    <td class="txt">${n.local ? '<span class="rg-here">máy chạy Kubemap</span>' : '<span class="dash">—</span>'}</td></tr>`).join('');
  const keys = [...new Set(nodes.map(rgGuideKey))];
  const guides = keys.map(k => {
    const g = RG_GUIDES[k], on = nodes.filter(n => rgGuideKey(n) === k).map(n => n.name);
    if (!g) return `<section class="sx-tcard rg-card rg-mir"><h4>Runtime chưa nhận ra</h4><p class="muted">Node ${esc(on.join(', '))}: xem tài liệu của container runtime đang dùng.</p></section>`;
    return `<section class="sx-tcard rg-card rg-mir">
      <div class="rg-gh"><b>${esc(g.title)}</b><span class="muted">${esc(g.sub)}</span><span class="spacer"></span><span class="rg-gon">${on.length} node: ${esc(on.slice(0, 6).join(', '))}${on.length > 6 ? '…' : ''}</span></div>
      <p class="rg-gnote">${g.note}</p>
      ${g.cmds.map(([t, c]) => cmd(t, c)).join('')}
      <div class="rg-file"><div class="rg-fh mono">Ví dụ · ${esc(g.file)}</div><pre class="mono">${esc(g.ex)}</pre>
        <button class="icon-btn sm rg-fcopy" data-rgcopy="${esc(g.ex)}" title="Sao chép" aria-label="Sao chép">${RG_IC.copy}</button></div>
    </section>`;
  }).join('');
  const local = nodes.some(n => n.local);
  const files = (d.files || []).map(f => `<div class="rg-file"><div class="rg-fh mono">${esc(f.path)}${f.configPath ? ` · <span class="rg-ok">${esc(f.configPath)}</span>` : f.path.endsWith('containerd/config.toml') && f.content != null ? ' · <span class="rg-warn">chưa có config_path: containerd không đọc certs.d</span>' : ''}</div>
      ${f.content != null ? `<pre class="mono">${esc(f.path.endsWith('containerd/config.toml') ? rgRegistryPart(f.content) : f.content)}</pre>` : `<div class="rg-pad muted">${esc(f.error || '')} · xem: <code>sudo cat ${esc(f.path)}</code></div>`}</div>`).join('');
  return `${rgMirrorWhat()}<section class="sx-tcard rg-card"><div class="sx-tbar"><b>Node trong cụm</b><span class="gv-count">${nodes.length} node · nhận ra từ <code>status.nodeInfo</code></span></div>
      <div class="sx-twrap"><table class="gv-t dense sx-t rg-t rg-nt"><colgroup><col><col class="w-role"><col class="w-dist"><col class="w-rt"><col><col class="w-here"></colgroup>
        <thead><tr><th><span>Node</span></th><th><span>Vai trò</span></th><th><span>Loại cụm</span></th><th><span>Runtime</span></th><th><span>File cấu hình mirror</span></th><th></th></tr></thead>
        <tbody>${nodeRows}</tbody></table></div></section>
    <section class="sx-tcard rg-card rg-mir"><div class="rg-gh"><b>File cấu hình trên máy chạy Kubemap</b>${d.host ? `<span class="muted mono">${esc(d.host)}</span>` : ''}</div>
      ${files || `<p class="muted">${local ? 'Không có file cấu hình registry nào: node kéo image thẳng từ registry gốc, không qua mirror.' : 'Kubemap không chạy trên node nào của cụm này nên không đọc được file của node. Xem / sửa trực tiếp trên từng node theo hướng dẫn bên dưới.'}</p>`}</section>
    ${guides}
    <p class="muted rg-foot">Mỗi node có file riêng: cụm nhiều node phải sửa trên từng node (hoặc qua Ansible / cloud-init). Mirror ở mức node áp cho mọi namespace; imagePullSecrets (tab đầu) thì theo namespace.</p>`;
}
/* "what is a mirror": a short explainer with the pull flow; folded state remembered */
function rgMirrorWhat() {
  const open = store.get('rg.whatFolded') !== '1';
  const box = (t, d, c = 'var(--border)') => `<div class="rgw-box" style="--c:${c}"><b>${t}</b><small>${d}</small></div>`;
  const arrow = l => `<div class="rgw-arrow"><span>${l}</span><svg viewBox="0 0 40 10" aria-hidden="true"><path d="M0 5h36M31 1l5 4-5 4"/></svg></div>`;
  return `<details class="sx-tcard rg-card rg-what" ${open ? 'open' : ''} data-rgwhat>
    <summary><span class="rgw-ic">${RG_IC.mirror}</span><b>Mirror registry là gì?</b><span class="muted">bấm để ${open ? 'thu gọn' : 'xem'}</span></summary>
    <div class="rgw-body">
      <p><b>Mirror</b> (bản sao) là một registry đứng giữa, giữ bản sao image của registry gốc (Docker Hub, ghcr.io, quay.io…). Khi node cần kéo image, container runtime hỏi <b>mirror trước</b>. Mirror có sẵn image thì trả luôn; chưa có thì mirror kéo từ registry gốc, lưu lại rồi trả về. Nếu mirror không phản hồi, node quay về kéo thẳng từ registry gốc.</p>
      <div class="rgw-flow">
        ${box('Pod', 'image: nginx:1.27<br>(tên image giữ nguyên)')}
        ${arrow('node kéo image')}
        ${box('Mirror', 'vd: nexus / harbor nội bộ<br>có sẵn → trả ngay', 'var(--btn-pri)')}
        ${arrow('chưa có / lỗi')}
        ${box('Registry gốc', 'docker.io, ghcr.io…<br>qua Internet')}
      </div>
      <div class="rgw-grid">
        <div><h5>Dùng để làm gì</h5><ul>
          <li><b>Kéo nhanh hơn</b>: image lấy từ mạng nội bộ, không qua Internet; nhiều node dùng chung một bản cache.</li>
          <li><b>Tránh giới hạn Docker Hub</b>: Docker Hub giới hạn số lượt kéo ẩn danh; mirror kéo một lần cho cả cụm.</li>
          <li><b>Chạy khi mất Internet / mạng kín</b> (air-gapped): mọi image lấy từ registry nội bộ.</li>
          <li><b>Kiểm soát</b>: chỉ cho node lấy image qua registry của công ty (quét lỗ hổng, lưu bản cố định).</li>
        </ul></div>
        <div><h5>Khác imagePullSecrets thế nào</h5><ul>
          <li><b>Mirror</b> cấu hình trên <b>từng node</b> (file của container runtime), áp cho mọi Pod, mọi namespace, không phải sửa YAML của Pod.</li>
          <li><b>imagePullSecrets</b> (tab đầu) là tài khoản đăng nhập, khai báo trong Kubernetes theo <b>namespace</b>, để kéo image private.</li>
          <li>Hai thứ dùng chung được: mirror để tăng tốc / cache, Secret để đăng nhập registry private.</li>
          <li>Kubernetes không có API cho mirror: phải sửa file trên node, nên Kubemap chỉ xem và đưa lệnh.</li>
        </ul></div>
      </div>
    </div></details>`;
}

/* containerd's config.toml is long: show only the registry sections */
function rgRegistryPart(c) {
  const out = []; let keep = false;
  for (const l of c.split('\n')) {
    if (/^\s*\[/.test(l)) keep = /registry/.test(l);
    if (keep || /config_path/.test(l)) out.push(l);
  }
  return out.length ? out.join('\n') : '(không có mục registry nào)';
}

/* ------------------------------------------------------------ view plumbing */
function setRegistry(open) {
  rg.open = open;
  if (open) closeOtherViews('registry');
  $('registry').hidden = !open;
  const u = new URL(location);
  if (open) u.searchParams.set('view', 'registry'); else if (u.searchParams.get('view') === 'registry') u.searchParams.delete('view');
  history.replaceState(null, '', u);
  clearInterval(rg.timer);
  if (open) { renderRegistry(); ['accounts', 'images', 'mirrors'].forEach(t => rgLoad(t)); rg.timer = setInterval(() => { rgLoad('accounts'); rgLoad('images'); }, 15000); }
  if (typeof renderGrid === 'function') renderGrid();
}
VIEWS.registry = setRegistry;
$('rgClose').onclick = () => backToDefault();

$('registry').addEventListener('click', async e => {
  const t = e.target.closest('[data-rgtab]');
  if (t) { rg.tab = t.dataset.rgtab; store.set('rg.tab', rg.tab); rg.q = ''; renderRegistry(); $('rgPage').scrollTop = 0; return; }
  const cp = e.target.closest('[data-rgcopy]');
  if (cp) { try { await navigator.clipboard.writeText(cp.dataset.rgcopy); toast('Đã sao chép'); } catch { toast('Không sao chép được', 'err'); } return; }
  if (e.target.closest('[data-rgadd]')) { rgAdd(); return; }
  const at = e.target.closest('[data-rgattach]');
  if (at) { const [ns, s] = at.dataset.rgattach.split('|'); rgAttach(ns, s); return; }
  const dt = e.target.closest('[data-rgdetach]');
  if (dt) { const [ns, sa, s] = dt.dataset.rgdetach.split('|'); rgDetach(ns, sa, s); return; }
  const br = e.target.closest('[data-rgbrowse]');
  if (br) { rg.br.acct = br.dataset.rgbrowse; store.set('rg.acct', rg.br.acct); rg.tab = 'browse'; store.set('rg.tab', 'browse'); rgConnect(); return; }
  if (e.target.closest('[data-rgpick]')) { rg.br.pick = !rg.br.pick; rg.br.pq = ''; renderRegistry(); if (rg.br.pick) ($('rgPq') || document.querySelector('.rg-aco.on'))?.focus(); return; }
  const ac = e.target.closest('[data-rgacct]');
  if (ac) {
    const b = rg.br, key = ac.dataset.rgacct, changed = key !== b.acct;
    b.pick = false; b.acct = key; store.set('rg.acct', key);
    if (changed) Object.assign(b, { repos: null, repo: null, tags: null, err: null });
    if (key) { if (changed || b.repos == null) rgConnect(); else renderRegistry(); }
    else { renderRegistry(); $('rgSrv')?.focus(); }
    return;
  }
  if (rg.br.pick && !e.target.closest('.rg-acw')) { rg.br.pick = false; renderRegistry(); }
  if (e.target.closest('[data-rgconnect]')) { const s = $('rgSrv'); if (s) rg.br.server = s.value; if (!rg.br.acct && !rg.br.server.trim()) { toast('Nhập địa chỉ registry', 'err'); return; } rgConnect(); return; }
  const ts = e.target.closest('th[data-rgsort]');
  if (ts) { const k = ts.dataset.rgsort, b = rg.br; b.sort = [k, b.sort[0] === k ? -b.sort[1] : (k === 'tag' ? 1 : -1)]; store.set('rg.tsort', JSON.stringify(b.sort)); renderRegistry(); return; }
  if (e.target.closest('[data-rgmore]')) { rgLoadDetails(); return; }
  const rp = e.target.closest('[data-rgrepo]');
  if (rp) { rgOpenRepo(rp.dataset.rgrepo); return; }
  const sc = e.target.closest('[data-rgsel]');
  if (sc) { const t = sc.dataset.rgsel; sc.checked ? rg.br.sel.add(t) : rg.br.sel.delete(t); renderRegistry(); return; }
  const sa = e.target.closest('[data-rgselall]');
  if (sa) { const tq = (rg.br.tq || '').toLowerCase(), vis = rg.br.tags.filter(t => !tq || t.toLowerCase().includes(tq));
    if (sa.checked) vis.forEach(t => rg.br.sel.add(t)); else vis.forEach(t => rg.br.sel.delete(t)); renderRegistry(); return; }
  if (e.target.closest('[data-rgselnone]')) { rg.br.sel = new Set(); renderRegistry(); return; }
  if (e.target.closest('[data-rgdelsel]')) { rgDeleteTags([...rg.br.sel]); return; }
  const rt = e.target.closest('[data-rgretag]');
  if (rt) { rgRetag(rt.dataset.rgretag); return; }
  if (e.target.closest('[data-rgdelrepo]')) { rgDeleteRepo(); return; }
  if (e.target.closest('[data-rgclean]')) { rgCleanupDialog(); return; }
  if (e.target.closest('[data-rgrules]')) { rgRulesDialog(); return; }
  if (e.target.closest('[data-rggc]')) { rgGcDialog(); return; }
  if (e.target.closest('[data-rgnewrepo]')) { rgNewRepo(); return; }
  if (e.target.closest('[data-rgpush]')) { rgPushDialog(); return; }
  const dl = e.target.closest('[data-rgdel]');
  if (dl) { rgDeleteTag(dl.dataset.rgdel); return; }
  const dp = e.target.closest('[data-rgdeploy]');
  if (dp) { rgDeploy(dp.dataset.rgdeploy); return; }
  const wh = e.target.closest('details[data-rgwhat] > summary');
  if (wh) { const d = wh.parentElement; setTimeout(() => { store.set('rg.whatFolded', d.open ? '0' : '1'); const m = wh.querySelector('.muted'); if (m) m.textContent = 'bấm để ' + (d.open ? 'thu gọn' : 'xem'); }); return; }
  const f = e.target.closest('[data-rgf]');
  if (f) { rg.imgFilter = rg.imgFilter === f.dataset.rgf && f.dataset.rgf !== 'all' ? 'all' : f.dataset.rgf; if (f.classList.contains('linkbtn')) rg.q = ''; renderRegistry(); return; }
  const pd = e.target.closest('[data-rgpods]');
  if (pd && typeof setGrid === 'function') { setGrid(true); gridKind('Pod'); const q = $('gvQ'); if (q) { q.value = pd.dataset.rgpods.split('/').pop().split(/[:@]/)[0]; q.dispatchEvent(new Event('input', { bubbles: true })); } return; }
  const o = e.target.closest('tr[data-open]');
  if (o && !e.target.closest('button, a, input, select')) openObject(o.dataset.open, o.dataset.kind, o.dataset.ns, o.dataset.name);
});
$('registry').addEventListener('input', e => {
  if (e.target.id === 'rgQ') { rg.q = e.target.value.trim(); renderRegistry(); }
  if (e.target.id === 'rgRq') { rg.br.rq = e.target.value.trim(); renderRegistry(); }
  if (e.target.id === 'rgSrv') rg.br.server = e.target.value;
  if (e.target.id === 'rgTq') { rg.br.tq = e.target.value; renderRegistry(); }
  if (e.target.id === 'rgPq') { rg.br.pq = e.target.value.trim(); renderRegistry(); }
});
$('registry').addEventListener('change', e => {
  if (e.target.id === 'rgAcct') { rg.br.acct = e.target.value; store.set('rg.acct', rg.br.acct); Object.assign(rg.br, { repos: null, repo: null, tags: null, err: null }); renderRegistry(); }
});
$('registry').addEventListener('submit', e => {
  if (!e.target.matches('[data-rggo]')) return;
  e.preventDefault();
  const s = $('rgSrv'); if (s) rg.br.server = s.value;
  if (!rg.br.acct && !rg.br.server.trim()) { toast('Nhập địa chỉ registry', 'err'); return; }
  if (rg.br.repos == null) rg.br.repos = [];
  rgOpenRepo($('rgRepoIn').value);
});
$('registry').addEventListener('keydown', e => {
  if (rg.br.pick && e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); rg.br.pick = false; renderRegistry(); document.querySelector('.rg-acb')?.focus(); return; }
  if (rg.br.pick && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) {
    const items = [...document.querySelectorAll('.rg-aco')], i = items.indexOf(document.activeElement);
    e.preventDefault(); items[(i + (e.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length]?.focus(); return;
  } if (e.key === 'Enter' && e.target.id === 'rgSrv') { rg.br.server = e.target.value; rgConnect(); } });
$('ns').addEventListener('change', () => { if (rg.open) renderRegistry(); });
if (new URLSearchParams(location.search).get('view') === 'registry') setRegistry(true);
