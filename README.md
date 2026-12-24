# n8n AI Router

Memakai langganan ChatGPT/Codex Anda sebagai API key OpenAI di n8n. Bisa juga dipakai aplikasi lain yang mendukung API OpenAI.

Router ini memakai jalur resmi [Sign in with ChatGPT](https://developers.openai.com/siwc/token-sharing-open-source) untuk aplikasi open source dan lokal. Login-nya terpisah dari Codex CLI, jadi `~/.codex` tidak disentuh.

## Pasang di server n8n (Docker)

Router harus bisa dijangkau n8n, jadi cara termudah adalah menjalankannya di server yang sama.

1. Cari nama jaringan Docker yang dipakai n8n, lalu simpan di `.env`:

   ```bash
   docker inspect NAMA_CONTAINER_N8N --format '{{range $k, $v := .NetworkSettings.Networks}}{{$k}} {{end}}'
   echo "N8N_NETWORK=nama_jaringan" > .env
   ```

2. Login. Buka alamat yang muncul di browser mana pun. Setelah Anda menyetujui, browser menampilkan halaman `127.0.0.1` yang gagal dibuka; itu memang seharusnya. Salin alamatnya dan tempel di terminal.

   ```bash
   docker compose run --rm n8n-ai-router login --paste
   docker compose run --rm n8n-ai-router test
   ```

3. Jalankan, lalu tampilkan API key:

   ```bash
   docker compose up -d
   docker compose exec n8n-ai-router node bin/n8n-ai-router.js key
   ```

## Sambungkan ke n8n

Buat credential **OpenAI** baru di n8n:

| Isian | Nilai |
| --- | --- |
| API Key | hasil perintah `key` (`sk-router-…`) |
| Base URL | `http://n8n-ai-router:4100/v1` |

Pakai credential itu di node **OpenAI Chat Model** pada AI Agent, lalu pilih model dari daftar. Opsi *Use Responses API* boleh menyala atau mati.

## Jalankan di komputer sendiri

Butuh Node.js 22 atau lebih baru. Tidak ada dependensi yang perlu dipasang.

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

- Token dan API key tersimpan di `~/.config/n8n-ai-router`, atau volume `data` di Docker, dan hanya bisa dibaca oleh pemiliknya.
- Siapa pun yang punya API key ini memakai kuota langganan Anda. Jangan dibagikan. Untuk menggantinya, jalankan `key --rotate` lalu mulai ulang router.
- Jangan membuka port 4100 ke internet. Lalu lintasnya tidak terenkripsi.
- Log hanya berisi waktu, path, status, durasi, dan nama model, tanpa isi percakapan.
- Login terpisah di setiap mesin. Refresh token hanya berlaku sekali pakai, jadi menyalinnya ke dua mesin akan memutus salah satunya.
- `logout` mencabut sesi di OpenAI. `logout --forget` dipakai untuk pindah akun.

Router ini untuk pemakaian pribadi. Untuk aplikasi berbayar atau yang di-hosting bagi orang lain, OpenAI meminta [pengajuan tersendiri](https://openai.com/form/sign-in-with-chatgpt-interest/).

## Pengembangan

```bash
npm test
```
