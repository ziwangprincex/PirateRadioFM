// Radio source: picks/rotates stations from the shared station list, drives the player.
import * as player from "../player.js";
import * as spotify from "./spotify.js";
import * as applemusic from "./applemusic.js";
import { now, playbackEffect, releaseForMediaResolution } from "../state.js";
import { checkCancelled, request } from "../http.js";
import { favoriteAt, recordPlay } from "../library.js";
import { all, acceptedGenres, genreInfo, genres as allGenres, resolveGenre, type Station } from "../stations.js";

const stations = all();

export function genres(): string[] {
  return allGenres();
}

export function list(): string {
  return genres()
    .map((g) => {
      const info = genreInfo(g)!;
      return `${g} \u2014 ${info.label} (${stations[g].length} station${stations[g].length > 1 ? "s" : ""})`;
    })
    .join(", ");
}

// Try each candidate at most once. Discard the stream body immediately. A
// rejected connection or an HTML error page mustn't silence the old player.
export async function selectStation(list: Station[], start: number, direction: 1 | -1, count = list.length) {
  const failures: string[] = [];
  const limit = Math.min(list.length, count);
  for (let offset = 0; offset < limit; offset++) {
    const index = ((Math.trunc(start) + direction * offset) % list.length + list.length) % list.length;
    const station = list[index];
    try {
      const response = await request(station.url, { headers: { "User-Agent": "PirateRadioFM" } },
        { probe: true, retries: 0, timeoutMs: 4000 });
      if (!response.ok || response.status === 204) throw new Error(`HTTP ${response.status}`);
      const type = response.headers.get("content-type") ?? "";
      if (/^(text\/html|application\/(?:json|xml)|image\/)/i.test(type)) throw new Error("not an audio stream");
      return { index, station, remaining: direction * (limit - offset - 1), skipped: offset };
    } catch (e) {
      checkCancelled();
      failures.push(`${station.name} (${(e as Error).message})`);
    }
  }
  throw new Error(`No reachable station. ${failures.join(", ")}. Try another genre or /doctor.`);
}

interface Recovery {
  remaining: number;
  stillOwned: () => boolean;
  host?: { pid: number; token: string | null };
}

export async function playGenre(genre: string, index = 0, direction: 1 | -1 = 1, recovery?: Recovery): Promise<Station> {
  const g = resolveGenre(genre);
  if (!g) throw new Error(`Unknown genre "${genre}". Available: ${acceptedGenres().join(", ")}`);
  if (!player.playerAvailable()) throw new Error(player.installHint());
  const revision = now.revision;
  releaseForMediaResolution();
  const choice = await selectStation(stations[g], index, direction, recovery?.remaining);
  await playbackEffect(async () => {
    // A watchdog may finish its probe after a newer request took over.
    if (recovery && (now.revision !== revision || now.state !== "playing" || now.source !== "radio"
        || now.genre !== g || !recovery.stillOwned())) throw new Error("Station recovery superseded.");
    if (now.source === "spotify") {
      try { await spotify.pause(); } catch { /* best effort */ }
    }
    if (now.source === "applemusic") applemusic.pauseIfRunning();
    await player.play(choice.station.url, now.volume, { alternatives: choice.remaining, host: recovery?.host });
  });
  now.state = "playing";
  now.source = "radio";
  now.genre = g;
  now.stationName = choice.station.name;
  now.stationIndex = choice.index;
  recordPlay(`Radio · ${g} — ${choice.station.name}`);
  return choice.station;
}

export function playFavorite(number: unknown): Promise<Station> {
  const { genre, name } = favoriteAt(number);
  const index = stations[genre]?.findIndex((s) => s.name === name) ?? -1;
  if (index < 0) throw new Error(`"${name}" is no longer in the station catalog.`);
  return playGenre(genre, index);
}

export async function next(): Promise<Station> {
  if (now.source !== "radio" || !now.genre)
    throw new Error("No radio station is playing.");
  return playGenre(now.genre, now.stationIndex + 1);
}

export async function prev(): Promise<Station> {
  if (now.source !== "radio" || !now.genre)
    throw new Error("No radio station is playing.");
  return playGenre(now.genre, now.stationIndex - 1, -1);
}
