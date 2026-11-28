'use strict';
/*
 * Explanations for the labels of the detail panel (section titles, fact names, container fields, Labels /
 * Annotations…). An ⓘ sits after every explained label; clicking it opens a popover in the style of the kind
 * info popover ("Loại tài nguyên này là gì?"): the label and its field path, what it is, practical notes, and a
 * link to the Kubernetes docs. Keyed by the label as displayed; { by: { Kind: …, _: … } } when the meaning
 * depends on the kind shown. English comes from i18n/en.js like every text.
 *   d: what it is · path: where it lives in the object · like: an everyday comparison · flow: [[kind, caption]…] drawn as
 *   a chain · x: notes · doc: path under kubernetes.io/docs/
 */
const F = (d, o = {}) => ({ d, ...o });
const FIELD_DOCS = {
  // ---- sections
  Metadata: F('Thông tin định danh chung của mọi object: thời điểm tạo, API group, labels và annotations.',
    { path: 'metadata', doc: 'concepts/overview/working-with-objects/' }),
  Conditions: F('Các điều kiện trạng thái mà Kubernetes ghi vào status của object (True / False / Unknown), kèm lý do và thời điểm đổi gần nhất. Cho biết object đang kẹt ở bước nào.',
    { like: 'Như danh sách kiểm tra trước khi cất cánh: từng mục ghi đạt hay chưa, và vì sao chưa.', path: 'status.conditions', x: ['Điều kiện False kèm reason và message thường đủ để biết nguyên nhân, không cần đọc log.', 'Mốc "Từ" là lần đổi trạng thái gần nhất: đổi liên tục nghĩa là object đang chập chờn.'],
      doc: 'concepts/workloads/pods/pod-lifecycle/#pod-conditions' }),
  Containers: F('Các container chạy trong pod (hoặc trong pod template của workload): image, tài nguyên xin và giới hạn, port, probe và trạng thái hiện tại.',
    { path: 'spec.containers', x: ['Mọi container của một pod chạy trên cùng node, chung IP và có thể chung volume.', 'Ở workload (Deployment…), đây là template: sửa nó sẽ tạo pod mới thay pod cũ.'], doc: 'concepts/workloads/pods/' }),
  'Init containers': F('Chạy lần lượt trước các container chính; cái trước phải chạy xong (exit 0) thì cái sau mới bắt đầu. Hay dùng để chờ dependency, migrate database, chép cấu hình. Init container có restartPolicy: Always là sidecar, chạy suốt đời pod.',
    { like: 'Như công đoạn chuẩn bị trước giờ mở cửa: làm xong từng việc theo thứ tự thì cửa hàng (container chính) mới mở.', path: 'spec.initContainers', x: ['Pod kẹt ở Init:0/1 nghĩa là init container đầu tiên chưa xong: xem log của nó.', 'Init container lỗi sẽ được chạy lại theo restartPolicy của pod.'], doc: 'concepts/workloads/pods/init-containers/' }),
  Endpoints: F('Các pod đang thực sự nhận traffic của Service, lấy từ EndpointSlice. Pod chưa ready bị loại ra nên không nhận request.',
    { graph: { nodes: [['Service', 'gửi traffic', 0, 0], ['EndpointSlice', 'Pod sẵn sàng', 0, 1], ['Pod', 'ready', 0, 2], ['Pod', 'chưa ready', 1, 2]], edges: [[0, 1, 'có danh sách'], [1, 2, 'gồm'], [1, 3, 'bị loại', 'v', 'no']] }, like: 'Như danh sách nhân viên đang trực của tổng đài: chỉ ai sẵn sàng mới được nhận cuộc gọi.', flow: [['Service', 'địa chỉ ổn định'], ['EndpointSlice', 'Pod sẵn sàng', 'có danh sách'], ['Pod', 'xử lý request', 'gồm']], path: 'EndpointSlice', x: ['Không có endpoint nào: selector của Service không khớp label pod nào, hoặc không pod nào ready.', 'Pod "terminating" vẫn được liệt kê trong lúc tắt, để kết nối đang dở được xử lý xong.'], doc: 'concepts/services-networking/endpoint-slices/' }),
  Ports: { by: {
    Pod: F('Port container khai báo (containerPort: chỉ là ghi chú, Kubernetes không kiểm tra) và, khi bấm kiểm tra, port thực sự đang nghe trong pod.',
      { path: 'spec.containers[].ports', x: ['App chỉ nghe 127.0.0.1 thì Service và pod khác không vào được, dù port khai báo đúng.', 'Đặt tên cho port (ví dụ http) để Service trỏ targetPort theo tên, đổi số port sau này không phải sửa Service.'],
        doc: 'reference/kubernetes-api/workload-resources/pod-v1/#ports' }),
    Service: F('Port của Service → targetPort trên pod (theo số hoặc theo tên port của container). Với NodePort / LoadBalancer còn có port mở trên mọi node.',
      { path: 'spec.ports', x: ['targetPort phải đúng port app đang nghe trong pod, nếu không request sẽ bị từ chối kết nối.', 'NodePort mặc định nằm trong khoảng 30000–32767.'], doc: 'concepts/services-networking/service/#defining-a-service' }),
    _: F('Port mà các container khai báo (containerPort). Chỉ là ghi chú: app có thể nghe port khác mà Kubernetes không báo gì.',
      { path: 'spec.template.spec.containers[].ports', doc: 'reference/kubernetes-api/workload-resources/pod-v1/#ports' }) } },
  'Sử dụng tài nguyên': F('CPU và memory đang dùng, lấy từ metrics-server (cập nhật mỗi vài chục giây), so với requests và limits.',
    { x: ['Dùng thường xuyên gần limit memory: nguy cơ OOMKilled. Gần limit CPU: bị throttle, app chậm.', 'Dùng thấp hơn nhiều so với requests: đang giữ chỗ thừa trên node, có thể giảm requests.'], doc: 'tasks/debug/debug-cluster/resource-metrics-pipeline/' }),
  'Theo container': F('Mức dùng CPU / memory của từng container trong pod.', { doc: 'tasks/debug/debug-cluster/resource-metrics-pipeline/' }),
  'Khả dụng / Tổng': F('Allocatable (phần scheduler được xếp pod vào) trên Capacity (tổng phần cứng). Phần chênh lệch dành cho hệ điều hành, kubelet và ngưỡng eviction.',
    { path: 'status.allocatable / status.capacity', x: ['Scheduler so tổng requests của các pod với Allocatable, không so với mức dùng thật.'], doc: 'tasks/administer-cluster/reserve-compute-resources/' }),
  'Hệ thống': F('Thông tin node do kubelet báo lên: hệ điều hành, kernel, container runtime, phiên bản kubelet, taints.',
    { path: 'status.nodeInfo', doc: 'concepts/architecture/nodes/' }),
  Rules: F('Các quyền mà Role / ClusterRole cấp: trên apiGroups và resources nào, được làm những verb nào (get, list, watch, create, update, delete…).',
    { path: 'rules', x: ['Role chỉ có tác dụng khi được gắn cho ai đó: Role gắn bằng RoleBinding (cùng namespace), ClusterRole gắn bằng RoleBinding hoặc ClusterRoleBinding.', 'Dấu * cấp mọi thứ: tránh dùng cho tài khoản của ứng dụng.'], doc: 'reference/access-authn-authz/rbac/' }),
  'Dữ liệu': { by: {
    Secret: F('Các cặp key–value của Secret. Giá trị chỉ được mã hoá base64 (không phải mã hoá bảo mật), trừ khi cluster bật encryption at rest; ai đọc được Secret là đọc được giá trị.',
      { path: 'data / stringData', x: ['Giới hạn quyền get / list Secret bằng RBAC; quyền list một namespace là đọc được mọi Secret trong đó.', 'Pod nhận giá trị mới qua volume sau 1–2 phút (trừ subPath); qua biến môi trường thì phải tạo lại Pod: kubectl rollout restart deployment/<tên>.'], doc: 'concepts/configuration/secret/' }),
    _: F('Các cặp key–value của ConfigMap, được pod dùng qua biến môi trường hoặc file trong volume.',
      { path: 'data', x: ['Đổi ConfigMap: file trong volume tự cập nhật sau 1–2 phút (trừ subPath) nhưng app phải tự đọc lại; biến môi trường chỉ nhận khi Pod được tạo lại: dùng kubectl rollout restart deployment/<tên>, đừng xoá Pod hàng loạt.', 'Tối đa 1 MiB; không dùng cho dữ liệu bí mật.'], doc: 'concepts/configuration/configmap/' }) } },

  // ---- metadata
  Labels: F('Cặp key=value gắn vào object để chọn và nhóm: Service, Deployment, NetworkPolicy… tìm pod theo label selector. Dành cho giá trị ngắn, dùng để lọc.',
    { graph: { nodes: [['Service', 'selector: app=shop', 0, 0], ['Pod', 'label app=shop', 0, 1], ['Pod', 'label app=web', 1, 1]], edges: [[0, 1, 'chọn'], [0, 2, 'không chọn', 'v', 'no']] }, like: 'Như thẻ tên dán lên đồ vật: "app=shop", "tier=web". Service, Deployment… tìm đồ theo thẻ chứ không theo tên.', flow: [['Service', 'tìm theo label'], ['Pod', 'mang label', 'chọn']], path: 'metadata.labels', x: ['Đổi label của pod có thể làm nó rời khỏi Service hoặc ReplicaSet: ReplicaSet sẽ tạo pod mới thay thế.', 'Nên dùng các label chuẩn app.kubernetes.io/name, /instance, /version, /part-of.'], doc: 'concepts/overview/working-with-objects/labels/' }),
  Annotations: F('Cặp key=value lưu thông tin bổ sung cho công cụ và con người (cấu hình controller, checksum, người tạo…). Không dùng để chọn object; giá trị có thể dài.',
    { like: 'Như ghi chú dán sau lưng đồ vật: để công cụ và người đọc thêm thông tin, nhưng không ai dùng ghi chú này để tìm đồ.', path: 'metadata.annotations', x: ['Nhiều controller đọc cấu hình từ annotation (ingress, cert-manager, Prometheus…).', 'kubectl.kubernetes.io/last-applied-configuration do kubectl apply ghi: chứa toàn bộ manifest lần apply trước.'], doc: 'concepts/overview/working-with-objects/annotations/' }),
  'Tạo lúc': F('metadata.creationTimestamp: thời điểm API server tạo object. Không đổi khi object được cập nhật.',
    { path: 'metadata.creationTimestamp', x: ['Pod tạo lại (rollout, crash của node…) là object mới nên có thời điểm mới.'], doc: 'concepts/overview/working-with-objects/' }),
  'API group': F('Nhóm API định nghĩa loại tài nguyên này, ví dụ apps, networking.k8s.io, hoặc group của một CRD.',
    { path: 'apiVersion', doc: 'concepts/overview/kubernetes-api/' }),

  // ---- facts
  'Pod IP': F('IP của pod trong mạng cluster, do CNI cấp. Đổi mỗi khi pod được tạo lại, nên gọi qua Service thay vì gọi thẳng IP.',
    { path: 'status.podIP', doc: 'concepts/cluster-administration/networking/' }),
  Node: F('Node (máy) mà scheduler đã xếp pod lên chạy.',
    { like: 'Là chiếc máy cụ thể mà Pod đang ở; Pod không tự chuyển máy; máy hỏng thì controller (Deployment, StatefulSet…) tạo Pod mới ở máy khác (mặc định sau ~5 phút), Pod tạo trực tiếp thì không được tạo lại.', flow: [['Pod', 'được xếp lên'], ['Node', 'máy chạy Pod', 'chạy trên']], path: 'spec.nodeName', x: ['Pod không tự chuyển node: node hỏng thì sau ~5 phút (tolerationSeconds 300) pod bị đuổi và controller tạo pod mới ở node khác; pod của StatefulSet kẹt Terminating cho tới khi node bị xoá hoặc gắn taint out-of-service.'], doc: 'concepts/architecture/nodes/' }),
  Restarts: F('Tổng số lần container trong pod bị khởi động lại (crash, OOMKilled, liveness probe thất bại…). Tăng liên tục là dấu hiệu có lỗi.',
    { like: 'Như số lần ngất xỉu: thỉnh thoảng một lần thì có thể do sự cố; tăng liên tục là container đang gặp lỗi lặp lại.', path: 'status.containerStatuses[].restartCount', x: ['Xem log của lần chạy trước (log --previous) để biết vì sao container chết.', 'Restart dồn dập sinh ra trạng thái CrashLoopBackOff: kubelet chờ lâu dần trước mỗi lần chạy lại.'], doc: 'concepts/workloads/pods/pod-lifecycle/#restart-policy' }),
  QoS: F('Hạng QoS Kubernetes tự xếp theo requests / limits: Guaranteed (mọi container có requests = limits), Burstable (có đặt nhưng không bằng nhau), BestEffort (không đặt gì). Khi node thiếu bộ nhớ, BestEffort bị đuổi trước, Guaranteed sau cùng.',
    { like: 'Như hạng vé máy bay: Guaranteed là hạng thương gia, Burstable là phổ thông, BestEffort là vé chờ: khi máy (node) quá tải, vé chờ bị mời xuống trước.', path: 'status.qosClass', x: ['Không sửa trực tiếp được: đổi requests / limits thì hạng QoS đổi theo.', 'Dịch vụ quan trọng nên là Guaranteed hoặc ít nhất có requests.'], doc: 'concepts/workloads/pods/pod-qos/' }),
  Ready: { by: {
    Pod: F('Số container đã sẵn sàng (readiness probe đạt) trên tổng số container của pod.',
      { path: 'status.containerStatuses[].ready', x: ['Pod chỉ nhận traffic từ Service khi mọi container đều ready.'], doc: 'concepts/workloads/pods/pod-lifecycle/#pod-conditions' }),
    _: F('Số pod đã sẵn sàng nhận traffic trên số pod mong muốn.', { path: 'status.readyReplicas', doc: 'concepts/workloads/controllers/deployment/' }) } },
  Replicas: F('Số pod hiện có / số pod mong muốn (spec.replicas).',
    { like: 'Như số người cần có mặt trong ca: thiếu thì gọi thêm, thừa thì cho bớt về.', path: 'spec.replicas', x: ['Có HPA thì HPA tự đổi số này: sửa tay sẽ bị HPA ghi đè.'], doc: 'concepts/workloads/controllers/deployment/' }),
  Updated: F('Số pod đã chạy bản pod template mới nhất trong lần rollout hiện tại.',
    { path: 'status.updatedReplicas', doc: 'concepts/workloads/controllers/deployment/#deployment-status' }),
  Strategy: F('Cách thay pod khi cập nhật: RollingUpdate (thay dần, theo maxSurge / maxUnavailable) hoặc Recreate (xoá hết rồi tạo lại, có downtime).',
    { like: 'Như cách thay ca: RollingUpdate là thay dần từng người (luôn có người trực), Recreate là cho cả ca về rồi gọi ca mới (có lúc vắng người).', path: 'spec.strategy', x: ['RollingUpdate cần readiness probe đúng, nếu không pod mới chưa sẵn sàng đã nhận traffic.', 'Recreate hợp với app không chạy được hai phiên bản cùng lúc.'], doc: 'concepts/workloads/controllers/deployment/#strategy' }),
  Image: F('Image của container: registry/tên:tag hoặc @digest. Tag (ví dụ latest) có thể trỏ sang bản khác theo thời gian; digest thì cố định.',
    { like: 'Như bộ cài phần mềm đóng gói sẵn: tag là tên phiên bản (có thể bị gắn lại cho bản khác), digest là mã vân tay không đổi.', path: 'spec.containers[].image', x: ['Tag latest mặc định imagePullPolicy: Always; tag khác mặc định IfNotPresent.', 'Lỗi ImagePullBackOff: sai tên / tag, hoặc thiếu imagePullSecrets cho registry riêng.'], doc: 'concepts/containers/images/' }),
  Type: { by: {
    Service: F('Kiểu Service: ClusterIP (chỉ trong cluster), NodePort (mở port trên mọi node), LoadBalancer (xin IP từ bên ngoài), ExternalName (bí danh DNS tới tên khác).',
      { path: 'spec.type', x: ['LoadBalancer cần cloud provider hoặc MetalLB / ServiceLB; không có thì EXTERNAL-IP mãi ở pending.'], doc: 'concepts/services-networking/service/#publishing-services-service-types' }),
    Secret: F('Kiểu Secret: Opaque (tuỳ ý), kubernetes.io/tls (chứng chỉ + khoá), kubernetes.io/dockerconfigjson (đăng nhập registry), kubernetes.io/service-account-token…',
      { path: 'type', x: ['Kiểu quyết định key bắt buộc, ví dụ tls cần tls.crt và tls.key.'], doc: 'concepts/configuration/secret/#secret-types' }) } },
  'Cluster IP': F('IP ảo ổn định của Service trong cluster; kube-proxy chuyển tiếp tới các pod phía sau. Chỉ dùng được với các port của Service (thường không ping được, trừ kube-proxy chế độ IPVS).',
    { graph: { nodes: [['Service', 'gửi traffic', 0, 0], ['EndpointSlice', 'Pod sẵn sàng', 0, 1], ['Pod', 'ready', 0, 2], ['Pod', 'chưa ready', 1, 2]], edges: [[0, 1, 'có danh sách'], [1, 2, 'gồm'], [1, 3, 'bị loại', 'v', 'no']] }, like: 'Như số điện thoại cố định của tổng đài: số không đổi dù nhân viên (Pod) thay liên tục.', flow: [['Service', 'IP ảo cố định'], ['EndpointSlice', 'Pod sẵn sàng', 'có danh sách'], ['Pod', 'xử lý request', 'gồm']], path: 'spec.clusterIP', x: ['Gọi bằng tên DNS <service>.<namespace>.svc thay vì IP.', 'clusterIP: None là headless Service: DNS trả thẳng IP từng pod (hay dùng cho StatefulSet).'], doc: 'concepts/services-networking/cluster-ip-allocation/' }),
  Selector: F('Label selector: chọn các pod có đủ những label này. Service dùng nó để tìm pod nhận traffic; workload dùng để biết pod nào thuộc về mình.',
    { graph: { nodes: [['Service', 'selector: app=shop', 0, 0], ['Pod', 'label app=shop', 0, 1], ['Pod', 'label app=web', 1, 1]], edges: [[0, 1, 'chọn'], [0, 2, 'không chọn', 'v', 'no']] }, like: 'Như lệnh "gọi tất cả ai đeo thẻ app=shop": ai có đủ các thẻ này thì thuộc nhóm, không cần liệt kê từng tên.', flow: [['Service', 'có selector'], ['Pod', 'label khớp', 'chọn']], path: 'spec.selector', x: ['Selector của Deployment không sửa được sau khi tạo.', 'Hai workload có selector chồng nhau sẽ tranh giành pod của nhau.'], doc: 'concepts/overview/working-with-objects/labels/#label-selectors' }),
  Hosts: F('Các tên miền mà Ingress / route nhận request.', { path: 'spec.rules[].host', x: ['DNS của tên miền phải trỏ về địa chỉ của ingress controller.'], doc: 'concepts/services-networking/ingress/' }),
  Class: F('IngressClass / GatewayClass: controller nào xử lý object này (nginx, traefik, envoy…).',
    { path: 'spec.ingressClassName', x: ['Không ghi class thì dùng class mặc định của cluster (nếu có); không controller nào nhận thì object bị bỏ qua.'], doc: 'concepts/services-networking/ingress/#ingress-class' }),
  Address: F('Địa chỉ (IP hoặc hostname) mà controller công bố cho Ingress / Gateway: nơi traffic từ bên ngoài đi vào.',
    { path: 'status.loadBalancer / status.addresses', doc: 'concepts/services-networking/ingress/' }),
  Schedule: F('Lịch chạy dạng cron (phút giờ ngày tháng thứ), theo múi giờ của controller hoặc spec.timeZone.',
    { path: 'spec.schedule', x: ['Ví dụ "0 2 * * *" chạy lúc 2 giờ sáng mỗi ngày.', 'Đặt spec.timeZone (ví dụ Asia/Ho_Chi_Minh) để khỏi phụ thuộc múi giờ của cluster.'], doc: 'concepts/workloads/controllers/cron-jobs/' }),
  'Lần chạy gần nhất': F('Lần gần nhất CronJob tạo Job theo lịch.', { path: 'status.lastScheduleTime', doc: 'concepts/workloads/controllers/cron-jobs/' }),
  'Thành công gần nhất': F('Lần gần nhất một Job của CronJob chạy xong thành công.',
    { path: 'status.lastSuccessfulTime', x: ['Cách xa lần chạy gần nhất nghĩa là các lần chạy sau chưa lần nào thành công (thất bại hoặc vẫn đang chạy).'], doc: 'concepts/workloads/controllers/cron-jobs/' }),
  'Đang chạy': { by: {
    CronJob: F('Các Job do CronJob tạo đang chạy.', { path: 'status.active', x: ['concurrencyPolicy quyết định có cho chạy chồng lần mới khi lần trước chưa xong hay không.'], doc: 'concepts/workloads/controllers/cron-jobs/#concurrency-policy' }),
    _: F('Số pod đang chạy.', { path: 'status.active', doc: 'concepts/workloads/controllers/job/' }) } },
  'Thành công': F('Số pod đã kết thúc thành công (exit 0).', { path: 'status.succeeded', doc: 'concepts/workloads/controllers/job/' }),
  'Thất bại': F('Số pod đã kết thúc với lỗi. Vượt backoffLimit thì Job bị đánh dấu thất bại.',
    { path: 'status.failed', x: ['Mặc định backoffLimit là 6, mỗi lần chạy lại chờ lâu hơn.'], doc: 'concepts/workloads/controllers/job/#pod-backoff-failure-policy' }),
  Completions: F('Số pod phải chạy thành công thì Job mới tính là xong.', { path: 'spec.completions', doc: 'concepts/workloads/controllers/job/' }),
  'Thời gian chạy': F('Thời gian từ lúc Job bắt đầu tới khi xong (hoặc tới bây giờ nếu còn chạy).',
    { path: 'status.startTime / completionTime', x: ['activeDeadlineSeconds giới hạn thời gian tối đa của Job.'], doc: 'concepts/workloads/controllers/job/' }),
  StorageClass: F('Loại lưu trữ dùng để cấp phát volume động: provisioner, tham số, reclaimPolicy (Delete hay Retain khi PVC bị xoá).',
    { path: 'spec.storageClassName', x: ['reclaimPolicy: Delete thì xoá PVC là mất dữ liệu.', 'PVC chỉ ghép được với PV có cùng storageClassName; không khai báo thì dùng StorageClass mặc định của cluster; ghi storageClassName: "" thì chỉ ghép với PV không có class (không cấp phát động).'], doc: 'concepts/storage/storage-classes/' }),
  'Dung lượng': { by: {
    PersistentVolume: F('Dung lượng của ổ đĩa mà PV này đại diện.', { path: 'spec.capacity.storage', x: ['PVC được ghép với PV có dung lượng bằng hoặc lớn hơn phần PVC xin.'], doc: 'concepts/storage/persistent-volumes/' }),
    _: F('Dung lượng thực tế của volume đã được cấp.', { path: 'status.capacity.storage', x: ['Có thể lớn hơn phần xin (Yêu cầu) nếu PVC được ghép với một PV lớn hơn.'], doc: 'concepts/storage/persistent-volumes/' }) } },
  'Reclaim Policy': F('Xoá phiếu xin ổ (PVC) thì ổ này ra sao: Delete là xoá luôn ổ và dữ liệu, Retain là giữ lại ổ và dữ liệu.',
    { like: 'Như điều khoản khi trả phòng: Delete là dọn sạch phòng (mất đồ), Retain là giữ nguyên đồ trong phòng chờ xử lý.', path: 'spec.persistentVolumeReclaimPolicy', x: ['PV tạo động lấy reclaimPolicy từ StorageClass, mặc định là Delete.', 'Dữ liệu quan trọng: đổi PV sang Retain trước khi xoá PVC (kubectl patch pv … persistentVolumeReclaimPolicy: Retain).'],
      doc: 'concepts/storage/persistent-volumes/#reclaiming' }),
  Claim: F('Phiếu xin ổ (PVC) đang dùng ổ này, dạng namespace/tên. Trống nghĩa là ổ chưa giao cho ai.',
    { path: 'spec.claimRef', x: ['Trống: PV đang Available, chờ PVC phù hợp.', 'PVC đã xoá mà claimRef vẫn còn: PV ở trạng thái Released, không tự gắn với PVC mới.'], doc: 'concepts/storage/persistent-volumes/#binding' }),
  Provisioner: F('Thành phần thực sự tạo ổ đĩa khi có PVC dùng StorageClass này, ví dụ rancher.io/local-path, ebs.csi.aws.com, nfs.csi.k8s.io.',
    { path: 'provisioner', x: ['Provisioner không chạy (pod CSI driver lỗi) thì PVC đứng mãi ở Pending.', 'local-path tạo thư mục trên node: dữ liệu gắn chặt với node đó, node mất là mất dữ liệu.'], doc: 'concepts/storage/storage-classes/#provisioner' }),
  'Binding Mode': F('Lúc nào thì ổ đĩa được tạo: Immediate là ngay khi có phiếu (PVC); WaitForFirstConsumer là chờ tới khi có Pod dùng phiếu, để tạo ổ đúng máy Pod chạy.',
    { path: 'volumeBindingMode', x: ['WaitForFirstConsumer tạo volume đúng node / zone mà pod được xếp lên; PVC Pending tới lúc đó là bình thường.', 'local-path của k3s dùng WaitForFirstConsumer.'], doc: 'concepts/storage/storage-classes/#volume-binding-mode' }),
  'Yêu cầu': F('Dung lượng mà PVC xin (spec.resources.requests.storage).',
    { path: 'spec.resources.requests.storage', x: ['Tăng được nếu StorageClass có allowVolumeExpansion; không giảm được.'], doc: 'concepts/storage/persistent-volumes/#expanding-persistent-volumes-claims' }),
  'Access modes': F('Cách mount volume: RWO (đọc-ghi từ một node), ROX (chỉ đọc từ nhiều node), RWX (đọc-ghi từ nhiều node), RWOP (đọc-ghi bởi đúng một pod).',
    { like: 'Như quy định dùng chung tủ đồ: RWO là chỉ người trong một phòng (node) dùng, RWX là nhiều phòng cùng dùng, ROX là ai cũng xem nhưng không sửa.', path: 'spec.accessModes', x: ['RWO vẫn cho nhiều pod dùng nếu chúng cùng một node.', 'Không phải loại lưu trữ nào cũng hỗ trợ RWX.'], doc: 'concepts/storage/persistent-volumes/#access-modes' }),
  'Số key': F('Số key trong data của ConfigMap / Secret.', { path: 'data', doc: 'concepts/configuration/configmap/' }),
  Roles: F('Vai trò của node theo label node-role.kubernetes.io/* (control-plane, worker…).',
    { path: 'metadata.labels', doc: 'reference/labels-annotations-taints/#node-role-kubernetes-io' }),
  'Internal IP': F('IP nội bộ của node trong mạng hạ tầng.', { path: 'status.addresses', doc: 'concepts/architecture/nodes/#addresses' }),
  'Failure policy': F('Khi webhook không trả lời được: Fail (chặn request) hay Ignore (cho qua).',
    { path: 'webhooks[].failurePolicy', x: ['Webhook Fail bị sập có thể chặn việc tạo / sửa tài nguyên trên cả cluster.'], doc: 'reference/access-authn-authz/extensible-admission-controllers/#failure-policy' }),

  // ---- container card
  Requests: F('Lượng CPU / memory container xin. Scheduler chỉ xếp pod lên node còn đủ phần requests; đây cũng là phần được đảm bảo.',
    { like: 'Như đặt chỗ trước ở nhà hàng: scheduler chỉ xếp Pod vào máy còn đủ chỗ đã đặt, và phần đó được giữ cho Pod.', path: 'spec.containers[].resources.requests', x: ['CPU tính bằng core: 500m là nửa core. Memory: Mi, Gi (lũy thừa 2).', 'Requests quá cao làm pod Pending vì không node nào đủ chỗ.'], doc: 'concepts/configuration/manage-resources-containers/' }),
  Limits: F('Mức trần: dùng quá limit CPU thì bị bóp (throttle), dùng quá limit memory thì bị kill (OOMKilled).',
    { like: 'Như hạn mức thẻ tín dụng: tiêu quá CPU thì bị chậm lại (throttle), tiêu quá memory thì bị khoá thẻ, tức container bị kill (OOMKilled).', path: 'spec.containers[].resources.limits', x: ['Chỉ đặt limits mà không đặt requests thì requests mặc định bằng limits.', 'Nhiều nhóm bỏ limit CPU để tránh throttle, nhưng vẫn giữ limit memory.'], doc: 'concepts/configuration/manage-resources-containers/' }),
  'Đang dùng': F('Mức dùng hiện tại, lấy từ metrics-server.', { x: ['Cần metrics-server chạy trong cluster; không có thì không hiện số liệu.'], doc: 'tasks/debug/debug-cluster/resource-metrics-pipeline/' }),
  'Lần chạy trước': F('Lý do và exit code của lần container kết thúc trước đó, ví dụ OOMKilled (exit 137) hay Error.',
    { path: 'status.containerStatuses[].lastState', x: ['Exit 137 = bị kill (SIGKILL, thường do OOM); 143 = bị dừng bằng SIGTERM; 1 = lỗi của app.'], doc: 'concepts/workloads/pods/pod-lifecycle/#container-states' }),
  'Tài nguyên': F('Không đặt requests / limits: pod thuộc hạng BestEffort, bị đuổi đầu tiên khi node thiếu tài nguyên.',
    { path: 'spec.containers[].resources', doc: 'concepts/configuration/manage-resources-containers/' }),
  Liveness: F('Kiểm tra container còn sống; thất bại liên tục thì kubelet khởi động lại container.',
    { like: 'Như hỏi "anh còn tỉnh không?": không trả lời mấy lần liền thì kubelet khởi động lại container.', path: 'spec.containers[].livenessProbe', x: ['Đừng kiểm tra dependency (database…) trong liveness: dependency chết sẽ kéo restart hàng loạt.'], doc: 'tasks/configure-pod-container/configure-liveness-readiness-startup-probes/' }),
  Readiness: F('Kiểm tra container sẵn sàng nhận traffic; thất bại thì pod bị loại khỏi Endpoints của Service, nhưng không bị restart.',
    { graph: { nodes: [['Service', 'gửi traffic', 0, 0], ['EndpointSlice', 'Pod sẵn sàng', 0, 1], ['Pod', 'ready', 0, 2], ['Pod', 'chưa ready', 1, 2]], edges: [[0, 1, 'có danh sách'], [1, 2, 'gồm'], [1, 3, 'bị loại', 'v', 'no']] }, like: 'Như tấm biển "đang mở cửa / tạm nghỉ": tạm nghỉ thì Service không gửi khách tới, nhưng container không bị khởi động lại.', flow: [['Service', 'gửi traffic'], ['EndpointSlice', 'chỉ Pod ready', 'có danh sách'], ['Pod', 'readiness probe', 'gồm']], path: 'spec.containers[].readinessProbe', doc: 'tasks/configure-pod-container/configure-liveness-readiness-startup-probes/' }),
  Startup: F('Cho app khởi động chậm: khi chưa đạt thì liveness / readiness chưa được chạy.',
    { like: 'Như thời gian khởi động máy: chưa khởi động xong thì chưa hỏi "còn tỉnh không", để app chậm không bị restart oan.', path: 'spec.containers[].startupProbe', doc: 'tasks/configure-pod-container/configure-liveness-readiness-startup-probes/' }),

  // ---- node
  'Pod đang chạy': F('Số pod đang chạy trên node này.', { x: ['Mỗi node có giới hạn số pod (mặc định 110).'], doc: 'concepts/architecture/nodes/' }),
  Cordoned: F('Node bị đánh dấu không nhận pod mới (kubectl cordon); pod đang chạy vẫn giữ nguyên.',
    { path: 'spec.unschedulable', x: ['Muốn chuyển cả pod đang chạy đi chỗ khác thì drain node.'], doc: 'concepts/architecture/nodes/#manual-node-administration' }),
  Taints: F('Dấu "đẩy" pod ra khỏi node: chỉ pod có toleration tương ứng mới được xếp lên (NoSchedule), hoặc pod đang chạy bị đuổi đi (NoExecute).',
    { graph: { nodes: [['Pod', 'có toleration', 0, 0], ['Node', 'taint: gpu', 0, 1], ['Pod', 'không có toleration', 1, 0]], edges: [[0, 1, 'được lên'], [2, 1, 'bị chặn', 'h', 'no']] }, like: 'Như biển "khu vực hạn chế" trên máy: chỉ Pod có giấy phép tương ứng (toleration) mới được vào.', flow: [['Node', 'có taint'], ['Pod', 'cần toleration', 'muốn lên', 1]], path: 'spec.taints', x: ['Kubernetes tự gắn taint khi node có vấn đề, ví dụ node.kubernetes.io/disk-pressure.'], doc: 'concepts/scheduling-eviction/taint-and-toleration/' }),
  'Ephemeral storage': F('Ổ đĩa tạm trên node cho log, layer image và emptyDir; pod dùng quá phần được phép thì bị đuổi.',
    { doc: 'concepts/configuration/manage-resources-containers/#local-ephemeral-storage' }),
  Runtime: F('Container runtime chạy container trên node (containerd, CRI-O…).', { path: 'status.nodeInfo.containerRuntimeVersion', doc: 'setup/production-environment/container-runtimes/' }),
  Kubelet: F('Phiên bản kubelet, agent của Kubernetes chạy trên node.', { path: 'status.nodeInfo.kubeletVersion', doc: 'reference/command-line-tools-reference/kubelet/' }),
};

function fieldDoc(label, kind) {
  const e = FIELD_DOCS[label];
  return e?.by ? e.by[kind] ?? e.by._ ?? null : e || null;
}

/* the ⓘ after an explained label ('' when there is nothing to say); a click opens the popover */
function fieldHint(label, kind) {
  if (!fieldDoc(label, kind)) return '';
  return `<button type="button" class="fh" aria-label="${esc(label)}: giải thích" aria-haspopup="dialog" aria-expanded="false" data-label="${esc(label)}" data-kind="${esc(kind || '')}">`
    + '<svg class="i" viewBox="0 0 24 24"><circle cx="12" cy="12" r="9"/><path d="M12 11v5M12 8h.01"/></svg></button>';
}

/* one popover, positioned in the viewport (scrolling panels don't clip it), arrow towards its ⓘ */
(() => {
  const pop = document.createElement('div');
  pop.className = 'fh-pop'; pop.setAttribute('role', 'dialog'); pop.hidden = true;
  document.body.appendChild(pop);
  let cur = null;
  const close = () => {
    if (!cur) return;
    cur.setAttribute('aria-expanded', 'false'); cur.classList.remove('on');
    cur = null; pop.classList.remove('show'); pop.hidden = true;
  };
  const place = () => {
    const r = cur.getBoundingClientRect(), w = pop.offsetWidth, h = pop.offsetHeight;
    const x = r.left + r.width / 2;
    const left = Math.max(8, Math.min(innerWidth - w - 8, x - 32));
    const up = r.bottom + 10 + h > innerHeight - 8 && r.top - 10 - h > 8;
    pop.classList.toggle('up', up);
    pop.style.left = left + 'px';
    pop.style.top = (up ? r.top - h - 10 : r.bottom + 10) + 'px';
    pop.style.setProperty('--ax', Math.max(14, Math.min(w - 14, x - left)) + 'px');
  };
  const open = el => {
    const d = fieldDoc(el.dataset.label, el.dataset.kind);
    if (!d) return;
    close();
    cur = el; el.setAttribute('aria-expanded', 'true'); el.classList.add('on');
    const url = d.doc ? (typeof K8S_DOCS !== 'undefined' ? K8S_DOCS : 'https://kubernetes.io/docs/') + d.doc : null;
    pop.innerHTML = `<div class="fh-in"><div class="fh-top"><span class="fh-ic"><svg class="i" viewBox="0 0 24 24"><circle cx="12" cy="12" r="9"/><path d="M12 11v5M12 8h.01"/></svg></span>
        <div><b>${esc(el.dataset.label)}</b>${d.path ? `<small>${esc(d.path)}</small>` : ''}</div>
        <button type="button" class="fh-x" aria-label="Đóng"><svg class="i" viewBox="0 0 24 24"><path d="M6 6l12 12M18 6L6 18"/></svg></button></div>
      <p class="fh-d">${esc(d.d)}</p>
      ${d.like ? piLike(d.like) : ''}
      ${kdGraph(d) ? `<div class="fh-s ki-dia">${piHead('dia', 'Cách các phần nối với nhau')}<div class="ki-box">${kdHtml(kdGraph(d), el.dataset.kind)}</div></div>` : ''}
      ${d.x?.length ? `<div class="fh-s ki-tip">${piHead('tip', 'Lưu ý')}<ul>${d.x.map(t => `<li>${esc(t)}</li>`).join('')}</ul></div>` : ''}
      ${url ? `<a class="fh-doc" href="${esc(url)}" target="_blank" rel="noopener">Tài liệu Kubernetes<svg class="i" viewBox="0 0 24 24"><path d="M14 4h6v6M20 4l-9 9M18 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5"/></svg></a>` : ''}</div>
      <i class="fh-a"></i>`;
    pop.hidden = false;
    kdDraw(pop);
    place();
    requestAnimationFrame(() => pop.classList.add('show'));
  };
  document.addEventListener('click', e => {
    const el = e.target.closest?.('.fh');
    if (el) { e.preventDefault(); e.stopPropagation(); cur === el ? close() : open(el); return; } // inside a <summary>: don't toggle it
    if (e.target.closest?.('.fh-x')) { const back = cur; close(); back?.focus(); return; }
    if (cur && !e.target.closest?.('.fh-pop')) close();
  }, true);
  document.addEventListener('keydown', e => {
    if (e.key === 'Escape' && cur) { e.stopImmediatePropagation(); const back = cur; close(); back.focus(); } // not the panel's Esc
  }, true);
  // the panel re-renders on live updates: follow the ⓘ that replaced ours (same label), close if it is gone
  const follow = () => {
    if (!cur || document.body.contains(cur)) return;
    const next = [...document.querySelectorAll('.fh')].find(b => b.dataset.label === cur.dataset.label && b.dataset.kind === cur.dataset.kind);
    if (!next) { close(); return; }
    cur = next; next.setAttribute('aria-expanded', 'true'); next.classList.add('on'); place();
  };
  new MutationObserver(follow).observe(document.body, { childList: true, subtree: true });
  document.addEventListener('scroll', e => { if (cur && !pop.contains(e.target)) place(); }, true);
  addEventListener('resize', () => cur && place());
})();
