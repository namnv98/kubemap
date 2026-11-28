package io.namnv.k8sstudio.registry;

import com.fasterxml.jackson.core.type.TypeReference;
import com.fasterxml.jackson.databind.ObjectMapper;
import io.fabric8.kubernetes.api.model.ContainerStatus;
import io.fabric8.kubernetes.api.model.Pod;
import io.fabric8.kubernetes.api.model.Secret;
import io.namnv.k8sstudio.actions.AuditLog;
import io.namnv.k8sstudio.graph.ClusterCache;
import jakarta.annotation.PreDestroy;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.stereotype.Component;

import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.time.*;
import java.util.*;
import java.util.concurrent.Executors;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.TimeUnit;
import java.util.regex.Pattern;
import java.util.stream.Stream;

/**
 * Tag cleanup by rule, per repository: keep the N newest images (by build date), optionally only delete images older
 * than D days, only consider tags matching a pattern, never delete protected tags, tags the cluster's pods run, or tags
 * whose build date can't be read. Registries delete by digest, so an image goes only when every tag on it is to go.
 * Rules are saved in the data directory and run every day at a set time (cluster-wide, as the rule's account).
 */
@Component
public class RegistryCleanup {

    private static final Logger log = LoggerFactory.getLogger(RegistryCleanup.class);
    private static final ObjectMapper JSON = new ObjectMapper();
    static final String DEFAULT_PROTECT = "^(latest|stable|main|master|prod|production)$";

    public record Rule(String id, String server, String namespace, String secret, String repo,
                       int keepLast, int olderThanDays, String match, String protect, boolean protectInUse,
                       boolean enabled, String lastRun, String lastResult) {
        Rule withRun(String when, String result) {
            return new Rule(id, server, namespace, secret, repo, keepLast, olderThanDays, match, protect, protectInUse, enabled, when, result);
        }
    }

    /** one tag of the plan: keep or delete, and why */
    public record Row(String repo, String tag, String digest, String created, boolean delete, String reason) {}
    public record Plan(List<Row> rows, int deleteTags, int deleteImages, int keepTags, boolean perTag, List<String> repos) {}

    /** "camdo/prod/*", "*": a rule for every repo matching it ('*' = any characters, '/' included) */
    static boolean isPattern(String repo) { return repo != null && repo.contains("*"); }
    static Pattern glob(String repo) {
        StringBuilder b = new StringBuilder("^");
        for (char ch : repo.toCharArray()) b.append(ch == '*' ? ".*" : Pattern.quote(String.valueOf(ch)));
        return Pattern.compile(b.append('$').toString());
    }

    private final ClusterCache cache;
    private final AuditLog audit;
    private final RegistryJobs jobs;
    private final Path file;
    private final LocalTime at;
    private final ScheduledExecutorService timer = Executors.newSingleThreadScheduledExecutor(r -> {
        Thread t = new Thread(r, "registry-cleanup");
        t.setDaemon(true);
        return t;
    });

    public RegistryCleanup(ClusterCache cache, AuditLog audit, RegistryJobs jobs,
                           @Value("${k8s-studio.data-dir:${user.home}/.k8s-studio}") String dataDir,
                           @Value("${k8s-studio.registry.cleanup-at:03:00}") String at) {
        this.cache = cache;
        this.audit = audit;
        this.jobs = jobs;
        this.file = Path.of(dataDir, "registry-cleanup.json");
        this.at = LocalTime.parse(at);
        scheduleNext();
    }

    @PreDestroy
    void stop() { timer.shutdownNow(); }

    // ------------------------------------------------------------------ rules on disk

    synchronized List<Rule> rules() {
        if (!Files.exists(file)) return new ArrayList<>();
        try { return new ArrayList<>(JSON.readValue(file.toFile(), new TypeReference<List<Rule>>() {})); }
        catch (IOException e) { log.warn("cannot read {}: {}", file, e.getMessage()); return new ArrayList<>(); }
    }

    private synchronized void write(List<Rule> rules) {
        try {
            Files.createDirectories(file.getParent());
            Path tmp = file.resolveSibling(file.getFileName() + ".tmp");
            JSON.writerWithDefaultPrettyPrinter().writeValue(tmp.toFile(), rules);
            Files.move(tmp, file, java.nio.file.StandardCopyOption.REPLACE_EXISTING, java.nio.file.StandardCopyOption.ATOMIC_MOVE);
        } catch (IOException e) {
            throw new RegistryClient.RegistryException(500, "Không lưu được quy tắc vào " + file + ": " + e.getMessage());
        }
    }

    /** add or replace (same account + repo = same rule) */
    synchronized Rule save(Rule r) {
        validate(r);
        List<Rule> all = rules();
        Rule old = all.stream().filter(x -> same(x, r)).findFirst().orElse(null);
        Rule n = new Rule(old != null ? old.id() : UUID.randomUUID().toString().substring(0, 8), r.server(), r.namespace(), r.secret(), r.repo(),
                r.keepLast(), r.olderThanDays(), blank(r.match()), blank(r.protect()), r.protectInUse(), r.enabled(),
                old != null ? old.lastRun() : null, old != null ? old.lastResult() : null);
        all.removeIf(x -> same(x, r));
        all.add(n);
        write(all);
        return n;
    }

    synchronized void delete(String id) {
        List<Rule> all = rules();
        if (!all.removeIf(x -> x.id().equals(id))) throw new RegistryClient.RegistryException(404, "Không có quy tắc " + id);
        write(all);
    }

    private synchronized void recordRun(Rule r, String result) {
        List<Rule> all = rules();
        for (int i = 0; i < all.size(); i++) if (all.get(i).id().equals(r.id())) all.set(i, all.get(i).withRun(Instant.now().toString(), result));
        write(all);
    }

    private static boolean same(Rule a, Rule b) {
        return Objects.equals(a.server(), b.server()) && Objects.equals(a.namespace(), b.namespace()) && Objects.equals(a.secret(), b.secret()) && Objects.equals(a.repo(), b.repo());
    }

    static void validate(Rule r) {
        if (r.repo() == null || !(r.repo().matches("[a-z0-9]+(?:[._/-][a-z0-9]+)*") || r.repo().matches("[a-z0-9._/*-]{1,200}") && r.repo().contains("*")))
            throw new RegistryClient.RegistryException(400, "Repo không hợp lệ: tên repo, hoặc mẫu có * (vd camdo/prod/*)");
        if (r.keepLast() < 1 || r.keepLast() > 10000) throw new RegistryClient.RegistryException(400, "Số image giữ lại phải từ 1 trở lên: quy tắc không bao giờ xoá sạch repo");
        if (r.olderThanDays() < 0 || r.olderThanDays() > 36500) throw new RegistryClient.RegistryException(400, "Số ngày không hợp lệ");
        for (String re : new String[] { r.match(), r.protect() }) {
            if (re == null || re.isBlank()) continue;
            try { Pattern.compile(re); } catch (RuntimeException e) { throw new RegistryClient.RegistryException(400, "Mẫu tag không hợp lệ: " + re); }
        }
    }

    private static String blank(String s) { return s == null || s.isBlank() ? null : s.trim(); }

    // ------------------------------------------------------------------ the plan

    /** what the rule would do now on the registry (nothing is deleted here); a pattern rule covers every matching repo */
    Plan plan(RegistryClient c, Rule r, RegistryJobs.Job job) {
        List<String> repos;
        if (isPattern(r.repo())) {
            job.current = "đọc danh sách repo";
            Pattern g = glob(r.repo());
            repos = c.catalog(5000).stream().filter(x -> g.matcher(x).matches()).sorted().toList();
            if (repos.size() > 200) throw new RegistryClient.RegistryException(400, "Mẫu " + r.repo() + " khớp " + repos.size() + " repo: tối đa 200 mỗi lần, hãy thu hẹp mẫu");
            job.log("Mẫu " + r.repo() + " khớp " + repos.size() + " repo");
        } else repos = List.of(r.repo());
        List<Row> rows = new ArrayList<>();
        int dt = 0, di = 0, kt = 0;
        for (String repo : repos) {
            Plan p = planRepo(c, r, repo, job);
            rows.addAll(p.rows()); dt += p.deleteTags(); di += p.deleteImages(); kt += p.keepTags();
            if (repos.size() > 1) job.log(repo + ": xoá " + p.deleteTags() + " tag, giữ " + p.keepTags());
        }
        return new Plan(rows, dt, di, kt, c.isDockerHub(), repos);
    }

    private Plan planRepo(RegistryClient c, Rule r, String repo, RegistryJobs.Job job) {
        Pattern match = r.match() == null ? null : Pattern.compile(r.match());
        Pattern protect = Pattern.compile(r.protect() == null ? DEFAULT_PROTECT : r.protect());
        job.current = "đọc tag của " + repo;
        List<String> tags = c.tags(repo);
        if (tags.size() > 3000) throw new RegistryClient.RegistryException(400, "Repo " + repo + " có " + tags.size() + " tag: quá nhiều để xét một lần (tối đa 3000)");
        Set<String>[] inUse = inUse(c, r.server(), repo);
        // digest and build date of each image (one manifest read per image, not per tag)
        Map<String, String> digestOf = new LinkedHashMap<>();
        Map<String, String> createdOf = new HashMap<>();
        Map<String, List<String>> tagsOf = new LinkedHashMap<>();
        job.blobsTotal = tags.size(); job.blobsDone = 0;
        for (String t : tags) {
            job.current = "đọc " + repo + ":" + t;
            String d = c.digestOf(repo, t);
            if (d.isBlank()) d = "?" + t; // no digest from the registry: alone, never shared
            digestOf.put(t, d);
            tagsOf.computeIfAbsent(d, k -> new ArrayList<>()).add(t);
            if (!createdOf.containsKey(d)) {
                Object cr = null;
                try { cr = c.manifest(repo, t).get("created"); } catch (RegistryClient.RegistryException e) { job.log("Không đọc được " + t + ": " + e.getMessage()); }
                createdOf.put(d, cr == null ? null : cr.toString());
            }
            job.blobsDone++;
        }
        Map<String, String> keep = new LinkedHashMap<>(); // tag → reason to keep
        Set<String> candidates = new LinkedHashSet<>();
        for (String t : tags) {
            String d = digestOf.get(t);
            if (match != null && !match.matcher(t).find()) keep.put(t, "không khớp mẫu tag cần dọn");
            else if (protect.matcher(t).find()) keep.put(t, "tag được bảo vệ");
            else if (r.protectInUse() && (inUse[0].contains(t) || inUse[1].contains(d))) keep.put(t, "đang chạy trong cụm");
            else if (createdOf.get(d) == null) keep.put(t, "không đọc được ngày build");
            else candidates.add(t);
        }
        // the N newest images among those with a candidate tag
        List<String> images = candidates.stream().map(digestOf::get).distinct()
                .sorted(Comparator.comparing((String d) -> Instant.parse(createdOf.get(d))).reversed()).toList();
        Set<String> newest = new HashSet<>(images.subList(0, Math.min(r.keepLast(), images.size())));
        Instant cutoff = r.olderThanDays() > 0 ? Instant.now().minus(Duration.ofDays(r.olderThanDays())) : null;
        for (String t : candidates) {
            String d = digestOf.get(t);
            if (newest.contains(d)) keep.put(t, "trong " + r.keepLast() + " image mới nhất");
            else if (cutoff != null && Instant.parse(createdOf.get(d)).isAfter(cutoff)) keep.put(t, "mới hơn " + r.olderThanDays() + " ngày");
        }
        boolean perTag = c.isDockerHub();
        if (!perTag) // a registry deletes the image: any kept tag on it keeps the whole image
            for (var e : tagsOf.entrySet()) {
                String kept = e.getValue().stream().filter(keep::containsKey).findFirst().orElse(null);
                if (kept != null) for (String t : e.getValue()) if (!keep.containsKey(t)) keep.put(t, "cùng image với tag được giữ " + kept);
            }
        List<Row> rows = new ArrayList<>();
        Set<String> delImages = new HashSet<>();
        for (String t : tags) {
            String d = digestOf.get(t);
            boolean del = !keep.containsKey(t);
            if (del) delImages.add(d);
            rows.add(new Row(repo, t, d.startsWith("?") ? "" : d, createdOf.get(d), del, del ? deleteReason(r) : keep.get(t)));
        }
        rows.sort(Comparator.comparing((Row x) -> x.created() == null ? "" : x.created()).reversed().thenComparing(Row::tag));
        int dt = (int) rows.stream().filter(Row::delete).count();
        return new Plan(rows, dt, delImages.size(), rows.size() - dt, perTag, List.of(repo));
    }

    private static String deleteReason(Rule r) {
        return "ngoài " + r.keepLast() + " image mới nhất" + (r.olderThanDays() > 0 ? ", cũ hơn " + r.olderThanDays() + " ngày" : "");
    }

    /** [tags, digests] of this registry/repo that the cluster's pods run (by spec image, and by the image ID they resolved to) */
    @SuppressWarnings("unchecked")
    private Set<String>[] inUse(RegistryClient c, String server, String repo) {
        Set<String> tags = new HashSet<>(), digests = new HashSet<>();
        String host = hostOf(server);
        for (Pod p : cache.listOf(Pod.class, null)) {
            List<String> images = new ArrayList<>();
            Stream.concat(p.getSpec().getContainers().stream(), Optional.ofNullable(p.getSpec().getInitContainers()).orElse(List.of()).stream())
                    .forEach(x -> { if (x.getImage() != null) images.add(x.getImage()); });
            Stream.concat(Optional.ofNullable(p.getStatus().getContainerStatuses()).orElse(List.of()).stream(),
                    Optional.ofNullable(p.getStatus().getInitContainerStatuses()).orElse(List.of()).stream())
                    .map(ContainerStatus::getImageID).filter(Objects::nonNull).forEach(id -> images.add(id.replaceFirst("^docker-pullable://", "")));
            for (String img : images) {
                RegistryController.Ref ref = RegistryController.parse(img);
                if (!hostOf(ref.registry()).equals(host) || !ref.repository().equals(repo)) continue;
                if (ref.tag() != null) tags.add(ref.tag());
                if (ref.digest() != null) digests.add(ref.digest());
            }
        }
        return new Set[] { tags, digests };
    }

    /** registry host for comparing: no scheme / path; Docker Hub's names are one */
    static String hostOf(String s) {
        String h = s.replaceFirst("^https?://", "").replaceFirst("/.*$", "");
        return h.equals("index.docker.io") || h.equals("registry-1.docker.io") || h.equals("hub.docker.com") ? "docker.io" : h;
    }

    // ------------------------------------------------------------------ run

    /** apply a plan: Docker Hub deletes the tags; elsewhere each image whose tags all go is deleted once */
    static String apply(RegistryClient c, String rulRepo, Plan plan, RegistryJobs.Job job) {
        List<Row> del = plan.rows().stream().filter(Row::delete).toList();
        if (del.isEmpty()) return "Không có tag nào cần xoá";
        job.blobsTotal = plan.perTag() ? del.size() : plan.deleteImages();
        job.blobsDone = 0;
        Map<String, List<Row>> byRepo = new LinkedHashMap<>();
        for (Row r : del) byRepo.computeIfAbsent(r.repo(), k -> new ArrayList<>()).add(r);
        for (var rr : byRepo.entrySet()) {
            String repo = rr.getKey();
            if (plan.perTag()) {
                for (Row r : rr.getValue()) { job.current = "xoá " + repo + ":" + r.tag(); c.deleteTag(repo, r.tag()); job.blobsDone++; job.log("Đã xoá " + repo + ":" + r.tag()); }
                continue;
            }
            Map<String, List<String>> by = new LinkedHashMap<>();
            for (Row r : rr.getValue()) by.computeIfAbsent(r.digest(), k -> new ArrayList<>()).add(r.tag());
            for (var e : by.entrySet()) {
                job.current = "xoá " + repo + ":" + String.join(", ", e.getValue());
                if (e.getKey().isBlank()) for (String t : e.getValue()) c.deleteTag(repo, t);
                else c.delete(repo, e.getKey());
                job.blobsDone++;
                job.log("Đã xoá " + repo + ":" + String.join(", ", e.getValue()));
            }
        }
        String where = byRepo.size() > 1 || isPattern(rulRepo) ? byRepo.size() + " repo khớp " + rulRepo : rulRepo;
        return "Đã xoá " + del.size() + " tag (" + plan.deleteImages() + " image) của " + where + ", giữ " + plan.keepTags() + " tag"
                + (plan.perTag() ? "" : ". Dung lượng chỉ được thu hồi khi registry chạy garbage collect");
    }

    /** the client for a rule's account, read from its Secret (no user session: the scheduled runs use this) */
    RegistryClient client(String namespace, String secret, String server) {
        if (secret == null || secret.isBlank()) return new RegistryClient(server, null, null);
        Secret s = cache.secretsIn(namespace).stream().filter(x -> x.getMetadata().getName().equals(secret)).findFirst()
                .orElseThrow(() -> new RegistryClient.RegistryException(404, "Không có Secret " + namespace + "/" + secret));
        RegistryController.Login l = RegistryController.logins(s).stream().filter(x -> x.server().equals(server)).findFirst()
                .orElseThrow(() -> new RegistryClient.RegistryException(404, "Secret không có tài khoản cho " + server));
        return new RegistryClient(l.server(), l.username(), l.password());
    }

    /** start a run (dryRun: only the plan) as a job */
    RegistryJobs.Job start(Rule r, boolean dryRun, String who) {
        validate(r);
        RegistryClient c = client(r.namespace(), r.secret(), r.server());
        String target = "Repo " + r.server() + "/" + r.repo();
        return jobs.start(dryRun ? "cleanup-plan" : "cleanup", r.repo(), job -> {
            Plan p = plan(c, r, job);
            job.result = p;
            if (dryRun) return "Xem trước: sẽ xoá " + p.deleteTags() + " tag (" + p.deleteImages() + " image), giữ " + p.keepTags() + " tag";
            String msg = apply(c, r.repo(), p, job);
            if (r.id() != null) recordRun(r, msg);
            return msg;
        }, job -> {
            if (dryRun) return;
            audit.record(cache.context(), "registry-cleanup" + (who == null ? "" : "-" + who), target,
                    "keep " + r.keepLast() + (r.olderThanDays() > 0 ? ", >" + r.olderThanDays() + "d" : "") + (r.match() != null ? ", match " + r.match() : ""),
                    "error".equals(job.status) ? new RuntimeException(job.message) : null);
            if ("error".equals(job.status) && r.id() != null) recordRun(r, "Lỗi: " + job.message);
        });
    }

    // ------------------------------------------------------------------ daily schedule

    private void scheduleNext() {
        ZonedDateTime now = ZonedDateTime.now(), next = now.with(at);
        if (!next.isAfter(now)) next = next.plusDays(1);
        timer.schedule(() -> {
            try { runAll(); } catch (RuntimeException e) { log.warn("registry cleanup: {}", e.getMessage()); }
            finally { scheduleNext(); }
        }, Duration.between(now, next).toMillis(), TimeUnit.MILLISECONDS);
    }

    private void runAll() {
        for (Rule r : rules()) {
            if (!r.enabled()) continue;
            try {
                RegistryJobs.Job j = start(r, false, "auto");
                while (j.finished == null) Thread.sleep(2000); // one at a time
                log.info("registry cleanup {}: {}", r.repo(), j.message);
            } catch (InterruptedException e) {
                Thread.currentThread().interrupt();
                return;
            } catch (RuntimeException e) {
                recordRun(r, "Lỗi: " + e.getMessage());
            }
        }
    }

    LocalTime at() { return at; }
}
