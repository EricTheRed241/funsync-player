// The Device tab (#device): everything about the device the server drives.
// On top, the TCode device's state with Test, Connect and Disconnect.
// While it isn't connected, the setup card is open: how a FUNSR MINI is
// connected, one of two links (user, 2026-12-02): USB-C direct to the
// computer running FunSync, or the browser relay (USB-C to this browser's
// computer, passed through this page), with the steps for that link, the
// relay's controls ("Device on this computer", serial-relay.js) and Save and
// connect. Once connected: the FUNSR MINI's own settings, and below, folded,
// the connection settings, axes, smoothing, sync offsets, the PCVR bridge,
// the session and custom routing (all through /api/devices, as the old
// Devices page did). The markup is #tmpl-device-panel in index.html.

import { t, translatePage } from './i18n.js';
import { browserCanRelay } from './serial-relay.js';

const AXES = ['L0', 'L1', 'L2', 'R0', 'R1', 'R2', 'V0', 'A0'];
const NUMBERS = new Set(['baudRate', 'defaultOffset', 'remoteBaudRate', 'speedLimit', 'lastPort', 'offset']);
const OTHER_PORT = '*';
/** How often the tab rereads the device state while shown. */
export const POLL_MS = 2000;

/** `/dev/tty.x` as the `/dev/cu.x` the server opens (and lists) on macOS. */
const calloutPath = (port) => String(port || '').replace(/^\/dev\/tty\./, '/dev/cu.');

/**
 * The serial port picker's choice: the saved port when it's among the USB
 * ports found (tty.* matches its cu.* twin), else "other" (typed in) when a
 * port is saved, else the first port found, else none.
 */
export function pickPort(ports, saved) {
  const hit = ports.find((p) => p === calloutPath(saved));
  if (hit) return hit;
  if (saved) return OTHER_PORT;
  return ports[0] || '';
}

function value(input) {
  const key = input.dataset.setting || input.dataset.player || input.dataset.vr;
  return NUMBERS.has(key) ? Number(input.value) || 0 : input.value;
}

/**
 * Mount the tab into `container` from `template`. `sink` is the page's relay
 * sink (null where Web Serial is missing), `support` its SerialRelaySink.support.
 * Returns `{ refresh, renderRelay, stop }`: the caller polls `refresh` and
 * calls `renderRelay` when the sink's state changes.
 */
export function mountDevicePanel({ container, template, sink, support, origin, userAgent, fetchImpl = fetch }) {
  container.replaceChildren(template.content.cloneNode(true));
  translatePage(container);
  const el = {};
  for (const node of container.querySelectorAll('[data-ref]')) el[node.dataset.ref] = node;
  const portInput = container.querySelector('[data-setting="port"]');
  const canRelay = browserCanRelay({ support, userAgent });
  let data = null;
  let stopped = false;
  let setupTouched = false;
  let lastPorts = null;
  let savedPort = null;

  const all = (sel) => [...container.querySelectorAll(sel)];

  async function load(fill) {
    const r = await fetchImpl('/api/devices');
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    if (!stopped) render(await r.json(), fill);
  }

  async function post(body) {
    const r = await fetchImpl('/api/devices', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });
    if (!r.ok) {
      note(await r.text());
      return;
    }
    if (!stopped) render(await r.json(), true);
  }

  function note(text) {
    el.testMsg.textContent = text;
    el.testMsg.hidden = !text;
  }

  // --- rendering ---------------------------------------------------------

  function render(d, fill) {
    data = d;
    if (fill) fillInputs(d);
    renderStatus(d);
    renderPorts(d);
    renderSync(d);
    renderVr(d);
    renderSession(d);
    showSteps();
    renderRelay();
  }

  function fillInputs(d) {
    const tc = d.tcode || {};
    for (const i of all('[data-setting]')) i.value = tc[i.dataset.setting] ?? '';
    for (const i of all('[data-player]')) i.value = d.player?.[i.dataset.player] ?? '';
    for (const i of all('[data-vr]')) i.value = d.vr?.[i.dataset.vr] ?? '';
    const f = tc.funsr || {};
    for (const i of all('[data-funsr]')) i.value = f[i.dataset.funsr] ?? '';
    el.profile.value = d.profile || 'custom';
    // Two wired links; a transport saved before Wi-Fi was dropped (WebSocket, UDP)
    // shows as USB-C direct until saved.
    el.how.value = tc.transport === 'remote-serial' ? 'remote-serial' : 'serial';
    lastPorts = null;
    el.axes.replaceChildren(...AXES.map((axis) => axisRow(axis, (tc.axes || {})[axis] || {})));
  }

  function axisRow(axis, x) {
    const tr = document.createElement('tr');
    tr.dataset.axis = axis;
    const cell = (child) => { const td = document.createElement('td'); td.append(child); return td; };
    const check = (on) => Object.assign(document.createElement('input'), { type: 'checkbox', checked: on });
    const num = (v) => Object.assign(document.createElement('input'), { type: 'number', value: String(v) });
    tr.append(cell(axis), cell(check(x.enabled !== false)), cell(num(x.min ?? 0)), cell(num(x.max ?? 100)), cell(check(!!x.inverted)));
    return tr;
  }

  function renderStatus(d) {
    const st = d.status?.tcode || {};
    const connected = !!st.connected;
    const trying = d.tcode?.autoConnect !== false;
    el.dot.dataset.state = connected ? 'on' : (trying ? 'waiting' : 'off');
    el.state.textContent = t(connected ? 'webRemote.device.connected'
      : (trying ? 'webRemote.device.waiting' : 'webRemote.device.notConnected'));
    el.label.textContent = st.label || '';
    el.error.textContent = !connected && st.error ? st.error : '';
    el.error.hidden = !el.error.textContent;
    el.test.hidden = !connected;
    el.connect.hidden = connected || trying;
    el.disconnect.hidden = !(connected || trying);
    const name = d.profile === 'funsr-mini' ? 'FUNSR MINI' : t('webRemote.device.profileCustom');
    el.setupTitle.textContent = t(connected ? 'webRemote.device.setupConnected' : 'webRemote.device.setupTitle', { name });
    if (!setupTouched) el.setup.open = !connected;
    el.funsr.hidden = !(connected && d.profile === 'funsr-mini');
  }

  function renderPorts(d) {
    const ports = Array.isArray(d.serialPorts) ? d.serialPorts : [];
    // The server follows a replugged device to its new port and saves it.
    const saved = d.tcode?.port ?? '';
    if (savedPort !== null && saved !== savedPort) {
      portInput.value = saved;
      lastPorts = null;
    }
    savedPort = saved;
    const key = ports.join('\n');
    if (key === lastPorts) return;
    lastPorts = key;
    const options = ports.map((p) => new Option(p, p));
    if (!ports.length) options.push(new Option(t('webRemote.device.serial.noPorts'), ''));
    options.push(new Option(t('webRemote.device.serial.other'), OTHER_PORT));
    el.portPick.replaceChildren(...options);
    el.portPick.value = pickPort(ports, portInput.value);
    if (el.portPick.value && el.portPick.value !== OTHER_PORT) portInput.value = el.portPick.value;
    portInput.hidden = el.portPick.value !== OTHER_PORT;
  }

  function showSteps() {
    const how = el.how.value;
    for (const ol of all('[data-steps]')) ol.hidden = ol.dataset.steps !== how;
    const relay = how === 'remote-serial';
    el.relayUnavailable.hidden = !relay || canRelay;
    el.relay.hidden = !relay || !canRelay;
    el.relayFlagStep.hidden = !relay || support.reason !== 'insecure' || !canRelay;
    el.relayOrigin.textContent = origin;
    el.relayFlag.textContent = `--unsafely-treat-insecure-origin-as-secure=${origin}`;
  }

  /** The browser relay's state (the old "Device on this computer" sheet). */
  function renderRelay() {
    if (stopped) return;
    const state = sink?.state;
    el.relayConnect.disabled = !sink;
    if (!state) {
      el.relayStatus.replaceChildren();
      el.relayNotice.hidden = true;
      el.relayDisconnect.hidden = true;
      return;
    }
    const rows = [
      ['webRemote.serialRelay.relayLabel', t(`webRemote.serialRelay.relay.${state.relay}`)],
      ['webRemote.serialRelay.portLabel', t(`webRemote.serialRelay.port.${state.port}`)],
      ['webRemote.serialRelay.baudLabel', String(state.baudRate)],
    ];
    if (state.device) {
      const hex = (n) => (Number.isInteger(n) ? n.toString(16).padStart(4, '0') : '????');
      rows.push(['webRemote.serialRelay.usbLabel', `${hex(state.device.usbVendorId)}:${hex(state.device.usbProductId)}`]);
    }
    el.relayStatus.replaceChildren(...rows.flatMap(([label, text]) => [
      Object.assign(document.createElement('dt'), { textContent: t(label) }),
      Object.assign(document.createElement('dd'), { textContent: text }),
    ]));
    el.relayNotice.textContent = state.kicked
      ? t('webRemote.serialRelay.kicked')
      : (state.error ? t('webRemote.serialRelay.error', { message: state.error }) : '');
    el.relayNotice.hidden = !el.relayNotice.textContent;
    el.relayConnect.hidden = state.port === 'open';
    el.relayDisconnect.hidden = state.relay === 'off' && state.port !== 'open';
  }

  function renderSync(d) {
    const ms = (v) => `${v > 0 ? '+' : ''}${v || 0} ms`;
    const vrOff = Number(d.vr?.offset) || 0;
    const own = Number(d.tcode?.defaultOffset) || 0;
    const row = (cells) => {
      const tr = document.createElement('tr');
      for (const c of cells) tr.append(Object.assign(document.createElement('td'), { textContent: c }));
      return tr;
    };
    el.sync.replaceChildren(
      row(['TCode', ms(own), ms(own), ms(own + vrOff)]),
      row([t('webRemote.device.vr.title'), ms(vrOff), '—', ms(vrOff)]),
    );
  }

  function renderVr(d) {
    const st = d.status?.vr || {};
    const err = st.lastError || st.error;
    el.vrState.textContent = st.connected
      ? t('webRemote.device.vr.connected', { host: st.host || '' }) + (st.video ? ` · ${st.video}` : '')
      : t('webRemote.device.notConnected') + (err ? ` (${err})` : '');
  }

  function renderSession(d) {
    const source = (s) => t(s === 'vr' ? 'webRemote.device.sourceVr' : 'webRemote.device.sourceRemote');
    const cur = d.sessions?.current;
    el.session.textContent = cur
      ? `${source(cur.source)} (${cur.identifier}): ${cur.state}${cur.videoName ? `, ${cur.videoName}` : ''}`
      : t('webRemote.device.noSession');
    const when = (ms) => (ms ? new Date(ms).toLocaleString() : '');
    el.history.replaceChildren(...(d.sessions?.history || []).slice().reverse().map((s) => {
      const names = (s.videos || []).map((v) => v.name).join(', ') || t('webRemote.device.noVideo');
      return Object.assign(document.createElement('li'), {
        textContent: `${when(s.startedAt)} – ${source(s.source)} (${s.identifier}): ${names}`,
      });
    }));
  }

  // --- actions -------------------------------------------------------------

  el.setup.querySelector('summary').addEventListener('click', () => { setupTouched = true; });
  el.how.addEventListener('change', showSteps);
  el.portPick.addEventListener('change', () => {
    if (el.portPick.value !== OTHER_PORT) portInput.value = el.portPick.value;
    portInput.hidden = el.portPick.value !== OTHER_PORT;
  });

  el.saveConnect.addEventListener('click', () => {
    const settings = { transport: el.how.value };
    for (const i of el.setup.querySelectorAll('[data-setting]')) settings[i.dataset.setting] = value(i);
    post({ kind: 'tcode', settings, action: 'connect' });
  });
  el.connect.addEventListener('click', () => post({ kind: 'tcode', action: 'connect' }));
  el.disconnect.addEventListener('click', () => post({ kind: 'tcode', action: 'disconnect' }));

  // Connect device: requestPort() must start inside the click, so the switch
  // to the relay transport (when needed) goes out alongside, not before.
  el.relayConnect.addEventListener('click', async () => {
    if (data?.tcode?.transport !== 'remote-serial' || data?.tcode?.autoConnect === false) {
      post({ kind: 'tcode', settings: { transport: 'remote-serial' }, action: 'connect' });
    }
    el.relayConnect.disabled = true;
    try { await sink?.connect(); } finally { el.relayConnect.disabled = !sink; }
  });
  el.relayDisconnect.addEventListener('click', () => sink?.disconnect());

  // Test: the server sweeps L0 Min → Max → Min, then (twist on) R0 the same and back to its middle.
  el.test.addEventListener('click', async () => {
    el.test.disabled = true;
    const r = await fetchImpl('/api/devices/test', { method: 'POST' });
    if (!r.ok) {
      note(await r.text());
      el.test.disabled = false;
      return;
    }
    note(t('webRemote.device.testRunning'));
    const { ms } = await r.json();
    setTimeout(() => { note(t('webRemote.device.testDone')); el.test.disabled = false; }, ms);
  });

  el.profile.addEventListener('change', () => post({ kind: 'tcode', profile: el.profile.value }));
  el.saveSettings.addEventListener('click', () => {
    const settings = {};
    for (const i of el.saveSettings.closest('details').querySelectorAll('[data-setting]')) settings[i.dataset.setting] = value(i);
    post({ kind: 'tcode', settings });
  });
  el.saveAxes.addEventListener('click', () => {
    const axes = { ...(data?.tcode?.axes || {}) };
    for (const tr of el.axes.querySelectorAll('tr[data-axis]')) {
      const [on, min, max, inv] = tr.querySelectorAll('input');
      axes[tr.dataset.axis] = { ...axes[tr.dataset.axis], enabled: on.checked, min: +min.value, max: +max.value, inverted: inv.checked };
    }
    post({ kind: 'tcode', settings: { axes } });
  });
  el.savePlayer.addEventListener('click', () => {
    const settings = {};
    for (const i of all('[data-player]')) settings[i.dataset.player] = value(i);
    post({ kind: 'player', settings });
  });
  const vr = (action) => {
    const settings = {};
    for (const i of all('[data-vr]')) settings[i.dataset.vr] = value(i);
    post({ kind: 'vr', settings, action });
  };
  el.vrConnect.addEventListener('click', () => vr('connect'));
  el.vrDisconnect.addEventListener('click', () => vr('disconnect'));
  el.vrSave.addEventListener('click', () => vr(undefined));

  const funsr = (f) => post({ kind: 'tcode', settings: { funsr: f } });
  el.funsrSave.addEventListener('click', () => {
    const f = {};
    for (const i of all('[data-funsr]')) f[i.dataset.funsr] = i.value ? +i.value : null;
    funsr(f);
  });
  el.funsrReset.addEventListener('click', () => funsr({ dag: 1.53, dkp: 1.2, dsp: 1 }));

  // Custom routing: another script for the TCode device on one video.
  let videos = null;
  let routing = null;
  el.routeSearch.addEventListener('input', async () => {
    videos ??= await (await fetchImpl('/api/videos')).json();
    const q = el.routeSearch.value.toLowerCase();
    const hits = q ? videos.filter((v) => v.name.toLowerCase().includes(q)).slice(0, 30) : [];
    el.routeVideos.hidden = !hits.length;
    el.routeVideos.replaceChildren(...hits.map((v) => new Option(v.name, v.id)));
  });
  function showRouting(r) {
    routing = r;
    el.routeVideos.hidden = true;
    el.routeState.textContent = t(r.active === 'custom' ? 'webRemote.device.routing.on' : 'webRemote.device.routing.off', { video: r.video.name });
    const stored = r.routes || [];
    el.routes.replaceChildren(...r.devices.map((dev) => {
      const tr = document.createElement('tr');
      const name = Object.assign(document.createElement('td'), {
        textContent: dev.label + (dev.connected ? '' : ` ${t('webRemote.device.routing.notConnected')}`),
      });
      const sel = document.createElement('select');
      sel.append(new Option(t('webRemote.device.routing.notRouted'), ''), ...r.scripts.map((p) => new Option(p.split('/').pop(), p)));
      sel.value = stored.find((x) => x.deviceId === dev.deviceId)?.scriptPath || '';
      sel.dataset.device = dev.deviceId;
      const cell = document.createElement('td');
      cell.append(sel);
      tr.append(name, cell);
      return tr;
    }));
    el.routeSave.hidden = el.routeClear.hidden = false;
  }
  el.routeVideos.addEventListener('change', async () => {
    showRouting(await (await fetchImpl(`/api/devices/routing?videoId=${encodeURIComponent(el.routeVideos.value)}`)).json());
  });
  async function saveRouting(routes) {
    const r = await fetchImpl('/api/devices/routing', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ videoId: routing.video.id, routes }),
    });
    showRouting(await r.json());
  }
  el.routeSave.addEventListener('click', () => saveRouting(
    [...el.routes.querySelectorAll('select[data-device]')]
      .filter((s) => s.value)
      .map((s) => ({ deviceId: s.dataset.device, scriptPath: s.value })),
  ));
  el.routeClear.addEventListener('click', () => saveRouting([]));

  return {
    /** Reread the state; `fill` also resets the inputs to the saved settings. */
    refresh: (fill = false) => load(fill),
    renderRelay,
    stop() { stopped = true; },
  };
}
