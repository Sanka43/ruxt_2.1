# RuXt AI Studio – Business Plan

_Draft v1 · 2026-12-02 · Based on the repo state (v2.2.0) and `ROADMAP.md`. All market sizes, prices and financial figures below are **assumptions to validate**, not measured data._

---

## 1. Executive summary

**RuXt AI Studio** is a Windows desktop app that lets non-technical people and small teams run **specialist AI agents on their own computer** – chat with them, give them tasks, let them operate desktop apps (Blender, CapCut, Figma, browser…) behind a safety/approval gate, and install more agents from a marketplace.

- **Zero-config:** double-click `.exe`, no Node.js/terminal. Embedded engine + local SQLite.
- **Bring your own AI:** Gemini, OpenAI, Claude, Ollama (local), OpenRouter, xAI… with automatic fallback. Users pay providers directly; RuXt adds no token markup.
- **Trust by design:** approval gate for risky actions, loop guard, audit log, per-agent permission display, sha256-verified agent packages.
- **Direction (v3.0):** "give a task to a *team* of agents and get a finished deliverable" (Mission Control).

**Business model:** free core app → paid Pro/Team tiers + agent marketplace revenue share + paid custom-agent services (fast early cash).

**Goal (36 months, illustrative):** ~4,000 paying users, ~$0.5M annual revenue, profitable, bootstrapped (optional small seed).

---

## 2. Problem & opportunity

| Problem | Who feels it |
|---|---|
| AI chatbots *talk* but don't *do* work inside the user's real apps/files | Freelancers, creators, small agencies |
| Agent frameworks (CrewAI, LangGraph, AutoGPT-style) need Python/Node skills | Non-developers |
| Cloud agents want your files, logins and screen on someone else's server | Privacy-conscious users, SMBs, regulated work |
| Hiring specialists (designer, SEO, accountant, video editor) is expensive | Solo founders, small businesses, esp. in emerging markets |
| Every AI vendor locks you into its own model and pricing | Anyone who wants cost control |

**Opportunity:** a *local-first, model-agnostic, safe* "AI workforce on my PC" for people who will never touch a terminal.

---

## 3. Product

### Today (≈55% of a finished product, per ROADMAP audit)
- Electron shell + embedded Express engine + SQLite; NSIS installer & portable build; auto-update via GitHub Releases.
- Multi-provider AI bridge with cascade fallback.
- Single-agent chat with MCP tools, approval modes, audit log, memory, live streaming.
- Agent packages: import/export, manifest validation, permission display, sha256; static catalog (~19 items).
- Windows vision/desktop operator with safety gate and loop guard.
- Specialist agents (Blender strongest at ~65%; others 40–50%).
- First-run setup guide (done ~85%).

### Not yet real (be honest with customers & investors)
- **Team collaboration/Boardroom is ~20%** – the orchestrator currently returns template text instead of calling agents. This is the headline v3.0 feature and the biggest delivery risk.
- UI is a 5,000-line monolith; no UI/E2E tests; Mac/Linux desktop automation unsupported.

### Product roadmap → business milestones
| Milestone | Product outcome | Business unlock |
|---|---|---|
| M1 (wk 3) | 3-agent mission runs end-to-end | Demo-able story, first paying pilots |
| M2 (wk 5) | Mission Control + Team Builder UI | Public beta, waitlist, launch video |
| M3 (wk 7) | Tier-1 agents ≥90%, rest marked experimental | Pro tier can be charged honestly |
| M4 (wk 8) | E2E CI green, signed installer, v3.0.0 | Paid launch, marketplace opens to creators |

---

## 4. Target customers (in priority order)

1. **Freelancers & content creators** (video, 3D, design, SEO) – want a "junior assistant" operating their tools. *Beachhead.*
2. **Small agencies / dev & marketing shops (2–20 people)** – want repeatable team workflows, shared agents.
3. **SMBs in South Asia / emerging markets** – can't afford specialists; need Sinhala/local-language UI (i18n scaffold already planned).
4. **Agent creators** (supply side) – developers/prompt engineers who build and sell agent packages.
5. **Later:** privacy-sensitive firms (accounting, legal, clinics) wanting on-prem + local models via Ollama.

---

## 5. Competitive landscape

| Category | Examples | Their edge | RuXt's angle |
|---|---|---|---|
| Big-vendor agents / desktop apps | ChatGPT agent/Operator, Claude desktop & Claude Code, Gemini apps | Best models, huge distribution | Model-agnostic, no lock-in, local-first, specialist personas, marketplace |
| Autonomous cloud agents | Manus, similar | Polished, hosted | Your data stays on your PC; no subscription for compute |
| Dev agent frameworks | CrewAI, LangGraph, AutoGen | Flexible, free | No coding required; GUI, installer, safety gate |
| Automation tools | Zapier, n8n, Make | Integrations, reliability | Agents handle *unstructured* desktop work, not just API flows |
| Computer-use open source | Open Interpreter, UI-TARS-style projects | Free, hackable | Packaged product, approvals, audit, marketplace |

**Honest read:** the big vendors can copy "agent on desktop". RuXt must win on **trust (permissions/approvals), openness (any model), vertical specialist agents, and community marketplace** – not on raw model quality.

---

## 6. Business model & pricing (assumptions – test with real users)

| Stream | Offer | Price (initial hypothesis) |
|---|---|---|
| **Free** | Core app, 2–3 starter agents, single-agent chat, BYO key | $0 (growth engine) |
| **Pro** | All tier-1 agents, Mission Control (teams), unlimited memory, priority updates, desktop-automation agents | **$12–19 / month** or ~$120–180 / year |
| **Team** | Shared teams/agents/memory, audit export, central settings | **$29–39 / seat / month**, min 3 seats |
| **Marketplace** | Paid agent packages by third-party creators | **20–30% platform fee** |
| **Custom agents (service)** | Build/tune a specialist agent or team for a client's workflow | **$500–3,000 per project** |
| **Enterprise / on-prem** (Year 2+) | Local-model bundle, SSO, support SLA | $5k+/yr per org |

Principles: never mark up AI tokens; free tier must be genuinely useful; lifetime/early-bird deals only for the first ~200 buyers to fund runway.

---

## 7. Go-to-market

**Phase 0 – Now → v3.0 (wks 0–8): earn while building**
- Sell **custom-agent services** to 3–5 local SMBs/agencies using the existing agents (fastest cash, best product feedback).
- Build in public: short demo videos (Blender agent building a scene, SEO agent auditing a site, desktop operator with approval gate).
- Waitlist landing page; Discord/Telegram community; Sinhala + English content.

**Phase 1 – Launch (months 3–6)**
- Public v3.0 on GitHub Releases + website; Product Hunt / Hacker News / Reddit (r/LocalLLaMA, r/blender, r/SideProject) / YouTube creators.
- Partner with 5–10 creators to publish launch agents in the marketplace.
- Pro tier + early-bird annual plan.

**Phase 2 – Scale (months 6–18)**
- Template library ("Build a landing page team", "YouTube editing team").
- Referral program, agency partnerships, student/educator discounts.
- Mac/Linux support, mobile companion (optional).

**Channels ranked:** (1) demo videos/YouTube/TikTok, (2) open-source/community goodwill, (3) marketplace creators bringing their own audiences, (4) direct outreach to agencies, (5) paid ads only after payback is proven.

---

## 8. Operations & team

- **Now:** founder-led (product + engineering). Heavy use of AI coding assistance keeps cost low.
- **Hire/contract order:** (1) part-time UI/UX designer for the new design system, (2) QA/E2E + support, (3) second engineer (agents/MCP), (4) community/marketing lead.
- **Infrastructure (small):** GitHub Releases for distribution, a tiny licensing/catalog server + payments (Stripe / Paddle / Lemon Squeezy – a merchant-of-record handles tax), signed Windows installer (code-signing cert), error reporting with explicit user consent.
- **Support:** in-app support bundle already exists; add docs site, community forum.

---

## 9. Financial projection (illustrative, conservative)

**Assumptions:** ~3% of active users convert to paid; blended paid ARPU ≈ $14/month; services and marketplace grow slowly; solo/small team.

| | Year 1 | Year 2 | Year 3 |
|---|---:|---:|---:|
| Total installs (cumulative) | 8,000 | 35,000 | 100,000 |
| Paying users (end of year) | 200 | 1,200 | 4,000 |
| Subscription revenue | $17k | $118k | $437k |
| Marketplace fees | – | $10k | $50k |
| Custom-agent services / Team / Enterprise | $24k | $36k | $60k |
| **Total revenue** | **≈ $41k** | **≈ $164k** | **≈ $547k** |
| Costs (tools, signing, infra, contractors, marketing, salaries from Y2) | ≈ $12k | ≈ $60k | ≈ $220k |
| **Operating result** | **≈ +$29k** | **≈ +$104k** | **≈ +$327k** |

Costs are deliberately lean; if hiring faster than above, expect Year 2 near break-even. **Break-even is mainly driven by paying users reaching ~150–250** at lean cost. Rebuild this sheet with real conversion data after the first 90 days of launch.

**Funding:** bootstrap via services + early-bird sales. Optional **$50–100k pre-seed** only if used for: design system/UI, signed Mac/Windows builds, 6-month marketing push.

---

## 10. KPIs

- Activation: % of installs that connect an AI and complete one agent task in 24h (target ≥ 40%).
- Retention: week-4 active (target ≥ 25%).
- Conversion: free → paid (target 3%).
- Missions completed per active user per week (v3.0 core metric).
- Approval-gate deny rate and zero security incidents.
- Marketplace: # creators, # paid packages, GMV.
- Support load per 100 users; crash-free sessions ≥ 99%.

---

## 11. Risks & mitigations

| Risk | Impact | Mitigation |
|---|---|---|
| **Team engine not finished** (ROADMAP: ~20%) | Headline feature missing at launch | Treat M1 as gate; don't sell "teams" until the 3-agent E2E test passes; market single-agent value meanwhile |
| **Provider terms of service** – bridges via CLIs/subscription logins (Claude CLI, Cursor, Antigravity) may breach vendor terms or break without notice | Account bans, broken features | Legal review of each bridge; prefer official API keys + Ollama as supported paths; mark others experimental |
| Big vendors ship the same thing | Commoditisation | Compete on openness, specialists, marketplace, local-first trust |
| **Security of desktop control & third-party agents** (prompt injection, malicious packages) | Brand-destroying incident | Keep approval gate, signed catalog, sandboxed MCP launch rules, threat review in Phase 4 |
| Windows-only | Smaller market | Mac/Linux roadmap; chat/agents already cross-platform |
| Code health (monolith, thin tests) | Slow dev, bugs | Phase 2 refactor + E2E in CI |
| IP/licence issues (bundled skills, agent personas, trademarks, committed binaries) | Legal exposure | Audit third-party content, remove binaries, check "RuXt" trademark, add EULA & privacy policy |
| AI cost/abuse by users' keys | Support burden | Budget caps per mission, usage counters (planned) |
| Founder bandwidth | Delays | Services income funds contractors; strict scope per milestone |

---

## 12. Legal & compliance checklist

- EULA, privacy policy ("data stays local" claims must be accurate; disclose what each AI provider receives).
- Company registration (Sri Lanka or a Stripe-Atlas-style entity) and a payment route that works from Sri Lanka (merchant-of-record such as Paddle/Lemon Squeezy simplifies tax and payouts).
- Open-source licence decision (open-core vs. closed) – affects community and marketplace strategy.
- Code-signing certificate to avoid Windows SmartScreen warnings.
- Creator agreement for marketplace (liability, revenue share, takedown rights).

---

## 13. Next 30 days

1. Finish ROADMAP **M1** (real 3-agent mission, review loop, tests).
2. Decide open-core vs. closed licence + pick brand/domain; check trademark.
3. Land **3 paid pilots** (custom-agent service) from local agencies/SMBs.
4. Publish a landing page + waitlist and 3 demo videos.
5. Set up payments (merchant-of-record) and a signed installer.
6. Legal pass on provider bridges and bundled content.
7. Interview 20 target users: price sensitivity, must-have agents, willingness to pay.

---

## 14. Decisions needed from the founder

- Open-core or closed source?
- Target first: creators (Blender/CapCut/Figma) or agencies (web/SEO/dev teams)?
- Which 3–5 agents are tier-1 for the paid launch?
- Bootstrap only, or seek a small pre-seed?
