import { readFileSync } from 'node:fs';
export const LANGUAGES = JSON.parse(readFileSync(new URL('./languages.json', import.meta.url), 'utf8'));
const languagesByCode = new Map(LANGUAGES.map(language => [language.code, language]));
export const validPair = (source, target) => source !== target && languagesByCode.has(source) && languagesByCode.has(target);
export const speechSupported = source => Boolean(languagesByCode.get(source)?.speechCode);
export const HISTORY_LIMIT = 500;
