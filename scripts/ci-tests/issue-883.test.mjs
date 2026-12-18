// Regression checks for #883: a failing nightly mutation run must be reported.
//
// The tracking-issue summary job from #883 was replaced in #1128. A failing
// stack now fails the workflow run itself, with an ::error:: annotation, so
// the failure stays visible on the run and in the Actions summary. These
// checks guard that behaviour.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const workflow = readFileSync(
  fileURLToPath(new URL('../../.github/workflows/mutation-testing.yml', import.meta.url)),
  'utf8',
);

test('the mutation workflow runs on a nightly schedule', () => {
  assert.match(workflow, /^on:\n[\s\S]*?schedule:/m);
});

test('a failing Stryker stack is annotated and fails the run', () => {
  assert.match(workflow, /::error::Stryker \(sdk\) failed or scored below thresholds\.break/);
  assert.match(workflow, /::error::Stryker \(relayer \+ solver\) failed or scored below thresholds\.break/);
});

test('a broken or incomplete cargo-mutants run is annotated and fails the run', () => {
  assert.match(workflow, /::error::cargo-mutants did not complete/);
  assert.match(workflow, /::error::cargo-mutants baseline broken/);
});
