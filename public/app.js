import { CONFIG } from './config.js';
import { TOPIC_ORDER } from './data/questions.js';
import {
  startQuiz,
  resumeQuiz,
  answerQuiz,
  finishQuiz as finishQuizSession,
  syncIntegrity as syncIntegrityState,
} from './engine.js';

const STORAGE_KEY = 'haycode-community:active-quiz:v2';
const LEGACY_STORAGE_KEY = 'haycode-community:active-quiz:v1';
const LETTERS = ['A', 'B', 'C', 'D', 'E', 'F'];
const VIOLATION_COOLDOWN_MS = 1800;
const VIOLATION_GRACE_MS = 2200;

const el = {
  screens: Array.from(document.querySelectorAll('.screen')),
  startForm: document.querySelector('#start-form'),
  username: document.querySelector('#username'),
  startError: document.querySelector('#start-error'),
  startBtn: document.querySelector('#start-btn'),
  quizUsername: document.querySelector('#quiz-username'),
  questionCounter: document.querySelector('#question-counter'),
  questionTopic: document.querySelector('#question-topic'),
  timer: document.querySelector('#timer'),
  timerValue: document.querySelector('#timer-value'),
  integrityBadge: document.querySelector('#integrity-badge'),
  progressTrack: document.querySelector('#progress-track'),
  progressBar: document.querySelector('#progress-bar'),
  questionText: document.querySelector('#question-text'),
  options: document.querySelector('#options'),
  quizError: document.querySelector('#quiz-error'),
  nextBtn: document.querySelector('#next-btn'),
  scoreRing: document.querySelector('#score-ring'),
  scorePercent: document.querySelector('#score-percent'),
  scoreRatio: document.querySelector('#score-ratio'),
  resultBadge: document.querySelector('#result-badge'),
  resultTitle: document.querySelector('#result-title'),
  resultText: document.querySelector('#result-text'),
  resultMeta: document.querySelector('#result-meta'),
  resultThreshold: document.querySelector('#result-threshold'),
  resultCodeBox: document.querySelector('#result-code-box'),
  resultCode: document.querySelector('#result-code'),
  copyResultBtn: document.querySelector('#copy-result-btn'),
  telegramShare: document.querySelector('#telegram-share'),
  breakdown: document.querySelector('#breakdown'),
  restartBtn: document.querySelector('#restart-btn'),
  statQuestions: document.querySelector('#stat-questions'),
  statMinutes: document.querySelector('#stat-minutes'),
  statThreshold: document.querySelector('#stat-threshold'),
  statTopics: document.querySelector('#stat-topics'),
  ruleAttempts: document.querySelector('#rule-attempts'),
  ruleIntegrity: document.querySelector('#rule-integrity'),
  integrityOverlay: document.querySelector('#integrity-overlay'),
  integrityTitle: document.querySelector('#integrity-title'),
  integrityText: document.querySelector('#integrity-text'),
  integrityAction: document.querySelector('#integrity-action'),
  stampYear: document.querySelector('.start-card-stamp'),
};

const state = {
  quiz: null,
  selectedOptionId: undefined,
  timerId: null,
  submitting: false,
  quizActive: false,
  integrityViolations: 0,
  integrityMax: CONFIG.maxIntegrityViolations,
  lastViolationAt: 0,
  violationGraceUntil: 0,
};

function setScreen(name) {
  for (const screen of el.screens) {
    screen.classList.toggle('is-active', screen.id === `screen-${name}`);
  }
  window.scrollTo({ top: 0, behavior: 'smooth' });
}

function formatTime(milliseconds) {
  const totalSeconds = Math.max(0, Math.ceil(milliseconds / 1000));
  const minutes = String(Math.floor(totalSeconds / 60)).padStart(2, '0');
  const seconds = String(totalSeconds % 60).padStart(2, '0');
  return `${minutes}:${seconds}`;
}

function formatDateTime(value) {
  if (!value) return '';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  return new Intl.DateTimeFormat('hy-AM', { dateStyle: 'short', timeStyle: 'short' }).format(date);
}

function attemptsLabel() {
  return 'փորձ';
}

function sanitizeUsername(raw) {
  return raw
    .trim()
    .replace(/^https?:\/\/(?:www\.)?(?:t\.me|telegram\.me)\//i, '')
    .replace(/^@/, '')
    .replace(/\/+$/, '')
    .trim();
}

function isValidUsername(value) {
  return /^[a-zA-Z][a-zA-Z0-9_]{4,31}$/.test(value);
}

function humanError(error) {
  if (error instanceof TypeError) {
    return 'Չհաջողվեց կապվել սերվերի հետ։ Ստուգիր կապը և փորձիր նորից։';
  }
  return error?.message || 'Ինչ-որ բան սխալ գնաց։ Փորձիր նորից։';
}

function showStartError(message) {
  el.startError.textContent = message;
  el.startError.hidden = false;
}

function clearStartError() {
  el.startError.textContent = '';
  el.startError.hidden = true;
}

function showQuizError(message) {
  el.quizError.textContent = message;
  el.quizError.hidden = false;
}

function clearQuizError() {
  el.quizError.textContent = '';
  el.quizError.hidden = true;
}

function setButtonLabel(button, label) {
  const span = button.querySelector('span');
  if (span) span.textContent = label;
}

function setStartBusy(busy) {
  el.startBtn.disabled = busy;
  setButtonLabel(el.startBtn, busy ? 'Պատրաստում եմ թեստը...' : 'Սկսել թեստը');
}

function persistSession() {
  if (!state.quiz) return;

  try {
    localStorage.setItem(
      STORAGE_KEY,
      JSON.stringify({
        quizId: state.quiz.quizId,
        username: state.quiz.username,
        deadline: state.quiz.deadline,
        integrityViolations: state.integrityViolations,
      }),
    );
  } catch {
    return;
  }
}

function readPersistedSession() {
  let raw;
  try {
    raw = localStorage.getItem(STORAGE_KEY);
  } catch {
    return null;
  }

  if (!raw) return null;

  try {
    const saved = JSON.parse(raw);
    if (!saved || typeof saved.quizId !== 'string' || !saved.quizId) return null;
    return saved;
  } catch {
    return null;
  }
}

function clearPersisted() {
  try {
    localStorage.removeItem(STORAGE_KEY);
    localStorage.removeItem(LEGACY_STORAGE_KEY);
  } catch {
    return;
  }
}

function updateIntegrityDisplay() {
  const count = state.integrityViolations;
  const max = state.integrityMax;
  el.integrityBadge.hidden = false;
  el.integrityBadge.textContent = `Խախտումներ՝ ${count} / ${max}`;
  el.integrityBadge.classList.toggle('is-warn', count > 0 && count < max);
  el.integrityBadge.classList.toggle('is-danger', count >= max);
}

function hideIntegrityOverlay() {
  el.integrityOverlay.hidden = true;
  el.integrityOverlay.classList.remove('is-danger');
}

function showIntegrityOverlay(mode) {
  const count = state.integrityViolations;
  const max = state.integrityMax;

  el.integrityOverlay.hidden = false;
  el.integrityOverlay.classList.toggle('is-danger', mode === 'disqualified');

  if (mode === 'resume') {
    el.integrityTitle.textContent = 'Շարունակենք թեստը';
    el.integrityText.textContent =
      'Թեստը վերսկսվել է։ Սեղմիր «Շարունակել», որպեսզի վերադառնաս լիաէկրան ռեժիմին և շարունակես պատասխանել։';
    el.integrityAction.textContent = 'Շարունակել';
    return;
  }

  if (mode === 'disqualified') {
    el.integrityTitle.textContent = 'Թեստը չեղարկված է';
    el.integrityText.textContent = `Գրանցվել է ${count} խախտում (${count}/${max})։ Արդյունքը չի գնահատվի։ Սեղմիր կոճակը՝ արդյունքը տեսնելու համար։`;
    el.integrityAction.textContent = 'Տեսնել արդյունքը';
    return;
  }

  el.integrityTitle.textContent = 'Գրանցվել է խախտում';
  el.integrityText.textContent = `Թեստի ընթացքում արգելված է փոխել պատուհանը, օգտվել պատճենումից կամ բացել developer tools-ը։ Խախտումներ՝ ${count}/${max}։ Եվս ${
    Math.max(max - count, 0) === 1 ? 'մեկ խախտումից' : `${Math.max(max - count, 0)} խախտումից`
  } հետո արդյունքը կչեղարկվի։`;
  el.integrityAction.textContent = 'Շարունակել';
}

function requestQuizFullscreen() {
  if (!document.fullscreenElement && document.documentElement.requestFullscreen) {
    return document.documentElement.requestFullscreen({ navigationUI: 'hide' }).catch(() => false);
  }
  return Promise.resolve(Boolean(document.fullscreenElement));
}

function exitQuizFullscreen() {
  if (document.fullscreenElement) {
    document.exitFullscreen().catch(() => {});
  }
}

function syncIntegrity() {
  if (!state.quiz) return;
  syncIntegrityState(state.quiz.quizId, state.integrityViolations);
}

function recordViolation() {
  if (!state.quizActive) return;

  const now = Date.now();
  if (now < state.violationGraceUntil) return;
  if (now - state.lastViolationAt < VIOLATION_COOLDOWN_MS) return;

  state.lastViolationAt = now;
  state.integrityViolations += 1;
  updateIntegrityDisplay();
  persistSession();
  syncIntegrity();

  const disqualified = state.integrityViolations >= state.integrityMax;
  showIntegrityOverlay(disqualified ? 'disqualified' : 'violation');

  if (disqualified) {
    window.setTimeout(() => {
      if (state.quizActive && state.integrityViolations >= state.integrityMax) finishQuiz(true);
    }, 900);
  }
}

function startTimer(deadlineValue) {
  stopTimer();
  const deadline = new Date(deadlineValue).getTime();

  if (!Number.isFinite(deadline)) {
    el.timerValue.textContent = '--:--';
    return;
  }

  const tick = () => {
    const left = deadline - Date.now();
    el.timerValue.textContent = formatTime(left);
    el.timer.classList.toggle('is-low', left <= 120_000);

    if (left <= 0) {
      stopTimer();
      el.timerValue.textContent = '00:00';
      finishQuiz(true);
    }
  };

  tick();
  state.timerId = window.setInterval(tick, 1000);
}

function stopTimer() {
  if (state.timerId) {
    window.clearInterval(state.timerId);
    state.timerId = null;
  }
}

function syncQuizControls() {
  if (!state.quiz) return;

  const isLast = state.quiz.index >= state.quiz.total - 1;
  el.nextBtn.disabled = state.submitting || state.selectedOptionId === undefined;
  setButtonLabel(
    el.nextBtn,
    state.submitting ? 'Ուղարկում եմ...' : isLast ? 'Ավարտել թեստը' : 'Առաջ',
  );

  for (const button of el.options.querySelectorAll('.option')) {
    button.disabled = state.submitting;
  }
}

function renderQuestion() {
  if (!state.quiz || !state.quiz.question) return;

  const { total, index, question } = state.quiz;
  const topic = state.quiz.topics.find((item) => item.id === question.topic);
  const selected = state.selectedOptionId;

  el.questionCounter.textContent = `Հարց ${index + 1} / ${total}`;
  el.questionTopic.textContent = topic?.label || question.topic;
  el.questionText.textContent = question.question;

  const progress = Math.round(((index + 1) / total) * 100);
  el.progressBar.style.width = `${progress}%`;
  el.progressTrack.setAttribute('aria-valuenow', String(progress));

  el.options.replaceChildren();
  question.options.forEach((option, optionIndex) => {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'option';
    button.dataset.optionId = String(option.id);
    button.setAttribute('aria-pressed', String(selected === option.id));
    if (selected === option.id) button.classList.add('is-selected');

    const key = document.createElement('span');
    key.className = 'option-key';
    key.textContent = LETTERS[optionIndex] || String(optionIndex + 1);

    const text = document.createElement('span');
    text.className = 'option-text';
    text.textContent = option.text;

    button.append(key, text);
    button.addEventListener('click', () => selectOption(option.id));
    el.options.append(button);
  });

  clearQuizError();
  syncQuizControls();
}

function selectOption(optionId) {
  if (!state.quiz || state.submitting) return;

  state.selectedOptionId = optionId;

  for (const button of el.options.querySelectorAll('.option')) {
    const isSelected = Number(button.dataset.optionId) === optionId;
    button.classList.toggle('is-selected', isSelected);
    button.setAttribute('aria-pressed', String(isSelected));
  }

  syncQuizControls();
}

function applySession(session) {
  state.quiz = session;
  state.selectedOptionId = undefined;

  const serverMax = Number(session.integrity?.max);
  if (Number.isFinite(serverMax) && serverMax > 0) state.integrityMax = serverMax;

  const serverViolations = Number(session.integrity?.violations);
  if (Number.isFinite(serverViolations)) {
    state.integrityViolations = Math.max(state.integrityViolations, serverViolations);
  }

  el.quizUsername.textContent = session.username;
  el.username.value = session.username;
  updateIntegrityDisplay();
  startTimer(session.deadline);
  setScreen('quiz');
  renderQuestion();
  persistSession();
}

function beginQuiz(session, options = {}) {
  state.quizActive = true;
  state.submitting = false;
  state.selectedOptionId = undefined;
  state.integrityViolations = Math.max(0, Number(options.integrityViolations) || 0);
  state.integrityMax = Number(session.integrity?.max) || 3;
  state.violationGraceUntil = Date.now() + VIOLATION_GRACE_MS;
  document.body.classList.add('is-quizzing');
  el.resultCodeBox.hidden = true;

  applySession(session);

  if (state.integrityViolations >= state.integrityMax) {
    showIntegrityOverlay('disqualified');
    window.setTimeout(() => {
      if (state.quizActive) finishQuiz(true);
    }, 900);
    return;
  }

  if (options.needResumePrompt && !document.fullscreenElement) {
    showIntegrityOverlay('resume');
  }
}

function resetToIntro(message) {
  stopTimer();
  state.quizActive = false;
  state.submitting = false;
  state.selectedOptionId = undefined;
  state.quiz = null;
  document.body.classList.remove('is-quizzing');
  hideIntegrityOverlay();
  el.resultCodeBox.hidden = true;
  clearPersisted();
  exitQuizFullscreen();
  setScreen('intro');
  if (message) showStartError(message);
}

async function tryResume() {
  const quiz = state.quiz;
  if (!quiz) return false;

  try {
    const resumed = await resumeQuiz({
      quizId: quiz.quizId,
      integrityViolations: state.integrityViolations,
    });
    state.submitting = false;
    applySession(resumed);
    return true;
  } catch (error) {
    if (error.code === 'expired' || error.code === 'session_not_found') {
      resetToIntro(error.message || 'Թեստը չի գտնվել։ Սկսիր նորից։');
    }
    return false;
  }
}

async function submitCurrent() {
  if (!state.quiz || !state.quiz.question || state.submitting) return;
  if (state.selectedOptionId === undefined) return;

  state.submitting = true;
  clearQuizError();
  syncQuizControls();

  try {
    const result = await answerQuiz({
      quizId: state.quiz.quizId,
      questionId: state.quiz.question.id,
      optionId: state.selectedOptionId,
      integrityViolations: state.integrityViolations,
    });

    if (result.done) {
      finishSuccess(result);
      return;
    }

    state.submitting = false;
    applySession(result);
  } catch (error) {
    state.submitting = false;

    if (error.code === 'expired') {
      state.selectedOptionId = undefined;
      await finishQuiz(true);
      return;
    }

    if (error.code === 'session_not_found' || error.code === 'question_mismatch') {
      const resumed = await tryResume();
      if (!resumed) showQuizError('Չհաջողվեց վերսկսել թեստը։ Սկսիր նորից։');
      return;
    }

    if (state.quiz) {
      syncQuizControls();
      showQuizError(`Չհաջողվեց ուղարկել պատասխանը։ ${humanError(error)}`);
    }
  }
}

async function finishQuiz(auto = false) {
  if (!state.quiz || state.submitting) return;

  const quiz = state.quiz;
  const selectedOptionId = state.selectedOptionId;

  state.submitting = true;
  stopTimer();
  clearQuizError();
  syncQuizControls();

  try {
    if (auto && selectedOptionId !== undefined && quiz.question) {
      let answerResult = null;
      try {
        answerResult = await answerQuiz({
          quizId: quiz.quizId,
          questionId: quiz.question.id,
          optionId: selectedOptionId,
          integrityViolations: state.integrityViolations,
        });
      } catch (error) {
        if (!['expired', 'session_not_found', 'question_mismatch'].includes(error.code)) throw error;
      }

      if (answerResult?.done) {
        finishSuccess(answerResult);
        return;
      }
    }

    const result = await finishQuizSession({
      quizId: quiz.quizId,
      integrityViolations: state.integrityViolations,
      autoSubmitted: auto,
    });

    finishSuccess(result);
  } catch (error) {
    state.submitting = false;

    if (error.code === 'expired' || error.code === 'session_not_found') {
      resetToIntro(error.message || 'Թեստը չի գտնվել։ Սկսիր նորից։');
      return;
    }

    const deadline = new Date(quiz.deadline).getTime();
    if (Number.isFinite(deadline) && deadline <= Date.now()) {
      el.nextBtn.disabled = false;
      setButtonLabel(el.nextBtn, 'Կրկին ուղարկել');
      for (const button of el.options.querySelectorAll('.option')) button.disabled = true;
    } else if (state.quiz) {
      startTimer(quiz.deadline);
      syncQuizControls();
    }

    showQuizError(`Չհաջողվեց ավարտել թեստը։ ${humanError(error)}`);
  }
}

function finishSuccess(result) {
  stopTimer();
  state.quizActive = false;
  state.submitting = false;
  state.selectedOptionId = undefined;
  state.quiz = null;
  document.body.classList.remove('is-quizzing');
  hideIntegrityOverlay();
  clearPersisted();
  showResult(result);
  exitQuizFullscreen();
}

function renderBreakdown(result) {
  el.breakdown.replaceChildren();
  const threshold = Number(result.threshold) || 0;

  for (const item of result.breakdown || []) {
    const percent = item.total ? Math.round((item.correct / item.total) * 100) : 0;

    const row = document.createElement('div');
    row.className = 'breakdown-row';

    const head = document.createElement('div');
    head.className = 'breakdown-row-head';

    const label = document.createElement('span');
    label.textContent = item.label;

    const value = document.createElement('span');
    value.className = 'breakdown-value';
    value.textContent = `${item.correct}/${item.total}`;

    const track = document.createElement('div');
    track.className = 'breakdown-track';

    const bar = document.createElement('div');
    bar.className = 'breakdown-bar';
    bar.classList.toggle('is-low', percent < threshold);
    track.append(bar);

    head.append(label, value);
    row.append(head, track);
    el.breakdown.append(row);

    window.requestAnimationFrame(() => {
      bar.style.width = `${percent}%`;
    });
  }
}

function hashText(text) {
  let hash = 2166136261;
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(16).padStart(8, '0');
}

function buildResultCode(result) {
  const stamp = new Date(result.at).toISOString().slice(0, 16).replace(/[-:T]/g, '');
  const canonical = `${result.username}|${result.score}|${result.total}|${result.percent}|${result.at}`;
  return `HC1-${result.username.slice(1)}-${result.score}of${result.total}-${result.percent}p-${stamp}-${hashText(canonical)}`;
}

function renderResultCode(result) {
  const code = buildResultCode(result);
  const text = [
    'HayCode community — արդյունք',
    `Telegram: ${result.username}`,
    `Հաշիվ: ${result.score}/${result.total} (${result.percent}%)`,
    `Կոդ: ${code}`,
  ].join('\n');

  el.resultCode.textContent = code;
  el.resultCodeBox.hidden = false;
  el.telegramShare.href = `https://t.me/share/url?url=${encodeURIComponent(
    window.location.href,
  )}&text=${encodeURIComponent(text)}`;
}

function copyResultCode() {
  const code = el.resultCode.textContent || '';
  if (!code) return;

  const done = () => {
    const original = el.copyResultBtn.textContent;
    el.copyResultBtn.textContent = 'Պատճենված է';
    window.setTimeout(() => {
      el.copyResultBtn.textContent = original;
    }, 1500);
  };

  const fallback = () => {
    const field = document.createElement('textarea');
    field.value = code;
    field.setAttribute('readonly', '');
    field.style.position = 'fixed';
    field.style.opacity = '0';
    document.body.append(field);
    field.select();
    try {
      document.execCommand('copy');
      done();
    } finally {
      field.remove();
    }
  };

  if (navigator.clipboard?.writeText) {
    navigator.clipboard.writeText(code).then(done).catch(fallback);
  } else {
    fallback();
  }
}

function showResult(result) {
  const percent = Number(result.percent) || 0;
  const disqualified = Boolean(result.disqualified);
  const passed = Boolean(result.passed) && !disqualified;

  el.scoreRing.classList.toggle('is-pass', passed);
  el.scoreRing.classList.toggle('is-fail', !passed);
  el.scorePercent.textContent = `${percent}%`;
  el.scoreRatio.textContent = `${result.score} / ${result.total}`;

  el.resultBadge.className = `badge ${passed ? 'is-pass' : 'is-fail'}`;
  el.resultBadge.textContent = disqualified
    ? 'արդյունքը չեղարկված է'
    : passed
      ? 'շեմը հաղթահարված է'
      : 'շեմը չի հաղթահարվել';
  el.resultTitle.textContent = disqualified
    ? 'Թեստը չեղարկված է'
    : passed
      ? 'Թեստն անցած է'
      : 'Դեռ բավարար չէ';

  const delivery =
    'Պահպանիր արդյունքի կոդը կամ արա սքրինշոթ և ուղարկիր մոդերատորին Telegram-ով։';

  if (disqualified) {
    el.resultText.textContent = `Գրանցվել է ${result.integrityViolations} խախտում։ Թեստի արդյունքը չի գնահատվում և չի ընդունվում որպես ընդունելության հայտ։ ${delivery}`;
  } else if (passed) {
    el.resultText.textContent = `${delivery} Վերջնական որոշումը մոդերատորինն է՝ քեզ հետ կկապվեն Telegram-ով։`;
  } else {
    el.resultText.textContent = `${delivery} Պետք է հավաքել առնվազն ${result.threshold}%։ Ամրապնդիր թույլ թեմաները և փորձիր նորից։`;
  }

  const meta = [result.username, formatDateTime(result.at)];
  if (Number.isFinite(result.integrityViolations)) {
    meta.push(`խախտումներ՝ ${result.integrityViolations}/${result.maxIntegrityViolations ?? state.integrityMax}`);
  }
  if (!passed && result.nextAttemptAt) {
    meta.push(`հաջորդ փորձը՝ ${formatDateTime(result.nextAttemptAt)}`);
  }
  el.resultMeta.textContent = meta.filter(Boolean).join(' · ');
  el.resultThreshold.textContent = `շեմը՝ ${result.threshold}%`;

  renderResultCode(result);
  renderBreakdown(result);
  setScreen('result');
}

function loadConfig() {
  el.statQuestions.textContent = String(CONFIG.total);
  el.statMinutes.textContent = String(Math.round(CONFIG.timeLimitSec / 60));
  el.statThreshold.textContent = `${CONFIG.passPercent}%`;
  el.statTopics.textContent = String(TOPIC_ORDER.length);
  el.ruleAttempts.textContent =
    CONFIG.maxAttempts > 0
      ? `${CONFIG.maxAttempts} ${attemptsLabel()} ${CONFIG.attemptWindowHours} ժամում`
      : 'Փորձերի քանակը սահմանափակված չէ';
  el.ruleIntegrity.textContent = `Ակտիվ թեստում ${CONFIG.maxIntegrityViolations} խախտումից հետո արդյունքը կչեղարկվի`;
}

async function onStartSubmit(event) {
  event.preventDefault();
  clearStartError();

  const username = sanitizeUsername(el.username.value);

  if (!username) {
    showStartError('Նշիր քո Telegram-օգտանունը։');
    el.username.focus();
    return;
  }

  if (!isValidUsername(username)) {
    showStartError('Պետք է 5–32 նշան՝ լատինատառ, թվեր և ընդգծում, սկսվում է տառով։');
    el.username.focus();
    return;
  }

  setStartBusy(true);
  state.integrityViolations = 0;
  requestQuizFullscreen();

  try {
    const quiz = await startQuiz({ username });
    beginQuiz(quiz);
  } catch (error) {
    exitQuizFullscreen();
    let message = humanError(error);
    if (error.code === 'attempt_limit' && error.data?.nextAttemptAt) {
      message = `${error.message} Հաջորդ փորձը՝ ${formatDateTime(error.data.nextAttemptAt)}։`;
    }
    showStartError(message);
  } finally {
    setStartBusy(false);
  }
}

async function restoreQuiz() {
  const saved = readPersistedSession();
  if (!saved) return false;

  const deadline = new Date(saved.deadline).getTime();
  if (!Number.isFinite(deadline) || deadline <= Date.now()) {
    clearPersisted();
    return false;
  }

  try {
    const resumed = await resumeQuiz({
      quizId: saved.quizId,
      integrityViolations: Number(saved.integrityViolations) || 0,
    });
    beginQuiz(resumed, {
      integrityViolations: Number(saved.integrityViolations) || 0,
      needResumePrompt: true,
    });
    return true;
  } catch (error) {
    if (error.code === 'expired' || error.code === 'session_not_found') clearPersisted();
    return false;
  }
}

function bindEvents() {
  el.startForm.addEventListener('submit', onStartSubmit);

  el.username.addEventListener('blur', () => {
    el.username.value = sanitizeUsername(el.username.value);
  });

  el.nextBtn.addEventListener('click', () => {
    if (!state.quiz) return;

    const deadline = new Date(state.quiz.deadline).getTime();
    if (Number.isFinite(deadline) && deadline <= Date.now()) {
      finishQuiz(true);
      return;
    }

    submitCurrent();
  });

  el.restartBtn.addEventListener('click', () => {
    resetToIntro();
  });

  el.copyResultBtn.addEventListener('click', copyResultCode);

  el.integrityAction.addEventListener('click', () => {
    if (state.integrityViolations >= state.integrityMax) {
      hideIntegrityOverlay();
      finishQuiz(true);
      return;
    }

    hideIntegrityOverlay();
    state.violationGraceUntil = Date.now() + VIOLATION_GRACE_MS;
    requestQuizFullscreen();
  });

  window.addEventListener('beforeunload', (event) => {
    if (!state.quizActive) return;
    event.preventDefault();
    event.returnValue = '';
  });

  window.addEventListener('blur', () => {
    recordViolation();
  });

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') recordViolation();
  });

  document.addEventListener('fullscreenchange', () => {
    if (!state.quizActive) return;
    if (!document.fullscreenElement) recordViolation();
  });

  document.addEventListener('copy', (event) => {
    if (!state.quizActive) return;
    event.preventDefault();
    recordViolation();
  });

  document.addEventListener('cut', (event) => {
    if (!state.quizActive) return;
    event.preventDefault();
    recordViolation();
  });

  document.addEventListener('paste', (event) => {
    if (!state.quizActive) return;
    event.preventDefault();
    recordViolation();
  });

  document.addEventListener('contextmenu', (event) => {
    if (!state.quizActive) return;
    event.preventDefault();
    recordViolation();
  });

  document.addEventListener('dragstart', (event) => {
    if (!state.quizActive) return;
    event.preventDefault();
  });

  document.addEventListener('selectstart', (event) => {
    if (!state.quizActive) return;
    event.preventDefault();
  });

  document.addEventListener('keydown', (event) => {
    if (!state.quizActive) return;

    const key = event.key.toLowerCase();
    const modifier = event.ctrlKey || event.metaKey;
    const devtoolsShortcut = event.key === 'F12' || (modifier && event.shiftKey && ['i', 'j', 'c'].includes(key));
    const blockedShortcut = modifier && ['c', 'v', 'x', 'u', 's', 'p'].includes(key);

    if (devtoolsShortcut || blockedShortcut) {
      event.preventDefault();
      recordViolation();
    }
  });
}

if (el.stampYear) el.stampYear.textContent = String(new Date().getFullYear());
bindEvents();
loadConfig();

restoreQuiz().then((restored) => {
  if (!restored) setScreen('intro');
});
