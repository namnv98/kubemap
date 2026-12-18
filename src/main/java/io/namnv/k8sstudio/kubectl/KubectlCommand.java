package io.namnv.k8sstudio.kubectl;

import io.namnv.k8sstudio.kubectl.KubectlBinaries.KubectlException;

import java.util.*;

/**
 * One console line, checked before anything runs. The line is split like a shell would (quotes, backslashes) but no
 * shell ever sees it: the words go straight to the kubectl process, so there is no expansion, pipe or redirect.
 * What is refused: anything that would reach the Kubemap machine instead of the cluster (local files, plugins,
 * kubeconfig / credentials, proxies) or pick another cluster / identity than the one Kubemap is connected to.
 *
 * @param args     kubectl arguments (no "kubectl" in front; Kubemap adds --kubeconfig / --context)
 * @param verb     the subcommand (get, apply…)
 * @param write    changes the cluster (admin, writes enabled, asked first)
 * @param stdin    reads a manifest from standard input (-f -)
 * @param exec     interactive exec (-i / -t): run through Kubemap's terminal instead of a process
 */
public record KubectlCommand(List<String> args, String verb, boolean write, boolean stdin, Exec exec) {

    /** exec -it: namespace (null = the context's), pod, container (null = default), command (empty = a shell) */
    public record Exec(String namespace, String pod, String container, List<String> command) {}

    static final Set<String> READ = Set.of("get", "describe", "logs", "events", "top", "explain", "api-resources", "api-versions",
            "version", "cluster-info", "wait", "options");
    static final Set<String> WRITE = Set.of("apply", "create", "replace", "delete", "patch", "label", "annotate", "scale", "autoscale",
            "set", "expose", "run", "cordon", "uncordon", "drain", "taint", "certificate", "exec", "diff");
    /** refused, with what to use instead */
    static final Map<String, String> REFUSED = Map.ofEntries(
            Map.entry("edit", "cần trình soạn thảo trên máy chủ. Dùng nút Sửa ở trang chi tiết"),
            Map.entry("port-forward", "mở cổng trên máy chủ Kubemap. Dùng nút Port-forward ở trang chi tiết"),
            Map.entry("proxy", "mở cổng trên máy chủ Kubemap"),
            Map.entry("attach", "cần terminal tương tác. Dùng exec -it"),
            Map.entry("cp", "đọc / ghi file trên máy chủ Kubemap"),
            Map.entry("config", "đọc kubeconfig (token, chứng chỉ) của máy chủ Kubemap"),
            Map.entry("plugin", "chạy chương trình khác trên máy chủ Kubemap"),
            Map.entry("kustomize", "đọc thư mục trên máy chủ Kubemap"),
            Map.entry("debug", "cần terminal tương tác"),
            Map.entry("alpha", "lệnh thử nghiệm"),
            Map.entry("completion", "không cần trong console"),
            Map.entry("help", "dùng --help sau lệnh, ví dụ get --help"));
    /** flags that pick another cluster / identity, read local files, or write on the Kubemap machine */
    static final List<String> BAD_FLAGS = List.of("--kubeconfig", "--context", "--cluster", "--user", "--server", "-s", "--token",
            "--as", "--as-group", "--as-uid", "--certificate-authority", "--client-certificate", "--client-key", "--insecure-skip-tls-verify",
            "--tls-server-name", "--username", "--password", "--cache-dir", "--profile", "--profile-output", "--log-file", "--log-dir",
            "--log-backtrace-at", "--alsologtostderr", "--output-directory", "--kustomize", "-k", "--from-file", "--from-env-file",
            "--env-file", "--v", "-v", "--vmodule", "--kuberc", "--disable-compression");
    /** flags whose value is the next word (to find the subcommand among global flags written before it) */
    static final Set<String> VALUE_FLAGS = Set.of("-n", "--namespace", "-l", "--selector", "-o", "--output", "-c", "--container",
            "-f", "--filename", "--field-selector", "--sort-by", "--request-timeout", "--chunk-size", "--template", "-L", "--label-columns");

    /** full access (admins by default): any kubectl subcommand / flag, as in a shell; only split into words */
    public static KubectlCommand parseFull(String line) {
        List<String> w = words(line);
        int dd = w.indexOf("--");
        List<String> own = dd < 0 ? w : w.subList(0, dd);
        String verb = null;
        for (int i = 0; i < own.size(); i++) {
            String a = own.get(i);
            if (a.startsWith("-")) { if (VALUE_FLAGS.contains(a)) i++; continue; }
            verb = a; break;
        }
        boolean write = verb != null && !READ.contains(verb) && !Set.of("auth", "rollout", "completion", "help").contains(verb)
                || ("rollout".equals(verb) && !own.contains("status") && !own.contains("history"));
        return new KubectlCommand(List.copyOf(w), verb, write, false, null);
    }

    private static List<String> words(String line) {
        List<String> w = split(line == null ? "" : line.strip());
        if (!w.isEmpty() && (w.get(0).equals("kubectl") || w.get(0).equals("k"))) w = new ArrayList<>(w.subList(1, w.size()));
        if (w.isEmpty()) throw new KubectlException(400, "Chưa có lệnh");
        return w;
    }

    /** restricted (viewers, or k8s-studio.kubectl.full-access=false): allow-listed subcommands, no local files / identities */
    public static KubectlCommand parse(String line) {
        List<String> w = words(line);

        // words after "--" belong to the command run inside the container (exec): not kubectl flags
        int dd = w.indexOf("--");
        List<String> own = dd < 0 ? w : w.subList(0, dd);

        String verb = null;
        int vi = -1;
        for (int i = 0; i < own.size(); i++) {
            String a = own.get(i);
            if (a.startsWith("-")) { if (VALUE_FLAGS.contains(a)) i++; continue; }
            verb = a; vi = i; break;
        }
        if (verb == null) throw new KubectlException(400, "Thiếu lệnh con (get, describe, logs, apply…)");
        if (REFUSED.containsKey(verb)) throw new KubectlException(403, "Không hỗ trợ kubectl " + verb + " trong console: " + REFUSED.get(verb) + ".");
        boolean write;
        if (READ.contains(verb)) write = false;
        else if (WRITE.contains(verb)) write = true; // diff too: a server-side dry-run needs the same rights as apply
        else if ("rollout".equals(verb)) {
            String sub = next(own, vi);
            if (sub == null) throw new KubectlException(400, "rollout cần lệnh con: status, history, restart, undo, pause, resume");
            write = !Set.of("status", "history").contains(sub);
        } else if ("auth".equals(verb)) {
            String sub = next(own, vi);
            if (!"can-i".equals(sub) && !"whoami".equals(sub)) throw new KubectlException(403, "Chỉ hỗ trợ auth can-i và auth whoami");
            write = false;
        } else throw new KubectlException(403, "kubectl " + verb + " không có trong danh sách lệnh được phép (plugin và lệnh lạ chạy chương trình khác trên máy chủ Kubemap).");

        boolean stdin = false;
        for (int i = 0; i < own.size(); i++) {
            String a = own.get(i);
            if (a.equals("--")) break;
            String name = a.contains("=") ? a.substring(0, a.indexOf('=')) : a;
            for (String b : BAD_FLAGS)
                if (name.equals(b) || (b.length() == 2 && a.startsWith(b) && a.length() > 2 && !a.startsWith("--")))
                    throw new KubectlException(403, "Không dùng được " + b + " trong console: Kubemap tự chọn cluster, danh tính và không cho đọc / ghi file trên máy chủ.");
            // -f is --filename everywhere except logs (--follow)
            boolean fileFlag = name.equals("--filename") || (!"logs".equals(verb) && (name.equals("-f") || (a.startsWith("-f") && !a.startsWith("--") && a.length() > 2)));
            if (fileFlag) {
                String v = a.contains("=") ? a.substring(a.indexOf('=') + 1) : a.length() > 2 && !a.startsWith("--") ? a.substring(2) : i + 1 < own.size() ? own.get(++i) : "";
                if (!v.equals("-")) throw new KubectlException(403, "Chỉ dùng được -f - (dán YAML vào ô bên dưới). Không đọc file hay URL từ máy chủ Kubemap.");
                stdin = true;
            }
            if (name.equals("-o") || name.equals("--output") || (a.startsWith("-o") && !a.startsWith("--") && a.length() > 2)) {
                String v = a.contains("=") ? a.substring(a.indexOf('=') + 1) : a.length() > 2 && !a.startsWith("--") ? a.substring(2) : i + 1 < own.size() ? own.get(i + 1) : "";
                if (v.contains("-file")) throw new KubectlException(403, "Không dùng được -o …-file: đọc file trên máy chủ Kubemap. Viết template ngay trong lệnh.");
            }
        }

        if ("run".equals(verb) && own.stream().anyMatch(x -> Set.of("-i", "-t", "-it", "-ti", "--stdin", "--tty", "--attach", "--rm").contains(x) || x.startsWith("--attach=") || x.startsWith("--rm=")))
            throw new KubectlException(403, "kubectl run -it / --attach / --rm cần terminal tương tác: tạo pod bằng run (không -it), rồi exec -it vào pod đó.");
        Exec exec = "exec".equals(verb) ? interactive(own, vi, dd < 0 ? List.of() : w.subList(dd + 1, w.size())) : null;
        return new KubectlCommand(List.copyOf(w), verb, write, stdin, exec);
    }

    private static String next(List<String> own, int vi) {
        for (int i = vi + 1; i < own.size(); i++) { String a = own.get(i); if (a.startsWith("-")) { if (VALUE_FLAGS.contains(a)) i++; continue; } return a; }
        return null;
    }

    /** exec with -i / -t / -it: who to open a terminal into; null for a plain (non-interactive) exec */
    private static Exec interactive(List<String> own, int vi, List<String> command) {
        boolean tty = false;
        String ns = null, pod = null, container = null;
        for (int i = vi + 1; i < own.size(); i++) {
            String a = own.get(i);
            if (a.equals("-i") || a.equals("-t") || a.equals("-it") || a.equals("-ti") || a.equals("--stdin") || a.equals("--tty")
                    || a.startsWith("--stdin=true") || a.startsWith("--tty=true")) { tty = true; continue; }
            if (a.equals("-n") || a.equals("--namespace")) { ns = i + 1 < own.size() ? own.get(++i) : null; continue; }
            if (a.startsWith("--namespace=")) { ns = a.substring(12); continue; }
            if (a.startsWith("-n") && a.length() > 2 && !a.startsWith("--")) { ns = a.substring(2); continue; }
            if (a.equals("-c") || a.equals("--container")) { container = i + 1 < own.size() ? own.get(++i) : null; continue; }
            if (a.startsWith("--container=")) { container = a.substring(12); continue; }
            if (a.startsWith("-c") && a.length() > 2 && !a.startsWith("--")) { container = a.substring(2); continue; }
            if (a.startsWith("-")) continue;
            if (pod == null) pod = a;
        }
        if (!tty) return null;
        if (pod == null) throw new KubectlException(400, "exec cần tên pod");
        if (pod.contains("/")) {
            String k = pod.substring(0, pod.indexOf('/'));
            if (!k.equals("pod") && !k.equals("pods") && !k.equals("po")) throw new KubectlException(400, "exec -it trong console cần tên pod (ví dụ exec -it my-pod -- sh), không dùng " + k + "/…");
            pod = pod.substring(pod.indexOf('/') + 1);
        }
        return new Exec(ns, pod, container, List.copyOf(command));
    }

    /** shell-like split: '…' literal, "…" with \" \\ \$ \` escapes, \x outside quotes; refuses pipes / redirects / substitutions */
    static List<String> split(String s) {
        List<String> out = new ArrayList<>();
        StringBuilder cur = new StringBuilder();
        boolean any = false;
        for (int i = 0; i < s.length(); i++) {
            char c = s.charAt(i);
            if (c == '\'') {
                int j = s.indexOf('\'', i + 1);
                if (j < 0) throw new KubectlException(400, "Thiếu dấu ' đóng");
                cur.append(s, i + 1, j); i = j; any = true;
            } else if (c == '"') {
                int j = i + 1;
                for (; j < s.length() && s.charAt(j) != '"'; j++) {
                    char d = s.charAt(j);
                    if (d == '\\' && j + 1 < s.length() && "\"\\$`".indexOf(s.charAt(j + 1)) >= 0) { cur.append(s.charAt(++j)); continue; }
                    if (d == '$' && j + 1 < s.length() && (s.charAt(j + 1) == '(' || s.charAt(j + 1) == '{' || Character.isLetter(s.charAt(j + 1))))
                        throw new KubectlException(400, "Console không có biến shell / $(…): viết giá trị trực tiếp");
                    if (d == '`') throw new KubectlException(400, "Console không chạy `…`");
                    cur.append(d);
                }
                if (j >= s.length()) throw new KubectlException(400, "Thiếu dấu \" đóng");
                i = j; any = true;
            } else if (c == '\\' && i + 1 < s.length()) {
                char d = s.charAt(++i);
                if (d != '\n') cur.append(d);
                any = true;
            } else if (Character.isWhitespace(c)) {
                if (any) { out.add(cur.toString()); cur.setLength(0); any = false; }
            } else if ("|;&<>`".indexOf(c) >= 0 || (c == '$' && i + 1 < s.length() && (s.charAt(i + 1) == '(' || s.charAt(i + 1) == '{'))) {
                throw new KubectlException(400, "Console chỉ chạy kubectl, không qua shell: không có pipe |, ;, &&, chuyển hướng < > hay $(…). "
                        + "Lọc bằng -o jsonpath / -o custom-columns / --sort-by / -l / --field-selector.");
            } else {
                cur.append(c); any = true;
            }
        }
        if (any) out.add(cur.toString());
        return out;
    }
}
