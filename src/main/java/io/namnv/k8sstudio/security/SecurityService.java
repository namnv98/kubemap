package io.namnv.k8sstudio.security;

import io.fabric8.kubernetes.api.model.*;
import io.fabric8.kubernetes.api.model.apps.DaemonSet;
import io.fabric8.kubernetes.api.model.apps.Deployment;
import io.fabric8.kubernetes.api.model.apps.StatefulSet;
import io.fabric8.kubernetes.api.model.batch.v1.CronJob;
import io.fabric8.kubernetes.api.model.batch.v1.Job;
import io.fabric8.kubernetes.api.model.networking.v1.Ingress;
import io.fabric8.kubernetes.api.model.networking.v1.NetworkPolicy;
import io.fabric8.kubernetes.api.model.rbac.*;
import io.namnv.k8sstudio.graph.ClusterCache;
import org.springframework.stereotype.Service;

import java.util.*;

/**
 * Security overview computed from the informer cache (no scanner, no agent):
 * workload configuration checks on pod templates, network entry points, and RBAC — who can do what, through which binding.
 */
@Service
public class SecurityService {

    private final ClusterCache cache;

    public SecurityService(ClusterCache cache) {
        this.cache = cache;
    }

    // ================================================================== workload checks

    /** severity: high | medium | low */
    public record Finding(String severity, String check, String title, String detail) {}

    public record WorkloadReport(String id, String kind, String namespace, String name, String serviceAccount, List<Finding> findings) {}

    public List<WorkloadReport> workloads(String ns) {
        List<WorkloadReport> out = new ArrayList<>();
        Map<String, List<NetworkPolicy>> policies = new HashMap<>();
        for (NetworkPolicy p : cache.listOf(NetworkPolicy.class, ns)) policies.computeIfAbsent(p.getMetadata().getNamespace(), k -> new ArrayList<>()).add(p);
        for (Deployment d : cache.listOf(Deployment.class, ns)) out.add(check(d, d.getSpec().getTemplate(), policies));
        for (StatefulSet s : cache.listOf(StatefulSet.class, ns)) out.add(check(s, s.getSpec().getTemplate(), policies));
        for (DaemonSet d : cache.listOf(DaemonSet.class, ns)) out.add(check(d, d.getSpec().getTemplate(), policies));
        for (CronJob c : cache.listOf(CronJob.class, ns)) out.add(check(c, c.getSpec().getJobTemplate().getSpec().getTemplate(), policies));
        for (Job j : cache.listOf(Job.class, ns)) if (controller(j) == null) out.add(check(j, j.getSpec().getTemplate(), policies));
        for (Pod p : cache.listOf(Pod.class, ns)) if (controller(p) == null) {
            PodTemplateSpec t = new PodTemplateSpec(p.getMetadata(), p.getSpec());
            out.add(check(p, t, policies));
        }
        out.removeIf(r -> r.findings().isEmpty());
        out.sort(Comparator.comparingInt((WorkloadReport r) -> -score(r.findings())).thenComparing(WorkloadReport::id));
        return out;
    }

    private static int score(List<Finding> f) {
        return f.stream().mapToInt(x -> switch (x.severity()) { case "high" -> 100; case "medium" -> 10; default -> 1; }).sum();
    }

    /** a policy isolates ingress when policyTypes lists Ingress, or when policyTypes is unset (then Ingress is always implied) */
    private static boolean isolatesIngress(NetworkPolicy p) {
        List<String> types = p.getSpec().getPolicyTypes();
        return types == null || types.isEmpty() || types.contains("Ingress");
    }

    private WorkloadReport check(HasMetadata o, PodTemplateSpec t, Map<String, List<NetworkPolicy>> policies) {
        List<Finding> f = new ArrayList<>();
        PodSpec s = t == null || t.getSpec() == null ? new PodSpec() : t.getSpec();
        var psc = s.getSecurityContext();
        if (Boolean.TRUE.equals(s.getHostNetwork())) f.add(new Finding("high", "hostNetwork", "Dùng mạng của node (hostNetwork)", "Pod thấy và mở cổng trực tiếp trên card mạng của node."));
        if (Boolean.TRUE.equals(s.getHostPID())) f.add(new Finding("high", "hostPID", "Thấy tiến trình của node (hostPID)", "Có thể đọc /proc và gửi tín hiệu tới tiến trình khác trên node."));
        if (Boolean.TRUE.equals(s.getHostIPC())) f.add(new Finding("high", "hostIPC", "Dùng IPC của node (hostIPC)", "Đọc/ghi được bộ nhớ chia sẻ của tiến trình trên node — Baseline cấm như hostNetwork/hostPID."));
        for (Volume v : nzl(s.getVolumes())) if (v.getHostPath() != null) {
            String p = v.getHostPath().getPath();
            boolean sensitive = p != null && (p.equals("/") || p.startsWith("/etc") || p.startsWith("/var/run") || p.startsWith("/run") || p.contains("docker.sock") || p.contains("containerd") || p.startsWith("/proc") || p.startsWith("/sys") || p.startsWith("/root") || p.startsWith("/var/lib/kubelet"));
            f.add(new Finding(sensitive ? "high" : "medium", "hostPath", "Gắn thư mục của node: " + p, "volume " + v.getName() + (sensitive ? " — đường dẫn nhạy cảm, container có thể đọc/sửa node" : "")));
        }
        String podSeccomp = psc == null || psc.getSeccompProfile() == null ? null : psc.getSeccompProfile().getType();
        List<String> noSeccomp = new ArrayList<>(), unconfined = new ArrayList<>();
        List<Container> all = new ArrayList<>(nzl(s.getInitContainers()));
        all.addAll(nzl(s.getContainers()));
        for (Container c : all) {
            var sc = c.getSecurityContext();
            String who = "container " + c.getName();
            boolean privileged = sc != null && Boolean.TRUE.equals(sc.getPrivileged());
            if (privileged) f.add(new Finding("high", "privileged", "Container privileged", who + " có toàn quyền như root trên node."));
            // seccomp: container setting overrides the pod one; privileged containers always run Unconfined (covered above)
            String seccomp = sc != null && sc.getSeccompProfile() != null ? sc.getSeccompProfile().getType() : podSeccomp;
            if (!privileged && seccomp == null) noSeccomp.add(c.getName());
            else if (!privileged && "Unconfined".equals(seccomp)) unconfined.add(c.getName());
            boolean sysAdmin = false;
            if (sc != null && sc.getCapabilities() != null) {
                List<String> add = nzl(sc.getCapabilities().getAdd()).stream().map(x -> x.toUpperCase(Locale.ROOT).replaceFirst("^CAP_", "")).toList();
                sysAdmin = add.contains("SYS_ADMIN") || add.contains("ALL");
                // Pod Security Standards (Baseline): only these may be added; anything else is a violation
                List<String> extra = add.stream().filter(x -> !BASELINE_CAPS.contains(x)).toList();
                List<String> danger = extra.stream().filter(DANGER_CAPS::contains).toList();
                if (!danger.isEmpty()) f.add(new Finding("high", "capabilities", "Thêm capability nguy hiểm: " + String.join(", ", extra), who));
                else if (!extra.isEmpty()) f.add(new Finding("medium", "capabilities", "Thêm capability ngoài mức Baseline: " + String.join(", ", extra), who));
            }
            // effective user: container fields take precedence over the pod's
            Long uid = sc != null && sc.getRunAsUser() != null ? sc.getRunAsUser() : psc == null ? null : psc.getRunAsUser();
            Boolean nonRootFlag = sc != null && sc.getRunAsNonRoot() != null ? sc.getRunAsNonRoot() : psc == null ? null : psc.getRunAsNonRoot();
            if (uid != null && uid == 0) f.add(new Finding("medium", "root", "Chạy bằng root (runAsUser: 0)", who));
            else if (uid == null && !Boolean.TRUE.equals(nonRootFlag)) f.add(new Finding("medium", "root", "Có thể chạy bằng root", who + " không đặt runAsNonRoot / runAsUser — chạy theo user của image."));
            // allowPrivilegeEscalation defaults to true, and is always true when privileged or with CAP_SYS_ADMIN
            if (!privileged && !sysAdmin && (sc == null || !Boolean.FALSE.equals(sc.getAllowPrivilegeEscalation())))
                f.add(new Finding("low", "privEsc", "Không chặn leo quyền", who + " chưa đặt allowPrivilegeEscalation: false."));
            if (sc == null || !Boolean.TRUE.equals(sc.getReadOnlyRootFilesystem()))
                f.add(new Finding("low", "rootfs", "Root filesystem ghi được", who + " chưa đặt readOnlyRootFilesystem: true."));
            String img = c.getImage() == null ? "" : c.getImage();
            String tag = img.contains("@") ? "digest" : img.lastIndexOf(':') > img.lastIndexOf('/') ? img.substring(img.lastIndexOf(':') + 1) : "";
            if (tag.isEmpty() || tag.equals("latest")) f.add(new Finding("medium", "imageTag", "Image không cố định phiên bản: " + img, who + " — mỗi lần pull có thể ra bản khác."));
            var r = c.getResources();
            boolean noLimits = r == null || r.getLimits() == null || r.getLimits().get("memory") == null;
            if (noLimits && nzl(s.getContainers()).contains(c)) f.add(new Finding("low", "limits", "Không giới hạn memory", who + " có thể dùng hết RAM của node."));
            for (ContainerPort p : nzl(c.getPorts())) if (p.getHostPort() != null && p.getHostPort() > 0)
                f.add(new Finding("medium", "hostPort", "Mở hostPort " + p.getHostPort(), who + " nhận traffic trực tiếp trên IP của node."));
        }
        if (!unconfined.isEmpty()) f.add(new Finding("medium", "seccomp", "seccompProfile: Unconfined", "container " + String.join(", ", unconfined) + " tắt seccomp — Baseline không cho phép."));
        if (!noSeccomp.isEmpty()) f.add(new Finding("low", "seccomp", "Không đặt seccompProfile", "container " + String.join(", ", noSeccomp) + " — nên dùng RuntimeDefault."));
        // network policy coverage: is the pod selected by any policy of its namespace?
        Map<String, String> labels = t == null || t.getMetadata() == null ? Map.of() : nzm(t.getMetadata().getLabels());
        boolean covered = nzl(policies.get(o.getMetadata().getNamespace())).stream().anyMatch(p -> matches(p.getSpec().getPodSelector(), labels) && isolatesIngress(p));
        if (!covered && !Boolean.TRUE.equals(s.getHostNetwork()))
            f.add(new Finding("low", "netpol", "Không có NetworkPolicy nào chặn traffic vào", "Không policy Ingress nào chọn pod này: mọi pod trong cluster đều kết nối tới được."));
        // the Pod's automountServiceAccountToken takes precedence; when unset, the ServiceAccount's own setting applies
        Boolean automount = s.getAutomountServiceAccountToken();
        if (automount == null) {
            String sa0 = s.getServiceAccountName() == null || s.getServiceAccountName().isEmpty() ? "default" : s.getServiceAccountName();
            automount = cache.find("ServiceAccount", o.getMetadata().getNamespace(), sa0)
                    .filter(ServiceAccount.class::isInstance).map(x -> ((ServiceAccount) x).getAutomountServiceAccountToken()).orElse(null);
        }
        if (!Boolean.FALSE.equals(automount)) {
            String sa = s.getServiceAccountName() == null || s.getServiceAccountName().isEmpty() ? "default" : s.getServiceAccountName();
            List<String> flags = flagsOf(subjectRules("ServiceAccount", sa, o.getMetadata().getNamespace()));
            if (!flags.isEmpty()) f.add(new Finding(flags.stream().anyMatch(SecurityService::dangerFlag) ? "high" : "medium",
                    "saToken", "Token ServiceAccount có quyền rộng: " + String.join(", ", flags), "ServiceAccount " + sa + " được gắn tự động vào pod."));
        }
        String sa = s.getServiceAccountName() == null || s.getServiceAccountName().isEmpty() ? "default" : s.getServiceAccountName();
        return new WorkloadReport(id(o), o.getKind(), o.getMetadata().getNamespace(), o.getMetadata().getName(), sa, f);
    }

    // ================================================================== entry points

    public record EntryPoint(String severity, String kind, String id, String namespace, String name, String how, String detail) {}

    public List<EntryPoint> entryPoints(String ns) {
        List<EntryPoint> out = new ArrayList<>();
        for (var svc : cache.listOf(io.fabric8.kubernetes.api.model.Service.class, ns)) {
            var sp = svc.getSpec();
            String ports = String.join(", ", nzl(sp.getPorts()).stream().map(p -> p.getPort() + (p.getNodePort() != null ? "→" + p.getNodePort() : "") + "/" + p.getProtocol()).toList());
            if ("LoadBalancer".equals(sp.getType())) {
                String addr = svc.getStatus() == null || svc.getStatus().getLoadBalancer() == null ? "" : String.join(", ", nzl(svc.getStatus().getLoadBalancer().getIngress()).stream()
                        .map(i -> i.getIp() != null ? i.getIp() : i.getHostname()).filter(Objects::nonNull).toList());
                boolean open = nzl(sp.getLoadBalancerSourceRanges()).isEmpty();
                out.add(new EntryPoint(open ? "high" : "medium", "Service", id(svc), svc.getMetadata().getNamespace(), svc.getMetadata().getName(), "LoadBalancer",
                        (addr.isEmpty() ? "" : addr + " · ") + ports + (open ? " · mở cho mọi nguồn (không có loadBalancerSourceRanges)" : " · giới hạn " + String.join(",", sp.getLoadBalancerSourceRanges()))));
            } else if ("NodePort".equals(sp.getType()))
                out.add(new EntryPoint("medium", "Service", id(svc), svc.getMetadata().getNamespace(), svc.getMetadata().getName(), "NodePort", ports + " trên IP của các node"));
            if (!nzl(sp.getExternalIPs()).isEmpty())
                out.add(new EntryPoint("medium", "Service", id(svc), svc.getMetadata().getNamespace(), svc.getMetadata().getName(), "externalIPs", String.join(", ", sp.getExternalIPs())));
        }
        for (Ingress i : cache.listOf(Ingress.class, ns)) {
            Set<String> tlsHosts = new HashSet<>();
            nzl(i.getSpec().getTls()).forEach(t -> tlsHosts.addAll(nzl(t.getHosts())));
            List<String> hosts = nzl(i.getSpec().getRules()).stream().map(r -> r.getHost() == null ? "*" : r.getHost()).distinct().toList();
            List<String> plain = hosts.stream().filter(h -> !tlsHosts.contains(h)).toList();
            List<String> missingSecrets = nzl(i.getSpec().getTls()).stream().map(t -> t.getSecretName())
                    .filter(n -> n != null && cache.find("Secret", i.getMetadata().getNamespace(), n).isEmpty()).toList();
            String detail = String.join(", ", hosts) + (plain.isEmpty() ? " · TLS" : " · không TLS: " + String.join(", ", plain))
                    + (missingSecrets.isEmpty() ? "" : " · thiếu Secret TLS: " + String.join(", ", missingSecrets));
            out.add(new EntryPoint(plain.isEmpty() && missingSecrets.isEmpty() ? "low" : "medium", "Ingress", id(i), i.getMetadata().getNamespace(), i.getMetadata().getName(), "Ingress", detail));
        }
        for (Pod p : cache.listOf(Pod.class, ns)) {
            if (Boolean.TRUE.equals(p.getSpec().getHostNetwork()))
                out.add(new EntryPoint("medium", "Pod", id(p), p.getMetadata().getNamespace(), p.getMetadata().getName(), "hostNetwork", "node " + p.getSpec().getNodeName()));
            for (Container c : nzl(p.getSpec().getContainers())) for (ContainerPort cp : nzl(c.getPorts()))
                if (cp.getHostPort() != null && cp.getHostPort() > 0 && !Boolean.TRUE.equals(p.getSpec().getHostNetwork()))
                    out.add(new EntryPoint("medium", "Pod", id(p), p.getMetadata().getNamespace(), p.getMetadata().getName(), "hostPort", cp.getHostPort() + "/" + cp.getProtocol() + " trên node " + p.getSpec().getNodeName()));
        }
        out.sort(Comparator.comparing((EntryPoint e) -> rank(e.severity())).thenComparing(EntryPoint::id));
        return out;
    }

    private static int rank(String s) { return switch (s) { case "high" -> 0; case "medium" -> 1; default -> 2; }; }

    // ================================================================== RBAC

    /** one effective rule of a subject: where it applies (namespace or cluster-wide) and through which binding / role */
    /**
     * Whether Secrets are encrypted in etcd. There is no API for it, so: k3s / RKE2 record their server flags on the node
     * (annotation k3s.io/node-args / rke2.io/node-args; RKE2 encrypts by default), kubeadm runs kube-apiserver as a static
     * pod whose flags are visible; managed clusters (EKS, GKE, AKS…) show nothing, the provider's console does.
     * status: on / off / unknown; how: where the answer comes from; check: a command to confirm it.
     */
    public record Encryption(String status, String how, String check) {}

    public Encryption encryptionAtRest() {
        for (io.fabric8.kubernetes.api.model.Node n : cache.listOf(io.fabric8.kubernetes.api.model.Node.class, null)) {
            Map<String, String> a = n.getMetadata().getAnnotations() == null ? Map.of() : n.getMetadata().getAnnotations();
            String k3s = a.get("k3s.io/node-args"), rke2 = a.get("rke2.io/node-args");
            if (rke2 != null && rke2.contains("\"server\""))
                return new Encryption(rke2.contains("--secrets-encryption=false") ? "off" : "on", "tham số server RKE2 (mặc định bật)", "sudo rke2 secrets-encrypt status");
            if (k3s != null && k3s.contains("\"server\""))
                return new Encryption(k3s.contains("--secrets-encryption") ? "on" : "off",
                        k3s.contains("--secrets-encryption") ? "tham số server k3s có --secrets-encryption" : "tham số server k3s không có --secrets-encryption (mặc định tắt)",
                        "sudo k3s secrets-encrypt status");
        }
        for (Pod p : cache.listOf(Pod.class, "kube-system")) {
            if (!"kube-system".equals(p.getMetadata().getNamespace()) || p.getMetadata().getLabels() == null
                    || !"kube-apiserver".equals(p.getMetadata().getLabels().get("component"))) continue;
            boolean on = nzl(p.getSpec().getContainers()).stream().flatMap(c -> java.util.stream.Stream.concat(nzl(c.getCommand()).stream(), nzl(c.getArgs()).stream()))
                    .anyMatch(x -> x.startsWith("--encryption-provider-config"));
            return new Encryption(on ? "on" : "off", "tham số của Pod kube-apiserver (" + p.getMetadata().getName() + ")",
                    "xem --encryption-provider-config trong /etc/kubernetes/manifests/kube-apiserver.yaml");
        }
        return new Encryption("unknown", "cụm không để lộ cấu hình kube-apiserver (thường là cụm managed)",
                "EKS: envelope encryption bằng KMS · GKE: application-layer secrets encryption · AKS: KMS etcd encryption");
    }

    public record Grant(String scope, String binding, String bindingKind, String role, String roleKind, List<String> verbs, List<String> apiGroups,
                        List<String> resources, List<String> resourceNames, List<String> nonResourceURLs) {}

    public record SubjectReport(String kind, String name, String namespace, boolean system, List<String> flags, List<Grant> grants) {}

    public List<SubjectReport> subjects(String ns) {
        Map<String, SubjectReport> out = new TreeMap<>();
        Map<String, List<Grant>> grants = new HashMap<>();
        Map<String, String[]> who = new HashMap<>();
        forEachGrant(ns, (s, g) -> {
            String key = s.getKind() + "\u0000" + nz(s.getNamespace()) + "\u0000" + s.getName();
            grants.computeIfAbsent(key, k -> new ArrayList<>()).add(g);
            who.put(key, new String[]{s.getKind(), s.getName(), s.getNamespace()});
        });
        grants.forEach((key, gs) -> {
            String[] w = who.get(key);
            boolean system = w[1].startsWith("system:") || (w[2] != null && w[2].startsWith("kube-") && "ServiceAccount".equals(w[0]));
            out.put(key, new SubjectReport(w[0], w[1], w[2], system, flagsOf(gs), gs));
        });
        List<SubjectReport> list = new ArrayList<>(out.values());
        list.sort(Comparator.comparing(SubjectReport::system).thenComparing(r -> -r.flags().size()).thenComparing(SubjectReport::kind).thenComparing(SubjectReport::name));
        return list;
    }

    public record Allowed(String kind, String name, String namespace, String scope, String binding, String role) {}

    /** "who can <verb> <resource> in <namespace>" — namespace null = in any namespace (scope says where) */
    public List<Allowed> whoCan(String verb, String resource, String group, String namespace) {
        String res = resource.contains("/") ? resource.substring(0, resource.indexOf('/')) : resource;
        String sub = resource.contains("/") ? resource.substring(resource.indexOf('/') + 1) : null;
        List<Allowed> out = new ArrayList<>();
        forEachGrant(null, (s, g) -> {
            if (namespace != null && !"cluster".equals(g.scope()) && !namespace.equals(g.scope())) return;
            if (!any(g.verbs(), verb) || !any(g.apiGroups(), group == null ? "" : group)) return;
            boolean resOk = g.resources().stream().anyMatch(r -> r.equals("*") || r.equals(resource) || (sub == null && r.equals(res)) || (sub != null && (r.equals(res + "/*") || r.equals("*/" + sub))));
            if (!resOk) return;
            out.add(new Allowed(s.getKind(), s.getName(), s.getNamespace(), g.scope(), g.bindingKind() + " " + g.binding(), g.roleKind() + " " + g.role()));
        });
        out.sort(Comparator.comparing(Allowed::kind).thenComparing(Allowed::name));
        return out;
    }

    private interface GrantSink { void accept(Subject s, Grant g); }

    /** every (subject, rule) pair from RoleBindings (in ns, or all when ns is null) and all ClusterRoleBindings */
    private void forEachGrant(String ns, GrantSink sink) {
        Map<String, ClusterRole> clusterRoles = new HashMap<>();
        cache.listOf(ClusterRole.class, null).forEach(r -> clusterRoles.put(r.getMetadata().getName(), r));
        for (ClusterRoleBinding b : cache.listOf(ClusterRoleBinding.class, null)) {
            ClusterRole r = clusterRoles.get(b.getRoleRef().getName());
            for (Subject s : nzl(b.getSubjects())) for (PolicyRule rule : r == null ? List.<PolicyRule>of() : nzl(r.getRules()))
                sink.accept(s, grant("cluster", b.getMetadata().getName(), "ClusterRoleBinding", r.getMetadata().getName(), "ClusterRole", rule));
        }
        for (RoleBinding b : cache.listOf(RoleBinding.class, ns)) {
            String bns = b.getMetadata().getNamespace();
            List<PolicyRule> rules;
            String roleKind = b.getRoleRef().getKind();
            if ("ClusterRole".equals(roleKind)) {
                ClusterRole r = clusterRoles.get(b.getRoleRef().getName());
                rules = r == null ? List.of() : nzl(r.getRules());
            } else {
                Role r = cache.find("Role", bns, b.getRoleRef().getName()).map(Role.class::cast).orElse(null);
                rules = r == null ? List.of() : nzl(r.getRules());
            }
            for (Subject s : nzl(b.getSubjects())) {
                Subject subj = s;
                if ("ServiceAccount".equals(s.getKind()) && (s.getNamespace() == null || s.getNamespace().isEmpty()))
                    subj = new SubjectBuilder(s).withNamespace(bns).build();
                for (PolicyRule rule : rules) sink.accept(subj, grant(bns, b.getMetadata().getName(), "RoleBinding", b.getRoleRef().getName(), roleKind, rule));
            }
        }
    }

    private List<Grant> subjectRules(String kind, String name, String ns) {
        List<Grant> out = new ArrayList<>();
        forEachGrant(null, (s, g) -> {
            if (!kind.equals(s.getKind()) || !name.equals(s.getName())) return;
            if ("ServiceAccount".equals(kind) && !Objects.equals(ns, s.getNamespace())) return;
            out.add(g);
        });
        // every ServiceAccount is also in these groups
        if ("ServiceAccount".equals(kind)) for (String grp : List.of("system:serviceaccounts", "system:serviceaccounts:" + ns, "system:authenticated"))
            forEachGrant(null, (s, g) -> { if ("Group".equals(s.getKind()) && grp.equals(s.getName()) && !g.role().startsWith("system:")) out.add(g); });
        return out;
    }

    private static Grant grant(String scope, String binding, String bindingKind, String role, String roleKind, PolicyRule r) {
        return new Grant(scope, binding, bindingKind, role, roleKind, nzl(r.getVerbs()), nzl(r.getApiGroups()), nzl(r.getResources()),
                nzl(r.getResourceNames()), nzl(r.getNonResourceURLs()));
    }

    /** risk flags of a set of grants (cluster-admin, read secrets, exec, escalation, workloads, wildcard) */
    static List<String> flagsOf(List<Grant> gs) {
        Set<String> f = new LinkedHashSet<>();
        for (Grant g : gs) {
            boolean cluster = "cluster".equals(g.scope());
            boolean starAll = g.verbs().contains("*") && g.resources().contains("*") && g.apiGroups().contains("*");
            if (starAll && cluster) f.add("cluster-admin");
            else if (starAll) f.add("admin namespace " + g.scope());
            if (g.resources().contains("*") || g.verbs().contains("*")) f.add("wildcard");
            if (core(g) && hasRes(g, "secrets") && (any(g.verbs(), "get") || any(g.verbs(), "list") || any(g.verbs(), "watch"))) f.add("đọc Secret");
            // create = exec over SPDY / WebSocket (1.35+); get = WebSocket exec on older clusters
            if (core(g) && (hasRes(g, "pods/exec") || hasRes(g, "pods/attach")) && (any(g.verbs(), "create") || any(g.verbs(), "get"))) f.add("exec vào pod");
            boolean rbacGroup = any(g.apiGroups(), "rbac.authorization.k8s.io");
            // escalate / bind only mean something on roles / clusterroles; impersonate on users / groups / serviceaccounts / userextras / uids
            if (rbacGroup && (hasRes(g, "roles") || hasRes(g, "clusterroles")) && (any(g.verbs(), "escalate") || any(g.verbs(), "bind"))
                    || any(g.verbs(), "impersonate") && (core(g) && (hasRes(g, "users") || hasRes(g, "groups") || hasRes(g, "serviceaccounts"))
                        || any(g.apiGroups(), "authentication.k8s.io") && (hasRes(g, "userextras/*") || hasRes(g, "uids")))
                    || (rbacGroup && (hasRes(g, "rolebindings") || hasRes(g, "clusterrolebindings")) && (any(g.verbs(), "create") || any(g.verbs(), "update") || any(g.verbs(), "patch"))))
                f.add("leo quyền");
            if ((core(g) && (hasRes(g, "pods") || hasRes(g, "replicationcontrollers"))
                    || any(g.apiGroups(), "apps") && (hasRes(g, "deployments") || hasRes(g, "daemonsets") || hasRes(g, "statefulsets") || hasRes(g, "replicasets"))
                    || any(g.apiGroups(), "batch") && (hasRes(g, "jobs") || hasRes(g, "cronjobs")))
                    && (any(g.verbs(), "create") || any(g.verbs(), "update") || any(g.verbs(), "patch"))) f.add("tạo/sửa workload");
            if (core(g) && hasRes(g, "nodes/proxy")) f.add("nodes/proxy");
        }
        return new ArrayList<>(f);
    }

    /** flags that make a subject (and a pod carrying its token) "high"; keep in sync with DANGER in security.js */
    static boolean dangerFlag(String f) {
        return f.equals("cluster-admin") || f.equals("đọc Secret") || f.equals("leo quyền") || f.equals("exec vào pod") || f.equals("nodes/proxy");
    }

    /** capabilities the Pod Security Standards Baseline profile allows to add */
    private static final Set<String> BASELINE_CAPS = Set.of("AUDIT_WRITE", "CHOWN", "DAC_OVERRIDE", "FOWNER", "FSETID", "KILL", "MKNOD",
            "NET_BIND_SERVICE", "SETFCAP", "SETGID", "SETPCAP", "SETUID", "SYS_CHROOT");
    /** capabilities that (nearly) break container isolation */
    private static final Set<String> DANGER_CAPS = Set.of("ALL", "SYS_ADMIN", "NET_ADMIN", "SYS_PTRACE", "SYS_MODULE", "SYS_RAWIO", "DAC_READ_SEARCH", "BPF", "PERFMON", "SYS_BOOT");

    private static boolean core(Grant g) { return any(g.apiGroups(), ""); }
    private static boolean hasRes(Grant g, String r) { return g.resources().contains("*") || g.resources().contains(r); }
    private static boolean any(List<String> l, String v) { return l.contains("*") || l.contains(v); }

    // ================================================================== helpers

    private static boolean matches(LabelSelector sel, Map<String, String> labels) {
        if (sel == null) return true;
        for (var e : nzm(sel.getMatchLabels()).entrySet()) if (!e.getValue().equals(labels.get(e.getKey()))) return false;
        for (var e : nzl(sel.getMatchExpressions())) {
            String v = labels.get(e.getKey());
            switch (e.getOperator()) {
                case "In" -> { if (v == null || !nzl(e.getValues()).contains(v)) return false; }
                case "NotIn" -> { if (v != null && nzl(e.getValues()).contains(v)) return false; }
                case "Exists" -> { if (v == null) return false; }
                case "DoesNotExist" -> { if (v != null) return false; }
                default -> { return false; }
            }
        }
        return true;
    }

    private static OwnerReference controller(HasMetadata o) {
        return nzl(o.getMetadata().getOwnerReferences()).stream().filter(r -> Boolean.TRUE.equals(r.getController())).findFirst().orElse(null);
    }

    private static String id(HasMetadata o) { return o.getKind() + "/" + nz(o.getMetadata().getNamespace()) + "/" + o.getMetadata().getName(); }
    private static String nz(String s) { return s == null ? "" : s; }
    private static <T> List<T> nzl(List<T> l) { return l == null ? List.of() : l; }
    private static <K, V> Map<K, V> nzm(Map<K, V> m) { return m == null ? Map.of() : m; }
}
