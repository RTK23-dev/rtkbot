const {
  Client,
  GatewayIntentBits,
  Events,
} = require("discord.js");
const {
  AudioPlayerStatus,
  NoSubscriberBehavior,
  StreamType,
  VoiceConnectionStatus,
  createAudioPlayer,
  createAudioResource,
  entersState,
  joinVoiceChannel,
} = require("@discordjs/voice");
const { spawn } = require("node:child_process");
const path = require("node:path");
const fs = require("node:fs");
const ffmpegPath = require("ffmpeg-static");

const required = ["BOT_TOKEN", "GUILD_ID", "VOICE_CHANNEL_ID"];
for (const key of required) {
  if (!process.env[key]) {
    console.error(`Missing required environment variable: ${key}`);
    process.exit(1);
  }
}

const TRACK_PATH = path.join(__dirname, "music", "song.mp3");
if (!fs.existsSync(TRACK_PATH)) {
  console.error("Audio file not found. Add your licensed audio as music/song.mp3.");
  process.exit(1);
}

const client = new Client({ intents: [GatewayIntentBits.Guilds] });
const player = createAudioPlayer({
  behaviors: { noSubscriber: NoSubscriberBehavior.Play },
});

let connection;
let ffmpeg;
let reconnecting = false;
let restartingTrack = false;

function stopFfmpeg() {
  if (ffmpeg && !ffmpeg.killed) ffmpeg.kill("SIGKILL");
  ffmpeg = undefined;
}

function playTrack() {
  stopFfmpeg();
  const child = spawn(ffmpegPath, [
    "-hide_banner", "-loglevel", "error",
    "-re", "-i", TRACK_PATH,
    "-vn", "-ac", "2", "-ar", "48000",
    "-c:a", "libopus", "-b:a", "128k",
    "-f", "ogg", "pipe:1",
  ], { stdio: ["ignore", "pipe", "inherit"] });

  ffmpeg = child;
  child.on("error", (error) => console.error("FFmpeg error:", error));
  child.on("close", (code) => {
    if (ffmpeg === child) ffmpeg = undefined;
    if (code !== 0 && code !== null) console.error(`FFmpeg exited with code ${code}`);
  });

  const resource = createAudioResource(child.stdout, {
    inputType: StreamType.OggOpus,
    metadata: { title: "Continuous music stream" },
  });
  player.play(resource);
}

async function connectToVoice() {
  const guild = await client.guilds.fetch(process.env.GUILD_ID);
  const channel = await guild.channels.fetch(process.env.VOICE_CHANNEL_ID);
  if (!channel || !channel.isVoiceBased()) {
    throw new Error("VOICE_CHANNEL_ID does not point to a voice channel.");
  }

  connection = joinVoiceChannel({
    channelId: channel.id,
    guildId: guild.id,
    adapterCreator: guild.voiceAdapterCreator,
    selfDeaf: true,
  });
  connection.subscribe(player);
  await entersState(connection, VoiceConnectionStatus.Ready, 30_000);
  console.log(`Connected to voice channel: ${channel.name}`);
  playTrack();
}

async function recoverVoice() {
  if (reconnecting) return;
  reconnecting = true;
  try {
    stopFfmpeg();
    if (connection) connection.destroy();
    await new Promise((resolve) => setTimeout(resolve, 3_000));
    await connectToVoice();
  } catch (error) {
    console.error("Voice reconnect failed:", error);
    setTimeout(recoverVoice, 10_000);
  } finally {
    reconnecting = false;
  }
}

player.on(AudioPlayerStatus.Idle, () => {
  if (restartingTrack) return;
  restartingTrack = true;
  setTimeout(() => {
    restartingTrack = false;
    if (connection?.state.status === VoiceConnectionStatus.Ready) playTrack();
  }, 500);
});

player.on("error", (error) => {
  console.error("Audio player error:", error.message);
  setTimeout(() => {
    if (connection?.state.status === VoiceConnectionStatus.Ready) playTrack();
  }, 2_000);
});

client.on(Events.ClientReady, async (readyClient) => {
  console.log(`Logged in as ${readyClient.user.tag}`);
  try {
    await connectToVoice();
  } catch (error) {
    console.error("Initial voice connection failed:", error);
    setTimeout(recoverVoice, 10_000);
  }
});

client.on(Events.Error, (error) => console.error("Discord client error:", error));

client.login(process.env.BOT_TOKEN);

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
function shutdown() {
  console.log("Shutting down...");
  stopFfmpeg();
  if (connection) connection.destroy();
  client.destroy();
  process.exit(0);
}
