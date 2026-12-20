// Small progressive enhancements on top of server-rendered HTML + htmx.

document.addEventListener(
  'load',
  (event) => {
    if (event.target instanceof HTMLImageElement && event.target.matches('.channel-avatar img')) {
      event.target.classList.add('loaded');
    }
  },
  true,
);
for (const image of document.querySelectorAll('.channel-avatar img')) {
  if (image.naturalWidth) image.classList.add('loaded');
}

const relative = new Intl.RelativeTimeFormat(undefined, { numeric: 'auto', style: 'short' });
const absolute = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });
const UNITS = [
  ['year', 31536000],
  ['month', 2592000],
  ['week', 604800],
  ['day', 86400],
  ['hour', 3600],
  ['minute', 60],
];

function formatTimes(root) {
  for (const el of root.querySelectorAll('time[datetime]')) {
    const date = new Date(el.getAttribute('datetime'));
    const seconds = (date.getTime() - Date.now()) / 1000;
    const [unit, size] = UNITS.find(([, s]) => Math.abs(seconds) >= s) ?? ['second', 1];
    el.textContent =
      Math.abs(seconds) < 60 ? 'just now' : relative.format(Math.round(seconds / size), unit);
    el.title = absolute.format(date);
  }
}

let toastTimer;
function showToast(message, isError = false) {
  const toast = document.getElementById('toast');
  if (!toast) return;
  toast.textContent = message;
  toast.classList.toggle('error', isError);
  toast.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toast.classList.remove('show'), isError ? 6000 : 2500);
}

document.addEventListener('click', (event) => {
  const opener = event.target.closest('[data-open]');
  if (opener) {
    const dialog = document.getElementById(opener.dataset.open);
    const section = dialog?.querySelector('select[name=sectionId]');
    if (section && opener.dataset.sectionId !== undefined) section.value = opener.dataset.sectionId;
    dialog?.showModal();
    dialog?.querySelector('input:not([type=radio]), textarea')?.focus();
    return;
  }
  if (event.target.closest('[data-close]')) {
    event.target.closest('dialog')?.close();
    return;
  }
  if (event.target instanceof HTMLDialogElement) {
    event.target.close(); // click on the backdrop
    return;
  }
  const clamp = event.target.closest('.clamp');
  if (clamp && !window.getSelection()?.toString()) clamp.classList.toggle('open');
});

document.addEventListener('change', (event) => {
  const radio = event.target.closest('input[data-hint]');
  const input = radio?.closest('form')?.querySelector('input[name=input]');
  if (input) input.placeholder = radio.dataset.hint;
});

// Slack-style sections: drag channels between sections, drag section headers to reorder.
// The server re-renders #channel-groups after every change.
let drag = null; // { kind: 'channel' | 'section', el }
function dropZone(event) {
  const group = event.target.closest?.('.channel-group');
  if (!drag || !group) return null;
  if (drag.kind === 'section' && group === drag.el) return null;
  return group;
}
function markDropTarget(zone) {
  for (const el of document.querySelectorAll('.drop-target, .drop-before')) {
    if (el !== zone) el.classList.remove('drop-target', 'drop-before');
  }
  zone?.classList.add(drag?.kind === 'section' ? 'drop-before' : 'drop-target');
}
document.addEventListener('dragstart', (event) => {
  const row = event.target.closest?.('[data-channel-id]');
  const head = row ? null : event.target.closest?.('.group-head[draggable=true]');
  const el = row ?? head?.closest('.channel-group');
  if (!el) return;
  drag = { kind: row ? 'channel' : 'section', el };
  event.dataTransfer.effectAllowed = 'move';
  event.dataTransfer.setData('text/plain', el.dataset.channelId ?? el.dataset.section);
  event.dataTransfer.setDragImage(row ?? head, 16, 16);
  el.classList.add('dragging');
});
document.addEventListener('dragover', (event) => {
  const zone = dropZone(event);
  markDropTarget(zone);
  if (zone) {
    event.preventDefault();
    event.dataTransfer.dropEffect = 'move';
  }
});
document.addEventListener('dragend', () => {
  drag?.el.classList.remove('dragging');
  drag = null;
  markDropTarget(null);
});
document.addEventListener('drop', (event) => {
  const zone = dropZone(event);
  if (!zone) return;
  event.preventDefault();
  const { kind, el } = drag;
  const target = { target: '#channel-groups', swap: 'outerHTML' };
  if (kind === 'channel') {
    if (zone === el.closest('.channel-group')) return;
    zone.querySelector('.channel-list').append(el); // optimistic until the swap
    zone.classList.remove('collapsed');
    htmx.ajax('POST', `/channels/${el.dataset.channelId}/section`, {
      ...target,
      values: { sectionId: zone.dataset.section },
    });
  } else {
    zone.before(el);
    htmx.ajax('POST', `/sections/${el.dataset.section}/move`, {
      ...target,
      values: { before: zone.dataset.section },
    });
  }
});

// Collapsed sections are remembered per browser.
const COLLAPSED_KEY = 'collapsed-sections';
function collapsedSections() {
  try {
    return new Set(JSON.parse(localStorage.getItem(COLLAPSED_KEY) ?? '[]'));
  } catch {
    return new Set();
  }
}
function applyCollapsed(root) {
  const collapsed = collapsedSections();
  for (const group of root.querySelectorAll?.('.channel-group') ?? []) {
    setCollapsed(group, collapsed.has(group.dataset.section));
  }
}
function setCollapsed(group, collapsed) {
  group.classList.toggle('collapsed', collapsed);
  group.querySelector('[data-collapse]')?.setAttribute('aria-expanded', String(!collapsed));
}
document.addEventListener('click', (event) => {
  const toggle = event.target.closest('[data-collapse]');
  if (!toggle) return;
  const group = toggle.closest('.channel-group');
  const collapsed = !group.classList.contains('collapsed');
  setCollapsed(group, collapsed);
  const stored = collapsedSections();
  stored[collapsed ? 'add' : 'delete'](group.dataset.section);
  try {
    localStorage.setItem(COLLAPSED_KEY, JSON.stringify([...stored]));
  } catch {
    // Private mode: collapse just isn't remembered.
  }
});

// Inline section rename: the pencil swaps the header label for an input.
function setRenaming(head, renaming) {
  head.classList.toggle('renaming', renaming);
  const form = head.querySelector('form.rename');
  form.hidden = !renaming;
  if (renaming) form.querySelector('input').select();
}
document.addEventListener('click', (event) => {
  const button = event.target.closest('[data-rename]');
  if (button) setRenaming(button.closest('.group-head'), true);
});
document.addEventListener('keydown', (event) => {
  const form = event.target.closest?.('form.rename');
  if (form && event.key === 'Escape') {
    form.reset();
    setRenaming(form.closest('.group-head'), false);
  }
});
document.addEventListener('focusout', (event) => {
  const form = event.target.closest?.('form.rename');
  if (!form || form.classList.contains('htmx-request')) return;
  const input = form.querySelector('input');
  if (input.value.trim() && input.value !== input.defaultValue) htmx.trigger(form, 'submit');
  else setRenaming(form.closest('.group-head'), false);
});

// Dropdown menus (<details class="menu">) close on outside click.
document.addEventListener('click', (event) => {
  for (const menu of document.querySelectorAll('details.menu[open]')) {
    if (!menu.contains(event.target)) menu.open = false;
  }
});

// Admin saves each setting separately. Only a saved primary changes the available fallbacks.
function syncFallbackChoices() {
  const writer = document.getElementById('writer_fallback');
  if (!writer) return;
  const provider = document.querySelector('#media_provider option[selected]')?.value;
  const agent = provider === 'codex' || provider === 'claude-code';
  writer.form.style.display = agent ? '' : 'none';
  for (const option of writer.options) {
    option.disabled = option.value === provider;
    option.hidden = option.disabled && !option.selected;
    option.label = option.disabled ? `${option.text} (inactive)` : option.text;
  }
  const speech = document.querySelector('#transcription option[selected]')?.value;
  document.getElementById('transcription_fallback').form.style.display =
    agent && speech === 'codex' ? '' : 'none';
}

document.addEventListener('DOMContentLoaded', () => {
  syncFallbackChoices();
  formatTimes(document);
  applyCollapsed(document);
});
document.addEventListener('htmx:load', (event) => {
  syncFallbackChoices();
  formatTimes(event.detail.elt);
  applyCollapsed(event.detail.elt.parentNode ?? event.detail.elt);
  // A dialog fetched on demand (Edit link) opens once added and is dropped when closed.
  const dialog = event.detail.elt;
  if (dialog instanceof HTMLDialogElement && dialog.matches('[data-modal]')) {
    dialog.addEventListener('close', () => dialog.remove());
    dialog.showModal();
    dialog.querySelector('input')?.focus();
  }
});
document.addEventListener('toast', (event) => showToast(event.detail.value));
document.addEventListener('toastError', (event) => showToast(event.detail.value, true));
document.addEventListener('htmx:responseError', (event) => {
  const text = event.detail.xhr.responseText || event.detail.xhr.statusText;
  showToast(text.slice(0, 300) || 'Request failed', true);
});
// Never snapshot an open modal into htmx history.
document.addEventListener('htmx:beforeHistorySave', () => {
  for (const dialog of document.querySelectorAll('dialog[open]')) dialog.close();
});
document.addEventListener('htmx:sendError', () => showToast('Network error', true));
setInterval(() => formatTimes(document), 60000);
