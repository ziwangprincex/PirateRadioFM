#!/usr/bin/env node
import { createRequire as __cr } from 'node:module'; const require = __cr(import.meta.url);

// src/session.ts
import { homedir } from "node:os";
import { join as join2 } from "node:path";
import { createHash, randomUUID as randomUUID2 } from "node:crypto";
import { mkdirSync as mkdirSync2, readFileSync as readFileSync3, writeFileSync as writeFileSync2, renameSync as renameSync2, unlinkSync as unlinkSync2 } from "node:fs";

// src/proc.ts
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

// src/lifecycle-mode.ts
var lifecycleTestMode = false;

// src/proc.ts
var isWin = process.platform === "win32";
var isMac = process.platform === "darwin";
function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === "EPERM";
  }
}
var selfToken;
function procStartToken(pid) {
  if (lifecycleTestMode) return null;
  if (pid === process.pid) {
    if (selfToken === void 0) selfToken = readStartToken(pid);
    return selfToken;
  }
  return readStartToken(pid);
}
function readStartToken(pid) {
  if (!pidAlive(pid)) return null;
  try {
    if (process.platform === "linux") {
      const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
      const rest = stat.slice(stat.lastIndexOf(")") + 1).trim().split(/\s+/);
      const starttime = rest[19];
      return starttime ? `l:${starttime}` : null;
    }
    if (isMac) {
      const out = execFileSync("ps", ["-o", "lstart=", "-p", String(pid)], {
        encoding: "utf8",
        timeout: 4e3,
        windowsHide: true,
        env: { ...process.env, LC_ALL: "C" }
      }).trim();
      return out ? `d:${out}` : null;
    }
    if (isWin) {
      const out = execFileSync(
        "powershell",
        [
          "-NoProfile",
          "-Command",
          `(Get-CimInstance Win32_Process -Filter "ProcessId=${pid}" -ErrorAction SilentlyContinue).CreationDate`
        ],
        { encoding: "utf8", timeout: 15e3, windowsHide: true }
      ).trim();
      return out ? `w:${out}` : null;
    }
  } catch {
  }
  return null;
}
function sameProcess(pid, token) {
  if (!pidAlive(pid)) return false;
  if (!token) return true;
  const cur = procStartToken(pid);
  return cur === null ? true : cur === token;
}
function killSameProcess(pid, token) {
  if (sameProcess(pid, token)) killPid(pid);
}
var KILL_GRACE_MS = 250;
var KILL_POLL_MS = 5;
function terminate(pid) {
  if (!pid || !Number.isInteger(pid) || pid <= 0) return false;
  try {
    if (isWin) {
      execFileSync("taskkill", ["/F", "/PID", String(pid), "/T"], {
        stdio: "ignore",
        timeout: 8e3,
        windowsHide: true
      });
      return false;
    }
    process.kill(pid, "SIGTERM");
    return true;
  } catch {
    return false;
  }
}
function forceKill(pid) {
  if (pidAlive(pid)) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
    }
  }
}
function killPid(pid) {
  if (!terminate(pid)) return;
  const deadline = Date.now() + KILL_GRACE_MS;
  while (Date.now() < deadline && pidAlive(pid)) {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, KILL_POLL_MS);
  }
  forceKill(pid);
}
async function killPidAsync(pid) {
  if (!terminate(pid)) return;
  const deadline = Date.now() + KILL_GRACE_MS;
  while (Date.now() < deadline && pidAlive(pid)) {
    await new Promise((resolve) => setTimeout(resolve, KILL_POLL_MS));
  }
  forceKill(pid);
}
async function killSameProcessAsync(pid, token) {
  if (sameProcess(pid, token)) await killPidAsync(pid);
}
function findOrphanPlayers(marker) {
  if (!/^pirate-radio-[a-f0-9]{24}$/.test(marker)) return [];
  const matches = (cmd) => cmd.split(/[\s\"]+/).some((arg) => arg === `--title=${marker}` || arg === marker);
  try {
    if (isWin) {
      const out = execFileSync(
        "powershell",
        [
          "-NoProfile",
          "-Command",
          `Get-CimInstance Win32_Process -Filter "Name='mpv.exe' OR Name='ffplay.exe'" -ErrorAction SilentlyContinue | ForEach-Object { "$($_.ProcessId)\`t$($_.CommandLine)" }`
        ],
        { encoding: "utf8", timeout: 8e3, windowsHide: true }
      );
      return parsePidLines(out, "	", matches);
    }
    const comm = isMac ? "ucomm=" : "comm=";
    const players = [];
    for (const line of ps(["-eo", `pid=,${comm}`]).split("\n")) {
      const row = line.trim().match(/^(\d+)\s+(?:mpv|ffplay)$/);
      if (row) players.push(Number(row[1]));
    }
    if (players.length === 0) return [];
    return parseUnixPs(ps(["-o", `pid=,${comm},args=`, "-p", players.join(",")]), matches);
  } catch {
    return [];
  }
}
function ps(args) {
  try {
    return execFileSync("ps", args, { encoding: "utf8", timeout: 8e3 });
  } catch (e) {
    const stdout = e.stdout;
    if (typeof stdout === "string" && e.status === 1) return stdout;
    throw e;
  }
}
function parsePidLines(out, sep, matches) {
  const pids = [];
  for (const line of out.split(/\r?\n/)) {
    const i = line.indexOf(sep);
    if (i === -1) continue;
    const pid = Number(line.slice(0, i).trim());
    const cmd = line.slice(i + 1);
    if (Number.isInteger(pid) && pid > 0 && matches(cmd)) pids.push(pid);
  }
  return pids;
}
function parseUnixPs(out, matches) {
  const pids = [];
  for (const line of out.split("\n")) {
    const row = line.trim().match(/^(\d+)\s+(mpv|ffplay)\s+([\s\S]+)$/);
    if (!row) continue;
    const pid = Number(row[1]);
    if (Number.isInteger(pid) && pid > 0 && matches(row[3])) pids.push(pid);
  }
  return pids;
}
function isPiProcess(name, args) {
  if (name === "pi" || name === "pi.exe") return true;
  if (args.includes("pi-coding-agent")) return true;
  const argv1 = args.split(" ")[1] ?? "";
  const base = argv1.slice(argv1.lastIndexOf("/") + 1);
  return base === "pi" || base === "pi.js";
}
function ancestors() {
  if (isWin) return walk(enumerateWindowsProcesses());
  const parents = /* @__PURE__ */ new Map();
  for (const line of ps(["-eo", "pid=,ppid="]).split("\n")) {
    const m = line.trim().match(/^(\d+)\s+(\d+)$/);
    if (m) parents.set(Number(m[1]), { pid: Number(m[1]), ppid: Number(m[2]), name: "", args: "" });
  }
  const chain = walk(parents);
  if (chain.length === 0) return [];
  const procs = /* @__PURE__ */ new Map();
  for (const line of ps(["-o", "pid=,ppid=,args=", "-p", chain.map((p) => p.pid).join(",")]).split("\n")) {
    const m = line.trim().match(/^(\d+)\s+(\d+)\s+([\s\S]*)$/);
    if (!m) continue;
    const pid = Number(m[1]);
    const args = m[3];
    const argv0 = args.split(" ")[0] ?? "";
    procs.set(pid, { pid, ppid: Number(m[2]) || 0, name: argv0.slice(argv0.lastIndexOf("/") + 1), args });
  }
  return walk(procs);
}
function walk(procs) {
  const chain = [];
  const seen = /* @__PURE__ */ new Set();
  let pid = process.ppid;
  for (let depth = 0; depth < 32 && pid > 1 && !seen.has(pid); depth++) {
    seen.add(pid);
    const p = procs.get(pid);
    if (!p) break;
    chain.push(p);
    pid = p.ppid;
  }
  return chain;
}
function enumerateWindowsProcesses() {
  const map = /* @__PURE__ */ new Map();
  const out = execFileSync(
    "powershell",
    [
      "-NoProfile",
      "-Command",
      "Get-CimInstance Win32_Process -ErrorAction SilentlyContinue | Select-Object ProcessId,ParentProcessId,Name,CommandLine | ConvertTo-Json -Compress"
    ],
    { encoding: "utf8", timeout: 8e3, windowsHide: true }
  );
  const rows = JSON.parse(out.trim() || "[]");
  for (const r of Array.isArray(rows) ? rows : [rows]) {
    if (!r.ProcessId) continue;
    map.set(r.ProcessId, {
      pid: r.ProcessId,
      ppid: r.ParentProcessId ?? 0,
      name: r.Name ?? "",
      args: r.CommandLine ?? ""
    });
  }
  return map;
}
function findPiProcess() {
  try {
    for (const p of ancestors()) {
      if (isPiProcess(p.name, p.args)) return { pid: p.pid, token: procStartToken(p.pid) };
    }
  } catch {
  }
  return null;
}

// src/lock.ts
import { mkdirSync, readFileSync as readFileSync2, writeFileSync, renameSync, rmSync, rmdirSync, statSync, existsSync, readdirSync, unlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import { randomUUID } from "node:crypto";
var LOCK_STALE_MS = 15e3;
var LOCK_WAIT_MS = 3e4;
function sleep(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}
function reclaimDeadOwner(lockPath2) {
  try {
    const files = readdirSync(lockPath2);
    if (files.length === 0) {
      if (Date.now() - statSync(lockPath2).mtimeMs > LOCK_STALE_MS) rmdirSync(lockPath2);
      return;
    }
    if (files.length !== 1) return;
    const name = files[0];
    if (name !== "holder" && !/^holder-[0-9a-f-]{36}$/.test(name)) return;
    const holder = join(lockPath2, name);
    const [pidText, token] = readFileSync2(holder, "utf8").trim().split("\n");
    const pid = Number(pidText);
    if (!Number.isInteger(pid) || pid <= 0) {
      if (Date.now() - statSync(holder).mtimeMs <= LOCK_STALE_MS) return;
    } else if (sameProcess(pid, token || null)) {
      return;
    }
    unlinkSync(holder);
    rmdirSync(lockPath2);
  } catch {
  }
}
function release(lockPath2, owner) {
  try {
    unlinkSync(join(lockPath2, owner));
  } catch {
  }
  try {
    rmdirSync(lockPath2);
  } catch {
  }
}
function* acquireSteps(lockPath2) {
  mkdirSync(dirname(lockPath2), { recursive: true });
  const id2 = randomUUID();
  const owner = `holder-${id2}`;
  const staged = `${lockPath2}.claim.${process.pid}.${id2}`;
  const deadline = Date.now() + LOCK_WAIT_MS;
  mkdirSync(staged);
  try {
    writeFileSync(join(staged, owner), `${process.pid}
${procStartToken(process.pid) ?? ""}`);
    for (; ; ) {
      try {
        renameSync(staged, lockPath2);
        return owner;
      } catch (e) {
        const code = e.code;
        const occupied = code === "EEXIST" || code === "ENOTEMPTY";
        const windowsOccupied = process.platform === "win32" && (code === "EPERM" || code === "EACCES");
        if (!occupied && !windowsOccupied) throw e;
        if (Date.now() >= deadline) {
          throw new Error(`Timed out waiting for lock: ${lockPath2}`, { cause: e });
        }
      }
      reclaimDeadOwner(lockPath2);
      yield;
    }
  } finally {
    rmSync(staged, { recursive: true, force: true });
  }
}
function withCrossProcessLock(lockPath2, fn) {
  const steps = acquireSteps(lockPath2);
  let step = steps.next();
  while (!step.done) {
    sleep(50);
    step = steps.next();
  }
  const owner = step.value;
  try {
    const result = fn();
    if (result && typeof result.then === "function") {
      return (async () => {
        try {
          return await result;
        } finally {
          release(lockPath2, owner);
        }
      })();
    }
    release(lockPath2, owner);
    return result;
  } catch (e) {
    release(lockPath2, owner);
    throw e;
  }
}
async function acquireAsyncCrossProcessLock(path, signal) {
  const steps = acquireSteps(path);
  try {
    for (; ; ) {
      signal?.throwIfAborted();
      const step = steps.next();
      if (step.done) {
        const owner = step.value;
        return () => release(path, owner);
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  } finally {
    steps.return("");
  }
}
async function withAsyncCrossProcessLock(path, fn, signal) {
  const release2 = await acquireAsyncCrossProcessLock(path, signal);
  try {
    signal?.throwIfAborted();
    return await fn();
  } finally {
    release2();
  }
}

// src/session.ts
var root = join2(homedir(), ".pirate-radio");
var directory;
var scopeKey = "";
var boundSession;
var pi;
function hostProcess() {
  if (pi === void 0) pi = findPiProcess();
  return pi;
}
function dataDir() {
  if (directory) return directory;
  const explicit = process.env.PIRATE_RADIO_SESSION?.trim();
  const inheritedDefault = !explicit && process.env.PIRATE_RADIO_DEFAULT_SCOPE === "1";
  const host = explicit || inheritedDefault ? null : hostProcess();
  const key = explicit || (host ? `pi:${host.pid}:${host.token ?? ""}` : "");
  scopeKey = key;
  directory = key ? join2(root, "sessions", createHash("sha256").update(key).digest("hex").slice(0, 24)) : root;
  return directory;
}
function readAnchor() {
  try {
    const a = JSON.parse(readFileSync3(join2(dataDir(), "anchor.json"), "utf8"));
    if (Number.isInteger(a?.pid) && a.pid > 0 && (a.token == null || typeof a.token === "string")) {
      return { pid: a.pid, token: a.token ?? null, sessionId: typeof a.sessionId === "string" ? a.sessionId : void 0 };
    }
  } catch {
  }
  return null;
}
function anchorAlive(anchor2) {
  return !!anchor2 && sameProcess(anchor2.pid, anchor2.token);
}
function sessionId() {
  return boundSession ??= readAnchor()?.sessionId ?? "legacy";
}
function clearAnchor(expected) {
  const cur = readAnchor();
  if (expected && (!cur || cur.pid !== expected.pid || cur.token !== expected.token || cur.sessionId !== expected.sessionId)) return;
  try {
    unlinkSync2(join2(dataDir(), "anchor.json"));
  } catch {
  }
}
function withSessionLock(fn) {
  return withCrossProcessLock(join2(dataDir(), "session.lock"), fn);
}
function playerMarker(id2 = sessionId()) {
  return `pirate-radio-${createHash("sha256").update(`${dataDir()}:${id2}`).digest("hex").slice(0, 24)}`;
}
function sessionEnvironment() {
  dataDir();
  const env = { ...process.env, PIRATE_RADIO_SESSION: scopeKey };
  if (scopeKey) delete env.PIRATE_RADIO_DEFAULT_SCOPE;
  else env.PIRATE_RADIO_DEFAULT_SCOPE = "1";
  return env;
}
function bindSession(id2) {
  boundSession = id2;
}

// src/registry.ts
import {
  readFileSync as readFileSync4,
  writeFileSync as writeFileSync3,
  renameSync as renameSync3,
  mkdirSync as mkdirSync3,
  existsSync as existsSync2
} from "node:fs";
import { join as join3 } from "node:path";
var dir = dataDir();
var regPath = join3(dir, "players.json");
var lockPath = join3(dir, "players.lock");
function readRaw() {
  if (!existsSync2(regPath)) return { players: [], watchdogs: [] };
  try {
    const r = JSON.parse(readFileSync4(regPath, "utf8"));
    return { players: r.players ?? [], watchdogs: r.watchdogs ?? [] };
  } catch {
    return { players: [], watchdogs: [] };
  }
}
function writeRaw(r) {
  mkdirSync3(dir, { recursive: true });
  const tmp = `${regPath}.${process.pid}.tmp`;
  writeFileSync3(tmp, JSON.stringify(r, null, 2));
  renameSync3(tmp, regPath);
}
function withLock(fn) {
  return withCrossProcessLock(lockPath, () => {
    const reg = readRaw();
    const before = JSON.stringify(reg);
    const result = fn(reg);
    if (JSON.stringify(reg) !== before) writeRaw(reg);
    return result;
  });
}
function addPlayer(pid, host, metadata = {}) {
  const token = procStartToken(pid);
  withLock((r) => {
    r.players = prune(r.players);
    r.players.push({ ...metadata, pid, token, host, sessionId: sessionId() });
  });
}
function addWatchdog(pid) {
  const token = procStartToken(pid);
  withLock((r) => {
    r.watchdogs = prune(r.watchdogs);
    r.watchdogs.push({ pid, token, sessionId: sessionId() });
  });
}
function livePlayers(id2 = sessionId()) {
  return withLock((r) => {
    r.players = prune(r.players);
    return r.players.filter((e) => owned(e, id2));
  });
}
function removePlayer(pid) {
  withLock((r) => {
    r.players = r.players.filter((e) => e.pid !== pid);
  });
}
function removeWatchdog(pid) {
  withLock((r) => {
    r.watchdogs = r.watchdogs.filter((e) => e.pid !== pid);
  });
}
function owned(entry, id2 = sessionId()) {
  return (entry.sessionId ?? "legacy") === id2;
}
function drainAll(id2 = sessionId()) {
  return withLock((r) => {
    const players = prune(r.players.filter((e) => owned(e, id2)));
    const watchdogs = prune(r.watchdogs.filter((e) => owned(e, id2)));
    r.players = r.players.filter((e) => !owned(e, id2));
    r.watchdogs = r.watchdogs.filter((e) => !owned(e, id2));
    return { players, watchdogs };
  });
}
function prune(list) {
  return list.filter((e) => sameProcess(e.pid, e.token));
}

// src/watchdog-loop.ts
function startWatchdogLoop(pollMs, finish2, exit) {
  const timer = setInterval(() => {
    try {
      if (!finish2()) return;
      clearInterval(timer);
      exit();
    } catch {
    }
  }, pollMs);
  return timer;
}

// src/library.ts
import { readFileSync as readFileSync5, renameSync as renameSync4, writeFileSync as writeFileSync4 } from "node:fs";
import { join as join4 } from "node:path";
import { randomUUID as randomUUID3 } from "node:crypto";

// src/ipc.ts
import { createConnection } from "node:net";
import { randomInt } from "node:crypto";

// src/http.ts
import { AsyncLocalStorage } from "node:async_hooks";
import { setTimeout as delay } from "node:timers/promises";
var context = new AsyncLocalStorage();
function operationSignal() {
  return context.getStore();
}
function checkCancelled() {
  operationSignal()?.throwIfAborted();
}
async function withBudget(fn, signal, ms = 45e3) {
  const ac = new AbortController();
  const timeout = setTimeout(() => ac.abort(new Error("Operation timed out")), ms);
  const abort = () => ac.abort(signal?.reason ?? new Error("Operation cancelled"));
  signal?.addEventListener("abort", abort, { once: true });
  if (signal?.aborted) abort();
  try {
    return await context.run(ac.signal, fn);
  } finally {
    clearTimeout(timeout);
    signal?.removeEventListener("abort", abort);
  }
}
async function wait(ms) {
  checkCancelled();
  await delay(ms, void 0, { signal: operationSignal() });
}
function networkError(e) {
  const cause = e?.cause;
  const detail = cause?.message || cause?.code;
  return e instanceof TypeError && detail ? new Error(`Network error: ${detail}`, { cause: e }) : e;
}
async function request(url, init = {}, options = {}) {
  const deadline = Date.now() + (options.budgetMs ?? 15e3);
  const method = (init.method ?? "GET").toUpperCase();
  const retries = ["GET", "HEAD"].includes(method) ? options.retries ?? 1 : 0;
  const parent = init.signal ?? operationSignal();
  for (let attempt = 0; ; attempt++) {
    parent?.throwIfAborted();
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new Error("HTTP retry budget exhausted");
    const ac = new AbortController();
    const abort = () => ac.abort(parent?.reason ?? new Error("Request cancelled"));
    parent?.addEventListener("abort", abort, { once: true });
    const timer = setTimeout(() => ac.abort(new Error("HTTP request timed out")), Math.min(options.timeoutMs ?? 8e3, remaining));
    let retryDelay = 200 * (attempt + 1);
    try {
      const response = await fetch(url, { ...init, signal: ac.signal });
      if (attempt < retries && [429, 502, 503, 504].includes(response.status)) {
        const retryAfter = response.headers.get("retry-after");
        if (retryAfter) {
          const seconds = Number(retryAfter);
          retryDelay = Number.isFinite(seconds) ? seconds * 1e3 : Math.max(0, Date.parse(retryAfter) - Date.now());
        }
        await response.body?.cancel();
      } else {
        if (options.probe || method === "HEAD" || [204, 205, 304].includes(response.status)) {
          await response.body?.cancel();
          return new Response(null, { status: response.status, statusText: response.statusText, headers: response.headers });
        }
        const reader = response.body?.getReader();
        const chunks = [];
        let size = 0;
        if (reader) {
          try {
            for (; ; ) {
              const part = await reader.read();
              if (part.done) break;
              const limit = options.maxBytes ?? 4 * 1024 * 1024;
              if (size + part.value.length > limit) {
                if (!options.truncate) throw new Error("HTTP response exceeds size limit");
                chunks.push(part.value.subarray(0, limit - size));
                await reader.cancel().catch(() => {
                });
                break;
              }
              size += part.value.length;
              chunks.push(part.value);
            }
          } catch (e) {
            await reader.cancel().catch(() => {
            });
            throw e;
          } finally {
            reader.releaseLock();
          }
        }
        return new Response(Buffer.concat(chunks), { status: response.status, statusText: response.statusText, headers: response.headers });
      }
    } catch (e) {
      parent?.throwIfAborted();
      if (attempt >= retries) throw networkError(e);
    } finally {
      clearTimeout(timer);
      parent?.removeEventListener("abort", abort);
    }
    if (!Number.isFinite(retryDelay) || retryDelay >= deadline - Date.now()) throw new Error("HTTP retry budget exhausted");
    await delay(Math.max(0, retryDelay), void 0, { signal: parent ?? void 0 });
  }
}

// src/ipc.ts
async function mpvCommand(path, command, timeoutMs = 1500, signal = operationSignal()) {
  signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    const id2 = randomInt(1, 2147483647);
    const socket = createConnection(path);
    let buffer = "", settled = false;
    const finish2 = (error, data) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
      socket.destroy();
      if (error) reject(error);
      else resolve(data);
    };
    const abort = () => finish2(new Error("Player control cancelled"));
    const timer = setTimeout(() => finish2(new Error("mpv IPC timed out")), timeoutMs);
    signal?.addEventListener("abort", abort, { once: true });
    socket.setEncoding("utf8");
    socket.on("connect", () => socket.write(JSON.stringify({ command, request_id: id2 }) + "\n"));
    socket.on("error", (e) => finish2(e));
    socket.on("close", () => finish2(new Error("mpv IPC disconnected before acknowledgement")));
    socket.on("data", (chunk) => {
      buffer += chunk;
      if (buffer.length > 1024 * 1024) {
        finish2(new Error("mpv IPC response too large"));
        return;
      }
      let end;
      while ((end = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, end);
        buffer = buffer.slice(end + 1);
        try {
          const message = JSON.parse(line);
          if (message.request_id !== id2) continue;
          finish2(message.error === "success" ? void 0 : new Error(`mpv: ${message.error ?? "invalid response"}`), message.data);
        } catch {
          finish2(new Error("Malformed mpv IPC response"));
        }
      }
    });
  });
}

// src/library.ts
function load(path) {
  let data;
  try {
    data = JSON.parse(readFileSync5(path, "utf8"));
  } catch (e) {
    if (e.code === "ENOENT") return { favorites: [], history: [], podcasts: [] };
    throw new Error("Could not read library.json. Check the file before editing your library.");
  }
  if (!Array.isArray(data?.favorites) || !Array.isArray(data.history) || !Array.isArray(data.podcasts))
    throw new Error("Invalid library.json. Check the file before editing your library.");
  return data;
}
function library(fn) {
  const dir2 = dataDir();
  return withCrossProcessLock(join4(dir2, "library.lock"), () => {
    const file = join4(dir2, "library.json");
    const data = load(file);
    const before = JSON.stringify(data);
    const result = fn(data);
    const after = JSON.stringify(data);
    if (before !== after) {
      const tmp = file + "." + randomUUID3() + ".tmp";
      writeFileSync4(tmp, after, { mode: 384 });
      renameSync4(tmp, file);
    }
    return result;
  });
}
function recordPlay(label) {
  try {
    library(({ history }) => {
      history.unshift({ at: (/* @__PURE__ */ new Date()).toISOString(), label: label.replace(/https?:\/\/\S+/gi, "(URL)").replace(/\s+/g, " ").slice(0, 500) });
      history.splice(20);
    });
  } catch {
    process.stderr.write("radiohead: could not save playback history\n");
  }
}
function savedPosition(key) {
  try {
    const seconds = library(({ podcasts }) => podcasts.find((p) => p.key === key)?.seconds);
    return typeof seconds === "number" && Number.isFinite(seconds) && seconds > 0 ? seconds : 0;
  } catch {
    return 0;
  }
}
function beginPodcast(episode, run, seconds) {
  try {
    library((data) => {
      const others = data.podcasts.filter((p) => p.key !== episode.key);
      data.podcasts = [{ ...episode, run, seconds }, ...others.slice(0, 49)];
    });
  } catch {
    process.stderr.write("radiohead: could not save podcast bookmark\n");
  }
}
async function readProgress(ipc) {
  const read = (key) => mpvCommand(ipc, ["get_property", key], 500).catch(() => null);
  const [position, duration] = await Promise.all([read("time-pos"), read("duration")]);
  if (typeof position !== "number" || !Number.isFinite(position) || position < 0) return null;
  return { position, duration: typeof duration === "number" && Number.isFinite(duration) && duration > 0 ? duration : void 0 };
}
async function checkpoint(player, final = false) {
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
  } catch {
  }
}

// src/state.ts
import { readFileSync as readFileSync6, writeFileSync as writeFileSync5, renameSync as renameSync5, mkdirSync as mkdirSync4, existsSync as existsSync3 } from "node:fs";
import { join as join5 } from "node:path";
import { AsyncLocalStorage as AsyncLocalStorage2 } from "node:async_hooks";
var stateDir = dataDir();
var stateFilePath = join5(stateDir, "state.json");
var stateLockPath = join5(stateDir, "state.lock");
var defaults = {
  revision: 0,
  state: "stopped",
  source: null,
  genre: null,
  stationName: null,
  stationIndex: 0,
  title: null,
  volume: 80,
  spotifyVerifier: null,
  podcastFeed: null,
  podcastName: null,
  episodeIndex: 0,
  episodeGuid: null
};
var transactions = new AsyncLocalStorage2();
var fallback = { ...defaults };
var now = new Proxy(fallback, {
  get: (target, key) => Reflect.get(transactions.getStore()?.draft ?? target, key),
  set: (target, key, value) => Reflect.set(transactions.getStore()?.draft ?? target, key, value),
  ownKeys: () => Reflect.ownKeys(defaults),
  getOwnPropertyDescriptor: () => ({ enumerable: true, configurable: true })
});
function snapshot() {
  return transactions.run(void 0, () => {
    loadStateUnlocked();
    return { ...fallback };
  });
}
function ensureCurrent(tx, current) {
  const anchor2 = readAnchor();
  if (!tx.release && tx.revision !== void 0 && current.revision !== tx.revision || tx.session !== "legacy" && anchor2?.sessionId !== tx.session || anchor2?.sessionId && anchor2.sessionId !== tx.session) {
    throw new Error("Playback request superseded by a newer command or session");
  }
}
async function withState(fn, mutation = false) {
  checkCancelled();
  const base = withCrossProcessLock(stateLockPath, () => {
    const state = snapshot();
    if (mutation) {
      state.revision++;
      writeSnapshot(state);
    }
    return state;
  });
  const tx = { base, draft: { ...base }, revision: mutation ? base.revision : void 0, session: sessionId() };
  return transactions.run(tx, async () => {
    try {
      const out = await fn();
      if (!tx.release) checkCancelled();
      withCrossProcessLock(stateLockPath, () => {
        const latest = snapshot();
        ensureCurrent(tx, latest);
        let changed = false;
        for (const key of Object.keys(defaults)) {
          if (key === "revision" || tx.draft[key] === tx.base[key]) continue;
          if (latest[key] !== tx.base[key]) throw new Error(`Concurrent state update: ${key}`);
          latest[key] = tx.draft[key];
          changed = true;
        }
        if (changed) writeSnapshot(latest);
      });
      return out;
    } finally {
      tx.release?.();
    }
  });
}
async function playbackEffect(fn) {
  checkCancelled();
  const tx = transactions.getStore();
  if (tx?.release) return await fn();
  const releaseSession = await acquireAsyncCrossProcessLock(join5(stateDir, "session.lock"), operationSignal());
  let releasePlayback;
  const release2 = () => {
    releasePlayback?.();
    releaseSession();
  };
  try {
    releasePlayback = await acquireAsyncCrossProcessLock(join5(stateDir, "playback.lock"), operationSignal());
  } catch (e) {
    releaseSession();
    throw e;
  }
  let handedOff = false;
  try {
    checkCancelled();
    if (tx) withCrossProcessLock(stateLockPath, () => {
      const current = snapshot();
      ensureCurrent(tx, current);
      const draft = { ...current };
      for (const key of Object.keys(defaults)) {
        if (key !== "revision" && tx.draft[key] !== tx.base[key])
          draft[key] = tx.draft[key];
      }
      tx.base = current;
      tx.draft = draft;
      tx.release = release2;
      handedOff = true;
    });
    return await fn();
  } finally {
    if (!handedOff) release2();
  }
}
function releaseForMediaResolution() {
  const tx = transactions.getStore();
  if (!tx?.release) return;
  tx.release();
  tx.release = void 0;
}
var fieldType = {
  revision: "number",
  state: "string",
  source: "string",
  genre: "string",
  stationName: "string",
  stationIndex: "number",
  title: "string",
  volume: "number",
  spotifyVerifier: "string",
  podcastFeed: "string",
  podcastName: "string",
  episodeIndex: "number",
  episodeGuid: "string"
};
function loadStateUnlocked() {
  if (!existsSync3(stateFilePath)) {
    Object.assign(now, defaults);
    return;
  }
  let raw = {};
  try {
    raw = JSON.parse(readFileSync6(stateFilePath, "utf8"));
  } catch {
    process.stderr.write("radiohead: state.json unreadable, resetting to defaults\n");
    Object.assign(now, defaults);
    return;
  }
  const target = now;
  for (const key of Object.keys(defaults)) {
    const got = raw?.[key];
    if (got === null && defaults[key] === null || typeof got === fieldType[key]) target[key] = got;
    else target[key] = defaults[key];
  }
  if (!Number.isSafeInteger(now.revision) || now.revision < 0) now.revision = 0;
  if (!Number.isSafeInteger(now.episodeIndex) || now.episodeIndex < 0) now.episodeIndex = 0;
  if (!Number.isSafeInteger(now.stationIndex)) now.stationIndex = 0;
  if (!Number.isFinite(now.volume)) now.volume = defaults.volume;
  now.volume = Math.max(0, Math.min(100, Math.round(now.volume)));
}
function writeSnapshot(value) {
  mkdirSync4(stateDir, { recursive: true });
  const tmp = `${stateFilePath}.${process.pid}.tmp`;
  writeFileSync5(tmp, JSON.stringify(value, null, 2));
  renameSync5(tmp, stateFilePath);
}

// src/player.ts
import { spawn, execFileSync as execFileSync2 } from "node:child_process";
import { fileURLToPath } from "node:url";
import { basename, dirname as dirname2, join as join6 } from "node:path";
import { mkdtempSync, rmSync as rmSync2, rmdirSync as rmdirSync2 } from "node:fs";
import { tmpdir } from "node:os";
import { randomUUID as randomUUID4 } from "node:crypto";
var detected;
function detect() {
  if (detected !== void 0) return detected;
  for (const p of ["mpv", "ffplay"]) {
    try {
      if (process.platform === "win32") {
        execFileSync2("where", [p], { stdio: "ignore", windowsHide: true });
      } else {
        execFileSync2("sh", ["-c", `command -v ${p}`], { stdio: "ignore" });
      }
      detected = p;
      return p;
    } catch {
    }
  }
  detected = null;
  return null;
}
function playerAvailable() {
  return detect();
}
function installHint() {
  return "No audio player found. Install mpv (recommended) or ffmpeg:\n  macOS:   brew install mpv\n  Windows: winget install mpv   (or scoop install mpv)\n  Linux:   sudo apt install mpv  (or your package manager)";
}
async function stop(id2 = sessionId()) {
  const { players, watchdogs } = drainAll(id2);
  await Promise.all([
    ...players.map(async (p) => {
      if (p.podcastRun) await checkpoint(p, true);
      await killSameProcessAsync(p.pid, p.token);
      removeIpc(p.ipc);
    }),
    ...watchdogs.filter((w) => w.pid !== process.pid).map((w) => killSameProcessAsync(w.pid, w.token))
  ]);
  await Promise.all(findOrphanPlayers(playerMarker(id2)).map((pid) => killPidAsync(pid)));
}
var here = dirname2(fileURLToPath(import.meta.url));
function ipcPath() {
  if (process.platform === "win32") return `\\\\.\\pipe\\pirate-radio-${randomUUID4()}`;
  return join6(mkdtempSync(join6(tmpdir(), "pr-")), "mpv.sock");
}
function removeIpc(ipc) {
  if (!ipc || process.platform === "win32") return;
  try {
    rmSync2(ipc, { force: true });
  } catch {
  }
  if (basename(dirname2(ipc)).startsWith("pr-")) {
    try {
      rmdirSync2(dirname2(ipc));
    } catch {
    }
  }
}
async function play(url, volume, options = {}) {
  checkCancelled();
  const player = detect();
  if (!player) throw new Error(installHint());
  await stop();
  checkCancelled();
  const podcastRun = player === "mpv" && options.episode ? randomUUID4() : void 0;
  const start = options.episode ? savedPosition(options.episode.key) : 0;
  const marker = playerMarker();
  const ipc = player === "mpv" ? ipcPath() : void 0;
  const args = player === "mpv" ? [
    "--no-config",
    "--no-video",
    "--really-quiet",
    `--title=${marker}`,
    `--input-ipc-server=${ipc}`,
    `--volume=${volume}`,
    ...start ? [`--start=${start}`] : [],
    "--",
    url
  ] : [
    "-nodisp",
    "-autoexit",
    "-loglevel",
    "quiet",
    "-window_title",
    marker,
    "-volume",
    String(volume),
    ...start ? ["-ss", String(start)] : [],
    "-i",
    url
  ];
  const child = spawn(player, args, { stdio: "ignore", detached: true, windowsHide: true });
  const pid = child.pid;
  let error;
  child.on("error", (e) => {
    error = e;
  });
  try {
    await new Promise((resolve, reject) => {
      child.once("spawn", resolve);
      child.once("error", reject);
    });
    if (!pid) throw new Error("Audio player did not start");
    let host;
    try {
      host = new URL(url).host;
    } catch {
    }
    addPlayer(pid, host, { ipc, player, url, podcastRun });
    child.on("exit", () => {
      try {
        removePlayer(pid);
      } catch {
      }
    });
    if (ipc) {
      const deadline = Date.now() + 4e3;
      for (; ; ) {
        checkCancelled();
        if (error || child.exitCode !== null) throw error ?? new Error("mpv exited during startup");
        try {
          await mpvCommand(ipc, ["get_property", "pid"], 500);
          break;
        } catch (e) {
          if (Date.now() >= deadline) throw e;
          await wait(10);
        }
      }
    }
    spawnWatchdog(pid, options, !!podcastRun);
    if (options.episode) beginPodcast(options.episode, podcastRun ?? null, start);
    child.unref();
    return start;
  } catch (e) {
    if (pid) {
      await killPidAsync(pid);
      removePlayer(pid);
    }
    removeIpc(ipc);
    throw e;
  }
}
var ICY_MAX_METAINT = 256 * 1024;
function spawnWatchdog(playerPid2, options, trackProgress) {
  const anchor2 = readAnchor();
  const alternatives2 = options.alternatives ?? 0;
  if (anchor2 && anchorAlive(anchor2)) {
    spawnWatchdogProc("file", anchor2.pid, anchor2.token, playerPid2, alternatives2);
    return;
  }
  const host = options.host ?? hostProcess();
  if (host) spawnWatchdogProc("pid", host.pid, host.token, playerPid2, alternatives2);
  else if (trackProgress || alternatives2) spawnWatchdogProc("standalone", playerPid2, null, playerPid2, alternatives2);
}
function spawnWatchdogProc(kind2, anchorPid2, token, playerPid2, alternatives2) {
  const wd = spawn(
    process.execPath,
    [join6(here, "watchdog.js"), String(anchorPid2), token ?? "", String(playerPid2), kind2, sessionId(), procStartToken(playerPid2) ?? "", String(alternatives2)],
    { stdio: "ignore", detached: true, windowsHide: true, env: sessionEnvironment() }
  );
  wd.on("error", () => {
    if (wd.pid) {
      try {
        removeWatchdog(wd.pid);
      } catch {
      }
    }
  });
  if (wd.pid) {
    addWatchdog(wd.pid);
    wd.on("exit", () => {
      try {
        removeWatchdog(wd.pid);
      } catch {
      }
    });
  }
  wd.unref();
}

// src/sources/spotify.ts
import { readFileSync as readFileSync7, writeFileSync as writeFileSync6, mkdirSync as mkdirSync5, existsSync as existsSync4, renameSync as renameSync6 } from "node:fs";
import { homedir as homedir2 } from "node:os";
import { join as join7 } from "node:path";
var API = "https://api.spotify.com/v1";
var AUTH = "https://accounts.spotify.com";
var cfgDir = join7(homedir2(), ".pirate-radio");
var tokenPath = join7(cfgDir, "spotify.json");
function clientId() {
  const id2 = process.env.SPOTIFY_CLIENT_ID;
  if (!id2) throw new Error("Set SPOTIFY_CLIENT_ID (from your Spotify developer app) to use Spotify.");
  return id2;
}
function loadTokens() {
  if (!existsSync4(tokenPath)) return null;
  try {
    return JSON.parse(readFileSync7(tokenPath, "utf8"));
  } catch {
    return null;
  }
}
function saveTokens(t) {
  mkdirSync5(cfgDir, { recursive: true });
  const tmp = `${tokenPath}.${process.pid}.tmp`;
  writeFileSync6(tmp, JSON.stringify(t, null, 2), { mode: 384 });
  renameSync6(tmp, tokenPath);
}
async function accessToken() {
  const cached = loadTokens();
  if (!cached) throw new Error("Not logged in to Spotify. Run spotify_login.");
  if (Date.now() < cached.expires_at - 3e4) return cached.access_token;
  return withAsyncCrossProcessLock(join7(cfgDir, "spotify.lock"), async () => {
    const t = loadTokens();
    if (!t) throw new Error("Not logged in to Spotify. Run spotify_login.");
    if (Date.now() < t.expires_at - 3e4) return t.access_token;
    const body = new URLSearchParams({ grant_type: "refresh_token", refresh_token: t.refresh_token, client_id: clientId() });
    const r = await request(`${AUTH}/api/token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body
    });
    if (!r.ok) throw new Error(`Token refresh failed (${r.status}); run spotify_login again.`);
    const j = await r.json();
    if (!j.access_token) throw new Error("Token refresh returned no access token \u2014 run spotify_login again.");
    const ttl = Number(j.expires_in) || 3600;
    saveTokens({ access_token: j.access_token, refresh_token: j.refresh_token ?? t.refresh_token, expires_at: Date.now() + ttl * 1e3 });
    return j.access_token;
  }, operationSignal());
}
async function api(path, init) {
  const tok = await accessToken();
  const r = await request(`${API}${path}`, {
    ...init,
    headers: { ...init?.headers ?? {}, Authorization: `Bearer ${tok}` }
  });
  if (!r.ok) {
    const body = r.status === 404 ? "" : await r.text().catch(() => "");
    throw statusError(r.status, spotifyErrorMessage(r.status, body, r.statusText));
  }
  return r;
}
function spotifyErrorMessage(status, body, statusText = "") {
  if (status === 404)
    return "No active Spotify device found. Open the Spotify app (Premium required) and play something once, then retry \u2014 or use spotify_devices.";
  let message = "", reason = "";
  try {
    const error = JSON.parse(body).error;
    if (typeof error?.message === "string") message = error.message;
    if (typeof error?.reason === "string") reason = error.reason;
  } catch {
  }
  if (status === 403) {
    return reason === "PREMIUM_REQUIRED" || /premium/i.test(message) || !message && !reason ? "Spotify refused the command. Premium is required for playback control." : `Spotify refused the command: ${message || reason}.`;
  }
  return `Spotify API ${status}: ${(message || body).slice(0, 200) || statusText}`;
}
function statusError(status, message) {
  const e = new Error(message);
  e.status = status;
  return e;
}
async function pause() {
  await api("/me/player/pause", { method: "PUT" });
}

// src/sources/applemusic.ts
import { execFileSync as execFileSync3 } from "node:child_process";
function osa(script) {
  return execFileSync3("osascript", ["-e", script], {
    encoding: "utf8",
    timeout: 15e3,
    windowsHide: true
  }).trim();
}
function pauseIfRunning() {
  if (process.platform !== "darwin") return;
  try {
    osa(ifRunning("pause"));
  } catch {
  }
}
function ifRunning(verb) {
  return `if application "Music" is running then tell application "Music" to ${verb}`;
}

// src/stations.ts
import { readFileSync as readFileSync8 } from "node:fs";
import { fileURLToPath as fileURLToPath2 } from "node:url";
import { dirname as dirname3, join as join8 } from "node:path";
var here2 = dirname3(fileURLToPath2(import.meta.url));
var emptyCatalog = { version: 2, aliases: {}, genres: {} };
var catalog = emptyCatalog;
try {
  const raw = JSON.parse(readFileSync8(join8(here2, "..", "data", "stations.json"), "utf8"));
  catalog = validateCatalog(raw);
} catch (e) {
  process.stderr.write(`radiohead: failed to load stations.json \u2014 ${e.message}
`);
}
function nonEmpty(value) {
  return typeof value === "string" && value.trim().length > 0;
}
function validateCatalog(value) {
  if (!value || typeof value !== "object") throw new Error("catalog must be an object");
  const raw = value;
  if (raw.version !== 2) throw new Error(`unsupported catalog version: ${String(raw.version)}`);
  if (!raw.aliases || typeof raw.aliases !== "object" || Array.isArray(raw.aliases))
    throw new Error("aliases must be an object");
  if (!raw.genres || typeof raw.genres !== "object" || Array.isArray(raw.genres))
    throw new Error("genres must be an object");
  const genres2 = {};
  const seenUrls = /* @__PURE__ */ new Set();
  for (const [id2, candidate] of Object.entries(raw.genres)) {
    if (!/^[a-z0-9-]+$/.test(id2)) throw new Error(`invalid genre id: ${id2}`);
    if (!candidate || typeof candidate !== "object") throw new Error(`${id2}: genre must be an object`);
    const genre = candidate;
    if (!nonEmpty(genre.label)) throw new Error(`${id2}: label is required`);
    if (!nonEmpty(genre.description)) throw new Error(`${id2}: description is required`);
    if (!Array.isArray(genre.stations) || genre.stations.length === 0)
      throw new Error(`${id2}: stations must be a non-empty array`);
    const stations2 = genre.stations.map((candidateStation, index) => {
      if (!candidateStation || typeof candidateStation !== "object")
        throw new Error(`${id2}[${index}]: station must be an object`);
      const station = candidateStation;
      if (!nonEmpty(station.name)) throw new Error(`${id2}[${index}]: name is required`);
      if (!nonEmpty(station.url)) throw new Error(`${id2}[${index}]: url is required`);
      let parsed;
      try {
        parsed = new URL(station.url);
      } catch {
        throw new Error(`${id2}[${index}]: invalid URL`);
      }
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:")
        throw new Error(`${id2}[${index}]: URL must be HTTP(S)`);
      if (seenUrls.has(station.url)) throw new Error(`${id2}[${index}]: duplicate URL ${station.url}`);
      seenUrls.add(station.url);
      return { name: station.name, url: station.url };
    });
    genres2[id2] = { label: genre.label, description: genre.description, stations: stations2 };
  }
  const aliases = {};
  for (const [alias, target] of Object.entries(raw.aliases)) {
    if (!/^[a-z0-9-]+$/.test(alias) || !nonEmpty(target)) throw new Error(`invalid alias: ${alias}`);
    if (genres2[alias]) throw new Error(`alias conflicts with genre: ${alias}`);
    if (!genres2[target]) throw new Error(`alias ${alias} targets unknown genre ${target}`);
    aliases[alias] = target;
  }
  return { version: 2, aliases, genres: genres2 };
}
function all() {
  return Object.fromEntries(Object.entries(catalog.genres).map(([id2, genre]) => [id2, genre.stations]));
}
function genres() {
  return Object.keys(catalog.genres);
}
function acceptedGenres() {
  return [...genres(), ...Object.keys(catalog.aliases)];
}
function resolveGenre(input) {
  const id2 = input.trim().toLowerCase();
  if (Object.hasOwn(catalog.genres, id2)) return id2;
  return Object.hasOwn(catalog.aliases, id2) ? catalog.aliases[id2] : null;
}

// src/sources/radio.ts
var stations = all();
async function selectStation(list, start, direction, count = list.length) {
  const failures = [];
  const limit = Math.min(list.length, count);
  for (let offset = 0; offset < limit; offset++) {
    const index = ((Math.trunc(start) + direction * offset) % list.length + list.length) % list.length;
    const station = list[index];
    try {
      const response = await request(
        station.url,
        { headers: { "User-Agent": "PirateRadioFM" } },
        { probe: true, retries: 0, timeoutMs: 4e3 }
      );
      if (!response.ok || response.status === 204) throw new Error(`HTTP ${response.status}`);
      const type = response.headers.get("content-type") ?? "";
      if (/^(text\/html|application\/(?:json|xml)|image\/)/i.test(type)) throw new Error("not an audio stream");
      return { index, station, remaining: direction * (limit - offset - 1), skipped: offset };
    } catch (e) {
      checkCancelled();
      failures.push(`${station.name} (${e.message})`);
    }
  }
  throw new Error(`No reachable station. ${failures.join(", ")}. Try another genre or /doctor.`);
}
async function playGenre(genre, index = 0, direction = 1, recovery) {
  const g = resolveGenre(genre);
  if (!g) throw new Error(`Unknown genre "${genre}". Available: ${acceptedGenres().join(", ")}`);
  if (!playerAvailable()) throw new Error(installHint());
  const revision = now.revision;
  releaseForMediaResolution();
  const choice = await selectStation(stations[g], index, direction, recovery?.remaining);
  await playbackEffect(async () => {
    if (recovery && (now.revision !== revision || now.state !== "playing" || now.source !== "radio" || now.genre !== g || !recovery.stillOwned())) throw new Error("Station recovery superseded.");
    if (now.source === "spotify") {
      try {
        await pause();
      } catch {
      }
    }
    if (now.source === "applemusic") pauseIfRunning();
    await play(choice.station.url, now.volume, { alternatives: choice.remaining, host: recovery?.host });
  });
  now.state = "playing";
  now.source = "radio";
  now.genre = g;
  now.stationName = choice.station.name;
  now.stationIndex = choice.index;
  recordPlay(`Radio \xB7 ${g} \u2014 ${choice.station.name}`);
  return choice.station;
}

// src/watchdog.ts
var anchorPid = Number(process.argv[2]);
var anchorToken = process.argv[3] || null;
var playerPid = Number(process.argv[4]);
var kind = process.argv[5] === "pid" ? "pid" : process.argv[5] === "standalone" ? "standalone" : "file";
var id = process.argv[6] || "legacy";
var playerToken = process.argv[7] || procStartToken(playerPid);
var alternatives = Number(process.argv[8] ?? 0);
if (!Number.isInteger(anchorPid) || anchorPid <= 0 || !Number.isInteger(playerPid) || playerPid <= 0) process.exit(1);
bindSession(id);
var anchor = { pid: anchorPid, token: anchorToken, sessionId: id === "legacy" ? void 0 : id };
function stillOurAnchor() {
  const cur = readAnchor();
  return !!cur && cur.pid === anchor.pid && cur.token === anchor.token && cur.sessionId === anchor.sessionId;
}
function stopOwned() {
  const { players, watchdogs } = drainAll(id);
  for (const p of players) killSameProcess(p.pid, p.token);
  for (const w of watchdogs) if (w.pid !== process.pid) killSameProcess(w.pid, w.token);
  for (const pid of findOrphanPlayers(playerMarker(id))) killPid(pid);
}
var POLL_MS = lifecycleTestMode ? 50 : 3e3;
var tick = 0;
var recover = false;
var saving = false;
var tracked;
function canRecover() {
  if (kind === "file" && !stillOurAnchor()) return false;
  if (kind !== "standalone" && !sameProcess(anchorPid, anchorToken)) return false;
  return withLock((r) => r.watchdogs.some((wd) => wd.pid === process.pid && owned(wd, id))) && livePlayers(id).length === 0;
}
async function finish() {
  try {
    if (!recover || !canRecover()) return;
    await withBudget(() => withState(async () => {
      if (now.state !== "playing" || now.source !== "radio" || !now.genre) return;
      const direction = alternatives > 0 ? 1 : -1;
      await playGenre(now.genre, now.stationIndex + direction, direction, {
        remaining: Math.abs(alternatives),
        stillOwned: canRecover,
        host: kind === "pid" ? anchor : void 0
      });
    }));
  } catch {
  } finally {
    try {
      removeWatchdog(process.pid);
    } catch {
    }
    process.exit(0);
  }
}
startWatchdogLoop(POLL_MS, () => {
  tick++;
  if (kind === "file" && !stillOurAnchor()) return true;
  if (!pidAlive(playerPid) || tick % 10 === 0 && !sameProcess(playerPid, playerToken)) {
    recover = Number.isSafeInteger(alternatives) && alternatives !== 0;
    return true;
  }
  if (tracked === void 0)
    tracked = withLock((r) => r.players.find((p) => p.pid === playerPid && owned(p, id))) ?? null;
  if (!saving && tracked?.podcastRun) {
    saving = true;
    void checkpoint(tracked).finally(() => {
      saving = false;
    });
  }
  if (kind === "standalone") return false;
  const dead = !pidAlive(anchorPid) || tick % 10 === 0 && !sameProcess(anchorPid, anchorToken);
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
}, () => {
  void finish();
});
