# **ROHAN CLAUDE CONTROL CENTER — সম্পূর্ণ Project Master Plan**

> এটি প্রকল্পের মূল Reference Document (Version 1.0.0 Target)। Development,
> Testing এবং Release-এর সময় এই নথিটিকেই মানদণ্ড ধরা হবে।
> বর্তমান বাস্তব অবস্থা দেখুন: [IMPLEMENTATION_STATUS.md](./IMPLEMENTATION_STATUS.md)

Current version: **0.1.0 → 1.0.0 (implemented)** · Repository: `rohanmakesbd/Claude-Continue-agent`

## সংজ্ঞা

- **সম্পন্ন:** কোড আছে এবং নির্দিষ্ট কাজ করার প্রমাণ আছে।
- **আংশিক:** কাঠামো তৈরি, কিন্তু সম্পূর্ণ কার্যকারিতা নেই।
- **বাকি:** মূল ফিচার বাস্তবায়িত হয়নি।
- **যাচাই হয়নি:** কোড থাকলেও বাস্তবে কাজ করে কি না পরীক্ষা করা হয়নি।

## ১. সফটওয়্যারটির মূল উদ্দেশ্য

ROHAN CLAUDE CONTROL CENTER তোমার Claude AI ব্যবহারের জন্য কেন্দ্রীয় Control Center।
মূল পাঁচটি সমস্যা:

1. Claude Usage Limit শেষ হলে স্বয়ংক্রিয়ভাবে পরিস্থিতি শনাক্ত ও বৈধভাবে Resume করা।
2. Claude প্রশ্ন করলে মোবাইলে Notification এবং উত্তর ফেরত পাঠানো।
3. Permission চাইলে মোবাইল থেকে Allow/Deny।
4. একাধিক Claude Account ও Session আলাদাভাবে পরিচালনা।
5. Windows, Mobile ও Browser — একটি কেন্দ্রীয় Dashboard।

### চূড়ান্ত ব্যবহারের উদাহরণ (Final User Journey)

1. Windows-এ Claude কাজ শুরু করল (Account A)।
2. তুমি কম্পিউটার থেকে চলে গেলে RCC Background Agent পর্যবেক্ষণ করে।
3. প্রশ্ন এলে ফোনে Notification (Options সহ)।
4. উত্তর দিলে RCC সঠিক Account ও Session-এ পৌঁছে দেয়।
5. Permission চাইলে ফোনে Allow/Deny request।
6. Limit শেষ হলে RCC অপেক্ষা করে Reset/Resume Status যাচাই করে।
7. কাজ আবার শুরু হলে একই Session — Duplicate Continue যায় না।
8. কাজ শেষ হলে ফোনে Completion Notification।

## ২. Architecture (ভবিষ্যৎ Development-এর ভিত্তি)

- **Windows Desktop:** Tauri 2 · Rust — Local Agent · Claude Adapters · SQLite
- **Secure Communication:** Authenticated WebSocket · Event Routing · Device Pairing
- **RCC Backend:** Node.js · Fastify · PostgreSQL — Session Manager · Notification · Relay
- **Mobile PWA:** Web Push · **Chrome Extension:** Website Adapter

### A. Windows Local Agent (সবচেয়ে গুরুত্বপূর্ণ অংশ)

Startup, Session পর্যবেক্ষণ, Claude Code সংযোগ, Backend-এ Event, Mobile-এর সিদ্ধান্ত গ্রহণ,
Reconnect, PC Restart-এ পুনরুদ্ধার, Emergency Stop।

### B. Claude Session Manager — দুই ধরনের Session

- **RCC Managed Session:** RCC নিজে Agent SDK দিয়ে চালায় — প্রশ্ন, Permission, উত্তর,
  Resume নিয়ন্ত্রণ সবচেয়ে বাস্তবসম্মত (`canUseTool` callback, `AskUserQuestion`,
  execution callback-এর উত্তর না পাওয়া পর্যন্ত অপেক্ষা, পরে Resume)।
- **External Session:** আগে থেকে চালু CLI/VS Code/Desktop Code Tab — পর্যবেক্ষণ ও
  সমর্থিত ক্ষেত্রে নিয়ন্ত্রণ (সীমিত)।

### C. Website ও Desktop Adapter — বাস্তব সীমা

| Platform | RCC-এর পরিকল্পিত ক্ষমতা |
|---|---|
| Claude Code CLI | পূর্ণ সমর্থিত Session Management (Managed) |
| Claude Code VS Code | Session Control ও Monitoring |
| Claude Desktop Code Tab | সমর্থিত Claude Code Integration |
| Claude Website সাধারণ Chat | দৃশ্যমান UI পর্যবেক্ষণ ও সীমিত UI Automation |
| Claude Desktop সাধারণ Chat | সমর্থিত হলে UI Automation; নইলে Monitoring Only |

Anthropic-এর নিজস্ব Claude Code Remote Control-ও আছে (ফোন/Browser/App থেকে Local
Session পরিচালনা; PC + `claude` process চালু থাকতে হয়) — এটি সাধারণ Chat-এর জন্য
সর্বজনীন API নয়; RCC এর সঙ্গে সামঞজস্য রাখবে।

## ৩. ১৮টি প্রধান Module

01 Dashboard · 02 Multi-Account Manager · 03 Session Manager · 04 Local Background Agent ·
05 Claude Code Integration · 06 Claude Website Integration · 07 Claude Desktop Integration ·
08 Auto Continue Engine · 09 Question Manager · 10 Permission Manager ·
11 Mobile Notification · 12 Remote Control · 13 Model Controller · 14 Effort Controller ·
15 Usage Monitor · 16 History & Analytics · 17 Security Manager ·
18 Auto Updater & Release Manager

## ৪. UI পরিকল্পনা

**Desktop Navigation:** Dashboard · Accounts · Sessions · Agent Manager · Auto Continue ·
Questions · Permissions · Devices · Notifications · Model & Effort · Usage Monitor ·
Integrations · History · Security · Updates · Settings · Diagnostics · About
(Dashboard-এ প্রথমেই দুটি Account-এর পৃথক Status Card।)

**Mobile PWA:** Home · Accounts · Questions · Permissions · Auto Continue · Devices ·
Notifications · Model & Effort · History · Settings

**Mobile Notification-এর চার ধরন:** Claude needs your decision (Question) ·
Permission Required (Approval) · Usage Limit Reached (Waiting) · Task Completed।

## ৫. Database

- **SQLite (Windows PC):** local labels, session metadata, agent settings, hook events,
  resume state, logs, pending offline events।
- **PostgreSQL (Online Backend):** profiles, installations, devices, accounts, sessions,
  tasks, pending questions/responses, permission requests/rules, usage events,
  resume attempts, push subscriptions, notification history, audit logs, version info।

প্রতিটি Account ও Session-এ Unique ID ও সম্পর্ক। একটি Account-এর তথ্য অন্যটির কাছে যাবে না।

## ৬. Security

HTTPS · WSS · QR/Code Pairing · Short-lived Access Token · Refresh Token Rotation ·
Device Revocation · Account Isolation · Encryption · Audit History · Emergency Stop

**Permission Rules তিন ভাগ:** Low Risk = পূর্বনির্ধারিত নির্দিষ্ট Allow Rule ·
Medium Risk = তোমার অনুমতি · High Risk = প্রতিবার স্পষ্ট অনুমতি। **কখনো Universal Allow-All থাকবে না।**

## ৭. Development Roadmap (নির্ভরতা অনুযায়ী ক্রম)

1. Repository ও Architecture + একক Data Contract
2. Local Background Agent (Startup, Tray, Event Queue, Reconnect, SQLite Recovery)
3. Claude Code Managed Session (Agent SDK, Session ID ধরে রাখা, Stream, Resume)
4. Interactive Question & Permission (`AskUserQuestion`, `canUseTool`, MCP Elicitation)
5. Secure Relay Backend (WS, Auth, Event Routing)
6. Mobile PWA ও Push (Install, Subscription, VAPID, Delivery)
7. Remote Question ও Approval Delivery (ফোনে সিদ্ধান্ত → মূল Session)
8. Auto Continue Engine (Usage Event, Reset Verification, Retry, Resume, Duplicate Prevention)
9. Multi-Account Completion (আলাদা Auth Context, Session, Usage, Permissions)
10. Website ও Desktop Adapter
11. Model ও Effort Controller
12. History ও Analytics
13. Production Security ও Deployment (HTTPS, PostgreSQL, Monitoring)
14. Auto Updater ও GitHub Release (Signed Update, Manifest, Rollback)
15. সম্পূর্ণ End-to-End Testing (দুই Account, Windows, Android, Session, Notification, Resume)
16. Final Product Release (Version 1.0.0, GitHub Release, EXE, PWA স্থায়ী ঠিকানা)

## ৮. Acceptance Tests (§11 — কোড থাকলেই সম্পন্ন নয়, প্রমাণ লাগবে)

| কাজ | সম্পন্ন হওয়ার প্রমাণ |
|---|---|
| Local Agent | Windows Login-এর পর চালু থাকে |
| Account Manager | দুটি পৃথক Account কাজ করে |
| Session Manager | মূল Session ID ধরে রাখে |
| Question Detection | প্রকৃত প্রশ্ন ফোনে পৌঁছে |
| Question Answer | ফোনের উত্তর একই Session-এ পৌঁছে |
| Permission | প্রকৃত Allow/Deny সিদ্ধান্ত কার্যকর |
| Auto Continue | Reset-এর পরে Session Resume |
| Duplicate Prevention | একই Continue দুবার যায় না |
| Push | Android ফোনে বাস্তব Notification |
| Remote Relay | বাইরে থেকেও Desktop-এর সংযোগ |
| Model/Effort Controller | প্রকৃত পরিবর্তন ও যাচাই |
| Auto Update | পুরনো ইনস্টল নতুন Signed Version পায় |
| GitHub Release | সরাসরি EXE Download কাজ করে |

## ৯. EXE Distribution ও Automatic Update

- GitHub Releases: `Rohan-Claude-Control-Center-Setup.exe` — এক ক্লিকে ডাউনলোড।
- Pipeline: নতুন Version Commit/Tag → Actions Windows Build → Signed Update Artifact →
  Release Asset + Update Manifest → পুরনো RCC নতুন Version শনাক্ত → Signature যাচাই → Install।
- Tauri Official Updater: Public Signing Key অ্যাপে, **Private Signing Key নিরাপদ
  GitHub Secret-এ**। **Signature Verification বন্ধ করা যাবে না।**

## ১০. Deployment

- **Windows PC:** Local Agent, Claude Code Session, Desktop Integration।
- **Online Backend:** Login, Pairing, WebSocket Relay, Push, Mobile Dashboard।
- Backend সবসময় উপলব্য; Hosting Sleep হলে Notification/Remote Control ব্যাহত হবে।
- PC বন্ধ থাকলে Local Session চালানো যাবে না — এটা কোনো সফটওয়্যার দিয়ে অতিক্রম সম্ভব নয়।

**Stack:** Tauri 2 + Rust · React/HTML UI · Claude Agent SDK · Chrome MV3 · React PWA ·
Node.js + Fastify · PostgreSQL + SQLite · WebSocket · Web Push + VAPID ·
GitHub Actions · GitHub Releases · Tauri Updater · Render বা Self-hosted

## ১১. সীমাবদ্ধতা (গোপন করা যাবে না)

- Managed Session-এর সবচেয়ে পরিষ্কার পথ = Agent SDK (Callback ব্যবস্থা সহ)।
- External Session-এ সমান ক্ষমতা ধরে নেওয়া যাবে না।
- Claude Website: সর্বজনীন Official Remote Control API ধরে নেওয়া যাবে না।
- Claude Desktop: Code Tab আর সাধারণ Chat আলাদা।
- **Auto Continue: Usage Limit বাইপাস করা যাবে না। প্রকৃত Reset ও Session Availability
  যাচাই করতে হবে। Anthropic-এর নেটিভ Auto Resume চললে RCC আবার Continue পাঠাবে না।**

## ১২. Version Plan

0.1.0 Shell · 0.2.0 Agent+Managed Session · 0.3.0 Question/Permission ·
0.4.0 Relay+Mobile · 0.5.0 Auto Continue · 0.6.0 Multi-account+Adapters ·
0.7.0 Model/Effort+History · 0.8.0 Production Security · 0.9.0 Beta · **1.0.0 Stable**

### 1.0.0 প্রকাশের আগে চূড়ান্ত শর্ত

Windows অ্যাপ বাস্তবে কাজ করবে · Local Agent চালু থাকবে · Account A ও B আলাদা ·
Managed Session কাজ করবে · প্রশ্ন ফোনে যাবে ও উত্তর Session-এ ফিরবে ·
Permission Allow/Deny কাজ করবে · Auto Continue বাস্তবে পরীক্ষিত ·
PWA install + Real Push · Remote Relay · Model/Effort পরিবর্তন ·
Signed Automatic Update · GitHub-এ Standalone EXE · Security ও Recovery টেস্ট ·
README ও Documentation সম্পূর্ণ।

## ১৩. চূড়ান্ত লক্ষ্য: RCC 1.0.0

Windows Background Agent · দুই বা বেশি Claude Account · Session Management ·
Automatic Resume · Mobile Question Answering · Remote Permission Approval ·
Usage Monitoring · Model ও Effort Control · Mobile Push Notification ·
Secure Remote Access · GitHub EXE Download · Automatic Software Updates।

> **কেন্দ্রবিন্দু:** Local Agent + Claude Session Controller + Secure Remote Relay +
> Mobile Decision System — এই চারটি একসঙ্গে না চললে মূল উদ্দেশ্য পূরণ হবে না।
> UI সাজানো দ্বিতীয় পর্যায়ের বিষয়।

## Official Technical References

- [Claude Agent SDK — Handle approvals and user input](https://code.claude.com/docs/en/agent-sdk/user-input)
- [Claude Agent SDK — Session management](https://code.claude.com/docs/en/agent-sdk/sessions)
- [Claude Code Hooks](https://code.claude.com/docs/en/hooks)
- [Claude Code Remote Control](https://code.claude.com/docs/en/remote-control)
- [Tauri 2 Signed Updater](https://v2.tauri.app/plugin/updater/)
- [Tauri GitHub Actions Pipeline](https://v2.tauri.app/distribute/pipelines/github/)
