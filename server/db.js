import Database from 'better-sqlite3';
import path from 'path';
import fs from 'fs';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Determine safe storage path
function getDataDirectory() {
  if (process.env.RUXT_DATA_DIR) {
    return process.env.RUXT_DATA_DIR;
  }
  // If running in packaged app on Windows
  if (process.env.APPDATA && process.env.NODE_ENV === 'production') {
    return path.join(process.env.APPDATA, 'RuXt', 'data');
  }
  // macOS fallback in production
  if (process.platform === 'darwin' && process.env.NODE_ENV === 'production') {
    const home = process.env.HOME || process.env.USERPROFILE || '';
    return path.join(home, 'Library', 'Application Support', 'RuXt', 'data');
  }
  // Linux fallback in production
  if (process.platform === 'linux' && process.env.NODE_ENV === 'production') {
    const home = process.env.HOME || process.env.USERPROFILE || '';
    return path.join(home, '.config', 'RuXt', 'data');
  }
  // Default to local project data folder
  return path.join(process.cwd(), 'data');
}

const dataDir = getDataDirectory();
if (!fs.existsSync(dataDir)) {
  fs.mkdirSync(dataDir, { recursive: true });
}

const dbPath = path.join(dataDir, 'ruxt.sqlite');
const db = new Database(dbPath);
db.pragma('journal_mode = WAL');

// Initialize tables
db.exec(`
  CREATE TABLE IF NOT EXISTS settings (
    key TEXT PRIMARY KEY,
    value TEXT,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS agents (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    slug TEXT UNIQUE NOT NULL,
    role TEXT,
    description TEXT,
    version TEXT DEFAULT '1.0.0',
    avatar TEXT,
    ui_entry TEXT,
    manifest TEXT,
    installed_at DATETIME DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS chat_sessions (
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    agent_id TEXT,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS chat_messages (
    id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL,
    role TEXT NOT NULL,
    content TEXT NOT NULL,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY(session_id) REFERENCES chat_sessions(id) ON DELETE CASCADE
  );

  CREATE TABLE IF NOT EXISTS tasks (
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    description TEXT,
    status TEXT DEFAULT 'pending',
    priority TEXT DEFAULT 'medium',
    agent_id TEXT,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS activity_logs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    type TEXT NOT NULL,
    message TEXT NOT NULL,
    details TEXT,
    timestamp DATETIME DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS agent_dispatches (
    id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL,
    leader_slug TEXT NOT NULL,
    specialist_slug TEXT NOT NULL,
    status TEXT DEFAULT 'completed',
    brief TEXT NOT NULL,
    result TEXT,
    sub_chat TEXT,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY(session_id) REFERENCES chat_sessions(id) ON DELETE CASCADE
  );

  CREATE TABLE IF NOT EXISTS boardroom_sessions (
    id TEXT PRIMARY KEY,
    session_id TEXT,
    topic TEXT NOT NULL,
    decision TEXT,
    status TEXT DEFAULT 'deliberating',
    squad_name TEXT DEFAULT 'RuXt Specialist Executive Board',
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS boardroom_messages (
    id TEXT PRIMARY KEY,
    boardroom_id TEXT NOT NULL,
    agent_slug TEXT NOT NULL,
    agent_name TEXT NOT NULL,
    agent_role TEXT NOT NULL,
    message TEXT NOT NULL,
    phase TEXT DEFAULT 'debate',
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY(boardroom_id) REFERENCES boardroom_sessions(id) ON DELETE CASCADE
  );

  -- Team Action Flow: a team has a leader; the user gives the leader a mission; the leader plans it,
  -- the user approves at gates, the members do the steps.
  CREATE TABLE IF NOT EXISTS teams (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    description TEXT DEFAULT '',
    leader_slug TEXT NOT NULL DEFAULT 'ruxt',
    supervisor_slug TEXT,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS team_members (
    team_id TEXT NOT NULL,
    agent_slug TEXT NOT NULL,
    role TEXT DEFAULT '',
    position INTEGER DEFAULT 0,
    PRIMARY KEY (team_id, agent_slug),
    FOREIGN KEY(team_id) REFERENCES teams(id) ON DELETE CASCADE
  );

  CREATE TABLE IF NOT EXISTS missions (
    id TEXT PRIMARY KEY,
    team_id TEXT NOT NULL,
    goal TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'planning',
    summary TEXT DEFAULT '',
    plan TEXT,
    questions TEXT,
    answers TEXT,
    revision INTEGER DEFAULT 0,
    error TEXT,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY(team_id) REFERENCES teams(id) ON DELETE CASCADE
  );

  CREATE TABLE IF NOT EXISTS mission_steps (
    id TEXT PRIMARY KEY,
    mission_id TEXT NOT NULL,
    idx INTEGER NOT NULL,
    title TEXT NOT NULL,
    description TEXT DEFAULT '',
    assignee_slug TEXT NOT NULL,
    depends_on TEXT DEFAULT '[]',
    acceptance TEXT DEFAULT '',
    status TEXT NOT NULL DEFAULT 'pending',
    output TEXT,
    attempts INTEGER DEFAULT 0,
    FOREIGN KEY(mission_id) REFERENCES missions(id) ON DELETE CASCADE
  );

  CREATE TABLE IF NOT EXISTS mission_approvals (
    id TEXT PRIMARY KEY,
    mission_id TEXT NOT NULL,
    gate TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending',
    revision INTEGER DEFAULT 0,
    payload TEXT,
    feedback TEXT,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    resolved_at DATETIME,
    FOREIGN KEY(mission_id) REFERENCES missions(id) ON DELETE CASCADE
  );

  CREATE TABLE IF NOT EXISTS mission_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    mission_id TEXT NOT NULL,
    type TEXT NOT NULL,
    actor TEXT,
    message TEXT,
    data TEXT,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY(mission_id) REFERENCES missions(id) ON DELETE CASCADE
  );
  CREATE INDEX IF NOT EXISTS idx_mission_events_mission ON mission_events(mission_id, id);
  CREATE INDEX IF NOT EXISTS idx_mission_steps_mission ON mission_steps(mission_id, idx);
`);

// Add metadata column to chat_messages if missing
try {
  db.prepare('ALTER TABLE chat_messages ADD COLUMN metadata TEXT').run();
} catch (_) {}

// Add workflow_state and host conversation columns to chat_sessions if missing
try {
  db.prepare('ALTER TABLE chat_sessions ADD COLUMN workflow_state TEXT DEFAULT "IDLE"').run();
  db.prepare('ALTER TABLE chat_sessions ADD COLUMN assigned_specialist TEXT').run();
  db.prepare('ALTER TABLE chat_sessions ADD COLUMN project_brief TEXT').run();
} catch (_) {}
try {
  db.prepare('ALTER TABLE chat_sessions ADD COLUMN antigravity_conversation_id TEXT').run();
} catch (_) {}

// Add columns to tasks if missing
try {
  db.prepare('ALTER TABLE tasks ADD COLUMN order_index INTEGER DEFAULT 0').run();
} catch (_) {}
try {
  db.prepare('ALTER TABLE tasks ADD COLUMN boardroom_id TEXT').run();
} catch (_) {}
try {
  db.prepare('ALTER TABLE tasks ADD COLUMN deliverable_output TEXT').run();
} catch (_) {}

// Mission execution columns (Team Action Flow part 2)
for (const col of [
  'requires_approval INTEGER DEFAULT 0', 'approval_reason TEXT', 'artifact_path TEXT',
  'error TEXT', 'started_at DATETIME', 'finished_at DATETIME',
  'files TEXT', 'review_score INTEGER', 'review_verdict TEXT', 'review_critique TEXT', 'review_count INTEGER DEFAULT 0', 'directive TEXT',
  'llm_provider TEXT', 'llm_model TEXT', 'llm_reason TEXT'
]) {
  try { db.prepare(`ALTER TABLE mission_steps ADD COLUMN ${col}`).run(); } catch (_) {}
}

try { db.prepare('ALTER TABLE missions ADD COLUMN report_path TEXT').run(); } catch (_) {}
for (const col of ['source_team_id TEXT', 'legacy_id TEXT']) { try { db.prepare(`ALTER TABLE teams ADD COLUMN ${col}`).run(); } catch (_) {} }
try { db.prepare('ALTER TABLE missions ADD COLUMN milestone_round INTEGER DEFAULT 0').run(); } catch (_) {}
// Follow-up missions: an update to a finished mission shares its files (workspace_id points at the first mission)
for (const col of ['parent_mission_id TEXT', 'workspace_id TEXT']) { try { db.prepare(`ALTER TABLE missions ADD COLUMN ${col}`).run(); } catch (_) {} }
// The brief agreed with the user in the team chat, handed to the planner
try { db.prepare('ALTER TABLE missions ADD COLUMN brief TEXT').run(); } catch (_) {}
// The chat between the user and a team's leader, and the project idea being shaped in it
db.exec(`
  CREATE TABLE IF NOT EXISTS team_messages (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    team_id TEXT NOT NULL,
    role TEXT NOT NULL,
    content TEXT NOT NULL DEFAULT '',
    card TEXT,
    options TEXT,
    multi INTEGER DEFAULT 0,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
  );
  CREATE INDEX IF NOT EXISTS idx_team_messages ON team_messages(team_id, id);
  CREATE TABLE IF NOT EXISTS project_drafts (
    id TEXT PRIMARY KEY,
    team_id TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'talking',
    coverage TEXT,
    turns INTEGER DEFAULT 0,
    mission_id TEXT,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
  );
  CREATE INDEX IF NOT EXISTS idx_project_drafts ON project_drafts(team_id, created_at);
`);
// Several chats per team: each chat has its own messages and its own idea being shaped
db.exec(`
  CREATE TABLE IF NOT EXISTS team_chats (
    id TEXT PRIMARY KEY,
    team_id TEXT NOT NULL,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
  );
  CREATE INDEX IF NOT EXISTS idx_team_chats ON team_chats(team_id, updated_at);
`);
for (const t of ['team_messages', 'project_drafts']) { try { db.prepare(`ALTER TABLE ${t} ADD COLUMN chat_id TEXT`).run(); } catch (_) {} }
// A message to / from one teammate (@mention) in the team chat
try { db.prepare('ALTER TABLE team_messages ADD COLUMN agent_slug TEXT').run(); } catch (_) {}
// What the user asked a teammate about a mission, and the teammate's answers
db.exec(`
  CREATE TABLE IF NOT EXISTS mission_chats (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    mission_id TEXT NOT NULL,
    agent_slug TEXT NOT NULL,
    role TEXT NOT NULL,
    content TEXT NOT NULL,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
  );
  CREATE INDEX IF NOT EXISTS idx_mission_chats ON mission_chats(mission_id, agent_slug, id);
`);

// Clean up any empty chat sessions without messages on startup
try {
  db.prepare(`DELETE FROM chat_sessions WHERE id NOT IN (SELECT DISTINCT session_id FROM chat_messages)`).run();
} catch (_) {}

// Ensure RuXt (Lead) is always seeded in database on fresh setup
try {
  const existingRuxt = db.prepare("SELECT id FROM agents WHERE slug = 'ruxt'").get();
  if (!existingRuxt) {
    const defaultManifest = {
      format: "common-room-agent-package/v2",
      frameworkId: "ruxt/orchestrator-leader/v1",
      installationId: "ruxt-leader-core-001",
      name: "RuXt",
      role: "Team Leader & Engine Orchestrator",
      description: "Central orchestrator and leader of RuXt Local Engine. Plans projects, coordinates specialist agents, manages task distribution, and ensures rigorous quality control.",
      category: "Orchestration & Leadership",
      experience: "Platform Core",
      isLeader: true,
      tags: ["Team Coordinator", "Project Architecture", "Task Orchestration", "Quality Assurance", "Multi-Agent Workflow", "RuXt Engine"],
      agent: { name: "RuXt", role: "Team Leader & Engine Orchestrator", persona: "agent.md", avatar: "avatar.png" },
      adapters: { skill: "skills/ruxt-orchestrator/SKILL.md" },
      version: "2.1.0"
    };
    db.prepare(`
      INSERT INTO agents (id, name, slug, role, description, version, avatar, ui_entry, manifest)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      'ruxt-leader-core-001',
      'RuXt',
      'ruxt',
      'Team Leader & Engine Orchestrator',
      'Central orchestrator and leader of RuXt Local Engine. Plans projects, coordinates specialist agents, manages task distribution, and ensures rigorous quality control.',
      '2.1.0',
      '/agent-avatars/ruxt.png',
      '',
      JSON.stringify(defaultManifest)
    );
  }
} catch (_) {}

export default db;
export { dataDir, dbPath };
