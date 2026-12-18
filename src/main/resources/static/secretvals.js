'use strict';
/*
 * Secret values in the detail panel's "Dữ liệu" block: hidden by default; an admin reveals one key at a time (hidden again
 * after 30 s or when another object is opened), copies it without showing it, edits it as plain text, adds a key.
 * Binary values (DER certificates, keystores…) can only be downloaded. The server checks the role, writes every reveal and
 * change to the audit log and can switch all this off (k8s-studio.secrets.reveal=false).
 * Depends on app.js: $, esc, state, svgI, fmtBytes, refreshPanel; actions.js: api, toast, openModal, closeModal, contextBar;
 * auth.js: auth.
 */
const SK_SHOW_MS = 30000;
const skShown = new Map(); // "ns/name/key" → { text, base64, size, timer }
let skOwner = '';           // the Secret whose values are in skShown

const SK_LIMIT = 1 << 20; // the API server's limit for a whole Secret / ConfigMap (all keys together)
let skSizes = new Map(), skTotal = 0;  // key → bytes of the object on screen (for the edit dialog's free space)
function skUsage(data) {
  skSizes = new Map(data.map(x => [x.key, x.size || 0]));
  skTotal = data.reduce((a, x) => a + (x.size || 0), 0);
  const pct = Math.min(100, skTotal / SK_LIMIT * 100), tone = pct >= 90 ? 'bad' : pct >= 75 ? 'warn' : '';
  return `<div class="sk-use ${tone}" title="Kubernetes giới hạn cả object (mọi key cộng lại) ở 1 MiB"><span>Dung lượng: <b>${fmtBytes(skTotal)}</b> / 1 MiB</span><i><i style="width:${pct.toFixed(1)}%"></i></i></div>`;
}
/* the tool that writes this object (details.manager: External Secrets, Helm, Argo CD…): edits here get undone at its next sync */
let skManaged = null;
const skManagedHtml = () => (skManaged && typeof mgrWarn === 'function' ? mgrWarn(skManaged) : '');
const skId = (n, key) => `${n.namespace}/${n.name}/${key}`;
const skAllowed = () => auth.admin && auth.secretReveal !== false;
const SK_I = {
  show: '<path d="M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7S2 12 2 12z"/><circle cx="12" cy="12" r="3"/>',
  hide: '<path d="M3 3l18 18M10.6 5.1A10 10 0 0 1 12 5c6.4 0 10 7 10 7a17 17 0 0 1-3.2 4.1M6.6 6.6A17 17 0 0 0 2 12s3.6 7 10 7a9.7 9.7 0 0 0 5.4-1.6M9.9 9.9a3 3 0 0 0 4.2 4.2"/>',
  copy: '<rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15V5a2 2 0 0 1 2-2h8"/>',
  edit: '<path d="M12 3H5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7"/><path d="M18.4 2.6a2 2 0 0 1 3 3l-9 9a2 2 0 0 1-.85.5l-2.9.85.85-2.9a2 2 0 0 1 .5-.85z"/>',
  dl: '<path d="M12 4v11M7 10l5 5 5-5M5 20h14"/>',
  add: '<path d="M12 5v14M5 12h14"/>',
  del: '<path d="M4 7h16M10 11v6M14 11v6M6 7l1 13h10l1-13M9 7V4h6v3"/>',
  up: '<path d="M12 20V9M7 14l5-5 5 5M5 4h14"/>',
  file: '<path d="M6 3h8l4 4v14H6z"/><path d="M14 3v4h4"/>',
  lock: '<rect x="5" y="11" width="14" height="10" rx="2"/><path d="M8 11V7a4 4 0 0 1 8 0v4"/>',
};
const skBtn = (act, key, title, ic = act) => `<button type="button" class="sk-btn" data-sk="${act}" data-key="${esc(key)}" title="${esc(title)}" aria-label="${esc(title)}">${svgI(SK_I[ic])}</button>`;

function secretKeys(n, data, managed) {
  skManaged = managed || null;
  const owner = `${n.namespace}/${n.name}`;
  if (skOwner !== owner) skForget(); // another Secret opened: hide what the previous one showed
  skOwner = owner;
  const can = skAllowed();
  const rows = data.map(x => {
    const v = skShown.get(skId(n, x.key));
    const btns = !can ? '' : (v ? skBtn('hide', x.key, 'Che lại') : skBtn('show', x.key, 'Hiện giá trị (tự che sau 30 giây)'))
      + (x.binary ? '' : skBtn('copy', x.key, 'Copy giá trị (không hiện ra màn hình)')) + skBtn('dl', x.key, 'Tải xuống thành file') + skBtn('edit', x.key, 'Sửa key / giá trị') + skBtn('del', x.key, 'Xoá key');
    const val = !v ? '' : v.text != null ? `<pre class="sk-v">${esc(v.text)}</pre>`
      : `<div class="sk-v bin">Giá trị nhị phân (${fmtBytes(v.size)}), không hiển thị được dạng chữ. ${skBtn('dl', x.key, 'Tải xuống')}</div>`;
    return `<div class="sk ${v ? 'open' : ''}"><div class="sk-h"><span class="sk-k">${esc(x.key)}</span><small>${fmtBytes(x.size)}${x.binary ? ' · binary' : ''}</small>
      <span class="sk-b">${btns}</span></div>${val}</div>`;
  }).join('');
  const note = can ? 'Giá trị được che. Bấm vào biểu tượng mắt để xem từng key, tự che lại sau 30 giây. Mỗi lần xem / sửa được ghi vào nhật ký thao tác.'
    : !auth.admin ? 'Giá trị được che. Chỉ tài khoản admin được xem hoặc sửa.'
    : 'Xem / sửa giá trị Secret đang tắt (k8s-studio.secrets.reveal=false).';
  return `${skManagedHtml()}<div class="sk-list">${rows || '<p class="muted">Trống</p>'}</div>${skUsage(data)}
    <div class="sk-acts">${can ? `<button type="button" class="btn sm sk-add" data-sk="add" data-key="">${svgI(SK_I.add)}Thêm key</button>` : ''}${skRestartBtn()}</div>
    <p class="note">${svgI(SK_I.lock)}${note}</p>`;
}

function skForget() {
  skShown.forEach(v => clearTimeout(v.timer));
  skShown.clear();
}

async function skFetch(n, key) {
  return api('POST', 'secret/reveal', { namespace: n.namespace, name: n.name, key });
}

function skRerender() { if (typeof refreshPanel === 'function') refreshPanel(); }

/* save a value as a file named after its key (keys are often file names: nginx.conf, tls.crt…) */
function skDownload(key, data) {
  const blob = data instanceof Blob ? data : new Blob([Uint8Array.from(atob(data), c => c.charCodeAt(0))], { type: 'application/octet-stream' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = key;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

/* a file picked / dropped in the edit dialog: text (shown and editable) or binary (stored as is) */
async function skReadFile(f) {
  const buf = new Uint8Array(await f.arrayBuffer());
  let text = null;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(buf);
    if (/[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(text)) text = null;
  } catch { text = null; }
  let bin = '';
  for (let i = 0; i < buf.length; i += 0x8000) bin += String.fromCharCode(...buf.subarray(i, i + 0x8000));
  return { name: f.name, size: buf.length, text, base64: btoa(bin) };
}
let skKubectl = () => '';
const skKeyFrom = name => name.replace(/[^-._a-zA-Z0-9]/g, '_').slice(0, 253);

async function skDelete(n, key) {
  const ok = await confirmAction({ title: `Xoá key ${key} của ${n.kind} ${n.name}`, ns: n.namespace, danger: true, confirmLabel: 'Xoá key',
    cmd: kc.keyPatch(n, { oldKey: key, key: null }),
    body: `${skManagedHtml()}<p>Key <code>${esc(key)}</code> sẽ bị xoá khỏi ${esc(n.kind)} <b>${esc(n.name)}</b>. Pod đang đọc key này sẽ lỗi khi khởi động lại (hoặc mất file trong volume).</p>` });
  if (!ok) return;
  try {
    const r = await api('POST', n.kind === 'ConfigMap' ? 'configmap/set' : 'secret/set', { namespace: n.namespace, name: n.name, oldKey: key, key: null });
    const old = skShown.get(skId(n, key)); if (old) { clearTimeout(old.timer); skShown.delete(skId(n, key)); }
    toast(r.message); state.details.at = 0; skRerender();
  } catch (err) { toast(err.message, 'err'); }
}

/* edit one key (key '' = a new one): its name, and its value as text or a file. Secret: the server base64-encodes it.
   ConfigMap: cur = { value } or { binary: true } of the key; a binary file goes to binaryData */
async function skEdit(n, key, cur = {}) {
  const cm = n.kind === 'ConfigMap';
  let text = cm ? cur.value ?? '' : '', binary = !!cur.binary;
  if (key && !cm) {
    try { const v = await skFetch(n, key); if (v.text == null) { binary = true; cur = { size: v.size }; } else text = v.text; }
    catch (e) { toast(e.message, 'err'); return; }
  }
  const title = key ? `Sửa key ${key} của ${n.kind} ${n.name}` : `Sửa ${n.kind} ${n.name}: thêm key`;
  let file = null; // { name, size, text, base64 } picked in this dialog
  const others = skTotal - (key ? skSizes.get(key) || 0 : 0), free = Math.max(0, SK_LIMIT - others);
  openModal(`<div class="m-head"><h3>${esc(title)}</h3><button class="icon-btn sm" data-m="cancel" aria-label="Đóng"><svg class="i" viewBox="0 0 24 24"><path d="M6 6l12 12M18 6L6 18"/></svg></button></div>
    ${contextBar(n.namespace)}
    <div class="m-body sk-form">${skManagedHtml()}
      <label><span>Tên key</span><input id="skKey" autocomplete="off" spellcheck="false" value="${esc(key)}" placeholder="${cm ? 'vd: app.properties' : 'vd: password'}" ${key ? '' : 'data-autofocus'}></label>
      <p class="sk-warn" id="skRen" hidden>Đổi tên key: Pod đang chạy chưa bị ảnh hưởng, nhưng Pod tạo mới / restart mà còn đọc key cũ (configMapKeyRef / secretKeyRef, items của volume) sẽ không khởi động được (CreateContainerConfigError / kẹt ContainerCreating) cho tới khi bạn sửa theo tên mới.</p>
      <div class="sk-vh"><span>${cm ? 'Giá trị' : 'Giá trị (dạng văn bản, server tự mã hoá base64)'}</span>
        <button type="button" class="btn sm" id="skPick">${svgI(SK_I.up)}Chọn file…</button><input type="file" id="skFile" hidden></div>
      <div class="sk-drop" id="skDrop">
        <textarea id="skVal" rows="${cm ? 14 : 8}" spellcheck="false" autocomplete="off" ${key ? 'data-autofocus' : ''} ${binary ? 'hidden' : ''}>${esc(text)}</textarea>
        <div class="sk-file" id="skBin" ${binary ? '' : 'hidden'}></div>
        <div class="sk-dropmsg">Thả file vào đây</div>
      </div>
      <p class="muted">Có thể kéo thả file vào ô giá trị. File chữ được điền vào để sửa tiếp; file nhị phân (chứng chỉ, keystore…) được lưu nguyên dạng${cm ? ' vào binaryData' : ''}.</p>
      <p class="muted">Còn trống cho key này: <b>${fmtBytes(free)}</b> (Kubernetes giới hạn cả ${esc(n.kind)} ở 1 MiB, các key khác đang dùng ${fmtBytes(others)}).</p>
      <p class="muted">Pod đọc ${n.kind} qua biến môi trường chỉ nhận giá trị mới khi được tạo lại (kubectl rollout restart); qua volume thì sau 1–2 phút.</p>
    </div>
    <div class="m-foot">${kcButton(() => skKubectl(), 'btn')}<button class="btn" data-m="cancel">Huỷ</button><button class="btn primary" data-m="ok">Lưu</button></div>`, box => {
    // the save as kubectl patch; an untouched binary value can't be written out (Kubemap never sends it here): kubectl edit
    skKubectl = () => binary && !file ? kc.edit(n)
      : kc.keyPatch(n, { oldKey: key || null, key: kin.value.trim() || '<tên-key>', value: file ? null : val.value, base64: file ? file.base64 : null });
    const val = box.querySelector('#skVal'), kin = box.querySelector('#skKey'), binBox = box.querySelector('#skBin'), drop = box.querySelector('#skDrop');
    const showBin = () => {
      binBox.innerHTML = file ? `${svgI(SK_I.file)}<b>${esc(file.name)}</b><small>${fmtBytes(file.size)} · file nhị phân, lưu nguyên dạng</small><button type="button" class="btn sm" id="skUnpick">Bỏ chọn</button>`
        : `${svgI(SK_I.file)}<small>Giá trị hiện tại là file nhị phân (${fmtBytes(cur.size || 0)}). Chọn hoặc thả file mới để thay, hoặc chỉ đổi tên key.</small>`;
      binBox.hidden = false; val.hidden = true;
    };
    if (binary) showBin();
    const take = async f => {
      if (!f) return;
      if (f.size > free) { toast(`File ${f.name} (${fmtBytes(f.size)}) lớn hơn chỗ còn trống (${fmtBytes(free)}): cả ${n.kind} tối đa 1 MiB`, 'err'); return; }
      const r = await skReadFile(f);
      if (!kin.value.trim()) { kin.value = skKeyFrom(r.name); kin.dispatchEvent(new Event('input')); }
      if (r.text != null) { file = null; binary = false; val.value = r.text; val.hidden = false; binBox.hidden = true; }
      else { file = r; showBin(); }
    };
    box.querySelector('#skPick').addEventListener('click', () => box.querySelector('#skFile').click());
    box.querySelector('#skFile').addEventListener('change', e => take(e.target.files[0]));
    drop.addEventListener('dragover', e => { e.preventDefault(); drop.classList.add('over'); });
    drop.addEventListener('dragleave', () => drop.classList.remove('over'));
    drop.addEventListener('drop', e => { e.preventDefault(); drop.classList.remove('over'); take(e.dataTransfer.files[0]); });
    if (key) kin.addEventListener('input', () => { box.querySelector('#skRen').hidden = kin.value.trim() === key; });
    box.addEventListener('click', async e => {
      if (e.target.closest('#skUnpick')) { file = null; if (binary && key) showBin(); else { binBox.hidden = true; val.hidden = false; binary = false; } return; }
      const b = e.target.closest('[data-m]'); if (!b) return;
      if (b.dataset.m === 'cancel') { closeModal(false); return; }
      const k = kin.value.trim();
      if (!k) { kin.focus(); return; }
      if (binary && !file && !key) { toast('Chọn file', 'err'); return; }
      b.disabled = true;
      // a file → base64; the text box → value; an untouched binary value → neither (keeps it, e.g. a rename)
      const body = { namespace: n.namespace, name: n.name, oldKey: key || null, key: k,
        value: file || binary ? null : val.value, base64: file ? file.base64 : null };
      try {
        const r = await api('POST', cm ? 'configmap/set' : 'secret/set', body);
        [k, key].forEach(x => { const old = skShown.get(skId(n, x)); if (old) { clearTimeout(old.timer); skShown.delete(skId(n, x)); } });
        closeModal(true); toast(r.message); state.details.at = 0; skRerender();
      } catch (err) { b.disabled = false; toast(err.message, 'err'); }
    });
  });
}

document.addEventListener('click', async e => {
  const b = e.target.closest('#detail [data-sk]'); if (!b || b.dataset.cm != null) return;
  const n = typeof selNode === 'function' ? selNode() : null;
  if (!n || n.kind !== 'Secret') return;
  const key = b.dataset.key, id = skId(n, key);
  try {
    switch (b.dataset.sk) {
      case 'show': {
        b.disabled = true;
        const v = await skFetch(n, key);
        const timer = setTimeout(() => { skShown.delete(id); skRerender(); }, SK_SHOW_MS);
        skShown.set(id, { ...v, timer });
        skRerender();
        break;
      }
      case 'hide': { const v = skShown.get(id); if (v) clearTimeout(v.timer); skShown.delete(id); skRerender(); break; }
      case 'copy': {
        const v = skShown.get(id) || await skFetch(n, key);
        await navigator.clipboard.writeText(v.text ?? '');
        toast(`Đã copy giá trị của ${key}`);
        break;
      }
      case 'dl': { const v = skShown.get(id) || await skFetch(n, key); skDownload(key, v.base64); break; }
      case 'edit': skEdit(n, key); break;
      case 'add': skEdit(n, ''); break;
      case 'del': skDelete(n, key); break;
    }
  } catch (err) { b.disabled = false; toast(err.message, 'err'); }
});
/* leaving the page / hiding the tab: hide every value */
document.addEventListener('visibilitychange', () => { if (document.hidden && skShown.size) { skForget(); skRerender(); } });

/* ConfigMap: values aren't secret, so they are shown right away; long ones folded (click to unfold); admins edit / add keys */
const cmOpen = new Set(); // "ns/name/key" unfolded
const CM_I = { fold: '<path d="M6 9l6 6 6-6"/>', ...SK_I };
let cmData = [];
function configMapKeys(n, d) {
  skManaged = d.manager || null;
  cmData = d.data;
  const can = auth.admin && !d.immutable;
  const rows = d.data.map(x => {
    const id = skId(n, x.key), has = x.value != null;
    const long = has && (x.value.length > 400 || x.value.split('\n').length > 6), open = cmOpen.has(id);
    const b = (act, title, ic = act) => `<button type="button" class="sk-btn" data-sk="${act}" data-cm data-key="${esc(x.key)}" title="${esc(title)}" aria-label="${esc(title)}">${svgI(CM_I[ic])}</button>`;
    const btns = (long ? b('fold', open ? 'Thu gọn' : 'Mở rộng') : '') + (has && !x.binary ? b('copy', 'Copy giá trị') : '')
      + b('dl', 'Tải xuống thành file') + (can && (has || x.binary) ? b('edit', 'Sửa key / giá trị') : '') + (can ? b('del', 'Xoá key') : '');
    const val = x.binary ? '<div class="sk-v bin">binaryData: không hiển thị dạng chữ</div>'
      : !has ? '<div class="sk-v bin">Giá trị quá lớn để hiển thị ở đây: bấm tải xuống để xem</div>'
      : `<pre class="sk-v ${long && !open ? 'clip' : ''}">${x.value === '' ? '<span class="dim">(rỗng)</span>' : esc(x.value)}</pre>`;
    return `<div class="sk open ${long && open ? 'unfold' : ''}"><div class="sk-h"><span class="sk-k">${esc(x.key)}</span><small>${fmtBytes(x.size)}${x.binary ? ' · binary' : ''}</small>
      <span class="sk-b">${btns}</span></div>${val}</div>`;
  }).join('');
  return `${skManagedHtml()}<div class="sk-list">${rows || '<p class="muted">Trống</p>'}</div>${skUsage(d.data)}
    <div class="sk-acts">${can ? `<button type="button" class="btn sm sk-add" data-sk="add" data-cm data-key="">${svgI(SK_I.add)}Thêm key</button>` : ''}${skRestartBtn()}</div>
    ${d.immutable ? `<p class="note">${svgI(SK_I.lock)}ConfigMap này là immutable: không sửa được, muốn đổi phải tạo ConfigMap mới.</p>` : ''}`;
}
document.addEventListener('click', async e => {
  const b = e.target.closest('#detail [data-sk][data-cm]'); if (!b) return;
  const n = typeof selNode === 'function' ? selNode() : null;
  if (!n || n.kind !== 'ConfigMap') return;
  const key = b.dataset.key, id = skId(n, key), x = cmData.find(y => y.key === key);
  switch (b.dataset.sk) {
    case 'fold': cmOpen.has(id) ? cmOpen.delete(id) : cmOpen.add(id); skRerender(); break;
    case 'copy': try { await navigator.clipboard.writeText(x?.value ?? ''); toast(`Đã copy giá trị của ${key}`); } catch (err) { toast(err.message, 'err'); } break;
    case 'dl': // too large to come with the details: straight from the server
      if (x?.value == null && x?.base64 == null) {
        const a = document.createElement('a');
        a.href = '/api/actions/configmap/key?' + new URLSearchParams({ namespace: n.namespace, name: n.name, key });
        a.download = key; a.click();
      } else skDownload(key, x.binary ? x.base64 : new Blob([x.value], { type: 'text/plain' }));
      break;
    case 'edit': skEdit(n, key, x || {}); break;
    case 'add': skEdit(n, ''); break;
    case 'del': skDelete(n, key); break;
  }
});

/* pods don't pick up a changed ConfigMap / Secret through env vars (and with subPath not even through files): roll out
   the Deployments / StatefulSets / DaemonSets that read it (found by the server from their pod templates) */
const skRestartBtn = () => (auth.admin && state.writeEnabled
  ? `<button type="button" class="btn sm sk-add" data-skr>${svgI('<path d="M3 12a9 9 0 1 0 3-6.7L3 8M3 3v5h5"/>')}Restart workload đang dùng</button>` : '');
document.addEventListener('click', async e => {
  const b = e.target.closest('#detail [data-skr]'); if (!b) return;
  const n = typeof selNode === 'function' ? selNode() : null;
  if (!n || (n.kind !== 'ConfigMap' && n.kind !== 'Secret')) return;
  let ws;
  try { ws = await api('GET', 'consumers?' + new URLSearchParams({ kind: n.kind, namespace: n.namespace, name: n.name })); }
  catch (err) { toast(err.message, 'err'); return; }
  if (!ws.length) { toast(`Không có Deployment / StatefulSet / DaemonSet nào dùng ${n.kind} ${n.name}`, 'err'); return; }
  const ok = await confirmAction({ title: `Restart workload dùng ${n.kind} ${n.name}`, ns: n.namespace, confirmLabel: 'Restart',
    cmd: o => (o.checked || ws).map(w => kc.restart({ kind: w.kind, group: 'apps', namespace: n.namespace, name: w.name })).join('\n') || '# chưa chọn workload nào',
    body: `<p>Tạo lại lần lượt từng pod (rolling, như <code>kubectl rollout restart</code>) để nhận giá trị mới qua biến môi trường. Chọn workload:</p>
      ${ws.map(w => `<label class="chk"><input type="checkbox" checked data-val='${esc(JSON.stringify(w))}'> ${esc(w.kind)} <b>${esc(w.name)}</b></label>`).join('')}` });
  if (!ok || !ok.checked.length) return;
  const done = [], fail = [];
  for (const w of ok.checked) {
    try { await api('POST', 'restart', { kind: w.kind, namespace: n.namespace, name: w.name }); done.push(w.name); }
    catch (err) { fail.push(`${w.name}: ${err.message}`); }
  }
  if (done.length) toast(`Đã restart ${done.join(', ')}`);
  if (fail.length) toast(fail.join(' · '), 'err');
});
