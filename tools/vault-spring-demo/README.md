# Spring Boot + Vault qua External Secrets (biến môi trường)

Mô hình thường gặp, ứng dụng không biết gì về Vault:

```
Vault (secret/demo/db) ──ESO, 30 s──▶ Secret db-secret ──env secretKeyRef──▶ DB_PASSWORD ──▶ ${DB_PASSWORD} trong
                                            │                                              application.yaml (ConfigMap)
                                            └── Reloader thấy đổi ──▶ rollout restart Deployment
```

- `src/`: app Spring Boot một class, `/info` trả url / username / password (che) / thời điểm khởi động.
- `k8s/external-secret.yaml`: `SecretStore` (Vault, Kubernetes auth, role `eso`) + `ExternalSecret` → Secret `db-secret`.
- `k8s/app.yaml`: ConfigMap `application.yaml` (placeholder `${DB_USER}` / `${DB_PASSWORD}`), Deployment lấy hai biến
  từ `db-secret`, annotation `secret.reloader.stakater.com/reload: db-secret`.

Đổi mật khẩu trong Vault → khoảng 30 giây sau Pod mới chạy với mật khẩu mới (đo trên k3s: ESO 24 s, Pod Ready 28 s).

## Cần có trong cụm

- External Secrets Operator (`helm install external-secrets external-secrets/external-secrets -n external-secrets --create-namespace`)
- Reloader (`helm install reloader stakater/reloader -n reloader --create-namespace`)
- Vault có Kubernetes auth, policy đọc `secret/data/demo/*`, role `eso` cho ServiceAccount `vault-demo/eso-vault`
  (`kubectl -n vault-demo create serviceaccount eso-vault`).

## Build và chạy (k3s một node, registry cục bộ)

```bash
docker run -d --name registry-local --restart unless-stopped -p 127.0.0.1:5055:5000 registry:2
mvn -q -DskipTests package
docker build -t localhost:5055/vault-spring-demo:1 . && docker push localhost:5055/vault-spring-demo:1
kubectl apply -f k8s/external-secret.yaml -f k8s/app.yaml
```

containerd của k3s kéo `localhost:…` bằng HTTP không cần cấu hình thêm. Cụm nhiều node: đẩy image lên registry thật.

Xem thêm [docs/secrets.md](../../docs/secrets.md).
