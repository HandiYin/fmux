// PRTS // WebMUX Voice Engine
// Absorbs deepseek-ai/chat-demo's logarithmic vocal Spectrum, WebKit-safe 16kHz WAV recorder,
// streaming PCM16 AudioBufferSourceNode scheduler, and animated 4-bar ReadingBars SVG.
(() => {
  const TARGET_SR = 16000;
  const MAX_REC_SEC = 120;
  const START_DELAY = 0.1;
  const LANGS = ['auto', 'zh', 'en', 'ja', 'ko'];
  const DEFAULT_TTS_VOICE = 'stella';

  // Logarithmic vocal-band spectrum constants (from deepseek-ai/chat-demo Spectrum.tsx)
  const BAR_W = 2;
  const BAR_GAP = 3;
  const BAR_MIN = 4;
  const BAR_MAX = 22;
  const MAX_BARS = 44;
  const FREQ_LOW = 100;
  const FREQ_HIGH = 4000;
  const DB_FLOOR = -80;
  const DB_CEIL = -25;
  const TILT_DB_PER_OCTAVE = 4;

  const voice = {
    serverStatus: null,
    lang: (() => { try { return localStorage.getItem('fmux_asr_lang') || 'auto'; } catch { return 'auto'; } })(),
    autoSpeak: (() => { try { return localStorage.getItem('fmux_tts_auto') === '1'; } catch { return false; } })(),
    ttsVoice: DEFAULT_TTS_VOICE,
    speed: 1.05,
    // ASR state
    recording: false,
    transcribing: false,
    opSeq: 0,
    asrAbort: null,
    recStartAt: 0,
    recTimer: null,
    rafId: null,
    specObserver: null,
    stream: null,
    audioCtx: null,
    sourceNode: null,
    procNode: null,
    analyser: null,
    pcmChunks: [],
    pcmSamples: 0,
    inputSampleRate: TARGET_SR,
    mediaRecorder: null,
    mediaChunks: [],
    // TTS streaming playback state
    ttsSeq: 0,
    ttsCtrl: null,
    ttsCtx: null,
    audioEl: null,
    audioUrl: null,
    playingBtn: null,
    playingText: '',
    spokenSigs: new Set(),
    flashTimer: null,
  };

  const $ = (id) => document.getElementById(id);

  // Crisp PRTS tactical geometric SVGs (zero emojis)
  const SVG_SPEAKER_ON = '<svg class="v-ico" width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="square" stroke-linejoin="miter" aria-hidden="true"><path d="M2 6h3l4-3v10l-4-3H2zM11.6 5.4a3.6 3.6 0 0 1 0 5.2M13.5 3.6a6.2 6.2 0 0 1 0 8.8"/></svg>';
  const SVG_SPEAKER_OFF = '<svg class="v-ico" width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="square" stroke-linejoin="miter" aria-hidden="true"><path d="M2 6h3l4-3v10l-4-3H2zM11.5 5.8l3 4.4M14.5 5.8l-3 4.4"/></svg>';

  // 4-bar animated SVG icon inspired by chat-demo ReadingBars.tsx
  function readingBarsSvg(mode) {
    const cls = mode === 'playing' ? 'rb-svg playing' : 'rb-svg loading';
    return `<svg class="${cls}" width="14" height="14" viewBox="0 0 16 16" aria-hidden="true">`
      + '<rect class="rb-bar rb-1" x="1" y="5" width="2" height="6" rx="1"/>'
      + '<rect class="rb-bar rb-2" x="5" y="3" width="2" height="10" rx="1"/>'
      + '<rect class="rb-bar rb-3" x="9" y="5" width="2" height="6" rx="1"/>'
      + '<rect class="rb-bar rb-4" x="13" y="4" width="2" height="8" rx="1"/>'
      + '</svg>';
  }

  function buildLogRanges(n, binWidth, binCount) {
    const ranges = [];
    const ratio = FREQ_HIGH / FREQ_LOW;
    for (let i = 0; i < n; i++) {
      const low = FREQ_LOW * (ratio ** (i / n));
      const high = FREQ_LOW * (ratio ** ((i + 1) / n));
      const from = Math.min(binCount - 1, Math.floor(low / binWidth));
      const to = Math.min(binCount, Math.max(from + 1, Math.ceil(high / binWidth)));
      ranges.push({ from, to, center: Math.sqrt(low * high) / binWidth });
    }
    return ranges;
  }

  function startSpectrum(container) {
    if (!container || !voice.analyser) return;
    const setupBars = () => {
      const w = container.clientWidth || 120;
      const count = Math.max(8, Math.min(MAX_BARS, Math.floor((w + BAR_GAP) / (BAR_W + BAR_GAP))));
      if (container.children.length !== count) {
        container.innerHTML = '<i></i>'.repeat(count);
      }
      return Array.from(container.children);
    };

    let bars = setupBars();
    let levels = new Float32Array(bars.length);
    let targets = new Float32Array(bars.length);
    let tilts = new Float32Array(bars.length);
    const rebuildTilts = () => {
      levels = new Float32Array(bars.length);
      targets = new Float32Array(bars.length);
      tilts = new Float32Array(bars.length);
      for (let i = 0; i < bars.length; i++) {
        tilts[i] = TILT_DB_PER_OCTAVE * Math.log2(FREQ_HIGH / FREQ_LOW) * (i / Math.max(1, bars.length));
      }
    };
    rebuildTilts();

    if (typeof ResizeObserver === 'function') {
      try { voice.specObserver?.disconnect(); } catch {}
      voice.specObserver = new ResizeObserver(() => {
        if (!voice.recording) return;
        const next = setupBars();
        if (next.length !== bars.length) {
          bars = next;
          rebuildTilts();
          rangeKey = '';
        }
      });
      voice.specObserver.observe(container);
    }

    let freqData = new Float32Array(0);
    let ranges = [];
    let rangeKey = '';

    const draw = () => {
      if (!voice.recording || !voice.analyser) return;
      voice.rafId = requestAnimationFrame(draw);
      const analyser = voice.analyser;
      if (freqData.length !== analyser.frequencyBinCount) {
        freqData = new Float32Array(analyser.frequencyBinCount);
      }
      const key = `${analyser.context.sampleRate}:${analyser.fftSize}:${bars.length}`;
      if (key !== rangeKey) {
        rangeKey = key;
        ranges = buildLogRanges(bars.length, analyser.context.sampleRate / analyser.fftSize, freqData.length);
      }
      analyser.getFloatFrequencyData(freqData);
      for (let i = 0; i < bars.length; i++) {
        const { from, to, center } = ranges[i];
        let peak = -Infinity;
        if (to - from <= 1) {
          const base = Math.min(freqData.length - 2, Math.floor(center));
          const weight = center - base;
          peak = freqData[base] * (1 - weight) + freqData[base + 1] * weight;
        } else {
          for (let bin = from; bin < to; bin++) peak = Math.max(peak, freqData[bin]);
        }
        const db = peak + tilts[i];
        targets[i] = Math.min(1, Math.max(0, (db - DB_FLOOR) / (DB_CEIL - DB_FLOOR)));
      }
      for (let i = 0; i < bars.length; i++) {
        const prev = targets[Math.max(0, i - 1)];
        const next = targets[Math.min(bars.length - 1, i + 1)];
        const smooth = (prev + targets[i] * 2 + next) / 4;
        levels[i] += (smooth - levels[i]) * (smooth > levels[i] ? 0.8 : 0.35);
        const h = BAR_MIN + (BAR_MAX - BAR_MIN) * levels[i];
        bars[i].style.transform = `scaleY(${(h / BAR_MIN).toFixed(3)})`;
      }
    };
    voice.rafId = requestAnimationFrame(draw);
  }

  function downsampleTo16k(chunks, inputRate) {
    let total = 0;
    for (const c of chunks) total += c.length;
    if (!total) return new Float32Array(0);
    const merged = new Float32Array(total);
    let offset = 0;
    for (const c of chunks) { merged.set(c, offset); offset += c.length; }
    if (inputRate === TARGET_SR) return merged;
    const ratio = inputRate / TARGET_SR;
    const outLen = Math.max(1, Math.round(merged.length / ratio));
    const out = new Float32Array(outLen);
    for (let i = 0; i < outLen; i++) {
      const start = Math.floor(i * ratio);
      const end = Math.min(merged.length, Math.floor((i + 1) * ratio));
      let sum = 0;
      let cnt = 0;
      for (let j = start; j < end; j++) { sum += merged[j]; cnt++; }
      out[i] = cnt ? (sum / cnt) : merged[Math.min(start, merged.length - 1)];
    }
    return out;
  }

  function encodeWav16k(samples) {
    const cap = Math.min(samples.length, MAX_REC_SEC * TARGET_SR);
    const buf = new ArrayBuffer(44 + cap * 2);
    const v = new DataView(buf);
    const writeStr = (off, s) => { for (let i = 0; i < s.length; i++) v.setUint8(off + i, s.charCodeAt(i)); };
    writeStr(0, 'RIFF');
    v.setUint32(4, 36 + cap * 2, true);
    writeStr(8, 'WAVE');
    writeStr(12, 'fmt ');
    v.setUint32(16, 16, true);
    v.setUint16(20, 1, true);
    v.setUint16(22, 1, true);
    v.setUint32(24, TARGET_SR, true);
    v.setUint32(28, TARGET_SR * 2, true);
    v.setUint16(32, 2, true);
    v.setUint16(34, 16, true);
    writeStr(36, 'data');
    v.setUint32(40, cap * 2, true);
    for (let i = 0; i < cap; i++) {
      const s = Math.max(-1, Math.min(1, samples[i]));
      v.setInt16(44 + i * 2, s < 0 ? Math.round(s * 32768) : Math.round(s * 32767), true);
    }
    return new Blob([buf], { type: 'audio/wav' });
  }

  function fmtDur(ms) {
    const sec = Math.max(0, Math.floor(ms / 1000));
    return `${String(Math.floor(sec / 60)).padStart(2, '0')}:${String(sec % 60).padStart(2, '0')}`;
  }

  function showRecBar({ mode = 'hidden', msg = '', showUpload = false, showHttps = false } = {}) {
    const bar = $('voiceRecBar');
    if (!bar) return;
    clearTimeout(voice.flashTimer);
    if (mode === 'hidden') {
      bar.style.display = 'none';
      bar.dataset.mode = '';
      return;
    }
    bar.style.display = 'flex';
    bar.dataset.mode = mode;
    const msgEl = $('voiceRecMsg');
    if (msgEl) msgEl.textContent = msg;
    const meters = $('voiceMeters');
    if (meters) meters.style.display = mode === 'recording' ? 'flex' : 'none';
    const actRec = $('voiceRecActions');
    if (actRec) actRec.style.display = mode === 'recording' ? 'inline-flex' : 'none';
    const upBtn = $('voiceUploadBtn');
    if (upBtn) upBtn.style.display = showUpload ? 'inline-flex' : 'none';
    const httpsPort = Number(voice.serverStatus?.httpsPort || 0);
    const httpsLink = $('voiceHttpsLink');
    const caLink = $('voiceCaLink');
    if (httpsLink) {
      if (showHttps && httpsPort > 0 && location.protocol !== 'https:') {
        httpsLink.href = `https://${location.hostname}:${httpsPort}${location.pathname}${location.search}`;
        httpsLink.textContent = `HTTPS :${httpsPort} ↗`;
        httpsLink.style.display = 'inline-flex';
      } else {
        httpsLink.style.display = 'none';
      }
    }
    if (caLink) caLink.style.display = (showHttps && httpsPort > 0 && location.protocol !== 'https:') ? 'inline-flex' : 'none';
    const langBtn = $('voiceLangBtn');
    if (langBtn) langBtn.textContent = voice.lang.toUpperCase();
  }

  function flashVoiceStatus(msg, ms = 2600, { isError = false, showUpload = false, showHttps = false } = {}) {
    showRecBar({ mode: isError ? 'error' : 'info', msg, showUpload, showHttps });
    if (!showUpload && !showHttps) {
      voice.flashTimer = setTimeout(() => {
        if (!voice.recording && !voice.transcribing) showRecBar({ mode: 'hidden' });
      }, ms);
    }
  }

  function cleanupAudioCapture() {
    if (voice.recTimer) { clearInterval(voice.recTimer); voice.recTimer = null; }
    if (voice.rafId) { cancelAnimationFrame(voice.rafId); voice.rafId = null; }
    try { voice.specObserver?.disconnect(); } catch {}
    voice.specObserver = null;
    if (voice.procNode) voice.procNode.onaudioprocess = null;
    for (const node of [voice.procNode, voice.analyser, voice.sourceNode]) {
      try { node?.disconnect(); } catch {}
    }
    try { voice.audioCtx?.close().catch(() => {}); } catch {}
    if (voice.stream) {
      for (const tr of voice.stream.getTracks()) { try { tr.stop(); } catch {} }
    }
    voice.procNode = null;
    voice.sourceNode = null;
    voice.analyser = null;
    voice.audioCtx = null;
    voice.stream = null;
    voice.mediaRecorder = null;
    voice.recording = false;
    $('micBtn')?.classList.remove('recording');
  }

  function cancelVoiceInput() {
    voice.opSeq += 1;
    try { voice.asrAbort?.abort(); } catch {}
    voice.asrAbort = null;
    cleanupAudioCapture();
    voice.transcribing = false;
    $('micBtn')?.classList.remove('busy');
    showRecBar({ mode: 'hidden' });
  }

  function insertTextIntoDraft(text) {
    const clean = String(text || '').trim();
    if (!clean) return;
    const inp = $('input');
    if (!inp) return;
    const cur = inp.value;
    const start = typeof inp.selectionStart === 'number' ? inp.selectionStart : cur.length;
    const end = typeof inp.selectionEnd === 'number' ? inp.selectionEnd : cur.length;
    const before = cur.slice(0, start);
    const after = cur.slice(end);
    const needSpaceBefore = before && /[A-Za-z0-9]$/.test(before) && /^[A-Za-z0-9]/.test(clean);
    const next = `${before}${needSpaceBefore ? ' ' : ''}${clean}${after}`;
    inp.value = next;
    const caret = before.length + (needSpaceBefore ? 1 : 0) + clean.length;
    try { inp.setSelectionRange(caret, caret); } catch {}
    inp.dispatchEvent(new Event('input', { bubbles: true }));
    inp.focus();
  }

  async function sendAudioToAsr(blob, mimeType = 'audio/wav', op = voice.opSeq) {
    voice.transcribing = true;
    const ctrl = typeof AbortController === 'function' ? new AbortController() : null;
    voice.asrAbort = ctrl;
    $('micBtn')?.classList.add('busy');
    showRecBar({ mode: 'busy', msg: '⏳ SenseVoice 本地识别中（再点麦克风可取消）…' });
    try {
      const url = `/api/voice/asr?lang=${encodeURIComponent(voice.lang)}`;
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': mimeType || 'audio/wav' },
        body: blob,
        signal: ctrl?.signal,
      });
      if (op !== voice.opSeq) return;
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || `ASR HTTP ${res.status}`);
      if (!data.text) {
        flashVoiceStatus('未识别到清晰语音，请重试', 2400, { isError: true });
        return;
      }
      insertTextIntoDraft(data.text);
      flashVoiceStatus(`✓ SenseVoice · ${data.elapsedMs || 0}ms（已填入草稿，可编辑后发送）`, 2600);
    } catch (err) {
      if (op !== voice.opSeq || ctrl?.signal?.aborted) return;
      flashVoiceStatus(`识别失败：${err.message}`, 3600, { isError: true });
    } finally {
      if (op === voice.opSeq) {
        voice.asrAbort = null;
        voice.transcribing = false;
        $('micBtn')?.classList.remove('busy');
      }
    }
  }

  async function startRecording() {
    if (voice.recording) return;
    if (voice.transcribing) {
      cancelVoiceInput();
      return;
    }
    stopTts();
    if (!navigator.mediaDevices?.getUserMedia) {
      const insecure = !window.isSecureContext;
      const hp = Number(voice.serverStatus?.httpsPort || 0);
      flashVoiceStatus(
        insecure
          ? (hp > 0
            ? `HTTP 页面禁止实时麦克风 · 点右侧切换到 HTTPS :${hp} 即可实时录音（可同步下载 CA 证书信任）`
            : '非 HTTPS 地址浏览器禁止实时麦克风 · 请改用 HTTPS 或点右侧 AUDIO ↑')
          : '当前浏览器不支持麦克风采集 · 可点右侧 AUDIO ↑ 识别',
        8000,
        { isError: true, showUpload: true, showHttps: insecure },
      );
      return;
    }
    const op = ++voice.opSeq;
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      });
      if (op !== voice.opSeq) {
        for (const tr of stream.getTracks()) { try { tr.stop(); } catch {} }
        return;
      }
      voice.stream = stream;
      voice.recording = true;
      voice.recStartAt = Date.now();
      voice.pcmChunks = [];
      voice.pcmSamples = 0;
      voice.mediaChunks = [];
      $('micBtn')?.classList.add('recording');

      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      if (AudioCtx) {
        let ctx;
        try { ctx = new AudioCtx({ sampleRate: TARGET_SR }); } catch { ctx = new AudioCtx(); }
        voice.audioCtx = ctx;
        voice.inputSampleRate = ctx.sampleRate || 48000;
        const src = ctx.createMediaStreamSource(stream);
        // Chain source -> analyser -> processor -> destination (required by WebKit for live spectrum!)
        const analyser = ctx.createAnalyser();
        analyser.fftSize = 512;
        analyser.smoothingTimeConstant = 0.2;
        const proc = ctx.createScriptProcessor(4096, 1, 1);
        let limited = false;
        proc.onaudioprocess = (e) => {
          if (!voice.recording || limited) return;
          const ch = e.inputBuffer.getChannelData(0);
          voice.pcmChunks.push(new Float32Array(ch));
          voice.pcmSamples += ch.length;
          if (voice.pcmSamples >= MAX_REC_SEC * voice.inputSampleRate) {
            limited = true;
            stopRecording({ submit: true });
          }
        };
        src.connect(analyser);
        analyser.connect(proc);
        proc.connect(ctx.destination);
        voice.sourceNode = src;
        voice.analyser = analyser;
        voice.procNode = proc;
        if (ctx.state === 'suspended') {
          try { await ctx.resume(); } catch {}
        }
        if (op !== voice.opSeq || !voice.recording) {
          cleanupAudioCapture();
          return;
        }
      } else if (typeof MediaRecorder === 'function') {
        const mr = new MediaRecorder(stream);
        mr.ondataavailable = (ev) => { if (ev.data?.size) voice.mediaChunks.push(ev.data); };
        mr.start(250);
        voice.mediaRecorder = mr;
      }

      showRecBar({ mode: 'recording', msg: 'REC 00:00' });
      if (voice.analyser) startSpectrum($('voiceMeters'));
      voice.recTimer = setInterval(() => {
        if (!voice.recording) return;
        const elapsed = Date.now() - voice.recStartAt;
        const msgEl = $('voiceRecMsg');
        if (msgEl) msgEl.textContent = `REC ${fmtDur(elapsed)}`;
      }, 250);
    } catch (err) {
      cleanupAudioCapture();
      const friendly = err?.name === 'NotAllowedError'
        ? '麦克风权限被拒绝，请在浏览器地址栏允许麦克风'
        : err?.name === 'NotFoundError'
          ? '未检测到麦克风设备'
          : `无法打开麦克风：${err?.message || err}`;
      flashVoiceStatus(friendly, 4500, { isError: true, showUpload: true });
    }
  }

  async function stopRecording({ submit = true } = {}) {
    if (!voice.recording) return;
    const op = voice.opSeq;
    const chunks = voice.pcmChunks;
    const sr = voice.inputSampleRate;
    const mr = voice.mediaRecorder;
    const mChunks = voice.mediaChunks;

    if (mr && mr.state !== 'inactive') {
      await new Promise((resolve) => {
        mr.onstop = resolve;
        try { mr.stop(); } catch { resolve(); }
      });
    }
    cleanupAudioCapture();
    if (!submit || op !== voice.opSeq) {
      showRecBar({ mode: 'hidden' });
      return;
    }
    if (chunks.length) {
      const samples = downsampleTo16k(chunks, sr);
      if (samples.length < TARGET_SR * 0.15) {
        flashVoiceStatus('录音时间太短，请重试', 2000, { isError: true });
        return;
      }
      const wavBlob = encodeWav16k(samples);
      await sendAudioToAsr(wavBlob, 'audio/wav', op);
    } else if (mChunks.length) {
      const blob = new Blob(mChunks, { type: mr?.mimeType || 'audio/webm' });
      await sendAudioToAsr(blob, blob.type || 'audio/webm', op);
    } else {
      showRecBar({ mode: 'hidden' });
    }
  }

  // ---- Streaming PCM16 TTS Playback (from chat-demo readAloud.ts) ----
  function pcm16ToFloat32(bytes) {
    const len = bytes.length >> 1;
    const samples = new Float32Array(len);
    const view = new DataView(bytes.buffer, bytes.byteOffset, len * 2);
    for (let i = 0; i < len; i++) {
      samples[i] = view.getInt16(i * 2, true) / 0x8000;
    }
    return samples;
  }

  function setBtnState(btn, mode) {
    if (!btn) return;
    btn.classList.remove('loading', 'playing');
    if (mode === 'loading') {
      btn.classList.add('loading');
      btn.innerHTML = readingBarsSvg('loading');
      btn.title = 'DeepSeek TTS 合成中（点击停止）';
    } else if (mode === 'playing') {
      btn.classList.add('playing');
      btn.innerHTML = readingBarsSvg('playing');
      btn.title = '朗读中（点击停止）';
    } else {
      btn.innerHTML = SVG_SPEAKER_ON;
      btn.title = '朗读此条回复（DeepSeek 官方 TTS）';
    }
  }

  function stopTts() {
    if (voice.ttsCtrl) {
      try { voice.ttsCtrl.abort(); } catch {}
      voice.ttsCtrl = null;
    }
    if (voice.ttsCtx) {
      try { voice.ttsCtx.close().catch(() => {}); } catch {}
      voice.ttsCtx = null;
    }
    if (voice.audioEl) {
      try { voice.audioEl.pause(); voice.audioEl.src = ''; } catch {}
      voice.audioEl = null;
    }
    if (voice.audioUrl) {
      try { URL.revokeObjectURL(voice.audioUrl); } catch {}
      voice.audioUrl = null;
    }
    try { window.speechSynthesis?.cancel(); } catch {}
    if (voice.playingBtn) {
      setBtnState(voice.playingBtn, 'idle');
      voice.playingBtn = null;
    }
    voice.playingText = '';
    const stopBarBtn = $('ttsStopBtn');
    if (stopBarBtn) stopBarBtn.style.display = 'none';
  }

  function speakBrowserFallback(text, btn, seq) {
    if (!window.speechSynthesis) throw new Error('浏览器不支持 SpeechSynthesis');
    const clean = String(text || '')
      .replace(/```[\s\S]*?```/g, ' 代码段已略过 ')
      .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
      .replace(/[#*_`>|]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 1200);
    if (!clean) return;
    const u = new SpeechSynthesisUtterance(clean);
    u.lang = /[\u4e00-\u9fff]/.test(clean) ? 'zh-CN' : 'en-US';
    u.rate = voice.speed;
    u.onend = () => { if (voice.ttsSeq === seq) stopTts(); };
    u.onerror = () => { if (voice.ttsSeq === seq) stopTts(); };
    setBtnState(btn, 'playing');
    const stopBarBtn = $('ttsStopBtn');
    if (stopBarBtn) stopBarBtn.style.display = '';
    window.speechSynthesis.speak(u);
  }

  async function speakText(text, btn = null) {
    const raw = String(text || '').trim();
    if (!raw) return;
    if (voice.playingText === raw && (voice.ttsCtrl || voice.audioEl || window.speechSynthesis?.speaking)) {
      stopTts();
      return;
    }
    stopTts();
    const seq = ++voice.ttsSeq;
    voice.playingBtn = btn;
    voice.playingText = raw;
    setBtnState(btn, 'loading');
    const stopBarBtn = $('ttsStopBtn');
    if (stopBarBtn) stopBarBtn.style.display = '';

    const serverReady = voice.serverStatus ? Boolean(voice.serverStatus.tts?.ready) : true;
    const AudioCtx = window.AudioContext || window.webkitAudioContext;

    if (serverReady && AudioCtx) {
      // Create AudioContext synchronously inside user click gesture so iOS Safari unlocks playback!
      const ctrl = new AbortController();
      const ctx = new AudioCtx();
      if (ctx.state === 'suspended') { try { ctx.resume().catch(() => {}); } catch {} }
      voice.ttsCtrl = ctrl;
      voice.ttsCtx = ctx;

      try {
        const res = await fetch('/api/voice/tts', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ text: raw, voice: voice.ttsVoice, speed: voice.speed, format: 'pcm', stream: true }),
          signal: ctrl.signal,
        });
        if (!res.ok || !res.body) throw new Error(`TTS HTTP ${res.status}`);
        const sampleRate = Math.max(8000, Number(res.headers.get('X-Sample-Rate') || 24000));
        const reader = res.body.getReader();
        ctrl.signal.addEventListener('abort', () => { try { reader.cancel().catch(() => {}); } catch {} });

        let nextTime = 0;
        let activeSources = 0;
        let streamDone = false;
        let rest = new Uint8Array(0);
        let startedPlaying = false;

        for (;;) {
          const { done, value } = await reader.read();
          if (done || ctrl.signal.aborted) break;
          if (!value?.length) continue;
          const bytes = new Uint8Array(rest.length + value.length);
          bytes.set(rest);
          bytes.set(value, rest.length);
          const samples = pcm16ToFloat32(bytes);
          rest = bytes.slice(samples.length * 2);
          if (!samples.length) continue;

          const audioBuf = ctx.createBuffer(1, samples.length, sampleRate);
          audioBuf.copyToChannel(samples, 0);
          const source = ctx.createBufferSource();
          source.buffer = audioBuf;
          source.connect(ctx.destination);
          nextTime = Math.max(nextTime, ctx.currentTime + (startedPlaying ? 0 : START_DELAY));
          activeSources++;
          source.onended = () => {
            activeSources = Math.max(0, activeSources - 1);
            if (streamDone && activeSources === 0 && voice.ttsSeq === seq && voice.ttsCtrl === ctrl) {
              stopTts();
            }
          };
          source.start(nextTime);
          nextTime += audioBuf.duration;
          if (!startedPlaying) {
            startedPlaying = true;
            setBtnState(btn, 'playing');
          }
        }
        streamDone = true;
        if (ctrl.signal.aborted || voice.ttsSeq !== seq) return;
        if (activeSources === 0 || ctx.currentTime >= nextTime + 0.05) {
          stopTts();
        }
        return;
      } catch {
        if (ctrl.signal.aborted || voice.ttsCtrl !== ctrl || voice.ttsSeq !== seq) return;
        try { ctx.close().catch(() => {}); } catch {}
        voice.ttsCtx = null;
        voice.ttsCtrl = null;
        // Fall through to browser SpeechSynthesis cleanly
      }
    }
    if (voice.ttsSeq !== seq) return;
    try {
      speakBrowserFallback(raw, btn, seq);
    } catch {
      stopTts();
    }
  }

  function syncVoiceToolbar() {
    const autoBtn = $('ttsAutoBtn');
    if (autoBtn) {
      autoBtn.classList.toggle('active', voice.autoSpeak);
      autoBtn.innerHTML = voice.autoSpeak
        ? `${SVG_SPEAKER_ON}<span>AUTO</span>`
        : `${SVG_SPEAKER_OFF}<span>TTS</span>`;
    }
  }

  function maybeAutoSpeak(sessionKey, turns) {
    if (!voice.autoSpeak || !sessionKey || !Array.isArray(turns) || !turns.length) return;
    const last = turns[turns.length - 1];
    if (!last?.done || !last.texts?.length) return;
    const full = last.texts.join('\n\n').trim();
    if (!full) return;
    const sig = `${sessionKey}:${turns.length}:${full.length}:${full.slice(-24)}`;
    if (voice.spokenSigs.has(sig)) return;
    voice.spokenSigs.add(sig);
    if (voice.spokenSigs.size > 60) voice.spokenSigs.delete(voice.spokenSigs.values().next().value);
    speakText(full, null);
  }

  function seedSpokenTurns(sessionKey, turns) {
    if (!sessionKey || !Array.isArray(turns) || !turns.length) return;
    const last = turns[turns.length - 1];
    if (!last?.done || !last.texts?.length) return;
    const full = last.texts.join('\n\n').trim();
    if (!full) return;
    voice.spokenSigs.add(`${sessionKey}:${turns.length}:${full.length}:${full.slice(-24)}`);
  }

  function initVoiceUI() {
    syncVoiceToolbar();
    const micBtn = $('micBtn');
    if (micBtn) {
      micBtn.onclick = () => {
        if (voice.recording) stopRecording({ submit: true });
        else if (voice.transcribing) cancelVoiceInput();
        else startRecording();
      };
    }
    const doneBtn = $('voiceRecDone');
    if (doneBtn) doneBtn.onclick = () => stopRecording({ submit: true });
    const cancelBtn = $('voiceRecCancel');
    if (cancelBtn) cancelBtn.onclick = () => cancelVoiceInput();
    const langBtn = $('voiceLangBtn');
    if (langBtn) {
      langBtn.textContent = voice.lang.toUpperCase();
      langBtn.onclick = () => {
        const idx = (LANGS.indexOf(voice.lang) + 1) % LANGS.length;
        voice.lang = LANGS[idx];
        try { localStorage.setItem('fmux_asr_lang', voice.lang); } catch {}
        langBtn.textContent = voice.lang.toUpperCase();
      };
    }
    const uploadBtn = $('voiceUploadBtn');
    const fileInput = $('voiceFileInput');
    if (uploadBtn && fileInput) {
      uploadBtn.onclick = () => fileInput.click();
      fileInput.onchange = async () => {
        const file = fileInput.files?.[0];
        fileInput.value = '';
        if (!file) return;
        const op = ++voice.opSeq;
        await sendAudioToAsr(file, file.type || 'audio/webm', op);
      };
    }
    const autoBtn = $('ttsAutoBtn');
    if (autoBtn) {
      autoBtn.onclick = () => {
        voice.autoSpeak = !voice.autoSpeak;
        try { localStorage.setItem('fmux_tts_auto', voice.autoSpeak ? '1' : '0'); } catch {}
        if (!voice.autoSpeak) stopTts();
        syncVoiceToolbar();
      };
    }
    const stopBtn = $('ttsStopBtn');
    if (stopBtn) stopBtn.onclick = () => stopTts();
  }

  window.PRTSVoice = {
    init: initVoiceUI,
    setStatus(st) { voice.serverStatus = st || null; },
    speakText,
    stopTts,
    cancelVoiceInput,
    maybeAutoSpeak,
    seedSpokenTurns,
    get state() { return voice; },
  };
})();
