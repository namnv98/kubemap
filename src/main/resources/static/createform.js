'use strict';
/*
 * Form mode of the create dialog (create.js) for Secret and ConfigMap: name, type (Secret), keys typed as plain text or
 * picked / dropped as files, labels, immutable. The form produces the YAML that goes through the dialog's usual path
 * (dry-run, create / apply, open the new object); "YAML" shows that YAML to finish by hand.
 * Secret: text values go to stringData (readable; the API server stores them base64 in data), files to data (base64);
 * an option (remembered) writes everything base64 in data instead.
 * ConfigMap: text to data, binary files to binaryData. Kubernetes limits the whole object to 1 MiB.
 * Depends on create.js (cr, crRun…), secretvals.js (skReadFile, skKeyFrom, SK_LIMIT, SK_I), app.js, actions.js.
 */
const CF_KINDS = new Set(['Secret', 'ConfigMap']);
const CF_TYPES = [
  ['Opaque', 'Opaque', 'Key / giá trị tuỳ ý: mật khẩu, token…'],
  ['kubernetes.io/tls', 'TLS', 'Chứng chỉ + private key, cho Ingress / Gateway HTTPS'],
  ['kubernetes.io/dockerconfigjson', 'Docker registry', 'Đăng nhập registry để kéo image private'],
  ['kubernetes.io/basic-auth', 'Basic auth', 'Cặp username + password'],
  ['kubernetes.io/ssh-auth', 'SSH', 'SSH private key (vd: git clone qua SSH)'],
];
const CF_FIXED = {
  'kubernetes.io/tls': [['tls.crt', 'Chứng chỉ (PEM, -----BEGIN CERTIFICATE-----)'], ['tls.key', 'Private key (PEM)']],
  'kubernetes.io/basic-auth': [['username', 'Username'], ['password', 'Password']],
  'kubernetes.io/ssh-auth': [['ssh-privatekey', 'Private key (vd: nội dung ~/.ssh/id_ed25519)']],
};
const cf = { kind: 'Secret', type: 'Opaque', rows: [], labels: [], on: false };
const CF_NAME = /^[a-z0-9]([-a-z0-9.]*[a-z0-9])?$/;
const CF_KEY = /^[-._a-zA-Z0-9]+$/;
const cfBytes = s => new TextEncoder().encode(s).length;
const cfB64 = s => { const b = new TextEncoder().encode(s); let x = ''; b.forEach(c => { x += String.fromCharCode(c); }); return btoa(x); };

function cfReset(kind) {
  cf.kind = kind; cf.type = 'Opaque';
  cf.rows = [{ key: '', text: '', file: null }];
  cf.labels = [];
}
function cfRowsFor(type) {
  return CF_FIXED[type] ? CF_FIXED[type].map(([k, hint]) => ({ key: k, text: '', file: null, fixed: true, hint })) : [{ key: '', text: '', file: null }];
}

/* same layout as the other kinds' form (formkit.js): sections of rows, name + description left, control right */
function cfHtml() {
  const s = cf.kind === 'Secret';
  const t = CF_TYPES.find(x => x[0] === cf.type) || CF_TYPES[0];
  const typeHelp = [t[2], CF_TYPES.map(([, l, d]) => `${l}: ${d}`).join('\n')];
  return `<div class="fkf cf">
    ${W.section('Chung', [
      fkRow('Tên', `<input class="fk-in mono" id="cfName" autocomplete="off" spellcheck="false" placeholder="${s ? 'vd: db-credentials' : 'vd: app-config'}" data-autofocus>`,
        'Chữ thường, số, "-" và "."'),
      s ? fkRow('Loại', `<select class="fk-in" id="cfType">${CF_TYPES.map(([v, l]) => `<option value="${v}" ${v === cf.type ? 'selected' : ''}>${esc(l)}</option>`).join('')}</select>`, typeHelp, { cls: 'cf-type' }) : '',
      fkRow('Labels', `<div class="fk-stack" id="cfLabelsW">${cfLabelsHtml()}</div>`, 'Nhãn key=value để chọn / lọc object'),
      fkRow('Immutable', `<label class="fk-cb"><input type="checkbox" id="cfImm"><span>Không cho sửa sau khi tạo</span></label>`,
        ['Muốn đổi nội dung thì phải tạo object mới', 'Kubernetes từ chối mọi thay đổi dữ liệu, chỉ xoá được. Đổi nội dung = tạo object tên mới rồi trỏ Pod sang. Lợi ích: tránh sửa nhầm, và kubelet không phải theo dõi thay đổi (nhẹ cluster khi có rất nhiều object).']),
    ].join(''))}
    <section class="fk-sec"><header><h4>Dữ liệu</h4><p>${s ? 'Pod đọc qua biến môi trường (env / envFrom) hoặc gắn thành file (volume). Giá trị văn bản vào stringData, file nhị phân vào data (base64).'
      : 'Pod đọc qua biến môi trường (env / envFrom) hoặc gắn thành file (volume). Giá trị văn bản vào data, file nhị phân vào binaryData.'}</p></header>
      <div class="fk-body"><div id="cfBody">${cfBodyHtml()}</div>
        ${s ? fkRow('Ghi dạng base64', `<label class="fk-cb"><input type="checkbox" id="cfB64" ${store.get('secretB64') === '1' ? 'checked' : ''}><span>Ghi giá trị chữ vào <code>data</code></span></label>`,
          ['Thay vì stringData; kết quả như nhau', 'stringData: YAML đọc được ngay, API server tự mã hoá base64 khi lưu. data: YAML giống hệt kubectl get secret -o yaml. Cả hai đều chỉ là mã hoá base64, không phải mã hoá bảo mật.'], { cls: 'cf-b64' }) : ''}
        <div id="cfUse"></div></div></section>
  </div>`;
}

function cfLabelsHtml() {
  return cf.labels.map(([k, v], i) => `<div class="fk-kv">
      <input class="fk-in mono" data-cflk="${i}" value="${esc(k)}" placeholder="key" spellcheck="false" autocomplete="off">
      <span class="eq">=</span><input class="fk-in mono" data-cflv="${i}" value="${esc(v)}" placeholder="value" spellcheck="false" autocomplete="off">
      <button type="button" class="fk-x" data-cflx="${i}" title="Bỏ" aria-label="Bỏ">${svgI(FK_I.del)}</button></div>`).join('')
    + `<button type="button" class="fk-link" data-cfla>${svgI(FK_I.add)}Thêm label</button>`;
}

function cfBodyHtml() {
  if (cf.kind === 'Secret' && cf.type === 'kubernetes.io/dockerconfigjson') {
    const inp = (k, ph = '', type = 'text') => `<input class="fk-in mono" data-cfd="${k}" type="${type}" ${type === 'password' ? 'autocomplete="new-password"' : 'autocomplete="off"'} spellcheck="false" placeholder="${esc(ph)}">`;
    return fkRow('Registry', inp('server', 'ghcr.io'), ['Địa chỉ registry', 'Ví dụ: ghcr.io, registry.gitlab.com, Docker Hub là https://index.docker.io/v1/'])
      + fkRow('Username', inp('username'), 'Tài khoản đăng nhập registry')
      + fkRow('Password / token', inp('password', '', 'password'), 'Nên dùng access token chỉ có quyền đọc')
      + fkRow('Email', inp('email', 'tuỳ chọn'), 'Hầu hết registry không cần')
      + W.note(`Dùng trong Pod: <code>spec.imagePullSecrets: [{ name: &lt;tên Secret&gt; }]</code>, hoặc gắn vào ServiceAccount.`);
  }
  const rows = cf.rows.map((r, i) => `<div class="cf-row" data-i="${i}">
      <div class="cf-rh">
        <input class="fk-in mono cf-key" data-cfk="${i}" value="${esc(r.key)}" ${r.fixed ? 'readonly' : ''} autocomplete="off" spellcheck="false" placeholder="key (vd: ${cf.kind === 'Secret' ? 'password' : 'app.properties'})">
        ${r.hint ? `<small class="cf-hintk">${esc(r.hint)}</small>` : ''}
        <button type="button" class="fk-link cf-pick" data-cff="${i}">${svgI(SK_I.up)}Chọn file…</button>
        ${r.fixed ? '' : `<button type="button" class="fk-x" data-cfx="${i}" title="Bỏ key này" aria-label="Bỏ key này">${svgI(FK_I.del)}</button>`}
      </div>
      <div class="sk-drop cf-drop" data-cfdrop="${i}">
        ${r.file ? `<div class="sk-file">${svgI(SK_I.file)}<b>${esc(r.file.name)}</b><small>${fmtBytes(r.file.size)} · file nhị phân, lưu nguyên dạng</small><button type="button" class="btn sm" data-cfu="${i}">Bỏ chọn</button></div>`
          : `<textarea class="fk-in mono" data-cfv="${i}" rows="${r.text.includes('\n') ? 6 : 2}" spellcheck="false" autocomplete="off" placeholder="Giá trị, hoặc kéo thả file vào đây">${esc(r.text)}</textarea>`}
        <div class="sk-dropmsg">Thả file vào đây</div>
      </div></div>`).join('');
  const add = CF_FIXED[cf.type] && cf.kind === 'Secret' ? '' : `<button type="button" class="fk-link" data-cfa>${svgI(SK_I.add)}Thêm key</button>`;
  return fkRow('Key', `<div class="fk-stack"><div class="cf-rows">${rows}</div>${add}</div>`,
      ['Mỗi key là một biến hoặc một file', 'Gõ giá trị, hoặc chọn / kéo thả file: file chữ giữ nguyên nội dung, file nhị phân lưu dạng base64. Khi gắn vào Pod thành volume, tên key là tên file (vd: app.properties).'])
    + '<input type="file" id="cfFile" hidden>';
}

function cfRenderLabels() { $('cfLabelsW').innerHTML = cfLabelsHtml(); }
function cfRenderBody() { $('cfBody').innerHTML = cfBodyHtml(); cfUsage(); }

function cfUsage() {
  const total = cfSize(), pct = Math.min(100, total / SK_LIMIT * 100), tone = pct >= 100 ? 'bad' : pct >= 75 ? 'warn' : '';
  $('cfUse').innerHTML = `<div class="sk-use ${tone}"><span>Dung lượng: <b>${fmtBytes(total)}</b> / 1 MiB${pct >= 100 ? ' · vượt giới hạn của Kubernetes' : ''}</span><i><i style="width:${pct.toFixed(1)}%"></i></i></div>`;
}
function cfSize() {
  if (cf.kind === 'Secret' && cf.type === 'kubernetes.io/dockerconfigjson') return cfBytes(cfDocker() || '');
  return cf.rows.reduce((a, r) => a + (r.file ? r.file.size : cfBytes(r.text)), 0);
}

function cfDocker() {
  const v = k => $('modalBox').querySelector(`[data-cfd=${k}]`)?.value.trim() || '';
  if (!v('server')) return null;
  const auth = { username: v('username'), password: v('password'), auth: cfB64(`${v('username')}:${v('password')}`) };
  if (v('email')) auth.email = v('email');
  return JSON.stringify({ auths: { [v('server')]: auth } });
}

/* the object built from the form; errors: [] of messages (the object is still returned, for the YAML view) */
function cfObject(errors) {
  const name = $('cfName').value.trim(), ns = $('crNs').value;
  if (!name) errors.push('Chưa nhập tên');
  else if (!CF_NAME.test(name) || name.length > 253) errors.push('Tên chỉ gồm chữ thường, số, "-" và "." (bắt đầu và kết thúc bằng chữ / số)');
  const meta = { name, namespace: ns };
  const labels = {};
  cf.labels.forEach(([k, v]) => {
    k = k.trim(); v = v.trim();
    if (!k && !v) return;
    if (!k) errors.push(`Label "=${v}" chưa có key`); else labels[k] = v;
  });
  if (Object.keys(labels).length) meta.labels = labels;
  const o = { apiVersion: 'v1', kind: cf.kind, metadata: meta };
  if (cf.kind === 'Secret') o.type = cf.type;
  if ($('cfImm').checked) o.immutable = true;
  if (cf.kind === 'Secret' && cf.type === 'kubernetes.io/dockerconfigjson') {
    const j = cfDocker();
    if (!j) errors.push('Chưa nhập registry');
    if ($('cfB64')?.checked) o.data = { '.dockerconfigjson': cfB64(j || '') }; else o.stringData = { '.dockerconfigjson': j || '' };
    return o;
  }
  const text = {}, bin = {}, seen = new Set();
  cf.rows.forEach(r => {
    const k = r.key.trim();
    if (!k && !r.text && !r.file) return;
    if (!k) errors.push('Có giá trị chưa đặt tên key');
    else if (!CF_KEY.test(k)) errors.push(`Key "${k}": chỉ gồm chữ, số, "-", "_" hoặc "."`);
    else if (seen.has(k)) errors.push(`Key "${k}" bị trùng`);
    seen.add(k);
    if (r.fixed && !r.text && !r.file) errors.push(`Chưa nhập ${k}`);
    if (r.file) bin[k] = r.file.base64; else text[k] = r.text;
  });
  if (cfSize() > SK_LIMIT) errors.push(`Tổng dung lượng ${fmtBytes(cfSize())} vượt giới hạn 1 MiB của Kubernetes`);
  if (cf.kind === 'Secret' && $('cfB64')?.checked) {
    const data = { ...Object.fromEntries(Object.entries(text).map(([k, v]) => [k, cfB64(v)])), ...bin };
    if (Object.keys(data).length) o.data = data;
  } else if (cf.kind === 'Secret') {
    if (Object.keys(text).length) o.stringData = text;
    if (Object.keys(bin).length) o.data = bin;
  } else {
    if (Object.keys(text).length) o.data = text;
    if (Object.keys(bin).length) o.binaryData = bin;
  }
  return o;
}

/* a string as a YAML scalar: plain when it can't be read as anything else (number, bool, null…), else quoted */
const cfScalar = x => (/^[A-Za-z0-9][-A-Za-z0-9_./:@+=]*$/.test(x) && !/^(true|false|null|yes|no|on|off|y|n|[-+]?(\d[\d_]*)?\.?\d*([eE][-+]?\d+)?|0x[0-9a-fA-F]+|0o?[0-7]+)$/i.test(x)
  && !x.includes(': ') ? x : JSON.stringify(x));

/* a small YAML writer for this shape (maps of strings / booleans): multi-line text as literal blocks */
function cfYaml(v, ind = '') {
  const key = k => (/^[A-Za-z_][-A-Za-z0-9_./]*$/.test(k) ? k : JSON.stringify(k));
  return Object.entries(v).map(([k, x]) => {
    if (x && typeof x === 'object') return `${ind}${key(k)}:\n${cfYaml(x, ind + '  ')}`;
    if (typeof x === 'string' && x.includes('\n')) {
      const chomp = x.endsWith('\n') ? (x.endsWith('\n\n') ? '+' : '') : '-';
      const body = (x.endsWith('\n') ? x.slice(0, -1) : x).split('\n').map(l => (l ? ind + '  ' + l : '')).join('\n');
      return `${ind}${key(k)}: |${chomp}\n${body}`;
    }
    return `${ind}${key(k)}: ${typeof x === 'string' ? cfScalar(x) : x}`;
  }).join('\n');
}

/* ---------- mode switch (called by create.js) ---------- */
function cfShow(kind) {
  $('crSeg').hidden = false;
  if (!CF_KINDS.has(kind)) {
    cfMode(false);
    // other kinds: the shared form (formkit.js) over the YAML; open by default where a hand-made form exists
    if (typeof FK_FORMS !== 'undefined' && (FK_FORMS[kind] || crf.on)) crFormOpen(); else crFormClose();
    return;
  }
  crFormClose();
  if (cf.kind !== kind || !$('cfWrap').innerHTML) { cfReset(kind); $('cfWrap').innerHTML = cfHtml(); cfUsage(); }
  cfMode(true);
}

/* the shared form (formkit.js) for kinds other than Secret / ConfigMap: it writes every change back into the editor */
const crf = { on: false };
async function crFormOpen() {
  try {
    await fkOpen($('crFk'), cr.editor.getValue(), { edit: false, onChange: text => { crSetText(text); } });
  } catch (e) { toast(e.message, 'err'); crFormClose(); return; }
  crf.on = true;
  crModeUi(true);
}
function crFormClose() {
  if (!$('crFk')) return;
  crf.on = false;
  $('crFk').hidden = true;
  if (!cf.on) crModeUi(false);
}
function crModeUi(form) {
  $('crFk').hidden = !(form && crf.on);
  $('modalBox').querySelector('.mf-main').hidden = form;
  $('modalBox').querySelector('.mf-note').hidden = form;
  const open = $('modalBox').querySelector('[data-cr=file]'); if (open) open.hidden = form; // "Mở file…" loads YAML
  $('modalBox').querySelectorAll('#crSeg button').forEach(b => b.classList.toggle('on', (b.dataset.seg === 'form') === form));
  if (!form) setTimeout(() => cr.editor?.refresh(), 30);
  // the dialog focuses its close button on open: start in the form's first field instead (never steal focus from a field)
  else if (crf.on) setTimeout(() => {
    const a = document.activeElement;
    if (a === document.body || a?.dataset.cr === 'close') $('crFk')?.querySelector('input:not([type=checkbox]), select')?.focus({ preventScroll: true });
  }, 200);
}

function cfMode(on) {
  cf.on = on;
  $('cfWrap').hidden = !on;
  crModeUi(on);
  if (on) setTimeout(() => $('cfName')?.focus(), 50);
}
/* "YAML": the form's object as YAML in the editor, to finish by hand */
function cfToYaml() {
  const o = cfObject([]);
  const text = cfYaml(o) + '\n';
  crSetText(text); cr.base = text;
  cfMode(false);
}
/* the YAML to create, in form mode (null + errors shown when the form isn't complete) */
function cfYamlForRun() {
  const errors = [], o = cfObject(errors);
  if (errors.length) { $('crErr').innerHTML = errors.map(esc).join('<br>'); $('crErr').hidden = false; return null; }
  return cfYaml(o) + '\n';
}

/* ---------- events (delegated on the dialog; installed by create.js) ---------- */
async function cfTake(i, f) {
  if (!f) return;
  const others = cfSize() - (cf.rows[i].file ? cf.rows[i].file.size : cfBytes(cf.rows[i].text));
  if (f.size > SK_LIMIT - others) { toast(`File ${f.name} (${fmtBytes(f.size)}) lớn hơn chỗ còn trống (${fmtBytes(Math.max(0, SK_LIMIT - others))}): cả ${cf.kind} tối đa 1 MiB`, 'err'); return; }
  const r = await skReadFile(f), row = cf.rows[i];
  if (!row.key) row.key = skKeyFrom(r.name);
  if (r.text != null) { row.text = r.text; row.file = null; } else row.file = r;
  cfRenderBody();
}
let cfPick = -1;
function cfClick(e) {
  const t = e.target;
  const seg = t.closest('#crSeg [data-seg]');
  if (seg) {
    const kind = crKindOptions().get(cr.key)?.kind;
    if (seg.dataset.seg === 'yaml') { if (cf.on) cfToYaml(); else if (crf.on) crFormClose(); }
    else if (CF_KINDS.has(kind) && !cf.on && cr.editor.getValue() === cr.base) cfMode(true);
    else if (!cf.on && !crf.on) crFormOpen();
    return;
  }
  if (!cf.on) return;
  const more = t.closest('[data-fk-more]');
  if (more) {
    const x = more.closest('.fk-r').querySelector(':scope > .fk-rx'), open = x.hidden;
    x.hidden = !open; more.setAttribute('aria-expanded', String(open)); more.title = (window.tr || String)(open ? 'Ẩn chi tiết' : 'Xem chi tiết');
    return;
  }
  if (t.closest('[data-cfla]')) { cf.labels.push(['', '']); cfRenderLabels(); $('modalBox').querySelector(`[data-cflk="${cf.labels.length - 1}"]`)?.focus(); return; }
  const lx = t.closest('[data-cflx]'); if (lx) { cf.labels.splice(+lx.dataset.cflx, 1); cfRenderLabels(); return; }
  if (t.closest('[data-cfa]')) { cf.rows.push({ key: '', text: '', file: null }); cfRenderBody(); $('modalBox').querySelector(`[data-cfk="${cf.rows.length - 1}"]`)?.focus(); return; }
  const x = t.closest('[data-cfx]'); if (x) { cf.rows.splice(+x.dataset.cfx, 1); if (!cf.rows.length) cf.rows.push({ key: '', text: '', file: null }); cfRenderBody(); return; }
  const u = t.closest('[data-cfu]'); if (u) { cf.rows[+u.dataset.cfu].file = null; cfRenderBody(); return; }
  const f = t.closest('[data-cff]'); if (f) { cfPick = +f.dataset.cff; $('cfFile').value = ''; $('cfFile').click(); }
}
function cfInput(e) {
  const t = e.target;
  if (t.dataset.cflk != null) cf.labels[+t.dataset.cflk][0] = t.value;
  else if (t.dataset.cflv != null) cf.labels[+t.dataset.cflv][1] = t.value;
  else if (t.dataset.cfk != null) cf.rows[+t.dataset.cfk].key = t.value;
  else if (t.dataset.cfv != null) { cf.rows[+t.dataset.cfv].text = t.value; cfUsage(); }
  else if (t.dataset.cfd != null) cfUsage();
}
function cfChange(e) {
  const t = e.target;
  if (t.id === 'cfB64') store.set('secretB64', t.checked ? '1' : '0');
  if (t.id === 'cfType') {
    cf.type = t.value; cf.rows = cfRowsFor(cf.type); cfRenderBody();
    const d = CF_TYPES.find(x => x[0] === cf.type), rd = $('modalBox').querySelector('.cf-type .fk-rd'); if (d && rd) rd.textContent = d[2];
  }
  if (t.id === 'cfFile' && cfPick >= 0) cfTake(cfPick, t.files[0]);
}
function cfDrag(e) {
  const d = e.target.closest?.('[data-cfdrop]'); if (!d || !cf.on) return;
  e.preventDefault();
  if (e.type === 'dragover') d.classList.add('over');
  else d.classList.remove('over');
  if (e.type === 'drop') cfTake(+d.dataset.cfdrop, e.dataTransfer.files[0]);
}
/* anything typed in the form (for the "close with unsaved input?" guard) */
function cfDirty() {
  return cf.on && (!!$('cfName')?.value.trim() || cf.rows.some(r => r.key && !r.fixed || r.text || r.file) || cf.labels.some(([k, v]) => k || v)
    || [...$('modalBox').querySelectorAll('[data-cfd]')].some(i => i.value.trim()));
}
