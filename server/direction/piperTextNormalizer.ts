import type { DialogueTurnType, NarrativeMovementPhase, PronunciationEntry, SuspenseStage } from '../types.ts';
import { applyPronunciationDictionaryForEngine } from './pronunciationDict.ts';

const UNITS_PT = [
  'zero',
  'um',
  'dois',
  'três',
  'quatro',
  'cinco',
  'seis',
  'sete',
  'oito',
  'nove',
];

const TEENS_PT = [
  'dez',
  'onze',
  'doze',
  'treze',
  'quatorze',
  'quinze',
  'dezesseis',
  'dezessete',
  'dezoito',
  'dezenove',
];

const TENS_PT = [
  '',
  '',
  'vinte',
  'trinta',
  'quarenta',
  'cinquenta',
  'sessenta',
  'setenta',
  'oitenta',
  'noventa',
];

const HUNDREDS_PT = [
  '',
  'cento',
  'duzentos',
  'trezentos',
  'quatrocentos',
  'quinhentos',
  'seiscentos',
  'setecentos',
  'oitocentos',
  'novecentos',
];

const ORDINALS_MASC_UNITS = [
  '',
  'primeiro',
  'segundo',
  'terceiro',
  'quarto',
  'quinto',
  'sexto',
  'sétimo',
  'oitavo',
  'nono',
];

const ORDINALS_FEM_UNITS = [
  '',
  'primeira',
  'segunda',
  'terceira',
  'quarta',
  'quinta',
  'sexta',
  'sétima',
  'oitava',
  'nona',
];

const ORDINALS_MASC_TENS = [
  '',
  'décimo',
  'vigésimo',
  'trigésimo',
  'quadragésimo',
  'quinquagésimo',
  'sexagésimo',
  'septuagésimo',
  'octogésimo',
  'nonagésimo',
];

const ORDINALS_FEM_TENS = [
  '',
  'décima',
  'vigésima',
  'trigésima',
  'quadragésima',
  'quinquagésima',
  'sexagésima',
  'septuagésima',
  'octogésima',
  'nonagésima',
];

const MONTHS_PT = [
  '',
  'janeiro',
  'fevereiro',
  'março',
  'abril',
  'maio',
  'junho',
  'julho',
  'agosto',
  'setembro',
  'outubro',
  'novembro',
  'dezembro',
];

function intBelowThousandToPt(n: number): string {
  if (n === 0) return 'zero';
  if (n === 100) return 'cem';
  const parts: string[] = [];
  const h = Math.floor(n / 100);
  const rem = n % 100;
  if (h > 0) parts.push(HUNDREDS_PT[h]);
  if (rem > 0) {
    if (rem < 10) {
      parts.push(UNITS_PT[rem]);
    } else if (rem < 20) {
      parts.push(TEENS_PT[rem - 10]);
    } else {
      const t = Math.floor(rem / 10);
      const u = rem % 10;
      parts.push(u > 0 ? `${TENS_PT[t]} e ${UNITS_PT[u]}` : TENS_PT[t]);
    }
  }
  return parts.join(' e ');
}

export function integerToPortuguese(rawNum: number): string {
  if (!Number.isFinite(rawNum) || rawNum < 0) return String(rawNum);
  const n = Math.floor(rawNum);
  if (n === 0) return 'zero';
  if (n > 999_999) return String(n);

  const thousands = Math.floor(n / 1000);
  const rest = n % 1000;

  if (thousands === 0) return intBelowThousandToPt(rest);

  const thousandStr = thousands === 1 ? 'mil' : `${intBelowThousandToPt(thousands)} mil`;
  if (rest === 0) return thousandStr;
  if (rest < 100 || rest % 100 === 0) {
    return `${thousandStr} e ${intBelowThousandToPt(rest)}`;
  }
  return `${thousandStr} ${intBelowThousandToPt(rest)}`;
}

export function ordinalToPortuguese(n: number, feminine: boolean): string {
  if (!Number.isFinite(n) || n <= 0 || n >= 100) return `${n}`;
  const tens = Math.floor(n / 10);
  const units = n % 10;
  const parts: string[] = [];
  if (tens > 0) {
    parts.push(feminine ? ORDINALS_FEM_TENS[tens] : ORDINALS_MASC_TENS[tens]);
  }
  if (units > 0) {
    parts.push(feminine ? ORDINALS_FEM_UNITS[units] : ORDINALS_MASC_UNITS[units]);
  }
  return parts.join(' ');
}

function romanToInt(roman: string): number | null {
  const map: Record<string, number> = { I: 1, V: 5, X: 10, L: 50, C: 100 };
  const upper = roman.toUpperCase();
  if (!/^[IVXLC]+$/.test(upper)) return null;
  let total = 0;
  for (let i = 0; i < upper.length; i++) {
    const cur = map[upper[i]];
    const next = i + 1 < upper.length ? map[upper[i + 1]] : 0;
    if (cur < next) total -= cur;
    else total += cur;
  }
  return total > 0 && total <= 99 ? total : null;
}

const ABBREVIATIONS_PT: Array<[RegExp, string]> = [
  [/\bSra\./g, 'Senhora'],
  [/\bSrtas\./g, 'Senhoritas'],
  [/\bSrta\./g, 'Senhorita'],
  [/\bSr\./g, 'Senhor'],
  [/\bSrs\./g, 'Senhores'],
  [/\bSras\./g, 'Senhoras'],
  [/\bDra\./g, 'Doutora'],
  [/\bDr\./g, 'Doutor'],
  [/\bProfª\./g, 'Professora'],
  [/\bProfa\./g, 'Professora'],
  [/\bProf\./g, 'Professor'],
  [/\bCap\./g, 'Capítulo'],
  [/\bpágs\./gi, 'páginas'],
  [/\bpág\./gi, 'página'],
  [/\bvol\./gi, 'volume'],
  [/\bart\./gi, 'artigo'],
  [/\bn\.?\s*[º°]/gi, 'número'],
  [/\bObs\./g, 'Observação'],
  [/\bp\.ex\./gi, 'por exemplo'],
  [/\betc\./gi, 'etcétera'],
  [/\bV\.Exa\./g, 'Vossa Excelência'],
  [/\bV\.Sa\./g, 'Vossa Senhoria'],
  [/\bD\.\s+(?=[A-ZÀ-Ý])/g, 'Dom '],
];

const ACRONYMS_SAFE_EXPANSIONS: Record<string, string> = {
  EUA: 'Estados Unidos',
  ONU: 'Ônu',
  UNESCO: 'Unesco',
  FBI: 'Éfe Bê I',
  CIA: 'Cia',
  DNA: 'Dê Êne Á',
};

function timeToPortuguese(hours: number, mins?: number): string {
  const hWord =
    hours === 0
      ? 'zero hora'
      : hours === 1
        ? 'uma hora'
        : hours === 2
          ? 'duas horas'
          : hours === 21
            ? 'vinte e uma horas'
            : hours === 22
              ? 'vinte e duas horas'
              : `${integerToPortuguese(hours)} horas`;
  if (mins === undefined || mins === 0) return hWord;
  const mWord = mins === 1 ? 'um minuto' : `${integerToPortuguese(mins)} minutos`;
  return `${hWord} e ${mWord}`;
}

export interface NormalizationResult {
  textForTts: string;
  appliedPronunciationTerms: string[];
  normalizationCount: number;
}

/**
 * Normalizes text transiently for Piper local TTS ONLY.
 * Never persisted to books.txt or segments.text_content (zero destructive mutation).
 */
export function normalizeTextForPiperTts(params: {
  text: string;
  language?: string;
  pronunciations?: PronunciationEntry[];
  enableNumbersAndDates?: boolean;
  isDialogue?: boolean;
  dialogueTurnType?: DialogueTurnType;
}): NormalizationResult {
  const {
    text,
    language = 'pt-BR',
    pronunciations = [],
    enableNumbersAndDates = true,
    isDialogue = false,
    dialogueTurnType = 'none',
  } = params;

  // 1. Apply book pronunciation dictionary + safe literary hints cleanly first
  const pronRes = applyPronunciationDictionaryForEngine(text, pronunciations, {
    applyLiteraryFallbackHints: true,
  });
  let out = pronRes.textForTts;
  let normalizationCount = pronRes.appliedTerms.length;

  const isPt = language.toLowerCase().startsWith('pt');

  // 2. Clean dialogue dashes cleanly without generating "? ," or leading ", "
  if (isDialogue) {
    const cleaned = out.replace(/^\s*(?:—|--|–|-)\s+/, '');
    if (cleaned !== out) {
      out = cleaned;
      normalizationCount++;
    }
  } else {
    const cleanedLead = out.replace(/^\s*(?:—|--|–)\s+/, '');
    if (cleanedLead !== out) {
      out = cleanedLead;
      normalizationCount++;
    }
  }

  // Handle line breaks starting with dialogue dashes inside merged segments cleanly
  out = out.replace(/([.!?…])\s*\r?\n\s*(?:—|--|–|-)\s+/g, '$1 ');
  out = out.replace(/([,:;])\s*\r?\n\s*(?:—|--|–|-)\s+/g, '$1 ');
  out = out.replace(/\r?\n\s*(?:—|--|–|-)\s+/g, '. ');

  // Preserve terminal punctuation, colons, quotes, or opening delimiters next to dashes without injecting commas
  out = out.replace(/([?!.…,:;("«\[])\s*(?:—|--|–)\s*/g, '$1 ');
  out = out.replace(/\s*(?:—|--|–)\s*([?!.,;:)"»\]])/g, '$1');

  // Mid-sentence dialogue interruptions / parenthetical dashes (" — disse ele — ") -> natural comma pauses
  out = out.replace(/\s*(?:—|--|–)\s*/g, ', ');

  // Preserve internal hesitations ("... ") gently without adding commas at the very end of sentence
  out = out.replace(/(?:\.\.\.|…)(?=\s+[^\s])/g, '..., ');
  out = out.replace(/…/g, '...');

  if (isPt && enableNumbersAndDates) {
    // 3. Abbreviations
    for (const [pattern, replacement] of ABBREVIATIONS_PT) {
      const next = out.replace(pattern, replacement as string);
      if (next !== out) {
        out = next;
        normalizationCount++;
      }
    }

    // 4. Dates DD/MM/AAAA or DD/MM
    out = out.replace(/\b(0?[1-9]|[12]\d|3[01])\/(0?[1-9]|1[0-2])(?:\/(\d{4}))?\b/g, (_m, dStr, mStr, yStr) => {
      const d = Number(dStr);
      const m = Number(mStr);
      const dayText = d === 1 ? 'primeiro' : integerToPortuguese(d);
      const monthText = MONTHS_PT[m] || mStr;
      normalizationCount++;
      if (yStr) {
        const y = Number(yStr);
        return `${dayText} de ${monthText} de ${integerToPortuguese(y)}`;
      }
      return `${dayText} de ${monthText}`;
    });

    // 5. Times (22h15, 08h, 14h30, 9h05)
    out = out.replace(/\b([01]?\d|2[0-3])h([0-5]\d)?\b(?!\p{L})/giu, (_m, hStr, mStr) => {
      const h = Number(hStr);
      const mins = mStr !== undefined ? Number(mStr) : undefined;
      normalizationCount++;
      return timeToPortuguese(h, mins);
    });

    // 6. Currency R$ 1.500,25, US$ 100, € 50
    out = out.replace(/R\$\s*(\d{1,3}(?:\.\d{3})*|\d{1,6})(?:,(\d{2}))?/g, (_m, intPart, centsPart) => {
      const reais = Number(String(intPart).replace(/\./g, ''));
      const reaisLabel = reais === 1 ? 'real' : 'reais';
      normalizationCount++;
      const intSpoken = integerToPortuguese(reais);
      if (centsPart && Number(centsPart) > 0) {
        const cents = Number(centsPart);
        const centsLabel = cents === 1 ? 'centavo' : 'centavos';
        return `${intSpoken} ${reaisLabel} e ${integerToPortuguese(cents)} ${centsLabel}`;
      }
      return `${intSpoken} ${reaisLabel}`;
    });
    out = out.replace(/US\$\s*(\d{1,3}(?:\.\d{3})*|\d{1,6})/g, (_m, intPart) => {
      const n = Number(String(intPart).replace(/\./g, ''));
      normalizationCount++;
      return `${integerToPortuguese(n)} ${n === 1 ? 'dólar' : 'dólares'}`;
    });
    out = out.replace(/€\s*(\d{1,3}(?:\.\d{3})*|\d{1,6})/g, (_m, intPart) => {
      const n = Number(String(intPart).replace(/\./g, ''));
      normalizationCount++;
      return `${integerToPortuguese(n)} ${n === 1 ? 'euro' : 'euros'}`;
    });

    // 7. Percentages 45% or 12,5%
    out = out.replace(/\b(\d{1,4})(?:,(\d{1,2}))?\s*%/g, (_m, intPart, decPart) => {
      normalizationCount++;
      if (decPart) {
        return `${integerToPortuguese(Number(intPart))} vírgula ${integerToPortuguese(Number(decPart))} por cento`;
      }
      return `${integerToPortuguese(Number(intPart))} por cento`;
    });

    // 8. Measurement units (12 km, 5 kg, 30 min, 10 cm, 4 seg)
    out = out.replace(/\b(\d+(?:,\d+)?)\s*(km|kg|cm|mm|min|seg)\b/gi, (_m, numStr, unit) => {
      const cleanNum = Number(String(numStr).replace(',', '.'));
      const unitMap: Record<string, [string, string]> = {
        km: ['quilômetro', 'quilômetros'],
        kg: ['quilograma', 'quilogramas'],
        cm: ['centímetro', 'centímetros'],
        mm: ['milímetro', 'milímetros'],
        min: ['minuto', 'minutos'],
        seg: ['segundo', 'segundos'],
      };
      const pair = unitMap[unit.toLowerCase()];
      if (!pair) return _m;
      const numSpoken = String(numStr).includes(',')
        ? numStr
            .split(',')
            .map((p: string) => integerToPortuguese(Number(p)))
            .join(' vírgula ')
        : integerToPortuguese(Number(numStr));
      normalizationCount++;
      return `${numSpoken} ${cleanNum === 1 ? pair[0] : pair[1]}`;
    });

    // 9. Ordinals 1º, 2ª, 10º
    out = out.replace(/\b(\d{1,2})\s*([ºª°])/g, (full, numStr, symbol) => {
      const n = Number(numStr);
      if (n <= 0 || n >= 100) return full;
      normalizationCount++;
      return ordinalToPortuguese(n, symbol === 'ª');
    });

    // 10. Roman numerals after Chapter/Part/Title words
    out = out.replace(
      /\b(Capítulo|Parte|Livro|Ato|Tomo|Volume|Século|Dom|Rei|Papa)\s+([IVXL]{1,6})\b/g,
      (full, prefix, roman) => {
        const n = romanToInt(roman);
        if (!n) return full;
        normalizationCount++;
        if (prefix === 'Dom' || prefix === 'Rei' || prefix === 'Papa') {
          return `${prefix} ${n <= 10 ? ordinalToPortuguese(n, false) : integerToPortuguese(n)}`;
        }
        return `${prefix} ${integerToPortuguese(n)}`;
      }
    );

    // 11. Dot-formatted thousands up to 999.999 (e.g. 1.500, 12.040)
    out = out.replace(/\b(\d{1,3})\.(\d{3})\b/g, (full, th, rem) => {
      const n = Number(`${th}${rem}`);
      if (!Number.isFinite(n) || n > 999_999) return full;
      normalizationCount++;
      return integerToPortuguese(n);
    });

    // 12. Standalone decimals (e.g. 3,5 or 12,4)
    out = out.replace(/\b(\d{1,4}),(\d{1,2})\b/g, (_m, intPart, decPart) => {
      normalizationCount++;
      return `${integerToPortuguese(Number(intPart))} vírgula ${integerToPortuguese(Number(decPart))}`;
    });

    // 13. Standalone integers up to 999999
    out = out.replace(/\b(\d{1,6})\b/g, (full) => {
      const n = Number(full);
      if (!Number.isFinite(n) || n > 999_999) return full;
      normalizationCount++;
      return integerToPortuguese(n);
    });

    // 14. Known standalone acronyms
    for (const [acr, spoken] of Object.entries(ACRONYMS_SAFE_EXPANSIONS)) {
      const re = new RegExp(`\\b${acr}\\b`, 'g');
      const next = out.replace(re, spoken);
      if (next !== out) {
        out = next;
        normalizationCount++;
      }
    }
  }

  // Gentle trailing pause inflection hint for abrupt cutoff interruptions
  if (dialogueTurnType === 'interruption' && !/[.!?]$/.test(out.trim())) {
    out = `${out.trim()}...`;
  }

  // Collapse duplicate whitespace/commas and punctuation+comma collisions safely
  out = out
    .replace(/\s{2,}/g, ' ')
    .replace(/([("«\[])\s+/g, '$1')
    .replace(/,\s*,+/g, ', ')
    .replace(/([?!.:;("«\[])\s*,+/g, '$1 ')
    .replace(/,\s*([.!?])/g, '$1')
    .replace(/^\s*,\s+/, '')
    .trim();

  return {
    textForTts: out,
    appliedPronunciationTerms: pronRes.appliedTerms,
    normalizationCount,
  };
}

export interface ContextualPausePlan {
  pauseBeforeMs: number;
  pauseAfterMs: number;
  sentenceSilenceSec: number;
  breathingNote: string;
}

/**
 * Calculates nuanced contextual pauses across clauses, sentences, paragraphs,
 * dialogue turns, scene boundaries, pre-revelations, and post-event beats.
 * Applies balanced breathing caps to avoid choppy or overly padded narration.
 */
export function computeContextualPauses(params: {
  text: string;
  narrativePhase: NarrativeMovementPhase;
  suspenseStage: SuspenseStage;
  isDialogue: boolean;
  dialogueTurnType: DialogueTurnType;
  speakerChanged: boolean;
  isPreRevelation: boolean;
  isChapterBoundary: boolean;
  isEndingBoundary: boolean;
  isPostImportantEvent: boolean;
  basePauseBeforeMs: number;
  basePauseAfterMs: number;
  baseSentenceSilenceSec: number;
  pauseIntensity?: number; // 0.5 to 1.8
}): ContextualPausePlan {
  const scale = Math.max(0.45, Math.min(1.8, params.pauseIntensity ?? 1.0));
  const trimmed = params.text.trim();

  let before = params.basePauseBeforeMs;
  let after = params.basePauseAfterMs;
  let sentenceSil = params.baseSentenceSilenceSec;
  const reasons: string[] = [];

  // Clause density adjusts internal sentence_silence subtly
  const clausePunctuationCount = (trimmed.match(/[,;:]/g) || []).length;
  const sentencePunctuationCount = (trimmed.match(/[.!?]+/g) || []).length;
  const hasEllipsis = /\.{3}|…/.test(trimmed);

  if (clausePunctuationCount >= 3 && sentencePunctuationCount <= 2) {
    sentenceSil += 0.03;
    reasons.push('orações longas');
  }

  if (hasEllipsis) {
    before += 70;
    after += 110;
    sentenceSil += 0.05;
    reasons.push('hesitação/reticências');
  }

  // Dialogue dynamics
  if (params.isDialogue) {
    if (params.speakerChanged) {
      before += 90;
      reasons.push('troca de interlocutor');
    }
    if (params.dialogueTurnType === 'question') {
      after += 130;
      reasons.push('pausa pós-pergunta');
    } else if (params.dialogueTurnType === 'interruption') {
      before = Math.min(before, 60);
      after += 85;
      reasons.push('corte de interrupção');
    } else if (params.dialogueTurnType === 'hesitation') {
      before += 110;
      sentenceSil += 0.06;
      reasons.push('hesitação de fala');
    } else if (params.dialogueTurnType === 'confrontation') {
      before = Math.max(80, before - 30);
      after += 60;
      reasons.push('diálogo tenso');
    }
  }

  // Scene & structural boundaries
  if (params.isChapterBoundary) {
    before += 220;
    after += 180;
    reasons.push('início de capítulo/cena');
  }
  if (params.isPreRevelation || params.narrativePhase === 'revelacao') {
    before += 160;
    after += 160;
    sentenceSil += 0.06;
    reasons.push('antes de revelação');
  }
  if (params.isPostImportantEvent || params.narrativePhase === 'consequencia' || params.narrativePhase === 'climax') {
    after += 150;
    reasons.push('após evento importante');
  }
  if (params.isEndingBoundary || params.narrativePhase === 'desfecho') {
    after += 240;
    reasons.push('fechamento narrativo');
  }

  // Action & chase keep crisp flow with tight breathing
  if (params.narrativePhase === 'acao' || params.narrativePhase === 'perseguicao') {
    before = Math.min(before, 110);
    after = Math.min(after, 130);
    sentenceSil = Math.min(sentenceSil, 0.22);
    reasons.push('ritmo contínuo de ação');
  }

  // Apply user pauseIntensity & soft breathing cap so audio stays natural
  before = Math.round(Math.max(0, Math.min(950, before * scale)));
  after = Math.round(Math.max(0, Math.min(1150, after * scale)));
  sentenceSil = Number(Math.max(0.14, Math.min(0.68, sentenceSil * (0.7 + 0.3 * scale))).toFixed(2));

  return {
    pauseBeforeMs: before,
    pauseAfterMs: after,
    sentenceSilenceSec: sentenceSil,
    breathingNote: reasons.length > 0 ? reasons.join(', ') : 'respiração narrativa natural',
  };
}
