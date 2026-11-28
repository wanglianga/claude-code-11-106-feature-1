/**
 * WAV 编解码。
 *
 * 导入：只接受 48kHz、单声道、无压缩整数 PCM（16/24/32 位，含 WAVE_FORMAT_EXTENSIBLE
 *       的 PCM 子格式）；其余格式明确拒绝，不做隐式重采样。
 * 导出：16 位 PCM。浮点样本先乘 32768，再按“中点远离零”取整，最后钳制到
 *       [-32768, 32767]；读回时统一除以 32768。
 */
import { SAMPLE_RATE } from './types';

export interface ParsedWav {
  pcm: Float32Array;
  sampleRate: number;
  channels: number;
  bitsPerSample: number;
}

export class WavFormatError extends Error {}

function readAscii(view: DataView, offset: number, length: number): string {
  let s = '';
  for (let i = 0; i < length; i += 1) s += String.fromCharCode(view.getUint8(offset + i));
  return s;
}

const WAVE_FORMAT_PCM = 1;
const WAVE_FORMAT_EXTENSIBLE = 0xfffe;
const KSDATAFORMAT_SUBTYPE_PCM = [
  0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x10, 0x00, 0x80, 0x00, 0x00, 0xaa, 0x00, 0x38, 0x9b, 0x71,
];

/**
 * 解析 WAV。容忍多 chunk 顺序与多余 chunk（LIST/fact 等）。
 */
export function parseWav(buffer: ArrayBuffer): ParsedWav {
  const view = new DataView(buffer);
  if (buffer.byteLength < 44) throw new WavFormatError('文件过小，不是合法 WAV');
  if (readAscii(view, 0, 4) !== 'RIFF' || readAscii(view, 8, 4) !== 'WAVE') {
    throw new WavFormatError('缺少 RIFF/WAVE 头');
  }

  let offset = 12;
  let fmt: {
    formatTag: number;
    channels: number;
    sampleRate: number;
    bitsPerSample: number;
    validBits?: number;
    subType?: number[];
  } | null = null;
  let dataOffset = -1;
  let dataLength = 0;

  while (offset + 8 <= buffer.byteLength) {
    const chunkId = readAscii(view, offset, 4);
    const chunkSize = view.getUint32(offset + 4, true);
    const body = offset + 8;
    if (chunkId === 'fmt ') {
      if (chunkSize < 16) throw new WavFormatError('fmt chunk 过短');
      const formatTag = view.getUint16(body, true);
      const channels = view.getUint16(body + 2, true);
      const sampleRate = view.getUint32(body + 4, true);
      const bitsPerSample = view.getUint16(body + 14, true);
      fmt = { formatTag, channels, sampleRate, bitsPerSample };
      if (formatTag === WAVE_FORMAT_EXTENSIBLE && chunkSize >= 40) {
        fmt.validBits = view.getUint16(body + 18, true);
        fmt.subType = Array.from(
          new Uint8Array(buffer, body + 24, 16),
        );
      }
    } else if (chunkId === 'data') {
      dataOffset = body;
      dataLength = chunkSize;
    }
    offset = body + chunkSize + (chunkSize % 2); // chunk 按字对齐
  }

  if (!fmt) throw new WavFormatError('缺少 fmt chunk');
  if (dataOffset < 0) throw new WavFormatError('缺少 data chunk');

  const isPcm =
    fmt.formatTag === WAVE_FORMAT_PCM ||
    (fmt.formatTag === WAVE_FORMAT_EXTENSIBLE &&
      fmt.subType !== undefined &&
      fmt.subType.every((b, i) => b === KSDATAFORMAT_SUBTYPE_PCM[i]));
  if (!isPcm) {
    throw new WavFormatError('仅支持无压缩整数 PCM（含 Extensible PCM 子格式）');
  }
  if (fmt.channels !== 1) {
    throw new WavFormatError(`仅支持单声道，当前声道数=${fmt.channels}`);
  }
  if (fmt.sampleRate !== SAMPLE_RATE) {
    throw new WavFormatError(`仅支持 ${SAMPLE_RATE}Hz，当前采样率=${fmt.sampleRate}Hz`);
  }
  if (![16, 24, 32].includes(fmt.bitsPerSample)) {
    throw new WavFormatError(`仅支持 16/24/32 位 PCM，当前位深=${fmt.bitsPerSample}`);
  }

  const bytesPerSample = fmt.bitsPerSample / 8;
  const frameCount = Math.floor(dataLength / bytesPerSample);
  const pcm = new Float32Array(frameCount);
  const maxPositive = 2 ** (fmt.bitsPerSample - 1) - 1;
  const minNegative = 2 ** (fmt.bitsPerSample - 1);

  for (let i = 0; i < frameCount; i += 1) {
    const p = dataOffset + i * bytesPerSample;
    let intValue: number;
    if (fmt.bitsPerSample === 16) {
      intValue = view.getInt16(p, true);
    } else if (fmt.bitsPerSample === 24) {
      const lo = view.getUint8(p);
      const mid = view.getUint8(p + 1);
      const hi = view.getUint8(p + 2);
      intValue = (lo | (mid << 8) | (hi << 16)) << 8 >> 8; // 符号扩展到 32 位
    } else {
      intValue = view.getInt32(p, true);
    }
    // 正负满幅分别归一化，保证 -32768..32767 读回语义一致
    pcm[i] = intValue < 0 ? intValue / minNegative : intValue / maxPositive;
  }

  return {
    pcm,
    sampleRate: fmt.sampleRate,
    channels: fmt.channels,
    bitsPerSample: fmt.bitsPerSample,
  };
}

/** 中点远离零：±0.5 都向远离零的方向取整；结果归一化，避免出现 -0 */
export function roundHalfAwayFromZero(x: number): number {
  const r = Math.sign(x) * Math.floor(Math.abs(x) + 0.5);
  return Object.is(r, -0) ? 0 : r;
}

/** 浮点样本转 16 位整数：乘 32768 → 中点远离零取整 → 钳制 */
export function floatToInt16Sample(x: number): number {
  const scaled = x * 32768;
  const rounded = roundHalfAwayFromZero(scaled);
  return Math.max(-32768, Math.min(32767, rounded));
}

/** 16 位整数读回：统一除以 32768 */
export function int16ToFloatSample(v: number): number {
  return v / 32768;
}

export function encodeWav16(pcm: Float32Array, sampleRate = SAMPLE_RATE): ArrayBuffer {
  const frameCount = pcm.length;
  const dataLength = frameCount * 2;
  const buffer = new ArrayBuffer(44 + dataLength);
  const view = new DataView(buffer);
  const writeStr = (off: number, s: string) => {
    for (let i = 0; i < s.length; i += 1) view.setUint8(off + i, s.charCodeAt(i));
  };

  writeStr(0, 'RIFF');
  view.setUint32(4, 36 + dataLength, true);
  writeStr(8, 'WAVE');
  writeStr(12, 'fmt ');
  view.setUint32(16, 16, true); // PCM fmt 大小
  view.setUint16(20, WAVE_FORMAT_PCM, true);
  view.setUint16(22, 1, true); // 单声道
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true); // 字节率
  view.setUint16(32, 2, true); // 块对齐
  view.setUint16(34, 16, true); // 位深
  writeStr(36, 'data');
  view.setUint32(40, dataLength, true);

  for (let i = 0; i < frameCount; i += 1) {
    view.setInt16(44 + i * 2, floatToInt16Sample(pcm[i]), true);
  }
  return buffer;
}

/** 读回 16 位 WAV 为浮点（统一除以 32768），用于导出回读验证 */
export function decodeWav16(buffer: ArrayBuffer): Float32Array {
  const parsed = parseWav(buffer);
  if (parsed.bitsPerSample !== 16) throw new WavFormatError('回读文件不是 16 位 PCM');
  const view = new DataView(buffer);
  // data chunk 位于 44 字节标准头处（本工具写出的文件）
  const out = new Float32Array(parsed.pcm.length);
  for (let i = 0; i < out.length; i += 1) {
    out[i] = int16ToFloatSample(view.getInt16(44 + i * 2, true));
  }
  return out;
}
