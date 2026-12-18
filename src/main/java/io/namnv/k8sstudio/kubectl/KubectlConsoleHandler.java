package io.namnv.k8sstudio.kubectl;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.pty4j.PtyProcess;
import com.pty4j.PtyProcessBuilder;
import com.pty4j.WinSize;
import io.namnv.k8sstudio.actions.AuditLog;
import io.namnv.k8sstudio.actions.WriteGuardFilter;
import io.namnv.k8sstudio.auth.SecurityConfig;
import io.namnv.k8sstudio.cluster.KubeConnection;
import io.namnv.k8sstudio.graph.ClusterCache;
import io.namnv.k8sstudio.kubectl.KubectlBinaries.KubectlException;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.security.core.Authentication;
import org.springframework.stereotype.Component;
import org.springframework.web.socket.CloseStatus;
import org.springframework.web.socket.TextMessage;
import org.springframework.web.socket.WebSocketSession;
import org.springframework.web.socket.handler.ConcurrentWebSocketSessionDecorator;
import org.springframework.web.socket.handler.TextWebSocketHandler;

import java.io.*;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.security.Principal;
import java.util.*;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.TimeUnit;

/**
 * kubectl console over a WebSocket (/api/kubectl/run): each command runs the real kubectl in a pseudo-terminal, so
 * interactive commands (edit, exec -it, run -it, debug, apply -f - then Ctrl+D, Ctrl+C) behave as in a shell.
 * The line is split into words (no shell: no pipes / variables); Kubemap puts --kubeconfig / --context of the cluster
 * it is connected to in front. One command at a time per page.
 *
 * Who may run what: admins run any kubectl command (k8s-studio.kubectl.full-access=true, the default) or the allow-list
 * (false); viewers and read-only mode run the allow-listed reads only — with full access they could pass --as / --token
 * and act with Kubemap's own identity. Admin commands are audited when they end, with the exit code.
 *
 * Browser → server: {"t":"run","cmd":"…","c":cols,"r":rows}, {"t":"i","d":"keys"} (to the running command),
 * {"t":"r","c":cols,"r":rows} (resize), {"t":"stop"}. Server → browser: start, o (terminal output), x (exit code),
 * err (refused / failed to start), nobin (no kubectl yet).
 */
@Component
public class KubectlConsoleHandler extends TextWebSocketHandler {

    private static final ObjectMapper JSON = new ObjectMapper();

    private final KubectlBinaries bins;
    private final KubeConnection connection;
    private final ClusterCache cache;
    private final AuditLog audit;
    private final WriteGuardFilter guard;
    private final boolean authEnabled;
    private final boolean fullAccess;
    private final Map<String, Process> running = new ConcurrentHashMap<>();
    private final Map<String, WebSocketSession> sessions = new ConcurrentHashMap<>();

    public KubectlConsoleHandler(KubectlBinaries bins, KubeConnection connection, ClusterCache cache, AuditLog audit, WriteGuardFilter guard,
                                 @Value("${k8s-studio.auth.enabled:false}") boolean authEnabled,
                                 @Value("${k8s-studio.kubectl.full-access:true}") boolean fullAccess) {
        this.bins = bins;
        this.connection = connection;
        this.cache = cache;
        this.audit = audit;
        this.guard = guard;
        this.authEnabled = authEnabled;
        this.fullAccess = fullAccess;
    }

    public boolean fullAccess() { return fullAccess; }

    @Override
    public void afterConnectionEstablished(WebSocketSession raw) {
        sessions.put(raw.getId(), new ConcurrentWebSocketSessionDecorator(raw, 20_000, 4 << 20));
    }

    private boolean admin(WebSocketSession s) {
        if (!authEnabled) return true;
        Principal p = s.getPrincipal();
        return p instanceof Authentication a && a.getAuthorities().stream().anyMatch(g -> g.getAuthority().equals("ROLE_" + SecurityConfig.ADMIN));
    }

    private static String user(WebSocketSession s) {
        return s.getPrincipal() == null ? "local" : s.getPrincipal().getName();
    }

    @Override
    protected void handleTextMessage(WebSocketSession raw, TextMessage message) throws Exception {
        WebSocketSession s = sessions.getOrDefault(raw.getId(), raw);
        JsonNode m = JSON.readTree(message.getPayload());
        Process p = running.get(raw.getId());
        switch (m.path("t").asText()) {
            case "stop" -> stop(raw.getId());
            case "i" -> {
                if (p != null && p.isAlive()) {
                    OutputStream in = p.getOutputStream();
                    in.write(m.path("d").asText().getBytes(StandardCharsets.UTF_8));
                    in.flush();
                }
            }
            case "r" -> { if (p instanceof PtyProcess pty && pty.isAlive()) pty.setWinSize(new WinSize(clamp(m.path("c").asInt(80), 20, 1000), clamp(m.path("r").asInt(24), 5, 500))); }
            case "run" -> run(raw.getId(), s, m.path("cmd").asText(""), m.hasNonNull("stdin") ? m.get("stdin").asText() : null, clamp(m.path("c").asInt(120), 20, 1000), clamp(m.path("r").asInt(30), 5, 500));
            default -> { }
        }
    }

    private static int clamp(int v, int lo, int hi) { return Math.max(lo, Math.min(hi, v)); }

    /** stdin: a heredoc body from the console — kubectl then runs on plain pipes (no terminal, so the text isn't echoed back) */
    private void run(String id, WebSocketSession s, String line, String stdin, int cols, int rows) throws IOException {
        stop(id);
        boolean admin = admin(s), full = admin && fullAccess && guard.writeEnabled();
        KubectlCommand c;
        try { c = full ? KubectlCommand.parseFull(line) : KubectlCommand.parse(line); }
        catch (KubectlException e) { send(s, Map.of("t", "err", "d", e.getMessage())); return; }
        if (c.write() && !admin) { send(s, Map.of("t", "err", "d", "Tài khoản viewer chỉ chạy được lệnh đọc (get, describe, logs, events, top…).")); return; }
        if (c.write() && !guard.writeEnabled()) { send(s, Map.of("t", "err", "d", "Tính năng thay đổi cluster đang tắt (k8s-studio.write.enabled=false): chỉ chạy được lệnh đọc.")); return; }

        KubectlBinaries.Binary bin = bins.active();
        if (bin == null) { send(s, Map.of("t", "nobin")); return; }

        List<String> argv = new ArrayList<>(List.of(bin.path()));
        var sel = connection.selection();
        boolean ownFile = sel != null && sel.file() != null;
        if (ownFile) { argv.add("--kubeconfig"); argv.add(sel.file()); }
        if (sel != null && sel.context() != null) { argv.add("--context"); argv.add(sel.context()); }
        argv.addAll(c.args());

        Map<String, String> env = new HashMap<>(System.getenv());
        if (ownFile) env.remove("KUBECONFIG"); // otherwise KUBECONFIG is what Kubemap itself connected with
        env.put("TERM", "xterm-256color");
        env.putIfAbsent("KUBE_EDITOR", editor());
        if (!full) { env.remove("KUBECTL_EXTERNAL_DIFF"); env.remove("KUBERC"); env.put("KUBECTL_KUBERC", "false"); }

        long t0 = System.currentTimeMillis();
        String target = String.join(" ", c.args());
        Process p;
        try {
            if (stdin == null) {
                p = new PtyProcessBuilder(argv.toArray(String[]::new)).setEnvironment(env).setDirectory(System.getProperty("user.home"))
                        .setInitialColumns(cols).setInitialRows(rows).setRedirectErrorStream(true).setConsole(false).start();
            } else {
                ProcessBuilder pb = new ProcessBuilder(argv).directory(new File(System.getProperty("user.home"))).redirectErrorStream(true);
                pb.environment().clear();
                pb.environment().putAll(env);
                p = pb.start();
                Process proc = p;
                Thread.ofVirtual().start(() -> {
                    try (OutputStream in = proc.getOutputStream()) { in.write(stdin.getBytes(StandardCharsets.UTF_8)); }
                    catch (IOException ignored) { } // kubectl exited early
                });
            }
        } catch (IOException | RuntimeException e) {
            send(s, Map.of("t", "err", "d", "Không chạy được kubectl (" + bin.path() + "): " + e.getMessage()));
            return;
        }
        running.put(id, p);
        send(s, Map.of("t", "start", "bin", bin.version()));
        Thread out = new Thread(() -> {
            try (Reader r = new InputStreamReader(p.getInputStream(), StandardCharsets.UTF_8)) {
                char[] buf = new char[16 << 10];
                boolean tty = p instanceof PtyProcess;
                for (int n; (n = r.read(buf)) > 0; ) {
                    String d = new String(buf, 0, n);
                    if (!tty) d = d.replace("\r\n", "\n").replace("\n", "\r\n");
                    if (s.isOpen()) send(s, Map.of("t", "o", "d", d));
                }
            } catch (IOException ignored) {
                // the pty closes with the process
            }
        }, "kubectl-pty");
        out.setDaemon(true);
        out.start();
        Thread waiter = new Thread(() -> {
            try {
                int code = p.waitFor();
                out.join(2000);
                running.remove(id, p);
                if (admin) audit.recordAs(user(s), String.valueOf(cache.context()), "kubectl", target, null,
                        code == 0 ? null : new RuntimeException("kubectl thoát với mã " + code));
                send(s, Map.of("t", "x", "code", code, "ms", System.currentTimeMillis() - t0));
            } catch (InterruptedException e) {
                Thread.currentThread().interrupt();
            } catch (IOException ignored) { }
        }, "kubectl-wait");
        waiter.setDaemon(true);
        waiter.start();
    }

    /** kubectl edit: the first editor this machine has */
    private static String editor() {
        for (String e : List.of("vim", "vi", "nano"))
            for (String d : System.getenv().getOrDefault("PATH", "").split(File.pathSeparator))
                if (!d.isBlank() && Files.isExecutable(Path.of(d, e))) return e;
        return "vi";
    }

    private void stop(String id) {
        Process p = running.remove(id);
        if (p == null) return;
        p.descendants().forEach(ProcessHandle::destroy);
        p.destroy();
        p.onExit().completeOnTimeout(null, 3, TimeUnit.SECONDS)
                .thenRun(() -> { if (p.isAlive()) { p.descendants().forEach(ProcessHandle::destroyForcibly); p.destroyForcibly(); } });
    }

    private static void send(WebSocketSession s, Map<String, ?> m) throws IOException {
        if (s.isOpen()) s.sendMessage(new TextMessage(JSON.writeValueAsString(m)));
    }

    @Override
    public void afterConnectionClosed(WebSocketSession s, CloseStatus status) {
        stop(s.getId());
        sessions.remove(s.getId());
    }
}
