// Shared by byte.html and master.html (classic script, after vendor/peerjs.min.js).
//
// The two phones find each other through PeerJS's free public signalling
// server (needs internet only to make the first connection), then talk
// directly over WebRTC - on the master phone's hotspot that's phone-to-phone
// over Wi-Fi.
//
//   Byte phone  --data: stats every second-->  Master phone
//               <--data: commands------------
//   Byte phone  --media: camera preview------>  Master phone
//               <--media: mixed audio (AI voice, soundboard, music)
//
// Byte always starts the connection and keeps retrying, so either phone can
// be restarted at any time and they find each other again on their own.

const PEER_PREFIX = 'ki-byte-v1-';
const CODE_ALPHABET = 'abcdefghjkmnpqrstuvwxyz23456789';

function getSetting(key, fallback) {
  try {
    const v = localStorage.getItem('byte.' + key);
    return v === null ? fallback : JSON.parse(v);
  } catch (e) {
    return fallback;
  }
}

function setSetting(key, value) {
  try { localStorage.setItem('byte.' + key, JSON.stringify(value)); } catch (e) {}
}

function cleanCode(code) {
  return String(code || '').trim().toLowerCase().replace(/[^a-z0-9]/g, '');
}

function randomCode() {
  let s = '';
  const buf = new Uint32Array(6);
  crypto.getRandomValues(buf);
  for (const n of buf) s += CODE_ALPHABET[n % CODE_ALPHABET.length];
  return s;
}

// The pairing code links one Byte phone to one master phone. It comes from
// ?code= in the URL (remembered from then on) or from earlier storage.
function pairingCode() {
  const fromUrl = cleanCode(new URL(location.href).searchParams.get('code'));
  if (fromUrl) {
    setSetting('code', fromUrl);
    return fromUrl;
  }
  return cleanCode(getSetting('code', ''));
}

function peerIdFor(role, code) {
  return PEER_PREFIX + code + '-' + role;
}

// Higher-quality Opus for the master -> Byte audio (music + voice):
// stereo, 128 kbps, instead of WebRTC's default ~32 kbps mono voice setting.
function opusHiFi(sdp) {
  const m = sdp.match(/a=rtpmap:(\d+) opus\/48000\/2/i);
  if (!m) return sdp;
  const pt = m[1];
  const extra = 'stereo=1;sprop-stereo=1;maxaveragebitrate=128000;usedtx=0';
  return sdp.replace(new RegExp('a=fmtp:' + pt + ' (.*)'), (line, params) =>
    params.includes('maxaveragebitrate') ? line : 'a=fmtp:' + pt + ' ' + params + ';' + extra);
}

// Small wrapper around a PeerJS Peer that recreates itself after errors.
// onReady(peer) runs each time a fresh peer has registered with the server.
class ResilientPeer {
  constructor(id, { onReady, onStatus } = {}) {
    this.id = id;
    this.onReady = onReady || (() => {});
    this.onStatus = onStatus || (() => {});
    this.peer = null;
    this.destroyed = false;
    this._create();
  }

  _create() {
    if (this.destroyed) return;
    this.onStatus('connecting to signalling server');
    const peer = new Peer(this.id, { debug: 1 });
    this.peer = peer;

    peer.on('open', () => {
      this.onStatus('ready');
      this.onReady(peer);
    });
    peer.on('disconnected', () => {
      // Lost the signalling server only - existing phone-to-phone links
      // keep working. Try to get back on so new connections can be made.
      this.onStatus('signalling server lost - retrying');
      setTimeout(() => {
        if (!peer.destroyed && peer.disconnected) {
          try { peer.reconnect(); } catch (e) {}
        }
      }, 3000);
    });
    peer.on('error', (err) => {
      const type = err && err.type;
      if (type === 'peer-unavailable') return; // the other phone isn't up yet - normal
      this.onStatus('error: ' + (type || err));
      if (['unavailable-id', 'network', 'server-error', 'socket-error', 'socket-closed'].includes(type)) {
        // Usually our previous session's id still being held after a
        // reload, or no internet. Start over in a few seconds.
        this._restart(type === 'unavailable-id' ? 8000 : 5000);
      }
    });
  }

  _restart(delay) {
    const old = this.peer;
    this.peer = null;
    try { old && old.destroy(); } catch (e) {}
    clearTimeout(this._restartTimer);
    this._restartTimer = setTimeout(() => this._create(), delay);
  }
}

// IndexedDB store for sound / music files added on the phone itself, so new
// sounds never need the site to be republished.
const FileStore = {
  _db: null,
  open() {
    if (this._db) return Promise.resolve(this._db);
    return new Promise((resolve, reject) => {
      const req = indexedDB.open('byte-files', 1);
      req.onupgradeneeded = () => req.result.createObjectStore('files', { keyPath: 'id' });
      req.onsuccess = () => { this._db = req.result; resolve(this._db); };
      req.onerror = () => reject(req.error);
    });
  },
  async _tx(mode, fn) {
    const db = await this.open();
    return new Promise((resolve, reject) => {
      const tx = db.transaction('files', mode);
      const result = fn(tx.objectStore('files'));
      tx.oncomplete = () => resolve(result && 'result' in result ? result.result : undefined);
      tx.onerror = () => reject(tx.error);
    });
  },
  all() { return this._tx('readonly', (s) => s.getAll()); },
  get(id) { return this._tx('readonly', (s) => s.get(id)); },
  put(item) { return this._tx('readwrite', (s) => s.put(item)); },
  remove(id) { return this._tx('readwrite', (s) => s.delete(id)); },
};

function registerServiceWorker() {
  if ('serviceWorker' in navigator && window.isSecureContext) {
    navigator.serviceWorker.register('sw.js').catch((e) => console.warn('Service worker not registered:', e));
  }
}
