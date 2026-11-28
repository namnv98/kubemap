package io.namnv.k8sstudio.registry;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ArrayNode;
import com.fasterxml.jackson.databind.node.ObjectNode;

import java.io.*;
import java.nio.charset.StandardCharsets;
import java.nio.file.*;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.util.*;
import java.util.zip.GZIPInputStream;
import java.util.zip.GZIPOutputStream;

/**
 * Moving images into a registry without docker:
 *  - a tar from "docker save" (legacy layout or the OCI layout of Docker 25+), "podman save --format oci-archive", optionally
 *    gzipped: extracted while it is received, layers gzipped, blobs pushed, then a Docker v2 (or the archive's own OCI) manifest;
 *  - a copy from another registry: manifests and blobs pulled and pushed, multi-arch indexes included.
 * Blobs the destination already holds are skipped. Temporary files live in one directory per transfer, removed at the end.
 */
final class RegistryTransfer {

    private static final ObjectMapper JSON = new ObjectMapper();
    static final String DOCKER_V2 = "application/vnd.docker.distribution.manifest.v2+json";
    private static final Set<String> INDEX_TYPES = Set.of("application/vnd.oci.image.index.v1+json", "application/vnd.docker.distribution.manifest.list.v2+json");
    /** keep this much disk free: a full disk makes the kubelet evict pods (disk pressure) */
    static final long MIN_FREE = 2L << 30;

    private RegistryTransfer() {}

    // ------------------------------------------------------------------ tar upload

    /** what a received archive holds, extracted under dir */
    record Archive(Path dir, List<String> repoTags) {}

    /** read a (gzipped) tar stream into dir: regular files only, names checked, symlinks resolved afterwards */
    static Archive extract(InputStream raw, Path dir, long maxBytes) throws IOException {
        BufferedInputStream bin = new BufferedInputStream(raw, 1 << 16);
        bin.mark(2);
        int b0 = bin.read(), b1 = bin.read();
        bin.reset();
        InputStream in = (b0 == 0x1f && b1 == 0x8b) ? new GZIPInputStream(bin, 1 << 16) : bin;
        Map<String, String> links = new LinkedHashMap<>();
        byte[] hdr = new byte[512];
        String longName = null, paxPath = null;
        long total = 0;
        boolean sawFile = false;
        while (true) {
            if (in.readNBytes(hdr, 0, 512) < 512) break;
            if (isZero(hdr)) break;
            if (!checksumOk(hdr))
                throw new RegistryClient.RegistryException(400, sawFile || !links.isEmpty() ? "File tar bị hỏng giữa chừng (sai checksum header)"
                        : "File không phải tar (.tar / .tar.gz) của docker save / podman save");
            String name = str(hdr, 0, 100);
            String prefix = str(hdr, 345, 155);
            if (!prefix.isEmpty() && "ustar".equals(str(hdr, 257, 5))) name = prefix + "/" + name;
            long size;
            try { size = octal(hdr, 124, 12); } catch (NumberFormatException e) { throw new RegistryClient.RegistryException(400, "File tar bị hỏng (kích thước entry không đọc được)"); }
            char type = (char) hdr[156];
            String link = str(hdr, 157, 100);
            if (type == 'L' || type == 'x' || type == 'g') { // GNU long name / PAX headers: their data names the next entry
                byte[] data = in.readNBytes((int) Math.min(size, 1 << 20));
                skip(in, size - data.length);
                skip(in, pad(size));
                if (type == 'L') longName = new String(data, StandardCharsets.UTF_8).replace("\0", "");
                else if (type == 'x') paxPath = paxValue(new String(data, StandardCharsets.UTF_8), "path");
                continue;
            }
            if (longName != null) { name = longName; longName = null; }
            if (paxPath != null) { name = paxPath; paxPath = null; }
            Path out = safe(dir, name);
            if (type == '0' || type == '\0' || type == '7') {
                if (out == null) { skip(in, size + pad(size)); continue; }
                total += size;
                if (total > maxBytes) throw new RegistryClient.RegistryException(413, "File vượt giới hạn " + (maxBytes >> 20) + " MiB");
                if (Files.getFileStore(dir).getUsableSpace() - size < MIN_FREE)
                    throw new RegistryClient.RegistryException(507, "Ổ đĩa của máy chạy Kubemap sắp đầy (cần giữ trống ≥ 2 GB để k3s không đuổi pod): dọn bớt rồi thử lại");
                Files.createDirectories(out.getParent());
                try (OutputStream o = Files.newOutputStream(out)) { copyN(in, o, size); }
                skip(in, pad(size));
                sawFile = true;
            } else {
                if (type == '2' && out != null) links.put(name, link); // docker save (legacy) links identical layers
                skip(in, size + pad(size));
            }
        }
        if (!sawFile) throw new RegistryClient.RegistryException(400, "File không phải tar của docker save / podman save (không đọc được entry nào)");
        for (var e : links.entrySet()) { // resolve relative to the link's directory
            Path from = safe(dir, e.getKey());
            Path parent = Path.of(e.getKey()).getParent();
            String rel = parent == null ? e.getValue() : parent.resolve(e.getValue()).normalize().toString();
            Path target = safe(dir, rel);
            if (from == null || target == null || !Files.isRegularFile(target) || Files.exists(from)) continue;
            Files.createDirectories(from.getParent());
            try { Files.createLink(from, target); } catch (IOException | UnsupportedOperationException x) { Files.copy(target, from); }
        }
        List<String> tags = new ArrayList<>();
        Path mf = dir.resolve("manifest.json");
        if (Files.isRegularFile(mf)) JSON.readTree(mf.toFile()).path(0).path("RepoTags").forEach(t -> tags.add(t.asText()));
        return new Archive(dir, tags);
    }

    /** push an extracted archive to repo:tag */
    static String pushArchive(Archive a, RegistryClient dst, String repo, String tag, RegistryJobs.Job job) throws IOException {
        Path dir = a.dir();
        Path dockerMf = dir.resolve("manifest.json");
        if (Files.isRegularFile(dockerMf)) {
            JsonNode entry = JSON.readTree(dockerMf.toFile()).path(0);
            if (entry.isMissingNode()) throw new RegistryClient.RegistryException(400, "manifest.json không có image nào");
            Path config = need(dir, entry.path("Config").asText());
            List<Path> layers = new ArrayList<>();
            entry.path("Layers").forEach(l -> layers.add(need(dir, l.asText())));
            // gzip the layers (docker save writes them uncompressed) and push config + layers
            job.current = "nén layer";
            List<Blob> blobs = new ArrayList<>();
            Map<Path, Blob> done = new HashMap<>(); // the same layer file can be listed twice
            for (int i = 0; i < layers.size(); i++) {
                job.current = "nén layer " + (i + 1) + "/" + layers.size();
                blobs.add(done.computeIfAbsent(layers.get(i), l -> gzipped(l, dir)));
            }
            Blob cfg = Blob.of(config);
            List<Blob> all = new ArrayList<>(blobs);
            all.add(0, cfg);
            pushBlobs(dst, repo, all, job);
            ObjectNode m = JSON.createObjectNode();
            m.put("schemaVersion", 2);
            m.put("mediaType", DOCKER_V2);
            m.set("config", desc("application/vnd.docker.container.image.v1+json", cfg));
            ArrayNode ls = m.putArray("layers");
            blobs.forEach(bl -> ls.add(desc("application/vnd.docker.image.rootfs.diff.tar.gzip", bl)));
            job.current = "ghi manifest";
            dst.putManifest(repo, tag, DOCKER_V2, JSON.writeValueAsString(m));
            job.log("Đã ghi manifest " + repo + ":" + tag);
            return "Đã đẩy " + repo + ":" + tag + " (" + blobs.size() + " layer, " + human(job.bytesTotal) + ")";
        }
        Path index = dir.resolve("index.json");
        if (Files.isRegularFile(index)) { // OCI archive (podman save --format oci-archive, skopeo…)
            JsonNode top = JSON.readTree(index.toFile()).path("manifests").path(0);
            if (top.isMissingNode()) throw new RegistryClient.RegistryException(400, "index.json không có image nào");
            pushOciNode(dir, top, dst, repo, tag, job, true);
            return "Đã đẩy " + repo + ":" + tag + " (" + human(job.bytesTotal) + ")";
        }
        throw new RegistryClient.RegistryException(400, "Không thấy manifest.json hoặc index.json: file không phải từ docker save / podman save");
    }

    /** an OCI layout node (index or manifest): push its blobs, then itself (under the tag at the top, by digest below) */
    private static void pushOciNode(Path dir, JsonNode desc, RegistryClient dst, String repo, String tag, RegistryJobs.Job job, boolean top) throws IOException {
        String digest = desc.path("digest").asText();
        Path f = need(dir, "blobs/" + digest.replace(':', '/'));
        String body = Files.readString(f, StandardCharsets.UTF_8);
        JsonNode m = JSON.readTree(body);
        String type = desc.path("mediaType").asText(m.path("mediaType").asText("application/vnd.oci.image.manifest.v1+json"));
        if (m.has("manifests")) {
            for (JsonNode child : m.path("manifests")) {
                if (Files.isRegularFile(dir.resolve("blobs/" + child.path("digest").asText().replace(':', '/'))))
                    pushOciNode(dir, child, dst, repo, tag, job, false);
            }
        } else {
            List<Blob> blobs = new ArrayList<>();
            blobs.add(Blob.of(need(dir, "blobs/" + m.path("config").path("digest").asText().replace(':', '/'))));
            for (JsonNode l : m.path("layers")) blobs.add(Blob.of(need(dir, "blobs/" + l.path("digest").asText().replace(':', '/'))));
            pushBlobs(dst, repo, blobs, job);
        }
        job.current = "ghi manifest";
        dst.putManifest(repo, top ? tag : digest, type, body);
        job.log("Đã ghi manifest " + (top ? repo + ":" + tag : digest.substring(0, 19)));
    }

    // ------------------------------------------------------------------ copy between registries

    /** copy src repo:ref to dst repo:tag; allPlatforms false = only linux/amd64 of a multi-arch image */
    static String copy(RegistryClient src, String srcRepo, String srcRef, RegistryClient dst, String dstRepo, String dstTag,
                       boolean allPlatforms, Path tmp, RegistryJobs.Job job) throws IOException {
        job.current = "đọc manifest nguồn";
        String[] top = src.manifestRaw(srcRepo, srcRef);
        JsonNode m = JSON.readTree(top[1]);
        if (m.has("manifests")) {
            List<JsonNode> children = new ArrayList<>();
            m.path("manifests").forEach(children::add);
            if (!allPlatforms) {
                JsonNode amd = children.stream().filter(c -> "linux".equals(c.path("platform").path("os").asText())
                        && "amd64".equals(c.path("platform").path("architecture").asText())).findFirst()
                        .orElseThrow(() -> new RegistryClient.RegistryException(400, "Image không có bản linux/amd64"));
                String[] one = src.manifestRaw(srcRepo, amd.path("digest").asText());
                copyImage(src, srcRepo, one, dst, dstRepo, dstTag, tmp, job);
                return "Đã copy " + dstRepo + ":" + dstTag + " (linux/amd64, " + human(job.bytesTotal) + ")";
            }
            // planned size first so the bar is meaningful
            List<String[]> manifests = new ArrayList<>();
            for (JsonNode c : children) {
                String[] cm = src.manifestRaw(srcRepo, c.path("digest").asText());
                manifests.add(cm);
                JsonNode cj = JSON.readTree(cm[1]);
                job.bytesTotal += cj.path("config").path("size").asLong();
                for (JsonNode l : cj.path("layers")) job.bytesTotal += l.path("size").asLong();
                job.blobsTotal += 1 + cj.path("layers").size();
            }
            for (int i = 0; i < manifests.size(); i++) {
                String d = children.get(i).path("digest").asText();
                JsonNode p = children.get(i).path("platform");
                job.log("unknown".equals(p.path("os").asText()) ? "Chứng thực đi kèm (SBOM / provenance)"
                        : "Nền tảng " + p.path("os").asText("?") + "/" + p.path("architecture").asText("?") + (p.has("variant") ? "/" + p.path("variant").asText() : ""));
                copyBlobsOf(src, srcRepo, JSON.readTree(manifests.get(i)[1]), dst, dstRepo, tmp, job, false);
                dst.putManifest(dstRepo, d, manifests.get(i)[0], manifests.get(i)[1]);
            }
            job.current = "ghi manifest";
            dst.putManifest(dstRepo, dstTag, top[0], top[1]);
            job.log("Đã ghi index " + dstRepo + ":" + dstTag);
            return "Đã copy " + dstRepo + ":" + dstTag + " (" + children.size() + " manifest, " + human(job.bytesTotal) + ")";
        }
        copyImage(src, srcRepo, top, dst, dstRepo, dstTag, tmp, job);
        return "Đã copy " + dstRepo + ":" + dstTag + " (" + human(job.bytesTotal) + ")";
    }

    private static void copyImage(RegistryClient src, String srcRepo, String[] man, RegistryClient dst, String dstRepo, String tag, Path tmp, RegistryJobs.Job job) throws IOException {
        JsonNode m = JSON.readTree(man[1]);
        if (m.path("schemaVersion").asInt() == 1) throw new RegistryClient.RegistryException(400, "Manifest schema 1 (rất cũ) không copy được");
        copyBlobsOf(src, srcRepo, m, dst, dstRepo, tmp, job, true);
        job.current = "ghi manifest";
        dst.putManifest(dstRepo, tag, man[0], man[1]);
        job.log("Đã ghi manifest " + dstRepo + ":" + tag);
    }

    private static void copyBlobsOf(RegistryClient src, String srcRepo, JsonNode m, RegistryClient dst, String dstRepo, Path tmp, RegistryJobs.Job job, boolean plan) {
        List<JsonNode> descs = new ArrayList<>();
        descs.add(m.path("config"));
        m.path("layers").forEach(l -> { if (!l.has("urls")) descs.add(l); }); // foreign (Windows) layers stay where they are
        if (plan) { for (JsonNode d : descs) job.bytesTotal += d.path("size").asLong(); job.blobsTotal += descs.size(); }
        for (JsonNode d : descs) {
            String digest = d.path("digest").asText();
            long size = d.path("size").asLong();
            String shortD = digest.substring(0, Math.min(19, digest.length()));
            if (dst.hasBlob(dstRepo, digest)) {
                job.blobsDone++; job.blobsSkipped++; job.bytesDone += size;
                job.log("Đã có " + shortD + " (" + human(size) + "), bỏ qua");
                continue;
            }
            Path f = tmp.resolve(digest.replace(':', '_'));
            try {
                if (Files.getFileStore(tmp).getUsableSpace() - size < MIN_FREE)
                    throw new RegistryClient.RegistryException(507, "Ổ đĩa của máy chạy Kubemap sắp đầy (cần giữ trống ≥ 2 GB): dừng để k3s không đuổi pod");
                job.current = "tải " + shortD + " (" + human(size) + ")";
                src.downloadBlob(srcRepo, digest, f);
                job.current = "đẩy " + shortD + " (" + human(size) + ")";
                dst.uploadBlob(dstRepo, digest, f);
                job.blobsDone++; job.bytesDone += size;
                job.log("Đã chuyển " + shortD + " (" + human(size) + ")");
            } catch (IOException e) {
                throw new RegistryClient.RegistryException(500, "Lỗi file tạm: " + e.getMessage());
            } finally {
                try { Files.deleteIfExists(f); } catch (IOException ignored) { /* cleaned with the directory */ }
            }
        }
    }

    // ------------------------------------------------------------------ helpers

    record Blob(Path file, String digest, long size) {
        static Blob of(Path f) {
            try { return new Blob(f, sha256(f), Files.size(f)); }
            catch (IOException e) { throw new RegistryClient.RegistryException(500, "Không đọc được " + f.getFileName() + ": " + e.getMessage()); }
        }
    }

    private static void pushBlobs(RegistryClient dst, String repo, List<Blob> blobs, RegistryJobs.Job job) {
        job.blobsTotal += blobs.size();
        for (Blob b : blobs) job.bytesTotal += b.size();
        Set<String> seen = new HashSet<>();
        for (Blob b : blobs) {
            String shortD = b.digest().substring(0, 19);
            if (!seen.add(b.digest())) { job.blobsDone++; job.bytesDone += b.size(); continue; }
            if (dst.hasBlob(repo, b.digest())) {
                job.blobsDone++; job.blobsSkipped++; job.bytesDone += b.size();
                job.log("Đã có " + shortD + " (" + human(b.size()) + "), bỏ qua");
                continue;
            }
            job.current = "đẩy " + shortD + " (" + human(b.size()) + ")";
            dst.uploadBlob(repo, b.digest(), b.file());
            job.blobsDone++; job.bytesDone += b.size();
            job.log("Đã đẩy " + shortD + " (" + human(b.size()) + ")");
        }
    }

    /** a layer as a gzipped blob (already gzipped layers are used as they are) */
    private static Blob gzipped(Path layer, Path dir) {
        try {
            byte[] head = new byte[2];
            try (InputStream in = Files.newInputStream(layer)) { in.readNBytes(head, 0, 2); }
            if ((head[0] & 0xff) == 0x1f && (head[1] & 0xff) == 0x8b) return Blob.of(layer);
            Path gz = dir.resolve(".gz-" + UUID.randomUUID());
            try (InputStream in = Files.newInputStream(layer); OutputStream out = new GZIPOutputStream(Files.newOutputStream(gz), 1 << 16)) {
                in.transferTo(out);
            }
            Files.delete(layer); // keep the disk use near one copy
            return Blob.of(gz);
        } catch (IOException e) {
            throw new RegistryClient.RegistryException(500, "Không nén được layer: " + e.getMessage());
        }
    }

    private static ObjectNode desc(String type, Blob b) {
        ObjectNode d = JSON.createObjectNode();
        d.put("mediaType", type); d.put("size", b.size()); d.put("digest", b.digest());
        return d;
    }

    static String sha256(Path f) throws IOException {
        try (InputStream in = Files.newInputStream(f)) {
            MessageDigest md = MessageDigest.getInstance("SHA-256");
            byte[] buf = new byte[1 << 16];
            for (int n; (n = in.read(buf)) > 0; ) md.update(buf, 0, n);
            return "sha256:" + HexFormat.of().formatHex(md.digest());
        } catch (NoSuchAlgorithmException e) { throw new IllegalStateException(e); }
    }

    private static Path need(Path dir, String name) {
        Path p = safe(dir, name);
        if (p == null || !Files.isRegularFile(p)) throw new RegistryClient.RegistryException(400, "Trong file thiếu " + name);
        return p;
    }

    /** dir/name, or null when the name would leave dir (absolute, ..) */
    private static Path safe(Path dir, String name) {
        if (name == null || name.isBlank()) return null;
        String n = name.replace('\\', '/');
        while (n.startsWith("./")) n = n.substring(2);
        if (n.startsWith("/") || n.isEmpty()) return null;
        Path p = dir.resolve(n).normalize();
        return p.startsWith(dir) && !p.equals(dir) ? p : null;
    }

    static void deleteTree(Path dir) {
        if (dir == null || !Files.exists(dir)) return;
        try (var w = Files.walk(dir)) {
            w.sorted(Comparator.reverseOrder()).forEach(p -> { try { Files.deleteIfExists(p); } catch (IOException ignored) { /* best effort */ } });
        } catch (IOException ignored) { /* best effort */ }
    }

    static String human(long b) {
        return b < 1024 ? b + " B" : b < 1 << 20 ? String.format("%.1f KiB", b / 1024.0) : b < 1L << 30 ? String.format("%.1f MiB", b / 1048576.0) : String.format("%.2f GiB", b / 1073741824.0);
    }

    /** header checksum: the sum of all 512 bytes with the checksum field counted as spaces */
    private static boolean checksumOk(byte[] h) {
        long want;
        try { want = octal(h, 148, 8); } catch (NumberFormatException e) { return false; }
        long sum = 0;
        for (int i = 0; i < 512; i++) sum += (i >= 148 && i < 156) ? ' ' : (h[i] & 0xff);
        return sum == want;
    }

    private static boolean isZero(byte[] b) { for (byte x : b) if (x != 0) return false; return true; }
    private static String str(byte[] b, int off, int len) {
        int end = off; while (end < off + len && b[end] != 0) end++;
        return new String(b, off, end - off, StandardCharsets.UTF_8);
    }
    private static long octal(byte[] b, int off, int len) {
        if ((b[off] & 0x80) != 0) { long v = 0; for (int i = off + 1; i < off + len; i++) v = (v << 8) | (b[i] & 0xff); return v; } // base-256 (huge files)
        String s = str(b, off, len).trim();
        return s.isEmpty() ? 0 : Long.parseLong(s, 8);
    }
    private static long pad(long size) { return (512 - size % 512) % 512; }
    private static void skip(InputStream in, long n) throws IOException { while (n > 0) { long k = in.skip(n); if (k <= 0) { if (in.read() < 0) return; k = 1; } n -= k; } }
    private static void copyN(InputStream in, OutputStream out, long n) throws IOException {
        byte[] buf = new byte[1 << 16];
        while (n > 0) { int k = in.read(buf, 0, (int) Math.min(buf.length, n)); if (k < 0) throw new EOFException("tar bị cắt ngang"); out.write(buf, 0, k); n -= k; }
    }
    private static String paxValue(String pax, String key) {
        for (String line : pax.split("\n")) { int sp = line.indexOf(' '), eq = line.indexOf('='); if (sp > 0 && eq > sp && line.substring(sp + 1, eq).equals(key)) return line.substring(eq + 1); }
        return null;
    }
}
