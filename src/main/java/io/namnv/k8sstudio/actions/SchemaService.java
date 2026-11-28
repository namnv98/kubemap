package io.namnv.k8sstudio.actions;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import io.fabric8.kubernetes.client.KubernetesClient;
import io.namnv.k8sstudio.cluster.KubeConnection;
import org.springframework.stereotype.Service;

import java.util.ArrayDeque;
import java.util.Deque;
import java.util.LinkedHashMap;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;

/**
 * The OpenAPI v3 schema of one kind, from the cluster itself (/openapi/v3/apis/{group}/{version}), so it matches the
 * cluster's version and covers custom resources (the API server publishes CRD schemas there too). Used by the form
 * editor. Only the schemas reachable from the kind's own one are returned.
 */
@Service
public class SchemaService {

    private static final ObjectMapper JSON = new ObjectMapper();
    private static final String REF = "#/components/schemas/";

    private final KubernetesClient client;
    private final Map<String, Map<String, Object>> byKind = new ConcurrentHashMap<>();

    public SchemaService(KubernetesClient client, KubeConnection connection) {
        this.client = client;
        connection.onSwitch(byKind::clear);
    }

    /** { root: schema name, schemas: { name: schema } }; null when the cluster has no schema for it */
    public Map<String, Object> schema(String apiVersion, String kind) {
        return byKind.computeIfAbsent(apiVersion + "/" + kind, k -> load(apiVersion, kind));
    }

    private Map<String, Object> load(String apiVersion, String kind) {
        String group = apiVersion.contains("/") ? apiVersion.substring(0, apiVersion.indexOf('/')) : "";
        String version = apiVersion.substring(apiVersion.indexOf('/') + 1);
        String raw;
        try {
            raw = client.raw(group.isEmpty() ? "/openapi/v3/api/" + version : "/openapi/v3/apis/" + group + "/" + version);
        } catch (RuntimeException e) {
            throw new ActionService.ActionException(502, "Không lấy được schema OpenAPI: " + e.getMessage());
        }
        if (raw == null) throw new ActionService.ActionException(404, "Cluster không có schema cho " + apiVersion);
        JsonNode schemas;
        try {
            schemas = JSON.readTree(raw).path("components").path("schemas");
        } catch (Exception e) {
            throw new ActionService.ActionException(502, "Schema OpenAPI không đọc được: " + e.getMessage());
        }
        String root = null;
        for (var it = schemas.fields(); it.hasNext() && root == null; ) {
            var e = it.next();
            for (JsonNode gvk : e.getValue().path("x-kubernetes-group-version-kind"))
                if (kind.equals(gvk.path("kind").asText()) && group.equals(gvk.path("group").asText()) && version.equals(gvk.path("version").asText())) {
                    root = e.getKey();
                    break;
                }
        }
        if (root == null) throw new ActionService.ActionException(404, "Cluster không có schema cho " + kind + " (" + apiVersion + ")");
        Map<String, Object> out = new LinkedHashMap<>();
        Deque<String> todo = new ArrayDeque<>(java.util.List.of(root));
        while (!todo.isEmpty()) {
            String name = todo.pop();
            if (out.containsKey(name) || !schemas.has(name)) continue;
            JsonNode s = schemas.get(name);
            out.put(name, s);
            collectRefs(s, todo);
        }
        return Map.of("root", root, "schemas", out);
    }

    private static void collectRefs(JsonNode n, Deque<String> todo) {
        if (n.isObject()) {
            JsonNode ref = n.get("$ref");
            if (ref != null && ref.isTextual() && ref.asText().startsWith(REF)) todo.push(ref.asText().substring(REF.length()));
            n.elements().forEachRemaining(c -> collectRefs(c, todo));
        } else if (n.isArray()) n.elements().forEachRemaining(c -> collectRefs(c, todo));
    }
}
