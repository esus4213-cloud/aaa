import fs from 'node:fs';
import path from 'node:path';
import { buildWavFromPcm16 } from '../audio/audioValidator.ts';
import type { CinematicGenreId } from '../direction/dubbingStudio.ts';

export interface StudioIntroSpec {
  id: CinematicGenreId | 'universal';
  label: string;
  description: string;
  instruments: string;
  durationSec: number;
  bpm: number;
  chords: number[][]; // MIDI note arrays for smooth evolving harmony
  melody: Array<{ timeSec: number; midi: number; durSec: number; amp: number }>;
  timbre: 'piano_strings' | 'harp_pad' | 'orchestral_warm' | 'abyssal_bell' | 'acoustic_warm' | 'sci_fi_glass';
  brightness: number; // 0.2..0.85
  reverbTailSec: number;
  recommendedUnderOpeningDb: number;
}

const SAMPLE_RATE = 44100;
const CHANNELS = 2;

export const STUDIO_INTROS_CATALOG: StudioIntroSpec[] = [
  {
    id: 'universal',
    label: 'Abertura Editorial (Universal)',
    description: 'Piano cinematográfico delicado sobre cordas suaves com resolução serena.',
    instruments: 'Piano de feltro + cordas suaves',
    durationSec: 7.5,
    bpm: 72,
    chords: [
      [48, 55, 64, 67, 74], // Cmaj9
      [45, 52, 60, 64, 71], // Am9
      [41, 48, 57, 60, 64], // Fmaj7
    ],
    melody: [
      { timeSec: 0.4, midi: 76, durSec: 2.2, amp: 0.22 },
      { timeSec: 1.5, midi: 74, durSec: 1.8, amp: 0.17 },
      { timeSec: 2.8, midi: 72, durSec: 2.4, amp: 0.20 },
      { timeSec: 4.5, midi: 71, durSec: 1.8, amp: 0.16 },
      { timeSec: 5.4, midi: 72, durSec: 2.1, amp: 0.18 },
    ],
    timbre: 'piano_strings',
    brightness: 0.42,
    reverbTailSec: 1.6,
    recommendedUnderOpeningDb: -16,
  },
  {
    id: 'fantasia_epica',
    label: 'Prólogo Épico (Fantasia)',
    description: 'Harpa luminosa e cordas crescentes com imponência discreta.',
    instruments: 'Harpa celta + cordas orquestrais',
    durationSec: 8.5,
    bpm: 76,
    chords: [
      [38, 45, 50, 57, 62], // D5/Dm
      [41, 48, 53, 57, 64], // Fmaj7
      [43, 50, 55, 59, 62], // G
      [38, 45, 50, 57, 62], // Dm resolve
    ],
    melody: [
      { timeSec: 0.2, midi: 69, durSec: 1.6, amp: 0.20 },
      { timeSec: 0.9, midi: 74, durSec: 2.0, amp: 0.24 },
      { timeSec: 2.2, midi: 76, durSec: 1.8, amp: 0.22 },
      { timeSec: 3.4, midi: 77, durSec: 2.2, amp: 0.25 },
      { timeSec: 4.8, midi: 76, durSec: 1.7, amp: 0.20 },
      { timeSec: 5.9, midi: 74, durSec: 2.5, amp: 0.23 },
    ],
    timbre: 'orchestral_warm',
    brightness: 0.56,
    reverbTailSec: 1.9,
    recommendedUnderOpeningDb: -15,
  },
  {
    id: 'terror',
    label: 'Sombra Silenciosa (Terror)',
    description: 'Cordas graves tensionadas e notas esparsas de sino abafado.',
    instruments: 'Drones graves + harmônicos sutis',
    durationSec: 8.0,
    bpm: 56,
    chords: [
      [33, 40, 48, 51], // Am(b5) eerie
      [32, 39, 47, 52], // Ab tension
    ],
    melody: [
      { timeSec: 0.8, midi: 64, durSec: 3.2, amp: 0.14 },
      { timeSec: 3.1, midi: 63, durSec: 3.0, amp: 0.16 },
      { timeSec: 5.2, midi: 57, durSec: 2.6, amp: 0.15 },
    ],
    timbre: 'abyssal_bell',
    brightness: 0.28,
    reverbTailSec: 2.2,
    recommendedUnderOpeningDb: -17,
  },
  {
    id: 'horror_cosmico',
    label: 'Limiar do Abismo (Horror Cósmico)',
    description: 'Textura ancestral grave com acordes dissonantes muito suaves e vastidão espacial.',
    instruments: 'Pad abissal + ressonância vítrea',
    durationSec: 8.5,
    bpm: 50,
    chords: [
      [31, 38, 44, 50], // G/Ab eerie
      [29, 36, 42, 48], // F diminished fifth
    ],
    melody: [
      { timeSec: 0.9, midi: 62, durSec: 3.4, amp: 0.13 },
      { timeSec: 3.8, midi: 61, durSec: 3.5, amp: 0.14 },
    ],
    timbre: 'abyssal_bell',
    brightness: 0.24,
    reverbTailSec: 2.4,
    recommendedUnderOpeningDb: -17,
  },
  {
    id: 'romance',
    label: 'Carta ao Entardecer (Romance)',
    description: 'Piano intimista e caloroso com melodia doce e respiro delicado.',
    instruments: 'Piano suave + cordas quentes',
    durationSec: 7.5,
    bpm: 66,
    chords: [
      [41, 48, 53, 57, 64], // Fmaj7
      [38, 45, 50, 53, 60], // Dm7
      [46, 53, 58, 62, 69], // Bbmaj7
    ],
    melody: [
      { timeSec: 0.5, midi: 69, durSec: 2.1, amp: 0.21 },
      { timeSec: 1.9, midi: 72, durSec: 2.0, amp: 0.19 },
      { timeSec: 3.4, midi: 70, durSec: 2.2, amp: 0.20 },
      { timeSec: 5.0, midi: 69, durSec: 2.4, amp: 0.18 },
    ],
    timbre: 'piano_strings',
    brightness: 0.39,
    reverbTailSec: 1.8,
    recommendedUnderOpeningDb: -16,
  },
  {
    id: 'ficcao_cientifica',
    label: 'Horizonte Orbital (Ficção Científica)',
    description: 'Textura vítrea serena e pulso harmônico futurista discreto.',
    instruments: 'Pad atmosférico + timbres cristalinos',
    durationSec: 7.5,
    bpm: 74,
    chords: [
      [40, 47, 54, 59, 66], // Esus2/Em9
      [48, 55, 59, 64, 67], // Cmaj7
    ],
    melody: [
      { timeSec: 0.3, midi: 71, durSec: 2.0, amp: 0.17 },
      { timeSec: 1.6, midi: 74, durSec: 2.1, amp: 0.18 },
      { timeSec: 3.0, midi: 78, durSec: 2.3, amp: 0.16 },
      { timeSec: 4.8, midi: 74, durSec: 2.4, amp: 0.15 },
    ],
    timbre: 'sci_fi_glass',
    brightness: 0.58,
    reverbTailSec: 2.0,
    recommendedUnderOpeningDb: -17,
  },
  {
    id: 'suspense',
    label: 'Pista Oculta (Suspense)',
    description: 'Tensão sutil e notas espaçadas em tonalidade menor investigativa.',
    instruments: 'Cordas baixas + notas pontuais de piano',
    durationSec: 7.5,
    bpm: 68,
    chords: [
      [45, 52, 57, 60, 66], // Am6
      [44, 51, 56, 59, 64], // Ab/E tension
    ],
    melody: [
      { timeSec: 0.5, midi: 69, durSec: 1.6, amp: 0.18 },
      { timeSec: 1.9, midi: 68, durSec: 1.8, amp: 0.16 },
      { timeSec: 3.5, midi: 69, durSec: 1.9, amp: 0.17 },
      { timeSec: 5.1, midi: 64, durSec: 2.2, amp: 0.15 },
    ],
    timbre: 'piano_strings',
    brightness: 0.36,
    reverbTailSec: 1.7,
    recommendedUnderOpeningDb: -17,
  },
  {
    id: 'drama',
    label: 'Ecos da Memória (Drama)',
    description: 'Harmonia comovente em piano acústico e cordas sustentadas.',
    instruments: 'Piano acústico + violoncelo suave',
    durationSec: 7.5,
    bpm: 64,
    chords: [
      [45, 52, 57, 60, 64], // Am
      [41, 48, 53, 57, 60], // F
      [43, 50, 55, 59, 62], // G
    ],
    melody: [
      { timeSec: 0.4, midi: 72, durSec: 2.2, amp: 0.21 },
      { timeSec: 2.1, midi: 69, durSec: 2.0, amp: 0.19 },
      { timeSec: 3.8, midi: 71, durSec: 2.0, amp: 0.20 },
      { timeSec: 5.2, midi: 69, durSec: 2.2, amp: 0.18 },
    ],
    timbre: 'piano_strings',
    brightness: 0.38,
    reverbTailSec: 1.7,
    recommendedUnderOpeningDb: -16,
  },
  {
    id: 'aventura',
    label: 'Estrada Aberta (Aventura)',
    description: 'Motivo acústico luminoso e sensação imediata de partida.',
    instruments: 'Harpa/acústico + cordas leves',
    durationSec: 7.0,
    bpm: 92,
    chords: [
      [43, 50, 55, 59, 62], // G
      [48, 55, 60, 64, 67], // C
      [45, 52, 57, 60, 64], // Am
    ],
    melody: [
      { timeSec: 0.2, midi: 67, durSec: 1.1, amp: 0.20 },
      { timeSec: 0.9, midi: 71, durSec: 1.1, amp: 0.21 },
      { timeSec: 1.6, midi: 74, durSec: 1.6, amp: 0.23 },
      { timeSec: 3.0, midi: 76, durSec: 1.8, amp: 0.22 },
      { timeSec: 4.5, midi: 74, durSec: 2.2, amp: 0.20 },
    ],
    timbre: 'acoustic_warm',
    brightness: 0.54,
    reverbTailSec: 1.4,
    recommendedUnderOpeningDb: -16,
  },
  {
    id: 'acao',
    label: 'Pulso de Partida (Ação)',
    description: 'Abertura concisa com cordas firmes e resolução limpa para dar entrada à voz.',
    instruments: 'Cordas rítmicas + baixo sutil',
    durationSec: 6.5,
    bpm: 108,
    chords: [
      [38, 45, 50, 57], // D5
      [46, 53, 58, 62], // Bb
      [45, 52, 57, 64], // A5
    ],
    melody: [
      { timeSec: 0.2, midi: 62, durSec: 0.9, amp: 0.22 },
      { timeSec: 1.0, midi: 69, durSec: 1.1, amp: 0.24 },
      { timeSec: 2.1, midi: 70, durSec: 1.3, amp: 0.23 },
      { timeSec: 3.4, midi: 69, durSec: 2.1, amp: 0.22 },
    ],
    timbre: 'orchestral_warm',
    brightness: 0.55,
    reverbTailSec: 1.3,
    recommendedUnderOpeningDb: -15,
  },
  {
    id: 'historico_documental',
    label: 'Crônica do Tempo (Histórico)',
    description: 'Acordes nobres e equilibrados que evocam memória editorial.',
    instruments: 'Piano suave + cordas discretas',
    durationSec: 7.5,
    bpm: 70,
    chords: [
      [43, 50, 55, 59, 62], // G
      [40, 47, 52, 55, 59], // Em
      [48, 55, 60, 64, 67], // C
    ],
    melody: [
      { timeSec: 0.4, midi: 71, durSec: 2.0, amp: 0.20 },
      { timeSec: 2.0, midi: 67, durSec: 2.0, amp: 0.18 },
      { timeSec: 3.6, midi: 69, durSec: 2.0, amp: 0.19 },
      { timeSec: 5.1, midi: 67, durSec: 2.2, amp: 0.18 },
    ],
    timbre: 'harp_pad',
    brightness: 0.45,
    reverbTailSec: 1.6,
    recommendedUnderOpeningDb: -16,
  },
  {
    id: 'contemplativo',
    label: 'Silêncio Luminoso (Contemplativo)',
    description: 'Harpa aérea e textura calma pensada para obras filosóficas e poéticas.',
    instruments: 'Harpa + pad suave',
    durationSec: 8.0,
    bpm: 60,
    chords: [
      [48, 55, 60, 64, 71], // Cmaj7
      [41, 48, 53, 60, 64], // Fmaj7
    ],
    melody: [
      { timeSec: 0.7, midi: 74, durSec: 2.5, amp: 0.18 },
      { timeSec: 3.0, midi: 72, durSec: 2.5, amp: 0.17 },
      { timeSec: 5.2, midi: 67, durSec: 2.6, amp: 0.16 },
    ],
    timbre: 'harp_pad',
    brightness: 0.44,
    reverbTailSec: 2.0,
    recommendedUnderOpeningDb: -17,
  },
];

function midiToHz(midi: number): number {
  return 440 * Math.pow(2, (midi - 69) / 12);
}

export function getIntrosDir(): string {
  const dir = path.resolve(process.cwd(), 'data', 'soundtracks', 'intros');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

export function resolveStudioIntro(genreId?: string | null): StudioIntroSpec {
  const norm = String(genreId || 'universal').trim().toLowerCase();
  return (
    STUDIO_INTROS_CATALOG.find((s) => s.id === norm) ??
    STUDIO_INTROS_CATALOG.find((s) => s.id === 'universal')!
  );
}

function renderIntroPcmStereo(spec: StudioIntroSpec): Buffer {
  const totalSamples = Math.floor(spec.durationSec * SAMPLE_RATE);
  const left = new Float32Array(totalSamples);
  const right = new Float32Array(totalSamples);

  const chordDurSec = spec.durationSec / Math.max(1, spec.chords.length);
  const fadeInSec = 0.55;
  const fadeOutSec = Math.min(2.2, spec.durationSec * 0.3);

  // 1. Warm evolving pad/string chords
  for (let cIdx = 0; cIdx < spec.chords.length; cIdx++) {
    const chord = spec.chords[cIdx];
    const startSec = cIdx * chordDurSec;
    const endSec = startSec + chordDurSec + 0.9; // gentle harmonic overlap
    const startSample = Math.max(0, Math.floor(startSec * SAMPLE_RATE));
    const endSample = Math.min(totalSamples, Math.floor(endSec * SAMPLE_RATE));
    const span = Math.max(1, endSample - startSample);
    const noteGain = 0.085 / Math.max(1, chord.length * 0.55);

    for (let nIdx = 0; nIdx < chord.length; nIdx++) {
      const freq = midiToHz(chord[nIdx]);
      const detuneL = 1 - 0.0018 * ((nIdx % 3) + 1);
      const detuneR = 1 + 0.0018 * ((nIdx % 3) + 1);
      const h2Amp = spec.brightness * 0.28;
      const pan = chord.length > 1 ? -0.45 + (nIdx / (chord.length - 1)) * 0.9 : 0;
      const panL = Math.cos(((pan + 1) * Math.PI) / 4);
      const panR = Math.sin(((pan + 1) * Math.PI) / 4);

      for (let i = 0; i < span; i++) {
        const t = i / SAMPLE_RATE;
        const p = i / span;
        // Soft bowed envelope
        const env =
          p < 0.22
            ? 0.5 * (1 - Math.cos((Math.PI * p) / 0.22))
            : p > 0.72
              ? 0.5 * (1 + Math.cos((Math.PI * (p - 0.72)) / 0.28))
              : 1;
        const vibrato = 1 + Math.sin(2 * Math.PI * 4.2 * t + nIdx) * 0.0012;
        const sL =
          Math.sin(2 * Math.PI * freq * detuneL * vibrato * t) +
          h2Amp * Math.sin(2 * Math.PI * freq * 2 * detuneL * t);
        const sR =
          Math.sin(2 * Math.PI * freq * detuneR * vibrato * t) +
          h2Amp * Math.sin(2 * Math.PI * freq * 2 * detuneR * t);
        left[startSample + i] += sL * env * noteGain * panL;
        right[startSample + i] += sR * env * noteGain * panR;
      }
    }
  }

  // 2. Melodic voice (felt piano / harp / bell / crystalline glass)
  for (let mIdx = 0; mIdx < spec.melody.length; mIdx++) {
    const note = spec.melody[mIdx];
    const freq = midiToHz(note.midi);
    const startSample = Math.max(0, Math.floor(note.timeSec * SAMPLE_RATE));
    const endSample = Math.min(
      totalSamples,
      Math.floor((note.timeSec + note.durSec + spec.reverbTailSec * 0.5) * SAMPLE_RATE)
    );
    const pan = mIdx % 2 === 0 ? -0.18 : 0.18;
    const panL = Math.cos(((pan + 1) * Math.PI) / 4);
    const panR = Math.sin(((pan + 1) * Math.PI) / 4);

    for (let i = startSample; i < endSample; i++) {
      const t = (i - startSample) / SAMPLE_RATE;
      const attack = Math.min(1, t / (spec.timbre === 'abyssal_bell' ? 0.08 : 0.018));
      const decayRate =
        spec.timbre === 'abyssal_bell'
          ? 0.65
          : spec.timbre === 'sci_fi_glass'
            ? 0.9
            : spec.timbre === 'harp_pad'
              ? 1.45
              : 1.25;
      const env = attack * Math.exp(-decayRate * t);
      const h2 =
        spec.timbre === 'abyssal_bell'
          ? Math.sin(2 * Math.PI * freq * 2.41 * t) * 0.22 * Math.exp(-1.5 * t)
          : spec.timbre === 'sci_fi_glass'
            ? Math.sin(2 * Math.PI * freq * 3.0 * t) * 0.18 * Math.exp(-2.1 * t)
            : Math.sin(2 * Math.PI * freq * 2.0 * t) * 0.24 * Math.exp(-2.2 * t);
      const h3 = Math.sin(2 * Math.PI * freq * 3.0 * t) * 0.07 * Math.exp(-3.4 * t);
      const sig = (Math.sin(2 * Math.PI * freq * t) + h2 + h3) * env * note.amp;
      left[i] += sig * panL;
      right[i] += sig * panR;
    }
  }

  // 3. Gentle studio stereo feedback delay (clean natural tail, zero mud)
  const delayL = Math.floor(0.29 * SAMPLE_RATE);
  const delayR = Math.floor(0.37 * SAMPLE_RATE);
  for (let i = 0; i < totalSamples; i++) {
    if (i >= delayL) left[i] += right[i - delayL] * 0.19;
    if (i >= delayR) right[i] += left[i - delayR] * 0.17;
  }

  // 4. Master fade-in/out + soft saturation ceiling so intro is always warm & click-free
  const fadeInSamples = Math.floor(fadeInSec * SAMPLE_RATE);
  const fadeOutSamples = Math.floor(fadeOutSec * SAMPLE_RATE);
  const pcm = Buffer.allocUnsafe(totalSamples * CHANNELS * 2);

  for (let i = 0; i < totalSamples; i++) {
    let env = 1;
    if (i < fadeInSamples) {
      env *= 0.5 * (1 - Math.cos((Math.PI * i) / fadeInSamples));
    }
    if (i >= totalSamples - fadeOutSamples) {
      const rem = totalSamples - 1 - i;
      env *= 0.5 * (1 - Math.cos((Math.PI * Math.max(0, rem)) / fadeOutSamples));
    }
    const l = Math.tanh(left[i] * env * 1.15) * 0.72;
    const r = Math.tanh(right[i] * env * 1.15) * 0.72;
    pcm.writeInt16LE(Math.max(-32767, Math.min(32767, Math.round(l * 32767))), i * 4);
    pcm.writeInt16LE(Math.max(-32767, Math.min(32767, Math.round(r * 32767))), i * 4 + 2);
  }

  return buildWavFromPcm16(pcm, SAMPLE_RATE, CHANNELS, 16);
}

/**
 * Generates (or reuses cached) original copyright-free studio musical intro WAV for a genre.
 */
export function ensureStudioIntroWav(genreId?: string | null): {
  spec: StudioIntroSpec;
  wavPath: string;
  sizeBytes: number;
} {
  const spec = resolveStudioIntro(genreId);
  const wavPath = path.join(getIntrosDir(), `intro_${spec.id}.wav`);
  if (fs.existsSync(wavPath) && fs.statSync(wavPath).size > 4096) {
    return { spec, wavPath, sizeBytes: fs.statSync(wavPath).size };
  }
  const wavBuf = renderIntroPcmStereo(spec);
  const tmpPath = `${wavPath}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmpPath, wavBuf);
  fs.renameSync(tmpPath, wavPath);
  return { spec, wavPath, sizeBytes: wavBuf.length };
}
