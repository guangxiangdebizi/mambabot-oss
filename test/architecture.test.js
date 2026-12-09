import { test } from 'node:test';
import assert from 'node:assert/strict';
import { scanArchitecture } from '../scripts/archscan.mjs';

test('architecture guardrails: zero circular dependencies, strict layering, and file-size ratchets', () => {
  const report = scanArchitecture();
  assert.deepEqual(report.cycles, [], `Circular imports detected: ${JSON.stringify(report.cycles)}`);
  assert.deepEqual(report.layerViolations, [], `Layering violations: ${report.layerViolations.join('; ')}`);
  assert.deepEqual(report.sizeViolations, [], `File size ratchet exceeded: ${report.sizeViolations.join('; ')}`);
  assert.ok(report.serverLines <= 600, `src/server.js (${report.serverLines} lines) must stay <= 600 lines`);
});
