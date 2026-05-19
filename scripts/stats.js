#!/usr/bin/env node
// Reads ~/.claude/mindgap.jsonl (and optionally mindgap.jsonl.prev) and
// reports per-turn timing. A turn is bounded by UserPromptSubmit → Stop
// on the same session_id.
//
// Tool time is split into two buckets:
//   - auto:       Claude-driven tools (Bash, Read, Edit, Grep, Write, …).
//   - user_input: tools that block on the user (AskUserQuestion, ExitPlanMode).
// "Claude wait" = turn duration − auto − user_input.

'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');

const CLAUDE_DIR = path.join(os.homedir(), '.claude');
const LOG_PATH = path.join(CLAUDE_DIR, 'mindgap.jsonl');
const ARCHIVE_PATH = path.join(CLAUDE_DIR, 'mindgap.jsonl.prev');

const USER_INPUT_TOOLS = new Set(['AskUserQuestion', 'ExitPlanMode']);

// Flavor: quips, distribution bars, and fun unit conversions for the human
// reading the report. Pure decoration — never affects numbers or --raw output.

const QUIPS = {
  philosophical: [
    'Claude 正在与赛博菩萨对线... 💭',
    'Pondering the existence of semicolons 🤔',
    '陷入了存在主义沉思',
    'Mentally rotating a 4D hypercube...',
    '正在脑内推演宇宙的尽头 🌌',
    'Communing with the rubber duck oracle 🦆',
    '神游太虚 ✨',
  ],
  toolHeavy: [
    '化身命令行武僧 🥋',
    'Bash-fu intensifies',
    '工具人之魂熊熊燃烧 🔥',
    'Tool belt at maximum capacity 🛠️',
    'Read 了一整个图书馆 📚',
    '十指如飞，键盘冒烟 ⌨️',
  ],
  lightning: [
    '光速思考者 ⚡',
    'Quick on the draw 🤠',
    '闪电侠都跟不上',
    '脑回路开了 5G ⚡',
    'Thoughts faster than fiber',
    '电光石火之间 ✨',
  ],
  marathon: [
    '马拉松级走神 🏃',
    '深度禅修中 🧘',
    'Going the distance...',
    'Claude 进入了贤者模式 ✨',
    '在心流中遨游 🌊',
    'Patience, young padawan 🪐',
  ],
  balanced: [
    '今日发呆指数：稳定 📊',
    'Claude 正在好好工作 ✨',
    '全自动赛博工友 🤖',
    'Just another day in the model mines ⛏️',
    '人机配合，天衣无缝 🤝',
    '岁月静好，赛博安宁 🍵',
  ],
};

function pickQuip(meta) {
  const { totalTurn, totalWait, totalAuto, meanTurn, maxTurn } = meta;
  let category;
  if (maxTurn > 300) category = 'marathon';
  else if (meanTurn > 0 && meanTurn < 10) category = 'lightning';
  else if (totalTurn > 0 && totalWait / totalTurn > 0.7) category = 'philosophical';
  else if (totalTurn > 0 && totalAuto / totalTurn > 0.5) category = 'toolHeavy';
  else category = 'balanced';
  const pool = QUIPS[category];
  return pool[Math.floor(Math.random() * pool.length)];
}

function renderBar(value, total, width = 26) {
  const ratio = total > 0 ? Math.min(1, value / total) : 0;
  const filled = Math.round(ratio * width);
  const empty = Math.max(0, width - filled);
  const pct = (ratio * 100).toFixed(1);
  return `${'█'.repeat(filled)}${'░'.repeat(empty)} ${pct.padStart(5)}%`;
}

function trim1(n) {
  return n >= 10 ? n.toFixed(0) : n.toFixed(1);
}

function funnyConversions(waitSeconds) {
  if (waitSeconds <= 0) return null;
  const slacks = waitSeconds / 60;     // 摸鱼一次 ≈ 60s
  const shorts = waitSeconds / 15;     // 短视频 ≈ 15s
  const coffee = waitSeconds / 240;    // 一杯咖啡 ≈ 4min
  const anime  = waitSeconds / 1440;   // 一集番剧 ≈ 24min
  const parts = [
    `🐟 摸鱼 ×${trim1(slacks)}`,
    `📱 短视频 ×${trim1(shorts)}`,
    `☕ 咖啡 ×${trim1(coffee)}`,
  ];
  if (anime >= 0.1) parts.push(`🍙 番剧 ×${trim1(anime)}`);
  return parts.join(' / ');
}

function parseArgs(argv) {
  const out = { all: false, raw: false, session: null, since: null, includeArchive: false, help: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--all') out.all = true;
    else if (a === '--raw') out.raw = true;
    else if (a === '--include-archive') out.includeArchive = true;
    else if (a === '--session') out.session = argv[++i];
    else if (a === '--since') out.since = argv[++i];
    else if (a === '-h' || a === '--help') out.help = true;
  }
  return out;
}

function parseSince(text) {
  text = text.trim().toLowerCase();
  const now = Date.now() / 1000;
  if (text.endsWith('h')) return now - parseFloat(text.slice(0, -1)) * 3600;
  if (text.endsWith('m')) return now - parseFloat(text.slice(0, -1)) * 60;
  if (text.endsWith('d')) return now - parseFloat(text.slice(0, -1)) * 86400;
  return parseFloat(text);
}

function loadEvents(paths) {
  const events = [];
  for (const p of paths) {
    if (!fs.existsSync(p)) continue;
    const text = fs.readFileSync(p, 'utf8');
    for (const line of text.split('\n')) {
      const t = line.trim();
      if (!t) continue;
      try { events.push(JSON.parse(t)); } catch (_) {}
    }
  }
  return events;
}

function buildTurns(events) {
  const bySession = new Map();
  for (const ev of events) {
    const sid = ev.session_id || '<no-session>';
    if (!bySession.has(sid)) bySession.set(sid, []);
    bySession.get(sid).push(ev);
  }

  const turns = [];
  for (const [sid, evs] of bySession) {
    evs.sort((a, b) => (a.ts || 0) - (b.ts || 0));
    let turn = null;
    let pending = new Map();
    for (const ev of evs) {
      const { event: kind, ts } = ev;
      if (kind === 'UserPromptSubmit') {
        if (turn) turns.push(turn);
        turn = {
          session: sid,
          start: ts,
          end: null,
          autoToolTime: 0,
          userInputTime: 0,
          toolBreakdown: {},
        };
        pending = new Map();
      } else if (kind === 'PreToolUse' && turn) {
        pending.set(ev.tool || '?', ts);
      } else if (kind === 'PostToolUse' && turn) {
        const tool = ev.tool || '?';
        const startTs = pending.get(tool);
        if (startTs !== undefined && ts !== undefined) {
          pending.delete(tool);
          const dur = Math.max(0, ts - startTs);
          if (USER_INPUT_TOOLS.has(tool)) turn.userInputTime += dur;
          else turn.autoToolTime += dur;
          const bd = turn.toolBreakdown[tool] || { count: 0, time: 0 };
          bd.count += 1;
          bd.time += dur;
          turn.toolBreakdown[tool] = bd;
        }
      } else if (kind === 'Stop' && turn) {
        turn.end = ts;
        turns.push(turn);
        turn = null;
        pending = new Map();
      }
    }
    if (turn) turns.push(turn);
  }
  return turns;
}

function fmtDur(seconds) {
  if (seconds === null || seconds === undefined) return '   -- ';
  if (seconds < 1) return `${Math.round(seconds * 1000)}ms`.padStart(6);
  if (seconds < 60) return `${seconds.toFixed(2)}s`.padStart(6);
  const m = Math.floor(seconds / 60);
  const s = Math.floor(seconds % 60);
  return `${m}m${String(s).padStart(2, '0')}s`.padStart(6);
}

function fmtTs(ts) {
  if (!ts) return '—';
  const d = new Date(ts * 1000);
  const pad = (n) => String(n).padStart(2, '0');
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function mean(arr) { return arr.reduce((a, b) => a + b, 0) / arr.length; }
function median(arr) {
  const s = [...arr].sort((a, b) => a - b);
  const n = s.length;
  return n % 2 ? s[(n - 1) / 2] : (s[n / 2 - 1] + s[n / 2]) / 2;
}

function statsLine(label, arr) {
  return `  ${label.padEnd(18)} mean=${fmtDur(mean(arr))}  median=${fmtDur(median(arr))}  max=${fmtDur(Math.max(...arr))}  total=${fmtDur(arr.reduce((a, b) => a + b, 0))}`;
}

function printHelp() {
  console.log(`mindgap stats — Claude Code turn timing

Usage: node stats.js [flags]

  --all                 Show every completed turn (default: last 20).
  --since <window>      e.g. 30m, 24h, 7d.
  --session <id>        Filter to one session (first 8 chars shown in table).
  --include-archive     Also read mindgap.jsonl.prev (last week's data).
  --raw                 Emit JSON instead of a formatted table.
  -h, --help            This message.
`);
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) { printHelp(); return; }

  const paths = args.includeArchive ? [ARCHIVE_PATH, LOG_PATH] : [LOG_PATH];
  const events = loadEvents(paths);
  if (events.length === 0) {
    console.log(`No events at ${LOG_PATH}. Has any hook fired yet?`);
    return;
  }

  let turns = buildTurns(events);
  if (args.session) turns = turns.filter((t) => (t.session || '').startsWith(args.session));
  if (args.since) {
    const cutoff = parseSince(args.since);
    turns = turns.filter((t) => (t.start || 0) >= cutoff);
  }

  const complete = turns.filter((t) => t.end !== null);
  for (const t of complete) {
    t.turnDuration = t.end - t.start;
    t.waitTime = Math.max(0, t.turnDuration - t.autoToolTime - t.userInputTime);
  }

  if (args.raw) {
    console.log(JSON.stringify(complete, null, 2));
    return;
  }
  if (complete.length === 0) {
    console.log(`Found ${turns.length} turn(s) but none have completed (no Stop event yet).`);
    return;
  }

  const shown = args.all ? complete : complete.slice(-20);
  const sessions = new Set(complete.map((t) => t.session));

  const durations = complete.map((t) => t.turnDuration);
  const waits = complete.map((t) => t.waitTime);
  const autos = complete.map((t) => t.autoToolTime);
  const userQs = complete.map((t) => t.userInputTime);
  const sum = (arr) => arr.reduce((a, b) => a + b, 0);
  const totalTurn = sum(durations);
  const totalWait = sum(waits);
  const totalAuto = sum(autos);
  const totalUserQ = sum(userQs);

  const quip = pickQuip({
    totalTurn,
    totalWait,
    totalAuto,
    meanTurn: durations.length ? totalTurn / durations.length : 0,
    maxTurn: durations.length ? Math.max(...durations) : 0,
  });
  console.log(`💭 ${quip}`);
  console.log();

  console.log(`Log: ${LOG_PATH}${args.includeArchive ? ' (+ archive)' : ''}`);
  console.log(`Sessions: ${sessions.size}   Turns: ${complete.length}   Showing: ${shown.length}`);
  console.log();
  console.log(`${'started'.padEnd(15)}  ${'session'.padEnd(8)}  ${'turn'.padStart(6)}  ${'wait'.padStart(6)}  ${'auto'.padStart(6)}  ${'userQ'.padStart(6)}  tools`);
  console.log('-'.repeat(80));
  for (const t of shown) {
    const sid = (t.session || '—').slice(0, 8);
    const toolsStr = Object.entries(t.toolBreakdown)
      .map(([n, bd]) => `${n}×${bd.count}(${fmtDur(bd.time).trim()})`)
      .join(', ') || '—';
    console.log(`${fmtTs(t.start).padEnd(15)}  ${sid.padEnd(8)}  ${fmtDur(t.turnDuration)}  ${fmtDur(t.waitTime)}  ${fmtDur(t.autoToolTime)}  ${fmtDur(t.userInputTime)}  ${toolsStr}`);
  }

  console.log();
  console.log('Aggregate over ALL completed turns in scope:');
  console.log(statsLine('turn duration', durations));
  console.log(statsLine('Claude wait', waits));
  console.log(statsLine('auto tools', autos));
  console.log(statsLine('user-input tools', userQs));

  console.log();
  console.log('📊 时间分布 (按总 turn 时长占比):');
  console.log(`    wait ${renderBar(totalWait, totalTurn)}`);
  console.log(`    auto ${renderBar(totalAuto, totalTurn)}`);
  console.log(`    user ${renderBar(totalUserQ, totalTurn)}`);

  const conv = funnyConversions(totalWait);
  if (conv) {
    console.log();
    console.log(`💡 Claude wait 累计 ${fmtDur(totalWait).trim()} ≈ ${conv}`);
  }

  const toolTotals = {};
  for (const t of complete) {
    for (const [name, bd] of Object.entries(t.toolBreakdown)) {
      if (!toolTotals[name]) toolTotals[name] = { count: 0, time: 0, kind: USER_INPUT_TOOLS.has(name) ? 'user' : 'auto' };
      toolTotals[name].count += bd.count;
      toolTotals[name].time += bd.time;
    }
  }
  if (Object.keys(toolTotals).length) {
    console.log();
    console.log('Tool breakdown:');
    const sorted = Object.entries(toolTotals).sort((a, b) => b[1].time - a[1].time);
    for (const [name, bd] of sorted) {
      const avg = bd.count ? bd.time / bd.count : 0;
      const tag = bd.kind === 'user' ? '(user) ' : '       ';
      console.log(`  ${name.padEnd(20)} ${tag}calls=${String(bd.count).padStart(4)}  total=${fmtDur(bd.time)}  avg=${fmtDur(avg)}`);
    }
  }
}

main();
