# v-deo.my.id

Original AI films, made for free and uploaded automatically to the v-deo YouTube channel.

## Film engine (`engine/`, workflow `Film engine`)

PLAN → GENERATE → ASSEMBLE → QUALITY CHECK → STORE → UPLOAD → VERIFY → REPORT

| Step | Where | Free because |
|---|---|---|
| Script (title, story, 14 scenes) | Workers AI text model | inside the daily 10,000 free neurons; real usage read before every call, stop at 9,000 |
| Scene paintings 1344×768 | Workers AI FLUX.2 [klein] | same allocation |
| Narration | Piper TTS (MIT) on the runner's CPU | open-source, no AI allocation used |
| Assembly 1920×1080 H.264, Ken Burns, fades, burned subtitles, title + end card, thumbnail | ffmpeg on the GitHub Actions runner | public repository: free runner minutes |
| Film register | Cloudflare D1 `vdeo` (tables `films`, `uploads`) | D1 free plan |
| Checkpoints | R2 bucket `vdeo-work` | R2 free tier |
| Master copy | Backblaze B2 (when `B2_*` secrets exist) | B2 free 10 GB |
| Upload | YouTube Data API, resumable, **private**; privacy read back and stored | project quota, 90 % used at most |

Secrets (names only): `CLOUDFLARE_ACCOUNT_ID`, `CLOUDFLARE_API_TOKEN` (or `CLOUDFLARE_EMAIL` + `CLOUDFLARE_API_KEY`),
`YOUTUBE_CLIENT_ID`, `YOUTUBE_CLIENT_SECRET`, `YOUTUBE_REFRESH_TOKEN`, optional `B2_KEY_ID`, `B2_APPLICATION_KEY`, `B2_BUCKET`.
The workflow prints which names are present or missing, never a value.

Every video is marked as synthetic media and uploaded as private. Publishing is the owner's decision.
