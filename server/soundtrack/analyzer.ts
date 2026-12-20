import type {
  BookRecord,
  NarrativeDirectionPlan,
  NarrationStyleId,
  SegmentRecord,
  SoundtrackBookAnalysis,
  SoundtrackCategoryId,
  SoundtrackCategoryScore,
  SoundtrackCue,
  SoundtrackJobConfig,
  SoundtrackMode,
} from '../types.ts';
import {
  DEFAULT_UNIVERSAL_TRACK_ID,
  getSoundtrackCategory,
  getSoundtrackTrack,
  getTracksByCategory,
} from './library.ts';

interface CategoryRule {
  categoryId: SoundtrackCategoryId;
  label: string;
  keywords: RegExp[];
  styleMatches: NarrationStyleId[];
  weight: number;
}

const CATEGORY_RULES: CategoryRule[] = [
  {
    categoryId: 'fantasia',
    label: 'Fantasia',
    keywords: [
      /\b(magia|feiti[cç]o|feiticeir[oa]|elf[oa]s?|fada|floresta encantada|reino|brux[oa]|encantament[oa]|runa|alquimia|drag[aã]o|grim[oó]rio|po[cç][aã]o)\b/gi,
    ],
    styleMatches: ['fantasia'],
    weight: 3.0,
  },
  {
    categoryId: 'fantasia_epica',
    label: 'Fantasia Épica',
    keywords: [
      /\b(espada|batalha|ex[eé]rcito|trono|imp[eé]rio|dinastia|profecia|guerreiro|coroa|fortaleza|cidadela|legi[aã]o|honra|conquista|lend[aá]ri[oa])\b/gi,
    ],
    styleMatches: ['fantasia_epica', 'epico'],
    weight: 3.2,
  },
  {
    categoryId: 'aventura',
    label: 'Aventura e Jornada',
    keywords: [
      /\b(viagem|navio|expedi[cç][aã]o|ilha|tesouro|mapa|desbravar|trilha|oceano|caravana|montanha|horizonte|aventura|descoberta|b[uú]ssola)\b/gi,
    ],
    styleMatches: ['aventura'],
    weight: 2.9,
  },
  {
    categoryId: 'romance',
    label: 'Romance e Afeto',
    keywords: [
      /\b(amor|beijo|cora[cç][aã]o|apaixonad[oa]|ternura|abra[cç]o|saudade|carta de amor|enamorad[oa]|paix[aã]o|sentimento|olhar doce|afeto|romance)\b/gi,
    ],
    styleMatches: ['romance'],
    weight: 3.1,
  },
  {
    categoryId: 'drama',
    label: 'Drama e Emoção',
    keywords: [
      /\b(luto|l[aá]grima|sacrif[ií]cio|fam[ií]lia|culpa|perd[aã]o|abandono|ferida|arrependimento|despedida|destino|sofrimento|dor profunda)\b/gi,
    ],
    styleMatches: ['dramatico'],
    weight: 2.6,
  },
  {
    categoryId: 'terror_psicologico',
    label: 'Terror Psicológico',
    keywords: [
      /\b(pesadelo|alucina[cç][aã]o|paranoia|sombra viva|vulto|apavorad[oa]|assombra[cç][aã]o|macabr[oa]|grito abafado|sangue frio|p[aâ]nico|loucura|obsess[aã]o)\b/gi,
    ],
    styleMatches: ['terror', 'terror_psicologico', 'desespero', 'revelacao_aterrorizante'],
    weight: 2.8,
  },
  {
    categoryId: 'horror_cosmico',
    label: 'Horror Cósmico',
    keywords: [
      /\b(abismo|c[oó]smic[oa]|ancestral|tent[aá]cul[oa]|cicl[oó]pic[oa]|blasf[eê]mia|inomin[aá]vel|cthulhu|arkham|innsmouth|necromon|entidade|constela[cç][aã]o morta|geometria imposs[ií]vel|horrendo)\b/gi,
    ],
    styleMatches: ['horror_cosmico', 'lovecraftiano', 'entidade_ancestral', 'relato_proibido'],
    weight: 3.8,
  },
  {
    categoryId: 'suspense',
    label: 'Suspense e Investigação',
    keywords: [
      /\b(detetive|crime|pista|investiga[cç][aã]o|suspeito|delegacia|enigma|mist[eé]rio|assassinato|dossi[eê]|interrogat[oó]rio|segredo|vigil[aâ]ncia|evid[eê]ncia)\b/gi,
    ],
    styleMatches: ['suspense', 'investigacao_macabra', 'misterio_contemplativo'],
    weight: 3.0,
  },
  {
    categoryId: 'historico_documental',
    label: 'Histórico / Documental',
    keywords: [
      /\b(s[eé]culo|hist[oó]ria|biografia|documento|rep[uú]blica|imp[eé]rio romano|revolu[cç][aã]o|tratado|cronologia|arquivo hist[oó]rico|antiguidade|medieval|industrial)\b/gi,
    ],
    styleMatches: ['documental'],
    weight: 3.1,
  },
  {
    categoryId: 'contemplativo',
    label: 'Contemplativo / Filosófico',
    keywords: [
      /\b(sil[eê]ncio|contempla[cç][aã]o|filosofia|serenidade|exist[eê]ncia|consci[eê]ncia|medita[cç][aã]o|infinito|esp[ií]rito|alma|poesia|reflex[aã]o|sabedoria)\b/gi,
    ],
    styleMatches: ['contemplativo', 'literario'],
    weight: 2.8,
  },
];

function extractRepresentativeSample(book: BookRecord, fullText: string): string {
  const clean = fullText || `${book.title} ${book.previewStart} ${book.previewEnd}`;
  if (clean.length <= 16000) {
    return `${book.title}\n${book.chapters.map((c) => c.title).join(' ')}\n${clean}`;
  }
  const head = clean.slice(0, 6000);
  const midStart = Math.max(0, Math.floor(clean.length * 0.48) - 2500);
  const mid = clean.slice(midStart, midStart + 5000);
  const tail = clean.slice(Math.max(0, clean.length - 5000));
  return `${book.title}\n${book.chapters.map((c) => c.title).join(' ')}\n${head}\n${mid}\n${tail}`;
}

function scoreTextAcrossCategories(params: {
  text: string;
  title?: string;
  styleId?: NarrationStyleId | string | null;
  directionPlan?: NarrativeDirectionPlan | null;
}): {
  scores: SoundtrackCategoryScore[];
  horrorHitRatio: number;
} {
  const { text, title = '', styleId, directionPlan } = params;
  const wordCount = Math.max(20, text.trim().split(/\s+/).filter(Boolean).length);
  const scoreMap = new Map<SoundtrackCategoryId, { score: number; signals: string[] }>();

  for (const rule of CATEGORY_RULES) {
    let rawHits = 0;
    const matchedSignals: string[] = [];

    for (const rx of rule.keywords) {
      const globalRx = new RegExp(rx.source, rx.flags.includes('g') ? rx.flags : `${rx.flags}g`);
      const matches = text.match(globalRx) || [];
      rawHits += matches.length;
      for (const m of matches.slice(0, 4)) {
        const cleanSignal = m.toLowerCase();
        if (!matchedSignals.includes(cleanSignal)) matchedSignals.push(cleanSignal);
      }
      // Title bonus
      if (title) {
        const titleMatches = title.match(globalRx) || [];
        rawHits += titleMatches.length * 2.5;
      }
    }

    // Normalize density per 1000 words so long books don't inflate noisy hits
    const densityScore = (rawHits / Math.max(1, wordCount / 350)) * rule.weight;
    let totalScore = densityScore;

    if (styleId && rule.styleMatches.includes(styleId as NarrationStyleId)) {
      totalScore += 18;
      matchedSignals.unshift(`estilo:${styleId}`);
    }

    if (directionPlan) {
      const styleDetected = (directionPlan.literaryStyleDetected || '').toLowerCase();
      if (
        (rule.categoryId === 'horror_cosmico' && styleDetected.includes('cósmic')) ||
        (rule.categoryId === 'terror_psicologico' && styleDetected.includes('terror')) ||
        (rule.categoryId === 'fantasia_epica' && styleDetected.includes('épico')) ||
        (rule.categoryId === 'fantasia' && styleDetected.includes('fantasia')) ||
        (rule.categoryId === 'romance' && styleDetected.includes('romance')) ||
        (rule.categoryId === 'suspense' && styleDetected.includes('suspense')) ||
        (rule.categoryId === 'historico_documental' && styleDetected.includes('documental')) ||
        (rule.categoryId === 'drama' && styleDetected.includes('drama'))
      ) {
        totalScore += 10;
      }
    }

    scoreMap.set(rule.categoryId, {
      score: Math.round(totalScore * 100) / 100,
      signals: matchedSignals.slice(0, 5),
    });
  }

  // Baseline Universal score so neutral/everyday texts cleanly stay Universal
  scoreMap.set('universal', {
    score: 5.5,
    signals: ['equilíbrio universal'],
  });

  const horrorScore =
    (scoreMap.get('terror_psicologico')?.score ?? 0) +
    (scoreMap.get('horror_cosmico')?.score ?? 0);
  const totalNonUniversal = Array.from(scoreMap.entries())
    .filter(([k]) => k !== 'universal')
    .reduce((acc, [, v]) => acc + v.score, 0);

  const scores: SoundtrackCategoryScore[] = Array.from(scoreMap.entries())
    .map(([categoryId, data]) => ({
      categoryId,
      label: getSoundtrackCategory(categoryId).name,
      score: data.score,
      matchedSignals: data.signals,
    }))
    .sort((a, b) => b.score - a.score);

  return {
    scores,
    horrorHitRatio: totalNonUniversal > 0 ? horrorScore / totalNonUniversal : 0,
  };
}

export function analyzeBookForSoundtrack(params: {
  book: BookRecord;
  fullText: string;
  directionPlan?: NarrativeDirectionPlan | null;
  preferredStyleId?: NarrationStyleId | string | null;
  preferredCategoryId?: SoundtrackCategoryId | null;
  preferredGenreLabel?: string | null;
}): SoundtrackBookAnalysis {
  const {
    book,
    fullText,
    directionPlan,
    preferredStyleId,
    preferredCategoryId,
    preferredGenreLabel,
  } = params;
  const sampleText = extractRepresentativeSample(book, fullText);
  const effectiveStyle =
    preferredStyleId ?? directionPlan?.settings?.narrationStyleId ?? null;

  const { scores, horrorHitRatio } = scoreTextAcrossCategories({
    text: sampleText,
    title: book.title,
    styleId: effectiveStyle,
    directionPlan,
  });

  if (preferredCategoryId && preferredCategoryId !== 'universal') {
    const targetScore = scores.find((s) => s.categoryId === preferredCategoryId);
    if (targetScore) {
      targetScore.score = Number((targetScore.score + 24).toFixed(2));
      targetScore.matchedSignals.unshift(
        preferredGenreLabel ? `gênero:${preferredGenreLabel}` : `categoria:${preferredCategoryId}`
      );
      scores.sort((a, b) => b.score - a.score);
    }
  }

  const top = scores[0];
  const runnerUp = scores[1];
  let chosenCategory: SoundtrackCategoryId = top?.categoryId ?? 'universal';
  let antiFalseAlarmApplied = false;
  let antiFalseAlarmNote = 'Análise contextual consistente com a obra.';

  // Anti-false-horror guardrail:
  // Do NOT allow isolated dark/sad scenes in romance/history/fantasy/drama to jump into terror or horror cosmico
  const explicitHorrorStyle =
    effectiveStyle === 'terror' ||
    effectiveStyle === 'terror_psicologico' ||
    effectiveStyle === 'horror_cosmico' ||
    effectiveStyle === 'lovecraftiano' ||
    effectiveStyle === 'entidade_ancestral' ||
    effectiveStyle === 'relato_proibido' ||
    preferredCategoryId === 'terror_psicologico' ||
    preferredCategoryId === 'horror_cosmico';

  if (
    (chosenCategory === 'terror_psicologico' || chosenCategory === 'horror_cosmico') &&
    !explicitHorrorStyle
  ) {
    const terrorSignalsCount = top?.matchedSignals.length ?? 0;
    if (terrorSignalsCount < 3 || horrorHitRatio < 0.48 || top.score < 9.5) {
      // Pick strongest safe non-horror genre if clear, else universal
      const safeCandidate = scores.find(
        (s) =>
          s.categoryId !== 'terror_psicologico' &&
          s.categoryId !== 'horror_cosmico' &&
          s.categoryId !== 'universal' &&
          s.score >= 5.0
      );
      chosenCategory = safeCandidate ? safeCandidate.categoryId : 'universal';
      antiFalseAlarmApplied = true;
      antiFalseAlarmNote =
        'Proteção contra falso terror ativada: sinais sombrios pontuais não dominam a obra, priorizando atmosfera segura.';
    }
  } else if (chosenCategory !== 'universal' && (top?.score ?? 0) < 6.2) {
    chosenCategory = 'universal';
    antiFalseAlarmApplied = true;
    antiFalseAlarmNote =
      'Obra de tom neutro/misto sem predominância rígida; trilha Universal recomendada para conforto contínuo.';
  }

  const categorySpec = getSoundtrackCategory(chosenCategory);
  const recommendedTrackId = categorySpec.defaultTrackId || DEFAULT_UNIVERSAL_TRACK_ID;

  let recommendedMode: SoundtrackMode = 'automatico';
  if (chosenCategory === 'universal' || chosenCategory === 'contemplativo' || chosenCategory === 'historico_documental') {
    recommendedMode = 'suave';
  } else if (chosenCategory === 'fantasia_epica' || chosenCategory === 'aventura') {
    recommendedMode = 'cinematografico';
  }

  const gap = (top?.score ?? 0) - (runnerUp?.score ?? 0);
  const confidence =
    chosenCategory === 'universal'
      ? 0.86
      : Math.min(0.97, Math.max(0.58, 0.62 + gap * 0.025));

  const atmosphereSummary =
    chosenCategory === 'universal'
      ? 'Leitura equilibrada e acolhedora recomendada com a trilha Universal discreta.'
      : `Atmosfera predominante em ${categorySpec.name}: ${categorySpec.description}`;

  return {
    bookId: book.id,
    analyzedAt: new Date().toISOString(),
    recommendedCategoryId: chosenCategory,
    recommendedTrackId,
    recommendedMode,
    detectedGenreLabel: categorySpec.name,
    atmosphereSummary,
    confidence: Math.round(confidence * 100) / 100,
    categoryScores: scores,
    chapterArcCount: Math.max(1, book.chapters?.length || 1),
    antiFalseAlarmApplied,
    antiFalseAlarmNote,
  };
}

function pickSubArcTrackForSection(params: {
  text: string;
  baseCategoryId: SoundtrackCategoryId;
  baseTrackId: string;
  chapterTitle: string | null;
  sectionIndex: number;
  allowCategoryShift: boolean;
}): {
  trackId: string;
  categoryId: SoundtrackCategoryId;
  arcLabel: string;
  reason: string;
  confidence: number;
} {
  const {
    text,
    baseCategoryId,
    baseTrackId,
    chapterTitle,
    sectionIndex,
    allowCategoryShift,
  } = params;

  const baseTrack = getSoundtrackTrack(baseTrackId);
  if (!allowCategoryShift || baseCategoryId === 'musica_druidica' || text.trim().length < 40) {
    return {
      trackId: baseTrack.id,
      categoryId: baseTrack.categoryId,
      arcLabel: chapterTitle || `Trecho ${sectionIndex + 1}`,
      reason:
        baseCategoryId === 'musica_druidica'
          ? 'Trilha dedicada da categoria Música Druídica'
          : 'Continuidade harmônica da obra',
      confidence: 0.9,
    };
  }

  const { scores, horrorHitRatio } = scoreTextAcrossCategories({
    text,
    title: chapterTitle || '',
  });
  const top = scores[0];
  const baseIsHorror =
    baseCategoryId === 'terror_psicologico' || baseCategoryId === 'horror_cosmico';

  // Keep arc shifts coherent: alternate second track within same family OR shift only when clearly warranted
  if (top && top.categoryId !== 'universal' && top.score >= 8.5) {
    if (
      !baseIsHorror &&
      (top.categoryId === 'terror_psicologico' || top.categoryId === 'horror_cosmico') &&
      (horrorHitRatio < 0.55 || top.matchedSignals.length < 2)
    ) {
      // Shift to suspense or drama instead of jarring horror
      const safeCat: SoundtrackCategoryId =
        baseCategoryId === 'drama' || baseCategoryId === 'romance' ? 'drama' : 'suspense';
      const altTrack = getTracksByCategory(safeCat)[0] ?? baseTrack;
      return {
        trackId: altTrack.id,
        categoryId: altTrack.categoryId,
        arcLabel: chapterTitle || `Arco ${sectionIndex + 1}`,
        reason: `Tensão moderada preservando coerência (${top.matchedSignals.slice(0, 2).join(', ')})`,
        confidence: 0.78,
      };
    }

    const candidates = getTracksByCategory(top.categoryId);
    const chosen = candidates[sectionIndex % candidates.length] ?? baseTrack;
    return {
      trackId: chosen.id,
      categoryId: chosen.categoryId,
      arcLabel: chapterTitle || `Arco ${sectionIndex + 1}`,
      reason: `Clima detectado: ${getSoundtrackCategory(top.categoryId).name} (${top.matchedSignals.slice(0, 2).join(', ') || 'contexto'})`,
      confidence: 0.84,
    };
  }

  // Subtle alternation between track 1 and track 2 inside the primary category on long multi-chapter books
  const sameCategoryTracks = getTracksByCategory(baseCategoryId);
  const picked =
    sameCategoryTracks.length > 1 && sectionIndex % 2 === 1
      ? sameCategoryTracks[1]
      : baseTrack;

  return {
    trackId: picked.id,
    categoryId: picked.categoryId,
    arcLabel: chapterTitle || `Capítulo ${sectionIndex + 1}`,
    reason:
      picked.id === baseTrack.id
        ? 'Tema principal da obra'
        : 'Variação temática dentro da mesma atmosfera',
    confidence: 0.88,
  };
}

export function planAdaptiveSoundtrackCues(params: {
  book: BookRecord;
  fullText: string;
  segments: SegmentRecord[];
  config: SoundtrackJobConfig;
  totalDurationSec: number;
  analysis?: SoundtrackBookAnalysis | null;
}): {
  cues: SoundtrackCue[];
  analysis: SoundtrackBookAnalysis;
} {
  const { book, fullText, segments, config, totalDurationSec } = params;
  const analysis =
    params.analysis ??
    analyzeBookForSoundtrack({
      book,
      fullText,
    });

  if (!config.enabled || config.mode === 'sem_musica') {
    return { cues: [], analysis };
  }

  const effectiveCategory: SoundtrackCategoryId =
    config.mode === 'automatico'
      ? analysis.recommendedCategoryId
      : config.categoryId || analysis.recommendedCategoryId;

  const primaryTrack =
    config.mode === 'automatico'
      ? getSoundtrackTrack(analysis.recommendedTrackId)
      : getSoundtrackTrack(
          config.selectedTrackId ||
            getSoundtrackCategory(effectiveCategory).defaultTrackId ||
            DEFAULT_UNIVERSAL_TRACK_ID
        );

  // Single-track continuous modes (Suave, Faixa Única, or short audiobooks)
  const orderedSegments = [...segments].sort(
    (a, b) => a.segmentIndex - b.segmentIndex
  );
  const minSpan = Math.max(4, config.minCueSpanSec || 35);

  if (
    config.mode === 'suave' ||
    config.continuityMode === 'faixa_unica' ||
    orderedSegments.length <= 1 ||
    totalDurationSec < minSpan * 1.6
  ) {
    return {
      analysis,
      cues: [
        {
          cueIndex: 0,
          startSec: 0,
          endSec: Number(totalDurationSec.toFixed(3)),
          durationSec: Number(totalDurationSec.toFixed(3)),
          trackId: primaryTrack.id,
          trackTitle: primaryTrack.title,
          categoryId: primaryTrack.categoryId,
          chapterTitle: orderedSegments[0]?.chapterTitle ?? null,
          arcLabel: 'Obra Completa',
          reason:
            config.mode === 'suave'
              ? 'Modo Suave contínuo com foco absoluto na voz'
              : 'Trilha contínua selecionada para a obra',
          confidence: analysis.confidence,
        },
      ],
    };
  }

  // Compute exact segment timeline [startSec, endSec] scaled to match verified totalDurationSec
  const rawSegmentSum = orderedSegments.reduce(
    (acc, s) => acc + Math.max(0.5, s.durationSec ?? Math.max(1, s.wordCount / 2.4)),
    0
  );
  const scale = rawSegmentSum > 0 ? totalDurationSec / rawSegmentSum : 1;

  interface TimedChunk {
    startSec: number;
    endSec: number;
    chapterTitle: string | null;
    text: string;
  }

  const timedSegments: TimedChunk[] = [];
  let cursorSec = 0;
  for (let i = 0; i < orderedSegments.length; i++) {
    const seg = orderedSegments[i];
    const estDur =
      Math.max(0.5, seg.durationSec ?? Math.max(1, seg.wordCount / 2.4)) * scale;
    const endSec =
      i === orderedSegments.length - 1
        ? totalDurationSec
        : Math.min(totalDurationSec, cursorSec + estDur);
    timedSegments.push({
      startSec: cursorSec,
      endSec,
      chapterTitle: seg.chapterTitle,
      text: seg.textContent,
    });
    cursorSec = endSec;
  }

  // Group into macro blocks (by chapter if multiple chapters exist, else into balanced narrative arcs)
  const macroBlocks: Array<{
    startSec: number;
    endSec: number;
    chapterTitle: string | null;
    text: string;
  }> = [];

  if (config.continuityMode === 'por_capitulo') {
    for (const seg of timedSegments) {
      const last = macroBlocks[macroBlocks.length - 1];
      if (
        last &&
        (last.chapterTitle || '') === (seg.chapterTitle || '') &&
        last.endSec - last.startSec < minSpan * 4
      ) {
        last.endSec = seg.endSec;
        last.text += `\n${seg.text}`;
      } else if (
        last &&
        last.endSec - last.startSec < minSpan
      ) {
        // Merge tiny chapter fragments to prevent flickering
        last.endSec = seg.endSec;
        last.text += `\n${seg.text}`;
      } else {
        macroBlocks.push({
          startSec: seg.startSec,
          endSec: seg.endSec,
          chapterTitle: seg.chapterTitle,
          text: seg.text,
        });
      }
    }
  } else {
    // adaptativa_cenas: accumulate spans >= minSpan breaking cleanly at chapter boundaries
    for (const seg of timedSegments) {
      const last = macroBlocks[macroBlocks.length - 1];
      const chapterChanged =
        Boolean(last) &&
        Boolean(seg.chapterTitle) &&
        (last.chapterTitle || '') !== (seg.chapterTitle || '');

      if (!last) {
        macroBlocks.push({ ...seg });
      } else if (chapterChanged && last.endSec - last.startSec >= minSpan) {
        macroBlocks.push({ ...seg });
      } else if (last.endSec - last.startSec >= Math.max(minSpan * 1.5, 90)) {
        macroBlocks.push({ ...seg });
      } else {
        last.endSec = seg.endSec;
        last.text += `\n${seg.text}`;
      }
    }
  }

  // Merge trailing micro-block if smaller than minSpan * 0.75
  if (macroBlocks.length > 1) {
    const tail = macroBlocks[macroBlocks.length - 1];
    if (tail.endSec - tail.startSec < minSpan * 0.75) {
      const prev = macroBlocks[macroBlocks.length - 2];
      prev.endSec = tail.endSec;
      prev.text += `\n${tail.text}`;
      macroBlocks.pop();
    }
  }

  // Assign tracks and merge consecutive identical tracks
  const rawCues: SoundtrackCue[] = [];
  const allowCategoryShift =
    config.mode === 'cinematografico' || config.mode === 'automatico';

  for (let i = 0; i < macroBlocks.length; i++) {
    const block = macroBlocks[i];
    const picked = pickSubArcTrackForSection({
      text: block.text,
      baseCategoryId: effectiveCategory,
      baseTrackId: primaryTrack.id,
      chapterTitle: block.chapterTitle,
      sectionIndex: i,
      allowCategoryShift,
    });
    const track = getSoundtrackTrack(picked.trackId);

    const prevCue = rawCues[rawCues.length - 1];
    if (prevCue && prevCue.trackId === track.id) {
      prevCue.endSec = Number(block.endSec.toFixed(3));
      prevCue.durationSec = Number(
        (prevCue.endSec - prevCue.startSec).toFixed(3)
      );
      continue;
    }

    rawCues.push({
      cueIndex: rawCues.length,
      startSec: Number(block.startSec.toFixed(3)),
      endSec: Number(block.endSec.toFixed(3)),
      durationSec: Number((block.endSec - block.startSec).toFixed(3)),
      trackId: track.id,
      trackTitle: track.title,
      categoryId: track.categoryId,
      chapterTitle: block.chapterTitle,
      arcLabel: picked.arcLabel,
      reason: picked.reason,
      confidence: picked.confidence,
    });
  }

  // Safety guarantee: exact non-overlapping coverage [0 .. totalDurationSec]
  if (rawCues.length === 0) {
    rawCues.push({
      cueIndex: 0,
      startSec: 0,
      endSec: Number(totalDurationSec.toFixed(3)),
      durationSec: Number(totalDurationSec.toFixed(3)),
      trackId: primaryTrack.id,
      trackTitle: primaryTrack.title,
      categoryId: primaryTrack.categoryId,
      chapterTitle: null,
      arcLabel: 'Obra Completa',
      reason: 'Fallback contínuo',
      confidence: 0.9,
    });
  } else {
    const exactTotal = Number(totalDurationSec.toFixed(3));
    for (let i = 0; i < rawCues.length; i++) {
      rawCues[i].cueIndex = i;
      rawCues[i].startSec = i === 0 ? 0 : rawCues[i - 1].endSec;
      const clampedEnd =
        i === rawCues.length - 1
          ? exactTotal
          : Math.min(exactTotal, Math.max(rawCues[i].startSec + 0.02, rawCues[i].endSec));
      rawCues[i].endSec = Number(clampedEnd.toFixed(3));
      rawCues[i].durationSec = Number(
        Math.max(0.02, rawCues[i].endSec - rawCues[i].startSec).toFixed(3)
      );
    }
  }

  return { cues: rawCues, analysis };
}
