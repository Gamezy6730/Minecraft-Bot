# Bot AFK Minecraft (mineflayer)

Jalankan: `npm install` lalu `node index.js` (butuh Node.js 22+). Atur semuanya di `config.json`.

## Perintah console (semua diawali `!`)

| Perintah | Fungsi |
|---|---|
| `!say (pesan)` | bicara / command lewat semua akun online (`!say1`, `!say2`, ... untuk slot tertentu) |
| `!status` | status semua slot (termasuk mode combat) |
| `!reconnect [N]` | sambung ulang semua / slot N |
| `!combat [N]` | status auto attack + attribute yang terdeteksi dari server |
| `!combat on\|off [N]` | nyalakan / matikan auto attack (tetap berlaku setelah reconnect) |
| `!origin [N]` | jadikan posisi bot sekarang sebagai titik asal |
| `!quit` | matikan semua bot |

## Auto attack (`combat` di config.json)

Aktif otomatis setelah join command selesai + `startDelay`; posisi saat itu jadi **titik asal**.
Blok `combat` di root = pengaturan semua slot. Per slot bisa ditimpa, contoh:
`"combat": { "enabled": false }` atau `"combat": { "delay": { "mode": "manual", "manual": 500 } }`.

| Opsi | Arti |
|---|---|
| `detectRange` (16) | jarak deteksi mob |
| `maxDistance` (18) | batas zona dari titik asal; bot tidak akan keluar dari sini |
| `keepDistance` (2) | jarak minimal dari mob (otomatis lebih besar untuk mob dengan jangkauan panjang) |
| `returnRadius` (1.5) | bila tidak ada mob dan lebih jauh dari ini, bot kembali ke titik asal |
| `maxSafeDrop` (2) | tinggi jatuh maksimal yang dianggap aman; lebih dari itu dianggap jurang |
| `attackRange` | `"auto"` = baca attribute server, atau isi angka |
| `lineOfSight` | tidak memukul mob yang terhalang blok |
| `autoEquip` | pakai senjata terbaik di inventory |
| `targets.include` / `exclude` | tambah / kecualikan jenis mob, contoh `["zombified_piglin"]` untuk farm emas |
| `avoid` | mob yang dijauhi, tidak dipukul (default creeper, warden, ender_dragon, wither). Hapus dari daftar ini kalau mau dilawan |
| `delay.mode` | `"auto"` = hitung dari attribute `attack_speed` pemain (termasuk modifier custom server), `"manual"` = pakai `delay.manual` (ms) |
| `delay.margin / min / max` | tambahan aman (ms), batas bawah dan batas atas delay |
| `autoEat` | makan otomatis saat lapar dan aman |
| `lowHealth.flee / resume` | HP untuk mulai menghindar tanpa melawan dan HP untuk lanjut bertarung lagi |

## Navigasi pintar (`nav.js`, baru di v1.4.0)

Bot sekarang berjalan lewat **jalur yang dihitung dari bentuk blok sebenarnya**, bukan sekadar lurus ke arah mob:

- **Auto jump**: beda tinggi 1 blok (platform, tangga, slab) dilompati otomatis; turun maksimal `maxSafeDrop` blok.
- **Pagar, tembok (cobblestone wall), iron bars, kaca tipis, gerbang**: dianggap penghalang setinggi 1,5 blok, **tidak pernah dilompati**. Bot mencari celah / jalan memutar. Bot tidak membuka pintu (pintu tertutup dianggap tembok).
- **Tidak menyangkut**: kalau posisi tidak maju, bot mencoba lompat lalu menandai sel itu buntu dan menghitung ulang jalur.
- **Mob di balik tembok** tetap terdeteksi (radius `detectRange`), tampil di `!combat` ("di balik tembok: N") dan dicatat di log. Bot tidak memukul menembus blok; ia memutar lewat jalur sampai mob terlihat dan terjangkau. Mob yang tidak punya jalur (dalam zona) diabaikan 8 detik lalu dicoba lagi.
- **Kabur dari 2 mob atau lebih**: bot memilih titik pelarian yang bisa dicapai lebih dulu daripada semua mob (memperhitungkan kecepatan tiap mob), menjauhi tembok buntu dan tetap di dalam zona. Kalau 3+ mob mengepung, bot mundur dulu sampai kerumunan terpecah (maks 6 detik), lalu melawan satu per satu.

Keterbatasan: semua ini diuji pada simulasi, belum pada server asli. Bergantung pada data bentuk blok dari mineflayer.
Kalau ada medan yang membuat bot macet, kirim isi `!combat` + log-nya. Kerumunan besar (5+ mob sekaligus) berarti bot lebih banyak
menghindar, jadi kill lebih lambat. Mob terbang atau di seberang jurang/lava tidak dikejar.
