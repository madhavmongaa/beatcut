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
  const cutPill = $("#cut-pill");
  const progressWrap = $("#progress-wrap");
  const btnDemo = $("#btn-demo");
  const btnPreview = $("#btn-preview");
  const btnExport = $("#btn-export");
  const FX_CYCLE = ["glow", "punch", "noir", "warm", "vhs", "flash", "none"];

  const S = {
    clips: [], // { name, url, video, duration, luma, motion, autoFx }
    trackFile: null,
    audioBuffer: null,
    beats: [],
    bpm: 0,
    duration: 30,
    every: 2,
    aspect: "9:16",
    fx: "auto",
    trans: "auto",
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

  bindSeg("#opt-dur", "duration", Number, renderBeatTicks);
  bindSeg("#opt-every", "every", Number, renderBeatTicks);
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
  btnDemo.addEventListener("click", loadDemoPack);

  async function analyseClip(video, duration) {
    const c = document.createElement("canvas");
    c.width = 48; c.height = 48;
    const x = c.getContext("2d", { willReadFrequently: true });
    const times = [0.2, Math.min(duration * 0.45, duration - 0.1), Math.min(duration * 0.75, duration - 0.05)];
    let prev = null, motion = 0, lumaSum = 0;
    for (const t of times) {
      video.currentTime = Math.max(0, t);
      await new Promise((r) => { video.onseeked = () => r(); setTimeout(r, 250); });
      x.drawImage(video, 0, 0, 48, 48);
      const d = x.getImageData(0, 0, 48, 48).data;
      let l = 0, diff = 0;
      for (let i = 0; i < d.length; i += 4) {
        const lum = 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2];
        l += lum;
        if (prev) diff += Math.abs(lum - prev[i / 4]);
      }
      lumaSum += l / (48 * 48);
      if (prev) motion += diff / (48 * 48);
      prev = new Float32Array(48 * 48);
      for (let i = 0; i < d.length; i += 4) prev[i / 4] = 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2];
    }
    video.currentTime = 0;
    const luma = lumaSum / times.length;
    const mot = motion / Math.max(1, times.length - 1);
    const autoFx = luma < 85 ? (mot > 18 ? "glow" : "noir") : (mot > 20 ? "punch" : "warm");
    return { luma, motion: mot, autoFx };
  }

  function runAuditReport() {
    const box = $("#audit-box");
    if (!S.clips.length || !S.audioBuffer) { box.style.display = "none"; return; }
    const darkCount = S.clips.filter((c) => c.luma < 85).length;
    const fastCount = S.clips.filter((c) => c.motion > 18).length;
    const recEvery = S.bpm >= 128 ? 2 : 1;
    const fxNames = [...new Set(S.clips.map((c) => c.autoFx))].join(", ");
    box.style.display = "block";
    box.innerHTML = `<strong style="color:var(--text)">AI Audit:</strong> ${Math.round(S.bpm)} BPM detected · ${darkCount}/${S.clips.length} moody/night clips · ${fastCount} high-motion clips.<br>Auto-assigned per-clip FX (${fxNames}) + dynamic transitions (fade intro, zoom/flash on drops). Tip: ${recEvery === 1 ? "try 1 beat" : "2 beats"} for ${Math.round(S.bpm)} BPM.`;
  }

  async function loadTrackBuffer(arrayBuf, label) {
    S.trackFile = { name: label };
    $("#track-name").textContent = `Track: ${label}`;
    statusEl.textContent = "Analysing beats…";
    const AC = window.AudioContext || window.webkitAudioContext;
    const ac = new AC();
    try {
      S.audioBuffer = await ac.decodeAudioData(arrayBuf);
      const res = detectBeats(S.audioBuffer);
      S.beats = res.beats;
      S.bpm = res.bpm;
      bpmEl.textContent = S.bpm ? String(Math.round(S.bpm)) : "–";
    } finally {
      ac.close().catch(() => {});
    }
  }

  async function appendClipFromUrl(name, url) {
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
      const stats = await analyseClip(video, video.duration);
      S.clips.push({ name, url, video, duration: video.duration, ...stats });
    }
  }

  async function loadDemoPack() {
    if (S.busy) return;
    btnDemo.disabled = true;
    btnDemo.textContent = "Loading sample pack…";
    try {
      S.clips.forEach((c) => { try { URL.revokeObjectURL(c.url); } catch {} });
      S.clips = [];
      const demoNames = ["demo-1.mp4", "demo-2.mp4", "demo-3.mp4", "demo-4.mp4"];
      const clipLabels = ["skate.mp4", "djset.mp4", "runway.mp4", "stage.mp4"];
      for (let i = 0; i < demoNames.length; i++) {
        statusEl.textContent = `Loading sample ${i + 1}/${demoNames.length}…`;
        const resp = await fetch(`assets/${demoNames[i]}`);
        const blob = await resp.blob();
        await appendClipFromUrl(clipLabels[i], URL.createObjectURL(blob));
      }
      const audioResp = await fetch("assets/sample-118.m4a");
      await loadTrackBuffer(await audioResp.arrayBuffer(), "sample-118.m4a");
      renderMediaList();
      renderBeatTicks();
      drawIdleFrame();
      runAuditReport();
      syncButtons();
    } catch (err) {
      statusEl.textContent = "Could not load sample pack.";
    } finally {
      btnDemo.disabled = false;
      btnDemo.textContent = "Reload sample pack (4 clips + 118 BPM)";
    }
  }

  $("#in-clips").addEventListener("change", async (e) => {
    const files = Array.from(e.target.files || []);
    if (!files.length) return;
    statusEl.textContent = "Auditing clips…";
    for (const f of files) {
      await appendClipFromUrl(f.name, URL.createObjectURL(f));
    }
    renderMediaList();
    renderBeatTicks();
    drawIdleFrame();
    runAuditReport();
    syncButtons();
  });

  $("#in-track").addEventListener("change", async (e) => {
    const f = (e.target.files || [])[0];
    if (!f) return;
    await loadTrackBuffer(await f.arrayBuffer(), f.name);
    renderMediaList();
    renderBeatTicks();
    runAuditReport();
    syncButtons();
  });

  function renderBeatTicks() {
    progressWrap.querySelectorAll("i.tick").forEach((el) => el.remove());
    if (!S.audioBuffer || !S.beats.length) return;
    const dur = Math.min(S.duration, S.audioBuffer.duration);
    if (!dur) return;
    for (let i = 0; i < S.beats.length; i += S.every) {
      const t = S.beats[i];
      if (t > 0.25 && t < dur - 0.25) {
        const tick = document.createElement("i");
        tick.className = "tick";
        tick.style.left = `${(t / dur) * 100}%`;
        progressWrap.appendChild(tick);
      }
    }
  }

  function renderMediaList() {
    const ul = $("#clip-list");
    ul.innerHTML = "";
    S.clips.forEach((c, idx) => {
      const li = document.createElement("li");
      const nameSpan = document.createElement("span");
      nameSpan.textContent = c.name;
      const fxBtn = document.createElement("button");
      fxBtn.type = "button";
      fxBtn.className = "fx-tag";
      fxBtn.title = "Click to cycle per-clip FX";
      fxBtn.textContent = c.autoFx || "glow";
      fxBtn.addEventListener("click", () => {
        if (S.busy) return;
        const next = FX_CYCLE[(FX_CYCLE.indexOf(c.autoFx) + 1) % FX_CYCLE.length];
        c.autoFx = next;
        fxBtn.textContent = next;
        drawIdleFrame();
        runAuditReport();
      });
      const rmBtn = document.createElement("button");
      rmBtn.type = "button";
      rmBtn.className = "rm-btn";
      rmBtn.title = "Remove clip";
      rmBtn.textContent = "×";
      rmBtn.addEventListener("click", () => {
        if (S.busy) return;
        try { URL.revokeObjectURL(c.url); } catch {}
        S.clips.splice(idx, 1);
        renderMediaList();
        runAuditReport();
        syncButtons();
        if (S.clips.length) drawIdleFrame();
        else { emptyEl.hidden = false; ctx.clearRect(0, 0, canvas.width, canvas.height); }
      });
      li.append(nameSpan, fxBtn, rmBtn);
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

  function slotEnergy(t0, t1) {
    if (!S.audioBuffer) return 0.5;
    const ch = S.audioBuffer.getChannelData(0), sr = S.audioBuffer.sampleRate;
    const a = Math.max(0, Math.floor(t0 * sr)), b = Math.min(ch.length, Math.floor(t1 * sr));
    if (b <= a) return 0.5;
    let sum = 0;
    const step = Math.max(1, Math.floor((b - a) / 200));
    let n = 0;
    for (let i = a; i < b; i += step) { sum += ch[i] * ch[i]; n++; }
    return Math.sqrt(sum / Math.max(1, n));
  }

  function buildSegments(dur) {
    const cuts = [];
    for (let i = 0; i < S.beats.length; i += S.every) {
      if (S.beats[i] > 0.25 && S.beats[i] < dur - 0.25) cuts.push(S.beats[i]);
    }
    const pts = [0, ...cuts, dur];
    const energies = [];
    for (let i = 0; i < pts.length - 1; i++) energies.push(slotEnergy(pts[i], pts[i + 1]));
    const avgE = energies.reduce((a, b) => a + b, 0) / Math.max(1, energies.length);
    const byMotion = [...S.clips].sort((a, b) => (b.motion || 0) - (a.motion || 0));
    const segs = [];
    for (let i = 0; i < pts.length - 1; i++) {
      const loud = energies[i] > avgE * 1.1;
      const clip = loud ? byMotion[i % Math.max(1, Math.ceil(byMotion.length / 2))] : S.clips[i % S.clips.length];
      const segDur = pts[i + 1] - pts[i];
      const maxStart = Math.max(0, clip.duration - segDur - 0.2);
      const clipStart = ((i * 1.37) % Math.max(0.2, maxStart || 0.2));
      const fx = S.fx === "auto" ? (loud ? (i % 2 === 0 ? "flash" : "punch") : (clip.autoFx || "glow")) : S.fx;
      const trans = S.trans === "auto" ? (i === 0 ? "fade" : (loud ? "zoom" : (i % 3 === 0 ? "slide" : "cut"))) : S.trans;
      segs.push({ start: pts[i], end: pts[i + 1], clip, clipStart, fx, trans });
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

  function applyFilter(fxName) {
    const map = {
      none: "none",
      flash: "none",
      glow: "contrast(1.2) saturate(1.25) brightness(0.95)",
      punch: "contrast(1.08) saturate(1.1)",
      noir: "grayscale(1) contrast(1.2) brightness(0.96)",
      warm: "sepia(0.24) saturate(1.28) contrast(1.06)",
      vhs: "contrast(1.14) saturate(1.22) hue-rotate(-4deg)",
    };
    return map[fxName] || "none";
  }

  function drawIdleFrame() {
    if (!S.clips.length || S.busy) return;
    emptyEl.hidden = true;
    const [w, h] = SIZES[S.aspect];
    ctx.fillStyle = "#000";
    ctx.fillRect(0, 0, w, h);
    const fx = S.fx === "auto" ? (S.clips[0].autoFx || "glow") : S.fx;
    ctx.filter = applyFilter(fx);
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
      recorder = new MediaRecorder(
        stream,
        mime ? { mimeType: mime, videoBitsPerSecond: 6_000_000 } : { videoBitsPerSecond: 6_000_000 }
      );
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
      cutPill.hidden = true;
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
      const segFx = seg.fx || S.fx;
      const segTrans = seg.trans || S.trans;
      cutPill.hidden = false;
      cutPill.textContent = `Cut ${idx + 1}/${segs.length} · ${segFx} + ${segTrans}`;
      let scaleExtra = 1;
      let offsetX = 0;
      let alpha = 1;
      if (segFx === "punch") scaleExtra = 1 + Math.max(0, 0.12 - age * 0.6);
      if (segTrans === "zoom" && age < 0.18) scaleExtra = 1.15 - (age / 0.18) * 0.15;
      if (segTrans === "slide" && age < 0.18) offsetX = w * 0.25 * (1 - age / 0.18);
      if (segTrans === "fade" && age < 0.18) alpha = Math.max(0.25, age / 0.18);

      ctx.fillStyle = "#000";
      ctx.fillRect(0, 0, w, h);
      ctx.filter = applyFilter(segFx);
      drawCover(seg.clip.video, w, h, scaleExtra, offsetX, alpha);
      ctx.filter = "none";

      if (segFx === "vhs") {
        ctx.fillStyle = "rgba(0,0,0,0.12)";
        for (let y = 0; y < h; y += 6) ctx.fillRect(0, y, w, 2);
      } else if (segFx === "noir") {
        const vg = ctx.createRadialGradient(w / 2, h / 2, w * 0.25, w / 2, h / 2, h * 0.72);
        vg.addColorStop(0, "rgba(0,0,0,0)");
        vg.addColorStop(1, "rgba(0,0,0,0.45)");
        ctx.fillStyle = vg;
        ctx.fillRect(0, 0, w, h);
      }

      if ((segFx === "flash" || segFx === "glow") && age < 0.09) {
        ctx.fillStyle = `rgba(255,255,255,${segFx === "flash" ? 0.55 * (1 - age / 0.09) : 0.28 * (1 - age / 0.09)})`;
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
