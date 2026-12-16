# RCC v1.0.0 — Implementation status (honest checklist)

এই ফাইলটি কোড ও পরীক্ষার প্রকৃত অবস্থা বলে। কোনো দাবি যাচাই না করে "সম্পন্ন" লেখা হয়নি।

**পরিবেশের সীমা:** এই স্যান্ডবক্সে Linux + Node 22 + pg-mem আছে; **Windows, Rust/Cargo, প্রকৃত PostgreSQL, প্রকৃত ফোন/Web Push, প্রকৃত Claude Code CLI এবং `@anthropic-ai/claude-agent-sdk` runtime নেই**। তাই সেগুলোর যাচাই "যাচাই হয়নি" হিসেবে নিচে আলাদা। স্বয়ংক্রিয় টেস্ট: **46/46 pass** (`node --test`), syntax check সব ফাইলে pass (`npm run check`)।

---

## ১. সংক্ষিপ্ত স্ট্যাটাস

### সম্পন্ন ও এখানে যাচাইকৃত (test-verified)
- [x] Backend: Fastify HTTP + `ws` relay (`/ws?ticket=`), single-use ticket, agent/device/owner roles, heartbeat.
- [x] Control plane: sessions upsert, events, questions, permissions + risk tiers + standing rules, usage events, resume jobs, notifications, snapshots, history.
- [x] Device pairing: one-time 5-min code + QR, hashed tokens, 15-min access + rotating 30-day refresh, revocation, device audit. (relay/security tests)
- [x] Owner login (hashed 8h session cookie), origin check, rate limiting, security headers, `/health`.
- [x] Question round trip: agent → dashboard/phone → decision → agent (`question.decision`), AskUserQuestion `updatedInput.answers` (session-controller + e2e tests).
- [x] Permission round trip: allow once/session/always (Claude suggestion → `updatedPermissions`), deny, never-allow rule; high-risk classification; no wildcard/allow-all; AskUserQuestion never auto (shared/risk + relay + bridge tests).
- [x] Elicitation (MCP form/url): sanitized fields, phone/web form rendering, `accept|decline|cancel` → `hookSpecificOutput` (bridge test).
- [x] Auto-continue engine: dedupe key, reset verification (scheduled_for), maxAttempts, native-resume skip, job → `session.resume` command; **sent → verified / failed** verification without blind retry (relay + web tests).
- [x] Local agent: relay client with reconnect/heartbeat/outbox, fake-SDK managed sessions, staging resume prompts for external sessions, hook log tail, loopback API (local-agent + bridge + web tests).
- [x] Interactive Claude Code hook bridge: receiver-bridge CLI + hook manager (backup, atomic write, idempotent, managed-settings refused, restore) — verified end-to-end with real child process and a real local HTTP server.
- [x] PWA: `index.html`, `app.js` (15 views), `style.css`, `sw.js` (app-shell cache + push + notificationclick), `manifest.webmanifest`, icons — served and content-checked by tests; WebSocket ticket flow implemented.
- [x] Desktop UI (`desktop-ui/`): dashboard, pending, accounts, hooks (diagnose/install/remove), pairing, settings+emergency — served by LocalApiServer with injected token (web test).
- [x] Chrome extension MV3 website adapter: heuristics module (unit-tested), service worker polling claude.ai tabs, popup settings, `/api/extension/observe` ingestion + `websiteObservations` in snapshot (web test).
- [x] Account secrets: migration `004_account_secrets.sql`, generation endpoint (hashed, shown once) — tested.
- [x] `rcc-agent.exe` SEA bundling pipeline: verified equivalent Linux SEA build here (bundle → sea blob → postject → `hook-observer` writes event log, `hook-bridge` fail-open with empty output).
- [x] Windows workflow updated: bundle agent → `tauri build --bundles nsis` → `latest.json` update manifest → artifact + release.
- [x] Tauri shell source: agent child process, loopback HTTP proxy with token, tray/autostart/background, diagnostics, emergency stop, updater config with public key.

### আংশিক (কোড আছে; যাচাই সীমিত/অসম্পূর্ণ)
- [~] **Tauri desktop shell** (`src-tauri/`): Rust code লেখা হয়েছে (compile হয়নি — Cargo নেই)। প্রথম Windows build-এ API/টাইপ ফিক্স লাগতে পারে। `externalBin: bin/rcc-agent` workflow-তে তৈরি হয়।
- [~] **Claude Agent SDK integration**: real SDK নেই; একটি নকল SDK দিয়ে session lifecycle, `canUseTool`, AskUserQuestion, rate-limit mapping যাচাই করা হয়েছে। SDK 0.3.348-এর `sdk.d.ts` পড়ে API মেলানো হয়েছে; বাস্তব Claude-এ চালানো হয়নি। (SDK installed থাকলে `local-agent/sdk-adapter.js` সেটি লোড করে; না থাকলে managed session unavailable — hook bridge তখনও কাজ করে।)
- [~] **Auto-resume বাস্তবায়ন:** managed SDK session-এ `session.resume` প্রকৃতপক্ষে SDK `resume` কল করে; **external টার্মিনাল session-এ RCC নতুন turn inject করতে পারে না** — prompt staged হয়ে পরের prompt-এ `additionalContext` হিসেবে যায়। এটি সীমাবদ্ধতা, bypass নয়।
- [~] **Website adapter**: heuristics (regex) + classification ingestion যাচাইকৃত; প্রকৃত claude.ai DOM-এ নির্ভুলতা যাচাই হয়নি (heuristic ভুল হতে পারে) এবং extension কখনোই ওয়েবসাইটে উত্তর/অনুমোদন পাঠায় না।
- [~] **PWA install + Web Push**: manifest/SW/push subscribe ও VAPID payload কোড আছে; প্রকৃত ফোনে install বা প্রকৃত push delivery যাচাই হয়নি। Push-এর জন্য HTTPS দরকার।
- [~] **Bengali localization**: README ও এই ফাইল বাংলায়; UI ইংরেজিতে (সম্পূর্ণ বাংলা অনুবাদ নেই)।
- [~] **Analytics**: history, per-session spend/turns, usage events, resume jobs, notifications, website observations আছে; আলাদা চার্ট/গ্রাফ নেই।
- [~] **Multi-account**: logical isolation (account-scoped sessions, rules, secrets, secrets routing) আছে; প্রতিটি account-এর জন্য আলাদা Claude credential/profile সংরক্ষণ নেই — এটি ইচ্ছাকৃত (কোনো credential RCC সংরক্ষণ করে না)।

### বাকি / যাচাই হয়নি (এই পরিবেশে করা সম্ভব নয়)
- [ ] প্রকৃত Windows-এ `tauri build` + NSIS installer + EXE artifact verification (workflow লেখা আছে, চালানো হয়নি)।
- [ ] GitHub Release-এ signed `latest.json` + updater আপডেট ইনস্টল যাচাই (keypair তৈরি ও public key config-এ বসানো আছে; private key GitHub secret হিসেবে যোগ করতে হবে)।
- [ ] প্রকৃত PostgreSQL-এ migration 001–004 চালানো (pg-mem-এ সব migration pass; SQL standard PostgreSQL)।
- [ ] প্রকৃত Claude Code টার্মিনালে hook install → phone allow/deny/answer → Claude-এ প্রতিক্রিয়া (bridge code + fake server যাচাইকৃত)।
- [ ] প্রকৃত Claude subscription-এ usage limit → reset → auto-continue (engine যাচাইকৃত, বাস্তব SDK নয়)।
- [ ] প্রকৃত ফোনে PWA install, QR pairing, push notification প্রাপ্তি।
- [ ] Claude Desktop app-এর জন্য স্বয়ংক্রিয় নিয়ন্ত্রণ — **ইচ্ছাকৃতভাবে নেই**; শুধু hook/usage observation।
- [ ] Claude Code CLI-তে "Continue" auto-continue-এর বাইরে অন্য কোনো limit-bypass পদ্ধতি — **কখনো থাকবে না**।

---

## ২. টেস্ট ম্যাট্রিক্স (এই checkout-এ চালানো)

| ফাইল | টেস্ট | কী যাচাই করে |
|---|---:|---|
| `test/relay.test.js` | 4 | owner login/session, pairing/refresh/revocation, full agent WS flow, permission rules, usage → job → resume command, remote commands, native-resume skip, push capture |
| `test/session-controller.test.js` | 5 | fake SDK sessions: start/prompt/stop, canUseTool allow/deny/always, AskUserQuestion answers, rate-limit event, model/effort |
| `test/local-agent.test.js` | 4 | agent pair/connect, device-scoping, resume staging, hook log tailing |
| `test/bridge.test.js` | 6 | PermissionRequest → phone allow(session) → `updatedPermissions`; AskUserQuestion → answers; Elicitation accept/fields; offline fail-open (empty stdout); timeout fail-open; `resolveHookOutput`; hook manager install/backup/idempotent/diagnose/remove/managed-settings refusal |
| `test/web.test.js` | 5 | PWA asset serving + safe templates + SW push/no API cache; extension heuristics; extension observation ingestion + snapshot; auto-continue verify sent→verified/failed without retry; desktop local API (token injection, 401 without token, Host `evil.example.com` and `evil.example.com:port` rejected, cross-origin rejected, hooks diagnose) |
| `test/sea.test.js` | 1 | SEA single-executable agent: `hook-observer` writes event log & prints nothing; `hook-bridge` fails open (exit 0, empty stdout) when offline |
| `test/auto-continue.test.js` | 3 | quota notification policy (native resume, stale, disabled) |
| `test/hooks.test.js` + `hooks-integration.test.js` | ~ | hook sanitizer, install/remove, observer never emits decisions, StopFailure, bridge events |
| `test/security.test.js`, `device-security.test.js` | ~ | password hashing/origin, pairing codes, token formats, rate limiting |

**মোট 46টি টেস্ট pass, 0 fail** (`node --test`, 2026-12-16)। `test/sea.test.js` SEA binary না থাকলে skip হয়; `npm run bundle:agent` চালানোর পর পাস করে (এখানে চালানো হয়েছে)।

---

## ৩. যাচাইকরণের ধাপ (আপনার PC-তে করণীয়)

1. **Backend + PostgreSQL (Docker):**
   `docker compose up -d --build && docker compose exec app node src/server.js --migrate` → `curl http://localhost:3000/health` → `{"ok":true,...}`।
2. **Owner সাইন-ইন + Accounts:** ব্রাউজারে খুলে password দিন, account যোগ করুন।
3. **Desktop agent pairing:** Devices → Desktop agent → code → PC-তে `node local-agent/main.js pair CODE --backend URL` → `node local-agent/main.js run`; dashboard-এ Agents → online।
4. **Claude Agent SDK (managed sessions-এর জন্য):** PC-তে `npm i @anthropic-ai/claude-agent-sdk` (SDK নিজে Claude login চাইবে; RCC credential নেয় না)। তারপর Sessions → Start a managed session → model/effort/permission flow দেখুন।
5. **Claude Code hook bridge:** Desktop UI → Claude Code hooks → Diagnose → Install bridge → নতুন টার্মিনালে `claude` চালিয়ে এমন কমান্ড দিন যেটি permission চায় → ফোন/ওয়েবে অনুরোধ আসবে → Allow/Deny → Claude-এ ফলাফল। Agent বন্ধ করে আবার চেষ্টা করুন → Claude যেন নিজের prompt দেখায় (fail-open)।
6. **Phone PWA:** HTTPS URL → Add to Home screen → Devices → Mobile pairing → Security → Enable push → একটি permission request এলে notification আসা উচিত।
7. **Extension:** Integrations → extension secret → Load unpacked → claude.ai খুলে classification দেখুন।
8. **Windows EXE:** Actions → Windows desktop build (বা `v1.0.0` tag) → installer artifact নামিয়ে install → tray/autostart/pairing/hooks যাচাই করুন। `TAURI_SIGNING_PRIVATE_KEY` secret না দিলে signed updater artifact/workflow ধাপ ব্যর্থ হবে (installer তবু তৈরি হতে পারে; `latest.json` ধাপ সিগনেচার ছাড়া fail করে)।

> **স্বাক্ষরকারী keypair:** এই রিপোজিটরির `src-tauri/tauri.conf.json`-এ একটি নতুন তৈরি public key (`plugins.updater.pubkey`) বসানো আছে; সংশ্লিষ্ট private key এই স্যান্ডবক্সে তৈরি হয়েছিল এবং রিপোতে **দেওয়া হয়নি** — GitHub Actions secret `TAURI_SIGNING_PRIVATE_KEY` হিসেবে আপনি নিজে নতুন keypair তৈরি করে public key রিপ্লেস করবেন (`npx tauri signer generate -w ~/.tauri/rcc.key`; public key `~/.tauri/rcc.key.pub` এর কনটেন্ট `tauri.conf.json`-এ বসান)।
