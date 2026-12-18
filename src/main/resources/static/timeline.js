'use strict';
/*
 * Events: what is wrong right now (live objects), summary numbers, the event count over time, the warning reasons
 * (click = filter) and a sortable table, one row per event series; click a row for the full message and what to do.
 * Depends on app.js globals: $, esc, state, store, icon, iconKind, kindInfo, currentNs, isAll, showDetailRaw.
 */
/* full-canvas views (timeline, helm, security…): opening one closes the others */
const VIEWS = {};
function closeOtherViews(name) { for (const [k, set] of Object.entries(VIEWS)) if (k !== name) set(false); }
/* closing a view returns to the default one, the grid (the graph is opened explicitly: "1", ":graph", ?view=graph) */
function backToDefault() { if (VIEWS.grid) VIEWS.grid(true); }

const tl = { open: false, range: +(store.get('tl.range') || 3600), type: store.get('tl.type') || 'all', q: '', data: null, timer: null, now: 0 };
const TL_RANGES = [[900, '15 phút'], [3600, '1 giờ'], [10800, '3 giờ'], [0, 'Tất cả']];
const TL_BUCKETS = 72;

$('timeline').innerHTML = `
  <div class="tl-bar">
    <div class="hm-title"><span class="hm-logo tl"><svg class="i" viewBox="0 0 24 24"><path d="M3 12h4l3-7 4 14 3-7h4"/></svg></span>Sự kiện</div>
    <div class="search sm"><svg class="i lead" viewBox="0 0 24 24"><circle cx="11" cy="11" r="7"/><path d="M20 20l-3.5-3.5"/></svg>
      <input id="tlQ" type="search" placeholder="Lọc theo tên, lỗi, nội dung…" autocomplete="off" aria-label="Lọc event"></div>
    <div class="seg" role="group" aria-label="Khoảng thời gian">${TL_RANGES.map(([s, l]) => `<button data-range="${s}">${l}</button>`).join('')}</div>
    <div class="seg" role="group" aria-label="Loại event">
      <button data-type="all">Tất cả</button><button data-type="Warning"><i class="dot warn"></i>Chỉ Warning</button>
    </div>
    <span class="tl-sum" id="tlSum"></span>
    <div class="spacer"></div>
    ${kcButton(() => { const ns = currentNs(); return `kubectl events ${ns && ns !== '*' && ns !== CLUSTER ? kcNs(ns).trim() : '-A'}${tl.type === 'Warning' ? ' --types=Warning' : ''}`; }, 'btn sm', true, true)}
    <button class="icon-btn sm" id="tlClose" title="Đóng" aria-label="Đóng timeline"><svg class="i" viewBox="0 0 24 24"><path d="M6 6l12 12M18 6L6 18"/></svg></button>
  </div>
  <div class="ev-scroll" id="tlScroll">
    <div class="ev-verdict" id="tlVerdict"></div>
    <div class="te-state" id="tlState"></div>
    <div class="ev-top" id="tlTop"></div>
    <div class="ev-list" id="tlRows"></div>
  </div>
  <div class="tl-tip" id="tlTip" hidden></div>`;
tl.reason = null;
tl.exp = new Map();
tl.sort = store.get('tl.sort') || 'last'; tl.dir = +(store.get('tl.dir') || -1);
tl.openRow = null;


/* node filter from the node bar: the node itself, its pods and what owns / routes to them */
function tlNodeScope() {
  if (!state.nodeFocus || typeof podsOnNode !== 'function') return null;
  const s = upstreamOf(podsOnNode(state.nodeFocus));
  s.add(state.nodeFocus);
  return s;
}


const tlAgo = ms => {
  const s = Math.max(0, Math.round((tl.now - ms) / 1000));
  return s < 60 ? s + 's' : s < 3600 ? Math.floor(s / 60) + 'm' + (s % 60 && s < 600 ? (s % 60) + 's' : '') : Math.floor(s / 3600) + 'h' + (Math.floor(s / 60) % 60 ? (Math.floor(s / 60) % 60) + 'm' : '');
};
const tlClock = ms => new Date(ms).toLocaleTimeString(LOCALE, { hour: '2-digit', minute: '2-digit' });
const tlNum = n => n.toLocaleString(LOCALE);
const tlShort = n => n >= 10000 ? Math.round(n / 1000) + 'k' : n >= 1000 ? (n / 1000).toFixed(1).replace('.0', '') + 'k' : String(n);
/* still happening: last seen within two minutes */
/* still going on: seen within 2 minutes, or within 1.5× its own average repeat interval (Kubernetes reports repeats in
 * batches, an event repeating every 5 minutes must not flicker in and out), capped at 30 minutes */
const tlLiveWin = e => Math.max(120000, Math.min(e.count > 1 ? 1.5 * (e.last - e.first) / (e.count - 1) : 0, 1800000));
const tlLive = e => tl.now - e.last < tlLiveWin(e) && (e.count > 1 || e.type === 'Warning');

/* the object an event belongs under: follow "owns" edges up (Pod → ReplicaSet → Deployment, Pod → Job → CronJob);
 * objects already gone from the cluster (finished CronJob pods…) are matched by name instead */
function tlRootOf(id, kind, ns, name, known) {
  const owners = tl.owners;
  let cur = id;
  for (let i = 0; i < 6 && owners.has(cur); i++) cur = owners.get(cur);
  if (cur !== id) return cur;
  const has = (k, n) => known.has(`${k}/${ns}/${n}`);
  const strip = (n, re) => (re.test(n) ? n.replace(re, '') : null);
  if (kind === 'Pod') {
    const parent = strip(name, /-[a-z0-9]{5}$/);
    if (parent) {
      if (has('Job', parent)) return tlRootOf(`Job/${ns}/${parent}`, 'Job', ns, parent, known);
      if (has('ReplicaSet', parent)) return tlRootOf(`ReplicaSet/${ns}/${parent}`, 'ReplicaSet', ns, parent, known);
      const cj = strip(parent, /-\d{6,}$/); if (cj && has('CronJob', cj)) return `CronJob/${ns}/${cj}`;
      const dep = strip(parent, /-[a-z0-9]{6,10}$/); if (dep && has('Deployment', dep)) return `Deployment/${ns}/${dep}`;
    }
    const sts = strip(name, /-\d+$/); if (sts && has('StatefulSet', sts)) return `StatefulSet/${ns}/${sts}`;
  }
  if (kind === 'Job') { const cj = strip(name, /-\d{6,}$/); if (cj && has('CronJob', cj)) return `CronJob/${ns}/${cj}`; }
  if (kind === 'ReplicaSet') { const dep = strip(name, /-[a-z0-9]{6,10}$/); if (dep && has('Deployment', dep)) return `Deployment/${ns}/${dep}`; }
  return id;
}

/* reason chips: "BackOff ×13 324" — warnings first, then by how often */
function tlReasons(evs, max = 3) {
  const by = new Map();
  evs.forEach(e => { const k = e.type + '|' + e.reason; const r = by.get(k) || by.set(k, { reason: e.reason, w: e.type === 'Warning', n: 0, live: false }).get(k); r.n += e.count; r.live = r.live || tlLive(e); });
  const list = [...by.values()].sort((a, b) => b.w - a.w || b.n - a.n);
  const shown = list.slice(0, max).map(r => `<span class="te-rc ${r.w ? 'w' : ''}" title="${esc(r.reason)}: ${tlNum(r.n)} lần">${esc(r.reason)}${r.n > 1 ? ` <b>×${tlShort(r.n)}</b>` : ''}</span>`).join('');
  return shown + (list.length > max ? `<span class="te-rc more">+${list.length - max}</span>` : '');
}

/* ---- "Tình trạng hiện tại": what is wrong right now, read from the live objects (not from events, which can be
 * missing, late or expired): data/connection problems, unhealthy pods grouped by their app, workloads short of replicas */
const POD_STATE = {
  Terminating: ['đang bị xoá', 'Thường do vừa scale xuống hoặc cập nhật phiên bản. Kéo dài quá vài phút: node phản hồi chậm hoặc pod bị kẹt finalizer.'],
  Pending: ['chưa chạy được (Pending)', 'Chưa được xếp lên node: thường do cluster thiếu CPU/RAM so với requests, node bị taint, nodeSelector/affinity không khớp hoặc PVC chưa sẵn sàng.'],
  ContainerCreating: ['đang khởi tạo', 'Đang tải image hoặc gắn volume; kéo dài lâu: image lớn, registry chậm hoặc volume lỗi.'],
  CrashLoopBackOff: ['khởi động lại liên tục', 'Container khởi động rồi dừng/crash lặp lại; kubelet chờ lâu dần (10s, 20s, 40s… tối đa 5 phút) trước khi chạy lại — xem log lần chạy trước (--previous).'],
  ImagePullBackOff: ['không tải được image', 'Sai tên/tag image, hoặc registry private mà thiếu imagePullSecrets; Kubernetes thử lại với độ trễ tăng dần (tối đa 5 phút).'],
  ErrImagePull: ['không tải được image', 'Sai tên/tag image, hoặc thiếu quyền truy cập registry.'],
  CreateContainerConfigError: ['thiếu cấu hình', 'Thiếu ConfigMap/Secret (hoặc key trong đó) mà container tham chiếu và không đánh dấu optional.'],
  OOMKilled: ['hết bộ nhớ', 'Container dùng quá giới hạn RAM nên bị kill — tăng memory limit hoặc sửa rò rỉ bộ nhớ.'],
  Error: ['bị lỗi', 'Container thoát với mã lỗi — xem log.'],
  Evicted: ['bị đẩy khỏi node', 'Node thiếu tài nguyên (RAM / đĩa / PID) nên kubelet đuổi pod, pod chuyển sang Failed.'],
  Unknown: ['mất liên lạc', 'Không nhận được trạng thái từ node — node có thể đang gặp sự cố.'],
};
const podStateOf = n => POD_STATE[n.status] ? n.status : n.health === 'error' ? 'Error' : n.health === 'warn' && n.status !== 'Running' ? (n.status || 'Unknown') : null;
function renderState() {
  const box = $('tlState');
  if (!box) return;
  const g = state.graph, out = [];
  tl.stateSum = { bad: [], warn: [], dataIssue: null };
  // 1. data problems first: everything below may be incomplete
  const warns = [...(g?.warnings || [])];
  if (tl.error) warns.unshift('Không tải được sự kiện: ' + tl.error);
  if (warns.length) {
    const slow = warns.some(w => /timeout|exceeded/i.test(w));
    tl.stateSum.dataIssue = { slow, warns };
    out.push(`<div class="st-item bad"><i class="ic">!</i><div><b>${slow ? 'API server của cluster đang phản hồi chậm / quá tải' : 'Không lấy đủ dữ liệu từ cluster'}</b>
      <p>${slow ? 'Một số yêu cầu hết thời gian chờ (10 giây). Danh sách sự kiện và số liệu bên dưới có thể thiếu hoặc cũ — ' : ''}đang tự thử lại.</p>
      <details><summary>Chi tiết</summary><ul>${warns.map(w => `<li><code>${esc(w)}</code></li>`).join('')}</ul></details></div></div>`);
  }
  if (g) {
    const scope = tlNodeScope();
    const nodes = g.nodes.filter(n => !n.missing && nsKeep(n) && (isAll() || !n.namespace || n.namespace === currentNs()) && (!scope || scope.has(n.id)));
    tl.owners = new Map((g.edges || []).filter(e => e.type === 'owns').map(e => [e.target, e.source]));
    const known = new Set(g.nodes.map(n => n.id));
    // 2. unhealthy pods, per app
    const apps = new Map();
    nodes.filter(n => n.kind === 'Pod').forEach(p => {
      const st = podStateOf(p); if (!st) return;
      const root = tlRootOf(p.id, p.kind, p.namespace, p.name, known);
      const a = apps.get(root) || apps.set(root, { root, n: 0, by: new Map() }).get(root);
      a.n++; a.by.set(st, (a.by.get(st) || 0) + 1);
    });
    [...apps.values()].sort((a, b) => b.n - a.n).slice(0, 6).forEach(a => {
      const [k, ns, ...rest] = a.root.split('/'), states = [...a.by.entries()].sort((x, y) => y[1] - x[1]);
      const bad = states.some(([st]) => !['Terminating', 'ContainerCreating', 'Pending'].includes(st));
      const [top] = states[0];
      tl.stateSum[bad ? 'bad' : 'warn'].push({ id: a.root, name: rest.join('/'), kind: k, ns, what: `${a.n} pod ${(POD_STATE[top] || [top])[0]}`,
        badges: states.map(([st, c]) => [`${c} pod ${(POD_STATE[st] || [st])[0]}`, ['Terminating', 'ContainerCreating', 'Pending'].includes(st) ? 'w' : 'e']),
        text: (POD_STATE[top] || ['', 'Pod ở trạng thái ' + top + '.'])[1] });
      out.push(`<div class="st-item ${bad ? 'bad' : 'warn'}" data-goto="${esc(a.root)}"><i class="ic">${bad ? '!' : '…'}</i><div>
        <b>${esc(rest.join('/'))} <span class="k">${esc(k)}${isAll() && ns ? ' · ' + esc(ns) : ''}</span></b>
        <span class="cnts">${states.map(([st, c]) => `<span class="c ${['Terminating', 'ContainerCreating', 'Pending'].includes(st) ? 'w' : 'e'}">${c} pod ${esc((POD_STATE[st] || [st])[0])}</span>`).join('')}</span>
        <p>${esc((POD_STATE[top] || ['', 'Pod ở trạng thái ' + top + '.'])[1])}</p></div></div>`);
    });
    if (apps.size > 6) out.push(`<div class="st-more">+${apps.size - 6} ứng dụng khác có pod bất thường</div>`);
    // 3. workloads short of replicas (not already listed above)
    nodes.filter(n => ['Deployment', 'StatefulSet'].includes(n.kind) && !apps.has(n.id)).forEach(w => {
      const m = /^(\d+)\/(\d+)$/.exec(w.status || ''); if (!m || +m[1] >= +m[2]) return;
      tl.stateSum.warn.push({ id: w.id, name: w.name, kind: w.kind, ns: w.namespace, what: `${m[1]}/${m[2]} replica`, badges: [[`${m[1]}/${m[2]} replica sẵn sàng`, 'w']],
        text: 'Chưa đủ số bản chạy mong muốn: đang khởi động, đang cập nhật, hoặc thiếu tài nguyên.' });
      out.push(`<div class="st-item warn" data-goto="${esc(w.id)}"><i class="ic">…</i><div><b>${esc(w.name)} <span class="k">${esc(w.kind)}${isAll() && w.namespace ? ' · ' + esc(w.namespace) : ''}</span></b>
        <span class="cnts"><span class="c w">${m[1]}/${m[2]} replica sẵn sàng</span></span><p>Chưa đủ số bản chạy mong muốn — đang khởi động, đang cập nhật, hoặc thiếu tài nguyên.</p></div></div>`);
    });
  }
  box.innerHTML = ''; tlIncident(); return;
  box.innerHTML = `<div class="te-card st-card ${out.length ? '' : 'ok'}"><div class="te-ct">Tình trạng hiện tại <span class="muted">theo trạng thái thật của tài nguyên, cập nhật liên tục</span></div>
    ${out.length ? `<div class="st-list">${out.join('')}</div>` : '<span class="te-ok"><svg class="i" viewBox="0 0 24 24"><path d="M5 12l5 5L20 7"/></svg>Mọi pod và workload đang chạy bình thường</span>'}</div>`;
}

/* incident panel: the verdict, then every current problem as compact rows (live state first, then warnings still
 * repeating), each with what it means and a way in (open the object / filter the table) */
function tlIncident() {
  const box = $('tlVerdict'); if (!box) return;
  const ss = tl.stateSum || { bad: [], warn: [] }, li = tl.liveInfo || { liveWarn: [], byImpact: [], warnN: 0 };
  const byReason = new Map();
  li.liveWarn.forEach(r => { const x = byReason.get(r.e.reason) || byReason.set(r.e.reason, { reason: r.e.reason, objs: [], n: 0, msg: r.e.message, rows: [] }).get(r.e.reason); x.objs.push(r.o.name); x.n += r.e.count; x.rows.push(r); });
  // one cause, several reasons (kubelet logs FreeDiskSpaceFailed and ImageGCFailed with the same text): one row
  const norm = m => String(m || '').replace(/\d+(\.\d+)?/g, '#').trim();
  const merged = new Map();
  [...byReason.values()].forEach(x => { const k = norm(x.msg) + '|' + [...new Set(x.objs)].sort().join(','); const m = merged.get(k);
    if (m && norm(x.msg)) { m.reasons.push(x.reason); m.n += x.n; m.rows.push(...x.rows); } else merged.set(k, { ...x, reasons: [x.reason], rows: [...x.rows] }); });
  const live = [...merged.values()].sort((a, b) => b.objs.length - a.objs.length || b.n - a.n);
  const level = ss.bad.length || live.length ? 'e' : ss.warn.length || li.warnN ? 'w' : 'ok';
  const head = level === 'ok' ? (li.noData ? 'Chưa đọc được sự kiện: không kết luận được' : 'Cụm đang ổn')
    : level === 'e' ? 'Đang có vấn đề cần xử lý' : ss.warn.length ? 'Có tài nguyên đang chờ' : 'Có cảnh báo gần đây, hiện không còn lặp';
  const parts = [ss.bad.length && `${ss.bad.length} ứng dụng lỗi`, li.liveWarn.length && `${li.liveWarn.length} cảnh báo đang lặp`, ss.warn.length && `${ss.warn.length} đang chờ`].filter(Boolean);
  const sub = level === 'ok' ? (li.noData ? '' : 'Không có pod lỗi, workload thiếu replica hay cảnh báo đang lặp') : parts.join(' · ');
  const row = (lv, title, meta, badges, text, act, key, detail) => {
    const open = key && tl.ixOpen === key;
    return `<div class="ix-r ${lv} ${open ? 'open' : ''}"><span class="ix-d"></span><div class="ix-m"><div class="ix-h"><b>${title}</b>${meta ? `<span class="ix-k">${meta}</span>` : ''}${badges}</div>
      <p>${text}</p></div>${key ? `<button class="btn sm ix-a ix-dt" data-ixopen="${esc(key)}" aria-expanded="${open}">Chi tiết<svg class="i" viewBox="0 0 24 24"><path d="M6 9l6 6 6-6"/></svg></button>` : ''}${act}</div>
      ${open ? `<div class="ix-x">${detail()}</div>` : ''}`;
  };
  const badge = ([t, c]) => `<span class="ix-b ${c}">${esc(t)}</span>`;
  const rows = [];
  if (ss.dataIssue) rows.push(row('e', ss.dataIssue.slow ? 'API server của cluster đang phản hồi chậm' : 'Không lấy đủ dữ liệu từ cluster', '', '',
    esc((ss.dataIssue.slow ? 'Một số yêu cầu hết thời gian chờ: số liệu bên dưới có thể thiếu hoặc cũ. ' : '') + 'Đang tự thử lại. ' + ss.dataIssue.warns.slice(0, 2).join(' · ')), ''));
  const st = (x, lv) => row(lv, esc(x.name), esc(x.kind + (isAll() && x.ns ? ' · ' + x.ns : '')), (x.badges || []).map(badge).join(''), tlCauseLine(x),
    `<button class="btn sm ix-a" data-goto="${esc(x.id)}">Xem</button>`, 's:' + x.id, () => tlStateDetail(x));
  ss.bad.forEach(x => rows.push(st(x, 'e')));
  live.forEach(x => rows.push(row('e', x.reasons.map(esc).join(' <span class="ix-plus">+</span> '), esc([...new Set(x.objs)].slice(0, 3).join(', ') + (x.objs.length > 3 ? ` +${x.objs.length - 3}` : '')),
    `<span class="ix-b e live">đang lặp · ×${tlShort(x.n)}</span>`, (() => { const h = tlHint(x.msg)[0], c = h && /<b>([^<]+)<\/b>/.exec(h)?.[1];
      const t = esc(x.reasons.length > 1 ? x.msg || '' : REASON_VI[x.reason] || x.msg || '');
      return c ? `<span class="ix-cause">Nguyên nhân: ${esc(c.replace(/\.$/, ''))}</span> · ${t}` : t; })(),
    `<button class="btn sm ix-a" data-reason="${esc(x.reasons[0])}">Lọc</button>`, 'r:' + x.reasons.join('+'), () => tlWarnDetail(x))));
  ss.warn.forEach(x => rows.push(st(x, 'w')));
  const MAX = 6;
  const IC = { e: '<path d="M10.3 3.9L1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0z"/><path d="M12 9v4M12 17h.01"/>',
    w: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>', ok: '<circle cx="12" cy="12" r="9"/><path d="M8 12.5l2.8 2.8L16 10"/>' };
  box.innerHTML = `<div class="te-card ix ix-${level}"><div class="ix-top"><span class="ix-ic"><svg class="i" viewBox="0 0 24 24">${IC[level]}</svg></span>
      <div class="ix-tt"><b>${head}</b>${sub ? `<span>${esc(sub)}</span>` : ''}</div>
      ${li.oldest ? `<span class="ix-t">dữ liệu sự kiện từ ${tlWhen(li.oldest, li.now)} · cập nhật ${tlClock(li.now)}</span>` : ''}</div>
    ${rows.length ? `<div class="ix-l">${rows.slice(0, tl.ixAll ? 99 : MAX).join('')}</div>${rows.length > MAX ? `<button class="linkbtn ix-more" data-ixall>${tl.ixAll ? 'Thu gọn' : `Xem thêm ${rows.length - MAX} vấn đề`}</button>` : ''}` : ''}</div>`;
}

/* the detail under an incident row: a warning group (meaning, raw messages, causes & fixes, the objects with their numbers) */
function tlEvTable(rs, withReason) {
  return `<div class="ix-xtw"><table class="ix-xt"><thead><tr>${withReason ? '<th>Lý do</th>' : ''}<th>Đối tượng</th><th>Nội dung</th><th class="r">Số lần</th><th class="r">Lần đầu</th><th class="r">Lần cuối</th><th class="r">Tần suất</th><th></th></tr></thead><tbody>
    ${rs.slice(0, 12).map(r => `<tr>${withReason ? `<td><b class="${r.e.type === 'Warning' ? 'w' : ''}">${esc(r.e.reason)}</b></td>` : ''}<td><b>${esc(r.o.name)}</b><small>${esc(r.o.kind || '')}${r.o.ns ? ' · ' + esc(r.o.ns) : ''}</small></td>
      <td class="msg" title="${esc(r.e.message || '')}">${esc(r.e.message || '—')}</td>
      <td class="r"><b>${tlNum(r.e.count)}</b></td><td class="r">${tlAgo(r.e.first)}<small>${tlClock(r.e.first)}</small></td><td class="r">${tlAgo(r.e.last)}<small>${tlClock(r.e.last)}</small></td>
      <td class="r">${r.e.count > 1 ? tlRate(r.e) : '—'}</td><td class="r">${r.o.id ? `<button class="linkbtn" data-goto2="${esc(r.o.id)}">Xem</button>` : ''}</td></tr>`).join('')}</tbody></table></div>
    ${rs.length > 12 ? `<div class="muted ix-xm">+${rs.length - 12} dòng nữa trong bảng bên dưới</div>` : ''}`;
}
function tlWarnDetail(x) {
  const msgs = new Map(); x.rows.forEach(r => msgs.set(r.e.message, (msgs.get(r.e.message) || 0) + r.e.count));
  const hints = [...new Set([...msgs.keys()].flatMap(tlHint))];
  return `<div class="ix-xg">
      <div><h5>Ý nghĩa</h5>${x.reasons.map(rs => `<p><b>${esc(rs)}</b>: ${esc(REASON_VI[rs] || 'Cảnh báo do Kubernetes ghi lại, xem nội dung bên dưới.')}</p>`).join('')}</div>
      <div><h5>Nguyên nhân & cách xử lý</h5>${hints.length ? `<ul>${hints.map(h => `<li>${h}</li>`).join('')}</ul>` : '<p class="muted">Chưa có gợi ý cho thông báo này: xem nội dung gốc bên dưới.</p>'}</div></div>
    <h5>Thông báo gốc</h5><ul class="ix-msgs">${[...msgs.entries()].sort((a, b) => b[1] - a[1]).slice(0, 4).map(([m, n]) => `<li><span class="n">×${tlShort(n)}</span><code>${esc(m || '—')}</code></li>`).join('')}</ul>
    <h5>Đối tượng bị ảnh hưởng</h5>${tlEvTable(x.rows, x.reasons.length > 1)}
    <div class="ix-xa"><button class="btn sm" data-reason="${esc(x.reasons[0])}">Xem tất cả trong bảng sự kiện</button></div>`;
}
/* the events of a live-state item: its own and its pods' (usually the cause), warnings first */
function tlRelated(x) {
  return (tl.liveInfo?.rows || []).filter(r => r.o.id === x.id || (tl.owners && (tl.owners.get(r.o.id) === x.id || tl.owners.get(tl.owners.get(r.o.id)) === x.id)))
    .sort((a, b) => (b.e.type === 'Warning') - (a.e.type === 'Warning') || b.e.last - a.e.last);
}
/* the one-line text of a live-state row: the cause found in its events when there is one, else what the state means */
function tlCause(x) {
  for (const r of tlRelated(x)) { const h = tlHint(r.e.message)[0], c = h && /<b>([^<]+)<\/b>/.exec(h)?.[1]; if (c) return { title: c.replace(/\.$/, ''), row: r }; }
  return null;
}
/* the state in a few words ("Chưa được xếp lên node"), without the list of usual suspects that follows the colon */
const tlStateShort = x => (x.text || '').split(':')[0].replace(/\.$/, '');
function tlCauseLine(x) {
  const c = tlCause(x);
  return c ? `<span class="ix-cause">Nguyên nhân: ${esc(c.title)}</span> · ${esc(tlStateShort(x))}` : esc(x.text || '');
}
/* the detail under a live-state row: what the state means, and the events of that object / its pods (usually the cause) */
function tlStateDetail(x) {
  const rows = tlRelated(x);
  const hints = [...new Set(rows.flatMap(r => tlHint(r.e.message)))];
  return `<div class="ix-xg">
      <div><h5>Trạng thái</h5>${(() => { const c = tlCause(x); if (!c) return `<p>${esc(x.text || '')}</p>`;
        return `<p>${esc(tlStateShort(x))}. Theo sự kiện <b>${esc(c.row.e.reason)}</b> của ${esc((c.row.o.kind || '').toLowerCase())} <b>${esc(c.row.o.name)}</b>:</p>
          <code class="ix-quote">${esc(c.row.e.message || '')}</code>`; })()}</div>
      <div><h5>Nguyên nhân & cách xử lý</h5>${hints.length ? `<ul>${hints.map(h => `<li>${h}</li>`).join('')}</ul>` : '<p class="muted">Xem các sự kiện liên quan bên dưới, hoặc mở đối tượng để xem log và mô tả.</p>'}</div></div>
    <h5>Sự kiện liên quan ${rows.length ? `<span class="muted">${rows.length}</span>` : ''}</h5>
    ${rows.length ? tlEvTable(rows, true) : '<p class="muted">Không có sự kiện nào của đối tượng này trong khoảng đang xem (sự kiện có thể đã hết hạn).</p>'}
    <div class="ix-xa"><button class="btn sm" data-goto="${esc(x.id)}">Mở ${esc(x.name)}</button></div>`;
}

/* what a warning reason means, in plain words, and the raw messages behind it (numbers / names folded so that
 * "0/3 nodes are available: 3 Insufficient cpu" from 700 pods counts as one message) */
const REASON_VI = {
  FreeDiskSpaceFailed: 'Kubelet cần giải phóng ổ đĩa của node (vượt ngưỡng dọn image) nhưng không dọn được đủ: phần lớn dung lượng không phải image chưa dùng. Ổ tiếp tục đầy thì kubelet sẽ đuổi (evict) pod.',
  ImageGCFailed: 'Kubelet chạy dọn image không dùng (image garbage collection) nhưng không giải phóng đủ ổ đĩa. Thường đi kèm FreeDiskSpaceFailed, cùng một nguyên nhân: ổ đĩa node gần đầy.',
  InvalidProviderConfig: 'External Secrets không tạo được kết nối tới nơi lưu bí mật (Vault, AWS…) của SecretStore: sai địa chỉ / chứng chỉ / quyền, hoặc dịch vụ đó đang không chạy.',
  UpdateFailed: 'Không cập nhật được Secret từ nơi lưu bí mật (External Secrets): Secret trong cụm giữ giá trị cũ cho tới khi kết nối lại được.',
  EvictionThresholdMet: 'Node chạm ngưỡng thiếu tài nguyên (ổ đĩa / RAM): kubelet bắt đầu đuổi pod để tự cứu.',
  FailedScheduling: 'Kubernetes không tìm được node để đặt pod. Thường do cluster thiếu CPU/RAM so với "requests" của pod, node bị taint, hoặc ràng buộc nodeSelector/affinity không khớp.',
  BackOff: 'Container dừng hoặc không tải được image nên Kubernetes chờ lâu dần rồi thử lại.',
  Failed: 'Một bước khởi chạy container thất bại (thường là tải image: sai tên/tag hoặc thiếu quyền registry).',
  Unhealthy: 'Probe kiểm tra sức khoẻ báo lỗi. Readiness lỗi: pod bị loại khỏi Service; liveness/startup lỗi: kubelet khởi động lại container.',
  FailedMount: 'Không gắn được volume (thiếu ConfigMap/Secret, PVC chưa sẵn sàng, hoặc lỗi lưu trữ).',
  FailedAttachVolume: 'Không gắn được ổ đĩa vào node.',
  ProvisioningFailed: 'Không tạo được ổ đĩa cho PVC (StorageClass sai hoặc nhà cung cấp lưu trữ lỗi).',
  FailedCreate: 'Controller không tạo được pod (vượt ResourceQuota, sai cấu hình, thiếu quyền…).',
  FailedGetResourceMetric: 'HPA không đọc được số liệu CPU/RAM (metrics-server chưa sẵn sàng hoặc pod chưa có requests).',
  FailedComputeMetricsReplicas: 'HPA không tính được số replica vì thiếu số liệu.',
  Evicted: 'Pod bị kubelet đẩy khỏi node vì node thiếu tài nguyên (RAM, đĩa, PID).',
  OOMKilling: 'Kernel kill tiến trình vì hết bộ nhớ (container vượt memory limit, hoặc node hết RAM).',
  NodeNotReady: 'Node mất liên lạc hoặc không sẵn sàng; pod trên đó bị dời đi sau ~5 phút (toleration mặc định 300s).',
  FailedKillPod: 'Không dừng được pod (node chậm hoặc runtime lỗi).',
};
/* raw scheduler / kubelet messages → what they mean here and what to do */
const MSG_HINTS = [
  [/Insufficient free disk space|image filesystem|freed \d+ bytes/i, '<b>Ổ đĩa node gần đầy.</b> Xem cái gì chiếm chỗ: <code>sudo du -xh --max-depth=2 /var/lib/rancher | sort -h | tail</code>. Dọn image không dùng: <code>sudo k3s crictl rmi --prune</code>; log hệ thống: <code>sudo journalctl --vacuum-size=500M</code>; dữ liệu PVC trong <code>/var/lib/rancher/k3s/storage</code>. Ổ dưới ~10–15% trống là kubelet bắt đầu đuổi pod.'],
  [/didn'?t have free ports|free ports for the requested pod ports/i, '<b>Trùng cổng trên node (hostPort).</b> Pod cần một cổng của node (ví dụ <code>svclb-…</code> của Service LoadBalancer giữ cổng 80/443) nhưng cổng đó đã có pod khác chiếm. Trên k3s (ServiceLB) thường do hai Service LoadBalancer cùng cổng 80/443, ví dụ ingress-nginx + Envoy Gateway hoặc + Traefik có sẵn: chỉ giữ một cái nhận cổng 80/443, đổi cái kia sang cổng khác hoặc NodePort. Xem danh sách: <code>kubectl get svc -A | grep LoadBalancer</code>.'],
  [/unable to create client|could not get secret data from provider|connection refused.*8200|vault/i, '<b>Không kết nối được kho bí mật (Vault).</b> Kiểm tra Vault có đang chạy và mở khoá (unseal) không, địa chỉ / chứng chỉ trong SecretStore đúng chưa, role Kubernetes auth còn hợp lệ không. Secret trong cụm giữ giá trị cũ cho tới khi kết nối lại.'],
  [/Too many pods/i, '<b>Node đã đầy số pod.</b> Mỗi node chỉ chạy tối đa một số pod (kubelet <code>maxPods</code>, mặc định 110). Số replica vượt sức chứa của cả cluster → giảm replicas, thêm node, hoặc tăng <code>maxPods</code>.'],
  [/Insufficient cpu/i, '<b>Thiếu CPU.</b> Tổng CPU "requests" của các pod vượt CPU còn trống trên node → giảm requests/replicas hoặc thêm node.'],
  [/Insufficient memory/i, '<b>Thiếu RAM.</b> Tổng RAM "requests" vượt phần RAM còn có thể xin trên node (allocatable trừ requests của các pod khác, không phải RAM trống thực tế) → giảm requests/replicas hoặc thêm node.'],
  [/untolerated taint|had taint/i, '<b>Node có taint</b> mà pod không chịu được (ví dụ node master/control-plane) → thêm toleration hoặc dùng node khác.'],
  [/didn't match (Pod's )?node affinity|node selector/i, '<b>Không node nào khớp</b> nodeSelector / affinity của pod → kiểm tra label của node.'],
  [/unbound immediate PersistentVolumeClaims|persistentvolumeclaim .* not found/i, '<b>PVC chưa sẵn sàng</b> nên pod chưa được đặt → kiểm tra PVC / StorageClass.'],
  [/pull access denied|not found|manifest unknown|ErrImagePull|ImagePullBackOff/i, '<b>Không tải được image</b> → kiểm tra tên/tag image và quyền truy cập registry (imagePullSecrets).'],
  [/Liveness probe failed|Readiness probe failed/i, '<b>Probe báo lỗi</b> → ứng dụng chưa sẵn sàng hoặc cấu hình probe (cổng, đường dẫn, thời gian chờ) chưa đúng.'],
  [/secret .* not found|configmap .* not found/i, '<b>Thiếu Secret/ConfigMap</b> mà pod tham chiếu → tạo nó, hoặc sửa tên trong manifest.'],
  [/exceeded quota/i, '<b>Vượt ResourceQuota</b> của namespace → tăng quota hoặc giảm tài nguyên yêu cầu.'],
];
function tlExplain(reason, r) {
  const msgs = r.msgs;
  const hints = [...new Set(msgs.flatMap(m => MSG_HINTS.filter(([re]) => re.test(m.sample)).map(([, h]) => h)))];
  return `<div class="te-why"><div class="te-why-h"><b>${esc(reason)}</b> là gì?</div>
    <p>${esc(REASON_VI[reason] || 'Cảnh báo do Kubernetes ghi lại — xem nội dung chi tiết bên dưới.')}</p>
    <div class="te-why-h">Thông báo gốc thường gặp</div>
    <ul>${msgs.map(m => `<li><span class="n">×${tlShort(m.n)}</span><code>${esc(m.sample)}</code></li>`).join('')}</ul>
    ${hints.length ? `<div class="te-why-h">Nguyên nhân & cách xử lý</div><ul class="hints">${hints.map(h => `<li>${h}</li>`).join('')}</ul>` : ''}</div>`;
}

/* hint for one raw message (scheduler / kubelet wording → what it means, what to do) */
const tlHint = msg => MSG_HINTS.filter(([re]) => re.test(msg || '')).map(([, h]) => h);
const tlFull = ms => new Date(ms).toLocaleString(LOCALE, { hour: '2-digit', minute: '2-digit', second: '2-digit', day: '2-digit', month: '2-digit' });

/*
 * Event stream (like Lens / Headlamp / k9s with a Grafana-style histogram): summary numbers, the event count over time
 * (stacked Warning / Normal bars, hover for the bucket), the warning reasons (click = filter), then one table row per
 * event series (object × reason, repeats folded with a count). Click a row: full message, what it means, what to do.
 */
function renderTimeline() {
  if (!tl.open || !tl.data) return;
  renderState();
  const v = tl.data; // one page, filtered and grouped by the server (EventsController.timeline)
  const noData = !!tl.error || (state.graph?.warnings || []).some(w => /^events/i.test(w)); // events not readable right now
  document.querySelectorAll('#timeline [data-range]').forEach(b => b.classList.toggle('on', +b.dataset.range === tl.range));
  document.querySelectorAll('#timeline [data-type]').forEach(b => b.classList.toggle('on', b.dataset.type === tl.type));
  const byId = new Map((state.graph?.nodes || []).map(n => [n.id, n]));

  // ---- rows: one per event series, with the object it belongs to and the group (owner) above it
  const rows = [];
  v.groups.forEach(g => g.objs.forEach(o => o.evs.forEach(e => rows.push({ e, o, owner: o.id === g.key ? null : g.key.split('/').slice(2).join('/') }))));
  const live = rows.filter(r => tlLive(r.e));
  const warnN = rows.filter(r => r.e.type === 'Warning').reduce((a, r) => a + r.e.count, 0);
  const top = v.reasons[0];

  // ---- summary numbers: one strip, one unit per cell (series = one object × reason; occurrences = its count), defined on hover
  const warnRows = rows.filter(r => r.e.type === 'Warning');
  const liveWarn = live.filter(r => r.e.type === 'Warning');
  const warnObjs = new Set(warnRows.map(r => r.o.id)).size;
  const ss = tl.stateSum || { bad: [], warn: [] }, nState = ss.bad.length + ss.warn.length;
  const byImpact = [...v.reasons].sort((x, y) => y.objs - x.objs || y.n - x.n);
  tl.liveInfo = { liveWarn, byImpact, warnN, noData, oldest: v.oldest || v.start, now: v.now, rows };
  const cell = (label, val, unit, sub, cls, tip) => `<div class="ks-c ${cls}" title="${esc(tip)}"><span class="ks-l">${label}</span>
      <span class="ks-v"><b>${val}</b><i>${unit}</i></span><span class="ks-s">${sub}</span></div>`;
  const kpis = `<div class="te-card ks">
    ${cell('Vấn đề hiện tại', nState, 'mục', nState ? `${ss.bad.length} lỗi · ${ss.warn.length} đang chờ` : 'mọi pod, workload bình thường', ss.bad.length ? 'e' : nState ? 'w' : 'ok',
      'Theo trạng thái thật của tài nguyên (không suy từ sự kiện): ứng dụng có pod lỗi / chưa chạy, workload thiếu replica')}
    ${cell('Cảnh báo đang lặp', liveWarn.length, 'chuỗi', liveWarn.length ? 'vẫn đang lặp lại' : 'không có', liveWarn.length ? 'e' : 'ok',
      'Chuỗi sự kiện Warning (một đối tượng × một lý do) xảy ra lần cuối trong 2 phút qua, hoặc trong 1,5 lần khoảng cách lặp trung bình của nó (Kubernetes báo các lần lặp theo đợt): vấn đề còn đang tiếp diễn')}
    ${cell('Cảnh báo trong khoảng', tlNum(warnN), 'lần', warnN ? `${v.reasons.length} lý do · ${warnObjs} đối tượng` : 'không có', warnN ? 'w' : 'ok',
      'Tổng số lần xảy ra của mọi sự kiện Warning trong khoảng thời gian đang xem (mỗi lần lặp tính một lần)')}
    ${cell('Tất cả sự kiện', tlNum(v.occurrences), 'lần', `${tlNum(v.events)} chuỗi`, '',
      'Tổng số lần xảy ra của mọi sự kiện (Normal + Warning) trong khoảng đang xem; một chuỗi = một đối tượng × một lý do, lặp lại được gộp lại')}</div>`;
  tlIncident();

  // ---- histogram: stacked bars per bucket, y gridlines, time ticks
  const normal = v.rate.normal, warn = v.rate.warn, BK = normal.length, bms = v.rate.bucketMs;
  const peak = Math.max(1, ...normal.map((n, i) => n + warn[i]));
  const nice = m => { const p = 10 ** Math.floor(Math.log10(m)), f = m / p; return (f <= 1 ? 1 : f <= 2 ? 2 : f <= 5 ? 5 : 10) * p; };
  const yMax = nice(peak), CW = 1000, CH = 120, bw = CW / BK;
  const y = n => CH - n / yMax * CH;
  // smooth stacked areas (total on top, Warning from the baseline) through the bucket centres, extended to both edges
  const curve = vals => { const p = vals.map((n, i) => [i * bw + bw / 2, y(n)]); p.unshift([0, p[0][1]]); p.push([CW, p[p.length - 1][1]]);
    let d = `M${p[0][0]},${p[0][1]}`; for (let i = 0; i < p.length - 1; i++) { const [x0, y0] = p[i], [x1, y1] = p[i + 1], mx = (x0 + x1) / 2; d += ` C${mx},${y0} ${mx},${y1} ${x1},${y1}`; } return d; };
  const area = (vals, cls) => { const d = curve(vals); return `<path d="${d} L${CW},${CH} L0,${CH}Z" class="a-${cls}"/><path d="${d}" class="l-${cls}"/>`; };
  const bars = `<defs><linearGradient id="evGN" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="var(--accent)" stop-opacity=".34"/><stop offset="1" stop-color="var(--accent)" stop-opacity=".03"/></linearGradient>
      <linearGradient id="evGW" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="var(--warn)" stop-opacity=".6"/><stop offset="1" stop-color="var(--warn)" stop-opacity=".06"/></linearGradient></defs>`
    + area(normal.map((n, i) => n + warn[i]), 'n') + (warn.some(w => w) ? area(warn, 'w') : '')
    + normal.map((n, i) => `<g class="ev-b" data-b="${i}"><rect x="${i * bw}" y="0" width="${bw}" height="${CH}" class="hit"/><line x1="${i * bw + bw / 2}" x2="${i * bw + bw / 2}" y1="0" y2="${CH}" class="cur"/></g>`).join('');
  const grid = [0.5, 1].map(f => `<line x1="0" x2="${CW}" y1="${y(yMax * f)}" y2="${y(yMax * f)}" class="gl"/>`).join('');
  const start = v.start, span = Math.max(1, v.now - start);
  // Kubernetes folds repeats and updates lastTimestamp in batches: the newest ~5 minutes are always incomplete
  const pendX = Math.max(0, Math.min(CW, (v.now - 300000 - start) / span * CW)); // the event recorder patches an object about every 5 minutes
  const pend = pendX < CW ? `<rect x="${pendX}" y="0" width="${CW - pendX}" height="${CH}" class="ev-pend"/><line x1="${pendX}" x2="${pendX}" y1="0" y2="${CH}" class="ev-pendl"/>` : '';
  const steps = [60, 300, 600, 900, 1800, 3600, 7200, 21600].map(t => t * 1000), step = steps.find(t => span / t <= 7) || steps[steps.length - 1];
  const ticks = []; for (let t = Math.ceil(start / step) * step; t < v.now - span * 0.06; t += step) ticks.push(t);
  const estTip = 'Kubernetes không lưu từng lần xảy ra: một sự kiện lặp chỉ có số lần, lần đầu và lần cuối. Biểu đồ rải đều số lần đó giữa lần đầu và lần cuối, nên hình dạng là ước lượng (tổng số lần thì đúng).';
  const hist = `<div class="te-card ev-hist"><div class="ev-ch"><div class="te-ct">Số sự kiện theo thời gian <span class="ev-est" title="${esc(estTip)}">ước lượng ⓘ</span>
      <span class="muted">mỗi điểm ${tlDur(bms)} · rê chuột để xem chi tiết${v.oldest > start ? ` · trước ${tlClock(v.oldest)} không còn dữ liệu (sự kiện hết hạn)` : ''}</span></div>
      <span class="ev-lg"><i class="w"></i>Warning<i class="n"></i>Normal</span></div>
    <div class="ev-plot"><div class="ev-y"><span>${tlShort(yMax)}</span><span>${tlShort(yMax / 2)}</span><span>0</span></div>
      <div class="ev-area"><svg viewBox="0 0 ${CW} ${CH}" preserveAspectRatio="none" class="ev-svg" role="img" aria-label="Số sự kiện theo thời gian">${grid}${bars}${pend}</svg>
        <div class="ev-x">${ticks.map(t => `<span style="left:${(t - start) / span * 100}%">${tlClock(t)}</span>`).join('')}<span class="now" style="left:100%">bây giờ</span></div>
        ${pend ? `<span class="ev-pendt" title="Kubernetes gom các lần lặp và cập nhật theo đợt: số liệu ~5 phút gần nhất chưa đủ, đường đi xuống ở đây chưa chắc là vấn đề đã hết">đang cập nhật</span>` : ''}</div></div></div>`;
  tl.hist = { normal, warn, start, bms };

  // ---- reasons: ranked by objects affected, then occurrences (bars: occurrences, linear); click = filter
  const wr = new Map(v.reasons.map(r => [r.reason, r]));
  const liveSet = new Set(liveWarn.map(r => r.e.reason)); // same "still going on" rule as the strip
  const maxN = Math.max(1, ...byImpact.map(r => r.n));
  const rk = byImpact.slice(0, 8).map((r, i) => `<button class="rk-r ${tl.reason === r.reason ? 'on' : ''}" data-reason="${esc(r.reason)}" title="${tlNum(r.n)} lần trên ${r.objs} đối tượng — bấm để chỉ xem lỗi này">
      <span class="rk-i">${i + 1}</span><span class="rk-m"><span class="rk-t">${liveSet.has(r.reason) ? '<i class="live"></i>' : ''}<b>${esc(r.reason)}</b>
        <span class="rk-o">${r.objs} đối tượng</span></span><span class="rk-bar"><i style="width:${Math.max(4, r.n / maxN * 100)}%"></i></span></span><span class="rk-n">×${tlShort(r.n)}</span></button>`).join('');
  const reasons = `<div class="te-card rk"><div class="te-ct">Lý do cảnh báo <span class="muted">${wr.size ? 'xếp theo số đối tượng bị ảnh hưởng · thanh: số lần' : ''}</span></div>
    <div class="rk-l">${rk || (noData ? '<span class="te-nod">Không lấy được sự kiện từ cluster — chưa biết có cảnh báo hay không</span>'
      : '<span class="te-ok"><svg class="i" viewBox="0 0 24 24"><path d="M5 12l5 5L20 7"/></svg>Không có cảnh báo trong khoảng này</span>')}</div>
    ${byImpact.length > 8 ? `<div class="rk-more muted">+${byImpact.length - 8} lý do khác: lọc bằng ô tìm kiếm</div>` : ''}
    ${tl.reason ? `<button class="linkbtn rk-clear" data-reason="">Bỏ lọc “${esc(tl.reason)}”</button>` : ''}</div>`;
  const why = tl.reason && wr.has(tl.reason) ? `<div class="te-card ev-whyc">${tlExplain(tl.reason, wr.get(tl.reason))}</div>` : '';
  $('tlTop').innerHTML = kpis + `<div class="ev-duo">${hist}${reasons}</div>` + why;

  const nodeName = state.nodeFocus ? state.nodeFocus.slice(state.nodeFocus.lastIndexOf('/') + 1) : null;
  $('tlSum').innerHTML = (nodeName ? ` <button class="tl-chip" id="tlNodeOff" title="Bỏ lọc theo node">node ${esc(shortNode(nodeName))} ×</button>` : '');
  if (!rows.length) {
    $('tlRows').innerHTML = noData ? `<div class="tl-empty">Không lấy được sự kiện từ cluster (API server chậm hoặc mất kết nối) — xem “Tình trạng hiện tại” ở trên.</div>` : `<div class="tl-empty">Không có event nào ${tl.range ? 'trong khoảng thời gian này' : ''}${tl.q || tl.type !== 'all' || tl.reason ? ' khớp bộ lọc' : ''}.
      <div class="muted">API server chỉ giữ event khoảng 1 giờ (mặc định <code>--event-ttl</code>).</div></div>`;
    return;
  }

  // ---- table
  const key = r => r.o.id + '|' + r.e.uid;
  const cmp = { last: (a, b) => a.e.last - b.e.last, first: (a, b) => a.e.first - b.e.first, count: (a, b) => a.e.count - b.e.count,
    reason: (a, b) => a.e.reason.localeCompare(b.e.reason), type: (a, b) => (a.e.type === 'Warning') - (b.e.type === 'Warning'),
    obj: (a, b) => (a.o.ns || '').localeCompare(b.o.ns || '') || a.o.name.localeCompare(b.o.name) }[tl.sort] || ((a, b) => a.e.last - b.e.last);
  rows.sort((a, b) => tl.dir * cmp(a, b) || b.e.last - a.e.last);
  const maxC = Math.max(...rows.map(r => r.e.count)); // bars on a log scale: 2 and 900 both stay visible
  const th = (k, l, cls = '') => `<th class="${cls} ${tl.sort === k ? 'on' : ''}" data-tlsort="${k}" aria-sort="${tl.sort === k ? (tl.dir > 0 ? 'ascending' : 'descending') : 'none'}">${l}${tl.sort === k ? `<span class="ar">${tl.dir > 0 ? '↑' : '↓'}</span>` : ''}</th>`;
  const objCell = r => { const n = byId.get(r.o.id) || { kind: r.o.kind, name: r.o.name };
    return `<div class="ev-obj"><span class="k" style="--c:${kindInfo(n).color}">${icon(iconKind(n))}</span><div><b title="${esc(r.o.kind + ' ' + (r.o.ns ? r.o.ns + '/' : '') + r.o.name)}">${esc(r.o.name)}</b>
      <small>${esc(r.o.kind)}${isAll() && r.o.ns ? ' · ' + esc(r.o.ns) : ''}${r.owner ? ` · ← ${esc(r.owner)}` : ''}${r.o.gone ? ' · <span class="gone">đã xoá</span>' : ''}</small></div></div>`; };
  const detail = r => { const e = r.e, hints = tlHint(e.message), why = REASON_VI[e.reason];
    return `<tr class="ev-det"><td colspan="7"><div class="ev-dbox">
      <div class="ev-dmsg"><div class="te-why-h">Nội dung đầy đủ</div><pre>${e.fieldPath ? esc(e.fieldPath) + ': ' : ''}${esc(e.message)}</pre></div>
      ${why || hints.length ? `<div class="ev-dwhy">${why ? `<div class="te-why-h"><b>${esc(e.reason)}</b> là gì?</div><p>${esc(why)}</p>` : ''}
        ${hints.length ? `<div class="te-why-h">Nguyên nhân & cách xử lý</div><ul class="hints">${hints.map(h => `<li>${h}</li>`).join('')}</ul>` : ''}</div>` : ''}
      <dl class="ev-dmeta"><dt>Lần đầu</dt><dd>${tlFull(e.first)} <span>(${tlAgo(e.first)} trước)</span></dd><dt>Lần cuối</dt><dd>${tlFull(e.last)} <span>(${tlAgo(e.last)} trước)</span></dd>
        <dt>Số lần</dt><dd>${tlNum(e.count)}${e.count > 1 ? ` <span>(~${tlRate(e)})</span>` : ''}</dd><dt>Nguồn</dt><dd>${esc(e.source || '—')}</dd>
        <dt>Đối tượng</dt><dd>${esc(r.o.kind)} ${esc(r.o.ns ? r.o.ns + '/' : '')}${esc(r.o.name)}</dd></dl>
      <div class="ev-dact">${byId.has(r.o.id) ? `<button class="btn sm primary" data-tlopen="${esc(r.o.id)}">Mở ${esc(r.o.kind)}</button>` : ''}
        ${e.type === 'Warning' && tl.reason !== e.reason ? `<button class="btn sm" data-reason="${esc(e.reason)}">Chỉ xem lỗi ${esc(e.reason)}</button>` : ''}
        <button class="btn sm" data-tlq="${esc(r.o.name)}">Chỉ xem đối tượng này</button></div></div></td></tr>`; };
  let html = `<div class="te-card ev-tbl-card"><table class="ev-tbl"><colgroup><col class="c-ty"><col class="c-rs"><col class="c-ob"><col><col class="c-n"><col class="c-t"><col class="c-t"></colgroup>
    <thead><tr>${th('type', 'Loại')}${th('reason', 'Lý do')}${th('obj', 'Đối tượng')}<th>Nội dung</th>${th('count', 'Số lần', 'r')}${th('first', 'Lần đầu', 'r')}${th('last', 'Lần cuối', 'r')}</tr></thead><tbody>`;
  rows.forEach(r => { const e = r.e, w = e.type === 'Warning', lv = tlLive(e), k = key(r), open = tl.openRow === k;
    html += `<tr class="ev-row ${w ? 'ev-w' : 'ev-nm'} ${lv ? 'ev-lv' : ''} ${open ? 'ev-open' : ''}" data-row="${esc(k)}">
      <td><span class="ev-ty ${w ? 'w' : 'n'}"><i></i>${w ? 'Warning' : 'Normal'}</span></td>
      <td><span class="ev-rs">${esc(e.reason)}</span>${lv ? '<span class="ev-live" title="Xảy ra lần cuối trong 2 phút qua, hoặc trong 1,5 lần khoảng cách lặp trung bình của nó (Warning, hoặc Normal lặp nhiều lần)">đang diễn ra</span>' : ''}</td>
      <td>${objCell(r)}</td>
      <td><div class="ev-msg" title="${esc(e.message)}">${esc(e.message)}</div></td>
      <td class="r"><b class="ev-n">${tlShort(e.count)}</b><span class="ev-bar" title="Độ dài theo thang log, để 2 lần và 900 lần đều nhìn thấy được: so con số, đừng so độ dài"><i style="width:${Math.max(6, Math.log(e.count + 1) / Math.log(maxC + 1) * 100)}%"></i></span></td>
      <td class="r ev-t" title="${tlFull(e.first)}">${tlAgo(e.first)}<small>${tlClock(e.first)}</small></td>
      <td class="r ev-t" title="${tlFull(e.last)}">${lv ? '<b class="lv">vừa xong</b>' : tlAgo(e.last)}<small>${tlClock(e.last)}</small></td></tr>`;
    if (open) html += detail(r);
  });
  html += '</tbody></table></div>';
  if (v.pages > 1) html += `<div class="te-pager"><span>Trang <b>${v.page + 1}</b> / ${v.pages} · ${tlNum(v.groupsTotal)} nhóm đối tượng</span>
    <button class="btn sm" data-tlpage="${v.page - 1}" ${v.page ? '' : 'disabled'}>‹ Trước</button><button class="btn sm" data-tlpage="${v.page + 1}" ${v.page < v.pages - 1 ? '' : 'disabled'}>Sau ›</button></div>`;
  $('tlRows').innerHTML = html;
}
/* a time of day, with the date only when it isn't the same day as ref */
const tlWhen = (ms, ref) => { const d = new Date(ms), r = new Date(ref);
  return d.toDateString() === r.toDateString() ? tlClock(ms) : tlClock(ms) + ' ' + d.toLocaleDateString(LOCALE, { day: '2-digit', month: '2-digit' }); };
const tlDur = ms => ms >= 3600000 ? Math.round(ms / 3600000) + ' giờ' : ms >= 60000 ? Math.round(ms / 60000) + ' phút' : Math.round(ms / 1000) + ' giây';
const tlRate = e => { const min = Math.max(1, (e.last - e.first) / 60000), r = e.count / min; return r >= 1 ? `${r >= 10 ? Math.round(r) : r.toFixed(1)} lần/phút` : `mỗi ${tlDur((e.last - e.first) / Math.max(1, e.count - 1))} một lần`; };

/* refresh: every 5 s for a normal cluster, slower when there are thousands of events (a few hundred KB each time),
 * and not while the tab is hidden */
function tlSchedule() {
  clearTimeout(tl.timer);
  if (!tl.open) return;
  const n = tl.data?.events || 0, every = n > 3000 ? 20000 : n > 1000 ? 10000 : 5000;
  tl.timer = setTimeout(async () => { if (!document.hidden) await loadTimeline(); tlSchedule(); }, every);
}
async function loadTimeline() {
  const seq = (tl.seq = (tl.seq || 0) + 1);
  const p = new URLSearchParams({ namespace: currentNs(), range: tl.range, type: tl.type, reason: tl.reason || '', q: tl.q, page: tl.page || 0, size: 40 });
  if (state.nsMulti) p.set('nss', [...state.nsMulti].join(','));
  try {
    const r = await fetch('/api/events/timeline?' + p);
    if (!r.ok) throw new Error(r.status + ' ' + r.statusText);
    const v = await r.json();
    if (seq !== tl.seq) return; // a newer request (filter changed) is on its way
    tl.data = v;
    tl.now = v.now;
    tl.page = v.page;
    tl.error = null;
    renderTimeline();
  } catch (e) {
    if (seq !== tl.seq) return;
    tl.error = e.message || 'lỗi mạng';
    if (tl.data) renderTimeline(); else { renderState(); $('tlRows').innerHTML = `<div class="tl-empty">Không tải được sự kiện: ${esc(tl.error)}</div>`; }
  }
}

function setTimeline(open) {
  tl.open = open;
  if (open) closeOtherViews('timeline');
  $('timeline').hidden = !open;
  $('tlBtn').classList.toggle('on', open);
  $('tlBtn').setAttribute('aria-selected', String(open));
  const u = new URL(location);
  if (open) u.searchParams.set('view', 'timeline'); else if (u.searchParams.get('view') === 'timeline') u.searchParams.delete('view');
  history.replaceState(null, '', u);
  clearTimeout(tl.timer);
  if (open) { renderState(); loadTimeline(); tlSchedule(); }
}

VIEWS.timeline = setTimeline;
// the status card follows every graph push, not only the (slower) event refresh
{ const _render = render; render = function (fit) { _render(fit); if (tl.open) renderState(); }; }
$('tlBtn').onclick = () => { if (!tl.open) setTimeline(true); };
$('tlClose').onclick = () => backToDefault();
$('timeline').addEventListener('click', e => {
  if (e.target.closest('#tlNodeOff')) { document.querySelector('#nodebar .nb.active')?.click(); return; }
  const rb = e.target.closest('[data-range]');
  if (rb) { tl.range = +rb.dataset.range; store.set('tl.range', String(tl.range)); tl.page = 0; loadTimeline(); return; }
  const tb = e.target.closest('[data-type]');
  if (tb) { tl.type = tb.dataset.type; store.set('tl.type', tl.type); tl.page = 0; loadTimeline(); return; }
  if (e.target.closest('[data-ixall]')) { tl.ixAll = !tl.ixAll; tlIncident(); return; }
  const io = e.target.closest('[data-ixopen]');
  if (io) { tl.ixOpen = tl.ixOpen === io.dataset.ixopen ? null : io.dataset.ixopen; tlIncident(); return; }
  const g2 = e.target.closest('[data-goto2]');
  if (g2) { const n = state.graph?.nodes.find(x => x.id === g2.dataset.goto2); if (n) showDetailRaw(n); return; }
  const sg = e.target.closest('.st-item[data-goto], .vd-i[data-goto], .ix-a[data-goto], .ix-xa [data-goto]');
  if (sg && !e.target.closest('details')) { const n = state.graph?.nodes.find(x => x.id === sg.dataset.goto); if (n) showDetailRaw(n); return; }
  const rs = e.target.closest('[data-reason]');
  if (rs) { tl.reason = rs.dataset.reason && tl.reason !== rs.dataset.reason ? rs.dataset.reason : null; tl.page = 0; loadTimeline(); return; }
  const pg = e.target.closest('[data-tlpage]');
  if (pg && !pg.disabled) { tl.page = +pg.dataset.tlpage; tl.openRow = null; loadTimeline(); $('tlScroll').scrollTop = 0; return; }
  const so = e.target.closest('[data-tlsort]');
  if (so) { const k = so.dataset.tlsort; tl.dir = tl.sort === k ? -tl.dir : (k === 'reason' || k === 'obj' ? 1 : -1); tl.sort = k; store.set('tl.sort', k); store.set('tl.dir', String(tl.dir)); renderTimeline(); return; }
  const op = e.target.closest('[data-tlopen]');
  if (op) { const n = state.graph?.nodes.find(x => x.id === op.dataset.tlopen); if (n) { state.tab = 'events'; store.set('tab', 'events'); showDetailRaw(n); } return; }
  const fq = e.target.closest('[data-tlq]');
  if (fq) { tl.q = fq.dataset.tlq; $('tlQ').value = tl.q; tl.page = 0; tl.openRow = null; loadTimeline(); return; }
  const row = e.target.closest('.ev-row');
  if (row && !window.getSelection()?.toString()) { tl.openRow = tl.openRow === row.dataset.row ? null : row.dataset.row; renderTimeline(); }
});
$('tlQ').addEventListener('input', e => { tl.q = e.target.value.trim(); tl.page = 0; tl.openRow = null; clearTimeout(tl.qTimer); tl.qTimer = setTimeout(loadTimeline, 250); });

/* tooltip on the histogram bars */
$('tlTop').addEventListener('mousemove', e => {
  const b = e.target.closest('.ev-b'), tip = $('tlTip'), h = tl.hist;
  document.querySelectorAll('#tlTop .ev-b.hov').forEach(x => x !== b && x.classList.remove('hov'));
  if (!b || !h) { tip.hidden = true; return; }
  b.classList.add('hov');
  const i = +b.dataset.b, t0 = h.start + i * h.bms, w = h.warn[i], n = h.normal[i];
  tip.innerHTML = `<div class="h"><b>${tlClock(t0)} – ${tlClock(t0 + h.bms)}</b></div>
    <div class="ev-tt"><span><i class="w"></i>Warning</span><b>${tlNum(w)}</b><span><i class="n"></i>Normal</span><b>${tlNum(n)}</b></div>`;
  tip.hidden = false;
  const box = $('timeline').getBoundingClientRect(), tw = tip.offsetWidth;
  let left = e.clientX - box.left + 14; if (left + tw > box.width - 8) left = e.clientX - box.left - tw - 14;
  tip.style.left = Math.max(8, left) + 'px'; tip.style.top = (e.clientY - box.top + 14) + 'px';
});
$('tlTop').addEventListener('mouseleave', () => { $('tlTip').hidden = true; document.querySelectorAll('#tlTop .ev-b.hov').forEach(x => x.classList.remove('hov')); });
new ResizeObserver(() => renderTimeline()).observe($('timeline'));
$('ns').addEventListener('change', () => { if (tl.open) loadTimeline(); });
if (new URLSearchParams(location.search).get('view') === 'timeline') setTimeline(true);
