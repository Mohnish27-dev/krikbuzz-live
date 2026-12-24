// Writes commentary and innings summaries in the background. PostgreSQL (commentary_jobs and
// innings_summaries) says what is left to do; BullMQ only carries the work, so losing Redis
// loses nothing.
import { Queue, Worker } from 'bullmq';
import { createClient } from 'redis';
import { AiUnavailable } from './ai.js';
import { checkLine } from './commentary.js';
import { commentaryPrompt, summaryPrompt } from './prompts.js';
import { AiError } from './providers.js';
import { errorCode, openConnection, RETRY_MS } from './redis.js';
import { checkHighlights, inningsFacts } from './summary.js';

const QUEUE = 'commentary';
const CONCURRENCY = 3;
// The worker sends a command at least every 15 seconds, even while three AI calls run, so a
// longer silence means that the connection is dead.
const SILENCE_MS = 30_000;
const SWEEP_LIMIT = 50;
// After this many answers that failed the checks, a ball or innings goes without.
const MAX_BAD_ANSWERS = 5;

// The model did answer, but with something we will not show. An outage is not this.
function isBadAnswer(error) {
  if (error instanceof AiError) return error.code === 'blocked';
  return error instanceof AiUnavailable && error.failures.some((f) => f.code === 'bad-output');
}

// One line when something starts failing and one when it works again.
function outageLog(logger, failingText, workingText) {
  let failing = false;
  return {
    fail(reason) {
      if (failing) return;
      failing = true;
      logger?.error?.(`${failingText} (${reason})`);
    },
    ok() {
      if (!failing) return;
      failing = false;
      logger?.log?.(workingText);
    },
  };
}

// publish(matchId, { seq, text }) is called once for each line, and publishSummary(matchId,
// summary) once for each innings summary, after it is saved.
export function createCommentary({
  store,
  ai,
  publish,
  publishSummary,
  redisUrl,
  logger = console,
  prefix = 'krikbuzz',
  sweepMs = 30_000,
  minAgeMs = 20_000,
  backoffMs = 2000,
  silenceMs = SILENCE_MS,
}) {
  let closed = false;
  let sweeping = false;
  const redis = outageLog(
    logger,
    'Redis commentary queue unavailable',
    'Commentary queue restored',
  );
  const database = outageLog(
    logger,
    'Commentary cannot use the database',
    'Commentary database restored',
  );
  const redisFailed = (reason) => {
    if (!closed) redis.fail(reason);
  };
  const redisError = (error) => redisFailed(errorCode(error));

  // Without an offline queue, adding a job fails at once instead of piling up in memory.
  const producer = openConnection({
    url: redisUrl,
    options: { disableOfflineQueue: true },
    onError: redisError,
    onSilence: redisFailed,
  });
  // skipVersionCheck: BullMQ asks the server its version once, and if the connection drops
  // during that question the queue or worker stays broken until a restart.
  const shared = { prefix, skipVersionCheck: true };
  const queue = new Queue(QUEUE, {
    ...shared,
    connection: producer.client,
    defaultJobOptions: {
      attempts: 3,
      backoff: { type: 'exponential', delay: backoffMs, jitter: 0.5 },
      // New balls first, so live lines are not stuck behind an outage's backlog.
      lifo: true,
      // A finished job frees its id, so a later sweep can add the ball again.
      removeOnComplete: true,
      removeOnFail: true,
    },
  });
  queue.on('error', redisError);

  // The worker sends its commands on this client and makes a copy of it for its blocking
  // read, which waits longer than the producer's time limits allow.
  const workerClient = createClient({
    url: redisUrl,
    // The library's own strategy gives up after a socket timeout.
    socket: { socketTimeout: silenceMs, reconnectStrategy: () => RETRY_MS },
  });
  // BullMQ can reconnect its copy after it was closed, when its own listeners are gone.
  const copies = [];
  const duplicate = workerClient.duplicate.bind(workerClient);
  workerClient.duplicate = (options) => {
    // No silence limit: the copy is rightly silent while the worker is busy, and BullMQ puts
    // its own time limit on the blocking read.
    const socket = { reconnectStrategy: () => RETRY_MS };
    const copy = duplicate({ ...options, socket });
    copy.on('error', redisError);
    copies.push(copy);
    return copy;
  };
  const worker = new Worker(
    QUEUE,
    ({ name, data }) => (name === 'summary' ? writeSummary(data) : writeLine(data)),
    { ...shared, connection: workerClient, concurrency: CONCURRENCY, runRetryDelay: RETRY_MS },
  );
  worker.on('error', redisError);
  // A job that went all the way through proves that Redis works again.
  worker.on('completed', () => redis.ok());
  worker.on('failed', () => redis.ok());

  async function useStore(work) {
    try {
      const result = await work();
      database.ok();
      return result;
    } catch (error) {
      if (!closed) database.fail(errorCode(error));
      throw error;
    }
  }

  // The model's answer. reject() counts one that we will not show.
  async function askAi(request, reject) {
    try {
      return (await ai.generate(request)).value;
    } catch (error) {
      if (!closed && isBadAnswer(error)) await useStore(reject);
      throw error;
    }
  }

  async function writeLine({ matchId, seq }) {
    const job = await useStore(() => store.getCommentaryJob(matchId, seq));
    if (!job || job.status === 'done' || job.status === 'failed') return;
    const text = await askAi(
      {
        feature: 'commentary',
        prompt: commentaryPrompt(job.ball),
        validate: (answer) => checkLine(answer?.line, job.ball),
        timeoutMs: 6000,
        deadlineMs: 15_000,
      },
      () => store.rejectCommentary(matchId, seq, MAX_BAD_ANSWERS),
    );
    if (closed) return;
    // Only the run that saved the line publishes it.
    if (await useStore(() => store.saveCommentary(matchId, seq, text))) {
      publish(matchId, { seq, text });
    }
  }

  async function writeSummary({ matchId, game, innings }) {
    const job = await useStore(() => store.getSummaryJob(matchId, game, innings));
    if (!job || job.status === 'done' || job.status === 'failed') return;
    const facts = inningsFacts(job.balls, job.result);
    const highlights = await askAi(
      {
        feature: 'summary',
        prompt: summaryPrompt(facts),
        validate: (answer) => checkHighlights(answer, facts),
      },
      () => store.rejectSummary(matchId, game, innings, MAX_BAD_ANSWERS),
    );
    if (closed) return;
    const summary = await useStore(() => store.saveSummary(matchId, game, innings, highlights));
    if (summary) publishSummary(matchId, summary);
  }

  // `key` names the work within its match, so adding it twice does nothing.
  async function add(name, key, data) {
    // While Redis is away the work waits in PostgreSQL for a sweep.
    if (closed || !producer.client.isReady) return;
    // Encoded because BullMQ refuses ':'.
    const jobId = `${Buffer.from(data.matchId).toString('base64url')}-${key}`;
    await queue.add(name, data, { jobId });
  }

  function enqueue(matchId, seq) {
    add('line', seq, { matchId, seq }).catch(redisError);
  }

  function enqueueSummary(matchId, game, innings) {
    add('summary', `summary-${game}-${innings}`, { matchId, game, innings }).catch(redisError);
  }

  // Picks up work whose job was never added or was given up, for example after an outage.
  async function sweep() {
    if (sweeping || closed) return;
    sweeping = true;
    try {
      // Both lists come newest first, and the queue serves the last added first.
      const jobs = await useStore(() => store.listPendingCommentary(minAgeMs, SWEEP_LIMIT));
      for (const { matchId, seq } of jobs.reverse()) enqueue(matchId, seq);
      const summaries = await useStore(() => store.listPendingSummaries(minAgeMs, SWEEP_LIMIT));
      for (const { matchId, game, innings } of summaries.reverse()) {
        enqueueSummary(matchId, game, innings);
      }
    } catch {
      // useStore has logged it, and the next sweep tries again.
    } finally {
      sweeping = false;
    }
  }

  // At start, and again whenever Redis comes back.
  producer.client.on('ready', sweep);
  const timer = setInterval(sweep, sweepMs);
  timer.unref();

  return {
    enqueue,
    enqueueSummary,
    async close() {
      closed = true;
      clearInterval(timer);
      // Forced: an AI call still running must not hold up shutdown. Its row stays pending.
      const stopped = worker.close(true);
      // BullMQ leaves a client it was given open. Destroyed before BullMQ stops listening
      // to it, because a later error with no listener would end the process.
      workerClient.destroy();
      await stopped;
      for (const copy of copies) copy.destroy();
      producer.stop();
      await queue.close();
    },
  };
}
