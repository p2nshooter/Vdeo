// Backblaze B2 (native API) for film masters. Keys are repository secrets B2_KEY_ID, B2_APPLICATION_KEY, B2_BUCKET.
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';

const clean = (v) => String(v || '').trim();
const KEY_ID = clean(process.env.B2_KEY_ID), KEY = clean(process.env.B2_APPLICATION_KEY), BUCKET = clean(process.env.B2_BUCKET);
if (KEY && process.env.GITHUB_ACTIONS) console.log(`::add-mask::${KEY}`);
export const b2Ready = () => Boolean(KEY_ID && KEY && BUCKET);

async function auth() {
  const r = await fetch('https://api.backblazeb2.com/b2api/v3/b2_authorize_account', { headers: { authorization: `Basic ${Buffer.from(`${KEY_ID}:${KEY}`).toString('base64')}` } });
  const j = await r.json();
  if (!j.authorizationToken) throw new Error(`b2 auth: ${j.code || r.status}`);
  if (process.env.GITHUB_ACTIONS) console.log(`::add-mask::${j.authorizationToken}`);
  return { api: j.apiInfo.storageApi.apiUrl, token: j.authorizationToken, account: j.accountId };
}

// Files up to ~5 GB go in one request (a film here is far smaller); large-file API not needed.
export async function b2Upload(file, name, type, sha256) {
  const a = await auth();
  const lb = await (await fetch(`${a.api}/b2api/v3/b2_list_buckets`, { method: 'POST', headers: { authorization: a.token }, body: JSON.stringify({ accountId: a.account, bucketName: BUCKET }) })).json();
  const bucketId = lb.buckets?.[0]?.bucketId;
  if (!bucketId) throw new Error(`b2 bucket ${BUCKET} not found`);
  const u = await (await fetch(`${a.api}/b2api/v3/b2_get_upload_url`, { method: 'POST', headers: { authorization: a.token }, body: JSON.stringify({ bucketId }) })).json();
  const body = readFileSync(file);
  const r = await fetch(u.uploadUrl, { method: 'POST', headers: { authorization: u.authorizationToken, 'X-Bz-File-Name': encodeURIComponent(name), 'Content-Type': type, 'X-Bz-Content-Sha1': createHash('sha1').update(body).digest('hex'), 'X-Bz-Info-sha256': sha256 }, body });
  if (!r.ok) throw new Error(`b2 upload: ${r.status}`);
  return (await r.json()).fileId;
}
