'use strict';
/*
 * kubectl console (menu "kubectl"): a terminal where each line is a kubectl command. The Kubemap server runs the real
 * kubectl in a pseudo-terminal against the cluster it is connected to (/api/kubectl/run WebSocket), so interactive
 * commands work as in a shell. The kubectl binary is managed here too: downloaded on first use, uploaded for
 * air-gapped machines, or another version picked (/api/kubectl/*).
 * Depends on app.js / actions.js / kubectl.js globals: $, esc, state, store, toast, VIEWS, closeOtherViews, backToDefault,
 * openModal, closeModal, confirmAction, kcLine, copyText, isProd; xterm (Terminal, FitAddon).
 */
const kx = { open: false, ws: null, out: [], queue: [], cur: null, hist: [], hi: -1, status: null, poll: null, pending: null,
  names: {}, wantMenu: false, comp: null, tabSeq: 0, cont: null, hint: null, xt: null, fit: null, buf: '', pos: 0, row: 0, idle: false, lastOut: '', draft: '' };
try { kx.hist = JSON.parse(store.get('kx.hist') || '[]'); } catch { kx.hist = []; }

const KX_VERBS = ['get', 'describe', 'logs', 'events', 'top', 'explain', 'api-resources', 'api-versions', 'version', 'cluster-info', 'wait',
  'auth can-i', 'auth whoami', 'rollout status', 'rollout history', 'rollout restart', 'rollout undo', 'rollout pause', 'rollout resume',
  'apply -f -', 'create', 'replace -f -', 'delete', 'patch', 'label', 'annotate', 'scale', 'autoscale', 'set image', 'expose', 'run',
  'cordon', 'uncordon', 'drain', 'taint', 'exec -it', 'diff -f -', 'certificate approve'];
const KX_TYPES = { po: 'Pod', pod: 'Pod', pods: 'Pod', svc: 'Service', service: 'Service', services: 'Service', deploy: 'Deployment',
  deployment: 'Deployment', deployments: 'Deployment', rs: 'ReplicaSet', replicaset: 'ReplicaSet', sts: 'StatefulSet', statefulset: 'StatefulSet',
  ds: 'DaemonSet', daemonset: 'DaemonSet', job: 'Job', jobs: 'Job', cj: 'CronJob', cronjob: 'CronJob', cm: 'ConfigMap', configmap: 'ConfigMap',
  secret: 'Secret', secrets: 'Secret', ing: 'Ingress', ingress: 'Ingress', pvc: 'PersistentVolumeClaim', pv: 'PersistentVolume', sa: 'ServiceAccount',
  ns: 'Namespace', namespace: 'Namespace', no: 'Node', node: 'Node', nodes: 'Node', hpa: 'HorizontalPodAutoscaler', pdb: 'PodDisruptionBudget',
  netpol: 'NetworkPolicy', sc: 'StorageClass', role: 'Role', rolebinding: 'RoleBinding', clusterrole: 'ClusterRole', clusterrolebinding: 'ClusterRoleBinding',
  crd: 'CustomResourceDefinition', ep: 'Endpoints', endpointslice: 'EndpointSlice', lease: 'Lease', quota: 'ResourceQuota', limits: 'LimitRange' };
const KX_TYPE_WORDS = ['pods', 'svc', 'deploy', 'rs', 'sts', 'ds', 'jobs', 'cj', 'cm', 'secret', 'ing', 'pvc', 'pv', 'sa', 'ns', 'nodes', 'hpa', 'pdb',
  'netpol', 'sc', 'role', 'rolebinding', 'clusterrole', 'clusterrolebinding', 'crd', 'endpointslice', 'events', 'lease', 'quota', 'all'];
const KX_FLAGS = ['-n', '-A', '-o', '-l', '-w', '--field-selector', '--sort-by', '--show-labels', '-c', '--tail=100', '--previous', '--since=1h',
  '--all-pods', '--prefix', '--timestamps', '-f', '--dry-run=server', '--replicas=', '--to-revision=', '--grace-period=0', '--force', '--selector',
  '--ignore-daemonsets', '--delete-emptydir-data', '--containers', '--sort-by=cpu', '--sort-by=memory', '--recursive', '--for=condition=Ready', '--timeout=60s'];
const KX_OUT = ['wide', 'yaml', 'json', 'name', 'jsonpath=', 'custom-columns='];
const KX_ICON = '<svg class="i" viewBox="0 0 24 24"><rect x="3" y="4" width="18" height="16" rx="2"/><path d="M7 9l3 3-3 3M12 15h5"/></svg>';

$('kubectl').innerHTML = `
  <div class="tl-bar">
    <div class="hm-title"><span class="hm-logo kx">${KX_ICON}</span>kubectl</div>
    <button class="kx-bin" id="kxBin" title="Phiên bản kubectl Kubemap đang dùng: bấm để đổi, tải hoặc upload">…</button>
    <span class="kx-ctx" id="kxCtx"></span>
    <div class="spacer"></div>
    <button class="btn sm danger" id="kxStop" hidden title="Dừng hẳn lệnh đang chạy (kill). Ctrl+C trong terminal gửi tín hiệu ngắt như bình thường">Dừng</button>
    <button class="btn sm" id="kxClear" title="Xoá màn hình (Ctrl+L)">Xoá màn hình</button>
    <button class="icon-btn sm" id="kxClose" title="Đóng" aria-label="Đóng kubectl"><svg class="i" viewBox="0 0 24 24"><path d="M6 6l12 12M18 6L6 18"/></svg></button>
  </div>
  <div class="kx-term" id="kxTerm"><div class="kx-menu" id="kxMenu" hidden></div></div>`;

/* ------------------------------------------------------------ status / binary */
async function kxLoadStatus(online = false) {
  try {
    const r = await fetch('/api/kubectl/status' + (online ? '?online=true' : ''));
    kx.status = await r.json();
    if (!r.ok) throw new Error(kx.status.error || r.statusText);
  } catch (e) { kx.status = { error: e.message }; }
  kxPaintBin();
  return kx.status;
}
function kxCompat(v, server) {
  const a = /v(\d+)\.(\d+)/.exec(v || ''), b = /v(\d+)\.(\d+)/.exec(server || '');
  if (!a || !b) return null;
  return Math.abs((+a[2]) - (+b[2])) <= 1 && a[1] === b[1];
}
function kxPaintBin() {
  const s = kx.status || {}, a = s.active, b = $('kxBin');
  const dl = (s.downloads || []).find(d => d.state === 'running');
  if (dl) b.innerHTML = `<span class="dot run"></span>Đang tải kubectl ${esc(dl.version)} · ${kxPct(dl)}`;
  else if (a) {
    const ok = kxCompat(a.version, s.server);
    b.innerHTML = `<span class="dot ${ok === false ? 'warn' : 'ok'}"></span>kubectl ${esc(a.version)}<small>${esc(kxSrc(a.source))}</small>`;
    b.title = `${a.path}${ok === false ? `\nLệch phiên bản với cluster (${s.server}): kubectl chỉ hỗ trợ chênh 1 bản minor` : ''}\nBấm để đổi, tải hoặc upload`;
  } else b.innerHTML = `<span class="dot warn"></span>Chưa có kubectl`;
  $('kxCtx').innerHTML = `cluster <b>${esc(state.graph?.context || kx.status?.context || '?')}</b>${s.server ? ` · ${esc(s.server)}` : ''}${s.admin === false ? ' · <span class="ro">chỉ đọc (viewer)</span>' : s.write === false ? ' · <span class="ro">chỉ đọc</span>' : ''}`;
  $('kxCtx').classList.toggle('prod', typeof isProd === 'function' && isProd());
}
const kxSrc = s => ({ download: 'tải về', upload: 'upload', system: 'có sẵn trên máy' }[s] || s || '');
const kxPct = d => d.total ? Math.round(100 * d.bytes / d.total) + '%' : ((d.bytes || 0) / 1048576).toFixed(1) + ' MiB';

/* a download in progress: refresh status every second until it ends; then run what was waiting for it */
function kxWatchDownload() {
  clearInterval(kx.poll);
  kx.poll = setInterval(async () => {
    const s = await kxLoadStatus();
    if (typeof kxRenderManage === 'function' && document.getElementById('kxMg')) kxRenderManage();
    const running = (s.downloads || []).some(d => d.state === 'running');
    if (running) { const d = (s.downloads || []).find(x => x.state === 'running'); if (kx.pending && d) kxW(`\r\x1b[K\x1b[2m  đang tải kubectl ${d.version}: ${kxPct(d)}\x1b[0m`); return; }
    clearInterval(kx.poll); kx.poll = null;
    const err = (s.downloads || []).find(d => d.state === 'error');
    if (kx.pending) {
      const p = kx.pending; kx.pending = null;
      kxW('\r\x1b[K');
      if (s.active && !err) kxSend(p.cmd, p.stdin);
      else { kxW(`\x1b[31mKhông tải được kubectl: ${err?.error || 'không rõ lỗi'}. Upload file kubectl ở nút phiên bản phía trên.\x1b[0m\r\n`); kxPrompt(); }
    } else if (err) toast(`Không tải được kubectl ${err.version}: ${err.error}`, 'err');
    else toast('Đã tải xong kubectl');
  }, 1000);
}

async function kxPost(path, body, raw) {
  const r = await fetch('/api/kubectl/' + path, { method: 'POST', headers: raw ? { 'X-K8s-Studio': '1', 'Content-Type': 'application/octet-stream' } : { 'X-K8s-Studio': '1', 'Content-Type': 'application/json' },
    body: raw || JSON.stringify(body) });
  const d = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(d.error || r.statusText);
  return d;
}

/* ------------------------------------------------------------ manage dialog */
function kxManage() {
  openModal(`<div class="m-head"><h3>Phiên bản kubectl</h3><button class="icon-btn sm" data-m="close" aria-label="Đóng"><svg class="i" viewBox="0 0 24 24"><path d="M6 6l12 12M18 6L6 18"/></svg></button></div>
    <div class="m-body kx-mg" id="kxMg"><div class="dp-loading"><div class="spinner"></div>Đang tải…</div></div>`, box => {
    box.classList.add('mid');
    box.addEventListener('click', async e => {
      if (e.target.closest('[data-m=close]')) { closeModal(false); return; }
      const b = e.target.closest('[data-kxa]'); if (!b) return;
      const v = b.dataset.v;
      try {
        if (b.dataset.kxa === 'use') { await kxPost('activate', { version: v }); toast(`Dùng kubectl ${v === 'system' ? 'có sẵn trên máy' : v}`); }
        if (b.dataset.kxa === 'rm') {
          const ok = await confirmAction({ title: `Xoá kubectl ${v}`, body: `<p>Xoá file kubectl ${esc(v)} khỏi máy chủ Kubemap. Có thể tải hoặc upload lại sau.</p>`, confirmLabel: 'Xoá', danger: true });
          if (!ok) { kxManage(); return; }
          await kxPost('remove', { version: v }); toast(`Đã xoá kubectl ${v}`);
          kxManage(); return;
        }
        if (b.dataset.kxa === 'dl') {
          const ver = (box.querySelector('#kxVer').value || '').trim();
          if (!ver) { box.querySelector('#kxVer').focus(); return; }
          await kxPost('download', { version: ver }); kxWatchDownload();
        }
        if (b.dataset.kxa === 'pick') { box.querySelector('#kxVer').value = v; return; }
        if (b.dataset.kxa === 'up') { box.querySelector('#kxFile').click(); return; }
        await kxLoadStatus(); kxRenderManage();
      } catch (err) { toast(err.message, 'err'); }
    });
    box.addEventListener('change', e => { if (e.target.id === 'kxFile' && e.target.files[0]) kxUpload(e.target.files[0]); });
  });
  kxLoadStatus(true).then(kxRenderManage);
}

function kxRenderManage() {
  const box = document.getElementById('kxMg'); if (!box) return;
  const s = kx.status || {};
  if (s.error) { box.innerHTML = `<p class="err">${esc(s.error)}</p>`; return; }
  const admin = s.admin !== false;
  const a = s.active, using = v => a && (v === 'system' ? a.source === 'system' : a.version === v && a.source !== 'system');
  const row = (v, src, path, key) => {
    const ok = kxCompat(v, s.server);
    return `<div class="kx-row ${using(key) ? 'on' : ''}"><div class="kx-rv"><b>${esc(v)}</b><small>${esc(kxSrc(src))}</small>${ok === false ? '<span class="pill warn" title="kubectl chỉ hỗ trợ chênh 1 bản minor so với API server">lệch phiên bản</span>' : ''}</div>
      <code class="kx-rp" title="${esc(path)}">${esc(path)}</code>
      ${using(key) ? '<span class="tag">đang dùng</span>' : admin ? `<button class="btn sm" data-kxa="use" data-v="${esc(key)}">Dùng</button>` : ''}
      ${admin && key !== 'system' ? `<button class="icon-btn sm" data-kxa="rm" data-v="${esc(key)}" title="Xoá"><svg class="i" viewBox="0 0 24 24"><path d="M4 7h16M10 11v6M14 11v6M6 7l1 13h10l1-13M9 7V4h6v3"/></svg></button>` : ''}</div>`;
  };
  const rows = (s.installed || []).map(b => row(b.version, b.source, b.path, b.version));
  if (s.system) rows.push(row(s.system.version, 'system', s.system.path, 'system'));
  const dls = (s.downloads || []).map(d => `<div class="kx-dl ${d.state}"><span>${d.state === 'running' ? 'Đang tải' : 'Lỗi tải'} kubectl ${esc(d.version)}</span>
    ${d.state === 'running' ? `<div class="kx-bar"><i style="width:${d.total ? (100 * d.bytes / d.total).toFixed(1) : 5}%"></i></div><small>${kxPct(d)}</small>` : `<small>${esc(d.error || '')}</small>`}</div>`).join('');
  const sugg = [[s.server, 'đúng bản của cluster'], [s.serverLatest, 'mới nhất cùng minor với cluster'], [s.stable, 'stable mới nhất']]
    .filter(([v], i, arr) => v && arr.findIndex(x => x[0] === v) === i);
  const plat = s.platform || 'linux/amd64', [os, arch] = plat.split('/');
  const urlFor = v => `https://dl.k8s.io/release/${v || 'vX.Y.Z'}/bin/${os}/${arch}/kubectl${os === 'windows' ? '.exe' : ''}`;
  box.innerHTML = `
    <div class="kx-sum">Cluster <b>${esc(state.graph?.context || kx.status?.context || '?')}</b> chạy <b>${esc(s.server || '?')}</b> · máy chủ Kubemap <b>${esc(plat)}</b>.
      kubectl dùng tốt khi chênh tối đa 1 bản minor với cluster.</div>
    <h4>Đã có</h4>
    ${rows.length ? `<div class="kx-rows">${rows.join('')}</div>` : '<p class="muted">Chưa có kubectl nào. Tải về hoặc upload bên dưới.</p>'}
    ${dls}
    ${admin ? `
    <h4>Tải từ dl.k8s.io</h4>
    <div class="kx-dlf"><input id="kxVer" placeholder="v1.33.2" value="${esc(s.serverLatest || s.server || '')}" spellcheck="false" autocomplete="off">
      <button class="btn primary sm" data-kxa="dl">Tải</button></div>
    ${sugg.length ? `<div class="kx-sg">${sugg.map(([v, l]) => `<button class="chip" data-kxa="pick" data-v="${esc(v)}" title="${esc(l)}">${esc(v)} <small>${esc(l)}</small></button>`).join('')}</div>` : ''}
    <p class="muted small">Kiểm tra sha256 trước khi cài. Máy chủ Kubemap phải ra được Internet (dl.k8s.io).</p>
    <h4>Upload (máy không có mạng)</h4>
    <p class="muted small">Tải file binary kubectl cho <b>${esc(plat)}</b> ở máy khác, ví dụ <code>${esc(urlFor(s.server))}</code>, rồi upload ở đây.
      Kubemap chạy thử file để đọc phiên bản: file sai loại hoặc sai kiến trúc bị từ chối.</p>
    <div><button class="btn sm" data-kxa="up"><svg class="i" viewBox="0 0 24 24"><path d="M12 21V9M7 14l5-5 5 5M5 3h14"/></svg>Chọn file kubectl…</button>
      <input type="file" id="kxFile" hidden><span class="kx-upst" id="kxUpSt"></span></div>`
    : '<p class="muted">Chỉ admin được tải, upload hoặc đổi phiên bản kubectl.</p>'}
    <p class="muted small">Thư mục lưu: <code>${esc(s.dir || '')}</code></p>`;
}

function kxUpload(file) {
  const st = document.getElementById('kxUpSt');
  const xhr = new XMLHttpRequest();
  xhr.open('POST', '/api/kubectl/upload');
  xhr.setRequestHeader('X-K8s-Studio', '1');
  xhr.setRequestHeader('Content-Type', 'application/octet-stream');
  xhr.upload.onprogress = e => { if (st && e.lengthComputable) st.textContent = `Đang upload ${Math.round(100 * e.loaded / e.total)}%`; };
  xhr.onload = async () => {
    let d = {}; try { d = JSON.parse(xhr.responseText); } catch {}
    if (xhr.status >= 200 && xhr.status < 300) { toast(`Đã cài kubectl ${d.version} (upload)`); await kxLoadStatus(); kxRenderManage(); }
    else { if (st) st.textContent = ''; toast(d.error || `Upload lỗi (HTTP ${xhr.status})`, 'err'); }
  };
  xhr.onerror = () => { if (st) st.textContent = ''; toast('Upload lỗi', 'err'); };
  if (st) st.textContent = 'Đang upload…';
  xhr.send(file);
}
$('kxBin').onclick = kxManage;

/* ------------------------------------------------------------ the terminal */
/* one xterm for the whole console. Idle: Kubemap edits the line (prompt, cursor, history, Tab). Running: every key
 * goes to kubectl's pseudo-terminal on the server, so vim (kubectl edit), exec -it, Ctrl+C, Ctrl+D work as usual. */
const kxW = s => kx.xt?.write(s);
const kxCtxName = () => state.graph?.context || kx.status?.context || 'kubectl';
const kxPromptText = () => kx.cont ? '> ' : `${kxCtxName()} $ `;
const kxPromptAnsi = () => kx.cont ? '\x1b[90m>\x1b[0m ' : `\x1b[38;5;75m${kxCtxName()}\x1b[0m \x1b[90m$\x1b[0m `;
function kxPrompt() {
  kx.buf = ''; kx.pos = 0; kx.row = 0; kx.hi = -1;
  if (kx.lastOut && !/\n$/.test(kx.lastOut)) kxW('\r\n');
  kx.lastOut = '';
  kxW(kxPromptAnsi());
  kx.idle = true;
  if (kx.queue.length) setTimeout(() => { const l = kx.queue.shift(); kx.buf = l; kx.pos = l.length; kxRedraw(); kxEnter(); }, 0);
}
/* redraw the edited line in place, wrapped lines included */
function kxRedraw() {
  const cols = kx.xt.cols, plen = kxPromptText().length;
  if (kx.row > 0) kxW(`\x1b[${kx.row}A`);
  kxW('\r\x1b[J');
  kxW(kxPromptAnsi() + kx.buf);
  const total = plen + kx.buf.length;
  if (total > 0 && total % cols === 0) kxW(' \b'); // leave xterm's pending-wrap state: the cursor really is on the next row
  const endRow = Math.floor(total / cols), curRow = Math.floor((plen + kx.pos) / cols), curCol = (plen + kx.pos) % cols;
  if (endRow > curRow) kxW(`\x1b[${endRow - curRow}A`);
  kxW('\r' + (curCol ? `\x1b[${curCol}C` : ''));
  kx.row = curRow;
}
function kxInsert(t) { kx.buf = kx.buf.slice(0, kx.pos) + t + kx.buf.slice(kx.pos); kx.pos += t.length; kxRedraw(); }

function kxInitTerm() {
  if (kx.xt || typeof Terminal === 'undefined') return;
  const xt = kx.xt = new Terminal({ cursorBlink: true, fontSize: 13, scrollback: 10000, convertEol: false, allowProposedApi: false,
    fontFamily: '"JetBrains Mono", ui-monospace, "SF Mono", Menlo, Consolas, monospace',
    theme: xtermTheme() });
  kx.fit = new FitAddon.FitAddon(); xt.loadAddon(kx.fit);
  xt.open($('kxTerm'));
  xtermThemed.add(xt);
  try { kx.fit.fit(); } catch {}
  new ResizeObserver(() => { if (!kx.open) return; try { kx.fit.fit(); } catch {} }).observe($('kxTerm'));
  xt.onResize(({ cols, rows }) => { if (!kx.idle) kxWsSend({ t: 'r', c: cols, r: rows }); });
  xt.onData(kxOnData);
  // Ctrl+C with a selection copies (as in most terminals) instead of interrupting
  xt.attachCustomKeyEventHandler(e => {
    if (e.type === 'keydown' && (e.ctrlKey || e.metaKey) && e.key === 'c' && xt.hasSelection()) { copyText(xt.getSelection()); return false; }
    return true;
  });
  const s = kx.status || {};
  kxW(`\x1b[1mKubemap · kubectl\x1b[0m \x1b[2m— chạy kubectl thật trên máy chủ Kubemap, với cluster đang kết nối.\x1b[0m\r\n`);
  kxW(`\x1b[2mGõ lệnh (có hoặc không có chữ kubectl). Tab: gợi ý · ↑↓: lịch sử · Ctrl+C: dừng · Ctrl+L: xoá màn hình · help: trợ giúp\x1b[0m\r\n`);
  if (s.full === false) kxW(`\x1b[33mTài khoản này chỉ chạy được lệnh đọc (get, describe, logs, events, top…).\x1b[0m\r\n`);
  kxPrompt();
}

const KX_SEQ = /\x1b\[[0-9;]*[A-Za-z~]|\x1bO[A-Za-z]|\x1b[bfd\x7f]|[\s\S]/g;
function kxOnData(d) {
  if (!kx.idle) { kxWsSend({ t: 'i', d }); return; }
  // a paste with line breaks: the first line runs now, the others after it (like a shell)
  if (d.length > 1 && /[\r\n]/.test(d) && !d.startsWith('\x1b')) {
    const lines = d.replace(/\r\n?/g, '\n').split('\n');
    kxInsert(lines.shift());
    if (lines.length && lines[lines.length - 1] === '') lines.pop();
    kx.queue.push(...lines);
    kxEnter();
    return;
  }
  for (const k of d.match(KX_SEQ) || []) {
    if (!kx.idle) { kxWsSend({ t: 'i', d: k }); continue; }
    if (kxMenuKey(k)) continue;
    const before = kx.buf;
    kxKey(k);
    // typing / deleting with the menu open keeps filtering it; moving away closes it
    if (kx.menu) { if (kx.buf !== before && kx.idle && k !== '\t') kxMenuOpen(); else if (k !== '\t') kxMenuClose(); }
  }
}
function kxKey(k) {
    if (k !== '\t') kx.wantMenu = false;
    switch (k) {
      case '\r': kxEnter(); break;
      case '\x7f': case '\b': if (kx.pos > 0) { kx.buf = kx.buf.slice(0, kx.pos - 1) + kx.buf.slice(kx.pos); kx.pos--; kxRedraw(); } break;
      case '\x1b[3~': if (kx.pos < kx.buf.length) { kx.buf = kx.buf.slice(0, kx.pos) + kx.buf.slice(kx.pos + 1); kxRedraw(); } break;
      case '\x1b[D': case '\x02': if (kx.pos > 0) { kx.pos--; kxRedraw(); } break;
      case '\x1b[C': case '\x06': if (kx.pos < kx.buf.length) { kx.pos++; kxRedraw(); } break;
      case '\x1b[H': case '\x1bOH': case '\x01': kx.pos = 0; kxRedraw(); break;
      case '\x1b[F': case '\x1bOF': case '\x05': kx.pos = kx.buf.length; kxRedraw(); break;
      case '\x1b[1;5D': case '\x1bb': kx.pos = kxWordLeft(); kxRedraw(); break;
      case '\x1b[1;5C': case '\x1bf': { const m = /^\s*\S*/.exec(kx.buf.slice(kx.pos)); kx.pos += m[0].length; kxRedraw(); break; }
      case '\x1b[A': case '\x10': kxHist(1); break;
      case '\x1b[B': case '\x0e': kxHist(-1); break;
      case '\t': kxTab(); break;
      case '\x03': kxW('^C\r\n'); kx.lastOut = ''; kx.queue = []; kx.cont = null; kxPrompt(); break;
      case '\x0c': kx.xt.clear(); kx.row = 0; kxRedraw(); break;
      case '\x15': kx.buf = kx.buf.slice(kx.pos); kx.pos = 0; kxRedraw(); break;
      case '\x0b': kx.buf = kx.buf.slice(0, kx.pos); kxRedraw(); break;
      case '\x17': case '\x1b\x7f': { const p = kxWordLeft(); kx.buf = kx.buf.slice(0, p) + kx.buf.slice(kx.pos); kx.pos = p; kxRedraw(); break; }
      case '\x04': break;
      default: if (k >= ' ' && !k.startsWith('\x1b')) kxInsert(k);
    }
}
function kxWordLeft() { let p = kx.pos; while (p > 0 && kx.buf[p - 1] === ' ') p--; while (p > 0 && kx.buf[p - 1] !== ' ') p--; return p; }
function kxHist(step) {
  if (!kx.hist.length) return;
  if (kx.hi === -1) kx.draft = kx.buf;
  kx.hi = Math.max(-1, Math.min(kx.hist.length - 1, kx.hi + step));
  kx.buf = kx.hi < 0 ? kx.draft || '' : kx.hist[kx.hi]; kx.pos = kx.buf.length; kxRedraw();
}

/* Tab: one candidate → complete it; several → complete what they share and open a menu under the cursor (zsh / fish style):
 * ↑↓ / Tab / Shift+Tab move, Enter or a click takes one, Esc closes, typing keeps filtering */
function kxTab() {
  kxLoadResources();
  kx.wantMenu = false;
  if (kx.menu) { kxMenuMove(1); return; }
  const text = kx.buf.slice(0, kx.pos), cur = kxWords(text).pop(), seq = ++kx.tabSeq;
  kxSource(text).then(({ list, noSpace }) => {
    if (seq !== kx.tabSeq || !kx.idle || kx.buf.slice(0, kx.pos) !== text) return; // typed on meanwhile
    if (!list.length) { kxHintShow(text); return; }
    if (list.length === 1) { kxTake(list[0].v, noSpace); return; }
    let p = list[0].v; for (const x of list) while (!x.v.startsWith(p)) p = p.slice(0, -1);
    if (p.length > cur.length && list.every(x => x.v.startsWith(cur))) kxReplaceWord(p);
    kxMenuShow(kx.buf.slice(0, kx.pos), list, noSpace);
  });
}
/* kubectl's own completion, or Kubemap's built-in list when there is no kubectl yet */
async function kxSource(text) {
  const r = await kxRemote(text);
  const seen = new Set(), dedup = l => l.filter(c => c.v && !seen.has(c.v) && seen.add(c.v)).slice(0, 500);
  if (r && (r.items.length || !kxCandidates(text).length)) return { list: dedup(r.items), noSpace: r.noSpace };
  return { list: dedup(kxCandidates(text)), noSpace: false };
}
function kxReplaceWord(word) {
  const text = kx.buf.slice(0, kx.pos), cur = kxWords(text).pop(), start = text.length - cur.length;
  const rest = kx.buf.slice(kx.pos).replace(/^\S*/, '');
  kx.buf = text.slice(0, start) + word + rest; kx.pos = start + word.length; kxRedraw();
}
const kxTake = (v, noSpace) => kxReplaceWord(noSpace || /[=/]$/.test(v) ? v : v + ' ');

/* the menu keeps kubectl's answer for the text it was asked with; typing on filters it, anything else asks again */
function kxMenuShow(base, all, noSpace) {
  const prevV = kx.menu?.list?.[kx.menu.i]?.v;
  kx.menu = { base, all, noSpace, list: all, i: 0 };
  kxMenuFilter(prevV);
}
function kxMenuFilter(prevV) {
  const m = kx.menu, cur = kxWords(kx.buf.slice(0, kx.pos)).pop();
  const c0 = cur.toLowerCase(), alias = v => { const r = (kx.res || []).find(r => kxResWord(r) === v);
    return r && (r.short?.some(x => x.startsWith(c0)) || r.kind.toLowerCase().startsWith(c0)); };
  m.list = m.all.filter(c => c.v.startsWith(cur) || (c0 && alias(c.v)));
  if (!m.list.length) { kxMenuClose(); return; }
  m.i = Math.max(0, m.list.findIndex(c => c.v === prevV));
  kxMenuPaint();
}
function kxMenuOpen() {
  const text = kx.buf.slice(0, kx.pos), m = kx.menu;
  if (m && text.startsWith(m.base) && !/\s/.test(text.slice(m.base.length))) { kxMenuFilter(m.list[m.i]?.v); return; }
  const seq = ++kx.tabSeq;
  kxSource(text).then(({ list, noSpace }) => {
    if (seq !== kx.tabSeq || !kx.idle || kx.buf.slice(0, kx.pos) !== text) return;
    if (!list.length) { kxMenuClose(); return; }
    kxMenuShow(text, list, noSpace);
  });
}
function kxMenuClose() { kx.menu = null; kx.hint = null; $('kxMenu').hidden = true; }
function kxMenuMove(step) { const m = kx.menu; m.i = (m.i + step + m.list.length) % m.list.length; kxMenuPaint(); }
function kxMenuPaint() {
  const m = kx.menu, box = $('kxMenu');
  const cur = kxWords(kx.buf.slice(0, kx.pos)).pop();
  box.innerHTML = `<div class="kx-mlist">${m.list.map((c, i) => `<div class="kx-mi${i === m.i ? ' on' : ''}" data-kxm="${i}">
      <span class="v">${c.v.startsWith(cur) ? `<b>${esc(c.v.slice(0, cur.length))}</b>${esc(c.v.slice(cur.length))}` : esc(c.v)}</span><span class="d">${esc(c.d || '')}</span></div>`).join('')}</div>
    <div class="kx-mfoot">${m.list.length} gợi ý · ↑↓ chọn · Enter lấy · Esc đóng</div>`;
  box.hidden = false;
  // under the cursor, or above it when there is no room
  const scr = $('kxTerm').querySelector('.xterm-screen').getBoundingClientRect(), host = $('kxTerm').getBoundingClientRect();
  const cw = scr.width / kx.xt.cols, ch = scr.height / kx.xt.rows, b = kx.xt.buffer.active;
  const x = scr.left - host.left + cw * Math.max(0, b.cursorX - cur.length), y = scr.top - host.top + ch * (b.cursorY + 1);
  box.style.left = Math.max(4, Math.min(x, host.width - box.offsetWidth - 8)) + 'px';
  box.style.top = (y + box.offsetHeight + 8 > host.height && y - ch - box.offsetHeight > 0 ? y - ch - box.offsetHeight - 4 : y + 2) + 'px';
  box.querySelector('.kx-mi.on')?.scrollIntoView({ block: 'nearest' });
}
/* keys while the menu is open; true = handled */
function kxMenuKey(k) {
  if (kx.hint) {
    const h = kx.hint; kxMenuClose();
    if ((k === '\r' || k === '\t') && h.fix != null) { kx.buf = h.fix; kx.pos = h.fix.length; kxRedraw(); return true; }
    return k === '\r' || k === '\t' || k === '\x1b' || k === '\x03';
  }
  if (!kx.menu) return false;
  switch (k) {
    case '\x1b[A': case '\x10': kxMenuMove(-1); return true;
    case '\x1b[B': case '\x0e': case '\t': kxMenuMove(1); return true;
    case '\x1b[Z': kxMenuMove(-1); return true;
    case '\x1b[5~': kxMenuMove(-8); return true;
    case '\x1b[6~': kxMenuMove(8); return true;
    case '\r': { const c = kx.menu.list[kx.menu.i], ns = kx.menu.noSpace; kxMenuClose(); kxTake(c.v, ns); return true; }
    case '\x1b': case '\x03': case '\x07': kxMenuClose(); return true;
  }
  return false;
}
$('kxMenu').addEventListener('mousedown', e => {
  e.preventDefault();
  if (kx.hint) { if (e.target.closest('[data-kxfix]')) kxMenuKey('\r'); else kxMenuClose(); kx.xt.focus(); return; }
  const el = e.target.closest('[data-kxm]'); if (!el) return;
  const c = kx.menu.list[+el.dataset.kxm], ns = kx.menu.noSpace; kxMenuClose(); kxTake(c.v, ns); kx.xt.focus();
});

/* ------------------------------------------------------------ hints when Tab finds nothing */
/* typos and mix-ups kubectl has no suggestion for: "get logs" (a command, not a resource type), "get deploymnt", "gte pods" */
const KX_CMD_EXAMPLE = { logs: 'logs <pod>', exec: 'exec -it <pod> -- sh', top: 'top pod', 'port-forward': 'port-forward <pod> 8080:80', rollout: 'rollout restart deploy/<tên>',
  scale: 'scale deploy/<tên> --replicas=2', attach: 'attach -it <pod>', cp: 'cp <pod>:/đường/dẫn ./', debug: 'debug -it <pod> --image=busybox', apply: 'apply -f -' };
function kxLev(a, b) {
  if (Math.abs(a.length - b.length) > 3) return 9;
  // edit distance, two swapped letters counting as one (gte → get)
  let pp = null, prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
      if (pp && i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) cur[j] = Math.min(cur[j], pp[j - 2] + 1);
    }
    pp = prev; prev = cur;
  }
  return prev[b.length];
}
function kxClosest(word, list) {
  let best = null, d = 3;
  for (const x of list) { const e = kxLev(word, x); if (e < d) { d = e; best = x; } }
  return word.length > 2 && d <= (word.length > 5 ? 2 : 1) ? best : null;
}
/* the word at `idx` (n-th whitespace-separated word) replaced, or removed when to === null */
function kxSwapWord(line, idx, to) {
  const parts = line.split(/(\s+)/); let n = -1;
  for (let i = 0; i < parts.length; i++) {
    if (!parts[i] || /^\s+$/.test(parts[i])) continue;
    if (++n !== idx) continue;
    if (to === null) { parts.splice(i, 2); } else parts[i] = to;
    break;
  }
  return parts.join('');
}
const KX_CMDS = () => Object.keys(KX_VERB_DESC).filter(k => !k.includes(' '));
function kxHintFor(text) {
  const words = text.trim().split(/\s+/).filter(Boolean);
  const kc = words[0] === 'kubectl' || words[0] === 'k' ? 1 : 0;
  const idx = []; // positions of the non-flag words
  for (let i = kc; i < words.length; i++) {
    if (words[i].startsWith('-')) continue;
    if (KX_VALUE_FLAGS.includes(words[i - 1])) continue;
    idx.push(i);
  }
  if (!idx.length) return null;
  const verb = words[idx[0]];
  // an unknown command
  if (!KX_CMDS().includes(verb)) {
    const near = kxClosest(verb, KX_CMDS());
    return near ? { msg: `Không có lệnh "${verb}". Ý bạn là <b>${esc(near)}</b>?`, fix: kxSwapWord(text, idx[0], near) }
                : { msg: `kubectl không có lệnh "${esc(verb)}". Gõ <b>help</b> hoặc Tab ở đầu dòng để xem các lệnh.`, fix: null };
  }
  // the resource type after get / describe / delete…
  if (!['get', 'describe', 'delete', 'edit', 'explain', 'label', 'annotate', 'patch', 'wait'].includes(verb) || idx.length < 2) return null;
  const t = words[idx[1]].split('/')[0].toLowerCase();
  if (!t || t === 'all' || words[idx[1]].includes(',')) return null;
  if (KX_CMDS().includes(t) && !kxResFind(t)) {
    let fix = kxSwapWord(text, idx[0], null);
    if (t === 'logs' || t === 'exec' || t === 'attach') fix = fix.replace(/(^|\s)(logs|exec|attach)(\s|$)/, '$1$2 ');
    return { msg: `<b>${esc(t)}</b> là một lệnh riêng, không phải loại tài nguyên của ${esc(verb)}. Ý bạn là <code>kubectl ${esc(KX_CMD_EXAMPLE[t] || t)}</code>?`,
      fix: fix.replace(/\s+$/, ' ') };
  }
  if (!kx.res?.length || kxResFind(t)) return null;
  const names = kx.res.flatMap(r => [kxResWord(r), ...(r.short || [])]);
  const near = kxClosest(t, names) || kxClosest(t, names.map(n => n.replace(/s$/, '')));
  const r = near && kxResFind(near);
  return near ? { msg: `Cluster không có loại tài nguyên "${esc(t)}". Ý bạn là <b>${esc(r ? kxResWord(r) : near)}</b>?`,
      fix: kxSwapWord(text, idx[1], words[idx[1]].replace(/^[^/]+/, r ? kxResWord(r) : near)) }
    : { msg: `Cluster không có loại tài nguyên "${esc(t)}". Gõ <b>api-resources</b> để xem các loại có trong cluster.`, fix: null };
}
function kxHintShow(text) {
  const h = kxHintFor(text);
  if (!h) return;
  if (h.fix != null && kx.pos < kx.buf.length) h.fix += kx.buf.slice(kx.pos);
  kx.menu = null; kx.hint = h;
  const box = $('kxMenu');
  box.innerHTML = `<div class="kx-hint"><span class="q">?</span><span>${h.msg}</span></div>
    ${h.fix != null ? `<div class="kx-mlist"><div class="kx-mi on" data-kxfix><span class="v">${esc(h.fix)}</span></div></div>` : ''}
    <div class="kx-mfoot">${h.fix != null ? 'Enter / Tab: sửa thành dòng trên · Esc: bỏ qua' : 'Esc: đóng'}</div>`;
  box.hidden = false;
  const scr = $('kxTerm').querySelector('.xterm-screen').getBoundingClientRect(), host = $('kxTerm').getBoundingClientRect();
  const ch = scr.height / kx.xt.rows, y = scr.top - host.top + ch * (kx.xt.buffer.active.cursorY + 1);
  box.style.left = Math.max(4, scr.left - host.left) + 'px';
  box.style.top = (y + box.offsetHeight + 8 > host.height && y - ch - box.offsetHeight > 0 ? y - ch - box.offsetHeight - 4 : y + 2) + 'px';
}

/* ------------------------------------------------------------ completion */
function kxWords(s) { return s.split(/\s+/); }
/* the cluster's API resources (GET /api/kubectl/resources), loaded once per context */
function kxLoadResources() {
  const ctx = kx.status?.context || state.graph?.context;
  if (kx.res && kx.resCtx === ctx) return;
  kx.resCtx = ctx;
  fetch('/api/kubectl/resources').then(r => r.ok ? r.json() : []).then(l => { kx.res = l; }).catch(() => { kx.res = []; });
}
/* the word kubectl takes for a resource: the plural name, plus .group when another group has the same name */
function kxResWord(r) {
  const dup = (kx.res || []).some(x => x !== r && x.name === r.name && (x.group === '' || x.group < r.group));
  return dup && r.group ? `${r.name}.${r.group}` : r.name;
}
function kxResFind(type) {
  const t = (type || '').toLowerCase();
  return (kx.res || []).find(r => r.name === t || `${r.name}.${r.group}` === t || r.kind.toLowerCase() === t || (r.short || []).includes(t));
}
function kxKindOf(type) { return kxResFind(type)?.kind || KX_TYPES[(type || '').toLowerCase()] || (type || '').replace(/s$/, ''); }
const kxResDesc = r => `${r.kind} · ${r.version} · ${r.namespaced ? 'namespaced' : 'cluster'}${r.short?.length ? ` · ${r.short.join(', ')}` : ''}`;
/* the namespace this line is about: -n / --namespace, or the namespace picked at the top */
function kxLineNs(ws) {
  for (let i = 0; i < ws.length; i++) {
    if ((ws[i] === '-n' || ws[i] === '--namespace') && ws[i + 1]) return ws[i + 1];
    const m = /^(?:-n|--namespace)=(.+)$/.exec(ws[i]); if (m) return m[1];
    if (ws[i] === '-A' || ws[i] === '--all-namespaces') return '*';
  }
  return null;
}
/* names of one type: the page's graph when it covers that namespace, else asked from the cluster (cached 30 s); the menu
 * reopens when they arrive */
function kxNames(type, ns) {
  const kind = kxKindOf(type).toLowerCase(), res = kxResFind(type);
  const graphNs = typeof currentNs === 'function' ? currentNs() : '*';
  const local = (state.graph?.nodes || []).filter(n => n.kind.toLowerCase() === kind && !n.missing && (!ns || ns === '*' || !n.namespace || n.namespace === ns));
  const covered = graphNs === '*' || !res?.namespaced || ns === graphNs;
  if (covered && local.length) return local.map(n => ({ v: n.name, d: [n.kind, n.namespace, n.status].filter(Boolean).join(' · ') }));
  const key = `${type}|${res?.namespaced ? ns || '' : ''}`, hit = kx.names[key];
  if (hit && Date.now() - hit.t < 30000) return hit.list || [];
  if (!hit?.loading) {
    kx.names[key] = { t: 0, loading: true, list: hit?.list };
    fetch(`/api/kubectl/names?type=${encodeURIComponent(type)}&ns=${encodeURIComponent(ns || '')}`).then(r => r.ok ? r.json() : [])
      .then(l => {
        kx.names[key] = { t: Date.now(), list: l.map(o => ({ v: o.name, d: [o.kind, o.namespace].filter(Boolean).join(' · ') })) };
        if (kx.wantMenu && kx.idle) { kx.wantMenu = false; if (kx.menu) kxMenuOpen(); else kxTab(); }
      }).catch(() => { kx.names[key] = { t: Date.now(), list: [] }; });
  }
  kx.wantMenu = true;
  return hit?.list || [];
}
function kxNamespaces() {
  const s = new Set(); (state.graph?.nodes || []).forEach(n => n.namespace && s.add(n.namespace));
  [...($('ns')?.options || [])].forEach(o => o.value && o.value !== '*' && !o.value.startsWith('~') && s.add(o.value));
  return [...s].sort();
}
const KX_VERB_DESC = {
  get: 'Liệt kê tài nguyên', describe: 'Chi tiết một tài nguyên, kèm events', logs: 'Log của container', events: 'Sự kiện trong cluster',
  top: 'CPU / RAM của pod, node (metrics-server)', 'top pod': 'CPU / RAM theo pod', 'top node': 'CPU / RAM theo node',
  explain: 'Tài liệu các trường của một loại tài nguyên', 'api-resources': 'Các loại tài nguyên cluster phục vụ',
  'api-versions': 'Các group/version của API', version: 'Phiên bản kubectl và cluster', 'cluster-info': 'Địa chỉ control plane', wait: 'Chờ tới khi đạt điều kiện',
  auth: 'Kiểm tra quyền', 'auth can-i': 'Kiểm tra quyền RBAC', 'auth whoami': 'Danh tính đang dùng', 'auth reconcile': 'Đồng bộ Role / Binding từ file',
  rollout: 'Quản lý rollout của workload', 'rollout status': 'Theo dõi tiến độ rollout', 'rollout history': 'Các revision',
  'rollout restart': 'Khởi động lại pod theo kiểu rolling', 'rollout undo': 'Quay về revision trước', 'rollout pause': 'Tạm dừng rollout', 'rollout resume': 'Tiếp tục rollout',
  apply: 'Áp dụng YAML (-f - rồi dán, Ctrl+D)', create: 'Tạo tài nguyên', replace: 'Thay thế toàn bộ bằng YAML', delete: 'Xoá tài nguyên', patch: 'Sửa một phần',
  edit: 'Sửa trong vim', label: 'Gắn / gỡ label', annotate: 'Gắn / gỡ annotation', scale: 'Đổi số replica', autoscale: 'Tạo HPA',
  set: 'Đổi một phần của workload', 'set image': 'Đổi image của container', 'set env': 'Đổi biến môi trường', 'set resources': 'Đổi requests / limits',
  'set selector': 'Đổi selector', 'set serviceaccount': 'Đổi ServiceAccount', 'set subject': 'Đổi subject của RoleBinding',
  expose: 'Tạo Service cho workload', run: 'Chạy một pod', cordon: 'Không xếp pod mới lên node', uncordon: 'Cho xếp pod lại lên node', drain: 'Dời hết pod khỏi node',
  taint: 'Gắn / gỡ taint của node', exec: 'Chạy lệnh trong container (-it: mở shell)', attach: 'Gắn vào tiến trình đang chạy của container',
  'port-forward': 'Chuyển tiếp cổng (mở trên máy chủ Kubemap)', proxy: 'Proxy tới API server (trên máy chủ Kubemap)', debug: 'Container debug tạm thời',
  cp: 'Chép file giữa container và máy chủ Kubemap', diff: 'So sánh YAML với cluster', kustomize: 'Dựng YAML từ thư mục kustomize',
  certificate: 'Duyệt / từ chối CSR', 'certificate approve': 'Duyệt CSR', 'certificate deny': 'Từ chối CSR',
  config: 'Xem / đổi kubeconfig', 'config view': 'Xem kubeconfig', 'config get-contexts': 'Các context', 'config current-context': 'Context đang dùng',
  'config use-context': 'Đổi context mặc định của kubeconfig', plugin: 'Plugin kubectl', completion: 'Script completion cho shell', alpha: 'Lệnh thử nghiệm',
  options: 'Cờ dùng chung cho mọi lệnh', help: 'Trợ giúp',
};
const KX_FLAG_DESC = {
  '-n': 'Namespace', '-A': 'Mọi namespace', '-o': 'Định dạng kết quả', '-l': 'Lọc theo label', '-w': 'Theo dõi thay đổi', '--field-selector': 'Lọc theo trường (status.phase=Running…)',
  '--sort-by': 'Sắp xếp theo JSONPath', '--show-labels': 'Thêm cột labels', '-c': 'Container', '--tail=100': '100 dòng cuối', '--previous': 'Log của lần chạy trước (đã crash)',
  '--since=1h': 'Log trong 1 giờ qua', '--all-pods': 'Log mọi pod của workload', '--prefix': 'Ghi tên pod/container đầu dòng', '--timestamps': 'Kèm thời gian', '-f': 'Theo dõi (logs) / file (- là dán vào)',
  '--dry-run=server': 'Chạy thử trên server, không lưu', '--replicas=': 'Số replica', '--to-revision=': 'Revision muốn quay về', '--grace-period=0': 'Không chờ dừng êm',
  '--force': 'Xoá ngay', '--selector': 'Lọc theo label', '--ignore-daemonsets': 'drain: bỏ qua DaemonSet', '--delete-emptydir-data': 'drain: chấp nhận mất emptyDir',
  '--containers': 'top: theo container', '--sort-by=cpu': 'top: theo CPU', '--sort-by=memory': 'top: theo RAM', '--recursive': 'explain: mọi trường con',
  '--for=condition=Ready': 'wait: tới khi Ready', '--timeout=60s': 'Thời gian chờ tối đa',
};
const KX_OUT_DESC = { wide: 'Thêm cột (node, IP…)', yaml: 'YAML đầy đủ', json: 'JSON đầy đủ', name: 'Chỉ kind/tên', 'jsonpath=': 'Lấy trường bằng JSONPath',
  'custom-columns=': 'Tự chọn cột', 'jsonpath-as-json=': 'JSONPath, kết quả JSON' };
const KX_FLAG_BASE = Object.fromEntries(Object.entries(KX_FLAG_DESC).map(([k, v]) => [k.replace(/=.*$/, ''), v]).reverse());
Object.assign(KX_FLAG_BASE, { '--namespace': 'Namespace', '--all-namespaces': 'Mọi namespace', '--output': 'Định dạng kết quả', '--selector': 'Lọc theo label',
  '--watch': 'Theo dõi thay đổi', '--container': 'Container', '--follow': 'Theo dõi log mới', '--tail': 'Số dòng cuối', '--since': 'Log từ khoảng thời gian (1h, 30m…)',
  '--stdin': 'Giữ stdin mở', '--tty': 'Cấp terminal', '--filename': 'File YAML (- là dán vào)', '--recursive': 'Đệ quy' });
/* Vietnamese description for one kubectl __complete candidate, when Kubemap has one; null = keep kubectl's (English) */
function kxViDesc(text, v) {
  const ws = kxWords(text), prev = ws[ws.length - 2], before = ws.slice(0, -1).filter(Boolean);
  if (prev === '-n' || prev === '--namespace') return 'namespace';
  if (prev === '-o' || prev === '--output') return KX_OUT_DESC[v] || KX_OUT_DESC[v + '='] || null;
  if (v.startsWith('-')) return KX_FLAG_BASE[v.replace(/=.*$/, '')] || null;
  const pos = before.filter((w, i) => !w.startsWith('-') && !KX_VALUE_FLAGS.includes(before[i - 1]));
  const path = [...pos, v].join(' ');
  if (KX_VERB_DESC[path]) return KX_VERB_DESC[path];
  const r = (kx.res || []).find(r => kxResWord(r) === v || r.name === v || `${r.name}.${r.group}` === v);
  if (r) return kxResDesc(r);
  // a name: what the page knows about it
  const type = pos[1]?.includes('/') ? null : pos[1];
  const slash = v.indexOf('/'), kind = kxKindOf(slash > 0 ? v.slice(0, slash) : type || '').toLowerCase(), name = slash > 0 ? v.slice(slash + 1) : v;
  const n = (state.graph?.nodes || []).find(n => n.name === name && n.kind.toLowerCase() === kind);
  return n ? [n.kind, n.namespace, n.status].filter(Boolean).join(' · ') : null;
}
const KX_VALUE_FLAGS = ['-n', '--namespace', '-o', '--output', '-l', '--selector', '-c', '--container', '--field-selector', '--sort-by'];

/* kubectl's global flags (kubectl options): listed after the command's own flags */
const KX_GLOBAL = new Set('--as --as-group --as-uid --as-user-extra --cache-dir --certificate-authority --client-certificate --client-key --cluster --context --disable-compression --insecure-skip-tls-verify --kubeconfig --kuberc --log-flush-frequency --match-server-version --password --profile --profile-output --proxy-url --request-timeout --server --tls-server-name --token --user --username --v --vmodule --warnings-as-errors'.split(' '));
/* candidates from kubectl itself (GET /api/kubectl/complete → kubectl __complete), cached per text; null = not available */
async function kxRemote(text) {
  kx.comp = kx.comp || new Map();
  const hit = kx.comp.get(text);
  if (hit && Date.now() - hit.t < 15000) return hit.r;
  let r = null;
  try {
    const res = await fetch('/api/kubectl/complete?line=' + encodeURIComponent(text));
    if (res.ok) { const j = await res.json(); if (j.error !== 'nobin') r = j; }
  } catch {}
  if (r) {
    r.items = r.items.map(c => ({ v: c.v, d: kxViDesc(text, c.v) ?? c.d ?? '' }));
    if (!r.keepOrder) r.items.sort((a, b) => KX_GLOBAL.has(a.v.replace(/=.*$/, '')) - KX_GLOBAL.has(b.v.replace(/=.*$/, '')));
    kx.comp.set(text, { t: Date.now(), r });
    if (kx.comp.size > 200) kx.comp.delete(kx.comp.keys().next().value);
  }
  return r;
}

const kxM = (list, cur, desc) => list.filter(v => v.startsWith(cur)).map(v => ({ v, d: desc?.[v] || '' }));

/* candidates for the word under the cursor: [{v: text, d: description}] */
function kxCandidates(text) {
  const ws = kxWords(text), cur = ws[ws.length - 1], prev = ws[ws.length - 2], before = ws.slice(0, -1).filter(Boolean);
  if (!before.length) return kxM(Object.keys(KX_VERB_DESC), cur, KX_VERB_DESC);
  if (prev === '-n' || prev === '--namespace') return kxNamespaces().filter(x => x.startsWith(cur)).map(v => ({ v, d: 'namespace' }));
  if (prev === '-o' || prev === '--output') return kxM(Object.keys(KX_OUT_DESC), cur, KX_OUT_DESC);
  if (cur.startsWith('-')) return kxM(Object.keys(KX_FLAG_DESC), cur, KX_FLAG_DESC);
  const ns = kxLineNs(ws) || kx.status?.namespace || 'default'; // kubectl's own default namespace, not the one picked in Kubemap
  const typed = (t, p) => kxNames(t, ns).filter(n => n.v.startsWith(p)).map(n => ({ ...n, v: `${t}/${n.v}` }));
  const pos = before.filter((w, i) => !w.startsWith('-') && !['-n', '--namespace', '-o', '--output', '-l', '-c', '--selector'].includes(before[i - 1]));
  const verb = pos[0], sub = ['rollout', 'auth', 'set', 'certificate'].includes(verb) ? 1 : 0;
  const args = pos.slice(1 + sub);
  if (['logs', 'exec', 'port-forward', 'attach', 'cp'].includes(verb) && !args.length) {
    if (cur.includes('/')) { const [t, p] = cur.split('/'); return typed(t, p); }
    return [...kxNames('pods', ns).filter(n => n.v.startsWith(cur)),
      ...['deploy/', 'sts/', 'ds/', 'job/', 'svc/'].filter(x => x.startsWith(cur)).map(v => ({ v, d: 'chọn theo workload' }))];
  }
  if (verb === 'top' && !args.length) return kxM(['pod', 'node'], cur, { pod: 'CPU / RAM theo pod', node: 'CPU / RAM theo node' });
  if (!args.length && !['api-resources', 'api-versions', 'version', 'cluster-info', 'events', 'auth', 'config'].includes(verb)) {
    if (cur.includes('/')) { const [t, p] = cur.split('/'); return typed(t, p); }
    const c = cur.toLowerCase(), out = [];
    if (kx.res?.length) {
      for (const r of kx.res) {
        const w = kxResWord(r);
        if (w.startsWith(c) || r.short?.some(x => x.startsWith(c)) || r.kind.toLowerCase().startsWith(c)) out.push({ v: w, d: kxResDesc(r) });
      }
    } else {
      KX_TYPE_WORDS.filter(t => t.startsWith(c)).forEach(v => out.push({ v, d: KX_TYPES[v] || '' }));
    }
    if (['get', 'delete', 'describe'].includes(verb) && 'all'.startsWith(c)) out.push({ v: 'all', d: 'pod, service, workload… thường dùng' });
    // what the user typed exactly first (cm → configmaps), then alphabetical
    return out.sort((a, b) => (b.d.split(' · ').pop().split(', ').includes(c)) - (a.d.split(' · ').pop().split(', ').includes(c)) || a.v.localeCompare(b.v));
  }
  if (args.length === 1 && !args[0].includes('/')) return kxNames(args[0], ns).filter(n => n.v.startsWith(cur));
  return [];
}

/* ------------------------------------------------------------ run */
const KX_WRITE = ['apply', 'create', 'replace', 'delete', 'patch', 'label', 'annotate', 'scale', 'autoscale', 'set', 'expose', 'run', 'cordon',
  'uncordon', 'drain', 'taint', 'certificate', 'edit'];
/* a heredoc marker at the end of a line: <<EOF, <<'EOF', <<"EOF", <<-EOF (strip leading tabs) */
const KX_HEREDOC = /\s*<<(-?)\s*(['"]?)([A-Za-z_][A-Za-z0-9_]*)\2\s*$/;
async function kxEnter() {
  kxMenuClose();
  const raw = kx.buf;
  kxW('\r\n'); kx.row = 0; kx.lastOut = '\n';
  const c = kx.cont;
  // inside a heredoc: collect lines until the terminator
  if (c?.here) {
    const l = c.here.strip ? raw.replace(/^\t+/, '') : raw;
    if (l !== c.here.term) { c.body.push(l); kxPrompt(); return; }
    kx.cont = null;
    return kxRun(c.cmd, c.body.join('\n') + '\n', c.histLine);
  }
  // "\" at the end: the command goes on on the next line
  const bs = /(^|[^\\])(\\\\)*\\$/.test(raw);
  const text = (c ? c.cmd + ' ' : '') + (bs ? raw.slice(0, -1) : raw);
  if (bs) { kx.cont = { cmd: text }; kxPrompt(); return; }
  kx.cont = null;
  const m = KX_HEREDOC.exec(text);
  if (m) {
    const cmd = text.slice(0, m.index);
    kx.cont = { cmd, here: { term: m[3], strip: m[1] === '-' }, body: [], histLine: text.trim() };
    kxPrompt(); return;
  }
  return kxRun(text, null, null);
}
async function kxRun(text, stdin, histLine) {
  const line = text.trim().replace(/^(kubectl|k)(\s+|$)/, '');
  if (!line) { kxPrompt(); return; }
  const h = (histLine || line).replace(/^(kubectl|k)\s+/, '');
  kx.hist = [h, ...kx.hist.filter(x => x !== h)].slice(0, 500); store.set('kx.hist', JSON.stringify(kx.hist));
  // built-ins
  if (line === 'clear') { kx.xt.clear(); kxPrompt(); return; }
  if (line === 'history') { kxW([...kx.hist].reverse().map((h, i) => `${String(i + 1).padStart(4)}  ${h}`).join('\r\n') + '\r\n'); kxPrompt(); return; }
  if (line === 'help') {
    kxW([`Mỗi dòng là một lệnh kubectl (bỏ hoặc giữ chữ kubectl đầu dòng), chạy với cluster \x1b[1m${kxCtxName()}\x1b[0m.`,
      'Chạy trong terminal thật: kubectl edit (vim), exec -it, run -it, debug, port-forward đều dùng được; Ctrl+C để dừng.',
      'apply -f - / create -f -: dán YAML rồi bấm Ctrl+D, hoặc dùng heredoc: create -f - <<EOF … EOF (dán nguyên khối cũng được).',
      'Viết một lệnh trên nhiều dòng: kết thúc dòng bằng \\.',
      'Không qua shell: không có pipe |, ;, $(…), biến. Lọc bằng -o jsonpath / -o custom-columns / -l / --field-selector / --sort-by.',
      'Phím: Tab gợi ý · ↑↓ lịch sử · Ctrl+A/E đầu/cuối dòng · Ctrl+W xoá từ · Ctrl+U xoá trước con trỏ · Ctrl+L xoá màn hình.',
      'Lệnh riêng: clear, history, help.'].join('\r\n') + '\r\n');
    kxPrompt(); return;
  }
  const verb = line.split(/\s+/).find(w => !w.startsWith('-'));
  if (typeof isProd === 'function' && isProd() && KX_WRITE.includes(verb)) {
    kx.idle = false;
    const ok = await confirmAction({ title: `Chạy kubectl ${verb}`, ns: null, confirmLabel: 'Chạy', danger: true,
      body: `<p>Cluster <b>${esc(kxCtxName())}</b> có vẻ là production. Lệnh này thay đổi cluster:</p>${kcLine('kubectl ' + line)}` });
    kx.xt.focus();
    if (!ok) { kxW('\x1b[2m(đã huỷ)\x1b[0m\r\n'); kxPrompt(); return; }
  }
  kxSend(line, stdin);
}
/* stdin: a heredoc body, given to kubectl as its input (it then runs without a terminal) */
function kxSend(line, stdin) {
  kx.idle = false; kx.cur = line; kx.curStdin = stdin; kx.lastOut = '';
  $('kxStop').hidden = false;
  kxWsSend(stdin == null ? { t: 'run', cmd: line, c: kx.xt.cols, r: kx.xt.rows } : { t: 'run', cmd: line, stdin, c: kx.xt.cols, r: kx.xt.rows });
}
function kxDone() { kx.cur = null; $('kxStop').hidden = true; kxPrompt(); }

async function kxOnMessage(m) {
  if (m.t === 'o') { kxW(m.d); kx.lastOut = m.d; return; }
  if (m.t === 'start') return;
  if (m.t === 'x') { if (m.code !== 0) { if (kx.lastOut && !/\n$/.test(kx.lastOut)) kxW('\r\n'); kxW(`\x1b[2m[mã thoát ${m.code}]\x1b[0m\r\n`); kx.lastOut = '\n'; } kxDone(); return; }
  if (m.t === 'err') { kxW(`\x1b[31m${m.d}\x1b[0m\r\n`); kx.lastOut = '\n'; kxDone(); return; }
  if (m.t === 'nobin') {
    const line = kx.cur; kx.cur = null; $('kxStop').hidden = true;
    const s = await kxLoadStatus(true);
    if (s.admin === false) { kxW('\x1b[31mMáy chủ Kubemap chưa có kubectl. Nhờ admin cài ở nút phiên bản phía trên.\x1b[0m\r\n'); kxPrompt(); return; }
    const v = s.serverLatest || s.server || s.stable;
    if (!v) { kxW('\x1b[31mChưa có kubectl và không xác định được phiên bản để tải. Upload file kubectl ở nút phiên bản phía trên.\x1b[0m\r\n'); kxPrompt(); kxManage(); return; }
    kxW(`\x1b[2mMáy chủ Kubemap chưa có kubectl: tải kubectl ${v} (khớp cluster ${s.server || ''}) từ dl.k8s.io…\x1b[0m\r\n`);
    try { await kxPost('download', { version: v }); }
    catch (e) { kxW(`\x1b[31mKhông tải được: ${e.message}. Upload file kubectl ở nút phiên bản phía trên.\x1b[0m\r\n`); kxPrompt(); return; }
    kx.pending = { cmd: line, stdin: kx.curStdin };
    kxWatchDownload();
  }
}

/* open the console with a command (the ▶ of a "kubectl" line elsewhere) */
function kxOpenWith(cmd, run = true) {
  if (!kx.open) setKubectl(true);
  kxInitTerm();
  if (!kx.idle) { toast('Đang chạy một lệnh trong console kubectl: dừng nó trước (Ctrl+C)', 'err'); return; }
  kx.buf = cmd.replace(/^kubectl\s+/, '').replace(/\s--context\s+\S+/, ''); kx.pos = kx.buf.length; kxRedraw();
  kx.xt.focus();
  if (run) kxEnter();
}

/* ------------------------------------------------------------ socket */
function kxConnect() {
  if (kx.ws && kx.ws.readyState <= 1) return kx.ws;
  const ws = kx.ws = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/api/kubectl/run`);
  ws.onopen = () => { const q = kx.out.splice(0); q.forEach(m => ws.send(m)); };
  ws.onmessage = e => kxOnMessage(JSON.parse(e.data));
  ws.onclose = () => { kx.ws = null; if (kx.cur) { kxW('\r\n\x1b[31m[mất kết nối tới Kubemap]\x1b[0m\r\n'); kx.lastOut = '\n'; kxDone(); } };
  return ws;
}
function kxWsSend(obj) {
  const m = JSON.stringify(obj), ws = kxConnect();
  if (ws.readyState === 1) ws.send(m); else kx.out.push(m);
}

/* ------------------------------------------------------------ view plumbing */
function setKubectl(open) {
  kx.open = open;
  if (open) closeOtherViews('kubectl');
  $('kubectl').hidden = !open;
  const u = new URL(location);
  if (open) u.searchParams.set('view', 'kubectl'); else if (u.searchParams.get('view') === 'kubectl') u.searchParams.delete('view');
  history.replaceState(null, '', u);
  if (open) {
    kxConnect();
    kxLoadStatus().then(() => { kxLoadResources(); kxInitTerm(); requestAnimationFrame(() => { try { kx.fit?.fit(); } catch {} kx.xt?.focus(); }); });
  }
  if (typeof renderGrid === 'function') renderGrid();
}
VIEWS.kubectl = setKubectl;
$('kxClose').onclick = () => backToDefault();
$('kxStop').onclick = () => { if (kx.cur) kxWsSend({ t: 'stop' }); kx.xt?.focus(); };
$('kxClear').onclick = () => { kx.xt?.clear(); kx.xt?.focus(); };
$('ns').addEventListener('change', () => { if (kx.open) kxPaintBin(); });
if (new URLSearchParams(location.search).get('view') === 'kubectl') setKubectl(true);
