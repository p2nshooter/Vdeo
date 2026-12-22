// Kaggle fallback for scripts and pictures, used when the free Workers AI allocation is used up.
// Runs one private GPU notebook on Kaggle's free quota through kaggle_run.py. Uses only this repository's own
// KAGGLE_API_TOKEN (a KGAT_ token; extra text around it is ignored) or KAGGLE_USERNAME + KAGGLE_KEY.
import { spawnSync } from 'node:child_process';
import { writeFileSync, mkdtempSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));

export const kaggleReady = () => Boolean(/KGAT_[A-Za-z0-9]+/.test(process.env.KAGGLE_API_TOKEN || '') || (process.env.KAGGLE_USERNAME && process.env.KAGGLE_KEY) || /"key"\s*:/.test(process.env.KAGGLE_API_TOKEN || ''));

export async function kaggleRun(key, jobs, tmp, log, gen = 'kaggle_gen.py') {
  const dir = mkdtempSync(join(tmp, 'kaggle-'));
  const jobsFile = join(dir, 'jobs.json');
  writeFileSync(jobsFile, JSON.stringify(jobs));
  const out = join(dir, 'out');
  const r = spawnSync('python3', [join(HERE, 'kaggle_run.py'), key, jobsFile, out, gen], { stdio: ['ignore', 'inherit', 'inherit'], env: process.env, timeout: 5.5 * 3600 * 1000 });
  if (r.status !== 0) log(`kaggle: the session did not finish cleanly (exit ${r.status}); whatever came back is used`);
  return join(out, 'out');
}
