import { spawn, spawnSync } from "node:child_process";
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer as httpServer } from "node:http";
import { createServer as socketServer } from "node:net";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { request, withBudget } from "./http.js";
import { mpvCommand } from "./ipc.js";

const home = mkdtempSync(join(tmpdir(), "pr-optimization-"));
process.env.HOME = home;
process.env.USERPROFILE = home;
process.env.PIRATE_RADIO_SESSION = "optimization-tests";
// Dynamic imports ensure state paths are computed only after HOME is isolated.
const { withState, playbackEffect, now, loadState } = await import("./state.js");
const { bindSession, dataDir } = await import("./session.js");
const { addPlayer, livePlayers, drainAll } = await import("./registry.js");
process.on("exit", () => rmSync(home, { recursive: true, force: true }));
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function withHttp(fn: (url: string, hits: Record<string, number>) => Promise<void>): Promise<void> {
  const hits: Record<string, number> = {};
  const server = httpServer((req, res) => {
    const path = req.url!;
    hits[path] = (hits[path] ?? 0) + 1;
    if (path === "/stall") { res.writeHead(200); res.write("partial"); return; }
    if (path === "/retry" && hits[path] === 1) { res.writeHead(503); res.end(); return; }
    if (path === "/rate") { res.writeHead(429, { "Retry-After": "120" }); res.end(); return; }
    if (path === "/write") { res.writeHead(503); res.end(); return; }
    if (path === "/large") { res.end("x".repeat(1024)); return; }
    res.end(JSON.stringify({ ok: true }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try { await fn(`http://127.0.0.1:${(server.address() as { port: number }).port}`, hits); }
  finally { server.closeAllConnections(); await new Promise<void>((resolve) => server.close(() => resolve())); }
}

test("HTTP: timeout covers stalled response bodies, not just headers", async () => {
  await withHttp(async (url) => {
    const start = Date.now();
    await assert.rejects(request(`${url}/stall`, {}, { timeoutMs: 100, retries: 0 }));
    assert.ok(Date.now() - start < 1500);
  });
});
test("HTTP: bounded GET retry, no automatic replay of writes, Retry-After budget", async () => {
  await withHttp(async (url, hits) => {
    assert.deepEqual(await (await request(`${url}/retry`)).json(), { ok: true });
    assert.equal(hits["/retry"], 2);
    assert.equal((await request(`${url}/write`, { method: "POST" })).status, 503);
    assert.equal(hits["/write"], 1);
    await assert.rejects(request(`${url}/rate`, {}, { budgetMs: 500 }), /budget/);
    assert.equal(hits["/rate"], 1);
    await assert.rejects(request(`${url}/large`, {}, { maxBytes: 100, retries: 0 }), /size limit/);
    assert.equal(await (await request(`${url}/large`, {}, { maxBytes: 100, truncate: true, retries: 0 })).text(), "x".repeat(100));
  });
});
test("HTTP: caller cancellation and total operation budget abort pending reads", async () => {
  await withHttp(async (url) => {
    const ac = new AbortController();
    const pending = request(`${url}/stall`, { signal: ac.signal });
    setTimeout(() => ac.abort(), 50);
    await assert.rejects(pending);
    await assert.rejects(withBudget(() => request(`${url}/stall`), undefined, 80));
  });
});

// What the fake mpv reports as its `metadata` property.
let ipcMetadata: Record<string, string> = { "icy-name": "Groove Salad", "icy-title": "Kick Bong - Just You And Me" };
async function withIpc(fn: (path: string, commands: unknown[][]) => Promise<void>, properties: Record<string, unknown> = {}): Promise<void> {
  const path = process.platform === "win32" ? `\\\\.\\pipe\\pr-test-${randomUUID()}` : join(home, "mpv.sock");
  const commands: unknown[][] = [];
  const server = socketServer((socket) => {
    socket.setEncoding("utf8");
    let buffer = "";
    socket.on("data", (chunk: string) => {
      buffer += chunk;
      if (!buffer.includes("\n")) return;
      const message = JSON.parse(buffer.trim());
      commands.push(message.command);
      if (message.command[0] === "stall") return;
      if (message.command[0] === "disconnect") { socket.destroy(); return; }
      socket.write(JSON.stringify({ event: "property-change", data: 4 }) + "\n");
      const key = message.command[1];
      const data = key === "metadata" ? ipcMetadata : Object.hasOwn(properties, key) ? properties[key] : true;
      const reply = JSON.stringify({ request_id: message.request_id, error: message.command[0] === "fail" ? "invalid parameter" : "success", data });
      socket.write(reply.slice(0, 5));
      socket.write(reply.slice(5) + "\n");
    });
  });
  server.listen(path);
  await once(server, "listening");
  try { await fn(path, commands); }
  finally { await new Promise<void>((resolve) => server.close(() => resolve())); }
}
test("IPC: pause, resume and volume use acknowledged commands without restarting", async () => {
  await withIpc(async (path, commands) => {
    for (const command of [["set_property", "pause", true], ["set_property", "pause", false], ["set_property", "volume", 37]]) {
      assert.equal(await mpvCommand(path, command), true);
    }
    assert.equal(commands.length, 3);
    assert.deepEqual(commands[2], ["set_property", "volume", 37]);
  });
});
test("IPC: timeout, disconnect, error replies and cancellation are surfaced", async () => {
  await withIpc(async (path) => {
    await assert.rejects(mpvCommand(path, ["stall"], 50), /timed out/);
    await assert.rejects(mpvCommand(path, ["disconnect"]), /disconnected/);
    await assert.rejects(mpvCommand(path, ["fail"]), /invalid parameter/);
    const ac = new AbortController();
    const pending = mpvCommand(path, ["stall"], 1500, ac.signal);
    setTimeout(() => ac.abort(), 30);
    await assert.rejects(pending, /cancelled/);
  });
});

test("state: slow preparation does not lock out a newer command; stale effect rejected", async () => {
  let ready!: () => void;
  const started = new Promise<void>((resolve) => { ready = resolve; });
  let acted = false;
  const slow = withState(async () => {
    ready();
    await sleep(150);
    await playbackEffect(() => { acted = true; now.genre = "stale"; });
  }, true);
  const rejection = assert.rejects(slow, /superseded/);
  await started;
  await withState(() => playbackEffect(() => { now.genre = "new"; }), true);
  await rejection;
  assert.equal(acted, false);
  loadState();
  assert.equal(now.genre, "new");
});
test("state: effects remain serialized through commit and next command refreshes state", async () => {
  let ready!: () => void;
  const started = new Promise<void>((resolve) => { ready = resolve; });
  const first = withState(() => playbackEffect(async () => {
    ready();
    await sleep(100);
    now.genre = "committed";
  }), true);
  await started;
  let observed = "";
  const second = withState(() => playbackEffect(() => { observed = now.genre!; now.volume = 37; }), true);
  await Promise.all([first, second]);
  assert.equal(observed, "committed");
  loadState();
  assert.equal(now.volume, 37);
});

test("controls route to the source committed by the preceding effect", async () => {
  const { runTool } = await import("./tools.js");
  await withState(() => { now.source = null; now.state = "stopped"; });
  let ready!: () => void;
  const started = new Promise<void>((resolve) => { ready = resolve; });
  let finish!: () => void;
  const gate = new Promise<void>((resolve) => { finish = resolve; });
  const first = withState(() => playbackEffect(async () => {
    ready();
    await gate;
    now.source = "hoer";
    now.state = "playing";
  }), true);
  await started;
  const next = assert.rejects(runTool("radio_next"), /HÖR is a single live channel/);
  finish();
  await Promise.all([first, next]);
});

test("stop can interrupt a podcast restart while the feed is still loading", async (t) => {
  const { runTool } = await import("./tools.js");
  await withState(() => {
    now.source = "podcast"; now.state = "paused"; now.podcastFeed = "https://feed.invalid/rss";
  });
  let ready!: () => void;
  const started = new Promise<void>((resolve) => { ready = resolve; });
  let finish!: () => void;
  const gate = new Promise<void>((resolve) => { finish = resolve; });
  t.mock.method(globalThis, "fetch", async (url: string) => {
    if (url === "https://feed.invalid/rss") {
      ready();
      await gate;
      return new Response('<item><title>Episode</title><enclosure url="https://feed.invalid/test.mp3"/></item>');
    }
    return new Response(null, { status: 206 });
  });
  const controller = new AbortController();
  const resume = runTool("radio_resume", {}, controller.signal);
  try {
    await started;
    assert.equal(await runTool("radio_stop", {}, AbortSignal.timeout(2000)), "[] Stopped.");
  } catch (e) {
    controller.abort();
    throw e;
  } finally {
    finish();
    if (controller.signal.aborted) await resume.catch(() => {});
  }
  await assert.rejects(resume, /superseded/);
  loadState();
  assert.equal(now.source, null);
  assert.equal(now.state, "stopped");
});
test("state: independent fields merge, same-field conflicts fail, failed drafts do not persist", async () => {
  await Promise.all([
    withState(async () => { await sleep(50); now.title = "merged"; }),
    withState(() => { now.volume = 42; }),
  ]);
  const slow = withState(async () => { await sleep(50); now.title = "loser"; });
  const rejection = assert.rejects(slow, /Concurrent state/);
  await withState(() => { now.title = "winner"; });
  await rejection;
  await assert.rejects(withState(() => { now.volume = 99; throw new Error("failed"); }), /failed/);
  loadState();
  assert.equal(now.title, "winner");
  assert.equal(now.volume, 42);
});

test("state: reads tolerate invalid saved numbers and cancelled commands leave the revision alone", async () => {
  const { runTool } = await import("./tools.js");
  mkdirSync(dataDir(), { recursive: true });
  const file = join(dataDir(), "state.json");
  const saved = JSON.stringify({ revision: 8, volume: 123, stationIndex: 1.5, episodeIndex: -3 });
  writeFileSync(file, saved);
  assert.equal(await runTool("radio_now_playing"), "Stopped.");
  await assert.rejects(runTool("radio_stop", {}, AbortSignal.abort(new Error("cancelled"))), /cancelled/);
  assert.equal(readFileSync(file, "utf8"), saved);
  loadState();
  assert.equal(now.episodeIndex, 0);
  assert.equal(now.stationIndex, 0);
  assert.equal(now.volume, 100);
  assert.equal(now.episodeGuid, null);
});
test("registry: draining one session preserves another session's process", () => {
  bindSession("one"); addPlayer(process.pid, "same.invalid");
  bindSession("two"); addPlayer(process.pid, "same.invalid");
  assert.equal(drainAll("one").players.length, 1);
  assert.equal(livePlayers("two").length, 1);
  assert.equal(livePlayers("one").length, 0);
  drainAll("two");
  bindSession("legacy");
  assert.ok(dataDir().includes("sessions"));
});

test("real mpv: pause/resume/volume retain PID and media position (null audio output)", async (t) => {
  if (spawnSync("mpv", ["--version"], { stdio: "ignore", timeout: 3000 }).status !== 0) { t.skip("mpv is not installed"); return; }
  const path = process.platform === "win32" ? `\\\\.\\pipe\\pr-real-${randomUUID()}` : join(home, "real.sock");
  const wav = join(home, "silence.wav");
  const bytes = 8000 * 2 * 20;
  const header = Buffer.alloc(44);
  header.write("RIFF"); header.writeUInt32LE(36 + bytes, 4); header.write("WAVEfmt ", 8);
  header.writeUInt32LE(16, 16); header.writeUInt16LE(1, 20); header.writeUInt16LE(1, 22);
  header.writeUInt32LE(8000, 24); header.writeUInt32LE(16000, 28);
  header.writeUInt16LE(2, 32); header.writeUInt16LE(16, 34); header.write("data", 36); header.writeUInt32LE(bytes, 40);
  writeFileSync(wav, Buffer.concat([header, Buffer.alloc(bytes)]));
  const mpv = spawn("mpv", ["--no-config", "--no-video", "--ao=null", "--pause", "--keep-open=yes", `--input-ipc-server=${path}`, wav], { stdio: "ignore", windowsHide: true });
  mpv.on("error", () => {});
  try {
    const deadline = Date.now() + 5000;
    for (;;) {
      try { await mpvCommand(path, ["get_property", "duration"], 300); break; }
      catch (e) { if (Date.now() > deadline) throw e; await sleep(50); }
    }
    assert.ok(mpv.pid);
    addPlayer(mpv.pid, "local-test", { ipc: path, player: "mpv" });
    await withState(() => { now.source = "podcast"; now.state = "paused"; });
    await mpvCommand(path, ["seek", 5, "absolute+exact"]);
    const before = Number(await mpvCommand(path, ["get_property", "time-pos"]));
    const { runTool } = await import("./tools.js");
    assert.match(await runTool("radio_now_playing"), /^Paused: Podcast .* \(0:05\/0:20\)/);
    await runTool("radio_volume", { level: 37 });
    assert.equal(await mpvCommand(path, ["get_property", "volume"]), 37);
    await runTool("radio_resume");
    await sleep(150);
    await runTool("radio_pause");
    assert.equal(await mpvCommand(path, ["get_property", "pause"]), true);
    assert.equal(await mpvCommand(path, ["get_property", "pid"]), mpv.pid);
    assert.ok(Number(await mpvCommand(path, ["get_property", "time-pos"])) >= before);
  } finally {
    drainAll();
    if (mpv.exitCode === null && mpv.signalCode === null) {
      const exited = once(mpv, "exit"); mpv.kill(); await exited;
    }
  }
});

test("now playing: podcast progress works when paused and degrades without duration or IPC", async () => {
  const { runTool } = await import("./tools.js");
  await withState(() => {
    now.source = "podcast"; now.state = "paused"; now.podcastName = "Lab"; now.title = "Part 1"; now.volume = 50;
  });
  for (const [position, duration, suffix] of [
    [3662.9, 5400, " (1:01:02/1:30:00)"],
    [0, null, " (0:00)"],
    [null, 60, ""],
  ] as const) {
    await withIpc(async (path) => {
      addPlayer(process.pid, "local-test", { ipc: path, player: "mpv" });
      try {
        assert.equal(await runTool("radio_now_playing"), `Paused: Podcast Lab — Part 1${suffix} (vol 50)`);
      } finally { drainAll(); }
    }, { "time-pos": position, duration });
  }
  assert.match(await runTool("radio_now_playing"), /player exited.*\/resume.*beginning/);
  await withState(() => { now.state = "playing"; });
  addPlayer(process.pid, "local-test", { player: "ffplay" });
  try {
    assert.equal(await runTool("radio_now_playing"), "Playing: Podcast Lab — Part 1 (vol 50)");
  } finally { drainAll(); }
});

test("ffplay: pause is refused, volume is kept for the next play, player survives", async () => {
  const { runTool } = await import("./tools.js");
  await withState(() => { now.source = "podcast"; now.state = "playing"; now.volume = 42; });
  addPlayer(process.pid, "local-test", { player: "ffplay" });
  try {
    await assert.rejects(runTool("radio_pause"), /requires mpv/);
    assert.match(await runTool("radio_volume", { level: 33 }), /vol 33 \(applies from the next/);
    loadState();
    assert.equal(now.state, "playing");
    assert.equal(now.volume, 33);
    assert.equal(livePlayers().length, 1);
  } finally { drainAll(); }
});

test("ffplay: resume on a running player reports playing instead of demanding mpv", async () => {
  const { runTool } = await import("./tools.js");
  await withState(() => { now.source = "radio"; now.genre = "jazz"; now.state = "playing"; });
  addPlayer(process.pid, "local-test", { player: "ffplay" });
  try {
    assert.match(await runTool("radio_resume"), /^> Resumed/);
    assert.equal(livePlayers().length, 1);
  } finally { drainAll(); }
});

test("state: a volume change does not supersede a playback request still resolving", async () => {
  const { runTool } = await import("./tools.js");
  await withState(() => { now.source = null; now.state = "stopped"; now.volume = 80; });
  let ready!: () => void;
  const started = new Promise<void>((resolve) => { ready = resolve; });
  let playedAt = -1;
  const pending = withState(async () => {
    ready();
    await sleep(150);
    await playbackEffect(() => { playedAt = now.volume; now.genre = "resolved"; });
  }, true);
  await started;
  assert.equal(await runTool("radio_volume", { level: 23 }), "vol 23");
  await pending;
  assert.equal(playedAt, 23, "the pending play must start at the newly chosen volume");
  loadState();
  assert.equal(now.genre, "resolved");
  assert.equal(now.volume, 23);
});

test("tools: blank required text arguments are rejected before any side effect", async () => {
  const { runTool } = await import("./tools.js");
  // An empty name used to match every Spotify device and move playback.
  await assert.rejects(runTool("spotify_transfer", { device: "  " }), /Missing "device"/);
  await assert.rejects(runTool("podcast_play", {}), /Missing "target"/);
  await assert.rejects(runTool("spotify_complete_login", { code: "" }), /Missing "code"/);
});

test("HTTP: network failures name their cause instead of a bare 'fetch failed'", async () => {
  const server = httpServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const port = (server.address() as { port: number }).port;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await assert.rejects(request(`http://127.0.0.1:${port}/`, {}, { retries: 0 }), /ECONNREFUSED/);
});

test("stop: the server's own child player is reaped on the event loop, not waited out", async (t) => {
  // taskkill /F is synchronous on Windows; there is no grace period to wait out.
  if (process.platform === "win32") { t.skip("POSIX signals only"); return; }
  const { stop } = await import("./player.js");
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
  await once(child, "spawn");
  addPlayer(child.pid!, "local-test");
  // A child that exits stays a zombie (still "alive" to kill(pid, 0)) until
  // libuv reaps it. A blocking wait never lets that happen, so every stop in
  // the MCP server used to sit out the full grace period and then SIGKILL.
  let reapedDuringStop = false;
  child.once("exit", () => { reapedDuringStop = true; });
  const started = Date.now();
  await stop();
  assert.ok(reapedDuringStop, "the child must be reaped while stop() waits");
  assert.ok(Date.now() - started < 240, `stop() took ${Date.now() - started}ms — it sat out the kill grace period`);
  assert.equal(livePlayers().length, 0);
});

test("now playing: shows the song on air from the stream's ICY metadata", async () => {
  const { runTool } = await import("./tools.js");
  await withState(() => { now.source = "radio"; now.genre = "chill"; now.stationName = "SomaFM Groove Salad"; now.state = "playing"; now.volume = 80; });
  await withIpc(async (path) => {
    addPlayer(process.pid, "local-test", { ipc: path, player: "mpv" });
    try {
      assert.equal(await runTool("radio_now_playing"), "Playing: chill radio — SomaFM Groove Salad — ♪ Kick Bong - Just You And Me (vol 80)");
    } finally { drainAll(); }
  });
  // ffplay has no control channel: the station line alone, as before.
  addPlayer(process.pid, "local-test", { player: "ffplay" });
  try {
    assert.equal(await runTool("radio_now_playing"), "Playing: chill radio — SomaFM Groove Salad (vol 80)");
  } finally { drainAll(); }
});

test("now playing: reads the title from the station when mpv missed it, or under ffplay", async () => {
  const { runTool } = await import("./tools.js");
  // A minimal ICY stream: 16 audio bytes, a metadata block, then more audio
  // that never ends — like a real station, the reader must stop by itself.
  let hits = 0;
  const station = httpServer((req, res) => {
    hits++;
    // SomaFM, like many stations, refuses Node's default "node" User-Agent.
    if (!String(req.headers["user-agent"]).startsWith("PirateRadioFM")) { res.writeHead(403); res.end(); return; }
    if (req.headers["icy-metadata"] !== "1") { res.writeHead(400); res.end(); return; }
    // /silent is like WWOZ: ICY metadata blocks that never carry a title.
    const meta = Buffer.from(req.url === "/silent" ? "" : "StreamTitle='Patty Griffin - Ohio';StreamUrl='';");
    const padded = Buffer.alloc(Math.ceil(meta.length / 16) * 16); meta.copy(padded);
    res.writeHead(200, { "content-type": "audio/mpeg", "icy-metaint": "16" });
    res.write(Buffer.concat([Buffer.alloc(16), Buffer.from([padded.length / 16]), padded]));
    const more = setInterval(() => res.write(Buffer.alloc(16)), 20);
    res.on("close", () => clearInterval(more));
  });
  station.listen(0, "127.0.0.1");
  await once(station, "listening");
  const url = `http://127.0.0.1:${(station.address() as { port: number }).port}/stream`;
  const line = "Playing: paradise radio — Radio Paradise Main Mix — ♪ Patty Griffin - Ohio (vol 80)";
  try {
    await withState(() => { now.source = "radio"; now.genre = "paradise"; now.stationName = "Radio Paradise Main Mix"; now.state = "playing"; now.volume = 80; });
    // mpv connected but never surfaced the station's one-per-song title block.
    ipcMetadata = { "icy-name": "Radio Paradise" };
    await withIpc(async (path) => {
      addPlayer(process.pid, "local-test", { ipc: path, player: "mpv", url });
      try { assert.equal(await runTool("radio_now_playing"), line); } finally { drainAll(); }
    });
    // ffplay has no control channel at all.
    addPlayer(process.pid, "local-test", { player: "ffplay", url });
    try { assert.equal(await runTool("radio_now_playing"), line); } finally { drainAll(); }
    assert.equal(hits, 2);
    // A station that publishes an empty title is believed: no extra connection.
    ipcMetadata = { "icy-name": "KEXP", "icy-title": "" };
    await withIpc(async (path) => {
      addPlayer(process.pid, "local-test", { ipc: path, player: "mpv", url });
      try { assert.equal(await runTool("radio_now_playing"), "Playing: paradise radio — Radio Paradise Main Mix (vol 80)"); } finally { drainAll(); }
    });
    assert.equal(hits, 2);
    // A station that sends no titles at all is asked once per player, not on
    // every call: each request is a new connection, slow on a distant station.
    const silent = url.replace("/stream", "/silent");
    addPlayer(process.pid, "local-test", { player: "ffplay", url: silent });
    try {
      for (let i = 0; i < 2; i++) assert.equal(await runTool("radio_now_playing"), "Playing: paradise radio — Radio Paradise Main Mix (vol 80)");
    } finally { drainAll(); }
    assert.equal(hits, 3);
  } finally {
    ipcMetadata = { "icy-name": "Groove Salad", "icy-title": "Kick Bong - Just You And Me" };
    station.closeAllConnections();
    await new Promise<void>((resolve) => station.close(() => resolve()));
  }
});

test("stop: a failed remote pause is reported but still records the stop", async () => {
  const { runTool } = await import("./tools.js");
  // Isolated HOME has no Spotify tokens, so the remote pause must fail.
  await withState(() => { now.source = "spotify"; now.state = "playing"; });
  assert.match(await runTool("radio_stop"), /^\[\] Stopped\. \(Spotify did not confirm: Not logged in/);
  loadState();
  assert.equal(now.state, "stopped");
  assert.equal(now.source, null);
});

test("Spotify: paused volume and device changes reach the selected device without forcing playback", async (t) => {
  const { runTool } = await import("./tools.js");
  await withState(() => { now.source = "spotify"; now.state = "paused"; now.volume = 40; });
  const token = join(home, ".pirate-radio", "spotify.json");
  writeFileSync(token, JSON.stringify({ access_token: "test", expires_at: Date.now() + 60_000 }));
  t.after(() => rmSync(token, { force: true }));
  const writes: { path: string; body: unknown }[] = [];
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    const path = url.replace("https://api.spotify.com/v1", "");
    if (path === "/me/player/devices") return Response.json({ devices: [
      null,
      { id: "two", name: "Studio Mini", type: "Speaker" },
      { id: "one", name: "Studio", type: "Computer" },
      { id: null, name: "Unavailable" },
    ] });
    if (init.method === "PUT") writes.push({ path, body: init.body ? JSON.parse(String(init.body)) : null });
    return new Response(null, { status: 204 });
  });
  assert.equal(await runTool("radio_volume", { level: 21 }), "vol 21");
  assert.equal(await runTool("spotify_transfer", { device: "studio" }), "Playback moved to Studio.");
  await assert.rejects(runTool("spotify_transfer", { device: "stud" }), /multiple devices.*Studio Mini \[two\].*Studio \[one\]/);
  assert.equal(await runTool("spotify_transfer", { device: " two " }), "Playback moved to Studio Mini.");
  assert.deepEqual(writes, [
    { path: "/me/player/volume?volume_percent=21", body: null },
    { path: "/me/player", body: { device_ids: ["one"] } },
    { path: "/me/player", body: { device_ids: ["two"] } },
  ]);
  assert.equal(await runTool("radio_now_playing"), "Spotify — nothing playing.");
  loadState();
  assert.equal(now.state, "paused");
  assert.equal(now.volume, 21);
});

test("state: failed effects release locks and session retirement rejects stale requests", async () => {
  await assert.rejects(withState(() => playbackEffect(() => { throw new Error("effect failed"); }), true), /effect failed/);
  await withState(() => playbackEffect(() => { now.volume = 41; }), true);
  const { writeAnchor, clearAnchor } = await import("./session.js");
  const anchor = writeAnchor(process.pid);
  try {
    await assert.rejects(withState(async () => {
      clearAnchor(anchor);
      await playbackEffect(() => assert.fail("retired session must not act"));
    }, true), /superseded/);
  } finally { clearAnchor(anchor); bindSession("legacy"); }
});

test("radio: selection skips errors and HTML in order and limits recovery to untried stations", async (t) => {
  const { selectStation } = await import("./sources/radio.js");
  const stations = ["bad", "html", "ok", "other"].map((name) => ({ name, url: `https://station.invalid/${name}` }));
  const tried: string[] = [];
  t.mock.method(globalThis, "fetch", async (url: string) => {
    const name = new URL(url).pathname.slice(1);
    tried.push(name);
    if (name === "bad") return new Response(null, { status: 503 });
    return new Response(null, { headers: { "content-type": name === "html" ? "text/html" : "audio/mpeg" } });
  });
  const chosen = await selectStation(stations, 0, 1);
  assert.deepEqual(tried, ["bad", "html", "ok"]);
  assert.equal(chosen.index, 2);
  assert.equal(chosen.remaining, 1);
  tried.length = 0;
  const prev = await selectStation(stations, 0, -1);
  assert.deepEqual(tried, ["bad", "other"]);
  assert.equal(prev.remaining, -2);
  tried.length = 0;
  await assert.rejects(selectStation(stations, 0, 1, 2), /No reachable station.*503.*not an audio/);
  assert.deepEqual(tried, ["bad", "html"]);
  const cancelled = AbortSignal.abort(new Error("cancelled"));
  await assert.rejects(withBudget(() => selectStation(stations, 0, 1), cancelled), /cancelled/);
  assert.equal(tried.length, 2);
});

test("library: favorites are numbered, duplicate-safe and independent of history and playback", async () => {
  const { runTool } = await import("./tools.js");
  const { recordPlay } = await import("./library.js");
  await withState(() => { now.source = "radio"; now.genre = "jazz"; now.stationName = "Radio Swiss Jazz"; now.state = "playing"; });
  const revision = await withState(() => now.revision);
  assert.match(await runTool("radio_favorite"), /Saved #1/);
  assert.match(await runTool("radio_favorite"), /Already saved/);
  for (const number of [0, true, -1, "1.1", "1e0", 2])
    await assert.rejects(runTool("radio_unfavorite", { number }), /station number/);
  for (let i = 0; i < 22; i++) recordPlay(`Episode ${i} https://podcast.invalid/private?code=private`);
  const history = await runTool("radio_history");
  assert.equal(history.split("\n").length, 20);
  assert.match(history.split("\n")[0], /Episode 21/);
  assert.doesNotMatch(history, /private/);
  await runTool("radio_clear_history");
  assert.match(await runTool("radio_history"), /No playback history/);
  assert.equal(await runTool("radio_favorites"), "1. Radio Swiss Jazz (jazz)");
  assert.match(await runTool("radio_unfavorite", { number: 1 }), /Removed/);
  assert.match(await runTool("radio_favorites"), /No favorite/);
  loadState();
  assert.equal(now.revision, revision);
});

test("podcast: persist each position, ignore stale runs, reset completed episodes", async () => {
  const { beginPodcast, checkpoint, lastPodcast, savedPosition } = await import("./library.js");
  const episode = { key: "one", title: "Test", feed: "https://feed.invalid/rss", guid: "ep1", name: "Lab" };
  beginPodcast(episode, "first", 0);
  await withIpc(async (ipc) => {
    await checkpoint({ ipc, podcastRun: "first" });
    assert.equal(savedPosition("one"), 123);
    beginPodcast({ ...episode, key: "two" }, "second", 0);
    assert.equal(lastPodcast().key, "two");
    assert.equal(savedPosition("two"), 0);
    beginPodcast(episode, "newer", 199);
    await checkpoint({ ipc, podcastRun: "first" });
    assert.equal(savedPosition("one"), 199);
  }, { "time-pos": 123.7, duration: 200 });
  await withIpc(async (ipc) => {
    await checkpoint({ ipc, podcastRun: "newer" }, true);
    assert.equal(savedPosition("one"), 0);
  }, { "time-pos": 198, duration: 200 });
});

test("podcast: resume after stop refuses an unrelated episode when the saved GUID disappears", async (t) => {
  const { beginPodcast } = await import("./library.js");
  const { runTool } = await import("./tools.js");
  await withState(() => { now.source = null; now.state = "stopped"; });
  beginPodcast({ key: "missing", title: "Daily", feed: "https://feed.invalid/rss", guid: "gone", name: "Lab" }, null, 120);
  t.mock.method(globalThis, "fetch", async () => new Response(
    '<item><title>Daily</title><guid>new</guid><enclosure url="https://feed.invalid/new.mp3"/></item>'));
  await assert.rejects(runTool("podcast_resume"), /no longer in the loaded feed/);
  loadState();
  assert.equal(now.state, "stopped");
});
