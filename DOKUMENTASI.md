# Dokumentasi Teknis: Produksi 1-Server HA Ringan (6 Container Odoo 18 + HAProxy + PgBouncer + PG 17)

Dokumentasi ini menjelaskan arsitektur, alur koneksi, instalasi awal, serta operasional **Zero-Downtime Upgrade** untuk deployment **1 Server Produksi Rumah Sakit (SIMRS Odoo 18)** pada branch `single-server-ha`.

---

## 1. Ringkasan Arsitektur (6 Layanan)

Stack berjalan di jaringan bridge terisolasi `odoo_ha_net` dengan **6 container inti** (tanpa overhead replikasi ganda Patroni/etcd/Redis pada mesin tunggal):

| Service | Image | Port (Host / Internal) | Peran Utama | Volume Lokal |
| :--- | :--- | :--- | :--- | :--- |
| `haproxy` | `haproxy:3.0-alpine` | `18080:80`, `17000:7000` | Load balancer HTTP/WebSocket, graceful connection drain, & NOC dashboard 1 layar | `./config/haproxy.cfg`, `./config/stats` (RO) |
| `odoo-web-1` | `odoo18-ha:18.0` | `8069`, `8072` (internal) | Worker web Odoo #1 (`max_cron_threads = 0`) | `./volumes/odoo_shared_filestore` |
| `odoo-web-2` | `odoo18-ha:18.0` | `8069`, `8072` (internal) | Worker web Odoo #2 (`max_cron_threads = 0`) | `./volumes/odoo_shared_filestore` |
| `odoo-cron` | `odoo18-ha:18.0` | internal (`http_enable = False`) | Dedicated cron runner (bridging SatuSehat, BPJS, job terjadwal) | `./volumes/odoo_shared_filestore` |
| `pgbouncer` | `edoburu/pgbouncer:v1.23.1-p0` | `5432` (internal) | Connection pooler (`session` mode, `MAX_CLIENT_CONN=300`, `DEFAULT_POOL_SIZE=30`) | - |
| `postgres` | `postgres:17-alpine` | `5432` (internal) | Database utama PostgreSQL 17 (`shared_buffers=384MB`, `pg_stat_statements`) | `./volumes/pg_data`, `./config/pg-init` (RO) |

---

## 2. Diagram Arsitektur

```mermaid
flowchart TB
    Client["Browser / User RS"] -->|"HTTP & WebSocket (:18080)"| HAProxy["HAProxy (:80 / :7000 NOC Dashboard)"]
    Client -.->|"Monitoring (:17000/stats)"| HAProxy

    HAProxy -->|"leastconn :8069 & :8072 (/web/health)"| Web1["odoo-web-1 (workers=2, cron=0)"]
    HAProxy -->|"leastconn :8069 & :8072 (/web/health)"| Web2["odoo-web-2 (workers=2, cron=0)"]

    Web1 -->|"filestore & session"| Filestore[("./volumes/odoo_shared_filestore")]
    Web2 -->|"filestore & session"| Filestore
    Cron["odoo-cron (cron=2, http=False)"] -->|"filestore"| Filestore

    Web1 -->|"SQL :5432"| PgBouncer["PgBouncer (:5432, session pool)"]
    Web2 -->|"SQL :5432"| PgBouncer
    PgBouncer -->|"SQL langsung :5432"| PG["postgres (PostgreSQL 17 Alpine)"]
    Cron -->|"SQL langsung :5432 (bypass pooler)"| PG
    HAProxy -.->|"TCP Check :5432 (db_infra)"| PG
    HAProxy -.->|"TCP Check :5432 (db_infra)"| PgBouncer
```

### Keunggulan Komposisi 6 Container di 1 Server Produksi
1. **Zero-Downtime Upgrade & Anti-OOM di Layer Aplikasi**: Dua node `odoo-web-1` dan `odoo-web-2` memastikan layanan poli, IGD, farmasi, dan kasir tetap berjalan penuh saat salah satu container di-upgrade atau restart akibat cetak dokumen PDF besar (`libreoffice`/`weasyprint`).
2. **I/O Disk Database 2x Lebih Cepat & Hemat >1,3 GB RAM**: Menghilangkan replikasi WAL ganda (`pg-node-2` + `etcd`) pada hardisk/SSD fisik yang sama, sekaligus menghapus `redis` yang tidak digunakan.
3. **Isolasi Beban Bridging**: `odoo-cron` terhubung langsung ke `postgres:5432` sehingga sinkronisasi SatuSehat/BPJS berdurasi panjang tidak memakan slot `pgbouncer` milik user web.
4. **Kesiapan Skala RS Besar**: Saat spesifikasi RAM/CPU server dinaikkan, cukup tingkatkan `workers` di `config/odoo-web.conf` serta `shared_buffers` di `docker-compose.yml`; `pgbouncer` sudah menjaga batas koneksi ke PostgreSQL tetap aman.

---

## 3. Mekanisme Zero-Downtime (Rujukan Resmi Docker Docs)

Berdasarkan dokumentasi resmi Docker (**Docker Docs**):
1. **Compose Standalone vs Swarm**: Atribut `deploy.update_config` (`order: start-first`) pada spesifikasi [Compose Deploy](https://docs.docker.com/reference/compose-file/deploy/) hanya dijalankan oleh Docker Swarm. Pada Docker Compose standalone, pembaruan tanpa jeda dilakukan per layanan menggunakan `docker compose up -d --no-deps --wait --wait-timeout 120 --force-recreate <service>` sesuai referensi [`docker compose up`](https://docs.docker.com/reference/cli/docker/compose/up/) dan [Compose Services](https://docs.docker.com/reference/compose-file/services/).
2. **Graceful Connection Draining (`scur=0`)**: Skrip `./scripts/zero-downtime-deploy.sh` memeriksa bahwa node pendamping berstatus `UP`, menandai target node ke `state drain` melalui HAProxy Runtime Socket (`127.0.0.1:9999`), menunggu sesi HTTP aktif selesai (`scur=0`), lalu menjalankan recreate dengan *fail-fast* sebelum beralih ke node kedua.
3. **Seamless Hot-Reload HAProxy (`SIGUSR2`)**: Sesuai referensi [`docker compose kill`](https://docs.docker.com/reference/cli/docker/compose/kill/), perintah `docker compose kill -s USR2 haproxy` memuat ulang konfigurasi dan aset dashboard `/stats` tanpa memutus soket koneksi aktif (`expose-fd listeners`).

---

## 4. Perintah Operasional Harian

```bash
# 1. Cek kesehatan 6 container & sesi aktif HAProxy
./scripts/zero-downtime-deploy.sh status

# 2. Rolling deploy setelah update kode Python atau odoo-*.conf
./scripts/zero-downtime-deploy.sh rolling

# 3. Rebuild image + rolling deploy setelah update Dockerfile / requirements.txt
./scripts/zero-downtime-deploy.sh rolling --build

# 4. Upgrade modul Odoo (-u) tanpa downtime web
./scripts/zero-downtime-deploy.sh addons <NAMA_DB> <NAMA_MODUL>

# 5. Hot-reload konfigurasi HAProxy / dashboard stats
./scripts/zero-downtime-deploy.sh reload-haproxy
```

---

## 5. Kapan Menggunakan Branch `main` (Multi-Server Patroni)?

Jika di masa depan rumah sakit menyediakan **minimal 2 server fisik/VM terpisah** untuk proteksi kerusakan perangkat keras (auto-failover database `<15 detik` saat Server Utama mati fisik), gunakan arsitektur Patroni + etcd pada branch `main` dengan menempatkan `pg-node-1` di Server 1 dan `pg-node-2` di Server 2.
