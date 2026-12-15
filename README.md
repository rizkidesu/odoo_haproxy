# Odoo 18 Full HA (HAProxy + PgBouncer + Patroni PG 17 + Redis)

Stack mandiri untuk menjalankan dan menguji arsitektur **Odoo 18 High Availability (Load Balance & Auto-Failover)** di satu host menggunakan Docker Compose (`odoo18-ha`), tanpa bentrok port dengan stack Odoo standar.

> Untuk diagram arsitektur, alur failover, panduan upgrade zero-downtime, backup/rollback, dan troubleshooting lengkap, lihat [DOKUMENTASI.md](./DOKUMENTASI.md).

## 1. Ringkasan Layanan & Port

- **Odoo Web (via HAProxy)**: `http://localhost:18080`
- **HAProxy NOC Stats Dashboard (Dark/Light)**: `http://localhost:17000/stats` (tampilan tabel asli: `http://localhost:17000/stats?raw=1`)
- **Penyimpanan Persisten**: seluruh data tersimpan lokal di `./volumes/` (`etcd_data`, `pg_node1_data`, `pg_node2_data`, `redis_data`, `odoo_shared_filestore`).
- **Arsitektur**: `HAProxy` -> `odoo-web-1` & `odoo-web-2` -> `PgBouncer` -> `HAProxy :5000 (pg_primary)` -> `Patroni PG 17 (pg-node-1 & pg-node-2)` + `etcd` + `Redis` + `odoo-cron`.

## 2. Cara Menjalankan (Quick Start)

1. **Siapkan `.env` & Master Password Odoo**
   ```bash
   cp .env.example .env
   chmod 600 .env
   # Edit .env: ubah seluruh password (POSTGRES_PASSWORD, REPLICATION_PASSWORD, REDIS_PASSWORD)
   # dan sesuaikan ADDONS_PATH bila perlu.
   ```
   Ganti juga `admin_passwd = CHANGE_ME_ODOO_MASTER_PASS` pada `config/odoo-web.conf` dan `config/odoo-cron.conf` dengan master password Anda.

2. **Buat folder volume lokal**
   ```bash
   mkdir -p ./volumes/etcd_data ./volumes/pg_node1_data ./volumes/pg_node2_data ./volumes/redis_data ./volumes/odoo_shared_filestore
   chmod 777 ./volumes/odoo_shared_filestore
   ```

3. **Build image Odoo 18**
   ```bash
   docker build --network=host -t odoo18-ha:18.0 .
   ```

4. **Nyalakan infrastruktur inti & buat role DB `odoo`**
   ```bash
   docker compose up -d etcd pg-node-1 pg-node-2 haproxy redis
   # Tunggu hingga pg-node-1/2 dan haproxy berstatus healthy, lalu jalankan:
   docker compose exec pg-node-1 bash -c '
     PGPASSWORD="$PGPASSWORD_SUPERUSER" psql -h haproxy -p 5000 -U "$PGUSER_SUPERUSER" -d postgres \
       -c "CREATE ROLE odoo WITH LOGIN CREATEDB PASSWORD '\''$PGPASSWORD_SUPERUSER'\'';"
   '
   ```

5. **Nyalakan seluruh layanan & verifikasi**
   ```bash
   docker compose up -d
   docker compose ps
   curl -sf http://localhost:18080/web/health
   # Output: {"status": "pass"}
   ```

## 3. Integrasi Nginx Proxy Manager (Opsional)

Arahkan **Nginx Proxy Manager (NPM)** ke **HAProxy** (bukan langsung ke `odoo-web-1`/`odoo-web-2`):
- **Forward Hostname / IP**: `<IP_HOST>` (atau `haproxy` jika NPM berada di network Docker `odoo_ha_net`)
- **Forward Port**: `18080` (atau `80` jika lewat network Docker)
- **Scheme**: `http`
- **Websockets Support**: **ON** (wajib untuk `/websocket`)
- **Catatan HTTPS**: jika NPM melayani HTTPS, hapus/sesuaikan `http-request set-header X-Forwarded-Proto http` pada `config/haproxy.cfg` agar header `https` dari NPM tidak tertimpa.

## 4. Tutorial Upgrade (Zero-Downtime)

Aturan utama saat melakukan upgrade pada arsitektur HA ini:
- **Jangan** jalankan `docker compose up -d` langsung pada seluruh stack (karena `odoo-web-1` dan `odoo-web-2` akan berhenti bersamaan).
- **Selalu** sertakan `--no-deps` saat menjalankan `docker compose up -d --no-deps <service>` secara manual agar container dependensi (`haproxy`, `pgbouncer`, `pg-node-1`) tidak ikut ter-recreate.
- Pantau status transisi node secara real-time melalui dashboard NOC di `http://localhost:17000/stats`.

### 4.1 Langkah Wajib Sebelum Upgrade: Backup Database & Filestore

Jalankan backup ke folder `./backups/` sebelum melakukan upgrade modul atau perubahan skema database:

```bash
mkdir -p ./backups

# 1. Backup database dari Patroni Primary aktif (melalui router TCP HAProxy :5000)
docker compose exec -T pg-node-1 bash -c \
  'PGPASSWORD="$PGPASSWORD_SUPERUSER" pg_dump -h haproxy -p 5000 -U "$PGUSER_SUPERUSER" -Fc <NAMA_DB>' \
  > ./backups/db_$(date +%Y%m%d_%H%M%S).dump

# 2. Backup shared filestore Odoo
tar -czf ./backups/filestore_$(date +%Y%m%d_%H%M%S).tar.gz ./volumes/odoo_shared_filestore
```

### 4.2 Skenario A: Update Kode Python Saja (Tanpa Ubah Field DB / XML View)

Jika hanya memperbaiki logika `.py` di dalam `./addons/` tanpa menambah/mengubah field database, XML view, security ACL, atau data XML:

```bash
# Otomatis: drain sesi aktif odoo-web-1 -> recreate & tunggu healthy/UP -> lanjut odoo-web-2 -> odoo-cron
./scripts/zero-downtime-deploy.sh rolling
```

<details>
<summary>Jika ingin menjalankan perintah manual tanpa skrip:</summary>

```bash
# 1. Recreate odoo-web-1 dan tunggu status healthy (traffic tetap dilayani odoo-web-2)
docker compose up -d --no-deps --wait --force-recreate odoo-web-1

# 2. Pastikan odoo-web-1 sudah berstatus UP di http://localhost:17000/stats, lalu recreate odoo-web-2
docker compose up -d --no-deps --wait --force-recreate odoo-web-2

# 3. Recreate worker cron tanpa menyentuh dependensi lain
docker compose up -d --no-deps --force-recreate odoo-cron
```
</details>

### 4.3 Skenario B: Upgrade Modul / Addons Odoo (`-u`)

Gunakan prosedur ini jika ada penambahan/perubahan field model, XML view, `ir.model.access.csv`, record rule, atau migrasi modul di `./addons/`:

**Cara Otomatis (Disarankan):**

```bash
# Upgrade 1 modul:
./scripts/zero-downtime-deploy.sh addons <NAMA_DB> <NAMA_MODUL>

# Upgrade beberapa modul sekaligus (pisahkan dengan koma tanpa spasi):
./scripts/zero-downtime-deploy.sh addons <NAMA_DB> modul_a,modul_b
```

Alur yang dijalankan otomatis oleh perintah di atas:
1. Menghentikan sementara `odoo-cron` agar job terjadwal tidak bentrok saat migrasi skema.
2. Menjalankan `odoo -d <NAMA_DB> -u <NAMA_MODUL> --stop-after-init` melalui container sekali pakai (`docker compose run --rm --no-deps`).
3. Menguras sesi aktif (`DRAIN` hingga `scur=0`) dan me-recreate `odoo-web-1` hingga kembali `healthy` & `UP` di HAProxy (jika gagal, otomatis berhenti agar `odoo-web-2` tetap hidup).
4. Mengulangi proses `DRAIN` dan recreate pada `odoo-web-2`, lalu menyalakan kembali `odoo-cron`.

**Cara Manual (`docker compose`):**

```bash
# 1. Hentikan cron sementara
docker compose stop odoo-cron

# 2. Jalankan migrasi modul di container sementara
docker compose run --rm --no-deps odoo-web-1 \
  odoo -c /etc/odoo/odoo.conf -d <NAMA_DB> -u <NAMA_MODUL> --stop-after-init

# 3. Rolling recreate worker web satu per satu (pastikan node pertama UP sebelum lanjut ke node kedua)
docker compose up -d --no-deps --wait --force-recreate odoo-web-1
docker compose up -d --no-deps --wait --force-recreate odoo-web-2

# 4. Nyalakan kembali odoo-cron
docker compose up -d --no-deps --force-recreate odoo-cron
```

### 4.4 Skenario C: Update `requirements.txt`, `Dockerfile`, atau `config/odoo-*.conf`

```bash
# Jika menambah library Python di requirements.txt atau paket OS di Dockerfile (build ulang + rolling deploy):
./scripts/zero-downtime-deploy.sh rolling --build

# Jika hanya mengubah parameter di config/odoo-web.conf atau config/odoo-cron.conf:
./scripts/zero-downtime-deploy.sh rolling
```

### 4.5 Skenario D: Update `config/haproxy.cfg` & Upgrade PostgreSQL Patroni

- **Apply perubahan `config/haproxy.cfg` tanpa putus koneksi (`SIGUSR2`):**
  ```bash
  ./scripts/zero-downtime-deploy.sh reload-haproxy
  ```
  *(Jika editor mengganti inode file sehingga skrip meminta sinkronisasi mount satu kali, jalankan: `docker compose up -d --no-deps --wait --force-recreate haproxy`).*

- **Rolling upgrade PostgreSQL Patroni (`pg-node-1` & `pg-node-2`):**
  ```bash
  # 1. Cek node mana yang berstatus Leader dan Replica
  docker compose exec pg-node-1 su - postgres -c "patronictl list"

  # 2. Recreate node Replica terlebih dahulu, tunggu hingga State: streaming & Lag: 0 MB
  docker compose up -d --no-deps --wait <NAMA_SERVICE_REPLICA>

  # 3. Lakukan switchover terkontrol ke Replica yang baru diperbarui
  docker compose exec pg-node-1 su - postgres -c "patronictl switchover"

  # 4. Recreate node mantan Leader
  docker compose up -d --no-deps --wait <NAMA_SERVICE_MANTAN_LEADER>
  ```

### 4.6 Rollback Jika Upgrade Gagal

1. **Rollback kode Python / Image saja (skema DB belum rusak):** kembalikan commit di `./addons/` atau `Dockerfile`, lalu jalankan `./scripts/zero-downtime-deploy.sh rolling` (tambahkan `--build` bila perlu rebuild image).
2. **Rollback penuh Database & Filestore (migrasi skema gagal):**
   ```bash
   docker compose stop odoo-web-1 odoo-web-2 odoo-cron
   docker compose exec -T pg-node-1 bash -c \
     'PGPASSWORD="$PGPASSWORD_SUPERUSER" pg_restore -h haproxy -p 5000 -U "$PGUSER_SUPERUSER" --clean --if-exists -d <NAMA_DB>' \
     < ./backups/<FILE_BACKUP>.dump
   tar -xzf ./backups/<FILE_FILESTORE>.tar.gz -C ./
   docker compose up -d --no-deps odoo-web-1 odoo-web-2 odoo-cron
   ```

## 5. Skenario Uji Failover & Status Kluster

```bash
# Cek ringkasan status seluruh container dan jumlah sesi aktif di tiap backend HAProxy
./scripts/zero-downtime-deploy.sh status
```

1. **Uji Load Balance**:
   Buka `http://localhost:17000/stats` dan pastikan `odoo-web-1` & `odoo-web-2` berstatus **UP** (hijau), serta `pg_primary` menandai salah satu `pg-node-*` sebagai **PRIMARY · UP**.
2. **Uji Failure Satu Node Web**:
   ```bash
   docker compose stop odoo-web-1
   ```
   Akses `http://localhost:18080` tetap berjalan normal melalui `odoo-web-2`. Jalankan kembali dengan `docker compose start odoo-web-1`.
3. **Uji Auto-Failover Database Primary (<15 detik)**:
   ```bash
   docker compose stop pg-node-1
   ```
   Pantau `http://localhost:17000/stats` pada bagian `pg_primary`: `pg-node-2` akan otomatis dipromosikan oleh Patroni menjadi **Primary** dan melayani query Odoo kembali.

## 6. Dokumentasi Teknis Lengkap

Silakan baca [DOKUMENTASI.md](./DOKUMENTASI.md) untuk:
- Diagram Mermaid arsitektur sistem & alur auto-failover
- Penjelasan mekanisme tiap lapisan (HAProxy, PgBouncer, Patroni + etcd, Odoo Cron, Shared Filestore)
- Prosedur upgrade addons & rebuild image tanpa downtime, switchover Patroni PG 17, backup/rollback, serta troubleshooting.
