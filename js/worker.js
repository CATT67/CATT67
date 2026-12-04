/**
 * SplatVoice 渲染 Worker
 * 在独立线程执行 DSP.processOffline，避免拖动滑块时阻塞主线程 UI/播放。
 * 通过 importScripts 复用 dsp.js（与主线程同一份算法）。
 */
'use strict';

importScripts('./dsp.js');

self.onmessage = (e) => {
  const msg = e.data || {};
  try {
    const pcm = DSP.processOffline(msg.pcm, msg.sampleRate, msg.params);
    self.postMessage({ id: msg.id, ok: true, pcm: pcm.buffer }, [pcm.buffer]);
  } catch (err) {
    self.postMessage({ id: msg.id, ok: false, error: String(err && err.message || err) });
  }
};