import { test } from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createServer } from 'vite';

test('guarded project rows offer the right approval for each status', async (t) => {
  const vite = await createServer({ server: { middlewareMode: true, hmr: false }, appType: 'custom' });
  t.after(() => vite.close());
  const { GuardedRow, ChangeList } = await vite.ssrLoadModule('/src/components/GuardedProjects.jsx');
  const { outputLink } = await vite.ssrLoadModule('/src/components/StreamModal.jsx');
  const noop = () => {};
  const row = (r) =>
    renderToStaticMarkup(
      React.createElement('table', null,
        React.createElement('tbody', null,
          React.createElement(GuardedRow, { row: r, onReview: noop, onAccept: noop, onApprove: noop }))),
    );
  const policy = { approvedRevision: 'a'.repeat(40), tracksLatest: true, hashVersion: 1 };
  const changed = row({ project: 'lo', status: 'changed', loadout: true, policy });
  assert.match(changed, /Configuration changed/);
  assert.match(changed, /Review changes/);
  assert.match(changed, /Accept configuration/);
  assert.match(changed, /Approve release/);
  assert.match(changed, /aaaaaaaaaaaa/);
  assert.match(changed, /old hash/);
  const generic = row({ project: 'app', status: 'changed', loadout: false, policy: { ...policy, hashVersion: 2 } });
  assert.doesNotMatch(generic, /Approve release/);
  assert.doesNotMatch(generic, /old hash/);
  const candidate = row({ project: 'lo', status: 'candidate', loadout: true, policy: null });
  assert.match(candidate, /Create policy/);
  assert.doesNotMatch(candidate, /Accept configuration/);
  const busy = row({ project: 'lo', status: 'busy', loadout: true, policy, message: 'A guarded update is running' });
  assert.doesNotMatch(busy, /<button/);
  assert.match(busy, /A guarded update is running/);

  const list = (diff) => renderToStaticMarkup(React.createElement(ChangeList, { diff }));
  assert.match(list({ available: false, changes: [] }), /No snapshot/);
  assert.match(list({ available: true, changes: [] }), /No changes/);
  const shown = list({
    available: true,
    changes: [
      { path: 'lo-api.environment.X', kind: 'value changed' },
      { path: 'lo-web.ports[0].published', kind: 'changed', from: '8080', to: '8081' },
    ],
  });
  assert.match(shown, /lo-api\.environment\.X/);
  assert.match(shown, /value changed/);
  assert.match(shown, /8080 → 8081/);

  const link = { match: 'Settings → Guarded projects', to: '/settings#guarded-projects', label: 'Open' };
  assert.equal(outputLink('Error: ... Settings → Guarded projects.', true, link), null, 'not while running');
  assert.equal(outputLink('Error: ... Settings → Guarded projects.', false, link), link);
  assert.equal(outputLink('Update complete.', false, link), null);
  assert.equal(outputLink('x', false, undefined), null);
});
