import crypto from 'node:crypto';
import type { BookChapter } from '../types.ts';

export interface TextSegmentChunk {
  segmentIndex: number;
  chapterTitle: string | null;
  textContent: string;
  textHash: string;
  charCount: number;
  wordCount: number;
}

const TARGET_SEGMENT_CHARS = 1400;
const MAX_SEGMENT_CHARS = 1950;
const MIN_SEGMENT_CHARS = 260;

export function normalizeBookText(raw: string): string {
  return raw
    .replace(/\uFEFF/g, '')
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function splitLongParagraph(paragraph: string, maxChars: number): string[] {
  if (paragraph.length <= maxChars) {
    return [paragraph];
  }

  // Split by sentence boundaries without losing punctuation or words
  const sentenceRegex = /[^.!?…]+(?:[.!?…]+["”’')\]]*|\s*$)/g;
  const sentences = paragraph.match(sentenceRegex) ?? [paragraph];
  const chunks: string[] = [];
  let current = '';

  for (const rawSentence of sentences) {
    const sentence = rawSentence.trim();
    if (!sentence) continue;

    if (sentence.length > maxChars) {
      if (current) {
        chunks.push(current.trim());
        current = '';
      }
      // Split overly long sentence on commas/semicolons, then words
      const words = sentence.split(/\s+/);
      let wordBuf = '';
      for (const w of words) {
        if (wordBuf.length + w.length + 1 > maxChars) {
          if (wordBuf) chunks.push(wordBuf.trim());
          wordBuf = w;
        } else {
          wordBuf = wordBuf ? `${wordBuf} ${w}` : w;
        }
      }
      if (wordBuf) chunks.push(wordBuf.trim());
      continue;
    }

    if (current && current.length + sentence.length + 1 > maxChars) {
      chunks.push(current.trim());
      current = sentence;
    } else {
      current = current ? `${current} ${sentence}` : sentence;
    }
  }

  if (current.trim()) {
    chunks.push(current.trim());
  }

  return chunks;
}

export function segmentBookText(
  normalizedText: string,
  chapters: BookChapter[] = [],
  options?: { targetChars?: number; maxChars?: number; minChars?: number }
): TextSegmentChunk[] {
  const targetChars = options?.targetChars ?? TARGET_SEGMENT_CHARS;
  const maxChars = options?.maxChars ?? MAX_SEGMENT_CHARS;
  const minChars = options?.minChars ?? MIN_SEGMENT_CHARS;

  const cleanText = normalizeBookText(normalizedText);
  if (!cleanText) return [];

  const sortedChapters = [...chapters].sort((a, b) => a.charOffset - b.charOffset);

  const findChapterAtOffset = (offset: number): string | null => {
    let active: string | null = null;
    for (const ch of sortedChapters) {
      if (ch.charOffset <= offset + 20) {
        active = ch.title;
      } else {
        break;
      }
    }
    return active;
  };

  // Split into paragraphs while keeping track of approximate offsets
  const rawParagraphs = cleanText.split(/\n\n+/);
  interface ParagraphEntry {
    text: string;
    chapterTitle: string | null;
    startsNewChapter: boolean;
  }

  const entries: ParagraphEntry[] = [];
  let cursor = 0;
  let lastChapter: string | null = null;

  for (const rawP of rawParagraphs) {
    const trimmed = rawP.trim();
    if (!trimmed) continue;
    const foundAt = cleanText.indexOf(trimmed, cursor);
    const offset = foundAt >= 0 ? foundAt : cursor;
    cursor = offset + trimmed.length;

    const chTitle = findChapterAtOffset(offset);
    const startsNewChapter = chTitle !== null && chTitle !== lastChapter;
    lastChapter = chTitle;

    const pieces = splitLongParagraph(trimmed, maxChars);
    pieces.forEach((piece, idx) => {
      entries.push({
        text: piece,
        chapterTitle: chTitle,
        startsNewChapter: startsNewChapter && idx === 0,
      });
    });
  }

  const rawSegments: Array<{ chapterTitle: string | null; text: string }> = [];
  let buffer = '';
  let bufferChapter: string | null = null;

  for (const entry of entries) {
    // Force flush at chapter transition if buffer is already substantial
    if (entry.startsNewChapter && buffer.length >= minChars) {
      rawSegments.push({ chapterTitle: bufferChapter, text: buffer.trim() });
      buffer = entry.text;
      bufferChapter = entry.chapterTitle;
      continue;
    }

    const combinedLen = buffer ? buffer.length + 2 + entry.text.length : entry.text.length;
    if (buffer && combinedLen > targetChars && buffer.length >= minChars) {
      rawSegments.push({ chapterTitle: bufferChapter, text: buffer.trim() });
      buffer = entry.text;
      bufferChapter = entry.chapterTitle;
    } else if (buffer && combinedLen > maxChars) {
      rawSegments.push({ chapterTitle: bufferChapter, text: buffer.trim() });
      buffer = entry.text;
      bufferChapter = entry.chapterTitle;
    } else {
      if (!buffer) {
        bufferChapter = entry.chapterTitle;
        buffer = entry.text;
      } else {
        buffer = `${buffer}\n\n${entry.text}`;
      }
    }
  }

  if (buffer.trim()) {
    // If trailing remainder is tiny and shares chapter with previous segment, merge if within maxChars
    const lastSeg = rawSegments[rawSegments.length - 1];
    if (
      lastSeg &&
      buffer.trim().length < minChars &&
      lastSeg.chapterTitle === bufferChapter &&
      lastSeg.text.length + 2 + buffer.trim().length <= maxChars
    ) {
      lastSeg.text = `${lastSeg.text}\n\n${buffer.trim()}`;
    } else {
      rawSegments.push({ chapterTitle: bufferChapter, text: buffer.trim() });
    }
  }

  return rawSegments.map((seg, idx) => {
    const words = seg.text.split(/\s+/).filter(Boolean).length;
    const hash = crypto.createHash('sha256').update(seg.text, 'utf8').digest('hex').slice(0, 16);
    return {
      segmentIndex: idx,
      chapterTitle: seg.chapterTitle,
      textContent: seg.text,
      textHash: hash,
      charCount: seg.text.length,
      wordCount: words,
    };
  });
}
