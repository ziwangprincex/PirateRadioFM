// Personal data outlives a player or MCP anchor. Keep it separate from the
// playback revision: a background checkpoint must never cancel a command.
import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { dataDir } from "./session.js";
import { withCrossProcessLock } from "./lock.js";
import { mpvCommand } from "./ipc.js";

interface Favorite { genre: string; name: string; }
interface HistoryItem { at: string; label: string; }
export interface EpisodeRef {
  feed: string;
  name: string;
  title: string;
  guid: string | null;
  key: string;
}
interface Bookmark extends EpisodeRef { seconds: number; run: string | null; }
interface Library { favorites: Favorite[]; history: HistoryItem[]; podcasts: Bookmark[]; }

function load(path: string): Library {
  let data: Library;
  try { data = JSON.parse(readFileSync(path, "utf8")); }
  catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return { favorites: [], history: [], podcasts: [] };
    throw new Error("Could not read library.json. Check the file before editing your library.");
  }
  if (!Array.isArray(data?.favorites) || !Array.isArray(data.history) || !Array.isArray(data.podcasts))
    throw new Error("Invalid library.json. Check the file before editing your library.");
  return data;
}

function library<T>(fn: (data: Library) => T): T {
  const dir = dataDir();
  return withCrossProcessLock(join(dir, "library.lock"), () => {
    const file = join(dir, "library.json");
    const data = load(file);
    const before = JSON.stringify(data);
    const result = fn(data);
    const after = JSON.stringify(data);
    if (before !== after) {
      const tmp = file + "." + randomUUID() + ".tmp";
      writeFileSync(tmp, after, { mode: 0o600 });
      renameSync(tmp, file);
    }
    return result;
  });
}

export function addFavorite(genre: string, name: string): string {
  return library(({ favorites }) => {
    const index = favorites.findIndex((f) => f.genre === genre && f.name === name);
    if (index !== -1) return `Already saved as #${index + 1}: ${name}.`;
    favorites.push({ genre, name });
    return `Saved #${favorites.length}: ${name} (${genre}).`;
  });
}

export function favoritesList(): string {
  return library(({ favorites }) => favorites.map((f, i) => `${i + 1}. ${f.name} (${f.genre})`).join("\n")
    || "No favorite stations yet. Play a station and use /favorite.");
}

export function favoriteAt(number: unknown, remove = false): Favorite {
  return library(({ favorites }) => {
    const n = typeof number === "string" && /^\d+$/.test(number.trim()) ? Number(number) : number;
    if (typeof n !== "number" || !Number.isSafeInteger(n) || n < 1 || n > favorites.length)
      throw new Error("Choose a station number from /favorites.");
    return remove ? favorites.splice(n - 1, 1)[0] : favorites[n - 1];
  });
}

// History contains display labels only, never the stream address, signed media
// URL or a private feed's query string. Failed storage mustn't undo playback.
export function recordPlay(label: string): void {
  try {
    library(({ history }) => {
      history.unshift({ at: new Date().toISOString(), label: label.replace(/https?:\/\/\S+/gi, "(URL)").replace(/\s+/g, " ").slice(0, 500) });
      history.splice(20);
    });
  } catch { process.stderr.write("radiohead: could not save playback history\n"); }
}

export function historyList(): string {
  return library(({ history }) => history.map((h) => `${new Date(h.at).toLocaleString()}  ${h.label}`).join("\n") || "No playback history yet.");
}

export function clearHistory(): string {
  return library(({ history }) => { history.length = 0; return "Playback history cleared."; });
}

export function lastPodcast(): EpisodeRef {
  return library(({ podcasts }) => {
    if (!podcasts.length) throw new Error("No saved podcast. Use /podcast first.");
    return podcasts[0];
  });
}

export function savedPosition(key: string): number {
  try {
    const seconds = library(({ podcasts }) => podcasts.find((p) => p.key === key)?.seconds);
    return typeof seconds === "number" && Number.isFinite(seconds) && seconds > 0 ? seconds : 0;
  } catch { return 0; }
}

// The run ID prevents a delayed IPC reply from an old player overwriting
// progress after another invocation has opened the same episode.
export function beginPodcast(episode: EpisodeRef, run: string | null, seconds: number): void {
  try {
    library((data) => {
      const others = data.podcasts.filter((p) => p.key !== episode.key);
      data.podcasts = [{ ...episode, run, seconds }, ...others.slice(0, 49)];
    });
  } catch { process.stderr.write("radiohead: could not save podcast bookmark\n"); }
}

export async function readProgress(ipc: string): Promise<{ position: number; duration?: number } | null> {
  const read = (key: string) => mpvCommand(ipc, ["get_property", key], 500).catch(() => null);
  const [position, duration] = await Promise.all([read("time-pos"), read("duration")]);
  if (typeof position !== "number" || !Number.isFinite(position) || position < 0) return null;
  return { position, duration: typeof duration === "number" && Number.isFinite(duration) && duration > 0 ? duration : undefined };
}

export async function checkpoint(player: { ipc?: string; podcastRun?: string }, final = false): Promise<void> {
  const { ipc, podcastRun } = player;
  if (!ipc || !podcastRun) return;
  const sample = await readProgress(ipc);
  try {
    library(({ podcasts }) => {
      const entry = podcasts.find((p) => p.run === podcastRun);
      if (!entry) return;
      if (sample) {
        const { position, duration } = sample;
        const finished = duration && duration - position <= Math.min(5, duration * 0.1);
        entry.seconds = finished ? 0 : Math.floor(position);
      }
      if (final) entry.run = null;
    });
  } catch { /* a missing checkpoint must never prevent pause or stop */ }
}
