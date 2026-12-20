import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { getDirectorySizeBytes, probeDiskSpace } from '../capacity/hardwareProfile.ts';
import { getJobDir, store } from '../db.ts';
import { getRuntimeEnvironmentProfile } from '../runtime/environmentProfile.ts';
import type {
  ProductionStorageStrategy,
  StorageMigrationResult,
  StorageProbeResult,
  StorageSettingsConfig,
  StorageStatusReport,
  StorageVolumeInfo,
} from '../types.ts';

const INTERNAL_JOBS_ROOT = path.resolve(process.cwd(), 'data', 'jobs');
const INTERNAL_DATA_ROOT = path.resolve(process.cwd(), 'data');

const FORBIDDEN_ROOTS = new Set([
  '/',
  '/bin',
  '/boot',
  '/dev',
  '/etc',
  '/lib',
  '/lib64',
  '/proc',
  '/run',
  '/sbin',
  '/sys',
  '/usr',
  '/var/run',
]);

export class DiskSpaceLowError extends Error {
  code = 'DISK_SPACE_LOW' as const;
  freeBytes: number;
  requiredBytes: number;
  targetDir: string;

  constructor(params: { freeBytes: number; requiredBytes: number; targetDir: string; message?: string }) {
    const freeGb = (params.freeBytes / 1024 ** 3).toFixed(2);
    const reqMb = Math.ceil(params.requiredBytes / 1024 ** 2);
    super(
      params.message ||
        `Espaço insuficiente em disco (${freeGb} GB livres; lote requer ~${reqMb} MB com margem de segurança). Progresso salvo no último checkpoint. Libere espaço ou configure um armazenamento externo em Configurações.`
    );
    this.name = 'DiskSpaceLowError';
    this.freeBytes = params.freeBytes;
    this.requiredBytes = params.requiredBytes;
    this.targetDir = params.targetDir;
  }
}

export function getInternalJobsRoot(): string {
  fs.mkdirSync(INTERNAL_JOBS_ROOT, { recursive: true });
  return INTERNAL_JOBS_ROOT;
}

const WINDOWS_FORBIDDEN_SUBPATHS = [
  '\\windows',
  '\\program files',
  '\\program files (x86)',
  '\\system volume information',
  '\\recovery',
  '\\$recycle.bin',
  '\\boot',
  '\\perflogs',
];

export function isForbiddenSystemPath(candidate: string): string | null {
  const winDriveRoot = /^[a-zA-Z]:[\\/]?$/.test(candidate.trim());
  if (winDriveRoot) {
    return 'Não é permitido usar a raiz da unidade (ex.: C:\\). Escolha uma subpasta dedicada (ex.: C:\\VozDeEpona).';
  }

  const normalizedWin = candidate.replace(/\//g, '\\').toLowerCase();
  const winNoDrive = normalizedWin.replace(/^[a-z]:/, '');
  for (const forbidden of WINDOWS_FORBIDDEN_SUBPATHS) {
    if (winNoDrive === forbidden || winNoDrive.startsWith(`${forbidden}\\`)) {
      return `Diretório de sistema do Windows (${forbidden}) não é permitido para armazenamento.`;
    }
  }

  const normalizedPosix = path.resolve(candidate);
  for (const forbidden of FORBIDDEN_ROOTS) {
    if (
      normalizedPosix === forbidden ||
      (forbidden !== '/' && normalizedPosix.startsWith(`${forbidden}${path.sep}`))
    ) {
      return `Diretório de sistema (${forbidden}) não é permitido para armazenamento externo.`;
    }
  }

  if (normalizedPosix === path.parse(normalizedPosix).root) {
    return 'Não é permitido usar a raiz do sistema de arquivos. Escolha uma subpasta dedicada.';
  }

  return null;
}

export function validateExternalStoragePath(rawPath: string): {
  ok: true;
  normalized: string;
} | {
  ok: false;
  error: string;
} {
  if (typeof rawPath !== 'string') {
    return { ok: false, error: 'Caminho de armazenamento externo inválido.' };
  }
  const trimmed = rawPath.trim();
  if (!trimmed) {
    return { ok: false, error: 'Informe um caminho absoluto para o armazenamento externo.' };
  }
  if (trimmed.includes('\0')) {
    return { ok: false, error: 'Caminho contém caracteres inválidos.' };
  }
  const isWinAbs = /^[a-zA-Z]:[\\/]/.test(trimmed) || trimmed.startsWith('\\\\');
  if (!path.isAbsolute(trimmed) && !(process.platform === 'win32' && isWinAbs)) {
    return {
      ok: false,
      error:
        process.platform === 'win32'
          ? 'Use um caminho absoluto (ex.: D:\\Audiolivros\\VozDeEpona ou E:\\Epona).'
          : 'Use um caminho absoluto (ex.: /mnt/audiobooks ou /media/disco_externo/epona).',
    };
  }
  if (trimmed.length > 512) {
    return { ok: false, error: 'Caminho muito longo (máximo 512 caracteres).' };
  }

  const preCheckErr = isForbiddenSystemPath(trimmed);
  if (preCheckErr) {
    return { ok: false, error: preCheckErr };
  }

  let normalized = path.resolve(trimmed);
  const resolvedErr = isForbiddenSystemPath(normalized);
  if (resolvedErr) {
    return { ok: false, error: resolvedErr };
  }

  // If path already exists, resolve symlinks to verify real target is not a system root
  try {
    if (fs.existsSync(normalized)) {
      const real = fs.realpathSync(normalized);
      const realErr = isForbiddenSystemPath(real);
      if (realErr) {
        return {
          ok: false,
          error: `O caminho aponta para um diretório de sistema não permitido.`,
        };
      }
      normalized = real;
    }
  } catch {
    return { ok: false, error: 'Não foi possível validar o caminho real no sistema de arquivos.' };
  }

  return { ok: true, normalized };
}

export function safeEnsureNoOverwrite(filePath: string, allowOverwrite = false): void {
  if (!allowOverwrite && fs.existsSync(filePath)) {
    throw new Error(
      `O arquivo de destino já existe (${path.basename(filePath)}). Operação cancelada para evitar sobrescrita sem autorização.`
    );
  }
}

/**
 * Discovers real mounted volumes/drives using native Node.js fs.statfsSync.
 * On Windows probes drives A:\..Z:\; on Linux/macOS parses /proc/mounts and falls back to active roots.
 */
export function listAvailableStorageVolumes(): StorageVolumeInfo[] {
  const volumes: StorageVolumeInfo[] = [];
  const seenKeys = new Set<string>();
  const config = store.getStorageSettings();
  const activeExt = config.externalStoragePath ? path.resolve(config.externalStoragePath) : null;
  const activeRoot = activeExt || INTERNAL_DATA_ROOT;

  const tryAddVolume = (
    volPath: string,
    label: string,
    kind: StorageVolumeInfo['kind']
  ) => {
    try {
      const st = fs.statfsSync(volPath);
      const totalBytes = Number(st.blocks) * Number(st.bsize);
      const freeBytes = Number(st.bavail) * Number(st.bsize);
      if (!Number.isFinite(totalBytes) || totalBytes <= 0) return;
      const usedBytes = Math.max(0, totalBytes - freeBytes);
      const dedupeKey = `${kind}:${path.resolve(volPath)}:${totalBytes}`;
      if (seenKeys.has(dedupeKey)) return;
      seenKeys.add(dedupeKey);

      const resolvedVol = path.resolve(volPath);
      const isCurrent =
        activeRoot === resolvedVol ||
        activeRoot.startsWith(
          resolvedVol.endsWith(path.sep) ? resolvedVol : `${resolvedVol}${path.sep}`
        );

      volumes.push({
        path: volPath,
        label,
        kind,
        freeBytes,
        totalBytes,
        usedBytes,
        isCurrent,
      });
    } catch {
      // Unreadable or unmounted volume — skip silently
    }
  };

  if (process.platform === 'win32') {
    for (let code = 65; code <= 90; code++) {
      const letter = String.fromCharCode(code);
      const driveRoot = `${letter}:\\`;
      if (fs.existsSync(driveRoot)) {
        tryAddVolume(driveRoot, `Unidade ${letter}:`, 'windows_drive');
      }
    }
  } else {
    const IGNORED_FS_TYPES = new Set([
      'proc',
      'sysfs',
      'tmpfs',
      'devtmpfs',
      'devpts',
      'cgroup',
      'cgroup2',
      'pstore',
      'bpf',
      'debugfs',
      'tracefs',
      'securityfs',
      'configfs',
      'fusectl',
      'mqueue',
      'hugetlbfs',
      'squashfs',
      'ramfs',
      'autofs',
      'rpc_pipefs',
      'nfsd',
      'nsfs',
      'binfmt_misc',
      'efivarfs',
    ]);

    try {
      if (fs.existsSync('/proc/mounts')) {
        const content = fs.readFileSync('/proc/mounts', 'utf8');
        const seenMountTotal = new Set<string>();
        for (const line of content.split('\n')) {
          const parts = line.trim().split(/\s+/);
          if (parts.length < 3) continue;
          const [device, mountPointRaw, fsType] = parts;
          if (!mountPointRaw || IGNORED_FS_TYPES.has(fsType)) continue;
          const mountPoint = mountPointRaw.replace(/\\040/g, ' ');
          if (
            mountPoint.startsWith('/proc') ||
            mountPoint.startsWith('/sys') ||
            mountPoint.startsWith('/dev') ||
            mountPoint.startsWith('/run')
          ) {
            continue;
          }
          // Skip container overlay submounts duplicated under /var/lib/docker
          if (mountPoint.includes('/docker/') || mountPoint.includes('/containers/')) continue;
          try {
            const st = fs.statfsSync(mountPoint);
            const total = Number(st.blocks) * Number(st.bsize);
            if (!total || total <= 0) continue;
            const sig = `${device}:${total}`;
            if (seenMountTotal.has(sig) && mountPoint !== '/') continue;
            seenMountTotal.add(sig);
            const label =
              mountPoint === '/'
                ? 'Disco principal (/)'
                : `Volume ${path.basename(mountPoint) || mountPoint}`;
            tryAddVolume(mountPoint, label, 'local_mount');
          } catch {
            // ignore inaccessible mount
          }
        }
      }
    } catch {
      // ignore /proc/mounts read errors
    }

    if (volumes.length === 0) {
      tryAddVolume(INTERNAL_DATA_ROOT, 'Armazenamento interno', 'local_mount');
    }
    if (activeExt && fs.existsSync(activeExt)) {
      tryAddVolume(activeExt, `Externo (${path.basename(activeExt)})`, 'local_mount');
    }
  }

  return volumes.sort((a, b) => Number(b.isCurrent) - Number(a.isCurrent) || b.freeBytes - a.freeBytes);
}

/**
 * Safely copies existing jobs from internal data/jobs into <targetPath>/jobs/<jobId>
 * using a single reusable 512 KB buffer, fsync, and exact byte verification.
 * Never overwrites existing destination files and never deletes source files automatically.
 */
export function migrateJobsToExternalStorage(
  targetPath: string,
  options?: { allowOverwrite?: boolean }
): { ok: true; result: StorageMigrationResult; report: StorageStatusReport } | { ok: false; error: string } {
  const probe = probeStoragePath(targetPath);
  if (!probe.writable) {
    return {
      ok: false,
      error: probe.error || 'Diretório de destino inválido ou sem permissão de gravação.',
    };
  }

  const oldRoot = getInternalJobsRoot();
  const newBase = probe.path;
  const newJobsRoot = path.join(newBase, 'jobs');

  if (path.resolve(newJobsRoot) === path.resolve(oldRoot)) {
    return { ok: false, error: 'O diretório de destino já é o mesmo armazenamento interno atual.' };
  }

  fs.mkdirSync(newJobsRoot, { recursive: true });

  const totalToMigrateBytes = getDirectorySizeBytes(oldRoot, 100_000);
  const config = store.getStorageSettings();
  const safetyMarginBytes = Math.max(64 * 1024 * 1024, config.safetyMarginBytes || 256 * 1024 * 1024);

  if (probe.freeBytes > 0 && probe.freeBytes < totalToMigrateBytes + safetyMarginBytes) {
    const reqGb = ((totalToMigrateBytes + safetyMarginBytes) / 1024 ** 3).toFixed(2);
    const freeGb = (probe.freeBytes / 1024 ** 3).toFixed(2);
    return {
      ok: false,
      error: `Espaço insuficiente no destino para migrar os trabalhos (${reqGb} GB necessários com margem de segurança vs ${freeGb} GB livres).`,
    };
  }

  const COPY_BUFFER_BYTES = 512 * 1024;
  const copyBuffer = Buffer.allocUnsafe(COPY_BUFFER_BYTES);
  const allowOverwrite = Boolean(options?.allowOverwrite);

  const result: StorageMigrationResult = {
    oldRoot,
    newRoot: newJobsRoot,
    migratedJobs: 0,
    copiedFiles: 0,
    copiedBytes: 0,
    skippedFiles: 0,
    errors: [],
  };

  const copyFileVerified = (srcFile: string, dstFile: string) => {
    const srcStat = fs.statSync(srcFile);
    if (!srcStat.isFile()) return;

    if (fs.existsSync(dstFile)) {
      if (!allowOverwrite) {
        result.skippedFiles++;
        return;
      }
      const dstStat = fs.statSync(dstFile);
      if (dstStat.size === srcStat.size) {
        result.skippedFiles++;
        return;
      }
    }

    fs.mkdirSync(path.dirname(dstFile), { recursive: true });
    const tmpFile = `${dstFile}.migrate-${process.pid}-${Date.now()}.tmp`;
    const inFd = fs.openSync(srcFile, 'r');
    const outFd = fs.openSync(tmpFile, 'w', 0o600);
    let totalWritten = 0;
    try {
      let bytesRead = 0;
      while ((bytesRead = fs.readSync(inFd, copyBuffer, 0, COPY_BUFFER_BYTES, null)) > 0) {
        let offset = 0;
        while (offset < bytesRead) {
          const written = fs.writeSync(outFd, copyBuffer, offset, bytesRead - offset);
          offset += written;
          totalWritten += written;
        }
      }
      fs.fsyncSync(outFd);
    } finally {
      fs.closeSync(inFd);
      fs.closeSync(outFd);
    }

    if (totalWritten !== srcStat.size) {
      try {
        fs.unlinkSync(tmpFile);
      } catch {
        // ignore
      }
      throw new Error(`Tamanho divergente ao copiar ${path.basename(srcFile)} (${totalWritten} vs ${srcStat.size} bytes).`);
    }

    if (!allowOverwrite && fs.existsSync(dstFile)) {
      try {
        fs.unlinkSync(tmpFile);
      } catch {
        // ignore
      }
      result.skippedFiles++;
      return;
    }

    fs.renameSync(tmpFile, dstFile);
    result.copiedFiles++;
    result.copiedBytes += totalWritten;
  };

  const copyDirRecursive = (srcDir: string, dstDir: string) => {
    const entries = fs.readdirSync(srcDir, { withFileTypes: true });
    for (const entry of entries) {
      const srcPath = path.join(srcDir, entry.name);
      const dstPath = path.join(dstDir, entry.name);
      try {
        if (entry.isDirectory()) {
          fs.mkdirSync(dstPath, { recursive: true });
          copyDirRecursive(srcPath, dstPath);
        } else if (entry.isFile()) {
          copyFileVerified(srcPath, dstPath);
        }
      } catch (err) {
        result.errors.push(
          `${entry.name}: ${err instanceof Error ? err.message : String(err)}`
        );
      }
    }
  };

  const jobEntries = fs.existsSync(oldRoot)
    ? fs.readdirSync(oldRoot, { withFileTypes: true }).filter((e) => e.isDirectory())
    : [];

  for (const jobEntry of jobEntries) {
    const srcJobDir = path.join(oldRoot, jobEntry.name);
    const dstJobDir = path.join(newJobsRoot, jobEntry.name);
    const beforeFiles = result.copiedFiles;
    const beforeErrors = result.errors.length;

    copyDirRecursive(srcJobDir, dstJobDir);

    // Update progressive_manifest.json atomically in destination so outputPath points to migrated dir
    const manifestPath = path.join(dstJobDir, 'progressive_manifest.json');
    if (fs.existsSync(manifestPath)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as Record<string, unknown>;
        if (typeof parsed.outputPath === 'string' && parsed.outputPath.startsWith(srcJobDir)) {
          const rel = path.relative(srcJobDir, parsed.outputPath);
          parsed.outputPath = path.join(dstJobDir, rel);
          parsed.storageMode = 'external';
          const tmpManifest = `${manifestPath}.tmp`;
          fs.writeFileSync(tmpManifest, JSON.stringify(parsed, null, 2), 'utf8');
          fs.renameSync(tmpManifest, manifestPath);
        }
      } catch (err) {
        result.errors.push(
          `manifesto (${jobEntry.name}): ${err instanceof Error ? err.message : String(err)}`
        );
      }
    }

    if (result.errors.length === beforeErrors && (result.copiedFiles > beforeFiles || fs.existsSync(dstJobDir))) {
      result.migratedJobs++;
    }
  }

  if (result.errors.length === 0) {
    store.saveStorageSettings({ externalStoragePath: newBase });
  }

  return { ok: true, result, report: getStorageStatusReport() };
}

/**
 * Performs a REAL filesystem probe: ensures directory exists, writes random bytes,
 * fsyncs, reads back to confirm integrity, deletes the probe file, and reads statfs.
 */
export function probeStoragePath(candidatePath: string): StorageProbeResult {
  const validated = validateExternalStoragePath(candidatePath);
  if (!validated.ok) {
    return {
      path: String(candidatePath || ''),
      exists: false,
      writable: false,
      freeBytes: 0,
      totalBytes: 0,
      error: validated.error,
    };
  }

  const target = validated.normalized;
  let probeFile = '';
  try {
    fs.mkdirSync(target, { recursive: true });
    const stat = fs.statSync(target);
    if (!stat.isDirectory()) {
      return {
        path: target,
        exists: true,
        writable: false,
        freeBytes: 0,
        totalBytes: 0,
        error: 'O caminho informado existe, mas não é um diretório.',
      };
    }

    const token = crypto.randomBytes(64);
    probeFile = path.join(target, `.epona_probe_${crypto.randomBytes(8).toString('hex')}.tmp`);
    const fd = fs.openSync(probeFile, 'w', 0o600);
    try {
      fs.writeSync(fd, token, 0, token.length, 0);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }

    const verifyBuf = fs.readFileSync(probeFile);
    if (!verifyBuf.equals(token)) {
      return {
        path: target,
        exists: true,
        writable: false,
        freeBytes: 0,
        totalBytes: 0,
        error: 'Falha de integridade ao verificar gravação no diretório externo.',
      };
    }

    fs.unlinkSync(probeFile);
    probeFile = '';

    const stats = fs.statfsSync(target);
    const freeBytes = Number(stats.bavail) * Number(stats.bsize);
    const totalBytes = Number(stats.blocks) * Number(stats.bsize);

    return {
      path: target,
      exists: true,
      writable: true,
      freeBytes,
      totalBytes,
      error: null,
    };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    let errorMsg = 'Não foi possível gravar no diretório informado.';
    if (code === 'EACCES' || code === 'EPERM') {
      errorMsg = 'Permissão negada para criar ou gravar arquivos neste diretório.';
    } else if (code === 'EROFS') {
      errorMsg = 'O disco ou volume está montado como somente leitura.';
    } else if (code === 'ENOSPC') {
      errorMsg = 'Não há espaço livre no volume informado.';
    } else if (code === 'ENOENT') {
      errorMsg = 'Diretório pai não encontrado ou volume não está montado.';
    }
    return {
      path: target,
      exists: fs.existsSync(target),
      writable: false,
      freeBytes: 0,
      totalBytes: 0,
      error: errorMsg,
    };
  } finally {
    if (probeFile && fs.existsSync(probeFile)) {
      try {
        fs.unlinkSync(probeFile);
      } catch {
        // ignore cleanup
      }
    }
  }
}

export function getStorageSettings(): StorageSettingsConfig {
  return store.getStorageSettings();
}

export function saveStorageSettings(
  patch: Partial<{
    externalStoragePath: string | null;
    autoPruneCommittedSegments: boolean;
    exportMode: StorageSettingsConfig['exportMode'];
    safetyMarginBytes: number;
  }>
): { ok: true; report: StorageStatusReport } | { ok: false; error: string } {
  const nextPatch: Partial<Omit<StorageSettingsConfig, 'id' | 'updatedAt'>> = {};

  if (patch.externalStoragePath !== undefined) {
    if (patch.externalStoragePath === null || patch.externalStoragePath.trim() === '') {
      nextPatch.externalStoragePath = null;
    } else {
      const probe = probeStoragePath(patch.externalStoragePath);
      if (!probe.writable) {
        return { ok: false, error: probe.error || 'Diretório externo inválido ou sem permissão de escrita.' };
      }
      nextPatch.externalStoragePath = probe.path;
    }
  }

  if (patch.autoPruneCommittedSegments !== undefined) {
    nextPatch.autoPruneCommittedSegments = Boolean(patch.autoPruneCommittedSegments);
  }

  if (patch.exportMode !== undefined) {
    if (
      patch.exportMode !== 'progressive_mp3' &&
      patch.exportMode !== 'progressive_wav_rf64' &&
      patch.exportMode !== 'keep_segments'
    ) {
      return { ok: false, error: 'Modo de exportação progressiva inválido.' };
    }
    nextPatch.exportMode = patch.exportMode;
  }

  if (patch.safetyMarginBytes !== undefined) {
    const val = Number(patch.safetyMarginBytes);
    if (!Number.isFinite(val) || val < 64 * 1024 * 1024 || val > 50 * 1024 ** 3) {
      return {
        ok: false,
        error: 'Margem de segurança inválida (use entre 64 MB e 50 GB).',
      };
    }
    nextPatch.safetyMarginBytes = Math.round(val);
  }

  store.saveStorageSettings(nextPatch);
  return { ok: true, report: getStorageStatusReport() };
}

export function getStorageStatusReport(options?: { skipProbe?: boolean }): StorageStatusReport {
  const config = store.getStorageSettings();
  const internalSpace = probeDiskSpace(INTERNAL_DATA_ROOT);
  const internalUsedBytes = getDirectorySizeBytes(INTERNAL_DATA_ROOT, 20_000);

  const externalConfigured = Boolean(config.externalStoragePath && config.externalStoragePath.trim());
  let externalReady = false;
  let externalFreeBytes = 0;
  let externalTotalBytes = 0;
  let externalError: string | null = null;

  if (externalConfigured && config.externalStoragePath) {
    if (options?.skipProbe) {
      const validated = validateExternalStoragePath(config.externalStoragePath);
      if (validated.ok && fs.existsSync(validated.normalized)) {
        const space = probeDiskSpace(validated.normalized);
        externalReady = space.totalDiskBytes > 0;
        externalFreeBytes = space.freeDiskBytes;
        externalTotalBytes = space.totalDiskBytes;
      } else {
        externalError = validated.ok
          ? 'Diretório externo configurado não está acessível no momento.'
          : validated.error;
      }
    } else {
      const probe = probeStoragePath(config.externalStoragePath);
      externalReady = probe.writable;
      externalFreeBytes = probe.freeBytes;
      externalTotalBytes = probe.totalBytes;
      externalError = probe.error;
    }
  }

  const activeRoot =
    externalReady && config.externalStoragePath ? config.externalStoragePath : INTERNAL_DATA_ROOT;
  const activeFreeBytes = externalReady ? externalFreeBytes : internalSpace.freeDiskBytes;
  const activeTotalBytes = externalReady ? externalTotalBytes : internalSpace.totalDiskBytes;

  let strategy: ProductionStorageStrategy = 'progressive_rolling_mp3';
  if (config.exportMode === 'progressive_wav_rf64') {
    strategy = 'progressive_wav_rf64';
  } else if (externalReady) {
    strategy = 'progressive_external_storage';
  }
  if (activeFreeBytes > 0 && activeFreeBytes < config.safetyMarginBytes) {
    strategy = 'insufficient_disk';
  }

  let message: string;
  if (externalConfigured && !externalReady) {
    message = `Armazenamento externo configurado não está pronto (${externalError || 'verifique montagem/permissões'}). Usando disco local com lotes progressivos como fallback seguro.`;
  } else if (externalReady && config.externalStoragePath) {
    const freeGb = (externalFreeBytes / 1024 ** 3).toFixed(1);
    message = `Armazenamento externo real ativo em ${config.externalStoragePath} (${freeGb} GB livres). Exportação progressiva e checkpoints gravados diretamente no volume externo.`;
  } else {
    const freeGb = (internalSpace.freeDiskBytes / 1024 ** 3).toFixed(1);
    message = `Armazenamento externo não configurado. Operando em disco local (${freeGb} GB livres) com gravação progressiva em lotes e limpeza automática de temporários.`;
  }

  let appUsedBytes = internalUsedBytes;
  if (externalReady && config.externalStoragePath) {
    const extJobsDir = path.join(config.externalStoragePath, 'jobs');
    const resolvedExt = path.resolve(extJobsDir);
    const resolvedInt = path.resolve(INTERNAL_DATA_ROOT);
    if (!resolvedExt.startsWith(`${resolvedInt}${path.sep}`) && resolvedExt !== resolvedInt && fs.existsSync(extJobsDir)) {
      appUsedBytes += getDirectorySizeBytes(extJobsDir, 20_000);
    }
  }

  const detectedVolumes = options?.skipProbe ? undefined : listAvailableStorageVolumes();
  const runtimeEnvironment = getRuntimeEnvironmentProfile();
  const isRemoteHost = runtimeEnvironment.isCloud || process.platform !== 'win32';
  const storageScope: StorageStatusReport['storageScope'] = isRemoteHost
    ? 'remote_server'
    : 'local_node';

  return {
    config,
    internalRoot: INTERNAL_DATA_ROOT,
    internalFreeBytes: internalSpace.freeDiskBytes,
    internalTotalBytes: internalSpace.totalDiskBytes,
    internalUsedBytes,
    externalConfigured,
    externalReady,
    externalFreeBytes,
    externalTotalBytes,
    externalError,
    activeRoot,
    activeFreeBytes,
    activeTotalBytes,
    platform: process.platform,
    storageScope,
    runtimeEnvironment,
    appUsedBytes,
    reservedBytes: config.safetyMarginBytes,
    detectedVolumes,
    strategy,
    message,
  };
}

export function getAllowedJobRoots(): string[] {
  const roots = [getInternalJobsRoot()];
  const config = store.getStorageSettings();
  if (config.externalStoragePath) {
    const validated = validateExternalStoragePath(config.externalStoragePath);
    if (validated.ok) {
      const extJobsRoot = path.join(validated.normalized, 'jobs');
      roots.push(extJobsRoot);
    }
  }
  return roots;
}

export function isPathWithinAllowedJobRoots(candidatePath: string): boolean {
  if (!candidatePath || candidatePath.includes('\0')) return false;
  const resolved = path.resolve(candidatePath);
  for (const root of getAllowedJobRoots()) {
    const resolvedRoot = path.resolve(root);
    if (resolved === resolvedRoot || resolved.startsWith(`${resolvedRoot}${path.sep}`)) {
      return true;
    }
  }
  return false;
}

export function getSafeJobSubdirId(jobId: string): string {
  const clean = String(jobId || '').replace(/[^a-zA-Z0-9_-]/g, '');
  if (!clean || clean !== jobId) {
    throw new Error('Identificador de trabalho inválido para acesso ao armazenamento.');
  }
  return clean;
}

export function getEffectiveJobOutputDir(jobId: string): {
  dir: string;
  storageMode: 'internal' | 'external';
} {
  const safeId = getSafeJobSubdirId(jobId);
  const status = getStorageStatusReport({ skipProbe: true });
  if (status.externalReady && status.config.externalStoragePath) {
    const extJobDir = path.join(status.config.externalStoragePath, 'jobs', safeId);
    try {
      fs.mkdirSync(extJobDir, { recursive: true });
      return { dir: extJobDir, storageMode: 'external' };
    } catch {
      // Fall back cleanly to internal job dir if external mount disappeared mid-flight
    }
  }
  return { dir: getJobDir(safeId), storageMode: 'internal' };
}

export function checkDiskSpaceForBatch(
  targetDir: string,
  requiredTempBytes: number,
  safetyMarginOverrideBytes?: number
): {
  ok: boolean;
  freeBytes: number;
  requiredBytes: number;
  safetyMarginBytes: number;
  message: string | null;
} {
  const config = store.getStorageSettings();
  const safetyMarginBytes =
    typeof safetyMarginOverrideBytes === 'number' && safetyMarginOverrideBytes >= 0
      ? safetyMarginOverrideBytes
      : config.safetyMarginBytes;
  const { freeDiskBytes } = probeDiskSpace(targetDir);
  const requiredBytes = Math.max(0, Math.round(requiredTempBytes)) + safetyMarginBytes;

  // If statfs failed (0), do not false-block; real write errors are caught by ENOSPC handling.
  if (freeDiskBytes <= 0) {
    return {
      ok: true,
      freeBytes: 0,
      requiredBytes,
      safetyMarginBytes,
      message: null,
    };
  }

  if (freeDiskBytes < requiredBytes) {
    const freeGb = (freeDiskBytes / 1024 ** 3).toFixed(2);
    const reqMb = Math.ceil(requiredBytes / 1024 ** 2);
    return {
      ok: false,
      freeBytes: freeDiskBytes,
      requiredBytes,
      safetyMarginBytes,
      message: `Espaço em disco baixo (${freeGb} GB livres; necessário ~${reqMb} MB incluindo margem de segurança). Produção pausada no último checkpoint para proteger o progresso.`,
    };
  }

  return {
    ok: true,
    freeBytes: freeDiskBytes,
    requiredBytes,
    safetyMarginBytes,
    message: null,
  };
}

export function getJobTempDiskUsageBytes(jobId: string): number {
  const safeId = getSafeJobSubdirId(jobId);
  const jobDir = getJobDir(safeId);
  let bytes = 0;

  const candidates = [
    path.join(jobDir, 'assembly_batches'),
    path.join(jobDir, 'segments'),
  ];
  for (const dir of candidates) {
    if (fs.existsSync(dir)) {
      bytes += getDirectorySizeBytes(dir, 50_000);
    }
  }

  try {
    const entries = fs.readdirSync(jobDir, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isFile()) continue;
      if (
        entry.name.includes('.tmp') ||
        entry.name.endsWith('.part') ||
        entry.name.endsWith('.txt') ||
        entry.name.startsWith('progressive_concat')
      ) {
        try {
          bytes += fs.statSync(path.join(jobDir, entry.name)).size;
        } catch {
          // ignore race
        }
      }
    }
  } catch {
    // ignore
  }

  return bytes;
}

export function cleanupVerifiedJobTempFiles(
  jobId: string,
  options?: { pruneSegments?: boolean }
): {
  freedBytes: number;
  removedFiles: number;
  keptReason: string | null;
} {
  const safeId = getSafeJobSubdirId(jobId);
  const job = store.getJob(safeId);
  const jobDir = getJobDir(safeId);
  const extInfo = getEffectiveJobOutputDir(safeId);

  const hasVerifiedFinal = Boolean(
    job?.finalVerified &&
      job?.finalMp3Path &&
      isPathWithinAllowedJobRoots(job.finalMp3Path) &&
      fs.existsSync(job.finalMp3Path) &&
      fs.statSync(job.finalMp3Path).size >= 512
  );

  const manifestCandidates = [
    path.join(extInfo.dir, 'progressive_manifest.json'),
    path.join(jobDir, 'progressive_manifest.json'),
  ];
  let committedThroughIndex = -1;
  for (const mPath of manifestCandidates) {
    if (fs.existsSync(mPath)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(mPath, 'utf8')) as {
          outputPath?: string;
          committedBytes?: number;
          committedThroughIndex?: number;
        };
        if (
          parsed.outputPath &&
          isPathWithinAllowedJobRoots(parsed.outputPath) &&
          fs.existsSync(parsed.outputPath) &&
          (parsed.committedBytes ?? 0) > 512 &&
          fs.statSync(parsed.outputPath).size >= (parsed.committedBytes ?? 0)
        ) {
          committedThroughIndex = Math.max(
            committedThroughIndex,
            Number(parsed.committedThroughIndex ?? -1)
          );
        }
      } catch {
        // ignore corrupt manifest
      }
    }
  }

  let freedBytes = 0;
  let removedFiles = 0;

  const safeUnlink = (filePath: string) => {
    try {
      const st = fs.statSync(filePath);
      if (st.isFile()) {
        fs.unlinkSync(filePath);
        freedBytes += st.size;
        removedFiles++;
      }
    } catch {
      // ignore
    }
  };

  // 1. Always safe to remove stale .tmp/.part/.txt artifacts and assembly_batches once final verified
  if (hasVerifiedFinal) {
    const batchesDir = path.join(jobDir, 'assembly_batches');
    if (fs.existsSync(batchesDir)) {
      freedBytes += getDirectorySizeBytes(batchesDir, 20_000);
      try {
        fs.rmSync(batchesDir, { recursive: true, force: true });
        removedFiles++;
      } catch {
        // ignore
      }
    }
  }

  try {
    const entries = fs.readdirSync(jobDir, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isFile()) continue;
      if (
        entry.name.endsWith('.tmp') ||
        entry.name.includes('.tmp-') ||
        entry.name.endsWith('.part') ||
        entry.name === 'concat_list.txt' ||
        entry.name.startsWith('progressive_concat')
      ) {
        safeUnlink(path.join(jobDir, entry.name));
      }
    }
  } catch {
    // ignore
  }

  // 2. Also remove redundant voice-only duplicate if final verified exists & no separate soundtrack copy needed
  if (hasVerifiedFinal && job?.finalMp3Path) {
    const voiceOnlyPath = path.join(jobDir, 'audiobook_voice.mp3');
    if (
      fs.existsSync(voiceOnlyPath) &&
      path.resolve(voiceOnlyPath) !== path.resolve(job.finalMp3Path)
    ) {
      try {
        const finalStat = fs.statSync(job.finalMp3Path);
        const voiceStat = fs.statSync(voiceOnlyPath);
        // Only remove if they are distinct physical files (different inode) and job has no soundtrack editing pending
        if (finalStat.ino !== voiceStat.ino && !job.soundtrackConfig?.enabled) {
          safeUnlink(voiceOnlyPath);
        }
      } catch {
        // ignore
      }
    }
  }

  // 3. Prune raw WAV segments ONLY if verified final exists OR committed in verified progressive manifest
  let keptReason: string | null = null;
  if (options?.pruneSegments) {
    if (!hasVerifiedFinal && committedThroughIndex < 0) {
      keptReason =
        'Segmentos WAV foram preservados porque ainda não há arquivo final ou checkpoint progressivo verificado.';
    } else {
      const segments = store.listSegments(safeId);
      for (const seg of segments) {
        if (!seg.audioPath) continue;
        if (!isPathWithinAllowedJobRoots(seg.audioPath)) continue;
        const canPruneSeg = hasVerifiedFinal || seg.segmentIndex <= committedThroughIndex;
        if (canPruneSeg && fs.existsSync(seg.audioPath)) {
          safeUnlink(seg.audioPath);
        }
      }
      // Remove stale progressive_output.mp3 once final verified MP3 exists separately
      if (hasVerifiedFinal && job?.finalMp3Path) {
        for (const rootDir of [jobDir, extInfo.dir]) {
          const progPath = path.join(rootDir, 'progressive_output.mp3');
          if (
            fs.existsSync(progPath) &&
            path.resolve(progPath) !== path.resolve(job.finalMp3Path)
          ) {
            safeUnlink(progPath);
          }
        }
      }
    }
  }

  return { freedBytes, removedFiles, keptReason };
}
