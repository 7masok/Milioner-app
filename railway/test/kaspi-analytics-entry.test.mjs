import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

test('Warehouse Settings uses the same tab for official Kaspi Pay, without a credential form', () => {
  const html = readFileSync(new URL('../../index.html', import.meta.url), 'utf8');
  const settings = html.match(/<section id="settings" class="view">([\s\S]*?)<\/section>/)?.[1];
  assert.ok(settings?.includes('id="kaspiAnalyticsEntry"'));
  const card = settings.split('id="kaspiAnalyticsEntry"')[1].split('<div class="settings-block">')[0];
  assert.match(card, /href="https:\/\/pay\.kaspi\.kz\/account" target="_self"/);
  assert.match(card, /Автозагрузка в «Склад» не подключена/);
  assert.doesNotMatch(card, /target="_blank"|window\.open|<input|<form|onclick|\/api\//);
});
