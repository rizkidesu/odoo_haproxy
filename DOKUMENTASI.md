# Dokumentasi Teknis — Simulasi Lokal Stage 2 Full HA (Odoo 18 + HAProxy + PgBouncer + Patroni PG 17)

Dokumentasi ini menjelaskan arsitektur, cara kerja, prosedur instalasi awal dari nol, serta panduan upgrade untuk stack simulasi **High Availability (HA) Stage 2** Odoo 18 di lingkungan lokal.

---

## 1. Ringkasan Arsitektur & Daftar Layanan

Stack berjalan di jaringan bridge terisolasi `odoo_ha_net` dengan total **9 service** dan penyimpanan persisten lokal di folder `./volumes/`:

| Service | Image | Port (Host / Internal) | Peran Utama | Volume Lokal (`./volumes/`) |
| :--- | :--- | :--- | :--- | :--- |
| `haproxy` | `haproxy:3.0-alpine` | `18080:80`, `17000:7000`, `5000` (internal) | Reverse proxy HTTP/WebSocket, stats dashboard, & router TCP `pg_primary` | — (`./config/haproxy.cfg` RO) |
| `odoo-web-1` | `odoo18-ha:18.0` | `8069`, `8072` (internal) | Worker web Odoo #1 (2 worker, `max_cron_threads = 0`) | `./volumes/odoo_shared_filestore` |
| `odoo-web-2` | `odoo18-ha:18.0` | `8069`, `8072` (internal) | Worker web Odoo #2 (2 worker, `max_cron_threads = 0`) | `./volumes/odoo_shared_filestore` |
| `odoo-cron` | `odoo18-ha:18.0` | — (`http_enable = False`) | Dedicated cron runner (`max_cron_threads = 2`) | `./volumes/odoo_shared_filestore` |
| `pgbouncer` | `edoburu/pgbouncer:v1.23.1-p0` | `5432` (internal) | Connection pooler (`session` mode, `scram-sha-256`) untuk `odoo-web-*` | — |
| `pg-node-1` | `ghcr.io/zalando/spilo-17:4.0-p2` | `5432`, `8008` (internal) | Node PostgreSQL 17 + Patroni #1 | `./volumes/pg_node1_data` |
| `pg-node-2` | `ghcr.io/zalando/spilo-17:4.0-p2` | `5432`, `8008` (internal) | Node PostgreSQL 17 + Patroni #2 | `./volumes/pg_node2_data` |
| `etcd` | `quay.io/coreos/etcd:v3.5.17` | `2379` (internal) | Distributed consensus store (DCS) untuk lock leader Patroni | `./volumes/etcd_data` |
| `redis` | `redis:7-alpine` | `6379` (internal) | Cache/session store pendukung (`allkeys-lru`, 128 MB) | `./volumes/redis_data` |

---

## 2. Diagram Cara Kerja

### 2.1 Arsitektur Sistem Full HA

```mermaid
flowchart TB
    Client["Browser / Client"] -->|"HTTP & WebSocket (:18080)"| HAProxy["HAProxy (:80 / :7000 stats / :5000 TCP)"]
    Client -.->|"Stats Dashboard (:17000/stats)"| HAProxy

    HAProxy -->|"leastconn :8069 & :8072 (/web/health Host: localhost)"| Web1["odoo-web-1 (workers=2, cron=0)"]
    HAProxy -->|"leastconn :8069 & :8072 (/web/health Host: localhost)"| Web2["odoo-web-2 (workers=2, cron=0)"]

    Web1 -->|"filestore & session"| Filestore[("./volumes/odoo_shared_filestore")]
    Web2 -->|"filestore & session"| Filestore
    Cron["odoo-cron (workers=2, cron=2, http=False)"] -->|"filestore"| Filestore

    Web1 -->|"SQL :5432 (user: odoo)"| PgBouncer["PgBouncer (:5432, session pool)"]
    Web2 -->|"SQL :5432 (user: odoo)"| PgBouncer
    PgBouncer -->|"SQL :5000 (pg_primary)"| HAProxy

    Cron -->|"SQL langsung :5000 (bypass PgBouncer)"| HAProxy

    HAProxy -->|"TCP :5432 (cek HTTP :8008/primary)"| PG1["pg-node-1 (Spilo PG 17 + Patroni)"]
    HAProxy -.->|"standby / failover target"| PG2["pg-node-2 (Spilo PG 17 + Patroni)"]

    PG1 <-->|"WAL Streaming Replication"| PG2
    PG1 <-->|"Leader Lock & State (:2379)"| Etcd["etcd (:2379)"]
    PG2 <-->|"Leader Lock & State (:2379)"| Etcd

    Redis["Redis (:6379, appendonly)"]
```

### 2.2 Alur Auto-Failover Database (< 15 Detik)

```mermaid
sequenceDiagram
    participant Odoo as "odoo-web-1/2 & odoo-cron"
    participant PgB as "PgBouncer (:5432)"
    participant HAP as "HAProxy (:5000 / pg_primary)"
    participant PG1 as "pg-node-1 (Primary)"
    participant PG2 as "pg-node-2 (Standby)"
    participant Etcd as "etcd (:2379)"

    Note over PG1,PG2: Kondisi normal: pg-node-1 = Leader, pg-node-2 = Streaming Replica
    PG1--xEtcd: Primary berhenti / gagal memperbarui leader lock
    HAP->>PG1: Poll GET /primary (:8008) setiap 3 detik
    PG1--xHAP: Gagal / timeout (fall 3x -> MARKED DOWN)
    HAP->>HAP: on-marked-down shutdown-sessions (putus koneksi ke Primary lama)
    Etcd-->>PG2: TTL leader lock habis, picu pemilihan leader baru
    PG2->>PG2: Patroni mempromosikan pg-node-2 menjadi Primary (Read-Write)
    HAP->>PG2: Poll GET /primary (:8008) -> HTTP 200 OK (rise 2x -> UP)
    Odoo->>PgB: Query SQL
    PgB->>HAP: Koneksi baru ke :5000
    HAP->>PG2: Arahkan seluruh query ke Primary baru (pg-node-2)
```

### 2.3 Penjelasan Mekanisme Tiap Lapisan

1. **Load Balancing HTTP & WebSocket (`HAProxy`)**:
   - Traffic masuk ke port host `18080` (`:80` container). Path `/websocket` diarahkan ke `odoo_ws_back` (port `8072`), sedangkan request HTTP lain ke `odoo_http_back` (port `8069`) dengan algoritma `leastconn`.
   - Healthcheck ke Odoo wajib mengirim HTTP/1.1 beserta header `Host: localhost` (`http-check send meth GET uri /web/health ver HTTP/1.1 hdr Host localhost`), karena Odoo 18 menolak request tanpa header `HTTP_HOST`.
2. **Connection Pooling (`PgBouncer`)**:
   - `odoo-web-1` dan `odoo-web-2` terhubung ke `pgbouncer:5432` (`POOL_MODE=session`, `MAX_CLIENT_CONN=200`, `DEFAULT_POOL_SIZE=30`, `AUTH_TYPE=scram-sha-256`) agar jumlah koneksi langsung ke PostgreSQL tetap terkendali.
3. **Odoo Cron Terpisah (`odoo-cron`)**:
   - Berjalan dengan `http_enable = False` dan `max_cron_threads = 2`, serta terhubung langsung ke `haproxy:5000` (melewati PgBouncer) agar job cron berdurasi panjang tidak menahan pool koneksi web.
4. **Database HA (`Patroni PG 17 + etcd + HAProxy :5000`)**:
   - `etcd` menyimpan lock kepemimpinan cluster `odoo-pg17-ha`.
   - `HAProxy` mengecek endpoint REST Patroni `GET /primary` di port `8008` pada `pg-node-1` dan `pg-node-2`. Hanya node berstatus **Primary** yang mengembalikan HTTP `200`, sehingga port `5000` selalu mengarah ke Primary aktif.
5. **Shared Filestore**:
   - `odoo-web-1`, `odoo-web-2`, dan `odoo-cron` me-mount folder yang sama (`./volumes/odoo_shared_filestore:/var/lib/odoo`) agar attachment dan session konsisten antar node.

---

## 3. Panduan Instalasi Awal (Dari Nol)

### 3.1 Prasyarat

- Docker Engine dan Docker Compose v2+.
- Port host `18080` (Odoo Web) dan `17000` (HAProxy Stats) tidak sedang digunakan proses lain.
- Direktori `addons/` sudah berisi modul Odoo sesuai `addons_path` yang dikonfigurasi di `config/odoo-web.conf` dan `config/odoo-cron.conf`.

### 3.2 Langkah Instalasi

1. **Buat file `.env` dengan password acak lokal**

   Salin dari `.env.example` dan isi `POSTGRES_PASSWORD`, `REPLICATION_PASSWORD`, serta `REDIS_PASSWORD` dengan string acak alfanumerik (hindari karakter spesial yang perlu escaping di shell/PgBouncer). Pastikan permission file aman:

   ```bash
   cp .env.example .env
   chmod 600 .env
   # Edit .env dan ubah seluruh nilai CHANGE_ME_*
   ```

2. **Siapkan direktori volume lokal**

   Buat folder penyimpanan persisten di dalam direktori proyek dan berikan izin tulis pada `odoo_shared_filestore` karena container Odoo berjalan sebagai `uid=100(odoo)`:

   ```bash
   mkdir -p ./volumes/etcd_data ./volumes/pg_node1_data ./volumes/pg_node2_data ./volumes/redis_data ./volumes/odoo_shared_filestore
   chmod 777 ./volumes/odoo_shared_filestore
   ```

3. **Build image Odoo 18 (`odoo18-ha:18.0`)**

   Gunakan `--network=host` saat build agar resolusi DNS `apt-get` dan `pip` berjalan stabil:

   ```bash
   docker build --network=host -t odoo18-ha:18.0 .
   ```

4. **Nyalakan infrastruktur inti & buat role PostgreSQL `odoo`**

   Odoo 18 menolak berjalan menggunakan user `postgres` (*"Using the database user 'postgres' is a security risk, aborting"*). Nyalakan infrastruktur database terlebih dahulu, lalu buat role khusus `odoo` (`LOGIN CREATEDB`) pada Patroni Primary melalui `haproxy:5000`:

   ```bash
   docker compose up -d etcd pg-node-1 pg-node-2 haproxy redis
   # Tunggu hingga pg-node-1/2 dan haproxy berstatus healthy, lalu buat role odoo:
   docker compose exec pg-node-1 bash -c '
     PGPASSWORD="$PGPASSWORD_SUPERUSER" psql -h haproxy -p 5000 -U "$PGUSER_SUPERUSER" -d postgres \
       -c "CREATE ROLE odoo WITH LOGIN CREATEDB PASSWORD '\''$PGPASSWORD_SUPERUSER'\'';"
   '
   ```

   > Catatan: Role `odoo` menggunakan password yang sama dengan `POSTGRES_PASSWORD` di `.env` agar selaras dengan variabel `PASSWORD: ${POSTGRES_PASSWORD}` di `docker-compose.yml` pada `pgbouncer`, `odoo-web-*`, dan `odoo-cron`.

5. **Nyalakan seluruh layanan dan verifikasi**

   ```bash
   docker compose up -d
   docker compose ps
   ```

   Pastikan seluruh 9 container berstatus `Up` / `healthy`, lalu uji endpoint:

   ```bash
   curl -sf http://localhost:18080/web/health
   # Output yang diharapkan: {"status": "pass"}

   curl -sf "http://localhost:17000/stats;csv" | grep -E '^(odoo_http_back|odoo_ws_back|pg_primary),(odoo-web-[12]|pg-node-[12]),' | cut -d, -f1,2,18
   # Pastikan odoo-web-1 UP, odoo-web-2 UP, dan salah satu pg-node-* UP
   ```

6. **Atur Master Password Odoo & Inisialisasi database awal**

   Ganti `admin_passwd = CHANGE_ME_ODOO_MASTER_PASS` pada `config/odoo-web.conf` dan `config/odoo-cron.conf` dengan master password yang kuat (atau hash PBKDF2), lalu terapkan dengan rolling restart (`docker compose restart odoo-web-1` -> tunggu UP -> `docker compose restart odoo-web-2` -> `docker compose restart odoo-cron`). Untuk lingkungan produksi, ubah juga `list_db = False`.

   Buka `http://localhost:18080` di browser untuk membuat database Odoo pertama, atau pantau status cluster melalui `http://localhost:17000/stats`.

---

## 4. Cara Upgrade & Arsitektur Zero-Downtime

> [!IMPORTANT]
> Selalu lakukan backup database dan filestore sebelum melakukan upgrade jenis apa pun.

### 4.0 Prinsip Zero-Downtime di Docker Compose (Rujukan Resmi Docker Docs)

Menurut dokumentasi resmi Docker (**Docker Docs**):

1. **Perbedaan Compose Standalone vs Swarm (`deploy.update_config`)**:
   Atribut `deploy.update_config` (seperti `order: start-first` dan `parallelism: 1`) pada spesifikasi [Compose Deploy](https://docs.docker.com/reference/compose-file/deploy/) hanya dieksekusi oleh orkestrator Docker Swarm (`docker stack deploy`). Menjalankan `docker compose up -d` secara global pada Compose standalone akan menghentikan serta membuat ulang `odoo-web-1` dan `odoo-web-2` secara bersamaan.
2. **Healthcheck-Gated Per-Service Update (`--no-deps --wait`)**:
   Pada Docker Compose standalone, rolling update per layanan dilakukan menggunakan `docker compose up -d --no-deps --wait --wait-timeout 120 --force-recreate <service>` sesuai referensi resmi [`docker compose up`](https://docs.docker.com/reference/cli/docker/compose/up/). Flag `--no-deps` mencegah restart berantai pada dependensi (`pgbouncer`/`haproxy`), sedangkan `--wait` menahan eksekusi hingga `healthcheck` container mencapai status `healthy` ([Compose Services — `healthcheck` & `stop_grace_period`](https://docs.docker.com/reference/compose-file/services/)).
3. **Graceful Connection Draining & Fail-Fast Rollout**:
   Skrip `./scripts/zero-downtime-deploy.sh` mengintegrasikan Runtime API loopback HAProxy (`stats socket ipv4@127.0.0.1:9999 level admin expose-fd listeners`) dengan tahapan:
   - **Pre-flight Peer Check**: Memastikan node pendamping (`odoo-web-2` saat meng-update `odoo-web-1`) benar-benar berstatus `UP` di HAProxy.
   - **Connection Drain (`scur=0`)**: Mengubah target node ke `state drain` pada `odoo_http_back` dan `odoo_ws_back` sehingga HAProxy berhenti mengirim request baru sambil menunggu request HTTP aktif selesai (`scur=0`), didukung `stop_grace_period: 60s` pada Odoo.
   - **Fail-Fast Recreate**: Menjalankan `docker compose up -d --no-deps --wait`. Jika node pertama gagal mencapai `healthy`, rollout otomatis dihentikan tanpa menyentuh node kedua sehingga layanan tetap berjalan 100%.
   - **Re-enable & Verify**: Mengembalikan node ke `state ready` dan menunggu HAProxy memverifikasi `/web/health` (`UP`) sebelum beralih ke node berikutnya.
4. **Seamless Hot-Reload HAProxy (`SIGUSR2`)**:
   Sesuai referensi resmi [`docker compose kill`](https://docs.docker.com/reference/cli/docker/compose/kill/), perubahan `config/haproxy.cfg` diterapkan tanpa me-restart container melalui `docker compose kill -s USR2 haproxy` (`./scripts/zero-downtime-deploy.sh reload-haproxy`). Proses *master-worker* HAProxy memvalidasi konfigurasi, mewariskan *listener socket file descriptors* ke worker baru tanpa melepas port, dan membiarkan worker lama menyelesaikan koneksi aktif hingga batas `hard-stop-after 60s`. *(Catatan: ubah `config/haproxy.cfg` secara in-place agar inode single-file bind mount tidak berubah).*

### 4.1 Backup Wajib Sebelum Upgrade

```bash
# 1. Backup database PostgreSQL dari Patroni Primary (via HAProxy :5000)
mkdir -p ./backups
docker compose exec -T pg-node-1 bash -c \
  'PGPASSWORD="$PGPASSWORD_SUPERUSER" pg_dump -h haproxy -p 5000 -U "$PGUSER_SUPERUSER" -Fc <NAMA_DB>' \
  > ./backups/db_$(date +%Y%m%d_%H%M%S).dump

# 2. Backup filestore Odoo
tar -czf ./backups/filestore_$(date +%Y%m%d_%H%M%S).tar.gz ./volumes/odoo_shared_filestore
```

### 4.2 Upgrade Modul / Addons Odoo (Zero-Downtime Automated)

Gunakan langkah ini saat memperbarui kode di `./addons/`:

```bash
# Otomatis: stop odoo-cron -> odoo -u <MODUL> --stop-after-init -> drain & rolling recreate web-1, web-2 -> start odoo-cron
./scripts/zero-downtime-deploy.sh addons <NAMA_DB> <NAMA_MODUL_ATAU_all>
```

Jika ingin menjalankan langkah manualnya satu per satu:
1. Hentikan sementara `odoo-cron`: `docker compose stop odoo-cron`
2. Jalankan migrasi modul via container sementara:
   ```bash
   docker compose run --rm --no-deps odoo-web-1 \
     odoo -c /etc/odoo/odoo.conf -d <NAMA_DB> -u <NAMA_MODUL_ATAU_all> --stop-after-init
   ```
3. Jalankan rolling recreate dengan graceful drain:
   ```bash
   ./scripts/zero-downtime-deploy.sh rolling
   ```

### 4.3 Upgrade Dependensi Python (`requirements.txt`), `Dockerfile`, atau `odoo-web.conf`

1. Ubah `requirements.txt`, `Dockerfile`, atau `config/odoo-web.conf`.
2. Jalankan otomasi build + rolling recreate (atau tanpa `--build` jika hanya mengubah `odoo-web.conf`):
   ```bash
   # Jika mengubah Dockerfile / requirements.txt:
   ./scripts/zero-downtime-deploy.sh rolling --build

   # Jika hanya mengubah config/odoo-web.conf atau config/odoo-cron.conf:
   ./scripts/zero-downtime-deploy.sh rolling
   ```

### 4.4 Perubahan Konfigurasi `haproxy.cfg` & Upgrade Image Infrastruktur

- **Hot-Reload `config/haproxy.cfg` (Zero-Downtime)**:
  ```bash
  ./scripts/zero-downtime-deploy.sh reload-haproxy
  ```
  *(Jika editor Anda mengganti inode file saat menyimpan sehingga hash di container berbeda, skrip akan memberi tahu perintah `docker compose up -d --no-deps --force-recreate haproxy` satu kali untuk menyinkronkan inode).*

- **Upgrade Image HAProxy / PgBouncer / Redis**:
  1. Ubah tag image di `docker-compose.yml`.
  2. Tarik image baru dan recreate service terkait:
     ```bash
     docker compose pull <nama_service>
     docker compose up -d --no-deps --wait <nama_service>
     ```
  *(Catatan: recreate container `haproxy` atau `pgbouncer` tunggal menimbulkan jeda koneksi singkat selama beberapa detik).*

- **Patroni PG 17 (`pg-node-1` & `pg-node-2`) — Rolling Switchover**:
  1. Cek node mana yang menjadi **Leader** dan **Replica**:
     ```bash
     docker compose exec pg-node-1 su - postgres -c "patronictl list"
     ```
  2. Ubah tag image Spilo pada `docker-compose.yml`, lalu `docker compose pull pg-node-1 pg-node-2`.
  3. Upgrade node **Replica** terlebih dahulu (`docker compose up -d --no-deps --wait <replica_service>`), lalu tunggu hingga `patronictl list` menunjukkan `State: streaming` dengan `Lag in MB: 0`.
  4. Lakukan **switchover terkontrol** ke node yang baru di-upgrade:
     ```bash
     docker compose exec pg-node-1 su - postgres -c "patronictl switchover"
     ```
  5. Upgrade node mantan Leader (`docker compose up -d --no-deps --wait <old_leader_service>`), lalu verifikasi kedua node kembali sehat di `patronictl list`.

### 4.5 Prosedur Rollback Singkat

Jika terjadi kegagalan setelah upgrade:
1. Kembalikan kode `./addons/` (atau tag image sebelumnya di `docker-compose.yml`) dan jalankan rolling recreate.
2. Jika migrasi database sudah telanjur mengubah skema dan gagal:
   - Hentikan `odoo-web-1`, `odoo-web-2`, dan `odoo-cron`.
   - Restore file dump dengan `pg_restore` ke Patroni Primary via `haproxy:5000` dan ekstrak ulang arsip `./volumes/odoo_shared_filestore`.
   - Nyalakan kembali seluruh service Odoo.

---

## 5. Pengujian HA & Troubleshooting Umum

### 5.1 Pengujian Zero-Downtime

- **Rolling Stop App**: Jalankan `docker compose stop odoo-web-1`. Akses `http://localhost:18080` tetap dilayani oleh `odoo-web-2`. Jalankan kembali dengan `docker compose start odoo-web-1`.
- **Auto-Failover Database (< 15 detik)**: Cek node Leader via `patronictl list`, lalu hentikan node Leader (`docker compose stop <pg-node-leader>`). Pantau `http://localhost:17000/stats` pada bagian `pg_primary` hingga node standby otomatis dipromosikan menjadi **UP** sebagai Primary baru.

### 5.2 Catatan Troubleshooting

| Gejala | Penyebab | Solusi yang Diterapkan |
| :--- | :--- | :--- |
| `docker compose build` gagal resolve `security.ubuntu.com` | DNS pada jaringan bridge BuildKit terblokir | Jalankan build menggunakan `docker build --network=host -t odoo18-ha:18.0 .` |
| `etcd` berstatus `unhealthy` (`stat /bin/sh: no such file`) | Image `etcd:v3.5.17` tidak memiliki `/bin/sh` | Healthcheck di `docker-compose.yml` menggunakan format `["CMD", "/usr/local/bin/etcdctl", ...]` (bukan `CMD-SHELL`) |
| `haproxy` berstatus `unhealthy` saat start awal | `haproxy -c` timeout > 5 detik saat `odoo-web-*` belum hidup | Healthcheck di `docker-compose.yml` menggunakan `nc -z 127.0.0.1 7000 && nc -z 127.0.0.1 5000` |
| Odoo crash (`Using the database user 'postgres' is a security risk`) | Odoo 18 melarang koneksi DB dengan user `postgres` | Buat role PostgreSQL khusus `odoo` dan set `USER: ${ODOO_DB_USER:-odoo}` pada `odoo-web-*`, `odoo-cron`, dan `pgbouncer` |
| HAProxy menandai `odoo-web-*` `DOWN` (`L7STS 500`, `KeyError: 'HTTP_HOST'`) | `option httpchk GET /web/health` mengirim HTTP/1.0 tanpa header `Host` | Gunakan `option httpchk` + `http-check send meth GET uri /web/health ver HTTP/1.1 hdr Host localhost` di `config/haproxy.cfg` |
