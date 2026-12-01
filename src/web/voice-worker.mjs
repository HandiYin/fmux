import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';

// Dedicated child worker for DeepSeek-style local SenseVoice ASR + MeloTTS OfflineTts via sherpa-onnx-node.
// Keeps synchronous ONNX CPU inference completely off the main WebMUX event loop and exits cleanly when idle.

const IDLE_MS = Number(process.env.FMUX_VOICE_IDLE_MS || 5 * 60 * 1000);
const THREADS = Math.max(1, Math.min(4, Number(process.env.FMUX_VOICE_THREADS || 2)));
const LANGUAGES = new Set(['auto', 'zh', 'en', 'yue', 'ja', 'ko']);

let sherpaMod = null;
let recognizer = null;
let recognizerConfig = null;
let vad = null;
let tts = null;
let idleTimer = null;

function bumpIdle() {
  if (idleTimer) clearTimeout(idleTimer);
  if (IDLE_MS > 0) {
    idleTimer = setTimeout(() => process.exit(0), IDLE_MS);
    idleTimer.unref?.();
  }
}

function loadSherpa() {
  if (sherpaMod) return sherpaMod;
  const candidates = [
    process.env.FMUX_SHERPA_RESOLVE,
    import.meta.url,
    '/home/ubuntu/.local/opt/deepseek-harness/lib/node_modules/@deepseek-ai/dsh/package.json',
  ].filter(Boolean);
  let lastErr = null;
  for (const base of candidates) {
    try {
      const req = createRequire(base);
      sherpaMod = req('sherpa-onnx-node');
      return sherpaMod;
    } catch (err) {
      lastErr = err;
    }
  }
  throw new Error(`sherpa-onnx-node not found: ${lastErr?.message || 'unavailable'}`);
}

function ensureAsr(asrDir) {
  if (recognizer && vad) return;
  const sherpa = loadSherpa();
  const model = fs.existsSync(path.join(asrDir, 'model.int8.onnx'))
    ? path.join(asrDir, 'model.int8.onnx')
    : path.join(asrDir, 'model.onnx');
  const tokens = path.join(asrDir, 'tokens.txt');
  const vadModel = path.join(asrDir, 'silero_vad.onnx');
  if (!fs.existsSync(model) || !fs.existsSync(tokens)) {
    throw new Error(`SenseVoice model files missing in ${asrDir}`);
  }
  recognizerConfig = {
    featConfig: { sampleRate: 16000, featureDim: 80 },
    modelConfig: {
      senseVoice: {
        model,
        language: 'auto',
        useInverseTextNormalization: 1,
      },
      tokens,
      numThreads: THREADS,
      provider: 'cpu',
      debug: 0,
    },
  };
  recognizer = new sherpa.OfflineRecognizer(recognizerConfig);
  if (fs.existsSync(vadModel)) {
    vad = new sherpa.Vad({
      sileroVad: {
        model: vadModel,
        threshold: 0.45,
        minSilenceDuration: 0.5,
        minSpeechDuration: 0.2,
        maxSpeechDuration: 30,
        windowSize: 512,
      },
      sampleRate: 16000,
      numThreads: Math.min(2, THREADS),
      provider: 'cpu',
      debug: 0,
    }, 32);
  }
}

function ensureTts(ttsDir) {
  if (tts) return;
  const sherpa = loadSherpa();
  const model = path.join(ttsDir, 'model.onnx');
  const tokens = path.join(ttsDir, 'tokens.txt');
  const lexicon = path.join(ttsDir, 'lexicon.txt');
  if (!fs.existsSync(model) || !fs.existsSync(tokens)) {
    throw new Error(`TTS model files missing in ${ttsDir}`);
  }
  const dictDir = path.join(ttsDir, 'dict');
  const fsts = ['phone.fst', 'date.fst', 'number.fst', 'new_heteronym.fst']
    .map((f) => path.join(ttsDir, f))
    .filter((p) => fs.existsSync(p));
  const vits = {
    model,
    tokens,
    lexicon: fs.existsSync(lexicon) ? lexicon : '',
    dictDir: fs.existsSync(dictDir) ? dictDir : '',
    noiseScale: 0.667,
    noiseScaleW: 0.8,
    lengthScale: 1.0,
  };
  const cfg = {
    model: {
      vits,
      numThreads: THREADS,
      debug: 0,
      provider: 'cpu',
    },
    ruleFsts: fsts.join(','),
    maxNumSentences: 1,
    silenceScale: 0.2,
  };
  tts = new sherpa.OfflineTts(cfg);
}

function parseWav16kPcm(buf) {
  if (buf.byteLength < 44 || buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WAVE') {
    throw new Error('Invalid WAV header');
  }
  let offset = 12;
  let sampleRate = 16000;
  let channels = 1;
  let bitsPerSample = 16;
  let dataStart = -1;
  let dataSize = 0;
  while (offset + 8 <= buf.byteLength) {
    const id = buf.toString('ascii', offset, offset + 4);
    const sz = buf.readUInt32LE(offset + 4);
    if (id === 'fmt ' && sz >= 16) {
      channels = buf.readUInt16LE(offset + 10);
      sampleRate = buf.readUInt32LE(offset + 12);
      bitsPerSample = buf.readUInt16LE(offset + 22);
    } else if (id === 'data') {
      dataStart = offset + 8;
      dataSize = Math.min(sz, buf.byteLength - dataStart);
      break;
    }
    offset += 8 + sz + (sz % 2);
  }
  if (dataStart < 0 || dataSize < 2) throw new Error('WAV missing data chunk');
  if (sampleRate !== 16000 || channels !== 1 || bitsPerSample !== 16) {
    throw new Error(`Expected 16kHz mono PCM16 WAV, got ${sampleRate}Hz ${channels}ch ${bitsPerSample}bit`);
  }
  const n = Math.floor(dataSize / 2);
  const samples = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    samples[i] = buf.readInt16LE(dataStart + i * 2) / 32768;
  }
  return { samples, sampleRate };
}

function encodePcm16Wav(samples, sampleRate) {
  const numSamples = samples.length;
  const dataBytes = numSamples * 2;
  const buf = Buffer.alloc(44 + dataBytes);
  buf.write('RIFF', 0, 4, 'ascii');
  buf.writeUInt32LE(36 + dataBytes, 4);
  buf.write('WAVE', 8, 4, 'ascii');
  buf.write('fmt ', 12, 4, 'ascii');
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20); // PCM
  buf.writeUInt16LE(1, 22); // mono
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36, 4, 'ascii');
  buf.writeUInt32LE(dataBytes, 40);
  for (let i = 0; i < numSamples; i++) {
    const s = Math.max(-1, Math.min(1, samples[i]));
    buf.writeInt16LE(s < 0 ? Math.round(s * 32768) : Math.round(s * 32767), 44 + i * 2);
  }
  return buf;
}

function cleanSenseVoiceText(raw) {
  return String(raw || '')
    .replace(/<\|[^|]*\|>/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function runAsr({ asrDir, wavBase64, language = 'auto' }) {
  const lang = LANGUAGES.has(language) ? language : 'auto';
  ensureAsr(asrDir);
  const started = performance.now();
  const buf = Buffer.from(wavBase64, 'base64');
  const { samples, sampleRate } = parseWav16kPcm(buf);
  const durationSec = samples.length / sampleRate;

  if (recognizerConfig.modelConfig.senseVoice.language !== lang) {
    recognizerConfig.modelConfig.senseVoice.language = lang;
    recognizer.setConfig(recognizerConfig);
  }

  const decodeChunk = (chunk) => {
    const stream = recognizer.createStream();
    stream.acceptWaveform({ sampleRate, samples: chunk });
    recognizer.decode(stream);
    const out = recognizer.getResult(stream);
    return cleanSenseVoiceText(out?.text || '');
  };

  let texts = [];
  if (vad && durationSec > 6) {
    vad.reset();
    const win = 512;
    const drain = () => {
      while (!vad.isEmpty()) {
        const seg = vad.front(false);
        vad.pop();
        if (seg?.samples?.length) {
          const t = decodeChunk(seg.samples);
          if (t) texts.push(t);
        }
      }
    };
    for (let pos = 0; pos + win <= samples.length; pos += win) {
      vad.acceptWaveform(samples.subarray(pos, pos + win));
      drain();
    }
    vad.flush();
    drain();
  }
  if (!texts.length && samples.length > 0) {
    const t = decodeChunk(samples);
    if (t) texts.push(t);
  }

  return {
    text: texts.join(' ').trim(),
    language: lang,
    durationSec: Number(durationSec.toFixed(2)),
    elapsedMs: Math.round(performance.now() - started),
    engine: 'sensevoice-int8',
  };
}

function splitTtsChunks(text) {
  const s = String(text || '').trim();
  if (!s) return [];
  const rawParts = s.split(/(?<=[。！？!?；;\n])|(?<=\.\s)/).map((p) => p.trim()).filter(Boolean);
  const chunks = [];
  let buf = '';
  for (const part of rawParts) {
    // Keep the very first chunk short (~55 chars) so streaming TTS starts speaking in ~250ms!
    const target = chunks.length === 0 ? 55 : 135;
    if (buf && (buf.length + part.length > target)) {
      chunks.push(buf);
      buf = part;
    } else {
      buf = buf ? `${buf} ${part}` : part;
    }
    while (buf.length > 180) {
      let cut = Math.max(buf.lastIndexOf('，', 160), buf.lastIndexOf(',', 160), buf.lastIndexOf(' ', 160));
      if (cut < 40) cut = 160;
      chunks.push(buf.slice(0, cut + 1).trim());
      buf = buf.slice(cut + 1).trim();
    }
  }
  if (buf) chunks.push(buf);
  return chunks;
}

function samplesToPcm16Buffer(samples) {
  const buf = Buffer.alloc(samples.length * 2);
  for (let i = 0; i < samples.length; i++) {
    const s = Math.max(-1, Math.min(1, samples[i]));
    buf.writeInt16LE(s < 0 ? Math.round(s * 32768) : Math.round(s * 32767), i * 2);
  }
  return buf;
}

function runTts({ ttsDir, text, speed = 1.05, sid = 0 }) {
  ensureTts(ttsDir);
  const started = performance.now();
  const safeSpeed = Math.max(0.6, Math.min(1.8, Number(speed) || 1.05));
  const safeSid = Math.max(0, Math.min(Math.max(0, (tts.numSpeakers || 1) - 1), Number(sid) || 0));
  const audio = tts.generate({ text, sid: safeSid, speed: safeSpeed });
  const samples = audio?.samples || new Float32Array(0);
  const sr = audio?.sampleRate || tts.sampleRate || 44100;
  const wav = encodePcm16Wav(samples, sr);
  return {
    wavBase64: wav.toString('base64'),
    sampleRate: sr,
    durationSec: Number((samples.length / sr).toFixed(2)),
    elapsedMs: Math.round(performance.now() - started),
    engine: 'melo-tts-zh_en',
  };
}

function runTtsStream(id, { ttsDir, text, speed = 1.05, sid = 0 }) {
  ensureTts(ttsDir);
  const started = performance.now();
  const safeSpeed = Math.max(0.6, Math.min(1.8, Number(speed) || 1.05));
  const safeSid = Math.max(0, Math.min(Math.max(0, (tts.numSpeakers || 1) - 1), Number(sid) || 0));
  const sr = tts.sampleRate || 44100;
  const chunks = splitTtsChunks(text);
  let totalSamples = 0;
  for (let idx = 0; idx < chunks.length; idx++) {
    const audio = tts.generate({ text: chunks[idx], sid: safeSid, speed: safeSpeed });
    const samples = audio?.samples || new Float32Array(0);
    if (!samples.length) continue;
    totalSamples += samples.length;
    const pcmBuf = samplesToPcm16Buffer(samples);
    process.send?.({
      id,
      chunk: true,
      pcmBase64: pcmBuf.toString('base64'),
      sampleRate: audio?.sampleRate || sr,
      index: idx,
    });
  }
  return {
    sampleRate: sr,
    durationSec: Number((totalSamples / sr).toFixed(2)),
    elapsedMs: Math.round(performance.now() - started),
    chunks: chunks.length,
    engine: 'melo-tts-zh_en',
  };
}

bumpIdle();
process.on('message', (msg) => {
  if (!msg || typeof msg !== 'object') return;
  bumpIdle();
  const { id, op, payload } = msg;
  try {
    let result;
    if (op === 'asr') result = runAsr(payload);
    else if (op === 'tts') result = runTts(payload);
    else if (op === 'tts_stream') result = runTtsStream(id, payload);
    else if (op === 'ping') result = { ok: true };
    else throw new Error(`unknown voice op: ${op}`);
    process.send?.({ id, ok: true, result });
  } catch (err) {
    process.send?.({ id, ok: false, error: err?.message || String(err) });
  }
});
