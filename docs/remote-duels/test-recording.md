# Test recording

Real webcam footage is the missing piece for card-reader decisions. Test recording saves the table cameras of the players at a table on the server, so the models can be replayed on them later. A table is recorded as a whole: every seated player's own camera, for the whole match.

## What it does

- Two switches, both read on the web server at request time. `REMOTE_RECORD_ALL=1` records every seated player at every table (the test phase; default off). With it off, a table is recorded when any seated player is in `REMOTE_RECORD_USERS` (a comma list of `users.id` values; `*` does nothing; unset or empty = off for everybody). Both off = nothing is recorded. Both are separate from `REMOTE_VISION_FEEDBACK` and the diagnostics flags.
- When a table is recorded, EVERY seated player records their own table camera track (the one the field watcher reads), in 1v1, 3-way, 4-way and Tag, for the whole match (all games; the browser records while the table is active and the camera is on, so a gap such as siding may be skipped). Each player uploads only their own seat: the server checks the seat of the caller. Video only, no audio. Spectators are never recorded, and neither is the phone-scan view.
- The server decides per viewer: `recordingEnabled` in the room response is true when the viewer is seated and the table is recorded (checked on the seats the room already loads, no extra query). The recording route asks the same question (`connectionAccess(...).recorded`), not only the caller's own listing. The browser never reads an env.
- Consent: every recorded player sees the notice "This duel is recorded for card-reader tests (video only, no audio)." for the whole match: in the lobby before the duel starts (it replaces the "Video is not recorded" line), in a strip under the table header (`recording-notice`, always visible), in the Settings drawer and as the title of the red `REC` badge in the camera status row (that row is hidden in some views, so the strip is the notice that always shows). Files stay on the server disk: no route serves them; only people with server access (admins) can open them.
- The browser records with `MediaRecorder` (VP9, else VP8, else MP4), at most 2 Mbps, in 10 s chunks, and uploads them in order to `POST /api/remote/<slug>/recording`. It never changes the camera. When the network is slow it drops the oldest chunks quietly. It starts a new file when the camera track changes, when the server forgot the recording (restart), or when a file lost its header. If the recorder cannot start, it waits 5 s, 30 s, then 2 min before it tries again, and stops after a few failures until reload.
- Every board action now also carries a camera stamp `cam` (`seenAt` = the detector's first outline, `namedAt` = the end of the last read, `sentAt` = the moment the action was made; all on the client clock `performance.timeOrigin + performance.now()`, plus the build id `v` on watcher actions), and an automatic `twin.remove` has `source: "auto"`. Two fields say who made the change: `by` is `camera` (the watcher on its own, a write with `source: "auto"`, or a phone scan) or `player` (a click, a typed or spoken command, a choice in a prompt such as the slow-detection Switch, or a button on the board); it is left out when the code cannot know (an action for a test bot seat), and `ui` names the control (`popup-remove`, `undo`, `auto-undo`, `voice`, `typed`, `stale-recover`, `prompt-choice` and so on; many player actions have no `ui`). A player action gets its stamp once per idempotency key and keeps the same stamp on every retry, because the server compares a repeated key with the saved action. Only `side.timeout` (a timer) is not stamped. Do not roll back past the schema PR (#606, the optional `by`/`ui` fields) while clients with stamping are live: the stamp is a strict object, so an older server refuses those actions (400) and skips the stored events. This is evidence only: no rule reads `cam`, `by` or `ui`, and `source` stays the field that matters to the game. The stamps are stored in the room events for every Remote Duels player, not only recorded ones; old events without them stay valid.

## Files

`<REMOTE_RECORDINGS_DIR>/<table slug>/<userId>-<seat>-<start time>.webm` (or `.mp4`) and a sidecar `.json` with the same name. One file set per seat, so the files of different seats never collide. The sidecar holds: table, `events` (a pointer to the table's events in the database: `store: "remote_events"`, `tableSlug`, `firstSeq` = the last event when the file opened, `lastSeq` = the newest event any request of this file saw; so the whole match = the video of each seat plus the events of the table), user, seat, start time (server), client clock at the start request, `videoStartDateNow` / `videoStartPerfNow` (the clock when the recorder really started, sent with chunk 0: video time 0; with `timeOrigin` it matches the camera stamps), clock offset and round trip of the start request, `client.clockSamples` (one `{n, serverMs, offsetMs, rttMs}` per uploaded chunk, at most 1000 per file, about 110 bytes each in the file, so the sidecar stays under 200 KB: before each chunk the browser times a tiny `?action=clock` round trip, so the offset can be followed over a long match; chunk 0 uses the start sample; a chunk whose ping failed has none), `calibrations` (the mat the field watcher reads with: corners, orientation, zone spacing and zone boxes, the table format, and whether the mat is placed or still needed; sent with the start request and again about 2 s after each change, whitelisted fields only, at most 4 KB each, at most 20 kept: the first and the latest), video size and fps, mime, app version, user agent, recognition backend, chunk and byte counts, end reason. The sidecar is rewritten at the start, after every chunk and at the end. A closed tab sends no end call: the file then has no end reason, but the counts are current.

The browser sends the calibration and clock pings on the same route (`POST /api/remote/<slug>/recording?action=calibration&id=` with a JSON body, `?action=clock&id=` with no body); there is no other endpoint. Caddy allows a 9 MB body for the chunk upload (`?id=&n=`, a little above the 8 MiB chunk limit of the app) and 1 MB for every other request; without that rule Caddy answers every chunk with 413 and nothing is saved. A 413 without the app's `CHUNK_TOO_LARGE` code (the proxy) closes the file with end reason `proxy-413`. Both only work for the recorded user's own open recording.

### Export the event list right after the match

The events stay in the database (see `events` in the sidecar). To get them as a file, the room event list (every action, with its `cam` stamp and server `at`) is not copied into the sidecar. Export all of it right after the match by paging `GET /api/remote/<slug>?afterSeq=<last seq>` until no new events come back, and save it next to the video (PR #604 documents the loop and the `--events room.json` input of the replay tool). Nothing in the recording code does this for you.

## Settings

| Variable | Default | Meaning |
| --- | --- | --- |
| `REMOTE_RECORD_ALL` | off | `1` records every seated player at every table. Web only. |
| `REMOTE_RECORD_USERS` | empty (off) | Allowlist, `users.id` values: a table with a listed seated player is recorded for all its players. Web only. |
| `REMOTE_RECORDINGS_DIR` | `<folder of DATABASE_PATH>/remote-recordings` (`/app/data/remote-recordings` in Compose) | Where files go. |
| `REMOTE_RECORDINGS_MAX_BYTES` | 6 GiB | Total cap for all tables together. At every start and every 12 chunks the oldest finished recordings are deleted first. Files of open recordings, and every file of a table that has an open recording, stay (a match in progress is never cut in parts). If those files alone are over the cap, no new recording opens and every open recording stops at its next chunk (507 `RECORDING_CAP`). |
| `REMOTE_RECORDINGS_MIN_FREE_BYTES` | 3 GiB | The server refuses a start or a chunk when the disk has less free space (507 `DISK_LOW`). |

Disk safety: a refusal (507) only ends that seat's recording. The browser stops trying (no retry loop), closes the file with end reason `storage-full`, and the duel goes on unchanged. The server logs one warning per kind (`cap`, `disk`) every 10 minutes, not one per chunk. Recording restarts after a page reload when space is free again.

Limits: 8 MB per chunk, 2 GiB per file (the browser then opens a new file), 16 recordings at once (a 4-seat table uses 4), one open recording per user and table (a new start closes the old one).

Storage is about 0.9 GB per camera per hour at 2 Mbps (estimate from the bit rate cap, not measured on real footage; a still mat compresses below the cap, so the real figure is probably lower). A 1v1 match of 1 hour is about 2 GB, a 4-way match about 4 GB. The default 6 GiB cap holds about 3 match-hours of 1v1. For a 38 GB prod disk with about 25 GB free, set `REMOTE_RECORDINGS_MAX_BYTES=17179869184` (16 GiB, about 8 camera-hours): that leaves about 9 GB for the database, image cache and logs, and the 3 GiB free-space guard stops recording first if something else fills the disk. Copy the files off the VM and delete them after each test round.

## Replay

```sh
npx tsx scripts/vision/replay-recording.ts <file.webm> [--events room.json] [--fps 10] [--from 0] [--duration 600] \
  [--calibration cal.json] [--data data/vision] [--json out.json]
```

It needs `ffmpeg` on PATH and the models from `scripts/vision/prepare.ts` and `build-index.ts`; it downloads nothing else. It extracts frames to a temp folder (deleted at the end), runs the current detector, embedder and field watcher on them through onnxruntime-node, and prints for every card the time it was first seen and the time it was named. With `--events` (the JSON of `GET /api/remote/<slug>`, or the event array) it also lists the live watcher actions with their camera stamps converted to video time, so live and replay times can be compared. Without `--calibration` the whole frame counts as the mat. Node CPU times are not browser times: use `--read-scale` to stand in for a slower machine.

### Other readers and run summaries

`--recognizer <name|path>` picks the card reader. `current` (default) is the app's own reader and runs the unchanged loader. Another reader is a small spec file (or `<data>/recognizers/<name>.json`), paths relative to the file:

```json
{ "name": "other", "kind": "ddindex", "embedder": "m/other.onnx", "index": "other.bin", "meta": "other.meta.json", "input": { "size": 224, "mean": [0.485, 0.456, 0.406], "std": [0.229, 0.224, 0.225] } }
```

- `kind: "ddindex"`: the app's index format. Embedding settings come from the index meta (`layoutKey`) and can be overridden in `input` (`size`, `mean`, `std`, `dim`, `inputName`, `outputName`, `pooling`).
- `kind: "whole-card-bank"`: a whole-card fp16 bank (`bank`, `catalog`; `input.size`, `inputName` and `outputName` are required, optional `thresholds.score` and `thresholds.margin`). The card is warped to 295x430 and box-averaged to `input.size`.

Other readers are for offline comparison only. Do not ship their model files or wire them into the app; where a model's training data comes from is still an open question (plan decision F.1).

`--json out.json` writes the run summary: every card read (video seconds, zone, name, score, margin, sure or not), time per read, tracks with the time from first seen to named, and, with `--events`, phantom reads (reads on zones the events say were empty) and the live seen-to-named gaps from the camera stamps. Phantom reads are only checked when the event list is complete (see Limits).

```sh
npx tsx scripts/vision/replay-recording.ts clip.webm --events room.json --calibration cal.json --json run-current.json
npx tsx scripts/vision/replay-recording.ts clip.webm --events room.json --calibration cal.json --recognizer ./other.json --json run-other.json
npx tsx scripts/vision/compare-recordings.ts run-current.json run-other.json [--window 1.5] [--json compare.json]
```

`compare-recordings.ts` needs two or more summaries of the same clip (same file, `--fps`, `--from`). It prints reads, sure %, time per read, wall time, phantom reads and time to name per reader, then agreement per pair (reads paired by zone and nearest time within `--window` seconds, names compared) and the reads that differ.

### Label harvest

```sh
npx tsx scripts/vision/harvest-labels.ts clip.webm --events room.json --calibration cal.json [--agree-seconds 20] [--max-crops 8] [--fps 2] [--holdout] [--allow-partial]
```

Writes `data/vision-harvest/<room>/` (git-ignored; `--out` and `--room` change it): `crops/*.jpg` (warped card crops), `labels.jsonl`, `hard.jsonl`, `summary.json`, and a `HOLDOUT` file with `--holdout`. Local only: no network, no upload, no training, no index change. Each record has the room, clip time, zone, seat, label, label kind, source, the reader's top answer (score, margin, tier), sharpness, the crop path and a `hard` flag. Label kinds, most trusted first:

| Kind | Meaning |
| --- | --- |
| `correction` | A player named the card (click, typed, voice) and the earlier name was different or missing: crops from before the rename get the corrected name (`previous` is the old one), on every span of the card, also after a move. Checked per crop, always: the reader's top 5 holds the card; otherwise the crop is `hard` with no label (and `proposed`). A later watcher name is not a second source: if card A was swapped for B and then named B, A's crops must not get B's name. |
| `not-a-card` | Only when all hold: the watcher placed the card, a player removed it (explicit player mark) or undid the place, no player or unknown name, life of 30 s or less, no name or only a best guess from the watcher, no other card in the zone within 5 s, and no crop reads sure here. If a crop reads sure, the crops are `hard` with no label. |
| `agreed` | An automatic read (not a best guess) with trusted names that ended by removal, move or clip end and lay at least `--agree-seconds` (default 20) after its last name event. A crop is labelled only when the reader here gives the same card; else it is `hard` with no label. No `agreed` label when the card gets any later name that differs (an automatic rename after a move, say). |
| `hard` | The watcher did not name the card, or only guessed: no label, the guesses are recorded. `hard.jsonl` lists every record with `hard: true`. |
| `empty-zone` | Sampled, capped crops of mat zones the events say are empty (5 s slack plus jitter). A crop is dropped if the reader finds any outline in the zone or the cell, even a partial, covered or face-down one. |

When unsure, the tool writes no label: a wrong label is worse than a missing one.

**Who did it.** An action is `auto` when `source` is `auto` or `cam.by` is `camera`; `player` when `source` is click, voice or typed, `cam.by` is `player`, or `cam.ui` is set; otherwise `unknown`. A source-less action is never taken as a person (the watcher itself sends undo and removes). Unknown names block `agreed` and `not-a-card`. A player mark gives `not-a-card` only with the matching `cam.ui`: `undo` for an undone place, `popup-remove` for a removal; another `ui` (or none) gives no `not-a-card`.

**Dropped cards.** A card gets no record (the summary `gaps` counts why) if it had an attach, detach, merge, control change, equip, pile lift or summon material; if an identify, move or remove was undone; if a move has no known place; if another card was put in its zone while it was open (overlap); or if players gave it several different names. A place or move in a zone with no slot (hand, pile) switches the empty-zone check off from then on.

**Unknown action types.** Default deny. Only a short list of types known to leave the cards alone (hand, deck count, effect, phase, LP, log and similar) is ignored. Any other type that this tool does not handle taints every card it names; one with no card ref taints all cards and stops labels after it. The summary counts them in `unknownActions` and `gaps`.

**Margins.** A crop starts 1 s after the card was placed and stops 1 s + half the round trip + 1.5 s before the end event, because the server time of an end event is only known to about that much. The round trip is the largest of the sidecar `client.clockSamples` and `client.rttMs`.

**Sidecar.** The names follow the recording sidecar written by PR #605 (merged): `client.clockSamples[{n, serverMs, offsetMs, rttMs}]` (offset = server minus client clock; the sample nearest to an event is used, else the single `client.clockOffsetMs`, and the summary says so) and `calibrations[{at, serverMs, format, placed, needed, calibration}]`. Each frame uses the calibration in force at its time. Frames within 3 s of a calibration change, or on a first-guess grid the player never placed (`placed` false), give no crop. A calibration entry this tool cannot read (it needs 4 valid corners; the app may write 4 to 8) is never skipped silently: no crop is taken in its period (in the whole recording when all entries fail, unless `--calibration` is given), the summary `calibrations.unreadable` counts them and a `WARNING` gap is printed. `--calibration` beats the sidecar. `summary.json` has `clock`, `calibrations` and `params.calibration` (`file`, `sidecar` or `whole-frame`). The readers are one small group of functions in `scripts/vision/recording-lib.ts`, so a later rename in the app is a small fix. `replay-recording.ts` uses the calibration in force at the start of the clip (a gap says when it changes).

Safeguards: at most 8 crops per card per match, spread over the time the card lay there; blurred crops are skipped (Laplacian variance, `--min-sharpness`); when the events cannot tie a correction to the earlier card, `summary.json` `gaps` says what is missing.

### Complete event list

The harvest needs every event of the room: seqs exactly 1..`lastSeq`. A list with holes, or one that starts after seq 1, is refused (the error names `export-room-events.ts` and `--allow-partial`). `GET /api/remote/<slug>` returns only the last 50 events unless `afterSeq` is used, so save the list with:

```sh
DD_SESSION_COOKIE='<Cookie header value of the player in that room>' \
  npx tsx scripts/vision/export-room-events.ts --base https://<app-domain> --slug <room-slug> --out room.json
```

The script pages `?afterSeq=N` (up to 200 events per page) and writes `{slug, lastSeq, exportedAt, events}` with mode 0600. It reads the cookie from the environment, never prints or writes it, and makes this one network read (the only network use of these tools). The output holds only the events that player's seat may see, so keep it local. It exits 1 when the list is not complete. With `--allow-partial` the harvest goes on with an incomplete list but writes only corrections with a second source and hard crops (no `agreed`, `not-a-card` or empty zones), and the summary says so.

Consent: only harvest recordings of people who agreed (the allowlisted test users). Use `--holdout` for a fixed test set: the `HOLDOUT` file marks the folder, and training or threshold tuning must never read a folder that has it. A player correction can be wrong, so a label counts only with a second source.

### Limits and event-format gaps

- The live card id is the watcher's own ref, so the link between an event and the video is by zone and time only. Zone matching needs the same calibration as the live run (`--calibration`); without it the whole frame counts as the mat.
- Correction events (a player naming, moving or removing a card, undo) carry no camera stamp, only the server time, so their video time uses the sidecar clock (the nearest `clockSamples` entry, else `clockOffsetMs`; about plus or minus half the round trip). Without that offset or the server start time the events are dropped and a gap is reported.
- The previous name before a correction is not in the event; it is taken from the earlier events of the same card.
- The harvest refuses an incomplete event list (see Complete event list above). `replay-recording.ts` accepts one but the summary says that phantom reads are not checked.
- A player removal that carries no player mark looks the same as a watcher removal, so it is `unknown` and never gives `not-a-card`. Newer optional fields (`cam.by`, `cam.ui`, `cam` on player actions) are read when present; their names must match the app change that adds them. The sidecar names match the recording sidecar that PR #605 writes (merged).
- `export-room-events.ts` has no test and was never run against a real server.
- Event card ids are numbers and index ids are strings; they are compared by id and by name. The sidecar has no decklist.
- Only the `current` reader was run for real in the checks of this change; the other kinds have a spec, a bank decoder and tests with fake readers, but no real model files were available.

## Fixed real-footage test set

Keep each version in `data/vision/realset/vN/`. Put the source videos and sidecars in `clips/` and the full-frame PNGs in `frames/`. Extract only the frames to review. For example, save the first decoded frame at or after 13 seconds with:

```sh
ffmpeg -v error -ss 13 -i clips/a.webm -map 0:v:0 -frames:v 1 frames/a-013000.png
```

Write `annotations.json` in that version directory. The [manifest schema](../../scripts/vision/realset-schema.ts) defines the fields. This is a valid example for one negative frame:

```json
{
  "version": "v1",
  "clips": [{"id": "a", "file": "clips/a.webm", "source": "Consented table camera"}],
  "frames": [{"clip": "a", "atMs": 13000, "file": "frames/a-013000.png", "cards": [], "ignore": []}]
}
```

- Label the visible physical cards with clockwise, normalized corners and their physical position and face. Use passcode strings and canonical names for verified face-up cards. Use a null ID for face-down cards and uncertain cards.
- Use `harvest-labels.ts --holdout` and room events to find candidate labels. Review the full frame and confirm the identity independently before scoring it. Use `player-confirmed`, `board-agreed`, or `hand-labeled` to record the source of the label. Preserve unresolved cards as `uncertain`. An automatic read that agrees with a later replay of the same reader is insufficient evidence by itself.
- Audit all visible areas for the phantom metric. Add clockwise, normalized quads to `ignore` for any area outside that audit, such as a monitor or deck stacks. Include empty mats, hands, occlusions, and difficult card orientations. Keep the clips, frames, annotations and scores out of Git, training and threshold tuning.

```sh
node --import tsx scripts/vision/build-realset.ts data/vision/realset/v1
mkdir -p data/vision/realset/v1/scores
node --import tsx scripts/vision/score-realset.ts \
  --manifest data/vision/realset/v1/manifest.json --reader current \
  --out data/vision/realset/v1/scores/current
node --import tsx scripts/vision/score-realset.ts \
  --manifest data/vision/realset/v1/manifest.json --reader hybrid \
  --out data/vision/realset/v1/scores/hybrid
```

The builder writes a `HOLDOUT` marker and a manifest with frame and clip SHA-256 hashes. Make a new version directory when the labels or frames change. The scorer checks the frame hashes and processes frames in manifest order. It writes JSON and Markdown to the specified prefix. Set `VISION_DATA_DIR` or `--data` to use prepared assets in another directory.

The scorer matches detector outlines to verified labels one-to-one at a polygon intersection over union of at least 0.5. Top-1 counts a matching card ID or normalized name at any confidence tier among all verified face-up cards. Sure-wrong counts incorrect top-1 names returned at the sure tier. Not-sure counts every verified face-up card without a sure name, including missed outlines. Face-down accuracy counts verified backs matched to a face-down prediction. An unmatched outline counts as a phantom unless its center is in an ignored region or its overlap with an uncertain label reaches 0.5. Duplicate outlines of verified cards count as phantoms. The JSON also counts sure names on card backs and sure-named phantoms.

Both readers run the production detector and recognize each eligible outline from one recorded frame using full catalog search and the code's shipped default thresholds. The test runs independently of the field watcher, session hints, learned references, and a threshold override file. With a usable `yugioh-full-art.meta.json` and `yugioh-full-art.bin` pair, Current searches whole-card references alongside the art-box index, and Hybrid routes recognition through its Current compatibility path. If either file is missing, Current uses its art-box index and Hybrid runs the DuelSight and Light cascade. A Hybrid runtime fallback fails the score.

Frame latency covers local CPU detection and per-outline recognition, including the first inference. Startup, search preparation, PNG decoding, and browser and watcher latency are outside the measured interval. Keep the same manifest, assets, computer, and thread count for comparisons. The JSON records the manifest hash, recognition model IDs for the selected path, asset hashes, runtime, and `fullArtIndex.used`. The `fullArtIndex.sha256` value is the binary's SHA-256 when used and `null` otherwise. The metadata hash is in `assetSha256` when the scorer reads it.

## Prod

Set `REMOTE_RECORD_ALL=1` (every table) or `REMOTE_RECORD_USERS=2,3` (tables with these players) in the VM `.env`, set `REMOTE_RECORDINGS_MAX_BYTES`, and recreate `web`. To stop, empty them and recreate `web`; files stay until deleted by hand or by the cap. The files can show the player's hands, room and screen glare: copy them off the VM only for the people who agreed. In the all-tables mode the players are told by the notice above and not asked one by one: keep the files private and delete them after use.
