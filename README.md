# Odoo 18 Full HA (HAProxy + PgBouncer + Patroni PG 17 + Redis)

Stack mandiri untuk menjalankan dan menguji arsitektur **Odoo 18 High Availability (Load Balance & Auto-Failover)** di satu host menggunakan Docker Compose (`odoo18-ha`), tanpa bentrok port dengan stack Odoo standar.

> Untuk diagram arsitektur, alur failover, panduan upgrade zero-downtime, backup/rollback, dan troubleshooting lengkap, lihat [DOKUMENTASI.md](./DOKUMENTASI.md).

## 1. Ringkasan Layanan & Port

- **Odoo Web (via HAProxy)**: `http://localhost:18080`
- **HAProxy Stats Dashboard**: `http://localhost:17000/stats`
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

## 4. Skenario Pengujian Zero-Downtime

1. **Uji Load Balance**:
   Buka `http://localhost:17000/stats` dan pastikan `odoo-web-1` & `odoo-web-2` berstatus **UP** (hijau), serta `pg_primary` menandai salah satu `pg-node-*` sebagai **UP**.
2. **Uji Rolling Restart (Zero-Downtime App)**:
   ```bash
   docker compose stop odoo-web-1
   ```
   Akses `http://localhost:18080` tetap berjalan normal melalui `odoo-web-2`. Jalankan kembali dengan `docker compose start odoo-web-1`.
3. **Uji Auto-Failover Database Primary (<15 detik)**:
   ```bash
   docker compose stop pg-node-1
   ```
   Pantau `http://localhost:17000/stats` pada bagian `pg_primary`: `pg-node-2` akan otomatis dipromosikan oleh Patroni menjadi **Primary** dan melayani query Odoo kembali.

## 5. Dokumentasi Lengkap

Silakan baca [DOKUMENTASI.md](./DOKUMENTASI.md) untuk:
- Diagram Mermaid arsitektur sistem & alur auto-failover
- Penjelasan mekanisme tiap lapisan (HAProxy, PgBouncer, Patroni + etcd, Odoo Cron, Shared Filestore)
- Prosedur upgrade addons & rebuild image tanpa downtime, switchover Patroni PG 17, backup/rollback, serta troubleshooting.
