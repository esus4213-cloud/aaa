import { execFile, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { validateSegmentAudioFile } from '../../audio/audioValidator.ts';
import { writeFileAtomic } from '../../db.ts';
import { runFfmpeg } from '../../media/ffmpegResolver.ts';
import { inspectPiperModelProfile } from '../../direction/emotionLibrary.ts';
import type { PiperCapabilitiesAudit, PiperModelProfile, TtsVoiceOption } from '../../types.ts';
import { TtsPipelineError } from '../errorClassifier.ts';
import {
  buildAudiobookTargetEstimates,
  probeHardwareAcceleration,
  recordPipelineStageTiming,
  saveSpeedModeConfig,
  setLastBenchmarkReport,
  type PiperBenchmarkReport,
  type WorkerBenchmarkSample,
} from '../../performance/ultraPerformanceEngine.ts';
import { PiperWorkerPool, piperWorkerPool, type PiperWorkerPoolSnapshot } from './piperWorkerPool.ts';
import type {
  EngineCapabilityResult,
  PiperSynthesisParams,
  TtsSynthesisRequest,
  TtsSynthesisResult,
} from './types.ts';

const execFileAsync = promisify(execFile);

const PIPER_RELEASE_VERSION = '2023.11.14-2';
const PIPER_LINUX_X64_URL =
  'https://github.com/rhasspy/piper/releases/download/2023.11.14-2/piper_linux_x86_64.tar.gz';

export interface PiperVoiceSpec {
  id: string;
  name: string;
  gender: string;
  language: string;
  compatibleLanguages: string[];
  sampleRateHz: number;
  description: string;
  onnxUrl: string;
  jsonUrl: string;
}

// Pinned rhasspy/piper-voices commit prior to 1.5.0 multi-codepoint diphthong retrain & MLS low retirement,
// verified 100% compatible with Piper 1.2.0 binary (single-codepoint phoneme_id_map, HTTP 200).
const PIPER_VOICES_PINNED_REV = '1b182b342fcce87f72d0e4fdf88131e5144f62d8';

export const PIPER_VOICES: PiperVoiceSpec[] = [
  {
    id: 'pt_BR-edresson-low',
    name: 'Edresson (Piper PT-BR)',
    gender: 'Masculina',
    language: 'pt-BR',
    compatibleLanguages: ['pt-BR', 'pt-PT', 'pt'],
    sampleRateHz: 16000,
    description: 'Voz neural offline em Português (Brasil) via Piper VITS (Licença MIT, sem cota).',
    onnxUrl:
      `https://huggingface.co/rhasspy/piper-voices/resolve/${PIPER_VOICES_PINNED_REV}/pt/pt_BR/edresson/low/pt_BR-edresson-low.onnx`,
    jsonUrl:
      `https://huggingface.co/rhasspy/piper-voices/resolve/${PIPER_VOICES_PINNED_REV}/pt/pt_BR/edresson/low/pt_BR-edresson-low.onnx.json`,
  },
  {
    id: 'pt_BR-faber-medium',
    name: 'Faber (Piper PT-BR · 22 kHz)',
    gender: 'Masculina',
    language: 'pt-BR',
    compatibleLanguages: ['pt-BR', 'pt-PT', 'pt'],
    sampleRateHz: 22050,
    description: 'Voz neural offline em Português (Brasil), 22 kHz, maior definição tonal para narração e personagens (Licença MIT, sem cota).',
    onnxUrl:
      `https://huggingface.co/rhasspy/piper-voices/resolve/${PIPER_VOICES_PINNED_REV}/pt/pt_BR/faber/medium/pt_BR-faber-medium.onnx`,
    jsonUrl:
      `https://huggingface.co/rhasspy/piper-voices/resolve/${PIPER_VOICES_PINNED_REV}/pt/pt_BR/faber/medium/pt_BR-faber-medium.onnx.json`,
  },
  {
    id: 'pt_BR-cadu-medium',
    name: 'Cadu (Piper PT-BR · 22 kHz)',
    gender: 'Masculina',
    language: 'pt-BR',
    compatibleLanguages: ['pt-BR', 'pt-PT', 'pt'],
    sampleRateHz: 22050,
    description: 'Voz neural offline em Português (Brasil), 22 kHz, timbre alternativo verificado para elenco/personagens (Licença MIT, sem cota).',
    onnxUrl:
      `https://huggingface.co/rhasspy/piper-voices/resolve/${PIPER_VOICES_PINNED_REV}/pt/pt_BR/cadu/medium/pt_BR-cadu-medium.onnx`,
    jsonUrl:
      `https://huggingface.co/rhasspy/piper-voices/resolve/${PIPER_VOICES_PINNED_REV}/pt/pt_BR/cadu/medium/pt_BR-cadu-medium.onnx.json`,
  },
  {
    id: 'pt_BR-jeff-medium',
    name: 'Jeff (Piper PT-BR · 22 kHz)',
    gender: 'Masculina',
    language: 'pt-BR',
    compatibleLanguages: ['pt-BR', 'pt-PT', 'pt'],
    sampleRateHz: 22050,
    description: 'Voz neural offline em Português (Brasil), 22 kHz, timbre grave alternativo para contraste de personagens (Licença MIT, sem cota).',
    onnxUrl:
      `https://huggingface.co/rhasspy/piper-voices/resolve/${PIPER_VOICES_PINNED_REV}/pt/pt_BR/jeff/medium/pt_BR-jeff-medium.onnx`,
    jsonUrl:
      `https://huggingface.co/rhasspy/piper-voices/resolve/${PIPER_VOICES_PINNED_REV}/pt/pt_BR/jeff/medium/pt_BR-jeff-medium.onnx.json`,
  },
  {
    id: 'en_US-lessac-medium',
    name: 'Lessac (Piper EN-US)',
    gender: 'Feminina',
    language: 'en',
    compatibleLanguages: ['en', 'en-US', 'en-GB'],
    sampleRateHz: 22050,
    description: 'Voz neural offline em Inglês (EUA) via Piper VITS (22 kHz, Licença MIT, sem cota).',
    onnxUrl:
      `https://huggingface.co/rhasspy/piper-voices/resolve/${PIPER_VOICES_PINNED_REV}/en/en_US/lessac/medium/en_US-lessac-medium.onnx`,
    jsonUrl:
      `https://huggingface.co/rhasspy/piper-voices/resolve/${PIPER_VOICES_PINNED_REV}/en/en_US/lessac/medium/en_US-lessac-medium.onnx.json`,
  },
  {
    id: 'es_ES-mls_10246-low',
    name: 'MLS 10246 (Piper ES)',
    gender: 'Feminina',
    language: 'es',
    compatibleLanguages: ['es', 'es-ES', 'es-MX', 'es-419'],
    sampleRateHz: 16000,
    description: 'Voz neural offline em Espanhol via Piper VITS (Licença MIT, sem cota).',
    onnxUrl:
      `https://huggingface.co/rhasspy/piper-voices/resolve/${PIPER_VOICES_PINNED_REV}/es/es_ES/mls_10246/low/es_ES-mls_10246-low.onnx`,
    jsonUrl:
      `https://huggingface.co/rhasspy/piper-voices/resolve/${PIPER_VOICES_PINNED_REV}/es/es_ES/mls_10246/low/es_ES-mls_10246-low.onnx.json`,
  },
  {
    id: 'fr_FR-mls_1840-low',
    name: 'MLS 1840 (Piper FR)',
    gender: 'Masculina',
    language: 'fr',
    compatibleLanguages: ['fr', 'fr-FR', 'fr-CA'],
    sampleRateHz: 16000,
    description: 'Voz neural offline em Francês via Piper VITS (Licença MIT, sem cota).',
    onnxUrl:
      `https://huggingface.co/rhasspy/piper-voices/resolve/${PIPER_VOICES_PINNED_REV}/fr/fr_FR/mls_1840/low/fr_FR-mls_1840-low.onnx`,
    jsonUrl:
      `https://huggingface.co/rhasspy/piper-voices/resolve/${PIPER_VOICES_PINNED_REV}/fr/fr_FR/mls_1840/low/fr_FR-mls_1840-low.onnx.json`,
  },
];

export interface PiperTestRecord {
  ok: boolean;
  testedAt: string;
  voiceId: string;
  durationSec: number;
  sizeBytes: number;
  sampleRate: number;
  piperVersion: string | null;
  error?: string;
}

export interface PiperDiagnosticsSnapshot {
  platform: string;
  arch: string;
  compatibleEnvironment: boolean;
  binaryPath: string;
  binaryExists: boolean;
  binaryExecutable: boolean;
  piperVersion: string | null;
  voicesDir: string;
  installedVoices: Array<{
    id: string;
    name: string;
    language: string;
    sampleRateHz: number;
    onnxSizeBytes: number;
  }>;
  lastTest: PiperTestRecord | null;
  ready: boolean;
  statusMessage: string;
}

let cachedPiperVersion: string | null = null;
let lastPiperTestRecord: PiperTestRecord | null = null;
let binaryInstallPromise: Promise<{ installed: boolean; version: string | null; message: string }> | null = null;

function getPiperRootDir(): string {
  return path.resolve(process.cwd(), 'data', 'engines', 'piper');
}

export function getPiperBinaryPath(): string {
  const envBin = process.env.PIPER_BIN_PATH?.trim();
  if (envBin) return envBin;
  return path.join(getPiperRootDir(), 'piper', 'piper');
}

export function getPiperVoicesDir(): string {
  const envDir = process.env.PIPER_VOICES_DIR?.trim();
  if (envDir) return envDir;
  return path.join(getPiperRootDir(), 'voices');
}

export function getPiperServerUrl(): string | null {
  const url = process.env.PIPER_SERVER_URL?.trim();
  return url ? url.replace(/\/+$/, '') : null;
}

export function isPiperEnvironmentCompatible(): boolean {
  if (getPiperServerUrl()) return true;
  return process.platform === 'linux' && process.arch === 'x64';
}

export function isPiperBinaryReady(): boolean {
  if (getPiperServerUrl()) return true;
  const binPath = getPiperBinaryPath();
  if (!fs.existsSync(binPath)) return false;
  try {
    fs.accessSync(binPath, fs.constants.X_OK);
    return true;
  } catch {
    try {
      fs.chmodSync(binPath, 0o755);
      fs.accessSync(binPath, fs.constants.X_OK);
      return true;
    } catch {
      return false;
    }
  }
}

export async function queryPiperVersion(): Promise<string | null> {
  if (cachedPiperVersion) return cachedPiperVersion;
  if (!isPiperBinaryReady()) return null;
  const binPath = getPiperBinaryPath();
  try {
    const { stdout, stderr } = await execFileAsync(binPath, ['--version'], {
      timeout: 8000,
    });
    const ver = (stdout || stderr || '').trim().split(/\s+/)[0] || null;
    if (ver) cachedPiperVersion = ver;
    return ver;
  } catch {
    return null;
  }
}

export function validatePiperVoiceConfigJson(jsonPath: string): { ok: boolean; reason?: string } {
  try {
    const raw = fs.readFileSync(jsonPath, 'utf8');
    const parsed = JSON.parse(raw) as {
      phoneme_id_map?: Record<string, number[]>;
      audio?: { sample_rate?: number };
    };
    if (!parsed.phoneme_id_map || typeof parsed.phoneme_id_map !== 'object') {
      return { ok: false, reason: 'Arquivo .onnx.json sem phoneme_id_map válido.' };
    }
    for (const phoneme of Object.keys(parsed.phoneme_id_map)) {
      if (Array.from(phoneme).length !== 1) {
        return {
          ok: false,
          reason: `Modelo incompatível com Piper 1.2.0 (fonema multi-codepoint "${phoneme}").`,
        };
      }
    }
    return { ok: true };
  } catch (err) {
    return { ok: false, reason: `JSON de voz inválido: ${(err as Error).message}` };
  }
}

export function isPiperVoiceInstalled(voiceId: string): boolean {
  const voicesDir = getPiperVoicesDir();
  const onnx = path.join(voicesDir, `${voiceId}.onnx`);
  const json = path.join(voicesDir, `${voiceId}.onnx.json`);
  if (
    !fs.existsSync(onnx) ||
    fs.statSync(onnx).size <= 100_000 ||
    !fs.existsSync(json) ||
    fs.statSync(json).size <= 100
  ) {
    return false;
  }
  const cfgCheck = validatePiperVoiceConfigJson(json);
  return cfgCheck.ok;
}

export function isPiperReady(): boolean {
  if (getPiperServerUrl()) return true;
  return isPiperBinaryReady() && PIPER_VOICES.some((v) => isPiperVoiceInstalled(v.id));
}

export async function installPiperBinary(): Promise<{
  installed: boolean;
  version: string | null;
  message: string;
}> {
  if (getPiperServerUrl()) {
    return {
      installed: true,
      version: 'remote',
      message: 'Usando servidor Piper remoto via PIPER_SERVER_URL.',
    };
  }

  if (!isPiperEnvironmentCompatible()) {
    return {
      installed: false,
      version: null,
      message: `Ambiente incompatível (${process.platform}/${process.arch}). Binário oficial Piper requer Linux x86_64 ou PIPER_SERVER_URL.`,
    };
  }

  const existingVer = await queryPiperVersion();
  if (isPiperBinaryReady() && existingVer) {
    return {
      installed: true,
      version: existingVer,
      message: `Piper ${existingVer} verificado em ${getPiperBinaryPath()}.`,
    };
  }

  if (binaryInstallPromise) {
    return binaryInstallPromise;
  }

  binaryInstallPromise = (async () => {
    const rootDir = getPiperRootDir();
    const voicesDir = getPiperVoicesDir();
    const tmpDir = path.join(rootDir, 'tmp');
    fs.mkdirSync(rootDir, { recursive: true });
    fs.mkdirSync(voicesDir, { recursive: true });
    fs.mkdirSync(tmpDir, { recursive: true });

    const archivePath = path.join(tmpDir, `piper_${PIPER_RELEASE_VERSION}_${Date.now()}.tar.gz`);

    try {
      const res = await fetch(PIPER_LINUX_X64_URL, {
        signal: AbortSignal.timeout(120_000),
      });
      if (!res.ok) {
        throw new Error(`HTTP ${res.status} ao baixar pacote oficial do Piper.`);
      }

      const buf = Buffer.from(await res.arrayBuffer());
      if (buf.length < 5_000_000) {
        throw new Error('Pacote Piper baixado está incompleto ou corrompido.');
      }

      writeFileAtomic(archivePath, buf);

      await execFileAsync('tar', ['-xzf', archivePath, '-C', rootDir], {
        timeout: 60_000,
      });

      const binPath = getPiperBinaryPath();
      if (!fs.existsSync(binPath)) {
        throw new Error(`Executável esperado não encontrado após extração em ${binPath}.`);
      }

      // Apply safe 0755 permissions (owner rwx, group/others rx — never 777)
      fs.chmodSync(binPath, 0o755);

      const ver = await queryPiperVersion();
      if (!ver) {
        throw new Error('Binário Piper foi extraído mas não respondeu ao comando --version.');
      }

      return {
        installed: true,
        version: ver,
        message: `Piper ${ver} instalado e validado em ${binPath}.`,
      };
    } catch (err) {
      return {
        installed: false,
        version: null,
        message: `Falha ao provisionar binário Piper: ${(err as Error).message}`,
      };
    } finally {
      try {
        if (fs.existsSync(archivePath)) fs.unlinkSync(archivePath);
      } catch {
        // ignore
      }
      binaryInstallPromise = null;
    }
  })();

  return binaryInstallPromise;
}

export async function ensurePiperProvisioned(installDefaultVoice = true): Promise<{
  ok: boolean;
  version: string | null;
  voiceId: string | null;
  message: string;
}> {
  const binRes = await installPiperBinary();
  if (!binRes.installed) {
    return {
      ok: false,
      version: null,
      voiceId: null,
      message: binRes.message,
    };
  }

  let installedVoice = PIPER_VOICES.find((v) => isPiperVoiceInstalled(v.id))?.id ?? null;
  if (!installedVoice && installDefaultVoice) {
    try {
      const spec = await installPiperVoiceModel('pt_BR-edresson-low');
      installedVoice = spec.id;
    } catch (err) {
      return {
        ok: false,
        version: binRes.version,
        voiceId: null,
        message: `Binário ${binRes.version} pronto, mas falhou ao baixar modelo PT-BR: ${(err as Error).message}`,
      };
    }
  }

  return {
    ok: Boolean(installedVoice),
    version: binRes.version,
    voiceId: installedVoice,
    message: installedVoice
      ? `Piper ${binRes.version} pronto com modelo ${installedVoice}.`
      : `Piper ${binRes.version} pronto; instale um modelo de voz para ativar síntese local.`,
  };
}

export function findPiperVoiceForLanguage(language?: string): PiperVoiceSpec | undefined {
  const norm = (language || 'pt-BR').toLowerCase().trim();
  const base = norm.split('-')[0];
  return (
    PIPER_VOICES.find((v) => v.compatibleLanguages.some((c) => c.toLowerCase() === norm)) ??
    PIPER_VOICES.find((v) => v.compatibleLanguages.some((c) => c.toLowerCase().startsWith(base)))
  );
}

export function listPiperVoiceOptions(): TtsVoiceOption[] {
  return PIPER_VOICES.map((v) => ({
    id: v.id,
    name: v.name,
    gender: v.gender,
    language: v.language,
    sampleRateHz: v.sampleRateHz,
    installed: getPiperServerUrl() ? true : isPiperVoiceInstalled(v.id),
    description: v.description,
  }));
}

export async function installPiperVoiceModel(voiceId: string): Promise<PiperVoiceSpec> {
  const spec = PIPER_VOICES.find((v) => v.id === voiceId);
  if (!spec) {
    throw new TtsPipelineError({
      category: 'AUTH_OR_CONFIG',
      message: `Voz Piper desconhecida: ${voiceId}`,
      retryable: false,
    });
  }

  if (isPiperVoiceInstalled(spec.id)) {
    return spec;
  }

  const voicesDir = getPiperVoicesDir();
  fs.mkdirSync(voicesDir, { recursive: true });

  const jsonRes = await fetch(spec.jsonUrl, { signal: AbortSignal.timeout(20_000) });
  if (!jsonRes.ok) {
    throw new TtsPipelineError({
      category: 'NETWORK_INTERRUPTED',
      message: `Falha ao baixar metadados JSON do modelo Piper (${spec.id}): HTTP ${jsonRes.status}`,
      retryable: true,
    });
  }
  const jsonText = await jsonRes.text();
  JSON.parse(jsonText);

  const onnxPath = path.join(voicesDir, `${spec.id}.onnx`);
  const jsonPath = path.join(voicesDir, `${spec.id}.onnx.json`);
  writeFileAtomic(jsonPath, jsonText);
  const cfgCheck = validatePiperVoiceConfigJson(jsonPath);
  if (!cfgCheck.ok) {
    try {
      if (fs.existsSync(jsonPath)) fs.unlinkSync(jsonPath);
    } catch {
      // ignore
    }
    throw new TtsPipelineError({
      category: 'AUTH_OR_CONFIG',
      message: cfgCheck.reason || `Configuração de voz ${spec.id} incompatível com Piper.`,
      retryable: false,
    });
  }

  const onnxRes = await fetch(spec.onnxUrl, { signal: AbortSignal.timeout(90_000) });
  if (!onnxRes.ok) {
    try {
      if (fs.existsSync(jsonPath)) fs.unlinkSync(jsonPath);
    } catch {
      // ignore
    }
    throw new TtsPipelineError({
      category: 'NETWORK_INTERRUPTED',
      message: `Falha ao baixar modelo Piper (${spec.id}): HTTP ${onnxRes.status}`,
      retryable: true,
    });
  }
  const onnxBuf = Buffer.from(await onnxRes.arrayBuffer());
  if (onnxBuf.length < 1_000_000) {
    try {
      if (fs.existsSync(jsonPath)) fs.unlinkSync(jsonPath);
    } catch {
      // ignore
    }
    throw new TtsPipelineError({
      category: 'AUTH_OR_CONFIG',
      message: `Arquivo ONNX inválido recebido para ${spec.id}.`,
      retryable: false,
    });
  }
  writeFileAtomic(onnxPath, onnxBuf);

  return spec;
}

export async function checkPiperCapability(req?: {
  language?: string;
  voiceId?: string;
}): Promise<EngineCapabilityResult> {
  const serverUrl = getPiperServerUrl();
  if (serverUrl) {
    try {
      const res = await fetch(serverUrl, { method: 'GET', signal: AbortSignal.timeout(4000) });
      if (res.status < 500) {
        return { ok: true, reason: `Servidor Piper remoto acessível em ${serverUrl}.` };
      }
      return { ok: false, reason: `Servidor Piper remoto respondeu HTTP ${res.status}.` };
    } catch (err) {
      return {
        ok: false,
        reason: `Servidor Piper remoto inacessível: ${(err as Error).message}`,
      };
    }
  }

  if (!isPiperEnvironmentCompatible()) {
    return {
      ok: false,
      reason: `Ambiente ${process.platform}/${process.arch} incompatível com o binário local do Piper.`,
    };
  }

  if (!isPiperBinaryReady()) {
    return {
      ok: false,
      reason: `Binário local do Piper não encontrado ou sem permissão de execução em ${getPiperBinaryPath()}. Clique em "Provisionar Piper local" para instalar automaticamente.`,
    };
  }

  const voiceSpec =
    (req?.voiceId && PIPER_VOICES.find((v) => v.id === req.voiceId)) ||
    findPiperVoiceForLanguage(req?.language);

  if (!voiceSpec) {
    return {
      ok: false,
      reason: `Nenhuma voz Piper compatível disponível para o idioma ${req?.language || 'solicitado'}.`,
    };
  }

  if (!isPiperVoiceInstalled(voiceSpec.id)) {
    return {
      ok: false,
      reason: `Modelo neural ${voiceSpec.id} ainda não instalado localmente (disponível para instalação em Vozes e Motor).`,
    };
  }

  const ver = await queryPiperVersion();
  return {
    ok: true,
    reason: `Piper local ${ver || '1.2.0'} operacional com modelo ${voiceSpec.name} (${Math.round(voiceSpec.sampleRateHz / 1000)} kHz, sem limite de cota).`,
  };
}

export async function getPiperDiagnostics(): Promise<PiperDiagnosticsSnapshot> {
  const binPath = getPiperBinaryPath();
  const binaryExists = fs.existsSync(binPath);
  const binaryExecutable = isPiperBinaryReady();
  const piperVersion = await queryPiperVersion();
  const voicesDir = getPiperVoicesDir();
  const compatibleEnvironment = isPiperEnvironmentCompatible();

  const installedVoices = PIPER_VOICES.filter((v) => isPiperVoiceInstalled(v.id)).map((v) => {
    const onnxPath = path.join(voicesDir, `${v.id}.onnx`);
    return {
      id: v.id,
      name: v.name,
      language: v.language,
      sampleRateHz: v.sampleRateHz,
      onnxSizeBytes: fs.existsSync(onnxPath) ? fs.statSync(onnxPath).size : 0,
    };
  });

  const ready = binaryExecutable && installedVoices.length > 0;
  let statusMessage = 'Piper local operacional e pronto para síntese offline.';
  if (!compatibleEnvironment) {
    statusMessage = `Ambiente ${process.platform}/${process.arch} não suporta binário x86_64.`;
  } else if (!binaryExists) {
    statusMessage = `Binário não encontrado em ${binPath}.`;
  } else if (!binaryExecutable) {
    statusMessage = `Binário sem permissão de execução em ${binPath}.`;
  } else if (!piperVersion) {
    statusMessage = 'Binário localizado, mas falhou ao consultar --version.';
  } else if (installedVoices.length === 0) {
    statusMessage = `Piper ${piperVersion} pronto, mas nenhum modelo de voz .onnx está instalado.`;
  }

  return {
    platform: process.platform,
    arch: process.arch,
    compatibleEnvironment,
    binaryPath: binPath,
    binaryExists,
    binaryExecutable,
    piperVersion,
    voicesDir,
    installedVoices,
    lastTest: lastPiperTestRecord,
    ready,
    statusMessage,
  };
}

export async function getPiperCapabilitiesAudit(): Promise<PiperCapabilitiesAudit> {
  const binPath = getPiperBinaryPath();
  const binaryReady = isPiperBinaryReady();
  const engineVersion = await queryPiperVersion();
  const installedModels: PiperModelProfile[] = [];
  for (const voice of PIPER_VOICES) {
    if (isPiperVoiceInstalled(voice.id)) {
      const profile = inspectPiperModelProfile(voice.id);
      if (profile) installedModels.push(profile);
    }
  }

  let ffmpegFiltersAvailable: string[] = [];
  try {
    const { stdout } = await runFfmpeg(['-hide_banner', '-filters'], { timeout: 6000 });
    const wanted = ['alimiter', 'afade', 'adelay', 'apad', 'volume', 'silencedetect', 'atempo', 'loudnorm'];
    ffmpegFiltersAvailable = wanted.filter((name) => stdout.includes(` ${name} `));
  } catch {
    ffmpegFiltersAvailable = [];
  }

  return {
    engineVersion,
    binaryPath: binPath,
    binaryReady,
    supportedCliFlags: [
      '--model',
      '--config',
      '--output_file',
      '--length_scale',
      '--noise_scale',
      '--noise_w',
      '--sentence_silence',
      '--speaker',
      '--json-input',
    ],
    unsupportedFeatures: [
      'Sem suporte a SSML (<speak>, <prosody>, <break> nativo)',
      'Sem controle nativo independente de pitch (tom fundamental em Hz)',
      'Sem geração orgânica de suspiros (<breath>) ou sussurros na rede neural VITS',
      'Modelos com 1 locutor (num_speakers=1) não alteram timbre entre personagens sem troca de modelo',
    ],
    installedModels,
    ffmpegFiltersAvailable,
    offlineReady: binaryReady && installedModels.length > 0,
  };
}

export async function testPiperSynthesis(
  voiceId = 'pt_BR-edresson-low',
  sampleText?: string,
  piperParams?: PiperSynthesisParams
): Promise<PiperTestRecord & { audioBase64?: string }> {
  const testedAt = new Date().toISOString();
  const spec = PIPER_VOICES.find((v) => v.id === voiceId) ?? PIPER_VOICES[0];

  try {
    if (!isPiperBinaryReady()) {
      const prov = await ensurePiperProvisioned(true);
      if (!prov.ok) {
        throw new Error(prov.message);
      }
    }

    if (!isPiperVoiceInstalled(spec.id)) {
      await installPiperVoiceModel(spec.id);
    }

    const ver = await queryPiperVersion();
    const text =
      sampleText?.trim() ||
      (spec.language.startsWith('en')
        ? 'Voz de Epona local neural engine test completed successfully.'
        : spec.language.startsWith('es')
          ? 'Voz de Epona. Prueba real de síntesis local completada.'
          : spec.language.startsWith('fr')
            ? 'Voz de Epona. Test réel de synthèse locale terminé.'
            : 'Voz de Epona. Teste real de síntese neural local sem limites de cota.');

    const res = await synthesizeWithPiper({
      providerId: 'piper-local-tts',
      voiceId: spec.id,
      narrationStyle: 'Natural',
      text,
      segmentIndex: 0,
      chapterTitle: 'Teste de Voz',
      language: spec.language,
      piperParams,
    });

    const tmpDir = path.join(getPiperRootDir(), 'tmp');
    fs.mkdirSync(tmpDir, { recursive: true });
    const tmpCheckFile = path.join(tmpDir, `verify_test_${Date.now()}.wav`);
    fs.writeFileSync(tmpCheckFile, res.audioBuffer);

    try {
      const check = await validateSegmentAudioFile(tmpCheckFile, 6);
      if (!check.valid) {
        throw new Error(check.reasonMessage || 'Áudio de teste inválido.');
      }

      const record: PiperTestRecord = {
        ok: true,
        testedAt,
        voiceId: spec.id,
        durationSec: check.durationSec,
        sizeBytes: check.sizeBytes,
        sampleRate: check.sampleRate,
        piperVersion: ver,
      };
      lastPiperTestRecord = record;

      return {
        ...record,
        audioBase64: res.audioBuffer.toString('base64'),
      };
    } finally {
      try {
        if (fs.existsSync(tmpCheckFile)) fs.unlinkSync(tmpCheckFile);
      } catch {
        // ignore
      }
    }
  } catch (err) {
    const record: PiperTestRecord = {
      ok: false,
      testedAt,
      voiceId: spec.id,
      durationSec: 0,
      sizeBytes: 0,
      sampleRate: 0,
      piperVersion: cachedPiperVersion,
      error: (err as Error).message,
    };
    lastPiperTestRecord = record;
    return record;
  }
}

function readWavSampleRate(wavBuf: Buffer, fallbackHz: number): number {
  if (wavBuf.length >= 28 && wavBuf.subarray(0, 4).toString('ascii') === 'RIFF') {
    const sr = wavBuf.readUInt32LE(24);
    if (sr >= 8000 && sr <= 48000) return sr;
  }
  return fallbackHz;
}

const modelSpeakerCountCache = new Map<string, { mtimeMs: number; numSpeakers: number }>();

function getCachedModelSpeakerCount(modelJsonPath: string): number {
  if (!fs.existsSync(modelJsonPath)) return 1;
  try {
    const st = fs.statSync(modelJsonPath);
    const cached = modelSpeakerCountCache.get(modelJsonPath);
    if (cached && cached.mtimeMs === st.mtimeMs) {
      return cached.numSpeakers;
    }
    const meta = JSON.parse(fs.readFileSync(modelJsonPath, 'utf8')) as { num_speakers?: number };
    const numSpeakers = Math.max(1, Number(meta.num_speakers ?? 1));
    modelSpeakerCountCache.set(modelJsonPath, { mtimeMs: st.mtimeMs, numSpeakers });
    return numSpeakers;
  } catch {
    return 1;
  }
}

function buildPiperExtraArgs(params: PiperSynthesisParams | undefined, modelJsonPath: string): string[] {
  const extra: string[] = [];
  if (!params) return extra;
  const clampVal = (v: number, min: number, max: number) => Math.max(min, Math.min(max, v));
  if (typeof params.lengthScale === 'number' && Number.isFinite(params.lengthScale)) {
    extra.push('--length_scale', clampVal(params.lengthScale, 0.72, 1.4).toFixed(3));
  }
  if (typeof params.noiseScale === 'number' && Number.isFinite(params.noiseScale)) {
    extra.push('--noise_scale', clampVal(params.noiseScale, 0.35, 0.92).toFixed(3));
  }
  if (typeof params.noiseW === 'number' && Number.isFinite(params.noiseW)) {
    extra.push('--noise_w', clampVal(params.noiseW, 0.4, 1.0).toFixed(3));
  }
  if (typeof params.sentenceSilence === 'number' && Number.isFinite(params.sentenceSilence)) {
    extra.push('--sentence_silence', clampVal(params.sentenceSilence, 0.1, 1.0).toFixed(2));
  }
  if (typeof params.speakerId === 'number' && params.speakerId >= 0) {
    const numSpeakers = getCachedModelSpeakerCount(modelJsonPath);
    if (numSpeakers > 1 && params.speakerId < numSpeakers) {
      extra.push('--speaker', String(Math.floor(params.speakerId)));
    }
  }
  return extra;
}

function readWavFileHeaderFast(filePath: string, fallbackHz: number): { sampleRate: number; durationSec: number } {
  try {
    const stat = fs.statSync(filePath);
    const fd = fs.openSync(filePath, 'r');
    const hdr = Buffer.alloc(44);
    const read = fs.readSync(fd, hdr, 0, 44, 0);
    fs.closeSync(fd);
    if (read >= 36 && hdr.subarray(0, 4).toString('ascii') === 'RIFF') {
      const sr = hdr.readUInt32LE(24);
      const byteRate = hdr.readUInt32LE(28);
      const sampleRate = sr >= 8000 && sr <= 48000 ? sr : fallbackHz;
      const durationSec = byteRate > 0 ? Math.max(0, (stat.size - 44) / byteRate) : 0;
      return { sampleRate, durationSec };
    }
  } catch {
    // fallback below
  }
  return { sampleRate: fallbackHz, durationSec: 0 };
}

async function runPiperOneShotToFile(params: {
  binPath: string;
  modelPath: string;
  extraArgs: string[];
  outputFile: string;
  text: string;
  segmentIndex: number;
  signal?: AbortSignal;
}): Promise<void> {
  const synthT0 = performance.now();
  const piperArgs = ['--model', params.modelPath, '--output_file', params.outputFile, ...params.extraArgs];

  await new Promise<void>((resolve, reject) => {
    const child = spawn(params.binPath, piperArgs, { stdio: ['pipe', 'pipe', 'pipe'] });
    let stderr = '';
    let settled = false;

    const onAbort = () => {
      if (settled) return;
      settled = true;
      try {
        child.kill('SIGKILL');
      } catch {
        // ignore
      }
      reject(
        new TtsPipelineError({
          category: 'NETWORK_INTERRUPTED',
          message: 'Síntese Piper interrompida pelo usuário.',
          retryable: true,
        })
      );
    };

    if (params.signal) {
      if (params.signal.aborted) {
        onAbort();
        return;
      }
      params.signal.addEventListener('abort', onAbort, { once: true });
    }

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try {
        child.kill('SIGKILL');
      } catch {
        // ignore
      }
      reject(
        new TtsPipelineError({
          category: 'PROVIDER_ERROR',
          message: `Tempo limite excedido no motor Piper para segmento ${params.segmentIndex + 1}.`,
          retryable: true,
        })
      );
    }, 120_000);

    child.stderr.on('data', (d) => {
      stderr += d.toString();
    });

    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      params.signal?.removeEventListener('abort', onAbort);
      reject(
        new TtsPipelineError({
          category: 'AUTH_OR_CONFIG',
          message: `Falha ao iniciar binário Piper: ${err.message}`,
          retryable: false,
        })
      );
    });

    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      params.signal?.removeEventListener('abort', onAbort);
      if (code !== 0) {
        reject(
          new TtsPipelineError({
            category: 'PROVIDER_ERROR',
            message: `Piper encerrou com código ${code}: ${stderr.trim().slice(-300)}`,
            retryable: false,
          })
        );
        return;
      }
      resolve();
    });

    child.stdin.write(params.text, 'utf8');
    child.stdin.end();
  });

  recordPipelineStageTiming('piper_synth', performance.now() - synthT0);
}

/**
 * Direct-to-file Piper synthesis using persistent `--json-input` workers (model loaded ONCE).
 * Automatically falls back to one-shot `spawn()` if the binary rejects `--json-input` or crashes.
 */
export async function synthesizeWithPiperToFile(
  req: TtsSynthesisRequest,
  outputFilePath: string,
  signal?: AbortSignal
): Promise<{ outputFile: string; sampleRate: number; durationSec: number; reusedModel: boolean; workerId: string }> {
  if (signal?.aborted) {
    throw new TtsPipelineError({
      category: 'NETWORK_INTERRUPTED',
      message: 'Síntese Piper cancelada antes do envio.',
      retryable: true,
    });
  }

  const serverUrl = getPiperServerUrl();
  if (serverUrl) {
    const remoteRes = await synthesizeWithPiper(req, signal);
    const writeT0 = performance.now();
    fs.mkdirSync(path.dirname(outputFilePath), { recursive: true });
    writeFileAtomic(outputFilePath, remoteRes.audioBuffer);
    recordPipelineStageTiming('wav_generation', performance.now() - writeT0);
    const hdr = readWavFileHeaderFast(outputFilePath, remoteRes.sampleRate);
    return {
      outputFile: outputFilePath,
      sampleRate: hdr.sampleRate,
      durationSec: hdr.durationSec,
      reusedModel: true,
      workerId: 'remote',
    };
  }

  if (!isPiperBinaryReady()) {
    const prov = await installPiperBinary();
    if (!prov.installed) {
      throw new TtsPipelineError({
        category: 'AUTH_OR_CONFIG',
        message: `Executável Piper não localizado em ${getPiperBinaryPath()}: ${prov.message}`,
        retryable: false,
      });
    }
  }

  const binPath = getPiperBinaryPath();
  const spec =
    PIPER_VOICES.find((v) => v.id === req.voiceId) ?? findPiperVoiceForLanguage(req.language);
  if (!spec) {
    throw new TtsPipelineError({
      category: 'AUTH_OR_CONFIG',
      message: `Voz Piper incompatível ou inexistente (${req.voiceId}).`,
      retryable: false,
    });
  }

  if (!isPiperVoiceInstalled(spec.id)) {
    await installPiperVoiceModel(spec.id);
  }

  const modelPath = path.join(getPiperVoicesDir(), `${spec.id}.onnx`);
  const modelJsonPath = `${modelPath}.json`;
  const extraArgs = buildPiperExtraArgs(req.piperParams, modelJsonPath);
  fs.mkdirSync(path.dirname(outputFilePath), { recursive: true });

  const wavT0 = performance.now();
  let reusedModel = false;
  let workerId = 'one-shot';

  if (piperWorkerPool.isJsonInputSupported()) {
    try {
      const poolRes = await piperWorkerPool.synthesizeToFile({
        binPath,
        modelPath,
        outputFile: outputFilePath,
        text: req.text,
        extraArgs,
        piperParams: req.piperParams,
        signal,
      });
      reusedModel = poolRes.reusedModel;
      workerId = poolRes.workerId;
    } catch (poolErr) {
      if (signal?.aborted) {
        throw new TtsPipelineError({
          category: 'NETWORK_INTERRUPTED',
          message: 'Síntese Piper interrompida pelo usuário.',
          retryable: true,
        });
      }
      piperWorkerPool.recordFallback();
      await runPiperOneShotToFile({
        binPath,
        modelPath,
        extraArgs,
        outputFile: outputFilePath,
        text: req.text,
        segmentIndex: req.segmentIndex,
        signal,
      });
    }
  } else {
    piperWorkerPool.recordFallback();
    await runPiperOneShotToFile({
      binPath,
      modelPath,
      extraArgs,
      outputFile: outputFilePath,
      text: req.text,
      segmentIndex: req.segmentIndex,
      signal,
    });
  }

  if (!fs.existsSync(outputFilePath) || fs.statSync(outputFilePath).size <= 44) {
    throw new TtsPipelineError({
      category: 'AUDIO_TRUNCATED',
      message: 'Piper não gerou arquivo WAV válido de saída.',
      retryable: true,
    });
  }

  const hdr = readWavFileHeaderFast(outputFilePath, spec.sampleRateHz);
  recordPipelineStageTiming('wav_generation', performance.now() - wavT0);

  return {
    outputFile: outputFilePath,
    sampleRate: hdr.sampleRate,
    durationSec: hdr.durationSec,
    reusedModel,
    workerId,
  };
}

export async function synthesizeWithPiper(
  req: TtsSynthesisRequest,
  signal?: AbortSignal
): Promise<TtsSynthesisResult> {
  if (signal?.aborted) {
    throw new TtsPipelineError({
      category: 'NETWORK_INTERRUPTED',
      message: 'Síntese Piper cancelada antes do envio.',
      retryable: true,
    });
  }

  const serverUrl = getPiperServerUrl();
  if (serverUrl) {
    try {
      const res = await fetch(serverUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: req.text, voice: req.voiceId }),
        signal,
      });
      if (!res.ok) {
        throw new TtsPipelineError({
          category: 'PROVIDER_ERROR',
          httpStatus: res.status,
          message: `Servidor Piper remoto retornou HTTP ${res.status}`,
          retryable: res.status >= 500,
        });
      }
      const audioBuffer = Buffer.from(await res.arrayBuffer());
      return {
        audioBuffer,
        extension: 'wav',
        sampleRate: readWavSampleRate(audioBuffer, 22050),
      };
    } catch (err) {
      if (err instanceof TtsPipelineError) throw err;
      throw new TtsPipelineError({
        category: 'NETWORK_INTERRUPTED',
        message: `Falha de comunicação com servidor Piper: ${(err as Error).message}`,
        retryable: true,
      });
    }
  }

  const tmpDir = path.join(getPiperRootDir(), 'tmp');
  fs.mkdirSync(tmpDir, { recursive: true });
  const tmpWav = path.join(tmpDir, `piper_${process.pid}_${crypto.randomUUID().slice(0, 8)}.wav`);

  try {
    const out = await synthesizeWithPiperToFile(req, tmpWav, signal);
    const audioBuffer = fs.readFileSync(tmpWav);
    return {
      audioBuffer,
      extension: 'wav',
      sampleRate: out.sampleRate,
    };
  } finally {
    try {
      if (fs.existsSync(tmpWav)) fs.unlinkSync(tmpWav);
    } catch {
      // ignore cleanup error
    }
  }
}

export function getPiperWorkerPoolSnapshot(): PiperWorkerPoolSnapshot {
  return piperWorkerPool.getSnapshot();
}

export async function shutdownPiperWorkerPool(): Promise<void> {
  await piperWorkerPool.shutdownAll();
}

const BENCHMARK_SENTENCES = [
  'Naquela noite de outono, o vento frio soprava entre os carvalhos antigos enquanto o viajante consultava seu mapa desgastado pela chuva.',
  'O silêncio da biblioteca parecia guardar séculos de memórias, cada volume encadernado contendo relatos esquecidos por gerações inteiras.',
  'Quando o amanhecer tingiu as colinas de dourado, a caravana retomou a estrada principal rumo às montanhas do norte sem olhar para trás.',
  'Ele abriu o diário com cautela e leu em voz baixa as últimas anotações escritas às pressas antes da tempestade atingir o litoral.',
  'As luzes da cidade distante piscavam suavemente no horizonte, prometendo abrigo, calor e respostas para as perguntas que o acompanhavam.',
  'Entre os murmúrios do riacho e o canto distante das aves, uma ideia clara começou a se formar em sua mente cansada pela longa jornada.',
];

/**
 * Executes a real, non-synthetic Piper throughput benchmark comparing one-shot spawn()
 * against persistent `--json-input` worker pools (1w, 2w, and 3w when RAM allows).
 * Persists the winning worker count to `data/config/performance.json`.
 */
export async function runRealPiperWorkerBenchmark(
  requestedVoiceId?: string
): Promise<PiperBenchmarkReport & { targetEstimates: ReturnType<typeof buildAudiobookTargetEstimates> }> {
  if (!isPiperBinaryReady()) {
    throw new Error('Binário local do Piper não está instalado para executar o benchmark.');
  }
  const spec =
    (requestedVoiceId && PIPER_VOICES.find((v) => v.id === requestedVoiceId && isPiperVoiceInstalled(v.id))) ||
    PIPER_VOICES.find((v) => isPiperVoiceInstalled(v.id));
  if (!spec) {
    throw new Error('Nenhum modelo de voz Piper instalado para executar o benchmark.');
  }

  const binPath = getPiperBinaryPath();
  const modelPath = path.join(getPiperVoicesDir(), `${spec.id}.onnx`);
  const tmpDir = path.join(getPiperRootDir(), 'tmp', `bench_${Date.now()}`);
  fs.mkdirSync(tmpDir, { recursive: true });
  const hw = probeHardwareAcceleration();

  // Decide worker configurations honestly based on real CPU & RAM
  const candidateWorkers = [1, 2];
  if (hw.cpuCores >= 4 && hw.freeRamBytes >= 1400 * 1024 * 1024) {
    candidateWorkers.push(3);
  }

  let baselineOneShotMultiplier: number | null = null;
  const samples: WorkerBenchmarkSample[] = [];
  const benchPool = new PiperWorkerPool();

  try {
    // 1. Real one-shot baseline (3 sentences to keep runtime snappy ~3s)
    let oneShotAudioSec = 0;
    const oneShotT0 = performance.now();
    for (let i = 0; i < 3; i++) {
      const outPath = path.join(tmpDir, `oneshot_${i}.wav`);
      await runPiperOneShotToFile({
        binPath,
        modelPath,
        extraArgs: [],
        outputFile: outPath,
        text: BENCHMARK_SENTENCES[i],
        segmentIndex: i,
      });
      oneShotAudioSec += readWavFileHeaderFast(outPath, spec.sampleRateHz).durationSec;
    }
    const oneShotWallSec = Math.max(0.001, (performance.now() - oneShotT0) / 1000);
    baselineOneShotMultiplier = Number((oneShotAudioSec / oneShotWallSec).toFixed(2));

    // 2. Real steady-state persistent worker benchmarks (isolated pool — never touches live jobs)
    for (const workerCount of candidateWorkers) {
      await benchPool.shutdownAll();
      benchPool.setMaxWorkersOverride(workerCount);

      // Warm up workers (loads ONNX model once per worker)
      await Promise.all(
        Array.from({ length: workerCount }, (_, wIdx) =>
          benchPool.synthesizeToFile({
            binPath,
            modelPath,
            outputFile: path.join(tmpDir, `warmup_${workerCount}_${wIdx}.wav`),
            text: 'Aquecimento rápido do modelo neural.',
            extraArgs: [],
          })
        )
      );

      let audioSec = 0;
      let cursor = 0;
      const runT0 = performance.now();
      const tasks = Array.from({ length: workerCount }, async (_, wIdx) => {
        while (true) {
          const idx = cursor++;
          if (idx >= BENCHMARK_SENTENCES.length) break;
          const outPath = path.join(tmpDir, `p_${workerCount}_${wIdx}_${idx}.wav`);
          await benchPool.synthesizeToFile({
            binPath,
            modelPath,
            outputFile: outPath,
            text: BENCHMARK_SENTENCES[idx],
            extraArgs: [],
          });
          audioSec += readWavFileHeaderFast(outPath, spec.sampleRateHz).durationSec;
        }
      });
      await Promise.all(tasks);
      const wallMs = Math.round(performance.now() - runT0);
      const snap = benchPool.getSnapshot();
      const multiplier = Number((audioSec / Math.max(0.001, wallMs / 1000)).toFixed(2));
      samples.push({
        workers: workerCount,
        audioSec: Number(audioSec.toFixed(2)),
        wallMs,
        multiplier,
        est10hMin: Number((600 / Math.max(0.1, multiplier)).toFixed(1)),
        est15hMin: Number((900 / Math.max(0.1, multiplier)).toFixed(1)),
        est20hMin: Number((1200 / Math.max(0.1, multiplier)).toFixed(1)),
        workerRssMb: Math.round(snap.totalPoolRssBytes / (1024 * 1024)),
        avgMsPerSegment: Math.round(wallMs / BENCHMARK_SENTENCES.length),
      });
    }
  } finally {
    await benchPool.destroy();
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }

  const winner = [...samples].sort((a, b) => b.multiplier - a.multiplier)[0];
  const speedupVsOneShot =
    baselineOneShotMultiplier && baselineOneShotMultiplier > 0 && winner
      ? Number((winner.multiplier / baselineOneShotMultiplier).toFixed(2))
      : null;

  const hardwareNote = hw.gpuAvailable
    ? `GPU ${hw.gpuName} detectada (build padrão Piper executa em CPU; CUDA/TensorRT requer ONNX Runtime GPU).`
    : `Execução CPU-only (${hw.cpuCores} núcleos${hw.hasAvx512 ? ', AVX-512' : hw.hasAvx2 ? ', AVX2' : ''}). Para 20h em menos de 20 min (60x), é necessário hardware GPU CUDA/DirectML ou CPU com 16+ núcleos.`;

  const report: PiperBenchmarkReport = {
    testedAt: new Date().toISOString(),
    voiceId: spec.id,
    segmentCount: BENCHMARK_SENTENCES.length,
    baselineOneShotMultiplier,
    samples,
    winnerWorkers: winner?.workers ?? 1,
    winnerMultiplier: winner?.multiplier ?? 0,
    speedupVsOneShot,
    hardwareNote,
  };

  setLastBenchmarkReport(report);
  saveSpeedModeConfig({
    calibratedWorkerCount: report.winnerWorkers,
    calibratedAt: report.testedAt,
    calibratedMultiplier: report.winnerMultiplier,
    calibratedVoiceId: report.voiceId,
  });

  return {
    ...report,
    targetEstimates: buildAudiobookTargetEstimates(report.winnerMultiplier),
  };
}
