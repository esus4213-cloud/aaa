import type {
  EmotionPreset,
  NarrativeBeat,
  NarrativeDirectionSettings,
  NarrationStyleSpec,
  PiperModelProfile,
} from '../types.ts';
import { getEmotionPreset, getNarrationStyle } from './emotionLibrary.ts';
import type { PiperSynthesisParams } from '../tts/engines/types.ts';

export interface PiperMusicalUtterance {
  utteranceIndex: number;
  text: string;
  role: 'narrator' | 'dialogue' | 'attribution' | 'reveal' | 'question' | 'exclamation' | 'hesitation';
  piperParams: PiperSynthesisParams;
  pauseBeforeMs: number;
  pauseAfterMs: number;
  intensity: number;
}

function clamp(v: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, v));
}

function countWords(text: string): number {
  return text.trim().split(/\s+/).filter(Boolean).length;
}

interface RawSubClause {
  text: string;
  role: PiperMusicalUtterance['role'];
}

/**
 * Splits a literary paragraph/beat into musical sub-utterances ONLY at genuine
 * literary boundaries (dialogue turn + attribution tag, distinct sentences)
 * while preserving 100% of words in exact original order.
 */
function splitIntoMusicalClauses(
  beat: NarrativeBeat,
  naturalness: number
): RawSubClause[] {
  const trimmed = beat.text.trim();
  if (!trimmed) return [];

  // Keep simple paragraphs unified when naturalness is very low or text is short
  if (naturalness < 0.2 || countWords(trimmed) <= 7) {
    return [{ text: trimmed, role: detectSingleRole(trimmed, beat.isDialogue) }];
  }

  // First split by newlines if merged beats were combined
  const lines = trimmed
    .split(/\n+/)
    .map((l) => l.trim())
    .filter(Boolean);

  const rawClauses: RawSubClause[] = [];

  for (const line of lines) {
    const sentences = splitSentencesSafely(line);

    for (const sentence of sentences) {
      // Pattern 1: Spoken dialogue followed by narrator attribution tag ("— Quem está aí? — perguntou Clara..." or "— Vamos logo, — disse Pedro.")
      const dashAttributionMatch = /^([—–-]\s*[^—–\n]{3,}?(?:[?!.…,]|[^\s]))\s+([—–-]\s*(?:perguntou|respondeu|disse|falou|murmurou|sussurrou|gritou|exclamou|retrucou|cortou|insistiu|implorou|rosnou|alertou|observou|concluiu|balbuciou|gaguejou|segredou|continuou|acrescentou|sorriu|suspirou|gem[eu]?)\b[\s\S]*)$/iu.exec(
        sentence
      );

      if (dashAttributionMatch) {
        const spoken = dashAttributionMatch[1].trim();
        const attr = dashAttributionMatch[2].trim();
        if (countWords(spoken) >= 1 && countWords(attr) >= 2) {
          rawClauses.push({ text: spoken, role: detectSingleRole(spoken, true) });
          rawClauses.push({ text: attr, role: 'attribution' });
          continue;
        }
      }

      // Pattern 2: Quoted dialogue followed by narrator attribution ("\"Quem está aí?\" perguntou Clara.")
      const quoteAttributionMatch = /^([\u201C"«][^\u201D"»]{3,}[?!.…]?[\u201D"»])\s+((?:perguntou|respondeu|disse|falou|murmurou|sussurrou|gritou|exclamou|retrucou|cortou|insistiu|implorou|rosnou|alertou|observou|concluiu|balbuciou|gaguejou|asked|said|replied|whispered)\b[\s\S]*)$/iu.exec(
        sentence
      );

      if (quoteAttributionMatch) {
        const spoken = quoteAttributionMatch[1].trim();
        const attr = quoteAttributionMatch[2].trim();
        if (countWords(spoken) >= 1 && countWords(attr) >= 2) {
          rawClauses.push({ text: spoken, role: detectSingleRole(spoken, true) });
          rawClauses.push({ text: attr, role: 'attribution' });
          continue;
        }
      }

      rawClauses.push({ text: sentence, role: detectSingleRole(sentence, beat.isDialogue) });
    }
  }

  // Merge overly tiny non-dramatic fragments so Piper never receives 1-word snippets unless intended reveal/dialogue
  const merged: RawSubClause[] = [];
  for (const clause of rawClauses) {
    const wc = countWords(clause.text);
    const isExpressiveSingle =
      clause.role === 'question' ||
      clause.role === 'exclamation' ||
      clause.role === 'attribution' ||
      clause.role === 'dialogue' ||
      clause.role === 'reveal';

    const prev = merged[merged.length - 1];
    if (prev && wc <= 2 && !isExpressiveSingle && prev.role !== 'attribution') {
      prev.text = `${prev.text} ${clause.text}`;
    } else if (
      prev &&
      merged.length >= 4 &&
      prev.role === clause.role &&
      countWords(prev.text) + wc <= 42
    ) {
      // Cap fragmentation to <= 4 utterances per beat for smooth flow & fast synthesis
      prev.text = `${prev.text} ${clause.text}`;
    } else {
      merged.push({ ...clause });
    }
  }

  // Final cap at 4 utterances per beat by gently merging adjacent same-speaker tail clauses
  while (merged.length > 4) {
    const tail = merged.pop()!;
    merged[merged.length - 1].text = `${merged[merged.length - 1].text} ${tail.text}`;
  }

  return merged.length > 0 ? merged : [{ text: trimmed, role: beat.isDialogue ? 'dialogue' : 'narrator' }];
}

function detectSingleRole(
  text: string,
  isDialogue: boolean
): PiperMusicalUtterance['role'] {
  const t = text.trim();
  if (/^[—–-]\s*(?:perguntou|respondeu|disse|falou|murmurou|sussurrou|gritou|exclamou|retrucou|cortou|insistiu|implorou|rosnou|alertou|observou|concluiu|balbuciou|gaguejou|segredou|continuou|acrescentou|sorriu|suspirou|gem[eu]?)\b/iu.test(t)) {
    return 'attribution';
  }
  const wc = countWords(t);
  if (t.includes('?')) return 'question';
  if (t.includes('!')) return 'exclamation';
  if (/(\.\.\.|…)$/.test(t) || /\.\.\./.test(t)) return 'hesitation';
  if (isDialogue) return 'dialogue';
  if (wc >= 2 && wc <= 7 && /[.!]$/.test(t)) return 'reveal';
  return 'narrator';
}

function splitSentencesSafely(line: string): string[] {
  // Temporarily protect common abbreviations so Dr. / Sra. / pág. / n.º don't split
  const abbrRe = /\b(Dr|Dra|Sr|Sra|Prof|Profa|Cap|Vol|Pág|Págs|Art|Fig|Obs|Mr|Mrs|Ms|St)\./gi;
  const protectedTokens: string[] = [];
  const safe = line.replace(abbrRe, (match) => {
    const idx = protectedTokens.length;
    protectedTokens.push(match);
    return `__ABBR_${idx}__`;
  });

  const parts = safe
    .split(/(?<=[.!?…])\s+(?=[A-ZÀ-Ý0-9—–"“«-])/u)
    .map((p) => {
      let restored = p.trim();
      for (let i = 0; i < protectedTokens.length; i++) {
        restored = restored.replace(`__ABBR_${i}__`, protectedTokens[i]);
      }
      return restored;
    })
    .filter(Boolean);

  return parts.length > 0 ? parts : [line];
}

export function planPiperMusicalUtterances(params: {
  beat: NarrativeBeat;
  settings: NarrativeDirectionSettings;
  modelProfile: PiperModelProfile | null;
  speakerId?: number;
}): PiperMusicalUtterance[] {
  const { beat, settings, modelProfile, speakerId } = params;
  const isDisabled =
    settings.actingMode === 'off' ||
    settings.userMode === 'simples';

  const [minLen, maxLen] = modelProfile?.recommendedLengthScaleRange ?? [0.88, 1.24];
  const [minNoise, maxNoise] = modelProfile?.recommendedNoiseScaleRange ?? [0.55, 0.78];
  const [minW, maxW] = modelProfile?.recommendedNoiseWRange ?? [0.68, 0.9];
  const [minSil, maxSil] = modelProfile?.recommendedSentenceSilenceRange ?? [0.15, 0.72];

  const baseParams: PiperSynthesisParams = {
    lengthScale: Number(clamp(beat.lengthScale, minLen, maxLen).toFixed(3)),
    noiseScale: Number(clamp(beat.noiseScale, minNoise, maxNoise).toFixed(3)),
    noiseW: Number(clamp(beat.noiseW, minW, maxW).toFixed(3)),
    sentenceSilence: Number(clamp(beat.sentenceSilenceSec, minSil, maxSil).toFixed(2)),
    ...(typeof speakerId === 'number' && speakerId >= 0 ? { speakerId } : {}),
  };

  if (isDisabled) {
    return [
      {
        utteranceIndex: 0,
        text: beat.text,
        role: 'narrator',
        piperParams: baseParams,
        pauseBeforeMs: 0,
        pauseAfterMs: 0,
        intensity: beat.intensity,
      },
    ];
  }

  const naturalness = clamp(settings.naturalness ?? 0.78, 0, 1);
  const pauseIntensity = clamp(settings.pauseIntensity ?? 1.0, 0.45, 1.8);
  const styleSpec: NarrationStyleSpec = getNarrationStyle(settings.narrationStyleId);
  const emotion: EmotionPreset = getEmotionPreset(beat.emotionId);
  const allowPauses = settings.resources.interpretativePauses !== false;
  const allowPacingVar = settings.resources.pacingVariation !== false;

  const clauses = splitIntoMusicalClauses(beat, naturalness);
  if (clauses.length === 1) {
    // Still apply role-calibrated subtle prosody nuance on single-clause beats
    const c = clauses[0];
    const wc = countWords(c.text);
    let lenDelta = 0;
    let noiseDelta = 0;
    let wDelta = 0;

    if (allowPacingVar) {
      if (c.role === 'question') {
        lenDelta -= 0.02 * naturalness;
        noiseDelta += 0.035 * naturalness;
        wDelta += 0.03 * naturalness;
      } else if (c.role === 'exclamation') {
        lenDelta -= 0.03 * naturalness;
        noiseDelta += 0.04 * naturalness;
        wDelta += 0.035 * naturalness;
      } else if (c.role === 'hesitation') {
        lenDelta += 0.04 * naturalness;
        noiseDelta += 0.015 * naturalness;
        wDelta += 0.025 * naturalness;
      } else if (c.role === 'reveal') {
        lenDelta += 0.035 * naturalness;
        noiseDelta += 0.02 * naturalness;
      } else if (wc >= 24) {
        // Long descriptive literary prose flows better slightly measured
        lenDelta += 0.02 * naturalness;
      }
    }

    return [
      {
        utteranceIndex: 0,
        text: c.text,
        role: c.role,
        piperParams: {
          ...baseParams,
          lengthScale: Number(clamp(baseParams.lengthScale! + lenDelta, minLen, maxLen).toFixed(3)),
          noiseScale: Number(clamp(baseParams.noiseScale! + noiseDelta, minNoise, maxNoise).toFixed(3)),
          noiseW: Number(clamp(baseParams.noiseW! + wDelta, minW, maxW).toFixed(3)),
        },
        pauseBeforeMs: allowPauses ? beat.pauseBeforeMs : 0,
        pauseAfterMs: allowPauses ? beat.pauseAfterMs : 0,
        intensity: beat.intensity,
      },
    ];
  }

  // Multi-clause musical phrasing: modulate cadence, expressiveness & clean internal pauses
  const utterances: PiperMusicalUtterance[] = [];
  let prevLen = baseParams.lengthScale!;

  for (let i = 0; i < clauses.length; i++) {
    const c = clauses[i];
    const isFirst = i === 0;
    const isLast = i === clauses.length - 1;
    const wc = countWords(c.text);

    let lenDelta = 0;
    let noiseDelta = 0;
    let wDelta = 0;
    let silDelta = 0;
    let internalAfterMs = 175;
    let utteranceIntensity = beat.intensity;

    if (c.role === 'dialogue') {
      lenDelta -= 0.025 * naturalness;
      noiseDelta += 0.035 * naturalness;
      wDelta += 0.03 * naturalness;
      internalAfterMs = 150;
      utteranceIntensity = clamp(beat.intensity + 0.06, 0.1, 1.0);
    } else if (c.role === 'question') {
      lenDelta -= 0.025 * naturalness;
      noiseDelta += 0.045 * naturalness;
      wDelta += 0.04 * naturalness;
      internalAfterMs = 185;
      utteranceIntensity = clamp(beat.intensity + 0.08, 0.1, 1.0);
    } else if (c.role === 'exclamation') {
      lenDelta -= 0.04 * naturalness;
      noiseDelta += 0.05 * naturalness;
      wDelta += 0.04 * naturalness;
      internalAfterMs = 170;
      utteranceIntensity = clamp(beat.intensity + 0.12, 0.1, 1.0);
    } else if (c.role === 'attribution') {
      // Clear audible contrast between character line and narrator attribution tag!
      lenDelta += 0.03 * naturalness;
      noiseDelta -= 0.03 * naturalness;
      wDelta -= 0.02 * naturalness;
      internalAfterMs = 210;
      utteranceIntensity = clamp(beat.intensity - 0.08, 0.1, 1.0);
    } else if (c.role === 'hesitation') {
      lenDelta += 0.045 * naturalness;
      noiseDelta += 0.02 * naturalness;
      wDelta += 0.035 * naturalness;
      silDelta += 0.05;
      internalAfterMs = 270;
    } else if (c.role === 'reveal') {
      lenDelta += 0.04 * naturalness;
      noiseDelta += 0.025 * naturalness;
      silDelta += 0.06;
      internalAfterMs = 260;
      utteranceIntensity = clamp(beat.intensity + 0.07, 0.1, 1.0);
    } else if (wc >= 24) {
      lenDelta += 0.02 * naturalness;
      internalAfterMs = 200;
    }

    // Suspense / Terror / Contemplative style expands pre-reveal internal rests gracefully
    const nextClause = clauses[i + 1];
    if (nextClause && (nextClause.role === 'reveal' || emotion.id === 'suspense' || emotion.id === 'horror')) {
      internalAfterMs += 75;
    }

    if (!allowPacingVar) {
      lenDelta *= 0.25;
      noiseDelta *= 0.4;
      wDelta *= 0.4;
    }

    let targetLen = clamp(baseParams.lengthScale! + lenDelta, minLen, maxLen);
    // Gradual smoothness guardrail across consecutive utterances inside the same beat (except attribution switches)
    if (i > 0 && c.role !== 'attribution' && clauses[i - 1].role !== 'attribution') {
      const diff = targetLen - prevLen;
      if (Math.abs(diff) > 0.07) {
        targetLen = prevLen + Math.sign(diff) * 0.07;
      }
    }
    prevLen = targetLen;

    const pauseBeforeMs = isFirst && allowPauses ? beat.pauseBeforeMs : 0;
    const pauseAfterMs = !allowPauses
      ? 0
      : isLast
        ? beat.pauseAfterMs
        : Math.round(clamp(internalAfterMs * styleSpec.pauseScale * pauseIntensity, 90, 480));

    utterances.push({
      utteranceIndex: i,
      text: c.text,
      role: c.role,
      piperParams: {
        ...baseParams,
        lengthScale: Number(targetLen.toFixed(3)),
        noiseScale: Number(clamp(baseParams.noiseScale! + noiseDelta, minNoise, maxNoise).toFixed(3)),
        noiseW: Number(clamp(baseParams.noiseW! + wDelta, minW, maxW).toFixed(3)),
        sentenceSilence: Number(clamp(baseParams.sentenceSilence! + silDelta, minSil, maxSil).toFixed(2)),
      },
      pauseBeforeMs,
      pauseAfterMs,
      intensity: Number(utteranceIntensity.toFixed(2)),
    });
  }

  return utterances;
}
