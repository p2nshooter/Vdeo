// One pass over every video on this repository's YouTube channel (owner, 22 Dec 2026): the same description layout,
// hashtags and thumbnail as the films made from now on, and public. Uses only this repository's own secrets.
// A film made by this engine gets its description, tags and a thumbnail from its own script and first picture in R2;
// any other video keeps its title and gets the channel's standard description footer and hashtags.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { r2Get, r2GetJSON, r2List } from './cf.mjs';
import * as yt from './youtube.mjs';
import C from './config.mjs';

const B = C.bucket;
const TMP = mkdtempSync(join(process.env.RUNNER_TEMP || tmpdir(), 'refresh-'));
const PRIVACY = ['private', 'unlisted', 'public'].includes(process.env.PRIVACY) ? process.env.PRIVACY : 'public';
const log = (...a) => console.log(...a);
const esc = (t) => String(t).replace(/\\/g, '\\\\').replace(/:/g, '\\:').replace(/'/g, '\u2019').replace(/%/g, '\\%');
const hashtags = () => C.tags.slice(0, 5).map((t) => `#${t.replace(/[^\p{L}\p{N}]+/gu, '')}`).join(' ');
export const describe = (p) => [p.description, C.descriptionExtra ? C.descriptionExtra(p) : '', C.disclosure, C.site, hashtags()].filter(Boolean).join('\n\n');

const ch = await yt.channel();
if (!ch) throw new Error('no channel for this token');
if (Array.isArray(C.channelIds) && !C.channelIds.includes(ch.id) && !(C.channelHandles || []).includes(ch.handle)) throw new Error(`channel ${ch.id} is not confirmed for this repository`);
log(`channel: ${ch.title} ${ch.handle} (${ch.id})`);

// map video id -> film id from the job log
const film = {};
for (const key of await r2List(B, 'log/')) { const e = await r2GetJSON(B, key); if (e?.youtube) film[e.youtube] = e.id; }

for (const v of await yt.allUploads()) {
  const fid = film[v.id];
  const p = fid ? await r2GetJSON(B, `films/${fid}/plan.json`) : null;
  const line = [`${v.id} "${v.title}"`, `before: ${v.privacy}${v.madeForKids ? ', made for kids (YouTube turns comments off)' : ''}`];
  try {
    const doc = p || { title: v.title, description: `${v.title}.`, logline: '', tags: [] };
    await yt.setSnippet(v.id, { description: describe(doc).slice(0, 4900), tags: [...new Set([...(doc.tags || []), ...C.tags])].slice(0, 25) });
    line.push('description and hashtags updated');
  } catch (e) { line.push(`description: ${e.message}`); }
  if (p) {
    const png = await r2Get(B, `films/${fid}/s0.png`);
    if (png) {
      const src = join(TMP, `${fid}.png`), out = join(TMP, `${fid}.jpg`);
      writeFileSync(src, png);
      execFileSync('ffmpeg', ['-y', '-v', 'error', '-i', src, '-vf', `scale=1280:720:force_original_aspect_ratio=increase,crop=1280:720,drawbox=y=ih-210:w=iw:h=210:color=black@0.55:t=fill,drawtext=text='${esc(p.title)}':fontcolor=${C.colors.title}:fontsize=60:x=60:y=h-150`, '-frames:v', '1', '-q:v', '3', out]);
      try { await yt.setThumbnail(v.id, readFileSync(out)); line.push('thumbnail set'); } catch (e) { line.push(e.message); }
    } else line.push('no first picture kept for a thumbnail');
  } else line.push('not made by this engine: thumbnail kept');
  if (v.privacy !== PRIVACY && v.upload === 'processed') {
    try { line.push(`now ${await yt.setPrivacy(v.id, PRIVACY, C.madeForKids)}`); } catch (e) { line.push(`privacy: ${e.message}`); }
  }
  log(line.join(' · '));
}
