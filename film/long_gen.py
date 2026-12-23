# Long film (about 10 minutes) on a free Kaggle GPU (T4 x2), pushed by film/kaggle.mjs. Open models only:
#   script: Qwen2.5-7B-Instruct (Apache-2.0), outline first, then each chapter
#   pictures: SDXL base 1.0 (CreativeML Open RAIL++-M) · short moving clips: LTX-Video image to video, 2 seconds
# Voice, camera moves, music and assembly are done on the GitHub runner.
# Output: /kaggle/working/out/<id>/plan.json, b<i>.png (one picture per beat), c<i>.mp4 (a few short moving clips)
import base64, json, re, subprocess, sys, time, gc, random, traceback
from pathlib import Path
T0 = time.time()
def log(*a): print(f'[{int(time.time()-T0):5d}s]', *a, flush=True)
JOBS = json.loads(base64.b64decode('__JOBS__').decode('utf-8'))
subprocess.run([sys.executable, '-m', 'pip', 'install', '-q', 'diffusers>=0.32', 'accelerate', 'imageio', 'imageio-ffmpeg', 'sentencepiece'], check=False)
import torch
OUT = Path('/kaggle/working/out'); OUT.mkdir(parents=True, exist_ok=True)
NEG = 'text, letters, words, watermark, logo, blurry, deformed, extra limbs, extra fingers, low quality, realistic photo, ugly'

def parse(t):
    t = re.sub(r'```(json)?', '', t); a, b = t.find('{'), t.rfind('}')
    if a < 0 or b < 0: return None
    s = t[a:b + 1]
    for fix in (lambda x: x, lambda x: re.sub(r',\s*([}\]])', r'\1', x.replace('\u201c', '"').replace('\u201d', '"'))):
        try: return json.loads(fix(s))
        except Exception: pass
    return None

from transformers import AutoTokenizer, AutoModelForCausalLM
tok = AutoTokenizer.from_pretrained('Qwen/Qwen2.5-7B-Instruct')
llm = AutoModelForCausalLM.from_pretrained('Qwen/Qwen2.5-7B-Instruct', dtype=torch.float16, device_map='auto')
def ask(system, user, tokens, temp=0.7):
    for attempt in range(3):
        prompt = tok.apply_chat_template([{'role': 'system', 'content': system}, {'role': 'user', 'content': user}], add_generation_prompt=True, tokenize=False)
        enc = tok(prompt, return_tensors='pt').to(llm.device)
        with torch.no_grad():
            o = llm.generate(**enc, max_new_tokens=tokens, do_sample=True, temperature=temp if attempt == 0 else 0.55, top_p=0.9, pad_token_id=tok.eos_token_id)
        p = parse(tok.decode(o[0][enc['input_ids'].shape[1]:], skip_special_tokens=True))
        if p: return p
    return None

plans = {}
for job in JOBS:
    cast = job['cast']
    castline = '; '.join(c['look'] for c in cast) if cast else 'no characters on screen: only places, nature, architecture and objects'
    nch, nb = job['chapters'], job['beats']
    outline = ask(job['system'], f"""{job['brief']}
Theme of this film: {job['theme']}.
Cast: {castline}.
Plan a narrated film of about {job['minutes']} minutes in {nch} chapters. Return JSON only:
{{"title": "max 60 chars", "description": "3-4 sentences for YouTube", "tags": ["8-12 short tags"], "style": "one consistent picture style for the whole film",
"chapters": [{nch} items: {{"name": "short chapter name", "summary": "2-3 sentences of what happens"}}]}}
The story has a clear beginning, a problem, attempts, a turning point and a warm ending, all about the theme.""", 1800)
    if not outline or not isinstance(outline.get('chapters'), list) or len(outline['chapters']) < 3:
        log(job['id'], 'no outline'); continue
    beats, story = [], ''
    for ci, ch in enumerate(outline['chapters'][:nch]):
        got = []
        for tries in range(3):
          part = ask(job['system'], f"""Film: {outline['title']}. Theme: {job['theme']}. Cast: {castline}.
Story so far: {story[-1500:] or '(this is the start)'}
Now write chapter {ci + 1} of {nch}: {ch.get('name', '')}: {ch.get('summary', '')}
Return JSON only: {{"beats": [{nb} items: {{"narration": "what the narrator says, 3 or 4 full sentences, 50 to 65 words, flowing on from the last beat; characters may speak in short quotes", "visual": "the picture: place, time of day, which characters and what they do; no text", "move": "one short sentence of gentle movement for this picture"}}]}}""", 3000)
          got = (part or {}).get('beats') or []
          if len(got) >= nb: break
        for b in got[:nb]:
            if len(str(b.get('narration', '')).split()) >= 20 and b.get('visual'):
                beats.append({'narration': str(b['narration']).strip(), 'visual': str(b['visual']).strip(), 'move': str(b.get('move', '')).strip(), 'chapter': ci})
                story += ' ' + str(b['narration'])
        log(job['id'], f'chapter {ci + 1}: {len(got)} beats')
    if len(beats) < 8: log(job['id'], 'too few beats'); continue
    # a few beats get a short moving clip: spread through the film, never two in a row
    every = max(3, len(beats) // max(1, job['clips']))
    for i, b in enumerate(beats): b['clip'] = (i % every == 1)
    outline['beats'] = beats; outline.pop('chapters', None); outline['theme'] = job['theme']
    plans[job['id']] = outline
    d = OUT / job['id']; d.mkdir(exist_ok=True)
    (d / 'plan.json').write_text(json.dumps(outline))
    log(job['id'], 'script:', outline['title'], len(beats), 'beats', sum(len(b['narration'].split()) for b in beats), 'words')
del llm; gc.collect(); torch.cuda.empty_cache()

def prompt_of(job, p, b):
    looks = ' '.join(c['look'] + '.' for c in job['cast'] if c['key'].lower() in b['visual'].lower())
    return f"{b['visual']}. {looks} {p.get('style', '')}. {job['style']}"[:950]

from diffusers import StableDiffusionXLPipeline
import threading
pipes = []
for g in range(min(torch.cuda.device_count(), 2)):
    sd = StableDiffusionXLPipeline.from_pretrained('stabilityai/stable-diffusion-xl-base-1.0', torch_dtype=torch.float16, variant='fp16', use_safetensors=True).to(f'cuda:{g}')
    sd.set_progress_bar_config(disable=True); pipes.append(sd)
tasks = []
for job in JOBS:
    p = plans.get(job['id'])
    if not p: continue
    seed0 = random.Random(job['id']).randrange(1, 2_000_000_000)
    for i, b in enumerate(p['beats']):
        tasks.append((prompt_of(job, p, b), NEG + (', people, faces, human figures' if not job['cast'] else ''), seed0 + i, OUT / job['id'] / f'b{i}.png'))
def work(g):
    for t, (pr, neg, seed, path) in enumerate(tasks):
        if t % len(pipes) != g: continue
        try:
            img = pipes[g](prompt=pr, negative_prompt=neg, width=1344, height=768, num_inference_steps=30, guidance_scale=6.5, generator=torch.Generator(f'cuda:{g}').manual_seed(seed)).images[0]
            img.save(path)
        except Exception: traceback.print_exc()
th = [threading.Thread(target=work, args=(g,)) for g in range(len(pipes))]; [x.start() for x in th]; [x.join() for x in th]
log('pictures done:', len(tasks))
del pipes; gc.collect(); torch.cuda.empty_cache()

from diffusers import LTXImageToVideoPipeline
from diffusers.utils import export_to_video
from PIL import Image
pipe = LTXImageToVideoPipeline.from_pretrained('Lightricks/LTX-Video', torch_dtype=torch.float16)
pipe.enable_model_cpu_offload(gpu_id=0)
try: pipe.vae.enable_tiling()
except Exception: pass
pipe.set_progress_bar_config(disable=True)
for job in JOBS:
    p = plans.get(job['id'])
    if not p: continue
    d = OUT / job['id']
    for i, b in enumerate(p['beats']):
        if not b.get('clip') or not (d / f'b{i}.png').exists(): continue
        try:
            img = Image.open(d / f'b{i}.png').resize((768, 448))
            fr = pipe(image=img, prompt=f"{b['move']}. {prompt_of(job, p, b)}, smooth gentle animation, stable, consistent", negative_prompt='worst quality, inconsistent motion, blurry, jittery, distorted, morphing, flicker',
                      width=768, height=448, num_frames=49, num_inference_steps=40, guidance_scale=3.0, generator=torch.Generator('cpu').manual_seed(11 + i)).frames[0]
            export_to_video(fr, str(d / f'c{i}.mp4'), fps=24)
        except Exception: traceback.print_exc()
    log(job['id'], 'clips done')
