// Film engine (free only): PLAN → GENERATE → ASSEMBLE → QUALITY CHECK → UPLOAD → VERIFY → LOG.
//
// • Script and scene paintings come from THIS repository's Cloudflare account, inside the FREE Workers AI allocation:
//   the account's REAL usage is read before every call and the run stops below BATAS_NEURON (default 9,000 of 10,000/day).
// • When that free allocation is used up, the scripts and pictures are made on Kaggle's free GPU instead (kaggle.mjs,
//   with this repository's own KAGGLE_API_TOKEN): open models only, Qwen2.5-7B-Instruct (Apache-2.0) and SDXL base 1.0
//   (CreativeML Open RAIL++-M). Nothing is paid for.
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
import { kaggleReady, kaggleRun } from './kaggle.mjs';

const C = CONFIG;
const BATAS = Math.min(Number(process.env.BATAS_NEURON || 9000), 9500);
const SCENES = Math.max(6, Math.min(24, Number(process.env.SCENES || C.scenes || 12)));
const SHOTS = Math.max(6, Math.min(30, Number(process.env.SHOTS || C.shots || 18)));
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
let spent = 0, base = null, cfOff = false;
const QUOTA = /daily free allocation|"code":4006/;
async function budget(need) {
  if (cfOff) return false;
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

const CARTOON_SCHEMA = { type: 'object', properties: { title: { type: 'string' }, logline: { type: 'string' }, description: { type: 'string' }, tags: { type: 'array', items: { type: 'string' } }, style: { type: 'string' },
  characters: { type: 'array', items: { type: 'object', properties: { name: { type: 'string' }, look: { type: 'string' } }, required: ['name', 'look'] } },
  scenes: { type: 'array', items: { type: 'object', properties: { narration: { type: 'string' }, visual: { type: 'string' }, cast: { type: 'array', items: { type: 'integer' } }, action: { type: 'string' } }, required: ['narration', 'visual', 'cast', 'action'] } } },
  required: ['title', 'logline', 'description', 'tags', 'style', 'characters', 'scenes'] };
const ACTIONS = ['walk_right', 'walk_left', 'enter_left', 'enter_right', 'bounce', 'jump', 'idle', 'talk'];

async function plan(id, n) {
  const ck = await r2GetJSON(B, `films/${id}/plan.json`);
  if (ck) return ck;
  const src = await C.source(n, { r2GetJSON: (k) => r2GetJSON(B, k) });
  if (!src) { log('no new source material left for a film'); return null; }
  if (!(await budget(600))) return null;
  const classic = `${C.brief(src, SCENES)}
Return JSON: {"title": "max 60 chars", "logline": "one sentence", "description": "3-4 sentences for YouTube", "tags": ["8-12 short tags"],
"style": "one consistent visual style for every scene (medium, palette, lighting)",
"scenes": [${SCENES} items: {"narration": "3-4 spoken sentences, 40-60 words, flowing from the previous scene", "visual": "what the picture shows: subject, setting, composition, mood; no text, no logos"}]}`;
  let cartoon = Boolean(C.cartoon);
  let user = cartoon ? `${C.brief(src, SCENES)}
This is an animated cartoon: the characters are drawn separately and move over painted backgrounds.
Return JSON: {"title": "max 60 chars", "logline": "one sentence", "description": "3-4 sentences for YouTube", "tags": ["8-12 short tags"],
"style": "one consistent background painting style",
"characters": [1 or 2 items: {"name": "invented name", "look": "full visual description of an ORIGINAL cartoon character: species or kind, body shape, colours, clothes, one special feature"}],
"scenes": [${SCENES} items: {"narration": "3-4 spoken sentences, 40-60 words, flowing from the previous scene", "visual": "the background place only, with NO characters in it: setting, time of day, objects, mood; no text", "cast": [indexes of the characters in this scene, 0 or 1, at least one], "action": "one of ${ACTIONS.join(', ')}"}]}` : `${C.brief(src, SCENES)}
Return JSON: {"title": "max 60 chars", "logline": "one sentence", "description": "3-4 sentences for YouTube", "tags": ["8-12 short tags"],
"style": "one consistent visual style for every scene (medium, palette, lighting)",
"scenes": [${SCENES} items: {"narration": "3-4 spoken sentences, 40-60 words, flowing from the previous scene", "visual": "what the picture shows: subject, setting, composition, mood; no text, no logos"}]}`;
  let out = null;
  for (let a = 0; a < 4 && !out; a += 1) {
    if (cartoon && a === 3) { log('cartoon script failed 3 times: this film is made as a narrated picture film'); cartoon = false; user = classic; }
    const raw = await aiText(TEXT, [{ role: 'system', content: C.system }, { role: 'user', content: user }], { max_tokens: 3500, temperature: a ? 0.6 : 0.8, response_format: { type: 'json_schema', json_schema: cartoon ? CARTOON_SCHEMA : SCHEMA } });
    try { out = parseJSON(raw); } catch (e) { log(`plan attempt ${a + 1}: ${e.message}`); }
    if (out && (!out.title || !Array.isArray(out.scenes) || out.scenes.length < 6)) { log(`plan attempt ${a + 1}: incomplete`); out = null; }
    if (out && cartoon && (!Array.isArray(out.characters) || !out.characters.length)) { log(`plan attempt ${a + 1}: no characters`); out = null; }
    if (out) {
      const words = out.scenes.slice(0, SCENES).map((s) => String(s.narration || '').split(/\s+/).filter(Boolean).length);
      const avg = words.reduce((x, y) => x + y, 0) / words.length;
      if (avg < 32 && a % 3 < 2) { log(`plan attempt ${a + 1}: narration too short (${avg.toFixed(0)} words a scene), asking again`); out = null; user += '\nIMPORTANT: every scene narration MUST be 40 to 60 words (3 or 4 full sentences). Short narration is rejected.'; }
    }
  }
  if (!out) throw new Error('plan: no valid script after 3 attempts');
  return savePlan(id, src, out, cartoon);
}

// Shared by both script makers (Workers AI above, Kaggle below): trims the script to the scene count and checks the cast.
async function savePlan(id, src, out, cartoon) {
  const nc = cartoon ? Math.min(2, out.characters.length) : 0;
  if (cartoon) out.characters = out.characters.slice(0, nc).map((c) => ({ name: String(c.name).trim(), look: String(c.look).trim() }));
  out.scenes = out.scenes.slice(0, SCENES).map((s, i) => {
    const sc = { i, narration: String(s.narration).trim(), visual: String(s.visual).trim() };
    if (cartoon) {
      const cast = [...new Set((Array.isArray(s.cast) ? s.cast : [0]).map(Number).filter((k) => k >= 0 && k < nc))];
      sc.cast = cast.length ? cast : [0];
      sc.action = ACTIONS.includes(s.action) ? s.action : ACTIONS[i % ACTIONS.length];
    }
    return sc;
  });
  const doc = { id, cartoon, source: src.ref, topic: src.topic, extra: src.extra || null, created: now(), ...out };
  await r2PutJSON(B, `films/${id}/plan.json`, doc);
  return doc;
}

// Cartoon characters: one picture per character on a plain background, cut out once per film (rembg, MIT, on the runner;
// a white colour key when rembg is missing). Saved in R2 so a continued film keeps the same characters.
function cutOut(rawFile, out) {
  try { execFileSync('rembg', ['i', rawFile, out], { stdio: ['ignore', 'ignore', 'inherit'] }); }
  catch { sh('ffmpeg', ['-y', '-v', 'error', '-i', rawFile, '-vf', 'colorkey=0xFFFFFF:0.12:0.08,format=rgba', out]); }
  // trim the empty border so the character's feet stand on the ground line
  try { execFileSync('python3', ['-c', 'import sys\nfrom PIL import Image\nim=Image.open(sys.argv[1]).convert("RGBA")\nb=im.getchannel("A").point(lambda v:255 if v>24 else 0).getbbox()\nif b: im.crop(b).save(sys.argv[1])', out]); } catch { /* keep the uncropped picture */ }
}

async function sprites(id, p) {
  for (let k = 0; k < p.characters.length; k += 1) {
    const out = join(TMP, `${id}-char${k}.png`);
    const got = await r2Get(B, `films/${id}/char${k}.png`);
    if (got) { writeFileSync(out, got); continue; }
    if (!(await budget(200))) return false;
    const c = p.characters[k];
    const raw = await aiImage(IMAGE, `${c.look}. Full body, standing, facing right, the whole character visible with space around it. ${C.characterStyle} Isolated on a plain pure white background, no ground, no shadow, no text.`, 768, 1024, seedOf(`${id}:char${k}`));
    const rawFile = join(TMP, `${id}-char${k}-raw.png`);
    writeFileSync(rawFile, raw);
    cutOut(rawFile, out);
    await r2Put(B, `films/${id}/char${k}.png`, readFileSync(out), 'image/png');
  }
  return true;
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
    const prompt = p.cartoon ? `${s.visual}. Empty background with no characters, no people and no animals. ${p.style}. ${C.imageRules}` : `${s.visual}. ${p.style}. ${C.imageRules}`;
    const png = await aiImage(IMAGE, prompt, 1344, 768, seedOf(`${id}:${s.i}`));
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
    let drawn = false;
    if (p.cartoon) { try { cartoonShot(id, p, s, img, mp3, out, d, zoom); drawn = true; } catch (e) { log(`scene ${s.i + 1}: cartoon shot failed, plain shot instead`); } }
    if (!drawn) sh('ffmpeg', ['-y', '-loop', '1', '-i', img, '-i', mp3, '-filter_complex',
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

// One animated shot: the painted background drifts slowly while the cut-out characters walk, hop, bounce or sway on it
// (cut-out animation, the way many TV cartoons are made), with squash-and-stretch and a waddle so they feel alive.
function cartoonShot(id, p, s, img, mp3, out, d, zoom) {
  const W = 1920, ground = 1010, ch = 560;
  const inputs = ['-y', '-loop', '1', '-i', img, '-i', mp3];
  const g = [`[0:v]scale=3840:-2:flags=lanczos,${zoom},format=rgba[bg0]`];
  const slots = s.cast.length === 1 ? [0.5] : [0.3, 0.68];
  let last = 'bg0';
  s.cast.forEach((k, j) => {
    inputs.push('-loop', '1', '-i', join(TMP, `${id}-char${k}.png`));
    const a = s.action, x0 = slots[j];
    const flip = a === 'walk_left' || a === 'enter_right' ? ',hflip' : '';
    const wob = a.startsWith('walk') || a.startsWith('enter') ? 0.06 : a === 'talk' ? 0.025 : 0.015;
    const sq = a === 'bounce' || a === 'jump' ? 0.06 : 0.025;
    const sp = a === 'bounce' ? 9 : a === 'jump' ? 5 : a === 'talk' ? 7 : 4;
    g.push(`[${2 + j}:v]format=rgba,scale=-1:${ch},scale=w='iw*(1-${sq / 2}*sin(${sp * 2}*t))':h='ih*(1+${sq}*sin(${sp * 2}*t))':eval=frame,rotate=a='${wob}*sin(${sp}*t)':c=none:ow='hypot(iw,ih)':oh='hypot(iw,ih)'${flip}[c${j}]`);
    const T = d.toFixed(2);
    const cx = (f) => `(${W}*${f}-w/2)`;
    let x, y;
    const base = `(${ground}-h)`;
    if (a === 'walk_right') x = `${cx(Math.max(0.12, x0 - 0.25))}+${(0.5 * W * 0.5).toFixed(0)}*t/${T}`;
    else if (a === 'walk_left') x = `${cx(Math.min(0.88, x0 + 0.25))}-${(0.5 * W * 0.5).toFixed(0)}*t/${T}`;
    else if (a === 'enter_left') x = `if(lt(t,2.2),-w+(${cx(x0)}+w)*t/2.2,${cx(x0)})`;
    else if (a === 'enter_right') x = `if(lt(t,2.2),${W}-(${W}-${cx(x0)})*t/2.2,${cx(x0)})`;
    else x = `${cx(x0)}+12*sin(1.3*t+${j})`;
    if (a === 'jump') y = `${base}-150*abs(sin(2.6*t+${j}))`;
    else if (a === 'bounce') y = `${base}-45*abs(sin(${sp}*t+${j}))`;
    else if (a.startsWith('walk') || a.startsWith('enter')) y = `${base}-22*abs(sin(7*t+${j}))`;
    else y = `${base}-6*abs(sin(2.2*t+${j}))`;
    g.push(`[${last}][c${j}]overlay=x='${x}':y='${y}':eval=frame:shortest=1[o${j}]`);
    last = `o${j}`;
  });
  g.push(`[${last}]fade=t=in:st=0:d=0.5,fade=t=out:st=${(d - 0.5).toFixed(2)}:d=0.5,format=yuv420p[v]`);
  g.push(`[1:a]adelay=400|400,apad=pad_dur=1.2,afade=t=out:st=${(d - 0.5).toFixed(2)}:d=0.5[a]`);
  sh('ffmpeg', [...inputs, '-filter_complex', g.join(';'), '-map', '[v]', '-map', '[a]', '-t', d.toFixed(2), '-r', '30', '-c:v', 'libx264', '-preset', 'medium', '-crf', '20', '-c:a', 'aac', '-b:a', '160k', '-ar', '44100', '-ac', '2', out]);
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
  // Owner, 22 Dec 2026: every film on the channel is public. Anything else on the channel that is not, is switched too.
  if (PRIVACY === 'public') {
    try {
      for (const v of await yt.allUploads()) {
        log(`channel video ${v.id} "${v.title}": ${v.privacy}, ${v.upload}${v.reason ? `, ${v.reason}` : ''}${v.madeForKids ? ', made for kids' : ''}`);
        if (v.privacy !== 'public' && v.upload === 'processed' && !todo.some((t) => t.id === v.id)) todo.push({ id: v.id });
      }
    } catch (e) { log(`channel list: ${e.message}`); }
  }
  for (const t of todo) {
    try {
      const now2 = await yt.setPrivacy(t.id, PRIVACY, C.madeForKids);
      log(`published ${t.id}: ${now2}`);
      if (t.key) await r2PutJSON(B, t.key, { ...t.e, privacy: now2 });
      if (t.legacy) { legacy[t.id] = now2; await r2PutJSON(B, 'legacy-privacy.json', legacy); }
    } catch (e) { log(`publish ${t.id}: ${e.message}`); if (e.reason === 'quotaExceeded') break; }
  }
}

// Kaggle path: makes the next films' scripts and pictures on Kaggle's free GPU in one session, then stores them as the
// same R2 checkpoints the Workers AI path writes, so the rest of the engine (voice, ffmpeg, upload) runs unchanged.
async function kagglePrefill(count, day) {
  const state = (await r2GetJSON(B, 'state.json')) || { n: 0, open: null, ready: [] };
  state.ready = state.ready || [];
  const jobs = [];
  const base = { system: C.system, imageRules: C.imageRules, characterStyle: C.characterStyle || '', scenes: SCENES, actions: ACTIONS };
  // a film that stopped half-way keeps its script and finished pictures: Kaggle paints only what is missing
  for (const id of [state.open, ...state.ready].filter(Boolean)) {
    const p = await r2GetJSON(B, `films/${id}/plan.json`);
    if (!p) continue;
    const scenes = [];
    for (const s of p.scenes) if (!(await r2Get(B, `films/${id}/s${s.i}.png`))) scenes.push(s.i);
    const chars = [];
    if (p.cartoon) for (let k = 0; k < p.characters.length; k += 1) if (!(await r2Get(B, `films/${id}/char${k}.png`))) chars.push(k);
    if (scenes.length || chars.length) jobs.push({ ...base, id, cartoon: Boolean(p.cartoon), plan: p, scenesNeeded: scenes, charsNeeded: chars });
  }
  const taken = new Set();
  let n = state.n + [state.open, ...state.ready].filter(Boolean).length;
  for (let tries = 0; jobs.filter((j) => !j.plan).length < count && tries < count * 3; tries += 1, n += 1) {
    const src = await C.source(n, { r2GetJSON: (k) => r2GetJSON(B, k) });
    if (!src) break;
    if (src.ref && taken.has(src.ref)) continue;
    if (src.ref) taken.add(src.ref);
    const cartoon = Boolean(C.cartoon);
    const id = `${C.prefix}-${day.replace(/-/g, '')}-${sha(`${Date.now()}${Math.random()}`).slice(0, 6).toUpperCase()}`;
    const brief = C.brief(src, SCENES);
    const user = cartoon ? `${brief}
This is an animated cartoon: the characters are drawn separately and move over painted backgrounds.
Return JSON only: {"title": "max 60 chars", "logline": "one sentence", "description": "3-4 sentences for YouTube", "tags": ["8-12 short tags"], "style": "one consistent background painting style", "characters": [1 or 2 items: {"name": "invented name", "look": "full visual description of an ORIGINAL cartoon character: species or kind, body shape, colours, clothes, one special feature"}], "scenes": [${SCENES} items: {"narration": "3-4 spoken sentences, 40-60 words, flowing from the previous scene", "visual": "the background place only, with NO characters in it: setting, time of day, objects, mood; no text", "cast": [indexes of the characters in this scene, 0 or 1, at least one], "action": "one of ${ACTIONS.join(', ')}"}]}` : `${brief}
Return JSON only: {"title": "max 60 chars", "logline": "one sentence", "description": "3-4 sentences for YouTube", "tags": ["8-12 short tags"], "style": "one consistent visual style for every scene (medium, palette, lighting)", "scenes": [${SCENES} items: {"narration": "3-4 spoken sentences, 40-60 words, flowing from the previous scene", "visual": "what the picture shows: subject, setting, composition, mood; no text, no logos"}]}`;
    jobs.push({ ...base, id, cartoon, user, src });
  }
  if (!jobs.length) { log('kaggle: nothing to make'); return 0; }
  log(`kaggle: ${jobs.length} film(s) go to a Kaggle GPU session (${jobs.filter((j) => j.plan).length} to finish, ${jobs.filter((j) => !j.plan).length} new)`);
  const outDir = await kaggleRun(`${C.key}`, jobs.map(({ src, ...j }) => j), TMP, log);
  let made = 0;
  for (const j of jobs) {
    const dir = join(outDir, j.id);
    let p = j.plan;
    if (!p) {
      let out = null;
      try { out = JSON.parse(readFileSync(join(dir, 'plan.json'), 'utf8')); } catch { log(`kaggle: no script came back for ${j.id}`); continue; }
      if (!out?.title || !Array.isArray(out.scenes) || out.scenes.length < 6 || (j.cartoon && !out.characters?.length)) { log(`kaggle: the script for ${j.id} is incomplete`); continue; }
      p = await savePlan(j.id, j.src, out, j.cartoon);
    }
    let complete = true;
    for (const s of p.scenes) {
      if (await r2Get(B, `films/${j.id}/s${s.i}.png`)) continue;
      try { await r2Put(B, `films/${j.id}/s${s.i}.png`, readFileSync(join(dir, `s${s.i}.png`)), 'image/png'); } catch { complete = false; }
    }
    if (p.cartoon) for (let k = 0; k < p.characters.length; k += 1) {
      if (await r2Get(B, `films/${j.id}/char${k}.png`)) continue;
      const raw = join(dir, `char${k}.png`), cut = join(TMP, `${j.id}-char${k}.png`);
      try { readFileSync(raw); } catch { complete = false; continue; }
      cutOut(raw, cut);
      await r2Put(B, `films/${j.id}/char${k}.png`, readFileSync(cut), 'image/png');
    }
    if (!complete) log(`kaggle: some pictures for ${j.id} did not come back; the next Kaggle session paints only those`);
    const st = (await r2GetJSON(B, 'state.json')) || { n: 0, open: null, ready: [] };
    st.ready = st.ready || [];
    if (st.open !== j.id && !st.ready.includes(j.id)) { if (complete) st.ready.unshift(j.id); else st.ready.push(j.id); await r2PutJSON(B, 'state.json', st); }
    if (complete) { made += 1; log(`kaggle: ${j.id} ready: ${p.title}`); }
  }
  return made;
}

const jobLog = (day, id, doc) => r2PutJSON(B, `log/${day}/${id}.json`, { id, ...doc, time: now() });

// Makes and uploads films until `limit` are done or something stops it. Returns why it stopped:
// 'done', 'quota' (free Workers AI allocation used up), 'uploads' (YouTube daily limit), 'youtube' (no channel), 'nosource'.
async function produce(limit, ch, day, maxUploads, report) {
  const start = report.length;
  const skipped = new Set();
  try {
    while (report.length - start < limit) {
      const state = (await r2GetJSON(B, 'state.json')) || { n: 0, open: null, ready: [] };
      // A film that is finished but waited for the quota goes first.
      state.ready = state.ready || [];
      if (!state.open && state.ready.length) { state.open = state.ready.shift(); await r2PutJSON(B, 'state.json', state); }
      const id = state.open || `${C.prefix}-${day.replace(/-/g, '')}-${sha(`${Date.now()}${Math.random()}`).slice(0, 6).toUpperCase()}`;
      const p = await plan(id, state.n);
      if (!p) return cfOff || spent > 0 || (await neuronsToday()) + 600 > BATAS ? 'quota' : 'nosource';
      if (!state.open) { state.open = id; await r2PutJSON(B, 'state.json', state); }
      log(`film ${id}: ${p.title} (${p.scenes.length} scenes)`);
      let done = true;
      if (p.cartoon) {
        let ok = false;
        try { ok = await sprites(id, p); } catch (e) { if (QUOTA.test(e.message)) throw e; log(`characters failed (${e.message.slice(0, 120)}): this film is made as a narrated picture film`); p.cartoon = false; ok = true; await r2PutJSON(B, `films/${id}/plan.json`, p); }
        if (!ok) done = false;
      }
      if (done) for (const s of p.scenes) { if (!(await scene(id, p, s))) { done = false; break; } log(`  scene ${s.i + 1}/${p.scenes.length}`); }
      if (!done && cfOff && !skipped.has(id)) {
        // a film still missing pictures waits at the back of the queue; finished films go first
        skipped.add(id); state.open = null; state.ready.push(id); await r2PutJSON(B, 'state.json', state);
        log(`film ${id} is still missing pictures: it waits for the next Kaggle session`); continue;
      }
      if (!done) { log('AI allocation reached: the film continues from the last finished scene'); return 'quota'; }
      const { final, thumb } = assemble(id, p);
      const q = check(final, p.scenes.length);
      if (!q.ok) { log(`quality: ${q.problems.join('; ')}`); await jobLog(day, id, { title: p.title, status: 'quality_failed', problems: q.problems }); state.open = null; state.n += 1; await r2PutJSON(B, 'state.json', state); continue; }
      log(`assembled ${Math.round(q.seconds)} s`);
      if (!ch) { await jobLog(day, id, { title: p.title, status: 'ready_no_youtube', seconds: q.seconds }); report.push({ id, title: p.title, status: 'ready_no_youtube' }); return 'youtube'; }
      const counter = (await r2GetJSON(B, `uploads/${day}.json`)) || { n: 0 };
      if (counter.n >= maxUploads) { log(`uploads today ${counter.n}/${maxUploads}: the film waits for tomorrow`); return 'uploads'; }
      try {
        const desc = `${p.description}\n\n${C.descriptionExtra(p)}\n\n${C.disclosure}\n${C.site}`;
        const vid = await yt.upload(final, { title: p.title, description: desc, tags: [...(p.tags || []), ...C.tags], privacy: PRIVACY, lang: C.lang || 'en', categoryId: C.category, madeForKids: C.madeForKids });
        counter.n += 1;
        await r2PutJSON(B, `uploads/${day}.json`, counter);
        const thumbOk = await yt.setThumbnail(vid, readFileSync(thumb)).catch((e) => { log(e.message); return false; });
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
        if (e.reason === 'quotaExceeded' || e.reason === 'uploadLimitExceeded') return 'uploads';
        throw e;
      }
    }
  } catch (e) {
    if (QUOTA.test(e.message)) { log(`Workers AI: the free allocation for today is used up (${e.message.slice(0, 120)})`); return 'quota'; }
    throw e;
  }
  return 'done';
}

// ── Animated cartoon episodes (owner, 22 Dec 2026: "bikin film kartun ... yg bergerak") ────────────────────────────
// The whole episode (script, keyframes, moving shots, voices, music) is made in one private notebook on Kaggle's free
// GPU (episode_gen.py); the runner adds the title and end cards at 1920x1080 and uploads. One episode a channel a day,
// so the shared free GPU hours last the week. Free only: if Kaggle is refused or out of hours, the day is skipped.
// Upload of a finished episode (animated or long), with the channel's description layout and hashtags.
async function publishEpisode(day, id, p, src, final, thumb, q, ch, report) {
  if (!ch) { await jobLog(day, id, { title: p.title, status: 'ready_no_youtube', seconds: q.seconds }); return; }
  const doc = { ...p, logline: p.description?.split(/(?<=\.)\s/)[0] || '', extra: src.extra || null };
  const desc = `${p.description}\n\n${C.descriptionExtra(doc)}\n\n${C.disclosure}\n${C.site}\n\n${C.tags.slice(0, 5).map((t) => `#${t.replace(/[^\p{L}\p{N}]+/gu, '')}`).join(' ')}`;
  const vid = await yt.upload(final, { title: p.title, description: desc, tags: [...new Set([...(p.tags || []), ...C.tags])].slice(0, 25), privacy: PRIVACY, lang: C.lang || 'en', categoryId: C.category, madeForKids: C.madeForKids });
  const counter = (await r2GetJSON(B, `uploads/${day}.json`)) || { n: 0 }; counter.n += 1; await r2PutJSON(B, `uploads/${day}.json`, counter);
  const thumbOk = await yt.setThumbnail(vid, readFileSync(thumb)).catch((e) => { log(e.message); return false; });
  if (C.playlist) { try { const pl = await yt.playlist(C.playlist.title, C.playlist.description); await yt.addToPlaylist(pl, vid); } catch (e) { log(`playlist: ${e.message}`); } }
  const st = await yt.status(vid);
  log(`youtube: ${vid} privacy=${st?.privacy} upload=${st?.upload} thumbnail=${thumbOk}`);
  await jobLog(day, id, { title: p.title, status: 'uploaded', youtube: vid, privacy: st?.privacy, seconds: q.seconds, source: src.ref, animated: true, long: Boolean(p.beats) });
  if (src.ref) await r2PutJSON(B, `used/${src.ref}.json`, { id, youtube: vid, time: now() });
  report.push({ id, title: p.title, youtube: vid, privacy: st?.privacy, seconds: Math.round(q.seconds) });
}

async function animated(ch, day, maxUploads, report) {
  const perDay = Number(process.env.EPISODES_PER_DAY || C.episodesPerDay || 1);
  const done = (await r2GetJSON(B, `anim/${day}.json`)) || { n: 0 };
  if (done.n >= perDay) { log(`animated: ${done.n}/${perDay} episode(s) already made today`); return; }
  if (!kaggleReady()) { log('animated: KAGGLE_API_TOKEN is not set in this repository; nothing is made'); return; }
  if (ch) { const counter = (await r2GetJSON(B, `uploads/${day}.json`)) || { n: 0 }; if (counter.n >= maxUploads) { log('uploads today reached the limit'); return; } }
  const state = (await r2GetJSON(B, 'state.json')) || { n: 0, open: null, ready: [] };
  const src = await C.source(state.n, { r2GetJSON: (k) => r2GetJSON(B, k) });
  if (!src) { log('no new source material left for an episode'); return; }
  const id = `${C.prefix}-${day.replace(/-/g, '')}-${sha(`${Date.now()}${Math.random()}`).slice(0, 6).toUpperCase()}`;
  const job = { id, brief: C.animBrief ? C.animBrief(src) : C.brief(src, SHOTS), system: C.system, cast: C.cast || [], voices: C.voices, style: C.animStyle, shots: SHOTS, music: C.music ?? 0.18 };
  log(`animated: episode ${id} goes to a Kaggle GPU session (${SHOTS} shots, ${(C.cast || []).map((c) => c.key).join(' and ') || 'narrator'})`);
  const outDir = await kaggleRun(C.key, [job], TMP, log, 'episode_gen.py');
  const d = join(outDir, id);
  let p;
  try { p = JSON.parse(readFileSync(join(d, 'plan.json'), 'utf8')); readFileSync(join(d, 'episode.mp4')); } catch { log('animated: no episode came back from Kaggle; trying again next run'); return; }
  const W = 1920, H = 1080, K = C.colors, title = join(TMP, `${id}-title.mp4`), end = join(TMP, `${id}-end.mp4`), body = join(TMP, `${id}-body.mp4`), final = join(TMP, `${id}.mp4`);
  const card = (out, secs, vf) => sh('ffmpeg', ['-y', '-v', 'error', '-f', 'lavfi', '-i', `color=c=${K.bg}:s=${W}x${H}:d=${secs}:r=24`, '-f', 'lavfi', '-i', 'anullsrc=r=44100:cl=stereo', '-t', String(secs), '-vf', vf, '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-ar', '44100', '-ac', '2', '-shortest', out]);
  card(title, 4, `drawtext=text='${esc(p.title)}':fontcolor=${K.title}:fontsize=80:x=(w-tw)/2:y=(h-th)/2-30,drawtext=text='${esc(C.label)}':fontcolor=${K.sub}:fontsize=34:x=(w-tw)/2:y=(h/2)+70`);
  const [l1, l2] = C.endLines;
  card(end, 5, `drawtext=text='${esc(p.title)}':fontcolor=${K.title}:fontsize=56:x=(w-tw)/2:y=h/2-90,drawtext=text='${esc(l1)}':fontcolor=0xEFE7D8:fontsize=36:x=(w-tw)/2:y=h/2,drawtext=text='${esc(l2)}':fontcolor=${K.sub}:fontsize=28:x=(w-tw)/2:y=h/2+70`);
  sh('ffmpeg', ['-y', '-v', 'error', '-i', join(d, 'episode.mp4'), '-vf', `scale=${W}:${H}:flags=lanczos,fps=24`, '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-crf', '20', '-c:a', 'aac', '-ar', '44100', '-ac', '2', body]);
  const list = join(TMP, `${id}-list.txt`);
  writeFileSync(list, [title, body, end].map((f) => `file '${f}'`).join('\n'));
  sh('ffmpeg', ['-y', '-v', 'error', '-f', 'concat', '-safe', '0', '-i', list, '-c', 'copy', '-movflags', '+faststart', final]);
  const thumb = join(TMP, `${id}-thumb.jpg`);
  sh('ffmpeg', ['-y', '-v', 'error', '-i', join(d, 'thumb.png'), '-vf', `scale=1280:720:force_original_aspect_ratio=increase,crop=1280:720,drawbox=y=ih-210:w=iw:h=210:color=black@0.55:t=fill,drawtext=text='${esc(p.title)}':fontcolor=${K.title}:fontsize=60:x=60:y=h-150`, '-frames:v', '1', '-q:v', '3', thumb]);
  const q = check(final, 3);
  if (!q.ok) { log(`quality: ${q.problems.join('; ')}`); await jobLog(day, id, { title: p.title, status: 'quality_failed', problems: q.problems }); return; }
  log(`animated: ${p.title}, ${Math.round(q.seconds)} s`);
  await r2PutJSON(B, `films/${id}/plan.json`, { id, animated: true, source: src.ref, topic: src.topic, extra: src.extra || null, created: now(), ...p });
  await r2Put(B, `films/${id}/s0.png`, readFileSync(join(d, 'thumb.png')), 'image/png');
  done.n += 1; await r2PutJSON(B, `anim/${day}.json`, done);
  state.n += 1; await r2PutJSON(B, 'state.json', state);
  await publishEpisode(day, id, p, src, final, thumb, q, ch, report);
}

// ── Long films, about 10 minutes (owner, 23 Dec 2026: smoother pictures, speech that does not break, a theme) ─────
// Kaggle's free GPU writes the film (outline, then each chapter) and paints one picture per beat plus a few 2-second
// moving clips (long_gen.py). The runner makes one continuous narration (Piper, beats joined with short natural
// pauses), gives every picture a slow, smooth camera move timed to its narration, blends each moving clip into its
// picture, adds subtitles, a quiet music bed and the title and end cards, then uploads. One long film a channel a day.
// Motion calculator: turns the motion director's plan for a beat (move, focus point, speed) into one smooth camera
// path. Every move eases in and out (smoothstep), stays small (at most about 12% zoom or 10% of the width of travel
// over the whole beat) so nothing judders at 25 frames a second, works on a 3840-wide copy of the picture so the
// path moves in sub-pixel steps on screen, and is centred on the subject. A beat that ends in a moving clip finishes
// on the full picture, which is the clip's first frame, so the picture turns into the clip without a jump.
function camera(cam, frames, endsFull, prevMove) {
  const N = Math.max(2, frames - 1);
  const e = `(3*pow(on/${N},2)-2*pow(on/${N},3))`;        // eased 0 → 1
  let { move = 'drift', focus = [0.5, 0.5], speed = 'slow' } = cam || {};
  const opposite = { pan_left: 'pan_right', pan_right: 'pan_left', tilt_up: 'tilt_down', tilt_down: 'tilt_up' };
  if (opposite[move] && opposite[move] === prevMove) move = 'drift';   // never swing straight back
  if (endsFull) move = 'pull_out';
  const k = speed === 'medium' ? 1 : 0.7;
  const dz = (0.12 * k).toFixed(3), tr = (0.10 * k).toFixed(3);
  const [fx, fy] = focus.map((v) => Math.min(0.85, Math.max(0.15, Number(v) || 0.5)));
  // x/y keep the focus point at the same place on screen while zooming, clamped to the picture
  const cx = (z) => `max(0,min(iw-iw/(${z}),${fx}*iw-(iw/(${z}))/2))`;
  const cy = (z) => `max(0,min(ih-ih/(${z}),${fy}*ih-(ih/(${z}))/2))`;
  let z, x, y;
  switch (move) {
    case 'push_in': z = `1.02+${dz}*${e}`; x = cx('zoom'); y = cy('zoom'); break;
    case 'pull_out': z = endsFull ? `1+${dz}*(1-${e})` : `1.02+${dz}*(1-${e})`; x = endsFull ? `(iw-iw/zoom)*${fx}*(1-${e})` : cx('zoom'); y = endsFull ? `(ih-ih/zoom)*${fy}*(1-${e})` : cy('zoom'); break;
    case 'pan_left': z = '1.14'; x = `(iw-iw/zoom)*(0.5+${tr}*4*(0.5-${e}))`; y = cy('zoom'); break;
    case 'pan_right': z = '1.14'; x = `(iw-iw/zoom)*(0.5-${tr}*4*(0.5-${e}))`; y = cy('zoom'); break;
    case 'tilt_up': z = '1.14'; x = cx('zoom'); y = `(ih-ih/zoom)*(0.5+${tr}*4*(0.5-${e}))`; break;
    case 'tilt_down': z = '1.14'; x = cx('zoom'); y = `(ih-ih/zoom)*(0.5-${tr}*4*(0.5-${e}))`; break;
    case 'hold': z = `1.04+0.015*${e}`; x = cx('zoom'); y = cy('zoom'); break;
    default: z = `1.06+0.03*${e}`; x = `(iw-iw/zoom)*(0.46+0.08*${e})`; y = cy('zoom');
  }
  return { expr: `z='${z}':x='${x}':y='${y}'`, move };
}

async function longFilm(ch, day, maxUploads, report) {
  const perDay = Number(process.env.EPISODES_PER_DAY || C.episodesPerDay || 2);
  const done = (await r2GetJSON(B, `anim/${day}.json`)) || { n: 0 };
  if (done.n >= perDay) { log(`long film: ${done.n}/${perDay} already made today`); return; }
  if (!kaggleReady()) { log('long film: KAGGLE_API_TOKEN is not set in this repository; nothing is made'); return; }
  if (ch) { const counter = (await r2GetJSON(B, `uploads/${day}.json`)) || { n: 0 }; if (counter.n >= maxUploads) { log('uploads today reached the limit'); return; } }
  const state = (await r2GetJSON(B, 'state.json')) || { n: 0, open: null, ready: [] };
  const src = await C.source(state.n, { r2GetJSON: (k) => r2GetJSON(B, k) });
  if (!src) { log('no new source material left for a film'); return; }
  const themes = C.themes || ['kindness'];
  const theme = themes[(state.n + Math.floor(Date.parse(day) / 864e5)) % themes.length];
  const id = `${C.prefix}-${day.replace(/-/g, '')}-${sha(`${Date.now()}${Math.random()}`).slice(0, 6).toUpperCase()}`;
  const minutes = Number(process.env.MINUTES || C.minutes || 10);
  const chapters = Math.max(3, Math.round(minutes)), beats = 5;
  // a series: one story of about an hour told in parts of about 10 minutes, one part a film (owner, 24 Dec 2026)
  let series = C.seriesParts ? await r2GetJSON(B, 'series.json') : null;
  if (series && series.part >= (series.parts || []).length) series = null;
  const job = { id, brief: C.longBrief ? C.longBrief(src) : C.animBrief(src), theme: series?.theme || theme, system: C.system, cast: C.cast || [], style: C.animStyle, minutes, chapters, beats,
    clips: Number(process.env.CLIPS || C.clips || 12), series, series_parts: C.seriesParts || 0, gpu_minutes: Number(process.env.GPU_MINUTES || 170) };
  log(`long film: ${id}, theme "${theme}", about ${minutes} minutes (${chapters} chapters x ${beats} beats) goes to a Kaggle GPU session`);
  const outDir = await kaggleRun(C.key, [job], TMP, log, 'long_gen.py');
  const d = join(outDir, id);
  let p;
  try { p = JSON.parse(readFileSync(join(d, 'plan.json'), 'utf8')); } catch { log('long film: no script came back from Kaggle; trying again next run'); return; }
  const beatsOk = p.beats.map((b, i) => ({ ...b, i })).filter((b) => { try { readFileSync(join(d, `b${b.i}.png`)); return true; } catch { return false; } });
  if (beatsOk.length < 8) { log(`long film: only ${beatsOk.length} pictures came back; trying again next run`); return; }
  const W = 1920, H = 1080, FPS = 25, K = C.colors, GAP = 0.45;
  const parts = [], cues = [];
  let t = 4; // after the title card
  let prevMove = 'none';
  for (const b of beatsOk) {
    const wav = join(TMP, `${id}-n${b.i}.wav`), aud = join(TMP, `${id}-n${b.i}.m4a`), seg = join(TMP, `${id}-s${b.i}.mp4`);
    execFileSync('python3', ['-m', 'piper', '--model', VOICE, '--output_file', wav, '--length_scale', String(C.pace || 1.05), '--sentence_silence', '0.3'], { input: b.narration, stdio: ['pipe', 'ignore', 'inherit'] });
    const D = dur(wav) + GAP;
    sh('ffmpeg', ['-y', '-v', 'error', '-i', wav, '-af', `highpass=f=70,acompressor=threshold=-18dB:ratio=3,loudnorm=I=-16:TP=-1.5,apad=whole_dur=${D.toFixed(3)}`, '-ar', '44100', '-ac', '2', '-c:a', 'aac', '-b:a', '160k', aud]);
    let clip = null;
    try { readFileSync(join(d, `c${b.i}.mp4`)); clip = join(d, `c${b.i}.mp4`); } catch { /* picture only */ }
    const cd = clip ? Math.min(dur(clip), 3.9) : 0;
    const useClip = clip && D > cd + 2.5;
    const still = useClip ? D - cd : D;
    const frames = Math.ceil(still * FPS);
    const cm = camera(b.cam, frames, useClip, prevMove); prevMove = cm.move;
    const kb = `[0:v]scale=3840:-2:flags=lanczos,zoompan=${cm.expr}:d=${frames}:s=${W}x${H}:fps=${FPS},setsar=1,format=yuv420p`;
    if (useClip) {
      // the camera ends on the full picture, which is the clip's first frame: the picture starts to move with no jump.
      // The clip keeps its own 25 frames a second (no frame blending, which made motion look smeared).
      sh('ffmpeg', ['-y', '-v', 'error', '-i', join(d, `b${b.i}.png`), '-i', clip, '-i', aud, '-filter_complex',
        `${kb},trim=duration=${still.toFixed(3)},setpts=PTS-STARTPTS[k];[1:v]trim=duration=${cd.toFixed(3)},setpts=PTS-STARTPTS,fps=${FPS},scale=${W}:${H}:flags=lanczos,unsharp=5:5:0.6:5:5:0.0,setsar=1,format=yuv420p[c];[k][c]concat=n=2:v=1:a=0,trim=duration=${D.toFixed(3)}[v]`,
        '-map', '[v]', '-map', '2:a', '-t', D.toFixed(3), '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '19', '-r', String(FPS), '-c:a', 'copy', seg]);
      b.clip = true;
    } else {
      sh('ffmpeg', ['-y', '-v', 'error', '-i', join(d, `b${b.i}.png`), '-i', aud, '-filter_complex', `${kb}[v]`, '-map', '[v]', '-map', '1:a', '-t', D.toFixed(3), '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '19', '-r', String(FPS), '-c:a', 'copy', seg]);
      b.clip = false;
    }
    const real = dur(seg);
    cues.push(`Dialogue: 0,${ts(t + 0.1)},${ts(t + real - GAP)},Default,${assText(b.narration)}`);
    t += real;
    parts.push(seg);
  }
  const title = join(TMP, `${id}-title.mp4`), end = join(TMP, `${id}-end.mp4`);
  const card = (out, secs, vf) => sh('ffmpeg', ['-y', '-v', 'error', '-f', 'lavfi', '-i', `color=c=${K.bg}:s=${W}x${H}:d=${secs}:r=${FPS}`, '-f', 'lavfi', '-i', 'anullsrc=r=44100:cl=stereo', '-t', String(secs), '-vf', vf, '-c:v', 'libx264', '-preset', 'veryfast', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-b:a', '160k', '-shortest', out]);
  card(title, 4, `drawtext=text='${esc(p.title)}':fontcolor=${K.title}:fontsize=76:x=(w-tw)/2:y=(h-th)/2-30,drawtext=text='${esc(C.label)}':fontcolor=${K.sub}:fontsize=34:x=(w-tw)/2:y=(h/2)+70`);
  const [l1, l2] = C.endLines;
  card(end, 6, `drawtext=text='${esc(p.title)}':fontcolor=${K.title}:fontsize=56:x=(w-tw)/2:y=h/2-90,drawtext=text='${esc(l1)}':fontcolor=0xEFE7D8:fontsize=36:x=(w-tw)/2:y=h/2,drawtext=text='${esc(l2)}':fontcolor=${K.sub}:fontsize=28:x=(w-tw)/2:y=h/2+70`);
  const list = join(TMP, `${id}-list.txt`), raw = join(TMP, `${id}-raw.mp4`), final = join(TMP, `${id}.mp4`), ass = join(TMP, `${id}.ass`);
  writeFileSync(list, [title, ...parts, end].map((f) => `file '${f}'`).join('\n'));
  sh('ffmpeg', ['-y', '-v', 'error', '-f', 'concat', '-safe', '0', '-i', list, '-c', 'copy', raw]);
  writeFileSync(ass, ['[Script Info]', 'ScriptType: v4.00+', `PlayResX: ${W}`, `PlayResY: ${H}`, '', '[V4+ Styles]',
    'Format: Name, Fontname, Fontsize, PrimaryColour, OutlineColour, BackColour, Bold, Italic, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV',
    `Style: Default,DejaVu Sans,${C.subSize || 42},&H00F2EEE6,&H64000000,&H64000000,0,0,1,2,1,2,160,160,60`, '', '[Events]', 'Format: Layer, Start, End, Style, Text', ...cues, ''].join('\n'));
  // a quiet, steady music bed (a soft chord synthesised by ffmpeg, no outside recording) under the whole film
  const total = dur(raw);
  sh('ffmpeg', ['-y', '-v', 'error', '-i', raw, '-f', 'lavfi', '-i', `aevalsrc='0.05*sin(2*PI*220*t)*(0.6+0.4*sin(2*PI*0.1*t))+0.04*sin(2*PI*277.18*t)*(0.6+0.4*sin(2*PI*0.13*t))+0.04*sin(2*PI*329.63*t)*(0.6+0.4*sin(2*PI*0.07*t))':s=44100:d=${Math.ceil(total)}`,
    '-filter_complex', `[0:v]ass=${ass}[v];[1:a]volume=${C.music ?? 0.5},aformat=channel_layouts=stereo,afade=t=in:d=3,afade=t=out:st=${Math.max(0, total - 4).toFixed(1)}:d=4[m];[0:a][m]amix=inputs=2:duration=first:normalize=0[a]`,
    '-map', '[v]', '-map', '[a]', '-c:v', 'libx264', '-preset', 'medium', '-crf', '20', '-c:a', 'aac', '-b:a', '160k', '-movflags', '+faststart', final]);
  const thumb = join(TMP, `${id}-thumb.jpg`);
  sh('ffmpeg', ['-y', '-v', 'error', '-i', join(d, `b${beatsOk[0].i}.png`), '-vf', `scale=1280:720:force_original_aspect_ratio=increase,crop=1280:720,drawbox=y=ih-210:w=iw:h=210:color=black@0.55:t=fill,drawtext=text='${esc(p.title)}':fontcolor=${K.title}:fontsize=60:x=60:y=h-150`, '-frames:v', '1', '-q:v', '3', thumb]);
  const q = check(final, 20);
  if (!q.ok) { log(`quality: ${q.problems.join('; ')}`); await jobLog(day, id, { title: p.title, status: 'quality_failed', problems: q.problems }); return; }
  log(`long film: ${p.title}, ${Math.round(q.seconds)} s, theme ${theme}, ${beatsOk.length} pictures, ${beatsOk.filter((b) => b.clip).length} moving clips`);
  await r2PutJSON(B, `films/${id}/plan.json`, { id, long: true, source: src.ref, topic: src.topic, extra: src.extra || null, created: now(), ...p });
  await r2Put(B, `films/${id}/s0.png`, readFileSync(join(d, `b${beatsOk[0].i}.png`)), 'image/png');
  done.n += 1; await r2PutJSON(B, `anim/${day}.json`, done);
  state.n += 1; await r2PutJSON(B, 'state.json', state);
  if (p.series && C.seriesParts) {
    const sr = p.series, k = sr.part;
    p.title = `${sr.title}, Part ${k + 1}: ${p.title}`.slice(0, 95);
    p.description = `Part ${k + 1} of ${sr.parts.length} of "${sr.title}". ${p.description || ''}`;
    await r2PutJSON(B, 'series.json', { ...sr, theme: job.theme, part: k + 1, recaps: [...(sr.recaps || []), String(p.recap || p.description || '').slice(0, 400)] });
    log(`series: ${sr.title}, part ${k + 1} of ${sr.parts.length}`);
  }
  await publishEpisode(day, id, p, src, final, thumb, q, ch, report);
}

async function main() {
  if (!ready()) throw new Error('Cloudflare secrets missing: CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN (or CLOUDFLARE_EMAIL + CLOUDFLARE_API_KEY)');
  log(`bucket ${B}: ${await ensureBucket(B)} · neurons today: ${await neuronsToday()} of ${BATAS}`);
  let ch = null;
  if (yt.youtubeReady()) {
    try {
      ch = await yt.channel();
      log(`youtube channel: ${ch ? `${ch.title} ${ch.handle || ''} (${ch.id}) long uploads ${ch.longUploads}` : 'none for this token'}`);
      // Owner's rule 0.7 A: wrong channel = stop and report. A config with channelIds uploads only to those channels.
      if (ch && Array.isArray(C.channelIds) && !C.channelIds.includes(ch.id) && !(C.channelHandles || []).includes(ch.handle)) { log(`channel ${ch.id} is not confirmed for this repository: films are made and kept, nothing is uploaded`); ch = null; }
    }
    catch (e) { log(`youtube not usable (${e.message}): films are made and kept, the upload waits for working credentials`); }
  } else log(`youtube: secrets missing ${yt.missing().join(', ')}: films are made and kept, the upload waits`);
  if (ch) await publishPending();
  const day = now().slice(0, 10);
  const maxUploads = Number(process.env.YT_DAILY_UPLOADS || 6);
  const report = [];
  if (C.long || C.animated) {
    if (C.long) await longFilm(ch, day, maxUploads, report); else await animated(ch, day, maxUploads, report);
    writeFileSync(join(TMP, 'report.json'), JSON.stringify({ day, films: report }, null, 2));
    log(`this run: ${report.length} episode(s)`);
    return;
  }
  const why = await produce(FILMS, ch, day, maxUploads, report);
  // Workers AI's free allocation is used up: the rest of today's films get their scripts and pictures from Kaggle.
  if (why === 'quota' && report.length < FILMS && kaggleReady()) {
    cfOff = true;
    const counter = (await r2GetJSON(B, `uploads/${day}.json`)) || { n: 0 };
    const want = Math.max(0, Math.min(FILMS - report.length, ch ? maxUploads - counter.n : 1));
    if (want > 0) {
      try { if (await kagglePrefill(want, day)) await produce(FILMS - report.length, ch, day, maxUploads, report); }
      catch (e) { log(`kaggle: ${e.message.slice(0, 300)}`); }
    }
  } else if (why === 'quota') log(kaggleReady() ? 'kaggle: nothing more to make today' : 'kaggle: KAGGLE_API_TOKEN is not set in this repository, so the films wait for tomorrow\'s free Workers AI allocation');

  writeFileSync(join(TMP, 'report.json'), JSON.stringify({ day, films: report, neurons: await neuronsToday() }, null, 2));
  log(`this run: ${report.length} film(s) · neurons today: ${await neuronsToday()}`);
}

main().catch((e) => {
  // Workers AI says so when the free daily allocation is used up (code 4006): that is a normal stop, not a failure.
  if (QUOTA.test(e.message)) { console.log(`stopped: the free Workers AI allocation for today is used up; the film continues next run (${e.message.slice(0, 160)})`); return; }
  console.error(e.message); process.exit(1);
});
