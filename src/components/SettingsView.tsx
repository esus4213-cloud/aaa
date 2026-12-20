import { useEffect, useState } from 'react';
import {
  ArrowRightLeft,
  CheckCircle2,
  ExternalLink,
  FolderOpen,
  HardDrive,
  Laptop,
  Loader2,
  Monitor,
  Moon,
  RefreshCw,
  Save,
  SlidersHorizontal,
  Sun,
  Trash2,
} from 'lucide-react';
import { safeApiFetch } from '../lib/apiHelper';
import { getStandaloneAppUrl, isRunningInIframe } from '../lib/folderPicker';
import { formatBytes } from '../lib/format';
import {
  getBrowserStorageEstimate,
  getCachedLocalFolderName,
  isFileSystemAccessSupported,
  pickLocalWindowsFolder,
  type BrowserStorageEstimate,
} from '../lib/localStorageFolder';
import { useTheme, type ThemePreference } from '../lib/theme';
import type {
  JobRecord,
  ProgressiveExportMode,
  StorageMigrationResult,
  StorageProbeResult,
  StorageStatusReport,
  StorageVolumeInfo,
} from '../types';
import { DeviceStoragePanel } from './DeviceStoragePanel';
import { CelticHairlineDivider, EponaCelticEmblem } from './EponaCelticEmblem';
import { PageHeader, StatusBanner, UI_BTN_PRIMARY, UI_BTN_SECONDARY, UI_CARD, UI_INPUT, UI_WELL } from './ui';

interface SettingsViewProps {
  onGoToProviders: () => void;
  jobs?: JobRecord[];
  onRefreshJobs?: () => Promise<void>;
}

const THEME_OPTIONS: Array<{
  id: ThemePreference;
  title: string;
  subtitle: string;
  icon: typeof Sun;
}> = [
  {
    id: 'dark',
    title: 'Dark (Escuro)',
    subtitle: 'Tema escuro obsidiana confortável para leitura noturna com detalhes discretos em dourado celta.',
    icon: Moon,
  },
  {
    id: 'light',
    title: 'Light (Claro)',
    subtitle: 'Papel editorial claro de alto contraste para leitura em ambientes iluminados.',
    icon: Sun,
  },
  {
    id: 'system',
    title: 'Sistema',
    subtitle: 'Acompanha automaticamente a aparência clara ou escura configurada no dispositivo.',
    icon: Monitor,
  },
];

export function SettingsView({ onGoToProviders, jobs, onRefreshJobs }: SettingsViewProps) {
  const { preference, resolvedTheme, setPreference } = useTheme();
  const [storage, setStorage] = useState<StorageStatusReport | null>(null);
  const [externalPathInput, setExternalPathInput] = useState('');
  const [autoPrune, setAutoPrune] = useState(true);
  const [exportMode, setExportMode] = useState<ProgressiveExportMode>('progressive_mp3');
  const [safetyMarginMb, setSafetyMarginMb] = useState(256);
  const [storageBusy, setStorageBusy] = useState(false);
  const [probeBusy, setProbeBusy] = useState(false);
  const [migrateBusy, setMigrateBusy] = useState(false);
  const [volumes, setVolumes] = useState<StorageVolumeInfo[]>([]);
  const [windowsFolderName, setWindowsFolderName] = useState<string | null>(() =>
    getCachedLocalFolderName()
  );
  const [browserQuota, setBrowserQuota] = useState<BrowserStorageEstimate | null>(null);
  const [probeResult, setProbeResult] = useState<StorageProbeResult | null>(null);
  const [migrationResult, setMigrationResult] = useState<StorageMigrationResult | null>(null);
  const [storageError, setStorageError] = useState<string | null>(null);
  const [storageMessage, setStorageMessage] = useState<string | null>(null);
  const [serverAppUrl, setServerAppUrl] = useState<string | null>(null);
  const fsAccessSupported = isFileSystemAccessSupported();
  const inIframe = isRunningInIframe();
  const standaloneUrl = getStandaloneAppUrl(serverAppUrl);

  const loadStorageOverview = async () => {
    const res = await safeApiFetch<{ storage?: StorageStatusReport }>('/api/storage/config');
    if (res.ok && res.data?.storage) {
      const s = res.data.storage;
      setStorage(s);
      setExternalPathInput(s.config.externalStoragePath ?? '');
      setAutoPrune(s.config.autoPruneCommittedSegments);
      setExportMode(s.config.exportMode);
      setSafetyMarginMb(Math.round(s.config.safetyMarginBytes / (1024 * 1024)));
      if (s.detectedVolumes) setVolumes(s.detectedVolumes);
    }
    const volRes = await safeApiFetch<{ volumes?: StorageVolumeInfo[] }>('/api/storage/volumes');
    if (volRes.ok && volRes.data?.volumes) {
      setVolumes(volRes.data.volumes);
    }
    const est = await getBrowserStorageEstimate();
    setBrowserQuota(est);
  };

  useEffect(() => {
    let active = true;
    void (async () => {
      if (!active) return;
      await loadStorageOverview();
      const rt = await safeApiFetch<{ appUrl?: string | null }>('/api/recovery/runtime-info');
      if (active && rt.ok && rt.data?.appUrl) {
        setServerAppUrl(rt.data.appUrl);
      }
    })();
    return () => {
      active = false;
    };
  }, []);

  const handleTestPath = async () => {
    setProbeBusy(true);
    setStorageError(null);
    setStorageMessage(null);
    setProbeResult(null);
    try {
      const res = await safeApiFetch<{ ok?: boolean; probe?: StorageProbeResult; error?: string }>(
        '/api/storage/test',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ path: externalPathInput.trim() }),
        }
      );
      if (res.data?.probe) {
        setProbeResult(res.data.probe);
      }
      if (!res.ok) {
        setStorageError(res.data?.error || res.errorText || 'Falha ao testar diretório externo.');
      } else if (res.data?.probe) {
        setStorageMessage(
          `Diretório validado com escrita real (${formatBytes(res.data.probe.freeBytes)} livres de ${formatBytes(res.data.probe.totalBytes)}).`
        );
      }
    } finally {
      setProbeBusy(false);
    }
  };

  const handleSaveStorage = async (overridePath?: string | null) => {
    setStorageBusy(true);
    setStorageError(null);
    setStorageMessage(null);
    try {
      const pathToSave =
        overridePath !== undefined
          ? overridePath
          : externalPathInput.trim() === ''
            ? null
            : externalPathInput.trim();
      const res = await safeApiFetch<{ ok?: boolean; storage?: StorageStatusReport; error?: string }>(
        '/api/storage/config',
        {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            externalStoragePath: pathToSave,
            autoPruneCommittedSegments: autoPrune,
            exportMode,
            safetyMarginBytes: Math.max(64, Math.min(51200, Math.round(safetyMarginMb))) * 1024 * 1024,
          }),
        }
      );
      if (!res.ok || !res.data?.storage) {
        setStorageError(res.data?.error || res.errorText || 'Não foi possível salvar configurações de armazenamento.');
        return;
      }
      const next = res.data.storage;
      setStorage(next);
      setExternalPathInput(next.config.externalStoragePath ?? '');
      if (next.detectedVolumes) setVolumes(next.detectedVolumes);
      setProbeResult(null);
      setStorageMessage('Configurações de armazenamento e exportação progressiva salvas.');
    } finally {
      setStorageBusy(false);
    }
  };

  const handleMigrateJobs = async () => {
    const target = externalPathInput.trim();
    if (!target) {
      setStorageError('Informe uma pasta de destino válida antes de migrar os trabalhos.');
      return;
    }
    setMigrateBusy(true);
    setStorageError(null);
    setStorageMessage(null);
    setMigrationResult(null);
    try {
      const res = await safeApiFetch<{
        ok?: boolean;
        result?: StorageMigrationResult;
        storage?: StorageStatusReport;
        error?: string;
      }>('/api/storage/migrate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ targetPath: target, allowOverwrite: false }),
      });
      if (!res.ok || !res.data?.result) {
        setStorageError(res.data?.error || res.errorText || 'Não foi possível migrar os trabalhos.');
        return;
      }
      setMigrationResult(res.data.result);
      if (res.data.storage) {
        setStorage(res.data.storage);
        if (res.data.storage.detectedVolumes) setVolumes(res.data.storage.detectedVolumes);
      }
      setStorageMessage(
        `Migração concluída sem apagar originais: ${res.data.result.migratedJobs} trabalho(s), ${res.data.result.copiedFiles} arquivo(s) copiado(s) (${formatBytes(res.data.result.copiedBytes)}), ${res.data.result.skippedFiles} preservado(s) sem sobrescrever.`
      );
    } finally {
      setMigrateBusy(false);
    }
  };

  const handlePickWindowsFolder = async () => {
    setStorageError(null);
    setStorageMessage(null);
    try {
      const handle = await pickLocalWindowsFolder();
      setWindowsFolderName(handle.name);
      setStorageMessage(
        `Pasta local do Windows autorizada neste navegador: "${handle.name}". Use "Salvar na pasta Windows" na tela de Produção para gravar audiolivros direto no seu disco.`
      );
    } catch (err) {
      if ((err as { name?: string })?.name === 'AbortError') return;
      setStorageError(err instanceof Error ? err.message : 'Não foi possível selecionar a pasta local.');
    }
  };

  return (
    <div className="space-y-8">
      <PageHeader
        eyebrow="Preferências da Plataforma"
        title="Configurações e Aparência"
        description="Personalize o tema visual e configure o armazenamento real, exportação progressiva e limpeza segura de temporários para audiolivros de longa duração."
        actions={
          <button type="button" onClick={onGoToProviders} className={UI_BTN_SECONDARY}>
            <SlidersHorizontal className="w-4 h-4 text-teal-700 dark:text-amber-400" aria-hidden="true" />
            <span>Gerenciar vozes e motores TTS</span>
          </button>
        }
      />

      <DeviceStoragePanel jobs={jobs} onRefreshJobs={onRefreshJobs} />

      {/* Storage & Progressive Export Card */}
      <section className={`${UI_CARD} p-6 sm:p-8 space-y-6`} data-testid="storage-settings-section">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div className="flex items-center gap-3">
            <HardDrive className="w-6 h-6 text-teal-700 dark:text-amber-400 shrink-0" aria-hidden="true" />
            <div>
              <h2 className="text-lg font-semibold text-slate-900 dark:text-slate-100">
                Capacidade e Armazenamento
              </h2>
              <p className="text-xs text-slate-500 dark:text-slate-400">
                Gravação progressiva real para audiolivros de 10h, 25h, 50h, 100h, 250h, 500h e 1.000h+, sem trava artificial de duração.
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={() => void loadStorageOverview()}
            className={UI_BTN_SECONDARY}
          >
            <RefreshCw className="w-3.5 h-3.5" aria-hidden="true" />
            <span>Atualizar volumes</span>
          </button>
        </div>

        {storage && (() => {
          const total = Math.max(1, storage.activeTotalBytes || storage.internalTotalBytes);
          const free = storage.activeFreeBytes;
          const used = Math.max(0, total - free);
          const usedPct = Math.min(100, Math.round((used / total) * 100));
          const reserved = storage.reservedBytes ?? storage.config.safetyMarginBytes;
          const appUsed = storage.appUsedBytes ?? storage.internalUsedBytes;
          const isLocalNode = storage.storageScope === 'local_node';
          return (
            <div className={`${UI_WELL} p-4 space-y-4 text-xs`}>
              <div className="flex flex-wrap items-center justify-between gap-2 pb-2 border-b border-slate-200/70 dark:border-slate-700/60">
                <span className="font-semibold text-slate-900 dark:text-slate-100">
                  {storage.runtimeEnvironment?.description
                    ? storage.runtimeEnvironment.description
                    : isLocalNode
                      ? 'Execução local (Node.js com acesso direto às unidades do Windows)'
                      : `Servidor remoto (${storage.platform || 'linux'}) — não enxerga diretamente C:\\ ou D:\\`}
                </span>
                <span className="font-mono text-[11px] text-teal-800 dark:text-amber-300 break-all">
                  Unidade ativa: {storage.activeRoot}
                </span>
              </div>

              <dl className="grid grid-cols-2 lg:grid-cols-4 gap-4 font-mono tabular-nums">
                <div>
                  <dt className="font-sans text-[11px] text-slate-500 dark:text-slate-400">Espaço total</dt>
                  <dd className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                    {formatBytes(total)}
                  </dd>
                </div>
                <div>
                  <dt className="font-sans text-[11px] text-slate-500 dark:text-slate-400">Espaço livre</dt>
                  <dd className="text-sm font-semibold text-emerald-700 dark:text-emerald-400">
                    {formatBytes(free)}
                  </dd>
                </div>
                <div>
                  <dt className="font-sans text-[11px] text-slate-500 dark:text-slate-400">Usado pelo Voz de Epona</dt>
                  <dd className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                    {formatBytes(appUsed)}
                  </dd>
                </div>
                <div>
                  <dt className="font-sans text-[11px] text-slate-500 dark:text-slate-400">Reservado (segurança)</dt>
                  <dd className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                    {formatBytes(reserved)}
                  </dd>
                </div>
              </dl>

              <div className="space-y-1.5">
                <div className="flex items-center justify-between text-[11px] font-mono tabular-nums text-slate-600 dark:text-slate-400">
                  <span>Uso do disco: {usedPct}% ({formatBytes(used)})</span>
                  <span>Livre: {formatBytes(free)}</span>
                </div>
                <div className="h-2 w-full rounded bg-slate-200 dark:bg-slate-800 overflow-hidden">
                  <div
                    className={`h-full transition-all ${
                      usedPct >= 90
                        ? 'bg-red-600'
                        : usedPct >= 75
                          ? 'bg-amber-500'
                          : 'bg-teal-600 dark:bg-amber-400'
                    }`}
                    style={{ width: `${usedPct}%` }}
                  />
                </div>
              </div>

              <p className="text-[11px] text-slate-600 dark:text-slate-300 leading-relaxed pt-2 border-t border-slate-200/70 dark:border-slate-700/60">
                {storage.message}
              </p>
            </div>
          );
        })()}

        {/* Detected Volumes / Drives */}
        {volumes.length > 0 && (
          <div className="space-y-2">
            <p className="text-xs font-semibold text-slate-800 dark:text-slate-200">
              Unidades e volumes detectados no host
            </p>
            <div className="grid grid-cols-1 md:grid-cols-2 gap-2.5">
              {volumes.map((vol) => (
                <button
                  key={`${vol.kind}-${vol.path}`}
                  type="button"
                  onClick={() => {
                    const suggested =
                      vol.kind === 'windows_drive'
                        ? `${vol.path.replace(/[\\/]+$/, '')}\\VozDeEpona`
                        : `${vol.path === '/' ? '/tmp' : vol.path}/voz-de-epona`;
                    setExternalPathInput(suggested);
                  }}
                  className={`text-left p-3 rounded-lg border transition-colors ${
                    vol.isCurrent
                      ? 'border-teal-700/60 dark:border-amber-400/60 bg-teal-50/40 dark:bg-[#191f2c]'
                      : 'border-slate-200 dark:border-slate-800 bg-slate-50/50 dark:bg-[#0e1219] hover:border-slate-300 dark:hover:border-slate-700'
                  }`}
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-xs font-semibold text-slate-900 dark:text-slate-100">
                      {vol.label}
                      {vol.isCurrent ? ' (ativo)' : ''}
                    </span>
                    <span className="font-mono text-[11px] text-emerald-700 dark:text-emerald-400">
                      {formatBytes(vol.freeBytes)} livres
                    </span>
                  </div>
                  <p className="font-mono text-[11px] text-slate-500 dark:text-slate-400 mt-0.5 break-all">
                    {vol.path} · Total {formatBytes(vol.totalBytes)}
                  </p>
                </button>
              ))}
            </div>
          </div>
        )}

        {/* Real Browser File System Access API for Windows */}
        <div className={`${UI_WELL} p-4 space-y-2.5 text-xs`}>
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <div className="flex items-start gap-2.5">
              <Laptop className="w-4 h-4 text-teal-700 dark:text-amber-400 shrink-0 mt-0.5" aria-hidden="true" />
              <div className="space-y-0.5">
                <p className="font-semibold text-slate-900 dark:text-slate-100">
                  Pasta local do Windows no navegador (Chrome / Edge)
                </p>
                <p className="text-[11px] text-slate-600 dark:text-slate-400 leading-relaxed">
                  {fsAccessSupported
                    ? windowsFolderName
                      ? `Pasta autorizada nesta sessão: "${windowsFolderName}". Ao finalizar um audiolivro, use "Salvar na pasta Windows" na aba Produção para gravar direto no seu SSD/HD sem carregar tudo na RAM.`
                      : 'Permite gravar o MP3/WAV final e o manifesto direto em uma pasta do seu PC via File System Access API (sem simulação).'
                    : inIframe
                      ? 'Visualização incorporada (iframe): o navegador bloqueia a seleção direta de pastas locais aqui. Abra em uma nova aba independente para acesso direto, ou use OPFS/IndexedDB e download.'
                      : 'Este navegador não suporta acesso direto a pastas locais (File System Access API). Use Chrome ou Edge desktop no Windows ou baixe o arquivo normalmente.'}
                </p>
                {browserQuota?.supported && browserQuota.quotaBytes > 0 && (
                  <p className="font-mono text-[10px] text-slate-500 dark:text-slate-400">
                    Cota do navegador (estimada pelo Chrome/Edge): {formatBytes(browserQuota.freeBytes)} livres de {formatBytes(browserQuota.quotaBytes)}
                  </p>
                )}
              </div>
            </div>
            {fsAccessSupported ? (
              <button
                type="button"
                onClick={handlePickWindowsFolder}
                className={`${UI_BTN_SECONDARY} shrink-0`}
              >
                <FolderOpen className="w-4 h-4" aria-hidden="true" />
                <span>{windowsFolderName ? 'Trocar pasta Windows' : 'Escolher pasta no Windows'}</span>
              </button>
            ) : inIframe ? (
              <a
                href={standaloneUrl}
                target="_blank"
                rel="noopener noreferrer"
                data-testid="settings-open-standalone-tab-link"
                className={`${UI_BTN_SECONDARY} shrink-0 !whitespace-normal text-left sm:text-center max-w-full`}
              >
                <ExternalLink className="w-4 h-4 shrink-0" aria-hidden="true" />
                <span>ABRIR VOZ DE EPONA EM NOVA ABA</span>
              </a>
            ) : (
              <button
                type="button"
                disabled
                className={`${UI_BTN_SECONDARY} shrink-0`}
              >
                <FolderOpen className="w-4 h-4" aria-hidden="true" />
                <span>Escolher pasta no Windows</span>
              </button>
            )}
          </div>
        </div>

        <div className="space-y-4">
          <div className="space-y-1.5">
            <label htmlFor="external-storage-path" className="block text-xs font-semibold text-slate-800 dark:text-slate-200">
              Caminho do armazenamento externo (opcional)
            </label>
            <div className="flex flex-col sm:flex-row gap-2">
              <div className="relative flex-1">
                <FolderOpen className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" aria-hidden="true" />
                <input
                  id="external-storage-path"
                  type="text"
                  value={externalPathInput}
                  onChange={(e) => setExternalPathInput(e.target.value)}
                  placeholder="Ex.: /mnt/audiobooks ou /media/hd_externo/epona"
                  className={`${UI_INPUT} pl-9 font-mono text-xs`}
                />
              </div>
              <button
                type="button"
                onClick={handleTestPath}
                disabled={probeBusy || !externalPathInput.trim()}
                className={UI_BTN_SECONDARY}
              >
                {probeBusy && <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" />}
                <span>Testar caminho</span>
              </button>
              {storage?.config.externalStoragePath && (
                <button
                  type="button"
                  onClick={() => handleSaveStorage(null)}
                  disabled={storageBusy}
                  className={UI_BTN_SECONDARY}
                >
                  <Trash2 className="w-4 h-4 text-red-600 dark:text-red-400" aria-hidden="true" />
                  <span>Remover</span>
                </button>
              )}
            </div>
            <p className="text-[11px] text-slate-500 dark:text-slate-400">
              O servidor valida fisicamente permissão de criação, escrita, leitura e espaço livre real antes de ativar o volume externo.
            </p>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            <div className="space-y-1.5">
              <label htmlFor="export-mode-select" className="block text-xs font-semibold text-slate-800 dark:text-slate-200">
                Modo de exportação progressiva
              </label>
              <select
                id="export-mode-select"
                value={exportMode}
                onChange={(e) => setExportMode(e.target.value as ProgressiveExportMode)}
                className={`${UI_INPUT} text-xs`}
              >
                <option value="progressive_mp3">MP3 progressivo em lotes (menor uso de disco)</option>
                <option value="progressive_wav_rf64">WAV/RF64 progressivo (sem perdas, maior espaço)</option>
                <option value="keep_segments">Manter segmentos WAV para remontagem manual</option>
              </select>
            </div>

            <div className="space-y-1.5">
              <label htmlFor="safety-margin-mb" className="block text-xs font-semibold text-slate-800 dark:text-slate-200">
                Margem mínima livre de segurança (MB)
              </label>
              <input
                id="safety-margin-mb"
                type="number"
                min={64}
                max={51200}
                step={64}
                value={safetyMarginMb}
                onChange={(e) => setSafetyMarginMb(Number(e.target.value) || 256)}
                className={`${UI_INPUT} font-mono text-xs`}
              />
            </div>
          </div>

          <label className="flex items-start gap-2.5 cursor-pointer select-none">
            <input
              type="checkbox"
              checked={autoPrune}
              onChange={(e) => setAutoPrune(e.target.checked)}
              className="mt-0.5 h-4 w-4 rounded border-slate-300 dark:border-slate-600 bg-white dark:bg-slate-800 text-teal-700 dark:text-amber-500"
            />
            <span className="text-xs text-slate-600 dark:text-slate-400 leading-relaxed">
              <strong className="text-slate-800 dark:text-slate-200">
                Liberar automaticamente segmentos WAV já gravados no lote progressivo.
              </strong>{' '}
              Recomendado para audiolivros de 10h, 50h ou 100h+ em servidores com espaço limitado. Cada segmento só é removido após gravação verificada e fsync no manifesto.
            </span>
          </label>

          {probeResult && probeResult.writable && (
            <StatusBanner
              variant="success"
              message={`Teste real aprovado: ${probeResult.path} (${formatBytes(probeResult.freeBytes)} livres).`}
            />
          )}
          {migrationResult && migrationResult.errors.length > 0 && (
            <StatusBanner
              variant="error"
              message={`Alguns arquivos tiveram erro na migração: ${migrationResult.errors.slice(0, 3).join('; ')}`}
            />
          )}
          {storageMessage && <StatusBanner variant="success" message={storageMessage} />}
          {storageError && <StatusBanner variant="error" message={storageError} />}

          <div className="flex flex-wrap items-center justify-end gap-2">
            <button
              type="button"
              onClick={handleMigrateJobs}
              disabled={migrateBusy || storageBusy || !externalPathInput.trim()}
              className={UI_BTN_SECONDARY}
            >
              {migrateBusy ? (
                <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" />
              ) : (
                <ArrowRightLeft className="w-4 h-4" aria-hidden="true" />
              )}
              <span>Migrar trabalhos existentes</span>
            </button>
            <button
              type="button"
              onClick={() => handleSaveStorage()}
              disabled={storageBusy}
              className={UI_BTN_PRIMARY}
            >
              {storageBusy ? (
                <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" />
              ) : (
                <Save className="w-4 h-4" aria-hidden="true" />
              )}
              <span>Salvar armazenamento</span>
            </button>
          </div>
        </div>
      </section>

      {/* Appearance Selector Card */}
      <section className={`${UI_CARD} p-6 sm:p-8 space-y-6`}>
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div className="flex items-center gap-3">
            <EponaCelticEmblem className="w-7 h-7 text-teal-800 dark:text-amber-400 shrink-0" />
            <div>
              <h2 className="text-lg font-semibold text-slate-900 dark:text-slate-100">
                Aparência da interface
              </h2>
              <p className="text-xs text-slate-500 dark:text-slate-400">
                Estado ativo neste momento:{' '}
                <strong className="text-slate-800 dark:text-amber-300">
                  {resolvedTheme === 'dark' ? 'Escuro (Obsidiana & Dourado)' : 'Claro (Editorial)'}
                </strong>
                {preference === 'system' ? ' · Seguindo preferência do sistema' : ''}
              </p>
            </div>
          </div>
        </div>

        <div
          role="radiogroup"
          aria-label="Escolha o tema da interface"
          className="grid grid-cols-1 md:grid-cols-3 gap-4"
        >
          {THEME_OPTIONS.map((option) => {
            const Icon = option.icon;
            const selected = preference === option.id;
            return (
              <button
                key={option.id}
                type="button"
                role="radio"
                aria-checked={selected}
                onClick={() => setPreference(option.id)}
                data-testid={`theme-option-${option.id}`}
                className={`text-left p-5 rounded-xl border transition-all flex flex-col justify-between gap-4 min-h-[140px] ${
                  selected
                    ? 'border-teal-700 dark:border-amber-400 bg-teal-50/50 dark:bg-[#191f2c] ring-1 ring-teal-700/30 dark:ring-amber-400/35'
                    : 'border-slate-200 dark:border-slate-800 bg-slate-50/60 dark:bg-[#0e1219] hover:border-slate-300 dark:hover:border-slate-700'
                }`}
              >
                <div className="flex items-center justify-between gap-2">
                  <div
                    className={`w-10 h-10 rounded-lg flex items-center justify-center ${
                      selected
                        ? 'bg-teal-700 text-white dark:bg-amber-500 dark:text-slate-950'
                        : 'bg-white dark:bg-[#161b26] text-slate-600 dark:text-slate-300 border border-slate-200 dark:border-slate-700'
                    }`}
                  >
                    <Icon className="w-5 h-5" aria-hidden="true" />
                  </div>
                  {selected && (
                    <CheckCircle2
                      className="w-5 h-5 text-teal-700 dark:text-amber-400 shrink-0"
                      aria-hidden="true"
                    />
                  )}
                </div>

                <div className="space-y-1">
                  <p className="font-semibold text-sm text-slate-900 dark:text-slate-100">
                    {option.title}
                  </p>
                  <p className="text-xs text-slate-600 dark:text-slate-400 leading-relaxed">
                    {option.subtitle}
                  </p>
                </div>
              </button>
            );
          })}
        </div>

        <CelticHairlineDivider />

        <div className="grid grid-cols-1 md:grid-cols-2 gap-6 text-xs text-slate-600 dark:text-slate-400">
          <div className="space-y-1">
            <p className="font-semibold text-slate-800 dark:text-slate-200">
              Identidade visual consistente em todos os modos
            </p>
            <p className="leading-relaxed">
              Os temas Claro, Escuro e Sistema mantêm contraste legível em todas as telas —
              biblioteca, fluxo de criação, fila de produção, finalização MP3, estúdios de vozes,
              vídeos e reprodutor contínuo.
            </p>
          </div>
          <div className="space-y-1">
            <p className="font-semibold text-slate-800 dark:text-slate-200">
              Troca rápida disponível em qualquer tela
            </p>
            <p className="leading-relaxed">
              Além desta página, você pode alternar rapidamente entre Claro, Escuro e Sistema pelo
              botão no canto superior direito da barra de navegação.
            </p>
          </div>
        </div>
      </section>
    </div>
  );
}

