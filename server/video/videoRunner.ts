import fs from 'node:fs';
import path from 'node:path';
import { getVideoDir, getVideosRootDir, store } from '../db.ts';
import { getFfmpegDiagnostics, isFfmpegEnoentError } from '../media/ffmpegResolver.ts';
import {
  getVideoCapabilities,
  probeAudioDurationSec,
  renderStaticCoverVideo,
} from './ffmpegEngine.ts';
import { generateBookSubtitles } from './subtitleGenerator.ts';

class VideoRunner {
  private activeVideoId: string | null = null;
  private activeAbortController: AbortController | null = null;
  private queuedIds: string[] = [];
  private isDraining = false;

  enqueue(videoId: string): void {
    const record = store.getVideoJob(videoId);
    if (!record) return;
    if (this.activeVideoId === videoId || this.queuedIds.includes(videoId)) return;

    this.queuedIds.push(videoId);
    void this.drainQueue();
  }

  cancel(videoId: string): boolean {
    const idx = this.queuedIds.indexOf(videoId);
    if (idx !== -1) {
      this.queuedIds.splice(idx, 1);
      store.updateVideoJob(videoId, {
        status: 'cancelled',
        errorCode: 'CANCELLED_BY_USER',
        errorMessage: 'Renderização de vídeo cancelada pelo usuário. O audiolivro original permanece intacto.',
      });
      return true;
    }

    if (this.activeVideoId === videoId && this.activeAbortController) {
      this.activeAbortController.abort();
      return true;
    }

    const existing = store.getVideoJob(videoId);
    if (existing && (existing.status === 'queued' || existing.status === 'rendering' || existing.status === 'verifying')) {
      store.updateVideoJob(videoId, {
        status: 'cancelled',
        errorCode: 'CANCELLED_BY_USER',
        errorMessage: 'Renderização cancelada. O audiolivro original permanece intacto.',
      });
      return true;
    }

    return false;
  }

  async recoverInterruptedVideoJobs(): Promise<void> {
    const all = store.listVideoJobs();
    for (const video of all) {
      if (video.status === 'rendering' || video.status === 'verifying' || video.status === 'queued') {
        const dir = getVideoDir(video.id);
        const tmpFile = path.join(dir, 'render.tmp.mp4');
        const tmpDir = path.join(dir, 'tmp');
        try {
          if (fs.existsSync(tmpFile)) fs.unlinkSync(tmpFile);
          // Preserve verified chunk_*.mp4 & render_state.json for crash-safe resumption;
          // remove only partial incomplete *.part.mp4 files.
          if (fs.existsSync(tmpDir)) {
            for (const entry of fs.readdirSync(tmpDir)) {
              if (entry.endsWith('.part.mp4')) {
                try {
                  fs.unlinkSync(path.join(tmpDir, entry));
                } catch {
                  // ignore
                }
              }
            }
          }
        } catch {
          // ignore cleanup failure
        }

        const preservedPct =
          video.chunksTotal > 1 && video.chunksCompleted > 0
            ? Math.min(95, Math.round((video.chunksCompleted / video.chunksTotal) * 95))
            : 0;

        if (fs.existsSync(video.sourceMp3Path) && fs.existsSync(video.coverPath)) {
          store.updateVideoJob(video.id, {
            status: 'queued',
            progressPercent: preservedPct,
            errorCode: null,
            errorMessage: null,
          });
          this.enqueue(video.id);
        } else {
          store.updateVideoJob(video.id, {
            status: 'failed',
            errorCode: 'INTERRUPTED_SOURCE_MISSING',
            errorMessage: 'Renderização interrompida e arquivo de origem (capa ou MP3) não localizado ao retomar.',
          });
        }
      }
    }
  }

  getQueueSnapshot(): {
    activeVideoId: string | null;
    queuedVideoIds: string[];
  } {
    return {
      activeVideoId: this.activeVideoId,
      queuedVideoIds: [...this.queuedIds],
    };
  }

  private async drainQueue(): Promise<void> {
    if (this.isDraining) return;
    this.isDraining = true;

    try {
      while (this.queuedIds.length > 0) {
        const nextId = this.queuedIds.shift()!;
        try {
          await this.processVideoJob(nextId);
        } catch (err) {
          console.error('[VozDeEpona][VideoRunner] Unhandled video job error:', {
            videoId: nextId,
            error: (err as Error)?.message,
          });
        }
      }
    } finally {
      this.isDraining = false;
    }
  }

  async processVideoJob(videoId: string): Promise<void> {
    const job = store.getVideoJob(videoId);
    if (!job || job.status === 'cancelled' || job.status === 'completed') {
      return;
    }

    const abortController = new AbortController();
    this.activeVideoId = videoId;
    this.activeAbortController = abortController;

    let lastProgressUpdateAt = 0;

    try {
      store.updateVideoJob(videoId, {
        status: 'rendering',
        progressPercent: Math.max(1, job.progressPercent || 1),
        errorCode: null,
        errorMessage: null,
      });

      const capabilities = await getVideoCapabilities(getVideosRootDir());
      const diag = await getFfmpegDiagnostics(false);
      if (!capabilities.ffmpegPath || !capabilities.ffprobePath || !diag.found) {
        const msg =
          diag.lastError ||
          'FFmpeg não localizado no sistema para renderizar o vídeo MP4. O audiolivro MP3 original permanece intacto.';
        store.updateVideoJob(videoId, {
          status: 'failed',
          outputVerified: false,
          errorCode: 'FFMPEG_ENOENT',
          errorMessage: msg,
        });
        return;
      }
      const videoDir = getVideoDir(videoId);

      const exactAudioDurationSec = await probeAudioDurationSec(
        job.sourceMp3Path,
        capabilities.ffprobePath
      );
      if (Math.abs(exactAudioDurationSec - job.sourceDurationSec) > 0.05) {
        store.updateVideoJob(videoId, { sourceDurationSec: exactAudioDurationSec });
      }

      let subtitlePath = job.subtitlePath ?? null;
      if (job.subtitlesEnabled && job.jobId) {
        const segs = store.listSegments(job.jobId);
        if (segs.length > 0) {
          const generatedSubs = generateBookSubtitles({
            outputDir: videoDir,
            segments: segs,
            targetTotalDurationSec: exactAudioDurationSec,
            width: job.width,
            height: job.height,
            title: job.title,
          });
          subtitlePath = generatedSubs.assPath;
          store.updateVideoJob(videoId, { subtitlePath });
        }
      }

      const rendered = await renderStaticCoverVideo({
        videoDir,
        coverPath: job.coverPath,
        sourceMp3Path: job.sourceMp3Path,
        width: job.width,
        height: job.height,
        framingMode: job.framingMode,
        visualStyle: job.visualStyle ?? 'static_cover',
        subtitlesEnabled: Boolean(job.subtitlesEnabled && subtitlePath),
        subtitlesPath: subtitlePath,
        genre: job.genre ?? null,
        overlayOptions: job.overlayOptions,
        title: job.title,
        author: job.author,
        narrator: job.narrator,
        collectionName: job.collectionName,
        capabilities,
        signal: abortController.signal,
        onChunkProgress: (chunksCompleted, chunksTotal) => {
          store.updateVideoJob(videoId, {
            chunksCompleted,
            chunksTotal,
          });
        },
        onProgress: (percent, encodedSec) => {
          const now = Date.now();
          if (now - lastProgressUpdateAt >= 750 || percent >= 98) {
            lastProgressUpdateAt = now;
            store.updateVideoJob(videoId, {
              status: percent >= 98 ? 'verifying' : 'rendering',
              progressPercent: percent,
              encodedTimeSec: Number(encodedSec.toFixed(2)),
            });
          }
        },
      });

      store.updateVideoJob(videoId, {
        status: 'completed',
        progressPercent: 100,
        encodedTimeSec: rendered.durationSec,
        outputMp4Path: rendered.outputMp4Path,
        outputSizeBytes: rendered.sizeBytes,
        outputDurationSec: rendered.durationSec,
        outputVerified: true,
        videoCodec: rendered.videoCodec,
        audioCodec: rendered.audioCodec,
        pixelFormat: rendered.pixelFormat,
        chunksCompleted: rendered.chunksCompleted,
        chunksTotal: rendered.chunksTotal,
        errorCode: null,
        errorMessage: null,
        completedAt: new Date().toISOString(),
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg === 'VIDEO_RENDER_CANCELLED' || abortController.signal.aborted) {
        store.updateVideoJob(videoId, {
          status: 'cancelled',
          errorCode: 'CANCELLED_BY_USER',
          errorMessage: 'Renderização de vídeo cancelada pelo usuário. O audiolivro original permanece intacto.',
        });
      } else {
        const code = msg.toLowerCase().includes('espaço em disco')
          ? 'INSUFFICIENT_DISK_SPACE'
          : isFfmpegEnoentError(err)
            ? 'FFMPEG_ENOENT'
            : msg.toLowerCase().includes('ffmpeg')
              ? 'FFMPEG_RENDER_ERROR'
              : 'VIDEO_CONVERSION_FAILED';
        store.updateVideoJob(videoId, {
          status: 'failed',
          outputVerified: false,
          errorCode: code,
          errorMessage: msg,
        });
      }
    } finally {
      if (this.activeVideoId === videoId) {
        this.activeVideoId = null;
        this.activeAbortController = null;
      }
    }
  }
}

export const videoRunner = new VideoRunner();

