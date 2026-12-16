# ROHAN CLAUDE CONTROL CENTER (RCC) v1.0.0

> আপনার Claude Code সেশনಗಳ (ও Claude অ্যাকাউন্ট A/B) জন্য একটি ব্যক্তিগত রিমোট কন্ট্রোল প্লেন:
> Windows desktop app + local background agent + Node/Fastify/PostgreSQL backend + installable mobile PWA + Chrome website adapter।

**অবস্থা (সৎ হিসাব):** এই রিপোজিটরির কোডে সব মূল ফিচার লেখা আছে এবং যেখানে স্যান্ডবক্সে সম্ভব সেখানে **স্বয়ংক্রিয় টেস্টে যাচাই করা হয়েছে (৪৬টি টেস্ট পাস)**। তবে এই পরিবেশে **Windows, প্রকৃত Claude Code/Claude Agent SDK, প্রকৃত ফোনে PWA install এবং Web Push পাঠানো যাচাই করা সম্ভব হয়নি** — সেগুলো "যাচাই হয়নি" হিসেবে [IMPLEMENTATION_STATUS.md](IMPLEMENTATION_STATUS.md)-এ আলাদা করে লেখা আছে। মিথ্যা দাবি নেই।

---

## ১. এক নজরে (বাংলা)

### এটি কী করে
- **Claude Code সেশন নিয়ন্ত্রণ:** আপনার PC-এর local agent Claude Agent SDK দিয়ে managed session চালায় (start / prompt / interrupt / stop / resume), model ও effort পরিবর্তন করে, এবং permission ও AskUserQuestion আপনার ফোনে/ওয়েবে পাঠায়।
- **টার্মিনাল Claude Code-এর সাথে ব্রিজ (beta):** Claude Code-এর নিজস্ব hook-এর মাধ্যমে PermissionRequest, Elicitation, AskUserQuestion ও PreToolUse আপনার ফোনে আসে; আপনি Allow/Deny/উত্তর দিলে সেটি Claude Code-এ ফেরত যায়। কেউ উত্তর না দিলে বা agent offline থাকলে কিছুই প্রিন্ট হয় না — Claude তার নিজের টার্মিনাল prompt দেখায় (fail-open)।
- **Safe Auto Continue:** Claude usage limit দিলেreset শেষ হওয়ার পরে (lead time সহ) **একবারই** resume পাঠায়; reset যাচাই, duplicate প্রতিরোধ, সর্বোচ্চ attempts সীমা — limit bypass করে না। Resume-এর পরেও session limited থাকলে job `failed` হয়ে নোটিফিকেশন দেয়, অন্ধভাবে আবার চেষ্টা করে না।
- **Multi-account (A/B):** আলাদা account record, per-account permission rule, hook/extension secret, session ও history। **কোনো Claude password/cookie/OAuth token RCC কখনো নেয় না** — লগইন শুধু অফিসিয়াল Claude app/ব্রাউজারে।
- **Phone/PWA:** installable PWA (manifest + service worker + Web Push), এক-বারের pairing code/QR, short-lived access token (১৫ মিনিট) + rotating refresh token (৩০ দিন), phone থেকে question/permission উত্তর দেওয়া, session interrupt/stop।
- **Security:** owner password login (hashed session, HttpOnly cookie), device token/refresh rotation, revocation, owner listing, audit/events, rate limiting, origin + Host + CSP checks। **Universal "Allow All" নেই**; high-risk tool-এ আলাদা নিশ্চিতকরণ; `AskUserQuestion` কখনো auto-approve হয় না; `bypassPermissions` mode UI/device থেকে নিষিদ্ধ।
- **Usage Monitor ও Website adapter:** SDK-এর rate-limit stream, hooks এবং ঐচ্ছিক Chrome extension (visible page text থেকে heuristic) থেকে limit ধরা; Chrome extension কখনো cookie/credential পড়ে না, শুধু classification পাঠায়।
- **Model & Effort controller, History/Analytics, Notifications, Desktop UI, Emergency Stop**।

### দ্রুত শুরু (Backend)

```sh
# ১) PostgreSQL + backend (Docker Compose)
cp .env.example .env   # POSTGRES_PASSWORD, RCC_PASSWORD (≥16 অক্ষর), PUBLIC_ORIGIN লিখুন
docker compose up -d --build
docker compose exec app node src/server.js --migrate

# অথবা নিজে Node 22+ চালালে:
npm ci
export DATABASE_URL=postgresql://rcc:pass@localhost:5432/rcc RCC_PASSWORD=... PUBLIC_ORIGIN=http://localhost:3000
node src/server.js --migrate && npm start
```

তারপর ব্রাউজারে `PUBLIC_ORIGIN` খুলুন → owner password দিয়ে সাইন ইন → **Accounts** → একটি account যোগ করুন (যেমন "Claude A")।

### দ্রুত শুরু (Local agent / PC)

```sh
# ১) ড্যাশবোর্ডে Devices & Pairing → Desktop agent → Create pairing code
# ২) PC-তে রিপোজিটরির রুটে:
npm ci
node local-agent/main.js pair ABCD-EFGH --backend https://your-rcc-origin
node local-agent/main.js run      # অথবা: npm run agent
```

Local agent নিজেকে WebSocket relay-এ যুক্ত করে; `127.0.0.1:47631`-এ loopback bridge API খোলে (desktop UI + Claude Code hooks এর জন্য)। Desktop UI (`desktop-ui/`) Tauri app-এ embedded, অথবা ব্রাউজারে `http://127.0.0.1:47631/` খুলেও দেখা যায় (টোকেন page-এ inject হয়)।

### Claude Code টার্মিনালে Phone approval (beta)

Desktop UI → **Claude Code hooks** → account বেছে নিন → **1. Diagnose** → **2b. Install observer + interactive bridge**।
অথবা CLI:

```sh
node integration/claude-code/manage.js diagnose <ACCOUNT_UUID>
node integration/claude-code/manage.js install <ACCOUNT_UUID> --yes --mode bridge
# সরাতে:
node integration/claude-code/manage.js remove <ACCOUNT_UUID> --yes
```

- Hook লেখা হয় `~/.claude/settings.json`-এ; পরিবর্তনের আগে `*.rcc-backup-<time>-<uuid>` ব্যাকআপ তৈরি হয়, বাকি সব settings অক্ষুণ্ণ থাকে, atomic write হয়, `managed-settings.json` কখনো বদলায় না।
- **Fail-open:** local agent বন্ধ বা backend offline হলে bridge hook কিছুই আউটপুট দেয় না (exit 0), Claude নিজের normal prompt দেখায়।
- **সীমাবদ্ধতা:** এটি Claude Code-এর hook feature-এর উপর নির্ভর করে; `PreToolUse` `defer` শুধু `-p` মোডে কাজ করে (টার্মিনালে নয়), তাই টার্মিনালে permission গুলো `PermissionRequest` hook-এর মাধ্যমে আসে। বাস্তব Claude Code-এর সাথে এই স্যান্ডবক্সে পরীক্ষা করা হয়নি।

### মোবাইল PWA + Push

- Backend HTTPS-এ deploy করুন (`PUBLIC_ORIGIN=https://...`, TLS reverse proxy) — Web Push ও cookie-র জন্য আবশ্যক (localhost ছাড়া)।
- ফোনের ব্রাউজারে খুলে "Add to Home screen"।
- ড্যাশবোর্ডে **Devices & Pairing → Mobile device → Create pairing code**; QR স্ক্যান/কোড খুলে owner হিসেবে সাইন-ইন অবস্থায় claim করুন; তারপর **Security → Enable push on this device**।
- VAPID key: `VAPID_PUBLIC_KEY`/`VAPID_PRIVATE_KEY` দিলে সেটি ব্যবহৃত হয়; না দিলে প্রথমবার চালুতে এক জোড়া তৈরি হয়ে `rcc_settings`-এ সংরক্ষিত হয় (সহজ self-host, তবে key rotation নয়)।

### Chrome Website Adapter (ঐচ্ছিক, best-effort)

1. ড্যাশবোর্ড → **Integrations → Chrome extension → Generate extension secret**।
2. `chrome://extensions` → Developer mode → **Load unpacked** → `extension/` ফোল্ডার।
3. Extension popup-এ Backend URL, Account UUID ও Extension secret বসিয়ে Save (monitoring চাইলে চেক রাখুন)।
4. `https://claude.ai` খুলে থাকলে প্রতি মিনিটে (state বদলালে) শুধু classification পাঠায় — `possible-limit | question | working | ok | unknown` — কোনো page text, cookie বা conversation যায় না। Heuristic ভুল হতে পারে।

### Windows EXE ও Auto-update

- GitHub → **Actions → Windows desktop build** চালান (বা `v1.0.0` tag দিন)। Artifact: `Rohan-Claude-Control-Center-Setup.exe` + `latest.json`।
- Release: tag push করলে installer + `latest.json` GitHub Release-এ যুক্ত হয়; Tauri app-এ **signed updater** plugin আছে (`plugins.updater.pubkey` = এই রিপোর public key)।
- **যাচাই হয়নি:** এই স্যান্ডবক্সে Rust/Windows build চালানো যায়নি। `src-tauri/` কোড ও workflow লেখা আছে কিন্তু প্রথম Windows build-এ ছোট ফিক্স লাগতে পারে। বিস্তারিত [IMPLEMENTATION_STATUS.md](IMPLEMENTATION_STATUS.md)।

### টেস্ট ও চেক

```sh
npm run check      # সব JS ফাইলের syntax check
npm test           # ৪৬টি টেস্ট (pg-mem + প্রকৃত HTTP/WebSocket সার্ভার + fake SDK)
npm run bundle:agent  # ঐচ্ছিক: single-executable SEA agent বানিয়ে test/sea.test.js চালু করে
```

---

## ২. স্থাপত্য (Architecture)

```
 Phone / Browser PWA  ──HTTPS/WSS──┐
 Desktop UI (Tauri) ───────────────┼──► RCC Backend (Node 22 / Fastify / PostgreSQL)
 Chrome Extension ──HTTPS──────────┘      │  REST API  +  /ws Relay (tickets)
                                           │  ControlPlane: sessions, questions, permissions,
                                           │  rules, usage, auto-continue jobs, notifications
                                           │  Push (VAPID), snapshots, history, audit
                                           ▼
                                   Local Agent (PC)
                                     ├─ relay WebSocket (agent role)
                                     ├─ SessionController → Claude Agent SDK (managed sessions)
                                     ├─ Loopback API 127.0.0.1:47631 (hooks + desktop UI)
                                     └─ Claude Code hooks: observer + interactive bridge
```

### রিপোজিটরি লেআউট

| পথ | কী |
|---|---|
| `src/` | Backend: `server.js` (Fastify routes), `control-plane.js`, `relay.js`, `auto-continue.js`, `push.js`, `device-security.js`, `security.js`, `config.js`, `db.js` |
| `shared/` | `protocol.js` (wire protocol validators, sanitizers), `risk.js` (risk tiers, rules, permission results) |
| `migrations/` | `001_initial.sql`, `002_devices.sql`, `003_relay.sql`, `004_account_secrets.sql` |
| `public/` | Installable PWA dashboard (`index.html`, `app.js`, `style.css`, `sw.js`, `manifest.webmanifest`, icons) |
| `desktop-ui/` | Desktop UI served by the local agent / Tauri webview |
| `local-agent/` | `main.js` (relay client), `session-controller.js`, `sdk-adapter.js`, `local-api.js`, `store.js` |
| `integration/claude-code/` | `hooks.js`, `hooks-manager.js`, `receive.js` (observer), `receiver-bridge.js` (interactive bridge), `auto-continue.js` (quota policy), `manage.js` |
| `extension/` | Chrome MV3 website adapter (`manifest.json`, `background.js`, `heuristics.js`, `popup.*`) |
| `src-tauri/` | Desktop shell (Rust): tray, autostart, agent child process, loopback proxy, updater config |
| `scripts/bundle-agent-windows.ps1` | esbuild + Node SEA → `rcc-agent.exe` |
| `test/` | ৪৬টি টেস্ট: realtime, bridge, web, hooks, security, auto-continue, session-controller, local-agent |
| `src-tauri/src/main.rs` | Tauri commands (`local_request`, `diagnostics`, `emergency_stop`, …) |

---

## ৩. API সংক্ষেপ (English)

All `/api/*` routes require either the owner session cookie (8h, hashed in DB) or a paired-device/agent bearer token; origins and Host are checked; rate limits apply on auth, pairing, decisions and commands.

| Method & path | Purpose |
|---|---|
| `POST /api/login`, `POST /api/logout` | Owner session |
| `GET /api/state` | Full snapshot (accounts, sessions, agents, pending questions/permissions, notifications, usage, resume jobs, devices, rules, auto-continue, website observations) |
| `POST /api/device-pairings` | Owner creates one-time pairing code + QR (5 min) |
| `POST /api/device-pairings/claim` | Phone/browser (owner session) or agent (`mode:'agent'`) claims code |
| `POST /api/device/refresh`, `GET /api/devices`, `DELETE /api/devices/:id` | Token rotation, listing, revocation |
| `POST /api/ws-ticket` | Single-use 60s ticket for `/ws?ticket=` |
| `POST /api/questions/:id/answer` | Answer AskUserQuestion (`answers`/`response`) or elicitation (`action: accept\|decline\|cancel`, `answers` fields) |
| `POST /api/permissions/:id/decide` | `behavior: allow\|deny`, `scope: once\|session\|always\|never`, `message` |
| `POST /api/commands` | `session.start/prompt/resume/interrupt/stop/setModel/setEffort/setPermissionMode/listModels`, `diagnostics` |
| `POST/DELETE /api/rules` | Standing rules (no wildcards; `AskUserQuestion` never auto; deny wins) |
| `GET/PUT /api/auto-continue` | Safe auto-continue policy |
| `GET /api/history`, `GET /api/sessions/:id/history` | Activity log |
| `GET /api/push/key`, `POST /api/push/subscribe|unsubscribe` | Web Push (VAPID) |
| `GET /api/notifications`, `POST /api/notifications/read` | Notifications |
| `POST /api/accounts/:id/secrets` | Generate `hook` / `extension` secret (shown once, stored hashed) |
| `POST /api/events/hook`, `POST /api/extension/observe` | Legacy HTTP hook observer & website adapter ingestion (bearer secrets) |
| `GET /health` | DB-aware health check |

Local agent loopback API (`127.0.0.1:47631`, requires `x-rcc-local-token` on `/api/*` and `/local/*`, loopback Host only, loopback Origin for writes):
`/local/status`, `/local/request` (bridge blocking requests), `/local/event`, `/api/local/status`, `/api/local/config`, `/api/local/decision/:id`, `/api/agent/command`, `/api/accounts`, `/api/hooks/{diagnose,install,remove}`, `/api/auto-continue`, `/api/emergency-stop`, static `desktop-ui/`.

---

## ৪. নিরাপত্তা ও গোপনীয়তা

- **Credentials:** RCC কখনো Claude password, cookie, session token বা OAuth token চায় না বা সংরক্ষণ করে না। Claude লগইন শুধু অফিসিয়াল অ্যাপ/ব্রাউজারে।
- **Secrets:** hook/extension secret শুধু একবার দেখানো হয়; DB-তে SHA-256 hash। Device access/refresh token-ও hash করে রাখা হয়। Local API token শুধু loopback API-তে হেডার হিসেবে, HTML-এ inject হয় (same-origin, no CORS, Host check)।
- **Permissions:** Universal Allow All নেই; wildcard rule প্রত্যাখ্যাত; `Bash` allow rule-এ নির্দিষ্ট prefix লাগে; high-risk tool (`Bash`, `Write`, `Edit`, …) UI-তে সতর্কতা ও নিশ্চিতকরণ; `AskUserQuestion` ও `Elicitation` কখনো স্বয়ংক্রিয় নয়; device role থেকে `bypassPermissions` ও `session.start` নিষিদ্ধ।
- **Auto Continue কখনো limit bypass করে না:** শুধু reset time-এর পরে, একবার per reset window (dedupe key), সর্বোচ্চ attempts; native Claude auto-resume দেখা গেলে pending job skip।
- **Desktop app:** `managed-settings.json` কখনো লেখে না; ব্যাকআপ ছাড়া hook পরিবর্তন করে না; emergency stop সব managed session বন্ধ করে ও agent थामে।
- **সীমাবদ্ধতা:** single shared owner password (MFA নেই, multi-user নেই); DB-তে data plaintext; self-host করা VAPID key rotation নেই; কোনো তৃতীয় পক্ষের security audit হয়নি। ইন্টারনেটে উন্মুক্ত করার আগে TLS reverse proxy, শক্তিশালী password, ব্যাকআপ ও নিজ দায়িত্বে যাচাই করুন।

---

## ৫. English technical summary

RCC is a self-hosted control plane for Claude Code:

- **Backend** (`src/`): Fastify HTTP + `ws` relay, PostgreSQL schema via SQL migrations, bearer/cookie auth with rotating device tokens, control plane state machine (sessions, questions, permissions with risk rules, usage events, deduplicated auto-continue jobs, notifications, Web Push), rate limiting, origin/Host/CSP hardening.
- **Local agent** (`local-agent/`): connects over WebSocket as a paired device; runs managed Claude sessions through the official `@anthropic-ai/claude-agent-sdk` (if installed on the PC) with `canUseTool` implemented through the RCC approval flow (allow/deny, session-scoped permissions, AskUserQuestion answers); serves the loopback bridge API and the desktop UI; tails the local hook observer log; handles staged resume prompts for external sessions; `emergencyStop()`.
- **Claude Code integration** (`integration/claude-code/`): opt-in hooks (observer metadata log + interactive bridge for `PermissionRequest`, `Elicitation`, `PreToolUse`, `UserPromptSubmit`), idempotent install/remove with backups, fail-open bridge that only prints official hook output when a remote decision arrives.
- **Bridge protocol:** the receiver-bridge CLI posts to `http://127.0.0.1:47631/local/request`, the local agent forwards the request over the relay as a normal `permission.request`/`question.request`, and the phone/owner answer flows back as `permission.decision`/`question.decision`; the bridge converts that into `hookSpecificOutput` JSON for Claude Code (`resolveHookOutput`).
- **PWA** (`public/`): complete role-aware dashboard (15 views), realtime updates over the relay WebSocket, Web Push via service worker, pairing QR.
- **Extension** (`extension/`): MV3 adapter that classifies visible claude.ai page state with conservative regex heuristics and posts only the classification.
- **Desktop shell** (`src-tauri/`): Tauri v2 app that starts the bundled Node agent (`rcc-agent.exe`, built by `scripts/bundle-agent-windows.ps1` as a Node SEA binary), proxies the loopback API with an injected token, keeps the tray/autostart/background behaviours, and configures the signed updater (`plugins.updater`).

### Environment variables

| Variable | Meaning |
|---|---|
| `DATABASE_URL`, `RCC_PASSWORD` (≥16), `PUBLIC_ORIGIN`, `PORT` | Backend |
| `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY`, `VAPID_SUBJECT` | Web Push (optional; auto-generated if absent) |
| `RCC_TICK_INTERVAL_MS`, `RCC_COMMAND_TIMEOUT_MS`, `RCC_REQUEST_EXPIRY_SECONDS` | Backend tuning |
| `RCC_BACKEND_URL` | Local agent default backend |
| `RCC_BRIDGE_PORT` (default 47631), `RCC_LOCAL_TOKEN`, `RCC_BRIDGE_TIMEOUT` (seconds, default 300) | Local bridge API |
| `RCC_STATE_DIR` | Local agent state directory (default `~/.rcc`) |
| `TAURI_SIGNING_PRIVATE_KEY`, `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` | GitHub Actions secrets for the signed updater |

### Known honest limits (see IMPLEMENTATION_STATUS.md for the full matrix)

- Not verified here: real Windows build/install/autostart/tray, real Claude Agent SDK sessions, real Claude Code hook bridge, real phone PWA install, real Web Push delivery, real PostgreSQL (tests use pg-mem; migrations are standard PostgreSQL SQL).
- Auto-resume for external (terminal) Claude Code sessions cannot inject a turn; RCC stages the prompt and attaches it as `additionalContext` on the session's next prompt via the bridge. Managed SDK sessions really resume.
- Website and Claude Desktop control is limited to observation/heuristics; RCC does not automate general chat UI.
- First Windows build may need small fixes in `src-tauri/` (not compiled in this sandbox).
