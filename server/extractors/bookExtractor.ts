import crypto from 'node:crypto';
import path from 'node:path';
import { XMLParser } from 'fast-xml-parser';
import JSZip from 'jszip';
import mammoth from 'mammoth';
import * as pdfjsLib from 'pdfjs-dist/legacy/build/pdf.mjs';
import { getAiClient, hasGeminiApiKey } from '../gemini/client.ts';
import { normalizeBookText, segmentBookText } from '../segmentation/textSegmenter.ts';
import type {
  BookChapter,
  BookFormat,
  BookValidationResult,
  ExtractionMethod,
} from '../types.ts';

export interface ExtractedBookContent {
  title: string;
  author: string;
  language: string;
  sourceFormat: BookFormat;
  extractionMethod: ExtractionMethod;
  ocrUsed: boolean;
  fullText: string;
  chapters: BookChapter[];
  warnings: string[];
  validation: BookValidationResult;
}

function stripHtmlTags(html: string): string {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<\/(p|div|h1|h2|h3|h4|h5|h6|li|blockquote|section|article|tr|br)>/gi, '\n\n')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&mdash;/gi, '—')
    .replace(/&ndash;/gi, '–')
    .replace(/&hellip;/gi, '…')
    .replace(/&#(\d+);/g, (_, num) => String.fromCodePoint(Number(num)))
    .replace(/[ \t]{2,}/g, ' ');
}

function detectChaptersFromText(text: string): BookChapter[] {
  const lines = text.split('\n');
  const chapters: BookChapter[] = [];
  let offset = 0;
  const headingPattern =
    /^(?:#{1,3}\s+.+|(?:CAP[ÍI]TULO|CHAPTER|PARTE|PART|LIVRO|BOOK)\s+(?:[IVXLCDM]+|\d+|[A-ZÁÉÍÓÚÂÊÔÃÕÇ]+)(?:[:.\-–—]\s*.+)?|(?:PR[ÓO]LOGO|PROLOGUE|EP[ÍI]LOGO|EPILOGUE|INTRODU[ÇC][ÃA]O|PREF[ÁA]CIO|CONCLUS[ÃA]O))$/i;

  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed.length >= 3 && trimmed.length <= 120 && headingPattern.test(trimmed)) {
      const cleanTitle = trimmed.replace(/^#{1,3}\s+/, '').trim();
      chapters.push({
        index: chapters.length,
        title: cleanTitle,
        charOffset: offset,
        wordCount: 0,
      });
    }
    offset += line.length + 1;
  }

  for (let i = 0; i < chapters.length; i++) {
    const start = chapters[i].charOffset;
    const end = i + 1 < chapters.length ? chapters[i + 1].charOffset : text.length;
    chapters[i].wordCount = text.slice(start, end).split(/\s+/).filter(Boolean).length;
  }

  return chapters;
}

export function validateExtractedText(
  fullText: string,
  chapters: BookChapter[],
  extraWarnings: string[] = []
): BookValidationResult {
  const normalized = normalizeBookText(fullText);
  const errors: string[] = [];
  const warnings = [...extraWarnings];

  if (!normalized) {
    errors.push('Nenhum texto legível foi encontrado no arquivo importado.');
  }

  const charCount = normalized.length;
  const words = normalized.split(/\s+/).filter(Boolean);
  const wordCount = words.length;

  if (charCount > 0 && charCount < 20) {
    errors.push('O texto extraído é muito curto (mínimo de 20 caracteres válidos).');
  }

  const replacementCount = (normalized.match(/\uFFFD/g) ?? []).length;
  if (charCount > 0 && replacementCount / charCount > 0.05) {
    errors.push(
      'Mais de 5% dos caracteres estão corrompidos ou ilegíveis (falha de codificação).'
    );
  } else if (replacementCount > 0) {
    warnings.push(
      `Foram detectados ${replacementCount} caracteres com codificação incomum no texto.`
    );
  }

  // Check ratio of printable letters/digits/punctuation vs control junk
  const controlChars = (normalized.match(/[\x00-\x08\x0B\x0C\x0E-\x1F]/g) ?? []).length;
  if (charCount > 0 && controlChars / charCount > 0.03) {
    errors.push('O conteúdo contém excesso de caracteres binários não textuais.');
  }

  const estimatedPages = Math.max(1, Math.round(wordCount / 275));
  const estimatedAudioMinutes = Math.max(1, Math.round(wordCount / 145));
  const segments = normalized ? segmentBookText(normalized, chapters) : [];

  const previewStart = normalized.slice(0, 900);
  const previewEnd =
    normalized.length > 900 ? normalized.slice(Math.max(900, normalized.length - 600)) : '';

  const valid = errors.length === 0;
  const status = !valid ? 'invalid' : warnings.length > 0 ? 'warnings' : 'valid';

  return {
    valid,
    status,
    errors,
    warnings,
    wordCount,
    charCount,
    estimatedPages,
    estimatedAudioMinutes,
    estimatedSegments: segments.length,
    previewStart,
    previewEnd,
  };
}

async function extractFromEpub(
  buffer: Buffer,
  fallbackTitle: string
): Promise<{ title: string; author: string; language: string; text: string; chapters: BookChapter[]; warnings: string[] }> {
  const zip = await JSZip.loadAsync(buffer);
  const parser = new XMLParser({ ignoreAttributes: false, attributeNamePrefix: '@_' });
  const warnings: string[] = [];

  const containerFile = zip.file('META-INF/container.xml');
  if (!containerFile) {
    throw new Error('EPUB inválido: arquivo META-INF/container.xml ausente.');
  }
  const containerXml = await containerFile.async('string');
  const containerObj = parser.parse(containerXml);
  const rootfile = containerObj?.container?.rootfiles?.rootfile;
  const opfPath: string | undefined = Array.isArray(rootfile)
    ? rootfile[0]?.['@_full-path']
    : rootfile?.['@_full-path'];

  if (!opfPath || !zip.file(opfPath)) {
    throw new Error('EPUB inválido: arquivo OPF principal não localizado.');
  }

  const opfDir = path.posix.dirname(opfPath);
  const opfXml = await zip.file(opfPath)!.async('string');
  const opf = parser.parse(opfXml);

  const metadata = opf?.package?.metadata ?? {};
  const rawTitle = metadata['dc:title'] ?? metadata.title;
  const rawCreator = metadata['dc:creator'] ?? metadata.creator;
  const rawLang = metadata['dc:language'] ?? metadata.language;

  const extractMetaString = (val: unknown): string => {
    if (!val) return '';
    if (typeof val === 'string') return val.trim();
    if (Array.isArray(val)) return extractMetaString(val[0]);
    if (typeof val === 'object' && '#text' in (val as Record<string, unknown>)) {
      return String((val as Record<string, unknown>)['#text']).trim();
    }
    return '';
  };

  const title = extractMetaString(rawTitle) || fallbackTitle;
  const author = extractMetaString(rawCreator) || 'Autor não informado';
  const language = extractMetaString(rawLang) || 'pt-BR';

  const manifestItems = opf?.package?.manifest?.item ?? [];
  const manifestList = Array.isArray(manifestItems) ? manifestItems : [manifestItems];
  const idToHref = new Map<string, { href: string; mediaType: string }>();

  for (const item of manifestList) {
    if (item?.['@_id'] && item?.['@_href']) {
      idToHref.set(String(item['@_id']), {
        href: decodeURIComponent(String(item['@_href'])),
        mediaType: String(item['@_media-type'] ?? ''),
      });
    }
  }

  const spineRefs = opf?.package?.spine?.itemref ?? [];
  const spineList = Array.isArray(spineRefs) ? spineRefs : [spineRefs];

  const sectionTexts: string[] = [];
  const chapters: BookChapter[] = [];
  let currentOffset = 0;

  for (const ref of spineList) {
    const idref = ref?.['@_idref'];
    if (!idref) continue;
    const entry = idToHref.get(String(idref));
    if (!entry) continue;
    const fullItemPath =
      opfDir === '.' ? entry.href : path.posix.normalize(path.posix.join(opfDir, entry.href));
    const zipEntry = zip.file(fullItemPath) ?? zip.file(entry.href);
    if (!zipEntry) continue;

    const rawHtml = await zipEntry.async('string');
    const headingMatch = rawHtml.match(/<h[1-3][^>]*>([\s\S]*?)<\/h[1-3]>/i);
    const titleMatch = rawHtml.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
    const chapterHeading = stripHtmlTags(headingMatch?.[1] ?? titleMatch?.[1] ?? '').trim();

    const cleaned = normalizeBookText(stripHtmlTags(rawHtml));
    if (!cleaned || cleaned.length < 3) continue;

    if (chapterHeading && chapterHeading.length <= 120) {
      chapters.push({
        index: chapters.length,
        title: chapterHeading,
        charOffset: currentOffset,
        wordCount: cleaned.split(/\s+/).filter(Boolean).length,
      });
    }

    sectionTexts.push(cleaned);
    currentOffset += cleaned.length + 2;
  }

  const fullText = normalizeBookText(sectionTexts.join('\n\n'));
  if (chapters.length === 0) {
    chapters.push(...detectChaptersFromText(fullText));
  }

  return { title, author, language, text: fullText, chapters, warnings };
}

async function runGeminiPdfOcr(buffer: Buffer, pageCount: number): Promise<string> {
  if (!hasGeminiApiKey()) {
    throw new Error(
      'Este PDF parece ser digitalizado (somente imagem) e exige OCR via Gemini, mas GEMINI_API_KEY não está configurada no servidor.'
    );
  }

  // Gemini inlineData limit check (~18 MB safe raw limit for base64 payload)
  const maxPdfBytes = 18 * 1024 * 1024;
  if (buffer.length > maxPdfBytes) {
    throw new Error(
      `O PDF digitalizado possui ${(buffer.length / (1024 * 1024)).toFixed(1)} MB, acima do limite de 18 MB para OCR direto em documento único.`
    );
  }

  const ai = getAiClient();
  const response = await ai.models.generateContent({
    model: 'gemini-4-hydrogen',
    contents: {
      parts: [
        {
          inlineData: {
            mimeType: 'application/pdf',
            data: buffer.toString('base64'),
          },
        },
        {
          text:
            `Você está realizando OCR fiel de um livro digitalizado (${pageCount} páginas). ` +
            'Transcreva INTEGRALMENTE todo o texto do livro em ordem exata de leitura, palavra por palavra, ' +
            'preservando títulos de capítulos e parágrafos. ' +
            'PROIBIDO resumir, parafrasear, traduzir, comentar ou inventar conteúdo. ' +
            'Retorne apenas o texto transcrito do livro.',
        },
      ],
    },
  });

  const text = normalizeBookText(response.text ?? '');
  if (!text) {
    throw new Error('O OCR multimodal não retornou texto legível para este PDF digitalizado.');
  }
  return text;
}

async function extractFromPdf(
  buffer: Buffer,
  fallbackTitle: string
): Promise<{
  title: string;
  author: string;
  text: string;
  chapters: BookChapter[];
  ocrUsed: boolean;
  warnings: string[];
}> {
  const warnings: string[] = [];
  const data = new Uint8Array(buffer);
  const loadingTask = pdfjsLib.getDocument({
    data,
    useSystemFonts: true,
    disableFontFace: true,
  });

  const pdfDoc = await loadingTask.promise;
  try {
    const numPages = pdfDoc.numPages;

    let pdfTitle = fallbackTitle;
    let pdfAuthor = 'Autor não informado';
    try {
      const meta = await pdfDoc.getMetadata();
      const info = (meta?.info ?? {}) as Record<string, unknown>;
      if (typeof info.Title === 'string' && info.Title.trim()) pdfTitle = info.Title.trim();
      if (typeof info.Author === 'string' && info.Author.trim()) pdfAuthor = info.Author.trim();
    } catch {
      // ignore optional metadata failure
    }

    const pageTexts: string[] = [];
    for (let pageNum = 1; pageNum <= numPages; pageNum++) {
      const page = await pdfDoc.getPage(pageNum);
      const content = await page.getTextContent();
      let pageStr = '';
      let lastY: number | null = null;

      for (const item of content.items) {
        if (!('str' in item)) continue;
        const textItem = item as { str: string; transform?: number[]; hasEOL?: boolean };
        const y = Array.isArray(textItem.transform) ? textItem.transform[5] : null;

        if (lastY !== null && y !== null && Math.abs(y - lastY) > 6) {
          pageStr += '\n';
        } else if (pageStr && !pageStr.endsWith(' ') && !pageStr.endsWith('\n')) {
          pageStr += ' ';
        }

        pageStr += textItem.str;
        if (textItem.hasEOL) pageStr += '\n';
        if (y !== null) lastY = y;
      }

      pageTexts.push(normalizeBookText(pageStr));
    }

    const combinedNative = normalizeBookText(pageTexts.join('\n\n'));
    const avgCharsPerPage = numPages > 0 ? combinedNative.length / numPages : combinedNative.length;

    // Detect scanned / image-only PDFs (truly empty text layer or sparse image-only pages)
    if (combinedNative.length < 20 || (numPages >= 2 && avgCharsPerPage < 40)) {
      warnings.push(
        `PDF detectado com camada de texto insuficiente (${Math.round(avgCharsPerPage)} caracteres/página em ${numPages} páginas). Executado OCR integral via Gemini.`
      );
      const ocrText = await runGeminiPdfOcr(buffer, numPages);
      const chapters = detectChaptersFromText(ocrText);
      return {
        title: pdfTitle,
        author: pdfAuthor,
        text: ocrText,
        chapters,
        ocrUsed: true,
        warnings,
      };
    }

    const chapters = detectChaptersFromText(combinedNative);
    return {
      title: pdfTitle,
      author: pdfAuthor,
      text: combinedNative,
      chapters,
      ocrUsed: false,
      warnings,
    };
  } finally {
    await loadingTask.destroy().catch(() => {});
  }
}

export async function extractBookFromFile(
  buffer: Buffer,
  originalFilename: string,
  overrides?: { title?: string; author?: string; language?: string }
): Promise<ExtractedBookContent> {
  const ext = path.extname(originalFilename).toLowerCase().replace('.', '');
  const baseName = path.basename(originalFilename, path.extname(originalFilename)).replace(/[_-]+/g, ' ').trim();
  const fallbackTitle = overrides?.title?.trim() || baseName || 'Livro Importado';

  let format: BookFormat;
  if (ext === 'pdf') format = 'pdf';
  else if (ext === 'epub') format = 'epub';
  else if (ext === 'docx') format = 'docx';
  else if (ext === 'md' || ext === 'markdown') format = 'md';
  else if (ext === 'html' || ext === 'htm') format = 'html';
  else if (ext === 'txt') format = 'txt';
  else {
    throw new Error(
      `Formato não suportado (.${ext || 'desconhecido'}). Formatos aceitos: PDF, EPUB, DOCX, TXT, MD e HTML.`
    );
  }

  let title = fallbackTitle;
  let author = overrides?.author?.trim() || 'Autor não informado';
  let language = overrides?.language?.trim() || 'pt-BR';
  let fullText = '';
  let chapters: BookChapter[] = [];
  let ocrUsed = false;
  let extractionMethod: ExtractionMethod = 'native';
  let warnings: string[] = [];

  if (format === 'txt') {
    let decoded = buffer.toString('utf8');
    if (decoded.includes('\uFFFD')) {
      decoded = buffer.toString('latin1');
      warnings.push('Arquivo TXT decodificado automaticamente em ISO-8859-1 (Latin-1).');
    }
    fullText = normalizeBookText(decoded);
    chapters = detectChaptersFromText(fullText);
  } else if (format === 'md') {
    const rawMd = buffer.toString('utf8');
    fullText = normalizeBookText(
      rawMd
        .replace(/```[\s\S]*?```/g, '')
        .replace(/!\[([^\]]*)\]\([^)]+\)/g, '$1')
        .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
        .replace(/[*_`~>]/g, '')
    );
    chapters = detectChaptersFromText(rawMd);
    if (chapters.length === 0) chapters = detectChaptersFromText(fullText);
  } else if (format === 'html') {
    const rawHtml = buffer.toString('utf8');
    const titleMatch = rawHtml.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
    if (!overrides?.title && titleMatch?.[1]) {
      title = stripHtmlTags(titleMatch[1]).trim() || fallbackTitle;
    }
    fullText = normalizeBookText(stripHtmlTags(rawHtml));
    chapters = detectChaptersFromText(fullText);
  } else if (format === 'docx') {
    const res = await mammoth.extractRawText({ buffer });
    fullText = normalizeBookText(res.value);
    if (res.messages?.length > 0) {
      warnings.push(`DOCX processado com ${res.messages.length} aviso(s) estrutural(is).`);
    }
    chapters = detectChaptersFromText(fullText);
  } else if (format === 'epub') {
    const res = await extractFromEpub(buffer, fallbackTitle);
    title = overrides?.title?.trim() || res.title;
    author = overrides?.author?.trim() || res.author;
    language = overrides?.language?.trim() || res.language;
    fullText = res.text;
    chapters = res.chapters;
    warnings = res.warnings;
  } else if (format === 'pdf') {
    const res = await extractFromPdf(buffer, fallbackTitle);
    title = overrides?.title?.trim() || res.title;
    author = overrides?.author?.trim() || res.author;
    fullText = res.text;
    chapters = res.chapters;
    ocrUsed = res.ocrUsed;
    extractionMethod = ocrUsed ? 'ocr_gemini' : 'native';
    warnings = res.warnings;
  }

  const validation = validateExtractedText(fullText, chapters, warnings);

  return {
    title,
    author,
    language,
    sourceFormat: format,
    extractionMethod,
    ocrUsed,
    fullText,
    chapters,
    warnings: validation.warnings,
    validation,
  };
}

export function extractBookFromPastedText(
  rawText: string,
  title: string,
  author = 'Autor não informado',
  language = 'pt-BR'
): ExtractedBookContent {
  const fullText = normalizeBookText(rawText);
  const chapters = detectChaptersFromText(fullText);
  const validation = validateExtractedText(fullText, chapters);

  return {
    title: title.trim() || 'Texto Importado',
    author: author.trim() || 'Autor não informado',
    language: language.trim() || 'pt-BR',
    sourceFormat: 'text',
    extractionMethod: 'pasted',
    ocrUsed: false,
    fullText,
    chapters,
    warnings: validation.warnings,
    validation,
  };
}

export function computeTextHash(text: string): string {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}
