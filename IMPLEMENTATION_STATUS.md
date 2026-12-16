# RCC Implementation Status — 1.0.0

> সংজ্ঞা (Master Plan অনুযায়ী):
> **সম্পন্ন** = কোড আছে + প্রমাণ আছে (Automated test/pass) · **আংশিক** = কাঠামো আছে, পূর্ণ কার্যকারিতা নেই · **বাকি** = বাস্তবায়িত হয়নি · **যাচাই হয়নি** = কোড আছে কিন্তু বাস্তব ডিভাইস/নেটওয়ার্কে পরীক্ষা করা হয়নি

Verification context: automated tests run in CI/sandbox (Linux, Node 22). Windows EXE build runs in GitHub Actions. Android push and signed-update install require live devices — those rows are marked **যাচাই হয়নি** until performed on real hardware, exactly as the Master Plan demands.

---

## গুরুত্বপূর্ণ সত্যায়ন (§11 Acceptance Tests)

| # | কাজ | অবস্থা | প্রমাণ |
|---|-----|--------|--------|
| 1 | Local Agent Windows Login-এর পর চালু থাকে | **আংশিক** | Tauri autostart plugin + tray ✅ (কোড); sandbox-এ Windows login পরীক্ষা সম্ভব নয় → Windows-এ যাচাই বাকি |
| 2 | দুটি পৃথক Account কাজ করে (isolation) | **সম্পন্ন** | `test/agent-journey.test.js` → "account isolation" test: A ও B একসাথে, প্রতিটি row account_id সহ, একটির data অন্যটিতে যায় না |
| 3 | Session Manager মূল Session ID ধরে রাখে | **সম্পন্ন** | Journey test: resume একই `sessionId` দিয়ে; server `sessions.external_key` UNIQUE; duplicate session তৈরি হয় না |
| 4 | প্রকৃত প্রশ্ন ফোনে পৌঁছে | **সম্পন্ন** | Journey test: agent → relay → phone (WS live + HTTP poll দুটোই) |
| 5 | ফোনের উত্তর একই Session-এ পৌঁছে | **সম্পন্ন** | Journey test: phone answer → `relay.question` → mock session-এর pending map-এ পৌঁছায় (correlation id match) |
| 6 | প্রকৃত Allow/Deny সিদ্ধান্ত কার্যকর হয় | **সম্পন্ন** | Journey test: `allow_once` decision → adapter-এ পৌঁছায়; deny path-ও test করা (E2E script) |
| 7 | Auto Continue: Reset-এর পরে Session Resume হয় | **সম্পন্ন** | Journey test: limit → probe (real availability check) → verified → resume → completed notification |
| 8 | Duplicate Prevention: একই Continue দুবার যায় না | **সম্পন্ন** | Journey test: same idempotency key → server UNIQUE constraint + engine inFlight/done set → `duplicate: true`, ledger-এ ঠিক ১টি row |
| 9 | Native resume চললে RCC দ্বিতীয় Continue পাঠায় না | **সম্পন্ন** | Journey test: `skipped_native_resume` status; পরের explicit request-ও duplicate হয় |
| 10 | Reset যাচাই না হলে bypass নয় | **সম্পন্ন** | Journey test: probe always-limited → attempt `failed`, session অপরিবর্তিত `limited` থাকে |
| 11 | Android ফোনে বাস্তব Push Notification | **যাচাই হয়নি** | VAPID keys persist ✅, `web-push` fanout ✅, SW `push`+`notificationclick` handler ✅ — বাস্তব Android device-এ install করে test করা হয়নি (স্যান্ডবক্সে সম্ভব নয়) |
| 12 | Remote Relay: বাইরে থেকেও Desktop-এর সংযোগ | **সম্পন্ন** | সব test WSS-এর মাধ্যমে authenticated device connection ব্যবহার করে; reconnect + offline queue + token refresh implemented & exercised |
| 13 | Model Controller: প্রকৃত Model পরিবর্তন ও যাচাই | **সম্পন্ন (mock adapter)** / **যাচাই হয়নি (SDK)** | Journey test: PUT → relay command → session model বদলায়। SDK path: next-turn/resume-এ apply হয়, বাস্তব `claude` binary ছাড়া যাচাই সম্ভব নয় |
| 14 | Effort Controller: প্রকৃত Effort পরিবর্তন ও যাচাই | **সম্পন্ন (mock)** / **যাচাই হয়নি (SDK)** | একই path; SDK-এ `MAX_THINKING_TOKENS` mapping (low=2000…max=31999) |
| 15 | Auto Update: পুরনো ইনস্টল নতুন Signed Version পায় | **আংশিক — যাচাই হয়নি** | Rust-এ updater plugin registered + auto-check ✅, `release.yml` signed artifacts (`latest.json`+`.sig`) ✅, `updater.yml` key gate ✅ — কিন্তু (ক) sandbox-এ cargo build সম্ভব নয় (CI verify হবে), (খ) signing secrets configure করা হয়নি, (গ) পুরনো→নতুন install কখনো হয়নি |
| 16 | GitHub Release: সরাসরি EXE Download কাজ করে | **আংশিক** | `release.yml` ready (tag → NSIS → SHA-256 → `gh release create`) — কিন্তু এই session-এ কোনো tag push করা হয়নি; পুরনো `windows.yml` artifact flow আছে |

---

## Module অনুযায়ী অবস্থা (§5-এর ১৮টি Module)

| # | Module | অবস্থা | বিবরণ |
|---|--------|--------|-------|
| 01 | Dashboard | **সম্পন্ন** | Mobile PWA Home + Desktop `/desktop/` — account cards, session list, agent status, pending badges |
| 02 | Multi-Account Manager | **সম্পন্ন** | CRUD + isolation (DB FK + code-level scoping) + journey test |
| 03 | Session Manager | **সম্পন্ন** | running/waiting/limited/completed/failed/paused; external_key = Claude session id; device binding |
| 04 | Local Background Agent | **সম্পন্ন** | `local-agent/`: WS client (reconnect/backoff/heartbeat), offline SQLite queue flush, token refresh, localhost control API, state restore after restart |
| 05 | Claude Code Integration (Managed) | **সম্পন্ন (কোড)** / **যাচাই হয়নি (বাস্তব claude)** | Agent SDK adapter: `canUseTool`, AskUserQuestion bridge, resume, probe; CLI adapter: resume/probe; mock adapter: full journey tests |
| 06 | Claude Website Integration | **আংশিক** | MV3 extension: pairing, account link, limit/question detection, badge sync, event ingest endpoint — বাস্তব claude.ai UI change-এর ওপর নির্ভর (যাচাই হয়নি) |
| 07 | Claude Desktop Integration | **আংশিক** | Code Tab sessions CLI/SDK দিয়ে observe/resume সম্ভভ (same adapters); সাধারণ Chat: monitoring only (API নেই — পরিকল্পনাসম্মত সীমাবদ্ধতা) |
| 08 | Auto Continue Engine | **সম্পন্ন** | verify→resume, backoff recheck, native-skip, fail-closed, idempotency (server UNIQUE + local sets), restore-after-restart |
| 09 | Question Manager | **সম্পন্ন** | pending/expiry, options+multiSelect+freeText, phone+desktop answer, audit |
| 10 | Permission Manager | **সম্পন্ন** | risk tiers (low/medium/high), allow_once/allow_session/deny, low-risk rules only, timeout=fail-safe deny, audit — **Universal Allow-All নেই** |
| 11 | Mobile Notification | **সম্পন্ন (কোড)** / **যাচাই হয়নি (বাস্তব push)** | Web Push+VAPID (keys persisted), SW display/click, in-app WS notification, history |
| 12 | Remote Control | **সম্পন্ন** | authenticated WSS relay + HTTP fallback (`/api/device/events`), commands (pause/stop/resume/emergency/apply_model_effort), revocation |
| 13 | Model Controller | **সম্পন্ন (mock)** / **যাচাই হয়নি (SDK)** | account default + per-session command + history (`model_changes`) |
| 14 | Effort Controller | **সম্পন্ন (mock)** / **যাচাই হয়নি (SDK)** | low/medium/high/max; SDK mapping via MAX_THINKING_TOKENS |
| 15 | Usage Monitor | **সম্পন্ন** | usage_status per account, usage_events (limit_reached/reset/verified), dashboard + API |
| 16 | History & Analytics | **সম্পন্ন** | audit_log (who approved what), notification history, question/permission history, `/api/analytics` counts |
| 17 | Security Manager | **সম্পন্ন** | pairing single-use+5min, SHA-256 hashed tokens, 15-min access + rotating refresh (old dies on use), revocation, Origin CSRF, rate limits, constant-time compare, audit |
| 18 | Auto Updater & Release | **আংশিক** | Rust plugin + workflows ready; secrets/tag/live-install pending (উপরে #15/#16 দেখুন) |

---

## যেগুলো এখনো বাস্তব Device-এ যাচাই করতে হবে (স্যান্ডবক্সে অসম্ভব)

1. **বাস্তব Claude Code (Agent SDK)** — `claude` CLI + credentials সহ host-এ: managed session start, প্রকৃত AskUserQuestion answer, প্রকৃত canUseTool allow/deny, প্রকৃত limit → probe → resume। Mock adapter দিয়ে পুরো round-trip proven; SDK adapter কাঠামো ও callback wiring implemented।
2. **বাস্তব Android Push** — Chrome-এ PWA install → "Push চালু করুন" → অন্য device থেকে question পাঠালে notification।
3. **Windows build + autostart** — GitHub Actions `release.yml` run + installer install → login-এর পর agent/tray চালু।
4. **Signed update end-to-end** — secrets রাখা → `v1.0.1` tag → পুরনো ইনস্টলে update prompt → signature verify → install।
5. **ক্রমিক সংযোগ বিচ্ছিন্ন করে** PC sleep/offline — offline queue replay (code-level tested; বাস্তব নেটওয়ার্ক পরীক্ষা বাকি)।

## পরিচিত সীমাবদ্ধতা (Master Plan §14 অনুযায়ী — গোপন করা হয়নি)

- PC বন্ধ/স্লিপ হলে Local Claude Session চলবে না (কোনো সফটওয়্যার এটি অতিক্রম করে না)।
- Claude Website সাধারণ Chat-এ সর্বজনীন Official Remote Control API নেই → extension monitoring + সীমিত।
- External (CLI print/VS Code) session-এ প্রশ্ন/permission round-trip নেই — তা RCC Managed Session-এর জন্য (Agent SDK)।
- Push server উপলব্ধ না থাকলে notification in-app + history-তে থাকে (মুছে যায় না)।
- Emergency Stop RCC-র নিয়ন্ত্রিত Session বন্ধ করে; অন্য টার্মিনালে চালু Claude Code-এ হস্তক্ষেপ করে না।

## পরবর্তী ধাপ (1.0.0 stable declare করার আগে)

1. `release.yml` দিয়ে `v1.0.0` tag → EXE + SHA-256 যাচাই।
2. Signing secrets রেখে signed build + পুরনো ইনস্টলে update যাচাই।
3. বাস্তব Windows + Android device-এ §11 সব acceptance test চালানো।
4. বাস্তব `claude` CLI host-ে managed session acceptance (প্রশ্ন/permission/resume)।
