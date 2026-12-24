#!/usr/bin/env node
import { clearAnchor, readAnchor, withSessionLock, bindSession, playerMarker, type Anchor } from "./session.js";
import { pidAlive, sameProcess, killSameProcess, killPid, findOrphanPlayers, procStartToken } from "./proc.js";
import { lifecycleTestMode } from "./lifecycle-mode.js";
import { drainAll, livePlayers, owned, removeWatchdog, withLock, type ProcEntry } from "./registry.js";
import { startWatchdogLoop } from "./watchdog-loop.js";
import { checkpoint } from "./library.js";
import { withBudget } from "./http.js";
import { now, withState } from "./state.js";
import { playGenre } from "./sources/radio.js";

const anchorPid = Number(process.argv[2]);
const anchorToken = process.argv[3] || null;
const playerPid = Number(process.argv[4]);
const kind = process.argv[5] === "pid" ? "pid" : process.argv[5] === "standalone" ? "standalone" : "file";
const id = process.argv[6] || "legacy";
const playerToken = process.argv[7] || procStartToken(playerPid);
const alternatives = Number(process.argv[8] ?? 0);
if (!Number.isInteger(anchorPid) || anchorPid <= 0 || !Number.isInteger(playerPid) || playerPid <= 0) process.exit(1);
bindSession(id);
const anchor: Anchor = { pid: anchorPid, token: anchorToken, sessionId: id === "legacy" ? undefined : id };
function stillOurAnchor(): boolean {
  const cur = readAnchor();
  return !!cur && cur.pid === anchor.pid && cur.token === anchor.token && cur.sessionId === anchor.sessionId;
}
function stopOwned(): void {
  const { players, watchdogs } = drainAll(id);
  for (const p of players) killSameProcess(p.pid, p.token);
  for (const w of watchdogs) if (w.pid !== process.pid) killSameProcess(w.pid, w.token);
  for (const pid of findOrphanPlayers(playerMarker(id))) killPid(pid);
}
const POLL_MS = lifecycleTestMode ? 50 : 3000;
let tick = 0;
let recover = false;
let saving = false;
// Player metadata is immutable for this run. Avoid a process listing or a
// registry lock on every tick, especially on Windows.
let tracked: ProcEntry | null | undefined;

// A CLI may already have exited when a station disconnects. Only its own
// registered watchdog can take the next station, while its anchor is live.
function canRecover(): boolean {
  if (kind === "file" && !stillOurAnchor()) return false;
  if (kind !== "standalone" && !sameProcess(anchorPid, anchorToken)) return false;
  return withLock((r) => r.watchdogs.some((wd) => wd.pid === process.pid && owned(wd, id)))
    && livePlayers(id).length === 0;
}

async function finish(): Promise<void> {
  try {
    if (!recover || !canRecover()) return;
    await withBudget(() => withState(async () => {
      if (now.state !== "playing" || now.source !== "radio" || !now.genre) return;
      const direction = alternatives > 0 ? 1 : -1;
      await playGenre(now.genre, now.stationIndex + direction, direction, {
        remaining: Math.abs(alternatives), stillOwned: canRecover,
        host: kind === "pid" ? anchor : undefined,
      });
    }));
  } catch { /* a stopped session or exhausted list must stay silent */ }
  finally {
    try { removeWatchdog(process.pid); } catch {}
    process.exit(0);
  }
}

startWatchdogLoop(POLL_MS, () => {
  tick++;
  if (kind === "file" && !stillOurAnchor()) return true;
  if (!pidAlive(playerPid) || (tick % 10 === 0 && !sameProcess(playerPid, playerToken))) {
    recover = Number.isSafeInteger(alternatives) && alternatives !== 0;
    return true;
  }
  if (tracked === undefined)
    tracked = withLock((r) => r.players.find((p) => p.pid === playerPid && owned(p, id))) ?? null;
  if (!saving && tracked?.podcastRun) {
    saving = true;
    void checkpoint(tracked).finally(() => { saving = false; });
  }
  if (kind === "standalone") return false;
  const dead = !pidAlive(anchorPid) || (tick % 10 === 0 && !sameProcess(anchorPid, anchorToken));
  if (!dead) return false;
  if (kind === "pid") {
    killSameProcess(playerPid, playerToken);
    return true;
  }
  return withSessionLock(() => {
    if (!stillOurAnchor()) return true;
    stopOwned();
    clearAnchor(anchor);
    return true;
  });
}, () => { void finish(); });
