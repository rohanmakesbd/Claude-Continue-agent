# ROHAN CLAUDE CONTROL CENTER (RCC)

**একটি কেন্দ্রীয় Control Center যা তোমার Claude ব্যবহারকে ফোন থেকে পরিচালনাযোগ্য করে।**

Claude Code-এর কাজ চলাকালীন প্রশ্নের উত্তর, Permission Allow/Deny, Usage Limit শেষ হলে যাচাই-সহ স্বয়ংক্রিয় Resume — সবই তোমার মোবাইল থেকে। Windows Desktop + Mobile PWA + Browser Extension — তিন জায়গা থেকে একটি ড্যাশবোর্ড।

> **সত্যি কথা বলা অবস্থা:** RCC 1.0.0-এর সব ফিচার কোড + automated test দিয়ে প্রমাণিত, তবে কিছুটা বাস্তব ডিভাইসে যাচাই বাকি — বিস্তারিত [IMPLEMENTATION_STATUS.md](./IMPLEMENTATION_STATUS.md)-এ। কোনো ফিচার শুধু UI-তে দেখানো হয়নি, প্রতিটির আসল কাজ করার পথ আছে।

---

## কী কী আছে (Quick Overview)

| অংশ | কাজ |
|-----|-----|
| **Local Agent** (`local-agent/`) | PC-তে চলে: Claude Session চালায়, Relay-এর সঙ্গে যোগাযোগ রাখে, নেটওয়ার্ক গেলে queue-তে রেখে ফিরে পাঠায়, restart-এ অবস্থা ফিরিয়ে আনে |
| **Managed Session** (`integration/claude-code/`) | Agent SDK দিয়ে আসল Claude Session: `AskUserQuestion` → ফোনে প্রশ্ন, `canUseTool` → ফোনে Allow/Deny, একই Session ID ধরে Resume |
| **Auto-Continue Engine** | Limit শেষ হলে **আসল Reset যাচাই করে** (প্রকৃত probe) → একই Session-এ Resume। একই Continue দুবার যায় না (Idempotency Key)। Anthropic-এর নিজস্ব Resume চললে RCC বিরত থাকে। **Limit কখনো bypass হয় না।** |
| **Secure Relay** (`src/relay.js`) | Authenticated WebSocket: একটি Account-এর সিদ্ধান্ত অন্য Account-এ যায় না। Device token hash + refresh rotation |
| **Permission Rules** | Low risk = নির্দিষ্ট Rule দিয়ে আগে থেকেই Allow; Medium/High = **সবসময় মানুষের সিদ্ধান্ত**। Universal Allow-All নেই। Timeout = Deny (fail-safe) |
| **Mobile PWA** (`public/`) | Pair করে ফোনেই: প্রশ্নের উত্তর, Allow/Deny, Resume ledger, Push notification, History |
| **Desktop Dashboard** (`desktop-ui/`) | সব screens: Dashboard, Accounts, Sessions, Agent Manager, Auto Continue, Questions, Permissions, Devices, Model & Effort, Usage, History, Security, Updates, Diagnostics — `http://localhost:3000/desktop/` |
| **Chrome Extension** (`extension/`) | claude.ai-এর দৃশ্যমান limit/question status RCC-তে পাঠায় + pending badge |
| **Backend** (`src/`) | Fastify + PostgreSQL (production) / SQLite (local-first-run): pairing, questions, permissions, resume ledger, push, audit, analytics |
| **Tauri Shell** (`src-tauri/`) | Windows app: tray, autostart, close-to-tray, Signed auto-updater (verification কখনো বন্ধ হয় না) |
| **CI/CD** (`.github/workflows/`) | `ci.yml` test · `windows.yml` EXE · `release.yml` tag → Release + signed `latest.json` · `updater.yml` key gate |

---

## দ্রুত শুরু (Local)

```bash
npm ci
export RCC_PASSWORD='a-strong-password-at-least-16-chars'
npm start            # backend on :3000 (SQLite auto-migrate, VAPID auto-generate)
```

- **Mobile PWA:** `http://localhost:3000/` → Owner login অথবা Pairing code দিয়ে device pair
- **Desktop Dashboard:** `http://localhost:3000/desktop/`
- **Local Agent:** `node local-agent/pair.js --url http://localhost:3000 --code RCC-XXXX-XXXX --name "Windows PC"` তারপর `node local-agent/index.js`
- **Managed Session চালু:** agent config-এ `defaultAdapter: "sdk"` (বাস্তব `claude` CLI + credentials লাগবে) অথবা `"mock"` (ডেমো/টেস্ট, কোনো Claude account ছাড়াই পুরো journey চলে)

Production (PostgreSQL): `DATABASE_URL=postgres://… npm start` · `docker compose up` দেখুন।

## গঠন (Repository Layout)

```
shared/contract.js          # একটিমাত্র Data Contract (সব message এটি validate করে)
src/                        # Backend: server, relay, decisions, devices, push, audit, routes
migrations/                 # PostgreSQL (001,002) + SQLite mirror
local-agent/                # Background agent: relay client, state (SQLite), pair, HTTP control
integration/claude-code/    # Managed session manager, auto-continue, risk rules, adapters (sdk/cli/mock), hooks
public/                     # Mobile PWA (Screens + Web Push SW)
desktop-ui/                 # Desktop dashboard (18 screens) — /desktop/
extension/                  # Chrome MV3 website adapter
src-tauri/                  # Windows shell + signed updater
test/                       # 17 automated tests incl. full journey acceptance test
.github/workflows/          # ci, windows, release, updater
```

## নিরাপত্তা (সংক্ষেপে)

- Pairing code: ৫ মিনিট, একবার ব্যবহারযোগ্য; access token ১৫ মিনিট + refresh rotation (ব্যবহারেই পুরনোটি মরে যায়); সব hash SHA-256, compare constant-time
- Owner cookie: HttpOnly + SameSite + Origin CSRF check; rate limiting চালু
- Permission: Low/Medium/High tier — **কোনো Universal Allow-All নেই**; timeout-এ deny
- Account isolation: প্রতিটি DB row `account_id` সহ + code-level scoping + journey test
- Updater: Public key অ্যাপে, **Private key শুধু GitHub Secrets-এ**; signature verification কখনো disable হয় না
- বিস্তারিত: [SECURITY.md](./SECURITY.md)

## পরীক্ষা

```bash
npm run check   # সব ফাইলের syntax
npm test        # ১৭ tests: security, hooks + পুরো journey (question→answer, permission→decision, limit→resume, dedupe, native-skip, isolation)
```

## সীমাবদ্ধতা (স্পষ্টভাবে)

- PC বন্ধ থাকলে Local Claude Session চলবে না।
- Claude Website সাধারণ Chat-এ সর্বজনীন Remote API নেই → monitoring + সীমিত control (extension)।
- RCC Managed Session = Agent SDK; External CLI/VS Code session observe/resume পর্যন্ত।
- বাস্তব Android push, Windows install, signed update — যাচাইয়ের ধাপ ও ফলাফল [IMPLEMENTATION_STATUS.md](./IMPLEMENTATION_STATUS.md)-এ সৎভাবে তালিকাভুক্ত।

---

**Master Plan:** [MASTER_PLAN.md](./MASTER_PLAN.md) · **Status:** [IMPLEMENTATION_STATUS.md](./IMPLEMENTATION_STATUS.md) · **License:** MIT
