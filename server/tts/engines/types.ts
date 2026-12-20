export interface PiperSynthesisParams {
  speakerId?: number;
  lengthScale?: number;
  noiseScale?: number;
  noiseW?: number;
  sentenceSilence?: number;
}

export interface TtsSynthesisRequest {
  providerId: string;
  voiceId: string;
  narrationStyle: string;
  text: string;
  segmentIndex: number;
  chapterTitle: string | null;
  language?: string;
  piperParams?: PiperSynthesisParams;
  actingCue?: string;
}

export interface TtsSynthesisResult {
  audioBuffer: Buffer;
  extension: 'wav' | 'mp3';
  sampleRate: number;
}

export interface EngineCapabilityResult {
  ok: boolean;
  reason: string;
}

export interface TtsProviderAdapter {
  id: string;
  checkCapability?: (req?: { language?: string; voiceId?: string }) => Promise<EngineCapabilityResult>;
  synthesize(req: TtsSynthesisRequest, signal?: AbortSignal): Promise<TtsSynthesisResult>;
}
