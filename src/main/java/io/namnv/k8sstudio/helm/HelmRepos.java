package io.namnv.k8sstudio.helm;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import io.namnv.k8sstudio.actions.AuditLog;
import io.namnv.k8sstudio.auth.SecurityConfig;
import io.namnv.k8sstudio.graph.ClusterCache;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.*;
import org.yaml.snakeyaml.LoaderOptions;
import org.yaml.snakeyaml.Yaml;
import org.yaml.snakeyaml.constructor.SafeConstructor;

import java.io.*;
import java.net.URI;
import java.net.URLEncoder;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.time.Duration;
import java.time.Instant;
import java.util.*;
import java.util.concurrent.TimeUnit;
import java.util.zip.GZIPInputStream;

/**
 * Helm repositories' content: the charts and versions of a repo (from helm's own index cache, refreshed with
 * "helm repo update <repo>" so helm handles the login), and for repos that accept writes (Nexus helm-hosted,
 * ChartMuseum) upload a packaged chart (.tgz), delete versions, and clean up old versions (keep the N newest, never the
 * versions the cluster's releases run). Credentials come from helm's repositories.yaml and never reach the browser.
 * OCI chart repos live in registries: the Registry view handles them.
 */
@RestController
public class HelmRepos {

    private static final ObjectMapper JSON = new ObjectMapper();

    private final ClusterCache cache;
    private final AuditLog audit;
    private final SecurityConfig security;
    private final HelmService releases;
    private final String helm;
    private final HttpClient http = HttpClient.newBuilder().connectTimeout(Duration.ofSeconds(8)).followRedirects(HttpClient.Redirect.NORMAL).build();
    private volatile Path configFile, cacheDir;

    public HelmRepos(ClusterCache cache, AuditLog audit, SecurityConfig security, HelmService releases,
                     @Value("${k8s-studio.helm-binary:helm}") String helm) {
        this.cache = cache;
        this.audit = audit;
        this.security = security;
        this.releases = releases;
        this.helm = helm;
    }

    static final class RepoException extends RuntimeException {
        final int status;
        RepoException(int status, String msg) { super(msg); this.status = status; }
    }

    @ExceptionHandler(RepoException.class)
    public ResponseEntity<Map<String, Object>> error(RepoException e) {
        // a repo refusing the stored login is an upstream error: 401 would log the UI out (auth.js)
        return ResponseEntity.status(e.status == 401 ? 502 : e.status).body(Map.of("error", String.valueOf(e.getMessage())));
    }

    // ------------------------------------------------------------------ helm's config and cache

    record Repo(String name, String url, String username, String password) {}

    private void locate() {
        if (configFile != null) return;
        String env = run(List.of(helm, "env"), 20);
        Map<String, String> m = new HashMap<>();
        for (String l : env.split("\n")) { int i = l.indexOf('='); if (i > 0) m.put(l.substring(0, i), l.substring(i + 1).replace("\"", "")); }
        configFile = Path.of(m.getOrDefault("HELM_REPOSITORY_CONFIG", System.getProperty("user.home") + "/.config/helm/repositories.yaml"));
        cacheDir = Path.of(m.getOrDefault("HELM_REPOSITORY_CACHE", System.getProperty("user.home") + "/.cache/helm/repository"));
    }

    @SuppressWarnings("unchecked")
    private List<Repo> repos() {
        locate();
        if (!Files.exists(configFile)) return List.of();
        try (InputStream in = Files.newInputStream(configFile)) {
            Object doc = new Yaml(new SafeConstructor(new LoaderOptions())).load(in);
            List<Repo> out = new ArrayList<>();
            if (doc instanceof Map<?, ?> d && d.get("repositories") instanceof List<?> list)
                for (Object o : list) if (o instanceof Map<?, ?> r && r.get("name") != null && r.get("url") != null)
                    out.add(new Repo(String.valueOf(r.get("name")), String.valueOf(r.get("url")),
                            r.get("username") == null ? "" : String.valueOf(r.get("username")), r.get("password") == null ? "" : String.valueOf(r.get("password"))));
            return out;
        } catch (IOException e) {
            throw new RepoException(500, "Không đọc được cấu hình helm: " + e.getMessage());
        }
    }

    private Repo repo(String name) {
        if (name == null || !name.matches("[a-z0-9][a-z0-9_.-]{0,62}")) throw new RepoException(400, "Tên repo không hợp lệ");
        return repos().stream().filter(r -> r.name().equals(name)).findFirst().orElseThrow(() -> new RepoException(404, "Không có repo " + name + " trong helm"));
    }

    private void admin() { if (!security.isAdmin()) throw new RepoException(403, "Chỉ admin"); }

    // ------------------------------------------------------------------ what kind of repo (who can write)

    /** nexus (hosted: writable; proxy / group: read-only), chartmuseum (writable), or static (GitHub Pages, S3…: read-only) */
    private Map<String, Object> kind(Repo r) {
        Map<String, Object> k = new LinkedHashMap<>();
        String base = r.url().endsWith("/") ? r.url() : r.url() + "/";
        HttpResponse<String> idx = get(base + "index.yaml", r, true);
        // every Server header (a proxy in front may add its own)
        List<String> servers = idx == null ? List.of() : idx.headers().allValues("Server");
        String server = servers.stream().filter(x -> x.startsWith("Nexus/")).findFirst().orElse(servers.isEmpty() ? "" : servers.get(0));
        if (server.startsWith("Nexus/")) {
            k.put("kind", "nexus");
            k.put("server", server);
            String repoName = nexusRepo(r.url());
            String type = "?";
            if (repoName != null) {
                HttpResponse<String> info = get(nexusBase(r.url()) + "service/rest/v1/repositories/" + enc(repoName), r, false);
                if (info != null && info.statusCode() == 200) try { type = JSON.readTree(info.body()).path("type").asText("?"); } catch (IOException ignored) { /* unknown */ }
            }
            k.put("nexusType", type);
            k.put("writable", !"proxy".equals(type) && !"group".equals(type));
            k.put("why", "proxy".equals(type) ? "Repo proxy của Nexus chỉ đọc (bản sao của repo khác)" : "group".equals(type) ? "Repo group của Nexus chỉ đọc (gộp nhiều repo)" : null);
            return k;
        }
        HttpResponse<String> cm = get(base + "api/charts", r, false);
        if (cm != null && cm.statusCode() == 200 && cm.body() != null && cm.body().trim().startsWith("{")) {
            k.put("kind", "chartmuseum"); k.put("server", server); k.put("writable", true); k.put("why", null);
            return k;
        }
        k.put("kind", "static"); k.put("server", server); k.put("writable", false);
        k.put("why", "Repo tĩnh (GitHub Pages, S3, web server…): chỉ đọc. Thêm chart bằng cách cập nhật index.yaml ở nơi lưu repo (git / CI)");
        return k;
    }

    /** https://nexus.example.com/repository/helm-hosted/ → helm-hosted */
    private static String nexusRepo(String url) {
        var m = java.util.regex.Pattern.compile("/repository/([^/]+)/?$").matcher(url);
        return m.find() ? m.group(1) : null;
    }
    private static String nexusBase(String url) {
        int i = url.indexOf("/repository/");
        return (i > 0 ? url.substring(0, i) : url.replaceAll("/+$", "")) + "/";
    }

    // ------------------------------------------------------------------ read

    @GetMapping("/api/helm-repo/list")
    public List<Map<String, Object>> list() {
        admin();
        List<Map<String, Object>> out = new ArrayList<>();
        for (Repo r : repos()) {
            Map<String, Object> m = new LinkedHashMap<>();
            m.put("name", r.name()); m.put("url", r.url()); m.put("login", !r.username().isEmpty());
            m.put("oci", r.url().startsWith("oci://"));
            out.add(m);
        }
        return out;
    }

    /** charts and versions of a repo; refresh = run helm repo update for it first */
    @GetMapping("/api/helm-repo/index")
    @SuppressWarnings("unchecked")
    public Map<String, Object> index(@RequestParam String repo, @RequestParam(defaultValue = "true") boolean refresh) {
        admin();
        Repo r = repo(repo);
        String updateError = null;
        if (refresh) {
            try { run(List.of(helm, "repo", "update", r.name()), 180); }
            catch (RepoException e) { updateError = e.getMessage(); }
        }
        Path f = cacheDir.resolve(r.name() + "-index.yaml");
        if (!Files.exists(f)) throw new RepoException(502, "Chưa có index của repo " + r.name() + (updateError != null ? ": " + updateError : " (chạy helm repo update)"));
        Map<String, Object> doc;
        LoaderOptions lo = new LoaderOptions();
        lo.setCodePointLimit(200 * 1024 * 1024); // big public indexes (bitnami…) are tens of MB
        lo.setMaxAliasesForCollections(1000);
        try (Reader in = Files.newBufferedReader(f, StandardCharsets.UTF_8)) { doc = new Yaml(new SafeConstructor(lo)).load(in); }
        catch (IOException | RuntimeException e) { throw new RepoException(502, "Không đọc được index.yaml của " + r.name() + ": " + e.getMessage()); }
        // versions the cluster's releases run (chart name + version): never offered for deletion
        Set<String> inUse = new HashSet<>();
        Map<String, List<String>> usedBy = new HashMap<>();
        for (HelmService.Summary s : releases.list(null)) {
            inUse.add(s.chart() + "@" + s.chartVersion());
            usedBy.computeIfAbsent(s.chart() + "@" + s.chartVersion(), k -> new ArrayList<>()).add(s.namespace() + "/" + s.name());
        }
        List<Map<String, Object>> charts = new ArrayList<>();
        Object entries = doc == null ? null : doc.get("entries");
        if (entries instanceof Map<?, ?> em) for (var e : em.entrySet()) {
            String name = String.valueOf(e.getKey());
            List<Map<String, Object>> vs = new ArrayList<>();
            if (e.getValue() instanceof List<?> l) for (Object o : l) if (o instanceof Map<?, ?> v) {
                Map<String, Object> x = new LinkedHashMap<>();
                String ver = String.valueOf(v.get("version"));
                x.put("version", ver);
                x.put("appVersion", v.get("appVersion") == null ? null : String.valueOf(v.get("appVersion")));
                x.put("created", v.get("created") == null ? null : String.valueOf(v.get("created")));
                x.put("digest", v.get("digest") == null ? null : String.valueOf(v.get("digest")));
                x.put("deprecated", Boolean.TRUE.equals(v.get("deprecated")));
                x.put("usedBy", usedBy.getOrDefault(name + "@" + ver, List.of()));
                vs.add(x);
            }
            // newest first by semver, as helm orders versions (an old version uploaded again later is still old)
            vs.sort((a, b) -> semver(String.valueOf(b.get("version")), String.valueOf(a.get("version"))));
            Map<String, Object> c = new LinkedHashMap<>();
            Map<?, ?> latest = e.getValue() instanceof List<?> l && !l.isEmpty() && l.get(0) instanceof Map<?, ?> m0 ? m0 : Map.of();
            c.put("name", name);
            c.put("description", latest.get("description") == null ? "" : String.valueOf(latest.get("description")));
            c.put("icon", latest.get("icon") == null ? null : String.valueOf(latest.get("icon")));
            c.put("versions", vs);
            charts.add(c);
        }
        charts.sort(Comparator.comparing(c -> String.valueOf(c.get("name"))));
        Map<String, Object> out = new LinkedHashMap<>();
        out.put("repo", r.name()); out.put("url", r.url());
        out.put("generated", doc == null ? null : doc.get("generated") == null ? null : String.valueOf(doc.get("generated")));
        out.put("updateError", updateError);
        try { out.put("cachedAt", Files.getLastModifiedTime(f).toInstant().toString()); } catch (IOException ignored) { /* none */ }
        out.putAll(kind(r));
        out.put("charts", charts);
        return out;
    }

    // ------------------------------------------------------------------ write (admin, writes on, audited: under /api/actions)

    /** the body is a packaged chart (helm package): its Chart.yaml names it; pushed to Nexus (PUT) or ChartMuseum (POST) */
    @PostMapping("/api/actions/helm-repo/upload")
    public Map<String, Object> upload(jakarta.servlet.http.HttpServletRequest req, @RequestParam String repo) {
        admin();
        Repo r = repo(repo);
        byte[] tgz;
        try { tgz = req.getInputStream().readNBytes(64 << 20); }
        catch (IOException e) { throw new RepoException(400, "Không đọc được file: " + e.getMessage()); }
        if (tgz.length == 0) throw new RepoException(400, "File rỗng");
        if (tgz.length >= 64 << 20) throw new RepoException(413, "Chart lớn hơn 64 MiB");
        Map<String, Object> chart = chartYaml(tgz);
        String name = String.valueOf(chart.get("name")), version = String.valueOf(chart.get("version"));
        if (!name.matches("[a-z0-9]([-a-z0-9_.]*[a-z0-9])?") || !version.matches("[0-9A-Za-z.+_-]{1,64}")) throw new RepoException(400, "Chart.yaml có name / version không hợp lệ: " + name + " " + version);
        String target = "Chart " + r.name() + "/" + name + ":" + version;
        try {
            Map<String, Object> k = kind(r);
            if (!Boolean.TRUE.equals(k.get("writable"))) throw new RepoException(400, String.valueOf(k.get("why")));
            String base = r.url().endsWith("/") ? r.url() : r.url() + "/";
            HttpResponse<String> res;
            if ("nexus".equals(k.get("kind"))) {
                res = send("PUT", base + name + "-" + version + ".tgz", r, "application/gzip", tgz);
            } else {
                res = send("POST", base + "api/charts", r, "application/octet-stream", tgz);
            }
            int s = res.statusCode();
            String low = res.body() == null ? "" : res.body().toLowerCase();
            if (s == 409 || (s == 400 && (low.contains("exist") || low.contains("does not allow updating")))) // Nexus: redeploy disabled
                throw new RepoException(409, "Repo đã có " + name + " " + version + ": tăng version trong Chart.yaml rồi đóng gói lại (repo không cho ghi đè)");
            if (s == 401 || s == 403) throw new RepoException(403, "Repo từ chối ghi (" + s + "): tài khoản trong helm repo cần quyền ghi (upload)");
            if (s >= 300) throw new RepoException(502, "Repo trả lỗi " + s + " khi upload" + brief(res.body()));
            String upd = refreshQuiet(r);
            audit.record(cache.context(), "helm-repo-upload", target, tgz.length + " bytes", null);
            return Map.of("message", "Đã upload " + name + " " + version + " lên " + r.name() + upd, "chart", name, "version", version);
        } catch (RuntimeException e) {
            audit.record(cache.context(), "helm-repo-upload", target, null, e);
            throw e;
        }
    }

    public record DeleteRequest(String repo, String chart, List<String> versions) {}

    @PostMapping("/api/actions/helm-repo/delete")
    public Map<String, Object> delete(@RequestBody DeleteRequest d) {
        admin();
        Repo r = repo(d.repo());
        if (d.chart() == null || !d.chart().matches("[a-z0-9]([-a-z0-9_.]*[a-z0-9])?")) throw new RepoException(400, "Tên chart không hợp lệ");
        List<String> vs = d.versions() == null ? List.of() : d.versions();
        if (vs.isEmpty() || vs.size() > 500) throw new RepoException(400, "Chọn từ 1 đến 500 version");
        for (String v : vs) if (!v.matches("[0-9A-Za-z.+_-]{1,64}")) throw new RepoException(400, "Version không hợp lệ: " + v);
        Set<String> used = new HashSet<>();
        for (HelmService.Summary s : releases.list(null)) if (s.chart().equals(d.chart())) used.add(s.chartVersion());
        List<String> blocked = vs.stream().filter(used::contains).toList();
        if (!blocked.isEmpty()) throw new RepoException(409, "Không xoá version đang được release trong cụm dùng: " + String.join(", ", blocked));
        String target = "Chart " + r.name() + "/" + d.chart();
        try {
            int n = deleteVersions(r, d.chart(), vs);
            String upd = refreshQuiet(r);
            audit.record(cache.context(), "helm-repo-delete", target, String.join(",", vs), null);
            return Map.of("message", "Đã xoá " + n + " version của " + d.chart() + upd);
        } catch (RuntimeException e) {
            audit.record(cache.context(), "helm-repo-delete", target, String.join(",", vs), e);
            throw e;
        }
    }

    private int deleteVersions(Repo r, String chart, List<String> vs) {
        Map<String, Object> k = kind(r);
        if (!Boolean.TRUE.equals(k.get("writable"))) throw new RepoException(400, String.valueOf(k.get("why")));
        String base = r.url().endsWith("/") ? r.url() : r.url() + "/";
        int n = 0;
        for (String v : vs) {
            if ("nexus".equals(k.get("kind"))) {
                String repoName = nexusRepo(r.url());
                if (repoName == null) throw new RepoException(400, "Không nhận ra tên repo Nexus trong URL " + r.url());
                HttpResponse<String> sr = get(nexusBase(r.url()) + "service/rest/v1/search?repository=" + enc(repoName) + "&name=" + enc(chart) + "&version=" + enc(v), r, false);
                if (sr == null || sr.statusCode() >= 300) throw new RepoException(sr != null && (sr.statusCode() == 401 || sr.statusCode() == 403) ? 403 : 502,
                        "Nexus không cho tìm component (" + (sr == null ? "lỗi kết nối" : sr.statusCode()) + "): tài khoản cần quyền đọc / xoá trên repo");
                String id;
                try { id = JSON.readTree(sr.body()).path("items").path(0).path("id").asText(""); } catch (IOException e) { id = ""; }
                if (id.isEmpty()) throw new RepoException(404, "Nexus không có " + chart + " " + v);
                HttpResponse<String> dr = send("DELETE", nexusBase(r.url()) + "service/rest/v1/components/" + enc(id), r, null, null);
                if (dr.statusCode() == 401 || dr.statusCode() == 403) throw new RepoException(403, "Nexus từ chối xoá (" + dr.statusCode() + "): tài khoản cần quyền delete trên repo");
                if (dr.statusCode() >= 300) throw new RepoException(502, "Nexus trả lỗi " + dr.statusCode() + " khi xoá " + chart + " " + v + brief(dr.body()));
            } else {
                HttpResponse<String> dr = send("DELETE", base + "api/charts/" + enc(chart) + "/" + enc(v), r, null, null);
                if (dr.statusCode() == 404) throw new RepoException(404, "ChartMuseum không có " + chart + " " + v);
                if (dr.statusCode() == 401 || dr.statusCode() == 403) throw new RepoException(403, "ChartMuseum từ chối xoá (" + dr.statusCode() + ")");
                if (dr.statusCode() >= 300) throw new RepoException(502, "ChartMuseum trả lỗi " + dr.statusCode() + brief(dr.body()));
            }
            n++;
        }
        return n;
    }

    public record CleanupRequest(String repo, int keepLast, String chart, boolean dryRun) {}

    /** keep the N newest versions of each chart (or one chart), never versions the cluster runs; dryRun = only the plan */
    @PostMapping("/api/actions/helm-repo/cleanup")
    @SuppressWarnings("unchecked")
    public Map<String, Object> cleanup(@RequestBody CleanupRequest c) {
        admin();
        if (c.keepLast() < 1 || c.keepLast() > 1000) throw new RepoException(400, "Số version giữ lại phải từ 1 trở lên");
        Map<String, Object> idx = index(c.repo(), !c.dryRun()); // the run reads a fresh index
        if (!Boolean.TRUE.equals(idx.get("writable"))) throw new RepoException(400, String.valueOf(idx.get("why")));
        List<Map<String, Object>> rows = new ArrayList<>();
        Map<String, List<String>> del = new LinkedHashMap<>();
        for (Map<String, Object> ch : (List<Map<String, Object>>) idx.get("charts")) {
            String name = String.valueOf(ch.get("name"));
            if (c.chart() != null && !c.chart().isBlank() && !c.chart().equals(name)) continue;
            int kept = 0;
            for (Map<String, Object> v : (List<Map<String, Object>>) ch.get("versions")) { // newest first
                List<?> used = (List<?>) v.get("usedBy");
                String why; boolean d = false;
                if (!used.isEmpty()) why = "đang chạy: " + String.join(", ", (List<String>) used);
                else if (kept < c.keepLast()) { kept++; why = "trong " + c.keepLast() + " version mới nhất"; }
                else { d = true; why = "ngoài " + c.keepLast() + " version mới nhất"; }
                if (d) del.computeIfAbsent(name, k -> new ArrayList<>()).add(String.valueOf(v.get("version")));
                Map<String, Object> row = new LinkedHashMap<>();
                row.put("chart", name); row.put("version", v.get("version")); row.put("created", v.get("created")); row.put("delete", d); row.put("reason", why);
                rows.add(row);
            }
        }
        int nd = del.values().stream().mapToInt(List::size).sum();
        Map<String, Object> out = new LinkedHashMap<>();
        out.put("rows", rows); out.put("deleteVersions", nd); out.put("keepVersions", rows.size() - nd);
        if (c.dryRun()) return out;
        Repo r = repo(c.repo());
        String target = "Repo " + r.name() + (c.chart() == null || c.chart().isBlank() ? "" : "/" + c.chart());
        try {
            int n = 0;
            for (var e : del.entrySet()) n += deleteVersions(r, e.getKey(), e.getValue());
            String upd = refreshQuiet(r);
            audit.record(cache.context(), "helm-repo-cleanup", target, "keep " + c.keepLast() + ", deleted " + n, null);
            out.put("message", "Đã xoá " + n + " version, giữ " + (rows.size() - nd) + upd);
            return out;
        } catch (RuntimeException e) {
            audit.record(cache.context(), "helm-repo-cleanup", target, "keep " + c.keepLast(), e);
            throw e;
        }
    }

    // ------------------------------------------------------------------ helpers

    private static final java.util.regex.Pattern SEMVER = java.util.regex.Pattern.compile("^v?(\\d+)(?:\\.(\\d+))?(?:\\.(\\d+))?(?:-([0-9A-Za-z.-]+))?(?:\\+.*)?$");

    /** semver order: 1.10.0 > 1.9.0, 1.0.0 > 1.0.0-rc.1; versions that aren't semver sort below, by text */
    static int semver(String a, String b) {
        var x = SEMVER.matcher(a); var y = SEMVER.matcher(b);
        boolean ok1 = x.matches(), ok2 = y.matches();
        if (!ok1 || !ok2) return ok1 == ok2 ? a.compareTo(b) : ok1 ? 1 : -1;
        for (int g = 1; g <= 3; g++) {
            long p = x.group(g) == null ? 0 : Long.parseLong(x.group(g)), q = y.group(g) == null ? 0 : Long.parseLong(y.group(g));
            if (p != q) return Long.compare(p, q);
        }
        String pa = x.group(4), pb = y.group(4);
        if (pa == null || pb == null) return pa == null ? (pb == null ? 0 : 1) : -1; // a release beats its pre-releases
        String[] ia = pa.split("\\."), ib = pb.split("\\.");
        for (int i = 0; i < Math.min(ia.length, ib.length); i++) {
            boolean na = ia[i].matches("\\d+"), nb = ib[i].matches("\\d+");
            int c = na && nb ? Long.compare(Long.parseLong(ia[i]), Long.parseLong(ib[i])) : na != nb ? (na ? -1 : 1) : ia[i].compareTo(ib[i]);
            if (c != 0) return c;
        }
        return Integer.compare(ia.length, ib.length);
    }

    /** Chart.yaml of a packaged chart (<name>/Chart.yaml at the top of the gzipped tar) */
    @SuppressWarnings("unchecked")
    static Map<String, Object> chartYaml(byte[] tgz) {
        try (InputStream in = new GZIPInputStream(new ByteArrayInputStream(tgz))) {
            byte[] h = new byte[512];
            String longName = null;
            while (in.readNBytes(h, 0, 512) == 512) {
                boolean zero = true; for (byte b : h) if (b != 0) { zero = false; break; }
                if (zero) break;
                String name = cstr(h, 0, 100), prefix = cstr(h, 345, 155);
                if (!prefix.isEmpty()) name = prefix + "/" + name;
                long size = Long.parseLong(cstr(h, 124, 12).trim().isEmpty() ? "0" : cstr(h, 124, 12).trim(), 8);
                char type = (char) h[156];
                byte[] data = in.readNBytes((int) Math.min(size, 4 << 20));
                in.skipNBytes(size - data.length + (512 - size % 512) % 512);
                if (type == 'L') { longName = new String(data, StandardCharsets.UTF_8).replace("\0", ""); continue; }
                if (longName != null) { name = longName; longName = null; }
                if (name.matches("[^/]+/Chart\\.yaml")) {
                    Object y = new Yaml(new SafeConstructor(new LoaderOptions())).load(new String(data, StandardCharsets.UTF_8));
                    if (y instanceof Map<?, ?> m && m.get("name") != null && m.get("version") != null) return (Map<String, Object>) m;
                    throw new RepoException(400, "Chart.yaml thiếu name / version");
                }
            }
        } catch (IOException | NumberFormatException e) {
            throw new RepoException(400, "File không phải chart đóng gói (.tgz từ helm package): " + e.getMessage());
        }
        throw new RepoException(400, "Không thấy Chart.yaml trong file: hãy dùng file .tgz từ helm package");
    }

    private static String cstr(byte[] b, int off, int len) { int e = off; while (e < off + len && b[e] != 0) e++; return new String(b, off, e - off, StandardCharsets.UTF_8); }

    private HttpResponse<String> get(String url, Repo r, boolean head) {
        try { return send(head ? "GET" : "GET", url, r, null, null); } catch (RepoException e) { return null; }
    }

    private HttpResponse<String> send(String method, String url, Repo r, String type, byte[] body) {
        HttpRequest.Builder b = HttpRequest.newBuilder(URI.create(url)).timeout(Duration.ofSeconds(60))
                .method(method, body == null ? HttpRequest.BodyPublishers.noBody() : HttpRequest.BodyPublishers.ofByteArray(body));
        if (type != null) b.header("Content-Type", type);
        if (!r.username().isEmpty())
            b.header("Authorization", "Basic " + Base64.getEncoder().encodeToString((r.username() + ":" + r.password()).getBytes(StandardCharsets.UTF_8)));
        try { return http.send(b.build(), HttpResponse.BodyHandlers.ofString()); }
        catch (IOException e) { throw new RepoException(502, "Không kết nối được tới " + URI.create(url).getHost() + ": " + e.getMessage()); }
        catch (InterruptedException e) { Thread.currentThread().interrupt(); throw new RepoException(500, "Bị ngắt"); }
    }

    private String refreshQuiet(Repo r) {
        try { run(List.of(helm, "repo", "update", r.name()), 180); return ""; }
        catch (RepoException e) { return " (chưa cập nhật được index: " + e.getMessage() + ")"; }
    }

    private static String brief(String body) {
        if (body == null || body.isBlank()) return "";
        String b = body.replaceAll("\\s+", " ").trim();
        return ": " + (b.length() > 200 ? b.substring(0, 200) + "…" : b);
    }

    private static String enc(String s) { return URLEncoder.encode(s, StandardCharsets.UTF_8); }

    private String run(List<String> cmd, int timeoutSec) {
        try {
            Process p = new ProcessBuilder(cmd).redirectErrorStream(true).start();
            p.getOutputStream().close();
            byte[] out = p.getInputStream().readAllBytes();
            if (!p.waitFor(timeoutSec, TimeUnit.SECONDS)) { p.destroyForcibly(); throw new RepoException(504, "helm quá thời gian"); }
            String s = new String(out, StandardCharsets.UTF_8);
            if (p.exitValue() != 0) throw new RepoException(s.contains("401") ? 401 : 502, s.strip().lines().reduce((a, b2) -> b2).orElse("helm lỗi"));
            return s;
        } catch (IOException e) {
            throw new RepoException(500, "Không chạy được helm: " + e.getMessage());
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
            throw new RepoException(500, "Bị ngắt");
        }
    }
}
