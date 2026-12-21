const fs = require("node:fs");
const path = require("node:path");

// Validate the Ogg container and Opus identification packet without loading
// the complete audio file into memory.
function validateTrack(trackPath) {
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

    return stat.size;
  } catch (error) {
    if (error.code === "ENOENT") {
      throw new Error("file does not exist.");
    }
    throw error;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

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
      const size = validateTrack(filePath);
      tracks.push({ name, path: filePath, size });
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

module.exports = { discoverTracks, validateTrack, displayTrackName };
