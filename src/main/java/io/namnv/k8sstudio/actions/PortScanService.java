package io.namnv.k8sstudio.actions;

import io.fabric8.kubernetes.api.model.ContainerStatus;
import io.fabric8.kubernetes.api.model.EphemeralContainer;
import io.fabric8.kubernetes.api.model.EphemeralContainerBuilder;
import io.fabric8.kubernetes.api.model.PodBuilder;
import io.fabric8.kubernetes.api.model.Pod;
import io.fabric8.kubernetes.client.KubernetesClient;
import io.fabric8.kubernetes.client.KubernetesClientException;
import io.fabric8.kubernetes.client.dsl.ExecWatch;
import io.namnv.k8sstudio.graph.ClusterCache;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.stereotype.Service;

import java.io.ByteArrayOutputStream;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.concurrent.ThreadLocalRandom;
import java.util.concurrent.TimeUnit;

/**
 * Which ports a pod really listens on, as opposed to the containerPorts its manifest declares (those are only
 * documentation: nothing checks them). Reads the kernel's socket tables (/proc/net/tcp, tcp6, udp, udp6) with `cat`
 * inside one running container; every container of a pod shares one network namespace, so this is the whole pod.
 * Images without `cat` (distroless, scratch) can't be read this way: the result says so (noCat), and the user may then
 * ask for scanWithDebug: an ephemeral container (k8s-studio.debug.image, busybox by default) shares the pod's network,
 * prints the tables once and exits; its log is the answer. An ephemeral container can't be removed again (it stays in
 * the pod spec, terminated, until the pod is deleted), so the UI asks first.
 */
@Service
public class PortScanService {

    /** address: "*" (every interface), "127.0.0.1" / "::1" (loopback: unreachable from outside the pod), or an IP */
    public record Listen(int port, String protocol, String address, boolean loopback) {}
    /** noCat: the container has no `cat`, an ephemeral debug container could read the tables instead */
    public record Scan(String container, List<Listen> listening, String error, boolean noCat) {}

    private static final String[][] TABLES = {{"/proc/net/tcp", "TCP", "0A"}, {"/proc/net/tcp6", "TCP", "0A"},
            {"/proc/net/udp", "UDP", "07"}, {"/proc/net/udp6", "UDP", "07"}};

    private final KubernetesClient client;
    private final ClusterCache cache;
    private final AuditLog audit;

    private final String debugImage;

    public PortScanService(KubernetesClient client, ClusterCache cache, AuditLog audit,
                           @Value("${k8s-studio.debug.image:busybox:1.37}") String debugImage) {
        this.debugImage = debugImage;
        this.client = client;
        this.cache = cache;
        this.audit = audit;
    }

    public Scan scan(String ns, String podName) {
        Pod pod = cache.pod(ns, podName).orElseThrow(() -> new ActionService.ActionException(404, "Pod " + podName + " không tồn tại"));
        String container = pod.getStatus() == null || pod.getStatus().getContainerStatuses() == null ? null
                : pod.getStatus().getContainerStatuses().stream().filter(s -> s.getState() != null && s.getState().getRunning() != null)
                        .map(ContainerStatus::getName).findFirst().orElse(null);
        if (container == null) return new Scan(null, List.of(), "Pod không có container nào đang chạy", false);
        Map<String, Listen> found = new LinkedHashMap<>();
        String lastError = null;
        int read = 0;
        for (String[] t : TABLES) {
            String text;
            try {
                text = cat(ns, podName, container, t[0]);
            } catch (ActionService.ActionException e) {
                lastError = e.getMessage();
                continue;
            }
            read++;
            for (Listen l : parse(text, t[1], t[2])) found.putIfAbsent(l.protocol() + "/" + l.port() + "/" + l.loopback(), l);
        }
        audit.record(cache.context(), "port-scan", "Pod " + ns + "/" + podName, container, null);
        if (read == 0) return new Scan(container, List.of(), "Không đọc được bảng socket trong container \"" + container
                + "\": image không có lệnh cat (distroless / scratch), nên chỉ biết port khai báo"
                + (lastError == null || lastError.isBlank() ? "" : " (" + lastError + ")"), true);
        List<Listen> out = new ArrayList<>(found.values());
        out.sort((a, b) -> a.port() != b.port() ? Integer.compare(a.port(), b.port()) : a.protocol().compareTo(b.protocol()));
        return new Scan(container, out, null, false);
    }

    /** the same tables, read by a short-lived ephemeral container (for images without cat) */
    public Scan scanWithDebug(String ns, String podName) {
        Pod pod = cache.pod(ns, podName).orElseThrow(() -> new ActionService.ActionException(404, "Pod " + podName + " không tồn tại"));
        if (pod.getStatus() == null || !"Running".equals(pod.getStatus().getPhase()))
            throw new ActionService.ActionException(400, "Pod không ở trạng thái Running");
        String name = "kubemap-ports-" + Integer.toString(ThreadLocalRandom.current().nextInt(36 * 36 * 36 * 36), 36);
        // one shot: print every table under a marker line, then exit; restricted-PSA-compatible (non-root, no privilege)
        EphemeralContainer ec = new EphemeralContainerBuilder()
                .withName(name).withImage(debugImage).withImagePullPolicy("IfNotPresent")
                .withCommand("sh", "-c", "for f in tcp tcp6 udp udp6; do echo \"### $f\"; cat /proc/net/$f 2>/dev/null; done")
                .withNewSecurityContext()
                    .withRunAsNonRoot(true).withRunAsUser(65534L).withAllowPrivilegeEscalation(false)
                    .withNewCapabilities().withDrop("ALL").endCapabilities()
                    .withNewSeccompProfile().withType("RuntimeDefault").endSeccompProfile()
                .endSecurityContext()
                .build();
        String target = "Pod " + ns + "/" + podName;
        try {
            client.pods().inNamespace(ns).withName(podName).ephemeralContainers()
                    .edit(p -> new PodBuilder(p).editSpec().addToEphemeralContainers(ec).endSpec().build());
        } catch (KubernetesClientException e) {
            String msg = e.getCode() == 403 ? "Không có quyền thêm ephemeral container (RBAC: pods/ephemeralcontainers)"
                    : e.getStatus() != null && e.getStatus().getMessage() != null ? e.getStatus().getMessage() : String.valueOf(e.getMessage());
            audit.record(cache.context(), "port-scan-debug", target, name, new RuntimeException(msg));
            throw new ActionService.ActionException(e.getCode() >= 400 ? e.getCode() : 502, msg);
        }
        audit.record(cache.context(), "port-scan-debug", target, name + " (" + debugImage + ")", null);
        // wait for it to finish (the image may need pulling); give up on pull errors or after 90 s
        long deadline = System.currentTimeMillis() + 90_000;
        while (true) {
            Pod p = client.pods().inNamespace(ns).withName(podName).get();
            ContainerStatus st = p == null || p.getStatus() == null || p.getStatus().getEphemeralContainerStatuses() == null ? null
                    : p.getStatus().getEphemeralContainerStatuses().stream().filter(c -> name.equals(c.getName())).findFirst().orElse(null);
            if (st != null && st.getState() != null && st.getState().getTerminated() != null) break;
            if (st != null && st.getState() != null && st.getState().getWaiting() != null) {
                String reason = String.valueOf(st.getState().getWaiting().getReason());
                if (reason.contains("ImagePull") || reason.contains("ErrImage") || reason.contains("CreateContainer"))
                    return new Scan(name, List.of(), "Container debug không chạy được (" + reason + "): " + debugImage
                            + (st.getState().getWaiting().getMessage() == null ? "" : " · " + st.getState().getWaiting().getMessage()), false);
            }
            if (System.currentTimeMillis() > deadline) return new Scan(name, List.of(), "Container debug chưa xong sau 90 giây", false);
            try { Thread.sleep(700); } catch (InterruptedException e) { Thread.currentThread().interrupt(); break; }
        }
        String log = client.pods().inNamespace(ns).withName(podName).inContainer(name).getLog();
        Map<String, Listen> found = new LinkedHashMap<>();
        String section = null;
        StringBuilder buf = new StringBuilder();
        for (String line : (log == null ? "" : log).split("\n", -1)) {
            if (line.startsWith("### ")) { collect(section, buf.toString(), found); section = line.substring(4).trim(); buf.setLength(0); }
            else buf.append(line).append('\n');
        }
        collect(section, buf.toString(), found);
        List<Listen> out = new ArrayList<>(found.values());
        out.sort((a, b) -> a.port() != b.port() ? Integer.compare(a.port(), b.port()) : a.protocol().compareTo(b.protocol()));
        return new Scan(name, out, null, false);
    }

    private static void collect(String table, String text, Map<String, Listen> found) {
        if (table == null) return;
        boolean udp = table.startsWith("udp");
        for (Listen l : parse(text, udp ? "UDP" : "TCP", udp ? "07" : "0A")) found.putIfAbsent(l.protocol() + "/" + l.port() + "/" + l.loopback(), l);
    }

    private String cat(String ns, String pod, String container, String path) {
        ByteArrayOutputStream out = new ByteArrayOutputStream(), err = new ByteArrayOutputStream();
        try (ExecWatch w = client.pods().inNamespace(ns).withName(pod).inContainer(container)
                .writingOutput(out).writingError(err).exec("cat", path)) {
            Integer code = w.exitCode().get(8, TimeUnit.SECONDS);
            if (code != null && code != 0) throw new ActionService.ActionException(502, err.toString(StandardCharsets.UTF_8).strip());
        } catch (ActionService.ActionException e) {
            throw e;
        } catch (KubernetesClientException e) {
            throw new ActionService.ActionException(502, e.getMessage());
        } catch (Exception e) {
            throw new ActionService.ActionException(502, String.valueOf(e.getMessage()));
        }
        return out.toString(StandardCharsets.UTF_8);
    }

    /** rows of a /proc/net table in the wanted state (TCP 0A = LISTEN, UDP 07 = unconnected, i.e. bound and receiving) */
    static List<Listen> parse(String text, String protocol, String state) {
        List<Listen> out = new ArrayList<>();
        for (String line : text.split("\n")) {
            String[] f = line.trim().split("\\s+");
            if (f.length < 4 || !f[0].endsWith(":") || !state.equals(f[3])) continue;
            int colon = f[1].lastIndexOf(':');
            if (colon < 0) continue;
            int port;
            try { port = Integer.parseInt(f[1].substring(colon + 1), 16); } catch (NumberFormatException e) { continue; }
            if (port == 0) continue;
            String addr = address(f[1].substring(0, colon));
            out.add(new Listen(port, protocol, addr, addr.startsWith("127.") || addr.equals("::1")));
        }
        return out;
    }

    /** kernel hex address (32-bit words in host byte order, little-endian here) → text; all zeros → "*" */
    static String address(String hex) {
        if (hex.chars().allMatch(c -> c == '0')) return "*";
        if (hex.length() == 8) {
            long v = Long.parseLong(hex, 16);
            return (v & 0xff) + "." + (v >> 8 & 0xff) + "." + (v >> 16 & 0xff) + "." + (v >> 24 & 0xff);
        }
        if (hex.length() == 32) {
            byte[] b = new byte[16];
            for (int w = 0; w < 4; w++)
                for (int i = 0; i < 4; i++)
                    b[w * 4 + i] = (byte) Integer.parseInt(hex.substring(w * 8 + (3 - i) * 2, w * 8 + (3 - i) * 2 + 2), 16);
            boolean mapped = true; // ::ffff:a.b.c.d
            for (int i = 0; i < 10; i++) if (b[i] != 0) mapped = false;
            if (mapped && (b[10] & 0xff) == 0xff && (b[11] & 0xff) == 0xff)
                return (b[12] & 0xff) + "." + (b[13] & 0xff) + "." + (b[14] & 0xff) + "." + (b[15] & 0xff);
            boolean loop = b[15] == 1;
            for (int i = 0; i < 15; i++) if (b[i] != 0) loop = false;
            if (loop) return "::1";
            StringBuilder s = new StringBuilder();
            for (int i = 0; i < 16; i += 2) s.append(i == 0 ? "" : ":").append(Integer.toHexString((b[i] & 0xff) << 8 | (b[i + 1] & 0xff)));
            return s.toString();
        }
        return hex;
    }
}
