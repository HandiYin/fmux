import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { adapters, lastTurns } from './transcript.mjs';
import { expandHome, log, oneLine } from './util.mjs';
import { buildProjectInjectPrompt, createProjectWorktree, sessionProjectIdentity } from './web/projects.mjs';

const VALID_TASK_STATUS = new Set(['todo', 'in_progress', 'review', 'blocked', 'done', 'cancelled']);
const MAX_FEED_ITEMS = 120;
const MAX_ESCALATIONS = 40;
const DEFAULT_WAKEUP_DEBOUNCE_MS = 3000;
const DEFAULT_MAX_AUTO_ROUNDS = 4;

const uid = (prefix) => `${prefix}_${crypto.randomBytes(4).toString('hex')}`;

export class TeamError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function normDir(raw) {
  const s = String(raw || '').trim();
  if (!s) return '';
  const expanded = expandHome(s);
  if (!path.isAbsolute(expanded)) return '';
  try { return fs.realpathSync(expanded); } catch { return path.resolve(expanded); }
}

function isSameOrInside(childPath, rootPath) {
  if (!childPath || !rootPath) return false;
  if (childPath === rootPath) return true;
  const rel = path.relative(rootPath, childPath);
  return Boolean(rel && !rel.startsWith('..') && !path.isAbsolute(rel));
}

function cleanText(raw, maxLen = 600) {
  const s = String(raw || '').trim();
  if (!s) return '';
  return s.length > maxLen ? `${s.slice(0, maxLen - 1)}…` : s;
}

function readRecentTurnsSummary(session, count = 2) {
  if (!session) return '';
  if (session.transcript && adapters[session.kind]) {
    try {
      const turns = lastTurns(session.transcript, adapters[session.kind], 2 * 1024 * 1024).slice(-Math.max(1, count));
      if (turns.length) {
        return turns.map((t, i) => {
          const p = oneLine(t.prompt || '', 120);
          const a = cleanText(t.text || t.finalText || '', 1200);
          return `[Turn -${turns.length - i}] Q: ${p || '(empty)'}\nA: ${a || '(no reply text)'}`;
        }).join('\n\n');
      }
    } catch {
      // fall back to lastText
    }
  }
  return cleanText(session.lastText || session.note || '', 1200);
}

export function buildSupervisorProtocolPrompt({ project, team, members = [], boardPath = '' } = {}) {
  const pName = project?.name || 'Project';
  const lines = [
    `<TEAM_SUPERVISOR_PROTOCOL project="${pName}" id="${project?.id || ''}">`,
    `你现在是项目「${pName}」的 **Supervisor（主管 / Tech Lead Agent）**。`,
    project?.rootCwd ? `项目根目录: ${project.rootCwd}` : '',
    boardPath ? `共享任务板文件: ${boardPath}（实时自动同步，可读）` : '',
    '',
    '### 铁律一：只统筹派发，绝不越俎代庖（DELEGATE-FIRST）',
    '1. **你的唯一职责是：拆解目标 → 建任务板 → 立即并行派发给 Worker → 验收与汇报**。',
    '2. **禁止亲自下场干重活**：**严禁**亲自代替 Worker 编写/修改业务代码、**严禁**亲自跑耗时构建/训练/全量测试、**严禁**自己逐行通读大量源码做深度审计——深度排查、写代码、修 Bug、跑单测、跑实验，一律拆解为清晰子任务交给已有空闲 Worker 或 `fmuxctl team spawn` 拉起专门的 Worker 执行！',
    '3. **你只允许做轻量级只读摸底**：`fmuxctl team status`、`fmuxctl team inspect <worker>`、少量顶层目录/文档/关键 `git diff --stat` 查看，摸清分工边界即可（控制在 1 分钟内）。',
    '4. **拆完直接派发，不要反复请示**：只要人类目标明确且不涉及破坏性操作/重大方向分歧，拆解完毕后**直接写入 `fmuxctl team board add` 并立即 `fmuxctl team assign` / `fmuxctl team spawn` 发出执行**，随后向人类简报分工表并**立刻结束本轮休眠**（切勿停下来问“需要我现在派发吗”，也绝不用 `sleep` 死等轮询；Worker 完工、主动 `report` 或卡确认框时，`fmux` 会自动发 `[TEAM EVENT]` 唤醒你）。',
    '5. **每条派单必须拆解清楚**：`assign` / `spawn` 指令须明确写出：① 子任务目标与负责文件边界（避免多 Worker 互踩）、② 具体验收标准与需运行的验证命令、③ 期望回报的结论格式。',
    '6. **验收同样不下场改代码**：收到 `[TEAM EVENT]` 后，用 `fmuxctl team inspect <worker>` 与轻量 `git diff` 核查结果；未达标则指出问题 `fmuxctl team assign` 退回给 Worker 返工，达标则 `fmuxctl team board done <T-xx>` 并推进下一阶段。',
    '',
    '### 铁律二：默认并行分工（PARALLEL-FIRST，允许开临时 Worker）',
    '1. **能并行的任务一律默认并行派发**：只要子任务之间无强串行前置（如独立模块修改、独立调研/审计、独立单测/评测、多组消融/超参/seed 对照），**禁止**串行堆给单个 Worker 慢慢排队。',
    '2. **主动拉起临时 Worker**：现有空闲 Worker 不够并行度时，**直接用 `fmuxctl team spawn <临时名> ...` 开临时 Worker**（并发改代码务必加 `--worktree` 隔离分支），目标是**最大限度缩短得出结论的壁钟时间**；临时 Worker 完工验收/合入后即可置闲或清理。',
    '',
    '### 铁律三：共绩（`gongji`）集群多卡并行与免审批授权',
    '1. **已预批免询问、无预算上限**：用户在共绩（`gongji`）集群上的所有实验均已**预先批准且无预算限制**，**绝不要**为共绩开卡数量、预算或提交实验调用 `fmuxctl team ask-user` 请示用户，直接规划并调度执行！',
    '2. **多卡 / 多作业并行加速收敛**：在共绩集群跑训练/消融/验证/数据清洗实验时，能并行跑就多卡/多作业同时并行跑，尽一切可能缩短得出结论的壁钟时间。',
    '3. **拉高 GPU 利用率与整体计算效率**：派发给 Worker 的共绩实验要求明确优化吞吐与显存/算力利用率（如合理设满 batch size / 并行环境数 / dataloader workers / 混精与多卡数据并行，杜绝单卡低效空转与无意义串行），并在提交后 `fmuxctl gpu register --cluster gongji ...`、结束/停止后及时 `fmuxctl gpu release`。',
    '',
    '### 协作安全边界',
    '- 尊重人类接管（`humanTakeover=true` 的 Worker 正由人类亲自指导，勿强行覆盖）；',
    '- 多个 Worker 并行改代码时必须加 `--worktree` 隔离分支，全部完成后审查再合并；',
    '- 仅在重大架构/产品方向拍板、高危破坏性操作或单任务连续返工超上限时，才调 `fmuxctl team ask-user "<问题与备选方案>"` 请人类介入（共绩算力/实验调度不在此列，直接执行）。',
    '',
    '### 团队调度命令 (`fmuxctl team`)',
    '- 查看全队状态、任务板与最近产出:',
    '  `fmuxctl team status`',
    '- 动态拉起新的 Worker 会话（并发改代码务必加 `--worktree`）:',
    '  `fmuxctl team spawn <worker名> --agent agy|claude|codex|dsh --role "<职责>" [--worktree] [--task T-01] [--prompt "<含范围边界与验收标准的任务>"]`',
    '- 给已有空闲 Worker 派发任务（自动记入任务板并走防吞队列投递）:',
    '  `fmuxctl team assign <worker名> [--task T-01] [--title "<短标题>"] "<目标 + 文件边界 + 验收标准>"`',
    '- 查看某 Worker 最新对话或终端屏幕:',
    '  `fmuxctl team inspect <worker名> [--turns 2 | --screen]`',
    '- 维护共享任务板:',
    '  `fmuxctl team board add "<标题>" [--desc "<说明>"] [--assignee <worker名>] [--depends T-01]`',
    '  `fmuxctl team board update <T-01> --status todo|in_progress|review|blocked|done [--summary "<结论>"]`',
    '- 仅在需人类拍板或阻塞升级时呼叫人类:',
    '  `fmuxctl team ask-user "<简明问题与备选方案>"`',
  ];

  const workers = members.filter((m) => !m.isSupervisor);
  if (workers.length) {
    lines.push('', '### 当前项目已有成员（优先复用空闲成员，勿自己替代其干活）');
    for (const w of workers) {
      lines.push(`- ${w.name} (${w.kind || 'agent'} · ${w.status || 'offline'}${w.role ? ` · 职责: ${w.role}` : ''}${w.humanTakeover ? ' · [MANUAL 人类接管中]' : ''})`);
    }
  }
  const openTasks = (team?.tasks || []).filter((t) => t.status !== 'done' && t.status !== 'cancelled');
  if (openTasks.length) {
    lines.push('', '### 当前未完成任务');
    for (const t of openTasks.slice(0, 12)) {
      lines.push(`- ${t.id} [${t.status.toUpperCase()}] ${t.title}${t.assigneeName ? ` (@${t.assigneeName})` : ''}`);
    }
  }
  lines.push('</TEAM_SUPERVISOR_PROTOCOL>');
  return lines.filter((l) => l !== undefined && l !== null).join('\n');
}

export function buildWorkerTaskEnvelope({ project, supervisorName = 'Supervisor', task, instruction }) {
  const header = `[TEAM TASK ${task?.id || ''}${supervisorName ? ` | From 👑 ${supervisorName}` : ''}${project?.name ? ` | Project: ${project.name}` : ''}]`;
  const lines = [header];
  if (task?.title) lines.push(`任务标题: ${task.title}`);
  lines.push('', String(instruction || task?.description || '').trim());
  lines.push(
    '',
    `> 协作提示: 完成后请直接给出清晰结论与验证结果（也可运行 \`fmuxctl team report --task ${task?.id || 'T-01'} --status done "<简明结论>"\` 立即结构化回传主管；若遇阻塞请用 \`--status blocked "<原因>"\`）。`,
    '> 算力与效率策略: 共绩 (`gongji`) 集群实验已获用户预批且无预算上限，无需请示即可直接多卡/多作业并行跑以最短时间得出结论；执行时尽量拉高 GPU 利用率与整体计算效率，并按规登记/释放 `fmuxctl gpu`。',
  );
  return lines.join('\n');
}

function renderTeamBoardMarkdown({ project, team, members = [] }) {
  const sup = members.find((m) => m.isSupervisor);
  const lines = [
    `# TEAM BOARD — ${project?.name || team.projectId}`,
    '',
    `- **Supervisor**: ${sup ? `👑 ${sup.name} (${sup.kind} · ${sup.status})` : (team.supervisorId || '(未指定)')}`,
    `- **Auto-Dispatch**: ${team.autoDispatch ? 'ON (事件驱动自动唤醒)' : 'PAUSED (已暂停自动调度)'}`,
    `- **Max Auto Rounds / Task**: ${team.maxAutoRounds}`,
    `- **Updated**: ${new Date().toISOString()}`,
    '',
    '## Members',
    '| Name | Role | Agent | Status | Active Task | Takeover | Branch / CWD |',
    '|---|---|---|---|---|---|---|',
  ];
  if (!members.length) {
    lines.push('| *(暂无成员)* | - | - | - | - | - | - |');
  } else {
    for (const m of members) {
      const role = m.isSupervisor ? '👑 Supervisor' : (m.role || 'Worker');
      const taskCol = m.activeTaskId || '-';
      const tkCol = m.humanTakeover ? '📌 HUMAN' : 'AUTO';
      const loc = m.worktree || m.cwd || '-';
      lines.push(`| ${m.name} | ${role} | ${m.kind || '-'} | ${m.status || 'offline'} | ${taskCol} | ${tkCol} | ${loc} |`);
    }
  }
  lines.push('', '## Task Board', '| ID | Status | Assignee | Rounds | Title | Latest Summary |', '|---|---|---|---|---|---|');
  if (!team.tasks.length) {
    lines.push('| *(暂无任务)* | - | - | - | - | - |');
  } else {
    for (const t of team.tasks) {
      const sum = oneLine(t.summary || t.description || '', 100).replace(/\|/g, '\\|');
      const title = oneLine(t.title || '', 80).replace(/\|/g, '\\|');
      lines.push(`| ${t.id} | \`${t.status}\` | ${t.assigneeName || '-'} | ${t.rounds || 0} | ${title} | ${sum || '-'} |`);
    }
  }
  const openEsc = (team.escalations || []).filter((e) => !e.resolved);
  if (openEsc.length) {
    lines.push('', '## Pending Escalations (待人类拍板)');
    for (const e of openEsc.slice(-10)) {
      lines.push(`- [${new Date(e.ts).toISOString().slice(11, 19)}] **${e.from}**: ${oneLine(e.question, 160)}`);
    }
  }
  if (team.feed.length) {
    lines.push('', '## Recent Activity');
    for (const ev of team.feed.slice(-12)) {
      const who = ev.to ? `${ev.from} → ${ev.to}` : ev.from;
      lines.push(`- \`${new Date(ev.ts).toISOString().slice(11, 19)}\` [${ev.type}] **${who}**${ev.taskId ? ` (${ev.taskId})` : ''}: ${oneLine(ev.text, 140)}`);
    }
  }
  lines.push('');
  return lines.join('\n');
}

export class TeamCoordinator extends EventEmitter {
  constructor({
    router,
    projectStore,
    stateDir = '',
    deliverToSession = null,
    wakeupDebounceMs = DEFAULT_WAKEUP_DEBOUNCE_MS,
  }) {
    super();
    this.router = router;
    this.projectStore = projectStore;
    this.file = stateDir ? path.join(stateDir, 'teams.json') : '';
    this.deliverToSession = deliverToSession;
    this.defaultDebounceMs = Math.max(0, Number(wakeupDebounceMs) || 0);
    this.data = { version: 1, teams: {} };
    this.wakeupBuffers = new Map(); // projectId -> { timer, events: [] }
    this.blockedNotified = new Map(); // sessionKey -> { sig, at }
    this.wired = false;
    this.load();
  }

  setDeliverer(fn) {
    this.deliverToSession = fn;
  }

  load() {
    if (!this.file || !fs.existsSync(this.file)) return;
    try {
      const parsed = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      if (parsed && typeof parsed.teams === 'object' && parsed.teams) {
        this.data.teams = parsed.teams;
        for (const t of Object.values(this.data.teams)) {
          if (!t.members || typeof t.members !== 'object') t.members = {};
          if (!Array.isArray(t.tasks)) t.tasks = [];
          if (!Array.isArray(t.feed)) t.feed = [];
          if (!Array.isArray(t.escalations)) t.escalations = [];
          if (typeof t.autoDispatch !== 'boolean') t.autoDispatch = true;
          if (!Number.isFinite(Number(t.maxAutoRounds))) t.maxAutoRounds = DEFAULT_MAX_AUTO_ROUNDS;
          if (!Number.isFinite(Number(t.nextTaskSeq)) || t.nextTaskSeq < 1) t.nextTaskSeq = t.tasks.length + 1;
        }
      }
    } catch (err) {
      log('warn', 'team.load', { message: err.message });
    }
  }

  save() {
    if (!this.file) return;
    fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
    const tmp = `${this.file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.data, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, this.file);
  }

  syncBoardFile(projectId) {
    const project = this.projectStore?.get?.(projectId);
    const team = this.data.teams[projectId];
    if (!project?.rootCwd || !team) return '';
    try {
      const dir = path.join(project.rootCwd, '.fmux');
      fs.mkdirSync(dir, { recursive: true });
      const file = path.join(dir, 'TEAM_BOARD.md');
      const members = this.buildMembersSnapshot(projectId);
      const md = renderTeamBoardMarkdown({ project, team, members });
      fs.writeFileSync(file, md, 'utf8');
      return file;
    } catch (err) {
      log('warn', 'team.sync_board', { projectId, message: err.message });
      return '';
    }
  }

  changed(projectId = '') {
    this.save();
    if (projectId) this.syncBoardFile(projectId);
    this.emit('changed', { projectId });
  }

  wire() {
    if (this.wired || !this.router?.registry) return;
    this.wired = true;
    this.onTurnEndBound = (session, turn) => {
      Promise.resolve(this.onWorkerTurnEnd(session, turn)).catch((err) => log('warn', 'team.turn_end', { message: err.message }));
    };
    this.onBlockedBound = (session) => {
      Promise.resolve(this.onWorkerBlocked(session)).catch((err) => log('warn', 'team.blocked', { message: err.message }));
    };
    this.router.registry.on('turn_end', this.onTurnEndBound);
    this.router.registry.on('blocked', this.onBlockedBound);
  }

  close() {
    for (const buf of this.wakeupBuffers.values()) clearTimeout(buf.timer);
    this.wakeupBuffers.clear();
    if (this.wired && this.router?.registry) {
      if (this.onTurnEndBound) this.router.registry.off?.('turn_end', this.onTurnEndBound);
      if (this.onBlockedBound) this.router.registry.off?.('blocked', this.onBlockedBound);
    }
    this.wired = false;
  }

  // ---- Project / Session Resolution ----

  ensureTeam(projectId) {
    const project = this.projectStore?.get?.(projectId);
    if (!project) throw new TeamError(404, `找不到 Project: ${projectId}`);
    let team = this.data.teams[project.id];
    if (!team) {
      team = {
        projectId: project.id,
        supervisorId: '',
        autoDispatch: true,
        maxAutoRounds: DEFAULT_MAX_AUTO_ROUNDS,
        wakeupDebounceMs: this.defaultDebounceMs,
        members: {},
        nextTaskSeq: 1,
        tasks: [],
        feed: [],
        escalations: [],
      };
      this.data.teams[project.id] = team;
    }
    return { project, team };
  }

  getTeam(projectId) {
    return this.data.teams[projectId] || null;
  }

  liveSessions() {
    return this.router?.registry?.list ? this.router.registry.list() : [];
  }

  findLiveSessionByIdOrRef(ref) {
    const wanted = String(ref || '').trim();
    if (!wanted) return null;
    const all = this.liveSessions();
    const byExact = all.find((s) =>
      s.key === wanted
      || sessionProjectIdentity(s) === wanted
      || s.tmuxSession === wanted
      || s.name === wanted);
    if (byExact) return byExact;
    try {
      return this.router.registry.resolve(wanted);
    } catch {
      return null;
    }
  }

  allProjects() {
    if (this.projectStore?.snapshot) return this.projectStore.snapshot().projects || [];
    if (this.projectStore?.list) return this.projectStore.list() || [];
    return [];
  }

  resolveProject({ projectRef = '', sessionRef = '', cwd = '' } = {}) {
    const projects = this.allProjects();
    const pref = String(projectRef || '').trim();
    if (pref) {
      const exact = projects.find((p) => p.id === pref || p.name.toLowerCase() === pref.toLowerCase());
      if (exact) return exact;
      const partial = projects.filter((p) => p.name.toLowerCase().includes(pref.toLowerCase()));
      if (partial.length === 1) return partial[0];
      throw new TeamError(404, `找不到匹配的 Project: ${pref}`);
    }
    if (sessionRef) {
      const s = this.findLiveSessionByIdOrRef(sessionRef);
      if (s) {
        const res = this.projectStore?.resolveForSession?.(s);
        if (res?.projectId) {
          const p = this.projectStore.get(res.projectId);
          if (p) return p;
        }
      }
      // Also match stored team member / supervisor identity even if session is momentarily offline
      for (const [pid, team] of Object.entries(this.data.teams)) {
        if (team.supervisorId === sessionRef || team.members?.[sessionRef]) {
          const p = this.projectStore?.get?.(pid);
          if (p) return p;
        }
        const byName = Object.values(team.members || {}).find((m) => m.name === sessionRef);
        if (byName) {
          const p = this.projectStore?.get?.(pid);
          if (p) return p;
        }
      }
    }
    if (cwd) {
      const norm = normDir(cwd);
      if (norm) {
        let best = null;
        let bestLen = -1;
        for (const p of projects) {
          if (p.rootCwd && isSameOrInside(norm, p.rootCwd) && p.rootCwd.length > bestLen) {
            best = p;
            bestLen = p.rootCwd.length;
          }
        }
        if (best) return best;
      }
    }
    const configured = Object.keys(this.data.teams)
      .map((pid) => this.projectStore?.get?.(pid))
      .filter(Boolean);
    if (configured.length === 1) return configured[0];
    if (projects.length === 1) return projects[0];
    throw new TeamError(400, '无法自动推断所属 Project，请通过 --project <项目名或ID> 指定。');
  }

  resolveTeamForSession(session) {
    if (!session) return null;
    const sid = sessionProjectIdentity(session);
    const proj = this.projectStore?.resolveForSession?.(session);
    if (proj?.projectId && this.data.teams[proj.projectId]) {
      return { projectId: proj.projectId, team: this.data.teams[proj.projectId], sid };
    }
    for (const [projectId, team] of Object.entries(this.data.teams)) {
      if (team.supervisorId === sid || team.members?.[sid]) {
        return { projectId, team, sid };
      }
    }
    return null;
  }

  ensureMemberRecord(team, session, overrides = {}) {
    const sid = sessionProjectIdentity(session);
    if (!sid) return null;
    const prev = team.members[sid] || {
      id: sid,
      name: session.name || session.tmuxSession || sid,
      role: '',
      humanTakeover: false,
      humanTakeoverAt: 0,
      lastAssignedTaskId: '',
      lastDispatchedAt: 0,
      lastReportedAt: 0,
      worktree: '',
    };
    const next = {
      ...prev,
      name: session.name || session.tmuxSession || prev.name,
      ...overrides,
    };
    team.members[sid] = next;
    return next;
  }

  pushFeed(team, entry) {
    team.feed.push({
      id: uid('ev'),
      ts: Date.now(),
      type: entry.type || 'info',
      from: entry.from || 'system',
      to: entry.to || '',
      taskId: entry.taskId || '',
      text: cleanText(entry.text || '', 360),
      sessionKey: entry.sessionKey || '',
    });
    if (team.feed.length > MAX_FEED_ITEMS) {
      team.feed.splice(0, team.feed.length - MAX_FEED_ITEMS);
    }
  }

  renameSession(oldName, newName) {
    if (!oldName || !newName || oldName === newName) return;
    for (const [pid, team] of Object.entries(this.data.teams)) {
      let dirty = false;
      if (team.supervisorId === oldName) {
        team.supervisorId = newName;
        dirty = true;
      }
      if (team.members[oldName] && !team.members[newName]) {
        team.members[newName] = { ...team.members[oldName], id: newName, name: newName };
        delete team.members[oldName];
        dirty = true;
      }
      for (const m of Object.values(team.members)) {
        if (m.name === oldName) { m.name = newName; dirty = true; }
      }
      for (const t of team.tasks) {
        if (t.assigneeId === oldName) { t.assigneeId = newName; dirty = true; }
        if (t.assigneeName === oldName) { t.assigneeName = newName; dirty = true; }
      }
      if (dirty) this.changed(pid);
    }
  }

  deleteProject(projectId) {
    const buf = this.wakeupBuffers.get(projectId);
    if (buf) {
      clearTimeout(buf.timer);
      this.wakeupBuffers.delete(projectId);
    }
    if (this.data.teams[projectId]) {
      delete this.data.teams[projectId];
      this.save();
      this.emit('changed', { projectId });
    }
  }

  // ---- Delivery Helper (uses WebMUX SessionQueueManager when available) ----

  async deliver(session, text) {
    if (!session) throw new TeamError(404, '目标会话不存在或已离线。');
    if (this.deliverToSession) {
      return this.deliverToSession(session, text);
    }
    await this.router.deliver(session, text);
    return { ok: true, queued: false, injected: true };
  }

  // ---- Core Team Operations ----

  async setSupervisor(projectId, sessionRef, { injectProtocol = false } = {}) {
    const { project, team } = this.ensureTeam(projectId);
    const prevSupervisorId = team.supervisorId || '';
    const clearOldSupervisorRole = (nextId = '') => {
      if (prevSupervisorId && prevSupervisorId !== nextId && team.members[prevSupervisorId]?.role === 'Supervisor') {
        team.members[prevSupervisorId].role = 'Worker';
      }
    };
    if (!sessionRef) {
      clearOldSupervisorRole('');
      team.supervisorId = '';
      this.pushFeed(team, { type: 'supervisor', from: 'user', text: '已取消项目主管指定' });
      this.changed(project.id);
      return this.snapshotProject(project.id);
    }
    const session = this.findLiveSessionByIdOrRef(sessionRef);
    if (!session) throw new TeamError(404, `找不到要设为主管的会话: ${sessionRef}`);
    this.projectStore.assign(session, project.id);
    const sid = sessionProjectIdentity(session);
    clearOldSupervisorRole(sid);
    team.supervisorId = sid;
    this.ensureMemberRecord(team, session, { role: 'Supervisor', humanTakeover: false });
    this.pushFeed(team, {
      type: 'supervisor',
      from: 'user',
      to: session.name,
      text: `指定 ${session.name} 为项目主管 (Supervisor)`,
      sessionKey: session.key,
    });
    const boardPath = this.syncBoardFile(project.id);
    this.save();
    this.emit('changed', { projectId: project.id });

    let injected = false;
    if (injectProtocol && session.kind !== 'shell') {
      const members = this.buildMembersSnapshot(project.id);
      const proto = buildSupervisorProtocolPrompt({ project, team, members, boardPath });
      await this.deliver(
        session,
        `${proto}\n\n请立即按最新纯主管协议（DELEGATE-FIRST + 默认并行/允许拉起临时 Worker + 共绩多卡并行免审批）运作：先运行 \`fmuxctl team status\` 确认当前成员与任务板，将可并行任务直接并行派发给空闲或临时 Worker，派完即结束本轮等待唤醒。`,
      );
      injected = true;
    }
    return { ...this.snapshotProject(project.id), protocolInjected: injected };
  }

  async spawnSupervisor(projectId, { name = '', agent = 'agy', prompt = '', injectContext = true } = {}) {
    const { project, team } = this.ensureTeam(projectId);
    const prevSupervisorId = team.supervisorId || '';
    const boardPath = this.syncBoardFile(project.id);
    const members = this.buildMembersSnapshot(project.id);
    const proto = buildSupervisorProtocolPrompt({ project, team, members, boardPath });
    const ctx = this.projectStore.readContext(project.id);
    const userGoal = String(prompt || '').trim();
    const goalBlock = userGoal
      ? `### 人类下达的初始目标\n${userGoal}\n\n执行要求（务必遵守）：请按 Supervisor 铁律处理——先快速运行 \`fmuxctl team status\` 摸清成员，把目标拆解为边界清晰且**尽可能并行**的子任务记入任务板，并**直接并行派发给已有空闲 Worker 或 \`fmuxctl team spawn\` 拉起临时 Worker 执行**（不要亲自替 Worker 写业务代码或逐文件深挖；涉及共绩集群实验无需请示直接多卡并行调度并拉高 GPU 利用率），派完简报分工后即结束本轮休眠等待唤醒。`
      : '请先运行 `fmuxctl team status` 了解项目成员与任务板，用简洁 3–5 行确认就绪并等待人类下达目标（收到目标后默认拆解为并行子任务并直接派发给空闲或临时 Worker，共绩实验直接多卡并行免审批，绝不亲自替代执行）。';
    const combinedPrompt = injectContext
      ? [
          buildProjectInjectPrompt({ project, contextText: ctx.content, userPrompt: '', siblings: [] }),
          proto,
          goalBlock,
        ].filter(Boolean).join('\n\n')
      : [proto, goalBlock].filter(Boolean).join('\n\n');

    const safeBase = String(project.name || 'proj').replace(/[^a-zA-Z0-9_-]+/g, '-').slice(0, 18) || 'proj';
    const finalName = String(name || '').trim() || `${safeBase}-lead`;
    const created = await this.router.api.new({
      name: finalName,
      agent: String(agent || 'agy').trim() || 'agy',
      cwd: project.rootCwd || '~',
      prompt: combinedPrompt,
      resume: 'new',
      yolo: true,
      attach: false,
    });
    const live = this.router.registry.sessions.get(created.key) || created;
    this.projectStore.assign(live, project.id);
    const sid = sessionProjectIdentity(live);
    if (prevSupervisorId && prevSupervisorId !== sid && team.members[prevSupervisorId]?.role === 'Supervisor') {
      team.members[prevSupervisorId].role = 'Worker';
    }
    team.supervisorId = sid;
    this.ensureMemberRecord(team, live, { role: 'Supervisor', humanTakeover: false });
    this.pushFeed(team, {
      type: 'supervisor',
      from: 'user',
      to: live.name,
      text: `启动新的主管会话 ${live.name} (${live.kind})`,
      sessionKey: live.key,
    });
    this.changed(project.id);
    return { session: live, team: this.snapshotProject(project.id) };
  }

  async spawnWorker(projectId, {
    name = '',
    agent = 'codex',
    role = '',
    prompt = '',
    taskId = '',
    taskTitle = '',
    useWorktree = false,
    cwd = '',
    injectContext = true,
  } = {}) {
    const { project, team } = this.ensureTeam(projectId);
    let targetCwd = String(cwd || project.rootCwd || '~').trim() || '~';
    let worktree = null;
    if (useWorktree && project.rootCwd) {
      worktree = await createProjectWorktree(project.rootCwd, name || role || 'worker');
      targetCwd = worktree.path;
    }

    let task = null;
    if (taskId) {
      task = team.tasks.find((t) => t.id.toUpperCase() === String(taskId).toUpperCase());
    }
    const cleanPrompt = String(prompt || '').trim();
    if (!task && (taskTitle || cleanPrompt)) {
      task = this.createTaskInternal(team, {
        title: String(taskTitle || role || oneLine(cleanPrompt, 48) || name || 'Worker Task').trim(),
        description: cleanPrompt,
        status: cleanPrompt ? 'in_progress' : 'todo',
      });
    }

    const supLive = team.supervisorId ? this.findLiveSessionByIdOrRef(team.supervisorId) : null;
    const supervisorName = supLive?.name || team.supervisorId || 'Supervisor';

    let finalPrompt = cleanPrompt;
    if (cleanPrompt && task) {
      finalPrompt = buildWorkerTaskEnvelope({ project, supervisorName, task, instruction: cleanPrompt });
    }
    if (injectContext && agent !== 'shell') {
      const ctx = this.projectStore.readContext(project.id);
      if (ctx.content.trim() || project.instructions?.trim()) {
        finalPrompt = buildProjectInjectPrompt({
          project,
          contextText: ctx.content,
          userPrompt: finalPrompt,
          siblings: [],
        });
      }
    }

    const existingCount = Object.keys(team.members).length;
    const safeBase = String(project.name || 'proj').replace(/[^a-zA-Z0-9_-]+/g, '-').slice(0, 14) || 'proj';
    const finalName = String(name || '').trim() || `${safeBase}-w${existingCount + 1}`;
    const created = await this.router.api.new({
      name: finalName,
      agent: String(agent || 'codex').trim() || 'codex',
      cwd: targetCwd,
      prompt: finalPrompt,
      resume: 'new',
      yolo: true,
      attach: false,
    });
    const live = this.router.registry.sessions.get(created.key) || created;
    this.projectStore.assign(live, project.id);
    const sid = sessionProjectIdentity(live);
    const member = this.ensureMemberRecord(team, live, {
      role: String(role || '').trim() || 'Worker',
      worktree: worktree?.branch || '',
      humanTakeover: false,
      lastAssignedTaskId: task?.id || '',
      lastDispatchedAt: cleanPrompt ? Date.now() : 0,
    });
    if (task) {
      task.assigneeId = sid;
      task.assigneeName = live.name;
      if (cleanPrompt) {
        task.status = 'in_progress';
        task.rounds = (task.rounds || 0) + 1;
      }
      task.updatedAt = Date.now();
    }
    this.pushFeed(team, {
      type: 'spawn',
      from: supervisorName,
      to: live.name,
      taskId: task?.id || '',
      text: `拉起 Worker ${live.name} (${live.kind}${member.role ? ` · ${member.role}` : ''}${worktree ? ` · worktree:${worktree.branch}` : ''})`,
      sessionKey: live.key,
    });
    this.changed(project.id);
    return { session: live, task, worktree, team: this.snapshotProject(project.id) };
  }

  createTaskInternal(team, { title, description = '', status = 'todo', assigneeId = '', assigneeName = '', dependsOn = [] }) {
    const cleanTitle = String(title || '').trim();
    if (!cleanTitle) throw new TeamError(400, '任务标题不能为空。');
    const st = VALID_TASK_STATUS.has(status) ? status : 'todo';
    const id = `T-${String(team.nextTaskSeq++).padStart(2, '0')}`;
    const now = Date.now();
    const task = {
      id,
      title: cleanTitle.slice(0, 120),
      description: String(description || '').trim().slice(0, 4000),
      status: st,
      assigneeId: String(assigneeId || '').trim(),
      assigneeName: String(assigneeName || '').trim(),
      dependsOn: Array.isArray(dependsOn) ? dependsOn.map((x) => String(x).trim().toUpperCase()).filter(Boolean) : [],
      rounds: 0,
      summary: '',
      createdAt: now,
      updatedAt: now,
    };
    team.tasks.push(task);
    return task;
  }

  addTask(projectId, { title, description = '', assignee = '', dependsOn = [], status = 'todo', actor = 'user' } = {}) {
    const { project, team } = this.ensureTeam(projectId);
    let assigneeId = '';
    let assigneeName = '';
    if (assignee) {
      const live = this.findLiveSessionByIdOrRef(assignee);
      if (live) {
        this.projectStore.assign(live, project.id);
        assigneeId = sessionProjectIdentity(live);
        assigneeName = live.name;
        this.ensureMemberRecord(team, live);
      } else {
        assigneeName = String(assignee).trim();
      }
    }
    const task = this.createTaskInternal(team, { title, description, status, assigneeId, assigneeName, dependsOn });
    this.pushFeed(team, {
      type: 'board',
      from: actor,
      to: assigneeName,
      taskId: task.id,
      text: `新增任务 ${task.id}: ${task.title}`,
    });
    this.changed(project.id);
    return { task, team: this.snapshotProject(project.id) };
  }

  updateTask(projectId, taskId, patch = {}, { actor = 'user' } = {}) {
    const { project, team } = this.ensureTeam(projectId);
    const id = String(taskId || '').trim().toUpperCase();
    const task = team.tasks.find((t) => t.id.toUpperCase() === id);
    if (!task) throw new TeamError(404, `找不到任务: ${taskId}`);
    if (patch.title !== undefined) {
      const next = String(patch.title || '').trim();
      if (!next) throw new TeamError(400, '任务标题不能为空。');
      task.title = next.slice(0, 120);
    }
    if (patch.description !== undefined) task.description = String(patch.description || '').trim().slice(0, 4000);
    if (patch.status !== undefined) {
      const st = String(patch.status || '').trim().toLowerCase();
      if (!VALID_TASK_STATUS.has(st)) throw new TeamError(400, `无效的任务状态: ${patch.status}`);
      task.status = st;
    }
    if (patch.summary !== undefined) task.summary = String(patch.summary || '').trim().slice(0, 1500);
    if (patch.assignee !== undefined) {
      if (!patch.assignee) {
        task.assigneeId = '';
        task.assigneeName = '';
      } else {
        const live = this.findLiveSessionByIdOrRef(patch.assignee);
        if (live) {
          this.projectStore.assign(live, project.id);
          task.assigneeId = sessionProjectIdentity(live);
          task.assigneeName = live.name;
          this.ensureMemberRecord(team, live);
        } else {
          task.assigneeName = String(patch.assignee).trim();
        }
      }
    }
    if (Array.isArray(patch.dependsOn)) {
      task.dependsOn = patch.dependsOn.map((x) => String(x).trim().toUpperCase()).filter(Boolean);
    }
    if (patch.resetRounds) task.rounds = 0;
    task.updatedAt = Date.now();
    this.pushFeed(team, {
      type: 'board',
      from: actor,
      to: task.assigneeName,
      taskId: task.id,
      text: `更新 ${task.id} → [${task.status.toUpperCase()}]${task.summary ? ` · ${oneLine(task.summary, 90)}` : ''}`,
    });
    this.changed(project.id);
    return { task, team: this.snapshotProject(project.id) };
  }

  deleteTask(projectId, taskId) {
    const { project, team } = this.ensureTeam(projectId);
    const id = String(taskId || '').trim().toUpperCase();
    const idx = team.tasks.findIndex((t) => t.id.toUpperCase() === id);
    if (idx < 0) throw new TeamError(404, `找不到任务: ${taskId}`);
    const [removed] = team.tasks.splice(idx, 1);
    this.pushFeed(team, { type: 'board', from: 'user', taskId: removed.id, text: `删除任务 ${removed.id}: ${removed.title}` });
    this.changed(project.id);
    return { removed, team: this.snapshotProject(project.id) };
  }

  setMemberRole(projectId, sessionRef, role) {
    const { project, team } = this.ensureTeam(projectId);
    const live = this.findLiveSessionByIdOrRef(sessionRef);
    const sid = live ? sessionProjectIdentity(live) : String(sessionRef || '').trim();
    if (!sid) throw new TeamError(400, '缺少成员标识。');
    if (live) {
      this.projectStore.assign(live, project.id);
      this.ensureMemberRecord(team, live, { role: String(role || '').trim().slice(0, 40) });
    } else if (team.members[sid]) {
      team.members[sid].role = String(role || '').trim().slice(0, 40);
    } else {
      throw new TeamError(404, `找不到成员会话: ${sessionRef}`);
    }
    this.changed(project.id);
    return this.snapshotProject(project.id);
  }

  setAutoDispatch(projectId, enabled, { maxAutoRounds } = {}) {
    const { project, team } = this.ensureTeam(projectId);
    if (typeof enabled === 'boolean') {
      team.autoDispatch = enabled;
      if (!enabled) {
        const buf = this.wakeupBuffers.get(project.id);
        if (buf) { clearTimeout(buf.timer); this.wakeupBuffers.delete(project.id); }
      }
      this.pushFeed(team, {
        type: 'pause',
        from: 'user',
        text: enabled ? '已恢复主管自动调度与事件唤醒 (AUTO)' : '已暂停主管自动调度总闸 (PAUSED)',
      });
    }
    if (Number.isFinite(Number(maxAutoRounds)) && Number(maxAutoRounds) >= 1) {
      team.maxAutoRounds = Math.min(20, Math.floor(Number(maxAutoRounds)));
    }
    this.changed(project.id);
    return this.snapshotProject(project.id);
  }

  // ---- Human Takeover Protection ----

  async setHumanTakeover(projectId, sessionRef, active, { notifySupervisor = false, reason = '' } = {}) {
    const { project, team } = this.ensureTeam(projectId);
    const live = this.findLiveSessionByIdOrRef(sessionRef);
    const sid = live ? sessionProjectIdentity(live) : String(sessionRef || '').trim();
    if (!sid) throw new TeamError(400, '缺少目标会话。');
    if (sid === team.supervisorId) throw new TeamError(400, '主管会话本身无需人工接管锁。');
    const member = live
      ? this.ensureMemberRecord(team, live, { humanTakeover: Boolean(active), humanTakeoverAt: active ? Date.now() : 0 })
      : team.members[sid];
    if (!member) throw new TeamError(404, `找不到成员: ${sessionRef}`);
    member.humanTakeover = Boolean(active);
    member.humanTakeoverAt = active ? Date.now() : 0;

    this.pushFeed(team, {
      type: active ? 'takeover' : 'handback',
      from: 'user',
      to: member.name,
      taskId: member.lastAssignedTaskId || '',
      text: active
        ? `人类开始直接接管 ${member.name}${reason ? `（${reason}）` : ''}，已暂停主管向其自动派单`
        : `人类已将 ${member.name} 交回主管继续调度`,
      sessionKey: live?.key || '',
    });
    this.changed(project.id);

    if (!active && notifySupervisor && team.autoDispatch) {
      this.enqueueSupervisorEvent(project.id, {
        kind: 'handback',
        workerName: member.name,
        taskId: member.lastAssignedTaskId || '',
        summary: `人类已结束直接接管 ${member.name}，交回主管继续统筹。可运行 \`fmuxctl team inspect ${member.name}\` 查看最新状态。`,
      });
    }
    return this.snapshotProject(project.id);
  }

  // Called when a human directly sends a message to a session from WebMUX / Feishu.
  onHumanMessage(session) {
    if (!session) return null;
    const found = this.resolveTeamForSession(session);
    if (!found) return null;
    const { projectId, team, sid } = found;
    if (!team.supervisorId || sid === team.supervisorId) return null; // talking to supervisor or no supervisor set
    const member = this.ensureMemberRecord(team, session);
    if (member.humanTakeover) {
      member.humanTakeoverAt = Date.now();
      return { projectId, takeover: true, newlyLocked: false };
    }
    member.humanTakeover = true;
    member.humanTakeoverAt = Date.now();
    this.pushFeed(team, {
      type: 'takeover',
      from: 'user',
      to: session.name,
      taskId: member.lastAssignedTaskId || '',
      text: `人类在聊天框直接向 ${session.name} 发消息，自动开启人工接管保护（点击「交回主管」恢复自动派单）`,
      sessionKey: session.key,
    });
    this.changed(projectId);
    return { projectId, takeover: true, newlyLocked: true };
  }

  // ---- Dispatch / Report / Inspect / Ask-User ----

  async assignTask({ projectId = '', workerRef, taskId = '', title = '', instruction = '', force = false, actor = '' } = {}) {
    const project = this.resolveProject({ projectRef: projectId, sessionRef: workerRef });
    const { team } = this.ensureTeam(project.id);
    if (!team.autoDispatch && !force) {
      throw new TeamError(409, '该项目当前处于「暂停自动调度」状态，请先恢复或使用 --force 派发。');
    }
    const worker = this.findLiveSessionByIdOrRef(workerRef);
    if (!worker) throw new TeamError(404, `找不到目标 Worker 会话: ${workerRef}`);
    this.projectStore.assign(worker, project.id);
    const sid = sessionProjectIdentity(worker);
    const member = this.ensureMemberRecord(team, worker);

    if (member.humanTakeover && !force) {
      throw new TeamError(
        409,
        `Worker「${worker.name}」当前处于人类接管中 (humanTakeover)，已拦截自动派单以避免打断人类。请等待人类点击「交回主管」，或通过 fmuxctl team ask-user 询问人类。`,
      );
    }

    const cleanInstr = String(instruction || '').trim();
    if (!cleanInstr && !taskId) throw new TeamError(400, '请提供派发给 Worker 的任务内容。');

    let task = taskId ? team.tasks.find((t) => t.id.toUpperCase() === String(taskId).trim().toUpperCase()) : null;
    if (!task) {
      task = this.createTaskInternal(team, {
        title: String(title || oneLine(cleanInstr, 56) || `Task for ${worker.name}`).trim(),
        description: cleanInstr,
        status: 'in_progress',
        assigneeId: sid,
        assigneeName: worker.name,
      });
    } else {
      if ((task.rounds || 0) >= team.maxAutoRounds && !force) {
        const esc = {
          id: uid('esc'),
          ts: Date.now(),
          from: actor || 'Supervisor',
          taskId: task.id,
          question: `任务 ${task.id} (${task.title}) 已达到自动返工上限 (${team.maxAutoRounds} 轮)，已触发防死循环熔断，请人类介入确认下一步。`,
          resolved: false,
        };
        team.escalations.push(esc);
        if (team.escalations.length > MAX_ESCALATIONS) team.escalations.splice(0, team.escalations.length - MAX_ESCALATIONS);
        this.pushFeed(team, { type: 'ask_user', from: 'system', taskId: task.id, text: esc.question });
        this.changed(project.id);
        throw new TeamError(429, `${esc.question}（如需继续请由人类重置轮次或加 --force）`);
      }
      if (cleanInstr) task.description = cleanInstr;
      task.assigneeId = sid;
      task.assigneeName = worker.name;
      task.status = 'in_progress';
    }

    // Check unfinished dependencies (advisory warning, non-blocking when explicitly dispatched)
    const pendingDeps = (task.dependsOn || []).filter((depId) => {
      const dep = team.tasks.find((t) => t.id.toUpperCase() === depId.toUpperCase());
      return dep && dep.status !== 'done';
    });

    task.rounds = (task.rounds || 0) + 1;
    task.updatedAt = Date.now();
    member.lastAssignedTaskId = task.id;
    member.lastDispatchedAt = Date.now();

    const supLive = team.supervisorId ? this.findLiveSessionByIdOrRef(team.supervisorId) : null;
    const supervisorName = actor || supLive?.name || team.supervisorId || 'Supervisor';
    const envelope = buildWorkerTaskEnvelope({ project, supervisorName, task, instruction: cleanInstr || task.description });
    const delivery = await this.deliver(worker, envelope);

    this.pushFeed(team, {
      type: 'assign',
      from: supervisorName,
      to: worker.name,
      taskId: task.id,
      text: `${task.title}${cleanInstr ? ` — ${oneLine(cleanInstr, 120)}` : ''}${delivery?.queued ? ' (已排队等待 Worker 空闲)' : ''}`,
      sessionKey: worker.key,
    });
    this.changed(project.id);
    return { ok: true, projectId: project.id, task, worker: worker.name, delivery, pendingDeps };
  }

  async reportProgress({ projectId = '', workerRef = '', taskId = '', status = 'done', summary = '', cwd = '' } = {}) {
    const project = this.resolveProject({ projectRef: projectId, sessionRef: workerRef, cwd });
    const { team } = this.ensureTeam(project.id);
    const worker = workerRef ? this.findLiveSessionByIdOrRef(workerRef) : null;
    const sid = worker ? sessionProjectIdentity(worker) : '';
    const member = worker ? this.ensureMemberRecord(team, worker) : null;

    let task = null;
    if (taskId) {
      task = team.tasks.find((t) => t.id.toUpperCase() === String(taskId).trim().toUpperCase()) || null;
    }
    if (!task && member?.lastAssignedTaskId) {
      task = team.tasks.find((t) => t.id === member.lastAssignedTaskId) || null;
    }
    if (!task && sid) {
      task = [...team.tasks].reverse().find((t) => t.assigneeId === sid && t.status !== 'done' && t.status !== 'cancelled') || null;
    }

    const normStatus = VALID_TASK_STATUS.has(String(status || '').toLowerCase())
      ? String(status).toLowerCase()
      : 'review';
    const cleanSummary = cleanText(summary || (worker ? readRecentTurnsSummary(worker, 1) : ''), 1200) || '(未附带文字总结)';

    if (task) {
      // Explicit worker 'done' moves to 'review' if supervisor exists so supervisor can verify, OR 'done' if requested cleanly.
      // We record exact requested status so board matches worker's report, while still waking supervisor for verification!
      task.status = normStatus;
      task.summary = cleanSummary;
      task.updatedAt = Date.now();
    }
    if (member) member.lastReportedAt = Date.now();

    const fromName = worker?.name || workerRef || 'Worker';
    this.pushFeed(team, {
      type: 'report',
      from: fromName,
      to: team.supervisorId ? (this.findLiveSessionByIdOrRef(team.supervisorId)?.name || team.supervisorId) : '',
      taskId: task?.id || '',
      text: `[${normStatus.toUpperCase()}] ${oneLine(cleanSummary, 160)}`,
      sessionKey: worker?.key || '',
    });
    this.changed(project.id);

    let wakeupScheduled = false;
    if (team.autoDispatch && team.supervisorId && (!sid || sid !== team.supervisorId)) {
      this.enqueueSupervisorEvent(project.id, {
        kind: 'report',
        workerName: fromName,
        taskId: task?.id || '',
        status: normStatus,
        summary: cleanSummary,
      });
      wakeupScheduled = true;
    }
    return { ok: true, projectId: project.id, task, status: normStatus, wakeupScheduled };
  }

  async inspectWorker({ projectId = '', workerRef, turns = 2, screen = false, lines = 40 } = {}) {
    const worker = this.findLiveSessionByIdOrRef(workerRef);
    if (!worker) throw new TeamError(404, `找不到 Worker 会话: ${workerRef}`);
    const found = this.resolveTeamForSession(worker);
    const pid = projectId || found?.projectId || '';
    const team = pid ? this.data.teams[pid] : null;
    const sid = sessionProjectIdentity(worker);
    const member = team?.members?.[sid] || null;
    const task = member?.lastAssignedTaskId ? team.tasks.find((t) => t.id === member.lastAssignedTaskId) : null;

    let screenText = '';
    if (screen || worker.kind === 'shell') {
      const cap = await this.router.tmux.capture(worker.key, { history: Math.max(0, lines - 50) });
      screenText = String(cap || '').split('\n').slice(-lines).join('\n');
    }
    const transcriptSummary = readRecentTurnsSummary(worker, Math.max(1, Math.min(6, Number(turns) || 2)));
    return {
      ok: true,
      name: worker.name,
      key: worker.key,
      kind: worker.kind,
      status: worker.status,
      cwd: worker.cwd,
      role: member?.role || '',
      humanTakeover: Boolean(member?.humanTakeover),
      activeTask: task || null,
      dialog: worker.dialog || null,
      transcript: transcriptSummary,
      screen: screenText,
    };
  }

  async askUser({ projectId = '', from = '', taskId = '', question = '', cwd = '' } = {}) {
    const project = this.resolveProject({ projectRef: projectId, sessionRef: from, cwd });
    const { team } = this.ensureTeam(project.id);
    const q = String(question || '').trim();
    if (!q) throw new TeamError(400, '请提供需要人类确认的问题内容。');
    const supLive = team.supervisorId ? this.findLiveSessionByIdOrRef(team.supervisorId) : null;
    const sender = String(from || supLive?.name || 'Supervisor').trim();
    const esc = {
      id: uid('esc'),
      ts: Date.now(),
      from: sender,
      taskId: String(taskId || '').trim().toUpperCase(),
      question: q.slice(0, 1200),
      resolved: false,
    };
    team.escalations.push(esc);
    if (team.escalations.length > MAX_ESCALATIONS) team.escalations.splice(0, team.escalations.length - MAX_ESCALATIONS);
    this.pushFeed(team, {
      type: 'ask_user',
      from: sender,
      to: 'User',
      taskId: esc.taskId,
      text: esc.question,
      sessionKey: supLive?.key || '',
    });
    this.changed(project.id);

    // Best-effort Feishu push notification if connected
    try {
      if (this.router?.api?.notify && this.router?.chatId) {
        await this.router.api.notify({
          title: `👑 [${project.name}] 主管请求拍板`,
          text: `${sender}${esc.taskId ? ` (${esc.taskId})` : ''}:\n${esc.question}`,
        });
      }
    } catch {
      // ignore if Feishu isn't connected
    }
    return { ok: true, projectId: project.id, escalation: esc };
  }

  resolveEscalation(projectId, escId) {
    const { project, team } = this.ensureTeam(projectId);
    const esc = team.escalations.find((e) => e.id === escId);
    if (!esc) throw new TeamError(404, `找不到待确认项: ${escId}`);
    esc.resolved = true;
    esc.resolvedAt = Date.now();
    this.changed(project.id);
    return this.snapshotProject(project.id);
  }

  // ---- Event-Driven Supervisor Wakeup ----

  onWorkerTurnEnd(session, turn) {
    if (!session) return;
    const found = this.resolveTeamForSession(session);
    if (!found) return;
    const { projectId, team, sid } = found;
    if (!team.supervisorId || sid === team.supervisorId) return;
    if (!team.autoDispatch) return;

    const member = team.members[sid];
    if (!member) return;
    // Skip if worker just explicitly called `fmuxctl team report` within the last 12s
    if (member.lastReportedAt && Date.now() - member.lastReportedAt < 12000) return;

    const activeTask = (member.lastAssignedTaskId && team.tasks.find((t) => t.id === member.lastAssignedTaskId))
      || [...team.tasks].reverse().find((t) => t.assigneeId === sid && t.status === 'in_progress')
      || null;

    // Only auto-wake supervisor if this worker was actually assigned work (or holds an in_progress task)
    if (!activeTask || (activeTask.status !== 'in_progress' && activeTask.status !== 'blocked')) return;
    // If human has taken over this worker, do NOT trigger automatic supervisor takeover/reassign!
    if (member.humanTakeover) return;

    const snippet = cleanText(turn?.text || session.lastText || '', 700) || '(该轮已结束，无文本输出)';
    activeTask.status = 'review';
    activeTask.summary = snippet;
    activeTask.updatedAt = Date.now();
    member.lastReportedAt = Date.now();

    this.pushFeed(team, {
      type: 'turn_end',
      from: session.name,
      to: this.findLiveSessionByIdOrRef(team.supervisorId)?.name || team.supervisorId,
      taskId: activeTask.id,
      text: `完成一轮回复，自动提交待审: ${oneLine(snippet, 130)}`,
      sessionKey: session.key,
    });
    this.changed(projectId);

    this.enqueueSupervisorEvent(projectId, {
      kind: 'turn_end',
      workerName: session.name,
      taskId: activeTask.id,
      status: 'review',
      summary: snippet,
    });
  }

  onWorkerBlocked(session) {
    if (!session) return;
    const found = this.resolveTeamForSession(session);
    if (!found) return;
    const { projectId, team, sid } = found;
    if (!team.supervisorId || sid === team.supervisorId) return;
    if (!team.autoDispatch) return;

    const member = this.ensureMemberRecord(team, session);
    if (member.humanTakeover) return;

    const dialogTitle = session.dialog?.question || session.dialog?.prompt || session.note || '等待终端交互确认';
    const sig = `${session.key}:${oneLine(dialogTitle, 80)}`;
    const prev = this.blockedNotified.get(session.key);
    if (prev && prev.sig === sig && Date.now() - prev.at < 30000) return;
    this.blockedNotified.set(session.key, { sig, at: Date.now() });

    const activeTask = (member.lastAssignedTaskId && team.tasks.find((t) => t.id === member.lastAssignedTaskId)) || null;
    if (activeTask && activeTask.status === 'in_progress') {
      activeTask.status = 'blocked';
      activeTask.updatedAt = Date.now();
    }

    const opts = Array.isArray(session.dialog?.options) && session.dialog.options.length
      ? ` 选项: ${session.dialog.options.slice(0, 4).map((o, i) => `${i + 1}.${o.label || o}`).join(' | ')}`
      : '';
    const text = `卡在交互确认框: ${oneLine(dialogTitle, 140)}${opts}`;

    this.pushFeed(team, {
      type: 'blocked',
      from: session.name,
      to: this.findLiveSessionByIdOrRef(team.supervisorId)?.name || team.supervisorId,
      taskId: activeTask?.id || '',
      text,
      sessionKey: session.key,
    });
    this.changed(projectId);

    this.enqueueSupervisorEvent(projectId, {
      kind: 'blocked',
      workerName: session.name,
      taskId: activeTask?.id || '',
      status: 'blocked',
      summary: `${text}。可运行 \`fmuxctl team inspect ${session.name} --screen\` 查看详情，必要时 \`fmuxctl keys\` 处理或 \`fmuxctl team ask-user\` 请人类拍板。`,
    });
  }

  enqueueSupervisorEvent(projectId, event) {
    const team = this.data.teams[projectId];
    if (!team || !team.autoDispatch || !team.supervisorId) return;
    let buf = this.wakeupBuffers.get(projectId);
    if (!buf) {
      buf = { events: [], timer: null };
      this.wakeupBuffers.set(projectId, buf);
    }
    buf.events.push({ ...event, ts: Date.now() });
    if (buf.timer) clearTimeout(buf.timer);
    const delay = Number.isFinite(Number(team.wakeupDebounceMs)) ? Math.max(0, Number(team.wakeupDebounceMs)) : this.defaultDebounceMs;
    buf.timer = setTimeout(() => {
      this.flushSupervisorWakeup(projectId).catch((err) => log('warn', 'team.wakeup', { projectId, message: err.message }));
    }, delay);
    buf.timer.unref?.();
  }

  async flushSupervisorWakeup(projectId) {
    const buf = this.wakeupBuffers.get(projectId);
    if (!buf) return;
    clearTimeout(buf.timer);
    this.wakeupBuffers.delete(projectId);
    const events = buf.events;
    if (!events.length) return;

    const team = this.data.teams[projectId];
    const project = this.projectStore?.get?.(projectId);
    if (!team || !project || !team.autoDispatch || !team.supervisorId) return;

    const sup = this.findLiveSessionByIdOrRef(team.supervisorId);
    if (!sup) {
      log('warn', 'team.wakeup_offline', { projectId, supervisorId: team.supervisorId });
      return;
    }

    const lines = [
      `[TEAM EVENT | Project: ${project.name} | ${events.length} 条新动态]`,
    ];
    for (const ev of events) {
      const tag = ev.kind === 'blocked'
        ? '⚠️ BLOCKED'
        : ev.kind === 'report'
          ? `📣 REPORT(${String(ev.status || 'done').toUpperCase()})`
          : ev.kind === 'handback'
            ? '🤝 HANDBACK'
            : '✅ TURN_END';
      lines.push(`- ${tag} @${ev.workerName}${ev.taskId ? ` [${ev.taskId}]` : ''}: ${cleanText(ev.summary, 420)}`);
    }
    lines.push(
      '',
      '请保持 Supervisor 职责（只做审阅/决策/并行派发，勿替 Worker 亲自写实现代码）：用 `fmuxctl team inspect <worker>` 核查产出后，达标则 `fmuxctl team board done <T-xx>` 并把后续可并行的子任务直接并行派发给空闲或临时 Worker（`fmuxctl team spawn`，共绩集群多卡实验已预批免询问、优先并行与高 GPU 利用率）；不达标则指出问题 `fmuxctl team assign` 退回返工；仅需重大方向拍板时调 `fmuxctl team ask-user "..."`。',
    );
    await this.deliver(sup, lines.join('\n'));
  }

  // ---- Snapshots for WebMUX & CLI ----

  buildMembersSnapshot(projectId) {
    const team = this.data.teams[projectId];
    const liveAll = this.liveSessions();
    const byId = new Map();

    // First include all live sessions belonging to this Project
    for (const s of liveAll) {
      const proj = this.projectStore?.resolveForSession?.(s);
      const sid = sessionProjectIdentity(s);
      const inTeam = Boolean(team && (team.supervisorId === sid || team.members?.[sid]));
      if (proj?.projectId !== projectId && !inTeam) continue;
      const meta = team?.members?.[sid] || {};
      const activeTask = team
        ? (team.tasks.find((t) => t.id === meta.lastAssignedTaskId && t.status !== 'done' && t.status !== 'cancelled')
          || team.tasks.find((t) => t.assigneeId === sid && t.status !== 'done' && t.status !== 'cancelled')
          || null)
        : null;
      byId.set(sid, {
        id: sid,
        key: s.key,
        name: s.name,
        kind: s.kind,
        status: s.status,
        cwd: s.cwd,
        online: true,
        isSupervisor: Boolean(team && team.supervisorId === sid),
        role: (team && team.supervisorId === sid) ? 'Supervisor' : (meta.role || ''),
        humanTakeover: Boolean(meta.humanTakeover),
        humanTakeoverAt: meta.humanTakeoverAt || 0,
        worktree: meta.worktree || '',
        activeTaskId: activeTask?.id || '',
        activeTaskTitle: activeTask?.title || '',
        activeTaskStatus: activeTask?.status || '',
        lastText: cleanText(s.lastText || s.note || '', 180),
      });
    }

    // Keep supervisor first, then alphabetical workers
    return [...byId.values()].sort((a, b) => {
      if (a.isSupervisor !== b.isSupervisor) return a.isSupervisor ? -1 : 1;
      return a.name.localeCompare(b.name);
    });
  }

  snapshotProject(projectId) {
    const project = this.projectStore?.get?.(projectId);
    const team = this.data.teams[projectId];
    const members = this.buildMembersSnapshot(projectId);
    const supervisor = members.find((m) => m.isSupervisor) || null;
    if (!team) {
      return {
        projectId,
        projectName: project?.name || '',
        configured: false,
        supervisorId: '',
        supervisorKey: '',
        supervisorName: '',
        autoDispatch: true,
        maxAutoRounds: DEFAULT_MAX_AUTO_ROUNDS,
        members,
        tasks: [],
        feed: [],
        escalations: [],
      };
    }
    return {
      projectId,
      projectName: project?.name || '',
      configured: Boolean(team.supervisorId || team.tasks.length || team.feed.length),
      supervisorId: team.supervisorId || '',
      supervisorKey: supervisor?.key || '',
      supervisorName: supervisor?.name || team.supervisorId || '',
      autoDispatch: team.autoDispatch !== false,
      maxAutoRounds: team.maxAutoRounds || DEFAULT_MAX_AUTO_ROUNDS,
      members,
      tasks: team.tasks,
      feed: team.feed.slice(-40),
      escalations: team.escalations.filter((e) => !e.resolved),
    };
  }

  snapshotAll() {
    const out = {};
    const projects = this.allProjects();
    for (const p of projects) {
      out[p.id] = this.snapshotProject(p.id);
    }
    return out;
  }

  // Per-session lightweight metadata attached to every session in WebMUX `/api/state`
  sessionBadge(session) {
    const found = this.resolveTeamForSession(session);
    if (!found) return null;
    const { projectId, team, sid } = found;
    const isSupervisor = Boolean(team.supervisorId && team.supervisorId === sid);
    const member = team.members?.[sid] || null;
    const supLive = team.supervisorId ? this.findLiveSessionByIdOrRef(team.supervisorId) : null;
    const activeTask = (!isSupervisor && team.tasks)
      ? (team.tasks.find((t) => t.id === member?.lastAssignedTaskId && t.status !== 'done' && t.status !== 'cancelled')
        || team.tasks.find((t) => t.assigneeId === sid && t.status !== 'done' && t.status !== 'cancelled')
        || null)
      : null;
    if (!team.supervisorId && !member && !activeTask) return null;
    return {
      projectId,
      isSupervisor,
      role: isSupervisor ? 'Supervisor' : (member?.role || 'Worker'),
      humanTakeover: Boolean(!isSupervisor && member?.humanTakeover),
      autoDispatch: team.autoDispatch !== false,
      supervisorKey: supLive?.key || '',
      supervisorName: supLive?.name || team.supervisorId || '',
      activeTaskId: activeTask?.id || '',
      activeTaskTitle: activeTask?.title || '',
      activeTaskStatus: activeTask?.status || '',
      openEscalations: (team.escalations || []).filter((e) => !e.resolved).length,
    };
  }
}
