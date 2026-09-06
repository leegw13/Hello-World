(() => {
  const names = typeof Intl.DisplayNames === 'function' ? new Intl.DisplayNames(['ko'], { type: 'language' }) : null;
  const overrides = { ns: '북소토어', jv: '자바어', tl: '타갈로그어', ba: '바시키르어', ff: '풀라어', ss: '스와티어' };
  const languageName = code => overrides[code] || names?.of(code) || code;
  function columns(caption) {
    const source = { code: caption.sourceLang, text: caption.original, role: '원문' };
    const target = { code: caption.targetLang, text: caption.translated, role: '번역' };
    return caption.targetLang === 'ko' ? [target, source] : [source, target];
  }
  class History {
    constructor(limit = 500) { this.limit = limit; this.items = new Map(); }
    accept(state) {
      if (Array.isArray(state.history)) this.items = new Map(state.history.map(item => [item.id, item]));
      if (state.caption?.id) this.items.set(state.caption.id, state.caption);
      const ordered = [...this.items.values()].filter(item => item.id >= (state.historyStartId || 0)).sort((a, b) => a.id - b.id).slice(-this.limit);
      this.items = new Map(ordered.map(item => [item.id, item]));
      return ordered;
    }
  }
  function render(list, captions, follow = false) {
    const previousLast = list.lastElementChild?.dataset.id;
    const existing = new Map([...list.children].map(element => [Number(element.dataset.id), element]));
    const kept = new Set(captions.map(item => item.id));
    for (const [id, element] of existing) if (!kept.has(id)) element.remove();
    for (const caption of captions) {
      let row = existing.get(caption.id);
      const payload = JSON.stringify(caption);
      if (row && row.dataset.payload === payload) continue;
      if (!row) { row = document.createElement('li'); row.dataset.id = caption.id; list.append(row); }
      row.dataset.payload = payload;
      row.className = 'caption-row'; row.replaceChildren();
      const meta = document.createElement('div'); meta.className = 'caption-meta';
      meta.textContent = `#${caption.id} · ${new Date(caption.time).toLocaleTimeString()} · ${languageName(caption.sourceLang)} → ${languageName(caption.targetLang)}`;
      const pair = document.createElement('div'); pair.className = `caption-pair${caption.sourceLang !== 'ko' && caption.targetLang !== 'ko' ? ' no-korean' : ''}`;
      for (const column of columns(caption)) {
        const section = document.createElement('div'); section.className = `caption-column ${column.code === 'ko' ? 'korean' : 'foreign'} ${column.role === '원문' ? 'source-text' : 'target-text'}`;
        const label = document.createElement('div'); label.className = 'caption-language'; label.textContent = `${languageName(column.code)} · ${column.role}`;
        const text = document.createElement('p'); text.lang = column.code; text.dir = 'auto'; text.textContent = column.text || '—';
        section.append(label, text); pair.append(section);
      }
      row.append(meta, pair);
    }
    if (follow && list.lastElementChild?.dataset.id !== previousLast) list.scrollTop = list.scrollHeight;
  }
  globalThis.LiveCaptions = { History, columns, languageName, render };
})();
