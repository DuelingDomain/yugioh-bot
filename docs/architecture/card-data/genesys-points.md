# Genesys points sync

`createCardCatalogService(db).syncGenesysPoints()` downloads the complete **TCG**
YGOPRODeck response from `format=genesys&misc=yes`. It validates before writing,
atomically publishes points, their revision, `genesys_points_meta` and new or
moved artworks, and then caches the other card data. Ordinary catalog refreshes preserve points. A missing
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
lock, so no sync step can hold it for long. A sync has two steps:

1. **Publication**, one short transaction. It adds new cards and artworks, moves
   artworks to another card family, and writes changed points rows and
   `genesys_points_meta`. All checks run inside it against the current rows. A
   rejected list changes no family and no points. The sync finds the family
   changes before the lock, and finds them again inside it when a card row changed.
2. **Card data** (names, text, sets, images), in batches of about 50 ms with a
   pause between batches. This step does not change a family or a point value. It
   leaves a card alone when its family changed after the publication. Only rows
   that differ are written; `cached_at` is the time of the last change.

Before the first list (a new database), no points are live. Cards of families that
the catalog does not have are then added in batches before the publication, and
stay if that publication is rejected.

`genesys_sync_state` controls two syncs that overlap, also in two processes:

- It counts publications. A sync publishes only if no other sync published since
  its request, and writes its batches only until another sync publishes. So an
  older request does not replace newer data. The publication also rejects a list
  that is older than the active one.
- The sync cannot tell the age of card data in a response with the active list.
  A later request that receives old card data from the source writes that data.
- If a sync stops after its publication, the next start (also for an unchanged
  list) or weekly run writes the rest of the card data.

### Card families and points

A code can be a passcode, an artwork, an engine main or a stored parent. Each rule
about points first finds the family of the code: the engine main when the engine
knows the code, else the engine main of its stored parent.

- An ordinary card lookup (also in short batches) does not join two cards that
  the list has as two. Only a publication does that.
- When the engine, or the response, shows that a new main is the same card, the
  whole family moves to it and keeps its points. A lookup that may write nothing
  still returns the stored card.
- In a sync, a stored artwork link does not join two cards of the list. Stored
  families that the list has as one card join.
- Each passcode in the list gets points, also one without an image of its own.

The publication rejects a list with fewer cards than the active one. Two stored
families count as one card only when the engine proves it: it has one original
card for both (by code, or by the stored name for a code that it does not know).
How the new list groups them is not proof. So a split family does not block later
lists, and a wrong response cannot lower the minimum.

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
