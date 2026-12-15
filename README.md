# Odoo 18 Production 1-Server HA (6 Container: HAProxy + 2x Odoo Web + Cron + PgBouncer + PG 17)

Arsitektur ringan dan kencang untuk **1 Server Produksi Rumah Sakit (SIMRS Odoo 18)** dengan kemampuan **Load Balancing & Zero-Downtime Upgrade** menggunakan 6 container inti (`haproxy`, `odoo-web-1`, `odoo-web-2`, `odoo-cron`, `pgbouncer`, `postgres:17-alpine`), tanpa overhead replikasi ganda Patroni/etcd/Redis di mesin tunggal.

> Catatan Branch: Branch `single-server-ha` ini dikhususkan untuk **1 Server Produksi**. Untuk template simulasi 9 container Multi-Server (Patroni + etcd), gunakan branch `main`. Panduan teknis mendalam tersedia di [DOKUMENTASI.md](./DOKUMENTASI.md).

## 1. Ringkasan Layanan & Port (6 Container)

- **Odoo Web (via HAProxy)**: `http://localhost:18080`
- **HAProxy NOC Stats Dashboard (Dark/Light, 1 Layar)**: `http://localhost:17000/stats` (tabel klasik: `http://localhost:17000/stats?raw=1`)
- **Penyimpanan Persisten**: tersimpan lokal di `./volumes/pg_data` (PostgreSQL 17) dan `./volumes/odoo_shared_filestore` (attachment & session Odoo).
- **Alur Koneksi**:
  - Web & WebSocket: `Client -> HAProxy (:18080) -> odoo-web-1 & odoo-web-2 -> PgBouncer (:5432) -> PostgreSQL 17 (:5432)`
  - Background Job / Bridging SatuSehat & BPJS: `odoo-cron -> PostgreSQL 17 (:5432)` (jalur langsung tanpa mengganggu pool klik web).

## 2. Cara Menjalankan dari Awal (Quick Start)

1. **Siapkan `.env` & Master Password Odoo**
   ```bash
   cp .env.example .env
   chmod 600 .env
   # Edit .env: ubah POSTGRES_PASSWORD dengan password acak alfanumerik yang kuat
   ```
   Ganti juga `admin_passwd = CHANGE_ME_ODOO_MASTER_PASS` pada `config/odoo-web.conf` dan `config/odoo-cron.conf`.

2. **Buat folder volume lokal**
   ```bash
   mkdir -p ./volumes/pg_data ./volumes/odoo_shared_filestore
   chmod 777 ./volumes/odoo_shared_filestore
   ```

3. **Build image Odoo 18**
   ```bash
   docker build --network=host -t odoo18-ha:18.0 .
   ```

4. **Nyalakan seluruh 6 container & verifikasi**
   *(Role PostgreSQL `odoo` dibuat otomatis saat inisialisasi pertama melalui `config/pg-init/01-create-odoo-role.sh`).*
   ```bash
   docker compose up -d
   ./scripts/zero-downtime-deploy.sh status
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

Aturan utama saat melakukan upgrade pada server produksi:
- **Jangan** jalankan `docker compose up -d` langsung pada seluruh stack (karena `odoo-web-1` dan `odoo-web-2` akan berhenti bersamaan).
- **Selalu** sertakan `--no-deps` saat menjalankan perintah manual `docker compose up -d --no-deps <service>` agar `haproxy`, `pgbouncer`, dan `postgres` tidak ikut ter-recreate.
- Pantau perpindahan traffic secara real-time di `http://localhost:17000/stats`.

### 4.1 Langkah Wajib Sebelum Upgrade: Backup Database & Filestore

```bash
mkdir -p ./backups

# 1. Backup database langsung dari container postgres
docker compose exec -T postgres sh -c \
  'pg_dump -U "$POSTGRES_USER" -Fc <NAMA_DB>' \
  > ./backups/db_$(date +%Y%m%d_%H%M%S).dump

# 2. Backup shared filestore Odoo
tar -czf ./backups/filestore_$(date +%Y%m%d_%H%M%S).tar.gz ./volumes/odoo_shared_filestore
```

### 4.2 Skenario A: Update Kode Python Saja (Tanpa Ubah Field DB / XML View)

Jika hanya memperbarui logika `.py` di `./addons/` tanpa menambah/mengubah field database, XML view, atau ACL security:

```bash
# Otomatis: drain sesi aktif odoo-web-1 -> recreate & tunggu healthy/UP -> lanjut odoo-web-2 -> odoo-cron
./scripts/zero-downtime-deploy.sh rolling
```

<details>
<summary>Perintah manual tanpa skrip:</summary>

```bash
docker compose up -d --no-deps --wait --force-recreate odoo-web-1
# Pastikan odoo-web-1 kembali UP di http://localhost:17000/stats, lalu lanjutkan:
docker compose up -d --no-deps --wait --force-recreate odoo-web-2
docker compose up -d --no-deps --force-recreate odoo-cron
```
</details>

### 4.3 Skenario B: Upgrade Modul / Addons Odoo (`-u`)

Gunakan prosedur ini jika ada penambahan/perubahan field model, XML view, `ir.model.access.csv`, record rule, atau data XML di `./addons/`:

**Cara Otomatis (Disarankan):**

```bash
# Upgrade 1 modul:
./scripts/zero-downtime-deploy.sh addons <NAMA_DB> <NAMA_MODUL>

# Upgrade beberapa modul sekaligus (pisahkan koma tanpa spasi):
./scripts/zero-downtime-deploy.sh addons <NAMA_DB> modul_a,modul_b
```

**Cara Manual (`docker compose`):**

```bash
docker compose stop odoo-cron
docker compose run --rm --no-deps odoo-web-1 \
  odoo -c /etc/odoo/odoo.conf -d <NAMA_DB> -u <NAMA_MODUL> --stop-after-init
docker compose up -d --no-deps --wait --force-recreate odoo-web-1
docker compose up -d --no-deps --wait --force-recreate odoo-web-2
docker compose up -d --no-deps --force-recreate odoo-cron
```

### 4.4 Skenario C: Update `requirements.txt`, `Dockerfile`, atau `config/odoo-*.conf`

```bash
# Jika mengubah requirements.txt atau Dockerfile (build ulang + rolling deploy):
./scripts/zero-downtime-deploy.sh rolling --build

# Jika hanya mengubah config/odoo-web.conf atau config/odoo-cron.conf:
./scripts/zero-downtime-deploy.sh rolling
```

### 4.5 Skenario D: Hot-Reload `config/haproxy.cfg`

```bash
./scripts/zero-downtime-deploy.sh reload-haproxy
```
*(Jika editor mengganti inode file sehingga skrip meminta sinkronisasi mount satu kali, jalankan: `docker compose up -d --no-deps --wait --force-recreate haproxy`).*

### 4.6 Rollback Jika Upgrade Gagal

1. **Rollback kode Python / Image saja (skema DB aman):** kembalikan commit di `./addons/` atau `Dockerfile`, lalu jalankan `./scripts/zero-downtime-deploy.sh rolling`.
2. **Rollback penuh Database & Filestore (migrasi skema gagal):**
   ```bash
   docker compose stop odoo-web-1 odoo-web-2 odoo-cron
   docker compose exec -T postgres sh -c \
     'pg_restore -U "$POSTGRES_USER" --clean --if-exists --no-owner --role="${ODOO_DB_USER:-odoo}" -d <NAMA_DB>' \
     < ./backups/<FILE_BACKUP>.dump
   tar -xzf ./backups/<FILE_FILESTORE>.tar.gz -C ./
   docker compose up -d --no-deps odoo-web-1 odoo-web-2 odoo-cron
   ```

## 5. Pengujian Ketahanan Aplikasi

```bash
# Cek status ke-6 container dan sesi aktif di HAProxy
./scripts/zero-downtime-deploy.sh status

# Uji matikan 1 worker web: akses http://localhost:18080 tetap hidup 100% lewat odoo-web-2
docker compose stop odoo-web-1
docker compose start odoo-web-1
```
