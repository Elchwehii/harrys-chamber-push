// Harry's Chamber date poller.
// REST only: an OAuth access token from Workload Identity Federation is used as
// the access_token query parameter for Realtime Database and as a Bearer token
// for FCM HTTP v1. Reads /watch and /tokens, asks TMDB for each title's current
// date, sends one notification per changed title, rewrites snapshot.json.

import { readFile, writeFile } from "node:fs/promises";

const PROJECT = "harrys-chamber";
const DB = "https://harrys-chamber-default-rtdb.firebaseio.com";
const APP = "https://elchwehii.github.io/Movie-Tracker-9.0/";
const GCP = process.env.GCP_TOKEN;
const TMDB = (process.env.TMDB_TOKEN || "").replace(/^["']|["']$/g, "").trim();
const MONTHS = ["Jan","Feb","Mar","Apr","May","Jun","Jul","Aug","Sep","Oct","Nov","Dec"];
const ORDER = ["EG","SA","AE","KW","QA","BH","OM","JO","US"];

if (!GCP || !TMDB) {
 console.log(`summary: missing credentials (GCP_TOKEN ${GCP ? "set" : "unset"}, TMDB_TOKEN ${TMDB ? "set" : "unset"}) — nothing done`);
 process.exit(1);
}

const pretty = (d) => `${+d.slice(8, 10)} ${MONTHS[+d.slice(5, 7) - 1]} ${d.slice(0, 4)}`;

async function readTree(path) {
 const r = await fetch(`${DB}${path}.json`);
 if (!r.ok) throw new Error(`db read ${path}: ${r.status} ${(await r.text()).slice(0, 120)}`);
 return (await r.json()) || {};
}

let tmdbStatus = 0;
async function tmdb(path) {
 const r = await fetch(`https://api.themoviedb.org/3${path}`, {
 headers: { Authorization: `Bearer ${TMDB}`, accept: "application/json" },
 });
 if (!r.ok) { tmdbStatus = r.status; throw new Error(`tmdb ${path}: ${r.status}`); }
 return r.json();
}

async function movieDate(id) {
 try {
 const j = await tmdb(`/movie/${id}/release_dates`);
 for (const c of ORDER) {
 const row = (j.results || []).find((x) => x.iso_3166_1 === c);
 if (!row) continue;
 const rel = (row.release_dates || []).filter((x) => x.release_date).sort((a, b) => a.type - b.type);
 if (rel.length) return rel[0].release_date.slice(0, 10);
 }
 } catch (e) {}
 try {
 const j = await tmdb(`/movie/${id}`);
 return (j.release_date || "").slice(0, 10);
 } catch (e) {
 return "";
 }
}

async function currentDate(id) {
 const season = /^S(\d+)s(\d+)$/.exec(id);
 if (season) {
 try {
 return ((await tmdb(`/tv/${season[1]}/season/${season[2]}`)).air_date || "").slice(0, 10);
 } catch (e) {
 return "";
 }
 }
 if (id[0] === "F") return movieDate(id.slice(1));
 if (id[0] === "S") {
 try {
 return ((await tmdb(`/tv/${id.slice(1)}`)).first_air_date || "").slice(0, 10);
 } catch (e) {
 return "";
 }
 }
 return "";
}

async function send(token, name, date, id) {
 const title = `Date changed: ${name}`;
 const body = `New date: ${pretty(date)}`;
 const url = `${APP}#a-up`;
 const r = await fetch(`https://fcm.googleapis.com/v1/projects/${PROJECT}/messages:send`, {
 method: "POST",
 headers: { Authorization: `Bearer ${GCP}`, "Content-Type": "application/json" },
 body: JSON.stringify({
 message: {
 token,
 notification: { title, body },
 data: { title, body, id, date, url },
 webpush: { headers: { Urgency: "high", TTL: "86400" }, fcm_options: { link: url } },
 },
 }),
 });
 return { ok: r.ok, status: r.status, text: await r.text() };
}

const main = async () => {
 const [watch, tokens] = await Promise.all([readTree("/h/q7m2xv9kd4ph/watch"), readTree("/h/q7m2xv9kd4ph/tokens")]);
 const ids = Object.keys(watch).filter((id) => watch[id] && typeof watch[id] === "object");
 const seenTokens = new Set();
 const tokenList = [];
 for (const [key, v] of Object.entries(tokens)) {
 const token = (v && v.token) || key;
 if (!token || seenTokens.has(token)) continue;
 seenTokens.add(token);
 tokenList.push({ key, token });
 }

 let snapshot = {};
 try {
 snapshot = JSON.parse(await readFile("snapshot.json", "utf8"));
 } catch (e) {
 snapshot = {};
 }

 const next = {};
 const changes = [];
 let noDate = 0;
 for (const id of ids) {
 const d = await currentDate(id);
 const name = (watch[id].n || "").toString();
 if (d) next[id] = { n: name, d }; else noDate++;
 const before = snapshot[id] && snapshot[id].d;
 if (d && before && before !== d) changes.push({ id, name, from: before, to: d });
 }

 let sent = 0, failed = 0;
 const fcmLog = [];
 const dead = [];
 for (const c of changes) {
 for (const t of tokenList) {
 const res = await send(t.token, c.name, c.to, c.id);
 if (res.ok) {
 sent++;
 let name = "";
 try {
 name = JSON.parse(res.text).name || "";
 } catch (e) {}
 console.log(`fcm ${res.status} ${name}`);
 fcmLog.push({ status: res.status, name });
 } else {
 failed++;
 console.log(`fcm ${res.status} ${res.text.slice(0, 200)}`);
 fcmLog.push({ status: res.status, error: res.text.slice(0, 200) });
 if (res.status === 404 || /UNREGISTERED|INVALID_ARGUMENT/.test(res.text)) dead.push(t.key);
 }
 }
 console.log(`changed ${c.id} "${c.name}": ${c.from} -> ${c.to}`);
 }
 const pruned = [];
 for (const k of [...new Set(dead)]) {
 let status = 0;
 let note = "";
 try {
 const r = await fetch(`${DB}/h/q7m2xv9kd4ph/tokens/${encodeURIComponent(k)}.json?access_token=${encodeURIComponent(GCP)}`, { method: "DELETE" });
 status = r.status;
 note = (await r.text()).slice(0, 120);
 } catch (e) {
 note = String(e && (e.message || e)).slice(0, 120);
 }
 const ok = status === 200 || status === 204;
 console.log(`prune ${k.slice(0, 24)}: ${ok ? "deleted" : `failed ${status} ${note}`}`);
 pruned.push({ key: k, ok, status });
 }

 const ordered = {};
 for (const k of Object.keys(next).sort()) ordered[k] = next[k];
 await writeFile("snapshot.json", JSON.stringify(ordered, null, 1) + "\n");

 await writeFile(
 "last-run.json",
 JSON.stringify({ at: new Date().toISOString(), watch: ids.length, tokens: tokenList.length, changes: changes.length, sent, failed, noDate, tmdbStatus, fcm: fcmLog, pruned }, null, 1) + "\n"
 );
 console.log(
 `summary: watch=${ids.length} tokens=${tokenList.length} changes=${changes.length} sent=${sent} failed=${failed} noDate=${noDate}` +
 (changes.length ? ` ids=${changes.map((c) => c.id).join(",")}` : "")
 );
};

main().catch((e) => {
 console.log(`summary: failed — ${String(e && (e.message || e)).slice(0, 300)}`);
 process.exit(1);
});
