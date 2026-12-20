import fs from 'node:fs';
import { store } from '../db.ts';
import { measureWavAcoustics } from './studioVocalChain.ts';

export type QualityIssueCode =
  | 'MISSING_FILE'
  | 'SILENT_SEGMENT'
  | 'VOLUME_JUMP'
  | 'CLIPPING_DETECTED'
  | 'POSSIBLE_TRUNCATION'
  | 'LONG_INTERNAL_SILENCE'
  | 'FORMAT_MISMATCH'
  | 'DUPLICATE_SEGMENT_TEXT';

export interface SegmentQualityIssue {
  segmentIndex: number;
  segmentId: string;
  severity: 'warning' | 'error';
  code: QualityIssueCode;
  message: string;
  measuredValue?: string;
}

export interface AudiobookQualityAuditReport {
  jobId: string;
  auditedAt: string;
  totalSegments: number;
  auditedSegments: number;
  overallScore: number; // 0..100
  status: 'ok' | 'warning' | 'issues_found';
  medianRmsDb: number | null;
  referenceSampleRate: number | null;
  flaggedSegmentIndices: number[];
  issueCounts: Record<QualityIssueCode, number>;
  issues: SegmentQualityIssue[];
  recommendations: string[];
}

function detectMaxInternalSilenceSec(wavBuf: Buffer): number {
  if (wavBuf.length < 44 || wavBuf.subarray(0, 4).toString('ascii') !== 'RIFF') return 0;
  const channels = wavBuf.readUInt16LE(22) || 1;
  const sampleRate = wavBuf.readUInt32LE(24) || 16000;
  const bps = wavBuf.readUInt16LE(34) || 16;
  if (bps !== 16) return 0;

  let offset = 12;
  let dataStart = -1;
  let dataLen = 0;
  while (offset + 8 <= wavBuf.length) {
    const id = wavBuf.subarray(offset, offset + 4).toString('ascii');
    const size = wavBuf.readUInt32LE(offset + 4);
    if (id === 'data') {
      dataStart = offset + 8;
      dataLen = Math.min(size, wavBuf.length - dataStart);
      break;
    }
    const next = offset + 8 + size + (size % 2);
    if (next <= offset) break;
    offset = next;
  }
  if (dataStart < 0 || dataLen < 2) return 0;

  const frameBytes = 2 * channels;
  const totalFrames = Math.floor(dataLen / frameBytes);
  const blockFrames = Math.max(16, Math.round(0.05 * sampleRate)); // 50ms windows

  // Trim leading/trailing silence so intentional inter-segment pauses don't count
  let firstActive = -1;
  let lastActive = -1;
  const activeFlags: boolean[] = [];

  for (let f = 0; f + blockFrames <= totalFrames; f += blockFrames) {
    let sumSq = 0;
    for (let i = 0; i < blockFrames; i++) {
      const s = wavBuf.readInt16LE(dataStart + (f + i) * frameBytes) / 32768;
      sumSq += s * s;
    }
    const rms = Math.sqrt(sumSq / blockFrames);
    const active = rms >= 0.0045;
    activeFlags.push(active);
    if (active) {
      if (firstActive === -1) firstActive = activeFlags.length - 1;
      lastActive = activeFlags.length - 1;
    }
  }

  if (firstActive === -1 || lastActive <= firstActive) return 0;

  let maxRunBlocks = 0;
  let curRun = 0;
  for (let i = firstActive; i <= lastActive; i++) {
    if (!activeFlags[i]) {
      curRun++;
      if (curRun > maxRunBlocks) maxRunBlocks = curRun;
    } else {
      curRun = 0;
    }
  }

  return Number(((maxRunBlocks * blockFrames) / sampleRate).toFixed(2));
}

function median(values: number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid];
}

/**
 * Performs real acoustic & continuity verification across every completed segment of a job.
 * Flags defective segments so only the affected segment needs regeneration.
 */
export function auditJobQuality(jobId: string): AudiobookQualityAuditReport {
  const job = store.getJob(jobId);
  if (!job) {
    throw new Error('Trabalho não encontrado.');
  }

  const allSegments = store.listSegments(jobId);
  const issues: SegmentQualityIssue[] = [];
  const issueCounts: Record<QualityIssueCode, number> = {
    MISSING_FILE: 0,
    SILENT_SEGMENT: 0,
    VOLUME_JUMP: 0,
    CLIPPING_DETECTED: 0,
    POSSIBLE_TRUNCATION: 0,
    LONG_INTERNAL_SILENCE: 0,
    FORMAT_MISMATCH: 0,
    DUPLICATE_SEGMENT_TEXT: 0,
  };

  const addIssue = (issue: SegmentQualityIssue) => {
    issues.push(issue);
    issueCounts[issue.code]++;
  };

  const measured: Array<{
    segIdx: number;
    segId: string;
    wordCount: number;
    rmsDb: number;
    sampleRate: number;
    durationSec: number;
    clipCount: number;
    maxInternalSilenceSec: number;
  }> = [];

  let prevHash: string | null = null;
  const srCounts = new Map<number, number>();

  for (const seg of allSegments) {
    if (prevHash && seg.textHash && seg.textHash === prevHash) {
      addIssue({
        segmentIndex: seg.segmentIndex,
        segmentId: seg.id,
        severity: 'warning',
        code: 'DUPLICATE_SEGMENT_TEXT',
        message: `Segmento #${seg.segmentIndex + 1} possui texto idêntico ao segmento anterior (possível repetição no livro).`,
      });
    }
    prevHash = seg.textHash || null;

    if (seg.status !== 'completed' || !seg.verified) continue;

    if (!seg.audioPath || !fs.existsSync(seg.audioPath)) {
      addIssue({
        segmentIndex: seg.segmentIndex,
        segmentId: seg.id,
        severity: 'error',
        code: 'MISSING_FILE',
        message: `Arquivo de áudio ausente no disco para o segmento #${seg.segmentIndex + 1}.`,
      });
      continue;
    }

    // Skip full-buffer inspection only for giant non-WAV files (>40 MB)
    const stat = fs.statSync(seg.audioPath);
    if (stat.size > 40 * 1024 * 1024 || !seg.audioPath.toLowerCase().endsWith('.wav')) {
      continue;
    }

    const buf = fs.readFileSync(seg.audioPath);
    const metrics = measureWavAcoustics(buf);
    if (metrics.sampleRate > 0) {
      srCounts.set(metrics.sampleRate, (srCounts.get(metrics.sampleRate) ?? 0) + 1);
    }

    const maxInternalSilenceSec = detectMaxInternalSilenceSec(buf);
    measured.push({
      segIdx: seg.segmentIndex,
      segId: seg.id,
      wordCount: seg.wordCount,
      rmsDb: metrics.rmsDb,
      sampleRate: metrics.sampleRate,
      durationSec: metrics.durationSec,
      clipCount: metrics.clipCount,
      maxInternalSilenceSec,
    });
  }

  // Determine job reference sample rate & median RMS
  let referenceSampleRate: number | null = null;
  let maxSrCount = 0;
  for (const [sr, cnt] of srCounts.entries()) {
    if (cnt > maxSrCount) {
      maxSrCount = cnt;
      referenceSampleRate = sr;
    }
  }
  const activeRmsValues = measured.filter((m) => m.rmsDb > -60).map((m) => m.rmsDb);
  const medianRmsDb = median(activeRmsValues);

  for (const m of measured) {
    if (m.rmsDb < -50 || m.durationSec < 0.12) {
      addIssue({
        segmentIndex: m.segIdx,
        segmentId: m.segId,
        severity: 'error',
        code: 'SILENT_SEGMENT',
        message: `Segmento #${m.segIdx + 1} sem áudio perceptível (${m.rmsDb.toFixed(1)} dB, ${m.durationSec.toFixed(2)}s).`,
        measuredValue: `${m.rmsDb.toFixed(1)} dB`,
      });
    } else if (medianRmsDb !== null && Math.abs(m.rmsDb - medianRmsDb) > 4.5) {
      const diff = m.rmsDb - medianRmsDb;
      addIssue({
        segmentIndex: m.segIdx,
        segmentId: m.segId,
        severity: 'warning',
        code: 'VOLUME_JUMP',
        message: `Salto de volume de ${diff >= 0 ? '+' : ''}${diff.toFixed(1)} dB em relação à mediana do livro (${medianRmsDb.toFixed(1)} dB).`,
        measuredValue: `${m.rmsDb.toFixed(1)} dB`,
      });
    }

    if (m.clipCount >= 8) {
      addIssue({
        segmentIndex: m.segIdx,
        segmentId: m.segId,
        severity: 'warning',
        code: 'CLIPPING_DETECTED',
        message: `Possível distorção/clipping no segmento #${m.segIdx + 1} (${m.clipCount} amostras saturadas).`,
        measuredValue: `${m.clipCount} clips`,
      });
    }

    // Phrase truncation heuristic: speech faster than ~320 WPM (<0.18s/word for >=6 words)
    if (m.wordCount >= 6 && m.durationSec < m.wordCount * 0.18) {
      addIssue({
        segmentIndex: m.segIdx,
        segmentId: m.segId,
        severity: 'error',
        code: 'POSSIBLE_TRUNCATION',
        message: `Possível corte no segmento #${m.segIdx + 1}: apenas ${m.durationSec.toFixed(2)}s para ${m.wordCount} palavras.`,
        measuredValue: `${m.durationSec.toFixed(2)}s / ${m.wordCount} pal.`,
      });
    }

    if (m.maxInternalSilenceSec > 2.6) {
      addIssue({
        segmentIndex: m.segIdx,
        segmentId: m.segId,
        severity: 'warning',
        code: 'LONG_INTERNAL_SILENCE',
        message: `Silêncio interno longo (${m.maxInternalSilenceSec.toFixed(2)}s) dentro do segmento #${m.segIdx + 1}.`,
        measuredValue: `${m.maxInternalSilenceSec.toFixed(2)}s`,
      });
    }

    if (referenceSampleRate && m.sampleRate > 0 && m.sampleRate !== referenceSampleRate) {
      addIssue({
        segmentIndex: m.segIdx,
        segmentId: m.segId,
        severity: 'warning',
        code: 'FORMAT_MISMATCH',
        message: `Taxa de amostragem diferente (${m.sampleRate} Hz vs padrão ${referenceSampleRate} Hz do livro).`,
        measuredValue: `${m.sampleRate} Hz`,
      });
    }
  }

  const errorCount = issues.filter((i) => i.severity === 'error').length;
  const warningCount = issues.filter((i) => i.severity === 'warning').length;
  const overallScore = Math.max(0, Math.min(100, 100 - errorCount * 18 - warningCount * 5));
  const flaggedSegmentIndices = Array.from(new Set(issues.map((i) => i.segmentIndex))).sort(
    (a, b) => a - b
  );

  const recommendations: string[] = [];
  if (errorCount > 0) {
    recommendations.push(
      `Regenere apenas os ${flaggedSegmentIndices.length} segmento(s) sinalizado(s) sem reprocessar o audiolivro inteiro.`
    );
  }
  if (issueCounts.VOLUME_JUMP > 0) {
    recommendations.push(
      'Ative o perfil de colocação vocal "Audiolivro Limpo" ou "Cinematográfico" para nivelamento contínuo de volume.'
    );
  }
  if (issueCounts.CLIPPING_DETECTED > 0) {
    recommendations.push('Mantenha o limitador de picos ativado na cadeia vocal de estúdio.');
  }
  if (recommendations.length === 0) {
    recommendations.push('Nenhuma falha acústica relevante encontrada nos segmentos auditados.');
  }

  return {
    jobId,
    auditedAt: new Date().toISOString(),
    totalSegments: allSegments.length,
    auditedSegments: measured.length,
    overallScore,
    status: errorCount > 0 ? 'issues_found' : warningCount > 0 ? 'warning' : 'ok',
    medianRmsDb: medianRmsDb !== null ? Number(medianRmsDb.toFixed(2)) : null,
    referenceSampleRate,
    flaggedSegmentIndices,
    issueCounts,
    issues,
    recommendations,
  };
}
