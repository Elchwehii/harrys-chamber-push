// Harry's Chamber date poller.
// Reads the watch list and device tokens from Realtime Database with an admin
// access token, asks TMDB for each title's current date, and sends one FCM
// notification per title whose date changed. One line summary at the end.

const DB = "https://harrys-chamber-default-rtdb.firebaseio.com";
const PROJECT = "harrys-chamber";
const APP = "https://elchwehii.github.io/Movie-Tracker-9.0/";
const GCP = process.env.GCP_TOKEN;
const TMDB = process.env.TMDB_TOKEN;
const MONTHS = ["Jan","Feb","Mar","Apr","May","Jun","Jul","Aug","Sep","Oct","Nov","Dec"];

if (!GCP || !TMDB) {
  console.log("summary: missing credentials (GCP_TOKEN or TMDB_TOKEN) — nothing done");
  process.exit(1);
}

const H = () => ({ Authorization: `Bearer ${GCP}` });
const q = (p) => fetch(`${DB}${p}.json`, { headers: H() });

async function readTree(path) {
  const r = await q(path);
  if (!r.ok) throw new Error(`db read ${path}: ${r.status} ${(await r.text()).slice(0, 120)}`);
  return (await r.json()) || {};
}

async function deleteToken(key) {
  await fetch(`${DB}/tokens/${encodeURIComponent(key)}.json`, { method: "DELETE", headers: H() }).catch(() => {});
}

function pretty(d) {
  const y = d.slice(0, 4), m = +d.slice(5, 7), day = +d.slice(8, 10);
  return `${day} ${MONTHS[m - 1]} ${y}`;
}

// Same rule the app uses: Egypt first, then the first Arab market with a date, then the US.
const ORDER = ["EG", "SA", "AE", "KW", "QA", "BH", "OM", "JO", "US"];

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
      const j = await tmdb(`/tv/${season[1]}/season/${season[2]}`);
      return (j.air_date || "").slice(0, 10);
    } catch (e) {
      return "";
    }
  }
  if (id[0] === "F") return movieDate(id.slice(1));
  if (id[0] === "S") {
    try {
      const j = await tmdb(`/tv/${id.slice(1)}`);
      return (j.first_air_date || "").slice(0, 10);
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
  const text = await r.text();
  return { ok: r.ok, status: r.status, text };
}

const main = async () => {
  const [watch, tokens] = await Promise.all([readTree("/watch"), readTree("/tokens")]);
  const ids = Object.keys(watch).filter((id) => watch[id] && typeof watch[id] === "object");
  const tokenList = Object.entries(tokens)
    .map(([key, v]) => ({ key, token: (v && v.token) || key }))
    .filter((t) => t.token);

  let snapshot = {};
  try {
    snapshot = JSON.parse(await (await import("node:fs/promises")).readFile("snapshot.json", "utf8"));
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
      try {
        const res = await send(t.token, c.name, c.to, c.id);
        if (res.ok) sent++;
        else {
          failed++;
          console.log(`fcm ${res.status} for ${t.key.slice(0, 12)}…: ${res.text.slice(0, 160)}`);
          if (res.status === 404 || /UNREGISTERED|INVALID_ARGUMENT/.test(res.text)) dead.push(t.key);
        }
      } catch (e) {
        failed++;
        console.log(`fcm error: ${String(e).slice(0, 160)}`);
      }
    }
    console.log(`changed ${c.id} "${c.name}": ${c.from} -> ${c.to}`);
  }
  for (const k of [...new Set(dead)]) await deleteToken(k);

  const fs = await import("node:fs/promises");
  const ordered = {};
  for (const k of Object.keys(next).sort()) ordered[k] = next[k];
  await fs.writeFile("snapshot.json", JSON.stringify(ordered, null, 1) + "\n");

  console.log(
    `summary: watch=${ids.length} tokens=${tokenList.length} changes=${changes.length} sent=${sent} failed=${failed}` +
      (changes.length ? ` ids=${changes.map((c) => c.id).join(",")}` : "")
  );
};

main().catch((e) => {
  console.log(`summary: failed — ${String(e).slice(0, 200)}`);
  process.exit(1);
});
