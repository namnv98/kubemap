'use strict';
/*
 * Create resources from YAML (like Freelens' "+", Headlamp's "Create / Apply", OpenShift / Rancher "Import YAML"):
 * a template per kind (hand-written for the common built-in kinds, from the server for any other kind; custom
 * resources get the spec fields of their CRD schema), several documents separated by ---, a default namespace for
 * namespaced objects that have none, a file can be opened or dropped. "Kiểm tra" runs a server-side dry-run; the
 * result lists every object (created / updated / error), and a created one opens in the detail panel.
 * Mode "Tạo mới" never overwrites (an existing object is an error); "Apply" is server-side apply (create or update).
 * Entry points: "+ Tạo" in the table's toolbar (template of the kind on screen), "Nhân bản…" in an object's ⋯ menu.
 * Depends on app.js ($, esc, state, store, kindInfo, iconKind, ICONS, showDetailRaw, currentNs), actions.js (api,
 * openModal, closeModal, requestClose, contextBar, toast).
 */
const CREATE_TEMPLATES = {
  Deployment: `apiVersion: apps/v1
kind: Deployment
metadata:
  name: my-app
  namespace: NS
  labels:
    app: my-app
spec:
  replicas: 1
  selector:
    matchLabels:
      app: my-app
  template:
    metadata:
      labels:
        app: my-app
    spec:
      containers:
        - name: app
          image: nginx:1.27
          ports:
            - containerPort: 80
          resources:
            requests:
              cpu: 50m
              memory: 64Mi
            limits:
              memory: 128Mi
`,
  StatefulSet: `apiVersion: apps/v1
kind: StatefulSet
metadata:
  name: my-db
  namespace: NS
spec:
  serviceName: my-db
  replicas: 1
  selector:
    matchLabels:
      app: my-db
  template:
    metadata:
      labels:
        app: my-db
    spec:
      containers:
        - name: db
          image: postgres:17
          ports:
            - name: postgres
              containerPort: 5432
          env:
            - name: POSTGRES_PASSWORD
              value: change-me
          volumeMounts:
            - name: data
              mountPath: /var/lib/postgresql/data
  volumeClaimTemplates:
    - metadata:
        name: data
      spec:
        accessModes: [ReadWriteOnce]
        resources:
          requests:
            storage: 1Gi
`,
  DaemonSet: `apiVersion: apps/v1
kind: DaemonSet
metadata:
  name: my-agent
  namespace: NS
spec:
  selector:
    matchLabels:
      app: my-agent
  template:
    metadata:
      labels:
        app: my-agent
    spec:
      containers:
        - name: agent
          image: busybox:1.37
          command: [sh, -c, "while true; do sleep 3600; done"]
`,
  Pod: `apiVersion: v1
kind: Pod
metadata:
  name: my-pod
  namespace: NS
spec:
  containers:
    - name: app
      image: busybox:1.37
      command: [sh, -c, "echo hello; sleep 3600"]
  restartPolicy: Never
`,
  Job: `apiVersion: batch/v1
kind: Job
metadata:
  name: my-job
  namespace: NS
spec:
  backoffLimit: 2
  template:
    spec:
      restartPolicy: Never
      containers:
        - name: job
          image: busybox:1.37
          command: [sh, -c, "echo done"]
`,
  CronJob: `apiVersion: batch/v1
kind: CronJob
metadata:
  name: my-cron
  namespace: NS
spec:
  schedule: "*/15 * * * *"
  concurrencyPolicy: Forbid
  jobTemplate:
    spec:
      template:
        spec:
          restartPolicy: Never
          containers:
            - name: job
              image: busybox:1.37
              command: [sh, -c, "date"]
`,
  Service: `apiVersion: v1
kind: Service
metadata:
  name: my-app
  namespace: NS
spec:
  type: ClusterIP
  selector:
    app: my-app
  ports:
    - name: http
      port: 80
      targetPort: 80
`,
  Ingress: `apiVersion: networking.k8s.io/v1
kind: Ingress
metadata:
  name: my-app
  namespace: NS
spec:
  rules:
    - host: my-app.example.com
      http:
        paths:
          - path: /
            pathType: Prefix
            backend:
              service:
                name: my-app
                port:
                  number: 80
`,
  NetworkPolicy: `apiVersion: networking.k8s.io/v1
kind: NetworkPolicy
metadata:
  name: allow-same-namespace
  namespace: NS
spec:
  podSelector: {}
  policyTypes: [Ingress]
  ingress:
    - from:
        - podSelector: {}
`,
  Gateway: `apiVersion: gateway.networking.k8s.io/v1
kind: Gateway
metadata:
  name: my-gateway
  namespace: NS
spec:
  gatewayClassName: eg
  listeners:
    - name: http
      protocol: HTTP
      port: 80
`,
  HTTPRoute: `apiVersion: gateway.networking.k8s.io/v1
kind: HTTPRoute
metadata:
  name: my-app
  namespace: NS
spec:
  parentRefs:
    - name: my-gateway
  hostnames: [my-app.example.com]
  rules:
    - matches:
        - path:
            type: PathPrefix
            value: /
      backendRefs:
        - name: my-app
          port: 80
`,
  ConfigMap: `apiVersion: v1
kind: ConfigMap
metadata:
  name: my-config
  namespace: NS
data:
  LOG_LEVEL: info
  app.properties: |
    feature.x=true
`,
  Secret: `apiVersion: v1
kind: Secret
metadata:
  name: my-secret
  namespace: NS
type: Opaque
stringData:          # plain text; Kubernetes stores it base64-encoded in data
  username: admin
  password: change-me
`,
  PersistentVolumeClaim: `apiVersion: v1
kind: PersistentVolumeClaim
metadata:
  name: my-data
  namespace: NS
spec:
  accessModes: [ReadWriteOnce]
  resources:
    requests:
      storage: 1Gi
`,
  HorizontalPodAutoscaler: `apiVersion: autoscaling/v2
kind: HorizontalPodAutoscaler
metadata:
  name: my-app
  namespace: NS
spec:
  scaleTargetRef:
    apiVersion: apps/v1
    kind: Deployment
    name: my-app
  minReplicas: 1
  maxReplicas: 5
  metrics:
    - type: Resource
      resource:
        name: cpu
        target:
          type: Utilization
          averageUtilization: 70
`,
  PodDisruptionBudget: `apiVersion: policy/v1
kind: PodDisruptionBudget
metadata:
  name: my-app
  namespace: NS
spec:
  minAvailable: 1
  selector:
    matchLabels:
      app: my-app
`,
  ResourceQuota: `apiVersion: v1
kind: ResourceQuota
metadata:
  name: quota
  namespace: NS
spec:
  hard:
    pods: "20"
    requests.cpu: "4"
    requests.memory: 8Gi
`,
  LimitRange: `apiVersion: v1
kind: LimitRange
metadata:
  name: defaults
  namespace: NS
spec:
  limits:
    - type: Container
      defaultRequest:
        cpu: 50m
        memory: 64Mi
      default:
        memory: 256Mi
`,
  Namespace: `apiVersion: v1
kind: Namespace
metadata:
  name: my-namespace
`,
  ServiceAccount: `apiVersion: v1
kind: ServiceAccount
metadata:
  name: my-sa
  namespace: NS
`,
  Role: `apiVersion: rbac.authorization.k8s.io/v1
kind: Role
metadata:
  name: pod-reader
  namespace: NS
rules:
  - apiGroups: [""]
    resources: [pods, pods/log]
    verbs: [get, list, watch]
`,
  RoleBinding: `apiVersion: rbac.authorization.k8s.io/v1
kind: RoleBinding
metadata:
  name: pod-reader
  namespace: NS
roleRef:
  apiGroup: rbac.authorization.k8s.io
  kind: Role
  name: pod-reader
subjects:
  - kind: ServiceAccount
    name: my-sa
    namespace: NS
`,
  ClusterRole: `apiVersion: rbac.authorization.k8s.io/v1
kind: ClusterRole
metadata:
  name: node-reader
rules:
  - apiGroups: [""]
    resources: [nodes]
    verbs: [get, list, watch]
`,
  ClusterRoleBinding: `apiVersion: rbac.authorization.k8s.io/v1
kind: ClusterRoleBinding
metadata:
  name: node-reader
roleRef:
  apiGroup: rbac.authorization.k8s.io
  kind: ClusterRole
  name: node-reader
subjects:
  - kind: ServiceAccount
    name: my-sa
    namespace: default
`,
};
const CR_ACTION = { created: 'tạo mới', configured: 'cập nhật' };
const cr = { editor: null, base: '', key: '' };

/* namespace for new objects: the one being viewed, else "default" */
const crDefaultNs = () => { const n = typeof currentNs === 'function' ? currentNs() : ''; return n && n !== '*' ? n : 'default'; };
const crNamespaces = () => [...$('ns').options].map(o => o.value).filter(v => v && v !== '*' && !v.includes(','));

/* the kinds offered in the template picker: common ones, then every other kind the cluster serves (by sidebar key) */
function crKindOptions() {
  const all = new Map(); // key → { kind, group, label }
  Object.keys(CREATE_TEMPLATES).forEach(k => all.set(k, { kind: k, group: '', label: k }));
  if (typeof gv !== 'undefined') (gv.seen?.size ? gv.seen : new Map()).forEach((s, key) => {
    if (!all.has(key) && s.kind) all.set(key, { kind: s.kind, group: s.group || '', label: s.group ? `${s.kind} · ${s.group}` : s.kind });
  });
  return all;
}

async function crTemplate(key) {
  const o = crKindOptions().get(key), ns = $('crNs')?.value || crDefaultNs();
  if (!o) return '';
  if (!o.group && CREATE_TEMPLATES[o.kind]) return CREATE_TEMPLATES[o.kind].replaceAll('NS', ns);
  try {
    const t = await (await fetch(`/api/actions/template?${new URLSearchParams({ kind: o.kind, group: o.group, namespace: ns })}`)).json();
    return t.yaml || '';
  } catch { return ''; }
}

/* open the create dialog: from a kind (template), or with ready YAML (clone) */
async function openCreate({ key = '', yaml = null, title = 'Tạo tài nguyên' } = {}) {
  if (!state.writeEnabled) return toast('Tính năng thay đổi cluster đang tắt', 'err');
  const opts = crKindOptions();
  if (!opts.has(key)) key = opts.has('Deployment') ? 'Deployment' : [...opts.keys()][0];
  cr.key = key;
  const common = [...opts].filter(([, o]) => !o.group && CREATE_TEMPLATES[o.kind]);
  const others = [...opts].filter(([, o]) => o.group || !CREATE_TEMPLATES[o.kind]).sort((a, b) => a[1].label.localeCompare(b[1].label));
  const opt = ([k, o]) => `<option value="${esc(k)}" ${k === key ? 'selected' : ''}>${esc(o.label)}</option>`;
  const ns = crDefaultNs(), names = crNamespaces();
  if (!names.includes(ns)) names.unshift(ns);
  openModal(`
    <div class="m-head"><h3>${esc(title)}</h3>
      <button class="icon-btn sm" data-cr="close" aria-label="Đóng"><svg class="i" viewBox="0 0 24 24"><path d="M6 6l12 12M18 6L6 18"/></svg></button></div>
    ${contextBar('')}
    <div class="cr-bar">
      <label>Mẫu <select id="crKind" aria-label="Mẫu theo loại tài nguyên">
        <optgroup label="Phổ biến">${common.map(opt).join('')}</optgroup>
        ${others.length ? `<optgroup label="Các loại khác trong cluster">${others.map(opt).join('')}</optgroup>` : ''}</select></label>
      <label>Namespace mặc định <select id="crNs" aria-label="Namespace mặc định">${names.map(n => `<option ${n === ns ? 'selected' : ''}>${esc(n)}</option>`).join('')}</select></label>
      <button class="btn sm" data-cr="file">Mở file…</button><input type="file" id="crFile" accept=".yaml,.yml,.json" multiple hidden>
      <div class="seg cr-seg" id="crSeg" role="group" aria-label="Cách nhập" hidden><button type="button" data-seg="form">Form</button><button type="button" data-seg="yaml">YAML</button></div>
    </div>
    <div class="mf-note">Nhiều object: phân cách bằng <code>---</code>. Object không ghi namespace sẽ vào namespace mặc định; loại cluster-scoped (Namespace, ClusterRole…) bỏ qua namespace. Có thể kéo thả file YAML vào ô soạn.</div>
    <div class="mf-err" id="crErr" hidden></div>
    <div class="cf-wrap" id="cfWrap" hidden></div>
    <div class="cf-wrap fk-host" id="crFk" hidden></div>
    <div class="mf-main"><div class="mf-editor" id="crEditor"></div></div>
    <div class="cr-res" id="crRes" hidden></div>
    <div class="m-foot"><span class="muted mf-rv">Ctrl+Enter để kiểm tra</span>
      <input type="hidden" id="crMode" value="${store.get('createMode') === 'apply' ? 'apply' : 'create'}">
      <div class="seg cr-mode" id="crModeSeg" role="radiogroup" aria-label="Cách tạo">
        <button type="button" role="radio" data-crm="create" title="Báo lỗi nếu object đã tồn tại">Tạo mới</button>
        <button type="button" role="radio" data-crm="apply" title="Tạo, hoặc cập nhật nếu đã tồn tại (server-side apply)">Tạo hoặc cập nhật</button></div>
      ${kcButton(() => { const y = crYaml(); return y == null ? '# form còn thiếu thông tin' : kc.manifest(y, $('crMode').value === 'apply' ? 'ssa' : 'create', $('crNs').value); }, 'btn', false)}
      <button class="btn" data-cr="dry">Kiểm tra (dry-run)</button><button class="btn primary" data-cr="go">Tạo</button>
      <button class="btn primary" data-cr="close" id="crDone" hidden>Đóng</button></div>`,
    async box => {
      cr.base = yaml ?? await crTemplate(key);
      cr.editor = CodeMirror($('crEditor'), {
        value: cr.base, mode: 'yaml', lineNumbers: true, tabSize: 2, indentUnit: 2, smartIndent: true,
        extraKeys: { Tab: cm => cm.replaceSelection('  '), 'Ctrl-Enter': () => crRun(true), 'Cmd-Enter': () => crRun(true) },
      });
      cr.editor.on('change', () => { cr.closeArmed = false; if (cr.done) crDoneState(false); }); // editing again: back to create
      setTimeout(() => { cr.editor.refresh(); cr.editor.focus(); }, 160);
      box.addEventListener('click', crClick);
      box.addEventListener('change', crChange);
      crModeSync();
      // Secret / ConfigMap: a form (createform.js) next to the YAML; a clone keeps its YAML
      if (typeof cfShow === 'function') {
        box.addEventListener('click', cfClick); box.addEventListener('input', cfInput); box.addEventListener('change', cfChange);
        ['dragover', 'dragleave', 'drop'].forEach(ev => box.addEventListener(ev, cfDrag));
        cfShow(yaml == null ? crKindOptions().get(key)?.kind : '');
      }
      const ed = $('crEditor');
      ed.addEventListener('dragover', e => { e.preventDefault(); ed.classList.add('drop'); });
      ed.addEventListener('dragleave', () => ed.classList.remove('drop'));
      ed.addEventListener('drop', e => { e.preventDefault(); ed.classList.remove('drop'); crLoadFiles(e.dataTransfer.files); });
    },
    { wide: true, icon: '<path d="M12 5v14M5 12h14"/>', color: 'var(--accent)', guard: () => {
      // edited text not created yet: the first close only warns, a second one discards
      if (!cr.done && !cr.closeArmed && cr.editor && (typeof cfDirty === 'function' && cfDirty() || !cf.on && cr.editor.getValue() !== cr.base)) {
        cr.closeArmed = true; toast('Có nội dung chưa tạo — đóng lần nữa để bỏ', 'err'); return false;
      }
      return true;
    } });
  cr.done = false; cr.closeArmed = false;
}

/* replacing the editor text stays undoable (Ctrl+Z) */
function crSetText(text) {
  const doc = cr.editor.getDoc();
  doc.replaceRange(text, { line: 0, ch: 0 }, { line: doc.lastLine(), ch: doc.getLine(doc.lastLine()).length });
}

/* footer: "Tạo mới" / "Tạo hoặc cập nhật"; the primary button says what it will do */
function crModeSync() {
  const v = $('crMode').value;
  $('crModeSeg').querySelectorAll('[data-crm]').forEach(b => { const on = b.dataset.crm === v; b.classList.toggle('on', on); b.setAttribute('aria-checked', String(on)); });
  const go = $('modalBox').querySelector('[data-cr=go]'); if (go) go.textContent = v === 'apply' ? 'Apply' : 'Tạo';
}

async function crChange(e) {
  if (e.target.id === 'crKind' || e.target.id === 'crNs') {
    const dirty = cr.editor.getValue() !== cr.base;
    if (e.target.id === 'crNs' && dirty) return; // the namespace is a default for the YAML; edited text stays as typed
    cr.key = $('crKind').value;
    const text = await crTemplate(cr.key);
    if (!text) return toast('Không lấy được mẫu cho loại này', 'err');
    crSetText(text); cr.base = text;
    if (dirty) toast('Đã thay bằng mẫu mới — Ctrl+Z để lấy lại nội dung cũ');
    if (typeof cfShow === 'function') cfShow(crKindOptions().get(cr.key)?.kind);
  }
  if (e.target.id === 'crFile') crLoadFiles(e.target.files);
}

async function crLoadFiles(files) {
  const texts = [];
  for (const f of files || []) { if (f.size > 2e6) { toast(`${f.name}: quá lớn (> 2 MB)`, 'err'); continue; } texts.push((await f.text()).trim()); }
  if (!texts.length) return;
  const cur = cr.editor.getValue().trim(), joined = texts.join('\n---\n');
  crSetText(cur && cur !== cr.base.trim() ? cur + '\n---\n' + joined + '\n' : joined + '\n'); // append to what was typed, replace a bare template
  toast(`Đã mở ${texts.length} file`);
}

async function crClick(e) {
  const ap = e.target.closest('[data-cr-apply]');
  if (ap) { e.stopPropagation(); crApplyOne(+ap.dataset.crApply, ap); return; }
  const m = e.target.closest('[data-crm]');
  if (m) { $('crMode').value = m.dataset.crm; store.set('createMode', m.dataset.crm); crModeSync(); return; }
  const b = e.target.closest('[data-cr]');
  const row = e.target.closest('.cr-row[data-open]');
  if (row) { crOpen(JSON.parse(row.dataset.open)); return; }
  if (!b) return;
  const a = b.dataset.cr;
  if (a === 'close') requestClose();
  if (a === 'file') $('crFile').click();
  if (a === 'dry') crRun(true);
  if (a === 'go') crRun(false);
}

/* the YAML a run sends: the editor, or the form; null when the form is missing something (it shows what) */
function crYaml() {
  let yaml = typeof cf !== 'undefined' && cf.on ? cfYamlForRun() : cr.editor.getValue();
  if (yaml == null) return null;
  // StatefulSet form, "Tạo kèm Service": its headless Service goes along (built from the form, so it follows renames)
  if (typeof crf !== 'undefined' && crf.on && fk.kind === 'StatefulSet' && !fk.edit && fk.withSvc && fk.obj.spec?.serviceName) {
    const svc = fkHeadless(fk.obj);
    const has = jsyaml.loadAll(yaml, null, { schema: jsyaml.CORE_SCHEMA }).some(o => o?.kind === 'Service' && o.metadata?.name === svc.metadata.name);
    if (!has) yaml = yaml.replace(/\s*$/, '\n') + '---\n' + fkDump(svc);
  }
  return yaml;
}

async function crRun(dryRun) {
  $('crErr').hidden = true;
  const yaml = crYaml();
  if (yaml == null) return; // the form shows what is missing
  if (!yaml.trim()) return toast('Chưa có YAML', 'err');
  const btns = [...$('modalBox').querySelectorAll('[data-cr=dry],[data-cr=go]')];
  btns.forEach(x => { x.disabled = true; });
  let res;
  try { res = await api('POST', `create?dryRun=${dryRun}`, { yaml, namespace: $('crNs').value, mode: $('crMode').value }); }
  catch (err) { $('crErr').textContent = err.message; $('crErr').hidden = false; return; }
  finally { btns.forEach(x => { x.disabled = false; }); }
  // the documents sent, to apply one of them again ("Apply object này" on an "already exists" row)
  cr.docs = jsyaml.loadAll(yaml, null, { schema: jsyaml.CORE_SCHEMA }).filter(o => o && typeof o === 'object');
  cr.res = res; cr.dry = dryRun;
  crRenderRes();
  if (dryRun) return;
  const bad = res.filter(r => r.error).length;
  if (!bad) crFinish(`Đã ${$('crMode').value === 'apply' ? 'apply' : 'tạo'} ${res.length} object`);
  else if (bad < res.length) toast(`${res.length - bad} object thành công, ${bad} lỗi`, 'err'); // errors: the dialog and the YAML stay, to fix and retry
}

const crExists = r => !!r.error && r.error.startsWith('Đã tồn tại');
function crRenderRes() {
  const res = cr.res, dryRun = cr.dry, ok = res.filter(r => !r.error).length, bad = res.length - ok;
  $('crRes').innerHTML = `<div class="cr-sum ${bad ? 'bad' : 'ok'}">${dryRun ? 'Kiểm tra (dry-run, chưa thay đổi gì)' : 'Kết quả'}: <b>${ok}</b>/${res.length} hợp lệ${bad ? ` · <b>${bad}</b> lỗi` : ''}</div>`
    + res.map((r, i) => {
      const k = { kind: r.kind || '?' }, target = (r.namespace ? r.namespace + '/' : '') + (r.name || '?');
      const open = !dryRun && !r.error ? `data-open='${esc(JSON.stringify({ kind: r.kind, namespace: r.namespace || '', name: r.name, apiVersion: r.apiVersion }))}' title="Mở chi tiết"` : '';
      const apply = !dryRun && crExists(r) && crDoc(r) ? `<button class="btn sm" data-cr-apply="${i}" title="Server-side apply: cập nhật object đang có theo YAML này">Apply object này</button>` : '';
      return `<div class="cr-row ${r.error ? 'err' : 'ok'}" ${open}>
        <span class="k" style="--c:${kindInfo(k).color}">${icon(iconKind(k))}</span><span class="kd">${esc(r.kind || '?')}</span><span class="nm">${esc(target)}</span>
        <span class="st">${r.error ? esc(r.error) : (dryRun ? 'sẽ ' : 'đã ') + (CR_ACTION[r.action] || r.action)}</span>${apply}</div>`;
    }).join('');
  $('crRes').hidden = false;
}
/* the document a result came from (same kind and name; the namespace may have been filled in by the server) */
const crDoc = r => (cr.docs || []).find(o => o.kind === r.kind && o.metadata?.name === r.name && (!o.metadata?.namespace || !r.namespace || o.metadata.namespace === r.namespace));

/* apply one "already exists" object again; when nothing is left failing, done */
async function crApplyOne(i, btn) {
  const r = cr.res[i], doc = crDoc(r);
  if (!doc) return;
  btn.disabled = true;
  try {
    const [x] = await api('POST', 'create?dryRun=false', { yaml: fkDump(doc), namespace: $('crNs').value, mode: 'apply' });
    if (x.error) {
      // shown on the row (the button goes: retrying the same YAML gives the same answer)
      const fixed = /immutable|Forbidden: updates to/i.test(x.error)
        ? ' → Có trường không đổi được trên object đang có (volumeClaimTemplates, selector…): sửa YAML cho khớp, hoặc xoá object rồi tạo lại.' : '';
      cr.res[i] = { ...r, error: 'Apply lỗi: ' + x.error + fixed };
      crRenderRes(); toast('Apply lỗi', 'err');
      return;
    }
    cr.res[i] = x;
  } catch (err) { toast(err.message, 'err'); btn.disabled = false; return; }
  crRenderRes();
  if (!cr.res.some(x => x.error)) crFinish(`Đã xong ${cr.res.length} object`);
}

/* every object went through: close the dialog and show the first one (a workload rather than its Service) */
function crFinish(msg) {
  toast(msg);
  const r = cr.res[0];
  crOpen({ kind: r.kind, namespace: r.namespace || '', name: r.name, apiVersion: r.apiVersion });
}

/* after a successful create of several objects: only "Đóng" (and the clickable results) */
function crDoneState(on) {
  cr.done = on;
  $('crModeSeg').hidden = on;
  $('modalBox').querySelectorAll('[data-cr=dry],[data-cr=go]').forEach(b => { b.hidden = on; });
  $('crDone').hidden = !on;
  if (on) $('crDone').focus();
}

/* a created object: close the dialog and show it (the graph may not have it yet: a minimal node until it arrives) */
function crOpen(t) {
  // built-in kinds carry no group in the graph; custom resources do
  const group = !KINDS[t.kind] && t.apiVersion?.includes('/') ? t.apiVersion.split('/')[0] : null;
  const n = state.graph?.nodes.find(x => x.kind === t.kind && (x.namespace || '') === t.namespace && x.name === t.name)
    || { id: `${t.kind}/${t.namespace}/${t.name}`, kind: t.kind, group, name: t.name, namespace: t.namespace || null, health: 'unknown', status: '', info: {}, labels: {} };
  cr.done = true;
  closeModal(false);
  showDetailRaw(n);
}

/* "Nhân bản…": the object's YAML without what belongs to the original (server side: /clone), named <name>-copy */
async function openClone(n) {
  let m;
  try { m = await api('GET', `clone?${new URLSearchParams({ kind: n.kind, namespace: n.namespace || '', name: n.name })}`); }
  catch (e) { return toast(e.message, 'err'); }
  openCreate({ key: n.group ? `${n.group}/${n.kind}` : n.kind, yaml: m.yaml, title: `Nhân bản ${n.kind} ${n.name}` });
}

/* a broken reference ("Tham chiếu bị gãy"): create the missing object, prefilled from what points to it
   (the headless Service of a StatefulSet: its selector and ports; otherwise the kind's template under that name) */
async function crMissing(id) {
  const g = state.graph || { nodes: [], edges: [] }, n = g.nodes.find(x => x.id === id);
  if (!n) return;
  const refs = g.edges.filter(e => e.target === id || e.source === id).map(e => g.nodes.find(x => x.id === (e.target === id ? e.source : e.target))).filter(Boolean);
  let obj = null;
  const sts = n.kind === 'Service' && refs.find(r => r.kind === 'StatefulSet');
  if (sts) {
    try {
      const m = await api('GET', 'manifest?' + new URLSearchParams({ kind: 'StatefulSet', namespace: sts.namespace, name: sts.name, clean: true, status: false }));
      obj = fkHeadless(jsyaml.load(m.yaml, { schema: jsyaml.CORE_SCHEMA }));
    } catch { /* the template below */ }
  }
  if (!obj) obj = jsyaml.load(CREATE_TEMPLATES[n.kind].replaceAll('NS', n.namespace || 'default'), { schema: jsyaml.CORE_SCHEMA });
  obj.metadata = { ...obj.metadata, name: n.name, ...(n.namespace ? { namespace: n.namespace } : {}) };
  openCreate({ key: n.kind, yaml: fkDump(obj), title: `Tạo ${n.kind} ${n.name}` });
}
document.addEventListener('click', e => { const b = e.target.closest('[data-mk-missing]'); if (b) crMissing(b.dataset.mkMissing); });
