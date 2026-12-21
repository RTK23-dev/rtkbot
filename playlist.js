const fs = require("node:fs");
const path = require("node:path");
const { createHash } = require("node:crypto");

// Validate the Ogg container and Opus identification packet without loading
// the complete audio file into memory.
function inspectTrack(trackPath) {
  let fd;

  try {
    const stat = fs.statSync(trackPath);
    if (!stat.isFile() || stat.size < 128) {
      throw new Error("file is empty or too small to be a valid audio file.");
    }

    fd = fs.openSync(trackPath, "r");
    const header = Buffer.alloc(Math.min(stat.size, 64 * 1024));
    const bytesRead = fs.readSync(fd, header, 0, header.length, 0);
    const data = header.subarray(0, bytesRead);

    if (data.length < 27 || data.toString("ascii", 0, 4) !== "OggS" || data[4] !== 0) {
      throw new Error("file is not an Ogg Opus stream.");
    }

    const segmentCount = data[26];
    const payloadOffset = 27 + segmentCount;
    if (data.length < payloadOffset) {
      throw new Error("Ogg page header is incomplete.");
    }

    let packetLength = 0;
    let packetComplete = false;
    for (let i = 0; i < segmentCount; i += 1) {
      const segmentLength = data[27 + i];
      packetLength += segmentLength;
      if (segmentLength < 255) {
        packetComplete = true;
        break;
      }
    }

    if (!packetComplete || packetLength < 19 || data.length < payloadOffset + packetLength ||
        data.toString("ascii", payloadOffset, payloadOffset + 8) !== "OpusHead") {
      throw new Error("file does not contain a valid Ogg Opus OpusHead packet.");
    }

    // Only inspect the final possible Ogg page; its granule counts 48 kHz samples.
    // If the file is chained, truncated, or lacks a matching final page, leave
    // duration unknown rather than guessing or reading the entire file.
    const serial = data.readUInt32LE(14);
    const preSkip = data.readUInt16LE(payloadOffset + 10);
    let tail = data;
    if (stat.size > data.length) {
      const end = Buffer.alloc(Math.min(stat.size, 64 * 1024));
      const bytes = fs.readSync(fd, end, 0, end.length, stat.size - end.length);
      tail = bytes === end.length ? end : Buffer.alloc(0);
    }
    const durationMs = readDuration(tail, serial, preSkip);
    return { size: stat.size, durationMs };
  } catch (error) {
    if (error.code === "ENOENT") {
      throw new Error("file does not exist.");
    }
    throw error;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

function readDuration(tail, serial, preSkip) {
  // Maximum Ogg page length is 65,307 bytes. Find an EOS page ending exactly
  // at EOF with the same stream serial as the OpusHead page.
  const capture = Buffer.from("OggS");
  for (let at = tail.lastIndexOf(capture); at >= 0; at = at === 0 ? -1 : tail.lastIndexOf(capture, at - 1)) {
    if (at + 27 > tail.length || tail[at + 4] !== 0 || !(tail[at + 5] & 4) ||
        tail.readUInt32LE(at + 14) !== serial) continue;
    const segments = tail[at + 26];
    const body = at + 27 + segments;
    if (body > tail.length) continue;
    let end = body;
    for (let i = at + 27; i < body; i++) end += tail[i];
    if (end !== tail.length) continue;
    const granule = tail.readBigInt64LE(at + 6);
    const samples = granule - BigInt(preSkip);
    if (samples <= 0n || samples > BigInt(Number.MAX_SAFE_INTEGER)) return null;
    return Math.round(Number(samples) / 48);
  }
  return null;
}

// Preserve the existing validation API.
function validateTrack(trackPath) { return inspectTrack(trackPath).size; }

function discoverTracks(musicDir, logger = console) {
  let invalidTrackCount = 0;
  let entries;
  try {
    entries = fs.readdirSync(musicDir, { withFileTypes: true });
  } catch (error) {
    if (error.code === "ENOENT") {
      logger.error("Missing music folder. Create music/ and add Ogg Opus files.");
      return { tracks: [], invalidTrackCount: 0 };
    }
    throw error;
  }

  const tracks = [];
  const candidates = entries
    .filter((entry) => entry.isFile() && path.extname(entry.name).toLowerCase() === ".ogg")
    .map((entry) => entry.name)
    .sort((a, b) => a.localeCompare(b, undefined, { numeric: true, sensitivity: "base" }));

  for (const name of candidates) {
    const filePath = path.join(musicDir, name);
    try {
      const { size, durationMs } = inspectTrack(filePath);
      tracks.push({ name, path: filePath, size, durationMs });
      logger.log(`Validated music/${name} (${Math.round(size / 1024)} KB).`);
    } catch (error) {
      invalidTrackCount += 1;
      logger.error(`Skipping music/${name}:`, error.message);
    }
  }

  if (tracks.length === 0) {
    logger.error("No valid Ogg Opus tracks found in music/. Playback is disabled until valid .ogg files are added.");
  } else {
    logger.log(`Loaded ${tracks.length} valid track(s) from music/ in filename order.`);
  }
  return { tracks, invalidTrackCount };
}

function displayTrackName(filename) {
  return path.basename(filename, path.extname(filename))
    .replace(/^\s*\d+\s*[-_. )]+\s*/, "")
    .trim() || filename;
}

// Use a filename-derived stable key, not a changing playlist index, for
// autocomplete values. Discord limits autocomplete names/values to 100 chars.
function trackKey(track) {
  return "id:" + createHash("sha256").update(track.name).digest("hex");
}

function normalize(value) { return value.trim().normalize("NFKC").toLowerCase(); }

function resolveTrack(tracks, value) {
  const query = normalize(value);
  if (!query) return null;
  if (query.startsWith("id:")) return tracks.find(track => trackKey(track) === query) ?? null;
  if (/^\d+$/.test(query)) return tracks[Number(query) - 1] ?? null;
  const exact = tracks.filter(track => normalize(track.name) === query || normalize(displayTrackName(track.name)) === query);
  return exact.length === 1 ? exact[0] : null;
}

function trackChoices(tracks, value) {
  const query = normalize(value);
  const choices = [];
  for (const [index, track] of tracks.entries()) {
    const label = `${index + 1}. ${displayTrackName(track.name)}`;
    if (query && !normalize(label).includes(query) && !normalize(track.name).includes(query)) continue;
    choices.push({ name: label.slice(0, 100), value: trackKey(track) });
    if (choices.length === 25) break;
  }
  return choices;
}

function formatTime(ms) {
  if (!Number.isFinite(ms) || ms < 0) return "—";
  const seconds = Math.floor(ms / 1000);
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor(seconds / 60) % 60;
  const remainder = String(seconds % 60).padStart(2, "0");
  return hours ? `${hours}:${String(minutes).padStart(2, "0")}:${remainder}` : `${minutes}:${remainder}`;
}

function progressText(elapsedMs, durationMs) {
  const elapsed = Math.max(0, Number.isFinite(elapsedMs) ? elapsedMs : 0);
  if (!Number.isFinite(durationMs) || durationMs <= 0) return `${formatTime(elapsed)} elapsed · duration unknown`;
  const clamped = Math.min(elapsed, durationMs);
  const filled = Math.round(12 * clamped / durationMs);
  return `${"━".repeat(filled)}${"─".repeat(12 - filled)}  ${formatTime(clamped)} / ~${formatTime(durationMs)}`;
}

module.exports = { discoverTracks, validateTrack, inspectTrack, displayTrackName, resolveTrack, trackChoices, formatTime, progressText };
