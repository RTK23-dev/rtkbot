const fs = require("node:fs");
const voice = require("@discordjs/voice");

const {
  AudioPlayerStatus: Audio,
  VoiceConnectionStatus: Voice,
  VoiceConnectionDisconnectReason: Reason,
} = voice;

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
    this.closed = false;
  }

  get(guildId) { return this.sessions.get(guildId); }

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
      session.connect();
    } else {
      session.configure(channel, mode);
    }
    return session;
  }

  leave(guildId) {
    const session = this.get(guildId);
    if (!session) return false;
    this.sessions.delete(guildId);
    session.close();
    return true;
  }

  ended(session) {
    if (this.get(session.guildId) === session) this.leave(session.guildId);
  }

  reload(tracks) {
    this.tracks = tracks;
    for (const session of this.sessions.values()) session.onReload();
  }

  shutdown() {
    this.closed = true;
    for (const guildId of this.sessions.keys()) this.leave(guildId);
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
    this.lastTrackName = null;
    this.failures = 0;
    this.retries = 0;
    this.flaps = [];
    this.closed = false;
    this.timers = {};
    if (mode === "music") this.enableMusic();
  }

  get tracks() { return this.manager.tracks; }
  get currentTrackName() { return this.resource?.metadata?.track.name ?? null; }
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
  get blocked() { return this.tracks.length > 0 && this.failures >= this.tracks.length; }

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
      if (this.player !== player || this.resource !== error.resource) return;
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
      this.failures = failed ? this.failures + 1 : 0;
      if (this.blocked) this.log("Every track failed; playback stopped until /reload, /skip or /join.");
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
    this.failures = 0;
  }

  configure(channel, mode) {
    const moved = this.channelId !== channel.id;
    this.channel = channel;
    if (this.mode !== mode) {
      this.mode = mode;
      if (mode === "music") this.enableMusic();
      else this.disableMusic();
    }
    if (this.blocked) this.failures = 0;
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
        if (this.connection === connection) this.log("Voice error", error);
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
      this.manager.ended(this);
      return;
    }
    if (state.status === Voice.Signalling || state.status === Voice.Disconnected) {
      const now = Date.now();
      this.flaps = this.flaps.filter(time => now - time < this.manager.timing.flapWindow);
      this.flaps.push(now);
      if (this.flaps.length >= this.manager.timing.maxFlaps) {
        this.log("Too many voice reconnects; stopped this session. Use /join to try again.");
        this.manager.ended(this);
        return;
      }
    }
    if (state.status === Voice.Disconnected && state.reason === Reason.WebSocketClose && state.closeCode === 4014) {
      // Discord may move the bot or remove it. Allow the library to recover naturally,
      // but do not send another join if it remains disconnected.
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
        this.manager.ended(this);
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
    this.log(message, error);
    this.cancel("watchdog");
    this.cancel("playback");
    this.dropConnection();
    if (this.closed) return;
    if (this.retries >= this.manager.timing.maxRetries) {
      this.log("Retry limit reached; use /join to try again.");
      this.manager.ended(this);
      return;
    }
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
    const index = this.tracks.findIndex(track => track.name === this.lastTrackName);
    const track = this.tracks[(index + 1) % this.tracks.length];
    this.lastTrackName = track.name;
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
      this.log(`Playing ${track.name}`);
    } catch (error) {
      this.resource = null;
      if (resource) resource.playStream.destroy();
      input.destroy();
      this.failures++;
      this.log(`Could not play ${track.name}`, error);
      this.schedulePlayback(this.manager.timing.audioError);
    }
  }

  onReload() {
    this.failures = 0;
    this.schedulePlayback(0);
  }

  skip() {
    if (this.mode !== "music" || !this.tracks.length || !this.ready) return false;
    this.failures = 0;
    if (this.resource) {
      this.resource.metadata.skipped = true;
      this.player.stop(true);
    }
    this.schedulePlayback(0);
    return true;
  }

  close() {
    this.closed = true;
    for (const name of Object.keys(this.timers)) this.cancel(name);
    this.disableMusic();
    this.dropConnection();
  }
}

module.exports = { VoiceSessions };
