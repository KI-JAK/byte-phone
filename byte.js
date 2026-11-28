// Byte phone (Mi Mix 2 on the dog): face + live camera view + stats, person
// detection, visitor counting and auto-greetings - all on the phone. Links
// to the master phone for remote control and audio (AI voice, soundboard,
// music), but keeps doing everything above on its own if that link is down.

import { FilesetResolver, ObjectDetector } from './vendor/mediapipe/vision_bundle.mjs';

// ---------------------------------------------------------------------------
// Tunables (same meaning as config.yaml in the laptop version)
// ---------------------------------------------------------------------------
const CFG = {
  CONFIDENCE: 0.45,        // minimum person-detection score
  DETECT_FPS: 10,          // detections per second - lower = cooler, longer battery
  HOLD_TIME: 2.0,          // s a person must be in view before a greeting
  COOLDOWN: 30.0,          // s before re-greeting the same people
  MIN_GAP: 8.0,            // s hard minimum between any two greetings
  ZONE_Y: 0.6,             // visitor counted once their feet pass this fraction of frame height
  MIRROR: true,            // mirror the camera view like a mirror
  TRACK_IOU: 0.3,          // box overlap needed to call it the same person
  TRACK_TTL_MS: 1000,      // forget a person after this long unseen
  TRACK_MIN_HITS: 2,       // frames before a new person counts (filters flicker)
  GREETINGS: [1, 2, 3, 4, 5, 6].map((n) => `audio/greetings/greeting_0${n}.wav`),
  STATS_MS: 1000,
  LINK_TIMEOUT_MS: 7000,   // no message from master for this long = link down
};

// Status text under the face. Empty = clean face; a custom text from the
// master's Live tab still shows.
const FACE_TEXT = {
  PATROLLING: '',
  VISITOR_DETECTED: '',
  SPEAKING: '',
};

const $ = (id) => document.getElementById(id);
const video = $('video');
const canvas = $('overlay');
const cctx = canvas.getContext('2d');

const S = {
  muted: getSetting('muted', false),
  volume: getSetting('volume', 1),
  autoGreet: getSetting('autoGreet', true),
  quiet: getSetting('quiet', false),   // master's "Quiet" switch: no sound at all
  speaker: getSetting('speaker', 'byte'),  // where sound plays: 'byte', 'master' or 'both' (set on the master)
  camView: getSetting('faceCam', false),   // camera picture on the face screen (detection runs either way)
  preview: getSetting('preview', true),
  visitors: getSetting('visitors', 0),
  mood: 'normal',
  customLabel: null,
  people: 0,
  robotState: 'PATROLLING',
  detFps: 0,
  delegate: null,
  camOk: false,
  detectorOk: false,
  linkUp: false,
  remoteVoice: false,
  battery: null,
  charging: null,
};

// ---------------------------------------------------------------------------
// Audio: greetings play locally; master audio arrives over WebRTC. Both go
// through one bus so mute/volume and the mouth animation cover everything.
// ---------------------------------------------------------------------------
let actx, bus, outGain, analyser, silentDest;
let greetBuffers = [];
let lastGreetIdx = -1;
let localSpeakingUntil = 0;
let remoteEl = null, remoteSrc = null;
const levelBuf = new Float32Array(512);

function initAudio() {
  actx = new (window.AudioContext || window.webkitAudioContext)();
  bus = actx.createGain();
  outGain = actx.createGain();
  analyser = actx.createAnalyser();
  analyser.fftSize = 512;
  bus.connect(outGain);
  bus.connect(analyser);
  outGain.connect(actx.destination);
  applyVolume();
  // Silent track so our call offer has an audio line for the master to answer on
  silentDest = actx.createMediaStreamDestination();
  loadGreetings();
}

async function loadGreetings(attempt = 1) {
  const loaded = await Promise.all(CFG.GREETINGS.map(async (url) => {
    try {
      const res = await fetch(url);
      if (!res.ok) throw new Error('HTTP ' + res.status);
      return await actx.decodeAudioData(await res.arrayBuffer());
    } catch (e) {
      console.warn('Greeting not loaded:', url, e);
      return null;
    }
  }));
  greetBuffers = loaded.filter(Boolean);
  if (greetBuffers.length < CFG.GREETINGS.length && attempt < 5) {
    setTimeout(() => loadGreetings(attempt + 1), 5000 * attempt);
  }
}

function applyVolume() {
  // In "master" speaker mode this phone stays silent (the analyser still sees
  // the master's audio, so the mouth keeps moving).
  const off = S.muted || S.quiet || S.speaker === 'master';
  if (outGain) outGain.gain.setTargetAtTime(off ? 0 : S.volume, actx.currentTime, 0.05);
}

function playGreeting() {
  const now = performance.now();
  if (!actx || S.muted || S.quiet) return 0;
  if (now < localSpeakingUntil || S.remoteVoice) return 0; // already talking
  if (S.speaker !== 'byte') {
    // Sound comes from the master phone: ask it to play a greeting.
    if (!conn || !conn.open) return 0;
    try { conn.send({ t: 'greetReq' }); } catch (e) { return 0; }
    localSpeakingUntil = now + 3000;
    return 3;
  }
  if (!greetBuffers.length) return 0;
  let idx = Math.floor(Math.random() * greetBuffers.length);
  if (greetBuffers.length > 1 && idx === lastGreetIdx) idx = (idx + 1) % greetBuffers.length;
  lastGreetIdx = idx;
  const src = actx.createBufferSource();
  src.buffer = greetBuffers[idx];
  src.connect(bus);
  src.start();
  localSpeakingUntil = now + src.buffer.duration * 1000;
  return src.buffer.duration;
}

function attachRemoteAudio(stream) {
  if (!actx) return;
  // Chrome only delivers remote WebRTC audio to Web Audio while a media
  // element is also playing it - so play it on a muted element too.
  if (!remoteEl) remoteEl = new Audio();
  remoteEl.srcObject = stream;
  remoteEl.muted = true;
  remoteEl.play().catch(() => {});
  if (remoteSrc) try { remoteSrc.disconnect(); } catch (e) {}
  remoteSrc = actx.createMediaStreamSource(stream);
  remoteSrc.connect(bus);
}

function audioLevel() {
  if (!analyser) return 0;
  analyser.getFloatTimeDomainData(levelBuf);
  let sum = 0;
  for (let i = 0; i < levelBuf.length; i++) sum += levelBuf[i] * levelBuf[i];
  return Math.sqrt(sum / levelBuf.length);
}

// ---------------------------------------------------------------------------
// Camera
// ---------------------------------------------------------------------------
let camStream = null;

async function startCamera() {
  try {
    camStream = await navigator.mediaDevices.getUserMedia({
      video: { facingMode: { ideal: 'user' }, width: { ideal: 640 }, height: { ideal: 480 } },
      audio: false,
    });
    video.srcObject = camStream;
    video.classList.toggle('mirror', CFG.MIRROR);
    await video.play().catch(() => {});
    S.camOk = true;
    $('camMsg').style.display = 'none';
    camStream.getVideoTracks()[0].addEventListener('ended', () => {
      S.camOk = false;
      $('camMsg').style.display = '';
      $('camMsg').textContent = 'CAMERA RECONNECTING…';
      setTimeout(startCamera, 2000);
    });
    restartCall(); // so the master preview picks up the camera
  } catch (e) {
    S.camOk = false;
    $('camMsg').textContent = 'CAMERA ERROR – RETRYING… (' + (e.name || e) + ')';
    setTimeout(startCamera, 3000);
  }
}

// ---------------------------------------------------------------------------
// Person detection (MediaPipe EfficientDet-Lite0, people only)
// ---------------------------------------------------------------------------
let detector = null;

async function initDetector() {
  try {
    const fileset = await FilesetResolver.forVisionTasks(new URL('vendor/mediapipe/wasm', location.href).href);
    for (const delegate of ['GPU', 'CPU']) {
      try {
        detector = await ObjectDetector.createFromOptions(fileset, {
          baseOptions: {
            modelAssetPath: new URL('vendor/models/efficientdet_lite0.tflite', location.href).href,
            delegate,
          },
          runningMode: 'VIDEO',
          scoreThreshold: CFG.CONFIDENCE,
          categoryAllowlist: ['person'],
          maxResults: 10,
        });
        S.delegate = delegate;
        S.detectorOk = true;
        console.log('Detector ready on', delegate);
        return;
      } catch (e) {
        console.warn('Detector failed on', delegate, e);
      }
    }
  } catch (e) {
    console.warn('Detector unavailable:', e);
  }
  setTimeout(initDetector, 10000); // keep the face + audio running, retry later
}

// ---------------------------------------------------------------------------
// Tracker: greedy box-overlap matching, gives each person a stable id
// ---------------------------------------------------------------------------
function iou(a, b) {
  const x1 = Math.max(a.x, b.x), y1 = Math.max(a.y, b.y);
  const x2 = Math.min(a.x + a.w, b.x + b.w), y2 = Math.min(a.y + a.h, b.y + b.h);
  const inter = Math.max(0, x2 - x1) * Math.max(0, y2 - y1);
  const union = a.w * a.h + b.w * b.h - inter;
  return union > 0 ? inter / union : 0;
}

class Tracker {
  constructor() { this.tracks = []; this.nextId = 1; }

  update(dets, now) {
    const pairs = [];
    this.tracks.forEach((t, ti) => dets.forEach((d, di) => {
      const o = iou(t.box, d);
      if (o >= CFG.TRACK_IOU) pairs.push([o, ti, di]);
    }));
    pairs.sort((p, q) => q[0] - p[0]);
    const usedT = new Set(), usedD = new Set();
    for (const [, ti, di] of pairs) {
      if (usedT.has(ti) || usedD.has(di)) continue;
      usedT.add(ti); usedD.add(di);
      const t = this.tracks[ti];
      t.box = dets[di]; t.lastSeen = now; t.hits++;
    }
    dets.forEach((d, di) => {
      if (!usedD.has(di)) this.tracks.push({ id: this.nextId++, box: d, lastSeen: now, hits: 1, counted: false });
    });
    this.tracks = this.tracks.filter((t) => now - t.lastSeen < CFG.TRACK_TTL_MS);
    // Only people seen this frame and seen for a couple of frames
    return this.tracks.filter((t) => t.lastSeen === now && t.hits >= CFG.TRACK_MIN_HITS);
  }

  clear() { this.tracks = []; }
}

// ---------------------------------------------------------------------------
// Greeting logic (port of interaction/greeting_logic.py)
// ---------------------------------------------------------------------------
class GreetingLogic {
  constructor() { this.firstSeenAt = null; this.lastGreetingAt = 0; this.greeted = new Set(); }

  update(people) {
    const now = performance.now() / 1000;
    if (!people.length) { this.firstSeenAt = null; return false; }
    if (this.firstSeenAt === null) this.firstSeenAt = now;
    const held = now - this.firstSeenAt >= CFG.HOLD_TIME;
    const gap = now - this.lastGreetingAt;
    if (!held || gap < CFG.MIN_GAP) return false;
    const hasNew = people.some((p) => !this.greeted.has(p.id));
    if (gap >= CFG.COOLDOWN || hasNew) {
      this.lastGreetingAt = now;
      people.forEach((p) => this.greeted.add(p.id));
      return true;
    }
    return false;
  }

  triggerManual() { this.lastGreetingAt = performance.now() / 1000; }
}

const tracker = new Tracker();
const greeting = new GreetingLogic();
let people = [];
let lastDetect = 0;
let lastVideoTime = -1;

function detectStep(now) {
  if (!detector || !S.camOk || video.readyState < 2) return;
  if (now - lastDetect < 1000 / CFG.DETECT_FPS || video.currentTime === lastVideoTime) return;
  const dt = now - lastDetect;
  lastDetect = now;
  lastVideoTime = video.currentTime;

  let dets = [];
  try {
    const res = detector.detectForVideo(video, now);
    dets = res.detections.map((d) => ({
      x: d.boundingBox.originX, y: d.boundingBox.originY,
      w: d.boundingBox.width, h: d.boundingBox.height,
      score: d.categories[0] ? d.categories[0].score : 0,
    }));
  } catch (e) {
    console.warn('Detection failed this frame (continuing):', e);
  }
  if (dt < 2000) {
    const fps = 1000 / dt;
    S.detFps = S.detFps ? 0.9 * S.detFps + 0.1 * fps : fps;
  }

  people = tracker.update(dets, now);

  // Visitor counter: once per person, the first time their feet enter the zone
  const frameH = video.videoHeight || 1;
  for (const p of people) {
    if (!p.counted && (p.box.y + p.box.h) / frameH >= CFG.ZONE_Y) {
      p.counted = true;
      S.visitors++;
      setSetting('visitors', S.visitors);
    }
  }

  if (greeting.update(people) && S.autoGreet) playGreeting();
}

// ---------------------------------------------------------------------------
// Drawing
// ---------------------------------------------------------------------------
function drawOverlay() {
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  const cw = Math.round(canvas.clientWidth * dpr), ch = Math.round(canvas.clientHeight * dpr);
  if (canvas.width !== cw || canvas.height !== ch) { canvas.width = cw; canvas.height = ch; }
  cctx.clearRect(0, 0, cw, ch);
  const vw = video.videoWidth, vh = video.videoHeight;
  if (!S.camView || !vw || !vh || !S.camOk) return;

  // Same "cover" fit as the <video> element
  const sc = Math.max(cw / vw, ch / vh);
  const ox = (cw - vw * sc) / 2, oy = (ch - vh * sc) / 2;
  const lw = Math.max(2, 3 * dpr);
  cctx.font = `bold ${Math.round(14 * dpr)}px system-ui, sans-serif`;

  for (const p of people) {
    const w = p.box.w * sc, h = p.box.h * sc;
    let x = ox + p.box.x * sc;
    const y = oy + p.box.y * sc;
    if (CFG.MIRROR) x = cw - x - w;
    const c = Math.min(w, h) * 0.22; // corner bracket length

    cctx.strokeStyle = '#FFFFFF';
    cctx.lineWidth = lw;
    cctx.shadowColor = 'rgba(75,60,176,.9)';
    cctx.shadowBlur = 8 * dpr;
    cctx.beginPath();
    cctx.moveTo(x, y + c); cctx.lineTo(x, y); cctx.lineTo(x + c, y);
    cctx.moveTo(x + w - c, y); cctx.lineTo(x + w, y); cctx.lineTo(x + w, y + c);
    cctx.moveTo(x + w, y + h - c); cctx.lineTo(x + w, y + h); cctx.lineTo(x + w - c, y + h);
    cctx.moveTo(x + c, y + h); cctx.lineTo(x, y + h); cctx.lineTo(x, y + h - c);
    cctx.stroke();
    cctx.shadowBlur = 0;

    const tag = `HUMAN #${p.id}`;
    const tw = cctx.measureText(tag).width + 12 * dpr;
    cctx.fillStyle = 'rgba(75,60,176,.9)';
    cctx.fillRect(x, Math.max(0, y - 22 * dpr), tw, 20 * dpr);
    cctx.fillStyle = '#FFFFFF';
    cctx.fillText(tag, x + 6 * dpr, Math.max(15 * dpr, y - 7 * dpr));
  }
}

let shownState = '';
function updateFace() {
  const now = performance.now();
  const speaking = now < localSpeakingUntil || S.remoteVoice;
  const prev = S.robotState;
  S.robotState = speaking ? 'SPEAKING' : people.length ? 'VISITOR_DETECTED' : 'PATROLLING';
  S.people = people.length;

  const cls = `${S.robotState} mood-${S.mood}${S.camView ? '' : ' cam-off'}`;
  if (cls !== shownState) { document.body.className = cls; shownState = cls; }
  const label = S.customLabel || FACE_TEXT[S.robotState];
  if ($('label').textContent !== label) $('label').textContent = label;

  // Mouth follows the actual sound level while speaking
  const m = $('mouth');
  if (speaking) {
    const lvl = Math.min(1, audioLevel() * 6);
    m.style.height = `calc(var(--eye) * ${(0.09 + lvl * 0.28).toFixed(3)})`;
  } else if (m.style.height) {
    m.style.height = '';
  }

  if (prev !== S.robotState) sendStats(); // tell the master straight away (music ducking)
}

function loop() {
  requestAnimationFrame(loop);
  const now = performance.now();
  detectStep(now);
  if (!S.camOk) people = [];
  updateFace();
  drawOverlay();
}

// ---------------------------------------------------------------------------
// Link to the master phone
// ---------------------------------------------------------------------------
const code = pairingCode();
let rp = null, conn = null, call = null;
let connStartedAt = 0, callStartedAt = 0, lastMasterMsg = 0, callHasVideo = false;

function masterId() { return peerIdFor('master', code); }

function ensureLink() {
  const peer = rp && rp.peer;
  const now = Date.now();

  if (conn && conn.open && now - lastMasterMsg > CFG.LINK_TIMEOUT_MS) {
    try { conn.close(); } catch (e) {}
    conn = null;
    setLink(false);
    hangUp();
  }

  // Without the signalling server we can't dial, but an existing direct
  // link to the master keeps working - so only skip making new connections
  if (!peer || !peer.open || peer.disconnected) return;

  if (!conn || (!conn.open && now - connStartedAt > 8000)) {
    try { conn && conn.close(); } catch (e) {}
    const c = peer.connect(masterId(), { reliable: true });
    conn = c;
    connStartedAt = now;
    c.on('open', () => { lastMasterMsg = Date.now(); setLink(true); sendStats(); });
    c.on('data', (msg) => { lastMasterMsg = Date.now(); onMasterMessage(msg); });
    c.on('close', () => { if (conn === c) { conn = null; setLink(false); hangUp(); } });
    c.on('error', () => { if (conn === c) conn = null; });
  }

  if (conn && conn.open && actx) {
    const stale = call && !call.open && now - callStartedAt > 10000;
    if (!call || stale) {
      hangUp();
      const tracks = [...silentDest.stream.getAudioTracks()];
      if (camStream && S.camOk) tracks.push(...camStream.getVideoTracks());
      callHasVideo = tracks.some((t) => t.kind === 'video');
      const m = peer.call(masterId(), new MediaStream(tracks), { sdpTransform: opusHiFi });
      call = m;
      callStartedAt = now;
      m.on('stream', (stream) => { attachRemoteAudio(stream); applyPreview(); });
      m.on('close', () => { if (call === m) call = null; });
      m.on('error', () => { if (call === m) call = null; });
    }
  }
}

function hangUp() {
  if (call) { const c = call; call = null; try { c.close(); } catch (e) {} }
}

function restartCall() {
  // Camera (re)started - re-call so the master preview includes video
  if (call && !callHasVideo) hangUp();
}

function applyPreview() {
  const pc = call && call.peerConnection;
  if (!pc) return;
  for (const sender of pc.getSenders()) {
    if (!sender.track || sender.track.kind !== 'video') continue;
    const params = sender.getParameters();
    if (!params.encodings || !params.encodings.length) params.encodings = [{}];
    params.encodings[0].active = !!S.preview;
    params.encodings[0].maxBitrate = 300000;
    params.encodings[0].scaleResolutionDownBy = 2;
    params.encodings[0].maxFramerate = 12;
    sender.setParameters(params).catch((e) => console.warn('preview params:', e));
  }
}

function setLink(up) {
  if (S.linkUp === up) return;
  S.linkUp = up;
  $('linkDot').classList.toggle('on', up);
  if (!up) S.remoteVoice = false;
}

function sendStats() {
  if (!conn || !conn.open) return;
  try {
    conn.send({
      t: 'stats',
      people: S.people, visitors: S.visitors, state: S.robotState,
      detFps: Math.round(S.detFps * 10) / 10, delegate: S.delegate,
      camOk: S.camOk, detectorOk: S.detectorOk,
      battery: S.battery, charging: S.charging,
      muted: S.muted, quiet: S.quiet, volume: S.volume, autoGreet: S.autoGreet, speaker: S.speaker,
      camView: S.camView, preview: S.preview, mood: S.mood, label: S.customLabel,
    });
  } catch (e) {}
}

// One camera frame for the master's scene commentary. Shrunk to 640 px,
// kept in memory only and never saved anywhere (privacy). Not mirrored, so
// any text in the picture reads the right way round.
const snapCanvas = document.createElement('canvas');
async function sendFrame(id) {
  const reply = (extra) => { try { conn && conn.open && conn.send({ t: 'frame', id, ...extra }); } catch (e) {} };
  const vw = video.videoWidth, vh = video.videoHeight;
  if (!S.camOk || !vw || !vh) return reply({ error: 'camera not ready' });
  const scale = Math.min(1, 640 / Math.max(vw, vh));
  snapCanvas.width = Math.round(vw * scale);
  snapCanvas.height = Math.round(vh * scale);
  snapCanvas.getContext('2d').drawImage(video, 0, 0, snapCanvas.width, snapCanvas.height);
  const blob = await new Promise((r) => snapCanvas.toBlob(r, 'image/jpeg', 0.75));
  if (!blob) return reply({ error: 'could not encode frame' });
  reply({ jpeg: await blob.arrayBuffer(), people: S.people });
}

function onMasterMessage(msg) {
  if (!msg || typeof msg !== 'object') return;
  switch (msg.t) {
    case 'greet': greeting.triggerManual(); playGreeting(); break;
    case 'mute': S.muted = !!msg.on; setSetting('muted', S.muted); applyVolume(); break;
    case 'volume': S.volume = Math.max(0, Math.min(1, +msg.v || 0)); setSetting('volume', S.volume); applyVolume(); break;
    case 'autoGreet': S.autoGreet = !!msg.on; setSetting('autoGreet', S.autoGreet); break;
    case 'camView': S.camView = !!msg.on; setSetting('faceCam', S.camView); break;
    case 'preview': S.preview = !!msg.on; setSetting('preview', S.preview); applyPreview(); break;
    case 'resetCount': S.visitors = 0; setSetting('visitors', 0); tracker.clear(); break;
    case 'mood': S.mood = ['happy', 'surprised', 'sleepy', 'love'].includes(msg.mood) ? msg.mood : 'normal'; break;
    case 'label': S.customLabel = msg.text ? String(msg.text).slice(0, 40) : null; break;
    case 'voice': S.remoteVoice = !!msg.on; break;
    case 'quiet': S.quiet = !!msg.on; setSetting('quiet', S.quiet); applyVolume(); break;
    case 'speaker':
      S.speaker = ['master', 'both'].includes(msg.where) ? msg.where : 'byte';
      setSetting('speaker', S.speaker); applyVolume(); break;
    case 'snap': sendFrame(msg.id); return;
    case 'reload': location.reload(); break;
    case 'ping': break;
  }
  if (msg.t !== 'ping' && msg.t !== 'voice') sendStats();
}

// ---------------------------------------------------------------------------
// Operator menu (long-press the top-left corner) + misc
// ---------------------------------------------------------------------------
function setupMenu() {
  let timer = null;
  const hc = $('hotcorner');
  hc.addEventListener('pointerdown', () => { timer = setTimeout(openMenu, 1500); });
  ['pointerup', 'pointerleave', 'pointercancel'].forEach((ev) => hc.addEventListener(ev, () => clearTimeout(timer)));

  let resetArmed = false;
  function refresh() {
    $('mMute').textContent = S.muted ? 'Unmute' : 'Mute';
    $('mCam').textContent = S.camView ? 'Hide camera' : 'Show camera';
    $('mAuto').textContent = 'Auto-greet: ' + (S.autoGreet ? 'on' : 'off');
    $('mReset').textContent = resetArmed ? 'Tap again to reset' : 'Reset visitors';
    $('mInfo').textContent =
      `code: ${code || '(none)'} · master: ${S.linkUp ? 'connected' : 'not connected'} · ` +
      `server: ${S.signal || 'not started'} · ` +
      `detector: ${S.delegate || 'loading'} ${S.detFps ? S.detFps.toFixed(1) + ' fps' : ''}`;
  }
  function openMenu() { $('mCode').value = code; resetArmed = false; refresh(); $('menu').classList.add('show'); }

  $('mClose').onclick = () => $('menu').classList.remove('show');
  $('mGreet').onclick = () => { greeting.triggerManual(); playGreeting(); };
  $('mMute').onclick = () => { onMasterMessage({ t: 'mute', on: !S.muted }); refresh(); };
  $('mCam').onclick = () => { onMasterMessage({ t: 'camView', on: !S.camView }); refresh(); };
  $('mAuto').onclick = () => { onMasterMessage({ t: 'autoGreet', on: !S.autoGreet }); refresh(); };
  $('mReset').onclick = () => {
    if (resetArmed) { onMasterMessage({ t: 'resetCount' }); resetArmed = false; }
    else { resetArmed = true; setTimeout(() => { resetArmed = false; refresh(); }, 4000); }
    refresh();
  };
  $('mReload').onclick = () => location.reload();
  $('mSaveCode').onclick = () => {
    const c = cleanCode($('mCode').value);
    if (!c) return;
    setSetting('code', c);
    const url = new URL(location.href);
    url.searchParams.set('code', c);
    location.href = url.href;
  };
}

async function keepAwake() {
  try {
    if ('wakeLock' in navigator && document.visibilityState === 'visible') await navigator.wakeLock.request('screen');
  } catch (e) {}
}

function watchBattery() {
  if (!navigator.getBattery) return;
  navigator.getBattery().then((b) => {
    const upd = () => { S.battery = Math.round(b.level * 100); S.charging = b.charging; };
    upd();
    b.addEventListener('levelchange', upd);
    b.addEventListener('chargingchange', upd);
  }).catch(() => {});
}

function unlockAudio() {
  // Fully Kiosk with "Autoplay audio" enabled starts straight away; plain
  // Chrome needs one tap before it lets a page make sound.
  const tryResume = () => actx.resume().then(() => {
    if (actx.state === 'running') $('tapToStart').classList.remove('show');
  });
  tryResume();
  setTimeout(() => { if (actx.state !== 'running') $('tapToStart').classList.add('show'); }, 800);
  $('startBtn').onclick = tryResume;
  document.addEventListener('pointerdown', () => { if (actx.state !== 'running') tryResume(); });
}

// ---------------------------------------------------------------------------
// Start
// ---------------------------------------------------------------------------
registerServiceWorker();
initAudio();
unlockAudio();
setupMenu();
watchBattery();
keepAwake();
document.addEventListener('visibilitychange', keepAwake);
startCamera();
initDetector();
requestAnimationFrame(loop);

if (code) {
  rp = new ResilientPeer(peerIdFor('byte', code), {
    onReady: () => ensureLink(),
    onStatus: (s) => { S.signal = s; },
  });
  setInterval(ensureLink, 3000);
  setInterval(sendStats, CFG.STATS_MS);
} else {
  console.warn('No pairing code - running standalone. Long-press the top-left corner to set one.');
}

// For testing from the console
window.byte = { S, playGreeting, tracker };
