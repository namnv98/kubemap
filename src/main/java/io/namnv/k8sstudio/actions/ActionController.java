package io.namnv.k8sstudio.actions;

import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.*;

import java.util.List;
import java.util.Map;

/** Cluster-changing endpoints. Guarded by {@link WriteGuardFilter}; every call is written to {@link AuditLog}. */
@RestController
@RequestMapping("/api/actions")
public class ActionController {

    private final ActionService actions;
    private final ManifestService manifests;
    private final RolloutService rollouts;
    private final AuditLog audit;
    private final CreateService creates;
    private final PortScanService ports;
    private final SecretService secrets;
    private final SchemaService schemas;
    private final NodeService nodes;

    public ActionController(ActionService actions, ManifestService manifests, RolloutService rollouts, AuditLog audit, CreateService creates,
                            PortScanService ports, SecretService secrets, SchemaService schemas, NodeService nodes) {
        this.nodes = nodes;
        this.schemas = schemas;
        this.secrets = secrets;
        this.creates = creates;
        this.ports = ports;
        this.actions = actions;
        this.manifests = manifests;
        this.rollouts = rollouts;
        this.audit = audit;
    }

    /** ports the pod really listens on (reads /proc/net/* inside a running container: an exec, so it is guarded like one) */
    @PostMapping("/ports")
    public PortScanService.Scan listening(@RequestBody Target t, @RequestParam(defaultValue = "false") boolean debug) {
        return debug ? ports.scanWithDebug(t.namespace(), t.name()) : ports.scan(t.namespace(), t.name());
    }

    public record SecretKey(String namespace, String name, String key) {}
    /** oldKey: the key being renamed (null for a new key); key null: remove oldKey; base64 (a file) wins over value (text) */
    public record SecretSet(String namespace, String name, String oldKey, String key, String value, String base64) {}

    /** one Secret value, decoded (admins only; audited; off with k8s-studio.secrets.reveal=false) */
    @PostMapping("/secret/reveal")
    public SecretService.Revealed revealSecret(@RequestBody SecretKey k) {
        return secrets.reveal(k.namespace(), k.name(), k.key());
    }

    @PostMapping("/secret/set")
    public Map<String, String> setSecret(@RequestBody SecretSet s) {
        return ok(secrets.set(s.namespace(), s.name(), s.oldKey(), s.key(), s.value(), s.base64()));
    }

    @PostMapping("/configmap/set")
    public Map<String, String> setConfigMap(@RequestBody SecretSet s) {
        return ok(secrets.setConfigMap(s.namespace(), s.name(), s.oldKey(), s.key(), s.value(), s.base64()));
    }

    public record CreateRequest(String yaml, String namespace, String mode) {}

    /** create (mode "create") or server-side apply (mode "apply") every object of a multi-document YAML; one result each */
    @PostMapping("/create")
    public List<CreateService.Result> create(@RequestBody CreateRequest r, @RequestParam(defaultValue = "false") boolean dryRun) {
        return creates.apply(r.yaml() == null ? "" : r.yaml(), r.namespace(), r.mode(), dryRun);
    }

    /** an existing object as the YAML of a new one ("Nhân bản") */
    @GetMapping("/clone")
    public ManifestService.Manifest cloneOf(@RequestParam String kind, @RequestParam(required = false) String namespace, @RequestParam String name) {
        return manifests.cloneOf(kind, namespace, name);
    }

    /** a YAML skeleton for a kind the cluster serves (custom resources: spec fields from the CRD schema) */
    @GetMapping("/template")
    public ResponseEntity<CreateService.Template> template(@RequestParam String kind, @RequestParam(required = false) String group,
                                                           @RequestParam(required = false) String namespace) {
        return creates.template(kind, group, namespace).map(ResponseEntity::ok).orElse(ResponseEntity.notFound().build());
    }

    public record DeleteRequest(String kind, String namespace, String name, String propagation, boolean force) {}
    public record RollbackRequest(String kind, String namespace, String name, long revision) {}
    public record PauseRequest(String namespace, String name, boolean paused) {}

    @PostMapping("/delete")
    public Map<String, String> delete(@RequestBody DeleteRequest r) {
        return ok(actions.delete(r.kind(), r.namespace(), r.name(), r.propagation(), r.force()));
    }

    /** read-only: the OpenAPI v3 schema of a kind, for the form editor */
    @GetMapping("/schema")
    public Map<String, Object> schema(@RequestParam String apiVersion, @RequestParam String kind) {
        return schemas.schema(apiVersion, kind);
    }

    /** read-only: one ConfigMap key as a file download */
    @GetMapping("/configmap/key")
    public ResponseEntity<byte[]> configMapKey(@RequestParam String namespace, @RequestParam String name, @RequestParam String key) {
        return ResponseEntity.ok()
                .header("Content-Disposition", org.springframework.http.ContentDisposition.attachment().filename(key, java.nio.charset.StandardCharsets.UTF_8).build().toString())
                .contentType(org.springframework.http.MediaType.APPLICATION_OCTET_STREAM)
                .body(secrets.configMapValue(namespace, name, key));
    }

    /** read-only: the workloads whose pods read this ConfigMap / Secret (to restart them after a change) */
    @GetMapping("/consumers")
    public List<ActionService.WorkloadRef> consumers(@RequestParam String kind, @RequestParam String namespace, @RequestParam String name) {
        return actions.consumers(kind, namespace, name);
    }

    /** read-only: revisions of a Deployment / StatefulSet / DaemonSet */
    @GetMapping("/history")
    public List<RolloutService.Revision> history(@RequestParam String kind, @RequestParam String namespace, @RequestParam String name) {
        return rollouts.history(kind, namespace, name);
    }

    @PostMapping("/rollback")
    public Map<String, String> rollback(@RequestBody RollbackRequest r) {
        return ok(rollouts.rollback(r.kind(), r.namespace(), r.name(), r.revision()));
    }

    @PostMapping("/pause")
    public Map<String, String> pause(@RequestBody PauseRequest r) {
        return ok(rollouts.pause(r.namespace(), r.name(), r.paused()));
    }

    public record ManifestUpdate(String kind, String namespace, String name, String resourceVersion, String yaml,
                                 List<ActionService.WorkloadRef> restart, String mode, boolean force) {}

    /** Live manifest (YAML) — read-only call, allowed even when writes are disabled. Secret values are masked. */
    @GetMapping("/manifest")
    public ManifestService.Manifest manifest(@RequestParam String kind, @RequestParam(required = false) String namespace,
                                             @RequestParam String name, @RequestParam(defaultValue = "false") boolean clean,
                                             @RequestParam(defaultValue = "true") boolean status) {
        return manifests.read(kind, namespace, name, clean, status);
    }

    /** dryRun=true only validates against the API server (nothing is changed). */
    @PutMapping("/manifest")
    public Map<String, String> saveManifest(@RequestBody ManifestUpdate u, @RequestParam(defaultValue = "false") boolean dryRun) {
        String rv = manifests.update(u.kind(), u.namespace(), u.name(), u.resourceVersion(), u.yaml(), dryRun, u.mode(), u.force());
        if (dryRun) return Map.of("message", "Hợp lệ", "resourceVersion", rv);
        StringBuilder msg = new StringBuilder("Đã lưu " + u.kind() + " " + u.name());
        if (u.restart() != null) for (var w : u.restart()) {
            actions.restart(w.kind(), u.namespace(), w.name());
            msg.append("; đã restart ").append(w.kind()).append(' ').append(w.name());
        }
        return Map.of("message", msg.toString(), "resourceVersion", rv);
    }

    public record Target(String kind, String namespace, String name) {}
    public record ScaleRequest(String kind, String namespace, String name, int replicas) {}
    public record SuspendRequest(String namespace, String name, boolean suspend) {}
    public record ConfigMapUpdate(String namespace, String name, String resourceVersion, Map<String, String> data,
                                  List<ActionService.WorkloadRef> restart) {}

    @PostMapping("/scale")
    public Map<String, String> scale(@RequestBody ScaleRequest r) {
        return ok(actions.scale(r.kind(), r.namespace(), r.name(), r.replicas()));
    }

    @PostMapping("/restart")
    public Map<String, String> restart(@RequestBody Target t) {
        return ok(actions.restart(t.kind(), t.namespace(), t.name()));
    }

    @PostMapping("/delete-pod")
    public Map<String, String> deletePod(@RequestBody Target t) {
        return ok(actions.deletePod(t.namespace(), t.name()));
    }

    @PostMapping("/cronjob/suspend")
    public Map<String, String> suspend(@RequestBody SuspendRequest r) {
        return ok(actions.suspendCronJob(r.namespace(), r.name(), r.suspend()));
    }

    @PostMapping("/cronjob/trigger")
    public Map<String, String> trigger(@RequestBody Target t) {
        return ok(actions.triggerCronJob(t.namespace(), t.name()));
    }

    @GetMapping("/configmap")
    public Map<String, Object> readConfigMap(@RequestParam String namespace, @RequestParam String name) {
        return actions.readConfigMap(namespace, name);
    }

    @PutMapping("/configmap")
    public Map<String, String> updateConfigMap(@RequestBody ConfigMapUpdate u) {
        return ok(actions.updateConfigMap(u.namespace(), u.name(), u.resourceVersion(), u.data(), u.restart()));
    }

    // ------------------------------------------------------------------ nodes

    public record CordonRequest(String name, boolean cordon) {}
    /** name: one node; names: several, drained one after another */
    public record DrainRequest(String name, List<String> names, boolean deleteEmptyDirData, boolean force, Integer gracePeriodSeconds,
                               Integer timeoutSeconds, Integer skipWaitForDeleteTimeoutSeconds) {}
    public record NodeRef(String name) {}
    public record TaintsRequest(String name, List<NodeService.TaintSpec> add, List<NodeService.TaintSpec> remove) {}
    public record LabelsRequest(String name, Map<String, String> set, List<String> remove) {}

    @PostMapping("/node/cordon")
    public Map<String, String> cordon(@RequestBody CordonRequest r) {
        return ok(nodes.cordon(r.name(), r.cordon()));
    }

    /** read-only: what a drain would do with each pod on the node (evicted, skipped, needs force / emptyDir) */
    @GetMapping("/node/drain/preview")
    public NodeService.Preview drainPreview(@RequestParam String name) {
        return nodes.preview(name);
    }

    /** starts a drain in the background (several nodes: one after another); poll GET /node/drain(s) for the progress */
    @PostMapping("/node/drain")
    public List<Map<String, Object>> drain(@RequestBody DrainRequest r) {
        var o = new NodeService.DrainOptions(r.deleteEmptyDirData(), r.force(), r.gracePeriodSeconds(), r.timeoutSeconds(), r.skipWaitForDeleteTimeoutSeconds());
        return nodes.startDrains(r.names() != null && !r.names().isEmpty() ? r.names() : r.name() == null ? List.of() : List.of(r.name()), o);
    }

    /** read-only: every node with its pod count (DaemonSet / static pods left out) and drain state */
    @GetMapping("/node/list")
    public List<NodeService.NodeSummary> nodeList() {
        return nodes.summaries();
    }

    /** read-only: the running drains and the last drain of each node, of the connected cluster */
    @GetMapping("/node/drains")
    public List<Map<String, Object>> drains() {
        return nodes.drainList();
    }

    @GetMapping("/node/drain")
    public Map<String, Object> drainStatus(@RequestParam String name) {
        return nodes.drainStatus(name);
    }

    @PostMapping("/node/drain/cancel")
    public Map<String, String> cancelDrain(@RequestBody NodeRef r) {
        return ok(nodes.cancelDrain(r.name()));
    }

    @PostMapping("/node/taints")
    public Map<String, String> taints(@RequestBody TaintsRequest r) {
        return ok(nodes.taints(r.name(), r.add(), r.remove()));
    }

    @PostMapping("/node/labels")
    public Map<String, String> labels(@RequestBody LabelsRequest r) {
        return ok(nodes.labels(r.name(), r.set(), r.remove()));
    }

    @GetMapping("/audit")
    public Map<String, Object> audit() {
        return Map.of("file", audit.file().toString(), "entries", audit.recent());
    }

    @ExceptionHandler(ActionService.ActionException.class)
    public ResponseEntity<Map<String, String>> failed(ActionService.ActionException e) {
        // a 401 from the Kubernetes API (expired kubeconfig token…) is not the Kubemap session: the UI would log out on it
        return ResponseEntity.status(e.status == 401 ? 502 : e.status).body(Map.of("error", String.valueOf(e.getMessage())));
    }

    private static Map<String, String> ok(String message) {
        return Map.of("message", message);
    }
}
