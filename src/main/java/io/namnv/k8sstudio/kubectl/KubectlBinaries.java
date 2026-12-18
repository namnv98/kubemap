package io.namnv.k8sstudio.kubectl;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import io.namnv.k8sstudio.graph.ClusterCache;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.stereotype.Service;

import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.charset.StandardCharsets;
import java.nio.file.*;
import java.security.MessageDigest;
import java.time.Duration;
import java.util.*;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.TimeUnit;
import java.util.regex.Pattern;

/**
 * The kubectl binaries the console runs: downloaded from dl.k8s.io (sha256-checked), uploaded through the UI (air-gapped
 * machines), or the one already on the PATH. Layout: {dir}/{version}/kubectl[.exe] plus {dir}/{version}/source, and
 * {dir}/active holding the chosen version or "system". Nothing here touches a cluster.
 */
@Service
public class KubectlBinaries {

    private static final Logger log = LoggerFactory.getLogger(KubectlBinaries.class);
    static final Pattern VERSION = Pattern.compile("v?\\d{1,3}\\.\\d{1,3}\\.\\d{1,3}(-[0-9A-Za-z.]{1,40})?");
    private static final String SYSTEM = "system";
    private static final long MAX_UPLOAD = 400L << 20;
    private static final ObjectMapper JSON = new ObjectMapper();
    private static final String DL = "https://dl.k8s.io/release/";

    private final Path dir;
    private final String systemBinary;
    private final ClusterCache cache;
    private final HttpClient http = HttpClient.newBuilder().followRedirects(HttpClient.Redirect.NORMAL).connectTimeout(Duration.ofSeconds(15)).build();
    /** downloads in progress / finished with an error, by version */
    private final Map<String, Map<String, Object>> downloads = new ConcurrentHashMap<>();
    private volatile Map<String, String> remoteVersions = Map.of();
    private volatile long remoteAt;

    public KubectlBinaries(@Value("${k8s-studio.kubectl-dir:config/kubectl}") String dir,
                           @Value("${k8s-studio.kubectl-binary:kubectl}") String systemBinary, ClusterCache cache) {
        this.dir = Path.of(dir).toAbsolutePath().normalize();
        this.systemBinary = systemBinary;
        this.cache = cache;
    }

    // ------------------------------------------------------------------ platform

    static String os() {
        String o = System.getProperty("os.name", "").toLowerCase(Locale.ROOT);
        return o.contains("win") ? "windows" : o.contains("mac") || o.contains("darwin") ? "darwin" : "linux";
    }

    static String arch() {
        String a = System.getProperty("os.arch", "").toLowerCase(Locale.ROOT);
        return switch (a) {
            case "amd64", "x86_64" -> "amd64";
            case "aarch64", "arm64" -> "arm64";
            case "arm" -> "arm";
            case "ppc64le" -> "ppc64le";
            case "s390x" -> "s390x";
            default -> a;
        };
    }

    private static String fileName() { return "windows".equals(os()) ? "kubectl.exe" : "kubectl"; }

    static String normalize(String v) {
        if (v == null || !VERSION.matcher(v.trim()).matches()) throw new KubectlException(400, "Phiên bản không hợp lệ: " + v + " (dạng v1.33.2)");
        v = v.trim();
        return v.startsWith("v") ? v : "v" + v;
    }

    // ------------------------------------------------------------------ what is installed, what runs

    public record Binary(String version, String source, String path) {}

    private List<Binary> installed() {
        List<Binary> out = new ArrayList<>();
        if (!Files.isDirectory(dir)) return out;
        try (var s = Files.list(dir)) {
            s.filter(Files::isDirectory).forEach(d -> {
                Path b = d.resolve(fileName());
                if (Files.isRegularFile(b) && VERSION.matcher(d.getFileName().toString()).matches()) {
                    String src = "download";
                    try { src = Files.readString(d.resolve("source")).strip(); } catch (IOException ignored) { }
                    out.add(new Binary(d.getFileName().toString(), src, b.toString()));
                }
            });
        } catch (IOException e) { log.warn("cannot list {}: {}", dir, e.getMessage()); }
        out.sort(Comparator.comparing((Binary b) -> versionKey(b.version())).reversed());
        return out;
    }

    private static String versionKey(String v) {
        var m = Pattern.compile("v?(\\d+)\\.(\\d+)\\.(\\d+)").matcher(v);
        return m.find() ? String.format("%05d.%05d.%05d", Integer.parseInt(m.group(1)), Integer.parseInt(m.group(2)), Integer.parseInt(m.group(3))) : v;
    }

    private String activeSetting() {
        try { return Files.readString(dir.resolve("active")).strip(); } catch (IOException e) { return null; }
    }

    /** the system kubectl (k8s-studio.kubectl-binary, PATH lookup): path + version, null when there is none */
    private volatile Binary system;
    private volatile long systemAt;

    private Binary system() {
        if (System.currentTimeMillis() - systemAt < 60_000) return system;
        Binary b = null;
        Path p = which(systemBinary);
        if (p != null) {
            String v = probe(p);
            if (v != null) b = new Binary(v, SYSTEM, p.toString());
        }
        system = b; systemAt = System.currentTimeMillis();
        return b;
    }

    private static Path which(String bin) {
        if (bin.contains("/") || bin.contains("\\")) { Path p = Path.of(bin); return Files.isExecutable(p) ? p : null; }
        for (String d : System.getenv().getOrDefault("PATH", "").split(java.io.File.pathSeparator)) {
            if (d.isBlank()) continue;
            for (String n : "windows".equals(os()) ? List.of(bin + ".exe", bin) : List.of(bin)) {
                Path p = Path.of(d, n);
                if (Files.isRegularFile(p) && Files.isExecutable(p)) return p;
            }
        }
        return null;
    }

    /** runs `<bin> version --client -o json`; the gitVersion, or null when it is not a kubectl for this machine */
    static String probe(Path bin) {
        try {
            Process p = new ProcessBuilder(bin.toString(), "version", "--client", "-o", "json").redirectErrorStream(false).start();
            p.getOutputStream().close();
            byte[] out = p.getInputStream().readNBytes(64 << 10);
            if (!p.waitFor(15, TimeUnit.SECONDS)) { p.destroyForcibly(); return null; }
            JsonNode n = JSON.readTree(out);
            String v = n.path("clientVersion").path("gitVersion").asText(null);
            return v != null && VERSION.matcher(v).matches() ? v : null;
        } catch (IOException e) {
            return null;
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
            return null;
        }
    }

    /** the binary the console runs: the chosen one, else the newest installed, else the system one; null = none */
    public Binary active() {
        String a = activeSetting();
        List<Binary> inst = installed();
        if (SYSTEM.equals(a) && system() != null) return system();
        if (a != null) for (Binary b : inst) if (b.version().equals(a)) return b;
        if (!inst.isEmpty()) return inst.get(0);
        return system();
    }

    public String serverVersion() {
        try { return cache.client().getKubernetesVersion().getGitVersion(); } catch (RuntimeException e) { return null; }
    }

    /** latest stable, and latest of the cluster's minor (kubectl supports the API server's minor ± 1) */
    private Map<String, String> remoteVersions(String server) {
        if (System.currentTimeMillis() - remoteAt < 3_600_000 && remoteVersions.containsKey("server:" + server)) return remoteVersions;
        Map<String, String> m = new HashMap<>();
        m.put("server:" + server, "");
        fetchText(DL + "stable.txt").ifPresent(v -> m.put("stable", v));
        var mm = server == null ? null : Pattern.compile("v(\\d+)\\.(\\d+)").matcher(server);
        if (mm != null && mm.find()) fetchText(DL + "stable-" + mm.group(1) + "." + mm.group(2) + ".txt").ifPresent(v -> m.put("serverLatest", v));
        remoteVersions = m; remoteAt = System.currentTimeMillis();
        return m;
    }

    private Optional<String> fetchText(String url) {
        try {
            var r = http.send(HttpRequest.newBuilder(URI.create(url)).timeout(Duration.ofSeconds(8)).GET().build(), HttpResponse.BodyHandlers.ofString());
            String v = r.body() == null ? "" : r.body().strip();
            return r.statusCode() == 200 && VERSION.matcher(v).matches() ? Optional.of(v) : Optional.empty();
        } catch (IOException e) {
            return Optional.empty();
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
            return Optional.empty();
        }
    }

    public Map<String, Object> status(boolean online) {
        Map<String, Object> out = new LinkedHashMap<>();
        Binary a = active();
        String server = serverVersion();
        out.put("active", a);
        out.put("setting", activeSetting());
        out.put("installed", installed());
        out.put("system", system());
        out.put("server", server);
        out.put("platform", os() + "/" + arch());
        out.put("dir", dir.toString());
        out.put("downloads", downloads.values());
        if (online) {
            Map<String, String> r = remoteVersions(server);
            out.put("stable", r.get("stable"));
            out.put("serverLatest", r.get("serverLatest"));
        }
        return out;
    }

    // ------------------------------------------------------------------ changes (admin)

    public void activate(String version) {
        String v = SYSTEM.equals(version) ? SYSTEM : normalize(version);
        if (SYSTEM.equals(v) ? system() == null : installed().stream().noneMatch(b -> b.version().equals(v)))
            throw new KubectlException(404, "Chưa có kubectl " + version);
        write("active", v);
    }

    public void remove(String version) {
        String v = normalize(version);
        Path d = dir.resolve(v).normalize();
        if (!d.startsWith(dir) || !Files.isDirectory(d)) throw new KubectlException(404, "Chưa có kubectl " + v);
        try (var s = Files.walk(d)) {
            for (Path p : s.sorted(Comparator.reverseOrder()).toList()) Files.deleteIfExists(p);
        } catch (IOException e) { throw new KubectlException(500, "Không xoá được " + d + ": " + e.getMessage()); }
        if (v.equals(activeSetting())) { try { Files.deleteIfExists(dir.resolve("active")); } catch (IOException ignored) { } }
    }

    private void write(String name, String text) {
        try {
            Files.createDirectories(dir);
            Files.writeString(dir.resolve(name), text + "\n");
        } catch (IOException e) { throw new KubectlException(500, "Không ghi được " + dir.resolve(name) + ": " + e.getMessage()); }
    }

    /** starts a background download of dl.k8s.io/release/{v}/bin/{os}/{arch}/kubectl; progress in status().downloads */
    public synchronized Map<String, Object> download(String version) {
        String v = normalize(version);
        var cur = downloads.get(v);
        if (cur != null && "running".equals(cur.get("state"))) return cur;
        Map<String, Object> st = new ConcurrentHashMap<>(Map.of("version", v, "state", "running", "bytes", 0L, "total", 0L));
        downloads.put(v, st);
        Thread t = new Thread(() -> {
            try {
                doDownload(v, st);
                st.put("state", "done");
                downloads.remove(v);
            } catch (Exception e) {
                st.put("state", "error");
                st.put("error", e.getMessage() == null ? e.toString() : e.getMessage());
                log.warn("kubectl {} download failed: {}", v, e.getMessage());
            }
        }, "kubectl-download");
        t.setDaemon(true);
        t.start();
        return st;
    }

    private void doDownload(String v, Map<String, Object> st) throws Exception {
        String url = DL + v + "/bin/" + os() + "/" + arch() + "/" + fileName();
        String sum = fetchRaw(url + ".sha256").split("\\s+")[0].toLowerCase(Locale.ROOT);
        if (!sum.matches("[0-9a-f]{64}")) throw new IOException("Không đọc được sha256 của " + url);
        Files.createDirectories(dir);
        Path tmp = Files.createTempFile(dir, ".dl-", ".tmp");
        try {
            var r = http.send(HttpRequest.newBuilder(URI.create(url)).timeout(Duration.ofMinutes(10)).GET().build(), HttpResponse.BodyHandlers.ofInputStream());
            if (r.statusCode() != 200) { r.body().close(); throw new IOException(r.statusCode() == 404 ? "Không có kubectl " + v + " cho " + os() + "/" + arch() : "dl.k8s.io trả về HTTP " + r.statusCode()); }
            st.put("total", r.headers().firstValueAsLong("content-length").orElse(0L));
            MessageDigest md = MessageDigest.getInstance("SHA-256");
            try (InputStream in = r.body(); OutputStream out = Files.newOutputStream(tmp)) {
                byte[] buf = new byte[1 << 16];
                long n = 0;
                for (int k; (k = in.read(buf)) > 0; ) { out.write(buf, 0, k); md.update(buf, 0, k); n += k; st.put("bytes", n); }
            }
            String got = HexFormat.of().formatHex(md.digest());
            if (!got.equals(sum)) throw new IOException("Sai sha256 (tải về " + got.substring(0, 12) + "…, mong đợi " + sum.substring(0, 12) + "…)");
            install(tmp, v, "download");
        } finally {
            Files.deleteIfExists(tmp);
        }
    }

    private String fetchRaw(String url) throws IOException, InterruptedException {
        var r = http.send(HttpRequest.newBuilder(URI.create(url)).timeout(Duration.ofSeconds(20)).GET().build(), HttpResponse.BodyHandlers.ofString());
        if (r.statusCode() != 200) throw new IOException(r.statusCode() == 404 ? "Không có phiên bản này trên dl.k8s.io" : "dl.k8s.io trả về HTTP " + r.statusCode());
        return r.body();
    }

    /** a kubectl binary sent from the browser; its version is read by running it, so a wrong file is refused */
    public Binary upload(InputStream body) {
        Path tmp = null;
        try {
            Files.createDirectories(dir);
            tmp = Files.createTempFile(dir, ".up-", ".tmp");
            long n = 0;
            try (OutputStream out = Files.newOutputStream(tmp)) {
                byte[] buf = new byte[1 << 16];
                for (int k; (k = body.read(buf)) > 0; ) {
                    n += k;
                    if (n > MAX_UPLOAD) throw new KubectlException(413, "File quá lớn (tối đa " + (MAX_UPLOAD >> 20) + " MiB)");
                    out.write(buf, 0, k);
                }
            }
            if (n == 0) throw new KubectlException(400, "File rỗng");
            tmp.toFile().setExecutable(true, true);
            String v = probe(tmp);
            if (v == null) throw new KubectlException(400, "File này không chạy được như kubectl trên máy chủ Kubemap (" + os() + "/" + arch()
                    + "). Hãy tải đúng file binary kubectl cho " + os() + "/" + arch() + ", không phải file nén.");
            return install(tmp, v, "upload");
        } catch (IOException e) {
            throw new KubectlException(500, "Không lưu được file: " + e.getMessage());
        } finally {
            if (tmp != null) try { Files.deleteIfExists(tmp); } catch (IOException ignored) { }
        }
    }

    private Binary install(Path tmp, String v, String source) throws IOException {
        tmp.toFile().setExecutable(true, true);
        String probed = probe(tmp);
        if (probed == null) throw new IOException("kubectl " + v + " tải về không chạy được trên " + os() + "/" + arch());
        Path d = dir.resolve(probed);
        Files.createDirectories(d);
        Path b = d.resolve(fileName());
        Files.move(tmp, b, StandardCopyOption.REPLACE_EXISTING, StandardCopyOption.ATOMIC_MOVE);
        b.toFile().setExecutable(true, false);
        Files.writeString(d.resolve("source"), source + "\n", StandardCharsets.UTF_8);
        log.info("kubectl {} installed ({}) at {}", probed, source, b);
        return new Binary(probed, source, b.toString());
    }

    public static class KubectlException extends RuntimeException {
        final int status;
        public KubectlException(int status, String msg) { super(msg); this.status = status; }
        public int status() { return status; }
    }
}
