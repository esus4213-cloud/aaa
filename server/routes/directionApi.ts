import crypto from 'node:crypto';
import fs from 'node:fs';
import express, { type NextFunction, type Request, type Response } from 'express';
import { store } from '../db.ts';
import {
  compareActingStyles,
  evaluateNaturalnessReport,
} from '../direction/directionExecutor.ts';
import {
  DEFAULT_DIRECTION_SETTINGS,
  EMOTION_LIBRARY,
  getEmotionPreset,
  getEngineDirectionCapabilities,
  NARRATION_STYLES,
  NARRATOR_PROFILES,
} from '../direction/emotionLibrary.ts';
import {
  analyzeBookNarrativeDirection,
  recalculatePlanProsody,
} from '../direction/literaryAnalyzer.ts';
import {
  analyzeDubbingSceneSequence,
  CINEMATIC_GENRE_PROFILES,
  DUBBING_EMOTION_CATALOG,
} from '../direction/dubbingStudio.ts';
import { auditJobQuality } from '../direction/qualityAuditor.ts';
import {
  applyStudioVocalChain,
  STUDIO_VOCAL_PRESETS,
} from '../direction/studioVocalChain.ts';
import { suggestPronunciationCandidates } from '../direction/pronunciationDict.ts';
import {
  defaultProviderRegistry,
  getProviderManagerState,
  pickCompatibleVoiceForLanguage,
} from '../tts/providers.ts';
import { jobRunner } from '../worker/jobRunner.ts';
import type {
  CharacterActingProfile,
  NarrativeDirectionSettings,
  PronunciationEntry,
  SuspenseStage,
} from '../types.ts';

function asyncHandler(
  fn: (req: Request, res: Response, next: NextFunction) => Promise<void> | void
) {
  return (req: Request, res: Response, next: NextFunction) => {
    Promise.resolve(fn(req, res, next)).catch(next);
  };
}

export function createDirectionApiRouter(): express.Router {
  const router = express.Router();

  router.get('/library', (_req: Request, res: Response) => {
    res.json({
      emotions: EMOTION_LIBRARY,
      narratorProfiles: NARRATOR_PROFILES,
      narrationStyles: NARRATION_STYLES,
      defaultSettings: DEFAULT_DIRECTION_SETTINGS,
      presets: store.listDirectionPresets(),
    });
  });

  router.get('/presets', (_req: Request, res: Response) => {
    res.json({ presets: store.listDirectionPresets() });
  });

  router.post('/presets', (req: Request, res: Response) => {
    const { name, description, settings, id } = (req.body ?? {}) as {
      id?: string;
      name?: string;
      description?: string;
      settings?: Partial<NarrativeDirectionSettings>;
    };

    if (!name?.trim() || !settings) {
      res.status(400).json({ error: 'Nome e configurações do preset são obrigatórios.' });
      return;
    }

    const mergedSettings: NarrativeDirectionSettings = {
      ...DEFAULT_DIRECTION_SETTINGS,
      ...settings,
      resources: {
        ...DEFAULT_DIRECTION_SETTINGS.resources,
        ...(settings.resources ?? {}),
      },
      fidelity: {
        ...DEFAULT_DIRECTION_SETTINGS.fidelity,
        ...(settings.fidelity ?? {}),
      },
    };

    const saved = store.saveDirectionPreset({
      id: id || `preset_${crypto.randomUUID().replace(/-/g, '').slice(0, 10)}`,
      name: name.trim(),
      description: description?.trim() || '',
      settings: mergedSettings,
    });

    res.status(201).json({
      preset: saved,
      presets: store.listDirectionPresets(),
    });
  });

  router.delete('/presets/:presetId', (req: Request, res: Response) => {
    const presetId = String(req.params.presetId);
    store.deleteDirectionPreset(presetId);
    res.json({ presets: store.listDirectionPresets() });
  });

  router.get(
    '/capabilities',
    asyncHandler(async (req: Request, res: Response) => {
      const state = await getProviderManagerState();
      const providerId = String(req.query.providerId || state.config.primaryProviderId);
      const pInfo =
        state.providers.find((p) => p.id === providerId) ?? state.providers[0];
      const voiceId = String(req.query.voiceId || pInfo?.voices[0]?.id || 'Kore');

      const capabilities = getEngineDirectionCapabilities({
        providerId: pInfo?.id || providerId,
        providerName: pInfo?.name,
        engineType: pInfo?.engineType ?? 'piper_local',
        voiceId,
      });

      res.json({ capabilities });
    })
  );

  router.get(
    '/books/:bookId/plan',
    asyncHandler(async (req: Request, res: Response) => {
      const bookId = String(req.params.bookId);
      const book = store.getBook(bookId);
      if (!book) {
        res.status(404).json({ error: 'Livro não encontrado.' });
        return;
      }

      const plan = store.getBookDirectionPlan(bookId);
      const pronunciations = store.listBookPronunciations(bookId);
      let suggestedPronunciations: Array<{
        term: string;
        category: PronunciationEntry['category'];
        occurrences: number;
      }> = [];

      if (fs.existsSync(book.fullTextPath)) {
        const raw = fs.readFileSync(book.fullTextPath, 'utf8');
        const existingTerms = new Set(pronunciations.map((p) => p.term.toLowerCase()));
        suggestedPronunciations = suggestPronunciationCandidates(raw).filter(
          (s) => !existingTerms.has(s.term.toLowerCase())
        );
      }

      const state = await getProviderManagerState();
      const providerId = String(req.query.providerId || state.config.primaryProviderId);
      const pInfo = state.providers.find((p) => p.id === providerId) ?? state.providers[0];
      const voiceId = String(req.query.voiceId || pInfo?.voices[0]?.id || 'Kore');
      const capabilities = getEngineDirectionCapabilities({
        providerId: pInfo?.id || providerId,
        providerName: pInfo?.name,
        engineType: pInfo?.engineType ?? 'piper_local',
        voiceId,
      });

      const naturalness = plan
        ? evaluateNaturalnessReport({
            plan,
            segments: [],
            pronunciations,
            capabilities,
          })
        : null;

      res.json({
        plan,
        pronunciations,
        suggestedPronunciations,
        capabilities,
        naturalness,
      });
    })
  );

  router.post(
    '/books/:bookId/analyze',
    asyncHandler(async (req: Request, res: Response) => {
      const bookId = String(req.params.bookId);
      const book = store.getBook(bookId);
      if (!book) {
        res.status(404).json({ error: 'Livro não encontrado.' });
        return;
      }
      if (!fs.existsSync(book.fullTextPath)) {
        res.status(404).json({ error: 'Texto integral do livro não encontrado no servidor.' });
        return;
      }

      const { settings, providerId, voiceId } = (req.body ?? {}) as {
        settings?: Partial<NarrativeDirectionSettings>;
        providerId?: string;
        voiceId?: string;
      };

      const state = await getProviderManagerState();
      const chosenProviderId = providerId || state.config.primaryProviderId;
      const pInfo =
        state.providers.find((p) => p.id === chosenProviderId) ?? state.providers[0];
      const compatibleVoice =
        (pInfo && pickCompatibleVoiceForLanguage(pInfo, book.language, voiceId)) ??
        pInfo?.voices[0];
      const chosenVoiceId = voiceId || compatibleVoice?.id || 'Kore';

      const fullText = fs.readFileSync(book.fullTextPath, 'utf8');
      const plan = await analyzeBookNarrativeDirection({
        book,
        fullText,
        settings,
        availableVoiceIds: pInfo?.voices.map((v) => v.id) ?? [chosenVoiceId],
        defaultVoiceId: chosenVoiceId,
      });

      if (pInfo) {
        for (const ch of plan.characters) {
          const foundVoice = pInfo.voices.find((v) => v.id === ch.assignedVoiceId);
          if (foundVoice) ch.assignedVoiceName = foundVoice.name;
        }
      }

      const saved = store.saveBookDirectionPlan(plan);
      const pronunciations = store.listBookPronunciations(bookId);
      const capabilities = getEngineDirectionCapabilities({
        providerId: pInfo?.id || chosenProviderId,
        providerName: pInfo?.name,
        engineType: pInfo?.engineType ?? 'piper_local',
        voiceId: chosenVoiceId,
      });
      const naturalness = evaluateNaturalnessReport({
        plan: saved,
        segments: [],
        pronunciations,
        capabilities,
      });

      res.json({ plan: saved, naturalness, capabilities });
    })
  );

  router.put(
    '/books/:bookId/settings',
    asyncHandler(async (req: Request, res: Response) => {
      const bookId = String(req.params.bookId);
      if (!store.getBook(bookId)) {
        res.status(404).json({ error: 'Livro não encontrado.' });
        return;
      }
      const existing = store.getBookDirectionPlan(bookId);
      if (!existing) {
        res.status(404).json({ error: 'Analise o livro primeiro antes de ajustar o plano.' });
        return;
      }
      const { settings, providerId, voiceId } = (req.body ?? {}) as {
        settings?: Partial<NarrativeDirectionSettings>;
        providerId?: string;
        voiceId?: string;
      };
      const updatedPlan = recalculatePlanProsody(existing, settings);
      const saved = store.saveBookDirectionPlan(updatedPlan);

      const state = await getProviderManagerState();
      const pInfo = state.providers.find((p) => p.id === (providerId || state.config.primaryProviderId));
      const capabilities = getEngineDirectionCapabilities({
        providerId: pInfo?.id || state.config.primaryProviderId,
        providerName: pInfo?.name,
        engineType: pInfo?.engineType ?? 'piper_local',
        voiceId: voiceId || pInfo?.voices[0]?.id || 'Kore',
      });
      const naturalness = evaluateNaturalnessReport({
        plan: saved,
        segments: [],
        pronunciations: store.listBookPronunciations(bookId),
        capabilities,
      });

      res.json({ plan: saved, naturalness });
    })
  );

  router.put(
    '/books/:bookId/scenes/:sceneId',
    asyncHandler(async (req: Request, res: Response) => {
      const bookId = String(req.params.bookId);
      const sceneId = String(req.params.sceneId);
      if (!store.getBook(bookId)) {
        res.status(404).json({ error: 'Livro não encontrado.' });
        return;
      }
      const plan = store.getBookDirectionPlan(bookId);
      if (!plan) {
        res.status(404).json({ error: 'Plano de direção narrativa não encontrado para este livro.' });
        return;
      }

      const sceneIdx = plan.scenes.findIndex((s) => s.id === sceneId);
      if (sceneIdx === -1) {
        res.status(404).json({ error: 'Cena não encontrada no plano.' });
        return;
      }

      const patch = (req.body ?? {}) as Partial<{
        emotionId: string;
        suspenseStage: SuspenseStage;
        pauseBeforeMs: number;
        pauseAfterMs: number;
        speedMultiplier: number;
        dominantSpeaker: string;
        voiceId: string | null;
        directorCue: string;
      }>;

      const cur = plan.scenes[sceneIdx];
      const nextEmotion = patch.emotionId ? getEmotionPreset(patch.emotionId) : getEmotionPreset(cur.emotionId);
      plan.scenes[sceneIdx] = {
        ...cur,
        emotionId: nextEmotion.id,
        emotionLabel: nextEmotion.label,
        suspenseStage: patch.suspenseStage ?? cur.suspenseStage,
        pauseBeforeMs:
          typeof patch.pauseBeforeMs === 'number'
            ? Math.max(0, Math.min(1800, patch.pauseBeforeMs))
            : cur.pauseBeforeMs,
        pauseAfterMs:
          typeof patch.pauseAfterMs === 'number'
            ? Math.max(0, Math.min(1800, patch.pauseAfterMs))
            : cur.pauseAfterMs,
        speedMultiplier:
          typeof patch.speedMultiplier === 'number'
            ? Math.max(0.75, Math.min(1.25, patch.speedMultiplier))
            : cur.speedMultiplier,
        dominantSpeaker: patch.dominantSpeaker?.trim() || cur.dominantSpeaker,
        voiceId: patch.voiceId !== undefined ? patch.voiceId : cur.voiceId,
        directorCue: patch.directorCue !== undefined ? patch.directorCue : cur.directorCue,
        userEdited: true,
      };

      const recalculated = recalculatePlanProsody(plan);
      const saved = store.saveBookDirectionPlan(recalculated);
      const updatedScene = saved.scenes.find((s) => s.id === sceneId);

      res.json({ plan: saved, scene: updatedScene });
    })
  );

  router.post('/books/:bookId/accept-all', (req: Request, res: Response) => {
    const bookId = String(req.params.bookId);
    if (!store.getBook(bookId)) {
      res.status(404).json({ error: 'Livro não encontrado.' });
      return;
    }
    const plan = store.getBookDirectionPlan(bookId);
    if (!plan) {
      res.status(404).json({ error: 'Plano de direção narrativa não encontrado.' });
      return;
    }
    plan.acceptedAll = true;
    const saved = store.saveBookDirectionPlan(plan);
    res.json({ ok: true, plan: saved });
  });

  // Pre-generation character casting & voice consistency editor
  router.put(
    '/books/:bookId/characters',
    asyncHandler(async (req: Request, res: Response) => {
      const bookId = String(req.params.bookId);
      if (!store.getBook(bookId)) {
        res.status(404).json({ error: 'Livro não encontrado.' });
        return;
      }
      const plan = store.getBookDirectionPlan(bookId);
      if (!plan) {
        res.status(404).json({ error: 'Analise o livro antes de editar o elenco de personagens.' });
        return;
      }

      const { characters } = (req.body ?? {}) as {
        characters?: Array<{
          name: string;
          role?: CharacterActingProfile['role'];
          assignedVoiceId: string;
          assignedVoiceName?: string;
          baseSpeed?: number;
          vocalNotes?: string;
        }>;
      };

      if (!Array.isArray(characters)) {
        res.status(400).json({ error: 'Lista de personagens inválida.' });
        return;
      }

      const state = await getProviderManagerState();
      const allVoices = state.providers.flatMap((p) => p.voices);

      const updatesByName = new Map(
        characters
          .filter((c) => c && c.name?.trim())
          .map((c) => [c.name.trim().toLowerCase(), c])
      );

      const nextCharacters: CharacterActingProfile[] = plan.characters.map((existing) => {
        const upd = updatesByName.get(existing.name.toLowerCase());
        if (!upd) return existing;
        const matchedVoice = allVoices.find((v) => v.id === upd.assignedVoiceId);
        return {
          ...existing,
          role: upd.role ?? existing.role,
          assignedVoiceId: upd.assignedVoiceId || existing.assignedVoiceId,
          assignedVoiceName:
            upd.assignedVoiceName || matchedVoice?.name || upd.assignedVoiceId || existing.assignedVoiceName,
          baseSpeed:
            typeof upd.baseSpeed === 'number'
              ? Math.max(0.8, Math.min(1.25, upd.baseSpeed))
              : existing.baseSpeed,
          vocalNotes: upd.vocalNotes !== undefined ? upd.vocalNotes : existing.vocalNotes,
        };
      });

      // Add any custom user-declared character not yet in plan
      for (const [lowerName, upd] of updatesByName.entries()) {
        if (!nextCharacters.some((c) => c.name.toLowerCase() === lowerName)) {
          const matchedVoice = allVoices.find((v) => v.id === upd.assignedVoiceId);
          nextCharacters.push({
            name: upd.name.trim(),
            role: upd.role ?? 'secundario',
            assignedVoiceId: upd.assignedVoiceId,
            assignedVoiceName: upd.assignedVoiceName || matchedVoice?.name || upd.assignedVoiceId,
            baseSpeed:
              typeof upd.baseSpeed === 'number'
                ? Math.max(0.8, Math.min(1.25, upd.baseSpeed))
                : 1.0,
            intensityRange: [0.35, 0.9],
            dialogueCount: 0,
            dominantEmotions: ['calmaria'],
            vocalNotes: upd.vocalNotes || 'Personagem adicionado manualmente antes da geração.',
          });
        }
      }

      plan.characters = nextCharacters;
      for (const ch of nextCharacters) {
        plan.memory.activeCharacters[ch.name] = {
          assignedVoiceId: ch.assignedVoiceId,
          lastEmotionId: ch.dominantEmotions[0] || 'calmaria',
          appearances: ch.dialogueCount,
        };
      }

      const saved = store.saveBookDirectionPlan(plan);
      res.json({ ok: true, plan: saved });
    })
  );

  // Pronunciation dictionary endpoints (never touches original book text)
  router.get('/books/:bookId/pronunciations', (req: Request, res: Response) => {
    const bookId = String(req.params.bookId);
    res.json({ pronunciations: store.listBookPronunciations(bookId) });
  });

  router.post('/books/:bookId/pronunciations', (req: Request, res: Response) => {
    const bookId = String(req.params.bookId);
    const book = store.getBook(bookId);
    if (!book) {
      res.status(404).json({ error: 'Livro não encontrado.' });
      return;
    }

    const { term, phoneticHint, category, notes, caseSensitive, id } = (req.body ?? {}) as {
      id?: string;
      term?: string;
      phoneticHint?: string;
      category?: PronunciationEntry['category'];
      notes?: string;
      caseSensitive?: boolean;
    };

    if (!term?.trim() || !phoneticHint?.trim()) {
      res.status(400).json({ error: 'Termo original e pronúncia fonética são obrigatórios.' });
      return;
    }

    const saved = store.upsertBookPronunciation({
      id: id || `pron_${crypto.randomUUID().replace(/-/g, '').slice(0, 10)}`,
      bookId,
      term: term.trim(),
      phoneticHint: phoneticHint.trim(),
      category: category || 'nome_proprio',
      notes: notes?.trim() || '',
      caseSensitive: Boolean(caseSensitive),
    });

    res.status(201).json({
      entry: saved,
      pronunciations: store.listBookPronunciations(bookId),
    });
  });

  router.delete('/books/:bookId/pronunciations/:entryId', (req: Request, res: Response) => {
    const bookId = String(req.params.bookId);
    const entryId = String(req.params.entryId);
    store.deleteBookPronunciation(bookId, entryId);
    res.json({ pronunciations: store.listBookPronunciations(bookId) });
  });

  // Side-by-side acting sample comparison using exact chosen engine & settings
  router.post(
    '/compare-samples',
    asyncHandler(async (req: Request, res: Response) => {
      const { text, styles, providerId, voiceId, language, bookId, settings } = (req.body ??
        {}) as {
        text?: string;
        styles?: string[];
        providerId?: string;
        voiceId?: string;
        language?: string;
        bookId?: string;
        settings?: Partial<NarrativeDirectionSettings>;
      };

      if (!text?.trim()) {
        res.status(400).json({ error: 'Informe um trecho de texto para comparar as atuações.' });
        return;
      }

      const state = await getProviderManagerState();
      const targetProviderId = providerId || state.config.primaryProviderId;
      const pInfo = state.providers.find((p) => p.id === targetProviderId);
      const adapter = defaultProviderRegistry[targetProviderId];

      if (!pInfo || !adapter) {
        res.status(400).json({ error: `Provedor inválido para amostra: ${targetProviderId}` });
        return;
      }
      if (!pInfo.configured) {
        res.status(400).json({
          error: `O motor ${pInfo.name} não está configurado no servidor no momento.`,
        });
        return;
      }

      const chosenVoice =
        pickCompatibleVoiceForLanguage(pInfo, language || 'pt-BR', voiceId) ?? pInfo.voices[0];
      const chosenVoiceId = voiceId || chosenVoice?.id || 'Kore';
      const pronunciations = bookId ? store.listBookPronunciations(bookId) : [];

      const samples = await compareActingStyles({
        text,
        styles: Array.isArray(styles) && styles.length > 0 ? styles : ['natural', 'dramatico', 'suspense'],
        provider: adapter,
        providerInfo: pInfo,
        voiceId: chosenVoiceId,
        language: language || 'pt-BR',
        baseSettings: settings,
        pronunciations,
      });

      const capabilities = getEngineDirectionCapabilities({
        providerId: pInfo.id,
        providerName: pInfo.name,
        engineType: pInfo.engineType,
        voiceId: chosenVoiceId,
      });

      res.json({ ok: true, samples, capabilities });
    })
  );

  // Naturalness & Continuity Report for a specific job
  router.get(
    '/jobs/:jobId/naturalness',
    asyncHandler(async (req: Request, res: Response) => {
      const jobId = String(req.params.jobId);
      const job = store.getJob(jobId);
      if (!job) {
        res.status(404).json({ error: 'Trabalho não encontrado.' });
        return;
      }

      const plan = store.getBookDirectionPlan(job.bookId);
      const pronunciations = store.listBookPronunciations(job.bookId);
      const segments = store.listSegments(jobId);
      const state = await getProviderManagerState();
      const pInfo = state.providers.find((p) => p.id === job.providerId);
      const capabilities = getEngineDirectionCapabilities({
        providerId: job.providerId,
        providerName: pInfo?.name,
        engineType: pInfo?.engineType ?? 'piper_local',
        voiceId: job.voiceId,
      });

      const report = evaluateNaturalnessReport({
        plan,
        segments,
        pronunciations,
        capabilities,
      });
      store.saveJobNaturalnessReport(jobId, report);

      res.json({
        report,
        directionConfig: job.directionConfig ?? null,
        memory: plan?.memory ?? null,
        capabilities,
      });
    })
  );

  // --- Professional Dubbing Studio Endpoints (100% free, local, honest) ---

  router.get('/dubbing-catalog', (_req: Request, res: Response) => {
    res.json({
      emotions: DUBBING_EMOTION_CATALOG,
      genres: CINEMATIC_GENRE_PROFILES,
      studioVocalPresets: STUDIO_VOCAL_PRESETS,
      piperCapabilitiesNote: {
        supported: [
          'length_scale (ritmo/velocidade)',
          'noise_scale (variação expressiva)',
          'noise_w (cadência prosódica)',
          'sentence_silence (respiração/pausa entre frases)',
          'speaker (apenas em modelos multi-locutor)',
          'cadeia de colocação/masterização vocal via FFmpeg (EQ, de-esser, compressão leve, limitador)',
          'troca real de modelo ONNX para personagens distintos',
        ],
        notNativeInPiper: [
          'choro, risada, suspiro orgânico ou sussurro real dentro da rede VITS',
          'controle independente de tom fundamental (pitch) sem distorção artificial',
          'SSML nativo (<prosody>, <break>, <emphasis>)',
        ],
      },
    });
  });

  router.post('/dubbing-plan/preview', (req: Request, res: Response) => {
    const { text, genre, baseLengthScale, baseNoiseScale, baseNoiseW } = (req.body ?? {}) as {
      text?: string;
      genre?: string;
      baseLengthScale?: number;
      baseNoiseScale?: number;
      baseNoiseW?: number;
    };
    if (!text?.trim()) {
      res.status(400).json({ error: 'Informe um trecho narrativo para gerar o plano de dublagem.' });
      return;
    }
    const plan = analyzeDubbingSceneSequence({
      text: text.trim().slice(0, 12000),
      genre: genre || null,
      baseLengthScale: typeof baseLengthScale === 'number' ? baseLengthScale : undefined,
      baseNoiseScale: typeof baseNoiseScale === 'number' ? baseNoiseScale : undefined,
      baseNoiseW: typeof baseNoiseW === 'number' ? baseNoiseW : undefined,
    });
    res.json({ ok: true, plan });
  });

  router.post(
    '/studio-chain/preview',
    asyncHandler(async (req: Request, res: Response) => {
      const { text, voiceId, presetId, wavBase64, enableLimiter } = (req.body ?? {}) as {
        text?: string;
        voiceId?: string;
        presetId?: string;
        wavBase64?: string;
        enableLimiter?: boolean;
      };

      let inputWavBuf: Buffer;
      let sampleRate = 16000;

      if (wavBase64 && typeof wavBase64 === 'string') {
        inputWavBuf = Buffer.from(wavBase64, 'base64');
        if (inputWavBuf.length < 44 || inputWavBuf.subarray(0, 4).toString('ascii') !== 'RIFF') {
          res.status(400).json({ error: 'Buffer WAV em base64 inválido.' });
          return;
        }
        sampleRate = inputWavBuf.readUInt32LE(24) || 16000;
      } else {
        const adapter = defaultProviderRegistry['piper-local-tts'];
        if (!adapter) {
          res.status(400).json({ error: 'Motor Piper local indisponível para prévia da cadeia vocal.' });
          return;
        }
        const synth = await adapter.synthesize({
          providerId: 'piper-local-tts',
          voiceId: voiceId || 'pt_BR-edresson-low',
          narrationStyle: 'Natural',
          text: (
            text?.trim() ||
            'A noite avançava silenciosa sobre as montanhas. Cada passo ecoava como uma promessa antiga.'
          ).slice(0, 600),
          segmentIndex: 0,
          chapterTitle: 'Prévia de Estúdio',
          language: 'pt-BR',
        });
        inputWavBuf = synth.audioBuffer;
        sampleRate = synth.sampleRate || 16000;
      }

      const chainResult = await applyStudioVocalChain({
        inputWavBuf,
        presetId: presetId || 'audiobook_clean',
        sampleRate,
        enableLimiter: enableLimiter !== false,
      });

      res.json({
        ok: true,
        appliedPreset: chainResult.appliedPreset,
        filtersApplied: chainResult.filtersApplied,
        fallbackUsed: chainResult.fallbackUsed,
        before: chainResult.before,
        after: chainResult.after,
        audioBase64: chainResult.wavBuffer.toString('base64'),
      });
    })
  );

  router.get('/jobs/:jobId/quality-audit', (req: Request, res: Response) => {
    const jobId = String(req.params.jobId);
    if (!store.getJob(jobId)) {
      res.status(404).json({ error: 'Trabalho não encontrado.' });
      return;
    }
    const report = auditJobQuality(jobId);
    res.json({ ok: true, report });
  });

  router.post(
    '/jobs/:jobId/segments/:segmentIndex/regenerate',
    asyncHandler(async (req: Request, res: Response) => {
      const jobId = String(req.params.jobId);
      const segmentIndex = Number(req.params.segmentIndex);
      if (!Number.isInteger(segmentIndex) || segmentIndex < 0) {
        res.status(400).json({ error: 'Índice de segmento inválido.' });
        return;
      }
      const result = await jobRunner.regenerateSingleSegment(jobId, segmentIndex);
      res.json({ ok: true, ...result });
    })
  );

  return router;
}
