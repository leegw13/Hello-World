import { LANGUAGES, resolveLanguage } from "./config.js";
import { loadLanguageData } from "./services/data-loader.js";
import { createHistory } from "./services/history.js";
import { createTranslator } from "./services/translator.js";
import { KIOSKS } from "./languages/kiosk.js";

const language = resolveLanguage();
const config = LANGUAGES[language];
const languageUx = KIOSKS[language];
const state = { data: null, reverse: false, activeTopic: null, translator: null, history: createHistory(config.historyKey), lastResult: null };
const $ = selector => document.querySelector(selector);
const tabPositions = { basic: 0, talk: 0, translate: 0 };
let activeTab = "basic";
let bigViewTrigger = null;

function syncDisclosureState() {
  document.querySelectorAll(".basic-toggle,.basic-sub-toggle,.question-btn,.choice-btn").forEach((button, index) => {
    const panel = button.nextElementSibling;
    if (!panel) return;
    panel.id ||= `disclosure-${index}`;
    button.setAttribute("aria-controls", panel.id);
    button.setAttribute("aria-expanded", String(button.classList.contains("open")));
  });
}

function escapeHtml(value) {
  return String(value ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function localText(row) {
  return row?.[config.targetKey] || "";
}

function phraseHtml(row, className = "phrase") {
  return `<div class="${className}"><div class="ko">${escapeHtml(row.ko)}</div><div class="${config.targetKey}" lang="${language}">${escapeHtml(localText(row))}</div>${row.pron ? `<div class="pron">${escapeHtml(row.pron)}</div>` : ""}<button class="phrase-expand" type="button" data-phrase-big="${escapeHtml(localText(row))}" data-phrase-sub="${escapeHtml(row.pron || row.ko)}" aria-label="${escapeHtml(row.ko)} 크게 보기">크게 보기 ↗</button></div>`;
}

function renderBasic() {
  const icons = ["👋", "🙏", "🍽️", "☕", "📍", "💬", "🔤"];
  $("#basicList").innerHTML = state.data.basic.map((group, index) => {
    let content = group.subcategories?.length
      ? `<div class="basic-sub-list">${group.subcategories.map((sub, subIndex) => `<div class="basic-subitem"><button class="basic-sub-toggle" data-sub="${index}-${subIndex}" type="button"><span class="basic-sub-title">🔤 ${escapeHtml(sub.title)}</span><span class="basic-count">${sub.phrases.length}</span><span class="basic-sub-arrow">⌄</span></button><div class="basic-sub-panel" data-sub-panel="${index}-${subIndex}"><div class="phrase-list">${sub.phrases.map(row => phraseHtml(row)).join("")}</div></div></div>`).join("")}</div>`
      : `<div class="phrase-list">${(group.phrases || []).map(row => phraseHtml(row)).join("")}</div>`;
    if (index === 2) content = renderKiosk("restaurant", content);
    if (index === 3) content = renderKiosk("cafe", content);
    if (index === 4) content = renderKiosk("location", content);
    const count = group.phrases?.length || group.subcategories?.reduce((sum, sub) => sum + sub.phrases.length, 0) || 0;
    return `<div class="basic-item"><button class="basic-toggle" data-basic="${index}" type="button"><span class="basic-icon">${icons[index] || "💡"}</span><span class="basic-title"><span class="basic-ko">${escapeHtml(group.korean)}</span><span class="basic-id">${escapeHtml(group.local)}</span></span><span class="basic-count">${count}</span><span class="basic-arrow">⌄</span></button><div class="basic-panel" data-basic-panel="${index}">${content}</div></div>`;
  }).join("");
}

function renderKiosk(type, fallbackPhrases) {
  const kiosk = languageUx[type];
  const locationMode = type === "location";
  const icon = type === "restaurant" ? "🍽️" : type === "cafe" ? "☕" : "📍";
  const optionStep = locationMode ? "" : `<div class="kiosk-step"><div class="kiosk-step-label">2. 주문 옵션</div><div class="kiosk-menu">${kiosk.options.map((option, index) => `<button class="kiosk-choice" data-kiosk-option="${type}-${index}" type="button">${escapeHtml(option[0])}</button>`).join("")}</div></div>`;
  return `<div class="basic-kiosk-card" data-kiosk="${type}"><div class="basic-kiosk-title">${icon} ${escapeHtml(kiosk.title)}</div><div class="kiosk-step"><div class="kiosk-step-label">${locationMode ? "장소를 선택하세요" : "1. 메뉴"}</div><div class="kiosk-menu">${kiosk.items.map((item, index) => `<button class="kiosk-choice" data-kiosk-item="${type}-${index}" type="button">${escapeHtml(item[0])}</button>`).join("")}</div></div>${optionStep}<div class="kiosk-sentence-area" data-kiosk-result="${type}"><div class="kiosk-placeholder">${locationMode ? "장소를" : "메뉴와 옵션을"} 선택하면 사용할 표현이 표시됩니다.</div></div></div><div class="basic-extra-title">기본 표현</div>${fallbackPhrases}`;
}

function resetKiosks() {
  document.querySelectorAll("[data-kiosk]").forEach(root => {
    delete root.dataset.item;
    delete root.dataset.option;
    root.querySelectorAll(".kiosk-choice.selected").forEach(button => button.classList.remove("selected"));
    root.querySelectorAll("[data-kiosk-option]").forEach(button => { button.hidden = false; });
    const result = root.querySelector("[data-kiosk-result]");
    const locationMode = root.dataset.kiosk === "location";
    result.innerHTML = `<div class="kiosk-placeholder">${locationMode ? "장소를" : "메뉴와 옵션을"} 선택하면 사용할 표현이 표시됩니다.</div>`;
  });
}

function filterKioskOptions(type, itemIndex) {
  const root = document.querySelector(`[data-kiosk="${type}"]`);
  const category = languageUx[type].items[itemIndex][3];
  if (!category) return;
  root.querySelectorAll("[data-kiosk-option]").forEach((button, optionIndex) => {
    const allowed = languageUx[type].options[optionIndex][3];
    button.hidden = Array.isArray(allowed) && !allowed.includes(category);
  });
  const selected = root.querySelector("[data-kiosk-option].selected");
  if (selected?.hidden) { selected.classList.remove("selected"); delete root.dataset.option; }
}

function updateKiosk(type) {
  const root = document.querySelector(`[data-kiosk="${type}"]`);
  const itemIndex = Number(root.dataset.item);
  const optionIndex = Number(root.dataset.option);
  if (!Number.isInteger(itemIndex)) return;
  const kiosk = languageUx[type];
  if (type === "location") {
    const sentences = kiosk.sentences(kiosk.items[itemIndex]);
    root.querySelector(`[data-kiosk-result="${type}"]`).innerHTML = sentences.map((sentence, index) => `<div class="kiosk-sentence"><div class="kiosk-sentence-label">${index === 0 ? "어디예요?" : "어떻게 가나요?"}</div>${phraseHtml(sentence, "kiosk-phrase")}</div>`).join("");
    return;
  }
  if (!Number.isInteger(optionIndex)) return;
  const sentence = kiosk.sentence(kiosk.items[itemIndex], kiosk.options[optionIndex]);
  root.querySelector(`[data-kiosk-result="${type}"]`).innerHTML = `<div class="kiosk-sentence"><div class="kiosk-sentence-label">이 표현을 보여주거나 읽어주세요</div>${phraseHtml(sentence, "kiosk-phrase")}</div>`;
}

function renderTopics() {
  $("#topicPicker").innerHTML = Object.entries(state.data.topics).map(([key, topic]) => {
    const title = topic.title || key;
    const emoji = title.match(/^\p{Extended_Pictographic}/u)?.[0] || "💬";
    return `<button class="topic" data-topic="${escapeHtml(key)}" type="button"><span class="emoji">${emoji}</span><div class="ko">${escapeHtml(title)}</div><div class="${config.targetKey}">${topic.q?.length || 0}개 질문</div></button>`;
  }).join("");
}

function renderQuestionList(key) {
  const topic = state.data.topics[key];
  state.activeTopic = key;
  $("#topicPicker").hidden = true;
  $("#talk").classList.add("talk-detail");
  $("#talkFlow").innerHTML = `<button class="back" data-action="topics" type="button"><span class="back-arrow">‹</span> 주제 선택</button><div class="section-title"><h2>${escapeHtml(topic.title)}</h2><p>질문을 누르면 답변 예시가 열립니다</p></div><div class="question-btn-list">${topic.q.map((question, index) => `<div class="q-item"><button class="question-btn" data-question="${index}" type="button"><span class="qnum">${index + 1}</span><span class="qtext"><span class="t-${config.targetKey}">${escapeHtml(localText(question))}</span><span class="t-pron">${escapeHtml(question.pron || "")}</span><span class="t-ko">${escapeHtml(question.ko)}</span></span><span class="qtoggle">⌄</span></button><div class="q-panel" data-question-panel="${index}">${renderChoices(question, index)}</div></div>`).join("")}</div>`;
}

function renderChoices(question, questionIndex) {
  return `<div class="choice-label">답변 예시</div><div class="choice-list">${(question.choices || []).map((choice, choiceIndex) => `<div class="choice-item"><button class="choice-btn" data-choice="${questionIndex}-${choiceIndex}" type="button"><span class="ctext"><span class="t-${config.targetKey}">${escapeHtml(localText(choice))}</span><span class="t-pron">${escapeHtml(choice.pron || "")}</span><span class="t-ko">${escapeHtml(choice.ko)}</span></span><span class="ctoggle">⌄</span></button><div class="followup-list" data-followups="${questionIndex}-${choiceIndex}"><div class="fl-label">이어지는 질문</div>${(choice.followups || []).map((item, index) => `<div class="followup-item"><div class="fnum">${index + 1}</div><span class="t-${config.targetKey}">${escapeHtml(localText(item))}</span><span class="t-pron">${escapeHtml(item.pron || "")}</span><span class="t-ko">${escapeHtml(item.ko)}</span></div>`).join("")}</div></div>`).join("")}</div>`;
}

function showTab(tab) {
  tabPositions[activeTab] = window.scrollY;
  activeTab = tab;
  for (const section of document.querySelectorAll("main > .screen")) section.hidden = section.id !== tab;
  for (const button of document.querySelectorAll("[data-tab]")) {
    const selected = button.dataset.tab === tab;
    button.classList.toggle("active", selected);
    if (selected) button.setAttribute("aria-current", "page");
    else button.removeAttribute("aria-current");
  }
  scrollTo({ top: tabPositions[tab], behavior: "instant" });
}

function closeAllAccordions(exceptButton = null, exceptPanel = null) {
  const scope = exceptButton?.closest('.screen') || document;
  for (const button of scope.querySelectorAll(".basic-toggle.open,.basic-sub-toggle.open,.question-btn.open,.choice-btn.open")) {
    if (button !== exceptButton) button.classList.remove("open");
  }
  for (const panel of scope.querySelectorAll(".basic-panel.open,.basic-sub-panel.open,.q-panel.open,.followup-list.open")) {
    if (panel !== exceptPanel) panel.classList.remove("open");
  }
}

function resetTopics() {
  state.activeTopic = null;
  $("#topicPicker").hidden = false;
  $("#talkFlow").innerHTML = "";
  $("#talk").classList.remove("talk-detail");
}

function togglePair(button, panel) {
  const open = !button.classList.contains("open");
  if (button.classList.contains("basic-toggle")) {
    closeAllAccordions(button, panel);
  } else if (button.classList.contains("basic-sub-toggle")) {
    const parent = button.closest(".basic-sub-list");
    parent.querySelectorAll(".basic-sub-toggle.open").forEach(item => { if (item !== button) item.classList.remove("open"); });
    parent.querySelectorAll(".basic-sub-panel.open").forEach(item => { if (item !== panel) item.classList.remove("open"); });
  } else if (button.classList.contains("question-btn")) {
    const parent = button.closest(".question-btn-list");
    parent.querySelectorAll(".question-btn.open,.choice-btn.open").forEach(item => { if (item !== button) item.classList.remove("open"); });
    parent.querySelectorAll(".q-panel.open,.followup-list.open").forEach(item => { if (item !== panel) item.classList.remove("open"); });
  } else if (button.classList.contains("choice-btn")) {
    const parent = button.closest(".choice-list");
    parent.querySelectorAll(".choice-btn.open").forEach(item => { if (item !== button) item.classList.remove("open"); });
    parent.querySelectorAll(".followup-list.open").forEach(item => { if (item !== panel) item.classList.remove("open"); });
  }
  button.classList.toggle("open", open);
  panel?.classList.toggle("open", open);
  syncDisclosureState();
}

function updateDirection() {
  $("#dirFrom").textContent = state.reverse ? `${config.flag} ${config.label}` : "🇰🇷 한국어";
  $("#dirTo").textContent = state.reverse ? "🇰🇷 한국어" : `${config.flag} ${config.label}`;
}

function renderResult(input, result) {
  state.lastResult = { input, ...result };
  const tag = result.provider === "offline" ? "오프라인 문구" : "온라인 번역";
  const tagClass = result.provider === "offline" ? "tag-offline" : "tag-online";
  $("#trResult").innerHTML = `<div class="result-card"><span class="result-tag ${tagClass}">${tag}</span><div class="result-src">${escapeHtml(input)}</div><button class="result-main" data-show-big type="button" aria-label="번역 결과 크게 보기">${escapeHtml(result.output)}</button>${result.pronunciation ? `<div class="result-pron">${escapeHtml(result.pronunciation)}</div>` : ""}<div class="result-actions"><button class="res-btn primary" data-copy="${escapeHtml(result.output)}" type="button">복사</button><button class="res-btn" data-fill="${escapeHtml(result.output)}" type="button">다시 사용</button></div><div class="result-big-hint">번역 문장을 누르면 크게 볼 수 있습니다.</div></div>`;
}

function openBigView(output = state.lastResult?.output, subtitle = state.lastResult?.pronunciation || state.lastResult?.input) {
  if (!output) return;
  bigViewTrigger = document.activeElement;
  $("#bigText").textContent = output;
  $("#bigText").lang = state.reverse && bigViewTrigger?.hasAttribute("data-show-big") ? "ko" : language;
  $("#bigSub").textContent = subtitle || "";
  $("#bigView").hidden = false;
  document.body.classList.add("big-view-open");
  $("#app").inert = true;
  $(".bottom-nav").inert = true;
  $(".big-content").scrollTop = 0;
  $("[data-close-big]").focus();
}

function closeBigView() {
  $("#bigView").hidden = true;
  document.body.classList.remove("big-view-open");
  $("#app").inert = false;
  $(".bottom-nav").inert = false;
  bigViewTrigger?.focus({ preventScroll: true });
}

function renderHistory() {
  const entries = state.history.all();
  $("#trHistoryWrap").hidden = entries.length === 0;
  $("#trHistory").innerHTML = entries.map((entry, index) => `<button class="hist-item" data-history="${index}" type="button"><div class="h-out">${escapeHtml(entry.output)}</div><div class="h-in">${escapeHtml(entry.input)}</div></button>`).join("");
}

async function runTranslate() {
  const input = $("#srcText").value.trim();
  if (!input) return;
  const button = $("#translateBtn");
  button.disabled = true;
  button.textContent = "번역 중…";
  try {
    const result = await state.translator.translate(input, state.reverse);
    renderResult(input, result);
    state.history.add({ input, output: result.output, pronunciation: result.pronunciation, direction: state.reverse ? "reverse" : "forward" });
    renderHistory();
  } catch (error) {
    $("#trResult").innerHTML = `<div class="result-card"><span class="result-tag tag-error">번역 실패</span><div class="result-main">${escapeHtml(error.message)}</div></div>`;
  } finally {
    button.disabled = false;
    button.textContent = "번역하기";
  }
}

function bindEvents() {
  document.addEventListener("click", async event => {
    const target = event.target.closest("button");
    if (!target) return;
    if (target.dataset.tab) return showTab(target.dataset.tab);
    if (target.dataset.basic) { resetKiosks(); return togglePair(target, document.querySelector(`[data-basic-panel="${target.dataset.basic}"]`)); }
    if (target.dataset.sub) return togglePair(target, document.querySelector(`[data-sub-panel="${target.dataset.sub}"]`));
    if (target.dataset.topic) { renderQuestionList(target.dataset.topic); syncDisclosureState(); $("[data-action='topics']").focus(); return; }
    if (target.dataset.action === "topics") {
      const previous = state.activeTopic;
      resetTopics();
      [...document.querySelectorAll('[data-topic]')].find(button => button.dataset.topic === previous)?.focus();
      return;
    }
    if (target.dataset.question) return togglePair(target, document.querySelector(`[data-question-panel="${target.dataset.question}"]`));
    if (target.dataset.choice) return togglePair(target, document.querySelector(`[data-followups="${target.dataset.choice}"]`));
    if (target.hasAttribute("data-show-big")) { openBigView(); return; }
    if (target.hasAttribute("data-phrase-big")) { openBigView(target.dataset.phraseBig, target.dataset.phraseSub); return; }
    if (target.hasAttribute("data-close-big")) { closeBigView(); return; }
    if (target.dataset.kioskItem) {
      const [type, index] = target.dataset.kioskItem.split("-");
      const root = document.querySelector(`[data-kiosk="${type}"]`);
      root.dataset.item = index;
      root.querySelectorAll("[data-kiosk-item]").forEach(button => button.classList.toggle("selected", button === target));
      filterKioskOptions(type, Number(index));
      updateKiosk(type);
      return;
    }
    if (target.dataset.kioskOption) {
      const [type, index] = target.dataset.kioskOption.split("-");
      const root = document.querySelector(`[data-kiosk="${type}"]`);
      root.dataset.option = index;
      root.querySelectorAll("[data-kiosk-option]").forEach(button => button.classList.toggle("selected", button === target));
      updateKiosk(type);
      return;
    }
    if (target.id === "swapBtn") { state.reverse = !state.reverse; updateDirection(); return; }
    if (target.id === "translateBtn") return runTranslate();
    if (target.id === "clearBtn") { $("#srcText").value = ""; $("#trResult").innerHTML = ""; $("#charCount").textContent = "0자"; return; }
    if (target.id === "historyClear") { state.history.clear(); renderHistory(); return; }
    if (target.dataset.copy) { await navigator.clipboard.writeText(target.dataset.copy); target.textContent = "복사됨"; return; }
    if (target.dataset.fill) { $("#srcText").value = target.dataset.fill; $("#charCount").textContent = `${target.dataset.fill.length}자`; return; }
    if (target.dataset.history) { const item = state.history.all()[Number(target.dataset.history)]; $("#srcText").value = item.input; $("#charCount").textContent = `${item.input.length}자`; }
  });
  $("#srcText").addEventListener("input", event => { $("#charCount").textContent = `${event.target.value.length}자`; });
  $("#srcText").addEventListener("keydown", event => { if (event.key === "Enter" && !event.shiftKey && !event.isComposing) { event.preventDefault(); runTranslate(); } });
  $("#bigView").addEventListener("click", event => { if (event.target === $("#bigView")) closeBigView(); });
  document.addEventListener("keydown", event => {
    if ($("#bigView").hidden) return;
    if (event.key === "Escape") closeBigView();
    if (event.key === "Tab") {
      const content = $(".big-content"), close = $("[data-close-big]");
      if (event.shiftKey && document.activeElement === content) { event.preventDefault(); close.focus(); }
      else if (!event.shiftKey && document.activeElement === close) { event.preventDefault(); content.focus(); }
    }
  });
}

async function start() {
  try {
    state.data = await loadLanguageData(config);
    state.translator = createTranslator(state.data, config);
    document.title = `${config.title} · HelloWorld`;
    $("#appTitle").textContent = config.title;
    $("#appSubtitle").textContent = config.subtitle;
    $("#guideLanguage").textContent = config.label;
    renderBasic();
    syncDisclosureState();
    renderTopics();
    updateDirection();
    renderHistory();
    bindEvents();
    $("#app").setAttribute("aria-busy", "false");
    if ("serviceWorker" in navigator) navigator.serviceWorker.register("./sw.js");
  } catch (error) {
    $("#appSubtitle").textContent = error.message;
    $("#app").setAttribute("aria-busy", "false");
  }
}

start();
