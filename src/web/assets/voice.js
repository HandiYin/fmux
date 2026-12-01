// PRTS // WebMUX Voice Engine (DeepSeek SenseVoice ASR + MeloTTS OfflineTts + Browser Fallback)
(() => {
  const TARGET_SR = 16000;
  const LANGS = ['auto', 'zh', 'en', 'ja', 'ko'];
  const SPEEDS = [1.0, 1.15, 1.3, 0.9];

  const voice = {
    serverStatus: null,
    lang: (() => { try { return localStorage.getItem('fmux_asr_lang') || 'auto'; } catch { return 'auto'; } })(),
    autoSpeak: (() => { try { return localStorage.getItem('fmux_tts_auto') === '1'; } catch { return false; } })(),
    speed: (() => { try { const v = Number(localStorage.getItem('fmux_tts_speed')); return Number.isFinite(v) && v >= 0.7 && v <= 1.6 ? v : 1.05; } catch { return 1.05; } })(),
    recording: false,
    transcribing: false,
    recStartAt: 0,
    recTimer: null,
    rafId: null,
    stream: null,
    audioCtx: null,
    sourceNode: null,
    procNode: null,
    analyser: null,
    pcmChunks: [],
    inputSampleRate: 48000,
    mediaRecorder: null,
    mediaChunks: [],
    // TTS playback state
    audioEl: null,
    audioUrl: null,
    playingBtn: null,
    playingText: '',
    spokenSigs: new Set(),
    flashTimer: null,
  };

  const $ = (id) => document.getElementById(id);

  function downsampleTo16k(chunks, inputRate) {
    let total = 0;
    for (const c of chunks) total += c.length;
    if (!total) return new Float32Array(0);
    const merged = new Float32Array(total);
    let offset = 0;
    for (const c of chunks) {
      merged.set(c, offset);
      offset += c.length;
    }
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
    const buf = new ArrayBuffer(44 + samples.length * 2);
    const v = new DataView(buf);
    const writeStr = (off, s) => { for (let i = 0; i < s.length; i++) v.setUint8(off + i, s.charCodeAt(i)); };
    writeStr(0, 'RIFF');
    v.setUint32(4, 36 + samples.length * 2, true);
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
    v.setUint32(40, samples.length * 2, true);
    for (let i = 0; i < samples.length; i++) {
      const s = Math.max(-1, Math.min(1, samples[i]));
      v.setInt16(44 + i * 2, s < 0 ? Math.round(s * 32768) : Math.round(s * 32767), true);
    }
    return new Blob([buf], { type: 'audio/wav' });
  }

  function fmtDur(ms) {
    const sec = Math.max(0, Math.floor(ms / 1000));
    return `${String(Math.floor(sec / 60)).padStart(2, '0')}:${String(sec % 60).padStart(2, '0')}`;
  }

  function showRecBar({ mode = 'hidden', msg = '', showUpload = false } = {}) {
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
    if (meters) meters.style.display = mode === 'recording' ? 'inline-flex' : 'none';
    const actRec = $('voiceRecActions');
    if (actRec) actRec.style.display = mode === 'recording' ? 'inline-flex' : 'none';
    const upBtn = $('voiceUploadBtn');
    if (upBtn) upBtn.style.display = showUpload ? 'inline-flex' : 'none';
    const langBtn = $('voiceLangBtn');
    if (langBtn) langBtn.textContent = voice.lang.toUpperCase();
  }

  function flashVoiceStatus(msg, ms = 2600, { isError = false, showUpload = false } = {}) {
    showRecBar({ mode: isError ? 'error' : 'info', msg, showUpload });
    if (!showUpload) {
      voice.flashTimer = setTimeout(() => {
        if (!voice.recording && !voice.transcribing) showRecBar({ mode: 'hidden' });
      }, ms);
    }
  }

  function cleanupAudioCapture() {
    if (voice.recTimer) { clearInterval(voice.recTimer); voice.recTimer = null; }
    if (voice.rafId) { cancelAnimationFrame(voice.rafId); voice.rafId = null; }
    try { voice.procNode?.disconnect(); } catch {}
    try { voice.sourceNode?.disconnect(); } catch {}
    try { voice.audioCtx?.close(); } catch {}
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

  async function sendAudioToAsr(blob, mimeType = 'audio/wav') {
    voice.transcribing = true;
    $('micBtn')?.classList.add('busy');
    showRecBar({ mode: 'busy', msg: '⏳ SenseVoice 本地识别中…' });
    try {
      const url = `/api/voice/asr?lang=${encodeURIComponent(voice.lang)}`;
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': mimeType || 'audio/wav' },
        body: blob,
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || `ASR HTTP ${res.status}`);
      if (!data.text) {
        flashVoiceStatus('未识别到清晰语音，请重试', 2400, { isError: true });
        return;
      }
      insertTextIntoDraft(data.text);
      flashVoiceStatus(`✓ SenseVoice · ${data.elapsedMs || 0}ms（已填入草稿，可编辑后发送）`, 2800);
    } catch (err) {
      flashVoiceStatus(`识别失败：${err.message}`, 3600, { isError: true });
    } finally {
      voice.transcribing = false;
      $('micBtn')?.classList.remove('busy');
    }
  }

  async function startRecording() {
    if (voice.recording || voice.transcribing) return;
    if (!navigator.mediaDevices?.getUserMedia) {
      const insecure = !window.isSecureContext;
      flashVoiceStatus(
        insecure
          ? '非 HTTPS 地址浏览器禁止实时麦克风（可改用 Tailscale HTTPS 或点右侧上传/录音）'
          : '当前浏览器不支持麦克风采集，可点右侧上传音频识别',
        6000,
        { isError: true, showUpload: true },
      );
      return;
    }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      });
      voice.stream = stream;
      voice.recording = true;
      voice.recStartAt = Date.now();
      voice.pcmChunks = [];
      voice.mediaChunks = [];
      $('micBtn')?.classList.add('recording');

      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      if (AudioCtx) {
        const ctx = new AudioCtx();
        voice.audioCtx = ctx;
        voice.inputSampleRate = ctx.sampleRate || 48000;
        const src = ctx.createMediaStreamSource(stream);
        const analyser = ctx.createAnalyser();
        analyser.fftSize = 64;
        const proc = ctx.createScriptProcessor(4096, 1, 1);
        proc.onaudioprocess = (e) => {
          if (!voice.recording) return;
          const ch = e.inputBuffer.getChannelData(0);
          voice.pcmChunks.push(new Float32Array(ch));
        };
        src.connect(analyser);
        src.connect(proc);
        proc.connect(ctx.destination);
        voice.sourceNode = src;
        voice.analyser = analyser;
        voice.procNode = proc;

        const bins = new Uint8Array(analyser.frequencyBinCount);
        const animateMeter = () => {
          if (!voice.recording || !voice.analyser) return;
          voice.analyser.getByteFrequencyData(bins);
          const bars = $('voiceMeters')?.children;
          if (bars) {
            for (let i = 0; i < bars.length; i++) {
              const v = bins[Math.min(bins.length - 1, 1 + i * 2)] || 0;
              const h = Math.max(4, Math.min(18, Math.round((v / 255) * 18)));
              bars[i].style.height = `${h}px`;
            }
          }
          voice.rafId = requestAnimationFrame(animateMeter);
        };
        voice.rafId = requestAnimationFrame(animateMeter);
      } else if (typeof MediaRecorder === 'function') {
        const mr = new MediaRecorder(stream);
        mr.ondataavailable = (ev) => { if (ev.data?.size) voice.mediaChunks.push(ev.data); };
        mr.start(250);
        voice.mediaRecorder = mr;
      }

      showRecBar({ mode: 'recording', msg: 'REC 00:00 · 说话中…' });
      voice.recTimer = setInterval(() => {
        if (!voice.recording) return;
        const elapsed = Date.now() - voice.recStartAt;
        const msgEl = $('voiceRecMsg');
        if (msgEl) msgEl.textContent = `REC ${fmtDur(elapsed)} · 点击 ✓ 结束识别`;
        if (elapsed >= 60000) stopRecording({ submit: true });
      }, 250);
    } catch (err) {
      cleanupAudioCapture();
      flashVoiceStatus(`无法打开麦克风：${err.message}`, 4500, { isError: true, showUpload: true });
    }
  }

  async function stopRecording({ submit = true } = {}) {
    if (!voice.recording) return;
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
    if (!submit) {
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
      await sendAudioToAsr(wavBlob, 'audio/wav');
    } else if (mChunks.length) {
      const blob = new Blob(mChunks, { type: mr?.mimeType || 'audio/webm' });
      await sendAudioToAsr(blob, blob.type || 'audio/webm');
    } else {
      showRecBar({ mode: 'hidden' });
    }
  }

  // ---- TTS Playback (Server MeloTTS + Web SpeechSynthesis fallback) ----
  function stopTts() {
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
      voice.playingBtn.classList.remove('playing', 'loading');
      voice.playingBtn.textContent = '🔊';
      voice.playingBtn.title = '朗读此条回复（MeloTTS 本地语音）';
      voice.playingBtn = null;
    }
    voice.playingText = '';
    const stopBarBtn = $('ttsStopBtn');
    if (stopBarBtn) stopBarBtn.style.display = 'none';
  }

  function speakBrowserFallback(text, btn) {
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
    u.onend = () => stopTts();
    u.onerror = () => stopTts();
    if (btn) {
      btn.classList.remove('loading');
      btn.classList.add('playing');
      btn.textContent = '■';
      btn.title = '停止朗读';
    }
    const stopBarBtn = $('ttsStopBtn');
    if (stopBarBtn) stopBarBtn.style.display = '';
    window.speechSynthesis.speak(u);
  }

  async function speakText(text, btn = null) {
    const raw = String(text || '').trim();
    if (!raw) return;
    if (voice.playingText === raw && (voice.audioEl || window.speechSynthesis?.speaking)) {
      stopTts();
      return;
    }
    stopTts();
    voice.playingBtn = btn;
    voice.playingText = raw;
    if (btn) {
      btn.classList.add('loading');
      btn.textContent = '…';
      btn.title = 'MeloTTS 合成中…';
    }
    const stopBarBtn = $('ttsStopBtn');
    if (stopBarBtn) stopBarBtn.style.display = '';

    const serverReady = voice.serverStatus ? Boolean(voice.serverStatus.tts?.ready) : true;
    if (serverReady) {
      try {
        const res = await fetch('/api/voice/tts', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ text: raw, speed: voice.speed }),
        });
        if (!res.ok) throw new Error(`TTS HTTP ${res.status}`);
        const blob = await res.blob();
        if (voice.playingText !== raw) return; // cancelled while fetching
        const url = URL.createObjectURL(blob);
        voice.audioUrl = url;
        const audio = new Audio(url);
        voice.audioEl = audio;
        audio.onended = () => stopTts();
        audio.onerror = () => stopTts();
        if (btn) {
          btn.classList.remove('loading');
          btn.classList.add('playing');
          btn.textContent = '■';
          btn.title = '停止朗读';
        }
        await audio.play();
        return;
      } catch {
        if (voice.playingText !== raw) return;
        // Fallback to browser SpeechSynthesis cleanly
      }
    }
    try {
      speakBrowserFallback(raw, btn);
    } catch {
      stopTts();
    }
  }

  function syncVoiceToolbar() {
    const autoBtn = $('ttsAutoBtn');
    if (autoBtn) {
      autoBtn.classList.toggle('active', voice.autoSpeak);
      autoBtn.textContent = voice.autoSpeak ? '🔊 AUTO' : '🔇 TTS';
    }
    const spdBtn = $('ttsSpeedBtn');
    if (spdBtn) spdBtn.textContent = `${voice.speed.toFixed(2).replace(/0$/, '')}x`;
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
        else startRecording();
      };
    }
    const doneBtn = $('voiceRecDone');
    if (doneBtn) doneBtn.onclick = () => stopRecording({ submit: true });
    const cancelBtn = $('voiceRecCancel');
    if (cancelBtn) cancelBtn.onclick = () => stopRecording({ submit: false });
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
        await sendAudioToAsr(file, file.type || 'audio/webm');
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
    const spdBtn = $('ttsSpeedBtn');
    if (spdBtn) {
      spdBtn.onclick = () => {
        const idx = (SPEEDS.findIndex((s) => Math.abs(s - voice.speed) < 0.08) + 1) % SPEEDS.length;
        voice.speed = SPEEDS[idx];
        try { localStorage.setItem('fmux_tts_speed', String(voice.speed)); } catch {}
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
    maybeAutoSpeak,
    seedSpokenTurns,
    get state() { return voice; },
  };
})();
