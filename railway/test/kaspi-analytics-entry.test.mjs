import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

test('Warehouse Settings shows analytics status without a sign-in popup or credential form', () => {
  const html = readFileSync(new URL('../../index.html', import.meta.url), 'utf8');
  const settings = html.match(/<section id="settings" class="view">([\s\S]*?)<\/section>/)?.[1];
  assert.ok(settings?.includes('id="kaspiAnalyticsEntry"'));
  const card = settings.split('id="kaspiAnalyticsEntry"')[1].split('<div class="settings-block">')[0];
  assert.match(card, /Автозагрузка не подключена/);
  assert.doesNotMatch(card, /<a\s|<input|<form|onclick|target=|pay\.kaspi\.kz|\/api\//);
});
