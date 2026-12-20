import type { PronunciationEntry } from '../types.ts';

function escapeRegex(input: string): string {
  return input.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

const LITERARY_DEFAULT_PRONUNCIATION_HINTS: Array<{
  term: string;
  phoneticHint: string;
  caseSensitive: boolean;
}> = [
  { term: 'Edgar Allan Poe', phoneticHint: 'Édgar Alãn Pô', caseSensitive: false },
  { term: 'Nyarlathotep', phoneticHint: 'Niarlatotép', caseSensitive: false },
  { term: 'Yog-Sothoth', phoneticHint: 'Ióg Sotót', caseSensitive: false },
  { term: 'Shakespeare', phoneticHint: 'Shêikspir', caseSensitive: false },
  { term: 'Azathoth', phoneticHint: 'Azatôt', caseSensitive: false },
  { term: 'Shoggoth', phoneticHint: 'Shogóth', caseSensitive: false },
  { term: 'Lovecraft', phoneticHint: 'Lóvecréft', caseSensitive: false },
  { term: 'Sherlock', phoneticHint: 'Shérlok', caseSensitive: false },
  { term: 'Cthulhu', phoneticHint: 'Cutúlu', caseSensitive: false },
  { term: "R'lyeh", phoneticHint: 'Reláiê', caseSensitive: false },
  { term: 'Holmes', phoneticHint: 'Hôlmis', caseSensitive: false },
  { term: 'Watson', phoneticHint: 'Uótson', caseSensitive: false },
];

/**
 * Applies phonetic pronunciation hints ONLY to transient TTS synthesis text.
 * NEVER modifies or overwrites book.txt, database textContent, or displayed book prose.
 */
export function applyPronunciationDictionaryForEngine(
  originalText: string,
  entries: PronunciationEntry[],
  options?: { applyLiteraryFallbackHints?: boolean }
): { textForTts: string; appliedTerms: string[] } {
  if (!originalText) {
    return { textForTts: originalText, appliedTerms: [] };
  }

  const userTermsLower = new Set(entries.map((e) => e.term.trim().toLowerCase()).filter(Boolean));
  const mergedEntries: Array<{ term: string; phoneticHint: string; caseSensitive: boolean }> = [
    ...entries
      .filter((e) => e.term.trim() && e.phoneticHint.trim())
      .map((e) => ({
        term: e.term.trim(),
        phoneticHint: e.phoneticHint.trim(),
        caseSensitive: Boolean(e.caseSensitive),
      })),
  ];

  if (options?.applyLiteraryFallbackHints) {
    for (const hint of LITERARY_DEFAULT_PRONUNCIATION_HINTS) {
      if (!userTermsLower.has(hint.term.toLowerCase())) {
        mergedEntries.push(hint);
      }
    }
  }

  if (mergedEntries.length === 0) {
    return { textForTts: originalText, appliedTerms: [] };
  }

  // Sort longer terms first so multi-word or compound names take precedence safely
  const ordered = mergedEntries.sort((a, b) => b.term.length - a.term.length);

  let working = originalText;
  const appliedTerms: string[] = [];

  for (const entry of ordered) {
    const escaped = escapeRegex(entry.term);
    const flags = entry.caseSensitive ? 'gu' : 'giu';
    // Unicode letter/digit boundaries prevent corrupting partial substrings of unrelated words
    const pattern = new RegExp(`(^|[^\\p{L}\\p{N}_])(${escaped})(?=$|[^\\p{L}\\p{N}_])`, flags);
    let matched = false;
    working = working.replace(pattern, (_full, prefix: string) => {
      matched = true;
      return `${prefix}${entry.phoneticHint}`;
    });
    if (matched) {
      appliedTerms.push(entry.term);
    }
  }

  return { textForTts: working, appliedTerms };
}

/**
 * Identifies uncommon proper names, foreign-looking words, or complex mythological/technical terms
 * to suggest optional pronunciation dictionary entries without altering the book.
 */
export function suggestPronunciationCandidates(bookText: string, limit = 16): Array<{
  term: string;
  category: PronunciationEntry['category'];
  occurrences: number;
}> {
  if (!bookText) return [];

  const counts = new Map<string, number>();
  // Look for capitalized words inside sentences or words with unusual Portuguese consonant clusters
  const tokenRegex = /\b[\p{L}'-]{4,28}\b/gu;
  let m: RegExpExecArray | null;
  while ((m = tokenRegex.exec(bookText)) !== null) {
    const word = m[0];
    const hasUnusualCluster =
      /(cth|r'l|ygg|kh|th|ph|sh|sch|zz|ae|oe|x'|'z|nyar|shog|azath)/i.test(word) ||
      (/[A-ZÀ-Ý]/.test(word[0]) && /[ykwhxz]/i.test(word));
    if (hasUnusualCluster) {
      counts.set(word, (counts.get(word) ?? 0) + 1);
    }
  }

  return Array.from(counts.entries())
    .filter(([, count]) => count >= 1)
    .sort((a, b) => b[1] - a[1])
    .slice(0, limit)
    .map(([term, occurrences]) => ({
      term,
      category: /(cth|r'l|azath|nyar|shog|ygg)/i.test(term)
        ? 'mitologico'
        : /[A-ZÀ-Ý]/.test(term[0])
          ? 'nome_proprio'
          : 'estrangeiro',
      occurrences,
    }));
}
