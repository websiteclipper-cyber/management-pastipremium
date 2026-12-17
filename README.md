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

- Durasi 480 menit efektif dari check-in hingga check-out setelah dikurangi istirahat yang dicatat. Jam kerja ditampilkan dalam WIB. Sesi yang selesai setelah tengah malam tetap mengikuti tanggal check-in.
- Kuota 20 video yang disetujui. Setiap video sah berikutnya mendapat Rp500. Tarif dan target mengikuti pengaturan saat sesi dibuat.
- Jadwal awal Senin–Jumat. Jam pengingat check-in kosong sampai owner mengisinya. Durasi, kuota, tarif, jadwal, dan jam pengingat dapat diubah.
- Pengingat progres mengikuti setengah durasi kerja. Pengingat check-out muncul saat target durasi tercapai dan disusul pengingat koreksi jika check-out belum tercatat satu jam kemudian.
- Pemeriksaan otomatis mencakup format URL serta duplikat yang bisa dikenali. Owner tetap mengecek apakah video bisa dibuka, berasal dari akun penugasan, dan sesuai brief. Link pendek dari platform yang tidak bisa diidentifikasi perlu diperiksa saat review.
- Status Dibayar dicatat setelah pembayaran oleh owner. Aplikasi menyimpan rincian video untuk setiap catatan pembayaran.

## Akses dari perangkat tim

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
```
