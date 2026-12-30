#!/usr/bin/env node
import path from 'node:path';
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
  fmuxctl gpu register --cluster local|gongji|volc --gpus 0|1|8 --session NAME --task DESC [--job-id ID] [--model NAME] [--host HOST] [--status running|queued] [--ttl 240]
  fmuxctl gpu release <lease-id> | --job-id ID | --session NAME [--cluster C]
  fmuxctl team status [--project P] [--all] [--json]
                                          show project supervisor, workers, task board, and recent events
  fmuxctl team init <session> [--project P] [--no-inject]
                                          designate an existing session as project Supervisor
  fmuxctl team spawn <name> [--project P] [--agent agy|claude|codex|dsh] [--role R] [--worktree] [--cwd DIR] [--task T-01] [--force] [--prompt TEXT]
                                          launch a temporary worker session (default --agent agy / Gemini Helium · medium, auto-retired when done, resumable on demand)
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
  fmuxctl team broadcast "<text>" [--to <worker>] [--push] [--project <id>]
                                          broadcast a live note to the project swarm inbox (optionally push to workers)
  fmuxctl team evidence [--query <q>] [--id <eid>] [--verify <eid> --verdict verified|rejected --note <txt>] [--cite <id1,id2> --task <T-xx>] [--project <id>]
                                          query/preview/unfold, cite or verify shared swarm evidence entries
  fmuxctl team modelswitch [on|off|status|check|eval] [--mode one_way|bidirectional] [--judge-every <N>] [--project <id>]
                                          configure or evaluate zero-cost trajectory stall detection & model switching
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
  fmuxctl kr ls [--project P] [--session S] [--scope session|project|all] [--kind K] [--q TEXT] [--json]
                                          list Key Results within caller scope
  fmuxctl kr add --target|--url|--path VALUE [--title T] [--scope session|project] [--kind K] [--note N] [--pin] [--project P] [--session S] [--json]
                                          save a file or http(s) URL as a Key Result
  fmuxctl kr pin <id> [--unpin] [--json]  pin or unpin a Key Result
  fmuxctl kr rm <id> [--json]             delete a Key Result by ID
                                          (host calls outside a project dir require --cross-project AND server host auth via FMUX_HOST_ADMIN_TOKEN or authorizeKrHost or root)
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
  const crossProject = has(args, '--cross-project') || process.env.FMUX_ADMIN === '1';
  const cmd = args.shift();
  const cfg = loadConfig();
  const { socket } = cfg;
  const callerMeta = {
    _callerPane: process.env.FMUX_SESSION || process.env.TMUX_PANE || '',
    _callerPid: process.pid,
    _callerCwd: process.cwd(),
    ...(crossProject ? { _crossProject: true } : {}),
    ...(process.env.FMUX_HOST_ADMIN_TOKEN ? { _hostAdminToken: process.env.FMUX_HOST_ADMIN_TOKEN } : {}),
  };
  const call = (method, params) => callControl(socket, method, { ...callerMeta, ...(params || {}) });
  const callWeb = async (method, apiPath, body) => {
    const webCfg = cfg.web || {};
    if (webCfg.enabled === false) throw new Error('web UI is disabled; team swarm commands require the web API');
    const rawHost = String(webCfg.host || '127.0.0.1').trim() || '127.0.0.1';
    const host = rawHost === '0.0.0.0' || rawHost === '::' ? '127.0.0.1' : rawHost;
    const port = Number(webCfg.port) || 18790;
    const base = `http://${host.includes(':') && !host.startsWith('[') ? `[${host}]` : host}:${port}`;
    const headers = { 'Content-Type': 'application/json' };
    if (webCfg.token) headers.Authorization = `Bearer ${webCfg.token}`;
    const res = await fetch(`${base}${apiPath}`, {
      method,
      headers,
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const text = await res.text();
    let data = {};
    try { data = text ? JSON.parse(text) : {}; } catch { data = { raw: text }; }
    if (!res.ok) throw new Error(data?.error || `web API HTTP ${res.status}`);
    return data;
  };
  switch (cmd) {
    case 'ls': {
      const json = has(args, '--json');
      const all = has(args, '--all');
      const list = await call('ls', all ? { all: true } : {});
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
        cwd: take(args, '--cwd') || '',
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
        const leaseStatus = (l) => {
          if (l.expired) return 'EXPIRED';
          const eff = String(l.effectiveStatus || l.status || 'running').toLowerCase();
          if (eff === 'queued' && l.liveStatus) return `queued (${l.liveStatus})`;
          return eff;
        };
        const handiQueueText = (runJobs, runGpus, queueJobs, queueGpus) => (
          `运行=${runJobs ?? 0} (${runGpus ?? 0}G)` + ((queueJobs || queueGpus) ? ` · 排队=${queueJobs ?? 0} (${queueGpus ?? 0}G)` : '')
        );
        console.log(`=== 本机器 (local · ${snap.hostName}) ===`);
        for (const g of snap.localGpus) {
          console.log(`  GPU ${g.index} ${g.name} | ${g.utilization}% | ${g.memoryUsedMb}/${g.memoryTotalMb} MiB | ${g.temperatureC}C | ${g.powerW}W`);
        }
        for (const l of snap.clusters?.local?.leases || []) {
          console.log(`  [LEASE ${l.id}] GPU:${l.gpus.join(',')} session=${l.session || '-'} task=${l.task} (${leaseStatus(l)})`);
        }
        console.log(`=== 河套集群 (hetao · ${snap.hetaoWorkspace || 'p18-eacv'} · handi* ${snap.hetaoJobs?.length || 0} live · ${snap.clusters?.hetao?.leases?.length || 0} leases) ===`);
        if (snap.hetaoError) console.log(`  [WARN] ${snap.hetaoError}`);
        for (const p of snap.hetaoPools || []) {
          if (p.kind === 'standard') {
            console.log(`  [QUOTA ${snap.hetaoWorkspace || 'p18-eacv'}] ${p.gpuAllocated}/${p.gpuTotal} standard (H100=${p.h100Used || 0} + 5090=${p.g5090Used || 0}) | ${p.gpuFree} free (${p.freeWorkers8 || 0}x8G) | handi=${handiQueueText(p.handiJobs, p.handiGpus, p.handiQueueingJobs, p.handiQueueingGpus)}${p.spotUsed ? ` | spot=${p.spotUsed}G` : ''}`);
          } else {
            console.log(`  [POOL ${p.name}] ${p.gpuAllocated}G running (${p.runningJobs || 0} jobs) | handi=${handiQueueText(p.handiJobs, p.handiGpus, p.handiQueueingJobs, p.handiQueueingGpus)}`);
          }
        }
        for (const j of snap.hetaoJobs || []) {
          console.log(`  [LIVE ${j.jobId}] ${j.model} ${j.status} ${j.gpuCount}x${j.model} — ${j.name}`);
        }
        for (const l of snap.clusters?.hetao?.leases || []) {
          console.log(`  [LEASE ${l.id}] job=${l.jobId || '-'} GPU:${l.gpus.join(',')} ${l.model || ''} session=${l.session || '-'} task=${l.task} (${leaseStatus(l)})`);
        }
        console.log(`=== 华为集群 (huawei · handi* ${snap.huaweiJobs?.length || 0} live · ${snap.clusters?.huawei?.leases?.length || 0} leases) ===`);
        if (snap.huaweiError) console.log(`  [WARN] ${snap.huaweiError}`);
        for (const p of snap.huaweiPools || []) {
          console.log(`  [POOL ${p.name || p.domainId}] ${p.gpuAllocated}/${p.gpuTotal} (${p.gpuFree} free, ${p.freeWorkers8 || 0}x8卡) | cluster_queue=${p.queueingGpus || 0}G | handi=${handiQueueText(p.handiJobs, p.handiGpus, p.handiQueueingJobs, p.handiQueueingGpus)}${p.admissionFrozen ? ' | FROZEN' : ''}`);
        }
        for (const j of snap.huaweiJobs || []) {
          console.log(`  [LIVE ${j.jobId}] ${j.model} ${j.status} ${j.gpuCount}x${j.model} — ${j.name || j.displayName}`);
        }
        for (const l of snap.clusters?.huawei?.leases || []) {
          console.log(`  [LEASE ${l.id}] job=${l.jobId || '-'} GPU:${l.gpus.join(',')} ${l.model || ''} session=${l.session || '-'} task=${l.task} (${leaseStatus(l)})`);
        }
        console.log(`=== 共绩集群 (gongji · handi* ${snap.gongjiJobs?.length || 0} live · ${snap.clusters?.gongji?.leases?.length || 0} leases) ===`);
        for (const j of snap.gongjiJobs || []) {
          console.log(`  [LIVE ${j.taskId}] ${j.status}/${j.jobStatus} ${j.subType} ${j.gpuCount}x${j.model} ¥${j.costYuan} — ${j.name}`);
        }
        for (const l of snap.clusters?.gongji?.leases || []) {
          console.log(`  [LEASE ${l.id}] job=${l.jobId || '-'} GPU:${l.gpus.join(',')} ${l.model || ''} session=${l.session || '-'} task=${l.task} (${leaseStatus(l)})`);
        }
        console.log(`=== 火山集群 (volc · handi* ${snap.volcJobs?.length || 0} live · ${snap.clusters?.volc?.leases?.length || 0} leases) ===`);
        for (const q of snap.volcQueues || []) {
          console.log(`  [QUEUE ${q.name}] ${q.gpuAllocated}/${q.gpuTotal} alloc | ${q.gpuFree} free (${q.freeWorkers8}x8G) | handi=${handiQueueText(q.handiJobs, q.handiGpus, q.handiQueueingJobs, q.handiQueueingGpus)} | cluster_running=${q.totalRunningJobs || 0} (${q.id})`);
        }
        for (const j of snap.volcJobs || []) {
          console.log(`  [LIVE ${j.jobId}] ${j.queueName} ${j.status} ${j.gpuCount}x${j.model} — ${j.name}`);
        }
        for (const l of snap.clusters?.volc?.leases || []) {
          console.log(`  [LEASE ${l.id}] job=${l.jobId || '-'} GPU:${l.gpus.join(',')} ${l.model || ''} session=${l.session || '-'} task=${l.task} (${leaseStatus(l)})`);
        }
        const s = snap.summary || {};
        console.log(`=== 实时汇总：实际占用 ${s.totalRunningGpus || 0} 卡 · 排队 ${s.totalQueuedGpus || 0} 卡 ===`);
        console.log(`=== 租约汇总：运行占用 ${s.registeredGpus || 0} 卡 · 排队 ${s.queuedRegisteredGpus || 0} 卡（运行 ${s.runningLeases || 0} 条 · 排队 ${s.queuedLeases || 0} 条）===`);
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
          status: String(take(args, '--status') || 'running').trim().toLowerCase() || 'running',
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
      const fullOutput = has(args, '--full');
      const clipStr = (s, max = 200) => {
        const clean = String(s || '').trim();
        return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
      };
      const compactSessionObj = (s) => (s && typeof s === 'object' ? {
        key: s.key || '',
        name: s.name || '',
        kind: s.kind || '',
        status: s.status || '',
        ...(s.model ? { model: s.model } : {}),
        ...(s.effort ? { effort: s.effort } : {}),
        ...(s.cwd ? { cwd: s.cwd } : {}),
      } : s);
      const compactTaskObj = (t) => (t && typeof t === 'object' ? {
        id: t.id,
        title: clipStr(t.title, 120),
        status: t.status,
        ...(t.assigneeName ? { assigneeName: t.assigneeName } : {}),
        ...(t.dependsOn?.length ? { dependsOn: t.dependsOn } : {}),
        ...(t.summary ? { summary: clipStr(t.summary, 240) } : {}),
      } : t);
      const compactCouncilObj = (c) => (c && typeof c === 'object' ? {
        id: c.id,
        phase: c.phase,
        status: c.status,
        round: c.round,
        maxRounds: c.maxRounds,
        waitingOn: c.waitingOn,
        ...(c.reviewerName ? { reviewerName: c.reviewerName } : {}),
        ...(c.reviewerModel ? { reviewerModel: c.reviewerModel } : {}),
        topic: clipStr(c.topic, 120),
        ...(c.decisionNote ? { decisionNote: clipStr(c.decisionNote, 240) } : {}),
      } : c);
      // Strip giant snapshotProject() JSON (80-400 KB) from mutating CLI acks to avoid polluting agent context.
      const printAck = (res) => {
        if (fullOutput || !res || typeof res !== 'object') {
          return console.log(JSON.stringify(res, null, 2));
        }
        const out = {};
        for (const [k, v] of Object.entries(res)) {
          if (k === 'team') continue;
          if (k === 'session') out[k] = compactSessionObj(v);
          else if (k === 'task') out[k] = compactTaskObj(v);
          else if (k === 'council') out[k] = compactCouncilObj(v);
          else if (k === 'reviewer' && v && typeof v === 'object') out[k] = compactSessionObj(v);
          else out[k] = v;
        }
        // If response itself was a raw snapshot (e.g. setSupervisor/config/takeover), emit compact summary fields.
        if (res.projectId && Array.isArray(res.members) && Array.isArray(res.tasks)) {
          return console.log(JSON.stringify({
            ok: res.ok !== false,
            projectId: res.projectId,
            projectName: res.projectName,
            supervisorName: res.supervisorName || '',
            autoDispatch: res.autoDispatch,
            autoCouncilMode: res.autoCouncilMode,
            reviewerModel: res.reviewerModel,
            councilMaxRounds: res.councilMaxRounds,
            ...(res.protocolInjected !== undefined ? { protocolInjected: res.protocolInjected } : {}),
          }));
        }
        if (out.ok === undefined) out.ok = true;
        return console.log(JSON.stringify(out));
      };
      const parsePositiveInt = (raw, flag) => {
        if (raw === undefined) return undefined;
        const n = Number(raw);
        if (!Number.isInteger(n) || n < 1) throw new Error(`invalid positive integer for ${flag}: ${raw}`);
        return n;
      };
      const resolveTeamProjectId = async () => {
        const snap = await call('team.status', { project, cwd });
        const pid = snap?.projectId || project;
        if (!pid) throw new Error('unable to resolve project id (pass --project <id>)');
        return pid;
      };
      if (sub === 'status') {
        const all = has(args, '--all');
        const allTasks = has(args, '--all-tasks') || fullOutput;
        const snap = await call('team.status', { project, cwd, all });
        if (json || all) return console.log(JSON.stringify(snap, null, 2));
        const cMode = String(snap.autoCouncilMode || 'commit_pr').toUpperCase();
        console.log(`=== TEAM: ${snap.projectName || snap.projectId} (${snap.autoDispatch ? 'AUTO' : 'PAUSED'} · Council-Auto: ${cMode}) ===`);
        console.log(`Supervisor: ${snap.supervisorName ? `👑 ${snap.supervisorName}` : '(未指定)'} · Reviewer: ${snap.reviewerModel || 'codex:gpt-6.3-astra'} (max ${snap.councilMaxRounds || 5}R)`);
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
          const shownRetired = allTasks ? snap.retiredMembers : snap.retiredMembers.slice(-8);
          const omittedRetired = snap.retiredMembers.length - shownRetired.length;
          console.log(`Retired Temporary Workers (${snap.retiredMembers.length}, resumable via assign/revive):`);
          if (omittedRetired > 0) console.log(`  … (${omittedRetired} older retired workers omitted; pass --all-tasks to view all)`);
          for (const r of shownRetired) {
            console.log(`  - ${r.name.padEnd(18)} ${String(r.agent || '-').padEnd(6)} ${r.resumable ? 'RESUMABLE ' : 'FRESH     '} (${r.role || 'Worker'})${r.retireReason ? ` — ${r.retireReason}` : ''}`);
          }
        }
        const openTasks = snap.tasks.filter((t) => t.status !== 'done' && t.status !== 'cancelled');
        const closedTasks = snap.tasks.filter((t) => t.status === 'done' || t.status === 'cancelled');
        const shownClosed = allTasks ? closedTasks : closedTasks.slice(-5);
        const omittedClosed = closedTasks.length - shownClosed.length;
        console.log(`Tasks (${openTasks.length} open / ${closedTasks.length} done):`);
        if (omittedClosed > 0) console.log(`  … (${omittedClosed} older done/cancelled tasks omitted; pass --all-tasks to view all)`);
        for (const t of [...openTasks, ...shownClosed]) {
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
        return printAck(await call('team.supervisor', { project, cwd, sessionRef, spawn, name: sessionRef, agent, prompt, injectProtocol }));
      }
      if (sub === 'spawn') {
        const spawnCwd = take(args, '--cwd');
        const agent = take(args, '--agent') || 'agy';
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
        const spawnCwdAbs = spawnCwd ? path.resolve(cwd, spawnCwd) : cwd;
        return printAck(await call('team.spawn', { project, cwd: spawnCwdAbs, name, agent, role, taskId, taskTitle, prompt: finalPrompt, model, effort, useWorktree, injectContext, force }));
      }
      if (sub === 'assign') {
        const taskId = take(args, '--task') || '';
        const title = take(args, '--title') || '';
        const force = has(args, '--force');
        const actor = take(args, '--from') || '';
        const dispatchId = take(args, '--dispatch-id') || '';
        const workerRef = args.shift();
        const instruction = args.join(' ');
        if (!workerRef) throw new Error('usage: fmuxctl team assign <worker> [--task T-01] [--title T] [--dispatch-id ID] <instruction…>');
        return printAck(await call('team.assign', { project, cwd, workerRef, taskId, title, instruction, force, actor, dispatchId }));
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
        return printAck(await call('team.report', { project, cwd, workerRef, taskId, status, summary, artifacts, evidence }));
      }
      if (sub === 'ask') {
        const fromRef = take(args, '--from') || envSession;
        const taskId = take(args, '--task') || '';
        const force = has(args, '--force');
        const toRef = args.shift() || '';
        const question = args.join(' ');
        if (!toRef || !question) throw new Error('usage: fmuxctl team ask <peer-worker> [--task T-01] <question…>');
        return printAck(await call('team.ask', { project, cwd, fromRef, toRef, taskId, question, force }));
      }
      if (sub === 'council') {
        const op = args.shift() || 'ls';
        if (op === 'ls' || op === 'status') {
          const snap = await call('team.status', { project, cwd, view: 'council_ls' });
          if (json) return console.log(JSON.stringify(snap.councils || [], null, 2));
          for (const c of snap.councils || []) {
            console.log(`${c.id} [${String(c.status).toUpperCase().padEnd(9)}] R${c.round}/${c.maxRounds} (${c.reviewerModel}) ${c.topic}`);
          }
          return undefined;
        }
        if (op === 'show') {
          const cid = args.shift() || '';
          if (!cid) throw new Error('usage: fmuxctl team council show <councilId>');
          const snap = await call('team.status', { project, cwd, view: 'council_show', councilId: cid });
          const council = (snap.councils || []).find((c) => c.id === cid) || null;
          if (!council) throw new Error(`找不到商议议题: ${cid}`);
          if (json) return console.log(JSON.stringify(council, null, 2));
          console.log(`${council.id} [${String(council.status).toUpperCase()}] R${council.round}/${council.maxRounds} (${council.reviewerModel}) ${council.topic}`);
          for (const t of council.turns || []) {
            console.log(`\n[R${t.round} ${t.role}${t.verdict ? `:${t.verdict}` : ''} ${t.actor || ''}]\n${t.content || ''}`);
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
          return printAck(await call('team.council.open', {
            project, cwd, sessionRef: envSession, topic, brief, taskIds, gateProject, hardGate, phase, model, actor,
            maxRounds: maxRounds ?? null,
          }));
        }
        if (op === 'verdict') {
          const verdict = take(args, '--verdict') || '';
          const fromFlag = take(args, '--from') || '';
          const actor = fromFlag || envSession || 'Reviewer';
          const councilId = args.shift() || '';
          const summary = args.join(' ');
          return printAck(await call('team.council.verdict', { project, cwd, sessionRef: envSession, fromRef: fromFlag || envSession, councilId, verdict, summary, actor }));
        }
        if (op === 'respond' || op === 'escalate') {
          const actor = take(args, '--from') || envSession || 'Supervisor';
          const councilId = args.shift() || '';
          const response = args.join(' ');
          return printAck(await call('team.council.respond', { project, cwd, sessionRef: envSession, councilId, response, escalate: op === 'escalate', actor }));
        }
        if (op === 'approve' || op === 'reject') {
          const councilId = args.shift() || '';
          const note = args.join(' ');
          return printAck(await call('team.council.decide', { project, cwd, sessionRef: envSession, councilId, decision: op, note }));
        }
        throw new Error('usage: fmuxctl team council ls|show|open|verdict|respond|escalate|approve|reject');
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
          return printAck(await call('team.ledger.add', { project, cwd, sessionRef: envSession, kind, text, source, actor }));
        }
        if (op === 'rm' || op === 'delete') {
          const entryId = args.shift() || '';
          return printAck(await call('team.ledger.rm', { project, cwd, sessionRef: envSession, entryId }));
        }
        throw new Error('usage: fmuxctl team ledger ls|add|rm');
      }
      if (sub === 'config') {
        const reviewerModel = take(args, '--reviewer-model');
        const codexReviewerModel = take(args, '--codex-reviewer-model');
        const codexReviewerRaw = take(args, '--codex-reviewer');
        let codexReviewerEnabled;
        if (codexReviewerRaw !== undefined) {
          const low = String(codexReviewerRaw).trim().toLowerCase();
          if (['on', 'true', '1', 'yes'].includes(low)) codexReviewerEnabled = true;
          else if (['off', 'false', '0', 'no'].includes(low)) codexReviewerEnabled = false;
          else throw new Error(`invalid --codex-reviewer value: ${codexReviewerRaw} (use on|off)`);
        }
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
        return printAck(await call('team.config', {
          project, cwd, sessionRef: envSession,
          ...(reviewerModel ? { reviewerModel } : {}),
          ...(codexReviewerModel ? { codexReviewerModel } : {}),
          ...(codexReviewerEnabled !== undefined ? { codexReviewerEnabled } : {}),
          ...(councilMaxRounds !== undefined ? { councilMaxRounds } : {}),
          ...(maxAutoRounds !== undefined ? { maxAutoRounds } : {}),
          ...(autoCouncilMode !== undefined ? { autoCouncilMode } : {}),
        }));
      }
      if (sub === 'wait') {
        const secRaw = take(args, '--timeout');
        const sinceRaw = take(args, '--since');
        const once = has(args, '--once');
        const timeoutSec = secRaw !== undefined ? Number(secRaw) : 1800;
        let since = sinceRaw !== undefined ? Math.floor(Number(sinceRaw)) : 0;
        if (!Number.isFinite(timeoutSec) || timeoutSec <= 0) throw new Error(`invalid --timeout seconds: ${secRaw}`);
        if (!Number.isFinite(since) || since < 0) throw new Error(`invalid --since seq: ${sinceRaw}`);
        const timeoutMs = Math.min(3600000, Math.round(timeoutSec * 1000));
        let reconnectFailures = 0;
        while (true) {
          try {
            const res = await callControl(socket, 'team.wait', { ...callerMeta, project, cwd, sessionRef: envSession, timeoutMs, since }, timeoutMs + 5000);
            reconnectFailures = 0;
            const hasEvents = Array.isArray(res?.events) && res.events.length > 0;
            if (hasEvents || once || (!res?.closed && !res?.timeout)) {
              return console.log(JSON.stringify(res, null, 2));
            }
            if (res?.closed) {
              since = 0;
              await new Promise((r) => setTimeout(r, 2000));
            } else {
              const nextSeq = Number(res?.lastSeq ?? res?.seq);
              if (Number.isFinite(nextSeq) && nextSeq > since) {
                since = nextSeq;
              }
            }
          } catch (err) {
            if (once || ++reconnectFailures > 12) throw err;
            await new Promise((r) => setTimeout(r, Math.min(5000, 1000 * reconnectFailures)));
          }
        }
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
          const dispatchId = take(args, '--dispatch-id') || '';
          const dependsOn = [...new Set(depsRaw)];
          const title = args.join(' ');
          return printAck(await call('team.board.add', { project, cwd, title, description, assignee, dependsOn, deliverable, deliverTo, status, dispatchId }));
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
          return printAck(await call('team.board.update', { project, cwd, taskId, status, summary, assignee, dependsOn, deliverable, deliverTo, artifacts, evidence, title, resetRounds }));
        }
        if (op === 'rm' || op === 'delete') {
          const taskId = args.shift();
          if (!taskId) throw new Error('usage: fmuxctl team board rm <T-01>');
          return printAck(await call('team.board.delete', { project, cwd, taskId }));
        }
        throw new Error('usage: fmuxctl team board ls|add|update|done|block|rm');
      }
      if (sub === 'ask-user') {
        const taskId = take(args, '--task') || '';
        const from = take(args, '--from') || envSession || '';
        const hardBlock = has(args, '--hard-block');
        const question = args.join(' ');
        if (!question) throw new Error('usage: fmuxctl team ask-user [--hard-block] <question…>');
        return printAck(await call('team.ask_user', { project, cwd, from, taskId, question, hardBlock }));
      }
      if (sub === 'autorun') {
        const op = (args.shift() || 'status').toLowerCase();
        if (op === 'status') {
          const r = await call('team.autorun', { project, cwd, sessionRef: envSession, action: 'status' });
          if (json) return console.log(JSON.stringify(r, null, 2));
          const ar = r.autorun || {};
          console.log(`⚡ AUTORUN [${String(ar.state || 'off').toUpperCase()}] mode=${ar.mode || 'engineering'} waves=${ar.waveCount || 0}/${ar.maxWaves || 6} nudges=${ar.nudgeCount || 0}/${ar.maxConsecutiveNudges || 3}`);
          if (ar.goal) console.log(`Goal: ${ar.goal}`);
          if (ar.metricName) console.log(`Metric: ${ar.metricName} (${ar.metricDirection || 'min'}) best=${ar.bestVerifiedValue ?? '—'} target=${ar.targetValue ?? '—'} noGain=${ar.noGainStreak || 0}/${ar.plateauPatience || 2}`);
          if (ar.deadlineAt) console.log(`Deadline: ${new Date(ar.deadlineAt).toISOString()}`);
          if (ar.stopReason) console.log(`StopReason: ${ar.stopReason}`);
          if (ar.digestPath) console.log(`Digest: ${ar.digestPath}`);
          return undefined;
        }
        if (op === 'start') {
          const goalFlag = take(args, '--goal') || '';
          const hoursRaw = take(args, '--hours');
          const maxWavesRaw = take(args, '--max-waves');
          const metricName = take(args, '--metric-name') || '';
          const direction = take(args, '--direction') || 'higher';
          const targetRaw = take(args, '--target');
          const minDeltaRaw = take(args, '--min-delta');
          const plateauPatienceRaw = take(args, '--plateau-patience');
          const softCouncilPolicy = take(args, '--soft-council-policy') || 'supervisor_provisional';
          const goal = goalFlag || args.join(' ').trim();
          return printAck(await call('team.autorun', {
            project, cwd, sessionRef: envSession, action: 'start',
            goal,
            ...(hoursRaw !== undefined ? { hours: Number(hoursRaw) } : {}),
            ...(maxWavesRaw !== undefined ? { maxWaves: Number(maxWavesRaw) } : {}),
            ...(metricName ? { metricName, direction } : {}),
            ...(targetRaw !== undefined ? { targetValue: Number(targetRaw) } : {}),
            ...(minDeltaRaw !== undefined ? { minDelta: Number(minDeltaRaw) } : {}),
            ...(plateauPatienceRaw !== undefined ? { plateauPatience: Number(plateauPatienceRaw) } : {}),
            softCouncilPolicy,
          }));
        }
        if (op === 'pause') {
          const reason = take(args, '--reason') || args.join(' ').trim() || 'manual_pause';
          return printAck(await call('team.autorun', { project, cwd, sessionRef: envSession, action: 'pause', reason }));
        }
        if (op === 'resume' || op === 'update') {
          const goalFlag = take(args, '--goal');
          const hoursRaw = take(args, '--hours');
          const maxWavesRaw = take(args, '--max-waves');
          const metricName = take(args, '--metric-name');
          const direction = take(args, '--direction');
          const targetRaw = take(args, '--target');
          const minDeltaRaw = take(args, '--min-delta');
          const plateauPatienceRaw = take(args, '--plateau-patience');
          const restGoal = args.join(' ').trim();
          const goal = goalFlag !== undefined ? goalFlag : (restGoal || undefined);
          return printAck(await call('team.autorun', {
            project, cwd, sessionRef: envSession, action: op,
            ...(goal !== undefined ? { goal } : {}),
            ...(hoursRaw !== undefined ? { hours: Number(hoursRaw) } : {}),
            ...(maxWavesRaw !== undefined ? { maxWaves: Number(maxWavesRaw) } : {}),
            ...(metricName !== undefined ? { metricName } : {}),
            ...(direction !== undefined ? { direction } : {}),
            ...(targetRaw !== undefined ? { targetValue: Number(targetRaw) } : {}),
            ...(minDeltaRaw !== undefined ? { minDelta: Number(minDeltaRaw) } : {}),
            ...(plateauPatienceRaw !== undefined ? { plateauPatience: Number(plateauPatienceRaw) } : {}),
          }));
        }
        if (op === 'stop') {
          const reason = take(args, '--reason') || args.join(' ').trim() || 'manual_stop';
          return printAck(await call('team.autorun', { project, cwd, sessionRef: envSession, action: 'stop', reason }));
        }
        if (op === 'wave') {
          const waveId = take(args, '--wave-id') || '';
          const evidence = take(args, '--evidence') || '';
          const metricValueRaw = take(args, '--metric-value');
          const metricName = take(args, '--metric-name') || '';
          const summaryFlag = take(args, '--summary');
          const summary = summaryFlag ?? args.join(' ').trim();
          return printAck(await call('team.autorun', {
            project, cwd, sessionRef: envSession, action: 'wave',
            waveId, evidence, summary,
            ...(metricName ? { metricName } : {}),
            ...(metricValueRaw !== undefined ? { metricValue: Number(metricValueRaw) } : {}),
          }));
        }
        if (op === 'finish') {
          const outcome = take(args, '--outcome') || 'converged';
          const evidence = take(args, '--evidence') || '';
          const metricValueRaw = take(args, '--metric-value');
          const summaryFlag = take(args, '--summary');
          const summary = summaryFlag ?? args.join(' ').trim();
          return printAck(await call('team.autorun', {
            project, cwd, sessionRef: envSession, action: 'finish',
            outcome, evidence, summary,
            ...(metricValueRaw !== undefined ? { metricValue: Number(metricValueRaw) } : {}),
          }));
        }
        throw new Error('usage: fmuxctl team autorun status|start|pause|resume|stop|wave|finish [flags]');
      }
      if (sub === 'pause' || sub === 'resume') {
        return printAck(await call('team.config', { project, cwd, sessionRef: envSession, autoDispatch: sub === 'resume' }));
      }
      if (sub === 'takeover') {
        const release = has(args, '--release');
        const workerRef = args[0];
        if (!workerRef) throw new Error('usage: fmuxctl team takeover <worker> [--release]');
        return printAck(await call('team.takeover', { project, cwd, workerRef, active: !release }));
      }
      if (sub === 'retire') {
        const reason = take(args, '--reason') || '';
        const force = has(args, '--force');
        const workerRef = args.shift();
        if (!workerRef) throw new Error('usage: fmuxctl team retire <worker> [--reason TEXT] [--force]');
        return printAck(await call('team.retire', { project, cwd, workerRef, reason: reason || args.join(' '), force }));
      }
      if (sub === 'revive') {
        const prompt = take(args, '--prompt') || '';
        const force = has(args, '--force');
        const workerRef = args.shift();
        if (!workerRef) throw new Error('usage: fmuxctl team revive <worker> [--force] [--prompt TEXT]');
        return printAck(await call('team.revive', { project, cwd, workerRef, prompt: prompt || args.join(' '), force }));
      }
      if (sub === 'role') {
        const workerRef = args.shift();
        const role = args.join(' ');
        if (!workerRef) throw new Error('usage: fmuxctl team role <worker> <role…>');
        return printAck(await call('team.role', { project, cwd, workerRef, role }));
      }
      if (sub === 'broadcast') {
        const target = take(args, '--to') || take(args, '--target') || '';
        const kind = take(args, '--kind') || 'note';
        const from = take(args, '--from') || envSession || 'supervisor';
        const push = has(args, '--push');
        const text = args.join(' ').trim();
        if (!text) throw new Error('usage: fmuxctl team broadcast "<text>" [--to <worker>] [--push] [--project <id>]');
        const pid = await resolveTeamProjectId();
        return printAck(await callWeb('POST', `/api/projects/${encodeURIComponent(pid)}/team/broadcast`, {
          from,
          text,
          target,
          kind,
          push,
        }));
      }
      if (sub === 'evidence') {
        const query = take(args, '--query') || '';
        const id = take(args, '--id') || '';
        const verifyId = take(args, '--verify') || '';
        const verdict = take(args, '--verdict') || '';
        const note = take(args, '--note') || '';
        const citeRaw = take(args, '--cite') || '';
        const taskId = take(args, '--task') || '';
        const actor = take(args, '--actor') || '';
        const limit = take(args, '--limit') || '';
        if (verifyId) {
          if (!verdict) {
            throw new Error('usage: fmuxctl team evidence --verify <eid> --verdict verified|rejected [--note TEXT]');
          }
          if (verdict !== 'verified' && verdict !== 'rejected') {
            throw new Error(`invalid --verdict: ${verdict} (expected verified or rejected)`);
          }
          const pid = await resolveTeamProjectId();
          return printAck(await callWeb('POST', `/api/projects/${encodeURIComponent(pid)}/team/evidence/${encodeURIComponent(verifyId)}/verify`, {
            verdict,
            note,
            verifiedBy: actor || envSession || 'supervisor',
          }));
        }
        const pid = await resolveTeamProjectId();
        if (citeRaw) {
          const ids = citeRaw.split(',').map((s) => s.trim()).filter(Boolean);
          return printAck(await callWeb('POST', `/api/projects/${encodeURIComponent(pid)}/team/evidence`, {
            action: 'cite',
            actor: actor || envSession || 'supervisor',
            taskId,
            ids,
          }));
        }
        const sp = new URLSearchParams();
        if (query) sp.set('query', query);
        if (id) sp.set('id', id);
        if (taskId) sp.set('taskId', taskId);
        if (limit) sp.set('limit', limit);
        if (actor || envSession) sp.set('actor', actor || envSession);
        const qs = sp.toString();
        return printAck(await callWeb('GET', `/api/projects/${encodeURIComponent(pid)}/team/evidence${qs ? `?${qs}` : ''}`));
      }
      if (sub === 'modelswitch') {
        const op = String(args.shift() || 'status').toLowerCase();
        if (!['on', 'off', 'status', 'check', 'eval'].includes(op)) {
          throw new Error('usage: fmuxctl team modelswitch [on|off|status|check|eval] [--mode one_way|bidirectional] [--judge-every <N>] [--project <id>]');
        }
        const modeRaw = take(args, '--mode');
        const judgeEveryRaw = take(args, '--judge-every');
        const body = {};
        if (op === 'on') body.enabled = true;
        else if (op === 'off') body.enabled = false;
        else if (op === 'check') body.action = 'check';
        else if (op === 'eval') body.action = 'evaluate';
        if (modeRaw !== undefined) body.mode = modeRaw;
        if (judgeEveryRaw !== undefined) {
          const n = Number(judgeEveryRaw);
          if (!Number.isInteger(n) || n < 1) throw new Error(`invalid --judge-every: ${judgeEveryRaw}`);
          body.judgeEvery = n;
        }
        const pid = await resolveTeamProjectId();
        return printAck(await callWeb('POST', `/api/projects/${encodeURIComponent(pid)}/team/modelswitch`, body));
      }
      throw new Error('usage: fmuxctl team status|init|spawn|retire|revive|assign|report|ask|council|ledger|broadcast|evidence|modelswitch|config|inspect|wait|board|ask-user|autorun|pause|resume|takeover|role');
    }
    case 'autorun': {
      const envSession = process.env.FMUX_SESSION || process.env.TMUX_PANE || '';
      const sessionRef = take(args, '--session') || take(args, '-s') || envSession;
      const scope = take(args, '--scope') || 'auto';
      const op = (args.shift() || 'status').toLowerCase();
      if (op === 'status') {
        const r = await call('session.autorun', { sessionRef, action: 'status', scope });
        if (json) return console.log(JSON.stringify(r, null, 2));
        const ar = r.autorun || {};
        console.log(`⚡ AUTORUN [${String(ar.state || 'off').toUpperCase()}] (${r.scope || 'session'}:${r.sessionName || r.projectId || ''}) mode=${ar.mode || 'engineering'} waves=${ar.waveCount || 0}/${ar.maxWaves || 6} nudges=${ar.nudgeCount || 0}/${ar.maxConsecutiveNudges || 3}`);
        if (ar.goal) console.log(`Goal: ${ar.goal}`);
        if (ar.metricName) console.log(`Metric: ${ar.metricName} (${ar.metricDirection || 'min'}) best=${ar.bestVerifiedValue ?? '—'} target=${ar.targetValue ?? '—'} noGain=${ar.noGainStreak || 0}/${ar.plateauPatience || 2}`);
        if (ar.deadlineAt) console.log(`Deadline: ${new Date(ar.deadlineAt).toISOString()}`);
        if (ar.stopReason) console.log(`StopReason: ${ar.stopReason}`);
        if (ar.digestPath) console.log(`Digest: ${ar.digestPath}`);
        return undefined;
      }
      if (op === 'start') {
        const goalFlag = take(args, '--goal') || '';
        const hoursRaw = take(args, '--hours');
        const maxWavesRaw = take(args, '--max-waves');
        const metricName = take(args, '--metric-name') || '';
        const direction = take(args, '--direction') || 'min';
        const targetRaw = take(args, '--target');
        const minDeltaRaw = take(args, '--min-delta');
        const plateauPatienceRaw = take(args, '--plateau-patience');
        const goal = goalFlag || args.join(' ').trim();
        return printAck(await call('session.autorun', {
          sessionRef, scope, action: 'start', goal,
          ...(hoursRaw !== undefined ? { hours: Number(hoursRaw) } : {}),
          ...(maxWavesRaw !== undefined ? { maxWaves: Number(maxWavesRaw) } : {}),
          ...(metricName ? { metricName, direction } : {}),
          ...(targetRaw !== undefined ? { targetValue: Number(targetRaw) } : {}),
          ...(minDeltaRaw !== undefined ? { minDelta: Number(minDeltaRaw) } : {}),
          ...(plateauPatienceRaw !== undefined ? { plateauPatience: Number(plateauPatienceRaw) } : {}),
        }));
      }
      if (op === 'pause' || op === 'stop') {
        const reason = take(args, '--reason') || args.join(' ').trim() || `manual_${op}`;
        return printAck(await call('session.autorun', { sessionRef, scope, action: op, reason }));
      }
      if (op === 'resume' || op === 'update') {
        const goalFlag = take(args, '--goal');
        const hoursRaw = take(args, '--hours');
        const maxWavesRaw = take(args, '--max-waves');
        const metricName = take(args, '--metric-name');
        const direction = take(args, '--direction');
        const targetRaw = take(args, '--target');
        const minDeltaRaw = take(args, '--min-delta');
        const plateauPatienceRaw = take(args, '--plateau-patience');
        const restGoal = args.join(' ').trim();
        const goal = goalFlag !== undefined ? goalFlag : (restGoal || undefined);
        return printAck(await call('session.autorun', {
          sessionRef, scope, action: op,
          ...(goal !== undefined ? { goal } : {}),
          ...(hoursRaw !== undefined ? { hours: Number(hoursRaw) } : {}),
          ...(maxWavesRaw !== undefined ? { maxWaves: Number(maxWavesRaw) } : {}),
          ...(metricName !== undefined ? { metricName } : {}),
          ...(direction !== undefined ? { direction } : {}),
          ...(targetRaw !== undefined ? { targetValue: Number(targetRaw) } : {}),
          ...(minDeltaRaw !== undefined ? { minDelta: Number(minDeltaRaw) } : {}),
          ...(plateauPatienceRaw !== undefined ? { plateauPatience: Number(plateauPatienceRaw) } : {}),
        }));
      }
      if (op === 'wave') {
        const waveId = take(args, '--wave-id') || '';
        const evidence = take(args, '--evidence') || '';
        const metricValueRaw = take(args, '--metric-value');
        const summaryFlag = take(args, '--summary');
        const summary = summaryFlag ?? args.join(' ').trim();
        return printAck(await call('session.autorun', {
          sessionRef, scope, action: 'wave', waveId, evidence, summary,
          ...(metricValueRaw !== undefined ? { metricValue: Number(metricValueRaw) } : {}),
        }));
      }
      if (op === 'finish') {
        const outcome = take(args, '--outcome') || 'converged';
        const evidence = take(args, '--evidence') || '';
        const metricValueRaw = take(args, '--metric-value');
        const summaryFlag = take(args, '--summary');
        const summary = summaryFlag ?? args.join(' ').trim();
        return printAck(await call('session.autorun', {
          sessionRef, scope, action: 'finish', outcome, evidence, summary,
          ...(metricValueRaw !== undefined ? { metricValue: Number(metricValueRaw) } : {}),
        }));
      }
      throw new Error('usage: fmuxctl autorun [--session S] status|start|pause|resume|stop|wave|finish [flags]');
    }
    case 'kr': {
      const sub = args.shift() || 'ls';
      const asJson = has(args, '--json');
      if (sub === 'ls' || sub === 'list') {
        const project = take(args, '--project');
        const session = take(args, '--session');
        const scope = take(args, '--scope');
        const kind = take(args, '--kind');
        const q = take(args, '--q') ?? (args.length ? args.join(' ').trim() : undefined);
        const res = await call('kr.list', {
          ...(project !== undefined ? { project } : {}),
          ...(session !== undefined ? { session } : {}),
          ...(scope !== undefined ? { scope } : {}),
          ...(kind !== undefined ? { kind } : {}),
          ...(q ? { q } : {}),
        });
        if (asJson) return console.log(JSON.stringify(res, null, 2));
        const rows = res?.items || [];
        if (!rows.length) return console.log('(no key results)');
        for (const r of rows) {
          const pin = r.pinned ? '📌 ' : '';
          console.log(`${r.id}  [${r.scope}/${r.kind}] ${pin}${r.title} -> ${r.target}`);
        }
        return undefined;
      }
      if (sub === 'add') {
        const target = take(args, '--target') ?? take(args, '--url') ?? take(args, '--path') ?? args.shift() ?? '';
        const title = take(args, '--title');
        const scope = take(args, '--scope');
        const kind = take(args, '--kind');
        const note = take(args, '--note');
        const project = take(args, '--project');
        const session = take(args, '--session');
        const unpin = has(args, '--unpin');
        const pin = has(args, '--pin');
        const res = await call('kr.add', {
          target,
          ...(title !== undefined ? { title } : {}),
          ...(scope !== undefined ? { scope } : {}),
          ...(kind !== undefined ? { kind } : {}),
          ...(note !== undefined ? { note } : {}),
          ...(project !== undefined ? { project } : {}),
          ...(session !== undefined ? { session } : {}),
          ...(pin ? { pinned: true } : unpin ? { pinned: false } : {}),
        });
        if (asJson) return console.log(JSON.stringify(res, null, 2));
        console.log(`${res.created ? 'Added' : 'Updated'} ${res.item.id}: ${res.item.title} -> ${res.item.target}`);
        return undefined;
      }
      if (sub === 'pin' || sub === 'unpin') {
        const unpinFlag = has(args, '--unpin') || sub === 'unpin';
        const id = args.shift() || '';
        const res = await call('kr.update', { id, pinned: !unpinFlag });
        if (asJson) return console.log(JSON.stringify(res, null, 2));
        console.log(`${res.item.pinned ? 'Pinned' : 'Unpinned'} ${res.item.id}: ${res.item.title}`);
        return undefined;
      }
      if (sub === 'rm' || sub === 'remove' || sub === 'delete') {
        const id = args.shift() || '';
        const res = await call('kr.rm', { id });
        if (asJson) return console.log(JSON.stringify(res, null, 2));
        console.log(`Removed ${res.removed}`);
        return undefined;
      }
      throw new Error('usage: fmuxctl kr ls|add|pin|rm [flags]');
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
