import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { RuntimeEnvironmentProfile, RuntimeEnvironmentType } from '../types.ts';

function isExistingDirectory(dirPath: string | null | undefined): boolean {
  if (!dirPath || typeof dirPath !== 'string') return false;
  try {
    return fs.existsSync(dirPath) && fs.statSync(dirPath).isDirectory();
  } catch {
    return false;
  }
}

export function resolveSafeWorkingDirectory(preferredCwd?: string): {
  cwd: string;
  valid: boolean;
} {
  const candidates = [
    preferredCwd,
    process.cwd(),
    path.dirname(process.execPath),
    os.tmpdir(),
    process.platform === 'win32' ? 'C:\\' : '/',
  ].filter((c): c is string => Boolean(c && c.trim()));

  for (const candidate of candidates) {
    const resolved = path.resolve(candidate);
    if (isExistingDirectory(resolved)) {
      return {
        cwd: resolved,
        valid: !preferredCwd || path.resolve(preferredCwd) === resolved,
      };
    }
  }

  return {
    cwd: process.platform === 'win32' ? 'C:\\' : '/',
    valid: false,
  };
}

export function getRuntimeEnvironmentProfile(): RuntimeEnvironmentProfile {
  const procWithResources = process as NodeJS.Process & { resourcesPath?: string };
  const isWindows = process.platform === 'win32';
  const isElectron = Boolean(
    (process.versions as Record<string, string | undefined>).electron ||
      process.env.ELECTRON_RUN_AS_NODE ||
      procWithResources.resourcesPath
  );
  const isCloud = Boolean(
    process.env.K_SERVICE ||
      process.env.CLOUD_RUN_JOB ||
      process.env.RAILWAY_ENVIRONMENT ||
      process.env.RENDER ||
      process.env.FLY_APP_NAME ||
      process.env.VERCEL ||
      process.env.HEROKU_APP_NAME ||
      process.env.DYNO
  );

  let environmentType: RuntimeEnvironmentType = 'local_server';
  if (isElectron) {
    environmentType = 'electron_desktop';
  } else if (isWindows && !isCloud) {
    environmentType = 'windows_installed';
  } else if (isCloud) {
    environmentType = 'cloud_server';
  }

  const processingMode: RuntimeEnvironmentProfile['processingMode'] =
    environmentType === 'cloud_server' ? 'cloud_server' : 'local_native';

  const resourcesPath =
    typeof procWithResources.resourcesPath === 'string' &&
    isExistingDirectory(procWithResources.resourcesPath)
      ? path.resolve(procWithResources.resourcesPath)
      : null;

  const cwdCheck = resolveSafeWorkingDirectory();

  const description =
    environmentType === 'electron_desktop'
      ? 'Aplicativo desktop instalado (Electron) com prioridade para armazenamento, WAV/Piper e FFmpeg locais.'
      : environmentType === 'windows_installed'
        ? 'Execução local instalada no Windows com acesso direto a volumes, WAV/Piper e ffmpeg.exe.'
        : environmentType === 'cloud_server'
          ? 'Servidor web público em nuvem: processamento pesado e FFmpeg executam no servidor; arquivos do navegador permanecem isolados.'
          : 'Servidor local Node.js com suporte direto a FFmpeg, Piper e armazenamento em disco.';

  return {
    environmentType,
    processingMode,
    platform: process.platform,
    arch: process.arch,
    isElectron,
    isWindows,
    isCloud,
    resourcesPath,
    workingDirectory: cwdCheck.cwd,
    workingDirectoryValid: cwdCheck.valid,
    supportsNativeFsSelection: isElectron || !isCloud,
    supportsLocalBinaries: true,
    description,
  };
}
