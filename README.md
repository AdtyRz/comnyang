# Comnyang 🐱

![Comnyang](src/comnyang-logo.svg)

Kucing piksel yang menemani desktop Anda. Comnyang menampilkan notifikasi, lirik lagu, pengingat minum, pengingat istirahat, dan pomodoro lewat bubble di atas kepala kucing.

Repo ini adalah versi Indonesia dari [dieg00oo/comnyang](https://github.com/dieg00oo/comnyang), dirapikan dan diuji di **CachyOS + KDE Plasma 6 Wayland (XWayland)** pada laptop Intel i3-2310M / HD Graphics 3000 / RAM 7,8 GB. Seluruh antarmuka, menu, pengingat, autostart, dan pesan aplikasi menggunakan Bahasa Indonesia.

## Fitur

- **Kucing piksel transparan** yang bisa digeser ke seluruh sisi dan pojok layar, termasuk tepi atas. Saat kucing di tepi atas, bubble otomatis pindah ke bawah agar tidak terpotong.
- **Notifikasi desktop KDE** disalin ke bubble: nama aplikasi, jenis notifikasi, dan isi pesan.
- **Suara notifikasi** yang bisa dipilih: meong (bawaan), meong nyaring, dengkuran, ketukan, tanpa suara, atau file audio sendiri (MP3/WAV/OGG/M4A, maks. 2 MB).
- **Lirik lagu** dari [LRCLIB](https://lrclib.net) mengikuti lagu yang sedang diputar lewat MPRIS.
- **Pengumuman tugas OpenCode** saat sebuah sesi CLI selesai, lewat endpoint lokal.
- **Dasbor**: jumlah ketikan, sesi fokus, sesi pomodoro, dan progres minum air.
- **Pengingat minum** dan **istirahat/stretching** dengan interval yang bisa diatur.
- **Pomodoro** 25/5 menit dengan penghitung sesi.
- **Nama dan ras kucing**, skala 50%–150%, serta jeda marah (*anger delay*).
- **Pose tidur meringkuk** dengan napas, ekor melingkar, dan iler di hidung.
- **Panel pengaturan frameless** yang selalu tampil di atas kucing.
- **Autostart** KDE melalui `~/.config/autostart/comnyang.desktop`.
- **Ringan**: satu binary Tauri, tanpa server, tanpa langganan.

## Persyaratan

### Linux (KDE Plasma 6 / Wayland)

- Sesi Wayland dengan XWayland aktif.
- WebKitGTK 4.1, GTK 3, dan Ayatana AppIndicator.
- GStreamer (untuk suara): `gst-plugins-base`, `gst-plugins-good`, `gst-plugins-bad`, `gst-libav`.
- `busctl` (systemd) untuk menangkap notifikasi dan status pemutar musik.
- Pemutar musik yang mendukung MPRIS (Spotify, VLC, Chrome/Firefox, dll.) untuk fitur lirik.

Di Arch/CachyOS:

```bash
sudo pacman -S --needed base-devel webkit2gtk-4.1 gtk3 \
  libayatana-appindicator librsvg patchelf \
  gst-plugins-base gst-plugins-good gst-plugins-bad gst-libav
```

Untuk membangun dari source: Rust stable, Node.js 20+, dan npm.

## Menjalankan

Aplikasi harus dijalankan di XWayland agar bisa memindahkan jendelanya sendiri:

```bash
GDK_BACKEND=x11 /path/ke/comnyang
```

Cara termudah setelah build:

```bash
install -Dm755 src-tauri/target/release/comnyang ~/.local/bin/comnyang
GDK_BACKEND=x11 ~/.local/bin/comnyang
```

Aktifkan **Jalankan saat login** di panel pengaturan agar autostart ditulis otomatis. File autostart sudah menyertakan `GDK_BACKEND=x11`.

### Kenapa XWayland?

Klien Wayland tidak diizinkan menentukan posisi jendelanya sendiri. Comnyang membutuhkan posisi bebas untuk duduk di pojok layar, menempel di tepi, dan menaruh bubble tepat di atas kepala kucing. Karena itu aplikasi berjalan sebagai klien X11 di XWayland.

## Build dari source

```bash
git clone https://github.com/adtyrz/comnyang.git
cd comnyang
npm install
cd src-tauri
cargo build --release
```

Binary hasil build ada di `src-tauri/target/release/comnyang`. Untuk pengembangan, gunakan `cargo build` (debug) atau `npm run tauri dev`.

## Integrasi

### Notifikasi desktop

Comnyang memantau `org.freedesktop.Notifications` lewat:

```bash
busctl --user monitor --json=short org.freedesktop.Notifications
```

Notifikasi dari aplikasi lain ditampilkan di bubble kucing. Notifikasi dari Comnyang sendiri diabaikan agar tidak berputar-putar.

### OpenCode CLI

Saat tugas OpenCode selesai, kirim notifikasi ke endpoint lokal:

```bash
curl -X POST http://127.0.0.1:39876/notify \
  -H 'Content-Type: application/json' \
  -d '{"app":"OpenCode","title":"Tugas selesai","body":"Sesi CLI sudah selesai.","type":"tugas"}'
```

Endpoint hanya mendengarkan di `127.0.0.1` dan aktif selama aplikasi berjalan.

### Lirik

Lirik diambil dari LRCLIB berdasarkan judul dan artis lagu yang sedang diputar. Data pemutar musik dibaca dari MPRIS melalui `busctl`.

## Konfigurasi

Pengaturan disimpan di:

```
~/.config/comnyang/settings.json
```

Sebagian preferensi panel (mis. file suara kustom) disimpan di `localStorage` WebView. Panel pengaturan bisa dibuka dari menu tray kucing.

## Pengembangan

Endpoint lokal untuk debugging:

| Endpoint | Fungsi |
| --- | --- |
| `GET /health` | Cek aplikasi hidup |
| `GET /settings` | Buka panel pengaturan |
| `GET /hide-settings` | Sembunyikan panel pengaturan |
| `GET /state` | Pengaturan aktif |
| `GET /geometry` | Posisi jendela dan kucing |
| `GET /place?x=&y=` | Tempatkan pusat kucing di koordinat layar |
| `POST /notify` | Kirim notifikasi uji |

## Windows dan macOS

Jalur build asal untuk macOS dan Windows tetap dipertahankan (dependensi platform dipisah dengan `cfg`). Fokus pengujian repo ini adalah Linux/KDE Plasma 6. Build Windows belum diuji secara menyeluruh; kontribusi untuk menyempurnakan jalur Windows sangat diterima.

## Kredit

- Proyek asal: [dieg00oo/comnyang](https://github.com/dieg00oo/comnyang) oleh **jun**.
- Versi Indonesia, perbaikan penempatan tepi layar, pose tidur, suara notifikasi, dan panel pengaturan: **AdtyRz**.

Proyek asal belum menyertakan berkas lisensi. Repo ini mempertahankan atribusi dan tidak menambahkan klaim lisensi baru di atas kode asal.
