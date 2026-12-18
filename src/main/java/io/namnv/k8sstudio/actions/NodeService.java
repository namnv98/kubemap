package io.namnv.k8sstudio.actions;

import com.fasterxml.jackson.databind.ObjectMapper;
import io.fabric8.kubernetes.api.model.LabelSelector;
import io.fabric8.kubernetes.api.model.Node;
import io.fabric8.kubernetes.api.model.Pod;
import io.fabric8.kubernetes.api.model.Taint;
import io.fabric8.kubernetes.api.model.policy.v1.EvictionBuilder;
import io.fabric8.kubernetes.api.model.policy.v1.PodDisruptionBudget;
import io.fabric8.kubernetes.client.KubernetesClient;
import io.fabric8.kubernetes.client.KubernetesClientException;
import io.fabric8.kubernetes.client.dsl.base.PatchContext;
import io.fabric8.kubernetes.client.dsl.base.PatchType;
import io.namnv.k8sstudio.actions.ActionService.ActionException;
import io.namnv.k8sstudio.graph.ClusterCache;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.stereotype.Service;

import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.StandardCopyOption;

import java.time.Duration;
import java.time.Instant;
import java.util.*;
import java.util.concurrent.ConcurrentHashMap;
import java.util.regex.Pattern;

/**
 * Node administration: cordon / uncordon, drain (like {@code kubectl drain}: cordon, then evict every pod through the
 * Eviction API so PodDisruptionBudgets are honoured; several nodes one after another), taints and labels. A drain runs in
 * the background, one per node; the UI polls its progress, and the last drain of each node is kept in a file. Every change is audited through {@link ActionService#run}.
 */
@Service
public class NodeService {

    private static final ObjectMapper JSON = new ObjectMapper();
    private static final Set<String> EFFECTS = Set.of("NoSchedule", "PreferNoSchedule", "NoExecute");
    /** qualified name: optional DNS-subdomain prefix + "/" + name (63 chars, alphanumerics, '-', '_', '.') */
    private static final Pattern NAME = Pattern.compile("([a-z0-9]([-a-z0-9]*[a-z0-9])?(\\.[a-z0-9]([-a-z0-9]*[a-z0-9])?)*/)?[A-Za-z0-9]([-A-Za-z0-9_.]{0,61}[A-Za-z0-9])?");
    private static final Pattern VALUE = Pattern.compile("([A-Za-z0-9]([-A-Za-z0-9_.]{0,61}[A-Za-z0-9])?)?");
    private static final Duration RETRY = Duration.ofSeconds(5);

    private final KubernetesClient client;
    private final ClusterCache cache;
    private final ActionService actions;
    private final AuditLog audit;
    private static final int HISTORY_MAX = 200;
    private static final Logger log = LoggerFactory.getLogger(NodeService.class);
    /** context + node -> a drain running or waiting its turn */
    private final Map<String, Drain> drains = new ConcurrentHashMap<>();
    /** context + node -> the last finished drain (a view), kept in historyFile */
    private final Map<String, Map<String, Object>> history = new ConcurrentHashMap<>();
    private final Path historyFile;

    public NodeService(KubernetesClient client, ClusterCache cache, ActionService actions, AuditLog audit,
                       @Value("${k8s-studio.drain-history-file:${user.home}/.k8s-studio/drains.json}") String historyFile) {
        this.client = client;
        this.cache = cache;
        this.actions = actions;
        this.audit = audit;
        this.historyFile = Path.of(historyFile);
        load();
    }

    // ------------------------------------------------------------------ cordon

    public String cordon(String name, boolean cordon) {
        return actions.run(cordon ? "cordon" : "uncordon", "Node " + name, null, () -> {
            setUnschedulable(name, cordon);
            return (cordon ? "Đã cordon node " : "Đã uncordon node ") + name + (cordon ? " (không nhận pod mới)" : " (nhận pod lại)");
        });
    }

    private void setUnschedulable(String name, boolean on) {
        node(name).patch(PatchContext.of(PatchType.STRATEGIC_MERGE), "{\"spec\":{\"unschedulable\":" + (on ? "true" : "null") + "}}");
    }

    private io.fabric8.kubernetes.client.dsl.Resource<Node> node(String name) {
        var r = client.nodes().withName(name);
        if (r.get() == null) throw new ActionException(404, "Node " + name + " không tồn tại");
        return r;
    }

    // ------------------------------------------------------------------ nodes to pick from

    public record NodeSummary(String name, String roles, boolean ready, boolean cordoned, long pods, String drain) {}

    /** every node, workers first: for picking the nodes of a multi-node drain */
    public List<NodeSummary> summaries() {
        Map<String, Long> pods = new HashMap<>();
        for (Pod p : cache.listOf(Pod.class, null))
            if (p.getSpec() != null && p.getSpec().getNodeName() != null && !isDaemonOrMirror(p)) pods.merge(p.getSpec().getNodeName(), 1L, Long::sum);
        String ctx = cache.context();
        List<NodeSummary> out = new ArrayList<>();
        for (Node n : cache.listOf(Node.class, null)) {
            String name = n.getMetadata().getName();
            String roles = nz(n.getMetadata().getLabels()).keySet().stream().filter(k -> k.startsWith("node-role.kubernetes.io/"))
                    .map(k -> k.substring(24)).sorted().reduce((a, b) -> a + "," + b).orElse("worker");
            boolean ready = n.getStatus() != null && nz(n.getStatus().getConditions()).stream()
                    .anyMatch(c -> "Ready".equals(c.getType()) && "True".equals(c.getStatus()));
            Drain d = drains.get(key(ctx, name));
            out.add(new NodeSummary(name, roles, ready, Boolean.TRUE.equals(n.getSpec().getUnschedulable()), pods.getOrDefault(name, 0L),
                    d == null ? null : d.status));
        }
        out.sort(Comparator.comparing((NodeSummary x) -> x.roles().matches(".*(control-plane|master).*")).thenComparing(NodeSummary::name));
        return out;
    }

    private static boolean isDaemonOrMirror(Pod p) {
        return nz(p.getMetadata().getAnnotations()).containsKey("kubernetes.io/config.mirror")
                || nz(p.getMetadata().getOwnerReferences()).stream().anyMatch(o -> Boolean.TRUE.equals(o.getController()) && "DaemonSet".equals(o.getKind()));
    }

    // ------------------------------------------------------------------ drain: what would happen

    /**
     * category: evict (evicted normally), emptydir (evicted; its emptyDir data is lost), unmanaged (no controller recreates
     * it: needs force), terminating (already being deleted: only waited for), done (Succeeded / Failed), daemonset / mirror
     * (left alone, as kubectl drain does). emptyDir: uses an emptyDir volume, so it needs deleteEmptyDirData (also when
     * unmanaged, as kubectl asks for both flags). terminatingFor: seconds since its deletion started.
     */
    public record PodPlan(String namespace, String name, String uid, String owner, String category, String pdb, boolean emptyDir,
                          Long terminatingFor) {}
    public record PdbInfo(String namespace, String name, int disruptionsAllowed) {}
    public record Preview(String node, boolean cordoned, List<PodPlan> pods, List<PdbInfo> pdbs) {}

    public Preview preview(String name) {
        Node n = node(name).get();
        List<PdbInfo> pdbUsed = new ArrayList<>();
        List<PodPlan> out = new ArrayList<>();
        for (Pod p : podsOn(name)) {
            PodPlan plan = plan(p);
            out.add(plan);
            if (plan.pdb() != null) {
                PdbInfo pi = pdbFor(p);
                if (pi != null && pdbUsed.stream().noneMatch(x -> x.namespace().equals(pi.namespace()) && x.name().equals(pi.name()))) pdbUsed.add(pi);
            }
        }
        out.sort(Comparator.comparing(PodPlan::category).thenComparing(PodPlan::namespace).thenComparing(PodPlan::name));
        return new Preview(name, Boolean.TRUE.equals(n.getSpec().getUnschedulable()), out, pdbUsed);
    }

    private List<Pod> podsOn(String node) {
        return cache.listOf(Pod.class, null).stream().filter(p -> p.getSpec() != null && node.equals(p.getSpec().getNodeName())).toList();
    }

    private PodPlan plan(Pod p) {
        var md = p.getMetadata();
        var ctrl = nz(md.getOwnerReferences()).stream().filter(o -> Boolean.TRUE.equals(o.getController())).findFirst();
        String owner = ctrl.map(o -> o.getKind() + "/" + o.getName()).orElse(null);
        String phase = p.getStatus() == null ? "" : String.valueOf(p.getStatus().getPhase());
        boolean emptyDir = nz(p.getSpec().getVolumes()).stream().anyMatch(v -> v.getEmptyDir() != null);
        Long terminating = terminatingFor(p);
        String cat;
        if (nz(md.getAnnotations()).containsKey("kubernetes.io/config.mirror")) cat = "mirror";
        else if (ctrl.isPresent() && "DaemonSet".equals(ctrl.get().getKind())) cat = "daemonset";
        else if ("Succeeded".equals(phase) || "Failed".equals(phase)) cat = "done";
        else if (terminating != null) cat = "terminating";
        else if (ctrl.isEmpty()) cat = "unmanaged";
        else if (emptyDir) cat = "emptydir";
        else cat = "evict";
        boolean moved = cat.equals("evict") || cat.equals("emptydir") || cat.equals("unmanaged");
        PdbInfo pdb = moved ? pdbFor(p) : null;
        return new PodPlan(md.getNamespace(), md.getName(), md.getUid(), owner, cat, pdb == null ? null : pdb.name(), moved && emptyDir, terminating);
    }

    private static Long terminatingFor(Pod p) {
        String ts = p.getMetadata().getDeletionTimestamp();
        if (ts == null) return null;
        try { return Math.max(0, Duration.between(Instant.parse(ts), Instant.now()).toSeconds()); }
        catch (RuntimeException e) { return 0L; }
    }

    private PdbInfo pdbFor(Pod p) {
        var labels = nz(p.getMetadata().getLabels());
        for (PodDisruptionBudget b : cache.listOf(PodDisruptionBudget.class, p.getMetadata().getNamespace()))
            if (matches(b.getSpec() == null ? null : b.getSpec().getSelector(), labels))
                return new PdbInfo(b.getMetadata().getNamespace(), b.getMetadata().getName(),
                        b.getStatus() == null || b.getStatus().getDisruptionsAllowed() == null ? 0 : b.getStatus().getDisruptionsAllowed());
        return null;
    }

    /** a label selector against labels; an empty selector of a policy/v1 PDB matches every pod of its namespace */
    private static boolean matches(LabelSelector s, Map<String, String> labels) {
        if (s == null) return false;
        for (var e : nz(s.getMatchLabels()).entrySet()) if (!e.getValue().equals(labels.get(e.getKey()))) return false;
        for (var r : nz(s.getMatchExpressions())) {
            String v = labels.get(r.getKey());
            List<String> vals = nz(r.getValues());
            boolean ok = switch (r.getOperator()) {
                case "In" -> v != null && vals.contains(v);
                case "NotIn" -> v == null || !vals.contains(v);
                case "Exists" -> labels.containsKey(r.getKey());
                case "DoesNotExist" -> !labels.containsKey(r.getKey());
                default -> false;
            };
            if (!ok) return false;
        }
        return true;
    }

    // ------------------------------------------------------------------ drain: running it

    /** skipWaitForDeleteTimeoutSeconds: like kubectl's --skip-wait-for-delete-timeout, a pod whose deletion started longer
     *  ago than this is not waited for (a pod stuck in Terminating on a dead node); null or 0 = always wait */
    public record DrainOptions(boolean deleteEmptyDirData, boolean force, Integer gracePeriodSeconds, Integer timeoutSeconds,
                               Integer skipWaitForDeleteTimeoutSeconds) {
        String describe() {
            return "deleteEmptyDirData=" + deleteEmptyDirData + ", force=" + force
                    + (gracePeriodSeconds != null ? ", grace=" + gracePeriodSeconds + "s" : "") + ", timeout=" + timeout(this).toSeconds() + "s"
                    + (skipWait(this) > 0 ? ", skipWaitForDelete=" + skipWait(this) + "s" : "");
        }
    }

    /** one pod's progress: pending → evicting → (blocked: a PDB says not now, retried) → evicted → gone; or skipped / failed */
    static final class PodState {
        final String namespace, name, uid, category;
        volatile String status = "pending", message;
        PodState(PodPlan p) { namespace = p.namespace(); name = p.name(); uid = p.uid(); category = p.category(); }
        Map<String, Object> view() {
            Map<String, Object> m = new LinkedHashMap<>();
            m.put("namespace", namespace); m.put("name", name); m.put("category", category); m.put("status", status);
            if (message != null) m.put("message", message);
            return m;
        }
    }

    static final class Drain {
        final String node, context;
        final DrainOptions opts;
        final List<PodState> pods = new ArrayList<>();
        volatile Instant started, finished;
        volatile String batch; // the nodes drained one after another with this one, when there are several
        volatile String status = "queued", message = "Đang chờ tới lượt"; // queued | running | done | error | cancelled
        volatile boolean cancel;
        Drain(String node, String context, DrainOptions opts) { this.node = node; this.context = context; this.opts = opts; }

        Map<String, Object> view() {
            Map<String, Object> m = new LinkedHashMap<>();
            m.put("node", node); m.put("context", context); m.put("status", status); m.put("message", message);
            m.put("started", started == null ? null : started.toString()); m.put("finished", finished == null ? null : finished.toString());
            if (batch != null) m.put("batch", batch);
            m.put("pods", pods.stream().map(PodState::view).toList());
            return m;
        }
        boolean active() { return "running".equals(status) || "queued".equals(status); }
    }

    private static String key(String context, String node) { return context + "\u0000" + node; }

    public Map<String, Object> drainStatus(String node) {
        String k = key(cache.context(), node);
        Drain d = drains.get(k);
        if (d != null) return d.view();
        Map<String, Object> h = history.get(k);
        return h != null ? h : Map.of("node", node, "status", "none");
    }

    /** every drain of the connected cluster (running ones and the last one of each node), newest first */
    public List<Map<String, Object>> drainList() {
        String ctx = cache.context();
        Map<String, Map<String, Object>> out = new LinkedHashMap<>();
        history.forEach((k, v) -> { if (Objects.equals(v.get("context"), ctx)) out.put(k, v); });
        drains.forEach((k, d) -> { if (Objects.equals(d.context, ctx)) out.put(k, d.view()); });
        return out.values().stream().sorted(Comparator.comparing((Map<String, Object> m) -> String.valueOf(m.get("started"))).reversed()).toList();
    }

    /**
     * Drains the nodes one after another (each must be empty before the next starts, so the cluster never loses more than
     * one node's capacity at once). Every node is checked first: nothing starts when one of them needs force /
     * deleteEmptyDirData that was not given. A failed or stopped drain stops the ones still waiting.
     */
    public List<Map<String, Object>> startDrains(List<String> names, DrainOptions o) {
        if (names == null || names.isEmpty()) throw new ActionException(400, "Chưa chọn node nào");
        List<String> list = names.stream().distinct().toList();
        String ctx = cache.context();
        List<String> refused = new ArrayList<>();
        Map<String, Preview> previews = new LinkedHashMap<>();
        for (String name : list) {
            Drain old = drains.get(key(ctx, name));
            if (old != null && old.active()) throw new ActionException(409, "Node " + name + " đang được drain");
            Preview pv = preview(name);
            previews.put(name, pv);
            long unmanaged = pv.pods().stream().filter(p -> p.category().equals("unmanaged")).count();
            long emptyDir = pv.pods().stream().filter(PodPlan::emptyDir).count();
            String prefix = list.size() > 1 ? name + ": " : "";
            if (unmanaged > 0 && !o.force()) refused.add(prefix + unmanaged + " pod không có controller (cần chọn force: các pod này sẽ mất hẳn)");
            if (emptyDir > 0 && !o.deleteEmptyDirData()) refused.add(prefix + emptyDir + " pod dùng emptyDir (cần chọn xoá dữ liệu emptyDir)");
        }
        String target = "Node " + String.join(", ", list);
        if (!refused.isEmpty()) {
            ActionException e = new ActionException(400, "Không drain được: " + String.join("; ", refused));
            audit.record(ctx, "drain", target, o.describe(), e);
            throw e;
        }
        List<Drain> batch = new ArrayList<>();
        for (String name : list) {
            Drain d = new Drain(name, ctx, o);
            if (list.size() > 1) d.batch = String.join(",", list);
            drains.put(key(ctx, name), d);
            batch.add(d);
        }
        fill(batch.getFirst(), previews.get(list.getFirst()));
        batch.getFirst().status = "running";
        batch.getFirst().message = "Đang cordon node";
        save();
        Thread.ofVirtual().name("drain-" + list.getFirst()).start(() -> {
            boolean stop = false;
            for (int i = 0; i < batch.size(); i++) {
                Drain d = batch.get(i);
                if (stop || d.cancel) {
                    d.status = "cancelled";
                    d.message = d.cancel ? "Đã dừng trước khi tới lượt" : "Không chạy: drain node trước không xong";
                    d.finished = Instant.now();
                    retire(d);
                    continue;
                }
                if (i > 0) {
                    try { fill(d, preview(d.node)); } // the pods as they are now: the earlier drains moved some here
                    catch (ActionException e) { d.status = "error"; d.message = e.getMessage(); d.finished = Instant.now(); retire(d); stop = true; continue; }
                    d.status = "running";
                    d.message = "Đang cordon node";
                    save();
                }
                runDrain(d);
                stop = !"done".equals(d.status);
            }
        });
        return batch.stream().map(Drain::view).toList();
    }

    private void fill(Drain d, Preview pv) {
        d.started = Instant.now();
        int skipWait = skipWait(d.opts);
        for (PodPlan p : pv.pods()) {
            PodState s = new PodState(p);
            switch (p.category()) {
                case "daemonset" -> { s.status = "skipped"; s.message = "DaemonSet: bỏ qua (--ignore-daemonsets)"; }
                case "mirror" -> { s.status = "skipped"; s.message = "static pod: kubelet quản lý"; }
                case "terminating" -> {
                    if (skipWait > 0 && p.terminatingFor() != null && p.terminatingFor() > skipWait) {
                        s.status = "skipped"; s.message = "Terminating đã " + p.terminatingFor() + "s: không chờ";
                    } else { s.status = "evicted"; s.message = "đang bị xoá từ trước"; }
                }
                default -> { }
            }
            d.pods.add(s);
        }
    }

    public String cancelDrain(String name) {
        Drain d = drains.get(key(cache.context(), name));
        if (d == null || !d.active()) throw new ActionException(404, "Node " + name + " không có drain nào đang chạy");
        d.cancel = true;
        // the nodes waiting after it in the same batch are stopped as well
        if (d.batch != null) drains.values().forEach(x -> { if (d.batch.equals(x.batch) && "queued".equals(x.status)) x.cancel = true; });
        return "Đã yêu cầu dừng drain node " + name + " (node vẫn đang cordon)";
    }

    private static Duration timeout(DrainOptions o) {
        int s = o.timeoutSeconds() == null || o.timeoutSeconds() <= 0 ? 300 : Math.min(o.timeoutSeconds(), 3600);
        return Duration.ofSeconds(s);
    }

    private static int skipWait(DrainOptions o) {
        return o.skipWaitForDeleteTimeoutSeconds() == null ? 0 : Math.max(0, Math.min(o.skipWaitForDeleteTimeoutSeconds(), 86400));
    }

    private void runDrain(Drain d) {
        String detail = d.opts.describe();
        try {
            setUnschedulable(d.node, true);
            Instant deadline = Instant.now().plus(timeout(d.opts));
            List<PodState> todo = d.pods.stream().filter(p -> !"skipped".equals(p.status)).toList();
            while (true) {
                if (!Objects.equals(d.context, cache.context())) { finish(d, "error", "Đã đổi cluster: drain dừng lại.", detail); return; }
                if (d.cancel) { finish(d, "cancelled", "Đã dừng drain. Node vẫn cordon; pod đã bị dời không quay lại.", detail); return; }
                int left = 0;
                for (PodState p : todo) {
                    switch (p.status) {
                        case "pending", "blocked" -> { evict(d, p); left++; }
                        case "evicted" -> { if (!settled(d, p)) left++; }
                        default -> { }
                    }
                }
                long gone = todo.stream().filter(p -> "gone".equals(p.status) || "skipped".equals(p.status)).count();
                if (left == 0) break;
                d.message = "Đang dời pod: " + gone + "/" + todo.size() + " đã rời node";
                if (Instant.now().isAfter(deadline)) {
                    long blocked = todo.stream().filter(p -> "blocked".equals(p.status)).count();
                    long stuck = todo.stream().filter(p -> "evicted".equals(p.status)).count();
                    finish(d, "error", "Hết thời gian chờ (" + timeout(d.opts).toSeconds() + "s): còn " + left + " pod"
                            + (blocked > 0 ? ", " + blocked + " bị PodDisruptionBudget chặn" : "")
                            + (stuck > 0 ? ", " + stuck + " chưa dừng hẳn (kẹt Terminating?)" : "") + ". Node vẫn cordon.", detail);
                    return;
                }
                Thread.sleep(todo.stream().anyMatch(p -> "blocked".equals(p.status)) ? RETRY.toMillis() : 1000);
            }
            long failed = todo.stream().filter(p -> "failed".equals(p.status)).count();
            long skipped = todo.stream().filter(p -> "skipped".equals(p.status)).count();
            if (failed > 0) finish(d, "error", failed + " pod không dời được. Node vẫn cordon.", detail);
            else finish(d, "done", "Đã drain node " + d.node + ": " + (todo.size() - skipped) + " pod đã rời node"
                    + (skipped > 0 ? ", " + skipped + " pod kẹt Terminating không chờ" : ""), detail);
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
            finish(d, "error", "Bị ngắt", detail);
        } catch (Exception e) {
            finish(d, "error", e instanceof KubernetesClientException k && k.getStatus() != null && k.getStatus().getMessage() != null
                    ? k.getStatus().getMessage() : String.valueOf(e.getMessage()), detail);
        }
    }

    private void evict(Drain d, PodState p) {
        try {
            var pod = client.pods().inNamespace(p.namespace).withName(p.name);
            Pod live = pod.get();
            if (live == null || !Objects.equals(live.getMetadata().getUid(), p.uid)) { p.status = "gone"; return; }
            p.status = "evicting";
            var ev = new EvictionBuilder().withNewMetadata().withName(p.name).withNamespace(p.namespace).endMetadata();
            if (d.opts.gracePeriodSeconds() != null && d.opts.gracePeriodSeconds() >= 0)
                ev.withDeleteOptions(new io.fabric8.kubernetes.api.model.DeleteOptionsBuilder().withGracePeriodSeconds(d.opts.gracePeriodSeconds().longValue()).build());
            if (pod.evict(ev.build())) { p.status = "evicted"; p.message = null; }
            else { p.status = "blocked"; p.message = "PodDisruptionBudget chưa cho phép: thử lại sau " + RETRY.toSeconds() + "s"; }
        } catch (KubernetesClientException e) {
            if (e.getCode() == 404) { p.status = "gone"; return; }
            p.status = "failed";
            p.message = e.getStatus() != null && e.getStatus().getMessage() != null ? e.getStatus().getMessage() : e.getMessage();
        }
    }

    /** an evicted pod is settled once it is gone, or once it has been Terminating longer than skipWaitForDeleteTimeout */
    private boolean settled(Drain d, PodState p) {
        Pod live = client.pods().inNamespace(p.namespace).withName(p.name).get();
        if (live == null || !Objects.equals(live.getMetadata().getUid(), p.uid)) { p.status = "gone"; p.message = null; return true; }
        Long t = terminatingFor(live);
        int skip = skipWait(d.opts);
        if (skip > 0 && t != null && t > skip) { p.status = "skipped"; p.message = "Terminating đã " + t + "s: không chờ"; return true; }
        return false;
    }

    private void finish(Drain d, String status, String message, String detail) {
        d.message = message;
        d.finished = Instant.now();
        d.status = status;
        audit.record(d.context, "drain", "Node " + d.node, detail + " → " + status,
                "done".equals(status) ? null : new ActionException(500, message));
        retire(d);
    }

    // ------------------------------------------------------------------ drain history (survives a restart)

    /** a finished drain moves to the history, which is what the file keeps */
    private void retire(Drain d) {
        String k = key(d.context, d.node);
        history.put(k, d.view());
        drains.remove(k, d);
        save();
    }

    private synchronized void save() {
        Map<String, Map<String, Object>> all = new LinkedHashMap<>(history);
        drains.forEach((k, d) -> all.put(k, d.view()));
        List<Map<String, Object>> list = all.values().stream()
                .sorted(Comparator.comparing((Map<String, Object> m) -> String.valueOf(m.get("started"))).reversed()).limit(HISTORY_MAX).toList();
        try {
            Files.createDirectories(historyFile.toAbsolutePath().getParent());
            Path tmp = historyFile.resolveSibling(historyFile.getFileName() + ".tmp");
            JSON.writeValue(tmp.toFile(), list);
            Files.move(tmp, historyFile, StandardCopyOption.REPLACE_EXISTING, StandardCopyOption.ATOMIC_MOVE);
        } catch (IOException e) {
            log.warn("cannot write drain history {}: {}", historyFile, e.getMessage());
        }
    }

    /** drains still running when Kubemap stopped are recorded as interrupted: their nodes stay cordoned */
    @SuppressWarnings("unchecked")
    private void load() {
        if (!Files.isRegularFile(historyFile)) return;
        try {
            List<Map<String, Object>> list = JSON.readValue(historyFile.toFile(), List.class);
            for (Map<String, Object> m : list) {
                Map<String, Object> v = new LinkedHashMap<>(m);
                if ("running".equals(v.get("status")) || "queued".equals(v.get("status"))) {
                    v.put("status", "error");
                    v.put("message", "Kubemap dừng khi đang drain; node có thể vẫn cordon. Bấm Drain để chạy lại.");
                }
                history.put(key(String.valueOf(v.get("context")), String.valueOf(v.get("node"))), v);
            }
        } catch (IOException | RuntimeException e) {
            log.warn("cannot read drain history {}: {}", historyFile, e.getMessage());
        }
    }

    // ------------------------------------------------------------------ taints

    public record TaintSpec(String key, String value, String effect) {}

    /**
     * Adds / replaces (same key + effect) and removes taints. The patch tests the taints read first (JSON patch "test"),
     * so a taint the node controller added in the meantime is not dropped: that is a 409 and the user retries.
     */
    public String taints(String name, List<TaintSpec> add, List<TaintSpec> remove) {
        List<TaintSpec> adds = add == null ? List.of() : add, removes = remove == null ? List.of() : remove;
        for (TaintSpec t : adds) {
            if (t.key() == null || !NAME.matcher(t.key()).matches()) throw new ActionException(400, "Key taint không hợp lệ: " + t.key());
            if (t.value() != null && !VALUE.matcher(t.value()).matches()) throw new ActionException(400, "Giá trị taint không hợp lệ: " + t.value());
            if (!EFFECTS.contains(t.effect())) throw new ActionException(400, "Effect phải là NoSchedule, PreferNoSchedule hoặc NoExecute");
        }
        String detail = describe(adds, removes);
        return actions.run("taint", "Node " + name, detail, () -> {
            Node n = node(name).get();
            List<Taint> old = nz(n.getSpec().getTaints());
            List<Taint> next = new ArrayList<>();
            for (Taint t : old) {
                boolean drop = removes.stream().anyMatch(r -> r.key().equals(t.getKey()) && (r.effect() == null || r.effect().isEmpty() || r.effect().equals(t.getEffect())))
                        || adds.stream().anyMatch(a -> a.key().equals(t.getKey()) && a.effect().equals(t.getEffect()));
                if (!drop) next.add(t);
            }
            for (TaintSpec a : adds) {
                Taint t = new Taint();
                t.setKey(a.key());
                t.setValue(a.value() == null || a.value().isEmpty() ? null : a.value());
                t.setEffect(a.effect());
                next.add(t);
            }
            List<Map<String, Object>> ops = new ArrayList<>();
            if (n.getSpec().getTaints() != null) ops.add(Map.of("op", "test", "path", "/spec/taints", "value", old));
            if (next.isEmpty()) { if (n.getSpec().getTaints() != null) ops.add(Map.of("op", "remove", "path", "/spec/taints")); }
            else ops.add(Map.of("op", n.getSpec().getTaints() != null ? "replace" : "add", "path", "/spec/taints", "value", next));
            try {
                client.nodes().withName(name).patch(PatchContext.of(PatchType.JSON), JSON.writeValueAsString(ops));
            } catch (KubernetesClientException e) {
                if (e.getCode() >= 400 && e.getCode() != 403 && String.valueOf(e.getMessage()).toLowerCase().contains("test"))
                    throw new ActionException(409, "Taints của node vừa bị thay đổi bởi người/tiến trình khác. Mở lại để lấy bản mới nhất.");
                throw e;
            }
            return "Đã cập nhật taints của node " + name + ": " + detail;
        });
    }

    private static String describe(List<TaintSpec> adds, List<TaintSpec> removes) {
        List<String> parts = new ArrayList<>();
        adds.forEach(t -> parts.add("+" + t.key() + (t.value() == null || t.value().isEmpty() ? "" : "=" + t.value()) + ":" + t.effect()));
        removes.forEach(t -> parts.add("-" + t.key() + (t.effect() == null || t.effect().isEmpty() ? "" : ":" + t.effect())));
        return parts.isEmpty() ? "không đổi" : String.join(" ", parts);
    }

    // ------------------------------------------------------------------ labels

    /** set: key → value (added or changed); remove: keys. A JSON merge patch only touches those keys. */
    public String labels(String name, Map<String, String> set, List<String> remove) {
        Map<String, String> sets = set == null ? Map.of() : set;
        List<String> removes = remove == null ? List.of() : remove;
        Map<String, Object> patch = new LinkedHashMap<>();
        for (var e : sets.entrySet()) {
            if (!NAME.matcher(e.getKey()).matches()) throw new ActionException(400, "Key label không hợp lệ: " + e.getKey());
            String v = e.getValue() == null ? "" : e.getValue();
            if (!VALUE.matcher(v).matches()) throw new ActionException(400, "Giá trị label không hợp lệ: " + v);
            patch.put(e.getKey(), v);
        }
        for (String k : removes) patch.put(k, null);
        if (patch.isEmpty()) throw new ActionException(400, "Không có thay đổi nào");
        List<String> parts = new ArrayList<>();
        sets.forEach((k, v) -> parts.add(k + "=" + v));
        removes.forEach(k -> parts.add(k + "-"));
        String detail = String.join(" ", parts);
        return actions.run("label", "Node " + name, detail, () -> {
            Map<String, Object> body = new HashMap<>();
            body.put("metadata", Map.of("labels", patch));
            node(name).patch(PatchContext.of(PatchType.JSON_MERGE), JSON.writeValueAsString(body));
            return "Đã cập nhật labels của node " + name + ": " + detail;
        });
    }

    private static <T> List<T> nz(List<T> l) { return l == null ? List.of() : l; }
    private static <K, V> Map<K, V> nz(Map<K, V> m) { return m == null ? Map.of() : m; }
}
