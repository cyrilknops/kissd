import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

// Behind Cloudflare Access (or any cookie-based auth proxy) a manifest request
// without cookies gets the login redirect, and the panel cannot be installed.
test('the manifest link sends cookies, so the install works behind an auth proxy', async () => {
  const html = await readFile(new URL('../index.html', import.meta.url), 'utf8');
  const links = html.match(/<link[^>]*rel="manifest"[^>]*>/g) ?? [];
  assert.equal(links.length, 1, 'index.html has exactly one manifest link');
  assert.match(links[0], /crossorigin="use-credentials"/);
});
