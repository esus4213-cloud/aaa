import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import {
  getEffectiveAdaptiveWorkerCount,
  readChildProcessRssBytes,
  recordPipelineStageTiming,
} from '../../performance/ultraPerformanceEngine.ts';
import type { PiperSynthesisParams } from './types.ts';

export interface PiperWorkerInfo {
  id: string;
  pid: number | undefined;
  modelPath: string;
  poolKey: string;
  busy: boolean;
  ready: boolean;
  requestsServed: number;
  modelLoadMs: number;
  rssBytes: number | null;
  createdAtMs: number;
  lastUsedAtMs: number;
}

export interface PiperWorkerPoolSnapshot {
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
  workers: PiperWorkerInfo[];
}

interface PendingTask {
  outputFile: string;
  resolve: (outputPath: string) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
  signal?: AbortSignal;
  onAbort?: () => void;
}

interface PersistentWorker {
  id: string;
  poolKey: string;
  modelPath: string;
  args: string[];
  binPath: string;
  child: ChildProcessWithoutNullStreams;
  rl: readline.Interface;
  busy: boolean;
  closed: boolean;
  pending: PendingTask[];
  requestsServed: number;
  modelLoadMs: number;
  createdAtMs: number;
  lastUsedAtMs: number;
  stderrTail: string;
  waitersCount: number;
}

const IDLE_TTL_MS = 90_000;
const REQUEST_TIMEOUT_MS = 120_000;

function buildPoolKey(binPath: string, modelPath: string, params?: PiperSynthesisParams): string {
  const clamp = (v: number, min: number, max: number) =>
    Math.max(min, Math.min(max, v));
  const payload = [
    binPath,
    modelPath,
    typeof params?.lengthScale === 'number' && Number.isFinite(params.lengthScale)
      ? clamp(params.lengthScale, 0.72, 1.4).toFixed(3)
      : 'd',
    typeof params?.noiseScale === 'number' && Number.isFinite(params.noiseScale)
      ? clamp(params.noiseScale, 0.35, 0.92).toFixed(3)
      : 'd',
    typeof params?.noiseW === 'number' && Number.isFinite(params.noiseW)
      ? clamp(params.noiseW, 0.4, 1.0).toFixed(3)
      : 'd',
    typeof params?.sentenceSilence === 'number' && Number.isFinite(params.sentenceSilence)
      ? clamp(params.sentenceSilence, 0.1, 1.0).toFixed(2)
      : 'd',
    typeof params?.speakerId === 'number' && params.speakerId >= 0
      ? String(Math.floor(params.speakerId))
      : 'd',
  ].join('|');
  return crypto.createHash('sha1').update(payload).digest('hex').slice(0, 16);
}

function buildWorkerArgs(
  modelPath: string,
  extraArgs: string[]
): string[] {
  return ['--model', modelPath, '--json-input', ...extraArgs];
}

export class PiperWorkerPool {
  private workers: PersistentWorker[] = [];
  private waitQueue: Array<{
    poolKey: string;
    resolve: (w: PersistentWorker) => void;
    reject: (err: Error) => void;
  }> = [];
  private jsonInputSupported = true;
  private totalRequestsServed = 0;
  private totalColdStarts = 0;
  private totalRestarts = 0;
  private totalFallbackToOneShot = 0;
  private idleTimer: ReturnType<typeof setInterval> | null = null;
  private maxWorkersOverride: number | null = null;

  constructor() {
    this.startIdleSweep();
  }

  setMaxWorkersOverride(max: number | null): void {
    this.maxWorkersOverride = max && max >= 1 ? Math.min(8, Math.floor(max)) : null;
  }

  private getTargetMaxWorkers(): number {
    if (this.maxWorkersOverride !== null) return this.maxWorkersOverride;
    return getEffectiveAdaptiveWorkerCount(true);
  }

  private startIdleSweep(): void {
    if (this.idleTimer) return;
    this.idleTimer = setInterval(() => {
      const now = Date.now();
      const targetMax = this.getTargetMaxWorkers();
      let idx = 0;
      for (const w of [...this.workers]) {
        idx++;
        if (w.closed || w.busy) continue;
        const idleTooLong = now - w.lastUsedAtMs > IDLE_TTL_MS;
        const overCap = idx > targetMax;
        if (idleTooLong || overCap) {
          this.disposeWorker(w);
        }
      }
    }, 15_000);
    if (typeof this.idleTimer.unref === 'function') {
      this.idleTimer.unref();
    }
  }

  private disposeWorker(w: PersistentWorker): void {
    if (w.closed) return;
    w.closed = true;
    this.workers = this.workers.filter((item) => item !== w);
    try {
      w.rl.close();
    } catch {
      // ignore
    }
    try {
      w.child.stdin.end();
    } catch {
      // ignore
    }
    const failErr = new Error(
      `Trabalhador Piper encerrado (${w.stderrTail.trim().slice(-200) || 'sem detalhe'}).`
    );
    while (w.pending.length > 0) {
      const task = w.pending.shift()!;
      clearTimeout(task.timer);
      if (task.signal && task.onAbort) {
        task.signal.removeEventListener('abort', task.onAbort);
      }
      task.reject(failErr);
    }
    try {
      if (!w.child.killed) {
        w.child.kill('SIGTERM');
        setTimeout(() => {
          try {
            if (!w.child.killed) w.child.kill('SIGKILL');
          } catch {
            // ignore
          }
        }, 1200).unref();
      }
    } catch {
      // ignore
    }
  }

  private spawnWorker(
    binPath: string,
    modelPath: string,
    poolKey: string,
    extraArgs: string[]
  ): PersistentWorker {
    const args = buildWorkerArgs(modelPath, extraArgs);
    const child = spawn(binPath, args, {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: process.env,
    });
    const rl = readline.createInterface({ input: child.stdout });
    const now = Date.now();
    const w: PersistentWorker = {
      id: `piper_w_${crypto.randomBytes(3).toString('hex')}`,
      poolKey,
      modelPath,
      args,
      binPath,
      child,
      rl,
      busy: false,
      closed: false,
      pending: [],
      requestsServed: 0,
      modelLoadMs: 0,
      createdAtMs: now,
      lastUsedAtMs: now,
      stderrTail: '',
      waitersCount: 0,
    };

    child.stderr.on('data', (chunk) => {
      const txt = chunk.toString('utf8');
      w.stderrTail = (w.stderrTail + txt).slice(-600);
    });

    rl.on('line', (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      const task = w.pending.shift();
      if (!task) return;
      clearTimeout(task.timer);
      if (task.signal && task.onAbort) {
        task.signal.removeEventListener('abort', task.onAbort);
      }
      if (w.requestsServed === 0) {
        w.modelLoadMs = Math.max(0, Date.now() - w.createdAtMs);
      }
      w.requestsServed++;
      w.lastUsedAtMs = Date.now();
      this.totalRequestsServed++;
      task.resolve(trimmed);
    });

    const onExit = (code?: number | null) => {
      const wasBusy = w.pending.length > 0;
      if (wasBusy) this.totalRestarts++;
      if (
        code &&
        code !== 0 &&
        /unknown option|unrecognized|json-input/i.test(w.stderrTail)
      ) {
        this.jsonInputSupported = false;
      }
      this.disposeWorker(w);
      this.pumpWaitQueue();
    };

    child.on('error', () => onExit(1));
    child.on('close', (code) => onExit(code));

    this.workers.push(w);
    this.totalColdStarts++;
    return w;
  }

  private pumpWaitQueue(): void {
    if (this.waitQueue.length === 0) return;
    for (let i = 0; i < this.waitQueue.length; ) {
      const waiter = this.waitQueue[i];
      const idle = this.workers.find(
        (w) => !w.closed && !w.busy && w.poolKey === waiter.poolKey
      );
      if (idle) {
        idle.busy = true;
        idle.lastUsedAtMs = Date.now();
        this.waitQueue.splice(i, 1);
        waiter.resolve(idle);
      } else {
        i++;
      }
    }
  }

  private async acquireWorker(
    binPath: string,
    modelPath: string,
    poolKey: string,
    extraArgs: string[],
    signal?: AbortSignal
  ): Promise<PersistentWorker> {
    if (signal?.aborted) {
      throw new Error('Síntese Piper cancelada antes de obter trabalhador.');
    }

    // 1. Reuse an idle warm worker matching the exact model + params
    const idleSame = this.workers.find(
      (w) => !w.closed && !w.busy && w.poolKey === poolKey
    );
    if (idleSame) {
      idleSame.busy = true;
      idleSame.lastUsedAtMs = Date.now();
      return idleSame;
    }

    const maxWorkers = this.getTargetMaxWorkers();

    // 2. If under worker cap, spawn a fresh persistent worker immediately
    if (this.workers.filter((w) => !w.closed).length < maxWorkers) {
      const created = this.spawnWorker(binPath, modelPath, poolKey, extraArgs);
      created.busy = true;
      return created;
    }

    // 3. Evict an idle worker with a different model/params to respect RAM cap
    const idleOther = this.workers
      .filter((w) => !w.closed && !w.busy && w.poolKey !== poolKey)
      .sort((a, b) => a.lastUsedAtMs - b.lastUsedAtMs)[0];
    if (idleOther) {
      this.disposeWorker(idleOther);
      const created = this.spawnWorker(binPath, modelPath, poolKey, extraArgs);
      created.busy = true;
      return created;
    }

    // 4. Otherwise wait cleanly for an active worker matching this key (or retry slot)
    return new Promise<PersistentWorker>((resolve, reject) => {
      const entry = { poolKey, resolve, reject };
      this.waitQueue.push(entry);

      const onAbort = () => {
        this.waitQueue = this.waitQueue.filter((q) => q !== entry);
        reject(new Error('Síntese Piper cancelada na fila de trabalhadores.'));
      };
      if (signal) {
        signal.addEventListener('abort', onAbort, { once: true });
        const origResolve = entry.resolve;
        entry.resolve = (w) => {
          signal.removeEventListener('abort', onAbort);
          origResolve(w);
        };
      }
    });
  }

  private releaseWorker(w: PersistentWorker): void {
    w.busy = false;
    w.lastUsedAtMs = Date.now();
    this.pumpWaitQueue();

    // If another key is waiting and no matching workers remain, reclaim this idle slot
    if (this.waitQueue.length > 0 && !this.workers.some((x) => !x.closed && x.busy && x.poolKey !== w.poolKey)) {
      const next = this.waitQueue.shift();
      if (next && next.poolKey !== w.poolKey) {
        this.disposeWorker(w);
        next.reject(new Error('__REACQUIRE_SLOT__'));
      }
    }
  }

  recordFallback(): void {
    this.totalFallbackToOneShot++;
  }

  isJsonInputSupported(): boolean {
    return this.jsonInputSupported;
  }

  async synthesizeToFile(params: {
    binPath: string;
    modelPath: string;
    outputFile: string;
    text: string;
    extraArgs: string[];
    piperParams?: PiperSynthesisParams;
    signal?: AbortSignal;
  }): Promise<{ outputFile: string; workerId: string; reusedModel: boolean }> {
    const poolKey = buildPoolKey(params.binPath, params.modelPath, params.piperParams);

    let worker: PersistentWorker | null = null;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        worker = await this.acquireWorker(
          params.binPath,
          params.modelPath,
          poolKey,
          params.extraArgs,
          params.signal
        );
        break;
      } catch (err) {
        if ((err as Error).message === '__REACQUIRE_SLOT__') {
          continue;
        }
        throw err;
      }
    }

    if (!worker) {
      throw new Error('Não foi possível alocar um trabalhador Piper persistente.');
    }

    const reusedModel = worker.requestsServed > 0;
    const synthT0 = performance.now();

    try {
      const jsonLine = JSON.stringify({
        text: params.text.replace(/\r?\n/g, ' '),
        output_file: params.outputFile,
      });

      await new Promise<void>((resolve, reject) => {
        const task: PendingTask = {
          outputFile: params.outputFile,
          resolve: () => resolve(),
          reject,
          timer: setTimeout(() => {
            this.disposeWorker(worker!);
            reject(new Error('Tempo limite excedido no trabalhador Piper persistente.'));
          }, REQUEST_TIMEOUT_MS),
          signal: params.signal,
        };

        if (params.signal) {
          task.onAbort = () => {
            this.disposeWorker(worker!);
            reject(new Error('Síntese Piper interrompida pelo usuário.'));
          };
          if (params.signal.aborted) {
            task.onAbort();
            return;
          }
          params.signal.addEventListener('abort', task.onAbort, { once: true });
        }

        worker!.pending.push(task);
        try {
          worker!.child.stdin.write(`${jsonLine}\n`, 'utf8');
        } catch (writeErr) {
          clearTimeout(task.timer);
          worker!.pending.pop();
          this.disposeWorker(worker!);
          reject(writeErr as Error);
        }
      });

      const elapsedMs = performance.now() - synthT0;
      recordPipelineStageTiming('piper_synth', elapsedMs);

      if (!fs.existsSync(params.outputFile) || fs.statSync(params.outputFile).size <= 44) {
        throw new Error('Trabalhador Piper não gravou WAV válido no destino.');
      }

      return {
        outputFile: params.outputFile,
        workerId: worker.id,
        reusedModel,
      };
    } finally {
      if (!worker.closed) {
        this.releaseWorker(worker);
      }
    }
  }

  getSnapshot(): PiperWorkerPoolSnapshot {
    const alive = this.workers.filter((w) => !w.closed);
    let totalPoolRssBytes = 0;
    const workersInfo: PiperWorkerInfo[] = alive.map((w) => {
      const rss = readChildProcessRssBytes(w.child.pid);
      if (rss) totalPoolRssBytes += rss;
      return {
        id: w.id,
        pid: w.child.pid,
        modelPath: path.basename(w.modelPath),
        poolKey: w.poolKey,
        busy: w.busy,
        ready: w.requestsServed > 0,
        requestsServed: w.requestsServed,
        modelLoadMs: w.modelLoadMs,
        rssBytes: rss,
        createdAtMs: w.createdAtMs,
        lastUsedAtMs: w.lastUsedAtMs,
      };
    });

    return {
      enabled: true,
      activeWorkers: alive.length,
      busyWorkers: alive.filter((w) => w.busy).length,
      maxWorkersTarget: this.getTargetMaxWorkers(),
      totalPoolRssBytes,
      totalRequestsServed: this.totalRequestsServed,
      totalColdStarts: this.totalColdStarts,
      totalRestarts: this.totalRestarts,
      totalFallbackToOneShot: this.totalFallbackToOneShot,
      jsonInputSupported: this.jsonInputSupported,
      workers: workersInfo,
    };
  }

  async shutdownAll(): Promise<void> {
    const list = [...this.workers];
    this.workers = [];
    for (const w of list) {
      this.disposeWorker(w);
    }
  }

  async destroy(): Promise<void> {
    if (this.idleTimer) {
      clearInterval(this.idleTimer);
      this.idleTimer = null;
    }
    await this.shutdownAll();
  }
}

export const piperWorkerPool = new PiperWorkerPool();

// Ensure child Piper processes are cleaned up cleanly on exit
process.once('exit', () => {
  void piperWorkerPool.shutdownAll();
});
