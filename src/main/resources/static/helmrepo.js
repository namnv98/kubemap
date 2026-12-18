'use strict';
/*
 * Helm view, "Repo chart" mode: the charts and versions in a Helm repository (HelmRepos.java), install a version,
 * and for writable repos (Nexus helm-hosted, ChartMuseum) upload a packaged chart, delete versions, clean up old versions
 * (keep the N newest, never versions the cluster's releases run). Static repos (GitHub Pages…) and Nexus proxy / group
 * are read-only. Reuses the Registry view's styles (rg-*). Depends on helm.js / helm-install.js (openInstall), app.js,
 * actions.js (api, toast, openModal, closeModal, confirmAction), registry.js (RG_IC, rgEmpty, rgDate, rgAgo).
 */
const hr = { mode: store.get('helm.mode') === 'repo' ? 'repo' : 'rel', repos: null, repo: store.get('hr.repo') || '', idx: null, chart: null,
  q: '', sel: new Set(), loading: false, err: null };
const HR_KIND = { nexus: 'Nexus', chartmuseum: 'ChartMuseum', static: 'Repo tĩnh' };

/* the mode switch in the Helm header, and the pane under it */
function hrInit() {
  const bar = $('helm').querySelector('.tl-bar');
  if (!bar || $('hmMode')) return;
  ($('hmInfoWrap') || bar.querySelector('.hm-title')).insertAdjacentHTML('afterend', `<div class="seg hm-mode" id="hmMode" role="tablist" aria-label="Chế độ Helm">
    <button data-hmode="rel" role="tab">Releases</button><button data-hmode="repo" role="tab">Repo chart</button></div>`);
  bar.insertAdjacentHTML('afterend', '<div class="hr-pane" id="hrPane" hidden></div>');
  hrSetMode(hr.mode, true);
}
function hrSetMode(m, quiet) {
  hr.mode = m; store.set('helm.mode', m);
  $('helm').classList.toggle('hm-repomode', m === 'repo');
  $('hrPane').hidden = m !== 'repo';
  document.querySelectorAll('#hmMode [data-hmode]').forEach(b => { b.classList.toggle('on', b.dataset.hmode === m); b.setAttribute('aria-selected', b.dataset.hmode === m); });
  if (m === 'repo') { if (!hr.repos) hrLoadRepos(); else hrRender(); }
}

async function hrLoadRepos() {
  try {
    const r = await fetch('/api/helm-repo/list');
    hr.repos = r.ok ? (await r.json()).filter(x => !x.oci) : [];
    if (!r.ok) hr.err = (await r.json().catch(() => ({}))).error || r.statusText;
  } catch (e) { hr.repos = []; hr.err = e.message; }
  if (!hr.repos.some(x => x.name === hr.repo)) hr.repo = hr.repos[0]?.name || '';
  hrRender();
  if (hr.repo) hrLoadIndex(false);
}
async function hrLoadIndex(refresh = true) {
  if (!hr.repo) return;
  const repo = hr.repo;
  hr.loading = true; hr.err = null; if (refresh || !hr.idx || hr.idx.repo !== repo) hrRender();
  try {
    const r = await fetch('/api/helm-repo/index?' + new URLSearchParams({ repo, refresh }));
    const d = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(d.error || r.statusText);
    if (hr.repo !== repo) return;
    hr.idx = d;
    if (!d.charts.some(c => c.name === hr.chart)) { hr.chart = d.charts[0]?.name || null; hr.sel = new Set(); }
    if (!refresh && !d.charts.length) return hrLoadIndex(true); // first look at an empty cache: ask the repo
  } catch (e) { if (hr.repo === repo) { hr.err = e.message; hr.idx = null; } }
  hr.loading = false;
  hrRender();
}

function hrRender() {
  const pane = $('hrPane');
  if (!pane || hr.mode !== 'repo') return;
  if (typeof auth !== 'undefined' && auth.enabled && !auth.admin) {
    pane.innerHTML = `<section class="sx-tcard rg-card hr-card">${rgEmpty(RG_IC.key + '<b>Xem nội dung Helm repo cần tài khoản admin</b>', 'Máy chủ Kubemap đọc repo bằng tài khoản helm đã lưu, nên chỉ admin được dùng.')}</section>`;
    return;
  }
  const keep = { list: pane.querySelector('.rg-repos')?.scrollTop, tbl: pane.querySelector('.rg-right > .sx-twrap')?.scrollTop, chart: pane.dataset.chart };
  pane.dataset.chart = hr.chart || '';
  const repos = hr.repos || [], d = hr.idx, writable = !!d?.writable;
  const kind = d ? `<span class="hr-kind ${writable ? 'w' : ''}" title="${esc(d.why || (writable ? 'Upload / xoá được bằng tài khoản helm đã lưu' : ''))}">${esc(HR_KIND[d.kind] || d.kind)}${d.nexusType && d.nexusType !== '?' ? ' ' + esc(d.nexusType) : ''} · ${writable ? 'ghi được' : 'chỉ đọc'}</span>` : '';
  const bar = `<div class="sx-tbar rg-conn">
    <label class="rg-lbl">Repo <select id="hrRepo" aria-label="Helm repo">${repos.map(r => `<option value="${esc(r.name)}" ${r.name === hr.repo ? 'selected' : ''}>${esc(r.name)} · ${esc(r.url)}</option>`).join('')}</select></label>
    ${kind}
    <button class="icon-btn sm rg-refresh ${hr.loading ? 'spin' : ''}" data-hrrefresh ${hr.loading ? 'disabled' : ''} title="helm repo update rồi đọc lại" aria-label="Cập nhật index">${RG_IC.refresh}</button>
    <div class="spacer"></div>
    ${writable && state.writeEnabled ? `<button class="btn sm" data-hrclean title="Xoá version cũ, giữ N version mới nhất của mỗi chart">${RG_IC.broom}Dọn version</button>
      <button class="btn primary sm" data-hrupload title="Upload chart đóng gói (.tgz từ helm package)">${RG_IC.up}Upload chart</button>` : ''}</div>`;
  if (!repos.length) {
    pane.innerHTML = `<section class="sx-tcard rg-card hr-card">${bar}${rgEmpty(hr.err ? 'Không đọc được danh sách repo: ' + esc(hr.err) : 'Chưa có Helm repo nào.', 'Thêm repo ở nút <b>Repo</b> phía trên (repo private: nhập username / password). Chart OCI (oci://…) xem ở màn Registry.')}</section>`;
    return;
  }
  let left = '', right = '';
  if (!d) left = rgEmpty(hr.err ? '<span class="bad">' + esc(hr.err) + '</span>' : 'Đang đọc index của repo…');
  else {
    const q = hr.q.toLowerCase(), list = d.charts.filter(c => !q || c.name.toLowerCase().includes(q) || (c.description || '').toLowerCase().includes(q));
    left = `<div class="rg-rhead"><div class="search sm"><svg class="i lead" viewBox="0 0 24 24"><circle cx="11" cy="11" r="7"/><path d="M20 20l-3.5-3.5"/></svg>
        <input id="hrQ" type="search" placeholder="Lọc chart…" autocomplete="off" value="${esc(hr.q)}" aria-label="Lọc chart"></div><span class="gv-count">${list.length}/${d.charts.length}</span></div>
      ${d.updateError ? `<div class="rg-err">${RG_IC.warn}<span>helm repo update lỗi, đang xem index cũ: ${esc(d.updateError)}</span></div>` : ''}
      <div class="rg-repos">${list.slice(0, 1000).map(c => `<button class="rg-repo hr-chart ${c.name === hr.chart ? 'on' : ''}" data-hrchart="${esc(c.name)}" title="${esc(c.description || c.name)}">
          ${RG_IC.box}<span>${esc(c.name)}</span><small>${esc(c.versions[0]?.version || '')} · ${c.versions.length}</small></button>`).join('') || '<div class="muted rg-pad">Repo chưa có chart nào.</div>'}</div>`;
    const c = d.charts.find(x => x.name === hr.chart);
    if (!c) right = rgEmpty(d.charts.length ? 'Chọn một chart.' : (writable ? 'Repo trống: bấm <b>Upload chart</b> để thêm.' : 'Repo trống.'));
    else {
      const can = writable && state.writeEnabled, nsel = hr.sel.size;
      const rows = c.versions.map(v => {
        const used = v.usedBy.length > 0, on = hr.sel.has(v.version);
        return `<tr class="${on ? 'rg-on' : ''} ${used ? 'hr-used' : ''}">${can ? `<td class="rg-ck">${used ? '' : `<input type="checkbox" data-hrsel="${esc(v.version)}" ${on ? 'checked' : ''} aria-label="Chọn ${esc(v.version)}">`}</td>` : ''}
          <td class="nm"><span class="rg-tg">${esc(v.version)}</span>${v.deprecated ? ' <span class="sx-flag">deprecated</span>' : ''}</td>
          <td class="txt"><span class="cv">${esc(v.appVersion || '—')}</span></td>
          <td class="txt rg-when">${v.created ? `<span class="cv">${rgAgo(v.created)}</span><small>${rgDate(v.created)}</small>` : '<span class="dash">—</span>'}</td>
          <td class="txt">${used ? `<span class="hr-use" title="${esc(v.usedBy.join('\n'))}">${RG_IC.run}${v.usedBy.length} release</span>` : '<span class="dash">—</span>'}</td>
          <td class="rg-acts">
            <button class="icon-btn sm" data-hrcopy="${esc(`helm install ${c.name} ${hr.repo}/${c.name} --version ${v.version}`)}" title="Sao chép lệnh helm install" aria-label="Sao chép lệnh">${RG_IC.copy}</button>
            ${state.writeEnabled ? `<button class="icon-btn sm" data-hrinstall="${esc(v.version)}" title="Cài version này vào cụm" aria-label="Cài">${RG_IC.deploy}</button>` : ''}
            ${can && !used ? `<button class="icon-btn sm danger" data-hrdel="${esc(v.version)}" title="Xoá version này khỏi repo" aria-label="Xoá version">${RG_IC.del}</button>` : ''}</td></tr>`;
      }).join('');
      right = `<div class="rg-thead"><b class="mono">${esc(c.name)}</b><span class="gv-count">${c.versions.length} version</span>
          <span class="muted hr-desc" title="${esc(c.description || '')}">${esc(c.description || '')}</span></div>
        ${!writable && d.why ? `<div class="hr-note">${RG_IC.warn}<span>${esc(d.why)}</span></div>` : ''}
        ${nsel ? `<div class="rg-bulk"><b>Đã chọn ${nsel} version</b><button class="linkbtn" data-hrselnone>Bỏ chọn</button><span class="spacer"></span>
          <button class="btn sm danger" data-hrdelsel>${RG_IC.del}Xoá ${nsel} version</button></div>` : ''}
        <div class="sx-twrap"><table class="gv-t dense sx-t rg-t hr-t"><colgroup>${can ? '<col class="w-ck">' : ''}<col><col class="w-app"><col class="w-date"><col class="w-use"><col class="w-act"></colgroup>
          <thead><tr>${can ? '<th class="rg-ck"></th>' : ''}<th><span>Version</span></th><th><span>App version</span></th><th><span>Ngày tạo</span></th><th><span>Đang chạy</span></th><th aria-label="Thao tác"></th></tr></thead>
          <tbody>${rows}</tbody></table></div>`;
    }
  }
  pane.innerHTML = `<section class="sx-tcard rg-card hr-card">${bar}<div class="rg-split"><div class="rg-left">${left}</div><div class="rg-right">${right}</div></div></section>`;
  if (keep.list != null && pane.querySelector('.rg-repos')) pane.querySelector('.rg-repos').scrollTop = keep.list;
  if (keep.tbl != null && keep.chart === pane.dataset.chart && pane.querySelector('.rg-right > .sx-twrap')) pane.querySelector('.rg-right > .sx-twrap').scrollTop = keep.tbl;
  const f = document.activeElement?.id; if (f === 'hrQ') { const i = $('hrQ'); i?.focus(); i?.setSelectionRange(i.value.length, i.value.length); }
}

// ------------------------------------------------------------------ actions

async function hrDelete(versions) {
  const c = hr.chart, r = await confirmAction({ title: versions.length > 1 ? `Xoá ${versions.length} version của ${c}?` : `Xoá ${c} ${versions[0]}?`, ns: '', danger: true,
    confirmLabel: `Xoá ${versions.length} version`, requireText: versions.length > 1 ? String(versions.length) : versions[0],
    body: `<p>Xoá khỏi repo <b>${esc(hr.repo)}</b>:</p><div class="rg-tglist">${versions.map(v => `<span class="rg-tg">${esc(v)}</span>`).join('')}</div>
      <p class="muted">Release đang chạy không bị ảnh hưởng, nhưng không cài / nâng cấp lên các version này được nữa. Version đang được release trong cụm dùng không xoá được.</p>` });
  if (!r) return;
  try { const x = await api('POST', 'helm-repo/delete', { repo: hr.repo, chart: c, versions }); toast(x.message); hr.sel = new Set(); hrLoadIndex(false); }
  catch (e) { toast(e.message, 'err'); }
}

function hrUpload() {
  const repo = hr.repo; let file = null;
  openModal(`<div class="m-head"><h3>Upload chart lên ${esc(repo)}</h3><button class="icon-btn sm" data-x aria-label="Đóng">${RG_IC.x}</button></div>
    <div class="m-body rg-form">
      <div class="rg-dest">${RG_IC.reg}<span>Repo: <b>${esc(repo)}</b> <span class="muted">(${esc(HR_KIND[hr.idx?.kind] || '')})</span></span></div>
      <div class="rg-drop" id="hrDrop"><input type="file" id="hrFile" accept=".tgz,application/gzip" hidden>
        <div class="rg-drop-in" id="hrDropIn">${RG_IC.up}<b>Kéo thả file chart .tgz vào đây</b><small>hoặc <button type="button" class="linkbtn" data-hrpick>chọn file</button> · tạo bằng helm package</small></div></div>
      <div class="rg-cmd"><span>Đóng gói chart trên máy</span><pre class="mono">helm package ./my-chart</pre><button class="icon-btn sm" data-hrcopy2="helm package ./my-chart" title="Sao chép" aria-label="Sao chép">${RG_IC.copy}</button></div>
      <p class="muted">Tên và version lấy từ <code>Chart.yaml</code> trong file. Repo thường không cho ghi đè version đã có: muốn đẩy lại thì tăng <code>version</code> rồi đóng gói lại. Xong Kubemap tự chạy <code>helm repo update</code>.</p>
      <div id="hrUpOut"></div>
    </div>
    <div class="m-foot"><button class="btn" data-x>Đóng</button><button class="btn primary" data-go disabled>Upload</button></div>`, box => {
    const $b = q => box.querySelector(q);
    const set = f => { file = f; $b('[data-go]').disabled = !f;
      $b('#hrDropIn').innerHTML = f ? `${RG_IC.box}<b class="mono">${esc(f.name)}</b><small>${fmtBytes(f.size)} · <button type="button" class="linkbtn" data-hrpick>đổi file</button></small>` : $b('#hrDropIn').innerHTML; };
    $b('#hrFile').addEventListener('change', e => set(e.target.files[0] || null));
    const drop = $b('#hrDrop');
    ['dragenter', 'dragover'].forEach(ev => drop.addEventListener(ev, e => { e.preventDefault(); drop.classList.add('over'); }));
    ['dragleave', 'drop'].forEach(ev => drop.addEventListener(ev, e => { e.preventDefault(); drop.classList.remove('over'); }));
    drop.addEventListener('drop', e => { const f = e.dataTransfer.files[0]; if (f) set(f); });
    box.addEventListener('click', async e => {
      if (e.target.closest('[data-x]')) { closeModal(false); return; }
      if (e.target.closest('[data-hrpick]')) { $b('#hrFile').click(); return; }
      const cp = e.target.closest('[data-hrcopy2]');
      if (cp) { try { await navigator.clipboard.writeText(cp.dataset.hrcopy2); toast('Đã sao chép'); } catch { toast('Không sao chép được', 'err'); } return; }
      if (e.target.closest('[data-go]') && file) {
        const go = $b('[data-go]'); go.disabled = true; go.textContent = 'Đang upload…';
        try {
          const r = await fetch('/api/actions/helm-repo/upload?' + new URLSearchParams({ repo }), { method: 'POST', headers: { 'X-K8s-Studio': '1', 'Content-Type': 'application/gzip' }, body: file });
          const d = await r.json().catch(() => ({}));
          if (r.status === 401) { location.href = '/login.html'; return; }
          if (!r.ok) throw new Error(d.error || r.statusText);
          toast(d.message); closeModal(true); hr.chart = d.chart; hrLoadIndex(false);
        } catch (x) { $b('#hrUpOut').innerHTML = `<div class="rg-err">${RG_IC.warn}<span>${esc(x.message)}</span></div>`; go.disabled = false; go.textContent = 'Upload'; }
      }
    });
  }, { icon: RG_IC.up.replace(/^<svg[^>]*>|<\/svg>$/g, '') });
}

function hrCleanup() {
  const repo = hr.repo, chart = hr.chart;
  let plan = null;
  openModal(`<div class="m-head"><h3>Dọn version cũ trong ${esc(repo)}</h3><button class="icon-btn sm" data-x aria-label="Đóng">${RG_IC.x}</button></div>
    <div class="m-body rg-form rg-clean">
      <div class="rg-fl"><span>Áp dụng cho</span><div class="rg-2col">
        <label class="rg-opt"><input type="radio" name="hcScope" value="one" ${chart ? 'checked' : 'disabled'}><span><b>Chart này</b><small class="mono">${esc(chart || '—')}</small></span></label>
        <label class="rg-opt"><input type="radio" name="hcScope" value="all" ${chart ? '' : 'checked'}><span><b>Mọi chart trong repo</b><small>${hr.idx?.charts.length || 0} chart</small></span></label></div></div>
      <label class="rg-fl"><span>Giữ lại</span><span class="rg-num"><input class="fk-in" type="number" min="1" id="hcKeep" value="10"><small>version mới nhất của mỗi chart (theo số version)</small></span></label>
      <p class="muted rg-note">Luôn giữ: version đang được Helm release trong cụm dùng.</p>
      <div id="hcOut"></div>
    </div>
    <div class="m-foot"><button class="btn" data-x>Đóng</button><button class="btn" data-hcprev>Xem trước</button><button class="btn danger" data-hcrun disabled>Xoá theo quy tắc</button></div>`, box => {
    const $b = q => box.querySelector(q);
    const req = dryRun => ({ repo, keepLast: +$b('#hcKeep').value, chart: box.querySelector('[name=hcScope]:checked').value === 'one' ? chart : '', dryRun });
    const reset = () => { plan = null; $b('[data-hcrun]').disabled = true; $b('[data-hcrun]').textContent = 'Xoá theo quy tắc'; $b('#hcOut').innerHTML = ''; };
    box.querySelectorAll('#hcKeep, [name=hcScope]').forEach(x => { x.addEventListener('input', reset); x.addEventListener('change', reset); });
    const show = () => {
      const rows = plan.rows.filter(r => r.delete);
      $b('#hcOut').innerHTML = `<div class="rg-plan"><div class="rg-plan-h"><b class="${plan.deleteVersions ? 'del' : ''}">Sẽ xoá ${plan.deleteVersions} version</b><span class="muted">· giữ ${plan.keepVersions}</span></div>
        <div class="rg-plan-t"><table class="gv-t dense sx-t"><thead><tr><th><span>Chart</span></th><th><span>Version</span></th><th><span>Ngày tạo</span></th><th><span>Kết quả</span></th><th><span>Lý do</span></th></tr></thead>
          <tbody>${plan.rows.map(r => `<tr><td class="txt mono">${esc(r.chart)}</td><td class="nm"><span class="rg-tg">${esc(r.version)}</span></td><td class="txt">${r.created ? esc(rgDate(r.created)) : '—'}</td>
            <td><span class="rg-res ${r.delete ? 'del' : 'keep'}">${r.delete ? 'Xoá' : 'Giữ'}</span></td><td class="txt muted">${esc(r.reason)}</td></tr>`).join('')}</tbody></table></div>
        ${rows.length ? `<label class="rg-fl rg-gate"><span>Gõ <code>${rows.length}</code> để bật nút xoá</span><input class="fk-in" id="hcGate" autocomplete="off"></label>` : '<p class="muted">Không có version nào cần xoá.</p>'}</div>`;
      $b('#hcGate')?.addEventListener('input', e => { $b('[data-hcrun]').disabled = e.target.value.trim() !== String(rows.length); });
      $b('[data-hcrun]').textContent = rows.length ? `Xoá ${rows.length} version` : 'Xoá theo quy tắc';
    };
    box.addEventListener('click', async e => {
      if (e.target.closest('[data-x]')) { closeModal(false); return; }
      if (e.target.closest('[data-hcprev]')) {
        try { plan = await api('POST', 'helm-repo/cleanup', req(true)); show(); } catch (x) { $b('#hcOut').innerHTML = `<div class="rg-err">${RG_IC.warn}<span>${esc(x.message)}</span></div>`; }
        return;
      }
      if (e.target.closest('[data-hcrun]') && plan) {
        const b = $b('[data-hcrun]'); b.disabled = true; b.textContent = 'Đang xoá…';
        try { const x = await api('POST', 'helm-repo/cleanup', req(false)); toast(x.message); closeModal(true); hrLoadIndex(false); }
        catch (x) { toast(x.message, 'err'); b.disabled = false; }
      }
    });
  }, { icon: RG_IC.broom.replace(/^<svg[^>]*>|<\/svg>$/g, '') });
}

// ------------------------------------------------------------------ events

$('helm').addEventListener('click', async e => {
  const m = e.target.closest('[data-hmode]');
  if (m) { hrSetMode(m.dataset.hmode); return; }
  if (hr.mode !== 'repo' || !e.target.closest('#hrPane')) return;
  if (e.target.closest('[data-hrrefresh]')) { hrLoadIndex(true); return; }
  const c = e.target.closest('[data-hrchart]');
  if (c) { hr.chart = c.dataset.hrchart; hr.sel = new Set(); hrRender(); return; }
  const s = e.target.closest('[data-hrsel]');
  if (s) { s.checked ? hr.sel.add(s.dataset.hrsel) : hr.sel.delete(s.dataset.hrsel); hrRender(); return; }
  if (e.target.closest('[data-hrselnone]')) { hr.sel = new Set(); hrRender(); return; }
  if (e.target.closest('[data-hrdelsel]')) { hrDelete([...hr.sel]); return; }
  const d = e.target.closest('[data-hrdel]');
  if (d) { hrDelete([d.dataset.hrdel]); return; }
  const i = e.target.closest('[data-hrinstall]');
  if (i) { openInstall({ chart: hr.repo + '/' + hr.chart, version: i.dataset.hrinstall }); return; }
  const cp = e.target.closest('[data-hrcopy]');
  if (cp) { try { await navigator.clipboard.writeText(cp.dataset.hrcopy); toast('Đã sao chép'); } catch { toast('Không sao chép được', 'err'); } return; }
  if (e.target.closest('[data-hrupload]')) { hrUpload(); return; }
  if (e.target.closest('[data-hrclean]')) { hrCleanup(); return; }
});
$('helm').addEventListener('input', e => { if (e.target.id === 'hrQ') { hr.q = e.target.value; hrRender(); } });
$('helm').addEventListener('change', e => {
  if (e.target.id === 'hrRepo') { hr.repo = e.target.value; store.set('hr.repo', hr.repo); hr.idx = null; hr.chart = null; hr.sel = new Set(); hr.q = ''; hrLoadIndex(false); }
});
hrInit();
