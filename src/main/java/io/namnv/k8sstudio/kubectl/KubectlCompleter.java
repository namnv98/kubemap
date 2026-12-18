package io.namnv.k8sstudio.kubectl;

import io.namnv.k8sstudio.cluster.KubeConnection;
import io.namnv.k8sstudio.kubectl.KubectlBinaries.KubectlException;
import org.springframework.stereotype.Component;

import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.util.*;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;

/**
 * Tab completion for the kubectl console from kubectl itself: {@code kubectl __complete <words…> <partial>} — the
 * hidden command bash / zsh / fish completion call. It knows every subcommand, the flags of each one, and asks the
 * cluster for names, so the console suggests exactly what a shell would.
 *
 * Output: one candidate per line ("value\tdescription"), then ":<directive>" (cobra's ShellCompDirective bit set:
 * 1 error, 2 no space after, 4 no file completion, 8 / 16 file filters, 32 keep order).
 */
@Component
public class KubectlCompleter {

    public record Item(String v, String d) {}

    public record Result(List<Item> items, boolean noSpace, boolean keepOrder, String error) {
        static Result none(String error) { return new Result(List.of(), false, false, error); }
    }

    private final KubectlBinaries bins;
    private final KubeConnection connection;

    public KubectlCompleter(KubectlBinaries bins, KubeConnection connection) {
        this.bins = bins;
        this.connection = connection;
    }

    /** line = the text up to the cursor; full = may use any flag / subcommand (as in the console) */
    public Result complete(String line, boolean full) {
        List<String> words;
        try {
            words = new ArrayList<>(KubectlCommand.split(line == null ? "" : line));
        } catch (KubectlException e) {
            return Result.none(e.getMessage());
        }
        boolean trailing = line != null && !line.isEmpty() && Character.isWhitespace(line.charAt(line.length() - 1));
        if (trailing || words.isEmpty()) words.add("");
        if (words.size() > 1 && (words.get(0).equals("kubectl") || words.get(0).equals("k"))) words.remove(0);
        if (!full && !allowed(words)) return Result.none(null);

        KubectlBinaries.Binary bin = bins.active();
        if (bin == null) return Result.none("nobin");
        List<String> argv = new ArrayList<>(List.of(bin.path(), "__complete"));
        var sel = connection.selection();
        boolean ownFile = sel != null && sel.file() != null;
        if (ownFile) { argv.add("--kubeconfig"); argv.add(sel.file()); }
        if (sel != null && sel.context() != null) { argv.add("--context"); argv.add(sel.context()); }
        argv.addAll(words);

        ProcessBuilder pb = new ProcessBuilder(argv).redirectError(ProcessBuilder.Redirect.DISCARD);
        if (ownFile) pb.environment().remove("KUBECONFIG");
        if (!full) { pb.environment().remove("KUBERC"); pb.environment().put("KUBECTL_KUBERC", "false"); }
        pb.environment().put("KUBECTL_ACTIVE_HELP", "0");
        try {
            Process p = pb.start();
            p.getOutputStream().close();
            // read while it runs (a full pipe would block it); give up after a few seconds (an unreachable cluster)
            var read = CompletableFuture.supplyAsync(() -> {
                try (var in = p.getInputStream()) { return in.readNBytes(4 << 20); }
                catch (IOException e) { return new byte[0]; }
            });
            try {
                byte[] out = read.get(6, TimeUnit.SECONDS);
                p.waitFor(1, TimeUnit.SECONDS);
                return parse(new String(out, StandardCharsets.UTF_8));
            } catch (TimeoutException e) {
                return Result.none("kubectl không trả lời kịp");
            } catch (ExecutionException e) {
                return Result.none(null);
            } finally {
                if (p.isAlive()) p.destroyForcibly();
            }
        } catch (IOException e) {
            return Result.none(e.getMessage());
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
            return Result.none(null);
        }
    }

    static Result parse(String out) {
        List<Item> items = new ArrayList<>();
        int directive = 0;
        for (String l : out.split("\n")) {
            if (l.isEmpty() || l.startsWith("_activeHelp_")) continue;
            if (l.startsWith(":")) {
                try { directive = Integer.parseInt(l.substring(1).trim()); } catch (NumberFormatException ignored) { }
                continue;
            }
            if (l.startsWith("Completion ended with directive")) continue;
            int tab = l.indexOf('\t');
            items.add(tab < 0 ? new Item(l, "") : new Item(l.substring(0, tab), l.substring(tab + 1)));
            if (items.size() >= 1000) break;
        }
        if ((directive & 1) != 0) return Result.none(null);
        return new Result(items, (directive & 2) != 0, (directive & 32) != 0, null);
    }

    /** the restricted console (viewers, full-access=false): no other identity / cluster / file flags, built-in subcommands only (no plugins) */
    private static boolean allowed(List<String> words) {
        for (String a : words) {
            String name = a.contains("=") ? a.substring(0, a.indexOf('=')) : a;
            for (String b : KubectlCommand.BAD_FLAGS)
                if (name.equals(b) && !name.equals(words.get(words.size() - 1))) return false;
        }
        String verb = words.stream().limit(words.size() - 1).filter(w -> !w.startsWith("-")).findFirst().orElse(null);
        return verb == null || KubectlCommand.READ.contains(verb) || KubectlCommand.WRITE.contains(verb)
                || Set.of("rollout", "auth").contains(verb);
    }
}
