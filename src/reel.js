// Demo reels: a playlist of showreel videos in a dialog, shared by the home page and the viewer.
// The admin uploads them (admin.html). Each page calls loadReels() once; it fetches the list,
// fills the dialog and shows the #reelBtn button when there is at least one reel.
import './reel.css';
import { supabase, publicUrl, REELS_BUCKET } from './supabase.js';

const dialog = document.getElementById('reel');
const video = document.getElementById('reelVideo');
const errorEl = document.getElementById('reelError');
const titleEl = document.getElementById('reelTitle');
const listEl = document.getElementById('reelList');
const button = document.getElementById('reelBtn');

let reels = []; // [{ name, url }] in upload order
let current = -1;

function showError(message) {
  errorEl.textContent = message;
  errorEl.hidden = !message;
}

/** Puts reel `index` in the player and highlights it in the playlist. */
function select(index, autoplay) {
  current = index;
  const reel = reels[index];
  showError('');
  video.src = reel.url;
  titleEl.textContent = reel.name;
  [...listEl.children].forEach((li, i) => {
    const btn = li.firstElementChild;
    if (i === index) btn.setAttribute('aria-current', 'true');
    else btn.removeAttribute('aria-current');
  });
  if (dialog.open) listEl.children[index]?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  if (autoplay) video.play().catch(() => {}); // autoplay may be blocked; controls remain
}

/** Playlist under the player, only when there is more than one reel. */
function renderList() {
  listEl.hidden = reels.length < 2;
  listEl.replaceChildren(
    ...reels.map((reel, i) => {
      const li = document.createElement('li');
      const btn = document.createElement('button');
      btn.type = 'button';
      const num = document.createElement('span');
      num.className = 'reel-num';
      num.textContent = i + 1;
      const name = document.createElement('span');
      name.className = 'reel-name';
      name.textContent = reel.name;
      btn.append(num, name);
      btn.addEventListener('click', () => select(i, true));
      li.append(btn);
      return li;
    })
  );
}

/** Single entry point for reels: fetches them from Supabase and sets up the dialog. */
export async function loadReels() {
  const { data, error } = await supabase
    .from('reels')
    .select('name, path')
    .order('created_at', { ascending: true });
  if (error) {
    console.error(error);
    return;
  }
  reels = data.map((r) => ({ name: r.name, url: publicUrl(REELS_BUCKET, r.path) }));
  renderList();
  if (!reels.length) return;
  select(0, false);
  button.hidden = false;
}

function openReel() {
  if (!dialog.open) dialog.showModal();
  if (current >= 0) {
    listEl.children[current]?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    video.play().catch(() => {});
  }
}

video.preload = 'metadata';
video.addEventListener('error', () => {
  if (current < 0) return;
  showError('This video couldn’t be played in this browser.');
});
// Play straight through the playlist.
video.addEventListener('ended', () => {
  if (current < reels.length - 1) select(current + 1, true);
});

button.addEventListener('click', openReel);
dialog.addEventListener('close', () => video.pause());
// Click on the backdrop (outside the dialog box) closes it.
dialog.addEventListener('click', (e) => {
  if (e.target === dialog) dialog.close();
});
document.getElementById('reelClose').addEventListener('click', () => dialog.close());
