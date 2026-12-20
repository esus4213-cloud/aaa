import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArchiveRestore,
  CheckCircle2,
  Cpu,
  Download,
  ExternalLink,
  FileAudio,
  FolderOpen,
  FolderSearch,
  HardDrive,
  Layers,
  Loader2,
  Play,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
  Trash2,
  Upload,
  Wrench,
} from 'lucide-react';
import { safeApiFetch } from '../lib/apiHelper';
import { getOrCreateDeviceId } from '../lib/deviceIdentity';
import { formatBytes, formatDateTime, formatDuration, formatNumber } from '../lib/format';
import {
  getFolderPickerEnvironment,
  getStandaloneAppUrl,
  loadRecoveryManifestsFromIndexedDb,
  sanitizeClientRelativePath,
  saveRecoveryManifestToIndexedDb,
  selectRecoveryFolder,
  storeRecoveryBatchInOpfs,
  type EmbeddedRecoveryManifest,
  type SelectedFolderEntry,
} from '../lib/folderPicker';
import type {
  BookRecord,
  DiagnosticIssueRecord,
  FragmentClassification,
  FragmentRecord,
  MemoryTelemetrySnapshot,
  RecoveredProjectRecord,
  RecoveryAssemblyResult,
  RecoveryAuditReport,
  RecoveryFolderOrganizationResult,
} from '../types';
import {
  PageHeader,
  StatusBanner,
  UI_BTN_PRIMARY,
  UI_BTN_SECONDARY,
  UI_CARD,
  UI_INPUT,
  UI_WELL,
} from './ui';

interface RecoveryViewProps {
  books: BookRecord[];
  onOpenJob?: (jobId: string) => void;
  onRefreshJobs?: () => Promise<void>;
}

const FRAGMENTS_PER_PAGE = 50;

const CLASSIFICATION_STYLES: Record<
  FragmentClassification,
  { label: string; className: string }
> = {
  completo: {
    label: 'Completo',
    className:
      'bg-emerald-50 text-emerald-800 border-emerald-200 dark:bg-emerald-950/50 dark:text-emerald-300 dark:border-emerald-800',
  },
  incompleto: {
    label: 'Incompleto',
    className:
      'bg-amber-50 text-amber-800 border-amber-200 dark:bg-amber-950/50 dark:text-amber-300 dark:border-amber-800',
  },
  ausente: {
    label: 'Ausente',
    className:
      'bg-rose-50 text-rose-800 border-rose-200 dark:bg-rose-950/50 dark:text-rose-300 dark:border-rose-800',
  },
  duplicado: {
    label: 'Duplicado',
    className:
      'bg-sky-50 text-sky-800 border-sky-200 dark:bg-sky-950/50 dark:text-sky-300 dark:border-sky-800',
  },
  corrompido: {
    label: 'Corrompido',
    className:
      'bg-red-50 text-red-800 border-red-200 dark:bg-red-950/50 dark:text-red-300 dark:border-red-800',
  },
  em_validacao: {
    label: 'Em validação',
    className:
      'bg-slate-100 text-slate-700 border-slate-200 dark:bg-slate-800 dark:text-slate-300 dark:border-slate-700',
  },
  recuperavel: {
    label: 'Recuperável',
    className:
      'bg-teal-50 text-teal-800 border-teal-200 dark:bg-teal-950/50 dark:text-teal-300 dark:border-teal-800',
  },
  aguardando_processamento: {
    label: 'Aguardando',
    className:
      'bg-indigo-50 text-indigo-800 border-indigo-200 dark:bg-indigo-950/50 dark:text-indigo-300 dark:border-indigo-800',
  },
};

function getProjectStatusLabel(status: RecoveredProjectRecord['status']): string {
  switch (status) {
    case 'assembled':
      return 'Montado e verificado';
    case 'waiting_assembly':
      return 'Aguardando FFmpeg';
    case 'continuing':
      return 'Continuação preparada';
    case 'organized':
      return 'Pasta organizada';
    case 'needs_review':
      return 'Requer seleção de projeto';
    case 'error':
      return 'Erro na montagem';
    default:
      return 'Analisado';
  }
}

export function RecoveryView({
  books,
  onOpenJob,
  onRefreshJobs,
}: RecoveryViewProps) {
  const [projects, setProjects] = useState<RecoveredProjectRecord[]>([]);
  const [activeProject, setActiveProject] = useState<RecoveredProjectRecord | null>(null);
  const [memory, setMemory] = useState<MemoryTelemetrySnapshot | null>(null);
  const [issues, setIssues] = useState<DiagnosticIssueRecord[]>([]);
  const [freeDiskBytes, setFreeDiskBytes] = useState<number>(0);

  const [sourceMode, setSourceMode] = useState<'path' | 'upload'>(() =>
    getFolderPickerEnvironment().inIframe ? 'upload' : 'path'
  );
  const [folderPath, setFolderPath] = useState('');
  const [customTitle, setCustomTitle] = useState('');
  const [selectedBookId, setSelectedBookId] = useState('');
  const [attemptWavRepair, setAttemptWavRepair] = useState(true);

  const [selectedEntries, setSelectedEntries] = useState<SelectedFolderEntry[]>([]);
  const [selectedFolderName, setSelectedFolderName] = useState<string | null>(null);
  const [selectedSourceMode, setSelectedSourceMode] = useState<'native_fsa' | 'fallback_input' | null>(null);
  const [uploadProgress, setUploadProgress] = useState<string | null>(null);
  const [serverAppUrl, setServerAppUrl] = useState<string | null>(null);
  const [embeddedManifests, setEmbeddedManifests] = useState<EmbeddedRecoveryManifest[]>([]);

  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<{
    tone: 'ok' | 'warn' | 'err';
    text: string;
  } | null>(null);

  const [fragmentFilter, setFragmentFilter] = useState<'all' | FragmentClassification>('all');
  const [fragmentPage, setFragmentPage] = useState(1);
  const [orgResult, setOrgResult] = useState<RecoveryFolderOrganizationResult | null>(null);
  const [assemblyResult, setAssemblyResult] = useState<RecoveryAssemblyResult | null>(null);

  const dirInputRef = useRef<HTMLInputElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const pickerPromiseActiveRef = useRef(false);

  const pickerEnv = useMemo(() => getFolderPickerEnvironment(), []);
  const inIframe = pickerEnv.inIframe;
  const supportsDirectPicker = pickerEnv.nativePickerAvailable;
  const standaloneUrl = useMemo(() => getStandaloneAppUrl(serverAppUrl), [serverAppUrl]);

  const refreshSystemState = useCallback(async (projectId?: string | null) => {
    const query = projectId ? `?projectId=${encodeURIComponent(projectId)}` : '';
    const [memRes, diagRes, listRes] = await Promise.all([
      safeApiFetch<MemoryTelemetrySnapshot>('/api/recovery/memory'),
      safeApiFetch<{
        memory: MemoryTelemetrySnapshot;
        freeDiskBytes: number;
        issues: DiagnosticIssueRecord[];
      }>(`/api/recovery/diagnostics${query}`),
      safeApiFetch<{ projects: RecoveredProjectRecord[] }>('/api/recovery/projects'),
    ]);

    if (memRes.ok && memRes.data) setMemory(memRes.data);
    if (diagRes.ok && diagRes.data) {
      setMemory(diagRes.data.memory);
      setFreeDiskBytes(diagRes.data.freeDiskBytes || 0);
      setIssues(diagRes.data.issues || []);
    }
    if (listRes.ok && listRes.data) {
      const list = listRes.data.projects || [];
      setProjects(list);
      setActiveProject((prev) => {
        if (!prev) return list[0] ?? null;
        return list.find((p) => p.id === prev.id) ?? list[0] ?? null;
      });
    }
  }, []);

  useEffect(() => {
    void refreshSystemState();
    void (async () => {
      const runtimeRes = await safeApiFetch<{ appUrl?: string | null }>('/api/recovery/runtime-info');
      if (runtimeRes.ok && runtimeRes.data?.appUrl) {
        setServerAppUrl(runtimeRes.data.appUrl);
      }
      const saved = await loadRecoveryManifestsFromIndexedDb();
      setEmbeddedManifests(saved);
    })();
  }, [refreshSystemState]);

  useEffect(() => {
    if (activeProject?.linkedBookId) {
      setSelectedBookId(activeProject.linkedBookId);
    }
  }, [activeProject?.id, activeProject?.linkedBookId]);

  const handleAnalyzePath = async () => {
    if (!folderPath.trim()) {
      setFeedback({
        tone: 'warn',
        text: 'Informe o caminho absoluto da pasta que contém os fragmentos de áudio.',
      });
      return;
    }
    setBusyAction('scan');
    setFeedback(null);
    setOrgResult(null);
    setAssemblyResult(null);
    try {
      const res = await safeApiFetch<{
        audit: RecoveryAuditReport;
        project?: RecoveredProjectRecord;
      }>('/api/recovery/scan-folder', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          folderPath: folderPath.trim(),
          title: customTitle.trim() || undefined,
        }),
      });
      if (!res.ok || !res.data?.project) {
        setFeedback({
          tone: 'err',
          text: res.errorText || 'Não foi possível analisar a pasta informada.',
        });
        return;
      }
      setActiveProject(res.data.project);
      setFragmentFilter('all');
      setFragmentPage(1);
      setFeedback({
        tone: res.data.audit.ambiguousMultipleProjects ? 'warn' : 'ok',
        text: `Análise concluída: ${res.data.audit.validCount} válido(s), ${res.data.audit.missingCount} ausente(s), ${res.data.audit.duplicateCount} duplicado(s) e ${res.data.audit.corruptCount + res.data.audit.incompleteCount} danificado(s).`,
      });
      await refreshSystemState(res.data.project.id);
    } finally {
      setBusyAction(null);
    }
  };

  const handleSelectUniversalFolder = () => {
    // CRITICAL: Keep this handler synchronous (no preceding await) so user click
    // activation is preserved for fallback <input webkitdirectory /> inside iframes.
    pickerPromiseActiveRef.current = true;
    let fallbackNotice: string | null = null;

    void selectRecoveryFolder({
      id: 'voz-de-epona-recovery',
      inputElement: dirInputRef.current,
      onFallbackUsed: (reason) => {
        fallbackNotice = reason;
      },
    })
      .then((result) => {
        if (!result) return;
        if (result.entries.length === 0) {
          setFeedback({
            tone: 'warn',
            text: 'Nenhum arquivo encontrado na pasta selecionada.',
          });
          return;
        }
        setSelectedEntries(result.entries);
        setSelectedFolderName(result.folderName);
        setSelectedSourceMode(result.mode);
        if (!customTitle.trim() && result.folderName && result.folderName !== 'Arquivos importados') {
          setCustomTitle(result.folderName);
        }
        setSourceMode('upload');
        const modeLabel =
          result.mode === 'native_fsa'
            ? 'acesso direto à pasta'
            : 'seletor compatível de pasta';
        setFeedback({
          tone: 'ok',
          text: `${result.entries.length} arquivo(s) selecionados de "${result.folderName}" (${modeLabel}, estrutura de subpastas preservada). Clique em "ANALISAR E RECUPERAR".${
            fallbackNotice ? ` ${fallbackNotice}` : ''
          }`,
        });
      })
      .catch((err) => {
        const msg = (err as Error)?.message || '';
        if (!/abort|cancel/i.test(msg)) {
          setFeedback({
            tone: 'warn',
            text: msg || 'Não foi possível ler a pasta selecionada no navegador.',
          });
        }
      })
      .finally(() => {
        pickerPromiseActiveRef.current = false;
      });
  };

  const handleUploadAndAnalyze = async () => {
    if (selectedEntries.length === 0) {
      setFeedback({
        tone: 'warn',
        text: 'Selecione uma pasta ou arquivos de áudio antes de analisar.',
      });
      return;
    }

    setBusyAction('upload');
    setFeedback(null);
    setOrgResult(null);
    setAssemblyResult(null);
    const batchSize = 40;
    const totalBatches = Math.ceil(selectedEntries.length / batchSize);
    let projectId = `rec_up_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;

    try {
      let lastProject: RecoveredProjectRecord | null = null;
      let lastAudit: RecoveryAuditReport | null = null;

      for (let b = 0; b < totalBatches; b++) {
        const chunk = selectedEntries.slice(b * batchSize, (b + 1) * batchSize);
        const isLast = b === totalBatches - 1;
        setUploadProgress(
          `Enviando lote ${b + 1} de ${totalBatches} (${Math.min((b + 1) * batchSize, selectedEntries.length)}/${selectedEntries.length} arquivos)...`
        );

        const fd = new FormData();
        // Append metadata fields BEFORE files so multer parses relativePaths before saving files
        fd.append('projectId', projectId);
        fd.append('finalize', isLast ? 'true' : 'false');
        if (customTitle.trim()) fd.append('title', customTitle.trim());
        fd.append('relativePaths', JSON.stringify(chunk.map((e) => e.relativePath)));
        for (const entry of chunk) {
          fd.append('files', entry.file, entry.file.name);
        }

        const resp = await fetch('/api/recovery/upload-fragments', {
          method: 'POST',
          headers: { 'X-Epona-Device-Id': getOrCreateDeviceId() },
          body: fd,
        });
        const data = (await resp.json().catch(() => ({}))) as {
          error?: string;
          projectId?: string;
          project?: RecoveredProjectRecord;
          audit?: RecoveryAuditReport;
        };
        if (!resp.ok) {
          setFeedback({
            tone: 'err',
            text: data.error || `Falha no envio do lote ${b + 1}.`,
          });
          return;
        }
        if (data.projectId) projectId = data.projectId;
        if (data.project) lastProject = data.project;
        if (data.audit) lastAudit = data.audit;
      }

      if (lastProject && lastAudit) {
        let localNote = '';
        let opfsStoredCount = 0;

        if (inIframe || !supportsDirectPicker) {
          setUploadProgress('Salvando manifesto no IndexedDB e cópia local no OPFS...');
          const opfsRes = await storeRecoveryBatchInOpfs(lastProject.id, selectedEntries);
          opfsStoredCount = opfsRes.storedCount;
          if (opfsRes.supported && opfsRes.storedCount > 0) {
            localNote = ` Cópia local em OPFS: ${opfsRes.storedCount}/${selectedEntries.length} arq.`;
          }
        }

        const totalBytes = selectedEntries.reduce((sum, e) => sum + e.file.size, 0);
        const manifestSaved = await saveRecoveryManifestToIndexedDb({
          projectId: lastProject.id,
          title: lastProject.title,
          folderName: selectedFolderName || lastProject.title,
          savedAt: new Date().toISOString(),
          fileCount: selectedEntries.length,
          totalBytes,
          opfsStoredCount,
          relativePathsSample: selectedEntries.slice(0, 20).map((e) => e.relativePath),
          hasProjectJson: lastAudit.manifestFound,
          hasCheckpoints: selectedEntries.some((e) => /checkpoint/i.test(e.relativePath)),
          sourceMode: selectedSourceMode || 'fallback_input',
        });
        if (manifestSaved) {
          localNote += ' Manifesto salvo no IndexedDB deste navegador.';
          setEmbeddedManifests(await loadRecoveryManifestsFromIndexedDb());
        }

        setActiveProject(lastProject);
        setFragmentFilter('all');
        setFragmentPage(1);
        setFeedback({
          tone: 'ok',
          text: `Recuperação analisada: ${lastAudit.validCount} válido(s), ${lastAudit.missingCount} ausente(s), ${lastAudit.duplicateCount} duplicado(s) e ${lastAudit.corruptCount + lastAudit.incompleteCount} danificado(s).${localNote}`,
        });
        await refreshSystemState(lastProject.id);
      }
    } catch {
      setFeedback({
        tone: 'err',
        text: 'Erro de comunicação ao enviar os fragmentos para análise.',
      });
    } finally {
      setUploadProgress(null);
      setBusyAction(null);
    }
  };

  const handleSelectGroup = async (groupKey: string) => {
    if (!activeProject) return;
    setBusyAction('rescan');
    setFeedback(null);
    try {
      const res = await safeApiFetch<{
        project: RecoveredProjectRecord;
        audit: RecoveryAuditReport;
      }>(`/api/recovery/projects/${activeProject.id}/rescan`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ selectedGroupKey: groupKey }),
      });
      if (!res.ok || !res.data?.project) {
        setFeedback({
          tone: 'err',
          text: res.errorText || 'Falha ao separar o grupo de projeto selecionado.',
        });
        return;
      }
      setActiveProject(res.data.project);
      setFragmentPage(1);
      setFeedback({
        tone: 'ok',
        text: `Projeto separado com sucesso (${res.data.audit.foundCount} fragmento(s)).`,
      });
      await refreshSystemState(res.data.project.id);
    } finally {
      setBusyAction(null);
    }
  };

  const handleAttachBook = async (bookId: string) => {
    setSelectedBookId(bookId);
    if (!activeProject || !bookId) return;
    const res = await safeApiFetch<{ project: RecoveredProjectRecord }>(
      `/api/recovery/projects/${activeProject.id}/attach-document`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ bookId }),
      }
    );
    if (res.ok && res.data?.project) {
      setActiveProject(res.data.project);
      setFeedback({
        tone: 'ok',
        text: 'Documento original vinculado. Agora você pode continuar narrando apenas os trechos ausentes.',
      });
    } else {
      setFeedback({
        tone: 'err',
        text: res.errorText || 'Não foi possível vincular o documento.',
      });
    }
  };

  const handleOrganize = async () => {
    if (!activeProject) return;
    setBusyAction('organize');
    setFeedback(null);
    try {
      const res = await safeApiFetch<{
        result: RecoveryFolderOrganizationResult;
        project: RecoveredProjectRecord;
      }>(`/api/recovery/projects/${activeProject.id}/organize`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ preferCopy: true, attemptWavRepair }),
      });
      if (!res.ok || !res.data) {
        setFeedback({
          tone: 'err',
          text: res.errorText || 'Não foi possível organizar a pasta do projeto.',
        });
        return;
      }
      setOrgResult(res.data.result);
      setActiveProject(res.data.project);
      setFeedback({ tone: 'ok', text: res.data.result.note });
      await refreshSystemState(res.data.project.id);
    } finally {
      setBusyAction(null);
    }
  };

  const handleContinueProduction = async () => {
    if (!activeProject) return;
    if (!selectedBookId && !activeProject.linkedBookId) {
      setFeedback({
        tone: 'warn',
        text: 'Selecione o documento original na biblioteca antes de continuar a produção dos trechos ausentes.',
      });
      return;
    }
    setBusyAction('continue');
    setFeedback(null);
    try {
      const res = await safeApiFetch<{
        job: { id: string; status: string };
        project: RecoveredProjectRecord;
        mappedValidCount: number;
        pendingGapCount: number;
      }>(`/api/recovery/projects/${activeProject.id}/continue`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          bookId: selectedBookId || activeProject.linkedBookId,
          startWorker: true,
        }),
      });
      if (!res.ok || !res.data) {
        setFeedback({
          tone: 'err',
          text: res.errorText || 'Não foi possível preparar a continuação da produção.',
        });
        return;
      }
      setActiveProject(res.data.project);
      if (onRefreshJobs) await onRefreshJobs();
      setFeedback({
        tone: 'ok',
        text:
          res.data.pendingGapCount === 0
            ? `Todos os ${res.data.mappedValidCount} fragmentos válidos foram preservados no trabalho criado.`
            : `${res.data.mappedValidCount} fragmento(s) válido(s) preservados sem re-narração; ${res.data.pendingGapCount} lacuna(s) enfileiradas para preenchimento.`,
      });
      await refreshSystemState(res.data.project.id);
      if (onOpenJob) {
        onOpenJob(res.data.job.id);
      }
    } finally {
      setBusyAction(null);
    }
  };

  const handleAssembleAvailable = async (targetFormat: 'mp3' | 'wav' = 'mp3') => {
    if (!activeProject) return;
    setBusyAction('assemble');
    setFeedback(null);
    try {
      const res = await safeApiFetch<{
        result: RecoveryAssemblyResult;
        project: RecoveredProjectRecord;
      }>(`/api/recovery/projects/${activeProject.id}/assemble`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ targetFormat }),
      });
      if (!res.ok || !res.data) {
        setFeedback({
          tone: 'err',
          text: res.errorText || 'Não foi possível montar o audiolivro.',
        });
        return;
      }
      setAssemblyResult(res.data.result);
      setActiveProject(res.data.project);
      setFeedback({
        tone:
          res.data.result.status === 'assembled'
            ? 'ok'
            : res.data.result.status === 'waiting_assembly'
              ? 'warn'
              : 'err',
        text: res.data.result.message,
      });
      await refreshSystemState(res.data.project.id);
    } finally {
      setBusyAction(null);
    }
  };

  const handleDeleteRecord = async (projectId: string) => {
    const res = await safeApiFetch(`/api/recovery/projects/${projectId}`, {
      method: 'DELETE',
    });
    if (res.ok) {
      if (activeProject?.id === projectId) {
        setActiveProject(null);
      }
      setFeedback({
        tone: 'ok',
        text: 'Registro removido do catálogo. Os arquivos originais na sua pasta permanecem intactos.',
      });
      await refreshSystemState();
    }
  };

  const filteredFragments: FragmentRecord[] = useMemo(() => {
    const list = activeProject?.audit.fragments ?? [];
    if (fragmentFilter === 'all') return list;
    return list.filter((f) => f.status === fragmentFilter);
  }, [activeProject, fragmentFilter]);

  const totalPages = Math.max(1, Math.ceil(filteredFragments.length / FRAGMENTS_PER_PAGE));
  const pagedFragments = useMemo(() => {
    const safePage = Math.min(fragmentPage, totalPages);
    const start = (safePage - 1) * FRAGMENTS_PER_PAGE;
    return filteredFragments.slice(start, start + FRAGMENTS_PER_PAGE);
  }, [filteredFragments, fragmentPage, totalPages]);

  const audit = activeProject?.audit ?? null;

  return (
    <div className="space-y-6">
      <PageHeader
        title="RECUPERAR MEU AUDIOLIVRO"
        description="Encontre, audite, organize e reconstrua produções a partir de fragmentos de áudio existentes — mesmo sem manifesto ou de versões anteriores. Nenhum arquivo original é apagado."
        actions={
          <button
            type="button"
            onClick={() => void refreshSystemState(activeProject?.id)}
            className={UI_BTN_SECONDARY}
          >
            <RefreshCw className="w-4 h-4" aria-hidden="true" />
            <span>Atualizar</span>
          </button>
        }
      />

      {/* Live Memory & Environment Telemetry Strip */}
      {memory && (
        <section
          aria-label="Monitoramento de memória RAM e armazenamento"
          className={`${UI_CARD} p-4 grid grid-cols-2 lg:grid-cols-5 gap-3`}
        >
          <div className="flex items-start gap-2.5">
            <Cpu className="w-4 h-4 text-teal-700 dark:text-amber-400 mt-0.5 shrink-0" aria-hidden="true" />
            <div className="min-w-0">
              <p className="text-[11px] font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400">
                RAM livre / total
              </p>
              <p className="text-sm font-bold text-slate-900 dark:text-slate-100 tabular-nums">
                {formatBytes(memory.freeRamBytes)} / {formatBytes(memory.totalRamBytes)}
              </p>
              <p className="text-[11px] text-slate-500 dark:text-slate-400">
                Uso: {memory.usedRamPercent}% ({memory.pressure})
              </p>
            </div>
          </div>

          <div className="flex items-start gap-2.5">
            <Layers className="w-4 h-4 text-teal-700 dark:text-amber-400 mt-0.5 shrink-0" aria-hidden="true" />
            <div className="min-w-0">
              <p className="text-[11px] font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400">
                Processo (RSS / Heap)
              </p>
              <p className="text-sm font-bold text-slate-900 dark:text-slate-100 tabular-nums">
                {formatBytes(memory.processRssBytes)}
              </p>
              <p className="text-[11px] text-slate-500 dark:text-slate-400 tabular-nums">
                Heap: {formatBytes(memory.processHeapUsedBytes)} • Ext: {formatBytes(memory.processExternalBytes)}
              </p>
            </div>
          </div>

          <div className="flex items-start gap-2.5">
            <HardDrive className="w-4 h-4 text-teal-700 dark:text-amber-400 mt-0.5 shrink-0" aria-hidden="true" />
            <div className="min-w-0">
              <p className="text-[11px] font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400">
                Disco disponível
              </p>
              <p className="text-sm font-bold text-slate-900 dark:text-slate-100 tabular-nums">
                {freeDiskBytes > 0 ? formatBytes(freeDiskBytes) : '—'}
              </p>
              <p className="text-[11px] text-slate-500 dark:text-slate-400">
                Lote adaptativo: {memory.recommendedBatchSize} seg.
              </p>
            </div>
          </div>

          <div className="flex items-start gap-2.5">
            <ShieldCheck className="w-4 h-4 text-teal-700 dark:text-amber-400 mt-0.5 shrink-0" aria-hidden="true" />
            <div className="min-w-0">
              <p className="text-[11px] font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400">
                Processos FFmpeg
              </p>
              <p className="text-sm font-bold text-slate-900 dark:text-slate-100 tabular-nums">
                {memory.activeFfmpegChildren} ativo(s)
              </p>
              <p className="text-[11px] text-slate-500 dark:text-slate-400">
                Concorrência máx: {memory.recommendedConcurrency}
              </p>
            </div>
          </div>

          <div className="col-span-2 lg:col-span-1 flex items-start gap-2.5">
            <Wrench className="w-4 h-4 text-teal-700 dark:text-amber-400 mt-0.5 shrink-0" aria-hidden="true" />
            <div className="min-w-0">
              <p className="text-[11px] font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400">
                Alertas ativos
              </p>
              <p className="text-sm font-bold text-slate-900 dark:text-slate-100 tabular-nums">
                {issues.length} diagnóstico(s)
              </p>
              <p className="text-[11px] text-slate-500 dark:text-slate-400">
                {memory.lowRamMode ? 'Modo econômico ativo' : 'Fluxo normal em streaming'}
              </p>
            </div>
          </div>
        </section>
      )}

      {feedback && (
        <StatusBanner
          variant={feedback.tone === 'ok' ? 'success' : feedback.tone === 'warn' ? 'warning' : 'error'}
          message={feedback.text}
        />
      )}

      {/* Main Selection Panel */}
      <section className={`${UI_CARD} p-5 space-y-5`}>
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="inline-flex rounded-lg border border-slate-200 dark:border-slate-700 p-1 bg-slate-50 dark:bg-[#0e1219]">
            <button
              type="button"
              onClick={() => setSourceMode('path')}
              className={`px-3.5 py-2 rounded-md text-xs font-semibold transition-colors ${
                sourceMode === 'path'
                  ? 'bg-teal-700 text-white dark:bg-amber-500 dark:text-slate-950'
                  : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100'
              }`}
            >
              Pasta local / servidor
            </button>
            <button
              type="button"
              onClick={() => setSourceMode('upload')}
              className={`px-3.5 py-2 rounded-md text-xs font-semibold transition-colors ${
                sourceMode === 'upload'
                  ? 'bg-teal-700 text-white dark:bg-amber-500 dark:text-slate-950'
                  : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100'
              }`}
            >
              Importar pasta ou arquivos
            </button>
          </div>

          <span className="text-xs text-slate-500 dark:text-slate-400">
            Aceita WAV, MP3, M4A, AAC, OGG, FLAC e nomes antigos sem renomear
          </span>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          {sourceMode === 'path' ? (
            <div className="space-y-1.5">
              <label
                htmlFor="recovery-folder-path"
                className="block text-xs font-semibold text-slate-700 dark:text-slate-200"
              >
                Caminho da pasta de fragmentos
              </label>
              <input
                id="recovery-folder-path"
                type="text"
                value={folderPath}
                onChange={(e) => setFolderPath(e.target.value)}
                placeholder="Ex.: D:\VozDeEpona\Projeto_001 ou /home/usuario/fragmentos"
                className={UI_INPUT}
              />
              <p className="text-[11px] text-slate-500 dark:text-slate-400">
                Verifica subpastas recursivamente e ignora arquivos temporários ou desconhecidos.
              </p>
            </div>
          ) : (
            <div className="space-y-2.5">
              <p className="text-xs font-semibold text-slate-700 dark:text-slate-200">
                Selecione uma pasta ou lote de arquivos de áudio
              </p>
              <div className="flex flex-wrap gap-2">
                <button
                  type="button"
                  data-testid="recovery-select-folder-btn"
                  onClick={handleSelectUniversalFolder}
                  className={UI_BTN_SECONDARY}
                >
                  <FolderSearch className="w-4 h-4 shrink-0" aria-hidden="true" />
                  <span>Selecionar pasta</span>
                </button>

                <button
                  type="button"
                  data-testid="recovery-select-files-btn"
                  onClick={() => fileInputRef.current?.click()}
                  className={UI_BTN_SECONDARY}
                >
                  <Upload className="w-4 h-4 shrink-0" aria-hidden="true" />
                  <span>Selecionar arquivos</span>
                </button>
              </div>

              {inIframe && (
                <div
                  data-testid="recovery-iframe-notice"
                  className="p-3 rounded-lg bg-amber-50 dark:bg-amber-950/30 border border-amber-200 dark:border-amber-800/60 text-[11px] text-amber-900 dark:text-amber-200 space-y-2"
                >
                  <p className="leading-relaxed">
                    Modo incorporado (iframe): o navegador não permite acesso direto a pastas com gravação aqui. Ao clicar em <strong>Selecionar pasta</strong>, o seletor compatível será aberto automaticamente preservando subpastas via OPFS/IndexedDB e download.
                  </p>
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <a
                      href={standaloneUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      data-testid="open-standalone-tab-link"
                      className="inline-flex items-center gap-1.5 font-semibold underline max-w-full break-words"
                    >
                      <span>ABRIR VOZ DE EPONA EM NOVA ABA</span>
                      <ExternalLink className="w-3 h-3 shrink-0" aria-hidden="true" />
                    </a>
                    <span className="text-[10px] opacity-85">
                      Dados locais (OPFS/IndexedDB) não são compartilhados automaticamente entre domínios diferentes.
                    </span>
                  </div>
                </div>
              )}

              <input
                ref={dirInputRef}
                type="file"
                multiple
                webkitdirectory=""
                data-testid="recovery-dir-input"
                className="sr-only"
                onChange={(e) => {
                  if (pickerPromiseActiveRef.current) return;
                  const files = Array.from(e.target.files ?? []);
                  if (files.length > 0) {
                    const entries: SelectedFolderEntry[] = files.map((file) => {
                      const rawRel =
                        (file as File & { webkitRelativePath?: string }).webkitRelativePath ||
                        file.name;
                      return {
                        file,
                        relativePath: sanitizeClientRelativePath(rawRel, file.name),
                      };
                    });
                    const firstRel = entries[0]?.relativePath || '';
                    const folderName = firstRel.includes('/')
                      ? firstRel.split('/')[0]
                      : 'Pasta importada';
                    setSelectedEntries(entries);
                    setSelectedFolderName(folderName);
                    setSelectedSourceMode('fallback_input');
                    if (!customTitle.trim() && folderName !== 'Pasta importada') {
                      setCustomTitle(folderName);
                    }
                    setFeedback({
                      tone: 'ok',
                      text: `${entries.length} arquivo(s) carregados de "${folderName}" (estrutura de subpastas preservada). Clique em "ANALISAR E RECUPERAR".`,
                    });
                  }
                }}
              />
              <input
                ref={fileInputRef}
                type="file"
                multiple
                accept="audio/*,.wav,.mp3,.m4a,.aac,.ogg,.flac,.json,.log,.txt"
                data-testid="recovery-files-input"
                className="sr-only"
                onChange={(e) => {
                  const files = Array.from(e.target.files ?? []);
                  if (files.length > 0) {
                    const entries: SelectedFolderEntry[] = files.map((file) => ({
                      file,
                      relativePath: sanitizeClientRelativePath(file.name, file.name),
                    }));
                    setSelectedEntries(entries);
                    setSelectedFolderName('Arquivos selecionados');
                    setSelectedSourceMode('fallback_input');
                    setFeedback({
                      tone: 'ok',
                      text: `${entries.length} arquivo(s) selecionado(s). Clique em "ANALISAR E RECUPERAR".`,
                    });
                  }
                }}
              />

              {selectedEntries.length > 0 && (
                <p className="text-xs font-medium text-teal-800 dark:text-amber-300">
                  {selectedEntries.length} arquivo(s) prontos para análise em lote
                  {selectedFolderName ? ` (${selectedFolderName})` : ''}
                  {selectedSourceMode === 'native_fsa'
                    ? ' — acesso direto.'
                    : ' — seletor compatível.'}
                </p>
              )}
              {uploadProgress && (
                <p className="text-xs text-slate-600 dark:text-slate-300">{uploadProgress}</p>
              )}
              {embeddedManifests.length > 0 && (
                <p className="text-[11px] text-slate-500 dark:text-slate-400">
                  {embeddedManifests.length} manifesto(s) de recuperação salvo(s) no IndexedDB deste navegador.
                </p>
              )}
            </div>
          )}

          <div className="space-y-3">
            <div className="space-y-1.5">
              <label
                htmlFor="recovery-project-title"
                className="block text-xs font-semibold text-slate-700 dark:text-slate-200"
              >
                Nome do projeto (opcional)
              </label>
              <input
                id="recovery-project-title"
                type="text"
                value={customTitle}
                onChange={(e) => setCustomTitle(e.target.value)}
                placeholder="Ex.: O Chamado de Cthulhu (recuperado)"
                className={UI_INPUT}
              />
            </div>

            <div className="space-y-1.5">
              <label
                htmlFor="recovery-original-book"
                className="block text-xs font-semibold text-slate-700 dark:text-slate-200"
              >
                Documento original na biblioteca (opcional)
              </label>
              <select
                id="recovery-original-book"
                value={selectedBookId}
                onChange={(e) => void handleAttachBook(e.target.value)}
                className={UI_INPUT}
              >
                <option value="">Sem documento vinculado (apenas recuperar áudio)</option>
                {books.map((b) => (
                  <option key={b.id} value={b.id}>
                    {b.title} {b.author ? `— ${b.author}` : ''}
                  </option>
                ))}
              </select>
            </div>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-3 pt-1">
          <button
            type="button"
            disabled={busyAction !== null}
            onClick={() =>
              void (sourceMode === 'path' ? handleAnalyzePath() : handleUploadAndAnalyze())
            }
            className={UI_BTN_PRIMARY}
          >
            {busyAction === 'scan' || busyAction === 'upload' ? (
              <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" />
            ) : (
              <ArchiveRestore className="w-4 h-4" aria-hidden="true" />
            )}
            <span>ANALISAR E RECUPERAR</span>
          </button>

          <label className="inline-flex items-center gap-2 text-xs text-slate-600 dark:text-slate-300 cursor-pointer">
            <input
              type="checkbox"
              checked={attemptWavRepair}
              onChange={(e) => setAttemptWavRepair(e.target.checked)}
              className="rounded border-slate-300 text-teal-700 focus:ring-teal-600"
            />
            <span>Ao organizar, tentar criar cópia reparada de WAV com cabeçalho danificado</span>
          </label>
        </div>
      </section>

      {/* Active Project Audit & Actions */}
      {activeProject && audit && (
        <section className={`${UI_CARD} p-5 space-y-5`}>
          <div className="flex flex-wrap items-start justify-between gap-3 border-b border-slate-100 dark:border-slate-800 pb-4">
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-2">
                <h2 className="font-editorial text-xl font-bold text-slate-900 dark:text-slate-50 truncate">
                  {activeProject.title}
                </h2>
                <span className="px-2.5 py-0.5 text-[11px] font-semibold rounded-md border bg-teal-50 text-teal-800 border-teal-200 dark:bg-amber-500/15 dark:text-amber-200 dark:border-amber-500/30">
                  {getProjectStatusLabel(activeProject.status)}
                </span>
                {audit.manifestFound && (
                  <span className="px-2 py-0.5 text-[11px] font-medium rounded-md border border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300">
                    Manifesto projeto.json encontrado
                  </span>
                )}
              </div>
              <p className="text-xs text-slate-500 dark:text-slate-400 mt-1 break-all">
                Origem: {audit.scannedRoot}
              </p>
            </div>

            <div className="text-xs text-slate-500 dark:text-slate-400 shrink-0">
              Analisado em {formatDateTime(audit.scannedAt)}
            </div>
          </div>

          {/* Ambiguity / Multiple Projects Selection */}
          {audit.ambiguousMultipleProjects && audit.detectedGroups.length > 1 && (
            <div className="p-4 rounded-xl bg-amber-50 dark:bg-amber-950/30 border border-amber-200 dark:border-amber-800/60 space-y-2.5">
              <p className="text-xs font-semibold text-amber-900 dark:text-amber-200 flex items-center gap-2">
                <AlertTriangle className="w-4 h-4 shrink-0" aria-hidden="true" />
                Foram detectados vários projetos na mesma pasta. Escolha qual deseja recuperar:
              </p>
              <div className="flex flex-wrap gap-2">
                {audit.detectedGroups.map((g) => (
                  <button
                    key={g.groupKey}
                    type="button"
                    disabled={busyAction !== null}
                    onClick={() => void handleSelectGroup(g.groupKey)}
                    className={UI_BTN_SECONDARY}
                  >
                    <span>
                      {g.label} ({g.fragmentCount} arq.
                      {g.minNumber !== null && g.maxNumber !== null
                        ? `, #${g.minNumber}–#${g.maxNumber}`
                        : ''}
                      )
                    </span>
                  </button>
                ))}
              </div>
            </div>
          )}

          {/* KPI Audit Counters */}
          <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-3">
            {[
              { label: 'Encontrados', value: formatNumber(audit.foundCount), tone: 'text-slate-900 dark:text-slate-100' },
              { label: 'Válidos', value: formatNumber(audit.validCount), tone: 'text-emerald-700 dark:text-emerald-400' },
              { label: 'Ausentes', value: formatNumber(audit.missingCount), tone: audit.missingCount > 0 ? 'text-rose-700 dark:text-rose-400' : 'text-slate-900 dark:text-slate-100' },
              { label: 'Duplicados', value: formatNumber(audit.duplicateCount), tone: audit.duplicateCount > 0 ? 'text-sky-700 dark:text-sky-400' : 'text-slate-900 dark:text-slate-100' },
              { label: 'Corrompidos/Incomp.', value: formatNumber(audit.corruptCount + audit.incompleteCount), tone: audit.corruptCount + audit.incompleteCount > 0 ? 'text-red-700 dark:text-red-400' : 'text-slate-900 dark:text-slate-100' },
              { label: 'Duração válida', value: audit.totalValidDurationSec > 0 ? formatDuration(audit.totalValidDurationSec) : '—', tone: 'text-slate-900 dark:text-slate-100' },
            ].map((item) => (
              <div key={item.label} className={`${UI_WELL} p-3`}>
                <p className="text-[11px] text-slate-500 dark:text-slate-400 font-medium">
                  {item.label}
                </p>
                <p className={`text-lg font-bold tabular-nums mt-0.5 ${item.tone}`}>
                  {item.value}
                </p>
              </div>
            ))}
          </div>

          {/* Recommended Action + Buttons */}
          <div className={`${UI_WELL} p-4 flex flex-col lg:flex-row lg:items-center justify-between gap-4`}>
            <div className="space-y-1">
              <p className="text-xs font-semibold text-slate-900 dark:text-slate-100">
                {audit.recommendedActionMessage}
              </p>
              <p className="text-[11px] text-slate-500 dark:text-slate-400">
                Formatos: {Object.entries(audit.formatsDetected).map(([k, v]) => `${k.toUpperCase()} (${v})`).join(', ') || 'nenhum'}
                {' • '}Espaço válido: {formatBytes(audit.totalValidBytes)}
                {' • '}FFmpeg: {audit.ffmpegAvailable ? `disponível${audit.ffmpegVersion ? ` (${audit.ffmpegVersion})` : ''}` : 'indisponível'}
              </p>
            </div>

            <div className="flex flex-wrap gap-2 shrink-0 min-w-0 max-w-full">
              <button
                type="button"
                disabled={busyAction !== null || !audit.canAssembleAvailable}
                onClick={() => void handleAssembleAvailable('mp3')}
                className={`${UI_BTN_PRIMARY} !whitespace-normal text-left sm:text-center max-w-full`}
              >
                {busyAction === 'assemble' ? (
                  <Loader2 className="w-4 h-4 animate-spin shrink-0" aria-hidden="true" />
                ) : (
                  <Play className="w-4 h-4 shrink-0" aria-hidden="true" />
                )}
                <span className="min-w-0">MONTAR AUDIOLIVRO COM OS FRAGMENTOS DISPONÍVEIS</span>
              </button>

              <button
                type="button"
                disabled={busyAction !== null}
                onClick={() => void handleContinueProduction()}
                className={`${UI_BTN_SECONDARY} max-w-full`}
              >
                {busyAction === 'continue' ? (
                  <Loader2 className="w-4 h-4 animate-spin shrink-0" aria-hidden="true" />
                ) : (
                  <RefreshCw className="w-4 h-4 shrink-0" aria-hidden="true" />
                )}
                <span>CONTINUAR PRODUÇÃO</span>
              </button>

              <button
                type="button"
                disabled={busyAction !== null}
                onClick={() => void handleOrganize()}
                className={`${UI_BTN_SECONDARY} max-w-full`}
              >
                {busyAction === 'organize' ? (
                  <Loader2 className="w-4 h-4 animate-spin shrink-0" aria-hidden="true" />
                ) : (
                  <FolderOpen className="w-4 h-4 shrink-0" aria-hidden="true" />
                )}
                <span>Organizar pasta</span>
              </button>

              {activeProject.assembledOutputPath && (
                <a
                  href={`/api/recovery/projects/${activeProject.id}/download?deviceId=${encodeURIComponent(getOrCreateDeviceId())}`}
                  className={`${UI_BTN_SECONDARY} max-w-full`}
                >
                  <Download className="w-4 h-4 shrink-0" aria-hidden="true" />
                  <span>Baixar audiolivro</span>
                </a>
              )}
            </div>
          </div>

          {orgResult && (
            <StatusBanner
              variant="success"
              message={`${orgResult.note} Manifesto: ${orgResult.manifestPath}${
                orgResult.repairedCount > 0 ? ` • ${orgResult.repairedCount} cópia(s) WAV reparada(s).` : ''
              }`}
            />
          )}

          {assemblyResult && assemblyResult.status === 'assembled' && (
            <StatusBanner
              variant="success"
              message={`${assemblyResult.message}${
                assemblyResult.usedStreamCopy
                  ? ' (Concatenação direta sem perda.)'
                  : ' (Normalização progressiva aplicada para uniformizar formatos.)'
              }`}
            />
          )}

          {/* Contiguous Range Summary */}
          {audit.ranges.length > 0 && (
            <div className="space-y-2">
              <h3 className="text-xs font-bold uppercase tracking-wider text-slate-600 dark:text-slate-300">
                Mapa de sequência dos fragmentos
              </h3>
              <div className="flex flex-wrap gap-2">
                {audit.ranges.slice(0, 40).map((r, idx) => {
                  const style = CLASSIFICATION_STYLES[r.status];
                  return (
                    <span
                      key={`${r.startNumber}-${r.endNumber}-${idx}`}
                      className={`px-2.5 py-1 text-xs font-semibold rounded-md border tabular-nums ${style.className}`}
                    >
                      {r.label}
                    </span>
                  );
                })}
                {audit.ranges.length > 40 && (
                  <span className="px-2.5 py-1 text-xs text-slate-500 dark:text-slate-400">
                    +{audit.ranges.length - 40} faixa(s) adicional(is)
                  </span>
                )}
              </div>
            </div>
          )}

          {/* Duplicate & Corrupt Review Panels */}
          {(audit.duplicateGroups.length > 0 || audit.corruptDetails.length > 0) && (
            <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
              {audit.duplicateGroups.length > 0 && (
                <div className={`${UI_WELL} p-4 space-y-2`}>
                  <h3 className="text-xs font-bold text-sky-900 dark:text-sky-300 flex items-center gap-1.5">
                    <ShieldAlert className="w-4 h-4" aria-hidden="true" />
                    Duplicados identificados ({audit.duplicateCount}) — nenhum foi apagado
                  </h3>
                  <ul className="space-y-1.5 text-xs text-slate-700 dark:text-slate-300 max-h-40 overflow-y-auto">
                    {audit.duplicateGroups.slice(0, 20).map((g) => (
                      <li key={g.groupId} className="break-words">
                        <span className="font-semibold">
                          {g.fragmentNumber !== null ? `#${g.fragmentNumber}: ` : ''}
                        </span>
                        {g.filenames.join(' • ')} ({formatBytes(g.totalWastedBytes)} extras)
                      </li>
                    ))}
                  </ul>
                </div>
              )}

              {audit.corruptDetails.length > 0 && (
                <div className={`${UI_WELL} p-4 space-y-2`}>
                  <h3 className="text-xs font-bold text-red-900 dark:text-red-300 flex items-center gap-1.5">
                    <AlertTriangle className="w-4 h-4" aria-hidden="true" />
                    Arquivos isolados ({audit.corruptDetails.length}) — originais preservados
                  </h3>
                  <ul className="space-y-1.5 text-xs text-slate-700 dark:text-slate-300 max-h-40 overflow-y-auto">
                    {audit.corruptDetails.slice(0, 20).map((c) => (
                      <li key={c.fragmentId} className="break-words">
                        <span className="font-semibold">{c.filename}</span> — {c.reason}
                        {c.repairedCopyPath && (
                          <span className="text-emerald-700 dark:text-emerald-400"> (Cópia reparada salva)</span>
                        )}
                      </li>
                    ))}
                  </ul>
                </div>
              )}
            </div>
          )}

          {/* Fragments Table */}
          <div className="space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h3 className="text-xs font-bold uppercase tracking-wider text-slate-600 dark:text-slate-300 flex items-center gap-1.5">
                <FileAudio className="w-4 h-4" aria-hidden="true" />
                Fragmentos detectados ({filteredFragments.length})
              </h3>
              <div className="flex flex-wrap gap-1.5">
                {(
                  [
                    ['all', 'Todos'],
                    ['completo', 'Válidos'],
                    ['duplicado', 'Duplicados'],
                    ['corrompido', 'Corrompidos'],
                    ['incompleto', 'Incompletos'],
                  ] as const
                ).map(([key, label]) => (
                  <button
                    key={key}
                    type="button"
                    onClick={() => {
                      setFragmentFilter(key);
                      setFragmentPage(1);
                    }}
                    className={`px-2.5 py-1 text-xs font-semibold rounded-md border transition-colors ${
                      fragmentFilter === key
                        ? 'bg-teal-700 text-white border-teal-700 dark:bg-amber-500 dark:text-slate-950 dark:border-amber-500'
                        : 'bg-white dark:bg-[#0e1219] text-slate-600 dark:text-slate-300 border-slate-200 dark:border-slate-700'
                    }`}
                  >
                    {label}
                  </button>
                ))}
              </div>
            </div>

            <div className="overflow-x-auto border border-slate-200 dark:border-slate-800 rounded-xl">
              <table className="w-full text-xs text-left">
                <thead className="bg-slate-50 dark:bg-[#0e1219] text-slate-600 dark:text-slate-400 border-b border-slate-200 dark:border-slate-800">
                  <tr>
                    <th className="py-2.5 px-3 font-semibold">#</th>
                    <th className="py-2.5 px-3 font-semibold">Arquivo</th>
                    <th className="py-2.5 px-3 font-semibold">Formato</th>
                    <th className="py-2.5 px-3 font-semibold">Duração</th>
                    <th className="py-2.5 px-3 font-semibold">Tamanho</th>
                    <th className="py-2.5 px-3 font-semibold">Áudio</th>
                    <th className="py-2.5 px-3 font-semibold">SHA-256</th>
                    <th className="py-2.5 px-3 font-semibold">Status</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 dark:divide-slate-800/80">
                  {pagedFragments.length === 0 ? (
                    <tr>
                      <td colSpan={8} className="py-6 text-center text-slate-500 dark:text-slate-400">
                        Nenhum fragmento neste filtro.
                      </td>
                    </tr>
                  ) : (
                    pagedFragments.map((frag) => {
                      const style = CLASSIFICATION_STYLES[frag.status];
                      return (
                        <tr
                          key={frag.id}
                          className="hover:bg-slate-50/70 dark:hover:bg-[#141a24]"
                        >
                          <td className="py-2 px-3 font-mono tabular-nums text-slate-700 dark:text-slate-300">
                            {frag.fragmentNumber ?? '—'}
                          </td>
                          <td className="py-2 px-3 max-w-[260px]">
                            <div className="font-medium text-slate-900 dark:text-slate-100 truncate" title={frag.relativePath}>
                              {frag.filename}
                            </div>
                            {frag.integrityNotes.length > 0 && (
                              <div className="text-[11px] text-amber-700 dark:text-amber-300 truncate" title={frag.integrityNotes.join(' ')}>
                                {frag.integrityNotes[0]}
                              </div>
                            )}
                          </td>
                          <td className="py-2 px-3 uppercase font-semibold text-slate-600 dark:text-slate-300">
                            {frag.format}
                          </td>
                          <td className="py-2 px-3 tabular-nums text-slate-700 dark:text-slate-300">
                            {frag.durationSec !== null ? `${frag.durationSec.toFixed(1)}s` : '—'}
                          </td>
                          <td className="py-2 px-3 tabular-nums text-slate-700 dark:text-slate-300">
                            {formatBytes(frag.sizeBytes)}
                          </td>
                          <td className="py-2 px-3 tabular-nums text-slate-600 dark:text-slate-400">
                            {frag.sampleRate ? `${(frag.sampleRate / 1000).toFixed(1)} kHz` : '—'}
                            {frag.channels ? ` • ${frag.channels}ch` : ''}
                          </td>
                          <td className="py-2 px-3 font-mono text-[11px] text-slate-500 dark:text-slate-400">
                            {frag.sha256 ? frag.sha256.slice(0, 10) : '—'}
                          </td>
                          <td className="py-2 px-3">
                            <span className={`inline-block px-2 py-0.5 text-[11px] font-semibold rounded border whitespace-nowrap ${style.className}`}>
                              {style.label}
                            </span>
                          </td>
                        </tr>
                      );
                    })
                  )}
                </tbody>
              </table>
            </div>

            {totalPages > 1 && (
              <div className="flex items-center justify-between text-xs text-slate-600 dark:text-slate-400">
                <span>
                  Página {fragmentPage} de {totalPages}
                </span>
                <div className="flex gap-2">
                  <button
                    type="button"
                    disabled={fragmentPage <= 1}
                    onClick={() => setFragmentPage((p) => Math.max(1, p - 1))}
                    className={UI_BTN_SECONDARY}
                  >
                    Anterior
                  </button>
                  <button
                    type="button"
                    disabled={fragmentPage >= totalPages}
                    onClick={() => setFragmentPage((p) => Math.min(totalPages, p + 1))}
                    className={UI_BTN_SECONDARY}
                  >
                    Próxima
                  </button>
                </div>
              </div>
            )}
          </div>
        </section>
      )}

      {/* Central Problem Diagnostics */}
      {issues.length > 0 && (
        <section className={`${UI_CARD} p-5 space-y-3`}>
          <h2 className="font-editorial text-lg font-bold text-slate-900 dark:text-slate-50">
            Diagnóstico central de problemas
          </h2>
          <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
            {issues.map((issue) => (
              <article
                key={issue.id}
                className={`p-4 rounded-xl border space-y-1.5 text-xs ${
                  issue.severity === 'critical'
                    ? 'bg-red-50/60 border-red-200 dark:bg-red-950/25 dark:border-red-900/60'
                    : issue.severity === 'warn'
                      ? 'bg-amber-50/60 border-amber-200 dark:bg-amber-950/25 dark:border-amber-900/60'
                      : 'bg-slate-50 border-slate-200 dark:bg-[#0e1219] dark:border-slate-800'
                }`}
              >
                <div className="flex items-start justify-between gap-2">
                  <h3 className="font-bold text-slate-900 dark:text-slate-100">
                    {issue.title}
                  </h3>
                  <span className="text-[10px] font-semibold uppercase tracking-wide text-slate-500 dark:text-slate-400 shrink-0">
                    {issue.recoverable ? 'Recuperável' : 'Atenção'}
                  </span>
                </div>
                <p className="text-slate-700 dark:text-slate-300">
                  <strong>Causa provável:</strong> {issue.likelyCause}
                </p>
                <p className="text-slate-600 dark:text-slate-400">
                  <strong>Consequência:</strong> {issue.consequences}
                </p>
                <p className="text-teal-800 dark:text-amber-300">
                  <strong>Ação recomendada:</strong> {issue.correctiveAction}
                </p>
              </article>
            ))}
          </div>
        </section>
      )}

      {/* Saved Recovered Projects Catalog */}
      <section className={`${UI_CARD} p-5 space-y-3`}>
        <h2 className="font-editorial text-lg font-bold text-slate-900 dark:text-slate-50">
          Projetos recuperados ({projects.length})
        </h2>
        {projects.length === 0 ? (
          <p className="text-xs text-slate-500 dark:text-slate-400">
            Nenhum projeto recuperado ainda. Selecione uma pasta acima e clique em "ANALISAR E RECUPERAR".
          </p>
        ) : (
          <div className="space-y-2">
            {projects.map((proj) => (
              <div
                key={proj.id}
                className={`p-3.5 rounded-xl border flex flex-col sm:flex-row sm:items-center justify-between gap-3 transition-colors ${
                  activeProject?.id === proj.id
                    ? 'border-teal-600 bg-teal-50/40 dark:border-amber-400 dark:bg-amber-500/10'
                    : 'border-slate-200 dark:border-slate-800 bg-white dark:bg-[#0e1219]'
                }`}
              >
                <button
                  type="button"
                  onClick={() => {
                    setActiveProject(proj);
                    setFragmentFilter('all');
                    setFragmentPage(1);
                    void refreshSystemState(proj.id);
                  }}
                  className="text-left min-w-0 flex-1"
                >
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-semibold text-sm text-slate-900 dark:text-slate-100 truncate">
                      {proj.title}
                    </span>
                    <span className="text-[11px] font-medium text-teal-800 dark:text-amber-300">
                      {getProjectStatusLabel(proj.status)}
                    </span>
                    {proj.assembledVerified && (
                      <CheckCircle2 className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400" aria-hidden="true" />
                    )}
                  </div>
                  <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5 tabular-nums">
                    {proj.validCount} válidos • {proj.missingCount} ausentes • {proj.duplicateCount} duplicados • {proj.corruptCount} danificados
                    {proj.totalDurationSec > 0 ? ` • ${formatDuration(proj.totalDurationSec)}` : ''}
                  </p>
                </button>

                <div className="flex items-center gap-2 shrink-0">
                  {proj.assembledOutputPath && (
                    <a
                      href={`/api/recovery/projects/${proj.id}/download?deviceId=${encodeURIComponent(getOrCreateDeviceId())}`}
                      className={UI_BTN_SECONDARY}
                    >
                      <Download className="w-3.5 h-3.5" aria-hidden="true" />
                      <span>Baixar</span>
                    </a>
                  )}
                  <button
                    type="button"
                    aria-label={`Remover ${proj.title} do catálogo`}
                    onClick={() => void handleDeleteRecord(proj.id)}
                    className="p-2 rounded-lg text-slate-500 hover:text-red-700 hover:bg-red-50 dark:text-slate-400 dark:hover:text-red-400 dark:hover:bg-red-950/40"
                  >
                    <Trash2 className="w-4 h-4" aria-hidden="true" />
                  </button>
                </div>
              </div>
            ))}
          </div>
        )}
      </section>
    </div>
  );
}
