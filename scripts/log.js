#!/usr/bin/env node
// Hook target: reads the Claude Code hook payload from stdin and appends
// one JSON line to ~/.claude/mindgap.jsonl. Stays silent and fast — must
// never block Claude or surface errors.
//
// Side effects:
//   - Performs weekly log rotation (ISO week, local time). When the current
//     week differs from the week stored in the marker, the existing log is
//     moved to mindgap.jsonl.prev (overwriting any older archive).
//   - Records the absolute path of stats.js to ~/.claude/mindgap/stats-path
//     so the skill can locate it without depending on ${CLAUDE_PLUGIN_ROOT}.

'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');

const CLAUDE_DIR = path.join(os.homedir(), '.claude');
const LOG_PATH = path.join(CLAUDE_DIR, 'mindgap.jsonl');
const ARCHIVE_PATH = path.join(CLAUDE_DIR, 'mindgap.jsonl.prev');
const STATE_DIR = path.join(CLAUDE_DIR, 'mindgap');
const WEEK_MARKER = path.join(STATE_DIR, 'week');
const STATS_PATH_MARKER = path.join(STATE_DIR, 'stats-path');

function isoWeekKey(date) {
  const d = new Date(date.getFullYear(), date.getMonth(), date.getDate());
  const day = d.getDay() || 7;
  d.setDate(d.getDate() + 4 - day);
  const yearStart = new Date(d.getFullYear(), 0, 1);
  const week = Math.ceil((((d - yearStart) / 86400000) + 1) / 7);
  return `${d.getFullYear()}-W${String(week).padStart(2, '0')}`;
}

function rotateIfNeeded() {
  const nowWeek = isoWeekKey(new Date());
  let stored = '';
  try { stored = fs.readFileSync(WEEK_MARKER, 'utf8').trim(); } catch (_) {}

  if (stored !== nowWeek) {
    if (stored && fs.existsSync(LOG_PATH)) {
      try { fs.unlinkSync(ARCHIVE_PATH); } catch (_) {}
      try { fs.renameSync(LOG_PATH, ARCHIVE_PATH); } catch (_) {}
    }
    try { fs.writeFileSync(WEEK_MARKER, nowWeek, 'utf8'); } catch (_) {}
  }
}

function recordStatsPath() {
  const statsPath = path.join(__dirname, 'stats.js').replace(/\\/g, '/');
  let current = '';
  try { current = fs.readFileSync(STATS_PATH_MARKER, 'utf8'); } catch (_) {}
  if (current !== statsPath) {
    try { fs.writeFileSync(STATS_PATH_MARKER, statsPath, 'utf8'); } catch (_) {}
  }
}

async function readStdin() {
  let raw = '';
  for await (const chunk of process.stdin) raw += chunk;
  return raw;
}

async function main() {
  try { fs.mkdirSync(STATE_DIR, { recursive: true }); } catch (_) {}

  let payload = {};
  try {
    const raw = await readStdin();
    if (raw.trim()) payload = JSON.parse(raw);
  } catch (_) {
    payload = { _parse_error: true };
  }

  const row = {
    ts: Date.now() / 1000,
    event: payload.hook_event_name || 'unknown',
    session_id: payload.session_id || null,
    cwd: payload.cwd || null,
  };
  if (payload.tool_name) row.tool = payload.tool_name;

  try {
    rotateIfNeeded();
    fs.appendFileSync(LOG_PATH, JSON.stringify(row) + '\n', 'utf8');
    recordStatsPath();
  } catch (_) {
    // Never let the hook fail.
  }
}

main().catch(() => {});
