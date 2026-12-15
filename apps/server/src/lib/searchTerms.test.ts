import assert from 'node:assert/strict';
import test from 'node:test';
import { MAX_SEARCH_TERMS, searchTerms } from './entriesQuery';

test('searchTerms: 空格分词 AND，去重并保持顺序', () => {
  assert.deepEqual(searchTerms('react hooks'), ['react', 'hooks']);
  assert.deepEqual(searchTerms('  React   react  Hooks '), ['React', 'Hooks']);
});

test('searchTerms: 双引号短语按整段保留，未闭合引号按普通词处理', () => {
  assert.deepEqual(searchTerms('"machine learning" 论文'), ['machine learning', '论文']);
  assert.deepEqual(searchTerms('"unclosed phrase'), ['unclosed', 'phrase']);
});

test('searchTerms: 中文单字保留，空串返回空，词数有上限', () => {
  assert.deepEqual(searchTerms('美 西'), ['美', '西']);
  assert.deepEqual(searchTerms('   '), []);
  const many = Array.from({ length: 20 }, (_, i) => `w${i}`).join(' ');
  assert.equal(searchTerms(many).length, MAX_SEARCH_TERMS);
});
