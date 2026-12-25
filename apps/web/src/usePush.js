import { useEffect, useRef, useState } from 'react';
import { request } from './useMatch';

const WORKER_MS = 10_000;
// A wicket falls about every 30 s in this match, so a new fan does not start with all of them.
const START = { team: null, everyMinutes: 5 };

// Counts sign-outs, so that nothing is finished for a fan who has left meanwhile.
let signOuts = 0;

// The browser has one subscription, so it is changed by one task at a time. A sign-out waits
// for a subscription still being made and removes it, before the next fan's turn-on.
let queue = Promise.resolve();
function inTurn(task) {
  const done = queue.then(task);
  queue = done.catch(() => {});
  return done;
}

// Tells the open panels, in this tab and others, to read again. A panel skips its own news.
const CHANNEL = 'krik-push';
function announce(from) {
  if (!('BroadcastChannel' in window)) return;
  const channel = new BroadcastChannel(CHANNEL);
  channel.postMessage(from);
  channel.close();
}

const supported = () =>
  'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;
// iPhones and iPads allow notifications only to a site added to the Home Screen. An iPad can
// call itself a Mac, but a Mac has no touch screen.
const appleTouch = () =>
  /iPhone|iPad|iPod/.test(navigator.userAgent) ||
  (navigator.userAgent.includes('Macintosh') && navigator.maxTouchPoints > 1);
// Already opened from the Home Screen, there is nothing left to add.
const withoutPush = () =>
  appleTouch() && navigator.standalone !== true ? 'homeScreen' : 'unsupported';

class NoWorker extends Error {}

// `ready` never settles when there is no service worker, so it gets a time limit.
function worker() {
  let timer;
  const late = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new NoWorker()), WORKER_MS);
  });
  return Promise.race([navigator.serviceWorker.ready, late]).finally(() => clearTimeout(timer));
}

const matchPath = (matchId) => 'matches/' + encodeURIComponent(matchId);
const call = (method, path, token, body) =>
  request(path, {
    method,
    // Closing the page right after signing out must not cancel the request.
    keepalive: true,
    headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });

const bytes = (base64url) =>
  Uint8Array.from(atob(base64url.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));

// After the server's key has changed, the push service refuses what it sends to this one.
function sameKey(subscription, publicKey) {
  const key = new Uint8Array(subscription.options.applicationServerKey ?? []);
  const wanted = bytes(publicKey);
  return key.length === wanted.length && wanted.every((byte, i) => byte === key[i]);
}

async function subscribe(registration, publicKey) {
  const old = await registration.pushManager.getSubscription();
  if (old && sameKey(old, publicKey)) return old;
  await old?.unsubscribe();
  return registration.pushManager.subscribe({
    userVisibleOnly: true,
    applicationServerKey: bytes(publicKey),
  });
}

// What is true now. Alerts are on only if the browser and the server both say so.
async function read(matchId, token) {
  if (!supported()) return { view: withoutPush() };
  const { publicKey } = await request('push/key');
  if (!publicKey) return { view: 'unavailable' };
  if (Notification.permission === 'denied') return { view: 'blocked' };
  const registration = await worker();
  const [{ match }, subscription] = await Promise.all([
    request(matchPath(matchId)),
    registration.pushManager.getSubscription(),
  ]);
  // Sorted, because the two change places at every innings.
  const teams = [match.teamBatting, match.teamBowling].sort();
  const found = { view: 'off', publicKey, registration, teams };
  if (Notification.permission !== 'granted' || !subscription) return found;
  if (!sameKey(subscription, publicKey)) return found;
  const { preferences } = await call('POST', matchPath(matchId) + '/push/lookup', token, {
    endpoint: subscription.endpoint,
  });
  return preferences ? { ...found, view: 'on', preferences } : found;
}

function reason(error) {
  if (error.status) return error.message;
  // The browser's own refusals are DOMExceptions, and so is a request that took too long.
  if (error instanceof DOMException && error.name !== 'TimeoutError')
    return 'This browser could not set up notifications. Try again.';
  return 'Could not reach the server. Try again.';
}

// For the Sign out button: this browser stops getting the fan's alerts. Nobody waits for it.
export async function forgetPush(matchId, token) {
  signOuts++;
  if (!supported()) return;
  try {
    await inTurn(async () => {
      const registration = await worker();
      const subscription = await registration.pushManager.getSubscription();
      if (!subscription) return;
      const { endpoint } = subscription;
      // Not waited for: a server that cannot be reached must not keep this browser subscribed.
      call('DELETE', matchPath(matchId) + '/push', token, { endpoint }).catch(() => {});
      await subscription.unsubscribe();
    });
  } catch {
    // Best effort. Signing out has already happened.
  }
  announce();
}

// The wicket alerts of one fan in this browser.
export function usePush({ matchId, token, expire }) {
  const [state, setState] = useState({ view: 'loading' });
  const [id] = useState(Math.random);
  // Ends with the panel or its token: later answers must not touch the page or sign anyone out.
  const session = useRef(null);
  // 'toggle' or 'save' while this panel is changing something.
  const running = useRef(null);
  // Counts reads and changes: an answer older than the newest of them is dropped.
  const reads = useRef(0);
  // Something changed during our own change, so read again after it.
  const stale = useRef(false);
  const wanted = useRef(null);
  const path = matchPath(matchId) + '/push';

  const set = (mine, change) => mine.alive && setState((old) => ({ ...old, ...change }));
  const signedOut = (mine) => mine.alive && expire();

  // Replaces what is shown with what is true. `keep` holds the error to leave in view.
  async function refresh(mine, keep) {
    const number = ++reads.current;
    let found;
    try {
      found = await read(matchId, token);
    } catch (error) {
      if (error.status === 401) return signedOut(mine);
      if (error instanceof NoWorker) found = { view: 'noWorker' };
      else found = { view: 'failed', error: reason(error) };
    }
    if (!mine.alive || number !== reads.current) return;
    setState({ ...found, ...keep });
  }

  useEffect(() => {
    const mine = { alive: true };
    session.current = mine;
    setState({ view: 'loading' });
    refresh(mine);
    const channel = 'BroadcastChannel' in window ? new BroadcastChannel(CHANNEL) : null;
    if (channel)
      channel.onmessage = ({ data }) => {
        if (data === id) return;
        if (running.current) stale.current = true;
        else refresh(mine);
      };
    return () => {
      mine.alive = false;
      channel?.close();
    };
  }, [matchId, token]);

  // Makes one change and sees it through, even if the panel is closed meanwhile. A failure may
  // or may not have changed something, so the truth is read again.
  async function run(kind, show, action) {
    const mine = session.current;
    running.current = kind;
    stale.current = false;
    // A read still on its way is older than this change.
    reads.current++;
    set(mine, { ...show, error: null });
    let note = null;
    let failure = null;
    try {
      note = (await action(mine)) ?? null;
    } catch (error) {
      failure = error;
    }
    running.current = null;
    announce(id);
    if (failure?.status === 401) return signedOut(mine);
    if (!failure && !stale.current) return set(mine, { busy: null, note });
    if (mine.alive) await refresh(mine, failure ? { error: reason(failure) } : {});
  }

  async function turnOn(mine) {
    const started = signOuts;
    // Asked first, while the browser still counts this as the fan's own press.
    const permission = await Notification.requestPermission();
    // The fan signed out while being asked.
    if (signOuts !== started) return;
    if (permission === 'denied') return void set(mine, { view: 'blocked' });
    if (permission !== 'granted') return 'dismissed';
    const subscription = await inTurn(() => subscribe(state.registration, state.publicKey));
    // Signed out meanwhile: forgetPush waits its turn and removes what was just made.
    if (signOuts !== started) return;
    const body = { subscription: subscription.toJSON(), ...START };
    const { preferences } = await call('PUT', path, token, body);
    set(mine, { view: 'on', preferences });
  }

  async function turnOff(mine) {
    let removed;
    await inTurn(async () => {
      const subscription = await state.registration.pushManager.getSubscription();
      if (!subscription) return;
      // Unsubscribing alone stops the alerts, so a failed request is no reason to stay on.
      // The server drops the address when the push service says it is gone.
      removed = call('DELETE', path, token, { endpoint: subscription.endpoint }).catch(
        (error) => error.status === 401 && signedOut(mine),
      );
      await subscription.unsubscribe();
    });
    await removed;
    set(mine, { view: 'off', preferences: null });
  }

  function toggle() {
    if (running.current) return;
    const off = state.view === 'on';
    run('toggle', { busy: off ? 'off' : 'on', note: null }, off ? turnOff : turnOn);
  }

  // Sends what is wanted until the server holds it. Says 'saved' only after the server has.
  async function save(mine) {
    const started = signOuts;
    let sent;
    do {
      sent = wanted.current;
      const subscription = await state.registration.pushManager.getSubscription();
      if (signOuts !== started) return;
      // Removed outside this panel: nothing can be saved, so show what is true.
      if (!subscription) {
        stale.current = true;
        return;
      }
      const body = { subscription: subscription.toJSON(), ...sent };
      const { preferences } = await call('PUT', path, token, body);
      if (wanted.current === sent) set(mine, { preferences });
    } while (wanted.current !== sent);
    return 'saved';
  }

  // Saved at once. A change made while one is on its way is sent after it, so the last wins.
  function change(part) {
    // Nothing would send a change made now.
    if (running.current && running.current !== 'save') return;
    wanted.current = { ...state.preferences, ...part };
    const show = { preferences: wanted.current, note: 'saving' };
    if (running.current) set(session.current, { ...show, error: null });
    else run('save', show, save);
  }

  function reload() {
    setState({ view: 'loading' });
    refresh(session.current);
  }

  return { ...state, toggle, change, reload };
}
