import fs from 'node:fs';
import path from 'node:path';
import type { SegmentRecord } from '../types.ts';

export interface GeneratedSubtitlesResult {
  assPath: string;
  srtPath: string;
  cueCount: number;
  totalDurationSec: number;
}

function formatSrtTime(sec: number): string {
  const safe = Math.max(0, sec);
  const hours = Math.floor(safe / 3600);
  const minutes = Math.floor((safe % 3600) / 60);
  const seconds = Math.floor(safe % 60);
  const ms = Math.round((safe - Math.floor(safe)) * 1000);
  const clampedMs = Math.min(999, Math.max(0, ms));
  return `${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')},${String(clampedMs).padStart(3, '0')}`;
}

function formatAssTime(sec: number): string {
  const safe = Math.max(0, sec);
  const hours = Math.floor(safe / 3600);
  const minutes = Math.floor((safe % 3600) / 60);
  const seconds = Math.floor(safe % 60);
  const cs = Math.round((safe - Math.floor(safe)) * 100);
  const clampedCs = Math.min(99, Math.max(0, cs));
  return `${hours}:${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}.${String(clampedCs).padStart(2, '0')}`;
}

function cleanAssText(text: string): string {
  return text
    .replace(/\\/g, '\\\\')
    .replace(/\{/g, '(')
    .replace(/\}/g, ')')
    .replace(/\r?\n+/g, '\\N')
    .trim();
}

function wrapSubtitleLines(words: string[], maxLineChars = 42): string[] {
  const lines: string[] = [];
  let current = '';
  for (const w of words) {
    if (!current) {
      current = w;
    } else if (current.length + 1 + w.length <= maxLineChars && lines.length === 0) {
      current = `${current} ${w}`;
    } else if (lines.length === 0) {
      lines.push(current);
      current = w;
    } else if (current.length + 1 + w.length <= maxLineChars + 8) {
      current = `${current} ${w}`;
    } else {
      current = `${current} ${w}`;
    }
  }
  if (current) lines.push(current);
  return lines.slice(0, 2);
}

/**
 * Splits a single verified segment's exact text into readable cues (without inventing or dropping any word),
 * distributing segment duration proportionally by word count.
 */
function splitSegmentIntoExactCues(
  textContent: string,
  segStartSec: number,
  segDurationSec: number,
  maxWordsPerCue = 14,
  maxCharsPerCue = 84
): Array<{ startSec: number; endSec: number; text: string }> {
  const normalized = textContent.replace(/\s+/g, ' ').trim();
  if (!normalized || segDurationSec <= 0.05) return [];

  const words = normalized.split(' ').filter(Boolean);
  if (words.length === 0) return [];

  const groups: string[][] = [];
  let currentGroup: string[] = [];
  let currentChars = 0;

  for (const word of words) {
    const addedChars = (currentGroup.length > 0 ? 1 : 0) + word.length;
    const endsSentence = /[.!?;:…]$/.test(
      currentGroup[currentGroup.length - 1] ?? ''
    );
    const shouldBreak =
      currentGroup.length > 0 &&
      (currentGroup.length >= maxWordsPerCue ||
        currentChars + addedChars > maxCharsPerCue ||
        (endsSentence && currentGroup.length >= 6));

    if (shouldBreak) {
      groups.push(currentGroup);
      currentGroup = [word];
      currentChars = word.length;
    } else {
      currentGroup.push(word);
      currentChars += addedChars;
    }
  }
  if (currentGroup.length > 0) {
    groups.push(currentGroup);
  }

  const totalWeight = groups.reduce(
    (sum, g) => sum + g.reduce((c, w) => c + Math.max(2, w.length), 0),
    0
  );
  const cues: Array<{ startSec: number; endSec: number; text: string }> = [];
  let cursor = segStartSec;

  for (let i = 0; i < groups.length; i++) {
    const g = groups[i];
    const weight = g.reduce((c, w) => c + Math.max(2, w.length), 0);
    const isLast = i === groups.length - 1;
    const rawSpan =
      totalWeight > 0
        ? (weight / totalWeight) * segDurationSec
        : segDurationSec / groups.length;
    const end = isLast
      ? segStartSec + segDurationSec
      : Math.min(segStartSec + segDurationSec, cursor + Math.max(0.35, rawSpan));

    const wrapped = wrapSubtitleLines(g).join('\n');
    cues.push({
      startSec: cursor,
      endSec: Math.max(cursor + 0.15, end),
      text: wrapped,
    });
    cursor = end;
  }

  return cues;
}

/**
 * Generates synchronized `.ass` and `.srt` subtitles strictly from verified audiobook segments.
 * Scales cumulative segment timestamps proportionally if `targetTotalDurationSec` differs slightly
 * (for instance due to soundtrack intro/outro or MP3 frame padding), keeping subtitles locked to audio.
 */
export function generateBookSubtitles(params: {
  outputDir: string;
  segments: SegmentRecord[];
  targetTotalDurationSec?: number;
  width: number;
  height: number;
  title?: string;
}): GeneratedSubtitlesResult {
  const { outputDir, segments, targetTotalDurationSec, width, height, title } = params;
  fs.mkdirSync(outputDir, { recursive: true });

  const ordered = [...segments]
    .filter((s) => s.status === 'completed' && s.textContent.trim().length > 0)
    .sort((a, b) => a.segmentIndex - b.segmentIndex);

  const rawTotalDur = ordered.reduce(
    (acc, s) => acc + Math.max(0.2, Number(s.durationSec ?? Math.max(1, s.wordCount / 2.4))),
    0
  );

  const scaleFactor =
    targetTotalDurationSec && targetTotalDurationSec > 0.5 && rawTotalDur > 0.5
      ? targetTotalDurationSec / rawTotalDur
      : 1.0;

  const isPortrait = height > width;
  const fontSize = isPortrait
    ? Math.max(24, Math.round(height * 0.025))
    : Math.max(22, Math.round(height * 0.04));
  const marginV = isPortrait ? Math.round(height * 0.11) : Math.round(height * 0.08);
  const marginLR = Math.round(width * 0.07);

  const assHeader = [
    '[Script Info]',
    `Title: ${(title || 'Voz de Epona').replace(/\r?\n/g, ' ').slice(0, 120)}`,
    'ScriptType: v4.00+',
    `PlayResX: ${width}`,
    `PlayResY: ${height}`,
    'WrapStyle: 1',
    'ScaledBorderAndShadow: yes',
    '',
    '[V4+ Styles]',
    'Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding',
    `Style: Default,DejaVu Sans,${fontSize},&H00F8FAFC,&H000000FF,&H00090D16,&HA0090D16,-1,0,0,0,100,100,0,0,3,10,0,2,${marginLR},${marginLR},${marginV},1`,
    `Style: Chapter,DejaVu Sans,${Math.max(16, Math.round(fontSize * 0.72))},&H006BF3FF,&H000000FF,&H00090D16,&H80090D16,-1,0,0,0,100,100,0.4,0,3,8,0,8,${marginLR},${marginLR},${Math.round(height * 0.04)},1`,
    '',
    '[Events]',
    'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text',
  ];

  const assLines: string[] = [...assHeader];
  const srtLines: string[] = [];

  let cursorSec = 0;
  let srtIdx = 1;
  let lastChapter: string | null = null;

  for (const seg of ordered) {
    const baseSegDur = Math.max(
      0.2,
      Number(seg.durationSec ?? Math.max(1, seg.wordCount / 2.4))
    );
    const segDur = baseSegDur * scaleFactor;
    const segStart = cursorSec;
    cursorSec += segDur;

    if (seg.chapterTitle && seg.chapterTitle.trim() && seg.chapterTitle.trim() !== lastChapter) {
      lastChapter = seg.chapterTitle.trim();
      const chapterEnd = Math.min(segStart + 3.5, segStart + segDur);
      assLines.push(
        `Dialogue: 1,${formatAssTime(segStart)},${formatAssTime(chapterEnd)},Chapter,,0,0,0,,${cleanAssText(lastChapter.slice(0, 96))}`
      );
    }

    const cues = splitSegmentIntoExactCues(seg.textContent, segStart, segDur);
    for (const cue of cues) {
      assLines.push(
        `Dialogue: 0,${formatAssTime(cue.startSec)},${formatAssTime(cue.endSec)},Default,,0,0,0,,${cleanAssText(cue.text)}`
      );
      srtLines.push(
        `${srtIdx}\n${formatSrtTime(cue.startSec)} --> ${formatSrtTime(cue.endSec)}\n${cue.text}\n`
      );
      srtIdx++;
    }
  }

  const assPath = path.join(outputDir, 'subtitles.ass');
  const srtPath = path.join(outputDir, 'subtitles.srt');
  fs.writeFileSync(assPath, `${assLines.join('\n')}\n`, 'utf8');
  fs.writeFileSync(srtPath, `${srtLines.join('\n')}\n`, 'utf8');

  return {
    assPath,
    srtPath,
    cueCount: Math.max(0, srtIdx - 1),
    totalDurationSec: Number(cursorSec.toFixed(3)),
  };
}

function parseAssTimeSec(ts: string): number {
  const m = /^(\d+):(\d{2}):(\d{2})\.(\d{2})$/.exec(ts.trim());
  if (!m) return 0;
  return (
    Number(m[1]) * 3600 +
    Number(m[2]) * 60 +
    Number(m[3]) +
    Number(m[4]) / 100
  );
}

/**
 * Extracts and time-shifts ASS Dialogue events overlapping [chunkStartSec, chunkEndSec]
 * so chunk-based FFmpeg renders always evaluate subtitles starting accurately at t=0.
 */
export function sliceAssSubtitlesForChunk(params: {
  sourceAssPath: string;
  chunkAssPath: string;
  chunkStartSec: number;
  chunkEndSec: number;
}): { eventCount: number } {
  const { sourceAssPath, chunkAssPath, chunkStartSec, chunkEndSec } = params;
  const content = fs.readFileSync(sourceAssPath, 'utf8');
  const lines = content.split(/\r?\n/);

  const headerLines: string[] = [];
  const eventLines: string[] = [];
  let inEvents = false;

  for (const line of lines) {
    if (line.trim() === '[Events]') {
      inEvents = true;
      headerLines.push(line);
      continue;
    }
    if (!inEvents || line.startsWith('Format:')) {
      headerLines.push(line);
      continue;
    }
    if (line.startsWith('Dialogue:')) {
      const parts = line.split(',');
      if (parts.length >= 10) {
        const start = parseAssTimeSec(parts[1]);
        const end = parseAssTimeSec(parts[2]);
        if (end > chunkStartSec + 0.02 && start < chunkEndSec - 0.02) {
          const relStart = Math.max(0, start - chunkStartSec);
          const relEnd = Math.max(relStart + 0.08, Math.min(chunkEndSec, end) - chunkStartSec);
          parts[1] = formatAssTime(relStart);
          parts[2] = formatAssTime(relEnd);
          eventLines.push(parts.join(','));
        }
      }
    }
  }

  fs.writeFileSync(chunkAssPath, `${[...headerLines, ...eventLines].join('\n')}\n`, 'utf8');
  return { eventCount: eventLines.length };
}

