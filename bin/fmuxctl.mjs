#!/usr/bin/env node
import { loadConfig } from '../src/config.mjs';
import { callControl } from '../src/control.mjs';

const USAGE = `fmuxctl — control the running fmux

  fmuxctl ls [--json]                     list tmux sessions and their state
  fmuxctl status                          hub health
  fmuxctl peek <session> [-n LINES]       print the session's screen
  fmuxctl send <session> <text…>          type text into the session and press Enter
  fmuxctl keys <session> <key…>           send keys: enter esc up down tab c-c y n 1..9
  fmuxctl handoff <from> <to> [comment…]  send <from>'s last reply into <to>, with your comment on top
               [--turns N]                 the last N replies instead of one
               [--whole]                   every text block of the turn, not only the final one
               [--screen] [--lines N]      the end of <from>'s terminal instead (a shell always uses this)
  fmuxctl attach <session>                route the Feishu chat to the session
  fmuxctl detach                          route the Feishu chat back to the concierge
  fmuxctl new <name> [--agent claude|codex|agy|dsh|pi|shell] [--cwd DIR] [--prompt TEXT] [--no-attach]
               [--continue]                resume the latest conversation of that agent in DIR
               [--resume ID|TITLE]         resume a past conversation (agent and DIR come from it)
               [--no-yolo]                 start without auto-approve flags
  fmuxctl new                             post the new-session form to the chat, for the owner to fill in
  fmuxctl history [--json]                past Claude Code, Codex and agy conversations that can be resumed
  fmuxctl tasks <session> [-n LINES] [--task ID] [--json]
                                          show background tasks and task logs of a session (agy)
  fmuxctl gpu ls [--json]                 show live local/gongji GPUs and all registered leases by cluster
  fmuxctl gpu register --cluster local|gongji|volc --gpus 0|1|8 --session NAME --task DESC [--job-id ID] [--model NAME] [--host HOST] [--ttl 240]
  fmuxctl gpu release <lease-id> | --job-id ID | --session NAME [--cluster C]
  fmuxctl team status [--project P] [--all] [--json]
                                          show project supervisor, workers, task board, and recent events
  fmuxctl team init <session> [--project P] [--no-inject]
                                          designate an existing session as project Supervisor
  fmuxctl team spawn <name> [--project P] [--agent agy|claude|codex|dsh] [--role R] [--worktree] [--task T-01] [--force] [--prompt TEXT]
                                          launch a temporary worker session (auto-retired when done, resumable on demand)
  fmuxctl team retire <worker> [--project P] [--reason TEXT] [--force]
                                          kill a Lead-spawned temporary worker & save its conversation ID (user sessions protected)
  fmuxctl team revive <worker> [--project P] [--force] [--prompt TEXT]
                                          resume a retired temporary worker back to its saved conversation history
  fmuxctl team assign <worker> [--project P] [--task T-01] [--title T] [--force] <instruction…>
                                          assign a task to a worker (auto-resumes retired temporary workers from history)
  fmuxctl team report [--project P] [--worker W] [--task T-01] [--status done|review|blocked|in_progress] [--artifact PATH] [--evidence TEXT] <summary…>
                                          report task progress, artifacts, and verification evidence back to Supervisor
  fmuxctl team ask <peer-worker> [--project P] [--task T-01] <question…>
                                          peer-to-peer read-only clarification directly between workers
  fmuxctl team council [ls|open|verdict|respond|escalate|approve|reject] …
                                          manage Dual-Leader Council (low-context Reviewer, max 5 rounds, hard gate)
  fmuxctl team ledger [ls|add|rm] …       manage project Task Ledger (facts, decisions, dead ends -> .fmux/LEDGER.md)
  fmuxctl team config [--project P] [--auto-council commit_pr|all|off] [--reviewer-model M] [--council-max-rounds N] [--max-auto-rounds N]
                                          configure project auto-council mode, reviewer model and round caps
  fmuxctl team inspect <worker> [--turns N] [--screen] [-n|--lines LINES] [--json]
                                          inspect a worker's recent replies or terminal screen
  fmuxctl team wait [--project P] [--timeout SEC] [--since SEQ]
                                          silently wait out-of-band for the next worker/team event (zero tmux injection)
  fmuxctl team board [ls|add|update|done|block|rm] …
                                          manage the shared project task board (--depends, --artifact, --evidence)
  fmuxctl team ask-user [--project P] [--task T-01] <question…>
                                          escalate a decision or blocker to the human owner
  fmuxctl team pause|resume [--project P] pause or resume automatic supervisor dispatch & wakeups
  fmuxctl team takeover <worker> [--release] [--project P]
                                          lock/release human takeover protection on a worker
  fmuxctl rename <session> [new-tmux-name] [--title TITLE]
                                          rename the tmux session and/or inner agent conversation (/rename)
  fmuxctl kill <session> --yes            end the tmux session
  fmuxctl notify <text…> [--title T]      send a card to the owner's chat
  fmuxctl dashboard                       post a fresh session dashboard card
  fmuxctl show <session> [--terminal|--tasks]
                                          post the session's card to the chat: reply, terminal, or tasks

<session> is the number shown by "ls", or a loose name: part of the tmux name, of the
agent's title or of the directory. A name that fits several sessions is refused with the list.`;

function take(args, flag) {
  const i = args.indexOf(flag);
  if (i < 0) return undefined;
  const [, value] = args.splice(i, 2);
  return value;
}

function has(args, flag) {
  const i = args.indexOf(flag);
  if (i < 0) return false;
  args.splice(i, 1);
  return true;
}

const STATUS = { working: 'working', background: 'BG-TASK', idle: 'idle', blocked: 'BLOCKED', shell: 'shell' };

async function main() {
  const args = process.argv.slice(2);
  const cmd = args.shift();
  const { socket } = loadConfig();
  const call = (method, params) => callControl(socket, method, params);
  switch (cmd) {
    case 'ls': {
      const json = has(args, '--json');
      const list = await call('ls');
      if (json) return console.log(JSON.stringify(list, null, 2));
      if (!list.length) return console.log('no tmux sessions');
      list.forEach((s, i) => {
        const since = new Date(s.since).toTimeString().slice(0, 5);
        const stLabel = s.attention?.label || STATUS[s.status] || s.status;
        const attnNote = s.attention?.summary ? `  [!] ${s.attention.summary.slice(0, 60)}` : '';
        console.log(`${String(i + 1).padStart(2)}. ${s.attached ? '*' : ' '} ${s.name.padEnd(20)} ${s.kind.padEnd(6)} ${stLabel.padEnd(9)} since ${since}${s.note ? `  (${s.note})` : ''}${attnNote}${s.title ? `  — ${s.title}` : ''}`);
      });
      return undefined;
    }
    case 'history': {
      const json = has(args, '--json');
      const list = await call('history');
      if (json) return console.log(JSON.stringify(list, null, 2));
      for (const c of list) {
        const when = new Date(c.updatedAt).toLocaleString('sv-SE').slice(5, 16);
        console.log(`${c.agent.padEnd(6)} ${c.id.slice(0, 8)}  ${when}  ${c.title.replace(/\s+/g, ' ').slice(0, 44).padEnd(44)}  ${c.cwd}`);
      }
      return undefined;
    }
    case 'status':
    case 'detach':
    case 'dashboard':
      return console.log(JSON.stringify(await call(cmd), null, 2));
    case 'peek': {
      const lines = Number(take(args, '-n') || 40);
      const r = await call('peek', { ref: args[0], lines });
      console.log(`# ${r.name} · ${r.kind} · ${r.status}${r.note ? ` (${r.note})` : ''}`);
      return console.log(r.screen);
    }
    case 'send':
      return console.log(JSON.stringify(await call('send', { ref: args[0], text: args.slice(1).join(' ') })));
    case 'keys':
      return console.log(JSON.stringify(await call('keys', { ref: args[0], keys: args.slice(1) })));
    case 'handoff': {
      const params = { turns: Number(take(args, '--turns') || 1), lines: Number(take(args, '--lines') || 40), whole: has(args, '--whole'), screen: has(args, '--screen') };
      const [from, to, ...comment] = args;
      if (!from || !to) throw new Error('usage: fmuxctl handoff <from> <to> [comment…]');
      return console.log(JSON.stringify(await call('handoff', { from, to, comment: comment.join(' '), ...params }), null, 2));
    }
    case 'attach':
      return console.log(JSON.stringify(await call('attach', { ref: args[0] })));
    case 'show':
      return console.log(JSON.stringify(await call('show', { terminal: has(args, '--terminal'), tasks: has(args, '--tasks'), ref: args[0] })));
    case 'tasks': {
      const json = has(args, '--json');
      const lines = Number(take(args, '-n') || 40);
      const taskId = take(args, '--task');
      const r = await call('tasks', { ref: args[0], taskId, lines });
      if (json) return console.log(JSON.stringify(r, null, 2));
      console.log(`# ${r.name} · ${r.kind} · ${r.status} (${r.runningTasks} running / ${r.tasks.length} total)`);
      for (const t of r.tasks) {
        console.log(`  [${t.status.padEnd(7)}] ${t.shortId.padEnd(10)} (${t.kind}) ${t.description}${t.summary ? ` — ${t.summary}` : ''}`);
      }
      if (r.log) console.log(`\n--- log (${r.selectedTaskId}) ---\n${r.log}`);
      return undefined;
    }
    case 'new': {
      if (has(args, '--help') || has(args, '-h')) {
        console.log(USAGE);
        return undefined;
      }
      if (!args.length) return console.log(JSON.stringify(await call('form')));
      const resume = take(args, '--resume') || (has(args, '--continue') ? 'last' : 'new');
      const params = {
        agent: take(args, '--agent') || 'claude',
        cwd: take(args, '--cwd') || '~',
        prompt: take(args, '--prompt') || '',
        model: take(args, '--model') || '',
        effort: take(args, '--effort') || '',
        attach: !has(args, '--no-attach'),
        yolo: !has(args, '--no-yolo'),
        resume,
      };
      return console.log(JSON.stringify(await call('new', { name: args[0], ...params }), null, 2));
    }
    case 'rename': {
      const sessionTitle = take(args, '--title') || '';
      const tmuxName = take(args, '--tmux') || args[1] || '';
      if (!args[0] || (!tmuxName && !sessionTitle)) {
        throw new Error('usage: fmuxctl rename <session> [new-tmux-name] [--title "Conversation Title"]');
      }
      return console.log(JSON.stringify(await call('rename', { ref: args[0], tmuxName, sessionTitle }), null, 2));
    }
    case 'kill':
      if (!has(args, '--yes')) throw new Error('refusing to kill without --yes');
      return console.log(JSON.stringify(await call('kill', { ref: args[0] })));
    case 'notify': {
      const title = take(args, '--title');
      return console.log(JSON.stringify(await call('notify', { title, text: args.join(' ') })));
    }
    case 'gpu': {
      const sub = args.shift() || 'ls';
      if (sub === 'ls') {
        const json = has(args, '--json');
        const snap = await call('gpu.ls');
        if (json) return console.log(JSON.stringify(snap, null, 2));
        console.log(`=== 本机器 (local · ${snap.hostName}) ===`);
        for (const g of snap.localGpus) {
          console.log(`  GPU ${g.index} ${g.name} | ${g.utilization}% | ${g.memoryUsedMb}/${g.memoryTotalMb} MiB | ${g.temperatureC}C | ${g.powerW}W`);
        }
        for (const l of snap.clusters?.local?.leases || []) {
          console.log(`  [LEASE ${l.id}] GPU:${l.gpus.join(',')} session=${l.session || '-'} task=${l.task} (${l.expired ? 'EXPIRED' : l.status})`);
        }
        console.log(`=== 共绩集群 (gongji · handi* ${snap.gongjiJobs?.length || 0} live) ===`);
        for (const j of snap.gongjiJobs || []) {
          console.log(`  [LIVE ${j.taskId}] ${j.status}/${j.jobStatus} ${j.subType} ${j.gpuCount}x${j.model} ¥${j.costYuan} — ${j.name}`);
        }
        for (const l of snap.clusters?.gongji?.leases || []) {
          console.log(`  [LEASE ${l.id}] job=${l.jobId || '-'} GPU:${l.gpus.join(',')} ${l.model || ''} session=${l.session || '-'} task=${l.task}`);
        }
        console.log(`=== 火山集群 (volc · handi* ${snap.volcJobs?.length || 0} live · ${snap.clusters?.volc?.leases?.length || 0} leases) ===`);
        for (const q of snap.volcQueues || []) {
          console.log(`  [QUEUE ${q.name}] ${q.gpuAllocated}/${q.gpuTotal} alloc | ${q.gpuFree} free (${q.freeWorkers8}x8G) | handi=${q.handiJobs || 0} | cluster_running=${q.totalRunningJobs || 0} (${q.id})`);
        }
        for (const j of snap.volcJobs || []) {
          console.log(`  [LIVE ${j.jobId}] ${j.queueName} ${j.status} ${j.gpuCount}x${j.model} — ${j.name}`);
        }
        for (const l of snap.clusters?.volc?.leases || []) {
          console.log(`  [LEASE ${l.id}] job=${l.jobId || '-'} GPU:${l.gpus.join(',')} ${l.model || ''} session=${l.session || '-'} task=${l.task} (${l.expired ? 'EXPIRED' : l.status})`);
        }
        return undefined;
      }
      if (sub === 'register') {
        const params = {
          cluster: take(args, '--cluster') || '',
          gpus: take(args, '--gpus') || '0',
          host: take(args, '--host') || '',
          jobId: take(args, '--job-id') || '',
          session: take(args, '--session') || '',
          task: take(args, '--task') || args.join(' '),
          model: take(args, '--model') || '',
          note: take(args, '--note') || '',
          status: take(args, '--status') || 'running',
          ttlMinutes: Number(take(args, '--ttl') || 240),
        };
        return console.log(JSON.stringify(await call('gpu.register', params), null, 2));
      }
      if (sub === 'heartbeat') {
        const id = take(args, '--id') || take(args, '--job-id') || args[0];
        const params = {
          id,
          status: take(args, '--status'),
          note: take(args, '--note'),
          ttlMinutes: take(args, '--ttl') ? Number(take(args, '--ttl')) : undefined,
        };
        return console.log(JSON.stringify(await call('gpu.heartbeat', params), null, 2));
      }
      if (sub === 'release') {
        const session = take(args, '--session');
        const jobId = take(args, '--job-id');
        const cluster = take(args, '--cluster');
        const id = take(args, '--id') || (!session && !jobId ? args[0] : undefined);
        return console.log(JSON.stringify(await call('gpu.release', { id, jobId, session, cluster }), null, 2));
      }
      throw new Error('usage: fmuxctl gpu ls|register|heartbeat|release');
    }
    case 'team': {
      const sub = args.shift() || 'status';
      if (sub === '-h' || sub === '--help' || sub === 'help' || has(args, '--help') || has(args, '-h')) {
        console.log(USAGE);
        return undefined;
      }
      const cwd = process.cwd();
      const envSession = process.env.FMUX_SESSION || process.env.TMUX_PANE || '';
      const project = take(args, '--project') || take(args, '-p') || '';
      const json = has(args, '--json');
      const parsePositiveInt = (raw, flag) => {
        if (raw === undefined) return undefined;
        const n = Number(raw);
        if (!Number.isInteger(n) || n < 1) throw new Error(`invalid positive integer for ${flag}: ${raw}`);
        return n;
      };
      if (sub === 'status') {
        const all = has(args, '--all');
        const snap = await call('team.status', { project, cwd, all });
        if (json || all) return console.log(JSON.stringify(snap, null, 2));
        const cMode = String(snap.autoCouncilMode || 'commit_pr').toUpperCase();
        console.log(`=== TEAM: ${snap.projectName || snap.projectId} (${snap.autoDispatch ? 'AUTO' : 'PAUSED'} · Council-Auto: ${cMode}) ===`);
        console.log(`Supervisor: ${snap.supervisorName ? `👑 ${snap.supervisorName}` : '(未指定)'} · Reviewer: ${snap.reviewerModel || 'gemini-4-carbon-high'} (max ${snap.councilMaxRounds || 5}R)`);
        if (snap.activeProposition) {
          const pr = snap.activeProposition;
          console.log(`Proposition: ${pr.id} [${String(pr.stage || '').toUpperCase()}] ${String(pr.prompt || '').replace(/\s+/g, ' ').slice(0, 88)}`);
        }
        const activeCouncils = (snap.councils || []).filter((c) => c.status === 'open' || c.status === 'escalated');
        if (activeCouncils.length) {
          console.log(`Active Councils (${activeCouncils.length}):`);
          for (const c of activeCouncils) {
            const scope = c.gateProject ? 'ALL' : (c.taskIds?.length ? c.taskIds.join(',') : 'SOFT');
            console.log(`  ◎ ${c.id} [${String(c.status).toUpperCase().padEnd(9)}] R${c.round}/${c.maxRounds} (${c.reviewerModel}) gate=${scope} ${c.topic}`);
          }
        }
        console.log(`Members (${snap.members.length}):`);
        for (const m of snap.members) {
          const badge = m.isSupervisor ? '👑 LEAD' : (m.isReviewer ? '◎ REV' : (m.humanTakeover ? '📌 HUMAN' : 'AUTO'));
          const origin = m.isSupervisor ? '' : (m.spawnedBy === 'supervisor' ? ' [TMP]' : ' [USER]');
          const dispSt = m.attention?.label
            ? m.attention.label.toLowerCase()
            : ((m.status !== 'blocked' && m.discussing) ? 'discussing' : (m.status || '-'));
          const discTag = m.discussing ? ` council=${m.discussing.id}(R${m.discussing.round}/${m.discussing.maxRounds})` : '';
          const attnTag = m.attention?.summary ? ` [! ${m.attention.summary.slice(0, 48)}]` : '';
          console.log(`  - ${m.name.padEnd(18)} ${String(m.kind || '-').padEnd(6)} ${String(dispSt).padEnd(10)} [${badge}]${origin}${m.role && !m.isSupervisor ? ` (${m.role})` : ''}${discTag}${m.activeTaskId ? ` task=${m.activeTaskId}` : ''}${attnTag}`);
        }
        if (snap.retiredMembers?.length) {
          console.log(`Retired Temporary Workers (${snap.retiredMembers.length}, resumable via assign/revive):`);
          for (const r of snap.retiredMembers) {
            console.log(`  - ${r.name.padEnd(18)} ${String(r.agent || '-').padEnd(6)} ${r.resumable ? 'RESUMABLE ' : 'FRESH     '} (${r.role || 'Worker'})${r.retireReason ? ` — ${r.retireReason}` : ''}`);
          }
        }
        console.log(`Tasks (${snap.tasks.length}):`);
        for (const t of snap.tasks) {
          const lockTag = t.blockingCouncilId ? `[🔒 ${t.blockingCouncilId}] ` : (t.readyToDispatch && t.dependsOn?.length ? '[🔓 READY] ' : '');
          console.log(`  - ${t.id} [${t.status.toUpperCase().padEnd(11)}] ${lockTag}${t.assigneeName ? `@${t.assigneeName} ` : ''}${t.title}${t.summary ? ` — ${t.summary.replace(/\s+/g, ' ').slice(0, 80)}` : ''}`);
        }
        if (snap.escalations?.length) {
          console.log(`Pending Escalations (${snap.escalations.length}):`);
          for (const e of snap.escalations) console.log(`  ! [${e.id}] ${e.from}: ${e.question}`);
        }
        return undefined;
      }
      if (sub === 'init' || sub === 'supervisor') {
        const spawn = has(args, '--spawn');
        const agent = take(args, '--agent') || 'agy';
        const prompt = take(args, '--prompt') || '';
        const injectProtocol = !has(args, '--no-inject');
        const sessionRef = args[0] || '';
        if (!spawn && !sessionRef) throw new Error('usage: fmuxctl team init <session> [--project P] [--no-inject]  OR  --spawn [name]');
        return console.log(JSON.stringify(await call('team.supervisor', { project, cwd, sessionRef, spawn, name: sessionRef, agent, prompt, injectProtocol }), null, 2));
      }
      if (sub === 'spawn') {
        const agent = take(args, '--agent') || 'codex';
        const role = take(args, '--role') || '';
        const taskId = take(args, '--task') || '';
        const taskTitle = take(args, '--title') || '';
        const prompt = take(args, '--prompt') || '';
        const model = take(args, '--model') || '';
        const effort = take(args, '--effort') || '';
        const useWorktree = has(args, '--worktree');
        const force = has(args, '--force');
        const injectContext = !has(args, '--no-context');
        const name = args.shift() || '';
        const finalPrompt = prompt || args.join(' ');
        return console.log(JSON.stringify(await call('team.spawn', { project, cwd, name, agent, role, taskId, taskTitle, prompt: finalPrompt, model, effort, useWorktree, injectContext, force }), null, 2));
      }
      if (sub === 'assign') {
        const taskId = take(args, '--task') || '';
        const title = take(args, '--title') || '';
        const force = has(args, '--force');
        const actor = take(args, '--from') || '';
        const workerRef = args.shift();
        const instruction = args.join(' ');
        if (!workerRef) throw new Error('usage: fmuxctl team assign <worker> [--task T-01] [--title T] <instruction…>');
        return console.log(JSON.stringify(await call('team.assign', { project, cwd, workerRef, taskId, title, instruction, force, actor }), null, 2));
      }
      if (sub === 'report') {
        const workerRef = take(args, '--worker') || envSession;
        const taskId = take(args, '--task') || '';
        const status = take(args, '--status') || 'done';
        const evidence = take(args, '--evidence') || '';
        const artifacts = [];
        while (true) {
          const a = take(args, '--artifact');
          if (a === undefined) break;
          artifacts.push(...String(a).split(',').map((s) => s.trim()).filter(Boolean));
        }
        const summary = args.join(' ');
        return console.log(JSON.stringify(await call('team.report', { project, cwd, workerRef, taskId, status, summary, artifacts, evidence }), null, 2));
      }
      if (sub === 'ask') {
        const fromRef = take(args, '--from') || envSession;
        const taskId = take(args, '--task') || '';
        const force = has(args, '--force');
        const toRef = args.shift() || '';
        const question = args.join(' ');
        if (!toRef || !question) throw new Error('usage: fmuxctl team ask <peer-worker> [--task T-01] <question…>');
        return console.log(JSON.stringify(await call('team.ask', { project, cwd, fromRef, toRef, taskId, question, force }), null, 2));
      }
      if (sub === 'council') {
        const op = args.shift() || 'ls';
        if (op === 'ls' || op === 'status') {
          const snap = await call('team.status', { project, cwd });
          if (json) return console.log(JSON.stringify(snap.councils || [], null, 2));
          for (const c of snap.councils || []) {
            console.log(`${c.id} [${String(c.status).toUpperCase().padEnd(9)}] R${c.round}/${c.maxRounds} (${c.reviewerModel}) ${c.topic}`);
          }
          return undefined;
        }
        if (op === 'open') {
          const brief = take(args, '--brief') || '';
          const tasksRaw = take(args, '--tasks') || '';
          const phase = take(args, '--phase') || '';
          const model = take(args, '--model') || '';
          const maxRounds = parsePositiveInt(take(args, '--max-rounds'), '--max-rounds');
          const gateProject = has(args, '--gate-project');
          const hardGate = !has(args, '--soft-gate');
          const actor = take(args, '--from') || envSession || 'Supervisor';
          const topic = args.join(' ');
          const taskIds = tasksRaw ? tasksRaw.split(',').map((s) => s.trim()).filter(Boolean) : [];
          return console.log(JSON.stringify(await call('team.council.open', {
            project, cwd, sessionRef: envSession, topic, brief, taskIds, gateProject, hardGate, phase, model, actor,
            maxRounds: maxRounds ?? null,
          }), null, 2));
        }
        if (op === 'verdict') {
          const verdict = take(args, '--verdict') || '';
          const actor = take(args, '--from') || envSession || 'Reviewer';
          const councilId = args.shift() || '';
          const summary = args.join(' ');
          return console.log(JSON.stringify(await call('team.council.verdict', { project, cwd, sessionRef: envSession, councilId, verdict, summary, actor }), null, 2));
        }
        if (op === 'respond' || op === 'escalate') {
          const actor = take(args, '--from') || envSession || 'Supervisor';
          const councilId = args.shift() || '';
          const response = args.join(' ');
          return console.log(JSON.stringify(await call('team.council.respond', { project, cwd, sessionRef: envSession, councilId, response, escalate: op === 'escalate', actor }), null, 2));
        }
        if (op === 'approve' || op === 'reject') {
          const councilId = args.shift() || '';
          const note = args.join(' ');
          return console.log(JSON.stringify(await call('team.council.decide', { project, cwd, sessionRef: envSession, councilId, decision: op, note }), null, 2));
        }
        throw new Error('usage: fmuxctl team council ls|open|verdict|respond|escalate|approve|reject');
      }
      if (sub === 'ledger') {
        const op = args.shift() || 'ls';
        if (op === 'ls') {
          const snap = await call('team.status', { project, cwd });
          if (json) return console.log(JSON.stringify(snap.ledger || [], null, 2));
          for (const it of snap.ledger || []) {
            console.log(`[${String(it.kind).toUpperCase().padEnd(8)}] ${it.id} ${it.text}${it.source ? ` (${it.source})` : ''}`);
          }
          return undefined;
        }
        if (op === 'add') {
          const kind = take(args, '--kind') || 'fact';
          const source = take(args, '--source') || '';
          const actor = take(args, '--from') || envSession || 'Supervisor';
          const text = args.join(' ');
          return console.log(JSON.stringify(await call('team.ledger.add', { project, cwd, sessionRef: envSession, kind, text, source, actor }), null, 2));
        }
        if (op === 'rm' || op === 'delete') {
          const entryId = args.shift() || '';
          return console.log(JSON.stringify(await call('team.ledger.rm', { project, cwd, sessionRef: envSession, entryId }), null, 2));
        }
        throw new Error('usage: fmuxctl team ledger ls|add|rm');
      }
      if (sub === 'config') {
        const reviewerModel = take(args, '--reviewer-model');
        const councilMaxRounds = parsePositiveInt(take(args, '--council-max-rounds'), '--council-max-rounds');
        const maxAutoRounds = parsePositiveInt(take(args, '--max-auto-rounds'), '--max-auto-rounds');
        const autoCouncilRaw = take(args, '--auto-council');
        let autoCouncilMode;
        if (autoCouncilRaw !== undefined) {
          const low = String(autoCouncilRaw).trim().toLowerCase();
          if (['commit_pr', 'commit', 'pr'].includes(low)) autoCouncilMode = 'commit_pr';
          else if (['all', 'on', 'true', '1', 'yes'].includes(low)) autoCouncilMode = 'all';
          else if (['off', 'false', '0', 'no'].includes(low)) autoCouncilMode = 'off';
          else throw new Error(`invalid --auto-council value: ${autoCouncilRaw} (use commit_pr|all|off)`);
        }
        return console.log(JSON.stringify(await call('team.config', {
          project, cwd, sessionRef: envSession,
          ...(reviewerModel ? { reviewerModel } : {}),
          ...(councilMaxRounds !== undefined ? { councilMaxRounds } : {}),
          ...(maxAutoRounds !== undefined ? { maxAutoRounds } : {}),
          ...(autoCouncilMode !== undefined ? { autoCouncilMode } : {}),
        }), null, 2));
      }
      if (sub === 'wait') {
        const secRaw = take(args, '--timeout');
        const sinceRaw = take(args, '--since');
        const timeoutSec = secRaw !== undefined ? Number(secRaw) : 1800;
        const since = sinceRaw !== undefined ? Number(sinceRaw) : 0;
        if (!Number.isFinite(timeoutSec) || timeoutSec <= 0) throw new Error(`invalid --timeout seconds: ${secRaw}`);
        if (!Number.isFinite(since) || since < 0) throw new Error(`invalid --since seq: ${sinceRaw}`);
        const timeoutMs = Math.min(3600000, Math.round(timeoutSec * 1000));
        const res = await callControl(socket, 'team.wait', { project, cwd, sessionRef: envSession, timeoutMs, since: Math.floor(since) }, timeoutMs + 5000);
        return console.log(JSON.stringify(res, null, 2));
      }
      if (sub === 'inspect') {
        const turns = Number(take(args, '--turns') || 2);
        const screen = has(args, '--screen');
        const lines = Number(take(args, '-n') || take(args, '--lines') || 40);
        const workerRef = args[0];
        if (!workerRef) throw new Error('usage: fmuxctl team inspect <worker> [--turns N] [--screen] [-n|--lines LINES]');
        const r = await call('team.inspect', { project, workerRef, turns, screen, lines });
        if (json) return console.log(JSON.stringify(r, null, 2));
        console.log(`# ${r.name} · ${r.kind} · ${r.status}${r.role ? ` · ${r.role}` : ''}${r.humanTakeover ? ' · 📌HUMAN' : ''}`);
        if (r.activeTask) console.log(`Task: ${r.activeTask.id} [${r.activeTask.status}] ${r.activeTask.title}`);
        if (r.transcript) console.log(`\n--- Recent Turns ---\n${r.transcript}`);
        if (r.screen) console.log(`\n--- Screen ---\n${r.screen}`);
        return undefined;
      }
      if (sub === 'board') {
        const op = args.shift() || 'ls';
        if (op === 'ls') {
          const snap = await call('team.status', { project, cwd });
          if (json) return console.log(JSON.stringify(snap.tasks, null, 2));
          for (const t of snap.tasks) console.log(`${t.id} [${t.status.toUpperCase().padEnd(11)}] ${t.assigneeName ? `@${t.assigneeName} ` : ''}${t.title}`);
          return undefined;
        }
        if (op === 'add') {
          const description = take(args, '--desc') || '';
          const assignee = take(args, '--assignee') || '';
          const deliverable = take(args, '--deliverable') || '';
          const deliverTo = take(args, '--deliver-to') || '';
          const depsRaw = [];
          while (true) {
            const d = take(args, '--depends');
            if (d === undefined) break;
            depsRaw.push(...String(d).split(',').map((s) => s.trim()).filter(Boolean));
          }
          const status = take(args, '--status') || 'todo';
          const dependsOn = [...new Set(depsRaw)];
          const title = args.join(' ');
          return console.log(JSON.stringify(await call('team.board.add', { project, cwd, title, description, assignee, dependsOn, deliverable, deliverTo, status }), null, 2));
        }
        if (op === 'update' || op === 'done' || op === 'block') {
          const taskId = args.shift();
          if (!taskId) throw new Error(`usage: fmuxctl team board ${op} <T-01> [--status S] [--summary TEXT]`);
          const status = op === 'done' ? 'done' : op === 'block' ? 'blocked' : take(args, '--status');
          const summaryFlag = take(args, '--summary');
          const assignee = take(args, '--assignee');
          const deliverable = take(args, '--deliverable');
          const deliverTo = take(args, '--deliver-to');
          const evidence = take(args, '--evidence');
          const artifactsRaw = [];
          while (true) {
            const a = take(args, '--artifact');
            if (a === undefined) break;
            artifactsRaw.push(...String(a).split(',').map((s) => s.trim()).filter(Boolean));
          }
          const artifacts = artifactsRaw.length ? [...new Set(artifactsRaw)] : undefined;
          const clearDepends = has(args, '--clear-depends');
          const depsRaw = [];
          while (true) {
            const d = take(args, '--depends');
            if (d === undefined) break;
            depsRaw.push(...String(d).split(',').map((s) => s.trim()).filter(Boolean));
          }
          const dependsOn = clearDepends ? [] : (depsRaw.length ? [...new Set(depsRaw)] : undefined);
          const title = take(args, '--title');
          const resetRounds = has(args, '--reset-rounds');
          const summary = summaryFlag ?? (op !== 'update' && args.length ? args.join(' ') : undefined);
          return console.log(JSON.stringify(await call('team.board.update', { project, cwd, taskId, status, summary, assignee, dependsOn, deliverable, deliverTo, artifacts, evidence, title, resetRounds }), null, 2));
        }
        if (op === 'rm' || op === 'delete') {
          const taskId = args.shift();
          if (!taskId) throw new Error('usage: fmuxctl team board rm <T-01>');
          return console.log(JSON.stringify(await call('team.board.delete', { project, cwd, taskId }), null, 2));
        }
        throw new Error('usage: fmuxctl team board ls|add|update|done|block|rm');
      }
      if (sub === 'ask-user') {
        const taskId = take(args, '--task') || '';
        const from = take(args, '--from') || envSession || '';
        const question = args.join(' ');
        if (!question) throw new Error('usage: fmuxctl team ask-user <question…>');
        return console.log(JSON.stringify(await call('team.ask_user', { project, cwd, from, taskId, question }), null, 2));
      }
      if (sub === 'pause' || sub === 'resume') {
        return console.log(JSON.stringify(await call('team.config', { project, cwd, sessionRef: envSession, autoDispatch: sub === 'resume' }), null, 2));
      }
      if (sub === 'takeover') {
        const release = has(args, '--release');
        const workerRef = args[0];
        if (!workerRef) throw new Error('usage: fmuxctl team takeover <worker> [--release]');
        return console.log(JSON.stringify(await call('team.takeover', { project, cwd, workerRef, active: !release }), null, 2));
      }
      if (sub === 'retire') {
        const reason = take(args, '--reason') || '';
        const force = has(args, '--force');
        const workerRef = args.shift();
        if (!workerRef) throw new Error('usage: fmuxctl team retire <worker> [--reason TEXT] [--force]');
        return console.log(JSON.stringify(await call('team.retire', { project, cwd, workerRef, reason: reason || args.join(' '), force }), null, 2));
      }
      if (sub === 'revive') {
        const prompt = take(args, '--prompt') || '';
        const force = has(args, '--force');
        const workerRef = args.shift();
        if (!workerRef) throw new Error('usage: fmuxctl team revive <worker> [--force] [--prompt TEXT]');
        return console.log(JSON.stringify(await call('team.revive', { project, cwd, workerRef, prompt: prompt || args.join(' '), force }), null, 2));
      }
      if (sub === 'role') {
        const workerRef = args.shift();
        const role = args.join(' ');
        if (!workerRef) throw new Error('usage: fmuxctl team role <worker> <role…>');
        return console.log(JSON.stringify(await call('team.role', { project, cwd, workerRef, role }), null, 2));
      }
      throw new Error('usage: fmuxctl team status|init|spawn|retire|revive|assign|report|ask|council|ledger|config|inspect|wait|board|ask-user|pause|resume|takeover|role');
    }
    case 'dev': {
      const sub = args.shift();
      if (sub === 'say') return console.log(JSON.stringify(await call('dev.say', { replyTo: take(args, '--reply-to'), text: args.join(' ') })));
      if (sub === 'click') return console.log(JSON.stringify(await call('dev.click', { messageId: take(args, '--message'), formValue: JSON.parse(take(args, '--form') || '{}'), value: JSON.parse(args[0]) }), null, 1));
      if (sub === 'outbox') return console.log(JSON.stringify(await call('dev.outbox', { last: Number(args[0] || 5) }), null, 1));
      throw new Error('dev say|click|outbox (only with fmux --fake)');
    }
    default:
      console.log(USAGE);
      return undefined;
  }
}

main().catch((err) => {
  console.error(`fmuxctl: ${err.message}`);
  process.exit(1);
});
