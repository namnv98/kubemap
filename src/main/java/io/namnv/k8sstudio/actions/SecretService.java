package io.namnv.k8sstudio.actions;

import io.fabric8.kubernetes.api.model.Secret;
import io.fabric8.kubernetes.client.KubernetesClient;
import io.fabric8.kubernetes.client.KubernetesClientException;
import io.namnv.k8sstudio.graph.ClusterCache;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.stereotype.Service;

import java.nio.charset.StandardCharsets;
import java.util.Base64;
import java.util.LinkedHashMap;
import java.util.Map;
import java.util.regex.Pattern;

/**
 * Keys of a Secret / ConfigMap one at a time: reveal a Secret value, set / add / rename / remove a key (text or a file).
 * <p>
 * Elsewhere the UI never gets Secret values (YAML and the panel show key names and sizes only). These calls are POSTs,
 * so only admins get them (SecurityConfig) and they pass WriteGuardFilter (header + Origin). Each one goes to the audit
 * log (who, which object and key, never the value). {@code k8s-studio.secrets.reveal=false} turns the Secret ones off.
 */
@Service
public class SecretService {

    private static final Pattern KEY = Pattern.compile("[-._a-zA-Z0-9]+");
    private static final int MAX_VALUE = 1 << 20; // the API server limits a whole Secret / ConfigMap (all keys together) to 1 MiB

    private final KubernetesClient client;
    private final ClusterCache cache;
    private final AuditLog audit;
    private final boolean enabled;

    public SecretService(KubernetesClient client, ClusterCache cache, AuditLog audit,
                         @Value("${k8s-studio.secrets.reveal:true}") boolean enabled) {
        this.client = client;
        this.cache = cache;
        this.audit = audit;
        this.enabled = enabled;
    }

    public boolean enabled() {
        return enabled;
    }

    /** text: the value as UTF-8 text, or null when it isn't text (certificates in DER, keystores…); base64: always, for download */
    public record Revealed(String key, String text, String base64, int size) {}

    public Revealed reveal(String namespace, String name, String key) {
        return audited("secret-reveal", "Secret", namespace, name, "key=" + key, () -> {
            Secret s = load(namespace, name);
            String b64 = s.getData() == null ? null : s.getData().get(key);
            if (b64 == null) throw new ActionService.ActionException(404, "Secret " + name + " không có key " + key);
            byte[] raw = Base64.getMimeDecoder().decode(b64);
            return new Revealed(key, utf8(raw), b64, raw.length);
        });
    }

    /**
     * Change the keys of a Secret's data. {@code key} null: remove {@code oldKey}. Otherwise set {@code key} (renaming
     * {@code oldKey} when given and different) to: the file in {@code base64}, else the text in {@code value}, else, for a
     * rename, the old key's value. The other keys are left alone.
     */
    public String set(String namespace, String name, String oldKey, String key, String value, String base64) {
        byte[] raw = bytes(oldKey, key, value, base64);
        return audited(key == null ? "secret-delete-key" : "secret-set", "Secret", namespace, name, describe(oldKey, key), () -> {
            Secret s = load(namespace, name);
            if (Boolean.TRUE.equals(s.getImmutable())) throw new ActionService.ActionException(409, "Secret " + name + " là immutable: không sửa được");
            String msg = plan(keysOf(s.getData(), null), oldKey, key, "Secret", name);
            fits(sizes(null, s.getData()), oldKey, key, raw, "Secret", name);
            client.secrets().inNamespace(namespace).withName(name).edit(sec -> {
                Map<String, String> d = copy(sec.getData());
                String kept = oldKey == null ? null : d.remove(oldKey);
                if (key != null) d.put(key, raw != null ? Base64.getEncoder().encodeToString(raw) : kept);
                sec.setData(d);
                return sec;
            });
            return msg;
        });
    }

    /**
     * The same for a ConfigMap (not governed by secrets.reveal: ConfigMaps hold no secrets). Text goes to data, anything
     * else (a binary file) to binaryData; a key moves between the two when its value changes kind.
     */
    public String setConfigMap(String namespace, String name, String oldKey, String key, String value, String base64) {
        byte[] raw = bytes(oldKey, key, value, base64);
        return audited(key == null ? "configmap-delete-key" : "configmap-set", "ConfigMap", namespace, name, describe(oldKey, key), () -> {
            var res = client.configMaps().inNamespace(namespace).withName(name);
            var cm = res.get();
            if (cm == null) throw new ActionService.ActionException(404, "ConfigMap " + name + " không tồn tại");
            if (Boolean.TRUE.equals(cm.getImmutable())) throw new ActionService.ActionException(409, "ConfigMap " + name + " là immutable: không sửa được");
            String msg = plan(keysOf(cm.getData(), cm.getBinaryData()), oldKey, key, "ConfigMap", name);
            fits(sizes(cm.getData(), cm.getBinaryData()), oldKey, key, raw, "ConfigMap", name);
            res.edit(c -> {
                Map<String, String> text = copy(c.getData()), bin = copy(c.getBinaryData());
                String keptText = oldKey == null ? null : text.remove(oldKey), keptBin = oldKey == null ? null : bin.remove(oldKey);
                if (key != null) {
                    text.remove(key);
                    bin.remove(key);
                    if (raw != null && io.namnv.k8sstudio.graph.DetailsService.isText(raw)) text.put(key, new String(raw, StandardCharsets.UTF_8));
                    else if (raw != null) bin.put(key, Base64.getEncoder().encodeToString(raw));
                    else if (keptText != null) text.put(key, keptText);
                    else bin.put(key, keptBin);
                }
                c.setData(text.isEmpty() && c.getData() == null ? null : text);
                c.setBinaryData(bin.isEmpty() ? null : bin);
                return c;
            });
            return msg;
        });
    }

    /** the new value's bytes: the file (base64), else the typed text; null = keep the old key's value (a rename) */
    private static byte[] bytes(String oldKey, String key, String value, String base64) {
        if (key == null) return null; // remove
        if (!KEY.matcher(key).matches() || key.length() > 253)
            throw new ActionService.ActionException(400, "Tên key chỉ gồm chữ, số, '-', '_' hoặc '.'");
        byte[] raw;
        try {
            raw = base64 != null ? Base64.getDecoder().decode(base64.replaceAll("\\s", "")) : value != null ? value.getBytes(StandardCharsets.UTF_8) : null;
        } catch (IllegalArgumentException e) {
            throw new ActionService.ActionException(400, "File không đọc được (base64 sai)");
        }
        if (raw == null && oldKey == null) throw new ActionService.ActionException(400, "Thiếu giá trị");
        if (raw != null && raw.length > MAX_VALUE) throw new ActionService.ActionException(400, "Giá trị quá lớn: cả " + "Secret / ConfigMap tối đa 1 MiB");
        return raw;
    }

    /** byte size of every key, as the API server counts them: text as UTF-8, base64 values decoded */
    private static Map<String, Long> sizes(Map<String, String> text, Map<String, String> b64) {
        Map<String, Long> out = new LinkedHashMap<>();
        if (text != null) text.forEach((k, v) -> out.put(k, v == null ? 0L : v.getBytes(StandardCharsets.UTF_8).length));
        if (b64 != null) b64.forEach((k, v) -> {
            long n;
            try { n = v == null ? 0 : Base64.getMimeDecoder().decode(v).length; } catch (IllegalArgumentException e) { n = v.length(); }
            out.put(k, n);
        });
        return out;
    }

    /** the whole object after the change must stay within 1 MiB: say so before the API server refuses it */
    private static void fits(Map<String, Long> sizes, String oldKey, String key, byte[] raw, String kind, String name) {
        if (key == null) return; // removing only shrinks it
        long kept = oldKey == null ? 0 : sizes.getOrDefault(oldKey, 0L);
        long others = sizes.entrySet().stream().filter(e -> !e.getKey().equals(oldKey) && !e.getKey().equals(key)).mapToLong(Map.Entry::getValue).sum();
        long total = others + (raw != null ? raw.length : kept);
        if (total > MAX_VALUE)
            throw new ActionService.ActionException(413, String.format("%s %s sẽ thành %s, vượt giới hạn 1 MiB của Kubernetes (cả object). Các key khác đã dùng %s, chỉ còn trống %s.",
                    kind, name, human(total), human(others), human(Math.max(0, MAX_VALUE - others))));
    }

    private static String human(long b) {
        return b < 1024 ? b + " B" : b < 1 << 20 ? String.format("%.1f KiB", b / 1024.0) : String.format("%.2f MiB", b / 1048576.0);
    }

    private static Map<String, String> copy(Map<String, String> m) {
        return new LinkedHashMap<>(m == null ? Map.of() : m);
    }

    private static java.util.Set<String> keysOf(Map<String, String> a, Map<String, String> b) {
        java.util.Set<String> out = new java.util.HashSet<>(a == null ? java.util.Set.of() : a.keySet());
        if (b != null) out.addAll(b.keySet());
        return out;
    }

    private static String describe(String oldKey, String key) {
        return key == null ? "key=" + oldKey : oldKey != null && !oldKey.equals(key) ? "key=" + oldKey + " → " + key : "key=" + key;
    }

    /** checks the change against the current keys; the toast message */
    private static String plan(java.util.Set<String> keys, String oldKey, String key, String kind, String name) {
        if (oldKey != null && !keys.contains(oldKey)) throw new ActionService.ActionException(404, kind + " " + name + " không có key " + oldKey);
        if (key == null) {
            if (oldKey == null) throw new ActionService.ActionException(400, "Thiếu key cần xoá");
            return "Đã xoá key " + oldKey + " của " + kind + " " + name;
        }
        boolean rename = oldKey != null && !oldKey.equals(key);
        if ((rename || oldKey == null) && keys.contains(key)) throw new ActionService.ActionException(409, "Key " + key + " đã có trong " + kind + " " + name);
        return rename ? "Đã đổi key " + oldKey + " thành " + key + " của " + kind + " " + name
                : (keys.contains(key) ? "Đã đổi giá trị key " : "Đã thêm key ") + key + " của " + kind + " " + name;
    }

    /** one ConfigMap key's raw bytes (for values too large to send with the panel's details) */
    public byte[] configMapValue(String namespace, String name, String key) {
        var cm = client.configMaps().inNamespace(namespace).withName(name).get();
        if (cm == null) throw new ActionService.ActionException(404, "ConfigMap " + name + " không tồn tại");
        if (cm.getData() != null && cm.getData().containsKey(key)) return cm.getData().get(key).getBytes(StandardCharsets.UTF_8);
        if (cm.getBinaryData() != null && cm.getBinaryData().containsKey(key)) return Base64.getMimeDecoder().decode(cm.getBinaryData().get(key));
        throw new ActionService.ActionException(404, "ConfigMap " + name + " không có key " + key);
    }

    private Secret load(String namespace, String name) {
        if (!enabled) throw new ActionService.ActionException(403, "Xem / sửa giá trị Secret đang tắt (k8s-studio.secrets.reveal=false)");
        Secret s = client.secrets().inNamespace(namespace).withName(name).get();
        if (s == null) throw new ActionService.ActionException(404, "Secret " + name + " không tồn tại");
        return s;
    }

    private static String utf8(byte[] raw) {
        return io.namnv.k8sstudio.graph.DetailsService.isText(raw) ? new String(raw, StandardCharsets.UTF_8) : null;
    }

    private <T> T audited(String action, String kind, String namespace, String name, String detail, java.util.concurrent.Callable<T> body) {
        String ctx = cache.context(), target = kind + " " + namespace + "/" + name;
        try {
            T r = body.call();
            audit.record(ctx, action, target, detail, null);
            return r;
        } catch (ActionService.ActionException e) {
            audit.record(ctx, action, target, detail, e);
            throw e;
        } catch (KubernetesClientException e) {
            String msg = e.getStatus() != null && e.getStatus().getMessage() != null ? e.getStatus().getMessage() : e.getMessage();
            ActionService.ActionException ae = new ActionService.ActionException(e.getCode() >= 400 ? e.getCode() : 502, msg);
            audit.record(ctx, action, target, detail, ae);
            throw ae;
        } catch (Exception e) {
            ActionService.ActionException ae = new ActionService.ActionException(500, String.valueOf(e.getMessage()));
            audit.record(ctx, action, target, detail, ae);
            throw ae;
        }
    }
}
