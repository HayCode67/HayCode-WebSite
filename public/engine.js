import { TOPICS, TOPIC_ORDER, QUESTIONS } from './data/questions.js';
import { CONFIG } from './config.js';

const STORE_KEY = 'haycode-community:static-store:v1';
const SUBMIT_GRACE_SEC = 30;
const MAX_STORED_SUBMISSIONS = 100;

const QUESTIONS_BY_ID = new Map(QUESTIONS.map((question) => [question.id, question]));
const BASE_PER_TOPIC = Math.floor(CONFIG.total / TOPIC_ORDER.length);
const EXTRA_TOPICS = CONFIG.total % TOPIC_ORDER.length;

let memoryStore = null;

function emptyStore() {
  return { sessions: {}, activeByUser: {}, attempts: {}, submissions: [] };
}

function loadStore() {
  try {
    const raw = localStorage.getItem(STORE_KEY);
    if (!raw) return memoryStore || emptyStore();
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return emptyStore();
    const store = emptyStore();
    if (parsed.sessions && typeof parsed.sessions === 'object') store.sessions = parsed.sessions;
    if (parsed.activeByUser && typeof parsed.activeByUser === 'object') {
      store.activeByUser = parsed.activeByUser;
    }
    if (parsed.attempts && typeof parsed.attempts === 'object') store.attempts = parsed.attempts;
    if (Array.isArray(parsed.submissions)) store.submissions = parsed.submissions;
    return store;
  } catch {
    return memoryStore || emptyStore();
  }
}

function saveStore(store) {
  memoryStore = store;
  try {
    localStorage.setItem(STORE_KEY, JSON.stringify(store));
  } catch {
    return;
  }
}

function fail(status, code, message, data) {
  const error = new Error(message);
  error.status = status;
  error.code = code;
  if (data) error.data = data;
  return error;
}

function uuid() {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `id-${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

function shuffle(items) {
  const copy = items.slice();
  for (let i = copy.length - 1; i > 0; i -= 1) {
    const j = Math.floor(Math.random() * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
}

function normalizeUsername(raw) {
  if (typeof raw !== 'string') return null;
  let value = raw.trim();
  value = value.replace(/^https?:\/\/(?:www\.)?(?:t\.me|telegram\.me)\//i, '');
  value = value.replace(/^@/, '').replace(/\/+$/, '').trim();
  if (!/^[a-zA-Z][a-zA-Z0-9_]{4,31}$/.test(value)) return null;
  return `@${value.toLowerCase()}`;
}

function buildQuiz() {
  const selected = [];
  const selectedIds = new Set();
  const counts = new Map(TOPIC_ORDER.map((topic) => [topic, BASE_PER_TOPIC]));

  for (const topic of shuffle(TOPIC_ORDER).slice(0, EXTRA_TOPICS)) {
    counts.set(topic, counts.get(topic) + 1);
  }

  for (const topic of TOPIC_ORDER) {
    const wanted = counts.get(topic);
    const pool = shuffle(QUESTIONS.filter((question) => question.topic === topic));
    for (const question of pool.slice(0, wanted)) {
      selected.push(question);
      selectedIds.add(question.id);
    }
  }

  if (selected.length < CONFIG.total) {
    const remaining = shuffle(QUESTIONS.filter((question) => !selectedIds.has(question.id)));
    selected.push(...remaining.slice(0, CONFIG.total - selected.length));
  }

  return shuffle(selected).map((question) => ({
    id: question.id,
    topic: question.topic,
    question: question.question,
    options: shuffle(question.options.map((text, id) => ({ id, text }))),
  }));
}

function publicSession(session) {
  const current = session.questions[session.index] || null;
  return {
    quizId: session.id,
    username: session.username,
    startedAt: new Date(session.startedAt).toISOString(),
    deadline: new Date(session.deadline).toISOString(),
    timeLimitSec: CONFIG.timeLimitSec,
    threshold: CONFIG.passPercent,
    total: session.questions.length,
    index: session.index,
    question: current
      ? {
          id: current.id,
          topic: current.topic,
          question: current.question,
          options: current.options,
        }
      : null,
    integrity: {
      violations: session.integrityViolations,
      max: CONFIG.maxIntegrityViolations,
    },
    topics: TOPIC_ORDER.map((id) => ({
      id,
      label: TOPICS[id].label,
      short: TOPICS[id].short,
    })),
  };
}

function readViolations(value) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return 0;
  return Math.max(0, Math.min(99, Math.floor(parsed)));
}

function touchIntegrity(session, value) {
  session.integrityViolations = Math.max(session.integrityViolations, readViolations(value));
}

function deleteSession(store, session) {
  delete store.sessions[session.id];
  if (store.activeByUser[session.username] === session.id) delete store.activeByUser[session.username];
}

function pruneExpiredSessions(store) {
  const now = Date.now();
  for (const session of Object.values(store.sessions)) {
    if (!session || !Number.isFinite(session.deadline)) continue;
    if (now > session.deadline + SUBMIT_GRACE_SEC * 1000) deleteSession(store, session);
  }
}

function attemptWindowMs() {
  return CONFIG.attemptWindowHours * 60 * 60 * 1000;
}

function attemptList(value) {
  if (!Array.isArray(value)) return [];
  return value.filter((timestamp) => Number.isFinite(timestamp));
}

function pruneAttempts(store, username) {
  const now = Date.now();
  const list = attemptList(store.attempts[username]).filter(
    (timestamp) => now - timestamp < attemptWindowMs(),
  );
  store.attempts[username] = list;
  return list;
}

function attemptState(store, username) {
  const list = pruneAttempts(store, username);
  const limited = CONFIG.maxAttempts > 0 && list.length >= CONFIG.maxAttempts;
  return {
    count: list.length,
    nextAt: limited ? Math.min(...list) + attemptWindowMs() : null,
  };
}

function recordAttempt(store, username) {
  store.attempts[username] = [...pruneAttempts(store, username), Date.now()];
}

export async function startQuiz(payload) {
  const username = normalizeUsername(payload?.username);
  if (!username) {
    throw fail(
      400,
      'invalid_username',
      'Նշիր ճիշտ Telegram-օգտանուն՝ 5–32 նշան, միայն լատինատառ, թվեր և ընդգծում։',
    );
  }

  const store = loadStore();
  pruneExpiredSessions(store);

  const activeId = store.activeByUser[username];
  if (activeId) {
    const existing = store.sessions[activeId];
    if (existing && Date.now() <= existing.deadline + SUBMIT_GRACE_SEC * 1000) {
      return { ...publicSession(existing), resumed: true };
    }
    if (existing) deleteSession(store, existing);
  }

  const state = attemptState(store, username);
  if (CONFIG.maxAttempts > 0 && state.count >= CONFIG.maxAttempts) {
    throw fail(
      429,
      'attempt_limit',
      `Փորձերի սահմանաչափ՝ ${CONFIG.maxAttempts} ${CONFIG.attemptWindowHours} ժամում։ Հաջորդ փորձը հասանելի կլինի ավելի ուշ։`,
      { nextAttemptAt: new Date(state.nextAt).toISOString() },
    );
  }

  const now = Date.now();
  const session = {
    id: uuid(),
    username,
    questions: buildQuiz(),
    startedAt: now,
    deadline: now + CONFIG.timeLimitSec * 1000,
    index: 0,
    answers: {},
    integrityViolations: 0,
  };

  store.sessions[session.id] = session;
  store.activeByUser[username] = session.id;
  recordAttempt(store, username);
  saveStore(store);

  return publicSession(session);
}

export async function resumeQuiz(payload) {
  const quizId = typeof payload?.quizId === 'string' ? payload.quizId : '';
  const store = loadStore();
  const session = store.sessions[quizId];

  if (!session) {
    throw fail(404, 'session_not_found', 'Թեստը չի գտնվել։ Սկսիր նորից։');
  }

  if (Date.now() > session.deadline + SUBMIT_GRACE_SEC * 1000) {
    deleteSession(store, session);
    saveStore(store);
    throw fail(410, 'expired', 'Թեստի ժամանակը լրացել է։');
  }

  touchIntegrity(session, payload?.integrityViolations);
  saveStore(store);
  return { ...publicSession(session), resumed: true };
}

export function syncIntegrity(quizId, violations) {
  const store = loadStore();
  const session = store.sessions[quizId];
  if (!session) return;
  touchIntegrity(session, violations);
  saveStore(store);
}

function finalizeSession(session, store, options = {}) {
  const breakdown = {};
  for (const topic of TOPIC_ORDER) breakdown[topic] = { correct: 0, total: 0 };

  let score = 0;
  for (const question of session.questions) {
    const bank = QUESTIONS_BY_ID.get(question.id);
    const bucket = breakdown[question.topic];
    if (!bank || !bucket) continue;
    bucket.total += 1;
    if (session.answers[question.id] === bank.answer) {
      score += 1;
      bucket.correct += 1;
    }
  }

  const total = session.questions.length;
  const percent = total ? Math.round((score / total) * 100) : 0;
  const disqualified = session.integrityViolations >= CONFIG.maxIntegrityViolations;
  const passed = !disqualified && total > 0 && (score / total) * 100 >= CONFIG.passPercent;

  deleteSession(store, session);

  const submission = {
    id: uuid(),
    at: new Date().toISOString(),
    username: session.username,
    score,
    total,
    percent,
    passed,
    threshold: CONFIG.passPercent,
    answered: Object.keys(session.answers).length,
    integrityViolations: session.integrityViolations,
    maxIntegrityViolations: CONFIG.maxIntegrityViolations,
    disqualified,
    autoSubmitted: Boolean(options.autoSubmitted) || disqualified,
  };

  store.submissions.push(submission);
  if (store.submissions.length > MAX_STORED_SUBMISSIONS) {
    store.submissions = store.submissions.slice(-MAX_STORED_SUBMISSIONS);
  }

  const state = attemptState(store, session.username);
  saveStore(store);

  return {
    ok: true,
    done: true,
    ...submission,
    notified: false,
    nextAttemptAt: CONFIG.maxAttempts > 0 && state.nextAt ? new Date(state.nextAt).toISOString() : null,
    breakdown: TOPIC_ORDER.map((id) => ({
      topic: id,
      label: TOPICS[id].label,
      short: TOPICS[id].short,
      correct: breakdown[id].correct,
      total: breakdown[id].total,
    })),
  };
}

export async function answerQuiz(payload) {
  const quizId = typeof payload?.quizId === 'string' ? payload.quizId : '';
  const store = loadStore();
  const session = store.sessions[quizId];

  if (!session) {
    throw fail(404, 'session_not_found', 'Թեստը չի գտնվել։ Սկսիր նորից։');
  }

  if (Date.now() > session.deadline + SUBMIT_GRACE_SEC * 1000) {
    deleteSession(store, session);
    saveStore(store);
    throw fail(410, 'expired', 'Թեստի ժամանակը լրացել է։');
  }

  touchIntegrity(session, payload?.integrityViolations);
  if (session.integrityViolations >= CONFIG.maxIntegrityViolations) {
    return finalizeSession(session, store, { autoSubmitted: true });
  }

  const questionId = typeof payload?.questionId === 'string' ? payload.questionId : '';
  const current = session.questions[session.index];

  if (!current) {
    return finalizeSession(session, store);
  }

  if (current.id !== questionId) {
    if (Object.prototype.hasOwnProperty.call(session.answers, questionId)) {
      return { done: false, ...publicSession(session) };
    }
    throw fail(409, 'question_mismatch', 'Հարցը փոխվել է։ Շարունակիր ընթացիկ հարցից։');
  }

  const optionId = Number(payload?.optionId);
  if (!Number.isInteger(optionId) || !current.options.some((option) => option.id === optionId)) {
    throw fail(400, 'invalid_answer', 'Ընտրիր պատասխանի ճիշտ տարբերակը։');
  }

  session.answers[questionId] = optionId;

  if (session.index < session.questions.length - 1) {
    session.index += 1;
    saveStore(store);
    return { done: false, ...publicSession(session) };
  }

  return finalizeSession(session, store);
}

export async function finishQuiz(payload) {
  const quizId = typeof payload?.quizId === 'string' ? payload.quizId : '';
  const store = loadStore();
  const session = store.sessions[quizId];

  if (!session) {
    throw fail(404, 'session_not_found', 'Թեստը չի գտնվել։ Սկսիր նորից։');
  }

  const expired = Date.now() > session.deadline;
  touchIntegrity(session, payload?.integrityViolations);
  return finalizeSession(session, store, {
    autoSubmitted: Boolean(payload?.autoSubmitted) || expired,
  });
}
