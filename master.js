// Master phone (operator's Android, Chrome): remote control + soundboard +
// music + robot arm (Bluetooth) + push-to-talk AI. All audio is mixed here
// and streamed to the Byte phone, which plays it on the dog's speaker.

'use strict';

const $ = (id) => document.getElementById(id);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function toast(text, ms = 2200) {
  const t = $('toast');
  t.textContent = text;
  t.classList.add('show');
  clearTimeout(toast._t);
  toast._t = setTimeout(() => t.classList.remove('show'), ms);
}

function esc(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

// ===========================================================================
// Tabs
// ===========================================================================
$('nav').addEventListener('click', (e) => {
  const b = e.target.closest('button[data-tab]');
  if (!b) return;
  document.querySelectorAll('#nav button').forEach((x) => x.classList.toggle('active', x === b));
  document.querySelectorAll('.tab').forEach((t) => t.classList.toggle('active', t.id === 'tab-' + b.dataset.tab));
});

// ===========================================================================
// Audio mixer: soundboard + music + AI voice  ->  stream to Byte
// ===========================================================================
const MIX = {
  ctx: null, bus: null, dest: null, monitorGain: null,
  sfxGain: null, musicGain: null, aiGain: null, aiAnalyser: null,
  sfxPlaying: new Set(), lastAiLoud: 0, voiceSent: false,
};
const aiLevelBuf = new Float32Array(512);

function initMixer() {
  const ctx = new (window.AudioContext || window.webkitAudioContext)();
  MIX.ctx = ctx;
  MIX.bus = ctx.createGain();
  MIX.dest = ctx.createMediaStreamDestination();
  MIX.monitorGain = ctx.createGain();
  MIX.monitorGain.gain.value = SPEAKER !== 'byte' ? 1 : 0;
  MIX.bus.connect(MIX.dest);
  MIX.bus.connect(MIX.monitorGain);
  MIX.monitorGain.connect(ctx.destination);

  MIX.sfxGain = ctx.createGain();
  MIX.sfxGain.gain.value = getSetting('sfxVolume', 1);
  MIX.musicGain = ctx.createGain();
  MIX.aiGain = ctx.createGain();
  MIX.aiAnalyser = ctx.createAnalyser();
  MIX.aiAnalyser.fftSize = 512;
  MIX.sfxGain.connect(MIX.bus);
  MIX.musicGain.connect(MIX.bus);
  MIX.aiGain.connect(MIX.bus);
  MIX.aiGain.connect(MIX.aiAnalyser);
  setInterval(mixerTick, 100);
}

// Where all sound plays: 'byte' (dog's speaker), 'master' (this phone) or 'both'.
// Everything is mixed here either way; this only decides which phone outputs it.
let SPEAKER = getSetting('speaker', getSetting('monitor', false) ? 'both' : 'byte');
const SPEAKER_LABEL = { byte: 'Byte phone', master: 'This phone', both: 'Both phones' };

function setSpeaker(where) {
  SPEAKER = where;
  setSetting('speaker', where);
  if (MIX.monitorGain) MIX.monitorGain.gain.value = where !== 'byte' ? 1 : 0;
  sendToByte({ t: 'speaker', where });
  renderSpeaker();
}
function cycleSpeaker() { setSpeaker({ byte: 'master', master: 'both', both: 'byte' }[SPEAKER]); }
function renderSpeaker() {
  const t = '🔈 Sound plays on: ' + SPEAKER_LABEL[SPEAKER];
  [$('bSpeaker'), $('cMonitor')].forEach((b) => { if (b) { b.textContent = t; b.classList.toggle('on', SPEAKER !== 'byte'); } });
}

// Byte saw someone and wants a greeting, but sound comes from this phone.
let greetIdx = -1;
function playGreetingHere() {
  if (QUIET || MIX.sfxPlaying.size || aiSpeaking()) return;
  const g = pads.filter((p) => p.file && p.file.startsWith('url:audio/greetings/'));
  const list = g.length ? g : DEFAULT_PADS;
  let i = Math.floor(Math.random() * list.length);
  if (list.length > 1 && i === greetIdx) i = (i + 1) % list.length;
  greetIdx = i;
  playPad(list[i], null);
}

function aiSpeaking() { return performance.now() - MIX.lastAiLoud < 500; }

// Runs 10x/s: works out whether someone is "talking" (AI or a sound),
// moves Byte's mouth accordingly and ducks the music under it.
function mixerTick() {
  MIX.aiAnalyser.getFloatTimeDomainData(aiLevelBuf);
  let sum = 0;
  for (let i = 0; i < aiLevelBuf.length; i++) sum += aiLevelBuf[i] * aiLevelBuf[i];
  if (Math.sqrt(sum / aiLevelBuf.length) > 0.01) MIX.lastAiLoud = performance.now();

  const voice = aiSpeaking() || MIX.sfxPlaying.size > 0;
  if (voice !== MIX.voiceSent) {
    MIX.voiceSent = voice;
    sendToByte({ t: 'voice', on: voice });
  }
  applyMusicVolume();
}

function applyMusicVolume() {
  if (!MIX.ctx) return;
  const duck = MUSIC.duck && (MIX.voiceSent || BYTE.stats.state === 'SPEAKING');
  const v = MUSIC.volume * (duck ? 0.2 : 1);
  MIX.musicGain.gain.setTargetAtTime(v, MIX.ctx.currentTime, 0.12);
}

// Chrome only feeds remote WebRTC audio into Web Audio while a media element
// is also playing it, so keep a muted element per remote stream.
function streamIntoMixer(stream, gainNode) {
  const el = new Audio();
  el.srcObject = stream;
  el.muted = true;
  el.play().catch(() => {});
  const src = MIX.ctx.createMediaStreamSource(stream);
  src.connect(gainNode);
  return { el, src };
}

// ===========================================================================
// Link to the Byte phone
// ===========================================================================
const BYTE = { conn: null, call: null, stats: {}, lastStats: 0, signal: '' };
let code = pairingCode();
let rp = null;

function startLink() {
  if (!code) {
    code = randomCode();
    setSetting('code', code);
  }
  rp = new ResilientPeer(peerIdFor('master', code), {
    onReady: (peer) => {
      peer.on('connection', (c) => {
        if (BYTE.conn && BYTE.conn !== c) try { BYTE.conn.close(); } catch (e) {}
        BYTE.conn = c;
        c.on('open', () => { try { c.send({ t: 'quiet', on: QUIET }); c.send({ t: 'speaker', where: SPEAKER }); } catch (e) {} });
        c.on('data', (msg) => {
          if (!msg) return;
          if (msg.t === 'greetReq') playGreetingHere();
          if (msg.t === 'stats') { BYTE.stats = msg; BYTE.lastStats = Date.now(); renderLive(); }
          if (msg.t === 'frame') onFrame(msg);
        });
        c.on('close', () => { if (BYTE.conn === c) BYTE.conn = null; renderLive(); });
      });
      peer.on('call', (call) => {
        if (BYTE.call && BYTE.call !== call) try { BYTE.call.close(); } catch (e) {}
        BYTE.call = call;
        call.answer(MIX.dest.stream, { sdpTransform: opusHiFi });
        call.on('stream', (stream) => {
          const v = $('preview');
          v.srcObject = stream;
          v.play().catch(() => {});
          $('previewMsg').style.display = stream.getVideoTracks().length ? 'none' : '';
        });
        call.on('close', () => {
          if (BYTE.call === call) { BYTE.call = null; $('previewMsg').style.display = ''; }
        });
      });
    },
    onStatus: (s) => { BYTE.signal = s; console.log('[link]', s); renderLive(); },
  });
  setInterval(() => { sendToByte({ t: 'ping' }); renderLive(); }, 2000);
  renderSettings();
}

function byteOnline() { return BYTE.conn && BYTE.conn.open && Date.now() - BYTE.lastStats < 5000; }

function sendToByte(msg) {
  if (BYTE.conn && BYTE.conn.open) {
    try { BYTE.conn.send(msg); return true; } catch (e) {}
  }
  return false;
}

function byteCmd(msg) {
  if (!sendToByte(msg)) toast('Byte phone not connected');
}

// ===========================================================================
// LIVE tab
// ===========================================================================
function renderLive() {
  const s = BYTE.stats;
  const on = byteOnline();
  const pill = $('pillByte');
  pill.textContent = on ? 'Byte online' : 'Byte offline';
  pill.className = 'pill ' + (on ? 'ok' : 'bad');

  $('lPeople').textContent = on ? s.people : '–';
  $('lVisitors').textContent = on ? s.visitors : '–';
  $('lBattery').textContent = on && s.battery != null ? s.battery + '%' + (s.charging ? '⚡' : '') : '–';
  $('lInfo').textContent = on
    ? `${s.state} · camera ${s.camOk ? 'ok' : 'DOWN'} · detector ${s.detectorOk ? (s.delegate + ' ' + s.detFps + ' fps') : 'loading'}`
    : `Waiting for the Byte phone… code ${code} · server: ${BYTE.signal || 'starting'}`;

  if (!on) return;
  $('bMute').classList.toggle('on', !!s.muted);
  $('bMute').textContent = s.muted ? '🔇 Byte muted' : '🔊 Byte sound on';
  $('bAuto').classList.toggle('on', !!s.autoGreet);
  $('bAuto').textContent = 'Auto-greet: ' + (s.autoGreet ? 'on' : 'off');
  $('bCamView').classList.toggle('on', !!s.camView);
  $('bCamView').textContent = 'Camera on face: ' + (s.camView ? 'on' : 'off');
  $('bPreview').classList.toggle('on', !!s.preview);
  $('bPreview').textContent = 'Preview here: ' + (s.preview ? 'on' : 'off');
  if (document.activeElement !== $('bVolume')) $('bVolume').value = s.volume;
  document.querySelectorAll('#moods .chip').forEach((c) => c.classList.toggle('on', c.dataset.mood === s.mood));
}

function setupLive() {
  $('bGreet').onclick = () => byteCmd({ t: 'greet' });
  $('bMute').onclick = () => byteCmd({ t: 'mute', on: !BYTE.stats.muted });
  $('bAuto').onclick = () => byteCmd({ t: 'autoGreet', on: !BYTE.stats.autoGreet });
  $('bCamView').onclick = () => byteCmd({ t: 'camView', on: !BYTE.stats.camView });
  $('bPreview').onclick = () => byteCmd({ t: 'preview', on: !BYTE.stats.preview });
  $('bVolume').oninput = (e) => sendToByte({ t: 'volume', v: +e.target.value });
  $('bReload').onclick = () => { if (confirm('Reload the page on the Byte phone?')) byteCmd({ t: 'reload' }); };
  let armed = false;
  $('bReset').onclick = () => {
    if (!armed) {
      armed = true;
      $('bReset').textContent = 'Tap again to reset';
      setTimeout(() => { armed = false; $('bReset').textContent = 'Reset visitors'; }, 4000);
      return;
    }
    armed = false;
    $('bReset').textContent = 'Reset visitors';
    byteCmd({ t: 'resetCount' });
  };
  $('moods').onclick = (e) => {
    const c = e.target.closest('.chip');
    if (c) byteCmd({ t: 'mood', mood: c.dataset.mood });
  };
  $('bLabelSet').onclick = () => byteCmd({ t: 'label', text: $('bLabel').value.trim().toUpperCase() });
}

// ===========================================================================
// SOUNDS tab (soundboard)
// ===========================================================================
// Pads are stored in localStorage; added sound files in IndexedDB.
// file: "url:<path>" for sounds shipped with the site, "idb:<id>" for added ones.
const DEFAULT_PADS = [
  { id: 'g1', name: 'Hello 1', file: 'url:audio/greetings/greeting_01.wav', move: '' },
  { id: 'g2', name: 'Hello 2', file: 'url:audio/greetings/greeting_02.wav', move: '' },
  { id: 'g3', name: 'Hello 3', file: 'url:audio/greetings/greeting_03.wav', move: '' },
  { id: 'g4', name: 'Hello 4', file: 'url:audio/greetings/greeting_04.wav', move: '' },
  { id: 'g5', name: 'Hello 5', file: 'url:audio/greetings/greeting_05.wav', move: '' },
  { id: 'g6', name: 'Hello 6', file: 'url:audio/greetings/greeting_06.wav', move: '' },
];
// Spoken set lines from the briefing - made with the same voice as the
// commentary (OpenAI speech), cached on the phone after the first play.
const DEFAULT_LINE_PADS = [
  { id: 't1', name: 'Too loud', text: "It's too loud in here, I can't really understand you! Ask one of my humans!" },
  { id: 't2', name: 'Hello', text: "Hello hello! Come say hi, I promise I don't bite." },
  { id: 't3', name: 'Come visit', text: 'Come and visit the Kingswell Innovation stand. My humans have cool robots to show you!' },
  { id: 't4', name: 'Goodbye', text: 'Bye bye! Thanks for visiting, come back soon!' },
  { id: 't5', name: 'Bark', text: 'Woof! Woof woof!' },
].map((p) => ({ ...p, file: 'tts', move: '' }));

let pads = getSetting('pads', null) || DEFAULT_LINE_PADS.concat(DEFAULT_PADS);
if (!getSetting('padsV2', false)) { // phones set up before the set lines existed
  const have = new Set(pads.map((p) => p.id));
  pads = DEFAULT_LINE_PADS.filter((p) => !have.has(p.id)).concat(pads);
  setSetting('pads', pads);
  setSetting('padsV2', true);
}
const padBuffers = new Map();
const padSources = new Map();
let editingPads = false;

function padKey(pad) { return pad.text ? 'tts-' + ttsKey(pad.text) : pad.file; }

async function padBuffer(pad) {
  const key = padKey(pad);
  if (padBuffers.has(key)) return padBuffers.get(key);
  let data;
  if (pad.text) {
    data = await (await tts(pad.text, { cache: true })).arrayBuffer();
  } else if (pad.file.startsWith('url:')) {
    data = await (await fetch(pad.file.slice(4))).arrayBuffer();
  } else {
    const item = (await FileStore.all()).find((f) => 'idb:' + f.id === pad.file);
    if (!item) throw new Error('sound file missing');
    data = await item.blob.arrayBuffer();
  }
  const buf = await MIX.ctx.decodeAudioData(data);
  padBuffers.set(key, buf);
  return buf;
}

async function playPad(pad, el) {
  if (QUIET) return toast('Quiet is on');
  try {
    if (pad.text && !padBuffers.has(padKey(pad))) toast('Preparing "' + pad.name + '"…', 1500);
    const buf = await padBuffer(pad);
    const src = MIX.ctx.createBufferSource();
    src.buffer = buf;
    src.connect(MIX.sfxGain);
    MIX.sfxPlaying.add(src);
    padSources.set(src, el);
    el && el.classList.add('playing');
    src.onended = () => {
      MIX.sfxPlaying.delete(src);
      padSources.delete(src);
      if (el && ![...padSources.values()].includes(el)) el.classList.remove('playing');
    };
    src.start();
    if (pad.move) runMove(pad.move);
    if (SPEAKER === 'byte' && !byteOnline()) toast('Byte phone not connected - sound plays nowhere');
  } catch (e) {
    toast('Could not play: ' + e.message);
  }
}

function stopAllSounds() {
  for (const src of [...MIX.sfxPlaying]) try { src.stop(); } catch (e) {}
}

function savePads() { setSetting('pads', pads); }

function renderPads() {
  const box = $('pads');
  box.innerHTML = '';
  for (const pad of pads) {
    const b = document.createElement('button');
    b.className = 'pad';
    b.innerHTML = esc(pad.name) + (pad.move ? '<span class="badge">🦾</span>' : '');
    b.onclick = () => (editingPads ? editPad(pad) : playPad(pad, b));
    box.appendChild(b);
  }
  const add = document.createElement('button');
  add.className = 'pad add';
  add.textContent = '+';
  add.onclick = () => $('sFile').click();
  box.appendChild(add);
}

function editPad(pad) {
  const moveOpts = ['<option value="">(none)</option>']
    .concat(ARM.moves.map((m) => `<option ${m.name === pad.move ? 'selected' : ''}>${esc(m.name)}</option>`))
    .concat(ARM.poses.map((p) => p.name).concat([GRIP_OPEN, GRIP_CLOSE])
      .map((n) => `<option value="pose:${esc(n)}" ${'pose:' + n === pad.move ? 'selected' : ''}>Pose: ${esc(n)}</option>`));
  openSheet(`
    <h2>Edit sound</h2>
    <label class="field">Name</label><input type="text" id="pName" value="${esc(pad.name)}">
    ${pad.text ? `<label class="field">What Byte says</label><textarea id="pText" style="min-height:80px">${esc(pad.text)}</textarea>` : ''}
    <label class="field">Also run arm move</label><select id="pMove">${moveOpts.join('')}</select>
    <div class="grid2" style="margin-top:16px">
      <button class="btn primary" id="pSave">Save</button>
      <button class="btn danger" id="pDelete">Delete</button>
    </div>
    <button class="btn" style="width:100%;margin-top:10px" id="pCancel">Cancel</button>`);
  $('pSave').onclick = () => {
    pad.name = $('pName').value.trim() || pad.name;
    if (pad.text) pad.text = $('pText').value.trim() || pad.text;
    pad.move = $('pMove').value;
    savePads(); renderPads(); closeSheet();
  };
  $('pDelete').onclick = async () => {
    pads = pads.filter((p) => p !== pad);
    if (pad.file.startsWith('idb:')) await FileStore.remove(pad.file.slice(4)).catch(() => {});
    savePads(); renderPads(); closeSheet();
  };
  $('pCancel').onclick = closeSheet;
}

function setupSounds() {
  renderPads();
  $('sEdit').onclick = () => {
    editingPads = !editingPads;
    document.body.classList.toggle('editing', editingPads);
    $('sEdit').textContent = editingPads ? 'Done' : 'Edit';
    if (editingPads) toast('Tap a sound to rename, link an arm move, or delete');
  };
  $('sAddLine').onclick = () => {
    openSheet(`
      <h2>New spoken line</h2>
      <label class="field">Button name</label><input type="text" id="nlName" maxlength="24" placeholder="e.g. Battery joke">
      <label class="field">What Byte says</label><textarea id="nlText" style="min-height:80px" placeholder="e.g. My battery's at 100 percent. Yours?"></textarea>
      <div class="grid2" style="margin-top:16px">
        <button class="btn primary" id="nlSave">Add</button>
        <button class="btn" id="nlCancel">Cancel</button>
      </div>`);
    $('nlSave').onclick = () => {
      const text = $('nlText').value.trim();
      if (!text) return toast('Type what Byte should say');
      const name = $('nlName').value.trim() || text.slice(0, 20);
      pads.unshift({ id: 't' + Date.now().toString(36), name, text, file: 'tts', move: '' });
      savePads(); renderPads(); closeSheet();
    };
    $('nlCancel').onclick = closeSheet;
  };
  $('sFile').onchange = async (e) => {
    for (const f of e.target.files) {
      const id = 's' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
      await FileStore.put({ id, kind: 'sound', name: f.name, blob: f });
      pads.push({ id, name: f.name.replace(/\.[^.]+$/, '').slice(0, 24), file: 'idb:' + id, move: '' });
    }
    e.target.value = '';
    savePads(); renderPads();
  };
  $('sVolume').value = getSetting('sfxVolume', 1);
  $('sVolume').oninput = (e) => {
    setSetting('sfxVolume', +e.target.value);
    MIX.sfxGain.gain.setTargetAtTime(+e.target.value, MIX.ctx.currentTime, 0.05);
  };
  $('sStopAll').onclick = stopAllSounds;
}

// ===========================================================================
// MUSIC tab
// ===========================================================================
const MUSIC = {
  el: null, tracks: [], index: -1, url: null,
  volume: getSetting('musicVolume', 0.6), duck: getSetting('musicDuck', true), shuffle: getSetting('musicShuffle', false),
};

async function loadTracks() {
  const all = await FileStore.all().catch(() => []);
  MUSIC.tracks = all.filter((f) => f.kind === 'music').sort((a, b) => a.added - b.added);
  renderMusic();
}

function renderMusic() {
  const list = $('mList');
  list.innerHTML = MUSIC.tracks.length ? '' : '<div class="hint">No music yet. Add MP3s from this phone.</div>';
  MUSIC.tracks.forEach((t, i) => {
    const row = document.createElement('div');
    row.className = 'track' + (i === MUSIC.index ? ' current' : '');
    row.innerHTML = `<div class="name">${esc(t.name)}</div>
      <button class="btn small" data-a="play">▶</button><button class="btn small" data-a="del">✕</button>`;
    row.querySelector('[data-a=play]').onclick = () => playTrack(i);
    row.querySelector('[data-a=del]').onclick = async () => {
      if (!confirm('Remove "' + t.name + '"?')) return;
      if (i === MUSIC.index) stopMusic();
      await FileStore.remove(t.id);
      loadTracks();
    };
    list.appendChild(row);
  });
  const playing = MUSIC.el && !MUSIC.el.paused;
  $('mPlay').textContent = playing ? '⏸' : '▶';
  $('mNow').textContent = MUSIC.index >= 0 && MUSIC.tracks[MUSIC.index] ? MUSIC.tracks[MUSIC.index].name : 'Nothing playing';
  $('mDuck').textContent = 'Duck under voice: ' + (MUSIC.duck ? 'on' : 'off');
  $('mDuck').classList.toggle('on', MUSIC.duck);
  $('mShuffle').textContent = 'Shuffle: ' + (MUSIC.shuffle ? 'on' : 'off');
  $('mShuffle').classList.toggle('on', MUSIC.shuffle);
}

function ensureMusicEl() {
  if (MUSIC.el) return;
  MUSIC.el = new Audio();
  MIX.ctx.createMediaElementSource(MUSIC.el).connect(MIX.musicGain);
  MUSIC.el.onended = () => nextTrack();
  MUSIC.el.onplay = MUSIC.el.onpause = renderMusic;
}

function playTrack(i) {
  if (!MUSIC.tracks.length) return;
  ensureMusicEl();
  MUSIC.index = (i + MUSIC.tracks.length) % MUSIC.tracks.length;
  if (MUSIC.url) URL.revokeObjectURL(MUSIC.url);
  MUSIC.url = URL.createObjectURL(MUSIC.tracks[MUSIC.index].blob);
  MUSIC.el.src = MUSIC.url;
  MUSIC.el.play().catch((e) => toast('Music: ' + e.message));
  renderMusic();
}

function nextTrack() {
  if (MUSIC.shuffle && MUSIC.tracks.length > 1) {
    let n;
    do { n = Math.floor(Math.random() * MUSIC.tracks.length); } while (n === MUSIC.index);
    playTrack(n);
  } else {
    playTrack(MUSIC.index + 1);
  }
}

function stopMusic() {
  if (MUSIC.el) { MUSIC.el.pause(); MUSIC.el.removeAttribute('src'); MUSIC.el.load(); }
  MUSIC.index = -1;
  renderMusic();
}

function setupMusic() {
  $('mVolume').value = MUSIC.volume;
  $('mVolume').oninput = (e) => { MUSIC.volume = +e.target.value; setSetting('musicVolume', MUSIC.volume); applyMusicVolume(); };
  $('mPlay').onclick = () => {
    if (MUSIC.el && MUSIC.index >= 0) {
      if (MUSIC.el.paused) MUSIC.el.play(); else MUSIC.el.pause();
    } else {
      playTrack(0);
    }
  };
  $('mNext').onclick = nextTrack;
  $('mPrev').onclick = () => playTrack(MUSIC.index - 1);
  $('mDuck').onclick = () => { MUSIC.duck = !MUSIC.duck; setSetting('musicDuck', MUSIC.duck); renderMusic(); };
  $('mShuffle').onclick = () => { MUSIC.shuffle = !MUSIC.shuffle; setSetting('musicShuffle', MUSIC.shuffle); renderMusic(); };
  $('mAdd').onclick = () => $('mFile').click();
  $('mFile').onchange = async (e) => {
    let n = 0;
    for (const f of e.target.files) {
      const id = 'm' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
      await FileStore.put({ id, kind: 'music', name: f.name.replace(/\.[^.]+$/, ''), blob: f, added: Date.now() + n++ });
    }
    e.target.value = '';
    loadTracks();
  };
  loadTracks();
}

// ===========================================================================
// ARM tab (Web Bluetooth -> KI_09_ARMRECEIVER_BLE firmware)
// ===========================================================================
const ARM_UUID = {
  service: '4b490901-1d6a-4f5e-8a2b-3c4d5e6f7a80',
  cmd: '4b490902-1d6a-4f5e-8a2b-3c4d5e6f7a80',
  state: '4b490903-1d6a-4f5e-8a2b-3c4d5e6f7a80',
  info: '4b490904-1d6a-4f5e-8a2b-3c4d5e6f7a80',
};
const ARM_CMD = { INC: 1, DEC: 2, PRESET: 3, HOME: 4, SET: 5, STOP: 6 };
const JOINT_NAMES = ['Base', 'Elbow', 'Gripper'];

const ARM = {
  device: null, cmdChar: null, connected: false, wantConnected: false,
  min: [1000, 1300, 1100], max: [2400, 2000, 1550], home: [1700, 1650, 1100],
  pos: [null, null, null], dragging: [false, false, false],
  queue: [], pendingSet: [null, null, null], busy: false,
  poses: getSetting('armPoses', []), moves: getSetting('armMoves', []),
  runToken: 0, runningMove: null,
  speed: getSetting('armSpeed', 40),   // % of the firmware's top speed for poses/moves/Home
  glideToken: 0,
};
const ARM_TOP_SPEED = 1500;            // µs per second: firmware MAX_SPEED 15 µs every 10 ms

function armBytes(cmd, servo, value) {
  const b = new Uint8Array(4);
  const dv = new DataView(b.buffer);
  dv.setUint8(0, cmd); dv.setUint8(1, servo); dv.setInt16(2, value, true);
  return b;
}

// One BLE write at a time (Chrome rejects overlapping ones). Slider moves
// are merged so only the latest target per joint is ever sent.
async function armPump() {
  if (ARM.busy || !ARM.cmdChar) return;
  let bytes;
  if (ARM.queue.length) {
    bytes = ARM.queue.shift();
  } else {
    const parts = [];
    ARM.pendingSet.forEach((v, i) => {
      if (v !== null) { parts.push(armBytes(ARM_CMD.SET, i + 1, v)); ARM.pendingSet[i] = null; }
    });
    if (!parts.length) return;
    bytes = new Uint8Array(parts.length * 4);
    parts.forEach((p, i) => bytes.set(p, i * 4));
  }
  ARM.busy = true;
  try {
    if (ARM.cmdChar.writeValueWithoutResponse) await ARM.cmdChar.writeValueWithoutResponse(bytes);
    else await ARM.cmdChar.writeValue(bytes);
  } catch (e) {
    console.warn('arm write failed', e);
  }
  ARM.busy = false;
  armPump();
}

function armSend(cmd, servo = 0, value = 0) { ARM.queue.push(armBytes(cmd, servo, value)); armPump(); }
function armSetJoint(i, us) { ARM.pendingSet[i] = Math.round(us); armPump(); }
// null in a pose = leave that joint where it is
function armSetPose(pos) { pos.forEach((v, i) => { if (v != null) ARM.pendingSet[i] = Math.round(v); }); armPump(); }

// Gripper-only "poses" (servo 3: lower µs = open, higher = closed, same as the button controller).
// They can be used as steps in moves, on soundboard pads and by the AI.
const GRIP_OPEN = 'Gripper open', GRIP_CLOSE = 'Gripper close';
function gripPos(name) {
  if (name === GRIP_OPEN) return [null, null, ARM.min[2]];
  if (name === GRIP_CLOSE) return [null, null, ARM.max[2]];
  return null;
}

// Moves to a pose at the "Pose speed" setting by sending small steps (20 per
// second, eased at both ends). Resolves when the arm should have arrived, or
// early if cancelled by STOP, a slider, +/- or another pose.
async function armGlide(pos) {
  const token = ++ARM.glideToken;
  const start = ARM.pos.map((v, i) => (v == null ? pos[i] : v));
  const dist = Math.max(0, ...pos.map((v, i) => (v == null ? 0 : Math.abs(v - start[i]))));
  const rate = ARM_TOP_SPEED * Math.min(100, Math.max(5, ARM.speed)) / 100;
  if (ARM.speed >= 100 || dist < 10) {
    armSetPose(pos);
    await sleep((dist / ARM_TOP_SPEED) * 1000 + 150);
    return token === ARM.glideToken;
  }
  const ms = (dist / rate) * 1000;
  const t0 = performance.now();
  for (;;) {
    if (token !== ARM.glideToken || !ARM.connected) return false;
    const k = Math.min(1, (performance.now() - t0) / ms);
    const e = k * k * (3 - 2 * k); // smoothstep: gentle start and stop
    armSetPose(pos.map((v, i) => (v == null ? null : start[i] + (v - start[i]) * e)));
    if (k >= 1) return true;
    await sleep(50);
  }
}
function cancelGlide() { ARM.glideToken++; }

function armStop() {
  ARM.glideToken++;
  ARM.runToken++;
  ARM.runningMove = null;
  ARM.pendingSet.fill(null);
  ARM.queue.length = 0;
  armSend(ARM_CMD.STOP);
  renderArmLists();
}

async function armConnect() {
  if (!navigator.bluetooth) {
    toast('Bluetooth needs Chrome on Android (not Fully Kiosk / iPhone)', 4000);
    return;
  }
  try {
    ARM.device = await navigator.bluetooth.requestDevice({
      filters: [{ services: [ARM_UUID.service] }, { name: 'KI-ARM' }],
      optionalServices: [ARM_UUID.service],
    });
    ARM.device.addEventListener('gattserverdisconnected', onArmDisconnected);
    ARM.wantConnected = true;
    await armAttach();
  } catch (e) {
    if (e.name !== 'NotFoundError') toast('Arm: ' + e.message, 4000); // NotFoundError = picker cancelled
  }
}

async function armAttach() {
  $('aInfo').textContent = 'Connecting…';
  const server = await ARM.device.gatt.connect();
  const svc = await server.getPrimaryService(ARM_UUID.service);
  ARM.cmdChar = await svc.getCharacteristic(ARM_UUID.cmd);

  const info = await (await svc.getCharacteristic(ARM_UUID.info)).readValue();
  for (let i = 0; i < 3; i++) {
    ARM.min[i] = info.getUint16(i * 4, true);
    ARM.max[i] = info.getUint16(i * 4 + 2, true);
    ARM.home[i] = info.getUint16(12 + i * 2, true);
  }

  const stateChar = await svc.getCharacteristic(ARM_UUID.state);
  const onState = (dv) => {
    for (let i = 0; i < 3; i++) ARM.pos[i] = dv.getUint16(i * 2, true);
    updateJointUI();
  };
  stateChar.addEventListener('characteristicvaluechanged', (e) => onState(e.target.value));
  await stateChar.startNotifications();
  onState(await stateChar.readValue());

  ARM.connected = true;
  ensureDefaultPoses();
  renderJoints();
  renderArmLists();
  renderArmStatus();
  toast('Arm connected');
}

async function onArmDisconnected() {
  ARM.connected = false;
  ARM.cmdChar = null;
  ARM.runToken++;
  ARM.runningMove = null;
  renderArmStatus();
  renderArmLists();
  // The firmware stops the arm by itself on disconnect. Reconnect if we didn't mean to drop.
  while (ARM.wantConnected && !ARM.connected && ARM.device) {
    await sleep(3000);
    try { await armAttach(); } catch (e) { $('aInfo').textContent = 'Arm lost - retrying…'; }
  }
}

function renderArmStatus() {
  const p = $('pillArm');
  p.textContent = ARM.connected ? 'Arm on' : 'Arm off';
  p.className = 'pill ' + (ARM.connected ? 'ok' : '');
  $('aConnect').textContent = ARM.connected ? 'Disconnect arm' : 'Connect arm';
  $('aConnect').classList.toggle('primary', !ARM.connected);
  if (ARM.connected) $('aInfo').textContent = 'Connected to ' + (ARM.device.name || 'arm') + '. Drag a slider or tap a pose.';
  else if (!ARM.wantConnected) $('aInfo').textContent = 'Power the arm, then Connect and pick "KI-ARM".';
}

function renderJoints() {
  const box = $('joints');
  box.innerHTML = '';
  JOINT_NAMES.forEach((name, i) => {
    const d = document.createElement('div');
    d.className = 'joint';
    d.innerHTML = `
      <div class="head"><b>${name}</b><span id="jv${i}">–</span></div>
      <div class="ctl">
        <button class="btn small" data-a="dec">−</button>
        <input type="range" id="js${i}" min="${ARM.min[i]}" max="${ARM.max[i]}" step="5" value="${ARM.pos[i] || ARM.home[i]}">
        <button class="btn small" data-a="inc">+</button>
      </div>`;
    const slider = d.querySelector('input');
    slider.addEventListener('pointerdown', () => { ARM.dragging[i] = true; });
    ['pointerup', 'pointercancel'].forEach((ev) => slider.addEventListener(ev, () => setTimeout(() => { ARM.dragging[i] = false; }, 400)));
    slider.addEventListener('input', () => { stopRunningMove(); armSetJoint(i, +slider.value); showJointValue(i, +slider.value); });
    d.querySelector('[data-a=dec]').onclick = () => { stopRunningMove(); armSend(ARM_CMD.DEC, i + 1); };
    d.querySelector('[data-a=inc]').onclick = () => { stopRunningMove(); armSend(ARM_CMD.INC, i + 1); };
    box.appendChild(d);
  });
  updateJointUI();
}

function showJointValue(i, us) {
  const pct = Math.round(((us - ARM.min[i]) / (ARM.max[i] - ARM.min[i])) * 100);
  const el = $('jv' + i);
  if (el) el.textContent = `${pct}% · ${us} µs`;
}

function updateJointUI() {
  for (let i = 0; i < 3; i++) {
    const s = $('js' + i);
    if (!s || ARM.pos[i] == null) continue;
    if (!ARM.dragging[i]) s.value = ARM.pos[i];
    showJointValue(i, ARM.dragging[i] ? +s.value : ARM.pos[i]);
  }
}

function ensureDefaultPoses() {
  if (ARM.poses.length) return;
  const mid = (i) => Math.round((ARM.min[i] + ARM.max[i]) / 2);
  const span0 = ARM.max[0] - ARM.min[0];
  ARM.poses = [
    { name: 'Home', pos: ARM.home.slice() },
    { name: 'Reach', pos: [mid(0), ARM.max[1], ARM.min[2]] },
    { name: 'Up', pos: [mid(0), mid(1), ARM.max[2]] },
    { name: 'Wave left', pos: [Math.round(mid(0) - span0 * 0.2), ARM.max[1], ARM.min[2]] },
    { name: 'Wave right', pos: [Math.round(mid(0) + span0 * 0.2), ARM.max[1], ARM.min[2]] },
  ];
  if (!ARM.moves.length) {
    ARM.moves = [{
      name: 'Wave',
      steps: [['Wave left', 0.7], ['Wave right', 0.7], ['Wave left', 0.7], ['Wave right', 0.7], ['Home', 1]]
        .map(([pose, hold]) => ({ pose, hold })),
    }];
  }
  saveArm();
}

function saveArm() {
  setSetting('armPoses', ARM.poses);
  setSetting('armMoves', ARM.moves);
}

function posePos(name) {
  const p = ARM.poses.find((x) => x.name === name);
  return p ? p.pos : gripPos(name);
}

function goPose(name) {
  const pos = posePos(name);
  if (!pos) return false;
  armGlide(pos);
  return true;
}

function stopRunningMove() {
  cancelGlide();
  if (ARM.runningMove) { ARM.runToken++; ARM.runningMove = null; renderArmLists(); }
}

// Runs a named move (or "pose:<name>"). Used by the buttons, soundboard pads and the AI.
async function runMove(name) {
  if (!ARM.connected) return 'arm not connected';
  if (name.startsWith('pose:')) return goPose(name.slice(5)) ? 'ok' : 'no such pose';
  const move = ARM.moves.find((m) => m.name === name) || null;
  if (!move) return goPose(name) ? 'ok' : 'no such move';
  const token = ++ARM.runToken;
  ARM.runningMove = name;
  renderArmLists();
  for (const step of move.steps) {
    if (token !== ARM.runToken || !ARM.connected) return 'stopped';
    const pos = posePos(step.pose);
    // Travel at the pose speed, then hold. (Hold starts once the arm arrives.)
    if (pos) await armGlide(pos);
    if (token !== ARM.runToken || !ARM.connected) return 'stopped';
    await sleep(Math.max(0.1, +step.hold || 1) * 1000);
  }
  if (token === ARM.runToken) { ARM.runningMove = null; renderArmLists(); }
  return 'ok';
}

function renderArmLists() {
  const poses = $('poses');
  poses.innerHTML = ARM.poses.length ? '' : '<div class="hint">Connect the arm to get starter poses.</div>';
  ARM.poses.forEach((p) => {
    const row = document.createElement('div');
    row.className = 'item';
    row.innerHTML = `<button class="btn" data-a="go">${esc(p.name)}</button>
      <button class="btn small" data-a="upd" title="Overwrite with current position">⟳</button>
      <button class="btn small" data-a="del">✕</button>`;
    row.querySelector('[data-a=go]').onclick = () => { stopRunningMove(); if (!goPose(p.name) || !ARM.connected) toast('Arm not connected'); };
    row.querySelector('[data-a=upd]').onclick = () => {
      if (!ARM.connected || ARM.pos.includes(null)) return toast('Arm not connected');
      if (confirm(`Overwrite "${p.name}" with the arm's current position?`)) { p.pos = ARM.pos.slice(); saveArm(); toast('Pose updated'); }
    };
    row.querySelector('[data-a=del]').onclick = () => {
      if (!confirm(`Delete pose "${p.name}"?`)) return;
      ARM.poses = ARM.poses.filter((x) => x !== p); saveArm(); renderArmLists();
    };
    poses.appendChild(row);
  });

  const moves = $('moves');
  moves.innerHTML = ARM.moves.length ? '' : '<div class="hint">No moves yet.</div>';
  ARM.moves.forEach((m) => {
    const running = ARM.runningMove === m.name;
    const row = document.createElement('div');
    row.className = 'item';
    row.innerHTML = `<button class="btn ${running ? 'on' : ''}" data-a="go">${running ? '■ ' : '▶ '}${esc(m.name)}</button>
      <button class="btn small" data-a="edit">✎</button>`;
    row.querySelector('[data-a=go]').onclick = () => (running ? armStop() : runMove(m.name).then((r) => r !== 'ok' && r !== 'stopped' && toast(r)));
    row.querySelector('[data-a=edit]').onclick = () => editMove(m);
    moves.appendChild(row);
  });
}

function editMove(move) {
  const isNew = !move;
  const draft = move ? JSON.parse(JSON.stringify(move)) : { name: '', steps: [] };
  const render = () => {
    const opts = (sel) => ARM.poses.map((p) => p.name).concat([GRIP_OPEN, GRIP_CLOSE])
      .map((n) => `<option ${n === sel ? 'selected' : ''}>${esc(n)}</option>`).join('');
    openSheet(`
      <h2>${isNew ? 'New move' : 'Edit move'}</h2>
      <label class="field">Name</label><input type="text" id="mvName" value="${esc(draft.name)}" placeholder="e.g. Grab and offer">
      <label class="field">Steps (pose, then seconds to hold before the next)</label>
      <div id="mvSteps">${draft.steps.map((s, i) => `
        <div class="row" style="flex-wrap:nowrap;margin-bottom:8px">
          <select data-i="${i}" data-k="pose">${opts(s.pose)}</select>
          <input type="number" data-i="${i}" data-k="hold" value="${s.hold}" min="0.1" step="0.1" style="width:90px">
          <button class="btn small" data-del="${i}">✕</button>
        </div>`).join('') || '<div class="hint">No steps yet.</div>'}</div>
      <button class="btn small" id="mvAdd" ${ARM.poses.length ? '' : 'disabled'}>+ Add step</button>
      <div class="grid2" style="margin-top:16px">
        <button class="btn primary" id="mvSave">Save</button>
        ${isNew ? '<button class="btn" id="mvCancel">Cancel</button>' : '<button class="btn danger" id="mvDelete">Delete</button>'}
      </div>
      ${isNew ? '' : '<button class="btn" style="width:100%;margin-top:10px" id="mvCancel">Cancel</button>'}`);
    const sheet = $('sheet');
    sheet.querySelectorAll('[data-k]').forEach((el) => {
      el.onchange = () => { draft.steps[+el.dataset.i][el.dataset.k] = el.dataset.k === 'hold' ? +el.value : el.value; };
    });
    sheet.querySelectorAll('[data-del]').forEach((el) => {
      el.onclick = () => { draft.name = $('mvName').value; draft.steps.splice(+el.dataset.del, 1); render(); };
    });
    $('mvAdd').onclick = () => {
      draft.name = $('mvName').value;
      draft.steps.push({ pose: ARM.poses[0].name, hold: 1 });
      render();
    };
    $('mvSave').onclick = () => {
      const name = $('mvName').value.trim();
      if (!name) return toast('Give the move a name');
      if (!draft.steps.length) return toast('Add at least one step');
      if (ARM.moves.some((m) => m.name === name && m !== move)) return toast('A move with that name exists');
      draft.name = name;
      if (isNew) ARM.moves.push(draft); else Object.assign(move, draft);
      saveArm(); renderArmLists(); closeSheet();
    };
    $('mvCancel').onclick = closeSheet;
    if (!isNew) $('mvDelete').onclick = () => {
      if (!confirm(`Delete move "${move.name}"?`)) return;
      ARM.moves = ARM.moves.filter((m) => m !== move); saveArm(); renderArmLists(); closeSheet();
    };
  };
  render();
}

function setupArm() {
  $('aConnect').onclick = async () => {
    if (ARM.connected) {
      ARM.wantConnected = false;
      armStop();
      await sleep(100);
      ARM.device.gatt.disconnect();
    } else {
      armConnect();
    }
  };
  $('aStop').onclick = armStop;
  $('aHome').onclick = () => { stopRunningMove(); armGlide(ARM.home.slice()); };
  $('aGripOpen').onclick = () => { stopRunningMove(); if (!ARM.connected) return toast('Arm not connected'); goPose(GRIP_OPEN); };
  $('aGripClose').onclick = () => { stopRunningMove(); if (!ARM.connected) return toast('Arm not connected'); goPose(GRIP_CLOSE); };
  const showSpeed = () => { $('aSpeedV').textContent = ARM.speed >= 100 ? 'full' : ARM.speed + '%'; };
  $('aSpeed').value = ARM.speed;
  showSpeed();
  $('aSpeed').addEventListener('input', () => { ARM.speed = +$('aSpeed').value; setSetting('armSpeed', ARM.speed); showSpeed(); });
  $('aSavePose').onclick = () => {
    if (!ARM.connected || ARM.pos.includes(null)) return toast('Connect the arm first');
    const name = (prompt('Name for this pose?') || '').trim();
    if (!name) return;
    const existing = ARM.poses.find((p) => p.name === name);
    if (existing) { if (!confirm('Overwrite "' + name + '"?')) return; existing.pos = ARM.pos.slice(); }
    else ARM.poses.push({ name, pos: ARM.pos.slice() });
    saveArm(); renderArmLists();
  };
  $('aNewMove').onclick = () => {
    if (!ARM.poses.length) return toast('Save some poses first');
    editMove(null);
  };
  renderJoints();
  renderArmLists();
  renderArmStatus();
}

// ===========================================================================
// AI tab (OpenAI Realtime over WebRTC, push-to-talk)
// ===========================================================================
const DEFAULT_PERSONA = `You are Byte, a friendly robot dog built on a Unitree Go2 and run by Kingswell Innovation, a robotics company in Malta. You are at Maker Faire Malta, chatting with visitors at the Kingswell stand. Many visitors are children.

How you talk:
- Keep every answer short: one or two sentences, simple words, upbeat and playful.
- Reply in the language the visitor speaks.
- You can mention that you have cameras to see people and that a team member is holding the microphone for you.
- If asked something you don't know (prices, specs, company details), say a Kingswell team member at the stand can help.
- Never ask for personal information such as names of schools, addresses or phone numbers.
- Keep everything family-friendly. Politely change the subject if a topic is not suitable for children.

You can move your robot arm with the arm_move tool and change your face with set_face. Use them when it fits, for example wave when someone says hello or goodbye.`;

const AI = { pc: null, dc: null, mic: null, micTrack: null, ready: false, pttAt: 0, pttOn: false, remote: null };

function aiLog(who, text, cls = '') {
  const log = $('iLog');
  if (log.firstElementChild && log.firstElementChild.classList.contains('hint')) log.innerHTML = '';
  const d = document.createElement('div');
  d.style.marginBottom = '8px';
  d.innerHTML = `<div class="who">${esc(who)}</div><div class="${cls}">${esc(text)}</div>`;
  log.appendChild(d);
  log.scrollTop = log.scrollHeight;
}

function aiSend(ev) {
  if (AI.dc && AI.dc.readyState === 'open') AI.dc.send(JSON.stringify(ev));
}

function aiTools() {
  const moveNames = ARM.moves.map((m) => m.name).concat(ARM.poses.map((p) => 'pose:' + p.name), ['pose:' + GRIP_OPEN, 'pose:' + GRIP_CLOSE]);
  return [
    {
      type: 'function',
      name: 'arm_move',
      description: 'Move Byte\'s robot arm by playing a saved move or pose. Only works when the arm is attached.',
      parameters: {
        type: 'object',
        properties: { name: { type: 'string', enum: moveNames.length ? moveNames : ['Wave'] } },
        required: ['name'],
      },
    },
    {
      type: 'function',
      name: 'set_face',
      description: 'Change the expression on Byte\'s face screen.',
      parameters: {
        type: 'object',
        properties: { mood: { type: 'string', enum: ['normal', 'happy', 'surprised', 'love', 'sleepy'] } },
        required: ['mood'],
      },
    },
  ];
}

async function aiRunTool(name, args) {
  if (name === 'arm_move') return { result: await runMove(String(args.name || '')) };
  if (name === 'set_face') {
    sendToByte({ t: 'mood', mood: args.mood });
    return { result: 'ok' };
  }
  return { error: 'unknown tool' };
}

function aiSetStatus(text, ok) {
  const p = $('pillAi');
  p.textContent = text;
  p.className = 'pill ' + (ok === true ? 'ok' : ok === false ? 'bad' : '');
}

async function aiStart() {
  const key = getSetting('openaiKey', '');
  if (!key) { toast('Add your OpenAI API key in Settings first', 3500); return; }
  const model = getSetting('aiModel', 'gpt-realtime-mini');
  const voice = getSetting('aiVoice', 'marin');
  const instructions = getSetting('aiPersona', DEFAULT_PERSONA);

  $('iConnect').disabled = true;
  aiSetStatus('AI starting…');
  try {
    // A short-lived key for this session, so the real key never goes into the WebRTC setup
    const tokRes = await fetch('https://api.openai.com/v1/realtime/client_secrets', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' },
      body: JSON.stringify({ session: { type: 'realtime', model, instructions, audio: { output: { voice } } } }),
    });
    const tok = await tokRes.json();
    if (!tokRes.ok) throw new Error((tok.error && tok.error.message) || 'HTTP ' + tokRes.status);

    const pc = new RTCPeerConnection();
    AI.pc = pc;
    pc.ontrack = (e) => {
      if (AI.remote) try { AI.remote.src.disconnect(); AI.remote.el.srcObject = null; } catch (err) {}
      AI.remote = streamIntoMixer(e.streams[0], MIX.aiGain);
    };
    AI.micTrack = AI.mic.getAudioTracks()[0].clone();
    AI.micTrack.enabled = false; // push-to-talk
    pc.addTrack(AI.micTrack, new MediaStream([AI.micTrack]));

    const dc = pc.createDataChannel('oai-events');
    AI.dc = dc;
    dc.onopen = () => {
      aiSend({
        type: 'session.update',
        session: {
          type: 'realtime',
          instructions,
          audio: {
            input: {
              turn_detection: null, // push-to-talk: we decide when the visitor has finished
              noise_reduction: { type: 'near_field' },
              transcription: { model: 'gpt-4o-mini-transcribe' },
            },
          },
          tools: aiTools(),
          tool_choice: 'auto',
        },
      });
      AI.ready = true;
      $('ptt').disabled = false;
      $('iStop').disabled = false;
      aiSetStatus('AI on', true);
      aiLog('System', 'AI ready - hold the button to talk.');
    };
    dc.onmessage = (e) => { try { aiEvent(JSON.parse(e.data)); } catch (err) { console.warn(err); } };
    dc.onclose = () => aiStop(true);
    pc.onconnectionstatechange = () => {
      if (['failed', 'closed'].includes(pc.connectionState)) aiStop(true);
    };

    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    const sdpRes = await fetch('https://api.openai.com/v1/realtime/calls', {
      method: 'POST',
      body: offer.sdp,
      headers: { Authorization: 'Bearer ' + tok.value, 'Content-Type': 'application/sdp' },
    });
    if (!sdpRes.ok) throw new Error('Realtime connect failed: HTTP ' + sdpRes.status + ' ' + (await sdpRes.text()).slice(0, 200));
    await pc.setRemoteDescription({ type: 'answer', sdp: await sdpRes.text() });
  } catch (e) {
    aiLog('System', 'Could not start AI: ' + e.message, 'err');
    aiStop(true);
  }
}

function aiStop(quiet) {
  const wasOn = AI.ready;
  AI.ready = false;
  try { AI.dc && AI.dc.close(); } catch (e) {}
  try { AI.pc && AI.pc.close(); } catch (e) {}
  try { AI.micTrack && AI.micTrack.stop(); } catch (e) {}
  AI.pc = AI.dc = AI.micTrack = null;
  $('ptt').disabled = true;
  $('ptt').classList.remove('live');
  $('iStop').disabled = true;
  $('iConnect').disabled = false;
  aiSetStatus('AI off', quiet && wasOn ? false : undefined);
  if (quiet && wasOn) aiLog('System', 'AI disconnected. Tap Start AI to reconnect.', 'err');
}

function aiEvent(ev) {
  switch (ev.type) {
    case 'conversation.item.input_audio_transcription.completed':
      if (ev.transcript && ev.transcript.trim()) aiLog('Visitor', ev.transcript.trim());
      break;
    case 'response.output_audio_transcript.done':
      if (ev.transcript) aiLog('Byte', ev.transcript);
      break;
    case 'response.function_call_arguments.done': {
      let args = {};
      try { args = JSON.parse(ev.arguments || '{}'); } catch (e) {}
      aiLog('Byte', `[${ev.name} ${JSON.stringify(args)}]`);
      aiRunTool(ev.name, args).then((out) => {
        aiSend({ type: 'conversation.item.create', item: { type: 'function_call_output', call_id: ev.call_id, output: JSON.stringify(out) } });
        aiSend({ type: 'response.create' });
      });
      break;
    }
    case 'error':
      if (ev.error && ev.error.code !== 'response_cancel_not_active') aiLog('System', ev.error.message || JSON.stringify(ev.error), 'err');
      break;
  }
}

function pttDown(e) {
  e.preventDefault();
  if (!AI.ready || AI.pttOn) return;
  if (QUIET) { toast('Quiet is on'); return; }
  AI.pttOn = true;
  if (aiSpeaking()) {
    aiSend({ type: 'response.cancel' });
    aiSend({ type: 'output_audio_buffer.clear' });
  }
  aiSend({ type: 'input_audio_buffer.clear' });
  AI.micTrack.enabled = true;
  AI.pttAt = performance.now();
  $('ptt').classList.add('live');
  $('ptt').textContent = 'LISTENING…';
  if (navigator.vibrate) navigator.vibrate(30);
}

function pttUp(e) {
  e && e.preventDefault();
  if (!AI.pttOn) return;
  AI.pttOn = false;
  $('ptt').classList.remove('live');
  $('ptt').textContent = 'HOLD TO TALK';
  const held = performance.now() - AI.pttAt;
  setTimeout(() => { // keep listening a moment so the last word isn't clipped
    if (AI.micTrack) AI.micTrack.enabled = false;
    if (held < 400) { aiSend({ type: 'input_audio_buffer.clear' }); return; }
    aiSend({ type: 'input_audio_buffer.commit' });
    aiSend({ type: 'response.create' });
  }, 300);
}

function setupAi() {
  $('iConnect').onclick = aiStart;
  $('iStop').onclick = () => aiStop(false);
  const ptt = $('ptt');
  ptt.addEventListener('pointerdown', pttDown);
  ['pointerup', 'pointercancel', 'pointerleave'].forEach((ev) => ptt.addEventListener(ev, pttUp));
  ptt.addEventListener('contextmenu', (e) => e.preventDefault());
  const say = () => {
    const text = $('iSay').value.trim();
    if (!text) return;
    if (!AI.ready) return toast('Start the AI first');
    aiSend({ type: 'response.create', response: { instructions: 'Say exactly the following, word for word, and nothing else: ' + text } });
    aiLog('Operator', '(say) ' + text);
    $('iSay').value = '';
  };
  $('iSayBtn').onclick = say;
  $('iSay').addEventListener('keydown', (e) => { if (e.key === 'Enter') say(); });
}

// ===========================================================================
// SPEECH (OpenAI /v1/audio/speech, as in FLEXDROID)
// ===========================================================================
const DEFAULT_VOICE_STYLE = `Voice: a young, excitable robot puppy. Bright and bouncy, full of curiosity.
Tone: cheeky and friendly, a smile in every word, never robotic or monotone.
Pacing: quick and lively, with a little pause before the punchline.
Delivery: playful, like a puppy who just spotted a tennis ball. Never salesy.`;

const CM_DEFAULTS = {
  interval: 25, whenEmpty: 'canned', vision: 'gpt-4o', tts: 'gpt-4o-mini-tts', voice: 'sage', voiceStyle: DEFAULT_VOICE_STYLE,
};
function cmCfg(k) { return getSetting('cm.' + k, CM_DEFAULTS[k]); }

function hashString(s) {
  let h = 5381;
  for (let i = 0; i < s.length; i++) h = ((h * 33) ^ s.charCodeAt(i)) >>> 0;
  return h.toString(36);
}

// Cache key: the same words in a different voice/style must be regenerated
function ttsKey(text) {
  const style = cmCfg('tts').startsWith('tts-1') ? '' : cmCfg('voiceStyle');
  return hashString([cmCfg('tts'), cmCfg('voice'), style, text].join('|'));
}

function apiKey() {
  const k = getSetting('openaiKey', '');
  if (!k) throw new Error('no OpenAI API key - add it in Settings');
  return k;
}

// Returns an MP3 blob. cache=true keeps it on the phone (set lines, canned lines).
async function tts(text, { cache = false } = {}) {
  const id = 'tts-' + ttsKey(text);
  if (cache) {
    const hit = await FileStore.get(id).catch(() => null);
    if (hit) return hit.blob;
  }
  const model = cmCfg('tts');
  const body = { model, voice: cmCfg('voice'), input: text, response_format: 'mp3' };
  if (!model.startsWith('tts-1') && cmCfg('voiceStyle')) body.instructions = cmCfg('voiceStyle');
  const r = await fetch('https://api.openai.com/v1/audio/speech', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + apiKey(), 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!r.ok) throw new Error('speech HTTP ' + r.status + ': ' + (await r.text()).slice(0, 160));
  const blob = await r.blob();
  if (cache) await FileStore.put({ id, kind: 'tts', name: text, blob }).catch(() => {});
  return blob;
}

// Plays speech on Byte's speaker (through the mixer); resolves when finished.
async function playVoice(blob) {
  const buf = await MIX.ctx.decodeAudioData(await blob.arrayBuffer());
  return new Promise((resolve) => {
    const src = MIX.ctx.createBufferSource();
    src.buffer = buf;
    src.connect(MIX.sfxGain);
    MIX.sfxPlaying.add(src);
    src.onended = () => { MIX.sfxPlaying.delete(src); resolve(); };
    src.start();
  });
}

// ===========================================================================
// QUIET switch: stops every sound at once (e.g. while the panel is talking)
// ===========================================================================
let QUIET = getSetting('quiet', false);

function setQuiet(on) {
  QUIET = on;
  setSetting('quiet', on);
  sendToByte({ t: 'quiet', on });
  if (on) {
    stopAllSounds();
    if (MUSIC.el && !MUSIC.el.paused) MUSIC.el.pause();
    if (AI.ready) { aiSend({ type: 'response.cancel' }); aiSend({ type: 'output_audio_buffer.clear' }); }
  }
  renderQuiet();
}

function renderQuiet() {
  const b = $('bQuiet');
  b.classList.toggle('on', QUIET);
  b.textContent = QUIET ? '🤫 QUIET ON - Byte is silent (tap to resume)' : '🤫 Quiet: off';
  cmRender();
}

// ===========================================================================
// SCENE COMMENTARY: camera frame -> vision model -> one line -> speech
// ===========================================================================
const CM = { on: getSetting('cmOn', false), busy: false, nextAt: 0, history: [], emptyTicks: 0 };
let FILE_PROMPT = '', FILE_CANNED = '';

async function loadPromptFiles() {
  try { FILE_PROMPT = (await (await fetch('prompts/commentary_prompt.txt')).text()).trim(); } catch (e) {}
  try { FILE_CANNED = (await (await fetch('prompts/canned_lines.txt')).text()).trim(); } catch (e) {}
}
function cmPrompt() { return getSetting('cm.prompt', '') || FILE_PROMPT; }
function cmCannedText() { return getSetting('cm.canned', '') || FILE_CANNED; }
function cmCanned() {
  return cmCannedText().split('\n').map((s) => s.trim()).filter((s) => s && !s.startsWith('#'));
}

// Backstop for the "never comment on people" rule - the prompt does the real
// work, this catches the odd slip and swaps in a canned line instead.
const BANNED = /\b(wear(s|ing)?|shirts?|t-shirts?|hoodies?|jackets?|dress(es)?|skirts?|hats?|caps?|glasses|sunglasses|hair|beards?|bald|tall|short|old|older|young|younger|age|fat|thin|skinny|pretty|beautiful|handsome|gorgeous|ugly|skin|face|faces|man|men|woman|women|boy|boys|girl|girls|lad(y|ies)|guys?|gentlem[ae]n|kids?|child(ren)?|baby|babies|blonde?|brunette)\b/i;

function lineProblem(text) {
  if (!text) return 'empty';
  if (text.split(/\s+/).length > 25) return 'too long';
  if (BANNED.test(text)) return 'personal remark';
  const norm = (s) => s.toLowerCase().replace(/[^a-z ]/g, '');
  if (CM.history.some((h) => norm(h) === norm(text))) return 'repeat';
  return null;
}

function pickCanned() {
  const lines = cmCanned().filter((l) => !CM.history.slice(-4).includes(l));
  const pool = lines.length ? lines : cmCanned();
  return pool.length ? pool[Math.floor(Math.random() * pool.length)] : null;
}

// Canned line that's already stored as audio - works with no internet
async function cachedCanned() {
  const lines = cmCanned().sort(() => Math.random() - 0.5);
  for (const text of lines) {
    const hit = await FileStore.get('tts-' + ttsKey(text)).catch(() => null);
    if (hit) return { text, blob: hit.blob };
  }
  return null;
}

// --- frames from the Byte phone ---
const frameWaiters = new Map();
let frameSeq = 0;

function requestFrame(timeoutMs = 5000) {
  return new Promise((resolve, reject) => {
    const id = ++frameSeq;
    const timer = setTimeout(() => { frameWaiters.delete(id); reject(new Error('no photo from Byte')); }, timeoutMs);
    frameWaiters.set(id, (m) => {
      clearTimeout(timer);
      if (m.error || !m.jpeg) reject(new Error(m.error || 'empty photo')); else resolve(m);
    });
    if (!sendToByte({ t: 'snap', id })) {
      clearTimeout(timer);
      frameWaiters.delete(id);
      reject(new Error('Byte phone not connected'));
    }
  });
}

function onFrame(msg) {
  const w = frameWaiters.get(msg.id);
  if (w) { frameWaiters.delete(msg.id); w(msg); }
}

function toBase64(buffer) {
  const bytes = new Uint8Array(buffer);
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}

// The photo is only sent to OpenAI and then dropped - never stored or logged.
async function visionLine(jpeg, people) {
  const recent = CM.history.slice(-8);
  const user =
    `People in view right now: ${people}.\n` +
    (recent.length ? `Your recent lines (don't repeat them or say anything too similar):\n${recent.map((l) => '- ' + l).join('\n')}\n` : '') +
    'Say your next line.';
  const r = await fetch('https://api.openai.com/v1/chat/completions', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + apiKey(), 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: cmCfg('vision'),
      max_tokens: 60,
      temperature: 1.0,
      messages: [
        { role: 'system', content: cmPrompt() },
        { role: 'user', content: [
          { type: 'text', text: user },
          { type: 'image_url', image_url: { url: 'data:image/jpeg;base64,' + toBase64(jpeg), detail: 'low' } },
        ] },
      ],
    }),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error('vision HTTP ' + r.status + ': ' + ((j.error && j.error.message) || '').slice(0, 160));
  return String(j.choices[0].message.content || '').trim().replace(/^["'“”‘’]+|["'“”‘’]+$/g, '');
}

async function cmComment(manual) {
  if (CM.busy) return;
  if (QUIET) { if (manual) toast('Quiet is on'); return; }
  if (!byteOnline()) { if (manual) toast('Byte phone not connected'); return; }
  // Never talk over a greeting, a sound, the AI or the operator
  if (!manual && (MIX.voiceSent || BYTE.stats.state === 'SPEAKING' || AI.pttOn)) { CM.nextAt = Date.now() + 5000; return; }

  CM.busy = true;
  let line = null, source = 'ai';
  try {
    const people = BYTE.stats.people || 0;
    if (!manual && people === 0) {
      // Nobody around: no photo (saves cost), maybe a canned call-out every 3rd turn
      CM.emptyTicks++;
      if (cmCfg('whenEmpty') !== 'canned' || CM.emptyTicks % 3 !== 0) { cmStatus('Nobody in view, waiting'); return; }
      line = pickCanned();
      source = 'canned (nobody in view)';
    } else {
      CM.emptyTicks = 0;
      cmStatus('👀 Looking…');
      const frame = await requestFrame();
      const raw = await visionLine(frame.jpeg, frame.people);
      const problem = lineProblem(raw);
      if (problem) {
        console.warn('Commentary line rejected (' + problem + '):', raw);
        line = pickCanned();
        source = 'canned (AI line rejected: ' + problem + ')';
      } else {
        line = raw;
      }
    }
    if (!line) return;
    cmStatus('🗣 Speaking…');
    const blob = await tts(line, { cache: source !== 'ai' });
    if (QUIET) return;
    cmLog(line, source);
    await playVoice(blob);
  } catch (e) {
    // Network / API trouble: fall back to a canned line already on the phone
    console.warn('Commentary failed:', e);
    const fb = QUIET ? null : await cachedCanned();
    if (fb) {
      cmLog(fb.text, 'canned (offline: ' + e.message + ')');
      await playVoice(fb.blob);
    } else {
      cmLog('Could not comment: ' + e.message, 'error');
    }
  } finally {
    CM.busy = false;
    const iv = Math.max(8, +cmCfg('interval') || 25);
    CM.nextAt = Date.now() + iv * 1000 * (0.8 + Math.random() * 0.4); // a bit of variety
    cmStatus();
  }
}

function cmLog(text, source) {
  if (source !== 'error') {
    CM.history.push(text);
    if (CM.history.length > 10) CM.history.shift();
  }
  const log = $('cmLog');
  if (log.firstElementChild && log.firstElementChild.classList.contains('hint')) log.innerHTML = '';
  const d = document.createElement('div');
  d.style.marginBottom = '8px';
  const time = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  d.innerHTML = `<div class="who">${time} · ${esc(source)}</div><div class="${source === 'error' ? 'err' : ''}">${esc(text)}</div>`;
  log.prepend(d);
  while (log.children.length > 20) log.lastChild.remove();
}

let cmStatusText = '';
function cmStatus(text) {
  if (text !== undefined) cmStatusText = text;
  cmRender();
}

function cmRender() {
  const on = $('cmOn');
  if (!on) return;
  on.classList.toggle('on', CM.on);
  on.textContent = 'Commentary: ' + (CM.on ? 'on' : 'off');
  let s;
  if (QUIET) s = 'Paused: Quiet is on.';
  else if (CM.busy) s = cmStatusText;
  else if (!CM.on) s = 'Off. "Comment now" still works.';
  else s = (cmStatusText && cmStatusText.startsWith('Nobody') ? cmStatusText + ' · ' : '') +
    'Next comment in ' + Math.max(0, Math.round((CM.nextAt - Date.now()) / 1000)) + ' s';
  $('cmStatus').textContent = s;
}

function cmTick() {
  if (CM.on && !QUIET && !CM.busy && Date.now() >= CM.nextAt) cmComment(false);
  cmRender();
}

// Generate audio for canned + soundboard lines while there's internet
async function cmPrepareOffline() {
  const texts = [...new Set(cmCanned().concat(pads.filter((p) => p.text).map((p) => p.text)))];
  const status = $('cmPrepareStatus');
  let done = 0, failed = 0;
  $('cmPrepare').disabled = true;
  for (const t of texts) {
    status.textContent = `Preparing ${done + failed + 1} of ${texts.length}…`;
    try { await tts(t, { cache: true }); done++; } catch (e) { failed++; status.textContent = e.message; }
  }
  $('cmPrepare').disabled = false;
  status.textContent = `Ready: ${done} line(s) stored on this phone` + (failed ? `, ${failed} failed (check internet / API key)` : '') + '.';
}

function setupCommentary() {
  $('bQuiet').onclick = () => setQuiet(!QUIET);
  $('cmOn').onclick = () => {
    CM.on = !CM.on;
    setSetting('cmOn', CM.on);
    if (CM.on) CM.nextAt = Date.now() + 3000;
    cmRender();
  };
  $('cmNow').onclick = () => cmComment(true);

  const fill = () => {
    $('cmInterval').value = cmCfg('interval');
    $('cmWhenEmpty').value = cmCfg('whenEmpty');
    $('cmVision').value = cmCfg('vision');
    $('cmTts').value = cmCfg('tts');
    $('cmVoice').value = cmCfg('voice');
    $('cmVoiceStyle').value = cmCfg('voiceStyle');
    $('cmPrompt').value = cmPrompt();
    $('cmCanned').value = cmCannedText();
  };
  $('cmSave').onclick = () => {
    setSetting('cm.interval', Math.max(8, +$('cmInterval').value || 25));
    setSetting('cm.whenEmpty', $('cmWhenEmpty').value);
    setSetting('cm.vision', $('cmVision').value);
    setSetting('cm.tts', $('cmTts').value);
    setSetting('cm.voice', $('cmVoice').value);
    setSetting('cm.voiceStyle', $('cmVoiceStyle').value.trim());
    // Only store the prompt / lines if they differ from the files, so file edits still come through
    const p = $('cmPrompt').value.trim();
    setSetting('cm.prompt', p === FILE_PROMPT ? '' : p);
    const c = $('cmCanned').value.trim();
    setSetting('cm.canned', c === FILE_CANNED ? '' : c);
    padBuffers.clear(); // voice may have changed
    toast('Saved. If you changed the voice, tap "Prepare offline lines" again.', 3500);
  };
  $('cmDefaults').onclick = () => {
    if (!confirm('Reset commentary settings, personality and canned lines to the defaults?')) return;
    ['interval', 'whenEmpty', 'vision', 'tts', 'voice', 'voiceStyle', 'prompt', 'canned'].forEach((k) => {
      try { localStorage.removeItem('byte.cm.' + k); } catch (e) {}
    });
    padBuffers.clear();
    fill();
  };
  $('cmPrepare').onclick = cmPrepareOffline;
  loadPromptFiles().then(fill);
  fill();
  renderQuiet();
  setInterval(cmTick, 1000);
}

// ===========================================================================
// SETTINGS tab
// ===========================================================================
function renderSettings() {
  $('cCode').value = code;
  $('cByteUrl').textContent = new URL('byte.html?code=' + code, location.href).href;
  renderSpeaker();
}

function setupSettings() {
  $('cKey').value = getSetting('openaiKey', '');
  $('cModel').value = getSetting('aiModel', 'gpt-realtime-mini');
  $('cVoice').value = getSetting('aiVoice', 'marin');
  $('cPersona').value = getSetting('aiPersona', DEFAULT_PERSONA);
  $('cSaveAi').onclick = () => {
    setSetting('openaiKey', $('cKey').value.trim());
    setSetting('aiModel', $('cModel').value);
    setSetting('aiVoice', $('cVoice').value);
    setSetting('aiPersona', $('cPersona').value);
    toast(AI.ready ? 'Saved - Stop and Start the AI to apply' : 'Saved');
  };
  $('cResetPersona').onclick = () => { $('cPersona').value = DEFAULT_PERSONA; };
  $('cCodeSave').onclick = () => {
    const c = cleanCode($('cCode').value);
    if (!c) return toast('Code can only use letters and numbers');
    if (c === code) return;
    if (!confirm('Change pairing code? The Byte phone must use the same code.')) return;
    setSetting('code', c);
    const url = new URL(location.href);
    url.searchParams.set('code', c);
    location.href = url.href;
  };
  $('cMonitor').onclick = cycleSpeaker;
  $('bSpeaker').onclick = cycleSpeaker;
  renderSpeaker();
  renderSettings();
}

// ===========================================================================
// Modal sheet
// ===========================================================================
function openSheet(html) { $('sheet').innerHTML = html; $('modal').classList.add('show'); }
function closeSheet() { $('modal').classList.remove('show'); }
$('modal').addEventListener('click', (e) => { if (e.target.id === 'modal') closeSheet(); });

// ===========================================================================
// Start (needs one tap: audio + microphone permission)
// ===========================================================================
async function keepAwake() {
  try {
    if ('wakeLock' in navigator && document.visibilityState === 'visible') await navigator.wakeLock.request('screen');
  } catch (e) {}
}

async function start() {
  initMixer();
  await MIX.ctx.resume();
  try {
    // Asked up front: needed for the AI, and having it also lets Chrome
    // connect to the Byte phone directly over the hotspot.
    AI.mic = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
    });
    AI.mic.getAudioTracks().forEach((t) => { t.enabled = false; });
  } catch (e) {
    toast('No microphone - AI disabled', 4000);
    $('iConnect').disabled = true;
  }
  $('start').classList.add('hide');
  setupLive();
  setupSounds();
  setupMusic();
  setupArm();
  setupAi();
  setupSettings();
  setupCommentary();
  startLink();
  renderLive();
  keepAwake();
  document.addEventListener('visibilitychange', keepAwake);
}

registerServiceWorker();
$('startBtn').onclick = () => start().catch((e) => { console.error(e); toast('Start failed: ' + e.message, 5000); });
window.master = { BYTE, ARM, AI, MIX, MUSIC };
