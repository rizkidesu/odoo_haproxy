# Simulasi Lokal Stage 2 — Full HA (Odoo 18 + HAProxy + PgBouncer + Patroni PG 17)

Paket mandiri untuk menguji arsitektur **Stage 2 Load Balance & Auto-Failover** di 1 komputer lokal tanpa bentrok port dengan stack utama.

## 1. Cara Menjalankan

```bash
cp .env.example .env
# Edit .env: ubah password dan (opsional) arahkan ADDONS_PATH ke folder addons/ Odoo Anda
docker compose up -d --build
```

- **Odoo Web (via HAProxy)**: `http://localhost:18080`
- **HAProxy Stats Dashboard**: `http://localhost:17000/stats`

## 2. Skenario Pengujian Zero-Downtime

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
