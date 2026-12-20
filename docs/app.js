"use strict";

(() => {
  const $ = (s) => document.querySelector(s);
  const canvas = $("#out");
  const ctx = canvas.getContext("2d");
  const wrap = $("#canvas-wrap");
  const statusEl = $("#status");
  const bpmEl = $("#bpm");
  const barEl = $("#bar");
  const emptyEl = $("#empty-msg");
  const dlEl = $("#download");
  const btnPreview = $("#btn-preview");
  const btnExport = $("#btn-export");

  const S = {
    clips: [], // { name, url, video, duration }
    trackFile: null,
    audioBuffer: null,
    beats: [],
    bpm: 0,
    duration: 30,
    every: 2,
    aspect: "9:16",
    fx: "none",
    trans: "cut",
    title: "",
    busy: false,
    stopFn: null,
  };

  const SIZES = { "9:16": [540, 960], "1:1": [720, 720], "16:9": [960, 540] };

  function bindSeg(id, key, parse = (v) => v, onChange) {
    const root = $(id);
    root.addEventListener("click", (e) => {
      const btn = e.target.closest("button[data-v]");
      if (!btn || S.busy) return;
      root.querySelectorAll("button").forEach((b) => b.classList.remove("on"));
      btn.classList.add("on");
      S[key] = parse(btn.dataset.v);
      if (onChange) onChange();
    });
  }

  bindSeg("#opt-dur", "duration", Number);
  bindSeg("#opt-every", "every", Number);
  bindSeg("#opt-aspect", "aspect", String, () => {
    wrap.dataset.aspect = S.aspect;
    const [w, h] = SIZES[S.aspect];
    canvas.width = w;
    canvas.height = h;
    drawIdleFrame();
  });
  bindSeg("#opt-fx", "fx", String, drawIdleFrame);
  bindSeg("#opt-trans", "trans");

  $("#hook-input").addEventListener("input", (e) => {
    S.title = e.target.value;
    drawIdleFrame();
  });

  $("#pick-clips").addEventListener("click", () => $("#in-clips").click());
  $("#pick-track").addEventListener("click", () => $("#in-track").click());

  $("#in-clips").addEventListener("change", async (e) => {
    const files = Array.from(e.target.files || []);
    if (!files.length) return;
    statusEl.textContent = "Loading clips…";
    for (const f of files) {
      const url = URL.createObjectURL(f);
      const video = document.createElement("video");
      video.src = url;
      video.muted = true;
      video.playsInline = true;
      video.preload = "auto";
      await new Promise((res) => {
        video.onloadedmetadata = () => res();
        video.onerror = () => res();
      });
      if (video.duration && isFinite(video.duration)) {
        S.clips.push({ name: f.name, url, video, duration: video.duration });
      }
    }
    renderMediaList();
    drawIdleFrame();
    syncButtons();
  });

  $("#in-track").addEventListener("change", async (e) => {
    const f = (e.target.files || [])[0];
    if (!f) return;
    S.trackFile = f;
    $("#track-name").textContent = `Track: ${f.name}`;
    statusEl.textContent = "Analysing beats…";
    const AC = window.AudioContext || window.webkitAudioContext;
    const ac = new AC();
    try {
      const buf = await f.arrayBuffer();
      S.audioBuffer = await ac.decodeAudioData(buf);
      const res = detectBeats(S.audioBuffer);
      S.beats = res.beats;
      S.bpm = res.bpm;
      bpmEl.textContent = S.bpm ? String(Math.round(S.bpm)) : "–";
    } finally {
      ac.close().catch(() => {});
    }
    renderMediaList();
    syncButtons();
  });

  function renderMediaList() {
    const ul = $("#clip-list");
    ul.innerHTML = "";
    S.clips.forEach((c) => {
      const li = document.createElement("li");
      li.textContent = c.name;
      ul.appendChild(li);
    });
    const tText = S.trackFile ? `${S.beats.length} beats` : "no track";
    statusEl.textContent = `${S.clips.length} clip${S.clips.length === 1 ? "" : "s"} · ${tText}`;
  }

  function syncButtons() {
    const ready = S.clips.length > 0 && !!S.audioBuffer && !S.busy;
    btnPreview.disabled = !ready;
    btnExport.disabled = !ready;
  }

  /* ---------- Web Audio Beat Detector ---------- */
  function detectBeats(audioBuffer) {
    const sr = audioBuffer.sampleRate;
    const ch = audioBuffer.getChannelData(0);
    const hop = Math.floor(sr * 0.02); // 20ms frames (50 fps energy envelope)
    const env = [];
    for (let i = 0; i + hop <= ch.length; i += hop) {
      let sum = 0;
      for (let j = 0; j < hop; j++) sum += ch[i + j] * ch[i + j];
      env.push(Math.sqrt(sum / hop));
    }
    // Spectral flux-like positive difference
    const diff = env.map((v, i) => (i === 0 ? 0 : Math.max(0, v - env[i - 1])));
    const win = 20;
    const beats = [];
    let lastBeat = -0.3;
    for (let i = 2; i < diff.length - 2; i++) {
      let mean = 0;
      const a = Math.max(0, i - win), b = Math.min(diff.length, i + win);
      for (let k = a; k < b; k++) mean += diff[k];
      mean /= (b - a);
      const t = (i * hop) / sr;
      if (diff[i] > mean * 1.65 && diff[i] >= diff[i - 1] && diff[i] >= diff[i + 1] && t - lastBeat >= 0.3) {
        beats.push(t);
        lastBeat = t;
      }
    }
    // Estimate BPM from median inter-beat interval
    const ibis = [];
    for (let i = 1; i < beats.length; i++) {
      const d = beats[i] - beats[i - 1];
      if (d >= 0.3 && d <= 1.1) ibis.push(d);
    }
    ibis.sort((a, b) => a - b);
    let bpm = 120;
    if (ibis.length) {
      bpm = 60 / ibis[Math.floor(ibis.length / 2)];
      while (bpm < 75) bpm *= 2;
      while (bpm > 165) bpm /= 2;
    }
    if (beats.length < 4) {
      // Fallback uniform beat grid at estimated BPM
      const step = 60 / bpm;
      beats.length = 0;
      for (let t = 0; t < audioBuffer.duration; t += step) beats.push(t);
    }
    return { beats, bpm };
  }

  function buildSegments(dur) {
    const cuts = [];
    for (let i = 0; i < S.beats.length; i += S.every) {
      if (S.beats[i] > 0.25 && S.beats[i] < dur - 0.25) cuts.push(S.beats[i]);
    }
    const pts = [0, ...cuts, dur];
    const segs = [];
    for (let i = 0; i < pts.length - 1; i++) {
      const clip = S.clips[i % S.clips.length];
      const segDur = pts[i + 1] - pts[i];
      const maxStart = Math.max(0, clip.duration - segDur - 0.2);
      const clipStart = ((i * 1.37) % Math.max(0.2, maxStart || 0.2));
      segs.push({ start: pts[i], end: pts[i + 1], clip, clipStart });
    }
    return segs;
  }

  /* ---------- Canvas Compositor ---------- */
  function drawCover(video, w, h, scaleExtra = 1, offsetX = 0, alpha = 1) {
    const vw = video.videoWidth || w, vh = video.videoHeight || h;
    const scale = Math.max(w / vw, h / vh) * scaleExtra;
    const dw = vw * scale, dh = vh * scale;
    const dx = (w - dw) / 2 + offsetX;
    const dy = (h - dh) / 2;
    ctx.save();
    ctx.globalAlpha = alpha;
    ctx.drawImage(video, dx, dy, dw, dh);
    ctx.restore();
  }

  function drawTitle(w, h) {
    const text = S.title.trim();
    if (!text) return;
    ctx.save();
    const fontSize = Math.max(20, Math.round(w * 0.045));
    ctx.font = `700 ${fontSize}px Georgia, "Times New Roman", serif`;
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.shadowColor = "rgba(0,0,0,0.9)";
    ctx.shadowBlur = 10;
    ctx.shadowOffsetY = 2;
    ctx.fillStyle = "#fbf9f5";

    const maxW = w * 0.82;
    const words = text.split(/\s+/);
    const lines = [];
    let line = "";
    for (const word of words) {
      const test = line ? `${line} ${word}` : word;
      if (ctx.measureText(test).width > maxW && line) {
        lines.push(line);
        line = word;
      } else {
        line = test;
      }
    }
    if (line) lines.push(line);
    const lh = fontSize * 1.25;
    const startY = h * 0.18 - ((lines.length - 1) * lh) / 2;
    lines.forEach((ln, idx) => ctx.fillText(ln, w / 2, startY + idx * lh));
    ctx.restore();
  }

  function applyFilter() {
    const map = {
      none: "none",
      flash: "none",
      glow: "contrast(1.2) saturate(1.25) brightness(0.95)",
      punch: "contrast(1.08) saturate(1.1)",
      noir: "grayscale(1) contrast(1.2) brightness(0.96)",
      warm: "sepia(0.24) saturate(1.28) contrast(1.06)",
      vhs: "contrast(1.14) saturate(1.22) hue-rotate(-4deg)",
    };
    return map[S.fx] || "none";
  }

  function drawIdleFrame() {
    if (!S.clips.length || S.busy) return;
    emptyEl.hidden = true;
    const [w, h] = SIZES[S.aspect];
    ctx.fillStyle = "#000";
    ctx.fillRect(0, 0, w, h);
    ctx.filter = applyFilter();
    drawCover(S.clips[0].video, w, h);
    ctx.filter = "none";
    drawTitle(w, h);
  }

  async function runRender(exportMode) {
    if (S.busy) { if (S.stopFn) S.stopFn(); return; }
    S.busy = true;
    dlEl.hidden = true;
    emptyEl.hidden = true;
    syncButtons();
    btnPreview.disabled = false;
    btnPreview.textContent = "Stop";

    const dur = Math.min(S.duration, S.audioBuffer.duration);
    const segs = buildSegments(dur);
    const [w, h] = SIZES[S.aspect];
    canvas.width = w;
    canvas.height = h;

    const AC = window.AudioContext || window.webkitAudioContext;
    const ac = new AC();
    const src = ac.createBufferSource();
    src.buffer = S.audioBuffer;
    const dest = ac.createMediaStreamDestination();
    src.connect(ac.destination);
    src.connect(dest);

    let recorder = null;
    const chunks = [];
    let mime = "";
    if (exportMode && window.MediaRecorder) {
      for (const cand of ["video/mp4;codecs=avc1,mp4a.40.2", "video/mp4", "video/webm;codecs=vp9,opus", "video/webm"]) {
        if (MediaRecorder.isTypeSupported(cand)) { mime = cand; break; }
      }
      const stream = canvas.captureStream(30);
      dest.stream.getAudioTracks().forEach((t) => stream.addTrack(t));
      recorder = new MediaRecorder(stream, mime ? { mimeType: mime } : undefined);
      recorder.ondataavailable = (ev) => { if (ev.data.size) chunks.push(ev.data); };
      recorder.start(250);
    }

    let activeSeg = -1;
    let rafId = 0;
    const t0 = performance.now();
    src.start(0, 0, dur);

    function finish() {
      cancelAnimationFrame(rafId);
      try { src.stop(); } catch {}
      S.clips.forEach((c) => c.video.pause());
      if (recorder && recorder.state !== "inactive") {
        recorder.onstop = () => {
          const type = mime || "video/webm";
          const blob = new Blob(chunks, { type });
          const ext = type.includes("mp4") ? "mp4" : "webm";
          dlEl.href = URL.createObjectURL(blob);
          dlEl.download = `beatcut-reel.${ext}`;
          dlEl.textContent = `Download .${ext}`;
          dlEl.hidden = false;
          statusEl.textContent = `Done · ${segs.length} cuts`;
        };
        recorder.stop();
      } else {
        statusEl.textContent = `${S.clips.length} clips · ${S.beats.length} beats`;
      }
      ac.close().catch(() => {});
      barEl.style.width = "0%";
      S.busy = false;
      S.stopFn = null;
      btnPreview.textContent = "Preview";
      syncButtons();
    }
    S.stopFn = finish;

    function frame() {
      const elapsed = (performance.now() - t0) / 1000;
      if (elapsed >= dur) { finish(); return; }
      barEl.style.width = `${(elapsed / dur) * 100}%`;
      statusEl.textContent = `${exportMode ? "Exporting" : "Preview"} · ${elapsed.toFixed(1)}s / ${dur.toFixed(0)}s`;

      let idx = 0;
      while (idx + 1 < segs.length && segs[idx + 1].start <= elapsed) idx++;
      const seg = segs[idx];
      if (idx !== activeSeg) {
        if (activeSeg >= 0 && segs[activeSeg].clip !== seg.clip) segs[activeSeg].clip.video.pause();
        activeSeg = idx;
        seg.clip.video.currentTime = seg.clipStart;
        seg.clip.video.play().catch(() => {});
      }

      const age = elapsed - seg.start;
      let scaleExtra = 1;
      let offsetX = 0;
      let alpha = 1;
      if (S.fx === "punch") scaleExtra = 1 + Math.max(0, 0.12 - age * 0.6);
      if (S.trans === "zoom" && age < 0.18) scaleExtra = 1.15 - (age / 0.18) * 0.15;
      if (S.trans === "slide" && age < 0.18) offsetX = w * 0.25 * (1 - age / 0.18);
      if (S.trans === "fade" && age < 0.18) alpha = Math.max(0.25, age / 0.18);

      ctx.fillStyle = "#000";
      ctx.fillRect(0, 0, w, h);
      ctx.filter = applyFilter();
      drawCover(seg.clip.video, w, h, scaleExtra, offsetX, alpha);
      ctx.filter = "none";

      if ((S.fx === "flash" || S.fx === "glow") && age < 0.09) {
        ctx.fillStyle = `rgba(255,255,255,${S.fx === "flash" ? 0.55 * (1 - age / 0.09) : 0.28 * (1 - age / 0.09)})`;
        ctx.fillRect(0, 0, w, h);
      }
      drawTitle(w, h);
      rafId = requestAnimationFrame(frame);
    }
    rafId = requestAnimationFrame(frame);
  }

  btnPreview.addEventListener("click", () => runRender(false));
  btnExport.addEventListener("click", () => runRender(true));
})();
