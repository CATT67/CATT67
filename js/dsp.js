/**
 * SplatVoice DSP 引擎（浏览器端）
 * ----------------------------------------------
 * 算法逐模块移植自 splatvoice_dsp.py（Python / NumPy 原型），处理链顺序一致：
 *
 *   输入 → DC去除 → 基频偏移(相位声码器) → 三段共振峰偏移(倒谱包络)
 *        → 环形调制 → 比特压缩/降采样 → 梳状滤波 → 压缩器
 *        → 去齿音 → 干湿混合 → 限幅 → 输出
 *
 * 内部处理采样率 48kHz；导出/播放按输入采样率回采样。
 * 纯 TypeScript-free JavaScript，无任何外部依赖，可离线运行于浏览器。
 */

'use strict';

const DSP = (() => {
  const PROCESS_SR = 48000;
  const TAU = 2.0 * Math.PI;
  const FFT_SIZE = 2048;
  const HOP = 512;

  // ---------------------------------------------------------------
  // 基础工具
  // ---------------------------------------------------------------

  /** 迭代式 radix-2 FFT，原地变换。n 必须为 2 的幂。 */
  function fft(re, im, n, inverse) {
    for (let i = 1, j = 0; i < n; i++) {
      let bit = n >> 1;
      for (; j & bit; bit >>= 1) j ^= bit;
      j ^= bit;
      if (i < j) {
        const tr = re[i]; re[i] = re[j]; re[j] = tr;
        const ti = im[i]; im[i] = im[j]; im[j] = ti;
      }
    }
    for (let len = 2; len <= n; len <<= 1) {
      const ang = inverse ? TAU / len : -TAU / len;
      const wr = Math.cos(ang);
      const wi = Math.sin(ang);
      for (let i = 0; i < n; i += len) {
        let curR = 1.0, curI = 0.0;
        const half = len >> 1;
        for (let k = 0; k < half; k++) {
          const aR = re[i + k], aI = im[i + k];
          const bR = re[i + k + half], bI = im[i + k + half];
          const vR = bR * curR - bI * curI;
          const vI = bR * curI + bI * curR;
          re[i + k] = aR + vR; im[i + k] = aI + vI;
          re[i + k + half] = aR - vR; im[i + k + half] = aI - vI;
          const nR = curR * wr - curI * wi;
          curI = curR * wi + curI * wr;
          curR = nR;
        }
      }
    }
    if (inverse) {
      for (let i = 0; i < n; i++) { re[i] /= n; im[i] /= n; }
    }
  }

  /** 实数序列的 FFT，返回半谱（长度 n/2 + 1）。 */
  function rfft(x, n) {
    const re = new Float64Array(n);
    const im = new Float64Array(n);
    re.set(x.subarray ? x.subarray(0, n) : x.slice(0, n));
    fft(re, im, n, false);
    const h = n >> 1;
    return { re: re.slice(0, h + 1), im: im.slice(0, h + 1) };
  }

  /** 半谱（长度 n/2 + 1）反变换为实数序列（numpy irfft 语义，1/N 归一化）。 */
  function irfft(reHalf, imHalf, n) {
    const h = n >> 1;
    const re = new Float64Array(n);
    const im = new Float64Array(n);
    for (let k = 0; k <= h; k++) { re[k] = reHalf[k]; im[k] = imHalf[k]; }
    for (let k = 1; k < h; k++) { re[n - k] = reHalf[k]; im[n - k] = -imHalf[k]; }
    fft(re, im, n, true);
    return re;
  }

  /** numpy hanning（对称窗口）。 */
  function hanning(n) {
    const w = new Float64Array(n);
    for (let i = 0; i < n; i++) w[i] = 0.5 * (1.0 - Math.cos(TAU * i / (n - 1)));
    return w;
  }

  function sqrtHann(n) {
    const w = hanning(n);
    for (let i = 0; i < n; i++) w[i] = Math.sqrt(w[i]);
    return w;
  }

  /** 直接型 IIR 滤波器 y[n] = (b0*x[n]+b1*x[n-1]+... - a1*y[n-1]-...) / a0，a0 须为 1。 */
  function lfilter(b, a, x) {
    const n = x.length;
    const y = new Float64Array(n);
    const nb = b.length, na = a.length;
    for (let i = 0; i < n; i++) {
      let acc = 0.0;
      for (let j = 0; j < nb; j++) if (i >= j) acc += b[j] * x[i - j];
      for (let j = 1; j < na; j++) if (i >= j) acc -= a[j] * y[i - j];
      y[i] = acc;
    }
    return y;
  }

  /** 一阶 DC 去除：y[n] = x[n] - x[n-1] + R*y[n-1]。 */
  function dcBlock(x, sr, cutoffHz = 20.0) {
    const r = Math.exp(-TAU * cutoffHz / sr);
    return lfilter([1.0, -1.0], [1.0, -r], x);
  }

  /** 线性插值重采样到指定长度。 */
  function resampleLinear(x, targetLen) {
    const n = x.length;
    if (targetLen <= 0) return new Float64Array(0);
    if (targetLen === n) return x.slice();
    const y = new Float64Array(targetLen);
    for (let i = 0; i < targetLen; i++) {
      const pos = (n - 1) * (i / (targetLen - 1));
      const i0 = Math.floor(pos);
      const i1 = Math.min(i0 + 1, n - 1);
      const frac = pos - i0;
      y[i] = x[i0] * (1.0 - frac) + x[i1] * frac;
    }
    return y;
  }

  /** 相位主值化到 (-pi, pi]。 */
  function princarg(phase) {
    return ((phase + Math.PI) % TAU + TAU) % TAU - Math.PI;
  }

  // ---------------------------------------------------------------
  // 1) 基频偏移：相位声码器（先时间伸缩，再重采样 → 保时长变调）
  // ---------------------------------------------------------------

  /** Miller Puckette 相位累加相位声码器时间伸缩：ratio>1 变慢（时间拉长）。 */
  function pvTimeStretch(x, ratio, fftSize = FFT_SIZE, hop = HOP) {
    if (ratio <= 0.0) throw new Error('ratio 必须 > 0');
    if (Math.abs(ratio - 1.0) < 1e-9) return x.slice();
    const n = x.length;
    const pad = fftSize;
    const nTotal = n + 2 * pad;
    const xp = new Float64Array(nTotal);
    xp.set(x, pad);

    const win = sqrtHann(fftSize);
    const nOut = Math.floor(nTotal * ratio) + fftSize;
    const out = new Float64Array(nOut);
    const norm = new Float64Array(nOut);
    const synHop = Math.max(1, Math.round(hop * ratio));

    const h = fftSize >> 1;
    const expected = new Float64Array(h + 1);
    for (let k = 0; k <= h; k++) expected[k] = TAU * hop * k / fftSize;
    let synPhase = new Float64Array(h + 1);
    let prevPhase = new Float64Array(h + 1);

    let pos = 0, outPos = 0;
    const frame = new Float64Array(fftSize);
    const win2 = new Float64Array(fftSize);
    for (let i = 0; i < fftSize; i++) win2[i] = win[i] * win[i];

    while (pos + fftSize <= nTotal) {
      for (let i = 0; i < fftSize; i++) frame[i] = xp[pos + i] * win[i];
      const spec = rfft(frame, fftSize);
      const mag = new Float64Array(h + 1);
      const phase = new Float64Array(h + 1);
      const specOutRe = new Float64Array(h + 1);
      const specOutIm = new Float64Array(h + 1);
      for (let k = 0; k <= h; k++) {
        mag[k] = Math.hypot(spec.re[k], spec.im[k]);
        phase[k] = Math.atan2(spec.im[k], spec.re[k]);
        const delta = phase[k] - prevPhase[k] - expected[k];
        const trueDelta = princarg(delta);
        const omega = (expected[k] + trueDelta) / hop;
        synPhase[k] += synHop * omega;
        specOutRe[k] = mag[k] * Math.cos(synPhase[k]);
        specOutIm[k] = mag[k] * Math.sin(synPhase[k]);
      }
      const frameOut = irfft(specOutRe, specOutIm, fftSize);
      for (let i = 0; i < fftSize; i++) {
        out[outPos + i] += frameOut[i] * win[i];
        norm[outPos + i] += win2[i];
      }
      pos += hop;
      outPos += synHop;
      prevPhase = phase;
    }

    const y = new Float64Array(nOut);
    for (let i = 0; i < nOut; i++) y[i] = out[i] / Math.max(norm[i], 1e-9);

    const startOut = Math.round((pad / hop) * synHop);
    const take = Math.min(Math.floor(n * ratio), y.length - startOut);
    return y.slice(startOut, startOut + take);
  }

  /**
   * 基频偏移（保时长变调）：
   * st>0 升调：先 PV 时间伸缩 ratio（时长变长、频率变低），
   * 再线性重采样回原长（频率升高 ratio）→ 净效果：时长不变、频率×ratio。
   */
  function pitchShiftSemitones(x, st, fftSize = FFT_SIZE, hop = HOP) {
    const ratio = Math.pow(2.0, st / 12.0);
    if (Math.abs(ratio - 1.0) < 1e-9) return x;
    const stretched = pvTimeStretch(x, ratio, fftSize, hop);
    return resampleLinear(stretched, x.length);
  }

  // ---------------------------------------------------------------
  // 2) 共振峰偏移：倒谱包络估计 + 频域包络拉伸
  // ---------------------------------------------------------------

  /** 倒谱低通（lifter）估计对数谱包络（dB）。长度 = h+1。 */
  function spectralEnvelopeDb(mag, fftSize, sr, lifterS = 0.0012) {
    const h = fftSize >> 1;
    const logmag = new Float64Array(h + 1);
    for (let k = 0; k <= h; k++) logmag[k] = 20.0 * Math.log10(mag[k] + 1e-10);
    const cep = irfft(logmag, new Float64Array(h + 1), fftSize);
    const q = Math.max(8, Math.round(lifterS * sr));
    for (let i = 0; i < fftSize; i++) {
      if (i < q || i >= fftSize - q + 1) { /* keep */ } else cep[i] = 0.0;
    }
    const env = rfft(cep, fftSize);
    return env.re; // 倒谱为实数，虚部近似 0
  }

  /** 对单帧频谱做共振峰偏移（包络 warping），返回新复数谱。 */
  function formantFrameShift(specRe, specIm, fftSize, sr, deltaSt) {
    const h = fftSize >> 1;
    const nBins = h + 1;
    if (Math.abs(deltaSt) < 1e-9) {
      return { re: specRe.slice(), im: specIm.slice() };
    }
    const mag = new Float64Array(nBins);
    for (let k = 0; k < nBins; k++) mag[k] = Math.hypot(specRe[k], specIm[k]);
    const envDb = spectralEnvelopeDb(mag, fftSize, sr);
    for (let k = 0; k < nBins; k++) if (envDb[k] < -60.0) envDb[k] = -60.0;

    const r = Math.pow(2.0, deltaSt / 12.0);
    const re = new Float64Array(nBins);
    const im = new Float64Array(nBins);
    const gMin = Math.pow(10.0, -18.0 / 20.0);
    const gMax = Math.pow(10.0, 18.0 / 20.0);
    for (let k = 0; k < nBins; k++) {
      const idx = Math.min(k / r, nBins - 1);
      const i0 = Math.floor(idx);
      const i1 = Math.min(i0 + 1, nBins - 1);
      const frac = idx - i0;
      const env2 = envDb[i0] * (1.0 - frac) + envDb[i1] * frac;
      let gain = Math.pow(10.0, (env2 - envDb[k]) / 20.0);
      if (gain < gMin) gain = gMin;
      if (gain > gMax) gain = gMax;
      re[k] = specRe[k] * gain;
      im[k] = specIm[k] * gain;
    }
    return { re, im };
  }

  /** 通用 STFT 帧处理：sqrt-Hann 加权重叠相加，两侧补窗长后裁剪。 */
  function stftProcess(x, frameFn, fftSize = FFT_SIZE, hop = HOP) {
    const n = x.length;
    if (n === 0) return x;
    const pad = fftSize;
    const nTotal = n + 2 * pad;
    const xp = new Float64Array(nTotal);
    xp.set(x, pad);
    const win = sqrtHann(fftSize);
    const win2 = new Float64Array(fftSize);
    for (let i = 0; i < fftSize; i++) win2[i] = win[i] * win[i];
    const out = new Float64Array(nTotal + fftSize);
    const norm = new Float64Array(nTotal + fftSize);
    const frame = new Float64Array(fftSize);
    let pos = 0;
    while (pos < nTotal) {
      const take = Math.min(fftSize, nTotal - pos);
      for (let i = 0; i < take; i++) frame[i] = xp[pos + i] * win[i];
      for (let i = take; i < fftSize; i++) frame[i] = 0.0;
      const spec = rfft(frame, fftSize);
      const outSpec = frameFn(spec.re, spec.im, fftSize);
      const frameOut = irfft(outSpec.re, outSpec.im, fftSize);
      for (let i = 0; i < fftSize; i++) {
        out[pos + i] += frameOut[i] * win[i];
        norm[pos + i] += win2[i];
      }
      pos += hop;
    }
    const y = new Float64Array(n);
    for (let i = 0; i < n; i++) y[i] = out[pad + i] / Math.max(norm[pad + i], 1e-9);
    return y;
  }

  // ---------- 分带（Linkwitz-Riley 24dB/oct 近似） ----------
  function lpBiquad(x, sr, fc) {
    const w0 = TAU * fc / sr;
    const q = 0.7071;
    const alpha = Math.sin(w0) / (2.0 * q);
    const b0 = (1.0 - Math.cos(w0)) / 2.0;
    const b1 = 1.0 - Math.cos(w0);
    const b2 = b0;
    const a0 = 1.0 + alpha, a1 = -2.0 * Math.cos(w0), a2 = 1.0 - alpha;
    return lfilter([b0 / a0, b1 / a0, b2 / a0], [1.0, a1 / a0, a2 / a0], x);
  }

  function hpBiquad(x, sr, fc) {
    const w0 = TAU * fc / sr;
    const q = 0.7071;
    const alpha = Math.sin(w0) / (2.0 * q);
    const b0 = (1.0 + Math.cos(w0)) / 2.0;
    const b1 = -(1.0 + Math.cos(w0));
    const b2 = b0;
    const a0 = 1.0 + alpha, a1 = -2.0 * Math.cos(w0), a2 = 1.0 - alpha;
    return lfilter([b0 / a0, b1 / a0, b2 / a0], [1.0, a1 / a0, a2 / a0], x);
  }

  function lrLowpass(x, sr, fc, sections = 2) {
    let y = x;
    for (let i = 0; i < sections; i++) y = lpBiquad(y, sr, fc);
    return y;
  }

  function lrHighpass(x, sr, fc, sections = 2) {
    let y = x;
    for (let i = 0; i < sections; i++) y = hpBiquad(y, sr, fc);
    return y;
  }

  function bandSplit3(x, sr, fcLow = 300.0, fcHigh = 3000.0) {
    const low = lrLowpass(x, sr, fcLow);
    const rest = new Float64Array(x.length);
    for (let i = 0; i < x.length; i++) rest[i] = x[i] - low[i];
    const mid = lrLowpass(rest, sr, fcHigh);
    const high = new Float64Array(x.length);
    for (let i = 0; i < x.length; i++) high[i] = rest[i] - mid[i];
    return { low, mid, high };
  }

  function shiftBandGraph(specRe, specIm, fftSize) {
    return formantFrameShift(specRe, specIm, fftSize, PROCESS_SR, 0);
  }

  /** 三段独立共振峰偏移 + 全局缩放。 */
  function formantShift3band(x, sr, lowSt, midSt, highSt, globalSt) {
    lowSt += globalSt; midSt += globalSt; highSt += globalSt;
    if (Math.abs(lowSt) < 1e-9 && Math.abs(midSt) < 1e-9 && Math.abs(highSt) < 1e-9) return x;
    const bands = bandSplit3(x, sr);
    if (Math.abs(lowSt) >= 1e-9) {
      const d = lowSt;
      bands.low = stftProcess(bands.low, (re, im, fs) => formantFrameShift(re, im, fs, sr, d));
    }
    if (Math.abs(midSt) >= 1e-9) {
      const d = midSt;
      bands.mid = stftProcess(bands.mid, (re, im, fs) => formantFrameShift(re, im, fs, sr, d));
    }
    if (Math.abs(highSt) >= 1e-9) {
      const d = highSt;
      bands.high = stftProcess(bands.high, (re, im, fs) => formantFrameShift(re, im, fs, sr, d));
    }
    const y = new Float64Array(x.length);
    for (let i = 0; i < x.length; i++) y[i] = bands.low[i] + bands.mid[i] + bands.high[i];
    return y;
  }

  // ---------------------------------------------------------------
  // 3) 环形调制 / 机器人效果
  // ---------------------------------------------------------------
  function ringMod(x, sr, strength, freqHz) {
    if (strength <= 0.0) return x;
    const y = new Float64Array(x.length);
    for (let i = 0; i < x.length; i++) {
      const carrier = Math.sin(TAU * freqHz * i / sr);
      y[i] = (1.0 - strength) * x[i] + strength * x[i] * carrier;
    }
    return y;
  }

  // ---------------------------------------------------------------
  // 4) 比特压缩 / 采样率降低（复古游戏芯片感）
  // ---------------------------------------------------------------
  function bitcrush(x, sr, bits, sampleRate) {
    const b = Math.max(1, Math.round(bits));
    const levels = Math.pow(2, b);
    const y = new Float64Array(x.length);
    for (let i = 0; i < x.length; i++) y[i] = Math.round(x[i] * levels) / levels;
    if (sampleRate < sr) {
      const step = Math.max(1, Math.round(sr / sampleRate));
      const hold = new Float64Array(x.length);
      for (let i = 0; i < x.length; i++) hold[i] = y[Math.floor(i / step) * step];
      return hold;
    }
    return y;
  }

  // ---------------------------------------------------------------
  // 5) 梳状滤波 / 短延迟（水下墨汁空间）
  // ---------------------------------------------------------------
  function combFilter(x, sr, delayMs, feedback) {
    const d = Math.max(1, Math.round(delayMs * sr / 1000.0));
    const y = new Float64Array(x.length);
    for (let i = 0; i < x.length; i++) {
      y[i] = x[i] + (i >= d ? feedback * y[i - d] : 0.0);
    }
    return y;
  }

  // ---------------------------------------------------------------
  // 6) 动态处理：压缩器 / 去齿音
  // ---------------------------------------------------------------
  function envFollower(absx, sr, attackMs, releaseMs) {
    const atk = Math.exp(-1.0 / (Math.max(1e-6, attackMs) / 1000.0 * sr));
    const rel = Math.exp(-1.0 / (Math.max(1e-6, releaseMs) / 1000.0 * sr));
    const env = new Float64Array(absx.length);
    let cur = 0.0;
    for (let i = 0; i < absx.length; i++) {
      const a = absx[i];
      if (a > cur) cur = a + atk * (cur - a);
      else cur = a + rel * (cur - a);
      env[i] = cur;
    }
    return env;
  }

  function compressor(x, sr, thresholdDb = -30, ratio = 3.5, attackMs = 3, releaseMs = 120, makeupDb = 4) {
    if (ratio <= 1.0) ratio = 1.0;
    const absx = new Float64Array(x.length);
    for (let i = 0; i < x.length; i++) absx[i] = Math.abs(x[i]);
    const env = envFollower(absx, sr, attackMs, releaseMs);
    const y = new Float64Array(x.length);
    for (let i = 0; i < x.length; i++) {
      const envDb = 20.0 * Math.log10(Math.max(env[i], 1e-12)) - thresholdDb;
      const gainDb = (envDb > 0.0 ? -envDb * (1.0 - 1.0 / ratio) : 0.0) + makeupDb;
      y[i] = x[i] * Math.pow(10.0, gainDb / 20.0);
    }
    return y;
  }

  function rbjBandpass(x, sr, f0, q = 1.0) {
    const w0 = TAU * f0 / sr;
    const alpha = Math.sin(w0) / (2.0 * q);
    const b0 = alpha, b1 = 0.0, b2 = -alpha;
    const a0 = 1.0 + alpha, a1 = -2.0 * Math.cos(w0), a2 = 1.0 - alpha;
    return lfilter([b0 / a0, b1 / a0, b2 / a0], [1.0, a1 / a0, a2 / a0], x);
  }

  function deesser(x, sr, thresholdDb = -24, centerHz = 7000, maxReductionDb = 12, attackMs = 5, releaseMs = 80) {
    const band = rbjBandpass(x, sr, centerHz, 1.5);
    const absb = new Float64Array(x.length);
    for (let i = 0; i < x.length; i++) absb[i] = Math.abs(band[i]);
    const env = envFollower(absb, sr, attackMs, releaseMs);
    const high = lrHighpass(x, sr, centerHz, 1);
    const y = new Float64Array(x.length);
    for (let i = 0; i < x.length; i++) {
      const envDb = 20.0 * Math.log10(Math.max(env[i], 1e-12)) - thresholdDb;
      const gainDb = envDb > 0 ? -Math.min(envDb, maxReductionDb) : 0;
      const gain = Math.pow(10.0, gainDb / 20.0);
      y[i] = (x[i] - high[i]) + high[i] * gain;
    }
    return y;
  }

  // 冒泡粒子层：在语音包络上叠加“啵啵”水泡音（指数衰减正弦 + 频率上扫）。
  // 水泡跟着语音走：静音处不冒泡，说话越响冒泡越明显。
  // amount: 0(无)~1(密集)。
  function bubbleLayer(x, sr, amount) {
    const a = Math.max(0.0, Math.min(1.0, amount));
    if (a < 0.001) return x;
    const y = x.slice();
    // 语音包络（|x| 单极点低通，20ms）
    const env = new Float64Array(x.length);
    let e = 0.0;
    const coef = Math.exp(-1.0 / (0.02 * sr));
    for (let i = 0; i < x.length; i++) {
      const av = Math.abs(x[i]);
      e = av > e ? av : e * coef + av * (1.0 - coef);
      env[i] = e;
    }
    // 确定性伪随机（可复现）
    let seed = 1234567;
    const rnd = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff; };
    const density = 3.0 + a * 11.0;         // 水泡个数/秒：3 → 14
    let next = Math.floor(sr * 0.04);
    while (next < x.length) {
      const dur = Math.floor(sr * (0.04 + rnd() * 0.05));  // 40~90ms
      const f0 = 300.0 + rnd() * 900.0;                    // 起始频率
      const sweep = 1.5 + rnd() * 0.8;                     // 频率上扫倍数（水泡上浮）
      const amp = a * 0.5 * Math.min(1.0, env[next] * 5.0); // 包络门控
      if (amp > 0.002) {
        let phase = 0.0;
        for (let j = 0; j < dur && next + j < y.length; j++) {
          const t = j / dur;
          const f = f0 * Math.pow(sweep, t);
          phase += TAU * f / sr;
          y[next + j] += amp * Math.exp(-4.0 * t) * (1.0 - t) * Math.sin(phase);
        }
      }
      next += Math.max(1, Math.floor(sr / density * (0.4 + rnd() * 1.2)));
    }
    return y;
  }

  // ---------------------------------------------------------------
  // 7) 干湿混合 / 限幅
  // ---------------------------------------------------------------
  function dryWetMix(dry, wet, mix) {
    const m = Math.max(0.0, Math.min(1.0, mix));
    const y = new Float64Array(dry.length);
    for (let i = 0; i < dry.length; i++) y[i] = dry[i] * (1.0 - m) + wet[i] * m;
    return y;
  }

  function limiter(x, ceilingDb = -1.0) {
    const ceiling = Math.pow(10.0, ceilingDb / 20.0);
    let peak = 0.0;
    for (let i = 0; i < x.length; i++) {
      const a = Math.abs(x[i]);
      if (a > peak) peak = a;
    }
    if (peak <= ceiling || peak <= 0.0) return x;
    const g = ceiling / peak;
    const y = new Float64Array(x.length);
    for (let i = 0; i < x.length; i++) y[i] = x[i] * g;
    return y;
  }

  // 颤音（Tremolo）：低频幅度调制，产生周期性“哇——哇——”起伏。
  // 必须放在压缩器之后调用，否则压缩器会把幅度起伏自动补偿抹平。
  // depth: 0(无)~1(最深)；freqHz: 2~3Hz 为《斯普拉顿》哇哇纹理。
  function tremolo(x, sr, depth, freqHz) {
    const d = Math.max(0.0, Math.min(1.0, depth));
    if (d <= 0.0001) return x;
    const y = new Float64Array(x.length);
    for (let i = 0; i < x.length; i++) {
      const lfo = 0.5 + 0.5 * Math.sin(TAU * freqHz * i / sr);
      y[i] = x[i] * ((1.0 - d) + d * lfo);
    }
    return y;
  }

  // ---------------------------------------------------------------
  // Auto Wah（视频版：低通滤波 + 阈值快速来回扫动）
  //   Splatoon 水产声的核心 = 低通滤波，且截止频率快速来回扫动。
  //   lowPass（低通量）控制基准截止频率；sweepSpeed（变化快慢）控制扫动速度。
  // opt: { lowPass:0-1, sweepSpeed:0-1, volumeDb }
  // ---------------------------------------------------------------
  function autoWah(x, sr, opt) {
    const lowPass = Math.max(0.0, Math.min(1.0, opt.lowPass || 0.0));
    if (lowPass <= 1e-4) return x.slice(); // 低通量 0 = 原声
    const volGain = Math.pow(10.0, (opt.volumeDb || 0.0) / 20.0);
    const speed = Math.max(0.0, Math.min(1.0, opt.sweepSpeed || 0.0));
    const baseFc = 20000.0 * Math.pow(2.0, -7.0 * lowPass); // 20000Hz(0%)→156Hz(100%)
    const sweepTime = 2.0 - speed * 1.9;     // 2.0s(慢)~0.1s(快)
    const lfoHz = 1.0 / Math.max(0.05, sweepTime);
    const sweepOct = 1.5 + speed * 2.5;      // 幅度随速度：1.5(慢)~4.0(快) 八度
    const Q = 3.0;                           // 共振
    const maxFc = Math.min(12000.0, sr * 0.2);
    const k = 1.0 / Q;
    const y = new Float64Array(x.length);
    let ic1eq = 0.0, ic2eq = 0.0;
    let g = 0.0, a1 = 0.0, a2 = 0.0, a3 = 0.0;
    const CTRL = 16; // 每 16 采样更新一次滤波系数
    for (let i = 0; i < x.length; i++) {
      if (i % CTRL === 0) {
        const lfo = Math.sin(TAU * lfoHz * i / sr);
        let fc = baseFc * Math.pow(2.0, sweepOct * lfo);
        if (fc < 60.0) fc = 60.0; else if (fc > maxFc) fc = maxFc;
        g = Math.tan(Math.PI * fc / sr);
        a1 = 1.0 / (1.0 + g * (g + k));
        a2 = g * a1;
        a3 = g * a2;
      }
      const v3 = x[i] - ic2eq;
      const v1 = a1 * ic1eq + a2 * v3;
      const v2 = ic2eq + a2 * ic1eq + a3 * v3;
      ic1eq = 2.0 * v1 - ic1eq;
      ic2eq = 2.0 * v2 - ic2eq;
      y[i] = v2 * volGain; // LPF 输出
    }
    return y;
  }

  // ---------------------------------------------------------------
  // 离线整链处理
  // ---------------------------------------------------------------
  function processOffline(x, sr, params, onProgress) {
    // Auto Wah 引擎（视频版）：DC 去除 → 声音粗细 → 低通扫频 → 声音快慢 → 限幅
    if (params && params.engine === 'autowah') {
      let s = dcBlock(x.slice(), sr, 20.0);
      // 声音粗细：变调 + 共振峰（0 时直通）
      const st = params.pitchShift || 0.0;
      if (Math.abs(st) > 1e-6) {
        if (onProgress) onProgress(15, '声音粗细');
        s = pitchShiftSemitones(s, st);
        s = formantShift3band(s, sr, params.formantLow || 0.0, params.formantMid || 0.0, params.formantHigh || 0.0, params.formantGlobal || 0.0);
      }
      // 低通滤波 + 阈值来回扫动（低通量 0 时原声直通）
      if (onProgress) onProgress(30, '低通扫频');
      s = autoWah(s, sr, params);
      // 声音快慢：保调变速（1=原速，>1 加快，<1 减慢）
      const spd = params.playbackRate || 1.0;
      if (Math.abs(spd - 1.0) > 1e-6) {
        if (onProgress) onProgress(70, '声音快慢');
        s = pvTimeStretch(s, 1.0 / spd);
      }
      if (onProgress) onProgress(90, '限幅');
      return limiter(s, -1.0);
    }
    // x: Float64Array 单声道；sr: 输入采样率；params: 扁平对象，字段与 PRESETS 一致
    const n = x.length;
    const original = x.slice();
    let signal = (sr !== PROCESS_SR) ? resampleLinear(x, Math.round(n * PROCESS_SR / sr)) : x.slice();

    const totalSteps = 8;
    const report = (step, label) => {
      if (onProgress) onProgress(Math.round((step / totalSteps) * 100), label);
    };

    report(1, 'DC 去除');
    signal = dcBlock(signal, PROCESS_SR, 20.0);

    report(2, '基频偏移（相位声码器）');
    signal = pitchShiftSemitones(signal, params.pitchShift);

    report(3, '共振峰偏移');
    signal = formantShift3band(
      signal, PROCESS_SR,
      params.formantLow, params.formantMid, params.formantHigh, params.formantGlobal
    );

    report(4, '环形调制');
    signal = ringMod(signal, PROCESS_SR, params.ringStrength, params.ringFreqHz);

    report(5, '比特压缩 / 降采样');
    signal = bitcrush(signal, PROCESS_SR, params.crushBits, params.crushSampleRate);

    report(6, '梳状滤波');
    signal = combFilter(signal, PROCESS_SR, params.combDelayMs, params.combFeedback);

    report(7, '压缩器 · 去齿音');
    signal = compressor(
      signal, PROCESS_SR,
      params.compThresholdDb, params.compRatio,
      params.compAttackMs, params.compReleaseMs, params.compMakeupDb
    );
    signal = deesser(signal, PROCESS_SR, params.deesserThresholdDb, params.deesserFreqHz);

    if (sr !== PROCESS_SR) {
      signal = resampleLinear(signal, Math.round(signal.length * sr / PROCESS_SR));
    }

    report(8, '干湿混合');
    signal = dryWetMix(original, signal, params.mix);

    // 水下闷感：低通放在干湿混合之后，对整体输出生效。
    // （放在湿声上会被干声的高频漏回稀释，闷感不明显。）
    const lowpassHz = params.lowpassHz !== undefined ? params.lowpassHz : 20000.0;
    if (lowpassHz < 19999.0) {
      signal = lrLowpass(signal, sr, lowpassHz, 2);
    }

    // 哇哇节奏：颤音放在压缩器之后，音量起伏不会被压缩器抹平。
    const tremDepth = params.tremDepth !== undefined ? params.tremDepth : 0.0;
    const tremFreqHz = params.tremFreqHz !== undefined ? params.tremFreqHz : 2.6;
    if (tremDepth > 0.001) {
      signal = tremolo(signal, sr, tremDepth, tremFreqHz);
    }

    // 冒泡粒子：跟着语音包络的“啵啵”水泡音
    const bubbleAmount = params.bubbleAmount !== undefined ? params.bubbleAmount : 0.0;
    if (bubbleAmount > 0.001) {
      signal = bubbleLayer(signal, sr, bubbleAmount);
    }

    signal = limiter(signal, -1.0);
    report(100, '完成');
    return signal;
  }

  // ---------------------------------------------------------------
  // 参数模型与预设
  // ---------------------------------------------------------------
  const DEFAULT_PARAMS = {
    pitchShift: 0.0,
    formantLow: 0.0, formantMid: 0.0, formantHigh: 0.0, formantGlobal: 0.0,
    ringStrength: 0.0, ringFreqHz: 45.0,
    crushBits: 16, crushSampleRate: 48000.0,
    combDelayMs: 0.0, combFeedback: 0.0,
    compThresholdDb: 0.0, compRatio: 1.0, compAttackMs: 3.0, compReleaseMs: 120.0, compMakeupDb: 0.0,
    deesserThresholdDb: 0.0, deesserFreqHz: 7000.0,
    lowpassHz: 20000.0,
    tremDepth: 0.0, tremFreqHz: 2.6,
    bubbleAmount: 0.0,
    mix: 1.0
  };

  const PRESETS = {
    // 默认：中性（几乎直通，便于先听到原声）
    default: Object.assign({}, DEFAULT_PARAMS),
    // 章鱼 Octoling —— 机械电子质感，贴近游戏“章鱼语音”（视频音色：中高升调+金属波动）
    octoling: {
      pitchShift: 5.0,
      formantLow: -1.0, formantMid: 2.0, formantHigh: 3.0, formantGlobal: 2.0,
      ringStrength: 0.42, ringFreqHz: 60.0,
      crushBits: 10, crushSampleRate: 11025.0,
      combDelayMs: 10.0, combFeedback: 0.22,
      compThresholdDb: -24.0, compRatio: 3.5, compAttackMs: 3.0, compReleaseMs: 120.0, compMakeupDb: 5.0,
      deesserThresholdDb: -24.0, deesserFreqHz: 7000.0,
      mix: 0.80
    },
    // 鱿鱼 Inkling —— 明亮尖锐电子感，贴近游戏“鱿鱼语音”（视频音色：+8~10 半音、比特+环调）
    inkling: {
      pitchShift: 8.0,
      formantLow: 1.0, formantMid: 4.0, formantHigh: 6.0, formantGlobal: 3.0,
      ringStrength: 0.28, ringFreqHz: 45.0,
      crushBits: 12, crushSampleRate: 14000.0,
      combDelayMs: 14.0, combFeedback: 0.15,
      compThresholdDb: -22.0, compRatio: 3.0, compAttackMs: 3.0, compReleaseMs: 120.0, compMakeupDb: 4.0,
      deesserThresholdDb: -28.0, deesserFreqHz: 7000.0,
      mix: 0.85
    }
  };

  // ---------------------------------------------------------------
  // 导出编码
  // ---------------------------------------------------------------
  function floatToPCM16(samples) {
    const pcm = new Int16Array(samples.length);
    for (let i = 0; i < samples.length; i++) {
      let s = Math.max(-1.0, Math.min(1.0, samples[i]));
      pcm[i] = Math.round(s * 32767.0);
    }
    return pcm;
  }

  function encodeWav(samples, sampleRate, bitsPerSample = 16) {
    const pcm = floatToPCM16(samples);
    const nCh = 1;
    const bytesPerSample = bitsPerSample / 8;
    const blockAlign = nCh * bytesPerSample;
    const dataSize = pcm.length * blockAlign;
    const buffer = new ArrayBuffer(44 + dataSize);
    const view = new DataView(buffer);
    const writeStr = (offset, s) => {
      for (let i = 0; i < s.length; i++) view.setUint8(offset + i, s.charCodeAt(i));
    };
    writeStr(0, 'RIFF');
    view.setUint32(4, 36 + dataSize, true);
    writeStr(8, 'WAVE');
    writeStr(12, 'fmt ');
    view.setUint32(16, 16, true);
    view.setUint16(20, 1, true);            // PCM
    view.setUint16(22, nCh, true);
    view.setUint32(24, sampleRate, true);
    view.setUint32(28, sampleRate * blockAlign, true);
    view.setUint16(32, blockAlign, true);
    view.setUint16(34, bitsPerSample, true);
    writeStr(36, 'data');
    view.setUint32(40, dataSize, true);
    const out = new Int16Array(buffer, 44);
    out.set(pcm);
    return new Blob([buffer], { type: 'audio/wav' });
  }

  // ---------------------------------------------------------------
  // WebCodecs MP3 编码（实验性；不支持时抛出）
  // ---------------------------------------------------------------
  function canEncodeMp3() {
    if (typeof window === 'undefined' || !window.AudioEncoder) return false;
    try {
      const config = {
        codec: 'mp3',
        sampleRate: 44100,
        numberOfChannels: 1,
        bitrate: 192000
      };
      return true;
    } catch (e) {
      return false;
    }
  }

  async function encodeMp3(samples, sampleRate) {
    if (!window.AudioEncoder || !window.AudioEncoder.isConfigSupported) {
      throw new Error('当前浏览器不支持 WebCodecs MP3 编码');
    }
    const config = {
      codec: 'mp3',
      sampleRate: 44100,
      numberOfChannels: 1,
      bitrate: 192000
    };
    const supported = await window.AudioEncoder.isConfigSupported(config);
    if (!supported.supported) throw new Error('当前浏览器不支持 mp3 编码配置');
    // 重采样到 44100
    const resampled = (sampleRate === 44100) ? samples : resampleLinear(samples, Math.round(samples.length * 44100 / sampleRate));
    const chunks = [];
    const encoder = new window.AudioEncoder({
      output: (chunk) => {
        const copy = new Uint8Array(chunk.byteLength);
        chunk.copyTo(copy);
        chunks.push(copy);
      },
      error: (e) => { throw e; }
    });
    encoder.configure(config);
    const data = new Float32Array(resampled.length);
    data.set(resampled);
    const frameData = new AudioData({
      format: 'f32-planar',
      sampleRate: 44100,
      numberOfFrames: data.length,
      numberOfChannels: 1,
      timestamp: 0,
      data: [data]
    });
    encoder.encode(frameData);
    await encoder.flush();
    encoder.close();
    // 合并 chunks
    const total = chunks.reduce((s, c) => s + c.length, 0);
    const merged = new Uint8Array(total);
    let off = 0;
    for (const c of chunks) { merged.set(c, off); off += c.length; }
    return new Blob([merged], { type: 'audio/mpeg' });
  }

  return {
    PROCESS_SR,
    processOffline,
    encodeWav,
    encodeMp3,
    canEncodeMp3,
    resampleLinear,
    DEFAULT_PARAMS,
    PRESETS
  };
})();

if (typeof module !== 'undefined' && module.exports) {
  module.exports = { DSP };
}