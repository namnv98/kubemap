'use strict';
/*
 * Form editing for the create dialog (create.js) and the YAML editor (actions.js): a "Form | YAML" switch over the same
 * object. The YAML text stays the source of truth: the form parses it, every change in the form is written back to it
 * (so dry-run, diff and save work as before), and fields the form doesn't show are kept as they are.
 *
 *   - hand-made forms (FK_FORMS) for the common kinds: the fields people actually set, in their terms;
 *   - a form generated from the cluster's OpenAPI schema (/api/actions/schema) for every other kind, custom resources
 *     included: fields that have a value or are required are shown, others are added from a list.
 *
 * Depends on js-yaml, app.js ($, esc, svgI, state), actions.js (api, toast).
 */

/* ---- YAML ⇄ object: CORE schema so timestamps stay strings; dump quotes yes/no/on/off for Kubernetes' YAML 1.1 */
const fkLoad = text => {
  const docs = jsyaml.loadAll(text, null, { schema: jsyaml.CORE_SCHEMA }).filter(d => d != null);
  if (docs.length !== 1) throw new Error(docs.length ? 'Form chỉ sửa được một object; YAML đang có ' + docs.length + ' object (phân cách bằng ---)' : 'YAML trống');
  if (typeof docs[0] !== 'object' || Array.isArray(docs[0])) throw new Error('YAML không phải một object Kubernetes');
  return docs[0];
};
const fkDump = obj => jsyaml.dump(obj, { lineWidth: -1, noRefs: true });

/* ---- paths: arrays of keys; set() creates what is missing (an array when the next key is a number) */
const fkGet = (o, p) => p.reduce((v, k) => (v == null ? undefined : v[k]), o);
function fkSet(o, p, v) {
  let cur = o;
  for (let i = 0; i < p.length - 1; i++) {
    if (cur[p[i]] == null || typeof cur[p[i]] !== 'object') cur[p[i]] = typeof p[i + 1] === 'number' ? [] : {};
    cur = cur[p[i]];
  }
  cur[p[p.length - 1]] = v;
}
function fkDel(o, p) {
  const parent = fkGet(o, p.slice(0, -1)), k = p[p.length - 1];
  if (Array.isArray(parent)) parent.splice(k, 1); else if (parent) delete parent[k];
}
const fkP = p => esc(JSON.stringify(p));

/* ---- state of the open form */
const fk = { host: null, obj: null, kind: '', apiVersion: '', edit: false, full: false, onChange: null, schema: null, schemaErr: '' };

/*
 * open the form in host for the YAML text; onChange(yamlText) after each change. Throws (with a readable message) when
 * the text can't be shown as a form, so the caller stays on YAML.
 */
async function fkOpen(host, text, { edit = false, onChange }) {
  const obj = fkLoad(text);
  Object.assign(fk, { host, obj, kind: obj.kind || '', apiVersion: obj.apiVersion || '', edit, onChange, schema: null, schemaErr: '', withSvc: !edit });
  fk.full = !FK_FORMS[fk.kind];
  if (!host.dataset.fkBound) {
    host.dataset.fkBound = '1';
    host.addEventListener('input', fkInput);
    host.addEventListener('change', fkInput);
    host.addEventListener('click', fkClick);
  }
  fkRender();
  if (fk.full) await fkLoadSchema();
}
async function fkLoadSchema() {
  if (fk.schema || fk.schemaErr) return;
  try { fk.schema = await api('GET', 'schema?' + new URLSearchParams({ apiVersion: fk.apiVersion, kind: fk.kind })); }
  catch (e) { fk.schemaErr = e.message; }
  if (fk.host?.isConnected) fkRender();
}
function fkChanged(rerender) {
  fk.onChange?.(fkDump(fk.obj));
  if (rerender) fkRender();
}

function fkRender() {
  const curated = FK_FORMS[fk.kind];
  const head = curated ? `<div class="fk-head"><div class="seg sm" role="group" aria-label="Kiểu form">
      <button type="button" data-fk-view="simple" class="${fk.full ? '' : 'on'}">Đơn giản</button>
      <button type="button" data-fk-view="full" class="${fk.full ? 'on' : ''}">Tất cả field</button></div>
      <span class="muted">${fk.full ? 'Mọi field theo schema của cluster.' : 'Các field hay dùng; field khác vẫn giữ nguyên trong YAML.'}</span></div>` : '';
  let body;
  if (!fk.full) body = curated(fk.obj);
  else if (fk.schemaErr) body = `<div class="fk-empty">Không có schema cho ${esc(fk.kind)}: ${esc(fk.schemaErr)}. Sửa ở tab YAML.</div>`;
  else if (!fk.schema) body = '<div class="fk-empty"><span class="spinner"></span> Đang tải schema…</div>';
  else body = fkSchemaForm();
  const y = fk.host.scrollTop;
  fk.host.innerHTML = `<div class="fkf">${head}${body}</div>`;
  fk.host.scrollTop = y;
}

/* ---------------------------------------------------------------- widgets (hand-made forms and schema form)
 * Layout of a settings page: each field is a row, name and description on the left, the control on the right;
 * lists of small records are tables, larger records (containers) are cards. */
const FK_I = {
  del: '<path d="M6 6l12 12M18 6L6 18"/>',
  add: '<path d="M12 5v14M5 12h14"/>',
  info: '<circle cx="12" cy="12" r="9"/><path d="M12 11v5M12 7.5v.01"/>',
};
const fkDelBtn = (p, title = 'Bỏ') => `<button type="button" class="fk-x" data-fk-del="${fkP(p)}" title="${esc(title)}" aria-label="${esc(title)}">${svgI(FK_I.del)}</button>`;
const fkAddBtn = (p, item, label) => `<button type="button" class="fk-link" data-fk-push="${fkP(p)}" data-fk-item="${esc(JSON.stringify(item))}">${svgI(FK_I.add)}${esc(label)}</button>`;
const fkPutBtn = (p, value, label) => `<button type="button" class="fk-link" data-fk-put="${fkP(p)}" data-fk-item="${esc(JSON.stringify(value))}">${svgI(FK_I.add)}${esc(label)}</button>`;

/* t: s string · n number · i int-or-string · b boolean */
function fkInputEl(p, t, v, o = {}) {
  if (t === 'b') return `<input type="checkbox" data-fkp="${fkP(p)}" data-fkt="b" ${v ? 'checked' : ''} ${o.ro ? 'disabled' : ''}>`;
  return `<input class="fk-in ${o.mono ? 'mono' : ''} ${o.cls || ''}" type="${t === 'n' ? 'number' : 'text'}" data-fkp="${fkP(p)}" data-fkt="${t}"
    value="${v == null ? '' : esc(String(v))}" placeholder="${esc(o.ph || '')}" ${o.ro ? 'readonly' : ''} spellcheck="false" autocomplete="off">`;
}
function fkSelectEl(p, options, o = {}) {
  const v = fkGet(fk.obj, p);
  const opts = (o.empty !== false ? ['', ...options] : options).map(x => `<option value="${esc(x)}" ${x === (v ?? '') ? 'selected' : ''}>${esc(x || o.emptyLabel || 'Mặc định')}</option>`);
  if (v != null && !options.includes(v)) opts.push(`<option selected>${esc(v)}</option>`);
  return `<select class="fk-in" data-fkp="${fkP(p)}" data-fkt="s" ${o.ro ? 'disabled' : ''}>${opts.join('')}</select>`;
}
/* a field's description: help is a short line (always shown in full) or [short line, longer text behind "Chi tiết"] */
const fkLinkify = t => esc(t).replace(/https?:\/\/[^\s<)]+[^\s<).,;]/g, u => `<a href="${u}" target="_blank" rel="noopener">${u}</a>`);
/* → [the short line, the longer text (full width under the row, hidden until opened), its ⓘ toggle (next to the name)] */
function fkDesc(help) {
  const [a, b] = Array.isArray(help) ? help : [help];
  if (!a) return ['', '', ''];
  return [`<span class="fk-rd">${esc(a)}</span>`, b ? `<div class="fk-rx" hidden>${fkLinkify(b)}</div>` : '',
    b ? `<button type="button" class="fk-more" data-fk-more aria-expanded="false" title="Xem chi tiết" aria-label="Xem chi tiết">${svgI(FK_I.info)}</button>` : ''];
}
/* one row: name (+ description) on the left, the control on the right */
const fkRow = (label, ctl, help, o = {}) => {
  const [d, x, t] = fkDesc(help);
  return `<div class="fk-r ${o.cls || ''}"><div class="fk-rl"><span class="fk-rn">${esc(label)}${t}</span>${d}</div>
  <div class="fk-rc">${ctl}</div>${x}</div>`;
};

/* key = value rows (labels, selector, annotations…) */
function fkKvCtl(p, o = {}) {
  const m = fkGet(fk.obj, p) || {};
  const rows = Object.entries(m).map(([k, v]) => `<div class="fk-kv">
      <input class="fk-in mono" data-fk-key="${fkP(p)}" data-k="${esc(k)}" value="${esc(k)}" placeholder="key" spellcheck="false" ${o.ro ? 'readonly' : ''}>
      <span class="eq">=</span>${fkInputEl([...p, k], 's', v, { ph: 'value', ro: o.ro, mono: true })}${o.ro ? '' : fkDelBtn([...p, k])}</div>`).join('');
  return `<div class="fk-stack">${rows || (o.ro ? '<span class="fk-none">—</span>' : '')}
    ${o.ro ? '' : `<button type="button" class="fk-link" data-fk-addkey="${fkP(p)}">${svgI(FK_I.add)}${esc(o.addLabel || 'Thêm')}</button>`}</div>`;
}
/* list of strings (command, args, hosts…) */
function fkStrsCtl(p, o = {}) {
  const a = fkGet(fk.obj, p) || [];
  return `<div class="fk-stack">${a.map((v, i) => `<div class="fk-kv one">${fkInputEl([...p, i], 's', v, { ph: o.ph, mono: true })}${fkDelBtn([...p, i])}</div>`).join('')}
    ${fkAddBtn(p, '', o.addLabel || 'Thêm')}</div>`;
}
/* list of small records as a table; cols: [[header, (itemPath, item) => control], …] */
function fkTableCtl(p, cols, newItem, o = {}) {
  const a = fkGet(fk.obj, p) || [];
  const body = a.map((v, i) => `<tr>${cols.map(([, c]) => `<td>${c([...p, i], v)}</td>`).join('')}<td class="x">${fkDelBtn([...p, i], 'Bỏ dòng này')}</td></tr>`).join('');
  return `<div class="fk-stack">${a.length ? `<table class="fk-tbl"><thead><tr>${cols.map(([h, , w]) => `<th${w ? ` style="width:${w}"` : ''}>${esc(h)}</th>`).join('')}<th></th></tr></thead><tbody>${body}</tbody></table>` : ''}
    ${fkAddBtn(p, newItem, o.addLabel || 'Thêm')}</div>`;
}

/* opts: { value: description } ('' = the default when unset) → [the current one's description, one line per option] */
const fkOptHelp = (cur, opts) => [opts[cur] ?? opts[''] ?? '', Object.entries(opts).filter(([k, v]) => k || !Object.entries(opts).some(([k2, v2]) => k2 && v2 === v)).map(([k, v]) => `${k || 'Mặc định'}: ${v}`).join('\n')];

const W = {
  text: (p, label, o = {}) => fkRow(label, fkInputEl(p, o.t || 's', fkGet(fk.obj, p), o), o.help),
  num: (p, label, o = {}) => W.text(p, label, { ...o, t: 'n', cls: 'short ' + (o.cls || '') }),
  check: (p, label, o = {}) => fkRow(label, `<label class="fk-cb">${fkInputEl(p, 'b', fkGet(fk.obj, p), o)}<span>${esc(o.text || 'Bật')}</span></label>`, o.help),
  select: (p, label, options, o = {}) => fkRow(label, fkSelectEl(p, options, o), o.opts ? fkOptHelp(fkGet(fk.obj, p) ?? '', o.opts) : o.help),
  kv: (p, label, o = {}) => fkRow(label, fkKvCtl(p, o), o.help),
  strs: (p, label, o = {}) => fkRow(label, fkStrsCtl(p, o), o.help),
  table: (p, label, cols, newItem, o = {}) => fkRow(label, fkTableCtl(p, cols, newItem, o), o.help),
  /* larger records (containers, rules): one card each, its own rows inside */
  cards: (p, label, item, newItem, o = {}) => {
    const a = fkGet(fk.obj, p) || [];
    return `<div class="fk-cards">${a.map((v, i) => `<div class="fk-card"><div class="fk-ch"><b>${esc(o.title ? o.title(v, i) : '#' + (i + 1))}</b>${o.sub ? `<span>${esc(o.sub(v) || '')}</span>` : ''}${fkDelBtn([...p, i], 'Bỏ mục này')}</div>
      <div class="fk-cb-body">${item([...p, i], v, i)}</div></div>`).join('')}
      ${fkAddBtn(p, newItem, o.addLabel || 'Thêm')}</div>`;
  },
  section: (title, html, o = {}) => `<section class="fk-sec"><header><h4>${esc(title)}</h4>${o.desc ? `<p>${esc(o.desc)}</p>` : ''}</header><div class="fk-body">${html}</div></section>`,
  note: html => `<p class="fk-note">${html}</p>`,
};

/* ---------------------------------------------------------------- hand-made forms */
const fkMeta = (o = {}) => W.section('Chung', W.text(['metadata', 'name'], 'Tên', { ro: fk.edit, ph: 'my-app', mono: true, help: fk.edit ? 'Không đổi được sau khi tạo' : 'Chữ thường, số và "-"' })
  + (o.ns === false ? '' : W.text(['metadata', 'namespace'], 'Namespace', { ro: fk.edit, ph: 'namespace đang chọn', mono: true, help: fk.edit ? 'Không đổi được sau khi tạo' : 'Trống: namespace mặc định ở thanh trên' }))
  + (o.extra || '')
  + W.kv(['metadata', 'labels'], 'Labels', { help: 'Nhãn key=value để chọn / lọc object', addLabel: 'Thêm label' }));

/* pod volumes: the source kinds the form edits (others stay as they are, edited in YAML) */
const FK_VOL = { persistentVolumeClaim: ['PVC', 'claimName'], configMap: ['ConfigMap', 'name'], secret: ['Secret', 'secretName'], emptyDir: ['emptyDir (tạm)', null] };
const fkVolSrc = v => Object.keys(FK_VOL).find(k => v && k in v) || null;
function fkVolumes(p) {
  return W.table(p, 'Volume', [['Tên', ip => fkInputEl([...ip, 'name'], 's', fkGet(fk.obj, [...ip, 'name']), { ph: 'data', mono: true })],
    ['Nguồn', ip => {
      const src = fkVolSrc(fkGet(fk.obj, ip));
      if (!src) return '<span class="fk-none">khác · sửa ở YAML</span>';
      return `<select class="fk-in" data-fk-vsrc="${fkP(ip)}">${Object.entries(FK_VOL).map(([k, [l]]) => `<option value="${k}" ${k === src ? 'selected' : ''}>${l}</option>`).join('')}</select>`;
    }],
    ['Tên PVC / ConfigMap / Secret', ip => {
      const src = fkVolSrc(fkGet(fk.obj, ip)), f = src && FK_VOL[src][1];
      return f ? fkInputEl([...ip, src, f], 's', fkGet(fk.obj, [...ip, src, f]), { mono: true, ph: src === 'persistentVolumeClaim' ? 'tên PVC' : 'tên ' + FK_VOL[src][0] })
        : '<span class="fk-none">thư mục trống, mất khi Pod bị xoá</span>';
    }]],
    { name: 'data', persistentVolumeClaim: { claimName: '' } },
    { addLabel: 'Thêm volume', help: ['Ổ đĩa / file cho Pod; gắn vào container ở thẻ Container', 'PVC: ổ đĩa lâu dài, dữ liệu còn khi Pod bị xoá.\nConfigMap / Secret: mỗi key thành một file.\nemptyDir: thư mục trống dùng chung giữa các container, mất khi Pod bị xoá.'] });
}
/* names a container can mount: the pod's volumes (+ a StatefulSet's volumeClaimTemplates) */
const fkVolNames = podSpec => [...(fkGet(fk.obj, [...podSpec, 'volumes']) || []).map(v => v.name),
  ...(fk.kind === 'StatefulSet' ? (fk.obj.spec?.volumeClaimTemplates || []).map(v => v.metadata?.name) : [])].filter((n, i, a) => n && a.indexOf(n) === i);

/* containers of a pod template at p (…spec.containers) */
function fkContainers(p) {
  return W.cards(p, 'Container', (cp, c) => {
    const env = (c.env || []).map((e, i) => {
      const ep = [...cp, 'env', i];
      const ref = e.valueFrom?.secretKeyRef ? ['secretKeyRef', 'Secret'] : e.valueFrom?.configMapKeyRef ? ['configMapKeyRef', 'ConfigMap'] : null;
      const val = ref ? `<div class="fk-pair"><span class="fk-tag">${ref[1]}</span>${fkInputEl([...ep, 'valueFrom', ref[0], 'name'], 's', e.valueFrom[ref[0]].name, { ph: 'tên', mono: true })}${fkInputEl([...ep, 'valueFrom', ref[0], 'key'], 's', e.valueFrom[ref[0]].key, { ph: 'key', mono: true })}</div>`
        : e.valueFrom ? `<span class="fk-none">lấy từ ${esc(Object.keys(e.valueFrom)[0])} · sửa ở YAML</span>`
        : fkInputEl([...ep, 'value'], 's', e.value, { ph: 'giá trị', mono: true });
      return `<tr><td>${fkInputEl([...ep, 'name'], 's', e.name, { ph: 'TÊN_BIẾN', mono: true })}</td><td>${val}</td><td class="x">${fkDelBtn(ep)}</td></tr>`;
    }).join('');
    const envCtl = `<div class="fk-stack">${env ? `<table class="fk-tbl"><thead><tr><th>Tên</th><th>Giá trị</th><th></th></tr></thead><tbody>${env}</tbody></table>` : ''}
      <div class="fk-links">${fkAddBtn([...cp, 'env'], { name: '', value: '' }, 'Thêm biến')}${fkAddBtn([...cp, 'env'], { name: '', valueFrom: { secretKeyRef: { name: '', key: '' } } }, 'Lấy từ Secret')}${fkAddBtn([...cp, 'env'], { name: '', valueFrom: { configMapKeyRef: { name: '', key: '' } } }, 'Lấy từ ConfigMap')}</div></div>`;
    const r = c.resources || {};
    const res = `<table class="fk-tbl fk-res"><thead><tr><th></th><th>CPU</th><th>RAM</th></tr></thead><tbody>
      <tr><td class="rh">Request</td><td>${fkInputEl([...cp, 'resources', 'requests', 'cpu'], 's', r.requests?.cpu, { ph: '100m', mono: true })}</td><td>${fkInputEl([...cp, 'resources', 'requests', 'memory'], 's', r.requests?.memory, { ph: '128Mi', mono: true })}</td></tr>
      <tr><td class="rh">Limit</td><td>${fkInputEl([...cp, 'resources', 'limits', 'cpu'], 's', r.limits?.cpu, { ph: '500m', mono: true })}</td><td>${fkInputEl([...cp, 'resources', 'limits', 'memory'], 's', r.limits?.memory, { ph: '512Mi', mono: true })}</td></tr></tbody></table>`;
    const port = (c.ports || [])[0]?.containerPort || 8080;
    const probe = (k, title, help) => {
      const pr = c[k];
      const ctl = !pr ? `<div class="fk-links">${fkPutBtn([...cp, k], { httpGet: { path: '/', port } }, 'Kiểm tra HTTP')}${fkPutBtn([...cp, k], { tcpSocket: { port } }, 'Kiểm tra TCP')}</div>`
        : `<div class="fk-pair fk-probe">${pr.httpGet ? `<span class="fk-tag">HTTP GET</span>${fkInputEl([...cp, k, 'httpGet', 'path'], 's', pr.httpGet.path, { ph: '/healthz', mono: true })}<span class="fk-sep">:</span>${fkInputEl([...cp, k, 'httpGet', 'port'], 'i', pr.httpGet.port, { mono: true, cls: 'xs' })}`
          : pr.tcpSocket ? `<span class="fk-tag">TCP</span>${fkInputEl([...cp, k, 'tcpSocket', 'port'], 'i', pr.tcpSocket.port, { mono: true, cls: 'xs' })}` : '<span class="fk-none">exec / grpc · sửa ở YAML</span>'}
          <span class="fk-sep fk-wait" title="initialDelaySeconds: chờ bao lâu sau khi container khởi động mới bắt đầu kiểm tra">chờ</span>${fkInputEl([...cp, k, 'initialDelaySeconds'], 'n', pr.initialDelaySeconds, { ph: '0', cls: 'xs' })}<span class="fk-sep">giây</span>${fkDelBtn([...cp, k], 'Bỏ kiểm tra')}</div>`;
      return fkRow(title, ctl, help);
    };
    return W.text([...cp, 'name'], 'Tên', { ph: 'app', mono: true, help: 'Duy nhất trong Pod; dùng khi xem log, exec' })
      + W.text([...cp, 'image'], 'Image', { ph: 'nginx:1.27', mono: true, help: ['registry/tên:tag', 'Nên ghi tag cụ thể (1.27, v2.3.1…): tag latest đổi nội dung mà Kubernetes không biết, rollback không được.\nImage private: cần imagePullSecrets (ở Tất cả field).'] })
      + W.select([...cp, 'imagePullPolicy'], 'Kéo image', ['IfNotPresent', 'Always', 'Never'], { opts: { '': 'Always nếu tag là latest hoặc không ghi tag, còn lại IfNotPresent', IfNotPresent: 'Chỉ kéo khi node chưa có image', Always: 'Hỏi registry mỗi lần container khởi động', Never: 'Không kéo; image phải có sẵn trên node' } })
      + W.table([...cp, 'ports'], 'Cổng', [['Cổng', ip => fkInputEl([...ip, 'containerPort'], 'n', fkGet(fk.obj, [...ip, 'containerPort']), { mono: true })],
        ['Tên', ip => fkInputEl([...ip, 'name'], 's', fkGet(fk.obj, [...ip, 'name']), { ph: 'http', mono: true })],
        ['Giao thức', ip => fkSelectEl([...ip, 'protocol'], ['TCP', 'UDP', 'SCTP'], { emptyLabel: 'TCP' })]], { containerPort: 8080 }, { addLabel: 'Thêm cổng', help: ['Cổng container lắng nghe', 'Khai báo để Service và probe trỏ tới được bằng tên cổng.\nKhông khai báo thì container vẫn nhận kết nối; đây chủ yếu là thông tin.'] })
      + fkRow('Biến môi trường', envCtl, ['Giá trị cố định hoặc từ Secret / ConfigMap', 'Lấy từ Secret / ConfigMap: giá trị đọc lúc container khởi động; đổi Secret / ConfigMap thì phải restart Pod mới nhận.'])
      + W.table([...cp, 'volumeMounts'], 'Gắn volume', [['Volume', ip => fkSelectEl([...ip, 'name'], fkVolNames(p.slice(0, -1)), { emptyLabel: '— chọn —' })],
        ['Đường dẫn', ip => fkInputEl([...ip, 'mountPath'], 's', fkGet(fk.obj, [...ip, 'mountPath']), { ph: '/data', mono: true })],
        ['subPath', ip => fkInputEl([...ip, 'subPath'], 's', fkGet(fk.obj, [...ip, 'subPath']), { ph: 'cả volume', mono: true })],
        ['Chỉ đọc', ip => `<label class="fk-cb">${fkInputEl([...ip, 'readOnly'], 'b', fkGet(fk.obj, [...ip, 'readOnly']))}</label>`, '64px']],
        { name: fkVolNames(p.slice(0, -1))[0] || '', mountPath: '' },
        { addLabel: 'Gắn volume', help: [fkVolNames(p.slice(0, -1)).length ? 'Volume nào, gắn vào đâu trong container' : 'Thêm volume ở phần Pod trước', 'subPath để trống: volume đè lên cả thư mục. Ví dụ gắn ConfigMap vào /app/config thì các file khác của image trong /app/config (logback.xml…) sẽ biến mất; file tự cập nhật khi ConfigMap đổi.\nsubPath = một key của ConfigMap / Secret: chỉ thay đúng file đó, các file khác giữ nguyên. Ví dụ Đường dẫn /app/config/application.yaml + subPath application.yaml.\nLưu ý: file gắn bằng subPath không tự cập nhật khi ConfigMap đổi, phải restart Pod.\nCần cả hai: gắn vào thư mục riêng (vd /app/config-ext) rồi cho app đọc thêm thư mục đó (Spring: SPRING_CONFIG_ADDITIONAL_LOCATION=/app/config-ext/).'] })
      + fkRow('Tài nguyên', res, ['Request: mức được đảm bảo · Limit: mức tối đa', 'Request dùng để xếp Pod lên node: node phải còn trống đủ request.\nVượt limit CPU thì container bị chạy chậm lại; vượt limit RAM thì container bị kill (OOMKilled) và khởi động lại.\nĐể trống: không giới hạn (hoặc theo LimitRange của namespace).'])
      + probe('readinessProbe', 'Readiness', ['Chưa đạt: Pod không nhận traffic', 'Kiểm tra định kỳ; chưa đạt thì Pod bị bỏ khỏi Service (không nhận request) nhưng không bị khởi động lại.\nDùng cho: app đang khởi động, đang mất kết nối DB…'])
      + probe('livenessProbe', 'Liveness', ['Hỏng: khởi động lại container', 'Dùng cho: app bị treo mà process vẫn sống.\nĐặt thời gian chờ đủ lâu cho app khởi động, nếu không container sẽ bị khởi động lại liên tục (CrashLoopBackOff).'])
      + W.strs([...cp, 'command'], 'Command', { ph: 'thay ENTRYPOINT của image', addLabel: 'Thêm command', help: ['Trống: ENTRYPOINT của image', 'Mỗi ô một phần tử, ví dụ: sh, -c, echo hello.\nĐặt command thì CMD của image cũng bị bỏ.'] })
      + W.strs([...cp, 'args'], 'Args', { ph: 'thay CMD của image', addLabel: 'Thêm tham số', help: ['Trống: CMD của image', 'Tham số truyền cho command / ENTRYPOINT, mỗi ô một phần tử, ví dụ: --port, 8080.'] });
  }, { name: '', image: '' }, { addLabel: 'Thêm container', title: v => v.name || 'Container mới', sub: v => v.image });
}

/* workload: the pod labels are also its selector when creating (the selector can't change afterwards) */
function fkWorkload() {
  const st = fk.kind === 'StatefulSet', ds = fk.kind === 'DaemonSet';
  return fkMeta()
    + W.section('Pod', (ds ? '' : W.num(['spec', 'replicas'], 'Số Pod', { ph: '1', help: 'Số bản chạy cùng lúc (replicas)' }))
      + (st ? fkRow('Service headless', `<div class="fk-stack">${fkInputEl(['spec', 'serviceName'], 's', fk.obj.spec?.serviceName, { mono: true, ph: fk.obj.metadata?.name || 'my-db' })}
          ${fk.edit ? '' : `<label class="fk-cb"><input type="checkbox" data-fk-withsvc ${fk.withSvc ? 'checked' : ''}><span>Tạo kèm Service này khi bấm Tạo</span></label>`}</div>`,
          ['Cho mỗi Pod một tên DNS cố định', 'Service clusterIP: None, cùng selector với Pod: <pod>.<service>.<namespace>.svc, ví dụ my-db-0.my-db.default.svc.\nKubernetes không tự tạo Service này; thiếu nó Pod vẫn chạy nhưng không có tên DNS riêng.\nTạo kèm: cổng lấy từ các cổng khai báo trong container.']) : '')
      + W.kv(['spec', 'template', 'metadata', 'labels'], 'Labels của Pod', { help: fk.edit ? 'Phải khớp selector' : 'Cũng dùng làm selector (spec.selector)', addLabel: 'Thêm label' })
      + (fk.edit ? W.kv(['spec', 'selector', 'matchLabels'], 'Selector', { ro: true, help: 'Không đổi được sau khi tạo' }) : '')
      + W.text(['spec', 'template', 'spec', 'serviceAccountName'], 'ServiceAccount', { ph: 'default', mono: true, help: 'Danh tính của Pod khi gọi API' })
      + fkVolumes(['spec', 'template', 'spec', 'volumes'])
      + (st ? W.table(['spec', 'volumeClaimTemplates'], 'PVC mỗi Pod', [['Tên', ip => fkInputEl([...ip, 'metadata', 'name'], 's', fkGet(fk.obj, [...ip, 'metadata', 'name']), { ph: 'data', mono: true, ro: fk.edit })],
          ['Dung lượng', ip => fkInputEl([...ip, 'spec', 'resources', 'requests', 'storage'], 's', fkGet(fk.obj, [...ip, 'spec', 'resources', 'requests', 'storage']), { ph: '1Gi', mono: true, ro: fk.edit })],
          ['StorageClass', ip => fkInputEl([...ip, 'spec', 'storageClassName'], 's', fkGet(fk.obj, [...ip, 'spec', 'storageClassName']), { ph: 'mặc định', mono: true, ro: fk.edit })]],
          { metadata: { name: 'data' }, spec: { accessModes: ['ReadWriteOnce'], resources: { requests: { storage: '1Gi' } } } },
          { addLabel: 'Thêm PVC', help: [fk.edit ? 'Không đổi được sau khi tạo' : 'Mỗi Pod một PVC riêng', 'PVC tên <tên>-<statefulset>-0, -1…, tạo tự động và giữ lại khi Pod khởi động lại hay scale xuống. Gắn vào container như một volume.'] }) : ''))
    + W.section('Container', fkContainers(['spec', 'template', 'spec', 'containers']))
    + W.note('Affinity, toleration, chiến lược cập nhật, initContainer… ở <b>Tất cả field</b> hoặc tab <b>YAML</b>.');
}

const FK_FORMS = {
  Deployment: fkWorkload, StatefulSet: fkWorkload, DaemonSet: fkWorkload,
  Service: () => {
    const t = fk.obj.spec?.type || 'ClusterIP', node = t === 'NodePort' || t === 'LoadBalancer';
    const cols = [['Tên', ip => fkInputEl([...ip, 'name'], 's', fkGet(fk.obj, [...ip, 'name']), { ph: 'http', mono: true })],
      ['Cổng Service', ip => fkInputEl([...ip, 'port'], 'n', fkGet(fk.obj, [...ip, 'port']), { mono: true })],
      ['Cổng Pod', ip => fkInputEl([...ip, 'targetPort'], 'i', fkGet(fk.obj, [...ip, 'targetPort']), { ph: 'số / tên', mono: true })],
      ['Giao thức', ip => fkSelectEl([...ip, 'protocol'], ['TCP', 'UDP', 'SCTP'], { emptyLabel: 'TCP' })]];
    if (node) cols.push(['NodePort', ip => fkInputEl([...ip, 'nodePort'], 'n', fkGet(fk.obj, [...ip, 'nodePort']), { ph: 'tự chọn', mono: true })]);
    return fkMeta() + W.section('Service', W.select(['spec', 'type'], 'Kiểu', ['ClusterIP', 'NodePort', 'LoadBalancer', 'ExternalName'], { empty: false,
        help: [{ ClusterIP: 'Chỉ gọi được từ trong cluster', NodePort: 'Mở cùng một cổng trên mọi node', LoadBalancer: 'Xin một IP ngoài từ cloud / MetalLB', ExternalName: 'Bí danh DNS tới một tên bên ngoài' }[t] || '',
          'ClusterIP: một IP ảo trong cluster, Pod khác gọi qua tên <service>.<namespace>.\nNodePort: thêm một cổng 30000–32767 trên mọi node, gọi từ ngoài qua <IP node>:<cổng>.\nLoadBalancer: thêm một IP ngoài (cần cloud hoặc MetalLB; k3s có ServiceLB).\nExternalName: không có IP, chỉ là bản ghi CNAME tới tên DNS khác.'] })
      + (t === 'ExternalName' ? W.text(['spec', 'externalName'], 'Tên DNS đích', { ph: 'db.example.com', mono: true })
        : W.kv(['spec', 'selector'], 'Chọn Pod', { help: 'Gửi traffic tới các Pod có đủ các label này', addLabel: 'Thêm label' })
          + W.table(['spec', 'ports'], 'Cổng', cols, { port: 80, targetPort: 8080 }, { addLabel: 'Thêm cổng', help: node ? ['Cổng Service → cổng Pod; NodePort mở trên mọi node', 'NodePort để trống: Kubernetes tự chọn một cổng trong 30000–32767.\nCổng Pod có thể là số hoặc tên cổng khai báo trong container.'] : ['Cổng Service nhận → cổng Pod (targetPort)', 'Cổng Pod có thể là số hoặc tên cổng khai báo trong container.'] })));
  },
  Ingress: () => fkMeta() + W.section('Định tuyến', W.text(['spec', 'ingressClassName'], 'IngressClass', { ph: 'nginx', mono: true, help: 'Controller xử lý Ingress này' })
    + `<div class="fk-subh"><span class="fk-rn">Luật</span><span class="fk-rd">Mỗi luật: host → các path → Service</span></div>`
    + W.cards(['spec', 'rules'], 'Luật', rp => W.text([...rp, 'host'], 'Host', { ph: 'shop.example.com', mono: true, help: 'Trống: mọi host' })
      + W.table([...rp, 'http', 'paths'], 'Đường dẫn', [['Path', ip => fkInputEl([...ip, 'path'], 's', fkGet(fk.obj, [...ip, 'path']), { ph: '/', mono: true })],
        ['Kiểu khớp', ip => fkSelectEl([...ip, 'pathType'], ['Prefix', 'Exact', 'ImplementationSpecific'], { empty: false })],
        ['Service', ip => fkInputEl([...ip, 'backend', 'service', 'name'], 's', fkGet(fk.obj, [...ip, 'backend', 'service', 'name']), { mono: true })],
        ['Cổng', ip => fkInputEl([...ip, 'backend', 'service', 'port', 'number'], 'n', fkGet(fk.obj, [...ip, 'backend', 'service', 'port', 'number']), { mono: true })]],
        { path: '/', pathType: 'Prefix', backend: { service: { name: '', port: { number: 80 } } } }, { addLabel: 'Thêm path', help: ['Path nào chuyển tới Service nào', 'Prefix: /api khớp /api, /api/users…\nExact: chỉ khớp đúng path.\nImplementationSpecific: tuỳ controller (vd regex của ingress-nginx).'] }),
      { host: '', http: { paths: [{ path: '/', pathType: 'Prefix', backend: { service: { name: '', port: { number: 80 } } } }] } }, { addLabel: 'Thêm luật', title: v => v.host || 'Mọi host' })
    + W.table(['spec', 'tls'], 'TLS', [['Host (cách nhau dấu phẩy)', ip => `<input class="fk-in mono" data-fk-csv="${fkP([...ip, 'hosts'])}" value="${esc((fkGet(fk.obj, [...ip, 'hosts']) || []).join(', '))}" placeholder="shop.example.com" spellcheck="false">`],
      ['Secret chứng chỉ', ip => fkInputEl([...ip, 'secretName'], 's', fkGet(fk.obj, [...ip, 'secretName']), { mono: true })]], { hosts: [], secretName: '' }, { addLabel: 'Thêm TLS', help: 'Secret kiểu kubernetes.io/tls (tls.crt + tls.key)' })),
  PersistentVolumeClaim: () => {
    const modes = fk.obj.spec?.accessModes || [];
    const chk = m => `<label class="fk-cb"><input type="checkbox" data-fk-mode="${m}" ${modes.includes(m) ? 'checked' : ''} ${fk.edit ? 'disabled' : ''}><span>${m}</span></label>`;
    return fkMeta() + W.section('Ổ đĩa', W.text(['spec', 'resources', 'requests', 'storage'], 'Dung lượng', { ph: '10Gi', mono: true, cls: 'short', help: ['Không giảm được sau khi tạo', 'Tăng được nếu StorageClass có allowVolumeExpansion: true.\nĐơn vị: Mi, Gi, Ti (1Gi = 1024 Mi).'] })
      + W.text(['spec', 'storageClassName'], 'StorageClass', { ro: fk.edit, ph: 'mặc định của cluster', mono: true, help: fk.edit ? 'Không đổi được sau khi tạo' : 'Loại ổ đĩa; trống: mặc định của cluster' })
      + fkRow('Kiểu truy cập', `<div class="fk-links">${['ReadWriteOnce', 'ReadOnlyMany', 'ReadWriteMany', 'ReadWriteOncePod'].map(chk).join('')}</div>`, ['Thường dùng ReadWriteOnce', 'ReadWriteOnce: một node đọc ghi.\nReadOnlyMany: nhiều node, chỉ đọc.\nReadWriteMany: nhiều node đọc ghi (cần storage hỗ trợ, vd NFS; local-path của k3s không hỗ trợ).\nReadWriteOncePod: đúng một Pod.'])
      + W.select(['spec', 'volumeMode'], 'Volume mode', ['Filesystem', 'Block'], { ro: fk.edit, emptyLabel: 'Filesystem', opts: { '': 'Gắn thành thư mục (thường dùng)', Filesystem: 'Gắn thành thư mục (thường dùng)', Block: 'Thiết bị khối thô, không có filesystem' } }));
  },
  CronJob: () => fkMeta() + W.section('Lịch chạy', W.text(['spec', 'schedule'], 'Lịch (cron)', { ph: '*/5 * * * *', mono: true, help: ['phút giờ ngày tháng thứ', 'Ví dụ:\n*/15 * * * * = mỗi 15 phút\n0 2 * * * = 2 giờ sáng mỗi ngày\n0 9 * * 1-5 = 9 giờ sáng thứ 2 đến thứ 6'] })
    + W.text(['spec', 'timeZone'], 'Múi giờ', { ph: 'Asia/Ho_Chi_Minh', mono: true, help: 'Trống: giờ của controller' })
    + W.select(['spec', 'concurrencyPolicy'], 'Khi lần trước chưa xong', ['Allow', 'Forbid', 'Replace'], { emptyLabel: 'Allow', opts: { '': 'Chạy lần mới song song với lần cũ', Allow: 'Chạy lần mới song song với lần cũ', Forbid: 'Bỏ qua lần mới', Replace: 'Dừng lần cũ, chạy lần mới' } })
    + W.check(['spec', 'suspend'], 'Tạm dừng', { text: 'Không tạo Job mới', help: 'Job đang chạy vẫn chạy tiếp' })
    + W.num(['spec', 'successfulJobsHistoryLimit'], 'Giữ Job thành công', { ph: '3', help: 'Số Job cũ giữ lại để xem log' }) + W.num(['spec', 'failedJobsHistoryLimit'], 'Giữ Job lỗi', { ph: '1', help: 'Số Job lỗi giữ lại để xem log' }))
    + W.section('Job', W.num(['spec', 'jobTemplate', 'spec', 'backoffLimit'], 'Số lần thử lại', { ph: '6', help: 'Lỗi quá số lần này thì Job thất bại' })
      + W.select(['spec', 'jobTemplate', 'spec', 'template', 'spec', 'restartPolicy'], 'Restart policy', ['OnFailure', 'Never'], { empty: false, opts: { OnFailure: 'Container lỗi: chạy lại trong cùng Pod', Never: 'Container lỗi: tạo Pod mới (giữ Pod lỗi để xem log)' } }))
    + W.section('Container', fkContainers(['spec', 'jobTemplate', 'spec', 'template', 'spec', 'containers'])),
  Job: () => fkMeta() + W.section('Job', W.num(['spec', 'completions'], 'Số lần cần xong', { ph: '1', help: 'Job xong khi đủ số Pod chạy thành công' }) + W.num(['spec', 'parallelism'], 'Chạy song song', { ph: '1', help: 'Số Pod chạy cùng lúc' })
    + W.num(['spec', 'backoffLimit'], 'Số lần thử lại', { ph: '6', help: 'Lỗi quá số lần này thì Job thất bại' }) + W.num(['spec', 'ttlSecondsAfterFinished'], 'Tự xoá sau (giây)', { ph: 'không tự xoá', help: 'Xoá Job và Pod khi đã xong bấy nhiêu giây' })
    + W.select(['spec', 'template', 'spec', 'restartPolicy'], 'Restart policy', ['OnFailure', 'Never'], { empty: false, opts: { OnFailure: 'Container lỗi: chạy lại trong cùng Pod', Never: 'Container lỗi: tạo Pod mới (giữ Pod lỗi để xem log)' } }))
    + W.section('Container', fkContainers(['spec', 'template', 'spec', 'containers'])),
};

/* the headless Service of a StatefulSet (spec.serviceName): its pods' selector, the ports its containers declare */
function fkHeadless(sts) {
  const spec = sts.spec || {}, pod = spec.template?.spec || {};
  const ports = (pod.containers || []).flatMap(c => c.ports || []).filter(p => p.containerPort)
    .map(p => ({ name: p.name || `p${p.containerPort}`, port: p.containerPort, ...(p.protocol && p.protocol !== 'TCP' ? { protocol: p.protocol } : {}) }));
  return { apiVersion: 'v1', kind: 'Service',
    metadata: { name: spec.serviceName || sts.metadata?.name, ...(sts.metadata?.namespace ? { namespace: sts.metadata.namespace } : {}) },
    spec: { clusterIP: 'None', selector: { ...(spec.selector?.matchLabels || spec.template?.metadata?.labels || {}) }, ...(ports.length ? { ports } : {}) } };
}

/* ---------------------------------------------------------------- form generated from the OpenAPI schema */
const FK_SKIP = new Set(['apiVersion', 'kind', 'status']);
function fkResolve(s) {
  for (let i = 0; s && i < 20; i++) {
    if (s.$ref) { const d = s.description; s = fk.schema.schemas[s.$ref.split('/').pop()] || {}; if (d && !s.description) s = { ...s, description: d }; continue; }
    if (s.allOf?.length === 1) { s = { ...s.allOf[0], description: s.description || s.allOf[0].description, default: s.default }; continue; }
    break;
  }
  return s || {};
}
const fkFirst = d => (d || '').split(/(?<=\.)\s/)[0].slice(0, 220);
/* a schema description as [first sentence, the rest] (a too long first sentence: cut at a word, the whole text as the rest) */
function fkHelpOf(d) {
  d = (d || '').trim();
  if (!d || d.length <= 200) return d;
  let [first, ...rest] = d.split(/(?<=\.)\s+/);
  if (first.length > 160) return [first.slice(0, 150).replace(/\s+\S*$/, '') + '…', d];
  rest = rest.join(' ').trim();
  return rest ? [first, rest] : first;
}
const fkScalar = s => (s['x-kubernetes-int-or-string'] || s.oneOf || s.anyOf ? 'i' : s.type === 'integer' || s.type === 'number' ? 'n' : s.type === 'boolean' ? 'b' : s.type === 'string' ? 's' : null);
const fkBlank = s => (s.type === 'object' || s.properties || s.additionalProperties ? {} : s.type === 'array' ? [] : s.type === 'boolean' ? false : s.enum?.length ? s.enum[0] : fkScalar(s) === 'n' ? 0 : '');

function fkSchemaForm() {
  const root = fkResolve({ $ref: '#/' + fk.schema.root });
  const props = Object.entries(root.properties || {}).filter(([k]) => !FK_SKIP.has(k) && k !== 'metadata');
  return fkMeta() + props.map(([k, s]) => {
    const body = fkNode([k], s, (root.required || []).includes(k), 0);
    return body ? W.section(k, body) : '';
  }).join('') + fkAddField([], root, 'Thêm field');
}

/* the "+ field" picker of an object: its properties that aren't set yet */
function fkAddField(p, s, label = 'Thêm field') {
  const v = p.length ? fkGet(fk.obj, p) : fk.obj;
  const rest = Object.entries(s.properties || {}).filter(([k]) => !(v && k in v) && !(p.length === 0 && (FK_SKIP.has(k) || k === 'metadata')));
  if (!rest.length) return '';
  return `<div class="fk-addf-w"><select class="fk-in fk-addf" data-fk-addfield="${fkP(p)}"><option value="">+ ${esc(label)}…</option>${rest.sort(([a], [b]) => a.localeCompare(b))
    .map(([k, c]) => `<option value="${esc(k)}" title="${esc(fkFirst(fkResolve(c).description))}">${esc(k)}</option>`).join('')}</select></div>`;
}

/* one property: a row for values, an indented group for objects / lists of objects */
function fkNode(p, raw, required, depth) {
  const s = fkResolve(raw), v = fkGet(fk.obj, p), key = p[p.length - 1];
  const item = typeof key === 'number';
  const name = item ? (v && typeof v === 'object' && (v.name || v.type) ? String(v.name || v.type) : '#' + (key + 1)) : key, help = item ? '' : fkHelpOf(s.description);
  const del = required ? '' : fkDelBtn(p);
  if (v === undefined && !required) return '';
  const group = (inner, extra = '') => (depth === 0 && !item ? inner + extra
    : `<div class="fk-grp"><div class="fk-gh"><div class="fk-rl"><span class="fk-rn">${esc(name)}${fkDesc(help)[2]}</span>${fkDesc(help)[0]}</div>${del}</div>${fkDesc(help)[1]}<div class="fk-gb">${inner}${extra}</div></div>`);
  if (s['x-kubernetes-preserve-unknown-fields'] && !s.properties || (!s.type && !s.properties && !fkScalar(s) && !s.items))
    return fkRow(name, fkYamlBox(p) + del, help, { cls: 'top' });
  if (s.type === 'object' || s.properties || s.additionalProperties) {
    if (!s.properties && s.additionalProperties)
      return fkScalar(fkResolve(s.additionalProperties)) === 's' ? fkRow(name, fkKvCtl(p) + del, help, { cls: 'top' }) : fkRow(name, fkYamlBox(p) + del, help, { cls: 'top' });
    const kids = Object.entries(s.properties || {}).map(([k, c]) => fkNode([...p, k], c, (s.required || []).includes(k), depth + 1)).join('');
    return group(kids, fkAddField(p, s));
  }
  if (s.type === 'array') {
    const it = fkResolve(s.items || {}), arr = Array.isArray(v) ? v : [];
    if (fkScalar(it) && !it.enum) return fkRow(name, fkStrsCtl(p) + del, help, { cls: 'top' });
    return group(arr.map((x, i) => fkNode([...p, i], s.items, false, depth + 1)).join(''), fkAddBtn(p, fkBlank(it), 'Thêm ' + (item ? 'mục' : String(name))));
  }
  const t = fkScalar(s) || 's';
  const ctl = s.enum?.length ? fkSelectEl(p, s.enum.map(String)) : t === 'b' ? `<label class="fk-cb">${fkInputEl(p, 'b', v)}<span>Bật</span></label>` : fkInputEl(p, t, v, { mono: t !== 'n', cls: t === 'n' ? 'short' : '' });
  return fkRow(name, `<div class="fk-pair">${ctl}${del}</div>`, help);
}
function fkYamlBox(p) {
  const v = fkGet(fk.obj, p), text = v == null ? '' : fkDump(v).trimEnd();
  return `<textarea class="fk-in mono fk-yaml" data-fk-yaml="${fkP(p)}" rows="${Math.min(12, Math.max(3, text.split('\n').length))}" spellcheck="false">${esc(text)}</textarea>`;
}

/* ---------------------------------------------------------------- events */
function fkInput(e) {
  const t = e.target;
  if (t.dataset.fkp) {
    const p = JSON.parse(t.dataset.fkp), ty = t.dataset.fkt;
    if (ty === 'b') fkSet(fk.obj, p, t.checked);
    else if (t.value === '') fkDel(fk.obj, p);
    else fkSet(fk.obj, p, ty === 'n' ? Number(t.value) : ty === 'i' && /^\d+$/.test(t.value) ? Number(t.value) : t.value);
    // creating a workload: the pod labels are its selector too
    if (!fk.edit && FK_FORMS[fk.kind] === fkWorkload && p.join('.').startsWith('spec.template.metadata.labels')) fk.obj.spec.selector = { matchLabels: { ...(fk.obj.spec.template.metadata.labels || {}) } };
    // a Service that is no longer NodePort / LoadBalancer can't keep nodePorts (the API rejects them)
    if (fk.kind === 'Service' && p.join('.') === 'spec.type' && !['NodePort', 'LoadBalancer'].includes(t.value)) (fk.obj.spec.ports || []).forEach(x => delete x.nodePort);
    // a choice can change which fields the form shows (Service type → NodePort column…)
    // …and a renamed volume changes the choices of the mounts
    const vName = /^(volumes|volumeClaimTemplates)\.\d+\.(metadata\.)?name$/.test(p.slice(-4).join('.').replace(/^.*?(volumes|volumeClaimTemplates)/, '$1'));
    fkChanged(e.type === 'change' && (t.tagName === 'SELECT' || vName));
    return;
  }
  if (t.dataset.fkKey && e.type === 'change') { // renaming a key keeps the map's order
    const p = JSON.parse(t.dataset.fkKey), m = fkGet(fk.obj, p) || {}, old = t.dataset.k, nk = t.value.trim();
    if (!nk || nk === old) { t.value = old; return; }
    if (nk in m) { toast(`Key ${nk} đã có`, 'err'); t.value = old; return; }
    fkSet(fk.obj, p, Object.fromEntries(Object.entries(m).map(([k, v]) => (k === old ? [nk, v] : [k, v]))));
    if (!fk.edit && FK_FORMS[fk.kind] === fkWorkload && p.join('.') === 'spec.template.metadata.labels') fk.obj.spec.selector = { matchLabels: { ...fk.obj.spec.template.metadata.labels } };
    fkChanged(true);
    return;
  }
  if (t.dataset.fkYaml && e.type === 'change') {
    const p = JSON.parse(t.dataset.fkYaml);
    try { const v = jsyaml.load(t.value, { schema: jsyaml.CORE_SCHEMA }); if (v == null) fkDel(fk.obj, p); else fkSet(fk.obj, p, v); t.classList.remove('bad'); fkChanged(false); }
    catch (err) { t.classList.add('bad'); toast('YAML không hợp lệ: ' + err.message.split('\n')[0], 'err'); }
    return;
  }
  if (t.dataset.fkAddfield && e.type === 'change' && t.value) {
    const p = JSON.parse(t.dataset.fkAddfield), parentS = p.length ? fkSchemaAt(p) : fkResolve({ $ref: '#/' + fk.schema.root });
    fkSet(fk.obj, [...p, t.value], fkBlank(fkResolve(parentS.properties[t.value])));
    fkChanged(true);
    return;
  }
  if (t.dataset.fkCsv) { // a list typed as "a, b, c"
    const list = t.value.split(',').map(x => x.trim()).filter(Boolean);
    fkSet(fk.obj, JSON.parse(t.dataset.fkCsv), list);
    fkChanged(false);
    return;
  }
  if (t.dataset.fkVsrc && e.type === 'change') { // a volume's source: keep its name, swap the rest
    const p = JSON.parse(t.dataset.fkVsrc), v = fkGet(fk.obj, p), src = t.value;
    fkSet(fk.obj, p, { name: v.name, [src]: FK_VOL[src][1] ? { [FK_VOL[src][1]]: '' } : {} });
    fkChanged(true);
    return;
  }
  if (t.dataset.fkWithsvc !== undefined) { fk.withSvc = t.checked; return; }
  if (t.dataset.fkMode && e.type === 'change') { // PVC access modes
    const set = new Set(fk.obj.spec?.accessModes || []);
    t.checked ? set.add(t.dataset.fkMode) : set.delete(t.dataset.fkMode);
    fkSet(fk.obj, ['spec', 'accessModes'], [...set]);
    fkChanged(false);
  }
}
/* the schema of the object at path p (for the "+ field" picker of nested objects) */
function fkSchemaAt(p) {
  let s = fkResolve({ $ref: '#/' + fk.schema.root });
  for (const k of p) s = fkResolve(typeof k === 'number' ? s.items : (s.properties || {})[k] || s.additionalProperties || {});
  return s;
}
function fkClick(e) {
  const b = e.target.closest('button'); if (!b || !fk.host.contains(b)) return;
  if (b.dataset.fkMore !== undefined) {
    const x = b.closest('.fk-r, .fk-grp').querySelector(':scope > .fk-rx'), open = x.hidden;
    x.hidden = !open; b.setAttribute('aria-expanded', open); b.title = (window.tr || String)(open ? 'Ẩn chi tiết' : 'Xem chi tiết');
    return;
  }
  if (b.dataset.fkView) { fk.full = b.dataset.fkView === 'full'; fkRender(); if (fk.full) fkLoadSchema(); return; }
  if (b.dataset.fkDel) { fkDel(fk.obj, JSON.parse(b.dataset.fkDel)); fkChanged(true); return; }
  if (b.dataset.fkPush) {
    const p = JSON.parse(b.dataset.fkPush), a = fkGet(fk.obj, p);
    const item = JSON.parse(b.dataset.fkItem ?? 'null');
    if (Array.isArray(a)) a.push(item); else fkSet(fk.obj, p, [item]);
    fkChanged(true);
    return;
  }
  if (b.dataset.fkPut) { fkSet(fk.obj, JSON.parse(b.dataset.fkPut), JSON.parse(b.dataset.fkItem)); fkChanged(true); return; }
  if (b.dataset.fkAddkey) {
    const p = JSON.parse(b.dataset.fkAddkey), m = fkGet(fk.obj, p) || {};
    let k = 'key', i = 1; while (k in m) k = 'key' + ++i;
    fkSet(fk.obj, p, { ...m, [k]: '' });
    fkChanged(true);
    [...fk.host.querySelectorAll('[data-fk-key]')].find(x => x.dataset.fkKey === JSON.stringify(p) && x.dataset.k === k)?.select();
  }
}
