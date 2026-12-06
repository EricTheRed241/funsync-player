// The Launcher tab (#launcher): apps on the computer running FunSync that
// this page starts there (GET /api/launchers, POST /api/launchers/start).
// The list is launchers.json in FunSync's data folder, written by hand.
// Each app shows whether it is running and a Launch button; an app that
// takes the device gets the TCode device while it runs (the server lets go
// of it and connects again when the app closes). Styled as the Device tab's
// cards.

import { t } from './i18n.js';

/** How often the tab rereads which apps are running while shown. */
export const POLL_MS = 2000;

function node(tag, className, text) {
  const el = document.createElement(tag);
  if (className) el.className = className;
  if (text != null) el.textContent = text;
  return el;
}

/**
 * Mount the tab into `container`. Returns `{ refresh, stop }`: the caller
 * polls `refresh` while the tab is shown.
 */
export function mountLauncherPanel({ container, fetchImpl = fetch }) {
  const root = node('div', 'device-panel');
  container.replaceChildren(root);
  let stopped = false;
  let shown = '';
  /** `{id, message}` of the last Launch the server refused. */
  let failed = null;

  function empty(title, hint) {
    const box = node('div', 'empty');
    box.append(node('div', 'empty__title', title), node('div', '', hint));
    return box;
  }

  function card(app) {
    const section = node('section', 'device-card device-status');
    const dot = node('span', 'device-status__dot');
    dot.dataset.state = app.running ? 'on' : '';
    dot.setAttribute('aria-hidden', 'true');
    const text = node('div', 'device-status__text');
    text.append(
      node('div', 'device-status__state', app.name),
      node('div', 'device-status__label', t(app.running ? 'webRemote.launcher.running' : 'webRemote.launcher.notRunning')),
    );
    if (failed?.id === app.id) {
      text.append(node('div', 'device-status__error', t('webRemote.launcher.failed', { message: failed.message })));
    }
    const actions = node('div', 'device-actions');
    const button = node('button', 'device-btn device-btn--primary', t('webRemote.launcher.launch'));
    button.type = 'button';
    button.disabled = app.running;
    button.addEventListener('click', () => launch(app.id, button));
    actions.append(button);
    section.append(dot, text, actions);
    if (app.takesDevice) section.append(node('p', 'device-note', t('webRemote.launcher.takesDevice')));
    return section;
  }

  function render(data) {
    // Rebuilt only when something changed, so the poll doesn't take a button
    // from under a finger.
    const key = JSON.stringify([data, failed]);
    if (stopped || key === shown) return;
    shown = key;
    if (data.error) {
      root.replaceChildren(empty(t('webRemote.launcher.listError'), data.error));
    } else if (data.launchers.length === 0) {
      root.replaceChildren(empty(t('webRemote.launcher.empty'), t('webRemote.launcher.emptyHint')));
    } else {
      root.replaceChildren(...data.launchers.map(card));
    }
  }

  async function refresh() {
    const res = await fetchImpl('/api/launchers');
    if (!res.ok) throw new Error(`launchers: ${res.status}`);
    render(await res.json());
  }

  async function launch(id, button) {
    button.disabled = true;
    const res = await fetchImpl('/api/launchers/start', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id }),
    });
    if (res.ok) {
      failed = null;
      render(await res.json());
    } else {
      failed = { id, message: await res.text() };
      await refresh();
    }
  }

  return {
    refresh,
    stop() { stopped = true; },
  };
}
