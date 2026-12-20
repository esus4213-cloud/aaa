/// <reference lib="webworker" />

export type WavWorkerRequest =
  | {
      id: number;
      type: 'hash_and_inspect_wav';
      buffer: ArrayBuffer;
    }
  | {
      id: number;
      type: 'build_wav_header';
      totalDataBytes: number;
      sampleRate: number;
      channels: number;
      bitsPerSample: number;
    };

export type WavWorkerResponse =
  | {
      id: number;
      ok: true;
      type: 'hash_and_inspect_wav';
      sha256: string;
      isWav: boolean;
      dataOffset: number;
      dataLength: number;
      sampleRate: number;
      channels: number;
      bitsPerSample: number;
    }
  | {
      id: number;
      ok: true;
      type: 'build_wav_header';
      format: 'riff' | 'rf64';
      header: ArrayBuffer;
    }
  | {
      id: number;
      ok: false;
      error: string;
    };

export function inspectWavBuffer(buf: ArrayBuffer): {
  isWav: boolean;
  dataOffset: number;
  dataLength: number;
  sampleRate: number;
  channels: number;
  bitsPerSample: number;
} {
  const view = new DataView(buf);
  const bytes = new Uint8Array(buf);
  if (bytes.length < 44) {
    return { isWav: false, dataOffset: 0, dataLength: 0, sampleRate: 0, channels: 0, bitsPerSample: 0 };
  }
  const riff = String.fromCharCode(bytes[0], bytes[1], bytes[2], bytes[3]);
  const wave = String.fromCharCode(bytes[8], bytes[9], bytes[10], bytes[11]);
  if ((riff !== 'RIFF' && riff !== 'RF64') || wave !== 'WAVE') {
    return { isWav: false, dataOffset: 0, dataLength: 0, sampleRate: 0, channels: 0, bitsPerSample: 0 };
  }

  let offset = 12;
  let channels = 1;
  let sampleRate = 24000;
  let bitsPerSample = 16;
  let dataOffset = 0;
  let dataLength = 0;

  while (offset + 8 <= bytes.length) {
    const id = String.fromCharCode(bytes[offset], bytes[offset + 1], bytes[offset + 2], bytes[offset + 3]);
    const size = view.getUint32(offset + 4, true);
    const chunkStart = offset + 8;
    if (id === 'fmt ' && chunkStart + 16 <= bytes.length) {
      channels = view.getUint16(chunkStart + 2, true);
      sampleRate = view.getUint32(chunkStart + 4, true);
      bitsPerSample = view.getUint16(chunkStart + 14, true);
    } else if (id === 'data') {
      dataOffset = chunkStart;
      dataLength = Math.min(size, Math.max(0, bytes.length - chunkStart));
      break;
    }
    offset = chunkStart + size + (size % 2);
  }

  return {
    isWav: dataOffset > 0 && dataLength > 0,
    dataOffset,
    dataLength,
    sampleRate,
    channels,
    bitsPerSample,
  };
}

export function createRiffOrRf64Header(params: {
  totalDataBytes: number;
  sampleRate: number;
  channels: number;
  bitsPerSample: number;
}): { format: 'riff' | 'rf64'; header: ArrayBuffer } {
  const { totalDataBytes, sampleRate, channels, bitsPerSample } = params;
  const blockAlign = (channels * bitsPerSample) / 8;
  const byteRate = sampleRate * blockAlign;
  const maxRiffData = 0xffffffff - 36;

  if (totalDataBytes <= maxRiffData) {
    const buf = new ArrayBuffer(44);
    const view = new DataView(buf);
    const bytes = new Uint8Array(buf);
    bytes.set([0x52, 0x49, 0x46, 0x46], 0); // RIFF
    view.setUint32(4, 36 + totalDataBytes, true);
    bytes.set([0x57, 0x41, 0x56, 0x45], 8); // WAVE
    bytes.set([0x66, 0x6d, 0x74, 0x20], 12); // fmt
    view.setUint32(16, 16, true);
    view.setUint16(20, 1, true);
    view.setUint16(22, channels, true);
    view.setUint32(24, sampleRate, true);
    view.setUint32(28, byteRate, true);
    view.setUint16(32, blockAlign, true);
    view.setUint16(34, bitsPerSample, true);
    bytes.set([0x64, 0x61, 0x74, 0x61], 36); // data
    view.setUint32(40, totalDataBytes, true);
    return { format: 'riff', header: buf };
  }

  // RF64 header (108 bytes total: RF64(12) + ds64(36) + fmt (24) + data(8) = 80? Let's match exact 80 bytes)
  const buf = new ArrayBuffer(80);
  const view = new DataView(buf);
  const bytes = new Uint8Array(buf);
  const bigData = BigInt(Math.floor(totalDataBytes));
  const bigRiff = bigData + 72n;
  const bigSampleCount = bigData / BigInt(Math.max(1, blockAlign));

  bytes.set([0x52, 0x46, 0x36, 0x34], 0); // RF64
  view.setUint32(4, 0xffffffff, true);
  bytes.set([0x57, 0x41, 0x56, 0x45], 8); // WAVE
  bytes.set([0x64, 0x73, 0x36, 0x34], 12); // ds64
  view.setUint32(16, 28, true);
  view.setBigUint64(20, bigRiff, true);
  view.setBigUint64(28, bigData, true);
  view.setBigUint64(36, bigSampleCount, true);
  view.setUint32(44, 0, true);
  bytes.set([0x66, 0x6d, 0x74, 0x20], 48); // fmt
  view.setUint32(52, 16, true);
  view.setUint16(56, 1, true);
  view.setUint16(58, channels, true);
  view.setUint32(60, sampleRate, true);
  view.setUint32(64, byteRate, true);
  view.setUint16(68, blockAlign, true);
  view.setUint16(70, bitsPerSample, true);
  bytes.set([0x64, 0x61, 0x74, 0x61], 72); // data
  view.setUint32(76, 0xffffffff, true);
  return { format: 'rf64', header: buf };
}

if (typeof self !== 'undefined') {
  self.onmessage = async (event: MessageEvent<WavWorkerRequest>) => {
    const msg = event.data;
    try {
      if (msg.type === 'hash_and_inspect_wav') {
        const digest = await crypto.subtle.digest('SHA-256', msg.buffer);
        const sha256 = Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
        const wav = inspectWavBuffer(msg.buffer);
        const reply: WavWorkerResponse = {
          id: msg.id,
          ok: true,
          type: 'hash_and_inspect_wav',
          sha256,
          ...wav,
        };
        self.postMessage(reply);
        return;
      }

      if (msg.type === 'build_wav_header') {
        const built = createRiffOrRf64Header(msg);
        const reply: WavWorkerResponse = {
          id: msg.id,
          ok: true,
          type: 'build_wav_header',
          format: built.format,
          header: built.header,
        };
        self.postMessage(reply, [built.header]);
      }
    } catch (err) {
      self.postMessage({
        id: msg.id,
        ok: false,
        error: err instanceof Error ? err.message : 'Worker error',
      } satisfies WavWorkerResponse);
    }
  };
}
