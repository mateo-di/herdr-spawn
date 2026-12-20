import assert from 'node:assert/strict';
import { test } from 'node:test';
import { badge } from '../adapters/opencode/herdr-identity/identity.mjs';

const opencodeId = 'ses_Coord123ABC';
const palette = ['blue', 'green', 'cyan', 'purple', 'pink', 'yellow', 'red'];
const request = { sessionId: opencodeId, name: 'coord-repo', color: 'orange', done: false };

test('badge returns null for missing sessions, missing roles and child sessions', () => {
  assert.equal(badge(null, null), null);
  assert.equal(badge(undefined, request), null);
  const plain = { id: opencodeId, title: 'hello' };
  assert.equal(badge(plain, null), null);
  assert.equal(badge(plain, {}), null);
  assert.equal(badge({ ...plain, metadata: {} }, null), null);
  assert.equal(badge({ ...plain, metadata: { herdrSpawn: { color: 'blue' } } }, null), null);
  assert.equal(badge({ ...plain, metadata: { herdrSpawn: { role: 'boss', color: 'blue' } } }, null), null);
  const child = {
    id: 'ses_child', parentID: 'ses_parent', title: 'lane-api',
    metadata: { herdrSpawn: { role: 'unit', color: 'blue' } },
  };
  assert.equal(badge(child, null), null);
  assert.equal(badge(child, { ...request, sessionId: 'ses_child' }), null);
});

test('badge returns null for missing or blank lane titles and invalid lane colors', () => {
  for (const title of [undefined, '', '   ']) {
    const session = {
      id: opencodeId,
      ...(title === undefined ? {} : { title }),
      metadata: { herdrSpawn: { role: 'unit', color: 'blue' } },
    };
    assert.equal(badge(session, null), null, `title ${JSON.stringify(title)}`);
  }
  for (const color of ['orange', 'toString', 'constructor', '__proto__']) {
    const session = {
      id: opencodeId, title: 'lane-api',
      metadata: { herdrSpawn: { role: 'unit', color } },
    };
    assert.equal(badge(session, null), null, `color ${color}`);
  }
});

test('badge returns null for invalid or mismatched coordinator requests', () => {
  const plain = { id: opencodeId, title: 'hello' };
  for (const bad of [
    null,
    undefined,
    {},
    [],
    'coord-repo',
    { ...request, sessionId: 'ses_other' },
    { ...request, name: 'not-a-coordinate' },
    { ...request, name: 'coord-bad name' },
    { ...request, name: undefined },
    { ...request, sessionId: undefined },
    { ...request, color: 'chartreuse' },
  ]) {
    assert.equal(badge(plain, bad), null);
  }
});

test('badge shows the orange coordinator badge for a valid matching request, even when done', () => {
  for (const done of [false, true]) {
    assert.deepEqual(badge({ id: opencodeId, title: 'native title' }, { ...request, done }), {
      text: '◈ coord-repo', color: '#ff9500',
    });
  }
  assert.deepEqual(badge({ id: opencodeId, title: 'native title', metadata: {} }, request), {
    text: '◈ coord-repo', color: '#ff9500',
  });
});

test('badge uses lane glyphs and colors, and a lane wins over a coordinator request', () => {
  for (const role of ['unit', 'driver', 'orchestrator']) {
    const glyph = role === 'unit' ? '·' : '↳';
    for (const color of palette) {
      const result = badge({
        id: 'ses_lane', title: 'lane-api',
        metadata: { herdrSpawn: { role, color } },
      }, null);
      assert.ok(result, `${role} ${color} has a badge`);
      assert.equal(result.text, `${glyph} lane-api`);
      assert.match(result.color, /^#[0-9a-fA-F]{6}$/);
      assert.notEqual(result.color.toLowerCase(), '#ff9500');
    }
    const lane = {
      id: opencodeId, title: 'lane-api',
      metadata: { herdrSpawn: { role, color: 'red' } },
    };
    assert.deepEqual(badge(lane, request), badge(lane, null));
  }
});
