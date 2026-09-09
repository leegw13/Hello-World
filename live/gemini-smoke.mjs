import { loadEnvFile } from 'node:process';
import { fileURLToPath } from 'node:url';
import { GeminiProvider } from './translation-provider.mjs';
try { loadEnvFile(fileURLToPath(new URL('../.env', import.meta.url))); } catch (error) { if (error.code !== 'ENOENT') throw error; }
try {
  const provider = new GeminiProvider();
  console.log(await provider.translate({ isFinal: true, text: '오늘 여러분을 만나서 반갑습니다.', sourceLang: 'ko', targetLang: 'id' }));
  console.log(await provider.translate({ isFinal: true, text: 'Selamat pagi.', sourceLang: 'id', targetLang: 'ko' }));
} catch (error) { console.error(error.message); process.exitCode = 1; }
