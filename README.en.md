# magpie-bohr

English | [中文](README.md)

Connect **Bohrium SciX** (玻尔·科学空间, DP Technology) research models to [magpie](https://usemagpie.ai) as a provider plugin.

> Looking for: **Bohrium** / 玻尔·科学空间 / bohrium.com / SciMaster / the "photon" compute credits — sometimes mistyped as "波尔" (a common Chinese homophone) or searched as "bohr", "boru", "Bohrium SciX desktop". Same thing: https://www.bohrium.com .

The Bohrium desktop app (SciMaster research assistant) calls its models through a cloud-side **Sigma LLM gateway** that accepts a normal user login token (brmToken JWT) with the standard OpenAI chat completions protocol. This plugin uses that gateway as its upstream and serves the 7 models from the desktop catalog (DeepSeek V4 Pro / V4.1 Flash, GLM-5.3-Flash / 5.4, Kimi K3 / K3.1 Pro, Qwen4-Max — 1M+ context).

## Sign-in (pick one)

| Method | When | How |
|---|---|---|
| **Bohrium desktop app (recommended)** | This machine has the Bohrium SciX desktop app (Windows / macOS) and it is signed in | The plugin reads the brmToken from the app's local credentials — zero steps |
| **Paste brmToken / Cookie** | No desktop app / remote magpie | Sign in at bohrium.com in your own browser → F12 → Network → any request → Request Headers → copy the whole `Cookie:` line (or just the `brmToken` value) → paste it into magpie's box |

> Why there is no one-click browser sign-in: after signing in, bohrium.com only sets an **HttpOnly** cookie on `.bohrium.com` (page JS cannot read it) and offers no OAuth redirect or device code; its SMS-code login also sits behind a Tencent captcha. With magpie on a headless VPS the browser and the server are different machines, so the cookie has to be copied once.

brmToken is an RS256 JWT valid for 90 days (measured: exp − orig_iat = exactly 90 days; set on the `.bohrium.com` domain after sign-in). When it expires, sign in again.

## Usage (photons)

Bohrium bills in **photons**, its own compute-credit unit (a monthly pool plus a bonus pool). magpie's usage page shows the remaining balance:

- Data source: `platform-gateway.dp.tech/platform-gateway/v1/benefits/quota/info` (login-token auth)
- As of 2026-12-15, model calls on the Sigma channel were observed not to deduct photons (may change); the plugin assumes nothing and passes 429 through untouched.

## Protocol notes (from static analysis of the desktop client, live-verified)

- Upstream endpoint: `POST https://www.bohrium.com/bohrapi/v1/sigma-search/api/v1/scix/llm/chat/completions?tag=shrimp-brain-v2`
- Auth and execution context (live-verified 2026-12-16): `Authorization: Bearer <brmToken>` + `x-scix-runtime: scix_local` + `x-scix-execution: base64url(JSON)` + W3C `traceparent`. `x-scix-execution` is a client-generated unsigned envelope (`version:1`, `scenario:"local_agent"`, an account-stable `storeId`, fresh per-request `rootSessionId`/`sessionId`/`callId`/`rootRunId`/`runId`, `purpose:"agent"`, `question:""`); `callId` is an upstream idempotency key and must not be reused. Direct calls sending `X-Bohrium-Platform: web` are rejected with `400 invalid request: execution context is required` (issue #5); the native headers above resolve it.
- An AccessKey gets 401 here; it only works on the separate `open.bohrium.com/openapi/v1/*` public channel.
- Request/response: standard OpenAI chat completions; thinking lives in `reasoning_content` (the plugin also writes it to `reasoning` for magpie)
- Streaming: SSE; upstream heartbeats are `: heartbeat` comment lines (the plugin skips them per SSE semantics, they never reach the message stream)
- Errors: 401 `{"code":401,"error":{"message":"unauthenticated"}}`; 429 `{"allowed":false,"tier":"free","reason":"model_not_allowed",...}`
- Live model catalog: `GET /bohrapi/v1/sigma-search/api/v1/scix/llm/models?tag=shrimp-brain-v2` (same JWT auth; `presentation.usageMultiplier` is the photon multiplier, shown in the model description)

## Daily tasks

The plugin's check-in hook claims your available daily tasks on the Bohrium community hub (`club.bohrium.com/#/daily`) — nothing more. Completion is decided by Bohrium's servers after real product use (a chat on the web app, a paper read in the reader, a document in the writing studio, etc.); the plugin does not and cannot fake that — it only claims tasks and reports the real status the server returns. Photon rewards post automatically once a task actually completes.

## Install

```bash
magpie plugin add github:aqiu817/magpie-bohr
magpie plugin login bohr
```

## Disclaimer

This plugin is for personal research-assistant use and calls the model channel of your own account on Bohrium (DP Technology's first-party product) — a first-party research platform with its own account system, its own billing unit (photons) and an official desktop client, not a third-party relay. The plugin is not affiliated with Bohrium / DP Technology. The protocol comes from static analysis of the desktop client and live verification, and may change upstream at any time.

## License

Apache-2.0
