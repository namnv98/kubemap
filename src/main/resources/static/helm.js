'use strict';
/*
 * Helm releases (read-only): list of releases in the current namespace (or all), and for the selected one its
 * resources (click to open them), revision history, values (only fetched on request — they can hold passwords),
 * rendered manifest (Secret values masked by the server) and NOTES. The release opens in the app's shared detail panel
 * (#detail, app.js: same shell, width, push/overlay mode as an object's), with state.panelHelm = its key; a resource
 * opened from it gets a "←" back to the release.
 * Depends on app.js globals: $, esc, state, store, icon, iconKind, kindInfo, currentNs, isAll, showDetailRaw, H, svgI,
 * setPanel, clearDetail, PANEL_RESIZE, panelButtons; actions.js: toast.
 */
const hm = { open: false, list: [], sel: null, detail: null, tab: store.get('helm.tab') || 'resources', q: '', values: null, valuesAll: false, timer: null,
  health: new Set(), page: 0, size: +(store.get('helm.size') || 50), rows: [], cursor: 0, sort: (() => { try { return JSON.parse(store.get('helm.sort') || 'null') || ['updated', -1]; } catch { return ['updated', -1]; } })() };

$('helm').innerHTML = `
  <div class="tl-bar">
    <div class="hm-title"><span class="hm-logo">${HELM_ICON()}</span>Helm releases</div>
    <div class="gv-infow hm-infow" id="hmInfoWrap"><button class="icon-btn sm gv-ibtn" id="hmInfoBtn" aria-expanded="false" aria-controls="hmInfo"
      title="Helm là gì?"><svg class="i" viewBox="0 0 24 24"><circle cx="12" cy="12" r="9"/><path d="M12 11v6M12 7.5v.01"/></svg></button>
      <div class="gv-pop gv-kinfo" id="hmInfo" role="dialog" aria-label="Giải thích Helm" hidden></div></div>
    <div class="search sm"><svg class="i lead" viewBox="0 0 24 24"><circle cx="11" cy="11" r="7"/><path d="M20 20l-3.5-3.5"/></svg>
      <input id="hmQ" type="search" placeholder="Lọc theo tên, chart…" autocomplete="off" aria-label="Lọc release"></div>
    <div class="seg gv-hf" id="hmHealth" role="group" aria-label="Lọc theo trạng thái"></div>
    <span class="tl-sum" id="hmSum"></span>
    <div class="spacer"></div>
    <label class="gv-size">Mỗi trang <select id="hmSize" aria-label="Số dòng mỗi trang">${[25, 50, 100, 200].map(n => `<option value="${n}">${n}</option>`).join('')}</select></label>
    <nav class="gv-pages" id="hmPages" aria-label="Phân trang"></nav>
    <span class="hm-ro" id="hmRo"></span>
    <button class="icon-btn sm" id="hmClose" title="Đóng" aria-label="Đóng Helm"><svg class="i" viewBox="0 0 24 24"><path d="M6 6l12 12M18 6L6 18"/></svg></button>
  </div>
  <div class="hm-body" id="hmBody">
    <div class="hm-list" id="hmList" tabindex="0" aria-label="Release"></div>
  </div>
  <div class="gv-foot"><kbd>j</kbd>/<kbd>k</kbd> di chuyển · <kbd>Enter</kbd> mở chi tiết · <kbd>[</kbd>/<kbd>]</kbd> trang · <kbd>Esc</kbd> đóng chi tiết</div>`;

/* the (i) popover: what Helm, a chart, values, a release and a revision are; same frame as the grid's kind docs (grid.js) */
const HELM_DOC = {
  what: 'Helm là trình quản lý gói cho Kubernetes: thay vì tự viết và apply từng file YAML, bạn cài cả một ứng dụng (nhiều Deployment, Service, ConfigMap…) bằng một lệnh, rồi nâng cấp, rollback hoặc gỡ nó như một khối.',
  terms: [
    ['Chart', 'gói cài đặt: các file YAML mẫu (template) có chỗ trống, kèm values mặc định. Lấy từ một repo Helm hoặc OCI registry.'],
    ['Values', 'các tuỳ chọn bạn đưa khi cài (file -f values.yaml, hoặc --set key=value). Values của bạn ghi đè values mặc định của chart.'],
    ['Render', 'Helm điền values vào template để ra YAML thật, rồi gửi lên cluster.'],
    ['Release', 'một bản đã cài của chart: có tên riêng, nằm trong một namespace, gồm mọi object mà template sinh ra, loại nào cũng được (Deployment, Service, Ingress, ConfigMap, Secret, PVC, RBAC, CRD…). Cùng một chart cài hai lần với hai tên là hai release độc lập.'],
    ['Revision', 'mỗi lần install (revision 1), upgrade hoặc rollback tạo một revision mới, số tăng dần. Rollback về bản 3 không quay lại số 3 mà tạo revision mới có nội dung của bản 3.'],
  ],
  like: 'Như apt hay npm cho Kubernetes: chart là gói, values là các tuỳ chọn khi cài, release là một bản đã cài trên máy.',
  // laid out so no arrow runs through a box (diagram.js draws one elbow per arrow):
  //            Secret        Deployment
  //   Repo → Chart → Release → Service
  //            Values        Loại khác
  graph: { nodes: [['Repo', 'helm repo / OCI registry', 1, 0], ['Chart', 'template + values mặc định', 1, 1], ['Values', 'tuỳ chọn của bạn (-f, --set)', 2, 1],
      ['Release', 'bản đã cài: tên + namespace', 1, 2], ['Secret', 'sh.helm.release.v1.…: values + manifest của mỗi revision', 0, 1],
      ['Deployment', 'hoặc StatefulSet, DaemonSet, Job…', 0, 3], ['Service', 'hoặc Ingress, Gateway…', 1, 3],
      ['Loại khác', 'ConfigMap, Secret, PVC, ServiceAccount, RBAC, HPA, CRD…', 2, 3]],
    edges: [[0, 1, 'tải chart'], [2, 1, 'ghi đè values mặc định'], [1, 3, 'render + cài'], [3, 4, 'lưu lịch sử', 'v'],
      [3, 5, 'gồm', 'v'], [3, 6, 'gồm'], [3, 7, 'gồm', 'v']] },
  use: ['Xem chart, phiên bản chart / app và trạng thái của từng release', 'Xem lịch sử revision, so sánh hai revision, xem values đã dùng, manifest đã render và NOTES',
    'Rollback về revision trước khi bản mới lỗi; gỡ release', 'Cài chart mới từ repo (nút Cài chart), thêm repo có đăng nhập'],
  tips: ['failed: lần install / upgrade gần nhất lỗi, object có thể đã đổi một phần; xem Events của các object rồi rollback về revision deployed gần nhất',
    'pending-upgrade / pending-rollback kéo dài (helm bị ngắt giữa chừng) chặn mọi thao tác sau ("another operation is in progress"): rollback về revision trước. pending-install (lần cài đầu, chưa có bản trước): gỡ release rồi cài lại',
    'Sửa tay object do Helm tạo (kubectl edit) sẽ bị đặt lại ở lần upgrade sau với các trường có trong chart: hãy sửa values rồi upgrade',
    'Values có thể chứa mật khẩu: Kubemap chỉ tải khi bạn bấm xem, và che giá trị Secret trong manifest',
    'Gỡ release xoá các object nó tạo, trừ CRD cài từ thư mục crds/, PVC sinh từ volumeClaimTemplates của StatefulSet và object có annotation helm.sh/resource-policy: keep',
    'Lịch sử lưu mặc định trong Secret (loại helm.sh/release.v1) ở namespace của release; HELM_DRIVER=configmap thì lưu trong ConfigMap',
    'Số revision giữ lại do --history-max quyết định (mặc định 10); revision cũ hơn bị xoá, không rollback về được',
    'App deploy chart bằng Argo CD không có trong danh sách này (xem mục Argo CD bên dưới). HelmRelease của Flux thì chạy Helm thật nên có ở đây'],
  argo: {
    intro: 'Argo CD không chạy helm install: nó chạy helm template để render ra YAML rồi tự apply. Vì vậy không có release, không có Secret lịch sử, helm list không thấy; lịch sử và rollback nằm ở Argo CD (History của Application) và Git. Values được ghi đè trong Application, ở spec.source.helm:',
    map: [['valueFiles', '-f values-prod.yaml', 'Danh sách file values, đường dẫn tính trong repo / chart của source'],
      ['values', '-f (nội dung viết thẳng)', 'Nội dung values viết thẳng vào Application, dạng một chuỗi YAML'],
      ['valuesObject', '-f (nội dung viết thẳng)', 'Như values nhưng là object YAML thật (dễ đọc, dễ diff); có cả hai thì valuesObject thắng'],
      ['parameters', '--set image.tag=1.27.3', 'Từng cặp name / value; ưu tiên cao nhất']],
    order: 'Thứ tự ưu tiên (sau thắng trước): values mặc định của chart → valueFiles → values / valuesObject → parameters.',
    ex: `spec:
  source:
    repoURL: https://charts.bitnami.com/bitnami
    chart: nginx
    targetRevision: 18.1.0
    helm:
      valueFiles:          # ≈ -f
        - values-prod.yaml
      valuesObject:        # values viết thẳng
        replicaCount: 3
      parameters:          # ≈ --set, ưu tiên cao nhất
        - name: image.tag
          value: "1.27.3"`,
  },
  rel: ['Secret', 'Deployment', 'StatefulSet', 'Service', 'ConfigMap', 'CustomResourceDefinition'],
  doc: 'https://helm.sh/docs/intro/using_helm/',
};
hm.info = false;
Object.assign(ICONS, {
  Repo: '<rect x="3" y="4" width="18" height="5" rx="1"/><path d="M5 9v10h14V9M10 13h4"/>',
  Chart: '<path d="M21 8l-9-5-9 5v8l9 5 9-5z"/><path d="M3 8l9 5 9-5M12 13v8"/>',
  Values: '<path d="M4 6h9M17 6h3M4 12h3M11 12h9M4 18h11M19 18h1"/><circle cx="15" cy="6" r="2"/><circle cx="9" cy="12" r="2"/><circle cx="17" cy="18" r="2"/>',
  Release: '<circle cx="12" cy="12" r="3.2"/><circle cx="12" cy="12" r="8"/><path d="M12 1.5v4M12 18.5v4M1.5 12h4M18.5 12h4M4.6 4.6l2.8 2.8M16.6 16.6l2.8 2.8M4.6 19.4l2.8-2.8M16.6 7.4l2.8-2.8"/>',
});
function toggleHelmInfo(on) {
  hm.info = on; $('hmInfo').hidden = !on; $('hmInfoBtn').setAttribute('aria-expanded', String(on));
  if (!on) return;
  const d = HELM_DOC, kinds = (typeof gv !== 'undefined' && gv.infoKinds) || new Map();
  const list = (ic, t, xs) => `<div class="ki-s ki-${ic}">${piHead(ic, t)}<ul>${xs.map(x => `<li>${esc(x)}</li>`).join('')}</ul></div>`;
  const rel = d.rel.map(r => { const tab = kinds.get(r), c = (KINDS[r] || {}).color || 'var(--accent)';
    return tab ? `<button class="ki-rel" data-hkgo="${esc(tab)}" style="--c:${c}" title="Xem danh sách ${esc(r)}">${icon(r)}${esc(r)}</button>`
      : `<span class="ki-rel off" style="--c:${c}">${icon(r)}${esc(r)}</span>`; }).join('');
  const flow = typeof kdHtml === 'function' ? kdHtml(d.graph, 'Release', null) : '';
  $('hmInfo').innerHTML = `<div class="ki-top"><span class="k" style="--c:#0f62fe">${HELM_ICON()}</span>
      <div><b>Helm release</b><span class="ki-tags"><span class="ki-tag">Trình quản lý gói</span><span class="ki-tag">Helm 3</span></span></div>
      <button class="icon-btn sm ki-x" data-hkclose title="Đóng (Esc)" aria-label="Đóng"><svg class="i" viewBox="0 0 24 24"><path d="M6 6l12 12M18 6L6 18"/></svg></button></div>
    <div class="ki-body">
      <p class="ki-what">${esc(d.what)}</p>
      <dl class="hm-terms">${d.terms.map(([t, x]) => `<dt>${esc(t)}</dt><dd>${esc(x)}</dd>`).join('')}</dl>
      ${piLike(d.like)}
      ${flow ? `<div class="ki-s ki-dia">${piHead('dia', 'Cách các phần nối với nhau')}<div class="ki-box hm-dia">${flow}</div></div>` : ''}
      <div class="ki-cols">${list('use', 'Dùng khi', d.use)}${list('tip', 'Lưu ý', d.tips)}</div>
      <div class="ki-s hm-argo"><h4 class="pi-h"><span>Deploy bằng Argo CD thì sao?</span></h4>
        <p>${esc(d.argo.intro)}</p>
        <table class="hm-map"><thead><tr><th>Trong Application</th><th>Tương đương helm</th><th>Ý nghĩa</th></tr></thead>
          <tbody>${d.argo.map.map(([k, h, x]) => `<tr><td><code>${esc(k)}</code></td><td><code>${esc(h)}</code></td><td>${esc(x)}</td></tr>`).join('')}</tbody></table>
        <p class="hm-order">${esc(d.argo.order)}</p>
        <pre class="hm-ex mono">${esc(d.argo.ex)}</pre></div>
      <div class="ki-foot"><div class="ki-s">${piHead('rel', 'Liên quan')}<div class="ki-rels">${rel}</div></div>
        <a class="ki-doc" href="${esc(d.doc)}" target="_blank" rel="noopener">Tài liệu chính thức ${PI_DOC}</a></div>
    </div>`;
  const pop = $('hmInfo'); pop.style.left = '';
  const over = pop.getBoundingClientRect().right - (innerWidth - 12);
  if (over > 0) pop.style.left = -over + 'px';
  if (typeof kdDraw === 'function') requestAnimationFrame(() => kdDraw(pop));
}
document.addEventListener('keydown', e => { if (e.key === 'Escape' && hm.info) { e.stopPropagation(); e.preventDefault(); toggleHelmInfo(false); $('hmInfoBtn').focus(); } }, true);

function HELM_ICON() {
  return '<svg class="i" viewBox="0 0 24 24"><circle cx="12" cy="12" r="3.2"/><circle cx="12" cy="12" r="8"/><path d="M12 1.5v4M12 18.5v4M1.5 12h4M18.5 12h4M4.6 4.6l2.8 2.8M16.6 16.6l2.8 2.8M4.6 19.4l2.8-2.8M16.6 7.4l2.8-2.8"/></svg>';
}

const HM_STATUS = s => (s === 'deployed' ? 'ok' : s === 'failed' ? 'error' : /^pending/.test(s) || s === 'uninstalling' ? 'warn' : 'unknown');
const hmTime = iso => { if (!iso) return NaN; return Date.parse(iso.replace(/(\.\d{3})\d+/, '$1')); };
function hmAgo(iso) {
  const t = hmTime(iso); if (isNaN(t)) return '';
  const s = Math.max(0, Math.round((Date.now() - t) / 1000));
  return s < 60 ? s + 's' : s < 3600 ? Math.floor(s / 60) + 'm' : s < 172800 ? Math.floor(s / 3600) + 'h' : Math.floor(s / 86400) + 'd';
}
const hmKey = r => r.namespace + '/' + r.name;
const statusPill = s => `<span class="hm-st" style="--c:var(--${H(HM_STATUS(s))})">${esc(s || '?')}</span>`;

/* the release list is the grid's table (table.gv-t.dense): sortable columns, status segment with counts, newest first */
const HM_HF = [['ok', 'Deployed'], ['warn', 'Đang chờ'], ['error', 'Lỗi']];
const hmColl = new Intl.Collator('vi', { numeric: true, sensitivity: 'base' });
const HM_COLS = [
  ['name', 'Tên', r => r.name], ['namespace', 'Namespace', r => r.namespace], ['status', 'Trạng thái', r => ({ error: 0, warn: 1, unknown: 2, ok: 3 })[HM_STATUS(r.status)]],
  ['chart', 'Chart', r => r.chart], ['chartVersion', 'Phiên bản chart', r => r.chartVersion, 'opt'], ['appVersion', 'App', r => r.appVersion || '', 'opt'],
  ['revision', 'Revision', r => r.revision, 'num opt'], ['updated', 'Cập nhật', r => hmTime(r.updated) || 0, 'num age'],
];
function renderHelmList() {
  const q = hm.q.toLowerCase();
  const base = hm.list.filter(r => !q || [r.name, r.namespace, r.chart, r.chartVersion, r.appVersion, r.status].some(x => (x || '').toLowerCase().includes(q)));
  const hg = r => { const h = HM_STATUS(r.status); return h === 'unknown' ? 'warn' : h; };
  const hc = { ok: 0, warn: 0, error: 0 }; base.forEach(r => hc[hg(r)]++);
  [...hm.health].forEach(h => { if (!hc[h]) hm.health.delete(h); });
  const list = hm.health.size ? base.filter(r => hm.health.has(hg(r))) : base;
  $('hmHealth').innerHTML = HM_HF.map(([h, l]) => `<button data-hhf="${h}" class="${hm.health.has(h) ? 'on' : ''}" aria-pressed="${hm.health.has(h)}" ${hc[h] ? '' : 'disabled'}>
    <span class="dot" style="background:var(--${h})"></span><span class="hl">${l}<span class="hn">${hc[h]}</span></span></button>`).join('');
  $('hmSum').innerHTML = list.length === hm.list.length ? `${hm.list.length} release` : `<b>${list.length}</b> / ${hm.list.length} release`;
  if (!list.length) {
    $('hmList').innerHTML = `<div class="tl-empty">${hm.list.length ? 'Không có release nào khớp bộ lọc. <button class="linkbtn" data-hclear>Xoá lọc</button>' : 'Không có Helm release nào' + (isAll() ? '' : ' trong namespace này') + '.'}
      <div class="muted">Đọc từ Secret <code>helm.sh/release.v1</code> (và ConfigMap owner=helm nếu dùng HELM_DRIVER=configmap) mà Helm 3 lưu cho mỗi revision.</div></div>`;
    $('hmPages').innerHTML = ''; hm.rows = [];
    return;
  }
  const [sk, sd] = hm.sort, col = HM_COLS.find(c => c[0] === sk) || HM_COLS[7];
  list.sort((a, b) => { const x = col[2](a), y = col[2](b);
    return ((typeof x === 'number' && typeof y === 'number' ? x - y : hmColl.compare(String(x), String(y))) * sd) || hmColl.compare(a.name, b.name); });
  const th = ([k, l, , cls = '']) => { const on = k === col[0];
    return `<th data-hsort="${k}" class="${cls} ${on ? 'on' : ''}" aria-sort="${on ? (sd > 0 ? 'ascending' : 'descending') : 'none'}" title="Bấm để sắp xếp"><span>${l}${on
      ? `<svg class="i so" viewBox="0 0 24 24"><path d="${sd > 0 ? 'M7 14l5-5 5 5' : 'M7 10l5 5 5-5'}"/></svg>` : '<svg class="i so idle" viewBox="0 0 24 24"><path d="M8 10l4-4 4 4M8 14l4 4 4-4"/></svg>'}</span></th>`; };
  // pages, as the grid; the page follows the selected release
  const pages = Math.max(1, Math.ceil(list.length / hm.size));
  if (hm.followSel) { const at = list.findIndex(r => hmKey(r) === hm.sel); if (at >= 0) hm.page = Math.floor(at / hm.size); hm.followSel = false; }
  hm.page = Math.min(hm.page, pages - 1);
  const page = hm.rows = list.slice(hm.page * hm.size, (hm.page + 1) * hm.size);
  const selAt = page.findIndex(r => hmKey(r) === hm.sel);
  hm.cursor = selAt >= 0 ? selAt : Math.min(hm.cursor, page.length - 1);
  const chev = d => `<svg class="i" viewBox="0 0 24 24" aria-hidden="true"><path d="${d}"/></svg>`;
  const pbtn = (p, label, cur, dis, aria) => `<button data-hpage="${p}" class="${cur ? 'on' : ''}" ${dis ? 'disabled' : ''} ${cur ? 'aria-current="page"' : ''} aria-label="${aria || 'Trang ' + label}">${label}</button>`;
  const nums = [];
  for (let p = 0; p < pages; p++) if (p === 0 || p === pages - 1 || Math.abs(p - hm.page) <= 1) nums.push(p); else if (nums[nums.length - 1] !== '…') nums.push('…');
  $('hmPages').innerHTML = pages > 1
    ? `<span class="pinfo"><b>${hm.page * hm.size + 1}–${Math.min(list.length, (hm.page + 1) * hm.size)}</b> / ${list.length}</span><div class="pgrp">`
      + pbtn(hm.page - 1, chev('M15 6l-6 6 6 6'), false, hm.page === 0, 'Trang trước')
      + nums.map(p => (p === '…' ? '<span class="gap">…</span>' : pbtn(p, p + 1, p === hm.page))).join('')
      + pbtn(hm.page + 1, chev('M9 6l6 6-6 6'), false, hm.page >= pages - 1, 'Trang sau') + '</div>' : '';
  $('hmSize').value = String(hm.size);
  const txt = (v, cls = '') => `<td class="txt ${cls}" title="${esc(v || '')}">${v ? `<span class="cv">${esc(v)}</span>` : '<span class="dash">—</span>'}</td>`;
  $('hmList').innerHTML = `<table class="gv-t dense hm-t"><thead><tr>${HM_COLS.map(th).join('')}</tr></thead><tbody>${page.map((r, i) => { const h = H(HM_STATUS(r.status));
    return `<tr data-key="${esc(hmKey(r))}" class="h-${h} ${hm.sel === hmKey(r) ? 'sel' : ''} ${i === hm.cursor ? 'cur' : ''}" aria-selected="${hm.sel === hmKey(r)}">
      <td class="nm"><div class="nmw"><span class="ki" style="--c:#4c8dff">${HELM_ICON()}</span><div class="nmt"><span class="t" title="${esc(r.name)}">${esc(r.name)}</span></div></div></td>
      <td class="txt nsc" title="${esc(r.namespace)}"><span class="cv">${esc(r.namespace)}</span></td>
      <td class="stc"><span class="st" style="--c:var(--${h})" title="${esc(r.status || '')}"><i></i>${esc(r.status || '?')}</span></td>
      ${txt(r.chart)}<td class="txt opt"><span class="cv mono">${esc(r.chartVersion || '')}</span></td><td class="txt opt"><span class="cv mono">${esc(r.appVersion || '—')}</span></td>
      <td class="num opt">${r.revision}</td><td class="num age" title="${esc(r.updated || '')}"><span class="av">${hmAgo(r.updated) || '—'}</span></td></tr>`; }).join('')}</tbody></table>`;
}

/* the release in the shared panel: identity header (+ status, Uninstall), tabs, body; nothing when the panel shows another thing */
const hmHead = (name, ns, extra = '') => `<header class="dp-head">
    <div class="dp-top">
      <div class="tile" style="--c:#4c8dff">${HELM_ICON()}</div>
      <div class="dp-id"><div class="dp-kind">Helm release<span class="ns">${svgI('<path d="M3 7l9-4 9 4-9 4z M3 12l9 4 9-4M3 17l9 4 9-4"/>')}${esc(ns)}</span></div>
        <h2 title="${esc(name)}">${esc(name)}<button class="copy" data-copyname="${esc(name)}" title="Sao chép tên">${svgI('<rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15V5a2 2 0 0 1 2-2h8"/>')}</button></h2></div>
      ${panelButtons()}
    </div>${extra}</header>`;
function helmPanel(inner) {
  const el = $('detail'), same = el.dataset.id === 'helm:' + hm.sel, top = same ? $('dpBody')?.scrollTop : 0;
  el.dataset.id = 'helm:' + hm.sel;
  el.innerHTML = `<div class="dp">${PANEL_RESIZE}${inner}</div>`;
  if (top && $('dpBody')) $('dpBody').scrollTop = top; // live refresh keeps the scroll position
}
function renderHelmDetail(error) {
  if (!hm.sel || state.panelHelm !== hm.sel) return;
  const d = hm.detail, [ns, ...rest] = hm.sel.split('/');
  if (error || !d) { helmPanel(hmHead(rest.join('/'), ns) + `<div class="dp-body" id="dpBody"><div class="tl-empty">${error ? esc(error) : '<span class="spinner"></span>'}</div></div>`); return; }
  const s = d.summary;
  const tabs = [['resources', 'Tài nguyên', d.resources.length], ['history', 'Lịch sử', d.history.length], ['values', 'Values'], ['manifest', 'Manifest'], ['notes', 'Notes']];
  const body = {
    resources: () => {
      const byId = new Map((state.graph?.nodes || []).map(n => [n.id, n]));
      if (!d.resources.length) return `<div class="tl-empty">Manifest không có tài nguyên nào.</div>`;
      return `<div class="hm-res">${d.resources.map(r => {
        const n = byId.get(r.id);
        const st = r.exists === false ? `<span class="hm-miss">không tồn tại</span>` : n ? `<span class="hm-h" style="--c:var(--${H(n.health)})">${esc(n.status || '')}</span>`
          : r.exists === null ? `<span class="muted">không theo dõi</span>` : '';
        return `<button class="hm-r" data-res="${esc(r.id)}" ${r.exists === false ? 'disabled' : ''}>
          <span class="k" style="--c:${kindInfo({ kind: r.kind }).color}">${icon(iconKind({ kind: r.kind }))}</span>
          <span class="nm"><small class="kd">${esc(r.kind)}${r.namespace && r.namespace !== s.namespace ? ` · ${esc(r.namespace)}` : ''}</small>${esc(r.name)}</span>
          <span class="st">${st}</span></button>`;
      }).join('')}</div>`;
    },
    history: () => `<div class="hm-vbar"><button class="btn sm" id="hmCompare" ${d.history.length < 2 ? 'disabled' : ''}>So sánh revision…</button></div>
      <table class="tbl hm-hist"><thead><tr><th>Rev</th><th>Trạng thái</th><th>Chart</th><th>App</th><th>Cập nhật</th><th>Mô tả</th><th></th></tr></thead><tbody>
      ${d.history.map(h => `<tr><td>${h.revision}</td><td>${statusPill(h.status)}</td><td>${esc(h.chart)}-${esc(h.chartVersion)}</td><td>${esc(h.appVersion)}</td>
        <td title="${esc(h.updated)}">${hmAgo(h.updated)} trước</td><td class="desc">${esc(h.description)}</td>
        <td>${hm.canWrite && h.revision !== s.revision ? `<button class="btn sm" data-rollback="${h.revision}">Rollback về rev ${h.revision}</button>` : ''}</td></tr>`).join('')}</tbody></table>`,
    values: () => `<div class="hm-vbar">
        <div class="seg"><button data-vall="0" class="${hm.valuesAll ? '' : 'on'}">Values người dùng</button><button data-vall="1" class="${hm.valuesAll ? 'on' : ''}">Toàn bộ (gộp mặc định của chart)</button></div>
        <select id="hmRev" aria-label="Revision">${d.history.map(h => `<option value="${h.revision}">rev ${h.revision}</option>`).join('')}</select>
        ${hm.values != null ? `<button class="btn sm" data-copy="values">Sao chép</button>` : ''}
      </div>
      ${hm.values == null ? `<div class="hm-reveal"><p>Values có thể chứa mật khẩu hoặc token nên không tự tải.${d.hasUserValues ? '' : ' <span class="muted">(release này không có values người dùng truyền vào)</span>'}</p>
        <button class="btn primary" id="hmShowValues">Hiện values</button></div>`
        : `<pre class="hm-pre">${esc(hm.values)}</pre>`}`,
    manifest: () => `<div class="hm-vbar"><span class="muted">Giá trị trong các Secret đã được ẩn.</span><div class="spacer"></div><button class="btn sm" data-copy="manifest">Sao chép</button></div>
      <pre class="hm-pre">${esc(d.manifest || '(trống)')}</pre>`,
    notes: () => d.notes ? `<pre class="hm-pre">${esc(d.notes)}</pre>` : `<div class="tl-empty">Chart không có NOTES.txt.</div>`,
  };
  if (!tabs.some(t => t[0] === hm.tab)) hm.tab = 'resources';
  helmPanel(hmHead(s.name, s.namespace, `
    <div class="dp-status">
      <span class="pill h" style="--c:var(--${H(HM_STATUS(s.status))})"><i></i>${esc(s.status || '?')}</span>
      <span class="meta" title="Cập nhật ${esc(s.updated || '')}">${svgI('<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>')}${hmAgo(s.updated)}</span>
    </div>
    ${hm.canWrite ? `<div class="dp-tools"><button class="tool danger" id="hmUninstall">${svgI('<path d="M4 7h16M10 11v6M14 11v6M6 7l1 13h10l1-13M9 7V4h6v3"/>')}Uninstall</button></div>` : ''}`)
    + `<nav class="dp-tabs" id="dpTabs" role="tablist">${tabs.map(([id, label, n]) => `<button role="tab" class="dp-tab ${hm.tab === id ? 'on' : ''}" data-htab="${id}" aria-selected="${hm.tab === id}">${label}${n != null ? `<span class="cnt">${n}</span>` : ''}</button>`).join('')}</nav>
    <div class="dp-body" id="dpBody">
    <div class="hm-facts">
      <span><i>Chart</i>${esc(s.chart)}-${esc(s.chartVersion)}</span>${s.appVersion ? `<span><i>App</i>${esc(s.appVersion)}</span>` : ''}
      <span><i>Revision</i>${s.revision}</span><span><i>Cập nhật</i>${hmAgo(s.updated)} trước</span>
      ${d.firstDeployed ? `<span><i>Cài lần đầu</i>${hmAgo(d.firstDeployed)} trước</span>` : ''}<span><i>Lưu trong</i>${esc(s.storage)}</span>
    </div>
    ${s.description ? `<p class="hm-desc">${esc(s.description)}</p>` : ''}
    <div class="hm-tab">${body[hm.tab]()}</div></div>`);
  const rev = $('hmRev'); if (rev && hm.valuesRev) rev.value = hm.valuesRev;
}

async function loadHelm() {
  try {
    const r = await fetch('/api/helm/releases?namespace=' + encodeURIComponent(currentNs()));
    if (!r.ok) throw new Error(r.statusText);
    hm.list = (await r.json()).filter(nsKeep);
    if (hm.sel && !hm.list.some(x => hmKey(x) === hm.sel)) helmSelect(null); // uninstalled / other namespace
    renderHelmList();
    if (typeof renderGrid === 'function') renderGrid(); // release count in the left menu
    if (hm.sel && state.panelHelm === hm.sel) await loadHelmDetail(false);
  } catch (e) {
    $('hmList').innerHTML = `<div class="tl-empty">Không tải được danh sách release: ${esc(e.message)}</div>`;
  }
}

async function loadHelmDetail(reset) {
  const key = hm.sel, [ns, ...rest] = key.split('/');
  const r = await fetch(`/api/helm/release?namespace=${encodeURIComponent(ns)}&name=${encodeURIComponent(rest.join('/'))}`);
  const d = await r.json().catch(() => null);
  if (hm.sel !== key) return; // another release was picked meanwhile
  if (!r.ok || !d) { renderHelmDetail(d?.error || 'Không tải được release'); return; }
  if (reset) { hm.values = null; hm.valuesRev = null; }
  // live refresh: keep the panel as is unless something changed (keeps scroll and text selection)
  if (!reset && JSON.stringify(d) === JSON.stringify(hm.detail)) return;
  hm.detail = d;
  renderHelmDetail();
}

async function loadValues() {
  const [ns, ...rest] = hm.sel.split('/');
  const rev = hm.valuesRev || hm.detail.summary.revision;
  const r = await fetch(`/api/helm/values?namespace=${encodeURIComponent(ns)}&name=${encodeURIComponent(rest.join('/'))}&revision=${rev}&all=${hm.valuesAll}`);
  const d = await r.json().catch(() => ({}));
  if (!r.ok) { toast(d.error || 'Không tải được values', 'err'); return; }
  hm.values = d.yaml;
  hm.valuesRev = rev;
  renderHelmDetail();
}

/* rollback / uninstall go through the helm CLI on the server (write-guarded, audited) */
async function helmAvailability() {
  if (hm.cli !== undefined) return;
  try { hm.cli = await (await fetch('/api/actions/helm/available')).json(); } catch { hm.cli = { available: false }; }
  hm.canWrite = state.writeEnabled && hm.cli.available;
  $('hmRo').textContent = !state.writeEnabled ? 'chỉ xem (writes tắt)' : hm.cli.available ? 'helm ' + hm.cli.version : 'chỉ xem: không tìm thấy helm CLI';
  $('hmRo').title = hm.cli.error || '';
  if (hm.canWrite && typeof helmToolbar === 'function') helmToolbar(); // Repo / Cài chart (helm-install.js)
  renderHelmDetail();
}

async function helmRollback(rev) {
  const s = hm.detail.summary;
  const ok = await confirmAction({ title: `Rollback ${s.name} về revision ${rev}`, ns: s.namespace, confirmLabel: `Rollback → rev ${rev}`,
    body: `<div class="diff"><span class="old">rev ${s.revision}</span> → <span class="new">rev ${rev}</span></div>
      <p>Chạy <code>helm rollback ${esc(s.name)} ${rev} -n ${esc(s.namespace)}</code>: Helm tạo revision mới (${s.revision + 1}) với manifest và values của rev ${rev}, chạy cả hook của chart.</p>` });
  if (!ok) return;
  try { const r = await api('POST', 'helm/rollback', { namespace: s.namespace, name: s.name, revision: rev }); toast(r.message); loadHelmDetail(true); }
  catch (e) { toast(e.message, 'err'); }
}

async function helmUninstall() {
  const s = hm.detail.summary;
  const res = await confirmAction({ title: `Uninstall Helm release ${s.name}`, ns: s.namespace, confirmLabel: 'Uninstall', danger: true, requireText: s.name,
    body: `<p>Chạy <code>helm uninstall ${esc(s.name)} -n ${esc(s.namespace)}</code>: xoá <b>${hm.detail.resources.length}</b> tài nguyên của release (trừ những gì chart đánh dấu giữ lại, ví dụ CRD hay PVC có <code>helm.sh/resource-policy: keep</code>).</p>
      <label class="restart"><input type="checkbox" name="keepHistory"> Giữ lịch sử (<code>--keep-history</code>) để còn rollback được</label>` });
  if (!res) return;
  try { const r = await api('POST', 'helm/uninstall', { namespace: s.namespace, name: s.name, keepHistory: !!res.keepHistory }); toast(r.message); helmSelect(null); loadHelm(); }
  catch (e) { toast(e.message, 'err'); }
}

function setHelm(open) {
  hm.open = open;
  if (open) closeOtherViews('helm');
  $('helm').hidden = !open;
  $('helmBtn').classList.toggle('on', open);
  $('helmBtn').setAttribute('aria-selected', String(open));
  const u = new URL(location);
  if (open) u.searchParams.set('view', 'helm'); else if (u.searchParams.get('view') === 'helm') u.searchParams.delete('view');
  history.replaceState(null, '', u);
  clearInterval(hm.timer);
  if (!open && hm.info) toggleHelmInfo(false);
  if (!open && hm.sel) helmSelect(null); // leaving Helm closes its release panel
  if (open) { helmAvailability(); loadHelm(); hm.timer = setInterval(loadHelm, 10000); }
}

VIEWS.helm = setHelm;
$('helmBtn').onclick = () => { if (!hm.open) setHelm(true); };
$('hmClose').onclick = () => backToDefault();
$('hmQ').addEventListener('input', e => { hm.q = e.target.value.trim(); hm.page = 0; hm.cursor = 0; renderHelmList(); });
$('hmSize').addEventListener('change', e => { hm.size = +e.target.value; store.set('helm.size', String(hm.size)); hm.page = 0; hm.followSel = true; renderHelmList(); });

/* select a release and show it in the shared panel (null: close it) */
async function helmSelect(key) {
  if (hm.sel === key && (!key || state.panelHelm === key)) return;
  const had = state.panelHelm;
  hm.sel = key; hm.detail = null;
  renderHelmList();
  if (!key) { if (had || state.panelBack) clearDetail(); return; } // also a resource opened from the release
  openHelmPanel();
  await loadHelmDetail(true);
}
function openHelmPanel() {
  state.selected = null; state.panelNs = null; state.panelBack = null; state.panelHelm = hm.sel;
  if (typeof cy !== 'undefined') cy.$(':selected').unselect();
  setPanel(true);
  renderHelmDetail();
}
/* the panel was closed from its side (×, Esc, background click, or another release / object replaced it and was closed) */
function helmPanelClosed() {
  if (!hm.sel) return;
  hm.sel = null; hm.detail = null;
  if (hm.open) renderHelmList();
}
/* keyboard, as the grid: j/k move (the open panel follows), Enter opens, [ ] page, Esc closes the panel */
document.addEventListener('keydown', e => {
  if (!hm.open || e.ctrlKey || e.metaKey || e.altKey || !$('modal').hidden || (typeof hr !== 'undefined' && hr.mode === 'repo')) return;
  const ae = document.activeElement;
  if (['INPUT', 'SELECT', 'TEXTAREA'].includes(ae?.tagName) || ae?.isContentEditable || ae?.closest?.('#detail')) return;
  const move = d => { if (!hm.rows.length) return; hm.cursor = Math.max(0, Math.min(hm.rows.length - 1, hm.cursor + d));
    if (hm.sel) helmSelect(hmKey(hm.rows[hm.cursor])); else renderHelmList();
    $('hmList').querySelector('tr.cur')?.scrollIntoView({ block: 'nearest' }); };
  const k = { j: 1, ArrowDown: 1, k: -1, ArrowUp: -1, g: -1e9, G: 1e9 }[e.key];
  if (k) { e.preventDefault(); e.stopImmediatePropagation(); move(k); return; }
  if (e.key === '[' || e.key === ']') { e.preventDefault(); e.stopImmediatePropagation(); hm.page = Math.max(0, hm.page + (e.key === ']' ? 1 : -1)); hm.cursor = 0; renderHelmList(); return; }
  if (e.key === 'Enter' && hm.rows[hm.cursor]) { e.preventDefault(); e.stopImmediatePropagation(); helmSelect(hmKey(hm.rows[hm.cursor])); return; }
  if (e.key === 'Escape' && hm.sel) { e.preventDefault(); e.stopImmediatePropagation(); helmSelect(null); }
}, true);
$('helm').addEventListener('click', async e => {
  if (e.target.closest('#hmInfoBtn')) { toggleHelmInfo(!hm.info); return; }
  if (e.target.closest('[data-hkclose]')) { toggleHelmInfo(false); $('hmInfoBtn').focus(); return; }
  const hk = e.target.closest('[data-hkgo]');
  if (hk) { toggleHelmInfo(false); setGrid(true); gridKind(hk.dataset.hkgo); return; }
  if (hm.info && !e.target.closest('#hmInfoWrap')) toggleHelmInfo(false);
  const th = e.target.closest('th[data-hsort]');
  if (th) { const k = th.dataset.hsort; hm.sort = [k, hm.sort[0] === k ? -hm.sort[1] : (k === 'updated' ? -1 : 1)]; store.set('helm.sort', JSON.stringify(hm.sort)); renderHelmList(); return; }
  const hf = e.target.closest('[data-hhf]');
  if (hf) { const h = hf.dataset.hhf; hm.health.has(h) ? hm.health.delete(h) : hm.health.add(h); renderHelmList(); return; }
  if (e.target.closest('[data-hclear]')) { hm.q = ''; $('hmQ').value = ''; hm.health.clear(); renderHelmList(); return; }
  const pg = e.target.closest('[data-hpage]');
  if (pg) { hm.page = +pg.dataset.hpage; hm.cursor = 0; renderHelmList(); return; }
  const it = e.target.closest('#hmList tr[data-key]');
  if (it) { hm.cursor = hm.rows.findIndex(r => hmKey(r) === it.dataset.key); helmSelect(it.dataset.key); return; }
});
/* the release's own controls, in the shared panel */
$('detail').addEventListener('click', async e => {
  if (!state.panelHelm || !hm.detail) return;
  const t = e.target.closest('[data-htab]');
  if (t) { hm.tab = t.dataset.htab; store.set('helm.tab', hm.tab); renderHelmDetail(); if ($('dpBody')) $('dpBody').scrollTop = 0; return; }
  if (e.target.closest('#hmShowValues')) { loadValues(); return; }
  const rb = e.target.closest('[data-rollback]');
  if (rb) { helmRollback(+rb.dataset.rollback); return; }
  if (e.target.closest('#hmUninstall')) { helmUninstall(); return; }
  if (e.target.closest('#hmCompare')) { compareHelmRevisions(hm.detail.summary.namespace, hm.detail.summary.name, hm.detail.history); return; }
  const va = e.target.closest('[data-vall]');
  if (va) { hm.valuesAll = va.dataset.vall === '1'; if (hm.values != null) loadValues(); else renderHelmDetail(); return; }
  const cp = e.target.closest('[data-copy]');
  if (cp) {
    const text = cp.dataset.copy === 'values' ? hm.values : hm.detail.manifest;
    try { await navigator.clipboard.writeText(text); toast('Đã sao chép'); } catch { toast('Không sao chép được', 'err'); }
    return;
  }
  const res = e.target.closest('[data-res]');
  if (res) {
    const r = hm.detail.resources.find(x => x.id === res.dataset.res);
    const n = state.graph?.nodes.find(x => x.id === r.id) || { id: r.id, kind: r.kind, name: r.name, namespace: r.namespace, health: 'unknown', status: '', info: {}, labels: {} };
    const key = hm.sel, label = hm.detail.summary.name;
    showDetailRaw(n, false, { back: { label, go: () => { if (hm.sel === key && hm.detail) { openHelmPanel(); loadHelmDetail(false); } else helmSelect(key); } } });
  }
});
$('detail').addEventListener('change', e => {
  if (state.panelHelm && e.target.id === 'hmRev') { hm.valuesRev = +e.target.value; if (hm.values != null) loadValues(); }
});
$('ns').addEventListener('change', () => { if (hm.open) { helmSelect(null); loadHelm(); } });
if (new URLSearchParams(location.search).get('view') === 'helm') setHelm(true);
