# push-relay

A small Express service that sits between your backend and your users' phones.
Other services publish domain events (`order.shipped`, `message.created`, ...) to a
Google Cloud Pub/Sub topic; a **push subscription** delivers them here; push-relay
turns each event into Expo push notifications for every device the user has, sends
them in batches, follows up on receipts, and cleans out dead tokens.

It comes with a small React dashboard for registering fake devices, publishing
events and watching deliveries move through `queued → sent → delivered / failed`.

> **Everything runs offline by default.** Without credentials, push-relay talks to a
> **fake** Expo push service (`server/fakeExpo.ts`) that answers with the real
> request/response shapes but delivers nothing. No numbers in this README come from
> real devices.

```
 other services ──publish──▶ Pub/Sub topic ──push subscription──▶ POST /pubsub/push
                                                                      │  (idempotent on messageId)
 mobile app ──POST /v1/devices──▶ devices ◀───── fan-out ──────────── events
                                     │
                         worker: dispatchDue()  ──POST /push/send (≤100)──────▶ Expo
                                 checkReceipts() ──POST /push/getReceipts (≤1000)──▶ Expo
```

## Run it

Node 22.18+ (uses built-in `node:sqlite` and TypeScript type stripping, no build step for the server).

```bash
npm install
npm run dev        # http://localhost:8787, dashboard + API + fake Expo on one port
npm test           # 46 tests (vitest + supertest)
npm run build      # tsc type check + Vite build of the dashboard
npm run smoke      # boots the built app on a random port and walks one event end to end
```

In the dashboard: register a device (pick a fake behaviour such as "Uninstalled"),
set quiet hours, publish an event, then press **Send due** and **Check receipts**.

### Configuration

| Variable | Default | Meaning |
|---|---|---|
| `PORT` | `8787` | HTTP port |
| `DB_PATH` | `./push-relay.db` | SQLite file |
| `FAKE_EXPO` | on | `0` sends to the real Expo service |
| `EXPO_ACCESS_TOKEN` | – | needed if "enhanced push security" is on in your Expo project |
| `PUBSUB_VERIFICATION_TOKEN` | – | shared secret the subscription must send as `?token=` |
| `RECEIPT_DELAY_MS` | 0 with the fake, 15 min otherwise | wait before asking for receipts |
| `WORKER_INTERVAL_MS` | 0 (off) | run dispatch + receipts on a timer instead of by hand |
| `ADMIN_ROUTES` | on in dev | `/api/*` dashboard routes; off in production unless `1` |

## API

| Route | Who calls it | |
|---|---|---|
| `POST /v1/devices` `{userId, token, platform, tz?}` | the app, after `getExpoPushTokenAsync()` | upsert; a re-registered token moves to the new user and is re-enabled |
| `DELETE /v1/devices/:token` | the app, on sign-out | disables the token |
| `PUT /v1/users/:id/preferences` `{tz, quietStart, quietEnd}` | the app | `HH:MM` local times, or both `null` |
| `POST /pubsub/push?token=…` | Pub/Sub | Pub/Sub push envelope (base64 `message.data`) |
| `POST /api/dispatch`, `POST /api/receipts` | a scheduler (or the dashboard) | one worker pass each |
| `GET /api/stats`, `/api/deliveries?status=`, `/api/events`, `/api/devices` | dashboard | |

## Design decisions

- **`messageId` is the idempotency key.** Pub/Sub push is at-least-once. The event row
  and its deliveries are written in one transaction, so a redelivered message is a no-op
  and a crash mid-write leaves nothing half done.
- **Poison messages are acked, not bounced.** A non-2xx response makes Pub/Sub redeliver.
  That is right for our own faults (we return 500) and wrong for a payload that will never
  parse, which would otherwise loop until retention runs out. Those are stored with a
  `rejected_reason` and answered with 200. Something that is not a Pub/Sub envelope at all
  gets a 400.
- **Fan-out at ingest, send later.** Ingest only writes `queued` rows with a `not_before`
  time. A separate worker pass sends what is due. That keeps the push endpoint fast (Pub/Sub
  has an ack deadline) and makes quiet hours and retries the same mechanism: a later
  `not_before`.
- **Quiet hours are wall-clock times in the user's IANA zone.** "22:00 to 07:00" is turned
  into an instant using the zone's offset on the morning it ends, so the window does not
  drift by an hour across a DST change (tested on both US switch nights). `security.alert`
  ignores quiet hours on purpose.
- **Two kinds of Expo errors, handled differently.** A ticket error comes back at send time;
  a receipt error comes back later, after Expo has talked to APNs/FCM.
  `DeviceNotRegistered` from either disables the token and skips everything still queued
  for it. `MessageRateExceeded` is retried with per-delivery backoff (30 s doubling, capped
  at 30 min, max 5 attempts). `MessageTooBig`, `InvalidCredentials` and similar fail
  immediately because resending cannot fix them. A ticket with no receipt after 24 h (Expo's
  retention) is marked `ReceiptExpired`.
- **HTTP retries are separate from delivery retries.** The Expo client retries 429/5xx and
  network errors a few times with full-jitter backoff and honours `Retry-After`. If the
  whole request still fails, the batch goes back to the queue rather than being dropped.
- **Batching follows Expo's limits:** 100 messages per send request, 1000 ids per receipt
  request.
- **SQLite via `node:sqlite`.** No native module to compile, and the schema is plain SQL
  that ports to Postgres. Server code is TypeScript run directly by Node (type stripping),
  so there is no server build step.

## How it was tested

- **46 tests** in four files: quiet-hour maths (DST start and end, midnight-crossing and
  daytime windows, year rollover), token/template/envelope parsing, the Expo HTTP client
  against scripted `fetch` responses (Retry-After, jittered backoff, give-up, no retry on
  400, ticket-count mismatch), and end-to-end flows through Express → SQLite → Expo client →
  the fake Expo service on a real local port (fan-out, duplicate delivery, poison messages,
  250 devices split into 100/100/50, token pruning at send and at receipt, rate-limit retries
  up to the attempt cap, outage recovery, quiet hours vs. a security alert, expired receipts).
- **Mutation check:** six deliberate bugs were introduced one at a time and each made tests
  fail — dropping the DST correction pass (2 failures), not disabling tokens on
  `DeviceNotRegistered` (1), removing the duplicate check (2), answering poison messages
  with 400 (2), ignoring `Retry-After` (1), and flipping the `not_before` comparison (4).
- **Smoke test** (`npm run smoke`, also in CI) boots the built dashboard and API together
  and walks one event to three devices with different fake outcomes.
- CI runs tests, type check, build and smoke on Node 22 and 24.

## Honest limits

- **No real notification has been sent.** All delivery results come from the fake service.
  Pointing it at Expo needs a real Expo project and device tokens from a dev build.
- **Pub/Sub authentication is a shared `?token=` secret.** Production should verify the
  OIDC JWT Pub/Sub can attach (`Authorization: Bearer`, audience check against Google's
  certs); that needs network access and is not implemented.
- **The worker is single-process.** Two workers on one SQLite file could pick the same rows;
  on Postgres you would claim rows with `FOR UPDATE SKIP LOCKED`.
- **Admin routes have no auth.** They are meant for local use and are off in production
  unless `ADMIN_ROUTES=1`.
- No per-user rate limiting or collapse of similar notifications, no localisation, no
  analytics on opens (that would need the app to report them).
- Times inside the DST "spring forward" gap (e.g. 02:30 on the switch night) resolve to a
  nearby valid instant; quiet-hour ends in that hour are rare and not specially handled.
- The dashboard was checked through the smoke test and type check; it was not reviewed in
  a browser for this commit.

## License

MIT
