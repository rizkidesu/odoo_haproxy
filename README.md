# Odoo 18 Production 1-Server HA (6 Container: HAProxy + 2x Odoo Web + Cron + PgBouncer + PG 17)

Arsitektur ringan dan kencang untuk **1 Server Produksi Rumah Sakit (SIMRS Odoo 18)** dengan kemampuan **Load Balancing & Zero-Downtime Upgrade** menggunakan 6 container inti (`haproxy`, `odoo-web-1`, `odoo-web-2`, `odoo-cron`, `pgbouncer`, `postgres:17-alpine`), tanpa overhead replikasi ganda Patroni/etcd/Redis di mesin tunggal.

> Catatan Branch: Branch `single-server-ha` ini dikhususkan untuk **1 Server Produksi**. Untuk template simulasi 9 container Multi-Server (Patroni + etcd), gunakan branch `main`. Panduan teknis mendalam tersedia di [DOKUMENTASI.md](./DOKUMENTASI.md).

## 1. Ringkasan Layanan & Port (6 Container)

- **Port Stabil / User (`HTTP_PORT`)**: `http://localhost:18080` — Dilindungi healthcheck `/web/health` (`inter 2s`), retry otomatis (`502/503/504/timeout`), serta `observe layer7 error-limit 3 on-error mark-down` agar node yang error otomatis dikeluarkan dan user tetap stabil.
- **Port Dev / Developer (`DEV_PORT`)**: `http://localhost:18081` — Mengarah ke `odoo-web-2` (dengan `odoo-web-1` sebagai `backup`) agar developer dapat menginspeksi/debug error secara terpisah tanpa mengganggu user di `:18080`.
- **HAProxy NOC Monitor (`STATS_PORT`)**: `http://localhost:17000/stats` — Dashboard monitoring 1 layar penuh (`100dvh`, tanpa scroll) dengan pewarnaan baris penuh (hijau `UP`, kuning `DRAIN/ERR`, merah `DOWN`), gauge radial, grafik live throughput/sesi, serta **Halaman Login Custom** berbasis `userlist` HAProxy (`STATS_USER` & `STATS_PASSWORD` di `.env`).
- **Penyimpanan Persisten**: tersimpan lokal di `./volumes/pg_data` (PostgreSQL 17) dan `./volumes/odoo_shared_filestore` (attachment & session Odoo).
- **Alur Koneksi**:
  - Web & WebSocket (User): `Client -> HAProxy (:18080) -> odoo-web-1 & odoo-web-2 (Sehat) -> PgBouncer (:5432) -> PostgreSQL 17 (:5432)`
  - Web & WebSocket (Dev): `Developer -> HAProxy (:18081) -> odoo-web-2 (primary) / odoo-web-1 (backup) -> PgBouncer (:5432) -> PostgreSQL 17 (:5432)`
  - Background Job / Bridging SatuSehat & BPJS: `odoo-cron -> PostgreSQL 17 (:5432)` (jalur langsung tanpa mengganggu pool klik web).

## 2. Cara Menjalankan dari Awal (Quick Start)

1. **Siapkan `.env` & Master Password Odoo**
   ```bash
   cp .env.example .env
   chmod 600 .env
   # Edit .env: ubah POSTGRES_PASSWORD dan STATS_USER / STATS_PASSWORD untuk login dashboard NOC (:17000)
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
   curl -sf http://localhost:18081/web/health
   # Output: {"status": "pass"}
   ```

## 3. Integrasi Nginx Proxy Manager (NPM) & Webservice SIMRS

Seluruh trafik pengguna web maupun **Webservice SIMRS** (BPJS Antrean Online/Mobile JKN `/cdn_simrs_jkn/*`, Kiosk/Tiketting, dan REST API `/cdn_apis/*`) diarahkan satu pintu melalui **HAProxy** (bukan langsung ke `odoo-web-1` atau `odoo-web-2`) agar otomatis mendapatkan *Load Balancing* dan *Zero-Downtime*.

### 3.1 Setelan Proxy Host di Nginx Proxy Manager

**Tab `Details`:**
- **Domain Names**: `simrs.rumahsakit.co.id` *(subdomain API BPJS seperti `ws.rumahsakit.co.id` juga dapat diarahkan ke target yang sama)*
- **Scheme**: `http`
- **Forward Hostname / IP**:
  - Isi **IP LAN server** (misal `192.168.1.10`) atau IP gateway Docker (`172.17.0.1`) jika NPM berjalan di container terpisah pada host yang sama *(jangan isi `127.0.0.1` kecuali NPM memakai `network_mode: host`)*.
  - Atau isi `haproxy` jika container NPM berada di dalam network Docker `odoo18-ha_odoo_ha_net`.
- **Forward Port**: `18080` *(atau `80` jika terhubung langsung lewat network `odoo18-ha_odoo_ha_net`)*
- **Cache Assets**: **OFF** *(mencegah cache bundle JS/QWeb lama sehabis upgrade modul Odoo)*
- **Block Common Exploits**: **OFF** *(mencegah false-positive `403 Forbidden` pada payload JSON rekam medis atau header `x-token` dari server BPJS)*
- **Websockets Support**: **ON** *(wajib untuk `/websocket` notifikasi antrean, display kamar, dan live bus Odoo 18)*

**Tab `SSL`:**
- **SSL Certificate**: Gunakan sertifikat SSL valid (Let's Encrypt atau SSL resmi RS; server BPJS menolak *self-signed SSL*).
- **Force SSL**: **ON**
- **HTTP/2 Support**: **ON**

**Tab `Advanced` -> `Custom Nginx Configuration`:**
*(Tempel langsung tanpa blok `location /` agar konfigurasi WebSocket otomatis bawaan NPM tetap aktif)*

```nginx
# Izinkan upload dokumen rekam medis / PDF / lampiran penunjang hingga 100 MB
client_max_body_size 100M;

# Selaraskan timeout dengan HAProxy (300s) agar cetak laporan besar / Excel / PDF tidak putus 504
proxy_connect_timeout 30s;
proxy_send_timeout 300s;
proxy_read_timeout 300s;

# Perbesar buffer header untuk token API BPJS & session cookie Odoo
proxy_buffer_size 128k;
proxy_buffers 4 256k;
proxy_busy_buffers_size 256k;

# Teruskan protokol HTTPS & IP asli pemanggil (penting untuk audit log API BPJS)
proxy_set_header X-Forwarded-Host $host;
proxy_set_header X-Forwarded-Proto $scheme;
proxy_set_header X-Real-IP $remote_addr;
proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
```

### 3.2 Penyesuaian `haproxy.cfg` & `odoo-web.conf` untuk Produksi HTTPS / Webservice

1. **Pelestarian Header HTTPS & IP Asli di `config/haproxy.cfg`**:
   Pada bagian `backend odoo_http_back` di `config/haproxy.cfg`, ubah baris `http-request set-header X-Forwarded-Proto http` menjadi:
   ```haproxy
       option forwardfor
       http-request set-header X-Forwarded-Proto http if !{ req.hdr(X-Forwarded-Proto) -m found }
   ```
   Terapkan dengan `./scripts/zero-downtime-deploy.sh reload-haproxy` agar header `https` dari NPM tidak tertimpa menjadi `http` dan IP asli server BPJS tercatat di tabel log API.
2. **Kunci `dbfilter` untuk Webservice Tanpa Cookie Session**:
   Server BPJS dan mesin Kiosk menembak endpoint API tanpa cookie session database. Sebelum live produksi, kunci nama database pada `config/odoo-web.conf` dan `config/odoo-cron.conf`:
   ```ini
   dbfilter = ^NAMA_DB_PRODUKSI$
   list_db = False
   ```
   Dengan setelan ini, panggilan API eksternal tetap terarah 100% ke database produksi meskipun kelak terdapat database backup/uji di PostgreSQL yang sama.
3. **Proteksi Dashboard `:17000/stats` & Port Dev `:18081`**:
   Port `:17000/stats` sudah dilindungi halaman login custom HAProxy (`STATS_USER` & `STATS_PASSWORD` di `.env`, endpoint data mengembalikan `401` tanpa login). Untuk keamanan produksi, tetap batasi akses port `17000` dan `18081` hanya melalui VPN/jaringan internal RS atau firewall (jangan dibuka ke internet publik).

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

# Uji matikan 1 worker web: port User (:18080) tetap hidup 100% lewat odoo-web-1, dan port Dev (:18081) fallback ke backup
docker compose stop odoo-web-2
curl -sf http://localhost:18080/web/health
curl -sf http://localhost:18081/web/health
docker compose start odoo-web-2
```
