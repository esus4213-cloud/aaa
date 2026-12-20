import fs from 'node:fs';
import { buildWavFromPcm16 } from '../audio/audioValidator.ts';
import type { SoundtrackTrackSpec } from '../types.ts';
import {
  DRUIDIC_REFERENCE_URL,
  getCustomTrackImportStatus,
  getSoundtrackTrack,
  getTrackWavPath,
  SOUNDTRACK_TRACKS,
} from './library.ts';

const SAMPLE_RATE = 44100;
const CHANNELS = 2;
const OVERLAP_SEC = 4.0;

// Convert MIDI note number to frequency in Hz
function midiToHz(midi: number): number {
  return 440 * Math.pow(2, (midi - 69) / 12);
}

interface PresetComposition {
  chords: number[][]; // 4 or 8 chords across the loop
  melody: Array<{ beat: number; midi: number; dur: number; amp: number }>;
  bassNotes: number[];
  padVoice: 'strings' | 'warm_organ' | 'celestial' | 'abyssal';
  pluckVoice: 'felt_piano' | 'harp' | 'celesta' | 'lute' | 'bell' | 'pizzicato' | 'glass';
  brightness: number; // 0.2 - 0.85
  reverbMix: number; // 0.15 - 0.45
  shimmerHz?: number;
  bassSwellDepth?: number;
}

const PRESETS: Record<string, PresetComposition> = {
  universal_horizonte_sereno: {
    // Cmaj9 -> Am9 -> Fmaj9 -> G6
    chords: [
      [48, 55, 60, 64, 67, 74],
      [45, 52, 57, 60, 64, 71],
      [41, 48, 53, 57, 60, 67],
      [43, 50, 55, 59, 64, 67],
    ],
    bassNotes: [36, 33, 29, 31],
    melody: [
      { beat: 0, midi: 72, dur: 2.2, amp: 0.24 },
      { beat: 2.5, midi: 74, dur: 1.8, amp: 0.20 },
      { beat: 4, midi: 76, dur: 2.4, amp: 0.23 },
      { beat: 6.5, midi: 72, dur: 1.6, amp: 0.18 },
      { beat: 8, midi: 71, dur: 2.2, amp: 0.22 },
      { beat: 10.5, midi: 69, dur: 1.8, amp: 0.19 },
      { beat: 12, midi: 67, dur: 2.6, amp: 0.23 },
      { beat: 15, midi: 72, dur: 1.5, amp: 0.17 },
      { beat: 16, midi: 69, dur: 2.4, amp: 0.22 },
      { beat: 19, midi: 72, dur: 1.8, amp: 0.19 },
      { beat: 20, midi: 71, dur: 2.6, amp: 0.22 },
      { beat: 23, midi: 67, dur: 1.6, amp: 0.18 },
    ],
    padVoice: 'strings',
    pluckVoice: 'felt_piano',
    brightness: 0.42,
    reverbMix: 0.28,
  },
  universal_pagina_aberta: {
    // Fmaj9 -> Dm9 -> Bbmaj7 -> C6
    chords: [
      [41, 48, 53, 57, 60, 67],
      [38, 45, 50, 53, 57, 64],
      [46, 53, 58, 62, 65, 69],
      [48, 55, 60, 64, 67, 69],
    ],
    bassNotes: [29, 38, 34, 36],
    melody: [
      { beat: 0, midi: 69, dur: 2.4, amp: 0.23 },
      { beat: 3, midi: 72, dur: 1.8, amp: 0.19 },
      { beat: 6, midi: 69, dur: 2.2, amp: 0.21 },
      { beat: 9, midi: 65, dur: 2.0, amp: 0.18 },
      { beat: 12, midi: 67, dur: 2.5, amp: 0.22 },
      { beat: 15, midi: 70, dur: 1.8, amp: 0.19 },
      { beat: 18, midi: 67, dur: 2.4, amp: 0.21 },
      { beat: 21, midi: 64, dur: 2.2, amp: 0.18 },
    ],
    padVoice: 'strings',
    pluckVoice: 'felt_piano',
    brightness: 0.38,
    reverbMix: 0.26,
  },
  fantasia_bosque_antigo: {
    // D Dorian: Dm9 -> Cmaj7 -> G6/B -> Asus4->Am
    chords: [
      [50, 57, 62, 65, 69, 76],
      [48, 55, 60, 64, 67, 71],
      [47, 55, 59, 62, 67, 74],
      [45, 52, 57, 60, 64, 72],
    ],
    bassNotes: [38, 36, 35, 33],
    melody: [
      { beat: 0, midi: 74, dur: 1.8, amp: 0.25 },
      { beat: 1.5, midi: 76, dur: 1.4, amp: 0.2 },
      { beat: 3, midi: 77, dur: 1.6, amp: 0.22 },
      { beat: 4.5, midi: 74, dur: 1.8, amp: 0.2 },
      { beat: 7, midi: 72, dur: 1.8, amp: 0.24 },
      { beat: 8.5, midi: 76, dur: 1.5, amp: 0.19 },
      { beat: 10.5, midi: 79, dur: 1.8, amp: 0.22 },
      { beat: 14, midi: 74, dur: 2.0, amp: 0.23 },
      { beat: 16, midi: 71, dur: 1.6, amp: 0.2 },
      { beat: 18.5, midi: 74, dur: 1.8, amp: 0.21 },
      { beat: 21, midi: 72, dur: 1.9, amp: 0.22 },
      { beat: 23.5, midi: 69, dur: 1.7, amp: 0.19 },
    ],
    padVoice: 'celestial',
    pluckVoice: 'harp',
    brightness: 0.56,
    reverbMix: 0.34,
    shimmerHz: 880,
  },
  fantasia_lago_estrelas: {
    chords: [
      [40, 47, 52, 55, 59, 66],
      [48, 55, 60, 64, 67, 74],
      [45, 52, 57, 60, 64, 71],
      [47, 54, 59, 62, 66, 71],
    ],
    bassNotes: [28, 36, 33, 35],
    melody: [
      { beat: 0, midi: 76, dur: 2.4, amp: 0.22 },
      { beat: 3, midi: 74, dur: 1.9, amp: 0.19 },
      { beat: 6, midi: 71, dur: 2.4, amp: 0.21 },
      { beat: 9, midi: 76, dur: 1.7, amp: 0.18 },
      { beat: 12, midi: 72, dur: 2.5, amp: 0.22 },
      { beat: 15, midi: 74, dur: 1.9, amp: 0.18 },
      { beat: 18, midi: 71, dur: 2.4, amp: 0.21 },
      { beat: 21, midi: 67, dur: 2.2, amp: 0.19 },
    ],
    padVoice: 'celestial',
    pluckVoice: 'celesta',
    brightness: 0.52,
    reverbMix: 0.36,
  },
  fantasia_epica_coroa_ferro: {
    // Heroic Am -> F -> C -> G
    chords: [
      [45, 52, 57, 60, 64, 69],
      [41, 48, 53, 57, 60, 65],
      [48, 55, 60, 64, 67, 72],
      [43, 50, 55, 59, 62, 67],
    ],
    bassNotes: [33, 29, 36, 31],
    melody: [
      { beat: 0, midi: 69, dur: 2.2, amp: 0.22 },
      { beat: 2, midi: 72, dur: 1.6, amp: 0.21 },
      { beat: 4, midi: 76, dur: 2.5, amp: 0.25 },
      { beat: 8, midi: 74, dur: 2.2, amp: 0.22 },
      { beat: 10, midi: 72, dur: 1.8, amp: 0.2 },
      { beat: 12, midi: 77, dur: 2.6, amp: 0.24 },
      { beat: 16, midi: 76, dur: 2.2, amp: 0.23 },
      { beat: 19, midi: 74, dur: 1.8, amp: 0.2 },
      { beat: 22, midi: 71, dur: 2.2, amp: 0.22 },
      { beat: 26, midi: 72, dur: 2.4, amp: 0.23 },
      { beat: 29, midi: 67, dur: 2.2, amp: 0.2 },
    ],
    padVoice: 'strings',
    pluckVoice: 'harp',
    brightness: 0.58,
    reverbMix: 0.33,
    bassSwellDepth: 0.35,
  },
  fantasia_epica_citadela_dourada: {
    // Dm -> Bb -> Gm -> A7sus4
    chords: [
      [38, 45, 50, 53, 57, 62],
      [46, 53, 58, 62, 65, 70],
      [43, 50, 55, 58, 62, 67],
      [45, 52, 57, 62, 64, 69],
    ],
    bassNotes: [38, 34, 31, 33],
    melody: [
      { beat: 0, midi: 74, dur: 2.5, amp: 0.22 },
      { beat: 3.5, midi: 77, dur: 2.0, amp: 0.23 },
      { beat: 7.5, midi: 74, dur: 2.2, amp: 0.21 },
      { beat: 11, midi: 70, dur: 2.4, amp: 0.22 },
      { beat: 15, midi: 74, dur: 2.2, amp: 0.23 },
      { beat: 18.5, midi: 76, dur: 2.0, amp: 0.22 },
      { beat: 22.5, midi: 72, dur: 2.4, amp: 0.21 },
      { beat: 26, midi: 69, dur: 2.5, amp: 0.2 },
    ],
    padVoice: 'strings',
    pluckVoice: 'felt_piano',
    brightness: 0.55,
    reverbMix: 0.34,
    bassSwellDepth: 0.32,
  },
  aventura_horizontes_abertos: {
    // G -> D/F# -> Em7 -> Cadd9
    chords: [
      [43, 50, 55, 59, 62, 67],
      [42, 50, 54, 57, 62, 66],
      [40, 47, 52, 55, 59, 64],
      [48, 55, 60, 62, 67, 72],
    ],
    bassNotes: [31, 30, 28, 36],
    melody: [
      { beat: 0, midi: 74, dur: 1.4, amp: 0.26 },
      { beat: 1.5, midi: 76, dur: 1.2, amp: 0.22 },
      { beat: 3, midi: 79, dur: 1.6, amp: 0.25 },
      { beat: 5, midi: 74, dur: 1.4, amp: 0.2 },
      { beat: 7, midi: 71, dur: 1.5, amp: 0.23 },
      { beat: 9, midi: 74, dur: 1.6, amp: 0.24 },
      { beat: 11, midi: 78, dur: 1.5, amp: 0.22 },
      { beat: 13.5, midi: 76, dur: 1.4, amp: 0.21 },
      { beat: 16, midi: 71, dur: 1.6, amp: 0.23 },
      { beat: 18, midi: 74, dur: 1.5, amp: 0.22 },
      { beat: 20, midi: 76, dur: 1.6, amp: 0.24 },
      { beat: 22.5, midi: 74, dur: 1.4, amp: 0.21 },
      { beat: 25, midi: 72, dur: 1.8, amp: 0.23 },
      { beat: 28, midi: 74, dur: 1.6, amp: 0.22 },
      { beat: 31, midi: 76, dur: 1.8, amp: 0.24 },
      { beat: 33.5, midi: 74, dur: 1.5, amp: 0.2 },
    ],
    padVoice: 'strings',
    pluckVoice: 'lute',
    brightness: 0.62,
    reverbMix: 0.25,
  },
  aventura_estrada_norte: {
    // D -> A -> Bm -> G
    chords: [
      [38, 45, 50, 54, 57, 62],
      [45, 52, 57, 61, 64, 69],
      [47, 54, 59, 62, 66, 71],
      [43, 50, 55, 59, 62, 67],
    ],
    bassNotes: [38, 33, 35, 31],
    melody: [
      { beat: 0, midi: 74, dur: 1.5, amp: 0.25 },
      { beat: 2, midi: 76, dur: 1.4, amp: 0.22 },
      { beat: 4.5, midi: 78, dur: 1.6, amp: 0.24 },
      { beat: 7, midi: 74, dur: 1.5, amp: 0.2 },
      { beat: 9.5, midi: 73, dur: 1.6, amp: 0.23 },
      { beat: 12, midi: 76, dur: 1.5, amp: 0.22 },
      { beat: 15, midi: 74, dur: 1.7, amp: 0.24 },
      { beat: 18, midi: 71, dur: 1.6, amp: 0.22 },
      { beat: 21, midi: 74, dur: 1.5, amp: 0.22 },
      { beat: 24, midi: 78, dur: 1.8, amp: 0.24 },
      { beat: 27.5, midi: 76, dur: 1.6, amp: 0.21 },
      { beat: 30.5, midi: 74, dur: 1.8, amp: 0.22 },
    ],
    padVoice: 'strings',
    pluckVoice: 'lute',
    brightness: 0.58,
    reverbMix: 0.26,
  },
  romance_cartas_tarde: {
    // Ebmaj7 -> Cm9 -> Abmaj7 -> Bb6
    chords: [
      [39, 46, 51, 55, 58, 62],
      [48, 55, 60, 62, 67, 70],
      [44, 51, 56, 60, 63, 67],
      [46, 53, 58, 62, 65, 67],
    ],
    bassNotes: [27, 36, 32, 34],
    melody: [
      { beat: 0, midi: 70, dur: 2.5, amp: 0.25 },
      { beat: 3, midi: 72, dur: 2.0, amp: 0.22 },
      { beat: 6, midi: 75, dur: 2.5, amp: 0.24 },
      { beat: 9, midi: 74, dur: 2.0, amp: 0.2 },
      { beat: 12, midi: 72, dur: 2.6, amp: 0.23 },
      { beat: 15.5, midi: 70, dur: 2.0, amp: 0.2 },
      { beat: 18.5, midi: 68, dur: 2.5, amp: 0.22 },
      { beat: 21.5, midi: 67, dur: 2.3, amp: 0.2 },
    ],
    padVoice: 'strings',
    pluckVoice: 'felt_piano',
    brightness: 0.40,
    reverbMix: 0.30,
  },
  romance_valsa_chuva: {
    // A -> F#m -> D -> E6
    chords: [
      [45, 52, 57, 61, 64, 69],
      [42, 49, 54, 57, 61, 64],
      [38, 45, 50, 54, 57, 64],
      [40, 47, 52, 56, 59, 64],
    ],
    bassNotes: [33, 30, 38, 28],
    melody: [
      { beat: 0, midi: 73, dur: 2.2, amp: 0.24 },
      { beat: 3, midi: 76, dur: 1.8, amp: 0.22 },
      { beat: 6, midi: 74, dur: 2.2, amp: 0.21 },
      { beat: 9, midi: 73, dur: 2.0, amp: 0.21 },
      { beat: 12, midi: 71, dur: 2.2, amp: 0.22 },
      { beat: 15, midi: 69, dur: 2.0, amp: 0.2 },
      { beat: 18, midi: 71, dur: 2.4, amp: 0.22 },
      { beat: 22, midi: 68, dur: 2.2, amp: 0.19 },
    ],
    padVoice: 'strings',
    pluckVoice: 'harp',
    brightness: 0.44,
    reverbMix: 0.32,
  },
  drama_ecos_outono: {
    // Cm -> Abmaj7 -> Fm7 -> Gsus4
    chords: [
      [48, 55, 60, 63, 67, 70],
      [44, 51, 56, 60, 63, 67],
      [41, 48, 53, 56, 60, 63],
      [43, 50, 55, 60, 62, 67],
    ],
    bassNotes: [36, 32, 29, 31],
    melody: [
      { beat: 0, midi: 72, dur: 2.6, amp: 0.24 },
      { beat: 3.5, midi: 70, dur: 2.0, amp: 0.2 },
      { beat: 6.5, midi: 67, dur: 2.6, amp: 0.23 },
      { beat: 10.5, midi: 68, dur: 2.2, amp: 0.21 },
      { beat: 14, midi: 67, dur: 2.6, amp: 0.22 },
      { beat: 18, midi: 65, dur: 2.2, amp: 0.2 },
      { beat: 20.5, midi: 62, dur: 2.6, amp: 0.21 },
    ],
    padVoice: 'strings',
    pluckVoice: 'felt_piano',
    brightness: 0.36,
    reverbMix: 0.32,
  },
  drama_cinzas_tempo: {
    // Gm -> Eb -> Cm -> D7sus4
    chords: [
      [43, 50, 55, 58, 62, 67],
      [39, 46, 51, 55, 58, 63],
      [48, 55, 60, 63, 67, 70],
      [38, 45, 50, 55, 57, 62],
    ],
    bassNotes: [31, 27, 36, 38],
    melody: [
      { beat: 0, midi: 70, dur: 2.6, amp: 0.23 },
      { beat: 4, midi: 67, dur: 2.2, amp: 0.21 },
      { beat: 8, midi: 63, dur: 2.5, amp: 0.22 },
      { beat: 12, midi: 67, dur: 2.4, amp: 0.21 },
      { beat: 16, midi: 69, dur: 2.6, amp: 0.22 },
      { beat: 20, midi: 66, dur: 2.5, amp: 0.2 },
    ],
    padVoice: 'strings',
    pluckVoice: 'felt_piano',
    brightness: 0.34,
    reverbMix: 0.33,
  },
  terror_psicologico_corredor_frio: {
    // Tense sparse B minor / Phrygian clusters
    chords: [
      [35, 47, 54, 59, 60],
      [36, 48, 55, 59, 64],
      [35, 47, 53, 59, 62],
      [33, 45, 52, 56, 60],
    ],
    bassNotes: [35, 36, 35, 33],
    melody: [
      { beat: 1, midi: 71, dur: 2.5, amp: 0.16 },
      { beat: 6.5, midi: 72, dur: 2.4, amp: 0.15 },
      { beat: 11, midi: 69, dur: 2.6, amp: 0.16 },
      { beat: 16.5, midi: 66, dur: 2.8, amp: 0.14 },
    ],
    padVoice: 'abyssal',
    pluckVoice: 'glass',
    brightness: 0.32,
    reverbMix: 0.42,
    bassSwellDepth: 0.28,
  },
  terror_psicologico_espelho_rachado: {
    chords: [
      [42, 49, 54, 55, 61],
      [43, 50, 54, 57, 61],
      [42, 48, 54, 57, 60],
      [40, 47, 52, 55, 61],
    ],
    bassNotes: [30, 31, 30, 28],
    melody: [
      { beat: 0.5, midi: 73, dur: 2.6, amp: 0.15 },
      { beat: 7.5, midi: 74, dur: 2.2, amp: 0.15 },
      { beat: 13, midi: 72, dur: 2.6, amp: 0.14 },
      { beat: 18, midi: 69, dur: 2.5, amp: 0.14 },
    ],
    padVoice: 'abyssal',
    pluckVoice: 'glass',
    brightness: 0.30,
    reverbMix: 0.44,
    bassSwellDepth: 0.3,
  },
  horror_cosmico_abismo_estrelar: {
    // Deep C# Phrygian abyssal drift
    chords: [
      [37, 44, 49, 50, 56],
      [38, 45, 50, 52, 56],
      [36, 43, 49, 51, 56],
      [35, 42, 47, 50, 55],
    ],
    bassNotes: [25, 26, 24, 23],
    melody: [
      { beat: 2, midi: 64, dur: 3.4, amp: 0.13 },
      { beat: 9, midi: 62, dur: 3.2, amp: 0.12 },
      { beat: 15, midi: 61, dur: 3.5, amp: 0.13 },
    ],
    padVoice: 'abyssal',
    pluckVoice: 'bell',
    brightness: 0.26,
    reverbMix: 0.45,
    bassSwellDepth: 0.4,
  },
  horror_cosmico_monolito_submerso: {
    chords: [
      [39, 46, 51, 52, 58],
      [40, 47, 52, 54, 58],
      [38, 45, 50, 52, 57],
      [37, 44, 49, 52, 56],
    ],
    bassNotes: [27, 28, 26, 25],
    melody: [
      { beat: 1, midi: 66, dur: 3.2, amp: 0.13 },
      { beat: 8.5, midi: 64, dur: 3.2, amp: 0.13 },
      { beat: 14.5, midi: 63, dur: 3.4, amp: 0.12 },
    ],
    padVoice: 'abyssal',
    pluckVoice: 'glass',
    brightness: 0.25,
    reverbMix: 0.44,
    bassSwellDepth: 0.38,
  },
  suspense_noite_chuvosa: {
    // Em -> Cmaj7/E -> Am6/E -> Bsus4/E
    chords: [
      [40, 47, 52, 55, 59, 64],
      [40, 48, 52, 55, 59, 64],
      [40, 45, 52, 57, 60, 66],
      [40, 47, 52, 54, 59, 64],
    ],
    bassNotes: [28, 28, 33, 35],
    melody: [
      { beat: 0, midi: 64, dur: 0.9, amp: 0.21 },
      { beat: 2, midi: 67, dur: 0.9, amp: 0.19 },
      { beat: 4, midi: 66, dur: 0.9, amp: 0.2 },
      { beat: 6, midi: 64, dur: 0.9, amp: 0.18 },
      { beat: 8, midi: 67, dur: 1.0, amp: 0.21 },
      { beat: 10, midi: 69, dur: 0.9, amp: 0.2 },
      { beat: 12, midi: 71, dur: 1.2, amp: 0.22 },
      { beat: 15, midi: 67, dur: 0.9, amp: 0.18 },
      { beat: 18, midi: 69, dur: 1.0, amp: 0.21 },
      { beat: 21, midi: 66, dur: 1.1, amp: 0.2 },
      { beat: 24, midi: 64, dur: 1.0, amp: 0.2 },
      { beat: 27, midi: 63, dur: 1.1, amp: 0.19 },
    ],
    padVoice: 'warm_organ',
    pluckVoice: 'pizzicato',
    brightness: 0.44,
    reverbMix: 0.28,
  },
  suspense_arquivo_oculto: {
    // Am -> Fmaj7/A -> Dm6/A -> E7sus4/A
    chords: [
      [45, 52, 57, 60, 64, 67],
      [45, 53, 57, 60, 64, 69],
      [45, 50, 57, 60, 65, 69],
      [45, 52, 57, 59, 64, 69],
    ],
    bassNotes: [33, 29, 38, 28],
    melody: [
      { beat: 0, midi: 69, dur: 1.1, amp: 0.2 },
      { beat: 3.5, midi: 72, dur: 1.0, amp: 0.19 },
      { beat: 7, midi: 71, dur: 1.1, amp: 0.18 },
      { beat: 10.5, midi: 69, dur: 1.1, amp: 0.2 },
      { beat: 14, midi: 67, dur: 1.1, amp: 0.19 },
      { beat: 17.5, midi: 65, dur: 1.2, amp: 0.18 },
      { beat: 21, midi: 68, dur: 1.2, amp: 0.19 },
      { beat: 24.5, midi: 69, dur: 1.2, amp: 0.2 },
    ],
    padVoice: 'warm_organ',
    pluckVoice: 'pizzicato',
    brightness: 0.42,
    reverbMix: 0.29,
  },
  historico_documental_cronicas_tempo: {
    // Noble chamber Dm -> Gm7 -> C7sus4 -> Fmaj7
    chords: [
      [38, 45, 50, 53, 57, 62],
      [43, 50, 55, 58, 62, 65],
      [48, 53, 58, 60, 65, 67],
      [41, 48, 53, 57, 60, 64],
    ],
    bassNotes: [38, 31, 36, 29],
    melody: [
      { beat: 0, midi: 69, dur: 2.0, amp: 0.23 },
      { beat: 3, midi: 72, dur: 1.8, amp: 0.21 },
      { beat: 6.5, midi: 70, dur: 2.0, amp: 0.22 },
      { beat: 9.5, midi: 67, dur: 1.8, amp: 0.19 },
      { beat: 13, midi: 69, dur: 2.0, amp: 0.21 },
      { beat: 16, midi: 72, dur: 2.0, amp: 0.22 },
      { beat: 19.5, midi: 70, dur: 2.0, amp: 0.2 },
      { beat: 23, midi: 69, dur: 2.2, amp: 0.21 },
    ],
    padVoice: 'strings',
    pluckVoice: 'lute',
    brightness: 0.45,
    reverbMix: 0.26,
  },
  historico_documental_atlas_antigo: {
    chords: [
      [43, 50, 55, 58, 62, 67],
      [41, 48, 53, 57, 60, 65],
      [48, 55, 60, 63, 67, 70],
      [38, 45, 50, 54, 57, 62],
    ],
    bassNotes: [31, 29, 36, 38],
    melody: [
      { beat: 0, midi: 70, dur: 2.2, amp: 0.22 },
      { beat: 4, midi: 69, dur: 2.0, amp: 0.2 },
      { beat: 8, midi: 67, dur: 2.2, amp: 0.21 },
      { beat: 12, midi: 65, dur: 2.0, amp: 0.19 },
      { beat: 16, midi: 67, dur: 2.2, amp: 0.21 },
      { beat: 20, midi: 66, dur: 2.2, amp: 0.2 },
    ],
    padVoice: 'warm_organ',
    pluckVoice: 'lute',
    brightness: 0.41,
    reverbMix: 0.27,
  },
  contemplativo_luz_silencio: {
    // F Lydian: Fmaj7#11 -> G6/F -> Am7 -> Cmaj9
    chords: [
      [41, 48, 53, 57, 64, 67],
      [43, 50, 55, 59, 64, 69],
      [45, 52, 57, 60, 64, 71],
      [48, 55, 60, 64, 67, 74],
    ],
    bassNotes: [29, 31, 33, 36],
    melody: [
      { beat: 0.5, midi: 76, dur: 3.0, amp: 0.20 },
      { beat: 6.5, midi: 74, dur: 2.8, amp: 0.18 },
      { beat: 12.5, midi: 72, dur: 3.0, amp: 0.19 },
      { beat: 18, midi: 71, dur: 3.0, amp: 0.18 },
    ],
    padVoice: 'celestial',
    pluckVoice: 'felt_piano',
    brightness: 0.36,
    reverbMix: 0.36,
  },
  contemplativo_jardim_interior: {
    chords: [
      [48, 55, 60, 64, 67, 74],
      [43, 50, 55, 59, 62, 69],
      [45, 52, 57, 60, 64, 71],
      [41, 48, 53, 57, 60, 67],
    ],
    bassNotes: [36, 31, 33, 29],
    melody: [
      { beat: 1, midi: 74, dur: 3.2, amp: 0.19 },
      { beat: 7.5, midi: 72, dur: 2.8, amp: 0.17 },
      { beat: 13.5, midi: 71, dur: 3.0, amp: 0.18 },
    ],
    padVoice: 'celestial',
    pluckVoice: 'harp',
    brightness: 0.35,
    reverbMix: 0.38,
  },
};

function renderPadSample(
  padVoice: PresetComposition['padVoice'],
  freq: number,
  t: number,
  brightness: number,
  detuneSeed: number
): [number, number] {
  // Subtle lush chorus oscillators with stereo spread
  const detune1 = 1 + 0.0022 * Math.sin(0.35 * t + detuneSeed);
  const detune2 = 1 - 0.0021 * Math.cos(0.28 * t + detuneSeed * 1.7);
  const phase1 = 2 * Math.PI * freq * detune1 * t;
  const phase2 = 2 * Math.PI * freq * detune2 * t;
  const phase3 = 2 * Math.PI * freq * t;

  if (padVoice === 'abyssal') {
    const sub = Math.sin(phase3 * 0.5) * 0.45;
    const bodyL = Math.sin(phase1) * 0.55 + Math.sin(2 * phase1) * 0.12 * brightness;
    const bodyR = Math.sin(phase2) * 0.55 + Math.sin(2 * phase2) * 0.12 * brightness;
    return [sub + bodyL * 0.7, sub + bodyR * 0.7];
  }

  if (padVoice === 'warm_organ') {
    const l =
      Math.sin(phase1) * 0.65 +
      Math.sin(2 * phase1) * 0.22 * brightness +
      Math.sin(3 * phase1) * 0.08 * brightness;
    const r =
      Math.sin(phase2) * 0.65 +
      Math.sin(2 * phase2) * 0.22 * brightness +
      Math.sin(3 * phase2) * 0.08 * brightness;
    return [l, r];
  }

  if (padVoice === 'celestial') {
    const shimmer = 0.5 + 0.5 * Math.sin(2 * Math.PI * 0.25 * t + detuneSeed);
    const l =
      Math.sin(phase1) * 0.6 +
      Math.sin(2 * phase1) * (0.18 + 0.14 * shimmer) * brightness +
      Math.sin(3 * phase3) * 0.06 * brightness;
    const r =
      Math.sin(phase2) * 0.6 +
      Math.sin(2 * phase2) * (0.18 + 0.14 * (1 - shimmer)) * brightness +
      Math.sin(3 * phase3) * 0.06 * brightness;
    return [l, r];
  }

  // Bowed strings ensemble
  const vib = 1 + 0.0018 * Math.sin(2 * Math.PI * 4.4 * t + detuneSeed);
  const sL =
    Math.sin(phase1 * vib) * 0.55 +
    Math.sin(2 * phase1 * vib) * 0.22 * brightness +
    Math.sin(3 * phase3) * 0.1 * brightness;
  const sR =
    Math.sin(phase2 * vib) * 0.55 +
    Math.sin(2 * phase2 * vib) * 0.22 * brightness +
    Math.sin(3 * phase3) * 0.1 * brightness;
  return [sL, sR];
}

function renderPluckNote(
  voice: PresetComposition['pluckVoice'],
  freq: number,
  localTime: number,
  durSec: number,
  brightness: number
): number {
  if (localTime < 0 || localTime > durSec + 2.2) return 0;

  let attackSec = 0.014;
  let decayRate = 1.35;
  let harmonic2 = 0.26 * brightness;
  let harmonic3 = 0.08 * brightness;
  let harmonic4 = 0.02 * brightness;

  switch (voice) {
    case 'felt_piano':
      attackSec = 0.018;
      decayRate = 1.25 / Math.max(0.7, durSec * 0.55);
      harmonic2 = 0.24 * brightness;
      harmonic3 = 0.07 * brightness;
      break;
    case 'harp':
      attackSec = 0.008;
      decayRate = 1.65 / Math.max(0.7, durSec * 0.55);
      harmonic2 = 0.34 * brightness;
      harmonic3 = 0.12 * brightness;
      break;
    case 'celesta':
      attackSec = 0.006;
      decayRate = 1.8;
      harmonic2 = 0.42 * brightness;
      harmonic3 = 0.15 * brightness;
      harmonic4 = 0.06 * brightness;
      break;
    case 'lute':
      attackSec = 0.007;
      decayRate = 2.1;
      harmonic2 = 0.38 * brightness;
      harmonic3 = 0.16 * brightness;
      break;
    case 'pizzicato':
      attackSec = 0.005;
      decayRate = 4.2;
      harmonic2 = 0.30 * brightness;
      harmonic3 = 0.10 * brightness;
      break;
    case 'bell':
    case 'glass':
      attackSec = 0.045;
      decayRate = 0.95;
      harmonic2 = 0.32 * brightness;
      harmonic3 = 0.11 * brightness;
      break;
  }

  const attack = Math.min(1, localTime / attackSec);
  const env = attack * Math.exp(-localTime * decayRate);
  const overtoneDecay = Math.exp(-localTime * decayRate * 2.2);

  const w = 2 * Math.PI * freq * localTime;
  return (
    env *
    (Math.sin(w) +
      harmonic2 * overtoneDecay * Math.sin(2 * w) +
      harmonic3 * overtoneDecay * Math.sin(3 * w) +
      harmonic4 * overtoneDecay * Math.sin(4 * w))
  );
}

function applyStereoRoomAndWarmth(
  leftIn: Float32Array,
  rightIn: Float32Array,
  reverbMix: number
): [Float32Array, Float32Array] {
  const n = leftIn.length;
  const outL = new Float32Array(n);
  const outR = new Float32Array(n);

  // Comb delays (~35-55 ms) in samples at 44100 Hz
  const d1 = Math.floor(0.037 * SAMPLE_RATE);
  const d2 = Math.floor(0.053 * SAMPLE_RATE);
  const d3 = Math.floor(0.071 * SAMPLE_RATE);
  const d4 = Math.floor(0.089 * SAMPLE_RATE);

  const c1 = new Float32Array(d1);
  const c2 = new Float32Array(d2);
  const c3 = new Float32Array(d3);
  const c4 = new Float32Array(d4);
  let i1 = 0,
    i2 = 0,
    i3 = 0,
    i4 = 0;

  // One-pole low-pass warmth states (~5.8 kHz cutoff)
  const lpAlpha = 0.52;
  let lpL = 0;
  let lpR = 0;

  const dry = 1 - reverbMix * 0.55;
  const wet = reverbMix * 0.62;

  for (let i = 0; i < n; i++) {
    const inL = leftIn[i];
    const inR = rightIn[i];
    const mono = (inL + inR) * 0.5;

    const r1 = c1[i1];
    const r2 = c2[i2];
    const r3 = c3[i3];
    const r4 = c4[i4];

    c1[i1] = mono + r1 * 0.58;
    c2[i2] = mono + r2 * 0.55;
    c3[i3] = mono + r3 * 0.52;
    c4[i4] = mono + r4 * 0.49;

    i1 = (i1 + 1) % d1;
    i2 = (i2 + 1) % d2;
    i3 = (i3 + 1) % d3;
    i4 = (i4 + 1) % d4;

    const wetL = (r1 + r3) * 0.45;
    const wetR = (r2 + r4) * 0.45;

    lpL = lpL + lpAlpha * (inL * dry + wetL * wet - lpL);
    lpR = lpR + lpAlpha * (inR * dry + wetR * wet - lpR);

    outL[i] = lpL;
    outR[i] = lpR;
  }

  return [outL, outR];
}

export function synthesizeTrackAudioBuffer(spec: SoundtrackTrackSpec): Buffer {
  const preset = PRESETS[spec.synthPreset] ?? PRESETS.universal_horizonte_sereno;
  const loopSamples = Math.round(spec.durationSec * SAMPLE_RATE);
  const overlapSamples = Math.round(OVERLAP_SEC * SAMPLE_RATE);
  const totalRenderSamples = loopSamples + overlapSamples;

  const rawL = new Float32Array(totalRenderSamples);
  const rawR = new Float32Array(totalRenderSamples);

  const chordCount = preset.chords.length;
  const chordDurSec = spec.durationSec / chordCount;
  const chordCrossfadeSec = 1.4;
  const beatDurSec = 60 / spec.bpm;

  // Render continuous warm pads + bass swell
  for (let i = 0; i < totalRenderSamples; i++) {
    const t = i / SAMPLE_RATE;
    const loopT = t % spec.durationSec;

    const chordPos = loopT / chordDurSec;
    const chordIdx = Math.floor(chordPos) % chordCount;
    const nextChordIdx = (chordIdx + 1) % chordCount;
    const timeInChord = loopT - Math.floor(chordPos) * chordDurSec;

    let blendNext = 0;
    if (timeInChord > chordDurSec - chordCrossfadeSec) {
      blendNext =
        (timeInChord - (chordDurSec - chordCrossfadeSec)) / chordCrossfadeSec;
      blendNext = 0.5 - 0.5 * Math.cos(Math.PI * blendNext);
    }

    const curChord = preset.chords[chordIdx];
    const nxtChord = preset.chords[nextChordIdx];

    let accL = 0;
    let accR = 0;

    // Current chord voices
    const curGain = 1 - blendNext;
    for (let v = 0; v < curChord.length; v++) {
      const freq = midiToHz(curChord[v]);
      const [sL, sR] = renderPadSample(
        preset.padVoice,
        freq,
        t,
        preset.brightness,
        v * 1.13 + chordIdx * 0.7
      );
      const pan = 0.35 + (v / Math.max(1, curChord.length - 1)) * 0.3;
      accL += sL * (1 - pan * 0.35) * curGain * 0.14;
      accR += sR * (0.65 + pan * 0.35) * curGain * 0.14;
    }

    // Crossfading next chord voices
    if (blendNext > 0.001) {
      for (let v = 0; v < nxtChord.length; v++) {
        const freq = midiToHz(nxtChord[v]);
        const [sL, sR] = renderPadSample(
          preset.padVoice,
          freq,
          t,
          preset.brightness,
          v * 1.13 + nextChordIdx * 0.7
        );
        const pan = 0.35 + (v / Math.max(1, nxtChord.length - 1)) * 0.3;
        accL += sL * (1 - pan * 0.35) * blendNext * 0.14;
        accR += sR * (0.65 + pan * 0.35) * blendNext * 0.14;
      }
    }

    // Warm sub/cello bass layer
    const curBass = midiToHz(preset.bassNotes[chordIdx % preset.bassNotes.length]);
    const nxtBass = midiToHz(
      preset.bassNotes[nextChordIdx % preset.bassNotes.length]
    );
    const swellMod =
      1 -
      (preset.bassSwellDepth ?? 0.12) *
        0.5 *
        (1 - Math.sin((2 * Math.PI * loopT) / chordDurSec));
    const bassSample =
      (Math.sin(2 * Math.PI * curBass * t) * (1 - blendNext) +
        Math.sin(2 * Math.PI * nxtBass * t) * blendNext) *
      0.16 *
      swellMod;

    rawL[i] = accL + bassSample;
    rawR[i] = accR + bassSample;
  }

  // Render melodic / arpeggiated notes cleanly in stereo
  for (let pass = 0; pass < 2; pass++) {
    const timeOffsetSec = pass * spec.durationSec;
    for (let mIdx = 0; mIdx < preset.melody.length; mIdx++) {
      const note = preset.melody[mIdx];
      const startSec = timeOffsetSec + note.beat * beatDurSec;
      if (startSec >= totalRenderSamples / SAMPLE_RATE) continue;
      const startSample = Math.max(0, Math.floor(startSec * SAMPLE_RATE));
      const endSample = Math.min(
        totalRenderSamples,
        Math.floor((startSec + note.dur + 2.2) * SAMPLE_RATE)
      );
      const freq = midiToHz(note.midi);
      // Gentle stereo alternation per note
      const panL = mIdx % 2 === 0 ? 0.56 : 0.44;
      const panR = 1 - panL;

      for (let s = startSample; s < endSample; s++) {
        const localTime = s / SAMPLE_RATE - startSec;
        const val =
          renderPluckNote(
            preset.pluckVoice,
            freq,
            localTime,
            note.dur,
            preset.brightness
          ) * note.amp;
        rawL[s] += val * panL;
        rawR[s] += val * panR;
      }
    }
  }

  // Apply stereo room warmth
  const [wetL, wetR] = applyStereoRoomAndWarmth(rawL, rawR, preset.reverbMix);

  // Seamless overlap-add equal-power loop seam
  const loopL = new Float32Array(loopSamples);
  const loopR = new Float32Array(loopSamples);
  for (let i = 0; i < loopSamples; i++) {
    loopL[i] = wetL[i];
    loopR[i] = wetR[i];
  }
  for (let i = 0; i < overlapSamples; i++) {
    const tailIdx = loopSamples + i;
    const progress = i / overlapSamples;
    const headFadeIn = Math.sin(progress * Math.PI * 0.5);
    const tailFadeOut = Math.cos(progress * Math.PI * 0.5);
    loopL[i] = loopL[i] * headFadeIn + wetL[tailIdx] * tailFadeOut;
    loopR[i] = loopR[i] * headFadeIn + wetR[tailIdx] * tailFadeOut;
  }

  // Measure RMS and normalize to spec.targetRms with soft peak headroom ceiling
  let sumSq = 0;
  let peak = 0;
  for (let i = 0; i < loopSamples; i++) {
    const l = loopL[i];
    const r = loopR[i];
    sumSq += l * l + r * r;
    const absL = Math.abs(l);
    const absR = Math.abs(r);
    if (absL > peak) peak = absL;
    if (absR > peak) peak = absR;
  }

  const currentRms = Math.sqrt(sumSq / (loopSamples * 2));
  let gain = currentRms > 1e-6 ? spec.targetRms / currentRms : 1;
  if (peak * gain > 0.72) {
    gain = 0.72 / peak;
  }

  const pcm = Buffer.alloc(loopSamples * CHANNELS * 2);
  for (let i = 0; i < loopSamples; i++) {
    const l = Math.max(-0.98, Math.min(0.98, loopL[i] * gain));
    const r = Math.max(-0.98, Math.min(0.98, loopR[i] * gain));
    pcm.writeInt16LE(Math.round(l * 32767), i * 4);
    pcm.writeInt16LE(Math.round(r * 32767), i * 4 + 2);
  }

  return buildWavFromPcm16(pcm, SAMPLE_RATE, CHANNELS, 16);
}

export async function ensureSoundtrackTrackFile(trackId: string): Promise<{
  track: SoundtrackTrackSpec;
  wavPath: string;
  generatedNow: boolean;
}> {
  const track = getSoundtrackTrack(trackId);
  if (track.requiresUserImport) {
    const customStatus = getCustomTrackImportStatus(track.id);
    if (!customStatus.imported) {
      throw new Error(
        `TRACK_REQUIRES_USER_IMPORT: A categoria Música Druídica usa como referência ${track.referenceUrl || DRUIDIC_REFERENCE_URL}, mas por proteção de direitos autorais o áudio não é baixado do YouTube. Importe um arquivo de áudio local autorizado na aba Trilhas Sonoras ou antes de iniciar a narração.`
      );
    }
    return { track, wavPath: customStatus.wavPath, generatedNow: false };
  }

  const wavPath = getTrackWavPath(track.id);

  if (fs.existsSync(wavPath)) {
    const stat = fs.statSync(wavPath);
    // Minimum valid size for 24s 44.1kHz stereo PCM16 ~ 8.4MB; allow >= 1MB safety threshold
    if (stat.isFile() && stat.size > 1_000_000) {
      return { track, wavPath, generatedNow: false };
    }
  }

  const wavBuffer = synthesizeTrackAudioBuffer(track);
  const tmpPath = `${wavPath}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmpPath, wavBuffer);
  fs.renameSync(tmpPath, wavPath);
  return { track, wavPath, generatedNow: true };
}

export async function ensureAllSoundtrackTracks(
  onProgress?: (done: number, total: number, trackId: string) => void
): Promise<number> {
  let generatedCount = 0;
  const builtInTracks = SOUNDTRACK_TRACKS.filter((t) => !t.requiresUserImport);
  for (let i = 0; i < builtInTracks.length; i++) {
    const t = builtInTracks[i];
    const res = await ensureSoundtrackTrackFile(t.id);
    if (res.generatedNow) generatedCount++;
    onProgress?.(i + 1, builtInTracks.length, t.id);
  }
  return generatedCount;
}
