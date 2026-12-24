import { promisify } from "node:util";
import { request, operationSignal, checkCancelled } from "../http.js";
// HÖR Berlin (hoer.live) source. HÖR has no Icecast/HLS audio endpoint — its
// "radio" is a YouTube live stream embedded on the homepage (the same page
// shows the latest archived set outside broadcast hours). So: scrape the
// homepage for the current videoId, let yt-dlp resolve the direct audio URL,
// and play it through the existing local player pipeline. Needs yt-dlp on PATH.
import { execFile } from "node:child_process";
import { now, playbackEffect } from "../state.js";
import * as player from "../player.js";
import * as spotify from "./spotify.js";
import * as applemusic from "./applemusic.js";
import { recordPlay } from "../library.js";

const HOME = "https://hoer.live/";
// Same UA the site is served to browsers with; the default node UA gets the
// page too today, but don't depend on it.
const UA = { "User-Agent": "Mozilla/5.0" };

async function currentVideo(): Promise<{ id: string; title: string | null }> {
  const r = await request(HOME, { headers: UA, redirect: "follow" });
  if (!r.ok) throw new Error(`hoer.live returned ${r.status}.`);
  const html = await r.text();
  // The homepage inlines the YT.Player init: videoId: 'coAiJFnN8Yw'
  const m = html.match(/videoId:\s*['"]([\w-]{6,20})['"]/);
  if (!m) throw new Error("Couldn't find the current show on hoer.live — the page layout may have changed.");
  const id = m[1];
  let title: string | null = null;
  try {
    const o = await request(`https://www.youtube.com/oembed?url=https://www.youtube.com/watch?v=${id}&format=json`);
    if (o.ok) title = ((await o.json()) as { title?: string }).title ?? null;
  } catch {
    /* title is cosmetic */
  }
  return { id, title };
}

// yt-dlp -g prints the direct media URL (for live shows: an HLS manifest) —
// both mpv and ffplay play either. The id is regex-restricted to [\w-], and it
// goes through an argv array, so nothing can be injected.
//
// YouTube gates many streams behind bot-detection. Two auth options:
//   HOER_COOKIES_FILE          — path to an exported cookies.txt (Netscape fmt).
//                                Lock-free; works while the browser is open.
//   HOER_COOKIES_FROM_BROWSER  — browser name for yt-dlp (chrome, firefox, edge,
//                                brave, ...). Chrome/Edge must be closed on
//                                Windows (they lock the cookie DB).
async function resolveAudioUrl(id: string): Promise<string> {
  const args = ["-g", "-f", "bestaudio/best"];
  const cookieFile = process.env.HOER_COOKIES_FILE?.trim();
  const browser = process.env.HOER_COOKIES_FROM_BROWSER?.trim();
  if (cookieFile) args.push("--cookies", cookieFile);
  else if (browser) args.push("--cookies-from-browser", browser);
  args.push(`https://www.youtube.com/watch?v=${id}`);

  let out: string;
  try {
    out = (await promisify(execFile)("yt-dlp", args, { encoding: "utf8", timeout: 30_000, windowsHide: true, signal: operationSignal() })).stdout;
  } catch (e) {
    // A cancelled command or an exhausted operation budget is not a yt-dlp
    // failure; report it as such instead of blaming the video.
    checkCancelled();
    if ((e as NodeJS.ErrnoException).code === "ENOENT")
      throw new Error(
        "HÖR streams via YouTube, which needs yt-dlp:\n" +
          "  macOS:   brew install yt-dlp\n" +
          "  Windows: winget install yt-dlp\n" +
          "  Linux:   pipx install yt-dlp  (or your package manager)",
      );
    const stderr = String((e as { stderr?: unknown }).stderr ?? "");
    if (/Could not copy .* cookie database|database is locked/i.test(stderr))
      throw new Error(
        "Couldn't read the browser's cookie database — it's locked because the browser is running.\n" +
          "Fully quit " + (browser ?? "the browser") + " and retry, or export cookies to a file:\n" +
          "  HOER_COOKIES_FILE=/path/to/cookies.txt",
      );
    if (/confirm you.?re not a bot|Sign in to confirm/i.test(stderr))
      throw new Error(
        "YouTube blocked this stream with a bot check. Authenticate yt-dlp:\n" +
          "  HOER_COOKIES_FROM_BROWSER=firefox  (works while open)\n" +
          "  HOER_COOKIES_FROM_BROWSER=chrome   (must close Chrome first on Windows)\n" +
          "  HOER_COOKIES_FILE=/path/to/cookies.txt  (exported Netscape cookies — always works)",
      );
    if ((e as { killed?: boolean }).killed)
      throw new Error("yt-dlp timed out resolving the HÖR stream (slow network, or YouTube is throttling). Try again.");
    throw new Error("yt-dlp couldn't resolve the HÖR stream (video may be members-only or region-locked).");
  }
  const url = out.trim().split("\n")[0];
  if (!url?.startsWith("http")) throw new Error("yt-dlp returned no stream URL for the HÖR show.");
  return url;
}

export async function play(): Promise<string> {
  const { id, title } = await currentVideo();
  const url = await resolveAudioUrl(id);
  await playbackEffect(async () => {
    // Silence remote sources before starting the local stream (same pattern as
    // radio/podcast); player.play() kills any previous local player itself.
    if (now.source === "spotify") {
      try { await spotify.pause(); } catch { /* best effort */ }
    }
    if (now.source === "applemusic") applemusic.pauseIfRunning();
    await player.play(url, now.volume);
  });
  now.state = "playing";
  now.source = "hoer";
  now.title = title ?? "HÖR Berlin";
  recordPlay(`HÖR · ${now.title}`);
  return `> HÖR Berlin — ${title ?? "current show"}`;
}

// Used only when the old player exited. A live player resumes in place via IPC;
// on restart resolve a fresh URL because signed stream URLs can expire.
export async function resume(): Promise<string> {
  return play();
}
