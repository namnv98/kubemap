# Secret và ConfigMap trong Kubemap

## Base64 không phải là bảo mật

Giá trị của Secret được lưu dạng **base64**. Đó chỉ là cách viết dữ liệu nhị phân (chứng chỉ, keystore…) thành chữ để
đặt được trong JSON/YAML, **không phải mã hoá**: ai đọc được Secret thì giải mã ngay bằng `base64 -d`.

Secret an toàn hơn ConfigMap là nhờ các lớp bao quanh nó, không phải nhờ base64:

| Lớp | Bảo vệ khỏi | Mặc định |
|---|---|---|
| **RBAC** | Người / Pod không được `get`, `list`, `watch` Secret | Có, nhưng hay bị cấp quá rộng (`cluster-admin`, `list secrets` cả namespace) |
| **TLS** giữa các thành phần | Nghe lén trên mạng | Có |
| **Mã hoá lúc lưu** (encryption at rest) | Người có file / bản backup etcd | **Không**: etcd lưu Secret dạng base64 thường |
| **Secret manager ngoài** (Vault, AWS / GCP Secret Manager qua External Secrets Operator) | Giá trị thật nằm ngoài cluster, có xoay vòng và nhật ký truy cập | Phải cài |
| **Sealed Secrets / SOPS** | Lộ Secret khi đưa YAML vào git | Phải cài |

Những điểm hay bị bỏ sót:

- **Ai tạo được Pod trong một namespace thì gần như đọc được mọi Secret của namespace đó** (Pod mount được Secret bất
  kỳ). Khi xét quyền, phải tính cả quyền tạo Pod / Deployment / Job…, không chỉ quyền `get secrets`.
- Quyền `list` hoặc `watch` secrets trả về **toàn bộ nội dung**, không chỉ tên.
- Không commit Secret YAML (kể cả dạng base64) vào git.
- Trang **Bảo mật → Ai làm được gì** của Kubemap trả lời câu hỏi “ai có thể đọc Secret?”.

### Bật mã hoá lúc lưu trên k3s

```bash
sudo k3s secrets-encrypt status            # xem đang bật hay tắt
```

- **Server mới**: thêm `secrets-encryption: true` vào `/etc/rancher/k3s/config.yaml` (hoặc cờ `--secrets-encryption`)
  trước khi khởi động lần đầu.
- **Cluster đang chạy** (một server):

  ```bash
  sudo k3s secrets-encrypt enable
  sudo systemctl restart k3s
  sudo k3s secrets-encrypt reencrypt        # mã hoá lại các Secret đã có
  sudo systemctl restart k3s
  ```

  Nhiều server (HA) có thứ tự riêng: xem [k3s secrets-encrypt](https://docs.k3s.io/cli/secrets-encrypt).
  Giữ cờ `secrets-encryption: true` trong config để lần khởi động sau không bị tắt.

Cluster khác (kubeadm, managed): cấu hình `--encryption-provider-config` cho kube-apiserver (aescbc / aesgcm, tốt nhất
là KMS), xem [Encrypting Confidential Data at Rest](https://kubernetes.io/docs/tasks/administer-cluster/encrypt-data/).
EKS / GKE / AKS có tuỳ chọn mã hoá bằng KMS của nhà cung cấp.

## Vault và các lựa chọn khác

Secret của Kubernetes chỉ là nơi **cất** giá trị cho Pod đọc. Vault (và các công cụ cùng loại) là **hệ thống quản lý bí
mật**: cấp phát, thu hồi, xoay vòng, kiểm toán.

### So với Vault

| | Kubernetes Secret | Vault |
|---|---|---|
| Lưu trữ | etcd, base64; mã hoá chỉ khi bật encryption at rest | Luôn mã hoá; khoá gốc nằm trong seal / unseal (Shamir, KMS, HSM) |
| Phân quyền | RBAC theo cả object (`get secrets`) | Policy theo đường dẫn + hành động, gắn với danh tính (ServiceAccount, OIDC, LDAP) |
| Nhật ký | Audit log của API server (phải bật, rất nhiều) | Audit device: mọi lần đọc / ghi, từng secret, từng danh tính |
| Secret động | Không, giá trị cố định | Tạo user DB / tài khoản cloud / chứng chỉ riêng cho từng Pod, có TTL, tự thu hồi |
| Xoay vòng | Tự làm | Có sẵn (lease, rotate root credentials) |
| Phiên bản | Không | KV v2 giữ lịch sử, khôi phục được |
| Thêm | | PKI (CA nội bộ), Transit (mã hoá hộ ứng dụng), SSH CA… |
| Phạm vi | Một cluster | Nhiều cluster, VM, CI/CD |
| Vận hành | Không tốn thêm | HA, unseal, backup, nâng cấp; Vault sập thì Pod mới không lấy được secret |
| Giấy phép | Apache 2.0 | BSL từ 2023; bản fork mã nguồn mở: **OpenBao** (MPL) |

### Các lựa chọn khác

**Kho bí mật riêng** (giá trị thật nằm ngoài cluster):

| Công cụ | Kiểu | Ghi chú |
|---|---|---|
| OpenBao | Tự host, mã nguồn mở | Fork của Vault, API gần như giống |
| Infisical | Tự host / SaaS, mã nguồn mở | Nhẹ và dễ dùng hơn Vault, có giao diện, operator cho Kubernetes, xoay vòng |
| CyberArk Conjur | Tự host | Hướng doanh nghiệp, mạnh về policy / audit |
| Doppler, Akeyless | SaaS | Không phải vận hành |
| 1Password / Bitwarden Secrets Manager | SaaS | Khi team đã dùng password manager đó |
| AWS Secrets Manager / SSM Parameter Store, GCP Secret Manager, Azure Key Vault | Cloud | Gọn nhất khi chạy trên cloud đó: KMS, IAM, xoay vòng, audit có sẵn |

**Cầu nối từ kho vào Pod:**

- **External Secrets Operator**: đồng bộ từ hầu hết các kho trên thành Secret Kubernetes thường (ứng dụng không phải
  sửa gì; giá trị lại nằm trong etcd nên vẫn cần encryption at rest + RBAC). Vault có thêm **Vault Secrets Operator**.
- **Secrets Store CSI Driver** (provider AWS, Azure, GCP, Vault) và **Vault Agent Injector**: đưa secret thành file
  trong Pod, giá trị không đi qua etcd.

**Mã hoá để cất Secret trong git (GitOps), không cần kho riêng:**

- **Sealed Secrets**: mã hoá bằng khoá công khai của controller trong cluster; chỉ controller giải mã được.
- **SOPS** (age / PGP / KMS): chỉ mã hoá phần giá trị, tên key vẫn đọc được nên diff dễ xem; Flux hỗ trợ sẵn, Argo CD /
  Helm qua plugin (`ksops`, `helm-secrets`).

### Nên chọn gì

1. **Luôn làm**: bật encryption at rest, RBAC chặt (tính cả quyền tạo Pod), không commit Secret thường vào git.
2. **Một cluster nhỏ, ít người**: Secret Kubernetes + mục 1 là đủ; quản lý bằng git thì thêm **SOPS + age** hoặc
   **Sealed Secrets**.
3. **Nhiều app / cluster, cần một chỗ quản lý có giao diện, chia quyền, xoay vòng**: **Infisical** (tự host) dễ bắt
   đầu; trên cloud thì Secret Manager của cloud + External Secrets.
4. **Cần audit / tuân thủ chặt, credential DB theo từng Pod tự hết hạn, PKI nội bộ**: **Vault** hoặc **OpenBao**.

### Với Kubemap

Secret do External Secrets / Vault Secrets Operator / Sealed Secrets tạo ra vẫn là Secret thường: Kubemap xem được như
mọi Secret khác. Nhưng **sửa trong Kubemap sẽ bị operator ghi đè** ở lần đồng bộ sau: muốn đổi giá trị thì sửa ở nguồn
(Vault, Infisical, file SOPS / SealedSecret trong git).

## `data` và `stringData`

```yaml
kind: Secret
data:
  password: UzNjcjN0           # base64
stringData:
  token: abc123                # chữ thường: API server tự đưa vào data (base64)
```

- `stringData` chỉ để **ghi**: API server gộp vào `data` rồi bỏ đi; đọc lại chỉ thấy `data`.
- Một key có ở cả hai thì giá trị trong `stringData` thắng.
- `kubectl apply` thường (client-side) lưu cả cấu hình vào annotation `kubectl.kubernetes.io/last-applied-configuration`,
  tức là **lưu `stringData` dạng chữ thường** trong annotation. Kubemap không ghi annotation này: “Tạo mới” là create
  thường, “Apply” là server-side apply.

## Xem và sửa giá trị trong Kubemap

Panel chi tiết → mục **Dữ liệu**.

**Secret**

- Giá trị mặc định bị che. Nút 👁 hiện **một key**, tự che lại sau 30 giây, khi mở object khác, đóng panel hay chuyển
  tab trình duyệt. Nút copy chép giá trị mà không hiện ra màn hình.
- Sửa / thêm / đổi tên / xoá key; giá trị gõ dạng chữ thường hoặc chọn / kéo thả file, server tự mã hoá base64.
  Key nhị phân (chứng chỉ DER, keystore) chỉ tải xuống hoặc thay bằng file khác.
- **Chỉ tài khoản `admin`.** Viewer chỉ thấy tên key và kích thước (server từ chối, không chỉ ẩn nút).
- Mỗi lần xem, tải, sửa được ghi vào nhật ký thao tác (`k8s-studio.audit-file`): ai, Secret nào, key nào, **không bao
  giờ ghi giá trị**.
- YAML / Describe trong Kubemap vẫn che giá trị (`++++++++`); lưu YAML mà không đụng vào chỗ bị che thì giữ nguyên giá trị cũ.
- Tắt hẳn việc xem / sửa giá trị (ví dụ cho cluster production):

  ```properties
  k8s-studio.secrets.reveal=false
  ```

  Khi `k8s-studio.write.enabled=false` (chỉ đọc) thì vẫn xem được nhưng không sửa được.

**ConfigMap**

- Giá trị hiện ngay (không phải dữ liệu bí mật); giá trị dài được thu gọn, bấm để mở.
- Admin sửa / thêm / đổi tên / xoá key, chọn hoặc kéo thả file: file chữ vào `data`, file nhị phân vào `binaryData`.
- ConfigMap `immutable: true` không sửa được; muốn đổi phải tạo ConfigMap mới.

**Giới hạn 1 MiB**: Kubernetes giới hạn **cả object** (mọi key cộng lại) ở 1 MiB. Panel hiện dung lượng đã dùng, hộp
thoại sửa hiện chỗ còn trống, file quá lớn bị chặn trước khi gửi. File lớn hơn nên để trong image, PersistentVolume
hoặc tải về lúc khởi động (init container từ S3 / MinIO).

**Sau khi sửa**, Pod không tự khởi động lại:

- Đọc qua **volume**: file trong Pod tự cập nhật sau 1–2 phút (trừ khi mount bằng `subPath`), ứng dụng phải tự đọc lại.
- Đọc qua **biến môi trường** (`env`, `envFrom`): chỉ nhận giá trị mới khi Pod được tạo lại:
  `kubectl rollout restart deployment/<tên>` (thay Pod lần lượt, không gián đoạn). Đừng xoá Pod hàng loạt.
- Tự động hoá: hash của ConfigMap / Secret trong annotation của Pod template (Helm `checksum/config`), tên theo phiên
  bản (Kustomize `configMapGenerator`), hoặc controller [Reloader](https://github.com/stakater/Reloader).

## Tạo bằng form

**+ Tạo** → mẫu Secret hoặc ConfigMap mở ở chế độ **Form** (nút **YAML** để xem / sửa tay YAML sinh ra):

- Secret theo loại: Opaque (key / giá trị tuỳ ý), TLS (`tls.crt`, `tls.key`), Docker registry (registry, username,
  password: form tự dựng `.dockerconfigjson`), Basic auth, SSH.
- Giá trị gõ chữ thường hoặc chọn / kéo thả file; tên key lấy theo tên file.
- Giá trị chữ của Secret vào `stringData` (dễ đọc); tuỳ chọn **“Ghi giá trị chữ vào `data` (base64)”** cho YAML giống
  `kubectl get secret -o yaml`. Kết quả trên cluster như nhau.
- Kiểm tra (dry-run) trước, rồi Tạo hoặc Apply; xong mở panel của object vừa tạo.

## API (cho script)

Tất cả là `POST`, cần header `X-K8s-Studio: 1` và phiên đăng nhập của tài khoản `admin`.

| Endpoint | Body | Kết quả |
|---|---|---|
| `/api/actions/secret/reveal` | `{namespace, name, key}` | `{key, text, base64, size}` (`text` = null nếu nhị phân) |
| `/api/actions/secret/set` | `{namespace, name, oldKey?, key, value? \| base64?}` | đặt / thêm / đổi tên key; `key: null` = xoá `oldKey` |
| `/api/actions/configmap/set` | như trên | như trên (file nhị phân vào `binaryData`) |
