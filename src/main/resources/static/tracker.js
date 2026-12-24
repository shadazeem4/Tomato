import { renderMap } from './map.js';

const el = (id) => document.getElementById(id);
const stages = ['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED'];
const headings = {
  PLACED: 'Order placed',
  ACCEPTED: 'In the kitchen',
  READY: 'Ready for pickup',
  PICKED_UP: 'On the way',
  DELIVERED: 'Delivered',
  CANCELLED: 'Order cancelled',
};
let session;
let state;
let paused = matchMedia('(prefers-reduced-motion: reduce)').matches;
let progress = 0.48;

function signal(text, warn = false) {
  el('signal').textContent = text;
  el('signal').classList.toggle('warn', warn);
}

function render(order) {
  state = order;
  const demo = !session;
  const terminal = ['CANCELLED', 'DELIVERED'].includes(order.status);
  const minutes = Math.ceil(order.eta_seconds / 60);
  const hasETA = !terminal && order.eta_seconds != null;
  el('headline').textContent = headings[order.status];
  el('reference').textContent = 'Order #' + order.order_id.slice(0, 8).toUpperCase();
  el('estimateLabel').textContent = terminal ? 'Final status' : 'Estimated arrival';
  el('eta').textContent = terminal ? headings[order.status] : hasETA ? minutes + ' min' : 'Pending';
  el('arrival').textContent = hasETA
    ? 'Around ' +
      new Date(Date.now() + order.eta_seconds * 1000).toLocaleTimeString([], {
        hour: 'numeric',
        minute: '2-digit',
      })
    : '';
  el('demo').hidden = demo;
  el('pause').hidden = !demo;
  el('mapLabel').textContent = demo ? 'Illustrated route' : 'Location diagram · North up';
  el('rider').textContent = terminal
    ? 'Tracking ended'
    : order.location
      ? 'Rider en route'
      : order.rider_id
        ? 'Waiting for rider signal'
        : 'Awaiting rider assignment';
  if (demo) el('position').textContent = 'Sample delivery';
  else if (order.location) {
    const { lat, lng, seen_at } = order.location;
    el('position').textContent =
      lat.toFixed(5) + ', ' + lng.toFixed(5) + ' · ' + new Date(seen_at).toLocaleTimeString();
  } else el('position').textContent = terminal ? 'This order is closed' : 'Live position unavailable';

  const current = stages.indexOf(order.status);
  el('steps').hidden = order.status === 'CANCELLED';
  [...el('steps').children].forEach((step, index) => {
    step.className =
      index < current || order.status === 'DELIVERED' ? 'done' : index === current ? 'current' : '';
    if (index === current) step.setAttribute('aria-current', 'step');
    else step.removeAttribute('aria-current');
  });
  renderMap(order);
}

function demoFrame() {
  el('pause').textContent = paused ? 'Play demo' : 'Pause demo';
  render({
    order_id: 'TM-2084',
    status: 'PICKED_UP',
    progress,
    location: true,
    eta_seconds: Math.ceil(900 * (1 - progress)),
  });
}

function startDemo() {
  session?.controller.abort();
  session = null;
  el('answer').hidden = true;
  signal('Demo route');
  demoFrame();
}

el('pause').onclick = () => {
  paused = !paused;
  demoFrame();
};
el('demo').onclick = startDemo;
setInterval(() => {
  if (session || paused || document.hidden) return;
  progress = progress > 0.96 ? 0.05 : progress + 0.004;
  demoFrame();
}, 500);
startDemo();

// The bearer token stays in memory. Fetch allows an Authorization header on SSE.
function headers(active) {
  return { Authorization: 'Bearer ' + active.token };
}

async function follow(active, response) {
  try {
    const stream = response.body.pipeThrough(new TextDecoderStream());
    let pending = '';
    for await (const chunk of stream) {
      if (session !== active) return;
      const lines = (pending + chunk).split('\n');
      pending = lines.pop();
      for (const line of lines) {
        if (!line.startsWith('data:')) continue;
        const snapshot = JSON.parse(line.slice(5));
        if (state?.order_id !== snapshot.order_id || state?.status !== snapshot.status)
          el('answer').hidden = true;
        render(snapshot);
        if (['CANCELLED', 'DELIVERED'].includes(snapshot.status)) {
          signal('Closed');
          return;
        }
        signal('Live');
      }
    }
  } catch {
    if (session !== active) return;
  }
  if (session !== active) return;
  signal('Reconnecting', true);
  render({ ...state, location: null, eta_seconds: null });
  setTimeout(async () => {
    if (session !== active) return;
    try {
      const next = await openStream(active);
      if (next.ok) return follow(active, next);
    } catch {
      /* The user can reconnect with a fresh token. */
    }
    if (session === active) signal('Disconnected', true);
  }, 2000);
}

function openStream(active) {
  return fetch('/api/orders/' + encodeURIComponent(active.id) + '/track', {
    headers: headers(active),
    signal: active.controller.signal,
    cache: 'no-store',
  });
}

const form = el('credentials');
el('connect').onclick = () => {
  el('error').textContent = '';
  el('login').showModal();
};
document.querySelector('.close').onclick = () => el('login').close();
let opening;
el('login').onclose = () => {
  opening?.abort();
  form.reset();
};
form.onsubmit = async (event) => {
  event.preventDefault();
  const values = new FormData(form);
  opening = new AbortController();
  const active = {
    id: values.get('order').trim(),
    token: values
      .get('token')
      .trim()
      .replace(/^Bearer\s+/i, ''),
    controller: opening,
  };
  const submit = form.querySelector('.submit');
  submit.disabled = true;
  el('error').textContent = 'Connecting…';
  try {
    if (!/^[0-9a-f-]{36}$/i.test(active.id)) throw Error('Check the order ID.');
    const response = await openStream(active);
    if (!response.ok) {
      const body = await response.json();
      throw Error(body.error?.message || 'Check your order ID and token.');
    }
    session?.controller.abort();
    session = active;
    opening = null;
    el('login').close();
    follow(active, response);
  } catch (error) {
    el('error').textContent = error.message;
  } finally {
    submit.disabled = false;
  }
};

for (const button of document.querySelectorAll('[data-question]')) {
  button.onclick = async () => {
    const active = session;
    const answer = el('answer');
    answer.hidden = false;
    if (!active) {
      answer.textContent = button.dataset.question.startsWith('Why')
        ? 'This is a sample route. Connect your order to check for delays.'
        : 'The demo rider is on the way. The red line shows the remaining journey.';
      return;
    }
    answer.textContent = 'Checking your order…';
    try {
      const result = await fetch('/api/support/ask', {
        method: 'POST',
        headers: { ...headers(active), 'Content-Type': 'application/json' },
        body: JSON.stringify({ order_id: active.id, question: button.dataset.question }),
        signal: active.controller.signal,
      });
      const body = await result.json();
      if (session === active) answer.textContent = body.answer || body.error.message;
    } catch {
      if (session === active) answer.textContent = 'Support is unavailable. Try again shortly.';
    }
  };
}
