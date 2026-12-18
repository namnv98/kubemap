package io.namnv.k8sstudio.kubectl;

import io.namnv.k8sstudio.actions.AuditLog;
import io.namnv.k8sstudio.actions.WriteGuardFilter;
import io.namnv.k8sstudio.auth.SecurityConfig;
import io.namnv.k8sstudio.graph.ClusterCache;
import jakarta.servlet.http.HttpServletRequest;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.*;

import java.io.IOException;
import java.util.*;

/**
 * kubectl console, binary management: GET status (everyone signed in), the rest admin only (SecurityConfig: non-GET).
 * Managing the binary changes nothing in a cluster, so read-only mode allows it (WriteGuardFilter).
 */
@RestController
@RequestMapping("/api/kubectl")
public class KubectlController {

    private final KubectlBinaries bins;
    private final AuditLog audit;
    private final ClusterCache cache;
    private final SecurityConfig security;
    private final WriteGuardFilter guard;
    private final KubectlConsoleHandler console;
    private final KubectlCompleter completer;

    public KubectlController(KubectlBinaries bins, AuditLog audit, ClusterCache cache, SecurityConfig security, WriteGuardFilter guard,
                             KubectlConsoleHandler console, KubectlCompleter completer) {
        this.console = console;
        this.completer = completer;
        this.bins = bins;
        this.audit = audit;
        this.cache = cache;
        this.security = security;
        this.guard = guard;
    }

    @GetMapping("/status")
    public Map<String, Object> status(@RequestParam(defaultValue = "false") boolean online) {
        Map<String, Object> s = bins.status(online);
        s.put("admin", security.isAdmin());
        s.put("write", guard.writeEnabled());
        s.put("context", cache.context());
        String ns = cache.client().getNamespace();
        s.put("namespace", ns == null || ns.isBlank() ? "default" : ns); // what kubectl uses without -n
        s.put("full", console.fullAccess() && security.isAdmin() && guard.writeEnabled()); // any kubectl command, as in a shell
        return s;
    }

    private volatile String resCtx;
    private volatile List<Map<String, Object>> resList;

    /** the cluster's API resources (as kubectl api-resources), for Tab completion: name, short names, kind, group/version, namespaced */
    @GetMapping("/resources")
    public List<Map<String, Object>> resources() {
        String ctx = cache.context();
        List<Map<String, Object>> cached = resList;
        if (cached != null && Objects.equals(ctx, resCtx)) return cached;
        var client = cache.client();
        List<String> gvs = new ArrayList<>(List.of("v1"));
        try {
            for (var g : client.getApiGroups().getGroups())
                if (g.getPreferredVersion() != null) gvs.add(g.getPreferredVersion().getGroupVersion());
        } catch (RuntimeException ignored) { }
        List<Map<String, Object>> out = Collections.synchronizedList(new ArrayList<>());
        gvs.parallelStream().forEach(gv -> {
            try {
                var list = client.getApiResources(gv);
                if (list == null) return;
                String group = gv.contains("/") ? gv.substring(0, gv.indexOf('/')) : "";
                for (var r : list.getResources()) {
                    if (r.getName().contains("/") || r.getVerbs() == null || !r.getVerbs().contains("list") && !r.getVerbs().contains("get")) continue;
                    Map<String, Object> m = new LinkedHashMap<>();
                    m.put("name", r.getName());
                    m.put("group", group);
                    m.put("version", gv);
                    m.put("kind", r.getKind());
                    m.put("namespaced", Boolean.TRUE.equals(r.getNamespaced()));
                    m.put("short", r.getShortNames() == null ? List.of() : r.getShortNames());
                    out.add(m);
                }
            } catch (RuntimeException ignored) { }
        });
        List<Map<String, Object>> sorted = new ArrayList<>(out);
        sorted.sort(Comparator.comparing((Map<String, Object> m) -> (String) m.get("name")).thenComparing(m -> (String) m.get("group")));
        resCtx = ctx;
        resList = List.copyOf(sorted);
        return resList;
    }

    /** names for Tab completion: GET /api/kubectl/names?type=deployments&ns=kube-system (ns empty / * = all) — metadata only, at most 500 */
    @GetMapping("/names")
    public List<Map<String, String>> names(@RequestParam String type, @RequestParam(defaultValue = "") String ns) {
        String t = type.toLowerCase(Locale.ROOT);
        var r = resources().stream().filter(m -> t.equals(m.get("name")) || t.equals(m.get("name") + "." + m.get("group"))
                || t.equalsIgnoreCase((String) m.get("kind")) || ((List<?>) m.get("short")).contains(t)).findFirst().orElse(null);
        if (r == null) return List.of();
        var op = cache.client().genericKubernetesResources((String) r.get("version"), (String) r.get("kind"));
        var opts = new io.fabric8.kubernetes.api.model.ListOptionsBuilder().withLimit(500L).build();
        boolean namespaced = Boolean.TRUE.equals(r.get("namespaced"));
        try {
            var list = !namespaced ? op.list(opts) : ns.isBlank() || ns.equals("*") ? op.inAnyNamespace().list(opts) : op.inNamespace(ns).list(opts);
            List<Map<String, String>> out = new ArrayList<>();
            for (var o : list.getItems()) {
                Map<String, String> m = new LinkedHashMap<>();
                m.put("name", o.getMetadata().getName());
                if (o.getMetadata().getNamespace() != null) m.put("namespace", o.getMetadata().getNamespace());
                m.put("kind", (String) r.get("kind"));
                out.add(m);
            }
            out.sort(Comparator.comparing(m -> m.get("name")));
            return out;
        } catch (RuntimeException e) {
            return List.of(); // no rights to list it, or the API is gone
        }
    }

    /** Tab completion from kubectl itself (kubectl __complete): line = the text up to the cursor */
    @GetMapping("/complete")
    public KubectlCompleter.Result complete(@RequestParam(defaultValue = "") String line) {
        boolean full = console.fullAccess() && security.isAdmin() && guard.writeEnabled();
        return completer.complete(line, full);
    }

    @PostMapping("/download")
    public Map<String, Object> download(@RequestBody Map<String, String> body) {
        Map<String, Object> st = bins.download(body.get("version"));
        audit.record(cache.context(), "kubectl-download", String.valueOf(st.get("version")), null, null);
        return st;
    }

    /** the raw binary as the request body (application/octet-stream): no multipart size limits, streamed to disk */
    @PostMapping(value = "/upload", consumes = "*/*")
    public KubectlBinaries.Binary upload(HttpServletRequest req) throws IOException {
        try {
            KubectlBinaries.Binary b = bins.upload(req.getInputStream());
            audit.record(cache.context(), "kubectl-upload", b.version(), b.path(), null);
            return b;
        } catch (RuntimeException e) {
            audit.record(cache.context(), "kubectl-upload", "?", null, e);
            throw e;
        }
    }

    @PostMapping("/activate")
    public Map<String, Object> activate(@RequestBody Map<String, String> body) {
        bins.activate(body.get("version"));
        audit.record(cache.context(), "kubectl-activate", body.get("version"), null, null);
        return status(false);
    }

    @PostMapping("/remove")
    public Map<String, Object> remove(@RequestBody Map<String, String> body) {
        bins.remove(body.get("version"));
        audit.record(cache.context(), "kubectl-remove", body.get("version"), null, null);
        return status(false);
    }

    @ExceptionHandler(KubectlBinaries.KubectlException.class)
    public ResponseEntity<Map<String, String>> failed(KubectlBinaries.KubectlException e) {
        return ResponseEntity.status(e.status()).body(Map.of("error", String.valueOf(e.getMessage())));
    }
}
