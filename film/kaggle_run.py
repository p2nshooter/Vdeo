# Pushes film/kaggle_gen.py to a private Kaggle GPU session, waits for it, and downloads its pictures and scripts.
# Usage: python3 kaggle_run.py <key> <jobs.json> <out dir> [generator.py]
# Uses only this repository's own KAGGLE_API_TOKEN (or KAGGLE_USERNAME + KAGGLE_KEY). The token is never printed.
import base64, json, os, re, sys, tempfile, time
from pathlib import Path

key, jobs_file, out_dir = sys.argv[1], sys.argv[2], sys.argv[3]
gen = sys.argv[4] if len(sys.argv) > 4 else 'kaggle_gen.py'
raw = os.environ.get('KAGGLE_API_TOKEN', '')
m = re.search(r'KGAT_[A-Za-z0-9]+', raw)
if m: os.environ['KAGGLE_API_TOKEN'] = m.group(0)  # the stored value may carry extra text around the token
elif raw.strip().startswith('{'):
    try:
        j = json.loads(raw); os.environ['KAGGLE_USERNAME'] = j['username']; os.environ['KAGGLE_KEY'] = j['key']; del os.environ['KAGGLE_API_TOKEN']
    except Exception: pass

from kaggle.api.kaggle_api_extended import KaggleApi
api = KaggleApi(); api.authenticate()
user = api.get_config_value('username')
if not user: raise SystemExit('kaggle: signed in, but the account name could not be read')

jobs = Path(jobs_file).read_text()
code = (Path(__file__).with_name(gen)).read_text().replace('__JOBS__', base64.b64encode(jobs.encode()).decode())
slug = f'film-{re.sub(r"[^a-z0-9]+", "-", key.lower())}-{time.strftime("%Y%m%d-%H%M", time.gmtime())}'
work = Path(tempfile.mkdtemp())
(work / 'film.py').write_text(code)
(work / 'kernel-metadata.json').write_text(json.dumps({
    'id': f'{user}/{slug}', 'title': slug, 'code_file': 'film.py', 'language': 'python', 'kernel_type': 'script',
    'is_private': True, 'enable_gpu': True, 'enable_internet': True, 'machine_shape': 'NvidiaTeslaT4',
    'dataset_sources': [], 'kernel_sources': [], 'competition_sources': [], 'model_sources': [],
}))
# One Kaggle account is shared by several channels and allows 2 GPU sessions at a time: wait for a free slot.
start_by = time.time() + float(os.environ.get('KAGGLE_SLOT_WAIT_MIN', '120')) * 60
while True:
    res = api.kernels_push(str(work))
    err = getattr(res, 'error', None)
    if not err: break
    if 'session count' in str(err) and time.time() < start_by:
        print('kaggle: both GPU slots of the account are busy; waiting for one', flush=True)
        time.sleep(180); continue
    raise SystemExit(f'kaggle: push refused: {err}')
ref = f'{user}/{slug}'
print('kaggle: session started (private notebook)', flush=True)

limit = time.time() + float(os.environ.get('KAGGLE_WAIT_MIN', '240')) * 60
last = None
while True:
    time.sleep(60)
    try:
        st = api.kernels_status(ref)
        status = str(getattr(st, 'status', '')).split('.')[-1].lower()
        msg = getattr(st, 'failure_message', '') or ''
    except Exception as e:
        status, msg = 'unknown', str(e)[:200]
    if status != last: print(f'kaggle: {status}', flush=True); last = status
    if status in ('complete', 'error', 'cancelacknowledged', 'cancelrequested'):
        break
    if time.time() > limit: raise SystemExit('kaggle: the GPU session took too long; the pictures it makes are not used this run')
Path(out_dir).mkdir(parents=True, exist_ok=True)
api.kernels_output(ref, out_dir, quiet=True)
logf = next(Path(out_dir).glob('*.log'), None)
if logf:
    try:
        for line in json.loads(logf.read_text())[-40:]:
            t = line.get('data', '').rstrip()
            if t: print('  |', t[:300])
    except Exception: pass
if status != 'complete': raise SystemExit(f'kaggle: the session ended with {status} {msg[:200]}')
print('kaggle: output downloaded', flush=True)
