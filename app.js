const canvas = document.getElementById('spec');
const ctx = canvas.getContext('2d');
const statusEl = document.getElementById('status');
const readoutEl = document.getElementById('readout');
const startBtn = document.getElementById('startBtn');
const stopBtn = document.getElementById('stopBtn');
const harmEl = document.getElementById('harm');

let audioCtx = null;
let analyser = null;
let micStream = null;
let timeData = null;
let freqData = null;
let raf = null;
let running = false;
let f0 = null;
let formants = [];
let lastPitchTime = 0;
let lastFormantTime = 0;

function resizeCanvas() {
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  const rect = canvas.getBoundingClientRect();
  canvas.width = Math.max(1, Math.round(rect.width * dpr));
  canvas.height = Math.max(1, Math.round(rect.height * dpr));
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
}
window.addEventListener('resize', resizeCanvas);
resizeCanvas();

function noteName(freq) {
  const names = ['C','C#','D','D#','E','F','F#','G','G#','A','A#','B'];
  const midi = Math.round(69 + 12 * Math.log2(freq / 440));
  const name = names[((midi % 12) + 12) % 12];
  const octave = Math.floor(midi / 12) - 1;
  return name + octave;
}

function normAt(buf, N, lag) {
  let corr = 0, e1 = 0, e2 = 0;
  const len = N - lag;
  for (let i = 0; i < len; i++) {
    const a = buf[i], b = buf[i + lag];
    corr += a * b;
    e1 += a * a;
    e2 += b * b;
  }
  return corr / (Math.sqrt(e1 * e2) + 1e-12);
}

function detectPitch(buf, sr) {
  const N = Math.min(buf.length, 1024);
  let rms = 0;
  for (let i = 0; i < N; i++) rms += buf[i] * buf[i];
  rms = Math.sqrt(rms / N);
  if (rms < 0.012) return null;
  const minLag = Math.max(1, Math.floor(sr / 1000));
  const maxLag = Math.min(N - 2, Math.floor(sr / 60));
  let bestLag = -1;
  let bestNorm = 0;
  for (let lag = minLag; lag <= maxLag; lag++) {
    const n = normAt(buf, N, lag);
    if (n > bestNorm) { bestNorm = n; bestLag = lag; }
  }
  if (bestNorm < 0.55 || bestLag < 0) return null;
  let lag = bestLag;
  if (bestLag > minLag && bestLag < maxLag) {
    const c0 = normAt(buf, N, bestLag - 1);
    const c1 = bestNorm;
    const c2 = normAt(buf, N, bestLag + 1);
    const denom = c0 - 2 * c1 + c2;
    if (Math.abs(denom) > 1e-9) lag = bestLag + 0.5 * (c0 - c2) / denom;
  }
  return sr / lag;
}

function detectFormants(freqData, sr, fftSize) {
  const binHz = sr / fftSize;
  const minBin = Math.max(1, Math.floor(150 / binHz));
  const maxBin = Math.min(freqData.length - 2, Math.floor(4000 / binHz));
  const halfWin = Math.max(1, Math.round(180 / binHz));
  const smooth = new Float32Array(freqData.length);
  for (let i = minBin; i <= maxBin; i++) {
    let sum = 0, count = 0;
    const a = Math.max(minBin, i - halfWin);
    const b = Math.min(maxBin, i + halfWin);
    for (let j = a; j <= b; j++) { sum += freqData[j]; count++; }
    smooth[i] = sum / count;
  }
  const peaks = [];
  for (let i = minBin + 1; i < maxBin; i++) {
    if (smooth[i] > smooth[i - 1] && smooth[i] >= smooth[i + 1] && smooth[i] > 85) {
      peaks.push({ freq: i * binHz, val: smooth[i] });
    }
  }
  peaks.sort((a, b) => a.freq - b.freq);
  const picked = [];
  for (const p of peaks) {
    if (picked.length && p.freq - picked[picked.length - 1].freq < 160) {
      if (p.val > picked[picked.length - 1].val) picked[picked.length - 1] = p;
    } else picked.push(p);
    if (picked.length >= 3) break;
  }
  return picked.map((p, i) => ({ ...p, label: 'F' + (i + 1) }));
}

function draw() {
  if (!audioCtx || !analyser) return;
  const w = canvas.clientWidth, h = canvas.clientHeight;
  ctx.clearRect(0, 0, w, h);
  ctx.fillStyle = '#0b1020';
  ctx.fillRect(0, 0, w, h);
  const left = 42, right = 12, top = 12, bottom = 30;
  const plotW = w - left - right, plotH = h - top - bottom;
  const fMax = 4000;
  const binHz = audioCtx.sampleRate / analyser.fftSize;
  const xOf = f => left + (f / fMax) * plotW;
  const yOf = v => top + plotH * (1 - v / 255);
  ctx.lineWidth = 1;
  ctx.strokeStyle = 'rgba(255,255,255,0.08)';
  ctx.fillStyle = '#8aa';
  ctx.font = '11px system-ui, sans-serif';
  for (let f = 0; f <= fMax; f += 1000) {
    const x = xOf(f);
    ctx.beginPath();
    ctx.moveTo(x, top);
    ctx.lineTo(x, top + plotH);
    ctx.stroke();
    ctx.fillText(f === 0 ? '0' : (f / 1000) + 'k', x - 8, h - 8);
  }
  ctx.beginPath();
  let started = false;
  for (let i = 0; i < freqData.length; i++) {
    const f = i * binHz;
    if (f > fMax) break;
    const x = xOf(f), y = yOf(freqData[i]);
    if (!started) { ctx.moveTo(x, y); started = true; } else ctx.lineTo(x, y);
  }
  ctx.strokeStyle = '#54e0ff';
  ctx.lineWidth = 1.5;
  ctx.stroke();
  if (harmEl.checked && f0) {
    ctx.strokeStyle = 'rgba(255,210,80,0.25)';
    ctx.setLineDash([3, 4]);
    for (let n = 1; n * f0 <= fMax; n++) {
      const x = xOf(n * f0);
      ctx.beginPath();
      ctx.moveTo(x, top);
      ctx.lineTo(x, top + plotH);
      ctx.stroke();
    }
    ctx.setLineDash([]);
  }
  const colors = ['#ff5d7a', '#5dd0ff', '#9dff5d'];
  formants.forEach((p, i) => {
    const x = xOf(p.freq);
    const color = colors[i] || '#fff';
    ctx.strokeStyle = color;
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(x, top);
    ctx.lineTo(x, top + plotH);
    ctx.stroke();
    ctx.fillStyle = color;
    ctx.fillText(p.label + ' ' + Math.round(p.freq) + 'Hz', Math.min(x + 4, w - 78), top + 14 + i * 14);
  });
}

function updateReadout() {
  const pitchText = f0 ? f0.toFixed(1) + ' Hz / ' + noteName(f0) : '--';
  const formantText = formants.length ? formants.map(p => p.label + ': ' + Math.round(p.freq) + 'Hz').join('  ') : '--';
  readoutEl.textContent = '音高 f0: ' + pitchText + ' ｜ 共振峰估计: ' + formantText;
}

function loop() {
  if (!running) return;
  analyser.getFloatTimeDomainData(timeData);
  analyser.getByteFrequencyData(freqData);
  const now = performance.now();
  if (now - lastPitchTime > 60) {
    f0 = detectPitch(timeData, audioCtx.sampleRate);
    lastPitchTime = now;
  }
  if (now - lastFormantTime > 100) {
    formants = detectFormants(freqData, audioCtx.sampleRate, analyser.fftSize);
    lastFormantTime = now;
  }
  draw();
  updateReadout();
  raf = requestAnimationFrame(loop);
}

async function start() {
  if (running) return;
  try {
    startBtn.disabled = true;
    statusEl.textContent = '正在请求麦克风权限...';
    audioCtx = new (window.AudioContext || window.webkitAudioContext)();
    await audioCtx.resume();
    micStream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false }
    });
    const source = audioCtx.createMediaStreamSource(micStream);
    analyser = audioCtx.createAnalyser();
    analyser.fftSize = 2048;
    analyser.smoothingTimeConstant = 0.8;
    source.connect(analyser);
    timeData = new Float32Array(analyser.fftSize);
    freqData = new Uint8Array(analyser.frequencyBinCount);
    f0 = null;
    formants = [];
    lastPitchTime = 0;
    lastFormantTime = 0;
    running = true;
    stopBtn.disabled = false;
    statusEl.textContent = '运行中：对着麦克风持续发声或唱歌。';
    loop();
  } catch (err) {
    startBtn.disabled = false;
    statusEl.textContent = '启动失败：' + (err.message || err);
  }
}

function stop() {
  running = false;
  if (raf) { cancelAnimationFrame(raf); raf = null; }
  if (micStream) { micStream.getTracks().forEach(t => t.stop()); micStream = null; }
  if (audioCtx) { audioCtx.close(); audioCtx = null; }
  analyser = null;
  f0 = null;
  formants = [];
  startBtn.disabled = false;
  stopBtn.disabled = true;
  statusEl.textContent = '已停止。';
  readoutEl.textContent = '音高 f0: -- ｜ 共振峰估计: --';
  draw();
}

startBtn.addEventListener('click', start);
stopBtn.addEventListener('click', stop);