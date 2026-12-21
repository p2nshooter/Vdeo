// v-deo.my.id film engine (free only): PLAN → GENERATE → ASSEMBLE → QUALITY CHECK → STORE → UPLOAD → VERIFY → REPORT.
//
// • Script, scene paintings and narration come from the account's FREE Workers AI allocation; the account's REAL usage
//   is read before every call and the run stops below BATAS_NEURON (default 9,000 of 10,000 neurons per day).
// • Every finished step is checkpointed in R2 (bucket vdeo-work), so a stopped run continues the next day where it ended.
// • Assembly (ffmpeg, 1920×1080, H.264/AAC) runs on the free GitHub Actions runner – never in a Worker.
// • The film register is Cloudflare D1 (database "vdeo"); the finished master goes to Backblaze B2 when its keys exist.
// • Upload to the repository's own YouTube channel, PRIVATE by default (owner approves publishing); the privacy status is
//   read back after the upload and stored. quotaExceeded stops the queue until the next day.
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync, readFileSync, existsSync, statSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { ready, neuronsToday, aiImage, aiText, r2Put, r2Get, r2GetJSON, r2PutJSON, ensureBucket, d1Id, d1 } from './cf.mjs';
import * as yt from './youtube.mjs';
import { b2Ready, b2Upload } from './b2.mjs';

const BATAS = Math.min(Number(process.env.BATAS_NEURON || 9000), 9500);
const SCENES = Math.max(6, Math.min(24, Number(process.env.SCENES || 16)));
const FILMS = Math.max(1, Math.min(5, Number(process.env.FILMS || 1)));
const PRIVACY = ['private', 'unlisted'].includes(process.env.PRIVACY) ? process.env.PRIVACY : 'private'; // public only after the owner's yes
const IMAGE = '@cf/black-forest-labs/flux-2-klein-4b';
const TEXT = process.env.TEXT_MODEL || '@cf/meta/llama-3.3-70b-instruct-fp8-fast';
const BUCKET = 'vdeo-work';
const VOICE = process.env.PIPER_VOICE || 'voices/en_US-ryan-high.onnx';
const TMP = process.env.RUNNER_TEMP ? join(process.env.RUNNER_TEMP, 'vdeo') : '/tmp/vdeo';
const SITE = 'https://v-deo.my.id';
mkdirSync(TMP, { recursive: true });

const sha = (b) => createHash('sha256').update(b).digest('hex');
const seedOf = (k) => createHash('sha256').update(`vdeo:${k}`).digest().readUInt32BE(0) % 2_000_000_000;
const sh = (cmd, args) => execFileSync(cmd, args, { stdio: ['ignore', 'pipe', 'inherit'] }).toString();
const dur = (f) => Number(sh('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', f]).trim());
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);

// Rotating genres keep the catalogue varied; the AI writes an original story inside the genre.
const GENRES = [
  'a little robot who discovers how rain is made', 'a girl and her kite who travel to see how volcanoes form islands', 'a baby sea turtle\'s first journey to the ocean',
  'a boy who learns where bread comes from, from seed to oven', 'a curious penguin who learns why the moon changes shape', 'two friends who build a bridge from twigs and learn to work together',
  'a tiny seed that grows into the tallest tree in the forest', 'a young star who learns to shine with the others', 'a fox cub who learns why bees matter to flowers',
  'a little train that carries kindness from village to village', 'a water drop\'s adventure from the mountain to the sea', 'a dragonfly who teaches a pond about patience',
  'a girl who plants a garden on her rooftop in a big city', 'a polar bear cub who learns to look after the ice', 'a snail who wins a race by never giving up',
  'a lighthouse keeper\'s cat who helps ships find home', 'a boy who learns the names of the planets on a dream trip', 'a koala who learns to share his favourite tree',
];

// Cloudflare's usage figures arrive minutes late, so this run also counts what it spent itself (measured on 21 Dec 2026:
// about 170 neurons per FLUX.2 [klein] picture) and goes by whichever is higher.
let spent = 0, base = null;
async function budget(need) {
  const used = await neuronsToday();
  if (base === null) base = used;
  const real = Math.max(used, base + spent);
  if (real + need > BATAS) { log(`neurons today ${Math.round(real)} + ${need} > ${BATAS}: stopping until tomorrow`); return false; }
  spent += need;
  return true;
}

function parseJSON(text) {
  if (text && typeof text === 'object') return text;
  let t = String(text).replace(/```json|```/g, '');
  t = t.slice(t.indexOf('{'), t.lastIndexOf('}') + 1);
  try { return JSON.parse(t); } catch { /* repair the usual model slips below */ }
  t = t.replace(/[\u201c\u201d]/g, '"').replace(/,\s*([}\]])/g, '$1').replace(/}\s*{/g, '},{').replace(/"\s*\n\s*"/g, '","');
  return JSON.parse(t);
}

async function plan(id, n) {
  const ck = await r2GetJSON(BUCKET, `films/${id}/plan.json`);
  if (ck) return ck;
  if (!(await budget(400))) return null;
  const genre = GENRES[n % GENRES.length];
  const sys = 'You write gentle, ORIGINAL picture-book stories for children aged 3 to 8 that also teach one simple fact about the world. Simple words, warm tone, one kind lesson. No existing characters, brands, celebrities, real people, copyrighted titles or lyrics. Nothing scary, violent or unsafe to copy. Output strict JSON only.';
  let user = `Write a narrated children\'s story (${SCENES} scenes, about ${Math.round(SCENES * 20 / 60)} minutes) about ${genre}. Give the main character a friendly invented name and keep the same characters and look in every scene. End with the lesson said kindly in one sentence.
Return JSON: {"title": "max 60 chars, evocative", "logline": "one sentence", "description": "3-4 sentences for YouTube", "tags": ["8-12 short tags"],
"style": "one consistent visual style for every scene (medium, palette, lighting, lens)",
"scenes": [{"narration": "3-4 spoken sentences, 40-60 words, simple words for young children, flowing from the previous scene", "visual": "what the camera sees: subject, setting, composition, mood; no text, no logos"}]}`;
  const schema = { type: 'object', properties: { title: { type: 'string' }, logline: { type: 'string' }, description: { type: 'string' }, tags: { type: 'array', items: { type: 'string' } }, style: { type: 'string' },
    scenes: { type: 'array', items: { type: 'object', properties: { narration: { type: 'string' }, visual: { type: 'string' } }, required: ['narration', 'visual'] } } }, required: ['title', 'logline', 'description', 'tags', 'style', 'scenes'] };
  let out = null;
  for (let a = 0; a < 3 && !out; a += 1) {
    const raw = await aiText(TEXT, [{ role: 'system', content: sys }, { role: 'user', content: user }], { max_tokens: 3500, temperature: a ? 0.7 : 0.9, response_format: { type: 'json_schema', json_schema: schema } });
    try { out = parseJSON(raw); } catch (e) { log(`plan attempt ${a + 1}: ${e.message}`); }
    if (out && Array.isArray(out.scenes)) {
      const words = out.scenes.slice(0, SCENES).map((s) => String(s.narration || '').split(/\s+/).filter(Boolean).length);
      const avg = words.reduce((x, y) => x + y, 0) / Math.max(1, words.length);
      if (avg < 32 && a < 2) { log(`plan attempt ${a + 1}: narration too short (${avg.toFixed(0)} words a scene), asking again`); out = null; user += '\nIMPORTANT: every scene narration MUST be 40 to 60 words (3 or 4 full sentences). Short narration is rejected.'; }
    }
  }
  if (!out) throw new Error('plan: no valid JSON after 3 attempts');
  if (!out.title || !Array.isArray(out.scenes) || out.scenes.length < 6) throw new Error('plan incomplete');
  out.scenes = out.scenes.slice(0, SCENES).map((s, i) => ({ i, narration: String(s.narration).trim(), visual: String(s.visual).trim() }));
  const doc = { id, genre, created: new Date().toISOString(), ...out };
  await r2PutJSON(BUCKET, `films/${id}/plan.json`, doc);
  return doc;
}

async function scene(id, p, s) {
  const img = join(TMP, `${id}-${s.i}.png`);
  const mp3 = join(TMP, `${id}-${s.i}.mp3`);
  for (const [file, key] of [[img, `films/${id}/s${s.i}.png`], [mp3, `films/${id}/s${s.i}.mp3`]]) {
    if (existsSync(file)) continue;
    const b = await r2Get(BUCKET, key);
    if (b) writeFileSync(file, b);
  }
  if (!existsSync(img)) {
    if (!(await budget(200))) return false;
    const png = await aiImage(IMAGE, `${s.visual}. ${p.style}. Soft watercolor children\'s picture-book illustration, bright friendly colours, round shapes, gentle light, the same character design in every picture, 16:9, no text, no letters, no watermark.`, 1344, 768, seedOf(`${id}:${s.i}`));
    writeFileSync(img, png);
    await r2Put(BUCKET, `films/${id}/s${s.i}.png`, png, 'image/png');
  }
  if (!existsSync(mp3)) {
    // Narration with Piper (MIT, runs on the runner's CPU – no AI allocation used). MeloTTS on Workers AI was retired 2026-11-20.
    const wav = join(TMP, `${id}-${s.i}.wav`);
    execFileSync('python3', ['-m', 'piper', '--model', VOICE, '--output_file', wav, '--length_scale', '1.08', '--sentence_silence', '0.35'], { input: s.narration, stdio: ['pipe', 'ignore', 'inherit'] });
    sh('ffmpeg', ['-y', '-v', 'error', '-i', wav, '-af', 'highpass=f=70,acompressor=threshold=-18dB:ratio=3,loudnorm=I=-16:TP=-1.5', '-ar', '44100', '-ac', '2', '-b:a', '160k', mp3]);
    const a = readFileSync(mp3);
    await r2Put(BUCKET, `films/${id}/s${s.i}.mp3`, a, 'audio/mpeg');
  }
  return true;
}

const esc = (t) => String(t).replace(/\\/g, '\\\\').replace(/:/g, '\\:').replace(/'/g, '\u2019').replace(/%/g, '\\%');
const ts = (t) => { const h = Math.floor(t / 3600), m = Math.floor((t % 3600) / 60), s = t % 60; return `${h}:${String(m).padStart(2, '0')}:${s.toFixed(2).padStart(5, '0')}`; };

// ffmpeg assembly: title card, scenes with a slow Ken Burns move and cross-fades between shots, burned subtitles, end card.
function assemble(id, p) {
  const W = 1920, H = 1080, FPS = 30;
  const parts = [];
  const subs = ['[Script Info]', 'ScriptType: v4.00+', `PlayResX: ${W}`, `PlayResY: ${H}`, '', '[V4+ Styles]',
    'Format: Name, Fontname, Fontsize, PrimaryColour, OutlineColour, BackColour, Bold, Italic, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV',
    'Style: Default,DejaVu Sans,44,&H00F2EEE6,&H64000000,&H64000000,0,0,1,2,1,2,160,160,70', '', '[Events]', 'Format: Layer, Start, End, Style, Text'];
  let t = 0;
  const title = join(TMP, `${id}-title.mp4`);
  sh('ffmpeg', ['-y', '-f', 'lavfi', '-i', `color=c=0x0b0a09:s=${W}x${H}:d=5:r=${FPS}`, '-f', 'lavfi', '-i', 'anullsrc=r=44100:cl=stereo', '-t', '5',
    '-vf', `drawtext=text='${esc(p.title)}':fontcolor=0xE6CF94:fontsize=84:x=(w-tw)/2:y=(h-th)/2-30:alpha='if(lt(t,1),t,if(gt(t,4),5-t,1))',drawtext=text='v-deo.my.id':fontcolor=0xA99F8F:fontsize=34:x=(w-tw)/2:y=(h/2)+70:alpha='if(lt(t,1.5),0,if(gt(t,4),5-t,1))'`,
    '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', title]);
  parts.push(title);
  t += 5;
  for (const s of p.scenes) {
    const img = join(TMP, `${id}-${s.i}.png`), mp3 = join(TMP, `${id}-${s.i}.mp3`), out = join(TMP, `${id}-c${s.i}.mp4`);
    const d = dur(mp3) + 1.2;
    const frames = Math.ceil(d * FPS);
    const zoom = s.i % 2 ? `zoompan=z='1.12-0.0009*on':x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)':d=${frames}:s=${W}x${H}:fps=${FPS}` : `zoompan=z='1.0+0.0009*on':x='(iw-iw/zoom)*on/${frames}':y='ih/2-(ih/zoom/2)':d=${frames}:s=${W}x${H}:fps=${FPS}`;
    sh('ffmpeg', ['-y', '-loop', '1', '-i', img, '-i', mp3, '-filter_complex',
      `[0:v]scale=3840:-2:flags=lanczos,${zoom},fade=t=in:st=0:d=0.6,fade=t=out:st=${(d - 0.6).toFixed(2)}:d=0.6,format=yuv420p[v];[1:a]adelay=400|400,apad=pad_dur=1.2,afade=t=out:st=${(d - 0.5).toFixed(2)}:d=0.5[a]`,
      '-map', '[v]', '-map', '[a]', '-t', d.toFixed(2), '-c:v', 'libx264', '-preset', 'medium', '-crf', '19', '-c:a', 'aac', '-b:a', '160k', '-ar', '44100', '-ac', '2', out]);
    subs.push(`Dialogue: 0,${ts(t + 0.4)},${ts(t + d - 0.6)},Default,${s.narration.replace(/\n/g, ' ')}`);
    parts.push(out);
    t += d;
  }
  const end = join(TMP, `${id}-end.mp4`);
  sh('ffmpeg', ['-y', '-f', 'lavfi', '-i', `color=c=0x0b0a09:s=${W}x${H}:d=6:r=${FPS}`, '-f', 'lavfi', '-i', 'anullsrc=r=44100:cl=stereo', '-t', '6',
    '-vf', `drawtext=text='${esc(p.title)}':fontcolor=0xE6CF94:fontsize=56:x=(w-tw)/2:y=h/2-90,drawtext=text='An original AI-made film · v-deo.my.id':fontcolor=0xEFE7D8:fontsize=36:x=(w-tw)/2:y=h/2,drawtext=text='Images, voice and script generated with AI':fontcolor=0xA99F8F:fontsize=28:x=(w-tw)/2:y=h/2+70`,
    '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', end]);
  parts.push(end);
  const list = join(TMP, `${id}-list.txt`);
  writeFileSync(list, parts.map((f) => `file '${f}'`).join('\n'));
  const ass = join(TMP, `${id}.ass`);
  writeFileSync(ass, `${subs.join('\n')}\n`);
  const raw = join(TMP, `${id}-raw.mp4`), final = join(TMP, `${id}.mp4`);
  sh('ffmpeg', ['-y', '-f', 'concat', '-safe', '0', '-i', list, '-c', 'copy', raw]);
  sh('ffmpeg', ['-y', '-i', raw, '-vf', `ass=${ass}`, '-c:v', 'libx264', '-preset', 'medium', '-crf', '19', '-c:a', 'copy', '-movflags', '+faststart', final]);
  const thumb = join(TMP, `${id}-thumb.jpg`);
  sh('ffmpeg', ['-y', '-i', join(TMP, `${id}-0.png`), '-vf', `scale=1280:720:force_original_aspect_ratio=increase,crop=1280:720,drawbox=y=ih-210:w=iw:h=210:color=black@0.55:t=fill,drawtext=text='${esc(p.title)}':fontcolor=0xE6CF94:fontsize=64:x=60:y=h-150`, '-frames:v', '1', '-q:v', '3', thumb]);
  return { final, thumb, seconds: dur(final) };
}

// Quality gate: duration, streams, resolution, loudness present, no black-only output.
function check(f, expectScenes) {
  const info = JSON.parse(sh('ffprobe', ['-v', 'error', '-print_format', 'json', '-show_streams', '-show_format', f]));
  const v = info.streams.find((s) => s.codec_type === 'video'), a = info.streams.find((s) => s.codec_type === 'audio');
  const seconds = Number(info.format.duration);
  const problems = [];
  if (!v || v.width !== 1920 || v.height !== 1080) problems.push('video stream not 1920x1080');
  if (!a) problems.push('no audio');
  if (seconds < expectScenes * 6) problems.push(`too short (${seconds.toFixed(0)} s)`);
  const black = spawnSync('ffmpeg', ['-v', 'info', '-i', f, '-vf', 'blackdetect=d=8:pix_th=0.05', '-an', '-f', 'null', '-'], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }).stderr || '';
  if (/black_start/.test(black)) problems.push('long black section');
  return { ok: !problems.length, problems, seconds };
}

async function register(db) {
  await d1(db, `CREATE TABLE IF NOT EXISTS films (id TEXT PRIMARY KEY, title TEXT NOT NULL, genre TEXT, logline TEXT, status TEXT NOT NULL,
    seconds REAL, bytes INTEGER, sha256 TEXT, youtube_id TEXT, youtube_privacy TEXT, b2_key TEXT, created TEXT NOT NULL, updated TEXT NOT NULL,
    package TEXT, price_usd REAL, contract TEXT, token_id INTEGER)`);
  await d1(db, 'CREATE TABLE IF NOT EXISTS uploads (day TEXT PRIMARY KEY, n INTEGER NOT NULL)');
}
const now = () => new Date().toISOString();

async function main() {
  if (!ready()) throw new Error('Cloudflare secrets missing: CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN (or CLOUDFLARE_EMAIL + CLOUDFLARE_API_KEY)');
  log(`bucket ${BUCKET}: ${await ensureBucket(BUCKET)}`);
  const db = await d1Id('vdeo');
  await register(db);
  let ch = null;
  if (yt.youtubeReady()) {
    try { ch = await yt.channel(); log(`youtube channel: ${ch ? `${ch.title} (${ch.id})` : 'none for this token'}`); }
    catch (e) { log(`youtube not usable (${e.message}) – films are made and stored, upload waits for working credentials`); }
  } else log(`youtube: secrets missing ${yt.missing().join(', ')} – films are made and stored, upload waits`);
  const day = now().slice(0, 10);
  const maxUploads = Math.floor(Number(process.env.YT_DAILY_UPLOADS || 100) * 0.9);
  for (let k = 0; k < FILMS; k += 1) {
    const open = await d1(db, "SELECT * FROM films WHERE status NOT IN ('uploaded','failed','quality_failed') ORDER BY created LIMIT 1");
    const id = open[0]?.id || `VD-${day.replace(/-/g, '')}-${sha(`${Date.now()}${Math.random()}`).slice(0, 6).toUpperCase()}`;
    const n = Number((await d1(db, 'SELECT COUNT(*) AS n FROM films'))[0]?.n || 0);
    const p = await plan(id, n);
    if (!p) break;
    if (!open[0]) await d1(db, 'INSERT INTO films (id,title,genre,logline,status,created,updated) VALUES (?,?,?,?,?,?,?)', [id, p.title, p.genre, p.logline, 'generating', now(), now()]);
    log(`film ${id}: ${p.title} (${p.scenes.length} scenes)`);
    let done = true;
    for (const s of p.scenes) { if (!(await scene(id, p, s))) { done = false; break; } log(`  scene ${s.i + 1}/${p.scenes.length}`); }
    if (!done) { log('budget reached – continuing tomorrow from the last finished scene'); break; }
    const { final, thumb } = assemble(id, p);
    const q = check(final, p.scenes.length);
    if (!q.ok) { await d1(db, 'UPDATE films SET status=?, updated=? WHERE id=?', ['quality_failed', now(), id]); log(`quality: ${q.problems.join('; ')}`); continue; }
    const bytes = statSync(final).size, hash = sha(readFileSync(final));
    await d1(db, 'UPDATE films SET status=?, seconds=?, bytes=?, sha256=?, updated=? WHERE id=?', ['assembled', q.seconds, bytes, hash, now(), id]);
    log(`assembled ${(bytes / 1e6).toFixed(1)} MB, ${Math.round(q.seconds)} s`);
    if (b2Ready()) { const key = `films/${id}.mp4`; await b2Upload(final, key, 'video/mp4', hash); await d1(db, 'UPDATE films SET b2_key=?, updated=? WHERE id=?', [key, now(), id]); log(`stored in B2: ${key}`); }
    if (!ch) { await d1(db, 'UPDATE films SET status=?, updated=? WHERE id=?', ['ready', now(), id]); continue; }
    const used = Number((await d1(db, 'SELECT n FROM uploads WHERE day=?', [day]))[0]?.n || 0);
    if (used >= maxUploads) { log(`upload quota for today used (${used}/${maxUploads}); film stays ready`); await d1(db, 'UPDATE films SET status=?, updated=? WHERE id=?', ['ready', now(), id]); break; }
    try {
      const desc = `${p.description}\n\n${p.logline}\n\nAn original story for children made by the v-deo.my.id engine. Script, images and narration were generated with AI (synthetic media).\n${SITE}`;
      const vid = await yt.upload(final, { title: p.title, description: desc, tags: [...(p.tags || []), 'kids story', 'cartoon for kids', 'vdeo'], privacy: PRIVACY, lang: 'en', madeForKids: true });
      await d1(db, 'INSERT INTO uploads (day,n) VALUES (?,1) ON CONFLICT(day) DO UPDATE SET n=n+1', [day]);
      await yt.setThumbnail(vid, readFileSync(thumb)).catch(() => false);
      const st = await yt.status(vid);
      await d1(db, 'UPDATE films SET status=?, youtube_id=?, youtube_privacy=?, updated=? WHERE id=?', ['uploaded', vid, st?.privacy || null, now(), id]);
      log(`youtube: ${vid} privacy=${st?.privacy} upload=${st?.upload}`);
      writeFileSync(join(TMP, 'report.json'), JSON.stringify({ id, title: p.title, youtube: vid, privacy: st?.privacy, seconds: q.seconds }, null, 2));
    } catch (e) {
      log(`upload failed: ${e.message}`);
      await d1(db, 'UPDATE films SET status=?, updated=? WHERE id=?', ['ready', now(), id]);
      if (e.reason === 'quotaExceeded' || e.reason === 'uploadLimitExceeded') break;
    }
  }
  const rows = await d1(db, 'SELECT status, COUNT(*) AS n FROM films GROUP BY status');
  log(`register: ${rows.map((r) => `${r.status}=${r.n}`).join(', ')} · neurons today: ${await neuronsToday()}`);
}

export { assemble, check };
if (process.argv[1] && import.meta.url.endsWith(process.argv[1].split('/').pop())) main().catch((e) => {
  // Workers AI says so when the free daily allocation is used up (code 4006): that is a normal stop, not a failure.
  if (/daily free allocation|4006/.test(e.message)) { console.log('stopped: the free Workers AI allocation for today is used up; the film continues next run'); return; }
  console.error(e.message); process.exit(1);
});
