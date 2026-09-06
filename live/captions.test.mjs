import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import { LANGUAGES, validPair, speechSupported } from './languages.mjs';
const scope = vm.createContext({ Intl });
vm.runInContext(await readFile(new URL('./captions.js', import.meta.url), 'utf8'), scope);
const { History, columns } = scope.LiveCaptions;
const caption = (id, sourceLang = 'ko', targetLang = 'id') => ({ id, original: `source${id}`, translated: `target${id}`, sourceLang, targetLang, time: id });

test('catalog has 100 translation and 84 microphone languages, including Javanese mapping', () => {
  assert.equal(LANGUAGES.length, 100); assert.equal(LANGUAGES.filter(row => row.speechCode).length, 84);
  assert.equal(validPair('id', 'ko'), true); assert.equal(validPair('ko', 'ko'), false); assert.equal(validPair('xx', 'ko'), false);
  assert.equal(speechSupported('ast'), false); assert.equal(LANGUAGES.find(row => row.code === 'jv').speechCode, 'jw');
});
test('Korean occupies first column in either direction; other pairs retain direction', () => {
  const forward = columns(caption(1)); assert.equal(forward[0].code, 'ko'); assert.equal(forward[0].text, 'source1');
  const reverse = columns(caption(2, 'id', 'ko')); assert.equal(reverse[0].code, 'ko'); assert.equal(reverse[0].text, 'target2');
  assert.equal(reverse[1].code, 'id'); assert.equal(reverse[1].role, '원문');
  assert.equal(columns(caption(3, 'en', 'ja'))[0].code, 'en');
});
test('history merges live events without duplicates and restores missing rows on reconnect', () => {
  const history = new History();
  history.accept({ history: [caption(1), caption(2)] });
  history.accept({ caption: caption(2) });
  assert.equal(history.accept({ caption: caption(3, 'id', 'ko') }).length, 3);
  const restored = history.accept({ history: [caption(1), caption(2), caption(3, 'id', 'ko'), caption(4)] });
  assert.equal(restored.length, 4); assert.equal(restored[2].targetLang, 'ko');
});
test('history respects server retention and bounds local memory', () => {
  const history = new History(3);
  history.accept({ history: [1, 2, 3, 4].map(id => caption(id)) });
  assert.equal(history.items.size, 3);
  const retained = history.accept({ caption: caption(5), historyStartId: 4 });
  assert.equal(retained.length, 2); assert.equal(retained[0].id, 4);
});
