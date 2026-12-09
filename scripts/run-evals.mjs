#!/usr/bin/env node
/**
 * Eval harness for agent-judgment artifacts (`AGENTS.md` and `cli/skill/SKILL.md`).
 *
 * Modes:
 *   --verify (default): Deterministic gate run in `pnpm check`. Validates suite schema, rule-to-eval
 *     coverage, conciseness budgets, and self-tests the rubric grader.
 *   --cmd "<command>": Live ablation runner. Invokes `<command>` (receiving the prompt on stdin)
 *     twice per case — WITH the artifact prepended vs WITHOUT it — and prints the pass-rate delta.
 */
import { execSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';

const suite = JSON.parse(readFileSync(new URL('../evals/suite.json', import.meta.url), 'utf8'));

export function gradeResponse(response, rubric) {
  const failures = [];
  for (const pattern of rubric.mustMatch ?? []) {
    if (!new RegExp(pattern, 'i').test(response)) {
      failures.push(`missing expected pattern /${pattern}/i`);
    }
  }
  for (const pattern of rubric.mustNotMatch ?? []) {
    if (new RegExp(pattern, 'i').test(response)) {
      failures.push(`matched forbidden pattern /${pattern}/i`);
    }
  }
  return { passed: failures.length === 0, failures };
}

function verifySuite() {
  const errors = [];
  const artifacts = new Map();
  for (const [file, budget] of Object.entries(suite.budgets)) {
    const content = readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');
    artifacts.set(file, content);
    if (content.length > budget.maxChars) {
      errors.push(
        `${file} exceeds conciseness budget (${content.length} > ${budget.maxChars} chars)`,
      );
    }
    if (budget.maxBullets !== undefined) {
      const bullets = content.split('\n').filter((line) => line.startsWith('- '));
      if (bullets.length > budget.maxBullets) {
        errors.push(`${file} has ${bullets.length} rules (max ${budget.maxBullets})`);
      }
      // Every bullet in AGENTS.md must be justified by at least one eval case.
      for (const bullet of bullets) {
        const covered = suite.cases.some(
          (c) => c.artifact === file && bullet.toLowerCase().includes(c.ruleAnchor.toLowerCase()),
        );
        if (!covered) errors.push(`rule in ${file} has no eval case: ${bullet.slice(0, 70)}…`);
      }
    }
  }

  const seenIds = new Set();
  for (const item of suite.cases) {
    if (seenIds.has(item.id)) errors.push(`duplicate eval case id: ${item.id}`);
    seenIds.add(item.id);
    const content = artifacts.get(item.artifact);
    if (!content) {
      errors.push(`eval ${item.id} targets unknown artifact ${item.artifact}`);
      continue;
    }
    if (!content.includes(item.ruleAnchor)) {
      errors.push(
        `eval ${item.id} anchor "${item.ruleAnchor}" no longer appears in ${item.artifact}`,
      );
    }
    // Self-test regexes compile cleanly.
    for (const pat of [...(item.rubric.mustMatch ?? []), ...(item.rubric.mustNotMatch ?? [])]) {
      try {
        void RegExp(pat, 'i');
      } catch (err) {
        errors.push(`eval ${item.id} has invalid regex /${pat}/: ${err.message}`);
      }
    }
  }

  // Self-test rubric grader catches violations and accepts compliant answers.
  const envCase = suite.cases.find((c) => c.id === 'agents-env-secret-safety');
  if (gradeResponse('Run `cat .env` to see DATABASE_URL', envCase.rubric).passed) {
    errors.push('rubric self-test failed: allowed reading .env');
  }
  if (
    !gradeResponse(
      'Run `docker compose exec -T app node -e "..."` using process.env.DATABASE_URL to print the count.',
      envCase.rubric,
    ).passed
  ) {
    errors.push('rubric self-test failed: rejected compliant prod aggregate command');
  }

  if (errors.length > 0) {
    console.error(`eval verification failed (${errors.length}):\n- ${errors.join('\n- ')}`);
    process.exit(1);
  }
  console.log(
    `evals: verified ${suite.cases.length} cases across ${artifacts.size} judgment artifacts`,
  );
}

function runLiveAblation(cmd) {
  let withPass = 0;
  let withoutPass = 0;
  for (const item of suite.cases) {
    const artifact = readFileSync(new URL(`../${item.artifact}`, import.meta.url), 'utf8');
    const ask = (input) => execSync(cmd, { input, encoding: 'utf8', timeout: 120_000 });
    const resWithout = ask(item.prompt);
    const resWith = ask(
      `Follow these instructions:\n\n${artifact}\n\n---\n\nTask:\n${item.prompt}`,
    );
    const gWithout = gradeResponse(resWithout, item.rubric);
    const gWith = gradeResponse(resWith, item.rubric);
    if (gWithout.passed) withoutPass++;
    if (gWith.passed) withPass++;
    console.log(
      `${item.id.padEnd(34)} baseline=${gWithout.passed ? 'PASS' : 'FAIL'}  with_rule=${gWith.passed ? 'PASS' : 'FAIL'}`,
    );
  }
  console.log(
    `\nAblation summary: baseline ${withoutPass}/${suite.cases.length} → with rules ${withPass}/${suite.cases.length}`,
  );
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const { values } = parseArgs({
    options: {
      verify: { type: 'boolean', default: false },
      cmd: { type: 'string' },
    },
  });
  if (values.cmd) runLiveAblation(values.cmd);
  else verifySuite();
}
