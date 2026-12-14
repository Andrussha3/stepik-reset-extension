// Stepik Progress Resetter - Content Script (DOM + Turbo API + Floating HUD)

(() => {
  if (window.__STEPIK_PROGRESS_RESETTER_LOADED__) return;
  window.__STEPIK_PROGRESS_RESETTER_LOADED__ = true;

  const NON_QUIZ_BLOCK_NAMES = new Set(['text', 'video']);

  const RETRY_TEXT_MATCHES = new Set([
    'начать сначала',
    'решить снова',
    'решить заново',
    'попробовать снова',
    'solve again',
    'try again',
    'start over'
  ]);

  const NEXT_TEXT_MATCHES = new Set([
    'следующий шаг',
    'next step',
    'следующий урок',
    'next lesson',
    'к следующему уроку'
  ]);

  const CONFIRM_MODAL_TEXT_MATCHES = new Set([
    'начать сначала',
    'подтвердить',
    'да',
    'ok',
    'ок',
    'confirm',
    'yes',
    'start over',
    'solve again'
  ]);

  // Runtime execution controller
  let runToken = 0;
  let localState = null;
  let localSettings = null;
  let isPaused = false;
  let pauseResolvers = [];
  let lessonStepCountCache = new Map();

  // ========================
  // Utility helpers
  // ========================

  function normalizeText(str) {
    return (str || '').replace(/\s+/g, ' ').trim().toLowerCase();
  }

  function sleep(ms, token) {
    return new Promise((resolve) => {
      const start = Date.now();
      const timer = setInterval(() => {
        if (token !== undefined && token !== runToken) {
          clearInterval(timer);
          resolve(false);
          return;
        }
        if (Date.now() - start >= ms) {
          clearInterval(timer);
          resolve(true);
        }
      }, Math.min(100, Math.max(25, ms)));
    });
  }

  async function waitWhilePaused(token) {
    while (isPaused && token === runToken) {
      await new Promise((resolve) => pauseResolvers.push(resolve));
    }
    return token === runToken;
  }

  function releasePauseWaiters() {
    const list = pauseResolvers;
    pauseResolvers = [];
    for (const fn of list) fn();
  }

  function getCookie(name) {
    if (!document.cookie) return null;
    const cookies = document.cookie.split(';');
    for (const raw of cookies) {
      const part = raw.trim();
      if (part.startsWith(name + '=')) {
        return decodeURIComponent(part.slice(name.length + 1));
      }
    }
    return null;
  }

  function parseStepikUrl(urlStr) {
    try {
      const u = new URL(urlStr || window.location.href);
      const path = u.pathname;
      const unitParam = u.searchParams.get('unit');
      const unitId = unitParam && /^\d+$/.test(unitParam) ? Number(unitParam) : null;

      const stepMatch = path.match(/\/lesson\/(\d+)\/step\/(\d+)/);
      if (stepMatch) {
        return {
          pageType: 'step',
          lessonId: Number(stepMatch[1]),
          stepPos: Number(stepMatch[2]),
          unitId,
          courseId: null
        };
      }

      const lessonMatch = path.match(/\/lesson\/(\d+)/);
      if (lessonMatch) {
        return {
          pageType: 'lesson',
          lessonId: Number(lessonMatch[1]),
          stepPos: 1,
          unitId,
          courseId: null
        };
      }

      const courseMatch = path.match(/\/course\/(\d+)/);
      if (courseMatch) {
        return {
          pageType: 'course',
          courseId: Number(courseMatch[1]),
          lessonId: null,
          stepPos: null,
          unitId: null
        };
      }

      return { pageType: 'other', courseId: null, lessonId: null, stepPos: null, unitId: null };
    } catch {
      return { pageType: 'other', courseId: null, lessonId: null, stepPos: null, unitId: null };
    }
  }

  function isElementVisible(el) {
    if (!el || !el.isConnected) return false;
    const style = window.getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden' || parseFloat(style.opacity) === 0) {
      return false;
    }
    const rect = el.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  }

  function isButtonEnabled(el) {
    if (!el) return false;
    if (el.disabled) return false;
    if (el.getAttribute('aria-disabled') === 'true') return false;
    if (el.classList.contains('disabled')) return false;
    return true;
  }

  async function reportUpdate(payload) {
    if (localState) {
      localState = {
        ...localState,
        ...payload,
        logs: payload.log
          ? [...(localState.logs || []).slice(-199), { ts: Date.now(), ...payload.log }]
          : localState.logs
      };
      hud.render(localState, localSettings);
    }
    try {
      const res = await chrome.runtime.sendMessage({
        type: 'CONTENT_UPDATE',
        payload
      });
      if (res?.ok && res.state) {
        localState = res.state;
        hud.render(localState, localSettings);
      }
    } catch (_) {
      // Background might be restarting
    }
  }

  // ========================
  // Stepik API helpers
  // ========================

  async function apiRequest(path, options = {}, retries = 2) {
    const url = path.startsWith('http') ? path : `https://stepik.org/api${path}`;
    for (let attempt = 0; attempt <= retries; attempt++) {
      const res = await fetch(url, {
        credentials: 'include',
        ...options
      });

      if (res.status === 429 && attempt < retries) {
        const retryAfter = Number(res.headers.get('Retry-After')) || 3;
        await sleep(Math.min(retryAfter, 10) * 1000);
        continue;
      }

      let data = null;
      try {
        data = await res.json();
      } catch {
        data = null;
      }

      return { ok: res.ok, status: res.status, data };
    }
    return { ok: false, status: 429, data: null };
  }

  async function apiGetBatched(resource, ids, chunkSize = 50) {
    if (!ids || ids.length === 0) return [];
    const uniqueOrdered = [];
    const seen = new Set();
    for (const id of ids) {
      if (id !== null && id !== undefined && !seen.has(id)) {
        seen.add(id);
        uniqueOrdered.push(id);
      }
    }

    const byId = new Map();
    for (let i = 0; i < uniqueOrdered.length; i += chunkSize) {
      const chunk = uniqueOrdered.slice(i, i + chunkSize);
      const query = chunk.map((id) => `ids[]=${encodeURIComponent(id)}`).join('&');
      const res = await apiRequest(`/${resource}?${query}`);
      if (!res.ok || !res.data) {
        throw new Error(`Ошибка Stepik API /${resource} (HTTP ${res.status})`);
      }
      const items = res.data[resource] || [];
      for (const item of items) {
        byId.set(item.id, item);
      }
    }

    return ids.map((id) => byId.get(id)).filter(Boolean);
  }

  async function checkStepikAuth() {
    try {
      const res = await apiRequest('/stepics/1', {}, 1);
      if (!res.ok || !res.data) {
        return { isLoggedIn: null, userId: null, fullName: '' };
      }
      const user = res.data.users?.[0];
      if (!user || user.is_guest) {
        return { isLoggedIn: false, userId: null, fullName: '' };
      }
      return {
        isLoggedIn: true,
        userId: user.id,
        fullName: user.full_name || user.username || `ID ${user.id}`
      };
    } catch {
      return { isLoggedIn: null, userId: null, fullName: '' };
    }
  }

  async function getLessonStepCount(lessonId) {
    if (!lessonId) return null;
    if (lessonStepCountCache.has(lessonId)) {
      return lessonStepCountCache.get(lessonId);
    }
    try {
      const res = await apiRequest(`/lessons/${lessonId}`, {}, 1);
      const lesson = res.data?.lessons?.[0];
      if (lesson && Array.isArray(lesson.steps)) {
        lessonStepCountCache.set(lessonId, lesson.steps.length);
        return lesson.steps.length;
      }
    } catch (_) {
      // ignore
    }
    return null;
  }

  async function resolveCourseIdFromParsed(parsed) {
    if (parsed.courseId) return parsed.courseId;

    if (parsed.unitId) {
      const uRes = await apiRequest(`/units/${parsed.unitId}`);
      const unit = uRes.data?.units?.[0];
      if (unit?.section) {
        const sRes = await apiRequest(`/sections/${unit.section}`);
        const section = sRes.data?.sections?.[0];
        if (section?.course) return section.course;
      }
    }

    if (parsed.lessonId) {
      const uRes = await apiRequest(`/units?lesson=${parsed.lessonId}`);
      const unit = uRes.data?.units?.[0];
      if (unit?.section) {
        const sRes = await apiRequest(`/sections/${unit.section}`);
        const section = sRes.data?.sections?.[0];
        if (section?.course) return section.course;
      }
    }

    // Fallback: look for course link in DOM
    const courseLink = document.querySelector('a[href*="/course/"]');
    if (courseLink) {
      const m = courseLink.getAttribute('href')?.match(/\/course\/(\d+)/);
      if (m) return Number(m[1]);
    }

    return null;
  }

  async function getFirstStepUrlOfCourse(courseId) {
    const cRes = await apiRequest(`/courses/${courseId}`);
    const course = cRes.data?.courses?.[0];
    if (!course || !course.sections?.length) {
      throw new Error(`Курс #${courseId} не найден или не содержит модулей.`);
    }

    const sections = await apiGetBatched('sections', course.sections);
    for (const sec of sections) {
      if (!sec.units?.length) continue;
      const units = await apiGetBatched('units', sec.units);
      for (const unit of units) {
        if (unit.lesson) {
          return {
            courseTitle: course.title || `Курс #${courseId}`,
            lessonId: unit.lesson,
            unitId: unit.id,
            url: `https://stepik.org/lesson/${unit.lesson}/step/1?unit=${unit.id}`
          };
        }
      }
    }
    throw new Error('В курсе не найдено ни одного урока.');
  }

  async function collectCourseSteps(courseId) {
    const cRes = await apiRequest(`/courses/${courseId}`);
    const course = cRes.data?.courses?.[0];
    if (!course) {
      throw new Error(`Не удалось загрузить курс #${courseId}`);
    }

    const sections = await apiGetBatched('sections', course.sections || []);
    const allUnitIds = [];
    for (const sec of sections) {
      if (Array.isArray(sec.units)) allUnitIds.push(...sec.units);
    }

    const units = await apiGetBatched('units', allUnitIds);
    const lessonIds = units.map((u) => u.lesson).filter(Boolean);
    const lessons = await apiGetBatched('lessons', lessonIds);

    const orderedStepMeta = [];
    const allStepIds = [];
    for (const lesson of lessons) {
      const stepsArr = Array.isArray(lesson.steps) ? lesson.steps : [];
      stepsArr.forEach((stepId, idx) => {
        allStepIds.push(stepId);
        orderedStepMeta.push({
          stepId,
          lessonId: lesson.id,
          lessonTitle: lesson.title || `Урок #${lesson.id}`,
          stepPos: idx + 1
        });
      });
    }

    const steps = await apiGetBatched('steps', allStepIds);
    const stepById = new Map(steps.map((s) => [s.id, s]));

    const items = orderedStepMeta
      .map((meta) => ({
        ...meta,
        step: stepById.get(meta.stepId) || null
      }))
      .filter((item) => item.step !== null);

    return {
      courseTitle: course.title || `Курс #${courseId}`,
      items
    };
  }

  // ========================
  // DOM Mode selectors & helpers
  // ========================

  function isStepLoading() {
    const loaders = document.querySelectorAll(
      '.loader, .spinner, .step-wrapper .loading, .attempt__loading, .ember-view > .loader'
    );
    for (const el of loaders) {
      if (isElementVisible(el)) return true;
    }
    return false;
  }

  function hasAttemptArea() {
    const candidates = document.querySelectorAll(
      '.attempt-wrapper, .attempt, .quiz-plugin, .attempt__actions, .step-wrapper .submissions'
    );
    for (const el of candidates) {
      if (isElementVisible(el)) return true;
    }
    return false;
  }

  function findRetryButton() {
    // 1. Exact selector from the original Selenium script (order-independent CSS classes)
    const exactList = document.querySelectorAll('button.has-icon.attempt-wrapper-button.white');
    for (const btn of exactList) {
      if (isElementVisible(btn) && isButtonEnabled(btn)) return btn;
    }

    // 2. Broader Stepik attempt-wrapper / again-btn selectors
    const classList = document.querySelectorAll('button.attempt-wrapper-button, button.again-btn');
    for (const btn of classList) {
      if (!isElementVisible(btn) || !isButtonEnabled(btn)) continue;
      const txt = normalizeText(btn.textContent);
      if (
        !txt ||
        RETRY_TEXT_MATCHES.has(txt) ||
        txt.includes('начать сначала') ||
        txt.includes('решить снова') ||
        txt.includes('solve again') ||
        txt.includes('try again')
      ) {
        return btn;
      }
    }

    // 3. Fallback by exact button text inside the step/attempt area
    const container =
      document.querySelector('.attempt-wrapper, .step-wrapper, .lesson__step, main') || document.body;
    const buttons = container.querySelectorAll('button');
    for (const btn of buttons) {
      if (!isElementVisible(btn) || !isButtonEnabled(btn)) continue;
      const txt = normalizeText(btn.textContent);
      if (RETRY_TEXT_MATCHES.has(txt)) {
        return btn;
      }
    }

    return null;
  }

  function findConfirmModalButton() {
    const dialogs = document.querySelectorAll(
      '[role="dialog"], .modal-popup, .modal-dialog, .ember-modal-dialog, .stepik-modal'
    );
    for (const dialog of dialogs) {
      if (!isElementVisible(dialog)) continue;
      const btns = dialog.querySelectorAll('button');
      for (const btn of btns) {
        if (!isElementVisible(btn) || !isButtonEnabled(btn)) continue;
        const txt = normalizeText(btn.textContent);
        if (CONFIRM_MODAL_TEXT_MATCHES.has(txt)) {
          return btn;
        }
      }
    }
    return null;
  }

  function findNextStepButton() {
    // 1. Exact pattern from original script: //button/span[text()='Следующий шаг']
    const spans = document.querySelectorAll('button span');
    for (const sp of spans) {
      const txt = normalizeText(sp.textContent);
      if (txt === 'следующий шаг' || txt === 'next step') {
        const btn = sp.closest('button');
        if (btn && isElementVisible(btn) && isButtonEnabled(btn)) {
          return btn;
        }
      }
    }

    // 2. Stepik's canonical next-step button class
    const nextByClass = document.querySelectorAll('button.lesson__next-btn, a.lesson__next-btn');
    for (const el of nextByClass) {
      if (isElementVisible(el) && isButtonEnabled(el)) {
        return el;
      }
    }

    // 3. Fallback by button/link text
    const controls = document.querySelectorAll('button, a.button');
    for (const el of controls) {
      if (!isElementVisible(el) || !isButtonEnabled(el)) continue;
      const txt = normalizeText(el.textContent);
      if (NEXT_TEXT_MATCHES.has(txt)) {
        return el;
      }
    }

    return null;
  }

  async function waitForStepSettled(token, maxWaitMs = 8000) {
    const deadline = Date.now() + maxWaitMs;
    while (Date.now() < deadline) {
      if (token !== runToken) return false;
      const stepRoot = document.querySelector('.step-wrapper, .lesson__step, .step-dynamic-container');
      if (stepRoot && !isStepLoading()) {
        return true;
      }
      await sleep(150, token);
    }
    return token === runToken;
  }

  async function waitForRetryButton(token, timeoutMs) {
    const start = Date.now();
    const theoryFastExitMs = Math.min(850, timeoutMs);

    while (Date.now() - start < timeoutMs) {
      if (token !== runToken) return null;
      const btn = findRetryButton();
      if (btn) return btn;

      // If clearly a pure text/video step with no attempt block and not loading, don't waste full timeout
      if (Date.now() - start >= theoryFastExitMs && !isStepLoading() && !hasAttemptArea()) {
        return null;
      }
      await sleep(150, token);
    }
    return findRetryButton();
  }

  async function waitForNavigationOrChange(prevUrl, token, timeoutMs = 10000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (token !== runToken) return false;
      if (window.location.href !== prevUrl) {
        return true;
      }
      await sleep(120, token);
    }
    return window.location.href !== prevUrl;
  }

  // ========================
  // DOM Mode Main Loop
  // ========================

  async function runDomLoop(token) {
    const settings = localSettings;
    let parsed = parseStepikUrl(window.location.href);

    // Check auth gently (warn if guest, don't crash if API fails)
    const auth = await checkStepikAuth();
    if (auth.isLoggedIn === false) {
      await reportUpdate({
        status: 'error',
        lastMessage: 'Вы не авторизованы на Stepik. Войдите в аккаунт и повторите запуск.',
        log: { level: 'error', text: 'Обнаружен гостевой режим Stepik — требуется вход в аккаунт.' }
      });
      return;
    }

    // If user started on a /course/{id} page or requested course_all before processing any step
    const needJumpToFirstStep =
      parsed.pageType === 'course' ||
      (settings.scope === 'course_all' && (localState.processedSteps || 0) === 0);

    if (needJumpToFirstStep) {
      try {
        await reportUpdate({
          lastMessage: 'Поиск первого шага курса...',
          log: { level: 'info', text: 'Определяем первый урок курса через API Stepik...' }
        });
        const courseId = await resolveCourseIdFromParsed(parsed);
        if (!courseId) {
          throw new Error('Не удалось определить ID курса на этой странице.');
        }
        const first = await getFirstStepUrlOfCourse(courseId);
        const alreadyOnFirstStep =
          parsed.lessonId === first.lessonId && (parsed.stepPos || 1) === 1;

        await reportUpdate({
          courseTitle: first.courseTitle,
          lastMessage: alreadyOnFirstStep
            ? `Старт с первого шага: ${first.courseTitle}`
            : `Переход к первому шагу: ${first.courseTitle}`,
          log: {
            level: 'info',
            text: alreadyOnFirstStep
              ? `Уже на первом шаге курса «${first.courseTitle}»`
              : `Переход на первый шаг курса «${first.courseTitle}»`
          }
        });
        if (!alreadyOnFirstStep) {
          window.location.href = first.url;
          return; // CONTENT_READY will automatically resume after navigation
        }
      } catch (err) {
        if (parsed.pageType === 'course') {
          await reportUpdate({
            status: 'error',
            lastMessage: err.message || 'Не удалось открыть первый шаг курса.',
            log: { level: 'error', text: err.message || 'Ошибка перехода к первому шагу' }
          });
          return;
        }
        // If already on a step page and course_all lookup failed, continue from current step
        await reportUpdate({
          log: { level: 'warn', text: `Не удалось перейти к началу курса (${err.message}). Продолжаем с текущего шага.` }
        });
      }
    }

    parsed = parseStepikUrl(window.location.href);
    if (parsed.pageType !== 'step' && parsed.pageType !== 'lesson') {
      await reportUpdate({
        status: 'error',
        lastMessage: 'Откройте шаг урока (stepik.org/lesson/.../step/...) или страницу курса.',
        log: { level: 'error', text: `Неподходящая страница для DOM-режима: ${window.location.href}` }
      });
      return;
    }

    const maxAttempts = settings.scope === 'limit' ? Math.max(1, Number(settings.maxSteps) || 50) : 9999;

    while (token === runToken) {
      if (!(await waitWhilePaused(token))) return;

      parsed = parseStepikUrl(window.location.href);
      const currentLessonId = parsed.lessonId;
      const currentStepPos = parsed.stepPos;

      // Record starting lesson on first step
      if (!localState.startLessonId && currentLessonId) {
        let totalInLesson = 0;
        if (settings.scope === 'lesson_only') {
          const cnt = await getLessonStepCount(currentLessonId);
          if (cnt) totalInLesson = cnt;
        }
        await reportUpdate({
          startLessonId: currentLessonId,
          currentLessonId,
          currentStepPos,
          currentUrl: window.location.href,
          totalSteps: settings.scope === 'limit' ? maxAttempts : totalInLesson
        });
      } else {
        await reportUpdate({
          currentLessonId,
          currentStepPos,
          currentUrl: window.location.href
        });
      }

      // Stop if lesson_only and we somehow moved into another lesson
      if (
        settings.scope === 'lesson_only' &&
        localState.startLessonId &&
        currentLessonId &&
        currentLessonId !== localState.startLessonId
      ) {
        await reportUpdate({
          status: 'completed',
          lastMessage: `Урок завершён! Сброшено заданий: ${localState.resetCount}`,
          log: {
            level: 'success',
            text: `Переход к новому уроку — остановка (режим «Только текущий урок»). Всего сброшено: ${localState.resetCount}`
          }
        });
        return;
      }

      // Wait for step DOM to settle
      await waitForStepSettled(token, 8000);
      if (!(await waitWhilePaused(token))) return;

      const stepIndex = (localState.processedSteps || 0) + 1;
      const stepLabel = currentLessonId ? `урок #${currentLessonId}, шаг ${currentStepPos}` : `шаг ${stepIndex}`;

      // 1. Try to find and click "Начать сначала"
      const retryBtn = await waitForRetryButton(token, Number(settings.retryButtonTimeoutMs) || 2500);
      if (token !== runToken) return;
      if (!(await waitWhilePaused(token))) return;

      if (retryBtn) {
        try {
          retryBtn.click();
          await sleep(350, token);
          // Check if Stepik opened a confirmation modal
          const confirmBtn = findConfirmModalButton();
          if (confirmBtn) {
            confirmBtn.click();
            await sleep(300, token);
          }

          await reportUpdate({
            processedSteps: stepIndex,
            resetCount: (localState.resetCount || 0) + 1,
            lastMessage: `Сброшен ${stepLabel}`,
            log: { level: 'success', text: `Шаг ${stepIndex} (${stepLabel}): нажата кнопка «Начать сначала»` }
          });
        } catch (err) {
          await reportUpdate({
            processedSteps: stepIndex,
            errorCount: (localState.errorCount || 0) + 1,
            lastMessage: `Ошибка клика на ${stepLabel}`,
            log: { level: 'error', text: `Шаг ${stepIndex} (${stepLabel}): ошибка клика — ${err.message}` }
          });
        }
      } else {
        await reportUpdate({
          processedSteps: stepIndex,
          skippedCount: (localState.skippedCount || 0) + 1,
          lastMessage: `Пропущен ${stepLabel} (теория или уже сброшен)`,
          log: { level: 'info', text: `Шаг ${stepIndex} (${stepLabel}): кнопки «Начать сначала» нет — идём дальше` }
        });
      }

      // Check step limit
      if (stepIndex >= maxAttempts) {
        await reportUpdate({
          status: 'completed',
          lastMessage: `Готово! Достигнут лимит (${maxAttempts}). Сброшено: ${localState.resetCount}`,
          log: {
            level: 'success',
            text: `Достигнут лимит шагов (${maxAttempts}). Всего сброшено заданий: ${localState.resetCount}`
          }
        });
        return;
      }

      // Check end of current lesson in lesson_only mode BEFORE navigating away
      if (settings.scope === 'lesson_only' && currentLessonId) {
        const lessonTotal = await getLessonStepCount(currentLessonId);
        if (lessonTotal && currentStepPos >= lessonTotal) {
          await reportUpdate({
            status: 'completed',
            lastMessage: `Урок завершён! Сброшено заданий: ${localState.resetCount}`,
            log: {
              level: 'success',
              text: `Достигнут последний шаг урока (${currentStepPos}/${lessonTotal}). Всего сброшено: ${localState.resetCount}`
            }
          });
          return;
        }
      }

      // 2. Try to find and click "Следующий шаг" with retry mechanism (default 3 attempts like main.py)
      const maxNextRetries = Math.max(1, Number(settings.nextRetries) || 3);
      let nextClicked = false;

      for (let attempt = 1; attempt <= maxNextRetries; attempt++) {
        if (token !== runToken) return;
        if (!(await waitWhilePaused(token))) return;

        // Wait up to 4s per retry attempt for the Next button to appear
        let nextBtn = null;
        const btnDeadline = Date.now() + 4000;
        while (Date.now() < btnDeadline && token === runToken) {
          nextBtn = findNextStepButton();
          if (nextBtn) break;
          await sleep(200, token);
        }

        if (nextBtn) {
          const prevUrl = window.location.href;
          nextBtn.click();
          const navigated = await waitForNavigationOrChange(prevUrl, token, 10000);
          if (token !== runToken) return;

          if (navigated) {
            nextClicked = true;
            const delay = Math.max(300, Number(settings.stepDelayMs) || 1500);
            await sleep(delay, token);
            break;
          } else {
            await reportUpdate({
              log: {
                level: 'warn',
                text: `Шаг ${stepIndex}: переход после клика «Следующий шаг» задерживается (попытка ${attempt}/${maxNextRetries})...`
              }
            });
            await sleep(1500, token);
          }
        } else {
          await reportUpdate({
            lastMessage: `Ожидание кнопки «Следующий шаг» (${attempt}/${maxNextRetries})...`,
            log: {
              level: 'warn',
              text: `Шаг ${stepIndex}: кнопка «Следующий шаг» не найдена (попытка ${attempt}/${maxNextRetries})...`
            }
          });
          await sleep(2000, token);
        }
      }

      if (!nextClicked) {
        await reportUpdate({
          status: 'completed',
          lastMessage: `Готово! Сброшено заданий: ${localState.resetCount}`,
          log: {
            level: 'success',
            text: `Кнопка «Следующий шаг» не найдена после ${maxNextRetries} попыток — курс завершён! Всего сброшено: ${localState.resetCount}`
          }
        });
        return;
      }
    }
  }

  // ========================
  // Turbo API Mode Main Loop
  // ========================

  async function runApiLoop(token) {
    const settings = localSettings;
    const parsed = parseStepikUrl(window.location.href);

    const auth = await checkStepikAuth();
    if (!auth.isLoggedIn) {
      await reportUpdate({
        status: 'error',
        lastMessage: 'Войдите в аккаунт Stepik для использования Турбо API-режима.',
        log: { level: 'error', text: 'Пользователь не авторизован на Stepik.' }
      });
      return;
    }

    const csrftoken = getCookie('csrftoken');
    if (!csrftoken) {
      await reportUpdate({
        status: 'error',
        lastMessage: 'Не найден CSRF-токен Stepik. Обновите страницу и повторите.',
        log: { level: 'error', text: 'Cookie csrftoken отсутствует — обновите страницу stepik.org.' }
      });
      return;
    }

    await reportUpdate({
      lastMessage: 'Загрузка структуры курса через API Stepik...',
      log: { level: 'info', text: `Авторизован как ${auth.fullName}. Собираем список шагов...` }
    });

    let courseTitle = '';
    let targetItems = [];

    try {
      if (settings.scope === 'lesson_only') {
        if (!parsed.lessonId) {
          throw new Error('Для режима «Только текущий урок» откройте страницу урока (/lesson/...).');
        }
        const lRes = await apiRequest(`/lessons/${parsed.lessonId}`);
        const lesson = lRes.data?.lessons?.[0];
        if (!lesson) throw new Error(`Урок #${parsed.lessonId} не найден.`);
        courseTitle = lesson.title || `Урок #${parsed.lessonId}`;
        const steps = await apiGetBatched('steps', lesson.steps || []);
        const stepById = new Map(steps.map((s) => [s.id, s]));
        targetItems = (lesson.steps || [])
          .map((id, idx) => ({
            stepId: id,
            lessonId: lesson.id,
            lessonTitle: courseTitle,
            stepPos: idx + 1,
            step: stepById.get(id) || null
          }))
          .filter((x) => x.step !== null);
      } else {
        const courseId = await resolveCourseIdFromParsed(parsed);
        if (!courseId) {
          throw new Error('Не удалось определить курс. Откройте страницу курса или урока Stepik.');
        }
        const collected = await collectCourseSteps(courseId);
        courseTitle = collected.courseTitle;
        targetItems = collected.items;

        // Slice from current lesson & step if scope is course_from_here or limit
        if ((settings.scope === 'course_from_here' || settings.scope === 'limit') && parsed.lessonId) {
          const startIdx = targetItems.findIndex(
            (item) => item.lessonId === parsed.lessonId && item.stepPos === (parsed.stepPos || 1)
          );
          if (startIdx >= 0) {
            targetItems = targetItems.slice(startIdx);
          }
        }

        if (settings.scope === 'limit') {
          const maxSteps = Math.max(1, Number(settings.maxSteps) || 50);
          targetItems = targetItems.slice(0, maxSteps);
        }
      }
    } catch (err) {
      await reportUpdate({
        status: 'error',
        lastMessage: err.message || 'Ошибка загрузки структуры курса',
        log: { level: 'error', text: err.message || 'Ошибка Stepik API' }
      });
      return;
    }

    if (token !== runToken) return;

    if (targetItems.length === 0) {
      await reportUpdate({
        status: 'completed',
        courseTitle,
        totalSteps: 0,
        lastMessage: 'Шаги для обработки не найдены.',
        log: { level: 'warn', text: 'Список шагов пуст.' }
      });
      return;
    }

    // Optionally prefetch progresses for all practical steps
    const progressMap = new Map();
    if (settings.apiOnlySolved) {
      const progressIds = targetItems
        .filter((it) => !NON_QUIZ_BLOCK_NAMES.has(it.step.block?.name) && it.step.progress)
        .map((it) => it.step.progress);

      if (progressIds.length > 0) {
        await reportUpdate({
          courseTitle,
          totalSteps: targetItems.length,
          lastMessage: `Проверка прогресса (${progressIds.length} заданий)...`,
          log: { level: 'info', text: `Найдено шагов: ${targetItems.length}. Проверяем прогресс по заданиям...` }
        });
        try {
          const progresses = await apiGetBatched('progresses', progressIds);
          for (const p of progresses) {
            progressMap.set(p.id, p);
          }
        } catch (err) {
          await reportUpdate({
            log: {
              level: 'warn',
              text: `Не удалось загрузить прогрессы (${err.message}) — будут сброшены все практические задания.`
            }
          });
        }
      }
    }

    if (token !== runToken) return;

    await reportUpdate({
      courseTitle,
      totalSteps: targetItems.length,
      lastMessage: `Запуск сброса (${targetItems.length} шагов)...`,
      log: { level: 'info', text: `Курс «${courseTitle}»: всего шагов в очереди — ${targetItems.length}` }
    });

    const delayMs = Math.max(150, Number(settings.apiDelayMs) || 400);

    for (let i = 0; i < targetItems.length; i++) {
      if (token !== runToken) return;
      if (!(await waitWhilePaused(token))) return;

      const item = targetItems[i];
      const step = item.step;
      const blockName = step.block?.name || 'unknown';
      const stepIndex = i + 1;
      const stepLabel = `урок #${item.lessonId}, шаг ${item.stepPos}`;

      // 1. Skip pure theory / video steps
      if (NON_QUIZ_BLOCK_NAMES.has(blockName)) {
        await reportUpdate({
          processedSteps: stepIndex,
          skippedCount: (localState.skippedCount || 0) + 1,
          currentLessonId: item.lessonId,
          currentStepPos: item.stepPos,
          lastMessage: `Пропуск теории (${stepIndex}/${targetItems.length})`
        });
        continue;
      }

      // 2. Skip steps with submission restrictions if safety setting enabled
      if (settings.apiSkipRestricted && step.has_submissions_restrictions) {
        await reportUpdate({
          processedSteps: stepIndex,
          skippedCount: (localState.skippedCount || 0) + 1,
          currentLessonId: item.lessonId,
          currentStepPos: item.stepPos,
          lastMessage: `Пропуск шага с лимитом попыток (${stepLabel})`,
          log: {
            level: 'warn',
            text: `Шаг ${stepIndex} (${stepLabel}, ${blockName}): пропущен — есть ограничение на число попыток`
          }
        });
        continue;
      }

      // 3. If apiOnlySolved enabled and we have progress data, skip unsolved steps
      if (settings.apiOnlySolved && step.progress && progressMap.has(step.progress)) {
        const prog = progressMap.get(step.progress);
        const hasProgress = Boolean(prog?.is_passed || Number(prog?.score) > 0);
        if (!hasProgress) {
          await reportUpdate({
            processedSteps: stepIndex,
            skippedCount: (localState.skippedCount || 0) + 1,
            currentLessonId: item.lessonId,
            currentStepPos: item.stepPos,
            lastMessage: `Пропуск нерешённого (${stepIndex}/${targetItems.length})`
          });
          continue;
        }
      }

      // 4. Create a fresh attempt via POST /api/attempts
      try {
        const res = await apiRequest('/attempts', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-CSRFToken': getCookie('csrftoken') || csrftoken,
            'X-Requested-With': 'XMLHttpRequest'
          },
          body: JSON.stringify({ attempt: { step: step.id } })
        });

        if (res.ok) {
          await reportUpdate({
            processedSteps: stepIndex,
            resetCount: (localState.resetCount || 0) + 1,
            currentLessonId: item.lessonId,
            currentStepPos: item.stepPos,
            lastMessage: `Сброшен ${stepLabel} (${stepIndex}/${targetItems.length})`,
            log: { level: 'success', text: `Шаг ${stepIndex} (${stepLabel}, ${blockName}): новая попытка создана` }
          });
        } else {
          const detail = res.data?.detail || res.data?.attempt?.[0] || `HTTP ${res.status}`;
          await reportUpdate({
            processedSteps: stepIndex,
            errorCount: (localState.errorCount || 0) + 1,
            currentLessonId: item.lessonId,
            currentStepPos: item.stepPos,
            lastMessage: `Ошибка на ${stepLabel}: ${detail}`,
            log: { level: 'error', text: `Шаг ${stepIndex} (${stepLabel}): не удалось сбросить (${detail})` }
          });
        }
      } catch (err) {
        await reportUpdate({
          processedSteps: stepIndex,
          errorCount: (localState.errorCount || 0) + 1,
          currentLessonId: item.lessonId,
          currentStepPos: item.stepPos,
          lastMessage: `Сетевая ошибка на ${stepLabel}`,
          log: { level: 'error', text: `Шаг ${stepIndex} (${stepLabel}): ${err.message}` }
        });
      }

      await sleep(delayMs, token);
    }

    if (token !== runToken) return;

    await reportUpdate({
      status: 'completed',
      lastMessage: `Турбо-сброс завершён! Сброшено: ${localState.resetCount} (обновите страницу)`,
      log: {
        level: 'success',
        text: `Готово! Сброшено заданий: ${localState.resetCount}, пропущено: ${localState.skippedCount}, ошибок: ${localState.errorCount}. Обновите страницу Stepik, чтобы увидеть свежие попытки.`
      }
    });
  }

  // ========================
  // Execution lifecycle
  // ========================

  function startExecution(state, settings) {
    runToken += 1;
    const myToken = runToken;
    localState = state;
    localSettings = settings;
    isPaused = false;
    releasePauseWaiters();
    hud.render(localState, localSettings);

    const runner = settings.mode === 'api' ? runApiLoop : runDomLoop;
    runner(myToken).catch(async (err) => {
      if (myToken !== runToken) return;
      await reportUpdate({
        status: 'error',
        lastMessage: `Критическая ошибка: ${err?.message || err}`,
        log: { level: 'error', text: err?.stack || err?.message || String(err) }
      });
    });
  }

  function pauseExecution(state) {
    isPaused = true;
    if (state) localState = state;
    hud.render(localState, localSettings);
  }

  function resumeExecution(state, settings) {
    if (state) localState = state;
    if (settings) localSettings = settings;
    if (isPaused) {
      isPaused = false;
      releasePauseWaiters();
      hud.render(localState, localSettings);
    } else {
      // Loop wasn't active in this page lifecycle (e.g., after page reload while paused)
      startExecution(localState, localSettings);
    }
  }

  function stopExecution(state) {
    runToken += 1;
    isPaused = false;
    releasePauseWaiters();
    if (state) localState = state;
    hud.render(localState, localSettings);
  }

  // ========================
  // Floating Shadow DOM HUD
  // ========================

  const hud = (() => {
    let host = null;
    let shadow = null;
    let collapsed = false;
    let dismissed = false;

    function ensureMounted() {
      if (host && host.isConnected) return;
      host = document.createElement('div');
      host.id = 'stepik-progress-resetter-hud';
      host.style.cssText = 'position:fixed;right:18px;bottom:18px;z-index:2147483647;font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;';
      shadow = host.attachShadow({ mode: 'open' });
      shadow.innerHTML = `
        <style>
          * { box-sizing: border-box; margin: 0; padding: 0; }
          .card {
            width: 310px;
            background: rgba(18, 22, 29, 0.94);
            color: #f1f5f9;
            border: 1px solid rgba(148, 163, 184, 0.22);
            border-radius: 14px;
            box-shadow: 0 12px 32px rgba(0, 0, 0, 0.42);
            backdrop-filter: blur(10px);
            overflow: hidden;
            font-size: 12.5px;
          }
          .pill {
            display: inline-flex;
            align-items: center;
            gap: 8px;
            padding: 8px 14px;
            background: rgba(18, 22, 29, 0.94);
            color: #f1f5f9;
            border: 1px solid rgba(84, 173, 84, 0.45);
            border-radius: 999px;
            box-shadow: 0 8px 24px rgba(0, 0, 0, 0.36);
            cursor: pointer;
            font-size: 12px;
            font-weight: 600;
          }
          .header {
            display: flex;
            align-items: center;
            justify-content: space-between;
            padding: 10px 12px;
            background: rgba(255, 255, 255, 0.04);
            border-bottom: 1px solid rgba(148, 163, 184, 0.14);
          }
          .title-wrap {
            display: flex;
            align-items: center;
            gap: 8px;
            font-weight: 600;
            font-size: 13px;
          }
          .dot {
            width: 9px;
            height: 9px;
            border-radius: 50%;
            background: #64748b;
            flex-shrink: 0;
          }
          .dot.running { background: #22c55e; box-shadow: 0 0 0 3px rgba(34, 197, 94, 0.25); animation: pulse 1.4s infinite; }
          .dot.paused { background: #f59e0b; }
          .dot.completed { background: #22c55e; }
          .dot.error { background: #ef4444; }
          .dot.stopped { background: #94a3b8; }
          @keyframes pulse {
            0%, 100% { opacity: 1; transform: scale(1); }
            50% { opacity: 0.55; transform: scale(0.88); }
          }
          .badge {
            font-size: 10px;
            font-weight: 700;
            text-transform: uppercase;
            padding: 2px 6px;
            border-radius: 5px;
            background: rgba(84, 173, 84, 0.2);
            color: #86efac;
            letter-spacing: 0.04em;
          }
          .icon-btns {
            display: flex;
            gap: 4px;
          }
          .icon-btn {
            background: transparent;
            border: none;
            color: #94a3b8;
            width: 24px;
            height: 24px;
            border-radius: 6px;
            cursor: pointer;
            font-size: 14px;
            line-height: 1;
            display: inline-flex;
            align-items: center;
            justify-content: center;
          }
          .icon-btn:hover { background: rgba(255, 255, 255, 0.08); color: #fff; }
          .body { padding: 11px 12px; display: flex; flex-direction: column; gap: 9px; }
          .stats {
            display: grid;
            grid-template-columns: repeat(3, 1fr);
            gap: 6px;
          }
          .stat {
            background: rgba(255, 255, 255, 0.04);
            border: 1px solid rgba(148, 163, 184, 0.1);
            border-radius: 8px;
            padding: 6px 8px;
            text-align: center;
          }
          .stat-val { font-size: 16px; font-weight: 700; color: #fff; }
          .stat-val.green { color: #4ade80; }
          .stat-lbl { font-size: 10px; color: #94a3b8; margin-top: 1px; }
          .progress-track {
            width: 100%;
            height: 6px;
            background: rgba(255, 255, 255, 0.08);
            border-radius: 999px;
            overflow: hidden;
          }
          .progress-fill {
            height: 100%;
            background: linear-gradient(90deg, #22c55e, #54ad54);
            border-radius: 999px;
            transition: width 0.25s ease;
          }
          .progress-fill.indeterminate {
            width: 42% !important;
            animation: slide 1.3s ease-in-out infinite;
          }
          @keyframes slide {
            0% { transform: translateX(-110%); }
            100% { transform: translateX(260%); }
          }
          .msg {
            font-size: 11.5px;
            color: #cbd5e1;
            line-height: 1.35;
            white-space: nowrap;
            overflow: hidden;
            text-overflow: ellipsis;
          }
          .actions { display: flex; gap: 7px; }
          .btn {
            flex: 1;
            border: none;
            border-radius: 8px;
            padding: 7px 10px;
            font-size: 12px;
            font-weight: 600;
            cursor: pointer;
            transition: background 0.15s;
          }
          .btn-pause { background: rgba(245, 158, 11, 0.2); color: #fcd34d; }
          .btn-pause:hover { background: rgba(245, 158, 11, 0.32); }
          .btn-resume { background: rgba(34, 197, 94, 0.22); color: #86efac; }
          .btn-resume:hover { background: rgba(34, 197, 94, 0.34); }
          .btn-stop { background: rgba(239, 68, 68, 0.2); color: #fca5a5; }
          .btn-stop:hover { background: rgba(239, 68, 68, 0.32); }
          .btn-reload { background: rgba(34, 197, 94, 0.22); color: #86efac; }
          .btn-reload:hover { background: rgba(34, 197, 94, 0.34); }
        </style>
        <div id="root"></div>
      `;
      document.documentElement.appendChild(host);
    }

    function unmount() {
      if (host && host.isConnected) {
        host.remove();
      }
      host = null;
      shadow = null;
    }

    function escapeHtml(str) {
      return String(str || '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');
    }

    function render(state, settings) {
      if (!state || state.status === 'idle' || settings?.showHud === false) {
        unmount();
        return;
      }

      if (state.status === 'running') {
        dismissed = false;
      }
      if (dismissed) {
        unmount();
        return;
      }

      ensureMounted();
      const root = shadow.getElementById('root');
      if (!root) return;

      const isRunning = state.status === 'running';
      const isPausedState = state.status === 'paused';
      const isDone = state.status === 'completed' || state.status === 'stopped' || state.status === 'error';
      const modeLabel = state.mode === 'api' ? 'API' : 'DOM';

      if (collapsed) {
        root.innerHTML = `
          <div class="pill" id="spr-expand" title="Развернуть виджет">
            <span class="dot ${state.status}"></span>
            <span>Stepik Reset: ${state.resetCount || 0}</span>
            <span class="badge">${modeLabel}</span>
          </div>
        `;
        shadow.getElementById('spr-expand')?.addEventListener('click', () => {
          collapsed = false;
          render(localState, localSettings);
        });
        return;
      }

      const pct =
        state.totalSteps > 0
          ? Math.min(100, Math.round(((state.processedSteps || 0) / state.totalSteps) * 100))
          : 0;
      const showIndeterminate = isRunning && (!state.totalSteps || state.totalSteps <= 0);

      let actionsHtml = '';
      if (isRunning) {
        actionsHtml = `
          <button class="btn btn-pause" id="spr-pause">Пауза</button>
          <button class="btn btn-stop" id="spr-stop">Стоп</button>
        `;
      } else if (isPausedState) {
        actionsHtml = `
          <button class="btn btn-resume" id="spr-resume">Продолжить</button>
          <button class="btn btn-stop" id="spr-stop">Стоп</button>
        `;
      } else if (state.status === 'completed' && state.mode === 'api') {
        actionsHtml = `
          <button class="btn btn-reload" id="spr-reload">Обновить страницу</button>
        `;
      }

      root.innerHTML = `
        <div class="card">
          <div class="header">
            <div class="title-wrap">
              <span class="dot ${state.status}"></span>
              <span>Stepik Resetter</span>
              <span class="badge">${modeLabel}</span>
            </div>
            <div class="icon-btns">
              <button class="icon-btn" id="spr-collapse" title="Свернуть">–</button>
              ${isDone ? '<button class="icon-btn" id="spr-close" title="Закрыть">×</button>' : ''}
            </div>
          </div>
          <div class="body">
            <div class="stats">
              <div class="stat">
                <div class="stat-val green">${state.resetCount || 0}</div>
                <div class="stat-lbl">Сброшено</div>
              </div>
              <div class="stat">
                <div class="stat-val">${state.processedSteps || 0}${state.totalSteps > 0 ? '/' + state.totalSteps : ''}</div>
                <div class="stat-lbl">Пройдено</div>
              </div>
              <div class="stat">
                <div class="stat-val">${state.skippedCount || 0}</div>
                <div class="stat-lbl">Пропущено</div>
              </div>
            </div>
            <div class="progress-track">
              <div class="progress-fill ${showIndeterminate ? 'indeterminate' : ''}" style="width:${showIndeterminate ? 40 : isDone && !state.totalSteps ? 100 : pct}%"></div>
            </div>
            <div class="msg" title="${escapeHtml(state.lastMessage)}">${escapeHtml(state.lastMessage || 'Ожидание...')}</div>
            ${actionsHtml ? `<div class="actions">${actionsHtml}</div>` : ''}
          </div>
        </div>
      `;

      shadow.getElementById('spr-collapse')?.addEventListener('click', () => {
        collapsed = true;
        render(localState, localSettings);
      });
      shadow.getElementById('spr-close')?.addEventListener('click', () => {
        dismissed = true;
        unmount();
      });
      shadow.getElementById('spr-pause')?.addEventListener('click', () => {
        chrome.runtime.sendMessage({ type: 'PAUSE_RESET' }).catch(() => {});
      });
      shadow.getElementById('spr-resume')?.addEventListener('click', () => {
        chrome.runtime.sendMessage({ type: 'RESUME_RESET' }).catch(() => {});
      });
      shadow.getElementById('spr-stop')?.addEventListener('click', () => {
        chrome.runtime.sendMessage({ type: 'STOP_RESET' }).catch(() => {});
      });
      shadow.getElementById('spr-reload')?.addEventListener('click', () => {
        window.location.reload();
      });
    }

    return { render, unmount };
  })();

  // ========================
  // Message listeners
  // ========================

  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    switch (message.type) {
      case 'PING':
        sendResponse({ pong: true });
        return false;

      case 'GET_PAGE_INFO': {
        (async () => {
          const parsed = parseStepikUrl(window.location.href);
          const auth = await checkStepikAuth();
          sendResponse({
            url: window.location.href,
            title: document.title,
            parsed,
            auth,
            hasRetryButton: Boolean(findRetryButton()),
            hasNextButton: Boolean(findNextStepButton())
          });
        })();
        return true;
      }

      case 'CONTENT_START':
        startExecution(message.state, message.settings);
        sendResponse({ ok: true });
        return false;

      case 'CONTENT_PAUSE':
        pauseExecution(message.state);
        sendResponse({ ok: true });
        return false;

      case 'CONTENT_RESUME':
        resumeExecution(message.state, message.settings);
        sendResponse({ ok: true });
        return false;

      case 'CONTENT_STOP':
        stopExecution(message.state);
        sendResponse({ ok: true });
        return false;

      case 'SETTINGS_UPDATED':
        localSettings = message.settings;
        hud.render(localState, localSettings);
        sendResponse({ ok: true });
        return false;

      default:
        return false;
    }
  });

  // Notify background on page load so DOM mode seamlessly survives full page reloads
  chrome.runtime
    .sendMessage({ type: 'CONTENT_READY', url: window.location.href })
    .then((res) => {
      if (!res?.ok) return;
      if (res.shouldResume && res.state && res.settings) {
        startExecution(res.state, res.settings);
      } else if (res.isSameTab && res.state && res.state.status === 'paused') {
        localState = res.state;
        localSettings = res.settings;
        isPaused = true;
        hud.render(localState, localSettings);
      }
    })
    .catch(() => {
      // ignore if extension reloaded
    });
})();
