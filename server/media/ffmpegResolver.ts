import {
  execFile,
  spawn,
  type ChildProcess,
  type ExecFileOptions,
  type SpawnOptions,
} from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { store } from '../db.ts';
import {
  getRuntimeEnvironmentProfile,
  resolveSafeWorkingDirectory,
} from '../runtime/environmentProfile.ts';
import type {
  FfmpegCandidateCheck,
  FfmpegDiagnosticSnapshot,
  FfmpegSourcePriority,
} from '../types.ts';

const execFileCallback = execFile;

export class FfmpegUnavailableError extends Error {
  readonly code = 'FFMPEG_ENOENT' as const;
  readonly binary: 'ffmpeg' | 'ffprobe';
  readonly diagnostics: FfmpegDiagnosticSnapshot;

  constructor(
    binary: 'ffmpeg' | 'ffprobe',
    diagnostics: FfmpegDiagnosticSnapshot,
    customMessage?: string
  ) {
    const defaultMsg =
      diagnostics.lastError ||
      (binary === 'ffmpeg'
        ? 'Executável FFmpeg não encontrado ou inoperante neste ambiente. Os arquivos WAV e o checkpoint foram preservados.'
        : 'Executável FFprobe não encontrado ou inoperante neste ambiente.');
    super(customMessage || defaultMsg);
    this.name = 'FfmpegUnavailableError';
    this.binary = binary;
    this.diagnostics = diagnostics;
  }
}

export function isFfmpegEnoentError(err: unknown): boolean {
  if (!err) return false;
  if (err instanceof FfmpegUnavailableError) return true;
  const obj = err as { code?: string; message?: string; path?: string };
  const msg = String(obj?.message || err || '');
  if (obj?.code === 'FFMPEG_ENOENT') return true;
  if (obj?.code === 'ENOENT' && /ffmpeg|ffprobe/i.test(`${obj?.path || ''} ${msg}`)) {
    return true;
  }
  return /spawn\s+(?:ffmpeg|ffprobe)|FFMPEG_ENOENT/i.test(msg);
}

interface CandidateInput {
  priority: FfmpegSourcePriority;
  label: string;
  rawPath: string;
}

interface FfmpegTestOverride {
  mode: 'force_missing' | 'custom_path';
  customFfmpegPath?: string;
  customFfprobePath?: string;
  reason?: string;
}

let cachedSnapshot: FfmpegDiagnosticSnapshot | null = null;
let lastScanTimestamp = 0;
let testOverride: FfmpegTestOverride | null = null;

// Concurrency guard for heavy FFmpeg tasks + active child tracking for zero leaked processes
const activeChildProcesses = new Set<ChildProcess>();
let heavyQueueTail: Promise<void> = Promise.resolve();
let shutdownHooksInstalled = false;

function installShutdownHooks(): void {
  if (shutdownHooksInstalled) return;
  shutdownHooksInstalled = true;
  const cleanup = () => {
    for (const child of activeChildProcesses) {
      try {
        if (!child.killed) child.kill('SIGTERM');
      } catch {
        // ignore
      }
    }
  };
  process.once('SIGTERM', cleanup);
  process.once('SIGINT', cleanup);
}

export function setFfmpegTestOverrideForTest(override: FfmpegTestOverride | null): void {
  testOverride = override;
  cachedSnapshot = null;
  lastScanTimestamp = 0;
}

export function getActiveFfmpegChildCount(): number {
  return activeChildProcesses.size;
}

export async function withHeavyFfmpegLock<T>(fn: () => Promise<T>): Promise<T> {
  let release!: () => void;
  const prev = heavyQueueTail;
  heavyQueueTail = new Promise<void>((resolve) => {
    release = resolve;
  });
  await prev;
  try {
    return await fn();
  } finally {
    release();
  }
}

function cleanUserPath(raw: string): string {
  const trimmed = raw.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

function execFilePromise(
  file: string,
  args: string[],
  options: ExecFileOptions & { cwd: string }
): Promise<{ stdout: string; stderr: string }> {
  installShutdownHooks();
  const wantsBuffer = (options as { encoding?: unknown }).encoding === 'buffer';
  return new Promise((resolve, reject) => {
    const child = execFileCallback(
      file,
      args,
      {
        maxBuffer: 16 * 1024 * 1024,
        windowsHide: true,
        ...options,
      },
      (err, stdout, stderr) => {
        activeChildProcesses.delete(child);
        if (err) {
          const enriched = err as NodeJS.ErrnoException & { stdout?: string; stderr?: string };
          enriched.stdout =
            typeof stdout === 'string'
              ? stdout
              : Buffer.isBuffer(stdout)
                ? stdout.toString('utf8')
                : String(stdout || '');
          enriched.stderr =
            typeof stderr === 'string'
              ? stderr
              : Buffer.isBuffer(stderr)
                ? stderr.toString('utf8')
                : String(stderr || '');
          reject(enriched);
          return;
        }
        resolve({
          stdout: wantsBuffer
            ? ((Buffer.isBuffer(stdout) ? stdout : Buffer.from(stdout || '')) as unknown as string)
            : typeof stdout === 'string'
              ? stdout
              : String(stdout || ''),
          stderr:
            typeof stderr === 'string'
              ? stderr
              : Buffer.isBuffer(stderr)
                ? stderr.toString('utf8')
                : String(stderr || ''),
        });
      }
    );
    activeChildProcesses.add(child);
  });
}

function verifyBinaryFormatAndArch(filePath: string): {
  integrityOk: boolean;
  compatibleArch: boolean;
  error: string | null;
} {
  let fd: number | null = null;
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) {
      return { integrityOk: false, compatibleArch: false, error: 'O caminho aponta para um diretório, não um arquivo executável.' };
    }
    if (stat.size < 1024) {
      return { integrityOk: false, compatibleArch: false, error: `Arquivo muito pequeno (${stat.size} bytes) ou corrompido.` };
    }

    fd = fs.openSync(filePath, 'r');
    const header = Buffer.alloc(256);
    const bytesRead = fs.readSync(fd, header, 0, header.length, 0);
    if (bytesRead < 4) {
      return { integrityOk: false, compatibleArch: false, error: 'Cabeçalho executável incompleto.' };
    }

    // Shebang wrapper script is valid on POSIX (e.g. wrapper script invoking real binary)
    if (process.platform !== 'win32' && header[0] === 0x23 && header[1] === 0x21) {
      return { integrityOk: true, compatibleArch: true, error: null };
    }

    if (process.platform === 'win32') {
      const lower = filePath.toLowerCase();
      if (lower.endsWith('.cmd') || lower.endsWith('.bat')) {
        return { integrityOk: true, compatibleArch: true, error: null };
      }
      if (header[0] !== 0x4d || header[1] !== 0x5a) {
        return {
          integrityOk: false,
          compatibleArch: false,
          error: 'Arquivo não é um executável Windows PE válido (assinatura MZ ausente).',
        };
      }
      const peOffset = bytesRead >= 0x40 ? header.readUInt32LE(0x3c) : 0;
      if (peOffset > 0 && peOffset + 6 <= bytesRead) {
        const sig = header.subarray(peOffset, peOffset + 4).toString('ascii');
        if (sig === 'PE\0\0') {
          const machine = header.readUInt16LE(peOffset + 4);
          if (process.arch === 'x64' && machine !== 0x8664 && machine !== 0x014c) {
            return {
              integrityOk: true,
              compatibleArch: false,
              error: `Arquitetura Windows incompatível (machine=0x${machine.toString(16)}, esperado x64/x86).`,
            };
          }
          if (process.arch === 'arm64' && machine !== 0xaa64 && machine !== 0x8664 && machine !== 0x014c) {
            return {
              integrityOk: true,
              compatibleArch: false,
              error: `Arquitetura Windows ARM64 incompatível (machine=0x${machine.toString(16)}).`,
            };
          }
        }
      }
      return { integrityOk: true, compatibleArch: true, error: null };
    }

    if (process.platform === 'linux') {
      if (header[0] === 0x7f && header[1] === 0x45 && header[2] === 0x4c && header[3] === 0x46) {
        const eMachine = bytesRead >= 20 ? header.readUInt16LE(18) : 0;
        if (process.arch === 'x64' && eMachine !== 0x3e && eMachine !== 0x03) {
          return {
            integrityOk: true,
            compatibleArch: false,
            error: `Binário ELF incompatível com x64 (e_machine=0x${eMachine.toString(16)}).`,
          };
        }
        if (process.arch === 'arm64' && eMachine !== 0xb7) {
          return {
            integrityOk: true,
            compatibleArch: false,
            error: `Binário ELF incompatível com arm64 (e_machine=0x${eMachine.toString(16)}).`,
          };
        }
        return { integrityOk: true, compatibleArch: true, error: null };
      }
      return {
        integrityOk: false,
        compatibleArch: false,
        error: 'Arquivo não possui cabeçalho ELF válido para Linux.',
      };
    }

    if (process.platform === 'darwin') {
      const magicBE = header.readUInt32BE(0);
      const isMachO =
        magicBE === 0xfeedface ||
        magicBE === 0xfeedfacf ||
        magicBE === 0xcafebabe ||
        magicBE === 0xcefaedfe ||
        magicBE === 0xcffaedfe;
      if (!isMachO) {
        return {
          integrityOk: false,
          compatibleArch: false,
          error: 'Arquivo não possui cabeçalho Mach-O válido para macOS.',
        };
      }
      return { integrityOk: true, compatibleArch: true, error: null };
    }

    return { integrityOk: true, compatibleArch: true, error: null };
  } catch (err) {
    return {
      integrityOk: false,
      compatibleArch: false,
      error: (err as Error).message || 'Falha ao inspecionar arquivo binário.',
    };
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore
      }
    }
  }
}

async function inspectCandidate(
  input: CandidateInput,
  expectedBinary: 'ffmpeg' | 'ffprobe',
  safeCwd: string
): Promise<FfmpegCandidateCheck> {
  const cleaned = cleanUserPath(input.rawPath);
  const absPath = path.resolve(cleaned);

  if (!fs.existsSync(absPath)) {
    return {
      priority: input.priority,
      label: input.label,
      path: absPath,
      exists: false,
      isFile: false,
      executable: false,
      integrityOk: false,
      compatibleArch: false,
      version: null,
      ok: false,
      error: 'Arquivo não encontrado no caminho informado.',
    };
  }

  let isFile = false;
  try {
    isFile = fs.statSync(absPath).isFile();
  } catch {
    isFile = false;
  }

  if (!isFile) {
    return {
      priority: input.priority,
      label: input.label,
      path: absPath,
      exists: true,
      isFile: false,
      executable: false,
      integrityOk: false,
      compatibleArch: false,
      version: null,
      ok: false,
      error: 'O caminho aponta para uma pasta, e não para o executável.',
    };
  }

  let executable = false;
  try {
    fs.accessSync(
      absPath,
      process.platform === 'win32' ? fs.constants.R_OK : fs.constants.X_OK
    );
    executable = true;
  } catch {
    executable = false;
  }

  const binCheck = verifyBinaryFormatAndArch(absPath);
  if (!executable) {
    return {
      priority: input.priority,
      label: input.label,
      path: absPath,
      exists: true,
      isFile: true,
      executable: false,
      integrityOk: binCheck.integrityOk,
      compatibleArch: binCheck.compatibleArch,
      version: null,
      ok: false,
      error: 'Sem permissão de execução no arquivo.',
    };
  }

  if (!binCheck.integrityOk || !binCheck.compatibleArch) {
    return {
      priority: input.priority,
      label: input.label,
      path: absPath,
      exists: true,
      isFile: true,
      executable: true,
      integrityOk: binCheck.integrityOk,
      compatibleArch: binCheck.compatibleArch,
      version: null,
      ok: false,
      error: binCheck.error || 'Executável incompatível com a plataforma atual.',
    };
  }

  try {
    const { stdout, stderr } = await execFilePromise(absPath, ['-version'], {
      cwd: safeCwd,
      timeout: 8000,
    });
    const firstLine = (stdout || stderr || '')
      .split(/\r?\n/)
      .map((l) => l.trim())
      .find(Boolean);
    if (!firstLine || !firstLine.toLowerCase().includes(expectedBinary)) {
      return {
        priority: input.priority,
        label: input.label,
        path: absPath,
        exists: true,
        isFile: true,
        executable: true,
        integrityOk: false,
        compatibleArch: true,
        version: firstLine || null,
        ok: false,
        error: `Resposta inesperada de "${absPath} -version": ${firstLine || 'saída vazia'}.`,
      };
    }

    return {
      priority: input.priority,
      label: input.label,
      path: absPath,
      exists: true,
      isFile: true,
      executable: true,
      integrityOk: true,
      compatibleArch: true,
      version: firstLine,
      ok: true,
      error: null,
    };
  } catch (err) {
    const errObj = err as NodeJS.ErrnoException & { stderr?: string };
    return {
      priority: input.priority,
      label: input.label,
      path: absPath,
      exists: true,
      isFile: true,
      executable: true,
      integrityOk: false,
      compatibleArch: true,
      version: null,
      ok: false,
      error:
        errObj.code === 'ENOENT'
          ? `Falha ENOENT ao iniciar ${absPath} (verifique dependências ou diretório de trabalho).`
          : `Falha ao executar "-version" (${errObj.code || 'erro'}): ${errObj.message}`,
    };
  }
}

async function locateFromSystemPath(
  binaryName: 'ffmpeg' | 'ffprobe',
  safeCwd: string
): Promise<string[]> {
  const isWin = process.platform === 'win32';
  const exeName = isWin ? `${binaryName}.exe` : binaryName;
  const results: string[] = [];

  try {
    const locator = isWin ? 'where.exe' : 'which';
    const args = isWin ? [binaryName] : ['-a', binaryName];
    const { stdout } = await execFilePromise(locator, args, {
      cwd: safeCwd,
      timeout: 4000,
    });
    for (const line of stdout.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (trimmed && path.isAbsolute(trimmed)) {
        results.push(trimmed);
      }
    }
  } catch {
    // Fallback to scanning PATH manually
  }

  const rawPath = process.env.PATH || '';
  for (const dir of rawPath.split(path.delimiter)) {
    const cleanDir = cleanUserPath(dir);
    if (!cleanDir) continue;
    const candidate = path.join(cleanDir, exeName);
    results.push(candidate);
  }

  return Array.from(new Set(results.map((p) => path.resolve(p))));
}

function collectBundledCandidates(
  binaryName: 'ffmpeg' | 'ffprobe',
  resourcesPath: string | null
): string[] {
  const exeName = process.platform === 'win32' ? `${binaryName}.exe` : binaryName;
  const roots = new Set<string>();
  const out: string[] = [];

  if (resourcesPath) roots.add(resourcesPath);
  roots.add(process.cwd());
  roots.add(path.dirname(process.execPath));
  roots.add(path.resolve(process.cwd(), 'resources'));

  for (const root of roots) {
    out.push(
      path.join(root, 'bin', exeName),
      path.join(root, 'ffmpeg', exeName),
      path.join(root, 'ffmpeg', 'bin', exeName),
      path.join(root, 'vendor', 'ffmpeg', 'bin', exeName),
      path.join(root, 'data', 'bin', exeName),
      path.join(root, exeName)
    );
  }

  return Array.from(new Set(out.map((p) => path.resolve(p))));
}

function collectSystemFallbackCandidates(binaryName: 'ffmpeg' | 'ffprobe'): string[] {
  const exeName = process.platform === 'win32' ? `${binaryName}.exe` : binaryName;
  if (process.platform === 'win32') {
    const candidates = [
      path.join('C:', 'VozDeEpona', 'bin', exeName),
      path.join('C:', 'Program Files', 'VozDeEpona', 'bin', exeName),
      path.join('C:', 'Program Files', 'ffmpeg', 'bin', exeName),
      path.join('C:', 'ffmpeg', 'bin', exeName),
      path.join('C:', 'ProgramData', 'chocolatey', 'bin', exeName),
    ];
    if (process.env.LOCALAPPDATA) {
      candidates.push(path.join(process.env.LOCALAPPDATA, 'VozDeEpona', 'bin', exeName));
      candidates.push(path.join(process.env.LOCALAPPDATA, 'Microsoft', 'WinGet', 'Links', exeName));
    }
    if (process.env.ProgramFiles) {
      candidates.push(path.join(process.env.ProgramFiles, 'VozDeEpona', 'bin', exeName));
      candidates.push(path.join(process.env.ProgramFiles, 'ffmpeg', 'bin', exeName));
    }
    return Array.from(new Set(candidates.map((p) => path.resolve(p))));
  }

  return [
    `/usr/bin/${exeName}`,
    `/usr/local/bin/${exeName}`,
    `/opt/homebrew/bin/${exeName}`,
    `/snap/bin/${exeName}`,
    `/home/linuxbrew/.linuxbrew/bin/${exeName}`,
  ];
}

function resolveMaybeDirectoryToBinary(
  rawInput: string,
  binaryName: 'ffmpeg' | 'ffprobe'
): string {
  const cleaned = cleanUserPath(rawInput);
  if (!cleaned) return cleaned;
  const resolved = path.resolve(cleaned);
  try {
    if (fs.existsSync(resolved) && fs.statSync(resolved).isDirectory()) {
      const exeName = process.platform === 'win32' ? `${binaryName}.exe` : binaryName;
      const direct = path.join(resolved, exeName);
      if (fs.existsSync(direct)) return direct;
      const inBin = path.join(resolved, 'bin', exeName);
      if (fs.existsSync(inBin)) return inBin;
      return direct;
    }
  } catch {
    // ignore stat error
  }
  return resolved;
}

function buildInstallGuidance(isWindows: boolean, isCloud: boolean): string[] {
  if (isWindows) {
    return [
      'Copie o executável verdadeiro ffmpeg.exe (e ffprobe.exe) para a pasta empacotada do Voz de Epona (ex.: C:\\VozDeEpona\\bin\\ffmpeg.exe).',
      'Ou defina FFMPEG_PATH com o caminho absoluto completo até ffmpeg.exe.',
      'Ou informe o caminho exato no campo "Configurar caminho do executável" abaixo e clique em Verificar.',
    ];
  }
  if (isCloud) {
    return [
      'Este servidor em nuvem executa o FFmpeg diretamente no container/host do aplicativo.',
      'Instale o pacote ffmpeg no ambiente do servidor (ex.: apt-get install -y ffmpeg) ou configure FFMPEG_PATH para o executável absoluto.',
    ];
  }
  return [
    'Instale o FFmpeg no sistema operacional (ex.: sudo apt install ffmpeg ou brew install ffmpeg) e clique em "Detectar e recuperar automaticamente".',
    'Ou configure o caminho absoluto do executável FFmpeg no painel abaixo.',
  ];
}

function getSourceLabel(priority: FfmpegSourcePriority): string {
  switch (priority) {
    case 'app_config':
      return 'Caminho configurado pelo Voz de Epona';
    case 'env':
      return 'Variável de ambiente (FFMPEG_PATH)';
    case 'bundled':
      return 'FFmpeg empacotado junto ao aplicativo';
    case 'path':
      return 'PATH do sistema operacional';
    case 'system_fallback':
      return 'Caminho padrão do administrador / sistema';
    default:
      return 'Não localizado';
  }
}

export async function runFfmpegDiagnosticScan(
  options?: { persist?: boolean }
): Promise<FfmpegDiagnosticSnapshot> {
  const envProfile = getRuntimeEnvironmentProfile();
  const safeCwdInfo = resolveSafeWorkingDirectory();
  const settings = store.getFfmpegSettings();
  const nowIso = new Date().toISOString();

  if (testOverride?.mode === 'force_missing') {
    const msg =
      testOverride.reason ||
      'Simulação controlada de ausência do FFmpeg (spawn ffmpeg ENOENT).';
    const snap: FfmpegDiagnosticSnapshot = {
      found: false,
      ffprobeFound: false,
      executablePath: null,
      ffprobePath: null,
      configuredPath: settings.configuredPath,
      version: null,
      ffprobeVersion: null,
      sourcePriority: 'none',
      sourceLabel: 'Não localizado',
      runtimeEnvironment: envProfile,
      compatible: false,
      integrityOk: false,
      executablePermissionOk: false,
      cwdValid: safeCwdInfo.valid,
      workingDirectory: safeCwdInfo.cwd,
      verificationStatus: 'missing',
      lastError: msg,
      lastErrorCode: 'FFMPEG_ENOENT',
      lastCheckedAt: nowIso,
      checkedCandidates: [],
      installGuidance: buildInstallGuidance(envProfile.isWindows, envProfile.isCloud),
    };
    cachedSnapshot = snap;
    lastScanTimestamp = Date.now();
    return snap;
  }

  const candidateQueue: CandidateInput[] = [];
  const seenPaths = new Set<string>();
  const pushCandidate = (priority: FfmpegSourcePriority, label: string, rawPath: string | null | undefined) => {
    if (!rawPath || !rawPath.trim()) return;
    const resolved = resolveMaybeDirectoryToBinary(rawPath, 'ffmpeg');
    const key = process.platform === 'win32' ? resolved.toLowerCase() : resolved;
    if (seenPaths.has(key)) return;
    seenPaths.add(key);
    candidateQueue.push({ priority, label, rawPath: resolved });
  };

  if (testOverride?.mode === 'custom_path' && testOverride.customFfmpegPath) {
    pushCandidate('app_config', 'Caminho configurado (teste)', testOverride.customFfmpegPath);
  }

  // 1. Caminho configurado pelo próprio aplicativo
  if (settings.configuredPath) {
    pushCandidate('app_config', getSourceLabel('app_config'), settings.configuredPath);
  }

  // 2. Variável de ambiente FFMPEG_PATH
  pushCandidate('env', getSourceLabel('env'), process.env.FFMPEG_PATH);
  pushCandidate('env', 'Variável EPONA_FFMPEG_PATH', process.env.EPONA_FFMPEG_PATH);

  // 3. FFmpeg empacotado junto ao Voz de Epona
  for (const bundledPath of collectBundledCandidates('ffmpeg', envProfile.resourcesPath)) {
    pushCandidate('bundled', getSourceLabel('bundled'), bundledPath);
  }

  // 4. Instalação disponível no PATH do sistema
  const pathCandidates = await locateFromSystemPath('ffmpeg', safeCwdInfo.cwd);
  for (const p of pathCandidates) {
    pushCandidate('path', getSourceLabel('path'), p);
  }

  // 5. Caminho padrão configurado pelo administrador / sistema
  for (const sysPath of collectSystemFallbackCandidates('ffmpeg')) {
    pushCandidate('system_fallback', getSourceLabel('system_fallback'), sysPath);
  }

  const checkedCandidates: FfmpegCandidateCheck[] = [];
  let winner: FfmpegCandidateCheck | null = null;

  for (const candidate of candidateQueue) {
    const res = await inspectCandidate(candidate, 'ffmpeg', safeCwdInfo.cwd);
    checkedCandidates.push(res);
    if (res.ok) {
      winner = res;
      break;
    }
  }

  // Resolve ffprobe (prefer sibling in same folder as verified ffmpeg)
  let ffprobeWinner: FfmpegCandidateCheck | null = null;
  const ffprobeQueue: CandidateInput[] = [];
  const seenProbe = new Set<string>();
  const pushProbe = (priority: FfmpegSourcePriority, label: string, rawPath: string | null | undefined) => {
    if (!rawPath || !rawPath.trim()) return;
    const resolved = resolveMaybeDirectoryToBinary(rawPath, 'ffprobe');
    const key = process.platform === 'win32' ? resolved.toLowerCase() : resolved;
    if (seenProbe.has(key)) return;
    seenProbe.add(key);
    ffprobeQueue.push({ priority, label, rawPath: resolved });
  };

  if (testOverride?.mode === 'custom_path' && testOverride.customFfprobePath) {
    pushProbe('app_config', 'FFprobe configurado (teste)', testOverride.customFfprobePath);
  }
  if (settings.configuredFfprobePath) {
    pushProbe('app_config', 'FFprobe configurado pelo app', settings.configuredFfprobePath);
  }
  if (winner) {
    const probeExe = process.platform === 'win32' ? 'ffprobe.exe' : 'ffprobe';
    pushProbe(winner.priority, 'FFprobe ao lado do FFmpeg localizado', path.join(path.dirname(winner.path), probeExe));
  }
  pushProbe('env', 'Variável FFPROBE_PATH', process.env.FFPROBE_PATH);
  for (const b of collectBundledCandidates('ffprobe', envProfile.resourcesPath)) {
    pushProbe('bundled', getSourceLabel('bundled'), b);
  }
  for (const p of await locateFromSystemPath('ffprobe', safeCwdInfo.cwd)) {
    pushProbe('path', getSourceLabel('path'), p);
  }
  for (const s of collectSystemFallbackCandidates('ffprobe')) {
    pushProbe('system_fallback', getSourceLabel('system_fallback'), s);
  }

  for (const pc of ffprobeQueue) {
    const res = await inspectCandidate(pc, 'ffprobe', safeCwdInfo.cwd);
    if (res.ok) {
      ffprobeWinner = res;
      break;
    }
  }

  const firstFailure = checkedCandidates.find((c) => c.exists && !c.ok) ?? checkedCandidates[0];
  let verificationStatus: FfmpegDiagnosticSnapshot['verificationStatus'] = 'verified';
  let lastError: string | null = null;
  let lastErrorCode: string | null = null;

  if (!winner) {
    const hasIncompatible = checkedCandidates.some(
      (c) => c.exists && (!c.compatibleArch || !c.integrityOk)
    );
    verificationStatus = hasIncompatible
      ? 'incompatible'
      : checkedCandidates.some((c) => c.exists)
        ? 'error'
        : 'missing';
    lastErrorCode = 'FFMPEG_ENOENT';
    lastError =
      firstFailure?.error ||
      'Executável FFmpeg não encontrado em nenhuma das 5 prioridades (configuração do app, FFMPEG_PATH, pacote local, PATH ou caminhos do sistema).';
  } else {
    // Sync process.env.FFMPEG_PATH when resolved so child helpers can inspect the true executable path
    process.env.FFMPEG_PATH = winner.path;
    if (ffprobeWinner) {
      process.env.FFPROBE_PATH = ffprobeWinner.path;
    }
  }

  const snapshot: FfmpegDiagnosticSnapshot = {
    found: Boolean(winner),
    ffprobeFound: Boolean(ffprobeWinner),
    executablePath: winner?.path ?? null,
    ffprobePath: ffprobeWinner?.path ?? null,
    configuredPath: settings.configuredPath,
    version: winner?.version ?? null,
    ffprobeVersion: ffprobeWinner?.version ?? null,
    sourcePriority: winner?.priority ?? 'none',
    sourceLabel: winner ? getSourceLabel(winner.priority) : 'Não localizado',
    runtimeEnvironment: envProfile,
    compatible: winner ? winner.compatibleArch : false,
    integrityOk: winner ? winner.integrityOk : false,
    executablePermissionOk: winner ? winner.executable : false,
    cwdValid: safeCwdInfo.valid,
    workingDirectory: safeCwdInfo.cwd,
    verificationStatus,
    lastError,
    lastErrorCode,
    lastCheckedAt: nowIso,
    checkedCandidates: checkedCandidates.slice(0, 12),
    installGuidance: buildInstallGuidance(envProfile.isWindows, envProfile.isCloud),
  };

  cachedSnapshot = snapshot;
  lastScanTimestamp = Date.now();

  if (options?.persist !== false && !testOverride) {
    try {
      store.saveFfmpegSettings({
        lastVerifiedSnapshot: snapshot,
      });
    } catch {
      // ignore non-fatal DB persistence issue
    }
  }

  return snapshot;
}

export async function initializeFfmpegResolver(): Promise<FfmpegDiagnosticSnapshot> {
  return runFfmpegDiagnosticScan({ persist: true });
}

export async function getFfmpegDiagnostics(forceRefresh = false): Promise<FfmpegDiagnosticSnapshot> {
  const maxAgeMs = 30_000;
  if (
    !forceRefresh &&
    cachedSnapshot &&
    Date.now() - lastScanTimestamp < maxAgeMs &&
    (!cachedSnapshot.executablePath || fs.existsSync(cachedSnapshot.executablePath))
  ) {
    return cachedSnapshot;
  }
  return runFfmpegDiagnosticScan({ persist: true });
}

export async function configureFfmpegPath(
  customPath: string | null
): Promise<FfmpegDiagnosticSnapshot> {
  const normalized =
    customPath && customPath.trim()
      ? resolveMaybeDirectoryToBinary(customPath, 'ffmpeg')
      : null;

  if (normalized) {
    const safeCwd = resolveSafeWorkingDirectory().cwd;
    const probeCheck = await inspectCandidate(
      { priority: 'app_config', label: getSourceLabel('app_config'), rawPath: normalized },
      'ffmpeg',
      safeCwd
    );
    if (!probeCheck.ok) {
      // Persist only if valid OR reject clearly without breaking working config
      throw new Error(
        `O executável informado não passou na verificação real (-version): ${probeCheck.error || normalized}`
      );
    }
    const probeSibling = path.join(
      path.dirname(probeCheck.path),
      process.platform === 'win32' ? 'ffprobe.exe' : 'ffprobe'
    );
    store.saveFfmpegSettings({
      configuredPath: probeCheck.path,
      configuredFfprobePath: fs.existsSync(probeSibling) ? probeSibling : null,
    });
  } else {
    store.saveFfmpegSettings({
      configuredPath: null,
      configuredFfprobePath: null,
    });
  }

  cachedSnapshot = null;
  lastScanTimestamp = 0;
  return runFfmpegDiagnosticScan({ persist: true });
}

export async function recoverFfmpegExecutable(): Promise<FfmpegDiagnosticSnapshot> {
  cachedSnapshot = null;
  lastScanTimestamp = 0;
  const firstScan = await runFfmpegDiagnosticScan({ persist: true });
  if (firstScan.found) {
    return firstScan;
  }

  // If a stale configuredPath prevented fallback to PATH/bundled/system paths, inspect cleanly without stale manual lock?
  // Note: runFfmpegDiagnosticScan already scans all priorities even when configuredPath fails!
  return firstScan;
}

export async function ensureFfmpegReady(): Promise<{
  ffmpegPath: string;
  ffprobePath: string | null;
  snapshot: FfmpegDiagnosticSnapshot;
}> {
  let snap = await getFfmpegDiagnostics(false);
  if (!snap.found || !snap.executablePath || !fs.existsSync(snap.executablePath)) {
    snap = await recoverFfmpegExecutable();
  }
  if (!snap.found || !snap.executablePath) {
    throw new FfmpegUnavailableError('ffmpeg', snap);
  }
  return {
    ffmpegPath: snap.executablePath,
    ffprobePath: snap.ffprobePath,
    snapshot: snap,
  };
}

export async function ensureFfprobeReady(): Promise<{
  ffprobePath: string;
  ffmpegPath: string | null;
  snapshot: FfmpegDiagnosticSnapshot;
}> {
  let snap = await getFfmpegDiagnostics(false);
  if (!snap.ffprobeFound || !snap.ffprobePath || !fs.existsSync(snap.ffprobePath)) {
    snap = await recoverFfmpegExecutable();
  }
  if (!snap.ffprobeFound || !snap.ffprobePath) {
    throw new FfmpegUnavailableError('ffprobe', snap);
  }
  return {
    ffprobePath: snap.ffprobePath,
    ffmpegPath: snap.executablePath,
    snapshot: snap,
  };
}

export async function runFfmpeg(
  args: string[],
  options?: ExecFileOptions & { skipEnsure?: boolean }
): Promise<{ stdout: string; stderr: string; executablePath: string }> {
  const { skipEnsure: _skip, cwd: requestedCwd, ...execOpts } = options ?? {};
  const safeCwd = resolveSafeWorkingDirectory(
    typeof requestedCwd === 'string' ? requestedCwd : undefined
  ).cwd;

  const ready = await ensureFfmpegReady();
  try {
    const res = await execFilePromise(ready.ffmpegPath, args, {
      ...execOpts,
      cwd: safeCwd,
    });
    return { ...res, executablePath: ready.ffmpegPath };
  } catch (err) {
    if (isFfmpegEnoentError(err)) {
      const recovered = await recoverFfmpegExecutable();
      if (recovered.found && recovered.executablePath && recovered.executablePath !== ready.ffmpegPath) {
        const retryRes = await execFilePromise(recovered.executablePath, args, {
          ...execOpts,
          cwd: safeCwd,
        });
        return { ...retryRes, executablePath: recovered.executablePath };
      }
      throw new FfmpegUnavailableError('ffmpeg', recovered);
    }
    throw err;
  }
}

export async function runFfprobe(
  args: string[],
  options?: ExecFileOptions
): Promise<{ stdout: string; stderr: string; executablePath: string }> {
  const { cwd: requestedCwd, ...execOpts } = options ?? {};
  const safeCwd = resolveSafeWorkingDirectory(
    typeof requestedCwd === 'string' ? requestedCwd : undefined
  ).cwd;

  const ready = await ensureFfprobeReady();
  try {
    const res = await execFilePromise(ready.ffprobePath, args, {
      ...execOpts,
      cwd: safeCwd,
    });
    return { ...res, executablePath: ready.ffprobePath };
  } catch (err) {
    if (isFfmpegEnoentError(err)) {
      const recovered = await recoverFfmpegExecutable();
      if (recovered.ffprobeFound && recovered.ffprobePath && recovered.ffprobePath !== ready.ffprobePath) {
        const retryRes = await execFilePromise(recovered.ffprobePath, args, {
          ...execOpts,
          cwd: safeCwd,
        });
        return { ...retryRes, executablePath: recovered.ffprobePath };
      }
      throw new FfmpegUnavailableError('ffprobe', recovered);
    }
    throw err;
  }
}

export async function spawnFfmpegManaged(
  args: string[],
  options?: SpawnOptions
): Promise<{ child: ChildProcess; executablePath: string }> {
  installShutdownHooks();
  const ready = await ensureFfmpegReady();
  const safeCwd = resolveSafeWorkingDirectory(
    typeof options?.cwd === 'string' ? options.cwd : undefined
  ).cwd;

  const child = spawn(ready.ffmpegPath, args, {
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
    ...options,
    cwd: safeCwd,
    shell: false,
  });
  activeChildProcesses.add(child);
  child.once('close', () => activeChildProcesses.delete(child));
  child.once('error', () => activeChildProcesses.delete(child));
  return { child, executablePath: ready.ffmpegPath };
}
