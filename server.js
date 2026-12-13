import http from 'node:http';
import crypto from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readFile, writeFile, appendFile, mkdir } from 'node:fs/promises';
import { TOPICS, TOPIC_ORDER, QUESTIONS } from './public/data/questions.js';

if (typeof process.loadEnvFile === 'function') {
  try {
    process.loadEnvFile();
  } catch (error) {
    if (error.code !== 'ENOENT') console.warn('[env] չհաջողվեց բեռնել .env:', error.message);
  }
}

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(__dirname, 'public');
const STORAGE_DIR = path.join(__dirname, 'storage');
const ATTEMPTS_FILE = path.join(STORAGE_DIR, 'attempts.json');
const SUBMISSIONS_FILE = path.join(STORAGE_DIR, 'submissions.jsonl');

function numberFromEnv(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const value = Number(raw);
  return Number.isFinite(value) ? value : fallback;
}

const PORT = Math.min(65535, Math.max(1, Math.floor(numberFromEnv('PORT', 3000))));
const HOST = process.env.HOST || '0.0.0.0';
const QUIZ_TOTAL = Math.max(
  1,
  Math.min(Math.floor(numberFromEnv('QUIZ_TOTAL', 20)), QUESTIONS.length),
);
const TIME_LIMIT_SEC = Math.max(60, Math.floor(numberFromEnv('QUIZ_TIME_SEC', 1200)));
const PASS_PERCENT = Math.min(100, Math.max(1, numberFromEnv('QUIZ_PASS_PERCENT', 70)));
const MAX_ATTEMPTS = Math.max(0, Math.floor(numberFromEnv('MAX_ATTEMPTS_PER_DAY', 1)));
const ATTEMPT_WINDOW_HOURS = Math.max(1, numberFromEnv('ATTEMPT_WINDOW_HOURS', 24));
const MAX_INTEGRITY_VIOLATIONS = Math.max(1, Math.floor(numberFromEnv('MAX_INTEGRITY_VIOLATIONS', 3)));
const SUBMIT_GRACE_SEC = 30;

const QUESTIONS_BY_ID = new Map(QUESTIONS.map((question) => [question.id, question]));
const BASE_PER_TOPIC = Math.floor(QUIZ_TOTAL / TOPIC_ORDER.length);
const EXTRA_TOPICS = QUIZ_TOTAL % TOPIC_ORDER.length;
const sessions = new Map();
const activeByUser = new Map();
let attempts = {};
let persistChain = Promise.resolve();

const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'X-Frame-Options': 'DENY',
  'Content-Security-Policy':
    "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
};

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.webmanifest': 'application/manifest+json',
};

class HttpError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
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

  if (selected.length < QUIZ_TOTAL) {
    const remaining = shuffle(QUESTIONS.filter((question) => !selectedIds.has(question.id)));
    selected.push(...remaining.slice(0, QUIZ_TOTAL - selected.length));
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
    timeLimitSec: TIME_LIMIT_SEC,
    threshold: PASS_PERCENT,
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
      max: MAX_INTEGRITY_VIOLATIONS,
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

function dropSession(session) {
  sessions.delete(session.id);
  if (activeByUser.get(session.username) === session.id) activeByUser.delete(session.username);
}

function attemptWindowMs() {
  return ATTEMPT_WINDOW_HOURS * 60 * 60 * 1000;
}

function attemptList(value) {
  if (!Array.isArray(value)) return [];
  return value.filter((timestamp) => Number.isFinite(timestamp));
}

function pruneAttempts(username) {
  const now = Date.now();
  const list = attemptList(attempts[username]).filter(
    (timestamp) => now - timestamp < attemptWindowMs(),
  );
  attempts[username] = list;
  return list;
}

function attemptState(username) {
  const list = pruneAttempts(username);
  const limited = MAX_ATTEMPTS > 0 && list.length >= MAX_ATTEMPTS;
  return {
    count: list.length,
    nextAt: limited ? Math.min(...list) + attemptWindowMs() : null,
  };
}

function persistAttempts() {
  const snapshot = JSON.stringify(attempts, null, 2);
  persistChain = persistChain
    .then(() => writeFile(ATTEMPTS_FILE, snapshot, 'utf8'))
    .catch((error) => console.error('[storage] չհաջողվեց պահպանել attempts:', error.message));
  return persistChain;
}

async function recordAttempt(username) {
  attempts[username] = [...pruneAttempts(username), Date.now()];
  await persistAttempts();
}

async function loadAttempts() {
  try {
    const raw = await readFile(ATTEMPTS_FILE, 'utf8');
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return;
    attempts = {};
    for (const [username, list] of Object.entries(parsed)) {
      if (!/^@[a-z][a-z0-9_]{4,31}$/.test(username)) continue;
      const clean = attemptList(list);
      if (clean.length) attempts[username] = clean;
    }
  } catch (error) {
    if (error.code !== 'ENOENT') console.warn('[storage] չհաջողվեց բեռնել attempts:', error.message);
  }
}

async function appendSubmission(submission) {
  try {
    await appendFile(SUBMISSIONS_FILE, `${JSON.stringify(submission)}\n`, 'utf8');
  } catch (error) {
    console.error('[storage] չհաջողվեց պահպանել հայտը:', error.message);
  }
}

function buildTelegramMessage(submission, breakdown) {
  const createdAt = new Date(submission.at).toLocaleString('hy-AM', {
    timeZone: process.env.REPORT_TIMEZONE || 'Asia/Yerevan',
    dateStyle: 'short',
    timeStyle: 'short',
  });

  return [
    'Նոր հայտ համայնքում',
    '',
    `Telegram: ${submission.username}`,
    `Արդյունք՝ ${submission.score}/${submission.total} (${submission.percent}%)`,
    `Կարգավիճակ՝ ${
      submission.disqualified
        ? 'ԱՆՎԱՎԵՐ Է (ԽԱԽՏՈՒՄ)'
        : submission.passed
          ? 'ԱՆՑԵԼ Է'
          : 'ՉԻ ԱՆՑԵԼ'
    }`,
    `Շեմ՝ ${submission.threshold}%`,
    `Խախտումներ՝ ${submission.integrityViolations}/${MAX_INTEGRITY_VIOLATIONS}`,
    submission.autoSubmitted ? 'Պատասխանները ուղարկվել են ավտոմատ։' : null,
    '',
    'Ըստ թեմաների՝',
    ...TOPIC_ORDER.map((id) => `- ${TOPICS[id].label}: ${breakdown[id].correct}/${breakdown[id].total}`),
    '',
    `Հայտի ID՝ ${submission.id}`,
    `Ժամանակ՝ ${createdAt}`,
  ]
    .filter((line) => line !== null)
    .join('\n');
}

async function notifyTelegram(submission, breakdown) {
  const token = process.env.TELEGRAM_BOT_TOKEN?.trim();
  const chatId = process.env.TELEGRAM_CHAT_ID?.trim();
  if (!token || !chatId) return false;

  try {
    const response = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        chat_id: chatId,
        text: buildTelegramMessage(submission, breakdown),
        disable_web_page_preview: true,
      }),
      signal: AbortSignal.timeout(8000),
    });

    if (!response.ok) {
      const details = await response.text();
      console.error(`[telegram] ${response.status}: ${details.slice(0, 300)}`);
      return false;
    }
    return true;
  } catch (error) {
    console.error('[telegram] չհաջողվեց ուղարկել հայտը:', error.message);
    return false;
  }
}

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    ...SECURITY_HEADERS,
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

async function readJson(req) {
  const chunks = [];
  let size = 0;

  for await (const chunk of req) {
    size += chunk.length;
    if (size > 128 * 1024) throw new HttpError(413, 'payload_too_large', 'Չափազանց մեծ հարցում։');
    chunks.push(chunk);
  }

  if (size === 0) return {};

  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new HttpError(400, 'invalid_json', 'Սխալ JSON։');
  }
}

function getClientIp(req) {
  const forwarded = req.headers['x-forwarded-for'];
  if (typeof forwarded === 'string' && forwarded.length > 0) return forwarded.split(',')[0].trim();
  return req.socket.remoteAddress || 'unknown';
}

async function handleStart(req, res) {
  const body = await readJson(req);
  const username = normalizeUsername(body.username);
  if (!username) {
    throw new HttpError(
      400,
      'invalid_username',
      'Նշիր ճիշտ Telegram-օգտանուն՝ 5–32 նշան, միայն լատինատառ, թվեր և ընդգծում։',
    );
  }

  const activeId = activeByUser.get(username);
  if (activeId) {
    const existing = sessions.get(activeId);
    if (existing && Date.now() <= existing.deadline + SUBMIT_GRACE_SEC * 1000) {
      return sendJson(res, 200, { ...publicSession(existing), resumed: true });
    }
    sessions.delete(activeId);
    activeByUser.delete(username);
  }

  const state = attemptState(username);
  if (MAX_ATTEMPTS > 0 && state.count >= MAX_ATTEMPTS) {
    return sendJson(res, 429, {
      error: 'attempt_limit',
      message: `Փորձերի սահմանաչափ՝ ${MAX_ATTEMPTS} ${ATTEMPT_WINDOW_HOURS} ժամում։ Հաջորդ փորձը հասանելի կլինի ավելի ուշ։`,
      nextAttemptAt: new Date(state.nextAt).toISOString(),
    });
  }

  const now = Date.now();
  const session = {
    id: crypto.randomUUID(),
    username,
    questions: buildQuiz(),
    startedAt: now,
    deadline: now + TIME_LIMIT_SEC * 1000,
    index: 0,
    answers: new Map(),
    integrityViolations: 0,
  };

  sessions.set(session.id, session);
  activeByUser.set(username, session.id);
  await recordAttempt(username);

  console.log(`[quiz] սկիզբ ${username}, հարցեր՝ ${session.questions.length}, IP: ${getClientIp(req)}`);
  return sendJson(res, 200, publicSession(session));
}

async function finalizeSession(session, res, options = {}) {
  const breakdown = {};
  for (const topic of TOPIC_ORDER) breakdown[topic] = { correct: 0, total: 0 };

  let score = 0;
  for (const question of session.questions) {
    const bank = QUESTIONS_BY_ID.get(question.id);
    const bucket = breakdown[question.topic];
    if (!bank || !bucket) continue;
    bucket.total += 1;
    if (session.answers.get(question.id) === bank.answer) {
      score += 1;
      bucket.correct += 1;
    }
  }

  const total = session.questions.length;
  const percent = total ? Math.round((score / total) * 100) : 0;
  const disqualified = session.integrityViolations >= MAX_INTEGRITY_VIOLATIONS;
  const passed = !disqualified && (score / total) * 100 >= PASS_PERCENT;

  dropSession(session);

  const submission = {
    id: crypto.randomUUID(),
    at: new Date().toISOString(),
    username: session.username,
    score,
    total,
    percent,
    passed,
    threshold: PASS_PERCENT,
    answered: session.answers.size,
    integrityViolations: session.integrityViolations,
    maxIntegrityViolations: MAX_INTEGRITY_VIOLATIONS,
    disqualified,
    autoSubmitted: Boolean(options.autoSubmitted) || disqualified,
  };

  await appendSubmission(submission);
  const notified = await notifyTelegram(submission, breakdown);
  const state = attemptState(session.username);

  console.log(
    `[quiz] ավարտ ${session.username}: ${score}/${total} (${percent}%), ${
      disqualified ? 'ԱՆՎԱՎԵՐ' : passed ? 'ԱՆՑԵԼ' : 'ՉԱՆՑԱԾ'
    }, խախտումներ՝ ${session.integrityViolations}, telegram: ${notified ? 'ok' : 'off'}`,
  );

  return sendJson(res, 200, {
    ok: true,
    done: true,
    ...submission,
    notified,
    nextAttemptAt: MAX_ATTEMPTS > 0 && state.nextAt ? new Date(state.nextAt).toISOString() : null,
    breakdown: TOPIC_ORDER.map((id) => ({
      topic: id,
      label: TOPICS[id].label,
      short: TOPICS[id].short,
      correct: breakdown[id].correct,
      total: breakdown[id].total,
    })),
  });
}

async function handleResume(req, res) {
  const body = await readJson(req);
  const quizId = typeof body.quizId === 'string' ? body.quizId : '';
  const session = sessions.get(quizId);

  if (!session) {
    throw new HttpError(404, 'session_not_found', 'Թեստը չի գտնվել։ Սկսիր նորից։');
  }

  if (Date.now() > session.deadline + SUBMIT_GRACE_SEC * 1000) {
    dropSession(session);
    throw new HttpError(410, 'expired', 'Թեստի ժամանակը լրացել է։');
  }

  touchIntegrity(session, body.integrityViolations);
  return sendJson(res, 200, { ...publicSession(session), resumed: true });
}

async function handleAnswer(req, res) {
  const body = await readJson(req);
  const quizId = typeof body.quizId === 'string' ? body.quizId : '';
  const session = sessions.get(quizId);

  if (!session) {
    throw new HttpError(404, 'session_not_found', 'Թեստը չի գտնվել։ Սկսիր նորից։');
  }

  if (Date.now() > session.deadline + SUBMIT_GRACE_SEC * 1000) {
    dropSession(session);
    throw new HttpError(410, 'expired', 'Թեստի ժամանակը լրացել է։');
  }

  touchIntegrity(session, body.integrityViolations);
  if (session.integrityViolations >= MAX_INTEGRITY_VIOLATIONS) {
    return finalizeSession(session, res, { autoSubmitted: true });
  }

  const questionId = typeof body.questionId === 'string' ? body.questionId : '';
  const current = session.questions[session.index];

  if (!current) {
    return finalizeSession(session, res);
  }

  if (current.id !== questionId) {
    if (session.answers.has(questionId)) {
      return sendJson(res, 200, { done: false, ...publicSession(session) });
    }
    throw new HttpError(409, 'question_mismatch', 'Հարցը փոխվել է։ Շարունակիր ընթացիկ հարցից։');
  }

  const optionId = Number(body.optionId);
  if (!Number.isInteger(optionId) || optionId < 0 || optionId >= current.options.length) {
    throw new HttpError(400, 'invalid_answer', 'Ընտրիր պատասխանի ճիշտ տարբերակը։');
  }

  session.answers.set(questionId, optionId);

  if (session.index < session.questions.length - 1) {
    session.index += 1;
    return sendJson(res, 200, { done: false, ...publicSession(session) });
  }

  return finalizeSession(session, res);
}

async function handleFinish(req, res) {
  const body = await readJson(req);
  const quizId = typeof body.quizId === 'string' ? body.quizId : '';
  const session = sessions.get(quizId);

  if (!session) {
    throw new HttpError(404, 'session_not_found', 'Թեստը չի գտնվել։ Սկսիր նորից։');
  }

  const expired = Date.now() > session.deadline;
  touchIntegrity(session, body.integrityViolations);
  return finalizeSession(session, res, {
    autoSubmitted: Boolean(body.autoSubmitted) || expired,
  });
}

async function serveStatic(req, res, url) {
  let pathname;
  try {
    pathname = decodeURIComponent(url.pathname);
  } catch {
    throw new HttpError(400, 'bad_path', 'Սխալ ուղի։');
  }

  if (pathname === '/') pathname = '/index.html';
  const filePath = path.normalize(path.join(PUBLIC_DIR, pathname));

  if (filePath !== PUBLIC_DIR && !filePath.startsWith(`${PUBLIC_DIR}${path.sep}`)) {
    throw new HttpError(404, 'not_found', 'Ֆայլը չի գտնվել։');
  }

  let data;
  try {
    data = await readFile(filePath);
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'EISDIR') {
      throw new HttpError(404, 'not_found', 'Ֆայլը չի գտնվել։');
    }
    throw error;
  }

  const contentType = MIME_TYPES[path.extname(filePath).toLowerCase()] || 'application/octet-stream';
  res.writeHead(200, {
    ...SECURITY_HEADERS,
    'Content-Type': contentType,
    'Content-Length': data.length,
    'Cache-Control': 'no-cache',
  });
  res.end(req.method === 'HEAD' ? undefined : data);
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);

  try {
    if (url.pathname === '/api/health') {
      if (req.method !== 'GET') throw new HttpError(405, 'method_not_allowed', 'Մեթոդը թույլատրված չէ։');
      return sendJson(res, 200, { ok: true, uptime: Math.round(process.uptime()) });
    }

    if (url.pathname === '/api/config') {
      if (req.method !== 'GET') throw new HttpError(405, 'method_not_allowed', 'Մեթոդը թույլատրված չէ։');
      return sendJson(res, 200, {
        total: QUIZ_TOTAL,
        timeLimitSec: TIME_LIMIT_SEC,
        passPercent: PASS_PERCENT,
        maxAttempts: MAX_ATTEMPTS,
        attemptWindowHours: ATTEMPT_WINDOW_HOURS,
        maxIntegrityViolations: MAX_INTEGRITY_VIOLATIONS,
        topics: TOPIC_ORDER.map((id) => ({
          id,
          label: TOPICS[id].label,
          short: TOPICS[id].short,
          description: TOPICS[id].description,
        })),
      });
    }

    if (url.pathname === '/api/start') {
      if (req.method !== 'POST') throw new HttpError(405, 'method_not_allowed', 'Մեթոդը թույլատրված չէ։');
      return await handleStart(req, res);
    }

    if (url.pathname === '/api/resume') {
      if (req.method !== 'POST') throw new HttpError(405, 'method_not_allowed', 'Մեթոդը թույլատրված չէ։');
      return await handleResume(req, res);
    }

    if (url.pathname === '/api/answer') {
      if (req.method !== 'POST') throw new HttpError(405, 'method_not_allowed', 'Մեթոդը թույլատրված չէ։');
      return await handleAnswer(req, res);
    }

    if (url.pathname === '/api/finish') {
      if (req.method !== 'POST') throw new HttpError(405, 'method_not_allowed', 'Մեթոդը թույլատրված չէ։');
      return await handleFinish(req, res);
    }

    if (url.pathname.startsWith('/api/')) {
      throw new HttpError(404, 'not_found', 'API մեթոդը չի գտնվել։');
    }

    if (req.method !== 'GET' && req.method !== 'HEAD') {
      throw new HttpError(405, 'method_not_allowed', 'Մեթոդը թույլատրված չէ։');
    }

    await serveStatic(req, res, url);
  } catch (error) {
    const status = error instanceof HttpError ? error.status : 500;
    const code = error instanceof HttpError ? error.code : 'internal_error';

    if (status >= 500) console.error('[server]', error);

    if (!res.headersSent) {
      sendJson(res, status, {
        error: code,
        message: status >= 500 ? 'Սերվերի ներքին սխալ։' : error.message,
      });
    } else {
      res.destroy();
    }
  }
});

setInterval(() => {
  const now = Date.now();
  for (const [id, session] of sessions) {
    if (now > session.deadline + SUBMIT_GRACE_SEC * 1000) {
      sessions.delete(id);
      if (activeByUser.get(session.username) === id) activeByUser.delete(session.username);
    }
  }
}, 60_000).unref();

await mkdir(STORAGE_DIR, { recursive: true });
await loadAttempts();

server.listen(PORT, HOST, () => {
  console.log(`HayCode community-ն գործարկված է՝ http://localhost:${PORT}`);
  console.log(
    `Հարցեր՝ ${QUIZ_TOTAL} (${TOPIC_ORDER.length} թեմայից), ժամանակը՝ ${Math.round(TIME_LIMIT_SEC / 60)} րոպե, շեմը՝ ${PASS_PERCENT}%, փորձերը՝ ${MAX_ATTEMPTS || 'առանց լիմիտի'} / ${ATTEMPT_WINDOW_HOURS} ժ`,
  );
  console.log(`Խախտումների սահմանաչափը՝ ${MAX_INTEGRITY_VIOLATIONS}`);
  console.log(
    process.env.TELEGRAM_BOT_TOKEN && process.env.TELEGRAM_CHAT_ID
      ? 'Telegram-ծանուցումները՝ միացված'
      : 'Telegram-ծանուցումները՝ անջատված (հայտերը պահվում են storage/submissions.jsonl-ում)',
  );
});

server.on('error', (error) => {
  if (error.code === 'EADDRINUSE') {
    console.error(`Պորտ ${PORT}-ը զբաղված է։ Նշիր այլ PORT։`);
  } else {
    console.error('[server]', error);
  }
  process.exitCode = 1;
});

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    console.log(`\n${signal}: սերվերը կանգնեցվում է...`);
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 3000).unref();
  });
}
