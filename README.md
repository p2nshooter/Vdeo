# v-deo.my.id

Original AI films, made for free and uploaded automatically to the v-deo YouTube channel.

## Film engine (`film/`, workflow `Film engine`)

Original stories for children (made for kids), twice a day, uploaded straight to the v-deo YouTube channel as **unlisted**
(owner, 21 Dec 2026: no database for now, straight to YouTube, automatic every day; NFT Museum unlisted as chosen on 21 Dec).

PLAN → GENERATE → ASSEMBLE → QUALITY CHECK → UPLOAD → VERIFY → LOG

| Step | Where | Free because |
|---|---|---|
| Script (16 scenes) and scene paintings | Workers AI (Llama 3.3, FLUX.2 [klein]) | free daily allocation; real usage read before every call plus this run's own count, stop at 9,000 |
| Narration | Piper TTS (MIT) on the runner | no AI allocation |
| Assembly 1920×1080, Ken Burns, subtitles, title and end card | ffmpeg on the runner | free runner minutes |
| Checkpoints and job log (no film files, no database) | R2 bucket `vdeo-work` | R2 free tier |
| Upload | YouTube Data API, resumable; privacy read back; at most 6 a day (10,000-unit quota) | project quota |

Secrets (names only): `CLOUDFLARE_ACCOUNT_ID`, `CLOUDFLARE_API_TOKEN` (or `CLOUDFLARE_EMAIL` + `CLOUDFLARE_API_KEY`),
`YOUTUBE_CLIENT_ID`, `YOUTUBE_CLIENT_SECRET`, `YOUTUBE_REFRESH_TOKEN`. The workflow prints which names are present, never a value.

The earlier engine with the D1 register and Backblaze B2 stays in `engine/` for the NFT website later; the workflow no
longer runs it. Every video is marked as synthetic media.
