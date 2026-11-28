package io.namnv.k8sstudio.registry;

import org.springframework.stereotype.Component;

import java.time.Instant;
import java.util.*;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.function.Consumer;

/**
 * Long registry transfers (upload of a docker-save tar, copy between registries) run here in the background; the UI polls
 * their progress. Two at a time; finished jobs are kept for an hour.
 */
@Component
public class RegistryJobs {

    static final class Job {
        final String id = UUID.randomUUID().toString().substring(0, 8);
        final String kind, target;
        final Instant started = Instant.now();
        volatile Instant finished;
        volatile String status = "running"; // running | done | error
        volatile String message = "";
        volatile String current = "đang chờ";
        volatile long bytesTotal, bytesDone;
        volatile int blobsTotal, blobsDone, blobsSkipped;
        volatile Object result; // e.g. a cleanup plan
        private final List<String> log = Collections.synchronizedList(new ArrayList<>());

        Job(String kind, String target) { this.kind = kind; this.target = target; }

        void log(String line) { if (log.size() < 500) log.add(line); }

        Map<String, Object> view() {
            Map<String, Object> m = new LinkedHashMap<>();
            m.put("id", id); m.put("kind", kind); m.put("target", target); m.put("status", status); m.put("message", message);
            m.put("current", current); m.put("bytesTotal", bytesTotal); m.put("bytesDone", bytesDone);
            m.put("blobsTotal", blobsTotal); m.put("blobsDone", blobsDone); m.put("blobsSkipped", blobsSkipped);
            m.put("result", result);
            m.put("started", started.toString()); m.put("finished", finished == null ? null : finished.toString());
            synchronized (log) { m.put("log", List.copyOf(log.subList(Math.max(0, log.size() - 40), log.size()))); }
            return m;
        }
    }

    private final Map<String, Job> jobs = new ConcurrentHashMap<>();
    private final ExecutorService pool = Executors.newFixedThreadPool(2, r -> {
        Thread t = new Thread(r, "registry-transfer");
        t.setDaemon(true);
        return t;
    });

    /** run work in the background; it ends with done (its return message) or error (the exception's message) */
    Job start(String kind, String target, java.util.function.Function<Job, String> work, Consumer<Job> onEnd) {
        prune();
        Job j = new Job(kind, target);
        jobs.put(j.id, j);
        pool.submit(() -> {
            try {
                j.message = work.apply(j);
                j.status = "done";
                j.current = "xong";
            } catch (RuntimeException e) {
                j.status = "error";
                j.message = String.valueOf(e.getMessage());
                j.current = "lỗi";
                j.log("Lỗi: " + e.getMessage());
            } finally {
                j.finished = Instant.now();
                try { onEnd.accept(j); } catch (RuntimeException ignored) { /* audit only */ }
            }
        });
        return j;
    }

    Optional<Job> get(String id) { return Optional.ofNullable(jobs.get(id)); }

    List<Map<String, Object>> recent() {
        return jobs.values().stream().sorted(Comparator.comparing((Job j) -> j.started).reversed()).limit(20).map(Job::view).toList();
    }

    private void prune() {
        Instant cut = Instant.now().minusSeconds(3600);
        jobs.values().removeIf(j -> j.finished != null && j.finished.isBefore(cut));
    }
}
