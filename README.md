# ROHAN CLAUDE CONTROL CENTER (RCC)

## বর্তমান অবস্থা: অসম্পূর্ণ development build (0.1.0)

এটি সম্পূর্ণ রিমোট কন্ট্রোল পণ্য নয় এবং 1.0.0 নয়। বর্তমান server একটি self-hosted, single-password manual account/session tracker; তথ্য Claude থেকে আসে না। Desktop shell-এ local preferences, SQLite account labels, locally observed hook-event timeline, startup option, tray behavior ও Emergency Stop আছে; Claude adapter ও remote relay বাস্তবে disconnected এবং Diagnostics সেটিই দেখায়। Claude Code hook পরিবর্তনটি opt-in **local metadata observer** মাত্র, dashboard-এ event পাঠায় না এবং permission approve/deny, question answer, বা session resume করে না। **ইন্টারনেটে উন্মুক্ত করবেন না; production ব্যবহারের জন্য প্রস্তুত নয়।** বিস্তারিত পরীক্ষিত/অনুপস্থিত বৈশিষ্ট্য [IMPLEMENTATION_STATUS.md](IMPLEMENTATION_STATUS.md)-এ।

### Windows EXE ডাউনলোড

- [সর্বশেষ Release থেকে সরাসরি EXE ডাউনলোড করুন](https://github.com/rohanmakesbd/Claude-Continue-agent/releases/latest/download/Rohan-Claude-Control-Center-Setup.exe) অথবা [Latest Release](https://github.com/rohanmakesbd/Claude-Continue-agent/releases/latest) খুলে Assets থেকে একই ফাইল নিন। সফল stable release প্রকাশ না হওয়া পর্যন্ত লিংকটি কাজ করবে না।
- Actions থেকে: GitHub → **Actions** → **Windows desktop build** → সর্বশেষ সফল run → **Artifacts** → `Rohan-Claude-Control-Center-Setup.exe` নির্বাচন করুন। নতুন workflow-এর artifact সরাসরি EXE, ZIP নয়; GitHub-এ সাইন ইন এবং উপযুক্ত access লাগতে পারে। Artifact ৯০ দিন রাখা হয় (repository নীতিতে কম হতে পারে)। পুরোনো run-গুলির artifact ZIP হতে পারে।

ডেস্কটপ শেলটি পরীক্ষামূলক ও অসম্পূর্ণ; এটি পূর্ণ RCC বা Claude remote control নয়।

### চালু করা (Docker Compose)

Docker এবং Compose ইনস্টল করুন। রিপোজিটরির রুটে `.env` তৈরি করুন:

```dotenv
POSTGRES_PASSWORD=choose_a_long_random_alphanumeric_password
RCC_PASSWORD=choose_another_long_random_password_at_least_16_chars
PUBLIC_ORIGIN=http://localhost:3000
```

Compose-এর database URL-এ বিশেষ অক্ষরের URL encoding প্রয়োজন, তাই উদাহরণে অক্ষর ও সংখ্যা ব্যবহার করুন। এই ফাইল কাউকে দেবেন না। এরপর:

```sh
docker compose up -d --build
docker compose exec app node src/server.js --migrate
```

কম্পিউটারে `http://localhost:3000` খুলে RCC_PASSWORD দিয়ে প্রবেশ করুন। অ্যাকাউন্ট যোগ করার পরে সেশন যোগ করুন এবং অবস্থা ম্যানুয়ালি পরিবর্তন করুন। অ্যাকাউন্ট মুছলে তার সব ট্র্যাক করা সেশন মুছে যাবে। বন্ধ করতে `docker compose down`; ডেটা ভলিউম রয়ে যাবে। `docker compose down -v` ডেটা মুছে ফেলে।

এই সেটআপ শুধু localhost-এ bind করে; ইন্টারনেট থেকে নিরাপদ প্রবেশ, TLS, এবং relay/WebSocket এখনো বাস্তবায়িত নয়। Owner UI-তে পাঁচ মিনিটের একবার-ব্যবহারযোগ্য device pairing code/QR, per-device short-lived access token, rotated refresh token এবং revocation আছে; তবে paired device এখনও read-only এবং desktop agent/remote control-এর সঙ্গে সংযুক্ত নয়। ফোনে claim করতে আগে RCC-তে sign in করুন, trusted device থেকে code তৈরি করুন, তারপর ফোনে code claim করুন। পাসওয়ার্ড/প্রকল্পে সংবেদনশীল তথ্য লিখবেন না। Owner browser sessions এখনও process-local এবং সার্ভার restart-এ শেষ হয়।

### অনুপস্থিত বৈশিষ্ট্য ও সীমাবদ্ধতা

- পরীক্ষাহীন Tauri ডেস্কটপ শেলের সোর্সে tray, startup ও স্থানীয় SQLite সেটিংস আছে। এটি কার্যকর local Claude agent নয়। কোনো EXE/release তৈরি বা যাচাই করা হয়নি; স্বাক্ষরিত updater নেই।
- ঐচ্ছিক Claude Code hook সরঞ্জাম শুধু স্থানীয় ফাইলে সীমিত metadata লিখে; এটি ড্যাশবোর্ডে যুক্ত নয় এবং বাস্তব Claude দিয়ে পরীক্ষিত নয়। Chrome extension কেবল বোতাম চাপলে দৃশ্যমান পৃষ্ঠায় সম্ভাব্য limit লেখার diagnostic দেখায়; account connection নয়। Claude Desktop/VS Code-এর স্বতন্ত্র adapter এবং প্রশ্ন/permission গ্রহণ বা উত্তর পাঠানো নেই।
- Device pairing/revocation APIs and owner UI exist, but paired devices are read-only; no desktop relay client, WebSocket, push notification, remote question/permission control, or remote command delivery exists. Auto-continue is not executed; the quota helper only classifies events. Model/effort control নেই। PWA-র manifest/service worker আছে; installability Android-এ পরীক্ষা করা হয়নি।
- বাংলা কেবল ইন্টারফেসের কিছু অংশে আছে; সম্পূর্ণ অনুবাদ নেই। ডেটা export, সম্পূর্ণ audit history ও automated cleanup নেই।
- এই সংস্করণে একটিমাত্র ভাগ করা সার্ভার পাসওয়ার্ড; MFA ও বহুব্যবহারকারী বিচ্ছিন্নতা নেই। Device token ও refresh rotation pairing-এর জন্য আছে, কিন্তু production security review করা হয়নি।

## English technical notes

### Implemented

Node 22/Fastify service, PostgreSQL schema migration, manually managed account and session records with account-scoped status updates, a responsive static UI, local password login, HttpOnly/SameSite session cookie, origin checks for state-changing requests, basic rate limiting, and a database-aware health endpoint. Password and session tokens are not stored in the database; sessions are process-local and expire after eight hours. Account/session data is plaintext in PostgreSQL. Do not use this as a substitute for the requested secure relay.

### Local development

Create a PostgreSQL database and export `DATABASE_URL`, `RCC_PASSWORD` (minimum 16 characters) and `PUBLIC_ORIGIN=http://localhost:3000`; see `.env.example`. Then:

```sh
npm ci
node src/server.js --migrate
npm start
npm run check
npm test
```

`node src/server.js --migrate` applies sorted numbered SQL files on each invocation. The current migrations are idempotent, but there is no migration-version ledger yet. `/health` returns 503 if PostgreSQL is unavailable. `PUBLIC_ORIGIN` must be an exact HTTPS origin, except localhost HTTP is accepted. This is not a complete deployment security design; do not expose it publicly. The service trusts no proxy headers, and the in-memory rate limit/session store is not suitable for a replicated service.

### Verification and releases

Unit tests cover security helper functions, not real Claude integrations or a running PostgreSQL instance. CI installs dependencies, checks JavaScript syntax, and runs unit tests. The Windows workflow builds an NSIS installer and uploads it as an unarchived EXE artifact. A successful push of a stable version tag such as `v1.0.0` also creates a GitHub Release with that same EXE. Publishing requires the repository to permit the workflow token to write contents. No signing keys or signed updater are configured; this link is not a claim that a release exists or that the installer is verified.

Self-hosted HTTPS/Render deployment, encrypted credential storage, automated migrations, reliable recovery and notification delivery require further implementation and review before deployment. Free hosting that sleeps cannot guarantee continuous notifications. The current application never stores Claude cookies or credentials.


### ঐচ্ছিক Claude Code hook (স্থানীয় metadata observer)

এটি Claude Code-এর hook settings-এ explicitly opted-in observer। এটি `SessionStart`, `SessionEnd`, `Stop`, `StopFailure`, `Notification`, `PermissionRequest`, `Elicitation`, `PreToolUse`, এবং `PostToolUse` নামের event-এ metadata রাখার চেষ্টা করে; installed Claude Code version-এর বাস্তব সমর্থন আগে যাচাই করুন। এটি কোনো event dashboard-এ পাঠায় না, event payload থেকে command/prompt/permission details রাখে না, এবং কোনো hook decision stdout-এ দেয় না। তাই এটি permission control, প্রশ্নের উত্তর, relay বা session resume নয়। Native quota notification-এ `quota_auto_resume_fired` দেখলে helper সেটিকে “আরেকটি Continue পাঠাবেন না” হিসেবে শ্রেণিবদ্ধ করে; এটি কোনো prompt পাঠায় না বা reset যাচাই করে না।

প্রথমে RCC-তে একটি Code account তৈরি করুন এবং সাইন ইন থাকা অবস্থায় `/api/state` থেকে তার UUID নিন। এই UUID সঠিক account-এর সঙ্গে মেলানো ব্যবহারকারীর দায়িত্ব; ভুল UUID দিলে event ভুলভাবে চিহ্নিত হবে। আলাদা Claude profile-এর জন্য উপযুক্ত settings file দিন। Node.js থাকতে হবে। settings file edit করার আগে Claude Code বন্ধ রাখুন; একই সময়ে অন্য কোনো প্রোগ্রাম settings পরিবর্তন করলে পরিবর্তন হারাতে পারে। প্রথমে read-only diagnostics চালান:

```sh
node integration/claude-code/manage.js diagnose ACCOUNT_UUID
node integration/claude-code/manage.js install ACCOUNT_UUID --yes
node integration/claude-code/manage.js remove ACCOUNT_UUID --yes
```

আলাদা settings file-এর জন্য `--settings PATH` যোগ করুন। install আগে settings backup করে, duplicate কমায় এবং unrelated hook সংরক্ষণ করে; `managed-settings.json` পরিবর্তন করে না। organization-managed rules user settings-এর বাইরে প্রযোজ্য হতে পারে—কোনো policy অতিক্রম করতে এই tool ব্যবহার করবেন না। `diagnose` CLI version, settings file, RCC registration এবং default managed-settings উপস্থিতি জানায়; সব Claude Code version compatibility প্রমাণ করে না। Node executable বা repository সরালে প্রথমে hook অপসারণ করুন। metadata `~/.rcc/claude-code-events.jsonl`-এ থাকে (Windows-এ user home), সর্বোচ্চ 2 MiB রাখার চেষ্টা করে। এতে account/session ID, event/time, প্রযোজ্য ক্ষেত্রে project-এর basename, এবং allowlisted quota notification type থাকে; transcript path বা prompt/command/tool payload থাকে না। এটি server/PostgreSQL/ফোনে পাঠানো হয় না। Permissions কেবল লক্ষ্য করা হয়, অনুমোদন বা অস্বীকার করা হয় না। বাস্তব Claude Code-এ পরীক্ষা করা হয়নি।

### Chrome diagnostic extension

Chrome-এর `chrome://extensions` খুলে Developer mode চালু করুন, **Load unpacked** নির্বাচন করে `extension` ফোল্ডার দিন। Claude-এর `https://claude.ai` ট্যাব খুলে extension-এর **Inspect current page** চাপুন। এটি শুধু দৃশ্যমান ইংরেজি লেখা থেকে সম্ভাব্য usage limit অনুমান করে; ভুল হতে পারে। কোনো credentials পড়ে না এবং কোনো event পাঠায় না। extension সরাতে একই পৃষ্ঠা থেকে Remove করুন।

### Windows build ও ডেস্কটপ শেল

`.github/workflows/windows.yml` ম্যানুয়ালি বা `v*` tag-এ Windows runner-এ Rust ও Node দিয়ে NSIS build চেষ্টা করে এবং successful হলে Actions artifact দেয়। সফল stable `vMAJOR.MINOR.PATCH` tag build একই EXE GitHub Release-এ প্রকাশ করে; updater artifact sign করা হয় না। এই শেলে tray menu, startup toggle ও SQLite সেটিংসের source আছে; কোনো relay, Claude integration বা background agent নেই। Windows build, tray ও startup বাস্তব Windows-এ যাচাই করা হয়নি। অ্যাপটি React নয় এবং পূর্ণ ডেস্কটপ product নয়।
