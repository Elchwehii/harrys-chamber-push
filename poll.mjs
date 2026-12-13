// Harry's Chamber date poller.
// Uses the Firebase Admin SDK with Application Default Credentials, which the
// workflow gets from Workload Identity Federation. No service account key.
// Reads /watch and /tokens, asks TMDB for each title's current date, sends one
// FCM notification per title whose date changed, then rewrites snapshot.json.

import { readFile, writeFile } from "node:fs/promises";
import { initializeApp, applicationDefault } from "firebase-admin/app";
import { getDatabase } from "firebase-admin/database";
import { getMessaging } from "firebase-admin/messaging";

const PROJECT = "harrys-chamber";
const DB_URL = "https://harrys-chamber-default-rtdb.firebaseio.com";
const APP = "https://elchwehii.github.io/Movie-Tracker-9.0/";
const TMDB = process.env.TMDB_TOKEN;
const MONTHS = ["Jan","Feb","Mar","Apr","May","Jun","Jul","Aug","Sep","Oct","Nov","Dec"];
const ORDER = ["EG","SA","AE","KW","QA","BH","OM","JO","US"];

if (!TMDB) {
  console.log("summary: missing TMDB_TOKEN — nothing done");
  process.exit(1);
}

initializeApp({ credential: applicationDefault(), databaseURL: DB_URL });
const db = getDatabase();

const pretty = (d) => `${+d.slice(8, 10)} ${MONTHS[+d.slice(5, 7) - 1]} ${d.slice(0, 4)}`;

async function tmdb(path) {
  const r = await fetch(`https://api.themoviedb.org/3${path}`, {
    headers: { Authorization: `Bearer ${TMDB}`, accept: "application/json" },
  });
  if (!r.ok) throw new Error(`tmdb ${path}: ${r.status}`);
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

const main = async () => {
  const [watch, tokens] = await Promise.all([
    db.ref("watch").get().then((s) => s.val() || {}),
    db.ref("tokens").get().then((s) => s.val() || {}),
  ]);

  const ids = Object.keys(watch).filter((id) => watch[id] && typeof watch[id] === "object");
  const tokenList = Object.entries(tokens)
    .map(([key, v]) => ({ key, token: (v && v.token) || key }))
    .filter((t) => t.token);

  let snapshot = {};
  try {
    snapshot = JSON.parse(await readFile("snapshot.json", "utf8"));
  } catch (e) {
    snapshot = {};
  }

  const next = {};
  const changes = [];
  for (const id of ids) {
    const d = await currentDate(id);
    const name = (watch[id].n || "").toString();
    if (d) next[id] = { n: name, d };
    const before = snapshot[id] && snapshot[id].d;
    if (d && before && before !== d) changes.push({ id, name, from: before, to: d });
  }

  let sent = 0, failed = 0;
  const dead = [];
  for (const c of changes) {
    for (const t of tokenList) {
      const title = `Date changed: ${c.name}`;
      const body = `New date: ${pretty(c.to)}`;
      const url = `${APP}#a-up`;
      try {
        const name = await getMessaging().send({
          token: t.token,
          notification: { title, body },
          data: { title, body, id: c.id, date: c.to, url },
          webpush: { headers: { Urgency: "high", TTL: "86400" }, fcmOptions: { link: url } },
        });
        sent++;
        console.log(`fcm ok ${name}`);
      } catch (e) {
        failed++;
        const code = (e && (e.code || e.errorInfo && e.errorInfo.code)) || "";
        console.log(`fcm failed ${code} ${String(e.message || e).slice(0, 160)}`);
        if (/UNREGISTERED|INVALID_ARGUMENT|NOT_FOUND/.test(String(code) + String(e.message))) dead.push(t.key);
      }
    }
    console.log(`changed ${c.id} "${c.name}": ${c.from} -> ${c.to}`);
  }
  for (const k of [...new Set(dead)]) {
    await db.ref(`tokens/${k}`).remove().catch(() => {});
  }

  const ordered = {};
  for (const k of Object.keys(next).sort()) ordered[k] = next[k];
  await writeFile("snapshot.json", JSON.stringify(ordered, null, 1) + "\n");

  console.log(
    `summary: watch=${ids.length} tokens=${tokenList.length} changes=${changes.length} sent=${sent} failed=${failed}` +
      (changes.length ? ` ids=${changes.map((c) => c.id).join(",")}` : "")
  );
};

main().catch((e) => {
  console.log(`summary: failed — ${String(e && (e.stack || e.message || e)).slice(0, 400)}`);
  process.exit(1);
});
