# RuXt AI Studio – Status Audit & Roadmap to v3.0

_Audit date: 2026-12-01. Percentages are honest estimates from reading the code and running `npm test` (112 pass, 33 skipped, 0 fail). GSC and the non-Blender agents were not deeply audited._

## 1. Where the project is today (~55% of "finished product")

| Area | Done | Notes |
|---|---|---|
| Electron shell, embedded server, SQLite, installer/CI | 80% | `dist`/portable builds, CI on win+linux. Mac/Linux desktop automation = 501. |
| Multi-provider AI bridge (Gemini, OpenAI, Claude API/CLI, Ollama, OpenRouter, xAI, Cursor, Antigravity) | 80% | Cascade fallback exists. Needs per-provider health + cost/usage tracking. |
| Single-agent chat + MCP tools + approvals + audit + live streaming | 75% | Solid: tool approval modes, per-app locks, audit log, memory. |
| Agent packages / marketplace / import-export / manifest validation | 75% | sha256, permission display, safe archive. Catalog is static (19 items). |
| Agent Studio (custom agent UI) | 65% | Works; no visual builder / test sandbox. |
| Windows vision/desktop operator + safety gate + loop guard | 70% | Good safety. Windows-only. |
| Blender agent (Omer) | 65% | Real MCP + addon + tests. Others (CapCut, Figma, Cursor, Lina) ~40–50%, uneven. |
| Onboarding / first-run | 85% | |
| Kanban / Tasks | 55% | CRUD only; tasks are not linked to real agent runs. |
| **Boardroom + autonomous pipeline (team work)** | **~20%** | **See below – this is the biggest gap.** |
| **"My Teams"** | **~15%** | Stored only in browser `localStorage`; the server does not know teams exist. |
| Supervisor (quality review) | 35% | Reviews canned text, not real output. |
| Tests | 50% | Server unit tests ok; zero UI tests; no E2E; 33 tests need the Electron ABI. |
| Code health / UI architecture | 35% | `App.jsx` 4,996 lines, `SettingsView.jsx` 2,824 – one-file monolith. |

### Why team collaboration does not work end-to-end yet (verified in code)
- `server/services/orchestrator.js` → `executeTaskStep()` **does not call any agent.** It picks a hard-coded text template by keyword (`frontend`, `backend`, `seo`, `tax` …) and stores that as the "deliverable". `runAutonomousPipeline()` just loops it. So "agents collaborate" is currently a simulation.
- Project categories (car rental, e-commerce, tourism…) and specialists (`julian-vance`, `damon-cole`…) are **hard-coded regex/slug lists**; `damon-cole` isn't even a shipped agent folder.
- The "handoff" is only a list of previous task titles pasted into the text; the next agent never receives the previous agent's real output or files.
- Agents that *do* work for real (Omer/Blender via MCP) are never invoked by the pipeline.
- Teams in the UI are not sent to the backend; the Boardroom picks its squad by keyword, ignoring your team.

## 2. Target: what "next level" means

1. **Give a task to a team → agents really work, hand off real artifacts, and finish end-to-end** (plan → execute → review → fix → deliver), pausable/resumable, with live view.
2. **Brand-new UI** (design system, mission-control layout), replacing the monolith.
3. Everything else in section 1 raised to ≥ 90%.

## 3. Plan

### Phase 1 – Real team execution engine (core; ~2–3 weeks)
1. **Team model on the server**: `teams`, `team_members` (agent, role, order/capability) tables + `/api/teams` CRUD. Migrate localStorage teams.
2. **Mission model**: `missions` → `steps` (DAG: dependencies, assignee, status, inputs, outputs, attempts) + `mission_events` log. Replaces the template-based `executeTaskStep`.
3. **Planner (leader agent)**: LLM turns the goal into a step DAG using the *team's real capabilities* (read from manifests/skills/MCP tools), not regexes.
4. **Worker runner**: each step runs the assigned agent through the existing chat/tool loop (`agentTools`, MCP, approvals, memory), with a step brief + upstream outputs.
5. **Artifact store**: per-mission workspace folder; steps write/read files; hand-off passes artifact refs + summaries (not just titles).
6. **Review loop**: Supervisor reviews real output against acceptance criteria → pass / request-changes (bounded retries) / escalate to user.
7. **Agent-to-agent messaging**: a step can ask a teammate a question or delegate a sub-step (bounded depth), all logged.
8. **Control & safety**: pause/resume/cancel, budget caps (steps, tokens, time), approvals reused, crash-safe resume from DB, per-app locks respected.
9. **Tests**: deterministic fake-provider E2E (3-agent mission completes, a failing step retries, cancel works).

### Phase 2 – New UI (parallel with late Phase 1; ~2–3 weeks)
1. **Decompose** `App.jsx`/`SettingsView.jsx` into routes + feature folders (`features/missions`, `agents`, `teams`, `chat`, `settings`), state store (Zustand), React Router, data layer (TanStack Query + SSE hooks).
2. **Design system**: tokens (color/type/spacing, dark+light), component kit (Button, Card, Drawer, Tabs, Toast, Command palette), Tailwind config, motion rules.
3. **New layout**: left rail (Home, Missions, Teams, Agents, Marketplace, Settings) + command palette (Ctrl+K) + right "activity" drawer.
4. **Mission Control screen (the hero)**: goal box → live DAG/timeline, per-agent lanes with streaming output, artifacts panel, approve/pause/redirect controls, final deliverable view.
5. **Team Builder**: drag agents into a team, set leader/supervisor, see merged capabilities.
6. **Agent Studio v2**: visual manifest/permissions editor + test chat. Unified onboarding in the new style.
7. Accessibility pass (keyboard, contrast), responsive, i18n scaffold (EN/සිං).

### Phase 3 – Raise existing features to ~90% (~2 weeks, can overlap)
- **Agents**: pick a quality bar per shipped agent (CapCut, Figma, Cursor, Lina, Rex): working MCP tools, SKILL.md, a smoke test; remove or mark "experimental" the ones that can't pass. Remove duplicate `elena-voss-chess/elena-voss-chess` nesting and committed binaries (`tools/*`, `.canvas-updated`).
- **Providers**: health check, usage/cost counters, model picker refresh, clear error surfaces.
- **Marketplace**: remote signed catalog + update checks (static list today).
- **Memory**: cross-mission shared team memory + search.
- **Tasks/Kanban**: becomes a view over mission steps (single source of truth).
- **GSC**: audit then complete or park.

### Phase 4 – Quality, security, release (~1–2 weeks)
- Tests: UI component tests (Vitest/RTL), Playwright E2E on the Electron app, run the 33 Electron-ABI tests in CI.
- Security: threat-review of MCP launch rules, approval bypass, secret storage; dependency audit; signed installer + auto-update (electron-updater already configured for GitHub).
- Performance: large-run virtualization, DB indexes, log rotation (`data/`, `dist/`, `release/` must stay out of git).
- Docs: README rewrite, in-app help, "build your first team" tutorial, CHANGELOG, v3.0.0 release.

## 4. Suggested order & milestones
1. **M1 (end wk 3):** a 3-agent mission runs for real from API/CLI, with review loop and tests.
2. **M2 (end wk 5):** new Mission Control + Team Builder UI on the real engine.
3. **M3 (end wk 7):** all shipped agents ≥ 90% or marked experimental; marketplace/providers polished.
4. **M4 (end wk 8):** E2E suite green on CI, signed installer, v3.0.0.

## 5. Immediate decisions needed
- Keep Electron + React + Tailwind, or restyle only? (Recommended: keep stack, new design system.)
- Which provider is the default for planning/leader work in tests and demos?
- Which agents are "tier 1" for v3.0 (recommend: Omer/Blender, Julian/frontend, Supervisor, + 1–2 others)?
