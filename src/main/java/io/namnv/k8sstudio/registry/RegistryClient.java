package io.namnv.k8sstudio.registry;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;

import java.io.IOException;
import java.net.URI;
import java.net.URLEncoder;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.util.ArrayList;
import java.util.Base64;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * A small Docker Registry HTTP API v2 client (Distribution, Harbor, Nexus, GitLab, GHCR, Docker Hub…).
 * Auth: Basic first; on a 401 with a {@code Bearer realm=…} challenge, a token is fetched from the realm with the same
 * credentials (or anonymously) and the call is retried. Credentials never leave the server.
 */
final class RegistryClient {

    private static final ObjectMapper JSON = new ObjectMapper();
    private static final Pattern PARAM = Pattern.compile("(\\w+)=\"([^\"]*)\"");
    private static final String MANIFEST_TYPES = String.join(", ",
            "application/vnd.oci.image.index.v1+json", "application/vnd.docker.distribution.manifest.list.v2+json",
            "application/vnd.oci.image.manifest.v1+json", "application/vnd.docker.distribution.manifest.v2+json");

    private final HttpClient http = HttpClient.newBuilder().connectTimeout(Duration.ofSeconds(8))
            .followRedirects(HttpClient.Redirect.NORMAL).build();
    private final HttpClient noRedirect = HttpClient.newBuilder().connectTimeout(Duration.ofSeconds(8)).followRedirects(HttpClient.Redirect.NEVER).build();
    private final String base, user, pass;
    private final boolean dockerHub;
    private String bearer;

    /** host: "ghcr.io", "registry:5000", "https://index.docker.io/v1/" (Docker Hub's auth key; also its web address
     *  hub.docker.com/…, which people paste by mistake) */
    RegistryClient(String host, String user, String pass) {
        String h = host.replaceFirst("^https?://", "").replaceFirst("/.*$", "");
        this.dockerHub = h.equals("index.docker.io") || h.equals("docker.io") || h.equals("hub.docker.com") || h.equals("registry-1.docker.io");
        if (dockerHub) h = "registry-1.docker.io";
        boolean plain = host.startsWith("http://") || h.startsWith("localhost") || h.startsWith("127.") || h.endsWith(".local") || h.endsWith(".localhost");
        this.base = (plain ? "http://" : "https://") + h;
        this.user = user;
        this.pass = pass;
    }

    static final class RegistryException extends RuntimeException {
        final int status;
        RegistryException(int status, String msg) { super(msg); this.status = status; }
    }

    /** repositories (catalog), paged by the registry; Docker Hub has no catalog: its own API lists the account's repos */
    List<String> catalog(int max) {
        if (dockerHub) return hubRepos(max);
        List<String> out = new ArrayList<>();
        String path = "/v2/_catalog?n=" + Math.min(max, 1000);
        while (path != null && out.size() < max) {
            HttpResponse<String> r = send("GET", path, null);
            JsonNode repos = parse(r.body()).path("repositories");
            repos.forEach(n -> out.add(n.asText()));
            path = nextLink(r);
        }
        return out;
    }

    /** Docker Hub: the repositories of the account's namespace (private ones too once logged in), via hub.docker.com */
    private List<String> hubRepos(int max) {
        if (user == null || user.isEmpty())
            throw new RegistryException(400, "Docker Hub không cho liệt kê toàn bộ repo: gõ tên repo (vd library/nginx), hoặc chọn một tài khoản Docker Hub để xem repo của tài khoản đó");
        if (user.contains("@"))
            throw new RegistryException(400, "Username trong Secret là email (" + user + "): Docker Hub cần Docker ID (tên tài khoản, vd nnv98). Tạo lại Secret với --docker-username=<Docker ID>");
        String jwt = hubLogin();
        List<String> out = new ArrayList<>();
        String url = "https://hub.docker.com/v2/repositories/" + enc(user) + "/?page_size=100";
        while (url != null && out.size() < max) {
            HttpRequest.Builder b = HttpRequest.newBuilder(URI.create(url)).timeout(Duration.ofSeconds(20)).GET();
            if (jwt != null) b.header("Authorization", "Bearer " + jwt);
            HttpResponse<String> r = call(b.build());
            if (r.statusCode() == 404) throw new RegistryException(404, "Docker Hub không có tài khoản / namespace " + user);
            if (r.statusCode() >= 300) throw new RegistryException(502, "Docker Hub trả lỗi " + r.statusCode() + " khi liệt kê repo");
            JsonNode d = parse(r.body());
            d.path("results").forEach(x -> out.add(x.path("namespace").asText(user) + "/" + x.path("name").asText()));
            url = d.path("next").isTextual() && !d.path("next").asText().isEmpty() ? d.path("next").asText() : null;
        }
        return out;
    }

    /** Docker Hub's own API (hub.docker.com) wants a JWT from /v2/users/login (password or personal access token); null without a password */
    private String hubJwt;
    private String hubLogin() {
        if (hubJwt != null) return hubJwt;
        String jwt = null;
        if (pass != null && !pass.isEmpty()) {
            String body;
            try { body = JSON.writeValueAsString(Map.of("username", user, "password", pass)); }
            catch (IOException e) { throw new RegistryException(500, "Lỗi tạo yêu cầu đăng nhập"); }
            HttpResponse<String> r = call(HttpRequest.newBuilder(URI.create("https://hub.docker.com/v2/users/login")).timeout(Duration.ofSeconds(20))
                    .header("Content-Type", "application/json").POST(HttpRequest.BodyPublishers.ofString(body)).build());
            if (r.statusCode() == 401 && r.body() != null && r.body().contains("2fa"))
                throw new RegistryException(401, "Tài khoản Docker Hub bật xác thực 2 lớp: dùng Personal Access Token thay cho mật khẩu trong Secret");
            if (r.statusCode() == 401 || r.statusCode() == 403)
                throw new RegistryException(401, "Docker Hub từ chối đăng nhập (" + r.statusCode() + "): kiểm tra Docker ID và mật khẩu / access token trong Secret");
            if (r.statusCode() >= 300) throw new RegistryException(502, "Docker Hub trả lỗi " + r.statusCode() + " khi đăng nhập");
            jwt = parse(r.body()).path("token").asText(null);
        }
        return hubJwt = jwt;
    }

    /** a write call to hub.docker.com (logged in); 2xx or a RegistryException with a readable reason */
    private void hubWrite(String method, String url, String json, String what) {
        if (user == null || user.isEmpty() || pass == null || pass.isEmpty()) throw new RegistryException(403, what + " trên Docker Hub cần tài khoản có mật khẩu / access token");
        String jwt = hubLogin();
        HttpRequest.Builder b = HttpRequest.newBuilder(URI.create(url)).timeout(Duration.ofSeconds(30)).header("Authorization", "Bearer " + jwt);
        if (json != null) b.header("Content-Type", "application/json").method(method, HttpRequest.BodyPublishers.ofString(json));
        else b.method(method, HttpRequest.BodyPublishers.noBody());
        HttpResponse<String> r = call(b.build());
        int s = r.statusCode();
        if (s >= 200 && s < 300) return;
        String why = "";
        try { JsonNode d = JSON.readTree(r.body()); why = d.path("message").asText(d.path("detail").asText(d.path("details").asText(""))); } catch (IOException ignored) { /* not JSON */ }
        String msg = s == 401 || s == 403 ? what + ": tài khoản không có quyền (" + s + "). Access token cần quyền Read & Write / Delete"
                : s == 404 ? what + ": không tìm thấy (404)"
                : s == 400 && r.body() != null && r.body().contains("already exists") ? what + ": đã tồn tại"
                : what + ": Docker Hub trả lỗi " + s;
        throw new RegistryException(s == 401 ? 403 : s >= 500 ? 502 : s, why.isEmpty() ? msg : msg + " · " + why);
    }

    boolean isDockerHub() { return dockerHub; }
    String user() { return user; }

    /** Docker Hub: create a repository in the account's namespace (other registries create a repo on the first push) */
    void hubCreateRepo(String name, boolean priv, String description) {
        if (!dockerHub) throw new RegistryException(400, "Registry này tạo repo khi đẩy image lần đầu (docker push), không có API tạo repo");
        String json;
        try { json = JSON.writeValueAsString(Map.of("namespace", user, "name", name, "is_private", priv, "description", description == null ? "" : description)); }
        catch (IOException e) { throw new RegistryException(500, "Lỗi tạo yêu cầu"); }
        hubWrite("POST", "https://hub.docker.com/v2/repositories/", json, "Tạo repo " + user + "/" + name);
    }

    private HttpResponse<String> call(HttpRequest req) {
        try { return http.send(req, HttpResponse.BodyHandlers.ofString(StandardCharsets.UTF_8)); }
        catch (IOException e) { throw new RegistryException(502, "Không kết nối được tới " + req.uri().getHost() + ": " + e.getMessage()); }
        catch (InterruptedException e) { Thread.currentThread().interrupt(); throw new RegistryException(500, "Bị ngắt"); }
    }

    List<String> tags(String repo) {
        List<String> out = new ArrayList<>();
        String path = "/v2/" + repo + "/tags/list?n=1000";
        while (path != null) {
            HttpResponse<String> r = send("GET", path, null);
            parse(r.body()).path("tags").forEach(n -> out.add(n.asText()));
            path = nextLink(r);
        }
        return out;
    }

    /** digest, media type, total size and platforms of one tag */
    Map<String, Object> manifest(String repo, String ref) {
        HttpResponse<String> r = send("GET", "/v2/" + repo + "/manifests/" + ref, MANIFEST_TYPES);
        JsonNode m = parse(r.body());
        Map<String, Object> out = new LinkedHashMap<>();
        out.put("digest", r.headers().firstValue("Docker-Content-Digest").orElse(""));
        String type = m.path("mediaType").asText(r.headers().firstValue("Content-Type").orElse(""));
        out.put("mediaType", type);
        JsonNode image = m;
        if (m.has("manifests")) { // a multi-arch index: platforms (not attestations "unknown/unknown"); size and date of the first one
            List<String> platforms = new ArrayList<>();
            JsonNode first = null;
            for (JsonNode x : m.path("manifests")) {
                JsonNode p = x.path("platform");
                if (!p.has("os") || "unknown".equals(p.path("os").asText())) continue;
                String v = p.path("variant").asText("");
                platforms.add(p.path("os").asText() + "/" + p.path("architecture").asText() + (v.isEmpty() ? "" : "/" + v));
                if (first == null || "amd64".equals(p.path("architecture").asText()) && !"amd64".equals(first.path("platform").path("architecture").asText())) first = x;
            }
            out.put("platforms", platforms);
            image = null;
            if (first != null) {
                try { image = parse(send("GET", "/v2/" + repo + "/manifests/" + first.path("digest").asText(), MANIFEST_TYPES).body());
                    out.put("sizePlatform", first.path("platform").path("os").asText() + "/" + first.path("platform").path("architecture").asText()); }
                catch (RegistryException e) { /* size unknown */ }
            }
        }
        if (image != null && image.has("layers")) {
            long size = 0; // compressed layers, as Docker Hub / registry UIs show it (the small config blob left out)
            for (JsonNode l : image.path("layers")) size += l.path("size").asLong();
            out.put("size", size);
            out.put("layers", image.path("layers").size());
        }
        // build date and platform from the image config (a single-platform manifest doesn't name its platform)
        JsonNode cfg = image == null ? null : config(repo, image);
        String created = cfg == null ? "" : cfg.path("created").asText("");
        out.put("created", created.isEmpty() ? null : created);
        if (cfg != null && !out.containsKey("platforms") && cfg.has("os"))
            out.put("platform", cfg.path("os").asText() + "/" + cfg.path("architecture").asText() + (cfg.hasNonNull("variant") ? "/" + cfg.path("variant").asText() : ""));
        return out;
    }

    /** build date from an image manifest's config blob; null when the registry won't serve it */
    private JsonNode config(String repo, JsonNode m) {
        try {
            String cfg = m.path("config").path("digest").asText("");
            return cfg.isEmpty() ? null : parse(send("GET", "/v2/" + repo + "/blobs/" + cfg, null).body());
        } catch (RegistryException e) {
            return null;
        }
    }

    /** delete a manifest by digest (the registry must allow deletes, e.g. REGISTRY_STORAGE_DELETE_ENABLED=true) */
    void delete(String repo, String digest) {
        send("DELETE", "/v2/" + repo + "/manifests/" + digest, MANIFEST_TYPES);
    }

    /** delete one tag: Docker Hub by its API (only that tag); elsewhere the manifest by digest (every tag on it goes). The digest, or "" */
    String deleteTag(String repo, String tag) {
        if (dockerHub) { hubWrite("DELETE", "https://hub.docker.com/v2/repositories/" + repo + "/tags/" + enc(tag) + "/", null, "Xoá tag " + tag); return ""; }
        String digest = String.valueOf(manifest(repo, tag).get("digest"));
        if (digest.isBlank()) throw new RegistryException(502, "Registry không trả digest của tag này");
        delete(repo, digest);
        return digest;
    }

    /** delete a whole repository: Docker Hub by its API; elsewhere every manifest its tags point to. Number of manifests deleted */
    int deleteRepo(String repo) {
        if (dockerHub) { hubWrite("DELETE", "https://hub.docker.com/v2/repositories/" + repo + "/", null, "Xoá repo " + repo); return -1; }
        java.util.Set<String> digests = new java.util.LinkedHashSet<>();
        for (String t : tags(repo)) {
            String d = String.valueOf(manifest(repo, t).get("digest"));
            if (!d.isBlank()) digests.add(d);
        }
        for (String d : digests) delete(repo, d);
        return digests.size();
    }

    /** a new tag on an existing image: the manifest is written again under the new name (no layer is copied) */
    void retag(String repo, String from, String to) {
        HttpResponse<String> r = send("GET", "/v2/" + repo + "/manifests/" + from, MANIFEST_TYPES);
        String type = r.headers().firstValue("Content-Type").orElse("application/vnd.docker.distribution.manifest.v2+json");
        send("PUT", "/v2/" + repo + "/manifests/" + to, null, type, r.body());
    }

    /** what the account may do on a repo. Token registries (Docker Hub, Harbor, GitLab, distribution…): the actions the
     *  token server grants when asked for pull,push,delete (JWT "access" claim). Basic-auth registries (Nexus…): unknown (null) */
    Map<String, Object> access(String repo) {
        Map<String, Object> out = new LinkedHashMap<>();
        out.put("pull", null); out.put("push", null); out.put("delete", null); out.put("mode", "unknown");
        HttpResponse<String> r = once("GET", "/v2/", null, null, null);
        String ch = r.headers().firstValue("WWW-Authenticate").orElse("");
        if (!ch.regionMatches(true, 0, "Bearer", 0, 6)) {
            if (r.statusCode() == 401) throw new RegistryException(401, "Registry từ chối tài khoản (401): kiểm tra username / mật khẩu trong Secret");
            out.put("mode", "basic"); // the registry trusts the login itself; per-repo rights only show when an action is refused
            return out;
        }
        Map<String, String> p = params(ch);
        p.put("scope", "repository:" + repo + ":pull,push,delete");
        String tok = token(p);
        String[] parts = tok.split("\\.");
        if (parts.length < 2) return out; // opaque token (GHCR…): rights not readable
        try {
            JsonNode claims = JSON.readTree(java.util.Base64.getUrlDecoder().decode(parts[1]));
            java.util.Set<String> acts = new java.util.HashSet<>();
            claims.path("access").forEach(a -> { if (repo.equals(a.path("name").asText())) a.path("actions").forEach(x -> acts.add(x.asText())); });
            out.put("mode", "token");
            out.put("pull", acts.contains("pull") || acts.contains("*"));
            out.put("push", acts.contains("push") || acts.contains("*"));
            // Docker Hub deletes through its own API: the namespace owner may, whatever the token says
            out.put("delete", acts.contains("delete") || acts.contains("*") || (dockerHub && user != null && repo.startsWith(user + "/") && acts.contains("push")));
        } catch (IOException | IllegalArgumentException e) { /* not a JWT */ }
        return out;
    }

    // ------------------------------------------------------------------ blobs and raw manifests (push / copy)

    /** a manifest exactly as stored (its bytes decide its digest): [content type, body, digest] */
    String[] manifestRaw(String repo, String ref) {
        HttpResponse<String> r = send("GET", "/v2/" + repo + "/manifests/" + ref, MANIFEST_TYPES);
        return new String[] { r.headers().firstValue("Content-Type").orElse("application/vnd.docker.distribution.manifest.v2+json"), r.body(),
                r.headers().firstValue("Docker-Content-Digest").orElse("") };
    }

    void putManifest(String repo, String ref, String contentType, String body) {
        send("PUT", "/v2/" + repo + "/manifests/" + ref, null, contentType, body);
    }

    /** what software serves this registry, from the /v2/ answer (for the "free disk space" guide) */
    Map<String, Object> info() {
        // only the headers of the first answer matter (a 401 challenge says who serves it): no token, no login
        HttpResponse<Void> r;
        try { r = http.send(HttpRequest.newBuilder(URI.create(base + "/v2/")).timeout(Duration.ofSeconds(15)).GET().build(), HttpResponse.BodyHandlers.discarding()); }
        catch (IOException e) { throw new RegistryException(502, "Không kết nối được tới " + base + ": " + e.getMessage()); }
        catch (InterruptedException e) { Thread.currentThread().interrupt(); throw new RegistryException(500, "Bị ngắt"); }
        String server = r.headers().firstValue("Server").orElse("");
        String ch = r.headers().firstValue("WWW-Authenticate").orElse("");
        String host = URI.create(base).getHost();
        String kind = dockerHub ? "dockerhub"
                : server.startsWith("Nexus/") ? "nexus"
                : ch.contains("/service/token") || ch.contains("harbor-registry") ? "harbor"
                : ch.contains("/jwt/auth") ? "gitlab"
                : host.equals("ghcr.io") ? "ghcr"
                : host.equals("quay.io") ? "quay"
                : host.endsWith(".amazonaws.com") ? "ecr"
                : host.endsWith(".azurecr.io") ? "acr"
                : host.endsWith("-docker.pkg.dev") || host.endsWith("gcr.io") ? "gcp"
                : r.headers().firstValue("Docker-Distribution-Api-Version").isPresent() ? "distribution" : "unknown";
        Map<String, Object> out = new LinkedHashMap<>();
        out.put("kind", kind);
        out.put("server", server);
        out.put("host", host);
        out.put("address", URI.create(base).getAuthority()); // with the port
        out.put("url", base);
        return out;
    }

    /** a tag's manifest digest from a HEAD (cheap: no body); "" when the registry doesn't send it */
    String digestOf(String repo, String tag) {
        HttpResponse<Void> r = exchange("HEAD", "/v2/" + repo + "/manifests/" + tag, MANIFEST_TYPES, null, null, HttpResponse.BodyHandlers.discarding(), Duration.ofSeconds(30), http);
        if (r.statusCode() == 404) throw new RegistryException(404, "Không có tag " + tag);
        if (r.statusCode() >= 300) throw status(r.statusCode(), "", "Đọc digest của " + tag);
        return r.headers().firstValue("Docker-Content-Digest").orElse("");
    }

    /** does the registry already hold this blob in that repo? */
    boolean hasBlob(String repo, String digest) {
        HttpResponse<Void> r = exchange("HEAD", "/v2/" + repo + "/blobs/" + digest, null, null, null, HttpResponse.BodyHandlers.discarding(), Duration.ofSeconds(30), http);
        if (r.statusCode() == 200) return true;
        if (r.statusCode() == 404) return false;
        if (r.statusCode() == 401) throw new RegistryException(401, "Registry từ chối tài khoản khi kiểm tra blob (401)");
        if (r.statusCode() == 403) throw new RegistryException(403, "Tài khoản không có quyền trên repo " + repo + " (403)");
        return false;
    }

    /** upload one blob in a single PUT (start an upload session, then PUT the file with its digest) */
    void uploadBlob(String repo, String digest, java.nio.file.Path file) {
        HttpResponse<String> start = exchange("POST", "/v2/" + repo + "/blobs/uploads/", null, null, null,
                HttpResponse.BodyHandlers.ofString(), Duration.ofSeconds(60), http);
        if (start.statusCode() != 202) throw status(start.statusCode(), start.body(), "Mở phiên upload blob");
        String loc = start.headers().firstValue("Location").orElseThrow(() -> new RegistryException(502, "Registry không trả địa chỉ upload (Location)"));
        String url = (loc.contains("?") ? loc + "&" : loc + "?") + "digest=" + enc(digest);
        HttpResponse<String> put = exchange("PUT", url, null, "application/octet-stream", () -> {
            try { return HttpRequest.BodyPublishers.ofFile(file); } catch (java.io.FileNotFoundException e) { throw new RegistryException(500, "Mất file tạm " + file); }
        }, HttpResponse.BodyHandlers.ofString(), Duration.ofMinutes(60), http);
        if (put.statusCode() != 201 && put.statusCode() != 204) throw status(put.statusCode(), put.body(), "Upload blob " + digest.substring(0, Math.min(19, digest.length())));
    }

    /** download one blob to a file and check its sha256; redirects (S3, CDN) are followed without our credentials */
    void downloadBlob(String repo, String digest, java.nio.file.Path to) {
        HttpResponse<java.io.InputStream> r = exchange("GET", "/v2/" + repo + "/blobs/" + digest, null, null, null,
                HttpResponse.BodyHandlers.ofInputStream(), Duration.ofMinutes(60), noRedirect);
        for (int hops = 0; r.statusCode() / 100 == 3 && hops < 5; hops++) {
            String loc = r.headers().firstValue("Location").orElseThrow(() -> new RegistryException(502, "Redirect không có Location"));
            try { r.body().close(); } catch (IOException ignored) { /* drained */ }
            URI next = URI.create(base + "/").resolve(loc);
            r = rawGet(next, sameHost(next));
        }
        if (r.statusCode() != 200) {
            String body = "";
            try (var in = r.body()) { body = new String(in.readNBytes(4096), StandardCharsets.UTF_8); } catch (IOException ignored) { /* none */ }
            throw status(r.statusCode(), body, "Tải blob " + digest.substring(0, Math.min(19, digest.length())));
        }
        try (var in = r.body(); var out = java.nio.file.Files.newOutputStream(to)) {
            java.security.MessageDigest md = java.security.MessageDigest.getInstance("SHA-256");
            byte[] buf = new byte[1 << 16];
            for (int n; (n = in.read(buf)) > 0; ) { md.update(buf, 0, n); out.write(buf, 0, n); }
            String got = "sha256:" + java.util.HexFormat.of().formatHex(md.digest());
            if (digest.startsWith("sha256:") && !got.equals(digest)) throw new RegistryException(502, "Blob tải về sai digest (" + got + " ≠ " + digest + ")");
        } catch (IOException e) {
            throw new RegistryException(502, "Lỗi khi tải blob: " + e.getMessage());
        } catch (java.security.NoSuchAlgorithmException e) {
            throw new IllegalStateException(e);
        }
    }

    private HttpResponse<java.io.InputStream> rawGet(URI uri, boolean auth) {
        HttpRequest.Builder b = HttpRequest.newBuilder(uri).timeout(Duration.ofMinutes(60)).GET();
        if (auth) authHeader(b);
        try { return noRedirect.send(b.build(), HttpResponse.BodyHandlers.ofInputStream()); }
        catch (IOException e) { throw new RegistryException(502, "Không kết nối được tới " + uri.getHost() + ": " + e.getMessage()); }
        catch (InterruptedException e) { Thread.currentThread().interrupt(); throw new RegistryException(500, "Bị ngắt"); }
    }

    private RegistryException status(int s, String body, String what) {
        String detail = errorsOf(body == null ? "" : body);
        String msg = s == 401 ? what + ": registry từ chối tài khoản (401)" : s == 403 ? what + ": tài khoản không có quyền ghi (403)"
                : s == 404 ? what + ": không tìm thấy (404)" : s == 413 ? what + ": file quá lớn so với giới hạn của registry / proxy (413)" : what + ": registry trả lỗi " + s;
        return new RegistryException(s == 401 ? 502 : s >= 500 ? 502 : s, detail.isEmpty() ? msg : msg + " · " + detail);
    }

    private boolean sameHost(URI u) { return u.getHost() != null && u.getHost().equalsIgnoreCase(URI.create(base).getHost()); }

    private void authHeader(HttpRequest.Builder b) {
        if (bearer != null) b.header("Authorization", "Bearer " + bearer);
        else if (user != null && !user.isEmpty()) b.header("Authorization", "Basic " + basic());
    }

    /** one call with the registry's auth (a Bearer challenge gets a token and one retry); credentials only go to the registry's own host */
    private <T> HttpResponse<T> exchange(String method, String pathOrUrl, String accept, String contentType,
                                         java.util.function.Supplier<HttpRequest.BodyPublisher> body, HttpResponse.BodyHandler<T> handler,
                                         Duration timeout, HttpClient client) {
        URI uri = pathOrUrl.startsWith("http") ? URI.create(pathOrUrl) : URI.create(base).resolve(pathOrUrl);
        for (int attempt = 0; ; attempt++) {
            HttpRequest.Builder b = HttpRequest.newBuilder(uri).timeout(timeout).method(method, body == null ? HttpRequest.BodyPublishers.noBody() : body.get());
            if (accept != null) b.header("Accept", accept);
            if (contentType != null) b.header("Content-Type", contentType);
            if (sameHost(uri)) authHeader(b);
            HttpResponse<T> r;
            try { r = client.send(b.build(), handler); }
            catch (IOException e) { throw new RegistryException(502, "Không kết nối được tới " + uri.getHost() + ": " + e.getMessage()); }
            catch (InterruptedException e) { Thread.currentThread().interrupt(); throw new RegistryException(500, "Bị ngắt"); }
            String ch = r.headers().firstValue("WWW-Authenticate").orElse("");
            if (r.statusCode() == 401 && attempt == 0 && ch.regionMatches(true, 0, "Bearer", 0, 6)) {
                if (r.body() instanceof java.io.InputStream in) try { in.close(); } catch (IOException ignored) { /* drained */ }
                bearer = token(ch);
                continue;
            }
            return r;
        }
    }

    // ------------------------------------------------------------------ http + auth

    private HttpResponse<String> send(String method, String path, String accept) { return send(method, path, accept, null, null); }

    private HttpResponse<String> send(String method, String path, String accept, String contentType, String body) {
        HttpResponse<String> r = once(method, path, accept, contentType, body);
        if (r.statusCode() == 401) {
            String ch = r.headers().firstValue("WWW-Authenticate").orElse("");
            if (ch.regionMatches(true, 0, "Bearer", 0, 6)) { bearer = token(ch); r = once(method, path, accept, contentType, body); }
        }
        int s = r.statusCode();
        if (s >= 200 && s < 300) return r;
        String resp = r.body() == null ? "" : r.body();
        String msg = s == 401 ? "Registry từ chối đăng nhập (401): kiểm tra tài khoản trong Secret"
                : s == 403 ? "Tài khoản không có quyền với thao tác này (403)"
                : s == 404 ? "Không tìm thấy (404): registry không hỗ trợ API này hoặc repo / tag không tồn tại"
                : s == 405 ? "Registry không cho phép thao tác này (405): việc xoá image có thể đang bị tắt"
                : "Registry trả lỗi " + s;
        String detail = errorsOf(resp);
        throw new RegistryException(s >= 500 ? 502 : s, detail.isEmpty() ? msg : msg + " · " + detail);
    }

    private HttpResponse<String> once(String method, String path, String accept, String contentType, String body) {
        HttpRequest.Builder b = HttpRequest.newBuilder(URI.create(base + path)).timeout(Duration.ofSeconds(20))
                .method(method, body == null ? HttpRequest.BodyPublishers.noBody() : HttpRequest.BodyPublishers.ofString(body, StandardCharsets.UTF_8));
        if (accept != null) b.header("Accept", accept);
        if (contentType != null) b.header("Content-Type", contentType);
        if (bearer != null) b.header("Authorization", "Bearer " + bearer);
        else if (user != null && !user.isEmpty()) b.header("Authorization", "Basic " + basic());
        try {
            return http.send(b.build(), HttpResponse.BodyHandlers.ofString(StandardCharsets.UTF_8));
        } catch (IOException e) {
            throw new RegistryException(502, "Không kết nối được tới " + base + ": " + e.getMessage());
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
            throw new RegistryException(500, "Bị ngắt");
        }
    }

    private String token(String challenge) { return token(params(challenge)); }

    private static Map<String, String> params(String challenge) {
        Map<String, String> p = new LinkedHashMap<>();
        Matcher m = PARAM.matcher(challenge);
        while (m.find()) p.put(m.group(1), m.group(2));
        return p;
    }

    private String token(Map<String, String> p) {
        String realm = p.get("realm");
        if (realm == null) throw new RegistryException(401, "Registry yêu cầu token nhưng không cho biết nơi lấy");
        StringBuilder q = new StringBuilder(realm).append(realm.contains("?") ? "&" : "?");
        if (p.containsKey("service")) q.append("service=").append(enc(p.get("service"))).append('&');
        if (p.containsKey("scope")) q.append("scope=").append(enc(p.get("scope")));
        HttpRequest.Builder b = HttpRequest.newBuilder(URI.create(q.toString())).timeout(Duration.ofSeconds(15)).GET();
        if (user != null && !user.isEmpty()) b.header("Authorization", "Basic " + basic());
        try {
            HttpResponse<String> r = http.send(b.build(), HttpResponse.BodyHandlers.ofString());
            if (r.statusCode() == 401 || r.statusCode() == 403)
                throw new RegistryException(401, "Registry từ chối tài khoản (" + r.statusCode() + " từ " + realm + "): kiểm tra username / mật khẩu (Docker Hub: Docker ID + access token)");
            if (r.statusCode() >= 300) {
                String why = errorsOf(r.body());
                if (why.isEmpty()) try { why = JSON.readTree(r.body()).path("details").asText(""); } catch (IOException ignored) { /* not JSON */ }
                throw new RegistryException(502, "Máy chủ token " + realm + " từ chối yêu cầu (" + r.statusCode() + ")" + (why.isEmpty() ? "" : ": " + why));
            }
            JsonNode t = parse(r.body());
            String tok = t.path("token").asText(t.path("access_token").asText(""));
            if (tok.isEmpty()) throw new RegistryException(401, "Máy chủ token không trả token");
            return tok;
        } catch (IOException e) {
            throw new RegistryException(502, "Không kết nối được tới máy chủ token: " + e.getMessage());
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
            throw new RegistryException(500, "Bị ngắt");
        }
    }

    private String basic() {
        return Base64.getEncoder().encodeToString((user + ":" + (pass == null ? "" : pass)).getBytes(StandardCharsets.UTF_8));
    }

    private static String enc(String s) { return URLEncoder.encode(s, StandardCharsets.UTF_8); }

    /** Link: </v2/_catalog?last=x&n=100>; rel="next" */
    private static String nextLink(HttpResponse<String> r) {
        String l = r.headers().firstValue("Link").orElse("");
        Matcher m = Pattern.compile("<([^>]+)>\\s*;\\s*rel=\"?next").matcher(l);
        return m.find() ? m.group(1) : null;
    }

    private static JsonNode parse(String body) {
        try { return JSON.readTree(body == null || body.isBlank() ? "{}" : body); }
        catch (IOException e) { throw new RegistryException(502, "Registry trả nội dung không đọc được"); }
    }

    private static String errorsOf(String body) {
        try {
            JsonNode e = JSON.readTree(body).path("errors");
            List<String> out = new ArrayList<>();
            e.forEach(x -> out.add(x.path("message").asText(x.path("code").asText())));
            return String.join("; ", out);
        } catch (IOException ex) { return ""; }
    }
}
