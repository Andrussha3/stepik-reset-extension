// Stepik Progress Resetter - Popup Controller

const els = {
  statusBadge: document.getElementById('statusBadge'),
  contextTitle: document.getElementById('contextTitle'),
  contextSub: document.getElementById('contextSub'),
  authBadge: document.getElementById('authBadge'),
  contextActions: document.getElementById('contextActions'),
  btnOpenLogin: document.getElementById('btnOpenLogin'),
  btnFocusTab: document.getElementById('btnFocusTab'),
  errorBanner: document.getElementById('errorBanner'),
  configPanel: document.getElementById('configPanel'),
  modeDomBtn: document.getElementById('modeDomBtn'),
  modeApiBtn: document.getElementById('modeApiBtn'),
  modeHint: document.getElementById('modeHint'),
  scopeSelect: document.getElementById('scopeSelect'),
  limitField: document.getElementById('limitField'),
  maxStepsInput: document.getElementById('maxStepsInput'),
  customUrlInput: document.getElementById('customUrlInput'),
  domSettingsGroup: document.getElementById('domSettingsGroup'),
  apiSettingsGroup: document.getElementById('apiSettingsGroup'),
  stepDelayInput: document.getElementById('stepDelayInput'),
  retryTimeoutInput: document.getElementById('retryTimeoutInput'),
  nextRetriesInput: document.getElementById('nextRetriesInput'),
  apiDelayInput: document.getElementById('apiDelayInput'),
  apiOnlySolvedCheck: document.getElementById('apiOnlySolvedCheck'),
  apiSkipRestrictedCheck: document.getElementById('apiSkipRestrictedCheck'),
  showHudCheck: document.getElementById('showHudCheck'),
  btnStart: document.getElementById('btnStart'),
  activeControls: document.getElementById('activeControls'),
  btnPause: document.getElementById('btnPause'),
  btnResume: document.getElementById('btnResume'),
  btnStop: document.getElementById('btnStop'),
  statsPanel: document.getElementById('statsPanel'),
  statsTitle: document.getElementById('statsTitle'),
  btnResetStats: document.getElementById('btnResetStats'),
  progressFill: document.getElementById('progressFill'),
  lastMessage: document.getElementById('lastMessage'),
  statReset: document.getElementById('statReset'),
  statProcessed: document.getElementById('statProcessed'),
  statSkipped: document.getElementById('statSkipped'),
  statErrors: document.getElementById('statErrors'),
  logDetails: document.getElementById('logDetails'),
  logCount: document.getElementById('logCount'),
  logList: document.getElementById('logList'),
  btnCopyLogs: document.getElementById('btnCopyLogs'),
  btnClearLogs: document.getElementById('btnClearLogs')
};

const MODE_HINTS = {
  dom: 'Повторяет работу оригинального скрипта: нажимает «Начать сначала» и «Следующий шаг» на каждом шаге.',
  api: 'Создаёт новые попытки напрямую через Stepik API в текущей сессии браузера — в разы быстрее, без кликов по страницам.'
};

const STATUS_LABELS = {
  idle: 'Готов',
  running: 'Работает',
  paused: 'Пауза',
  completed: 'Завершено',
  stopped: 'Остановлено',
  error: 'Ошибка'
};

let currentState = null;
let currentSettings = null;
let activeTabInfo = null;

function showError(msg) {
  if (!msg) {
    els.errorBanner.classList.add('hidden');
    els.errorBanner.textContent = '';
    return;
  }
  els.errorBanner.textContent = msg;
  els.errorBanner.classList.remove('hidden');
}

function formatTime(ts) {
  const d = new Date(ts);
  const pad = (n) => String(n).padStart(2, '0');
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function sendBg(message) {
  return chrome.runtime.sendMessage(message);
}

function applySettingsToForm(settings) {
  if (!settings) return;
  const mode = settings.mode === 'api' ? 'api' : 'dom';

  els.modeDomBtn.classList.toggle('active', mode === 'dom');
  els.modeApiBtn.classList.toggle('active', mode === 'api');
  els.modeHint.textContent = MODE_HINTS[mode];
  els.domSettingsGroup.classList.toggle('hidden', mode !== 'dom');
  els.apiSettingsGroup.classList.toggle('hidden', mode !== 'api');

  els.scopeSelect.value = settings.scope || 'course_from_here';
  els.limitField.classList.toggle('hidden', els.scopeSelect.value !== 'limit');

  els.maxStepsInput.value = settings.maxSteps ?? 50;
  els.stepDelayInput.value = settings.stepDelayMs ?? 1500;
  els.retryTimeoutInput.value = settings.retryButtonTimeoutMs ?? 2500;
  els.nextRetriesInput.value = settings.nextRetries ?? 3;
  els.apiDelayInput.value = settings.apiDelayMs ?? 400;
  els.apiOnlySolvedCheck.checked = settings.apiOnlySolved !== false;
  els.apiSkipRestrictedCheck.checked = settings.apiSkipRestricted !== false;
  els.showHudCheck.checked = settings.showHud !== false;
}

function readSettingsFromForm() {
  const mode = els.modeApiBtn.classList.contains('active') ? 'api' : 'dom';
  return {
    mode,
    scope: els.scopeSelect.value,
    maxSteps: Math.max(1, Number(els.maxStepsInput.value) || 50),
    stepDelayMs: Math.max(300, Number(els.stepDelayInput.value) || 1500),
    retryButtonTimeoutMs: Math.max(500, Number(els.retryTimeoutInput.value) || 2500),
    nextRetries: Math.max(1, Number(els.nextRetriesInput.value) || 3),
    apiDelayMs: Math.max(150, Number(els.apiDelayInput.value) || 400),
    apiOnlySolved: els.apiOnlySolvedCheck.checked,
    apiSkipRestricted: els.apiSkipRestrictedCheck.checked,
    showHud: els.showHudCheck.checked
  };
}

async function persistFormSettings() {
  const next = readSettingsFromForm();
  currentSettings = next;
  applySettingsToForm(next);
  await sendBg({ type: 'SAVE_SETTINGS', settings: next });
}

function renderTabContext() {
  const tab = activeTabInfo?.tab;
  const pageInfo = activeTabInfo?.pageInfo;

  els.authBadge.className = 'auth-badge hidden';
  els.btnOpenLogin.classList.add('hidden');
  els.btnFocusTab.classList.add('hidden');

  const isActiveElsewhere =
    currentState &&
    (currentState.status === 'running' || currentState.status === 'paused') &&
    currentState.tabId &&
    tab &&
    currentState.tabId !== tab.id;

  if (isActiveElsewhere) {
    els.btnFocusTab.classList.remove('hidden');
  }

  if (!tab || !tab.isStepik) {
    els.contextTitle.textContent = 'Откройте stepik.org или вставьте ссылку';
    els.contextSub.textContent = 'Текущая вкладка не является страницей Stepik';
  } else if (pageInfo?.parsed) {
    const p = pageInfo.parsed;
    if (p.pageType === 'step') {
      els.contextTitle.textContent = `Урок #${p.lessonId} · Шаг ${p.stepPos}`;
    } else if (p.pageType === 'lesson') {
      els.contextTitle.textContent = `Урок #${p.lessonId}`;
    } else if (p.pageType === 'course') {
      els.contextTitle.textContent = `Страница курса #${p.courseId}`;
    } else {
      els.contextTitle.textContent = 'Stepik (откройте урок или курс)';
    }
    els.contextSub.textContent = pageInfo.title || tab.url;

    if (pageInfo.auth?.isLoggedIn === true) {
      els.authBadge.textContent = '✓ Вход выполнен';
      els.authBadge.title = pageInfo.auth.fullName || '';
      els.authBadge.className = 'auth-badge ok';
    } else if (pageInfo.auth?.isLoggedIn === false) {
      els.authBadge.textContent = 'Гость';
      els.authBadge.className = 'auth-badge guest';
      els.btnOpenLogin.classList.remove('hidden');
    }
  } else {
    els.contextTitle.textContent = 'Страница Stepik';
    els.contextSub.textContent = tab.title || tab.url;
  }

  const hasActions =
    !els.btnOpenLogin.classList.contains('hidden') ||
    !els.btnFocusTab.classList.contains('hidden');
  els.contextActions.classList.toggle('hidden', !hasActions);
}

function renderState(state) {
  currentState = state;
  if (!state) return;

  const st = state.status || 'idle';
  const isRunning = st === 'running';
  const isPaused = st === 'paused';
  const isBusy = isRunning || isPaused;

  els.statusBadge.textContent = STATUS_LABELS[st] || st;
  els.statusBadge.className = `status-badge ${st}`;

  els.configPanel.classList.toggle('disabled', isBusy);

  els.btnStart.classList.toggle('hidden', isBusy);
  els.activeControls.classList.toggle('hidden', !isBusy);
  els.btnPause.classList.toggle('hidden', !isRunning);
  els.btnResume.classList.toggle('hidden', !isPaused);

  const hasStats =
    st !== 'idle' ||
    (state.processedSteps || 0) > 0 ||
    (state.resetCount || 0) > 0 ||
    (state.logs && state.logs.length > 0);

  els.statsPanel.classList.toggle('hidden', !hasStats);
  els.btnResetStats.classList.toggle('hidden', isBusy || !hasStats);

  if (hasStats) {
    const modeTag = state.mode === 'api' ? 'Турбо API' : 'Визуальный DOM';
    els.statsTitle.textContent = state.courseTitle
      ? `${state.courseTitle} (${modeTag})`
      : `Прогресс · ${modeTag}`;

    els.statReset.textContent = String(state.resetCount || 0);
    els.statProcessed.textContent =
      state.totalSteps > 0
        ? `${state.processedSteps || 0}/${state.totalSteps}`
        : String(state.processedSteps || 0);
    els.statSkipped.textContent = String(state.skippedCount || 0);
    els.statErrors.textContent = String(state.errorCount || 0);
    els.lastMessage.textContent = state.lastMessage || 'Готово';

    const determinate = state.totalSteps > 0;
    const pct = determinate
      ? Math.min(100, Math.round(((state.processedSteps || 0) / state.totalSteps) * 100))
      : st === 'completed'
        ? 100
        : 0;
    const indeterminate = isRunning && !determinate;

    els.progressFill.classList.toggle('indeterminate', indeterminate);
    els.progressFill.style.width = indeterminate ? '40%' : `${pct}%`;
  }

  renderLogs(state.logs || []);
  renderTabContext();
}

function renderLogs(logs) {
  els.logCount.textContent = `(${logs.length})`;
  if (!logs.length) {
    els.logList.innerHTML = '<div class="log-empty">Записей пока нет</div>';
    return;
  }

  const fragment = document.createDocumentFragment();
  for (const item of logs) {
    const div = document.createElement('div');
    div.className = `log-item ${item.level || 'info'}`;
    const timeSpan = document.createElement('span');
    timeSpan.className = 'log-time';
    timeSpan.textContent = `[${formatTime(item.ts)}]`;
    div.appendChild(timeSpan);
    div.appendChild(document.createTextNode(item.text || ''));
    fragment.appendChild(div);
  }
  els.logList.innerHTML = '';
  els.logList.appendChild(fragment);
  els.logList.scrollTop = els.logList.scrollHeight;
}

// ========================
// Event bindings
// ========================

els.modeDomBtn.addEventListener('click', () => {
  els.modeDomBtn.classList.add('active');
  els.modeApiBtn.classList.remove('active');
  persistFormSettings();
});

els.modeApiBtn.addEventListener('click', () => {
  els.modeApiBtn.classList.add('active');
  els.modeDomBtn.classList.remove('active');
  persistFormSettings();
});

els.scopeSelect.addEventListener('change', () => {
  els.limitField.classList.toggle('hidden', els.scopeSelect.value !== 'limit');
  persistFormSettings();
});

for (const input of [
  els.maxStepsInput,
  els.stepDelayInput,
  els.retryTimeoutInput,
  els.nextRetriesInput,
  els.apiDelayInput,
  els.apiOnlySolvedCheck,
  els.apiSkipRestrictedCheck,
  els.showHudCheck
]) {
  input.addEventListener('change', () => {
    persistFormSettings();
  });
}

els.btnStart.addEventListener('click', async () => {
  showError('');
  const settings = readSettingsFromForm();
  const customUrl = els.customUrlInput.value.trim();

  if (!customUrl && !activeTabInfo?.tab?.isStepik) {
    showError('Откройте страницу курса/урока на stepik.org или вставьте ссылку в поле выше.');
    return;
  }

  els.btnStart.disabled = true;
  els.btnStart.textContent = 'Запуск...';
  try {
    const res = await sendBg({
      type: 'START_RESET',
      tabId: activeTabInfo?.tab?.id,
      customUrl,
      settings
    });
    if (!res?.ok) {
      showError(res?.error || 'Не удалось запустить сброс.');
    } else {
      renderState(res.state);
      els.logDetails.open = true;
    }
  } catch (err) {
    showError(err?.message || 'Ошибка запуска.');
  } finally {
    els.btnStart.disabled = false;
    els.btnStart.textContent = 'Начать сброс';
  }
});

els.btnPause.addEventListener('click', async () => {
  showError('');
  const res = await sendBg({ type: 'PAUSE_RESET' });
  if (res?.ok) renderState(res.state);
});

els.btnResume.addEventListener('click', async () => {
  showError('');
  const res = await sendBg({ type: 'RESUME_RESET' });
  if (!res?.ok) {
    showError(res?.error || 'Не удалось продолжить.');
  } else {
    renderState(res.state);
  }
});

els.btnStop.addEventListener('click', async () => {
  showError('');
  const res = await sendBg({ type: 'STOP_RESET' });
  if (res?.ok) renderState(res.state);
});

els.btnResetStats.addEventListener('click', async () => {
  showError('');
  const res = await sendBg({ type: 'RESET_IDLE' });
  if (res?.ok) renderState(res.state);
});

els.btnOpenLogin.addEventListener('click', () => {
  chrome.tabs.create({ url: 'https://stepik.org/catalog?auth=login' });
});

els.btnFocusTab.addEventListener('click', async () => {
  await sendBg({ type: 'FOCUS_WORK_TAB' });
});

els.btnCopyLogs.addEventListener('click', async (e) => {
  e.preventDefault();
  e.stopPropagation();
  const logs = currentState?.logs || [];
  const text = logs.map((l) => `[${formatTime(l.ts)}] [${l.level}] ${l.text}`).join('\n');
  try {
    await navigator.clipboard.writeText(text);
    const old = els.btnCopyLogs.textContent;
    els.btnCopyLogs.textContent = 'Скопировано!';
    setTimeout(() => {
      els.btnCopyLogs.textContent = old;
    }, 1200);
  } catch (_) {
    // ignore clipboard error
  }
});

els.btnClearLogs.addEventListener('click', async (e) => {
  e.preventDefault();
  e.stopPropagation();
  const res = await sendBg({ type: 'CLEAR_LOGS' });
  if (res?.ok) renderState(res.state);
});

// Live updates from background service worker
chrome.runtime.onMessage.addListener((message) => {
  if (message?.type === 'STATE_UPDATED' && message.state) {
    renderState(message.state);
  }
});

// Initial load
(async function init() {
  try {
    const [stateRes, tabRes] = await Promise.all([
      sendBg({ type: 'GET_STATE' }),
      sendBg({ type: 'GET_ACTIVE_TAB_INFO' })
    ]);

    activeTabInfo = tabRes || null;

    if (stateRes?.ok) {
      currentSettings = stateRes.settings;
      applySettingsToForm(stateRes.settings);
      renderState(stateRes.state);
    } else {
      renderTabContext();
    }
  } catch (err) {
    showError(err?.message || 'Ошибка инициализации расширения.');
  }
})();
