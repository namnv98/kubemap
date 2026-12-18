'use strict';
/*
 * Node administration from the Node panel: cordon / uncordon, drain (preview of what happens to each pod, then a
 * background drain whose progress is polled), taints and labels editors. Every change shows its kubectl equivalent.
 * Depends on app.js / actions.js / kubectl.js globals: $, esc, state, api, toast, run, openModal, closeModal, contextBar,
 * confirmAction, kcLine, kcUpdate, kq, kcCtx, refreshPanel.
 */

/* kubectl equivalents */
Object.assign(kc, {
  cordon: (n, on) => `kubectl ${on ? 'cordon' : 'uncordon'}${kcCtx()} ${kq(n.name)}`,
  drain: (n, o = {}) => `kubectl drain${kcCtx()} ${kq(n.name)} --ignore-daemonsets`
    + (o.deleteEmptyDirData ? ' --delete-emptydir-data' : '') + (o.force ? ' --force' : '')
    + (o.gracePeriodSeconds != null ? ` --grace-period=${o.gracePeriodSeconds}` : '') + ` --timeout=${o.timeoutSeconds || 300}s`
    + (o.skipWaitForDeleteTimeoutSeconds ? ` --skip-wait-for-delete-timeout=${o.skipWaitForDeleteTimeoutSeconds}` : ''),
  /* several nodes one after another, stopping at the first failure (like the drain Kubemap runs) */
  drainMany: (names, o = {}) => names.length ? `for n in ${names.map(kq).join(' ')}; do ${kc.drain({ name: '$n' }, o).replace("'$n'", '"$n"')} || break; done` : '# chọn node',
  taint: (n, add, remove) => `kubectl taint nodes${kcCtx()} ${kq(n.name)} ` + [
    ...remove.map(t => kq(`${t.key}${t.effect ? ':' + t.effect : ''}-`)),
    ...add.map(t => kq(`${t.key}${t.value ? '=' + t.value : ''}:${t.effect}`)),
  ].join(' ') + (add.length ? ' --overwrite' : ''),
  label: (n, set, remove) => `kubectl label nodes${kcCtx()} ${kq(n.name)} ` + [
    ...Object.entries(set).map(([k, v]) => kq(`${k}=${v}`)), ...remove.map(k => kq(k + '-')),
  ].join(' ') + (Object.keys(set).length ? ' --overwrite' : ''),
});

const NA_I = p => `<svg class="i" viewBox="0 0 24 24">${p}</svg>`;
const NA_SVG = {
  cordon: '<circle cx="12" cy="12" r="9"/><path d="M5.6 5.6l12.8 12.8"/>',
  uncordon: '<circle cx="12" cy="12" r="9"/><path d="M8 12l3 3 5-6"/>',
  drain: '<path d="M4 6h16M4 12h10M4 18h6"/><path d="M17 14l3 3-3 3M14 17h6"/>',
  taint: '<path d="M12 3l8 4v5c0 5-3.5 8-8 9-4.5-1-8-4-8-9V7z"/><path d="M9 12h6"/>',
  label: '<path d="M3 12V4h8l10 10-8 8z"/><circle cx="7.5" cy="8.5" r="1.5"/>',
};

const naCordoned = n => {
  const d = state.details.id === n.id ? state.details.data?.node : null;
  return d ? !!d.unschedulable : /cordoned/.test(n.status || '');
};

/* panel toolbar entries for a Node (called by actionTools in actions.js) */
function nodeTools(n, item) {
  if (!state.writeEnabled) return { main: [], more: [] };
  const c = naCordoned(n);
  return {
    main: [
      c ? `<button class="tool" data-act="node-uncordon" title="Cho scheduler xếp pod mới lên node này lại">${NA_I(NA_SVG.uncordon)}Uncordon</button>`
        : `<button class="tool" data-act="node-cordon" title="Không xếp pod mới lên node; pod đang chạy giữ nguyên">${NA_I(NA_SVG.cordon)}Cordon</button>`,
      `<button class="tool" data-act="node-drain" title="Cordon rồi dời mọi pod sang node khác (bảo trì, nâng cấp, gỡ node)">${NA_I(NA_SVG.drain)}Drain</button>`,
    ],
    more: [
      item('data-act="node-taints"', NA_SVG.taint, 'Sửa taints…', 'Chặn / dành riêng node cho một số pod'),
      item('data-act="node-labels"', NA_SVG.label, 'Sửa labels…', 'Dùng cho nodeSelector, affinity, vai trò node'),
      item('data-act="node-drain-many"', NA_SVG.drain, 'Drain nhiều node…', 'Lần lượt từng node, dừng khi một node lỗi'),
    ],
  };
}

async function nodeAction(act, n) {
  if (act === 'node-cordon' || act === 'node-uncordon') {
    const on = act === 'node-cordon';
    const ok = await confirmAction({ title: `${on ? 'Cordon' : 'Uncordon'} node ${n.name}`, confirmLabel: on ? 'Cordon' : 'Uncordon', cmd: kc.cordon(n, on),
      body: on ? '<p>Scheduler sẽ <b>không xếp pod mới</b> lên node này. Pod đang chạy giữ nguyên; DaemonSet vẫn chạy được trên node. Muốn dời cả pod đang chạy thì dùng <b>Drain</b>.</p>'
        : '<p>Scheduler xếp pod mới lên node này lại. Pod đã bị dời đi trước đó <b>không tự quay lại</b>: chỉ pod tạo mới mới có thể được xếp vào.</p>' });
    if (ok) run(act, () => api('POST', 'node/cordon', { name: n.name, cordon: on }));
  }
  if (act === 'node-drain') openDrain(n);
  if (act === 'node-drain-many') openDrainMany(n.name);
  if (act === 'node-taints') openTaints(n);
  if (act === 'node-labels') openLabels(n);
}

/* ---------------- drain ---------------- */
const NA_CAT = {
  evict: ['Dời đi', 'Evict; controller tạo pod mới ở node khác', ''],
  emptydir: ['Dời đi · mất emptyDir', 'Dữ liệu trong volume emptyDir bị xoá theo pod', 'warn'],
  unmanaged: ['Xoá hẳn', 'Không có controller: pod không được tạo lại', 'bad'],
  terminating: ['Đang bị xoá', 'Pod đã bị xoá từ trước: drain chỉ chờ nó dừng hẳn', 'warn'],
  done: ['Dọn', 'Pod đã chạy xong (Succeeded / Failed)', 'dim'],
  daemonset: ['Bỏ qua', 'DaemonSet: pod luôn chạy trên mọi node', 'dim'],
  mirror: ['Bỏ qua', 'Static pod do kubelet quản lý', 'dim'],
};
const NA_ST = {
  pending: ['chờ', 'dim'], evicting: ['đang evict', ''], blocked: ['PDB chặn, thử lại', 'warn'], evicted: ['đang dừng', ''],
  gone: ['đã rời node', 'ok'], skipped: ['bỏ qua', 'dim'], failed: ['lỗi', 'bad'],
};
const NA_DST = { queued: ['chờ tới lượt', 'dim'], running: ['đang drain', ''], done: ['xong', 'ok'], error: ['lỗi', 'bad'], cancelled: ['đã dừng', 'warn'], none: ['', 'dim'] };
const naAgo = t => { const s = Math.round((Date.now() - Date.parse(t)) / 1000); return s < 90 ? s + 's' : s < 5400 ? Math.round(s / 60) + ' phút' : s < 129600 ? Math.round(s / 3600) + ' giờ' : Math.round(s / 86400) + ' ngày'; };

/* the option fields shared by both drain dialogs; terminating: pods already being deleted are on the node(s) */
function naOptionFields({ emptyDir = 0, unmanaged = [], terminating = 0, many = false }) {
  return `<div class="opts">
      ${emptyDir || many ? `<label><input type="checkbox" name="deleteEmptyDirData"><div>Xoá dữ liệu emptyDir (--delete-emptydir-data)<small>${emptyDir ? `${emptyDir} pod dùng emptyDir: dữ liệu tạm trong đó mất khi pod bị dời.` : 'Cần khi có pod dùng emptyDir: dữ liệu tạm trong đó mất khi pod bị dời.'}</small></div></label>` : ''}
      ${unmanaged.length || many ? `<label><input type="checkbox" name="force"><div>Xoá cả pod không có controller (--force)<small>${unmanaged.length ? `<b>${unmanaged.length} pod</b> sẽ mất hẳn, không được tạo lại: ${unmanaged.slice(0, 4).map(p => esc(p.namespace + '/' + p.name)).join(', ')}${unmanaged.length > 4 ? '…' : ''}` : 'Pod tạo trực tiếp (không có Deployment, Job…) sẽ mất hẳn, không được tạo lại.'}</small></div></label>` : ''}
    </div>
    <div class="na-grid">
      <label>Grace period (giây)<input type="number" name="grace" min="0" max="3600" placeholder="mặc định của pod"></label>
      <label>Thời gian chờ tối đa mỗi node (giây)<input type="number" name="timeout" min="10" max="3600" value="300"></label>
      <label title="Pod đã bị xoá lâu hơn chừng này mà vẫn Terminating (thường do node chết) thì không chờ nữa (--skip-wait-for-delete-timeout)">Không chờ pod kẹt Terminating quá (giây)<input type="number" name="skipWait" min="0" max="86400" ${terminating ? 'value="60"' : ''} placeholder="luôn chờ"></label>
    </div>
    ${terminating ? `<p class="warn">${terminating} pod đang Terminating từ trước: nếu node không còn kubelet, chúng không tự biến mất. Đặt ô cuối để drain không chờ chúng.</p>` : ''}`;
}

/* the dialog's choices: confirmAction collects the checkboxes, the number inputs are read here (also right after it closed) */
function naDrainOpts(o) {
  const box = $('modalBox'), v = n => box.querySelector(`input[name=${n}]`)?.value ?? '';
  const g = v('grace'), t = v('timeout'), sw = v('skipWait');
  return { deleteEmptyDirData: !!o.deleteEmptyDirData, force: !!o.force,
    gracePeriodSeconds: g === '' ? null : Math.max(0, +g), timeoutSeconds: Math.max(10, +t || 300),
    skipWaitForDeleteTimeoutSeconds: sw === '' || +sw <= 0 ? null : +sw };
}

async function openDrain(n) {
  let st, pv;
  try {
    st = await api('GET', 'node/drain?name=' + encodeURIComponent(n.name));
    if (st.status === 'running' || st.status === 'queued') return drainProgress(st.batch ? st.batch.split(',') : [n.name]);
    pv = await api('GET', 'node/drain/preview?name=' + encodeURIComponent(n.name));
  } catch (e) { return toast(e.message, 'err'); }
  const by = c => pv.pods.filter(p => p.category === c);
  const moved = pv.pods.filter(p => ['evict', 'emptydir', 'unmanaged'].includes(p.category)).length;
  const skipped = by('daemonset').length + by('mirror').length;
  const unmanaged = by('unmanaged'), emptyDir = pv.pods.filter(p => p.emptyDir), terminating = by('terminating');
  const tightPdb = pv.pdbs.filter(b => b.disruptionsAllowed < 1);
  const rows = pv.pods.map(p => {
    const [what, tip, cls] = NA_CAT[p.category] || [p.category, '', ''];
    const extra = [p.pdb && 'PDB ' + p.pdb, p.emptyDir && p.category === 'unmanaged' && 'mất emptyDir', p.terminatingFor != null && `từ ${p.terminatingFor}s trước`].filter(Boolean);
    return `<tr><td><b>${esc(p.name)}</b><div class="sub">${esc(p.namespace)}${p.owner ? ' · ' + esc(p.owner) : ''}</div></td>
      <td class="${cls}" title="${esc(tip)}">${esc(what)}${extra.length ? `<div class="sub">${esc(extra.join(' · '))}</div>` : ''}</td></tr>`;
  }).join('');
  const prior = st.status !== 'none' && st.finished ? `<p class="${st.status === 'done' ? '' : 'warn'}">Lần drain trước (${naAgo(st.finished)} trước): ${esc(st.message)}</p>` : '';
  const res = await confirmAction({
    title: `Drain node ${n.name}`, confirmLabel: `Drain (${moved} pod)`, danger: true, requireText: isProd() ? n.name : null,
    cmd: o => kc.drain(n, naDrainOpts(o)),
    body: `${prior}<p>Cordon node, rồi dời từng pod sang node khác qua <b>Eviction API</b> (giống <code>kubectl drain</code>): PodDisruptionBudget được tôn trọng, pod bị chặn sẽ được thử lại cho tới khi hết thời gian chờ. Node <b>vẫn cordon</b> sau khi xong; bấm Uncordon khi bảo trì xong.</p>
      <div class="na-sum"><span class="pill">${moved} pod dời đi</span>${skipped ? `<span class="pill">${skipped} bỏ qua (DaemonSet / static)</span>` : ''}${terminating.length ? `<span class="pill warn">${terminating.length} đang Terminating</span>` : ''}${by('done').length ? `<span class="pill">${by('done').length} đã xong</span>` : ''}</div>
      ${tightPdb.length ? `<p class="warn">PodDisruptionBudget đang không cho phép gián đoạn: ${tightPdb.map(b => `<code>${esc(b.namespace)}/${esc(b.name)}</code>`).join(', ')}. Drain sẽ chờ tới khi các pod khác của ứng dụng Ready (hoặc hết thời gian).</p>` : ''}
      ${naOptionFields({ emptyDir: emptyDir.length, unmanaged, terminating: terminating.length })}
      ${pv.pods.length ? `<details class="na-pods" ${pv.pods.length <= 12 ? 'open' : ''}><summary>${pv.pods.length} pod trên node</summary><table class="tbl"><tbody>${rows}</tbody></table></details>` : '<p>Không có pod nào trên node.</p>'}`,
  });
  if (!res) return;
  const o = naDrainOpts(res);
  if (emptyDir.length && !o.deleteEmptyDirData) return toast('Cần chọn xoá dữ liệu emptyDir để drain', 'err');
  if (unmanaged.length && !o.force) return toast('Cần chọn --force: có pod không có controller', 'err');
  try { await api('POST', 'node/drain', { name: n.name, ...o }); drainProgress([n.name]); }
  catch (e) { toast(e.message, 'err'); }
}

/* ---------------- drain several nodes, one after another ---------------- */
async function openDrainMany(preselect) {
  let nodes;
  try { nodes = await api('GET', 'node/list'); } catch (e) { return toast(e.message, 'err'); }
  const running = nodes.filter(x => x.drain === 'running' || x.drain === 'queued');
  if (running.length) {
    const st = await api('GET', 'node/drain?name=' + encodeURIComponent(running[0].name)).catch(() => ({}));
    return drainProgress(st.batch ? st.batch.split(',') : running.map(x => x.name));
  }
  const picked = new Set(preselect ? [preselect] : []);
  naMany = { picked, nodes };
  const cmd = o => { const names = nodes.filter(x => picked.has(x.name)).map(x => x.name); return kc.drainMany(names, naDrainOpts(o)); };
  const res = await confirmAction({
    title: 'Drain nhiều node', confirmLabel: 'Drain lần lượt', danger: true, cmd,
    body: `<p>Drain <b>lần lượt từng node</b> theo thứ tự trong danh sách: node sau chỉ bắt đầu khi node trước đã trống, nên cluster không mất quá một node cùng lúc. Một node lỗi hoặc bị dừng thì các node còn lại <b>không chạy</b>. Các node đều <b>vẫn cordon</b> sau khi xong.</p>
      <div class="na-nodes" id="naNodes">${nodes.map(x => `<label class="${x.ready ? '' : 'nr'}"><input type="checkbox" data-node="${esc(x.name)}" ${picked.has(x.name) ? 'checked' : ''}>
        <b>${esc(x.name)}</b><span class="pill ${/control-plane|master/.test(x.roles) ? 'warn' : ''}">${esc(x.roles)}</span>
        ${x.ready ? '' : '<span class="pill warn">NotReady</span>'}${x.cordoned ? '<span class="pill">cordoned</span>' : ''}
        <span class="muted small">${x.pods} pod</span></label>`).join('')}</div>
      <p class="warn" id="naManyWarn" hidden></p>
      ${naOptionFields({ many: true })}`,
  });
  naMany = null;
  // the checkboxes of the node list carry data-node, not name: collectChecks doesn't see them, `picked` does
  if (!res) return;
  const names = nodes.filter(x => picked.has(x.name)).map(x => x.name);
  if (!names.length) return toast('Chưa chọn node nào', 'err');
  try { await api('POST', 'node/drain', { names, ...naDrainOpts(res) }); drainProgress(names); }
  catch (e) { toast(e.message, 'err'); }
}
let naMany = null; // the open multi-node dialog: { picked: Set of names, nodes }
/* capture phase: runs before confirmAction's own change listener, which recomputes the kubectl line from `picked` */
document.addEventListener('change', e => {
  const c = e.target.closest?.('#naNodes input[data-node]');
  if (!c || !naMany) return;
  c.checked ? naMany.picked.add(c.dataset.node) : naMany.picked.delete(c.dataset.node);
  const ready = naMany.nodes.filter(x => x.ready), left = ready.filter(x => !naMany.picked.has(x.name) && !x.cordoned);
  const cp = naMany.nodes.filter(x => naMany.picked.has(x.name) && /control-plane|master/.test(x.roles));
  const w = [!left.length && naMany.picked.size ? 'Sau khi drain sẽ <b>không còn node Ready nào nhận pod</b>: pod bị dời sẽ Pending.' : '',
    cp.length ? `Có node control-plane: ${cp.map(x => `<code>${esc(x.name)}</code>`).join(', ')}.` : ''].filter(Boolean).join(' ');
  $('naManyWarn').innerHTML = w; $('naManyWarn').hidden = !w;
}, true);

let naPoll = null;
/* progress of one drain, or of several nodes drained one after another */
function drainProgress(names) {
  clearTimeout(naPoll);
  const one = names.length === 1;
  openModal(`<div class="m-head"><h3>Drain ${one ? 'node ' + esc(names[0]) : names.length + ' node'}</h3><button class="icon-btn sm" data-x aria-label="Đóng"><svg class="i" viewBox="0 0 24 24"><path d="M6 6l12 12M18 6L6 18"/></svg></button></div>
    ${contextBar()}<div class="m-body" id="naDrain"><div class="dp-loading"><div class="spinner"></div>Đang tải…</div></div>
    <div class="m-foot"><span class="muted small" id="naHint">Đóng hộp thoại không dừng drain.</span><span style="flex:1"></span>
      <button class="btn danger-outline" id="naCancel" hidden>Dừng drain</button><button class="btn" id="naUncordon" hidden>Uncordon ${one ? '' : 'tất cả'}</button><button class="btn primary" data-x>Đóng</button></div>`,
    box => {
      box.addEventListener('click', async e => {
        if (e.target.closest('[data-x]')) return closeModal(false);
        if (e.target.closest('#naCancel')) {
          const cur = box.dataset.current || names[0];
          try { toast((await api('POST', 'node/drain/cancel', { name: cur })).message); } catch (err) { toast(err.message, 'err'); }
        }
        if (e.target.closest('#naUncordon')) {
          closeModal(false);
          for (const name of names) await run('uncordon', () => api('POST', 'node/cordon', { name, cordon: false }));
        }
      });
    });
  const podsTable = s => `<table class="tbl"><tbody>${(s.pods || []).map(p => {
    const [t, cls] = NA_ST[p.status] || [p.status, ''];
    return `<tr><td><b>${esc(p.name)}</b><div class="sub">${esc(p.namespace)}</div></td><td class="${cls}">${esc(t)}${p.message ? `<div class="sub">${esc(p.message)}</div>` : ''}</td></tr>`;
  }).join('')}</tbody></table>`;
  const count = s => { const m = (s.pods || []).filter(p => p.status !== 'skipped' || p.category === 'terminating'); return [m.filter(p => p.status === 'gone' || p.status === 'skipped').length, m.length]; };
  const bar = (pct, tone) => `<div class="na-bar"><span style="width:${pct}%;background:var(--${tone})"></span></div>`;
  const paint = list => {
    const el = $('naDrain');
    if (!el) return false; // dialog closed
    const active = list.some(s => s.status === 'running' || s.status === 'queued');
    const cur = list.find(s => s.status === 'running');
    $('modalBox').dataset.current = cur?.node || list.find(s => s.status === 'queued')?.node || '';
    if (one) {
      const s = list[0], [gone, total] = count(s), pct = total ? Math.round(gone * 100 / total) : 100;
      el.innerHTML = `<p class="${s.status === 'error' || s.status === 'cancelled' ? 'warn' : ''}"><b>${esc(s.message || '')}</b></p>
        ${bar(pct, s.status === 'done' ? 'ok' : s.status === 'running' ? 'accent' : 'warn')}
        <div class="muted small" style="margin:6px 0 10px">${gone}/${total} pod đã rời node${s.status === 'running' ? ' · cập nhật mỗi giây' : ''}</div>${podsTable(s)}`;
    } else {
      const done = list.filter(s => s.status === 'done').length;
      el.innerHTML = `<p><b>${done}/${list.length} node đã drain xong</b>${active ? ' · cập nhật mỗi giây' : ''}</p>
        ${bar(Math.round(done * 100 / list.length), active ? 'accent' : done === list.length ? 'ok' : 'warn')}
        <div class="na-batch">${list.map((s, i) => {
          const [t, cls] = NA_DST[s.status] || [s.status, ''], [gone, total] = count(s);
          return `<details ${s.status === 'running' || (s.status === 'error' && !active) ? 'open' : ''}><summary><span class="na-i">${i + 1}</span><b>${esc(s.node)}</b>
            <span class="na-st ${cls}">${esc(t)}</span>${total ? `<span class="muted small">${gone}/${total} pod</span>` : ''}</summary>
            <div class="na-msg ${s.status === 'error' || s.status === 'cancelled' ? 'warn' : ''}">${esc(s.message || '')}</div>${total ? podsTable(s) : ''}</details>`;
        }).join('')}</div>`;
    }
    $('naCancel').hidden = !active;
    $('naUncordon').hidden = active;
    $('naHint').hidden = !active;
    return active;
  };
  const fetchAll = async () => {
    const all = await api('GET', 'node/drains');
    return names.map(n => all.find(s => s.node === n) || { node: n, status: 'none', message: '', pods: [] });
  };
  const tick = async () => {
    let list = null;
    try { list = await fetchAll(); } catch (e) { /* retried below */ }
    if (list && !paint(list)) {
      state.details.at = 0; if (state.selected) refreshPanel();
      const bad = list.filter(s => s.status !== 'done');
      if (!bad.length) toast(one ? list[0].message : `Đã drain xong ${list.length} node`);
      else toast(one ? bad[0].message : `${bad[0].node}: ${bad[0].message}`, 'err');
      return;
    }
    if ($('naDrain')) naPoll = setTimeout(tick, 1000);
  };
  tick();
}

/* ---------------- taints & labels: the node's live state, read fresh for the editors ---------------- */
async function naLive(n) {
  const m = await api('GET', `manifest?kind=Node&namespace=&name=${encodeURIComponent(n.name)}&status=false`);
  return jsyaml.load(m.yaml) || {};
}

const NA_EFFECTS = [['NoSchedule', 'Không xếp pod mới (pod đang chạy giữ nguyên)'], ['PreferNoSchedule', 'Tránh xếp pod mới nếu còn chỗ khác'],
  ['NoExecute', 'Đuổi ngay pod đang chạy không có toleration']];
const naSystemTaint = k => /^node\.kubernetes\.io\/|^node\.cloudprovider\.kubernetes\.io\//.test(k);

async function openTaints(n) {
  let live;
  try { live = await naLive(n); } catch (e) { return toast(e.message, 'err'); }
  const cur = live.spec?.taints || [];
  const removed = new Set(), added = [];
  const fx = () => ({
    add: added.filter(t => t.key.trim()).map(t => ({ key: t.key.trim(), value: t.value.trim(), effect: t.effect })),
    remove: [...removed].map(i => ({ key: cur[i].key, effect: cur[i].effect })),
  });
  const effSel = (i, v) => `<select data-f="effect" data-i="${i}">${NA_EFFECTS.map(([e, d]) => `<option value="${e}" title="${esc(d)}" ${e === v ? 'selected' : ''}>${e}</option>`).join('')}</select>`;
  const draw = () => {
    const box = $('naTaints'); if (!box) return;
    const c = fx();
    box.innerHTML = `
      <p>Taint “đẩy” pod khỏi node: chỉ pod có <b>toleration</b> khớp mới được xếp lên (<code>NoSchedule</code>) hoặc ở lại (<code>NoExecute</code>).</p>
      <table class="tbl na-tt"><thead><tr><th>Key</th><th>Value</th><th>Effect</th><th></th></tr></thead><tbody>
      ${cur.map((t, i) => `<tr class="${removed.has(i) ? 'na-del' : ''}"><td class="mono">${esc(t.key)}${naSystemTaint(t.key) ? '<div class="sub">Kubernetes tự gắn: gỡ đi có thể bị gắn lại</div>' : ''}</td>
        <td class="mono">${esc(t.value || '')}</td><td class="mono">${esc(t.effect)}</td>
        <td class="r"><button class="tool" data-rm="${i}">${removed.has(i) ? 'Giữ lại' : 'Gỡ'}</button></td></tr>`).join('')}
      ${added.map((t, i) => `<tr class="na-new"><td><input data-f="key" data-i="${i}" value="${esc(t.key)}" placeholder="vd. dedicated" spellcheck="false"></td>
        <td><input data-f="value" data-i="${i}" value="${esc(t.value)}" placeholder="(tuỳ chọn)" spellcheck="false"></td><td>${effSel(i, t.effect)}</td>
        <td class="r"><button class="tool" data-drop="${i}" aria-label="Bỏ dòng này">×</button></td></tr>`).join('')}
      ${!cur.length && !added.length ? '<tr><td colspan="4" class="dim">Node chưa có taint nào.</td></tr>' : ''}
      </tbody></table>
      <div class="na-add"><button class="tool" data-add>+ Thêm taint</button>
        <span class="muted small">Mẫu:</span>
        <button class="chip" data-preset="dedicated||NoSchedule">dedicated=…:NoSchedule</button>
        <button class="chip" data-preset="maintenance|true|NoExecute">maintenance=true:NoExecute</button>
        <button class="chip" data-preset="node-role.kubernetes.io/control-plane||NoSchedule">control-plane:NoSchedule</button></div>
      ${c.add.some(t => t.effect === 'NoExecute') ? '<p class="warn">NoExecute đuổi <b>ngay</b> mọi pod không có toleration (kể cả pod không có controller), không qua PodDisruptionBudget. Muốn dời pod an toàn hãy dùng Drain.</p>' : ''}
      ${kcLine(() => kc.taint(n, fx().add, fx().remove), 'naKc')}`;
    $('naSave').disabled = !c.add.length && !c.remove.length;
  };
  openModal(`<div class="m-head"><h3>Sửa taints node ${esc(n.name)}</h3><button class="icon-btn sm" data-x aria-label="Đóng"><svg class="i" viewBox="0 0 24 24"><path d="M6 6l12 12M18 6L6 18"/></svg></button></div>
    ${contextBar()}<div class="m-body" id="naTaints"></div>
    <div class="m-foot"><button class="btn" data-x>Huỷ</button><button class="btn primary" id="naSave" disabled>Lưu taints</button></div>`,
    box => {
      box.addEventListener('click', async e => {
        const b = e.target.closest('button'); if (!b) return;
        if (b.matches('[data-x]')) return closeModal(false);
        if (b.dataset.rm != null) { const i = +b.dataset.rm; removed.has(i) ? removed.delete(i) : removed.add(i); draw(); }
        if (b.dataset.drop != null) { added.splice(+b.dataset.drop, 1); draw(); }
        if (b.matches('[data-add]')) { added.push({ key: '', value: '', effect: 'NoSchedule' }); draw(); box.querySelector('.na-new:last-child input')?.focus(); }
        if (b.dataset.preset) { const [key, value, effect] = b.dataset.preset.split('|'); added.push({ key, value, effect }); draw(); }
        if (b.id === 'naSave') {
          const c = fx();
          b.disabled = true;
          try { toast((await api('POST', 'node/taints', { name: n.name, ...c })).message); closeModal(true); state.details.at = 0; if (state.selected) refreshPanel(); }
          catch (err) { toast(err.message, 'err'); b.disabled = false; }
        }
      });
      // typing keeps focus: only the parts that depend on the values are refreshed
      box.addEventListener('input', e => {
        const f = e.target.dataset.f; if (!f) return;
        added[+e.target.dataset.i][f] = e.target.value;
        $('naSave').disabled = !fx().add.length && !fx().remove.length;
        kcUpdate($('naKc'), kc.taint(n, fx().add, fx().remove));
      });
      box.addEventListener('change', e => { if (e.target.dataset.f === 'effect') draw(); });
      draw();
    });
}

/* labels kubelet / cloud controllers set themselves: shown, not editable */
const naSystemLabel = k => /^(kubernetes\.io\/(hostname|os|arch)|beta\.kubernetes\.io\/|node\.kubernetes\.io\/instance-type|topology\.kubernetes\.io\/|failure-domain\.beta\.kubernetes\.io\/|node\.k3s\.io\/|k3s\.io\/|eks\.amazonaws\.com\/|cloud\.google\.com\/|kubernetes\.azure\.com\/)/.test(k);

async function openLabels(n) {
  let live;
  try { live = await naLive(n); } catch (e) { return toast(e.message, 'err'); }
  const cur = live.metadata?.labels || {};
  const keys = Object.keys(cur).sort((a, b) => naSystemLabel(a) - naSystemLabel(b) || a.localeCompare(b));
  const edits = {}, removed = new Set(), added = [];
  const fx = () => {
    const set = {};
    for (const [k, v] of Object.entries(edits)) if (!removed.has(k) && v !== cur[k]) set[k] = v;
    added.forEach(a => { if (a.key.trim()) set[a.key.trim()] = a.value.trim(); });
    return { set, remove: [...removed] };
  };
  const changed = () => { const c = fx(); return Object.keys(c.set).length + c.remove.length > 0; };
  const draw = () => {
    const box = $('naLabels'); if (!box) return;
    box.innerHTML = `
      <p>Label của node dùng cho <code>nodeSelector</code>, <code>nodeAffinity</code>, topology spread và vai trò (<code>node-role.kubernetes.io/&lt;vai trò&gt;</code>). Đổi label <b>không dời pod đang chạy</b>; chỉ ảnh hưởng việc xếp pod mới.</p>
      <table class="tbl na-tt"><thead><tr><th>Key</th><th>Value</th><th></th></tr></thead><tbody>
      ${keys.map(k => {
        const sys = naSystemLabel(k), del = removed.has(k);
        return `<tr class="${del ? 'na-del' : ''}"><td class="mono">${esc(k)}${sys ? '<div class="sub">kubelet / cloud tự đặt</div>' : ''}</td>
          <td>${sys || del ? `<span class="mono">${esc(cur[k])}</span>` : `<input data-k="${esc(k)}" value="${esc(edits[k] ?? cur[k])}" spellcheck="false">`}</td>
          <td class="r">${sys ? '' : `<button class="tool" data-rm="${esc(k)}">${del ? 'Giữ lại' : 'Gỡ'}</button>`}</td></tr>`;
      }).join('')}
      ${added.map((a, i) => `<tr class="na-new"><td><input data-f="key" data-i="${i}" value="${esc(a.key)}" placeholder="vd. disktype" spellcheck="false"></td>
        <td><input data-f="value" data-i="${i}" value="${esc(a.value)}" placeholder="vd. ssd" spellcheck="false"></td>
        <td class="r"><button class="tool" data-drop="${i}" aria-label="Bỏ dòng này">×</button></td></tr>`).join('')}
      </tbody></table>
      <div class="na-add"><button class="tool" data-add>+ Thêm label</button>
        <span class="muted small">Mẫu:</span>
        <button class="chip" data-preset="node-role.kubernetes.io/worker|">vai trò worker</button>
        <button class="chip" data-preset="disktype|ssd">disktype=ssd</button></div>
      ${kcLine(() => { const c = fx(); return kc.label(n, c.set, c.remove); }, 'naKc')}`;
    $('naSave').disabled = !changed();
  };
  const refresh = () => { $('naSave').disabled = !changed(); const c = fx(); kcUpdate($('naKc'), kc.label(n, c.set, c.remove)); };
  openModal(`<div class="m-head"><h3>Sửa labels node ${esc(n.name)}</h3><button class="icon-btn sm" data-x aria-label="Đóng"><svg class="i" viewBox="0 0 24 24"><path d="M6 6l12 12M18 6L6 18"/></svg></button></div>
    ${contextBar()}<div class="m-body" id="naLabels"></div>
    <div class="m-foot"><button class="btn" data-x>Huỷ</button><button class="btn primary" id="naSave" disabled>Lưu labels</button></div>`,
    box => {
      box.addEventListener('click', async e => {
        const b = e.target.closest('button'); if (!b) return;
        if (b.matches('[data-x]')) return closeModal(false);
        if (b.dataset.rm != null) { const k = b.dataset.rm; removed.has(k) ? removed.delete(k) : removed.add(k); draw(); }
        if (b.dataset.drop != null) { added.splice(+b.dataset.drop, 1); draw(); }
        if (b.matches('[data-add]')) { added.push({ key: '', value: '' }); draw(); box.querySelector('.na-new:last-child input')?.focus(); }
        if (b.dataset.preset) { const [key, value] = b.dataset.preset.split('|'); added.push({ key, value }); draw(); }
        if (b.id === 'naSave') {
          const c = fx();
          const keysTouched = [...Object.keys(c.set), ...c.remove];
          if (keysTouched.some(naSystemLabel)) return toast('Không sửa label do kubelet / cloud tự đặt', 'err');
          b.disabled = true;
          try { toast((await api('POST', 'node/labels', { name: n.name, ...c })).message); closeModal(true); state.details.at = 0; if (state.selected) refreshPanel(); }
          catch (err) { toast(err.message, 'err'); b.disabled = false; }
        }
      });
      box.addEventListener('input', e => {
        if (e.target.dataset.k != null) edits[e.target.dataset.k] = e.target.value;
        else if (e.target.dataset.f) added[+e.target.dataset.i][e.target.dataset.f] = e.target.value;
        else return;
        refresh();
      });
      draw();
    });
}
