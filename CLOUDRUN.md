# Google Cloud Run + Neon Dağıtım Kılavuzu (`cloudrun-neon` branch)

Bu branch, uygulamanın **Google Cloud Run** üzerinde **Neon Lakebase Postgres** ve **Neon Object Storage** ile kalıcı olarak çalışması için uyarlanmıştır. `main` branch'i (Coolify + SQLite) korunmuştur.

## Gerekli Ortam Değişkenleri

| Değişken | Açıklama |
| :--- | :--- |
| `DATABASE_URL` | Neon pooled bağlantı adresi (`-pooler`) |
| `DATABASE_URL_UNPOOLED` | Neon direct bağlantı adresi (başlangıç şema kontrolü için; opsiyonel) |
| `AWS_ACCESS_KEY_ID` | Neon Object Storage erişim anahtarı |
| `AWS_SECRET_ACCESS_KEY` | Neon Object Storage gizli anahtarı |
| `AWS_ENDPOINT_URL_S3` | Neon Object Storage S3 uç noktası |
| `AWS_REGION` | Örn: `eu-central-1` |
| `NEON_STORAGE_BUCKET` | Varsayılan: `logos` |
| `APP_URL` | Cloud Run HTTPS adresiniz veya özel alan adınız |
| `RESEND_API_KEY` | (Opsiyonel) E-posta doğrulama için Resend API anahtarı |
| `RESEND_FROM` | (Opsiyonel) Gönderici e-posta adresi |
| `ADMIN_EMAILS` | (Opsiyonel) Ek yönetici e-postaları (virgülle ayrılmış) |

## Cloud Run Deploy Komutu

> **Önemli:** Canlı SSE bağlantıları ve geri alma (undo) geçmişi tek instance belleğinde tutulduğu için **`--max-instances=1`** ve uzun ömürlü OBS bağlantıları için **`--timeout=3600`** kullanılmalıdır.

```bash
gcloud run deploy score \
  --source . \
  --project=score-473613 \
  --region=europe-west1 \
  --allow-unauthenticated \
  --port=8080 \
  --max-instances=1 \
  --min-instances=0 \
  --concurrency=500 \
  --timeout=3600 \
  --memory=512Mi \
  --cpu=1 \
  --cpu-boost \
  --env-vars-file=cloudrun-env.yaml
```
