// v-deo.my.id: original children's stories that teach one simple fact about the world, uploaded straight to the v-deo
// YouTube channel (owner, 21 Dec 2026: no database for now, straight to YouTube, public).
const THEMES = [
  'a little robot who discovers how rain is made', 'a girl and her kite who see how volcanoes make islands', "a baby sea turtle's first journey to the ocean",
  'a boy who learns where bread comes from, from seed to oven', 'a curious penguin who learns why the moon changes shape', 'two friends who build a twig bridge and learn to work together',
  'a tiny seed that grows into the tallest tree in the forest', 'a young star who learns to shine with the others', 'a fox cub who learns why bees matter to flowers',
  'a little train that carries kindness from village to village', "a water drop's adventure from the mountain to the sea", 'a dragonfly who teaches a pond about patience',
  'a girl who plants a garden on her rooftop in a big city', 'a polar bear cub who learns to look after the ice', 'a snail who wins a race by never giving up',
  "a lighthouse keeper's cat who helps ships find home", 'a boy who learns the names of the planets on a dream trip', 'a koala who learns to share his favourite tree',
];
export default {
  // Long films, about 10 minutes (owner, 23 Dec 2026): one continuous narration, smooth camera moves, a theme.
  long: true, minutes: 10, clips: 12, seriesParts: 6,
  themes: ['friendship', 'sharing', 'courage', 'curiosity', 'patience', 'teamwork', 'kindness', 'telling the truth', 'caring for the sea', 'being brave in the dark', 'making a new friend', 'saying thank you'],
  longBrief: (src) => `A gentle narrated cartoon film for children aged 3 to 8 starring Bobo and Mika, with a story about ${src.topic}. The narrator tells the story; Bobo and Mika sometimes speak in short quotes. End with the kind lesson said in one sentence.`,
  // Animated cartoon episodes (owner, 22 Dec 2026). Original recurring characters for this channel.
  animated: true, shots: 18, episodesPerDay: 2,
  cast: [
    { key: 'Bobo', look: 'Bobo, a chubby little green turtle with a bright orange scarf and big shiny eyes' },
    { key: 'Mika', look: 'Mika, a small lilac bunny girl with long floppy ears, a pink dress and a little star backpack' },
  ],
  voices: { Mika: { model: 'en/en_US/amy/medium/en_US-amy-medium', pitch: 1.12 }, Bobo: { model: 'en/en_US/ryan/medium/en_US-ryan-medium', pace: 1.05 }, narrator: { model: 'en/en_US/lessac/medium/en_US-lessac-medium', pace: 1.05 } },
  animStyle: 'colourful 2D cartoon, soft rounded shapes, clean outlines, cel shading, bright pastel colours, TV cartoon look, original characters, 16:9 wide shot',
  animBrief: (src) => `A gentle animated episode for children aged 3 to 8 starring Bobo and Mika about ${src.topic}. Bobo and Mika talk to each other; a narrator opens and closes the episode. End with the kind lesson said in one sentence.`,
  key: 'vdeo', prefix: 'VD', bucket: 'vdeo-work', site: 'https://v-deo.my.id', label: 'v-deo.my.id',
  cartoon: true, scenes: 16, pace: 1.1, voice: 'voices/en_US-ryan-high.onnx',
  category: '1', madeForKids: true, lang: 'en', tags: ['kids story', 'cartoon for kids', 'learning for kids', 'vdeo'],
  colors: { bg: '0x0b0a09', title: '0xE6CF94', sub: '0xA99F8F' },
  playlist: { title: 'v-deo Kids Stories', description: 'Original stories for children that teach one simple fact, made with AI.' },
  // Kids films the earlier engine uploaded as private before the job log existed (21 Dec 2026).
  legacyIds: ['58XeCPvPIbg', '4z83mZ3clek', '3On0FR7r0_s'],
  system: 'You write gentle, ORIGINAL picture-book stories for children aged 3 to 8 that also teach one simple fact about the world. Simple words, warm tone, one kind lesson. No existing characters, brands, celebrities, real people, copyrighted titles or lyrics. Nothing scary, violent or unsafe to copy. Output strict JSON only.',
  async source(n) { return { topic: THEMES[n % THEMES.length], ref: null }; },
  brief: (src, scenes) => `Write a narrated children's story in ${scenes} scenes (about ${Math.round(scenes * 20 / 60)} minutes) about ${src.topic}. Give the main character a friendly invented name and keep the same characters and look in every scene. End with the lesson said kindly in one sentence.`,
  imageRules: 'Bright 2D anime-style cartoon background painting, cel shading, clean bold outlines, vivid cheerful colours, simple shapes, 16:9, no text, no letters, no watermark.',
  characterStyle: 'ORIGINAL character, bright 2D anime-style cartoon, cel shading, clean bold outlines, big friendly eyes, simple shapes, vivid colours; not resembling any existing cartoon character.',
  descriptionExtra: (p) => `What we learn: ${p.logline}`,
  disclosure: 'An original story for children by v-deo.my.id. Script, pictures and voice were made with AI (synthetic media).',
  endLines: ['An original story · v-deo.my.id', 'Pictures, voice and story made with AI'],
};
