(() => {
  const names = typeof Intl.DisplayNames === 'function' ? new Intl.DisplayNames(['ko'], { type: 'language' }) : null;
  const overrides = { ns: '북소토어', jv: '자바어', tl: '타갈로그어', ba: '바시키르어', ff: '풀라어', ss: '스와티어' };
  const languageName = code => overrides[code] || names?.of(code) || code;
  const cancelledByList = new WeakMap();
  const eventId = event => event.utteranceId || event.draftId || event.targetId;
  const clean = value => typeof value === 'string' ? value.replace(/\.{2,}|…+/g, '') : '';
  const hasText = value => clean(value).trim().length > 0;
  const isAborted = event => event.type === 'caption:cancel' || event.aborted === true || ['aborted', 'cancelled', 'canceled'].includes(event.status);
  function columns(caption) {
    const source = { code: caption.sourceLang, text: caption.original, role: '원문' };
    const target = { code: caption.targetLang, text: caption.translated, role: '번역' };
    return [source, target];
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
  const displays = new WeakMap();
  const scrolls = new WeakMap();
  function display(list) {
    if (!displays.has(list)) displays.set(list, { items: new Map(), groups: [], initialized: false,
      now: () => globalThis.performance?.now() ?? Date.now(), mergeWindowMs: 1500, minCardIntervalMs: 3000 });
    return displays.get(list);
  }
  function configure(list, options) { Object.assign(display(list), options); }
  function compatible(group, event) {
    return group && group.sourceLang === event.sourceLang && group.targetLang === event.targetLang &&
      (event.revision === undefined || group.revision === undefined || event.revision === group.revision);
  }
  function entryFor(list, event) {
    const state = display(list), key = eventId(event);
    if (isAborted(event)) { cancelDraft(list, event); return null; }
    if (!key || cancelledByList.get(list)?.has(key)) return null;
    if (state.items.has(key)) return state.items.get(key);
    const now = state.now(), active = state.groups.at(-1);
    const withinWindow = state.mergeWindowMs > 0 && active && now - active.completedAt >= 0 && now - active.completedAt <= state.mergeWindowMs;
    const stillSpeaking = active?.entries.some(item => ['draft', 'streaming'].includes(item.phase));
    const paced = active && now - active.createdAt < state.minCardIntervalMs;
    const group = compatible(active, event) && !active.historical &&
      (withinWindow || (state.mergeWindowMs > 0 && stillSpeaking) || paced) ? active : null;
    const entry = { ...event, key, original: '', translated: '', phase: 'draft', group, startedAt: now };
    state.items.set(key, entry); // Empty onset reserves identity/group, but creates no DOM.
    const empty = [...state.items.values()].filter(item => !item.visible);
    if (empty.length > 64) state.items.delete(empty[0].key);
    return entry;
  }
  function showEntry(list, entry) {
    if (!hasText(entry.original) && !hasText(entry.translated)) { if (entry.visible) removeEntry(list, entry); return; }
    const state = display(list);
    if (!entry.group || !state.groups.includes(entry.group)) {
      const active = state.groups.at(-1);
      if (!entry.historical && compatible(active, entry) && !active.historical &&
          state.now() - active.createdAt < state.minCardIntervalMs) entry.group = active;
      else {
        const row = document.createElement('li');
        const meta = document.createElement('div'); meta.className = 'caption-meta';
        const pair = document.createElement('div'); pair.className = `caption-pair${entry.sourceLang !== 'ko' && entry.targetLang !== 'ko' ? ' no-korean' : ''}`;
        for (const column of columns(entry)) {
          const box = document.createElement('div');
          box.className = `caption-column ${column.role === '원문' ? 'source-text' : 'target-text'} ${column.code === 'ko' ? 'korean' : 'foreign'}`;
          const label = document.createElement('div'); label.className = 'caption-language';
          label.textContent = `${languageName(column.code)} · ${column.role}`;
          const text = document.createElement('p'); text.lang = column.code || ''; text.dir = 'auto';
          box.append(label, text); pair.append(box);
        }
        row.append(meta, pair); list.append(row);
        entry.group = { row, entries: [], createdAt: state.now(), completedAt: -Infinity,
          sourceLang: entry.sourceLang, targetLang: entry.targetLang, revision: entry.revision, historical: entry.historical };
        state.groups.push(entry.group);
      }
    }
    entry.visible = true;
    if (!entry.group.entries.includes(entry)) entry.group.entries.push(entry);
    entry.group.entries.sort((a, b) => a.startedAt - b.startedAt);
    paint(entry.group);
    // Bound provisional entries, not just rows (several utterances can share a row).
    const provisional = [...state.items.values()].filter(item => item.visible && item.phase !== 'final');
    while (provisional.length > 32) cancelDraft(list, { utteranceId: provisional.shift().key });
  }
  function paint(group) {
    const entries = group.entries, row = group.row;
    row.dataset.utteranceId = entries[0].key;
    const committed = entries.find(item => item.phase === 'final');
    if (committed) row.dataset.id = committed.id; else delete row.dataset.id;
    row.dataset.phase = entries.every(item => item.phase === 'final') ? 'final' :
      entries.some(item => ['draft', 'streaming'].includes(item.phase)) ? 'draft' : 'patched';
    row.className = `caption-row${row.dataset.phase === 'draft' ? ' caption-draft' : ''}`;
    // One task updates both languages. Each utterance retains its own editable contribution.
    row.querySelector('.source-text p').textContent = entries.map(item => clean(item.original)).filter(hasText).join(' ');
    row.querySelector('.target-text p').textContent = entries.map(item => clean(item.translated)).filter(hasText).join(' ');
    row.querySelector('.caption-meta').textContent = row.dataset.phase === 'draft' ? '● 자막 수신 중' :
      entries.some(item => item.fallback === 'stt') ? '원문만 · 일부 번역을 사용할 수 없습니다' : row.dataset.phase === 'final' ? `확정 · ${entries.length}개 발화` : '● 번역 완료 · 확정 대기';
  }
  function removeEntry(list, entry) {
    const state = display(list); state.items.delete(entry.key);
    if (!entry.visible || !entry.group) return;
    const group = entry.group; group.entries = group.entries.filter(item => item !== entry);
    if (group.entries.length) paint(group);
    else { group.row.remove(); state.groups = state.groups.filter(item => item !== group); }
  }
  function render(list, captions, follow = false) {
    const state = display(list), initial = !state.initialized; state.initialized = true;
    const keys = new Set(captions.map(item => item.utteranceId || `history-${item.id}`));
    for (const item of [...state.items.values()]) if (item.phase === 'final' && !keys.has(item.key)) removeEntry(list, item);
    let previous;
    for (const caption of captions) {
      const key = caption.utteranceId || `history-${caption.id}`;
      let item = state.items.get(key);
      if (!item) {
        item = entryFor(list, { ...caption, utteranceId: key });
        // An explicit host commit is authoritative even after a cancelled preview.
        if (!item) { item = { ...caption, key, startedAt: state.now(), phase: 'draft' }; state.items.set(key, item); }
        if (initial) {
          item.historical = true; item.group = null;
          if (previous && compatible(previous.group, caption) && caption.time - previous.time >= 0 &&
              caption.time - previous.time <= state.mergeWindowMs) item.group = previous.group;
        }
      }
      const firstCompletion = !['final', 'patched'].includes(item.phase);
      Object.assign(item, caption, { phase: 'final' }); showEntry(list, item);
      if (firstCompletion && item.group && !initial) item.group.completedAt = state.now();
      previous = item;
    }
    if (follow) followScroll(list);
  }
  function renderDraft(list, event) {
    const item = entryFor(list, event);
    if (!item || ['patched', 'final'].includes(item.phase)) return;
    if (hasText(event.original)) item.original = clean(event.original);
    if (hasText(event.translated)) item.translated = clean(event.translated);
    showEntry(list, item);
  }
  function appendToken(list, event) {
    const item = entryFor(list, event);
    if (!item || ['patched', 'final'].includes(item.phase)) return;
    item.phase = 'streaming';
    item.rawTranslation = typeof event.replaceText === 'string' ? event.replaceText :
      ((item.rawTranslation || '') + (event.token || '')).slice(0, 8000);
    item.translated = clean(item.rawTranslation).replace(/\.+$/, '').slice(0, 2000);
    showEntry(list, item);
  }
  function patchDraft(list, event) {
    const item = entryFor(list, event);
    if (!item || item.phase === 'final') return false;
    const completed = item.phase === 'patched';
    item.original = clean(event.original);
    item.translated = clean(event.translated ?? event.correctedText);
    item.fallback = event.fallback;
    // A patch is complete for this inference pass, but only the host's caption:final
    // commit may enter persisted history.
    item.phase = 'patched'; showEntry(list, item);
    if (!completed && item.group) item.group.completedAt = display(list).now();
    return true;
  }
  function cancelDraft(list, event) {
    const id = eventId(event);
    if (!id) return;
    let cancelled = cancelledByList.get(list);
    if (!cancelled) { cancelled = new Set(); cancelledByList.set(list, cancelled); }
    cancelled.add(id);
    if (cancelled.size > 500) cancelled.delete(cancelled.values().next().value);
    const item = display(list).items.get(id);
    if (item && item.phase !== 'final') removeEntry(list, item);
  }
  function stopFollowing(list) {
    const state = scrolls.get(list);
    if (state && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(state.frame);
    scrolls.delete(list);
  }
  function clearTransient(list) {
    const state = display(list);
    for (const item of [...state.items.values()]) if (item.phase !== 'final') cancelDraft(list, { utteranceId: item.key });
    for (const group of state.groups) { group.historical = true; group.completedAt = -Infinity; }
    stopFollowing(list);
  }
  function followScroll(list) {
    if (typeof requestAnimationFrame !== 'function' || globalThis.matchMedia?.('(prefers-reduced-motion: reduce)').matches) {
      list.scrollTop = Math.max(0, list.scrollHeight - list.clientHeight); return;
    }
    if (scrolls.has(list)) return; // Coalesce token bursts; do not restart animation.
    const state = { frame: null, last: null }; scrolls.set(list, state);
    const step = now => {
      const target = Math.max(0, list.scrollHeight - list.clientHeight), gap = target - list.scrollTop;
      if (Math.abs(gap) < 1) { list.scrollTop = target; scrolls.delete(list); return; }
      const dt = state.last === null ? 16 : Math.min(32, now - state.last); state.last = now;
      list.scrollTop += Math.sign(gap) * Math.min(48, Math.abs(gap) * (1 - Math.exp(-dt / 100)));
      state.frame = requestAnimationFrame(step);
    };
    state.frame = requestAnimationFrame(step);
  }
  globalThis.LiveCaptions = { History, columns, languageName, render, renderDraft, appendToken, patchDraft,
    cancelDraft, isAborted, configure, clearTransient, followScroll, stopFollowing, isFollowing: list => scrolls.has(list) };
})();
