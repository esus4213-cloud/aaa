import type { StudioVocalPresetId } from './studioVocalChain.ts';

export type DubbingEmotionId =
  | 'alegria'
  | 'tristeza'
  | 'medo'
  | 'terror'
  | 'ansiedade'
  | 'raiva'
  | 'surpresa'
  | 'curiosidade'
  | 'serenidade'
  | 'melancolia'
  | 'esperanca'
  | 'desespero'
  | 'misterio'
  | 'ironia'
  | 'sarcasmo'
  | 'autoridade'
  | 'reverencia'
  | 'ternura'
  | 'euforia'
  | 'frieza_emocional';

export type DubbingIntensityTier = 'leve' | 'moderada' | 'intensa' | 'extrema';

export type CinematicGenreId =
  | 'terror'
  | 'fantasia_epica'
  | 'ficcao_cientifica'
  | 'romance'
  | 'acao'
  | 'horror_cosmico'
  | 'suspense'
  | 'drama'
  | 'aventura'
  | 'historico_documental'
  | 'contemplativo';

export interface ExpressiveDimensions {
  intonation: string;
  rhythm: string;
  speedScale: number; // relative multiplier around 1.0
  intensity: number; // 0..1
  pitchGuidance: string;
  pauseBeforeMs: number;
  pauseAfterMs: number;
  emphasis: string;
  articulation: string;
  breathingSupportedNote: string;
  vocalPlacement: string;
  naturalnessGuard: string;
}

export interface DubbingEmotionTierProfile {
  tier: DubbingIntensityTier;
  label: string;
  directionCue: string;
  piperParams: {
    lengthScaleOffset: number;
    noiseScaleOffset: number;
    noiseWOffset: number;
    sentenceSilenceSec: number;
  };
  dimensions: ExpressiveDimensions;
  recommendMusicSilence: boolean;
}

export interface DubbingEmotionSpec {
  id: DubbingEmotionId;
  label: string;
  summary: string;
  keywords: string[];
  tiers: Record<DubbingIntensityTier, DubbingEmotionTierProfile>;
}

export interface CinematicGenreProfile {
  id: CinematicGenreId;
  label: string;
  summary: string;
  vocalPreset: StudioVocalPresetId;
  defaultMusicCategory: string;
  basePacingMultiplier: number;
  silenceWeight: number; // 0..1 how strongly to favor dramatic silence
  dramaticPauseScale: number;
  directionRules: string[];
}

export interface DubbingBeatDirection {
  index: number;
  text: string;
  isDialogue: boolean;
  speaker: string;
  emotionId: DubbingEmotionId;
  emotionLabel: string;
  intensityTier: DubbingIntensityTier;
  intensityLabel: string;
  sceneSituation: string;
  preRevelationPauseMs: number;
  piperParams: {
    lengthScale: number;
    noiseScale: number;
    noiseW: number;
    sentenceSilenceSec: number;
  };
  dimensions: ExpressiveDimensions;
  musicAtmosphereCue: 'normal' | 'suave' | 'tenso' | 'silencio_dramatico';
  contextTransitionNote: string;
}

export interface DubbingDirectionPlanPreview {
  genre: CinematicGenreProfile;
  recommendedVocalPreset: StudioVocalPresetId;
  honestPiperNote: string;
  totalBeats: number;
  dominantEmotions: Array<{ emotionId: DubbingEmotionId; label: string; count: number }>;
  dramaticSilenceMoments: number;
  beats: DubbingBeatDirection[];
}

const TIER_LABELS: Record<DubbingIntensityTier, string> = {
  leve: 'Leve',
  moderada: 'Moderada',
  intensa: 'Intensa',
  extrema: 'Extrema',
};

const TIER_SCALE: Record<DubbingIntensityTier, number> = {
  leve: 0.45,
  moderada: 0.85,
  intensa: 1.15,
  extrema: 1.38,
};

function round3(n: number): number {
  return Number(n.toFixed(3));
}

function makeEmotionSpec(def: {
  id: DubbingEmotionId;
  label: string;
  summary: string;
  keywords: string[];
  tierLabels: [string, string, string, string];
  baseLengthOffset: number;
  baseNoiseOffset: number;
  baseNoiseWOffset: number;
  baseSilenceSec: number;
  basePauseBeforeMs: number;
  basePauseAfterMs: number;
  intonation: string;
  rhythm: string;
  pitchGuidance: string;
  emphasis: string;
  articulation: string;
  vocalPlacement: string;
  cueBase: string;
  silenceOnHigh?: boolean;
}): DubbingEmotionSpec {
  const tiersOrder: DubbingIntensityTier[] = ['leve', 'moderada', 'intensa', 'extrema'];
  const tiers = {} as Record<DubbingIntensityTier, DubbingEmotionTierProfile>;

  tiersOrder.forEach((tier, idx) => {
    const scale = TIER_SCALE[tier];
    const lenOff = round3(Math.max(-0.18, Math.min(0.28, def.baseLengthOffset * scale)));
    const noiseOff = round3(Math.max(-0.12, Math.min(0.16, def.baseNoiseOffset * scale)));
    const noiseWOff = round3(Math.max(-0.1, Math.min(0.16, def.baseNoiseWOffset * scale)));
    const silSec = round3(
      Math.max(0.14, Math.min(0.75, def.baseSilenceSec + (idx - 1) * 0.08))
    );
    const pBefore = Math.round(def.basePauseBeforeMs * (0.7 + idx * 0.25));
    const pAfter = Math.round(def.basePauseAfterMs * (0.72 + idx * 0.25));
    const intensity = round3(Math.min(1, 0.28 + idx * 0.22));
    const speedScale = round3(1 / (1 + lenOff));

    tiers[tier] = {
      tier,
      label: def.tierLabels[idx] || `${def.label} ${TIER_LABELS[tier]}`,
      directionCue: `${def.cueBase} (nível: ${def.tierLabels[idx]}).`,
      piperParams: {
        lengthScaleOffset: lenOff,
        noiseScaleOffset: noiseOff,
        noiseWOffset: noiseWOff,
        sentenceSilenceSec: silSec,
      },
      dimensions: {
        intonation: def.intonation,
        rhythm: def.rhythm,
        speedScale,
        intensity,
        pitchGuidance: def.pitchGuidance,
        pauseBeforeMs: pBefore,
        pauseAfterMs: pAfter,
        emphasis: def.emphasis,
        articulation: def.articulation,
        breathingSupportedNote:
          'Piper local não sintetiza suspiros orgânicos nativamente; pausas reais de respiração são calibradas por silêncio limpo.',
        vocalPlacement: def.vocalPlacement,
        naturalnessGuard:
          'Evitar exagero caricatural; preservar a identidade natural do locutor em toda a obra.',
      },
      recommendMusicSilence: Boolean(def.silenceOnHigh && idx >= 2),
    };
  });

  return {
    id: def.id,
    label: def.label,
    summary: def.summary,
    keywords: def.keywords,
    tiers,
  };
}

export const DUBBING_EMOTION_CATALOG: DubbingEmotionSpec[] = [
  makeEmotionSpec({
    id: 'alegria',
    label: 'Alegria',
    summary: 'Calor luminoso, fluidez rítmica e leve sorriso na emissão.',
    keywords: ['sorriu', 'alegre', 'feliz', 'riso', 'gargalh', 'festa', 'contente', 'radiante', 'brilho nos olhos'],
    tierLabels: ['Contentamento', 'Alegria genuína', 'Entusiasmo vibrante', 'Júbilo pleno'],
    baseLengthOffset: -0.04,
    baseNoiseOffset: 0.04,
    baseNoiseWOffset: 0.04,
    baseSilenceSec: 0.24,
    basePauseBeforeMs: 110,
    basePauseAfterMs: 160,
    intonation: 'Luminosa e ascendente nas ideias positivas',
    rhythm: 'Ágil e fluido, sem soar apressado',
    pitchGuidance: 'Leve brilho médio-alto sem forçar agudos',
    emphasis: 'Palavras de abertura e desfecho otimistas',
    articulation: 'Leve e aberta nas vogais',
    vocalPlacement: 'Frontal e calorosa',
    cueBase: 'Interprete com calor genuíno e energia positiva',
  }),
  makeEmotionSpec({
    id: 'tristeza',
    label: 'Tristeza',
    summary: 'Delicadeza, contenção e pausas reflexivas que respeitam o peso da cena.',
    keywords: ['chor', 'lágrima', 'triste', 'luto', 'perda', 'adeus', 'dor', 'soluç', 'sozinho', 'vazio'],
    tierLabels: ['Tristeza discreta', 'Pesar sensível', 'Tristeza profunda', 'Dor devastadora'],
    baseLengthOffset: 0.1,
    baseNoiseOffset: -0.05,
    baseNoiseWOffset: -0.03,
    baseSilenceSec: 0.44,
    basePauseBeforeMs: 260,
    basePauseAfterMs: 360,
    intonation: 'Suavemente descendente, sem melodrama exagerado',
    rhythm: 'Contido, dando tempo para o ouvinte sentir cada frase',
    pitchGuidance: 'Médio-grave suave e acolhedor',
    emphasis: 'Sustentada nas palavras de ausência e memória',
    articulation: 'Delicada, consoantes suavizadas',
    vocalPlacement: 'Recuada e íntima',
    cueBase: 'Voz delicada e contida, com pausas respeitosas',
    silenceOnHigh: true,
  }),
  makeEmotionSpec({
    id: 'medo',
    label: 'Medo',
    summary: 'Hesitação, tensão e insegurança diante de ameaça real ou imaginada.',
    keywords: ['medo', 'receio', 'trem', 'assust', 'ameaça', 'passo atrás', 'apavor', 'pânico', 'fugir'],
    tierLabels: ['Medo leve', 'Medo crescente', 'Pânico', 'Pavor iminente'],
    baseLengthOffset: 0.06,
    baseNoiseOffset: 0.06,
    baseNoiseWOffset: 0.07,
    baseSilenceSec: 0.42,
    basePauseBeforeMs: 290,
    basePauseAfterMs: 360,
    intonation: 'Instável e cautelosa, evitando monotonia',
    rhythm: 'Irregular com micro-hesitações antes de confirmações',
    pitchGuidance: 'Contenção tensa sem sussurro artificial deformado',
    emphasis: 'Súbita nas pistas de perigo',
    articulation: 'Cautelosa e ligeiramente contida',
    vocalPlacement: 'Tensa e vigilante',
    cueBase: 'Demonstre insegurança e tensão contida, nunca apenas volume baixo',
    silenceOnHigh: true,
  }),
  makeEmotionSpec({
    id: 'terror',
    label: 'Terror',
    summary: 'Choque denso, silêncios significativos e gravidade diante do horrível.',
    keywords: ['terror', 'horror', 'pesadelo', 'monstro', 'sangue', 'cadáver', 'grito', 'abismo', 'pavor absoluto'],
    tierLabels: ['Pressentimento sombrio', 'Terror instalado', 'Terror agudo', 'Terror absoluto'],
    baseLengthOffset: 0.13,
    baseNoiseOffset: 0.05,
    baseNoiseWOffset: 0.06,
    baseSilenceSec: 0.56,
    basePauseBeforeMs: 420,
    basePauseAfterMs: 520,
    intonation: 'Densa, sombria e inesperada antes de revelações',
    rhythm: 'Suspenso com pausas carregadas',
    pitchGuidance: 'Grave contido e tenso, sem distorção sintética',
    emphasis: 'Cirúrgica no detalhe perturbador',
    articulation: 'Precisa, destacando cada consoante em suspense',
    vocalPlacement: 'Profunda e opressiva',
    cueBase: 'Sustente silêncios significativos antes do impacto dramático',
    silenceOnHigh: true,
  }),
  makeEmotionSpec({
    id: 'ansiedade',
    label: 'Ansiedade',
    summary: 'Pressa contida, expectativa nervosa e dificuldade em repousar o pensamento.',
    keywords: ['ansios', 'nervos', 'coração aceler', 'impacien', 'angústia', 'esperava', 'suor frio', 'relógio'],
    tierLabels: ['Inquietação', 'Ansiedade nítida', 'Apreensão aguda', 'Aflição sufocante'],
    baseLengthOffset: -0.05,
    baseNoiseOffset: 0.06,
    baseNoiseWOffset: 0.06,
    baseSilenceSec: 0.24,
    basePauseBeforeMs: 140,
    basePauseAfterMs: 190,
    intonation: 'Inacabada, sugerindo urgência psicológica',
    rhythm: 'Levemente acelerado com cortes rápidos entre frases',
    pitchGuidance: 'Tenso e ligeiramente suspenso',
    emphasis: 'Repetida nos gatilhos de espera e risco',
    articulation: 'Ágil e precisa',
    vocalPlacement: 'Mais alta na respiração e alerta',
    cueBase: 'Conduza inquietação crescente sem perder clareza',
  }),
  makeEmotionSpec({
    id: 'raiva',
    label: 'Raiva',
    summary: 'Firmeza incisiva, energia contida ou explosiva com dicção marcada.',
    keywords: ['raiva', 'fúria', 'ódio', 'gritou', 'basta', 'maldit', 'irritad', 'exigiu', 'cerr', 'punho'],
    tierLabels: ['Irritação controlada', 'Raiva firme', 'Cólera intensa', 'Fúria incontida'],
    baseLengthOffset: -0.06,
    baseNoiseOffset: 0.07,
    baseNoiseWOffset: 0.06,
    baseSilenceSec: 0.22,
    basePauseBeforeMs: 150,
    basePauseAfterMs: 220,
    intonation: 'Decidida e cortante, sem gritar artificialmente',
    rhythm: 'Marcado e direto nas sílabas tônicas',
    pitchGuidance: 'Firme no centro vocal, ataque incisivo',
    emphasis: 'Pesada em verbos de ação e acusação',
    articulation: 'Incisiva e bem recortada',
    vocalPlacement: 'Apoiada no peito, direta',
    cueBase: 'Use firmeza e articulação incisiva, evitando apenas aumentar volume',
  }),
  makeEmotionSpec({
    id: 'surpresa',
    label: 'Surpresa',
    summary: 'Mudança súbita de ritmo e pausa dramática antes da informação inesperada.',
    keywords: ['surpres', 'repente', 'inesperad', 'choque', 'não podia acreditar', 'espanto', 'subitamente', 'revel'],
    tierLabels: ['Estranhamento leve', 'Surpresa clara', 'Espanto súbito', 'Choque absoluto'],
    baseLengthOffset: -0.03,
    baseNoiseOffset: 0.06,
    baseNoiseWOffset: 0.08,
    baseSilenceSec: 0.34,
    basePauseBeforeMs: 320,
    basePauseAfterMs: 280,
    intonation: 'Quebra de expectativa clara após breve suspensão',
    rhythm: 'Pausa antes do dado novo seguida de ataque mais desperto',
    pitchGuidance: 'Abertura imediata de energia',
    emphasis: 'Forte exatamente na revelação',
    articulation: 'Desperta e nítida',
    vocalPlacement: 'Aberta e espontânea',
    cueBase: 'Faça uma pausa dramática curta antes de revelar a informação inesperada',
    silenceOnHigh: true,
  }),
  makeEmotionSpec({
    id: 'curiosidade',
    label: 'Curiosidade',
    summary: 'Atenção desperta, convite à descoberta e leve leveza inquisitiva.',
    keywords: ['curios', 'pergunta', 'por quê', 'será que', 'descobr', 'investig', 'pista', 'estranho objeto'],
    tierLabels: ['Interesse leve', 'Curiosidade ativa', 'Fascínio investigativo', 'Obsessão pela resposta'],
    baseLengthOffset: -0.02,
    baseNoiseOffset: 0.04,
    baseNoiseWOffset: 0.04,
    baseSilenceSec: 0.28,
    basePauseBeforeMs: 140,
    basePauseAfterMs: 200,
    intonation: 'Suspensa e convidativa no final de perguntas',
    rhythm: 'Ágil, acompanhando o raciocínio do personagem',
    pitchGuidance: 'Médio com leve elevação inquisitiva',
    emphasis: 'Nos detalhes e enigmas recém-notados',
    articulation: 'Atenta e limpa',
    vocalPlacement: 'Próxima e engajada',
    cueBase: 'Mantenha interesse vivo como quem acompanha uma descoberta real',
  }),
  makeEmotionSpec({
    id: 'serenidade',
    label: 'Serenidade',
    summary: 'Equilíbrio calmo, respiração ampla e cadência repousante.',
    keywords: ['calm', 'seren', 'paz', 'silêncio tranquilo', 'brisa', 'suave', 'horizonte', 'amanhec', 'harmonia'],
    tierLabels: ['Tranquilidade', 'Serenidade plena', 'Paz profunda', 'Quietude absoluta'],
    baseLengthOffset: 0.05,
    baseNoiseOffset: -0.04,
    baseNoiseWOffset: -0.03,
    baseSilenceSec: 0.36,
    basePauseBeforeMs: 180,
    basePauseAfterMs: 240,
    intonation: 'Estável e fluida, sem tensões bruscas',
    rhythm: 'Cadenciado e regular, confortável para longas audições',
    pitchGuidance: 'Natural no registro médio do locutor',
    emphasis: 'Discreta e orgânica',
    articulation: 'Macia e transparente',
    vocalPlacement: 'Relaxada e aberta',
    cueBase: 'Leitura serena e respiração equilibrada, sem pressa',
  }),
  makeEmotionSpec({
    id: 'melancolia',
    label: 'Melancolia',
    summary: 'Nostalgia agridoce, tempo alongado e contensão poética.',
    keywords: ['melanc', 'saudad', 'outono', 'lembran', 'passado', 'cinza', 'antigo', 'esquecid', 'solitár'],
    tierLabels: ['Nostalgia suave', 'Melancolia lírica', 'Peso saudoso', 'Desalento poético'],
    baseLengthOffset: 0.1,
    baseNoiseOffset: -0.05,
    baseNoiseWOffset: -0.03,
    baseSilenceSec: 0.44,
    basePauseBeforeMs: 260,
    basePauseAfterMs: 360,
    intonation: 'Descendente e evocativa',
    rhythm: 'Contemplativo, saboreando pausas longas',
    pitchGuidance: 'Médio-grave suave',
    emphasis: 'Nos contrastes entre ontem e hoje',
    articulation: 'Aveludada e calma',
    vocalPlacement: 'Quente e introspectiva',
    cueBase: 'Traga nostalgia contida e delicadeza nas pausas',
  }),
  makeEmotionSpec({
    id: 'esperanca',
    label: 'Esperança',
    summary: 'Abertura gradual de luz e firmeza serena olhando adiante.',
    keywords: ['esperanç', 'amanhã', 'acreditar', 'renasc', 'luz', 'caminho', 'possível', 'sobreviv', 'promessa'],
    tierLabels: ['Sinal sutil', 'Esperança firme', 'Confiança renovada', 'Certo triunfo interior'],
    baseLengthOffset: 0.01,
    baseNoiseOffset: 0.02,
    baseNoiseWOffset: 0.02,
    baseSilenceSec: 0.3,
    basePauseBeforeMs: 170,
    basePauseAfterMs: 230,
    intonation: 'Progressivamente ascendente e acolhedora',
    rhythm: 'Estável e firme, ganhando leve impulso',
    pitchGuidance: 'Aberto e caloroso',
    emphasis: 'Nos verbos de futuro e superação',
    articulation: 'Limpa e inspiradora',
    vocalPlacement: 'Luminosa e centrada',
    cueBase: 'Transfira abertura emocional crescente e segurança serena',
  }),
  makeEmotionSpec({
    id: 'desespero',
    label: 'Desespero',
    summary: 'Perda de chão, urgência dolorosa e fragilidade exposta.',
    keywords: ['desesper', 'socorro', 'perdido', 'não há saída', 'impossível', 'arruin', 'suplic', 'agonia'],
    tierLabels: ['Frustração aguda', 'Desespero crescente', 'Colapso emocional', 'Desespero absoluto'],
    baseLengthOffset: -0.02,
    baseNoiseOffset: 0.08,
    baseNoiseWOffset: 0.09,
    baseSilenceSec: 0.38,
    basePauseBeforeMs: 250,
    basePauseAfterMs: 360,
    intonation: 'Quebrada e urgente',
    rhythm: 'Oscilante entre pressa e pausas súbitas',
    pitchGuidance: 'Intenso e vulnerável sem perder inteligibilidade',
    emphasis: 'Crua nos pedidos de ajuda ou negações',
    articulation: 'Tensa e fragmentada pelo ritmo',
    vocalPlacement: 'Urgente e desprotegida',
    cueBase: 'Expresse urgência e vulnerabilidade com pausas abruptas naturais',
    silenceOnHigh: true,
  }),
  makeEmotionSpec({
    id: 'misterio',
    label: 'Mistério',
    summary: 'Curiosidade sombria, economia vocal e espaço para o não dito.',
    keywords: ['mistéri', 'segredo', 'enigma', 'sombra', 'sussurr', 'proibid', 'ocult', 'escondid', 'silencios'],
    tierLabels: ['Indício sutil', 'Clima de mistério', 'Enigma denso', 'Segredo impenetrável'],
    baseLengthOffset: 0.08,
    baseNoiseOffset: 0.02,
    baseNoiseWOffset: 0.03,
    baseSilenceSec: 0.46,
    basePauseBeforeMs: 280,
    basePauseAfterMs: 350,
    intonation: 'Enigmática, sugerindo camadas ocultas',
    rhythm: 'Pausado e controlado, deixando perguntas pairarem',
    pitchGuidance: 'Centro-grave estável e intrigante',
    emphasis: 'Sutil nos termos-chave da pista',
    articulation: 'Delicada mas muito nítida',
    vocalPlacement: 'Próxima e velada',
    cueBase: 'Dê espaço para o não dito e mantenha serenidade intrigante',
  }),
  makeEmotionSpec({
    id: 'ironia',
    label: 'Ironia',
    summary: 'Duplo sentido calculado, pausa maliciosa e leve distanciamento.',
    keywords: ['ironi', 'claro que sim', 'genial', 'que maravilha', 'imagina', 'evidentemente', 'zomb', 'deboc'],
    tierLabels: ['Toque irônico', 'Ironia evidente', 'Ironia mordaz', 'Ironia cortante'],
    baseLengthOffset: 0.03,
    baseNoiseOffset: 0.03,
    baseNoiseWOffset: 0.05,
    baseSilenceSec: 0.32,
    basePauseBeforeMs: 200,
    basePauseAfterMs: 250,
    intonation: 'Com leve torção crítica sem exagero teatral',
    rhythm: 'Cadenciado com breve parada antes da palavra irônica',
    pitchGuidance: 'Controlado e levemente seco',
    emphasis: 'Seletiva na expressão de duplo sentido',
    articulation: 'Elegante e precisa',
    vocalPlacement: 'Seca e calculada',
    cueBase: 'Use pausas sutis antes da expressão irônica para evidenciar o duplo sentido',
  }),
  makeEmotionSpec({
    id: 'sarcasmo',
    label: 'Sarcasmo',
    summary: 'Mordacidade direta, contraste seco e ritmo afiado.',
    keywords: ['sarcasm', 'espert', 'parabéns', 'brilhante ideia', 'patétic', 'ridícul', 'grande favor'],
    tierLabels: ['Alfinetada leve', 'Sarcasmo nítido', 'Sarcasmo ácido', 'Sarcasmo implacável'],
    baseLengthOffset: 0.02,
    baseNoiseOffset: 0.04,
    baseNoiseWOffset: 0.06,
    baseSilenceSec: 0.28,
    basePauseBeforeMs: 180,
    basePauseAfterMs: 240,
    intonation: 'Ácida e contrastada',
    rhythm: 'Enxuto com pausas de efeito seco',
    pitchGuidance: 'Médio firme com quedas incisivas',
    emphasis: 'Dura nos elogios invertidos',
    articulation: 'Afiada e limpa',
    vocalPlacement: 'Frontal e seca',
    cueBase: 'Corte o excesso emocional e valorize a precisão seca da frase',
  }),
  makeEmotionSpec({
    id: 'autoridade',
    label: 'Autoridade',
    summary: 'Segurança inabalável, voz assentada e ritmo de comando.',
    keywords: ['ordem', 'decreto', 'exijo', 'senhores', 'coronel', 'rei', 'juiz', 'silêncio!', 'comando', 'obedeç'],
    tierLabels: ['Firmeza serena', 'Autoridade clara', 'Comando imperioso', 'Autoridade absoluta'],
    baseLengthOffset: 0.05,
    baseNoiseOffset: -0.04,
    baseNoiseWOffset: -0.03,
    baseSilenceSec: 0.34,
    basePauseBeforeMs: 210,
    basePauseAfterMs: 280,
    intonation: 'Assertiva, conclusiva nos finais de frase',
    rhythm: 'Firme e sem pressa; quem manda não corre',
    pitchGuidance: 'Grave-médio estável e apoiado',
    emphasis: 'Consistente em diretrizes e nomes',
    articulation: 'Muito clara e decisiva',
    vocalPlacement: 'Peitoral, sólida e segura',
    cueBase: 'Projete segurança e firmeza sem elevar agressivamente o volume',
  }),
  makeEmotionSpec({
    id: 'reverencia',
    label: 'Reverência',
    summary: 'Respeito solene, grandeza contida e pausas cerimoniosas.',
    keywords: ['sagrado', 'templo', 'deus', 'juramento', 'honra', 'catedral', 'eterno', 'altar', 'prece', 'memória eterna'],
    tierLabels: ['Respeito sereno', 'Reverência solene', 'Veneração profunda', 'Solenidade sagrada'],
    baseLengthOffset: 0.12,
    baseNoiseOffset: -0.06,
    baseNoiseWOffset: -0.04,
    baseSilenceSec: 0.48,
    basePauseBeforeMs: 320,
    basePauseAfterMs: 420,
    intonation: 'Nobre, calma e sustentada',
    rhythm: 'Cerimonioso e generoso nas pausas',
    pitchGuidance: 'Profundo e sereno',
    emphasis: 'Sóbria nos conceitos elevados',
    articulation: 'Solene e aberta',
    vocalPlacement: 'Ampla e ressonante',
    cueBase: 'Mantenha solenidade natural e pausas cerimoniosas',
  }),
  makeEmotionSpec({
    id: 'ternura',
    label: 'Ternura',
    summary: 'Afeto delicado, calor humano e intimidade acolhedora.',
    keywords: ['carinho', 'abraç', 'amor', 'meu bem', 'filh', 'ternur', 'delicad', 'coração', 'beijo', 'cuidado'],
    tierLabels: ['Acolhimento suave', 'Ternura sincera', 'Afeto profundo', 'Devoção íntima'],
    baseLengthOffset: 0.06,
    baseNoiseOffset: -0.03,
    baseNoiseWOffset: 0.01,
    baseSilenceSec: 0.34,
    basePauseBeforeMs: 180,
    basePauseAfterMs: 260,
    intonation: 'Carinhosa e envolvente',
    rhythm: 'Tranquilo e próximo',
    pitchGuidance: 'Macio e caloroso',
    emphasis: 'Doce nas palavras de afeto',
    articulation: 'Suave e limpa',
    vocalPlacement: 'Íntima e aconchegante',
    cueBase: 'Aproxime a interpretação com doçura contida e naturalidade',
  }),
  makeEmotionSpec({
    id: 'euforia',
    label: 'Euforia',
    summary: 'Pico de energia triunfante, ritmo pulsante e entusiasmo expansivo.',
    keywords: ['vitória', 'conseguimos', 'triunfo', 'eufori', 'êxtase', 'incrível', 'glória', 'viva!', 'extraordinár'],
    tierLabels: ['Empolgação', 'Euforia clara', 'Êxtase vibrante', 'Triunfo arrebatador'],
    baseLengthOffset: -0.08,
    baseNoiseOffset: 0.07,
    baseNoiseWOffset: 0.07,
    baseSilenceSec: 0.18,
    basePauseBeforeMs: 90,
    basePauseAfterMs: 140,
    intonation: 'Expansiva e energética',
    rhythm: 'Pulso acelerado porém totalmente inteligível',
    pitchGuidance: 'Energia brilhante sem estourar picos',
    emphasis: 'Forte em exclamações e conquistas',
    articulation: 'Viva e projetada',
    vocalPlacement: 'Aberta e vibrante',
    cueBase: 'Entregue energia ascendente e celebração genuína',
  }),
  makeEmotionSpec({
    id: 'frieza_emocional',
    label: 'Frieza Emocional',
    summary: 'Distanciamento controlado, precisão clínica e ausência deliberada de afeto.',
    keywords: ['frio', 'indiferen', 'gélido', 'calcul', 'sem emoção', 'impassív', 'inexoráv', 'estritamente lógico'],
    tierLabels: ['Distanciamento leve', 'Frieza contida', 'Impassibilidade gélida', 'Ausência total de afeto'],
    baseLengthOffset: 0.04,
    baseNoiseOffset: -0.08,
    baseNoiseWOffset: -0.07,
    baseSilenceSec: 0.32,
    basePauseBeforeMs: 210,
    basePauseAfterMs: 260,
    intonation: 'Contida, precisa e deliberadamente nivelada',
    rhythm: 'Metódico e econômico',
    pitchGuidance: 'Seco e estável',
    emphasis: 'Rara e cirúrgica',
    articulation: 'Cirúrgica e impecável',
    vocalPlacement: 'Distante e impecável',
    cueBase: 'Reduza variações afetivas e entregue dicção gélida e precisa',
  }),
];

export const CINEMATIC_GENRE_PROFILES: CinematicGenreProfile[] = [
  {
    id: 'terror',
    label: 'Terror',
    summary: 'Interpretação tensa, silêncios significativos, mudanças sutis de intensidade e suspense.',
    vocalPreset: 'cinematografico',
    defaultMusicCategory: 'terror_psicologico',
    basePacingMultiplier: 1.08,
    silenceWeight: 0.9,
    dramaticPauseScale: 1.28,
    directionRules: [
      'Usar silêncios significativos antes de revelações e aparições.',
      'Evitar exageros constantes; contrastar trechos calmos com tensão súbita.',
      'Priorizar hesitação e insegurança em cenas de medo crescente.',
    ],
  },
  {
    id: 'fantasia_epica',
    label: 'Fantasia Épica',
    summary: 'Voz expressiva, grandiosidade nobre e interpretação adequada aos momentos heroicos.',
    vocalPreset: 'cinematografico',
    defaultMusicCategory: 'fantasia_epica',
    basePacingMultiplier: 1.02,
    silenceWeight: 0.45,
    dramaticPauseScale: 1.12,
    directionRules: [
      'Valorizar nomes próprios, juramentos e descrições de escala épica.',
      'Acelerar com fluidez nas batalhas e abrir o ritmo nas paisagens.',
    ],
  },
  {
    id: 'ficcao_cientifica',
    label: 'Ficção Científica',
    summary: 'Narração clara, atmosferas de mistério e rigor articulatório para termos técnicos.',
    vocalPreset: 'claro_documental',
    defaultMusicCategory: 'suspense',
    basePacingMultiplier: 1.0,
    silenceWeight: 0.5,
    dramaticPauseScale: 1.06,
    directionRules: [
      'Manter inteligibilidade impecável em termos científicos e siglas.',
      'Construir clima de admiração e mistério diante do desconhecido tecnológico.',
    ],
  },
  {
    id: 'romance',
    label: 'Romance',
    summary: 'Voz delicada, naturalidade, intimidade e sensibilidade emocional.',
    vocalPreset: 'intimista',
    defaultMusicCategory: 'romance',
    basePacingMultiplier: 1.05,
    silenceWeight: 0.55,
    dramaticPauseScale: 1.1,
    directionRules: [
      'Aproximar a colocação vocal e suavizar o ataque consonantal.',
      'Dar espaço a olhares, silêncios e diálogos íntimos sem pressa.',
    ],
  },
  {
    id: 'acao',
    label: 'Ação',
    summary: 'Ritmo dinâmico, intensidade crescente e pausas estrategicamente posicionadas.',
    vocalPreset: 'crisp_broadcast',
    defaultMusicCategory: 'aventura',
    basePacingMultiplier: 0.93,
    silenceWeight: 0.25,
    dramaticPauseScale: 0.88,
    directionRules: [
      'Manter pulso ágil com articulação incisiva em verbos de movimento.',
      'Reservar pausa curta logo antes de impactos e reviravoltas.',
    ],
  },
  {
    id: 'horror_cosmico',
    label: 'Horror Cósmico',
    summary: 'Estranheza, inquietação, mistério e impotência diante do desconhecido ancestral.',
    vocalPreset: 'cinematografico',
    defaultMusicCategory: 'horror_cosmico',
    basePacingMultiplier: 1.13,
    silenceWeight: 0.95,
    dramaticPauseScale: 1.35,
    directionRules: [
      'Cadência solene e hipnótica em descrições antigas e incompreensíveis.',
      'Silêncio dramático como recurso central em revelações cósmicas.',
    ],
  },
  {
    id: 'suspense',
    label: 'Suspense e Investigação',
    summary: 'Expectativa passo a passo, foco analítico e pistas sublinhadas por pausas curtas.',
    vocalPreset: 'crisp_broadcast',
    defaultMusicCategory: 'suspense',
    basePacingMultiplier: 1.03,
    silenceWeight: 0.72,
    dramaticPauseScale: 1.18,
    directionRules: ['Pausas calculadas antes de descobertas e contradições.'],
  },
  {
    id: 'drama',
    label: 'Drama',
    summary: 'Humanidade contida, naturalidade nas conversas e peso emocional equilibrado.',
    vocalPreset: 'warm_studio',
    defaultMusicCategory: 'drama',
    basePacingMultiplier: 1.05,
    silenceWeight: 0.65,
    dramaticPauseScale: 1.12,
    directionRules: ['Respeitar silêncios em despedidas e confissões difíceis.'],
  },
  {
    id: 'aventura',
    label: 'Aventura',
    summary: 'Energia envolvente, ritmo aberto e senso contínuo de descoberta.',
    vocalPreset: 'crisp_broadcast',
    defaultMusicCategory: 'aventura',
    basePacingMultiplier: 0.97,
    silenceWeight: 0.3,
    dramaticPauseScale: 0.96,
    directionRules: ['Equilibrar movimento nos trechos de jornada com fôlego nos cenários.'],
  },
  {
    id: 'historico_documental',
    label: 'Histórico / Documental',
    summary: 'Sobriedade, clareza editorial e credibilidade narrativa.',
    vocalPreset: 'claro_documental',
    defaultMusicCategory: 'historico_documental',
    basePacingMultiplier: 1.01,
    silenceWeight: 0.35,
    dramaticPauseScale: 1.02,
    directionRules: ['Pronúncia fiel de datas, títulos e nomes históricos.'],
  },
  {
    id: 'contemplativo',
    label: 'Contemplativo / Filosófico',
    summary: 'Cadência reflexiva, calma profunda e espaço para absorção de ideias.',
    vocalPreset: 'warm_studio',
    defaultMusicCategory: 'contemplativo',
    basePacingMultiplier: 1.08,
    silenceWeight: 0.6,
    dramaticPauseScale: 1.2,
    directionRules: ['Pausas generosas após perguntas abertas e reflexões.'],
  },
];

export function resolveCinematicGenre(raw?: string | null): CinematicGenreProfile {
  const norm = String(raw || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .trim();

  if (norm.includes('lovecraft') || norm.includes('cosmic')) {
    return CINEMATIC_GENRE_PROFILES.find((g) => g.id === 'horror_cosmico')!;
  }
  if (norm.includes('terror') || norm.includes('horror')) {
    return CINEMATIC_GENRE_PROFILES.find((g) => g.id === 'terror')!;
  }
  if (norm.includes('epica') || norm.includes('alta fantasia') || norm.includes('fantasia')) {
    return CINEMATIC_GENRE_PROFILES.find((g) => g.id === 'fantasia_epica')!;
  }
  if (norm.includes('ficcao') || norm.includes('sci-fi') || norm.includes('scifi') || norm.includes('cientifica')) {
    return CINEMATIC_GENRE_PROFILES.find((g) => g.id === 'ficcao_cientifica')!;
  }
  if (norm.includes('romance')) {
    return CINEMATIC_GENRE_PROFILES.find((g) => g.id === 'romance')!;
  }
  if (norm.includes('acao') || norm.includes('action')) {
    return CINEMATIC_GENRE_PROFILES.find((g) => g.id === 'acao')!;
  }
  if (norm.includes('suspense') || norm.includes('investig') || norm.includes('thriller')) {
    return CINEMATIC_GENRE_PROFILES.find((g) => g.id === 'suspense')!;
  }
  if (norm.includes('drama') || norm.includes('traged')) {
    return CINEMATIC_GENRE_PROFILES.find((g) => g.id === 'drama')!;
  }
  if (norm.includes('aventur')) {
    return CINEMATIC_GENRE_PROFILES.find((g) => g.id === 'aventura')!;
  }
  if (norm.includes('histor') || norm.includes('document')) {
    return CINEMATIC_GENRE_PROFILES.find((g) => g.id === 'historico_documental')!;
  }
  if (norm.includes('contempla') || norm.includes('filosof')) {
    return CINEMATIC_GENRE_PROFILES.find((g) => g.id === 'contemplativo')!;
  }
  return CINEMATIC_GENRE_PROFILES.find((g) => g.id === 'drama')!;
}

export function getDubbingEmotionSpec(emotionId: DubbingEmotionId): DubbingEmotionSpec {
  return (
    DUBBING_EMOTION_CATALOG.find((e) => e.id === emotionId) ??
    DUBBING_EMOTION_CATALOG.find((e) => e.id === 'serenidade')!
  );
}

function classifySingleBeat(
  text: string,
  prevEmotion: DubbingEmotionId | null,
  prevIntensityIdx: number
): {
  emotionId: DubbingEmotionId;
  intensityTier: DubbingIntensityTier;
  situation: string;
  isRevelation: boolean;
} {
  const lower = text.toLowerCase();
  const isRevelation =
    /\b(de repente|subitamente|revelou|descobriu que|era ele|era ela|na verdade|a verdade é|mas então|quando abriu)\b/.test(
      lower
    );

  let bestId: DubbingEmotionId = 'serenidade';
  let bestScore = 0;

  for (const spec of DUBBING_EMOTION_CATALOG) {
    let score = 0;
    for (const kw of spec.keywords) {
      if (lower.includes(kw)) score += kw.length > 6 ? 2.4 : 1.7;
    }
    if (score > 0 && prevEmotion === spec.id) {
      // Context continuity bonus prevents jittery mood jumping sentence by sentence
      score += 0.9;
    }
    if (score > bestScore) {
      bestScore = score;
      bestId = spec.id;
    }
  }

  if (bestScore === 0) {
    if (text.includes('?')) bestId = 'curiosidade';
    else if (prevEmotion && ['terror', 'medo', 'suspense', 'misterio'].includes(prevEmotion)) {
      bestId = prevEmotion === 'terror' ? 'medo' : prevEmotion;
    } else {
      bestId = 'serenidade';
    }
  }

  // Intensity tier derived from punctuation, lexical urgency, and escalation from prior beat
  const exclamations = (text.match(/!/g) || []).length;
  const ellipses = (text.match(/\.\.\.|…/g) || []).length;
  const uppercaseWords = (text.match(/\b[A-ZÁÉÍÓÚÂÊÔÃÕÇ]{3,}\b/g) || []).length;
  const hasAbsolute =
    /\b(absolut|completamente|terrível|insuportáv|jamais|nunca mais|impossível|extremo|desesperad|morte|sangue|pavor)\b/.test(
      lower
    );

  let tierIdx = bestScore >= 4.2 ? 2 : bestScore >= 2.2 ? 1 : 0;
  if (exclamations >= 2 || hasAbsolute) tierIdx = Math.min(3, tierIdx + 1);
  if (uppercaseWords >= 1 || ellipses >= 2) tierIdx = Math.min(3, Math.max(tierIdx, 1));
  if (prevEmotion === bestId && prevIntensityIdx >= 1 && bestScore >= 2.0) {
    // Emotional escalation across consecutive beats
    tierIdx = Math.min(3, Math.max(tierIdx, Math.min(2, prevIntensityIdx + 1)));
  }

  const tiers: DubbingIntensityTier[] = ['leve', 'moderada', 'intensa', 'extrema'];
  const intensityTier = tiers[tierIdx];

  let situation = 'Narração contínua';
  if (isRevelation) situation = 'Revelação dramática / virada de cena';
  else if (/^["“—–-]/.test(text.trim())) situation = 'Diálogo direto';
  else if (text.includes('?')) situation = 'Indagação / reflexão';
  else if (tierIdx >= 2) situation = 'Clímax emocional';

  return { emotionId: bestId, intensityTier, situation, isRevelation };
}

/**
 * Context-aware dubbing direction analyzer.
 * Evaluates full beat sequences considering previous & next beats, emotional escalation,
 * dramatic pre-revelation pauses, silence recommendations, and honest Piper parameters.
 */
export function analyzeDubbingSceneSequence(params: {
  text: string;
  genre?: string | null;
  baseLengthScale?: number;
  baseNoiseScale?: number;
  baseNoiseW?: number;
}): DubbingDirectionPlanPreview {
  const genre = resolveCinematicGenre(params.genre);
  const baseLen = params.baseLengthScale ?? 1.0 * genre.basePacingMultiplier;
  const baseNoise = params.baseNoiseScale ?? 0.62;
  const baseNoiseW = params.baseNoiseW ?? 0.72;

  const rawChunks = params.text
    .split(/\n{2,}|\r?\n(?=[—–"“])/)
    .map((c) => c.trim())
    .filter(Boolean);

  const roughUnits: string[] = [];
  for (const chunk of rawChunks) {
    if (chunk.length <= 360) {
      roughUnits.push(chunk);
    } else {
      const sentences = chunk.match(/[^.!?…]+[.!?…]+(?:\s+|$)|[^.!?…]+$/g) || [chunk];
      let acc = '';
      for (const s of sentences) {
        if ((acc + ' ' + s).trim().length > 320 && acc.trim()) {
          roughUnits.push(acc.trim());
          acc = s;
        } else {
          acc = (acc + ' ' + s).trim();
        }
      }
      if (acc.trim()) roughUnits.push(acc.trim());
    }
  }

  let prevEmotion: DubbingEmotionId | null = null;
  let prevIntensityIdx = 0;
  const emotionCounts = new Map<DubbingEmotionId, number>();
  let dramaticSilenceMoments = 0;

  const classified = roughUnits.map((unit) => {
    const res = classifySingleBeat(unit, prevEmotion, prevIntensityIdx);
    prevEmotion = res.emotionId;
    prevIntensityIdx = ['leve', 'moderada', 'intensa', 'extrema'].indexOf(res.intensityTier);
    return { text: unit, ...res };
  });

  const beats: DubbingBeatDirection[] = classified.map((item, idx) => {
    const spec = getDubbingEmotionSpec(item.emotionId);
    const tier = spec.tiers[item.intensityTier];
    const nextItem = classified[idx + 1] ?? null;
    const prevItem = classified[idx - 1] ?? null;

    const isDialogue = /^["“—–-]/.test(item.text.trim());
    const speakerMatch = item.text.match(
      /(?:disse|perguntou|respondeu|murmurou|gritou|sussurrou)\s+([A-ZÁÉÍÓÚÂÊÔÃÕÇ][a-záéíóúâêôãõç]+)/
    );
    const speaker = isDialogue ? speakerMatch?.[1] || 'Personagem' : 'Narrador';

    // Lookahead pause: if NEXT beat is a sudden revelation or terror spike, suspend cleanly
    const preRevPause =
      item.isRevelation || (nextItem && nextItem.isRevelation)
        ? Math.round(320 * genre.dramaticPauseScale)
        : 0;

    const musicCue: DubbingBeatDirection['musicAtmosphereCue'] =
      tier.recommendMusicSilence || (item.isRevelation && genre.silenceWeight >= 0.65)
        ? 'silencio_dramatico'
        : ['terror', 'medo', 'horror_cosmico' as string, 'desespero'].includes(item.emotionId)
          ? 'tenso'
          : isDialogue || ['ternura', 'tristeza', 'melancolia', 'serenidade'].includes(item.emotionId)
            ? 'suave'
            : 'normal';

    if (musicCue === 'silencio_dramatico') dramaticSilenceMoments++;
    emotionCounts.set(item.emotionId, (emotionCounts.get(item.emotionId) ?? 0) + 1);

    const transitionParts: string[] = [];
    if (prevItem && prevItem.emotionId !== item.emotionId) {
      transitionParts.push(`Transição de ${getDubbingEmotionSpec(prevItem.emotionId).label} -> ${spec.label}`);
    } else if (prevItem && prevItem.intensityTier !== item.intensityTier) {
      transitionParts.push(`Evolução de intensidade (${prevItem.intensityTier} -> ${item.intensityTier})`);
    }
    if (preRevPause > 0) transitionParts.push(`Pausa dramática pré-revelação (+${preRevPause}ms)`);
    if (musicCue === 'silencio_dramatico') transitionParts.push('Recomenda silêncio musical nesta cena');

    return {
      index: idx,
      text: item.text,
      isDialogue,
      speaker,
      emotionId: item.emotionId,
      emotionLabel: spec.label,
      intensityTier: item.intensityTier,
      intensityLabel: tier.label,
      sceneSituation: item.situation,
      preRevelationPauseMs: preRevPause,
      piperParams: {
        lengthScale: round3(Math.max(0.75, Math.min(1.42, baseLen + tier.piperParams.lengthScaleOffset))),
        noiseScale: round3(Math.max(0.35, Math.min(0.88, baseNoise + tier.piperParams.noiseScaleOffset))),
        noiseW: round3(Math.max(0.4, Math.min(0.96, baseNoiseW + tier.piperParams.noiseWOffset))),
        sentenceSilenceSec: round3(
          Math.max(0.14, Math.min(0.8, tier.piperParams.sentenceSilenceSec * genre.dramaticPauseScale))
        ),
      },
      dimensions: {
        ...tier.dimensions,
        pauseBeforeMs: Math.round(tier.dimensions.pauseBeforeMs * genre.dramaticPauseScale) + preRevPause,
        pauseAfterMs: Math.round(tier.dimensions.pauseAfterMs * genre.dramaticPauseScale),
      },
      musicAtmosphereCue: musicCue,
      contextTransitionNote: transitionParts.join(' · ') || 'Continuidade emocional estável',
    };
  });

  const dominantEmotions = Array.from(emotionCounts.entries())
    .map(([emotionId, count]) => ({
      emotionId,
      label: getDubbingEmotionSpec(emotionId).label,
      count,
    }))
    .sort((a, b) => b.count - a.count);

  return {
    genre,
    recommendedVocalPreset: genre.vocalPreset,
    honestPiperNote:
      'O Piper local (MIT) controla nativamente velocidade (--length_scale), variação expressiva (--noise_scale / --noise_w), silêncio entre frases (--sentence_silence) e locutor (--speaker em modelos multi-speaker). Não promete choro, grito nem respiração orgânica sintética; equalização, de-esser e compressão transparentes são aplicadas pelo FFmpeg local.',
    totalBeats: beats.length,
    dominantEmotions,
    dramaticSilenceMoments,
    beats,
  };
}
