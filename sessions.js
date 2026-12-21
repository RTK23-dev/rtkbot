const fs = require("node:fs");
const voice = require("@discordjs/voice");

const {
  AudioPlayerStatus: Audio,
  VoiceConnectionStatus: Voice,
  VoiceConnectionDisconnectReason: Reason,
} = voice;

const QUEUE_LIMIT = 10;
const END_HISTORY_LIMIT = 20;

const DEFAULT_TIMING = {
  ready: 45_000,
  recover4014: 10_000,
  retry: 10_000,
  retryMax: 60_000,
  maxRetries: 4,
  flapWindow: 120_000,
  maxFlaps: 5,
  next: 300,
  audioError: 2_000,
};

// One session per guild; only music sessions allocate an audio player.
// Inject the voice adapter and timers in tests; production uses the real library.
class VoiceSessions {
  constructor({ tracks, limit = 2, api = voice, timing = {}, logger = console }) {
    this.tracks = tracks;
    this.limit = limit;
    this.api = api;
    this.timing = { ...DEFAULT_TIMING, ...timing };
    this.logger = logger;
    this.sessions = new Map();
    this.endHistory = new Map();
    this.closed = false;
  }

  get(guildId) { return this.sessions.get(guildId); }
  lastEnd(guildId) { return this.endHistory.get(guildId); }

  start(channel, mode = "music") {
    if (this.closed) throw new Error("The bot is shutting down.");
    const guildId = channel.guild.id;
    let session = this.get(guildId);
    if (!session) {
      if (this.sessions.size >= this.limit) {
        throw new Error(`Voice session limit reached (${this.limit}). Use /leave in another server first.`);
      }
      session = new VoiceSession(this, channel, mode);
      this.sessions.set(guildId, session);
      this.endHistory.delete(guildId);
      session.connect();
    } else {
      session.configure(channel, mode);
    }
    return session;
  }

  leave(guildId, reason = "Stopped by /leave") {
    const session = this.get(guildId);
    if (!session) return false;
    this.sessions.delete(guildId);
    this.endHistory.delete(guildId);
    this.endHistory.set(guildId, { reason, at: Date.now() });
    if (this.endHistory.size > END_HISTORY_LIMIT) this.endHistory.delete(this.endHistory.keys().next().value);
    session.close();
    return true;
  }

  ended(session, reason) {
    if (this.get(session.guildId) === session) this.leave(session.guildId, reason);
  }

  reload(tracks) {
    this.tracks = tracks;
    for (const session of this.sessions.values()) session.onReload();
  }

  shutdown() {
    this.closed = true;
    for (const guildId of this.sessions.keys()) this.leave(guildId, "Bot shutdown");
  }
}

class VoiceSession {
  constructor(manager, channel, mode) {
    this.manager = manager;
    this.guildId = channel.guild.id;
    this.channel = channel;
    this.mode = mode;
    this.connection = null;
    this.player = null;
    this.resource = null;
    this.lastTrackName = null; // Last sequential or explicitly selected track.
    this.pendingTrack = null;
    this.queue = [];
    this.failedTrackNames = new Set();
    this.createdAt = Date.now();
    this.tracksStarted = 0;
    this.audioErrors = 0;
    this.retryCount = 0;
    this.lastVoiceIssue = null;
    this.retries = 0;
    this.flaps = [];
    this.closed = false;
    this.timers = {};
    if (mode === "music") this.enableMusic();
  }

  get tracks() { return this.manager.tracks; }
  get currentTrack() { return this.resource?.metadata?.track ?? null; }
  get currentTrackName() { return this.currentTrack?.name ?? null; }
  get elapsedMs() { return this.resource?.playbackDuration ?? 0; }
  get voicePing() {
    const ping = this.connection?.ping;
    return { ws: Number.isFinite(ping?.ws) ? ping.ws : null, udp: Number.isFinite(ping?.udp) ? ping.udp : null };
  }
  get upcomingTrack() {
    if (this.pendingTrack) {
      const requested = this.tracks.find(track => track.name === this.pendingTrack.name);
      if (requested) return requested;
    }
    for (const name of this.queue) {
      const queued = this.tracks.find(track => track.name === name);
      if (queued) return queued;
    }
    const index = this.tracks.findIndex(track => track.name === this.lastTrackName);
    return this.tracks[(index + 1) % this.tracks.length] ?? null;
  }
  get currentTrackIndex() {
    return this.currentTrackName ? this.tracks.findIndex(t => t.name === this.currentTrackName) : -1;
  }
  get channelId() { return this.connection?.joinConfig.channelId ?? this.channel.id; }
  get ready() { return this.connection?.state.status === Voice.Ready; }
  get voiceStatus() { return this.connection?.state.status ?? (this.timers.retry ? "retrying" : "not connected"); }
  get playbackStatus() {
    if (this.mode === "idle") return "idle (no music)";
    if (this.blocked) return "stopped (audio errors)";
    return this.player?.state.status ?? Audio.Idle;
  }
  get blocked() { return this.tracks.length > 0 && this.failedTrackNames.size >= this.tracks.length; }

  recordAudioFailure(name) {
    this.audioErrors++;
    if (this.tracks.some(track => track.name === name)) this.failedTrackNames.add(name);
  }

  log(message, error) {
    this.manager.logger[error ? "warn" : "log"](`[voice ${this.guildId}] ${message}`, ...(error ? [error.message] : []));
  }

  cancel(name) {
    clearTimeout(this.timers[name]);
    delete this.timers[name];
  }

  later(name, delay, callback) {
    this.cancel(name);
    if (this.closed) return;
    this.timers[name] = setTimeout(() => {
      delete this.timers[name];
      if (!this.closed) callback();
    }, delay);
    this.timers[name].unref?.();
  }

  enableMusic() {
    if (this.player) return;
    const player = this.manager.api.createAudioPlayer({
      behaviors: { noSubscriber: this.manager.api.NoSubscriberBehavior.Pause },
    });
    this.player = player;
    player.on("error", error => {
      if (this.player !== player || !this.resource || this.resource !== error.resource) return;
      this.resource.metadata.failed = true;
      this.log("Audio error", error);
      // The library transitions to Idle after emitting the error.
    });
    player.on(Audio.Idle, () => {
      if (this.player !== player || !this.resource) return;
      const resource = this.resource;
      this.resource = null;
      resource.metadata.input.destroy();
      const failed = resource.metadata.failed || (!resource.metadata.skipped && resource.playbackDuration === 0);
      if (failed) this.recordAudioFailure(resource.metadata.track.name);
      else this.failedTrackNames.clear();
      if (this.blocked) this.log("Every track failed; playback stopped until /reload, /skip, /play or /join.");
      this.schedulePlayback(failed ? this.manager.timing.audioError : this.manager.timing.next);
    });
    this.connection?.subscribe(player);
  }

  disableMusic() {
    this.cancel("playback");
    const player = this.player;
    this.player = null;
    const resource = this.resource;
    this.resource = null;
    this.connection?.state.subscription?.unsubscribe();
    player?.stop(true);
    resource?.metadata.input.destroy();
    this.lastTrackName = null;
    this.pendingTrack = null;
    this.queue.length = 0;
    this.failedTrackNames.clear();
  }

  configure(channel, mode) {
    const moved = this.channelId !== channel.id;
    this.channel = channel;
    if (this.mode !== mode) {
      this.mode = mode;
      if (mode === "music") this.enableMusic();
      else this.disableMusic();
    }
    if (this.blocked) this.failedTrackNames.clear();
    if (moved) {
      // Reuse the existing connection; avoid a leave/rejoin race in the gateway.
      this.cancel("retry");
      this.cancel("watchdog");
      this.retries = 0;
      this.flaps = [];
      if (this.connection && this.connection.state.status !== Voice.Destroyed) {
        try {
          if (!this.connection.rejoin({ channelId: channel.id, selfDeaf: true })) {
            this.retry("Voice move failed");
          } else if (!this.ready) {
            this.watchdog(this.manager.timing.ready);
          }
        } catch (error) {
          this.retry("Voice move failed", error);
        }
      } else this.connect();
    } else if (!this.connection && !this.timers.retry) {
      this.connect();
    }
    this.schedulePlayback(0);
  }

  connect() {
    if (this.closed || this.connection) return;
    this.cancel("retry");
    try {
      const connection = this.manager.api.joinVoiceChannel({
        channelId: this.channel.id,
        guildId: this.guildId,
        adapterCreator: this.channel.guild.voiceAdapterCreator,
        selfDeaf: true,
      });
      this.connection = connection;
      connection.on("error", error => {
        if (this.connection === connection) {
          this.lastVoiceIssue = "Voice connection error";
          this.log("Voice error", error);
        }
      });
      connection.on("stateChange", (oldState, state) => {
        if (this.connection === connection && !this.closed) this.onVoiceState(oldState, state);
      });
      if (this.player) connection.subscribe(this.player);
      this.onVoiceState(null, connection.state);
    } catch (error) {
      this.retry("Could not connect", error);
    }
  }

  onVoiceState(oldState, state) {
    if (oldState?.status === state.status) return;
    this.log(`Voice: ${oldState?.status ?? "new"} -> ${state.status}`);
    if (state.status === Voice.Ready) {
      this.cancel("watchdog");
      this.retries = 0;
      this.schedulePlayback(0);
      return;
    }
    this.cancel("playback");
    if (state.status === Voice.Destroyed || (state.status === Voice.Disconnected && state.reason === Reason.Manual)) {
      this.manager.ended(this, "Voice connection destroyed or manually disconnected");
      return;
    }
    if (state.status === Voice.Signalling || state.status === Voice.Disconnected) {
      const now = Date.now();
      this.flaps = this.flaps.filter(time => now - time < this.manager.timing.flapWindow);
      this.flaps.push(now);
      if (this.flaps.length >= this.manager.timing.maxFlaps) {
        this.log("Too many voice reconnects; stopped this session. Use /join to try again.");
        this.manager.ended(this, "Repeated voice reconnects; safety limit reached");
        return;
      }
    }
    if (state.status === Voice.Disconnected && state.reason === Reason.WebSocketClose && state.closeCode === 4014) {
      // Discord may move the bot or remove it. Allow the library to recover naturally,
      // but do not send another join if it remains disconnected.
      this.lastVoiceIssue = "Discord voice close 4014";
      this.watchdog(this.manager.timing.recover4014);
    } else if (!this.timers.watchdog || oldState?.status === Voice.Disconnected) {
      // Signalling and Connecting are normal intermediate states, not a reason to rejoin.
      this.watchdog(this.manager.timing.ready);
    }
  }

  watchdog(delay) {
    this.later("watchdog", delay, () => {
      if (this.ready) return;
      const state = this.connection?.state;
      if (state?.status === Voice.Disconnected && state.reason === Reason.WebSocketClose && state.closeCode === 4014) {
        this.log("Voice removed or recovery timed out; stopped without rejoining.");
        this.manager.ended(this, "Discord voice close 4014 did not recover");
      } else {
        this.retry("Voice handshake timed out");
      }
    });
  }

  dropConnection() {
    const connection = this.connection;
    this.connection = null; // Ignore events from old connections before destroying them.
    if (connection && connection.state.status !== Voice.Destroyed) connection.destroy();
  }

  retry(message, error) {
    this.lastVoiceIssue = message;
    this.log(message, error);
    this.cancel("watchdog");
    this.cancel("playback");
    this.dropConnection();
    if (this.closed) return;
    if (this.retries >= this.manager.timing.maxRetries) {
      this.log("Retry limit reached; use /join to try again.");
      this.manager.ended(this, "Voice retry limit reached");
      return;
    }
    this.retryCount++;
    const delay = Math.min(this.manager.timing.retry * 2 ** this.retries++, this.manager.timing.retryMax);
    this.later("retry", delay, () => this.connect());
  }

  schedulePlayback(delay) {
    if (this.closed || !this.ready || this.mode !== "music" || !this.tracks.length || this.blocked ||
        this.player?.state.status !== Audio.Idle) return;
    this.later("playback", delay, () => this.playNext());
  }

  playNext() {
    if (this.closed || !this.ready || this.mode !== "music" || !this.tracks.length || this.blocked ||
        this.player?.state.status !== Audio.Idle) return;
    const track = this.takeNextTrack();
    if (!track) return;
    const input = fs.createReadStream(track.path, { highWaterMark: 32 * 1024 });
    let resource;
    try {
      // Explicit OggOpus input avoids FFmpeg, decoding, and re-encoding.
      resource = this.manager.api.createAudioResource(input, {
        inputType: this.manager.api.StreamType.OggOpus,
        metadata: { track, input, failed: false, skipped: false },
      });
      this.resource = resource;
      this.player.play(resource);
      this.tracksStarted++;
      this.log(`Playing ${track.name}`);
    } catch (error) {
      this.resource = null;
      if (resource) resource.playStream.destroy();
      input.destroy();
      this.recordAudioFailure(track.name);
      this.log(`Could not play ${track.name}`, error);
      this.schedulePlayback(this.manager.timing.audioError);
    }
  }

  takeNextTrack() {
    if (this.pendingTrack) {
      const request = this.pendingTrack;
      this.pendingTrack = null;
      const track = this.tracks.find(t => t.name === request.name);
      if (track) {
        if (request.advanceCursor) this.lastTrackName = track.name;
        return track;
      }
    }
    while (this.queue.length) {
      const name = this.queue.shift();
      const track = this.tracks.find(t => t.name === name);
      if (track) return track;
    }
    const index = this.tracks.findIndex(track => track.name === this.lastTrackName);
    const track = this.tracks[(index + 1) % this.tracks.length];
    if (track) this.lastTrackName = track.name;
    return track;
  }

  queueTrack(name) {
    if (this.closed || this.mode !== "music") throw new Error("Start a music session with /join first.");
    if (!this.tracks.some(track => track.name === name)) throw new Error("That track is no longer in the playlist.");
    if (this.queue.length >= QUEUE_LIMIT) throw new Error(`Queue is full (${QUEUE_LIMIT} tracks).`);
    this.queue.push(name);
    this.schedulePlayback(0);
    return this.queue.length;
  }

  removeQueued(position) {
    if (!Number.isInteger(position) || position < 1 || position > this.queue.length) return null;
    return this.queue.splice(position - 1, 1)[0];
  }

  clearQueue() {
    const count = this.queue.length;
    this.queue.length = 0;
    return count;
  }

  playNow(name, advanceCursor = true) {
    if (this.closed || this.mode !== "music" || !this.tracks.some(track => track.name === name)) return false;
    this.pendingTrack = { name, advanceCursor };
    this.failedTrackNames.clear();
    this.interrupt();
    return true;
  }

  replay() {
    return this.currentTrackName ? this.playNow(this.currentTrackName, false) : false;
  }

  interrupt() {
    if (this.resource) {
      this.resource.metadata.skipped = true;
      this.player.stop(true);
    }
    this.schedulePlayback(0);
  }

  onReload() {
    const names = new Set(this.tracks.map(track => track.name));
    this.queue = this.queue.filter(name => names.has(name));
    if (this.pendingTrack && !names.has(this.pendingTrack.name)) this.pendingTrack = null;
    this.failedTrackNames.clear();
    this.schedulePlayback(0);
  }

  skip() {
    if (this.mode !== "music" || !this.tracks.length || !this.ready) return false;
    this.failedTrackNames.clear();
    this.interrupt();
    return true;
  }

  close() {
    this.closed = true;
    for (const name of Object.keys(this.timers)) this.cancel(name);
    this.disableMusic();
    this.dropConnection();
  }
}

module.exports = { VoiceSessions, QUEUE_LIMIT };
