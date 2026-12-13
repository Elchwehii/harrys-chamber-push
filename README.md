# harrys-chamber-push

Free, serverless push notifications for **Harry's Chamber** (the Movie-Tracker app at
https://elchwehii.github.io/Movie-Tracker-9.0/). When a release date on TMDB changes for a
title in the user's watch list, a notification is sent to his phone even if the app is closed.

No server, no card: GitHub Actions runs the poller, Firebase Cloud Messaging delivers,
and Firebase Realtime Database stores the watch list and the device tokens.

## What runs

`.github/workflows/poll.yml` runs `poll.mjs` every 30 minutes (`cron: "*/30 * * * *"`) and on
manual `workflow_dispatch`.

GitHub's own `schedule` trigger does not fire in this repository, so the 30-minute dispatch is
issued from outside by a small runner - see **How it is triggered** below.

Each run:

1. Reads the watch list and the device tokens from Firebase Realtime Database.
2. Reads the current release date for every watched title from TMDB (batched, 20 per request).
3. Compares each title against `snapshot.json` (the last known dates, committed in this repo).
4. For every date that changed, sends one FCM HTTP v1 message per device token.
5. Rewrites `snapshot.json` to the current dates, so the next run compares against today.
6. Writes `last-run.json` and commits both files back to `main`.

`last-run.json` is the machine-readable run report and the first place to look:

```
{ "at": "...", "watch": 64, "tokens": 1, "changes": 0, "sent": 0, "failed": 0,
  "noDate": 0, "tmdbStatus": 0, "fcm": [ { "status": 200, "name": "projects/.../messages/..." } ] }
```

- `watch` / `tokens`: how many titles and how many devices.
- `changes`: titles whose date differed from the snapshot.
- `sent` / `failed`: FCM attempts that succeeded / failed (`fcm[]` carries the status and message name).
- `noDate`: watched titles TMDB returned no release date for.
- `tmdbStatus`: TMDB HTTP status for the lookup calls (0 means all fine). **Non-zero here is the usual breakage.**

## Secrets (repo Settings -> Secrets and variables -> Actions)

- `TMDB_TOKEN` - TMDB v4 **read access token** (the 244-character JWT-like value, not the v3 api_key).
 The app stores this value JSON-quoted, and the secret here was saved quoted too, so `poll.mjs`
 strips surrounding quotes before use. Without that, TMDB answers `401 Invalid API key`.
- `GCP_TOKEN` is **not** a stored secret. The workflow mints it on each run via Workload Identity
 Federation (`google-github-actions/auth`), so there are no service account key files anywhere.

### Google side

- Project `harrys-chamber` (Spark / free plan).
- Service account `firebase-adminsdk-fbsvc@harrys-chamber.iam.gserviceaccount.com`
 with `roles/firebase.realtimeDatabaseAdmin` and `roles/iam.workloadIdentityUser`.
- Workload Identity pool `github`, provider `github-actions`, restricted to
 `assertion.repository == 'Elchwehii/harrys-chamber-push'` - only this repo can use it.

## Firebase Realtime Database

URL: `https://harrys-chamber-default-rtdb.firebaseio.com` (us-central1).

The app and this poller use one unguessable subtree with open read/write; everything else is closed:

- `h/q7m2xv9kd4ph/watch` - `{ " ": { "n": " ", "d": " ", "t": } }`
- `h/q7m2xv9kd4ph/tokens` - `{ " ": { "token": " ", "added": "...", "tz": "...", "ua": "..." } }`

Database rules (published):

```json
{ "rules": {
    "tokens": { "$token": { ".write": true, ".read": false } },
    "watch":  { ".write": true, ".read": false },
    "h": { "q7m2xv9kd4ph": { "watch": { ".read": true, ".write": true },
                             "tokens": { ".read": true, ".write": true } } } } }
```

The root-level `tokens` / `watch` nodes were the first design and are now unused (deleted).

## The one thing that breaks it

**A dead TMDB token.** If TMDB rotates or the token is revoked, every lookup returns 401,
`tmdbStatus` becomes non-zero, `changes` stays 0 and no notification is ever sent again -
silently. Check `last-run.json` first; if `tmdbStatus` is non-zero, replace `TMDB_TOKEN`
with a fresh v4 read access token from https://www.themoviedb.org/settings/api.

Other, rarer failures:

- `tokens: 0` - the phone has not registered. Notifications must be allowed for
 `elchwehii.github.io` in Chrome, then open the app once (any tab registers the token;
 Movies & Shows -> Upcoming also republishes the watch list).
- A push accepted by FCM but not shown - Chrome notification permission was turned off
 after registration. FCM returns 200 anyway.
- A device that is wiped or reinstalls returns `UNREGISTERED`; the poller drops that token
 from the database automatically.

## Running it by hand

Actions -> "Date change poller" -> Run workflow. Results land in `last-run.json` in `main`
within about a minute (read it through the GitHub API; the raw CDN can serve a stale copy).

## The app side

The app repo (`Elchwehii/Movie-Tracker-9.0`) is not touched by this one. It carries the
Firebase web SDK, a service worker (`sw.js`, cache `mt-v23`) that handles `push` and
`notificationclick`, and writes its token and watch list to the paths above.
The Android APK does not receive pushes until it is rebuilt with the native FCM pieces.

## How it is triggered

GitHub's `schedule` trigger has never fired for this repository: since it was created there has
not been a single run with `event: schedule`, while the workflow itself is `active`, Actions
permissions allow all actions, the account email is verified, billing is clean and GitHub status
was operational. A 5-minute probe workflow in a second repository on the same account did not fire
either, so this is not specific to this repo.

The 30-minute dispatch therefore comes from outside:

- A 30-minute external runner executes `dispatch_poller.sh`, which POSTs to
  `https://api.github.com/repos/Elchwehii/harrys-chamber-push/actions/workflows/poll.yml/dispatches`
  with `{"ref":"main"}`. A `204` means GitHub accepted the dispatch.
- It authenticates with the fine-grained personal access token **harrys-chamber poller dispatch**
  (owner `Elchwehii`), repository access **only `Elchwehii/harrys-chamber-push`**, permission
  **Actions: read and write** (`Metadata: read-only` is added automatically and is the only other one).
  **The token expires on 2027-03-13.**
- The token lives on the runner's disk at `/downloads/.poller/gh_token` (mode `600`) and is read by
  `/downloads/dispatch_poller.sh`. It is never committed to this repository and never written into
  a workflow file.
- **To revoke it:** delete the token at https://github.com/settings/personal-access-tokens. The runner
  then receives `401` and creates no run; nothing else in this repo depends on it.
- The `schedule:` block is deliberately left in `poll.yml`. If GitHub ever starts honouring it, the
  external dispatch simply becomes redundant (the workflow's `concurrency` group keeps runs serialised).
- Manual `workflow_dispatch` from the Actions tab still works exactly as before.
