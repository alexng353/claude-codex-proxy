# Hygiene API (for Cairn)

Cairn uses this API to send hygiene proof photos and to read the gate. The gate checks a photo sent here exactly as it checks a photo sent in a chat. When a photo passes, the chat lock opens at once.

## Connection

- **Base URL:** `https://arch.taildf19.ts.net:4720/hygiene/api/v1`. It is reachable only on the tailnet, through Tailscale Serve. Nothing else on the proxy can be reached through that port.
- **Auth:** `Authorization: Bearer <relay device token>`. Use the same token the app uses for the Cairn relay. The proxy checks the token with the relay's `GET /v1/whoami` and caches the result for 5 minutes. Devices with the role `phone`, `admin` or `plate` are allowed. `agent` devices are refused.
- **Errors:** errors are JSON in the form `{"error": "<message>"}`:
  - `400` bad input
  - `401` no token, or an unknown or revoked token
  - `403` agent device
  - `404` not found
  - `413` image larger than 25 MB
  - `503` the relay is unreachable, so the token can't be checked, or the gate is turned off (`POST /proofs` only)
- **Times:** times are ISO 8601 in UTC. Days are `YYYY-MM-DD` in America/Vancouver.

## POST /proofs

Sends one proof photo.

```json
{ "kind": "teeth_morning", "image": "<base64 or data:image/jpeg;base64,...>", "media_type": "image/jpeg", "sent_at": "2026-11-14T18:44:30.000Z" }
```

- **`kind`** is one of:
  - `pantoprazole_morning`: from 05:00, a photo of the blue-cap pantoprazole bottle, once `pantoprazoleStartsAt` is set (since 2026-12-17)
  - `teeth_morning`: from 05:00
  - `weight_morning`: from 05:00, a photo of the bathroom scale's reading, once weigh-ins are enabled
  - `creatine_morning`: from 05:00, a photo of creatine being taken, once `creatineStartsAt` is set
  - `walk_morning`: from 05:00, an outdoor photo, once `walkStartsAt` is set. The first fills `<day>/morning-walk-start`; one checked 15 or more minutes later (by receipt time) fills `<day>/morning-walk`. Sooner is `rejected`
  - `penance` (since 2026-11-03): a photo for the oldest unpaid penance in `open_debts`, judged against its `description`; it fills `penance/<debt id>` and pays it. With none open it is `not_due`. A request can't name which penance; send them oldest first
  - `teeth_night`: from 17:00 that day, or an overdue night requirement from the day before
  - `shower`: any time that day, or an overdue shower requirement from the day before

  The photo can fill only a requirement of the stated kind. The classifier still has to see that kind in the photo.
- **`image`** holds the original file bytes, with EXIF kept if possible. The gate uses EXIF `DateTimeOriginal` (with `OffsetTimeOriginal`), when present, to reject photos taken more than 30 minutes before sending.
- **`sent_at`** (since 2026-11-15, optional): when Alex pressed send, as an ISO time with `Z` or an offset (`2026-11-14T18:44:30.000Z`), or epoch milliseconds as a JSON number. Send it for a proof that waited in a queue while the gate was unreachable: the 30 minutes are then counted up to `sent_at`, not to when the gate got the photo. The gate believes `sent_at` only up to 3 hours before it receives the photo; an earlier one is ignored and the gate's own clock is used, and a later one counts as the moment of receipt. Which requirement the photo fills still goes by receipt time. Anything that is not a time is `400`.
- **`media_type`** is optional and is ignored when `image` is a data URL. The default is `image/jpeg`. HEIC is accepted and stored, but convert to JPEG if you can: the classifier reads JPEG, PNG, WebP and GIF reliably.

A check takes about 5 to 10 seconds. Retrying the same bytes for the same enabled target returns the first verdict without another check. An accepted photo cannot pass for another target. Pantoprazole and creatine submissions return HTTP 400 while their respective start fields are unset.

Response (`200`, also when the photo fails):

```json
{
  "result": "pass",
  "verdict": "accepted",
  "message": "✅ morning teeth (Oct 7) photo accepted.",
  "slot": "2026-10-07/morning-teeth",
  "sha256": "<64 hex>",
  "gate": { "...": "same shape as GET /status" }
}
```

- **`result`** is `pass` or `fail`.
- **`verdict`** is one of:
  - `accepted`: the photo passed and filled a requirement
  - `rejected`: wrong kind, unclear, or not a proof
  - `duplicate`: an exact or near copy of an earlier proof
  - `stale`: the EXIF capture time is too old
  - `unneeded`: a real proof, but nothing of that kind was due
  - `not_due`: nothing of that kind is due right now; the photo was not checked
  - `error`: the classifier failed; send the photo again
- **`message`** is a line you can show the user as it is.

## GET /status

```json
{
  "enabled": true,
  "state": "armed",
  "badge": 1,
  "now": "2026-10-07T12:05:00.000Z",
  "today": "2026-10-07",
  "outstanding": [{ "slot": "2026-10-07/morning-teeth", "kind": "teeth", "label": "morning teeth photo" }],
  "due_today": [{ "slot": "2026-10-07/shower", "kind": "shower", "label": "shower photo (before midnight)" }],
  "bypass": { "count": 0, "active_until": null },
  "delay": { "active": false, "expires_at": null, "count": 0 },
  "moves": [],
  "max_moves_per_day": 2,
  "open_debts": []
}
```

- **`state`:**
  - `armed`: chats are locked
  - `clear`: nothing is locked
  - `bypassed`: locked, but a BYPASS hour is open
  - `disabled`: the kill switch is on
- **`due_today` timing** (additive): each row retains its existing `slot`, `kind`, and `label`, and adds `day` (the slot's date, which can be yesterday), `moved_to` (the latest photo move's ISO time, or null), `locks_at` (the effective photo lock time, including DELAY, or null when it does not lock), and `skip_after` (the move's recorded deadline, or midnight after the moved-to day for older/morning moves; null without a move). Travel-excused rows have no lock time or skip deadline; a moved slot only advertises `skip_after` when it is enforced at its moved-to time, and its item has not stopped by the deadline, matching the move-debt rule. Gym rows use their plan's day; `locks_at` is the upcoming plan's future start-plus-grace deadline, a conservative earliest possible lock. It is null for a listed plan past its deadline (checking Uplifting) or in progress. `moved_to` and `skip_after` describe photo moves only and are always null on gym rows; gym move history remains in top-level `moves`.
- **`clear_until`** is null except when the gate is clear and a pending MOVE or DELAY defers a photo lock. It is `{ "at": "<ISO>", "slots": ["<slot>"], "label": "Clear until 03:00 (night teeth)" }`. `at` is the earliest upcoming photo lock or gym deadline across all plan dates, including an ordinary requirement that locks before the moved one; `slots` names every requirement tied at that time. If any gym plan is in progress, missed within its locking window, or upcoming past its deadline while waiting for failure or fresh evidence, `clear_until` is null, even if that plan is absent from `due_today`. Unresolved or travel-excused gym plans may conservatively suppress the promise until evidence resolves them. This is conditional on the current status (later edits or evidence can change it). A completed or lapsed overnight move is not a future promise. `/hygiene/status` carries the same fields in `dueToday` and `clear_until`.
- **`badge`** (since 2026-11-15) is the number for Cairn's app icon badge: the length of `outstanding` while `state` is `armed`, else 0. A change in it wakes the phone (silent push), so the icon follows the gate without Cairn being opened. A status read that fails should leave the badge as it is.
- **`outstanding`** lists what locks the gate now. Its `kind` is `pantoprazole`, `teeth`, `shower`, `weight`, `creatine`, `walk`, `penance` or `gym`. A `gym` item (slot `gym/<plan id>`, since 2026-11-02) is a planned gym session with no qualifying Uplifting session, for at most 24 h. This API has no gym kind for proofs; a geotagged gym photo counts only when sent in a chat (README, gym sessions).
- **`due_today`** lists what is due later today but does not lock yet, including today's planned gym sessions and one in progress.
- **`travel_day_until`** (since 2026-12-03, only while a travel day covers now) is when the travel day ends (ISO). A travel day follows a zone change of 3 h or more (at most one a week): this morning's photos armed inside it don't lock, but still take their photo. They are listed in `due_today` with `travel day: doesn't lock` in the label.
- **`open_debts`** lists BYPASS uses (and, since 2026-11-05, moves not kept by midnight, or by 04:00 for last night's overdue photos) that the model has not ruled on yet, or penances that are still unpaid: `{ id, at, skipped[], status: "open" | "penance", penance?: { description, setAt }, source: "bypass" | "move" }`. A penance photo is sent as kind `penance` (oldest first) or in a chat.
- **DELAY and BYPASS** are typed as chat messages, not sent through this API. Status reports their counters. The one exception is the app shield's emergency button, below.
- **`moves`** (since 2026-11-05) lists today's MOVE/LATER moves, oldest first: `{ slot, from, to, by, at, deadline? }` (`deadline`, since 2026-11-26, is when an overdue night move must be kept by, 04:00 the morning after; without it, midnight), photo requirements and gym plans (`slot` `gym/<plan id>`; a gym plan's moves by an agent count too). A moved requirement leaves `outstanding` until its new time and shows in `due_today` with `: moved to HH:MM` in its label. Each item moves at most `max_moves_per_day` times a day, whoever moved it; count an item's entries here to show how many are left. Moves are made with `POST /move` (`by` `cairn:<device name>`), typed in a chat (`chat:<thread>`), or by Bubble's `hygiene_move` (`chat:<engine>`, since 2026-12-08; see `POST /move`).

## POST /bypass

Cairn's app shield sends this when Alex taps "Emergency, 15 min", possibly long after the tap (added 2026-11-02).

```json
{ "minutes": 15, "source": "cairn-shield", "at": "2026-11-05T13:58:00.000Z" }
```

- **`minutes`** is a whole number, 1-60. **`source`** is 1-40 letters, digits, `.`, `_` or `-`. **`at`** is the tap time; more than 5 minutes in the future, or more than 24 hours old, is refused (400, final: the phone should not retry it).
- **The window runs from the tap** (`at`, or the receive time if `at` is ahead of it), never from when the report arrives, so a late report cannot grant a fresh window. A longer BYPASS already open is never shortened.
- **Every tap is charged unless the gate can show it was free.** Charged: a debt like BYPASS (the model asks why on Alex's next turn; an unjustified ruling sets a penance), and the gate opens if the window hasn't ended yet (`applied: true`). Free (`applied: false`, `debt_id: null`): a bypass that had already started still covered the tap, or nothing locks the gate now, nothing locked it at the tap as far as the current state shows, and nothing that could have cleared a lock happened after the tap (no proof accepted, penance paid, gym session seen, gym check-in received or DELAY started). A lock that ended on its own (midnight, a stale or failed gym read) still charges. The debt's `skipped` lists the locks at the tap as inferred from the current state (it can over-state, e.g. a penance set later), or `at report: ...` when only the report time shows one. The gate keeps no full history, so it can't replay its state at the tap; when in doubt it charges, and "the shield was stale" is an answer the model can accept. Proof or a BYPASS sent after the tap doesn't make it free.
- **Idempotent on `source` + `at`:** a repeat within 7 days returns the first answer with `duplicate: true`.
- **Response 200:** `{ ok: true, applied, duplicate, until: ISO | null, debt_id: string | null, gate: <same shape as GET /status> }`. `until` is the gate's bypass end when applied (a longer one already open wins), else null. **400** `{error}` for bad input, **401/403** for auth, **503** while the gate is disabled.

## POST /move

Cairn's Hygiene "Move" button: the chat's `MOVE`/`LATER` reply (README, MOVE / LATER), added 2026-11-05. It reschedules a photo requirement, or today's gym plan, to later the same day. It is never a BYPASS: the bypass counter and debts are unchanged.

```json
{ "item": "teeth", "to": "18:30" }
```

- **`item`** is optional. Omitted, `null`, `""` or `"all"` moves every photo requirement that locks now. Otherwise one or more words: `pantoprazole` (or `pill`, only once `pantoprazoleStartsAt` is set), `teeth`, `morning`, `night`, `shower`, `weight`, `creatine`, `walk` (combine to narrow: `"morning teeth"`, `"night teeth"`), or `gym` for today's next gym plan. A named item that does not lock yet (this morning's photos before 05:00) can move too.
- **`to`** is a clock-shaped time on the phone's local day (24-hour `HH:MM`, `6:30pm` or `6pm`), or ISO 8601 with an offset. It must be later than now and than the item's current due time (an open DELAY counts as that time; a gym plan's current start), and before midnight. Last night's overdue shower and night teeth move only to a time before 04:00, and not at all from 04:00; otherwise the error (400) names 04:00.
- **Limits:** each item moves at most `max_moves_per_day` (2) times per local day. Penances and missed gym plans never move; a gym plan with an open Start at the gym never moves, and one that has started moves only before its start-by time (start + grace).
- **A move is a promise.** If the day ends with the moved photo still missing (04:00 for last night's overdue photos, which then leave `outstanding`), and no BYPASS of the moved lock already charged it, the gate charges an open debt (`source: "move"`) on the next status read or gated turn, which the model rules on like a BYPASS.
- **Response 200:** `{ ok: true, message, moved: [{ slot, from, to, by, at }], plan?: <gym plan>, gate: <same shape as GET /status> }`. `message` is a line to show as it is. `by` is `cairn:<device name>`. A gym move returns `moved: []` and the moved `plan`.
- **400** `{error}`: bad input, or the move was refused (another day, a time already past, a third move, nothing movable). The error says why; show it as it is. **401/403** for auth, **503** while the gate is disabled.

Agent devices can't call this route. Bubble makes the same move with its `gym` MCP tool `hygiene_move {item, to, reason}` (2026-12-08), through the local route `POST /hygiene/move` `{item, to, reason, by}`. The body is read the same way (`parseMoveBody`) and the move code is the same, so the time rules, limits, errors and move debt are the same. The tool and the route add three rules:

- Only Bubble's engine passes ("Who is Bubble" below). Any other caller gets `403`, or `503` when Today's database can't be read.
- A reason is required. It is logged to `hygiene-mcp.jsonl` and the journal, not stored on the move.
- The gate must be clear: nothing locks now. While a photo locks, `409` says that photo is Alex's to move. Under an open BYPASS, `409` says the BYPASS is Alex's. Nothing changes in either case. `503` while the gate is disabled.

The move records `by: "chat:<Bubble's engine>"`, and it uses the same per-item counter as Alex's moves.

## Phone wake (proxy to Cairn relay)

The proxy wakes Cairn on the phone when the shield should change, so the Screen Time shield follows the gate without Alex opening the app (`src/phone-wake.ts`, added 2026-11-02).

- **What triggers it:** every 15 s the authority proxy reads its shield signature, `state` from GET /status plus `bypass.active_until`. When that differs from the last one the relay accepted, it sends a wake. Followers never send.
- **The call:** `POST $CAIRN_GATE_WAKE_URL` (default `https://truenas-scale.taildf19.ts.net:8787/v1/gate/wake`) with body `{}` and `Authorization: Bearer <token>`. The token is read at call time from `$CAIRN_GATE_WAKE_TOKEN_FILE` (default `~/.config/cairn/gate-wake.token`). With no file, wakes are off and that is logged once. The push carries nothing; the phone reads GET /status.
- **Answers:** 2xx records the signature as sent. 429 waits `Retry-After` seconds (1-600; anything else counts as a failure). Any other status or no answer backs off 30 s, doubling to 10 min, and retries with the newest signature.
- **Two copies during a handoff** share `phone-wake.json` beside the gate state under a lock, with a 15 s send claim, so only one sends.
- `HYGIENE_PHONE_WAKE=off` turns it off. A failed wake never changes the gate; the phone also refreshes on open and on its own schedule.

## GET /photos?from=YYYY-MM-DD&to=YYYY-MM-DD

Accepted proofs grouped by day, newest day first. This feeds the "photo a day" view. `to` defaults to today and `from` to 29 days before `to`.

```json
{
  "from": "2026-09-08",
  "to": "2026-10-07",
  "days": [
    {
      "day": "2026-10-07",
      "photos": [
        {
          "sha256": "<64 hex>",
          "kind": "teeth",
          "slot": "2026-10-06/night-teeth",
          "at": "2026-10-07T07:37:00.000Z",
          "manual": true,
          "url": "/hygiene/api/v1/photos/<sha256>"
        }
      ]
    }
  ]
}
```

- **`day`** is the day the photo was accepted. **`slot`** is the requirement it filled. A photo sent after midnight for the day before has a `slot` dated the day before.
- **`reading`** appears on weigh-ins: the scale reading the classifier saw, such as `"72.4 kg"`.
- **`manual: true`** marks a proof that was checked by hand and seeded into the gate, not checked by the classifier.
- **Rejected photos** are never stored and never listed.

## GET /photos/{sha256}

Returns the original stored bytes, with EXIF intact, under the matching `content-type`. Send the same bearer auth. The response is `cache-control: private, immutable`, so cache it by hash.

## GET /weight-reviews

Returns `{reviews, pending}` with the same device authentication as `/status`.
Each review contains `sha256`, `day`, `at`, `reading`, `lb`, `file`, `result`, and
`reason`. `file` is the archived photo path on the gate machine; the same photo
is available through `/photos/{sha256}`. `pending` counts undelivered accepted
weigh-ins, including those not yet scanned by the delivery worker.

A passing proof can still need review before its number reaches Cairn. The gate
verdict is independent of delivery. See [Weigh-in delivery](weight-sync.md) for
rules, deployment, and backfill.

### Gate-fault escalation (local operator routes)

`POST /hygiene/debt/:id/resolve` continues to accept existing rulings. New
rulings should include `reasonClass: "other" | "gate_fault"`. A justified
`gate_fault` requires an `item` key and an actionable `fixRef`:

```json
{"verdict":"justified","reasonClass":"gate_fault","reason":"cancel did not stick","item":"morning-walk","fixRef":{"kind":"q","id":"gate-fault-escalation"}}
```

Alternatively use `{"kind":"chat","id":"<Today chat UUID>","eta":"2026-11-05T14:00:00-07:00"}`.
The ETA must be in the future. The queue item or chat task-ledger record must
exist and be open; missing, terminal or unreadable references return HTTP 422
with an `error`. Chat references pin the ledger record selected at ruling time. Supply `task`
(the numeric ledger record) to select one explicitly. Without it, the chat
must have exactly one open ledger record; multiple open records return 422.
Success remains HTTP 200 with `{ok:true,debt}`; the debt includes the reason
class, item and fix reference. Omitted reason classes remain supported for
older callers and stored debts.

A second justified gate fault for the same item within 24 hours suspends it.
The gate owner receives one message through the existing keyed wake sender;
delivery happens outside the gate lock, with the existing retry backoff and
24-hour give-up policy. Permanent delivery failures are not retried. Queue repairs close when their
state is `done` or `cancelled`; chat repairs close when the pinned ledger record
is `cancelled`, or when it is `done` and has a receipt. Unavailable repair stores keep the
suspension active. The wake timer and phone status reads persist closed repairs.
Both `/hygiene/status` and the authenticated `/hygiene/api/v1/status` include
`suspensions` (active entries with `item`, `at`, `debtId`, `fixRef`, and optional
`notificationQueuedAt`) and `cancellations` (item keys mapped to `{at,reason}`).
This exposes suspension data to Cairn; displaying a dedicated suspension banner
requires a Cairn client change.

`POST /hygiene/items/:item/cancel` with `{"reason":"no longer required"}`
cancels a recurring item immediately and returns HTTP 200
`{ok:true,item,at,reason}`. Repeating a cancellation preserves its original time.
Keys: `morning-teeth`, `night-teeth`, `shower`, `morning-weight`,
`morning-creatine`, `morning-walk`, and `morning-pantoprazole` once `pantoprazoleStartsAt` is set. Unknown keys return 404; a missing reason
returns 422. Cancellation removes existing and future lock text and proof slots;
old bypass debts remain available for explicit resolution. There is no resume
endpoint in this change. Gym's deliberate late-cancel rule is unchanged.

### Skips (Nov 10)

A skip excuses one requirement: a gym plan (status `skipped`, never a miss, never
locks, before or after its start) or one day's photo. Skips come from an agent's
judgement, never from a keyword Alex types to the gate.

- A justified ruling (`/hygiene/debt/:id/resolve` or `/revise`) skips the gym plans the
  bypass covered (a `gate_fault` ruling: only its faulty item). Photos stay due unless
  the ruling adds `"skip":true` (every covered item) or a list of item keys; `"skip":false`
  skips nothing. Only what the BYPASS captured as locking is skipped (a move debt: its
  `moveSlot`); an Emergency-tap debt, whose items are inferred, skips nothing by ruling
  (use `/hygiene/skip`). The debt records `skippedItems`; the response lists `notSkipped`
  and, since Dec 1, `notSkippedWhy`: for each item it left,
  `{reason, detail, skipTarget?}`. `reason` is `shield-debt` (an Emergency-tap debt;
  `skipTarget` is the slot the item names at the tap, to pass to `/hygiene/skip`, and is
  absent unless that slot locks now: a shield debt's items have no day and may come from
  the report, so otherwise read the locking slot from `/hygiene/status`), `not-covered`
  (the debt did not capture the item as locking, or no slot could be named for it),
  `already-done` (the slot is already done), or `skip-failed` (`detail` has the error; no
  `skipTarget`, since `/hygiene/skip` would fail the same way).
  `notSkipped` alone does not mean the skip list was ignored: read `notSkippedWhy`.
- A penance slot `penance/<debt id>` names its debt: the id is everything after
  `penance/` (`penance/bedtime-1795801383756-52` is debt `bedtime-1795801383756-52`,
  not the bypass number). To lift a penance, revise that debt
  (`POST /hygiene/debt/<debt id>/revise` `{"verdict":"justified","reason"}`, within 12 h of
  its ruling). Since Nov 28, a justified ruling (`resolve` or `revise`) on a BYPASS that
  covered the penance also retires it when it adds `"skip":true` or lists `penance/<debt id>`:
  the penance debt becomes `justified`, its old verdict goes to `history`, and the ruled
  debt records `retiredPenances`. Without skip the penance stays due and locks again when
  the bypass ends. A shield (Emergency-tap) or move debt retires none.
- `POST /hygiene/skip` `{target, by, reason}` skips ahead of time or after the fact.
  `target` is `gym/<plan id>` or `YYYY-MM-DD/<item>` (the keys above, from yesterday
  to 31 days ahead). `POST /hygiene/unskip` `{target, by}` undoes it. Penances never
  skip. Also `POST /hygiene/gym/plans/:id/skip|unskip`, MCP `gym_plan_skip`, and
  `scripts/gym.ts skip ID --reason TEXT`.
- MCP (the `gym` server, `src/hygiene-mcp.ts`, Nov 20): `hygiene_status` (today's
  items in the gate's local day, what locks now, skips, bypass count, open debt
  count; never BYPASS words), `hygiene_skip {target | item, reason}` and
  `hygiene_unskip {target | item}`. `item` means today in the gate's day; a blank
  reason is refused before any request. `by` is `chat:<codex thread id>` from the
  call's `_meta.threadId` (Codex stamps it), else `<GYM_BY> (unattributed)`. These
  tools reach only `GET /hygiene/status` and `POST /hygiene/skip|unskip`; every call
  is logged to `$PROXY_STATE_DIR/hygiene-mcp.jsonl`.
  The same server also has Bubble's `hygiene_move {item, to, reason}` (Dec 8; see
  `POST /move`). It reaches only `POST /hygiene/move`.
- `/hygiene/status` and `/hygiene/api/v1/status` include `skips`: entries from
  yesterday on with `target`, `day`, `item` (`gym/<id>` for plans), `at`, `by`,
  `reason` and optional `debtId`. Gym plans in `/hygiene/gym` show `skipped`.
- A skip after an Emergency tap counts as a change since the tap, so the tap is charged.

The authority reads `~/.local/state/today-ops/queue.sqlite` and
`~/.local/state/today/daemon.sqlite` in read-only mode. Operators may override
these locations with `HYGIENE_QUEUE_DB` and `HYGIENE_TASK_DB`.

Shield reports mark their inferred item lists with `itemsComplete:false`;
an operator may identify a valid fault item missing from that partial list.
A terminal chat record without a receipt cannot be attached to a new ruling;
an already attached `done` repair stays suspended until that receipt exists.
Status exposes `repairStatus:"awaiting_receipt"` and one additional keyed owner
notice requests the missing receipt. Cancelled chat records close without a receipt.

Recurring slots that first arm within a suspension window remain unenforced
after the repair closes; previously armed slots can resume. Ordinary leniency
revisions use `reasonClass:"other"` and preserve the previous classification in
the debt history, rather than inheriting an untracked fault classification.

## Bedtime exceptions

Cairn owns its bedtime schedule, app selection and enabled setting. No server
registration is needed. Bedtime grants never open or arm the hygiene gate. Keep
sending `X-Device-Time-Zone` on status reads. The existing gate-wake push prompts
another status read when a bedtime grant starts, changes or expires.

`GET /status` adds optional `bedtime_unlock_until`, an ISO UTC timestamp. It is
omitted when there is no active grant. During its local bedtime schedule, the
phone stays shielded unless it has an unexpired grant or its own emergency tap.
The phone must schedule expiry locally; push delivery is not guaranteed.

### POST /bedtime/free

Phone-authenticated `{ "id": "stable-request-id" }` grants one free 15-minute
bedtime unlock per local calendar day. The gate uses its phone-zone history and
system tzdata. `bedtime_free` in status contains `available`, `day`, `zone`, and
`used_at` when used; `bedtime_unlock_until` carries the existing grant.

This writes a receipt (`id`, authenticated `by`, `at`, `until`, `zone`, `day`) in
`bedtime.freeUnlocks`, with no debt, bypass count, Bubble ruling, hygiene unlock,
or adult-filter pause. Retrying the same caller/id returns the original receipt
without extending it, even after expiry. A different request that day returns
409; the existing paid BYPASS path is unchanged. An active bedtime grant also
returns 409 without consuming the allowance.

A grant straddling midnight belongs to its start day. After a zone change, a
receipt consumes the allowance if its recorded calendar date matches today or
its start falls within today's interval in the new zone. It also remains spent
until the day it started has ended in its original zone. Moving the clock's zone
therefore cannot restore a free unlock within the same day. The additional
origin-day hold lasts less than 24 hours, bounded by the origin midnight; the
existing destination-date checks still apply after that.

Cairn installs an independent DeviceActivity expiry before lifting shields. Its
existing schedule rounds up to the next minute, so actual re-lock can trail the
proxy expiry by less than a minute plus iOS callback delivery time. The proxy
already considers the grant expired in that tail, and the free allowance stays
used. Physical-device delivery while the app is killed requires device testing.

### POST /bedtime/request

```json
{ "id": "<new UUID>", "reason": "I need to call a taxi" }
```

`id` is 1–80 letters, digits, `.`, `_`, `:`, or `-`. The trimmed reason is 1–1000
characters. A successful response is:

```json
{ "ok": true, "id": "<UUID>", "status": "pending", "duplicate": false, "message": "Request sent to Bubble. Waiting for permission.", "gate": {} }
```

`gate` has the same shape as status. Acceptance grants nothing. The proxy saves
the request and wakes Bubble with its id and reason. Repeating the id and reason
returns the stored request with `duplicate: true`; changing its reason is `409`.
Request receipts are retained for idempotency; an old id never becomes a fresh request.
Use a new id for a new request. Status is `pending`, `approved`, `denied`, or
`expired`. A pending request expires after 15 minutes; a later approval is refused.

Bubble's `gym` MCP server supplies `bedtime_unlock_approve` and
`bedtime_unlock_deny`, each taking `{id, reason}`. Only Bubble may use them (see
"Who is Bubble" below). They use local administrative proxy routes, protected
by the existing proxy API key when configured; these routes are not exposed by
Tailscale Serve or the Cairn API. As with the rest of the gate, local shell and
proxy administrator access are trusted, not a sandbox against other local agents.

#### Who is Bubble

Codex stamps each MCP call's `_meta.threadId` with the calling chat's engine
(Codex) thread id, and the tools send it on as `by: "chat:<engine>"`. Today
replaces Bubble's engine whenever it refreshes Bubble's memory, so the tool and
then the route resolve the engine through Today's database (`engine_bindings` and
`threads`, `TODAY_DB_PATH`) and pass it only when it belongs to Bubble's Today
thread `0b7c3073-04a4-404f-87d1-50e7f6359ba1`, which is not archived
(`src/hygiene-bubble.ts`). Records keep `chat:<engine>`. A literal
`chat:<Bubble's Today id>` is not an engine and is refused (`403`), as are an
unbound engine, another chat's or an archived chat's engine, and a malformed or
missing stamp. When Today's database can't be read the call is refused and says
so (`503` at the route). Bubble runs on Forge; on another machine no engine
resolves to Bubble, so these tools refuse there. This covers the bedtime
decisions, `screen_time_change_approve|deny`, `screen_time_set`,
`screen_time_passcode_reset`, `screen_time_pause` and `hygiene_move`.

Approval opens 15 minutes from the decision and records an open bypass debt with
item label `bedtime`, plus the decision's reason and caller. Denial opens nothing.
Repeating a decision is idempotent, including after its grant expires; reversing
one is `409`. A new approval can extend the current grant to now plus 15 minutes,
never add 15 minutes to its existing end. Bedtime debts cannot excuse or suspend
hygiene items through a fault ruling. Their usual justified/unjustified rulings
and penance remain available.

### POST /bedtime/bypass

```json
{ "phrase": "BYPASS" }
```

A bare `BYPASS` or incorrect words return `200` with
`{ok:true, granted:false, message:"Type BYPASS <three words> ...", gate:{...}}`.
Display `message`. Submit the complete phrase, including `BYPASS`, to grant 15
minutes and record a bypass debt. That response has `granted:true` and the expiry
in `gate.bedtime_unlock_until`. Poll status to apply it. An active grant returns
its original expiry without another charge or extension. The bedtime challenge
uses the existing three-word mechanism but has its own lifecycle, separate from
the hygiene challenge. Words are not exposed in status or agent tools.

### Offline emergency taps

Use the existing `POST /bypass` journal with `source: "cairn-bedtime"` while bedtime
is actively shielding. Preserve the source and original `at` on retry. This source
always counts, even when hygiene is clear or bypassed. The window is capped at 15
minutes from the original tap (`minutes` still accepts the existing 1–60 range).
A late report records the count and debt but opens no fresh window. Duplicate
source/time reports return their original result and never charge again. Existing
24-hour report age and 5-minute clock-skew bounds still apply; a permitted future
tap is anchored to receipt time. Other journal sources keep their prior behavior.

All bedtime mutations return `503` while the gate's terminal kill switch is set.
Existing clients can ignore the added status field; old proxy copies preserve the
optional stored bedtime state but cannot serve the new endpoints. Deploy the proxy
before enabling bedtime in Cairn.

## Screen Time diagnostics

`POST /screen-time/status` accepts this config-only report using the usual Cairn
bearer token. Every field is required, including fields whose value may be null.

```json
{
  "version": 1,
  "build": "123",
  "reported_at": "2026-11-24T10:00:00Z",
  "authorization": "approved",
  "time_zone": "Asia/Jakarta",
  "bedtime_enabled": true,
  "late_start_minute": 1380,
  "full_start_minute": 0,
  "wake_minute": 420,
  "late_app_count": 2,
  "late_category_count": 0,
  "late_web_count": 0,
  "allowlist_app_count": 1,
  "allowlist_category_count": 0,
  "allowlist_web_count": 0,
  "scheduled_at": null,
  "adult_filter_enabled": true,
  "adult_filter_applied": true,
  "adult_filter_unlock_until": null
}
```

Bodies are limited to 4096 bytes, including whitespace (`413` when exceeded).
Unknown fields, including client identity, are rejected with `400`; app names,
tokens, URLs and browsing data have no accepted fields. `build` is at most 64
characters; `time_zone` is a recognized IANA zone, at most 64 characters.
`authorization` is `approved`, `denied` or `notDetermined`. Minutes are integers
0–1439 and counts are integers 0–10000. All enabled/applied fields are booleans.
Timestamps are zoned ISO datetimes; `scheduled_at` and the reported unlock may
be null. Success is `200 {"ok":true}`.

The server stamps `device_id` from authentication and `received_at` from its
clock. Each device has only its latest received report, with no history.
`GET /hygiene/status` and the read-only `hygiene_status` MCP tool expose the most
recently received device report as `screen_time`, or null before any report.
`stale` is true when its server receipt is more than 24 hours old. Phone-reported
times are diagnostic, including the unlock field: they never create a grant,
change the hygiene zone or affect enforcement. Telemetry remains available when
the hygiene kill switch is set. Cairn tolerates unavailable telemetry and keeps
its own enforcement unchanged.

## Adult-filter bypass

`POST /adult-filter/bypass {"phrase":"BYPASS"}` returns the same challenge flow
as bedtime: `200 {ok:true, granted:false, message, gate}`. Correctly submitting
the complete phrase grants 15 minutes and returns `granted:true`. Its phrase and
expiry are independent of bedtime and hygiene. Repeating a request while the
grant is active returns the original expiry and does not charge or extend it.
There is no adult-filter request, approval, denial or agent grant tool.

From 00:00 until the morning unlock on the phone's wall clock, no pause is granted.
The clock is the zone (`time_zone`) and wake time (`wake_minute`) of the latest
Screen Time report, read by wall clock, so a DST change moves the instants and not
the rule. In that window the route returns `200 {ok:true, granted:false, message:
"Adult sites stay blocked until 07:00."}` and mints no phrase, counts no bypass and
adds no debt. A pause granted before 00:00 ends at 00:00, and a stored grant that
runs past 00:00 is reported only up to 00:00 and not at all after it. With no
report or no known zone the proxy fails closed: every request is refused. LATER's
01:00 cap and the 00:00 whole-phone lock are separate and unchanged.

This is an approved settings change, recorded here because the settings-lock log
holds only Cairn's own fields. Alex, 2026-11-29 19:55 WIB: "can you have it block
adult sites past midnight then?"; Bubble approved it. Before: a 15-minute pause at
any hour. After: none from 00:00 to the morning unlock (07:00 at wake 420), and
earlier pauses end at 00:00.

The authoritative optional `adult_filter_unlock_until` appears in phone status,
local status and every embedded phone `gate` response only while unexpired. A
change or expiry triggers the existing phone wake mechanism. Cairn must also
schedule expiry locally. Bedtime grants, Bubble approvals, hygiene bypasses and
reported telemetry cannot open the adult filter. An adult-filter grant cannot
open bedtime or hygiene.

Each successful grant increments the shared bypass count/history and creates an
open debt with `kind: "adult-filter"`, also shown in open-debt status. Such debts
can receive ordinary justified/unjustified rulings and penance, but cannot excuse
or suspend hygiene items. The existing public debt `source` retains its meaning.
The adult-filter bypass remains available and counted when the hygiene kill switch
is set; its active grant still appears in status. Bedtime behavior is unchanged.

## Screen Time settings lock

Cairn keeps Settings > Bedtime · Screen Time and Gate · Screen Time read-only
(Alex, Nov 29 WIB). The locked fields are `bedtime_enabled`, `wake_minute`,
`adult_filter_enabled`, `gate_enabled` and the three app picks `late_apps`,
`bedtime_allowlist` and `gate_keeps`. A change is a Bubble-approved request, a
change Bubble makes here, or an offline passcode use that the phone reports
later. None of these grants a bedtime unlock, opens the hygiene gate, pauses the
adult filter or counts as a bypass. The adult filter's switch turns it off and on
like the other switches (Alex, 01:09 MST Dec 6: "I want to disable the screen time
locks we've set up in cairn"). Before that change it could only be turned on.
Turning it off is not a pause: the phone removes its enable-once marker and clears
the filter until the switch is turned on again. A 15-minute pause is still only the
counted BYPASS above. A Cairn build from before the off switch drops an approved
adult-filter turn-off silently: it never takes it as a grant, so it reports no
result, the change just expires after 24 hours, and nothing wakes Bubble. Install
the new build first, then send the turn-off, and confirm it by `phone: applied` in
`screen_time_lock_status` and `adult_filter_enabled: false` in the phone's next
Screen Time report.
Code: `src/hygiene-settings-lock.ts`.

`GET /status` adds `screen_time_lock`:

```json
{ "version": 1,
  "passcode": { "kdf": "pbkdf2-sha256", "iterations": 600000, "digits": 10, "salt": "<b64>", "hash": "<b64, 32 bytes>", "generation": 1 },
  "reset_generation": 0,
  "changes": [{ "id": "<id>", "source": "request", "field": "wake_minute", "before": 420, "after": 570, "expires_at": "<ISO>" }],
  "requests": [{ "id": "<id>", "status": "approved" }] }
```

`passcode` is null until it is provisioned, and for a device whose role is not
`phone`: only phones check codes. `changes` lists the approved changes
that the phone has not applied and that are not yet expired. `requests` lists the
phone's last 20 requests. A status is `pending`, `approved`, `denied`, `expired`,
`superseded`, `applied`, `stale` or `failed`. Older Cairn builds ignore the field.
A new approval changes the phone-wake signature, so Cairn gets a silent push.
The local `GET /hygiene/status` does not carry this field.

### POST /screen-time/change

`{ "id": "<new UUID>", "reason": "...", "change": { "field": "wake_minute", "before": 420, "after": 570 } }`

This uses the same contract as `POST /bedtime/request`. The id has the same
format, the reason is 1–1000 characters, and the proxy saves the request and
wakes Bubble with its id, its change and the reason. A replay of the same id,
reason and change is a duplicate. A replay that differs is `409`. A request
expires after 15 minutes. The body is limited to 4 KiB and no other keys are
accepted. For a switch or the wake time, `before` must be the phone's current
value. For an app pick, `before` is null and `after` is `"pick"`: an approval
lets Alex open that picker once. A change to the same value is `400`. At most
20 requests can wait at once (`429`).

Bubble decides with `screen_time_change_approve` or `screen_time_change_deny`
`{id, reason}`. Only Bubble can use them ("Who is Bubble" above), through the local
routes `POST /hygiene/screen-time/change/approve|deny`. Those routes refuse any
`by` other than Bubble. An approval is valid for 15 minutes from the decision. A
repeated decision is idempotent; a reversed one is `409`. A newer approval for
the same field supersedes an older one that the phone has not applied.

### Bubble changes from the proxy

`screen_time_set {field, value, reason}` (local route `POST /hygiene/screen-time/set`)
is Bubble only. It takes `true`/`false` for a switch (the adult filter takes only
`true` before Dec 6), 15–1365 for `wake_minute`, or `"pick"` for an app pick. Picks are opaque
tokens that only the phone can make, so Bubble can only open the picker for Alex.
The change appears in `changes` with `source: "bubble"`, an id
`bubble-<random UUID>` and `before: null` for
24 hours. The phone applies it the next time Cairn is in the foreground or does a
background refresh.

### Pausing every lock

Alex, 01:09 MST Dec 6: "I want to disable the screen time locks we've set up in
cairn. It's too much change ... all at once." Bubble pauses them with
`screen_time_pause {paused, reason}` (local route `POST /hygiene/screen-time/pause`,
Bubble only, `403` for any other `by`; it also works under the kill switch). The
pause is saved in gate state as `screenTimePause {paused, at, by, reason, history}`
and shown first in `screen_time_lock_status`. Repeating the current setting
changes nothing (`duplicate: true`). Code: `src/hygiene-pause.ts`.

While paused:

- Bedtime BYPASS, the `cairn-bedtime` shield Emergency, a bedtime request Bubble
  approves, and the adult-filter BYPASS each grant 15 minutes with no phrase, no
  bypass count and no debt; the reply says the locks are paused. The shield tap
  returns `debt_id: null`.
- The adult filter's 00:00-to-wake window is not paused: Cairn enforces it on the
  phone until the filter's off switch reaches it. In the window (or with no phone
  clock) the adult BYPASS is refused as before, and the reply adds that the locks
  are paused, that it counts nothing, and that the phone keeps the block until the
  off switch lands. A grant before 00:00 still ends at 00:00.
- The free bedtime unlock grants 15 minutes and is not spent.
- `screen_time_set` and `screen_time_change_approve` refuse `bedtime_enabled`,
  `gate_enabled` or `adult_filter_enabled` -> `true` (`409`). Turning a switch off,
  the wake time, app picks and denials work as before. Pausing marks an approved
  turn-on as `superseded`, so it leaves `changes`. A Cairn build with the off
  switch also drops a turn-on it took but has not applied once a newer status no
  longer lists it; an older build may still apply one it already took.

The pause changes no setting on the phone: Bubble turns each lock off with
`screen_time_set`, and the picks and wake time stay, so one switch restores each
lock once the pause is lifted. The hygiene photo gate, its shield taps, bypasses
and debts, and the model-router gate are not paused. The offline passcode is
Alex's own channel and stays allowed while paused: a passcode session can turn a
switch back on, and the use is reported to Bubble as before.

### POST /screen-time/change/result

`{ "id": "...", "result": "applied" | "stale" | "failed", "before"?: v, "after"?: v, "error"?: "..." }`

The phone reports what it did with an approved change. Only an approved change
takes a result. A late report for a change that expired, or that a newer change
superseded, after the phone applied it is accepted. A request's result must come
from the device that asked; a Bubble change's from a device with the role
`phone` (`403` otherwise). An `error` over 200 characters is cut to 200.
Repeating the same result is idempotent; a different one is `409`.
`stale` means that the phone's value no longer matched `before`, so nothing
changed. A `stale` or `failed` result wakes Bubble.

### Offline passcode

The proxy stores only `{kdf, iterations, digits, salt, hash}`, with `digits`
exactly 10 and `iterations` from 600000 to 10000000; the phone refuses anything
weaker, too.
`scripts/screen-time-passcode-provision.ts` sets them through the local route
`POST /hygiene/screen-time/passcode`. No MCP tool reaches that route. A re-post
of the same hash returns the same `generation`; a new hash increments it. The
plaintext is saved only to Alex's 1Password (Private vault), in an item titled
`Cairn Screen Time passcode <date> <salt fingerprint>`. The fingerprint is the
first 8 hex digits of SHA-256 over the base64 salt; Bubble's notice and
`screen_time_lock_status` show it too, so the two can be matched. The script
pipes the item to `op item create --vault Private -` on stdin, and posts the hash
only after op exits 0. If op's outcome is unknown (a timeout, or ssh lost the
link, including an ssh failure before op seems to have started), it keeps the
hash as unconfirmed and sends it only with
`--retry --item-exists`. The phone checks codes offline. It persists its failure count and
measures the wait between tries on a monotonic clock, so a relaunch or a clock
rollback does not reset either. After 10 failed tries the passcode is off until
Bubble runs `screen_time_passcode_reset {reason}`, which increments
`reset_generation`. A new passcode does not clear the phone's failures.

`POST /screen-time/passcode-uses {"uses": [...]}` (1–50 uses, 256 KiB; Cairn keeps a
report under 48 KiB) reports every passcode event:
`{id, at, outcome: "unlocked" | "failed" | "locked_out" | "access_revoked", failures, build?, changes: [{field, before, after}]}`.
`access_revoked` is not a passcode use: Screen Time access was turned off in iOS, and
its changes are what Cairn cleared because of it. A value the phone couldn't read is
`"unreadable"`.
A value is a switch, an integer, or a summary of at most 80 characters such as
`"2 apps, 0 sites (a1b2c3)"`, where the hex is a short digest of the opaque
selection. The proxy stores each id once, wakes Bubble with the diff of the new
uses, and returns `acknowledged` with every id received. A use that does not
parse (an unknown key or field, a bad value) but has a valid id is not stored as a
use: it is listed in `rejected` and acknowledged so that the phone stops sending it.
Its report keys (never an unknown key's value) are kept, cut to 2,000 characters, in
`rejectedUses` and quoted to Bubble once per id. A body with no valid use and no valid
id is `400`; entries without a valid id are counted in the notice.

The hygiene kill switch refuses new change requests (`503`). Results and
passcode uses are still recorded, and their notices to Bubble still go and are
retried; the gate's other wakes stay paused.

`screen_time_lock_status` gives Bubble the requests, decisions, results and uses,
and says whether a passcode is set. It never returns the salt or the hash.
`GET /hygiene/screen-time/lock` is the same view.

### Builds without the lock

A Screen Time report can carry the optional `settings_lock: true`. Older builds
omit it, and their reports are accepted unchanged. If a device that reported
`settings_lock: true` sends a report without it, Bubble is woken once: the phone
now runs an older build that has no lock.

Deploy order: proxy first. A proxy without this change rejects the new Cairn's
Screen Time report (unknown key `settings_lock`, `400`) and answers `404` on the
lock routes. Cairn then keeps its lock but cannot send requests or reports.

## Native admission (Today daemon, dhg3)

These routes are for the Today daemon, not Cairn. The daemon asks the gate about
each Antigravity message before it writes the message to the agent. Nothing calls
them until the daemon's switch is on (dhg3 M7); until then they change nothing.

Every route is under `/native/v1/` on the proxy's own port. The checks are the
same as for the other native routes: a loopback peer, `Host` set to
`127.0.0.1:$PORT` or `localhost:$PORT`, no `Origin`, `Authorization: Bearer
$HYGIENE_GATE_KEY` (`401` without it, or when no key is set) and a JSON body on
writes. When `HYGIENE_GATE_KEY` is present in the environment, it wins
exclusively for these routes (empty or whitespace-only fails closed without
falling back); when `HYGIENE_GATE_KEY` is unset, these routes fall back to
`PROXY_API_KEY`. `HYGIENE_GATE_KEY` authorizes no other route. The routes answer
even without `PROXY_NATIVE_ENGINE`.

| Route | Body | Answer |
|---|---|---|
| `GET capabilities` | none | `{admit:4, permit:3, probe:1, journal:3, notes:4, plate:3, dthreadRelayThread}` |
| `PUT admit/image/<sha256>` | the image bytes, `application/octet-stream` | `{ok:true}`; `400` malformed, `413` over 20 MB, `422` not an image or a sha mismatch. Kept 7 days; a repeat is a no-op |
| `POST admit` | `{thread, engineThread, dispatch, generation, epoch, origin, human:{text, images:[{part, sha256}]}, sentAtMs?, reconcile:[], previous?}` | `200 {outcome:"decision", action, held, text?, gate, parts, notes, plate?}`, or `{outcome}` for `not_human`, `state_outage`, `superseded`, `authority_unreachable`, `authority_unknown`; `admission_refused` with `400/413/422`; `500` when the decision's save threw (the outcome is unknown) |
| `POST admit/notes/release` | `{thread, evalId}` | `{ok:true, notes}`: deletes the notes this `evalId` owns that are not delivered |
| `POST admit/delivered` | `{thread, evalId}` | `{ok:true, notes}`: marks them delivered |
| `POST admit/plate/commit` | `{thread, evalId}` | `{status: committed \| already \| released}` |
| `POST admit/plate/release` | `{thread, evalId}` | `{status: released \| already \| committed}` |
| `POST admit/permit` | `{kind: release \| lookup, thread?, epoch?, members:[{evalId, outageForward?}], shas}` | `{ok:true, permit, withheld, gate}` or `{ok:false, reason: busy \| refresh \| armed \| boundary \| no_row, gate?, retryAtMs?}` |
| `POST admit/permit/commit`, `admit/permit/abort` | `{permit}` | `{ok}`: closes the permit |
| `POST admit/probe` | `{}` | `{busy, gate}` |

`gate` is `{armed, clearUntilMs, authorityNowMs}`. A release permit refuses
`no_row` for any member without a forward row in the gate's journal, and for any
`outageForward` member. A permit stays open for at most 20 s (G) from its grant.

Release and delivered are idempotent, and so are plate commit and release. A
`503` means the store could not answer; the daemon's outbox retries it.

### On a follower (Arch)

A follower (`HYGIENE_GATE_REMOTE` set) keeps no gate state. It forwards admit,
image, notes release, delivered, permit, commit, abort, probe and the gate fields
of capabilities to the same `/native/v1/...` route on the authority. Each hop
sends the bearer, `x-hygiene-gate-hop: 1`, `x-hygiene-gate-machine: <this
machine>` and the authority's native `Host`. The authority's answer is passed
through unchanged, including its status.

Design-r5 §15.2 names `/hygiene/admit/*` as the hop target. The hop goes to the
authority's own `/native/v1/...` routes instead: they are the same handlers with
the same loopback and bearer checks, so the authority needs no second route.

When the authority does not answer, the follower types the failure:

- connect refused or no route: `authority_unreachable` (the outage rule);
- a timeout, a reset after sending, or anything else: `authority_unknown`.

Admit answers `200 {outcome}` with that value, permit and probe answer
`200 {ok:false, reason}`, and the other routes answer `503 {error, reason}`.

Plate is the chat machine's own: plate commit and release never hop. A
follower's capabilities take `plate` locally. When the authority is down, a
follower answers only `{plate:3}`, so a daemon there cannot enable. A hop that
reaches another follower answers `508`.

### Release hints

An Antigravity message the gate holds is kept in `hygiene-daemon-held.json`,
apart from the Codex holds in `hygiene-held.json`. Legacy releases and wake
flushes never touch it. When the gate is open, the proxy hints each chat that has
such holds, on that chat's machine:

```
today-daemon gate-release --socket /run/user/<uid>/today/daemon.sock -- <thread>
```

On another machine the same command runs over ssh. The hint carries no text. It
only schedules the daemon's own re-admission, which releases nothing unless the
gate admits the message. Hints are coalesced per chat: a chat is hinted again
when its set of holds changes or after 5 minutes. A lost hint costs only time
(the daemon also probes every 5 minutes). The daemon's `gate-release`
subcommand (M7) must accept exactly this argument shape.

### Rollback below proxy v1

A proxy copy older than these routes (v0) ignores permits. Before any v0 copy
serves:

1. turn the daemon switch off on every daemon (the barrier settles agy chats);
2. `touch ~/.local/state/proxy-handoff/hold-proxy`;
3. wait until `hygiene-permits.json` has no open permit and no live marker (at
   most G + 2 s after the last request);
4. then roll back.

The daemons see the capability lost and request nothing further. Before any
daemon has ever turned the switch on, a plain revert is enough.

What a rollback leaves on disk, and why v0 reads it unchanged:

- Legacy held entries (`hygiene-held.json`) may carry `shadowed: true` (a hold
  born under an older note's `@at` name, so an `@at` cover never matches it).
  v0 keeps unknown fields when it rewrites the store and ignores this one, so
  such a hold is decided by v0's own cover rule again.
- `plate-activity.sqlite`'s `blocks` table keeps five added columns: `owner`,
  `owner_until`, `renders`, `status` and `from_id`. v0 names its columns in
  every query, so it never reads them, and its own inserts leave them NULL.
  v0 treats an uncommitted `cm:` row like any other uncommitted block: its next
  render for a newer message deletes it, and committed ones age out with the
  rest of the table. No daemon renders plate once the switch is off.
