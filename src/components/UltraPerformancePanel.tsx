import { useCallback, useEffect, useState } from 'react';
import {
  Activity,
  Cpu,
  Gauge,
  Loader2,
  Play,
  RefreshCw,
  Zap,
} from 'lucide-react';
import { safeApiFetch } from '../lib/apiHelper';
import { formatBytes } from '../lib/format';
import {
  StatusBanner,
  UI_BTN_PRIMARY,
  UI_BTN_SECONDARY,
} from './ui';

type SpeedMode = 'max_speed' | 'balanced' | 'economic';

interface PipelineStageTiming {
  stage: string;
  label: string;
  totalMs: number;
  count: number;
  avgMs: number;
  sharePct: number;
}

interface TargetEstimateEntry {
  hours: number;
  targetMinutes: number;
  idealMinutes: number;
  requiredMultiplierFor40m: number;
  requiredMultiplierFor20m: number;
  estimatedMinutesAtMeasuredRate: number | null;
  meets40mTarget: boolean | null;
  meets20mIdeal: boolean | null;
}

interface WorkerBenchmarkSample {
  workers: number;
  audioSec: number;
  wallMs: number;
  multiplier: number;
  est10hMin: number;
  est15hMin: number;
  est20hMin: number;
  workerRssMb: number;
  avgMsPerSegment: number;
}

interface PiperBenchmarkReport {
  testedAt: string;
  voiceId: string;
  segmentCount: number;
  baselineOneShotMultiplier: number | null;
  samples: WorkerBenchmarkSample[];
  winnerWorkers: number;
  winnerMultiplier: number;
  speedupVsOneShot: number | null;
  hardwareNote: string;
}

export interface UltraPerformanceSnapshot {
  speedConfig: {
    mode: SpeedMode;
    calibratedWorkerCount: number | null;
    calibratedAt: string | null;
    calibratedMultiplier: number | null;
    calibratedVoiceId: string | null;
    updatedAt: string;
  };
  effectiveWorkerCount: number;
  effectiveFfmpegThreads: number;
  hardwareProbe: {
    cpuModel: string;
    cpuCores: number;
    arch: string;
    platform: string;
    simdFlags: string[];
    hasAvx2: boolean;
    hasAvx512: boolean;
    hasAvxVnni: boolean;
    gpuAvailable: boolean;
    gpuName: string | null;
    gpuReason: string;
    onnxBackend: string;
    onnxBackendNote: string;
    totalRamBytes: number;
    freeRamBytes: number;
    recommendedFfmpegThreads: number;
  };
  workerPool: {
    enabled: boolean;
    activeWorkers: number;
    busyWorkers: number;
    maxWorkersTarget: number;
    totalPoolRssBytes: number;
    totalRequestsServed: number;
    totalColdStarts: number;
    totalRestarts: number;
    totalFallbackToOneShot: number;
    jsonInputSupported: boolean;
    workers: Array<{
      id: string;
      pid?: number;
      modelPath: string;
      busy: boolean;
      ready: boolean;
      requestsServed: number;
      modelLoadMs: number;
      rssBytes: number | null;
    }>;
  };
  bottleneckReport: {
    stages: PipelineStageTiming[];
    totalMeasuredMs: number;
    primaryBottleneck: PipelineStageTiming | null;
  };
  lastBenchmark: PiperBenchmarkReport | null;
  targetEstimates: TargetEstimateEntry[];
  measuredMultiplier: number | null;
  memory: {
    processRssBytes: number;
    freeRamBytes: number;
    totalRamBytes: number;
    pressure: 'normal' | 'elevated' | 'critical';
  };
}

const SPEED_MODE_OPTIONS: Array<{
  id: SpeedMode;
  title: string;
  subtitle: string;
}> = [
  {
    id: 'max_speed',
    title: 'Modo Máximo de Velocidade',
    subtitle: 'Workers persistentes, threads FFmpeg máximas e cache zero-copy.',
  },
  {
    id: 'balanced',
    title: 'Modo Equilibrado',
    subtitle: 'Equilibra velocidade com menor uso de CPU e RAM em paralelo.',
  },
  {
    id: 'economic',
    title: 'Modo Econômico',
    subtitle: '1 trabalhador e 1 thread FFmpeg para máquinas com pouca memória.',
  },
];

export function UltraPerformancePanel({ refreshSignal = 0 }: { refreshSignal?: number }) {
  const [ultra, setUltra] = useState<UltraPerformanceSnapshot | null>(null);
  const [loading, setLoading] = useState(false);
  const [switchingMode, setSwitchingMode] = useState<SpeedMode | null>(null);
  const [benchmarking, setBenchmarking] = useState(false);
  const [notice, setNotice] = useState<{ tone: 'success' | 'warn' | 'error'; text: string } | null>(null);

  const loadUltra = useCallback(async () => {
    setLoading(true);
    const res = await safeApiFetch<{ ultra?: UltraPerformanceSnapshot }>(
      '/api/system/performance/ultra'
    );
    if (res.ok && res.data?.ultra) {
      setUltra(res.data.ultra);
    }
    setLoading(false);
  }, []);

  useEffect(() => {
    void loadUltra();
  }, [loadUltra, refreshSignal]);

  const handleSelectMode = async (mode: SpeedMode) => {
    setSwitchingMode(mode);
    setNotice(null);
    const res = await safeApiFetch<{ ok?: boolean; ultra?: UltraPerformanceSnapshot; error?: string }>(
      '/api/system/performance/mode',
      {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mode }),
      }
    );
    if (res.ok && res.data?.ultra) {
      setUltra(res.data.ultra);
      setNotice({
        tone: 'success',
        text: `Modo alterado para "${SPEED_MODE_OPTIONS.find((m) => m.id === mode)?.title}".`,
      });
    } else {
      setNotice({
        tone: 'error',
        text: res.errorText || res.data?.error || 'Não foi possível alterar o modo de velocidade.',
      });
    }
    setSwitchingMode(null);
  };

  const handleRunBenchmark = async () => {
    setBenchmarking(true);
    setNotice(null);
    const res = await safeApiFetch<{
      ok?: boolean;
      report?: PiperBenchmarkReport;
      ultra?: UltraPerformanceSnapshot;
      error?: string;
    }>('/api/system/performance/benchmark', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    if (res.ok && res.data?.ultra && res.data.report) {
      setUltra(res.data.ultra);
      const r = res.data.report;
      setNotice({
        tone: 'success',
        text: `Benchmark real concluído (${r.voiceId}): ${r.winnerMultiplier.toFixed(2)}× tempo real com ${r.winnerWorkers} worker(s)${r.speedupVsOneShot ? ` (${r.speedupVsOneShot.toFixed(2)}× mais rápido que one-shot)` : ''}.`,
      });
    } else {
      setNotice({
        tone: 'error',
        text: res.errorText || res.data?.error || 'Falha ao executar benchmark real do motor Piper.',
      });
    }
    setBenchmarking(false);
  };

  if (!ultra && loading) {
    return (
      <section className="bg-white dark:bg-[#12161f] border border-slate-200 dark:border-slate-800 rounded-xl p-6 text-xs text-slate-500">
        Carregando telemetria de ultra performance...
      </section>
    );
  }
  if (!ultra) return null;

  const { hardwareProbe, workerPool, bottleneckReport, lastBenchmark, targetEstimates } = ultra;
  const activeMode = ultra.speedConfig.mode;
  const measuredMult = ultra.measuredMultiplier;

  return (
    <section
      data-testid="ultra-performance-panel"
      className="bg-white dark:bg-[#12161f] border border-slate-200 dark:border-slate-800 rounded-xl p-4 sm:p-6 space-y-5 overflow-x-hidden"
    >
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <h3 className="text-base font-semibold text-slate-900 dark:text-slate-50 flex items-center gap-2">
            <Zap className="w-4 h-4 text-teal-700 dark:text-amber-400 shrink-0" aria-hidden="true" />
            <span>Velocidade de Produção &amp; Ultra Performance</span>
          </h3>
          <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
            Workers Piper persistentes (modelo ONNX carregado uma vez), cache zero-copy, concatenação FFmpeg otimizada e medições reais sem aceleração artificial.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => void loadUltra()}
            disabled={loading}
            className={UI_BTN_SECONDARY}
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} aria-hidden="true" />
            <span>Atualizar</span>
          </button>
          <button
            type="button"
            data-testid="run-ultra-benchmark-btn"
            onClick={() => void handleRunBenchmark()}
            disabled={benchmarking}
            className={UI_BTN_PRIMARY}
          >
            {benchmarking ? (
              <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" />
            ) : (
              <Play className="w-3.5 h-3.5" aria-hidden="true" />
            )}
            <span>{benchmarking ? 'Medindo hardware...' : 'Executar benchmark real'}</span>
          </button>
        </div>
      </div>

      {notice && (
        <StatusBanner
          variant={notice.tone === 'warn' ? 'warning' : notice.tone}
          message={notice.text}
          onDismiss={() => setNotice(null)}
        />
      )}

      {/* Seletor de Modo de Velocidade */}
      <div className="space-y-2">
        <div className="text-xs font-medium text-slate-700 dark:text-slate-300">
          Modo de velocidade do processamento
        </div>
        <div className="grid grid-cols-1 md:grid-cols-3 gap-2.5">
          {SPEED_MODE_OPTIONS.map((opt) => {
            const selected = activeMode === opt.id;
            return (
              <button
                key={opt.id}
                type="button"
                data-testid={`speed-mode-${opt.id}`}
                onClick={() => void handleSelectMode(opt.id)}
                disabled={switchingMode !== null}
                className={`text-left rounded-lg border p-3 transition-colors ${
                  selected
                    ? 'border-teal-600 dark:border-amber-400 bg-teal-50/70 dark:bg-amber-400/10'
                    : 'border-slate-200 dark:border-slate-800 bg-slate-50/60 dark:bg-[#0e1219] hover:border-slate-300 dark:hover:border-slate-700'
                }`}
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs font-semibold text-slate-900 dark:text-slate-100">
                    {opt.title}
                  </span>
                  {selected && (
                    <span className="text-[10px] font-semibold uppercase tracking-wide text-teal-700 dark:text-amber-400">
                      Ativo
                    </span>
                  )}
                </div>
                <p className="text-[11px] text-slate-500 dark:text-slate-400 mt-1 leading-snug">
                  {opt.subtitle}
                </p>
              </button>
            );
          })}
        </div>
      </div>

      {/* Hardware / SIMD / Workers summary */}
      <dl className="grid grid-cols-2 lg:grid-cols-4 gap-3 text-xs font-mono tabular-nums">
        <div className="p-3 rounded-lg bg-slate-50 dark:bg-[#0e1219] border border-slate-200/70 dark:border-slate-800 min-w-0">
          <dt className="font-sans text-[11px] text-slate-500">Velocidade medida</dt>
          <dd className="text-sm font-semibold text-slate-900 dark:text-slate-100 mt-0.5">
            {measuredMult ? `${measuredMult.toFixed(2)}× tempo real` : 'Execute o benchmark'}
          </dd>
        </div>
        <div className="p-3 rounded-lg bg-slate-50 dark:bg-[#0e1219] border border-slate-200/70 dark:border-slate-800 min-w-0">
          <dt className="font-sans text-[11px] text-slate-500">Workers Piper / FFmpeg</dt>
          <dd className="text-sm font-semibold text-slate-900 dark:text-slate-100 mt-0.5">
            {ultra.effectiveWorkerCount}w ({workerPool.activeWorkers} ativo) · {ultra.effectiveFfmpegThreads} thr.
          </dd>
        </div>
        <div className="p-3 rounded-lg bg-slate-50 dark:bg-[#0e1219] border border-slate-200/70 dark:border-slate-800 min-w-0">
          <dt className="font-sans text-[11px] text-slate-500">RSS Pool Piper / Servidor</dt>
          <dd className="text-sm font-semibold text-slate-900 dark:text-slate-100 mt-0.5">
            {formatBytes(workerPool.totalPoolRssBytes)} / {formatBytes(ultra.memory.processRssBytes)}
          </dd>
        </div>
        <div className="p-3 rounded-lg bg-slate-50 dark:bg-[#0e1219] border border-slate-200/70 dark:border-slate-800 min-w-0">
          <dt className="font-sans text-[11px] text-slate-500">Aceleração CPU / GPU</dt>
          <dd className="font-sans text-xs font-semibold text-slate-900 dark:text-slate-100 mt-0.5 break-words">
            {hardwareProbe.gpuAvailable
              ? `GPU: ${hardwareProbe.gpuName}`
              : hardwareProbe.hasAvx512
                ? `CPU AVX-512${hardwareProbe.hasAvxVnni ? '+VNNI' : ''}`
                : hardwareProbe.hasAvx2
                  ? 'CPU AVX2'
                  : 'CPU padrão'}
          </dd>
        </div>
      </dl>

      <div className="rounded-lg border border-slate-200/70 dark:border-slate-800 bg-slate-50/70 dark:bg-[#0e1219] px-3 py-2.5 text-[11px] text-slate-600 dark:text-slate-300 flex items-start gap-2">
        <Cpu className="w-3.5 h-3.5 text-teal-700 dark:text-amber-400 shrink-0 mt-0.5" aria-hidden="true" />
        <div className="min-w-0">
          <span className="font-semibold text-slate-800 dark:text-slate-100">
            {hardwareProbe.cpuCores} núcleos · {formatBytes(hardwareProbe.freeRamBytes)} livre de {formatBytes(hardwareProbe.totalRamBytes)}:
          </span>{' '}
          {hardwareProbe.onnxBackendNote} {hardwareProbe.gpuReason}
        </div>
      </div>

      {/* Benchmark comparison table */}
      {lastBenchmark && (
        <div className="space-y-2">
          <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
            <span className="font-semibold text-slate-800 dark:text-slate-200 flex items-center gap-1.5">
              <Gauge className="w-3.5 h-3.5 text-teal-700 dark:text-amber-400" aria-hidden="true" />
              Resultado do benchmark real ({lastBenchmark.voiceId})
            </span>
            <span className="text-[11px] font-mono text-slate-500">
              One-shot: {lastBenchmark.baselineOneShotMultiplier?.toFixed(2) ?? '—'}× · Vencedor: {lastBenchmark.winnerWorkers}w ({lastBenchmark.winnerMultiplier.toFixed(2)}×)
            </span>
          </div>
          <div className="overflow-x-auto rounded-lg border border-slate-200 dark:border-slate-800">
            <table className="w-full text-left text-xs font-mono tabular-nums min-w-[460px]">
              <thead className="bg-slate-50 dark:bg-[#0e1219] font-sans text-[11px] text-slate-500 border-b border-slate-200 dark:border-slate-800">
                <tr>
                  <th className="px-3 py-2">Workers</th>
                  <th className="px-3 py-2">Velocidade</th>
                  <th className="px-3 py-2">10h est.</th>
                  <th className="px-3 py-2">15h est.</th>
                  <th className="px-3 py-2">20h est.</th>
                  <th className="px-3 py-2">RSS pool</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-200/70 dark:divide-slate-800">
                {lastBenchmark.samples.map((s) => (
                  <tr
                    key={s.workers}
                    className={
                      s.workers === lastBenchmark.winnerWorkers
                        ? 'bg-teal-50/50 dark:bg-amber-400/5 font-semibold'
                        : ''
                    }
                  >
                    <td className="px-3 py-2">
                      {s.workers} worker{s.workers > 1 ? 's' : ''}
                      {s.workers === lastBenchmark.winnerWorkers ? ' ★' : ''}
                    </td>
                    <td className="px-3 py-2">{s.multiplier.toFixed(2)}×</td>
                    <td className="px-3 py-2">{s.est10hMin.toFixed(1)} min</td>
                    <td className="px-3 py-2">{s.est15hMin.toFixed(1)} min</td>
                    <td className="px-3 py-2">{s.est20hMin.toFixed(1)} min</td>
                    <td className="px-3 py-2">{s.workerRssMb} MB</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <p className="text-[11px] text-slate-500 dark:text-slate-400">
            {lastBenchmark.hardwareNote}
          </p>
        </div>
      )}

      {/* Metas 1h - 20h */}
      <div className="space-y-2">
        <div className="text-xs font-semibold text-slate-800 dark:text-slate-200">
          Projeção honesta de metas (1h a 20h)
        </div>
        <div className="overflow-x-auto rounded-lg border border-slate-200 dark:border-slate-800">
          <table className="w-full text-left text-xs font-mono tabular-nums min-w-[460px]">
            <thead className="bg-slate-50 dark:bg-[#0e1219] font-sans text-[11px] text-slate-500 border-b border-slate-200 dark:border-slate-800">
              <tr>
                <th className="px-3 py-2">Audiolivro</th>
                <th className="px-3 py-2">Exigido &lt;40m</th>
                <th className="px-3 py-2">Ideal &lt;20m</th>
                <th className="px-3 py-2">Projeção atual</th>
                <th className="px-3 py-2 font-sans">Status</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-200/70 dark:divide-slate-800">
              {targetEstimates.map((t) => (
                <tr key={t.hours}>
                  <td className="px-3 py-2 font-semibold">{t.hours}h</td>
                  <td className="px-3 py-2">{t.requiredMultiplierFor40m.toFixed(1)}×</td>
                  <td className="px-3 py-2">{t.requiredMultiplierFor20m.toFixed(1)}×</td>
                  <td className="px-3 py-2">
                    {t.estimatedMinutesAtMeasuredRate !== null
                      ? `${t.estimatedMinutesAtMeasuredRate.toFixed(1)} min`
                      : 'Sem medição'}
                  </td>
                  <td className="px-3 py-2 font-sans text-[11px]">
                    {t.meets20mIdeal === true
                      ? 'Dentro da meta ideal (<20m)'
                      : t.meets40mTarget === true
                        ? 'Dentro da meta (<40m)'
                        : t.estimatedMinutesAtMeasuredRate !== null
                          ? 'Limitado pelo hardware atual'
                          : 'Pendente'}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>

      {/* Relatório das 12 etapas / Gargalo principal */}
      {bottleneckReport.totalMeasuredMs > 0 && (
        <div className="space-y-2">
          <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
            <span className="font-semibold text-slate-800 dark:text-slate-200 flex items-center gap-1.5">
              <Activity className="w-3.5 h-3.5 text-teal-700 dark:text-amber-400" aria-hidden="true" />
              Gargalos medidos no pipeline (12 etapas)
            </span>
            {bottleneckReport.primaryBottleneck && (
              <span className="text-[11px] font-mono text-amber-700 dark:text-amber-300">
                Principal: {bottleneckReport.primaryBottleneck.label} ({bottleneckReport.primaryBottleneck.sharePct}%)
              </span>
            )}
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-2">
            {bottleneckReport.stages
              .filter((s) => s.totalMs > 0)
              .map((s) => {
                const isPrimary = bottleneckReport.primaryBottleneck?.stage === s.stage;
                return (
                  <div
                    key={s.stage}
                    className={`rounded-lg border px-3 py-2 text-[11px] ${
                      isPrimary
                        ? 'border-amber-400/70 bg-amber-50/50 dark:bg-amber-500/10'
                        : 'border-slate-200/70 dark:border-slate-800 bg-slate-50/50 dark:bg-[#0e1219]'
                    }`}
                  >
                    <div className="font-medium text-slate-800 dark:text-slate-100 truncate">
                      {s.label}
                    </div>
                    <div className="font-mono text-slate-500 dark:text-slate-400 mt-0.5 tabular-nums">
                      {s.totalMs} ms · {s.count}× · {s.sharePct}%
                    </div>
                  </div>
                );
              })}
          </div>
        </div>
      )}
    </section>
  );
}
