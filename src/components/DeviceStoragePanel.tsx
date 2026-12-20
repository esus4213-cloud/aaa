import { useCallback, useEffect, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Download,
  ExternalLink,
  FolderOpen,
  HardDrive,
  Laptop,
  Loader2,
  RefreshCw,
  ShieldCheck,
  Smartphone,
  Trash2,
  Unlink,
} from 'lucide-react';
import { safeApiFetch } from '../lib/apiHelper';
import { getOrCreateDeviceId } from '../lib/deviceIdentity';
import { getStandaloneAppUrl, isRunningInIframe } from '../lib/folderPicker';
import {
  clearSavedFolderHandle,
  deleteDeviceStoredJob,
  exportDeviceStoredWav,
  getDeviceReservedMarginBytes,
  inspectDeviceStorageReport,
  pickDeviceStorageFolder,
  requestDevicePersistentStorage,
  setDeviceReservedMarginBytes,
  syncJobSegmentsToDevice,
  type DeviceAudioFormatId,
  type DeviceStorageBackend,
  type DeviceStorageReport,
  type DeviceStoredJobRecord,
  type SyncProgressUpdate,
} from '../lib/deviceStorageEngine';
import { formatBytes, formatDateTime, formatDuration } from '../lib/format';
import type { JobRecord } from '../types';
import {
  ConfirmModal,
  StatusBanner,
  UI_BTN_PRIMARY,
  UI_BTN_SECONDARY,
  UI_CARD,
  UI_INPUT,
  UI_WELL,
} from './ui';

interface DeviceStoragePanelProps {
  jobs?: JobRecord[];
  onRefreshJobs?: () => Promise<void>;
}

const BACKEND_LABELS: Record<DeviceStorageBackend, string> = {
  file_system_access: 'File System Access API (Pasta direta no dispositivo)',
  opfs: 'OPFS (Sistema de arquivos privado do navegador)',
  indexeddb: 'IndexedDB (Banco local do navegador)',
  download_only: 'Download convencional (alternativa de compatibilidade)',
};

const FORMAT_LABELS: Record<DeviceAudioFormatId, string> = {
  mp3_128: 'MP3 128 kbps (~57,6 MB/hora)',
  wav_24k: 'WAV PCM 24 kHz 16-bit mono (~172,8 MB/hora)',
  wav_44k: 'WAV PCM 44,1 kHz 16-bit estéreo (~635 MB/hora)',
};

export function DeviceStoragePanel({ jobs: propJobs, onRefreshJobs }: DeviceStoragePanelProps) {
  const [report, setReport] = useState<DeviceStorageReport | null>(null);
  const [audioFormat, setAudioFormat] = useState<DeviceAudioFormatId>('mp3_128');
  const [jobsList, setJobsList] = useState<JobRecord[]>(propJobs || []);
  const [reserveMb, setReserveMb] = useState<number>(256);
  const [checking, setChecking] = useState<boolean>(false);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [syncProgress, setSyncProgress] = useState<SyncProgressUpdate | null>(null);
  const [exportPct, setExportPct] = useState<number | null>(null);
  const [offloadFreeServer, setOffloadFreeServer] = useState<boolean>(true);
  const [notice, setNotice] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [confirmDeleteJob, setConfirmDeleteJob] = useState<DeviceStoredJobRecord | null>(null);
  const [deletingJob, setDeletingJob] = useState<boolean>(false);
  const [serverAppUrl, setServerAppUrl] = useState<string | null>(null);

  const deviceId = getOrCreateDeviceId();
  const inIframe = isRunningInIframe();
  const standaloneUrl = getStandaloneAppUrl(serverAppUrl);

  useEffect(() => {
    void safeApiFetch<{ appUrl?: string | null }>('/api/recovery/runtime-info').then((res) => {
      if (res.ok && res.data?.appUrl) {
        setServerAppUrl(res.data.appUrl);
      }
    });
  }, []);

  useEffect(() => {
    if (propJobs) setJobsList(propJobs);
  }, [propJobs]);

  const refreshReport = useCallback(
    async (formatOverride?: DeviceAudioFormatId) => {
      setChecking(true);
      setErrorMsg(null);
      try {
        const [rep, marginBytes] = await Promise.all([
          inspectDeviceStorageReport({
            audioFormat: formatOverride ?? audioFormat,
            runWriteProbe: true,
          }),
          getDeviceReservedMarginBytes(),
        ]);
        setReport(rep);
        setReserveMb(Math.round(marginBytes / (1024 * 1024)));

        if (!propJobs) {
          const jobsRes = await safeApiFetch<{ jobs?: JobRecord[] }>('/api/jobs');
          if (jobsRes.ok && jobsRes.data?.jobs) {
            setJobsList(jobsRes.data.jobs);
          }
        }
      } catch (err) {
        setErrorMsg(
          err instanceof Error
            ? err.message
            : 'Falha ao verificar o armazenamento do dispositivo.'
        );
      } finally {
        setChecking(false);
      }
    },
    [audioFormat, propJobs]
  );

  useEffect(() => {
    void refreshReport();
  }, [refreshReport]);

  const handlePickFolder = async () => {
    setErrorMsg(null);
    setNotice(null);
    setBusyAction('pick_folder');
    try {
      const handle = await pickDeviceStorageFolder();
      await refreshReport();
      setNotice(
        `Pasta "${handle.name}" conectada com permissão de leitura e gravação. Os fragmentos sincronizados e exportações WAV serão gravados diretamente nessa pasta.`
      );
    } catch (err) {
      if ((err as { name?: string })?.name !== 'AbortError') {
        setErrorMsg(
          err instanceof Error ? err.message : 'Não foi possível autorizar a pasta do dispositivo.'
        );
      }
    } finally {
      setBusyAction(null);
    }
  };

  const handleDisconnectFolder = async () => {
    setErrorMsg(null);
    setNotice(null);
    await clearSavedFolderHandle();
    await refreshReport();
    setNotice('Pasta desconectada. O app retornou para OPFS / IndexedDB deste navegador.');
  };

  const handleRequestPersistence = async () => {
    setErrorMsg(null);
    setNotice(null);
    const granted = await requestDevicePersistentStorage();
    await refreshReport();
    setNotice(
      granted
        ? 'Armazenamento persistente concedido pelo navegador — menor risco de limpeza automática.'
        : 'O navegador manteve o modo padrão de armazenamento. Para controle total no computador, escolha uma pasta local.'
    );
  };

  const handleSaveReserve = async () => {
    const clampedMb = Math.max(64, Math.min(51200, Math.round(reserveMb || 256)));
    setReserveMb(clampedMb);
    await setDeviceReservedMarginBytes(clampedMb * 1024 * 1024);
    await refreshReport();
    setNotice(`Margem de segurança do dispositivo atualizada para ${clampedMb} MB.`);
  };

  const handleSyncJobToDevice = async (jobId: string) => {
    setErrorMsg(null);
    setNotice(null);
    setSyncProgress(null);
    setBusyAction(`sync:${jobId}`);
    try {
      const saved = await syncJobSegmentsToDevice({
        jobId,
        offloadAndFreeServer: offloadFreeServer,
        onProgress: (p) => setSyncProgress(p),
      });
      await refreshReport();
      if (onRefreshJobs) await onRefreshJobs();
      setNotice(
        `Sincronização concluída em "${saved.folderName ? `Pasta ${saved.folderName}` : BACKEND_LABELS[saved.backend]}": ${saved.savedSegmentsCount}/${saved.totalSegments} fragmentos verificados (${formatBytes(saved.totalBytes)}).`
      );
    } catch (err) {
      if ((err as { name?: string })?.name !== 'AbortError') {
        setErrorMsg(
          err instanceof Error
            ? err.message
            : 'Não foi possível transferir os fragmentos para este dispositivo.'
        );
      }
      await refreshReport();
    } finally {
      setBusyAction(null);
      setSyncProgress(null);
    }
  };

  const handleExportLocalWav = async (jobId: string) => {
    setErrorMsg(null);
    setNotice(null);
    setExportPct(0);
    setBusyAction(`export:${jobId}`);
    try {
      const res = await exportDeviceStoredWav({
        jobId,
        allowOverwrite: false,
        onProgress: (pct) => setExportPct(pct),
      });
      setNotice(
        `WAV (${res.format.toUpperCase()}) exportado por streaming (${formatBytes(res.writtenBytes)}) para ${res.destination} — arquivo "${res.filename}".`
      );
    } catch (err) {
      setErrorMsg(
        err instanceof Error ? err.message : 'Falha ao exportar WAV a partir do dispositivo.'
      );
    } finally {
      setBusyAction(null);
      setExportPct(null);
    }
  };

  const handleConfirmDeleteLocal = async () => {
    if (!confirmDeleteJob) return;
    setDeletingJob(true);
    setErrorMsg(null);
    setNotice(null);
    try {
      await deleteDeviceStoredJob(confirmDeleteJob.jobId);
      const deletedTitle = confirmDeleteJob.title;
      setConfirmDeleteJob(null);
      await refreshReport();
      setNotice(`Dados locais de "${deletedTitle}" removidos com segurança apenas deste dispositivo.`);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Erro ao remover dados locais.');
    } finally {
      setDeletingJob(false);
    }
  };

  const storedMap = new Map((report?.storedJobs || []).map((j) => [j.jobId, j]));
  const syncableServerJobs = jobsList.filter((j) => j.completedSegments > 0);
  const env = report?.environment;
  const isMobile = env?.formFactor === 'mobile' || env?.formFactor === 'tablet';

  return (
    <section
      className={`${UI_CARD} p-6 sm:p-8 space-y-6`}
      data-testid="device-storage-panel"
    >
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div className="flex items-start gap-3">
          {isMobile ? (
            <Smartphone className="w-6 h-6 text-teal-700 dark:text-amber-400 shrink-0 mt-0.5" aria-hidden="true" />
          ) : (
            <Laptop className="w-6 h-6 text-teal-700 dark:text-amber-400 shrink-0 mt-0.5" aria-hidden="true" />
          )}
          <div>
            <h2 className="text-lg font-bold tracking-wide text-slate-900 dark:text-slate-100">
              CAPACIDADE E ARMAZENAMENTO DO DISPOSITIVO
            </h2>
            <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
              Espaço individual e isolado neste aparelho — sem compartilhar pasta pessoal, disco ou produções com outros visitantes.
            </p>
          </div>
        </div>

        <button
          type="button"
          onClick={() => void refreshReport()}
          disabled={checking}
          className={UI_BTN_SECONDARY}
        >
          <RefreshCw
            className={`w-3.5 h-3.5 ${checking ? 'animate-spin' : ''}`}
            aria-hidden="true"
          />
          <span>Verificar novamente o armazenamento</span>
        </button>
      </div>

      {report && env && (
        <div className="space-y-5">
          {/* Device Summary Grid */}
          <div className={`${UI_WELL} p-4 space-y-4 text-xs`}>
            <div className="flex flex-wrap items-center justify-between gap-2 pb-2.5 border-b border-slate-200/70 dark:border-slate-700/60">
              <div className="flex flex-wrap items-center gap-2">
                <span className="font-semibold text-slate-900 dark:text-slate-100">
                  {env.osLabel} · {env.browserLabel}
                </span>
                {env.isStandalonePwa && (
                  <span className="px-2 py-0.5 rounded bg-emerald-100 dark:bg-emerald-950/60 text-emerald-800 dark:text-emerald-300 font-medium text-[11px]">
                    PWA instalado
                  </span>
                )}
              </div>
              <span className="font-mono text-[11px] text-slate-500 dark:text-slate-400">
                ID isolado deste dispositivo: {deviceId.slice(0, 14)}…
              </span>
            </div>

            <dl className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
              <div>
                <dt className="text-[11px] text-slate-500 dark:text-slate-400">
                  Tecnologia ativa de armazenamento
                </dt>
                <dd className="text-xs font-semibold text-teal-800 dark:text-amber-300 mt-0.5">
                  {BACKEND_LABELS[env.activeBackend]}
                </dd>
              </div>
              <div>
                <dt className="text-[11px] text-slate-500 dark:text-slate-400">
                  Local ativo de salvamento
                </dt>
                <dd className="text-xs font-semibold text-slate-900 dark:text-slate-100 mt-0.5 break-words">
                  {report.locationLabel}
                </dd>
              </div>
              <div>
                <dt className="text-[11px] text-slate-500 dark:text-slate-400">
                  Cota total estimada pelo navegador
                </dt>
                <dd className="font-mono text-sm font-semibold text-slate-900 dark:text-slate-100 mt-0.5">
                  {report.estimateSupported ? formatBytes(report.quotaBytes) : 'Indisponível'}
                </dd>
              </div>
              <div>
                <dt className="text-[11px] text-slate-500 dark:text-slate-400">
                  Espaço livre estimado neste navegador
                </dt>
                <dd className="font-mono text-sm font-semibold text-emerald-700 dark:text-emerald-400 mt-0.5">
                  {report.estimateSupported ? formatBytes(report.estimatedAvailableBytes) : 'Indisponível'}
                </dd>
              </div>

              <div>
                <dt className="text-[11px] text-slate-500 dark:text-slate-400">
                  Usado pelo Voz de Epona aqui
                </dt>
                <dd className="font-mono text-sm font-semibold text-slate-900 dark:text-slate-100 mt-0.5">
                  {formatBytes(report.appUsedBytes)}
                </dd>
              </div>
              <div>
                <dt className="text-[11px] text-slate-500 dark:text-slate-400">
                  Reservado (margem de segurança)
                </dt>
                <dd className="font-mono text-sm font-semibold text-slate-900 dark:text-slate-100 mt-0.5">
                  {formatBytes(report.reservedMarginBytes)}
                </dd>
              </div>
              <div>
                <dt className="text-[11px] text-slate-500 dark:text-slate-400">
                  Audiolivros salvos neste dispositivo
                </dt>
                <dd className="font-mono text-sm font-semibold text-slate-900 dark:text-slate-100 mt-0.5">
                  {report.storedBooksCount} ({report.storedSegmentsCount} fragmentos ·{' '}
                  {formatDuration(report.storedTotalDurationSec)})
                </dd>
              </div>
              <div>
                <dt className="text-[11px] text-slate-500 dark:text-slate-400">
                  Persistência concedida
                </dt>
                <dd className="text-xs font-semibold text-slate-900 dark:text-slate-100 mt-0.5">
                  {report.isPersisted === true
                    ? 'Ativa (protegida contra limpeza)'
                    : report.isPersisted === false
                      ? 'Padrão do navegador'
                      : 'Não informada pelo navegador'}
                </dd>
              </div>
            </dl>

            {/* Honest origin & write test notes */}
            <div className="space-y-1.5 pt-2 border-t border-slate-200/70 dark:border-slate-700/60 text-[11px] text-slate-600 dark:text-slate-300 leading-relaxed">
              <p>
                <strong className="text-slate-800 dark:text-slate-100">Origem dos arquivos:</strong>{' '}
                {report.generationLocationLabel}
              </p>
              <p>{env.platformNote}</p>
              {report.estimatedQuotaIsNotGuaranteed && (
                <p className="text-amber-700 dark:text-amber-300">
                  Aviso técnico: o valor retornado por <code>navigator.storage.estimate()</code> representa a cota aproximada do navegador — não mede exatamente o espaço livre total do SSD/HD nem garante gravação caso o sistema operacional fique sem espaço.
                </p>
              )}
              {report.lastWriteProbeMessage && (
                <p className="flex items-center gap-1.5">
                  {report.lastWriteProbeOk ? (
                    <CheckCircle2 className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400 shrink-0" aria-hidden="true" />
                  ) : (
                    <AlertTriangle className="w-3.5 h-3.5 text-amber-600 dark:text-amber-400 shrink-0" aria-hidden="true" />
                  )}
                  <span>{report.lastWriteProbeMessage}</span>
                </p>
              )}
            </div>

            {/* Folder & Persistence Actions */}
            <div className="flex flex-wrap items-center gap-2.5 pt-2">
              {env.canPickFolder && (
                <button
                  type="button"
                  onClick={handlePickFolder}
                  disabled={busyAction !== null}
                  className={UI_BTN_PRIMARY}
                >
                  {busyAction === 'pick_folder' ? (
                    <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" />
                  ) : (
                    <FolderOpen className="w-4 h-4" aria-hidden="true" />
                  )}
                  <span>
                    {report.selectedFolderName
                      ? `Trocar pasta (${report.selectedFolderName})`
                      : 'Escolher pasta de armazenamento'}
                  </span>
                </button>
              )}

              {!env.canPickFolder && inIframe && (
                <div
                  data-testid="device-storage-iframe-notice"
                  className="w-full p-3 rounded-lg bg-amber-50 dark:bg-amber-950/30 border border-amber-200 dark:border-amber-800/60 text-[11px] text-amber-900 dark:text-amber-200 flex flex-wrap items-center justify-between gap-2"
                >
                  <span>
                    Gravação direta em pasta local indisponível dentro do iframe. OPFS, IndexedDB e downloads continuam ativos normalmente.
                  </span>
                  <a
                    href={standaloneUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex items-center gap-1 font-semibold underline max-w-full break-words"
                  >
                    <span>ABRIR VOZ DE EPONA EM NOVA ABA</span>
                    <ExternalLink className="w-3 h-3 shrink-0" aria-hidden="true" />
                  </a>
                </div>
              )}

              {report.selectedFolderName && (
                <button
                  type="button"
                  onClick={() => void handleDisconnectFolder()}
                  disabled={busyAction !== null}
                  className={UI_BTN_SECONDARY}
                >
                  <Unlink className="w-4 h-4" aria-hidden="true" />
                  <span>Desconectar pasta</span>
                </button>
              )}

              {env.persistentStorageSupported && report.isPersisted === false && (
                <button
                  type="button"
                  onClick={handleRequestPersistence}
                  disabled={busyAction !== null}
                  className={UI_BTN_SECONDARY}
                >
                  <ShieldCheck className="w-4 h-4 text-teal-700 dark:text-amber-400" aria-hidden="true" />
                  <span>Solicitar armazenamento persistente</span>
                </button>
              )}

              <div className="flex items-center gap-2 ml-auto">
                <label
                  htmlFor="device-reserve-mb"
                  className="text-[11px] text-slate-600 dark:text-slate-400 whitespace-nowrap"
                >
                  Reserva local (MB):
                </label>
                <input
                  id="device-reserve-mb"
                  type="number"
                  min={64}
                  max={51200}
                  step={64}
                  value={reserveMb}
                  onChange={(e) => setReserveMb(Number(e.target.value) || 256)}
                  className={`${UI_INPUT} w-24 font-mono text-xs !min-h-[36px] !py-1`}
                />
                <button
                  type="button"
                  onClick={() => void handleSaveReserve()}
                  className={UI_BTN_SECONDARY}
                >
                  Aplicar
                </button>
              </div>
            </div>
          </div>

          {/* Dynamic Capacity Calculator: 10h to 1000h */}
          <div className={`${UI_WELL} p-4 space-y-3`}>
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
              <div>
                <h3 className="text-xs font-semibold text-slate-900 dark:text-slate-100">
                  Estimativa dinâmica para audiolivros longos (10h a 1.000h)
                </h3>
                <p className="text-[11px] text-slate-500 dark:text-slate-400">
                  Calculada conforme o formato escolhido e o espaço livre estimado deste dispositivo, sem trava artificial de duração.
                </p>
              </div>
              <select
                aria-label="Formato para cálculo de capacidade"
                value={audioFormat}
                onChange={(e) => {
                  const nextFmt = e.target.value as DeviceAudioFormatId;
                  setAudioFormat(nextFmt);
                  void refreshReport(nextFmt);
                }}
                className={`${UI_INPUT} sm:w-72 text-xs !min-h-[36px]`}
              >
                {(Object.keys(FORMAT_LABELS) as DeviceAudioFormatId[]).map((fmt) => (
                  <option key={fmt} value={fmt}>
                    {FORMAT_LABELS[fmt]}
                  </option>
                ))}
              </select>
            </div>

            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs border-collapse">
                <thead>
                  <tr className="border-b border-slate-200 dark:border-slate-800 text-[11px] text-slate-500 dark:text-slate-400">
                    <th className="py-2 pr-3 font-medium">Duração</th>
                    <th className="py-2 pr-3 font-medium">Áudio final</th>
                    <th className="py-2 pr-3 font-medium">Com margem + temp</th>
                    <th className="py-2 font-medium">Status na estimativa atual</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-200/60 dark:divide-slate-800/60 font-mono tabular-nums">
                  {report.capacityTiers.map((tier) => (
                    <tr key={tier.hours}>
                      <td className="py-2 pr-3 font-semibold text-slate-900 dark:text-slate-100">
                        {tier.hours}h
                      </td>
                      <td className="py-2 pr-3 text-slate-700 dark:text-slate-300">
                        {formatBytes(tier.estimatedBytes)}
                      </td>
                      <td className="py-2 pr-3 text-slate-700 dark:text-slate-300">
                        {formatBytes(tier.requiredWithReserveBytes)}
                      </td>
                      <td className="py-2 font-sans">
                        {report.selectedFolderName ? (
                          <span className="text-emerald-700 dark:text-emerald-400 font-medium">
                            Pasta local conectada (limitado apenas pelo SSD/HD escolhido)
                          </span>
                        ) : tier.fitsEstimatedStorage ? (
                          <span className="text-emerald-700 dark:text-emerald-400 font-medium">
                            Cabe na cota estimada deste dispositivo
                          </span>
                        ) : (
                          <span className="text-amber-700 dark:text-amber-300 font-medium">
                            Faltam ~{formatBytes(tier.shortfallBytes)} na cota do navegador
                          </span>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>

          {/* Local Synced & Syncable Audiobooks */}
          <div className="space-y-3">
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
              <div>
                <h3 className="text-xs font-semibold text-slate-900 dark:text-slate-100">
                  Audiolivros e fragmentos neste dispositivo
                </h3>
                <p className="text-[11px] text-slate-500 dark:text-slate-400">
                  Transfira fragmentos concluídos progressivamente do servidor para o seu armazenamento local e exporte WAV contínuo (RIFF/RF64).
                </p>
              </div>
              <label className="inline-flex items-center gap-2 text-[11px] text-slate-600 dark:text-slate-400 cursor-pointer select-none">
                <input
                  type="checkbox"
                  checked={offloadFreeServer}
                  onChange={(e) => setOffloadFreeServer(e.target.checked)}
                  className="h-3.5 w-3.5 rounded border-slate-300 dark:border-slate-600 text-teal-700 dark:text-amber-500"
                />
                <span>Liberar cópia temporária no servidor após confirmar gravação local</span>
              </label>
            </div>

            {syncProgress && (
              <div className={`${UI_WELL} p-3 text-xs font-mono text-teal-800 dark:text-amber-300`}>
                Sincronizando fragmentos: {syncProgress.syncedOnDevice}/{syncProgress.totalCompletedOnServer} salvos neste dispositivo ({formatBytes(syncProgress.bytesWrittenNow)} gravados nesta etapa)...
              </div>
            )}

            {exportPct !== null && (
              <div className={`${UI_WELL} p-3 text-xs font-mono text-teal-800 dark:text-amber-300`}>
                Montando WAV por streaming no dispositivo: {exportPct}%
              </div>
            )}

            {report.storedJobs.length === 0 && syncableServerJobs.length === 0 ? (
              <div className={`${UI_WELL} p-4 text-xs text-slate-500 dark:text-slate-400`}>
                Nenhum audiolivro ou fragmento salvo neste dispositivo ainda. Assim que uma produção gerar fragmentos, você poderá sincronizá-los diretamente aqui.
              </div>
            ) : (
              <div className="space-y-2.5">
                {Array.from(
                  new Set([
                    ...report.storedJobs.map((j) => j.jobId),
                    ...syncableServerJobs.map((j) => j.id),
                  ])
                ).map((jobId) => {
                  const local = storedMap.get(jobId);
                  const serverJob = syncableServerJobs.find((j) => j.id === jobId);
                  const title = local?.title || serverJob?.bookTitle || jobId;
                  const savedCount = local?.savedSegmentsCount ?? 0;
                  const totalSegs = serverJob?.totalSegments ?? local?.totalSegments ?? 0;
                  const serverCompleted = serverJob?.completedSegments ?? savedCount;
                  const syncBusy = busyAction === `sync:${jobId}`;
                  const exportBusy = busyAction === `export:${jobId}`;

                  return (
                    <div
                      key={jobId}
                      className={`${UI_WELL} p-3.5 flex flex-col lg:flex-row lg:items-center justify-between gap-3 text-xs`}
                    >
                      <div className="space-y-1 min-w-0">
                        <div className="flex flex-wrap items-center gap-2">
                          <HardDrive className="w-4 h-4 text-teal-700 dark:text-amber-400 shrink-0" aria-hidden="true" />
                          <span className="font-semibold text-slate-900 dark:text-slate-100 truncate">
                            {title}
                          </span>
                          {local && (
                            <span className="px-2 py-0.5 rounded bg-slate-200/80 dark:bg-slate-800 text-slate-700 dark:text-slate-300 text-[10px] font-medium">
                              {local.folderName ? `Pasta: ${local.folderName}` : local.backend.toUpperCase()}
                            </span>
                          )}
                        </div>
                        <p className="font-mono text-[11px] text-slate-500 dark:text-slate-400">
                          Local: {savedCount}/{totalSegs || '?'} seg.
                          {local
                            ? ` · ${formatBytes(local.totalBytes)} · ${formatDuration(local.totalDurationSec)} · Último checkpoint ${formatDateTime(local.lastCheckpointAt)}`
                            : ` · Disponíveis no servidor: ${serverCompleted} seg.`}
                        </p>
                      </div>

                      <div className="flex flex-wrap items-center gap-2 shrink-0">
                        {serverJob && serverCompleted > 0 && (
                          <button
                            type="button"
                            onClick={() => void handleSyncJobToDevice(jobId)}
                            disabled={busyAction !== null}
                            className={UI_BTN_SECONDARY}
                          >
                            {syncBusy ? (
                              <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" />
                            ) : (
                              <Download className="w-3.5 h-3.5" aria-hidden="true" />
                            )}
                            <span>
                              {savedCount >= serverCompleted && savedCount > 0
                                ? 'Revalidar local'
                                : 'Sincronizar no dispositivo'}
                            </span>
                          </button>
                        )}

                        {local && local.savedSegmentsCount > 0 && (
                          <button
                            type="button"
                            onClick={() => void handleExportLocalWav(jobId)}
                            disabled={busyAction !== null}
                            className={UI_BTN_SECONDARY}
                          >
                            {exportBusy ? (
                              <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" />
                            ) : (
                              <Download className="w-3.5 h-3.5" aria-hidden="true" />
                            )}
                            <span>Exportar WAV local</span>
                          </button>
                        )}

                        {local && (
                          <button
                            type="button"
                            onClick={() => setConfirmDeleteJob(local)}
                            disabled={busyAction !== null}
                            className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium text-red-700 dark:text-red-400 bg-white dark:bg-[#161b26] border border-red-200 dark:border-red-900/60 hover:bg-red-50 dark:hover:bg-red-950/40 rounded-lg transition-colors min-h-[38px]"
                          >
                            <Trash2 className="w-3.5 h-3.5" aria-hidden="true" />
                            <span>Remover local</span>
                          </button>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </div>
      )}

      {notice && <StatusBanner variant="success" message={notice} onDismiss={() => setNotice(null)} />}
      {errorMsg && <StatusBanner variant="error" message={errorMsg} onDismiss={() => setErrorMsg(null)} />}

      <ConfirmModal
        open={Boolean(confirmDeleteJob)}
        title="Remover audiolivro deste dispositivo?"
        description={
          confirmDeleteJob
            ? `Isso apagará os ${confirmDeleteJob.savedSegmentsCount} fragmentos locais (${formatBytes(confirmDeleteJob.totalBytes)}) de "${confirmDeleteJob.title}" salvos apenas neste aparelho. Esta ação não remove automaticamente arquivos já exportados fora da pasta do projeto ou cópias de outros dispositivos.`
            : ''
        }
        confirmLabel="Sim, remover deste dispositivo"
        cancelLabel="Manter arquivos"
        danger
        busy={deletingJob}
        onConfirm={handleConfirmDeleteLocal}
        onCancel={() => setConfirmDeleteJob(null)}
      />
    </section>
  );
}
