# n8n AI Router

Memakai langganan ChatGPT/Codex Anda sebagai API OpenAI di n8n, atau di aplikasi lain yang mendukungnya.

- **API OpenAI biasa**: Chat Completions dan Responses. Cukup ganti Base URL dan API key.
- **Token per aplikasi**: dibuat, dipantau, dan dicabut satu per satu lewat dashboard.
- **Siap untuk AI Agent**: streaming, tool calling, gambar, file, dan JSON schema.
- **Nol dependensi**: hanya Node.js. Jalan di Docker, k3s, atau systemd.

Situs: <https://xfrends.github.io/n8n-ai-router/> ([English](https://xfrends.github.io/n8n-ai-router/en/))

![Dashboard token n8n AI Router](docs/screenshots/tokens.webp)

Router ini memakai jalur resmi [Sign in with ChatGPT](https://developers.openai.com/siwc/token-sharing-open-source) untuk aplikasi open source dan lokal. Login-nya terpisah dari Codex CLI, jadi `~/.codex` tidak disentuh.

## Deploy di VPS

Pasang router di VPS yang sama dengan n8n. Pilih sesuai cara n8n Anda berjalan:

- n8n di Docker: ikuti [cara A](#a-n8n-di-docker).
- n8n dipasang lewat npm: ikuti [cara B](#b-n8n-tanpa-docker).
- n8n di Kubernetes atau k3s: ikuti [cara C](#c-n8n-di-kubernetes-atau-k3s).

### A. n8n di Docker

Butuh Docker Compose v2 (`docker compose version`). Image-nya sudah jadi di GHCR, jadi tidak perlu clone repo atau build. Untuk VPS ARM, baca dulu [Image di GHCR](#image-di-ghcr).

**1. Masuk ke VPS dan ambil `compose.yaml`**

```bash
ssh user@ip-vps
mkdir -p n8n-ai-router && cd n8n-ai-router
curl -fsSLO https://raw.githubusercontent.com/xfrends/n8n-ai-router/main/compose.yaml
```

**2. Cari jaringan Docker n8n**

```bash
docker ps --format '{{.Names}}\t{{.Image}}'
docker inspect NAMA_CONTAINER_N8N --format '{{range $k, $v := .NetworkSettings.Networks}}{{$k}} {{end}}'
```

Simpan nama jaringan yang muncul, misalnya `n8n_default`:

```bash
echo "N8N_NETWORK=n8n_default" > .env
```

Kalau yang muncul hanya `bridge`, buat jaringan baru, karena `bridge` tidak mengenali nama container:

```bash
docker network create n8n-ai
docker network connect n8n-ai NAMA_CONTAINER_N8N
echo "N8N_NETWORK=n8n-ai" > .env
```

Sambungan ini hilang kalau container n8n dibuat ulang. Tambahkan juga `n8n-ai` ke konfigurasi n8n supaya permanen.

**3. Login ChatGPT**

```bash
docker compose pull
docker compose run --rm n8n-ai-router login --paste
```

1. Buka alamat yang muncul di browser laptop, lalu setujui.
2. Browser akan menampilkan halaman `127.0.0.1` yang gagal dibuka. Itu memang seharusnya.
3. Salin alamat lengkap halaman itu, tempel di terminal VPS, lalu tekan Enter. Jangan bagikan alamat ini ke siapa pun.

Pastikan langganan Anda bisa dipakai. Hasilnya harus berisi `router works`:

```bash
docker compose run --rm n8n-ai-router test
```

**4. Jalankan dan ambil API key**

```bash
docker compose up -d
docker compose exec n8n-ai-router node bin/n8n-ai-router.js key
```

**5. Pastikan n8n bisa menjangkaunya**

```bash
docker exec NAMA_CONTAINER_N8N node -e "fetch('http://n8n-ai-router:4100/health').then(r => r.text()).then(console.log)"
```

Hasilnya harus `{"status":"ok"}`. Lanjut ke [Sambungkan ke n8n](#sambungkan-ke-n8n) dengan Base URL `http://n8n-ai-router:4100/v1`.

### B. n8n tanpa Docker

Butuh Git dan Node.js 22.13 atau lebih baru (`node --version`). Jalankan sebagai user biasa, bukan root.

**1. Ambil kodenya, login, dan uji**

```bash
cd ~
git clone https://github.com/xfrends/n8n-ai-router.git
cd n8n-ai-router
node bin/n8n-ai-router.js login --paste   # langkahnya sama dengan cara A nomor 3
node bin/n8n-ai-router.js test            # harus berisi "router works"
```

**2. Jalankan otomatis dengan systemd**

```bash
mkdir -p ~/.config/systemd/user
cat > ~/.config/systemd/user/n8n-ai-router.service <<EOF
[Unit]
Description=n8n AI Router

[Service]
ExecStart=$(command -v node) %h/n8n-ai-router/bin/n8n-ai-router.js serve
Restart=on-failure

[Install]
WantedBy=default.target
EOF
systemctl --user daemon-reload
systemctl --user enable --now n8n-ai-router
sudo loginctl enable-linger "$USER"       # tetap berjalan setelah Anda keluar dari SSH
```

**3. Periksa dan ambil API key**

```bash
curl http://127.0.0.1:4100/health         # {"status":"ok"}
node bin/n8n-ai-router.js key
```

Lanjut ke [Sambungkan ke n8n](#sambungkan-ke-n8n) dengan Base URL `http://127.0.0.1:4100/v1`.

### C. n8n di Kubernetes atau k3s

Manifest-nya memakai namespace `apps`. Kalau n8n Anda ada di namespace lain, ganti dulu di file-nya.

```bash
kubectl apply -f https://raw.githubusercontent.com/xfrends/n8n-ai-router/main/k8s/n8n-ai-router.yaml
kubectl -n apps rollout status deploy/n8n-ai-router
kubectl -n apps exec -it deploy/n8n-ai-router -- node bin/n8n-ai-router.js login --paste   # langkahnya sama dengan cara A nomor 3
kubectl -n apps exec deploy/n8n-ai-router -- node bin/n8n-ai-router.js test                # harus berisi "router works"
kubectl -n apps exec deploy/n8n-ai-router -- node bin/n8n-ai-router.js key
```

Base URL di n8n: `http://n8n-ai-router.apps.svc.cluster.local:4100/v1`.

- Jangan menambah replika. Refresh token hanya berlaku sekali pakai, jadi harus dipegang satu pod.
- Sesi login dan API key tersimpan di PVC `n8n-ai-router-data`. Menghapus PVC itu berarti login ulang dan API key baru.
- Untuk memperbarui: `kubectl -n apps rollout restart deploy/n8n-ai-router`.

## Sambungkan ke n8n

1. Buka **Credentials → Create credential → OpenAI**.
2. Isi **API Key** dengan hasil perintah `key` (`sk-router-…`).
3. Isi **Base URL** sesuai cara pemasangan:
   - Docker: `http://n8n-ai-router:4100/v1`
   - Tanpa Docker: `http://127.0.0.1:4100/v1`
   - Kubernetes: `http://n8n-ai-router.apps.svc.cluster.local:4100/v1`
4. Simpan. n8n langsung menguji sambungannya.
5. Di AI Agent, tambahkan **OpenAI Chat Model**, pilih credential tadi, lalu pilih model dari daftar. Opsi *Use Responses API* boleh menyala atau mati.

## Dashboard dan token

Dashboard ada di alamat router tanpa `/v1`. Di sana Anda bisa membuat token terpisah untuk tiap aplikasi, melihat kapan terakhir dipakai, dan mencabutnya satu per satu.

Port-nya sengaja tidak dibuka ke internet. Cara membukanya dari laptop:

- **Docker**: buka port-nya di VPS untuk `127.0.0.1` saja dengan `compose.override.yaml` di folder yang sama, lalu jalankan `docker compose up -d`:

  ```yaml
  services:
    n8n-ai-router:
      ports:
        - "127.0.0.1:4100:4100"
  ```

  Dari laptop, jalankan `ssh -L 4100:127.0.0.1:4100 user@ip-vps`. Kalau `.env` berisi `COMPOSE_FILE`, tambahkan `:compose.override.yaml` di akhir nilainya.
- **Tanpa Docker**: jalankan perintah `ssh -L` yang sama.
- **Kubernetes**: `kubectl -n apps port-forward svc/n8n-ai-router 4100`.

Setelah itu buka `http://localhost:4100`.

1. Pada kunjungan pertama, buat akun dengan email dan password. Setelah itu pendaftaran ditutup dan dashboard selalu meminta login. Daftarlah segera setelah memasang, karena siapa pun yang membuka lebih dulu bisa mendaftar.
2. Buat token, lalu salin. Token baru hanya ditampilkan sekali.
3. Aktifkan TOTP di **Profile**, terutama kalau dashboard bisa dibuka dari internet.

Token dari perintah `key` muncul sebagai **First token** dan tetap berlaku, jadi aplikasi yang sudah memakainya tidak perlu diubah.

Lupa password? Jalankan `reset-account` di server, dengan cara yang sama seperti perintah `key`, lalu daftar lagi. Token tidak ikut terhapus.

## Perawatan di VPS

| Keperluan | Docker | Tanpa Docker |
| --- | --- | --- |
| Lihat log | `docker compose logs -f` | `journalctl --user -u n8n-ai-router -f` |
| Update | `docker compose pull && docker compose up -d` | `git pull && systemctl --user restart n8n-ai-router` |
| Mulai ulang | `docker compose restart` | `systemctl --user restart n8n-ai-router` |
| Login ulang | `docker compose run --rm n8n-ai-router login --paste` | `node bin/n8n-ai-router.js login --paste` |

Login dan API key tetap tersimpan setelah update. Jangan jalankan `docker compose down -v`, karena `-v` menghapus keduanya.

### Image di GHCR

Setiap push ke `main` yang lolos tes menerbitkan image publik di `ghcr.io/xfrends/n8n-ai-router`, tanpa perlu `docker login`:

| Tag | Isi |
| --- | --- |
| `latest` | Versi terbaru dari `main` |
| `<commit SHA>` | Versi tetap dari satu commit, memakai SHA lengkap 40 karakter |

Untuk mengunci versi atau kembali ke versi lama, isi `ROUTER_TAG` di `.env`, lalu jalankan `docker compose pull && docker compose up -d`:

```bash
echo "ROUTER_TAG=SHA_COMMIT" >> .env
```

Hapus baris itu untuk kembali ke `latest`. Di Kubernetes, ganti tag pada baris `image:` di manifest.

Image ini hanya untuk `linux/amd64`. Di VPS ARM (`uname -m` menampilkan `aarch64`), build sendiri dari kode:

```bash
git clone https://github.com/xfrends/n8n-ai-router.git
cd n8n-ai-router
echo "COMPOSE_FILE=compose.yaml:compose.build.yaml" > .env
```

Lanjutkan ke cara A nomor 2, tetapi pakai `>>`, bukan `>`, saat menulis `N8N_NETWORK` ke `.env`. Di nomor 3, ganti `docker compose pull` dengan `docker compose build`. Untuk memperbarui: `git pull && docker compose up -d --build`.

### Kalau ada masalah

| Gejala | Penyebab dan solusi |
| --- | --- |
| `Set N8N_NETWORK…` | File `.env` belum dibuat. Ulangi cara A nomor 2. |
| `no matching manifest for linux/arm64` | VPS Anda ARM. Build sendiri, lihat [Image di GHCR](#image-di-ghcr). |
| `network … not found` | Nama jaringan di `.env` salah. Cek dengan `docker network ls`. |
| n8n: `ENOTFOUND n8n-ai-router` | n8n dan router beda jaringan. Ulangi cara A nomor 2, lalu `docker compose up -d`. |
| n8n: `ECONNREFUSED` | Router tidak berjalan, atau n8n di Docker memakai `127.0.0.1`. Pakai `http://n8n-ai-router:4100/v1`. |
| 401 `invalid_api_key` | API key di n8n salah atau sudah dicabut di dashboard. |
| 401 `login_required` | Sesi ChatGPT berakhir. Login ulang; router tidak perlu dimulai ulang. |
| 403 `subscription_sharing_user_not_eligible` | Akun atau workspace ChatGPT ini tidak diizinkan memakai langganannya di aplikasi lain. |
| 429 | Kuota habis. Cek [ChatGPT → Usage](https://chatgpt.com/settings/usage). |

## Jalankan di komputer sendiri

Butuh Node.js 22.13 atau lebih baru. Tidak ada dependensi yang perlu dipasang.

```bash
node bin/n8n-ai-router.js login   # login ChatGPT lewat browser
node bin/n8n-ai-router.js test    # kirim satu permintaan pendek
node bin/n8n-ai-router.js models  # daftar model akun Anda
node bin/n8n-ai-router.js key     # tampilkan API key
node bin/n8n-ai-router.js serve   # jalankan API di http://127.0.0.1:4100/v1
```

## Yang didukung

- `POST /v1/chat/completions` dan `POST /v1/responses`, dengan atau tanpa streaming
- Tool calling, gambar, file, JSON schema, dan `reasoning_effort`
- `GET /v1/models`

Batas dari OpenAI untuk pemakaian lewat langganan:

- `temperature`, `top_p`, `max_tokens`, `stop`, dan `seed` tidak berlaku. Router mengabaikannya dan mencantumkannya di header `x-router-ignored`.
- Embeddings, pembuatan gambar, audio, dan `previous_response_id` tidak tersedia.
- Kuota mengikuti langganan. Kalau habis, router mengembalikan HTTP 429. Batas mingguan per aplikasi bisa diatur di [ChatGPT → Usage](https://chatgpt.com/settings/usage).

## Keamanan

- Sesi ChatGPT, token pertama, dan akun dashboard tersimpan di `~/.config/n8n-ai-router`, atau volume `data` di Docker, dan hanya bisa dibaca oleh pemiliknya. Token lain hanya disimpan hash-nya.
- Siapa pun yang punya API key ini memakai kuota langganan Anda. Jangan dibagikan. Cabut lewat dashboard, atau ganti token pertama dengan `key --rotate`. Keduanya langsung berlaku.
- Jangan membuka port 4100 langsung ke internet, karena lalu lintasnya tidak terenkripsi. Pakai HTTPS lewat reverse proxy atau Cloudflare Tunnel.
- Log hanya berisi waktu, path, status, durasi, dan nama model, tanpa isi percakapan.
- Login terpisah di setiap mesin. Refresh token hanya berlaku sekali pakai, jadi menyalinnya ke dua mesin akan memutus salah satunya.
- `logout` mencabut sesi di OpenAI. `logout --forget` dipakai untuk pindah akun.

Router ini untuk pemakaian pribadi. Untuk aplikasi berbayar atau yang di-hosting bagi orang lain, OpenAI meminta [pengajuan tersendiri](https://openai.com/form/sign-in-with-chatgpt-interest/).

## Pengembangan

```bash
npm test
docker compose -f compose.yaml -f compose.build.yaml up -d --build   # jalankan kode lokal; butuh N8N_NETWORK di .env
```
