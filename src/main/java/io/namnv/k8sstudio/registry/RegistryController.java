package io.namnv.k8sstudio.registry;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import io.fabric8.kubernetes.api.model.ContainerStatus;
import io.fabric8.kubernetes.api.model.LocalObjectReference;
import io.fabric8.kubernetes.api.model.Pod;
import io.fabric8.kubernetes.api.model.Secret;
import io.fabric8.kubernetes.api.model.ServiceAccount;
import io.namnv.k8sstudio.actions.AuditLog;
import io.namnv.k8sstudio.auth.SecurityConfig;
import io.namnv.k8sstudio.graph.ClusterCache;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.*;

import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.*;
import java.util.stream.Stream;

/**
 * Registries of the cluster: the pull accounts (docker-registry Secrets and who uses them), the images the pods run
 * (and their pull errors), browsing a registry with one of those accounts, and the node's k3s mirror config.
 * <p>
 * Reads are GETs; browsing uses stored credentials, so it is admin-only (passwords never reach the browser).
 * Deleting a tag is a POST under /api/actions (WriteGuardFilter: writes on, admin, same origin) and is audited.
 */
@RestController
public class RegistryController {

    private static final ObjectMapper JSON = new ObjectMapper();
    private static final Set<String> PULL_ERRORS = Set.of("ImagePullBackOff", "ErrImagePull", "InvalidImageName", "ErrImageNeverPull", "RegistryUnavailable");

    private final ClusterCache cache;
    private final AuditLog audit;
    private final SecurityConfig security;
    private final String mirrorsFile;
    private final RegistryJobs jobs;
    private final RegistryCleanup cleanup;
    private final Path tmpRoot;
    private final long uploadMax;

    public RegistryController(ClusterCache cache, AuditLog audit, SecurityConfig security, RegistryJobs jobs, RegistryCleanup cleanup,
                              @Value("${k8s-studio.registry.k3s-config:/etc/rancher/k3s/registries.yaml}") String mirrorsFile,
                              // on disk, not /tmp (often RAM-backed tmpfs): images are hundreds of MB
                              @Value("${k8s-studio.registry.tmp-dir:${user.home}/.cache/kubemap/registry}") String tmpDir,
                              @Value("${k8s-studio.registry.upload-max-mb:20480}") long uploadMaxMb) {
        this.cache = cache;
        this.audit = audit;
        this.security = security;
        this.jobs = jobs;
        this.cleanup = cleanup;
        this.mirrorsFile = mirrorsFile;
        this.tmpRoot = Path.of(tmpDir);
        this.uploadMax = uploadMaxMb << 20;
    }

    // ------------------------------------------------------------------ pull accounts

    record Login(String server, String username, String password) {}

    /** the registry logins of a docker-registry Secret (.dockerconfigjson / .dockercfg) */
    static List<Login> logins(Secret s) {
        Map<String, String> d = s.getData() == null ? Map.of() : s.getData();
        String raw = d.getOrDefault(".dockerconfigjson", d.get(".dockercfg"));
        if (raw == null) return List.of();
        try {
            JsonNode root = JSON.readTree(Base64.getDecoder().decode(raw));
            JsonNode auths = root.has("auths") ? root.path("auths") : root;
            List<Login> out = new ArrayList<>();
            auths.fields().forEachRemaining(e -> {
                JsonNode a = e.getValue();
                String user = a.path("username").asText(""), pass = a.path("password").asText("");
                // as the kubelet reads it: a non-empty "auth" (base64 user:password) wins over username / password
                if (!a.path("auth").asText("").isEmpty()) {
                    String up = new String(Base64.getDecoder().decode(a.path("auth").asText()), StandardCharsets.UTF_8);
                    int i = up.indexOf(':');
                    if (i > 0) { user = up.substring(0, i); pass = up.substring(i + 1); }
                }
                out.add(new Login(e.getKey(), user, pass));
            });
            return out;
        } catch (IOException | IllegalArgumentException e) {
            return List.of();
        }
    }

    private static boolean isPull(Secret s) {
        return "kubernetes.io/dockerconfigjson".equals(s.getType()) || "kubernetes.io/dockercfg".equals(s.getType());
    }

    @GetMapping("/api/registry/accounts")
    public List<Map<String, Object>> accounts() {
        // who refers to which pull secret: ServiceAccounts (spec), running pods (spec)
        Map<String, List<String>> bySa = new HashMap<>();
        for (ServiceAccount sa : cache.listOf(ServiceAccount.class, null))
            for (LocalObjectReference r : Optional.ofNullable(sa.getImagePullSecrets()).orElse(List.of()))
                bySa.computeIfAbsent(sa.getMetadata().getNamespace() + "/" + r.getName(), k -> new ArrayList<>()).add(sa.getMetadata().getName());
        Map<String, Integer> byPod = new HashMap<>();
        for (Pod p : cache.listOf(Pod.class, null))
            for (LocalObjectReference r : Optional.ofNullable(p.getSpec().getImagePullSecrets()).orElse(List.of()))
                byPod.merge(p.getMetadata().getNamespace() + "/" + r.getName(), 1, Integer::sum);
        List<Map<String, Object>> out = new ArrayList<>();
        for (Secret s : cache.secretsIn(null)) {
            if (!isPull(s)) continue;
            String key = s.getMetadata().getNamespace() + "/" + s.getMetadata().getName();
            Map<String, Object> m = new LinkedHashMap<>();
            m.put("namespace", s.getMetadata().getNamespace());
            m.put("name", s.getMetadata().getName());
            m.put("created", s.getMetadata().getCreationTimestamp());
            m.put("registries", logins(s).stream().map(l -> Map.of("server", l.server(), "username", l.username(), "hasPassword", !l.password().isEmpty())).toList());
            m.put("serviceAccounts", bySa.getOrDefault(key, List.of()));
            m.put("pods", byPod.getOrDefault(key, 0));
            out.add(m);
        }
        out.sort(Comparator.comparing((Map<String, Object> x) -> (String) x.get("namespace")).thenComparing(x -> (String) x.get("name")));
        return out;
    }

    @GetMapping("/api/registry/service-accounts")
    public List<String> serviceAccounts(@RequestParam String namespace) {
        return cache.listOf(ServiceAccount.class, namespace).stream().map(x -> x.getMetadata().getName()).sorted().toList();
    }

    // ------------------------------------------------------------------ images the pods run

    record Ref(String registry, String repository, String tag, String digest) {}

    /** nginx → docker.io/library/nginx:latest; ghcr.io/a/b:1@sha256:… → ghcr.io, a/b, 1, sha256:… */
    static Ref parse(String image) {
        String digest = null, rest = image;
        int at = rest.indexOf('@');
        if (at >= 0) { digest = rest.substring(at + 1); rest = rest.substring(0, at); }
        String tag = null;
        int slash = rest.lastIndexOf('/'), colon = rest.lastIndexOf(':');
        if (colon > slash) { tag = rest.substring(colon + 1); rest = rest.substring(0, colon); }
        String registry = "docker.io", repo = rest;
        int first = rest.indexOf('/');
        if (first > 0) {
            String h = rest.substring(0, first);
            if (h.contains(".") || h.contains(":") || h.equals("localhost")) { registry = h; repo = rest.substring(first + 1); }
        }
        if (registry.equals("docker.io") && !repo.contains("/")) repo = "library/" + repo;
        return new Ref(registry, repo, tag, digest);
    }

    @GetMapping("/api/registry/images")
    public List<Map<String, Object>> images() {
        Map<String, Map<String, Object>> by = new TreeMap<>();
        for (Pod p : cache.listOf(Pod.class, null)) {
            String ns = p.getMetadata().getNamespace(), pod = p.getMetadata().getName();
            Map<String, ContainerStatus> st = new HashMap<>();
            Stream.concat(Optional.ofNullable(p.getStatus().getContainerStatuses()).orElse(List.of()).stream(),
                    Optional.ofNullable(p.getStatus().getInitContainerStatuses()).orElse(List.of()).stream()).forEach(c -> st.put(c.getName(), c));
            Stream.concat(p.getSpec().getContainers().stream(), Optional.ofNullable(p.getSpec().getInitContainers()).orElse(List.of()).stream()).forEach(c -> {
                String image = c.getImage();
                if (image == null) return;
                Map<String, Object> m = by.computeIfAbsent(image, k -> {
                    Ref r = parse(k);
                    Map<String, Object> x = new LinkedHashMap<>();
                    x.put("image", k); x.put("registry", r.registry()); x.put("repository", r.repository());
                    x.put("tag", r.tag()); x.put("digest", r.digest());
                    x.put("latest", r.digest() == null && (r.tag() == null || r.tag().equals("latest")));
                    x.put("pods", new TreeSet<String>()); x.put("namespaces", new TreeSet<String>());
                    x.put("errors", new ArrayList<Map<String, String>>()); x.put("pullPolicy", new TreeSet<String>());
                    return x;
                });
                ((Set<String>) m.get("pods")).add(ns + "/" + pod);
                ((Set<String>) m.get("namespaces")).add(ns);
                if (c.getImagePullPolicy() != null) ((Set<String>) m.get("pullPolicy")).add(c.getImagePullPolicy());
                ContainerStatus cs = st.get(c.getName());
                if (cs != null && cs.getState() != null && cs.getState().getWaiting() != null && PULL_ERRORS.contains(cs.getState().getWaiting().getReason()))
                    ((List<Map<String, String>>) m.get("errors")).add(Map.of("pod", ns + "/" + pod, "reason", cs.getState().getWaiting().getReason(),
                            "message", Objects.toString(cs.getState().getWaiting().getMessage(), "")));
                if (cs != null && cs.getImageID() != null && !cs.getImageID().isEmpty()) m.put("imageID", cs.getImageID());
            });
        }
        return by.values().stream().map(m -> { m.put("podCount", ((Set<?>) m.get("pods")).size()); return m; }).toList();
    }

    // ------------------------------------------------------------------ k3s mirrors (a file on the node Kubemap runs on)

    /** node-side registry config files Kubemap looks for (only readable when it runs on a node, usually as root) */
    private static final List<String> NODE_FILES = List.of(
            "/etc/rancher/rke2/registries.yaml", "/etc/containerd/config.toml", "/etc/containers/registries.conf", "/etc/docker/daemon.json");
    private static final java.util.regex.Pattern SECRET_LINE =
            java.util.regex.Pattern.compile("(?im)^([ \\t]*\"?(?:password|token|identitytoken|auth|identity_token)\"?[ \\t]*[:=][ \\t]*)(\\S.*)$");

    /** each node's distribution and container runtime (from the API), plus the registry config files on this machine */
    @GetMapping("/api/registry/mirrors")
    public Map<String, Object> mirrors() {
        Map<String, Object> m = new LinkedHashMap<>();
        String host = localHost();
        List<Map<String, Object>> nodes = new ArrayList<>();
        for (io.fabric8.kubernetes.api.model.Node n : cache.listOf(io.fabric8.kubernetes.api.model.Node.class, null)) {
            var info = n.getStatus() == null ? null : n.getStatus().getNodeInfo();
            String kubelet = info == null ? "" : Objects.toString(info.getKubeletVersion(), "");
            String rt = info == null ? "" : Objects.toString(info.getContainerRuntimeVersion(), "");
            String runtime = rt.contains("://") ? rt.substring(0, rt.indexOf("://")) : rt;
            String distro = kubelet.contains("+k3s") ? "k3s" : kubelet.contains("+rke2") ? "rke2" : "kubeadm";
            Map<String, Object> x = new LinkedHashMap<>();
            x.put("name", n.getMetadata().getName());
            x.put("distro", distro);
            x.put("runtime", runtime);
            x.put("runtimeVersion", rt.contains("://") ? rt.substring(rt.indexOf("://") + 3) : "");
            x.put("kubelet", kubelet);
            x.put("os", info == null ? "" : Objects.toString(info.getOsImage(), ""));
            x.put("roles", n.getMetadata().getLabels() == null ? List.of() : n.getMetadata().getLabels().keySet().stream()
                    .filter(k -> k.startsWith("node-role.kubernetes.io/")).map(k -> k.substring(24)).sorted().toList());
            x.put("local", n.getMetadata().getName().equalsIgnoreCase(host));
            nodes.add(x);
        }
        nodes.sort(Comparator.comparing(x -> (String) x.get("name")));
        m.put("nodes", nodes);
        m.put("host", host);
        List<Map<String, Object>> files = new ArrayList<>();
        List<String> paths = new ArrayList<>();
        paths.add(mirrorsFile);
        paths.addAll(NODE_FILES);
        for (String dir : List.of("/etc/containerd/certs.d", "/etc/containers/registries.conf.d")) {
            try (Stream<Path> w = Files.walk(Path.of(dir), 2)) {
                w.filter(Files::isRegularFile).map(Path::toString).filter(x -> x.endsWith(".toml") || x.endsWith(".conf")).sorted().limit(50).forEach(paths::add);
            } catch (IOException | SecurityException e) { /* absent or unreadable */ }
        }
        for (String p : paths) {
            Path f = Path.of(p);
            if (!Files.exists(f)) continue;
            Map<String, Object> x = new LinkedHashMap<>();
            x.put("path", p);
            try {
                String c = Files.readString(f);
                // containerd's main config: only the registry part matters here
                if (p.endsWith("containerd/config.toml")) x.put("configPath", c.lines().filter(l -> l.trim().startsWith("config_path")).findFirst().map(String::trim).orElse(null));
                x.put("content", SECRET_LINE.matcher(c.length() > 64_000 ? c.substring(0, 64_000) : c).replaceAll("$1••••••"));
            } catch (IOException | SecurityException e) {
                x.put("error", "Không đọc được (thường cần quyền root)");
            }
            files.add(x);
        }
        m.put("files", files);
        return m;
    }

    private static String localHost() {
        try { return Files.readString(Path.of("/etc/hostname")).trim(); }
        catch (IOException e) {
            try { return java.net.InetAddress.getLocalHost().getHostName(); } catch (IOException x) { return ""; }
        }
    }

    // ------------------------------------------------------------------ browse a registry with a pull account

    private RegistryClient client(String namespace, String secret, String server) {
        if (!security.isAdmin()) throw new RegistryClient.RegistryException(403, "Chỉ tài khoản admin được duyệt registry bằng tài khoản đã lưu");
        if (server == null || server.isBlank() || server.contains("..") || server.contains(" ")) throw new RegistryClient.RegistryException(400, "Thiếu hoặc sai địa chỉ registry");
        if (secret == null || secret.isBlank()) return new RegistryClient(server, null, null); // public, anonymous
        Secret s = cache.secretsIn(namespace).stream().filter(x -> x.getMetadata().getName().equals(secret)).findFirst()
                .orElseThrow(() -> new RegistryClient.RegistryException(404, "Không có Secret " + namespace + "/" + secret));
        Login l = logins(s).stream().filter(x -> x.server().equals(server)).findFirst()
                .orElseThrow(() -> new RegistryClient.RegistryException(404, "Secret không có tài khoản cho " + server));
        return new RegistryClient(l.server(), l.username(), l.password());
    }

    private static void validRepo(String repo) {
        if (repo == null || !repo.matches("[a-z0-9]+(?:[._/-][a-z0-9]+)*")) throw new RegistryClient.RegistryException(400, "Tên repo không hợp lệ");
    }

    @GetMapping("/api/registry/catalog")
    public Map<String, Object> catalog(@RequestParam String server, @RequestParam(defaultValue = "") String namespace, @RequestParam(defaultValue = "") String secret) {
        return Map.of("repositories", client(namespace, secret, server).catalog(2000));
    }

    @GetMapping("/api/registry/tags")
    public Map<String, Object> tags(@RequestParam String server, @RequestParam String repo, @RequestParam(defaultValue = "") String namespace, @RequestParam(defaultValue = "") String secret) {
        validRepo(repo);
        List<String> t = new ArrayList<>(client(namespace, secret, server).tags(repo));
        t.sort(Comparator.reverseOrder());
        return Map.of("tags", t);
    }

    @GetMapping("/api/registry/manifest")
    public Map<String, Object> manifest(@RequestParam String server, @RequestParam String repo, @RequestParam String tag,
                                        @RequestParam(defaultValue = "") String namespace, @RequestParam(defaultValue = "") String secret) {
        validRepo(repo);
        validTag(tag);
        return client(namespace, secret, server).manifest(repo, tag);
    }

    private static final String TAG = "[\\w][\\w.-]{0,127}";

    private static void validTag(String tag) {
        if (tag == null || !tag.matches(TAG)) throw new RegistryClient.RegistryException(400, "Tag không hợp lệ (chữ, số, . _ -, tối đa 128 ký tự)");
    }

    /** what the chosen account may do on a repo (pull / push / delete: true, false, or null when the registry doesn't say) */
    @GetMapping("/api/registry/access")
    public Map<String, Object> access(@RequestParam String server, @RequestParam String repo,
                                      @RequestParam(defaultValue = "") String namespace, @RequestParam(defaultValue = "") String secret) {
        validRepo(repo);
        RegistryClient c = client(namespace, secret, server);
        Map<String, Object> m = new LinkedHashMap<>(c.access(repo));
        m.put("dockerHub", c.isDockerHub());
        m.put("canCreateRepo", c.isDockerHub() && c.user() != null && !c.user().isEmpty());
        return m;
    }

    /** one body for every registry write: which account, which repo / tag, and the action's own fields */
    public record WriteRequest(String server, String namespace, String secret, String repo, String tag, String newTag, boolean move,
                               String name, boolean isPrivate, String description, List<String> tags) {}

    /** registries delete by digest: deleting the given tags also removes every other tag on the same digests. Which ones, exactly */
    record DeletePlan(Map<String, List<String>> byDigest, List<String> alsoDeleted, int checked, int total, boolean perTag) {}

    private DeletePlan plan(RegistryClient c, String repo, List<String> want) {
        if (c.isDockerHub()) return new DeletePlan(Map.of(), List.of(), 0, 0, true); // Docker Hub's API deletes one tag
        List<String> all = c.tags(repo);
        Set<String> wanted = new HashSet<>(want);
        Map<String, String> digest = new HashMap<>();
        for (String t : want) digest.put(t, c.digestOf(repo, t));
        Set<String> doomed = new HashSet<>(digest.values());
        doomed.remove("");
        Map<String, List<String>> by = new TreeMap<>();
        List<String> also = new ArrayList<>();
        int checked = 0;
        for (String t : all) {
            if (checked >= 1000) break; // very large repos: the rest is not checked (the dialog says so)
            String d = wanted.contains(t) ? digest.get(t) : c.digestOf(repo, t);
            checked++;
            if (!doomed.contains(d)) continue;
            by.computeIfAbsent(d, k -> new ArrayList<>()).add(t);
            if (!wanted.contains(t)) also.add(t);
        }
        return new DeletePlan(by, also, checked, all.size(), false);
    }

    @PostMapping("/api/actions/registry/delete-plan") // read-only, but a POST: kept behind the same guard as the writes
    public DeletePlan deletePlan(@RequestBody WriteRequest r) {
        validRepo(r.repo());
        List<String> want = r.tags() == null ? List.of() : r.tags();
        if (want.isEmpty() || want.size() > 1000) throw new RegistryClient.RegistryException(400, "Chọn từ 1 đến 1000 tag");
        want.forEach(RegistryController::validTag);
        return plan(client(r.namespace(), r.secret(), r.server()), r.repo(), want);
    }

    @PostMapping("/api/actions/registry/delete-tags")
    public Map<String, String> deleteTags(@RequestBody WriteRequest r) {
        validRepo(r.repo());
        List<String> want = r.tags() == null ? List.of() : r.tags();
        if (want.isEmpty() || want.size() > 1000) throw new RegistryClient.RegistryException(400, "Chọn từ 1 đến 1000 tag");
        want.forEach(RegistryController::validTag);
        return write("registry-delete-tags", "Repo " + r.server() + "/" + r.repo(), String.join(",", want.size() > 30 ? want.subList(0, 30) : want) + (want.size() > 30 ? "…" : ""), () -> {
            RegistryClient c = client(r.namespace(), r.secret(), r.server());
            if (c.isDockerHub()) {
                for (String t : want) c.deleteTag(r.repo(), t);
                return "Đã xoá " + want.size() + " tag của " + r.repo();
            }
            Set<String> digests = new LinkedHashSet<>();
            for (String t : want) { String d = c.digestOf(r.repo(), t); if (!d.isBlank()) digests.add(d); }
            for (String d : digests) c.delete(r.repo(), d);
            return "Đã xoá " + want.size() + " tag (" + digests.size() + " manifest) của " + r.repo() + ". Các tag khác cùng digest cũng bị xoá.";
        });
    }

    /** run a registry write: admin + writes on (WriteGuardFilter), audited */
    private Map<String, String> write(String action, String target, String detail, java.util.function.Supplier<String> body) {
        try {
            String msg = body.get();
            audit.record(cache.context(), action, target, detail, null);
            return Map.of("message", msg);
        } catch (RuntimeException e) {
            audit.record(cache.context(), action, target, detail, e);
            throw e;
        }
    }

    @PostMapping("/api/actions/registry/delete-tag")
    public Map<String, String> deleteTag(@RequestBody WriteRequest r) {
        validRepo(r.repo()); validTag(r.tag());
        return write("registry-delete-tag", "Image " + r.server() + "/" + r.repo() + ":" + r.tag(), null, () -> {
            String digest = client(r.namespace(), r.secret(), r.server()).deleteTag(r.repo(), r.tag());
            return digest.isEmpty() ? "Đã xoá tag " + r.repo() + ":" + r.tag()
                    : "Đã xoá " + r.repo() + ":" + r.tag() + " (digest " + digest.substring(0, Math.min(19, digest.length())) + "…). Các tag cùng digest cũng bị xoá.";
        });
    }

    /** a new tag for an existing image; move = rename (the old tag is removed afterwards) */
    @PostMapping("/api/actions/registry/retag")
    public Map<String, String> retag(@RequestBody WriteRequest r) {
        validRepo(r.repo()); validTag(r.tag()); validTag(r.newTag());
        if (r.tag().equals(r.newTag())) throw new RegistryClient.RegistryException(400, "Tag mới trùng tag cũ");
        return write(r.move() ? "registry-rename-tag" : "registry-retag", "Image " + r.server() + "/" + r.repo() + ":" + r.tag(), "→ " + r.newTag(), () -> {
            RegistryClient c = client(r.namespace(), r.secret(), r.server());
            c.retag(r.repo(), r.tag(), r.newTag());
            if (!r.move()) return "Đã gắn tag " + r.newTag() + " cho " + r.repo() + ":" + r.tag();
            if (c.isDockerHub()) { c.deleteTag(r.repo(), r.tag()); return "Đã đổi tên " + r.repo() + ":" + r.tag() + " → " + r.newTag(); }
            // elsewhere a delete goes by digest, which the new tag now shares: deleting would take the new tag too
            return "Đã gắn tag " + r.newTag() + ". Tag cũ " + r.tag() + " vẫn còn: registry này xoá theo digest, xoá tag cũ sẽ mất luôn tag mới";
        });
    }

    @PostMapping("/api/actions/registry/delete-repo")
    public Map<String, String> deleteRepo(@RequestBody WriteRequest r) {
        validRepo(r.repo());
        return write("registry-delete-repo", "Repo " + r.server() + "/" + r.repo(), null, () -> {
            int n = client(r.namespace(), r.secret(), r.server()).deleteRepo(r.repo());
            return n < 0 ? "Đã xoá repo " + r.repo()
                    : "Đã xoá " + n + " manifest của " + r.repo() + ". Dung lượng chỉ được thu hồi khi registry chạy garbage collect; repo rỗng có thể vẫn hiện trong danh sách";
        });
    }

    /** Docker Hub only: other registries create a repo on the first push */
    @PostMapping("/api/actions/registry/create-repo")
    public Map<String, String> createRepo(@RequestBody WriteRequest r) {
        if (r.name() == null || !r.name().matches("[a-z0-9]+(?:[._-][a-z0-9]+)*") || r.name().length() > 255)
            throw new RegistryClient.RegistryException(400, "Tên repo chỉ gồm chữ thường, số và . _ -");
        return write("registry-create-repo", "Repo " + r.server() + "/" + r.name(), r.isPrivate() ? "private" : "public", () -> {
            RegistryClient c = client(r.namespace(), r.secret(), r.server());
            c.hubCreateRepo(r.name(), r.isPrivate(), r.description());
            return "Đã tạo repo " + c.user() + "/" + r.name() + (r.isPrivate() ? " (private)" : " (public)");
        });
    }

    // ------------------------------------------------------------------ push: upload a docker-save tar, copy from another registry

    private Path newTmp() {
        try {
            Files.createDirectories(tmpRoot);
            if (Files.getFileStore(tmpRoot).getUsableSpace() < RegistryTransfer.MIN_FREE * 2)
                throw new RegistryClient.RegistryException(507, "Ổ đĩa của máy chạy Kubemap còn dưới 4 GB trống: không nhận image để tránh k3s đuổi pod (disk pressure)");
            return Files.createTempDirectory(tmpRoot, "push-");
        } catch (IOException e) {
            throw new RegistryClient.RegistryException(500, "Không tạo được thư mục tạm " + tmpRoot + ": " + e.getMessage());
        }
    }

    /**
     * The body is the archive itself (docker save / podman save, optionally gzipped): read and extracted as it arrives,
     * then pushed in the background. Query: the destination account and repo, the tag (empty: the archive's own tag).
     */
    @PostMapping("/api/actions/registry/upload")
    public Map<String, Object> upload(jakarta.servlet.http.HttpServletRequest req, @RequestParam String server, @RequestParam String repo,
                                      @RequestParam(defaultValue = "") String tag, @RequestParam(defaultValue = "") String namespace,
                                      @RequestParam(defaultValue = "") String secret) {
        validRepo(repo);
        if (!tag.isEmpty()) validTag(tag);
        RegistryClient dst = client(namespace, secret, server); // admin check first: nothing is read before it
        Path dir = newTmp();
        RegistryTransfer.Archive a;
        try {
            a = RegistryTransfer.extract(req.getInputStream(), dir, uploadMax);
        } catch (IOException e) {
            RegistryTransfer.deleteTree(dir);
            throw new RegistryClient.RegistryException(400, "Không đọc được file: " + e.getMessage());
        } catch (RuntimeException e) {
            RegistryTransfer.deleteTree(dir);
            throw e;
        }
        String finalTag = !tag.isEmpty() ? tag : a.repoTags().stream().findFirst().map(t -> t.substring(t.lastIndexOf(':') + 1)).orElse("latest");
        validTag(finalTag);
        String target = "Image " + server + "/" + repo + ":" + finalTag;
        RegistryJobs.Job j = jobs.start("upload", repo + ":" + finalTag, job -> {
            try {
                job.log("Nhận file xong" + (a.repoTags().isEmpty() ? "" : " (trong file: " + String.join(", ", a.repoTags()) + ")"));
                return RegistryTransfer.pushArchive(a, dst, repo, finalTag, job);
            } catch (IOException e) {
                throw new RegistryClient.RegistryException(500, "Lỗi đọc file: " + e.getMessage());
            } finally {
                RegistryTransfer.deleteTree(dir);
            }
        }, job -> audit.record(cache.context(), "registry-upload", target, RegistryTransfer.human(job.bytesTotal),
                "error".equals(job.status) ? new RuntimeException(job.message) : null));
        return Map.of("job", j.id, "tag", finalTag, "repoTags", a.repoTags());
    }

    /** source: an image reference (nginx:1.27, ghcr.io/org/app:1.0, registry.local:5000/a/b@sha256:…) and optionally an account for it */
    public record CopyRequest(String srcImage, String srcServer, String srcNamespace, String srcSecret,
                              String server, String namespace, String secret, String repo, String tag, boolean allPlatforms) {}

    @PostMapping("/api/actions/registry/copy")
    public Map<String, Object> copy(@RequestBody CopyRequest r) {
        if (r.srcImage() == null || !r.srcImage().matches("[\\w.:/@+-]{1,400}")) throw new RegistryClient.RegistryException(400, "Image nguồn không hợp lệ");
        Ref src = parse(r.srcImage().trim());
        validRepo(src.repository());
        String srcRef = src.digest() != null ? src.digest() : src.tag() != null ? src.tag() : "latest";
        String dstTag = r.tag() == null || r.tag().isBlank() ? (src.tag() != null ? src.tag() : "latest") : r.tag().trim();
        validRepo(r.repo()); validTag(dstTag);
        // the source account must be for the source registry; none = anonymous
        boolean withAcct = r.srcSecret() != null && !r.srcSecret().isBlank();
        RegistryClient s = client(withAcct ? r.srcNamespace() : "", withAcct ? r.srcSecret() : "", withAcct ? r.srcServer() : src.registry());
        RegistryClient d = client(r.namespace(), r.secret(), r.server());
        String target = "Image " + r.server() + "/" + r.repo() + ":" + dstTag;
        Path dir = newTmp();
        RegistryJobs.Job j = jobs.start("copy", r.repo() + ":" + dstTag + " ← " + r.srcImage(), job -> {
            try {
                job.log("Nguồn " + src.registry() + "/" + src.repository() + (src.digest() != null ? "@" + src.digest() : ":" + srcRef));
                return RegistryTransfer.copy(s, src.repository(), srcRef, d, r.repo(), dstTag, r.allPlatforms(), dir, job);
            } catch (IOException e) {
                throw new RegistryClient.RegistryException(500, "Lỗi đọc manifest: " + e.getMessage());
            } finally {
                RegistryTransfer.deleteTree(dir);
            }
        }, job -> audit.record(cache.context(), "registry-copy", target, "from " + r.srcImage() + ", " + RegistryTransfer.human(job.bytesTotal),
                "error".equals(job.status) ? new RuntimeException(job.message) : null));
        return Map.of("job", j.id, "tag", dstTag);
    }

    @GetMapping("/api/registry/jobs/{id}")
    public Map<String, Object> job(@PathVariable String id) {
        if (!security.isAdmin()) throw new RegistryClient.RegistryException(403, "Chỉ admin");
        return jobs.get(id).map(RegistryJobs.Job::view).orElseThrow(() -> new RegistryClient.RegistryException(404, "Không có job " + id + " (job xong quá 1 giờ bị dọn)"));
    }

    @GetMapping("/api/registry/jobs")
    public List<Map<String, Object>> jobList() {
        if (!security.isAdmin()) throw new RegistryClient.RegistryException(403, "Chỉ admin");
        return jobs.recent();
    }

    /** the registry's software and, for a plain registry:2, the pods of the cluster that run one (to exec its garbage-collect) */
    @GetMapping("/api/registry/info")
    public Map<String, Object> info(@RequestParam String server, @RequestParam(defaultValue = "") String namespace, @RequestParam(defaultValue = "") String secret) {
        Map<String, Object> m = new LinkedHashMap<>(client(namespace, secret, server).info());
        if ("distribution".equals(m.get("kind"))) {
            List<String> pods = new ArrayList<>();
            for (Pod p : cache.listOf(Pod.class, null)) {
                if (p.getStatus() == null || !"Running".equals(p.getStatus().getPhase())) continue;
                for (var c : p.getSpec().getContainers()) {
                    Ref r = parse(c.getImage() == null ? "" : c.getImage());
                    if (r.repository().equals("library/registry") || r.repository().endsWith("/registry") || r.repository().endsWith("/distribution"))
                        pods.add(p.getMetadata().getNamespace() + "/" + p.getMetadata().getName() + "/" + c.getName());
                }
            }
            m.put("pods", pods);
        }
        return m;
    }

    // ------------------------------------------------------------------ tag cleanup by rule

    public record CleanupRequest(String id, String server, String namespace, String secret, String repo, int keepLast, int olderThanDays,
                                 String match, String protect, boolean protectInUse, boolean enabled, boolean dryRun) {
        RegistryCleanup.Rule rule() {
            return new RegistryCleanup.Rule(id, server, namespace, secret, repo, keepLast, olderThanDays,
                    match == null || match.isBlank() ? null : match.trim(), protect == null || protect.isBlank() ? null : protect.trim(),
                    protectInUse, enabled, null, null);
        }
    }

    /** preview (dryRun) or run a cleanup now; both are jobs, the plan is in the job's result */
    @PostMapping("/api/actions/registry/cleanup")
    public Map<String, Object> cleanupRun(@RequestBody CleanupRequest r) {
        client(r.namespace(), r.secret(), r.server()); // admin + account check
        RegistryJobs.Job j = cleanup.start(r.rule(), r.dryRun(), null);
        return Map.of("job", j.id);
    }

    @GetMapping("/api/registry/cleanup-rules")
    public Map<String, Object> cleanupRules() {
        if (!security.isAdmin()) throw new RegistryClient.RegistryException(403, "Chỉ admin");
        return Map.of("at", cleanup.at().toString(), "defaultProtect", RegistryCleanup.DEFAULT_PROTECT, "rules", cleanup.rules());
    }

    @PostMapping("/api/actions/registry/cleanup-rules")
    public Map<String, Object> cleanupSave(@RequestBody CleanupRequest r) {
        client(r.namespace(), r.secret(), r.server());
        RegistryCleanup.Rule[] saved = new RegistryCleanup.Rule[1];
        Map<String, String> m = write("registry-cleanup-rule", "Repo " + r.server() + "/" + r.repo(),
                (r.enabled() ? "bật" : "tắt") + ", keep " + r.keepLast() + (r.olderThanDays() > 0 ? ", >" + r.olderThanDays() + "d" : ""), () -> {
            saved[0] = cleanup.save(r.rule());
            return r.enabled() ? "Đã lưu: dọn " + r.repo() + " tự động mỗi ngày lúc " + cleanup.at() : "Đã lưu quy tắc (đang tắt, không tự chạy)";
        });
        return Map.of("message", m.get("message"), "rule", saved[0]);
    }

    public record IdRequest(String id) {}

    @PostMapping("/api/actions/registry/cleanup-rules/delete")
    public Map<String, String> cleanupDelete(@RequestBody IdRequest r) {
        if (!security.isAdmin()) throw new RegistryClient.RegistryException(403, "Chỉ admin");
        return write("registry-cleanup-rule-delete", "Rule " + r.id(), null, () -> { cleanup.delete(r.id()); return "Đã xoá quy tắc dọn tự động"; });
    }

    public record AttachRequest(String namespace, String serviceAccount, String secret, boolean detach) {}

    /** add / remove a pull secret on a ServiceAccount's imagePullSecrets (new pods of that SA get it) */
    @PostMapping("/api/actions/registry/attach")
    public Map<String, String> attach(@RequestBody AttachRequest r) {
        if (r.namespace() == null || r.serviceAccount() == null || r.secret() == null) throw new RegistryClient.RegistryException(400, "Thiếu namespace / ServiceAccount / Secret");
        String target = "ServiceAccount " + r.namespace() + "/" + r.serviceAccount();
        try {
            var res = cache.client().serviceAccounts().inNamespace(r.namespace()).withName(r.serviceAccount());
            if (res.get() == null) throw new RegistryClient.RegistryException(404, "Không có " + target);
            res.edit(sa -> {
                List<LocalObjectReference> refs = new ArrayList<>(Optional.ofNullable(sa.getImagePullSecrets()).orElse(List.of()));
                refs.removeIf(x -> r.secret().equals(x.getName()));
                if (!r.detach()) refs.add(new LocalObjectReference(r.secret()));
                sa.setImagePullSecrets(refs);
                return sa;
            });
            audit.record(cache.context(), r.detach() ? "registry-detach" : "registry-attach", target, "secret=" + r.secret(), null);
            return Map.of("message", r.detach() ? "Đã gỡ " + r.secret() + " khỏi ServiceAccount " + r.serviceAccount()
                    : "Đã gắn " + r.secret() + " vào ServiceAccount " + r.serviceAccount() + ": Pod tạo mới dùng SA này sẽ kéo image bằng tài khoản đó");
        } catch (RuntimeException e) {
            audit.record(cache.context(), r.detach() ? "registry-detach" : "registry-attach", target, "secret=" + r.secret(), e);
            throw e;
        }
    }

    @ExceptionHandler(RegistryClient.RegistryException.class)
    public ResponseEntity<Map<String, Object>> error(RegistryClient.RegistryException e) {
        // 401 means "your Kubemap session is gone" to the UI (auth.js sends it to the login page): a registry that
        // refuses the stored login is an upstream failure, so it goes out as 502 with the registry's own status
        int status = e.status == 401 ? 502 : e.status;
        return ResponseEntity.status(status).body(Map.of("error", e.getMessage(), "registryStatus", e.status));
    }
}
