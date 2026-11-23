package io.namnv.k8sstudio.graph;

import io.fabric8.kubernetes.api.model.*;
import io.fabric8.kubernetes.api.model.apiextensions.v1.CustomResourceDefinition;
import io.fabric8.kubernetes.api.model.apiextensions.v1.CustomResourceDefinitionVersion;
import io.fabric8.kubernetes.api.model.apps.DaemonSet;
import io.fabric8.kubernetes.api.model.apps.Deployment;
import io.fabric8.kubernetes.api.model.apps.ReplicaSet;
import io.fabric8.kubernetes.api.model.apps.StatefulSet;
import io.fabric8.kubernetes.api.model.autoscaling.v2.HorizontalPodAutoscaler;
import io.fabric8.kubernetes.api.model.batch.v1.CronJob;
import io.fabric8.kubernetes.api.model.batch.v1.Job;
import io.fabric8.kubernetes.api.model.discovery.v1.EndpointSlice;
import io.fabric8.kubernetes.api.model.networking.v1.Ingress;
import io.fabric8.kubernetes.api.model.networking.v1.IngressClass;
import io.fabric8.kubernetes.api.model.networking.v1.NetworkPolicy;
import io.fabric8.kubernetes.api.model.policy.v1.PodDisruptionBudget;
import io.fabric8.kubernetes.api.model.rbac.ClusterRole;
import io.fabric8.kubernetes.api.model.rbac.ClusterRoleBinding;
import io.fabric8.kubernetes.api.model.rbac.Role;
import io.fabric8.kubernetes.api.model.rbac.RoleBinding;
import io.fabric8.kubernetes.api.model.storage.StorageClass;
import io.fabric8.kubernetes.client.KubernetesClient;
import io.fabric8.kubernetes.client.dsl.Informable;
import io.fabric8.kubernetes.client.dsl.base.ResourceDefinitionContext;
import io.fabric8.kubernetes.client.informers.ResourceEventHandler;
import io.fabric8.kubernetes.client.informers.SharedIndexInformer;
import io.namnv.k8sstudio.cluster.KubeConnection;
import jakarta.annotation.PreDestroy;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.stereotype.Component;

import java.util.*;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.CopyOnWriteArrayList;

/**
 * In-memory mirror of the cluster, kept up to date by fabric8 informers (one LIST, then WATCH).
 * Informers retry forever, so the app starts even when the cluster is unreachable and recovers on its own.
 * Custom resources get an informer per CRD, created/removed as CRDs come and go.
 */
@Component
public class ClusterCache {

    private static final Logger log = LoggerFactory.getLogger(ClusterCache.class);

    private final KubernetesClient client;
    private final boolean customResourcesEnabled;
    private final Map<String, SharedIndexInformer<? extends HasMetadata>> informers = new ConcurrentHashMap<>();
    private final Map<String, String> errors = new ConcurrentHashMap<>();
    private final List<Runnable> listeners = new CopyOnWriteArrayList<>();
    /** bumped on every cluster switch; callbacks from the previous cluster's informers are ignored */
    private volatile int generation;

    volatile SharedIndexInformer<Namespace> namespaces;
    volatile SharedIndexInformer<Node> nodes;
    volatile SharedIndexInformer<Pod> pods;
    volatile SharedIndexInformer<Deployment> deployments;
    volatile SharedIndexInformer<ReplicaSet> replicaSets;
    volatile SharedIndexInformer<StatefulSet> statefulSets;
    volatile SharedIndexInformer<DaemonSet> daemonSets;
    volatile SharedIndexInformer<Job> jobs;
    volatile SharedIndexInformer<CronJob> cronJobs;
    volatile SharedIndexInformer<io.fabric8.kubernetes.api.model.Service> services;
    volatile SharedIndexInformer<EndpointSlice> endpointSlices;
    volatile SharedIndexInformer<Ingress> ingresses;
    volatile SharedIndexInformer<IngressClass> ingressClasses;
    volatile SharedIndexInformer<PersistentVolumeClaim> pvcs;
    volatile SharedIndexInformer<PersistentVolume> pvs;
    volatile SharedIndexInformer<StorageClass> storageClasses;
    volatile SharedIndexInformer<ConfigMap> configMaps;
    volatile SharedIndexInformer<Secret> secrets;
    volatile SharedIndexInformer<ServiceAccount> serviceAccounts;
    volatile SharedIndexInformer<Role> roles;
    volatile SharedIndexInformer<RoleBinding> roleBindings;
    volatile SharedIndexInformer<ClusterRole> clusterRoles;
    volatile SharedIndexInformer<ClusterRoleBinding> clusterRoleBindings;
    volatile SharedIndexInformer<HorizontalPodAutoscaler> hpas;
    volatile SharedIndexInformer<PodDisruptionBudget> pdbs;
    volatile SharedIndexInformer<NetworkPolicy> networkPolicies;
    volatile SharedIndexInformer<Event> events;
    volatile SharedIndexInformer<CustomResourceDefinition> crds;
    // quotas & defaults, legacy workloads, scheduling / runtime classes, admission, certificates, aggregated APIs, CSI
    volatile SharedIndexInformer<ResourceQuota> resourceQuotas;
    volatile SharedIndexInformer<LimitRange> limitRanges;
    volatile SharedIndexInformer<ReplicationController> replicationControllers;
    volatile SharedIndexInformer<io.fabric8.kubernetes.api.model.scheduling.v1.PriorityClass> priorityClasses;
    volatile SharedIndexInformer<io.fabric8.kubernetes.api.model.node.v1.RuntimeClass> runtimeClasses;
    volatile SharedIndexInformer<io.fabric8.kubernetes.api.model.admissionregistration.v1.MutatingWebhookConfiguration> mutatingWebhooks;
    volatile SharedIndexInformer<io.fabric8.kubernetes.api.model.admissionregistration.v1.ValidatingWebhookConfiguration> validatingWebhooks;
    volatile SharedIndexInformer<io.fabric8.kubernetes.api.model.admissionregistration.v1.ValidatingAdmissionPolicy> admissionPolicies;
    volatile SharedIndexInformer<io.fabric8.kubernetes.api.model.admissionregistration.v1.ValidatingAdmissionPolicyBinding> admissionPolicyBindings;
    volatile SharedIndexInformer<io.fabric8.kubernetes.api.model.certificates.v1.CertificateSigningRequest> csrs;
    /** apiregistration.k8s.io has no fabric8 model class: generic objects */
    volatile SharedIndexInformer<GenericKubernetesResource> apiServices;
    volatile SharedIndexInformer<io.fabric8.kubernetes.api.model.storage.VolumeAttachment> volumeAttachments;
    volatile SharedIndexInformer<io.fabric8.kubernetes.api.model.storage.CSIDriver> csiDrivers;
    volatile SharedIndexInformer<io.fabric8.kubernetes.api.model.storage.CSINode> csiNodes;
    /** leader-election leases (all namespaces but kube-node-lease); renewed every few seconds → no graph pushes of their own */
    volatile SharedIndexInformer<io.fabric8.kubernetes.api.model.coordination.v1.Lease> leases;
    /** node heartbeats (kube-node-lease), for `describe node`; renewed every ~10s, so they don't trigger graph pushes */
    volatile SharedIndexInformer<io.fabric8.kubernetes.api.model.coordination.v1.Lease> nodeLeases;

    /** Built-in kinds that only some clusters serve (newer / beta APIs) and need no typed model: watched as generic
     *  objects, and only when discovery says the API exists, so an older cluster shows no informer errors.
     *  kind, group ("" = core), plural, namespaced, live (push graph updates on change) */
    private record ExtraSpec(String kind, String group, String plural, boolean namespaced, boolean live) {}
    private static final List<ExtraSpec> EXTRA_SPECS = List.of(
            new ExtraSpec("Endpoints", "", "endpoints", true, false),
            new ExtraSpec("PodTemplate", "", "podtemplates", true, true),
            new ExtraSpec("ControllerRevision", "apps", "controllerrevisions", true, true),
            new ExtraSpec("IPAddress", "networking.k8s.io", "ipaddresses", false, true),
            new ExtraSpec("ServiceCIDR", "networking.k8s.io", "servicecidrs", false, true),
            new ExtraSpec("FlowSchema", "flowcontrol.apiserver.k8s.io", "flowschemas", false, false),
            new ExtraSpec("PriorityLevelConfiguration", "flowcontrol.apiserver.k8s.io", "prioritylevelconfigurations", false, false),
            new ExtraSpec("ClusterTrustBundle", "certificates.k8s.io", "clustertrustbundles", false, true),
            new ExtraSpec("PodCertificateRequest", "certificates.k8s.io", "podcertificaterequests", true, true),
            new ExtraSpec("CSIStorageCapacity", "storage.k8s.io", "csistoragecapacities", true, false),
            new ExtraSpec("VolumeAttributesClass", "storage.k8s.io", "volumeattributesclasses", false, true),
            new ExtraSpec("MutatingAdmissionPolicy", "admissionregistration.k8s.io", "mutatingadmissionpolicies", false, true),
            new ExtraSpec("MutatingAdmissionPolicyBinding", "admissionregistration.k8s.io", "mutatingadmissionpolicybindings", false, true),
            new ExtraSpec("ResourceClaim", "resource.k8s.io", "resourceclaims", true, true),
            new ExtraSpec("ResourceClaimTemplate", "resource.k8s.io", "resourceclaimtemplates", true, true),
            new ExtraSpec("ResourceSlice", "resource.k8s.io", "resourceslices", false, true),
            new ExtraSpec("DeviceClass", "resource.k8s.io", "deviceclasses", false, true),
            new ExtraSpec("DeviceTaintRule", "resource.k8s.io", "devicetaintrules", false, true),
            new ExtraSpec("StorageVersionMigration", "storagemigration.k8s.io", "storageversionmigrations", false, true),
            // alpha / beta APIs (off unless the cluster enables them)
            new ExtraSpec("StorageVersion", "internal.apiserver.k8s.io", "storageversions", false, false),
            new ExtraSpec("EvictionRequest", "lifecycle.k8s.io", "evictionrequests", true, true),
            new ExtraSpec("Workload", "scheduling.k8s.io", "workloads", true, true),
            new ExtraSpec("PodGroup", "scheduling.k8s.io", "podgroups", true, true),
            new ExtraSpec("CompositePodGroup", "scheduling.k8s.io", "compositepodgroups", true, true),
            new ExtraSpec("LeaseCandidate", "coordination.k8s.io", "leasecandidates", true, false),
            new ExtraSpec("ResourcePoolStatusRequest", "resource.k8s.io", "resourcepoolstatusrequests", false, true));
    public record ExtraType(String kind, String group, String version, boolean namespaced,
                            SharedIndexInformer<GenericKubernetesResource> informer) {}
    /** kind -> informer, for the EXTRA_SPECS the cluster serves */
    private final Map<String, ExtraType> extraTypes = new ConcurrentHashMap<>();

    /** CRD name -> informer of its objects. */
    private final Map<String, CustomType> customTypes = new ConcurrentHashMap<>();

    public record CustomType(String crd, String group, String version, String kind, String plural, boolean namespaced,
                             SharedIndexInformer<GenericKubernetesResource> informer) {}

    public ClusterCache(KubernetesClient client, KubeConnection connection,
                        @Value("${k8s-studio.custom-resources.enabled:true}") boolean customResourcesEnabled) {
        this.client = client;
        this.customResourcesEnabled = customResourcesEnabled;
        start();
        connection.onSwitch(this::restart);
    }

    /**
     * Cluster switched (the client proxy already points at the new one): drop every informer and its cached
     * objects, then inform on the new cluster. The UI briefly shows "đang đồng bộ…" while they sync.
     */
    private synchronized void restart() {
        generation++;
        informers.values().forEach(SharedIndexInformer::stop);
        informers.clear();
        customTypes.clear();
        extraTypes.clear();
        errors.clear();
        start();
        changed();
    }

    private void start() {
        namespaces = inform("namespaces", client.namespaces());
        nodes = inform("nodes", client.nodes());
        pods = inform("pods", client.pods().inAnyNamespace());
        deployments = inform("deployments", client.apps().deployments().inAnyNamespace());
        replicaSets = inform("replicasets", client.apps().replicaSets().inAnyNamespace());
        statefulSets = inform("statefulsets", client.apps().statefulSets().inAnyNamespace());
        daemonSets = inform("daemonsets", client.apps().daemonSets().inAnyNamespace());
        jobs = inform("jobs", client.batch().v1().jobs().inAnyNamespace());
        cronJobs = inform("cronjobs", client.batch().v1().cronjobs().inAnyNamespace());
        services = inform("services", client.services().inAnyNamespace());
        endpointSlices = inform("endpointslices", client.discovery().v1().endpointSlices().inAnyNamespace());
        ingresses = inform("ingresses", client.network().v1().ingresses().inAnyNamespace());
        ingressClasses = inform("ingressclasses", client.network().v1().ingressClasses());
        pvcs = inform("pvcs", client.persistentVolumeClaims().inAnyNamespace());
        pvs = inform("pvs", client.persistentVolumes());
        storageClasses = inform("storageclasses", client.storage().v1().storageClasses());
        configMaps = inform("configmaps", client.configMaps().inAnyNamespace());
        secrets = inform("secrets", client.secrets().inAnyNamespace());
        serviceAccounts = inform("serviceaccounts", client.serviceAccounts().inAnyNamespace());
        roles = inform("roles", client.rbac().roles().inAnyNamespace());
        roleBindings = inform("rolebindings", client.rbac().roleBindings().inAnyNamespace());
        clusterRoles = inform("clusterroles", client.rbac().clusterRoles());
        clusterRoleBindings = inform("clusterrolebindings", client.rbac().clusterRoleBindings());
        hpas = inform("hpas", client.autoscaling().v2().horizontalPodAutoscalers().inAnyNamespace());
        pdbs = inform("pdbs", client.policy().v1().podDisruptionBudget().inAnyNamespace());
        networkPolicies = inform("networkpolicies", client.network().v1().networkPolicies().inAnyNamespace());
        events = inform("events", client.v1().events().inAnyNamespace());
        crds = inform("crds", client.apiextensions().v1().customResourceDefinitions());
        nodeLeases = inform("nodeleases", client.leases().inNamespace("kube-node-lease"), false);
        resourceQuotas = inform("resourcequotas", client.resourceQuotas().inAnyNamespace());
        limitRanges = inform("limitranges", client.limitRanges().inAnyNamespace());
        replicationControllers = inform("replicationcontrollers", client.replicationControllers().inAnyNamespace());
        priorityClasses = inform("priorityclasses", client.scheduling().v1().priorityClasses());
        runtimeClasses = inform("runtimeclasses", client.resources(io.fabric8.kubernetes.api.model.node.v1.RuntimeClass.class));
        mutatingWebhooks = inform("mutatingwebhooks", client.admissionRegistration().v1().mutatingWebhookConfigurations());
        validatingWebhooks = inform("validatingwebhooks", client.admissionRegistration().v1().validatingWebhookConfigurations());
        admissionPolicies = inform("admissionpolicies", client.admissionRegistration().v1().validatingAdmissionPolicies());
        admissionPolicyBindings = inform("admissionpolicybindings", client.admissionRegistration().v1().validatingAdmissionPolicyBindings());
        csrs = inform("csrs", client.certificates().v1().certificateSigningRequests());
        apiServices = inform("apiservices", client.genericKubernetesResources(new ResourceDefinitionContext.Builder()
                .withGroup("apiregistration.k8s.io").withVersion("v1").withKind("APIService").withPlural("apiservices").withNamespaced(false).build()));
        volumeAttachments = inform("volumeattachments", client.storage().v1().volumeAttachments());
        csiDrivers = inform("csidrivers", client.storage().v1().csiDrivers());
        csiNodes = inform("csinodes", client.storage().v1().csiNodes());
        leases = inform("leases", client.leases().inAnyNamespace(), false);
        informExtras();
        if (customResourcesEnabled) {
            int gen = generation;
            crds.addEventHandler(new ResourceEventHandler<>() {
                @Override public void onAdd(CustomResourceDefinition crd) { if (gen == generation) syncCustomType(crd); }
                @Override public void onUpdate(CustomResourceDefinition o, CustomResourceDefinition crd) { if (gen == generation) syncCustomType(crd); }
                @Override public void onDelete(CustomResourceDefinition crd, boolean unknown) { if (gen == generation) dropCustomType(crd.getMetadata().getName()); }
            });
        }
    }

    private <T extends HasMetadata> SharedIndexInformer<T> inform(String name, Informable<T> op) {
        return inform(name, op, true);
    }

    private <T extends HasMetadata> SharedIndexInformer<T> inform(String name, Informable<T> op, boolean notify) {
        SharedIndexInformer<T> inf = op.runnableInformer(0);
        int gen = generation;
        if (notify) inf.addEventHandler(new ResourceEventHandler<>() {
            @Override public void onAdd(T obj) { changed(); }
            @Override public void onUpdate(T oldObj, T newObj) { changed(); }
            @Override public void onDelete(T obj, boolean unknownFinalStateUnknown) { changed(); }
        });
        inf.exceptionHandler((started, t) -> {
            if (gen != generation) return false; // informer of a cluster we switched away from
            String msg = t.getCause() != null ? t.getCause().getMessage() : t.getMessage();
            if (!Objects.equals(errors.put(name, msg), msg)) log.warn("informer {} failed: {} (retrying)", name, msg);
            changed();
            return true; // keep retrying with backoff
        });
        informers.put(name, inf);
        inf.start().whenComplete((v, t) -> {
            if (t == null && gen == generation) {
                errors.remove(name);
                log.info("informer {} synced ({} objects)", name, inf.getStore().list().size());
                changed();
            }
        });
        return inf;
    }

    // ------------------------------------------------------------------ optional built-in kinds

    /** served version of group/plural: the group's preferred version first, then the others; null = not served */
    private String servedVersion(String group, String plural) {
        try {
            List<String> versions = new ArrayList<>();
            if (group.isEmpty()) versions.add("v1");
            else {
                var g = client.getApiGroup(group);
                if (g == null) return null;
                if (g.getPreferredVersion() != null) versions.add(g.getPreferredVersion().getVersion());
                g.getVersions().forEach(v -> { if (!versions.contains(v.getVersion())) versions.add(v.getVersion()); });
            }
            for (String v : versions) {
                var list = client.getApiResources(group.isEmpty() ? v : group + "/" + v);
                if (list != null && list.getResources().stream().anyMatch(r -> plural.equals(r.getName()))) return v;
            }
        } catch (RuntimeException e) {
            log.debug("discovery of {}/{} failed: {}", group, plural, e.getMessage());
        }
        return null;
    }

    private void informExtras() {
        for (ExtraSpec x : EXTRA_SPECS) {
            String v = servedVersion(x.group(), x.plural());
            if (v == null) continue;
            var op = client.genericKubernetesResources(new ResourceDefinitionContext.Builder()
                    .withGroup(x.group()).withVersion(v).withKind(x.kind()).withPlural(x.plural()).withNamespaced(x.namespaced()).build());
            SharedIndexInformer<GenericKubernetesResource> inf = x.namespaced()
                    ? inform(x.plural(), op.inAnyNamespace(), x.live()) : inform(x.plural(), op, x.live());
            extraTypes.put(x.kind(), new ExtraType(x.kind(), x.group(), v, x.namespaced(), inf));
        }
    }

    public Collection<ExtraType> extraTypes() { return extraTypes.values(); }

    /** optional built-in kinds this cluster does not serve (the menu leaves them out) */
    public List<String> unservedKinds() {
        return EXTRA_SPECS.stream().map(ExtraSpec::kind).filter(k -> !extraTypes.containsKey(k)).toList();
    }

    // ------------------------------------------------------------------ custom resources

    private synchronized void syncCustomType(CustomResourceDefinition crd) {
        String name = crd.getMetadata().getName();
        var spec = crd.getSpec();
        String version = spec.getVersions().stream().filter(v -> Boolean.TRUE.equals(v.getStorage()))
                .map(CustomResourceDefinitionVersion::getName).findFirst()
                .orElse(spec.getVersions().get(0).getName());
        CustomType existing = customTypes.get(name);
        if (existing != null && existing.version().equals(version)) return;
        if (existing != null) dropCustomType(name);
        boolean namespaced = "Namespaced".equals(spec.getScope());
        var ctx = new ResourceDefinitionContext.Builder()
                .withGroup(spec.getGroup()).withVersion(version).withKind(spec.getNames().getKind())
                .withPlural(spec.getNames().getPlural()).withNamespaced(namespaced).build();
        var op = client.genericKubernetesResources(ctx);
        SharedIndexInformer<GenericKubernetesResource> inf =
                inform("cr:" + name, namespaced ? op.inAnyNamespace() : op);
        customTypes.put(name, new CustomType(name, spec.getGroup(), version, spec.getNames().getKind(),
                spec.getNames().getPlural(), namespaced, inf));
    }

    private synchronized void dropCustomType(String crdName) {
        CustomType t = customTypes.remove(crdName);
        if (t == null) return;
        t.informer().stop();
        informers.remove("cr:" + crdName);
        errors.remove("cr:" + crdName);
        changed();
    }

    /** the CRD defining group/kind, from the informer (empty when custom resources aren't mirrored) */
    public Optional<CustomResourceDefinition> crd(String group, String kind) {
        if (crds == null) return Optional.empty();
        return crds.getStore().list().stream()
                .filter(c -> group.equals(c.getSpec().getGroup()) && kind.equals(c.getSpec().getNames().getKind())).findFirst();
    }

    public Collection<CustomType> customTypes() {
        return customTypes.values();
    }

    // ------------------------------------------------------------------ access

    public void changed() {
        listeners.forEach(Runnable::run);
    }

    /** Called (from informer threads) on every change; keep it cheap. */
    public void addListener(Runnable r) {
        listeners.add(r);
    }

    /** Objects of an informer, filtered by namespace (null = all). */
    static <T extends HasMetadata> List<T> list(SharedIndexInformer<T> inf, String ns) {
        if (ns == null) return inf.getStore().list();
        return inf.getStore().list().stream()
                .filter(o -> ns.equals(o.getMetadata().getNamespace()))
                .toList();
    }

    static <T extends HasMetadata> T get(SharedIndexInformer<T> inf, String ns, String name) {
        return inf.getStore().getByKey(ns == null || ns.isEmpty() ? name : ns + "/" + name);
    }

    public List<Secret> secretsIn(String namespace) { return list(secrets, namespace); }

    /** cached objects of a built-in kind, by its model class (namespace null = all) */
    @SuppressWarnings("unchecked")
    public <T extends HasMetadata> List<T> listOf(Class<T> type, String namespace) {
        SharedIndexInformer<? extends HasMetadata> inf = builtin(type.getSimpleName());
        if (inf == null) return List.of();
        return (List<T>) list(inf, namespace);
    }

    public List<ConfigMap> configMapsIn(String namespace) { return list(configMaps, namespace); }

    /** whether objects of this kind are in the cache (so "not found" really means it doesn't exist) */
    public boolean mirrors(String kind) {
        return builtin(kind) != null || customTypes.values().stream().anyMatch(t -> t.kind().equals(kind));
    }

    public Optional<Pod> pod(String namespace, String name) {
        return Optional.ofNullable(get(pods, namespace, name));
    }

    /** Finds any object we mirror by kind / namespace / name (custom resources by kind). */
    public Optional<HasMetadata> find(String kind, String ns, String name) {
        SharedIndexInformer<? extends HasMetadata> inf = builtin(kind);
        if (inf != null) {
            HasMetadata o = get(inf, ns, name);
            if (o == null && "Lease".equals(kind) && nodeLeases != null) o = get(nodeLeases, ns, name); // kube-node-lease: own informer
            return Optional.ofNullable(o);
        }
        for (CustomType t : customTypes.values()) {
            if (t.kind().equals(kind)) {
                HasMetadata o = get(t.informer(), t.namespaced() ? ns : null, name);
                if (o != null) return Optional.of(o);
            }
        }
        return Optional.empty();
    }

    SharedIndexInformer<? extends HasMetadata> builtin(String kind) {
        return switch (kind) {
            case "Namespace" -> namespaces;
            case "Node" -> nodes;
            case "Pod" -> pods;
            case "Deployment" -> deployments;
            case "ReplicaSet" -> replicaSets;
            case "StatefulSet" -> statefulSets;
            case "DaemonSet" -> daemonSets;
            case "Job" -> jobs;
            case "CronJob" -> cronJobs;
            case "Service" -> services;
            case "Ingress" -> ingresses;
            case "IngressClass" -> ingressClasses;
            case "PersistentVolumeClaim" -> pvcs;
            case "PersistentVolume" -> pvs;
            case "StorageClass" -> storageClasses;
            case "ConfigMap" -> configMaps;
            case "Secret" -> secrets;
            case "ServiceAccount" -> serviceAccounts;
            case "Role" -> roles;
            case "RoleBinding" -> roleBindings;
            case "ClusterRole" -> clusterRoles;
            case "ClusterRoleBinding" -> clusterRoleBindings;
            case "HorizontalPodAutoscaler" -> hpas;
            case "PodDisruptionBudget" -> pdbs;
            case "NetworkPolicy" -> networkPolicies;
            case "ResourceQuota" -> resourceQuotas;
            case "LimitRange" -> limitRanges;
            case "ReplicationController" -> replicationControllers;
            case "PriorityClass" -> priorityClasses;
            case "RuntimeClass" -> runtimeClasses;
            case "MutatingWebhookConfiguration" -> mutatingWebhooks;
            case "ValidatingWebhookConfiguration" -> validatingWebhooks;
            case "ValidatingAdmissionPolicy" -> admissionPolicies;
            case "ValidatingAdmissionPolicyBinding" -> admissionPolicyBindings;
            case "CertificateSigningRequest" -> csrs;
            case "APIService" -> apiServices;
            case "VolumeAttachment" -> volumeAttachments;
            case "CSIDriver" -> csiDrivers;
            case "CSINode" -> csiNodes;
            case "Lease" -> leases;
            case "EndpointSlice" -> endpointSlices;
            case "CustomResourceDefinition" -> crds;
            default -> { ExtraType x = extraTypes.get(kind); yield x == null ? null : x.informer(); }
        };
    }

    /** Events about one object, newest first. */
    public List<Event> eventsFor(HasMetadata o) {
        String uid = o.getMetadata().getUid(), ns = o.getMetadata().getNamespace(), name = o.getMetadata().getName();
        return events.getStore().list().stream()
                .filter(e -> e.getInvolvedObject() != null)
                .filter(e -> uid != null && uid.equals(e.getInvolvedObject().getUid())
                        || (o.getKind().equals(e.getInvolvedObject().getKind())
                            && name.equals(e.getInvolvedObject().getName())
                            && Objects.equals(ns, e.getInvolvedObject().getNamespace())
                            && e.getInvolvedObject().getUid() == null))
                .sorted(Comparator.comparing(ClusterCache::eventTime).reversed())
                .toList();
    }

    public static String eventTime(Event e) {
        if (e.getLastTimestamp() != null) return e.getLastTimestamp();
        if (e.getEventTime() != null && e.getEventTime().getTime() != null) return e.getEventTime().getTime();
        if (e.getFirstTimestamp() != null) return e.getFirstTimestamp();
        return Objects.requireNonNullElse(e.getMetadata().getCreationTimestamp(), "");
    }

    public List<String> namespaceNames() {
        return namespaces.getStore().list().stream().map(n -> n.getMetadata().getName()).sorted().toList();
    }

    /**
     * Drops the errors of informers that work again. start() only completes once (the first sync), so an informer that
     * failed later (API server restarted) and then re-listed on its own is noticed here: it is watching again.
     * Called by GraphStreamer every few seconds; a change is signalled so browsers get the cleared warnings.
     */
    public void pruneRecovered() {
        boolean any = false;
        for (var e : informers.entrySet()) {
            String err = errors.get(e.getKey());
            if (err != null && e.getValue().isWatching() && errors.remove(e.getKey(), err)) {
                log.info("informer {} recovered ({} objects)", e.getKey(), e.getValue().getStore().list().size());
                any = true;
            }
        }
        if (any) changed();
    }

    /** Human-readable problems: informers not yet synced / failing. Empty = everything live. */
    public List<String> warnings() {
        // group informers by error text: an unreachable cluster fails every informer with the same message,
        // which should read as one problem, not sixty lines
        Map<String, List<String>> byError = new LinkedHashMap<>();
        List<String> syncing = new ArrayList<>();
        new TreeMap<>(informers).forEach((name, inf) -> {
            String err = errors.get(name);
            if (err != null) byError.computeIfAbsent(err, k -> new ArrayList<>()).add(name);
            else if (!inf.hasSynced()) syncing.add(name);
        });
        List<String> w = new ArrayList<>();
        byError.entrySet().stream().sorted((a, b) -> b.getValue().size() - a.getValue().size()).forEach(e -> {
            List<String> names = e.getValue();
            String who = names.size() <= 2 ? String.join(", ", names) : names.size() + " loại tài nguyên";
            w.add(who + ": " + e.getKey());
        });
        if (!syncing.isEmpty())
            w.add(SYNCING_PREFIX + (syncing.size() <= 3 ? String.join(", ", syncing) : syncing.size() + " loại tài nguyên"));
        return w;
    }

    /** Prefix of the warnings() line listing informers that are merely still loading (not failing). */
    public static final String SYNCING_PREFIX = "Đang đồng bộ: ";

    public String context() {
        var ctx = client.getConfiguration().getCurrentContext();
        return ctx == null ? null : ctx.getName();
    }

    public KubernetesClient client() {
        return client;
    }

    public boolean customResourcesEnabled() {
        return customResourcesEnabled;
    }

    @PreDestroy
    void stop() {
        informers.values().forEach(SharedIndexInformer::stop);
    }
}
