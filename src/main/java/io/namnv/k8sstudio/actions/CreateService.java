package io.namnv.k8sstudio.actions;

import com.fasterxml.jackson.dataformat.yaml.YAMLFactory;
import com.fasterxml.jackson.dataformat.yaml.YAMLGenerator;
import com.fasterxml.jackson.dataformat.yaml.YAMLMapper;
import io.fabric8.kubernetes.api.model.APIGroup;
import io.fabric8.kubernetes.api.model.APIResource;
import io.fabric8.kubernetes.api.model.GenericKubernetesResource;
import io.fabric8.kubernetes.api.model.HasMetadata;
import io.fabric8.kubernetes.api.model.ObjectMeta;
import io.fabric8.kubernetes.api.model.apiextensions.v1.CustomResourceDefinition;
import io.fabric8.kubernetes.api.model.apiextensions.v1.JSONSchemaProps;
import io.fabric8.kubernetes.client.KubernetesClient;
import io.fabric8.kubernetes.client.KubernetesClientException;
import io.fabric8.kubernetes.client.utils.KubernetesSerialization;
import io.namnv.k8sstudio.graph.ClusterCache;
import org.springframework.stereotype.Service;

import java.io.ByteArrayInputStream;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Objects;
import java.util.Optional;
import java.util.concurrent.ConcurrentHashMap;

/**
 * Creating resources from YAML, the way most Kubernetes UIs do it (Freelens, Headlamp, OpenShift "Import YAML",
 * Rancher "Import YAML"): several documents at once, one result per object, the namespace defaulted for namespaced
 * kinds and dropped for cluster-scoped ones, server-generated fields (status, uid, resourceVersion…) stripped.
 * <ul>
 *   <li>mode "create": POST, an object that already exists is an error (nothing is overwritten);</li>
 *   <li>mode "apply": server-side apply as field manager "k8s-studio" — creates or updates, like
 *       {@code kubectl apply --server-side}.</li>
 * </ul>
 * dryRun validates everything against the API server (schema, admission) without changing anything.
 * Templates: a skeleton for any kind the cluster serves; for a custom resource, the spec fields of its CRD schema
 * (required ones filled in, optional ones as comments).
 */
@Service
public class CreateService {

    public record Result(String kind, String apiVersion, String namespace, String name, String action, String error) {}
    public record Template(String kind, String apiVersion, boolean namespaced, String yaml) {}
    record Kind(String apiVersion, String kind, boolean namespaced) {}

    private static final int MAX_OBJECTS = 200;
    private static final YAMLMapper YAML = new YAMLMapper(YAMLFactory.builder()
            .enable(YAMLGenerator.Feature.MINIMIZE_QUOTES)
            .enable(YAMLGenerator.Feature.INDENT_ARRAYS_WITH_INDICATOR)
            .disable(YAMLGenerator.Feature.WRITE_DOC_START_MARKER)
            .build());

    private final KubernetesClient client;
    private final ClusterCache cache;
    private final AuditLog audit;
    private final KubernetesSerialization ser;
    /** "apiVersion|kind" → namespaced (discovery); cleared with the cluster context */
    private final Map<String, Optional<Boolean>> scope = new ConcurrentHashMap<>();
    private volatile String scopeCtx;

    public CreateService(KubernetesClient client, ClusterCache cache, AuditLog audit) {
        this.client = client;
        this.cache = cache;
        this.audit = audit;
        this.ser = client.getKubernetesSerialization();
    }

    public List<Result> apply(String yaml, String defaultNs, String mode, boolean dryRun) {
        boolean ssa = "apply".equals(mode);
        List<HasMetadata> items;
        try {
            items = new ArrayList<>(client.load(new ByteArrayInputStream(yaml.getBytes(StandardCharsets.UTF_8))).items());
        } catch (RuntimeException e) {
            throw new ActionService.ActionException(400, "YAML không hợp lệ: " + rootMessage(e));
        }
        items.removeIf(Objects::isNull);
        if (items.isEmpty()) throw new ActionService.ActionException(400, "Không có object nào trong YAML");
        if (items.size() > MAX_OBJECTS) throw new ActionService.ActionException(400, "Quá nhiều object (" + items.size() + ", tối đa " + MAX_OBJECTS + ")");
        String ns0 = blank(defaultNs) ? "default" : defaultNs;
        List<Result> out = new ArrayList<>();
        for (HasMetadata item : items) out.add(one(item, ns0, ssa, dryRun));
        return out;
    }

    private Result one(HasMetadata item, String defaultNs, boolean ssa, boolean dryRun) {
        String kind = item.getKind(), av = item.getApiVersion();
        ObjectMeta meta = item.getMetadata();
        String name = meta == null ? null : !blank(meta.getName()) ? meta.getName() : meta.getGenerateName();
        if (blank(kind) || blank(av)) return new Result(kind, av, null, name, null, "Thiếu apiVersion hoặc kind");
        if (meta == null || blank(meta.getName()) && blank(meta.getGenerateName()))
            return new Result(kind, av, null, name, null, "Thiếu metadata.name");
        if (ssa && blank(meta.getName()))
            return new Result(kind, av, null, name, null, "generateName chỉ dùng được với chế độ \"Tạo mới\"");
        Boolean namespaced = namespaced(av, kind);
        if (namespaced == null) return new Result(kind, av, null, name, null, "Cluster không phục vụ " + kind + " (" + av + ")");
        if (namespaced && blank(meta.getNamespace())) meta.setNamespace(defaultNs);
        if (!namespaced) meta.setNamespace(null);
        String ns = meta.getNamespace();

        // a generic copy without what the server owns, so every kind (custom ones too) goes the same way
        GenericKubernetesResource obj = ser.convertValue(item, GenericKubernetesResource.class);
        obj.getAdditionalProperties().remove("status");
        ObjectMeta m = obj.getMetadata();
        m.setResourceVersion(null); m.setUid(null); m.setCreationTimestamp(null); m.setManagedFields(null);
        m.setGeneration(null); m.setDeletionTimestamp(null); m.setSelfLink(null);
        if (m.getOwnerReferences() != null) { // an owner without uid (pasted from a clean export) can't be valid
            m.getOwnerReferences().removeIf(r -> blank(r.getUid()));
            if (m.getOwnerReferences().isEmpty()) m.setOwnerReferences(null);
        }

        String target = kind + " " + (ns == null ? "" : ns + "/") + name;
        try {
            boolean exists = !blank(m.getName()) && client.resource(obj).get() != null;
            String action;
            HasMetadata saved;
            if (ssa) {
                var res = dryRun ? client.resource(obj).dryRun() : client.resource(obj);
                saved = res.fieldManager(ManifestService.FIELD_MANAGER).serverSideApply();
                action = exists ? "configured" : "created";
            } else {
                if (exists) return new Result(kind, av, ns, name, null, "Đã tồn tại (dùng chế độ Apply để cập nhật)");
                var res = dryRun ? client.resource(obj).dryRun() : client.resource(obj);
                // checked absent above, so apply creates it, owned by "k8s-studio" (a later Apply or edit then has no
                // conflict with the library's default manager); generateName needs a plain POST
                saved = blank(m.getName()) ? res.create() : res.fieldManager(ManifestService.FIELD_MANAGER).serverSideApply();
                action = "created";
            }
            if (saved != null && saved.getMetadata() != null && !blank(saved.getMetadata().getName())) name = saved.getMetadata().getName();
            if (!dryRun) audit.record(cache.context(), ssa ? "apply" : "create", kind + " " + (ns == null ? "" : ns + "/") + name, null, null);
            return new Result(kind, av, ns, name, action, null);
        } catch (KubernetesClientException e) {
            String msg = e.getStatus() != null && e.getStatus().getMessage() != null ? e.getStatus().getMessage() : rootMessage(e);
            if (e.getCode() == 409 && msg.startsWith("Apply failed")) msg = "Xung đột field với manager khác: " + msg;
            if (!dryRun) audit.record(cache.context(), ssa ? "apply" : "create", target, null, new RuntimeException(msg));
            return new Result(kind, av, ns, name, null, msg);
        } catch (RuntimeException e) {
            return new Result(kind, av, ns, name, null, rootMessage(e));
        }
    }

    /** namespaced or not, from API discovery; null = the cluster doesn't serve this kind */
    Boolean namespaced(String apiVersion, String kind) {
        String ctx = cache.context();
        if (!Objects.equals(ctx, scopeCtx)) { scope.clear(); scopeCtx = ctx; }
        return scope.computeIfAbsent(apiVersion + "|" + kind, k -> {
            try {
                var list = client.getApiResources(apiVersion);
                if (list == null) return Optional.empty();
                return list.getResources().stream().filter(r -> kind.equals(r.getKind()) && !r.getName().contains("/"))
                        .findFirst().map(APIResource::getNamespaced);
            } catch (RuntimeException e) {
                return Optional.empty();
            }
        }).orElse(null);
    }

    // ------------------------------------------------------------------ templates

    /** a skeleton for kind (of API group, "" = find it), or empty when the cluster doesn't serve it */
    public Optional<Template> template(String kind, String group, String namespace) {
        Kind k = resolve(kind, group);
        if (k == null) return Optional.empty();
        Map<String, Object> doc = new LinkedHashMap<>();
        doc.put("apiVersion", k.apiVersion());
        doc.put("kind", k.kind());
        Map<String, Object> meta = new LinkedHashMap<>();
        meta.put("name", "my-" + k.kind().toLowerCase());
        if (k.namespaced()) meta.put("namespace", blank(namespace) ? "default" : namespace);
        doc.put("metadata", meta);
        StringBuilder y = new StringBuilder();
        try {
            y.append(YAML.writeValueAsString(doc));
        } catch (Exception e) {
            throw new ActionService.ActionException(500, e.getMessage());
        }
        crdSpec(k).ifPresent(y::append);
        return Optional.of(new Template(k.kind(), k.apiVersion(), k.namespaced(), y.toString()));
    }

    private Kind resolve(String kind, String group) {
        if (!blank(group)) {
            for (ClusterCache.CustomType t : cache.customTypes())
                if (t.kind().equals(kind) && t.group().equals(group)) return new Kind(t.group() + "/" + t.version(), t.kind(), t.namespaced());
        }
        // built-in (or a group we don't mirror): core v1 first, then each group's preferred version
        List<String> versions = new ArrayList<>();
        if (blank(group)) versions.add("v1");
        try {
            for (APIGroup g : client.getApiGroups().getGroups()) {
                if (!blank(group) && !g.getName().equals(group)) continue;
                if (g.getPreferredVersion() != null) versions.add(g.getPreferredVersion().getGroupVersion());
            }
        } catch (RuntimeException e) {
            // discovery failed: only core v1 is tried
        }
        for (String gv : versions) {
            Boolean ns = namespaced(gv, kind);
            if (ns != null) return new Kind(gv, kind, ns);
        }
        return null;
    }

    /** spec of a custom resource from its CRD schema: required fields filled in, optional ones commented out */
    private Optional<String> crdSpec(Kind k) {
        int slash = k.apiVersion().indexOf('/');
        if (slash < 0) return Optional.empty();
        String group = k.apiVersion().substring(0, slash), version = k.apiVersion().substring(slash + 1);
        CustomResourceDefinition crd = cache.crd(group, k.kind()).orElse(null);
        if (crd == null) return Optional.empty();
        JSONSchemaProps schema = crd.getSpec().getVersions().stream().filter(v -> version.equals(v.getName())).findFirst()
                .map(v -> v.getSchema() == null ? null : v.getSchema().getOpenAPIV3Schema()).orElse(null);
        JSONSchemaProps spec = schema == null || schema.getProperties() == null ? null : schema.getProperties().get("spec");
        if (spec == null || spec.getProperties() == null || spec.getProperties().isEmpty()) return Optional.of("spec: {}\n");
        List<String> required = spec.getRequired() == null ? List.of() : spec.getRequired();
        StringBuilder y = new StringBuilder("spec:\n");
        spec.getProperties().forEach((field, p) -> {
            String doc = p.getDescription() == null ? "" : p.getDescription().strip().split("\\R", 2)[0];
            if (doc.length() > 100) doc = doc.substring(0, 99) + "…";
            String value = placeholder(p);
            if (required.contains(field)) y.append("  ").append(field).append(": ").append(value).append(doc.isEmpty() ? "" : "  # " + doc).append('\n');
            else y.append("  # ").append(field).append(": ").append(value).append(doc.isEmpty() ? "" : "  # " + doc).append('\n');
        });
        return Optional.of(y.toString());
    }

    private static String placeholder(JSONSchemaProps p) {
        if (p.getEnum() != null && !p.getEnum().isEmpty()) return String.valueOf(p.getEnum().get(0).asText());
        String t = p.getType() == null ? "" : p.getType();
        return switch (t) {
            case "string" -> "\"\"";
            case "integer", "number" -> "0";
            case "boolean" -> "false";
            case "array" -> "[]";
            case "object" -> "{}";
            default -> "\"\"";
        };
    }

    private static boolean blank(String s) {
        return s == null || s.isBlank();
    }

    private static String rootMessage(Throwable t) {
        while (t.getCause() != null && t.getCause() != t) t = t.getCause();
        return String.valueOf(t.getMessage());
    }
}
