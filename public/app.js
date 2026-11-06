// Small progressive enhancements on top of server-rendered HTML + htmx.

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

// Drag channels between sections; the server re-renders the groups after a move.
let dragged = null;
const dropZone = (event) => (dragged ? event.target.closest?.('[data-section]') : null);
function markDropTarget(zone) {
  for (const el of document.querySelectorAll('.drop-target')) {
    if (el !== zone) el.classList.remove('drop-target');
  }
  zone?.classList.add('drop-target');
}
document.addEventListener('dragstart', (event) => {
  dragged = event.target.closest?.('[data-channel-id]') ?? null;
  if (!dragged) return;
  event.dataTransfer.effectAllowed = 'move';
  event.dataTransfer.setData('text/plain', dragged.dataset.channelId);
  dragged.classList.add('dragging');
});
document.addEventListener('dragover', (event) => {
  const zone = dropZone(event);
  markDropTarget(zone);
  if (zone) event.preventDefault();
});
document.addEventListener('dragend', () => {
  dragged?.classList.remove('dragging');
  dragged = null;
  markDropTarget(null);
});
document.addEventListener('drop', (event) => {
  const zone = dropZone(event);
  if (!zone) return;
  event.preventDefault();
  if (zone === dragged.closest('[data-section]')) return;
  zone.querySelector('.channel-list').append(dragged); // optimistic until the swap
  htmx.ajax('POST', `/channels/${dragged.dataset.channelId}/section`, {
    target: '#channel-groups',
    swap: 'outerHTML',
    values: { sectionId: zone.dataset.section },
  });
});

document.addEventListener('DOMContentLoaded', () => formatTimes(document));
document.addEventListener('htmx:load', (event) => formatTimes(event.detail.elt));
document.addEventListener('toast', (event) => showToast(event.detail.value));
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
