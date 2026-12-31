# Pencadangan dan pemulihan T3 Med di Linux

**Status pengujian lokal.** Gunakan peluncur `t3-med` dari [direktori aplikasi Linux privat](LINUX.md). Paket Linux dijalankan secara terpisah dengan profil sintetis, basis data sementara dan Electron. Pemasangan sehari-hari dan keyring asli belum diuji. Bila Electron atau metadata paket rusak, gunakan peluncur tepercaya dengan `--profile "$profile" --recovery`. Jangan memakai profil pasien atau mengandalkan pencadangan otomatis untuk data klinis.

**Pisahkan dua frasa sandi.** Kunci profil mengendalikan pembukaan aplikasi dan operasi yang membaca profil. Frasa sandi cadangan melindungi arsip. Verifikasi dan pemulihan arsip menggunakan frasa sandi arsip dan tetap dapat dipilih bila penanda profil lama rusak.

**Simpan frasa sandi arsip di tempat terpisah.** Tanpa frasa sandi, cadangan tidak dapat dipulihkan. Uji pemulihan dengan data sintetis sebelum mengandalkan suatu media cadangan. Gunakan media terenkripsi yang disetujui untuk data klinis dan simpan satu salinan di luar komputer utama.

## Buat dan periksa cadangan

1. Pilih **Quit** di T3 Med. Jika aplikasi tetap berjalan di latar belakang, hentikan juga proses itu. Menutup jendela saja bisa membuat layanan tetap aktif. Untuk sesi `--background`, jalankan `t3-med --quit` dengan jalur profil yang sesuai lalu tunggu peluncur awal selesai. Jika pengawas terhenti paksa, mulai ulang Linux sebelum membuka kembali profil. Jangan hapus penanda sesi.
2. Jalankan `t3-med --recovery`. Untuk profil lain, gunakan `t3-med --profile "$profile" --recovery` dengan jalur absolut.
3. Pilih **Back up now** dan folder khusus di luar profil. Hindari folder sinkronisasi dan tautan simbolis. Masukkan frasa sandi unik minimal 12 karakter dua kali. Pilih **Back up now**.
4. Tunggu **Backup verified and saved**. T3 Med membaca ulang berkas terenkripsi, memeriksa kedua basis data serta jumlah, urutan dan sidik SHA-256 halaman dokumen asli sebelum menerbitkan berkas `.t3med`.
5. Sesudah menyalin arsip ke media lain, pilih **Verify a backup** untuk memeriksa salinan tersebut dengan frasa sandi yang disimpan.

Secara bawaan semua cadangan manual disimpan. Pengurangan salinan menghapus arsip lama secara permanen dan memerlukan persetujuan terpisah. **Limit older copies in this folder** membatasi jumlah cadangan manual dari lokasi profil yang sama. Hanya berkas dengan pola nama milik seri tersebut yang dipangkas setelah cadangan terbaru lolos pemeriksaan. Simpan arsip jangka panjang di folder terpisah.

## Pulihkan ke profil baru

1. Pilih **Restore a backup**, buka berkas `.t3med`, lalu tentukan nama folder baru di luar profil asal. Orang lain tidak boleh memiliki akses tulis ke folder induk. T3 Med menolak folder tujuan yang sudah ada, termasuk folder kosong.
2. Masukkan frasa sandi dan pilih **Restore a backup**. Tunggu **Restored into a new profile**. Profil lama tetap utuh.
3. Kunci profil lama tidak ikut dipulihkan. Gunakan jalur absolut folder baru untuk `new_profile`. Untuk uji profil berkunci yang sudah disetujui, jalankan `t3-med --profile "$new_profile" --set-lock` sebelum membuka hasilnya dengan `t3-med --profile "$new_profile"`.
4. Periksa identitas pasien, chat, lampiran, hasil terbaru, revisi, dokumen asli, dan templat. Pertahankan profil lama dan cadangan sampai pemeriksaan selesai. Biarkan penyedia AI, tautan peramban dan akses dari luar tetap nonaktif.
5. Jika hasilnya tidak sesuai, tutup aplikasi. Buka kembali profil asal atau pulihkan cadangan lain ke folder baru lainnya. Pemulihan tidak menggabungkan perubahan yang dibuat di dua profil.

## Cadangan otomatis saat keluar

Pengaktifan, perubahan keyring dan retensi otomatis memerlukan persetujuan terpisah. Setelah disetujui, pilih **Enable backup on exit**, folder, frasa sandi dan jumlah salinan. Bawaan tujuh salinan. T3 Med menyimpan frasa sandi di [keyring desktop melalui Secret Service](https://manpages.debian.org/testing/libsecret-tools/secret-tool.1.en.html). Akun yang dapat membuka keyring juga dapat memperoleh frasa sandi ini. Mode manual adalah bawaan dan tersedia tanpa keyring. Jika pencadangan otomatis gagal, periksa `t3-med --recovery status` lalu buat cadangan terenkripsi secara manual. Peluncur tidak menyimpan frasa sandi dalam berkas atau beralih ke cadangan tanpa enkripsi.

Cadangan otomatis hanya dibuat setelah aplikasi dan layanan benar-benar keluar lewat peluncur. Tidak ada penjadwalan. Komputer yang mati mendadak atau aplikasi yang berhenti paksa dapat melewatkan cadangan. Jika keyring terkunci atau media dilepas, sambungkan kembali, buka keyring, lalu buat cadangan manual. Periksa tanggal berkas terbaru secara berkala.

**Disable backup on exit** mematikan fitur dan meminta keyring menghapus frasa sandi. Jika keyring terkunci, buka lalu ulangi langkah ini. Matikan dan aktifkan kembali untuk mengubah lokasi, jumlah salinan, atau frasa sandi. Cadangan terdahulu tetap memerlukan frasa sandi lama. Retensi otomatis terpisah dari retensi manual.

## Ekspor untuk dibaca

Fitur ini memerlukan persetujuan terpisah. **Export readable records** membuat data **tanpa enkripsi**. Pilih folder baru di volume privat terenkripsi dan centang konfirmasi. Ekspor berisi `manifest.json` dengan jumlah baris dan nama kolom, `clinical/` untuk tabel klinis, `chat/` untuk percakapan, `settings/` untuk preferensi yang dapat dipindahkan, serta `attachments/` bila tersedia. Setiap baris berkas `.jsonl` adalah satu objek JSON. Kolom biner menjadi objek dengan properti `base64`. Gunakan arsip `.t3med` untuk pemulihan aplikasi.

## Batas dan penanganan masalah

- Arsip mencakup basis data klinis beserta revisi, templat dan dokumen asli yang disimpan di dalamnya, riwayat chat, lampiran yang dikelola aplikasi, serta preferensi tampilan, model dan pintasan yang dipilih. Referensi ke berkas eksternal tidak menyalin berkas tersebut. Salin dokumen eksternal yang diperlukan melalui prosedur penyimpanan klinik.
- Profil baru memiliki ruang kerja kosong. Kredensial, sesi login, izin perangkat, tautan pemasangan, akses jarak jauh, skrip proyek, tugas otomatis, log, cache, profil peramban, dan konfigurasi penyedia yang dapat memuat rahasia tidak dipindahkan. Rahasia yang pernah diketik ke dalam chat atau dimasukkan ke dokumen tetap menjadi bagian dari isi tersebut.
- **Incorrect passphrase or damaged backup** berarti pemeriksaan autentikasi gagal. Periksa tata letak papan ketik dan frasa sandi. Coba salinan lain. Jangan menghapus sumber.
- Jika proses terhenti, periksa ruang kosong di profil, media cadangan, dan folder induk tujuan. Sediakan ruang untuk beberapa salinan sementara. Jangan membuka folder sementara `.t3med-*` sebagai profil. Setelah proses berhenti paksa, folder sementara privat dapat tertinggal dan dapat memuat data terbaca. Lindungi folder tersebut seperti profil asli.
- Profil dan hasil pemulihan memerlukan penyimpanan lokal yang dilindungi. Enkripsi arsip tidak mengenkripsi basis data yang sedang digunakan. Batasi direktori profil ke pemiliknya dengan mode Linux `0700`. Pemulihan memerlukan sistem berkas Linux yang mendukung penggantian nama atomik tanpa menimpa.
- Format versi 1 memakai [Argon2id](https://cryptography.io/en/latest/hazmat/primitives/key-derivation-functions/) dengan salt acak, memori 64 MiB, tiga iterasi dan empat jalur, lalu [AES-256-GCM](https://cryptography.io/en/latest/hazmat/primitives/symmetric-encryption/) dengan nonce acak 96 bit dan tag 128 bit. Isi baru diproses sesudah autentikasi berhasil. Salinan SQLite memakai [SQLite Backup API](https://docs.python.org/3/library/sqlite3.html#sqlite3.Connection.backup) agar perubahan yang sudah dikomit dalam WAL ikut tersimpan.

## Terminal

Gunakan peluncur dari paket Linux. Ganti variabel di bawah dengan jalur absolut. Perintah interaktif meminta frasa sandi tanpa menampilkannya.

```bash
t3-med --profile "$profile" --recovery backup "$folder"
t3-med --profile "$profile" --recovery verify "$archive"
t3-med --profile "$profile" --recovery restore "$archive" "$new_profile"
t3-med --profile "$profile" --recovery status
```

Alat terpasang dapat dijalankan tanpa server dan tanpa jaringan. Alat ini membutuhkan Python 3.12 atau lebih baru, SQLite dengan FTS5, dan `python-cryptography` dengan dukungan Argon2id. Jendela pemulihan memakai GTK 4.10 atau lebih baru dan `python-gobject`. Fitur otomatis memerlukan `/usr/bin/secret-tool` serta keyring yang berfungsi.
