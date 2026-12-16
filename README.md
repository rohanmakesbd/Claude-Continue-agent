# ROHAN CLAUDE CONTROL CENTER (RCC)

## বর্তমান অবস্থা: অসম্পূর্ণ ভিত্তি

এটি সম্পূর্ণ রিমোট কন্ট্রোল পণ্য নয়। বর্তমানে একটি স্ব-হোস্টেড, এক-ব্যবহারকারীর ম্যানুয়াল অ্যাকাউন্ট ও সেশন তালিকা আছে। অ্যাকাউন্টের নাম, প্ল্যাটফর্ম, সেশনের নাম, প্রকল্প ও অবস্থা নিজে লিখতে হয়। এই তথ্য Claude থেকে আসে না। কোনো Claude অ্যাকাউন্টে লগইন করা হয় না এবং কোনো নির্দেশ পাঠানো হয় না। **ইন্টারনেটে উন্মুক্ত করবেন না; উৎপাদন ব্যবহারের জন্য প্রস্তুত নয়।**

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

এই সেটআপ শুধু localhost-এ bind করে; ফোন থেকে বা বাইরের নেটওয়ার্ক থেকে নিরাপদ প্রবেশ, device pairing, এবং TLS এখনো বাস্তবায়িত নয়। পাসওয়ার্ড/প্রকল্পে সংবেদনশীল তথ্য লিখবেন না। ব্রাউজার সেশন সার্ভার রিস্টার্টে শেষ হয়।

### অনুপস্থিত বৈশিষ্ট্য ও সীমাবদ্ধতা

- পরীক্ষাহীন Tauri ডেস্কটপ শেলের সোর্সে tray, startup ও স্থানীয় SQLite সেটিংস আছে। এটি কার্যকর local Claude agent নয়। কোনো EXE/release তৈরি বা যাচাই করা হয়নি; স্বাক্ষরিত updater নেই।
- ঐচ্ছিক Claude Code hook সরঞ্জাম শুধু স্থানীয় ফাইলে সীমিত metadata লিখে; এটি ড্যাশবোর্ডে যুক্ত নয় এবং বাস্তব Claude দিয়ে পরীক্ষিত নয়। Chrome extension কেবল বোতাম চাপলে দৃশ্যমান পৃষ্ঠায় সম্ভাব্য limit লেখার diagnostic দেখায়; account connection নয়। Claude Desktop/VS Code-এর স্বতন্ত্র adapter এবং প্রশ্ন/permission গ্রহণ বা উত্তর পাঠানো নেই।
- Auto-continue, push notification, relay, WebSocket, device pairing ও revocation নেই। Model/effort control নেই। একটি মৌলিক PWA manifest ও static-asset service worker আছে; installability Android-এ পরীক্ষা করা হয়নি।
- বাংলা কেবল ইন্টারফেসের কিছু অংশে আছে; সম্পূর্ণ অনুবাদ নেই। ডেটা export, সম্পূর্ণ audit history ও automated cleanup নেই।
- এই সংস্করণে একটিমাত্র ভাগ করা সার্ভার পাসওয়ার্ড; refresh token, MFA, per-device পরিচয় ও বহুব্যবহারকারী বিচ্ছিন্নতা নেই। Production security review করা হয়নি।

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

The migration is idempotent for the initial schema, but there is no versioned migration runner yet. `/health` returns 503 if PostgreSQL is unavailable. `PUBLIC_ORIGIN` must be an exact HTTPS origin, except localhost HTTP is accepted. This is not a complete deployment security design; do not expose it publicly. The service trusts no proxy headers, and the in-memory rate limit/session store is not suitable for a replicated service.

### Verification and releases

Unit tests cover security helper functions, not real Claude integrations or a running PostgreSQL instance. CI installs dependencies, checks JavaScript syntax, and runs unit tests. The Windows workflow builds an NSIS installer and uploads it as an unarchived EXE artifact. A successful push of a stable version tag such as `v1.0.0` also creates a GitHub Release with that same EXE. Publishing requires the repository to permit the workflow token to write contents. No signing keys or signed updater are configured; this link is not a claim that a release exists or that the installer is verified.

Self-hosted HTTPS/Render deployment, encrypted credential storage, automated migrations, reliable recovery and notification delivery require further implementation and review before deployment. Free hosting that sleeps cannot guarantee continuous notifications. The current application never stores Claude cookies or credentials.


### ঐচ্ছিক Claude Code hook (স্থানীয় পরীক্ষামূলক ব্যবহার)

প্রথমে RCC-তে একটি Code account তৈরি করুন এবং সাইন ইন থাকা অবস্থায় `/api/state` থেকে তার UUID নিন। এই UUID সঠিক account-এর সঙ্গে মিলানো ব্যবহারকারীর দায়িত্ব; ভুল UUID দিলে event ভুলভাবে চিহ্নিত হবে। আলাদা Claude profile-এর জন্য উপযুক্ত settings file নির্দিষ্ট করুন। Node.js থাকতে হবে। settings file edit করার আগে Claude Code বন্ধ রাখুন; একই সময়ে অন্য কোনো প্রোগ্রাম settings পরিবর্তন করলে পরিবর্তন হারাতে পারে।

```sh
node integration/claude-code/manage.js install ACCOUNT_UUID --yes
node integration/claude-code/manage.js remove ACCOUNT_UUID --yes
```

একটি আলাদা settings file-এর জন্য command-এর শেষে `--settings PATH` যোগ করুন। tool বর্তমান file-এর backup করে এবং নিজস্ব hook ছাড়া অন্য hook সংরক্ষণ করে; managed-settings.json পরিবর্তন করে না। পরিবর্তনের আগে backup যাচাই করুন। Node executable বা repository সরালে প্রথমে hook অপসারণ করুন। metadata `~/.rcc/claude-code-events.jsonl`-এ জমা হয় (Windows-এ user home)। ফাইলে account UUID, Claude session ID, event type ও সময় থাকে, প্রশ্ন/command/text থাকে না। ফাইল নিজে নিয়মিত মুছতে হবে; এটি PostgreSQL বা ফোনে পাঠানো হয় না। Permissions কেবল লক্ষ্য করা হয়, অনুমোদন বা অস্বীকার করা হয় না। সত্যিকারের Claude Code-এ পরীক্ষা করা হয়নি।

### Chrome diagnostic extension

Chrome-এর `chrome://extensions` খুলে Developer mode চালু করুন, **Load unpacked** নির্বাচন করে `extension` ফোল্ডার দিন। Claude-এর `https://claude.ai` ট্যাব খুলে extension-এর **Inspect current page** চাপুন। এটি শুধু দৃশ্যমান ইংরেজি লেখা থেকে সম্ভাব্য usage limit অনুমান করে; ভুল হতে পারে। কোনো credentials পড়ে না এবং কোনো event পাঠায় না। extension সরাতে একই পৃষ্ঠা থেকে Remove করুন।

### Windows build ও ডেস্কটপ শেল

`.github/workflows/windows.yml` ম্যানুয়ালি বা `v*` tag-এ Windows runner-এ Rust ও Node দিয়ে NSIS build চেষ্টা করে এবং successful হলে Actions artifact দেয়। সফল stable `vMAJOR.MINOR.PATCH` tag build একই EXE GitHub Release-এ প্রকাশ করে; updater artifact sign করা হয় না। এই শেলে tray menu, startup toggle ও SQLite সেটিংসের source আছে; কোনো relay, Claude integration বা background agent নেই। Windows build, tray ও startup বাস্তব Windows-এ যাচাই করা হয়নি। অ্যাপটি React নয় এবং পূর্ণ ডেস্কটপ product নয়।
