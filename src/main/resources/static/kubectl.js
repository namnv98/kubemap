'use strict';
/*
 * The kubectl equivalent of what Kubemap shows or does, ready to copy: every screen that maps to one kubectl command
 * (describe, YAML, events, logs, exec, port-forward, scale, restart, delete, rollout…) carries a "kubectl" button.
 * Commands that change the cluster pin --context to the cluster Kubemap is connected to, so a pasted command can't
 * hit whatever context the terminal happens to be on. Depends on app.js globals: state, esc, toast (optional).
 */

/* groups kubectl resolves by bare kind; anything else (CRDs, Gateway API…) is written kind.group to stay unambiguous */
const KC_BUILTIN_GROUPS = new Set(['', 'apps', 'batch', 'autoscaling', 'policy', 'networking.k8s.io', 'rbac.authorization.k8s.io',
  'storage.k8s.io', 'scheduling.k8s.io', 'coordination.k8s.io', 'discovery.k8s.io', 'node.k8s.io', 'certificates.k8s.io',
  'admissionregistration.k8s.io', 'apiextensions.k8s.io', 'apiregistration.k8s.io', 'flowcontrol.apiserver.k8s.io',
  'resource.k8s.io', 'events.k8s.io', 'storagemigration.k8s.io', 'internal.apiserver.k8s.io']);
/* kubectl logs / rollout accept these workload kinds as kind/name */
const KC_LOG_KINDS = ['Deployment', 'StatefulSet', 'DaemonSet', 'ReplicaSet', 'Job'];

/* shell-safe word: k8s names are already safe; anything else gets single quotes */
const kq = s => /^[\w.\-/:=@%+,]+$/.test(String(s)) ? String(s) : `'${String(s).replace(/'/g, `'\\''`)}'`;
const kcRes = n => (KC_BUILTIN_GROUPS.has(n.group || '') ? n.kind : `${n.kind}.${n.group}`).toLowerCase();
const kcNs = ns => ns ? ` -n ${kq(ns)}` : '';
const kcCtx = () => { const c = state.graph?.context; return c ? ` --context ${kq(c)}` : ''; };
const kcRef = n => `${kcRes(n)}/${kq(n.name)}`;

/* builders: n = graph node ({kind, group, namespace, name}); w = true for commands that change the cluster */
const kc = {
  get: n => `kubectl get ${kcRef(n)}${kcNs(n.namespace)} -o yaml`,
  describe: n => `kubectl describe ${kcRes(n)} ${kq(n.name)}${kcNs(n.namespace)}`,
  events: n => `kubectl events --for ${kcRef(n)}${kcNs(n.namespace)}`,
  edit: n => `kubectl edit${kcCtx()} ${kcRef(n)}${kcNs(n.namespace)}`,
  history: n => `kubectl rollout history ${kcRef(n)}${kcNs(n.namespace)}`,
  scale: (n, to) => `kubectl scale${kcCtx()} ${kcRef(n)} --replicas=${to}${kcNs(n.namespace)}`,
  restart: n => `kubectl rollout restart${kcCtx()} ${kcRef(n)}${kcNs(n.namespace)}`,
  pause: (n, p) => `kubectl rollout ${p ? 'pause' : 'resume'}${kcCtx()} ${kcRef(n)}${kcNs(n.namespace)}`,
  undo: (n, rev) => `kubectl rollout undo${kcCtx()} ${kcRef(n)} --to-revision=${rev}${kcNs(n.namespace)}`,
  trigger: n => `kubectl create job${kcCtx()} ${kq(n.name)}-manual-$(date +%s) --from=cronjob/${kq(n.name)}${kcNs(n.namespace)}`,
  suspend: (n, s) => `kubectl patch${kcCtx()} cronjob/${kq(n.name)}${kcNs(n.namespace)} -p '{"spec":{"suspend":${s}}}'`,
  delete: (n, o = {}) => `kubectl delete${kcCtx()} ${kcRef(n)}${kcNs(n.namespace)}`
    + ((o.propagation || 'Background') !== 'Background' ? ` --cascade=${o.propagation.toLowerCase()}` : '')
    + (o.force ? ' --grace-period=0 --force' : ''),
  exec: (ns, pod, c) => `kubectl exec${kcCtx()} -it ${kq(pod)}${c ? ` -c ${kq(c)}` : ''}${kcNs(ns)} -- sh -c 'command -v bash >/dev/null && exec bash || exec sh'`,
  portForward: (n, port, local) => `kubectl port-forward${kcCtx()} ${n.kind === 'Pod' ? 'pod' : kcRes(n)}/${kq(n.name)} ${local || ''}:${port || '<cổng>'}${kcNs(n.namespace)}`,
  /* o: {pod, owner (workload node, several pods), container, tail, follow, timestamps, previous} */
  logs: (ns, o) => {
    const target = o.owner && KC_LOG_KINDS.includes(o.owner.kind) ? `${kcRef(o.owner)} --all-pods --prefix` : kq(o.pod);
    return `kubectl logs ${target}${o.container ? ` -c ${kq(o.container)}` : ''}${kcNs(ns)}`
      + (o.previous ? ' --previous' : '') + (o.tail && +o.tail > 0 ? ` --tail=${o.tail}` : '') + (o.timestamps ? ' --timestamps' : '') + (o.follow ? ' -f' : '');
  },
  /* ConfigMap / Secret key: o = {key, oldKey, value (text), base64 (file)}; key null = delete. JSON merge patch, null removes */
  keyPatch: (n, o) => {
    const cm = n.kind === 'ConfigMap', p = {};
    const put = (f, k, v) => { (p[f] ||= {})[k] = v; };
    if (o.oldKey && o.oldKey !== o.key) { put('data', o.oldKey, null); if (cm) put('binaryData', o.oldKey, null); }
    if (o.key == null) { put('data', o.oldKey, null); if (cm) put('binaryData', o.oldKey, null); }
    else if (o.base64 != null) put(cm ? 'binaryData' : 'data', o.key, o.base64);
    else put(cm ? 'data' : 'stringData', o.key, o.value ?? '');
    return `kubectl patch${kcCtx()} ${cm ? 'configmap' : 'secret'}/${kq(n.name)}${kcNs(n.namespace)} --type=merge -p ${kq(JSON.stringify(p))}`;
  },
  /* a whole manifest through a heredoc: mode create | apply | ssa | replace */
  manifest: (yaml, mode, ns, force) => {
    const verb = { create: 'create', apply: 'apply', ssa: 'apply --server-side' + (force ? ' --force-conflicts' : ''), replace: 'replace' }[mode] || 'apply';
    return `kubectl ${verb}${kcCtx()}${kcNs(ns)} -f - <<'EOF'\n${String(yaml).replace(/\n+$/, '')}\nEOF`;
  },
};

/* ---------- UI ---------- */
const KC_ICON = '<svg class="i" viewBox="0 0 24 24"><rect x="3" y="4" width="18" height="16" rx="2"/><path d="M7 9l3 3-3 3M12 15h5"/></svg>';
const kcFns = new Map(), kcFixed = new Map(); let kcSeq = 0;
/* a command given as a function is computed at click time (it depends on inputs: chosen port, propagation, editor text…) */
function kcKey(cmd, fixed = false) {
  if (typeof cmd !== 'function') return `data-kc-text="${esc(cmd)}"`;
  const id = 'k' + (++kcSeq);
  if (fixed) { kcFixed.set(id, cmd); return `data-kc="${id}"`; } // a button built once (drawers, page bars): never dropped
  kcFns.set(id, cmd);
  if (kcFns.size > 300) kcFns.delete(kcFns.keys().next().value);
  return `data-kc="${id}"`;
}
/* small "kubectl" button: copies the command; its tooltip shows it */
function kcButton(cmd, cls = 'tool', tip = true, fixed = false) {
  return `<button type="button" class="${cls} kc-btn" ${kcKey(cmd, fixed)}${tip ? '' : ' data-kc-notip'} title="Sao chép lệnh kubectl tương đương">${KC_ICON}<span>kubectl</span></button>`;
}
/* the command shown in full, with a copy button (dialogs, tab bars) */
function kcLine(cmd, id = '', run = false) {
  const text = typeof cmd === 'function' ? cmd() : cmd;
  // a read command can also run in Kubemap's kubectl console (kconsole.js)
  const runBtn = run && typeof kxOpenWith === 'function' ? `<button type="button" class="kc-copy" data-kc-run="${esc(text)}" title="Chạy trong console kubectl của Kubemap" aria-label="Chạy trong console kubectl"><svg class="i" viewBox="0 0 24 24"><path d="M7 4l12 8-12 8z"/></svg></button>` : '';
  return `<div class="kc-line"${id ? ` id="${id}"` : ''}><span class="kc-p">$</span><code class="kc-cmd">${esc(text)}</code>${runBtn}
    <button type="button" class="kc-copy" ${kcKey(cmd)} title="Sao chép lệnh kubectl" aria-label="Sao chép lệnh kubectl"><svg class="i" viewBox="0 0 24 24"><rect x="8" y="8" width="12" height="12" rx="2"/><path d="M16 8V5a1 1 0 0 0-1-1H5a1 1 0 0 0-1 1v10a1 1 0 0 0 1 1h3"/></svg></button></div>`;
}
/* refresh a kcLine whose command depends on inputs */
function kcUpdate(el, cmd) {
  if (!el) return;
  el.querySelector('.kc-cmd').textContent = cmd;
  const b = el.querySelector('.kc-copy'); b.removeAttribute('data-kc'); b.dataset.kcText = cmd;
}
function kcText(el) { return el.dataset.kcText ?? (kcFns.get(el.dataset.kc) || kcFixed.get(el.dataset.kc))?.() ?? ''; }

async function copyText(text) {
  try { await navigator.clipboard.writeText(text); return true; }
  catch { // http on another host: no Clipboard API, fall back to a hidden textarea
    const ta = Object.assign(document.createElement('textarea'), { value: text });
    ta.style.cssText = 'position:fixed;opacity:0;top:0;left:0';
    document.body.appendChild(ta); ta.select();
    const ok = document.execCommand('copy'); ta.remove(); return ok;
  }
}

/* capture phase: panels re-render on click and some stop propagation */
document.addEventListener('click', async e => {
  const r = e.target.closest('[data-kc-run]');
  if (r) { e.preventDefault(); e.stopPropagation(); kxOpenWith(r.dataset.kcRun); return; }
  const b = e.target.closest('[data-kc],[data-kc-text]');
  if (!b) return;
  e.preventDefault(); e.stopPropagation();
  const ok = await copyText(kcText(b));
  if (typeof toast === 'function') toast(ok ? 'Đã sao chép lệnh kubectl' : 'Không sao chép được', ok ? 'ok' : 'err');
}, true);
/* tooltip: the actual command, computed when the pointer arrives */
document.addEventListener('mouseover', e => {
  const b = e.target.closest('.kc-btn');
  if (!b || 'kcNotip' in b.dataset) return;
  const t = kcText(b);
  b.title = t.split('\n')[0] + (t.includes('\n') ? ' …' : '');
});
