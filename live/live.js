const $ = id => document.getElementById(id);
const labels = { ready: '시작 대기', live: '송출 중', paused: '일시정지', ended: '종료됨' };
const { languageName } = LiveCaptions;
let hostRoom, offline, languages = [], hostHistory = new LiveCaptions.History();
const latencySamples = [];
let participants = [];
const createClientId = () => {
  const uuid = globalThis.crypto?.randomUUID?.();
  if (uuid) return uuid;
  const words = new Uint32Array(4); globalThis.crypto?.getRandomValues?.(words);
  return words.some(Boolean) ? [...words].map(word => word.toString(36)).join('-') : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
};

const message = text => { $('message').textContent = text; $('notice').hidden = !text; };
$('dismissNotice').onclick = () => message('');
document.addEventListener('keydown', event => { if (event.key === 'Escape') message(''); });
const configureLatency = isHost => {
  const show = isHost && matchMedia('(min-width: 768px)').matches;
  $('latencyToggle').hidden = !show; $('latencyOverlay').hidden = true;
};
$('latencyToggle').onclick = () => { const open = $('latencyOverlay').hidden; $('latencyOverlay').hidden = !open; $('latencyToggle').setAttribute('aria-expanded', String(open)); };
function showLatency(telemetry) {
  // Monotonic deltas measured in the same process only. No fabricated one-way network/E2E.
  const total = Math.round(telemetry.serverProcessingMs || 0);
  $('latencyE2e').textContent = `Server ${total}ms`;
  $('latencyStt').textContent = `STT ${Math.round(telemetry.whisperInferenceMs || 0)}ms`;
  $('latencyLlm').textContent = `1차 ${telemetry.fastTranslationMs || 0}ms · Gemini ${telemetry.geminiTtftMs || 0}ms`;
  $('latencyNetwork').textContent = 'Network: 별도 RTT 측정 필요';
  console.log('[LATENCY]', telemetry);
  latencySamples.push(telemetry); if (latencySamples.length > 5) latencySamples.shift();
}
async function api(path, options = {}) {
  const response = await fetch(path, { ...options, headers: { 'Content-Type': 'application/json', ...options.headers } });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || '요청에 실패했습니다.');
  return data;
}
function languageSelection() {
  const source = $('sourceLang').value, target = $('targetLang').value;
  const speech = languages.find(item => item.code === source)?.speechCode;
  $('languageHint').textContent = speech ? '마이크와 텍스트 입력을 지원합니다. 방 생성 후 방향을 바꾸면 송출이 일시정지됩니다.' : '이 시작 언어는 텍스트 전용입니다. 마이크 대신 원문을 입력해 번역하세요.';
  $('applyLanguages').disabled = source === target || hostRoom?.status === 'ended';
  $('create').disabled = source === target;
  $('directionSummary').textContent = hostRoom ? `현재 적용: ${languageName(hostRoom.sourceLang)} → ${languageName(hostRoom.targetLang)}` : '시작·도착 언어를 선택하고 방을 만드세요.';
}
function populateLanguages(config) {
  languages = config.languages;
  const preferred = ['ko', 'id', 'en', 'vi', 'ja', 'zh', 'th', 'ms'];
  const rank = code => preferred.includes(code) ? preferred.indexOf(code) : preferred.length;
  const ordered = [...languages].sort((a, b) => rank(a.code) - rank(b.code) || languageName(a.code).localeCompare(languageName(b.code), 'ko'));
  for (const id of ['sourceLang', 'targetLang']) {
    for (const language of ordered) {
      const option = document.createElement('option'); option.value = language.code;
      option.textContent = `${languageName(language.code)} (${language.code})${id === 'sourceLang' && !language.speechCode ? ' · 텍스트 전용' : ''}`;
      $(id).append(option);
    }
    $(id).onchange = languageSelection;
  }
  $('sourceLang').value = 'ko'; $('targetLang').value = 'id';
  $('directionPanel').hidden = false; languageSelection();
}
function showHistory(prefix, store, state, follow) {
  const captions = store.accept(state);
  LiveCaptions.render($(`${prefix}History`), captions, follow);
  $(`${prefix}HistoryCount`).textContent = `${captions.length}개 · 최근 500개 보관`;
  $(`${prefix}HistoryEmpty`).hidden = $(`${prefix}History`).children.length > 0;
}
function hostState(state) {
  hostRoom = { ...hostRoom, ...state };
  $('hostStatus').textContent = labels[state.status];
  $('start').disabled = state.status === 'live' || state.status === 'ended';
  $('start').textContent = state.status === 'paused' ? '송출 재개' : '송출 시작';
  $('pause').disabled = state.status !== 'live'; $('send').disabled = state.status !== 'live';
  $('end').disabled = state.status === 'ended'; $('newRoom').hidden = state.status !== 'ended';
  $('original').disabled = $('translated').disabled = state.status === 'ended';
  $('originalLabel').textContent = `${languageName(state.sourceLang)} 원문 · 선택`;
  $('translatedLabel').textContent = `${languageName(state.targetLang)} 번역문`;
  $('original').lang = state.sourceLang; $('translated').lang = state.targetLang;
  $('activeDirection').textContent = `음성은 Groq로, 원문과 문맥은 Gemini로 전송합니다. ${languageName(state.sourceLang)} → ${languageName(state.targetLang)}`;
  $('applyLanguages').hidden = false; languageSelection();
  const list = $('hostHistory');
  showHistory('host', hostHistory, state, list.scrollHeight - list.scrollTop - list.clientHeight < 64);
  offline?.update();
}
function participantRoleLabel(role) { return role === 'HOST' ? '진행자' : role === 'ADMIN' ? '관리자' : '청취자'; }
function renderParticipantList(listId, countId, items, changeRole) {
  const list = $(listId); if (!list) return;
  $(countId).textContent = `${items.length}명`;
  list.replaceChildren();
  for (const person of items) {
    const row = document.createElement('li'), name = document.createElement('span'), role = document.createElement('small');
    name.textContent = person.name; role.textContent = participantRoleLabel(person.role); row.append(name, role);
    if (person.role !== 'HOST') { const button = document.createElement('button'); button.type = 'button'; button.className = 'secondary'; button.textContent = person.role === 'ADMIN' ? '관리자 해제' : '관리자 지정'; button.onclick = () => changeRole(person); row.append(button); }
    list.append(row);
  }
}
function renderParticipants(items) {
  participants = items || participants;
  renderParticipantList('participantList', 'participantCount', participants, async person => {
      try { const data = await api(`/api/rooms/${hostRoom.id}/participants/${person.id}`, { method: 'POST', headers: { Authorization: `Bearer ${hostRoom.token}` }, body: JSON.stringify({ admin: person.role !== 'ADMIN' }) }); renderParticipants(data.participants); } catch (error) { message(error.message); }
  });
}
async function refreshParticipants() {
  if (!hostRoom?.token || hostRoom.status === 'ended') return;
  try { const data = await api(`/api/rooms/${hostRoom.id}/participants`, { headers: { Authorization: `Bearer ${hostRoom.token}` } }); renderParticipants(data.participants); } catch {}
}
async function createRoom() {
  $('create').disabled = $('newRoom').disabled = true;
  try {
    const state = await api('/api/rooms', { method: 'POST', body: JSON.stringify({ sourceLang: $('sourceLang').value, targetLang: $('targetLang').value }) });
    hostRoom = state; hostHistory = new LiveCaptions.History(); $('hostHistory').replaceChildren();
    $('setup').hidden = true; $('host').hidden = false;
    $('qr').src = `/api/rooms/${hostRoom.id}/qr`;
    $('viewerLink').href = hostRoom.viewerUrl; $('viewerLink').textContent = hostRoom.viewerUrl;
    $('original').value = $('translated').value = ''; $('sent').textContent = '';
    hostState(hostRoom); message('');
    void refreshParticipants();
  } catch (error) { message(error.message); }
  finally { $('newRoom').disabled = false; languageSelection(); }
}
async function action(action, fields = {}) {
  if (['paused', 'ended', 'languages'].includes(action)) offline?.stop();
  try {
    if (action === 'live') await offline?.prepareContext();
    const state = await api(`/api/rooms/${hostRoom.id}`, { method: 'POST', headers: { Authorization: `Bearer ${hostRoom.token}` }, body: JSON.stringify({ action, expectedRevision: hostRoom.revision, ...fields }) });
    if (action === 'languages') {
      $('sourceLang').value = state.sourceLang; $('targetLang').value = state.targetLang;
      $('original').value = $('translated').value = ''; $('sent').textContent = '';
    }
    hostState(state); message('');
    if (action === 'caption') $('sent').textContent = `전송 완료 · ${new Date(state.caption.time).toLocaleTimeString()}`;
    return true;
  } catch (error) { message(error.message); return false; }
}
$('swapLanguages').onclick = () => { const source = $('sourceLang').value; $('sourceLang').value = $('targetLang').value; $('targetLang').value = source; languageSelection(); };
$('applyLanguages').onclick = async () => {
  const sourceLang = $('sourceLang').value, targetLang = $('targetLang').value;
  for (const id of ['applyLanguages', 'sourceLang', 'targetLang', 'swapLanguages']) $(id).disabled = true;
  const changed = await action('languages', { sourceLang, targetLang });
  for (const id of ['sourceLang', 'targetLang', 'swapLanguages']) $(id).disabled = false;
  languageSelection();
  if (changed) message('새 번역 방향을 적용했습니다. 이전 자막 기록은 유지됩니다. 마이크는 직접 다시 켜세요.');
};
$('create').onclick = $('newRoom').onclick = createRoom;
$('start').onclick = () => action('live'); $('pause').onclick = () => action('paused'); $('end').onclick = () => action('ended');
$('captionForm').onsubmit = async event => { event.preventDefault(); $('send').disabled = true; if (await action('caption', { original: $('original').value, translated: $('translated').value, utteranceId: offline?.selectedUtteranceId })) offline?.sent(); $('send').disabled = hostRoom.status !== 'live'; };
$('copy').onclick = async () => { try { await navigator.clipboard.writeText(hostRoom.viewerUrl); message('접속 주소를 복사했습니다.'); } catch { message('아래 접속 주소를 길게 누르거나 선택해서 복사하세요.'); } };
$('followCaptions').onchange = () => { if ($('followCaptions').checked) LiveCaptions.followScroll($('viewerHistory')); else LiveCaptions.stopFollowing($('viewerHistory')); };
const pauseFollowing = () => { $('followCaptions').checked = false; LiveCaptions.stopFollowing($('viewerHistory')); };
$('viewerHistory').addEventListener('wheel', event => { if (event.deltaY < 0) pauseFollowing(); }, { passive: true });
$('viewerHistory').addEventListener('touchstart', pauseFollowing, { passive: true });
$('viewerHistory').addEventListener('pointerdown', pauseFollowing);
$('viewerHistory').addEventListener('keydown', event => { if (['ArrowUp', 'PageUp', 'Home'].includes(event.key)) pauseFollowing(); });
$('viewerHistory').onscroll = () => { const list = $('viewerHistory'); if (!LiveCaptions.isFollowing(list) && list.scrollHeight - list.scrollTop - list.clientHeight > 64) $('followCaptions').checked = false; };
async function init() {
  const room = new URLSearchParams(location.search).get('room');
  if (room) {
    configureLatency(false);
    $('setup').hidden = true; $('viewer').hidden = false;
    const history = new LiveCaptions.History();
    let participantIdentity, viewerParticipants = [];
    const viewerAdminHeaders = () => participantIdentity ? { 'X-Live-Participant-Id': participantIdentity.id, 'X-Live-Participant-Token': participantIdentity.accessToken } : {};
    const renderViewerParticipants = items => {
      viewerParticipants = items || viewerParticipants;
      if (participantIdentity) {
        const self = viewerParticipants.find(person => person.id === participantIdentity.id);
        if (self) participantIdentity.role = self.role;
      }
      const isAdmin = participantIdentity?.role === 'ADMIN';
      $('viewerParticipantsPanel').hidden = !isAdmin;
      configureLatency(isAdmin);
      if (!isAdmin) return;
      renderParticipantList('viewerParticipantList', 'viewerParticipantCount', viewerParticipants, async person => {
        try {
          const data = await api(`/api/rooms/${encodeURIComponent(room)}/participants/${person.id}`, { method: 'POST', headers: viewerAdminHeaders(), body: JSON.stringify({ admin: person.role !== 'ADMIN' }) });
          renderViewerParticipants(data.participants);
        } catch (error) { message(error.message); }
      });
    };
    const refreshViewerParticipants = async () => {
      if (participantIdentity?.role !== 'ADMIN') return;
      try { const data = await api(`/api/rooms/${encodeURIComponent(room)}/participants`, { headers: viewerAdminHeaders() }); renderViewerParticipants(data.participants); } catch (error) { message(error.message); }
    };
    try {
      const render = state => {
        $('viewerStatus').textContent = labels[state.status];
        showHistory('viewer', history, state, $('followCaptions').checked);
        $('viewerNote').textContent = state.status === 'ended' ? '방이 종료되었습니다. 자막 기록을 계속 읽을 수 있습니다.' : state.status === 'paused' ? '진행자가 송출을 잠시 멈췄습니다.' : `${languageName(state.sourceLang)} → ${languageName(state.targetLang)} · 새 자막은 목록 아래에 추가됩니다.`;
      };
      render(await api(`/api/rooms/${encodeURIComponent(room)}`));
      const participantKey = (() => { try { const key = 'helloworld-live-participant'; let value = localStorage.getItem(key); if (!value) { value = createClientId(); localStorage.setItem(key, value); } return value; } catch { return createClientId(); } })();
      const events = new EventSource(`/api/rooms/${encodeURIComponent(room)}/events?participant=${encodeURIComponent(participantKey)}`);
      let revision = null;
      events.onmessage = event => {
        message(''); const state = JSON.parse(event.data), list = $('viewerHistory');
        if (state.type === 'room:identity') {
          participantIdentity = state.participant;
          try { localStorage.setItem(`helloworld-live-participant-token:${room}`, state.participant.accessToken); } catch {}
          return;
        }
        if (state.type === 'room:participants_updated') { renderViewerParticipants(state.participants); return; }
        if (state.type?.startsWith('caption:') || LiveCaptions.isAborted(state)) {
          if (revision !== null && state.revision !== undefined && state.revision !== revision) return;
          if (LiveCaptions.isAborted(state)) LiveCaptions.cancelDraft(list, state);
          else if (state.type === 'caption:draft') LiveCaptions.renderDraft(list, state);
          else if (state.type === 'caption:stream' || state.type === 'caption:token') LiveCaptions.appendToken(list, state);
          else if (state.type === 'caption:patch') { LiveCaptions.patchDraft(list, state); if (state.telemetry) showLatency(state.telemetry); }
          else if (state.type === 'caption:cancel') LiveCaptions.cancelDraft(list, state);
          else if (state.type === 'caption:final') showHistory('viewer', history, state, $('followCaptions').checked);
          if ($('followCaptions').checked) LiveCaptions.followScroll(list);
          $('viewerHistoryEmpty').hidden = list.children.length > 0;
          return;
        }
        if (revision !== null && revision !== state.revision) {
          LiveCaptions.clearTransient(list);
        }
        revision = state.revision;
        render(state);
        if (state.status === 'ended') events.close();
      };
      events.onerror = () => { $('viewerStatus').textContent = '연결 끊김'; message('연결이 끊겼습니다. 자동으로 다시 연결합니다. 계속 실패하면 진행자에게 새 QR을 요청하세요.'); };
    } catch (error) { $('viewerStatus').textContent = '접속 불가'; message(error.message); }
    return;
  }
  try {
    const config = await api('/api/config'); if (!config.base || !config.languages) throw new Error();
    populateLanguages(config);
    configureLatency(true); window.addEventListener('resize', () => configureLatency(true));
    $('networkHint').textContent = 'QR 접속이 안 되면 같은 Wi-Fi인지, 노트북 방화벽과 공유기의 기기 간 연결 설정을 확인하세요.';
    offline = new LiveOfflineHost({ api, getRoom: () => hostRoom, send: action, message, canRecord: () => Boolean(languages.find(item => item.code === hostRoom?.sourceLang)?.speechCode) });
    offline.refresh(); setInterval(() => offline.refresh(), 5000); setInterval(refreshParticipants, 3000);
  } catch { $('help').hidden = false; }
}
init();
window.addEventListener('beforeunload', event => { if (hostRoom && hostRoom.status !== 'ended') { event.preventDefault(); event.returnValue = ''; } });
