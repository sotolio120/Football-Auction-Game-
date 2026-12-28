(() => {
  // ../opt/pillowfort/web-kit/platform.ts
  var HOST_STORAGE_TIMEOUT_MS = 2e3;
  var timedOutStorages = /* @__PURE__ */ new WeakSet();
  function getPillowfort() {
    return globalThis.pillowfort;
  }
  function callHostStorage(storage, fn) {
    if (timedOutStorages.has(storage)) {
      return Promise.reject(new Error("Host storage timed out"));
    }
    return new Promise((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        timedOutStorages.add(storage);
        console.warn(
          "[web-kit] host storage timed out; falling back to localStorage for this session."
        );
        reject(new Error("Host storage timed out"));
      }, HOST_STORAGE_TIMEOUT_MS);
      Promise.resolve().then(fn).then(
        (value) => {
          clearTimeout(timer);
          if (!settled) {
            settled = true;
            resolve(value);
          }
        },
        (err) => {
          clearTimeout(timer);
          if (!settled) {
            settled = true;
            reject(err);
          }
        }
      );
    });
  }
  function readLocalStorage(key, defaultValue) {
    try {
      const raw = globalThis.localStorage?.getItem(key);
      if (raw === null || raw === void 0) return defaultValue;
      return JSON.parse(raw);
    } catch {
      return defaultValue;
    }
  }
  function writeLocalStorage(key, value) {
    try {
      if (value === void 0) {
        globalThis.localStorage?.removeItem(key);
        return;
      }
      const serialized = JSON.stringify(value);
      if (serialized !== void 0) {
        globalThis.localStorage?.setItem(key, serialized);
      }
    } catch {
    }
  }
  async function loadState(key, defaultValue) {
    const storage = getPillowfort()?.storage;
    if (storage?.get) {
      try {
        const value = await callHostStorage(
          storage,
          () => storage.get(key, defaultValue)
        );
        return value === null || value === void 0 ? defaultValue : value;
      } catch {
      }
    }
    return readLocalStorage(key, defaultValue);
  }
  async function saveState(key, value) {
    const storage = getPillowfort()?.storage;
    if (storage?.set) {
      try {
        return await callHostStorage(storage, () => storage.set(key, value));
      } catch {
      }
    }
    writeLocalStorage(key, value);
    return value;
  }

  // ../opt/pillowfort/web-kit/audio.ts
  function clamp01(v) {
    return Number.isFinite(v) ? Math.min(1, Math.max(0, v)) : 0;
  }
  async function readSavedMute(key) {
    const val = await loadState(key, null);
    return typeof val === "boolean" ? val : null;
  }
  function writeSavedMute(key, muted) {
    void saveState(key, muted);
  }
  function createAudio(options = {}) {
    let bgmVolume = clamp01(options.bgmVolume ?? 0.5);
    let sfxVolume = clamp01(options.sfxVolume ?? 0.8);
    let muted = Boolean(options.muted ?? false);
    const muteStorageKey = options.muteStorageKey;
    const defaultSfxMinGapMs = Math.max(0, options.defaultSfxMinGapMs ?? 40);
    const now = options.now ?? (() => performance.now());
    let ctx = null;
    let masterGain = null;
    let bgmGain = null;
    let sfxGain = null;
    let disposed = false;
    let muteExplicitlySet = false;
    const rawBytes = /* @__PURE__ */ new Map();
    const decoded = /* @__PURE__ */ new Map();
    const pendingLoads = /* @__PURE__ */ new Map();
    const registeredKeys = /* @__PURE__ */ new Set();
    const pendingDecodes = /* @__PURE__ */ new Map();
    const lastSfxAt = /* @__PURE__ */ new Map();
    let currentBgm = null;
    let pendingBgm = null;
    let loadingBgmKey = null;
    let bgmGeneration = 0;
    if (muteStorageKey) {
      void readSavedMute(muteStorageKey).then((saved) => {
        if (!disposed && !muteExplicitlySet && saved !== null) {
          muted = saved;
          syncGains();
        }
      });
    }
    function syncGains() {
      if (masterGain) masterGain.gain.value = muted ? 0 : 1;
      if (bgmGain) bgmGain.gain.value = bgmVolume;
      if (sfxGain) sfxGain.gain.value = sfxVolume;
    }
    function ensureContext() {
      if (disposed) return null;
      if (ctx) return ctx;
      const ctor = options.createContext ?? (() => {
        const AudioCtx = globalThis.AudioContext ?? globalThis.webkitAudioContext;
        if (!AudioCtx) throw new Error("AudioContext unavailable");
        return new AudioCtx();
      });
      try {
        ctx = ctor();
        masterGain = ctx.createGain();
        bgmGain = ctx.createGain();
        sfxGain = ctx.createGain();
        bgmGain.connect(masterGain);
        sfxGain.connect(masterGain);
        masterGain.connect(ctx.destination);
        syncGains();
        return ctx;
      } catch {
        ctx = null;
        return null;
      }
    }
    async function fetchBytes(url) {
      try {
        const res = await fetch(String(url));
        if (!res.ok) return null;
        return await res.arrayBuffer();
      } catch {
        return null;
      }
    }
    async function resolveBuffer(keyOrUrl) {
      if (disposed) return null;
      const cached = decoded.get(keyOrUrl);
      if (cached) return cached;
      const inflight = pendingDecodes.get(keyOrUrl);
      if (inflight) return inflight;
      const task = (async () => {
        try {
          const pendingLoad = pendingLoads.get(keyOrUrl);
          if (pendingLoad) {
            await pendingLoad;
            if (disposed) return null;
            const afterLoad = decoded.get(keyOrUrl);
            if (afterLoad) return afterLoad;
          }
          const audioCtx = ensureContext();
          if (!audioCtx) return null;
          let bytes = rawBytes.get(keyOrUrl);
          if (!bytes) {
            if (registeredKeys.has(keyOrUrl)) return null;
            const fetched = await fetchBytes(keyOrUrl);
            if (!fetched || disposed) return null;
            bytes = fetched;
          }
          const buf = await audioCtx.decodeAudioData(bytes.slice(0));
          if (disposed) return null;
          rawBytes.delete(keyOrUrl);
          decoded.set(keyOrUrl, buf);
          return buf;
        } catch {
          rawBytes.delete(keyOrUrl);
          return null;
        } finally {
          pendingDecodes.delete(keyOrUrl);
        }
      })();
      pendingDecodes.set(keyOrUrl, task);
      return task;
    }
    function stopBgm(fadeMs = 0) {
      bgmGeneration++;
      pendingBgm = null;
      loadingBgmKey = null;
      if (!currentBgm) return;
      const active = currentBgm;
      currentBgm = null;
      try {
        if (fadeMs > 0 && ctx && active.gain.gain.linearRampToValueAtTime) {
          const t = ctx.currentTime;
          active.gain.gain.cancelScheduledValues?.(t);
          active.gain.gain.setValueAtTime?.(active.gain.gain.value, t);
          active.gain.gain.linearRampToValueAtTime(0, t + fadeMs / 1e3);
          active.source.stop(t + fadeMs / 1e3);
        } else {
          active.source.stop();
        }
      } catch {
      }
    }
    function startBgmNow(key, opts, gen) {
      loadingBgmKey = key;
      void resolveBuffer(key).then((buffer) => {
        if (gen === bgmGeneration && loadingBgmKey === key) {
          loadingBgmKey = null;
        }
        if (disposed || gen !== bgmGeneration || !buffer || !ctx || !bgmGain) {
          return;
        }
        if (ctx.state === "suspended") {
          pendingBgm = { key, opts };
          return;
        }
        const source = ctx.createBufferSource();
        const gain = ctx.createGain();
        const targetVol = clamp01(opts.volume ?? 1);
        source.buffer = buffer;
        source.loop = opts.loop ?? true;
        source.connect(gain);
        gain.connect(bgmGain);
        const fadeMs = Math.max(0, opts.fadeMs ?? 0);
        if (fadeMs > 0 && gain.gain.linearRampToValueAtTime) {
          const t = ctx.currentTime;
          gain.gain.setValueAtTime?.(0, t);
          gain.gain.linearRampToValueAtTime(targetVol, t + fadeMs / 1e3);
        } else {
          gain.gain.value = targetVol;
        }
        source.onended = () => {
          if (currentBgm?.source === source) {
            currentBgm = null;
          }
        };
        source.start();
        currentBgm = { key, source, gain };
      });
    }
    function playBgm(keyOrUrl, opts = {}) {
      if (disposed) return;
      if (currentBgm?.key === keyOrUrl || loadingBgmKey === keyOrUrl) return;
      stopBgm(opts.fadeMs ?? 0);
      const gen = ++bgmGeneration;
      const audioCtx = ensureContext();
      if (!audioCtx || audioCtx.state === "suspended") {
        pendingBgm = { key: keyOrUrl, opts };
        return;
      }
      startBgmNow(keyOrUrl, opts, gen);
    }
    async function unlock() {
      if (disposed) return;
      const audioCtx = ensureContext();
      if (!audioCtx) return;
      if (audioCtx.state === "suspended") {
        try {
          await audioCtx.resume();
        } catch {
          return;
        }
      }
      if (audioCtx.state === "running") {
        abort.abort();
        if (pendingBgm && !disposed) {
          const { key, opts } = pendingBgm;
          pendingBgm = null;
          startBgmNow(key, opts, bgmGeneration);
        }
      }
    }
    const abort = new AbortController();
    const win = globalThis.window;
    if (win?.addEventListener) {
      const onGesture = () => {
        void unlock();
      };
      win.addEventListener("pointerdown", onGesture, { signal: abort.signal });
      win.addEventListener("keydown", onGesture, { signal: abort.signal });
    }
    return {
      get context() {
        return ctx;
      },
      get bgmGain() {
        return bgmGain;
      },
      get sfxGain() {
        return sfxGain;
      },
      unlock,
      async load(tracks) {
        if (disposed) return { loaded: [], failed: Object.keys(tracks) };
        const loaded = [];
        const failed = [];
        await Promise.all(
          Object.entries(tracks).map(([key, url]) => {
            registeredKeys.add(key);
            const task = (async () => {
              const bytes = await fetchBytes(url);
              if (!bytes || disposed) {
                failed.push(key);
                return;
              }
              if (ctx) {
                try {
                  const buf = await ctx.decodeAudioData(bytes.slice(0));
                  if (disposed) {
                    failed.push(key);
                    return;
                  }
                  decoded.set(key, buf);
                  loaded.push(key);
                  return;
                } catch {
                  failed.push(key);
                  return;
                }
              }
              rawBytes.set(key, bytes);
              loaded.push(key);
            })();
            const tracked = task.finally(() => {
              if (pendingLoads.get(key) === tracked) {
                pendingLoads.delete(key);
              }
            });
            pendingLoads.set(key, tracked);
            return tracked;
          })
        );
        return { loaded, failed };
      },
      playBgm,
      stopBgm,
      playSfx(keyOrUrl, opts = {}) {
        if (disposed || muted) return;
        const audioCtx = ensureContext();
        if (!audioCtx || audioCtx.state === "suspended" || !sfxGain) return;
        const minGap = opts.minGapMs ?? defaultSfxMinGapMs;
        const t = now();
        const prev = lastSfxAt.get(keyOrUrl);
        if (minGap > 0 && prev !== void 0 && t - prev < minGap) return;
        lastSfxAt.set(keyOrUrl, t);
        void resolveBuffer(keyOrUrl).then((buffer) => {
          if (disposed || muted || !buffer || !ctx || !sfxGain) return;
          const source = ctx.createBufferSource();
          const gain = ctx.createGain();
          source.buffer = buffer;
          const baseRate = opts.rate ?? 1;
          const jitter = opts.jitter ?? 0;
          if (source.playbackRate) {
            source.playbackRate.value = jitter > 0 ? Math.max(0.25, baseRate + (Math.random() * 2 - 1) * jitter) : baseRate;
          }
          gain.gain.value = clamp01(opts.volume ?? 1);
          source.connect(gain);
          gain.connect(sfxGain);
          source.start();
        });
      },
      setMuted(next) {
        muteExplicitlySet = true;
        muted = Boolean(next);
        syncGains();
        if (muteStorageKey) writeSavedMute(muteStorageKey, muted);
      },
      toggleMute() {
        muteExplicitlySet = true;
        muted = !muted;
        syncGains();
        if (muteStorageKey) writeSavedMute(muteStorageKey, muted);
        return muted;
      },
      isMuted: () => muted,
      setBgmVolume(volume) {
        bgmVolume = clamp01(volume);
        syncGains();
      },
      setSfxVolume(volume) {
        sfxVolume = clamp01(volume);
        syncGains();
      },
      dispose() {
        disposed = true;
        stopBgm();
        abort.abort();
        const toClose = ctx;
        ctx = null;
        masterGain = null;
        bgmGain = null;
        sfxGain = null;
        void toClose?.close?.().catch(() => {
        });
      }
    };
  }

  // src/audio.ts
  var MUTE_KEY = "football_auction_muted_v1";
  var AuctionAudio = class {
    manager;
    bgmLoaded = false;
    bgmStarted = false;
    constructor() {
      this.manager = createAudio({
        bgmVolume: 0.22,
        sfxVolume: 0.72,
        muteStorageKey: MUTE_KEY,
        defaultSfxMinGapMs: 40
      });
    }
    async init() {
      if (this.bgmLoaded) return;
      try {
        const res = await this.manager.load({
          bgm: "assets/audio/bgm_auction.mp3"
        });
        this.bgmLoaded = res.loaded.includes("bgm");
      } catch {
        this.bgmLoaded = false;
      }
    }
    unlockAndStartBgm() {
      this.manager.unlock();
      if (this.bgmLoaded && !this.bgmStarted && !this.manager.isMuted()) {
        this.bgmStarted = true;
        this.manager.playBgm("bgm", { loop: true, volume: 0.2, fadeMs: 900 });
      }
    }
    isMuted() {
      return this.manager.isMuted();
    }
    setMuted(muted) {
      this.manager.setMuted(muted);
      if (!muted) {
        this.unlockAndStartBgm();
      }
    }
    toggleMute() {
      const next = this.manager.toggleMute();
      if (!next) {
        this.unlockAndStartBgm();
      }
      return next;
    }
    getSynthBus() {
      if (this.manager.isMuted()) return null;
      this.manager.unlock();
      const ctx = this.manager.context;
      const out = this.manager.sfxGain;
      if (!ctx || !out || ctx.state === "closed") return null;
      if (ctx.state === "suspended") {
        void ctx.resume();
      }
      return { ctx, out };
    }
    /** Subtle crisp mechanical tick on bid */
    playBidTick(amount) {
      const bus = this.getSynthBus();
      if (!bus) return;
      const { ctx, out } = bus;
      const now = ctx.currentTime;
      const baseFreq = 520 + Math.min(amount, 18) * 28;
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = "triangle";
      osc.frequency.setValueAtTime(baseFreq, now);
      osc.frequency.exponentialRampToValueAtTime(baseFreq * 1.38, now + 0.045);
      gain.gain.setValueAtTime(1e-4, now);
      gain.gain.linearRampToValueAtTime(0.24, now + 5e-3);
      gain.gain.exponentialRampToValueAtTime(1e-4, now + 0.08);
      osc.connect(gain);
      gain.connect(out);
      osc.start(now);
      osc.stop(now + 0.09);
      const hi = ctx.createOscillator();
      const hiGain = ctx.createGain();
      hi.type = "sine";
      hi.frequency.setValueAtTime(baseFreq * 2.5, now);
      hiGain.gain.setValueAtTime(0.09, now);
      hiGain.gain.exponentialRampToValueAtTime(1e-4, now + 0.025);
      hi.connect(hiGain);
      hiGain.connect(out);
      hi.start(now);
      hi.stop(now + 0.03);
    }
    /** Soft low tap on pass */
    playPass() {
      const bus = this.getSynthBus();
      if (!bus) return;
      const { ctx, out } = bus;
      const now = ctx.currentTime;
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = "sine";
      osc.frequency.setValueAtTime(240, now);
      osc.frequency.exponentialRampToValueAtTime(145, now + 0.11);
      gain.gain.setValueAtTime(1e-4, now);
      gain.gain.linearRampToValueAtTime(0.16, now + 0.01);
      gain.gain.exponentialRampToValueAtTime(1e-4, now + 0.13);
      osc.connect(gain);
      gain.connect(out);
      osc.start(now);
      osc.stop(now + 0.14);
    }
    /** Low muted thump / gavel strike on SOLD */
    playSoldGavel() {
      const bus = this.getSynthBus();
      if (!bus) return;
      const { ctx, out } = bus;
      const now = ctx.currentTime;
      const sub = ctx.createOscillator();
      const subGain = ctx.createGain();
      sub.type = "sine";
      sub.frequency.setValueAtTime(140, now);
      sub.frequency.exponentialRampToValueAtTime(48, now + 0.22);
      subGain.gain.setValueAtTime(1e-4, now);
      subGain.gain.linearRampToValueAtTime(0.45, now + 8e-3);
      subGain.gain.exponentialRampToValueAtTime(1e-4, now + 0.28);
      sub.connect(subGain);
      subGain.connect(out);
      sub.start(now);
      sub.stop(now + 0.3);
      const wood = ctx.createOscillator();
      const woodFilter = ctx.createBiquadFilter();
      const woodGain = ctx.createGain();
      wood.type = "triangle";
      wood.frequency.setValueAtTime(340, now);
      wood.frequency.exponentialRampToValueAtTime(120, now + 0.07);
      woodFilter.type = "bandpass";
      woodFilter.frequency.setValueAtTime(420, now);
      woodFilter.Q.setValueAtTime(2.4, now);
      woodGain.gain.setValueAtTime(0.32, now);
      woodGain.gain.exponentialRampToValueAtTime(1e-4, now + 0.09);
      wood.connect(woodFilter);
      woodFilter.connect(woodGain);
      woodGain.connect(out);
      wood.start(now);
      wood.stop(now + 0.1);
    }
    /** Subtle card flip whoosh */
    playCardFlip() {
      const bus = this.getSynthBus();
      if (!bus) return;
      const { ctx, out } = bus;
      const now = ctx.currentTime;
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = "sine";
      osc.frequency.setValueAtTime(310, now);
      osc.frequency.exponentialRampToValueAtTime(590, now + 0.09);
      gain.gain.setValueAtTime(1e-4, now);
      gain.gain.linearRampToValueAtTime(0.08, now + 0.02);
      gain.gain.exponentialRampToValueAtTime(1e-4, now + 0.11);
      osc.connect(gain);
      gain.connect(out);
      osc.start(now);
      osc.stop(now + 0.12);
    }
    /** Subtle urgent tick for last 3 seconds of turn timer */
    playTimerTick() {
      const bus = this.getSynthBus();
      if (!bus) return;
      const { ctx, out } = bus;
      const now = ctx.currentTime;
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = "sine";
      osc.frequency.setValueAtTime(880, now);
      gain.gain.setValueAtTime(0.08, now);
      gain.gain.exponentialRampToValueAtTime(1e-4, now + 0.04);
      osc.connect(gain);
      gain.connect(out);
      osc.start(now);
      osc.stop(now + 0.05);
    }
    /** Brief clean chime on match end */
    playMatchEnd() {
      const bus = this.getSynthBus();
      if (!bus) return;
      const { ctx, out } = bus;
      const now = ctx.currentTime;
      const notes = [523.25, 659.25, 783.99, 1046.5];
      notes.forEach((freq, idx) => {
        const start = now + idx * 0.085;
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        osc.type = "sine";
        osc.frequency.setValueAtTime(freq, start);
        gain.gain.setValueAtTime(1e-4, start);
        gain.gain.linearRampToValueAtTime(0.16, start + 0.015);
        gain.gain.exponentialRampToValueAtTime(1e-4, start + 0.65);
        osc.connect(gain);
        gain.connect(out);
        osc.start(start);
        osc.stop(start + 0.68);
      });
    }
    /** Subtle tactile UI click */
    playUiTap() {
      const bus = this.getSynthBus();
      if (!bus) return;
      const { ctx, out } = bus;
      const now = ctx.currentTime;
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = "sine";
      osc.frequency.setValueAtTime(640, now);
      osc.frequency.exponentialRampToValueAtTime(420, now + 0.028);
      gain.gain.setValueAtTime(0.08, now);
      gain.gain.exponentialRampToValueAtTime(1e-4, now + 0.032);
      osc.connect(gain);
      gain.connect(out);
      osc.start(now);
      osc.stop(now + 0.04);
    }
  };

  // src/players.ts
  var PLAYERS_DB = [
    // ======================== GOALKEEPERS (24) ========================
    { "id": "p001", "name": "Tom\xE1s Ben\xEDtez", "nation": "Argentina", "flag": "\u{1F1E6}\u{1F1F7}", "club": "Pampa Azul CA", "position": "GK", "age": 29, "heightCm": 193, "rating": 91, "stats": { "div": 91, "han": 88, "ref": 93, "pos": 90 }, "image": "" },
    { "id": "p002", "name": "Lukas Lindemann", "nation": "Germany", "flag": "\u{1F1E9}\u{1F1EA}", "club": "Rheinwerk 04", "position": "GK", "age": 31, "heightCm": 194, "rating": 92, "stats": { "div": 90, "han": 92, "ref": 91, "pos": 93 }, "image": "" },
    { "id": "p003", "name": "Rafael Coutinho", "nation": "Brazil", "flag": "\u{1F1E7}\u{1F1F7}", "club": "Bahia Verde FC", "position": "GK", "age": 28, "heightCm": 191, "rating": 90, "stats": { "div": 89, "han": 89, "ref": 91, "pos": 90 }, "image": "" },
    { "id": "p004", "name": "Matteo Bellini", "nation": "Italy", "flag": "\u{1F1EE}\u{1F1F9}", "club": "Aurelia Calcio", "position": "GK", "age": 25, "heightCm": 196, "rating": 90, "stats": { "div": 92, "han": 86, "ref": 92, "pos": 88 }, "image": "" },
    { "id": "p005", "name": "Beno\xEEt Delacroix", "nation": "France", "flag": "\u{1F1EB}\u{1F1F7}", "club": "Montclair Olympique", "position": "GK", "age": 27, "heightCm": 190, "rating": 89, "stats": { "div": 90, "han": 87, "ref": 91, "pos": 88 }, "image": "" },
    { "id": "p006", "name": "Joris Vermeulen", "nation": "Belgium", "flag": "\u{1F1E7}\u{1F1EA}", "club": "Silvercoast FC", "position": "GK", "age": 30, "heightCm": 198, "rating": 91, "stats": { "div": 88, "han": 91, "ref": 92, "pos": 91 }, "image": "" },
    { "id": "p007", "name": "\xC1lvaro Salgado", "nation": "Spain", "flag": "\u{1F1EA}\u{1F1F8}", "club": "Solara SC", "position": "GK", "age": 26, "heightCm": 189, "rating": 87, "stats": { "div": 88, "han": 85, "ref": 89, "pos": 86 }, "image": "" },
    { "id": "p008", "name": "Callum Hargreaves", "nation": "England", "flag": "\u{1F3F4}\u{E0067}\u{E0062}\u{E0065}\u{E006E}\u{E0067}\u{E007F}", "club": "Thames Albion", "position": "GK", "age": 28, "heightCm": 188, "rating": 86, "stats": { "div": 87, "han": 84, "ref": 88, "pos": 85 }, "image": "" },
    { "id": "p009", "name": "Diogo Peixoto", "nation": "Portugal", "flag": "\u{1F1F5}\u{1F1F9}", "club": "Sporting Lusitania", "position": "GK", "age": 24, "heightCm": 187, "rating": 86, "stats": { "div": 87, "han": 84, "ref": 88, "pos": 84 }, "image": "" },
    { "id": "p010", "name": "Tariq El-Mansouri", "nation": "Morocco", "flag": "\u{1F1F2}\u{1F1E6}", "club": "Atlas Maghreb", "position": "GK", "age": 31, "heightCm": 192, "rating": 87, "stats": { "div": 86, "han": 86, "ref": 89, "pos": 87 }, "image": "" },
    { "id": "p011", "name": "Daan Vermeer", "nation": "Netherlands", "flag": "\u{1F1F3}\u{1F1F1}", "club": "Harborview FC", "position": "GK", "age": 23, "heightCm": 193, "rating": 84, "stats": { "div": 85, "han": 82, "ref": 86, "pos": 83 }, "image": "" },
    { "id": "p012", "name": "Luka Kova\u010Devi\u0107", "nation": "Croatia", "flag": "\u{1F1ED}\u{1F1F7}", "club": "Vltava Sporting", "position": "GK", "age": 29, "heightCm": 188, "rating": 85, "stats": { "div": 86, "han": 83, "ref": 88, "pos": 84 }, "image": "" },
    { "id": "p013", "name": "Kamil Kowalczyk", "nation": "Poland", "flag": "\u{1F1F5}\u{1F1F1}", "club": "Alpenverein FC", "position": "GK", "age": 32, "heightCm": 195, "rating": 86, "stats": { "div": 85, "han": 86, "ref": 87, "pos": 86 }, "image": "" },
    { "id": "p014", "name": "Fabian Keller", "nation": "Switzerland", "flag": "\u{1F1E8}\u{1F1ED}", "club": "Alpenverein FC", "position": "GK", "age": 30, "heightCm": 185, "rating": 85, "stats": { "div": 87, "han": 84, "ref": 88, "pos": 85 }, "image": "" },
    { "id": "p015", "name": "Moussa Diagne", "nation": "Senegal", "flag": "\u{1F1F8}\u{1F1F3}", "club": "Savanna Stars", "position": "GK", "age": 29, "heightCm": 194, "rating": 84, "stats": { "div": 85, "han": 83, "ref": 86, "pos": 83 }, "image": "" },
    { "id": "p016", "name": "Henrik Solbakken", "nation": "Denmark", "flag": "\u{1F1E9}\u{1F1F0}", "club": "Nordvik United", "position": "GK", "age": 27, "heightCm": 191, "rating": 83, "stats": { "div": 84, "han": 82, "ref": 85, "pos": 82 }, "image": "" },
    { "id": "p017", "name": "Kenji Takahashi", "nation": "Japan", "flag": "\u{1F1EF}\u{1F1F5}", "club": "Sakura Metro", "position": "GK", "age": 25, "heightCm": 189, "rating": 82, "stats": { "div": 84, "han": 80, "ref": 85, "pos": 81 }, "image": "" },
    { "id": "p018", "name": "Esteban Morales", "nation": "Uruguay", "flag": "\u{1F1FA}\u{1F1FE}", "club": "Tierra Roja", "position": "GK", "age": 28, "heightCm": 190, "rating": 83, "stats": { "div": 83, "han": 82, "ref": 85, "pos": 83 }, "image": "" },
    { "id": "p019", "name": "Caleb Holloway", "nation": "USA", "flag": "\u{1F1FA}\u{1F1F8}", "club": "Crownhall FC", "position": "GK", "age": 27, "heightCm": 191, "rating": 81, "stats": { "div": 82, "han": 80, "ref": 83, "pos": 80 }, "image": "" },
    { "id": "p020", "name": "Rodrigo Castellanos", "nation": "Mexico", "flag": "\u{1F1F2}\u{1F1FD}", "club": "Caldera CF", "position": "GK", "age": 33, "heightCm": 186, "rating": 81, "stats": { "div": 83, "han": 79, "ref": 84, "pos": 81 }, "image": "" },
    { "id": "p021", "name": "Emre Karahan", "nation": "Turkey", "flag": "\u{1F1F9}\u{1F1F7}", "club": "Bosphorus Crest", "position": "GK", "age": 26, "heightCm": 192, "rating": 80, "stats": { "div": 81, "han": 79, "ref": 82, "pos": 79 }, "image": "" },
    { "id": "p022", "name": "Lachlan Vance", "nation": "Australia", "flag": "\u{1F1E6}\u{1F1FA}", "club": "Silvercoast FC", "position": "GK", "age": 29, "heightCm": 188, "rating": 79, "stats": { "div": 80, "han": 78, "ref": 81, "pos": 79 }, "image": "" },
    { "id": "p023", "name": "Chidi Okonkwo", "nation": "Nigeria", "flag": "\u{1F1F3}\u{1F1EC}", "club": "Savanna Stars", "position": "GK", "age": 26, "heightCm": 193, "rating": 79, "stats": { "div": 81, "han": 77, "ref": 82, "pos": 78 }, "image": "" },
    { "id": "p024", "name": "Min-Jae Park", "nation": "South Korea", "flag": "\u{1F1F0}\u{1F1F7}", "club": "Kansai Crest", "position": "GK", "age": 28, "heightCm": 189, "rating": 80, "stats": { "div": 81, "han": 79, "ref": 83, "pos": 79 }, "image": "" },
    // ======================== DEFENDERS (48) ========================
    { "id": "p025", "name": "Bram van der Berg", "nation": "Netherlands", "flag": "\u{1F1F3}\u{1F1F1}", "club": "Ironbridge FC", "position": "DEF", "age": 30, "heightCm": 193, "rating": 92, "stats": { "pac": 80, "sho": 64, "pas": 79, "def": 93 }, "image": "" },
    { "id": "p026", "name": "Nuno Ferreira", "nation": "Portugal", "flag": "\u{1F1F5}\u{1F1F9}", "club": "Sporting Lusitania", "position": "DEF", "age": 27, "heightCm": 187, "rating": 90, "stats": { "pac": 77, "sho": 55, "pas": 78, "def": 91 }, "image": "" },
    { "id": "p027", "name": "\xC9tienne Moreau", "nation": "France", "flag": "\u{1F1EB}\u{1F1F7}", "club": "Montclair Olympique", "position": "DEF", "age": 24, "heightCm": 192, "rating": 90, "stats": { "pac": 85, "sho": 52, "pas": 78, "def": 90 }, "image": "" },
    { "id": "p028", "name": "Lorenzo Conti", "nation": "Italy", "flag": "\u{1F1EE}\u{1F1F9}", "club": "Vespera AC", "position": "DEF", "age": 25, "heightCm": 190, "rating": 89, "stats": { "pac": 79, "sho": 60, "pas": 82, "def": 89 }, "image": "" },
    { "id": "p029", "name": "Cristian Ib\xE1\xF1ez", "nation": "Argentina", "flag": "\u{1F1E6}\u{1F1F7}", "club": "Pampa Azul CA", "position": "DEF", "age": 26, "heightCm": 186, "rating": 88, "stats": { "pac": 81, "sho": 58, "pas": 76, "def": 89 }, "image": "" },
    { "id": "p030", "name": "Mateo Gim\xE9nez", "nation": "Uruguay", "flag": "\u{1F1FA}\u{1F1FE}", "club": "Tierra Roja", "position": "DEF", "age": 25, "heightCm": 188, "rating": 88, "stats": { "pac": 84, "sho": 59, "pas": 75, "def": 88 }, "image": "" },
    { "id": "p031", "name": "Youssef Benali", "nation": "Morocco", "flag": "\u{1F1F2}\u{1F1E6}", "club": "Atlas Maghreb", "position": "DEF", "age": 26, "heightCm": 181, "rating": 88, "stats": { "pac": 93, "sho": 74, "pas": 82, "def": 81 }, "image": "" },
    { "id": "p032", "name": "Gabriel Rocha", "nation": "Brazil", "flag": "\u{1F1E7}\u{1F1F7}", "club": "Bahia Verde FC", "position": "DEF", "age": 27, "heightCm": 188, "rating": 88, "stats": { "pac": 82, "sho": 56, "pas": 77, "def": 89 }, "image": "" },
    { "id": "p033", "name": "Jonas Brandtner", "nation": "Germany", "flag": "\u{1F1E9}\u{1F1EA}", "club": "Rheinwerk 04", "position": "DEF", "age": 29, "heightCm": 190, "rating": 88, "stats": { "pac": 84, "sho": 58, "pas": 75, "def": 88 }, "image": "" },
    { "id": "p034", "name": "Sergio Mendoza", "nation": "Spain", "flag": "\u{1F1EA}\u{1F1F8}", "club": "Castelnova CF", "position": "DEF", "age": 28, "heightCm": 178, "rating": 87, "stats": { "pac": 84, "sho": 68, "pas": 83, "def": 84 }, "image": "" },
    { "id": "p035", "name": "Oliver Beckett", "nation": "England", "flag": "\u{1F3F4}\u{E0067}\u{E0062}\u{E0065}\u{E006E}\u{E0067}\u{E007F}", "club": "Redcrest Athletic", "position": "DEF", "age": 26, "heightCm": 180, "rating": 87, "stats": { "pac": 82, "sho": 73, "pas": 89, "def": 81 }, "image": "" },
    { "id": "p036", "name": "L\xE9o Marchand", "nation": "France", "flag": "\u{1F1EB}\u{1F1F7}", "club": "Port Vellona", "position": "DEF", "age": 27, "heightCm": 184, "rating": 87, "stats": { "pac": 92, "sho": 72, "pas": 80, "def": 82 }, "image": "" },
    { "id": "p037", "name": "Domagoj Horvat", "nation": "Croatia", "flag": "\u{1F1ED}\u{1F1F7}", "club": "Vltava Sporting", "position": "DEF", "age": 23, "heightCm": 186, "rating": 86, "stats": { "pac": 83, "sho": 66, "pas": 80, "def": 86 }, "image": "" },
    { "id": "p038", "name": "Marcus Lindholm", "nation": "Sweden", "flag": "\u{1F1F8}\u{1F1EA}", "club": "Valkyrie BK", "position": "DEF", "age": 28, "heightCm": 189, "rating": 85, "stats": { "pac": 78, "sho": 54, "pas": 76, "def": 86 }, "image": "" },
    { "id": "p039", "name": "Toby Carmichael", "nation": "England", "flag": "\u{1F3F4}\u{E0067}\u{E0062}\u{E0065}\u{E006E}\u{E0067}\u{E007F}", "club": "Thames Albion", "position": "DEF", "age": 25, "heightCm": 187, "rating": 86, "stats": { "pac": 79, "sho": 58, "pas": 81, "def": 86 }, "image": "" },
    { "id": "p040", "name": "Henrique Duarte", "nation": "Brazil", "flag": "\u{1F1E7}\u{1F1F7}", "club": "Solara SC", "position": "DEF", "age": 29, "heightCm": 185, "rating": 86, "stats": { "pac": 81, "sho": 60, "pas": 79, "def": 87 }, "image": "" },
    { "id": "p041", "name": "Pau Navarro", "nation": "Spain", "flag": "\u{1F1EA}\u{1F1F8}", "club": "Solara SC", "position": "DEF", "age": 23, "heightCm": 188, "rating": 85, "stats": { "pac": 78, "sho": 52, "pas": 83, "def": 85 }, "image": "" },
    { "id": "p042", "name": "Sander Bakker", "nation": "Netherlands", "flag": "\u{1F1F3}\u{1F1F1}", "club": "Harborview FC", "position": "DEF", "age": 25, "heightCm": 182, "rating": 85, "stats": { "pac": 89, "sho": 67, "pas": 80, "def": 82 }, "image": "" },
    { "id": "p043", "name": "Aminaou Sylla", "nation": "Senegal", "flag": "\u{1F1F8}\u{1F1F3}", "club": "Savanna Stars", "position": "DEF", "age": 30, "heightCm": 187, "rating": 85, "stats": { "pac": 80, "sho": 55, "pas": 74, "def": 86 }, "image": "" },
    { "id": "p044", "name": "Davide Marchetti", "nation": "Italy", "flag": "\u{1F1EE}\u{1F1F9}", "club": "Aurelia Calcio", "position": "DEF", "age": 27, "heightCm": 179, "rating": 85, "stats": { "pac": 85, "sho": 74, "pas": 84, "def": 80 }, "image": "" },
    { "id": "p045", "name": "Nico Zimmermann", "nation": "Germany", "flag": "\u{1F1E9}\u{1F1EA}", "club": "Rheinwerk 04", "position": "DEF", "age": 24, "heightCm": 191, "rating": 85, "stats": { "pac": 80, "sho": 57, "pas": 81, "def": 85 }, "image": "" },
    { "id": "p046", "name": "Devon Brooks", "nation": "Canada", "flag": "\u{1F1E8}\u{1F1E6}", "club": "Crownhall FC", "position": "DEF", "age": 24, "heightCm": 183, "rating": 85, "stats": { "pac": 94, "sho": 68, "pas": 79, "def": 79 }, "image": "" },
    { "id": "p047", "name": "Tom\xE1s Alarc\xF3n", "nation": "Argentina", "flag": "\u{1F1E6}\u{1F1F7}", "club": "Pampa Azul CA", "position": "DEF", "age": 27, "heightCm": 177, "rating": 84, "stats": { "pac": 84, "sho": 64, "pas": 81, "def": 83 }, "image": "" },
    { "id": "p048", "name": "Tiago Magalh\xE3es", "nation": "Portugal", "flag": "\u{1F1F5}\u{1F1F9}", "club": "Port Vellona", "position": "DEF", "age": 22, "heightCm": 184, "rating": 84, "stats": { "pac": 88, "sho": 66, "pas": 79, "def": 81 }, "image": "" },
    { "id": "p049", "name": "Eirik Haugen", "nation": "Norway", "flag": "\u{1F1F3}\u{1F1F4}", "club": "Boreal IF", "position": "DEF", "age": 26, "heightCm": 188, "rating": 83, "stats": { "pac": 81, "sho": 58, "pas": 76, "def": 84 }, "image": "" },
    { "id": "p050", "name": "Hyeon-Woo Kang", "nation": "South Korea", "flag": "\u{1F1F0}\u{1F1F7}", "club": "Kansai Crest", "position": "DEF", "age": 27, "heightCm": 190, "rating": 85, "stats": { "pac": 83, "sho": 54, "pas": 75, "def": 86 }, "image": "" },
    { "id": "p051", "name": "Haruto Watanabe", "nation": "Japan", "flag": "\u{1F1EF}\u{1F1F5}", "club": "Sakura Metro", "position": "DEF", "age": 25, "heightCm": 186, "rating": 83, "stats": { "pac": 82, "sho": 56, "pas": 79, "def": 83 }, "image": "" },
    { "id": "p052", "name": "Sebasti\xE1n Rold\xE1n", "nation": "Colombia", "flag": "\u{1F1E8}\u{1F1F4}", "club": "Caldera CF", "position": "DEF", "age": 28, "heightCm": 187, "rating": 83, "stats": { "pac": 84, "sho": 57, "pas": 73, "def": 84 }, "image": "" },
    { "id": "p053", "name": "C\xE9dric Janssens", "nation": "Belgium", "flag": "\u{1F1E7}\u{1F1EA}", "club": "Vanguard United", "position": "DEF", "age": 26, "heightCm": 185, "rating": 82, "stats": { "pac": 81, "sho": 58, "pas": 77, "def": 83 }, "image": "" },
    { "id": "p054", "name": "Mikkel Lind", "nation": "Denmark", "flag": "\u{1F1E9}\u{1F1F0}", "club": "Nordvik United", "position": "DEF", "age": 28, "heightCm": 188, "rating": 83, "stats": { "pac": 76, "sho": 54, "pas": 80, "def": 84 }, "image": "" },
    { "id": "p055", "name": "Silvan Moser", "nation": "Switzerland", "flag": "\u{1F1E8}\u{1F1ED}", "club": "Alpenverein FC", "position": "DEF", "age": 28, "heightCm": 187, "rating": 84, "stats": { "pac": 81, "sho": 56, "pas": 79, "def": 84 }, "image": "" },
    { "id": "p056", "name": "Callum MacLeod", "nation": "Scotland", "flag": "\u{1F3F4}\u{E0067}\u{E0062}\u{E0073}\u{E0063}\u{E0074}\u{E007F}", "club": "Emerald Vale FC", "position": "DEF", "age": 29, "heightCm": 178, "rating": 84, "stats": { "pac": 85, "sho": 64, "pas": 83, "def": 81 }, "image": "" },
    { "id": "p057", "name": "Aurelien Girard", "nation": "France", "flag": "\u{1F1EB}\u{1F1F7}", "club": "Montclair Olympique", "position": "DEF", "age": 25, "heightCm": 181, "rating": 84, "stats": { "pac": 86, "sho": 61, "pas": 79, "def": 84 }, "image": "" },
    { "id": "p058", "name": "Piotr Zieli\u0144ski-Kruk", "nation": "Poland", "flag": "\u{1F1F5}\u{1F1F1}", "club": "Vltava Sporting", "position": "DEF", "age": 26, "heightCm": 187, "rating": 81, "stats": { "pac": 80, "sho": 56, "pas": 75, "def": 82 }, "image": "" },
    { "id": "p059", "name": "Tarek Mansour", "nation": "Egypt", "flag": "\u{1F1EA}\u{1F1EC}", "club": "Atlas Maghreb", "position": "DEF", "age": 27, "heightCm": 189, "rating": 81, "stats": { "pac": 79, "sho": 54, "pas": 74, "def": 82 }, "image": "" },
    { "id": "p060", "name": "Oluwaseun Adeyemi", "nation": "Nigeria", "flag": "\u{1F1F3}\u{1F1EC}", "club": "Kestrel Wanderers", "position": "DEF", "age": 25, "heightCm": 184, "rating": 82, "stats": { "pac": 86, "sho": 62, "pas": 75, "def": 81 }, "image": "" },
    { "id": "p061", "name": "Miles Garrison", "nation": "USA", "flag": "\u{1F1FA}\u{1F1F8}", "club": "Crownhall FC", "position": "DEF", "age": 26, "heightCm": 183, "rating": 82, "stats": { "pac": 89, "sho": 63, "pas": 76, "def": 80 }, "image": "" },
    { "id": "p062", "name": "Diego Valenzuela", "nation": "Mexico", "flag": "\u{1F1F2}\u{1F1FD}", "club": "Caldera CF", "position": "DEF", "age": 27, "heightCm": 185, "rating": 81, "stats": { "pac": 79, "sho": 58, "pas": 76, "def": 82 }, "image": "" },
    { "id": "p063", "name": "Kaan Demirta\u015F", "nation": "Turkey", "flag": "\u{1F1F9}\u{1F1F7}", "club": "Bosphorus Crest", "position": "DEF", "age": 25, "heightCm": 186, "rating": 81, "stats": { "pac": 84, "sho": 64, "pas": 78, "def": 80 }, "image": "" },
    { "id": "p064", "name": "Callum Fletcher", "nation": "Australia", "flag": "\u{1F1E6}\u{1F1FA}", "club": "Harborview FC", "position": "DEF", "age": 26, "heightCm": 192, "rating": 80, "stats": { "pac": 74, "sho": 53, "pas": 72, "def": 82 }, "image": "" },
    { "id": "p065", "name": "\xCD\xF1igo Aranda", "nation": "Spain", "flag": "\u{1F1EA}\u{1F1F8}", "club": "Castelnova CF", "position": "DEF", "age": 29, "heightCm": 184, "rating": 82, "stats": { "pac": 78, "sho": 61, "pas": 81, "def": 83 }, "image": "" },
    { "id": "p066", "name": "Marco Ferretti", "nation": "Italy", "flag": "\u{1F1EE}\u{1F1F9}", "club": "Vespera AC", "position": "DEF", "age": 26, "heightCm": 185, "rating": 83, "stats": { "pac": 80, "sho": 58, "pas": 78, "def": 84 }, "image": "" },
    { "id": "p067", "name": "Caio Nascimento", "nation": "Brazil", "flag": "\u{1F1E7}\u{1F1F7}", "club": "Bahia Verde FC", "position": "DEF", "age": 23, "heightCm": 181, "rating": 82, "stats": { "pac": 87, "sho": 65, "pas": 79, "def": 79 }, "image": "" },
    { "id": "p068", "name": "Liam Whitaker", "nation": "England", "flag": "\u{1F3F4}\u{E0067}\u{E0062}\u{E0065}\u{E006E}\u{E0067}\u{E007F}", "club": "Ironbridge FC", "position": "DEF", "age": 24, "heightCm": 186, "rating": 82, "stats": { "pac": 82, "sho": 55, "pas": 77, "def": 83 }, "image": "" },
    { "id": "p069", "name": "Oskar Sj\xF6berg", "nation": "Sweden", "flag": "\u{1F1F8}\u{1F1EA}", "club": "Valkyrie BK", "position": "DEF", "age": 25, "heightCm": 184, "rating": 80, "stats": { "pac": 83, "sho": 60, "pas": 76, "def": 80 }, "image": "" },
    { "id": "p070", "name": "Nadir Belkacem", "nation": "Morocco", "flag": "\u{1F1F2}\u{1F1E6}", "club": "Atlas Maghreb", "position": "DEF", "age": 24, "heightCm": 188, "rating": 81, "stats": { "pac": 80, "sho": 55, "pas": 75, "def": 82 }, "image": "" },
    { "id": "p071", "name": "Rory Campbell", "nation": "Scotland", "flag": "\u{1F3F4}\u{E0067}\u{E0062}\u{E0073}\u{E0063}\u{E0074}\u{E007F}", "club": "Emerald Vale FC", "position": "DEF", "age": 25, "heightCm": 182, "rating": 79, "stats": { "pac": 83, "sho": 61, "pas": 76, "def": 79 }, "image": "" },
    { "id": "p072", "name": "Kojiro Fujimoto", "nation": "Japan", "flag": "\u{1F1EF}\u{1F1F5}", "club": "Kansai Crest", "position": "DEF", "age": 24, "heightCm": 178, "rating": 79, "stats": { "pac": 86, "sho": 60, "pas": 77, "def": 78 }, "image": "" },
    // ======================== MIDFIELDERS (48) ========================
    { "id": "p073", "name": "Adri\xE1n Dom\xEDnguez", "nation": "Spain", "flag": "\u{1F1EA}\u{1F1F8}", "club": "Solara SC", "position": "MID", "age": 27, "heightCm": 190, "rating": 93, "stats": { "pac": 74, "sho": 83, "pas": 91, "def": 88 }, "image": "" },
    { "id": "p074", "name": "Arthur Sterling-Vane", "nation": "England", "flag": "\u{1F3F4}\u{E0067}\u{E0062}\u{E0065}\u{E006E}\u{E0067}\u{E007F}", "club": "Redcrest Athletic", "position": "MID", "age": 22, "heightCm": 186, "rating": 91, "stats": { "pac": 84, "sho": 87, "pas": 86, "def": 79 }, "image": "" },
    { "id": "p075", "name": "Willem De Vries", "nation": "Belgium", "flag": "\u{1F1E7}\u{1F1EA}", "club": "Ironbridge FC", "position": "MID", "age": 31, "heightCm": 181, "rating": 91, "stats": { "pac": 74, "sho": 87, "pas": 94, "def": 66 }, "image": "" },
    { "id": "p076", "name": "Henrik Lindqvist", "nation": "Norway", "flag": "\u{1F1F3}\u{1F1F4}", "club": "Boreal IF", "position": "MID", "age": 26, "heightCm": 178, "rating": 90, "stats": { "pac": 79, "sho": 83, "pas": 91, "def": 69 }, "image": "" },
    { "id": "p077", "name": "Federico Salvatierra", "nation": "Uruguay", "flag": "\u{1F1FA}\u{1F1FE}", "club": "Tierra Roja", "position": "MID", "age": 26, "heightCm": 182, "rating": 90, "stats": { "pac": 89, "sho": 85, "pas": 86, "def": 82 }, "image": "" },
    { "id": "p078", "name": "Florian Reinhardt", "nation": "Germany", "flag": "\u{1F1E9}\u{1F1EA}", "club": "Rheinwerk 04", "position": "MID", "age": 22, "heightCm": 177, "rating": 90, "stats": { "pac": 85, "sho": 84, "pas": 90, "def": 58 }, "image": "" },
    { "id": "p079", "name": "Mateo Vel\xE1zquez", "nation": "Spain", "flag": "\u{1F1EA}\u{1F1F8}", "club": "Castelnova CF", "position": "MID", "age": 23, "heightCm": 174, "rating": 89, "stats": { "pac": 81, "sho": 77, "pas": 90, "def": 74 }, "image": "" },
    { "id": "p080", "name": "Nicol\xF2 Santoro", "nation": "Italy", "flag": "\u{1F1EE}\u{1F1F9}", "club": "Aurelia Calcio", "position": "MID", "age": 27, "heightCm": 175, "rating": 89, "stats": { "pac": 82, "sho": 79, "pas": 88, "def": 81 }, "image": "" },
    { "id": "p081", "name": "Vasco Monteiro", "nation": "Portugal", "flag": "\u{1F1F5}\u{1F1F9}", "club": "Sporting Lusitania", "position": "MID", "age": 29, "heightCm": 179, "rating": 89, "stats": { "pac": 76, "sho": 86, "pas": 90, "def": 71 }, "image": "" },
    { "id": "p082", "name": "Juli\xE1n Pereyra", "nation": "Argentina", "flag": "\u{1F1E6}\u{1F1F7}", "club": "Pampa Azul CA", "position": "MID", "age": 25, "heightCm": 176, "rating": 88, "stats": { "pac": 79, "sho": 82, "pas": 88, "def": 79 }, "image": "" },
    { "id": "p083", "name": "Th\xE9o Delorme", "nation": "France", "flag": "\u{1F1EB}\u{1F1F7}", "club": "Montclair Olympique", "position": "MID", "age": 24, "heightCm": 185, "rating": 88, "stats": { "pac": 83, "sho": 76, "pas": 85, "def": 84 }, "image": "" },
    { "id": "p084", "name": "Ivan Babi\u0107", "nation": "Croatia", "flag": "\u{1F1ED}\u{1F1F7}", "club": "Vltava Sporting", "position": "MID", "age": 33, "heightCm": 173, "rating": 88, "stats": { "pac": 72, "sho": 79, "pas": 92, "def": 73 }, "image": "" },
    { "id": "p085", "name": "Tobias Brandt", "nation": "Germany", "flag": "\u{1F1E9}\u{1F1EA}", "club": "Alpenverein FC", "position": "MID", "age": 23, "heightCm": 183, "rating": 89, "stats": { "pac": 86, "sho": 84, "pas": 87, "def": 62 }, "image": "" },
    { "id": "p086", "name": "Jude Harrison", "nation": "England", "flag": "\u{1F3F4}\u{E0067}\u{E0062}\u{E0065}\u{E006E}\u{E0067}\u{E007F}", "club": "Thames Albion", "position": "MID", "age": 26, "heightCm": 185, "rating": 88, "stats": { "pac": 79, "sho": 75, "pas": 84, "def": 86 }, "image": "" },
    { "id": "p087", "name": "Thiago Oliveira", "nation": "Brazil", "flag": "\u{1F1E7}\u{1F1F7}", "club": "Bahia Verde FC", "position": "MID", "age": 26, "heightCm": 182, "rating": 87, "stats": { "pac": 78, "sho": 78, "pas": 86, "def": 82 }, "image": "" },
    { "id": "p088", "name": "Kasper Halvorsen", "nation": "Denmark", "flag": "\u{1F1E9}\u{1F1F0}", "club": "Nordvik United", "position": "MID", "age": 27, "heightCm": 183, "rating": 85, "stats": { "pac": 76, "sho": 79, "pas": 86, "def": 79 }, "image": "" },
    { "id": "p089", "name": "Stijn Verhoeven", "nation": "Netherlands", "flag": "\u{1F1F3}\u{1F1F1}", "club": "Harborview FC", "position": "MID", "age": 27, "heightCm": 181, "rating": 87, "stats": { "pac": 82, "sho": 73, "pas": 88, "def": 78 }, "image": "" },
    { "id": "p090", "name": "Gon\xE7alo Teixeira", "nation": "Portugal", "flag": "\u{1F1F5}\u{1F1F9}", "club": "Port Vellona", "position": "MID", "age": 24, "heightCm": 173, "rating": 87, "stats": { "pac": 81, "sho": 78, "pas": 88, "def": 76 }, "image": "" },
    { "id": "p091", "name": "Ramiro Esquivel", "nation": "Argentina", "flag": "\u{1F1E6}\u{1F1F7}", "club": "Pampa Azul CA", "position": "MID", "age": 24, "heightCm": 178, "rating": 86, "stats": { "pac": 78, "sho": 79, "pas": 87, "def": 78 }, "image": "" },
    { "id": "p092", "name": "S\xE9bastien Laurent", "nation": "France", "flag": "\u{1F1EB}\u{1F1F7}", "club": "Montclair Olympique", "position": "MID", "age": 26, "heightCm": 182, "rating": 86, "stats": { "pac": 83, "sho": 74, "pas": 84, "def": 83 }, "image": "" },
    { "id": "p093", "name": "Camilo Quintero", "nation": "Colombia", "flag": "\u{1F1E8}\u{1F1F4}", "club": "Caldera CF", "position": "MID", "age": 28, "heightCm": 180, "rating": 85, "stats": { "pac": 77, "sho": 83, "pas": 87, "def": 63 }, "image": "" },
    { "id": "p094", "name": "Azzedine Tahiri", "nation": "Morocco", "flag": "\u{1F1F2}\u{1F1E6}", "club": "Atlas Maghreb", "position": "MID", "age": 25, "heightCm": 182, "rating": 84, "stats": { "pac": 81, "sho": 76, "pas": 85, "def": 75 }, "image": "" },
    { "id": "p095", "name": "Daichi Nakamura", "nation": "Japan", "flag": "\u{1F1EF}\u{1F1F5}", "club": "Sakura Metro", "position": "MID", "age": 24, "heightCm": 174, "rating": 85, "stats": { "pac": 87, "sho": 80, "pas": 84, "def": 58 }, "image": "" },
    { "id": "p096", "name": "Jae-Sung Yoon", "nation": "South Korea", "flag": "\u{1F1F0}\u{1F1F7}", "club": "Kansai Crest", "position": "MID", "age": 25, "heightCm": 175, "rating": 84, "stats": { "pac": 83, "sho": 79, "pas": 86, "def": 62 }, "image": "" },
    { "id": "p097", "name": "Granit Aliu", "nation": "Switzerland", "flag": "\u{1F1E8}\u{1F1ED}", "club": "Alpenverein FC", "position": "MID", "age": 30, "heightCm": 185, "rating": 86, "stats": { "pac": 70, "sho": 80, "pas": 88, "def": 81 }, "image": "" },
    { "id": "p098", "name": "Pape Ndiaye", "nation": "Senegal", "flag": "\u{1F1F8}\u{1F1F3}", "club": "Savanna Stars", "position": "MID", "age": 24, "heightCm": 184, "rating": 84, "stats": { "pac": 84, "sho": 74, "pas": 81, "def": 82 }, "image": "" },
    { "id": "p099", "name": "Arda \xD6zdemir", "nation": "Turkey", "flag": "\u{1F1F9}\u{1F1F7}", "club": "Bosphorus Crest", "position": "MID", "age": 21, "heightCm": 176, "rating": 85, "stats": { "pac": 81, "sho": 82, "pas": 87, "def": 55 }, "image": "" },
    { "id": "p100", "name": "Hakan Kaya", "nation": "Turkey", "flag": "\u{1F1F9}\u{1F1F7}", "club": "Vespera AC", "position": "MID", "age": 29, "heightCm": 178, "rating": 86, "stats": { "pac": 74, "sho": 84, "pas": 89, "def": 76 }, "image": "" },
    { "id": "p101", "name": "Lorenzo Pellegrino", "nation": "Italy", "flag": "\u{1F1EE}\u{1F1F9}", "club": "Vespera AC", "position": "MID", "age": 26, "heightCm": 183, "rating": 85, "stats": { "pac": 80, "sho": 79, "pas": 85, "def": 78 }, "image": "" },
    { "id": "p102", "name": "Kieran Shaw", "nation": "England", "flag": "\u{1F3F4}\u{E0067}\u{E0062}\u{E0065}\u{E006E}\u{E0067}\u{E007F}", "club": "Vanguard United", "position": "MID", "age": 24, "heightCm": 177, "rating": 86, "stats": { "pac": 82, "sho": 85, "pas": 86, "def": 61 }, "image": "" },
    { "id": "p103", "name": "Lucas M\xE9ndez", "nation": "Spain", "flag": "\u{1F1EA}\u{1F1F8}", "club": "Solara SC", "position": "MID", "age": 25, "heightCm": 180, "rating": 85, "stats": { "pac": 79, "sho": 77, "pas": 86, "def": 79 }, "image": "" },
    { "id": "p104", "name": "Viktor Ekstr\xF6m", "nation": "Sweden", "flag": "\u{1F1F8}\u{1F1EA}", "club": "Valkyrie BK", "position": "MID", "age": 25, "heightCm": 184, "rating": 84, "stats": { "pac": 83, "sho": 80, "pas": 84, "def": 68 }, "image": "" },
    { "id": "p105", "name": "Marek Nowak", "nation": "Poland", "flag": "\u{1F1F5}\u{1F1F1}", "club": "Vltava Sporting", "position": "MID", "age": 28, "heightCm": 180, "rating": 83, "stats": { "pac": 78, "sho": 80, "pas": 85, "def": 70 }, "image": "" },
    { "id": "p106", "name": "Callum McAllister", "nation": "Scotland", "flag": "\u{1F3F4}\u{E0067}\u{E0062}\u{E0073}\u{E0063}\u{E0074}\u{E007F}", "club": "Emerald Vale FC", "position": "MID", "age": 27, "heightCm": 186, "rating": 83, "stats": { "pac": 78, "sho": 82, "pas": 80, "def": 79 }, "image": "" },
    { "id": "p107", "name": "Tyler Vance", "nation": "USA", "flag": "\u{1F1FA}\u{1F1F8}", "club": "Crownhall FC", "position": "MID", "age": 25, "heightCm": 181, "rating": 83, "stats": { "pac": 83, "sho": 76, "pas": 82, "def": 79 }, "image": "" },
    { "id": "p108", "name": "H\xE9ctor Lozano", "nation": "Mexico", "flag": "\u{1F1F2}\u{1F1FD}", "club": "Caldera CF", "position": "MID", "age": 26, "heightCm": 179, "rating": 82, "stats": { "pac": 80, "sho": 77, "pas": 83, "def": 77 }, "image": "" },
    { "id": "p109", "name": "Tunde Balogun", "nation": "Nigeria", "flag": "\u{1F1F3}\u{1F1EC}", "club": "Kestrel Wanderers", "position": "MID", "age": 26, "heightCm": 183, "rating": 82, "stats": { "pac": 82, "sho": 73, "pas": 80, "def": 82 }, "image": "" },
    { "id": "p110", "name": "Karim El-Sayed", "nation": "Egypt", "flag": "\u{1F1EA}\u{1F1EC}", "club": "Atlas Maghreb", "position": "MID", "age": 27, "heightCm": 178, "rating": 81, "stats": { "pac": 81, "sho": 76, "pas": 83, "def": 72 }, "image": "" },
    { "id": "p111", "name": "Liam O'Connor", "nation": "Australia", "flag": "\u{1F1E6}\u{1F1FA}", "club": "Silvercoast FC", "position": "MID", "age": 26, "heightCm": 182, "rating": 80, "stats": { "pac": 78, "sho": 75, "pas": 82, "def": 74 }, "image": "" },
    { "id": "p112", "name": "Mathieu Pelletier", "nation": "Canada", "flag": "\u{1F1E8}\u{1F1E6}", "club": "Crownhall FC", "position": "MID", "age": 26, "heightCm": 179, "rating": 81, "stats": { "pac": 80, "sho": 74, "pas": 83, "def": 76 }, "image": "" },
    { "id": "p113", "name": "Rodrigo Baptista", "nation": "Brazil", "flag": "\u{1F1E7}\u{1F1F7}", "club": "Bahia Verde FC", "position": "MID", "age": 25, "heightCm": 177, "rating": 84, "stats": { "pac": 82, "sho": 79, "pas": 85, "def": 74 }, "image": "" },
    { "id": "p114", "name": "Bram Willems", "nation": "Netherlands", "flag": "\u{1F1F3}\u{1F1F1}", "club": "Harborview FC", "position": "MID", "age": 24, "heightCm": 184, "rating": 84, "stats": { "pac": 81, "sho": 78, "pas": 84, "def": 77 }, "image": "" },
    { "id": "p115", "name": "Milo\u0161 Vukovi\u0107", "nation": "Croatia", "flag": "\u{1F1ED}\u{1F1F7}", "club": "Aegean Olympic", "position": "MID", "age": 26, "heightCm": 181, "rating": 83, "stats": { "pac": 79, "sho": 76, "pas": 85, "def": 76 }, "image": "" },
    { "id": "p116", "name": "Jules Beaumont", "nation": "Belgium", "flag": "\u{1F1E7}\u{1F1EA}", "club": "Vanguard United", "position": "MID", "age": 25, "heightCm": 183, "rating": 83, "stats": { "pac": 80, "sho": 77, "pas": 84, "def": 76 }, "image": "" },
    { "id": "p117", "name": "Sander Solheim", "nation": "Norway", "flag": "\u{1F1F3}\u{1F1F4}", "club": "Boreal IF", "position": "MID", "age": 25, "heightCm": 187, "rating": 81, "stats": { "pac": 77, "sho": 74, "pas": 81, "def": 80 }, "image": "" },
    { "id": "p118", "name": "Riku Kobayashi", "nation": "Japan", "flag": "\u{1F1EF}\u{1F1F5}", "club": "Sakura Metro", "position": "MID", "age": 26, "heightCm": 177, "rating": 81, "stats": { "pac": 80, "sho": 75, "pas": 83, "def": 76 }, "image": "" },
    { "id": "p119", "name": "Nicol\xE1s Cabrera", "nation": "Uruguay", "flag": "\u{1F1FA}\u{1F1FE}", "club": "Tierra Roja", "position": "MID", "age": 24, "heightCm": 181, "rating": 82, "stats": { "pac": 81, "sho": 74, "pas": 82, "def": 80 }, "image": "" },
    { "id": "p120", "name": "Elias Lindstr\xF6m", "nation": "Denmark", "flag": "\u{1F1E9}\u{1F1F0}", "club": "Nordvik United", "position": "MID", "age": 24, "heightCm": 180, "rating": 80, "stats": { "pac": 82, "sho": 76, "pas": 81, "def": 69 }, "image": "" },
    // ======================== FORWARDS (40) ========================
    { "id": "p121", "name": "Kylian-Ren\xE9 Chevalier", "nation": "France", "flag": "\u{1F1EB}\u{1F1F7}", "club": "Montclair Olympique", "position": "FWD", "age": 25, "heightCm": 179, "rating": 94, "stats": { "pac": 96, "sho": 92, "pas": 83, "def": 39 }, "image": "" },
    { "id": "p122", "name": "Soren Haldorsen", "nation": "Norway", "flag": "\u{1F1F3}\u{1F1F4}", "club": "Boreal IF", "position": "FWD", "age": 24, "heightCm": 195, "rating": 93, "stats": { "pac": 90, "sho": 94, "pas": 72, "def": 46 }, "image": "" },
    { "id": "p123", "name": "Mateo Santamar\xEDa", "nation": "Argentina", "flag": "\u{1F1E6}\u{1F1F7}", "club": "Pampa Azul CA", "position": "FWD", "age": 27, "heightCm": 175, "rating": 92, "stats": { "pac": 88, "sho": 91, "pas": 90, "def": 42 }, "image": "" },
    { "id": "p124", "name": "Caio Barbosa", "nation": "Brazil", "flag": "\u{1F1E7}\u{1F1F7}", "club": "Bahia Verde FC", "position": "FWD", "age": 24, "heightCm": 176, "rating": 92, "stats": { "pac": 95, "sho": 87, "pas": 84, "def": 36 }, "image": "" },
    { "id": "p125", "name": "Harry Ashworth", "nation": "England", "flag": "\u{1F3F4}\u{E0067}\u{E0062}\u{E0065}\u{E006E}\u{E0067}\u{E007F}", "club": "Redcrest Athletic", "position": "FWD", "age": 29, "heightCm": 188, "rating": 91, "stats": { "pac": 76, "sho": 94, "pas": 86, "def": 50 }, "image": "" },
    { "id": "p126", "name": "Tarek El-Haddad", "nation": "Egypt", "flag": "\u{1F1EA}\u{1F1EC}", "club": "Ironbridge FC", "position": "FWD", "age": 30, "heightCm": 175, "rating": 91, "stats": { "pac": 90, "sho": 90, "pas": 85, "def": 45 }, "image": "" },
    { "id": "p127", "name": "Lautaro Cisneros", "nation": "Argentina", "flag": "\u{1F1E6}\u{1F1F7}", "club": "Vespera AC", "position": "FWD", "age": 26, "heightCm": 177, "rating": 90, "stats": { "pac": 85, "sho": 90, "pas": 78, "def": 52 }, "image": "" },
    { "id": "p128", "name": "Rafael Nogueira", "nation": "Portugal", "flag": "\u{1F1F5}\u{1F1F9}", "club": "Sporting Lusitania", "position": "FWD", "age": 25, "heightCm": 186, "rating": 89, "stats": { "pac": 93, "sho": 85, "pas": 82, "def": 38 }, "image": "" },
    { "id": "p129", "name": "Owen Gallagher", "nation": "England", "flag": "\u{1F3F4}\u{E0067}\u{E0062}\u{E0065}\u{E006E}\u{E0067}\u{E007F}", "club": "Thames Albion", "position": "FWD", "age": 23, "heightCm": 178, "rating": 89, "stats": { "pac": 89, "sho": 86, "pas": 86, "def": 56 }, "image": "" },
    { "id": "p130", "name": "\xC1lvaro Cuevas", "nation": "Spain", "flag": "\u{1F1EA}\u{1F1F8}", "club": "Solara SC", "position": "FWD", "age": 20, "heightCm": 179, "rating": 89, "stats": { "pac": 91, "sho": 84, "pas": 87, "def": 41 }, "image": "" },
    { "id": "p131", "name": "Min-Hyuk Seo", "nation": "South Korea", "flag": "\u{1F1F0}\u{1F1F7}", "club": "Kansai Crest", "position": "FWD", "age": 29, "heightCm": 183, "rating": 89, "stats": { "pac": 89, "sho": 90, "pas": 82, "def": 44 }, "image": "" },
    { "id": "p132", "name": "Victor Adewale", "nation": "Nigeria", "flag": "\u{1F1F3}\u{1F1EC}", "club": "Kestrel Wanderers", "position": "FWD", "age": 25, "heightCm": 186, "rating": 88, "stats": { "pac": 91, "sho": 88, "pas": 71, "def": 43 }, "image": "" },
    { "id": "p133", "name": "Dawid Kowalski", "nation": "Poland", "flag": "\u{1F1F5}\u{1F1F1}", "club": "Alpenverein FC", "position": "FWD", "age": 32, "heightCm": 185, "rating": 89, "stats": { "pac": 77, "sho": 91, "pas": 79, "def": 45 }, "image": "" },
    { "id": "p134", "name": "Luis Fernando Paz", "nation": "Colombia", "flag": "\u{1F1E8}\u{1F1F4}", "club": "Caldera CF", "position": "FWD", "age": 26, "heightCm": 178, "rating": 88, "stats": { "pac": 92, "sho": 84, "pas": 81, "def": 44 }, "image": "" },
    { "id": "p135", "name": "Antoine Roche", "nation": "France", "flag": "\u{1F1EB}\u{1F1F7}", "club": "Port Vellona", "position": "FWD", "age": 27, "heightCm": 177, "rating": 88, "stats": { "pac": 86, "sho": 87, "pas": 86, "def": 54 }, "image": "" },
    { "id": "p136", "name": "Lukas Bergstr\xF6m", "nation": "Sweden", "flag": "\u{1F1F8}\u{1F1EA}", "club": "Valkyrie BK", "position": "FWD", "age": 25, "heightCm": 190, "rating": 88, "stats": { "pac": 88, "sho": 88, "pas": 77, "def": 41 }, "image": "" },
    { "id": "p137", "name": "Dante Rossi", "nation": "Italy", "flag": "\u{1F1EE}\u{1F1F9}", "club": "Aurelia Calcio", "position": "FWD", "age": 25, "heightCm": 178, "rating": 86, "stats": { "pac": 90, "sho": 84, "pas": 80, "def": 46 }, "image": "" },
    { "id": "p138", "name": "Felipe Arantes", "nation": "Brazil", "flag": "\u{1F1E7}\u{1F1F7}", "club": "Castelnova CF", "position": "FWD", "age": 23, "heightCm": 175, "rating": 87, "stats": { "pac": 91, "sho": 85, "pas": 83, "def": 42 }, "image": "" },
    { "id": "p139", "name": "Sadio Diallo", "nation": "Senegal", "flag": "\u{1F1F8}\u{1F1F3}", "club": "Savanna Stars", "position": "FWD", "age": 26, "heightCm": 179, "rating": 86, "stats": { "pac": 90, "sho": 85, "pas": 79, "def": 45 }, "image": "" },
    { "id": "p140", "name": "Thijs Van Dijk-Smit", "nation": "Netherlands", "flag": "\u{1F1F3}\u{1F1F1}", "club": "Harborview FC", "position": "FWD", "age": 25, "heightCm": 188, "rating": 86, "stats": { "pac": 87, "sho": 85, "pas": 80, "def": 44 }, "image": "" },
    { "id": "p141", "name": "Maximilian Koch", "nation": "Germany", "flag": "\u{1F1E9}\u{1F1EA}", "club": "Rheinwerk 04", "position": "FWD", "age": 25, "heightCm": 186, "rating": 86, "stats": { "pac": 85, "sho": 86, "pas": 81, "def": 47 }, "image": "" },
    { "id": "p142", "name": "I\xF1aki Zabala", "nation": "Spain", "flag": "\u{1F1EA}\u{1F1F8}", "club": "Castelnova CF", "position": "FWD", "age": 22, "heightCm": 180, "rating": 86, "stats": { "pac": 93, "sho": 82, "pas": 81, "def": 40 }, "image": "" },
    { "id": "p143", "name": "Romain Deschamps", "nation": "Belgium", "flag": "\u{1F1E7}\u{1F1EA}", "club": "Vanguard United", "position": "FWD", "age": 24, "heightCm": 176, "rating": 86, "stats": { "pac": 93, "sho": 82, "pas": 81, "def": 38 }, "image": "" },
    { "id": "p144", "name": "Darwin Paredes", "nation": "Uruguay", "flag": "\u{1F1FA}\u{1F1FE}", "club": "Tierra Roja", "position": "FWD", "age": 25, "heightCm": 187, "rating": 86, "stats": { "pac": 91, "sho": 85, "pas": 74, "def": 44 }, "image": "" },
    { "id": "p145", "name": "Hakim Ziani", "nation": "Morocco", "flag": "\u{1F1F2}\u{1F1E6}", "club": "Atlas Maghreb", "position": "FWD", "age": 25, "heightCm": 181, "rating": 85, "stats": { "pac": 86, "sho": 84, "pas": 83, "def": 42 }, "image": "" },
    { "id": "p146", "name": "Rasmus Vestergaard", "nation": "Denmark", "flag": "\u{1F1E9}\u{1F1F0}", "club": "Nordvik United", "position": "FWD", "age": 22, "heightCm": 189, "rating": 84, "stats": { "pac": 88, "sho": 84, "pas": 73, "def": 41 }, "image": "" },
    { "id": "p147", "name": "Ren Sato", "nation": "Japan", "flag": "\u{1F1EF}\u{1F1F5}", "club": "Sakura Metro", "position": "FWD", "age": 26, "heightCm": 178, "rating": 85, "stats": { "pac": 91, "sho": 82, "pas": 81, "def": 47 }, "image": "" },
    { "id": "p148", "name": "Christian Vance", "nation": "USA", "flag": "\u{1F1FA}\u{1F1F8}", "club": "Crownhall FC", "position": "FWD", "age": 26, "heightCm": 177, "rating": 85, "stats": { "pac": 88, "sho": 83, "pas": 82, "def": 44 }, "image": "" },
    { "id": "p149", "name": "Santiago Herrera", "nation": "Mexico", "flag": "\u{1F1F2}\u{1F1FD}", "club": "Caldera CF", "position": "FWD", "age": 23, "heightCm": 183, "rating": 84, "stats": { "pac": 84, "sho": 85, "pas": 75, "def": 40 }, "image": "" },
    { "id": "p150", "name": "Noah Tremblay", "nation": "Canada", "flag": "\u{1F1E8}\u{1F1E6}", "club": "Crownhall FC", "position": "FWD", "age": 24, "heightCm": 180, "rating": 85, "stats": { "pac": 87, "sho": 86, "pas": 78, "def": 43 }, "image": "" },
    { "id": "p151", "name": "Kerem Ayd\u0131n", "nation": "Turkey", "flag": "\u{1F1F9}\u{1F1F7}", "club": "Bosphorus Crest", "position": "FWD", "age": 24, "heightCm": 176, "rating": 83, "stats": { "pac": 88, "sho": 82, "pas": 79, "def": 41 }, "image": "" },
    { "id": "p152", "name": "Breel Kaufmann", "nation": "Switzerland", "flag": "\u{1F1E8}\u{1F1ED}", "club": "Alpenverein FC", "position": "FWD", "age": 26, "heightCm": 185, "rating": 83, "stats": { "pac": 87, "sho": 82, "pas": 76, "def": 45 }, "image": "" },
    { "id": "p153", "name": "Ante Kova\u010D", "nation": "Croatia", "flag": "\u{1F1ED}\u{1F1F7}", "club": "Aegean Olympic", "position": "FWD", "age": 27, "heightCm": 184, "rating": 83, "stats": { "pac": 81, "sho": 85, "pas": 79, "def": 43 }, "image": "" },
    { "id": "p154", "name": "Gavin Munro", "nation": "Scotland", "flag": "\u{1F3F4}\u{E0067}\u{E0062}\u{E0073}\u{E0063}\u{E0074}\u{E007F}", "club": "Emerald Vale FC", "position": "FWD", "age": 25, "heightCm": 182, "rating": 81, "stats": { "pac": 85, "sho": 81, "pas": 76, "def": 45 }, "image": "" },
    { "id": "p155", "name": "Jaxon Reid", "nation": "Australia", "flag": "\u{1F1E6}\u{1F1FA}", "club": "Silvercoast FC", "position": "FWD", "age": 23, "heightCm": 181, "rating": 80, "stats": { "pac": 89, "sho": 79, "pas": 75, "def": 42 }, "image": "" },
    { "id": "p156", "name": "Juli\xE1n Benavides", "nation": "Argentina", "flag": "\u{1F1E6}\u{1F1F7}", "club": "Port Vellona", "position": "FWD", "age": 24, "heightCm": 174, "rating": 86, "stats": { "pac": 87, "sho": 85, "pas": 82, "def": 49 }, "image": "" },
    { "id": "p157", "name": "Diogo Tavares", "nation": "Portugal", "flag": "\u{1F1F5}\u{1F1F9}", "club": "Sporting Lusitania", "position": "FWD", "age": 26, "heightCm": 179, "rating": 85, "stats": { "pac": 86, "sho": 85, "pas": 79, "def": 48 }, "image": "" },
    { "id": "p158", "name": "Amadou Ciss\xE9", "nation": "Senegal", "flag": "\u{1F1F8}\u{1F1F3}", "club": "Kestrel Wanderers", "position": "FWD", "age": 23, "heightCm": 184, "rating": 83, "stats": { "pac": 89, "sho": 82, "pas": 74, "def": 43 }, "image": "" },
    { "id": "p159", "name": "Ollie Thornton", "nation": "England", "flag": "\u{1F3F4}\u{E0067}\u{E0062}\u{E0065}\u{E006E}\u{E0067}\u{E007F}", "club": "Ironbridge FC", "position": "FWD", "age": 27, "heightCm": 181, "rating": 85, "stats": { "pac": 86, "sho": 85, "pas": 78, "def": 46 }, "image": "" },
    { "id": "p160", "name": "Hugo Castell\xF3", "nation": "Spain", "flag": "\u{1F1EA}\u{1F1F8}", "club": "Solara SC", "position": "FWD", "age": 25, "heightCm": 183, "rating": 84, "stats": { "pac": 84, "sho": 84, "pas": 79, "def": 44 }, "image": "" }
  ];

  // src/engine.ts
  var INITIAL_BUDGET = 20;
  var SQUAD_SIZE = 6;
  var TOTAL_ROUNDS = 12;
  var TURN_TIMER_SECONDS = 15;
  var ALL_POSITIONS = ["GK", "DEF", "MID", "FWD"];
  function createInitialState() {
    return {
      phase: "start",
      settings: {
        p1Name: "Player 1",
        p2Name: "Player 2",
        timerEnabled: false,
        soundEnabled: true
      },
      deck: [],
      roundIndex: 0,
      openerIndex: 0,
      activePlayer: 0,
      currentBid: 0,
      currentLeader: null,
      passesInRound: 0,
      bidHistory: [],
      selectedIncrement: 1,
      turnTimeLeft: TURN_TIMER_SECONDS,
      managers: [
        { index: 0, name: "Player 1", money: INITIAL_BUDGET, squad: [] },
        { index: 1, name: "Player 2", money: INITIAL_BUDGET, squad: [] }
      ],
      lastSold: null,
      autoFillSummary: null,
      results: null,
      squadsDrawerOpen: false,
      lastMatchIds: /* @__PURE__ */ new Set()
    };
  }
  function shuffle(items) {
    const arr = [...items];
    for (let i = arr.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [arr[i], arr[j]] = [arr[j], arr[i]];
    }
    return arr;
  }
  function pickFromPool(pool, count, avoidIds) {
    const fresh = shuffle(pool.filter((p) => !avoidIds.has(p.id)));
    if (fresh.length >= count) {
      return fresh.slice(0, count);
    }
    const used = shuffle(pool.filter((p) => avoidIds.has(p.id)));
    return [...fresh, ...used].slice(0, count);
  }
  function drawMatchDeck(lastMatchIds) {
    const gks = pickFromPool(
      PLAYERS_DB.filter((p) => p.position === "GK"),
      2,
      lastMatchIds
    );
    const defs = pickFromPool(
      PLAYERS_DB.filter((p) => p.position === "DEF"),
      4,
      lastMatchIds
    );
    const mids = pickFromPool(
      PLAYERS_DB.filter((p) => p.position === "MID"),
      4,
      lastMatchIds
    );
    const fwds = pickFromPool(
      PLAYERS_DB.filter((p) => p.position === "FWD"),
      2,
      lastMatchIds
    );
    return shuffle([...gks, ...defs, ...mids, ...fwds]);
  }
  function getMaxBid(manager) {
    const remainingSlotsAfterThis = Math.max(0, SQUAD_SIZE - manager.squad.length - 1);
    if (manager.squad.length >= SQUAD_SIZE) return 0;
    return Math.max(0, manager.money - remainingSlotsAfterThis);
  }
  function getMinNextBid(state2) {
    return state2.currentBid === 0 ? 1 : state2.currentBid + 1;
  }
  function getCurrentPlayer(state2) {
    return state2.deck[state2.roundIndex] ?? null;
  }
  function getMissingPositions(squad) {
    const present = new Set(squad.map((d) => d.player.position));
    return ALL_POSITIONS.filter((pos) => !present.has(pos));
  }
  function getGkCount(squad) {
    return squad.filter((d) => d.player.position === "GK").length;
  }
  function startNewMatch(state2, settingsPatch) {
    if (settingsPatch) {
      state2.settings = { ...state2.settings, ...settingsPatch };
    }
    const p1 = state2.settings.p1Name.trim() || "Player 1";
    const p2 = state2.settings.p2Name.trim() || "Player 2";
    state2.settings.p1Name = p1;
    state2.settings.p2Name = p2;
    const deck = drawMatchDeck(state2.lastMatchIds);
    state2.lastMatchIds = new Set(deck.map((p) => p.id));
    state2.deck = deck;
    state2.roundIndex = 0;
    state2.openerIndex = 0;
    state2.activePlayer = 0;
    state2.currentBid = 0;
    state2.currentLeader = null;
    state2.passesInRound = 0;
    state2.bidHistory = [];
    state2.selectedIncrement = 1;
    state2.turnTimeLeft = TURN_TIMER_SECONDS;
    state2.managers = [
      { index: 0, name: p1, money: INITIAL_BUDGET, squad: [] },
      { index: 1, name: p2, money: INITIAL_BUDGET, squad: [] }
    ];
    state2.lastSold = null;
    state2.autoFillSummary = null;
    state2.results = null;
    state2.squadsDrawerOpen = false;
    state2.phase = "bidding";
  }
  function getStagedBidAmount(state2) {
    const active = state2.managers[state2.activePlayer];
    const maxBid = getMaxBid(active);
    const raw = state2.currentBid + state2.selectedIncrement;
    return Math.min(raw, maxBid);
  }
  function canPlaceBid(state2, amount) {
    if (state2.phase !== "bidding") return false;
    const active = state2.managers[state2.activePlayer];
    const maxBid = getMaxBid(active);
    const minBid = getMinNextBid(state2);
    const target = amount ?? getStagedBidAmount(state2);
    return target >= minBid && target <= maxBid;
  }
  function placeBid(state2, explicitAmount) {
    if (state2.phase !== "bidding") return false;
    const active = state2.managers[state2.activePlayer];
    const maxBid = getMaxBid(active);
    const minBid = getMinNextBid(state2);
    const target = explicitAmount ?? getStagedBidAmount(state2);
    if (target < minBid || target > maxBid) return false;
    state2.currentBid = target;
    state2.currentLeader = state2.activePlayer;
    state2.passesInRound = 0;
    state2.bidHistory.push({ playerIndex: state2.activePlayer, amount: target });
    state2.activePlayer = state2.activePlayer === 0 ? 1 : 0;
    state2.selectedIncrement = 1;
    state2.turnTimeLeft = TURN_TIMER_SECONDS;
    return true;
  }
  function passTurn(state2) {
    if (state2.phase !== "bidding") return "noop";
    const player = getCurrentPlayer(state2);
    if (!player) return "noop";
    if (state2.currentLeader !== null && state2.currentBid > 0) {
      sellCurrentPlayer(state2, state2.currentLeader, state2.currentBid, false);
      return "sold";
    }
    state2.passesInRound += 1;
    if (state2.passesInRound >= 2) {
      sellCurrentPlayer(state2, state2.openerIndex, 1, true);
      return "sold";
    }
    state2.activePlayer = state2.activePlayer === 0 ? 1 : 0;
    state2.selectedIncrement = 1;
    state2.turnTimeLeft = TURN_TIMER_SECONDS;
    return "passed";
  }
  function sellCurrentPlayer(state2, winnerIndex, price, wasUncontested) {
    const player = getCurrentPlayer(state2);
    if (!player) return;
    const winner = state2.managers[winnerIndex];
    winner.money = Math.max(0, winner.money - price);
    winner.squad.push({
      player,
      pricePaid: price,
      round: state2.roundIndex + 1,
      autoAssigned: false
    });
    state2.lastSold = {
      player,
      winnerIndex,
      price,
      wasUncontested
    };
    state2.phase = "sold";
  }
  function advanceAfterSold(state2) {
    if (state2.phase !== "sold") return;
    const p0Full = state2.managers[0].squad.length >= SQUAD_SIZE;
    const p1Full = state2.managers[1].squad.length >= SQUAD_SIZE;
    if (p0Full && p1Full) {
      state2.results = computeMatchResults(state2.managers);
      state2.phase = "result";
      return;
    }
    if (p0Full || p1Full) {
      const recipientIndex = p0Full ? 1 : 0;
      const recipient = state2.managers[recipientIndex];
      const remaining = state2.deck.slice(state2.roundIndex + 1);
      let r = state2.roundIndex + 2;
      for (const pl of remaining) {
        recipient.money = Math.max(0, recipient.money - 1);
        recipient.squad.push({
          player: pl,
          pricePaid: 1,
          round: r++,
          autoAssigned: true
        });
      }
      state2.roundIndex = TOTAL_ROUNDS - 1;
      state2.autoFillSummary = {
        recipientIndex,
        players: remaining,
        totalCost: remaining.length
      };
      state2.phase = "autofill";
      return;
    }
    state2.roundIndex += 1;
    state2.openerIndex = state2.roundIndex % 2 === 0 ? 0 : 1;
    state2.activePlayer = state2.openerIndex;
    state2.currentBid = 0;
    state2.currentLeader = null;
    state2.passesInRound = 0;
    state2.bidHistory = [];
    state2.selectedIncrement = 1;
    state2.turnTimeLeft = TURN_TIMER_SECONDS;
    state2.lastSold = null;
    state2.phase = "bidding";
  }
  function proceedFromAutoFill(state2) {
    if (state2.phase !== "autofill") return;
    state2.results = computeMatchResults(state2.managers);
    state2.phase = "result";
  }
  function computeTeamBreakdown(manager) {
    const ratings = manager.squad.map((d) => d.player.rating);
    const averageRating = ratings.length > 0 ? ratings.reduce((sum, r) => sum + r, 0) / ratings.length : 0;
    const missingPositions = getMissingPositions(manager.squad);
    const missingPenalty = 4 * missingPositions.length;
    const gkCount = getGkCount(manager.squad);
    const extraGkCount = Math.max(0, gkCount - 1);
    const extraGkPenalty = 3 * extraGkCount;
    const finalScore = averageRating - missingPenalty - extraGkPenalty;
    return {
      managerIndex: manager.index,
      averageRating,
      missingPositions,
      missingPenalty,
      gkCount,
      extraGkCount,
      extraGkPenalty,
      finalScore,
      moneyLeft: manager.money
    };
  }
  function computeMatchResults(managers) {
    const b0 = computeTeamBreakdown(managers[0]);
    const b1 = computeTeamBreakdown(managers[1]);
    let winnerIndex = null;
    let wonByTieBreaker = false;
    const diff = Math.round((b0.finalScore - b1.finalScore) * 1e4);
    if (diff > 0) {
      winnerIndex = 0;
    } else if (diff < 0) {
      winnerIndex = 1;
    } else if (b0.moneyLeft > b1.moneyLeft) {
      winnerIndex = 0;
      wonByTieBreaker = true;
    } else if (b1.moneyLeft > b0.moneyLeft) {
      winnerIndex = 1;
      wonByTieBreaker = true;
    } else {
      winnerIndex = null;
    }
    const allSignings = [
      ...managers[0].squad.map((d) => ({ drafted: d, managerIndex: 0 })),
      ...managers[1].squad.map((d) => ({ drafted: d, managerIndex: 1 }))
    ];
    let bestValue = allSignings[0];
    for (const item of allSignings) {
      const val = item.drafted.player.rating / Math.max(1, item.drafted.pricePaid);
      const bestVal = bestValue.drafted.player.rating / Math.max(1, bestValue.drafted.pricePaid);
      if (val > bestVal || val === bestVal && item.drafted.player.rating > bestValue.drafted.player.rating) {
        bestValue = item;
      }
    }
    let biggestBid = allSignings[0];
    for (const item of allSignings) {
      if (item.drafted.pricePaid > biggestBid.drafted.pricePaid || item.drafted.pricePaid === biggestBid.drafted.pricePaid && item.drafted.player.rating > biggestBid.drafted.player.rating) {
        biggestBid = item;
      }
    }
    let saverIdx = null;
    let saverSubtitle = "Tied";
    let saverDetail = `$${managers[0].money} left each`;
    if (managers[0].money > managers[1].money) {
      saverIdx = 0;
      saverSubtitle = managers[0].name;
      saverDetail = `$${managers[0].money} unspent`;
    } else if (managers[1].money > managers[0].money) {
      saverIdx = 1;
      saverSubtitle = managers[1].name;
      saverDetail = `$${managers[1].money} unspent`;
    }
    const awards = [
      {
        title: "Best Value Signing",
        subtitle: bestValue.drafted.player.name,
        detail: `${bestValue.drafted.player.rating} OVR for $${bestValue.drafted.pricePaid} (${managers[bestValue.managerIndex].name})`,
        managerIndex: bestValue.managerIndex
      },
      {
        title: "Biggest Bid",
        subtitle: biggestBid.drafted.player.name,
        detail: `$${biggestBid.drafted.pricePaid} by ${managers[biggestBid.managerIndex].name}`,
        managerIndex: biggestBid.managerIndex
      },
      {
        title: "Smartest Saver",
        subtitle: saverSubtitle,
        detail: saverDetail,
        managerIndex: saverIdx
      }
    ];
    return {
      breakdowns: [b0, b1],
      winnerIndex,
      wonByTieBreaker,
      awards
    };
  }

  // src/portrait.ts
  var PALETTES = {
    iris: {
      name: "Iris",
      rim: "#EFE3FC",
      accent: "#466FEC",
      jerseyPrimary: "#243C8A",
      jerseySecondary: "#98B2FF",
      numeralColor: "rgba(244, 237, 251, 0.16)"
    },
    lagoon: {
      name: "Lagoon",
      rim: "#F3DCC6",
      accent: "#5BC3CB",
      jerseyPrimary: "#1A5D66",
      jerseySecondary: "#A3D192",
      numeralColor: "rgba(243, 220, 198, 0.16)"
    },
    ember: {
      name: "Ember",
      rim: "#FFB180",
      accent: "#EAAB8A",
      jerseyPrimary: "#6F1A11",
      jerseySecondary: "#FFB180",
      numeralColor: "rgba(255, 177, 128, 0.16)"
    },
    moss: {
      name: "Moss",
      rim: "#E0ECCA",
      accent: "#96CA63",
      jerseyPrimary: "#123D08",
      jerseySecondary: "#96CA63",
      numeralColor: "rgba(224, 236, 202, 0.16)"
    }
  };
  var PALETTE_ORDER = ["iris", "lagoon", "ember", "moss"];
  function getPaletteForRound(roundIndex) {
    return PALETTE_ORDER[roundIndex % PALETTE_ORDER.length];
  }
  function hashId(id) {
    let h = 2166136261;
    for (let i = 0; i < id.length; i++) {
      h ^= id.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    return Math.abs(h);
  }
  function getPlayerInitials(name) {
    const parts = name.trim().split(/\s+/);
    if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
    return (parts[0][0] + parts[parts.length - 1][0]).toUpperCase();
  }
  function getJerseyNumber(player) {
    const h = hashId(player.id);
    if (player.position === "GK") return [1, 12, 13, 23, 30][h % 5];
    if (player.position === "DEF") return [2, 3, 4, 5, 6, 15, 22, 24][h % 8];
    if (player.position === "MID") return [6, 7, 8, 10, 14, 16, 18, 21][h % 8];
    return [7, 9, 10, 11, 17, 19, 20, 27][h % 8];
  }
  function renderPortraitSvg(player, paletteKey) {
    const pal = PALETTES[paletteKey];
    const h = hashId(player.id);
    const initials = getPlayerInitials(player.name);
    const hairStyle = h % 4;
    const stripeStyle = (h >> 2) % 3;
    const uid = `p_${player.id}_${paletteKey}`;
    const isGk = player.position === "GK";
    const headPath = (() => {
      switch (hairStyle) {
        case 0:
          return `<path d="M100 32 C117 32 128 45 128 63 C128 82 116 96 100 96 C84 96 72 82 72 63 C72 45 83 32 100 32 Z" fill="url(#${uid}_skin)"/>
                <path d="M72 58 C72 38 84 28 101 28 C119 28 129 40 128 57 C122 46 112 41 100 41 C87 41 78 46 72 58 Z" fill="#101218"/>`;
        case 1:
          return `<path d="M100 34 C116 34 127 46 127 64 C127 83 116 96 100 96 C84 96 73 83 73 64 C73 46 84 34 100 34 Z" fill="url(#${uid}_skin)"/>
                <path d="M72 56 C70 36 86 22 106 24 C123 26 131 39 128 56 C121 44 108 39 95 41 C84 43 77 48 72 56 Z" fill="#141720"/>`;
        case 2:
          return `<path d="M100 34 C116 34 127 46 127 64 C127 83 115 96 100 96 C85 96 73 83 73 64 C73 46 84 34 100 34 Z" fill="url(#${uid}_skin)"/>
                <path d="M74 52 C73 34 83 25 100 25 C117 25 127 34 126 52 L123 44 C115 39 85 39 77 44 Z" fill="#0E1015"/>`;
        default:
          return `<path d="M100 34 C116 34 127 46 127 64 C127 83 115 96 100 96 C85 96 73 83 73 64 C73 46 84 34 100 34 Z" fill="url(#${uid}_skin)"/>
                <path d="M70 61 C69 36 83 24 102 25 C121 26 132 39 130 61 C124 49 116 42 101 42 C86 42 76 49 70 61 Z" fill="#12141C"/>`;
      }
    })();
    const jerseyPattern = (() => {
      if (stripeStyle === 0) {
        return `<path d="M84 114 L84 252 M116 114 L116 252" stroke="${pal.jerseySecondary}" stroke-width="5" stroke-opacity="0.28"/>`;
      }
      if (stripeStyle === 1) {
        return `<path d="M48 158 L152 128 L152 146 L48 176 Z" fill="${pal.jerseySecondary}" fill-opacity="0.22"/>`;
      }
      return `<path d="M56 142 Q100 162 144 142 L144 156 Q100 176 56 156 Z" fill="${pal.jerseySecondary}" fill-opacity="0.24"/>`;
    })();
    const gkGloves = isGk ? `<g opacity="0.92">
         <rect x="26" y="182" width="24" height="34" rx="10" fill="${pal.jerseySecondary}" stroke="${pal.rim}" stroke-width="1.6"/>
         <rect x="150" y="182" width="24" height="34" rx="10" fill="${pal.jerseySecondary}" stroke="${pal.rim}" stroke-width="1.6"/>
       </g>` : "";
    return `<svg class="card-portrait-svg" viewBox="0 0 200 250" width="200" height="250" aria-hidden="true" focusable="false">
    <defs>
      <linearGradient id="${uid}_skin" x1="0" y1="0" x2="1" y2="1">
        <stop offset="0%" stop-color="#2A2F3D"/>
        <stop offset="55%" stop-color="#191D26"/>
        <stop offset="100%" stop-color="#0D0F14"/>
      </linearGradient>
      <linearGradient id="${uid}_kit" x1="0.15" y1="0" x2="0.85" y2="1">
        <stop offset="0%" stop-color="${pal.jerseyPrimary}"/>
        <stop offset="60%" stop-color="#141822"/>
        <stop offset="100%" stop-color="#090B10"/>
      </linearGradient>
      <filter id="${uid}_rim" x="-12%" y="-12%" width="124%" height="124%">
        <feDropShadow dx="0" dy="0" stdDeviation="3.2" flood-color="${pal.rim}" flood-opacity="0.65"/>
      </filter>
      <clipPath id="${uid}_torsoClip">
        <path d="M44 128 C54 114 73 108 86 106 L100 120 L114 106 C127 108 146 114 156 128 L174 198 L148 206 L142 162 L144 250 L56 250 L58 162 L52 206 L26 198 Z"/>
      </clipPath>
    </defs>

    <g filter="url(#${uid}_rim)">
      <!-- Neck -->
      <path d="M88 89 L112 89 L114 113 L86 113 Z" fill="url(#${uid}_skin)"/>
      <!-- Athletic Torso & Sleeves -->
      <path d="M44 128 C54 114 73 108 86 106 L100 120 L114 106 C127 108 146 114 156 128 L174 198 L148 206 L142 162 L144 250 L56 250 L58 162 L52 206 L26 198 Z"
            fill="url(#${uid}_kit)" stroke="${pal.rim}" stroke-opacity="0.58" stroke-width="1.6"/>
      <!-- Pattern overlay clipped to torso -->
      <g clip-path="url(#${uid}_torsoClip)">
        ${jerseyPattern}
      </g>
      <!-- Collar trim -->
      <path d="M84 107 L100 124 L116 107" fill="none" stroke="${pal.jerseySecondary}" stroke-width="3.2" stroke-linecap="round" stroke-linejoin="round"/>
      <!-- Sleeve cuffs -->
      <path d="M29 194 L52 201" stroke="${pal.jerseySecondary}" stroke-width="3" stroke-linecap="round" stroke-opacity="0.8"/>
      <path d="M171 194 L148 201" stroke="${pal.jerseySecondary}" stroke-width="3" stroke-linecap="round" stroke-opacity="0.8"/>
      ${gkGloves}
      <!-- Head -->
      ${headPath}
      <!-- Subtle specular rim highlight on face edge -->
      <path d="M74 63 C74 47 84 35 99 34" fill="none" stroke="${pal.rim}" stroke-opacity="0.55" stroke-width="1.5" stroke-linecap="round"/>
    </g>

    <!-- Bold geometric jersey initials -->
    <text x="100" y="160" text-anchor="middle" fill="#FFFFFF" fill-opacity="0.94"
          font-family="'PrecisionMono', 'DM Mono', monospace" font-size="27" font-weight="700" letter-spacing="2">
      ${initials}
    </text>
    <line x1="78" y1="170" x2="122" y2="170" stroke="${pal.jerseySecondary}" stroke-width="2" stroke-opacity="0.7" stroke-linecap="round"/>
  </svg>`;
  }
  var NATION_FLAGS = {
    Argentina: `<rect width="32" height="10.7" fill="#75AADB"/><rect y="10.7" width="32" height="10.6" fill="#FFFFFF"/><rect y="21.3" width="32" height="10.7" fill="#75AADB"/><circle cx="16" cy="16" r="3.2" fill="#F6B40E"/>`,
    Brazil: `<rect width="32" height="32" fill="#009B3A"/><polygon points="16,5 28,16 16,27 4,16" fill="#FFDF00"/><circle cx="16" cy="16" r="5" fill="#002776"/>`,
    France: `<rect width="10.7" height="32" fill="#002395"/><rect x="10.7" width="10.6" height="32" fill="#FFFFFF"/><rect x="21.3" width="10.7" height="32" fill="#ED2939"/>`,
    Spain: `<rect width="32" height="8" fill="#AA151B"/><rect y="8" width="32" height="16" fill="#F1BF00"/><rect y="24" width="32" height="8" fill="#AA151B"/>`,
    England: `<rect width="32" height="32" fill="#FFFFFF"/><rect x="13" width="6" height="32" fill="#CF142B"/><rect y="13" width="32" height="6" fill="#CF142B"/>`,
    Germany: `<rect width="32" height="10.7" fill="#111111"/><rect y="10.7" width="32" height="10.6" fill="#DD0000"/><rect y="21.3" width="32" height="10.7" fill="#FFCE00"/>`,
    Italy: `<rect width="10.7" height="32" fill="#009246"/><rect x="10.7" width="10.6" height="32" fill="#FFFFFF"/><rect x="21.3" width="10.7" height="32" fill="#CE2B37"/>`,
    Portugal: `<rect width="13" height="32" fill="#006600"/><rect x="13" width="19" height="32" fill="#FF0000"/><circle cx="13" cy="16" r="4.5" fill="#FFCC00"/>`,
    Netherlands: `<rect width="32" height="10.7" fill="#AE1C28"/><rect y="10.7" width="32" height="10.6" fill="#FFFFFF"/><rect y="21.3" width="32" height="10.7" fill="#21468B"/>`,
    Belgium: `<rect width="10.7" height="32" fill="#111111"/><rect x="10.7" width="10.6" height="32" fill="#FDDA24"/><rect x="21.3" width="10.7" height="32" fill="#EF3340"/>`,
    Croatia: `<rect width="32" height="10.7" fill="#FF0000"/><rect y="10.7" width="32" height="10.6" fill="#FFFFFF"/><rect y="21.3" width="32" height="10.7" fill="#171796"/><rect x="12" y="11" width="8" height="9" fill="#FF0000"/>`,
    Uruguay: `<rect width="32" height="32" fill="#FFFFFF"/><rect y="4" width="32" height="4" fill="#0038A8"/><rect y="12" width="32" height="4" fill="#0038A8"/><rect y="20" width="32" height="4" fill="#0038A8"/><rect y="28" width="32" height="4" fill="#0038A8"/><rect width="14" height="14" fill="#FFFFFF"/><circle cx="7" cy="7" r="3.5" fill="#FCD116"/>`,
    Colombia: `<rect width="32" height="16" fill="#FCD116"/><rect y="16" width="32" height="8" fill="#003893"/><rect y="24" width="32" height="8" fill="#CE1126"/>`,
    Morocco: `<rect width="32" height="32" fill="#C1272D"/><circle cx="16" cy="16" r="5" fill="none" stroke="#006233" stroke-width="2.2"/>`,
    Senegal: `<rect width="10.7" height="32" fill="#00853F"/><rect x="10.7" width="10.6" height="32" fill="#FDEF42"/><rect x="21.3" width="10.7" height="32" fill="#E31B23"/><circle cx="16" cy="16" r="2.8" fill="#00853F"/>`,
    Nigeria: `<rect width="10.7" height="32" fill="#008751"/><rect x="10.7" width="10.6" height="32" fill="#FFFFFF"/><rect x="21.3" width="10.7" height="32" fill="#008751"/>`,
    Egypt: `<rect width="32" height="10.7" fill="#CE1126"/><rect y="10.7" width="32" height="10.6" fill="#FFFFFF"/><rect y="21.3" width="32" height="10.7" fill="#111111"/><circle cx="16" cy="16" r="2.5" fill="#C09300"/>`,
    Japan: `<rect width="32" height="32" fill="#FFFFFF"/><circle cx="16" cy="16" r="7.5" fill="#BC002D"/>`,
    "South Korea": `<rect width="32" height="32" fill="#FFFFFF"/><circle cx="16" cy="16" r="7" fill="#CD2E3A"/><path d="M9 16 A7 7 0 0 0 23 16 Z" fill="#0047A0"/>`,
    Norway: `<rect width="32" height="32" fill="#BA0C2F"/><rect x="9" width="7" height="32" fill="#FFFFFF"/><rect y="12.5" width="32" height="7" fill="#FFFFFF"/><rect x="10.8" width="3.4" height="32" fill="#00205B"/><rect y="14.3" width="32" height="3.4" fill="#00205B"/>`,
    Sweden: `<rect width="32" height="32" fill="#006AA7"/><rect x="9.5" width="5" height="32" fill="#FECC00"/><rect y="13.5" width="32" height="5" fill="#FECC00"/>`,
    Denmark: `<rect width="32" height="32" fill="#C60C30"/><rect x="9.5" width="5" height="32" fill="#FFFFFF"/><rect y="13.5" width="32" height="5" fill="#FFFFFF"/>`,
    Switzerland: `<rect width="32" height="32" fill="#D52B1E"/><rect x="13" y="7" width="6" height="18" fill="#FFFFFF"/><rect x="7" y="13" width="18" height="6" fill="#FFFFFF"/>`,
    Poland: `<rect width="32" height="16" fill="#FFFFFF"/><rect y="16" width="32" height="16" fill="#DC143C"/>`,
    USA: `<rect width="32" height="32" fill="#B22234"/><rect y="4.5" width="32" height="3.5" fill="#FFFFFF"/><rect y="11.5" width="32" height="3.5" fill="#FFFFFF"/><rect y="18.5" width="32" height="3.5" fill="#FFFFFF"/><rect y="25.5" width="32" height="3.5" fill="#FFFFFF"/><rect width="15" height="16" fill="#3C3B6E"/>`,
    Mexico: `<rect width="10.7" height="32" fill="#006847"/><rect x="10.7" width="10.6" height="32" fill="#FFFFFF"/><rect x="21.3" width="10.7" height="32" fill="#CE1126"/><circle cx="16" cy="16" r="2.6" fill="#8B5A2B"/>`,
    Canada: `<rect width="8" height="32" fill="#FF0000"/><rect x="8" width="16" height="32" fill="#FFFFFF"/><rect x="24" width="8" height="32" fill="#FF0000"/><polygon points="16,9 19,15 16,22 13,15" fill="#FF0000"/>`,
    Australia: `<rect width="32" height="32" fill="#00008B"/><rect width="16" height="16" fill="#012169"/><rect x="6.5" width="3" height="16" fill="#FFFFFF"/><rect y="6.5" width="16" height="3" fill="#FFFFFF"/><rect x="7.2" width="1.6" height="16" fill="#C8102E"/><rect y="7.2" width="16" height="1.6" fill="#C8102E"/><circle cx="24" cy="11" r="2" fill="#FFFFFF"/><circle cx="22" cy="23" r="2.4" fill="#FFFFFF"/>`,
    Turkey: `<rect width="32" height="32" fill="#E30A17"/><circle cx="14.5" cy="16" r="6" fill="#FFFFFF"/><circle cx="16.2" cy="16" r="4.8" fill="#E30A17"/><circle cx="20.5" cy="16" r="1.8" fill="#FFFFFF"/>`,
    Scotland: `<rect width="32" height="32" fill="#005EB8"/><line x1="0" y1="0" x2="32" y2="32" stroke="#FFFFFF" stroke-width="5"/><line x1="32" y1="0" x2="0" y2="32" stroke="#FFFFFF" stroke-width="5"/>`
  };
  function renderFlagSvg(nation) {
    const inner = NATION_FLAGS[nation] ?? `<rect width="32" height="16" fill="#50BCFF"/><rect y="16" width="32" height="16" fill="#FFB180"/>`;
    return `<svg class="flag-svg" viewBox="0 0 32 32" width="32" height="32" aria-hidden="true">${inner}</svg>`;
  }

  // src/ui.ts
  function escapeHtml(text) {
    return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
  }
  function formatNameWithSurnameEmphasis(fullName) {
    const parts = fullName.trim().split(/\s+/);
    if (parts.length <= 1) {
      return `<strong class="surname">${escapeHtml(fullName)}</strong>`;
    }
    const surname = parts.pop();
    const given = parts.join(" ");
    return `<span class="given-name">${escapeHtml(given)}</span> <strong class="surname">${escapeHtml(surname)}</strong>`;
  }
  function formatHeight(cm) {
    return `${cm}cm (${(cm / 100).toFixed(2)}m)`;
  }
  function posShort(pos) {
    switch (pos) {
      case "GK":
        return "GK";
      case "DEF":
        return "DF";
      case "MID":
        return "MD";
      case "FWD":
        return "FW";
    }
  }
  function renderCardStats(player) {
    if (player.position === "GK") {
      const s2 = player.stats;
      const cols2 = [
        ["DIV", s2.div],
        ["HAN", s2.han],
        ["REF", s2.ref],
        ["POS", s2.pos]
      ];
      return cols2.map(
        ([label, val]) => `
        <div class="stat-col">
          <span class="stat-label">${label}</span>
          <span class="stat-val tabular">${val}</span>
        </div>`
      ).join("");
    }
    const s = player.stats;
    const cols = [
      ["PAC", s.pac],
      ["SHO", s.sho],
      ["PAS", s.pas],
      ["DEF", s.def]
    ];
    return cols.map(
      ([label, val]) => `
      <div class="stat-col">
        <span class="stat-label">${label}</span>
        <span class="stat-val tabular">${val}</span>
      </div>`
    ).join("");
  }
  function renderSpeakerIcon(muted) {
    if (muted) {
      return `<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
      <polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"></polygon>
      <line x1="23" y1="9" x2="17" y2="15"></line>
      <line x1="17" y1="9" x2="23" y2="15"></line>
    </svg>`;
    }
    return `<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
    <polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"></polygon>
    <path d="M15.54 8.46a5 5 0 0 1 0 7.07"></path>
    <path d="M19.07 4.93a10 10 0 0 1 0 14.14"></path>
  </svg>`;
  }
  var AuctionUI = class {
    root;
    cb;
    lastRenderedRound = -1;
    lastRenderedBid = -1;
    lastRenderedPhase = "";
    resultAnimRaf = 0;
    constructor(root, callbacks) {
      this.root = root;
      this.cb = callbacks;
    }
    render(state2, isMuted) {
      const phaseChanged = state2.phase !== this.lastRenderedPhase;
      const roundChanged = state2.roundIndex !== this.lastRenderedRound;
      const bidChanged = state2.currentBid !== this.lastRenderedBid;
      if (this.resultAnimRaf && state2.phase !== "result") {
        cancelAnimationFrame(this.resultAnimRaf);
        this.resultAnimRaf = 0;
      }
      if (state2.phase === "start") {
        this.renderStartScreen(state2, isMuted);
      } else if (state2.phase === "bidding" || state2.phase === "sold") {
        this.renderAuctionScreen(state2, isMuted, roundChanged || phaseChanged, bidChanged);
      } else if (state2.phase === "autofill") {
        this.renderAutoFillScreen(state2, isMuted);
      } else if (state2.phase === "result") {
        this.renderResultScreen(state2, isMuted, phaseChanged);
      }
      this.lastRenderedPhase = state2.phase;
      this.lastRenderedRound = state2.roundIndex;
      this.lastRenderedBid = state2.currentBid;
    }
    /** Updates just the countdown timer display without rebuilding the DOM */
    updateTimerDisplay(state2) {
      const el = this.root.querySelector("[data-timer-val]");
      const bar = this.root.querySelector("[data-timer-bar]");
      if (el) {
        const secs = Math.max(0, Math.ceil(state2.turnTimeLeft));
        el.textContent = `${secs}s`;
        el.classList.toggle("timer-urgent", secs <= 3);
      }
      if (bar) {
        const pct = Math.max(0, Math.min(100, state2.turnTimeLeft / TURN_TIMER_SECONDS * 100));
        bar.style.width = `${pct}%`;
      }
    }
    renderStartScreen(state2, isMuted) {
      const soundOn = !isMuted && state2.settings.soundEnabled;
      this.root.innerHTML = `
      <main class="app-shell start-shell">
        <div class="ambient-glow" aria-hidden="true"></div>
        <section class="start-frame glass-panel">
          <div class="start-badge mono">2-PLAYER SHARED DEVICE</div>
          <h1 class="start-title display">FOOTBALL<br/>AUCTION</h1>

          <div class="start-rules">
            <p>Draft a 6-player international squad from 12 hidden cards with a <span class="tabular">$20</span> budget each.</p>
            <p>Outbid your rival or pass \u2014 always keep <span class="tabular">$1</span> per remaining empty squad slot.</p>
            <p>Cover GK, DEF, MID &amp; FWD to avoid <span class="tabular">-4</span> missing-role or <span class="tabular">-3</span> extra-GK penalties.</p>
          </div>

          <div class="name-inputs">
            <label class="input-group">
              <span class="input-label">
                <span class="player-dot p1-bg"></span>
                <span>Player 1</span>
              </span>
              <input id="p1-name-input" class="pill-input p1-focus" type="text" maxlength="16"
                     value="${escapeHtml(state2.settings.p1Name)}" placeholder="Player 1" autocomplete="off" />
            </label>
            <label class="input-group">
              <span class="input-label">
                <span class="player-dot p2-bg"></span>
                <span>Player 2</span>
              </span>
              <input id="p2-name-input" class="pill-input p2-focus" type="text" maxlength="16"
                     value="${escapeHtml(state2.settings.p2Name)}" placeholder="Player 2" autocomplete="off" />
            </label>
          </div>

          <div class="toggle-list">
            <label class="toggle-row" for="toggle-timer">
              <span class="toggle-text">Turn Timer (15s)</span>
              <span class="switch">
                <input id="toggle-timer" type="checkbox" ${state2.settings.timerEnabled ? "checked" : ""} />
                <span class="switch-track"></span>
              </span>
            </label>
            <label class="toggle-row" for="toggle-sound">
              <span class="toggle-text">Sound Effects</span>
              <span class="switch">
                <input id="toggle-sound" type="checkbox" ${soundOn ? "checked" : ""} />
                <span class="switch-track"></span>
              </span>
            </label>
          </div>

          <button id="btn-start-auction" class="btn-signal full-width" type="button">
            Start auction
          </button>
        </section>
      </main>
    `;
      const p1Input = this.root.querySelector("#p1-name-input");
      const p2Input = this.root.querySelector("#p2-name-input");
      const timerInput = this.root.querySelector("#toggle-timer");
      const soundInput = this.root.querySelector("#toggle-sound");
      const startBtn = this.root.querySelector("#btn-start-auction");
      soundInput.addEventListener("change", () => {
        this.cb.onToggleStartSound(soundInput.checked);
      });
      startBtn.addEventListener("click", () => {
        this.cb.onStartAuction(
          p1Input.value.trim() || "Player 1",
          p2Input.value.trim() || "Player 2",
          timerInput.checked,
          soundInput.checked
        );
      });
    }
    renderBudgetPanel(manager, isActive, isWinnerTarget, showTimer, timeLeft) {
      const colorClass = manager.index === 0 ? "p1" : "p2";
      const dots = Array.from({ length: SQUAD_SIZE }, (_, idx) => {
        const drafted = manager.squad[idx];
        if (drafted) {
          return `<span class="squad-dot filled ${colorClass}-filled mono" title="${escapeHtml(drafted.player.name)} (${drafted.player.position})">${posShort(drafted.player.position)}</span>`;
        }
        return `<span class="squad-dot empty" aria-label="Empty slot"></span>`;
      }).join("");
      const timerMarkup = isActive && showTimer ? `<div class="panel-timer-wrap">
             <span class="panel-timer-val mono tabular ${Math.ceil(timeLeft) <= 3 ? "timer-urgent" : ""}" data-timer-val>${Math.ceil(timeLeft)}s</span>
             <div class="panel-timer-track"><div class="panel-timer-bar ${colorClass}-bg" data-timer-bar style="width:${Math.max(0, Math.min(100, timeLeft / TURN_TIMER_SECONDS * 100))}%"></div></div>
           </div>` : "";
      return `
      <div class="budget-panel glass-panel ${colorClass}-panel ${isActive ? "is-active" : ""} ${isWinnerTarget ? "is-winner-pulse" : ""}">
        <div class="budget-top">
          <span class="budget-name-wrap">
            <span class="player-dot ${colorClass}-bg"></span>
            <span class="budget-name">${escapeHtml(manager.name)}</span>
          </span>
          ${isActive ? `<span class="turn-pill mono ${colorClass}-pill">TURN</span>` : ""}
        </div>
        <div class="budget-money tabular">$${manager.money}</div>
        <div class="squad-dots">${dots}</div>
        ${timerMarkup}
      </div>
    `;
    }
    renderPlayerCard(player, roundIndex, animateFlip, soldInfo, managers) {
      const paletteKey = getPaletteForRound(roundIndex);
      const jerseyNum = getJerseyNumber(player);
      const isSold = soldInfo !== null;
      const flyClass = isSold ? soldInfo.winnerIndex === 0 ? "card-sold card-fly-p1" : "card-sold card-fly-p2" : "";
      const soldTag = isSold ? `<div class="sold-tag mono" role="status" aria-live="polite">SOLD to ${escapeHtml(managers[soldInfo.winnerIndex].name)} for $${soldInfo.price}</div>` : "";
      return `
      <div class="card-stage">
        <article class="player-card palette-${paletteKey} ${animateFlip && !isSold ? "card-flip-in" : ""} ${flyClass}">
          <div class="card-field" aria-hidden="true"></div>
          <div class="card-watermark display tabular" aria-hidden="true">${jerseyNum}</div>

          <div class="card-top-row">
            <div class="card-rating-block">
              <div class="card-rating tabular">${player.rating}</div>
              <div class="card-pos mono">${player.position}</div>
            </div>
            <div class="card-nation-block">
              <div class="flag-circle">${renderFlagSvg(player.nation)}</div>
              <div class="card-nation-name">${escapeHtml(player.nation)}</div>
            </div>
          </div>

          <div class="card-portrait-wrap">
            ${renderPortraitSvg(player, paletteKey)}
          </div>

          <div class="card-info-plate glass-plate">
            <div class="card-player-name">${formatNameWithSurnameEmphasis(player.name)}</div>
            <div class="card-player-meta">
              <span class="tabular">${player.age}y</span>
              <span class="meta-sep">\u2022</span>
              <span class="tabular">${formatHeight(player.heightCm)}</span>
              <span class="meta-sep">\u2022</span>
              <span>${escapeHtml(player.club)}</span>
            </div>
            <div class="card-stats-grid">
              ${renderCardStats(player)}
            </div>
          </div>

          ${soldTag}
        </article>
      </div>
    `;
    }
    renderAuctionScreen(state2, isMuted, animateFlip, animateBid) {
      const player = getCurrentPlayer(state2);
      if (!player) return;
      const isSold = state2.phase === "sold";
      const activeMgr = state2.managers[state2.activePlayer];
      const maxBid = getMaxBid(activeMgr);
      const minBid = getMinNextBid(state2);
      const stagedBid = getStagedBidAmount(state2);
      const canBid = canPlaceBid(state2, stagedBid);
      const segments = Array.from({ length: TOTAL_ROUNDS }, (_, i) => {
        let cls = "seg-upcoming";
        if (i < state2.roundIndex || i === state2.roundIndex && isSold) {
          const wonByP1 = state2.managers[0].squad.some((d) => d.round === i + 1);
          cls = wonByP1 ? "seg-p1" : "seg-p2";
        } else if (i === state2.roundIndex) {
          cls = "seg-current";
        }
        return `<span class="round-seg ${cls}"></span>`;
      }).join("");
      const breadcrumb = state2.bidHistory.length > 0 ? state2.bidHistory.slice(-4).map(
        (b) => `<span class="${b.playerIndex === 0 ? "p1-text" : "p2-text"}">${escapeHtml(state2.managers[b.playerIndex].name)} $${b.amount}</span>`
      ).join('<span class="crumb-arrow"> \u2192 </span>') : `<span class="crumb-muted">${escapeHtml(state2.managers[state2.openerIndex].name)} opens bidding</span>`;
      let leaderMarkup = `<span class="leader-idle mono">OPENING BID \u2022 ${escapeHtml(activeMgr.name)}'s TURN</span>`;
      if (state2.currentLeader !== null) {
        const leader = state2.managers[state2.currentLeader];
        const lClass = state2.currentLeader === 0 ? "p1" : "p2";
        leaderMarkup = `
        <span class="leader-pill ${lClass}-pill-soft">
          <span class="player-dot ${lClass}-bg"></span>
          <span>Leading: <strong>${escapeHtml(leader.name)}</strong></span>
        </span>
      `;
      } else if (state2.passesInRound === 1) {
        leaderMarkup = `<span class="leader-idle mono">${escapeHtml(state2.managers[state2.openerIndex].name)} passed \u2022 ${escapeHtml(activeMgr.name)} to act</span>`;
      }
      const increments = [1, 2, 5];
      const raiseChips = increments.map((inc) => {
        const target = state2.currentBid + inc;
        const disabled = target > maxBid || target < minBid;
        const selected = !disabled && state2.selectedIncrement === inc;
        return `<button class="raise-chip mono tabular ${selected ? "is-selected" : ""}" type="button" data-inc="${inc}" ${disabled ? "disabled" : ""}>+$${inc}</button>`;
      }).join("");
      const controlsMarkup = isSold ? `
        <div class="sold-controls">
          <div class="sold-summary-line">
            ${state2.lastSold?.wasUncontested ? `Both passed \u2014 ${escapeHtml(state2.managers[state2.lastSold.winnerIndex].name)} signs for $1` : `${escapeHtml(state2.managers[state2.lastSold.winnerIndex].name)} adds ${escapeHtml(player.name)} (${player.rating})`}
          </div>
          <button id="btn-next-player" class="btn-next full-width" type="button">
            ${state2.roundIndex + 1 >= TOTAL_ROUNDS || state2.managers[0].squad.length >= SQUAD_SIZE || state2.managers[1].squad.length >= SQUAD_SIZE ? "Continue" : "Next player"}
          </button>
        </div>
      ` : `
        <div class="auction-controls">
          <div class="raise-row">
            <div class="raise-chips">${raiseChips}</div>
            <span class="max-bid-tag mono tabular">Max $${maxBid}</span>
          </div>
          <div class="action-row">
            <button id="btn-bid" class="btn-signal" type="button" ${canBid ? "" : "disabled"}>
              ${canBid ? `Bid $${stagedBid}` : `Max $${maxBid}`}
            </button>
            <button id="btn-pass" class="btn-pass" type="button">Pass</button>
          </div>
        </div>
      `;
      this.root.innerHTML = `
      <main class="app-shell auction-shell">
        <div class="auction-frame">
          <div class="auction-col-main">
            <header class="auction-header">
              <div class="round-block">
                <div class="round-counter mono tabular">${state2.roundIndex + 1} / ${TOTAL_ROUNDS}</div>
                <div class="round-segments" aria-label="Round progress">${segments}</div>
              </div>
              <div class="header-actions">
                <button id="btn-open-squads" class="pill-btn mono" type="button">Squads</button>
                <button id="btn-mute" class="icon-btn" type="button" aria-label="${isMuted ? "Unmute audio" : "Mute audio"}">
                  ${renderSpeakerIcon(isMuted)}
                </button>
              </div>
            </header>

            <section class="budgets-row" aria-label="Manager budgets">
              ${this.renderBudgetPanel(
        state2.managers[0],
        !isSold && state2.activePlayer === 0,
        isSold && state2.lastSold?.winnerIndex === 0,
        state2.settings.timerEnabled,
        state2.turnTimeLeft
      )}
              ${this.renderBudgetPanel(
        state2.managers[1],
        !isSold && state2.activePlayer === 1,
        isSold && state2.lastSold?.winnerIndex === 1,
        state2.settings.timerEnabled,
        state2.turnTimeLeft
      )}
            </section>
          </div>

          <div class="auction-col-card">
            ${this.renderPlayerCard(player, state2.roundIndex, animateFlip, state2.lastSold, state2.managers)}
          </div>

          <div class="auction-col-controls">
            <section class="bid-status-block" aria-live="polite">
              <div class="current-bid-row">
                <div class="current-bid-amount tabular ${animateBid ? "bid-roll-up" : ""}">
                  ${state2.currentBid > 0 ? `$${state2.currentBid}` : "$0"}
                </div>
                <div class="leader-slot ${animateBid ? "leader-slide" : ""}">
                  ${leaderMarkup}
                </div>
              </div>
              <div class="bid-breadcrumb mono tabular">${breadcrumb}</div>
            </section>

            ${controlsMarkup}
          </div>
        </div>

        ${state2.squadsDrawerOpen ? this.renderSquadsDrawer(state2) : ""}
      </main>
    `;
      this.root.querySelector("#btn-open-squads")?.addEventListener("click", () => {
        this.cb.onToggleSquads(true);
      });
      this.root.querySelector("#btn-mute")?.addEventListener("click", () => {
        this.cb.onToggleMute();
      });
      if (isSold) {
        this.root.querySelector("#btn-next-player")?.addEventListener("click", () => {
          this.cb.onNextPlayer();
        });
      } else {
        this.root.querySelectorAll(".raise-chip").forEach((btn) => {
          btn.addEventListener("click", () => {
            const inc = Number(btn.dataset.inc);
            this.cb.onSelectIncrement(inc);
          });
        });
        this.root.querySelector("#btn-bid")?.addEventListener("click", () => {
          this.cb.onBid();
        });
        this.root.querySelector("#btn-pass")?.addEventListener("click", () => {
          this.cb.onPass();
        });
      }
      if (state2.squadsDrawerOpen) {
        this.root.querySelector("#drawer-backdrop")?.addEventListener("click", () => {
          this.cb.onToggleSquads(false);
        });
        this.root.querySelector("#btn-close-squads")?.addEventListener("click", () => {
          this.cb.onToggleSquads(false);
        });
      }
    }
    renderSquadsDrawer(state2) {
      const renderCol = (mgr) => {
        const colorClass = mgr.index === 0 ? "p1" : "p2";
        const missing = getMissingPositions(mgr.squad);
        const gkCount = getGkCount(mgr.squad);
        const rows = Array.from({ length: SQUAD_SIZE }, (_, idx) => {
          const d = mgr.squad[idx];
          if (!d) {
            return `<div class="squad-row empty-row"><span class="mono muted">Slot ${idx + 1}</span></div>`;
          }
          return `
          <div class="squad-row">
            <span class="pos-badge mono pos-${d.player.position.toLowerCase()}">${d.player.position}</span>
            <span class="squad-player-name">${escapeHtml(d.player.name)}</span>
            <span class="squad-player-ovr tabular">${d.player.rating}</span>
            <span class="squad-player-price mono tabular">$${d.pricePaid}</span>
          </div>
        `;
        }).join("");
        const warnings = [];
        if (missing.length > 0) {
          warnings.push(`-4 if missing ${missing.join(", ")}`);
        }
        if (gkCount > 1) {
          warnings.push(`-${(gkCount - 1) * 3} extra GK`);
        }
        return `
        <div class="squad-col">
          <div class="squad-col-head">
            <span class="player-dot ${colorClass}-bg"></span>
            <span class="squad-col-name">${escapeHtml(mgr.name)}</span>
            <span class="squad-col-cash mono tabular">$${mgr.money}</span>
          </div>
          <div class="squad-rows">${rows}</div>
          <div class="squad-warnings mono">
            ${warnings.length > 0 ? warnings.map((w) => `<span class="warn-chip">${w}</span>`).join("") : `<span class="ok-chip">All 4 roles covered</span>`}
          </div>
        </div>
      `;
      };
      return `
      <div class="drawer-overlay" role="dialog" aria-modal="true" aria-label="Drafted squads">
        <div id="drawer-backdrop" class="drawer-backdrop"></div>
        <section class="squads-drawer glass-panel">
          <div class="drawer-header">
            <h2 class="drawer-title display">SQUADS</h2>
            <button id="btn-close-squads" class="pill-btn mono" type="button">Close</button>
          </div>
          <div class="squads-columns">
            ${renderCol(state2.managers[0])}
            ${renderCol(state2.managers[1])}
          </div>
        </section>
      </div>
    `;
    }
    renderAutoFillScreen(state2, isMuted) {
      const summary = state2.autoFillSummary;
      if (!summary) return;
      const recipient = state2.managers[summary.recipientIndex];
      const fullMgr = state2.managers[summary.recipientIndex === 0 ? 1 : 0];
      const colorClass = summary.recipientIndex === 0 ? "p1" : "p2";
      const listItems = summary.players.map(
        (p) => `
        <div class="autofill-row">
          <span class="pos-badge mono pos-${p.position.toLowerCase()}">${p.position}</span>
          <span class="autofill-name">${escapeHtml(p.name)}</span>
          <span class="autofill-ovr tabular">${p.rating}</span>
          <span class="autofill-price mono tabular">$1</span>
        </div>`
      ).join("");
      this.root.innerHTML = `
      <main class="app-shell autofill-shell">
        <section class="autofill-card glass-panel">
          <div class="autofill-head">
            <span class="mono muted">AUTO-FILL RULE</span>
            <button id="btn-mute" class="icon-btn" type="button" aria-label="${isMuted ? "Unmute audio" : "Mute audio"}">
              ${renderSpeakerIcon(isMuted)}
            </button>
          </div>
          <h2 class="autofill-title display">SQUAD COMPLETE</h2>
          <p class="autofill-desc">
            <strong>${escapeHtml(fullMgr.name)}</strong> reached 6 players.
            Remaining players automatically join
            <span class="${colorClass}-text"><strong>${escapeHtml(recipient.name)}</strong></span>
            for <span class="tabular">$1</span> each (<span class="tabular">$${summary.totalCost}</span> total).
          </p>
          <div class="autofill-list">${listItems}</div>
          <button id="btn-view-results" class="btn-signal full-width" type="button">
            View final scores
          </button>
        </section>
      </main>
    `;
      this.root.querySelector("#btn-mute")?.addEventListener("click", () => {
        this.cb.onToggleMute();
      });
      this.root.querySelector("#btn-view-results")?.addEventListener("click", () => {
        this.cb.onProceedFromAutoFill();
      });
    }
    renderResultScreen(state2, isMuted, animateCountUp) {
      const res = state2.results;
      if (!res) return;
      const winnerHeadline = res.winnerIndex === null ? "MATCH DRAW" : `${escapeHtml(state2.managers[res.winnerIndex].name).toUpperCase()} WINS`;
      const subHeadline = res.winnerIndex === null ? "Identical score and remaining cash" : res.wonByTieBreaker ? "Decided by Cash Tie-Breaker" : "Final Squad Evaluation";
      const renderTeamCard = (idx) => {
        const mgr = state2.managers[idx];
        const b = res.breakdowns[idx];
        const colorClass = idx === 0 ? "p1" : "p2";
        const isWinner = res.winnerIndex === idx;
        const missingLabel = b.missingPositions.length > 0 ? `-${b.missingPenalty} (${b.missingPositions.join(", ")})` : "0";
        const extraGkLabel = b.extraGkCount > 0 ? `-${b.extraGkPenalty} (${b.gkCount} GKs)` : "0";
        const squadMini = mgr.squad.map(
          (d) => `
          <div class="res-squad-row">
            <span class="pos-badge mono pos-${d.player.position.toLowerCase()}">${d.player.position}</span>
            <span class="res-squad-name">${escapeHtml(d.player.name)}</span>
            <span class="res-squad-ovr tabular">${d.player.rating}</span>
            <span class="res-squad-cost mono tabular">$${d.pricePaid}</span>
          </div>`
        ).join("");
        return `
        <article class="result-team-card glass-panel ${colorClass}-result ${isWinner ? "is-winner" : ""}">
          <div class="res-team-head">
            <span class="player-dot ${colorClass}-bg"></span>
            <span class="res-team-name">${escapeHtml(mgr.name)}</span>
            ${isWinner ? `<span class="winner-chip mono ${colorClass}-pill">WINNER</span>` : ""}
          </div>
          <div class="res-final-score tabular" data-score-target="${b.finalScore.toFixed(2)}" data-score-idx="${idx}">
            ${animateCountUp ? "0.00" : b.finalScore.toFixed(2)}
          </div>
          <div class="res-breakdown">
            <div class="res-line">
              <span>Avg Rating (6)</span>
              <span class="tabular">${b.averageRating.toFixed(2)}</span>
            </div>
            <div class="res-line ${b.missingPenalty > 0 ? "res-penalty" : ""}">
              <span>Missing Roles</span>
              <span class="tabular">${missingLabel}</span>
            </div>
            <div class="res-line ${b.extraGkPenalty > 0 ? "res-penalty" : ""}">
              <span>Extra GK</span>
              <span class="tabular">${extraGkLabel}</span>
            </div>
            <div class="res-line res-cash">
              <span>Money Left</span>
              <span class="mono tabular">$${b.moneyLeft}</span>
            </div>
          </div>
          <div class="res-squad-list">${squadMini}</div>
        </article>
      `;
      };
      const awardsMarkup = res.awards.map((a) => {
        const dotClass = a.managerIndex === 0 ? "p1-bg" : a.managerIndex === 1 ? "p2-bg" : "neutral-dot";
        return `
          <div class="award-card glass-panel">
            <div class="award-kicker mono">
              <span class="player-dot ${dotClass}"></span>
              <span>${escapeHtml(a.title)}</span>
            </div>
            <div class="award-sub">${escapeHtml(a.subtitle)}</div>
            <div class="award-detail">${escapeHtml(a.detail)}</div>
          </div>
        `;
      }).join("");
      this.root.innerHTML = `
      <main class="app-shell result-shell">
        <div class="result-frame">
          <header class="result-header">
            <div>
              <div class="result-kicker mono">${subHeadline}</div>
              <h1 class="result-title display ${res.winnerIndex === 0 ? "p1-text" : res.winnerIndex === 1 ? "p2-text" : ""}">${winnerHeadline}</h1>
            </div>
            <button id="btn-mute" class="icon-btn" type="button" aria-label="${isMuted ? "Unmute audio" : "Mute audio"}">
              ${renderSpeakerIcon(isMuted)}
            </button>
          </header>

          <section class="result-columns">
            ${renderTeamCard(0)}
            ${renderTeamCard(1)}
          </section>

          <section class="awards-strip" aria-label="Match awards">
            ${awardsMarkup}
          </section>

          <div class="result-footer">
            <button id="btn-play-again" class="btn-signal full-width" type="button">
              Play again
            </button>
          </div>
        </div>
      </main>
    `;
      this.root.querySelector("#btn-mute")?.addEventListener("click", () => {
        this.cb.onToggleMute();
      });
      this.root.querySelector("#btn-play-again")?.addEventListener("click", () => {
        this.cb.onPlayAgain();
      });
      if (animateCountUp) {
        this.animateScoreCountUp();
      }
    }
    animateScoreCountUp() {
      const reduced = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
      const els = Array.from(this.root.querySelectorAll("[data-score-target]"));
      if (reduced || els.length === 0) {
        els.forEach((el) => {
          el.textContent = el.dataset.scoreTarget ?? "0.00";
        });
        return;
      }
      const duration = 1200;
      const start = performance.now();
      const targets = els.map((el) => Number(el.dataset.scoreTarget ?? "0"));
      const step = (now) => {
        const t = Math.min(1, (now - start) / duration);
        const eased = 1 - Math.pow(1 - t, 3);
        els.forEach((el, i) => {
          el.textContent = (targets[i] * eased).toFixed(2);
        });
        if (t < 1) {
          this.resultAnimRaf = requestAnimationFrame(step);
        } else {
          this.resultAnimRaf = 0;
        }
      };
      this.resultAnimRaf = requestAnimationFrame(step);
    }
  };

  // src/main.ts
  var appRoot = document.getElementById("app");
  if (!appRoot) {
    throw new Error("Missing #app mount container");
  }
  var state = createInitialState();
  var audio = new AuctionAudio();
  var paused = false;
  var lastFrameTime = performance.now();
  var lastTickSecond = -1;
  var ui = new AuctionUI(appRoot, {
    onStartAuction(p1Name, p2Name, timer, sound) {
      audio.setMuted(!sound);
      if (sound) {
        audio.unlockAndStartBgm();
        audio.playCardFlip();
      }
      startNewMatch(state, {
        p1Name,
        p2Name,
        timerEnabled: timer,
        soundEnabled: sound
      });
      lastTickSecond = -1;
      renderAll();
    },
    onSelectIncrement(inc) {
      audio.unlockAndStartBgm();
      audio.playUiTap();
      state.selectedIncrement = inc;
      renderAll();
    },
    onBid() {
      audio.unlockAndStartBgm();
      if (placeBid(state)) {
        audio.playBidTick(state.currentBid);
        if (navigator.vibrate) navigator.vibrate(12);
        lastTickSecond = -1;
        renderAll();
      }
    },
    onPass() {
      audio.unlockAndStartBgm();
      const outcome = passTurn(state);
      if (outcome === "sold") {
        audio.playSoldGavel();
        if (navigator.vibrate) navigator.vibrate([18, 30, 18]);
      } else if (outcome === "passed") {
        audio.playPass();
      }
      lastTickSecond = -1;
      renderAll();
    },
    onNextPlayer() {
      audio.unlockAndStartBgm();
      advanceAfterSold(state);
      if (state.phase === "result") {
        audio.playMatchEnd();
      } else if (state.phase === "bidding") {
        audio.playCardFlip();
      } else {
        audio.playUiTap();
      }
      lastTickSecond = -1;
      renderAll();
    },
    onProceedFromAutoFill() {
      audio.unlockAndStartBgm();
      proceedFromAutoFill(state);
      audio.playMatchEnd();
      renderAll();
    },
    onToggleSquads(open) {
      audio.unlockAndStartBgm();
      audio.playUiTap();
      state.squadsDrawerOpen = open;
      renderAll();
    },
    onToggleMute() {
      const muted = audio.toggleMute();
      state.settings.soundEnabled = !muted;
      renderAll();
    },
    onPlayAgain() {
      audio.unlockAndStartBgm();
      audio.playCardFlip();
      startNewMatch(state);
      lastTickSecond = -1;
      renderAll();
    },
    onToggleStartSound(enabled) {
      state.settings.soundEnabled = enabled;
      audio.setMuted(!enabled);
    }
  });
  function syncWindowGameState() {
    const screen = state.phase === "start" ? "title" : state.phase === "result" ? "gameover" : "playing";
    const score = state.results !== null ? Math.round(
      Math.max(
        state.results.breakdowns[0].finalScore,
        state.results.breakdowns[1].finalScore
      ) * 100
    ) / 100 : state.managers[0].squad.length + state.managers[1].squad.length;
    handle.state = {
      screen,
      phase: state.phase,
      score,
      lives: 6 - state.managers[state.activePlayer].squad.length,
      round: state.roundIndex + 1,
      currentBid: state.currentBid,
      activePlayer: state.activePlayer,
      p1Money: state.managers[0].money,
      p2Money: state.managers[1].money,
      p1Count: state.managers[0].squad.length,
      p2Count: state.managers[1].squad.length,
      player: {
        x: state.activePlayer,
        y: state.roundIndex,
        name: state.managers[state.activePlayer].name
      }
    };
  }
  function renderAll() {
    ui.render(state, audio.isMuted());
    syncWindowGameState();
  }
  function stepSimulation(dt) {
    if (paused) return;
    if (state.phase === "bidding" && state.settings.timerEnabled && !state.squadsDrawerOpen) {
      state.turnTimeLeft = Math.max(0, state.turnTimeLeft - dt);
      const ceilSec = Math.ceil(state.turnTimeLeft);
      if (ceilSec <= 3 && ceilSec > 0 && ceilSec !== lastTickSecond) {
        lastTickSecond = ceilSec;
        audio.playTimerTick();
      }
      ui.updateTimerDisplay(state);
      if (state.turnTimeLeft <= 0) {
        const outcome = passTurn(state);
        if (outcome === "sold") {
          audio.playSoldGavel();
        } else if (outcome === "passed") {
          audio.playPass();
        }
        lastTickSecond = -1;
        renderAll();
      }
    }
  }
  function rafLoop(now) {
    const dt = Math.min(0.1, Math.max(0, (now - lastFrameTime) / 1e3));
    lastFrameTime = now;
    stepSimulation(dt);
    requestAnimationFrame(rafLoop);
  }
  var handle = {
    state: {
      screen: "title",
      phase: "start",
      score: 0,
      lives: 6,
      round: 1,
      currentBid: 0,
      activePlayer: 0,
      p1Money: 20,
      p2Money: 20,
      p1Count: 0,
      p2Count: 0,
      player: { x: 0, y: 0, name: "Player 1" }
    },
    sim(seconds) {
      const steps = Math.max(1, Math.ceil(seconds / (1 / 60)));
      const dt = seconds / steps;
      for (let i = 0; i < steps; i++) {
        stepSimulation(dt);
      }
      syncWindowGameState();
    },
    pause() {
      paused = true;
    },
    resume() {
      paused = false;
      lastFrameTime = performance.now();
    },
    startMatch() {
      startNewMatch(state);
      renderAll();
    },
    placeBid(amount) {
      if (placeBid(state, amount)) {
        renderAll();
      }
    },
    pass() {
      passTurn(state);
      renderAll();
    },
    nextPlayer() {
      if (state.phase === "sold") {
        advanceAfterSold(state);
        renderAll();
      } else if (state.phase === "autofill") {
        proceedFromAutoFill(state);
        renderAll();
      }
    },
    openSquads(open) {
      state.squadsDrawerOpen = open;
      renderAll();
    },
    playAgain() {
      startNewMatch(state);
      renderAll();
    }
  };
  window.game = handle;
  window.addEventListener("keydown", (e) => {
    const tag = e.target?.tagName;
    if (tag === "INPUT" || tag === "TEXTAREA") return;
    if (e.key === "Escape" && state.squadsDrawerOpen) {
      state.squadsDrawerOpen = false;
      renderAll();
      return;
    }
    if (state.squadsDrawerOpen) return;
    if (state.phase === "bidding") {
      if (e.key === "1") {
        state.selectedIncrement = 1;
        audio.playUiTap();
        renderAll();
      } else if (e.key === "2") {
        state.selectedIncrement = 2;
        audio.playUiTap();
        renderAll();
      } else if (e.key === "5") {
        state.selectedIncrement = 5;
        audio.playUiTap();
        renderAll();
      } else if (e.key === " " || e.key === "Enter") {
        e.preventDefault();
        audio.unlockAndStartBgm();
        if (placeBid(state)) {
          audio.playBidTick(state.currentBid);
          lastTickSecond = -1;
          renderAll();
        }
      } else if (e.key === "p" || e.key === "P") {
        audio.unlockAndStartBgm();
        const outcome = passTurn(state);
        if (outcome === "sold") audio.playSoldGavel();
        else if (outcome === "passed") audio.playPass();
        lastTickSecond = -1;
        renderAll();
      }
    } else if (state.phase === "sold" && (e.key === " " || e.key === "Enter")) {
      e.preventDefault();
      audio.unlockAndStartBgm();
      advanceAfterSold(state);
      const nextPhase = state.phase;
      if (nextPhase === "result") audio.playMatchEnd();
      else if (nextPhase === "bidding") audio.playCardFlip();
      renderAll();
    } else if (state.phase === "autofill" && (e.key === " " || e.key === "Enter")) {
      e.preventDefault();
      audio.unlockAndStartBgm();
      proceedFromAutoFill(state);
      audio.playMatchEnd();
      renderAll();
    }
  });
  state.settings.soundEnabled = !audio.isMuted();
  renderAll();
  void audio.init();
  requestAnimationFrame(rafLoop);
})();
//# sourceMappingURL=data:application/json;base64,ewogICJ2ZXJzaW9uIjogMywKICAic291cmNlcyI6IFsiLi4vLi4vb3B0L3BpbGxvd2ZvcnQvd2ViLWtpdC9wbGF0Zm9ybS50cyIsICIuLi8uLi9vcHQvcGlsbG93Zm9ydC93ZWIta2l0L2F1ZGlvLnRzIiwgIi4uL3NyYy9hdWRpby50cyIsICIuLi9zcmMvcGxheWVycy50cyIsICIuLi9zcmMvZW5naW5lLnRzIiwgIi4uL3NyYy9wb3J0cmFpdC50cyIsICIuLi9zcmMvdWkudHMiLCAiLi4vc3JjL21haW4udHMiXSwKICAic291cmNlc0NvbnRlbnQiOiBbIi8qKlxuICogQGZpbGVvdmVydmlldyBQbGF0Zm9ybSBzdG9yYWdlLCBhdXRvLXNhdmUsIGFuZCB0b3VjaC1nYW1lcGFkIGhlbHBlcnMgZm9yXG4gKiBQaWxsb3dmb3J0IFdlYiBnYW1lcy5cbiAqXG4gKiBXcmFwcyBgd2luZG93LnBpbGxvd2ZvcnQ/LnN0b3JhZ2VgICh3aXRoIGEgc2FmZSBgbG9jYWxTdG9yYWdlYCBmYWxsYmFjayBmb3JcbiAqIGxvY2FsIHBsYXl0ZXN0cyBhbmQgc3RhbmRhbG9uZSBwcmV2aWV3cykgYW5kIGB3aW5kb3cucGlsbG93Zm9ydD8uZ2FtZXBhZGBcbiAqIHNvIGdhbWVzIGRvIG5vdCBuZWVkIHRvIHJlLWltcGxlbWVudCBwZXJzaXN0ZW5jZSBwbHVtYmluZyBvciByZWFkIFNESyBgLmQudHNgXG4gKiBmaWxlcyBvbiBldmVyeSBidWlsZC5cbiAqL1xuXG4vKiogQSB0b3VjaC1nYW1lcGFkIGJ1dHRvbiBzcGVjIG1hdGNoaW5nIGBwaWxsb3dmb3J0L2dhbWVwYWQuZC50c2AuICovXG5leHBvcnQgdHlwZSBHYW1lcGFkQnV0dG9uID0gdHJ1ZSB8IHN0cmluZyB8IHtsYWJlbDogc3RyaW5nOyBrZXk6IHN0cmluZ307XG5cbi8qKiBUb3VjaC1nYW1lcGFkIGNvbnRyb2wgbGF5b3V0IG1hdGNoaW5nIGBwaWxsb3dmb3J0L2dhbWVwYWQuZC50c2AuICovXG5leHBvcnQgaW50ZXJmYWNlIEdhbWVwYWRDb250cm9scyB7XG4gIGRwYWQ/OiB0cnVlIHwgJ2Fycm93cycgfCAnd2FzZCc7XG4gIGE/OiBHYW1lcGFkQnV0dG9uO1xuICBiPzogR2FtZXBhZEJ1dHRvbjtcbiAgeD86IEdhbWVwYWRCdXR0b247XG4gIHk/OiBHYW1lcGFkQnV0dG9uO1xuICBsb29rPzogKGR4OiBudW1iZXIsIGR5OiBudW1iZXIpID0+IHZvaWQ7XG4gIHpvb20/OiB0cnVlO1xufVxuXG4vKiogT3B0aW9ucyBmb3IgcmVnaXN0ZXJBdXRvU2F2ZSgpLCBtYXRjaGluZyBgcGlsbG93Zm9ydC9zdG9yYWdlLmQudHNgLiAqL1xuZXhwb3J0IGludGVyZmFjZSBBdXRvU2F2ZU9wdGlvbnMge1xuICAvKiogUGVyaW9kaWMgc2F2ZSBpbnRlcnZhbCBpbiBtcyAoZGVmYXVsdCAxMDAwMCwgbWluIDEwMDA7IDAgZGlzYWJsZXMpLiAqL1xuICBpbnRlcnZhbE1zPzogbnVtYmVyO1xuICAvKiogV2hlbiBzZXQsIHBlcnNpc3RzIHRoZSBjYWxsYmFjaydzIHJldHVybiB2YWx1ZSB1bmRlciB0aGlzIHNpbmdsZSBrZXkuICovXG4gIGtleT86IHN0cmluZztcbn1cblxuLyoqIENhbGxiYWNrIHBhc3NlZCB0byByZWdpc3RlckF1dG9TYXZlKCkuICovXG5leHBvcnQgdHlwZSBBdXRvU2F2ZUNhbGxiYWNrID0gKFxuICByZWFzb246IHN0cmluZyxcbikgPT5cbiAgfCBSZWNvcmQ8c3RyaW5nLCB1bmtub3duPlxuICB8IHVua25vd25cbiAgfCB2b2lkXG4gIHwgUHJvbWlzZTxSZWNvcmQ8c3RyaW5nLCB1bmtub3duPiB8IHVua25vd24gfCB2b2lkPjtcblxuaW50ZXJmYWNlIFBpbGxvd2ZvcnRTdG9yYWdlIHtcbiAgZ2V0PFQgPSB1bmtub3duPihrZXk6IHN0cmluZywgZGVmYXVsdFZhbHVlPzogVCk6IFByb21pc2U8VCB8IG51bGw+O1xuICBzZXQ8VD4oa2V5OiBzdHJpbmcsIHZhbHVlOiBUKTogUHJvbWlzZTxUPjtcbiAgZGVsZXRlKGtleTogc3RyaW5nKTogUHJvbWlzZTx2b2lkPjtcbiAgb25BdXRvU2F2ZShjYWxsYmFjazogQXV0b1NhdmVDYWxsYmFjaywgb3B0aW9ucz86IEF1dG9TYXZlT3B0aW9ucyk6ICgpID0+IHZvaWQ7XG59XG5cbmludGVyZmFjZSBQaWxsb3dmb3J0R2xvYmFsIHtcbiAgc3RvcmFnZT86IFBpbGxvd2ZvcnRTdG9yYWdlO1xuICBnYW1lcGFkPzoge1xuICAgIHNldENvbnRyb2xzKGNvbnRyb2xzOiBHYW1lcGFkQ29udHJvbHMgfCBudWxsKTogdm9pZDtcbiAgfTtcbn1cblxuLyoqXG4gKiBNYXggdGltZSAobXMpIHRvIHdhaXQgZm9yIHRoZSBwYXJlbnQtZnJhbWUgc3RvcmFnZSBicmlkZ2UgYmVmb3JlIGZhbGxpbmcgYmFja1xuICogdG8gYGxvY2FsU3RvcmFnZWAuIFByZXZlbnRzIDE1cyBmcmVlemVzIHdoZW4gYSBnYW1lIGlzIGVtYmVkZGVkIGluIGFuIGlmcmFtZVxuICogd2l0aG91dCBQaWxsb3dmb3J0J3Mgc3RvcmFnZSBob3N0IChlLmcuIFppcGxpbmUgU3hTIG9yIENyb3dkUGl4KS5cbiAqL1xuY29uc3QgSE9TVF9TVE9SQUdFX1RJTUVPVVRfTVMgPSAyMDAwO1xuXG4vKiogU3RvcmFnZSBpbnN0YW5jZXMgdGhhdCB0aW1lZCBvdXQgd2l0aCBubyBob3N0IHJlc3BvbmRlciAoY2lyY3VpdCBicmVha2VyKS4gKi9cbmNvbnN0IHRpbWVkT3V0U3RvcmFnZXMgPSBuZXcgV2Vha1NldDxQaWxsb3dmb3J0U3RvcmFnZT4oKTtcblxuZnVuY3Rpb24gZ2V0UGlsbG93Zm9ydCgpOiBQaWxsb3dmb3J0R2xvYmFsIHwgdW5kZWZpbmVkIHtcbiAgcmV0dXJuIChnbG9iYWxUaGlzIGFzIHtwaWxsb3dmb3J0PzogUGlsbG93Zm9ydEdsb2JhbH0pLnBpbGxvd2ZvcnQ7XG59XG5cbmZ1bmN0aW9uIGNhbGxIb3N0U3RvcmFnZTxUPihcbiAgc3RvcmFnZTogUGlsbG93Zm9ydFN0b3JhZ2UsXG4gIGZuOiAoKSA9PiBQcm9taXNlPFQ+LFxuKTogUHJvbWlzZTxUPiB7XG4gIGlmICh0aW1lZE91dFN0b3JhZ2VzLmhhcyhzdG9yYWdlKSkge1xuICAgIHJldHVybiBQcm9taXNlLnJlamVjdChuZXcgRXJyb3IoJ0hvc3Qgc3RvcmFnZSB0aW1lZCBvdXQnKSk7XG4gIH1cbiAgcmV0dXJuIG5ldyBQcm9taXNlPFQ+KChyZXNvbHZlLCByZWplY3QpID0+IHtcbiAgICBsZXQgc2V0dGxlZCA9IGZhbHNlO1xuICAgIGNvbnN0IHRpbWVyID0gc2V0VGltZW91dCgoKSA9PiB7XG4gICAgICBpZiAoc2V0dGxlZCkgcmV0dXJuO1xuICAgICAgc2V0dGxlZCA9IHRydWU7XG4gICAgICB0aW1lZE91dFN0b3JhZ2VzLmFkZChzdG9yYWdlKTtcbiAgICAgIGNvbnNvbGUud2FybihcbiAgICAgICAgJ1t3ZWIta2l0XSBob3N0IHN0b3JhZ2UgdGltZWQgb3V0OyBmYWxsaW5nIGJhY2sgdG8gbG9jYWxTdG9yYWdlIGZvciB0aGlzIHNlc3Npb24uJyxcbiAgICAgICk7XG4gICAgICByZWplY3QobmV3IEVycm9yKCdIb3N0IHN0b3JhZ2UgdGltZWQgb3V0JykpO1xuICAgIH0sIEhPU1RfU1RPUkFHRV9USU1FT1VUX01TKTtcblxuICAgIFByb21pc2UucmVzb2x2ZSgpXG4gICAgICAudGhlbihmbilcbiAgICAgIC50aGVuKFxuICAgICAgICAodmFsdWUpID0+IHtcbiAgICAgICAgICBjbGVhclRpbWVvdXQodGltZXIpO1xuICAgICAgICAgIGlmICghc2V0dGxlZCkge1xuICAgICAgICAgICAgc2V0dGxlZCA9IHRydWU7XG4gICAgICAgICAgICByZXNvbHZlKHZhbHVlKTtcbiAgICAgICAgICB9XG4gICAgICAgIH0sXG4gICAgICAgIChlcnIpID0+IHtcbiAgICAgICAgICBjbGVhclRpbWVvdXQodGltZXIpO1xuICAgICAgICAgIGlmICghc2V0dGxlZCkge1xuICAgICAgICAgICAgc2V0dGxlZCA9IHRydWU7XG4gICAgICAgICAgICByZWplY3QoZXJyKTtcbiAgICAgICAgICB9XG4gICAgICAgIH0sXG4gICAgICApO1xuICB9KTtcbn1cblxuZnVuY3Rpb24gcmVhZExvY2FsU3RvcmFnZTxUPihrZXk6IHN0cmluZywgZGVmYXVsdFZhbHVlOiBUKTogVCB7XG4gIHRyeSB7XG4gICAgY29uc3QgcmF3ID0gZ2xvYmFsVGhpcy5sb2NhbFN0b3JhZ2U/LmdldEl0ZW0oa2V5KTtcbiAgICBpZiAocmF3ID09PSBudWxsIHx8IHJhdyA9PT0gdW5kZWZpbmVkKSByZXR1cm4gZGVmYXVsdFZhbHVlO1xuICAgIHJldHVybiBKU09OLnBhcnNlKHJhdykgYXMgVDtcbiAgfSBjYXRjaCB7XG4gICAgcmV0dXJuIGRlZmF1bHRWYWx1ZTtcbiAgfVxufVxuXG5mdW5jdGlvbiB3cml0ZUxvY2FsU3RvcmFnZShrZXk6IHN0cmluZywgdmFsdWU6IHVua25vd24pOiB2b2lkIHtcbiAgdHJ5IHtcbiAgICBpZiAodmFsdWUgPT09IHVuZGVmaW5lZCkge1xuICAgICAgZ2xvYmFsVGhpcy5sb2NhbFN0b3JhZ2U/LnJlbW92ZUl0ZW0oa2V5KTtcbiAgICAgIHJldHVybjtcbiAgICB9XG4gICAgY29uc3Qgc2VyaWFsaXplZCA9IEpTT04uc3RyaW5naWZ5KHZhbHVlKTtcbiAgICBpZiAoc2VyaWFsaXplZCAhPT0gdW5kZWZpbmVkKSB7XG4gICAgICBnbG9iYWxUaGlzLmxvY2FsU3RvcmFnZT8uc2V0SXRlbShrZXksIHNlcmlhbGl6ZWQpO1xuICAgIH1cbiAgfSBjYXRjaCB7XG4gICAgLy8gT3BhcXVlIGJsb2I6IGlmcmFtZXMgYW5kIHF1b3RhIGVycm9ycyB0aHJvdzsgaWdub3JlIHNhZmVseS5cbiAgfVxufVxuXG4vKipcbiAqIFJlYWRzIHBlcnNpc3RlZCBKU09OIGZvciBga2V5YCwgZmFsbGluZyBiYWNrIHRvIGBsb2NhbFN0b3JhZ2VgIGFuZCB0aGVuXG4gKiBgZGVmYXVsdFZhbHVlYCB3aGVuIG1pc3Npbmcgb3IgdW5yZWFkYWJsZS5cbiAqL1xuZXhwb3J0IGFzeW5jIGZ1bmN0aW9uIGxvYWRTdGF0ZTxUPihrZXk6IHN0cmluZywgZGVmYXVsdFZhbHVlOiBUKTogUHJvbWlzZTxUPiB7XG4gIGNvbnN0IHN0b3JhZ2UgPSBnZXRQaWxsb3dmb3J0KCk/LnN0b3JhZ2U7XG4gIGlmIChzdG9yYWdlPy5nZXQpIHtcbiAgICB0cnkge1xuICAgICAgY29uc3QgdmFsdWUgPSBhd2FpdCBjYWxsSG9zdFN0b3JhZ2Uoc3RvcmFnZSwgKCkgPT5cbiAgICAgICAgc3RvcmFnZS5nZXQ8VD4oa2V5LCBkZWZhdWx0VmFsdWUpLFxuICAgICAgKTtcbiAgICAgIHJldHVybiB2YWx1ZSA9PT0gbnVsbCB8fCB2YWx1ZSA9PT0gdW5kZWZpbmVkID8gZGVmYXVsdFZhbHVlIDogdmFsdWU7XG4gICAgfSBjYXRjaCB7XG4gICAgICAvLyBGYWxsIHRocm91Z2ggdG8gbG9jYWxTdG9yYWdlIGZhbGxiYWNrLlxuICAgIH1cbiAgfVxuICByZXR1cm4gcmVhZExvY2FsU3RvcmFnZShrZXksIGRlZmF1bHRWYWx1ZSk7XG59XG5cbi8qKlxuICogUGVyc2lzdHMgSlNPTi1zZXJpYWxpemFibGUgYHZhbHVlYCB1bmRlciBga2V5YCB2aWEgcGxhdGZvcm0gc3RvcmFnZSwgZmFsbGluZ1xuICogYmFjayB0byBgbG9jYWxTdG9yYWdlYC4gTmV2ZXIgdGhyb3dzIG9uIHN0b3JhZ2UgdW5hdmFpbGFiaWxpdHkuXG4gKi9cbmV4cG9ydCBhc3luYyBmdW5jdGlvbiBzYXZlU3RhdGU8VD4oa2V5OiBzdHJpbmcsIHZhbHVlOiBUKTogUHJvbWlzZTxUPiB7XG4gIGNvbnN0IHN0b3JhZ2UgPSBnZXRQaWxsb3dmb3J0KCk/LnN0b3JhZ2U7XG4gIGlmIChzdG9yYWdlPy5zZXQpIHtcbiAgICB0cnkge1xuICAgICAgcmV0dXJuIGF3YWl0IGNhbGxIb3N0U3RvcmFnZShzdG9yYWdlLCAoKSA9PiBzdG9yYWdlLnNldChrZXksIHZhbHVlKSk7XG4gICAgfSBjYXRjaCB7XG4gICAgICAvLyBGYWxsIHRocm91Z2ggdG8gbG9jYWxTdG9yYWdlIGZhbGxiYWNrLlxuICAgIH1cbiAgfVxuICB3cml0ZUxvY2FsU3RvcmFnZShrZXksIHZhbHVlKTtcbiAgcmV0dXJuIHZhbHVlO1xufVxuXG4vKiogRGVsZXRlcyBga2V5YCBmcm9tIHBsYXRmb3JtIHN0b3JhZ2UgKG9yIGBsb2NhbFN0b3JhZ2VgIGZhbGxiYWNrKS4gKi9cbmV4cG9ydCBhc3luYyBmdW5jdGlvbiBkZWxldGVTdGF0ZShrZXk6IHN0cmluZyk6IFByb21pc2U8dm9pZD4ge1xuICBjb25zdCBzdG9yYWdlID0gZ2V0UGlsbG93Zm9ydCgpPy5zdG9yYWdlO1xuICBpZiAoc3RvcmFnZT8uZGVsZXRlKSB7XG4gICAgdHJ5IHtcbiAgICAgIGF3YWl0IGNhbGxIb3N0U3RvcmFnZShzdG9yYWdlLCAoKSA9PiBzdG9yYWdlLmRlbGV0ZShrZXkpKTtcbiAgICAgIHJldHVybjtcbiAgICB9IGNhdGNoIHtcbiAgICAgIC8vIEZhbGwgdGhyb3VnaCB0byBsb2NhbFN0b3JhZ2UgZmFsbGJhY2suXG4gICAgfVxuICB9XG4gIHRyeSB7XG4gICAgZ2xvYmFsVGhpcy5sb2NhbFN0b3JhZ2U/LnJlbW92ZUl0ZW0oa2V5KTtcbiAgfSBjYXRjaCB7XG4gICAgLy8gSWdub3JlIGluIG9wYXF1ZSBpZnJhbWVzLlxuICB9XG59XG5cbmZ1bmN0aW9uIG1pcnJvckF1dG9TYXZlVG9Mb2NhbFN0b3JhZ2UoXG4gIGRhdGE6IHVua25vd24sXG4gIG9wdGlvbnM6IEF1dG9TYXZlT3B0aW9ucyxcbik6IHZvaWQge1xuICBpZiAoZGF0YSA9PT0gdW5kZWZpbmVkIHx8IGRhdGEgPT09IG51bGwpIHJldHVybjtcbiAgaWYgKG9wdGlvbnMua2V5KSB7XG4gICAgd3JpdGVMb2NhbFN0b3JhZ2Uob3B0aW9ucy5rZXksIGRhdGEpO1xuICB9IGVsc2UgaWYgKHR5cGVvZiBkYXRhID09PSAnb2JqZWN0JyAmJiAhQXJyYXkuaXNBcnJheShkYXRhKSkge1xuICAgIGZvciAoY29uc3QgW2ssIHZdIG9mIE9iamVjdC5lbnRyaWVzKGRhdGEgYXMgUmVjb3JkPHN0cmluZywgdW5rbm93bj4pKSB7XG4gICAgICBpZiAodiAhPT0gdW5kZWZpbmVkKSB3cml0ZUxvY2FsU3RvcmFnZShrLCB2KTtcbiAgICB9XG4gIH1cbn1cblxuYXN5bmMgZnVuY3Rpb24gcGVyc2lzdEF1dG9TYXZlUmVzdWx0KFxuICBkYXRhOiB1bmtub3duLFxuICBvcHRpb25zOiBBdXRvU2F2ZU9wdGlvbnMsXG4pOiBQcm9taXNlPHZvaWQ+IHtcbiAgaWYgKGRhdGEgPT09IHVuZGVmaW5lZCB8fCBkYXRhID09PSBudWxsKSByZXR1cm47XG4gIGlmIChvcHRpb25zLmtleSkge1xuICAgIGF3YWl0IHNhdmVTdGF0ZShvcHRpb25zLmtleSwgZGF0YSk7XG4gIH0gZWxzZSBpZiAodHlwZW9mIGRhdGEgPT09ICdvYmplY3QnICYmICFBcnJheS5pc0FycmF5KGRhdGEpKSB7XG4gICAgYXdhaXQgUHJvbWlzZS5hbGwoXG4gICAgICBPYmplY3QuZW50cmllcyhkYXRhIGFzIFJlY29yZDxzdHJpbmcsIHVua25vd24+KVxuICAgICAgICAuZmlsdGVyKChbLCB2XSkgPT4gdiAhPT0gdW5kZWZpbmVkKVxuICAgICAgICAubWFwKChbaywgdl0pID0+IHNhdmVTdGF0ZShrLCB2KSksXG4gICAgKTtcbiAgfVxufVxuXG4vKipcbiAqIFJlZ2lzdGVycyBhbiBhdXRvLXNhdmUgY2FsbGJhY2sgdXNpbmcgYHBpbGxvd2ZvcnQuc3RvcmFnZS5vbkF1dG9TYXZlYCB3aGVuXG4gKiBhdmFpbGFibGUsIG9yIGZhbGxzIGJhY2sgdG8gYHZpc2liaWxpdHljaGFuZ2VgLCBgcGFnZWhpZGVgLCBhbmQgYSBwZXJpb2RpY1xuICogdGltZXIgd3JpdGluZyB0aHJvdWdoIGBzYXZlU3RhdGVgLiBSZXR1cm5zIGB1bnN1YnNjcmliZSgpYC5cbiAqL1xuZXhwb3J0IGZ1bmN0aW9uIHJlZ2lzdGVyQXV0b1NhdmUoXG4gIGNhbGxiYWNrOiBBdXRvU2F2ZUNhbGxiYWNrLFxuICBvcHRpb25zOiBBdXRvU2F2ZU9wdGlvbnMgPSB7fSxcbik6ICgpID0+IHZvaWQge1xuICBjb25zdCBzdG9yYWdlID0gZ2V0UGlsbG93Zm9ydCgpPy5zdG9yYWdlO1xuICBpZiAoc3RvcmFnZT8ub25BdXRvU2F2ZSAmJiAhdGltZWRPdXRTdG9yYWdlcy5oYXMoc3RvcmFnZSkpIHtcbiAgICByZXR1cm4gc3RvcmFnZS5vbkF1dG9TYXZlKGFzeW5jIChyZWFzb24pID0+IHtcbiAgICAgIGNvbnN0IGRhdGEgPSBhd2FpdCBjYWxsYmFjayhyZWFzb24pO1xuICAgICAgaWYgKHRpbWVkT3V0U3RvcmFnZXMuaGFzKHN0b3JhZ2UpKSB7XG4gICAgICAgIGF3YWl0IHBlcnNpc3RBdXRvU2F2ZVJlc3VsdChkYXRhLCBvcHRpb25zKTtcbiAgICAgICAgcmV0dXJuIHVuZGVmaW5lZDtcbiAgICAgIH1cbiAgICAgIC8vIE1pcnJvciB0byBsb2NhbFN0b3JhZ2UgKGNhdWdodCBuby1vcCBpbiByZWFsIFBpbGxvd2ZvcnQgZ2FtZSBpZnJhbWVzKVxuICAgICAgLy8gc28gaG9zdGxlc3MgaWZyYW1lcyBzdGlsbCBwZXJzaXN0IGlmIG5vIGVhcmxpZXIgcmVhZCB0aW1lZCBvdXQsIHdoaWxlXG4gICAgICAvLyByZXR1cm5pbmcgYGRhdGFgIHByZXNlcnZlcyBzdG9yYWdlLmpzJ3Mgc2V0QmF0Y2ggKyBmbHVzaEltbWVkaWF0ZS5cbiAgICAgIG1pcnJvckF1dG9TYXZlVG9Mb2NhbFN0b3JhZ2UoZGF0YSwgb3B0aW9ucyk7XG4gICAgICByZXR1cm4gZGF0YTtcbiAgICB9LCBvcHRpb25zKTtcbiAgfVxuXG4gIGxldCBkaXNwb3NlZCA9IGZhbHNlO1xuICBjb25zdCBydW4gPSBhc3luYyAocmVhc29uOiBzdHJpbmcpID0+IHtcbiAgICBpZiAoZGlzcG9zZWQpIHJldHVybjtcbiAgICB0cnkge1xuICAgICAgY29uc3QgZGF0YSA9IGF3YWl0IGNhbGxiYWNrKHJlYXNvbik7XG4gICAgICBhd2FpdCBwZXJzaXN0QXV0b1NhdmVSZXN1bHQoZGF0YSwgb3B0aW9ucyk7XG4gICAgfSBjYXRjaCAoZXJyb3IpIHtcbiAgICAgIGNvbnNvbGUuZXJyb3IoJ1t3ZWIta2l0XSBhdXRvLXNhdmU6JywgZXJyb3IpO1xuICAgIH1cbiAgfTtcblxuICBjb25zdCBhYm9ydCA9IG5ldyBBYm9ydENvbnRyb2xsZXIoKTtcbiAgY29uc3QgbGlzdGVuZXJPcHRzID0ge3NpZ25hbDogYWJvcnQuc2lnbmFsfTtcbiAgY29uc3QgZG9jID0gKGdsb2JhbFRoaXMgYXMge2RvY3VtZW50PzogRG9jdW1lbnR9KS5kb2N1bWVudDtcbiAgY29uc3Qgd2luID0gKGdsb2JhbFRoaXMgYXMge3dpbmRvdz86IFdpbmRvd30pLndpbmRvdztcbiAgZG9jPy5hZGRFdmVudExpc3RlbmVyKFxuICAgICd2aXNpYmlsaXR5Y2hhbmdlJyxcbiAgICAoKSA9PiB7XG4gICAgICBpZiAoZG9jPy52aXNpYmlsaXR5U3RhdGUgPT09ICdoaWRkZW4nKSB2b2lkIHJ1bigndmlzaWJpbGl0eWNoYW5nZScpO1xuICAgIH0sXG4gICAgbGlzdGVuZXJPcHRzLFxuICApO1xuICB3aW4/LmFkZEV2ZW50TGlzdGVuZXIoJ3BhZ2VoaWRlJywgKCkgPT4gdm9pZCBydW4oJ3BhZ2VoaWRlJyksIGxpc3RlbmVyT3B0cyk7XG5cbiAgY29uc3QgcmF3SW50ZXJ2YWwgPSBvcHRpb25zLmludGVydmFsTXMgPz8gMTAwMDA7XG4gIGxldCB0aW1lcjogUmV0dXJuVHlwZTx0eXBlb2Ygc2V0SW50ZXJ2YWw+IHwgbnVsbCA9IG51bGw7XG4gIGlmIChOdW1iZXIuaXNGaW5pdGUocmF3SW50ZXJ2YWwpICYmIHJhd0ludGVydmFsID4gMCkge1xuICAgIGNvbnN0IGNsYW1wZWRNcyA9IE1hdGgubWF4KDEwMDAsIHJhd0ludGVydmFsKTtcbiAgICB0aW1lciA9IHNldEludGVydmFsKCgpID0+IHZvaWQgcnVuKCdpbnRlcnZhbCcpLCBjbGFtcGVkTXMpO1xuICB9XG5cbiAgcmV0dXJuICgpID0+IHtcbiAgICBkaXNwb3NlZCA9IHRydWU7XG4gICAgYWJvcnQuYWJvcnQoKTtcbiAgICBpZiAodGltZXIgIT09IG51bGwpIGNsZWFySW50ZXJ2YWwodGltZXIpO1xuICB9O1xufVxuXG4vKipcbiAqIFNob3dzIG9yIHVwZGF0ZXMgdG91Y2ggY29udHJvbHMgb24gcGhvbmVzLCBvciBoaWRlcyB0aGVtIHdoZW4gYG51bGxgLlxuICogU2FmZSBuby1vcCB3aGVuIHRoZSB0b3VjaC1nYW1lcGFkIHNjcmlwdCBpcyBub3QgbG9hZGVkLlxuICovXG5leHBvcnQgZnVuY3Rpb24gc2V0VG91Y2hDb250cm9scyhjb250cm9sczogR2FtZXBhZENvbnRyb2xzIHwgbnVsbCk6IHZvaWQge1xuICB0cnkge1xuICAgIChcbiAgICAgIGdsb2JhbFRoaXMgYXMge3BpbGxvd2ZvcnQ/OiBQaWxsb3dmb3J0R2xvYmFsfVxuICAgICkucGlsbG93Zm9ydD8uZ2FtZXBhZD8uc2V0Q29udHJvbHMoY29udHJvbHMpO1xuICB9IGNhdGNoIHtcbiAgICAvLyBJZ25vcmUgaWYgdG91Y2gtZ2FtZXBhZCBob3N0IHNjcmlwdCBpcyB1bmF2YWlsYWJsZS5cbiAgfVxufVxuIiwgIi8qKlxuICogQGZpbGVvdmVydmlldyBFbmdpbmUtYWdub3N0aWMgV2ViIEF1ZGlvIHBsdW1iaW5nIGZvciBQaWxsb3dmb3J0IFdlYiBnYW1lcy5cbiAqXG4gKiBIYW5kbGVzIGZpcnN0LWdlc3R1cmUgQXVkaW9Db250ZXh0IHVubG9jaywgaWZyYW1lLXNhZmUgYGZldGNoKHN0cmluZylgIGF1ZGlvXG4gKiBsb2FkaW5nLCBsb29waW5nIEJHTSB3aXRoIGNyb3NzZmFkZS9zdG9wLCByYXRlLWxpbWl0ZWQgb25lLXNob3QgU0ZYLCB2b2x1bWVcbiAqIGJ1c2VzLCBhbmQgb3B0aW9uYWwgbXV0ZSBwZXJzaXN0ZW5jZS4gQ29udGFpbnMgbm8gcHJlc2V0IHNvdW5kczsgZXhwb3Nlc1xuICogYGNvbnRleHRgIGFuZCBgc2Z4R2FpbmAvYGJnbUdhaW5gIHNvIGdhbWVzIHdpdGggY3VzdG9tIFdlYiBBdWRpbyBzeW50aHMgY2FuXG4gKiBjb25uZWN0IGludG8gdGhlIHNhbWUgdW5sb2NrZWQsIG11dGUtYXdhcmUgYnVzLlxuICovXG5cbmltcG9ydCB7bG9hZFN0YXRlLCBzYXZlU3RhdGV9IGZyb20gJ0BwaWxsb3dmb3J0L3dlYi1raXQvcGxhdGZvcm0nO1xuXG4vKiogT3B0aW9ucyBmb3IgY3JlYXRlQXVkaW8oKS4gKi9cbmV4cG9ydCBpbnRlcmZhY2UgQXVkaW9PcHRpb25zIHtcbiAgLyoqIEluaXRpYWwgQkdNIGJ1cyBnYWluIGluIFswLCAxXS4gRGVmYXVsdCAwLjUuICovXG4gIGJnbVZvbHVtZT86IG51bWJlcjtcbiAgLyoqIEluaXRpYWwgU0ZYIGJ1cyBnYWluIGluIFswLCAxXS4gRGVmYXVsdCAwLjguICovXG4gIHNmeFZvbHVtZT86IG51bWJlcjtcbiAgLyoqIEluaXRpYWwgbXV0ZSBzdGF0ZSAob3ZlcnJpZGRlbiBpZiBgbXV0ZVN0b3JhZ2VLZXlgIGhhcyBhIHNhdmVkIHZhbHVlKS4gKi9cbiAgbXV0ZWQ/OiBib29sZWFuO1xuICAvKiogV2hlbiBzZXQsIGxvYWRzIGFuZCBwZXJzaXN0cyB0aGUgbXV0ZSBib29sZWFuIHVuZGVyIHRoaXMgc3RvcmFnZSBrZXkuICovXG4gIG11dGVTdG9yYWdlS2V5Pzogc3RyaW5nO1xuICAvKiogRGVmYXVsdCBtaW5pbXVtIG1zIGJldHdlZW4gaWRlbnRpY2FsIFNGWCBwbGF5cy4gRGVmYXVsdCA0MC4gKi9cbiAgZGVmYXVsdFNmeE1pbkdhcE1zPzogbnVtYmVyO1xuICAvKiogVGVzdCBob29rIGZvciBzdXBwbHlpbmcgYSBmYWtlIEF1ZGlvQ29udGV4dC4gKi9cbiAgY3JlYXRlQ29udGV4dD86ICgpID0+IEF1ZGlvQ29udGV4dDtcbiAgLyoqIFRlc3QgaG9vayBmb3IgdGhlIG1vbm90b25pYyBjbG9jayAobXMpLiBEZWZhdWx0cyB0byBgcGVyZm9ybWFuY2Uubm93YC4gKi9cbiAgbm93PzogKCkgPT4gbnVtYmVyO1xufVxuXG4vKiogT3B0aW9ucyBmb3IgcGxheUJnbSgpLiAqL1xuZXhwb3J0IGludGVyZmFjZSBCZ21QbGF5T3B0aW9ucyB7XG4gIGxvb3A/OiBib29sZWFuO1xuICAvKiogUGVyLXRyYWNrIGdhaW4gbXVsdGlwbGllciBpbiBbMCwgMV0uIERlZmF1bHQgMS4gKi9cbiAgdm9sdW1lPzogbnVtYmVyO1xuICAvKiogT3B0aW9uYWwgZmFkZS1pbi9vdXQgZHVyYXRpb24gaW4gbXMuIERlZmF1bHQgMC4gKi9cbiAgZmFkZU1zPzogbnVtYmVyO1xufVxuXG4vKiogT3B0aW9ucyBmb3IgcGxheVNmeCgpLiAqL1xuZXhwb3J0IGludGVyZmFjZSBTZnhQbGF5T3B0aW9ucyB7XG4gIC8qKiBQZXItcGxheSBnYWluIG11bHRpcGxpZXIgaW4gWzAsIDFdLiBEZWZhdWx0IDEuICovXG4gIHZvbHVtZT86IG51bWJlcjtcbiAgLyoqIEJhc2UgcGxheWJhY2sgcmF0ZS4gRGVmYXVsdCAxLiAqL1xuICByYXRlPzogbnVtYmVyO1xuICAvKiogUmFuZG9tIFx1MDBCMSBwbGF5YmFjayByYXRlIHNwcmVhZCAoZS5nLiAwLjA4IFx1MjE5MiBbcmF0ZS0wLjA4LCByYXRlKzAuMDhdKS4gKi9cbiAgaml0dGVyPzogbnVtYmVyO1xuICAvKiogTWluaW11bSBtcyBiZXR3ZWVuIHBsYXlzIG9mIHRoZSBzYW1lIGtleS4gRGVmYXVsdHMgdG8gYGRlZmF1bHRTZnhNaW5HYXBNc2AuICovXG4gIG1pbkdhcE1zPzogbnVtYmVyO1xufVxuXG4vKiogSGFuZGxlIHJldHVybmVkIGJ5IGNyZWF0ZUF1ZGlvKCkuICovXG5leHBvcnQgaW50ZXJmYWNlIEF1ZGlvTWFuYWdlciB7XG4gIC8qKiBVbmxvY2tlZCBBdWRpb0NvbnRleHQgKG51bGwgYmVmb3JlIGZpcnN0IHVubG9jayBvciB3aGVuIHVuc3VwcG9ydGVkKS4gKi9cbiAgcmVhZG9ubHkgY29udGV4dDogQXVkaW9Db250ZXh0IHwgbnVsbDtcbiAgLyoqIEJHTSBnYWluIGJ1cyBmb3IgY3VzdG9tIHJvdXRpbmcuICovXG4gIHJlYWRvbmx5IGJnbUdhaW46IEdhaW5Ob2RlIHwgbnVsbDtcbiAgLyoqIFNGWCBnYWluIGJ1cyBmb3IgY3VzdG9tIFdlYiBBdWRpbyBzeW50aHMuICovXG4gIHJlYWRvbmx5IHNmeEdhaW46IEdhaW5Ob2RlIHwgbnVsbDtcbiAgLyoqIExhemlseSBjcmVhdGVzIGFuZCByZXN1bWVzIHRoZSBBdWRpb0NvbnRleHQ7IHNhZmUgdG8gY2FsbCByZXBlYXRlZGx5LiAqL1xuICB1bmxvY2soKTogUHJvbWlzZTx2b2lkPjtcbiAgLyoqIFByZWxvYWRzIG5hbWVkIGF1ZGlvIFVSTHMgaW4gcGFyYWxsZWw7IG5ldmVyIHJlamVjdHMgb24gbWlzc2luZyBmaWxlcy4gKi9cbiAgbG9hZChcbiAgICB0cmFja3M6IFJlY29yZDxzdHJpbmcsIHN0cmluZyB8IFVSTD4sXG4gICk6IFByb21pc2U8e2xvYWRlZDogc3RyaW5nW107IGZhaWxlZDogc3RyaW5nW119PjtcbiAgLyoqIFBsYXlzIGEgcHJlbG9hZGVkIGtleSBvciBVUkwgYXMgbG9vcGluZyBCR00uICovXG4gIHBsYXlCZ20oa2V5T3JVcmw6IHN0cmluZywgb3B0aW9ucz86IEJnbVBsYXlPcHRpb25zKTogdm9pZDtcbiAgLyoqIFN0b3BzIGFjdGl2ZSBCR00gKHdpdGggb3B0aW9uYWwgZmFkZS1vdXQgaW4gbXMpLiAqL1xuICBzdG9wQmdtKGZhZGVNcz86IG51bWJlcik6IHZvaWQ7XG4gIC8qKiBQbGF5cyBhIHByZWxvYWRlZCBrZXkgb3IgVVJMIGFzIGEgb25lLXNob3QgU0ZYLiAqL1xuICBwbGF5U2Z4KGtleU9yVXJsOiBzdHJpbmcsIG9wdGlvbnM/OiBTZnhQbGF5T3B0aW9ucyk6IHZvaWQ7XG4gIHNldE11dGVkKG11dGVkOiBib29sZWFuKTogdm9pZDtcbiAgdG9nZ2xlTXV0ZSgpOiBib29sZWFuO1xuICBpc011dGVkKCk6IGJvb2xlYW47XG4gIHNldEJnbVZvbHVtZSh2b2x1bWU6IG51bWJlcik6IHZvaWQ7XG4gIHNldFNmeFZvbHVtZSh2b2x1bWU6IG51bWJlcik6IHZvaWQ7XG4gIC8qKiBTdG9wcyBhdWRpbywgcmVtb3ZlcyBnZXN0dXJlIGxpc3RlbmVycywgYW5kIGNsb3NlcyB0aGUgQXVkaW9Db250ZXh0LiAqL1xuICBkaXNwb3NlKCk6IHZvaWQ7XG59XG5cbmZ1bmN0aW9uIGNsYW1wMDEodjogbnVtYmVyKTogbnVtYmVyIHtcbiAgcmV0dXJuIE51bWJlci5pc0Zpbml0ZSh2KSA/IE1hdGgubWluKDEsIE1hdGgubWF4KDAsIHYpKSA6IDA7XG59XG5cbmFzeW5jIGZ1bmN0aW9uIHJlYWRTYXZlZE11dGUoa2V5OiBzdHJpbmcpOiBQcm9taXNlPGJvb2xlYW4gfCBudWxsPiB7XG4gIGNvbnN0IHZhbCA9IGF3YWl0IGxvYWRTdGF0ZTxib29sZWFuIHwgbnVsbD4oa2V5LCBudWxsKTtcbiAgcmV0dXJuIHR5cGVvZiB2YWwgPT09ICdib29sZWFuJyA/IHZhbCA6IG51bGw7XG59XG5cbmZ1bmN0aW9uIHdyaXRlU2F2ZWRNdXRlKGtleTogc3RyaW5nLCBtdXRlZDogYm9vbGVhbik6IHZvaWQge1xuICB2b2lkIHNhdmVTdGF0ZShrZXksIG11dGVkKTtcbn1cblxuLyoqIENyZWF0ZXMgYW4gZW5naW5lLWFnbm9zdGljIFdlYiBBdWRpbyBtYW5hZ2VyIHdpdGggYXV0b21hdGljIGdlc3R1cmUgdW5sb2NrLiAqL1xuZXhwb3J0IGZ1bmN0aW9uIGNyZWF0ZUF1ZGlvKG9wdGlvbnM6IEF1ZGlvT3B0aW9ucyA9IHt9KTogQXVkaW9NYW5hZ2VyIHtcbiAgbGV0IGJnbVZvbHVtZSA9IGNsYW1wMDEob3B0aW9ucy5iZ21Wb2x1bWUgPz8gMC41KTtcbiAgbGV0IHNmeFZvbHVtZSA9IGNsYW1wMDEob3B0aW9ucy5zZnhWb2x1bWUgPz8gMC44KTtcbiAgbGV0IG11dGVkID0gQm9vbGVhbihvcHRpb25zLm11dGVkID8/IGZhbHNlKTtcbiAgY29uc3QgbXV0ZVN0b3JhZ2VLZXkgPSBvcHRpb25zLm11dGVTdG9yYWdlS2V5O1xuICBjb25zdCBkZWZhdWx0U2Z4TWluR2FwTXMgPSBNYXRoLm1heCgwLCBvcHRpb25zLmRlZmF1bHRTZnhNaW5HYXBNcyA/PyA0MCk7XG4gIGNvbnN0IG5vdyA9IG9wdGlvbnMubm93ID8/ICgoKSA9PiBwZXJmb3JtYW5jZS5ub3coKSk7XG5cbiAgbGV0IGN0eDogQXVkaW9Db250ZXh0IHwgbnVsbCA9IG51bGw7XG4gIGxldCBtYXN0ZXJHYWluOiBHYWluTm9kZSB8IG51bGwgPSBudWxsO1xuICBsZXQgYmdtR2FpbjogR2Fpbk5vZGUgfCBudWxsID0gbnVsbDtcbiAgbGV0IHNmeEdhaW46IEdhaW5Ob2RlIHwgbnVsbCA9IG51bGw7XG4gIGxldCBkaXNwb3NlZCA9IGZhbHNlO1xuICBsZXQgbXV0ZUV4cGxpY2l0bHlTZXQgPSBmYWxzZTtcblxuICBjb25zdCByYXdCeXRlcyA9IG5ldyBNYXA8c3RyaW5nLCBBcnJheUJ1ZmZlcj4oKTtcbiAgY29uc3QgZGVjb2RlZCA9IG5ldyBNYXA8c3RyaW5nLCBBdWRpb0J1ZmZlcj4oKTtcbiAgY29uc3QgcGVuZGluZ0xvYWRzID0gbmV3IE1hcDxzdHJpbmcsIFByb21pc2U8dm9pZD4+KCk7XG4gIGNvbnN0IHJlZ2lzdGVyZWRLZXlzID0gbmV3IFNldDxzdHJpbmc+KCk7XG4gIGNvbnN0IHBlbmRpbmdEZWNvZGVzID0gbmV3IE1hcDxzdHJpbmcsIFByb21pc2U8QXVkaW9CdWZmZXIgfCBudWxsPj4oKTtcbiAgY29uc3QgbGFzdFNmeEF0ID0gbmV3IE1hcDxzdHJpbmcsIG51bWJlcj4oKTtcblxuICBsZXQgY3VycmVudEJnbToge1xuICAgIGtleTogc3RyaW5nO1xuICAgIHNvdXJjZTogQXVkaW9CdWZmZXJTb3VyY2VOb2RlO1xuICAgIGdhaW46IEdhaW5Ob2RlO1xuICB9IHwgbnVsbCA9IG51bGw7XG4gIGxldCBwZW5kaW5nQmdtOiB7a2V5OiBzdHJpbmc7IG9wdHM6IEJnbVBsYXlPcHRpb25zfSB8IG51bGwgPSBudWxsO1xuICBsZXQgbG9hZGluZ0JnbUtleTogc3RyaW5nIHwgbnVsbCA9IG51bGw7XG4gIGxldCBiZ21HZW5lcmF0aW9uID0gMDtcblxuICBpZiAobXV0ZVN0b3JhZ2VLZXkpIHtcbiAgICB2b2lkIHJlYWRTYXZlZE11dGUobXV0ZVN0b3JhZ2VLZXkpLnRoZW4oKHNhdmVkKSA9PiB7XG4gICAgICBpZiAoIWRpc3Bvc2VkICYmICFtdXRlRXhwbGljaXRseVNldCAmJiBzYXZlZCAhPT0gbnVsbCkge1xuICAgICAgICBtdXRlZCA9IHNhdmVkO1xuICAgICAgICBzeW5jR2FpbnMoKTtcbiAgICAgIH1cbiAgICB9KTtcbiAgfVxuXG4gIGZ1bmN0aW9uIHN5bmNHYWlucygpOiB2b2lkIHtcbiAgICBpZiAobWFzdGVyR2FpbikgbWFzdGVyR2Fpbi5nYWluLnZhbHVlID0gbXV0ZWQgPyAwIDogMTtcbiAgICBpZiAoYmdtR2FpbikgYmdtR2Fpbi5nYWluLnZhbHVlID0gYmdtVm9sdW1lO1xuICAgIGlmIChzZnhHYWluKSBzZnhHYWluLmdhaW4udmFsdWUgPSBzZnhWb2x1bWU7XG4gIH1cblxuICBmdW5jdGlvbiBlbnN1cmVDb250ZXh0KCk6IEF1ZGlvQ29udGV4dCB8IG51bGwge1xuICAgIGlmIChkaXNwb3NlZCkgcmV0dXJuIG51bGw7XG4gICAgaWYgKGN0eCkgcmV0dXJuIGN0eDtcbiAgICBjb25zdCBjdG9yID1cbiAgICAgIG9wdGlvbnMuY3JlYXRlQ29udGV4dCA/P1xuICAgICAgKCgpID0+IHtcbiAgICAgICAgY29uc3QgQXVkaW9DdHggPVxuICAgICAgICAgIGdsb2JhbFRoaXMuQXVkaW9Db250ZXh0ID8/XG4gICAgICAgICAgKGdsb2JhbFRoaXMgYXMge3dlYmtpdEF1ZGlvQ29udGV4dD86IHR5cGVvZiBBdWRpb0NvbnRleHR9KVxuICAgICAgICAgICAgLndlYmtpdEF1ZGlvQ29udGV4dDtcbiAgICAgICAgaWYgKCFBdWRpb0N0eCkgdGhyb3cgbmV3IEVycm9yKCdBdWRpb0NvbnRleHQgdW5hdmFpbGFibGUnKTtcbiAgICAgICAgcmV0dXJuIG5ldyBBdWRpb0N0eCgpO1xuICAgICAgfSk7XG4gICAgdHJ5IHtcbiAgICAgIGN0eCA9IGN0b3IoKTtcbiAgICAgIG1hc3RlckdhaW4gPSBjdHguY3JlYXRlR2FpbigpO1xuICAgICAgYmdtR2FpbiA9IGN0eC5jcmVhdGVHYWluKCk7XG4gICAgICBzZnhHYWluID0gY3R4LmNyZWF0ZUdhaW4oKTtcbiAgICAgIGJnbUdhaW4uY29ubmVjdChtYXN0ZXJHYWluKTtcbiAgICAgIHNmeEdhaW4uY29ubmVjdChtYXN0ZXJHYWluKTtcbiAgICAgIG1hc3RlckdhaW4uY29ubmVjdChjdHguZGVzdGluYXRpb24pO1xuICAgICAgc3luY0dhaW5zKCk7XG4gICAgICByZXR1cm4gY3R4O1xuICAgIH0gY2F0Y2gge1xuICAgICAgY3R4ID0gbnVsbDtcbiAgICAgIHJldHVybiBudWxsO1xuICAgIH1cbiAgfVxuXG4gIGFzeW5jIGZ1bmN0aW9uIGZldGNoQnl0ZXModXJsOiBzdHJpbmcgfCBVUkwpOiBQcm9taXNlPEFycmF5QnVmZmVyIHwgbnVsbD4ge1xuICAgIHRyeSB7XG4gICAgICAvLyBQbGFpbiBzdHJpbmcgZmV0Y2goKSB3b3JrcyBpbnNpZGUgdGhlIGJsb2I6IHByZXZpZXcgaWZyYW1lIGJyaWRnZS5cbiAgICAgIGNvbnN0IHJlcyA9IGF3YWl0IGZldGNoKFN0cmluZyh1cmwpKTtcbiAgICAgIGlmICghcmVzLm9rKSByZXR1cm4gbnVsbDtcbiAgICAgIHJldHVybiBhd2FpdCByZXMuYXJyYXlCdWZmZXIoKTtcbiAgICB9IGNhdGNoIHtcbiAgICAgIHJldHVybiBudWxsO1xuICAgIH1cbiAgfVxuXG4gIGFzeW5jIGZ1bmN0aW9uIHJlc29sdmVCdWZmZXIoa2V5T3JVcmw6IHN0cmluZyk6IFByb21pc2U8QXVkaW9CdWZmZXIgfCBudWxsPiB7XG4gICAgaWYgKGRpc3Bvc2VkKSByZXR1cm4gbnVsbDtcbiAgICBjb25zdCBjYWNoZWQgPSBkZWNvZGVkLmdldChrZXlPclVybCk7XG4gICAgaWYgKGNhY2hlZCkgcmV0dXJuIGNhY2hlZDtcbiAgICBjb25zdCBpbmZsaWdodCA9IHBlbmRpbmdEZWNvZGVzLmdldChrZXlPclVybCk7XG4gICAgaWYgKGluZmxpZ2h0KSByZXR1cm4gaW5mbGlnaHQ7XG5cbiAgICBjb25zdCB0YXNrID0gKGFzeW5jICgpID0+IHtcbiAgICAgIHRyeSB7XG4gICAgICAgIGNvbnN0IHBlbmRpbmdMb2FkID0gcGVuZGluZ0xvYWRzLmdldChrZXlPclVybCk7XG4gICAgICAgIGlmIChwZW5kaW5nTG9hZCkge1xuICAgICAgICAgIGF3YWl0IHBlbmRpbmdMb2FkO1xuICAgICAgICAgIGlmIChkaXNwb3NlZCkgcmV0dXJuIG51bGw7XG4gICAgICAgICAgY29uc3QgYWZ0ZXJMb2FkID0gZGVjb2RlZC5nZXQoa2V5T3JVcmwpO1xuICAgICAgICAgIGlmIChhZnRlckxvYWQpIHJldHVybiBhZnRlckxvYWQ7XG4gICAgICAgIH1cbiAgICAgICAgY29uc3QgYXVkaW9DdHggPSBlbnN1cmVDb250ZXh0KCk7XG4gICAgICAgIGlmICghYXVkaW9DdHgpIHJldHVybiBudWxsO1xuICAgICAgICBsZXQgYnl0ZXMgPSByYXdCeXRlcy5nZXQoa2V5T3JVcmwpO1xuICAgICAgICBpZiAoIWJ5dGVzKSB7XG4gICAgICAgICAgaWYgKHJlZ2lzdGVyZWRLZXlzLmhhcyhrZXlPclVybCkpIHJldHVybiBudWxsO1xuICAgICAgICAgIGNvbnN0IGZldGNoZWQgPSBhd2FpdCBmZXRjaEJ5dGVzKGtleU9yVXJsKTtcbiAgICAgICAgICBpZiAoIWZldGNoZWQgfHwgZGlzcG9zZWQpIHJldHVybiBudWxsO1xuICAgICAgICAgIGJ5dGVzID0gZmV0Y2hlZDtcbiAgICAgICAgfVxuICAgICAgICAvLyBTbGljZSBzbyBkZWNvZGVBdWRpb0RhdGEgZGV0YWNoaW5nIHRoZSBidWZmZXIgZG9lcyBub3QgY29ycnVwdCBjYWNoZS5cbiAgICAgICAgY29uc3QgYnVmID0gYXdhaXQgYXVkaW9DdHguZGVjb2RlQXVkaW9EYXRhKGJ5dGVzLnNsaWNlKDApKTtcbiAgICAgICAgaWYgKGRpc3Bvc2VkKSByZXR1cm4gbnVsbDtcbiAgICAgICAgcmF3Qnl0ZXMuZGVsZXRlKGtleU9yVXJsKTtcbiAgICAgICAgZGVjb2RlZC5zZXQoa2V5T3JVcmwsIGJ1Zik7XG4gICAgICAgIHJldHVybiBidWY7XG4gICAgICB9IGNhdGNoIHtcbiAgICAgICAgcmF3Qnl0ZXMuZGVsZXRlKGtleU9yVXJsKTtcbiAgICAgICAgcmV0dXJuIG51bGw7XG4gICAgICB9IGZpbmFsbHkge1xuICAgICAgICBwZW5kaW5nRGVjb2Rlcy5kZWxldGUoa2V5T3JVcmwpO1xuICAgICAgfVxuICAgIH0pKCk7XG4gICAgcGVuZGluZ0RlY29kZXMuc2V0KGtleU9yVXJsLCB0YXNrKTtcbiAgICByZXR1cm4gdGFzaztcbiAgfVxuXG4gIGZ1bmN0aW9uIHN0b3BCZ20oZmFkZU1zID0gMCk6IHZvaWQge1xuICAgIGJnbUdlbmVyYXRpb24rKztcbiAgICBwZW5kaW5nQmdtID0gbnVsbDtcbiAgICBsb2FkaW5nQmdtS2V5ID0gbnVsbDtcbiAgICBpZiAoIWN1cnJlbnRCZ20pIHJldHVybjtcbiAgICBjb25zdCBhY3RpdmUgPSBjdXJyZW50QmdtO1xuICAgIGN1cnJlbnRCZ20gPSBudWxsO1xuICAgIHRyeSB7XG4gICAgICBpZiAoZmFkZU1zID4gMCAmJiBjdHggJiYgYWN0aXZlLmdhaW4uZ2Fpbi5saW5lYXJSYW1wVG9WYWx1ZUF0VGltZSkge1xuICAgICAgICBjb25zdCB0ID0gY3R4LmN1cnJlbnRUaW1lO1xuICAgICAgICBhY3RpdmUuZ2Fpbi5nYWluLmNhbmNlbFNjaGVkdWxlZFZhbHVlcz8uKHQpO1xuICAgICAgICBhY3RpdmUuZ2Fpbi5nYWluLnNldFZhbHVlQXRUaW1lPy4oYWN0aXZlLmdhaW4uZ2Fpbi52YWx1ZSwgdCk7XG4gICAgICAgIGFjdGl2ZS5nYWluLmdhaW4ubGluZWFyUmFtcFRvVmFsdWVBdFRpbWUoMCwgdCArIGZhZGVNcyAvIDEwMDApO1xuICAgICAgICBhY3RpdmUuc291cmNlLnN0b3AodCArIGZhZGVNcyAvIDEwMDApO1xuICAgICAgfSBlbHNlIHtcbiAgICAgICAgYWN0aXZlLnNvdXJjZS5zdG9wKCk7XG4gICAgICB9XG4gICAgfSBjYXRjaCB7XG4gICAgICAvLyBTb3VyY2UgbWF5IGFscmVhZHkgaGF2ZSBlbmRlZC5cbiAgICB9XG4gIH1cblxuICBmdW5jdGlvbiBzdGFydEJnbU5vdyhrZXk6IHN0cmluZywgb3B0czogQmdtUGxheU9wdGlvbnMsIGdlbjogbnVtYmVyKTogdm9pZCB7XG4gICAgbG9hZGluZ0JnbUtleSA9IGtleTtcbiAgICB2b2lkIHJlc29sdmVCdWZmZXIoa2V5KS50aGVuKChidWZmZXIpID0+IHtcbiAgICAgIGlmIChnZW4gPT09IGJnbUdlbmVyYXRpb24gJiYgbG9hZGluZ0JnbUtleSA9PT0ga2V5KSB7XG4gICAgICAgIGxvYWRpbmdCZ21LZXkgPSBudWxsO1xuICAgICAgfVxuICAgICAgaWYgKGRpc3Bvc2VkIHx8IGdlbiAhPT0gYmdtR2VuZXJhdGlvbiB8fCAhYnVmZmVyIHx8ICFjdHggfHwgIWJnbUdhaW4pIHtcbiAgICAgICAgcmV0dXJuO1xuICAgICAgfVxuICAgICAgaWYgKGN0eC5zdGF0ZSA9PT0gJ3N1c3BlbmRlZCcpIHtcbiAgICAgICAgcGVuZGluZ0JnbSA9IHtrZXksIG9wdHN9O1xuICAgICAgICByZXR1cm47XG4gICAgICB9XG4gICAgICBjb25zdCBzb3VyY2UgPSBjdHguY3JlYXRlQnVmZmVyU291cmNlKCk7XG4gICAgICBjb25zdCBnYWluID0gY3R4LmNyZWF0ZUdhaW4oKTtcbiAgICAgIGNvbnN0IHRhcmdldFZvbCA9IGNsYW1wMDEob3B0cy52b2x1bWUgPz8gMSk7XG4gICAgICBzb3VyY2UuYnVmZmVyID0gYnVmZmVyO1xuICAgICAgc291cmNlLmxvb3AgPSBvcHRzLmxvb3AgPz8gdHJ1ZTtcbiAgICAgIHNvdXJjZS5jb25uZWN0KGdhaW4pO1xuICAgICAgZ2Fpbi5jb25uZWN0KGJnbUdhaW4pO1xuICAgICAgY29uc3QgZmFkZU1zID0gTWF0aC5tYXgoMCwgb3B0cy5mYWRlTXMgPz8gMCk7XG4gICAgICBpZiAoZmFkZU1zID4gMCAmJiBnYWluLmdhaW4ubGluZWFyUmFtcFRvVmFsdWVBdFRpbWUpIHtcbiAgICAgICAgY29uc3QgdCA9IGN0eC5jdXJyZW50VGltZTtcbiAgICAgICAgZ2Fpbi5nYWluLnNldFZhbHVlQXRUaW1lPy4oMCwgdCk7XG4gICAgICAgIGdhaW4uZ2Fpbi5saW5lYXJSYW1wVG9WYWx1ZUF0VGltZSh0YXJnZXRWb2wsIHQgKyBmYWRlTXMgLyAxMDAwKTtcbiAgICAgIH0gZWxzZSB7XG4gICAgICAgIGdhaW4uZ2Fpbi52YWx1ZSA9IHRhcmdldFZvbDtcbiAgICAgIH1cbiAgICAgIHNvdXJjZS5vbmVuZGVkID0gKCkgPT4ge1xuICAgICAgICBpZiAoY3VycmVudEJnbT8uc291cmNlID09PSBzb3VyY2UpIHtcbiAgICAgICAgICBjdXJyZW50QmdtID0gbnVsbDtcbiAgICAgICAgfVxuICAgICAgfTtcbiAgICAgIHNvdXJjZS5zdGFydCgpO1xuICAgICAgY3VycmVudEJnbSA9IHtrZXksIHNvdXJjZSwgZ2Fpbn07XG4gICAgfSk7XG4gIH1cblxuICBmdW5jdGlvbiBwbGF5QmdtKGtleU9yVXJsOiBzdHJpbmcsIG9wdHM6IEJnbVBsYXlPcHRpb25zID0ge30pOiB2b2lkIHtcbiAgICBpZiAoZGlzcG9zZWQpIHJldHVybjtcbiAgICBpZiAoY3VycmVudEJnbT8ua2V5ID09PSBrZXlPclVybCB8fCBsb2FkaW5nQmdtS2V5ID09PSBrZXlPclVybCkgcmV0dXJuO1xuICAgIHN0b3BCZ20ob3B0cy5mYWRlTXMgPz8gMCk7XG4gICAgY29uc3QgZ2VuID0gKytiZ21HZW5lcmF0aW9uO1xuICAgIGNvbnN0IGF1ZGlvQ3R4ID0gZW5zdXJlQ29udGV4dCgpO1xuICAgIGlmICghYXVkaW9DdHggfHwgYXVkaW9DdHguc3RhdGUgPT09ICdzdXNwZW5kZWQnKSB7XG4gICAgICBwZW5kaW5nQmdtID0ge2tleToga2V5T3JVcmwsIG9wdHN9O1xuICAgICAgcmV0dXJuO1xuICAgIH1cbiAgICBzdGFydEJnbU5vdyhrZXlPclVybCwgb3B0cywgZ2VuKTtcbiAgfVxuXG4gIGFzeW5jIGZ1bmN0aW9uIHVubG9jaygpOiBQcm9taXNlPHZvaWQ+IHtcbiAgICBpZiAoZGlzcG9zZWQpIHJldHVybjtcbiAgICBjb25zdCBhdWRpb0N0eCA9IGVuc3VyZUNvbnRleHQoKTtcbiAgICBpZiAoIWF1ZGlvQ3R4KSByZXR1cm47XG4gICAgaWYgKGF1ZGlvQ3R4LnN0YXRlID09PSAnc3VzcGVuZGVkJykge1xuICAgICAgdHJ5IHtcbiAgICAgICAgYXdhaXQgYXVkaW9DdHgucmVzdW1lKCk7XG4gICAgICB9IGNhdGNoIHtcbiAgICAgICAgcmV0dXJuO1xuICAgICAgfVxuICAgIH1cbiAgICBpZiAoYXVkaW9DdHguc3RhdGUgPT09ICdydW5uaW5nJykge1xuICAgICAgYWJvcnQuYWJvcnQoKTtcbiAgICAgIGlmIChwZW5kaW5nQmdtICYmICFkaXNwb3NlZCkge1xuICAgICAgICBjb25zdCB7a2V5LCBvcHRzfSA9IHBlbmRpbmdCZ207XG4gICAgICAgIHBlbmRpbmdCZ20gPSBudWxsO1xuICAgICAgICBzdGFydEJnbU5vdyhrZXksIG9wdHMsIGJnbUdlbmVyYXRpb24pO1xuICAgICAgfVxuICAgIH1cbiAgfVxuXG4gIGNvbnN0IGFib3J0ID0gbmV3IEFib3J0Q29udHJvbGxlcigpO1xuICBjb25zdCB3aW4gPSAoZ2xvYmFsVGhpcyBhcyB7d2luZG93PzogV2luZG93fSkud2luZG93O1xuICBpZiAod2luPy5hZGRFdmVudExpc3RlbmVyKSB7XG4gICAgY29uc3Qgb25HZXN0dXJlID0gKCkgPT4ge1xuICAgICAgdm9pZCB1bmxvY2soKTtcbiAgICB9O1xuICAgIHdpbi5hZGRFdmVudExpc3RlbmVyKCdwb2ludGVyZG93bicsIG9uR2VzdHVyZSwge3NpZ25hbDogYWJvcnQuc2lnbmFsfSk7XG4gICAgd2luLmFkZEV2ZW50TGlzdGVuZXIoJ2tleWRvd24nLCBvbkdlc3R1cmUsIHtzaWduYWw6IGFib3J0LnNpZ25hbH0pO1xuICB9XG5cbiAgcmV0dXJuIHtcbiAgICBnZXQgY29udGV4dCgpIHtcbiAgICAgIHJldHVybiBjdHg7XG4gICAgfSxcbiAgICBnZXQgYmdtR2FpbigpIHtcbiAgICAgIHJldHVybiBiZ21HYWluO1xuICAgIH0sXG4gICAgZ2V0IHNmeEdhaW4oKSB7XG4gICAgICByZXR1cm4gc2Z4R2FpbjtcbiAgICB9LFxuICAgIHVubG9jayxcbiAgICBhc3luYyBsb2FkKHRyYWNrcykge1xuICAgICAgaWYgKGRpc3Bvc2VkKSByZXR1cm4ge2xvYWRlZDogW10sIGZhaWxlZDogT2JqZWN0LmtleXModHJhY2tzKX07XG4gICAgICBjb25zdCBsb2FkZWQ6IHN0cmluZ1tdID0gW107XG4gICAgICBjb25zdCBmYWlsZWQ6IHN0cmluZ1tdID0gW107XG4gICAgICBhd2FpdCBQcm9taXNlLmFsbChcbiAgICAgICAgT2JqZWN0LmVudHJpZXModHJhY2tzKS5tYXAoKFtrZXksIHVybF0pID0+IHtcbiAgICAgICAgICByZWdpc3RlcmVkS2V5cy5hZGQoa2V5KTtcbiAgICAgICAgICBjb25zdCB0YXNrID0gKGFzeW5jICgpID0+IHtcbiAgICAgICAgICAgIGNvbnN0IGJ5dGVzID0gYXdhaXQgZmV0Y2hCeXRlcyh1cmwpO1xuICAgICAgICAgICAgaWYgKCFieXRlcyB8fCBkaXNwb3NlZCkge1xuICAgICAgICAgICAgICBmYWlsZWQucHVzaChrZXkpO1xuICAgICAgICAgICAgICByZXR1cm47XG4gICAgICAgICAgICB9XG4gICAgICAgICAgICBpZiAoY3R4KSB7XG4gICAgICAgICAgICAgIHRyeSB7XG4gICAgICAgICAgICAgICAgY29uc3QgYnVmID0gYXdhaXQgY3R4LmRlY29kZUF1ZGlvRGF0YShieXRlcy5zbGljZSgwKSk7XG4gICAgICAgICAgICAgICAgaWYgKGRpc3Bvc2VkKSB7XG4gICAgICAgICAgICAgICAgICBmYWlsZWQucHVzaChrZXkpO1xuICAgICAgICAgICAgICAgICAgcmV0dXJuO1xuICAgICAgICAgICAgICAgIH1cbiAgICAgICAgICAgICAgICBkZWNvZGVkLnNldChrZXksIGJ1Zik7XG4gICAgICAgICAgICAgICAgbG9hZGVkLnB1c2goa2V5KTtcbiAgICAgICAgICAgICAgICByZXR1cm47XG4gICAgICAgICAgICAgIH0gY2F0Y2gge1xuICAgICAgICAgICAgICAgIGZhaWxlZC5wdXNoKGtleSk7XG4gICAgICAgICAgICAgICAgcmV0dXJuO1xuICAgICAgICAgICAgICB9XG4gICAgICAgICAgICB9XG4gICAgICAgICAgICByYXdCeXRlcy5zZXQoa2V5LCBieXRlcyk7XG4gICAgICAgICAgICBsb2FkZWQucHVzaChrZXkpO1xuICAgICAgICAgIH0pKCk7XG4gICAgICAgICAgY29uc3QgdHJhY2tlZCA9IHRhc2suZmluYWxseSgoKSA9PiB7XG4gICAgICAgICAgICBpZiAocGVuZGluZ0xvYWRzLmdldChrZXkpID09PSB0cmFja2VkKSB7XG4gICAgICAgICAgICAgIHBlbmRpbmdMb2Fkcy5kZWxldGUoa2V5KTtcbiAgICAgICAgICAgIH1cbiAgICAgICAgICB9KTtcbiAgICAgICAgICBwZW5kaW5nTG9hZHMuc2V0KGtleSwgdHJhY2tlZCk7XG4gICAgICAgICAgcmV0dXJuIHRyYWNrZWQ7XG4gICAgICAgIH0pLFxuICAgICAgKTtcbiAgICAgIHJldHVybiB7bG9hZGVkLCBmYWlsZWR9O1xuICAgIH0sXG4gICAgcGxheUJnbSxcbiAgICBzdG9wQmdtLFxuICAgIHBsYXlTZngoa2V5T3JVcmwsIG9wdHMgPSB7fSkge1xuICAgICAgaWYgKGRpc3Bvc2VkIHx8IG11dGVkKSByZXR1cm47XG4gICAgICBjb25zdCBhdWRpb0N0eCA9IGVuc3VyZUNvbnRleHQoKTtcbiAgICAgIGlmICghYXVkaW9DdHggfHwgYXVkaW9DdHguc3RhdGUgPT09ICdzdXNwZW5kZWQnIHx8ICFzZnhHYWluKSByZXR1cm47XG4gICAgICBjb25zdCBtaW5HYXAgPSBvcHRzLm1pbkdhcE1zID8/IGRlZmF1bHRTZnhNaW5HYXBNcztcbiAgICAgIGNvbnN0IHQgPSBub3coKTtcbiAgICAgIGNvbnN0IHByZXYgPSBsYXN0U2Z4QXQuZ2V0KGtleU9yVXJsKTtcbiAgICAgIGlmIChtaW5HYXAgPiAwICYmIHByZXYgIT09IHVuZGVmaW5lZCAmJiB0IC0gcHJldiA8IG1pbkdhcCkgcmV0dXJuO1xuICAgICAgbGFzdFNmeEF0LnNldChrZXlPclVybCwgdCk7XG5cbiAgICAgIHZvaWQgcmVzb2x2ZUJ1ZmZlcihrZXlPclVybCkudGhlbigoYnVmZmVyKSA9PiB7XG4gICAgICAgIGlmIChkaXNwb3NlZCB8fCBtdXRlZCB8fCAhYnVmZmVyIHx8ICFjdHggfHwgIXNmeEdhaW4pIHJldHVybjtcbiAgICAgICAgY29uc3Qgc291cmNlID0gY3R4LmNyZWF0ZUJ1ZmZlclNvdXJjZSgpO1xuICAgICAgICBjb25zdCBnYWluID0gY3R4LmNyZWF0ZUdhaW4oKTtcbiAgICAgICAgc291cmNlLmJ1ZmZlciA9IGJ1ZmZlcjtcbiAgICAgICAgY29uc3QgYmFzZVJhdGUgPSBvcHRzLnJhdGUgPz8gMTtcbiAgICAgICAgY29uc3Qgaml0dGVyID0gb3B0cy5qaXR0ZXIgPz8gMDtcbiAgICAgICAgaWYgKHNvdXJjZS5wbGF5YmFja1JhdGUpIHtcbiAgICAgICAgICBzb3VyY2UucGxheWJhY2tSYXRlLnZhbHVlID1cbiAgICAgICAgICAgIGppdHRlciA+IDBcbiAgICAgICAgICAgICAgPyBNYXRoLm1heCgwLjI1LCBiYXNlUmF0ZSArIChNYXRoLnJhbmRvbSgpICogMiAtIDEpICogaml0dGVyKVxuICAgICAgICAgICAgICA6IGJhc2VSYXRlO1xuICAgICAgICB9XG4gICAgICAgIGdhaW4uZ2Fpbi52YWx1ZSA9IGNsYW1wMDEob3B0cy52b2x1bWUgPz8gMSk7XG4gICAgICAgIHNvdXJjZS5jb25uZWN0KGdhaW4pO1xuICAgICAgICBnYWluLmNvbm5lY3Qoc2Z4R2Fpbik7XG4gICAgICAgIHNvdXJjZS5zdGFydCgpO1xuICAgICAgfSk7XG4gICAgfSxcbiAgICBzZXRNdXRlZChuZXh0KSB7XG4gICAgICBtdXRlRXhwbGljaXRseVNldCA9IHRydWU7XG4gICAgICBtdXRlZCA9IEJvb2xlYW4obmV4dCk7XG4gICAgICBzeW5jR2FpbnMoKTtcbiAgICAgIGlmIChtdXRlU3RvcmFnZUtleSkgd3JpdGVTYXZlZE11dGUobXV0ZVN0b3JhZ2VLZXksIG11dGVkKTtcbiAgICB9LFxuICAgIHRvZ2dsZU11dGUoKSB7XG4gICAgICBtdXRlRXhwbGljaXRseVNldCA9IHRydWU7XG4gICAgICBtdXRlZCA9ICFtdXRlZDtcbiAgICAgIHN5bmNHYWlucygpO1xuICAgICAgaWYgKG11dGVTdG9yYWdlS2V5KSB3cml0ZVNhdmVkTXV0ZShtdXRlU3RvcmFnZUtleSwgbXV0ZWQpO1xuICAgICAgcmV0dXJuIG11dGVkO1xuICAgIH0sXG4gICAgaXNNdXRlZDogKCkgPT4gbXV0ZWQsXG4gICAgc2V0QmdtVm9sdW1lKHZvbHVtZSkge1xuICAgICAgYmdtVm9sdW1lID0gY2xhbXAwMSh2b2x1bWUpO1xuICAgICAgc3luY0dhaW5zKCk7XG4gICAgfSxcbiAgICBzZXRTZnhWb2x1bWUodm9sdW1lKSB7XG4gICAgICBzZnhWb2x1bWUgPSBjbGFtcDAxKHZvbHVtZSk7XG4gICAgICBzeW5jR2FpbnMoKTtcbiAgICB9LFxuICAgIGRpc3Bvc2UoKSB7XG4gICAgICBkaXNwb3NlZCA9IHRydWU7XG4gICAgICBzdG9wQmdtKCk7XG4gICAgICBhYm9ydC5hYm9ydCgpO1xuICAgICAgY29uc3QgdG9DbG9zZSA9IGN0eDtcbiAgICAgIGN0eCA9IG51bGw7XG4gICAgICBtYXN0ZXJHYWluID0gbnVsbDtcbiAgICAgIGJnbUdhaW4gPSBudWxsO1xuICAgICAgc2Z4R2FpbiA9IG51bGw7XG4gICAgICB2b2lkIHRvQ2xvc2U/LmNsb3NlPy4oKS5jYXRjaCgoKSA9PiB7fSk7XG4gICAgfSxcbiAgfTtcbn1cbiIsICJpbXBvcnQgeyBjcmVhdGVBdWRpbywgdHlwZSBBdWRpb01hbmFnZXIgfSBmcm9tICdAcGlsbG93Zm9ydC93ZWIta2l0L2F1ZGlvJztcblxuY29uc3QgTVVURV9LRVkgPSAnZm9vdGJhbGxfYXVjdGlvbl9tdXRlZF92MSc7XG5cbmV4cG9ydCBjbGFzcyBBdWN0aW9uQXVkaW8ge1xuICBwcml2YXRlIG1hbmFnZXI6IEF1ZGlvTWFuYWdlcjtcbiAgcHJpdmF0ZSBiZ21Mb2FkZWQgPSBmYWxzZTtcbiAgcHJpdmF0ZSBiZ21TdGFydGVkID0gZmFsc2U7XG5cbiAgY29uc3RydWN0b3IoKSB7XG4gICAgdGhpcy5tYW5hZ2VyID0gY3JlYXRlQXVkaW8oe1xuICAgICAgYmdtVm9sdW1lOiAwLjIyLFxuICAgICAgc2Z4Vm9sdW1lOiAwLjcyLFxuICAgICAgbXV0ZVN0b3JhZ2VLZXk6IE1VVEVfS0VZLFxuICAgICAgZGVmYXVsdFNmeE1pbkdhcE1zOiA0MCxcbiAgICB9KTtcbiAgfVxuXG4gIGFzeW5jIGluaXQoKTogUHJvbWlzZTx2b2lkPiB7XG4gICAgaWYgKHRoaXMuYmdtTG9hZGVkKSByZXR1cm47XG4gICAgdHJ5IHtcbiAgICAgIGNvbnN0IHJlcyA9IGF3YWl0IHRoaXMubWFuYWdlci5sb2FkKHtcbiAgICAgICAgYmdtOiAnYXNzZXRzL2F1ZGlvL2JnbV9hdWN0aW9uLm1wMycsXG4gICAgICB9KTtcbiAgICAgIHRoaXMuYmdtTG9hZGVkID0gcmVzLmxvYWRlZC5pbmNsdWRlcygnYmdtJyk7XG4gICAgfSBjYXRjaCB7XG4gICAgICB0aGlzLmJnbUxvYWRlZCA9IGZhbHNlO1xuICAgIH1cbiAgfVxuXG4gIHVubG9ja0FuZFN0YXJ0QmdtKCk6IHZvaWQge1xuICAgIHRoaXMubWFuYWdlci51bmxvY2soKTtcbiAgICBpZiAodGhpcy5iZ21Mb2FkZWQgJiYgIXRoaXMuYmdtU3RhcnRlZCAmJiAhdGhpcy5tYW5hZ2VyLmlzTXV0ZWQoKSkge1xuICAgICAgdGhpcy5iZ21TdGFydGVkID0gdHJ1ZTtcbiAgICAgIHRoaXMubWFuYWdlci5wbGF5QmdtKCdiZ20nLCB7IGxvb3A6IHRydWUsIHZvbHVtZTogMC4yLCBmYWRlTXM6IDkwMCB9KTtcbiAgICB9XG4gIH1cblxuICBpc011dGVkKCk6IGJvb2xlYW4ge1xuICAgIHJldHVybiB0aGlzLm1hbmFnZXIuaXNNdXRlZCgpO1xuICB9XG5cbiAgc2V0TXV0ZWQobXV0ZWQ6IGJvb2xlYW4pOiB2b2lkIHtcbiAgICB0aGlzLm1hbmFnZXIuc2V0TXV0ZWQobXV0ZWQpO1xuICAgIGlmICghbXV0ZWQpIHtcbiAgICAgIHRoaXMudW5sb2NrQW5kU3RhcnRCZ20oKTtcbiAgICB9XG4gIH1cblxuICB0b2dnbGVNdXRlKCk6IGJvb2xlYW4ge1xuICAgIGNvbnN0IG5leHQgPSB0aGlzLm1hbmFnZXIudG9nZ2xlTXV0ZSgpO1xuICAgIGlmICghbmV4dCkge1xuICAgICAgdGhpcy51bmxvY2tBbmRTdGFydEJnbSgpO1xuICAgIH1cbiAgICByZXR1cm4gbmV4dDtcbiAgfVxuXG4gIHByaXZhdGUgZ2V0U3ludGhCdXMoKTogeyBjdHg6IEF1ZGlvQ29udGV4dDsgb3V0OiBHYWluTm9kZSB9IHwgbnVsbCB7XG4gICAgaWYgKHRoaXMubWFuYWdlci5pc011dGVkKCkpIHJldHVybiBudWxsO1xuICAgIHRoaXMubWFuYWdlci51bmxvY2soKTtcbiAgICBjb25zdCBjdHggPSB0aGlzLm1hbmFnZXIuY29udGV4dDtcbiAgICBjb25zdCBvdXQgPSB0aGlzLm1hbmFnZXIuc2Z4R2FpbjtcbiAgICBpZiAoIWN0eCB8fCAhb3V0IHx8IGN0eC5zdGF0ZSA9PT0gJ2Nsb3NlZCcpIHJldHVybiBudWxsO1xuICAgIGlmIChjdHguc3RhdGUgPT09ICdzdXNwZW5kZWQnKSB7XG4gICAgICB2b2lkIGN0eC5yZXN1bWUoKTtcbiAgICB9XG4gICAgcmV0dXJuIHsgY3R4LCBvdXQgfTtcbiAgfVxuXG4gIC8qKiBTdWJ0bGUgY3Jpc3AgbWVjaGFuaWNhbCB0aWNrIG9uIGJpZCAqL1xuICBwbGF5QmlkVGljayhhbW91bnQ6IG51bWJlcik6IHZvaWQge1xuICAgIGNvbnN0IGJ1cyA9IHRoaXMuZ2V0U3ludGhCdXMoKTtcbiAgICBpZiAoIWJ1cykgcmV0dXJuO1xuICAgIGNvbnN0IHsgY3R4LCBvdXQgfSA9IGJ1cztcbiAgICBjb25zdCBub3cgPSBjdHguY3VycmVudFRpbWU7XG5cbiAgICBjb25zdCBiYXNlRnJlcSA9IDUyMCArIE1hdGgubWluKGFtb3VudCwgMTgpICogMjg7XG4gICAgY29uc3Qgb3NjID0gY3R4LmNyZWF0ZU9zY2lsbGF0b3IoKTtcbiAgICBjb25zdCBnYWluID0gY3R4LmNyZWF0ZUdhaW4oKTtcbiAgICBvc2MudHlwZSA9ICd0cmlhbmdsZSc7XG4gICAgb3NjLmZyZXF1ZW5jeS5zZXRWYWx1ZUF0VGltZShiYXNlRnJlcSwgbm93KTtcbiAgICBvc2MuZnJlcXVlbmN5LmV4cG9uZW50aWFsUmFtcFRvVmFsdWVBdFRpbWUoYmFzZUZyZXEgKiAxLjM4LCBub3cgKyAwLjA0NSk7XG5cbiAgICBnYWluLmdhaW4uc2V0VmFsdWVBdFRpbWUoMC4wMDAxLCBub3cpO1xuICAgIGdhaW4uZ2Fpbi5saW5lYXJSYW1wVG9WYWx1ZUF0VGltZSgwLjI0LCBub3cgKyAwLjAwNSk7XG4gICAgZ2Fpbi5nYWluLmV4cG9uZW50aWFsUmFtcFRvVmFsdWVBdFRpbWUoMC4wMDAxLCBub3cgKyAwLjA4KTtcblxuICAgIG9zYy5jb25uZWN0KGdhaW4pO1xuICAgIGdhaW4uY29ubmVjdChvdXQpO1xuICAgIG9zYy5zdGFydChub3cpO1xuICAgIG9zYy5zdG9wKG5vdyArIDAuMDkpO1xuXG4gICAgLy8gQ3Jpc3AgdHJhbnNpZW50IGNsaWNrIGhhcm1vbmljXG4gICAgY29uc3QgaGkgPSBjdHguY3JlYXRlT3NjaWxsYXRvcigpO1xuICAgIGNvbnN0IGhpR2FpbiA9IGN0eC5jcmVhdGVHYWluKCk7XG4gICAgaGkudHlwZSA9ICdzaW5lJztcbiAgICBoaS5mcmVxdWVuY3kuc2V0VmFsdWVBdFRpbWUoYmFzZUZyZXEgKiAyLjUsIG5vdyk7XG4gICAgaGlHYWluLmdhaW4uc2V0VmFsdWVBdFRpbWUoMC4wOSwgbm93KTtcbiAgICBoaUdhaW4uZ2Fpbi5leHBvbmVudGlhbFJhbXBUb1ZhbHVlQXRUaW1lKDAuMDAwMSwgbm93ICsgMC4wMjUpO1xuICAgIGhpLmNvbm5lY3QoaGlHYWluKTtcbiAgICBoaUdhaW4uY29ubmVjdChvdXQpO1xuICAgIGhpLnN0YXJ0KG5vdyk7XG4gICAgaGkuc3RvcChub3cgKyAwLjAzKTtcbiAgfVxuXG4gIC8qKiBTb2Z0IGxvdyB0YXAgb24gcGFzcyAqL1xuICBwbGF5UGFzcygpOiB2b2lkIHtcbiAgICBjb25zdCBidXMgPSB0aGlzLmdldFN5bnRoQnVzKCk7XG4gICAgaWYgKCFidXMpIHJldHVybjtcbiAgICBjb25zdCB7IGN0eCwgb3V0IH0gPSBidXM7XG4gICAgY29uc3Qgbm93ID0gY3R4LmN1cnJlbnRUaW1lO1xuXG4gICAgY29uc3Qgb3NjID0gY3R4LmNyZWF0ZU9zY2lsbGF0b3IoKTtcbiAgICBjb25zdCBnYWluID0gY3R4LmNyZWF0ZUdhaW4oKTtcbiAgICBvc2MudHlwZSA9ICdzaW5lJztcbiAgICBvc2MuZnJlcXVlbmN5LnNldFZhbHVlQXRUaW1lKDI0MCwgbm93KTtcbiAgICBvc2MuZnJlcXVlbmN5LmV4cG9uZW50aWFsUmFtcFRvVmFsdWVBdFRpbWUoMTQ1LCBub3cgKyAwLjExKTtcblxuICAgIGdhaW4uZ2Fpbi5zZXRWYWx1ZUF0VGltZSgwLjAwMDEsIG5vdyk7XG4gICAgZ2Fpbi5nYWluLmxpbmVhclJhbXBUb1ZhbHVlQXRUaW1lKDAuMTYsIG5vdyArIDAuMDEpO1xuICAgIGdhaW4uZ2Fpbi5leHBvbmVudGlhbFJhbXBUb1ZhbHVlQXRUaW1lKDAuMDAwMSwgbm93ICsgMC4xMyk7XG5cbiAgICBvc2MuY29ubmVjdChnYWluKTtcbiAgICBnYWluLmNvbm5lY3Qob3V0KTtcbiAgICBvc2Muc3RhcnQobm93KTtcbiAgICBvc2Muc3RvcChub3cgKyAwLjE0KTtcbiAgfVxuXG4gIC8qKiBMb3cgbXV0ZWQgdGh1bXAgLyBnYXZlbCBzdHJpa2Ugb24gU09MRCAqL1xuICBwbGF5U29sZEdhdmVsKCk6IHZvaWQge1xuICAgIGNvbnN0IGJ1cyA9IHRoaXMuZ2V0U3ludGhCdXMoKTtcbiAgICBpZiAoIWJ1cykgcmV0dXJuO1xuICAgIGNvbnN0IHsgY3R4LCBvdXQgfSA9IGJ1cztcbiAgICBjb25zdCBub3cgPSBjdHguY3VycmVudFRpbWU7XG5cbiAgICAvLyBMb3cgcmVzb25hbnQgdGh1bXBcbiAgICBjb25zdCBzdWIgPSBjdHguY3JlYXRlT3NjaWxsYXRvcigpO1xuICAgIGNvbnN0IHN1YkdhaW4gPSBjdHguY3JlYXRlR2FpbigpO1xuICAgIHN1Yi50eXBlID0gJ3NpbmUnO1xuICAgIHN1Yi5mcmVxdWVuY3kuc2V0VmFsdWVBdFRpbWUoMTQwLCBub3cpO1xuICAgIHN1Yi5mcmVxdWVuY3kuZXhwb25lbnRpYWxSYW1wVG9WYWx1ZUF0VGltZSg0OCwgbm93ICsgMC4yMik7XG5cbiAgICBzdWJHYWluLmdhaW4uc2V0VmFsdWVBdFRpbWUoMC4wMDAxLCBub3cpO1xuICAgIHN1YkdhaW4uZ2Fpbi5saW5lYXJSYW1wVG9WYWx1ZUF0VGltZSgwLjQ1LCBub3cgKyAwLjAwOCk7XG4gICAgc3ViR2Fpbi5nYWluLmV4cG9uZW50aWFsUmFtcFRvVmFsdWVBdFRpbWUoMC4wMDAxLCBub3cgKyAwLjI4KTtcblxuICAgIHN1Yi5jb25uZWN0KHN1YkdhaW4pO1xuICAgIHN1YkdhaW4uY29ubmVjdChvdXQpO1xuICAgIHN1Yi5zdGFydChub3cpO1xuICAgIHN1Yi5zdG9wKG5vdyArIDAuMyk7XG5cbiAgICAvLyBNdXRlZCB3b29kZW4ga25vY2sgdHJhbnNpZW50XG4gICAgY29uc3Qgd29vZCA9IGN0eC5jcmVhdGVPc2NpbGxhdG9yKCk7XG4gICAgY29uc3Qgd29vZEZpbHRlciA9IGN0eC5jcmVhdGVCaXF1YWRGaWx0ZXIoKTtcbiAgICBjb25zdCB3b29kR2FpbiA9IGN0eC5jcmVhdGVHYWluKCk7XG4gICAgd29vZC50eXBlID0gJ3RyaWFuZ2xlJztcbiAgICB3b29kLmZyZXF1ZW5jeS5zZXRWYWx1ZUF0VGltZSgzNDAsIG5vdyk7XG4gICAgd29vZC5mcmVxdWVuY3kuZXhwb25lbnRpYWxSYW1wVG9WYWx1ZUF0VGltZSgxMjAsIG5vdyArIDAuMDcpO1xuXG4gICAgd29vZEZpbHRlci50eXBlID0gJ2JhbmRwYXNzJztcbiAgICB3b29kRmlsdGVyLmZyZXF1ZW5jeS5zZXRWYWx1ZUF0VGltZSg0MjAsIG5vdyk7XG4gICAgd29vZEZpbHRlci5RLnNldFZhbHVlQXRUaW1lKDIuNCwgbm93KTtcblxuICAgIHdvb2RHYWluLmdhaW4uc2V0VmFsdWVBdFRpbWUoMC4zMiwgbm93KTtcbiAgICB3b29kR2Fpbi5nYWluLmV4cG9uZW50aWFsUmFtcFRvVmFsdWVBdFRpbWUoMC4wMDAxLCBub3cgKyAwLjA5KTtcblxuICAgIHdvb2QuY29ubmVjdCh3b29kRmlsdGVyKTtcbiAgICB3b29kRmlsdGVyLmNvbm5lY3Qod29vZEdhaW4pO1xuICAgIHdvb2RHYWluLmNvbm5lY3Qob3V0KTtcbiAgICB3b29kLnN0YXJ0KG5vdyk7XG4gICAgd29vZC5zdG9wKG5vdyArIDAuMSk7XG4gIH1cblxuICAvKiogU3VidGxlIGNhcmQgZmxpcCB3aG9vc2ggKi9cbiAgcGxheUNhcmRGbGlwKCk6IHZvaWQge1xuICAgIGNvbnN0IGJ1cyA9IHRoaXMuZ2V0U3ludGhCdXMoKTtcbiAgICBpZiAoIWJ1cykgcmV0dXJuO1xuICAgIGNvbnN0IHsgY3R4LCBvdXQgfSA9IGJ1cztcbiAgICBjb25zdCBub3cgPSBjdHguY3VycmVudFRpbWU7XG5cbiAgICBjb25zdCBvc2MgPSBjdHguY3JlYXRlT3NjaWxsYXRvcigpO1xuICAgIGNvbnN0IGdhaW4gPSBjdHguY3JlYXRlR2FpbigpO1xuICAgIG9zYy50eXBlID0gJ3NpbmUnO1xuICAgIG9zYy5mcmVxdWVuY3kuc2V0VmFsdWVBdFRpbWUoMzEwLCBub3cpO1xuICAgIG9zYy5mcmVxdWVuY3kuZXhwb25lbnRpYWxSYW1wVG9WYWx1ZUF0VGltZSg1OTAsIG5vdyArIDAuMDkpO1xuXG4gICAgZ2Fpbi5nYWluLnNldFZhbHVlQXRUaW1lKDAuMDAwMSwgbm93KTtcbiAgICBnYWluLmdhaW4ubGluZWFyUmFtcFRvVmFsdWVBdFRpbWUoMC4wOCwgbm93ICsgMC4wMik7XG4gICAgZ2Fpbi5nYWluLmV4cG9uZW50aWFsUmFtcFRvVmFsdWVBdFRpbWUoMC4wMDAxLCBub3cgKyAwLjExKTtcblxuICAgIG9zYy5jb25uZWN0KGdhaW4pO1xuICAgIGdhaW4uY29ubmVjdChvdXQpO1xuICAgIG9zYy5zdGFydChub3cpO1xuICAgIG9zYy5zdG9wKG5vdyArIDAuMTIpO1xuICB9XG5cbiAgLyoqIFN1YnRsZSB1cmdlbnQgdGljayBmb3IgbGFzdCAzIHNlY29uZHMgb2YgdHVybiB0aW1lciAqL1xuICBwbGF5VGltZXJUaWNrKCk6IHZvaWQge1xuICAgIGNvbnN0IGJ1cyA9IHRoaXMuZ2V0U3ludGhCdXMoKTtcbiAgICBpZiAoIWJ1cykgcmV0dXJuO1xuICAgIGNvbnN0IHsgY3R4LCBvdXQgfSA9IGJ1cztcbiAgICBjb25zdCBub3cgPSBjdHguY3VycmVudFRpbWU7XG5cbiAgICBjb25zdCBvc2MgPSBjdHguY3JlYXRlT3NjaWxsYXRvcigpO1xuICAgIGNvbnN0IGdhaW4gPSBjdHguY3JlYXRlR2FpbigpO1xuICAgIG9zYy50eXBlID0gJ3NpbmUnO1xuICAgIG9zYy5mcmVxdWVuY3kuc2V0VmFsdWVBdFRpbWUoODgwLCBub3cpO1xuICAgIGdhaW4uZ2Fpbi5zZXRWYWx1ZUF0VGltZSgwLjA4LCBub3cpO1xuICAgIGdhaW4uZ2Fpbi5leHBvbmVudGlhbFJhbXBUb1ZhbHVlQXRUaW1lKDAuMDAwMSwgbm93ICsgMC4wNCk7XG5cbiAgICBvc2MuY29ubmVjdChnYWluKTtcbiAgICBnYWluLmNvbm5lY3Qob3V0KTtcbiAgICBvc2Muc3RhcnQobm93KTtcbiAgICBvc2Muc3RvcChub3cgKyAwLjA1KTtcbiAgfVxuXG4gIC8qKiBCcmllZiBjbGVhbiBjaGltZSBvbiBtYXRjaCBlbmQgKi9cbiAgcGxheU1hdGNoRW5kKCk6IHZvaWQge1xuICAgIGNvbnN0IGJ1cyA9IHRoaXMuZ2V0U3ludGhCdXMoKTtcbiAgICBpZiAoIWJ1cykgcmV0dXJuO1xuICAgIGNvbnN0IHsgY3R4LCBvdXQgfSA9IGJ1cztcbiAgICBjb25zdCBub3cgPSBjdHguY3VycmVudFRpbWU7XG5cbiAgICBjb25zdCBub3RlcyA9IFs1MjMuMjUsIDY1OS4yNSwgNzgzLjk5LCAxMDQ2LjVdO1xuICAgIG5vdGVzLmZvckVhY2goKGZyZXEsIGlkeCkgPT4ge1xuICAgICAgY29uc3Qgc3RhcnQgPSBub3cgKyBpZHggKiAwLjA4NTtcbiAgICAgIGNvbnN0IG9zYyA9IGN0eC5jcmVhdGVPc2NpbGxhdG9yKCk7XG4gICAgICBjb25zdCBnYWluID0gY3R4LmNyZWF0ZUdhaW4oKTtcbiAgICAgIG9zYy50eXBlID0gJ3NpbmUnO1xuICAgICAgb3NjLmZyZXF1ZW5jeS5zZXRWYWx1ZUF0VGltZShmcmVxLCBzdGFydCk7XG5cbiAgICAgIGdhaW4uZ2Fpbi5zZXRWYWx1ZUF0VGltZSgwLjAwMDEsIHN0YXJ0KTtcbiAgICAgIGdhaW4uZ2Fpbi5saW5lYXJSYW1wVG9WYWx1ZUF0VGltZSgwLjE2LCBzdGFydCArIDAuMDE1KTtcbiAgICAgIGdhaW4uZ2Fpbi5leHBvbmVudGlhbFJhbXBUb1ZhbHVlQXRUaW1lKDAuMDAwMSwgc3RhcnQgKyAwLjY1KTtcblxuICAgICAgb3NjLmNvbm5lY3QoZ2Fpbik7XG4gICAgICBnYWluLmNvbm5lY3Qob3V0KTtcbiAgICAgIG9zYy5zdGFydChzdGFydCk7XG4gICAgICBvc2Muc3RvcChzdGFydCArIDAuNjgpO1xuICAgIH0pO1xuICB9XG5cbiAgLyoqIFN1YnRsZSB0YWN0aWxlIFVJIGNsaWNrICovXG4gIHBsYXlVaVRhcCgpOiB2b2lkIHtcbiAgICBjb25zdCBidXMgPSB0aGlzLmdldFN5bnRoQnVzKCk7XG4gICAgaWYgKCFidXMpIHJldHVybjtcbiAgICBjb25zdCB7IGN0eCwgb3V0IH0gPSBidXM7XG4gICAgY29uc3Qgbm93ID0gY3R4LmN1cnJlbnRUaW1lO1xuXG4gICAgY29uc3Qgb3NjID0gY3R4LmNyZWF0ZU9zY2lsbGF0b3IoKTtcbiAgICBjb25zdCBnYWluID0gY3R4LmNyZWF0ZUdhaW4oKTtcbiAgICBvc2MudHlwZSA9ICdzaW5lJztcbiAgICBvc2MuZnJlcXVlbmN5LnNldFZhbHVlQXRUaW1lKDY0MCwgbm93KTtcbiAgICBvc2MuZnJlcXVlbmN5LmV4cG9uZW50aWFsUmFtcFRvVmFsdWVBdFRpbWUoNDIwLCBub3cgKyAwLjAyOCk7XG5cbiAgICBnYWluLmdhaW4uc2V0VmFsdWVBdFRpbWUoMC4wOCwgbm93KTtcbiAgICBnYWluLmdhaW4uZXhwb25lbnRpYWxSYW1wVG9WYWx1ZUF0VGltZSgwLjAwMDEsIG5vdyArIDAuMDMyKTtcblxuICAgIG9zYy5jb25uZWN0KGdhaW4pO1xuICAgIGdhaW4uY29ubmVjdChvdXQpO1xuICAgIG9zYy5zdGFydChub3cpO1xuICAgIG9zYy5zdG9wKG5vdyArIDAuMDQpO1xuICB9XG59XG4iLCAiaW1wb3J0IHR5cGUgeyBQbGF5ZXIgfSBmcm9tICcuL3R5cGVzJztcblxuZXhwb3J0IGNvbnN0IFBMQVlFUlNfREI6IFBsYXllcltdID0gW1xuICAvLyA9PT09PT09PT09PT09PT09PT09PT09PT0gR09BTEtFRVBFUlMgKDI0KSA9PT09PT09PT09PT09PT09PT09PT09PT1cbiAge1wiaWRcIjpcInAwMDFcIixcIm5hbWVcIjpcIlRvbVx1MDBFMXMgQmVuXHUwMEVEdGV6XCIsXCJuYXRpb25cIjpcIkFyZ2VudGluYVwiLFwiZmxhZ1wiOlwiXHVEODNDXHVEREU2XHVEODNDXHVEREY3XCIsXCJjbHViXCI6XCJQYW1wYSBBenVsIENBXCIsXCJwb3NpdGlvblwiOlwiR0tcIixcImFnZVwiOjI5LFwiaGVpZ2h0Q21cIjoxOTMsXCJyYXRpbmdcIjo5MSxcInN0YXRzXCI6e1wiZGl2XCI6OTEsXCJoYW5cIjo4OCxcInJlZlwiOjkzLFwicG9zXCI6OTB9LFwiaW1hZ2VcIjpcIlwifSxcbiAge1wiaWRcIjpcInAwMDJcIixcIm5hbWVcIjpcIkx1a2FzIExpbmRlbWFublwiLFwibmF0aW9uXCI6XCJHZXJtYW55XCIsXCJmbGFnXCI6XCJcdUQ4M0NcdURERTlcdUQ4M0NcdURERUFcIixcImNsdWJcIjpcIlJoZWlud2VyayAwNFwiLFwicG9zaXRpb25cIjpcIkdLXCIsXCJhZ2VcIjozMSxcImhlaWdodENtXCI6MTk0LFwicmF0aW5nXCI6OTIsXCJzdGF0c1wiOntcImRpdlwiOjkwLFwiaGFuXCI6OTIsXCJyZWZcIjo5MSxcInBvc1wiOjkzfSxcImltYWdlXCI6XCJcIn0sXG4gIHtcImlkXCI6XCJwMDAzXCIsXCJuYW1lXCI6XCJSYWZhZWwgQ291dGluaG9cIixcIm5hdGlvblwiOlwiQnJhemlsXCIsXCJmbGFnXCI6XCJcdUQ4M0NcdURERTdcdUQ4M0NcdURERjdcIixcImNsdWJcIjpcIkJhaGlhIFZlcmRlIEZDXCIsXCJwb3NpdGlvblwiOlwiR0tcIixcImFnZVwiOjI4LFwiaGVpZ2h0Q21cIjoxOTEsXCJyYXRpbmdcIjo5MCxcInN0YXRzXCI6e1wiZGl2XCI6ODksXCJoYW5cIjo4OSxcInJlZlwiOjkxLFwicG9zXCI6OTB9LFwiaW1hZ2VcIjpcIlwifSxcbiAge1wiaWRcIjpcInAwMDRcIixcIm5hbWVcIjpcIk1hdHRlbyBCZWxsaW5pXCIsXCJuYXRpb25cIjpcIkl0YWx5XCIsXCJmbGFnXCI6XCJcdUQ4M0NcdURERUVcdUQ4M0NcdURERjlcIixcImNsdWJcIjpcIkF1cmVsaWEgQ2FsY2lvXCIsXCJwb3NpdGlvblwiOlwiR0tcIixcImFnZVwiOjI1LFwiaGVpZ2h0Q21cIjoxOTYsXCJyYXRpbmdcIjo5MCxcInN0YXRzXCI6e1wiZGl2XCI6OTIsXCJoYW5cIjo4NixcInJlZlwiOjkyLFwicG9zXCI6ODh9LFwiaW1hZ2VcIjpcIlwifSxcbiAge1wiaWRcIjpcInAwMDVcIixcIm5hbWVcIjpcIkJlbm9cdTAwRUV0IERlbGFjcm9peFwiLFwibmF0aW9uXCI6XCJGcmFuY2VcIixcImZsYWdcIjpcIlx1RDgzQ1x1RERFQlx1RDgzQ1x1RERGN1wiLFwiY2x1YlwiOlwiTW9udGNsYWlyIE9seW1waXF1ZVwiLFwicG9zaXRpb25cIjpcIkdLXCIsXCJhZ2VcIjoyNyxcImhlaWdodENtXCI6MTkwLFwicmF0aW5nXCI6ODksXCJzdGF0c1wiOntcImRpdlwiOjkwLFwiaGFuXCI6ODcsXCJyZWZcIjo5MSxcInBvc1wiOjg4fSxcImltYWdlXCI6XCJcIn0sXG4gIHtcImlkXCI6XCJwMDA2XCIsXCJuYW1lXCI6XCJKb3JpcyBWZXJtZXVsZW5cIixcIm5hdGlvblwiOlwiQmVsZ2l1bVwiLFwiZmxhZ1wiOlwiXHVEODNDXHVEREU3XHVEODNDXHVEREVBXCIsXCJjbHViXCI6XCJTaWx2ZXJjb2FzdCBGQ1wiLFwicG9zaXRpb25cIjpcIkdLXCIsXCJhZ2VcIjozMCxcImhlaWdodENtXCI6MTk4LFwicmF0aW5nXCI6OTEsXCJzdGF0c1wiOntcImRpdlwiOjg4LFwiaGFuXCI6OTEsXCJyZWZcIjo5MixcInBvc1wiOjkxfSxcImltYWdlXCI6XCJcIn0sXG4gIHtcImlkXCI6XCJwMDA3XCIsXCJuYW1lXCI6XCJcdTAwQzFsdmFybyBTYWxnYWRvXCIsXCJuYXRpb25cIjpcIlNwYWluXCIsXCJmbGFnXCI6XCJcdUQ4M0NcdURERUFcdUQ4M0NcdURERjhcIixcImNsdWJcIjpcIlNvbGFyYSBTQ1wiLFwicG9zaXRpb25cIjpcIkdLXCIsXCJhZ2VcIjoyNixcImhlaWdodENtXCI6MTg5LFwicmF0aW5nXCI6ODcsXCJzdGF0c1wiOntcImRpdlwiOjg4LFwiaGFuXCI6ODUsXCJyZWZcIjo4OSxcInBvc1wiOjg2fSxcImltYWdlXCI6XCJcIn0sXG4gIHtcImlkXCI6XCJwMDA4XCIsXCJuYW1lXCI6XCJDYWxsdW0gSGFyZ3JlYXZlc1wiLFwibmF0aW9uXCI6XCJFbmdsYW5kXCIsXCJmbGFnXCI6XCJcdUQ4M0NcdURGRjRcdURCNDBcdURDNjdcdURCNDBcdURDNjJcdURCNDBcdURDNjVcdURCNDBcdURDNkVcdURCNDBcdURDNjdcdURCNDBcdURDN0ZcIixcImNsdWJcIjpcIlRoYW1lcyBBbGJpb25cIixcInBvc2l0aW9uXCI6XCJHS1wiLFwiYWdlXCI6MjgsXCJoZWlnaHRDbVwiOjE4OCxcInJhdGluZ1wiOjg2LFwic3RhdHNcIjp7XCJkaXZcIjo4NyxcImhhblwiOjg0LFwicmVmXCI6ODgsXCJwb3NcIjo4NX0sXCJpbWFnZVwiOlwiXCJ9LFxuICB7XCJpZFwiOlwicDAwOVwiLFwibmFtZVwiOlwiRGlvZ28gUGVpeG90b1wiLFwibmF0aW9uXCI6XCJQb3J0dWdhbFwiLFwiZmxhZ1wiOlwiXHVEODNDXHVEREY1XHVEODNDXHVEREY5XCIsXCJjbHViXCI6XCJTcG9ydGluZyBMdXNpdGFuaWFcIixcInBvc2l0aW9uXCI6XCJHS1wiLFwiYWdlXCI6MjQsXCJoZWlnaHRDbVwiOjE4NyxcInJhdGluZ1wiOjg2LFwic3RhdHNcIjp7XCJkaXZcIjo4NyxcImhhblwiOjg0LFwicmVmXCI6ODgsXCJwb3NcIjo4NH0sXCJpbWFnZVwiOlwiXCJ9LFxuICB7XCJpZFwiOlwicDAxMFwiLFwibmFtZVwiOlwiVGFyaXEgRWwtTWFuc291cmlcIixcIm5hdGlvblwiOlwiTW9yb2Njb1wiLFwiZmxhZ1wiOlwiXHVEODNDXHVEREYyXHVEODNDXHVEREU2XCIsXCJjbHViXCI6XCJBdGxhcyBNYWdocmViXCIsXCJwb3NpdGlvblwiOlwiR0tcIixcImFnZVwiOjMxLFwiaGVpZ2h0Q21cIjoxOTIsXCJyYXRpbmdcIjo4NyxcInN0YXRzXCI6e1wiZGl2XCI6ODYsXCJoYW5cIjo4NixcInJlZlwiOjg5LFwicG9zXCI6ODd9LFwiaW1hZ2VcIjpcIlwifSxcbiAge1wiaWRcIjpcInAwMTFcIixcIm5hbWVcIjpcIkRhYW4gVmVybWVlclwiLFwibmF0aW9uXCI6XCJOZXRoZXJsYW5kc1wiLFwiZmxhZ1wiOlwiXHVEODNDXHVEREYzXHVEODNDXHVEREYxXCIsXCJjbHViXCI6XCJIYXJib3J2aWV3IEZDXCIsXCJwb3NpdGlvblwiOlwiR0tcIixcImFnZVwiOjIzLFwiaGVpZ2h0Q21cIjoxOTMsXCJyYXRpbmdcIjo4NCxcInN0YXRzXCI6e1wiZGl2XCI6ODUsXCJoYW5cIjo4MixcInJlZlwiOjg2LFwicG9zXCI6ODN9LFwiaW1hZ2VcIjpcIlwifSxcbiAge1wiaWRcIjpcInAwMTJcIixcIm5hbWVcIjpcIkx1a2EgS292YVx1MDEwRGV2aVx1MDEwN1wiLFwibmF0aW9uXCI6XCJDcm9hdGlhXCIsXCJmbGFnXCI6XCJcdUQ4M0NcdURERURcdUQ4M0NcdURERjdcIixcImNsdWJcIjpcIlZsdGF2YSBTcG9ydGluZ1wiLFwicG9zaXRpb25cIjpcIkdLXCIsXCJhZ2VcIjoyOSxcImhlaWdodENtXCI6MTg4LFwicmF0aW5nXCI6ODUsXCJzdGF0c1wiOntcImRpdlwiOjg2LFwiaGFuXCI6ODMsXCJyZWZcIjo4OCxcInBvc1wiOjg0fSxcImltYWdlXCI6XCJcIn0sXG4gIHtcImlkXCI6XCJwMDEzXCIsXCJuYW1lXCI6XCJLYW1pbCBLb3dhbGN6eWtcIixcIm5hdGlvblwiOlwiUG9sYW5kXCIsXCJmbGFnXCI6XCJcdUQ4M0NcdURERjVcdUQ4M0NcdURERjFcIixcImNsdWJcIjpcIkFscGVudmVyZWluIEZDXCIsXCJwb3NpdGlvblwiOlwiR0tcIixcImFnZVwiOjMyLFwiaGVpZ2h0Q21cIjoxOTUsXCJyYXRpbmdcIjo4NixcInN0YXRzXCI6e1wiZGl2XCI6ODUsXCJoYW5cIjo4NixcInJlZlwiOjg3LFwicG9zXCI6ODZ9LFwiaW1hZ2VcIjpcIlwifSxcbiAge1wiaWRcIjpcInAwMTRcIixcIm5hbWVcIjpcIkZhYmlhbiBLZWxsZXJcIixcIm5hdGlvblwiOlwiU3dpdHplcmxhbmRcIixcImZsYWdcIjpcIlx1RDgzQ1x1RERFOFx1RDgzQ1x1RERFRFwiLFwiY2x1YlwiOlwiQWxwZW52ZXJlaW4gRkNcIixcInBvc2l0aW9uXCI6XCJHS1wiLFwiYWdlXCI6MzAsXCJoZWlnaHRDbVwiOjE4NSxcInJhdGluZ1wiOjg1LFwic3RhdHNcIjp7XCJkaXZcIjo4NyxcImhhblwiOjg0LFwicmVmXCI6ODgsXCJwb3NcIjo4NX0sXCJpbWFnZVwiOlwiXCJ9LFxuICB7XCJpZFwiOlwicDAxNVwiLFwibmFtZVwiOlwiTW91c3NhIERpYWduZVwiLFwibmF0aW9uXCI6XCJTZW5lZ2FsXCIsXCJmbGFnXCI6XCJcdUQ4M0NcdURERjhcdUQ4M0NcdURERjNcIixcImNsdWJcIjpcIlNhdmFubmEgU3RhcnNcIixcInBvc2l0aW9uXCI6XCJHS1wiLFwiYWdlXCI6MjksXCJoZWlnaHRDbVwiOjE5NCxcInJhdGluZ1wiOjg0LFwic3RhdHNcIjp7XCJkaXZcIjo4NSxcImhhblwiOjgzLFwicmVmXCI6ODYsXCJwb3NcIjo4M30sXCJpbWFnZVwiOlwiXCJ9LFxuICB7XCJpZFwiOlwicDAxNlwiLFwibmFtZVwiOlwiSGVucmlrIFNvbGJha2tlblwiLFwibmF0aW9uXCI6XCJEZW5tYXJrXCIsXCJmbGFnXCI6XCJcdUQ4M0NcdURERTlcdUQ4M0NcdURERjBcIixcImNsdWJcIjpcIk5vcmR2aWsgVW5pdGVkXCIsXCJwb3NpdGlvblwiOlwiR0tcIixcImFnZVwiOjI3LFwiaGVpZ2h0Q21cIjoxOTEsXCJyYXRpbmdcIjo4MyxcInN0YXRzXCI6e1wiZGl2XCI6ODQsXCJoYW5cIjo4MixcInJlZlwiOjg1LFwicG9zXCI6ODJ9LFwiaW1hZ2VcIjpcIlwifSxcbiAge1wiaWRcIjpcInAwMTdcIixcIm5hbWVcIjpcIktlbmppIFRha2FoYXNoaVwiLFwibmF0aW9uXCI6XCJKYXBhblwiLFwiZmxhZ1wiOlwiXHVEODNDXHVEREVGXHVEODNDXHVEREY1XCIsXCJjbHViXCI6XCJTYWt1cmEgTWV0cm9cIixcInBvc2l0aW9uXCI6XCJHS1wiLFwiYWdlXCI6MjUsXCJoZWlnaHRDbVwiOjE4OSxcInJhdGluZ1wiOjgyLFwic3RhdHNcIjp7XCJkaXZcIjo4NCxcImhhblwiOjgwLFwicmVmXCI6ODUsXCJwb3NcIjo4MX0sXCJpbWFnZVwiOlwiXCJ9LFxuICB7XCJpZFwiOlwicDAxOFwiLFwibmFtZVwiOlwiRXN0ZWJhbiBNb3JhbGVzXCIsXCJuYXRpb25cIjpcIlVydWd1YXlcIixcImZsYWdcIjpcIlx1RDgzQ1x1RERGQVx1RDgzQ1x1RERGRVwiLFwiY2x1YlwiOlwiVGllcnJhIFJvamFcIixcInBvc2l0aW9uXCI6XCJHS1wiLFwiYWdlXCI6MjgsXCJoZWlnaHRDbVwiOjE5MCxcInJhdGluZ1wiOjgzLFwic3RhdHNcIjp7XCJkaXZcIjo4MyxcImhhblwiOjgyLFwicmVmXCI6ODUsXCJwb3NcIjo4M30sXCJpbWFnZVwiOlwiXCJ9LFxuICB7XCJpZFwiOlwicDAxOVwiLFwibmFtZVwiOlwiQ2FsZWIgSG9sbG93YXlcIixcIm5hdGlvblwiOlwiVVNBXCIsXCJmbGFnXCI6XCJcdUQ4M0NcdURERkFcdUQ4M0NcdURERjhcIixcImNsdWJcIjpcIkNyb3duaGFsbCBGQ1wiLFwicG9zaXRpb25cIjpcIkdLXCIsXCJhZ2VcIjoyNyxcImhlaWdodENtXCI6MTkxLFwicmF0aW5nXCI6ODEsXCJzdGF0c1wiOntcImRpdlwiOjgyLFwiaGFuXCI6ODAsXCJyZWZcIjo4MyxcInBvc1wiOjgwfSxcImltYWdlXCI6XCJcIn0sXG4gIHtcImlkXCI6XCJwMDIwXCIsXCJuYW1lXCI6XCJSb2RyaWdvIENhc3RlbGxhbm9zXCIsXCJuYXRpb25cIjpcIk1leGljb1wiLFwiZmxhZ1wiOlwiXHVEODNDXHVEREYyXHVEODNDXHVEREZEXCIsXCJjbHViXCI6XCJDYWxkZXJhIENGXCIsXCJwb3NpdGlvblwiOlwiR0tcIixcImFnZVwiOjMzLFwiaGVpZ2h0Q21cIjoxODYsXCJyYXRpbmdcIjo4MSxcInN0YXRzXCI6e1wiZGl2XCI6ODMsXCJoYW5cIjo3OSxcInJlZlwiOjg0LFwicG9zXCI6ODF9LFwiaW1hZ2VcIjpcIlwifSxcbiAge1wiaWRcIjpcInAwMjFcIixcIm5hbWVcIjpcIkVtcmUgS2FyYWhhblwiLFwibmF0aW9uXCI6XCJUdXJrZXlcIixcImZsYWdcIjpcIlx1RDgzQ1x1RERGOVx1RDgzQ1x1RERGN1wiLFwiY2x1YlwiOlwiQm9zcGhvcnVzIENyZXN0XCIsXCJwb3NpdGlvblwiOlwiR0tcIixcImFnZVwiOjI2LFwiaGVpZ2h0Q21cIjoxOTIsXCJyYXRpbmdcIjo4MCxcInN0YXRzXCI6e1wiZGl2XCI6ODEsXCJoYW5cIjo3OSxcInJlZlwiOjgyLFwicG9zXCI6Nzl9LFwiaW1hZ2VcIjpcIlwifSxcbiAge1wiaWRcIjpcInAwMjJcIixcIm5hbWVcIjpcIkxhY2hsYW4gVmFuY2VcIixcIm5hdGlvblwiOlwiQXVzdHJhbGlhXCIsXCJmbGFnXCI6XCJcdUQ4M0NcdURERTZcdUQ4M0NcdURERkFcIixcImNsdWJcIjpcIlNpbHZlcmNvYXN0IEZDXCIsXCJwb3NpdGlvblwiOlwiR0tcIixcImFnZVwiOjI5LFwiaGVpZ2h0Q21cIjoxODgsXCJyYXRpbmdcIjo3OSxcInN0YXRzXCI6e1wiZGl2XCI6ODAsXCJoYW5cIjo3OCxcInJlZlwiOjgxLFwicG9zXCI6Nzl9LFwiaW1hZ2VcIjpcIlwifSxcbiAge1wiaWRcIjpcInAwMjNcIixcIm5hbWVcIjpcIkNoaWRpIE9rb25rd29cIixcIm5hdGlvblwiOlwiTmlnZXJpYVwiLFwiZmxhZ1wiOlwiXHVEODNDXHVEREYzXHVEODNDXHVEREVDXCIsXCJjbHViXCI6XCJTYXZhbm5hIFN0YXJzXCIsXCJwb3NpdGlvblwiOlwiR0tcIixcImFnZVwiOjI2LFwiaGVpZ2h0Q21cIjoxOTMsXCJyYXRpbmdcIjo3OSxcInN0YXRzXCI6e1wiZGl2XCI6ODEsXCJoYW5cIjo3NyxcInJlZlwiOjgyLFwicG9zXCI6Nzh9LFwiaW1hZ2VcIjpcIlwifSxcbiAge1wiaWRcIjpcInAwMjRcIixcIm5hbWVcIjpcIk1pbi1KYWUgUGFya1wiLFwibmF0aW9uXCI6XCJTb3V0aCBLb3JlYVwiLFwiZmxhZ1wiOlwiXHVEODNDXHVEREYwXHVEODNDXHVEREY3XCIsXCJjbHViXCI6XCJLYW5zYWkgQ3Jlc3RcIixcInBvc2l0aW9uXCI6XCJHS1wiLFwiYWdlXCI6MjgsXCJoZWlnaHRDbVwiOjE4OSxcInJhdGluZ1wiOjgwLFwic3RhdHNcIjp7XCJkaXZcIjo4MSxcImhhblwiOjc5LFwicmVmXCI6ODMsXCJwb3NcIjo3OX0sXCJpbWFnZVwiOlwiXCJ9LFxuXG4gIC8vID09PT09PT09PT09PT09PT09PT09PT09PSBERUZFTkRFUlMgKDQ4KSA9PT09PT09PT09PT09PT09PT09PT09PT1cbiAge1wiaWRcIjpcInAwMjVcIixcIm5hbWVcIjpcIkJyYW0gdmFuIGRlciBCZXJnXCIsXCJuYXRpb25cIjpcIk5ldGhlcmxhbmRzXCIsXCJmbGFnXCI6XCJcdUQ4M0NcdURERjNcdUQ4M0NcdURERjFcIixcImNsdWJcIjpcIklyb25icmlkZ2UgRkNcIixcInBvc2l0aW9uXCI6XCJERUZcIixcImFnZVwiOjMwLFwiaGVpZ2h0Q21cIjoxOTMsXCJyYXRpbmdcIjo5MixcInN0YXRzXCI6e1wicGFjXCI6ODAsXCJzaG9cIjo2NCxcInBhc1wiOjc5LFwiZGVmXCI6OTN9LFwiaW1hZ2VcIjpcIlwifSxcbiAge1wiaWRcIjpcInAwMjZcIixcIm5hbWVcIjpcIk51bm8gRmVycmVpcmFcIixcIm5hdGlvblwiOlwiUG9ydHVnYWxcIixcImZsYWdcIjpcIlx1RDgzQ1x1RERGNVx1RDgzQ1x1RERGOVwiLFwiY2x1YlwiOlwiU3BvcnRpbmcgTHVzaXRhbmlhXCIsXCJwb3NpdGlvblwiOlwiREVGXCIsXCJhZ2VcIjoyNyxcImhlaWdodENtXCI6MTg3LFwicmF0aW5nXCI6OTAsXCJzdGF0c1wiOntcInBhY1wiOjc3LFwic2hvXCI6NTUsXCJwYXNcIjo3OCxcImRlZlwiOjkxfSxcImltYWdlXCI6XCJcIn0sXG4gIHtcImlkXCI6XCJwMDI3XCIsXCJuYW1lXCI6XCJcdTAwQzl0aWVubmUgTW9yZWF1XCIsXCJuYXRpb25cIjpcIkZyYW5jZVwiLFwiZmxhZ1wiOlwiXHVEODNDXHVEREVCXHVEODNDXHVEREY3XCIsXCJjbHViXCI6XCJNb250Y2xhaXIgT2x5bXBpcXVlXCIsXCJwb3NpdGlvblwiOlwiREVGXCIsXCJhZ2VcIjoyNCxcImhlaWdodENtXCI6MTkyLFwicmF0aW5nXCI6OTAsXCJzdGF0c1wiOntcInBhY1wiOjg1LFwic2hvXCI6NTIsXCJwYXNcIjo3OCxcImRlZlwiOjkwfSxcImltYWdlXCI6XCJcIn0sXG4gIHtcImlkXCI6XCJwMDI4XCIsXCJuYW1lXCI6XCJMb3JlbnpvIENvbnRpXCIsXCJuYXRpb25cIjpcIkl0YWx5XCIsXCJmbGFnXCI6XCJcdUQ4M0NcdURERUVcdUQ4M0NcdURERjlcIixcImNsdWJcIjpcIlZlc3BlcmEgQUNcIixcInBvc2l0aW9uXCI6XCJERUZcIixcImFnZVwiOjI1LFwiaGVpZ2h0Q21cIjoxOTAsXCJyYXRpbmdcIjo4OSxcInN0YXRzXCI6e1wicGFjXCI6NzksXCJzaG9cIjo2MCxcInBhc1wiOjgyLFwiZGVmXCI6ODl9LFwiaW1hZ2VcIjpcIlwifSxcbiAge1wiaWRcIjpcInAwMjlcIixcIm5hbWVcIjpcIkNyaXN0aWFuIEliXHUwMEUxXHUwMEYxZXpcIixcIm5hdGlvblwiOlwiQXJnZW50aW5hXCIsXCJmbGFnXCI6XCJcdUQ4M0NcdURERTZcdUQ4M0NcdURERjdcIixcImNsdWJcIjpcIlBhbXBhIEF6dWwgQ0FcIixcInBvc2l0aW9uXCI6XCJERUZcIixcImFnZVwiOjI2LFwiaGVpZ2h0Q21cIjoxODYsXCJyYXRpbmdcIjo4OCxcInN0YXRzXCI6e1wicGFjXCI6ODEsXCJzaG9cIjo1OCxcInBhc1wiOjc2LFwiZGVmXCI6ODl9LFwiaW1hZ2VcIjpcIlwifSxcbiAge1wiaWRcIjpcInAwMzBcIixcIm5hbWVcIjpcIk1hdGVvIEdpbVx1MDBFOW5lelwiLFwibmF0aW9uXCI6XCJVcnVndWF5XCIsXCJmbGFnXCI6XCJcdUQ4M0NcdURERkFcdUQ4M0NcdURERkVcIixcImNsdWJcIjpcIlRpZXJyYSBSb2phXCIsXCJwb3NpdGlvblwiOlwiREVGXCIsXCJhZ2VcIjoyNSxcImhlaWdodENtXCI6MTg4LFwicmF0aW5nXCI6ODgsXCJzdGF0c1wiOntcInBhY1wiOjg0LFwic2hvXCI6NTksXCJwYXNcIjo3NSxcImRlZlwiOjg4fSxcImltYWdlXCI6XCJcIn0sXG4gIHtcImlkXCI6XCJwMDMxXCIsXCJuYW1lXCI6XCJZb3Vzc2VmIEJlbmFsaVwiLFwibmF0aW9uXCI6XCJNb3JvY2NvXCIsXCJmbGFnXCI6XCJcdUQ4M0NcdURERjJcdUQ4M0NcdURERTZcIixcImNsdWJcIjpcIkF0bGFzIE1hZ2hyZWJcIixcInBvc2l0aW9uXCI6XCJERUZcIixcImFnZVwiOjI2LFwiaGVpZ2h0Q21cIjoxODEsXCJyYXRpbmdcIjo4OCxcInN0YXRzXCI6e1wicGFjXCI6OTMsXCJzaG9cIjo3NCxcInBhc1wiOjgyLFwiZGVmXCI6ODF9LFwiaW1hZ2VcIjpcIlwifSxcbiAge1wiaWRcIjpcInAwMzJcIixcIm5hbWVcIjpcIkdhYnJpZWwgUm9jaGFcIixcIm5hdGlvblwiOlwiQnJhemlsXCIsXCJmbGFnXCI6XCJcdUQ4M0NcdURERTdcdUQ4M0NcdURERjdcIixcImNsdWJcIjpcIkJhaGlhIFZlcmRlIEZDXCIsXCJwb3NpdGlvblwiOlwiREVGXCIsXCJhZ2VcIjoyNyxcImhlaWdodENtXCI6MTg4LFwicmF0aW5nXCI6ODgsXCJzdGF0c1wiOntcInBhY1wiOjgyLFwic2hvXCI6NTYsXCJwYXNcIjo3NyxcImRlZlwiOjg5fSxcImltYWdlXCI6XCJcIn0sXG4gIHtcImlkXCI6XCJwMDMzXCIsXCJuYW1lXCI6XCJKb25hcyBCcmFuZHRuZXJcIixcIm5hdGlvblwiOlwiR2VybWFueVwiLFwiZmxhZ1wiOlwiXHVEODNDXHVEREU5XHVEODNDXHVEREVBXCIsXCJjbHViXCI6XCJSaGVpbndlcmsgMDRcIixcInBvc2l0aW9uXCI6XCJERUZcIixcImFnZVwiOjI5LFwiaGVpZ2h0Q21cIjoxOTAsXCJyYXRpbmdcIjo4OCxcInN0YXRzXCI6e1wicGFjXCI6ODQsXCJzaG9cIjo1OCxcInBhc1wiOjc1LFwiZGVmXCI6ODh9LFwiaW1hZ2VcIjpcIlwifSxcbiAge1wiaWRcIjpcInAwMzRcIixcIm5hbWVcIjpcIlNlcmdpbyBNZW5kb3phXCIsXCJuYXRpb25cIjpcIlNwYWluXCIsXCJmbGFnXCI6XCJcdUQ4M0NcdURERUFcdUQ4M0NcdURERjhcIixcImNsdWJcIjpcIkNhc3RlbG5vdmEgQ0ZcIixcInBvc2l0aW9uXCI6XCJERUZcIixcImFnZVwiOjI4LFwiaGVpZ2h0Q21cIjoxNzgsXCJyYXRpbmdcIjo4NyxcInN0YXRzXCI6e1wicGFjXCI6ODQsXCJzaG9cIjo2OCxcInBhc1wiOjgzLFwiZGVmXCI6ODR9LFwiaW1hZ2VcIjpcIlwifSxcbiAge1wiaWRcIjpcInAwMzVcIixcIm5hbWVcIjpcIk9saXZlciBCZWNrZXR0XCIsXCJuYXRpb25cIjpcIkVuZ2xhbmRcIixcImZsYWdcIjpcIlx1RDgzQ1x1REZGNFx1REI0MFx1REM2N1x1REI0MFx1REM2Mlx1REI0MFx1REM2NVx1REI0MFx1REM2RVx1REI0MFx1REM2N1x1REI0MFx1REM3RlwiLFwiY2x1YlwiOlwiUmVkY3Jlc3QgQXRobGV0aWNcIixcInBvc2l0aW9uXCI6XCJERUZcIixcImFnZVwiOjI2LFwiaGVpZ2h0Q21cIjoxODAsXCJyYXRpbmdcIjo4NyxcInN0YXRzXCI6e1wicGFjXCI6ODIsXCJzaG9cIjo3MyxcInBhc1wiOjg5LFwiZGVmXCI6ODF9LFwiaW1hZ2VcIjpcIlwifSxcbiAge1wiaWRcIjpcInAwMzZcIixcIm5hbWVcIjpcIkxcdTAwRTlvIE1hcmNoYW5kXCIsXCJuYXRpb25cIjpcIkZyYW5jZVwiLFwiZmxhZ1wiOlwiXHVEODNDXHVEREVCXHVEODNDXHVEREY3XCIsXCJjbHViXCI6XCJQb3J0IFZlbGxvbmFcIixcInBvc2l0aW9uXCI6XCJERUZcIixcImFnZVwiOjI3LFwiaGVpZ2h0Q21cIjoxODQsXCJyYXRpbmdcIjo4NyxcInN0YXRzXCI6e1wicGFjXCI6OTIsXCJzaG9cIjo3MixcInBhc1wiOjgwLFwiZGVmXCI6ODJ9LFwiaW1hZ2VcIjpcIlwifSxcbiAge1wiaWRcIjpcInAwMzdcIixcIm5hbWVcIjpcIkRvbWFnb2ogSG9ydmF0XCIsXCJuYXRpb25cIjpcIkNyb2F0aWFcIixcImZsYWdcIjpcIlx1RDgzQ1x1RERFRFx1RDgzQ1x1RERGN1wiLFwiY2x1YlwiOlwiVmx0YXZhIFNwb3J0aW5nXCIsXCJwb3NpdGlvblwiOlwiREVGXCIsXCJhZ2VcIjoyMyxcImhlaWdodENtXCI6MTg2LFwicmF0aW5nXCI6ODYsXCJzdGF0c1wiOntcInBhY1wiOjgzLFwic2hvXCI6NjYsXCJwYXNcIjo4MCxcImRlZlwiOjg2fSxcImltYWdlXCI6XCJcIn0sXG4gIHtcImlkXCI6XCJwMDM4XCIsXCJuYW1lXCI6XCJNYXJjdXMgTGluZGhvbG1cIixcIm5hdGlvblwiOlwiU3dlZGVuXCIsXCJmbGFnXCI6XCJcdUQ4M0NcdURERjhcdUQ4M0NcdURERUFcIixcImNsdWJcIjpcIlZhbGt5cmllIEJLXCIsXCJwb3NpdGlvblwiOlwiREVGXCIsXCJhZ2VcIjoyOCxcImhlaWdodENtXCI6MTg5LFwicmF0aW5nXCI6ODUsXCJzdGF0c1wiOntcInBhY1wiOjc4LFwic2hvXCI6NTQsXCJwYXNcIjo3NixcImRlZlwiOjg2fSxcImltYWdlXCI6XCJcIn0sXG4gIHtcImlkXCI6XCJwMDM5XCIsXCJuYW1lXCI6XCJUb2J5IENhcm1pY2hhZWxcIixcIm5hdGlvblwiOlwiRW5nbGFuZFwiLFwiZmxhZ1wiOlwiXHVEODNDXHVERkY0XHVEQjQwXHVEQzY3XHVEQjQwXHVEQzYyXHVEQjQwXHVEQzY1XHVEQjQwXHVEQzZFXHVEQjQwXHVEQzY3XHVEQjQwXHVEQzdGXCIsXCJjbHViXCI6XCJUaGFtZXMgQWxiaW9uXCIsXCJwb3NpdGlvblwiOlwiREVGXCIsXCJhZ2VcIjoyNSxcImhlaWdodENtXCI6MTg3LFwicmF0aW5nXCI6ODYsXCJzdGF0c1wiOntcInBhY1wiOjc5LFwic2hvXCI6NTgsXCJwYXNcIjo4MSxcImRlZlwiOjg2fSxcImltYWdlXCI6XCJcIn0sXG4gIHtcImlkXCI6XCJwMDQwXCIsXCJuYW1lXCI6XCJIZW5yaXF1ZSBEdWFydGVcIixcIm5hdGlvblwiOlwiQnJhemlsXCIsXCJmbGFnXCI6XCJcdUQ4M0NcdURERTdcdUQ4M0NcdURERjdcIixcImNsdWJcIjpcIlNvbGFyYSBTQ1wiLFwicG9zaXRpb25cIjpcIkRFRlwiLFwiYWdlXCI6MjksXCJoZWlnaHRDbVwiOjE4NSxcInJhdGluZ1wiOjg2LFwic3RhdHNcIjp7XCJwYWNcIjo4MSxcInNob1wiOjYwLFwicGFzXCI6NzksXCJkZWZcIjo4N30sXCJpbWFnZVwiOlwiXCJ9LFxuICB7XCJpZFwiOlwicDA0MVwiLFwibmFtZVwiOlwiUGF1IE5hdmFycm9cIixcIm5hdGlvblwiOlwiU3BhaW5cIixcImZsYWdcIjpcIlx1RDgzQ1x1RERFQVx1RDgzQ1x1RERGOFwiLFwiY2x1YlwiOlwiU29sYXJhIFNDXCIsXCJwb3NpdGlvblwiOlwiREVGXCIsXCJhZ2VcIjoyMyxcImhlaWdodENtXCI6MTg4LFwicmF0aW5nXCI6ODUsXCJzdGF0c1wiOntcInBhY1wiOjc4LFwic2hvXCI6NTIsXCJwYXNcIjo4MyxcImRlZlwiOjg1fSxcImltYWdlXCI6XCJcIn0sXG4gIHtcImlkXCI6XCJwMDQyXCIsXCJuYW1lXCI6XCJTYW5kZXIgQmFra2VyXCIsXCJuYXRpb25cIjpcIk5ldGhlcmxhbmRzXCIsXCJmbGFnXCI6XCJcdUQ4M0NcdURERjNcdUQ4M0NcdURERjFcIixcImNsdWJcIjpcIkhhcmJvcnZpZXcgRkNcIixcInBvc2l0aW9uXCI6XCJERUZcIixcImFnZVwiOjI1LFwiaGVpZ2h0Q21cIjoxODIsXCJyYXRpbmdcIjo4NSxcInN0YXRzXCI6e1wicGFjXCI6ODksXCJzaG9cIjo2NyxcInBhc1wiOjgwLFwiZGVmXCI6ODJ9LFwiaW1hZ2VcIjpcIlwifSxcbiAge1wiaWRcIjpcInAwNDNcIixcIm5hbWVcIjpcIkFtaW5hb3UgU3lsbGFcIixcIm5hdGlvblwiOlwiU2VuZWdhbFwiLFwiZmxhZ1wiOlwiXHVEODNDXHVEREY4XHVEODNDXHVEREYzXCIsXCJjbHViXCI6XCJTYXZhbm5hIFN0YXJzXCIsXCJwb3NpdGlvblwiOlwiREVGXCIsXCJhZ2VcIjozMCxcImhlaWdodENtXCI6MTg3LFwicmF0aW5nXCI6ODUsXCJzdGF0c1wiOntcInBhY1wiOjgwLFwic2hvXCI6NTUsXCJwYXNcIjo3NCxcImRlZlwiOjg2fSxcImltYWdlXCI6XCJcIn0sXG4gIHtcImlkXCI6XCJwMDQ0XCIsXCJuYW1lXCI6XCJEYXZpZGUgTWFyY2hldHRpXCIsXCJuYXRpb25cIjpcIkl0YWx5XCIsXCJmbGFnXCI6XCJcdUQ4M0NcdURERUVcdUQ4M0NcdURERjlcIixcImNsdWJcIjpcIkF1cmVsaWEgQ2FsY2lvXCIsXCJwb3NpdGlvblwiOlwiREVGXCIsXCJhZ2VcIjoyNyxcImhlaWdodENtXCI6MTc5LFwicmF0aW5nXCI6ODUsXCJzdGF0c1wiOntcInBhY1wiOjg1LFwic2hvXCI6NzQsXCJwYXNcIjo4NCxcImRlZlwiOjgwfSxcImltYWdlXCI6XCJcIn0sXG4gIHtcImlkXCI6XCJwMDQ1XCIsXCJuYW1lXCI6XCJOaWNvIFppbW1lcm1hbm5cIixcIm5hdGlvblwiOlwiR2VybWFueVwiLFwiZmxhZ1wiOlwiXHVEODNDXHVEREU5XHVEODNDXHVEREVBXCIsXCJjbHViXCI6XCJSaGVpbndlcmsgMDRcIixcInBvc2l0aW9uXCI6XCJERUZcIixcImFnZVwiOjI0LFwiaGVpZ2h0Q21cIjoxOTEsXCJyYXRpbmdcIjo4NSxcInN0YXRzXCI6e1wicGFjXCI6ODAsXCJzaG9cIjo1NyxcInBhc1wiOjgxLFwiZGVmXCI6ODV9LFwiaW1hZ2VcIjpcIlwifSxcbiAge1wiaWRcIjpcInAwNDZcIixcIm5hbWVcIjpcIkRldm9uIEJyb29rc1wiLFwibmF0aW9uXCI6XCJDYW5hZGFcIixcImZsYWdcIjpcIlx1RDgzQ1x1RERFOFx1RDgzQ1x1RERFNlwiLFwiY2x1YlwiOlwiQ3Jvd25oYWxsIEZDXCIsXCJwb3NpdGlvblwiOlwiREVGXCIsXCJhZ2VcIjoyNCxcImhlaWdodENtXCI6MTgzLFwicmF0aW5nXCI6ODUsXCJzdGF0c1wiOntcInBhY1wiOjk0LFwic2hvXCI6NjgsXCJwYXNcIjo3OSxcImRlZlwiOjc5fSxcImltYWdlXCI6XCJcIn0sXG4gIHtcImlkXCI6XCJwMDQ3XCIsXCJuYW1lXCI6XCJUb21cdTAwRTFzIEFsYXJjXHUwMEYzblwiLFwibmF0aW9uXCI6XCJBcmdlbnRpbmFcIixcImZsYWdcIjpcIlx1RDgzQ1x1RERFNlx1RDgzQ1x1RERGN1wiLFwiY2x1YlwiOlwiUGFtcGEgQXp1bCBDQVwiLFwicG9zaXRpb25cIjpcIkRFRlwiLFwiYWdlXCI6MjcsXCJoZWlnaHRDbVwiOjE3NyxcInJhdGluZ1wiOjg0LFwic3RhdHNcIjp7XCJwYWNcIjo4NCxcInNob1wiOjY0LFwicGFzXCI6ODEsXCJkZWZcIjo4M30sXCJpbWFnZVwiOlwiXCJ9LFxuICB7XCJpZFwiOlwicDA0OFwiLFwibmFtZVwiOlwiVGlhZ28gTWFnYWxoXHUwMEUzZXNcIixcIm5hdGlvblwiOlwiUG9ydHVnYWxcIixcImZsYWdcIjpcIlx1RDgzQ1x1RERGNVx1RDgzQ1x1RERGOVwiLFwiY2x1YlwiOlwiUG9ydCBWZWxsb25hXCIsXCJwb3NpdGlvblwiOlwiREVGXCIsXCJhZ2VcIjoyMixcImhlaWdodENtXCI6MTg0LFwicmF0aW5nXCI6ODQsXCJzdGF0c1wiOntcInBhY1wiOjg4LFwic2hvXCI6NjYsXCJwYXNcIjo3OSxcImRlZlwiOjgxfSxcImltYWdlXCI6XCJcIn0sXG4gIHtcImlkXCI6XCJwMDQ5XCIsXCJuYW1lXCI6XCJFaXJpayBIYXVnZW5cIixcIm5hdGlvblwiOlwiTm9yd2F5XCIsXCJmbGFnXCI6XCJcdUQ4M0NcdURERjNcdUQ4M0NcdURERjRcIixcImNsdWJcIjpcIkJvcmVhbCBJRlwiLFwicG9zaXRpb25cIjpcIkRFRlwiLFwiYWdlXCI6MjYsXCJoZWlnaHRDbVwiOjE4OCxcInJhdGluZ1wiOjgzLFwic3RhdHNcIjp7XCJwYWNcIjo4MSxcInNob1wiOjU4LFwicGFzXCI6NzYsXCJkZWZcIjo4NH0sXCJpbWFnZVwiOlwiXCJ9LFxuICB7XCJpZFwiOlwicDA1MFwiLFwibmFtZVwiOlwiSHllb24tV29vIEthbmdcIixcIm5hdGlvblwiOlwiU291dGggS29yZWFcIixcImZsYWdcIjpcIlx1RDgzQ1x1RERGMFx1RDgzQ1x1RERGN1wiLFwiY2x1YlwiOlwiS2Fuc2FpIENyZXN0XCIsXCJwb3NpdGlvblwiOlwiREVGXCIsXCJhZ2VcIjoyNyxcImhlaWdodENtXCI6MTkwLFwicmF0aW5nXCI6ODUsXCJzdGF0c1wiOntcInBhY1wiOjgzLFwic2hvXCI6NTQsXCJwYXNcIjo3NSxcImRlZlwiOjg2fSxcImltYWdlXCI6XCJcIn0sXG4gIHtcImlkXCI6XCJwMDUxXCIsXCJuYW1lXCI6XCJIYXJ1dG8gV2F0YW5hYmVcIixcIm5hdGlvblwiOlwiSmFwYW5cIixcImZsYWdcIjpcIlx1RDgzQ1x1RERFRlx1RDgzQ1x1RERGNVwiLFwiY2x1YlwiOlwiU2FrdXJhIE1ldHJvXCIsXCJwb3NpdGlvblwiOlwiREVGXCIsXCJhZ2VcIjoyNSxcImhlaWdodENtXCI6MTg2LFwicmF0aW5nXCI6ODMsXCJzdGF0c1wiOntcInBhY1wiOjgyLFwic2hvXCI6NTYsXCJwYXNcIjo3OSxcImRlZlwiOjgzfSxcImltYWdlXCI6XCJcIn0sXG4gIHtcImlkXCI6XCJwMDUyXCIsXCJuYW1lXCI6XCJTZWJhc3RpXHUwMEUxbiBSb2xkXHUwMEUxblwiLFwibmF0aW9uXCI6XCJDb2xvbWJpYVwiLFwiZmxhZ1wiOlwiXHVEODNDXHVEREU4XHVEODNDXHVEREY0XCIsXCJjbHViXCI6XCJDYWxkZXJhIENGXCIsXCJwb3NpdGlvblwiOlwiREVGXCIsXCJhZ2VcIjoyOCxcImhlaWdodENtXCI6MTg3LFwicmF0aW5nXCI6ODMsXCJzdGF0c1wiOntcInBhY1wiOjg0LFwic2hvXCI6NTcsXCJwYXNcIjo3MyxcImRlZlwiOjg0fSxcImltYWdlXCI6XCJcIn0sXG4gIHtcImlkXCI6XCJwMDUzXCIsXCJuYW1lXCI6XCJDXHUwMEU5ZHJpYyBKYW5zc2Vuc1wiLFwibmF0aW9uXCI6XCJCZWxnaXVtXCIsXCJmbGFnXCI6XCJcdUQ4M0NcdURERTdcdUQ4M0NcdURERUFcIixcImNsdWJcIjpcIlZhbmd1YXJkIFVuaXRlZFwiLFwicG9zaXRpb25cIjpcIkRFRlwiLFwiYWdlXCI6MjYsXCJoZWlnaHRDbVwiOjE4NSxcInJhdGluZ1wiOjgyLFwic3RhdHNcIjp7XCJwYWNcIjo4MSxcInNob1wiOjU4LFwicGFzXCI6NzcsXCJkZWZcIjo4M30sXCJpbWFnZVwiOlwiXCJ9LFxuICB7XCJpZFwiOlwicDA1NFwiLFwibmFtZVwiOlwiTWlra2VsIExpbmRcIixcIm5hdGlvblwiOlwiRGVubWFya1wiLFwiZmxhZ1wiOlwiXHVEODNDXHVEREU5XHVEODNDXHVEREYwXCIsXCJjbHViXCI6XCJOb3JkdmlrIFVuaXRlZFwiLFwicG9zaXRpb25cIjpcIkRFRlwiLFwiYWdlXCI6MjgsXCJoZWlnaHRDbVwiOjE4OCxcInJhdGluZ1wiOjgzLFwic3RhdHNcIjp7XCJwYWNcIjo3NixcInNob1wiOjU0LFwicGFzXCI6ODAsXCJkZWZcIjo4NH0sXCJpbWFnZVwiOlwiXCJ9LFxuICB7XCJpZFwiOlwicDA1NVwiLFwibmFtZVwiOlwiU2lsdmFuIE1vc2VyXCIsXCJuYXRpb25cIjpcIlN3aXR6ZXJsYW5kXCIsXCJmbGFnXCI6XCJcdUQ4M0NcdURERThcdUQ4M0NcdURERURcIixcImNsdWJcIjpcIkFscGVudmVyZWluIEZDXCIsXCJwb3NpdGlvblwiOlwiREVGXCIsXCJhZ2VcIjoyOCxcImhlaWdodENtXCI6MTg3LFwicmF0aW5nXCI6ODQsXCJzdGF0c1wiOntcInBhY1wiOjgxLFwic2hvXCI6NTYsXCJwYXNcIjo3OSxcImRlZlwiOjg0fSxcImltYWdlXCI6XCJcIn0sXG4gIHtcImlkXCI6XCJwMDU2XCIsXCJuYW1lXCI6XCJDYWxsdW0gTWFjTGVvZFwiLFwibmF0aW9uXCI6XCJTY290bGFuZFwiLFwiZmxhZ1wiOlwiXHVEODNDXHVERkY0XHVEQjQwXHVEQzY3XHVEQjQwXHVEQzYyXHVEQjQwXHVEQzczXHVEQjQwXHVEQzYzXHVEQjQwXHVEQzc0XHVEQjQwXHVEQzdGXCIsXCJjbHViXCI6XCJFbWVyYWxkIFZhbGUgRkNcIixcInBvc2l0aW9uXCI6XCJERUZcIixcImFnZVwiOjI5LFwiaGVpZ2h0Q21cIjoxNzgsXCJyYXRpbmdcIjo4NCxcInN0YXRzXCI6e1wicGFjXCI6ODUsXCJzaG9cIjo2NCxcInBhc1wiOjgzLFwiZGVmXCI6ODF9LFwiaW1hZ2VcIjpcIlwifSxcbiAge1wiaWRcIjpcInAwNTdcIixcIm5hbWVcIjpcIkF1cmVsaWVuIEdpcmFyZFwiLFwibmF0aW9uXCI6XCJGcmFuY2VcIixcImZsYWdcIjpcIlx1RDgzQ1x1RERFQlx1RDgzQ1x1RERGN1wiLFwiY2x1YlwiOlwiTW9udGNsYWlyIE9seW1waXF1ZVwiLFwicG9zaXRpb25cIjpcIkRFRlwiLFwiYWdlXCI6MjUsXCJoZWlnaHRDbVwiOjE4MSxcInJhdGluZ1wiOjg0LFwic3RhdHNcIjp7XCJwYWNcIjo4NixcInNob1wiOjYxLFwicGFzXCI6NzksXCJkZWZcIjo4NH0sXCJpbWFnZVwiOlwiXCJ9LFxuICB7XCJpZFwiOlwicDA1OFwiLFwibmFtZVwiOlwiUGlvdHIgWmllbGlcdTAxNDRza2ktS3J1a1wiLFwibmF0aW9uXCI6XCJQb2xhbmRcIixcImZsYWdcIjpcIlx1RDgzQ1x1RERGNVx1RDgzQ1x1RERGMVwiLFwiY2x1YlwiOlwiVmx0YXZhIFNwb3J0aW5nXCIsXCJwb3NpdGlvblwiOlwiREVGXCIsXCJhZ2VcIjoyNixcImhlaWdodENtXCI6MTg3LFwicmF0aW5nXCI6ODEsXCJzdGF0c1wiOntcInBhY1wiOjgwLFwic2hvXCI6NTYsXCJwYXNcIjo3NSxcImRlZlwiOjgyfSxcImltYWdlXCI6XCJcIn0sXG4gIHtcImlkXCI6XCJwMDU5XCIsXCJuYW1lXCI6XCJUYXJlayBNYW5zb3VyXCIsXCJuYXRpb25cIjpcIkVneXB0XCIsXCJmbGFnXCI6XCJcdUQ4M0NcdURERUFcdUQ4M0NcdURERUNcIixcImNsdWJcIjpcIkF0bGFzIE1hZ2hyZWJcIixcInBvc2l0aW9uXCI6XCJERUZcIixcImFnZVwiOjI3LFwiaGVpZ2h0Q21cIjoxODksXCJyYXRpbmdcIjo4MSxcInN0YXRzXCI6e1wicGFjXCI6NzksXCJzaG9cIjo1NCxcInBhc1wiOjc0LFwiZGVmXCI6ODJ9LFwiaW1hZ2VcIjpcIlwifSxcbiAge1wiaWRcIjpcInAwNjBcIixcIm5hbWVcIjpcIk9sdXdhc2V1biBBZGV5ZW1pXCIsXCJuYXRpb25cIjpcIk5pZ2VyaWFcIixcImZsYWdcIjpcIlx1RDgzQ1x1RERGM1x1RDgzQ1x1RERFQ1wiLFwiY2x1YlwiOlwiS2VzdHJlbCBXYW5kZXJlcnNcIixcInBvc2l0aW9uXCI6XCJERUZcIixcImFnZVwiOjI1LFwiaGVpZ2h0Q21cIjoxODQsXCJyYXRpbmdcIjo4MixcInN0YXRzXCI6e1wicGFjXCI6ODYsXCJzaG9cIjo2MixcInBhc1wiOjc1LFwiZGVmXCI6ODF9LFwiaW1hZ2VcIjpcIlwifSxcbiAge1wiaWRcIjpcInAwNjFcIixcIm5hbWVcIjpcIk1pbGVzIEdhcnJpc29uXCIsXCJuYXRpb25cIjpcIlVTQVwiLFwiZmxhZ1wiOlwiXHVEODNDXHVEREZBXHVEODNDXHVEREY4XCIsXCJjbHViXCI6XCJDcm93bmhhbGwgRkNcIixcInBvc2l0aW9uXCI6XCJERUZcIixcImFnZVwiOjI2LFwiaGVpZ2h0Q21cIjoxODMsXCJyYXRpbmdcIjo4MixcInN0YXRzXCI6e1wicGFjXCI6ODksXCJzaG9cIjo2MyxcInBhc1wiOjc2LFwiZGVmXCI6ODB9LFwiaW1hZ2VcIjpcIlwifSxcbiAge1wiaWRcIjpcInAwNjJcIixcIm5hbWVcIjpcIkRpZWdvIFZhbGVuenVlbGFcIixcIm5hdGlvblwiOlwiTWV4aWNvXCIsXCJmbGFnXCI6XCJcdUQ4M0NcdURERjJcdUQ4M0NcdURERkRcIixcImNsdWJcIjpcIkNhbGRlcmEgQ0ZcIixcInBvc2l0aW9uXCI6XCJERUZcIixcImFnZVwiOjI3LFwiaGVpZ2h0Q21cIjoxODUsXCJyYXRpbmdcIjo4MSxcInN0YXRzXCI6e1wicGFjXCI6NzksXCJzaG9cIjo1OCxcInBhc1wiOjc2LFwiZGVmXCI6ODJ9LFwiaW1hZ2VcIjpcIlwifSxcbiAge1wiaWRcIjpcInAwNjNcIixcIm5hbWVcIjpcIkthYW4gRGVtaXJ0YVx1MDE1RlwiLFwibmF0aW9uXCI6XCJUdXJrZXlcIixcImZsYWdcIjpcIlx1RDgzQ1x1RERGOVx1RDgzQ1x1RERGN1wiLFwiY2x1YlwiOlwiQm9zcGhvcnVzIENyZXN0XCIsXCJwb3NpdGlvblwiOlwiREVGXCIsXCJhZ2VcIjoyNSxcImhlaWdodENtXCI6MTg2LFwicmF0aW5nXCI6ODEsXCJzdGF0c1wiOntcInBhY1wiOjg0LFwic2hvXCI6NjQsXCJwYXNcIjo3OCxcImRlZlwiOjgwfSxcImltYWdlXCI6XCJcIn0sXG4gIHtcImlkXCI6XCJwMDY0XCIsXCJuYW1lXCI6XCJDYWxsdW0gRmxldGNoZXJcIixcIm5hdGlvblwiOlwiQXVzdHJhbGlhXCIsXCJmbGFnXCI6XCJcdUQ4M0NcdURERTZcdUQ4M0NcdURERkFcIixcImNsdWJcIjpcIkhhcmJvcnZpZXcgRkNcIixcInBvc2l0aW9uXCI6XCJERUZcIixcImFnZVwiOjI2LFwiaGVpZ2h0Q21cIjoxOTIsXCJyYXRpbmdcIjo4MCxcInN0YXRzXCI6e1wicGFjXCI6NzQsXCJzaG9cIjo1MyxcInBhc1wiOjcyLFwiZGVmXCI6ODJ9LFwiaW1hZ2VcIjpcIlwifSxcbiAge1wiaWRcIjpcInAwNjVcIixcIm5hbWVcIjpcIlx1MDBDRFx1MDBGMWlnbyBBcmFuZGFcIixcIm5hdGlvblwiOlwiU3BhaW5cIixcImZsYWdcIjpcIlx1RDgzQ1x1RERFQVx1RDgzQ1x1RERGOFwiLFwiY2x1YlwiOlwiQ2FzdGVsbm92YSBDRlwiLFwicG9zaXRpb25cIjpcIkRFRlwiLFwiYWdlXCI6MjksXCJoZWlnaHRDbVwiOjE4NCxcInJhdGluZ1wiOjgyLFwic3RhdHNcIjp7XCJwYWNcIjo3OCxcInNob1wiOjYxLFwicGFzXCI6ODEsXCJkZWZcIjo4M30sXCJpbWFnZVwiOlwiXCJ9LFxuICB7XCJpZFwiOlwicDA2NlwiLFwibmFtZVwiOlwiTWFyY28gRmVycmV0dGlcIixcIm5hdGlvblwiOlwiSXRhbHlcIixcImZsYWdcIjpcIlx1RDgzQ1x1RERFRVx1RDgzQ1x1RERGOVwiLFwiY2x1YlwiOlwiVmVzcGVyYSBBQ1wiLFwicG9zaXRpb25cIjpcIkRFRlwiLFwiYWdlXCI6MjYsXCJoZWlnaHRDbVwiOjE4NSxcInJhdGluZ1wiOjgzLFwic3RhdHNcIjp7XCJwYWNcIjo4MCxcInNob1wiOjU4LFwicGFzXCI6NzgsXCJkZWZcIjo4NH0sXCJpbWFnZVwiOlwiXCJ9LFxuICB7XCJpZFwiOlwicDA2N1wiLFwibmFtZVwiOlwiQ2FpbyBOYXNjaW1lbnRvXCIsXCJuYXRpb25cIjpcIkJyYXppbFwiLFwiZmxhZ1wiOlwiXHVEODNDXHVEREU3XHVEODNDXHVEREY3XCIsXCJjbHViXCI6XCJCYWhpYSBWZXJkZSBGQ1wiLFwicG9zaXRpb25cIjpcIkRFRlwiLFwiYWdlXCI6MjMsXCJoZWlnaHRDbVwiOjE4MSxcInJhdGluZ1wiOjgyLFwic3RhdHNcIjp7XCJwYWNcIjo4NyxcInNob1wiOjY1LFwicGFzXCI6NzksXCJkZWZcIjo3OX0sXCJpbWFnZVwiOlwiXCJ9LFxuICB7XCJpZFwiOlwicDA2OFwiLFwibmFtZVwiOlwiTGlhbSBXaGl0YWtlclwiLFwibmF0aW9uXCI6XCJFbmdsYW5kXCIsXCJmbGFnXCI6XCJcdUQ4M0NcdURGRjRcdURCNDBcdURDNjdcdURCNDBcdURDNjJcdURCNDBcdURDNjVcdURCNDBcdURDNkVcdURCNDBcdURDNjdcdURCNDBcdURDN0ZcIixcImNsdWJcIjpcIklyb25icmlkZ2UgRkNcIixcInBvc2l0aW9uXCI6XCJERUZcIixcImFnZVwiOjI0LFwiaGVpZ2h0Q21cIjoxODYsXCJyYXRpbmdcIjo4MixcInN0YXRzXCI6e1wicGFjXCI6ODIsXCJzaG9cIjo1NSxcInBhc1wiOjc3LFwiZGVmXCI6ODN9LFwiaW1hZ2VcIjpcIlwifSxcbiAge1wiaWRcIjpcInAwNjlcIixcIm5hbWVcIjpcIk9za2FyIFNqXHUwMEY2YmVyZ1wiLFwibmF0aW9uXCI6XCJTd2VkZW5cIixcImZsYWdcIjpcIlx1RDgzQ1x1RERGOFx1RDgzQ1x1RERFQVwiLFwiY2x1YlwiOlwiVmFsa3lyaWUgQktcIixcInBvc2l0aW9uXCI6XCJERUZcIixcImFnZVwiOjI1LFwiaGVpZ2h0Q21cIjoxODQsXCJyYXRpbmdcIjo4MCxcInN0YXRzXCI6e1wicGFjXCI6ODMsXCJzaG9cIjo2MCxcInBhc1wiOjc2LFwiZGVmXCI6ODB9LFwiaW1hZ2VcIjpcIlwifSxcbiAge1wiaWRcIjpcInAwNzBcIixcIm5hbWVcIjpcIk5hZGlyIEJlbGthY2VtXCIsXCJuYXRpb25cIjpcIk1vcm9jY29cIixcImZsYWdcIjpcIlx1RDgzQ1x1RERGMlx1RDgzQ1x1RERFNlwiLFwiY2x1YlwiOlwiQXRsYXMgTWFnaHJlYlwiLFwicG9zaXRpb25cIjpcIkRFRlwiLFwiYWdlXCI6MjQsXCJoZWlnaHRDbVwiOjE4OCxcInJhdGluZ1wiOjgxLFwic3RhdHNcIjp7XCJwYWNcIjo4MCxcInNob1wiOjU1LFwicGFzXCI6NzUsXCJkZWZcIjo4Mn0sXCJpbWFnZVwiOlwiXCJ9LFxuICB7XCJpZFwiOlwicDA3MVwiLFwibmFtZVwiOlwiUm9yeSBDYW1wYmVsbFwiLFwibmF0aW9uXCI6XCJTY290bGFuZFwiLFwiZmxhZ1wiOlwiXHVEODNDXHVERkY0XHVEQjQwXHVEQzY3XHVEQjQwXHVEQzYyXHVEQjQwXHVEQzczXHVEQjQwXHVEQzYzXHVEQjQwXHVEQzc0XHVEQjQwXHVEQzdGXCIsXCJjbHViXCI6XCJFbWVyYWxkIFZhbGUgRkNcIixcInBvc2l0aW9uXCI6XCJERUZcIixcImFnZVwiOjI1LFwiaGVpZ2h0Q21cIjoxODIsXCJyYXRpbmdcIjo3OSxcInN0YXRzXCI6e1wicGFjXCI6ODMsXCJzaG9cIjo2MSxcInBhc1wiOjc2LFwiZGVmXCI6Nzl9LFwiaW1hZ2VcIjpcIlwifSxcbiAge1wiaWRcIjpcInAwNzJcIixcIm5hbWVcIjpcIktvamlybyBGdWppbW90b1wiLFwibmF0aW9uXCI6XCJKYXBhblwiLFwiZmxhZ1wiOlwiXHVEODNDXHVEREVGXHVEODNDXHVEREY1XCIsXCJjbHViXCI6XCJLYW5zYWkgQ3Jlc3RcIixcInBvc2l0aW9uXCI6XCJERUZcIixcImFnZVwiOjI0LFwiaGVpZ2h0Q21cIjoxNzgsXCJyYXRpbmdcIjo3OSxcInN0YXRzXCI6e1wicGFjXCI6ODYsXCJzaG9cIjo2MCxcInBhc1wiOjc3LFwiZGVmXCI6Nzh9LFwiaW1hZ2VcIjpcIlwifSxcblxuICAvLyA9PT09PT09PT09PT09PT09PT09PT09PT0gTUlERklFTERFUlMgKDQ4KSA9PT09PT09PT09PT09PT09PT09PT09PT1cbiAge1wiaWRcIjpcInAwNzNcIixcIm5hbWVcIjpcIkFkcmlcdTAwRTFuIERvbVx1MDBFRG5ndWV6XCIsXCJuYXRpb25cIjpcIlNwYWluXCIsXCJmbGFnXCI6XCJcdUQ4M0NcdURERUFcdUQ4M0NcdURERjhcIixcImNsdWJcIjpcIlNvbGFyYSBTQ1wiLFwicG9zaXRpb25cIjpcIk1JRFwiLFwiYWdlXCI6MjcsXCJoZWlnaHRDbVwiOjE5MCxcInJhdGluZ1wiOjkzLFwic3RhdHNcIjp7XCJwYWNcIjo3NCxcInNob1wiOjgzLFwicGFzXCI6OTEsXCJkZWZcIjo4OH0sXCJpbWFnZVwiOlwiXCJ9LFxuICB7XCJpZFwiOlwicDA3NFwiLFwibmFtZVwiOlwiQXJ0aHVyIFN0ZXJsaW5nLVZhbmVcIixcIm5hdGlvblwiOlwiRW5nbGFuZFwiLFwiZmxhZ1wiOlwiXHVEODNDXHVERkY0XHVEQjQwXHVEQzY3XHVEQjQwXHVEQzYyXHVEQjQwXHVEQzY1XHVEQjQwXHVEQzZFXHVEQjQwXHVEQzY3XHVEQjQwXHVEQzdGXCIsXCJjbHViXCI6XCJSZWRjcmVzdCBBdGhsZXRpY1wiLFwicG9zaXRpb25cIjpcIk1JRFwiLFwiYWdlXCI6MjIsXCJoZWlnaHRDbVwiOjE4NixcInJhdGluZ1wiOjkxLFwic3RhdHNcIjp7XCJwYWNcIjo4NCxcInNob1wiOjg3LFwicGFzXCI6ODYsXCJkZWZcIjo3OX0sXCJpbWFnZVwiOlwiXCJ9LFxuICB7XCJpZFwiOlwicDA3NVwiLFwibmFtZVwiOlwiV2lsbGVtIERlIFZyaWVzXCIsXCJuYXRpb25cIjpcIkJlbGdpdW1cIixcImZsYWdcIjpcIlx1RDgzQ1x1RERFN1x1RDgzQ1x1RERFQVwiLFwiY2x1YlwiOlwiSXJvbmJyaWRnZSBGQ1wiLFwicG9zaXRpb25cIjpcIk1JRFwiLFwiYWdlXCI6MzEsXCJoZWlnaHRDbVwiOjE4MSxcInJhdGluZ1wiOjkxLFwic3RhdHNcIjp7XCJwYWNcIjo3NCxcInNob1wiOjg3LFwicGFzXCI6OTQsXCJkZWZcIjo2Nn0sXCJpbWFnZVwiOlwiXCJ9LFxuICB7XCJpZFwiOlwicDA3NlwiLFwibmFtZVwiOlwiSGVucmlrIExpbmRxdmlzdFwiLFwibmF0aW9uXCI6XCJOb3J3YXlcIixcImZsYWdcIjpcIlx1RDgzQ1x1RERGM1x1RDgzQ1x1RERGNFwiLFwiY2x1YlwiOlwiQm9yZWFsIElGXCIsXCJwb3NpdGlvblwiOlwiTUlEXCIsXCJhZ2VcIjoyNixcImhlaWdodENtXCI6MTc4LFwicmF0aW5nXCI6OTAsXCJzdGF0c1wiOntcInBhY1wiOjc5LFwic2hvXCI6ODMsXCJwYXNcIjo5MSxcImRlZlwiOjY5fSxcImltYWdlXCI6XCJcIn0sXG4gIHtcImlkXCI6XCJwMDc3XCIsXCJuYW1lXCI6XCJGZWRlcmljbyBTYWx2YXRpZXJyYVwiLFwibmF0aW9uXCI6XCJVcnVndWF5XCIsXCJmbGFnXCI6XCJcdUQ4M0NcdURERkFcdUQ4M0NcdURERkVcIixcImNsdWJcIjpcIlRpZXJyYSBSb2phXCIsXCJwb3NpdGlvblwiOlwiTUlEXCIsXCJhZ2VcIjoyNixcImhlaWdodENtXCI6MTgyLFwicmF0aW5nXCI6OTAsXCJzdGF0c1wiOntcInBhY1wiOjg5LFwic2hvXCI6ODUsXCJwYXNcIjo4NixcImRlZlwiOjgyfSxcImltYWdlXCI6XCJcIn0sXG4gIHtcImlkXCI6XCJwMDc4XCIsXCJuYW1lXCI6XCJGbG9yaWFuIFJlaW5oYXJkdFwiLFwibmF0aW9uXCI6XCJHZXJtYW55XCIsXCJmbGFnXCI6XCJcdUQ4M0NcdURERTlcdUQ4M0NcdURERUFcIixcImNsdWJcIjpcIlJoZWlud2VyayAwNFwiLFwicG9zaXRpb25cIjpcIk1JRFwiLFwiYWdlXCI6MjIsXCJoZWlnaHRDbVwiOjE3NyxcInJhdGluZ1wiOjkwLFwic3RhdHNcIjp7XCJwYWNcIjo4NSxcInNob1wiOjg0LFwicGFzXCI6OTAsXCJkZWZcIjo1OH0sXCJpbWFnZVwiOlwiXCJ9LFxuICB7XCJpZFwiOlwicDA3OVwiLFwibmFtZVwiOlwiTWF0ZW8gVmVsXHUwMEUxenF1ZXpcIixcIm5hdGlvblwiOlwiU3BhaW5cIixcImZsYWdcIjpcIlx1RDgzQ1x1RERFQVx1RDgzQ1x1RERGOFwiLFwiY2x1YlwiOlwiQ2FzdGVsbm92YSBDRlwiLFwicG9zaXRpb25cIjpcIk1JRFwiLFwiYWdlXCI6MjMsXCJoZWlnaHRDbVwiOjE3NCxcInJhdGluZ1wiOjg5LFwic3RhdHNcIjp7XCJwYWNcIjo4MSxcInNob1wiOjc3LFwicGFzXCI6OTAsXCJkZWZcIjo3NH0sXCJpbWFnZVwiOlwiXCJ9LFxuICB7XCJpZFwiOlwicDA4MFwiLFwibmFtZVwiOlwiTmljb2xcdTAwRjIgU2FudG9yb1wiLFwibmF0aW9uXCI6XCJJdGFseVwiLFwiZmxhZ1wiOlwiXHVEODNDXHVEREVFXHVEODNDXHVEREY5XCIsXCJjbHViXCI6XCJBdXJlbGlhIENhbGNpb1wiLFwicG9zaXRpb25cIjpcIk1JRFwiLFwiYWdlXCI6MjcsXCJoZWlnaHRDbVwiOjE3NSxcInJhdGluZ1wiOjg5LFwic3RhdHNcIjp7XCJwYWNcIjo4MixcInNob1wiOjc5LFwicGFzXCI6ODgsXCJkZWZcIjo4MX0sXCJpbWFnZVwiOlwiXCJ9LFxuICB7XCJpZFwiOlwicDA4MVwiLFwibmFtZVwiOlwiVmFzY28gTW9udGVpcm9cIixcIm5hdGlvblwiOlwiUG9ydHVnYWxcIixcImZsYWdcIjpcIlx1RDgzQ1x1RERGNVx1RDgzQ1x1RERGOVwiLFwiY2x1YlwiOlwiU3BvcnRpbmcgTHVzaXRhbmlhXCIsXCJwb3NpdGlvblwiOlwiTUlEXCIsXCJhZ2VcIjoyOSxcImhlaWdodENtXCI6MTc5LFwicmF0aW5nXCI6ODksXCJzdGF0c1wiOntcInBhY1wiOjc2LFwic2hvXCI6ODYsXCJwYXNcIjo5MCxcImRlZlwiOjcxfSxcImltYWdlXCI6XCJcIn0sXG4gIHtcImlkXCI6XCJwMDgyXCIsXCJuYW1lXCI6XCJKdWxpXHUwMEUxbiBQZXJleXJhXCIsXCJuYXRpb25cIjpcIkFyZ2VudGluYVwiLFwiZmxhZ1wiOlwiXHVEODNDXHVEREU2XHVEODNDXHVEREY3XCIsXCJjbHViXCI6XCJQYW1wYSBBenVsIENBXCIsXCJwb3NpdGlvblwiOlwiTUlEXCIsXCJhZ2VcIjoyNSxcImhlaWdodENtXCI6MTc2LFwicmF0aW5nXCI6ODgsXCJzdGF0c1wiOntcInBhY1wiOjc5LFwic2hvXCI6ODIsXCJwYXNcIjo4OCxcImRlZlwiOjc5fSxcImltYWdlXCI6XCJcIn0sXG4gIHtcImlkXCI6XCJwMDgzXCIsXCJuYW1lXCI6XCJUaFx1MDBFOW8gRGVsb3JtZVwiLFwibmF0aW9uXCI6XCJGcmFuY2VcIixcImZsYWdcIjpcIlx1RDgzQ1x1RERFQlx1RDgzQ1x1RERGN1wiLFwiY2x1YlwiOlwiTW9udGNsYWlyIE9seW1waXF1ZVwiLFwicG9zaXRpb25cIjpcIk1JRFwiLFwiYWdlXCI6MjQsXCJoZWlnaHRDbVwiOjE4NSxcInJhdGluZ1wiOjg4LFwic3RhdHNcIjp7XCJwYWNcIjo4MyxcInNob1wiOjc2LFwicGFzXCI6ODUsXCJkZWZcIjo4NH0sXCJpbWFnZVwiOlwiXCJ9LFxuICB7XCJpZFwiOlwicDA4NFwiLFwibmFtZVwiOlwiSXZhbiBCYWJpXHUwMTA3XCIsXCJuYXRpb25cIjpcIkNyb2F0aWFcIixcImZsYWdcIjpcIlx1RDgzQ1x1RERFRFx1RDgzQ1x1RERGN1wiLFwiY2x1YlwiOlwiVmx0YXZhIFNwb3J0aW5nXCIsXCJwb3NpdGlvblwiOlwiTUlEXCIsXCJhZ2VcIjozMyxcImhlaWdodENtXCI6MTczLFwicmF0aW5nXCI6ODgsXCJzdGF0c1wiOntcInBhY1wiOjcyLFwic2hvXCI6NzksXCJwYXNcIjo5MixcImRlZlwiOjczfSxcImltYWdlXCI6XCJcIn0sXG4gIHtcImlkXCI6XCJwMDg1XCIsXCJuYW1lXCI6XCJUb2JpYXMgQnJhbmR0XCIsXCJuYXRpb25cIjpcIkdlcm1hbnlcIixcImZsYWdcIjpcIlx1RDgzQ1x1RERFOVx1RDgzQ1x1RERFQVwiLFwiY2x1YlwiOlwiQWxwZW52ZXJlaW4gRkNcIixcInBvc2l0aW9uXCI6XCJNSURcIixcImFnZVwiOjIzLFwiaGVpZ2h0Q21cIjoxODMsXCJyYXRpbmdcIjo4OSxcInN0YXRzXCI6e1wicGFjXCI6ODYsXCJzaG9cIjo4NCxcInBhc1wiOjg3LFwiZGVmXCI6NjJ9LFwiaW1hZ2VcIjpcIlwifSxcbiAge1wiaWRcIjpcInAwODZcIixcIm5hbWVcIjpcIkp1ZGUgSGFycmlzb25cIixcIm5hdGlvblwiOlwiRW5nbGFuZFwiLFwiZmxhZ1wiOlwiXHVEODNDXHVERkY0XHVEQjQwXHVEQzY3XHVEQjQwXHVEQzYyXHVEQjQwXHVEQzY1XHVEQjQwXHVEQzZFXHVEQjQwXHVEQzY3XHVEQjQwXHVEQzdGXCIsXCJjbHViXCI6XCJUaGFtZXMgQWxiaW9uXCIsXCJwb3NpdGlvblwiOlwiTUlEXCIsXCJhZ2VcIjoyNixcImhlaWdodENtXCI6MTg1LFwicmF0aW5nXCI6ODgsXCJzdGF0c1wiOntcInBhY1wiOjc5LFwic2hvXCI6NzUsXCJwYXNcIjo4NCxcImRlZlwiOjg2fSxcImltYWdlXCI6XCJcIn0sXG4gIHtcImlkXCI6XCJwMDg3XCIsXCJuYW1lXCI6XCJUaGlhZ28gT2xpdmVpcmFcIixcIm5hdGlvblwiOlwiQnJhemlsXCIsXCJmbGFnXCI6XCJcdUQ4M0NcdURERTdcdUQ4M0NcdURERjdcIixcImNsdWJcIjpcIkJhaGlhIFZlcmRlIEZDXCIsXCJwb3NpdGlvblwiOlwiTUlEXCIsXCJhZ2VcIjoyNixcImhlaWdodENtXCI6MTgyLFwicmF0aW5nXCI6ODcsXCJzdGF0c1wiOntcInBhY1wiOjc4LFwic2hvXCI6NzgsXCJwYXNcIjo4NixcImRlZlwiOjgyfSxcImltYWdlXCI6XCJcIn0sXG4gIHtcImlkXCI6XCJwMDg4XCIsXCJuYW1lXCI6XCJLYXNwZXIgSGFsdm9yc2VuXCIsXCJuYXRpb25cIjpcIkRlbm1hcmtcIixcImZsYWdcIjpcIlx1RDgzQ1x1RERFOVx1RDgzQ1x1RERGMFwiLFwiY2x1YlwiOlwiTm9yZHZpayBVbml0ZWRcIixcInBvc2l0aW9uXCI6XCJNSURcIixcImFnZVwiOjI3LFwiaGVpZ2h0Q21cIjoxODMsXCJyYXRpbmdcIjo4NSxcInN0YXRzXCI6e1wicGFjXCI6NzYsXCJzaG9cIjo3OSxcInBhc1wiOjg2LFwiZGVmXCI6Nzl9LFwiaW1hZ2VcIjpcIlwifSxcbiAge1wiaWRcIjpcInAwODlcIixcIm5hbWVcIjpcIlN0aWpuIFZlcmhvZXZlblwiLFwibmF0aW9uXCI6XCJOZXRoZXJsYW5kc1wiLFwiZmxhZ1wiOlwiXHVEODNDXHVEREYzXHVEODNDXHVEREYxXCIsXCJjbHViXCI6XCJIYXJib3J2aWV3IEZDXCIsXCJwb3NpdGlvblwiOlwiTUlEXCIsXCJhZ2VcIjoyNyxcImhlaWdodENtXCI6MTgxLFwicmF0aW5nXCI6ODcsXCJzdGF0c1wiOntcInBhY1wiOjgyLFwic2hvXCI6NzMsXCJwYXNcIjo4OCxcImRlZlwiOjc4fSxcImltYWdlXCI6XCJcIn0sXG4gIHtcImlkXCI6XCJwMDkwXCIsXCJuYW1lXCI6XCJHb25cdTAwRTdhbG8gVGVpeGVpcmFcIixcIm5hdGlvblwiOlwiUG9ydHVnYWxcIixcImZsYWdcIjpcIlx1RDgzQ1x1RERGNVx1RDgzQ1x1RERGOVwiLFwiY2x1YlwiOlwiUG9ydCBWZWxsb25hXCIsXCJwb3NpdGlvblwiOlwiTUlEXCIsXCJhZ2VcIjoyNCxcImhlaWdodENtXCI6MTczLFwicmF0aW5nXCI6ODcsXCJzdGF0c1wiOntcInBhY1wiOjgxLFwic2hvXCI6NzgsXCJwYXNcIjo4OCxcImRlZlwiOjc2fSxcImltYWdlXCI6XCJcIn0sXG4gIHtcImlkXCI6XCJwMDkxXCIsXCJuYW1lXCI6XCJSYW1pcm8gRXNxdWl2ZWxcIixcIm5hdGlvblwiOlwiQXJnZW50aW5hXCIsXCJmbGFnXCI6XCJcdUQ4M0NcdURERTZcdUQ4M0NcdURERjdcIixcImNsdWJcIjpcIlBhbXBhIEF6dWwgQ0FcIixcInBvc2l0aW9uXCI6XCJNSURcIixcImFnZVwiOjI0LFwiaGVpZ2h0Q21cIjoxNzgsXCJyYXRpbmdcIjo4NixcInN0YXRzXCI6e1wicGFjXCI6NzgsXCJzaG9cIjo3OSxcInBhc1wiOjg3LFwiZGVmXCI6Nzh9LFwiaW1hZ2VcIjpcIlwifSxcbiAge1wiaWRcIjpcInAwOTJcIixcIm5hbWVcIjpcIlNcdTAwRTliYXN0aWVuIExhdXJlbnRcIixcIm5hdGlvblwiOlwiRnJhbmNlXCIsXCJmbGFnXCI6XCJcdUQ4M0NcdURERUJcdUQ4M0NcdURERjdcIixcImNsdWJcIjpcIk1vbnRjbGFpciBPbHltcGlxdWVcIixcInBvc2l0aW9uXCI6XCJNSURcIixcImFnZVwiOjI2LFwiaGVpZ2h0Q21cIjoxODIsXCJyYXRpbmdcIjo4NixcInN0YXRzXCI6e1wicGFjXCI6ODMsXCJzaG9cIjo3NCxcInBhc1wiOjg0LFwiZGVmXCI6ODN9LFwiaW1hZ2VcIjpcIlwifSxcbiAge1wiaWRcIjpcInAwOTNcIixcIm5hbWVcIjpcIkNhbWlsbyBRdWludGVyb1wiLFwibmF0aW9uXCI6XCJDb2xvbWJpYVwiLFwiZmxhZ1wiOlwiXHVEODNDXHVEREU4XHVEODNDXHVEREY0XCIsXCJjbHViXCI6XCJDYWxkZXJhIENGXCIsXCJwb3NpdGlvblwiOlwiTUlEXCIsXCJhZ2VcIjoyOCxcImhlaWdodENtXCI6MTgwLFwicmF0aW5nXCI6ODUsXCJzdGF0c1wiOntcInBhY1wiOjc3LFwic2hvXCI6ODMsXCJwYXNcIjo4NyxcImRlZlwiOjYzfSxcImltYWdlXCI6XCJcIn0sXG4gIHtcImlkXCI6XCJwMDk0XCIsXCJuYW1lXCI6XCJBenplZGluZSBUYWhpcmlcIixcIm5hdGlvblwiOlwiTW9yb2Njb1wiLFwiZmxhZ1wiOlwiXHVEODNDXHVEREYyXHVEODNDXHVEREU2XCIsXCJjbHViXCI6XCJBdGxhcyBNYWdocmViXCIsXCJwb3NpdGlvblwiOlwiTUlEXCIsXCJhZ2VcIjoyNSxcImhlaWdodENtXCI6MTgyLFwicmF0aW5nXCI6ODQsXCJzdGF0c1wiOntcInBhY1wiOjgxLFwic2hvXCI6NzYsXCJwYXNcIjo4NSxcImRlZlwiOjc1fSxcImltYWdlXCI6XCJcIn0sXG4gIHtcImlkXCI6XCJwMDk1XCIsXCJuYW1lXCI6XCJEYWljaGkgTmFrYW11cmFcIixcIm5hdGlvblwiOlwiSmFwYW5cIixcImZsYWdcIjpcIlx1RDgzQ1x1RERFRlx1RDgzQ1x1RERGNVwiLFwiY2x1YlwiOlwiU2FrdXJhIE1ldHJvXCIsXCJwb3NpdGlvblwiOlwiTUlEXCIsXCJhZ2VcIjoyNCxcImhlaWdodENtXCI6MTc0LFwicmF0aW5nXCI6ODUsXCJzdGF0c1wiOntcInBhY1wiOjg3LFwic2hvXCI6ODAsXCJwYXNcIjo4NCxcImRlZlwiOjU4fSxcImltYWdlXCI6XCJcIn0sXG4gIHtcImlkXCI6XCJwMDk2XCIsXCJuYW1lXCI6XCJKYWUtU3VuZyBZb29uXCIsXCJuYXRpb25cIjpcIlNvdXRoIEtvcmVhXCIsXCJmbGFnXCI6XCJcdUQ4M0NcdURERjBcdUQ4M0NcdURERjdcIixcImNsdWJcIjpcIkthbnNhaSBDcmVzdFwiLFwicG9zaXRpb25cIjpcIk1JRFwiLFwiYWdlXCI6MjUsXCJoZWlnaHRDbVwiOjE3NSxcInJhdGluZ1wiOjg0LFwic3RhdHNcIjp7XCJwYWNcIjo4MyxcInNob1wiOjc5LFwicGFzXCI6ODYsXCJkZWZcIjo2Mn0sXCJpbWFnZVwiOlwiXCJ9LFxuICB7XCJpZFwiOlwicDA5N1wiLFwibmFtZVwiOlwiR3Jhbml0IEFsaXVcIixcIm5hdGlvblwiOlwiU3dpdHplcmxhbmRcIixcImZsYWdcIjpcIlx1RDgzQ1x1RERFOFx1RDgzQ1x1RERFRFwiLFwiY2x1YlwiOlwiQWxwZW52ZXJlaW4gRkNcIixcInBvc2l0aW9uXCI6XCJNSURcIixcImFnZVwiOjMwLFwiaGVpZ2h0Q21cIjoxODUsXCJyYXRpbmdcIjo4NixcInN0YXRzXCI6e1wicGFjXCI6NzAsXCJzaG9cIjo4MCxcInBhc1wiOjg4LFwiZGVmXCI6ODF9LFwiaW1hZ2VcIjpcIlwifSxcbiAge1wiaWRcIjpcInAwOThcIixcIm5hbWVcIjpcIlBhcGUgTmRpYXllXCIsXCJuYXRpb25cIjpcIlNlbmVnYWxcIixcImZsYWdcIjpcIlx1RDgzQ1x1RERGOFx1RDgzQ1x1RERGM1wiLFwiY2x1YlwiOlwiU2F2YW5uYSBTdGFyc1wiLFwicG9zaXRpb25cIjpcIk1JRFwiLFwiYWdlXCI6MjQsXCJoZWlnaHRDbVwiOjE4NCxcInJhdGluZ1wiOjg0LFwic3RhdHNcIjp7XCJwYWNcIjo4NCxcInNob1wiOjc0LFwicGFzXCI6ODEsXCJkZWZcIjo4Mn0sXCJpbWFnZVwiOlwiXCJ9LFxuICB7XCJpZFwiOlwicDA5OVwiLFwibmFtZVwiOlwiQXJkYSBcdTAwRDZ6ZGVtaXJcIixcIm5hdGlvblwiOlwiVHVya2V5XCIsXCJmbGFnXCI6XCJcdUQ4M0NcdURERjlcdUQ4M0NcdURERjdcIixcImNsdWJcIjpcIkJvc3Bob3J1cyBDcmVzdFwiLFwicG9zaXRpb25cIjpcIk1JRFwiLFwiYWdlXCI6MjEsXCJoZWlnaHRDbVwiOjE3NixcInJhdGluZ1wiOjg1LFwic3RhdHNcIjp7XCJwYWNcIjo4MSxcInNob1wiOjgyLFwicGFzXCI6ODcsXCJkZWZcIjo1NX0sXCJpbWFnZVwiOlwiXCJ9LFxuICB7XCJpZFwiOlwicDEwMFwiLFwibmFtZVwiOlwiSGFrYW4gS2F5YVwiLFwibmF0aW9uXCI6XCJUdXJrZXlcIixcImZsYWdcIjpcIlx1RDgzQ1x1RERGOVx1RDgzQ1x1RERGN1wiLFwiY2x1YlwiOlwiVmVzcGVyYSBBQ1wiLFwicG9zaXRpb25cIjpcIk1JRFwiLFwiYWdlXCI6MjksXCJoZWlnaHRDbVwiOjE3OCxcInJhdGluZ1wiOjg2LFwic3RhdHNcIjp7XCJwYWNcIjo3NCxcInNob1wiOjg0LFwicGFzXCI6ODksXCJkZWZcIjo3Nn0sXCJpbWFnZVwiOlwiXCJ9LFxuICB7XCJpZFwiOlwicDEwMVwiLFwibmFtZVwiOlwiTG9yZW56byBQZWxsZWdyaW5vXCIsXCJuYXRpb25cIjpcIkl0YWx5XCIsXCJmbGFnXCI6XCJcdUQ4M0NcdURERUVcdUQ4M0NcdURERjlcIixcImNsdWJcIjpcIlZlc3BlcmEgQUNcIixcInBvc2l0aW9uXCI6XCJNSURcIixcImFnZVwiOjI2LFwiaGVpZ2h0Q21cIjoxODMsXCJyYXRpbmdcIjo4NSxcInN0YXRzXCI6e1wicGFjXCI6ODAsXCJzaG9cIjo3OSxcInBhc1wiOjg1LFwiZGVmXCI6Nzh9LFwiaW1hZ2VcIjpcIlwifSxcbiAge1wiaWRcIjpcInAxMDJcIixcIm5hbWVcIjpcIktpZXJhbiBTaGF3XCIsXCJuYXRpb25cIjpcIkVuZ2xhbmRcIixcImZsYWdcIjpcIlx1RDgzQ1x1REZGNFx1REI0MFx1REM2N1x1REI0MFx1REM2Mlx1REI0MFx1REM2NVx1REI0MFx1REM2RVx1REI0MFx1REM2N1x1REI0MFx1REM3RlwiLFwiY2x1YlwiOlwiVmFuZ3VhcmQgVW5pdGVkXCIsXCJwb3NpdGlvblwiOlwiTUlEXCIsXCJhZ2VcIjoyNCxcImhlaWdodENtXCI6MTc3LFwicmF0aW5nXCI6ODYsXCJzdGF0c1wiOntcInBhY1wiOjgyLFwic2hvXCI6ODUsXCJwYXNcIjo4NixcImRlZlwiOjYxfSxcImltYWdlXCI6XCJcIn0sXG4gIHtcImlkXCI6XCJwMTAzXCIsXCJuYW1lXCI6XCJMdWNhcyBNXHUwMEU5bmRlelwiLFwibmF0aW9uXCI6XCJTcGFpblwiLFwiZmxhZ1wiOlwiXHVEODNDXHVEREVBXHVEODNDXHVEREY4XCIsXCJjbHViXCI6XCJTb2xhcmEgU0NcIixcInBvc2l0aW9uXCI6XCJNSURcIixcImFnZVwiOjI1LFwiaGVpZ2h0Q21cIjoxODAsXCJyYXRpbmdcIjo4NSxcInN0YXRzXCI6e1wicGFjXCI6NzksXCJzaG9cIjo3NyxcInBhc1wiOjg2LFwiZGVmXCI6Nzl9LFwiaW1hZ2VcIjpcIlwifSxcbiAge1wiaWRcIjpcInAxMDRcIixcIm5hbWVcIjpcIlZpa3RvciBFa3N0clx1MDBGNm1cIixcIm5hdGlvblwiOlwiU3dlZGVuXCIsXCJmbGFnXCI6XCJcdUQ4M0NcdURERjhcdUQ4M0NcdURERUFcIixcImNsdWJcIjpcIlZhbGt5cmllIEJLXCIsXCJwb3NpdGlvblwiOlwiTUlEXCIsXCJhZ2VcIjoyNSxcImhlaWdodENtXCI6MTg0LFwicmF0aW5nXCI6ODQsXCJzdGF0c1wiOntcInBhY1wiOjgzLFwic2hvXCI6ODAsXCJwYXNcIjo4NCxcImRlZlwiOjY4fSxcImltYWdlXCI6XCJcIn0sXG4gIHtcImlkXCI6XCJwMTA1XCIsXCJuYW1lXCI6XCJNYXJlayBOb3dha1wiLFwibmF0aW9uXCI6XCJQb2xhbmRcIixcImZsYWdcIjpcIlx1RDgzQ1x1RERGNVx1RDgzQ1x1RERGMVwiLFwiY2x1YlwiOlwiVmx0YXZhIFNwb3J0aW5nXCIsXCJwb3NpdGlvblwiOlwiTUlEXCIsXCJhZ2VcIjoyOCxcImhlaWdodENtXCI6MTgwLFwicmF0aW5nXCI6ODMsXCJzdGF0c1wiOntcInBhY1wiOjc4LFwic2hvXCI6ODAsXCJwYXNcIjo4NSxcImRlZlwiOjcwfSxcImltYWdlXCI6XCJcIn0sXG4gIHtcImlkXCI6XCJwMTA2XCIsXCJuYW1lXCI6XCJDYWxsdW0gTWNBbGxpc3RlclwiLFwibmF0aW9uXCI6XCJTY290bGFuZFwiLFwiZmxhZ1wiOlwiXHVEODNDXHVERkY0XHVEQjQwXHVEQzY3XHVEQjQwXHVEQzYyXHVEQjQwXHVEQzczXHVEQjQwXHVEQzYzXHVEQjQwXHVEQzc0XHVEQjQwXHVEQzdGXCIsXCJjbHViXCI6XCJFbWVyYWxkIFZhbGUgRkNcIixcInBvc2l0aW9uXCI6XCJNSURcIixcImFnZVwiOjI3LFwiaGVpZ2h0Q21cIjoxODYsXCJyYXRpbmdcIjo4MyxcInN0YXRzXCI6e1wicGFjXCI6NzgsXCJzaG9cIjo4MixcInBhc1wiOjgwLFwiZGVmXCI6Nzl9LFwiaW1hZ2VcIjpcIlwifSxcbiAge1wiaWRcIjpcInAxMDdcIixcIm5hbWVcIjpcIlR5bGVyIFZhbmNlXCIsXCJuYXRpb25cIjpcIlVTQVwiLFwiZmxhZ1wiOlwiXHVEODNDXHVEREZBXHVEODNDXHVEREY4XCIsXCJjbHViXCI6XCJDcm93bmhhbGwgRkNcIixcInBvc2l0aW9uXCI6XCJNSURcIixcImFnZVwiOjI1LFwiaGVpZ2h0Q21cIjoxODEsXCJyYXRpbmdcIjo4MyxcInN0YXRzXCI6e1wicGFjXCI6ODMsXCJzaG9cIjo3NixcInBhc1wiOjgyLFwiZGVmXCI6Nzl9LFwiaW1hZ2VcIjpcIlwifSxcbiAge1wiaWRcIjpcInAxMDhcIixcIm5hbWVcIjpcIkhcdTAwRTljdG9yIExvemFub1wiLFwibmF0aW9uXCI6XCJNZXhpY29cIixcImZsYWdcIjpcIlx1RDgzQ1x1RERGMlx1RDgzQ1x1RERGRFwiLFwiY2x1YlwiOlwiQ2FsZGVyYSBDRlwiLFwicG9zaXRpb25cIjpcIk1JRFwiLFwiYWdlXCI6MjYsXCJoZWlnaHRDbVwiOjE3OSxcInJhdGluZ1wiOjgyLFwic3RhdHNcIjp7XCJwYWNcIjo4MCxcInNob1wiOjc3LFwicGFzXCI6ODMsXCJkZWZcIjo3N30sXCJpbWFnZVwiOlwiXCJ9LFxuICB7XCJpZFwiOlwicDEwOVwiLFwibmFtZVwiOlwiVHVuZGUgQmFsb2d1blwiLFwibmF0aW9uXCI6XCJOaWdlcmlhXCIsXCJmbGFnXCI6XCJcdUQ4M0NcdURERjNcdUQ4M0NcdURERUNcIixcImNsdWJcIjpcIktlc3RyZWwgV2FuZGVyZXJzXCIsXCJwb3NpdGlvblwiOlwiTUlEXCIsXCJhZ2VcIjoyNixcImhlaWdodENtXCI6MTgzLFwicmF0aW5nXCI6ODIsXCJzdGF0c1wiOntcInBhY1wiOjgyLFwic2hvXCI6NzMsXCJwYXNcIjo4MCxcImRlZlwiOjgyfSxcImltYWdlXCI6XCJcIn0sXG4gIHtcImlkXCI6XCJwMTEwXCIsXCJuYW1lXCI6XCJLYXJpbSBFbC1TYXllZFwiLFwibmF0aW9uXCI6XCJFZ3lwdFwiLFwiZmxhZ1wiOlwiXHVEODNDXHVEREVBXHVEODNDXHVEREVDXCIsXCJjbHViXCI6XCJBdGxhcyBNYWdocmViXCIsXCJwb3NpdGlvblwiOlwiTUlEXCIsXCJhZ2VcIjoyNyxcImhlaWdodENtXCI6MTc4LFwicmF0aW5nXCI6ODEsXCJzdGF0c1wiOntcInBhY1wiOjgxLFwic2hvXCI6NzYsXCJwYXNcIjo4MyxcImRlZlwiOjcyfSxcImltYWdlXCI6XCJcIn0sXG4gIHtcImlkXCI6XCJwMTExXCIsXCJuYW1lXCI6XCJMaWFtIE8nQ29ubm9yXCIsXCJuYXRpb25cIjpcIkF1c3RyYWxpYVwiLFwiZmxhZ1wiOlwiXHVEODNDXHVEREU2XHVEODNDXHVEREZBXCIsXCJjbHViXCI6XCJTaWx2ZXJjb2FzdCBGQ1wiLFwicG9zaXRpb25cIjpcIk1JRFwiLFwiYWdlXCI6MjYsXCJoZWlnaHRDbVwiOjE4MixcInJhdGluZ1wiOjgwLFwic3RhdHNcIjp7XCJwYWNcIjo3OCxcInNob1wiOjc1LFwicGFzXCI6ODIsXCJkZWZcIjo3NH0sXCJpbWFnZVwiOlwiXCJ9LFxuICB7XCJpZFwiOlwicDExMlwiLFwibmFtZVwiOlwiTWF0aGlldSBQZWxsZXRpZXJcIixcIm5hdGlvblwiOlwiQ2FuYWRhXCIsXCJmbGFnXCI6XCJcdUQ4M0NcdURERThcdUQ4M0NcdURERTZcIixcImNsdWJcIjpcIkNyb3duaGFsbCBGQ1wiLFwicG9zaXRpb25cIjpcIk1JRFwiLFwiYWdlXCI6MjYsXCJoZWlnaHRDbVwiOjE3OSxcInJhdGluZ1wiOjgxLFwic3RhdHNcIjp7XCJwYWNcIjo4MCxcInNob1wiOjc0LFwicGFzXCI6ODMsXCJkZWZcIjo3Nn0sXCJpbWFnZVwiOlwiXCJ9LFxuICB7XCJpZFwiOlwicDExM1wiLFwibmFtZVwiOlwiUm9kcmlnbyBCYXB0aXN0YVwiLFwibmF0aW9uXCI6XCJCcmF6aWxcIixcImZsYWdcIjpcIlx1RDgzQ1x1RERFN1x1RDgzQ1x1RERGN1wiLFwiY2x1YlwiOlwiQmFoaWEgVmVyZGUgRkNcIixcInBvc2l0aW9uXCI6XCJNSURcIixcImFnZVwiOjI1LFwiaGVpZ2h0Q21cIjoxNzcsXCJyYXRpbmdcIjo4NCxcInN0YXRzXCI6e1wicGFjXCI6ODIsXCJzaG9cIjo3OSxcInBhc1wiOjg1LFwiZGVmXCI6NzR9LFwiaW1hZ2VcIjpcIlwifSxcbiAge1wiaWRcIjpcInAxMTRcIixcIm5hbWVcIjpcIkJyYW0gV2lsbGVtc1wiLFwibmF0aW9uXCI6XCJOZXRoZXJsYW5kc1wiLFwiZmxhZ1wiOlwiXHVEODNDXHVEREYzXHVEODNDXHVEREYxXCIsXCJjbHViXCI6XCJIYXJib3J2aWV3IEZDXCIsXCJwb3NpdGlvblwiOlwiTUlEXCIsXCJhZ2VcIjoyNCxcImhlaWdodENtXCI6MTg0LFwicmF0aW5nXCI6ODQsXCJzdGF0c1wiOntcInBhY1wiOjgxLFwic2hvXCI6NzgsXCJwYXNcIjo4NCxcImRlZlwiOjc3fSxcImltYWdlXCI6XCJcIn0sXG4gIHtcImlkXCI6XCJwMTE1XCIsXCJuYW1lXCI6XCJNaWxvXHUwMTYxIFZ1a292aVx1MDEwN1wiLFwibmF0aW9uXCI6XCJDcm9hdGlhXCIsXCJmbGFnXCI6XCJcdUQ4M0NcdURERURcdUQ4M0NcdURERjdcIixcImNsdWJcIjpcIkFlZ2VhbiBPbHltcGljXCIsXCJwb3NpdGlvblwiOlwiTUlEXCIsXCJhZ2VcIjoyNixcImhlaWdodENtXCI6MTgxLFwicmF0aW5nXCI6ODMsXCJzdGF0c1wiOntcInBhY1wiOjc5LFwic2hvXCI6NzYsXCJwYXNcIjo4NSxcImRlZlwiOjc2fSxcImltYWdlXCI6XCJcIn0sXG4gIHtcImlkXCI6XCJwMTE2XCIsXCJuYW1lXCI6XCJKdWxlcyBCZWF1bW9udFwiLFwibmF0aW9uXCI6XCJCZWxnaXVtXCIsXCJmbGFnXCI6XCJcdUQ4M0NcdURERTdcdUQ4M0NcdURERUFcIixcImNsdWJcIjpcIlZhbmd1YXJkIFVuaXRlZFwiLFwicG9zaXRpb25cIjpcIk1JRFwiLFwiYWdlXCI6MjUsXCJoZWlnaHRDbVwiOjE4MyxcInJhdGluZ1wiOjgzLFwic3RhdHNcIjp7XCJwYWNcIjo4MCxcInNob1wiOjc3LFwicGFzXCI6ODQsXCJkZWZcIjo3Nn0sXCJpbWFnZVwiOlwiXCJ9LFxuICB7XCJpZFwiOlwicDExN1wiLFwibmFtZVwiOlwiU2FuZGVyIFNvbGhlaW1cIixcIm5hdGlvblwiOlwiTm9yd2F5XCIsXCJmbGFnXCI6XCJcdUQ4M0NcdURERjNcdUQ4M0NcdURERjRcIixcImNsdWJcIjpcIkJvcmVhbCBJRlwiLFwicG9zaXRpb25cIjpcIk1JRFwiLFwiYWdlXCI6MjUsXCJoZWlnaHRDbVwiOjE4NyxcInJhdGluZ1wiOjgxLFwic3RhdHNcIjp7XCJwYWNcIjo3NyxcInNob1wiOjc0LFwicGFzXCI6ODEsXCJkZWZcIjo4MH0sXCJpbWFnZVwiOlwiXCJ9LFxuICB7XCJpZFwiOlwicDExOFwiLFwibmFtZVwiOlwiUmlrdSBLb2JheWFzaGlcIixcIm5hdGlvblwiOlwiSmFwYW5cIixcImZsYWdcIjpcIlx1RDgzQ1x1RERFRlx1RDgzQ1x1RERGNVwiLFwiY2x1YlwiOlwiU2FrdXJhIE1ldHJvXCIsXCJwb3NpdGlvblwiOlwiTUlEXCIsXCJhZ2VcIjoyNixcImhlaWdodENtXCI6MTc3LFwicmF0aW5nXCI6ODEsXCJzdGF0c1wiOntcInBhY1wiOjgwLFwic2hvXCI6NzUsXCJwYXNcIjo4MyxcImRlZlwiOjc2fSxcImltYWdlXCI6XCJcIn0sXG4gIHtcImlkXCI6XCJwMTE5XCIsXCJuYW1lXCI6XCJOaWNvbFx1MDBFMXMgQ2FicmVyYVwiLFwibmF0aW9uXCI6XCJVcnVndWF5XCIsXCJmbGFnXCI6XCJcdUQ4M0NcdURERkFcdUQ4M0NcdURERkVcIixcImNsdWJcIjpcIlRpZXJyYSBSb2phXCIsXCJwb3NpdGlvblwiOlwiTUlEXCIsXCJhZ2VcIjoyNCxcImhlaWdodENtXCI6MTgxLFwicmF0aW5nXCI6ODIsXCJzdGF0c1wiOntcInBhY1wiOjgxLFwic2hvXCI6NzQsXCJwYXNcIjo4MixcImRlZlwiOjgwfSxcImltYWdlXCI6XCJcIn0sXG4gIHtcImlkXCI6XCJwMTIwXCIsXCJuYW1lXCI6XCJFbGlhcyBMaW5kc3RyXHUwMEY2bVwiLFwibmF0aW9uXCI6XCJEZW5tYXJrXCIsXCJmbGFnXCI6XCJcdUQ4M0NcdURERTlcdUQ4M0NcdURERjBcIixcImNsdWJcIjpcIk5vcmR2aWsgVW5pdGVkXCIsXCJwb3NpdGlvblwiOlwiTUlEXCIsXCJhZ2VcIjoyNCxcImhlaWdodENtXCI6MTgwLFwicmF0aW5nXCI6ODAsXCJzdGF0c1wiOntcInBhY1wiOjgyLFwic2hvXCI6NzYsXCJwYXNcIjo4MSxcImRlZlwiOjY5fSxcImltYWdlXCI6XCJcIn0sXG5cbiAgLy8gPT09PT09PT09PT09PT09PT09PT09PT09IEZPUldBUkRTICg0MCkgPT09PT09PT09PT09PT09PT09PT09PT09XG4gIHtcImlkXCI6XCJwMTIxXCIsXCJuYW1lXCI6XCJLeWxpYW4tUmVuXHUwMEU5IENoZXZhbGllclwiLFwibmF0aW9uXCI6XCJGcmFuY2VcIixcImZsYWdcIjpcIlx1RDgzQ1x1RERFQlx1RDgzQ1x1RERGN1wiLFwiY2x1YlwiOlwiTW9udGNsYWlyIE9seW1waXF1ZVwiLFwicG9zaXRpb25cIjpcIkZXRFwiLFwiYWdlXCI6MjUsXCJoZWlnaHRDbVwiOjE3OSxcInJhdGluZ1wiOjk0LFwic3RhdHNcIjp7XCJwYWNcIjo5NixcInNob1wiOjkyLFwicGFzXCI6ODMsXCJkZWZcIjozOX0sXCJpbWFnZVwiOlwiXCJ9LFxuICB7XCJpZFwiOlwicDEyMlwiLFwibmFtZVwiOlwiU29yZW4gSGFsZG9yc2VuXCIsXCJuYXRpb25cIjpcIk5vcndheVwiLFwiZmxhZ1wiOlwiXHVEODNDXHVEREYzXHVEODNDXHVEREY0XCIsXCJjbHViXCI6XCJCb3JlYWwgSUZcIixcInBvc2l0aW9uXCI6XCJGV0RcIixcImFnZVwiOjI0LFwiaGVpZ2h0Q21cIjoxOTUsXCJyYXRpbmdcIjo5MyxcInN0YXRzXCI6e1wicGFjXCI6OTAsXCJzaG9cIjo5NCxcInBhc1wiOjcyLFwiZGVmXCI6NDZ9LFwiaW1hZ2VcIjpcIlwifSxcbiAge1wiaWRcIjpcInAxMjNcIixcIm5hbWVcIjpcIk1hdGVvIFNhbnRhbWFyXHUwMEVEYVwiLFwibmF0aW9uXCI6XCJBcmdlbnRpbmFcIixcImZsYWdcIjpcIlx1RDgzQ1x1RERFNlx1RDgzQ1x1RERGN1wiLFwiY2x1YlwiOlwiUGFtcGEgQXp1bCBDQVwiLFwicG9zaXRpb25cIjpcIkZXRFwiLFwiYWdlXCI6MjcsXCJoZWlnaHRDbVwiOjE3NSxcInJhdGluZ1wiOjkyLFwic3RhdHNcIjp7XCJwYWNcIjo4OCxcInNob1wiOjkxLFwicGFzXCI6OTAsXCJkZWZcIjo0Mn0sXCJpbWFnZVwiOlwiXCJ9LFxuICB7XCJpZFwiOlwicDEyNFwiLFwibmFtZVwiOlwiQ2FpbyBCYXJib3NhXCIsXCJuYXRpb25cIjpcIkJyYXppbFwiLFwiZmxhZ1wiOlwiXHVEODNDXHVEREU3XHVEODNDXHVEREY3XCIsXCJjbHViXCI6XCJCYWhpYSBWZXJkZSBGQ1wiLFwicG9zaXRpb25cIjpcIkZXRFwiLFwiYWdlXCI6MjQsXCJoZWlnaHRDbVwiOjE3NixcInJhdGluZ1wiOjkyLFwic3RhdHNcIjp7XCJwYWNcIjo5NSxcInNob1wiOjg3LFwicGFzXCI6ODQsXCJkZWZcIjozNn0sXCJpbWFnZVwiOlwiXCJ9LFxuICB7XCJpZFwiOlwicDEyNVwiLFwibmFtZVwiOlwiSGFycnkgQXNod29ydGhcIixcIm5hdGlvblwiOlwiRW5nbGFuZFwiLFwiZmxhZ1wiOlwiXHVEODNDXHVERkY0XHVEQjQwXHVEQzY3XHVEQjQwXHVEQzYyXHVEQjQwXHVEQzY1XHVEQjQwXHVEQzZFXHVEQjQwXHVEQzY3XHVEQjQwXHVEQzdGXCIsXCJjbHViXCI6XCJSZWRjcmVzdCBBdGhsZXRpY1wiLFwicG9zaXRpb25cIjpcIkZXRFwiLFwiYWdlXCI6MjksXCJoZWlnaHRDbVwiOjE4OCxcInJhdGluZ1wiOjkxLFwic3RhdHNcIjp7XCJwYWNcIjo3NixcInNob1wiOjk0LFwicGFzXCI6ODYsXCJkZWZcIjo1MH0sXCJpbWFnZVwiOlwiXCJ9LFxuICB7XCJpZFwiOlwicDEyNlwiLFwibmFtZVwiOlwiVGFyZWsgRWwtSGFkZGFkXCIsXCJuYXRpb25cIjpcIkVneXB0XCIsXCJmbGFnXCI6XCJcdUQ4M0NcdURERUFcdUQ4M0NcdURERUNcIixcImNsdWJcIjpcIklyb25icmlkZ2UgRkNcIixcInBvc2l0aW9uXCI6XCJGV0RcIixcImFnZVwiOjMwLFwiaGVpZ2h0Q21cIjoxNzUsXCJyYXRpbmdcIjo5MSxcInN0YXRzXCI6e1wicGFjXCI6OTAsXCJzaG9cIjo5MCxcInBhc1wiOjg1LFwiZGVmXCI6NDV9LFwiaW1hZ2VcIjpcIlwifSxcbiAge1wiaWRcIjpcInAxMjdcIixcIm5hbWVcIjpcIkxhdXRhcm8gQ2lzbmVyb3NcIixcIm5hdGlvblwiOlwiQXJnZW50aW5hXCIsXCJmbGFnXCI6XCJcdUQ4M0NcdURERTZcdUQ4M0NcdURERjdcIixcImNsdWJcIjpcIlZlc3BlcmEgQUNcIixcInBvc2l0aW9uXCI6XCJGV0RcIixcImFnZVwiOjI2LFwiaGVpZ2h0Q21cIjoxNzcsXCJyYXRpbmdcIjo5MCxcInN0YXRzXCI6e1wicGFjXCI6ODUsXCJzaG9cIjo5MCxcInBhc1wiOjc4LFwiZGVmXCI6NTJ9LFwiaW1hZ2VcIjpcIlwifSxcbiAge1wiaWRcIjpcInAxMjhcIixcIm5hbWVcIjpcIlJhZmFlbCBOb2d1ZWlyYVwiLFwibmF0aW9uXCI6XCJQb3J0dWdhbFwiLFwiZmxhZ1wiOlwiXHVEODNDXHVEREY1XHVEODNDXHVEREY5XCIsXCJjbHViXCI6XCJTcG9ydGluZyBMdXNpdGFuaWFcIixcInBvc2l0aW9uXCI6XCJGV0RcIixcImFnZVwiOjI1LFwiaGVpZ2h0Q21cIjoxODYsXCJyYXRpbmdcIjo4OSxcInN0YXRzXCI6e1wicGFjXCI6OTMsXCJzaG9cIjo4NSxcInBhc1wiOjgyLFwiZGVmXCI6Mzh9LFwiaW1hZ2VcIjpcIlwifSxcbiAge1wiaWRcIjpcInAxMjlcIixcIm5hbWVcIjpcIk93ZW4gR2FsbGFnaGVyXCIsXCJuYXRpb25cIjpcIkVuZ2xhbmRcIixcImZsYWdcIjpcIlx1RDgzQ1x1REZGNFx1REI0MFx1REM2N1x1REI0MFx1REM2Mlx1REI0MFx1REM2NVx1REI0MFx1REM2RVx1REI0MFx1REM2N1x1REI0MFx1REM3RlwiLFwiY2x1YlwiOlwiVGhhbWVzIEFsYmlvblwiLFwicG9zaXRpb25cIjpcIkZXRFwiLFwiYWdlXCI6MjMsXCJoZWlnaHRDbVwiOjE3OCxcInJhdGluZ1wiOjg5LFwic3RhdHNcIjp7XCJwYWNcIjo4OSxcInNob1wiOjg2LFwicGFzXCI6ODYsXCJkZWZcIjo1Nn0sXCJpbWFnZVwiOlwiXCJ9LFxuICB7XCJpZFwiOlwicDEzMFwiLFwibmFtZVwiOlwiXHUwMEMxbHZhcm8gQ3VldmFzXCIsXCJuYXRpb25cIjpcIlNwYWluXCIsXCJmbGFnXCI6XCJcdUQ4M0NcdURERUFcdUQ4M0NcdURERjhcIixcImNsdWJcIjpcIlNvbGFyYSBTQ1wiLFwicG9zaXRpb25cIjpcIkZXRFwiLFwiYWdlXCI6MjAsXCJoZWlnaHRDbVwiOjE3OSxcInJhdGluZ1wiOjg5LFwic3RhdHNcIjp7XCJwYWNcIjo5MSxcInNob1wiOjg0LFwicGFzXCI6ODcsXCJkZWZcIjo0MX0sXCJpbWFnZVwiOlwiXCJ9LFxuICB7XCJpZFwiOlwicDEzMVwiLFwibmFtZVwiOlwiTWluLUh5dWsgU2VvXCIsXCJuYXRpb25cIjpcIlNvdXRoIEtvcmVhXCIsXCJmbGFnXCI6XCJcdUQ4M0NcdURERjBcdUQ4M0NcdURERjdcIixcImNsdWJcIjpcIkthbnNhaSBDcmVzdFwiLFwicG9zaXRpb25cIjpcIkZXRFwiLFwiYWdlXCI6MjksXCJoZWlnaHRDbVwiOjE4MyxcInJhdGluZ1wiOjg5LFwic3RhdHNcIjp7XCJwYWNcIjo4OSxcInNob1wiOjkwLFwicGFzXCI6ODIsXCJkZWZcIjo0NH0sXCJpbWFnZVwiOlwiXCJ9LFxuICB7XCJpZFwiOlwicDEzMlwiLFwibmFtZVwiOlwiVmljdG9yIEFkZXdhbGVcIixcIm5hdGlvblwiOlwiTmlnZXJpYVwiLFwiZmxhZ1wiOlwiXHVEODNDXHVEREYzXHVEODNDXHVEREVDXCIsXCJjbHViXCI6XCJLZXN0cmVsIFdhbmRlcmVyc1wiLFwicG9zaXRpb25cIjpcIkZXRFwiLFwiYWdlXCI6MjUsXCJoZWlnaHRDbVwiOjE4NixcInJhdGluZ1wiOjg4LFwic3RhdHNcIjp7XCJwYWNcIjo5MSxcInNob1wiOjg4LFwicGFzXCI6NzEsXCJkZWZcIjo0M30sXCJpbWFnZVwiOlwiXCJ9LFxuICB7XCJpZFwiOlwicDEzM1wiLFwibmFtZVwiOlwiRGF3aWQgS293YWxza2lcIixcIm5hdGlvblwiOlwiUG9sYW5kXCIsXCJmbGFnXCI6XCJcdUQ4M0NcdURERjVcdUQ4M0NcdURERjFcIixcImNsdWJcIjpcIkFscGVudmVyZWluIEZDXCIsXCJwb3NpdGlvblwiOlwiRldEXCIsXCJhZ2VcIjozMixcImhlaWdodENtXCI6MTg1LFwicmF0aW5nXCI6ODksXCJzdGF0c1wiOntcInBhY1wiOjc3LFwic2hvXCI6OTEsXCJwYXNcIjo3OSxcImRlZlwiOjQ1fSxcImltYWdlXCI6XCJcIn0sXG4gIHtcImlkXCI6XCJwMTM0XCIsXCJuYW1lXCI6XCJMdWlzIEZlcm5hbmRvIFBhelwiLFwibmF0aW9uXCI6XCJDb2xvbWJpYVwiLFwiZmxhZ1wiOlwiXHVEODNDXHVEREU4XHVEODNDXHVEREY0XCIsXCJjbHViXCI6XCJDYWxkZXJhIENGXCIsXCJwb3NpdGlvblwiOlwiRldEXCIsXCJhZ2VcIjoyNixcImhlaWdodENtXCI6MTc4LFwicmF0aW5nXCI6ODgsXCJzdGF0c1wiOntcInBhY1wiOjkyLFwic2hvXCI6ODQsXCJwYXNcIjo4MSxcImRlZlwiOjQ0fSxcImltYWdlXCI6XCJcIn0sXG4gIHtcImlkXCI6XCJwMTM1XCIsXCJuYW1lXCI6XCJBbnRvaW5lIFJvY2hlXCIsXCJuYXRpb25cIjpcIkZyYW5jZVwiLFwiZmxhZ1wiOlwiXHVEODNDXHVEREVCXHVEODNDXHVEREY3XCIsXCJjbHViXCI6XCJQb3J0IFZlbGxvbmFcIixcInBvc2l0aW9uXCI6XCJGV0RcIixcImFnZVwiOjI3LFwiaGVpZ2h0Q21cIjoxNzcsXCJyYXRpbmdcIjo4OCxcInN0YXRzXCI6e1wicGFjXCI6ODYsXCJzaG9cIjo4NyxcInBhc1wiOjg2LFwiZGVmXCI6NTR9LFwiaW1hZ2VcIjpcIlwifSxcbiAge1wiaWRcIjpcInAxMzZcIixcIm5hbWVcIjpcIkx1a2FzIEJlcmdzdHJcdTAwRjZtXCIsXCJuYXRpb25cIjpcIlN3ZWRlblwiLFwiZmxhZ1wiOlwiXHVEODNDXHVEREY4XHVEODNDXHVEREVBXCIsXCJjbHViXCI6XCJWYWxreXJpZSBCS1wiLFwicG9zaXRpb25cIjpcIkZXRFwiLFwiYWdlXCI6MjUsXCJoZWlnaHRDbVwiOjE5MCxcInJhdGluZ1wiOjg4LFwic3RhdHNcIjp7XCJwYWNcIjo4OCxcInNob1wiOjg4LFwicGFzXCI6NzcsXCJkZWZcIjo0MX0sXCJpbWFnZVwiOlwiXCJ9LFxuICB7XCJpZFwiOlwicDEzN1wiLFwibmFtZVwiOlwiRGFudGUgUm9zc2lcIixcIm5hdGlvblwiOlwiSXRhbHlcIixcImZsYWdcIjpcIlx1RDgzQ1x1RERFRVx1RDgzQ1x1RERGOVwiLFwiY2x1YlwiOlwiQXVyZWxpYSBDYWxjaW9cIixcInBvc2l0aW9uXCI6XCJGV0RcIixcImFnZVwiOjI1LFwiaGVpZ2h0Q21cIjoxNzgsXCJyYXRpbmdcIjo4NixcInN0YXRzXCI6e1wicGFjXCI6OTAsXCJzaG9cIjo4NCxcInBhc1wiOjgwLFwiZGVmXCI6NDZ9LFwiaW1hZ2VcIjpcIlwifSxcbiAge1wiaWRcIjpcInAxMzhcIixcIm5hbWVcIjpcIkZlbGlwZSBBcmFudGVzXCIsXCJuYXRpb25cIjpcIkJyYXppbFwiLFwiZmxhZ1wiOlwiXHVEODNDXHVEREU3XHVEODNDXHVEREY3XCIsXCJjbHViXCI6XCJDYXN0ZWxub3ZhIENGXCIsXCJwb3NpdGlvblwiOlwiRldEXCIsXCJhZ2VcIjoyMyxcImhlaWdodENtXCI6MTc1LFwicmF0aW5nXCI6ODcsXCJzdGF0c1wiOntcInBhY1wiOjkxLFwic2hvXCI6ODUsXCJwYXNcIjo4MyxcImRlZlwiOjQyfSxcImltYWdlXCI6XCJcIn0sXG4gIHtcImlkXCI6XCJwMTM5XCIsXCJuYW1lXCI6XCJTYWRpbyBEaWFsbG9cIixcIm5hdGlvblwiOlwiU2VuZWdhbFwiLFwiZmxhZ1wiOlwiXHVEODNDXHVEREY4XHVEODNDXHVEREYzXCIsXCJjbHViXCI6XCJTYXZhbm5hIFN0YXJzXCIsXCJwb3NpdGlvblwiOlwiRldEXCIsXCJhZ2VcIjoyNixcImhlaWdodENtXCI6MTc5LFwicmF0aW5nXCI6ODYsXCJzdGF0c1wiOntcInBhY1wiOjkwLFwic2hvXCI6ODUsXCJwYXNcIjo3OSxcImRlZlwiOjQ1fSxcImltYWdlXCI6XCJcIn0sXG4gIHtcImlkXCI6XCJwMTQwXCIsXCJuYW1lXCI6XCJUaGlqcyBWYW4gRGlqay1TbWl0XCIsXCJuYXRpb25cIjpcIk5ldGhlcmxhbmRzXCIsXCJmbGFnXCI6XCJcdUQ4M0NcdURERjNcdUQ4M0NcdURERjFcIixcImNsdWJcIjpcIkhhcmJvcnZpZXcgRkNcIixcInBvc2l0aW9uXCI6XCJGV0RcIixcImFnZVwiOjI1LFwiaGVpZ2h0Q21cIjoxODgsXCJyYXRpbmdcIjo4NixcInN0YXRzXCI6e1wicGFjXCI6ODcsXCJzaG9cIjo4NSxcInBhc1wiOjgwLFwiZGVmXCI6NDR9LFwiaW1hZ2VcIjpcIlwifSxcbiAge1wiaWRcIjpcInAxNDFcIixcIm5hbWVcIjpcIk1heGltaWxpYW4gS29jaFwiLFwibmF0aW9uXCI6XCJHZXJtYW55XCIsXCJmbGFnXCI6XCJcdUQ4M0NcdURERTlcdUQ4M0NcdURERUFcIixcImNsdWJcIjpcIlJoZWlud2VyayAwNFwiLFwicG9zaXRpb25cIjpcIkZXRFwiLFwiYWdlXCI6MjUsXCJoZWlnaHRDbVwiOjE4NixcInJhdGluZ1wiOjg2LFwic3RhdHNcIjp7XCJwYWNcIjo4NSxcInNob1wiOjg2LFwicGFzXCI6ODEsXCJkZWZcIjo0N30sXCJpbWFnZVwiOlwiXCJ9LFxuICB7XCJpZFwiOlwicDE0MlwiLFwibmFtZVwiOlwiSVx1MDBGMWFraSBaYWJhbGFcIixcIm5hdGlvblwiOlwiU3BhaW5cIixcImZsYWdcIjpcIlx1RDgzQ1x1RERFQVx1RDgzQ1x1RERGOFwiLFwiY2x1YlwiOlwiQ2FzdGVsbm92YSBDRlwiLFwicG9zaXRpb25cIjpcIkZXRFwiLFwiYWdlXCI6MjIsXCJoZWlnaHRDbVwiOjE4MCxcInJhdGluZ1wiOjg2LFwic3RhdHNcIjp7XCJwYWNcIjo5MyxcInNob1wiOjgyLFwicGFzXCI6ODEsXCJkZWZcIjo0MH0sXCJpbWFnZVwiOlwiXCJ9LFxuICB7XCJpZFwiOlwicDE0M1wiLFwibmFtZVwiOlwiUm9tYWluIERlc2NoYW1wc1wiLFwibmF0aW9uXCI6XCJCZWxnaXVtXCIsXCJmbGFnXCI6XCJcdUQ4M0NcdURERTdcdUQ4M0NcdURERUFcIixcImNsdWJcIjpcIlZhbmd1YXJkIFVuaXRlZFwiLFwicG9zaXRpb25cIjpcIkZXRFwiLFwiYWdlXCI6MjQsXCJoZWlnaHRDbVwiOjE3NixcInJhdGluZ1wiOjg2LFwic3RhdHNcIjp7XCJwYWNcIjo5MyxcInNob1wiOjgyLFwicGFzXCI6ODEsXCJkZWZcIjozOH0sXCJpbWFnZVwiOlwiXCJ9LFxuICB7XCJpZFwiOlwicDE0NFwiLFwibmFtZVwiOlwiRGFyd2luIFBhcmVkZXNcIixcIm5hdGlvblwiOlwiVXJ1Z3VheVwiLFwiZmxhZ1wiOlwiXHVEODNDXHVEREZBXHVEODNDXHVEREZFXCIsXCJjbHViXCI6XCJUaWVycmEgUm9qYVwiLFwicG9zaXRpb25cIjpcIkZXRFwiLFwiYWdlXCI6MjUsXCJoZWlnaHRDbVwiOjE4NyxcInJhdGluZ1wiOjg2LFwic3RhdHNcIjp7XCJwYWNcIjo5MSxcInNob1wiOjg1LFwicGFzXCI6NzQsXCJkZWZcIjo0NH0sXCJpbWFnZVwiOlwiXCJ9LFxuICB7XCJpZFwiOlwicDE0NVwiLFwibmFtZVwiOlwiSGFraW0gWmlhbmlcIixcIm5hdGlvblwiOlwiTW9yb2Njb1wiLFwiZmxhZ1wiOlwiXHVEODNDXHVEREYyXHVEODNDXHVEREU2XCIsXCJjbHViXCI6XCJBdGxhcyBNYWdocmViXCIsXCJwb3NpdGlvblwiOlwiRldEXCIsXCJhZ2VcIjoyNSxcImhlaWdodENtXCI6MTgxLFwicmF0aW5nXCI6ODUsXCJzdGF0c1wiOntcInBhY1wiOjg2LFwic2hvXCI6ODQsXCJwYXNcIjo4MyxcImRlZlwiOjQyfSxcImltYWdlXCI6XCJcIn0sXG4gIHtcImlkXCI6XCJwMTQ2XCIsXCJuYW1lXCI6XCJSYXNtdXMgVmVzdGVyZ2FhcmRcIixcIm5hdGlvblwiOlwiRGVubWFya1wiLFwiZmxhZ1wiOlwiXHVEODNDXHVEREU5XHVEODNDXHVEREYwXCIsXCJjbHViXCI6XCJOb3JkdmlrIFVuaXRlZFwiLFwicG9zaXRpb25cIjpcIkZXRFwiLFwiYWdlXCI6MjIsXCJoZWlnaHRDbVwiOjE4OSxcInJhdGluZ1wiOjg0LFwic3RhdHNcIjp7XCJwYWNcIjo4OCxcInNob1wiOjg0LFwicGFzXCI6NzMsXCJkZWZcIjo0MX0sXCJpbWFnZVwiOlwiXCJ9LFxuICB7XCJpZFwiOlwicDE0N1wiLFwibmFtZVwiOlwiUmVuIFNhdG9cIixcIm5hdGlvblwiOlwiSmFwYW5cIixcImZsYWdcIjpcIlx1RDgzQ1x1RERFRlx1RDgzQ1x1RERGNVwiLFwiY2x1YlwiOlwiU2FrdXJhIE1ldHJvXCIsXCJwb3NpdGlvblwiOlwiRldEXCIsXCJhZ2VcIjoyNixcImhlaWdodENtXCI6MTc4LFwicmF0aW5nXCI6ODUsXCJzdGF0c1wiOntcInBhY1wiOjkxLFwic2hvXCI6ODIsXCJwYXNcIjo4MSxcImRlZlwiOjQ3fSxcImltYWdlXCI6XCJcIn0sXG4gIHtcImlkXCI6XCJwMTQ4XCIsXCJuYW1lXCI6XCJDaHJpc3RpYW4gVmFuY2VcIixcIm5hdGlvblwiOlwiVVNBXCIsXCJmbGFnXCI6XCJcdUQ4M0NcdURERkFcdUQ4M0NcdURERjhcIixcImNsdWJcIjpcIkNyb3duaGFsbCBGQ1wiLFwicG9zaXRpb25cIjpcIkZXRFwiLFwiYWdlXCI6MjYsXCJoZWlnaHRDbVwiOjE3NyxcInJhdGluZ1wiOjg1LFwic3RhdHNcIjp7XCJwYWNcIjo4OCxcInNob1wiOjgzLFwicGFzXCI6ODIsXCJkZWZcIjo0NH0sXCJpbWFnZVwiOlwiXCJ9LFxuICB7XCJpZFwiOlwicDE0OVwiLFwibmFtZVwiOlwiU2FudGlhZ28gSGVycmVyYVwiLFwibmF0aW9uXCI6XCJNZXhpY29cIixcImZsYWdcIjpcIlx1RDgzQ1x1RERGMlx1RDgzQ1x1RERGRFwiLFwiY2x1YlwiOlwiQ2FsZGVyYSBDRlwiLFwicG9zaXRpb25cIjpcIkZXRFwiLFwiYWdlXCI6MjMsXCJoZWlnaHRDbVwiOjE4MyxcInJhdGluZ1wiOjg0LFwic3RhdHNcIjp7XCJwYWNcIjo4NCxcInNob1wiOjg1LFwicGFzXCI6NzUsXCJkZWZcIjo0MH0sXCJpbWFnZVwiOlwiXCJ9LFxuICB7XCJpZFwiOlwicDE1MFwiLFwibmFtZVwiOlwiTm9haCBUcmVtYmxheVwiLFwibmF0aW9uXCI6XCJDYW5hZGFcIixcImZsYWdcIjpcIlx1RDgzQ1x1RERFOFx1RDgzQ1x1RERFNlwiLFwiY2x1YlwiOlwiQ3Jvd25oYWxsIEZDXCIsXCJwb3NpdGlvblwiOlwiRldEXCIsXCJhZ2VcIjoyNCxcImhlaWdodENtXCI6MTgwLFwicmF0aW5nXCI6ODUsXCJzdGF0c1wiOntcInBhY1wiOjg3LFwic2hvXCI6ODYsXCJwYXNcIjo3OCxcImRlZlwiOjQzfSxcImltYWdlXCI6XCJcIn0sXG4gIHtcImlkXCI6XCJwMTUxXCIsXCJuYW1lXCI6XCJLZXJlbSBBeWRcdTAxMzFuXCIsXCJuYXRpb25cIjpcIlR1cmtleVwiLFwiZmxhZ1wiOlwiXHVEODNDXHVEREY5XHVEODNDXHVEREY3XCIsXCJjbHViXCI6XCJCb3NwaG9ydXMgQ3Jlc3RcIixcInBvc2l0aW9uXCI6XCJGV0RcIixcImFnZVwiOjI0LFwiaGVpZ2h0Q21cIjoxNzYsXCJyYXRpbmdcIjo4MyxcInN0YXRzXCI6e1wicGFjXCI6ODgsXCJzaG9cIjo4MixcInBhc1wiOjc5LFwiZGVmXCI6NDF9LFwiaW1hZ2VcIjpcIlwifSxcbiAge1wiaWRcIjpcInAxNTJcIixcIm5hbWVcIjpcIkJyZWVsIEthdWZtYW5uXCIsXCJuYXRpb25cIjpcIlN3aXR6ZXJsYW5kXCIsXCJmbGFnXCI6XCJcdUQ4M0NcdURERThcdUQ4M0NcdURERURcIixcImNsdWJcIjpcIkFscGVudmVyZWluIEZDXCIsXCJwb3NpdGlvblwiOlwiRldEXCIsXCJhZ2VcIjoyNixcImhlaWdodENtXCI6MTg1LFwicmF0aW5nXCI6ODMsXCJzdGF0c1wiOntcInBhY1wiOjg3LFwic2hvXCI6ODIsXCJwYXNcIjo3NixcImRlZlwiOjQ1fSxcImltYWdlXCI6XCJcIn0sXG4gIHtcImlkXCI6XCJwMTUzXCIsXCJuYW1lXCI6XCJBbnRlIEtvdmFcdTAxMERcIixcIm5hdGlvblwiOlwiQ3JvYXRpYVwiLFwiZmxhZ1wiOlwiXHVEODNDXHVEREVEXHVEODNDXHVEREY3XCIsXCJjbHViXCI6XCJBZWdlYW4gT2x5bXBpY1wiLFwicG9zaXRpb25cIjpcIkZXRFwiLFwiYWdlXCI6MjcsXCJoZWlnaHRDbVwiOjE4NCxcInJhdGluZ1wiOjgzLFwic3RhdHNcIjp7XCJwYWNcIjo4MSxcInNob1wiOjg1LFwicGFzXCI6NzksXCJkZWZcIjo0M30sXCJpbWFnZVwiOlwiXCJ9LFxuICB7XCJpZFwiOlwicDE1NFwiLFwibmFtZVwiOlwiR2F2aW4gTXVucm9cIixcIm5hdGlvblwiOlwiU2NvdGxhbmRcIixcImZsYWdcIjpcIlx1RDgzQ1x1REZGNFx1REI0MFx1REM2N1x1REI0MFx1REM2Mlx1REI0MFx1REM3M1x1REI0MFx1REM2M1x1REI0MFx1REM3NFx1REI0MFx1REM3RlwiLFwiY2x1YlwiOlwiRW1lcmFsZCBWYWxlIEZDXCIsXCJwb3NpdGlvblwiOlwiRldEXCIsXCJhZ2VcIjoyNSxcImhlaWdodENtXCI6MTgyLFwicmF0aW5nXCI6ODEsXCJzdGF0c1wiOntcInBhY1wiOjg1LFwic2hvXCI6ODEsXCJwYXNcIjo3NixcImRlZlwiOjQ1fSxcImltYWdlXCI6XCJcIn0sXG4gIHtcImlkXCI6XCJwMTU1XCIsXCJuYW1lXCI6XCJKYXhvbiBSZWlkXCIsXCJuYXRpb25cIjpcIkF1c3RyYWxpYVwiLFwiZmxhZ1wiOlwiXHVEODNDXHVEREU2XHVEODNDXHVEREZBXCIsXCJjbHViXCI6XCJTaWx2ZXJjb2FzdCBGQ1wiLFwicG9zaXRpb25cIjpcIkZXRFwiLFwiYWdlXCI6MjMsXCJoZWlnaHRDbVwiOjE4MSxcInJhdGluZ1wiOjgwLFwic3RhdHNcIjp7XCJwYWNcIjo4OSxcInNob1wiOjc5LFwicGFzXCI6NzUsXCJkZWZcIjo0Mn0sXCJpbWFnZVwiOlwiXCJ9LFxuICB7XCJpZFwiOlwicDE1NlwiLFwibmFtZVwiOlwiSnVsaVx1MDBFMW4gQmVuYXZpZGVzXCIsXCJuYXRpb25cIjpcIkFyZ2VudGluYVwiLFwiZmxhZ1wiOlwiXHVEODNDXHVEREU2XHVEODNDXHVEREY3XCIsXCJjbHViXCI6XCJQb3J0IFZlbGxvbmFcIixcInBvc2l0aW9uXCI6XCJGV0RcIixcImFnZVwiOjI0LFwiaGVpZ2h0Q21cIjoxNzQsXCJyYXRpbmdcIjo4NixcInN0YXRzXCI6e1wicGFjXCI6ODcsXCJzaG9cIjo4NSxcInBhc1wiOjgyLFwiZGVmXCI6NDl9LFwiaW1hZ2VcIjpcIlwifSxcbiAge1wiaWRcIjpcInAxNTdcIixcIm5hbWVcIjpcIkRpb2dvIFRhdmFyZXNcIixcIm5hdGlvblwiOlwiUG9ydHVnYWxcIixcImZsYWdcIjpcIlx1RDgzQ1x1RERGNVx1RDgzQ1x1RERGOVwiLFwiY2x1YlwiOlwiU3BvcnRpbmcgTHVzaXRhbmlhXCIsXCJwb3NpdGlvblwiOlwiRldEXCIsXCJhZ2VcIjoyNixcImhlaWdodENtXCI6MTc5LFwicmF0aW5nXCI6ODUsXCJzdGF0c1wiOntcInBhY1wiOjg2LFwic2hvXCI6ODUsXCJwYXNcIjo3OSxcImRlZlwiOjQ4fSxcImltYWdlXCI6XCJcIn0sXG4gIHtcImlkXCI6XCJwMTU4XCIsXCJuYW1lXCI6XCJBbWFkb3UgQ2lzc1x1MDBFOVwiLFwibmF0aW9uXCI6XCJTZW5lZ2FsXCIsXCJmbGFnXCI6XCJcdUQ4M0NcdURERjhcdUQ4M0NcdURERjNcIixcImNsdWJcIjpcIktlc3RyZWwgV2FuZGVyZXJzXCIsXCJwb3NpdGlvblwiOlwiRldEXCIsXCJhZ2VcIjoyMyxcImhlaWdodENtXCI6MTg0LFwicmF0aW5nXCI6ODMsXCJzdGF0c1wiOntcInBhY1wiOjg5LFwic2hvXCI6ODIsXCJwYXNcIjo3NCxcImRlZlwiOjQzfSxcImltYWdlXCI6XCJcIn0sXG4gIHtcImlkXCI6XCJwMTU5XCIsXCJuYW1lXCI6XCJPbGxpZSBUaG9ybnRvblwiLFwibmF0aW9uXCI6XCJFbmdsYW5kXCIsXCJmbGFnXCI6XCJcdUQ4M0NcdURGRjRcdURCNDBcdURDNjdcdURCNDBcdURDNjJcdURCNDBcdURDNjVcdURCNDBcdURDNkVcdURCNDBcdURDNjdcdURCNDBcdURDN0ZcIixcImNsdWJcIjpcIklyb25icmlkZ2UgRkNcIixcInBvc2l0aW9uXCI6XCJGV0RcIixcImFnZVwiOjI3LFwiaGVpZ2h0Q21cIjoxODEsXCJyYXRpbmdcIjo4NSxcInN0YXRzXCI6e1wicGFjXCI6ODYsXCJzaG9cIjo4NSxcInBhc1wiOjc4LFwiZGVmXCI6NDZ9LFwiaW1hZ2VcIjpcIlwifSxcbiAge1wiaWRcIjpcInAxNjBcIixcIm5hbWVcIjpcIkh1Z28gQ2FzdGVsbFx1MDBGM1wiLFwibmF0aW9uXCI6XCJTcGFpblwiLFwiZmxhZ1wiOlwiXHVEODNDXHVEREVBXHVEODNDXHVEREY4XCIsXCJjbHViXCI6XCJTb2xhcmEgU0NcIixcInBvc2l0aW9uXCI6XCJGV0RcIixcImFnZVwiOjI1LFwiaGVpZ2h0Q21cIjoxODMsXCJyYXRpbmdcIjo4NCxcInN0YXRzXCI6e1wicGFjXCI6ODQsXCJzaG9cIjo4NCxcInBhc1wiOjc5LFwiZGVmXCI6NDR9LFwiaW1hZ2VcIjpcIlwifSxcbl07XG4iLCAiaW1wb3J0IHsgUExBWUVSU19EQiB9IGZyb20gJy4vcGxheWVycyc7XG5pbXBvcnQgdHlwZSB7XG4gIERyYWZ0ZWRQbGF5ZXIsXG4gIE1hbmFnZXJTdGF0ZSxcbiAgTWF0Y2hBd2FyZCxcbiAgTWF0Y2hSZXN1bHRzLFxuICBNYXRjaFNldHRpbmdzLFxuICBNYXRjaFN0YXRlLFxuICBQbGF5ZXIsXG4gIFBvc2l0aW9uLFxuICBTY29yZUJyZWFrZG93bixcbn0gZnJvbSAnLi90eXBlcyc7XG5cbmV4cG9ydCBjb25zdCBJTklUSUFMX0JVREdFVCA9IDIwO1xuZXhwb3J0IGNvbnN0IFNRVUFEX1NJWkUgPSA2O1xuZXhwb3J0IGNvbnN0IFRPVEFMX1JPVU5EUyA9IDEyO1xuZXhwb3J0IGNvbnN0IFRVUk5fVElNRVJfU0VDT05EUyA9IDE1O1xuZXhwb3J0IGNvbnN0IEFMTF9QT1NJVElPTlM6IFBvc2l0aW9uW10gPSBbJ0dLJywgJ0RFRicsICdNSUQnLCAnRldEJ107XG5cbmV4cG9ydCBmdW5jdGlvbiBjcmVhdGVJbml0aWFsU3RhdGUoKTogTWF0Y2hTdGF0ZSB7XG4gIHJldHVybiB7XG4gICAgcGhhc2U6ICdzdGFydCcsXG4gICAgc2V0dGluZ3M6IHtcbiAgICAgIHAxTmFtZTogJ1BsYXllciAxJyxcbiAgICAgIHAyTmFtZTogJ1BsYXllciAyJyxcbiAgICAgIHRpbWVyRW5hYmxlZDogZmFsc2UsXG4gICAgICBzb3VuZEVuYWJsZWQ6IHRydWUsXG4gICAgfSxcbiAgICBkZWNrOiBbXSxcbiAgICByb3VuZEluZGV4OiAwLFxuICAgIG9wZW5lckluZGV4OiAwLFxuICAgIGFjdGl2ZVBsYXllcjogMCxcbiAgICBjdXJyZW50QmlkOiAwLFxuICAgIGN1cnJlbnRMZWFkZXI6IG51bGwsXG4gICAgcGFzc2VzSW5Sb3VuZDogMCxcbiAgICBiaWRIaXN0b3J5OiBbXSxcbiAgICBzZWxlY3RlZEluY3JlbWVudDogMSxcbiAgICB0dXJuVGltZUxlZnQ6IFRVUk5fVElNRVJfU0VDT05EUyxcbiAgICBtYW5hZ2VyczogW1xuICAgICAgeyBpbmRleDogMCwgbmFtZTogJ1BsYXllciAxJywgbW9uZXk6IElOSVRJQUxfQlVER0VULCBzcXVhZDogW10gfSxcbiAgICAgIHsgaW5kZXg6IDEsIG5hbWU6ICdQbGF5ZXIgMicsIG1vbmV5OiBJTklUSUFMX0JVREdFVCwgc3F1YWQ6IFtdIH0sXG4gICAgXSxcbiAgICBsYXN0U29sZDogbnVsbCxcbiAgICBhdXRvRmlsbFN1bW1hcnk6IG51bGwsXG4gICAgcmVzdWx0czogbnVsbCxcbiAgICBzcXVhZHNEcmF3ZXJPcGVuOiBmYWxzZSxcbiAgICBsYXN0TWF0Y2hJZHM6IG5ldyBTZXQ8c3RyaW5nPigpLFxuICB9O1xufVxuXG5mdW5jdGlvbiBzaHVmZmxlPFQ+KGl0ZW1zOiBUW10pOiBUW10ge1xuICBjb25zdCBhcnIgPSBbLi4uaXRlbXNdO1xuICBmb3IgKGxldCBpID0gYXJyLmxlbmd0aCAtIDE7IGkgPiAwOyBpLS0pIHtcbiAgICBjb25zdCBqID0gTWF0aC5mbG9vcihNYXRoLnJhbmRvbSgpICogKGkgKyAxKSk7XG4gICAgW2FycltpXSwgYXJyW2pdXSA9IFthcnJbal0sIGFycltpXV07XG4gIH1cbiAgcmV0dXJuIGFycjtcbn1cblxuZnVuY3Rpb24gcGlja0Zyb21Qb29sKFxuICBwb29sOiBQbGF5ZXJbXSxcbiAgY291bnQ6IG51bWJlcixcbiAgYXZvaWRJZHM6IFNldDxzdHJpbmc+XG4pOiBQbGF5ZXJbXSB7XG4gIGNvbnN0IGZyZXNoID0gc2h1ZmZsZShwb29sLmZpbHRlcigocCkgPT4gIWF2b2lkSWRzLmhhcyhwLmlkKSkpO1xuICBpZiAoZnJlc2gubGVuZ3RoID49IGNvdW50KSB7XG4gICAgcmV0dXJuIGZyZXNoLnNsaWNlKDAsIGNvdW50KTtcbiAgfVxuICBjb25zdCB1c2VkID0gc2h1ZmZsZShwb29sLmZpbHRlcigocCkgPT4gYXZvaWRJZHMuaGFzKHAuaWQpKSk7XG4gIHJldHVybiBbLi4uZnJlc2gsIC4uLnVzZWRdLnNsaWNlKDAsIGNvdW50KTtcbn1cblxuLyoqXG4gKiBSYW5kb21seSBwaWNrcyAyIEdLLCA0IERFRiwgNCBNSUQsIDIgRldEIHdpdGggemVybyByZXBlYXRzLFxuICogcHJpb3JpdGl6aW5nIHBsYXllcnMgbm90IHVzZWQgaW4gdGhlIHByZXZpb3VzIG1hdGNoLCB0aGVuIHNodWZmbGVzIG9yZGVyLlxuICovXG5leHBvcnQgZnVuY3Rpb24gZHJhd01hdGNoRGVjayhsYXN0TWF0Y2hJZHM6IFNldDxzdHJpbmc+KTogUGxheWVyW10ge1xuICBjb25zdCBna3MgPSBwaWNrRnJvbVBvb2woXG4gICAgUExBWUVSU19EQi5maWx0ZXIoKHApID0+IHAucG9zaXRpb24gPT09ICdHSycpLFxuICAgIDIsXG4gICAgbGFzdE1hdGNoSWRzXG4gICk7XG4gIGNvbnN0IGRlZnMgPSBwaWNrRnJvbVBvb2woXG4gICAgUExBWUVSU19EQi5maWx0ZXIoKHApID0+IHAucG9zaXRpb24gPT09ICdERUYnKSxcbiAgICA0LFxuICAgIGxhc3RNYXRjaElkc1xuICApO1xuICBjb25zdCBtaWRzID0gcGlja0Zyb21Qb29sKFxuICAgIFBMQVlFUlNfREIuZmlsdGVyKChwKSA9PiBwLnBvc2l0aW9uID09PSAnTUlEJyksXG4gICAgNCxcbiAgICBsYXN0TWF0Y2hJZHNcbiAgKTtcbiAgY29uc3QgZndkcyA9IHBpY2tGcm9tUG9vbChcbiAgICBQTEFZRVJTX0RCLmZpbHRlcigocCkgPT4gcC5wb3NpdGlvbiA9PT0gJ0ZXRCcpLFxuICAgIDIsXG4gICAgbGFzdE1hdGNoSWRzXG4gICk7XG4gIHJldHVybiBzaHVmZmxlKFsuLi5na3MsIC4uLmRlZnMsIC4uLm1pZHMsIC4uLmZ3ZHNdKTtcbn1cblxuLyoqXG4gKiBFeGFjdCBNYXggQmlkIEZvcm11bGE6XG4gKiBtYXhCaWQgPSBtb25leUxlZnQgLSAoNiAtIHBsYXllcnNPd25lZCAtIDEpXG4gKiBBbHdheXMgcHJlc2VydmVzIGF0IGxlYXN0ICQxIGZvciBldmVyeSByZW1haW5pbmcgZW1wdHkgc3F1YWQgc2xvdC5cbiAqL1xuZXhwb3J0IGZ1bmN0aW9uIGdldE1heEJpZChtYW5hZ2VyOiBNYW5hZ2VyU3RhdGUpOiBudW1iZXIge1xuICBjb25zdCByZW1haW5pbmdTbG90c0FmdGVyVGhpcyA9IE1hdGgubWF4KDAsIFNRVUFEX1NJWkUgLSBtYW5hZ2VyLnNxdWFkLmxlbmd0aCAtIDEpO1xuICBpZiAobWFuYWdlci5zcXVhZC5sZW5ndGggPj0gU1FVQURfU0laRSkgcmV0dXJuIDA7XG4gIHJldHVybiBNYXRoLm1heCgwLCBtYW5hZ2VyLm1vbmV5IC0gcmVtYWluaW5nU2xvdHNBZnRlclRoaXMpO1xufVxuXG5leHBvcnQgZnVuY3Rpb24gZ2V0TWluTmV4dEJpZChzdGF0ZTogTWF0Y2hTdGF0ZSk6IG51bWJlciB7XG4gIHJldHVybiBzdGF0ZS5jdXJyZW50QmlkID09PSAwID8gMSA6IHN0YXRlLmN1cnJlbnRCaWQgKyAxO1xufVxuXG5leHBvcnQgZnVuY3Rpb24gZ2V0Q3VycmVudFBsYXllcihzdGF0ZTogTWF0Y2hTdGF0ZSk6IFBsYXllciB8IG51bGwge1xuICByZXR1cm4gc3RhdGUuZGVja1tzdGF0ZS5yb3VuZEluZGV4XSA/PyBudWxsO1xufVxuXG5leHBvcnQgZnVuY3Rpb24gZ2V0TWlzc2luZ1Bvc2l0aW9ucyhzcXVhZDogRHJhZnRlZFBsYXllcltdKTogUG9zaXRpb25bXSB7XG4gIGNvbnN0IHByZXNlbnQgPSBuZXcgU2V0KHNxdWFkLm1hcCgoZCkgPT4gZC5wbGF5ZXIucG9zaXRpb24pKTtcbiAgcmV0dXJuIEFMTF9QT1NJVElPTlMuZmlsdGVyKChwb3MpID0+ICFwcmVzZW50Lmhhcyhwb3MpKTtcbn1cblxuZXhwb3J0IGZ1bmN0aW9uIGdldEdrQ291bnQoc3F1YWQ6IERyYWZ0ZWRQbGF5ZXJbXSk6IG51bWJlciB7XG4gIHJldHVybiBzcXVhZC5maWx0ZXIoKGQpID0+IGQucGxheWVyLnBvc2l0aW9uID09PSAnR0snKS5sZW5ndGg7XG59XG5cbmV4cG9ydCBmdW5jdGlvbiBzdGFydE5ld01hdGNoKFxuICBzdGF0ZTogTWF0Y2hTdGF0ZSxcbiAgc2V0dGluZ3NQYXRjaD86IFBhcnRpYWw8TWF0Y2hTZXR0aW5ncz5cbik6IHZvaWQge1xuICBpZiAoc2V0dGluZ3NQYXRjaCkge1xuICAgIHN0YXRlLnNldHRpbmdzID0geyAuLi5zdGF0ZS5zZXR0aW5ncywgLi4uc2V0dGluZ3NQYXRjaCB9O1xuICB9XG4gIGNvbnN0IHAxID0gc3RhdGUuc2V0dGluZ3MucDFOYW1lLnRyaW0oKSB8fCAnUGxheWVyIDEnO1xuICBjb25zdCBwMiA9IHN0YXRlLnNldHRpbmdzLnAyTmFtZS50cmltKCkgfHwgJ1BsYXllciAyJztcbiAgc3RhdGUuc2V0dGluZ3MucDFOYW1lID0gcDE7XG4gIHN0YXRlLnNldHRpbmdzLnAyTmFtZSA9IHAyO1xuXG4gIGNvbnN0IGRlY2sgPSBkcmF3TWF0Y2hEZWNrKHN0YXRlLmxhc3RNYXRjaElkcyk7XG4gIHN0YXRlLmxhc3RNYXRjaElkcyA9IG5ldyBTZXQoZGVjay5tYXAoKHApID0+IHAuaWQpKTtcbiAgc3RhdGUuZGVjayA9IGRlY2s7XG4gIHN0YXRlLnJvdW5kSW5kZXggPSAwO1xuICBzdGF0ZS5vcGVuZXJJbmRleCA9IDA7XG4gIHN0YXRlLmFjdGl2ZVBsYXllciA9IDA7XG4gIHN0YXRlLmN1cnJlbnRCaWQgPSAwO1xuICBzdGF0ZS5jdXJyZW50TGVhZGVyID0gbnVsbDtcbiAgc3RhdGUucGFzc2VzSW5Sb3VuZCA9IDA7XG4gIHN0YXRlLmJpZEhpc3RvcnkgPSBbXTtcbiAgc3RhdGUuc2VsZWN0ZWRJbmNyZW1lbnQgPSAxO1xuICBzdGF0ZS50dXJuVGltZUxlZnQgPSBUVVJOX1RJTUVSX1NFQ09ORFM7XG4gIHN0YXRlLm1hbmFnZXJzID0gW1xuICAgIHsgaW5kZXg6IDAsIG5hbWU6IHAxLCBtb25leTogSU5JVElBTF9CVURHRVQsIHNxdWFkOiBbXSB9LFxuICAgIHsgaW5kZXg6IDEsIG5hbWU6IHAyLCBtb25leTogSU5JVElBTF9CVURHRVQsIHNxdWFkOiBbXSB9LFxuICBdO1xuICBzdGF0ZS5sYXN0U29sZCA9IG51bGw7XG4gIHN0YXRlLmF1dG9GaWxsU3VtbWFyeSA9IG51bGw7XG4gIHN0YXRlLnJlc3VsdHMgPSBudWxsO1xuICBzdGF0ZS5zcXVhZHNEcmF3ZXJPcGVuID0gZmFsc2U7XG4gIHN0YXRlLnBoYXNlID0gJ2JpZGRpbmcnO1xufVxuXG5leHBvcnQgZnVuY3Rpb24gZ2V0U3RhZ2VkQmlkQW1vdW50KHN0YXRlOiBNYXRjaFN0YXRlKTogbnVtYmVyIHtcbiAgY29uc3QgYWN0aXZlID0gc3RhdGUubWFuYWdlcnNbc3RhdGUuYWN0aXZlUGxheWVyXTtcbiAgY29uc3QgbWF4QmlkID0gZ2V0TWF4QmlkKGFjdGl2ZSk7XG4gIGNvbnN0IHJhdyA9IHN0YXRlLmN1cnJlbnRCaWQgKyBzdGF0ZS5zZWxlY3RlZEluY3JlbWVudDtcbiAgcmV0dXJuIE1hdGgubWluKHJhdywgbWF4QmlkKTtcbn1cblxuZXhwb3J0IGZ1bmN0aW9uIGNhblBsYWNlQmlkKHN0YXRlOiBNYXRjaFN0YXRlLCBhbW91bnQ/OiBudW1iZXIpOiBib29sZWFuIHtcbiAgaWYgKHN0YXRlLnBoYXNlICE9PSAnYmlkZGluZycpIHJldHVybiBmYWxzZTtcbiAgY29uc3QgYWN0aXZlID0gc3RhdGUubWFuYWdlcnNbc3RhdGUuYWN0aXZlUGxheWVyXTtcbiAgY29uc3QgbWF4QmlkID0gZ2V0TWF4QmlkKGFjdGl2ZSk7XG4gIGNvbnN0IG1pbkJpZCA9IGdldE1pbk5leHRCaWQoc3RhdGUpO1xuICBjb25zdCB0YXJnZXQgPSBhbW91bnQgPz8gZ2V0U3RhZ2VkQmlkQW1vdW50KHN0YXRlKTtcbiAgcmV0dXJuIHRhcmdldCA+PSBtaW5CaWQgJiYgdGFyZ2V0IDw9IG1heEJpZDtcbn1cblxuZXhwb3J0IGZ1bmN0aW9uIHBsYWNlQmlkKHN0YXRlOiBNYXRjaFN0YXRlLCBleHBsaWNpdEFtb3VudD86IG51bWJlcik6IGJvb2xlYW4ge1xuICBpZiAoc3RhdGUucGhhc2UgIT09ICdiaWRkaW5nJykgcmV0dXJuIGZhbHNlO1xuICBjb25zdCBhY3RpdmUgPSBzdGF0ZS5tYW5hZ2Vyc1tzdGF0ZS5hY3RpdmVQbGF5ZXJdO1xuICBjb25zdCBtYXhCaWQgPSBnZXRNYXhCaWQoYWN0aXZlKTtcbiAgY29uc3QgbWluQmlkID0gZ2V0TWluTmV4dEJpZChzdGF0ZSk7XG4gIGNvbnN0IHRhcmdldCA9IGV4cGxpY2l0QW1vdW50ID8/IGdldFN0YWdlZEJpZEFtb3VudChzdGF0ZSk7XG4gIGlmICh0YXJnZXQgPCBtaW5CaWQgfHwgdGFyZ2V0ID4gbWF4QmlkKSByZXR1cm4gZmFsc2U7XG5cbiAgc3RhdGUuY3VycmVudEJpZCA9IHRhcmdldDtcbiAgc3RhdGUuY3VycmVudExlYWRlciA9IHN0YXRlLmFjdGl2ZVBsYXllcjtcbiAgc3RhdGUucGFzc2VzSW5Sb3VuZCA9IDA7XG4gIHN0YXRlLmJpZEhpc3RvcnkucHVzaCh7IHBsYXllckluZGV4OiBzdGF0ZS5hY3RpdmVQbGF5ZXIsIGFtb3VudDogdGFyZ2V0IH0pO1xuXG4gIC8vIFN3aXRjaCB0dXJuIHRvIG9wcG9uZW50XG4gIHN0YXRlLmFjdGl2ZVBsYXllciA9IHN0YXRlLmFjdGl2ZVBsYXllciA9PT0gMCA/IDEgOiAwO1xuICBzdGF0ZS5zZWxlY3RlZEluY3JlbWVudCA9IDE7XG4gIHN0YXRlLnR1cm5UaW1lTGVmdCA9IFRVUk5fVElNRVJfU0VDT05EUztcbiAgcmV0dXJuIHRydWU7XG59XG5cbmV4cG9ydCBmdW5jdGlvbiBwYXNzVHVybihzdGF0ZTogTWF0Y2hTdGF0ZSk6ICdzb2xkJyB8ICdwYXNzZWQnIHwgJ25vb3AnIHtcbiAgaWYgKHN0YXRlLnBoYXNlICE9PSAnYmlkZGluZycpIHJldHVybiAnbm9vcCc7XG4gIGNvbnN0IHBsYXllciA9IGdldEN1cnJlbnRQbGF5ZXIoc3RhdGUpO1xuICBpZiAoIXBsYXllcikgcmV0dXJuICdub29wJztcblxuICAvLyBQYXNzIGFmdGVyIGFuIGFjdGl2ZSBiaWQgaW1tZWRpYXRlbHkgc2VsbHMgdG8gY3VycmVudCBsZWFkZXJcbiAgaWYgKHN0YXRlLmN1cnJlbnRMZWFkZXIgIT09IG51bGwgJiYgc3RhdGUuY3VycmVudEJpZCA+IDApIHtcbiAgICBzZWxsQ3VycmVudFBsYXllcihzdGF0ZSwgc3RhdGUuY3VycmVudExlYWRlciwgc3RhdGUuY3VycmVudEJpZCwgZmFsc2UpO1xuICAgIHJldHVybiAnc29sZCc7XG4gIH1cblxuICAvLyBObyBiaWRzIHBsYWNlZCB5ZXRcbiAgc3RhdGUucGFzc2VzSW5Sb3VuZCArPSAxO1xuICBpZiAoc3RhdGUucGFzc2VzSW5Sb3VuZCA+PSAyKSB7XG4gICAgLy8gQm90aCBwYXNzZWQgd2l0aCBubyBiaWQgLT4gcm91bmQgb3BlbmVyIGF1dG9tYXRpY2FsbHkgZ2V0cyBwbGF5ZXIgZm9yICQxXG4gICAgc2VsbEN1cnJlbnRQbGF5ZXIoc3RhdGUsIHN0YXRlLm9wZW5lckluZGV4LCAxLCB0cnVlKTtcbiAgICByZXR1cm4gJ3NvbGQnO1xuICB9XG5cbiAgLy8gRmlyc3QgcGFzcyB3aXRoIG5vIGJpZCAtPiB0dXJuIHBhc3NlcyB0byB0aGUgb3RoZXIgcGxheWVyXG4gIHN0YXRlLmFjdGl2ZVBsYXllciA9IHN0YXRlLmFjdGl2ZVBsYXllciA9PT0gMCA/IDEgOiAwO1xuICBzdGF0ZS5zZWxlY3RlZEluY3JlbWVudCA9IDE7XG4gIHN0YXRlLnR1cm5UaW1lTGVmdCA9IFRVUk5fVElNRVJfU0VDT05EUztcbiAgcmV0dXJuICdwYXNzZWQnO1xufVxuXG5mdW5jdGlvbiBzZWxsQ3VycmVudFBsYXllcihcbiAgc3RhdGU6IE1hdGNoU3RhdGUsXG4gIHdpbm5lckluZGV4OiAwIHwgMSxcbiAgcHJpY2U6IG51bWJlcixcbiAgd2FzVW5jb250ZXN0ZWQ6IGJvb2xlYW5cbik6IHZvaWQge1xuICBjb25zdCBwbGF5ZXIgPSBnZXRDdXJyZW50UGxheWVyKHN0YXRlKTtcbiAgaWYgKCFwbGF5ZXIpIHJldHVybjtcblxuICBjb25zdCB3aW5uZXIgPSBzdGF0ZS5tYW5hZ2Vyc1t3aW5uZXJJbmRleF07XG4gIHdpbm5lci5tb25leSA9IE1hdGgubWF4KDAsIHdpbm5lci5tb25leSAtIHByaWNlKTtcbiAgd2lubmVyLnNxdWFkLnB1c2goe1xuICAgIHBsYXllcixcbiAgICBwcmljZVBhaWQ6IHByaWNlLFxuICAgIHJvdW5kOiBzdGF0ZS5yb3VuZEluZGV4ICsgMSxcbiAgICBhdXRvQXNzaWduZWQ6IGZhbHNlLFxuICB9KTtcblxuICBzdGF0ZS5sYXN0U29sZCA9IHtcbiAgICBwbGF5ZXIsXG4gICAgd2lubmVySW5kZXgsXG4gICAgcHJpY2UsXG4gICAgd2FzVW5jb250ZXN0ZWQsXG4gIH07XG4gIHN0YXRlLnBoYXNlID0gJ3NvbGQnO1xufVxuXG5leHBvcnQgZnVuY3Rpb24gYWR2YW5jZUFmdGVyU29sZChzdGF0ZTogTWF0Y2hTdGF0ZSk6IHZvaWQge1xuICBpZiAoc3RhdGUucGhhc2UgIT09ICdzb2xkJykgcmV0dXJuO1xuXG4gIGNvbnN0IHAwRnVsbCA9IHN0YXRlLm1hbmFnZXJzWzBdLnNxdWFkLmxlbmd0aCA+PSBTUVVBRF9TSVpFO1xuICBjb25zdCBwMUZ1bGwgPSBzdGF0ZS5tYW5hZ2Vyc1sxXS5zcXVhZC5sZW5ndGggPj0gU1FVQURfU0laRTtcblxuICBpZiAocDBGdWxsICYmIHAxRnVsbCkge1xuICAgIHN0YXRlLnJlc3VsdHMgPSBjb21wdXRlTWF0Y2hSZXN1bHRzKHN0YXRlLm1hbmFnZXJzKTtcbiAgICBzdGF0ZS5waGFzZSA9ICdyZXN1bHQnO1xuICAgIHJldHVybjtcbiAgfVxuXG4gIC8vIEF1dG8tRmlsbCBSdWxlOiBhcyBzb29uIGFzIG9uZSBwbGF5ZXIgb3ducyA2IHBsYXllcnMsIGF1dG8tYXNzaWduIHJlbWFpbmluZyB0byB0aGUgb3RoZXIgZm9yICQxIGVhY2hcbiAgaWYgKHAwRnVsbCB8fCBwMUZ1bGwpIHtcbiAgICBjb25zdCByZWNpcGllbnRJbmRleDogMCB8IDEgPSBwMEZ1bGwgPyAxIDogMDtcbiAgICBjb25zdCByZWNpcGllbnQgPSBzdGF0ZS5tYW5hZ2Vyc1tyZWNpcGllbnRJbmRleF07XG4gICAgY29uc3QgcmVtYWluaW5nID0gc3RhdGUuZGVjay5zbGljZShzdGF0ZS5yb3VuZEluZGV4ICsgMSk7XG4gICAgbGV0IHIgPSBzdGF0ZS5yb3VuZEluZGV4ICsgMjtcbiAgICBmb3IgKGNvbnN0IHBsIG9mIHJlbWFpbmluZykge1xuICAgICAgcmVjaXBpZW50Lm1vbmV5ID0gTWF0aC5tYXgoMCwgcmVjaXBpZW50Lm1vbmV5IC0gMSk7XG4gICAgICByZWNpcGllbnQuc3F1YWQucHVzaCh7XG4gICAgICAgIHBsYXllcjogcGwsXG4gICAgICAgIHByaWNlUGFpZDogMSxcbiAgICAgICAgcm91bmQ6IHIrKyxcbiAgICAgICAgYXV0b0Fzc2lnbmVkOiB0cnVlLFxuICAgICAgfSk7XG4gICAgfVxuICAgIHN0YXRlLnJvdW5kSW5kZXggPSBUT1RBTF9ST1VORFMgLSAxO1xuICAgIHN0YXRlLmF1dG9GaWxsU3VtbWFyeSA9IHtcbiAgICAgIHJlY2lwaWVudEluZGV4LFxuICAgICAgcGxheWVyczogcmVtYWluaW5nLFxuICAgICAgdG90YWxDb3N0OiByZW1haW5pbmcubGVuZ3RoLFxuICAgIH07XG4gICAgc3RhdGUucGhhc2UgPSAnYXV0b2ZpbGwnO1xuICAgIHJldHVybjtcbiAgfVxuXG4gIC8vIE5vcm1hbCBuZXh0IHJvdW5kXG4gIHN0YXRlLnJvdW5kSW5kZXggKz0gMTtcbiAgc3RhdGUub3BlbmVySW5kZXggPSBzdGF0ZS5yb3VuZEluZGV4ICUgMiA9PT0gMCA/IDAgOiAxO1xuICBzdGF0ZS5hY3RpdmVQbGF5ZXIgPSBzdGF0ZS5vcGVuZXJJbmRleDtcbiAgc3RhdGUuY3VycmVudEJpZCA9IDA7XG4gIHN0YXRlLmN1cnJlbnRMZWFkZXIgPSBudWxsO1xuICBzdGF0ZS5wYXNzZXNJblJvdW5kID0gMDtcbiAgc3RhdGUuYmlkSGlzdG9yeSA9IFtdO1xuICBzdGF0ZS5zZWxlY3RlZEluY3JlbWVudCA9IDE7XG4gIHN0YXRlLnR1cm5UaW1lTGVmdCA9IFRVUk5fVElNRVJfU0VDT05EUztcbiAgc3RhdGUubGFzdFNvbGQgPSBudWxsO1xuICBzdGF0ZS5waGFzZSA9ICdiaWRkaW5nJztcbn1cblxuZXhwb3J0IGZ1bmN0aW9uIHByb2NlZWRGcm9tQXV0b0ZpbGwoc3RhdGU6IE1hdGNoU3RhdGUpOiB2b2lkIHtcbiAgaWYgKHN0YXRlLnBoYXNlICE9PSAnYXV0b2ZpbGwnKSByZXR1cm47XG4gIHN0YXRlLnJlc3VsdHMgPSBjb21wdXRlTWF0Y2hSZXN1bHRzKHN0YXRlLm1hbmFnZXJzKTtcbiAgc3RhdGUucGhhc2UgPSAncmVzdWx0Jztcbn1cblxuZXhwb3J0IGZ1bmN0aW9uIGNvbXB1dGVUZWFtQnJlYWtkb3duKG1hbmFnZXI6IE1hbmFnZXJTdGF0ZSk6IFNjb3JlQnJlYWtkb3duIHtcbiAgY29uc3QgcmF0aW5ncyA9IG1hbmFnZXIuc3F1YWQubWFwKChkKSA9PiBkLnBsYXllci5yYXRpbmcpO1xuICBjb25zdCBhdmVyYWdlUmF0aW5nID1cbiAgICByYXRpbmdzLmxlbmd0aCA+IDBcbiAgICAgID8gcmF0aW5ncy5yZWR1Y2UoKHN1bSwgcikgPT4gc3VtICsgciwgMCkgLyByYXRpbmdzLmxlbmd0aFxuICAgICAgOiAwO1xuICBjb25zdCBtaXNzaW5nUG9zaXRpb25zID0gZ2V0TWlzc2luZ1Bvc2l0aW9ucyhtYW5hZ2VyLnNxdWFkKTtcbiAgY29uc3QgbWlzc2luZ1BlbmFsdHkgPSA0ICogbWlzc2luZ1Bvc2l0aW9ucy5sZW5ndGg7XG4gIGNvbnN0IGdrQ291bnQgPSBnZXRHa0NvdW50KG1hbmFnZXIuc3F1YWQpO1xuICBjb25zdCBleHRyYUdrQ291bnQgPSBNYXRoLm1heCgwLCBna0NvdW50IC0gMSk7XG4gIGNvbnN0IGV4dHJhR2tQZW5hbHR5ID0gMyAqIGV4dHJhR2tDb3VudDtcbiAgY29uc3QgZmluYWxTY29yZSA9IGF2ZXJhZ2VSYXRpbmcgLSBtaXNzaW5nUGVuYWx0eSAtIGV4dHJhR2tQZW5hbHR5O1xuXG4gIHJldHVybiB7XG4gICAgbWFuYWdlckluZGV4OiBtYW5hZ2VyLmluZGV4LFxuICAgIGF2ZXJhZ2VSYXRpbmcsXG4gICAgbWlzc2luZ1Bvc2l0aW9ucyxcbiAgICBtaXNzaW5nUGVuYWx0eSxcbiAgICBna0NvdW50LFxuICAgIGV4dHJhR2tDb3VudCxcbiAgICBleHRyYUdrUGVuYWx0eSxcbiAgICBmaW5hbFNjb3JlLFxuICAgIG1vbmV5TGVmdDogbWFuYWdlci5tb25leSxcbiAgfTtcbn1cblxuZXhwb3J0IGZ1bmN0aW9uIGNvbXB1dGVNYXRjaFJlc3VsdHMoXG4gIG1hbmFnZXJzOiBbTWFuYWdlclN0YXRlLCBNYW5hZ2VyU3RhdGVdXG4pOiBNYXRjaFJlc3VsdHMge1xuICBjb25zdCBiMCA9IGNvbXB1dGVUZWFtQnJlYWtkb3duKG1hbmFnZXJzWzBdKTtcbiAgY29uc3QgYjEgPSBjb21wdXRlVGVhbUJyZWFrZG93bihtYW5hZ2Vyc1sxXSk7XG5cbiAgbGV0IHdpbm5lckluZGV4OiAwIHwgMSB8IG51bGwgPSBudWxsO1xuICBsZXQgd29uQnlUaWVCcmVha2VyID0gZmFsc2U7XG5cbiAgY29uc3QgZGlmZiA9IE1hdGgucm91bmQoKGIwLmZpbmFsU2NvcmUgLSBiMS5maW5hbFNjb3JlKSAqIDEwMDAwKTtcbiAgaWYgKGRpZmYgPiAwKSB7XG4gICAgd2lubmVySW5kZXggPSAwO1xuICB9IGVsc2UgaWYgKGRpZmYgPCAwKSB7XG4gICAgd2lubmVySW5kZXggPSAxO1xuICB9IGVsc2UgaWYgKGIwLm1vbmV5TGVmdCA+IGIxLm1vbmV5TGVmdCkge1xuICAgIHdpbm5lckluZGV4ID0gMDtcbiAgICB3b25CeVRpZUJyZWFrZXIgPSB0cnVlO1xuICB9IGVsc2UgaWYgKGIxLm1vbmV5TGVmdCA+IGIwLm1vbmV5TGVmdCkge1xuICAgIHdpbm5lckluZGV4ID0gMTtcbiAgICB3b25CeVRpZUJyZWFrZXIgPSB0cnVlO1xuICB9IGVsc2Uge1xuICAgIHdpbm5lckluZGV4ID0gbnVsbDtcbiAgfVxuXG4gIC8vIE1hdGNoIGF3YXJkc1xuICBjb25zdCBhbGxTaWduaW5nczogQXJyYXk8eyBkcmFmdGVkOiBEcmFmdGVkUGxheWVyOyBtYW5hZ2VySW5kZXg6IDAgfCAxIH0+ID0gW1xuICAgIC4uLm1hbmFnZXJzWzBdLnNxdWFkLm1hcCgoZCkgPT4gKHsgZHJhZnRlZDogZCwgbWFuYWdlckluZGV4OiAwIGFzIGNvbnN0IH0pKSxcbiAgICAuLi5tYW5hZ2Vyc1sxXS5zcXVhZC5tYXAoKGQpID0+ICh7IGRyYWZ0ZWQ6IGQsIG1hbmFnZXJJbmRleDogMSBhcyBjb25zdCB9KSksXG4gIF07XG5cbiAgLy8gQmVzdCBWYWx1ZSBTaWduaW5nOiBoaWdoZXN0IHJhdGluZyBwZXIgJDEgc3BlbnRcbiAgbGV0IGJlc3RWYWx1ZSA9IGFsbFNpZ25pbmdzWzBdO1xuICBmb3IgKGNvbnN0IGl0ZW0gb2YgYWxsU2lnbmluZ3MpIHtcbiAgICBjb25zdCB2YWwgPSBpdGVtLmRyYWZ0ZWQucGxheWVyLnJhdGluZyAvIE1hdGgubWF4KDEsIGl0ZW0uZHJhZnRlZC5wcmljZVBhaWQpO1xuICAgIGNvbnN0IGJlc3RWYWwgPVxuICAgICAgYmVzdFZhbHVlLmRyYWZ0ZWQucGxheWVyLnJhdGluZyAvIE1hdGgubWF4KDEsIGJlc3RWYWx1ZS5kcmFmdGVkLnByaWNlUGFpZCk7XG4gICAgaWYgKFxuICAgICAgdmFsID4gYmVzdFZhbCB8fFxuICAgICAgKHZhbCA9PT0gYmVzdFZhbCAmJiBpdGVtLmRyYWZ0ZWQucGxheWVyLnJhdGluZyA+IGJlc3RWYWx1ZS5kcmFmdGVkLnBsYXllci5yYXRpbmcpXG4gICAgKSB7XG4gICAgICBiZXN0VmFsdWUgPSBpdGVtO1xuICAgIH1cbiAgfVxuXG4gIC8vIEJpZ2dlc3QgQmlkOiBoaWdoZXN0IHByaWNlIHBhaWRcbiAgbGV0IGJpZ2dlc3RCaWQgPSBhbGxTaWduaW5nc1swXTtcbiAgZm9yIChjb25zdCBpdGVtIG9mIGFsbFNpZ25pbmdzKSB7XG4gICAgaWYgKFxuICAgICAgaXRlbS5kcmFmdGVkLnByaWNlUGFpZCA+IGJpZ2dlc3RCaWQuZHJhZnRlZC5wcmljZVBhaWQgfHxcbiAgICAgIChpdGVtLmRyYWZ0ZWQucHJpY2VQYWlkID09PSBiaWdnZXN0QmlkLmRyYWZ0ZWQucHJpY2VQYWlkICYmXG4gICAgICAgIGl0ZW0uZHJhZnRlZC5wbGF5ZXIucmF0aW5nID4gYmlnZ2VzdEJpZC5kcmFmdGVkLnBsYXllci5yYXRpbmcpXG4gICAgKSB7XG4gICAgICBiaWdnZXN0QmlkID0gaXRlbTtcbiAgICB9XG4gIH1cblxuICAvLyBTbWFydGVzdCBTYXZlcjogbW9zdCB1bnNwZW50IGNhc2hcbiAgbGV0IHNhdmVySWR4OiAwIHwgMSB8IG51bGwgPSBudWxsO1xuICBsZXQgc2F2ZXJTdWJ0aXRsZSA9ICdUaWVkJztcbiAgbGV0IHNhdmVyRGV0YWlsID0gYCQke21hbmFnZXJzWzBdLm1vbmV5fSBsZWZ0IGVhY2hgO1xuICBpZiAobWFuYWdlcnNbMF0ubW9uZXkgPiBtYW5hZ2Vyc1sxXS5tb25leSkge1xuICAgIHNhdmVySWR4ID0gMDtcbiAgICBzYXZlclN1YnRpdGxlID0gbWFuYWdlcnNbMF0ubmFtZTtcbiAgICBzYXZlckRldGFpbCA9IGAkJHttYW5hZ2Vyc1swXS5tb25leX0gdW5zcGVudGA7XG4gIH0gZWxzZSBpZiAobWFuYWdlcnNbMV0ubW9uZXkgPiBtYW5hZ2Vyc1swXS5tb25leSkge1xuICAgIHNhdmVySWR4ID0gMTtcbiAgICBzYXZlclN1YnRpdGxlID0gbWFuYWdlcnNbMV0ubmFtZTtcbiAgICBzYXZlckRldGFpbCA9IGAkJHttYW5hZ2Vyc1sxXS5tb25leX0gdW5zcGVudGA7XG4gIH1cblxuICBjb25zdCBhd2FyZHM6IE1hdGNoQXdhcmRbXSA9IFtcbiAgICB7XG4gICAgICB0aXRsZTogJ0Jlc3QgVmFsdWUgU2lnbmluZycsXG4gICAgICBzdWJ0aXRsZTogYmVzdFZhbHVlLmRyYWZ0ZWQucGxheWVyLm5hbWUsXG4gICAgICBkZXRhaWw6IGAke2Jlc3RWYWx1ZS5kcmFmdGVkLnBsYXllci5yYXRpbmd9IE9WUiBmb3IgJCR7YmVzdFZhbHVlLmRyYWZ0ZWQucHJpY2VQYWlkfSAoJHttYW5hZ2Vyc1tiZXN0VmFsdWUubWFuYWdlckluZGV4XS5uYW1lfSlgLFxuICAgICAgbWFuYWdlckluZGV4OiBiZXN0VmFsdWUubWFuYWdlckluZGV4LFxuICAgIH0sXG4gICAge1xuICAgICAgdGl0bGU6ICdCaWdnZXN0IEJpZCcsXG4gICAgICBzdWJ0aXRsZTogYmlnZ2VzdEJpZC5kcmFmdGVkLnBsYXllci5uYW1lLFxuICAgICAgZGV0YWlsOiBgJCR7YmlnZ2VzdEJpZC5kcmFmdGVkLnByaWNlUGFpZH0gYnkgJHttYW5hZ2Vyc1tiaWdnZXN0QmlkLm1hbmFnZXJJbmRleF0ubmFtZX1gLFxuICAgICAgbWFuYWdlckluZGV4OiBiaWdnZXN0QmlkLm1hbmFnZXJJbmRleCxcbiAgICB9LFxuICAgIHtcbiAgICAgIHRpdGxlOiAnU21hcnRlc3QgU2F2ZXInLFxuICAgICAgc3VidGl0bGU6IHNhdmVyU3VidGl0bGUsXG4gICAgICBkZXRhaWw6IHNhdmVyRGV0YWlsLFxuICAgICAgbWFuYWdlckluZGV4OiBzYXZlcklkeCxcbiAgICB9LFxuICBdO1xuXG4gIHJldHVybiB7XG4gICAgYnJlYWtkb3duczogW2IwLCBiMV0sXG4gICAgd2lubmVySW5kZXgsXG4gICAgd29uQnlUaWVCcmVha2VyLFxuICAgIGF3YXJkcyxcbiAgfTtcbn1cbiIsICJpbXBvcnQgdHlwZSB7IFBhbGV0dGVLZXksIFBsYXllciB9IGZyb20gJy4vdHlwZXMnO1xuXG5leHBvcnQgY29uc3QgUEFMRVRURVM6IFJlY29yZDxcbiAgUGFsZXR0ZUtleSxcbiAge1xuICAgIG5hbWU6IHN0cmluZztcbiAgICByaW06IHN0cmluZztcbiAgICBhY2NlbnQ6IHN0cmluZztcbiAgICBqZXJzZXlQcmltYXJ5OiBzdHJpbmc7XG4gICAgamVyc2V5U2Vjb25kYXJ5OiBzdHJpbmc7XG4gICAgbnVtZXJhbENvbG9yOiBzdHJpbmc7XG4gIH1cbj4gPSB7XG4gIGlyaXM6IHtcbiAgICBuYW1lOiAnSXJpcycsXG4gICAgcmltOiAnI0VGRTNGQycsXG4gICAgYWNjZW50OiAnIzQ2NkZFQycsXG4gICAgamVyc2V5UHJpbWFyeTogJyMyNDNDOEEnLFxuICAgIGplcnNleVNlY29uZGFyeTogJyM5OEIyRkYnLFxuICAgIG51bWVyYWxDb2xvcjogJ3JnYmEoMjQ0LCAyMzcsIDI1MSwgMC4xNiknLFxuICB9LFxuICBsYWdvb246IHtcbiAgICBuYW1lOiAnTGFnb29uJyxcbiAgICByaW06ICcjRjNEQ0M2JyxcbiAgICBhY2NlbnQ6ICcjNUJDM0NCJyxcbiAgICBqZXJzZXlQcmltYXJ5OiAnIzFBNUQ2NicsXG4gICAgamVyc2V5U2Vjb25kYXJ5OiAnI0EzRDE5MicsXG4gICAgbnVtZXJhbENvbG9yOiAncmdiYSgyNDMsIDIyMCwgMTk4LCAwLjE2KScsXG4gIH0sXG4gIGVtYmVyOiB7XG4gICAgbmFtZTogJ0VtYmVyJyxcbiAgICByaW06ICcjRkZCMTgwJyxcbiAgICBhY2NlbnQ6ICcjRUFBQjhBJyxcbiAgICBqZXJzZXlQcmltYXJ5OiAnIzZGMUExMScsXG4gICAgamVyc2V5U2Vjb25kYXJ5OiAnI0ZGQjE4MCcsXG4gICAgbnVtZXJhbENvbG9yOiAncmdiYSgyNTUsIDE3NywgMTI4LCAwLjE2KScsXG4gIH0sXG4gIG1vc3M6IHtcbiAgICBuYW1lOiAnTW9zcycsXG4gICAgcmltOiAnI0UwRUNDQScsXG4gICAgYWNjZW50OiAnIzk2Q0E2MycsXG4gICAgamVyc2V5UHJpbWFyeTogJyMxMjNEMDgnLFxuICAgIGplcnNleVNlY29uZGFyeTogJyM5NkNBNjMnLFxuICAgIG51bWVyYWxDb2xvcjogJ3JnYmEoMjI0LCAyMzYsIDIwMiwgMC4xNiknLFxuICB9LFxufTtcblxuY29uc3QgUEFMRVRURV9PUkRFUjogUGFsZXR0ZUtleVtdID0gWydpcmlzJywgJ2xhZ29vbicsICdlbWJlcicsICdtb3NzJ107XG5cbmV4cG9ydCBmdW5jdGlvbiBnZXRQYWxldHRlRm9yUm91bmQocm91bmRJbmRleDogbnVtYmVyKTogUGFsZXR0ZUtleSB7XG4gIHJldHVybiBQQUxFVFRFX09SREVSW3JvdW5kSW5kZXggJSBQQUxFVFRFX09SREVSLmxlbmd0aF07XG59XG5cbmZ1bmN0aW9uIGhhc2hJZChpZDogc3RyaW5nKTogbnVtYmVyIHtcbiAgbGV0IGggPSAyMTY2MTM2MjYxO1xuICBmb3IgKGxldCBpID0gMDsgaSA8IGlkLmxlbmd0aDsgaSsrKSB7XG4gICAgaCBePSBpZC5jaGFyQ29kZUF0KGkpO1xuICAgIGggPSBNYXRoLmltdWwoaCwgMTY3Nzc2MTkpO1xuICB9XG4gIHJldHVybiBNYXRoLmFicyhoKTtcbn1cblxuZXhwb3J0IGZ1bmN0aW9uIGdldFBsYXllckluaXRpYWxzKG5hbWU6IHN0cmluZyk6IHN0cmluZyB7XG4gIGNvbnN0IHBhcnRzID0gbmFtZS50cmltKCkuc3BsaXQoL1xccysvKTtcbiAgaWYgKHBhcnRzLmxlbmd0aCA9PT0gMSkgcmV0dXJuIHBhcnRzWzBdLnNsaWNlKDAsIDIpLnRvVXBwZXJDYXNlKCk7XG4gIHJldHVybiAocGFydHNbMF1bMF0gKyBwYXJ0c1twYXJ0cy5sZW5ndGggLSAxXVswXSkudG9VcHBlckNhc2UoKTtcbn1cblxuZXhwb3J0IGZ1bmN0aW9uIGdldEplcnNleU51bWJlcihwbGF5ZXI6IFBsYXllcik6IG51bWJlciB7XG4gIGNvbnN0IGggPSBoYXNoSWQocGxheWVyLmlkKTtcbiAgaWYgKHBsYXllci5wb3NpdGlvbiA9PT0gJ0dLJykgcmV0dXJuIFsxLCAxMiwgMTMsIDIzLCAzMF1baCAlIDVdO1xuICBpZiAocGxheWVyLnBvc2l0aW9uID09PSAnREVGJykgcmV0dXJuIFsyLCAzLCA0LCA1LCA2LCAxNSwgMjIsIDI0XVtoICUgOF07XG4gIGlmIChwbGF5ZXIucG9zaXRpb24gPT09ICdNSUQnKSByZXR1cm4gWzYsIDcsIDgsIDEwLCAxNCwgMTYsIDE4LCAyMV1baCAlIDhdO1xuICByZXR1cm4gWzcsIDksIDEwLCAxMSwgMTcsIDE5LCAyMCwgMjddW2ggJSA4XTtcbn1cblxuLyoqXG4gKiBHZW5lcmF0ZXMgYSBjcmlzcCwgc3R5bGl6ZWQsIG9yaWdpbmFsIFNWRyBwbGF5ZXIgY3V0LW91dCBzaWxob3VldHRlIHdpdGhcbiAqIHJpbSBsaWdodCBtYXRjaGluZyB0aGUgY2FyZCdzIGx1bWlub3VzIGZpZWxkLCBqZXJzZXktY29sb3IgYWNjZW50cywgYW5kIGJvbGQgaW5pdGlhbHMuXG4gKi9cbmV4cG9ydCBmdW5jdGlvbiByZW5kZXJQb3J0cmFpdFN2ZyhwbGF5ZXI6IFBsYXllciwgcGFsZXR0ZUtleTogUGFsZXR0ZUtleSk6IHN0cmluZyB7XG4gIGNvbnN0IHBhbCA9IFBBTEVUVEVTW3BhbGV0dGVLZXldO1xuICBjb25zdCBoID0gaGFzaElkKHBsYXllci5pZCk7XG4gIGNvbnN0IGluaXRpYWxzID0gZ2V0UGxheWVySW5pdGlhbHMocGxheWVyLm5hbWUpO1xuICBjb25zdCBoYWlyU3R5bGUgPSBoICUgNDtcbiAgY29uc3Qgc3RyaXBlU3R5bGUgPSAoaCA+PiAyKSAlIDM7XG4gIGNvbnN0IHVpZCA9IGBwXyR7cGxheWVyLmlkfV8ke3BhbGV0dGVLZXl9YDtcblxuICAvLyBTdWJ0bGUgc2hvdWxkZXIgdGlsdCAmIHBvc2UgdmFyaWF0aW9uIGJ5IHBvc2l0aW9uXG4gIGNvbnN0IGlzR2sgPSBwbGF5ZXIucG9zaXRpb24gPT09ICdHSyc7XG4gIGNvbnN0IGhlYWRQYXRoID0gKCgpID0+IHtcbiAgICBzd2l0Y2ggKGhhaXJTdHlsZSkge1xuICAgICAgY2FzZSAwOiAvLyBDbGVhbiBhdGhsZXRpYyBjcm9wXG4gICAgICAgIHJldHVybiBgPHBhdGggZD1cIk0xMDAgMzIgQzExNyAzMiAxMjggNDUgMTI4IDYzIEMxMjggODIgMTE2IDk2IDEwMCA5NiBDODQgOTYgNzIgODIgNzIgNjMgQzcyIDQ1IDgzIDMyIDEwMCAzMiBaXCIgZmlsbD1cInVybCgjJHt1aWR9X3NraW4pXCIvPlxuICAgICAgICAgICAgICAgIDxwYXRoIGQ9XCJNNzIgNTggQzcyIDM4IDg0IDI4IDEwMSAyOCBDMTE5IDI4IDEyOSA0MCAxMjggNTcgQzEyMiA0NiAxMTIgNDEgMTAwIDQxIEM4NyA0MSA3OCA0NiA3MiA1OCBaXCIgZmlsbD1cIiMxMDEyMThcIi8+YDtcbiAgICAgIGNhc2UgMTogLy8gU3dlcHQgY3Jlc3RcbiAgICAgICAgcmV0dXJuIGA8cGF0aCBkPVwiTTEwMCAzNCBDMTE2IDM0IDEyNyA0NiAxMjcgNjQgQzEyNyA4MyAxMTYgOTYgMTAwIDk2IEM4NCA5NiA3MyA4MyA3MyA2NCBDNzMgNDYgODQgMzQgMTAwIDM0IFpcIiBmaWxsPVwidXJsKCMke3VpZH1fc2tpbilcIi8+XG4gICAgICAgICAgICAgICAgPHBhdGggZD1cIk03MiA1NiBDNzAgMzYgODYgMjIgMTA2IDI0IEMxMjMgMjYgMTMxIDM5IDEyOCA1NiBDMTIxIDQ0IDEwOCAzOSA5NSA0MSBDODQgNDMgNzcgNDggNzIgNTYgWlwiIGZpbGw9XCIjMTQxNzIwXCIvPmA7XG4gICAgICBjYXNlIDI6IC8vIFRleHR1cmVkIGhpZ2ggZmFkZVxuICAgICAgICByZXR1cm4gYDxwYXRoIGQ9XCJNMTAwIDM0IEMxMTYgMzQgMTI3IDQ2IDEyNyA2NCBDMTI3IDgzIDExNSA5NiAxMDAgOTYgQzg1IDk2IDczIDgzIDczIDY0IEM3MyA0NiA4NCAzNCAxMDAgMzQgWlwiIGZpbGw9XCJ1cmwoIyR7dWlkfV9za2luKVwiLz5cbiAgICAgICAgICAgICAgICA8cGF0aCBkPVwiTTc0IDUyIEM3MyAzNCA4MyAyNSAxMDAgMjUgQzExNyAyNSAxMjcgMzQgMTI2IDUyIEwxMjMgNDQgQzExNSAzOSA4NSAzOSA3NyA0NCBaXCIgZmlsbD1cIiMwRTEwMTVcIi8+YDtcbiAgICAgIGRlZmF1bHQ6IC8vIER5bmFtaWMgZmxvd2luZyBjdXRcbiAgICAgICAgcmV0dXJuIGA8cGF0aCBkPVwiTTEwMCAzNCBDMTE2IDM0IDEyNyA0NiAxMjcgNjQgQzEyNyA4MyAxMTUgOTYgMTAwIDk2IEM4NSA5NiA3MyA4MyA3MyA2NCBDNzMgNDYgODQgMzQgMTAwIDM0IFpcIiBmaWxsPVwidXJsKCMke3VpZH1fc2tpbilcIi8+XG4gICAgICAgICAgICAgICAgPHBhdGggZD1cIk03MCA2MSBDNjkgMzYgODMgMjQgMTAyIDI1IEMxMjEgMjYgMTMyIDM5IDEzMCA2MSBDMTI0IDQ5IDExNiA0MiAxMDEgNDIgQzg2IDQyIDc2IDQ5IDcwIDYxIFpcIiBmaWxsPVwiIzEyMTQxQ1wiLz5gO1xuICAgIH1cbiAgfSkoKTtcblxuICBjb25zdCBqZXJzZXlQYXR0ZXJuID0gKCgpID0+IHtcbiAgICBpZiAoc3RyaXBlU3R5bGUgPT09IDApIHtcbiAgICAgIHJldHVybiBgPHBhdGggZD1cIk04NCAxMTQgTDg0IDI1MiBNMTE2IDExNCBMMTE2IDI1MlwiIHN0cm9rZT1cIiR7cGFsLmplcnNleVNlY29uZGFyeX1cIiBzdHJva2Utd2lkdGg9XCI1XCIgc3Ryb2tlLW9wYWNpdHk9XCIwLjI4XCIvPmA7XG4gICAgfVxuICAgIGlmIChzdHJpcGVTdHlsZSA9PT0gMSkge1xuICAgICAgcmV0dXJuIGA8cGF0aCBkPVwiTTQ4IDE1OCBMMTUyIDEyOCBMMTUyIDE0NiBMNDggMTc2IFpcIiBmaWxsPVwiJHtwYWwuamVyc2V5U2Vjb25kYXJ5fVwiIGZpbGwtb3BhY2l0eT1cIjAuMjJcIi8+YDtcbiAgICB9XG4gICAgcmV0dXJuIGA8cGF0aCBkPVwiTTU2IDE0MiBRMTAwIDE2MiAxNDQgMTQyIEwxNDQgMTU2IFExMDAgMTc2IDU2IDE1NiBaXCIgZmlsbD1cIiR7cGFsLmplcnNleVNlY29uZGFyeX1cIiBmaWxsLW9wYWNpdHk9XCIwLjI0XCIvPmA7XG4gIH0pKCk7XG5cbiAgY29uc3QgZ2tHbG92ZXMgPSBpc0drXG4gICAgPyBgPGcgb3BhY2l0eT1cIjAuOTJcIj5cbiAgICAgICAgIDxyZWN0IHg9XCIyNlwiIHk9XCIxODJcIiB3aWR0aD1cIjI0XCIgaGVpZ2h0PVwiMzRcIiByeD1cIjEwXCIgZmlsbD1cIiR7cGFsLmplcnNleVNlY29uZGFyeX1cIiBzdHJva2U9XCIke3BhbC5yaW19XCIgc3Ryb2tlLXdpZHRoPVwiMS42XCIvPlxuICAgICAgICAgPHJlY3QgeD1cIjE1MFwiIHk9XCIxODJcIiB3aWR0aD1cIjI0XCIgaGVpZ2h0PVwiMzRcIiByeD1cIjEwXCIgZmlsbD1cIiR7cGFsLmplcnNleVNlY29uZGFyeX1cIiBzdHJva2U9XCIke3BhbC5yaW19XCIgc3Ryb2tlLXdpZHRoPVwiMS42XCIvPlxuICAgICAgIDwvZz5gXG4gICAgOiAnJztcblxuICByZXR1cm4gYDxzdmcgY2xhc3M9XCJjYXJkLXBvcnRyYWl0LXN2Z1wiIHZpZXdCb3g9XCIwIDAgMjAwIDI1MFwiIHdpZHRoPVwiMjAwXCIgaGVpZ2h0PVwiMjUwXCIgYXJpYS1oaWRkZW49XCJ0cnVlXCIgZm9jdXNhYmxlPVwiZmFsc2VcIj5cbiAgICA8ZGVmcz5cbiAgICAgIDxsaW5lYXJHcmFkaWVudCBpZD1cIiR7dWlkfV9za2luXCIgeDE9XCIwXCIgeTE9XCIwXCIgeDI9XCIxXCIgeTI9XCIxXCI+XG4gICAgICAgIDxzdG9wIG9mZnNldD1cIjAlXCIgc3RvcC1jb2xvcj1cIiMyQTJGM0RcIi8+XG4gICAgICAgIDxzdG9wIG9mZnNldD1cIjU1JVwiIHN0b3AtY29sb3I9XCIjMTkxRDI2XCIvPlxuICAgICAgICA8c3RvcCBvZmZzZXQ9XCIxMDAlXCIgc3RvcC1jb2xvcj1cIiMwRDBGMTRcIi8+XG4gICAgICA8L2xpbmVhckdyYWRpZW50PlxuICAgICAgPGxpbmVhckdyYWRpZW50IGlkPVwiJHt1aWR9X2tpdFwiIHgxPVwiMC4xNVwiIHkxPVwiMFwiIHgyPVwiMC44NVwiIHkyPVwiMVwiPlxuICAgICAgICA8c3RvcCBvZmZzZXQ9XCIwJVwiIHN0b3AtY29sb3I9XCIke3BhbC5qZXJzZXlQcmltYXJ5fVwiLz5cbiAgICAgICAgPHN0b3Agb2Zmc2V0PVwiNjAlXCIgc3RvcC1jb2xvcj1cIiMxNDE4MjJcIi8+XG4gICAgICAgIDxzdG9wIG9mZnNldD1cIjEwMCVcIiBzdG9wLWNvbG9yPVwiIzA5MEIxMFwiLz5cbiAgICAgIDwvbGluZWFyR3JhZGllbnQ+XG4gICAgICA8ZmlsdGVyIGlkPVwiJHt1aWR9X3JpbVwiIHg9XCItMTIlXCIgeT1cIi0xMiVcIiB3aWR0aD1cIjEyNCVcIiBoZWlnaHQ9XCIxMjQlXCI+XG4gICAgICAgIDxmZURyb3BTaGFkb3cgZHg9XCIwXCIgZHk9XCIwXCIgc3RkRGV2aWF0aW9uPVwiMy4yXCIgZmxvb2QtY29sb3I9XCIke3BhbC5yaW19XCIgZmxvb2Qtb3BhY2l0eT1cIjAuNjVcIi8+XG4gICAgICA8L2ZpbHRlcj5cbiAgICAgIDxjbGlwUGF0aCBpZD1cIiR7dWlkfV90b3Jzb0NsaXBcIj5cbiAgICAgICAgPHBhdGggZD1cIk00NCAxMjggQzU0IDExNCA3MyAxMDggODYgMTA2IEwxMDAgMTIwIEwxMTQgMTA2IEMxMjcgMTA4IDE0NiAxMTQgMTU2IDEyOCBMMTc0IDE5OCBMMTQ4IDIwNiBMMTQyIDE2MiBMMTQ0IDI1MCBMNTYgMjUwIEw1OCAxNjIgTDUyIDIwNiBMMjYgMTk4IFpcIi8+XG4gICAgICA8L2NsaXBQYXRoPlxuICAgIDwvZGVmcz5cblxuICAgIDxnIGZpbHRlcj1cInVybCgjJHt1aWR9X3JpbSlcIj5cbiAgICAgIDwhLS0gTmVjayAtLT5cbiAgICAgIDxwYXRoIGQ9XCJNODggODkgTDExMiA4OSBMMTE0IDExMyBMODYgMTEzIFpcIiBmaWxsPVwidXJsKCMke3VpZH1fc2tpbilcIi8+XG4gICAgICA8IS0tIEF0aGxldGljIFRvcnNvICYgU2xlZXZlcyAtLT5cbiAgICAgIDxwYXRoIGQ9XCJNNDQgMTI4IEM1NCAxMTQgNzMgMTA4IDg2IDEwNiBMMTAwIDEyMCBMMTE0IDEwNiBDMTI3IDEwOCAxNDYgMTE0IDE1NiAxMjggTDE3NCAxOTggTDE0OCAyMDYgTDE0MiAxNjIgTDE0NCAyNTAgTDU2IDI1MCBMNTggMTYyIEw1MiAyMDYgTDI2IDE5OCBaXCJcbiAgICAgICAgICAgIGZpbGw9XCJ1cmwoIyR7dWlkfV9raXQpXCIgc3Ryb2tlPVwiJHtwYWwucmltfVwiIHN0cm9rZS1vcGFjaXR5PVwiMC41OFwiIHN0cm9rZS13aWR0aD1cIjEuNlwiLz5cbiAgICAgIDwhLS0gUGF0dGVybiBvdmVybGF5IGNsaXBwZWQgdG8gdG9yc28gLS0+XG4gICAgICA8ZyBjbGlwLXBhdGg9XCJ1cmwoIyR7dWlkfV90b3Jzb0NsaXApXCI+XG4gICAgICAgICR7amVyc2V5UGF0dGVybn1cbiAgICAgIDwvZz5cbiAgICAgIDwhLS0gQ29sbGFyIHRyaW0gLS0+XG4gICAgICA8cGF0aCBkPVwiTTg0IDEwNyBMMTAwIDEyNCBMMTE2IDEwN1wiIGZpbGw9XCJub25lXCIgc3Ryb2tlPVwiJHtwYWwuamVyc2V5U2Vjb25kYXJ5fVwiIHN0cm9rZS13aWR0aD1cIjMuMlwiIHN0cm9rZS1saW5lY2FwPVwicm91bmRcIiBzdHJva2UtbGluZWpvaW49XCJyb3VuZFwiLz5cbiAgICAgIDwhLS0gU2xlZXZlIGN1ZmZzIC0tPlxuICAgICAgPHBhdGggZD1cIk0yOSAxOTQgTDUyIDIwMVwiIHN0cm9rZT1cIiR7cGFsLmplcnNleVNlY29uZGFyeX1cIiBzdHJva2Utd2lkdGg9XCIzXCIgc3Ryb2tlLWxpbmVjYXA9XCJyb3VuZFwiIHN0cm9rZS1vcGFjaXR5PVwiMC44XCIvPlxuICAgICAgPHBhdGggZD1cIk0xNzEgMTk0IEwxNDggMjAxXCIgc3Ryb2tlPVwiJHtwYWwuamVyc2V5U2Vjb25kYXJ5fVwiIHN0cm9rZS13aWR0aD1cIjNcIiBzdHJva2UtbGluZWNhcD1cInJvdW5kXCIgc3Ryb2tlLW9wYWNpdHk9XCIwLjhcIi8+XG4gICAgICAke2drR2xvdmVzfVxuICAgICAgPCEtLSBIZWFkIC0tPlxuICAgICAgJHtoZWFkUGF0aH1cbiAgICAgIDwhLS0gU3VidGxlIHNwZWN1bGFyIHJpbSBoaWdobGlnaHQgb24gZmFjZSBlZGdlIC0tPlxuICAgICAgPHBhdGggZD1cIk03NCA2MyBDNzQgNDcgODQgMzUgOTkgMzRcIiBmaWxsPVwibm9uZVwiIHN0cm9rZT1cIiR7cGFsLnJpbX1cIiBzdHJva2Utb3BhY2l0eT1cIjAuNTVcIiBzdHJva2Utd2lkdGg9XCIxLjVcIiBzdHJva2UtbGluZWNhcD1cInJvdW5kXCIvPlxuICAgIDwvZz5cblxuICAgIDwhLS0gQm9sZCBnZW9tZXRyaWMgamVyc2V5IGluaXRpYWxzIC0tPlxuICAgIDx0ZXh0IHg9XCIxMDBcIiB5PVwiMTYwXCIgdGV4dC1hbmNob3I9XCJtaWRkbGVcIiBmaWxsPVwiI0ZGRkZGRlwiIGZpbGwtb3BhY2l0eT1cIjAuOTRcIlxuICAgICAgICAgIGZvbnQtZmFtaWx5PVwiJ1ByZWNpc2lvbk1vbm8nLCAnRE0gTW9ubycsIG1vbm9zcGFjZVwiIGZvbnQtc2l6ZT1cIjI3XCIgZm9udC13ZWlnaHQ9XCI3MDBcIiBsZXR0ZXItc3BhY2luZz1cIjJcIj5cbiAgICAgICR7aW5pdGlhbHN9XG4gICAgPC90ZXh0PlxuICAgIDxsaW5lIHgxPVwiNzhcIiB5MT1cIjE3MFwiIHgyPVwiMTIyXCIgeTI9XCIxNzBcIiBzdHJva2U9XCIke3BhbC5qZXJzZXlTZWNvbmRhcnl9XCIgc3Ryb2tlLXdpZHRoPVwiMlwiIHN0cm9rZS1vcGFjaXR5PVwiMC43XCIgc3Ryb2tlLWxpbmVjYXA9XCJyb3VuZFwiLz5cbiAgPC9zdmc+YDtcbn1cblxuLyoqXG4gKiBSZW5kZXJzIGEgY3Jpc3AgMzJweCBjaXJjdWxhciBTVkcgZmxhZyBmb3IgZWFjaCBuYXRpb24gc28gZmxhZ3MgYWx3YXlzXG4gKiBkaXNwbGF5IGNsZWFubHkgYWNyb3NzIGRlc2t0b3AsIG1vYmlsZSwgYW5kIGhlYWRsZXNzIExpbnV4IENocm9taXVtLlxuICovXG5jb25zdCBOQVRJT05fRkxBR1M6IFJlY29yZDxzdHJpbmcsIHN0cmluZz4gPSB7XG4gIEFyZ2VudGluYTogYDxyZWN0IHdpZHRoPVwiMzJcIiBoZWlnaHQ9XCIxMC43XCIgZmlsbD1cIiM3NUFBREJcIi8+PHJlY3QgeT1cIjEwLjdcIiB3aWR0aD1cIjMyXCIgaGVpZ2h0PVwiMTAuNlwiIGZpbGw9XCIjRkZGRkZGXCIvPjxyZWN0IHk9XCIyMS4zXCIgd2lkdGg9XCIzMlwiIGhlaWdodD1cIjEwLjdcIiBmaWxsPVwiIzc1QUFEQlwiLz48Y2lyY2xlIGN4PVwiMTZcIiBjeT1cIjE2XCIgcj1cIjMuMlwiIGZpbGw9XCIjRjZCNDBFXCIvPmAsXG4gIEJyYXppbDogYDxyZWN0IHdpZHRoPVwiMzJcIiBoZWlnaHQ9XCIzMlwiIGZpbGw9XCIjMDA5QjNBXCIvPjxwb2x5Z29uIHBvaW50cz1cIjE2LDUgMjgsMTYgMTYsMjcgNCwxNlwiIGZpbGw9XCIjRkZERjAwXCIvPjxjaXJjbGUgY3g9XCIxNlwiIGN5PVwiMTZcIiByPVwiNVwiIGZpbGw9XCIjMDAyNzc2XCIvPmAsXG4gIEZyYW5jZTogYDxyZWN0IHdpZHRoPVwiMTAuN1wiIGhlaWdodD1cIjMyXCIgZmlsbD1cIiMwMDIzOTVcIi8+PHJlY3QgeD1cIjEwLjdcIiB3aWR0aD1cIjEwLjZcIiBoZWlnaHQ9XCIzMlwiIGZpbGw9XCIjRkZGRkZGXCIvPjxyZWN0IHg9XCIyMS4zXCIgd2lkdGg9XCIxMC43XCIgaGVpZ2h0PVwiMzJcIiBmaWxsPVwiI0VEMjkzOVwiLz5gLFxuICBTcGFpbjogYDxyZWN0IHdpZHRoPVwiMzJcIiBoZWlnaHQ9XCI4XCIgZmlsbD1cIiNBQTE1MUJcIi8+PHJlY3QgeT1cIjhcIiB3aWR0aD1cIjMyXCIgaGVpZ2h0PVwiMTZcIiBmaWxsPVwiI0YxQkYwMFwiLz48cmVjdCB5PVwiMjRcIiB3aWR0aD1cIjMyXCIgaGVpZ2h0PVwiOFwiIGZpbGw9XCIjQUExNTFCXCIvPmAsXG4gIEVuZ2xhbmQ6IGA8cmVjdCB3aWR0aD1cIjMyXCIgaGVpZ2h0PVwiMzJcIiBmaWxsPVwiI0ZGRkZGRlwiLz48cmVjdCB4PVwiMTNcIiB3aWR0aD1cIjZcIiBoZWlnaHQ9XCIzMlwiIGZpbGw9XCIjQ0YxNDJCXCIvPjxyZWN0IHk9XCIxM1wiIHdpZHRoPVwiMzJcIiBoZWlnaHQ9XCI2XCIgZmlsbD1cIiNDRjE0MkJcIi8+YCxcbiAgR2VybWFueTogYDxyZWN0IHdpZHRoPVwiMzJcIiBoZWlnaHQ9XCIxMC43XCIgZmlsbD1cIiMxMTExMTFcIi8+PHJlY3QgeT1cIjEwLjdcIiB3aWR0aD1cIjMyXCIgaGVpZ2h0PVwiMTAuNlwiIGZpbGw9XCIjREQwMDAwXCIvPjxyZWN0IHk9XCIyMS4zXCIgd2lkdGg9XCIzMlwiIGhlaWdodD1cIjEwLjdcIiBmaWxsPVwiI0ZGQ0UwMFwiLz5gLFxuICBJdGFseTogYDxyZWN0IHdpZHRoPVwiMTAuN1wiIGhlaWdodD1cIjMyXCIgZmlsbD1cIiMwMDkyNDZcIi8+PHJlY3QgeD1cIjEwLjdcIiB3aWR0aD1cIjEwLjZcIiBoZWlnaHQ9XCIzMlwiIGZpbGw9XCIjRkZGRkZGXCIvPjxyZWN0IHg9XCIyMS4zXCIgd2lkdGg9XCIxMC43XCIgaGVpZ2h0PVwiMzJcIiBmaWxsPVwiI0NFMkIzN1wiLz5gLFxuICBQb3J0dWdhbDogYDxyZWN0IHdpZHRoPVwiMTNcIiBoZWlnaHQ9XCIzMlwiIGZpbGw9XCIjMDA2NjAwXCIvPjxyZWN0IHg9XCIxM1wiIHdpZHRoPVwiMTlcIiBoZWlnaHQ9XCIzMlwiIGZpbGw9XCIjRkYwMDAwXCIvPjxjaXJjbGUgY3g9XCIxM1wiIGN5PVwiMTZcIiByPVwiNC41XCIgZmlsbD1cIiNGRkNDMDBcIi8+YCxcbiAgTmV0aGVybGFuZHM6IGA8cmVjdCB3aWR0aD1cIjMyXCIgaGVpZ2h0PVwiMTAuN1wiIGZpbGw9XCIjQUUxQzI4XCIvPjxyZWN0IHk9XCIxMC43XCIgd2lkdGg9XCIzMlwiIGhlaWdodD1cIjEwLjZcIiBmaWxsPVwiI0ZGRkZGRlwiLz48cmVjdCB5PVwiMjEuM1wiIHdpZHRoPVwiMzJcIiBoZWlnaHQ9XCIxMC43XCIgZmlsbD1cIiMyMTQ2OEJcIi8+YCxcbiAgQmVsZ2l1bTogYDxyZWN0IHdpZHRoPVwiMTAuN1wiIGhlaWdodD1cIjMyXCIgZmlsbD1cIiMxMTExMTFcIi8+PHJlY3QgeD1cIjEwLjdcIiB3aWR0aD1cIjEwLjZcIiBoZWlnaHQ9XCIzMlwiIGZpbGw9XCIjRkREQTI0XCIvPjxyZWN0IHg9XCIyMS4zXCIgd2lkdGg9XCIxMC43XCIgaGVpZ2h0PVwiMzJcIiBmaWxsPVwiI0VGMzM0MFwiLz5gLFxuICBDcm9hdGlhOiBgPHJlY3Qgd2lkdGg9XCIzMlwiIGhlaWdodD1cIjEwLjdcIiBmaWxsPVwiI0ZGMDAwMFwiLz48cmVjdCB5PVwiMTAuN1wiIHdpZHRoPVwiMzJcIiBoZWlnaHQ9XCIxMC42XCIgZmlsbD1cIiNGRkZGRkZcIi8+PHJlY3QgeT1cIjIxLjNcIiB3aWR0aD1cIjMyXCIgaGVpZ2h0PVwiMTAuN1wiIGZpbGw9XCIjMTcxNzk2XCIvPjxyZWN0IHg9XCIxMlwiIHk9XCIxMVwiIHdpZHRoPVwiOFwiIGhlaWdodD1cIjlcIiBmaWxsPVwiI0ZGMDAwMFwiLz5gLFxuICBVcnVndWF5OiBgPHJlY3Qgd2lkdGg9XCIzMlwiIGhlaWdodD1cIjMyXCIgZmlsbD1cIiNGRkZGRkZcIi8+PHJlY3QgeT1cIjRcIiB3aWR0aD1cIjMyXCIgaGVpZ2h0PVwiNFwiIGZpbGw9XCIjMDAzOEE4XCIvPjxyZWN0IHk9XCIxMlwiIHdpZHRoPVwiMzJcIiBoZWlnaHQ9XCI0XCIgZmlsbD1cIiMwMDM4QThcIi8+PHJlY3QgeT1cIjIwXCIgd2lkdGg9XCIzMlwiIGhlaWdodD1cIjRcIiBmaWxsPVwiIzAwMzhBOFwiLz48cmVjdCB5PVwiMjhcIiB3aWR0aD1cIjMyXCIgaGVpZ2h0PVwiNFwiIGZpbGw9XCIjMDAzOEE4XCIvPjxyZWN0IHdpZHRoPVwiMTRcIiBoZWlnaHQ9XCIxNFwiIGZpbGw9XCIjRkZGRkZGXCIvPjxjaXJjbGUgY3g9XCI3XCIgY3k9XCI3XCIgcj1cIjMuNVwiIGZpbGw9XCIjRkNEMTE2XCIvPmAsXG4gIENvbG9tYmlhOiBgPHJlY3Qgd2lkdGg9XCIzMlwiIGhlaWdodD1cIjE2XCIgZmlsbD1cIiNGQ0QxMTZcIi8+PHJlY3QgeT1cIjE2XCIgd2lkdGg9XCIzMlwiIGhlaWdodD1cIjhcIiBmaWxsPVwiIzAwMzg5M1wiLz48cmVjdCB5PVwiMjRcIiB3aWR0aD1cIjMyXCIgaGVpZ2h0PVwiOFwiIGZpbGw9XCIjQ0UxMTI2XCIvPmAsXG4gIE1vcm9jY286IGA8cmVjdCB3aWR0aD1cIjMyXCIgaGVpZ2h0PVwiMzJcIiBmaWxsPVwiI0MxMjcyRFwiLz48Y2lyY2xlIGN4PVwiMTZcIiBjeT1cIjE2XCIgcj1cIjVcIiBmaWxsPVwibm9uZVwiIHN0cm9rZT1cIiMwMDYyMzNcIiBzdHJva2Utd2lkdGg9XCIyLjJcIi8+YCxcbiAgU2VuZWdhbDogYDxyZWN0IHdpZHRoPVwiMTAuN1wiIGhlaWdodD1cIjMyXCIgZmlsbD1cIiMwMDg1M0ZcIi8+PHJlY3QgeD1cIjEwLjdcIiB3aWR0aD1cIjEwLjZcIiBoZWlnaHQ9XCIzMlwiIGZpbGw9XCIjRkRFRjQyXCIvPjxyZWN0IHg9XCIyMS4zXCIgd2lkdGg9XCIxMC43XCIgaGVpZ2h0PVwiMzJcIiBmaWxsPVwiI0UzMUIyM1wiLz48Y2lyY2xlIGN4PVwiMTZcIiBjeT1cIjE2XCIgcj1cIjIuOFwiIGZpbGw9XCIjMDA4NTNGXCIvPmAsXG4gIE5pZ2VyaWE6IGA8cmVjdCB3aWR0aD1cIjEwLjdcIiBoZWlnaHQ9XCIzMlwiIGZpbGw9XCIjMDA4NzUxXCIvPjxyZWN0IHg9XCIxMC43XCIgd2lkdGg9XCIxMC42XCIgaGVpZ2h0PVwiMzJcIiBmaWxsPVwiI0ZGRkZGRlwiLz48cmVjdCB4PVwiMjEuM1wiIHdpZHRoPVwiMTAuN1wiIGhlaWdodD1cIjMyXCIgZmlsbD1cIiMwMDg3NTFcIi8+YCxcbiAgRWd5cHQ6IGA8cmVjdCB3aWR0aD1cIjMyXCIgaGVpZ2h0PVwiMTAuN1wiIGZpbGw9XCIjQ0UxMTI2XCIvPjxyZWN0IHk9XCIxMC43XCIgd2lkdGg9XCIzMlwiIGhlaWdodD1cIjEwLjZcIiBmaWxsPVwiI0ZGRkZGRlwiLz48cmVjdCB5PVwiMjEuM1wiIHdpZHRoPVwiMzJcIiBoZWlnaHQ9XCIxMC43XCIgZmlsbD1cIiMxMTExMTFcIi8+PGNpcmNsZSBjeD1cIjE2XCIgY3k9XCIxNlwiIHI9XCIyLjVcIiBmaWxsPVwiI0MwOTMwMFwiLz5gLFxuICBKYXBhbjogYDxyZWN0IHdpZHRoPVwiMzJcIiBoZWlnaHQ9XCIzMlwiIGZpbGw9XCIjRkZGRkZGXCIvPjxjaXJjbGUgY3g9XCIxNlwiIGN5PVwiMTZcIiByPVwiNy41XCIgZmlsbD1cIiNCQzAwMkRcIi8+YCxcbiAgJ1NvdXRoIEtvcmVhJzogYDxyZWN0IHdpZHRoPVwiMzJcIiBoZWlnaHQ9XCIzMlwiIGZpbGw9XCIjRkZGRkZGXCIvPjxjaXJjbGUgY3g9XCIxNlwiIGN5PVwiMTZcIiByPVwiN1wiIGZpbGw9XCIjQ0QyRTNBXCIvPjxwYXRoIGQ9XCJNOSAxNiBBNyA3IDAgMCAwIDIzIDE2IFpcIiBmaWxsPVwiIzAwNDdBMFwiLz5gLFxuICBOb3J3YXk6IGA8cmVjdCB3aWR0aD1cIjMyXCIgaGVpZ2h0PVwiMzJcIiBmaWxsPVwiI0JBMEMyRlwiLz48cmVjdCB4PVwiOVwiIHdpZHRoPVwiN1wiIGhlaWdodD1cIjMyXCIgZmlsbD1cIiNGRkZGRkZcIi8+PHJlY3QgeT1cIjEyLjVcIiB3aWR0aD1cIjMyXCIgaGVpZ2h0PVwiN1wiIGZpbGw9XCIjRkZGRkZGXCIvPjxyZWN0IHg9XCIxMC44XCIgd2lkdGg9XCIzLjRcIiBoZWlnaHQ9XCIzMlwiIGZpbGw9XCIjMDAyMDVCXCIvPjxyZWN0IHk9XCIxNC4zXCIgd2lkdGg9XCIzMlwiIGhlaWdodD1cIjMuNFwiIGZpbGw9XCIjMDAyMDVCXCIvPmAsXG4gIFN3ZWRlbjogYDxyZWN0IHdpZHRoPVwiMzJcIiBoZWlnaHQ9XCIzMlwiIGZpbGw9XCIjMDA2QUE3XCIvPjxyZWN0IHg9XCI5LjVcIiB3aWR0aD1cIjVcIiBoZWlnaHQ9XCIzMlwiIGZpbGw9XCIjRkVDQzAwXCIvPjxyZWN0IHk9XCIxMy41XCIgd2lkdGg9XCIzMlwiIGhlaWdodD1cIjVcIiBmaWxsPVwiI0ZFQ0MwMFwiLz5gLFxuICBEZW5tYXJrOiBgPHJlY3Qgd2lkdGg9XCIzMlwiIGhlaWdodD1cIjMyXCIgZmlsbD1cIiNDNjBDMzBcIi8+PHJlY3QgeD1cIjkuNVwiIHdpZHRoPVwiNVwiIGhlaWdodD1cIjMyXCIgZmlsbD1cIiNGRkZGRkZcIi8+PHJlY3QgeT1cIjEzLjVcIiB3aWR0aD1cIjMyXCIgaGVpZ2h0PVwiNVwiIGZpbGw9XCIjRkZGRkZGXCIvPmAsXG4gIFN3aXR6ZXJsYW5kOiBgPHJlY3Qgd2lkdGg9XCIzMlwiIGhlaWdodD1cIjMyXCIgZmlsbD1cIiNENTJCMUVcIi8+PHJlY3QgeD1cIjEzXCIgeT1cIjdcIiB3aWR0aD1cIjZcIiBoZWlnaHQ9XCIxOFwiIGZpbGw9XCIjRkZGRkZGXCIvPjxyZWN0IHg9XCI3XCIgeT1cIjEzXCIgd2lkdGg9XCIxOFwiIGhlaWdodD1cIjZcIiBmaWxsPVwiI0ZGRkZGRlwiLz5gLFxuICBQb2xhbmQ6IGA8cmVjdCB3aWR0aD1cIjMyXCIgaGVpZ2h0PVwiMTZcIiBmaWxsPVwiI0ZGRkZGRlwiLz48cmVjdCB5PVwiMTZcIiB3aWR0aD1cIjMyXCIgaGVpZ2h0PVwiMTZcIiBmaWxsPVwiI0RDMTQzQ1wiLz5gLFxuICBVU0E6IGA8cmVjdCB3aWR0aD1cIjMyXCIgaGVpZ2h0PVwiMzJcIiBmaWxsPVwiI0IyMjIzNFwiLz48cmVjdCB5PVwiNC41XCIgd2lkdGg9XCIzMlwiIGhlaWdodD1cIjMuNVwiIGZpbGw9XCIjRkZGRkZGXCIvPjxyZWN0IHk9XCIxMS41XCIgd2lkdGg9XCIzMlwiIGhlaWdodD1cIjMuNVwiIGZpbGw9XCIjRkZGRkZGXCIvPjxyZWN0IHk9XCIxOC41XCIgd2lkdGg9XCIzMlwiIGhlaWdodD1cIjMuNVwiIGZpbGw9XCIjRkZGRkZGXCIvPjxyZWN0IHk9XCIyNS41XCIgd2lkdGg9XCIzMlwiIGhlaWdodD1cIjMuNVwiIGZpbGw9XCIjRkZGRkZGXCIvPjxyZWN0IHdpZHRoPVwiMTVcIiBoZWlnaHQ9XCIxNlwiIGZpbGw9XCIjM0MzQjZFXCIvPmAsXG4gIE1leGljbzogYDxyZWN0IHdpZHRoPVwiMTAuN1wiIGhlaWdodD1cIjMyXCIgZmlsbD1cIiMwMDY4NDdcIi8+PHJlY3QgeD1cIjEwLjdcIiB3aWR0aD1cIjEwLjZcIiBoZWlnaHQ9XCIzMlwiIGZpbGw9XCIjRkZGRkZGXCIvPjxyZWN0IHg9XCIyMS4zXCIgd2lkdGg9XCIxMC43XCIgaGVpZ2h0PVwiMzJcIiBmaWxsPVwiI0NFMTEyNlwiLz48Y2lyY2xlIGN4PVwiMTZcIiBjeT1cIjE2XCIgcj1cIjIuNlwiIGZpbGw9XCIjOEI1QTJCXCIvPmAsXG4gIENhbmFkYTogYDxyZWN0IHdpZHRoPVwiOFwiIGhlaWdodD1cIjMyXCIgZmlsbD1cIiNGRjAwMDBcIi8+PHJlY3QgeD1cIjhcIiB3aWR0aD1cIjE2XCIgaGVpZ2h0PVwiMzJcIiBmaWxsPVwiI0ZGRkZGRlwiLz48cmVjdCB4PVwiMjRcIiB3aWR0aD1cIjhcIiBoZWlnaHQ9XCIzMlwiIGZpbGw9XCIjRkYwMDAwXCIvPjxwb2x5Z29uIHBvaW50cz1cIjE2LDkgMTksMTUgMTYsMjIgMTMsMTVcIiBmaWxsPVwiI0ZGMDAwMFwiLz5gLFxuICBBdXN0cmFsaWE6IGA8cmVjdCB3aWR0aD1cIjMyXCIgaGVpZ2h0PVwiMzJcIiBmaWxsPVwiIzAwMDA4QlwiLz48cmVjdCB3aWR0aD1cIjE2XCIgaGVpZ2h0PVwiMTZcIiBmaWxsPVwiIzAxMjE2OVwiLz48cmVjdCB4PVwiNi41XCIgd2lkdGg9XCIzXCIgaGVpZ2h0PVwiMTZcIiBmaWxsPVwiI0ZGRkZGRlwiLz48cmVjdCB5PVwiNi41XCIgd2lkdGg9XCIxNlwiIGhlaWdodD1cIjNcIiBmaWxsPVwiI0ZGRkZGRlwiLz48cmVjdCB4PVwiNy4yXCIgd2lkdGg9XCIxLjZcIiBoZWlnaHQ9XCIxNlwiIGZpbGw9XCIjQzgxMDJFXCIvPjxyZWN0IHk9XCI3LjJcIiB3aWR0aD1cIjE2XCIgaGVpZ2h0PVwiMS42XCIgZmlsbD1cIiNDODEwMkVcIi8+PGNpcmNsZSBjeD1cIjI0XCIgY3k9XCIxMVwiIHI9XCIyXCIgZmlsbD1cIiNGRkZGRkZcIi8+PGNpcmNsZSBjeD1cIjIyXCIgY3k9XCIyM1wiIHI9XCIyLjRcIiBmaWxsPVwiI0ZGRkZGRlwiLz5gLFxuICBUdXJrZXk6IGA8cmVjdCB3aWR0aD1cIjMyXCIgaGVpZ2h0PVwiMzJcIiBmaWxsPVwiI0UzMEExN1wiLz48Y2lyY2xlIGN4PVwiMTQuNVwiIGN5PVwiMTZcIiByPVwiNlwiIGZpbGw9XCIjRkZGRkZGXCIvPjxjaXJjbGUgY3g9XCIxNi4yXCIgY3k9XCIxNlwiIHI9XCI0LjhcIiBmaWxsPVwiI0UzMEExN1wiLz48Y2lyY2xlIGN4PVwiMjAuNVwiIGN5PVwiMTZcIiByPVwiMS44XCIgZmlsbD1cIiNGRkZGRkZcIi8+YCxcbiAgU2NvdGxhbmQ6IGA8cmVjdCB3aWR0aD1cIjMyXCIgaGVpZ2h0PVwiMzJcIiBmaWxsPVwiIzAwNUVCOFwiLz48bGluZSB4MT1cIjBcIiB5MT1cIjBcIiB4Mj1cIjMyXCIgeTI9XCIzMlwiIHN0cm9rZT1cIiNGRkZGRkZcIiBzdHJva2Utd2lkdGg9XCI1XCIvPjxsaW5lIHgxPVwiMzJcIiB5MT1cIjBcIiB4Mj1cIjBcIiB5Mj1cIjMyXCIgc3Ryb2tlPVwiI0ZGRkZGRlwiIHN0cm9rZS13aWR0aD1cIjVcIi8+YCxcbn07XG5cbmV4cG9ydCBmdW5jdGlvbiByZW5kZXJGbGFnU3ZnKG5hdGlvbjogc3RyaW5nKTogc3RyaW5nIHtcbiAgY29uc3QgaW5uZXIgPVxuICAgIE5BVElPTl9GTEFHU1tuYXRpb25dID8/XG4gICAgYDxyZWN0IHdpZHRoPVwiMzJcIiBoZWlnaHQ9XCIxNlwiIGZpbGw9XCIjNTBCQ0ZGXCIvPjxyZWN0IHk9XCIxNlwiIHdpZHRoPVwiMzJcIiBoZWlnaHQ9XCIxNlwiIGZpbGw9XCIjRkZCMTgwXCIvPmA7XG4gIHJldHVybiBgPHN2ZyBjbGFzcz1cImZsYWctc3ZnXCIgdmlld0JveD1cIjAgMCAzMiAzMlwiIHdpZHRoPVwiMzJcIiBoZWlnaHQ9XCIzMlwiIGFyaWEtaGlkZGVuPVwidHJ1ZVwiPiR7aW5uZXJ9PC9zdmc+YDtcbn1cbiIsICJpbXBvcnQge1xuICBBTExfUE9TSVRJT05TLFxuICBTUVVBRF9TSVpFLFxuICBUT1RBTF9ST1VORFMsXG4gIFRVUk5fVElNRVJfU0VDT05EUyxcbiAgY2FuUGxhY2VCaWQsXG4gIGdldEN1cnJlbnRQbGF5ZXIsXG4gIGdldEdrQ291bnQsXG4gIGdldE1heEJpZCxcbiAgZ2V0TWluTmV4dEJpZCxcbiAgZ2V0TWlzc2luZ1Bvc2l0aW9ucyxcbiAgZ2V0U3RhZ2VkQmlkQW1vdW50LFxufSBmcm9tICcuL2VuZ2luZSc7XG5pbXBvcnQge1xuICBnZXRKZXJzZXlOdW1iZXIsXG4gIGdldFBhbGV0dGVGb3JSb3VuZCxcbiAgcmVuZGVyRmxhZ1N2ZyxcbiAgcmVuZGVyUG9ydHJhaXRTdmcsXG59IGZyb20gJy4vcG9ydHJhaXQnO1xuaW1wb3J0IHR5cGUge1xuICBHa1N0YXRzLFxuICBNYW5hZ2VyU3RhdGUsXG4gIE1hdGNoU3RhdGUsXG4gIE91dGZpZWxkU3RhdHMsXG4gIFBsYXllcixcbiAgUG9zaXRpb24sXG59IGZyb20gJy4vdHlwZXMnO1xuXG5leHBvcnQgaW50ZXJmYWNlIFVpQ2FsbGJhY2tzIHtcbiAgb25TdGFydEF1Y3Rpb246IChwMU5hbWU6IHN0cmluZywgcDJOYW1lOiBzdHJpbmcsIHRpbWVyOiBib29sZWFuLCBzb3VuZDogYm9vbGVhbikgPT4gdm9pZDtcbiAgb25TZWxlY3RJbmNyZW1lbnQ6IChpbmM6IDEgfCAyIHwgNSkgPT4gdm9pZDtcbiAgb25CaWQ6ICgpID0+IHZvaWQ7XG4gIG9uUGFzczogKCkgPT4gdm9pZDtcbiAgb25OZXh0UGxheWVyOiAoKSA9PiB2b2lkO1xuICBvblByb2NlZWRGcm9tQXV0b0ZpbGw6ICgpID0+IHZvaWQ7XG4gIG9uVG9nZ2xlU3F1YWRzOiAob3BlbjogYm9vbGVhbikgPT4gdm9pZDtcbiAgb25Ub2dnbGVNdXRlOiAoKSA9PiB2b2lkO1xuICBvblBsYXlBZ2FpbjogKCkgPT4gdm9pZDtcbiAgb25Ub2dnbGVTdGFydFNvdW5kOiAoZW5hYmxlZDogYm9vbGVhbikgPT4gdm9pZDtcbn1cblxuZnVuY3Rpb24gZXNjYXBlSHRtbCh0ZXh0OiBzdHJpbmcpOiBzdHJpbmcge1xuICByZXR1cm4gdGV4dFxuICAgIC5yZXBsYWNlKC8mL2csICcmYW1wOycpXG4gICAgLnJlcGxhY2UoLzwvZywgJyZsdDsnKVxuICAgIC5yZXBsYWNlKC8+L2csICcmZ3Q7JylcbiAgICAucmVwbGFjZSgvXCIvZywgJyZxdW90OycpXG4gICAgLnJlcGxhY2UoLycvZywgJyYjMzk7Jyk7XG59XG5cbmZ1bmN0aW9uIGZvcm1hdE5hbWVXaXRoU3VybmFtZUVtcGhhc2lzKGZ1bGxOYW1lOiBzdHJpbmcpOiBzdHJpbmcge1xuICBjb25zdCBwYXJ0cyA9IGZ1bGxOYW1lLnRyaW0oKS5zcGxpdCgvXFxzKy8pO1xuICBpZiAocGFydHMubGVuZ3RoIDw9IDEpIHtcbiAgICByZXR1cm4gYDxzdHJvbmcgY2xhc3M9XCJzdXJuYW1lXCI+JHtlc2NhcGVIdG1sKGZ1bGxOYW1lKX08L3N0cm9uZz5gO1xuICB9XG4gIGNvbnN0IHN1cm5hbWUgPSBwYXJ0cy5wb3AoKSE7XG4gIGNvbnN0IGdpdmVuID0gcGFydHMuam9pbignICcpO1xuICByZXR1cm4gYDxzcGFuIGNsYXNzPVwiZ2l2ZW4tbmFtZVwiPiR7ZXNjYXBlSHRtbChnaXZlbil9PC9zcGFuPiA8c3Ryb25nIGNsYXNzPVwic3VybmFtZVwiPiR7ZXNjYXBlSHRtbChzdXJuYW1lKX08L3N0cm9uZz5gO1xufVxuXG5mdW5jdGlvbiBmb3JtYXRIZWlnaHQoY206IG51bWJlcik6IHN0cmluZyB7XG4gIHJldHVybiBgJHtjbX1jbSAoJHsoY20gLyAxMDApLnRvRml4ZWQoMil9bSlgO1xufVxuXG5mdW5jdGlvbiBwb3NTaG9ydChwb3M6IFBvc2l0aW9uKTogc3RyaW5nIHtcbiAgc3dpdGNoIChwb3MpIHtcbiAgICBjYXNlICdHSyc6XG4gICAgICByZXR1cm4gJ0dLJztcbiAgICBjYXNlICdERUYnOlxuICAgICAgcmV0dXJuICdERic7XG4gICAgY2FzZSAnTUlEJzpcbiAgICAgIHJldHVybiAnTUQnO1xuICAgIGNhc2UgJ0ZXRCc6XG4gICAgICByZXR1cm4gJ0ZXJztcbiAgfVxufVxuXG5mdW5jdGlvbiByZW5kZXJDYXJkU3RhdHMocGxheWVyOiBQbGF5ZXIpOiBzdHJpbmcge1xuICBpZiAocGxheWVyLnBvc2l0aW9uID09PSAnR0snKSB7XG4gICAgY29uc3QgcyA9IHBsYXllci5zdGF0cyBhcyBHa1N0YXRzO1xuICAgIGNvbnN0IGNvbHM6IEFycmF5PFtzdHJpbmcsIG51bWJlcl0+ID0gW1xuICAgICAgWydESVYnLCBzLmRpdl0sXG4gICAgICBbJ0hBTicsIHMuaGFuXSxcbiAgICAgIFsnUkVGJywgcy5yZWZdLFxuICAgICAgWydQT1MnLCBzLnBvc10sXG4gICAgXTtcbiAgICByZXR1cm4gY29sc1xuICAgICAgLm1hcChcbiAgICAgICAgKFtsYWJlbCwgdmFsXSkgPT4gYFxuICAgICAgICA8ZGl2IGNsYXNzPVwic3RhdC1jb2xcIj5cbiAgICAgICAgICA8c3BhbiBjbGFzcz1cInN0YXQtbGFiZWxcIj4ke2xhYmVsfTwvc3Bhbj5cbiAgICAgICAgICA8c3BhbiBjbGFzcz1cInN0YXQtdmFsIHRhYnVsYXJcIj4ke3ZhbH08L3NwYW4+XG4gICAgICAgIDwvZGl2PmBcbiAgICAgIClcbiAgICAgIC5qb2luKCcnKTtcbiAgfVxuICBjb25zdCBzID0gcGxheWVyLnN0YXRzIGFzIE91dGZpZWxkU3RhdHM7XG4gIGNvbnN0IGNvbHM6IEFycmF5PFtzdHJpbmcsIG51bWJlcl0+ID0gW1xuICAgIFsnUEFDJywgcy5wYWNdLFxuICAgIFsnU0hPJywgcy5zaG9dLFxuICAgIFsnUEFTJywgcy5wYXNdLFxuICAgIFsnREVGJywgcy5kZWZdLFxuICBdO1xuICByZXR1cm4gY29sc1xuICAgIC5tYXAoXG4gICAgICAoW2xhYmVsLCB2YWxdKSA9PiBgXG4gICAgICA8ZGl2IGNsYXNzPVwic3RhdC1jb2xcIj5cbiAgICAgICAgPHNwYW4gY2xhc3M9XCJzdGF0LWxhYmVsXCI+JHtsYWJlbH08L3NwYW4+XG4gICAgICAgIDxzcGFuIGNsYXNzPVwic3RhdC12YWwgdGFidWxhclwiPiR7dmFsfTwvc3Bhbj5cbiAgICAgIDwvZGl2PmBcbiAgICApXG4gICAgLmpvaW4oJycpO1xufVxuXG5mdW5jdGlvbiByZW5kZXJTcGVha2VySWNvbihtdXRlZDogYm9vbGVhbik6IHN0cmluZyB7XG4gIGlmIChtdXRlZCkge1xuICAgIHJldHVybiBgPHN2ZyB3aWR0aD1cIjIwXCIgaGVpZ2h0PVwiMjBcIiB2aWV3Qm94PVwiMCAwIDI0IDI0XCIgZmlsbD1cIm5vbmVcIiBzdHJva2U9XCJjdXJyZW50Q29sb3JcIiBzdHJva2Utd2lkdGg9XCIyXCIgc3Ryb2tlLWxpbmVjYXA9XCJyb3VuZFwiIHN0cm9rZS1saW5lam9pbj1cInJvdW5kXCIgYXJpYS1oaWRkZW49XCJ0cnVlXCI+XG4gICAgICA8cG9seWdvbiBwb2ludHM9XCIxMSA1IDYgOSAyIDkgMiAxNSA2IDE1IDExIDE5IDExIDVcIj48L3BvbHlnb24+XG4gICAgICA8bGluZSB4MT1cIjIzXCIgeTE9XCI5XCIgeDI9XCIxN1wiIHkyPVwiMTVcIj48L2xpbmU+XG4gICAgICA8bGluZSB4MT1cIjE3XCIgeTE9XCI5XCIgeDI9XCIyM1wiIHkyPVwiMTVcIj48L2xpbmU+XG4gICAgPC9zdmc+YDtcbiAgfVxuICByZXR1cm4gYDxzdmcgd2lkdGg9XCIyMFwiIGhlaWdodD1cIjIwXCIgdmlld0JveD1cIjAgMCAyNCAyNFwiIGZpbGw9XCJub25lXCIgc3Ryb2tlPVwiY3VycmVudENvbG9yXCIgc3Ryb2tlLXdpZHRoPVwiMlwiIHN0cm9rZS1saW5lY2FwPVwicm91bmRcIiBzdHJva2UtbGluZWpvaW49XCJyb3VuZFwiIGFyaWEtaGlkZGVuPVwidHJ1ZVwiPlxuICAgIDxwb2x5Z29uIHBvaW50cz1cIjExIDUgNiA5IDIgOSAyIDE1IDYgMTUgMTEgMTkgMTEgNVwiPjwvcG9seWdvbj5cbiAgICA8cGF0aCBkPVwiTTE1LjU0IDguNDZhNSA1IDAgMCAxIDAgNy4wN1wiPjwvcGF0aD5cbiAgICA8cGF0aCBkPVwiTTE5LjA3IDQuOTNhMTAgMTAgMCAwIDEgMCAxNC4xNFwiPjwvcGF0aD5cbiAgPC9zdmc+YDtcbn1cblxuZXhwb3J0IGNsYXNzIEF1Y3Rpb25VSSB7XG4gIHByaXZhdGUgcm9vdDogSFRNTEVsZW1lbnQ7XG4gIHByaXZhdGUgY2I6IFVpQ2FsbGJhY2tzO1xuICBwcml2YXRlIGxhc3RSZW5kZXJlZFJvdW5kID0gLTE7XG4gIHByaXZhdGUgbGFzdFJlbmRlcmVkQmlkID0gLTE7XG4gIHByaXZhdGUgbGFzdFJlbmRlcmVkUGhhc2UgPSAnJztcbiAgcHJpdmF0ZSByZXN1bHRBbmltUmFmID0gMDtcblxuICBjb25zdHJ1Y3Rvcihyb290OiBIVE1MRWxlbWVudCwgY2FsbGJhY2tzOiBVaUNhbGxiYWNrcykge1xuICAgIHRoaXMucm9vdCA9IHJvb3Q7XG4gICAgdGhpcy5jYiA9IGNhbGxiYWNrcztcbiAgfVxuXG4gIHJlbmRlcihzdGF0ZTogTWF0Y2hTdGF0ZSwgaXNNdXRlZDogYm9vbGVhbik6IHZvaWQge1xuICAgIGNvbnN0IHBoYXNlQ2hhbmdlZCA9IHN0YXRlLnBoYXNlICE9PSB0aGlzLmxhc3RSZW5kZXJlZFBoYXNlO1xuICAgIGNvbnN0IHJvdW5kQ2hhbmdlZCA9IHN0YXRlLnJvdW5kSW5kZXggIT09IHRoaXMubGFzdFJlbmRlcmVkUm91bmQ7XG4gICAgY29uc3QgYmlkQ2hhbmdlZCA9IHN0YXRlLmN1cnJlbnRCaWQgIT09IHRoaXMubGFzdFJlbmRlcmVkQmlkO1xuXG4gICAgaWYgKHRoaXMucmVzdWx0QW5pbVJhZiAmJiBzdGF0ZS5waGFzZSAhPT0gJ3Jlc3VsdCcpIHtcbiAgICAgIGNhbmNlbEFuaW1hdGlvbkZyYW1lKHRoaXMucmVzdWx0QW5pbVJhZik7XG4gICAgICB0aGlzLnJlc3VsdEFuaW1SYWYgPSAwO1xuICAgIH1cblxuICAgIGlmIChzdGF0ZS5waGFzZSA9PT0gJ3N0YXJ0Jykge1xuICAgICAgdGhpcy5yZW5kZXJTdGFydFNjcmVlbihzdGF0ZSwgaXNNdXRlZCk7XG4gICAgfSBlbHNlIGlmIChzdGF0ZS5waGFzZSA9PT0gJ2JpZGRpbmcnIHx8IHN0YXRlLnBoYXNlID09PSAnc29sZCcpIHtcbiAgICAgIHRoaXMucmVuZGVyQXVjdGlvblNjcmVlbihzdGF0ZSwgaXNNdXRlZCwgcm91bmRDaGFuZ2VkIHx8IHBoYXNlQ2hhbmdlZCwgYmlkQ2hhbmdlZCk7XG4gICAgfSBlbHNlIGlmIChzdGF0ZS5waGFzZSA9PT0gJ2F1dG9maWxsJykge1xuICAgICAgdGhpcy5yZW5kZXJBdXRvRmlsbFNjcmVlbihzdGF0ZSwgaXNNdXRlZCk7XG4gICAgfSBlbHNlIGlmIChzdGF0ZS5waGFzZSA9PT0gJ3Jlc3VsdCcpIHtcbiAgICAgIHRoaXMucmVuZGVyUmVzdWx0U2NyZWVuKHN0YXRlLCBpc011dGVkLCBwaGFzZUNoYW5nZWQpO1xuICAgIH1cblxuICAgIHRoaXMubGFzdFJlbmRlcmVkUGhhc2UgPSBzdGF0ZS5waGFzZTtcbiAgICB0aGlzLmxhc3RSZW5kZXJlZFJvdW5kID0gc3RhdGUucm91bmRJbmRleDtcbiAgICB0aGlzLmxhc3RSZW5kZXJlZEJpZCA9IHN0YXRlLmN1cnJlbnRCaWQ7XG4gIH1cblxuICAvKiogVXBkYXRlcyBqdXN0IHRoZSBjb3VudGRvd24gdGltZXIgZGlzcGxheSB3aXRob3V0IHJlYnVpbGRpbmcgdGhlIERPTSAqL1xuICB1cGRhdGVUaW1lckRpc3BsYXkoc3RhdGU6IE1hdGNoU3RhdGUpOiB2b2lkIHtcbiAgICBjb25zdCBlbCA9IHRoaXMucm9vdC5xdWVyeVNlbGVjdG9yPEhUTUxFbGVtZW50PignW2RhdGEtdGltZXItdmFsXScpO1xuICAgIGNvbnN0IGJhciA9IHRoaXMucm9vdC5xdWVyeVNlbGVjdG9yPEhUTUxFbGVtZW50PignW2RhdGEtdGltZXItYmFyXScpO1xuICAgIGlmIChlbCkge1xuICAgICAgY29uc3Qgc2VjcyA9IE1hdGgubWF4KDAsIE1hdGguY2VpbChzdGF0ZS50dXJuVGltZUxlZnQpKTtcbiAgICAgIGVsLnRleHRDb250ZW50ID0gYCR7c2Vjc31zYDtcbiAgICAgIGVsLmNsYXNzTGlzdC50b2dnbGUoJ3RpbWVyLXVyZ2VudCcsIHNlY3MgPD0gMyk7XG4gICAgfVxuICAgIGlmIChiYXIpIHtcbiAgICAgIGNvbnN0IHBjdCA9IE1hdGgubWF4KDAsIE1hdGgubWluKDEwMCwgKHN0YXRlLnR1cm5UaW1lTGVmdCAvIFRVUk5fVElNRVJfU0VDT05EUykgKiAxMDApKTtcbiAgICAgIGJhci5zdHlsZS53aWR0aCA9IGAke3BjdH0lYDtcbiAgICB9XG4gIH1cblxuICBwcml2YXRlIHJlbmRlclN0YXJ0U2NyZWVuKHN0YXRlOiBNYXRjaFN0YXRlLCBpc011dGVkOiBib29sZWFuKTogdm9pZCB7XG4gICAgY29uc3Qgc291bmRPbiA9ICFpc011dGVkICYmIHN0YXRlLnNldHRpbmdzLnNvdW5kRW5hYmxlZDtcbiAgICB0aGlzLnJvb3QuaW5uZXJIVE1MID0gYFxuICAgICAgPG1haW4gY2xhc3M9XCJhcHAtc2hlbGwgc3RhcnQtc2hlbGxcIj5cbiAgICAgICAgPGRpdiBjbGFzcz1cImFtYmllbnQtZ2xvd1wiIGFyaWEtaGlkZGVuPVwidHJ1ZVwiPjwvZGl2PlxuICAgICAgICA8c2VjdGlvbiBjbGFzcz1cInN0YXJ0LWZyYW1lIGdsYXNzLXBhbmVsXCI+XG4gICAgICAgICAgPGRpdiBjbGFzcz1cInN0YXJ0LWJhZGdlIG1vbm9cIj4yLVBMQVlFUiBTSEFSRUQgREVWSUNFPC9kaXY+XG4gICAgICAgICAgPGgxIGNsYXNzPVwic3RhcnQtdGl0bGUgZGlzcGxheVwiPkZPT1RCQUxMPGJyLz5BVUNUSU9OPC9oMT5cblxuICAgICAgICAgIDxkaXYgY2xhc3M9XCJzdGFydC1ydWxlc1wiPlxuICAgICAgICAgICAgPHA+RHJhZnQgYSA2LXBsYXllciBpbnRlcm5hdGlvbmFsIHNxdWFkIGZyb20gMTIgaGlkZGVuIGNhcmRzIHdpdGggYSA8c3BhbiBjbGFzcz1cInRhYnVsYXJcIj4kMjA8L3NwYW4+IGJ1ZGdldCBlYWNoLjwvcD5cbiAgICAgICAgICAgIDxwPk91dGJpZCB5b3VyIHJpdmFsIG9yIHBhc3MgXHUyMDE0IGFsd2F5cyBrZWVwIDxzcGFuIGNsYXNzPVwidGFidWxhclwiPiQxPC9zcGFuPiBwZXIgcmVtYWluaW5nIGVtcHR5IHNxdWFkIHNsb3QuPC9wPlxuICAgICAgICAgICAgPHA+Q292ZXIgR0ssIERFRiwgTUlEICZhbXA7IEZXRCB0byBhdm9pZCA8c3BhbiBjbGFzcz1cInRhYnVsYXJcIj4tNDwvc3Bhbj4gbWlzc2luZy1yb2xlIG9yIDxzcGFuIGNsYXNzPVwidGFidWxhclwiPi0zPC9zcGFuPiBleHRyYS1HSyBwZW5hbHRpZXMuPC9wPlxuICAgICAgICAgIDwvZGl2PlxuXG4gICAgICAgICAgPGRpdiBjbGFzcz1cIm5hbWUtaW5wdXRzXCI+XG4gICAgICAgICAgICA8bGFiZWwgY2xhc3M9XCJpbnB1dC1ncm91cFwiPlxuICAgICAgICAgICAgICA8c3BhbiBjbGFzcz1cImlucHV0LWxhYmVsXCI+XG4gICAgICAgICAgICAgICAgPHNwYW4gY2xhc3M9XCJwbGF5ZXItZG90IHAxLWJnXCI+PC9zcGFuPlxuICAgICAgICAgICAgICAgIDxzcGFuPlBsYXllciAxPC9zcGFuPlxuICAgICAgICAgICAgICA8L3NwYW4+XG4gICAgICAgICAgICAgIDxpbnB1dCBpZD1cInAxLW5hbWUtaW5wdXRcIiBjbGFzcz1cInBpbGwtaW5wdXQgcDEtZm9jdXNcIiB0eXBlPVwidGV4dFwiIG1heGxlbmd0aD1cIjE2XCJcbiAgICAgICAgICAgICAgICAgICAgIHZhbHVlPVwiJHtlc2NhcGVIdG1sKHN0YXRlLnNldHRpbmdzLnAxTmFtZSl9XCIgcGxhY2Vob2xkZXI9XCJQbGF5ZXIgMVwiIGF1dG9jb21wbGV0ZT1cIm9mZlwiIC8+XG4gICAgICAgICAgICA8L2xhYmVsPlxuICAgICAgICAgICAgPGxhYmVsIGNsYXNzPVwiaW5wdXQtZ3JvdXBcIj5cbiAgICAgICAgICAgICAgPHNwYW4gY2xhc3M9XCJpbnB1dC1sYWJlbFwiPlxuICAgICAgICAgICAgICAgIDxzcGFuIGNsYXNzPVwicGxheWVyLWRvdCBwMi1iZ1wiPjwvc3Bhbj5cbiAgICAgICAgICAgICAgICA8c3Bhbj5QbGF5ZXIgMjwvc3Bhbj5cbiAgICAgICAgICAgICAgPC9zcGFuPlxuICAgICAgICAgICAgICA8aW5wdXQgaWQ9XCJwMi1uYW1lLWlucHV0XCIgY2xhc3M9XCJwaWxsLWlucHV0IHAyLWZvY3VzXCIgdHlwZT1cInRleHRcIiBtYXhsZW5ndGg9XCIxNlwiXG4gICAgICAgICAgICAgICAgICAgICB2YWx1ZT1cIiR7ZXNjYXBlSHRtbChzdGF0ZS5zZXR0aW5ncy5wMk5hbWUpfVwiIHBsYWNlaG9sZGVyPVwiUGxheWVyIDJcIiBhdXRvY29tcGxldGU9XCJvZmZcIiAvPlxuICAgICAgICAgICAgPC9sYWJlbD5cbiAgICAgICAgICA8L2Rpdj5cblxuICAgICAgICAgIDxkaXYgY2xhc3M9XCJ0b2dnbGUtbGlzdFwiPlxuICAgICAgICAgICAgPGxhYmVsIGNsYXNzPVwidG9nZ2xlLXJvd1wiIGZvcj1cInRvZ2dsZS10aW1lclwiPlxuICAgICAgICAgICAgICA8c3BhbiBjbGFzcz1cInRvZ2dsZS10ZXh0XCI+VHVybiBUaW1lciAoMTVzKTwvc3Bhbj5cbiAgICAgICAgICAgICAgPHNwYW4gY2xhc3M9XCJzd2l0Y2hcIj5cbiAgICAgICAgICAgICAgICA8aW5wdXQgaWQ9XCJ0b2dnbGUtdGltZXJcIiB0eXBlPVwiY2hlY2tib3hcIiAke3N0YXRlLnNldHRpbmdzLnRpbWVyRW5hYmxlZCA/ICdjaGVja2VkJyA6ICcnfSAvPlxuICAgICAgICAgICAgICAgIDxzcGFuIGNsYXNzPVwic3dpdGNoLXRyYWNrXCI+PC9zcGFuPlxuICAgICAgICAgICAgICA8L3NwYW4+XG4gICAgICAgICAgICA8L2xhYmVsPlxuICAgICAgICAgICAgPGxhYmVsIGNsYXNzPVwidG9nZ2xlLXJvd1wiIGZvcj1cInRvZ2dsZS1zb3VuZFwiPlxuICAgICAgICAgICAgICA8c3BhbiBjbGFzcz1cInRvZ2dsZS10ZXh0XCI+U291bmQgRWZmZWN0czwvc3Bhbj5cbiAgICAgICAgICAgICAgPHNwYW4gY2xhc3M9XCJzd2l0Y2hcIj5cbiAgICAgICAgICAgICAgICA8aW5wdXQgaWQ9XCJ0b2dnbGUtc291bmRcIiB0eXBlPVwiY2hlY2tib3hcIiAke3NvdW5kT24gPyAnY2hlY2tlZCcgOiAnJ30gLz5cbiAgICAgICAgICAgICAgICA8c3BhbiBjbGFzcz1cInN3aXRjaC10cmFja1wiPjwvc3Bhbj5cbiAgICAgICAgICAgICAgPC9zcGFuPlxuICAgICAgICAgICAgPC9sYWJlbD5cbiAgICAgICAgICA8L2Rpdj5cblxuICAgICAgICAgIDxidXR0b24gaWQ9XCJidG4tc3RhcnQtYXVjdGlvblwiIGNsYXNzPVwiYnRuLXNpZ25hbCBmdWxsLXdpZHRoXCIgdHlwZT1cImJ1dHRvblwiPlxuICAgICAgICAgICAgU3RhcnQgYXVjdGlvblxuICAgICAgICAgIDwvYnV0dG9uPlxuICAgICAgICA8L3NlY3Rpb24+XG4gICAgICA8L21haW4+XG4gICAgYDtcblxuICAgIGNvbnN0IHAxSW5wdXQgPSB0aGlzLnJvb3QucXVlcnlTZWxlY3RvcjxIVE1MSW5wdXRFbGVtZW50PignI3AxLW5hbWUtaW5wdXQnKSE7XG4gICAgY29uc3QgcDJJbnB1dCA9IHRoaXMucm9vdC5xdWVyeVNlbGVjdG9yPEhUTUxJbnB1dEVsZW1lbnQ+KCcjcDItbmFtZS1pbnB1dCcpITtcbiAgICBjb25zdCB0aW1lcklucHV0ID0gdGhpcy5yb290LnF1ZXJ5U2VsZWN0b3I8SFRNTElucHV0RWxlbWVudD4oJyN0b2dnbGUtdGltZXInKSE7XG4gICAgY29uc3Qgc291bmRJbnB1dCA9IHRoaXMucm9vdC5xdWVyeVNlbGVjdG9yPEhUTUxJbnB1dEVsZW1lbnQ+KCcjdG9nZ2xlLXNvdW5kJykhO1xuICAgIGNvbnN0IHN0YXJ0QnRuID0gdGhpcy5yb290LnF1ZXJ5U2VsZWN0b3I8SFRNTEJ1dHRvbkVsZW1lbnQ+KCcjYnRuLXN0YXJ0LWF1Y3Rpb24nKSE7XG5cbiAgICBzb3VuZElucHV0LmFkZEV2ZW50TGlzdGVuZXIoJ2NoYW5nZScsICgpID0+IHtcbiAgICAgIHRoaXMuY2Iub25Ub2dnbGVTdGFydFNvdW5kKHNvdW5kSW5wdXQuY2hlY2tlZCk7XG4gICAgfSk7XG5cbiAgICBzdGFydEJ0bi5hZGRFdmVudExpc3RlbmVyKCdjbGljaycsICgpID0+IHtcbiAgICAgIHRoaXMuY2Iub25TdGFydEF1Y3Rpb24oXG4gICAgICAgIHAxSW5wdXQudmFsdWUudHJpbSgpIHx8ICdQbGF5ZXIgMScsXG4gICAgICAgIHAySW5wdXQudmFsdWUudHJpbSgpIHx8ICdQbGF5ZXIgMicsXG4gICAgICAgIHRpbWVySW5wdXQuY2hlY2tlZCxcbiAgICAgICAgc291bmRJbnB1dC5jaGVja2VkXG4gICAgICApO1xuICAgIH0pO1xuICB9XG5cbiAgcHJpdmF0ZSByZW5kZXJCdWRnZXRQYW5lbChcbiAgICBtYW5hZ2VyOiBNYW5hZ2VyU3RhdGUsXG4gICAgaXNBY3RpdmU6IGJvb2xlYW4sXG4gICAgaXNXaW5uZXJUYXJnZXQ6IGJvb2xlYW4sXG4gICAgc2hvd1RpbWVyOiBib29sZWFuLFxuICAgIHRpbWVMZWZ0OiBudW1iZXJcbiAgKTogc3RyaW5nIHtcbiAgICBjb25zdCBjb2xvckNsYXNzID0gbWFuYWdlci5pbmRleCA9PT0gMCA/ICdwMScgOiAncDInO1xuICAgIGNvbnN0IGRvdHMgPSBBcnJheS5mcm9tKHsgbGVuZ3RoOiBTUVVBRF9TSVpFIH0sIChfLCBpZHgpID0+IHtcbiAgICAgIGNvbnN0IGRyYWZ0ZWQgPSBtYW5hZ2VyLnNxdWFkW2lkeF07XG4gICAgICBpZiAoZHJhZnRlZCkge1xuICAgICAgICByZXR1cm4gYDxzcGFuIGNsYXNzPVwic3F1YWQtZG90IGZpbGxlZCAke2NvbG9yQ2xhc3N9LWZpbGxlZCBtb25vXCIgdGl0bGU9XCIke2VzY2FwZUh0bWwoZHJhZnRlZC5wbGF5ZXIubmFtZSl9ICgke2RyYWZ0ZWQucGxheWVyLnBvc2l0aW9ufSlcIj4ke3Bvc1Nob3J0KGRyYWZ0ZWQucGxheWVyLnBvc2l0aW9uKX08L3NwYW4+YDtcbiAgICAgIH1cbiAgICAgIHJldHVybiBgPHNwYW4gY2xhc3M9XCJzcXVhZC1kb3QgZW1wdHlcIiBhcmlhLWxhYmVsPVwiRW1wdHkgc2xvdFwiPjwvc3Bhbj5gO1xuICAgIH0pLmpvaW4oJycpO1xuXG4gICAgY29uc3QgdGltZXJNYXJrdXAgPVxuICAgICAgaXNBY3RpdmUgJiYgc2hvd1RpbWVyXG4gICAgICAgID8gYDxkaXYgY2xhc3M9XCJwYW5lbC10aW1lci13cmFwXCI+XG4gICAgICAgICAgICAgPHNwYW4gY2xhc3M9XCJwYW5lbC10aW1lci12YWwgbW9ubyB0YWJ1bGFyICR7TWF0aC5jZWlsKHRpbWVMZWZ0KSA8PSAzID8gJ3RpbWVyLXVyZ2VudCcgOiAnJ31cIiBkYXRhLXRpbWVyLXZhbD4ke01hdGguY2VpbCh0aW1lTGVmdCl9czwvc3Bhbj5cbiAgICAgICAgICAgICA8ZGl2IGNsYXNzPVwicGFuZWwtdGltZXItdHJhY2tcIj48ZGl2IGNsYXNzPVwicGFuZWwtdGltZXItYmFyICR7Y29sb3JDbGFzc30tYmdcIiBkYXRhLXRpbWVyLWJhciBzdHlsZT1cIndpZHRoOiR7TWF0aC5tYXgoMCwgTWF0aC5taW4oMTAwLCAodGltZUxlZnQgLyBUVVJOX1RJTUVSX1NFQ09ORFMpICogMTAwKSl9JVwiPjwvZGl2PjwvZGl2PlxuICAgICAgICAgICA8L2Rpdj5gXG4gICAgICAgIDogJyc7XG5cbiAgICByZXR1cm4gYFxuICAgICAgPGRpdiBjbGFzcz1cImJ1ZGdldC1wYW5lbCBnbGFzcy1wYW5lbCAke2NvbG9yQ2xhc3N9LXBhbmVsICR7aXNBY3RpdmUgPyAnaXMtYWN0aXZlJyA6ICcnfSAke2lzV2lubmVyVGFyZ2V0ID8gJ2lzLXdpbm5lci1wdWxzZScgOiAnJ31cIj5cbiAgICAgICAgPGRpdiBjbGFzcz1cImJ1ZGdldC10b3BcIj5cbiAgICAgICAgICA8c3BhbiBjbGFzcz1cImJ1ZGdldC1uYW1lLXdyYXBcIj5cbiAgICAgICAgICAgIDxzcGFuIGNsYXNzPVwicGxheWVyLWRvdCAke2NvbG9yQ2xhc3N9LWJnXCI+PC9zcGFuPlxuICAgICAgICAgICAgPHNwYW4gY2xhc3M9XCJidWRnZXQtbmFtZVwiPiR7ZXNjYXBlSHRtbChtYW5hZ2VyLm5hbWUpfTwvc3Bhbj5cbiAgICAgICAgICA8L3NwYW4+XG4gICAgICAgICAgJHtpc0FjdGl2ZSA/IGA8c3BhbiBjbGFzcz1cInR1cm4tcGlsbCBtb25vICR7Y29sb3JDbGFzc30tcGlsbFwiPlRVUk48L3NwYW4+YCA6ICcnfVxuICAgICAgICA8L2Rpdj5cbiAgICAgICAgPGRpdiBjbGFzcz1cImJ1ZGdldC1tb25leSB0YWJ1bGFyXCI+JCR7bWFuYWdlci5tb25leX08L2Rpdj5cbiAgICAgICAgPGRpdiBjbGFzcz1cInNxdWFkLWRvdHNcIj4ke2RvdHN9PC9kaXY+XG4gICAgICAgICR7dGltZXJNYXJrdXB9XG4gICAgICA8L2Rpdj5cbiAgICBgO1xuICB9XG5cbiAgcHJpdmF0ZSByZW5kZXJQbGF5ZXJDYXJkKFxuICAgIHBsYXllcjogUGxheWVyLFxuICAgIHJvdW5kSW5kZXg6IG51bWJlcixcbiAgICBhbmltYXRlRmxpcDogYm9vbGVhbixcbiAgICBzb2xkSW5mbzogTWF0Y2hTdGF0ZVsnbGFzdFNvbGQnXSxcbiAgICBtYW5hZ2VyczogTWF0Y2hTdGF0ZVsnbWFuYWdlcnMnXVxuICApOiBzdHJpbmcge1xuICAgIGNvbnN0IHBhbGV0dGVLZXkgPSBnZXRQYWxldHRlRm9yUm91bmQocm91bmRJbmRleCk7XG4gICAgY29uc3QgamVyc2V5TnVtID0gZ2V0SmVyc2V5TnVtYmVyKHBsYXllcik7XG4gICAgY29uc3QgaXNTb2xkID0gc29sZEluZm8gIT09IG51bGw7XG4gICAgY29uc3QgZmx5Q2xhc3MgPSBpc1NvbGRcbiAgICAgID8gc29sZEluZm8ud2lubmVySW5kZXggPT09IDBcbiAgICAgICAgPyAnY2FyZC1zb2xkIGNhcmQtZmx5LXAxJ1xuICAgICAgICA6ICdjYXJkLXNvbGQgY2FyZC1mbHktcDInXG4gICAgICA6ICcnO1xuXG4gICAgY29uc3Qgc29sZFRhZyA9IGlzU29sZFxuICAgICAgPyBgPGRpdiBjbGFzcz1cInNvbGQtdGFnIG1vbm9cIiByb2xlPVwic3RhdHVzXCIgYXJpYS1saXZlPVwicG9saXRlXCI+U09MRCB0byAke2VzY2FwZUh0bWwobWFuYWdlcnNbc29sZEluZm8ud2lubmVySW5kZXhdLm5hbWUpfSBmb3IgJCR7c29sZEluZm8ucHJpY2V9PC9kaXY+YFxuICAgICAgOiAnJztcblxuICAgIHJldHVybiBgXG4gICAgICA8ZGl2IGNsYXNzPVwiY2FyZC1zdGFnZVwiPlxuICAgICAgICA8YXJ0aWNsZSBjbGFzcz1cInBsYXllci1jYXJkIHBhbGV0dGUtJHtwYWxldHRlS2V5fSAke2FuaW1hdGVGbGlwICYmICFpc1NvbGQgPyAnY2FyZC1mbGlwLWluJyA6ICcnfSAke2ZseUNsYXNzfVwiPlxuICAgICAgICAgIDxkaXYgY2xhc3M9XCJjYXJkLWZpZWxkXCIgYXJpYS1oaWRkZW49XCJ0cnVlXCI+PC9kaXY+XG4gICAgICAgICAgPGRpdiBjbGFzcz1cImNhcmQtd2F0ZXJtYXJrIGRpc3BsYXkgdGFidWxhclwiIGFyaWEtaGlkZGVuPVwidHJ1ZVwiPiR7amVyc2V5TnVtfTwvZGl2PlxuXG4gICAgICAgICAgPGRpdiBjbGFzcz1cImNhcmQtdG9wLXJvd1wiPlxuICAgICAgICAgICAgPGRpdiBjbGFzcz1cImNhcmQtcmF0aW5nLWJsb2NrXCI+XG4gICAgICAgICAgICAgIDxkaXYgY2xhc3M9XCJjYXJkLXJhdGluZyB0YWJ1bGFyXCI+JHtwbGF5ZXIucmF0aW5nfTwvZGl2PlxuICAgICAgICAgICAgICA8ZGl2IGNsYXNzPVwiY2FyZC1wb3MgbW9ub1wiPiR7cGxheWVyLnBvc2l0aW9ufTwvZGl2PlxuICAgICAgICAgICAgPC9kaXY+XG4gICAgICAgICAgICA8ZGl2IGNsYXNzPVwiY2FyZC1uYXRpb24tYmxvY2tcIj5cbiAgICAgICAgICAgICAgPGRpdiBjbGFzcz1cImZsYWctY2lyY2xlXCI+JHtyZW5kZXJGbGFnU3ZnKHBsYXllci5uYXRpb24pfTwvZGl2PlxuICAgICAgICAgICAgICA8ZGl2IGNsYXNzPVwiY2FyZC1uYXRpb24tbmFtZVwiPiR7ZXNjYXBlSHRtbChwbGF5ZXIubmF0aW9uKX08L2Rpdj5cbiAgICAgICAgICAgIDwvZGl2PlxuICAgICAgICAgIDwvZGl2PlxuXG4gICAgICAgICAgPGRpdiBjbGFzcz1cImNhcmQtcG9ydHJhaXQtd3JhcFwiPlxuICAgICAgICAgICAgJHtyZW5kZXJQb3J0cmFpdFN2ZyhwbGF5ZXIsIHBhbGV0dGVLZXkpfVxuICAgICAgICAgIDwvZGl2PlxuXG4gICAgICAgICAgPGRpdiBjbGFzcz1cImNhcmQtaW5mby1wbGF0ZSBnbGFzcy1wbGF0ZVwiPlxuICAgICAgICAgICAgPGRpdiBjbGFzcz1cImNhcmQtcGxheWVyLW5hbWVcIj4ke2Zvcm1hdE5hbWVXaXRoU3VybmFtZUVtcGhhc2lzKHBsYXllci5uYW1lKX08L2Rpdj5cbiAgICAgICAgICAgIDxkaXYgY2xhc3M9XCJjYXJkLXBsYXllci1tZXRhXCI+XG4gICAgICAgICAgICAgIDxzcGFuIGNsYXNzPVwidGFidWxhclwiPiR7cGxheWVyLmFnZX15PC9zcGFuPlxuICAgICAgICAgICAgICA8c3BhbiBjbGFzcz1cIm1ldGEtc2VwXCI+XHUyMDIyPC9zcGFuPlxuICAgICAgICAgICAgICA8c3BhbiBjbGFzcz1cInRhYnVsYXJcIj4ke2Zvcm1hdEhlaWdodChwbGF5ZXIuaGVpZ2h0Q20pfTwvc3Bhbj5cbiAgICAgICAgICAgICAgPHNwYW4gY2xhc3M9XCJtZXRhLXNlcFwiPlx1MjAyMjwvc3Bhbj5cbiAgICAgICAgICAgICAgPHNwYW4+JHtlc2NhcGVIdG1sKHBsYXllci5jbHViKX08L3NwYW4+XG4gICAgICAgICAgICA8L2Rpdj5cbiAgICAgICAgICAgIDxkaXYgY2xhc3M9XCJjYXJkLXN0YXRzLWdyaWRcIj5cbiAgICAgICAgICAgICAgJHtyZW5kZXJDYXJkU3RhdHMocGxheWVyKX1cbiAgICAgICAgICAgIDwvZGl2PlxuICAgICAgICAgIDwvZGl2PlxuXG4gICAgICAgICAgJHtzb2xkVGFnfVxuICAgICAgICA8L2FydGljbGU+XG4gICAgICA8L2Rpdj5cbiAgICBgO1xuICB9XG5cbiAgcHJpdmF0ZSByZW5kZXJBdWN0aW9uU2NyZWVuKFxuICAgIHN0YXRlOiBNYXRjaFN0YXRlLFxuICAgIGlzTXV0ZWQ6IGJvb2xlYW4sXG4gICAgYW5pbWF0ZUZsaXA6IGJvb2xlYW4sXG4gICAgYW5pbWF0ZUJpZDogYm9vbGVhblxuICApOiB2b2lkIHtcbiAgICBjb25zdCBwbGF5ZXIgPSBnZXRDdXJyZW50UGxheWVyKHN0YXRlKTtcbiAgICBpZiAoIXBsYXllcikgcmV0dXJuO1xuXG4gICAgY29uc3QgaXNTb2xkID0gc3RhdGUucGhhc2UgPT09ICdzb2xkJztcbiAgICBjb25zdCBhY3RpdmVNZ3IgPSBzdGF0ZS5tYW5hZ2Vyc1tzdGF0ZS5hY3RpdmVQbGF5ZXJdO1xuICAgIGNvbnN0IG1heEJpZCA9IGdldE1heEJpZChhY3RpdmVNZ3IpO1xuICAgIGNvbnN0IG1pbkJpZCA9IGdldE1pbk5leHRCaWQoc3RhdGUpO1xuICAgIGNvbnN0IHN0YWdlZEJpZCA9IGdldFN0YWdlZEJpZEFtb3VudChzdGF0ZSk7XG4gICAgY29uc3QgY2FuQmlkID0gY2FuUGxhY2VCaWQoc3RhdGUsIHN0YWdlZEJpZCk7XG5cbiAgICAvLyAxMiBzZWdtZW50ZWQgbWFya2VycyAocGFzdCByb3VuZHMgc2hvdyB3aW5uZXIgY29sb3IsIGN1cnJlbnQgc2hvd3MgYWN0aXZlIHdoaXRlLCBmdXR1cmUgc3RheSBoaWRkZW4vZGltKVxuICAgIGNvbnN0IHNlZ21lbnRzID0gQXJyYXkuZnJvbSh7IGxlbmd0aDogVE9UQUxfUk9VTkRTIH0sIChfLCBpKSA9PiB7XG4gICAgICBsZXQgY2xzID0gJ3NlZy11cGNvbWluZyc7XG4gICAgICBpZiAoaSA8IHN0YXRlLnJvdW5kSW5kZXggfHwgKGkgPT09IHN0YXRlLnJvdW5kSW5kZXggJiYgaXNTb2xkKSkge1xuICAgICAgICBjb25zdCB3b25CeVAxID0gc3RhdGUubWFuYWdlcnNbMF0uc3F1YWQuc29tZSgoZCkgPT4gZC5yb3VuZCA9PT0gaSArIDEpO1xuICAgICAgICBjbHMgPSB3b25CeVAxID8gJ3NlZy1wMScgOiAnc2VnLXAyJztcbiAgICAgIH0gZWxzZSBpZiAoaSA9PT0gc3RhdGUucm91bmRJbmRleCkge1xuICAgICAgICBjbHMgPSAnc2VnLWN1cnJlbnQnO1xuICAgICAgfVxuICAgICAgcmV0dXJuIGA8c3BhbiBjbGFzcz1cInJvdW5kLXNlZyAke2Nsc31cIj48L3NwYW4+YDtcbiAgICB9KS5qb2luKCcnKTtcblxuICAgIC8vIEJpZCBicmVhZGNydW1iXG4gICAgY29uc3QgYnJlYWRjcnVtYiA9XG4gICAgICBzdGF0ZS5iaWRIaXN0b3J5Lmxlbmd0aCA+IDBcbiAgICAgICAgPyBzdGF0ZS5iaWRIaXN0b3J5XG4gICAgICAgICAgICAuc2xpY2UoLTQpXG4gICAgICAgICAgICAubWFwKFxuICAgICAgICAgICAgICAoYikgPT5cbiAgICAgICAgICAgICAgICBgPHNwYW4gY2xhc3M9XCIke2IucGxheWVySW5kZXggPT09IDAgPyAncDEtdGV4dCcgOiAncDItdGV4dCd9XCI+JHtlc2NhcGVIdG1sKHN0YXRlLm1hbmFnZXJzW2IucGxheWVySW5kZXhdLm5hbWUpfSAkJHtiLmFtb3VudH08L3NwYW4+YFxuICAgICAgICAgICAgKVxuICAgICAgICAgICAgLmpvaW4oJzxzcGFuIGNsYXNzPVwiY3J1bWItYXJyb3dcIj4gXHUyMTkyIDwvc3Bhbj4nKVxuICAgICAgICA6IGA8c3BhbiBjbGFzcz1cImNydW1iLW11dGVkXCI+JHtlc2NhcGVIdG1sKHN0YXRlLm1hbmFnZXJzW3N0YXRlLm9wZW5lckluZGV4XS5uYW1lKX0gb3BlbnMgYmlkZGluZzwvc3Bhbj5gO1xuXG4gICAgLy8gTGVhZGVyIGxpbmVcbiAgICBsZXQgbGVhZGVyTWFya3VwID0gYDxzcGFuIGNsYXNzPVwibGVhZGVyLWlkbGUgbW9ub1wiPk9QRU5JTkcgQklEIFx1MjAyMiAke2VzY2FwZUh0bWwoYWN0aXZlTWdyLm5hbWUpfSdzIFRVUk48L3NwYW4+YDtcbiAgICBpZiAoc3RhdGUuY3VycmVudExlYWRlciAhPT0gbnVsbCkge1xuICAgICAgY29uc3QgbGVhZGVyID0gc3RhdGUubWFuYWdlcnNbc3RhdGUuY3VycmVudExlYWRlcl07XG4gICAgICBjb25zdCBsQ2xhc3MgPSBzdGF0ZS5jdXJyZW50TGVhZGVyID09PSAwID8gJ3AxJyA6ICdwMic7XG4gICAgICBsZWFkZXJNYXJrdXAgPSBgXG4gICAgICAgIDxzcGFuIGNsYXNzPVwibGVhZGVyLXBpbGwgJHtsQ2xhc3N9LXBpbGwtc29mdFwiPlxuICAgICAgICAgIDxzcGFuIGNsYXNzPVwicGxheWVyLWRvdCAke2xDbGFzc30tYmdcIj48L3NwYW4+XG4gICAgICAgICAgPHNwYW4+TGVhZGluZzogPHN0cm9uZz4ke2VzY2FwZUh0bWwobGVhZGVyLm5hbWUpfTwvc3Ryb25nPjwvc3Bhbj5cbiAgICAgICAgPC9zcGFuPlxuICAgICAgYDtcbiAgICB9IGVsc2UgaWYgKHN0YXRlLnBhc3Nlc0luUm91bmQgPT09IDEpIHtcbiAgICAgIGxlYWRlck1hcmt1cCA9IGA8c3BhbiBjbGFzcz1cImxlYWRlci1pZGxlIG1vbm9cIj4ke2VzY2FwZUh0bWwoc3RhdGUubWFuYWdlcnNbc3RhdGUub3BlbmVySW5kZXhdLm5hbWUpfSBwYXNzZWQgXHUyMDIyICR7ZXNjYXBlSHRtbChhY3RpdmVNZ3IubmFtZSl9IHRvIGFjdDwvc3Bhbj5gO1xuICAgIH1cblxuICAgIGNvbnN0IGluY3JlbWVudHM6IEFycmF5PDEgfCAyIHwgNT4gPSBbMSwgMiwgNV07XG4gICAgY29uc3QgcmFpc2VDaGlwcyA9IGluY3JlbWVudHNcbiAgICAgIC5tYXAoKGluYykgPT4ge1xuICAgICAgICBjb25zdCB0YXJnZXQgPSBzdGF0ZS5jdXJyZW50QmlkICsgaW5jO1xuICAgICAgICBjb25zdCBkaXNhYmxlZCA9IHRhcmdldCA+IG1heEJpZCB8fCB0YXJnZXQgPCBtaW5CaWQ7XG4gICAgICAgIGNvbnN0IHNlbGVjdGVkID0gIWRpc2FibGVkICYmIHN0YXRlLnNlbGVjdGVkSW5jcmVtZW50ID09PSBpbmM7XG4gICAgICAgIHJldHVybiBgPGJ1dHRvbiBjbGFzcz1cInJhaXNlLWNoaXAgbW9ubyB0YWJ1bGFyICR7c2VsZWN0ZWQgPyAnaXMtc2VsZWN0ZWQnIDogJyd9XCIgdHlwZT1cImJ1dHRvblwiIGRhdGEtaW5jPVwiJHtpbmN9XCIgJHtkaXNhYmxlZCA/ICdkaXNhYmxlZCcgOiAnJ30+KyQke2luY308L2J1dHRvbj5gO1xuICAgICAgfSlcbiAgICAgIC5qb2luKCcnKTtcblxuICAgIGNvbnN0IGNvbnRyb2xzTWFya3VwID0gaXNTb2xkXG4gICAgICA/IGBcbiAgICAgICAgPGRpdiBjbGFzcz1cInNvbGQtY29udHJvbHNcIj5cbiAgICAgICAgICA8ZGl2IGNsYXNzPVwic29sZC1zdW1tYXJ5LWxpbmVcIj5cbiAgICAgICAgICAgICR7XG4gICAgICAgICAgICAgIHN0YXRlLmxhc3RTb2xkPy53YXNVbmNvbnRlc3RlZFxuICAgICAgICAgICAgICAgID8gYEJvdGggcGFzc2VkIFx1MjAxNCAke2VzY2FwZUh0bWwoc3RhdGUubWFuYWdlcnNbc3RhdGUubGFzdFNvbGQud2lubmVySW5kZXhdLm5hbWUpfSBzaWducyBmb3IgJDFgXG4gICAgICAgICAgICAgICAgOiBgJHtlc2NhcGVIdG1sKHN0YXRlLm1hbmFnZXJzW3N0YXRlLmxhc3RTb2xkIS53aW5uZXJJbmRleF0ubmFtZSl9IGFkZHMgJHtlc2NhcGVIdG1sKHBsYXllci5uYW1lKX0gKCR7cGxheWVyLnJhdGluZ30pYFxuICAgICAgICAgICAgfVxuICAgICAgICAgIDwvZGl2PlxuICAgICAgICAgIDxidXR0b24gaWQ9XCJidG4tbmV4dC1wbGF5ZXJcIiBjbGFzcz1cImJ0bi1uZXh0IGZ1bGwtd2lkdGhcIiB0eXBlPVwiYnV0dG9uXCI+XG4gICAgICAgICAgICAke3N0YXRlLnJvdW5kSW5kZXggKyAxID49IFRPVEFMX1JPVU5EUyB8fCBzdGF0ZS5tYW5hZ2Vyc1swXS5zcXVhZC5sZW5ndGggPj0gU1FVQURfU0laRSB8fCBzdGF0ZS5tYW5hZ2Vyc1sxXS5zcXVhZC5sZW5ndGggPj0gU1FVQURfU0laRSA/ICdDb250aW51ZScgOiAnTmV4dCBwbGF5ZXInfVxuICAgICAgICAgIDwvYnV0dG9uPlxuICAgICAgICA8L2Rpdj5cbiAgICAgIGBcbiAgICAgIDogYFxuICAgICAgICA8ZGl2IGNsYXNzPVwiYXVjdGlvbi1jb250cm9sc1wiPlxuICAgICAgICAgIDxkaXYgY2xhc3M9XCJyYWlzZS1yb3dcIj5cbiAgICAgICAgICAgIDxkaXYgY2xhc3M9XCJyYWlzZS1jaGlwc1wiPiR7cmFpc2VDaGlwc308L2Rpdj5cbiAgICAgICAgICAgIDxzcGFuIGNsYXNzPVwibWF4LWJpZC10YWcgbW9ubyB0YWJ1bGFyXCI+TWF4ICQke21heEJpZH08L3NwYW4+XG4gICAgICAgICAgPC9kaXY+XG4gICAgICAgICAgPGRpdiBjbGFzcz1cImFjdGlvbi1yb3dcIj5cbiAgICAgICAgICAgIDxidXR0b24gaWQ9XCJidG4tYmlkXCIgY2xhc3M9XCJidG4tc2lnbmFsXCIgdHlwZT1cImJ1dHRvblwiICR7Y2FuQmlkID8gJycgOiAnZGlzYWJsZWQnfT5cbiAgICAgICAgICAgICAgJHtjYW5CaWQgPyBgQmlkICQke3N0YWdlZEJpZH1gIDogYE1heCAkJHttYXhCaWR9YH1cbiAgICAgICAgICAgIDwvYnV0dG9uPlxuICAgICAgICAgICAgPGJ1dHRvbiBpZD1cImJ0bi1wYXNzXCIgY2xhc3M9XCJidG4tcGFzc1wiIHR5cGU9XCJidXR0b25cIj5QYXNzPC9idXR0b24+XG4gICAgICAgICAgPC9kaXY+XG4gICAgICAgIDwvZGl2PlxuICAgICAgYDtcblxuICAgIHRoaXMucm9vdC5pbm5lckhUTUwgPSBgXG4gICAgICA8bWFpbiBjbGFzcz1cImFwcC1zaGVsbCBhdWN0aW9uLXNoZWxsXCI+XG4gICAgICAgIDxkaXYgY2xhc3M9XCJhdWN0aW9uLWZyYW1lXCI+XG4gICAgICAgICAgPGRpdiBjbGFzcz1cImF1Y3Rpb24tY29sLW1haW5cIj5cbiAgICAgICAgICAgIDxoZWFkZXIgY2xhc3M9XCJhdWN0aW9uLWhlYWRlclwiPlxuICAgICAgICAgICAgICA8ZGl2IGNsYXNzPVwicm91bmQtYmxvY2tcIj5cbiAgICAgICAgICAgICAgICA8ZGl2IGNsYXNzPVwicm91bmQtY291bnRlciBtb25vIHRhYnVsYXJcIj4ke3N0YXRlLnJvdW5kSW5kZXggKyAxfSAvICR7VE9UQUxfUk9VTkRTfTwvZGl2PlxuICAgICAgICAgICAgICAgIDxkaXYgY2xhc3M9XCJyb3VuZC1zZWdtZW50c1wiIGFyaWEtbGFiZWw9XCJSb3VuZCBwcm9ncmVzc1wiPiR7c2VnbWVudHN9PC9kaXY+XG4gICAgICAgICAgICAgIDwvZGl2PlxuICAgICAgICAgICAgICA8ZGl2IGNsYXNzPVwiaGVhZGVyLWFjdGlvbnNcIj5cbiAgICAgICAgICAgICAgICA8YnV0dG9uIGlkPVwiYnRuLW9wZW4tc3F1YWRzXCIgY2xhc3M9XCJwaWxsLWJ0biBtb25vXCIgdHlwZT1cImJ1dHRvblwiPlNxdWFkczwvYnV0dG9uPlxuICAgICAgICAgICAgICAgIDxidXR0b24gaWQ9XCJidG4tbXV0ZVwiIGNsYXNzPVwiaWNvbi1idG5cIiB0eXBlPVwiYnV0dG9uXCIgYXJpYS1sYWJlbD1cIiR7aXNNdXRlZCA/ICdVbm11dGUgYXVkaW8nIDogJ011dGUgYXVkaW8nfVwiPlxuICAgICAgICAgICAgICAgICAgJHtyZW5kZXJTcGVha2VySWNvbihpc011dGVkKX1cbiAgICAgICAgICAgICAgICA8L2J1dHRvbj5cbiAgICAgICAgICAgICAgPC9kaXY+XG4gICAgICAgICAgICA8L2hlYWRlcj5cblxuICAgICAgICAgICAgPHNlY3Rpb24gY2xhc3M9XCJidWRnZXRzLXJvd1wiIGFyaWEtbGFiZWw9XCJNYW5hZ2VyIGJ1ZGdldHNcIj5cbiAgICAgICAgICAgICAgJHt0aGlzLnJlbmRlckJ1ZGdldFBhbmVsKFxuICAgICAgICAgICAgICAgIHN0YXRlLm1hbmFnZXJzWzBdLFxuICAgICAgICAgICAgICAgICFpc1NvbGQgJiYgc3RhdGUuYWN0aXZlUGxheWVyID09PSAwLFxuICAgICAgICAgICAgICAgIGlzU29sZCAmJiBzdGF0ZS5sYXN0U29sZD8ud2lubmVySW5kZXggPT09IDAsXG4gICAgICAgICAgICAgICAgc3RhdGUuc2V0dGluZ3MudGltZXJFbmFibGVkLFxuICAgICAgICAgICAgICAgIHN0YXRlLnR1cm5UaW1lTGVmdFxuICAgICAgICAgICAgICApfVxuICAgICAgICAgICAgICAke3RoaXMucmVuZGVyQnVkZ2V0UGFuZWwoXG4gICAgICAgICAgICAgICAgc3RhdGUubWFuYWdlcnNbMV0sXG4gICAgICAgICAgICAgICAgIWlzU29sZCAmJiBzdGF0ZS5hY3RpdmVQbGF5ZXIgPT09IDEsXG4gICAgICAgICAgICAgICAgaXNTb2xkICYmIHN0YXRlLmxhc3RTb2xkPy53aW5uZXJJbmRleCA9PT0gMSxcbiAgICAgICAgICAgICAgICBzdGF0ZS5zZXR0aW5ncy50aW1lckVuYWJsZWQsXG4gICAgICAgICAgICAgICAgc3RhdGUudHVyblRpbWVMZWZ0XG4gICAgICAgICAgICAgICl9XG4gICAgICAgICAgICA8L3NlY3Rpb24+XG4gICAgICAgICAgPC9kaXY+XG5cbiAgICAgICAgICA8ZGl2IGNsYXNzPVwiYXVjdGlvbi1jb2wtY2FyZFwiPlxuICAgICAgICAgICAgJHt0aGlzLnJlbmRlclBsYXllckNhcmQocGxheWVyLCBzdGF0ZS5yb3VuZEluZGV4LCBhbmltYXRlRmxpcCwgc3RhdGUubGFzdFNvbGQsIHN0YXRlLm1hbmFnZXJzKX1cbiAgICAgICAgICA8L2Rpdj5cblxuICAgICAgICAgIDxkaXYgY2xhc3M9XCJhdWN0aW9uLWNvbC1jb250cm9sc1wiPlxuICAgICAgICAgICAgPHNlY3Rpb24gY2xhc3M9XCJiaWQtc3RhdHVzLWJsb2NrXCIgYXJpYS1saXZlPVwicG9saXRlXCI+XG4gICAgICAgICAgICAgIDxkaXYgY2xhc3M9XCJjdXJyZW50LWJpZC1yb3dcIj5cbiAgICAgICAgICAgICAgICA8ZGl2IGNsYXNzPVwiY3VycmVudC1iaWQtYW1vdW50IHRhYnVsYXIgJHthbmltYXRlQmlkID8gJ2JpZC1yb2xsLXVwJyA6ICcnfVwiPlxuICAgICAgICAgICAgICAgICAgJHtzdGF0ZS5jdXJyZW50QmlkID4gMCA/IGAkJHtzdGF0ZS5jdXJyZW50QmlkfWAgOiAnJDAnfVxuICAgICAgICAgICAgICAgIDwvZGl2PlxuICAgICAgICAgICAgICAgIDxkaXYgY2xhc3M9XCJsZWFkZXItc2xvdCAke2FuaW1hdGVCaWQgPyAnbGVhZGVyLXNsaWRlJyA6ICcnfVwiPlxuICAgICAgICAgICAgICAgICAgJHtsZWFkZXJNYXJrdXB9XG4gICAgICAgICAgICAgICAgPC9kaXY+XG4gICAgICAgICAgICAgIDwvZGl2PlxuICAgICAgICAgICAgICA8ZGl2IGNsYXNzPVwiYmlkLWJyZWFkY3J1bWIgbW9ubyB0YWJ1bGFyXCI+JHticmVhZGNydW1ifTwvZGl2PlxuICAgICAgICAgICAgPC9zZWN0aW9uPlxuXG4gICAgICAgICAgICAke2NvbnRyb2xzTWFya3VwfVxuICAgICAgICAgIDwvZGl2PlxuICAgICAgICA8L2Rpdj5cblxuICAgICAgICAke3N0YXRlLnNxdWFkc0RyYXdlck9wZW4gPyB0aGlzLnJlbmRlclNxdWFkc0RyYXdlcihzdGF0ZSkgOiAnJ31cbiAgICAgIDwvbWFpbj5cbiAgICBgO1xuXG4gICAgLy8gV2lyZSBldmVudHNcbiAgICB0aGlzLnJvb3QucXVlcnlTZWxlY3RvcignI2J0bi1vcGVuLXNxdWFkcycpPy5hZGRFdmVudExpc3RlbmVyKCdjbGljaycsICgpID0+IHtcbiAgICAgIHRoaXMuY2Iub25Ub2dnbGVTcXVhZHModHJ1ZSk7XG4gICAgfSk7XG4gICAgdGhpcy5yb290LnF1ZXJ5U2VsZWN0b3IoJyNidG4tbXV0ZScpPy5hZGRFdmVudExpc3RlbmVyKCdjbGljaycsICgpID0+IHtcbiAgICAgIHRoaXMuY2Iub25Ub2dnbGVNdXRlKCk7XG4gICAgfSk7XG5cbiAgICBpZiAoaXNTb2xkKSB7XG4gICAgICB0aGlzLnJvb3QucXVlcnlTZWxlY3RvcignI2J0bi1uZXh0LXBsYXllcicpPy5hZGRFdmVudExpc3RlbmVyKCdjbGljaycsICgpID0+IHtcbiAgICAgICAgdGhpcy5jYi5vbk5leHRQbGF5ZXIoKTtcbiAgICAgIH0pO1xuICAgIH0gZWxzZSB7XG4gICAgICB0aGlzLnJvb3QucXVlcnlTZWxlY3RvckFsbDxIVE1MQnV0dG9uRWxlbWVudD4oJy5yYWlzZS1jaGlwJykuZm9yRWFjaCgoYnRuKSA9PiB7XG4gICAgICAgIGJ0bi5hZGRFdmVudExpc3RlbmVyKCdjbGljaycsICgpID0+IHtcbiAgICAgICAgICBjb25zdCBpbmMgPSBOdW1iZXIoYnRuLmRhdGFzZXQuaW5jKSBhcyAxIHwgMiB8IDU7XG4gICAgICAgICAgdGhpcy5jYi5vblNlbGVjdEluY3JlbWVudChpbmMpO1xuICAgICAgICB9KTtcbiAgICAgIH0pO1xuICAgICAgdGhpcy5yb290LnF1ZXJ5U2VsZWN0b3IoJyNidG4tYmlkJyk/LmFkZEV2ZW50TGlzdGVuZXIoJ2NsaWNrJywgKCkgPT4ge1xuICAgICAgICB0aGlzLmNiLm9uQmlkKCk7XG4gICAgICB9KTtcbiAgICAgIHRoaXMucm9vdC5xdWVyeVNlbGVjdG9yKCcjYnRuLXBhc3MnKT8uYWRkRXZlbnRMaXN0ZW5lcignY2xpY2snLCAoKSA9PiB7XG4gICAgICAgIHRoaXMuY2Iub25QYXNzKCk7XG4gICAgICB9KTtcbiAgICB9XG5cbiAgICBpZiAoc3RhdGUuc3F1YWRzRHJhd2VyT3Blbikge1xuICAgICAgdGhpcy5yb290LnF1ZXJ5U2VsZWN0b3IoJyNkcmF3ZXItYmFja2Ryb3AnKT8uYWRkRXZlbnRMaXN0ZW5lcignY2xpY2snLCAoKSA9PiB7XG4gICAgICAgIHRoaXMuY2Iub25Ub2dnbGVTcXVhZHMoZmFsc2UpO1xuICAgICAgfSk7XG4gICAgICB0aGlzLnJvb3QucXVlcnlTZWxlY3RvcignI2J0bi1jbG9zZS1zcXVhZHMnKT8uYWRkRXZlbnRMaXN0ZW5lcignY2xpY2snLCAoKSA9PiB7XG4gICAgICAgIHRoaXMuY2Iub25Ub2dnbGVTcXVhZHMoZmFsc2UpO1xuICAgICAgfSk7XG4gICAgfVxuICB9XG5cbiAgcHJpdmF0ZSByZW5kZXJTcXVhZHNEcmF3ZXIoc3RhdGU6IE1hdGNoU3RhdGUpOiBzdHJpbmcge1xuICAgIGNvbnN0IHJlbmRlckNvbCA9IChtZ3I6IE1hbmFnZXJTdGF0ZSkgPT4ge1xuICAgICAgY29uc3QgY29sb3JDbGFzcyA9IG1nci5pbmRleCA9PT0gMCA/ICdwMScgOiAncDInO1xuICAgICAgY29uc3QgbWlzc2luZyA9IGdldE1pc3NpbmdQb3NpdGlvbnMobWdyLnNxdWFkKTtcbiAgICAgIGNvbnN0IGdrQ291bnQgPSBnZXRHa0NvdW50KG1nci5zcXVhZCk7XG5cbiAgICAgIGNvbnN0IHJvd3MgPSBBcnJheS5mcm9tKHsgbGVuZ3RoOiBTUVVBRF9TSVpFIH0sIChfLCBpZHgpID0+IHtcbiAgICAgICAgY29uc3QgZCA9IG1nci5zcXVhZFtpZHhdO1xuICAgICAgICBpZiAoIWQpIHtcbiAgICAgICAgICByZXR1cm4gYDxkaXYgY2xhc3M9XCJzcXVhZC1yb3cgZW1wdHktcm93XCI+PHNwYW4gY2xhc3M9XCJtb25vIG11dGVkXCI+U2xvdCAke2lkeCArIDF9PC9zcGFuPjwvZGl2PmA7XG4gICAgICAgIH1cbiAgICAgICAgcmV0dXJuIGBcbiAgICAgICAgICA8ZGl2IGNsYXNzPVwic3F1YWQtcm93XCI+XG4gICAgICAgICAgICA8c3BhbiBjbGFzcz1cInBvcy1iYWRnZSBtb25vIHBvcy0ke2QucGxheWVyLnBvc2l0aW9uLnRvTG93ZXJDYXNlKCl9XCI+JHtkLnBsYXllci5wb3NpdGlvbn08L3NwYW4+XG4gICAgICAgICAgICA8c3BhbiBjbGFzcz1cInNxdWFkLXBsYXllci1uYW1lXCI+JHtlc2NhcGVIdG1sKGQucGxheWVyLm5hbWUpfTwvc3Bhbj5cbiAgICAgICAgICAgIDxzcGFuIGNsYXNzPVwic3F1YWQtcGxheWVyLW92ciB0YWJ1bGFyXCI+JHtkLnBsYXllci5yYXRpbmd9PC9zcGFuPlxuICAgICAgICAgICAgPHNwYW4gY2xhc3M9XCJzcXVhZC1wbGF5ZXItcHJpY2UgbW9ubyB0YWJ1bGFyXCI+JCR7ZC5wcmljZVBhaWR9PC9zcGFuPlxuICAgICAgICAgIDwvZGl2PlxuICAgICAgICBgO1xuICAgICAgfSkuam9pbignJyk7XG5cbiAgICAgIGNvbnN0IHdhcm5pbmdzOiBzdHJpbmdbXSA9IFtdO1xuICAgICAgaWYgKG1pc3NpbmcubGVuZ3RoID4gMCkge1xuICAgICAgICB3YXJuaW5ncy5wdXNoKGAtNCBpZiBtaXNzaW5nICR7bWlzc2luZy5qb2luKCcsICcpfWApO1xuICAgICAgfVxuICAgICAgaWYgKGdrQ291bnQgPiAxKSB7XG4gICAgICAgIHdhcm5pbmdzLnB1c2goYC0keyhna0NvdW50IC0gMSkgKiAzfSBleHRyYSBHS2ApO1xuICAgICAgfVxuXG4gICAgICByZXR1cm4gYFxuICAgICAgICA8ZGl2IGNsYXNzPVwic3F1YWQtY29sXCI+XG4gICAgICAgICAgPGRpdiBjbGFzcz1cInNxdWFkLWNvbC1oZWFkXCI+XG4gICAgICAgICAgICA8c3BhbiBjbGFzcz1cInBsYXllci1kb3QgJHtjb2xvckNsYXNzfS1iZ1wiPjwvc3Bhbj5cbiAgICAgICAgICAgIDxzcGFuIGNsYXNzPVwic3F1YWQtY29sLW5hbWVcIj4ke2VzY2FwZUh0bWwobWdyLm5hbWUpfTwvc3Bhbj5cbiAgICAgICAgICAgIDxzcGFuIGNsYXNzPVwic3F1YWQtY29sLWNhc2ggbW9ubyB0YWJ1bGFyXCI+JCR7bWdyLm1vbmV5fTwvc3Bhbj5cbiAgICAgICAgICA8L2Rpdj5cbiAgICAgICAgICA8ZGl2IGNsYXNzPVwic3F1YWQtcm93c1wiPiR7cm93c308L2Rpdj5cbiAgICAgICAgICA8ZGl2IGNsYXNzPVwic3F1YWQtd2FybmluZ3MgbW9ub1wiPlxuICAgICAgICAgICAgJHt3YXJuaW5ncy5sZW5ndGggPiAwID8gd2FybmluZ3MubWFwKCh3KSA9PiBgPHNwYW4gY2xhc3M9XCJ3YXJuLWNoaXBcIj4ke3d9PC9zcGFuPmApLmpvaW4oJycpIDogYDxzcGFuIGNsYXNzPVwib2stY2hpcFwiPkFsbCA0IHJvbGVzIGNvdmVyZWQ8L3NwYW4+YH1cbiAgICAgICAgICA8L2Rpdj5cbiAgICAgICAgPC9kaXY+XG4gICAgICBgO1xuICAgIH07XG5cbiAgICByZXR1cm4gYFxuICAgICAgPGRpdiBjbGFzcz1cImRyYXdlci1vdmVybGF5XCIgcm9sZT1cImRpYWxvZ1wiIGFyaWEtbW9kYWw9XCJ0cnVlXCIgYXJpYS1sYWJlbD1cIkRyYWZ0ZWQgc3F1YWRzXCI+XG4gICAgICAgIDxkaXYgaWQ9XCJkcmF3ZXItYmFja2Ryb3BcIiBjbGFzcz1cImRyYXdlci1iYWNrZHJvcFwiPjwvZGl2PlxuICAgICAgICA8c2VjdGlvbiBjbGFzcz1cInNxdWFkcy1kcmF3ZXIgZ2xhc3MtcGFuZWxcIj5cbiAgICAgICAgICA8ZGl2IGNsYXNzPVwiZHJhd2VyLWhlYWRlclwiPlxuICAgICAgICAgICAgPGgyIGNsYXNzPVwiZHJhd2VyLXRpdGxlIGRpc3BsYXlcIj5TUVVBRFM8L2gyPlxuICAgICAgICAgICAgPGJ1dHRvbiBpZD1cImJ0bi1jbG9zZS1zcXVhZHNcIiBjbGFzcz1cInBpbGwtYnRuIG1vbm9cIiB0eXBlPVwiYnV0dG9uXCI+Q2xvc2U8L2J1dHRvbj5cbiAgICAgICAgICA8L2Rpdj5cbiAgICAgICAgICA8ZGl2IGNsYXNzPVwic3F1YWRzLWNvbHVtbnNcIj5cbiAgICAgICAgICAgICR7cmVuZGVyQ29sKHN0YXRlLm1hbmFnZXJzWzBdKX1cbiAgICAgICAgICAgICR7cmVuZGVyQ29sKHN0YXRlLm1hbmFnZXJzWzFdKX1cbiAgICAgICAgICA8L2Rpdj5cbiAgICAgICAgPC9zZWN0aW9uPlxuICAgICAgPC9kaXY+XG4gICAgYDtcbiAgfVxuXG4gIHByaXZhdGUgcmVuZGVyQXV0b0ZpbGxTY3JlZW4oc3RhdGU6IE1hdGNoU3RhdGUsIGlzTXV0ZWQ6IGJvb2xlYW4pOiB2b2lkIHtcbiAgICBjb25zdCBzdW1tYXJ5ID0gc3RhdGUuYXV0b0ZpbGxTdW1tYXJ5O1xuICAgIGlmICghc3VtbWFyeSkgcmV0dXJuO1xuICAgIGNvbnN0IHJlY2lwaWVudCA9IHN0YXRlLm1hbmFnZXJzW3N1bW1hcnkucmVjaXBpZW50SW5kZXhdO1xuICAgIGNvbnN0IGZ1bGxNZ3IgPSBzdGF0ZS5tYW5hZ2Vyc1tzdW1tYXJ5LnJlY2lwaWVudEluZGV4ID09PSAwID8gMSA6IDBdO1xuICAgIGNvbnN0IGNvbG9yQ2xhc3MgPSBzdW1tYXJ5LnJlY2lwaWVudEluZGV4ID09PSAwID8gJ3AxJyA6ICdwMic7XG5cbiAgICBjb25zdCBsaXN0SXRlbXMgPSBzdW1tYXJ5LnBsYXllcnNcbiAgICAgIC5tYXAoXG4gICAgICAgIChwKSA9PiBgXG4gICAgICAgIDxkaXYgY2xhc3M9XCJhdXRvZmlsbC1yb3dcIj5cbiAgICAgICAgICA8c3BhbiBjbGFzcz1cInBvcy1iYWRnZSBtb25vIHBvcy0ke3AucG9zaXRpb24udG9Mb3dlckNhc2UoKX1cIj4ke3AucG9zaXRpb259PC9zcGFuPlxuICAgICAgICAgIDxzcGFuIGNsYXNzPVwiYXV0b2ZpbGwtbmFtZVwiPiR7ZXNjYXBlSHRtbChwLm5hbWUpfTwvc3Bhbj5cbiAgICAgICAgICA8c3BhbiBjbGFzcz1cImF1dG9maWxsLW92ciB0YWJ1bGFyXCI+JHtwLnJhdGluZ308L3NwYW4+XG4gICAgICAgICAgPHNwYW4gY2xhc3M9XCJhdXRvZmlsbC1wcmljZSBtb25vIHRhYnVsYXJcIj4kMTwvc3Bhbj5cbiAgICAgICAgPC9kaXY+YFxuICAgICAgKVxuICAgICAgLmpvaW4oJycpO1xuXG4gICAgdGhpcy5yb290LmlubmVySFRNTCA9IGBcbiAgICAgIDxtYWluIGNsYXNzPVwiYXBwLXNoZWxsIGF1dG9maWxsLXNoZWxsXCI+XG4gICAgICAgIDxzZWN0aW9uIGNsYXNzPVwiYXV0b2ZpbGwtY2FyZCBnbGFzcy1wYW5lbFwiPlxuICAgICAgICAgIDxkaXYgY2xhc3M9XCJhdXRvZmlsbC1oZWFkXCI+XG4gICAgICAgICAgICA8c3BhbiBjbGFzcz1cIm1vbm8gbXV0ZWRcIj5BVVRPLUZJTEwgUlVMRTwvc3Bhbj5cbiAgICAgICAgICAgIDxidXR0b24gaWQ9XCJidG4tbXV0ZVwiIGNsYXNzPVwiaWNvbi1idG5cIiB0eXBlPVwiYnV0dG9uXCIgYXJpYS1sYWJlbD1cIiR7aXNNdXRlZCA/ICdVbm11dGUgYXVkaW8nIDogJ011dGUgYXVkaW8nfVwiPlxuICAgICAgICAgICAgICAke3JlbmRlclNwZWFrZXJJY29uKGlzTXV0ZWQpfVxuICAgICAgICAgICAgPC9idXR0b24+XG4gICAgICAgICAgPC9kaXY+XG4gICAgICAgICAgPGgyIGNsYXNzPVwiYXV0b2ZpbGwtdGl0bGUgZGlzcGxheVwiPlNRVUFEIENPTVBMRVRFPC9oMj5cbiAgICAgICAgICA8cCBjbGFzcz1cImF1dG9maWxsLWRlc2NcIj5cbiAgICAgICAgICAgIDxzdHJvbmc+JHtlc2NhcGVIdG1sKGZ1bGxNZ3IubmFtZSl9PC9zdHJvbmc+IHJlYWNoZWQgNiBwbGF5ZXJzLlxuICAgICAgICAgICAgUmVtYWluaW5nIHBsYXllcnMgYXV0b21hdGljYWxseSBqb2luXG4gICAgICAgICAgICA8c3BhbiBjbGFzcz1cIiR7Y29sb3JDbGFzc30tdGV4dFwiPjxzdHJvbmc+JHtlc2NhcGVIdG1sKHJlY2lwaWVudC5uYW1lKX08L3N0cm9uZz48L3NwYW4+XG4gICAgICAgICAgICBmb3IgPHNwYW4gY2xhc3M9XCJ0YWJ1bGFyXCI+JDE8L3NwYW4+IGVhY2ggKDxzcGFuIGNsYXNzPVwidGFidWxhclwiPiQke3N1bW1hcnkudG90YWxDb3N0fTwvc3Bhbj4gdG90YWwpLlxuICAgICAgICAgIDwvcD5cbiAgICAgICAgICA8ZGl2IGNsYXNzPVwiYXV0b2ZpbGwtbGlzdFwiPiR7bGlzdEl0ZW1zfTwvZGl2PlxuICAgICAgICAgIDxidXR0b24gaWQ9XCJidG4tdmlldy1yZXN1bHRzXCIgY2xhc3M9XCJidG4tc2lnbmFsIGZ1bGwtd2lkdGhcIiB0eXBlPVwiYnV0dG9uXCI+XG4gICAgICAgICAgICBWaWV3IGZpbmFsIHNjb3Jlc1xuICAgICAgICAgIDwvYnV0dG9uPlxuICAgICAgICA8L3NlY3Rpb24+XG4gICAgICA8L21haW4+XG4gICAgYDtcblxuICAgIHRoaXMucm9vdC5xdWVyeVNlbGVjdG9yKCcjYnRuLW11dGUnKT8uYWRkRXZlbnRMaXN0ZW5lcignY2xpY2snLCAoKSA9PiB7XG4gICAgICB0aGlzLmNiLm9uVG9nZ2xlTXV0ZSgpO1xuICAgIH0pO1xuICAgIHRoaXMucm9vdC5xdWVyeVNlbGVjdG9yKCcjYnRuLXZpZXctcmVzdWx0cycpPy5hZGRFdmVudExpc3RlbmVyKCdjbGljaycsICgpID0+IHtcbiAgICAgIHRoaXMuY2Iub25Qcm9jZWVkRnJvbUF1dG9GaWxsKCk7XG4gICAgfSk7XG4gIH1cblxuICBwcml2YXRlIHJlbmRlclJlc3VsdFNjcmVlbihcbiAgICBzdGF0ZTogTWF0Y2hTdGF0ZSxcbiAgICBpc011dGVkOiBib29sZWFuLFxuICAgIGFuaW1hdGVDb3VudFVwOiBib29sZWFuXG4gICk6IHZvaWQge1xuICAgIGNvbnN0IHJlcyA9IHN0YXRlLnJlc3VsdHM7XG4gICAgaWYgKCFyZXMpIHJldHVybjtcblxuICAgIGNvbnN0IHdpbm5lckhlYWRsaW5lID1cbiAgICAgIHJlcy53aW5uZXJJbmRleCA9PT0gbnVsbFxuICAgICAgICA/ICdNQVRDSCBEUkFXJ1xuICAgICAgICA6IGAke2VzY2FwZUh0bWwoc3RhdGUubWFuYWdlcnNbcmVzLndpbm5lckluZGV4XS5uYW1lKS50b1VwcGVyQ2FzZSgpfSBXSU5TYDtcblxuICAgIGNvbnN0IHN1YkhlYWRsaW5lID1cbiAgICAgIHJlcy53aW5uZXJJbmRleCA9PT0gbnVsbFxuICAgICAgICA/ICdJZGVudGljYWwgc2NvcmUgYW5kIHJlbWFpbmluZyBjYXNoJ1xuICAgICAgICA6IHJlcy53b25CeVRpZUJyZWFrZXJcbiAgICAgICAgICA/ICdEZWNpZGVkIGJ5IENhc2ggVGllLUJyZWFrZXInXG4gICAgICAgICAgOiAnRmluYWwgU3F1YWQgRXZhbHVhdGlvbic7XG5cbiAgICBjb25zdCByZW5kZXJUZWFtQ2FyZCA9IChpZHg6IDAgfCAxKSA9PiB7XG4gICAgICBjb25zdCBtZ3IgPSBzdGF0ZS5tYW5hZ2Vyc1tpZHhdO1xuICAgICAgY29uc3QgYiA9IHJlcy5icmVha2Rvd25zW2lkeF07XG4gICAgICBjb25zdCBjb2xvckNsYXNzID0gaWR4ID09PSAwID8gJ3AxJyA6ICdwMic7XG4gICAgICBjb25zdCBpc1dpbm5lciA9IHJlcy53aW5uZXJJbmRleCA9PT0gaWR4O1xuXG4gICAgICBjb25zdCBtaXNzaW5nTGFiZWwgPVxuICAgICAgICBiLm1pc3NpbmdQb3NpdGlvbnMubGVuZ3RoID4gMFxuICAgICAgICAgID8gYC0ke2IubWlzc2luZ1BlbmFsdHl9ICgke2IubWlzc2luZ1Bvc2l0aW9ucy5qb2luKCcsICcpfSlgXG4gICAgICAgICAgOiAnMCc7XG5cbiAgICAgIGNvbnN0IGV4dHJhR2tMYWJlbCA9XG4gICAgICAgIGIuZXh0cmFHa0NvdW50ID4gMCA/IGAtJHtiLmV4dHJhR2tQZW5hbHR5fSAoJHtiLmdrQ291bnR9IEdLcylgIDogJzAnO1xuXG4gICAgICBjb25zdCBzcXVhZE1pbmkgPSBtZ3Iuc3F1YWRcbiAgICAgICAgLm1hcChcbiAgICAgICAgICAoZCkgPT4gYFxuICAgICAgICAgIDxkaXYgY2xhc3M9XCJyZXMtc3F1YWQtcm93XCI+XG4gICAgICAgICAgICA8c3BhbiBjbGFzcz1cInBvcy1iYWRnZSBtb25vIHBvcy0ke2QucGxheWVyLnBvc2l0aW9uLnRvTG93ZXJDYXNlKCl9XCI+JHtkLnBsYXllci5wb3NpdGlvbn08L3NwYW4+XG4gICAgICAgICAgICA8c3BhbiBjbGFzcz1cInJlcy1zcXVhZC1uYW1lXCI+JHtlc2NhcGVIdG1sKGQucGxheWVyLm5hbWUpfTwvc3Bhbj5cbiAgICAgICAgICAgIDxzcGFuIGNsYXNzPVwicmVzLXNxdWFkLW92ciB0YWJ1bGFyXCI+JHtkLnBsYXllci5yYXRpbmd9PC9zcGFuPlxuICAgICAgICAgICAgPHNwYW4gY2xhc3M9XCJyZXMtc3F1YWQtY29zdCBtb25vIHRhYnVsYXJcIj4kJHtkLnByaWNlUGFpZH08L3NwYW4+XG4gICAgICAgICAgPC9kaXY+YFxuICAgICAgICApXG4gICAgICAgIC5qb2luKCcnKTtcblxuICAgICAgcmV0dXJuIGBcbiAgICAgICAgPGFydGljbGUgY2xhc3M9XCJyZXN1bHQtdGVhbS1jYXJkIGdsYXNzLXBhbmVsICR7Y29sb3JDbGFzc30tcmVzdWx0ICR7aXNXaW5uZXIgPyAnaXMtd2lubmVyJyA6ICcnfVwiPlxuICAgICAgICAgIDxkaXYgY2xhc3M9XCJyZXMtdGVhbS1oZWFkXCI+XG4gICAgICAgICAgICA8c3BhbiBjbGFzcz1cInBsYXllci1kb3QgJHtjb2xvckNsYXNzfS1iZ1wiPjwvc3Bhbj5cbiAgICAgICAgICAgIDxzcGFuIGNsYXNzPVwicmVzLXRlYW0tbmFtZVwiPiR7ZXNjYXBlSHRtbChtZ3IubmFtZSl9PC9zcGFuPlxuICAgICAgICAgICAgJHtpc1dpbm5lciA/IGA8c3BhbiBjbGFzcz1cIndpbm5lci1jaGlwIG1vbm8gJHtjb2xvckNsYXNzfS1waWxsXCI+V0lOTkVSPC9zcGFuPmAgOiAnJ31cbiAgICAgICAgICA8L2Rpdj5cbiAgICAgICAgICA8ZGl2IGNsYXNzPVwicmVzLWZpbmFsLXNjb3JlIHRhYnVsYXJcIiBkYXRhLXNjb3JlLXRhcmdldD1cIiR7Yi5maW5hbFNjb3JlLnRvRml4ZWQoMil9XCIgZGF0YS1zY29yZS1pZHg9XCIke2lkeH1cIj5cbiAgICAgICAgICAgICR7YW5pbWF0ZUNvdW50VXAgPyAnMC4wMCcgOiBiLmZpbmFsU2NvcmUudG9GaXhlZCgyKX1cbiAgICAgICAgICA8L2Rpdj5cbiAgICAgICAgICA8ZGl2IGNsYXNzPVwicmVzLWJyZWFrZG93blwiPlxuICAgICAgICAgICAgPGRpdiBjbGFzcz1cInJlcy1saW5lXCI+XG4gICAgICAgICAgICAgIDxzcGFuPkF2ZyBSYXRpbmcgKDYpPC9zcGFuPlxuICAgICAgICAgICAgICA8c3BhbiBjbGFzcz1cInRhYnVsYXJcIj4ke2IuYXZlcmFnZVJhdGluZy50b0ZpeGVkKDIpfTwvc3Bhbj5cbiAgICAgICAgICAgIDwvZGl2PlxuICAgICAgICAgICAgPGRpdiBjbGFzcz1cInJlcy1saW5lICR7Yi5taXNzaW5nUGVuYWx0eSA+IDAgPyAncmVzLXBlbmFsdHknIDogJyd9XCI+XG4gICAgICAgICAgICAgIDxzcGFuPk1pc3NpbmcgUm9sZXM8L3NwYW4+XG4gICAgICAgICAgICAgIDxzcGFuIGNsYXNzPVwidGFidWxhclwiPiR7bWlzc2luZ0xhYmVsfTwvc3Bhbj5cbiAgICAgICAgICAgIDwvZGl2PlxuICAgICAgICAgICAgPGRpdiBjbGFzcz1cInJlcy1saW5lICR7Yi5leHRyYUdrUGVuYWx0eSA+IDAgPyAncmVzLXBlbmFsdHknIDogJyd9XCI+XG4gICAgICAgICAgICAgIDxzcGFuPkV4dHJhIEdLPC9zcGFuPlxuICAgICAgICAgICAgICA8c3BhbiBjbGFzcz1cInRhYnVsYXJcIj4ke2V4dHJhR2tMYWJlbH08L3NwYW4+XG4gICAgICAgICAgICA8L2Rpdj5cbiAgICAgICAgICAgIDxkaXYgY2xhc3M9XCJyZXMtbGluZSByZXMtY2FzaFwiPlxuICAgICAgICAgICAgICA8c3Bhbj5Nb25leSBMZWZ0PC9zcGFuPlxuICAgICAgICAgICAgICA8c3BhbiBjbGFzcz1cIm1vbm8gdGFidWxhclwiPiQke2IubW9uZXlMZWZ0fTwvc3Bhbj5cbiAgICAgICAgICAgIDwvZGl2PlxuICAgICAgICAgIDwvZGl2PlxuICAgICAgICAgIDxkaXYgY2xhc3M9XCJyZXMtc3F1YWQtbGlzdFwiPiR7c3F1YWRNaW5pfTwvZGl2PlxuICAgICAgICA8L2FydGljbGU+XG4gICAgICBgO1xuICAgIH07XG5cbiAgICBjb25zdCBhd2FyZHNNYXJrdXAgPSByZXMuYXdhcmRzXG4gICAgICAubWFwKChhKSA9PiB7XG4gICAgICAgIGNvbnN0IGRvdENsYXNzID1cbiAgICAgICAgICBhLm1hbmFnZXJJbmRleCA9PT0gMCA/ICdwMS1iZycgOiBhLm1hbmFnZXJJbmRleCA9PT0gMSA/ICdwMi1iZycgOiAnbmV1dHJhbC1kb3QnO1xuICAgICAgICByZXR1cm4gYFxuICAgICAgICAgIDxkaXYgY2xhc3M9XCJhd2FyZC1jYXJkIGdsYXNzLXBhbmVsXCI+XG4gICAgICAgICAgICA8ZGl2IGNsYXNzPVwiYXdhcmQta2lja2VyIG1vbm9cIj5cbiAgICAgICAgICAgICAgPHNwYW4gY2xhc3M9XCJwbGF5ZXItZG90ICR7ZG90Q2xhc3N9XCI+PC9zcGFuPlxuICAgICAgICAgICAgICA8c3Bhbj4ke2VzY2FwZUh0bWwoYS50aXRsZSl9PC9zcGFuPlxuICAgICAgICAgICAgPC9kaXY+XG4gICAgICAgICAgICA8ZGl2IGNsYXNzPVwiYXdhcmQtc3ViXCI+JHtlc2NhcGVIdG1sKGEuc3VidGl0bGUpfTwvZGl2PlxuICAgICAgICAgICAgPGRpdiBjbGFzcz1cImF3YXJkLWRldGFpbFwiPiR7ZXNjYXBlSHRtbChhLmRldGFpbCl9PC9kaXY+XG4gICAgICAgICAgPC9kaXY+XG4gICAgICAgIGA7XG4gICAgICB9KVxuICAgICAgLmpvaW4oJycpO1xuXG4gICAgdGhpcy5yb290LmlubmVySFRNTCA9IGBcbiAgICAgIDxtYWluIGNsYXNzPVwiYXBwLXNoZWxsIHJlc3VsdC1zaGVsbFwiPlxuICAgICAgICA8ZGl2IGNsYXNzPVwicmVzdWx0LWZyYW1lXCI+XG4gICAgICAgICAgPGhlYWRlciBjbGFzcz1cInJlc3VsdC1oZWFkZXJcIj5cbiAgICAgICAgICAgIDxkaXY+XG4gICAgICAgICAgICAgIDxkaXYgY2xhc3M9XCJyZXN1bHQta2lja2VyIG1vbm9cIj4ke3N1YkhlYWRsaW5lfTwvZGl2PlxuICAgICAgICAgICAgICA8aDEgY2xhc3M9XCJyZXN1bHQtdGl0bGUgZGlzcGxheSAke3Jlcy53aW5uZXJJbmRleCA9PT0gMCA/ICdwMS10ZXh0JyA6IHJlcy53aW5uZXJJbmRleCA9PT0gMSA/ICdwMi10ZXh0JyA6ICcnfVwiPiR7d2lubmVySGVhZGxpbmV9PC9oMT5cbiAgICAgICAgICAgIDwvZGl2PlxuICAgICAgICAgICAgPGJ1dHRvbiBpZD1cImJ0bi1tdXRlXCIgY2xhc3M9XCJpY29uLWJ0blwiIHR5cGU9XCJidXR0b25cIiBhcmlhLWxhYmVsPVwiJHtpc011dGVkID8gJ1VubXV0ZSBhdWRpbycgOiAnTXV0ZSBhdWRpbyd9XCI+XG4gICAgICAgICAgICAgICR7cmVuZGVyU3BlYWtlckljb24oaXNNdXRlZCl9XG4gICAgICAgICAgICA8L2J1dHRvbj5cbiAgICAgICAgICA8L2hlYWRlcj5cblxuICAgICAgICAgIDxzZWN0aW9uIGNsYXNzPVwicmVzdWx0LWNvbHVtbnNcIj5cbiAgICAgICAgICAgICR7cmVuZGVyVGVhbUNhcmQoMCl9XG4gICAgICAgICAgICAke3JlbmRlclRlYW1DYXJkKDEpfVxuICAgICAgICAgIDwvc2VjdGlvbj5cblxuICAgICAgICAgIDxzZWN0aW9uIGNsYXNzPVwiYXdhcmRzLXN0cmlwXCIgYXJpYS1sYWJlbD1cIk1hdGNoIGF3YXJkc1wiPlxuICAgICAgICAgICAgJHthd2FyZHNNYXJrdXB9XG4gICAgICAgICAgPC9zZWN0aW9uPlxuXG4gICAgICAgICAgPGRpdiBjbGFzcz1cInJlc3VsdC1mb290ZXJcIj5cbiAgICAgICAgICAgIDxidXR0b24gaWQ9XCJidG4tcGxheS1hZ2FpblwiIGNsYXNzPVwiYnRuLXNpZ25hbCBmdWxsLXdpZHRoXCIgdHlwZT1cImJ1dHRvblwiPlxuICAgICAgICAgICAgICBQbGF5IGFnYWluXG4gICAgICAgICAgICA8L2J1dHRvbj5cbiAgICAgICAgICA8L2Rpdj5cbiAgICAgICAgPC9kaXY+XG4gICAgICA8L21haW4+XG4gICAgYDtcblxuICAgIHRoaXMucm9vdC5xdWVyeVNlbGVjdG9yKCcjYnRuLW11dGUnKT8uYWRkRXZlbnRMaXN0ZW5lcignY2xpY2snLCAoKSA9PiB7XG4gICAgICB0aGlzLmNiLm9uVG9nZ2xlTXV0ZSgpO1xuICAgIH0pO1xuICAgIHRoaXMucm9vdC5xdWVyeVNlbGVjdG9yKCcjYnRuLXBsYXktYWdhaW4nKT8uYWRkRXZlbnRMaXN0ZW5lcignY2xpY2snLCAoKSA9PiB7XG4gICAgICB0aGlzLmNiLm9uUGxheUFnYWluKCk7XG4gICAgfSk7XG5cbiAgICBpZiAoYW5pbWF0ZUNvdW50VXApIHtcbiAgICAgIHRoaXMuYW5pbWF0ZVNjb3JlQ291bnRVcCgpO1xuICAgIH1cbiAgfVxuXG4gIHByaXZhdGUgYW5pbWF0ZVNjb3JlQ291bnRVcCgpOiB2b2lkIHtcbiAgICBjb25zdCByZWR1Y2VkID0gd2luZG93Lm1hdGNoTWVkaWE/LignKHByZWZlcnMtcmVkdWNlZC1tb3Rpb246IHJlZHVjZSknKS5tYXRjaGVzO1xuICAgIGNvbnN0IGVscyA9IEFycmF5LmZyb20odGhpcy5yb290LnF1ZXJ5U2VsZWN0b3JBbGw8SFRNTEVsZW1lbnQ+KCdbZGF0YS1zY29yZS10YXJnZXRdJykpO1xuICAgIGlmIChyZWR1Y2VkIHx8IGVscy5sZW5ndGggPT09IDApIHtcbiAgICAgIGVscy5mb3JFYWNoKChlbCkgPT4ge1xuICAgICAgICBlbC50ZXh0Q29udGVudCA9IGVsLmRhdGFzZXQuc2NvcmVUYXJnZXQgPz8gJzAuMDAnO1xuICAgICAgfSk7XG4gICAgICByZXR1cm47XG4gICAgfVxuXG4gICAgY29uc3QgZHVyYXRpb24gPSAxMjAwO1xuICAgIGNvbnN0IHN0YXJ0ID0gcGVyZm9ybWFuY2Uubm93KCk7XG4gICAgY29uc3QgdGFyZ2V0cyA9IGVscy5tYXAoKGVsKSA9PiBOdW1iZXIoZWwuZGF0YXNldC5zY29yZVRhcmdldCA/PyAnMCcpKTtcblxuICAgIGNvbnN0IHN0ZXAgPSAobm93OiBudW1iZXIpID0+IHtcbiAgICAgIGNvbnN0IHQgPSBNYXRoLm1pbigxLCAobm93IC0gc3RhcnQpIC8gZHVyYXRpb24pO1xuICAgICAgLy8gRWFzZSBvdXQgY3ViaWNcbiAgICAgIGNvbnN0IGVhc2VkID0gMSAtIE1hdGgucG93KDEgLSB0LCAzKTtcbiAgICAgIGVscy5mb3JFYWNoKChlbCwgaSkgPT4ge1xuICAgICAgICBlbC50ZXh0Q29udGVudCA9ICh0YXJnZXRzW2ldICogZWFzZWQpLnRvRml4ZWQoMik7XG4gICAgICB9KTtcbiAgICAgIGlmICh0IDwgMSkge1xuICAgICAgICB0aGlzLnJlc3VsdEFuaW1SYWYgPSByZXF1ZXN0QW5pbWF0aW9uRnJhbWUoc3RlcCk7XG4gICAgICB9IGVsc2Uge1xuICAgICAgICB0aGlzLnJlc3VsdEFuaW1SYWYgPSAwO1xuICAgICAgfVxuICAgIH07XG4gICAgdGhpcy5yZXN1bHRBbmltUmFmID0gcmVxdWVzdEFuaW1hdGlvbkZyYW1lKHN0ZXApO1xuICB9XG59XG5cbmV4cG9ydCB7IEFMTF9QT1NJVElPTlMgfTtcbiIsICJpbXBvcnQgeyBBdWN0aW9uQXVkaW8gfSBmcm9tICcuL2F1ZGlvJztcbmltcG9ydCB7XG4gIGFkdmFuY2VBZnRlclNvbGQsXG4gIGNyZWF0ZUluaXRpYWxTdGF0ZSxcbiAgcGFzc1R1cm4sXG4gIHBsYWNlQmlkLFxuICBwcm9jZWVkRnJvbUF1dG9GaWxsLFxuICBzdGFydE5ld01hdGNoLFxufSBmcm9tICcuL2VuZ2luZSc7XG5pbXBvcnQgdHlwZSB7IEdhbWVIYW5kbGUsIE1hdGNoU3RhdGUgfSBmcm9tICcuL3R5cGVzJztcbmltcG9ydCB7IEF1Y3Rpb25VSSB9IGZyb20gJy4vdWknO1xuXG5jb25zdCBhcHBSb290ID0gZG9jdW1lbnQuZ2V0RWxlbWVudEJ5SWQoJ2FwcCcpO1xuaWYgKCFhcHBSb290KSB7XG4gIHRocm93IG5ldyBFcnJvcignTWlzc2luZyAjYXBwIG1vdW50IGNvbnRhaW5lcicpO1xufVxuXG5jb25zdCBzdGF0ZTogTWF0Y2hTdGF0ZSA9IGNyZWF0ZUluaXRpYWxTdGF0ZSgpO1xuY29uc3QgYXVkaW8gPSBuZXcgQXVjdGlvbkF1ZGlvKCk7XG5sZXQgcGF1c2VkID0gZmFsc2U7XG5sZXQgbGFzdEZyYW1lVGltZSA9IHBlcmZvcm1hbmNlLm5vdygpO1xubGV0IGxhc3RUaWNrU2Vjb25kID0gLTE7XG5cbmNvbnN0IHVpID0gbmV3IEF1Y3Rpb25VSShhcHBSb290LCB7XG4gIG9uU3RhcnRBdWN0aW9uKHAxTmFtZSwgcDJOYW1lLCB0aW1lciwgc291bmQpIHtcbiAgICBhdWRpby5zZXRNdXRlZCghc291bmQpO1xuICAgIGlmIChzb3VuZCkge1xuICAgICAgYXVkaW8udW5sb2NrQW5kU3RhcnRCZ20oKTtcbiAgICAgIGF1ZGlvLnBsYXlDYXJkRmxpcCgpO1xuICAgIH1cbiAgICBzdGFydE5ld01hdGNoKHN0YXRlLCB7XG4gICAgICBwMU5hbWUsXG4gICAgICBwMk5hbWUsXG4gICAgICB0aW1lckVuYWJsZWQ6IHRpbWVyLFxuICAgICAgc291bmRFbmFibGVkOiBzb3VuZCxcbiAgICB9KTtcbiAgICBsYXN0VGlja1NlY29uZCA9IC0xO1xuICAgIHJlbmRlckFsbCgpO1xuICB9LFxuXG4gIG9uU2VsZWN0SW5jcmVtZW50KGluYykge1xuICAgIGF1ZGlvLnVubG9ja0FuZFN0YXJ0QmdtKCk7XG4gICAgYXVkaW8ucGxheVVpVGFwKCk7XG4gICAgc3RhdGUuc2VsZWN0ZWRJbmNyZW1lbnQgPSBpbmM7XG4gICAgcmVuZGVyQWxsKCk7XG4gIH0sXG5cbiAgb25CaWQoKSB7XG4gICAgYXVkaW8udW5sb2NrQW5kU3RhcnRCZ20oKTtcbiAgICBpZiAocGxhY2VCaWQoc3RhdGUpKSB7XG4gICAgICBhdWRpby5wbGF5QmlkVGljayhzdGF0ZS5jdXJyZW50QmlkKTtcbiAgICAgIGlmIChuYXZpZ2F0b3IudmlicmF0ZSkgbmF2aWdhdG9yLnZpYnJhdGUoMTIpO1xuICAgICAgbGFzdFRpY2tTZWNvbmQgPSAtMTtcbiAgICAgIHJlbmRlckFsbCgpO1xuICAgIH1cbiAgfSxcblxuICBvblBhc3MoKSB7XG4gICAgYXVkaW8udW5sb2NrQW5kU3RhcnRCZ20oKTtcbiAgICBjb25zdCBvdXRjb21lID0gcGFzc1R1cm4oc3RhdGUpO1xuICAgIGlmIChvdXRjb21lID09PSAnc29sZCcpIHtcbiAgICAgIGF1ZGlvLnBsYXlTb2xkR2F2ZWwoKTtcbiAgICAgIGlmIChuYXZpZ2F0b3IudmlicmF0ZSkgbmF2aWdhdG9yLnZpYnJhdGUoWzE4LCAzMCwgMThdKTtcbiAgICB9IGVsc2UgaWYgKG91dGNvbWUgPT09ICdwYXNzZWQnKSB7XG4gICAgICBhdWRpby5wbGF5UGFzcygpO1xuICAgIH1cbiAgICBsYXN0VGlja1NlY29uZCA9IC0xO1xuICAgIHJlbmRlckFsbCgpO1xuICB9LFxuXG4gIG9uTmV4dFBsYXllcigpIHtcbiAgICBhdWRpby51bmxvY2tBbmRTdGFydEJnbSgpO1xuICAgIGFkdmFuY2VBZnRlclNvbGQoc3RhdGUpO1xuICAgIGlmIChzdGF0ZS5waGFzZSA9PT0gJ3Jlc3VsdCcpIHtcbiAgICAgIGF1ZGlvLnBsYXlNYXRjaEVuZCgpO1xuICAgIH0gZWxzZSBpZiAoc3RhdGUucGhhc2UgPT09ICdiaWRkaW5nJykge1xuICAgICAgYXVkaW8ucGxheUNhcmRGbGlwKCk7XG4gICAgfSBlbHNlIHtcbiAgICAgIGF1ZGlvLnBsYXlVaVRhcCgpO1xuICAgIH1cbiAgICBsYXN0VGlja1NlY29uZCA9IC0xO1xuICAgIHJlbmRlckFsbCgpO1xuICB9LFxuXG4gIG9uUHJvY2VlZEZyb21BdXRvRmlsbCgpIHtcbiAgICBhdWRpby51bmxvY2tBbmRTdGFydEJnbSgpO1xuICAgIHByb2NlZWRGcm9tQXV0b0ZpbGwoc3RhdGUpO1xuICAgIGF1ZGlvLnBsYXlNYXRjaEVuZCgpO1xuICAgIHJlbmRlckFsbCgpO1xuICB9LFxuXG4gIG9uVG9nZ2xlU3F1YWRzKG9wZW4pIHtcbiAgICBhdWRpby51bmxvY2tBbmRTdGFydEJnbSgpO1xuICAgIGF1ZGlvLnBsYXlVaVRhcCgpO1xuICAgIHN0YXRlLnNxdWFkc0RyYXdlck9wZW4gPSBvcGVuO1xuICAgIHJlbmRlckFsbCgpO1xuICB9LFxuXG4gIG9uVG9nZ2xlTXV0ZSgpIHtcbiAgICBjb25zdCBtdXRlZCA9IGF1ZGlvLnRvZ2dsZU11dGUoKTtcbiAgICBzdGF0ZS5zZXR0aW5ncy5zb3VuZEVuYWJsZWQgPSAhbXV0ZWQ7XG4gICAgcmVuZGVyQWxsKCk7XG4gIH0sXG5cbiAgb25QbGF5QWdhaW4oKSB7XG4gICAgYXVkaW8udW5sb2NrQW5kU3RhcnRCZ20oKTtcbiAgICBhdWRpby5wbGF5Q2FyZEZsaXAoKTtcbiAgICBzdGFydE5ld01hdGNoKHN0YXRlKTtcbiAgICBsYXN0VGlja1NlY29uZCA9IC0xO1xuICAgIHJlbmRlckFsbCgpO1xuICB9LFxuXG4gIG9uVG9nZ2xlU3RhcnRTb3VuZChlbmFibGVkKSB7XG4gICAgc3RhdGUuc2V0dGluZ3Muc291bmRFbmFibGVkID0gZW5hYmxlZDtcbiAgICBhdWRpby5zZXRNdXRlZCghZW5hYmxlZCk7XG4gIH0sXG59KTtcblxuZnVuY3Rpb24gc3luY1dpbmRvd0dhbWVTdGF0ZSgpOiB2b2lkIHtcbiAgY29uc3Qgc2NyZWVuOiAndGl0bGUnIHwgJ3BsYXlpbmcnIHwgJ2dhbWVvdmVyJyA9XG4gICAgc3RhdGUucGhhc2UgPT09ICdzdGFydCdcbiAgICAgID8gJ3RpdGxlJ1xuICAgICAgOiBzdGF0ZS5waGFzZSA9PT0gJ3Jlc3VsdCdcbiAgICAgICAgPyAnZ2FtZW92ZXInXG4gICAgICAgIDogJ3BsYXlpbmcnO1xuXG4gIGNvbnN0IHNjb3JlID1cbiAgICBzdGF0ZS5yZXN1bHRzICE9PSBudWxsXG4gICAgICA/IE1hdGgucm91bmQoXG4gICAgICAgICAgTWF0aC5tYXgoXG4gICAgICAgICAgICBzdGF0ZS5yZXN1bHRzLmJyZWFrZG93bnNbMF0uZmluYWxTY29yZSxcbiAgICAgICAgICAgIHN0YXRlLnJlc3VsdHMuYnJlYWtkb3duc1sxXS5maW5hbFNjb3JlXG4gICAgICAgICAgKSAqIDEwMFxuICAgICAgICApIC8gMTAwXG4gICAgICA6IHN0YXRlLm1hbmFnZXJzWzBdLnNxdWFkLmxlbmd0aCArIHN0YXRlLm1hbmFnZXJzWzFdLnNxdWFkLmxlbmd0aDtcblxuICBoYW5kbGUuc3RhdGUgPSB7XG4gICAgc2NyZWVuLFxuICAgIHBoYXNlOiBzdGF0ZS5waGFzZSxcbiAgICBzY29yZSxcbiAgICBsaXZlczogNiAtIHN0YXRlLm1hbmFnZXJzW3N0YXRlLmFjdGl2ZVBsYXllcl0uc3F1YWQubGVuZ3RoLFxuICAgIHJvdW5kOiBzdGF0ZS5yb3VuZEluZGV4ICsgMSxcbiAgICBjdXJyZW50QmlkOiBzdGF0ZS5jdXJyZW50QmlkLFxuICAgIGFjdGl2ZVBsYXllcjogc3RhdGUuYWN0aXZlUGxheWVyLFxuICAgIHAxTW9uZXk6IHN0YXRlLm1hbmFnZXJzWzBdLm1vbmV5LFxuICAgIHAyTW9uZXk6IHN0YXRlLm1hbmFnZXJzWzFdLm1vbmV5LFxuICAgIHAxQ291bnQ6IHN0YXRlLm1hbmFnZXJzWzBdLnNxdWFkLmxlbmd0aCxcbiAgICBwMkNvdW50OiBzdGF0ZS5tYW5hZ2Vyc1sxXS5zcXVhZC5sZW5ndGgsXG4gICAgcGxheWVyOiB7XG4gICAgICB4OiBzdGF0ZS5hY3RpdmVQbGF5ZXIsXG4gICAgICB5OiBzdGF0ZS5yb3VuZEluZGV4LFxuICAgICAgbmFtZTogc3RhdGUubWFuYWdlcnNbc3RhdGUuYWN0aXZlUGxheWVyXS5uYW1lLFxuICAgIH0sXG4gIH07XG59XG5cbmZ1bmN0aW9uIHJlbmRlckFsbCgpOiB2b2lkIHtcbiAgdWkucmVuZGVyKHN0YXRlLCBhdWRpby5pc011dGVkKCkpO1xuICBzeW5jV2luZG93R2FtZVN0YXRlKCk7XG59XG5cbmZ1bmN0aW9uIHN0ZXBTaW11bGF0aW9uKGR0OiBudW1iZXIpOiB2b2lkIHtcbiAgaWYgKHBhdXNlZCkgcmV0dXJuO1xuICBpZiAoXG4gICAgc3RhdGUucGhhc2UgPT09ICdiaWRkaW5nJyAmJlxuICAgIHN0YXRlLnNldHRpbmdzLnRpbWVyRW5hYmxlZCAmJlxuICAgICFzdGF0ZS5zcXVhZHNEcmF3ZXJPcGVuXG4gICkge1xuICAgIHN0YXRlLnR1cm5UaW1lTGVmdCA9IE1hdGgubWF4KDAsIHN0YXRlLnR1cm5UaW1lTGVmdCAtIGR0KTtcbiAgICBjb25zdCBjZWlsU2VjID0gTWF0aC5jZWlsKHN0YXRlLnR1cm5UaW1lTGVmdCk7XG4gICAgaWYgKGNlaWxTZWMgPD0gMyAmJiBjZWlsU2VjID4gMCAmJiBjZWlsU2VjICE9PSBsYXN0VGlja1NlY29uZCkge1xuICAgICAgbGFzdFRpY2tTZWNvbmQgPSBjZWlsU2VjO1xuICAgICAgYXVkaW8ucGxheVRpbWVyVGljaygpO1xuICAgIH1cbiAgICB1aS51cGRhdGVUaW1lckRpc3BsYXkoc3RhdGUpO1xuICAgIGlmIChzdGF0ZS50dXJuVGltZUxlZnQgPD0gMCkge1xuICAgICAgY29uc3Qgb3V0Y29tZSA9IHBhc3NUdXJuKHN0YXRlKTtcbiAgICAgIGlmIChvdXRjb21lID09PSAnc29sZCcpIHtcbiAgICAgICAgYXVkaW8ucGxheVNvbGRHYXZlbCgpO1xuICAgICAgfSBlbHNlIGlmIChvdXRjb21lID09PSAncGFzc2VkJykge1xuICAgICAgICBhdWRpby5wbGF5UGFzcygpO1xuICAgICAgfVxuICAgICAgbGFzdFRpY2tTZWNvbmQgPSAtMTtcbiAgICAgIHJlbmRlckFsbCgpO1xuICAgIH1cbiAgfVxufVxuXG5mdW5jdGlvbiByYWZMb29wKG5vdzogbnVtYmVyKTogdm9pZCB7XG4gIGNvbnN0IGR0ID0gTWF0aC5taW4oMC4xLCBNYXRoLm1heCgwLCAobm93IC0gbGFzdEZyYW1lVGltZSkgLyAxMDAwKSk7XG4gIGxhc3RGcmFtZVRpbWUgPSBub3c7XG4gIHN0ZXBTaW11bGF0aW9uKGR0KTtcbiAgcmVxdWVzdEFuaW1hdGlvbkZyYW1lKHJhZkxvb3ApO1xufVxuXG5jb25zdCBoYW5kbGU6IEdhbWVIYW5kbGUgPSB7XG4gIHN0YXRlOiB7XG4gICAgc2NyZWVuOiAndGl0bGUnLFxuICAgIHBoYXNlOiAnc3RhcnQnLFxuICAgIHNjb3JlOiAwLFxuICAgIGxpdmVzOiA2LFxuICAgIHJvdW5kOiAxLFxuICAgIGN1cnJlbnRCaWQ6IDAsXG4gICAgYWN0aXZlUGxheWVyOiAwLFxuICAgIHAxTW9uZXk6IDIwLFxuICAgIHAyTW9uZXk6IDIwLFxuICAgIHAxQ291bnQ6IDAsXG4gICAgcDJDb3VudDogMCxcbiAgICBwbGF5ZXI6IHsgeDogMCwgeTogMCwgbmFtZTogJ1BsYXllciAxJyB9LFxuICB9LFxuICBzaW0oc2Vjb25kczogbnVtYmVyKSB7XG4gICAgY29uc3Qgc3RlcHMgPSBNYXRoLm1heCgxLCBNYXRoLmNlaWwoc2Vjb25kcyAvICgxIC8gNjApKSk7XG4gICAgY29uc3QgZHQgPSBzZWNvbmRzIC8gc3RlcHM7XG4gICAgZm9yIChsZXQgaSA9IDA7IGkgPCBzdGVwczsgaSsrKSB7XG4gICAgICBzdGVwU2ltdWxhdGlvbihkdCk7XG4gICAgfVxuICAgIHN5bmNXaW5kb3dHYW1lU3RhdGUoKTtcbiAgfSxcbiAgcGF1c2UoKSB7XG4gICAgcGF1c2VkID0gdHJ1ZTtcbiAgfSxcbiAgcmVzdW1lKCkge1xuICAgIHBhdXNlZCA9IGZhbHNlO1xuICAgIGxhc3RGcmFtZVRpbWUgPSBwZXJmb3JtYW5jZS5ub3coKTtcbiAgfSxcbiAgc3RhcnRNYXRjaCgpIHtcbiAgICBzdGFydE5ld01hdGNoKHN0YXRlKTtcbiAgICByZW5kZXJBbGwoKTtcbiAgfSxcbiAgcGxhY2VCaWQoYW1vdW50PzogbnVtYmVyKSB7XG4gICAgaWYgKHBsYWNlQmlkKHN0YXRlLCBhbW91bnQpKSB7XG4gICAgICByZW5kZXJBbGwoKTtcbiAgICB9XG4gIH0sXG4gIHBhc3MoKSB7XG4gICAgcGFzc1R1cm4oc3RhdGUpO1xuICAgIHJlbmRlckFsbCgpO1xuICB9LFxuICBuZXh0UGxheWVyKCkge1xuICAgIGlmIChzdGF0ZS5waGFzZSA9PT0gJ3NvbGQnKSB7XG4gICAgICBhZHZhbmNlQWZ0ZXJTb2xkKHN0YXRlKTtcbiAgICAgIHJlbmRlckFsbCgpO1xuICAgIH0gZWxzZSBpZiAoc3RhdGUucGhhc2UgPT09ICdhdXRvZmlsbCcpIHtcbiAgICAgIHByb2NlZWRGcm9tQXV0b0ZpbGwoc3RhdGUpO1xuICAgICAgcmVuZGVyQWxsKCk7XG4gICAgfVxuICB9LFxuICBvcGVuU3F1YWRzKG9wZW46IGJvb2xlYW4pIHtcbiAgICBzdGF0ZS5zcXVhZHNEcmF3ZXJPcGVuID0gb3BlbjtcbiAgICByZW5kZXJBbGwoKTtcbiAgfSxcbiAgcGxheUFnYWluKCkge1xuICAgIHN0YXJ0TmV3TWF0Y2goc3RhdGUpO1xuICAgIHJlbmRlckFsbCgpO1xuICB9LFxufTtcblxud2luZG93LmdhbWUgPSBoYW5kbGU7XG5cbi8vIE9wdGlvbmFsIGtleWJvYXJkIHNob3J0Y3V0cyBmb3IgZGVza3RvcCBwbGF5IChpZ25vcmVkIHdoZW4gdHlwaW5nIGluIGlucHV0cylcbndpbmRvdy5hZGRFdmVudExpc3RlbmVyKCdrZXlkb3duJywgKGUpID0+IHtcbiAgY29uc3QgdGFnID0gKGUudGFyZ2V0IGFzIEhUTUxFbGVtZW50IHwgbnVsbCk/LnRhZ05hbWU7XG4gIGlmICh0YWcgPT09ICdJTlBVVCcgfHwgdGFnID09PSAnVEVYVEFSRUEnKSByZXR1cm47XG5cbiAgaWYgKGUua2V5ID09PSAnRXNjYXBlJyAmJiBzdGF0ZS5zcXVhZHNEcmF3ZXJPcGVuKSB7XG4gICAgc3RhdGUuc3F1YWRzRHJhd2VyT3BlbiA9IGZhbHNlO1xuICAgIHJlbmRlckFsbCgpO1xuICAgIHJldHVybjtcbiAgfVxuICBpZiAoc3RhdGUuc3F1YWRzRHJhd2VyT3BlbikgcmV0dXJuO1xuXG4gIGlmIChzdGF0ZS5waGFzZSA9PT0gJ2JpZGRpbmcnKSB7XG4gICAgaWYgKGUua2V5ID09PSAnMScpIHtcbiAgICAgIHN0YXRlLnNlbGVjdGVkSW5jcmVtZW50ID0gMTtcbiAgICAgIGF1ZGlvLnBsYXlVaVRhcCgpO1xuICAgICAgcmVuZGVyQWxsKCk7XG4gICAgfSBlbHNlIGlmIChlLmtleSA9PT0gJzInKSB7XG4gICAgICBzdGF0ZS5zZWxlY3RlZEluY3JlbWVudCA9IDI7XG4gICAgICBhdWRpby5wbGF5VWlUYXAoKTtcbiAgICAgIHJlbmRlckFsbCgpO1xuICAgIH0gZWxzZSBpZiAoZS5rZXkgPT09ICc1Jykge1xuICAgICAgc3RhdGUuc2VsZWN0ZWRJbmNyZW1lbnQgPSA1O1xuICAgICAgYXVkaW8ucGxheVVpVGFwKCk7XG4gICAgICByZW5kZXJBbGwoKTtcbiAgICB9IGVsc2UgaWYgKGUua2V5ID09PSAnICcgfHwgZS5rZXkgPT09ICdFbnRlcicpIHtcbiAgICAgIGUucHJldmVudERlZmF1bHQoKTtcbiAgICAgIGF1ZGlvLnVubG9ja0FuZFN0YXJ0QmdtKCk7XG4gICAgICBpZiAocGxhY2VCaWQoc3RhdGUpKSB7XG4gICAgICAgIGF1ZGlvLnBsYXlCaWRUaWNrKHN0YXRlLmN1cnJlbnRCaWQpO1xuICAgICAgICBsYXN0VGlja1NlY29uZCA9IC0xO1xuICAgICAgICByZW5kZXJBbGwoKTtcbiAgICAgIH1cbiAgICB9IGVsc2UgaWYgKGUua2V5ID09PSAncCcgfHwgZS5rZXkgPT09ICdQJykge1xuICAgICAgYXVkaW8udW5sb2NrQW5kU3RhcnRCZ20oKTtcbiAgICAgIGNvbnN0IG91dGNvbWUgPSBwYXNzVHVybihzdGF0ZSk7XG4gICAgICBpZiAob3V0Y29tZSA9PT0gJ3NvbGQnKSBhdWRpby5wbGF5U29sZEdhdmVsKCk7XG4gICAgICBlbHNlIGlmIChvdXRjb21lID09PSAncGFzc2VkJykgYXVkaW8ucGxheVBhc3MoKTtcbiAgICAgIGxhc3RUaWNrU2Vjb25kID0gLTE7XG4gICAgICByZW5kZXJBbGwoKTtcbiAgICB9XG4gIH0gZWxzZSBpZiAoc3RhdGUucGhhc2UgPT09ICdzb2xkJyAmJiAoZS5rZXkgPT09ICcgJyB8fCBlLmtleSA9PT0gJ0VudGVyJykpIHtcbiAgICBlLnByZXZlbnREZWZhdWx0KCk7XG4gICAgYXVkaW8udW5sb2NrQW5kU3RhcnRCZ20oKTtcbiAgICBhZHZhbmNlQWZ0ZXJTb2xkKHN0YXRlKTtcbiAgICBjb25zdCBuZXh0UGhhc2UgPSBzdGF0ZS5waGFzZSBhcyBzdHJpbmc7XG4gICAgaWYgKG5leHRQaGFzZSA9PT0gJ3Jlc3VsdCcpIGF1ZGlvLnBsYXlNYXRjaEVuZCgpO1xuICAgIGVsc2UgaWYgKG5leHRQaGFzZSA9PT0gJ2JpZGRpbmcnKSBhdWRpby5wbGF5Q2FyZEZsaXAoKTtcbiAgICByZW5kZXJBbGwoKTtcbiAgfSBlbHNlIGlmIChzdGF0ZS5waGFzZSA9PT0gJ2F1dG9maWxsJyAmJiAoZS5rZXkgPT09ICcgJyB8fCBlLmtleSA9PT0gJ0VudGVyJykpIHtcbiAgICBlLnByZXZlbnREZWZhdWx0KCk7XG4gICAgYXVkaW8udW5sb2NrQW5kU3RhcnRCZ20oKTtcbiAgICBwcm9jZWVkRnJvbUF1dG9GaWxsKHN0YXRlKTtcbiAgICBhdWRpby5wbGF5TWF0Y2hFbmQoKTtcbiAgICByZW5kZXJBbGwoKTtcbiAgfVxufSk7XG5cbi8vIEluaXRpYWwgcmVuZGVyICYgYXVkaW8gcHJlbG9hZFxuc3RhdGUuc2V0dGluZ3Muc291bmRFbmFibGVkID0gIWF1ZGlvLmlzTXV0ZWQoKTtcbnJlbmRlckFsbCgpO1xudm9pZCBhdWRpby5pbml0KCk7XG5yZXF1ZXN0QW5pbWF0aW9uRnJhbWUocmFmTG9vcCk7XG4iXSwKICAibWFwcGluZ3MiOiAiOztBQTREQSxNQUFNLDBCQUEwQjtBQUdoQyxNQUFNLG1CQUFtQixvQkFBSSxRQUEyQjtBQUV4RCxXQUFTLGdCQUE4QztBQUNyRCxXQUFRLFdBQStDO0FBQUEsRUFDekQ7QUFFQSxXQUFTLGdCQUNQLFNBQ0EsSUFDWTtBQUNaLFFBQUksaUJBQWlCLElBQUksT0FBTyxHQUFHO0FBQ2pDLGFBQU8sUUFBUSxPQUFPLElBQUksTUFBTSx3QkFBd0IsQ0FBQztBQUFBLElBQzNEO0FBQ0EsV0FBTyxJQUFJLFFBQVcsQ0FBQyxTQUFTLFdBQVc7QUFDekMsVUFBSSxVQUFVO0FBQ2QsWUFBTSxRQUFRLFdBQVcsTUFBTTtBQUM3QixZQUFJLFFBQVM7QUFDYixrQkFBVTtBQUNWLHlCQUFpQixJQUFJLE9BQU87QUFDNUIsZ0JBQVE7QUFBQSxVQUNOO0FBQUEsUUFDRjtBQUNBLGVBQU8sSUFBSSxNQUFNLHdCQUF3QixDQUFDO0FBQUEsTUFDNUMsR0FBRyx1QkFBdUI7QUFFMUIsY0FBUSxRQUFRLEVBQ2IsS0FBSyxFQUFFLEVBQ1A7QUFBQSxRQUNDLENBQUMsVUFBVTtBQUNULHVCQUFhLEtBQUs7QUFDbEIsY0FBSSxDQUFDLFNBQVM7QUFDWixzQkFBVTtBQUNWLG9CQUFRLEtBQUs7QUFBQSxVQUNmO0FBQUEsUUFDRjtBQUFBLFFBQ0EsQ0FBQyxRQUFRO0FBQ1AsdUJBQWEsS0FBSztBQUNsQixjQUFJLENBQUMsU0FBUztBQUNaLHNCQUFVO0FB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
