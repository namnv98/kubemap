'use strict';
/*
 * Helm repositories and chart install (helm CLI on the server; write-guarded, audited).
 * "Repo" lists / adds / updates / removes repos; "Cài chart" searches, loads the chart's default values into an editor,
 * then dry-runs (server-side) or installs. Depends on helm.js (hm, loadHelm), actions.js (api, openModal, closeModal, toast).
 */
function helmToolbar() {
  const bar = $('helm').querySelector('.tl-bar');
  if (bar.querySelector('#hmRepos')) return;
  const close = bar.querySelector('#hmClose');
  close.insertAdjacentHTML('beforebegin', `<div class="hm-acts">
    <button class="btn hm-act" id="hmRepos" title="Thêm / xoá / cập nhật Helm repository"><svg class="i" viewBox="0 0 24 24"><ellipse cx="12" cy="5" rx="9" ry="3"/><path d="M3 5v14a9 3 0 0 0 18 0V5"/><path d="M3 12a9 3 0 0 0 18 0"/></svg>Repo</button>
    <button class="btn primary hm-act" id="hmInstall" title="Tìm chart trong các repo và cài"><svg class="i" viewBox="0 0 24 24"><path d="M5 12h14"/><path d="M12 5v14"/></svg>Cài chart</button></div>`);
}

async function openRepos() {
  const html = list => `
    <div class="m-head"><h3>Helm repository</h3><button class="icon-btn sm" data-close aria-label="Đóng"><svg class="i" viewBox="0 0 24 24"><path d="M6 6l12 12M18 6L6 18"/></svg></button></div>
    <div class="m-body">
      ${list.length ? `<table class="tbl"><thead><tr><th>Tên</th><th>URL</th><th></th></tr></thead><tbody>${list.map(r => `<tr><td><b>${esc(r.name)}</b></td><td class="sub">${esc(r.url)}</td>
        <td><button class="btn sm danger-outline" data-rmrepo="${esc(r.name)}">Xoá</button></td></tr>`).join('')}</tbody></table>`
        : '<p class="muted">Chưa có repo nào.</p>'}
      <div class="hr-add">
        <label><span>Tên</span><input id="repoName" placeholder="vd. bitnami" autocomplete="off" spellcheck="false"></label>
        <label><span>URL</span><input id="repoUrl" placeholder="https://nexus.example.com/repository/helm-hosted/" autocomplete="off" spellcheck="false"></label>
        <label><span>Username</span><input id="repoUser" placeholder="nếu repo cần đăng nhập" autocomplete="off" spellcheck="false"></label>
        <label><span>Password / token</span><input id="repoPass" type="password" autocomplete="new-password"></label>
        <button class="btn sm primary" id="repoAdd">Thêm repo</button></div>
      <p class="muted small">Dùng chung cấu hình repo với lệnh <code>helm</code> trên máy chạy Kubemap. Password chỉ chuyển cho helm qua stdin, không ghi vào nhật ký; helm lưu nó trong file cấu hình repo của máy đó.</p>
    </div>
    <div class="m-foot"><button class="btn" id="repoUpdate">Cập nhật index (helm repo update)</button><button class="btn" data-close>Đóng</button></div>`;
  let list = [];
  try { list = await api('GET', 'helm/repos'); } catch (e) { toast(e.message, 'err'); return; }
  openModal(html(list), box => box.addEventListener('click', async e => {
    if (e.target.closest('[data-close]')) { closeModal(false); return; }
    const busy = async (btn, fn) => { btn.disabled = true; try { const r = await fn(); toast(r.message); box.innerHTML = html(await api('GET', 'helm/repos')); } catch (x) { toast(x.message, 'err'); btn.disabled = false; } };
    const rm = e.target.closest('[data-rmrepo]');
    if (rm) busy(rm, () => api('POST', 'helm/repo/remove', { name: rm.dataset.rmrepo }));
    if (e.target.closest('#repoAdd')) busy(e.target.closest('#repoAdd'), () => api('POST', 'helm/repo/add', { name: box.querySelector('#repoName').value.trim(), url: box.querySelector('#repoUrl').value.trim(),
      username: box.querySelector('#repoUser').value.trim(), password: box.querySelector('#repoPass').value }));
    if (e.target.closest('#repoUpdate')) busy(e.target.closest('#repoUpdate'), () => api('POST', 'helm/repo/update'));
  }));
}

/* "Cài chart…": every chart of every repo loaded once, filtered as you type (name / description, repo); pick one →
 * its versions, release name, namespace and default values; dry-run or install */
/* opts.chart ('repo/name') and opts.version: open with that chart and version chosen (from the Repo chart pane) */
function openInstall(opts = {}) {
  let editor = null, chosen = null, all = null, shown = [], cur = -1, sortBy = 'name', sortDir = 1;
  const nsOpts = [...$('ns').options].map(o => o.value).filter(v => v !== '*');
  openModal(`
    <div class="m-head"><h3>Cài Helm chart</h3><button class="icon-btn sm" data-close aria-label="Đóng"><svg class="i" viewBox="0 0 24 24"><path d="M6 6l12 12M18 6L6 18"/></svg></button></div>
    ${typeof contextBar === 'function' ? contextBar() : ''}
    <div class="m-body hi">
      <div class="hi-bar">
        <div class="search sm hi-q"><svg class="i lead" viewBox="0 0 24 24"><circle cx="11" cy="11" r="7"/><path d="M20 20l-3.5-3.5"/></svg>
          <input id="hiQ" type="search" placeholder="Lọc theo tên hoặc mô tả chart…" autocomplete="off" spellcheck="false" aria-controls="hiRes"></div>
        <select id="hiRepo" aria-label="Lọc theo repo"><option value="">Mọi repo</option></select>
        <span class="hi-count" id="hiCount"></span>
        <button class="btn sm" id="hiReload" title="Đọc lại danh sách chart (sau khi helm repo update)">Tải lại</button>
      </div>
      <div class="hi-results" id="hiRes" role="listbox" aria-label="Chart"><p class="muted hi-msg">Đang đọc danh sách chart…</p></div>
      <div class="hi-form" id="hiForm" hidden>
        <div class="hi-grid">
          <label>Chart <input id="hiChart" readonly></label>
          <label>Version <select id="hiVer"></select></label>
          <label>Tên release <input id="hiName" autocomplete="off" spellcheck="false"></label>
          <div class="hi-ns"><label>Namespace <input id="hiNs" list="hiNsList" value="${esc(isAll() ? 'default' : currentNs())}" autocomplete="off" spellcheck="false"><datalist id="hiNsList">${nsOpts.map(n => `<option value="${esc(n)}">`).join('')}</datalist></label>
            <label class="ck"><input type="checkbox" id="hiCreate" checked> Tạo namespace nếu chưa có</label></div>
        </div>
        <div class="hi-vh"><b>Values</b><span class="muted">mặc định của chart — sửa những gì cần, có thể xoá phần không đổi</span></div>
        <div class="hi-values" id="hiValues"></div>
        <pre class="hm-pre hi-out" id="hiOut" hidden></pre>
      </div>
    </div>
    <div class="m-foot"><button class="btn" data-close>Huỷ</button><button class="btn" id="hiDry" disabled>Kiểm tra (dry-run)</button><button class="btn primary" id="hiDo" disabled>Cài</button></div>`,
    box => {
      const $b = sel => box.querySelector(sel);
      const fold = t => String(t || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '');
      const mark = (t, q) => { const s = esc(t || ''); if (!q) return s; const i = fold(t).indexOf(q); return i < 0 ? s : esc(t.slice(0, i)) + '<mark>' + esc(t.slice(i, i + q.length)) + '</mark>' + esc(t.slice(i + q.length)); };
      const load = async () => {
        $b('#hiRes').innerHTML = '<p class="muted hi-msg">Đang đọc danh sách chart…</p>';
        try { all = await api('GET', 'helm/search'); }
        catch (e) { $b('#hiRes').innerHTML = `<p class="bad hi-msg">${esc(e.message)}</p>`; all = []; return; }
        const repos = [...new Set(all.map(c => c.name.split('/')[0]))].sort();
        $b('#hiRepo').innerHTML = '<option value="">Mọi repo</option>' + repos.map(r => `<option>${esc(r)}</option>`).join('');
        render();
        if (opts.chart && all.some(c => c.name === opts.chart)) { $b('#hiQ').value = opts.chart.split('/').pop(); render(); choose(opts.chart); }
      };
      const short = c => c.name.split('/').slice(1).join('/');
      const cmp = (a, b) => sortBy === 'repo' ? a.name.localeCompare(b.name)
        : sortBy === 'version' ? a.version.localeCompare(b.version, undefined, { numeric: true }) || short(a).localeCompare(short(b))
        : short(a).localeCompare(short(b)) || a.name.localeCompare(b.name);
      const render = () => {
        if (!all) return;
        const q = fold($b('#hiQ').value.trim()), repo = $b('#hiRepo').value;
        shown = all.filter(c => (!repo || c.name.startsWith(repo + '/')) && (!q || fold(c.name).includes(q) || fold(c.description).includes(q)))
          .sort((a, b) => (q ? (fold(b.name).includes(q) - fold(a.name).includes(q)) : 0) || sortDir * cmp(a, b));
        $b('#hiCount').textContent = `${shown.length} / ${all.length} chart`;
        cur = Math.max(0, shown.findIndex(c => c.name === chosen));
        if (!all.length) { $b('#hiRes').innerHTML = '<p class="muted hi-msg">Chưa có chart nào. Thêm repo ở nút <b>Repo</b> rồi bấm <b>Cập nhật index</b>.</p>'; return; }
        const col = (k, l, cls = '') => `<th class="${cls} ${sortBy === k ? 'on' : ''}" data-hisort="${k}" aria-sort="${sortBy === k ? (sortDir > 0 ? 'ascending' : 'descending') : 'none'}">${l}${sortBy === k ? (sortDir > 0 ? ' ↑' : ' ↓') : ''}</th>`;
        $b('#hiRes').innerHTML = shown.length ? `<table class="hi-tbl"><colgroup><col class="c-n"><col class="c-r"><col class="c-v"><col class="c-a"><col></colgroup>
          <thead><tr>${col('name', 'Chart')}${col('repo', 'Repo')}${col('version', 'Version')}<th>App</th><th>Mô tả</th></tr></thead><tbody>`
          + shown.slice(0, 300).map((c, i) => {
            const [r, n] = [c.name.split('/')[0], c.name.split('/').slice(1).join('/')];
            return `<tr class="hi-item ${c.name === chosen ? 'on' : ''}" role="option" aria-selected="${c.name === chosen}" data-i="${i}" data-chart="${esc(c.name)}">
              <td class="hi-n"><b>${mark(n, q)}</b></td><td><span class="hi-repo">${esc(r)}</span></td>
              <td><code class="hi-vc">${esc(c.version)}</code></td><td class="hi-a">${esc(c.app_version || '—')}</td>
              <td class="hi-d" title="${esc(c.description || '')}">${c.description ? mark(c.description, q) : '<span class="hi-none">—</span>'}</td></tr>`;
          }).join('') + '</tbody></table>' : '<p class="muted hi-msg">Không có chart nào khớp bộ lọc.</p>';
      };
      const choose = async name => {
        chosen = name; const c = all.find(x => x.name === name); if (!c) return;
        box.querySelectorAll('.hi-item').forEach(x => { const on = x.dataset.chart === name; x.classList.toggle('on', on); x.setAttribute('aria-selected', on); });
        $b('#hiForm').hidden = false;
        $b('#hiChart').value = name;
        if (!$b('#hiName').value || $b('#hiName').dataset.auto === '1') { $b('#hiName').value = name.split('/').pop(); $b('#hiName').dataset.auto = '1'; }
        $b('#hiVer').innerHTML = `<option>${esc(c.version)}</option>`;
        api('GET', 'helm/search?' + new URLSearchParams({ q: name, versions: true })).then(vs => {
          if (chosen !== name) return;
          const list = vs.filter(v => v.name === name);
          if (list.length) $b('#hiVer').innerHTML = list.map((v, i) => `<option value="${esc(v.version)}">${esc(v.version)}${v.app_version ? ' · app ' + esc(v.app_version) : ''}${i === 0 ? ' (mới nhất)' : ''}</option>`).join('');
          if (opts.version && name === opts.chart && list.some(v => v.version === opts.version) && $b('#hiVer').value !== opts.version) { $b('#hiVer').value = opts.version; loadValues(); }
        }).catch(() => {});
        loadValues();
      };
      const loadValues = async () => {
        const name = chosen, ver = $b('#hiVer').value;
        $b('#hiValues').innerHTML = '<p class="muted hi-msg">Đang tải values…</p>'; editor = null;
        $b('#hiDry').disabled = $b('#hiDo').disabled = true;
        try {
          const v = await api('GET', 'helm/chart/values?' + new URLSearchParams({ chart: name, version: ver }));
          if (chosen !== name) return;
          $b('#hiValues').innerHTML = '';
          editor = CodeMirror($b('#hiValues'), { value: v.yaml, mode: 'yaml', lineNumbers: true, tabSize: 2, indentWithTabs: false });
          setTimeout(() => editor.refresh(), 30);
        } catch (x) {
          if (chosen !== name) return;
          const hint = /\b50[234]\b/.test(x.message) ? 'Repo đang không trả được file chart (lỗi phía máy chủ repo). Thử lại sau, hoặc kiểm tra repo.' : /\b40[13]\b/.test(x.message) ? 'Repo từ chối tải chart: kiểm tra tài khoản ở nút Repo.' : 'Không tải được values của chart.';
          $b('#hiValues').innerHTML = `<div class="hi-err"><b>${esc(hint)}</b><code>${esc(x.message)}</code><button class="btn sm" id="hiRetry">Thử lại</button>
            <span class="muted">Vẫn có thể Cài với values mặc định (nếu helm tải được chart lúc cài).</span></div>`;
        }
        $b('#hiDry').disabled = $b('#hiDo').disabled = false;
      };
      const run = async dry => {
        const body = { chart: chosen, version: $b('#hiVer').value.trim(), name: $b('#hiName').value.trim(),
          namespace: $b('#hiNs').value.trim(), createNamespace: $b('#hiCreate').checked, values: editor ? editor.getValue() : '', dryRun: dry };
        if (!body.name || !body.namespace) { toast('Cần tên release và namespace', 'err'); return; }
        const btn = $b(dry ? '#hiDry' : '#hiDo'); btn.disabled = true; const label = btn.textContent; btn.textContent = dry ? 'Đang kiểm tra…' : 'Đang cài…';
        const out = $b('#hiOut');
        try {
          const r = await api('POST', 'helm/install', body);
          if (dry) { out.hidden = false; out.textContent = r.output; toast(r.message); }
          else { closeModal(false); toast(r.message); hm.sel = body.namespace + '/' + body.name; loadHelm(); }
        } catch (e) { out.hidden = false; out.textContent = e.message; toast(dry ? 'Dry-run lỗi' : 'Cài lỗi', 'err'); }
        btn.disabled = false; btn.textContent = label;
      };
      const move = d => {
        if (!shown.length) return;
        cur = Math.min(Math.min(shown.length, 200) - 1, Math.max(0, cur + d));
        const it = box.querySelector(`.hi-item[data-i="${cur}"]`); box.querySelectorAll('.hi-item').forEach(x => x.classList.toggle('kb', x === it));
        it?.scrollIntoView({ block: 'nearest' });
      };
      let t = 0;
      $b('#hiQ').addEventListener('input', () => { clearTimeout(t); t = setTimeout(render, 120); });
      $b('#hiQ').addEventListener('keydown', e => {
        if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); move(e.key === 'ArrowDown' ? 1 : -1); }
        if (e.key === 'Enter') { e.preventDefault(); const c = shown[Math.max(0, cur)]; if (c) choose(c.name); }
      });
      box.addEventListener('change', e => {
        if (e.target.id === 'hiRepo') render();
        if (e.target.id === 'hiVer') loadValues();
      });
      $b('#hiName').addEventListener('input', e => { e.target.dataset.auto = ''; });
      box.addEventListener('click', e => {
        if (e.target.closest('[data-close]')) { closeModal(false); return; }
        if (e.target.closest('#hiReload')) { load(); return; }
        if (e.target.closest('#hiRetry')) { loadValues(); return; }
        if (e.target.closest('#hiDry')) { run(true); return; }
        if (e.target.closest('#hiDo')) { run(false); return; }
        const th = e.target.closest('[data-hisort]');
        if (th) { const k = th.dataset.hisort; sortDir = sortBy === k ? -sortDir : 1; sortBy = k; render(); return; }
        const it = e.target.closest('.hi-item'); if (it) choose(it.dataset.chart);
      });
      load();
      setTimeout(() => $b('#hiQ')?.focus(), 60);
    }, { wide: true, guard: () => true });
}

$('helm').addEventListener('click', e => {
  if (e.target.closest('#hmRepos')) openRepos();
  if (e.target.closest('#hmInstall')) openInstall();
});
/* helm.js calls helmToolbar() once it knows writes are on and the helm CLI is there */
if (hm.canWrite) helmToolbar();
