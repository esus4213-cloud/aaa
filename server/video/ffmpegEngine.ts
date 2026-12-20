import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { probeExactAudioDurationSec } from '../audio/mp3Assembler.ts';
import {
  FfmpegUnavailableError,
  getFfmpegDiagnostics,
  runFfmpeg,
  runFfprobe,
  spawnFfmpegManaged,
  withHeavyFfmpegLock,
} from '../media/ffmpegResolver.ts';
import type {
  VideoAspectRatio,
  VideoCapabilitiesSnapshot,
  VideoCoverRecord,
  VideoFramingMode,
  VideoOverlayOptions,
  VideoResolution,
  VideoVisualStyle,
} from '../types.ts';
import { sliceAssSubtitlesForChunk } from './subtitleGenerator.ts';

const MAX_COVER_BYTES = 25 * 1024 * 1024; // 25 MB
const MAX_COVER_DIMENSION = 12000;

export const VIDEO_DIMENSIONS: Record<
  VideoResolution,
  Record<VideoAspectRatio, { width: number; height: number }>
> = {
  '720p': {
    '16:9': { width: 1280, height: 720 },
    '9:16': { width: 720, height: 1280 },
    '1:1': { width: 720, height: 720 },
  },
  '1080p': {
    '16:9': { width: 1920, height: 1080 },
    '9:16': { width: 1080, height: 1920 },
    '1:1': { width: 1080, height: 1080 },
  },
};

export function resolveVideoDimensions(
  aspectRatio: VideoAspectRatio,
  resolution: VideoResolution
): { width: number; height: number } {
  return VIDEO_DIMENSIONS[resolution]?.[aspectRatio] ?? VIDEO_DIMENSIONS['720p']['16:9'];
}

function findAvailableFontPath(): string | null {
  const candidates = [
    '/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf',
    '/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf',
    '/usr/share/fonts/truetype/dejavu/DejaVuSerif-Bold.ttf',
    '/usr/share/fonts/truetype/liberation/LiberationSans-Bold.ttf',
    '/usr/share/fonts/truetype/noto/NotoSans-Bold.ttf',
    'C:\\Windows\\Fonts\\arialbd.ttf',
    'C:\\Windows\\Fonts\\arial.ttf',
  ];
  for (const font of candidates) {
    try {
      fs.accessSync(font, fs.constants.R_OK);
      return font;
    } catch {
      continue;
    }
  }
  return null;
}

export async function getVideoCapabilities(videosRootDir: string): Promise<VideoCapabilitiesSnapshot> {
  const diag = await getFfmpegDiagnostics(false);
  const ffmpegPath = diag.found ? diag.executablePath : null;
  const ffprobePath = diag.ffprobeFound ? diag.ffprobePath : null;

  let ffmpegVersion: string | null = diag.version ?? null;
  let libx264 = false;
  let aac = false;
  let jpeg = false;
  let png = false;
  let webp = false;
  let drawtext = false;
  let gblur = false;
  let scale = false;
  let pad = false;
  let crop = false;
  let overlay = false;

  if (ffmpegPath) {
    try {
      const [verRes, encRes, decRes, fltRes] = await Promise.all([
        runFfmpeg(['-version']),
        runFfmpeg(['-hide_banner', '-encoders']),
        runFfmpeg(['-hide_banner', '-decoders']),
        runFfmpeg(['-hide_banner', '-filters']),
      ]);

      ffmpegVersion = verRes.stdout.split('\n')[0]?.trim() || ffmpegVersion;

      const enc = encRes.stdout;
      libx264 = /\blibx264\b/.test(enc);
      aac = /\baac\b/.test(enc);

      const dec = decRes.stdout;
      jpeg = /\bmjpeg\b/.test(dec);
      png = /\bpng\b/.test(dec);
      webp = /\bwebp\b/.test(dec);

      const flt = fltRes.stdout;
      drawtext = /\bdrawtext\b/.test(flt);
      gblur = /\bgblur\b/.test(flt) || /\bboxblur\b/.test(flt);
      scale = /\bscale\b/.test(flt);
      pad = /\bpad\b/.test(flt);
      crop = /\bcrop\b/.test(flt);
      overlay = /\boverlay\b/.test(flt);
    } catch {
      // Keep flags false if FFmpeg fails capability inspection
    }
  }

  const fontPath = findAvailableFontPath();

  let freeBytes = 0;
  let totalBytes = 0;
  try {
    fs.mkdirSync(videosRootDir, { recursive: true });
    const stats = fs.statfsSync(videosRootDir);
    const bsize = Number(stats.bsize || 4096);
    freeBytes = Number(stats.bavail || 0) * bsize;
    totalBytes = Number(stats.blocks || 0) * bsize;
  } catch {
    freeBytes = 0;
    totalBytes = 0;
  }

  const totalRamBytes = os.totalmem();
  const freeRamBytes = os.freemem();

  const supportedFormats: Array<'jpg' | 'jpeg' | 'png' | 'webp'> = [];
  if (jpeg) supportedFormats.push('jpg', 'jpeg');
  if (png) supportedFormats.push('png');
  if (webp) supportedFormats.push('webp');

  const baseVideoCapable = Boolean(ffmpegPath && ffprobePath && libx264 && aac && scale && pad && crop);
  const allow1080p = baseVideoCapable && totalRamBytes >= 1.5 * 1024 * 1024 * 1024;
  const allow720p = baseVideoCapable;

  const usableDiskForVideo = Math.max(0, freeBytes - 250 * 1024 * 1024);
  const hoursByDisk720p = Math.floor(usableDiskForVideo / (90 * 1024 * 1024));
  const hoursByDisk1080p = Math.floor(usableDiskForVideo / (125 * 1024 * 1024));

  const recommendedMaxHours720p = Math.max(1, Math.min(80, hoursByDisk720p || 1));
  const recommendedMaxHours1080p = allow1080p
    ? Math.max(1, Math.min(80, hoursByDisk1080p || 1))
    : 0;

  const hostingLimitations: string[] = [
    `Memória do servidor: ${(totalRamBytes / (1024 ** 3)).toFixed(1)} GiB RAM total (${(freeRamBytes / (1024 ** 2)).toFixed(0)} MB disponíveis agora). Obras longas (até 80h) usam renderização em blocos com retomada automática e baixa pegada de RAM (-threads 2).`,
    `Armazenamento disponível para vídeos: ${(freeBytes / (1024 ** 3)).toFixed(1)} GiB livres. Cada hora de audiolivro em MP4 (128 kbps AAC + capa estática H.264) consome ~55 a 95 MB.`,
    'Estilos animados ou visualizador de áudio consomem mais CPU que capa estática; para vídeos acima de 20h, prefira 720p com capa estática ou cartão editorial.',
  ];

  if (!webp) {
    hostingLimitations.push('Decodificador WEBP indisponível nesta compilação do FFmpeg; envie capas em JPG ou PNG.');
  }
  if (!drawtext || !fontPath) {
    hostingLimitations.push('Sobreposição de texto em vídeo indisponível (drawtext ou fonte ausente); apenas capa pura será renderizada.');
  }

  let statusMessage = 'Motor FFmpeg pronto para gerar vídeos MP4 (H.264 + AAC) com capa estática.';
  if (!ffmpegPath || !ffprobePath) {
    statusMessage = 'FFmpeg ou FFprobe não encontrado no ambiente do servidor.';
  } else if (!libx264 || !aac) {
    statusMessage = 'Codecs obrigatórios libx264 ou aac indisponíveis no FFmpeg.';
  } else if (freeBytes < 150 * 1024 * 1024) {
    statusMessage = 'Espaço em disco insuficiente para renderização de vídeos MP4.';
  }

  return {
    ffmpegAvailable: Boolean(ffmpegPath),
    ffprobeAvailable: Boolean(ffprobePath),
    ffmpegPath,
    ffprobePath,
    ffmpegVersion,
    encoders: { libx264, aac },
    decoders: { jpeg, png, webp },
    filters: { drawtext, gblur, scale, pad, crop, overlay },
    fontPath,
    supportedFormats,
    supportedAspectRatios: ['16:9', '9:16', '1:1'],
    supportedResolutions: [
      {
        id: '720p',
        label: '720p HD',
        available: allow720p,
        reason: allow720p ? undefined : 'Requer FFmpeg com libx264 e aac.',
        dimensions: VIDEO_DIMENSIONS['720p'],
      },
      {
        id: '1080p',
        label: '1080p Full HD',
        available: allow1080p,
        reason: allow1080p
          ? undefined
          : 'Memória ou codecs insuficientes neste servidor para 1080p.',
        dimensions: VIDEO_DIMENSIONS['1080p'],
      },
    ],
    storage: {
      videosRoot: videosRootDir,
      freeBytes,
      totalBytes,
    },
    memory: {
      totalRamBytes,
      freeRamBytes,
      recommendedMaxHours1080p,
      recommendedMaxHours720p,
    },
    hostingLimitations,
    ready: baseVideoCapable && freeBytes >= 150 * 1024 * 1024,
    statusMessage,
  };
}

function detectImageFormatByMagic(
  buf: Buffer
): { ext: 'jpg' | 'png' | 'webp'; mimeType: string } | null {
  if (buf.length < 16) return null;
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return { ext: 'jpg', mimeType: 'image/jpeg' };
  }
  if (
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47 &&
    buf[4] === 0x0d &&
    buf[5] === 0x0a &&
    buf[6] === 0x1a &&
    buf[7] === 0x0a
  ) {
    return { ext: 'png', mimeType: 'image/png' };
  }
  if (
    buf.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buf.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return { ext: 'webp', mimeType: 'image/webp' };
  }
  return null;
}

export async function validateAndSaveCover(params: {
  buffer: Buffer;
  originalFilename: string;
  coversDir: string;
  capabilities: VideoCapabilitiesSnapshot;
}): Promise<VideoCoverRecord> {
  const { buffer, originalFilename, coversDir, capabilities } = params;

  if (!buffer || buffer.length < 32) {
    throw new Error('Arquivo de imagem vazio ou inválido.');
  }
  if (buffer.length > MAX_COVER_BYTES) {
    throw new Error('A imagem de capa excede o limite máximo de 25 MB.');
  }

  const detected = detectImageFormatByMagic(buffer);
  if (!detected) {
    throw new Error('Formato de imagem não suportado. Envie JPG, JPEG, PNG ou WEBP válido.');
  }

  if (detected.ext === 'webp' && !capabilities.decoders.webp) {
    throw new Error('O FFmpeg deste servidor não suporta WEBP. Envie a capa em JPG ou PNG.');
  }
  if (detected.ext === 'png' && !capabilities.decoders.png) {
    throw new Error('O FFmpeg deste servidor não suporta PNG.');
  }
  if (detected.ext === 'jpg' && !capabilities.decoders.jpeg) {
    throw new Error('O FFmpeg deste servidor não suporta JPG/JPEG.');
  }

  fs.mkdirSync(coversDir, { recursive: true });
  const coverId = `cov_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;
  const targetPath = path.join(coversDir, `${coverId}.${detected.ext}`);
  const tmpPath = `${targetPath}.tmp-${process.pid}-${Date.now()}`;

  try {
    fs.writeFileSync(tmpPath, buffer);
    const { stdout } = await runFfprobe([
      '-v',
      'error',
      '-select_streams',
      'v:0',
      '-show_entries',
      'stream=codec_name,width,height',
      '-of',
      'json',
      tmpPath,
    ]);
    const parsed = JSON.parse(stdout) as {
      streams?: Array<{ codec_name?: string; width?: number; height?: number }>;
    };
    const stream = parsed.streams?.[0];
    const width = Number(stream?.width ?? 0);
    const height = Number(stream?.height ?? 0);

    if (!stream || !Number.isFinite(width) || !Number.isFinite(height) || width < 64 || height < 64) {
      throw new Error('Imagem inválida ou resolução menor que 64x64 pixels.');
    }
    if (width > MAX_COVER_DIMENSION || height > MAX_COVER_DIMENSION) {
      throw new Error(`Dimensões da imagem (${width}x${height}) excedem o limite de ${MAX_COVER_DIMENSION}px.`);
    }

    fs.renameSync(tmpPath, targetPath);
    const sha256 = crypto.createHash('sha256').update(buffer).digest('hex');

    return {
      id: coverId,
      originalFilename: path.basename(originalFilename || `capa.${detected.ext}`).slice(0, 160),
      mimeType: detected.mimeType,
      filePath: targetPath,
      sizeBytes: buffer.length,
      width,
      height,
      sha256,
      createdAt: new Date().toISOString(),
    };
  } catch (err) {
    if (fs.existsSync(tmpPath)) {
      try {
        fs.unlinkSync(tmpPath);
      } catch {
        // ignore
      }
    }
    throw err;
  }
}

export function estimateVideoOutputSizeBytes(durationSec: number, resolution: VideoResolution): number {
  const safeDuration = Math.max(1, durationSec);
  const bytesPerSec = resolution === '1080p' ? 26 * 1024 : 22 * 1024;
  return Math.round(safeDuration * bytesPerSec + 512 * 1024);
}

export async function probeAudioDurationSec(
  mp3Path: string,
  _ffprobePath = 'ffprobe'
): Promise<number> {
  if (!mp3Path || !fs.existsSync(mp3Path)) {
    throw new Error('Arquivo MP3 de origem não encontrado.');
  }
  const info = await probeExactAudioDurationSec(mp3Path);
  if (!Number.isFinite(info.durationSec) || info.durationSec <= 0.1) {
    throw new Error('Duração inválida no MP3 de origem.');
  }
  return info.durationSec;
}

function escapeFfmpegPathValue(filePath: string): string {
  return filePath
    .replace(/\\/g, '\\\\')
    .replace(/:/g, '\\:')
    .replace(/'/g, "\\'");
}

export async function verifyFinalMp4(params: {
  mp4Path: string;
  expectedDurationSec: number;
  expectedWidth: number;
  expectedHeight: number;
  ffmpegPath?: string;
  ffprobePath?: string;
}): Promise<{
  sizeBytes: number;
  durationSec: number;
  videoCodec: string;
  audioCodec: string;
  pixelFormat: string;
  width: number;
  height: number;
}> {
  const {
    mp4Path,
    expectedDurationSec,
    expectedWidth,
    expectedHeight,
  } = params;

  if (!mp4Path || !fs.existsSync(mp4Path)) {
    throw new Error('Arquivo MP4 final não encontrado após a renderização.');
  }
  const stat = fs.statSync(mp4Path);
  if (!stat.isFile() || stat.size < 1024) {
    throw new Error('Arquivo MP4 gerado está vazio ou corrompido.');
  }

  const { stdout } = await runFfprobe([
    '-v',
    'error',
    '-show_entries',
    'format=duration,size,format_name:stream=codec_type,codec_name,pix_fmt,width,height,duration',
    '-of',
    'json',
    mp4Path,
  ]);

  const probe = JSON.parse(stdout) as {
    format?: { duration?: string; format_name?: string };
    streams?: Array<{
      codec_type?: string;
      codec_name?: string;
      pix_fmt?: string;
      width?: number;
      height?: number;
      duration?: string;
    }>;
  };

  const vStream = probe.streams?.find((s) => s.codec_type === 'video');
  const aStream = probe.streams?.find((s) => s.codec_type === 'audio');

  if (!vStream || vStream.codec_name !== 'h264') {
    throw new Error(`Stream de vídeo inválido no MP4 (${vStream?.codec_name ?? 'ausente'}). Esperado h264.`);
  }
  if (!aStream || aStream.codec_name !== 'aac') {
    throw new Error(`Stream de áudio inválido no MP4 (${aStream?.codec_name ?? 'ausente'}). Esperado aac.`);
  }
  if (vStream.pix_fmt !== 'yuv420p') {
    throw new Error(`Formato de pixel incompatível (${vStream.pix_fmt ?? 'ausente'}). Esperado yuv420p.`);
  }
  if (Number(vStream.width) !== expectedWidth || Number(vStream.height) !== expectedHeight) {
    throw new Error(
      `Resolução final divergente (${vStream.width}x${vStream.height}). Esperado ${expectedWidth}x${expectedHeight}.`
    );
  }

  const mp4Duration = Number(probe.format?.duration ?? 0);
  const videoDuration = Number(vStream.duration ?? mp4Duration);
  const audioDuration = Number(aStream.duration ?? mp4Duration);
  if (!Number.isFinite(mp4Duration) || mp4Duration < 0.2) {
    throw new Error('Duração final do MP4 inválida.');
  }

  const avDiff = Math.abs(videoDuration - audioDuration);
  if (avDiff > 0.30) {
    throw new Error(
      `Dessincronia entre vídeo e áudio no MP4 final (vídeo=${videoDuration.toFixed(2)}s vs áudio=${audioDuration.toFixed(2)}s).`
    );
  }

  if (
    Math.abs(mp4Duration - expectedDurationSec) > 0.45 ||
    Math.abs(videoDuration - expectedDurationSec) > 0.45 ||
    Math.abs(audioDuration - expectedDurationSec) > 0.45
  ) {
    throw new Error(
      `Duração do vídeo MP4 (${mp4Duration.toFixed(2)}s, v=${videoDuration.toFixed(2)}s, a=${audioDuration.toFixed(2)}s) diverge da narração (${expectedDurationSec.toFixed(2)}s).`
    );
  }

  const verifyArgs =
    mp4Duration <= 600
      ? ['-v', 'error', '-i', mp4Path, '-f', 'null', '-']
      : ['-v', 'error', '-i', mp4Path, '-c', 'copy', '-f', 'null', '-'];

  await runFfmpeg(verifyArgs, {
    maxBuffer: 4 * 1024 * 1024,
  });

  // Ensure moov atom is near the start of the MP4 (+faststart) so browser <video> playback initializes fast
  let moovCheckFd: number | null = null;
  try {
    moovCheckFd = fs.openSync(mp4Path, 'r');
    const headSlice = Buffer.alloc(Math.min(262_144, stat.size));
    const readLen = fs.readSync(moovCheckFd, headSlice, 0, headSlice.length, 0);
    const headBuf = headSlice.subarray(0, readLen);
    const moovIdx = headBuf.indexOf(Buffer.from('moov'));
    const mdatIdx = headBuf.indexOf(Buffer.from('mdat'));
    if (moovIdx <= 0 || (mdatIdx !== -1 && moovIdx > mdatIdx)) {
      throw new Error('Cabeçalho MP4 (+faststart / moov) não posicionado no início para streaming.');
    }
  } finally {
    if (moovCheckFd !== null) {
      try {
        fs.closeSync(moovCheckFd);
      } catch {
        // ignore
      }
    }
  }

  return {
    sizeBytes: stat.size,
    durationSec: mp4Duration,
    videoCodec: vStream.codec_name,
    audioCodec: aStream.codec_name,
    pixelFormat: vStream.pix_fmt,
    width: Number(vStream.width),
    height: Number(vStream.height),
  };
}

export function verifyDownloadReadyMp4(mp4Path: string):
  | { ok: true; sizeBytes: number }
  | { ok: false; code: 'NOT_FOUND' | 'FORBIDDEN' | 'INVALID'; reason: string } {
  if (!mp4Path || !fs.existsSync(mp4Path)) {
    return {
      ok: false,
      code: 'NOT_FOUND',
      reason: 'Arquivo MP4 final não encontrado no armazenamento.',
    };
  }

  try {
    fs.accessSync(mp4Path, fs.constants.R_OK);
  } catch {
    return {
      ok: false,
      code: 'FORBIDDEN',
      reason: 'Sem permissão de leitura para entregar o arquivo MP4.',
    };
  }

  let stat: fs.Stats;
  try {
    stat = fs.statSync(mp4Path);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    return {
      ok: false,
      code: code === 'EACCES' || code === 'EPERM' ? 'FORBIDDEN' : 'NOT_FOUND',
      reason: 'Não foi possível ler os atributos do arquivo MP4.',
    };
  }

  if (!stat.isFile() || stat.size < 1024) {
    return {
      ok: false,
      code: 'INVALID',
      reason: 'Arquivo MP4 está vazio ou incompleto.',
    };
  }

  let fd: number | null = null;
  try {
    fd = fs.openSync(mp4Path, 'r');
    const head = Buffer.alloc(Math.min(64, stat.size));
    const bytesRead = fs.readSync(fd, head, 0, head.length, 0);
    if (bytesRead < 12 || head.subarray(4, 8).toString('ascii') !== 'ftyp') {
      return {
        ok: false,
        code: 'INVALID',
        reason: 'Cabeçalho MP4 (ftyp) inválido detectado na verificação.',
      };
    }
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    return {
      ok: false,
      code: code === 'EACCES' || code === 'EPERM' ? 'FORBIDDEN' : 'INVALID',
      reason: 'Falha ao ler cabeçalho do arquivo MP4.',
    };
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore
      }
    }
  }

  return { ok: true, sizeBytes: stat.size };
}

interface StylePalette {
  bgColor: string;
  accentColor: string;
  tintColor: string;
  waveColor: string;
  label: string;
  isAnimatedPan: boolean;
  isVisualizer: boolean;
}

function resolveStylePalette(
  visualStyle: VideoVisualStyle = 'static_cover',
  genre?: string | null
): StylePalette {
  const g = (genre || '').toLowerCase();
  let bgColor = '#0b0e14';
  let accentColor = '#f59e0b';
  let tintColor = 'black@0.0';
  let waveColor = '#f59e0b@0.85';
  let label = genre?.trim() || 'Audiolivro';

  if (visualStyle === 'terror_horror' || g.includes('terror') || g.includes('horror') || g.includes('lovecraft')) {
    bgColor = '#07070c';
    accentColor = '#dc2626';
    tintColor = '#450a0a@0.14';
    waveColor = '#ef4444@0.88';
    label = genre?.trim() || 'Terror & Suspense';
  } else if (visualStyle === 'fantasy_adventure' || g.includes('fantas') || g.includes('aventur')) {
    bgColor = '#08111f';
    accentColor = '#f59e0b';
    tintColor = '#0c4a6e@0.12';
    waveColor = '#fbbf24@0.88';
    label = genre?.trim() || 'Fantasia & Aventura';
  } else if (visualStyle === 'romance_drama' || g.includes('romanc') || g.includes('drama')) {
    bgColor = '#170a14';
    accentColor = '#f43f5e';
    tintColor = '#881337@0.12';
    waveColor = '#fb7185@0.88';
    label = genre?.trim() || 'Romance & Drama';
  } else if (visualStyle === 'documental' || g.includes('doc') || g.includes('hist') || g.includes('biograf')) {
    bgColor = '#0d1522';
    accentColor = '#38bdf8';
    tintColor = '#0f172a@0.12';
    waveColor = '#38bdf8@0.88';
    label = genre?.trim() || 'Documental';
  } else if (visualStyle === 'atmospheric' || g.includes('mister') || g.includes('suspens')) {
    bgColor = '#0a0f1d';
    accentColor = '#818cf8';
    tintColor = '#1e1b4b@0.15';
    waveColor = '#818cf8@0.88';
    label = genre?.trim() || 'Atmosférico';
  } else if (visualStyle === 'cinematic') {
    bgColor = '#09090b';
    accentColor = '#eab308';
    tintColor = '#18181b@0.12';
    waveColor = '#facc15@0.88';
    label = genre?.trim() || 'Cinematográfico';
  }

  return {
    bgColor,
    accentColor,
    tintColor,
    waveColor,
    label,
    isAnimatedPan:
      visualStyle === 'animated_cover' ||
      visualStyle === 'atmospheric' ||
      visualStyle === 'fantasy_adventure' ||
      visualStyle === 'terror_horror' ||
      visualStyle === 'romance_drama' ||
      visualStyle === 'cinematic',
    isVisualizer: visualStyle === 'audio_visualizer',
  };
}

export async function generateDefaultBookCoverPng(params: {
  coversDir: string;
  title: string;
  author?: string;
  genre?: string | null;
  visualStyle?: VideoVisualStyle;
  capabilities: VideoCapabilitiesSnapshot;
}): Promise<VideoCoverRecord> {
  const { coversDir, title, author, genre, visualStyle, capabilities } = params;
  if (!capabilities.ffmpegPath) {
    throw new Error('FFmpeg indisponível para gerar capa editorial padrão.');
  }
  const palette = resolveStylePalette(visualStyle, genre);
  fs.mkdirSync(coversDir, { recursive: true });
  const tmpDir = path.join(coversDir, `tmp_auto_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`);
  fs.mkdirSync(tmpDir, { recursive: true });
  const rawPngPath = path.join(tmpDir, 'auto_cover.png');

  try {
    const safeTitle = (title || 'Audiolivro').trim().slice(0, 72);
    const wrappedTitle = safeTitle.replace(/(.{1,24})(\s+|$)/g, '$1\n').trim();
    const safeAuthor = (author || 'Edição Voz de Epona').trim().slice(0, 56);
    const safeGenre = palette.label.slice(0, 36).toUpperCase();

    const titleFile = path.join(tmpDir, 'title.txt');
    const authorFile = path.join(tmpDir, 'author.txt');
    const genreFile = path.join(tmpDir, 'genre.txt');
    fs.writeFileSync(titleFile, wrappedTitle, 'utf8');
    fs.writeFileSync(authorFile, safeAuthor, 'utf8');
    fs.writeFileSync(genreFile, safeGenre, 'utf8');

    const chains: string[] = [
      `color=c=${palette.bgColor}:s=1080x1080:d=1[bg]`,
      `[bg]drawbox=x=56:y=56:w=968:h=968:color=${palette.accentColor}@0.35:t=4[frame]`,
      `[frame]drawbox=x=92:y=92:w=896:h=896:color=#111827@0.55:t=fill[card]`,
      `[card]drawbox=x=140:y=220:w=160:h=6:color=${palette.accentColor}:t=fill[bar]`,
    ];

    if (capabilities.filters.drawtext && capabilities.fontPath) {
      const font = escapeFfmpegPathValue(capabilities.fontPath);
      chains.push(
        `[bar]drawtext=fontfile='${font}':textfile='${escapeFfmpegPathValue(genreFile)}':reload=0:fontsize=26:fontcolor=${palette.accentColor}:x=140:y=168[t1]`,
        `[t1]drawtext=fontfile='${font}':textfile='${escapeFfmpegPathValue(titleFile)}':reload=0:fontsize=56:fontcolor=#f8fafc:line_spacing=14:x=140:y=290:shadowcolor=black@0.8:shadowx=2:shadowy=2[t2]`,
        `[t2]drawtext=fontfile='${font}':textfile='${escapeFfmpegPathValue(authorFile)}':reload=0:fontsize=32:fontcolor=#cbd5e1:x=140:y=840[vout]`
      );
    } else {
      chains.push(`[bar]null[vout]`);
    }

    await runFfmpeg([
      '-y',
      '-f',
      'lavfi',
      '-i',
      'nullsrc=s=1080x1080:d=1',
      '-filter_complex',
      chains.join(';'),
      '-map',
      '[vout]',
      '-frames:v',
      '1',
      rawPngPath,
    ]);

    const buf = fs.readFileSync(rawPngPath);
    return await validateAndSaveCover({
      buffer: buf,
      originalFilename: `capa_auto_${safeTitle.slice(0, 24).replace(/\W+/g, '_') || 'livro'}.png`,
      coversDir,
      capabilities,
    });
  } finally {
    try {
      if (fs.existsSync(tmpDir)) fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
}

async function runFfmpegWithProgress(params: {
  ffmpegPath?: string;
  args: string[];
  totalDurationSec: number;
  signal?: AbortSignal;
  onProgress?: (encodedSec: number) => void;
}): Promise<void> {
  const { args, totalDurationSec, signal, onProgress } = params;
  if (signal?.aborted) {
    throw new Error('VIDEO_RENDER_CANCELLED');
  }
  const { child } = await spawnFfmpegManaged(args, {
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  await new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      try {
        child.kill('SIGTERM');
      } catch {
        // ignore
      }
      reject(new Error('VIDEO_RENDER_CANCELLED'));
      return;
    }

    let stderrTail = '';
    let stdoutBuf = '';
    let settled = false;

    const onAbort = () => {
      if (settled) return;
      try {
        child.kill('SIGTERM');
        setTimeout(() => {
          if (!child.killed) {
            try {
              child.kill('SIGKILL');
            } catch {
              // ignore
            }
          }
        }, 1500);
      } catch {
        // ignore
      }
    };

    signal?.addEventListener('abort', onAbort, { once: true });

    child.stdout?.on('data', (chunk: Buffer) => {
      stdoutBuf += chunk.toString('utf8');
      const lines = stdoutBuf.split('\n');
      stdoutBuf = lines.pop() ?? '';
      for (const rawLine of lines) {
        const line = rawLine.trim();
        if (line.startsWith('out_time_ms=') || line.startsWith('out_time_us=')) {
          const val = Number(line.split('=')[1]);
          if (Number.isFinite(val) && val >= 0) {
            onProgress?.(Math.min(totalDurationSec, val / 1_000_000));
          }
        } else if (line === 'progress=end') {
          onProgress?.(totalDurationSec);
        }
      }
    });

    child.stderr?.on('data', (chunk: Buffer) => {
      stderrTail = (stderrTail + chunk.toString('utf8')).slice(-4000);
    });

    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener('abort', onAbort);
      reject(err);
    });

    child.on('close', (code, sig) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener('abort', onAbort);
      if (signal?.aborted || sig === 'SIGTERM' || sig === 'SIGKILL') {
        reject(new Error('VIDEO_RENDER_CANCELLED'));
        return;
      }
      if (code !== 0) {
        const cleanErr = stderrTail.trim().split('\n').slice(-4).join(' | ');
        reject(new Error(`Falha do FFmpeg (código ${code}): ${cleanErr || 'erro desconhecido'}`));
        return;
      }
      resolve();
    });
  });
}

async function isChunkValid(
  chunkPath: string,
  expectedDurationSec: number,
  expectedWidth: number,
  expectedHeight: number,
  _ffprobePath: string
): Promise<boolean> {
  try {
    if (!fs.existsSync(chunkPath)) return false;
    const dlCheck = verifyDownloadReadyMp4(chunkPath);
    if (!dlCheck.ok) return false;
    const { stdout } = await runFfprobe([
      '-v',
      'error',
      '-show_entries',
      'format=duration:stream=codec_type,codec_name,width,height,pix_fmt,duration',
      '-of',
      'json',
      chunkPath,
    ]);
    const parsed = JSON.parse(stdout) as {
      format?: { duration?: string };
      streams?: Array<{
        codec_type?: string;
        codec_name?: string;
        width?: number;
        height?: number;
        pix_fmt?: string;
        duration?: string;
      }>;
    };
    const v = parsed.streams?.find((s) => s.codec_type === 'video');
    const a = parsed.streams?.find((s) => s.codec_type === 'audio');
    const dur = Number(parsed.format?.duration ?? 0);
    const vDur = Number(v?.duration ?? dur);
    const aDur = Number(a?.duration ?? dur);
    if (!v || v.codec_name !== 'h264' || v.pix_fmt !== 'yuv420p') return false;
    if (!a || a.codec_name !== 'aac') return false;
    if (Number(v.width) !== expectedWidth || Number(v.height) !== expectedHeight) return false;
    if (!Number.isFinite(dur) || dur <= 0.1) return false;
    if (Math.abs(vDur - aDur) > 0.30) return false;
    if (Math.abs(vDur - expectedDurationSec) > 0.40) return false;
    if (Math.abs(aDur - expectedDurationSec) > 0.40) return false;
    if (Math.abs(dur - expectedDurationSec) > 0.45) return false;
    return true;
  } catch {
    return false;
  }
}

export async function renderStaticCoverVideo(params: {
  videoDir: string;
  coverPath: string;
  sourceMp3Path: string;
  width: number;
  height: number;
  framingMode: VideoFramingMode;
  visualStyle?: VideoVisualStyle;
  subtitlesEnabled?: boolean;
  subtitlesPath?: string | null;
  genre?: string | null;
  chunkDurationSec?: number;
  overlayOptions: VideoOverlayOptions;
  title: string;
  author: string;
  narrator: string;
  collectionName: string;
  capabilities: VideoCapabilitiesSnapshot;
  signal?: AbortSignal;
  onProgress?: (percent: number, encodedSec: number) => void;
  onChunkProgress?: (chunksCompleted: number, chunksTotal: number) => void;
}): Promise<{
  outputMp4Path: string;
  sizeBytes: number;
  durationSec: number;
  videoCodec: string;
  audioCodec: string;
  pixelFormat: string;
  chunksCompleted: number;
  chunksTotal: number;
}> {
  const {
    videoDir,
    coverPath,
    sourceMp3Path,
    width,
    height,
    framingMode,
    visualStyle = 'static_cover',
    subtitlesEnabled = false,
    subtitlesPath = null,
    genre = null,
    chunkDurationSec,
    overlayOptions,
    title,
    author,
    narrator,
    collectionName,
    capabilities,
    signal,
    onProgress,
    onChunkProgress,
  } = params;

  if (!capabilities.ready || !capabilities.ffmpegPath || !capabilities.ffprobePath) {
    throw new Error(capabilities.statusMessage || 'FFmpeg indisponível neste ambiente.');
  }

  if (!coverPath || !fs.existsSync(coverPath)) {
    throw new Error('Imagem de capa não encontrada no armazenamento.');
  }
  fs.accessSync(coverPath, fs.constants.R_OK);

  if (!sourceMp3Path || !fs.existsSync(sourceMp3Path)) {
    throw new Error('Arquivo MP3 do audiolivro não encontrado no armazenamento.');
  }
  fs.accessSync(sourceMp3Path, fs.constants.R_OK);

  const sourceDurationSec = await probeAudioDurationSec(sourceMp3Path, capabilities.ffprobePath);
  const palette = resolveStylePalette(visualStyle, genre);
  const useSubtitles = Boolean(
    subtitlesEnabled && subtitlesPath && fs.existsSync(subtitlesPath)
  );

  const estimatedNeeded =
    estimateVideoOutputSizeBytes(sourceDurationSec, height >= 1080 ? '1080p' : '720p') * 1.5 +
    80 * 1024 * 1024;
  fs.mkdirSync(videoDir, { recursive: true });
  const statFs = fs.statfsSync(videoDir);
  const freeDiskBytes = Number(statFs.bavail || 0) * Number(statFs.bsize || 4096);
  if (freeDiskBytes < estimatedNeeded) {
    throw new Error(
      `Espaço em disco insuficiente (${(freeDiskBytes / (1024 ** 2)).toFixed(0)} MB disponíveis; necessário ao menos ${(estimatedNeeded / (1024 ** 2)).toFixed(0)} MB).`
    );
  }

  const tempDir = path.join(videoDir, 'tmp');
  fs.mkdirSync(tempDir, { recursive: true });
  const compositedFramePath = path.join(tempDir, 'composited_frame.png');
  const overscanFramePath = path.join(tempDir, 'composited_overscan.png');
  const tmpMp4Path = path.join(videoDir, 'render.tmp.mp4');
  const finalMp4Path = path.join(videoDir, 'video.mp4');

  if (fs.existsSync(tmpMp4Path)) {
    fs.unlinkSync(tmpMp4Path);
  }

  // Chunked checkpointing for > 5 min (300s) or custom test chunkDurationSec
  const effectiveChunkSec =
    typeof chunkDurationSec === 'number' && chunkDurationSec > 0
      ? chunkDurationSec
      : sourceDurationSec > 300
        ? 300
        : 0;

  const cleanupSinglePassTemp = () => {
    try {
      if (fs.existsSync(tmpMp4Path)) fs.unlinkSync(tmpMp4Path);
    } catch {
      // ignore
    }
    if (effectiveChunkSec <= 0) {
      try {
        if (fs.existsSync(tempDir)) fs.rmSync(tempDir, { recursive: true, force: true });
      } catch {
        // ignore
      }
    }
  };

  try {
    // Stage 1: Composite base image (with framing, genre tint, and editorial card/text once)
    const buildCompositedFrame = async (
      targetWidth: number,
      targetHeight: number,
      outPath: string
    ) => {
      let baseChain: string;
      if (framingMode === 'fill') {
        baseChain = `[0:v]scale=${targetWidth}:${targetHeight}:force_original_aspect_ratio=increase,crop=${targetWidth}:${targetHeight},setsar=1[base0]`;
      } else if (framingMode === 'blur' && capabilities.filters.gblur && capabilities.filters.overlay) {
        const blurW = Math.max(160, Math.round(targetWidth / 4));
        const blurH = Math.max(160, Math.round(targetHeight / 4));
        baseChain = [
          `[0:v]split=2[bg][fg]`,
          `[bg]scale=${blurW}:${blurH}:force_original_aspect_ratio=increase,crop=${blurW}:${blurH},gblur=sigma=10,scale=${targetWidth}:${targetHeight},drawbox=x=0:y=0:w=iw:h=ih:color=black@0.26:t=fill[bgb]`,
          `[fg]scale=${targetWidth}:${targetHeight}:force_original_aspect_ratio=decrease[fgs]`,
          `[bgb][fgs]overlay=(W-w)/2:(H-h)/2,setsar=1[base0]`,
        ].join(';');
      } else {
        baseChain = `[0:v]scale=${targetWidth}:${targetHeight}:force_original_aspect_ratio=decrease,pad=${targetWidth}:${targetHeight}:(ow-iw)/2:(oh-ih)/2:color=${palette.bgColor},setsar=1[base0]`;
      }

      const postChains: string[] = [];
      let lastPad = '[base0]';

      if (palette.tintColor !== 'black@0.0') {
        postChains.push(
          `${lastPad}drawbox=x=0:y=0:w=iw:h=ih:color=${palette.tintColor}:t=fill,drawbox=x=0:y=0:w=iw:h=6:color=${palette.accentColor}@0.75:t=fill[tinted]`
        );
        lastPad = '[tinted]';
      }

      const effectiveOverlay: VideoOverlayOptions =
        visualStyle === 'cover_info_card'
          ? {
              showTitle: true,
              showAuthor: Boolean(author.trim()),
              showNarrator: Boolean(narrator.trim()),
              showCollection: Boolean(collectionName.trim() || palette.label),
              showBrandMark: true,
            }
          : overlayOptions;

      const wantsAnyOverlay =
        effectiveOverlay.showTitle ||
        effectiveOverlay.showAuthor ||
        effectiveOverlay.showNarrator ||
        effectiveOverlay.showCollection ||
        effectiveOverlay.showBrandMark;

      if (wantsAnyOverlay && capabilities.filters.drawtext && capabilities.fontPath) {
        const escapedFont = escapeFfmpegPathValue(capabilities.fontPath);
        const scaleFactor = Math.min(targetWidth, targetHeight) / 720;
        const padX = Math.round(36 * scaleFactor);
        const titleSize = Math.max(20, Math.round(30 * scaleFactor));
        const subSize = Math.max(15, Math.round(20 * scaleFactor));
        const brandSize = Math.max(13, Math.round(16 * scaleFactor));

        const lines: Array<{ text: string; size: number; color: string }> = [];
        const collectionOrGenre =
          collectionName.trim() || (visualStyle === 'cover_info_card' ? palette.label : '');
        if (effectiveOverlay.showCollection && collectionOrGenre) {
          lines.push({
            text: collectionOrGenre.slice(0, 72),
            size: brandSize,
            color: palette.accentColor,
          });
        }
        if (effectiveOverlay.showTitle && title.trim()) {
          lines.push({
            text: title.trim().slice(0, 84),
            size: titleSize,
            color: '#f8fafc',
          });
        }

        const metaParts: string[] = [];
        if (effectiveOverlay.showAuthor && author.trim()) {
          metaParts.push(author.trim().slice(0, 48));
        }
        if (effectiveOverlay.showNarrator && narrator.trim()) {
          metaParts.push(`Narração: ${narrator.trim().slice(0, 40)}`);
        }
        if (metaParts.length > 0) {
          lines.push({
            text: metaParts.join(' · '),
            size: subSize,
            color: '#cbd5e1',
          });
        }

        if (lines.length > 0 || effectiveOverlay.showBrandMark) {
          const extraBottomForSubs = useSubtitles ? Math.round(44 * scaleFactor) : 0;
          const bandHeight = Math.max(
            Math.round(52 * scaleFactor),
            Math.round((lines.length * 36 + 34) * scaleFactor)
          );
          const bandY = targetHeight - bandHeight - extraBottomForSubs;
          postChains.push(
            `${lastPad}drawbox=x=0:y=${bandY}:w=iw:h=${bandHeight}:color=black@0.64:t=fill[band]`
          );
          lastPad = '[band]';

          let currentYOffset = bandHeight + extraBottomForSubs - Math.round(18 * scaleFactor);
          for (let i = 0; i < lines.length; i++) {
            const line = lines[i];
            const txtPath = path.join(tempDir, `overlay_${targetWidth}_line_${i}.txt`);
            fs.writeFileSync(txtPath, line.text, 'utf8');
            const nextPad = `[txt${i}]`;
            postChains.push(
              `${lastPad}drawtext=fontfile='${escapedFont}':textfile='${escapeFfmpegPathValue(txtPath)}':reload=0:fontsize=${line.size}:fontcolor=${line.color}:x=${padX}:y=h-${currentYOffset}:shadowcolor=black@0.8:shadowx=1:shadowy=1${nextPad}`
            );
            lastPad = nextPad;
            currentYOffset -= Math.round((line.size + 10) * scaleFactor);
          }

          if (effectiveOverlay.showBrandMark) {
            const brandPath = path.join(tempDir, `overlay_${targetWidth}_brand.txt`);
            fs.writeFileSync(brandPath, 'Voz de Epona', 'utf8');
            postChains.push(
              `${lastPad}drawtext=fontfile='${escapedFont}':textfile='${escapeFfmpegPathValue(brandPath)}':reload=0:fontsize=${brandSize}:fontcolor=#e2e8f0@0.85:x=w-tw-${padX}:y=h-${Math.round(30 * scaleFactor) + extraBottomForSubs}:shadowcolor=black@0.8:shadowx=1:shadowy=1[vout]`
            );
            lastPad = '[vout]';
          }
        }
      }

      const frameFilterGraph =
        lastPad === '[vout]'
          ? `${baseChain};${postChains.join(';')}`
          : postChains.length > 0
            ? `${baseChain};${postChains.join(';')};${lastPad}null[vout]`
            : `${baseChain};[base0]null[vout]`;

      await runFfmpeg(
        [
          '-y',
          '-i',
          coverPath,
          '-filter_complex',
          frameFilterGraph,
          '-map',
          '[vout]',
          '-frames:v',
          '1',
          outPath,
        ],
        { maxBuffer: 4 * 1024 * 1024 }
      );
    };

    const overW = Math.ceil((width * 1.08) / 2) * 2;
    const overH = Math.ceil((height * 1.08) / 2) * 2;
    if (palette.isAnimatedPan) {
      await buildCompositedFrame(overW, overH, overscanFramePath);
    } else {
      await buildCompositedFrame(width, height, compositedFramePath);
    }

    if (signal?.aborted) {
      throw new Error('VIDEO_RENDER_CANCELLED');
    }

    const buildEncodeArgsForSpan = (paramsSpan: {
      audioInputPath: string;
      spanDurationSec: number;
      outFile: string;
      chunkAssPath: string | null;
      isSinglePass: boolean;
    }): string[] => {
      const { audioInputPath, spanDurationSec, outFile, chunkAssPath, isSinglePass } = paramsSpan;
      const durStr = spanDurationSec.toFixed(4);
      const imageInput = palette.isAnimatedPan ? overscanFramePath : compositedFramePath;
      const fps = palette.isVisualizer ? 8 : 5;
      const gop = Math.max(10, fps * 8);

      const args: string[] = ['-y'];
      args.push('-loop', '1', '-framerate', String(fps), '-t', durStr, '-i', imageInput);
      args.push('-t', durStr, '-i', audioInputPath);

      const assClause =
        chunkAssPath && fs.existsSync(chunkAssPath)
          ? `,ass='${escapeFfmpegPathValue(chunkAssPath)}'`
          : '';

      if (palette.isVisualizer) {
        const waveH = Math.max(64, Math.round(height * 0.14));
        const bandH = waveH + 16;
        const graph = [
          `[1:a]atrim=0:${durStr},asetpts=PTS-STARTPTS,asplit=2[aud][audw]`,
          `[audw]showwaves=s=${width}x${waveH}:mode=cline:rate=${fps}:colors=${palette.waveColor}[waves]`,
          `[0:v]drawbox=x=0:y=ih-${bandH}:w=iw:h=${bandH}:color=black@0.45:t=fill[bg]`,
          `[bg][waves]overlay=0:H-${waveH}${assClause},trim=duration=${durStr},setpts=PTS-STARTPTS[vout]`,
        ].join(';');
        args.push('-filter_complex', graph, '-map', '[vout]', '-map', '[aud]');
      } else if (palette.isAnimatedPan) {
        const graph = [
          `[1:a]atrim=0:${durStr},asetpts=PTS-STARTPTS[aud]`,
          `[0:v]crop=w=${width}:h=${height}:x='trunc((iw-ow)/2*(1+0.6*sin(t*0.35)))':y='trunc((ih-oh)/2*(1+0.6*cos(t*0.28)))',setsar=1${assClause},trim=duration=${durStr},setpts=PTS-STARTPTS[vout]`,
        ].join(';');
        args.push('-filter_complex', graph, '-map', '[vout]', '-map', '[aud]');
      } else {
        const graph = [
          `[1:a]atrim=0:${durStr},asetpts=PTS-STARTPTS[aud]`,
          `[0:v]null${assClause},trim=duration=${durStr},setpts=PTS-STARTPTS[vout]`,
        ].join(';');
        args.push('-filter_complex', graph, '-map', '[vout]', '-map', '[aud]');
      }

      args.push('-c:v', 'libx264');
      if (!palette.isAnimatedPan && !palette.isVisualizer && !useSubtitles) {
        args.push('-tune', 'stillimage');
      }
      args.push(
        '-preset',
        'veryfast',
        '-crf',
        '28',
        '-profile:v',
        'main',
        '-level',
        '4.1',
        '-pix_fmt',
        'yuv420p',
        '-r',
        String(fps),
        '-g',
        String(gop),
        '-threads',
        '2',
        '-c:a',
        'aac',
        '-b:a',
        '128k',
        '-ar',
        '44100',
        '-ac',
        '2',
        '-t',
        durStr,
        '-shortest'
      );

      if (isSinglePass) {
        args.push('-movflags', '+faststart');
      }

      args.push('-progress', 'pipe:1', '-nostats', outFile);
      return args;
    };

    let chunksCompleted = 0;
    let chunksTotal = 1;

    if (effectiveChunkSec <= 0) {
      onChunkProgress?.(0, 1);
      const args = buildEncodeArgsForSpan({
        audioInputPath: sourceMp3Path,
        spanDurationSec: sourceDurationSec,
        outFile: tmpMp4Path,
        chunkAssPath: useSubtitles ? subtitlesPath : null,
        isSinglePass: true,
      });

      await runFfmpegWithProgress({
        ffmpegPath: capabilities.ffmpegPath,
        args,
        totalDurationSec: sourceDurationSec,
        signal,
        onProgress: (encodedSec) => {
          const pct = Math.min(
            98,
            Math.max(1, Math.round((encodedSec / Math.max(0.5, sourceDurationSec)) * 98))
          );
          onProgress?.(pct, encodedSec);
        },
      });
      chunksCompleted = 1;
      onChunkProgress?.(1, 1);
    } else {
      // Chunked checkpoint render:
      // Split source MP3 linearly once with -c:a copy -f segment so each chunk has exact frame-accurate
      // audio without MP3 -ss seek drift, while preserving full crash-resumable chunk caching.
      const sourceStat = fs.statSync(sourceMp3Path);
      const audioManifestPath = path.join(tempDir, 'audio_manifest.json');
      const audioKey = `${sourceStat.size}:${Math.floor(sourceStat.mtimeMs)}:${effectiveChunkSec}:${sourceDurationSec.toFixed(3)}`;

      interface AudioChunkMeta {
        path: string;
        startSec: number;
        endSec: number;
        durationSec: number;
      }

      let audioChunks: AudioChunkMeta[] | null = null;
      if (fs.existsSync(audioManifestPath)) {
        try {
          const parsed = JSON.parse(fs.readFileSync(audioManifestPath, 'utf8')) as {
            audioKey?: string;
            chunks?: AudioChunkMeta[];
          };
          if (
            parsed.audioKey === audioKey &&
            Array.isArray(parsed.chunks) &&
            parsed.chunks.length > 0 &&
            parsed.chunks.every((c) => c.path && fs.existsSync(c.path) && fs.statSync(c.path).size > 256)
          ) {
            audioChunks = parsed.chunks;
          }
        } catch {
          audioChunks = null;
        }
      }

      if (!audioChunks) {
        for (const f of fs.readdirSync(tempDir)) {
          if (f.startsWith('chunk_audio_') && f.endsWith('.mp3')) {
            try {
              fs.unlinkSync(path.join(tempDir, f));
            } catch {
              // ignore
            }
          }
        }

        const boundaryTimes: string[] = [];
        const minTailSec = Math.min(2.0, effectiveChunkSec * 0.5);
        for (let cursor = effectiveChunkSec; cursor < sourceDurationSec - minTailSec; cursor += effectiveChunkSec) {
          boundaryTimes.push(cursor.toFixed(3));
        }

        if (boundaryTimes.length === 0) {
          const singleAudioPath = path.join(tempDir, 'chunk_audio_0000.mp3');
          fs.copyFileSync(sourceMp3Path, singleAudioPath);
          audioChunks = [
            {
              path: singleAudioPath,
              startSec: 0,
              endSec: sourceDurationSec,
              durationSec: sourceDurationSec,
            },
          ];
        } else {
          const segPattern = path.join(tempDir, 'chunk_audio_%04d.mp3');
          await runFfmpeg(
            [
              '-y',
              '-v',
              'error',
              '-i',
              sourceMp3Path,
              '-vn',
              '-c:a',
              'copy',
              '-f',
              'segment',
              '-segment_times',
              boundaryTimes.join(','),
              '-reset_timestamps',
              '1',
              segPattern,
            ],
            { maxBuffer: 12 * 1024 * 1024 }
          );

          const producedFiles = fs
            .readdirSync(tempDir)
            .filter((f) => /^chunk_audio_\d{4}\.mp3$/.test(f))
            .sort()
            .map((f) => path.join(tempDir, f));

          if (producedFiles.length === 0) {
            throw new Error('Falha ao segmentar áudio MP3 para renderização em blocos.');
          }

          const built: AudioChunkMeta[] = [];
          let cursor = 0;
          for (let k = 0; k < producedFiles.length; k++) {
            const p = producedFiles[k];
            const d = await probeAudioDurationSec(p, capabilities.ffprobePath);
            built.push({
              path: p,
              startSec: cursor,
              endSec: cursor + d,
              durationSec: d,
            });
            cursor += d;
          }
          audioChunks = built;
        }

        fs.writeFileSync(
          audioManifestPath,
          JSON.stringify({ audioKey, chunks: audioChunks }, null, 2),
          'utf8'
        );
      }

      chunksTotal = Math.max(1, audioChunks.length);
      const statePath = path.join(tempDir, 'render_state.json');
      const signature = `${width}x${height}:${framingMode}:${visualStyle}:${useSubtitles ? 'sub' : 'nosub'}:${effectiveChunkSec}:${chunksTotal}:${sourceStat.size}:${Math.round(sourceDurationSec * 100)}`;

      let existingSig: string | null = null;
      if (fs.existsSync(statePath)) {
        try {
          const st = JSON.parse(fs.readFileSync(statePath, 'utf8')) as { signature?: string };
          existingSig = st.signature ?? null;
        } catch {
          existingSig = null;
        }
      }

      if (existingSig && existingSig !== signature) {
        for (const f of fs.readdirSync(tempDir)) {
          if (f.startsWith('chunk_') && f.endsWith('.mp4')) {
            try {
              fs.unlinkSync(path.join(tempDir, f));
            } catch {
              // ignore
            }
          }
        }
      }

      const writeRenderState = (doneCount: number) => {
        fs.writeFileSync(
          statePath,
          JSON.stringify(
            {
              signature,
              chunksTotal,
              chunksCompleted: doneCount,
              chunkDurationSec: effectiveChunkSec,
              updatedAt: new Date().toISOString(),
            },
            null,
            2
          ),
          'utf8'
        );
      };

      const chunkPaths: string[] = [];
      for (let i = 0; i < chunksTotal; i++) {
        if (signal?.aborted) {
          throw new Error('VIDEO_RENDER_CANCELLED');
        }
        const ac = audioChunks[i];
        const chunkStart = ac.startSec;
        const chunkEnd = ac.endSec;
        const chunkDur = Math.max(0.2, ac.durationSec);
        const chunkPath = path.join(tempDir, `chunk_${String(i).padStart(4, '0')}.mp4`);
        const chunkPartPath = path.join(tempDir, `chunk_${String(i).padStart(4, '0')}.part.mp4`);
        chunkPaths.push(chunkPath);

        if (fs.existsSync(chunkPartPath)) {
          try {
            fs.unlinkSync(chunkPartPath);
          } catch {
            // ignore
          }
        }

        const alreadyValid = await isChunkValid(
          chunkPath,
          chunkDur,
          width,
          height,
          capabilities.ffprobePath
        );

        if (alreadyValid) {
          chunksCompleted++;
          writeRenderState(chunksCompleted);
          onChunkProgress?.(chunksCompleted, chunksTotal);
          const pct = Math.min(96, Math.max(1, Math.round((chunkEnd / sourceDurationSec) * 96)));
          onProgress?.(pct, chunkEnd);
          continue;
        }

        let chunkAssPath: string | null = null;
        if (useSubtitles && subtitlesPath) {
          chunkAssPath = path.join(tempDir, `chunk_${String(i).padStart(4, '0')}.ass`);
          sliceAssSubtitlesForChunk({
            sourceAssPath: subtitlesPath,
            chunkAssPath,
            chunkStartSec: chunkStart,
            chunkEndSec: chunkEnd,
          });
        }

        const args = buildEncodeArgsForSpan({
          audioInputPath: ac.path,
          spanDurationSec: chunkDur,
          outFile: chunkPartPath,
          chunkAssPath,
          isSinglePass: false,
        });

        await runFfmpegWithProgress({
          ffmpegPath: capabilities.ffmpegPath,
          args,
          totalDurationSec: chunkDur,
          signal,
          onProgress: (chunkEncodedSec) => {
            const globalEncoded = Math.min(sourceDurationSec, chunkStart + chunkEncodedSec);
            const pct = Math.min(
              96,
              Math.max(1, Math.round((globalEncoded / Math.max(0.5, sourceDurationSec)) * 96))
            );
            onProgress?.(pct, globalEncoded);
          },
        });

        fs.renameSync(chunkPartPath, chunkPath);
        chunksCompleted++;
        writeRenderState(chunksCompleted);
        onChunkProgress?.(chunksCompleted, chunksTotal);
      }

      onProgress?.(97, sourceDurationSec);
      const listPath = path.join(tempDir, 'chunks.txt');
      fs.writeFileSync(
        listPath,
        chunkPaths.map((p) => `file '${p.replace(/'/g, "'\\''")}'`).join('\n') + '\n',
        'utf8'
      );

      await runFfmpeg(
        [
          '-y',
          '-f',
          'concat',
          '-safe',
          '0',
          '-i',
          listPath,
          '-c',
          'copy',
          '-movflags',
          '+faststart',
          tmpMp4Path,
        ],
        { maxBuffer: 4 * 1024 * 1024 }
      );
      onProgress?.(98, sourceDurationSec);
    }

    const verified = await verifyFinalMp4({
      mp4Path: tmpMp4Path,
      expectedDurationSec: sourceDurationSec,
      expectedWidth: width,
      expectedHeight: height,
      ffmpegPath: capabilities.ffmpegPath,
      ffprobePath: capabilities.ffprobePath,
    });

    if (fs.existsSync(finalMp4Path)) {
      fs.unlinkSync(finalMp4Path);
    }
    fs.renameSync(tmpMp4Path, finalMp4Path);
    if (fs.existsSync(tempDir)) {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }

    return {
      outputMp4Path: finalMp4Path,
      sizeBytes: verified.sizeBytes,
      durationSec: verified.durationSec,
      videoCodec: verified.videoCodec,
      audioCodec: verified.audioCodec,
      pixelFormat: verified.pixelFormat,
      chunksCompleted,
      chunksTotal,
    };
  } catch (err) {
    cleanupSinglePassTemp();
    throw err;
  }
}

export const renderAudiobookVideo = renderStaticCoverVideo;

