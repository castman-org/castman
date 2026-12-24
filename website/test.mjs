import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import site from './index.js';

test('apex redirects only to www with path and query intact', async () => {
  const res = await site.fetch(new Request('https://castman.org/path?a=1'));
  assert.equal(res.status, 301);
  assert.equal(res.headers.get('Location'), 'https://www.castman.org/path?a=1');
});
test('website provides direct projection and APK links', async () => {
  const html = readFileSync(new URL('./public/index.html', import.meta.url),'utf8');
  const request = new Request('https://www.castman.org/');
  const res = await site.fetch(request, {ASSETS:{fetch: req => req === request && new Response(html)}});
  const body = await res.text();
  assert.ok(body.includes('href="https://go.castman.org/"'));
  assert.ok(body.includes('href="https://download.castman.org/download/castman-latest.apk"'));
  assert.ok(body.includes('href="https://github.com/castman-org/castman"'));
  assert.ok(body.includes('class="github"'));
  assert.match(body, /class="github"[\s\S]*?<svg\b/);
  assert.ok(body.includes('AGPL-3.0'));
});
