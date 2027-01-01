# T3 Med · Panduan uji privat v0.1.18

**Gunakan data sintetis saja.** Paket uji Linux memakai profil terpisah dari pemasangan sehari-hari. Aplikasi hanya dapat diakses secara lokal. Jangan gunakan untuk pelayanan pasien.

## Instalasi Linux dengan pembaruan otomatis

Untuk [installer Linux x64](LINUX.md#managed-per-user-installation), buka **T3 Med** dari menu aplikasi. Saat Anda keluar sepenuhnya, peluncur memeriksa rilis Linux bertanda tangan di GitHub. Jika ada versi baru, peluncur memverifikasi cadangan terenkripsi sebelum memilih versi itu untuk sesi berikutnya. Bila Secret Service terkunci, pembaruan ditunda. Gunakan sandi tersendiri untuk cadangan manual yang bisa dipulihkan di komputer lain.

Perintah berikut menampilkan versi terpasang dan memeriksa rilis tanpa memasangnya.

```bash
~/.local/share/t3-med-linux/t3-med --check
```

## Mulai dan akhiri sesi uji terisolasi

Gunakan peluncur `t3-med` dari paket uji yang sudah diverifikasi. Contoh di bawah memakai terminal Linux dalam lingkungan uji. Variabel `release` dan `profile` harus menunjuk ke jalur absolut paket dan profil sintetis yang disetujui. Jangan gunakan jalur profil kerja sehari-hari.

```bash
"$release/t3-med" --verify
"$release/t3-med" --version
"$release/t3-med" --profile "$profile"
```

- Untuk uji pertama pada folder profil **baru yang belum ada**, jalankan perintah terakhir dengan tambahan `--init`. Tutup perintah itu sebelum membuka aplikasi.
- Jika pengujian kunci disetujui, gunakan `--set-lock` dari terminal privat untuk profil sintetis tersebut. Masukkan frasa sandi unik minimal 12 karakter dua kali. Pisahkan dari frasa sandi cadangan. Penggantian kunci meminta frasa lama. Jangan menuliskan rahasia di argumen, catatan, atau percakapan.
- Profil berkunci hanya berjalan di latar depan. Setelah 15 menit tanpa masukan di aplikasi, sesi ditutup. Buka kembali lewat peluncur dan masukkan frasa sandi. Simpan pekerjaan sebelum pergi. Gunakan juga kunci layar sistem. Tidak semua desktop Linux mengirim sinyal kunci yang sama.
- Gunakan **Quit** dan tunggu layanan berhenti. Mode latar belakang khusus profil uji tanpa kunci dapat tetap berjalan setelah jendela ditutup. Peluncur dengan profil yang sama menerima `--show` atau `--quit` untuk sesi tersebut.
- Jika aplikasi menolak sesi kedua atau melaporkan sesi sebelumnya terputus, periksa sesi yang sedang berjalan. Ikuti petunjuk peluncur. Jangan menghapus berkas penanda untuk memaksa masuk.

## Pastikan identitas sebelum mencatat

1. Buka **Patients**. Cari nama atau URN dan periksa identitas pada halaman pasien. URN adalah nomor unik rekam pasien di aplikasi. Kemiripan nama atau nomor hanya menghasilkan kandidat.
2. Untuk percakapan, pilih **Link patient**. Periksa nama, URN, serta dokumen sumber. Gunakan **Confirm link** hanya setelah cocok. Saat membuat identitas baru, periksa kandidat duplikat sebelum konfirmasi.
3. Jika identitas belum pasti, pilih **Keep unassigned**. Untuk dokumen, gunakan **Leave in Inbox**. Di **Inbox**, gabungkan pencarian judul, tanggal atau isi dengan kategori dan filter **Has drafts** atau **No drafts**.
4. Ketika identitas sudah jelas, tinjau pasien tujuan dan pilih **Confirm assignment**. Perhatikan apakah konfirmasi juga menautkan percakapan sumber. Hasil draf tetap perlu verifikasi.
5. Bila salah taut, **Unlink patient** lalu **Confirm unlink** mengakhiri akses percakapan tersebut. Catatan yang sudah tersimpan tetap pada pasien semula. Buka percakapan baru untuk pasien lain. Periksa catatan yang keliru secara terpisah melalui **Move to Inbox** lalu tinjau ulang sebelum menugaskannya.

Jika aplikasi melaporkan perubahan sejak halaman dibuka, muat ulang dan periksa ulang pasien, sumber, dan isi terkini. Hindari mengulang klik lama.

## Masukkan laporan dan periksa sumber

1. Pilih **Import report**. Gunakan PDF, gambar, teks tempel atau tangkapan layar sintetis. Periksa urutan halaman sebelum memilih **Inspect report**.
2. Beri judul dan tanggal sesuai sumber. **Lab** untuk hasil laboratorium, **Radio** untuk laporan pencitraan, **Others** untuk dokumen lain. Periksa kembali teks hasil ekstraksi dan peringatan OCR. Koreksi kesalahan baca secara manual.
3. Pilih hanya baris yang ingin disimpan. Periksa tes, angka atau teks, satuan, tanggal pengambilan, rentang rujukan dan penanda dari sumber. Dua pengambilan dengan hasil identik memerlukan **Draw reference** yang berbeda, misalnya kode spesimen atau jam yang tertulis pada laporan. Jangan mengarang urutan.
4. Pilih pasien atau Inbox, centang konfirmasi, lalu **Save report**. Jika laporan sudah ada, buka sumber lama. **Reprocess report** dan **Add drafts** hanya untuk hasil baru yang sudah ditinjau. Gunakan koreksi untuk angka yang salah.
5. Di **Needs you**, periksa kembali setiap draf terhadap dokumen asli. Pilih baris yang benar sebelum verifikasi. Tanda pertanyaan selesai hanya setelah persoalannya benar-benar ditinjau.

## Tinjau hasil dan rencana

| Tujuan                 | Langkah                                                                                                                                                                                                                                            |
| ---------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Menelusuri hasil       | Buka pasien, pilih **Investigations** lalu **Lab**. **All Labs** memuat hasil dengan tanggal terbaru di kiri. Pilih sel untuk melihat satuan asli, rentang rujukan, sumber, dan koreksi.                                                           |
| Memeriksa penanda      | **Abnormal Results** menyaring penanda tinggi atau rendah dari laporan. **Flag not reported** berarti sumber tidak mencantumkan penanda. Status normal tidak boleh diasumsikan.                                                                    |
| Mengatur tampilan      | **Edit presets** mengubah pilihan dan urutan tes pada tampilan. Perubahan preset tidak mengubah hasil. Periksa kembali **All Labs** bila satu tes tidak terlihat.                                                                                  |
| Mengoreksi hasil       | Tinjau sumber, lakukan koreksi dan verifikasi ulang hasil yang kembali menjadi draf. Gunakan **Undo** atau daftar hasil yang dibuang bila sesuai. Jika versi berubah, periksa keadaan terbaru dahulu.                                              |
| Memeriksa perubahan    | Grafik memakai hasil numerik terverifikasi dan perbandingan yang dapat dipertanggungjawabkan oleh data. Beberapa pengambilan pada satu tanggal tidak membuktikan urutan. Ringkasan memasangkan hasil pada tanggal berbeda dengan satuan yang sama. |
| Mengatur tindak lanjut | Periksa **Timeline** untuk urutan catatan dan koreksi, **Care plan** untuk rencana, **Upcoming** untuk jadwal, serta **Needs you** untuk tinjauan yang belum selesai. Tanggal klinis mengikuti hari setempat.                                      |

Untuk riwayat panjang, gunakan panah di samping **tests** dan **collection dates** secara terpisah. Satu halaman memuat sampai 20 jenis pemeriksaan dan 20 tanggal. Semua hasil pada tanggal yang sama tetap bersama. Grafik, hasil sebelumnya dan perubahan dari nilai awal memakai seluruh riwayat yang memenuhi syarat. Pada layar sempit, periksa label pengambilan di ringkasan dan di tiap hasil. Jika ada lebih dari empat pengambilan terverifikasi pada tanggal terbaru, ringkasan menampilkan jumlahnya. Buka tanggal tersebut untuk memeriksa label masing-masing.

## Siapkan diskusi dengan aman

**Discuss case** membuka pilihan fakta terverifikasi. Pilih hanya bagian yang diperlukan dan gunakan **Prepare draft**. Baca ulang identitas, tanggal, satuan, sumber, serta tujuan pertanyaan. Draf belum dikirim. Batalkan jika ada keraguan. **Edit and retry** menyiapkan pertanyaan baru dalam percakapan yang sama. **Send as new message** mempertahankan riwayat lama dan tidak melampirkan kembali berkas lama secara otomatis.

Dalam paket privat ini penyedia AI langsung dibatasi. Uji percakapan memakai penyedia tiruan. Jangan memasukkan data pasien, menghubungkan penyedia, mengunggah lampiran atau menyimpulkan bahwa suatu respons telah ditinjau secara klinis.

## Cadangkan sebelum berganti versi

Keluar sepenuhnya. Ikuti [panduan pemulihan](RECOVERY.md) untuk membuat cadangan terenkripsi manual, memverifikasinya, lalu mencoba pemulihan ke folder baru. Periksa kembali pasien sintetis, sumber, urutan halaman, revisi dan rencana. Kunci profil lama tidak dipindahkan. Enkripsi cadangan tidak melindungi basis data aktif.

**Batas pengujian** — PIN Cloudflare belum diverifikasi dari jaringan lain. Tetap gunakan komputer lokal. Jangan mengaktifkan tunnel, tautan pemasangan, akses LAN, autostart, penghapusan cadangan lama atau ekspor terbaca tanpa persetujuan khusus. Pelaksana teknis dapat melihat [rincian paket](LINUX.md) dan [catatan privasi](PRIVACY-REVIEW.md).
