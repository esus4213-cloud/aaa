import crypto from 'node:crypto';
import { ThinkingLevel, Type } from '@google/genai';
import { getTtsAiClient, hasGeminiApiKey } from '../gemini/client.ts';
import type {
  ActingMode,
  BookChapter,
  BookRecord,
  ChapterDirectionSummary,
  CharacterActingProfile,
  DialogueTurnType,
  IntensityLevel,
  LiteraryFidelityCheckResult,
  NarrativeBeat,
  NarrativeDirectionPlan,
  NarrativeDirectionSettings,
  NarrativeMemory,
  NarrativeMovementPhase,
  NarrativeScenePlan,
  PacingMode,
  SceneType,
  SuspenseStage,
} from '../types.ts';
import {
  DEFAULT_DIRECTION_SETTINGS,
  EMOTION_LIBRARY,
  getEmotionPreset,
  getNarrationStyle,
  getNarrativeMovementSpec,
  getNarratorProfile,
} from './emotionLibrary.ts';
import { computeContextualPauses } from './piperTextNormalizer.ts';

function normalizeSettings(partial?: Partial<NarrativeDirectionSettings> | null): NarrativeDirectionSettings {
  const rawMode = partial?.userMode;
  const actingMode: ActingMode =
    rawMode === 'simples'
      ? 'off'
      : partial?.actingMode ?? (rawMode === 'automatico' ? 'auto_inteligente' : DEFAULT_DIRECTION_SETTINGS.actingMode);

  const inferredUserMode =
    rawMode ??
    (actingMode === 'off'
      ? 'simples'
      : actingMode === 'auto_inteligente'
        ? 'automatico'
        : 'personalizado');

  return {
    actingMode,
    userMode: inferredUserMode,
    narrationStyleId: partial?.narrationStyleId ?? DEFAULT_DIRECTION_SETTINGS.narrationStyleId,
    emotionalProfileId: partial?.emotionalProfileId ?? DEFAULT_DIRECTION_SETTINGS.emotionalProfileId ?? 'auto',
    directionPresetId: partial?.directionPresetId ?? null,
    intensity: partial?.intensity ?? DEFAULT_DIRECTION_SETTINGS.intensity,
    pacing: partial?.pacing ?? DEFAULT_DIRECTION_SETTINGS.pacing,
    narratorProfile: partial?.narratorProfile ?? DEFAULT_DIRECTION_SETTINGS.narratorProfile,
    resources: {
      interpretativePauses:
        partial?.resources?.interpretativePauses ??
        DEFAULT_DIRECTION_SETTINGS.resources.interpretativePauses,
      contextualBreathing:
        partial?.resources?.contextualBreathing ??
        DEFAULT_DIRECTION_SETTINGS.resources.contextualBreathing,
      whispers: partial?.resources?.whispers ?? DEFAULT_DIRECTION_SETTINGS.resources.whispers,
      pacingVariation:
        partial?.resources?.pacingVariation ?? DEFAULT_DIRECTION_SETTINGS.resources.pacingVariation,
      emotionalTransitions:
        partial?.resources?.emotionalTransitions ??
        DEFAULT_DIRECTION_SETTINGS.resources.emotionalTransitions,
    },
    fidelity: {
      preserveFullText: partial?.fidelity?.preserveFullText ?? true,
      noAddedDialogue: partial?.fidelity?.noAddedDialogue ?? true,
      noInventedEffects: partial?.fidelity?.noInventedEffects ?? true,
      consistentCharacters: partial?.fidelity?.consistentCharacters ?? true,
    },
    useGeminiAnalysis: Boolean(partial?.useGeminiAnalysis),
    autoAcceptPlan: partial?.autoAcceptPlan ?? true,
    pauseIntensity:
      typeof partial?.pauseIntensity === 'number'
        ? Math.max(0.45, Math.min(1.8, partial.pauseIntensity))
        : 1.0,
    naturalness:
      typeof partial?.naturalness === 'number'
        ? Math.max(0.0, Math.min(1.0, partial.naturalness))
        : 0.78,
    autoEmotionalDirection: partial?.autoEmotionalDirection ?? true,
    autoNarrativeMovement: partial?.autoNarrativeMovement ?? true,
    piperAdvancedParams: partial?.piperAdvancedParams,
  };
}

export function computeSettingsHash(settings: NarrativeDirectionSettings): string {
  const norm = normalizeSettings(settings);
  return crypto
    .createHash('sha256')
    .update(JSON.stringify(norm))
    .digest('hex')
    .slice(0, 16);
}

export function verifyLiteraryFidelity(
  originalText: string,
  analyzedBeats: Array<{ text: string }>
): LiteraryFidelityCheckResult {
  const tokenize = (s: string) =>
    s
      .replace(/\s+/g, ' ')
      .trim()
      .split(' ')
      .filter(Boolean);

  const origWords = tokenize(originalText);
  const beatWords = tokenize(analyzedBeats.map((b) => b.text).join(' '));

  const minLen = Math.min(origWords.length, beatWords.length);
  let matched = 0;
  const mismatchesSample: string[] = [];

  for (let i = 0; i < minLen; i++) {
    if (origWords[i] === beatWords[i]) {
      matched++;
    } else if (mismatchesSample.length < 5) {
      mismatchesSample.push(`palavra #${i + 1}: esperado "${origWords[i]}", obtido "${beatWords[i]}"`);
    }
  }

  const omissionsCount = Math.max(0, origWords.length - beatWords.length);
  const repetitionsCount = Math.max(0, beatWords.length - origWords.length);
  const alteredSegmentsCount = minLen - matched;
  const exactWordMatchRatio =
    origWords.length > 0 ? Number((matched / origWords.length).toFixed(4)) : 1;

  return {
    verified: omissionsCount === 0 && repetitionsCount === 0 && alteredSegmentsCount === 0,
    originalWordCount: origWords.length,
    analyzedWordCount: beatWords.length,
    omissionsCount,
    repetitionsCount,
    alteredSegmentsCount,
    exactWordMatchRatio,
    mismatchesSample,
  };
}

function getIntensityMultiplier(intensity: IntensityLevel, actingMode: ActingMode): number {
  if (actingMode === 'off') return 0;
  let modeMult = 1.0;
  if (actingMode === 'natural') modeMult = 0.65;
  else if (actingMode === 'interpretativo') modeMult = 0.95;
  else if (actingMode === 'cinematografico') modeMult = 1.15;
  else if (actingMode === 'dramatico') modeMult = 1.2;

  const levelMult = intensity === 'suave' ? 0.65 : intensity === 'expressiva' ? 1.28 : 1.0;
  return modeMult * levelMult;
}

function getPacingLengthScaleOffset(pacing: PacingMode): number {
  switch (pacing) {
    case 'contemplativo':
      return 0.08;
    case 'dinamico':
      return -0.05;
    case 'suspense':
      return 0.05;
    default:
      return 0;
  }
}

interface RawParagraph {
  text: string;
  startChar: number;
  endChar: number;
  chapterTitle: string | null;
}

function splitParagraphsWithOffsets(fullText: string, chapters: BookChapter[]): RawParagraph[] {
  const paragraphs: RawParagraph[] = [];
  // Merge wrapped lines within a paragraph, EXCEPT when the next line starts a blank line or a dialogue turn
  const regex = /[^\r\n]+(?:\r?\n(?![\t ]*(?:\r?\n|$|—|–|-\s|"|\u201C|«))[^\r\n]+)*/g;
  let match: RegExpExecArray | null;

  const sortedChapters = [...chapters].sort((a, b) => a.charOffset - b.charOffset);
  let chIdx = 0;

  while ((match = regex.exec(fullText)) !== null) {
    const raw = match[0];
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const startChar = match.index;
    const endChar = startChar + raw.length;

    while (chIdx + 1 < sortedChapters.length && sortedChapters[chIdx + 1].charOffset <= startChar) {
      chIdx++;
    }
    const chapterTitle =
      sortedChapters.length > 0 && sortedChapters[chIdx].charOffset <= startChar
        ? sortedChapters[chIdx].title
        : null;

    paragraphs.push({
      text: raw,
      startChar,
      endChar,
      chapterTitle,
    });
  }

  if (paragraphs.length === 0 && fullText.trim().length > 0) {
    paragraphs.push({
      text: fullText,
      startChar: 0,
      endChar: fullText.length,
      chapterTitle: chapters[0]?.title ?? null,
    });
  }

  return paragraphs;
}

const NON_CHARACTER_CAPITALIZED = new Set([
  'O', 'A', 'Os', 'As', 'Um', 'Uma', 'De', 'Da', 'Do', 'Em', 'No', 'Na', 'Nos', 'Nas',
  'Por', 'Para', 'Com', 'Sem', 'Sob', 'Mas', 'Porém', 'Contudo', 'Todavia', 'Entretanto',
  'Quando', 'Enquanto', 'Onde', 'Como', 'Porque', 'Então', 'Depois', 'Antes', 'Agora',
  'Aqui', 'Ali', 'Lá', 'Sim', 'Não', 'Talvez', 'Nunca', 'Sempre', 'Capítulo', 'Parte',
  'Livro', 'Prólogo', 'Epílogo', 'Deus', 'Senhor', 'Ele', 'Ela', 'Eles', 'Elas',
  'Nós', 'Vocês', 'Eu', 'Tu', 'Meu', 'Minha', 'Seu', 'Sua', 'Este', 'Esta', 'Isso',
  'Aquilo', 'Algo', 'Nada', 'Tudo', 'Todos', 'Quem', 'Qual', 'Que', 'Se', 'Já',
]);

function detectDialogueAndSpeaker(
  paragraphText: string,
  recentSpeakers: string[],
  consistentCharacters: boolean,
  prevTurnType: DialogueTurnType = 'none'
): {
  isDialogue: boolean;
  dialogueTurnType: DialogueTurnType;
  speaker: string;
  speakerChanged: boolean;
  confidence: 'explicit' | 'inferred' | 'narrator_fallback';
  isWhisperLike: boolean;
} {
  const trimmed = paragraphText.trim();
  const isDialogue =
    /^(?:—|--|–|- |\u201C|\"|«)/.test(trimmed) ||
    /[\u201C\"«][^"\u201D»]{3,}[\u201D\"»]/.test(trimmed);

  const isWhisperLike =
    /\b(sussurr\w*|murmur\w*|segred\w*|cochich\w*|baixinho|em voz baixa|quase sem voz)\b/i.test(
      trimmed
    );

  if (!isDialogue) {
    return {
      isDialogue: false,
      dialogueTurnType: 'none',
      speaker: 'Narrador',
      speakerChanged: recentSpeakers.length > 0 && recentSpeakers[recentSpeakers.length - 1] !== 'Narrador',
      confidence: 'narrator_fallback',
      isWhisperLike,
    };
  }

  let dialogueTurnType: DialogueTurnType = 'statement';
  if (/(?:—|--|–|-)\s*$|(?:\b(?:cortou|interrompeu|atrope[l]?ou)\b)/i.test(trimmed)) {
    dialogueTurnType = 'interruption';
  } else if (/\.\.\.|…|\b(?:gaguej|hesit|titube|não sei|talvez|eu\.\.\.)\b/i.test(trimmed)) {
    dialogueTurnType = 'hesitation';
  } else if (trimmed.includes('?')) {
    dialogueTurnType = 'question';
  } else if (
    /\b(basta|cale-se|mentira|chega|nunca|impossível|exijo|saia|maldito)\b/i.test(trimmed) ||
    trimmed.includes('!')
  ) {
    dialogueTurnType = 'confrontation';
  } else if (prevTurnType === 'question') {
    dialogueTurnType = 'answer';
  } else if (/\b(sorriu|riu|brincou|tranquilo|bom dia|boa noite|claro|obrigad[oa])\b/i.test(trimmed)) {
    dialogueTurnType = 'relaxed';
  }

  const verbNamesPattern =
    /(?:disse|falou|respondeu|perguntou|murmurou|sussurrou|gritou|exclamou|retrucou|cortou|insistiu|implorou|rosnou|alertou|observou|concluiu|said|asked|replied|whispered|shouted|muttered)\s+([A-ZÀ-Ý][a-zà-ýçãõêéíóú'-]{1,24})/u;
  const reverseVerbPattern =
    /([A-ZÀ-Ý][a-zà-ýçãõêéíóú'-]{1,24})\s+(?:disse|falou|respondeu|perguntou|murmurou|sussurrou|gritou|exclamou|retrucou|cortou|insistiu|implorou|rosnou|alertou|observou|said|asked|replied|whispered)/u;

  const lastSpeaker = recentSpeakers[recentSpeakers.length - 1] ?? 'Narrador';
  const explicitMatch = verbNamesPattern.exec(trimmed) || reverseVerbPattern.exec(trimmed);
  if (explicitMatch?.[1] && !NON_CHARACTER_CAPITALIZED.has(explicitMatch[1])) {
    return {
      isDialogue: true,
      dialogueTurnType,
      speaker: explicitMatch[1],
      speakerChanged: explicitMatch[1] !== lastSpeaker,
      confidence: 'explicit',
      isWhisperLike,
    };
  }

  if (consistentCharacters && recentSpeakers.length >= 2) {
    const prevDifferent = [...recentSpeakers].reverse().find((s) => s !== lastSpeaker && s !== 'Narrador');
    if (prevDifferent) {
      return {
        isDialogue: true,
        dialogueTurnType,
        speaker: prevDifferent,
        speakerChanged: prevDifferent !== lastSpeaker,
        confidence: 'inferred',
        isWhisperLike,
      };
    }
  }

  return {
    isDialogue: true,
    dialogueTurnType,
    speaker: 'Narrador',
    speakerChanged: true,
    confidence: 'narrator_fallback',
    isWhisperLike,
  };
}

interface ContextualSceneSignals {
  sceneType: SceneType;
  narrativePhase: NarrativeMovementPhase;
  emotionId: string;
  suspenseStage: SuspenseStage;
  isPreRevelation: boolean;
  isPostImportantEvent: boolean;
  isChapterBoundary: boolean;
  isEndingBoundary: boolean;
  hasDifficultTerms: boolean;
  environmentCue: string;
}

function detectEnvironmentCue(txt: string): string {
  if (/\b(mar|oceano|navio|abismo|ondas|costa|ilha|faro[l]?)\b/.test(txt)) {
    return 'Ambiente marítimo / abissal';
  }
  if (/\b(floresta|árvores|serra|montanha|jardim|campo|brisa|chuva|horizonte)\b/.test(txt)) {
    return 'Ambiente aberto / natureza';
  }
  if (/\b(corredor|casa|quarto|porão|biblioteca|escritório|porta|escada|paredes)\b/.test(txt)) {
    return 'Interior fechado';
  }
  if (/\b(templo|ruína|catedral|túmulo|sepulcro|pedra antiga|cripta|catacumba)\b/.test(txt)) {
    return 'Ruína / ambiente ancestral';
  }
  if (/\b(noite|madrugada|escuridão|sombras|luar|estrelas|neblina)\b/.test(txt)) {
    return 'Atmosfera noturna';
  }
  return 'Cena narrativa contínua';
}

function classifyParagraphContext(
  para: RawParagraph,
  prevPara: RawParagraph | undefined,
  nextPara: RawParagraph | undefined,
  prevStage: SuspenseStage,
  prevPhase: NarrativeMovementPhase,
  isLastInBook: boolean
): ContextualSceneSignals {
  const txt = para.text.toLowerCase();
  const nextTxt = (nextPara?.text ?? '').toLowerCase();
  const prevTxt = (prevPara?.text ?? '').toLowerCase();

  const isChapterBoundary =
    !prevPara || (para.chapterTitle !== null && para.chapterTitle !== prevPara.chapterTitle);
  const isEndingBoundary =
    isLastInBook || (nextPara !== undefined && nextPara.chapterTitle !== para.chapterTitle);

  const terrorScore =
    (txt.match(
      /\b(sangue|cadáver|sombra|grito|abismo|monstro|criatura|terror|pavor|escuridão|medo|tremia|gelou|horrível|medonho|cthulhu|r'lyeh|profundeza|sepulcro|fantasma|uivo|blasfemo|ciclópico|inenarrável|ancestral)\b/g
    )?.length ?? 0);

  const suspenseScore =
    (txt.match(
      /\b(silêncio|passos|porta|fechadura|espreita|estranho|suspeito|mistério|pista|sinal|vulto|escuro|corredor|batida|atrás|olhou|ninguém|segredo|revel|descobr|enigma|manuscrito|arquivo|diário)\b/g
    )?.length ?? 0);

  const chaseScore =
    (txt.match(
      /\b(persegu\w*|fuga|fugiu|corria|correu desesperad\w*|alcanç\w*|correria|escapar|atrás dele|atrás dela|sem fôlego)\b/g
    )?.length ?? 0);

  const actionScore =
    (txt.match(
      /\b(correu|saltou|disparou|golpe|tiro|espada|arremessou|agarrou|colisão|rápido|depressa|imediato|avançou|atravessou|derrubou|ergueu)\b/g
    )?.length ?? 0);

  const conflictScore =
    (txt.match(
      /\b(basta|cale-se|mentira|traidor|culpa|nunca mais|gritou|berrou|retrucou|discut|raiva|ódio|fúria|absurdo|exijo|chega)\b/g
    )?.length ?? 0) + (para.text.includes('!') ? 0.5 : 0);

  const joyHopeScore =
    (txt.match(
      /\b(alegria|alegre|feliz|sorriu radiante|celebr|vitória|festa|riso|esperança|amanhã|luz|brilho|renasc|confiança)\b/g
    )?.length ?? 0);

  const anxietyScore =
    (txt.match(
      /\b(ansiedade|ansioso|ansiosa|inquiet|nervos|coração acelerado|angústia|tremor|espera interminável|desesper)\b/g
    )?.length ?? 0);

  const confusionScore =
    (txt.match(
      /\b(confus|não entend|sem sentido|perplex|atordoad|estranho isso|como assim|por quê\?|impossível entender)\b/g
    )?.length ?? 0);

  const lonelinessSaudadeScore =
    (txt.match(/\b(solidão|sozinho|sozinha|isolad|deserto|abandono|vazio)\b/g)?.length ?? 0) +
    (txt.match(/\b(saudade|lembrança|recorda|nostalgia|outrora|tempos idos)\b/g)?.length ?? 0);

  const griefScore =
    (txt.match(
      /\b(luto|lágrima|lágrimas|chorou|chorava|velório|perda|morte|morreu|túmulo|despedida|partiu para sempre|tristeza|pesar)\b/g
    )?.length ?? 0);

  const romanceScore =
    (txt.match(
      /\b(amor|beijo|abraço|carinho|ternura|coração|olhos|mão na mão|afeto|querida|querido|amava|doçura|admiração|admirou)\b/g
    )?.length ?? 0);

  const determinationScore =
    (txt.match(
      /\b(decidi[u]?|jur[oa]|determinad|custe o que custar|firme|resolut|não recu|enfrentar|vontade inabalável)\b/g
    )?.length ?? 0);

  const discoveryScore =
    (txt.match(
      /\b(descobri[u]?|encontrou|notou|percebeu|havia uma marca|indício|pista|revelação|mapa|chave|carta escondida)\b/g
    )?.length ?? 0);

  const characterIntroScore =
    (txt.match(
      /\b(chamava-se|seu nome era|era um homem|era uma mulher|vestia|olhos cinzentos|cabelos|chegou à cidade|apresentou-se)\b/g
    )?.length ?? 0);

  const humorIronyScore =
    (txt.match(
      /\b(riu|gargalhou|piada|brincou|engraçado|cômico|irônico|sorriu divertido|sarcasmo|ironia|ridículo)\b/g
    )?.length ?? 0);

  const contemplativeScore =
    (txt.match(
      /\b(horizonte|vento|mar|estrelas|memória|tempo|chuva|tarde|silencioso|contempl|crepúsculo|montanha|céu|noite calma|serenidade)\b/g
    )?.length ?? 0);

  const dialogueDensity = (para.text.match(/^[—–-]|["“«]/gm)?.length ?? 0);
  const hasDifficultTerms =
    /\b[A-ZÀ-Ý][a-zà-ý]*(?:cth|r'l|ygg|kh|th|ph|sch|ae|oe|zz)[a-zà-ý'-]*\b/i.test(para.text);

  const nextEscalates =
    /\b(então viu|de repente|revelou|era ele|abriu a porta|o corpo|a verdade|grito|monstro)\b/.test(
      nextTxt
    ) || nextTxt.includes('!');

  const isPostImportantEvent =
    prevPhase === 'climax' ||
    prevPhase === 'revelacao' ||
    /\b(após|depois daquilo|então o silêncio|restava apenas|consequência|tudo mudou)\b/.test(txt);

  let suspenseStage: SuspenseStage = 'normal';
  let isPreRevelation = false;

  if (terrorScore >= 2) {
    suspenseStage = nextEscalates ? 'pre_revelacao' : 'reacao_climax';
    isPreRevelation = nextEscalates;
  } else if (suspenseScore >= 2 || (prevStage !== 'normal' && suspenseScore >= 1)) {
    if (prevStage === 'normal') suspenseStage = 'estranhamento';
    else if (prevStage === 'estranhamento') suspenseStage = 'investigacao';
    else if (prevStage === 'investigacao') suspenseStage = 'tensao_crescente';
    else if (prevStage === 'tensao_crescente') {
      suspenseStage = nextEscalates ? 'pre_revelacao' : 'tensao_crescente';
      isPreRevelation = nextEscalates;
    } else if (prevStage === 'pre_revelacao') {
      suspenseStage = 'reacao_climax';
    } else if (prevStage === 'reacao_climax') {
      suspenseStage = terrorScore > 0 || suspenseScore >= 2 ? 'tensao_crescente' : 'desaceleracao';
    } else {
      suspenseStage = 'normal';
    }
  } else if (prevStage === 'reacao_climax' || prevStage === 'pre_revelacao') {
    suspenseStage = 'desaceleracao';
  } else if (prevStage === 'tensao_crescente' && /\b(respirou|alívio|passou|amanheceu|calmo)\b/.test(txt)) {
    suspenseStage = 'desaceleracao';
  }

  let sceneType: SceneType = 'narracao_calma';
  let narrativePhase: NarrativeMovementPhase = 'contemplativo';
  let emotionId = 'serenidade';

  const prevWasTense =
    /\b(gritou|terror|medo|correu|abismo|sangue|raiva)\b/.test(prevTxt) ||
    prevStage === 'reacao_climax';

  if (/\b(verdade era|revelou|confessou|na verdade|desmascar|o segredo era|finalmente entendeu)\b/.test(txt)) {
    sceneType = 'revelacao_dramatica';
    narrativePhase = nextEscalates ? 'climax' : 'revelacao';
    emotionId = nextEscalates ? 'surpresa' : 'revelacao';
  } else if (terrorScore >= 2 && (para.text.includes('!') || prevPhase === 'revelacao' || prevPhase === 'suspense')) {
    sceneType = 'terror';
    narrativePhase = nextEscalates ? 'suspense' : 'climax';
    emotionId = /\bdesesper/.test(txt) ? 'desespero' : 'medo';
  } else if (terrorScore >= 2) {
    sceneType = 'terror';
    narrativePhase = 'suspense';
    emotionId = 'medo';
  } else if (chaseScore >= 1 || (actionScore >= 2 && /\b(atrás|fug|corr|perseg)\b/.test(txt))) {
    sceneType = 'conflito_discussao';
    narrativePhase = 'perseguicao';
    emotionId = 'urgencia';
  } else if (actionScore >= 2) {
    sceneType = 'conflito_discussao';
    narrativePhase = 'acao';
    emotionId = 'determinacao';
  } else if (conflictScore >= 2 && dialogueDensity >= 1) {
    sceneType = 'conflito_discussao';
    narrativePhase = 'discussao';
    emotionId = 'raiva';
  } else if (conflictScore >= 2) {
    sceneType = 'conflito_discussao';
    narrativePhase = 'conflito';
    emotionId = 'raiva';
  } else if (isPostImportantEvent && !isEndingBoundary) {
    sceneType = 'transicao_emocional';
    narrativePhase = 'consequencia';
    emotionId = /\balívio|respirou|passou|sobreviveu\b/.test(txt)
      ? 'alivio'
      : anxietyScore > 0
        ? 'ansiedade'
        : 'tristeza';
  } else if (suspenseStage !== 'normal' && suspenseStage !== 'desaceleracao') {
    sceneType = 'suspense';
    narrativePhase = discoveryScore >= 1 ? 'descoberta' : 'suspense';
    emotionId =
      suspenseStage === 'pre_revelacao'
        ? 'ansiedade'
        : discoveryScore >= 1
          ? 'curiosidade'
          : 'suspense';
  } else if (discoveryScore >= 1) {
    sceneType = 'suspense';
    narrativePhase = 'descoberta';
    emotionId = /\badmir|maravilh|grandios/.test(txt) ? 'admiracao' : 'curiosidade';
  } else if (anxietyScore >= 1.5) {
    sceneType = 'suspense';
    narrativePhase = 'conflito';
    emotionId = /\bdesesper/.test(txt) ? 'desespero' : 'ansiedade';
  } else if (confusionScore >= 1) {
    sceneType = 'transicao_emocional';
    narrativePhase = 'descoberta';
    emotionId = 'confusao';
  } else if (griefScore >= 1.5) {
    sceneType = 'romance_afeto';
    narrativePhase = isEndingBoundary ? 'desfecho' : 'consequencia';
    emotionId = 'tristeza';
  } else if (lonelinessSaudadeScore >= 1) {
    sceneType = 'descricao_contemplativa';
    narrativePhase = 'contemplativo';
    emotionId = /\bsolidão|sozinho|sozinha|isolad|abandono\b/.test(txt)
      ? 'solidao'
      : /\bsaudade\b/.test(txt)
        ? 'saudade'
        : 'melancolia';
  } else if (joyHopeScore >= 1) {
    sceneType = 'romance_afeto';
    narrativePhase = isEndingBoundary ? 'desfecho' : 'introducao_tranquila';
    emotionId = /\besperança|amanhã|confiança\b/.test(txt) ? 'esperanca' : 'alegria';
  } else if (romanceScore >= 1.5) {
    sceneType = 'romance_afeto';
    narrativePhase = 'contemplativo';
    emotionId = /\badmir/.test(txt) ? 'admiracao' : 'ternura';
  } else if (determinationScore >= 1) {
    sceneType = 'conflito_discussao';
    narrativePhase = 'conflito';
    emotionId = 'determinacao';
  } else if (humorIronyScore >= 1) {
    sceneType = 'dialogo_rapido';
    narrativePhase = 'dialogo_cotidiano';
    emotionId = /\birônic|ironia|sarcasm/.test(txt) ? 'ironia' : 'alegria';
  } else if (prevWasTense && suspenseStage === 'desaceleracao') {
    sceneType = 'transicao_emocional';
    narrativePhase = 'consequencia';
    emotionId = /\balívio|respirou|passou/.test(txt) ? 'alivio' : 'serenidade';
  } else if (characterIntroScore >= 1) {
    sceneType = 'narracao_calma';
    narrativePhase = 'apresentacao_personagem';
    emotionId = 'curiosidade';
  } else if (dialogueDensity >= 1) {
    sceneType = 'dialogo_rapido';
    narrativePhase = 'dialogo_cotidiano';
    if (/\b(ironia|claro que sim|imagine|que gênio|parabéns)\b/.test(txt)) emotionId = 'ironia';
    else if (para.text.includes('?')) emotionId = 'curiosidade';
    else if (/\bsurpres|uau|meu deus\b/.test(txt)) emotionId = 'surpresa';
    else emotionId = 'serenidade';
  } else if (isChapterBoundary && !prevPara) {
    sceneType = 'narracao_calma';
    narrativePhase = 'introducao_tranquila';
    emotionId = 'serenidade';
  } else if (isEndingBoundary) {
    sceneType = 'descricao_contemplativa';
    narrativePhase = 'desfecho';
    emotionId = 'melancolia';
  } else if (contemplativeScore >= 1.5 || isChapterBoundary) {
    sceneType = 'descricao_contemplativa';
    narrativePhase = isChapterBoundary ? 'introducao_tranquila' : 'contemplativo';
    emotionId = isChapterBoundary ? 'introducao_solene' : 'serenidade';
  } else if (hasDifficultTerms) {
    sceneType = 'nomes_tecnicos';
    narrativePhase = 'apresentacao_personagem';
    emotionId = 'serenidade';
  } else {
    sceneType = 'narracao_calma';
    narrativePhase = isChapterBoundary ? 'introducao_tranquila' : 'contemplativo';
    emotionId = 'serenidade';
  }

  return {
    sceneType,
    narrativePhase,
    emotionId,
    suspenseStage,
    isPreRevelation,
    isPostImportantEvent,
    isChapterBoundary,
    isEndingBoundary,
    hasDifficultTerms,
    environmentCue: detectEnvironmentCue(txt),
  };
}

function clamp(v: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, v));
}

function buildBeat(params: {
  beatIndex: number;
  startChar: number;
  endChar: number;
  text: string;
  isDialogue: boolean;
  dialogueTurnType?: DialogueTurnType;
  speaker: string;
  speakerChanged?: boolean;
  confidence: 'explicit' | 'inferred' | 'narrator_fallback';
  isWhisperLike: boolean;
  emotionId: string;
  narrativePhase: NarrativeMovementPhase;
  suspenseStage: SuspenseStage;
  isPreRevelation: boolean;
  isPostImportantEvent?: boolean;
  isChapterBoundary: boolean;
  isEndingBoundary: boolean;
  settings: NarrativeDirectionSettings;
}): NarrativeBeat {
  const emotion = getEmotionPreset(params.emotionId);
  const profile = getNarratorProfile(params.settings.narratorProfile);
  const styleSpec = getNarrationStyle(params.settings.narrationStyleId);
  const movementSpec = getNarrativeMovementSpec(params.narrativePhase);
  const mult = getIntensityMultiplier(params.settings.intensity, params.settings.actingMode);
  const pacingOffset = getPacingLengthScaleOffset(params.settings.pacing);
  const naturalnessFactor = clamp(params.settings.naturalness ?? 0.78, 0, 1);

  const isOff = params.settings.actingMode === 'off';
  const variationFactor = params.settings.resources.pacingVariation ? 1 : 0.25;
  const useEmotion = params.settings.autoEmotionalDirection !== false;
  const useMovement = params.settings.autoNarrativeMovement !== false;
  const adv = params.settings.piperAdvancedParams;

  // Dialogue differentiation even on single-speaker Piper voices
  let dialogueLengthDelta = 0;
  let dialogueNoiseDelta = 0;
  let dialogueWDelta = 0;
  const turnType = params.dialogueTurnType ?? 'none';

  if (params.isDialogue && !isOff) {
    if (turnType === 'question') {
      dialogueLengthDelta -= 0.02;
      dialogueNoiseDelta += 0.03;
      dialogueWDelta += 0.03;
    } else if (turnType === 'interruption') {
      dialogueLengthDelta -= 0.05;
      dialogueNoiseDelta += 0.05;
      dialogueWDelta += 0.05;
    } else if (turnType === 'hesitation') {
      dialogueLengthDelta += 0.05;
      dialogueNoiseDelta += 0.02;
      dialogueWDelta += 0.04;
    } else if (turnType === 'confrontation') {
      dialogueLengthDelta -= 0.04;
      dialogueNoiseDelta += 0.06;
      dialogueWDelta += 0.05;
    } else if (turnType === 'relaxed') {
      dialogueLengthDelta -= 0.02;
      dialogueNoiseDelta += 0.02;
    } else {
      dialogueLengthDelta -= 0.015;
      dialogueNoiseDelta += 0.015;
    }
  }

  const baseLength = adv?.lengthScaleOffset ? 1.0 + adv.lengthScaleOffset : profile.baseLengthScale;
  const baseNoise = typeof adv?.noiseScale === 'number' ? adv.noiseScale : profile.baseNoiseScale;
  const baseNoiseW = typeof adv?.noiseW === 'number' ? adv.noiseW : profile.baseNoiseW;
  const baseSilence = typeof adv?.sentenceSilenceSec === 'number'
    ? adv.sentenceSilenceSec
    : profile.baseSentenceSilenceSec;

  const emoScale = useEmotion ? 0.55 + 0.55 * naturalnessFactor : 0;
  const movScale = useMovement ? 0.5 + 0.5 * naturalnessFactor : 0;

  const rawLengthScale = isOff
    ? 1.0
    : baseLength +
      styleSpec.lengthScaleOffset * 0.55 +
      pacingOffset +
      emotion.lengthScaleOffset * mult * variationFactor * emoScale +
      movementSpec.lengthScaleOffset * variationFactor * movScale +
      dialogueLengthDelta;

  const rawNoiseScale = isOff
    ? 0.667
    : baseNoise +
      styleSpec.noiseScaleOffset * 0.45 +
      emotion.noiseScaleOffset * mult * emoScale +
      movementSpec.noiseScaleOffset * movScale +
      dialogueNoiseDelta;

  const rawNoiseW = isOff
    ? 0.8
    : baseNoiseW +
      styleSpec.noiseWOffset * 0.45 +
      emotion.noiseWOffset * mult * emoScale +
      movementSpec.noiseWOffset * movScale +
      dialogueWDelta;

  const rawSentenceSilence = isOff
    ? 0.2
    : Math.max(
        baseSilence,
        styleSpec.sentenceSilenceSec * 0.85,
        (useEmotion ? emotion.sentenceSilenceSec : baseSilence) *
          (params.settings.intensity === 'suave' ? 0.85 : 1.0)
      ) +
      (useMovement ? movementSpec.sentenceSilenceOffset : 0);

  const allowPauses = !isOff && params.settings.resources.interpretativePauses;
  const contextualPauses = allowPauses
    ? computeContextualPauses({
        text: params.text,
        narrativePhase: params.narrativePhase,
        suspenseStage: params.suspenseStage,
        isDialogue: params.isDialogue,
        dialogueTurnType: turnType,
        speakerChanged: Boolean(params.speakerChanged),
        isPreRevelation: params.isPreRevelation,
        isChapterBoundary: params.isChapterBoundary,
        isEndingBoundary: params.isEndingBoundary,
        isPostImportantEvent: Boolean(params.isPostImportantEvent),
        basePauseBeforeMs: Math.round(
          ((useEmotion ? emotion.pauseBeforeMs : 120) * 0.55 + movementSpec.pauseBeforeMs * 0.45) *
            styleSpec.pauseScale
        ),
        basePauseAfterMs: Math.round(
          ((useEmotion ? emotion.pauseAfterMs : 160) * 0.55 + movementSpec.pauseAfterMs * 0.45) *
            styleSpec.pauseScale
        ),
        baseSentenceSilenceSec: rawSentenceSilence,
        pauseIntensity: params.settings.pauseIntensity ?? 1.0,
      })
    : {
        pauseBeforeMs: 0,
        pauseAfterMs: 0,
        sentenceSilenceSec: isOff ? 0.2 : clamp(rawSentenceSilence, 0.16, 0.7),
        breathingNote: 'pausas desativadas',
      };

  const isNeutralPassage =
    (params.emotionId === 'calmaria' || params.emotionId === 'serenidade') &&
    params.suspenseStage === 'normal' &&
    !params.isChapterBoundary;

  const useBreathCue =
    !isOff &&
    params.settings.resources.contextualBreathing &&
    emotion.supportsBreathCue &&
    !isNeutralPassage &&
    (params.suspenseStage === 'pre_revelacao' ||
      params.suspenseStage === 'reacao_climax' ||
      emotion.intensityWeight >= 0.72);

  const useWhisperCue =
    !isOff &&
    params.settings.resources.whispers &&
    (params.isWhisperLike || (emotion.supportsWhisperCue && params.suspenseStage === 'pre_revelacao'));

  const actingParts = [
    styleSpec.geminiCue,
    profile.geminiPersonaCue,
    `movimento: ${movementSpec.label.toLowerCase()}`,
    `emoção: ${emotion.label.toLowerCase()}`,
  ];
  if (params.isDialogue) {
    actingParts.push(
      params.speaker !== 'Narrador'
        ? `diálogo (${turnType}) de ${params.speaker}`
        : `diálogo (${turnType})`
    );
  }
  if (params.suspenseStage === 'pre_revelacao') {
    actingParts.push('suspensão pré-revelação');
  } else if (params.suspenseStage === 'desaceleracao') {
    actingParts.push('desaceleração gradual');
  }

  const combinedIntensity = clamp(
    ((useEmotion ? emotion.intensityWeight : 0.45) * 0.6 +
      (useMovement ? movementSpec.intensityBase : 0.45) * 0.4) *
      Math.max(0.5, mult),
    0.1,
    1.0
  );

  return {
    beatIndex: params.beatIndex,
    startChar: params.startChar,
    endChar: params.endChar,
    text: params.text,
    isDialogue: params.isDialogue,
    dialogueTurnType: turnType,
    speaker: params.speaker,
    speakerConfidence: params.confidence,
    emotionId: params.emotionId,
    intensity: Number(combinedIntensity.toFixed(2)),
    narrativePhase: params.narrativePhase,
    suspenseStage: params.suspenseStage,
    pauseBeforeMs: clamp(contextualPauses.pauseBeforeMs, 0, 1200),
    pauseAfterMs: clamp(contextualPauses.pauseAfterMs, 0, 1400),
    lengthScale: Number(clamp(rawLengthScale, 0.82, 1.28).toFixed(3)),
    noiseScale: Number(clamp(rawNoiseScale, 0.45, 0.88).toFixed(3)),
    noiseW: Number(clamp(rawNoiseW, 0.55, 0.95).toFixed(3)),
    sentenceSilenceSec: Number(clamp(contextualPauses.sentenceSilenceSec, 0.14, 0.72).toFixed(2)),
    useBreathCue,
    useWhisperCue,
    actingInstruction: actingParts.join('; '),
  };
}

/**
 * Smooths prosody transitions gradually across adjacent beats so cadence and
 * expressiveness never snap mechanically—while preserving intentional sharp cuts
 * on interruptions, action chases, and climax breaks.
 */
function applyGradualBeatTransitions(scenes: NarrativeScenePlan[]): NarrativeScenePlan[] {
  const sharpPhases = new Set<NarrativeMovementPhase>(['acao', 'perseguicao', 'climax']);
  let prevBeat: NarrativeBeat | null = null;

  return scenes.map((scene) => {
    const smoothedBeats = scene.beats.map((beat) => {
      if (
        prevBeat &&
        beat.dialogueTurnType !== 'interruption' &&
        !sharpPhases.has(beat.narrativePhase ?? 'contemplativo') &&
        Math.abs(beat.lengthScale - prevBeat.lengthScale) > 0.08
      ) {
        const blendedLength = prevBeat.lengthScale * 0.35 + beat.lengthScale * 0.65;
        const blendedNoise = prevBeat.noiseScale * 0.3 + beat.noiseScale * 0.7;
        const blendedW = prevBeat.noiseW * 0.3 + beat.noiseW * 0.7;
        const nextBeat: NarrativeBeat = {
          ...beat,
          lengthScale: Number(blendedLength.toFixed(3)),
          noiseScale: Number(blendedNoise.toFixed(3)),
          noiseW: Number(blendedW.toFixed(3)),
        };
        prevBeat = nextBeat;
        return nextBeat;
      }
      prevBeat = beat;
      return beat;
    });

    const avgLen =
      smoothedBeats.reduce((sum, b) => sum + b.lengthScale, 0) / Math.max(1, smoothedBeats.length);

    return {
      ...scene,
      speedMultiplier: Number((1 / Math.max(0.75, avgLen)).toFixed(2)),
      beats: smoothedBeats,
    };
  });
}

async function maybeRefineScenesWithGemini(
  scenes: NarrativeScenePlan[],
  settings: NarrativeDirectionSettings
): Promise<{ scenes: NarrativeScenePlan[]; usedGemini: boolean }> {
  if (!settings.useGeminiAnalysis || !hasGeminiApiKey() || scenes.length === 0) {
    return { scenes, usedGemini: false };
  }

  // Only analyze up to 24 scenes per pass to respect quota/latency cleanly
  const sampleScenes = scenes.slice(0, 24).map((s) => ({
    id: s.id,
    sceneIndex: s.sceneIndex,
    chapterTitle: s.chapterTitle,
    currentEmotionId: s.emotionId,
    currentSuspenseStage: s.suspenseStage,
    excerpt: s.excerpt.slice(0, 320),
  }));

  try {
    const ai = getTtsAiClient();
    const res = await ai.models.generateContent({
      model: 'gemini-4-hydrogen',
      contents: [
        {
          role: 'user',
          parts: [
            {
              text:
                'Analise o contexto literário das cenas abaixo para direção de atuação de audiolivro. ' +
                'NÃO reescreva nem acrescente texto ao livro. Para cada cena, sugira emotionId (entre: calmaria, ternura, melancolia, nostalgia, hesitacao, curiosidade, admiracao, alivio, tensao, medo, horror, suspense, urgencia, raiva, desespero, climax_dramatico, sarcasmo, ironia, autoridade, vulnerabilidade, cansaco, surpresa, determinacao, suplica, introducao_solene, transicao_cena, revelacao, contemplacao, encerramento_emocional), ' +
                'suspenseStage (normal, estranhamento, investigacao, tensao_crescente, pre_revelacao, reacao_climax, desaceleracao) e uma instrução breve, humana e natural de direção vocal em português (1 frase objetiva, com serenidade e fluidez, sem teatralidade exagerada).\n\n' +
                JSON.stringify(sampleScenes),
            },
          ],
        },
      ],
      config: {
        thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
        responseMimeType: 'application/json',
        responseSchema: {
          type: Type.ARRAY,
          items: {
            type: Type.OBJECT,
            properties: {
              id: { type: Type.STRING },
              emotionId: { type: Type.STRING },
              suspenseStage: { type: Type.STRING },
              directorCue: { type: Type.STRING },
            },
            required: ['id', 'emotionId', 'suspenseStage', 'directorCue'],
          },
        },
      },
    });

    const parsed = JSON.parse(res.text || '[]') as Array<{
      id: string;
      emotionId: string;
      suspenseStage: SuspenseStage;
      directorCue: string;
    }>;
    if (!Array.isArray(parsed) || parsed.length === 0) {
      return { scenes, usedGemini: false };
    }

    const byId = new Map(parsed.map((item) => [item.id, item]));
    const updated = scenes.map((scene) => {
      const suggestion = byId.get(scene.id);
      if (!suggestion) return scene;
      const preset = getEmotionPreset(suggestion.emotionId);
      return {
        ...scene,
        emotionId: preset.id,
        emotionLabel: preset.label,
        suspenseStage: suggestion.suspenseStage || scene.suspenseStage,
        directorCue: suggestion.directorCue?.trim() || scene.directorCue,
        beats: scene.beats.map((b) => ({
          ...b,
          emotionId: preset.id,
          suspenseStage: suggestion.suspenseStage || b.suspenseStage,
          actingInstruction: suggestion.directorCue?.trim() || b.actingInstruction,
        })),
      };
    });

    return { scenes: updated, usedGemini: true };
  } catch {
    // Clean resilient fallback: never block book analysis when Gemini quota/network is unavailable
    return { scenes, usedGemini: false };
  }
}

export async function analyzeBookNarrativeDirection(params: {
  book: BookRecord;
  fullText: string;
  settings?: Partial<NarrativeDirectionSettings> | null;
  availableVoiceIds?: string[];
  defaultVoiceId?: string;
}): Promise<NarrativeDirectionPlan> {
  const settings = normalizeSettings(params.settings);
  const paragraphs = splitParagraphsWithOffsets(params.fullText, params.book.chapters || []);
  const recentSpeakers: string[] = [];
  const characterCounts = new Map<string, { count: number; emotions: Map<string, number> }>();

  const scenes: NarrativeScenePlan[] = [];
  let prevStage: SuspenseStage = 'normal';
  let prevPhase: NarrativeMovementPhase = 'introducao_tranquila';
  let prevTurnType: DialogueTurnType = 'none';

  let currentParas: RawParagraph[] = [];
  let currentSignals: ContextualSceneSignals | null = null;
  let currentBeats: NarrativeBeat[] = [];

  const flushScene = () => {
    if (currentParas.length === 0 || !currentSignals || currentBeats.length === 0) return;
    const first = currentParas[0];
    const last = currentParas[currentParas.length - 1];
    const sceneIdx = scenes.length;
    const emotion = getEmotionPreset(currentSignals.emotionId);
    const dominantSpeaker =
      currentBeats.find((b) => b.isDialogue && b.speaker !== 'Narrador')?.speaker ?? 'Narrador';

    const avgPauseBefore = currentBeats[0].pauseBeforeMs;
    const avgPauseAfter = currentBeats[currentBeats.length - 1].pauseAfterMs;
    const avgLengthScale =
      currentBeats.reduce((sum, b) => sum + b.lengthScale, 0) / currentBeats.length;

    const prevScene = scenes[scenes.length - 1];
    const movementLabel = getNarrativeMovementSpec(currentSignals.narrativePhase).label;
    const transitionNote = !prevScene
      ? `Abertura (${movementLabel}) · ${getNarratorProfile(settings.narratorProfile).name}`
      : prevScene.emotionId !== emotion.id
        ? `Movimento ${movementLabel}: transição de ${prevScene.emotionLabel} para ${emotion.label}`
        : `Continuidade estável (${movementLabel}) em ${emotion.label}`;

    scenes.push({
      id: `scene_${String(sceneIdx + 1).padStart(4, '0')}`,
      sceneIndex: sceneIdx,
      chapterTitle: first.chapterTitle,
      startChar: first.startChar,
      endChar: last.endChar,
      excerpt: params.fullText.slice(first.startChar, Math.min(last.endChar, first.startChar + 240)).trim(),
      sceneType: currentSignals.sceneType,
      narrativePhase: currentSignals.narrativePhase,
      emotionId: emotion.id,
      emotionLabel: emotion.label,
      suspenseStage: currentSignals.suspenseStage,
      intensity: Number(
        (currentBeats.reduce((s, b) => s + b.intensity, 0) / currentBeats.length).toFixed(2)
      ),
      pacing: settings.pacing,
      dominantSpeaker,
      voiceId: null,
      pauseBeforeMs: avgPauseBefore,
      pauseAfterMs: avgPauseAfter,
      speedMultiplier: Number((1 / Math.max(0.75, avgLengthScale)).toFixed(2)),
      directorCue: currentBeats[0].actingInstruction,
      transitionNote,
      userEdited: false,
      beats: currentBeats,
    });

    currentParas = [];
    currentSignals = null;
    currentBeats = [];
  };

  for (let i = 0; i < paragraphs.length; i++) {
    if (i > 0 && i % 80 === 0) {
      await new Promise<void>((r) => setImmediate(r));
    }
    const para = paragraphs[i];
    const prevPara = i > 0 ? paragraphs[i - 1] : undefined;
    const nextPara = i + 1 < paragraphs.length ? paragraphs[i + 1] : undefined;
    const isLastInBook = i === paragraphs.length - 1;

    const sig = classifyParagraphContext(para, prevPara, nextPara, prevStage, prevPhase, isLastInBook);
    prevStage = sig.suspenseStage;
    prevPhase = sig.narrativePhase;

    if (
      settings.emotionalProfileId &&
      settings.emotionalProfileId !== 'auto' &&
      EMOTION_LIBRARY.some((e) => e.id === settings.emotionalProfileId)
    ) {
      sig.emotionId = settings.emotionalProfileId;
    }

    const dlg = detectDialogueAndSpeaker(
      para.text,
      recentSpeakers,
      settings.fidelity.consistentCharacters,
      prevTurnType
    );
    prevTurnType = dlg.dialogueTurnType;
    if (dlg.speaker !== 'Narrador') {
      recentSpeakers.push(dlg.speaker);
      if (recentSpeakers.length > 8) recentSpeakers.shift();
    }

    const charStats = characterCounts.get(dlg.speaker) ?? {
      count: 0,
      emotions: new Map<string, number>(),
    };
    charStats.count += 1;
    charStats.emotions.set(sig.emotionId, (charStats.emotions.get(sig.emotionId) ?? 0) + 1);
    characterCounts.set(dlg.speaker, charStats);

    const beat = buildBeat({
      beatIndex: currentBeats.length,
      startChar: para.startChar,
      endChar: para.endChar,
      text: para.text,
      isDialogue: dlg.isDialogue,
      dialogueTurnType: dlg.dialogueTurnType,
      speaker: dlg.speaker,
      speakerChanged: dlg.speakerChanged,
      confidence: dlg.confidence,
      isWhisperLike: dlg.isWhisperLike,
      emotionId: sig.emotionId,
      narrativePhase: sig.narrativePhase,
      suspenseStage: sig.suspenseStage,
      isPreRevelation: sig.isPreRevelation,
      isPostImportantEvent: sig.isPostImportantEvent,
      isChapterBoundary: sig.isChapterBoundary,
      isEndingBoundary: sig.isEndingBoundary,
      settings,
    });

    const curLength = currentParas.reduce((s, p) => s + p.text.length, 0);
    const isPrevOnlyShortHeading =
      currentParas.length === 1 &&
      currentParas[0].text.trim().length < 95 &&
      Boolean(currentSignals?.isChapterBoundary);
    const isHighContrastShift =
      currentSignals !== null &&
      currentSignals.sceneType !== sig.sceneType &&
      ['terror', 'suspense', 'conflito_discussao', 'revelacao_dramatica'].includes(sig.sceneType);

    const shouldSplit =
      currentParas.length > 0 &&
      !isPrevOnlyShortHeading &&
      (sig.isChapterBoundary ||
        curLength + para.text.length > 1050 ||
        (settings.resources.emotionalTransitions &&
          currentSignals &&
          currentSignals.sceneType !== sig.sceneType &&
          (curLength > 220 || isHighContrastShift)));

    if (shouldSplit) {
      flushScene();
    }

    if (!currentSignals || isPrevOnlyShortHeading) {
      currentSignals = sig;
    }
    currentParas.push(para);
    beat.beatIndex = currentBeats.length;
    currentBeats.push(beat);
  }
  flushScene();

  const smoothedScenes = applyGradualBeatTransitions(scenes);
  const { scenes: finalScenes, usedGemini } = await maybeRefineScenesWithGemini(
    smoothedScenes,
    settings
  );

  // Build consistent character acting profiles
  const defaultVoice = params.defaultVoiceId || params.availableVoiceIds?.[0] || 'Kore';
  const voicePool =
    params.availableVoiceIds && params.availableVoiceIds.length > 0
      ? params.availableVoiceIds
      : [defaultVoice];

  const characters: CharacterActingProfile[] = [];
  let charIdx = 0;
  for (const [name, stat] of Array.from(characterCounts.entries()).sort((a, b) => b[1].count - a[1].count)) {
    const isNarrator = name === 'Narrador';
    const assignedVoiceId = isNarrator
      ? defaultVoice
      : voicePool[Math.min(charIdx % voicePool.length, voicePool.length - 1)] || defaultVoice;
    if (!isNarrator) charIdx++;

    const dominantEmotions = Array.from(stat.emotions.entries())
      .sort((a, b) => b[1] - a[1])
      .slice(0, 3)
      .map(([emo]) => emo);

    characters.push({
      name,
      role: isNarrator ? 'narrador' : stat.count >= 4 ? 'protagonista' : 'secundario',
      assignedVoiceId,
      assignedVoiceName: assignedVoiceId,
      baseSpeed: isNarrator ? 1.0 : 1.02,
      intensityRange: isNarrator ? [0.25, 0.85] : [0.4, 0.92],
      dialogueCount: stat.count,
      dominantEmotions,
      vocalNotes: isNarrator
        ? `Identidade principal (${getNarratorProfile(settings.narratorProfile).name}) preservada ao longo de toda a obra.`
        : `Falas atribuídas contextualmente com estabilidade emocional em ${dominantEmotions.join(', ') || 'calmaria'}.`,
    });
  }

  // Guarantee word-by-word literary fidelity: original text vs all beats sent to synthesis
  const allBeats = finalScenes.flatMap((s) => s.beats);
  const fidelityCheck = verifyLiteraryFidelity(params.fullText, allBeats);
  const fidelityVerified = fidelityCheck.verified;

  // Build chapter-level summaries and environment inventory
  const chapterGroups = new Map<string, NarrativeScenePlan[]>();
  for (const sc of finalScenes) {
    const key = sc.chapterTitle ?? '__principal__';
    const arr = chapterGroups.get(key) ?? [];
    arr.push(sc);
    chapterGroups.set(key, arr);
  }

  const chapterSummaries: ChapterDirectionSummary[] = Array.from(chapterGroups.entries()).map(
    ([chKey, scs], idx) => {
      const emotionFreq = new Map<string, number>();
      const speakerSet = new Set<string>();
      for (const sc of scs) {
        emotionFreq.set(sc.emotionLabel, (emotionFreq.get(sc.emotionLabel) ?? 0) + 1);
        for (const b of sc.beats) {
          if (b.speaker !== 'Narrador') speakerSet.add(b.speaker);
        }
      }
      const domEmotion =
        Array.from(emotionFreq.entries()).sort((a, b) => b[1] - a[1])[0]?.[0] || 'Calmaria';
      const avgInt = scs.reduce((acc, s) => acc + s.intensity, 0) / Math.max(1, scs.length);
      return {
        index: idx,
        title: chKey === '__principal__' ? null : chKey,
        dominantEmotionLabel: domEmotion,
        environmentCue: detectEnvironmentCue(scs.map((s) => s.excerpt).join(' ').toLowerCase()),
        intensityAvg: Number(avgInt.toFixed(2)),
        characterCount: speakerSet.size,
      };
    }
  );

  const environmentsDetected = Array.from(
    new Set(chapterSummaries.map((c) => c.environmentCue).filter(Boolean))
  );
  const styleSpec = getNarrationStyle(settings.narrationStyleId);
  const lastScene = finalScenes[finalScenes.length - 1];
  const now = new Date().toISOString();

  const memory: NarrativeMemory = {
    bookId: params.book.id,
    lastChapterTitle: lastScene?.chapterTitle ?? null,
    lastSceneIndex: lastScene?.sceneIndex ?? 0,
    lastEmotionId: lastScene?.emotionId ?? 'serenidade',
    lastNarrativePhase: lastScene?.narrativePhase ?? 'introducao_tranquila',
    lastSuspenseStage: lastScene?.suspenseStage ?? 'normal',
    lastLengthScale: lastScene?.beats[lastScene.beats.length - 1]?.lengthScale ?? 1.0,
    activeCharacters: Object.fromEntries(
      characters.map((c) => [
        c.name,
        {
          assignedVoiceId: c.assignedVoiceId,
          lastEmotionId: c.dominantEmotions[0] || 'serenidade',
          appearances: c.dialogueCount,
        },
      ])
    ),
    recentContextSummary: `${finalScenes.length} cenas e ${chapterSummaries.length} capítulo(s) analisados localmente (${styleSpec.name}) com ${fidelityCheck.originalWordCount} palavras preservadas 100%.`,
    updatedAt: now,
  };

  return {
    id: `plan_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`,
    bookId: params.book.id,
    textHash: params.book.textHash,
    settingsHash: computeSettingsHash(settings),
    sourceMode: usedGemini ? 'hybrid_gemini' : 'contextual_heuristic',
    acceptedAll: settings.autoAcceptPlan ?? true,
    settings,
    scenes: finalScenes,
    characters,
    memory,
    chapterSummaries,
    literaryStyleDetected: styleSpec.name,
    environmentsDetected,
    fidelityCheck,
    fidelityVerified,
    fidelityMessage: fidelityVerified
      ? `Fidelidade integral confirmada (${fidelityCheck.originalWordCount} palavras, 0 omissões, 0 repetições).`
      : `Alerta de cobertura: ${fidelityCheck.omissionsCount} omissão(ões), ${fidelityCheck.repetitionsCount} repetição(ões).`,
    createdAt: now,
    updatedAt: now,
  };
}

/**
 * Recalculates beat prosody inside an existing plan after a scene edit or settings update,
 * strictly preserving any user-edited fields and never mutating literary prose.
 */
export function recalculatePlanProsody(
  plan: NarrativeDirectionPlan,
  newSettings?: Partial<NarrativeDirectionSettings>
): NarrativeDirectionPlan {
  const settings = normalizeSettings({ ...plan.settings, ...newSettings });
  const now = new Date().toISOString();

  const explicitEmotionOverride =
    settings.emotionalProfileId &&
    settings.emotionalProfileId !== 'auto' &&
    EMOTION_LIBRARY.some((e) => e.id === settings.emotionalProfileId)
      ? settings.emotionalProfileId
      : null;

  const updatedScenes = plan.scenes.map((scene, idx) => {
    const effectiveEmotionId =
      !scene.userEdited && explicitEmotionOverride ? explicitEmotionOverride : scene.emotionId;
    const emotion = getEmotionPreset(effectiveEmotionId);

    const updatedBeats = scene.beats.map((b, bIdx) => {
      const rebuilt = buildBeat({
        beatIndex: bIdx,
        startChar: b.startChar,
        endChar: b.endChar,
        text: b.text,
        isDialogue: b.isDialogue,
        dialogueTurnType: b.dialogueTurnType,
        speaker: scene.dominantSpeaker !== 'Narrador' && b.isDialogue ? scene.dominantSpeaker : b.speaker,
        confidence: b.speakerConfidence,
        isWhisperLike: /\b(sussurr|murmur|segred|cochich)/i.test(b.text),
        emotionId: effectiveEmotionId,
        narrativePhase: b.narrativePhase ?? scene.narrativePhase ?? 'contemplativo',
        suspenseStage: scene.suspenseStage,
        isPreRevelation: scene.suspenseStage === 'pre_revelacao',
        isChapterBoundary: idx === 0,
        isEndingBoundary: idx === plan.scenes.length - 1,
        settings,
      });

      // Preserve scene-level manual pause or speed overrides cleanly
      if (scene.userEdited) {
        if (bIdx === 0) rebuilt.pauseBeforeMs = scene.pauseBeforeMs;
        if (bIdx === scene.beats.length - 1) rebuilt.pauseAfterMs = scene.pauseAfterMs;
        if (scene.speedMultiplier && scene.speedMultiplier > 0) {
          rebuilt.lengthScale = Number(clamp(1 / scene.speedMultiplier, 0.82, 1.28).toFixed(3));
        }
        if (scene.directorCue) {
          rebuilt.actingInstruction = scene.directorCue;
        }
      }
      return rebuilt;
    });

    const firstUpdated = updatedBeats[0];
    const lastUpdated = updatedBeats[updatedBeats.length - 1];
    const avgLen =
      updatedBeats.reduce((sum, b) => sum + b.lengthScale, 0) / Math.max(1, updatedBeats.length);

    return {
      ...scene,
      emotionId: emotion.id,
      emotionLabel: emotion.label,
      pacing: settings.pacing,
      pauseBeforeMs: scene.userEdited ? scene.pauseBeforeMs : (firstUpdated?.pauseBeforeMs ?? scene.pauseBeforeMs),
      pauseAfterMs: scene.userEdited ? scene.pauseAfterMs : (lastUpdated?.pauseAfterMs ?? scene.pauseAfterMs),
      speedMultiplier: scene.userEdited
        ? scene.speedMultiplier
        : Number((1 / Math.max(0.75, avgLen)).toFixed(2)),
      beats: updatedBeats,
    };
  });

  return {
    ...plan,
    settings,
    settingsHash: computeSettingsHash(settings),
    literaryStyleDetected: getNarrationStyle(settings.narrationStyleId).name,
    scenes: applyGradualBeatTransitions(updatedScenes),
    updatedAt: now,
  };
}
