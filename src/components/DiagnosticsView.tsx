import { useCallback, useEffect, useState } from 'react';
import {
  AlertCircle,
  CheckCircle2,
  Cpu,
  FolderSearch,
  HardDrive,
  Laptop,
  Loader2,
  Play,
  RefreshCw,
  Save,
  Server,
  ShieldCheck,
  Terminal,
  Wrench,
} from 'lucide-react';
import { safeApiFetch } from '../lib/apiHelper';
import { formatBytes, formatDateTime } from '../lib/format';
import {
  PageHeader,
  PanelSkeleton,
  StatusBanner,
  UI_BTN_PRIMARY,
  UI_BTN_SECONDARY,
  UI_CARD,
  UI_INPUT,
  UI_WELL,
} from './ui';
import { UltraPerformancePanel } from './UltraPerformancePanel';
import type {
  DiagnosticIssueRecord,
  FfmpegDiagnosticSnapshot,
  JobRecord,
  MemoryTelemetrySnapshot,
  PiperDiagnosticsSnapshot,
  RuntimeEnvironmentProfile,
} from '../types';

interface DiagnosticsViewProps {
  jobs: JobRecord[];
}

interface SystemDiagnosticsPayload {
  piper: PiperDiagnosticsSnapshot;
  ffmpeg?: FfmpegDiagnosticSnapshot;
  runtimeEnvironment?: RuntimeEnvironmentProfile;
  manager: {
    primaryProviderId: string;
    alternativeProviderId: string | null;
    localEngineId: string;
  };
  providers: Array<{
    id: string;
    name: string;
    configured: boolean;
    quotaIndependent: boolean;
    capabilityOk?: boolean;
    capabilityReason?: string;
    exhaustedCooldownUntil?: string | null;
    exhaustedScope?: string | null;
  }>;
  queue: {
    activeJobIds: string[];
    totalJobs: number;
    pausedQuotaJobs: number;
    pausedFfmpegJobs?: number;
    completedJobs: number;
  };
  storage: {
    dataDir: string;
    diskFreeBytes: number | null;
    diskTotalBytes: number | null;
    dataSizeBytes: number;
    databaseStorePath: string;
    sqliteIntegrity: string;
  };
  capacity?: {
    maxTargetHours: number;
    hostResources: {
      cpuCores: number;
      totalRamBytes: number;
      freeRamBytes: number;
      swapBytes: number;
      freeDiskBytes: number;
      totalDiskBytes: number;
    };
  };
  recentErrors: Array<{
    id: number;
    jobId: string;
    level: string;
    eventType: string;
    message: string;
    createdAt: string;
  }>;
}

interface JobDiagnosticsReport {
  jobId: string;
  bookTitle: string;
  status: string;
  providerId: string;
  originalProviderId: string;
  totalSegments: number;
  completedSegments: number;
  pendingSegments: number;
  finalVerified: boolean;
  mp3FileSize: number;
  mp3Exists: boolean;
  databaseStorePath: string;
  sqliteIntegrity: string;
  missingAudioFiles: number;
  averageSegmentDurationSec: number;
  providerMetrics: {
    primaryProvider: string;
    activeProvider: string;
    fallbackActive: boolean;
    quotaExhaustedCount: number;
  };
  qualityReport: {
    allSegmentsAccounted: boolean;
    noSilenceAnomaly: boolean;
    consistentDuration: boolean;
    storageHealthy: boolean;
  };
}

interface SystemPerformancePayload {
  capturedAt: string;
  cpu: {
    cores: number;
    processPercent: number | null;
    loadAvg1m: number | null;
  };
  memory: {
    processRssBytes: number;
    processHeapUsedBytes: number;
    freeRamBytes: number;
    totalRamBytes: number;
    pressure: string;
  };
  storage: {
    activeRoot: string;
    freeDiskBytes: number;
    totalDiskBytes: number;
    strategy: string;
  };
  hardwareMode: string;
  maxConcurrentJobs: number;
  mp3BatchSize: number;
  segmentCache: { entryCount: number; totalBytes: number; totalHits: number; maxBytes: number };
  playbackCache: { entryCount: number; usedBytes: number; maxBytes: number; hits: number; misses: number };
  engines: Array<{
    providerId: string;
    samplesCount: number;
    totalAudioSec: number;
    avgRealtimeFactor: number | null;
    bestRealtimeFactor: number | null;
    totalRetries: number;
    total429Count: number;
    total429WaitMs: number;
    failureRatePct: number;
    cacheHitRatePct: number;
  }>;
  lastPlayback: {
    jobId: string;
    indexLoadMs: number | null;
    firstAudioMs: number | null;
    lastSeekMs: number | null;
    totalDurationSec: number | null;
    recordedAt: string;
  } | null;
  feedback: Array<{
    severity: 'info' | 'warn' | 'good';
    area: string;
    title: string;
    detail: string;
    recommendation: string;
  }>;
}

export function DiagnosticsView({ jobs }: DiagnosticsViewProps) {
  const activeJob = jobs[0] ?? null;
  const [selectedJobId, setSelectedJobId] = useState<string>(activeJob?.id || '');
  const [systemDiag, setSystemDiag] = useState<SystemDiagnosticsPayload | null>(null);
  const [perfSnap, setPerfSnap] = useState<SystemPerformancePayload | null>(null);
  const [memorySnap, setMemorySnap] = useState<MemoryTelemetrySnapshot | null>(null);
  const [structuredIssues, setStructuredIssues] = useState<DiagnosticIssueRecord[]>([]);
  const [report, setReport] = useState<JobDiagnosticsReport | null>(null);
  const [loadingSystem, setLoadingSystem] = useState(false);
  const [loadingJob, setLoadingJob] = useState(false);
  const [reassembling, setReassembling] = useState(false);
  const [testingPiper, setTestingPiper] = useState(false);
  const [provisioningPiper, setProvisioningPiper] = useState(false);
  const [piperTestAudioUrl, setPiperTestAudioUrl] = useState<string | null>(null);
  const [piperTestMeta, setPiperTestMeta] = useState<string | null>(null);
  const [verifyingFfmpeg, setVerifyingFfmpeg] = useState(false);
  const [recoveringFfmpeg, setRecoveringFfmpeg] = useState(false);
  const [configuringFfmpeg, setConfiguringFfmpeg] = useState(false);
  const [ffmpegCustomPath, setFfmpegCustomPath] = useState('');
  const [ffmpegNotice, setFfmpegNotice] = useState<{
    tone: 'success' | 'warn' | 'error';
    text: string;
  } | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  useEffect(() => {
    if (selectedJobId && !jobs.some((j) => j.id === selectedJobId)) {
      setSelectedJobId(activeJob?.id || '');
      setReport(null);
    } else if (!selectedJobId && activeJob?.id) {
      setSelectedJobId(activeJob.id);
    }
  }, [activeJob?.id, jobs, selectedJobId]);

  const currentJob = jobs.find((j) => j.id === selectedJobId) ?? activeJob;

  const fetchSystemDiagnostics = useCallback(async () => {
    setLoadingSystem(true);
    setErrorMsg(null);
    const [res, perfRes, recDiagRes] = await Promise.all([
      safeApiFetch<SystemDiagnosticsPayload>('/api/system/diagnostics'),
      safeApiFetch<{ performance?: SystemPerformancePayload }>('/api/system/performance'),
      safeApiFetch<{
        memory?: MemoryTelemetrySnapshot;
        issues?: DiagnosticIssueRecord[];
      }>('/api/recovery/diagnostics'),
    ]);
    if (res.ok && res.data) {
      setSystemDiag(res.data);
      if (res.data.ffmpeg?.configuredPath) {
        setFfmpegCustomPath((prev) => prev || res.data!.ffmpeg!.configuredPath || '');
      } else if (res.data.ffmpeg?.executablePath) {
        setFfmpegCustomPath((prev) => prev || res.data!.ffmpeg!.executablePath || '');
      }
    } else if (!res.ok) {
      setErrorMsg(res.errorText || 'Falha ao consultar diagnóstico do sistema.');
    }
    if (perfRes.ok && perfRes.data?.performance) {
      setPerfSnap(perfRes.data.performance);
    }
    if (recDiagRes.ok && recDiagRes.data) {
      if (recDiagRes.data.memory) setMemorySnap(recDiagRes.data.memory);
      setStructuredIssues(recDiagRes.data.issues || []);
    }
    setLoadingSystem(false);
  }, []);

  const fetchJobDiagnostics = useCallback(async (jobId: string) => {
    if (!jobId) {
      setReport(null);
      return;
    }
    setLoadingJob(true);
    const res = await safeApiFetch<JobDiagnosticsReport>(`/api/jobs/${jobId}/diagnostics`);
    if (res.ok && res.data) {
      setReport(res.data);
    } else if (!res.ok) {
      setErrorMsg(res.errorText || 'Falha ao consultar diagnóstico do audiolivro.');
    }
    setLoadingJob(false);
  }, []);

  useEffect(() => {
    void fetchSystemDiagnostics();
  }, [fetchSystemDiagnostics]);

  useEffect(() => {
    if (selectedJobId) {
      void fetchJobDiagnostics(selectedJobId);
    }
  }, [selectedJobId, fetchJobDiagnostics]);

  const handleReassemble = async () => {
    if (!selectedJobId) return;
    setReassembling(true);
    setErrorMsg(null);
    const res = await safeApiFetch(`/api/jobs/${selectedJobId}/reassemble`, { method: 'POST' });
    if (!res.ok) {
      setErrorMsg(res.errorText || 'Erro ao remontar arquivo MP3.');
    }
    await fetchJobDiagnostics(selectedJobId);
    setReassembling(false);
  };

  const handleRunPiperTest = async () => {
    setTestingPiper(true);
    setErrorMsg(null);
    const voiceId = systemDiag?.piper.installedVoices[0]?.id || 'pt_BR-edresson-low';
    const res = await safeApiFetch<{
      ok: boolean;
      audioBase64?: string;
      mimeType?: string;
      durationSec?: number;
      sizeBytes?: number;
      sampleRate?: number;
      piper?: PiperDiagnosticsSnapshot;
    }>('/api/providers/piper-local-tts/test-synthesis', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        voiceId,
        text: 'Diagnóstico técnico Voz de Epona. Síntese neural local do Piper operacional.',
      }),
    });
    if (res.ok && res.data?.audioBase64) {
      setPiperTestAudioUrl(
        `data:${res.data.mimeType || 'audio/wav'};base64,${res.data.audioBase64}`
      );
      setPiperTestMeta(
        `${res.data.durationSec?.toFixed(2) ?? '—'}s · ${Math.round((res.data.sampleRate || 22050) / 1000)} kHz · ${formatBytes(res.data.sizeBytes)}`
      );
      if (res.data.piper) {
        setSystemDiag((prev) => (prev ? { ...prev, piper: res.data!.piper! } : prev));
      }
    } else {
      setErrorMsg(res.errorText || 'Falha no teste real do Piper local.');
    }
    await fetchSystemDiagnostics();
    setTestingPiper(false);
  };

  const handleProvisionPiper = async () => {
    setProvisioningPiper(true);
    setErrorMsg(null);
    const res = await safeApiFetch<{ ok: boolean; piper?: PiperDiagnosticsSnapshot }>(
      '/api/providers/piper-local-tts/install-engine',
      { method: 'POST' }
    );
    if (!res.ok) {
      setErrorMsg(res.errorText || 'Falha ao provisionar Piper TTS local.');
    }
    await fetchSystemDiagnostics();
    setProvisioningPiper(false);
  };

  const handleVerifyFfmpeg = async () => {
    setVerifyingFfmpeg(true);
    setFfmpegNotice(null);
    setErrorMsg(null);
    try {
      const res = await safeApiFetch<FfmpegDiagnosticSnapshot & { pausedFfmpegJobs?: number }>(
        '/api/system/ffmpeg/verify',
        { method: 'POST' }
      );
      if (!res.ok || !res.data) {
        setFfmpegNotice({
          tone: 'error',
          text: res.errorText || 'Não foi possível verificar o executável do FFmpeg.',
        });
        return;
      }
      const snap = res.data;
      setSystemDiag((prev) =>
        prev
          ? {
              ...prev,
              ffmpeg: snap,
              runtimeEnvironment: snap.runtimeEnvironment,
              queue: {
                ...prev.queue,
                pausedFfmpegJobs: snap.pausedFfmpegJobs ?? prev.queue.pausedFfmpegJobs,
              },
            }
          : prev
      );
      if (snap.executablePath) setFfmpegCustomPath(snap.configuredPath || snap.executablePath);
      setFfmpegNotice(
        snap.found
          ? {
              tone: 'success',
              text: `FFmpeg verificado com -version real: ${snap.version || 'versão confirmada'} (${snap.executablePath}).`,
            }
          : {
              tone: 'warn',
              text:
                snap.lastError ||
                'FFmpeg não encontrado ou sem resposta válida ao comando -version.',
            }
      );
    } finally {
      setVerifyingFfmpeg(false);
    }
  };

  const handleRecoverFfmpeg = async () => {
    setRecoveringFfmpeg(true);
    setFfmpegNotice(null);
    setErrorMsg(null);
    try {
      const res = await safeApiFetch<{
        recovered?: boolean;
        snapshot?: FfmpegDiagnosticSnapshot;
        resumedJobIds?: string[];
        pausedFfmpegJobs?: number;
      }>('/api/system/ffmpeg/recover', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ autoResume: true }),
      });
      if (!res.ok || !res.data?.snapshot) {
        setFfmpegNotice({
          tone: 'error',
          text: res.errorText || 'Falha ao executar detecção/recuperação automática do FFmpeg.',
        });
        return;
      }
      const snap = res.data.snapshot;
      if (snap.executablePath) setFfmpegCustomPath(snap.configuredPath || snap.executablePath);
      await fetchSystemDiagnostics();
      if (snap.found) {
        const resumedCount = res.data.resumedJobIds?.length ?? 0;
        setFfmpegNotice({
          tone: 'success',
          text:
            resumedCount > 0
              ? `FFmpeg recuperado em "${snap.executablePath}" (${snap.version || 'verificado'}). ${resumedCount} produção(ões) pausada(s) retomada(s) automaticamente a partir da montagem.`
              : `FFmpeg localizado e verificado em "${snap.executablePath}" (${snap.version || 'verificado'}).`,
        });
      } else {
        setFfmpegNotice({
          tone: 'warn',
          text:
            snap.lastError ||
            'Nenhum executável FFmpeg válido foi encontrado automaticamente. Informe o caminho absoluto abaixo ou instale o FFmpeg no sistema.',
        });
      }
    } finally {
      setRecoveringFfmpeg(false);
    }
  };

  const handleSaveFfmpegPath = async (overridePath?: string | null) => {
    setConfiguringFfmpeg(true);
    setFfmpegNotice(null);
    setErrorMsg(null);
    try {
      const candidate =
        overridePath !== undefined ? overridePath : ffmpegCustomPath.trim() || null;
      const res = await safeApiFetch<{
        ok?: boolean;
        snapshot?: FfmpegDiagnosticSnapshot;
        resumedJobIds?: string[];
        error?: string;
      }>('/api/system/ffmpeg/configure', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ executablePath: candidate, autoResume: true }),
      });
      if (!res.ok || !res.data?.snapshot) {
        setFfmpegNotice({
          tone: 'error',
          text: res.data?.error || res.errorText || 'O caminho informado não corresponde a um executável FFmpeg válido.',
        });
        return;
      }
      const snap = res.data.snapshot;
      setFfmpegCustomPath(snap.configuredPath || snap.executablePath || '');
      await fetchSystemDiagnostics();
      const resumedCount = res.data.resumedJobIds?.length ?? 0;
      setFfmpegNotice({
        tone: snap.found ? 'success' : 'warn',
        text: snap.found
          ? candidate === null
            ? `Configuração manual removida; usando detecção automática (${snap.executablePath}).`
            : `Caminho do FFmpeg validado com -version e salvo: ${snap.executablePath}${
                resumedCount > 0 ? ` · ${resumedCount} produção(ões) retomada(s).` : '.'
              }`
          : snap.lastError || 'Caminho limpo, mas nenhum FFmpeg funcional foi detectado ainda.',
      });
    } finally {
      setConfiguringFfmpeg(false);
    }
  };

  const piper = systemDiag?.piper;
  const ffmpeg = systemDiag?.ffmpeg;
  const runtimeEnv = systemDiag?.runtimeEnvironment ?? ffmpeg?.runtimeEnvironment;

  return (
    <div className="space-y-6 sm:space-y-8">
      <PageHeader
        eyebrow="Controle Técnico · Infraestrutura e Integridade"
        title="Diagnóstico Técnico do Sistema e Audiolivros"
        description="Verifique em tempo real o binário local do Piper TTS, modelos neurais instalados, espaço em disco, filas de produção, integridade do SQLite e eventos recentes."
        actions={
          <button
            type="button"
            onClick={() => {
              void fetchSystemDiagnostics();
              if (selectedJobId) void fetchJobDiagnostics(selectedJobId);
            }}
            disabled={loadingSystem || loadingJob}
            className={UI_BTN_SECONDARY}
          >
            <RefreshCw
              className={`w-4 h-4 ${loadingSystem || loadingJob ? 'animate-spin' : ''}`}
              aria-hidden="true"
            />
            <span>Atualizar painel técnico</span>
          </button>
        }
      />

      {errorMsg && <StatusBanner variant="error" message={errorMsg} />}

      {/* Ambiente de Execução + Diagnóstico e Recuperação do FFmpeg */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6" data-testid="ffmpeg-diagnostics-section">
        <section className={`lg:col-span-8 ${UI_CARD} p-5 sm:p-6 space-y-5`}>
          <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-100 dark:border-slate-800 pb-4">
            <div className="flex items-center gap-2.5">
              <Terminal className="w-5 h-5 text-teal-700 dark:text-amber-400 shrink-0" aria-hidden="true" />
              <div>
                <h2 className="text-base font-semibold text-slate-900 dark:text-slate-50">
                  Diagnóstico, Verificação e Recuperação do FFmpeg
                </h2>
                <p className="text-xs text-slate-500 dark:text-slate-400 font-mono tabular-nums">
                  {ffmpeg
                    ? `${ffmpeg.sourceLabel} · ${ffmpeg.version || 'não verificado'}`
                    : 'Verificando executável...'}
                </p>
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                onClick={() => void handleVerifyFfmpeg()}
                disabled={verifyingFfmpeg || recoveringFfmpeg}
                data-testid="ffmpeg-verify-button"
                className={UI_BTN_SECONDARY}
              >
                {verifyingFfmpeg ? (
                  <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" />
                ) : (
                  <RefreshCw className="w-3.5 h-3.5" aria-hidden="true" />
                )}
                <span>Verificar novamente</span>
              </button>

              <button
                type="button"
                onClick={() => void handleRecoverFfmpeg()}
                disabled={recoveringFfmpeg || verifyingFfmpeg}
                data-testid="ffmpeg-recover-button"
                className={UI_BTN_PRIMARY}
              >
                {recoveringFfmpeg ? (
                  <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" />
                ) : (
                  <FolderSearch className="w-3.5 h-3.5" aria-hidden="true" />
                )}
                <span>Detectar e recuperar automaticamente</span>
              </button>
            </div>
          </div>

          {ffmpegNotice && (
            <StatusBanner
              variant={ffmpegNotice.tone === 'warn' ? 'warning' : ffmpegNotice.tone}
              message={ffmpegNotice.text}
              onDismiss={() => setFfmpegNotice(null)}
            />
          )}

          {ffmpeg ? (
            <div className="space-y-4 text-xs">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2 font-medium">
                  {ffmpeg.found ? (
                    <CheckCircle2 className="w-4 h-4 text-emerald-600 dark:text-emerald-400 shrink-0" aria-hidden="true" />
                  ) : (
                    <AlertCircle className="w-4 h-4 text-amber-600 dark:text-amber-400 shrink-0" aria-hidden="true" />
                  )}
                  <span
                    className={
                      ffmpeg.found
                        ? 'text-emerald-700 dark:text-emerald-400'
                        : 'text-amber-700 dark:text-amber-300'
                    }
                  >
                    {ffmpeg.found
                      ? `FFmpeg operacional (${ffmpeg.version || 'confirmado via -version'})`
                      : ffmpeg.lastError || 'FFmpeg indisponível (spawn ffmpeg ENOENT)'}
                  </span>
                </div>
                {(systemDiag?.queue.pausedFfmpegJobs ?? 0) > 0 && (
                  <span className="font-mono text-[11px] font-semibold text-amber-700 dark:text-amber-300">
                    {systemDiag?.queue.pausedFfmpegJobs} produção(ões) aguardando FFmpeg
                  </span>
                )}
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 font-mono tabular-nums">
                <div className="p-3 rounded-lg bg-slate-50 dark:bg-[#0e1219] border border-slate-200 dark:border-slate-800 space-y-1">
                  <span className="font-sans text-[11px] text-slate-500">Executável FFmpeg</span>
                  <p className="text-slate-900 dark:text-slate-100 break-all">
                    {ffmpeg.executablePath || 'Não localizado'}
                  </p>
                  <p className="text-[11px] text-slate-500">
                    Origem: {ffmpeg.sourceLabel} · Status: {ffmpeg.verificationStatus}
                  </p>
                </div>

                <div className="p-3 rounded-lg bg-slate-50 dark:bg-[#0e1219] border border-slate-200 dark:border-slate-800 space-y-1">
                  <span className="font-sans text-[11px] text-slate-500">FFprobe &amp; Diretório de trabalho</span>
                  <p className="text-slate-900 dark:text-slate-100 break-all">
                    {ffmpeg.ffprobePath || 'FFprobe não localizado'}
                  </p>
                  <p className="text-[11px] text-slate-500 truncate" title={ffmpeg.workingDirectory}>
                    cwd: {ffmpeg.workingDirectory} ({ffmpeg.cwdValid ? 'válido' : 'fallback seguro'})
                  </p>
                </div>
              </div>

              <dl className="grid grid-cols-2 sm:grid-cols-4 gap-2.5 font-mono tabular-nums text-[11px]">
                <div className="p-2.5 rounded-lg bg-slate-50 dark:bg-[#0e1219] border border-slate-200/80 dark:border-slate-800">
                  <dt className="font-sans text-slate-500">Integridade do arquivo</dt>
                  <dd className={`font-semibold mt-0.5 ${ffmpeg.integrityOk ? 'text-emerald-700 dark:text-emerald-400' : 'text-amber-700 dark:text-amber-300'}`}>
                    {ffmpeg.integrityOk ? 'Válido (cabeçalho OK)' : 'Falha / Ausente'}
                  </dd>
                </div>
                <div className="p-2.5 rounded-lg bg-slate-50 dark:bg-[#0e1219] border border-slate-200/80 dark:border-slate-800">
                  <dt className="font-sans text-slate-500">Permissão executável</dt>
                  <dd className={`font-semibold mt-0.5 ${ffmpeg.executablePermissionOk ? 'text-emerald-700 dark:text-emerald-400' : 'text-amber-700 dark:text-amber-300'}`}>
                    {ffmpeg.executablePermissionOk ? 'Confirmada' : 'Sem permissão'}
                  </dd>
                </div>
                <div className="p-2.5 rounded-lg bg-slate-50 dark:bg-[#0e1219] border border-slate-200/80 dark:border-slate-800">
                  <dt className="font-sans text-slate-500">SO / Arquitetura</dt>
                  <dd className={`font-semibold mt-0.5 ${ffmpeg.compatible ? 'text-emerald-700 dark:text-emerald-400' : 'text-amber-700 dark:text-amber-300'}`}>
                    {ffmpeg.compatible ? 'Compatível' : 'Incompatível'}
                  </dd>
                </div>
                <div className="p-2.5 rounded-lg bg-slate-50 dark:bg-[#0e1219] border border-slate-200/80 dark:border-slate-800">
                  <dt className="font-sans text-slate-500">Última checagem</dt>
                  <dd className="font-semibold text-slate-900 dark:text-slate-100 mt-0.5">
                    {formatDateTime(ffmpeg.lastCheckedAt)}
                  </dd>
                </div>
              </dl>

              {/* Manual path configuration */}
              <div className={`${UI_WELL} p-3.5 space-y-2.5`}>
                <label
                  htmlFor="ffmpeg-custom-path"
                  className="block text-xs font-semibold text-slate-800 dark:text-slate-200"
                >
                  Caminho explícito do executável FFmpeg (prioridade máxima)
                </label>
                <div className="flex flex-col sm:flex-row gap-2">
                  <input
                    id="ffmpeg-custom-path"
                    type="text"
                    value={ffmpegCustomPath}
                    onChange={(e) => setFfmpegCustomPath(e.target.value)}
                    placeholder={
                      runtimeEnv?.isWindows
                        ? 'Ex.: C:\\VozDeEpona\\bin\\ffmpeg.exe'
                        : 'Ex.: /usr/bin/ffmpeg'
                    }
                    className={`${UI_INPUT} flex-1 font-mono text-xs`}
                  />
                  <div className="flex items-center gap-2 shrink-0">
                    <button
                      type="button"
                      onClick={() => void handleSaveFfmpegPath()}
                      disabled={configuringFfmpeg || !ffmpegCustomPath.trim()}
                      data-testid="ffmpeg-save-path-button"
                      className={UI_BTN_PRIMARY}
                    >
                      {configuringFfmpeg ? (
                        <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" />
                      ) : (
                        <Save className="w-3.5 h-3.5" aria-hidden="true" />
                      )}
                      <span>Validar e salvar</span>
                    </button>
                    {ffmpeg.configuredPath && (
                      <button
                        type="button"
                        onClick={() => void handleSaveFfmpegPath(null)}
                        disabled={configuringFfmpeg}
                        className={UI_BTN_SECONDARY}
                      >
                        Usar automático
                      </button>
                    )}
                  </div>
                </div>
              </div>

              {ffmpeg.checkedCandidates.length > 0 && (
                <div className="space-y-1.5">
                  <span className="font-semibold text-slate-700 dark:text-slate-300">
                    Candidatos avaliados por prioridade ({ffmpeg.checkedCandidates.length})
                  </span>
                  <div className="max-h-40 overflow-y-auto divide-y divide-slate-100 dark:divide-slate-800 border border-slate-200 dark:border-slate-800 rounded-lg font-mono text-[11px]">
                    {ffmpeg.checkedCandidates.map((cand, idx) => (
                      <div
                        key={`${cand.priority}-${cand.path}-${idx}`}
                        className="px-3 py-2 flex flex-wrap items-center justify-between gap-2"
                      >
                        <div className="min-w-0 flex-1">
                          <span className="font-semibold text-slate-800 dark:text-slate-200">
                            [{cand.label}]
                          </span>{' '}
                          <span className="text-slate-600 dark:text-slate-400 break-all">
                            {cand.path}
                          </span>
                        </div>
                        <span
                          className={
                            cand.ok
                              ? 'text-emerald-700 dark:text-emerald-400 font-semibold min-w-0 break-words'
                              : 'text-amber-700 dark:text-amber-300 shrink-0'
                          }
                        >
                          {cand.ok ? cand.version || 'OK' : cand.error || 'Inválido'}
                        </span>
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {!ffmpeg.found && ffmpeg.installGuidance.length > 0 && (
                <div className="p-3 rounded-lg bg-amber-50/70 dark:bg-amber-950/25 border border-amber-200 dark:border-amber-900/60 space-y-1">
                  <p className="font-semibold text-amber-900 dark:text-amber-200">
                    Como corrigir a ausência do FFmpeg:
                  </p>
                  <ul className="list-disc pl-4 space-y-0.5 text-amber-800 dark:text-amber-300">
                    {ffmpeg.installGuidance.map((line, i) => (
                      <li key={i}>{line}</li>
                    ))}
                  </ul>
                </div>
              )}
            </div>
          ) : (
            <PanelSkeleton rows={3} />
          )}
        </section>

        {/* Runtime Environment Profile (Local Desktop / Windows vs Cloud Server) */}
        <section className={`lg:col-span-4 ${UI_CARD} p-5 sm:p-6 space-y-4`}>
          <div className="flex items-center gap-2 border-b border-slate-100 dark:border-slate-800 pb-4">
            {runtimeEnv?.processingMode === 'local_native' ? (
              <Laptop className="w-5 h-5 text-teal-700 dark:text-amber-400 shrink-0" aria-hidden="true" />
            ) : (
              <Server className="w-5 h-5 text-teal-700 dark:text-amber-400 shrink-0" aria-hidden="true" />
            )}
            <div>
              <h2 className="text-base font-semibold text-slate-900 dark:text-slate-50">
                Ambiente de Execução
              </h2>
              <p className="text-xs text-slate-500 dark:text-slate-400 font-mono">
                {runtimeEnv ? `${runtimeEnv.environmentType} · ${runtimeEnv.platform}/${runtimeEnv.arch}` : 'Identificando...'}
              </p>
            </div>
          </div>

          {runtimeEnv ? (
            <div className="space-y-3 text-xs">
              <div className={`${UI_WELL} p-3 space-y-1`}>
                <p className="font-semibold text-slate-900 dark:text-slate-100">
                  {runtimeEnv.processingMode === 'local_native'
                    ? 'Processamento Local Prioritário'
                    : 'Processamento em Servidor Público'}
                </p>
                <p className="text-slate-600 dark:text-slate-300 leading-relaxed">
                  {runtimeEnv.description}
                </p>
              </div>

              <dl className="space-y-2 font-mono tabular-nums text-[11px]">
                <div className="flex items-center justify-between gap-2 py-1.5 border-b border-slate-100 dark:border-slate-800">
                  <dt className="font-sans text-slate-500">Modo</dt>
                  <dd className="font-semibold text-slate-900 dark:text-slate-100">
                    {runtimeEnv.isElectron
                      ? 'Desktop Electron'
                      : runtimeEnv.isWindows
                        ? 'Windows Local'
                        : runtimeEnv.isCloud
                          ? 'Cloud / Remoto'
                          : 'Node.js Local'}
                  </dd>
                </div>
                <div className="flex items-center justify-between gap-2 py-1.5 border-b border-slate-100 dark:border-slate-800">
                  <dt className="font-sans text-slate-500">Motor WAV &amp; Piper</dt>
                  <dd className="font-semibold text-emerald-700 dark:text-emerald-400">
                    Operam sem FFmpeg
                  </dd>
                </div>
                <div className="flex items-center justify-between gap-2 py-1.5 border-b border-slate-100 dark:border-slate-800">
                  <dt className="font-sans text-slate-500">Pasta nativa / FSA</dt>
                  <dd className="font-semibold text-slate-900 dark:text-slate-100">
                    {runtimeEnv.supportsNativeFsSelection ? 'Disponível' : 'Somente via navegador'}
                  </dd>
                </div>
                {runtimeEnv.resourcesPath && (
                  <div className="py-1.5">
                    <dt className="font-sans text-slate-500">resourcesPath</dt>
                    <dd className="text-slate-800 dark:text-slate-200 break-all mt-0.5">
                      {runtimeEnv.resourcesPath}
                    </dd>
                  </div>
                )}
              </dl>

              <div className="flex items-start gap-2 p-2.5 rounded-lg bg-slate-50 dark:bg-[#0e1219] border border-slate-200/80 dark:border-slate-800 text-[11px] text-slate-600 dark:text-slate-300">
                <ShieldCheck className="w-4 h-4 text-teal-700 dark:text-amber-400 shrink-0 mt-0.5" aria-hidden="true" />
                <span>
                  Falhas do FFmpeg nunca interrompem a gravação WAV nem apagam checkpoints já salvos.
                </span>
              </div>
            </div>
          ) : (
            <PanelSkeleton rows={3} />
          )}
        </section>
      </div>

      {/* System Infrastructure & Piper Diagnostics */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
        <section className={`lg:col-span-7 ${UI_CARD} p-5 sm:p-6 space-y-5`}>
          <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-100 dark:border-slate-800 pb-4">
            <div className="flex items-center gap-2.5">
              <Cpu className="w-5 h-5 text-teal-700 dark:text-amber-400 shrink-0" aria-hidden="true" />
              <div>
                <h2 className="text-base font-semibold text-slate-900 dark:text-slate-50">
                  Motor Local Piper TTS (Infraestrutura Própria)
                </h2>
                <p className="text-xs text-slate-500 dark:text-slate-400 font-mono tabular-nums">
                  {piper ? `${piper.platform}/${piper.arch}` : 'Verificando ambiente...'}
                </p>
              </div>
            </div>

            <div className="flex items-center gap-2">
              {!piper?.ready && (
                <button
                  type="button"
                  onClick={handleProvisionPiper}
                  disabled={provisioningPiper}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold text-white bg-teal-700 hover:bg-teal-800 dark:bg-amber-500 dark:text-slate-950 dark:hover:bg-amber-400 rounded-lg whitespace-nowrap shrink-0"
                >
                  {provisioningPiper ? (
                    <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" />
                  ) : (
                    <Wrench className="w-3.5 h-3.5" aria-hidden="true" />
                  )}
                  <span>{provisioningPiper ? 'Provisionando...' : 'Instalar / Reparar Piper'}</span>
                </button>
              )}

              <button
                type="button"
                onClick={handleRunPiperTest}
                disabled={testingPiper || !piper?.ready}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold text-slate-800 dark:text-slate-100 bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 disabled:opacity-50 rounded-lg border border-slate-200 dark:border-slate-700 whitespace-nowrap shrink-0"
              >
                {testingPiper ? (
                  <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" />
                ) : (
                  <Play className="w-3.5 h-3.5" aria-hidden="true" />
                )}
                <span>{testingPiper ? 'Sintetizando...' : 'Executar teste real do Piper'}</span>
              </button>
            </div>
          </div>

          {piper ? (
            <div className="space-y-4 text-xs">
              <div className="flex items-center gap-2 font-medium">
                {piper.ready ? (
                  <CheckCircle2 className="w-4 h-4 text-emerald-600 dark:text-emerald-400 shrink-0" />
                ) : (
                  <AlertCircle className="w-4 h-4 text-amber-600 dark:text-amber-400 shrink-0" />
                )}
                <span
                  className={
                    piper.ready
                      ? 'text-emerald-700 dark:text-emerald-400'
                      : 'text-amber-700 dark:text-amber-300'
                  }
                >
                  {piper.statusMessage}
                </span>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 font-mono tabular-nums">
                <div className="p-3 rounded-lg bg-slate-50 dark:bg-[#0e1219] border border-slate-200 dark:border-slate-800 space-y-1">
                  <span className="text-[11px] text-slate-500">Binário &amp; Permissão</span>
                  <p className="text-slate-900 dark:text-slate-100 truncate" title={piper.binaryPath}>
                    {piper.binaryExists
                      ? piper.binaryExecutable
                        ? `Executável · v${piper.piperVersion || '?'}`
                        : 'Sem permissão de execução'
                      : 'Ausente'}
                  </p>
                  <p className="text-[11px] text-slate-500 truncate">{piper.binaryPath}</p>
                </div>

                <div className="p-3 rounded-lg bg-slate-50 dark:bg-[#0e1219] border border-slate-200 dark:border-slate-800 space-y-1">
                  <span className="text-[11px] text-slate-500">Último Teste de Síntese</span>
                  {piper.lastTest ? (
                    <>
                      <p
                        className={
                          piper.lastTest.ok
                            ? 'text-emerald-700 dark:text-emerald-400 font-semibold'
                            : 'text-red-700 dark:text-red-400 font-semibold'
                        }
                      >
                        {piper.lastTest.ok
                          ? `OK · ${piper.lastTest.durationSec}s · ${formatBytes(piper.lastTest.sizeBytes)}`
                          : `Falha: ${piper.lastTest.error}`}
                      </p>
                      <p className="text-[11px] text-slate-500">
                        {formatDateTime(piper.lastTest.testedAt)} · {piper.lastTest.voiceId}
                      </p>
                    </>
                  ) : (
                    <p className="text-slate-500">Nenhum teste executado nesta sessão</p>
                  )}
                </div>
              </div>

              <div className="space-y-1.5">
                <span className="font-semibold text-slate-700 dark:text-slate-300">
                  Modelos instalados ({piper.installedVoices.length})
                </span>
                {piper.installedVoices.length === 0 ? (
                  <p className="text-slate-500">Nenhum modelo ONNX instalado.</p>
                ) : (
                  <div className="divide-y divide-slate-100 dark:divide-slate-800 border border-slate-200 dark:border-slate-800 rounded-lg">
                    {piper.installedVoices.map((v) => (
                      <div
                        key={v.id}
                        className="px-3 py-2 flex items-center justify-between gap-4 font-mono tabular-nums"
                      >
                        <span className="text-slate-900 dark:text-slate-100">
                          {v.name} ({v.id})
                        </span>
                        <span className="text-slate-500">
                          {v.language} · {Math.round(v.sampleRateHz / 1000)} kHz ·{' '}
                          {formatBytes(v.onnxSizeBytes)}
                        </span>
                      </div>
                    ))}
                  </div>
                )}
              </div>

              {piperTestAudioUrl && (
                <div className="p-3 rounded-lg bg-slate-50 dark:bg-[#0e1219] border border-slate-200 dark:border-slate-800 space-y-1.5">
                  <div className="flex items-center justify-between text-[11px] font-mono tabular-nums text-slate-600 dark:text-slate-400">
                    <span>Áudio WAV sintetizado ao vivo pelo Piper local</span>
                    {piperTestMeta && <span>{piperTestMeta}</span>}
                  </div>
                  <audio controls src={piperTestAudioUrl} className="w-full h-9" />
                </div>
              )}
            </div>
          ) : (
            <PanelSkeleton rows={3} />
          )}
        </section>

        {/* Disk Storage, Queues & Recent Errors */}
        <section className={`lg:col-span-5 ${UI_CARD} p-5 sm:p-6 space-y-5`}>
          <div className="flex items-center gap-2 border-b border-slate-100 dark:border-slate-800 pb-4">
            <HardDrive className="w-5 h-5 text-teal-700 dark:text-amber-400 shrink-0" aria-hidden="true" />
            <h2 className="text-base font-semibold text-slate-900 dark:text-slate-50">
              Filas, Armazenamento &amp; Erros Recentes
            </h2>
          </div>

          {systemDiag ? (
            <div className="space-y-4 text-xs">
              <div className="grid grid-cols-2 gap-3 font-mono tabular-nums">
                <div className="p-3 rounded-lg bg-slate-50 dark:bg-[#0e1219] border border-slate-200 dark:border-slate-800">
                  <span className="text-[11px] text-slate-500">Filas Ativas / Pausadas</span>
                  <p className="text-sm font-semibold text-slate-900 dark:text-slate-100 mt-0.5">
                    {systemDiag.queue.activeJobIds.length} ativas · {systemDiag.queue.pausedQuotaJobs} cota
                  </p>
                </div>
                <div className="p-3 rounded-lg bg-slate-50 dark:bg-[#0e1219] border border-slate-200 dark:border-slate-800">
                  <span className="text-[11px] text-slate-500">Espaço Livre em Disco</span>
                  <p className="text-sm font-semibold text-slate-900 dark:text-slate-100 mt-0.5">
                    {systemDiag.storage.diskFreeBytes !== null
                      ? formatBytes(systemDiag.storage.diskFreeBytes)
                      : 'Disponível'}
                  </p>
                </div>
              </div>

              <div className="flex items-center justify-between p-3 bg-slate-50 dark:bg-[#0e1219] rounded-lg border border-slate-200 dark:border-slate-800 font-mono tabular-nums">
                <span className="text-slate-600 dark:text-slate-400">SQLite PRAGMA</span>
                <span className="font-semibold text-teal-700 dark:text-amber-300">
                  {systemDiag.storage.sqliteIntegrity} · Dados {formatBytes(systemDiag.storage.dataSizeBytes)}
                </span>
              </div>

              {systemDiag.capacity && (
                <div className="p-3 bg-slate-50 dark:bg-[#0e1219] rounded-lg border border-slate-200 dark:border-slate-800 font-mono tabular-nums space-y-1">
                  <div className="flex items-center justify-between">
                    <span className="text-slate-600 dark:text-slate-400">Capacidade alvo</span>
                    <span className="font-semibold text-slate-900 dark:text-slate-100">
                      Até {systemDiag.capacity.maxTargetHours}h configurável
                    </span>
                  </div>
                  <p className="text-[11px] text-slate-500">
                    Host: {systemDiag.capacity.hostResources.cpuCores} vCPU · RAM{' '}
                    {formatBytes(systemDiag.capacity.hostResources.totalRamBytes)} (livre{' '}
                    {formatBytes(systemDiag.capacity.hostResources.freeRamBytes)}) · Swap{' '}
                    {formatBytes(systemDiag.capacity.hostResources.swapBytes)}
                  </p>
                </div>
              )}

              <div className="space-y-1.5">
                <span className="font-semibold text-slate-700 dark:text-slate-300">
                  Últimos alertas e falhas ({systemDiag.recentErrors.length})
                </span>
                {systemDiag.recentErrors.length === 0 ? (
                  <p className="text-slate-500">Nenhum erro registrado recentemente.</p>
                ) : (
                  <div className="max-h-40 overflow-y-auto divide-y divide-slate-100 dark:divide-slate-800 border border-slate-200 dark:border-slate-800 rounded-lg">
                    {systemDiag.recentErrors.slice(0, 6).map((err) => (
                      <div key={err.id} className="px-3 py-2 space-y-0.5">
                        <div className="flex items-center justify-between gap-2 font-mono tabular-nums text-[11px]">
                          <span className="font-semibold text-amber-700 dark:text-amber-300">
                            {err.eventType}
                          </span>
                          <span className="text-slate-400">{formatDateTime(err.createdAt)}</span>
                        </div>
                        <p className="text-slate-600 dark:text-slate-300 line-clamp-2">{err.message}</p>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </div>
          ) : (
            <PanelSkeleton rows={3} />
          )}
        </section>
      </div>

      {/* Selected Audiobook Diagnostics */}
      <section className="space-y-4">
        <div className="flex flex-col sm:flex-row sm:items-end justify-between gap-4">
          <h2 className="text-lg font-semibold text-slate-900 dark:text-slate-100">
            Inspeção Detalhada de Audiolivro
          </h2>
          {jobs.length > 0 && (
            <div className="w-full sm:w-80">
              <label htmlFor="diag-job" className="block text-xs font-medium text-slate-600 dark:text-slate-400 mb-1">
                Audiolivro selecionado
              </label>
              <select
                id="diag-job"
                value={selectedJobId}
                onChange={(e) => setSelectedJobId(e.target.value)}
                className={UI_INPUT}
              >
                {jobs.map((j) => (
                  <option key={j.id} value={j.id}>
                    {j.bookTitle || 'Audiolivro'} ({j.status})
                  </option>
                ))}
              </select>
            </div>
          )}
        </div>

        {!currentJob ? (
          <div className={`${UI_CARD} p-8 text-center text-sm text-slate-500 dark:text-slate-400`}>
            Nenhum audiolivro em fila ainda. Os testes do motor Piper local acima funcionam de forma
            independente mesmo antes de importar um livro.
          </div>
        ) : loadingJob && !report ? (
          <PanelSkeleton rows={4} />
        ) : report ? (
          <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
            <div className="lg:col-span-2 bg-white dark:bg-[#12161f] border border-slate-200 dark:border-slate-800 rounded-xl p-6 space-y-6">
              <div className="flex flex-wrap items-center justify-between gap-4 border-b border-slate-100 dark:border-slate-800 pb-4">
                <div>
                  <h3 className="text-base font-semibold text-slate-900 dark:text-slate-50">
                    {report.bookTitle}
                  </h3>
                  <p className="text-xs text-slate-500 font-mono tabular-nums mt-0.5">
                    ID: {report.jobId} · Motor atual: {report.providerId}
                  </p>
                </div>
                <span
                  className={`inline-flex items-center gap-1.5 text-xs font-semibold ${
                    report.finalVerified
                      ? 'text-emerald-700 dark:text-emerald-400'
                      : 'text-amber-700 dark:text-amber-300'
                  }`}
                >
                  {report.finalVerified ? (
                    <CheckCircle2 className="w-4 h-4" aria-hidden="true" />
                  ) : (
                    <AlertCircle className="w-4 h-4" aria-hidden="true" />
                  )}
                  <span>
                    {report.finalVerified ? 'MP3 Verificado e Pronto' : 'Em Andamento / Pendente'}
                  </span>
                </span>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <div className="bg-slate-50 dark:bg-[#0e1219] p-4 rounded-xl border border-slate-200 dark:border-slate-800 space-y-1 font-mono tabular-nums">
                  <span className="text-xs text-slate-500 font-sans font-medium">
                    Segmentos Concluídos / Pendentes
                  </span>
                  <p className="text-xl font-bold text-slate-900 dark:text-slate-100">
                    {report.completedSegments} / {report.totalSegments}
                    <span className="text-xs font-normal text-slate-500 ml-2">
                      ({report.pendingSegments} pendentes)
                    </span>
                  </p>
                  <div className="w-full bg-slate-200 dark:bg-slate-800 h-2 rounded-full overflow-hidden mt-2">
                    <div
                      className="bg-teal-700 dark:bg-amber-500 h-full transition-all"
                      style={{
                        width: `${
                          report.totalSegments > 0
                            ? (report.completedSegments / report.totalSegments) * 100
                            : 0
                        }%`,
                      }}
                    />
                  </div>
                </div>

                <div className="bg-slate-50 dark:bg-[#0e1219] p-4 rounded-xl border border-slate-200 dark:border-slate-800 space-y-1">
                  <span className="text-xs text-slate-500 font-medium">Arquivo MP3 Final</span>
                  <p className="text-xl font-bold font-mono tabular-nums text-slate-900 dark:text-slate-100">
                    {formatBytes(report.mp3FileSize)}
                  </p>
                  <p className="text-xs text-slate-600 dark:text-slate-400 flex items-center gap-1 mt-1">
                    {report.mp3Exists ? (
                      <CheckCircle2 className="w-4 h-4 text-emerald-600 dark:text-emerald-400" />
                    ) : (
                      <AlertCircle className="w-4 h-4 text-amber-600" />
                    )}
                    <span>
                      {report.mp3Exists ? 'Arquivo gravado em disco' : 'Aguardando montagem'}
                    </span>
                  </p>
                </div>
              </div>

              <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 text-xs font-mono tabular-nums">
                <div className="p-3 bg-slate-50 dark:bg-[#0e1219] rounded-lg border border-slate-200 dark:border-slate-800">
                  <span className="text-slate-500 font-sans block">Segmentos ausentes</span>
                  <span className="font-semibold text-slate-900 dark:text-slate-100">
                    {report.missingAudioFiles}
                  </span>
                </div>
                <div className="p-3 bg-slate-50 dark:bg-[#0e1219] rounded-lg border border-slate-200 dark:border-slate-800">
                  <span className="text-slate-500 font-sans block">Duração média/bloco</span>
                  <span className="font-semibold text-slate-900 dark:text-slate-100">
                    {report.averageSegmentDurationSec}s
                  </span>
                </div>
                <div className="p-3 bg-slate-50 dark:bg-[#0e1219] rounded-lg border border-slate-200 dark:border-slate-800">
                  <span className="text-slate-500 font-sans block">Áudio sem silêncio</span>
                  <span className="font-semibold text-slate-900 dark:text-slate-100">
                    {report.qualityReport.noSilenceAnomaly ? 'Válido' : 'Atenção'}
                  </span>
                </div>
                <div className="p-3 bg-slate-50 dark:bg-[#0e1219] rounded-lg border border-slate-200 dark:border-slate-800">
                  <span className="text-slate-500 font-sans block">Integridade disco</span>
                  <span className="font-semibold text-slate-900 dark:text-slate-100">
                    {report.qualityReport.storageHealthy ? 'Íntegro' : 'Verificar'}
                  </span>
                </div>
              </div>
            </div>

            <div className="bg-white dark:bg-[#12161f] border border-slate-200 dark:border-slate-800 rounded-xl p-6 space-y-6">
              <h3 className="text-base font-semibold text-slate-900 dark:text-slate-50 flex items-center gap-2">
                <Server className="w-4 h-4 text-teal-700 dark:text-amber-400" aria-hidden="true" />
                <span>Motores &amp; Recuperação</span>
              </h3>

              <div className="space-y-4 text-xs">
                <div className="space-y-1">
                  <span className="text-slate-500">Motor Principal Configurado</span>
                  <p className="font-semibold font-mono text-slate-900 dark:text-slate-100">
                    {report.providerMetrics.primaryProvider}
                  </p>
                </div>

                <div className="space-y-1">
                  <span className="text-slate-500">Motor Atual do Trabalho</span>
                  <p className="font-semibold font-mono text-slate-900 dark:text-slate-100">
                    {report.providerMetrics.activeProvider}
                    {report.providerMetrics.fallbackActive ? ' · Fallback/Local ativo' : ''}
                  </p>
                </div>

                <div className="space-y-1">
                  <span className="text-slate-500">Exaustões de Cota Tratadas</span>
                  <p className="font-mono tabular-nums font-bold text-amber-600 dark:text-amber-400">
                    {report.providerMetrics.quotaExhaustedCount}
                  </p>
                </div>
              </div>

              <div className="pt-4 border-t border-slate-100 dark:border-slate-800 space-y-3">
                <button
                  type="button"
                  onClick={handleReassemble}
                  disabled={reassembling}
                  className={`w-full ${UI_BTN_PRIMARY}`}
                >
                  {reassembling ? (
                    <RefreshCw className="w-4 h-4 animate-spin" aria-hidden="true" />
                  ) : (
                    <Wrench className="w-4 h-4" aria-hidden="true" />
                  )}
                  <span>Remontar MP3 Completo</span>
                </button>
              </div>
            </div>
          </div>
        ) : null}
      </section>

      {/* Sistema de Ultra Performance */}
      <UltraPerformancePanel refreshSignal={perfSnap ? perfSnap.cpu.cores : 0} />

      {/* Painel de Desempenho (métricas reais e feedback acionável) */}
      {perfSnap && (
        <section
          data-testid="performance-panel"
          className="bg-white dark:bg-[#12161f] border border-slate-200 dark:border-slate-800 rounded-xl p-6 space-y-5"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h3 className="text-base font-semibold text-slate-900 dark:text-slate-50 flex items-center gap-2">
                <Cpu className="w-4 h-4 text-teal-700 dark:text-amber-400" aria-hidden="true" />
                <span>Painel de Desempenho</span>
              </h3>
              <p className="text-xs text-slate-500 dark:text-slate-400">
                Métricas reais medidas pelo servidor (sem valores simulados). Carregamento do player é medido separado da produção.
              </p>
            </div>
            <button
              type="button"
              onClick={() => void fetchSystemDiagnostics()}
              className={UI_BTN_SECONDARY}
            >
              <RefreshCw className="w-3.5 h-3.5" aria-hidden="true" />
              <span>Atualizar métricas</span>
            </button>
          </div>

          <dl className="grid grid-cols-2 lg:grid-cols-4 gap-3 text-xs font-mono tabular-nums">
            <div className="p-3 rounded-lg bg-slate-50 dark:bg-[#0e1219] border border-slate-200/70 dark:border-slate-800">
              <dt className="font-sans text-[11px] text-slate-500">CPU ({perfSnap.cpu.cores} núcleos)</dt>
              <dd className="text-sm font-semibold text-slate-900 dark:text-slate-100 mt-0.5">
                {perfSnap.cpu.processPercent !== null ? `${perfSnap.cpu.processPercent}%` : 'Medindo...'}
                {perfSnap.cpu.loadAvg1m !== null ? ` · load ${perfSnap.cpu.loadAvg1m}` : ''}
              </dd>
            </div>
            <div className="p-3 rounded-lg bg-slate-50 dark:bg-[#0e1219] border border-slate-200/70 dark:border-slate-800">
              <dt className="font-sans text-[11px] text-slate-500">Memória (RSS / livre)</dt>
              <dd className="text-sm font-semibold text-slate-900 dark:text-slate-100 mt-0.5">
                {formatBytes(perfSnap.memory.processRssBytes)} / {formatBytes(perfSnap.memory.freeRamBytes)}
              </dd>
            </div>
            <div className="p-3 rounded-lg bg-slate-50 dark:bg-[#0e1219] border border-slate-200/70 dark:border-slate-800">
              <dt className="font-sans text-[11px] text-slate-500">Perfil / Lotes</dt>
              <dd className="font-sans text-sm font-semibold text-slate-900 dark:text-slate-100 mt-0.5">
                {perfSnap.hardwareMode} · {perfSnap.mp3BatchSize} seg./lote
              </dd>
            </div>
            <div className="p-3 rounded-lg bg-slate-50 dark:bg-[#0e1219] border border-slate-200/70 dark:border-slate-800">
              <dt className="font-sans text-[11px] text-slate-500">Abertura do player</dt>
              <dd className="text-sm font-semibold text-slate-900 dark:text-slate-100 mt-0.5">
                {perfSnap.lastPlayback?.firstAudioMs != null
                  ? `${perfSnap.lastPlayback.firstAudioMs} ms`
                  : 'Sem amostra'}
              </dd>
            </div>
          </dl>

          {perfSnap.engines.length > 0 && (
            <div className="overflow-x-auto">
              <table className="w-full text-xs text-left font-mono tabular-nums">
                <thead>
                  <tr className="border-b border-slate-200 dark:border-slate-800 text-[11px] font-sans text-slate-500">
                    <th className="py-2 pr-3">Motor TTS</th>
                    <th className="py-2 pr-3">Seg.</th>
                    <th className="py-2 pr-3">Áudio</th>
                    <th className="py-2 pr-3">Vel. real</th>
                    <th className="py-2 pr-3">HTTP 429</th>
                    <th className="py-2 pr-3">Falha %</th>
                    <th className="py-2">Cache %</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 dark:divide-slate-800/70">
                  {perfSnap.engines.map((eng) => (
                    <tr key={eng.providerId} className="text-slate-800 dark:text-slate-200">
                      <td className="py-2 pr-3 font-semibold">{eng.providerId}</td>
                      <td className="py-2 pr-3">{eng.samplesCount}</td>
                      <td className="py-2 pr-3">{eng.totalAudioSec.toFixed(1)}s</td>
                      <td className="py-2 pr-3">
                        {eng.avgRealtimeFactor != null ? `${eng.avgRealtimeFactor}x` : '—'}
                      </td>
                      <td className="py-2 pr-3">
                        {eng.total429Count}
                        {eng.total429WaitMs > 0 ? ` (${Math.round(eng.total429WaitMs / 1000)}s)` : ''}
                      </td>
                      <td className="py-2 pr-3">{eng.failureRatePct}%</td>
                      <td className="py-2">{eng.cacheHitRatePct}%</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}

          {perfSnap.feedback.length > 0 && (
            <div className="space-y-2 pt-2 border-t border-slate-100 dark:border-slate-800">
              <p className="text-[11px] font-semibold uppercase tracking-wide text-slate-500 dark:text-slate-400">
                Diagnóstico e recomendações automáticas
              </p>
              <div className="space-y-2">
                {perfSnap.feedback.map((item, idx) => (
                  <div
                    key={`${item.area}-${idx}`}
                    className={`p-3 rounded-lg border text-xs ${
                      item.severity === 'warn'
                        ? 'bg-amber-50/70 dark:bg-amber-950/20 border-amber-200 dark:border-amber-900/60'
                        : item.severity === 'good'
                          ? 'bg-emerald-50/70 dark:bg-emerald-950/20 border-emerald-200 dark:border-emerald-900/60'
                          : 'bg-slate-50 dark:bg-[#0e1219] border-slate-200 dark:border-slate-800'
                    }`}
                  >
                    <p className="font-semibold text-slate-900 dark:text-slate-100">{item.title}</p>
                    <p className="text-[11px] text-slate-600 dark:text-slate-300 mt-0.5">{item.detail}</p>
                    <p className="text-[11px] text-slate-500 dark:text-slate-400 mt-0.5">
                      {item.recommendation}
                    </p>
                  </div>
                ))}
              </div>
            </div>
          )}
        </section>
      )}

      {(memorySnap || structuredIssues.length > 0) && (
        <section className={`${UI_CARD} p-5 space-y-4`}>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h2 className="font-editorial text-lg font-bold text-slate-900 dark:text-slate-50">
                Memória RAM &amp; Diagnóstico Central de Problemas
              </h2>
              <p className="text-xs text-slate-500 dark:text-slate-400">
                Telemetria real de processo e catálogo estruturado de falhas recuperáveis.
              </p>
            </div>
          </div>

          {memorySnap && (
            <div className="grid grid-cols-2 md:grid-cols-4 gap-3 text-xs">
              <div className={`${UI_WELL} p-3`}>
                <p className="text-[11px] text-slate-500 dark:text-slate-400">RSS do processo</p>
                <p className="text-sm font-bold text-slate-900 dark:text-slate-100 tabular-nums mt-0.5">
                  {formatBytes(memorySnap.processRssBytes)}
                </p>
              </div>
              <div className={`${UI_WELL} p-3`}>
                <p className="text-[11px] text-slate-500 dark:text-slate-400">Heap usado / total</p>
                <p className="text-sm font-bold text-slate-900 dark:text-slate-100 tabular-nums mt-0.5">
                  {formatBytes(memorySnap.processHeapUsedBytes)} / {formatBytes(memorySnap.processHeapTotalBytes)}
                </p>
              </div>
              <div className={`${UI_WELL} p-3`}>
                <p className="text-[11px] text-slate-500 dark:text-slate-400">RAM livre / total</p>
                <p className="text-sm font-bold text-slate-900 dark:text-slate-100 tabular-nums mt-0.5">
                  {formatBytes(memorySnap.freeRamBytes)} / {formatBytes(memorySnap.totalRamBytes)}
                </p>
              </div>
              <div className={`${UI_WELL} p-3`}>
                <p className="text-[11px] text-slate-500 dark:text-slate-400">Externo / Lote adaptativo</p>
                <p className="text-sm font-bold text-slate-900 dark:text-slate-100 tabular-nums mt-0.5">
                  {formatBytes(memorySnap.processExternalBytes)} • {memorySnap.recommendedBatchSize} seg.
                </p>
              </div>
            </div>
          )}

          {structuredIssues.length > 0 ? (
            <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
              {structuredIssues.map((issue) => (
                <article
                  key={issue.id}
                  className={`p-3.5 rounded-xl border text-xs space-y-1 ${
                    issue.severity === 'critical'
                      ? 'bg-red-50/70 dark:bg-red-950/25 border-red-200 dark:border-red-900/60'
                      : issue.severity === 'warn'
                        ? 'bg-amber-50/70 dark:bg-amber-950/25 border-amber-200 dark:border-amber-900/60'
                        : 'bg-slate-50 dark:bg-[#0e1219] border-slate-200 dark:border-slate-800'
                  }`}
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-bold text-slate-900 dark:text-slate-100">
                      {issue.title}
                    </span>
                    <span className="text-[10px] font-semibold uppercase text-slate-500 dark:text-slate-400">
                      {issue.recoverable ? 'Recuperável' : 'Atenção'}
                    </span>
                  </div>
                  <p className="text-slate-700 dark:text-slate-300">
                    <strong>Causa:</strong> {issue.likelyCause}
                  </p>
                  <p className="text-slate-600 dark:text-slate-400">
                    <strong>Consequência:</strong> {issue.consequences}
                  </p>
                  <p className="text-teal-800 dark:text-amber-300">
                    <strong>Ação:</strong> {issue.correctiveAction}
                  </p>
                </article>
              ))}
            </div>
          ) : (
            <p className="text-xs text-emerald-700 dark:text-emerald-400">
              Nenhum problema crítico ou alerta operacional detectado neste momento.
            </p>
          )}
        </section>
      )}
    </div>
  );
}
