import { execFile, fork } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const WORKER_PATH = path.join(path.dirname(fileURLToPath(import.meta.url)), 'voice-worker.mjs');
const MAX_ASR_BYTES = 8 * 1024 * 1024;
const MAX_TTS_CHARS = 1400;
const SUPPORTED_LANGUAGES = ['auto', 'zh', 'en', 'yue', 'ja', 'ko'];

function findFfmpeg() {
  const candidates = [
    process.env.FMUX_FFMPEG,
    path.join(os.homedir(), '.local', 'bin', 'ffmpeg'),
    '/usr/bin/ffmpeg',
    'ffmpeg',
  ].filter(Boolean);
  for (const c of candidates) {
    if (c === 'ffmpeg' || fs.existsSync(c)) return c;
  }
  return 'ffmpeg';
}

function canResolveSherpa() {
  const candidates = [
    process.env.FMUX_SHERPA_RESOLVE,
    import.meta.url,
    '/home/ubuntu/.local/opt/deepseek-harness/lib/node_modules/@deepseek-ai/dsh/package.json',
  ].filter(Boolean);
  for (const base of candidates) {
    try {
      createRequire(base).resolve('sherpa-onnx-node');
      return true;
    } catch {
      // try next
    }
  }
  return false;
}

export function isWav16kMonoPcm16(buf) {
  if (!Buffer.isBuffer(buf) || buf.byteLength < 44) return false;
  if (buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WAVE') return false;
  let offset = 12;
  let fmtOk = false;
  let hasData = false;
  while (offset + 8 <= buf.byteLength) {
    const id = buf.toString('ascii', offset, offset + 4);
    const sz = buf.readUInt32LE(offset + 4);
    if (id === 'fmt ' && sz >= 16) {
      const audioFmt = buf.readUInt16LE(offset + 8);
      const ch = buf.readUInt16LE(offset + 10);
      const sr = buf.readUInt32LE(offset + 12);
      const bps = buf.readUInt16LE(offset + 22);
      fmtOk = audioFmt === 1 && ch === 1 && sr === 16000 && bps === 16;
    } else if (id === 'data' && sz >= 2) {
      hasData = true;
      break;
    }
    offset += 8 + sz + (sz % 2);
  }
  return fmtOk && hasData;
}

export function transcodeToWav16k(buffer, mimeType = '') {
  return new Promise((resolve, reject) => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fmux-asr-'));
    const ext = /mp4|m4a/i.test(mimeType) ? '.m4a'
      : /ogg|opus/i.test(mimeType) ? '.ogg'
      : /mpeg|mp3/i.test(mimeType) ? '.mp3'
      : /wav/i.test(mimeType) ? '.wav'
      : '.webm';
    const inFile = path.join(tmpDir, `in${ext}`);
    const outFile = path.join(tmpDir, 'out.wav');
    fs.writeFileSync(inFile, buffer);
    const cleanup = () => { try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {} };
    execFile(findFfmpeg(), [
      '-y', '-hide_banner', '-loglevel', 'error',
      '-i', inFile,
      '-ac', '1', '-ar', '16000', '-sample_fmt', 's16', '-f', 'wav',
      outFile,
    ], { timeout: 25000 }, (err) => {
      if (err) {
        cleanup();
        reject(new Error(`ffmpeg 音频转码失败：${err.message}`));
        return;
      }
      try {
        const wav = fs.readFileSync(outFile);
        cleanup();
        resolve(wav);
      } catch (readErr) {
        cleanup();
        reject(readErr);
      }
    });
  });
}

// Convert markdown agent reply into clean, pleasant spoken text for TTS.
export function cleanTextForTts(markdown, maxChars = MAX_TTS_CHARS) {
  let s = String(markdown || '');
  // Replace fenced code blocks with a brief spoken note
  s = s.replace(/```[\s\S]*?```/g, '。代码段已略过。');
  // Markdown images -> alt text or omit
  s = s.replace(/!\[([^\]]*)\]\([^)]+\)/g, (_, alt) => (alt ? `图片 ${alt}` : ''));
  // Markdown links -> visible label only
  s = s.replace(/\[([^\]]+)\]\([^)]+\)/g, '$1');
  // Bare URLs -> omit long urls
  s = s.replace(/https?:\/\/[^\s)）>]+/gi, '链接');
  // Table separators and pipes
  s = s.replace(/^\s*\|?(?:\s*:?-{2,}:?\s*\|)+\s*$/gm, '');
  s = s.replace(/\|/g, '，');
  // Headings, blockquotes, list markers, emphasis, inline code ticks
  s = s.replace(/^\s*#{1,6}\s+/gm, '');
  s = s.replace(/^\s*>\s?/gm, '');
  s = s.replace(/^\s*[-*+•]\s+/gm, '');
  s = s.replace(/^\s*\d+[.)]\s+/gm, '');
  s = s.replace(/[*_~`]+/g, '');
  // Collapse whitespace & repeated punctuation
  s = s.replace(/\r?\n+/g, '。');
  s = s.replace(/[。，,；;]{2,}/g, (m) => m[0]);
  s = s.replace(/\s+/g, ' ').trim();
  if (s.length > maxChars) {
    const cut = s.slice(0, maxChars);
    const lastStop = Math.max(cut.lastIndexOf('。'), cut.lastIndexOf('！'), cut.lastIndexOf('？'), cut.lastIndexOf('. '));
    s = (lastStop > maxChars * 0.6 ? cut.slice(0, lastStop + 1) : cut) + ' 后续内容已略。';
  }
  return s;
}

export class VoiceEngine {
  constructor({ stateDir = path.join(os.homedir(), '.local', 'state', 'fmux'), voiceDir = '' } = {}) {
    this.rootDir = voiceDir || process.env.FMUX_VOICE_DIR || path.join(stateDir, 'voice');
    this.asrDir = path.join(this.rootDir, 'sensevoice');
    this.ttsDir = path.join(this.rootDir, 'tts', 'vits-melo-tts-zh_en');
    this.worker = null;
    this.reqId = 0;
    this.pending = new Map();
    this.ttsCache = new Map(); // `${speed}|${sid}|${cleanText}` -> { wav, durationSec, engine }
  }

  status() {
    const hasSherpa = canResolveSherpa();
    const hasAsrModel = (fs.existsSync(path.join(this.asrDir, 'model.int8.onnx')) || fs.existsSync(path.join(this.asrDir, 'model.onnx')))
      && fs.existsSync(path.join(this.asrDir, 'tokens.txt'));
    const hasTtsModel = fs.existsSync(path.join(this.ttsDir, 'model.onnx'))
      && fs.existsSync(path.join(this.ttsDir, 'tokens.txt'));
    return {
      asr: {
        ready: hasSherpa && hasAsrModel,
        engine: 'sensevoice-int8',
        languages: SUPPORTED_LANGUAGES,
        maxAudioBytes: MAX_ASR_BYTES,
      },
      tts: {
        ready: hasSherpa && hasTtsModel,
        engine: 'melo-tts-zh_en',
        defaultSpeed: 1.05,
        browserFallback: true,
      },
    };
  }

  ensureWorker() {
    if (this.worker && this.worker.connected && !this.worker.killed) return this.worker;
    const child = fork(WORKER_PATH, [], {
      stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
      env: { ...process.env },
    });
    child.on('message', (msg) => {
      if (!msg || typeof msg !== 'object') return;
      const entry = this.pending.get(msg.id);
      if (!entry) return;
      if (msg.chunk) {
        try { entry.onChunk?.(msg); } catch {}
        return;
      }
      this.pending.delete(msg.id);
      clearTimeout(entry.timer);
      if (msg.ok) entry.resolve(msg.result);
      else entry.reject(new Error(msg.error || 'voice worker error'));
    });
    const onExit = (code) => {
      if (this.worker === child) this.worker = null;
      for (const [id, entry] of this.pending) {
        clearTimeout(entry.timer);
        entry.reject(new Error(`voice worker exited (${code ?? 'signal'})`));
        this.pending.delete(id);
      }
    };
    child.on('exit', onExit);
    child.on('error', () => onExit(-1));
    this.worker = child;
    return child;
  }

  callWorker(op, payload, timeoutMs = 60000, { onChunk = null } = {}) {
    return new Promise((resolve, reject) => {
      const child = this.ensureWorker();
      const id = ++this.reqId;
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`voice ${op} timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer, onChunk });
      child.send({ id, op, payload });
    });
  }

  async transcribe({ buffer, mimeType = 'audio/wav', language = 'auto' } = {}) {
    const st = this.status();
    if (!st.asr.ready) throw new Error('本地 SenseVoice ASR 模型尚未就绪');
    if (!Buffer.isBuffer(buffer) || buffer.byteLength < 64) throw new Error('录音数据为空或过短');
    if (buffer.byteLength > MAX_ASR_BYTES) throw new Error('录音文件超过 8 MB 上限');
    const wav = isWav16kMonoPcm16(buffer) ? buffer : await transcodeToWav16k(buffer, mimeType);
    const result = await this.callWorker('asr', {
      asrDir: this.asrDir,
      wavBase64: wav.toString('base64'),
      language,
    }, 90000);
    return { ok: true, ...result };
  }

  async synthesize({ text, speed = 1.05, sid = 0, raw = false } = {}) {
    const st = this.status();
    if (!st.tts.ready) throw new Error('本地 MeloTTS 语音合成模型尚未就绪');
    const cleaned = raw ? String(text || '').trim().slice(0, MAX_TTS_CHARS) : cleanTextForTts(text);
    if (!cleaned) throw new Error('没有可朗读的文本内容');
    const safeSpeed = Math.max(0.6, Math.min(1.8, Number(speed) || 1.05));
    const safeSid = Math.max(0, Number(sid) || 0);
    const cacheKey = `${safeSpeed.toFixed(2)}|${safeSid}|${cleaned}`;
    const hit = this.ttsCache.get(cacheKey);
    if (hit) return { ...hit, text: cleaned, cached: true };

    const result = await this.callWorker('tts', {
      ttsDir: this.ttsDir,
      text: cleaned,
      speed: safeSpeed,
      sid: safeSid,
    }, 90000);
    const wav = Buffer.from(result.wavBase64, 'base64');
    const entry = { wav, durationSec: result.durationSec, elapsedMs: result.elapsedMs, engine: result.engine };
    this.ttsCache.set(cacheKey, entry);
    if (this.ttsCache.size > 24) this.ttsCache.delete(this.ttsCache.keys().next().value);
    return { ...entry, text: cleaned, cached: false };
  }

  // Sentence-chunked streaming raw PCM16 synthesis (first sentence plays in ~250ms, zero wait!).
  async synthesizeStream({ text, speed = 1.05, sid = 0, raw = false, onChunk } = {}) {
    const st = this.status();
    if (!st.tts.ready) throw new Error('本地 MeloTTS 语音合成模型尚未就绪');
    const cleaned = raw ? String(text || '').trim().slice(0, MAX_TTS_CHARS) : cleanTextForTts(text);
    if (!cleaned) throw new Error('没有可朗读的文本内容');
    const safeSpeed = Math.max(0.6, Math.min(1.8, Number(speed) || 1.05));
    const safeSid = Math.max(0, Number(sid) || 0);
    const cacheKey = `pcm|${safeSpeed.toFixed(2)}|${safeSid}|${cleaned}`;
    const hit = this.ttsCache.get(cacheKey);
    if (hit) {
      onChunk?.(hit.pcm, hit.sampleRate);
      return { sampleRate: hit.sampleRate, durationSec: hit.durationSec, engine: hit.engine, cached: true };
    }
    const bufs = [];
    let sr = 44100;
    const result = await this.callWorker('tts_stream', {
      ttsDir: this.ttsDir,
      text: cleaned,
      speed: safeSpeed,
      sid: safeSid,
    }, 90000, {
      onChunk: (msg) => {
        const pcm = Buffer.from(msg.pcmBase64, 'base64');
        sr = msg.sampleRate || sr;
        bufs.push(pcm);
        onChunk?.(pcm, sr);
      },
    });
    if (bufs.length) {
      this.ttsCache.set(cacheKey, { pcm: Buffer.concat(bufs), sampleRate: sr, durationSec: result.durationSec, engine: result.engine });
      if (this.ttsCache.size > 24) this.ttsCache.delete(this.ttsCache.keys().next().value);
    }
    return result;
  }

  close() {
    if (this.worker && !this.worker.killed) {
      try { this.worker.kill(); } catch {}
    }
    this.worker = null;
  }
}
