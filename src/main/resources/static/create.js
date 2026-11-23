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
    <div class="m-head"><h3>${esc(title)}</h3><span class="m-mode edit">YAML</span>
      <button class="icon-btn sm" data-cr="close" aria-label="Đóng"><svg class="i" viewBox="0 0 24 24"><path d="M6 6l12 12M18 6L6 18"/></svg></button></div>
    ${contextBar('')}
    <div class="cr-bar">
      <label>Mẫu <select id="crKind" aria-label="Mẫu theo loại tài nguyên">
        <optgroup label="Phổ biến">${common.map(opt).join('')}</optgroup>
        ${others.length ? `<optgroup label="Các loại khác trong cluster">${others.map(opt).join('')}</optgroup>` : ''}</select></label>
      <label>Namespace mặc định <select id="crNs" aria-label="Namespace mặc định">${names.map(n => `<option ${n === ns ? 'selected' : ''}>${esc(n)}</option>`).join('')}</select></label>
      <button class="btn sm" data-cr="file">Mở file…</button><input type="file" id="crFile" accept=".yaml,.yml,.json" multiple hidden>
    </div>
    <div class="mf-note">Nhiều object: phân cách bằng <code>---</code>. Object không ghi namespace sẽ vào namespace mặc định; loại cluster-scoped (Namespace, ClusterRole…) bỏ qua namespace. Có thể kéo thả file YAML vào ô soạn.</div>
    <div class="mf-err" id="crErr" hidden></div>
    <div class="mf-main"><div class="mf-editor" id="crEditor"></div></div>
    <div class="cr-res" id="crRes" hidden></div>
    <div class="m-foot"><span class="muted mf-rv">Ctrl+Enter để kiểm tra</span>
      <select class="save-mode" id="crMode" title="Cách tạo">
        <option value="create" ${store.get('createMode') !== 'apply' ? 'selected' : ''}>Tạo mới (lỗi nếu đã tồn tại)</option>
        <option value="apply" ${store.get('createMode') === 'apply' ? 'selected' : ''}>Apply: tạo hoặc cập nhật (server-side apply)</option></select>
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
      const ed = $('crEditor');
      ed.addEventListener('dragover', e => { e.preventDefault(); ed.classList.add('drop'); });
      ed.addEventListener('dragleave', () => ed.classList.remove('drop'));
      ed.addEventListener('drop', e => { e.preventDefault(); ed.classList.remove('drop'); crLoadFiles(e.dataTransfer.files); });
    },
    { wide: true, icon: '<path d="M12 5v14M5 12h14"/>', color: 'var(--accent)', guard: () => {
      // edited text not created yet: the first close only warns, a second one discards
      if (!cr.done && !cr.closeArmed && cr.editor && cr.editor.getValue() !== cr.base) {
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

async function crChange(e) {
  if (e.target.id === 'crKind' || e.target.id === 'crNs') {
    const dirty = cr.editor.getValue() !== cr.base;
    if (e.target.id === 'crNs' && dirty) return; // the namespace is a default for the YAML; edited text stays as typed
    cr.key = $('crKind').value;
    const text = await crTemplate(cr.key);
    if (!text) return toast('Không lấy được mẫu cho loại này', 'err');
    crSetText(text); cr.base = text;
    if (dirty) toast('Đã thay bằng mẫu mới — Ctrl+Z để lấy lại nội dung cũ');
  }
  if (e.target.id === 'crMode') store.set('createMode', e.target.value);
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

async function crRun(dryRun) {
  const yaml = cr.editor.getValue();
  if (!yaml.trim()) return toast('Chưa có YAML', 'err');
  $('crErr').hidden = true;
  const btns = [...$('modalBox').querySelectorAll('[data-cr=dry],[data-cr=go]')];
  btns.forEach(x => { x.disabled = true; });
  let res;
  try { res = await api('POST', `create?dryRun=${dryRun}`, { yaml, namespace: $('crNs').value, mode: $('crMode').value }); }
  catch (err) { $('crErr').textContent = err.message; $('crErr').hidden = false; return; }
  finally { btns.forEach(x => { x.disabled = false; }); }
  const ok = res.filter(r => !r.error).length, bad = res.length - ok;
  $('crRes').innerHTML = `<div class="cr-sum ${bad ? 'bad' : 'ok'}">${dryRun ? 'Kiểm tra (dry-run, chưa thay đổi gì)' : 'Kết quả'}: <b>${ok}</b>/${res.length} hợp lệ${bad ? ` · <b>${bad}</b> lỗi` : ''}</div>`
    + res.map(r => {
      const k = { kind: r.kind || '?' }, target = (r.namespace ? r.namespace + '/' : '') + (r.name || '?');
      const open = !dryRun && !r.error ? `data-open='${esc(JSON.stringify({ kind: r.kind, namespace: r.namespace || '', name: r.name, apiVersion: r.apiVersion }))}' title="Mở chi tiết"` : '';
      return `<div class="cr-row ${r.error ? 'err' : 'ok'}" ${open}>
        <span class="k" style="--c:${kindInfo(k).color}">${icon(iconKind(k))}</span><span class="kd">${esc(r.kind || '?')}</span><span class="nm">${esc(target)}</span>
        <span class="st">${r.error ? esc(r.error) : (dryRun ? 'sẽ ' : 'đã ') + (CR_ACTION[r.action] || r.action)}</span></div>`;
    }).join('');
  $('crRes').hidden = false;
  if (dryRun) return;
  if (!bad) {
    toast(`Đã ${$('crMode').value === 'apply' ? 'apply' : 'tạo'} ${ok} object`);
    // one object: straight to it; several: the list stays, "Tạo" becomes "Đóng" (a second click would only say "exists")
    if (res.length === 1) return crOpen({ kind: res[0].kind, namespace: res[0].namespace || '', name: res[0].name, apiVersion: res[0].apiVersion });
    crDoneState(true);
  } else if (ok) toast(`${ok} object thành công, ${bad} lỗi`, 'err'); // errors: the dialog and the YAML stay, to fix and retry
}

/* after a successful create of several objects: only "Đóng" (and the clickable results) */
function crDoneState(on) {
  cr.done = on;
  ['crMode'].forEach(id => { $(id).hidden = on; });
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
