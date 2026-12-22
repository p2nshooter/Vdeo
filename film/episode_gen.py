# Daily animated episode on a free Kaggle GPU (T4 x2), pushed by film/kaggle.mjs. Open models only:
#   script: Qwen2.5-7B-Instruct (Apache-2.0) · keyframes: SDXL base 1.0 (CreativeML Open RAIL++-M)
#   motion: LTX-Video image to video (Lightricks) · voices: Piper TTS (MIT) · music: synthesised here with numpy
# Output: /kaggle/working/out/<id>/episode.mp4 (1280x720), plan.json, thumb.png
import base64, json, math, os, re, subprocess, sys, time, gc, wave, traceback, urllib.request, random
from pathlib import Path
T0 = time.time()
def log(*a): print(f'[{int(time.time()-T0):5d}s]', *a, flush=True)
JOBS = json.loads(base64.b64decode('__JOBS__').decode('utf-8'))
subprocess.run([sys.executable, '-m', 'pip', 'install', '-q', 'piper-tts', 'diffusers>=0.32', 'accelerate', 'imageio', 'imageio-ffmpeg', 'sentencepiece'], check=False)
import numpy as np, torch
W = Path('/kaggle/working'); OUT = W / 'out'; OUT.mkdir(exist_ok=True)
NEG = 'text, letters, words, watermark, logo, blurry, deformed, extra limbs, low quality, realistic photo'

def parse(t):
    t = re.sub(r'```(json)?', '', t); a, b = t.find('{'), t.rfind('}')
    if a < 0 or b < 0: return None
    s = t[a:b + 1]
    for fix in (lambda x: x, lambda x: re.sub(r',\s*([}\]])', r'\1', x.replace('\u201c', '"').replace('\u201d', '"'))):
        try: return json.loads(fix(s))
        except Exception: pass
    return None

# ---- 1. scripts ----
from transformers import AutoTokenizer, AutoModelForCausalLM
tok = AutoTokenizer.from_pretrained('Qwen/Qwen2.5-7B-Instruct')
llm = AutoModelForCausalLM.from_pretrained('Qwen/Qwen2.5-7B-Instruct', dtype=torch.float16, device_map='auto')
plans = {}
for job in JOBS:
    cast = job['cast']; keys = [c['key'] for c in cast]
    who = ', '.join(f"{c['key']} ({c['look']})" for c in cast) if cast else 'no characters: a narrator tells the story over moving scenery'
    ask = f"""{job['brief']}
Cast: {who}.
Write an animated episode as {job['shots']} shots. Return JSON only:
{{"title": "max 60 chars", "description": "3-4 sentences for YouTube", "tags": ["8-12 short tags"],
"shots": [{job['shots']} items: {{"scene": "what the picture shows: place, time of day, which cast members are in it and their pose; no text",
"motion": "what moves during 4 seconds: character actions, wind, water, camera move",
"who": "one of {', '.join(keys + ['narrator'])}", "line": "what that one speaker says, one or two short sentences, 10 to 25 words"}}]}}
The story has a clear beginning, problem, attempt, solution and a warm ending. Every shot moves the story on."""
    best = None
    for attempt in range(3):
        prompt = tok.apply_chat_template([{'role': 'system', 'content': job['system']}, {'role': 'user', 'content': ask}], add_generation_prompt=True, tokenize=False)
        enc = tok(prompt, return_tensors='pt').to(llm.device)
        with torch.no_grad():
            o = llm.generate(**enc, max_new_tokens=5000, do_sample=True, temperature=0.8 if attempt == 0 else 0.6, top_p=0.9, pad_token_id=tok.eos_token_id)
        p = parse(tok.decode(o[0][enc['input_ids'].shape[1]:], skip_special_tokens=True))
        if p and p.get('title') and isinstance(p.get('shots'), list) and len(p['shots']) >= 6:
            best = p; break
        log(job['id'], 'script attempt', attempt + 1, 'incomplete')
    if not best: log(job['id'], 'no script'); continue
    best['shots'] = [s for s in best['shots'][:job['shots']] if s.get('line')]
    for s in best['shots']:
        if s.get('who') not in keys: s['who'] = 'narrator'
    plans[job['id']] = best
    log(job['id'], 'script:', best['title'], len(best['shots']), 'shots')
del llm; gc.collect(); torch.cuda.empty_cache()

def scene_prompt(job, s):
    looks = ' '.join(c['look'] + '.' for c in job['cast'] if c['key'].lower() in (s.get('scene', '') + ' ' + s.get('who', '')).lower())
    return f"{s.get('scene', '')}. {looks} {job['style']}"[:900]

# ---- 2. keyframes ----
from diffusers import StableDiffusionXLPipeline
sd = StableDiffusionXLPipeline.from_pretrained('stabilityai/stable-diffusion-xl-base-1.0', torch_dtype=torch.float16, variant='fp16', use_safetensors=True).to('cuda:0')
sd.set_progress_bar_config(disable=True)
for job in JOBS:
    p = plans.get(job['id'])
    if not p: continue
    d = OUT / job['id']; d.mkdir(exist_ok=True)
    seed0 = random.Random(job['id']).randrange(1, 2_000_000_000)
    for i, s in enumerate(p['shots']):
        img = sd(prompt=scene_prompt(job, s), negative_prompt=NEG + (', people, faces, human figures' if not job['cast'] else ''), width=1216, height=832, num_inference_steps=28, guidance_scale=6.5, generator=torch.Generator('cuda:0').manual_seed(seed0 + i)).images[0]
        img.resize((768, 512)).save(d / f'k{i}.png')
    log(job['id'], 'keyframes done')
del sd; gc.collect(); torch.cuda.empty_cache()

# ---- 3. motion ----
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
    for i, s in enumerate(p['shots']):
        try:
            fr = pipe(image=Image.open(d / f'k{i}.png'), prompt=f"{s.get('motion', '')}. {scene_prompt(job, s)}, smooth animation", negative_prompt='worst quality, inconsistent motion, blurry, jittery, distorted, static',
                      width=768, height=512, num_frames=97, num_inference_steps=30, generator=torch.Generator('cpu').manual_seed(7 + i)).frames[0]
            export_to_video(fr, str(d / f'v{i}.mp4'), fps=24)
        except Exception: traceback.print_exc()
    log(job['id'], 'shots animated')
del pipe; gc.collect(); torch.cuda.empty_cache()

# ---- 4. voices, music, assembly ----
voices = {}
for job in JOBS:
    for k, v in job['voices'].items():
        if v['model'] in voices: continue
        for ext in ('.onnx', '.onnx.json'):
            urllib.request.urlretrieve(f"https://huggingface.co/rhasspy/piper-voices/resolve/main/{v['model']}{ext}", W / (v['model'].split('/')[-1] + ext))
        voices[v['model']] = W / (v['model'].split('/')[-1] + '.onnx')
sr = 44100; notes = [60, 64, 67, 72, 67, 64, 62, 65, 69, 74, 69, 65]; beat = 0.3
t = np.arange(int(sr * beat)) / sr
mel = np.concatenate([0.25 * np.sin(2 * math.pi * 440 * 2 ** ((n - 69) / 12) * t) * np.exp(-3 * t) for n in notes * 40])
with wave.open(str(W / 'music.wav'), 'wb') as f:
    f.setnchannels(1); f.setsampwidth(2); f.setframerate(sr); f.writeframes((mel * 32767 * 0.6).astype(np.int16).tobytes())
def dur(f): return float(subprocess.run(['ffprobe', '-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', str(f)], capture_output=True, text=True).stdout.strip() or 0)
for job in JOBS:
    p = plans.get(job['id'])
    if not p: continue
    d = OUT / job['id']; parts = []
    try:
        for i, s in enumerate(p['shots']):
            if not (d / f'v{i}.mp4').exists(): continue
            v = job['voices'].get(s['who']) or job['voices']['narrator']
            subprocess.run([sys.executable, '-m', 'piper', '--model', str(voices[v['model']]), '--output_file', str(d / f'a{i}.wav'), '--length_scale', str(v.get('pace', 1.0))], input=s['line'].encode(), check=True)
            if v.get('pitch'):
                subprocess.run(['ffmpeg', '-y', '-v', 'error', '-i', str(d / f'a{i}.wav'), '-af', f"asetrate=22050*{v['pitch']},aresample=22050,atempo={1 / v['pitch']:.3f}", str(d / f'a{i}b.wav')], check=True)
                os.replace(d / f'a{i}b.wav', d / f'a{i}.wav')
            length = max(4.2, dur(d / f'a{i}.wav') + 0.8)
            subprocess.run(['ffmpeg', '-y', '-v', 'error', '-i', str(d / f'v{i}.mp4'), '-i', str(d / f'a{i}.wav'), '-filter_complex',
                            f"[0:v]scale=1280:854,crop=1280:720,tpad=stop_mode=clone:stop_duration=20,trim=duration={length},setpts=PTS-STARTPTS,fps=24[v];[1:a]adelay=300|300,apad,atrim=duration={length},aresample=44100[a]",
                            '-map', '[v]', '-map', '[a]', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-ac', '2', str(d / f'p{i}.mp4')], check=True)
            parts.append(d / f'p{i}.mp4')
        (d / 'list.txt').write_text(''.join(f"file '{x}'\n" for x in parts))
        subprocess.run(['ffmpeg', '-y', '-v', 'error', '-f', 'concat', '-safe', '0', '-i', str(d / 'list.txt'), '-c', 'copy', str(d / 'talk.mp4')], check=True)
        subprocess.run(['ffmpeg', '-y', '-v', 'error', '-i', str(d / 'talk.mp4'), '-stream_loop', '-1', '-i', str(W / 'music.wav'), '-filter_complex', f"[1:a]volume={job.get('music', 0.18)}[m];[0:a][m]amix=inputs=2:duration=first:normalize=0[a]",
                        '-map', '0:v', '-map', '[a]', '-c:v', 'copy', '-c:a', 'aac', '-b:a', '160k', str(d / 'episode.mp4')], check=True)
        os.replace(d / 'k0.png', d / 'thumb.png')
        (d / 'plan.json').write_text(json.dumps(p))
        for f in list(d.glob('v*.mp4')) + list(d.glob('p*.mp4')) + list(d.glob('a*.wav')) + list(d.glob('k*.png')) + [d / 'talk.mp4']:
            try: f.unlink()
            except Exception: pass
        log(job['id'], 'episode ready', round(dur(d / 'episode.mp4')), 's')
    except Exception: traceback.print_exc()
