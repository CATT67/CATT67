/**
 * SplatVoice Web App —— 界面与应用逻辑（v5：Auto Wah 面板，与视频教程一致）
 * 左侧 8 个控件完整复刻教程 Auto Wah（Envelope Filter）：
 *   Filter Mode(HPF) / Polarity(Positive) / Depth 80% / Amount 12% /
 *   Volume 0dB / Release 800ms / Sensitivity 11% / Speed 44%
 * 拖动即时 Worker 渲染并自动试听。依赖 js/dsp.js + js/worker.js。
 */
'use strict';

const App = (() => {
  // ---------- 状态 ----------
  const state = {
    ctx: null,
    sampleRate: 48000,
    originalPCM: null,
    processedPCM: null,
    src: null,
    analyser: null,
    rafId: 0,
    isPlaying: false,
    bypass: false,
    autoPlay: true
  };

  let worker = null;
  let reqId = 0;
  let pendingId = -1;
  let renderTimer = null;

  const $ = (id) => document.getElementById(id);

  // ---------- 效果器控件（视频版：低通 + 变化快慢 + 声音粗细） ----------
  const CONTROLS = [
    { type: 'slider', key: 'lowPass', label: '低通滤波', min: 0, max: 100, step: 1, unit: '%', value: 50 },
    { type: 'slider', key: 'sweepSpeed', label: '变化快慢', min: 0, max: 100, step: 1, unit: '%', value: 50, display: (v) => parseFloat((2.0 - (v / 100) * 1.9).toFixed(2)) + 's' },
    { type: 'slider', key: 'shape', label: '声音粗细', min: -100, max: 100, step: 1, unit: '', value: 0 },
    { type: 'slider', key: 'volume', label: '音量', min: -12, max: 12, step: 0.5, unit: ' dB', value: 0 }
  ];

  // 读取控件当前值
  function getControlValue(c) {
    if (c.type === 'select') return $('ctl-' + c.key).value;
    if (c.type === 'seg') return $('ctl-' + c.key).dataset.value;
    return parseFloat($('ctl-' + c.key).value);
  }

  function setControlValue(c, v) {
    if (c.type === 'select') { $('ctl-' + c.key).value = v; return; }
    if (c.type === 'seg') {
      $('ctl-' + c.key).dataset.value = v;
      refreshSeg(c);
      return;
    }
    $('ctl-' + c.key).value = v;
    updateRowValue(c);
  }

  // 合成 Auto Wah 参数（视频版）
  function buildParams() {
    const v = {};
    CONTROLS.forEach((c) => { v[c.key] = getControlValue(c); });
    const k = (v.shape || 0) / 100; // 声音粗细：负=粗，正=细，0=原声
    return {
      engine: 'autowah',
      lowPass: v.lowPass / 100,
      sweepSpeed: v.sweepSpeed / 100,
      pitchShift: k * 12.0,
      formantGlobal: k * 12.0,
      formantMid: k * 3.0,
      formantLow: 0.0,
      formantHigh: 0.0,
      volumeDb: v.volume,
      playbackRate: $('speed') ? parseFloat($('speed').value) : 1.0
    };
  }

  // ---------- 初始化 ----------
  function init() {
    buildControls();
    bindEvents();
    initWorker();
    drawStaticWaveform();
    refreshMicStatus();
  }

  function initWorker() {
    if (typeof Worker === 'undefined') {
      setStatus('当前浏览器不支持 Web Worker，将退化为页面内渲染（长音频可能卡顿）');
      return;
    }
    try {
      worker = new Worker('js/worker.js');
      worker.onmessage = (e) => {
        const m = e.data;
        if (!m || m.id !== pendingId) return;
        if (!m.ok) { setStatus('处理出错：' + (m.error || '未知')); return; }
        state.processedPCM = new Float64Array(m.pcm);
        setStatus('已更新 · 自动试听');
        if (state.autoPlay && !state.bypass) {
          playPCM(state.processedPCM, true);
        }
      };
      worker.onerror = (e) => {
        setStatus('Worker 错误：' + (e.message || '未知'));
      };
    } catch (e) {
      worker = null;
      setStatus('Worker 创建失败：' + e.message);
    }
  }

  function getCtx() {
    if (!state.ctx) state.ctx = new (window.AudioContext || window.webkitAudioContext)();
    if (state.ctx.state === 'suspended') state.ctx.resume();
    return state.ctx;
  }

  // ---------- 控件构建 ----------
  function buildControls() {
    const root = $('params');
    root.innerHTML = '';
    CONTROLS.forEach((c) => {
      if (c.type === 'select') root.appendChild(makeSelectRow(c));
      else if (c.type === 'seg') root.appendChild(makeSegRow(c));
      else root.appendChild(makeSliderRow(c));
    });
  }

  function makeHead(c) {
    const head = document.createElement('div');
    head.className = 'param-head';
    const label = document.createElement('label');
    label.textContent = c.label;
    head.appendChild(label);
    return head;
  }

  function makeSelectRow(c) {
    const row = document.createElement('div');
    row.className = 'param-row';
    row.appendChild(makeHead(c));
    const sel = document.createElement('select');
    sel.id = 'ctl-' + c.key;
    sel.className = 'param-select';
    sel.setAttribute('aria-label', c.label);
    c.options.forEach((op) => {
      const o = document.createElement('option');
      o.value = op.value; o.textContent = op.text;
      if (op.value === c.value) o.selected = true;
      sel.appendChild(o);
    });
    sel.addEventListener('change', () => scheduleRender());
    row.appendChild(sel);
    return row;
  }

  function makeSegRow(c) {
    const row = document.createElement('div');
    row.className = 'param-row';
    row.appendChild(makeHead(c));
    const seg = document.createElement('div');
    seg.className = 'seg';
    seg.id = 'ctl-' + c.key;
    seg.dataset.value = c.value;
    seg.setAttribute('role', 'group');
    seg.setAttribute('aria-label', c.label);
    c.options.forEach((op) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.textContent = op.text;
      b.dataset.value = op.value;
      if (op.value === c.value) b.classList.add('active');
      b.addEventListener('click', () => {
        seg.dataset.value = op.value;
        refreshSeg(c);
        scheduleRender();
      });
      seg.appendChild(b);
    });
    row.appendChild(seg);
    return row;
  }

  function refreshSeg(c) {
    const seg = $('ctl-' + c.key);
    const cur = seg.dataset.value;
    Array.prototype.forEach.call(seg.children, (b) => {
      b.classList.toggle('active', b.dataset.value === cur);
    });
  }

  function makeSliderRow(c) {
    const row = document.createElement('div');
    row.className = 'param-row';
    const head = makeHead(c);
    const output = document.createElement('output');
    output.id = 'val-' + c.key;
    head.appendChild(output);
    row.appendChild(head);
    const input = document.createElement('input');
    input.type = 'range';
    input.id = 'ctl-' + c.key;
    input.min = c.min;
    input.max = c.max;
    input.step = c.step;
    input.value = c.value;
    input.setAttribute('aria-label', c.label);
    input.addEventListener('input', () => {
      updateRowValue(c);
      scheduleRender();
    });
    row.appendChild(input);
    updateRowValue(c);
    return row;
  }

  function updateRowValue(c, forced) {
    const input = $('ctl-' + c.key);
    const out = $('val-' + c.key);
    if (!input || !out) return;
    const v = forced !== undefined ? forced : parseFloat(input.value);
    if (c.display) out.textContent = c.display(v);
    else if (c.precision) out.textContent = v.toFixed(c.precision) + c.unit;
    else out.textContent = (c.step < 1 ? v.toFixed(1) : Math.round(v)) + c.unit;
    if (forced !== undefined) input.value = v;
  }

  // ---------- 渲染（Worker + 防抖） ----------
  function scheduleRender(delay) {
    if (renderTimer) clearTimeout(renderTimer);
    renderTimer = setTimeout(() => doRender(), delay !== undefined ? delay : 260);
  }

  function doRender() {
    if (!state.originalPCM) return;
    const params = buildParams();
    const id = ++reqId;
    pendingId = id;
    setStatus('更新中…');
    if (!worker) {
      setTimeout(() => {
        try {
          const pcm = DSP.processOffline(state.originalPCM, state.sampleRate, params);
          if (id !== pendingId) return;
          state.processedPCM = pcm;
          setStatus('已更新 · 自动试听');
          if (state.autoPlay && !state.bypass) playPCM(state.processedPCM, true);
        } catch (err) {
          setStatus('处理出错：' + err.message);
        }
      }, 20);
      return;
    }
    worker.postMessage({ id, pcm: state.originalPCM, sampleRate: state.sampleRate, params });
  }

  function setStatus(text) {
    $('status').textContent = text;
  }

  // ---------- 事件绑定 ----------
  function bindEvents() {
    // @CATT 点击弹出菜单（小红书 / 抖音）
    const cattMenu = $('catt-menu');
    $('catt-link').addEventListener('click', (e) => {
      e.preventDefault();
      cattMenu.hidden = !cattMenu.hidden;
    });
    document.addEventListener('click', (e) => {
      if (!cattMenu.hidden && !e.target.closest('#catt-wrap')) {
        cattMenu.hidden = true;
      }
    });

    $('autoplay').addEventListener('change', (e) => { state.autoPlay = e.target.checked; });

    // 录音
    $('rec-start').addEventListener('click', startRecording);
    $('rec-stop').addEventListener('click', stopRecording);

    // 声音快慢
    $('speed').addEventListener('input', () => {
      $('speed-val').textContent = parseFloat($('speed').value).toFixed(2) + '×';
      scheduleRender(260);
    });

    // 点击上传区打开文件选择器（电脑 + 手机都能用）
    $('drop-zone').addEventListener('click', () => $('file-input').click());
    $('drop-zone').addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); $('file-input').click(); }
    });

    $('file-input').addEventListener('change', (e) => {
      const f = e.target.files && e.target.files[0];
      if (f) loadFile(f);
    });

    // 麦克风权限
    $('mic-request').addEventListener('click', requestMicPermission);

    const drop = $('drop-zone');
    ['dragenter', 'dragover'].forEach((ev) => drop.addEventListener(ev, (e) => { e.preventDefault(); drop.classList.add('drag'); }));
    ['dragleave', 'drop'].forEach((ev) => drop.addEventListener(ev, (e) => { e.preventDefault(); drop.classList.remove('drag'); }));
    drop.addEventListener('drop', (e) => {
      const f = e.dataTransfer.files && e.dataTransfer.files[0];
      if (f) loadFile(f);
    });

    $('play-wet').addEventListener('click', () => {
      if (!state.originalPCM) { flash('请先上传音频'); return; }
      const pcm = state.bypass ? state.originalPCM : (state.processedPCM || state.originalPCM);
      playPCM(pcm, !state.bypass && !!state.processedPCM);
    });
    $('play-dry').addEventListener('click', () => {
      if (!state.originalPCM) { flash('请先上传音频'); return; }
      playPCM(state.originalPCM, false);
    });
    $('stop').addEventListener('click', stopPCM);

    $('export-wav').addEventListener('click', onExportWav);
    $('export-video').addEventListener('click', () => {
      if (!pickExportPCM()) return;
      $('video-modal').hidden = false;
    });
    $('video-wave').addEventListener('click', () => { $('video-modal').hidden = true; exportVideo('wave'); });
    $('video-spectrum').addEventListener('click', () => { $('video-modal').hidden = true; exportVideo('spectrum'); });
    $('video-cancel').addEventListener('click', () => { $('video-modal').hidden = true; });
    $('video-modal-mask').addEventListener('click', () => { $('video-modal').hidden = true; });
  }

  // ---------- 文件加载 ----------
  function setInput(buf, name) {
    const MAX_SEC = 60; // 音频时长上限：1 分钟
    const sampleRate = buf.sampleRate;
    let data = buf.getChannelData(0);
    let truncated = false;
    const maxSamples = Math.floor(MAX_SEC * sampleRate);
    if (data.length > maxSamples) {
      const d2 = new Float32Array(maxSamples);
      d2.set(data.subarray(0, maxSamples));
      data = d2;
      truncated = true;
    }
    const pcm = new Float64Array(data.length);
    for (let i = 0; i < data.length; i++) pcm[i] = data[i];
    state.sampleRate = sampleRate;
    state.originalPCM = pcm;
    state.processedPCM = null;
    $('file-name').textContent = name;
    $('file-duration').textContent = '时长：' + (data.length / sampleRate).toFixed(2) + ' 秒';
    $('file-meta').textContent = sampleRate + ' Hz · ' + buf.numberOfChannels + ' 声道';
    stopPCM();
    drawWaveformPreview(pcm);
    $('drop-zone').classList.add('loaded');
    $('drop-hint').textContent = '已载入 · 自动渲染';
    scheduleRender(150);
    if (truncated) flash('音频超过 60 秒，已截取前 60 秒');
  }

  function loadFile(file) {
    setStatus('正在载入 ' + file.name + ' …');
    getCtx(); // 在用户手势上下文里激活 AudioContext（移动端播放需要）
    const reader = new FileReader();
    reader.onload = (e) => {
      const ctx = getCtx();
      ctx.decodeAudioData(e.target.result).then((buf) => {
        setInput(buf, file.name);
        flash('音频已载入，自动渲染中…');
      }).catch((err) => {
        // 音频解码失败：若是视频，回退为提取视频内的音轨
        if (isVideoFile(file)) {
          flash('正在从视频提取音频…');
          extractAudioFromVideo(file, (buf) => {
            setInput(buf, file.name);
            flash('视频音频已提取，自动渲染中…');
          }, (err2) => {
            flash('无法读取该文件：' + (err2 && err2.message ? err2.message : '未知错误'));
          });
        } else {
          flash('无法解码该音频：' + err.message);
        }
      });
    };
    reader.onerror = () => flash('文件读取失败');
    reader.readAsArrayBuffer(file);
  }

  function isVideoFile(file) {
    if (file && /^video\//.test(file.type)) return true;
    const n = (file && file.name) || '';
    return /\.(mp4|mov|m4v|webm|3gp|mkv|avi|flv)$/i.test(n);
  }

  // 视频 → 音频：用 <video> 元素 + Web Audio 实时采集音轨（decodeAudioData 无法解码视频时的兜底）
  function extractAudioFromVideo(file, onOk, onErr) {
    const url = URL.createObjectURL(file);
    const media = document.createElement('video');
    media.src = url;
    media.playsInline = true;
    media.muted = true;
    media.preload = 'auto';

    const ctx = getCtx();
    let src = null, sp = null, gain = null, chunks = [];
    let finished = false, gotData = false, watchTimer = null;
    const sampleRate = ctx.sampleRate;

    function collectedSeconds() {
      const total = chunks.reduce((s, c) => s + c.length, 0);
      return total / sampleRate;
    }

    function cleanup() {
      try { if (watchTimer) clearInterval(watchTimer); } catch (e) {}
      try { if (sp) sp.disconnect(); } catch (e) {}
      try { if (gain) gain.disconnect(); } catch (e) {}
      try { if (src) src.disconnect(); } catch (e) {}
      try { media.pause(); } catch (e) {}
      URL.revokeObjectURL(url);
    }

    function finishOk() {
      if (finished) return;
      finished = true;
      const total = chunks.reduce((s, c) => s + c.length, 0);
      if (total === 0) { cleanup(); onErr(new Error('未能从视频提取到音频')); return; }
      const pcm = new Float32Array(total);
      let off = 0;
      chunks.forEach((c) => { pcm.set(c, off); off += c.length; });
      const buf = ctx.createBuffer(1, total, sampleRate);
      buf.copyToChannel(pcm, 0);
      cleanup();
      onOk(buf);
    }

    function tryPlay() {
      const p = media.play();
      if (p && p.catch) p.catch(() => {});
    }

    media.onloadedmetadata = async () => {
      try {
        if (ctx.state === 'suspended') await ctx.resume();
        src = ctx.createMediaElementSource(media);
      } catch (e) {
        if (!finished) { finished = true; cleanup(); onErr(new Error('无法读取视频音频流')); }
        return;
      }
      sp = ctx.createScriptProcessor(2048, 1, 1);
      gain = ctx.createGain();
      gain.gain.value = 0.0001; // 极小非零：避免移动端把“完全静音”的链路优化掉，导致采集中断
      src.connect(sp);
      sp.connect(gain);
      gain.connect(ctx.destination);
      sp.onaudioprocess = (e) => {
        if (finished) return;
        const d = e.inputBuffer.getChannelData(0);
        chunks.push(new Float32Array(d));
        gotData = true;
      };
      tryPlay();

      const want = (media.duration && isFinite(media.duration)) ? media.duration : 60;
      // 监控：兜住 onended 提前触发 / 播放被意外暂停 / 已采够时长，保证完整采集
      watchTimer = setInterval(() => {
        if (finished) return;
        if (media.ended) { finishOk(); return; }
        if (gotData && want > 0 && collectedSeconds() >= want - 0.5) { finishOk(); return; }
        if (media.paused) tryPlay(); // 缓冲/后台导致的暂停，尝试恢复继续采集
      }, 400);

      // 超时兜底：始终给出结果，避免无反馈卡住
      setTimeout(() => {
        if (finished) return;
        if (!gotData) { finished = true; cleanup(); onErr(new Error('视频音频提取失败（可能格式不受支持）')); }
        else finishOk();
      }, Math.max(6, want + 5) * 1000);
    };

    media.onended = () => finishOk();
    media.onerror = () => {
      if (finished) return;
      finished = true;
      cleanup();
      onErr(new Error('视频读取失败'));
    };
  }

  // ---------- 录音（录完自动变声） ----------
  let mediaRecorder = null, recChunks = [], recStream = null, recTimer = null, recStartTs = 0;

  async function startRecording() {
    if (!navigator.mediaDevices || !window.MediaRecorder) { flash('当前浏览器不支持录音'); return; }
    try {
      recStream = await navigator.mediaDevices.getUserMedia({ audio: true });
    } catch (e) {
      const panel = $('mic-panel');
      if (panel) panel.open = true;
      const st = $('mic-status');
      if (st) st.textContent = '权限状态：被拒绝 / 不可用';
      flash('无法使用麦克风：' + (e && e.message ? e.message : '权限被拒绝') + '（可在下方面板重新请求）');
      return;
    }
    recChunks = [];
    try {
      mediaRecorder = new MediaRecorder(recStream);
    } catch (e) {
      flash('录音初始化失败：' + e.message);
      recStream.getTracks().forEach(t => t.stop());
      recStream = null;
      return;
    }
    mediaRecorder.ondataavailable = (e) => { if (e.data && e.data.size) recChunks.push(e.data); };
    mediaRecorder.onstop = onRecordingStop;
    mediaRecorder.start();
    recStartTs = Date.now();
    $('rec-start').disabled = true;
    $('rec-stop').disabled = false;
    $('rec-status').textContent = '录音中… 0.0s';
    recTimer = setInterval(() => {
      const el = (Date.now() - recStartTs) / 1000;
      $('rec-status').textContent = '录音中… ' + el.toFixed(1) + 's';
      if (el >= 60) {
        $('rec-status').textContent = '已达 60 秒上限，自动停止';
        stopRecording();
      }
    }, 100);
  }

  function stopRecording() {
    if (mediaRecorder && mediaRecorder.state !== 'inactive') mediaRecorder.stop();
  }

  async function onRecordingStop() {
    clearInterval(recTimer); recTimer = null;
    if (recStream) { recStream.getTracks().forEach(t => t.stop()); recStream = null; }
    $('rec-start').disabled = false;
    $('rec-stop').disabled = true;
    $('rec-status').textContent = '录音完成，变声渲染中…';
    try {
      const blob = new Blob(recChunks, { type: mediaRecorder.mimeType || 'audio/webm' });
      const ab = await blob.arrayBuffer();
      const buf = await getCtx().decodeAudioData(ab);
      const dur = buf.duration.toFixed(1);
      setInput(buf, '录音 ' + dur + 's');
      $('rec-status').textContent = '录音 ' + dur + 's · 已自动变声';
      flash('录音已载入，自动变声…');
    } catch (e) {
      $('rec-status').textContent = '解码失败，请重新录音';
      flash('录音解码失败：' + e.message);
    }
  }

  // ---------- 麦克风权限 ----------
  async function refreshMicStatus() {
    const el = $('mic-status');
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      el.textContent = '权限状态：浏览器不支持麦克风';
      return;
    }
    if (navigator.permissions && navigator.permissions.query) {
      try {
        const st = await navigator.permissions.query({ name: 'microphone' });
        const map = { granted: '已允许 ✓', denied: '已被拒绝', prompt: '尚未决定（点下方按钮请求）' };
        el.textContent = '权限状态：' + (map[st.state] || st.state);
        try {
          st.onchange = () => { el.textContent = '权限状态：' + (map[st.state] || st.state); };
        } catch (e) { /* ignore */ }
        return;
      } catch (e) { /* Safari 等不支持，回退 */ }
    }
    el.textContent = '权限状态：未知（点下方按钮请求）';
  }

  async function requestMicPermission() {
    const el = $('mic-status');
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      el.textContent = '权限状态：浏览器不支持麦克风';
      return;
    }
    el.textContent = '权限状态：请求中…';
    try {
      const s = await navigator.mediaDevices.getUserMedia({ audio: true });
      s.getTracks().forEach((t) => t.stop());
      el.textContent = '权限状态：已允许 ✓';
      flash('麦克风权限已允许，可以开始录音了');
    } catch (e) {
      el.textContent = '权限状态：被拒绝 / 不可用';
      flash('未获得麦克风权限，请在浏览器设置中开启后重试');
    }
  }

  // ---------- 播放与可视化 ----------
  async function playPCM(pcm, isProcessed) {
    stopPCM();
    const ctx = getCtx();
    try { if (ctx.state === 'suspended') await ctx.resume(); } catch (e) { /* ignore */ }
    const buf = ctx.createBuffer(1, pcm.length, state.sampleRate);
    const f32 = new Float32Array(pcm.length);
    for (let i = 0; i < pcm.length; i++) f32[i] = pcm[i];
    buf.copyToChannel(f32, 0);
    const src = ctx.createBufferSource();
    src.buffer = buf;
    const analyser = ctx.createAnalyser();
    analyser.fftSize = 2048;
    analyser.smoothingTimeConstant = 0.8;
    src.connect(analyser);
    analyser.connect(ctx.destination);
    src.onended = () => { state.isPlaying = false; };
    src.start();
    state.src = src;
    state.analyser = analyser;
    state.isPlaying = true;
    $('now-playing').textContent = '播放中：' + (isProcessed ? '变声' : '原声') + (state.bypass ? '（旁路）' : '');
    startViz();
  }

  function stopPCM() {
    if (state.src) { try { state.src.stop(); } catch (e) { /* ignore */ } state.src = null; }
    state.isPlaying = false;
    if (state.rafId) cancelAnimationFrame(state.rafId);
    state.rafId = 0;
    $('now-playing').textContent = '未播放';
  }

  function startViz() {
    if (state.rafId) cancelAnimationFrame(state.rafId);
    const wCv = $('viz-wave'), sCv = $('viz-spectrum');
    const wCtx = wCv.getContext('2d'), sCtx = sCv.getContext('2d');
    const timeData = new Uint8Array(state.analyser.fftSize);
    const freqData = new Uint8Array(state.analyser.frequencyBinCount);
    const draw = () => {
      if (!state.analyser || !state.isPlaying) { state.rafId = 0; return; }
      state.analyser.getByteTimeDomainData(timeData);
      state.analyser.getByteFrequencyData(freqData);
      drawWaveCanvas(wCtx, wCv.width, wCv.height, timeData, '#2ee6ff');
      drawFreqCanvas(sCtx, sCv.width, sCv.height, freqData, '#ff3d81');
      state.rafId = requestAnimationFrame(draw);
    };
    state.rafId = requestAnimationFrame(draw);
  }

  function drawWaveCanvas(c, w, h, data, color) {
    c.clearRect(0, 0, w, h);
    c.lineWidth = 2;
    c.strokeStyle = color;
    c.beginPath();
    for (let i = 0; i < data.length; i++) {
      const x = (i / data.length) * w;
      const y = (data[i] / 255) * h;
      if (i === 0) c.moveTo(x, y); else c.lineTo(x, y);
    }
    c.stroke();
  }

  function drawFreqCanvas(c, w, h, data, color) {
    c.clearRect(0, 0, w, h);
    const n = data.length;
    const barW = Math.max(1, w / n);
    for (let i = 0; i < n; i++) {
      const v = data[i] / 255;
      c.fillStyle = color;
      c.globalAlpha = 0.25 + 0.75 * v;
      c.fillRect(i * barW, h - v * h, barW, v * h);
    }
    c.globalAlpha = 1;
  }

  function drawStaticWaveform() {
    const wCv = $('viz-wave'), sCv = $('viz-spectrum');
    const wCtx = wCv.getContext('2d'), sCtx = sCv.getContext('2d');
    wCtx.clearRect(0, 0, wCv.width, wCv.height);
    wCtx.fillStyle = '#33476b'; wCtx.font = '13px sans-serif';
    wCtx.fillText('波形 (播放时实时更新)', 12, 20);
    sCtx.clearRect(0, 0, sCv.width, sCv.height);
    sCtx.fillStyle = '#33476b'; sCtx.font = '13px sans-serif';
    sCtx.fillText('频谱 (播放时实时更新)', 12, 20);
  }

  function drawWaveformPreview(pcm) {
    const cv = $('viz-wave');
    const c = cv.getContext('2d');
    c.clearRect(0, 0, cv.width, cv.height);
    const step = Math.max(1, Math.floor(pcm.length / cv.width));
    c.strokeStyle = '#2ee6ff';
    c.beginPath();
    for (let x = 0; x < cv.width; x++) {
      const idx = Math.min(pcm.length - 1, x * step);
      const y = (0.5 - pcm[idx] * 0.45) * cv.height;
      if (x === 0) c.moveTo(x, y); else c.lineTo(x, y);
    }
    c.stroke();
    c.fillStyle = '#33476b'; c.font = '13px sans-serif';
    c.fillText('输入波形', 12, 20);
  }

  // ---------- 导出 ----------
  function onExportWav() {
    const pcm = pickExportPCM();
    if (!pcm) return;
    const blob = DSP.encodeWav(pcm, state.sampleRate, 16);
    saveExport(blob, 'autowah_' + stamp() + '.wav', 'WAV');
  }

  async function exportVideo(mode) {
    const pcm = pickExportPCM();
    if (!pcm) return;
    if (!window.MediaRecorder) { flash('当前浏览器不支持视频录制'); return; }
    if (typeof document.createElement('canvas').captureStream !== 'function') { flash('当前浏览器不支持 Canvas 视频导出'); return; }
    const ctx = getCtx();
    if (ctx.state === 'suspended') { try { await ctx.resume(); } catch (e) {} }
    const sr = state.sampleRate;
    const duration = pcm.length / sr;
    const W = 1280, H = 720;

    // 音频链：bufferSource → analyser → mediaStreamDestination（导出期间不实时出声）
    const buf = ctx.createBuffer(1, pcm.length, sr);
    const f32 = new Float32Array(pcm.length);
    for (let i = 0; i < pcm.length; i++) f32[i] = pcm[i];
    buf.copyToChannel(f32, 0);
    const src = ctx.createBufferSource();
    src.buffer = buf;
    const analyser = ctx.createAnalyser();
    analyser.fftSize = 2048;
    analyser.smoothingTimeConstant = 0.8;
    const dest = ctx.createMediaStreamDestination();
    src.connect(analyser);
    analyser.connect(dest);

    const canvas = document.createElement('canvas');
    canvas.width = W; canvas.height = H;
    const c = canvas.getContext('2d');
    const cstream = canvas.captureStream(30);
    dest.stream.getAudioTracks().forEach((t) => cstream.addTrack(t));

    const mime = pickVideoMime();
    let rec;
    try {
      rec = new MediaRecorder(cstream, mime ? { mimeType: mime, videoBitsPerSecond: 5000000 } : undefined);
    } catch (err) {
      flash('视频录制初始化失败：' + err.message);
      return;
    }

    const chunks = [];
    let finished = false;
    let cancelled = false;
    let rafId = 0;
    const progBox = $('export-progress');
    const progText = $('export-progress-text');
    const progFill = $('export-progress-fill');
    const cancelBtn = $('export-cancel');

    function showProgress() {
      progText.textContent = '准备中… 0.0s / ' + duration.toFixed(1) + 's';
      progFill.style.width = '0%';
      progBox.hidden = false;
    }
    function updateProgress(t) {
      const pct = Math.min(100, Math.max(0, (t / duration) * 100));
      progText.textContent = '导出中 ' + Math.min(t, duration).toFixed(1) + 's / ' + duration.toFixed(1) + 's · ' + Math.round(pct) + '%';
      progFill.style.width = pct + '%';
    }
    function hideProgress() { progBox.hidden = true; cancelBtn.onclick = null; }

    function cleanup() {
      try { src.stop(); } catch (e) {}
      try { src.disconnect(); analyser.disconnect(); } catch (e) {}
      try { cstream.getTracks().forEach((t) => t.stop()); } catch (e) {}
      if (rafId) cancelAnimationFrame(rafId);
    }
    function finish() {
      if (finished) return;
      finished = true;
      try { rec.stop(); } catch (e) {}
    }

    rec.ondataavailable = (e) => { if (e.data && e.data.size) chunks.push(e.data); };
    rec.onerror = (e) => {
      cancelled = true;
      cleanup();
      hideProgress();
      flash('视频录制出错：' + (e && e.error && e.error.name ? e.error.name : '未知错误'));
    };
    rec.onstop = () => {
      cleanup();
      hideProgress();
      if (cancelled) { flash('已取消导出'); return; }
      if (!chunks.length) { flash('导出失败：未捕获到视频数据，请重试'); return; }
      const ext = (rec.mimeType || '').indexOf('mp4') >= 0 ? 'mp4' : 'webm';
      const blob = new Blob(chunks, { type: rec.mimeType || ('video/' + ext) });
      saveExport(blob, 'autowah_' + stamp() + '.' + ext, '视频');
    };

    const timeData = new Uint8Array(analyser.fftSize);
    const freqData = new Uint8Array(analyser.frequencyBinCount);
    const startTs = performance.now();
    function frame() {
      if (finished) return;
      const t = (performance.now() - startTs) / 1000;
      analyser.getByteTimeDomainData(timeData);
      analyser.getByteFrequencyData(freqData);
      drawVideoFrame(c, W, H, mode, timeData, freqData);
      updateProgress(t);
      if (t >= duration + 0.2) { finish(); return; }
      rafId = requestAnimationFrame(frame);
    }

    src.onended = () => { finish(); };
    cancelBtn.onclick = () => { cancelled = true; finish(); };

    showProgress();
    rec.start(200);
    src.start();
    rafId = requestAnimationFrame(frame);
  }

  function drawVideoFrame(c, W, H, mode, timeData, freqData) {
    c.fillStyle = '#081020';
    c.fillRect(0, 0, W, H);
    if (mode === 'wave') {
      c.lineWidth = 3;
      c.strokeStyle = '#2ee6ff';
      c.beginPath();
      for (let i = 0; i < timeData.length; i++) {
        const x = (i / timeData.length) * W;
        const y = (timeData[i] / 255) * H;
        if (i === 0) c.moveTo(x, y); else c.lineTo(x, y);
      }
      c.stroke();
    } else {
      const n = freqData.length;
      const barW = Math.max(2, W / n);
      for (let i = 0; i < n; i++) {
        const v = freqData[i] / 255;
        c.fillStyle = '#ff3d81';
        c.globalAlpha = 0.25 + 0.75 * v;
        c.fillRect(i * barW, H - v * H, barW, v * H);
      }
      c.globalAlpha = 1;
    }
  }

  function pickVideoMime() {
    if (!window.MediaRecorder) return '';
    const list = ['video/mp4;codecs=avc1', 'video/mp4', 'video/webm;codecs=vp9,opus', 'video/webm;codecs=vp8,opus', 'video/webm'];
    for (const m of list) { if (MediaRecorder.isTypeSupported(m)) return m; }
    return '';
  }

  function pickExportPCM() {
    if (!state.originalPCM) { flash('请先上传音频'); return null; }
    if (state.bypass || !state.processedPCM) return state.originalPCM;
    return state.processedPCM;
  }

  function saveExport(blob, name, kind) {
    const isIOS = /iPad|iPhone|iPod/.test(navigator.userAgent);
    const isAndroid = /Android/.test(navigator.userAgent);
    const file = new File([blob], name, { type: blob.type || 'application/octet-stream' });
    // 手机：优先走系统分享（iOS 可存到「文件」/相册，安卓可存到文件管理器）
    if ((isIOS || isAndroid) && navigator.canShare && navigator.canShare({ files: [file] })) {
      navigator.share({ files: [file], title: name }).then(() => {
        flash(kind + ' 已通过系统分享保存');
      }).catch(() => {
        downloadBlob(blob, name);
        flash(kind + ' 已保存：' + saveLocationHint());
      });
    } else {
      downloadBlob(blob, name);
      flash(kind + ' 已保存：' + saveLocationHint());
    }
  }

  function saveLocationHint() {
    const ua = navigator.userAgent;
    if (/Android/.test(ua)) return '手机「下载 / Download」文件夹';
    if (/iPad|iPhone|iPod/.test(ua)) return '「文件」App 的「下载」目录';
    return '电脑「下载 / Downloads」文件夹';
  }

  function downloadBlob(blob, name) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url; a.download = name;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 5000);
  }

  function stamp() {
    const d = new Date();
    const p = (x) => String(x).padStart(2, '0');
    return d.getFullYear() + p(d.getMonth() + 1) + p(d.getDate()) + '-' + p(d.getHours()) + p(d.getMinutes()) + p(d.getSeconds());
  }

  function flash(msg) {
    const el = $('flash');
    el.textContent = msg;
    el.style.opacity = '1';
    clearTimeout(el._t);
    el._t = setTimeout(() => { el.style.opacity = '0'; }, 2800);
  }

  return { init };
})();

document.addEventListener('DOMContentLoaded', () => App.init());