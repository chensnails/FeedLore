import assert from 'node:assert/strict';
import test from 'node:test';
import { lastRuleFailure, lastRuleRun, recordRuleRun } from './ruleRuntime';

test('规则成功记录不会覆盖最近失败，且按账号隔离', () => {
  const failed = { at: '2026-01-01T00:00:00.000Z', processed: 3, matched: 1, failed: true };
  const success = { at: '2026-01-01T00:01:00.000Z', processed: 2, matched: 0, failed: false };
  recordRuleRun('test-rule-owner', failed);
  recordRuleRun('test-rule-owner', success);
  assert.deepEqual(lastRuleRun('test-rule-owner'), success);
  assert.deepEqual(lastRuleFailure('test-rule-owner'), failed);
  assert.equal(lastRuleFailure('another-owner'), null);
});
