/* Audiobookshelf Player Card for Home Assistant (View Assist / Echo Show & Lovelace) */

class AudiobookshelfPlayerCard extends HTMLElement {
  constructor() {
    super();
    this.attachShadow({ mode: "open" });
    this._hass = null;
    this._config = {};
    this._initialized = false;
    this._loading = true;
    this._error = null;
    this._me = null;
    this._selectedAbsUserId = null;
    this._unlockToken = null;
    this._tapTimes = [];
    this._showPinModal = false;
    this._pinValue = "";
    this._pinError = "";
    this._tab = "home"; // "home" | "library" | "player" | "episodes"
    this._continueItems = [];
    this._homeShelves = [];
    this._homeStats = null;
    this._selectedLibraryId = null;
    this._libraryItems = [];
    this._libraryTotal = 0;
    this._libraryPage = 0;
    this._libraryLoadingMore = false;
    this._libObserver = null;
    this._renderedTab = null;
    this._searchQuery = "";
    this._selectedAuthorId = null;
    this._libView = "items"; // "items" | "series" | "collections"
    this._libSort = "addedAt"; // "addedAt" | "title" | "author" | "duration"
    this._libFilter = "all"; // "all" | "in_progress" | "unread" | "finished"
    this._epFilterUnplayed = false;
    this._epSortNewest = true;
    this._searchTimer = null;
    this._podcastDetail = null;
    this._detailItem = null;
    this._authorPage = null;
    this._seriesPage = null;
    this._collectionPage = null;
    this._tabStack = [];
    this._prevTab = "home";
    this._contextMenu = null; // { item, source }
    this._longPressFired = false;
    this._showChapters = false;
    this._playbackRate = this._loadPlaybackRate();
    this._sleepMode = "off"; // "off" | "15" | "30" | "60" | "chapter" | "<min>"
    this._sleepEndsAt = 0;
    this._sleepTimer = null;
    this._isBuffering = false;
    this._lastPausedAt = 0;
    this._toast = null;
    this._toastTimer = null;
    this._uiStyleOverride = null;
    this._absorbAuth = null;
    this._absorbAuthForUser = null;
    this._absorbLoading = false;
    this._absorbError = null;

    // Playback state
    this._audio = new Audio();
    this._audio.preload = "auto";
    this._session = null;
    this._trackIndex = 0;
    this._globalTime = 0;
    this._isPlaying = false;
    this._lastSyncWall = 0;
    this._listenedSinceSync = 0;
    this._syncTimer = null;
    this._handoffEntity = "";
    this._speakerFallbackAttempted = false;
    this._autoplayBlocked = false;
    this._lastWatchedAudioTime = -1;
    this._stalledTicks = 0;
    this._syncTickCount = 0;
    this._bootstrapRetries = 0;
    this._bootstrapRetryTimer = null;
    this._voiceRetryTimer = null;
    this._bootstrapping = false;
    this._disconnected = false;
    this._clientId = this._getOrCreateClientId();
    this._cmdUnsub = null;

    this._bindAudioEvents();
  }

  _getOrCreateClientId() {
    try {
      let id = localStorage.getItem("abs_ui_client_id");
      if (!id) {
        id = Math.random().toString(36).slice(2, 12);
        localStorage.setItem("abs_ui_client_id", id);
      }
      return id;
    } catch {
      return Math.random().toString(36).slice(2, 12);
    }
  }

  _loadPlaybackRate() {
    try {
      const val = parseFloat(localStorage.getItem("abs_ui_playback_rate") || "1");
      return isFinite(val) && val >= 0.5 && val <= 3.0 ? val : 1.0;
    } catch {
      return 1.0;
    }
  }

  _savePlaybackRate(rate) {
    try {
      localStorage.setItem("abs_ui_playback_rate", String(rate));
    } catch {
      // Ignore
    }
  }

  _resolveUiStyle() {
    if (!this._me?.absorb_enabled) return "classic";
    if (this._uiStyleOverride === "absorb" || this._uiStyleOverride === "classic") {
      return this._uiStyleOverride;
    }
    const cfgStyle = String(this._config?.ui_style || "").toLowerCase();
    if (cfgStyle === "absorb" || cfgStyle === "classic") return cfgStyle;
    try {
      const ov = localStorage.getItem("abs_ui_style_override");
      if (ov === "absorb" || ov === "classic") return ov;
    } catch {
      // Ignore
    }
    return this._me?.default_ui === "absorb" ? "absorb" : "classic";
  }

  _setUiStyleOverride(style) {
    this._uiStyleOverride = style;
    try {
      localStorage.setItem("abs_ui_style_override", style);
    } catch {
      // Ignore
    }
    if (style === "absorb") {
      this._absorbAuth = null;
      this._absorbAuthForUser = null;
      this._absorbError = null;
    } else {
      this._hideAbsorbIframe();
    }
    this._render();
  }

  _ensureAbsorbBridgeListener() {
    if (window.__haAbsorbParentListener) return;
    window.__haAbsorbParentListener = true;
    window.addEventListener("message", async (ev) => {
      if (ev.origin !== window.location.origin) return;
      const msg = ev.data;
      if (!msg || typeof msg !== "object") return;
      const eng = window.__absUiEngine;
      if (msg.type === "ha_absorb_state") {
        if (eng) {
          eng.absorbPlaying = Boolean(msg.playing);
          if (msg.title) eng.absorbTitle = msg.title;
        }
        if (typeof window._haUpdateAbsPill === "function") {
          window._haUpdateAbsPill();
        }
      } else if (msg.type === "ha_absorb_bookmark" && msg.itemId) {
        const card = eng?.activeCard;
        const hass = card?._hass || eng?.hass || document.querySelector("home-assistant")?.hass;
        if (!hass) return;
        try {
          await hass.callWS({
            type: "audiobookshelf_ui/create_bookmark",
            abs_user_id: card?._selectedAbsUserId || eng?.selectedAbsUserId || null,
            item_id: msg.itemId,
            time: Number(msg.time) || 0,
            title: msg.title || "Bookmark",
          });
          card?._showToast?.("Bookmark saved");
        } catch {
          // Ignore
        }
      }
    });
  }

  _mountAbsorbIframe(targetSrc) {
    this._ensureAbsorbBridgeListener();
    let host = document.getElementById("abs-ui-absorb-host");
    if (!host) {
      host = document.createElement("div");
      host.id = "abs-ui-absorb-host";
      host.style.cssText =
        "position:fixed;left:-9999px;top:-9999px;width:1px;height:1px;z-index:2;visibility:hidden;pointer-events:none;background:#111318;";
      document.body.appendChild(host);
    }
    let frame = host.querySelector("#absorb-frame");
    if (!frame) {
      frame = document.createElement("iframe");
      frame.id = "absorb-frame";
      frame.setAttribute("allow", "autoplay; clipboard-write");
      frame.style.cssText = "width:100%;height:100%;border:0;display:block;background:#111318;";
      host.appendChild(frame);
    }
    if (window.__absUiEngine) {
      window.__absUiEngine.absorbFrame = frame;
    }
    if (targetSrc && frame.getAttribute("data-src") !== targetSrc) {
      frame.setAttribute("data-src", targetSrc);
      frame.src = targetSrc;
    }
    this._syncAbsorbSlotRect();
  }

  _syncAbsorbSlotRect() {
    const host = document.getElementById("abs-ui-absorb-host");
    const slot = this.shadowRoot?.querySelector("#absorb-slot");
    if (!host) return;
    if (!slot || !this.isConnected || this._showPinModal || this._resolveUiStyle() !== "absorb") {
      host.style.left = "-9999px";
      host.style.top = "-9999px";
      host.style.width = "1px";
      host.style.height = "1px";
      host.style.visibility = "hidden";
      host.style.pointerEvents = "none";
      return;
    }
    const rect = slot.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;
    host.style.left = `${Math.round(rect.left)}px`;
    host.style.top = `${Math.round(rect.top)}px`;
    host.style.width = `${Math.round(rect.width)}px`;
    host.style.height = `${Math.round(rect.height)}px`;
    host.style.visibility = "visible";
    host.style.pointerEvents = "auto";
  }

  _hideAbsorbIframe() {
    const host = document.getElementById("abs-ui-absorb-host");
    if (!host) return;
    host.style.left = "-9999px";
    host.style.top = "-9999px";
    host.style.width = "1px";
    host.style.height = "1px";
    host.style.visibility = "hidden";
    host.style.pointerEvents = "none";
  }

  _seedAbsorbLocalStorage(auth) {
    try {
      const origin = window.location.origin;
      const serverUrl = `${origin}${auth.abs_proxy_path}`;
      const cleanUrl = serverUrl.replace(/^https?:\/\//, "").replace(/\/+$/, "");
      const scopeKey = `${cleanUrl}_${auth.username}`;
      const savedAccount = {
        serverUrl,
        username: auth.username,
        token: auth.token,
        userId: auth.abs_user_id,
        isLegacyToken: false,
        customHeaders: {},
        backend: "audiobookshelf",
      };
      localStorage.setItem("flutter.server_url", JSON.stringify(serverUrl));
      localStorage.setItem("flutter.token", JSON.stringify(auth.token));
      localStorage.setItem("flutter.username", JSON.stringify(auth.username));
      localStorage.setItem("flutter.user_id", JSON.stringify(auth.abs_user_id));
      localStorage.setItem("flutter.server_backend", JSON.stringify("audiobookshelf"));
      localStorage.setItem("flutter.saved_accounts", JSON.stringify(JSON.stringify([savedAccount])));
      localStorage.setItem("flutter.active_account_scope", JSON.stringify(scopeKey));
      document.cookie = `abs_ui_proxy=${encodeURIComponent(auth.token)}; path=${auth.abs_proxy_path}; SameSite=Lax`;
    } catch (err) {
      this._absorbError = `Could not seed Absorb session: ${err?.message || err}`;
    }
  }

  async _loadAbsorbAuth() {
    if (!this._hass || !this._me?.mapped || this._absorbLoading) return;
    const targetKey = `${this._me.abs_user_id || ""}:${this._unlockToken || ""}`;
    if (this._absorbAuth && this._absorbAuthForUser === targetKey) return;

    this._absorbLoading = true;
    this._absorbError = null;
    this._render();
    try {
      const auth = await this._hass.callWS({
        type: "audiobookshelf_ui/absorb_auth",
        abs_user_id: this._selectedAbsUserId,
        unlock_token: this._unlockToken,
      });
      this._seedAbsorbLocalStorage(auth);
      this._absorbAuth = auth;
      this._absorbAuthForUser = targetKey;
    } catch (err) {
      this._absorbError = err?.message || "Failed to initialize Absorb Web UI";
    } finally {
      this._absorbLoading = false;
      this._render();
    }
  }

  _showToast(msg) {
    this._toast = msg;
    clearTimeout(this._toastTimer);
    this._toastTimer = setTimeout(() => {
      this._toast = null;
      this._render();
    }, 2600);
    this._render();
  }

  setConfig(config) {
    this._config = config || {};
    this._render();
  }

  getCardSize() {
    return 6;
  }

  set hass(hass) {
    const prevUserId = this._hass?.user?.id;
    this._hass = hass;
    const newUserId = hass?.user?.id;

    if (!this._initialized || (newUserId && newUserId !== prevUserId)) {
      this._initialized = true;
      this._selectedAbsUserId = this._loadSavedProfile(newUserId);
      this._unlockToken = this._loadUnlockToken(newUserId);
      this._subscribeVoiceCommands();
      this._bootstrap();
    }
  }

  connectedCallback() {
    this._disconnected = false;
    if (typeof this._absOnConnected === "function") {
      this._absOnConnected();
      return;
    }
    if (this._hass && (!this._me || this._error) && !this._bootstrapping && !this._bootstrapRetryTimer) {
      this._bootstrap();
    }
    if (this._hass && !this._cmdUnsub && !this._voiceRetryTimer) {
      this._subscribeVoiceCommands();
    }
  }

  disconnectedCallback() {
    this._disconnected = true;
    if (this._bootstrapRetryTimer) {
      clearTimeout(this._bootstrapRetryTimer);
      this._bootstrapRetryTimer = null;
    }
    if (this._voiceRetryTimer) {
      clearTimeout(this._voiceRetryTimer);
      this._voiceRetryTimer = null;
    }
    if (typeof this._absOnDisconnected === "function") {
      this._absOnDisconnected();
      return;
    }
    if (this._libObserver) {
      this._libObserver.disconnect();
      this._libObserver = null;
    }
    if (this._absorbObserver) {
      this._absorbObserver.disconnect();
      this._absorbObserver = null;
    }
    if (typeof this._hideAbsorbIframe === "function") {
      this._hideAbsorbIframe();
    }
    if (this._cmdUnsub) {
      Promise.resolve(this._cmdUnsub).then((unsub) => {
        if (typeof unsub === "function") unsub();
      }).catch(() => {});
      this._cmdUnsub = null;
    }
  }

  _subscribeVoiceCommands() {
    if (this._cmdUnsub || !this._hass?.connection?.subscribeMessage) return;
    if (this._voiceRetryTimer) {
      clearTimeout(this._voiceRetryTimer);
      this._voiceRetryTimer = null;
    }
    const sub = this._hass.connection.subscribeMessage(
      (cmd) => {
        if (cmd) this._applyVoiceCommand(cmd);
      },
      { type: "audiobookshelf_ui/subscribe_commands" }
    );
    this._cmdUnsub = sub;
    Promise.resolve(sub).catch(() => {
      if (this._cmdUnsub === sub) {
        this._cmdUnsub = null;
      }
      if (!this._disconnected && !this._voiceRetryTimer) {
        this._voiceRetryTimer = setTimeout(() => {
          this._voiceRetryTimer = null;
          this._subscribeVoiceCommands();
        }, 3000);
      }
    });
  }

  async _applyVoiceCommand(cmd) {
    if (!cmd || !this._me?.mapped) return;
    if (cmd.action === "player_control") {
      this._handleVoicePlayerControl(cmd.command, cmd.value);
      return;
    }
    if (this._resolveUiStyle() === "absorb") {
      this._setUiStyleOverride("classic");
    }
    if (cmd.action === "play" && cmd.item_id) {
      await this._startPlayback(cmd.item_id, cmd.episode_id || null);
    } else if (cmd.action === "open_author") {
      await this._openAuthor(cmd.author_id || "", cmd.author_name || "", cmd.library_id || "");
    } else if (cmd.action === "open_series") {
      await this._openSeries(cmd.series_id || "", cmd.series_name || "", cmd.library_id || "");
    } else if (cmd.action === "tab" && cmd.tab) {
      this._tabStack = [];
      this._tab = cmd.tab === "player" && !this._session ? "home" : cmd.tab;
      if (this._tab === "home") this._loadHomeData();
      this._render();
    } else if (cmd.action === "player_control") {
      this._handleVoicePlayerControl(cmd.command, cmd.value);
    } else if (cmd.action === "search") {
      if (cmd.item_id) {
        await this._openItemOrPlay({ id: cmd.item_id });
      } else if (cmd.query) {
        this._searchQuery = cmd.query;
        this._tab = "library";
        await this._loadLibraryItems(0);
        this._render();
      }
    }
  }

  _handleVoicePlayerControl(command, value) {
    if (this._resolveUiStyle() === "absorb") {
      const frame = window.__absUiEngine?.absorbFrame || document.getElementById("absorb-frame");
      frame?.contentWindow?.postMessage(
        { type: "ha_absorb_control", command, value },
        window.location.origin
      );
      return;
    }
    if (!this._session) return;
    switch (command) {
      case "play":
        if (!this._isPlaying) this._togglePlay();
        break;
      case "pause":
        if (window.__absUiEngine) window.__absUiEngine.duckedByAssistant = false;
        if (this._isPlaying) this._audio.pause();
        break;
      case "toggle":
        this._togglePlay();
        break;
      case "skip_forward":
        this._skip(Number(value) || 30);
        break;
      case "skip_backward":
        this._skip(-(Number(value) || 30));
        break;
      case "next_chapter":
        this._jumpChapter(1);
        break;
      case "prev_chapter":
        this._jumpChapter(-1);
        break;
      case "set_speed": {
        const rate = parseFloat(value);
        if (isFinite(rate) && rate >= 0.5 && rate <= 3.0) {
          this._playbackRate = rate;
          this._audio.playbackRate = rate;
          this._savePlaybackRate(rate);
          this._showToast(`Speed: ${rate}x`);
        }
        break;
      }
      case "sleep_timer": {
        const mins = Number(value);
        if (!isFinite(mins) || mins === 0) {
          this._clearSleepTimer();
          this._showToast("Sleep timer off");
        } else if (mins < 0) {
          this._startSleepTimer("chapter");
          this._showToast("Sleep timer: end of chapter");
        } else {
          this._startSleepTimer(String(mins));
          this._showToast(`Sleep timer: ${mins} min`);
        }
        break;
      }
      case "bookmark":
        this._createBookmark(typeof value === "string" ? value : "");
        break;
    }
  }

  _storageKey(haUserId) {
    return haUserId ? `abs_ui_profile_${haUserId}` : null;
  }

  _unlockStorageKey(haUserId) {
    return haUserId ? `abs_ui_unlock_${haUserId}` : null;
  }

  _loadSavedProfile(haUserId) {
    try {
      const key = this._storageKey(haUserId);
      return key ? localStorage.getItem(key) : null;
    } catch {
      return null;
    }
  }

  _saveProfile(haUserId, absUserId) {
    try {
      const key = this._storageKey(haUserId);
      if (key && absUserId) localStorage.setItem(key, absUserId);
    } catch {
      // Ignore
    }
  }

  _loadUnlockToken(haUserId) {
    try {
      const key = this._unlockStorageKey(haUserId);
      return key ? sessionStorage.getItem(key) : null;
    } catch {
      return null;
    }
  }

  _saveUnlockToken(haUserId, token) {
    try {
      const key = this._unlockStorageKey(haUserId);
      if (!key) return;
      if (token) sessionStorage.setItem(key, token);
      else sessionStorage.removeItem(key);
    } catch {
      // Ignore
    }
  }

  _bindAudioEvents() {
    this._audio.addEventListener("loadstart", () => {
      if (!this._session) return;
      this._isBuffering = true;
      this._updatePlayerDom();
    });

    this._audio.addEventListener("waiting", () => {
      if (!this._session) return;
      this._isBuffering = true;
      this._updatePlayerDom();
    });

    this._audio.addEventListener("canplay", () => {
      this._isBuffering = false;
      this._updatePlayerDom();
    });

    this._audio.addEventListener("playing", () => {
      this._isBuffering = false;
      this._updatePlayerDom();
    });

    this._audio.addEventListener("play", () => {
      this._isPlaying = true;
      this._isBuffering = false;
      this._lastWatchedAudioTime = this._audio.currentTime || 0;
      this._stalledTicks = 0;
      this._syncTickCount = 0;
      this._lastSyncWall = Date.now();
      this._startSyncTimer();
      this._updateMediaSessionPlaybackState("playing");
      this._syncViewAssistHold(true);
      this._updatePlayerDom();
    });

    this._audio.addEventListener("pause", () => {
      this._isPlaying = false;
      this._isBuffering = false;
      this._lastPausedAt = Date.now();
      this._accumulateListened();
      this._stopSyncTimer();
      this._syncProgress();
      this._updateMediaSessionPlaybackState("paused");
      this._syncViewAssistHold(false);
      this._updatePlayerDom();
    });

    this._audio.addEventListener("timeupdate", () => {
      if (!this._session) return;
      const track = this._session.tracks[this._trackIndex];
      if (!track) return;
      this._globalTime = track.start_offset + (this._audio.currentTime || 0);
      this._updateMediaSessionPosition();
      this._updatePlayerDom();
    });

    this._audio.addEventListener("ended", () => {
      if (!this._session) return;
      if (this._trackIndex + 1 < this._session.tracks.length) {
        this._trackIndex += 1;
        const nextTrack = this._session.tracks[this._trackIndex];
        this._audio.src = nextTrack.stream_url;
        this._audio.currentTime = 0;
        this._safeAudioPlay();
      } else {
        this._isPlaying = false;
        this._isBuffering = false;
        this._globalTime = this._session.duration || this._globalTime;
        this._stopSyncTimer();
        this._syncProgress(true);
        this._updateMediaSessionPlaybackState("none");
        this._syncViewAssistHold(false);
        this._updatePlayerDom();
      }
    });

    this._audio.addEventListener("error", () => {
      this._isPlaying = false;
      this._isBuffering = false;
      this._stopSyncTimer();
      this._updatePlayerDom();
    });
  }

  _setupMediaSession() {
    if (typeof navigator === "undefined" || !("mediaSession" in navigator) || !this._session) {
      return;
    }
    try {
      const artwork = this._session.cover_url
        ? [{ src: this._session.cover_url, sizes: "400x400", type: "image/jpeg" }]
        : [];
      if (typeof MediaMetadata !== "undefined") {
        navigator.mediaSession.metadata = new MediaMetadata({
          title: this._session.title || "Audiobook",
          artist: this._session.author || "",
          album: this._currentChapterTitle() || "Audiobookshelf",
          artwork,
        });
      }
      navigator.mediaSession.setActionHandler("play", () => {
        if (!this._isPlaying) this._togglePlay();
      });
      navigator.mediaSession.setActionHandler("pause", () => {
        if (this._isPlaying) this._audio.pause();
      });
      navigator.mediaSession.setActionHandler("seekbackward", (d) => {
        this._skip(-(d?.seekOffset || 10));
      });
      navigator.mediaSession.setActionHandler("seekforward", (d) => {
        this._skip(d?.seekOffset || 30);
      });
      navigator.mediaSession.setActionHandler("previoustrack", () => this._jumpChapter(-1));
      navigator.mediaSession.setActionHandler("nexttrack", () => this._jumpChapter(1));
    } catch {
      // Ignore unsupported MediaSession actions
    }
  }

  _updateMediaSessionPlaybackState(state) {
    if (typeof navigator !== "undefined" && "mediaSession" in navigator) {
      try {
        navigator.mediaSession.playbackState = state;
      } catch {
        // Ignore
      }
    }
  }

  _updateMediaSessionPosition() {
    if (
      typeof navigator === "undefined" ||
      !("mediaSession" in navigator) ||
      !navigator.mediaSession.setPositionState ||
      !this._session
    ) {
      return;
    }
    const dur = this._session.duration || 0;
    if (dur <= 0) return;
    try {
      navigator.mediaSession.setPositionState({
        duration: dur,
        playbackRate: this._playbackRate || 1.0,
        position: Math.min(dur, Math.max(0, this._globalTime || 0)),
      });
    } catch {
      // Ignore
    }
  }

  _accumulateListened() {
    if (this._lastSyncWall > 0) {
      const elapsed = (Date.now() - this._lastSyncWall) / 1000;
      if (elapsed > 0 && elapsed < 120) {
        this._listenedSinceSync += elapsed;
      }
    }
    this._lastSyncWall = Date.now();
  }

  _startSyncTimer() {
    this._stopSyncTimer();
    this._syncTimer = setInterval(() => {
      if (!this._session) return;
      if (!this._isPlaying || this._audio.paused || this._audio.ended) {
        this._stalledTicks += 1;
        if (this._stalledTicks >= 2 && this._session.session_id) {
          this._isPlaying = false;
          this._closeActiveSession();
          this._syncViewAssistHold(false);
          this._stopSyncTimer();
          this._updatePlayerDom();
        }
        return;
      }
      const cur = this._audio.currentTime || 0;
      if (cur > this._lastWatchedAudioTime + 0.05) {
        this._lastWatchedAudioTime = cur;
        this._stalledTicks = 0;
      } else {
        this._stalledTicks += 1;
        if (this._stalledTicks >= 2) {
          this._audio.pause();
          this._isPlaying = false;
          this._isBuffering = false;
          this._closeActiveSession();
          this._syncViewAssistHold(false);
          this._stopSyncTimer();
          this._updatePlayerDom();
          return;
        }
      }
      this._syncTickCount += 1;
      if (this._syncTickCount % 3 === 0) {
        this._accumulateListened();
        this._syncProgress();
      }
    }, 5000);
  }

  _closeActiveSession() {
    if (!this._hass || !this._session?.session_id) return;
    const sid = this._session.session_id;
    this._session.session_id = null;
    this._hass
      .callWS({
        type: "audiobookshelf_ui/close_session",
        abs_user_id: this._selectedAbsUserId,
        session_id: sid,
        current_time: this._globalTime,
        duration: this._session.duration || 0,
        time_listened: this._listenedSinceSync,
      })
      .catch(() => {});
    this._listenedSinceSync = 0;
  }

  _stopSyncTimer() {
    if (this._syncTimer) {
      clearInterval(this._syncTimer);
      this._syncTimer = null;
    }
  }

  _handleSecretTap() {
    if (!this._me?.explicit_policy || !this._me?.can_unlock_explicit || !this._me?.explicit_locked) {
      return;
    }
    const now = Date.now();
    this._tapTimes = this._tapTimes.filter((t) => now - t <= 3000);
    this._tapTimes.push(now);
    if (this._tapTimes.length >= 5) {
      this._tapTimes = [];
      this._pinValue = "";
      this._pinError = "";
      this._showPinModal = true;
      this._render();
    }
  }

  async _submitPin() {
    if (!this._hass || !this._pinValue) return;
    this._pinError = "";
    try {
      const res = await this._hass.callWS({
        type: "audiobookshelf_ui/unlock_explicit",
        pin: this._pinValue,
      });
      this._unlockToken = res.unlock_token;
      this._saveUnlockToken(this._hass.user?.id, this._unlockToken);
      this._showPinModal = false;
      this._pinValue = "";
      await this._bootstrap();
    } catch (err) {
      this._pinError = err?.message || "Incorrect code.";
      this._pinValue = "";
      this._render();
    }
  }

  async _relockExplicit() {
    this._unlockToken = null;
    this._saveUnlockToken(this._hass?.user?.id, null);
    this._selectedLibraryId = null;
    await this._bootstrap();
  }

  async _bootstrap() {
    if (!this._hass || this._bootstrapping) return;
    this._bootstrapping = true;
    if (this._bootstrapRetryTimer) {
      clearTimeout(this._bootstrapRetryTimer);
      this._bootstrapRetryTimer = null;
    }
    this._loading = true;
    this._error = null;
    this._render();

    try {
      const me = await this._hass.callWS({
        type: "audiobookshelf_ui/me",
        abs_user_id: this._selectedAbsUserId,
        unlock_token: this._unlockToken,
      });
      this._bootstrapRetries = 0;
      this._subscribeVoiceCommands();
      this._me = me;
      if (!me.mapped) {
        this._loading = false;
        this._render();
        return;
      }
      if (me.explicit_locked && this._unlockToken) {
        this._unlockToken = null;
        this._saveUnlockToken(this._hass.user?.id, null);
      }
      this._selectedAbsUserId = me.abs_user_id;
      this._saveProfile(this._hass.user?.id, me.abs_user_id);

      if (me.libraries?.length && !me.libraries.some((l) => l.id === this._selectedLibraryId)) {
        this._selectedLibraryId = me.libraries[0].id;
      } else if (!me.libraries?.length) {
        this._selectedLibraryId = null;
      }
      if (this._resolveUiStyle() !== "absorb") {
        await this._loadHomeData();
        if (this._selectedLibraryId) {
          this._loadLibraryItems(0);
        } else {
          this._libraryItems = [];
        }
      }
      try {
        const pending = await this._hass.callWS({ type: "audiobookshelf_ui/consume_command" });
        if (pending?.command) {
          await this._applyVoiceCommand(pending.command);
        }
      } catch {
        // Ignore if backend hasn't restarted yet
      }
    } catch (err) {
      this._bootstrapRetries += 1;
      const delayMs = Math.min(10000, 2000 * Math.pow(1.4, Math.min(this._bootstrapRetries - 1, 5)));
      if (!this._disconnected && this._bootstrapRetries <= 40) {
        this._error = `Waiting for Home Assistant / Audiobookshelf… retrying (${this._bootstrapRetries})`;
        this._bootstrapRetryTimer = setTimeout(() => {
          this._bootstrapRetryTimer = null;
          this._bootstrap();
        }, delayMs);
      } else {
        this._error = err?.message || "Failed to connect to Audiobookshelf UI backend.";
      }
    } finally {
      this._bootstrapping = false;
      this._loading = false;
      this._render();
    }
  }

  async _switchProfile(newAbsUserId) {
    if (!newAbsUserId || newAbsUserId === this._selectedAbsUserId) return;
    if (this._session) {
      if (this._isPlaying) this._audio.pause();
      await this._syncProgress();
      if (this._session.session_id) {
        this._hass.callWS({
          type: "audiobookshelf_ui/close_session",
          abs_user_id: this._selectedAbsUserId,
          session_id: this._session.session_id,
          current_time: this._globalTime,
          duration: this._session.duration || 0,
          time_listened: this._listenedSinceSync,
        }).catch(() => {});
      }
      this._audio.removeAttribute("src");
      this._audio.load();
      this._session = null;
      this._isPlaying = false;
      this._globalTime = 0;
      this._showChapters = false;
    }

    this._selectedAbsUserId = newAbsUserId;
    this._saveProfile(this._hass?.user?.id, newAbsUserId);
    this._continueItems = [];
    this._homeShelves = [];
    this._homeStats = null;
    this._libraryItems = [];
    this._selectedLibraryId = null;
    this._tab = "home";
    await this._bootstrap();
  }

  async _loadHomeData() {
    if (!this._hass || !this._me?.mapped) return;
    const libIds = (this._me.libraries || []).map((l) => l.id);
    try {
      const res = await this._hass.callWS({
        type: "audiobookshelf_ui/home",
        abs_user_id: this._selectedAbsUserId,
        unlock_token: this._unlockToken,
        library_ids: libIds,
      });
      this._continueItems = res.continue_listening || [];
      this._homeShelves = res.shelves || [];
      this._homeStats = res.stats || null;
      this._render();
    } catch (err) {
      this._error = err?.message || "Failed to load Home screen.";
      this._render();
    }
  }

  async _loadLibraryItems(page = 0, append = false) {
    if (!this._hass || !this._me?.mapped || !this._selectedLibraryId) return;
    if (append && this._libraryLoadingMore) return;
    this._libraryPage = page;
    if (append) {
      this._libraryLoadingMore = true;
      this._render();
    }
    try {
      const libPayload = {
        type: "audiobookshelf_ui/library_items",
        abs_user_id: this._selectedAbsUserId,
        unlock_token: this._unlockToken,
        library_id: this._selectedLibraryId,
        search: this._searchQuery,
        view: this._libView,
        sort: this._libSort,
        desc: this._libSort === "addedAt" || this._libSort === "duration",
        progress_filter: this._libFilter,
        limit: 24,
        page,
      };
      if (this._selectedAuthorId) {
        libPayload.author_id = this._selectedAuthorId;
      }
      let res;
      try {
        res = await this._hass.callWS(libPayload);
      } catch (libErr) {
        if (libErr?.code === "invalid_format") {
          delete libPayload.author_id;
          delete libPayload.view;
          delete libPayload.sort;
          delete libPayload.desc;
          delete libPayload.progress_filter;
          res = await this._hass.callWS(libPayload);
        } else {
          throw libErr;
        }
      }
      const fetched = res.items || [];
      if (append) {
        const seen = new Set(this._libraryItems.map((i) => i.id));
        const next = [...this._libraryItems];
        for (const it of fetched) {
          if (!seen.has(it.id)) {
            next.push(it);
            seen.add(it.id);
          }
        }
        this._libraryItems = next;
      } else {
        this._libraryItems = fetched;
      }
      this._libraryTotal = res.total || 0;
    } catch (err) {
      this._error = err?.message || "Failed to load library items.";
    } finally {
      this._libraryLoadingMore = false;
      this._render();
    }
  }

  _pushNav() {
    this._tabStack.push({
      tab: this._tab,
      detailItem: this._detailItem,
      authorPage: this._authorPage,
      seriesPage: this._seriesPage,
      collectionPage: this._collectionPage,
    });
  }

  _goBack() {
    const prev = this._tabStack.pop();
    if (prev) {
      this._tab = prev.tab;
      this._detailItem = prev.detailItem;
      this._authorPage = prev.authorPage;
      this._seriesPage = prev.seriesPage;
      this._collectionPage = prev.collectionPage;
    } else {
      this._tab = this._prevTab || "home";
    }
    this._render();
  }

  async _openItemOrPlay(item) {
    try {
      const res = await this._hass.callWS({
        type: "audiobookshelf_ui/item",
        abs_user_id: this._selectedAbsUserId,
        unlock_token: this._unlockToken,
        item_id: item.id,
      });
      this._pushNav();
      if (this._tab !== "detail") this._prevTab = this._tab;
      this._detailItem = res.item;
      this._tab = "detail";
      this._render();
    } catch (err) {
      this._error = err?.message || "Failed to load item details.";
      this._render();
    }
  }

  async _openAuthor(authorId, authorName, libraryId = "") {
    if (!this._hass || (!authorId && !authorName)) return;
    const libId = libraryId || this._selectedLibraryId || this._me?.libraries?.[0]?.id || "";
    try {
      let pageData = null;
      if (authorId) {
        try {
          pageData = await this._hass.callWS({
            type: "audiobookshelf_ui/author",
            abs_user_id: this._selectedAbsUserId,
            unlock_token: this._unlockToken,
            author_id: authorId,
          });
        } catch (err) {
          if (err?.code !== "unknown_command") throw err;
        }
      }
      if (!pageData) {
        const res = await this._hass.callWS({
          type: "audiobookshelf_ui/library_items",
          abs_user_id: this._selectedAbsUserId,
          unlock_token: this._unlockToken,
          library_id: libId,
          search: authorName || "",
          limit: 50,
          page: 0,
        });
        const items = res.items || [];
        pageData = {
          author: {
            id: authorId || "",
            name: authorName || "Author",
            description: "",
            num_books: items.length,
            image_url: null,
          },
          items,
        };
      }
      this._pushNav();
      this._authorPage = pageData;
      this._tab = "author";
      this._render();
    } catch (err) {
      this._error = err?.message || "Failed to load author.";
      this._render();
    }
  }

  async _openSeries(seriesId, seriesName, libraryId = "") {
    if (!this._hass || (!seriesId && !seriesName)) return;
    const libId = libraryId || this._selectedLibraryId || this._me?.libraries?.[0]?.id || "";
    try {
      let pageData = null;
      if (seriesId && libId) {
        try {
          pageData = await this._hass.callWS({
            type: "audiobookshelf_ui/series",
            abs_user_id: this._selectedAbsUserId,
            unlock_token: this._unlockToken,
            library_id: libId,
            series_id: seriesId,
          });
        } catch (err) {
          if (err?.code !== "unknown_command") throw err;
        }
      }
      if (!pageData) {
        const res = await this._hass.callWS({
          type: "audiobookshelf_ui/library_items",
          abs_user_id: this._selectedAbsUserId,
          unlock_token: this._unlockToken,
          library_id: libId,
          search: seriesName || "",
          limit: 50,
          page: 0,
        });
        const items = res.items || [];
        pageData = {
          series: {
            id: seriesId || "",
            library_id: libId,
            name: seriesName || "Series",
            description: "",
            num_books: items.length,
          },
          items,
        };
      }
      this._pushNav();
      this._seriesPage = pageData;
      this._tab = "series";
      this._render();
    } catch (err) {
      this._error = err?.message || "Failed to load series.";
      this._render();
    }
  }

  async _openCollection(collectionId, collectionName = "") {
    if (!this._hass || !collectionId) return;
    try {
      const pageData = await this._hass.callWS({
        type: "audiobookshelf_ui/collection",
        abs_user_id: this._selectedAbsUserId,
        unlock_token: this._unlockToken,
        collection_id: collectionId,
      });
      this._pushNav();
      this._collectionPage = pageData;
      this._tab = "collection";
      this._render();
    } catch (err) {
      this._error =
        err?.code === "unknown_command"
          ? `Restart Home Assistant once to open collection "${collectionName || "Collection"}".`
          : err?.message || "Failed to load collection.";
      this._render();
    }
  }

  async _startPlayback(itemId, episodeId = null, startAt = null) {
    if (!this._hass) return;
    if (this._session) {
      await this._syncProgress();
      if (this._session.session_id) {
        this._hass.callWS({
          type: "audiobookshelf_ui/close_session",
          abs_user_id: this._selectedAbsUserId,
          session_id: this._session.session_id,
          current_time: this._globalTime,
          duration: this._session.duration || 0,
          time_listened: this._listenedSinceSync,
        }).catch(() => {});
      }
    }

    try {
      const playPayload = {
        type: "audiobookshelf_ui/play",
        abs_user_id: this._selectedAbsUserId,
        unlock_token: this._unlockToken,
        client_id: this._clientId,
        item_id: itemId,
        episode_id: episodeId,
      };
      let session;
      try {
        session = await this._hass.callWS(playPayload);
      } catch (playErr) {
        if (playErr?.code === "invalid_format") {
          delete playPayload.client_id;
          session = await this._hass.callWS(playPayload);
        } else {
          throw playErr;
        }
      }
      if (!session.tracks || !session.tracks.length) {
        this._error = "No playable audio tracks found for this item.";
        this._render();
        return;
      }
      this._session = session;
      this._showChapters = false;
      this._speakerFallbackAttempted = false;
      this._autoplayBlocked = false;
      this._listenedSinceSync = 0;
      this._lastPausedAt = 0;
      this._lastSyncWall = Date.now();
      this._tab = "player";
      const resumePos = startAt !== null ? startAt : (session.current_time || 0);
      this._setupMediaSession();
      this._seekGlobal(resumePos, true);
      this._render();
    } catch (err) {
      this._error = err?.message || "Failed to start playback.";
      this._render();
    }
  }

  _syncViewAssistHold(active) {
    if (!this._hass) return;
    let vaEntity = null;
    try {
      vaEntity = this._config?.view_assist_sensor || localStorage.getItem("view_assist_sensor");
    } catch {
      vaEntity = this._config?.view_assist_sensor || null;
    }
    if (!vaEntity || !this._hass.states?.[vaEntity]) return;
    const currentPath =
      window.location.pathname && window.location.pathname.includes("audiobooks")
        ? window.location.pathname
        : "";
    if (active && !currentPath) return;
    this._hass
      .callService("view_assist", "set_state", {
        entity_id: vaEntity,
        hold_path: active ? currentPath : null,
      })
      .catch(() => {});
  }

  async _safeAudioPlay() {
    try {
      await this._audio.play();
      this._autoplayBlocked = false;
    } catch (err) {
      if (err?.name !== "NotAllowedError") return;
      this._autoplayBlocked = true;
      this._isPlaying = false;
      this._isBuffering = false;
      this._closeActiveSession();
      let vaEntity = null;
      try {
        vaEntity = this._config?.view_assist_sensor || localStorage.getItem("view_assist_sensor");
      } catch {
        vaEntity = this._config?.view_assist_sensor || null;
      }
      const vaAttrs = vaEntity ? this._hass?.states?.[vaEntity]?.attributes : null;
      const targetMp =
        vaAttrs?.musicplayer_device || vaAttrs?.mediaplayer_device || "";
      if (targetMp && this._hass && !this._speakerFallbackAttempted) {
        this._speakerFallbackAttempted = true;
        try {
          await this._syncProgress();
          await this._hass.callService(
            "audiobookshelf_plus",
            "continue_listening",
            {
              entity_id: targetMp,
              user: this._me?.abs_username,
              seek: true,
            }
          );
          this._syncViewAssistHold(true);
          this._showToast("Playing on speaker (tap cover for browser audio)");
        } catch {
          this._showToast("Autoplay blocked — tap cover to play");
        }
      } else {
        this._showToast("Autoplay blocked — tap cover to play");
      }
      this._updatePlayerDom();
    }
  }

  _seekGlobal(targetSeconds, autoplay = false) {
    if (!this._session || !this._session.tracks.length) return;
    const maxDur = this._session.duration || 0;
    const clamped = Math.max(0, maxDur > 0 ? Math.min(targetSeconds, maxDur - 0.5) : targetSeconds);
    const tracks = this._session.tracks;
    let idx = tracks.findIndex(
      (t) => clamped >= t.start_offset && clamped < t.start_offset + t.duration
    );
    if (idx === -1) idx = tracks.length - 1;

    const track = tracks[idx];
    const localOffset = Math.max(0, clamped - track.start_offset);
    const trackChanged = idx !== this._trackIndex || !this._audio.src;
    this._trackIndex = idx;
    this._globalTime = clamped;

    const applySeek = () => {
      try {
        this._audio.currentTime = localOffset;
        this._audio.playbackRate = this._playbackRate;
      } catch {
        // Ignore if metadata not ready yet
      }
      if (autoplay || this._isPlaying) {
        this._safeAudioPlay();
      }
      this._updatePlayerDom();
    };

    if (trackChanged) {
      this._audio.src = track.stream_url;
      this._audio.addEventListener("loadedmetadata", applySeek, { once: true });
      this._audio.load();
    } else {
      applySeek();
    }
  }

  _togglePlay() {
    if (!this._session) return;
    if (this._isPlaying) {
      this._audio.pause();
    } else {
      if (
        this._lastPausedAt > 0 &&
        Date.now() - this._lastPausedAt > 15000 &&
        this._globalTime > 5
      ) {
        this._lastPausedAt = 0;
        this._seekGlobal(Math.max(0, this._globalTime - 5), true);
      } else {
        this._safeAudioPlay();
      }
    }
  }

  _skip(deltaSeconds) {
    if (!this._session) return;
    this._accumulateListened();
    this._seekGlobal(this._globalTime + deltaSeconds, this._isPlaying);
    this._syncProgress();
  }

  _jumpChapter(delta) {
    const chaps = this._session?.chapters;
    if (!chaps?.length) return;
    const cur = this._currentChapterIndex();
    const targetIdx = Math.max(0, Math.min(chaps.length - 1, (cur >= 0 ? cur : 0) + delta));
    this._accumulateListened();
    this._seekGlobal(chaps[targetIdx].start, this._isPlaying);
    this._syncProgress();
  }

  _cycleSpeed() {
    const rates = [1.0, 1.25, 1.5, 1.75, 2.0, 0.75];
    const idx = rates.indexOf(this._playbackRate);
    this._playbackRate = rates[(idx + 1) % rates.length];
    this._audio.playbackRate = this._playbackRate;
    this._savePlaybackRate(this._playbackRate);
    this._render();
  }

  _clearSleepTimer() {
    if (this._sleepTimer) {
      clearInterval(this._sleepTimer);
      this._sleepTimer = null;
    }
    this._sleepMode = "off";
    this._sleepEndsAt = 0;
  }

  _startSleepTimer(mode) {
    this._clearSleepTimer();
    this._sleepMode = mode;
    if (mode === "off") {
      this._render();
      return;
    }
    if (mode === "chapter") {
      const idx = this._currentChapterIndex();
      const chEnd = idx >= 0 ? this._session.chapters[idx].end : 0;
      const remMs = Math.max(5000, ((chEnd - this._globalTime) / this._playbackRate) * 1000);
      this._sleepEndsAt = Date.now() + remMs;
    } else {
      this._sleepEndsAt = Date.now() + Number(mode) * 60 * 1000;
    }
    this._sleepTimer = setInterval(() => {
      if (Date.now() >= this._sleepEndsAt) {
        this._clearSleepTimer();
        if (this._isPlaying) this._audio.pause();
        this._render();
      } else {
        const el = this.shadowRoot?.querySelector("#btn-sleep");
        if (el) el.textContent = this._sleepLabel();
      }
    }, 1000);
    this._render();
  }

  _cycleSleep() {
    const modes = ["off", "15", "30", "60", "chapter"];
    const next = modes[(modes.indexOf(this._sleepMode) + 1) % modes.length];
    this._startSleepTimer(next);
  }

  async _createBookmark(customTitle = "") {
    if (!this._hass || !this._session) return;
    const bmTime = Math.max(0, Math.floor(this._globalTime || 0));
    const title =
      (customTitle || "").trim() ||
      this._currentChapterTitle() ||
      `Bookmark @ ${this._fmtTime(bmTime)}`;
    try {
      await this._hass.callWS({
        type: "audiobookshelf_ui/create_bookmark",
        abs_user_id: this._selectedAbsUserId,
        item_id: this._session.item_id,
        time: bmTime,
        title,
      });
      this._showToast(`🔖 Saved bookmark @ ${this._fmtTime(bmTime)}`);
    } catch (err) {
      if (err?.code === "unknown_command") {
        this._error = "Restart Home Assistant once to enable bookmarks.";
        this._render();
      } else {
        this._error = err?.message || "Failed to save bookmark.";
        this._render();
      }
    }
  }

  async _deleteBookmark(itemId, time) {
    if (!this._hass || !itemId) return;
    try {
      await this._hass.callWS({
        type: "audiobookshelf_ui/delete_bookmark",
        abs_user_id: this._selectedAbsUserId,
        item_id: itemId,
        time,
      });
      if (this._detailItem && this._detailItem.id === itemId) {
        this._detailItem.bookmarks = (this._detailItem.bookmarks || []).filter(
          (b) => Math.floor(b.time) !== Math.floor(time)
        );
      }
      this._showToast("Bookmark deleted");
    } catch (err) {
      this._error = err?.message || "Failed to delete bookmark.";
      this._render();
    }
  }

  _sleepLabel() {
    if (this._sleepMode === "off") return "🌙 Sleep";
    const remSec = Math.max(0, Math.ceil((this._sleepEndsAt - Date.now()) / 1000));
    return `🌙 ${this._fmtTime(remSec)}`;
  }

  _stripHtml(html) {
    const tmp = document.createElement("div");
    tmp.innerHTML = String(html || "");
    return tmp.textContent || tmp.innerText || "";
  }

  async _syncProgress(isFinished = null) {
    if (!this._hass || !this._session) return;
    const timeListened = this._listenedSinceSync;
    this._listenedSinceSync = 0;
    try {
      await this._hass.callWS({
        type: "audiobookshelf_ui/sync",
        abs_user_id: this._selectedAbsUserId,
        item_id: this._session.item_id,
        episode_id: this._session.episode_id || null,
        session_id: this._session.session_id || null,
        current_time: this._globalTime,
        duration: this._session.duration || 0,
        time_listened: timeListened,
        is_finished: isFinished,
      });
    } catch {
      // Non-fatal
    }
  }

  async _handoffToSpeaker() {
    if (!this._hass || !this._handoffEntity) return;
    try {
      if (this._resolveUiStyle() === "absorb") {
        const frame = window.__absUiEngine?.absorbFrame || document.getElementById("absorb-frame");
        frame?.contentWindow?.postMessage(
          { type: "ha_absorb_control", command: "pause" },
          window.location.origin
        );
      } else {
        await this._syncProgress();
        if (this._isPlaying) this._audio.pause();
      }
      await this._hass.callService("audiobookshelf_plus", "continue_listening", {
        entity_id: this._handoffEntity,
        user: this._me?.abs_username,
        seek: true,
      });
      this._showToast("Sent to speaker");
    } catch (err) {
      this._error = err?.message || "Speaker handoff failed.";
      this._render();
    }
  }

  _fmtTime(sec) {
    if (!isFinite(sec) || sec < 0) sec = 0;
    const s = Math.floor(sec);
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    const r = s % 60;
    const pad = (n) => String(n).padStart(2, "0");
    return h > 0 ? `${h}:${pad(m)}:${pad(r)}` : `${m}:${pad(r)}`;
  }

  _fmtDurationHuman(sec) {
    if (!isFinite(sec) || sec <= 0) return "0m";
    const totalMin = Math.round(sec / 60);
    const h = Math.floor(totalMin / 60);
    const m = totalMin % 60;
    if (h > 0 && m > 0) return `${h}h ${m}m`;
    if (h > 0) return `${h}h`;
    return `${m}m`;
  }

  _currentChapterIndex() {
    if (!this._session?.chapters?.length) return -1;
    return this._session.chapters.findIndex(
      (c) => this._globalTime >= c.start && this._globalTime < c.end
    );
  }

  _currentChapterTitle() {
    const idx = this._currentChapterIndex();
    return idx >= 0 ? this._session.chapters[idx].title || "" : "";
  }

  _fallbackCoverDataUri(title = "", author = "") {
    const cleanTitle = String(title || "Untitled").trim() || "Untitled";
    const cleanAuthor = String(author || "").trim();
    const palettes = [
      ["#1e3a5f", "#0f172a", "#93c5fd"],
      ["#14532d", "#052e16", "#86efac"],
      ["#4c1d95", "#1e1b4b", "#c4b5fd"],
      ["#7c2d12", "#271007", "#fdba74"],
      ["#701a3c", "#2a0817", "#f9a8d4"],
      ["#1e293b", "#090d16", "#7dd3fc"],
    ];
    let hash = 0;
    for (let i = 0; i < cleanTitle.length; i += 1) {
      hash = (hash * 31 + cleanTitle.charCodeAt(i)) >>> 0;
    }
    const [c1, c2, accent] = palettes[hash % palettes.length];
    const words = cleanTitle.split(/\s+/);
    const lines = [];
    let cur = "";
    for (const w of words) {
      if ((cur + " " + w).trim().length <= 15) {
        cur = (cur + " " + w).trim();
      } else {
        if (cur) lines.push(cur);
        cur = w.length > 15 ? `${w.slice(0, 14)}…` : w;
      }
      if (lines.length === 4) break;
    }
    if (cur && lines.length < 4) lines.push(cur);
    const escXml = (s) =>
      String(s)
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;");
    const startY = 190 - ((lines.length - 1) * 34) / 2;
    const titleSvg = lines
      .map(
        (ln, idx) =>
          `<text x="210" y="${startY + idx * 36}" text-anchor="middle" fill="#f8fafc" font-family="system-ui,-apple-system,sans-serif" font-size="27" font-weight="700">${escXml(ln)}</text>`
      )
      .join("");
    const authorClip =
      cleanAuthor.length > 26 ? `${cleanAuthor.slice(0, 25)}…` : cleanAuthor;
    const authorSvg = authorClip
      ? `<text x="210" y="346" text-anchor="middle" fill="${accent}" font-family="system-ui,-apple-system,sans-serif" font-size="16" font-weight="500">${escXml(authorClip)}</text>`
      : "";
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 400 400"><defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0%" stop-color="${c1}"/><stop offset="100%" stop-color="${c2}"/></linearGradient></defs><rect width="400" height="400" fill="url(#g)"/><rect x="0" y="0" width="18" height="400" fill="rgba(0,0,0,0.28)"/><rect x="26" y="18" width="356" height="364" rx="10" fill="none" stroke="rgba(255,255,255,0.16)" stroke-width="2"/><line x1="80" y1="92" x2="340" y2="92" stroke="${accent}" stroke-opacity="0.45" stroke-width="2"/>${titleSvg}${authorSvg}</svg>`;
    return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
  }

  _coverImgTag(coverUrl, title, author, cls = "", lazy = false) {
    const fallback = this._fallbackCoverDataUri(title, author);
    const src = coverUrl || fallback;
    const clsAttr = cls ? ` class="${cls}"` : "";
    const lazyAttr = lazy ? ` loading="lazy"` : "";
    return `<img${clsAttr} src="${this._escape(src)}" data-fallback-cover="${this._escape(fallback)}"${lazyAttr} alt="" />`;
  }

  _coverIconHtml() {
    if (this._isBuffering) {
      return `<svg viewBox="0 0 24 24" width="44" height="44" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"><circle cx="12" cy="12" r="9" opacity="0.35"/><path d="M12 3a9 9 0 0 1 9 9"/></svg>`;
    }
    if (this._isPlaying) {
      return `<svg viewBox="0 0 24 24" width="44" height="44" fill="currentColor"><rect x="6" y="4" width="4" height="16" rx="1.2"/><rect x="14" y="4" width="4" height="16" rx="1.2"/></svg>`;
    }
    return `<svg viewBox="0 0 24 24" width="44" height="44" fill="currentColor"><path d="M7 4.5v15l12.5-7.5L7 4.5z"/></svg>`;
  }

  _updatePlayerDom() {
    const root = this.shadowRoot;
    if (!root || !this._session) return;
    const dur = this._session.duration || 0;
    const pct = dur > 0 ? Math.min(100, Math.max(0, (this._globalTime / dur) * 100)) : 0;

    const range = root.querySelector("#seek-range");
    if (range) range.value = String(pct);
    const elapsedEl = root.querySelector("#time-elapsed");
    if (elapsedEl) elapsedEl.textContent = this._fmtTime(this._globalTime);
    const totalEl = root.querySelector("#time-total");
    if (totalEl) totalEl.textContent = this._fmtTime(dur);
    const chapEl = root.querySelector("#chapter-title");
    if (chapEl) chapEl.textContent = this._currentChapterTitle();
    const playBtn = root.querySelector("#btn-play-toggle");
    if (playBtn) {
      playBtn.classList.toggle("playing", Boolean(this._isPlaying));
      playBtn.title = this._isPlaying ? "Pause" : "Play";
    }
    const coverIcon = root.querySelector("#cover-play-icon");
    if (coverIcon) {
      coverIcon.innerHTML = this._coverIconHtml();
    }
    const miniPlay = root.querySelector("#mini-play-toggle");
    if (miniPlay) {
      miniPlay.textContent = this._isBuffering ? "⏳" : this._isPlaying ? "⏸" : "▶";
    }

    const activeIdx = this._currentChapterIndex();
    root.querySelectorAll(".chap-row").forEach((el) => {
      const idx = Number(el.getAttribute("data-chap-idx"));
      el.classList.toggle("active", idx === activeIdx);
    });
  }

  _escape(str) {
    return String(str ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  _mediaPlayers() {
    if (!this._hass?.states) return [];
    return Object.keys(this._hass.states)
      .filter((id) => id.startsWith("media_player.") && !id.startsWith("media_player.audiobookshelf_plus_"))
      .sort()
      .map((id) => ({
        id,
        name: this._hass.states[id]?.attributes?.friendly_name || id,
      }));
  }

  _renderUserBadge() {
    const users = this._me?.available_users || [];
    if (users.length > 1) {
      return `
        <select id="profile-select" class="profile-select" title="Switch Audiobookshelf profile">
          ${users
            .map(
              (u) =>
                `<option value="${this._escape(u.abs_user_id)}" ${u.abs_user_id === this._me.abs_user_id ? "selected" : ""}>${this._escape(u.username)}</option>`
            )
            .join("")}
        </select>
      `;
    }
    if (this._me?.abs_username) {
      return `<span id="user-pill" class="user-pill">${this._escape(this._me.abs_username)}</span>`;
    }
    return "";
  }

  _renderPinModal() {
    if (!this._showPinModal) return "";
    const dots = "•".repeat(this._pinValue.length) || "Enter code";
    return `
      <div class="modal-backdrop">
        <div class="modal-card">
          <h3 style="margin:0 0 8px;">Unlock Explicit Content</h3>
          <div class="pin-display">${this._escape(dots)}</div>
          ${this._pinError ? `<div class="pin-error">${this._escape(this._pinError)}</div>` : ""}
          <div class="keypad">
            ${["1","2","3","4","5","6","7","8","9","Clear","0","⌫"].map((k) =>
              `<button class="key-btn" data-key="${k}">${k}</button>`
            ).join("")}
          </div>
          <div class="modal-actions">
            <button class="tab-btn" id="pin-cancel">Cancel</button>
            <button class="tab-btn active" id="pin-submit">Unlock</button>
          </div>
        </div>
      </div>
    `;
  }

  async _setItemFinished(item, isFinished) {
    if (!item || !this._hass) return;
    try {
      const dur = item.duration || 0;
      await this._hass.callWS({
        type: "audiobookshelf_ui/sync",
        abs_user_id: this._selectedAbsUserId,
        item_id: item.id,
        episode_id: item.episode_id || null,
        current_time: isFinished ? dur : 0,
        duration: dur,
        time_listened: 0,
        is_finished: isFinished,
      });
      item.is_finished = isFinished;
      item.progress = isFinished ? 1 : 0;
      item.current_time = isFinished ? dur : 0;
      if (this._detailItem && this._detailItem.id === item.id) {
        this._detailItem.is_finished = isFinished;
        this._detailItem.progress = item.progress;
        this._detailItem.current_time = item.current_time;
      }
      this._render();
      this._loadHomeData();
    } catch (err) {
      this._error = err?.message || "Failed to update played status.";
      this._render();
    }
  }

  async _removeFromContinueListening(item) {
    if (!item || !this._hass) return;
    try {
      await this._hass.callWS({
        type: "audiobookshelf_ui/remove_continue",
        abs_user_id: this._selectedAbsUserId,
        item_id: item.id,
        episode_id: item.episode_id || null,
      });
      this._continueItems = this._continueItems.filter(
        (c) => !(c.id === item.id && (c.episode_id || null) === (item.episode_id || null))
      );
      this._render();
      this._loadHomeData();
    } catch (err) {
      if (err?.code === "unknown_command") {
        this._error =
          "Restart Home Assistant once to enable 'Remove from Continue Listening'.";
      } else {
        this._error = err?.message || "Failed to remove from Continue Listening.";
      }
      this._render();
    }
  }

  _renderContextMenu() {
    if (!this._contextMenu?.item) return "";
    const { item, source } = this._contextMenu;
    const pct = Math.min(100, Math.max(0, Math.round((item.progress || 0) * 100)));
    const showPlayLabel =
      item.progress > 0 && !item.is_finished ? "▶ Resume" : "▶ Play";
    const showMarkPlayed = !item.is_finished;
    const showMarkUnplayed = Boolean(item.is_finished || item.progress > 0);
    const showRemoveContinue =
      source === "cont" || (item.progress > 0 && !item.is_finished);
    const showViewSeries = Boolean(item.series_id || item.series_name || item.series_title);

    return `
      <div class="modal-backdrop" id="ctx-backdrop">
        <div class="ctx-card" id="ctx-card">
          <div class="ctx-header">
            ${this._coverImgTag(item.cover_url, item.title, item.author, "ctx-thumb")}
            <div class="ctx-meta">
              <div class="ctx-title">${this._escape(item.title)}</div>
              <div class="ctx-sub">${this._escape(
                item.episode_title || item.author || ""
              )}${pct > 0 ? ` · ${pct}%` : ""}</div>
            </div>
          </div>
          <div class="ctx-actions">
            <button class="ctx-btn primary" id="ctx-play">${showPlayLabel}</button>
            <button class="ctx-btn" id="ctx-details">ℹ View Details</button>
            ${
              showViewSeries
                ? `<button class="ctx-btn" id="ctx-view-series">📚 View Series${
                    item.series_name || item.series_title
                      ? ` (${this._escape(item.series_name || item.series_title)})`
                      : ""
                  }</button>`
                : ""
            }
            ${
              showMarkPlayed
                ? `<button class="ctx-btn" id="ctx-mark-played">✓ Mark as Played</button>`
                : ""
            }
            ${
              showMarkUnplayed
                ? `<button class="ctx-btn" id="ctx-mark-unplayed">↺ Mark as Unplayed</button>`
                : ""
            }
            ${
              showRemoveContinue
                ? `<button class="ctx-btn danger" id="ctx-remove-continue">✕ Remove from Continue Listening</button>`
                : ""
            }
            <button class="ctx-btn cancel" id="ctx-cancel">Cancel</button>
          </div>
        </div>
      </div>
    `;
  }

  _render() {
    const root = this.shadowRoot;
    if (!root) return;
    const prevScroll = root.querySelector(".content")?.scrollTop || 0;
    const sameTab = this._renderedTab === this._tab;

    const styles = `
      <style>
        :host {
          display: block;
          height: 100%;
          width: 100%;
          box-sizing: border-box;
          font-family: var(--paper-font-body1_-_font-family, Roboto, sans-serif);
          color: #f4f5f7;
        }
        .shell {
          position: relative;
          display: flex;
          flex-direction: column;
          height: 100%;
          min-height: 460px;
          background: linear-gradient(160deg, #111625 0%, #1a2236 60%, #121722 100%);
          border-radius: var(--ha-card-border-radius, 16px);
          overflow-x: clip;
          box-sizing: border-box;
        }
        .topbar {
          position: sticky;
          top: 0;
          z-index: 15;
          display: flex;
          align-items: center;
          justify-content: space-between;
          gap: 12px;
          padding: 12px 16px;
          background: rgba(17, 22, 37, 0.96);
          backdrop-filter: blur(8px);
          border-bottom: 1px solid rgba(255,255,255,0.08);
          flex-wrap: wrap;
        }
        .brand {
          display: flex;
          align-items: center;
          gap: 10px;
          font-weight: 600;
          font-size: 16px;
          user-select: none;
        }
        #brand-trigger {
          cursor: pointer;
          touch-action: manipulation;
          padding: 4px 2px;
        }
        .user-pill, .profile-select {
          font-size: 12px;
          padding: 4px 10px;
          border-radius: 999px;
          background: rgba(99, 179, 237, 0.16);
          color: #90cdf4;
          border: 1px solid rgba(99, 179, 237, 0.35);
        }
        .profile-select {
          cursor: pointer;
          outline: none;
        }
        .profile-select option {
          background: #1a2236;
          color: #f4f5f7;
        }
        .lock-btn {
          font-size: 12px;
          padding: 4px 10px;
          border-radius: 999px;
          background: rgba(245, 158, 11, 0.18);
          color: #fcd34d;
          border: 1px solid rgba(245, 158, 11, 0.4);
          cursor: pointer;
        }
        .tabs {
          display: flex;
          gap: 8px;
        }
        .tab-btn {
          background: rgba(255,255,255,0.07);
          color: #d6dce5;
          border: 1px solid transparent;
          border-radius: 10px;
          padding: 8px 14px;
          font-size: 14px;
          font-weight: 500;
          cursor: pointer;
        }
        .tab-btn.active {
          background: #3b82f6;
          color: #fff;
        }
        .content {
          flex: 1 1 auto;
          overflow-y: auto;
          padding: 16px;
        }
        .notice-box {
          max-width: 560px;
          margin: 40px auto;
          padding: 24px;
          border-radius: 14px;
          background: rgba(239, 68, 68, 0.12);
          border: 1px solid rgba(239, 68, 68, 0.4);
          text-align: center;
          line-height: 1.5;
        }
        .notice-box h2 {
          margin: 0 0 10px;
          color: #fca5a5;
          font-size: 20px;
        }
        .error-banner {
          margin-bottom: 12px;
          padding: 10px 14px;
          border-radius: 10px;
          background: rgba(239, 68, 68, 0.16);
          border: 1px solid rgba(239, 68, 68, 0.4);
          color: #fecaca;
          font-size: 13px;
        }
        .stats-bar {
          display: flex;
          gap: 10px;
          flex-wrap: wrap;
          margin-bottom: 18px;
        }
        .stat-chip {
          flex: 1 1 120px;
          background: rgba(255,255,255,0.05);
          border: 1px solid rgba(255,255,255,0.08);
          border-radius: 12px;
          padding: 10px 14px;
        }
        .stat-label {
          font-size: 11px;
          text-transform: uppercase;
          letter-spacing: 0.05em;
          color: #94a3b8;
        }
        .stat-value {
          font-size: 18px;
          font-weight: 700;
          margin-top: 2px;
        }
        .section-title {
          margin: 18px 0 10px;
          font-size: 16px;
          font-weight: 600;
        }
        .section-title:first-child {
          margin-top: 0;
        }
        .lib-bar {
          display: flex;
          gap: 10px;
          align-items: center;
          flex-wrap: wrap;
          margin-bottom: 14px;
        }
        .lib-pills {
          display: flex;
          gap: 8px;
          flex-wrap: wrap;
        }
        .lib-pill {
          padding: 7px 13px;
          border-radius: 999px;
          background: rgba(255,255,255,0.08);
          color: #e2e8f0;
          border: 1px solid rgba(255,255,255,0.12);
          cursor: pointer;
          font-size: 13px;
        }
        .lib-pill.active {
          background: #2563eb;
          border-color: #60a5fa;
          color: #fff;
        }
        .search-input {
          flex: 1 1 200px;
          min-width: 160px;
          padding: 9px 12px;
          border-radius: 10px;
          border: 1px solid rgba(255,255,255,0.18);
          background: rgba(0,0,0,0.28);
          color: #fff;
          font-size: 14px;
        }
        .grid {
          display: grid;
          grid-template-columns: repeat(auto-fill, minmax(150px, 1fr));
          gap: 14px;
        }
        .book-card {
          background: rgba(255,255,255,0.05);
          border: 1px solid rgba(255,255,255,0.08);
          border-radius: 12px;
          overflow: hidden;
          cursor: pointer;
          display: flex;
          flex-direction: column;
          transition: transform 0.12s ease, background 0.12s ease;
          user-select: none;
          -webkit-user-select: none;
          -webkit-touch-callout: none;
        }
        .book-card:active {
          transform: scale(0.98);
        }
        .cover-wrap {
          position: relative;
          aspect-ratio: 1 / 1;
          background: #0d111c;
        }
        .cover-wrap img {
          width: 100%;
          height: 100%;
          object-fit: contain;
          background: #0d111c;
          display: block;
          pointer-events: none;
          -webkit-user-drag: none;
        }
        .prog-badge {
          position: absolute;
          top: 8px;
          right: 8px;
          padding: 2px 7px;
          border-radius: 999px;
          background: rgba(15, 23, 42, 0.85);
          color: #7dd3fc;
          font-size: 11px;
          font-weight: 600;
        }
        .prog-bar {
          position: absolute;
          left: 0;
          right: 0;
          bottom: 0;
          height: 5px;
          background: rgba(0,0,0,0.6);
        }
        .prog-fill {
          height: 100%;
          background: #38bdf8;
        }
        .book-meta {
          padding: 10px;
        }
        .book-title {
          font-size: 14px;
          font-weight: 600;
          line-height: 1.25;
          display: -webkit-box;
          -webkit-line-clamp: 2;
          -webkit-box-orient: vertical;
          overflow: hidden;
        }
        .book-author {
          margin-top: 4px;
          font-size: 12px;
          color: #94a3b8;
          white-space: nowrap;
          overflow: hidden;
          text-overflow: ellipsis;
        }
        .book-sub {
          margin-top: 4px;
          font-size: 11px;
          color: #7dd3fc;
        }
        .player-wrap {
          max-width: 620px;
          width: 100%;
          margin: 0 auto;
          display: flex;
          flex-direction: column;
          align-items: center;
          gap: 10px;
          text-align: center;
          box-sizing: border-box;
        }
        .player-stage {
          display: flex;
          align-items: center;
          justify-content: center;
          gap: 12px;
          width: 100%;
          max-width: 100%;
        }
        .side-controls {
          display: flex;
          flex-direction: column;
          gap: 8px;
          flex-shrink: 0;
        }
        .cover-play-btn {
          position: relative;
          padding: 0;
          border: 2px solid rgba(96, 165, 250, 0.45);
          border-radius: 16px;
          background: rgba(15, 23, 42, 0.7);
          cursor: pointer;
          overflow: hidden;
          flex-shrink: 0;
          box-shadow: 0 12px 32px rgba(0,0,0,0.5);
          transition: transform 0.12s ease, border-color 0.15s ease;
        }
        .cover-play-btn:active {
          transform: scale(0.97);
        }
        .cover-play-btn.playing {
          border-color: #38bdf8;
        }
        .player-cover {
          display: block;
          width: min(176px, 34vh);
          height: min(176px, 34vh);
          object-fit: contain;
          background: #0d111c;
        }
        .cover-placeholder {
          display: flex;
          align-items: center;
          justify-content: center;
          font-size: 48px;
          background: rgba(30, 41, 59, 0.85);
          color: #94a3b8;
        }
        .cover-play-overlay {
          position: absolute;
          inset: 0;
          display: flex;
          align-items: center;
          justify-content: center;
          color: #fff;
          background: rgba(15, 23, 42, 0.24);
          filter: drop-shadow(0 2px 8px rgba(0, 0, 0, 0.85));
          transition: background 0.15s ease, opacity 0.15s ease;
        }
        .cover-play-btn.playing .cover-play-overlay {
          background: transparent;
          opacity: 0.78;
        }
        .player-title {
          font-size: 20px;
          font-weight: 700;
        }
        .player-sub {
          font-size: 14px;
          color: #94a3b8;
        }
        .chapter-label {
          font-size: 13px;
          color: #7dd3fc;
          min-height: 18px;
          margin-top: 4px;
        }
        .seek-box {
          width: 100%;
        }
        .seek-box input[type="range"] {
          width: 100%;
          accent-color: #38bdf8;
          height: 8px;
          cursor: pointer;
        }
        .time-row {
          display: flex;
          justify-content: space-between;
          font-size: 12px;
          color: #cbd5e1;
          margin-top: 4px;
          font-variant-numeric: tabular-nums;
        }
        .controls {
          display: flex;
          align-items: center;
          justify-content: center;
          gap: 10px;
          flex-wrap: wrap;
        }
        .ctrl-btn {
          background: rgba(255,255,255,0.1);
          color: #fff;
          border: 1px solid rgba(255,255,255,0.15);
          border-radius: 12px;
          padding: 10px 14px;
          font-size: 14px;
          font-weight: 600;
          cursor: pointer;
          min-width: 64px;
        }
        .ctrl-btn.compact {
          padding: 10px 12px;
          min-width: 72px;
          font-size: 14px;
        }
        .ctrl-btn.primary {
          background: #3b82f6;
          border-color: #60a5fa;
          padding: 14px 26px;
          font-size: 17px;
        }
        .player-actions {
          display: flex;
          gap: 10px;
          align-items: center;
          justify-content: center;
          flex-wrap: wrap;
        }
        .chap-drawer {
          width: 100%;
          max-height: 260px;
          overflow-y: auto;
          background: rgba(0,0,0,0.28);
          border: 1px solid rgba(255,255,255,0.1);
          border-radius: 12px;
          padding: 8px;
          text-align: left;
          box-sizing: border-box;
        }
        .chap-row {
          display: flex;
          justify-content: space-between;
          align-items: center;
          gap: 10px;
          padding: 9px 12px;
          border-radius: 8px;
          cursor: pointer;
          font-size: 13px;
        }
        .chap-row:hover {
          background: rgba(255,255,255,0.06);
        }
        .chap-row.active {
          background: rgba(56, 189, 248, 0.18);
          color: #7dd3fc;
          font-weight: 600;
        }
        .chap-time {
          font-size: 12px;
          color: #94a3b8;
          font-variant-numeric: tabular-nums;
          flex-shrink: 0;
        }
        .handoff-row {
          display: flex;
          gap: 8px;
          align-items: center;
          justify-content: center;
          flex-wrap: wrap;
        }
        .handoff-row select {
          padding: 8px 10px;
          border-radius: 8px;
          background: rgba(0,0,0,0.35);
          color: #fff;
          border: 1px solid rgba(255,255,255,0.18);
        }
        .mini-bar {
          position: sticky;
          bottom: 0;
          z-index: 14;
          display: flex;
          align-items: center;
          gap: 12px;
          padding: 10px 14px;
          background: rgba(15, 23, 42, 0.96);
          border-top: 1px solid rgba(255,255,255,0.12);
          cursor: pointer;
        }
        .mini-bar img {
          width: 44px;
          height: 44px;
          border-radius: 8px;
          object-fit: cover;
        }
        .mini-info {
          flex: 1;
          min-width: 0;
        }
        .mini-title {
          font-size: 14px;
          font-weight: 600;
          white-space: nowrap;
          overflow: hidden;
          text-overflow: ellipsis;
        }
        .ep-list {
          display: flex;
          flex-direction: column;
          gap: 8px;
        }
        .ep-row {
          display: flex;
          justify-content: space-between;
          align-items: center;
          padding: 12px 14px;
          border-radius: 10px;
          background: rgba(255,255,255,0.06);
          cursor: pointer;
        }
        .detail-wrap {
          max-width: 780px;
          margin: 0 auto;
        }
        .detail-hero {
          display: flex;
          gap: 18px;
          flex-wrap: wrap;
          align-items: flex-start;
          margin-bottom: 18px;
        }
        .detail-cover {
          width: 170px;
          height: 170px;
          border-radius: 14px;
          object-fit: contain;
          background: #0d111c;
          flex-shrink: 0;
          box-shadow: 0 10px 28px rgba(0,0,0,0.45);
        }
        .detail-info {
          flex: 1 1 240px;
        }
        .detail-title {
          font-size: 22px;
          font-weight: 700;
          margin: 0 0 4px;
        }
        .detail-sub {
          font-size: 14px;
          color: #cbd5e1;
          margin-bottom: 8px;
        }
        .detail-meta-grid {
          display: flex;
          flex-wrap: wrap;
          gap: 8px;
          margin: 10px 0 14px;
        }
        .meta-tag {
          font-size: 12px;
          padding: 4px 10px;
          border-radius: 999px;
          background: rgba(255,255,255,0.08);
          color: #e2e8f0;
        }
        .meta-btn {
          font-size: 12px;
          padding: 4px 11px;
          border-radius: 999px;
          background: rgba(99, 102, 241, 0.18);
          border: 1px solid rgba(129, 140, 248, 0.4);
          color: #e0e7ff;
          cursor: pointer;
          font-family: inherit;
          transition: background 0.15s, border-color 0.15s;
        }
        .meta-btn:hover {
          background: rgba(99, 102, 241, 0.34);
          border-color: rgba(165, 180, 252, 0.7);
        }
        .subpage-hero {
          display: flex;
          gap: 16px;
          align-items: center;
          margin-bottom: 16px;
          flex-wrap: wrap;
        }
        .subpage-avatar {
          width: 84px;
          height: 84px;
          border-radius: 50%;
          object-fit: cover;
          background: #162033;
          display: flex;
          align-items: center;
          justify-content: center;
          font-size: 34px;
          flex-shrink: 0;
        }
        .detail-synopsis {
          background: rgba(255,255,255,0.04);
          border: 1px solid rgba(255,255,255,0.08);
          border-radius: 12px;
          padding: 14px;
          font-size: 14px;
          line-height: 1.55;
          color: #d6dce5;
          margin-bottom: 18px;
          white-space: pre-line;
        }
        .pager {
          display: flex;
          justify-content: center;
          gap: 10px;
          margin-top: 16px;
        }
        .modal-backdrop {
          position: fixed;
          inset: 0;
          background: rgba(5, 8, 18, 0.82);
          backdrop-filter: blur(6px);
          display: flex;
          align-items: center;
          justify-content: center;
          z-index: 9999;
          padding: 16px;
        }
        .modal-card {
          width: 100%;
          max-width: 320px;
          background: #1e293b;
          border: 1px solid rgba(255,255,255,0.15);
          border-radius: 16px;
          padding: 20px;
          text-align: center;
        }
        .pin-display {
          padding: 10px;
          border-radius: 10px;
          background: rgba(0,0,0,0.35);
          font-size: 20px;
          letter-spacing: 4px;
          margin-bottom: 10px;
          min-height: 28px;
        }
        .pin-error {
          color: #fca5a5;
          font-size: 12px;
          margin-bottom: 8px;
        }
        .keypad {
          display: grid;
          grid-template-columns: repeat(3, 1fr);
          gap: 8px;
          margin-bottom: 14px;
        }
        .key-btn {
          padding: 12px 8px;
          border-radius: 10px;
          background: rgba(255,255,255,0.1);
          color: #fff;
          border: 1px solid rgba(255,255,255,0.12);
          font-size: 16px;
          font-weight: 600;
          cursor: pointer;
        }
        .modal-actions {
          display: flex;
          justify-content: space-between;
          gap: 10px;
        }
        .modal-actions button {
          flex: 1;
        }
        .ctx-card {
          width: 100%;
          max-width: 360px;
          background: #1e293b;
          border: 1px solid rgba(255,255,255,0.16);
          border-radius: 16px;
          padding: 16px;
          box-shadow: 0 20px 44px rgba(0,0,0,0.55);
        }
        .ctx-header {
          display: flex;
          align-items: center;
          gap: 12px;
          margin-bottom: 14px;
          text-align: left;
        }
        .ctx-thumb {
          width: 52px;
          height: 52px;
          border-radius: 8px;
          object-fit: cover;
          background: #0d111c;
          flex-shrink: 0;
        }
        .ctx-meta {
          min-width: 0;
          flex: 1;
        }
        .ctx-title {
          font-size: 15px;
          font-weight: 700;
          white-space: nowrap;
          overflow: hidden;
          text-overflow: ellipsis;
        }
        .ctx-sub {
          font-size: 12px;
          color: #94a3b8;
          margin-top: 2px;
          white-space: nowrap;
          overflow: hidden;
          text-overflow: ellipsis;
        }
        .ctx-actions {
          display: flex;
          flex-direction: column;
          gap: 8px;
        }
        .ctx-btn {
          width: 100%;
          padding: 12px 14px;
          border-radius: 10px;
          border: 1px solid rgba(255,255,255,0.12);
          background: rgba(255,255,255,0.08);
          color: #f8fafc;
          font-size: 14px;
          font-weight: 600;
          text-align: left;
          cursor: pointer;
        }
        .ctx-btn:active {
          transform: scale(0.99);
        }
        .ctx-btn.primary {
          background: rgba(56, 189, 248, 0.22);
          border-color: rgba(56, 189, 248, 0.55);
          color: #e0f2fe;
        }
        .ctx-btn.danger {
          background: rgba(239, 68, 68, 0.14);
          border-color: rgba(239, 68, 68, 0.4);
          color: #fecaca;
        }
        .ctx-btn.cancel {
          background: transparent;
          border-color: rgba(255,255,255,0.1);
          color: #94a3b8;
          text-align: center;
          margin-top: 4px;
        }
        .toast-banner {
          position: fixed;
          bottom: 72px;
          left: 50%;
          transform: translateX(-50%);
          z-index: 9998;
          padding: 9px 16px;
          border-radius: 999px;
          background: rgba(15, 23, 42, 0.95);
          border: 1px solid rgba(56, 189, 248, 0.55);
          color: #e0f2fe;
          font-size: 13px;
          font-weight: 600;
          box-shadow: 0 10px 28px rgba(0,0,0,0.5);
          pointer-events: none;
        }
      </style>
    `;

    if (this._loading) {
      root.innerHTML = `${styles}<div class="shell"><div class="content"><div class="notice-box" style="background:rgba(255,255,255,0.05);border-color:rgba(255,255,255,0.12);">Loading Audiobookshelf…</div></div></div>`;
      return;
    }

    if (this._me && !this._me.mapped) {
      root.innerHTML = `
        ${styles}
        <div class="shell">
          <div class="content">
            <div class="notice-box">
              <h2>User Not Mapped</h2>
              <p>
                Signed in as Home Assistant user <strong>${this._escape(this._me.ha_user_name)}</strong>,
                which is not mapped to an Audiobookshelf account.
              </p>
              <p>
                Please open <strong>Settings → Devices &amp; Services → Audiobookshelf Plus → Configure</strong>
                or <strong>Audiobookshelf UI → Configure</strong> to map this user.
              </p>
            </div>
          </div>
        </div>
      `;
      return;
    }

    const errorHtml = this._error
      ? `<div class="error-banner">${this._escape(this._error)}</div>`
      : "";

    let bodyHtml = "";

    if (this._tab === "home") {
      const statsHtml = this._homeStats
        ? `<div class="stats-bar">
            <div class="stat-chip">
              <div class="stat-label">Listened Today</div>
              <div class="stat-value">${this._escape(this._fmtDurationHuman(this._homeStats.today))}</div>
            </div>
            <div class="stat-chip">
              <div class="stat-label">Total Listening</div>
              <div class="stat-value">${this._escape(this._fmtDurationHuman(this._homeStats.total_time))}</div>
            </div>
            <div class="stat-chip">
              <div class="stat-label">In Progress</div>
              <div class="stat-value">${this._continueItems.length}</div>
            </div>
            <button class="tab-btn" id="btn-refresh-home" title="Sync latest progress from server" style="align-self:stretch;">↻ Sync</button>
          </div>`
        : "";

      const contCards = this._continueItems.length
        ? `<div class="grid">${this._continueItems.map((it, idx) => this._renderItemCard(it, "cont", idx, true)).join("")}</div>`
        : `<p style="color:#94a3b8;">Nothing in progress right now. Switch to <strong>Libraries</strong> to find a book to play.</p>`;

      const shelvesHtml = (this._homeShelves || [])
        .map((sh, sIdx) => {
          if (!sh.entities?.length) return "";
          const cards =
            sh.type === "authors"
              ? sh.entities.map((au, idx) => this._renderAuthorCard(au, idx)).join("")
              : sh.entities
                  .map((it, idx) => this._renderItemCard(it, `shelf:${sIdx}`, idx, false))
                  .join("");
          return `<h3 class="section-title">${this._escape(sh.label)}</h3><div class="grid">${cards}</div>`;
        })
        .join("");

      bodyHtml = `
        ${statsHtml}
        <h3 class="section-title">Continue Listening</h3>
        ${contCards}
        ${shelvesHtml}
      `;
    } else if (this._tab === "library") {
      const libs = this._me?.libraries || [];
      const pills = libs
        .map(
          (l) =>
            `<button class="lib-pill ${l.id === this._selectedLibraryId ? "active" : ""}" data-lib="${this._escape(l.id)}">${this._escape(l.name)}</button>`
        )
        .join("");
      const viewPills = libs.length
        ? `<div class="lib-pills">
            <button class="lib-pill ${this._libView === "items" ? "active" : ""}" data-lib-view="items">Books</button>
            <button class="lib-pill ${this._libView === "series" ? "active" : ""}" data-lib-view="series">Series</button>
            <button class="lib-pill ${this._libView === "collections" ? "active" : ""}" data-lib-view="collections">Collections</button>
          </div>`
        : "";
      const filterRow =
        libs.length && this._libView === "items" && !this._searchQuery
          ? `<div class="lib-bar" style="margin-top:-4px;">
              <div class="lib-pills">
                ${[
                  ["all", "All"],
                  ["in_progress", "In Progress"],
                  ["unread", "Unread"],
                  ["finished", "Finished"],
                ]
                  .map(
                    ([val, label]) =>
                      `<button class="lib-pill ${this._libFilter === val ? "active" : ""}" data-lib-filter="${val}">${label}</button>`
                  )
                  .join("")}
              </div>
              <select id="lib-sort" class="profile-select" style="padding:7px 10px;font-size:13px;">
                <option value="addedAt" ${this._libSort === "addedAt" ? "selected" : ""}>Sort: Recently Added</option>
                <option value="title" ${this._libSort === "title" ? "selected" : ""}>Sort: Title (A–Z)</option>
                <option value="author" ${this._libSort === "author" ? "selected" : ""}>Sort: Author</option>
                <option value="duration" ${this._libSort === "duration" ? "selected" : ""}>Sort: Duration</option>
              </select>
            </div>`
          : "";
      const cards = !libs.length
        ? `<p style="color:#94a3b8;">No visible libraries.</p>`
        : this._libraryItems.length
        ? `<div class="grid">${this._libraryItems
            .map((it, idx) =>
              it.kind === "series" || it.kind === "collection"
                ? this._renderGroupCard(it)
                : this._renderItemCard(it, "lib", idx, false)
            )
            .join("")}</div>`
        : `<p style="color:#94a3b8;">No items found.</p>`;
      const hasMore = !this._searchQuery && this._libraryItems.length < this._libraryTotal;
      bodyHtml = `
        <div class="lib-bar">
          <div class="lib-pills">${pills}</div>
          ${
            libs.length
              ? `<div style="display:flex;align-items:center;gap:6px;flex:1 1 200px;">
                  <input id="search-input" class="search-input" type="search" placeholder="Search title, author, or series…" value="${this._escape(this._searchQuery)}" />
                  ${this._searchQuery ? `<button class="tab-btn" id="search-clear" title="Clear search" style="padding:8px 10px;">✕</button>` : ""}
                </div>`
              : ""
          }
        </div>
        ${libs.length ? `<div class="lib-bar" style="margin-top:-4px;">${viewPills}</div>` : ""}
        ${filterRow}
        ${cards}
        ${
          hasMore
            ? `<div id="lib-sentinel" style="height:28px;display:flex;align-items:center;justify-content:center;color:#94a3b8;font-size:13px;margin-top:10px;">${
                this._libraryLoadingMore ? "Loading more…" : ""
              }</div>`
            : ""
        }
      `;
    } else if (this._tab === "detail" && this._detailItem) {
      const it = this._detailItem;
      const pct = Math.min(100, Math.max(0, Math.round((it.progress || 0) * 100)));
      const remaining = Math.max(0, (it.duration || 0) - (it.current_time || 0));
      const eps = it.episodes || [];
      const chaps = it.chapters || [];
      const genres = (it.genres || []).slice(0, 5);
      const synopsis = this._stripHtml(it.description || "").trim();

      const authorsList =
        Array.isArray(it.authors) && it.authors.length
          ? it.authors
          : it.author
          ? it.author
              .split(",")
              .map((s) => s.trim())
              .filter(Boolean)
              .map((name) => ({ id: "", name }))
          : [];
      const authorBtnsHtml = authorsList
        .map(
          (au) =>
            `<button class="meta-btn" data-open-author-id="${this._escape(au.id || "")}" data-open-author-name="${this._escape(au.name)}" data-library-id="${this._escape(it.library_id || "")}">👤 ${this._escape(au.name)}</button>`
        )
        .join("");

      const seriesList =
        Array.isArray(it.series_list) && it.series_list.length
          ? it.series_list
          : it.series
          ? it.series
              .split(",")
              .map((s) => s.trim())
              .filter(Boolean)
              .map((raw) => {
                const m = raw.match(/^(.*?)\s+#(\S+)$/);
                return m
                  ? { id: "", name: m[1].trim(), sequence: m[2] }
                  : { id: "", name: raw, sequence: null };
              })
          : [];
      const seriesBtnsHtml = seriesList
        .map((ser) => {
          const label = ser.sequence ? `${ser.name} #${ser.sequence}` : ser.name;
          return `<button class="meta-btn" data-open-series-id="${this._escape(ser.id || "")}" data-open-series-name="${this._escape(ser.name)}" data-library-id="${this._escape(it.library_id || "")}">📚 ${this._escape(label)}</button>`;
        })
        .join("");

      const metaTags = [
        it.narrator ? `Narrator: ${it.narrator}` : "",
        it.published_year ? `Year: ${it.published_year}` : "",
        it.duration ? `Length: ${this._fmtDurationHuman(it.duration)}` : "",
        pct > 0 && !it.is_finished ? `${pct}% (${this._fmtDurationHuman(remaining)} left)` : "",
        it.is_finished ? "Finished" : "",
        ...genres,
      ]
        .filter(Boolean)
        .map((t) => `<span class="meta-tag">${this._escape(t)}</span>`)
        .join("");
      const metaRowHtml = `${authorBtnsHtml}${seriesBtnsHtml}${metaTags}`;

      const playBtnHtml =
        it.media_type === "podcast" && eps.length
          ? ""
          : `<div style="display:flex;gap:10px;flex-wrap:wrap;align-items:center;">
              <button class="ctrl-btn primary" id="detail-play-btn">${
                pct > 0 && !it.is_finished ? "▶ Resume" : "▶ Play"
              }</button>
              ${
                !it.is_finished
                  ? `<button class="tab-btn" id="detail-mark-played">✓ Mark as Played</button>`
                  : ""
              }
              ${
                it.is_finished || pct > 0
                  ? `<button class="tab-btn" id="detail-mark-unplayed">↺ Mark as Unplayed</button>`
                  : ""
              }
            </div>`;

      let displayEps = [...eps];
      if (!this._epSortNewest) {
        displayEps.reverse();
      }
      if (this._epFilterUnplayed) {
        displayEps = displayEps.filter((ep) => !ep.is_finished);
      }
      const epListHtml = eps.length
        ? `<div style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;margin:18px 0 10px;">
             <h3 class="section-title" style="margin:0;">Episodes (${displayEps.length}${this._epFilterUnplayed ? ` / ${eps.length}` : ""})</h3>
             <div style="display:flex;gap:8px;">
               <button class="tab-btn ${this._epFilterUnplayed ? "active" : ""}" id="ep-filter-unplayed" style="padding:5px 10px;font-size:12px;">Unplayed Only</button>
               <button class="tab-btn" id="ep-sort-toggle" style="padding:5px 10px;font-size:12px;">${this._epSortNewest ? "Newest First" : "Oldest First"}</button>
             </div>
           </div>
           <div class="ep-list">
             ${
               displayEps.length
                 ? displayEps
                     .map((ep) => {
                       const epPct = Math.round((ep.progress || 0) * 100);
                       const epStatus = ep.is_finished
                         ? "✓"
                         : epPct > 0
                         ? `${epPct}%`
                         : "";
                       return `
                       <div class="ep-row" data-ep="${this._escape(ep.id)}">
                         <span style="flex:1;min-width:0;padding-right:10px;">${this._escape(ep.title)}</span>
                         <span style="display:flex;align-items:center;gap:8px;flex-shrink:0;">
                           ${epStatus ? `<span style="color:#7dd3fc;font-size:12px;font-weight:600;">${epStatus}</span>` : ""}
                           <span style="color:#94a3b8;font-size:12px;">${this._fmtTime(ep.duration)}</span>
                           <button class="tab-btn" data-ep-toggle="${this._escape(ep.id)}" data-ep-finished="${ep.is_finished ? "1" : "0"}" data-ep-dur="${ep.duration || 0}" title="${ep.is_finished ? "Mark Unplayed" : "Mark Played"}" style="padding:3px 8px;font-size:11px;">${ep.is_finished ? "↺" : "✓"}</button>
                         </span>
                       </div>`;
                     })
                     .join("")
                 : `<p style="color:#94a3b8;">No unplayed episodes.</p>`
             }
           </div>`
        : "";

      const chapListHtml =
        !eps.length && chaps.length
          ? `<h3 class="section-title">Chapters (${chaps.length})</h3>
             <div class="chap-drawer">
               ${chaps
                 .map(
                   (c, idx) => `
                   <div class="chap-row" data-detail-chap="${idx}">
                     <span>${this._escape(c.title || `Chapter ${idx + 1}`)}</span>
                     <span class="chap-time">${this._fmtTime(c.start)}</span>
                   </div>`
                 )
                 .join("")}
             </div>`
          : "";

      const bookmarks = it.bookmarks || [];
      const bmListHtml = bookmarks.length
        ? `<h3 class="section-title">Bookmarks (${bookmarks.length})</h3>
           <div class="chap-drawer" style="margin-bottom:16px;">
             ${bookmarks
               .map(
                 (bm) => `
                 <div class="chap-row" data-bm-time="${bm.time}">
                   <span>🔖 ${this._escape(bm.title || "Bookmark")}</span>
                   <span style="display:flex;align-items:center;gap:10px;">
                     <span class="chap-time">${this._fmtTime(bm.time)}</span>
                     <button class="tab-btn" data-bm-del="${bm.time}" style="padding:2px 8px;font-size:11px;">✕</button>
                   </span>
                 </div>`
               )
               .join("")}
           </div>`
        : "";

      bodyHtml = `
        <div class="detail-wrap">
          <button class="tab-btn" id="detail-back" style="margin-bottom:14px;">← Back</button>
          <div class="detail-hero">
            ${this._coverImgTag(it.cover_url, it.title, it.author, "detail-cover")}
            <div class="detail-info">
              <h2 class="detail-title">${this._escape(it.title)}</h2>
              ${it.subtitle ? `<div class="detail-sub">${this._escape(it.subtitle)}</div>` : ""}
              <div class="detail-meta-grid">${metaRowHtml}</div>
              ${playBtnHtml}
            </div>
          </div>
          ${synopsis ? `<div class="detail-synopsis">${this._escape(synopsis)}</div>` : ""}
          ${bmListHtml}
          ${epListHtml}
          ${chapListHtml}
        </div>
      `;
    } else if (this._tab === "author" && this._authorPage) {
      const au = this._authorPage.author || {};
      const items = this._authorPage.items || [];
      const bio = this._stripHtml(au.description || "").trim();
      const cards = items.length
        ? `<div class="grid">${items.map((it, idx) => this._renderItemCard(it, "author", idx, false)).join("")}</div>`
        : `<p style="color:#94a3b8;">No books found for this author.</p>`;
      bodyHtml = `
        <div class="detail-wrap">
          <button class="tab-btn" id="subpage-back" style="margin-bottom:14px;">← Back</button>
          <div class="subpage-hero">
            ${
              au.image_url
                ? `<img class="subpage-avatar" src="${this._escape(au.image_url)}" alt="" />`
                : `<div class="subpage-avatar">👤</div>`
            }
            <div class="detail-info">
              <h2 class="detail-title">${this._escape(au.name || "Author")}</h2>
              <div class="detail-sub">${items.length} ${items.length === 1 ? "book" : "books"}</div>
            </div>
          </div>
          ${bio ? `<div class="detail-synopsis">${this._escape(bio)}</div>` : ""}
          ${cards}
        </div>
      `;
    } else if (this._tab === "series" && this._seriesPage) {
      const ser = this._seriesPage.series || {};
      const items = this._seriesPage.items || [];
      const desc = this._stripHtml(ser.description || "").trim();
      const cards = items.length
        ? `<div class="grid">${items.map((it, idx) => this._renderItemCard(it, "series", idx, false)).join("")}</div>`
        : `<p style="color:#94a3b8;">No books found in this series.</p>`;
      bodyHtml = `
        <div class="detail-wrap">
          <button class="tab-btn" id="subpage-back" style="margin-bottom:14px;">← Back</button>
          <div class="subpage-hero">
            <div class="subpage-avatar">📚</div>
            <div class="detail-info">
              <h2 class="detail-title">${this._escape(ser.name || "Series")}</h2>
              <div class="detail-sub">${items.length} ${items.length === 1 ? "book" : "books"} in series</div>
            </div>
          </div>
          ${desc ? `<div class="detail-synopsis">${this._escape(desc)}</div>` : ""}
          ${cards}
        </div>
      `;
    } else if (this._tab === "collection" && this._collectionPage) {
      const col = this._collectionPage.collection || {};
      const items = this._collectionPage.items || [];
      const desc = this._stripHtml(col.description || "").trim();
      const cards = items.length
        ? `<div class="grid">${items.map((it, idx) => this._renderItemCard(it, "collection", idx, false)).join("")}</div>`
        : `<p style="color:#94a3b8;">No books found in this collection.</p>`;
      bodyHtml = `
        <div class="detail-wrap">
          <button class="tab-btn" id="subpage-back" style="margin-bottom:14px;">← Back</button>
          <div class="subpage-hero">
            <div class="subpage-avatar">🗂️</div>
            <div class="detail-info">
              <h2 class="detail-title">${this._escape(col.name || "Collection")}</h2>
              <div class="detail-sub">${items.length} ${items.length === 1 ? "book" : "books"} in collection</div>
            </div>
          </div>
          ${desc ? `<div class="detail-synopsis">${this._escape(desc)}</div>` : ""}
          ${cards}
        </div>
      `;
    } else if (this._tab === "player" && this._session) {
      const dur = this._session.duration || 0;
      const pct = dur > 0 ? Math.min(100, Math.max(0, (this._globalTime / dur) * 100)) : 0;
      const players = this._mediaPlayers();
      const chapters = this._session.chapters || [];
      const activeChapIdx = this._currentChapterIndex();

      const chapterDrawer =
        this._showChapters && chapters.length
          ? `<div class="chap-drawer">
              ${chapters
                .map(
                  (c, idx) => `
                  <div class="chap-row ${idx === activeChapIdx ? "active" : ""}" data-chap-idx="${idx}">
                    <span>${this._escape(c.title || `Chapter ${idx + 1}`)}</span>
                    <span class="chap-time">${this._fmtTime(c.start)}</span>
                  </div>`
                )
                .join("")}
            </div>`
          : "";

      bodyHtml = `
        <div class="player-wrap">
          <div class="player-stage">
            <div class="side-controls">
              ${chapters.length ? `<button class="ctrl-btn compact" id="btn-prev-chap" title="Previous chapter">⏮ Ch</button>` : ""}
              <button class="ctrl-btn compact" data-skip="-30">-30s</button>
              <button class="ctrl-btn compact" data-skip="-10">-10s</button>
            </div>
            <button class="cover-play-btn ${this._isPlaying ? "playing" : ""}" id="btn-play-toggle" title="${this._isPlaying ? "Pause" : "Play"}">
              ${this._coverImgTag(this._session.cover_url, this._session.title, this._session.author, "player-cover")}
              <span class="cover-play-overlay" id="cover-play-icon">${this._coverIconHtml()}</span>
            </button>
            <div class="side-controls">
              ${chapters.length ? `<button class="ctrl-btn compact" id="btn-next-chap" title="Next chapter">Ch ⏭</button>` : ""}
              <button class="ctrl-btn compact" data-skip="30">+30s</button>
              <button class="ctrl-btn compact" data-skip="10">+10s</button>
            </div>
          </div>
          <div>
            <div class="player-title">${this._escape(this._session.title)}</div>
            <div class="player-sub">${this._escape(this._session.author)}</div>
            <div class="chapter-label" id="chapter-title">${this._escape(this._currentChapterTitle())}</div>
          </div>
          <div class="seek-box">
            <input id="seek-range" type="range" min="0" max="100" step="0.1" value="${pct}" />
            <div class="time-row">
              <span id="time-elapsed">${this._fmtTime(this._globalTime)}</span>
              <span id="time-total">${this._fmtTime(dur)}</span>
            </div>
          </div>
          <div class="player-actions">
            <button class="tab-btn" id="btn-speed">${this._playbackRate}x</button>
            <button class="tab-btn ${this._sleepMode !== "off" ? "active" : ""}" id="btn-sleep">${this._sleepLabel()}</button>
            <button class="tab-btn" id="btn-bookmark">🔖 Bookmark</button>
            ${
              chapters.length
                ? `<button class="tab-btn ${this._showChapters ? "active" : ""}" id="btn-chapters">Chapters (${chapters.length})</button>`
                : ""
            }
            <button class="tab-btn" id="btn-player-details">Details</button>
            <button class="tab-btn" id="btn-mark-finished">✓ Mark Played</button>
            <button class="tab-btn" id="btn-mark-unplayed">↺ Mark Unplayed</button>
            ${
              players.length
                ? `<div class="handoff-row">
                    <select id="handoff-select">
                      <option value="">Hand off to speaker…</option>
                      ${players.map((p) => `<option value="${this._escape(p.id)}" ${p.id === this._handoffEntity ? "selected" : ""}>${this._escape(p.name)}</option>`).join("")}
                    </select>
                    <button class="tab-btn" id="handoff-btn">Send</button>
                  </div>`
                : ""
            }
          </div>
          ${chapterDrawer}
        </div>
      `;
    }

    const miniBar =
      this._session && this._tab !== "player"
        ? `<div class="mini-bar" id="mini-bar">
            ${this._coverImgTag(this._session.cover_url, this._session.title, this._session.author)}
            <div class="mini-info">
              <div class="mini-title">${this._escape(this._session.title)}</div>
              <div class="book-author">${this._escape(this._session.author)}</div>
            </div>
            <button class="ctrl-btn" id="mini-play-toggle" style="min-width:48px;padding:8px 12px;">${this._isPlaying ? "⏸" : "▶"}</button>
          </div>`
        : "";

    const relockBtn =
      this._me?.explicit_policy && !this._me?.explicit_locked
        ? `<button class="lock-btn" id="btn-relock" title="Hide explicit content">🔓 Lock</button>`
        : "";

    const uiStyle = this._resolveUiStyle();
    if (uiStyle === "absorb" && this._me?.mapped && !this._loading) {
      const targetUser = this._me.abs_user_id || "";
      const targetKey = `${targetUser}:${this._unlockToken || ""}`;
      if (!this._absorbAuth || this._absorbAuthForUser !== targetKey) {
        if (!this._absorbLoading && !this._absorbError) {
          this._loadAbsorbAuth();
        }
      } else {
        const existingSlot = root.querySelector("#absorb-slot");
        const existingFrame = document.getElementById("absorb-frame");
        const desiredSrc = `${this._absorbAuth.absorb_proxy_url}?u=${encodeURIComponent(targetKey)}`;
        if (
          existingSlot &&
          existingFrame &&
          existingFrame.getAttribute("data-src") === desiredSrc &&
          !this._showPinModal
        ) {
          this._mountAbsorbIframe(desiredSrc);
          return;
        }
      }

      const targetSrc = this._absorbAuth
        ? `${this._absorbAuth.absorb_proxy_url}?u=${encodeURIComponent(targetKey)}`
        : "";
      const players = this._mediaPlayers();

      root.innerHTML = `
        ${styles}
        <div class="shell" style="height:100%;min-height:680px;">
          <div class="topbar">
            <div class="brand">
              <span id="brand-trigger">Audiobookshelf</span>
              <span style="font-size:10px;opacity:0.45;font-weight:400;margin-left:2px;">v0.7.0 · Absorb (Beta)</span>
              ${this._renderUserBadge()}
              ${relockBtn}
            </div>
            <div class="tabs" style="align-items:center;flex-wrap:wrap;">
              ${
                players.length
                  ? `<div style="display:flex;align-items:center;gap:6px;">
                      <select id="handoff-select" style="font-size:12px;padding:4px 8px;border-radius:8px;background:rgba(255,255,255,0.08);color:#f4f5f7;border:1px solid rgba(255,255,255,0.16);max-width:160px;">
                        <option value="">Hand off…</option>
                        ${players.map((p) => `<option value="${this._escape(p.id)}" ${p.id === this._handoffEntity ? "selected" : ""}>${this._escape(p.name)}</option>`).join("")}
                      </select>
                      <button class="tab-btn" id="handoff-btn" style="padding:5px 10px;font-size:12px;">Send</button>
                    </div>`
                  : ""
              }
              <button class="tab-btn" id="btn-switch-ui" data-target-ui="classic" title="Switch to Classic UI">Classic UI</button>
            </div>
          </div>
          ${
            this._absorbError
              ? `<div class="content"><div class="err-box">${this._escape(this._absorbError)}</div></div>`
              : this._absorbAuth
              ? `<div id="absorb-slot" style="flex:1;width:100%;height:100%;min-height:620px;background:#111318;"></div>`
              : `<div class="content"><div class="empty">Starting Absorb Web UI…</div></div>`
          }
          ${this._toast ? `<div class="toast-banner">${this._escape(this._toast)}</div>` : ""}
          ${this._renderPinModal()}
        </div>
      `;
      this._attachListeners();
      this._renderedTab = "absorb";
      if (this._absorbAuth && !this._absorbError) {
        this._mountAbsorbIframe(targetSrc);
        const slotEl = root.querySelector("#absorb-slot");
        if (slotEl && typeof ResizeObserver !== "undefined") {
          if (this._absorbObserver) this._absorbObserver.disconnect();
          this._absorbObserver = new ResizeObserver(() => this._syncAbsorbSlotRect());
          this._absorbObserver.observe(slotEl);
        }
      } else {
        this._hideAbsorbIframe();
      }
      return;
    }
    this._hideAbsorbIframe();

    const switchToAbsorbBtn = this._me?.absorb_enabled
      ? `<button class="tab-btn" id="btn-switch-ui" data-target-ui="absorb" title="Switch to Absorb Web UI (Beta)">Absorb (Beta)</button>`
      : "";

    root.innerHTML = `
      ${styles}
      <div class="shell">
        <div class="topbar">
          <div class="brand">
            <span id="brand-trigger">Audiobookshelf</span>
            <span style="font-size:10px;opacity:0.45;font-weight:400;margin-left:2px;letter-spacing:0;" title="Card version / persistent audio">v0.7.0</span>
            ${this._renderUserBadge()}
            ${relockBtn}
          </div>
          <div class="tabs">
            <button class="tab-btn ${this._tab === "home" ? "active" : ""}" data-tab="home">Home</button>
            <button class="tab-btn ${this._tab === "library" || this._tab === "episodes" ? "active" : ""}" data-tab="library">Libraries</button>
            ${this._session ? `<button class="tab-btn ${this._tab === "player" ? "active" : ""}" data-tab="player">Playing</button>` : ""}
            ${switchToAbsorbBtn}
          </div>
        </div>
        <div class="content">
          ${errorHtml}
          ${bodyHtml}
        </div>
        ${miniBar}
        ${this._toast ? `<div class="toast-banner">${this._escape(this._toast)}</div>` : ""}
        ${this._renderPinModal()}
        ${this._renderContextMenu()}
      </div>
    `;

    root.querySelectorAll("img[data-fallback-cover]").forEach((img) => {
      img.addEventListener("error", () => {
        const fb = img.dataset.fallbackCover;
        if (fb && img.src !== fb) {
          img.src = fb;
        }
      });
    });

    this._attachListeners();
    this._renderedTab = this._tab;
    if (sameTab) {
      const contentEl = root.querySelector(".content");
      if (contentEl) contentEl.scrollTop = prevScroll;
    }
  }

  _renderGroupCard(group) {
    const icon = group.kind === "collection" ? "🗂️" : "📚";
    return `
      <div class="book-card group-card" data-group-kind="${this._escape(group.kind)}" data-group-id="${this._escape(group.id)}" data-group-name="${this._escape(group.name)}" data-library-id="${this._escape(group.library_id || "")}">
        <div class="cover-wrap" style="display:flex;align-items:center;justify-content:center;background:#162033;">
          ${
            group.cover_url
              ? `<img src="${this._escape(group.cover_url)}" loading="lazy" alt="" />`
              : `<span style="font-size:34px;opacity:0.65;">${icon}</span>`
          }
        </div>
        <div class="book-meta">
          <div class="book-title">${this._escape(group.name)}</div>
          <div class="book-author">${group.num_books} ${group.num_books === 1 ? "book" : "books"}</div>
        </div>
      </div>
    `;
  }

  _renderAuthorCard(author, idx) {
    return `
      <div class="book-card author-card" data-author-id="${this._escape(author.id || "")}" data-author-name="${this._escape(author.name)}" data-library-id="${this._escape(author.library_id || "")}">
        <div class="cover-wrap" style="display:flex;align-items:center;justify-content:center;background:#162033;">
          ${
            author.image_url
              ? `<img src="${this._escape(author.image_url)}" loading="lazy" alt="" />`
              : `<span style="font-size:34px;opacity:0.5;">👤</span>`
          }
        </div>
        <div class="book-meta">
          <div class="book-title">${this._escape(author.name)}</div>
          <div class="book-author">${author.num_books} ${author.num_books === 1 ? "book" : "books"}</div>
        </div>
      </div>
    `;
  }

  _renderItemCard(item, source, idx, showRemaining) {
    const pct = Math.min(100, Math.max(0, Math.round((item.progress || 0) * 100)));
    const remaining = Math.max(0, (item.duration || 0) - (item.current_time || 0));
    const subText = item.series_name
      ? `${item.series_name}${item.series_count ? ` (${item.series_count})` : ""}`
      : showRemaining && remaining > 0
      ? `${this._fmtDurationHuman(remaining)} left`
      : "";
    const subHtml = subText ? `<div class="book-sub">${this._escape(subText)}</div>` : "";
    return `
      <div class="book-card" data-source="${source}" data-idx="${idx}">
        <div class="cover-wrap">
          ${this._coverImgTag(item.cover_url, item.title, item.author, "", true)}
          ${pct > 0 ? `<div class="prog-badge">${pct}%</div>` : ""}
          ${pct > 0 ? `<div class="prog-bar"><div class="prog-fill" style="width:${pct}%"></div></div>` : ""}
        </div>
        <div class="book-meta">
          <div class="book-title">${this._escape(item.title)}</div>
          <div class="book-author">${this._escape(item.episode_title || item.author || "")}</div>
          ${subHtml}
        </div>
      </div>
    `;
  }

  _attachListeners() {
    const root = this.shadowRoot;
    if (!root) return;

    root.querySelector("#brand-trigger")?.addEventListener("click", () => this._handleSecretTap());
    root.querySelector("#user-pill")?.addEventListener("click", () => this._handleSecretTap());
    root.querySelector("#btn-relock")?.addEventListener("click", () => this._relockExplicit());
    root.querySelector("#btn-switch-ui")?.addEventListener("click", (e) => {
      const target = e.currentTarget?.getAttribute("data-target-ui") || "classic";
      this._setUiStyleOverride(target);
    });
    root.querySelector("#btn-refresh-home")?.addEventListener("click", () => {
      this._loadHomeData();
      this._showToast("Syncing latest progress…");
    });

    root.querySelector("#profile-select")?.addEventListener("change", (e) => {
      this._switchProfile(e.target.value);
    });

    root.querySelectorAll("[data-key]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const k = btn.getAttribute("data-key");
        if (k === "Clear") this._pinValue = "";
        else if (k === "⌫") this._pinValue = this._pinValue.slice(0, -1);
        else this._pinValue += k;
        this._render();
      });
    });

    root.querySelector("#pin-cancel")?.addEventListener("click", () => {
      this._showPinModal = false;
      this._pinValue = "";
      this._pinError = "";
      this._render();
    });

    root.querySelector("#pin-submit")?.addEventListener("click", () => this._submitPin());

    root.querySelectorAll("[data-tab]").forEach((btn) => {
      btn.addEventListener("click", () => {
        this._tabStack = [];
        this._tab = btn.getAttribute("data-tab");
        if (this._tab === "home") this._loadHomeData();
        this._render();
      });
    });

    root.querySelectorAll("[data-lib]").forEach((btn) => {
      btn.addEventListener("click", () => {
        this._selectedLibraryId = btn.getAttribute("data-lib");
        this._selectedAuthorId = null;
        this._loadLibraryItems(0);
      });
    });

    root.querySelectorAll("[data-lib-view]").forEach((btn) => {
      btn.addEventListener("click", () => {
        this._libView = btn.getAttribute("data-lib-view") || "items";
        this._searchQuery = "";
        this._selectedAuthorId = null;
        this._loadLibraryItems(0);
      });
    });

    root.querySelectorAll("[data-lib-filter]").forEach((btn) => {
      btn.addEventListener("click", () => {
        this._libFilter = btn.getAttribute("data-lib-filter") || "all";
        this._loadLibraryItems(0);
      });
    });

    root.querySelector("#lib-sort")?.addEventListener("change", (e) => {
      this._libSort = e.target.value || "addedAt";
      this._loadLibraryItems(0);
    });

    root.querySelector("#search-clear")?.addEventListener("click", () => {
      this._searchQuery = "";
      this._selectedAuthorId = null;
      this._loadLibraryItems(0);
    });

    const searchInput = root.querySelector("#search-input");
    if (searchInput) {
      searchInput.addEventListener("input", (e) => {
        this._searchQuery = e.target.value;
        this._selectedAuthorId = null;
        clearTimeout(this._searchTimer);
        this._searchTimer = setTimeout(() => this._loadLibraryItems(0), 350);
      });
    }

    if (this._libObserver) {
      this._libObserver.disconnect();
      this._libObserver = null;
    }
    if (this._absorbObserver) {
      this._absorbObserver.disconnect();
      this._absorbObserver = null;
    }
    if (typeof this._hideAbsorbIframe === "function") {
      this._hideAbsorbIframe();
    }
    const sentinel = root.querySelector("#lib-sentinel");
    if (sentinel && typeof IntersectionObserver !== "undefined") {
      this._libObserver = new IntersectionObserver(
        (entries) => {
          if (
            entries.some((e) => e.isIntersecting) &&
            !this._libraryLoadingMore &&
            !this._searchQuery &&
            this._libraryItems.length < this._libraryTotal
          ) {
            this._loadLibraryItems(this._libraryPage + 1, true);
          }
        },
        { rootMargin: "300px" }
      );
      this._libObserver.observe(sentinel);
    }

    root.querySelectorAll(".author-card").forEach((card) => {
      card.addEventListener("click", () => {
        const name = card.getAttribute("data-author-name") || "";
        const authorId = card.getAttribute("data-author-id") || "";
        const libId = card.getAttribute("data-library-id") || "";
        this._openAuthor(authorId, name, libId);
      });
    });

    root.querySelectorAll(".group-card").forEach((card) => {
      card.addEventListener("click", () => {
        const kind = card.getAttribute("data-group-kind");
        const id = card.getAttribute("data-group-id") || "";
        const name = card.getAttribute("data-group-name") || "";
        const libId = card.getAttribute("data-library-id") || "";
        if (kind === "collection") this._openCollection(id, name);
        else this._openSeries(id, name, libId);
      });
    });

    const resolveCardItem = (card) => {
      const src = card.getAttribute("data-source") || "";
      const idx = Number(card.getAttribute("data-idx"));
      let item = null;
      if (src === "cont") item = this._continueItems[idx];
      else if (src === "author") item = this._authorPage?.items?.[idx] || null;
      else if (src === "series") item = this._seriesPage?.items?.[idx] || null;
      else if (src === "collection") item = this._collectionPage?.items?.[idx] || null;
      else if (src.startsWith("shelf:")) {
        const sIdx = Number(src.split(":")[1]);
        item = this._homeShelves?.[sIdx]?.entities?.[idx] || null;
      } else {
        item = this._libraryItems[idx];
      }
      return { item, src };
    };

    root.querySelectorAll(".book-card:not(.author-card):not(.group-card)").forEach((card) => {
      let pressTimer = null;
      let startX = 0;
      let startY = 0;

      const clearPress = () => {
        if (pressTimer) {
          clearTimeout(pressTimer);
          pressTimer = null;
        }
      };

      card.addEventListener("pointerdown", (e) => {
        if (e.button && e.button !== 0) return;
        this._longPressFired = false;
        startX = e.clientX;
        startY = e.clientY;
        clearPress();
        pressTimer = setTimeout(() => {
          pressTimer = null;
          const { item, src } = resolveCardItem(card);
          if (!item) return;
          this._longPressFired = true;
          this._contextMenu = { item, source: src };
          this._render();
        }, 480);
      });

      card.addEventListener("pointermove", (e) => {
        if (!pressTimer) return;
        if (Math.hypot(e.clientX - startX, e.clientY - startY) > 10) {
          clearPress();
        }
      });

      card.addEventListener("pointerup", clearPress);
      card.addEventListener("pointercancel", clearPress);

      card.addEventListener("contextmenu", (e) => {
        e.preventDefault();
        clearPress();
        const { item, src } = resolveCardItem(card);
        if (!item) return;
        this._contextMenu = { item, source: src };
        this._render();
      });

      card.addEventListener("click", () => {
        if (this._longPressFired) {
          this._longPressFired = false;
          return;
        }
        const { item } = resolveCardItem(card);
        if (item) this._openItemOrPlay(item);
      });
    });

    root.querySelector("#ctx-backdrop")?.addEventListener("click", (e) => {
      if (e.target.id === "ctx-backdrop") {
        this._contextMenu = null;
        this._render();
      }
    });
    root.querySelector("#ctx-cancel")?.addEventListener("click", () => {
      this._contextMenu = null;
      this._render();
    });
    root.querySelector("#ctx-play")?.addEventListener("click", () => {
      const item = this._contextMenu?.item;
      this._contextMenu = null;
      if (item) this._startPlayback(item.id, item.episode_id || null);
    });
    root.querySelector("#ctx-details")?.addEventListener("click", () => {
      const item = this._contextMenu?.item;
      this._contextMenu = null;
      if (item) this._openItemOrPlay(item);
    });
    root.querySelector("#ctx-view-series")?.addEventListener("click", () => {
      const item = this._contextMenu?.item;
      this._contextMenu = null;
      if (item) {
        this._openSeries(
          item.series_id || "",
          item.series_name || item.series_title || "",
          item.library_id || ""
        );
      }
    });
    root.querySelector("#ctx-mark-played")?.addEventListener("click", () => {
      const item = this._contextMenu?.item;
      this._contextMenu = null;
      if (item) this._setItemFinished(item, true);
    });
    root.querySelector("#ctx-mark-unplayed")?.addEventListener("click", () => {
      const item = this._contextMenu?.item;
      this._contextMenu = null;
      if (item) this._setItemFinished(item, false);
    });
    root.querySelector("#ctx-remove-continue")?.addEventListener("click", () => {
      const item = this._contextMenu?.item;
      this._contextMenu = null;
      if (item) this._removeFromContinueListening(item);
    });

    root.querySelector("#detail-back")?.addEventListener("click", () => this._goBack());
    root.querySelector("#subpage-back")?.addEventListener("click", () => this._goBack());

    root.querySelectorAll("[data-open-author-id]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const authorId = btn.getAttribute("data-open-author-id") || "";
        const authorName = btn.getAttribute("data-open-author-name") || "";
        const libId = btn.getAttribute("data-library-id") || "";
        this._openAuthor(authorId, authorName, libId);
      });
    });

    root.querySelectorAll("[data-open-series-id]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const seriesId = btn.getAttribute("data-open-series-id") || "";
        const seriesName = btn.getAttribute("data-open-series-name") || "";
        const libId = btn.getAttribute("data-library-id") || "";
        this._openSeries(seriesId, seriesName, libId);
      });
    });

    root.querySelector("#detail-play-btn")?.addEventListener("click", () => {
      if (this._detailItem) {
        this._startPlayback(this._detailItem.id, this._detailItem.episode_id || null);
      }
    });

    root.querySelector("#detail-mark-played")?.addEventListener("click", () => {
      if (this._detailItem) this._setItemFinished(this._detailItem, true);
    });
    root.querySelector("#detail-mark-unplayed")?.addEventListener("click", () => {
      if (this._detailItem) this._setItemFinished(this._detailItem, false);
    });

    root.querySelectorAll("[data-detail-chap]").forEach((row) => {
      row.addEventListener("click", () => {
        const idx = Number(row.getAttribute("data-detail-chap"));
        const ch = this._detailItem?.chapters?.[idx];
        if (this._detailItem && ch) {
          this._startPlayback(this._detailItem.id, this._detailItem.episode_id || null, ch.start);
        }
      });
    });

    root.querySelector("#ep-filter-unplayed")?.addEventListener("click", () => {
      this._epFilterUnplayed = !this._epFilterUnplayed;
      this._render();
    });

    root.querySelector("#ep-sort-toggle")?.addEventListener("click", () => {
      this._epSortNewest = !this._epSortNewest;
      this._render();
    });

    root.querySelectorAll("[data-ep]").forEach((row) => {
      row.addEventListener("click", (e) => {
        if (e.target.closest("[data-ep-toggle]")) return;
        const epId = row.getAttribute("data-ep");
        if (this._detailItem && epId) {
          this._startPlayback(this._detailItem.id, epId);
        }
      });
    });

    root.querySelectorAll("[data-ep-toggle]").forEach((btn) => {
      btn.addEventListener("click", (e) => {
        e.stopPropagation();
        const epId = btn.getAttribute("data-ep-toggle");
        const isFinished = btn.getAttribute("data-ep-finished") === "1";
        const dur = Number(btn.getAttribute("data-ep-dur") || 0);
        if (this._detailItem && epId) {
          const epObj = (this._detailItem.episodes || []).find((x) => x.id === epId);
          this._setItemFinished(
            {
              id: this._detailItem.id,
              episode_id: epId,
              duration: dur,
              is_finished: isFinished,
            },
            !isFinished
          ).then(() => {
            if (epObj) {
              epObj.is_finished = !isFinished;
              epObj.progress = !isFinished ? 1 : 0;
              this._render();
            }
          });
        }
      });
    });

    root.querySelectorAll("[data-bm-time]").forEach((row) => {
      row.addEventListener("click", (e) => {
        if (e.target.closest("[data-bm-del]")) return;
        const t = Number(row.getAttribute("data-bm-time"));
        if (this._detailItem && isFinite(t)) {
          this._startPlayback(this._detailItem.id, this._detailItem.episode_id || null, t);
        }
      });
    });

    root.querySelectorAll("[data-bm-del]").forEach((btn) => {
      btn.addEventListener("click", (e) => {
        e.stopPropagation();
        const t = Number(btn.getAttribute("data-bm-del"));
        if (this._detailItem && isFinite(t)) {
          this._deleteBookmark(this._detailItem.id, t);
        }
      });
    });

    root.querySelector("#btn-play-toggle")?.addEventListener("click", () => this._togglePlay());
    root.querySelector("#btn-prev-chap")?.addEventListener("click", () => this._jumpChapter(-1));
    root.querySelector("#btn-next-chap")?.addEventListener("click", () => this._jumpChapter(1));
    root.querySelector("#btn-speed")?.addEventListener("click", () => this._cycleSpeed());
    root.querySelector("#btn-sleep")?.addEventListener("click", () => this._cycleSleep());
    root.querySelector("#btn-bookmark")?.addEventListener("click", () => this._createBookmark());
    root.querySelector("#btn-player-details")?.addEventListener("click", () => {
      if (this._session) this._openItemOrPlay({ id: this._session.item_id });
    });
    root.querySelector("#btn-mark-finished")?.addEventListener("click", async () => {
      if (!this._session) return;
      if (this._isPlaying) this._audio.pause();
      this._globalTime = this._session.duration || this._globalTime;
      await this._syncProgress(true);
      this._tab = "home";
      await this._loadHomeData();
    });
    root.querySelector("#btn-mark-unplayed")?.addEventListener("click", async () => {
      if (!this._session) return;
      if (this._isPlaying) this._audio.pause();
      this._globalTime = 0;
      await this._syncProgress(false);
      this._tab = "home";
      await this._loadHomeData();
    });
    root.querySelector("#mini-play-toggle")?.addEventListener("click", (e) => {
      e.stopPropagation();
      this._togglePlay();
    });
    root.querySelector("#mini-bar")?.addEventListener("click", () => {
      this._tab = "player";
      this._render();
    });

    root.querySelectorAll("[data-skip]").forEach((btn) => {
      btn.addEventListener("click", () => {
        this._skip(Number(btn.getAttribute("data-skip")));
      });
    });

    root.querySelector("#btn-chapters")?.addEventListener("click", () => {
      this._showChapters = !this._showChapters;
      this._render();
    });

    root.querySelectorAll(".chap-row").forEach((row) => {
      row.addEventListener("click", () => {
        const idx = Number(row.getAttribute("data-chap-idx"));
        const ch = this._session?.chapters?.[idx];
        if (ch) {
          this._accumulateListened();
          this._seekGlobal(ch.start, true);
          this._syncProgress();
        }
      });
    });

    root.querySelector("#seek-range")?.addEventListener("change", (e) => {
      if (!this._session) return;
      const pct = Number(e.target.value) / 100;
      this._accumulateListened();
      this._seekGlobal(pct * (this._session.duration || 0), this._isPlaying);
      this._syncProgress();
    });

    root.querySelector("#handoff-select")?.addEventListener("change", (e) => {
      this._handoffEntity = e.target.value;
    });
    root.querySelector("#handoff-btn")?.addEventListener("click", () => this._handoffToSpeaker());
  }
}

if (!customElements.get("audiobookshelf-player-card")) {
  customElements.define("audiobookshelf-player-card", AudiobookshelfPlayerCard);
}

window.customCards = window.customCards || [];
window.customCards.push({
  type: "audiobookshelf-player-card",
  name: "Audiobookshelf Player Card",
  description: "Per-user Audiobookshelf browser and player backed by Audiobookshelf Plus user mappings.",
});

/* Persistent playback & floating Now-Playing indicator across Lovelace route changes */
(() => {
  function _absAccumulateListened(engine) {
    if (engine.lastSyncWall > 0) {
      const elapsed = (Date.now() - engine.lastSyncWall) / 1000;
      if (elapsed > 0 && elapsed < 120) {
        engine.listenedSinceSync += elapsed;
      }
    }
    engine.lastSyncWall = Date.now();
  }

  async function _absSyncProgress(engine, isFinished = null) {
    const hass = engine.hass || document.querySelector("home-assistant")?.hass;
    if (!hass || !engine.session) return;
    const timeListened = engine.listenedSinceSync;
    engine.listenedSinceSync = 0;
    try {
      await hass.callWS({
        type: "audiobookshelf_ui/sync",
        abs_user_id: engine.selectedAbsUserId,
        item_id: engine.session.item_id,
        episode_id: engine.session.episode_id || null,
        session_id: engine.session.session_id || null,
        current_time: engine.globalTime,
        duration: engine.session.duration || 0,
        time_listened: timeListened,
        is_finished: isFinished,
      });
    } catch {
      // Non-fatal
    }
  }

  function _absStopSyncTimer(engine) {
    if (engine.syncTimer) {
      clearInterval(engine.syncTimer);
      engine.syncTimer = null;
    }
  }

  function _absStartSyncTimer(engine) {
    _absStopSyncTimer(engine);
    engine.syncTimer = setInterval(() => {
      if (engine.isPlaying && engine.session) {
        _absAccumulateListened(engine);
        _absSyncProgress(engine);
      }
    }, 15000);
  }

  function _absClearSleepTimer(engine) {
    if (engine.sleepTimer) {
      clearInterval(engine.sleepTimer);
      engine.sleepTimer = null;
    }
    engine.sleepMode = "off";
    engine.sleepEndsAt = 0;
  }

  function _updateAbsFloatingPill() {
    if (typeof document === "undefined") return;
    const engine = window.__absUiEngine;
    if (!engine) return;
    const onAudiobooksRoute = (window.location.pathname || "").includes("/audiobooks");
    const cardConnected = Boolean(engine.activeCard && engine.activeCard.isConnected);
    const audioActive = Boolean(
      engine.isPlaying ||
      engine.duckedByAssistant ||
      engine.absorbPlaying ||
      (engine.audio && !engine.audio.paused && !engine.audio.ended)
    );
    const show = Boolean(
      ((engine.session && audioActive) || engine.absorbPlaying) && !cardConnected && !onAudiobooksRoute
    );
    window._haUpdateAbsPill = _updateAbsFloatingPill;

    let pill = document.getElementById("abs-ui-floating-player");
    if (!show) {
      if (pill) pill.style.display = "none";
      return;
    }

    if (!document.getElementById("abs-ui-floating-style")) {
      const st = document.createElement("style");
      st.id = "abs-ui-floating-style";
      st.textContent = `
        @keyframes absUiBarPulse {
          0%, 100% { transform: scaleY(0.45); opacity: 0.75; }
          50% { transform: scaleY(1); opacity: 1; }
        }
        #abs-ui-floating-player {
          position: fixed;
          top: 12px;
          right: 14px;
          z-index: 99999;
          display: inline-flex;
          align-items: center;
          gap: 9px;
          padding: 8px 14px;
          border-radius: 999px;
          background: rgba(15, 23, 42, 0.88);
          backdrop-filter: blur(10px);
          -webkit-backdrop-filter: blur(10px);
          border: 1px solid rgba(255, 213, 79, 0.55);
          box-shadow: 0 4px 18px rgba(0, 0, 0, 0.4);
          color: #ffffff;
          font-family: var(--paper-font-body1_-_font-family, system-ui, sans-serif);
          font-size: 13px;
          font-weight: 500;
          cursor: pointer;
          user-select: none;
          -webkit-tap-highlight-color: transparent;
        }
        #abs-ui-floating-player:active { transform: scale(0.97); }
        #abs-ui-floating-player .abs-eq {
          display: inline-flex;
          align-items: flex-end;
          gap: 2px;
          height: 14px;
        }
        #abs-ui-floating-player .abs-eq span {
          width: 3px;
          height: 14px;
          border-radius: 2px;
          background: #ffd54f;
          transform-origin: bottom;
          animation: absUiBarPulse 0.9s ease-in-out infinite;
        }
        #abs-ui-floating-player .abs-eq span:nth-child(2) { animation-delay: 0.2s; }
        #abs-ui-floating-player .abs-eq span:nth-child(3) { animation-delay: 0.4s; }
        #abs-ui-floating-player .abs-fp-title {
          max-width: 160px;
          overflow: hidden;
          text-overflow: ellipsis;
          white-space: nowrap;
        }
      `;
      document.head.appendChild(st);
    }

    if (!pill) {
      pill = document.createElement("div");
      pill.id = "abs-ui-floating-player";
      pill.setAttribute("role", "button");
      pill.setAttribute("title", "Return to Audiobooks");
      pill.innerHTML =
        `<span class="abs-eq"><span></span><span></span><span></span></span>` +
        `<span class="abs-fp-title"></span>`;
      pill.addEventListener("click", (e) => {
        e.preventDefault();
        e.stopPropagation();
        const eng = window.__absUiEngine;
        if (!eng) return;
        eng.openPlayerOnMount = true;
        const target = eng.lastRoute;
        if (!target) return;
        window.history.pushState(null, "", target);
        window.dispatchEvent(new Event("location-changed", { composed: true }));
      });
      document.body.appendChild(pill);
    }

    const titleEl = pill.querySelector(".abs-fp-title");
    if (titleEl) {
      titleEl.textContent = engine.absorbPlaying
        ? engine.absorbTitle || "Absorb Playing"
        : engine.session?.title || "Playing";
    }
    pill.style.display = "inline-flex";
  }

  function _scheduleAbsPillUpdate() {
    _updateAbsFloatingPill();
    setTimeout(_updateAbsFloatingPill, 80);
    setTimeout(_updateAbsFloatingPill, 300);
  }

  function _getAbsEngine() {
    if (window.__absUiEngine) {
      if (
        typeof document !== "undefined" &&
        document.body &&
        window.__absUiEngine.audio &&
        !window.__absUiEngine.audio.isConnected
      ) {
        window.__absUiEngine.audio.style.display = "none";
        document.body.appendChild(window.__absUiEngine.audio);
      }
      return window.__absUiEngine;
    }
    const audio = new Audio();
    audio.preload = "auto";
    audio.id = "abs-ui-persistent-audio";
    audio.style.display = "none";
    if (typeof document !== "undefined" && document.body) {
      document.body.appendChild(audio);
    }
    const engine = {
      audio,
      session: null,
      trackIndex: 0,
      globalTime: 0,
      isPlaying: false,
      isBuffering: false,
      lastSyncWall: 0,
      listenedSinceSync: 0,
      syncTimer: null,
      sleepMode: "off",
      sleepEndsAt: 0,
      sleepTimer: null,
      lastPausedAt: 0,
      selectedAbsUserId: null,
      hass: null,
      userId: null,
      lastRoute: null,
      activeCard: null,
      openPlayerOnMount: false,
      duckedByAssistant: false,
      duckPauseInProgress: false,
      duckResumeTimer: null,
      assistDuckUnsub: null,
      duckSatellite: null,
    };
    window.__absUiEngine = engine;

    audio.addEventListener("loadstart", () => {
      if (!engine.session) return;
      engine.isBuffering = true;
      engine.activeCard?._updatePlayerDom();
    });
    audio.addEventListener("waiting", () => {
      if (!engine.session) return;
      engine.isBuffering = true;
      engine.activeCard?._updatePlayerDom();
    });
    audio.addEventListener("canplay", () => {
      engine.isBuffering = false;
      engine.activeCard?._updatePlayerDom();
    });
    audio.addEventListener("playing", () => {
      engine.isBuffering = false;
      engine.activeCard?._updatePlayerDom();
    });
    audio.addEventListener("play", () => {
      engine.isPlaying = true;
      engine.isBuffering = false;
      engine.duckedByAssistant = false;
      if (engine.duckResumeTimer) {
        clearTimeout(engine.duckResumeTimer);
        engine.duckResumeTimer = null;
      }
      engine.lastSyncWall = Date.now();
      _absStartSyncTimer(engine);
      engine.activeCard?._updateMediaSessionPlaybackState("playing");
      engine.activeCard?._updatePlayerDom();
      _updateAbsFloatingPill();
    });
    audio.addEventListener("pause", () => {
      engine.isPlaying = false;
      engine.isBuffering = false;
      if (!engine.duckPauseInProgress) {
        engine.duckedByAssistant = false;
        if (engine.duckResumeTimer) {
          clearTimeout(engine.duckResumeTimer);
          engine.duckResumeTimer = null;
        }
      }
      engine.lastPausedAt = Date.now();
      _absAccumulateListened(engine);
      _absStopSyncTimer(engine);
      _absSyncProgress(engine);
      engine.activeCard?._updateMediaSessionPlaybackState("paused");
      engine.activeCard?._updatePlayerDom();
      _updateAbsFloatingPill();
    });
    audio.addEventListener("timeupdate", () => {
      if (!engine.session) return;
      const track = engine.session.tracks[engine.trackIndex];
      if (!track) return;
      engine.globalTime = track.start_offset + (engine.audio.currentTime || 0);
      engine.activeCard?._updateMediaSessionPosition();
      engine.activeCard?._updatePlayerDom();
    });
    audio.addEventListener("ended", () => {
      if (!engine.session) return;
      if (engine.trackIndex + 1 < engine.session.tracks.length) {
        engine.trackIndex += 1;
        const nextTrack = engine.session.tracks[engine.trackIndex];
        engine.audio.src = nextTrack.stream_url;
        engine.audio.currentTime = 0;
        engine.audio.play().catch(() => {});
      } else {
        engine.isPlaying = false;
        engine.isBuffering = false;
        engine.globalTime = engine.session.duration || engine.globalTime;
        _absStopSyncTimer(engine);
        _absSyncProgress(engine, true);
        engine.activeCard?._updateMediaSessionPlaybackState("none");
        engine.activeCard?._updatePlayerDom();
        _updateAbsFloatingPill();
      }
    });
    audio.addEventListener("error", () => {
      engine.isPlaying = false;
      engine.isBuffering = false;
      _absStopSyncTimer(engine);
      engine.activeCard?._updatePlayerDom();
      _updateAbsFloatingPill();
    });

    if (!window.__absUiRouteHooked) {
      window.__absUiRouteHooked = true;
      window.addEventListener("location-changed", _scheduleAbsPillUpdate);
      window.addEventListener("popstate", _scheduleAbsPillUpdate);
    }
    return engine;
  }

  function _resolveDuckSatellite(engine, hass, config) {
    if (config && typeof config.assist_satellite === "string" && config.assist_satellite.startsWith("assist_satellite.")) {
      return config.assist_satellite;
    }
    try {
      const saved = localStorage.getItem("abs_ui_assist_satellite");
      if (saved && saved.startsWith("assist_satellite.")) return saved;
    } catch {
      // Ignore storage errors
    }
    try {
      const vaEntity = localStorage.getItem("view_assist_sensor");
      const attrs = vaEntity && hass?.states?.[vaEntity]?.attributes;
      if (attrs) {
        const candidate = attrs.assist_satellite || attrs.satellite_entity || attrs.satellite;
        if (typeof candidate === "string" && candidate.startsWith("assist_satellite.")) {
          return candidate;
        }
      }
    } catch {
      // Ignore storage errors
    }
    const states = hass?.states || {};
    const satellites = Object.keys(states).filter((id) => id.startsWith("assist_satellite."));
    if (satellites.length === 1) return satellites[0];
    if (satellites.length > 1) {
      const route = (window.location.pathname || engine.lastRoute || "").toLowerCase();
      const slug = route.split("/").filter(Boolean)[0] || "";
      const tokens = slug.split(/[-_]/).filter((t) => t.length >= 4);
      if (tokens.length) {
        let bestId = null;
        let bestScore = 0;
        for (const id of satellites) {
          const hay = `${id} ${states[id]?.attributes?.friendly_name || ""}`.toLowerCase();
          let score = 0;
          for (const tok of tokens) {
            if (hay.includes(tok)) score += 1;
          }
          if (score > bestScore) {
            bestScore = score;
            bestId = id;
          }
        }
        if (bestId) return bestId;
      }
    }
    return null;
  }

  function _ensureAssistDucking(engine, hass, config) {
    if (!engine || !hass?.connection?.subscribeEvents) return;
    const resolved = _resolveDuckSatellite(engine, hass, config);
    if (resolved) engine.duckSatellite = resolved;
    if (engine.assistDuckUnsub || !engine.duckSatellite) return;

    engine.assistDuckUnsub = hass.connection
      .subscribeEvents((ev) => {
        const data = ev?.data;
        if (!data || !engine.duckSatellite || data.entity_id !== engine.duckSatellite) return;

        const oldState = data.old_state?.state;
        const newState = data.new_state?.state;

        if (newState === "listening") {
          if (engine.duckResumeTimer) {
            clearTimeout(engine.duckResumeTimer);
            engine.duckResumeTimer = null;
          }
          if (engine.isPlaying || (!engine.audio.paused && !engine.audio.ended)) {
            engine.duckedByAssistant = true;
            engine.duckPauseInProgress = true;
            try {
              engine.audio.pause();
            } finally {
              engine.duckPauseInProgress = false;
            }
          }
          const absorbWin = (engine.absorbFrame || document.getElementById("absorb-frame"))?.contentWindow;
          if (absorbWin) {
            absorbWin.postMessage({ type: "ha_absorb_duck", ducked: true }, window.location.origin);
          }
        } else if (
          newState === "idle" &&
          (oldState === "listening" || oldState === "processing" || oldState === "responding")
        ) {
          const absorbWin = (engine.absorbFrame || document.getElementById("absorb-frame"))?.contentWindow;
          if (absorbWin) {
            setTimeout(() => {
              absorbWin.postMessage({ type: "ha_absorb_duck", ducked: false }, window.location.origin);
            }, 500);
          }
          if (!engine.duckedByAssistant) return;
          if (engine.duckResumeTimer) clearTimeout(engine.duckResumeTimer);
          engine.duckResumeTimer = setTimeout(() => {
            engine.duckResumeTimer = null;
            if (!engine.duckedByAssistant) return;
            engine.duckedByAssistant = false;
            if (engine.session && engine.audio.paused && !engine.audio.ended) {
              engine.audio.play().catch(() => {});
            } else {
              _updateAbsFloatingPill();
            }
          }, 500);
        }
      }, "state_changed")
      .catch(() => {
        engine.assistDuckUnsub = null;
      });
  }

  const proto = AudiobookshelfPlayerCard.prototype;
  if (proto.__absPersistentPatched) return;
  proto.__absPersistentPatched = true;

  const proxyProps = [
    ["_session", "session", true],
    ["_trackIndex", "trackIndex", false],
    ["_globalTime", "globalTime", false],
    ["_isPlaying", "isPlaying", true],
    ["_isBuffering", "isBuffering", false],
    ["_lastSyncWall", "lastSyncWall", false],
    ["_listenedSinceSync", "listenedSinceSync", false],
    ["_syncTimer", "syncTimer", false],
    ["_sleepMode", "sleepMode", false],
    ["_sleepEndsAt", "sleepEndsAt", false],
    ["_sleepTimer", "sleepTimer", false],
    ["_lastPausedAt", "lastPausedAt", false],
  ];

  Object.defineProperty(proto, "_audio", {
    get() {
      return _getAbsEngine().audio;
    },
    set() {},
    configurable: true,
  });

  for (const [cardProp, engProp, triggersPill] of proxyProps) {
    Object.defineProperty(proto, cardProp, {
      get() {
        return _getAbsEngine()[engProp];
      },
      set(val) {
        if (!this._absReady) return;
        _getAbsEngine()[engProp] = val;
        if (triggersPill) _updateAbsFloatingPill();
      },
      configurable: true,
    });
  }

  proto._bindAudioEvents = function () {
    _getAbsEngine();
    this._absReady = true;
  };

  const origHassDesc = Object.getOwnPropertyDescriptor(proto, "hass");
  if (origHassDesc && origHassDesc.set) {
    const origSetHass = origHassDesc.set;
    Object.defineProperty(proto, "hass", {
      get: origHassDesc.get,
      set(hass) {
        const eng = _getAbsEngine();
        eng.hass = hass;
        _ensureAssistDucking(eng, hass, this._config);
        const newUserId = hass?.user?.id;
        if (eng.userId && newUserId && newUserId !== eng.userId && eng.session) {
          if (eng.isPlaying) eng.audio.pause();
          eng.audio.removeAttribute("src");
          eng.audio.load();
          eng.session = null;
          eng.isPlaying = false;
          eng.globalTime = 0;
        }
        if (newUserId) eng.userId = newUserId;
        origSetHass.call(this, hass);
        eng.selectedAbsUserId = this._selectedAbsUserId;
        if (eng.openPlayerOnMount && eng.session) {
          this._tab = "player";
          eng.openPlayerOnMount = false;
          this._render();
        }
      },
      configurable: true,
    });
  }

  proto._absOnConnected = function () {
    const eng = _getAbsEngine();
    eng.activeCard = this;
    if (window.location.pathname && window.location.pathname !== "/") {
      eng.lastRoute = window.location.pathname;
    }
    if (this._hass && (!this._me || this._error) && !this._bootstrapping && !this._bootstrapRetryTimer) {
      this._bootstrap();
    }
    if (this._hass && !this._cmdUnsub && !this._voiceRetryTimer) {
      this._subscribeVoiceCommands();
    }
    if (eng.openPlayerOnMount && eng.session) {
      this._tab = "player";
      eng.openPlayerOnMount = false;
      this._render();
    }
    _scheduleAbsPillUpdate();
  };

  proto._absOnDisconnected = function () {
    const eng = _getAbsEngine();
    if (eng.activeCard === this) eng.activeCard = null;
    if (this._libObserver) {
      this._libObserver.disconnect();
      this._libObserver = null;
    }
    if (this._absorbObserver) {
      this._absorbObserver.disconnect();
      this._absorbObserver = null;
    }
    if (typeof this._hideAbsorbIframe === "function") {
      this._hideAbsorbIframe();
    }
    if (this._cmdUnsub) {
      Promise.resolve(this._cmdUnsub)
        .then((unsub) => {
          if (typeof unsub === "function") unsub();
        })
        .catch(() => {});
      this._cmdUnsub = null;
    }
    _scheduleAbsPillUpdate();
  };

  proto._accumulateListened = function () {
    _absAccumulateListened(_getAbsEngine());
  };
  proto._startSyncTimer = function () {
    _absStartSyncTimer(_getAbsEngine());
  };
  proto._stopSyncTimer = function () {
    _absStopSyncTimer(_getAbsEngine());
  };
  proto._clearSleepTimer = function () {
    _absClearSleepTimer(_getAbsEngine());
  };
  proto._startSleepTimer = function (mode) {
    const eng = _getAbsEngine();
    _absClearSleepTimer(eng);
    eng.sleepMode = mode;
    if (mode === "off") {
      this._render();
      return;
    }
    if (mode === "chapter") {
      const idx = this._currentChapterIndex();
      const chEnd = idx >= 0 ? eng.session.chapters[idx].end : 0;
      const remMs = Math.max(5000, ((chEnd - eng.globalTime) / this._playbackRate) * 1000);
      eng.sleepEndsAt = Date.now() + remMs;
    } else {
      eng.sleepEndsAt = Date.now() + Number(mode) * 60 * 1000;
    }
    eng.sleepTimer = setInterval(() => {
      if (Date.now() >= eng.sleepEndsAt) {
        _absClearSleepTimer(eng);
        if (eng.isPlaying) eng.audio.pause();
        eng.activeCard?._render();
      } else {
        const card = eng.activeCard;
        const el = card?.shadowRoot?.querySelector("#btn-sleep");
        if (el) el.textContent = card._sleepLabel();
      }
    }, 1000);
    this._render();
  };
  proto._syncProgress = async function (isFinished = null) {
    const eng = _getAbsEngine();
    eng.selectedAbsUserId = this._selectedAbsUserId;
    await _absSyncProgress(eng, isFinished);
  };

  const origSwitch = proto._switchProfile;
  if (typeof origSwitch === "function") {
    proto._switchProfile = async function (newAbsUserId) {
      await origSwitch.call(this, newAbsUserId);
      _getAbsEngine().selectedAbsUserId = this._selectedAbsUserId;
    };
  }
})();
