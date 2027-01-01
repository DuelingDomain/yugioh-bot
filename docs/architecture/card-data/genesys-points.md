# Genesys points sync

`createCardCatalogService(db).syncGenesysPoints()` downloads the complete **TCG**
YGOPRODeck response from `format=genesys&misc=yes`. It validates before writing,
caches source cards and artworks, and then atomically publishes points, their
revision, and `genesys_points_meta`. Ordinary catalog refreshes preserve points. A missing
points property means zero only in an accepted complete response; missing misc
data, invalid values, pagination, shrinking responses and unverified point changes
leave the last successful snapshot unchanged. Cards absent from an accepted new
snapshot become unknown (`NULL`).

`VERIFIED_LISTS` in `genesys-points.ts` holds every verified official list, newest
last. The 2026-10-05 list has 750 nonzero identities in a 14,615-card response.
The 2026-12-04 list has 785: it adds the initial points of Magnificent Maestros
(23 cards, [Konami](https://yugiohblog.konami.com/2026/genesys/magnificent-maestros-points-update/))
and Glorious Victors (12 cards, [Konami](https://yugiohblog.konami.com/2026/genesys/glorious-victors-points-update/))
and changes no existing points. Each list has a copied name-to-points fixture in
`packages/shared/tests/fixtures/genesys-official-<date>.json`. Automatic sync
verifies the entire nonzero name/points mapping against the SHA-256 of one of these
lists, normalizing the two documented spelling differences. A bundled list publishes
with its own date and replaces an older list without env overrides. The revision is
`tcg-sha256-<hash>`; adding zero cards or artworks does not change the list revision.
Every publication rechecks current metadata inside its transaction to prevent a
late older response from replacing a newer list.

## Write lock

Other processes (sign-in, duels, lobbies) wait at most 5 s for the SQLite write
lock, so no sync step can hold it for long:

- All checks of the response run before the first write, against the card families
  as they will be. A rejected list writes nothing.
- Card and artwork writes happen before the publication, in batches of about 50 ms
  with a pause between batches. This applies to every catalog writer, not only this
  sync. Only rows that differ are written; `cached_at` is the time of the last change.
- The publication is one short transaction that writes only changed points rows and
  `genesys_points_meta`. A new list changes the revision on every card row.
- Until the publication, readers see the complete old list. A new card from the
  response can show unknown points during this time.
- If the sync stops before the publication, the old list stays active and some card
  data is already current. `genesys_sync_state` records this, so the next start (also
  for an unchanged list) or weekly run writes the rest.
- A sync writes only while no other sync, also in another process, has started to
  write since its request (a generation number in `genesys_sync_state`). So an older
  sync stops before its next batch and does not overwrite newer data. When two
  requests overlap, the first to write wins and the other one fails.

## Scheduling

The production worker starts the shared `createGenesysPointsSync` job at startup,
even when the Discord bot is disabled. The bot also starts the job after login.
Both run immediately and weekly; worker shutdown drains the job before closing the DB.

| Environment variable | Default |
| --- | --- |
| `GENESYS_SYNC_CRON` | `0 6 * * 0` (Sunday 06:00) |
| `GENESYS_SYNC_TIMEZONE` | `UTC` |
| `GENESYS_LIST_EFFECTIVE_DATE` | Date of the matching bundled list (newest `2026-12-04`) |
| `GENESYS_LIST_REVISION` | Bundled verified revision, or previously committed mapping |

The shared job coalesces overlapping ticks, reports failures, retries on the next
cron tick, and exposes `stop()` to drain work before database shutdown.

## Checking a list update

Use Node 22. The read-only checker compares every nonzero value against the copied
Konami name-to-points snapshot and prints spelling differences separately:

```sh
npx tsx packages/shared/src/maintenance/check-genesys-points.ts
```

For a saved full API response, add `--api-snapshot path/to/cardinfo.json`. To check
a newer official table, add `--official path/to/official-name-to-points.json`.
The exit code is nonzero for missing cards, unexpected pointed cards, different
points, malformed data or fetch failure. The two verified spellings are reported
and allowed; other unmatched names appear under missing/unexpected cards.

The checker uses the newest bundled fixture by default.

Konami also shows the full current table at
<https://www.yugioh-card.com/en/genesys/>. Compare it too, because it can differ
from a blog post: on 2026-12-31 it gave Lightning Crash 30, but the Magnificent
Maestros post gives 20. `genesys-official-page-2026-12-31.json` is a copy of that
table. It is not verified until a person adds its hash to `VERIFIED_LISTS`. Give
such an entry a date before the next announced list, so that list can replace it.

Preferred fix (each new set): add the new official cards to a new fixture
`genesys-official-<legal date>.json` (copy the previous one, keep YGOPRODeck's
` - ` spelling; Konami's blog shows it as an en dash), run the checker with
`--official` on that file, and add `{ effectiveDate, hash }` from the printed
revision as the last `VERIFIED_LISTS` entry. Put the Konami source URLs in the
commit message. The effect-tagging `tag` job checks the list before the bridge
rebuild. An unverified list gives a warning and one `needs-info` issue and
defers effect/bridge publication until this fix is on `main`.

Emergency fix without a code change (worker only):
YGOPRODeck does not provide the official effective date. An unfamiliar mapping
therefore fails closed. After the checker succeeds against the new official table,
set **both** `GENESYS_LIST_EFFECTIVE_DATE` to that newer official date and
`GENESYS_LIST_REVISION` to the exact revision printed by the checker. This binds
the first import to the verified values, even if the source is damaged or lags
behind the announcement. Once published, the DB remembers that mapping/date;
further syncs accept it without those overrides. A different mapping at the same
or an older date is rejected. A legitimate reduction of the source card count
requires investigation and a deliberate adjustment of the completeness guard.

## Application DB reader for duel admission

The duel-server's `cards.ts` and `deck-legality.ts` load engine `cards.cdb`; that
file does not contain the application catalog's points. Both operate on
engine identity maps. The duel host supplies
a fresh active-revision points map from the application DB to `inspectDeck`,
including artwork identity bridging. Its column contract matches this sync. Card search and detail responses use that same map, including canonical artwork
points and unknown values. The shared reader also exposes a
reusable adapter without changing engine card types or engine data:

```ts
import { createGenesysPointsReader } from "@yugidraft/shared/services";
import { checkGenesysDeck } from "@yugidraft/shared/duels";

const points = createGenesysPointsReader(applicationDb);
const admissionCards = points.attach(engineIdentityCatalog);
const result = checkGenesysDeck(deck, admissionCards, settings.genesys);
```

`attach()` preserves engine names/types/aliases and normalizes artwork identities
with `canonicalCardCode`. For individual card responses, use
`points.points(codes, engineIdentityCatalog)` and attach each returned value.
`points.list()` exposes the current revision/date/provenance. All readers ignore
rows whose revision differs from active metadata. Reuse the reader across
requests, but attach points again for each admission/query so cron changes are
visible. The service tests exercise this adapter with the shared authoritative
Genesys admission helper, including unknown and stale points.

## Operational limits

An unfamiliar future points mapping needs a verified official date and exact revision
as described above. Earlier engine binaries cannot replay Genesys journals.
