# Ruang Kerja

Web app internal untuk absensi fleksibel, target video, dan insentif tim konten.

## Menjalankan aplikasi

Gunakan Node.js 24 atau lebih baru.

```powershell
npm install
npm run demo
```

Buka [demo owner](http://127.0.0.1:4317/?demo=owner) atau [demo karyawan](http://127.0.0.1:4317/?demo=employee). Mode demo menggunakan data contoh di `data/demo.sqlite` dan pengiriman push dinonaktifkan.

```powershell
npm start
```

Buka [setup owner](http://127.0.0.1:4318/) pada komputer server. Buat akun owner, atur hari kerja di Pengaturan, lalu buat akun karyawan. Data kerja tersimpan di `data/ruang-kerja.sqlite`. Menu Absensi dan Insentif menyediakan ekspor CSV.

## Aturan awal

- Durasi kerja sesi baru dihitung langsung dari check-in hingga check-out, dengan target awal 480 menit. Pengurangan istirahat yang sudah tercatat tetap diperhitungkan pada absensi lama. Jam kerja ditampilkan dalam WIB. Sesi yang selesai setelah tengah malam tetap mengikuti tanggal check-in.
- Kuota 20 video yang disetujui. Setiap video sah berikutnya mendapat Rp500. Tarif dan target mengikuti pengaturan saat sesi dibuat.
- Karyawan dapat mengajukan izin tidak masuk, izin pulang lebih awal, atau penyesuaian target untuk satu tanggal kerja. Setelah owner menyetujui, alasan tampil di rekap absensi dan ekspor CSV. Owner juga dapat menetapkan target langsung dengan alasan. Target harian dipakai untuk evaluasi produksi dan kuota dasar sesi dipakai untuk menghitung insentif.
- Jadwal awal Senin–Jumat. Jam pengingat check-in kosong sampai owner mengisinya. Durasi, kuota, tarif, jadwal, dan jam pengingat dapat diubah.
- Pengingat progres mengikuti setengah durasi kerja. Jika sesi masih aktif saat target durasi tercapai, server mencatat check-out otomatis pada waktu target terpenuhi dan mengirim notifikasi. Karyawan bisa mengajukan koreksi jika jam pulang aktual berbeda.
- Pemeriksaan otomatis mencakup format URL serta duplikat yang bisa dikenali. Owner tetap mengecek apakah video bisa dibuka, berasal dari akun penugasan, dan sesuai brief. Link pendek dari platform yang tidak bisa diidentifikasi perlu diperiksa saat review.
- Status Dibayar dicatat setelah pembayaran oleh owner. Aplikasi menyimpan rincian video untuk setiap catatan pembayaran.

## Penghasilan

Karyawan atau owner bisa mengatur satu hari libur Senin–Minggu dari menu **Penghasilan**. Pilihan berlaku mulai minggu yang dipilih dan berulang sampai diubah. Pada hari terjadwal, jam mulai fleksibel dengan target 8 jam kerja.

Tarif estimasi berasal dari Rp800.000 dibagi jam terjadwal pada bulan yang dipilih. Estimasi memakai absensi selesai atau hasil koreksi yang disetujui, dengan perhitungan sampai 8 jam per hari terjadwal. Menu **Insentif** mencatat bonus video dan pembayarannya.

## Vercel dan Supabase

1. Terapkan migrasi di [supabase/migrations](supabase/migrations) sesuai urutan nama file sebelum deploy. Pada proyek yang sudah memakai aplikasi, terapkan migrasi baru yang belum tercatat saja. Migrasi membuat skema privat `ruang_kerja` untuk akses dari server. Skema ini tetap di luar daftar **Exposed schemas** pada Data API.
2. Dari **Connect** di Supabase, ambil URI **Transaction pooler** dan gunakan untuk `DATABASE_URL` di pengaturan proyek Vercel. URI dan kode rahasia disimpan sebagai environment variables pada server. Lihat [panduan koneksi Supabase](https://supabase.com/docs/guides/database/connecting-to-postgres#shared-pooler-transaction-mode).
3. Siapkan environment variables produksi di bawah, lalu deploy dari cabang yang terhubung. Konfigurasi memilih preset **Other**, menjalankan `npm run build` untuk tampilan, dan mendaftarkan API sebagai fungsi Node.js.
4. Buka domain produksi dan gunakan `SETUP_TOKEN` untuk membuat akun owner pertama. Coba login karyawan, check-in, setor video, review, catat insentif, dan aktifkan pengingat di satu HP sebelum mengundang tim.

| Variabel | Penggunaan |
|---|---|
| `DATABASE_URL` | URI PostgreSQL dari Supabase, termasuk nama pengguna dan password database |
| `SETUP_TOKEN` | Kode acak rahasia satu kali untuk setup owner. Setelah akun dibuat, kode bisa dikeluarkan dari konfigurasi berikutnya. |
| `CRON_SECRET` | Kode acak lain dengan minimal 16 karakter untuk mengautentikasi pengingat terjadwal |
| `PUBLIC_ORIGIN` | Alamat HTTPS yang digunakan tim, tanpa garis miring di akhir. Opsional jika domain sudah dikenali dari environment variables sistem Vercel. |
| `VAPID_SUBJECT` | Email kontak pengelola Web Push, misalnya `mailto:admin@domain-bisnis.id` |

Produksi memakai Vercel Cron setiap menit untuk menjalankan check-out otomatis dan mengecek pengingat. Jadwal ini memerlukan paket Vercel yang mendukung interval tersebut. [Batas Vercel Cron](https://vercel.com/docs/schedules/cron-jobs/usage-and-pricing)

### Pemulihan password owner

Owner mendaftarkan alamat email dari **Akun saya → Email pemulihan**, dengan memasukkan password saat ini. Buka tautan di email dan klik **Aktifkan email**. Alamat sebelumnya tetap aktif sampai alamat baru berhasil diverifikasi. Setelah aktif, menu **Lupa password?** mengirim tautan untuk mengisi password baru. Tautan hanya berlaku 30 menit dan bisa dipakai sekali. Reset mengakhiri sesi owner yang lama. Login sehari-hari tetap memakai username.

Untuk mengaktifkan pengiriman, aktifkan Gmail API di Google Cloud dan buat klien OAuth. Otorisasi hanya scope `https://www.googleapis.com/auth/gmail.send` melalui akun Gmail pengirim dan ambil refresh token dengan akses offline. Supaya pengiriman produksi berlanjut, gunakan aplikasi OAuth internal jika tersedia, atau selesaikan persyaratan publikasi Google untuk aplikasi eksternal. Refresh token aplikasi eksternal dalam mode **Testing** dengan scope Gmail ini berlaku tujuh hari. [Panduan otorisasi Google](https://developers.google.com/identity/protocols/oauth2/web-server) · [Masa berlaku token OAuth](https://developers.google.com/identity/protocols/oauth2#expiration)

Simpan variabel berikut di pengaturan produksi Vercel atau di konfigurasi server. Simpan secret dan refresh token sebagai kredensial privat server.

| Variabel | Penggunaan |
|---|---|
| `GMAIL_CLIENT_ID` | Client ID OAuth Google Cloud |
| `GMAIL_CLIENT_SECRET` | Client secret OAuth dari klien yang sama |
| `GMAIL_REFRESH_TOKEN` | Refresh token dari akun Gmail yang memberi izin mengirim |
| `GMAIL_SENDER_EMAIL` | Alamat Gmail pengirim yang mengotorisasi aplikasi |
| `RECOVERY_EMAIL_ORIGIN` | Alamat HTTPS resmi aplikasi, tanpa garis miring di akhir. Harus cocok dengan `PUBLIC_ORIGIN` atau alamat tepercaya yang disediakan Vercel. Secara default memakai domain produksi Vercel atau `PUBLIC_ORIGIN`. |

Kode sekali pakai tetap tersedia di **Akun saya → Buat kode pemulihan**. Kode cadangan berlaku 30 hari dan diganti saat owner membuat kode baru atau mengganti password. Gunakan **Pakai kode cadangan** dari menu **Lupa password?**. Karyawan meminta reset dari menu **Karyawan** milik owner.

Jika owner terkunci tanpa kode cadangan, administrator yang sudah mempunyai akses SQL ke proyek Supabase dapat membuat kode darurat 30 menit dari SQL Editor. Salin hasilnya langsung ke formulir pemulihan. Jangan simpan kode di repo atau membagikannya.

```sql
WITH recovery AS MATERIALIZED (
  SELECT id, replace(gen_random_uuid()::text || gen_random_uuid()::text, '-', '') AS code
  FROM ruang_kerja.users
  WHERE role = 'owner'
), saved AS (
  INSERT INTO ruang_kerja.settings (key, value)
  SELECT 'owner_password_recovery', json_build_object(
    'userId', id,
    'digest', encode(sha256(convert_to(code, 'UTF8')), 'hex'),
    'expires', (extract(epoch FROM clock_timestamp()) * 1000)::bigint + 1800000
  )::text
  FROM recovery
  ON CONFLICT (key) DO UPDATE SET value = excluded.value
  RETURNING key
)
SELECT recovery.code AS kode_pemulihan FROM recovery CROSS JOIN saved;
```

Koneksi ke host database Supabase memverifikasi sertifikat dan nama host menggunakan [Supabase Root 2021 CA](https://supabase.com/docs/guides/platform/ssl-enforcement). Sertifikat publiknya disertakan bersama aplikasi.

Mode lokal dan demo masih memakai SQLite secara default. Database produksi dimulai dari skema kosong. Jika kamu sudah mengisi data kerja sungguhan di SQLite, data itu perlu diekspor dan dipindahkan sebelum memakai versi online.

## Menjalankan di server sendiri

Jalankan proses Node.js terus-menerus di server dengan disk persisten dan akses HTTPS melalui reverse proxy. Simpan cadangan database menggunakan fasilitas backup SQLite atau setelah proses dihentikan secara wajar.

| Variabel | Penggunaan |
|---|---|
| `PUBLIC_ORIGIN` | Alamat HTTPS lengkap yang dibuka tim, tanpa garis miring di akhir |
| `DATABASE_PATH` | Lokasi database pada volume yang dicadangkan |
| `PORT` | Port internal Node.js, default 4318 untuk aplikasi |
| `HOST` | Alamat bind Node.js, default `127.0.0.1` |
| `SETUP_TOKEN` | Kode rahasia untuk setup pertama melalui alamat publik jika akun owner belum ada. Bisa dihapus dari konfigurasi setelah setup. |
| `VAPID_SUBJECT` | Kontak pengelola untuk pengiriman push, misalnya `mailto:admin@domain-bisnis.id` |

Pastikan reverse proxy meneruskan akses ke proses Node.js dan `PUBLIC_ORIGIN` sama dengan alamat yang dibuka pengguna. Karyawan mengaktifkan push melalui bel → Pengaturan notifikasi di perangkat masing-masing. Notifikasi internal tetap tersedia selama server berjalan. Uji push pada perangkat tim sebelum mengandalkannya untuk pengingat harian.

## Pengujian

```powershell
npm test
npm run build
```

Tes otomatis menjalankan alur utama terhadap SQLite dan PostgreSQL lokal yang tertanam melalui PGlite. Build frontend menghasilkan aset statis di `dist/`.
