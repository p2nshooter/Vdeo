// YouTube Data API v3: OAuth refresh → resumable upload (private by default) → read back the privacy status.
// The refresh token, client id and secret are repository secrets of THIS repository; nothing is printed.
import { statSync, createReadStream } from 'node:fs';

const clean = (v) => String(v || '').trim();
// The first of these names that holds a value is used, so the engine works with the names this repository already has.
const NAMES = {
  id: ['YOUTUBE_CLIENT_ID', 'YT_CLIENT_ID', 'GOOGLE_CLIENT_ID'],
  secret: ['YOUTUBE_CLIENT_SECRET', 'YT_CLIENT_SECRET', 'GOOGLE_CLIENT_SECRET'],
  refresh: ['YOUTUBE_REFRESH_TOKEN', 'YT_REFRESH_TOKEN', 'GOOGLE_REFRESH_TOKEN'],
};
const pick = (list) => clean(list.map((n) => process.env[n]).find((v) => clean(v)));
const ID = pick(NAMES.id);
const SECRET = pick(NAMES.secret);
const REFRESH = pick(NAMES.refresh);

export const youtubeReady = () => Boolean(ID && SECRET && REFRESH);
export const missing = () => Object.values(NAMES).filter((l) => !pick(l)).map((l) => l[0]);

let token = null;
export async function accessToken() {
  if (token && token.exp > Date.now() + 60_000) return token.v;
  const r = await fetch('https://oauth2.googleapis.com/token', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ client_id: ID, client_secret: SECRET, refresh_token: REFRESH, grant_type: 'refresh_token' }) });
  const j = await r.json();
  if (!j.access_token) throw new Error(`oauth: ${j.error || r.status} ${j.error_description || ''}`.trim());
  if (process.env.GITHUB_ACTIONS) console.log(`::add-mask::${j.access_token}`);
  token = { v: j.access_token, exp: Date.now() + (j.expires_in || 3600) * 1000 };
  return token.v;
}

const api = async (path, init = {}) => {
  const r = await fetch(`https://www.googleapis.com/youtube/v3${path}`, { ...init, headers: { authorization: `Bearer ${await accessToken()}`, ...(init.headers || {}) } });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw Object.assign(new Error(`youtube ${path.split('?')[0]}: ${r.status} ${j.error?.errors?.[0]?.reason || j.error?.message || ''}`), { reason: j.error?.errors?.[0]?.reason, status: r.status });
  return j;
};

// The channel this token belongs to (owner's rule 0.7 A: confirm the channel before any upload).
export async function channel() {
  const j = await api('/channels?part=snippet,status&mine=true');
  const c = j.items?.[0];
  return c ? { id: c.id, title: c.snippet.title, handle: (c.snippet.customUrl || '').toLowerCase(), longUploads: c.status?.longUploadsStatus || null } : null;
}

// Resumable upload in 8 MB chunks with retries; returns the video id.
export async function upload(file, meta) {
  const size = statSync(file).size;
  const body = {
    snippet: { title: meta.title.slice(0, 100), description: meta.description.slice(0, 4900), tags: (meta.tags || []).slice(0, 30), categoryId: meta.categoryId || '1', defaultLanguage: meta.lang || 'en', defaultAudioLanguage: meta.lang || 'en' },
    status: { privacyStatus: meta.privacy || 'private', selfDeclaredMadeForKids: Boolean(meta.madeForKids), containsSyntheticMedia: true },
  };
  const start = await fetch('https://www.googleapis.com/upload/youtube/v3/videos?uploadType=resumable&part=snippet,status', {
    method: 'POST', headers: { authorization: `Bearer ${await accessToken()}`, 'content-type': 'application/json; charset=utf-8', 'x-upload-content-type': 'video/mp4', 'x-upload-content-length': String(size) }, body: JSON.stringify(body),
  });
  if (!start.ok) { const j = await start.json().catch(() => ({})); throw Object.assign(new Error(`upload start: ${start.status} ${j.error?.errors?.[0]?.reason || ''}`), { reason: j.error?.errors?.[0]?.reason }); }
  const url = start.headers.get('location');
  const CH = 8 * 1024 * 1024;
  let off = 0;
  for (let tries = 0; off < size && tries < 30;) {
    const end = Math.min(size, off + CH) - 1;
    const chunk = await new Promise((res, rej) => { const parts = []; createReadStream(file, { start: off, end }).on('data', (d) => parts.push(d)).on('end', () => res(Buffer.concat(parts))).on('error', rej); });
    const r = await fetch(url, { method: 'PUT', headers: { authorization: `Bearer ${await accessToken()}`, 'content-length': String(chunk.length), 'content-range': `bytes ${off}-${end}/${size}` }, body: chunk }).catch(() => null);
    if (r && (r.status === 200 || r.status === 201)) return (await r.json()).id;
    if (r && r.status === 308) { const range = r.headers.get('range'); off = range ? Number(range.split('-')[1]) + 1 : 0; tries = 0; continue; }
    tries += 1;
    await new Promise((s) => setTimeout(s, Math.min(60_000, 2000 * 2 ** tries)));
    const probe = await fetch(url, { method: 'PUT', headers: { authorization: `Bearer ${await accessToken()}`, 'content-range': `bytes */${size}` } }).catch(() => null);
    if (probe?.status === 200 || probe?.status === 201) return (await probe.json()).id;
    if (probe?.status === 308) { const range = probe.headers.get('range'); off = range ? Number(range.split('-')[1]) + 1 : 0; }
  }
  throw new Error('upload did not finish');
}

export async function status(id) {
  const j = await api(`/videos?part=status,processingDetails,snippet&id=${encodeURIComponent(id)}`);
  const v = j.items?.[0];
  return v ? { privacy: v.status.privacyStatus, upload: v.status.uploadStatus, processing: v.processingDetails?.processingStatus || null, title: v.snippet.title } : null;
}

// Changes only the privacy of a video this engine uploaded (videos.update, part=status), keeping its other status fields.
export async function setPrivacy(id, privacy, madeForKids) {
  const j = await api(`/videos?part=status&id=${encodeURIComponent(id)}`);
  const st = j.items?.[0]?.status;
  if (!st) return null;
  const body = { id, status: { privacyStatus: privacy, embeddable: st.embeddable, license: st.license, publicStatsViewable: st.publicStatsViewable, selfDeclaredMadeForKids: Boolean(madeForKids), containsSyntheticMedia: true } };
  const u = await api('/videos?part=status', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  return u.status?.privacyStatus || null;
}

export async function setThumbnail(id, jpg) {
  const r = await fetch(`https://www.googleapis.com/upload/youtube/v3/thumbnails/set?videoId=${encodeURIComponent(id)}`, { method: 'POST', headers: { authorization: `Bearer ${await accessToken()}`, 'content-type': 'image/jpeg' }, body: jpg });
  if (r.ok) return true;
  const j = await r.json().catch(() => ({}));
  throw new Error(`thumbnail ${r.status} ${j.error?.errors?.[0]?.reason || ''} ${j.error?.message || ''}`.trim());
}

export async function playlist(title, description) {
  const list = await api('/playlists?part=snippet&mine=true&maxResults=50');
  const hit = list.items?.find((p) => p.snippet.title === title);
  if (hit) return hit.id;
  const j = await api('/playlists?part=snippet,status', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ snippet: { title, description }, status: { privacyStatus: 'private' } }) });
  return j.id;
}
export const addToPlaylist = (pl, video) => api('/playlistItems?part=snippet', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ snippet: { playlistId: pl, resourceId: { kind: 'youtube#video', videoId: video } } }) });

// Every video on this channel (uploads playlist), newest first, with its privacy and processing state.
export async function allUploads(max = 200) {
  const c = await api('/channels?part=contentDetails&mine=true');
  const pl = c.items?.[0]?.contentDetails?.relatedPlaylists?.uploads;
  if (!pl) return [];
  const ids = [];
  let page = '';
  while (ids.length < max) {
    const j = await api(`/playlistItems?part=contentDetails&maxResults=50&playlistId=${encodeURIComponent(pl)}${page ? `&pageToken=${page}` : ''}`);
    ids.push(...(j.items || []).map((i) => i.contentDetails.videoId));
    if (!j.nextPageToken) break;
    page = j.nextPageToken;
  }
  const out = [];
  for (let i = 0; i < ids.length; i += 50) {
    const j = await api(`/videos?part=status,snippet&id=${ids.slice(i, i + 50).join(',')}`);
    for (const v of j.items || []) out.push({ id: v.id, title: v.snippet.title, privacy: v.status.privacyStatus, upload: v.status.uploadStatus, reason: v.status.rejectionReason || v.status.failureReason || null, madeForKids: v.status.madeForKids });
  }
  return out;
}

// Rewrites a video's description and tags (videos.update part=snippet), keeping its title, category and language.
export async function setSnippet(id, { description, tags }) {
  const j = await api(`/videos?part=snippet&id=${encodeURIComponent(id)}`);
  const sn = j.items?.[0]?.snippet;
  if (!sn) return null;
  const body = { id, snippet: { title: sn.title, categoryId: sn.categoryId, description, tags, defaultLanguage: sn.defaultLanguage || 'en', defaultAudioLanguage: sn.defaultAudioLanguage || 'en' } };
  const u = await api('/videos?part=snippet', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  return u.snippet?.title || null;
}
