# Native Claude control API

The daemon enables these loopback POST routes with `PROXY_NATIVE_ENGINE=1`. Every request requires the native-engine control bearer, `Authorization: Bearer <NATIVE_ENGINE_KEY>` (`src/native-key.ts`, compared in constant time). The proxy checks the actual socket peer, Host and Origin before reading a request. The Claude CLI does not receive the control bearer.

`NATIVE_ENGINE_KEY` is not `PROXY_API_KEY`. Setting `PROXY_API_KEY` also locks `/v1/responses` and the other ordinary routes, which Codex and the router call with no bearer. When `NATIVE_ENGINE_KEY` is present, it decides alone: empty or blank fails closed, with no fallback. When it is unset, the routes use `PROXY_API_KEY` as before, which fails closed while that is unset. A follower's deferred-delivery hops to the authority, `/hygiene/native-gate` and `/hygiene/native-delivery`, send the same key and check it before the general `PROXY_API_KEY` check. A set `PROXY_API_KEY` therefore never turns the key away.

On Forge the key lives in `~/.config/native-engine/key.env`: a `0700` directory holding a `0600` file with one line, `NATIVE_ENGINE_KEY=<64 lowercase hex>`. `deploy/native-engine-key/` holds the drop-ins that load it into the proxy slots and `today-daemon`. Create it with `scripts/native-engine-key.sh`. The key never appears in an argv or in output. The script validates the key in a private temporary file in the same folder, then publishes it. `init` links the file into place and fails if one already exists. `rotate` renames it over the old one. A failed generation publishes nothing.

```bash
scripts/native-engine-key.sh init      # first time; refuses an existing file
scripts/native-engine-key.sh rotate    # later; atomic replace
stat -c '%a %s' ~/.config/native-engine ~/.config/native-engine/key.env   # 700 ..., 600 83
```

Both services read the key only at start. After `rotate`, hand off the proxy slots, then restart the daemon. Agent shells refuse to read the file (Today's secret guard), so check it by its mode and size alone. An existing folder that is not `0700` is refused, not changed.

Native Claude runs on Forge only, so Arch needs no key. If an Arch proxy ever runs native turns, it would need the same file, because its deferred hops to Forge carry the key.

| Route under `/native/v1/` | Request | Response |
| --- | --- | --- |
| `chats/select` | `thread`, `optIn`, `model` | `engine` and `reason`. A native selection also gives the pinned login account name. |
| `turns/prepare` | `thread`, `dispatch`, `request` | A Responses request with the full transcript, instructions and optional `native_memory` goes through the proxy scrubber and hygiene gate. A lock returns a retryable `held` with the reply text. A retryable hold returns `held` and its reason. A forward gives the effective request, the login account name and directory, and a lease. |
| `turns/finish` | `thread`, `dispatch`, `lease`, `outcome` | `{"ok":true}` acknowledges dispatch or abandonment. An abandoned attempt may also supply `failure` (`auth_failed` or `rate_limited`) for its leased account. Repeated receipts apply the failure once. Abandonment never acknowledges a photo. After dispatch, failures use the existing outcome field. |
| `scrub` | `result` | `result` with the proxy scrubber applied to every string in the MCP response, including structured content. |

The caller keeps a stable dispatch ID for retries. The proxy keeps digests, account metadata and delivery receipts for up to 24 hours. Retrying an unsettled forward rechecks the gate, account and pin generation. A crashed prepare can be reclaimed after 95 seconds. After abandonment or HTTP 409, use a new dispatch ID for a new attempt. Replaying preparation for a settled forward returns its outcome. Changing the payload under the same dispatch ID gives HTTP 409. During a follower outage, prepare queues photos for recheck. Only a dispatch acknowledgement records delivery.

The proxy reads its own account stores and owns account choice, pin updates, hygiene decisions, and secret matching. The login-backed CLI runs on the host network. Egress is not contained, the same as on the existing proxy path. The Today integration must scrub its MCP results, stop a turn on scrub failure, and disable project instruction and memory autoload before opt-in use.

Enable the native endpoint on the authority before opting in a follower. Both proxies use the same configured service listen port (`PORT`, default 3456). On native hops, the follower dials the loopback URL in `HYGIENE_GATE_REMOTE` and sends the loopback Host with the service port. The authority checks both the URL and Host against that exact listen port. SSH may translate the TCP port.

Once a turn has dispatched, retry only its finish receipt with the same lease. Preparing it again can change the lease and make the dispatch acknowledgement return HTTP 409.
