// Explicit diagnostic: sends only fixed sample text, never prints credentials.
import { loadEnvFile } from 'node:process';
import { GeminiProvider } from './translation-provider.mjs';
loadEnvFile(new URL('../.env', import.meta.url));
const text = '우리는 서로 다른 언어를 사용하지만 함께 배우고 성장할 수 있습니다.';
for (const mode of ['default', 'minimal', 'default', 'minimal']) {
  const provider = new GeminiProvider({ fetchImpl: async (url, options) => {
    const body = JSON.parse(options.body);
    if (mode === 'minimal') body.generationConfig.thinkingConfig = { thinkingLevel: 'minimal' };
    options.body = JSON.stringify(body);
    const started = performance.now();
    const response = await fetch(url, options);
    const headersMs = Math.round(performance.now() - started);
    const raw = await response.text();
    let data; try { data = JSON.parse(raw); } catch {}
    console.log(JSON.stringify({ mode, status: response.status, requestBytes: Buffer.byteLength(options.body), responseBytes: Buffer.byteLength(raw), headersMs, totalMs: Math.round(performance.now() - started), usage: data?.usageMetadata }));
    return new Response(raw, { status: response.status });
  } });
  try { await provider.translate({ isFinal: true, text, sourceLang: 'ko', targetLang: 'id', context: [text, text, text, text, text] }); }
  catch (error) { console.log(error.message); }
}
