/**
 * Compare two Agent Lens report JSON files: pass→fail regressions, fail→pass
 * fixes, per-task score changes, check-level changes and summary deltas.
 *
 * Matching is by task `id` (+ `#n` suffix for duplicate ids in a report).
 */

import fs from 'node:fs';

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function number(value, fallback = 0) {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

function round4(value) {
  return Math.round(value * 10000) / 10000;
}

function formatDelta(delta, digits = 4) {
  if (delta === 0) return '0';
  const fixed = Math.abs(delta).toFixed(digits).replace(/\.?0+$/, '');
  return `${delta > 0 ? '+' : '-'}${fixed}`;
}

/** Validate the shape of a report object (throws a clear error if invalid). */
export function validateReport(report, label = 'report') {
  if (!isPlainObject(report)) throw new Error(`${label}: expected a JSON object`);
  if (!Array.isArray(report.tasks)) throw new Error(`${label}: missing "tasks" array`);
  for (let i = 0; i < report.tasks.length; i += 1) {
    const task = report.tasks[i];
    if (!isPlainObject(task)) throw new Error(`${label}: tasks[${i}] must be an object`);
    if (typeof task.id !== 'string' || task.id === '') {
      throw new Error(`${label}: tasks[${i}].id must be a non-empty string`);
    }
    if (typeof task.pass !== 'boolean') {
      throw new Error(`${label}: tasks[${i}] (${task.id}) is missing boolean "pass"`);
    }
    if (!Array.isArray(task.checks)) {
      throw new Error(`${label}: tasks[${i}] (${task.id}) is missing "checks" array`);
    }
  }
  return report;
}

/** Read and validate a report file. */
export function readReportFile(filePath) {
  let text;
  try {
    text = fs.readFileSync(filePath, 'utf8');
  } catch (err) {
    throw new Error(`Cannot read report file "${filePath}": ${err.message}`);
  }
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    throw new Error(`${filePath}: invalid JSON (${err.message})`);
  }
  return validateReport(parsed, filePath);
}

function keyForTask(task) {
  return task.id;
}

function checkKey(check, index) {
  const type = check && typeof check.type === 'string' ? check.type : 'check';
  return `${index}:${type}`;
}

function checkLabel(check) {
  if (!isPlainObject(check)) return 'check';
  if (check.type === 'has_item' && check.details && typeof check.details.item === 'string') {
    return `${check.type}(${check.details.item})`;
  }
  if (check.type === 'chat_contains' && check.details && typeof check.details.text === 'string') {
    return `${check.type}(${JSON.stringify(check.details.text)})`;
  }
  if (check.type === 'custom' && check.message) return `custom(${String(check.message).slice(0, 40)})`;
  return check.type ?? 'check';
}

function compareChecks(older, newer) {
  const changes = [];
  const count = Math.max(older.length, newer.length);
  for (let i = 0; i < count; i += 1) {
    const a = older[i];
    const b = newer[i];
    const passA = isPlainObject(a) && a.pass === true;
    const passB = isPlainObject(b) && b.pass === true;
    const type = (isPlainObject(a) && a.type) || (isPlainObject(b) && b.type) || 'check';
    if (passA !== passB) {
      changes.push({
        index: i,
        type,
        label: checkLabel(b ?? a),
        from: isPlainObject(a) ? passA : null,
        to: isPlainObject(b) ? passB : null,
        change: passB ? 'fail→pass' : 'pass→fail',
        before: isPlainObject(a) ? a.message ?? '' : '(missing)',
        after: isPlainObject(b) ? b.message ?? '' : '(missing)',
      });
    } else if (isPlainObject(a) && isPlainObject(b) && a.message !== b.message) {
      changes.push({
        index: i,
        type,
        label: checkLabel(b),
        from: passA,
        to: passB,
        change: 'message',
        before: a.message ?? '',
        after: b.message ?? '',
      });
    }
  }
  return changes;
}

/**
 * Compare two reports.
 * @param {object} reportA baseline
 * @param {object} reportB candidate
 * @returns {object} diff
 */
export function compareReports(reportA, reportB) {
  const a = validateReport(reportA, 'report A');
  const b = validateReport(reportB, 'report B');

  const mapA = new Map();
  const mapB = new Map();
  a.tasks.forEach((task, index) => mapA.set(keyForTask(task), { task, index }));
  b.tasks.forEach((task, index) => mapB.set(keyForTask(task), { task, index }));

  const orderedKeys = [];
  for (const key of mapA.keys()) orderedKeys.push(key);
  for (const key of mapB.keys()) if (!mapA.has(key)) orderedKeys.push(key);

  const tasks = [];
  const regressions = [];
  const fixes = [];
  const scoreChanges = [];

  for (const key of orderedKeys) {
    const before = mapA.get(key);
    const after = mapB.get(key);
    const id = (after?.task ?? before?.task).id;
    if (before && !after) {
      const entry = {
        id,
        key,
        status: 'removed',
        passBefore: before.task.pass,
        passAfter: null,
        scoreBefore: number(before.task.score),
        scoreAfter: null,
        scoreDelta: null,
        checks: [],
      };
      tasks.push(entry);
      continue;
    }
    if (!before && after) {
      const entry = {
        id,
        key,
        status: 'added',
        passBefore: null,
        passAfter: after.task.pass,
        scoreBefore: null,
        scoreAfter: number(after.task.score),
        scoreDelta: null,
        checks: [],
      };
      tasks.push(entry);
      continue;
    }
    const passBefore = before.task.pass === true;
    const passAfter = after.task.pass === true;
    const scoreBefore = number(before.task.score);
    const scoreAfter = number(after.task.score);
    const scoreDelta = round4(scoreAfter - scoreBefore);
    let status;
    if (!passBefore && passAfter) status = 'fixed';
    else if (passBefore && !passAfter) status = 'regressed';
    else if (passBefore && passAfter) status = 'pass';
    else status = scoreDelta !== 0 ? 'changed' : 'fail';
    const checks = compareChecks(before.task.checks, after.task.checks);
    const entry = {
      id,
      key,
      status,
      passBefore,
      passAfter,
      scoreBefore,
      scoreAfter,
      scoreDelta,
      checks,
    };
    tasks.push(entry);
    if (status === 'regressed') {
      regressions.push({
        id,
        key,
        scoreDelta,
        failedChecks: checks.filter((c) => c.change === 'pass→fail'),
      });
    } else if (status === 'fixed') {
      fixes.push({
        id,
        key,
        scoreDelta,
        fixedChecks: checks.filter((c) => c.change === 'fail→pass'),
      });
    }
    if (scoreDelta !== 0) scoreChanges.push({ id, key, scoreBefore, scoreAfter, scoreDelta });
  }

  const summaryA = normalizeSummary(a);
  const summaryB = normalizeSummary(b);
  const addedCount = tasks.filter((t) => t.status === 'added').length;
  const removedCount = tasks.filter((t) => t.status === 'removed').length;
  const summary = {
    total: { before: summaryA.total, after: summaryB.total, delta: summaryB.total - summaryA.total },
    passed: { before: summaryA.passed, after: summaryB.passed, delta: summaryB.passed - summaryA.passed },
    failed: { before: summaryA.failed, after: summaryB.failed, delta: summaryB.failed - summaryA.failed },
    score: {
      before: summaryA.score,
      after: summaryB.score,
      delta: round4(summaryB.score - summaryA.score),
    },
    regressions: regressions.length,
    fixes: fixes.length,
    added: addedCount,
    removed: removedCount,
    changed: tasks.filter((t) => t.scoreDelta !== null && t.scoreDelta !== 0).length,
    identical:
      summaryA.total === summaryB.total &&
      summaryA.passed === summaryB.passed &&
      summaryA.score === summaryB.score &&
      regressions.length === 0 &&
      fixes.length === 0 &&
      addedCount === 0 &&
      removedCount === 0 &&
      tasks.every((task) => task.checks.length === 0),
  };

  return {
    version: 1,
    labels: { a: a.agent ?? 'report-a', b: b.agent ?? 'report-b' },
    summary,
    regressions,
    fixes,
    scoreChanges,
    tasks,
  };
}

function normalizeSummary(report) {
  const tasks = report.tasks;
  const passed = tasks.filter((task) => task.pass === true).length;
  const score =
    typeof report.summary?.score === 'number' && Number.isFinite(report.summary.score)
      ? report.summary.score
      : tasks.length > 0
        ? round4(tasks.reduce((sum, task) => sum + number(task.score), 0) / tasks.length)
        : 0;
  return {
    total: tasks.length,
    passed,
    failed: tasks.length - passed,
    score,
  };
}

/** Human-readable diff. */
export function formatCompare(diff) {
  const { summary } = diff;
  const lines = [];
  lines.push(`Agent Lens compare — A: ${diff.labels.a}  vs  B: ${diff.labels.b}`);
  lines.push(
    `Pass rate: ${summary.passed.before}/${summary.total.before} → ${summary.passed.after}/${summary.total.after} (${formatDelta(summary.passed.delta, 0)})`,
  );
  lines.push(
    `Mean score: ${summary.score.before.toFixed(4)} → ${summary.score.after.toFixed(4)} (${formatDelta(summary.score.delta)})`,
  );
  if (summary.identical) {
    lines.push('');
    lines.push('Reports are identical.');
    return `${lines.join('\n')}\n`;
  }
  lines.push('');

  if (diff.regressions.length > 0) {
    lines.push('Regressions (pass → fail):');
    for (const reg of diff.regressions) {
      lines.push(`  ✗ ${reg.id}  (score ${formatDelta(reg.scoreDelta)})`);
      for (const check of reg.failedChecks) {
        lines.push(`      - ${check.label}: ${check.before} → ${check.after}`);
      }
    }
    lines.push('');
  }
  if (diff.fixes.length > 0) {
    lines.push('Fixes (fail → pass):');
    for (const fix of diff.fixes) {
      lines.push(`  ✓ ${fix.id}  (score ${formatDelta(fix.scoreDelta)})`);
      for (const check of fix.fixedChecks) {
        lines.push(`      - ${check.label}: ${check.before} → ${check.after}`);
      }
    }
    lines.push('');
  }
  const otherChanges = diff.scoreChanges.filter((c) => {
    const task = diff.tasks.find((t) => t.key === c.key);
    return task && task.status !== 'regressed' && task.status !== 'fixed';
  });
  if (otherChanges.length > 0) {
    lines.push('Score changes:');
    for (const change of otherChanges) {
      lines.push(
        `  ~ ${change.id}  ${change.scoreBefore.toFixed(4)} → ${change.scoreAfter.toFixed(4)} (${formatDelta(change.scoreDelta)})`,
      );
    }
    lines.push('');
  }
  const added = diff.tasks.filter((t) => t.status === 'added');
  const removed = diff.tasks.filter((t) => t.status === 'removed');
  if (added.length > 0) {
    lines.push('Added tasks:');
    for (const task of added) lines.push(`  + ${task.id}  (${task.passAfter ? 'pass' : 'fail'}, score ${task.scoreAfter})`);
    lines.push('');
  }
  if (removed.length > 0) {
    lines.push('Removed tasks:');
    for (const task of removed) lines.push(`  - ${task.id}`);
    lines.push('');
  }
  if (diff.regressions.length === 0 && diff.fixes.length === 0 && otherChanges.length === 0 && added.length === 0 && removed.length === 0) {
    lines.push('No pass/fail or score changes.');
    lines.push('');
  }
  return `${lines.join('\n')}\n`;
}

/** Convenience: compare two report files. */
export function compareReportFiles(pathA, pathB) {
  return compareReports(readReportFile(pathA), readReportFile(pathB));
}
