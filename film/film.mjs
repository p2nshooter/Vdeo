// Film engine (free only): PLAN → GENERATE → ASSEMBLE → QUALITY CHECK → UPLOAD → VERIFY → LOG.
//
// • Script and scene paintings come from THIS repository's Cloudflare account, inside the FREE Workers AI allocation:
//   the account's REAL usage is read before every call and the run stops below BATAS_NEURON (default 9,000 of 10,000/day).
// • Narration: Piper TTS (MIT) on the runner's CPU, no AI allocation used.
// • Assembly with ffmpeg on the free GitHub Actions runner (1920×1080 H.264/AAC), never in a Worker.
// • No database: the film goes straight to this repository's own YouTube channel. R2 keeps only the working checkpoints
//   (so a stopped run continues tomorrow from the last finished scene) and a small job log (id, video id, status, time).
// • The channel is confirmed before any upload; the privacy status is read back after every upload. quotaExceeded or
//   uploadLimitExceeded stops the queue until the next day.
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { ready, neuronsToday, aiImage, aiText, r2Put, r2Get, r2GetJSON, r2PutJSON, r2List, ensureBucket } from './cf.mjs';
import * as yt from './youtube.mjs';
import CONFIG from './config.mjs';

const C = CONFIG;
const BATAS = Math.min(Number(process.env.BATAS_NEURON || 9000), 9500);
const SCENES = Math.max(6, Math.min(24, Number(process.env.SCENES || C.scenes || 12)));
const FILMS = Math.max(1, Math.min(10, Number(process.env.FILMS || 3)));
const PRIVACY = ['private', 'unlisted', 'public'].includes(process.env.PRIVACY) ? process.env.PRIVACY : 'private';
const IMAGE = '@cf/black-forest-labs/flux-2-klein-4b';
const TEXT = process.env.TEXT_MODEL || '@cf/meta/llama-3.3-70b-instruct-fp8-fast';
const VOICE = process.env.PIPER_VOICE || C.voice || 'voices/en_US-lessac-high.onnx';
const TMP = mkdtempSync(join(process.env.RUNNER_TEMP || tmpdir(), 'film-'));
const B = C.bucket;

const sha = (b) => createHash('sha256').update(b).digest('hex');
const seedOf = (k) => createHash('sha256').update(`${C.key}:${k}`).digest().readUInt32BE(0) % 2_000_000_000;
const sh = (cmd, args) => execFileSync(cmd, args, { stdio: ['ignore', 'pipe', 'inherit'] }).toString();
const dur = (f) => Number(sh('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', f]).trim());
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);
const now = () => new Date().toISOString();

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

const SCHEMA = { type: 'object', properties: { title: { type: 'string' }, logline: { type: 'string' }, description: { type: 'string' }, tags: { type: 'array', items: { type: 'string' } }, style: { type: 'string' },
  scenes: { type: 'array', items: { type: 'object', properties: { narration: { type: 'string' }, visual: { type: 'string' } }, required: ['narration', 'visual'] } } }, required: ['title', 'logline', 'description', 'tags', 'style', 'scenes'] };

async function plan(id, n) {
  const ck = await r2GetJSON(B, `films/${id}/plan.json`);
  if (ck) return ck;
  const src = await C.source(n, { r2GetJSON: (k) => r2GetJSON(B, k) });
  if (!src) { log('no new source material left for a film'); return null; }
  if (!(await budget(600))) return null;
  let user = `${C.brief(src, SCENES)}
Return JSON: {"title": "max 60 chars", "logline": "one sentence", "description": "3-4 sentences for YouTube", "tags": ["8-12 short tags"],
"style": "one consistent visual style for every scene (medium, palette, lighting)",
"scenes": [${SCENES} items: {"narration": "3-4 spoken sentences, 40-60 words, flowing from the previous scene", "visual": "what the picture shows: subject, setting, composition, mood; no text, no logos"}]}`;
  let out = null;
  for (let a = 0; a < 3 && !out; a += 1) {
    const raw = await aiText(TEXT, [{ role: 'system', content: C.system }, { role: 'user', content: user }], { max_tokens: 3500, temperature: a ? 0.6 : 0.8, response_format: { type: 'json_schema', json_schema: SCHEMA } });
    try { out = parseJSON(raw); } catch (e) { log(`plan attempt ${a + 1}: ${e.message}`); }
    if (out && (!out.title || !Array.isArray(out.scenes) || out.scenes.length < 6)) { log(`plan attempt ${a + 1}: incomplete`); out = null; }
    if (out) {
      const words = out.scenes.slice(0, SCENES).map((s) => String(s.narration || '').split(/\s+/).filter(Boolean).length);
      const avg = words.reduce((x, y) => x + y, 0) / words.length;
      if (avg < 32 && a < 2) { log(`plan attempt ${a + 1}: narration too short (${avg.toFixed(0)} words a scene), asking again`); out = null; user += '\nIMPORTANT: every scene narration MUST be 40 to 60 words (3 or 4 full sentences). Short narration is rejected.'; }
    }
  }
  if (!out) throw new Error('plan: no valid script after 3 attempts');
  out.scenes = out.scenes.slice(0, SCENES).map((s, i) => ({ i, narration: String(s.narration).trim(), visual: String(s.visual).trim() }));
  const doc = { id, source: src.ref, topic: src.topic, extra: src.extra || null, created: now(), ...out };
  await r2PutJSON(B, `films/${id}/plan.json`, doc);
  return doc;
}

async function scene(id, p, s) {
  const img = join(TMP, `${id}-${s.i}.png`);
  const mp3 = join(TMP, `${id}-${s.i}.mp3`);
  const have = { img: false, mp3: false }; // TMP is a fresh directory each run
  for (const [file, key, k] of [[img, `films/${id}/s${s.i}.png`, 'img'], [mp3, `films/${id}/s${s.i}.mp3`, 'mp3']]) {
    const b = await r2Get(B, key);
    if (b) { writeFileSync(file, b, { flag: 'wx' }); have[k] = true; }
  }
  if (!have.img) {
    if (!(await budget(200))) return false;
    const png = await aiImage(IMAGE, `${s.visual}. ${p.style}. ${C.imageRules}`, 1344, 768, seedOf(`${id}:${s.i}`));
    writeFileSync(img, png, { flag: 'wx' });
    await r2Put(B, `films/${id}/s${s.i}.png`, png, 'image/png');
  }
  if (!have.mp3) {
    const wav = join(TMP, `${id}-${s.i}.wav`);
    execFileSync('python3', ['-m', 'piper', '--model', VOICE, '--output_file', wav, '--length_scale', String(C.pace || 1.08), '--sentence_silence', '0.35'], { input: s.narration, stdio: ['pipe', 'ignore', 'inherit'] });
    sh('ffmpeg', ['-y', '-v', 'error', '-i', wav, '-af', 'highpass=f=70,acompressor=threshold=-18dB:ratio=3,loudnorm=I=-16:TP=-1.5', '-ar', '44100', '-ac', '2', '-b:a', '160k', mp3]);
    await r2Put(B, `films/${id}/s${s.i}.mp3`, readFileSync(mp3), 'audio/mpeg');
  }
  return true;
}

const esc = (t) => String(t).replace(/\\/g, '\\\\').replace(/:/g, '\\:').replace(/'/g, '\u2019').replace(/%/g, '\\%');
const ts = (t) => { const h = Math.floor(t / 3600), m = Math.floor((t % 3600) / 60), s = t % 60; return `${h}:${String(m).padStart(2, '0')}:${s.toFixed(2).padStart(5, '0')}`; };
const assText = (t) => String(t).replace(/\n/g, ' ').replace(/[{}]/g, '');

// ffmpeg: title card, scenes with a slow Ken Burns move and fades, burned subtitles, end card, thumbnail.
function assemble(id, p) {
  const W = 1920, H = 1080, FPS = 30, K = C.colors;
  const parts = [];
  const subs = ['[Script Info]', 'ScriptType: v4.00+', `PlayResX: ${W}`, `PlayResY: ${H}`, '', '[V4+ Styles]',
    'Format: Name, Fontname, Fontsize, PrimaryColour, OutlineColour, BackColour, Bold, Italic, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV',
    `Style: Default,DejaVu Sans,${C.subSize || 44},&H00F2EEE6,&H64000000,&H64000000,0,0,1,2,1,2,160,160,70`, '', '[Events]', 'Format: Layer, Start, End, Style, Text'];
  let t = 0;
  const title = join(TMP, `${id}-title.mp4`);
  sh('ffmpeg', ['-y', '-f', 'lavfi', '-i', `color=c=${K.bg}:s=${W}x${H}:d=5:r=${FPS}`, '-f', 'lavfi', '-i', 'anullsrc=r=44100:cl=stereo', '-t', '5',
    '-vf', `drawtext=text='${esc(p.title)}':fontcolor=${K.title}:fontsize=80:x=(w-tw)/2:y=(h-th)/2-30:alpha='if(lt(t,1),t,if(gt(t,4),5-t,1))',drawtext=text='${esc(C.label)}':fontcolor=${K.sub}:fontsize=34:x=(w-tw)/2:y=(h/2)+70:alpha='if(lt(t,1.5),0,if(gt(t,4),5-t,1))'`,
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
      '-map', '[v]', '-map', '[a]', '-t', d.toFixed(2), '-c:v', 'libx264', '-preset', 'medium', '-crf', '20', '-c:a', 'aac', '-b:a', '160k', '-ar', '44100', '-ac', '2', out]);
    subs.push(`Dialogue: 0,${ts(t + 0.4)},${ts(t + d - 0.6)},Default,${assText(s.narration)}`);
    parts.push(out);
    t += d;
  }
  const end = join(TMP, `${id}-end.mp4`);
  const [l1, l2] = C.endLines;
  sh('ffmpeg', ['-y', '-f', 'lavfi', '-i', `color=c=${K.bg}:s=${W}x${H}:d=6:r=${FPS}`, '-f', 'lavfi', '-i', 'anullsrc=r=44100:cl=stereo', '-t', '6',
    '-vf', `drawtext=text='${esc(p.title)}':fontcolor=${K.title}:fontsize=56:x=(w-tw)/2:y=h/2-90,drawtext=text='${esc(l1)}':fontcolor=0xEFE7D8:fontsize=36:x=(w-tw)/2:y=h/2,drawtext=text='${esc(l2)}':fontcolor=${K.sub}:fontsize=28:x=(w-tw)/2:y=h/2+70`,
    '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', end]);
  parts.push(end);
  const list = join(TMP, `${id}-list.txt`);
  writeFileSync(list, parts.map((f) => `file '${f}'`).join('\n'));
  const ass = join(TMP, `${id}.ass`);
  writeFileSync(ass, `${subs.join('\n')}\n`);
  const raw = join(TMP, `${id}-raw.mp4`), final = join(TMP, `${id}.mp4`);
  sh('ffmpeg', ['-y', '-v', 'error', '-f', 'concat', '-safe', '0', '-i', list, '-c', 'copy', raw]);
  sh('ffmpeg', ['-y', '-v', 'error', '-i', raw, '-vf', `ass=${ass}`, '-c:v', 'libx264', '-preset', 'medium', '-crf', '20', '-c:a', 'copy', '-movflags', '+faststart', final]);
  const thumb = join(TMP, `${id}-thumb.jpg`);
  sh('ffmpeg', ['-y', '-v', 'error', '-i', join(TMP, `${id}-0.png`), '-vf', `scale=1280:720:force_original_aspect_ratio=increase,crop=1280:720,drawbox=y=ih-210:w=iw:h=210:color=black@0.55:t=fill,drawtext=text='${esc(p.title)}':fontcolor=${K.title}:fontsize=60:x=60:y=h-150`, '-frames:v', '1', '-q:v', '3', thumb]);
  return { final, thumb };
}

// Quality gate: resolution, audio present, minimum length, no long black section.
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

// Films this engine uploaded earlier are brought to this run's privacy when it differs (owner's choice): those in the job
// log, and any listed in the config as made before the log existed. Never touches any other video of the channel.
async function publishPending() {
  const todo = [];
  for (const key of await r2List(B, 'log/')) {
    const e = await r2GetJSON(B, key);
    if (e?.status === 'uploaded' && e.youtube && e.privacy !== PRIVACY) todo.push({ key, e, id: e.youtube });
  }
  const legacy = (await r2GetJSON(B, 'legacy-privacy.json')) || {};
  for (const id of (C.legacyIds || [])) if (legacy[id] !== PRIVACY) todo.push({ id, legacy: true });
  for (const t of todo) {
    try {
      const now2 = await yt.setPrivacy(t.id, PRIVACY, C.madeForKids);
      log(`published ${t.id}: ${now2}`);
      if (t.key) await r2PutJSON(B, t.key, { ...t.e, privacy: now2 });
      if (t.legacy) { legacy[t.id] = now2; await r2PutJSON(B, 'legacy-privacy.json', legacy); }
    } catch (e) { log(`publish ${t.id}: ${e.message}`); if (e.reason === 'quotaExceeded') break; }
  }
}

const jobLog = (day, id, doc) => r2PutJSON(B, `log/${day}/${id}.json`, { id, ...doc, time: now() });

async function main() {
  if (!ready()) throw new Error('Cloudflare secrets missing: CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN (or CLOUDFLARE_EMAIL + CLOUDFLARE_API_KEY)');
  log(`bucket ${B}: ${await ensureBucket(B)} · neurons today: ${await neuronsToday()} of ${BATAS}`);
  let ch = null;
  if (yt.youtubeReady()) {
    try {
      ch = await yt.channel();
      log(`youtube channel: ${ch ? `${ch.title} (${ch.id}) long uploads ${ch.longUploads}` : 'none for this token'}`);
      // Owner's rule 0.7 A: wrong channel = stop and report. A config with channelIds uploads only to those channels.
      if (ch && Array.isArray(C.channelIds) && !C.channelIds.includes(ch.id)) { log(`channel ${ch.id} is not confirmed for this repository: films are made and kept, nothing is uploaded`); ch = null; }
    }
    catch (e) { log(`youtube not usable (${e.message}): films are made and kept, the upload waits for working credentials`); }
  } else log(`youtube: secrets missing ${yt.missing().join(', ')}: films are made and kept, the upload waits`);
  if (ch) await publishPending();
  const day = now().slice(0, 10);
  const maxUploads = Number(process.env.YT_DAILY_UPLOADS || 6);
  const report = [];
  for (let k = 0; k < FILMS; k += 1) {
    const state = (await r2GetJSON(B, 'state.json')) || { n: 0, open: null, ready: [] };
    // A film that is finished but waited for the quota goes first.
    const id = state.open || `${C.prefix}-${day.replace(/-/g, '')}-${sha(`${Date.now()}${Math.random()}`).slice(0, 6).toUpperCase()}`;
    const p = await plan(id, state.n);
    if (!p) break;
    if (!state.open) { state.open = id; await r2PutJSON(B, 'state.json', state); }
    log(`film ${id}: ${p.title} (${p.scenes.length} scenes)`);
    let done = true;
    for (const s of p.scenes) { if (!(await scene(id, p, s))) { done = false; break; } log(`  scene ${s.i + 1}/${p.scenes.length}`); }
    if (!done) { log('AI allocation reached: the film continues tomorrow from the last finished scene'); break; }
    const { final, thumb } = assemble(id, p);
    const q = check(final, p.scenes.length);
    if (!q.ok) { log(`quality: ${q.problems.join('; ')}`); await jobLog(day, id, { title: p.title, status: 'quality_failed', problems: q.problems }); state.open = null; state.n += 1; await r2PutJSON(B, 'state.json', state); continue; }
    log(`assembled ${Math.round(q.seconds)} s`);
    if (!ch) { await jobLog(day, id, { title: p.title, status: 'ready_no_youtube', seconds: q.seconds }); report.push({ id, title: p.title, status: 'ready_no_youtube' }); break; }
    const counter = (await r2GetJSON(B, `uploads/${day}.json`)) || { n: 0 };
    if (counter.n >= maxUploads) { log(`uploads today ${counter.n}/${maxUploads}: the film waits for tomorrow`); break; }
    try {
      const desc = `${p.description}\n\n${C.descriptionExtra(p)}\n\n${C.disclosure}\n${C.site}`;
      const vid = await yt.upload(final, { title: p.title, description: desc, tags: [...(p.tags || []), ...C.tags], privacy: PRIVACY, lang: C.lang || 'en', categoryId: C.category, madeForKids: C.madeForKids });
      counter.n += 1;
      await r2PutJSON(B, `uploads/${day}.json`, counter);
      const thumbOk = await yt.setThumbnail(vid, readFileSync(thumb)).catch(() => false);
      if (C.playlist) { try { const pl = await yt.playlist(C.playlist.title, C.playlist.description); await yt.addToPlaylist(pl, vid); } catch (e) { log(`playlist: ${e.message}`); } }
      const st = await yt.status(vid);
      log(`youtube: ${vid} privacy=${st?.privacy} upload=${st?.upload} thumbnail=${thumbOk}`);
      if (PRIVACY !== 'private' && st?.privacy === 'private') log(`NOTE: asked for ${PRIVACY} but YouTube reports private (the API project may still be unaudited)`);
      await jobLog(day, id, { title: p.title, status: 'uploaded', youtube: vid, privacy: st?.privacy, seconds: q.seconds, source: p.source });
      report.push({ id, title: p.title, youtube: vid, privacy: st?.privacy, seconds: Math.round(q.seconds) });
      if (p.source) await r2PutJSON(B, `used/${p.source}.json`, { id, youtube: vid, time: now() });
      state.open = null; state.n += 1;
      await r2PutJSON(B, 'state.json', state);
    } catch (e) {
      log(`upload failed: ${e.message}`);
      await jobLog(day, id, { title: p.title, status: 'upload_failed', error: e.message.slice(0, 200) });
      if (e.reason === 'quotaExceeded' || e.reason === 'uploadLimitExceeded') break;
      throw e;
    }
  }
  writeFileSync(join(TMP, 'report.json'), JSON.stringify({ day, films: report, neurons: await neuronsToday() }, null, 2));
  log(`this run: ${report.length} film(s) · neurons today: ${await neuronsToday()}`);
}

main().catch((e) => {
  // Workers AI says so when the free daily allocation is used up (code 4006): that is a normal stop, not a failure.
  if (/daily free allocation|4006/.test(e.message)) { console.log(`stopped: the free Workers AI allocation for today is used up; the film continues next run`); return; }
  console.error(e.message); process.exit(1);
});
