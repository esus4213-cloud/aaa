import path from 'node:path';
import type {
  AudioContainerFormat,
  FragmentClassification,
  FragmentIntegrityState,
  FragmentRangeSummary,
} from '../types.ts';

export const KNOWN_AUDIO_EXTENSIONS = new Set([
  '.wav',
  '.wave',
  '.mp3',
  '.m4a',
  '.aac',
  '.ogg',
  '.oga',
  '.flac',
]);

const TEMP_FILE_PATTERNS = [
  /\.tmp$/i,
  /\.part$/i,
  /\.partial$/i,
  /\.crdownload$/i,
  /\.download$/i,
  /\.incomplete$/i,
  /\.bak$/i,
  /\.lock$/i,
  /\.aria2$/i,
  /~$/,
  /^~\$/,
];

const IGNORED_DIRECTORY_NAMES = new Set([
  'node_modules',
  '.git',
  '__macosx',
  '.trash',
  '$recycle.bin',
  'system volume information',
]);

export function shouldIgnoreDirectoryName(name: string): boolean {
  return IGNORED_DIRECTORY_NAMES.has(name.toLowerCase());
}

export function isTempOrPartialFilename(filename: string): boolean {
  const base = path.basename(filename);
  if (!base || base.startsWith('._')) return true;
  if (TEMP_FILE_PATTERNS.some((re) => re.test(base))) return true;
  if (/\.tmp[-_.]/i.test(base)) return true;
  return false;
}

export function getFormatFromExtension(filename: string): AudioContainerFormat {
  const ext = path.extname(filename).toLowerCase();
  if (ext === '.wav' || ext === '.wave') return 'wav';
  if (ext === '.mp3') return 'mp3';
  if (ext === '.m4a') return 'm4a';
  if (ext === '.aac') return 'aac';
  if (ext === '.ogg' || ext === '.oga') return 'ogg';
  if (ext === '.flac') return 'flac';
  return 'unknown';
}

/**
 * Inspects file header magic bytes to determine the real audio container format
 * rather than trusting the filename extension alone.
 */
export function detectAudioFormatFromMagicBytes(
  header: Buffer
): AudioContainerFormat {
  if (!header || header.length < 4) return 'unknown';

  // WAV / RIFF / RF64
  if (header.length >= 12) {
    const riff = header.subarray(0, 4).toString('ascii');
    const wave = header.subarray(8, 12).toString('ascii');
    if ((riff === 'RIFF' || riff === 'RF64') && wave === 'WAVE') {
      return 'wav';
    }
  }

  // FLAC
  if (header.subarray(0, 4).toString('ascii') === 'fLaC') {
    return 'flac';
  }

  // OGG
  if (header.subarray(0, 4).toString('ascii') === 'OggS') {
    return 'ogg';
  }

  // M4A / MP4 / ISOBMFF (ftyp at offset 4)
  if (header.length >= 12 && header.subarray(4, 8).toString('ascii') === 'ftyp') {
    const brand = header.subarray(8, 12).toString('ascii').toLowerCase();
    if (
      brand.startsWith('m4a') ||
      brand.startsWith('m4b') ||
      brand.startsWith('mp4') ||
      brand.startsWith('isom') ||
      brand.startsWith('iso') ||
      brand.startsWith('aac')
    ) {
      return 'm4a';
    }
  }

  // MP3 with ID3v2 tag
  if (header.length >= 10 && header.subarray(0, 3).toString('ascii') === 'ID3') {
    return 'mp3';
  }

  // Raw MPEG ADTS (AAC) vs MPEG Audio (MP3) frame sync
  if (header.length >= 2 && header[0] === 0xff && (header[1] & 0xe0) === 0xe0) {
    const layer = (header[1] >> 1) & 0x03;
    if (layer === 0) {
      return 'aac';
    }
    return 'mp3';
  }

  return 'unknown';
}

export interface ParsedFragmentIdentity {
  fragmentNumber: number | null;
  projectGroupKey: string;
  projectGroupLabel: string;
  orderSource: 'numeric_filename' | 'segment_id' | 'fallback_natural';
}

/**
 * Extracts a reliable numeric sequence ID and logical project prefix from
 * modern and legacy filenames without requiring users to rename files.
 *
 * Examples:
 * - "fragmento_000001.wav" -> 1, group "fragmento"
 * - "10.wav"               -> 10, group "sequencia_numerica"
 * - "audio_100.wav"        -> 100, group "audio"
 * - "parte_200.mp3"        -> 200, group "parte"
 * - "segmento_300.wav"     -> 300, group "segmento"
 * - "livroA_seg_0005.wav"  -> 5, group "livroa_seg"
 */
export function parseFragmentFilename(
  filename: string,
  relativeDir = ''
): ParsedFragmentIdentity {
  const ext = path.extname(filename);
  const stem = path.basename(filename, ext).trim();

  // Case 1: Pure numeric filename (e.g. "1.wav", "0010.wav", "150.mp3")
  const pureNum = /^(\d{1,9})$/.exec(stem);
  if (pureNum) {
    const cleanRel = relativeDir.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
    const key = cleanRel
      ? `dir:${cleanRel.toLowerCase()}`
      : 'sequencia_numerica';
    const label = cleanRel ? cleanRel : 'Sequência numérica';
    return {
      fragmentNumber: Number.parseInt(pureNum[1], 10),
      projectGroupKey: key,
      projectGroupLabel: label,
      orderSource: 'numeric_filename',
    };
  }

  // Case 2: Common segment/fragment markers (e.g. "livro_segmento_00042", "parte-007", "audio 100", "frag_012")
  const explicitSegmentMatch = /^(.*?)[_\-\s.](seg|segmento|segment|fragmento|fragment|frag|parte|part|pt|audio|chunk|cap_seg|clip)[_\-\s.]*(\d{1,9})$/i.exec(
    stem
  );
  if (explicitSegmentMatch) {
    const rawPrefix = explicitSegmentMatch[1]
      .replace(/[_\-\s.]+$/g, '')
      .trim();
    const kind = explicitSegmentMatch[2].toLowerCase();
    const num = Number.parseInt(explicitSegmentMatch[3], 10);
    const groupBase = rawPrefix ? rawPrefix : kind;
    return {
      fragmentNumber: num,
      projectGroupKey: normalizeGroupKey(groupBase),
      projectGroupLabel: groupBase,
      orderSource:
        kind === 'seg' || kind === 'segmento' || kind === 'segment'
          ? 'segment_id'
          : 'numeric_filename',
    };
  }

  // Case 3: Prefix directly followed by trailing number (e.g. "fragmento_000001", "audio_100", "parte200", "livroA-015")
  const trailingNum = /^(.*?)[_\-\s.]?(\d{1,9})$/.exec(stem);
  if (trailingNum) {
    const rawPrefix = trailingNum[1].replace(/[_\-\s.]+$/g, '').trim();
    const num = Number.parseInt(trailingNum[2], 10);
    const groupLabel = rawPrefix || 'Sem prefixo';
    return {
      fragmentNumber: num,
      projectGroupKey: normalizeGroupKey(groupLabel),
      projectGroupLabel: groupLabel,
      orderSource: 'numeric_filename',
    };
  }

  // Case 4: Any embedded numeric token (fallback)
  const anyNum = /(\d{1,9})/.exec(stem);
  if (anyNum) {
    const cleanedLabel = stem
      .replace(anyNum[1], '')
      .replace(/[_\-\s.]+/g, ' ')
      .trim() || 'Outros';
    return {
      fragmentNumber: Number.parseInt(anyNum[1], 10),
      projectGroupKey: normalizeGroupKey(cleanedLabel),
      projectGroupLabel: cleanedLabel,
      orderSource: 'fallback_natural',
    };
  }

  return {
    fragmentNumber: null,
    projectGroupKey: 'sem_numero',
    projectGroupLabel: 'Arquivos sem numeração',
    orderSource: 'fallback_natural',
  };
}

function normalizeGroupKey(raw: string): string {
  const normalized = raw
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');
  return normalized || 'geral';
}

/** Natural numeric comparison ("2" before "10", never lexicographic "10" before "2"). */
export function compareNaturalStrings(a: string, b: string): number {
  return a.localeCompare(b, 'pt-BR', { numeric: true, sensitivity: 'base' });
}

/** Standardized zero-padded fragment filename: e.g. fragmento_000001.wav */
export function formatStandardFragmentFilename(
  fragmentNumber: number,
  extension: string,
  padDigits = 6
): string {
  const cleanExt = extension.startsWith('.') ? extension.toLowerCase() : `.${extension.toLowerCase()}`;
  const digits = Math.max(padDigits, String(fragmentNumber).length);
  const padded = String(Math.max(0, Math.floor(fragmentNumber))).padStart(digits, '0');
  return `fragmento_${padded}${cleanExt}`;
}

/**
 * Compresses per-number classifications into readable contiguous ranges
 * such as "1–100: completos", "151: ausente", "201: corrompido".
 */
export function buildContiguousRanges(
  entries: Array<{ number: number; status: FragmentClassification }>
): FragmentRangeSummary[] {
  if (entries.length === 0) return [];
  const sorted = [...entries].sort((a, b) => a.number - b.number);
  const ranges: FragmentRangeSummary[] = [];

  let curStart = sorted[0].number;
  let curEnd = sorted[0].number;
  let curStatus = sorted[0].status;

  const statusLabel = (status: FragmentClassification, count: number): string => {
    switch (status) {
      case 'completo':
        return count === 1 ? 'completo' : 'completos';
      case 'ausente':
        return count === 1 ? 'ausente' : 'ausentes';
      case 'corrompido':
        return count === 1 ? 'corrompido' : 'corrompidos';
      case 'incompleto':
        return count === 1 ? 'incompleto' : 'incompletos';
      case 'duplicado':
        return count === 1 ? 'duplicado' : 'duplicados';
      case 'recuperavel':
        return count === 1 ? 'recuperável' : 'recuperáveis';
      case 'em_validacao':
        return 'em validação';
      case 'aguardando_processamento':
        return 'aguardando processamento';
    }
  };

  const pushRange = (start: number, end: number, status: FragmentClassification) => {
    const count = end - start + 1;
    const span = start === end ? `${start}` : `${start}–${end}`;
    ranges.push({
      startNumber: start,
      endNumber: end,
      count,
      status,
      label: `${span}: ${statusLabel(status, count)}`,
    });
  };

  for (let i = 1; i < sorted.length; i++) {
    const item = sorted[i];
    if (item.status === curStatus && item.number === curEnd + 1) {
      curEnd = item.number;
    } else {
      pushRange(curStart, curEnd, curStatus);
      curStart = item.number;
      curEnd = item.number;
      curStatus = item.status;
    }
  }
  pushRange(curStart, curEnd, curStatus);
  return ranges;
}

export interface WavHeaderInspectResult {
  valid: boolean;
  integrityState: FragmentIntegrityState;
  sampleRate: number | null;
  channels: number | null;
  bitsPerSample: number | null;
  durationSec: number | null;
  dataSizeBytes: number | null;
  repairableHeader: boolean;
  reason: string | null;
}

/**
 * Pure-JS streaming-safe WAV (RIFF / RF64) header inspector that checks
 * truncation, empty files, bad headers, and extracts exact duration, sample
 * rate, and channels even when FFmpeg/FFprobe is NOT installed.
 */
export function inspectWavHeaderFromChunk(
  header: Buffer,
  actualFileSizeBytes: number
): WavHeaderInspectResult {
  if (actualFileSizeBytes === 0) {
    return {
      valid: false,
      integrityState: 'empty',
      sampleRate: null,
      channels: null,
      bitsPerSample: null,
      durationSec: 0,
      dataSizeBytes: 0,
      repairableHeader: false,
      reason: 'Arquivo WAV vazio (0 bytes).',
    };
  }
  if (header.length < 44) {
    return {
      valid: false,
      integrityState: 'corrupt_header',
      sampleRate: null,
      channels: null,
      bitsPerSample: null,
      durationSec: null,
      dataSizeBytes: null,
      repairableHeader: false,
      reason: 'Cabeçalho WAV muito curto ou corrompido (< 44 bytes).',
    };
  }

  const riff = header.subarray(0, 4).toString('ascii');
  const wave = header.subarray(8, 12).toString('ascii');
  if ((riff !== 'RIFF' && riff !== 'RF64') || wave !== 'WAVE') {
    return {
      valid: false,
      integrityState: 'corrupt_header',
      sampleRate: null,
      channels: null,
      bitsPerSample: null,
      durationSec: null,
      dataSizeBytes: null,
      repairableHeader: false,
      reason: 'Assinatura RIFF/WAVE ausente ou inválida.',
    };
  }

  let offset = 12;
  let audioFormat: number | null = null;
  let channels: number | null = null;
  let sampleRate: number | null = null;
  let byteRate: number | null = null;
  let bitsPerSample: number | null = null;
  let dataChunkSize: number | null = null;
  let dataOffset: number | null = null;
  let rf64DataSize: bigint | null = null;

  while (offset + 8 <= header.length) {
    const chunkId = header.subarray(offset, offset + 4).toString('ascii');
    const chunkSize = header.readUInt32LE(offset + 4);
    const payloadStart = offset + 8;

    if (chunkId === 'ds64' && payloadStart + 24 <= header.length) {
      rf64DataSize = header.readBigUInt64LE(payloadStart + 8);
    } else if (chunkId === 'fmt ' && payloadStart + 16 <= header.length) {
      audioFormat = header.readUInt16LE(payloadStart);
      channels = header.readUInt16LE(payloadStart + 2);
      sampleRate = header.readUInt32LE(payloadStart + 4);
      byteRate = header.readUInt32LE(payloadStart + 8);
      bitsPerSample = header.readUInt16LE(payloadStart + 14);
    } else if (chunkId === 'data') {
      dataOffset = payloadStart;
      dataChunkSize =
        riff === 'RF64' && chunkSize === 0xffffffff && rf64DataSize !== null
          ? Number(rf64DataSize)
          : chunkSize;
      break;
    }

    const paddedSize = chunkSize + (chunkSize % 2);
    if (paddedSize < 0) break;
    offset = payloadStart + paddedSize;
    if (offset > header.length) break;
  }

  if (
    channels === null ||
    sampleRate === null ||
    byteRate === null ||
    dataOffset === null ||
    dataChunkSize === null ||
    channels <= 0 ||
    sampleRate <= 0 ||
    byteRate <= 0
  ) {
    return {
      valid: false,
      integrityState: 'corrupt_header',
      sampleRate,
      channels,
      bitsPerSample,
      durationSec: null,
      dataSizeBytes: null,
      repairableHeader: false,
      reason: 'Subchunks obrigatórios fmt/data ausentes ou inválidos.',
    };
  }

  const actualPayloadBytes = Math.max(0, actualFileSizeBytes - dataOffset);
  if (actualPayloadBytes === 0) {
    return {
      valid: false,
      integrityState: 'header_only',
      sampleRate,
      channels,
      bitsPerSample,
      durationSec: 0,
      dataSizeBytes: 0,
      repairableHeader: false,
      reason: 'Arquivo WAV contém apenas cabeçalho, sem dados de áudio.',
    };
  }

  // Declared RIFF data size exceeds real file size => truncated write!
  // Allow tiny 4-byte rounding slack for trailing pad bytes.
  const isTruncated =
    dataChunkSize > 0 &&
    dataChunkSize !== 0xffffffff &&
    actualPayloadBytes + 4 < dataChunkSize;

  // Placeholder 0 or 0xFFFFFFFF size with real PCM data => repairable header copy
  const isPlaceholderSize =
    (dataChunkSize === 0 || (riff === 'RIFF' && dataChunkSize === 0xffffffff)) &&
    actualPayloadBytes > 0;

  if (isTruncated) {
    const partialDur = Number((actualPayloadBytes / byteRate).toFixed(3));
    return {
      valid: false,
      integrityState: 'truncated',
      sampleRate,
      channels,
      bitsPerSample,
      durationSec: partialDur,
      dataSizeBytes: actualPayloadBytes,
      repairableHeader: audioFormat === 1 && actualPayloadBytes > byteRate * 0.05,
      reason: `WAV truncado: cabeçalho declara ${dataChunkSize} bytes de áudio, mas há apenas ${actualPayloadBytes} bytes no disco.`,
    };
  }

  if (isPlaceholderSize) {
    const estDur = Number((actualPayloadBytes / byteRate).toFixed(3));
    return {
      valid: false,
      integrityState: 'corrupt_header',
      sampleRate,
      channels,
      bitsPerSample,
      durationSec: estDur,
      dataSizeBytes: actualPayloadBytes,
      repairableHeader: audioFormat === 1 && actualPayloadBytes > 0,
      reason: 'Cabeçalho WAV sem tamanho final registrado (gravação possivelmente interrompida).',
    };
  }

  const effectiveDataBytes = Math.min(dataChunkSize, actualPayloadBytes);
  const durationSec = Number((effectiveDataBytes / byteRate).toFixed(3));
  if (durationSec < 0.05) {
    return {
      valid: false,
      integrityState: 'unexpected_duration',
      sampleRate,
      channels,
      bitsPerSample,
      durationSec,
      dataSizeBytes: effectiveDataBytes,
      repairableHeader: false,
      reason: `Duração inesperadamente curta (${durationSec.toFixed(3)}s).`,
    };
  }

  return {
    valid: true,
    integrityState: 'verified',
    sampleRate,
    channels,
    bitsPerSample,
    durationSec,
    dataSizeBytes: effectiveDataBytes,
    repairableHeader: false,
    reason: null,
  };
}
