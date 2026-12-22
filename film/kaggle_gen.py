# Runs on a free Kaggle GPU session (T4 x2), pushed by film/kaggle.mjs. Open models only:
#   scripts:  Qwen/Qwen2.5-7B-Instruct (Apache-2.0)
#   pictures: stabilityai/stable-diffusion-xl-base-1.0 (CreativeML Open RAIL++-M, commercial use allowed)
# Output: /kaggle/working/out/<film id>/plan.json, s<i>.png, char<k>.png
import base64, json, os, re, gc, random, subprocess, sys, threading, time, traceback
from pathlib import Path

JOBS = json.loads(base64.b64decode('__JOBS__').decode('utf-8'))
OUT = Path('/kaggle/working/out'); OUT.mkdir(parents=True, exist_ok=True)
T0 = time.time()
def log(*a): print(f'[{int(time.time() - T0):5d}s]', *a, flush=True)

try:
    import diffusers  # noqa: F401
except Exception:
    subprocess.run([sys.executable, '-m', 'pip', 'install', '-q', 'diffusers>=0.30', 'accelerate'], check=False)
import torch
NG = torch.cuda.device_count()
log('GPUs:', NG, [torch.cuda.get_device_name(i) for i in range(NG)])
if NG == 0: raise SystemExit('no GPU in this session')

def parse(t):
    t = re.sub(r'```(json)?', '', t)
    a, b = t.find('{'), t.rfind('}')
    if a < 0 or b < 0: return None
    s = t[a:b + 1]
    for fix in (lambda x: x, lambda x: re.sub(r',\s*([}\]])', r'\1', x.replace('\u201c', '"').replace('\u201d', '"'))):
        try: return json.loads(fix(s))
        except Exception: pass
    return None

# ---- scripts ----
need_script = [j for j in JOBS if not j.get('plan')]
plans = {j['id']: j['plan'] for j in JOBS if j.get('plan')}
if need_script:
    from transformers import AutoTokenizer, AutoModelForCausalLM
    name = 'Qwen/Qwen2.5-7B-Instruct' if NG >= 2 or torch.cuda.get_device_properties(0).total_memory > 20e9 else 'Qwen/Qwen2.5-1.5B-Instruct'
    log('script model', name)
    tok = AutoTokenizer.from_pretrained(name)
    llm = AutoModelForCausalLM.from_pretrained(name, dtype=torch.float16, device_map='auto')
    for job in need_script:
        n, best = job['scenes'], None
        for attempt in range(4):
            user = job['user'] + ('' if attempt == 0 else f'\nIMPORTANT: return valid JSON only, with exactly {n} scenes, and every narration 40 to 60 words (3 or 4 full sentences).')
            msgs = [{'role': 'system', 'content': job['system']}, {'role': 'user', 'content': user}]
            prompt = tok.apply_chat_template(msgs, add_generation_prompt=True, tokenize=False)
            enc = tok(prompt, return_tensors='pt').to(llm.device)
            ids = enc['input_ids']
            with torch.no_grad():
                out = llm.generate(**enc, max_new_tokens=5000, do_sample=True, temperature=0.8 if attempt == 0 else 0.6, top_p=0.9, pad_token_id=tok.eos_token_id)
            p = parse(tok.decode(out[0][ids.shape[1]:], skip_special_tokens=True))
            if not p or not p.get('title') or not isinstance(p.get('scenes'), list) or len(p['scenes']) < 6:
                log(job['id'], f'attempt {attempt + 1}: incomplete'); continue
            if job['cartoon'] and not p.get('characters'):
                log(job['id'], f'attempt {attempt + 1}: no characters'); continue
            p['scenes'] = p['scenes'][:n]
            words = [len(str(s.get('narration', '')).split()) for s in p['scenes']]
            if sum(words) / len(words) < 28 and attempt < 1:
                best = best or p; log(job['id'], f'attempt {attempt + 1}: narration short'); continue
            best = p; break
        if not best: log(job['id'], 'no script'); continue
        # the film's length comes from the narration: a scene with a short narration is written out again, longer
        for i, sc in enumerate(best['scenes']):
            nar = str(sc.get('narration', ''))
            if len(nar.split()) >= 38: continue
            prev = str(best['scenes'][i - 1].get('narration', '')) if i else ''
            ask = (f"Story so far: {prev}\nRewrite this scene narration as 4 or 5 full spoken sentences, 50 to 70 words, same events, same names, same gentle tone, nothing new added. Return only the narration text.\nScene: {nar}")
            prompt = tok.apply_chat_template([{'role': 'system', 'content': job['system']}, {'role': 'user', 'content': ask}], add_generation_prompt=True, tokenize=False)
            enc = tok(prompt, return_tensors='pt').to(llm.device)
            with torch.no_grad():
                o = llm.generate(**enc, max_new_tokens=220, do_sample=True, temperature=0.6, top_p=0.9, pad_token_id=tok.eos_token_id)
            t = tok.decode(o[0][enc['input_ids'].shape[1]:], skip_special_tokens=True).strip().strip('"')
            if 38 <= len(t.split()) <= 110 and '{' not in t: sc['narration'] = t
        log(job['id'], 'narration words per scene:', round(sum(len(str(x.get('narration', '')).split()) for x in best['scenes']) / len(best['scenes'])))
        if job['cartoon']:
            nc = min(2, len(best['characters']))
            best['characters'] = best['characters'][:nc]
            for i, s in enumerate(best['scenes']):
                cast = [int(k) for k in (s.get('cast') or [0]) if str(k).lstrip('-').isdigit() and 0 <= int(k) < nc]
                s['cast'] = sorted(set(cast)) or [0]
                if s.get('action') not in job['actions']: s['action'] = job['actions'][i % len(job['actions'])]
        plans[job['id']] = best
        d = OUT / job['id']; d.mkdir(exist_ok=True)
        (d / 'plan.json').write_text(json.dumps(best))
        log(job['id'], 'script:', best['title'])
    del llm; gc.collect(); torch.cuda.empty_cache()

# ---- pictures, one SDXL pipeline per GPU ----
tasks = []
for job in JOBS:
    p = plans.get(job['id'])
    if not p: continue
    d = OUT / job['id']; d.mkdir(exist_ok=True)
    seed0 = random.Random(job['id']).randrange(1, 2_000_000_000)
    style = p.get('style', '')
    if job['cartoon']:
        want = job.get('charsNeeded') if job.get('plan') else list(range(len(p.get('characters', []))))
        for k in want:
            c = p['characters'][k]
            tasks.append((f"{c.get('look', '')}. Full body, standing, facing right, the whole character visible with space around it. {job['characterStyle']} Isolated on a plain pure white background, no ground, no shadow, no text.", 832, 1216, seed0 + 100 + k, d / f'char{k}.png'))
    want = job.get('scenesNeeded') if job.get('plan') else list(range(len(p['scenes'])))
    for i in want:
        s = p['scenes'][i]
        vis = str(s.get('visual', ''))
        pr = f"{vis}. Empty background with no characters, no people and no animals. {style}. {job['imageRules']}" if job['cartoon'] else f"{vis}. {style}. {job['imageRules']}"
        tasks.append((pr, 1344, 768, seed0 + i, d / f's{i}.png'))
log('pictures to paint:', len(tasks))

from diffusers import StableDiffusionXLPipeline
NEG = 'text, letters, words, watermark, signature, logo, blurry, deformed, extra limbs, low quality, jpeg artifacts'
pipes = []
for g in range(min(NG, 2)):
    pipe = StableDiffusionXLPipeline.from_pretrained('stabilityai/stable-diffusion-xl-base-1.0', torch_dtype=torch.float16, variant='fp16', use_safetensors=True).to(f'cuda:{g}')
    try: pipe.vae.enable_slicing()
    except Exception: pass
    pipe.set_progress_bar_config(disable=True)
    pipes.append(pipe)
done = [0]
def worker(g):
    pipe = pipes[g]
    for t, (prompt, w, h, seed, path) in enumerate(tasks):
        if t % len(pipes) != g: continue
        try:
            gen = torch.Generator(f'cuda:{g}').manual_seed(seed)
            img = pipe(prompt=prompt[:1000], negative_prompt=NEG, width=w, height=h, num_inference_steps=28, guidance_scale=6.5, generator=gen).images[0]
            img.save(path); done[0] += 1
            if done[0] % 5 == 0: log('painted', done[0], 'of', len(tasks))
        except Exception:
            traceback.print_exc()
threads = [threading.Thread(target=worker, args=(g,)) for g in range(len(pipes))]
[t.start() for t in threads]; [t.join() for t in threads]
log('finished:', done[0], 'pictures')
