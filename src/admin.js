// Admin page: sign in, upload/delete models (with optional .obj edge loops), manage demo reels.
// This page only offers the UI. What a user may actually do is enforced by
// Row Level Security and storage policies in Supabase (supabase/setup.sql).
import './admin.css';
import {
  supabase, isConfigured, publicUrl,
  MAX_UPLOAD_MB, MODELS_BUCKET, REELS_BUCKET, THUMBS_BUCKET,
} from './supabase.js';
import { loadGltf, disposeGltf, renderThumbnail } from './thumbnail.js';
import { makeEdgeFile, describeTopology, MAX_OBJ_MB } from './edgeLoops.js';

const $ = (id) => document.getElementById(id);
const views = ['configView', 'loginView', 'deniedView', 'dashView'];

function show(view) {
  for (const v of views) $(v).hidden = v !== view;
}

function setStatus(el, message, kind = '') {
  el.textContent = message;
  el.className = `status ${kind}`;
}

function formatSize(bytes) {
  return bytes >= 1048576 ? `${(bytes / 1048576).toFixed(1)} MB` : `${Math.ceil(bytes / 1024)} KB`;
}

function formatDate(iso) {
  return new Date(iso).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' });
}

/** Disable a form's controls while an upload runs. */
function busy(form, on) {
  for (const el of form.elements) el.disabled = on;
}

// ---------- Auth ----------

let currentUserId = null;

async function onSession(session) {
  const user = session?.user ?? null;
  if (user?.id === currentUserId) return; // token refresh, same user
  currentUserId = user?.id ?? null;

  $('who').textContent = user?.email ?? '';
  $('signOut').hidden = !user;
  hidePreview(); // don't keep a reel playing behind another view
  if (!user) return show('loginView');

  // Ask the database, not the browser, whether this user is the admin.
  const { data: isAdmin, error } = await supabase.rpc('is_admin');
  if (error) console.error(error);
  if (!isAdmin) return show('deniedView');

  show('dashView');
  refreshModels();
  refreshReels();
}

$('loginForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const form = e.currentTarget;
  busy(form, true);
  setStatus($('loginStatus'), 'Signing in…');
  const { error } = await supabase.auth.signInWithPassword({
    email: $('email').value.trim(),
    password: $('password').value,
  });
  busy(form, false);
  if (error) setStatus($('loginStatus'), error.message, 'error');
  else {
    setStatus($('loginStatus'), '');
    $('password').value = '';
  }
});

$('signOut').addEventListener('click', () => supabase.auth.signOut());

// ---------- Models ----------

/** A .glb file starts with the ASCII magic "glTF". */
async function isGlb(file) {
  const head = new Uint8Array(await file.slice(0, 4).arrayBuffer());
  return String.fromCharCode(...head) === 'glTF';
}

async function refreshModels() {
  const list = $('modelList');
  const { data, error } = await supabase
    .from('models')
    .select('id, name, path, size_bytes, created_at, thumbnail_path, topology_path')
    .order('created_at', { ascending: false });

  list.replaceChildren();
  if (error) {
    setStatus($('modelStatus'), `Couldn’t load models: ${error.message}`, 'error');
    return;
  }
  $('modelCount').textContent = `${data.length} ${data.length === 1 ? 'model' : 'models'}`;
  if (!data.length) {
    const li = document.createElement('li');
    li.className = 'empty';
    li.textContent = 'No models yet. Upload your first .glb above.';
    list.append(li);
    return;
  }
  for (const model of data) list.append(modelRow(model));
}

/** Removes a storage file, ignoring a missing path. Used for cleanup, so it only logs failures. */
async function removeQuietly(bucket, path) {
  if (!path) return;
  const { error } = await supabase.storage.from(bucket).remove([path]);
  if (error) console.warn(`Couldn’t remove ${bucket}/${path}`, error);
}

/** Uploads `body` under a new random name and returns the storage path. */
async function uploadNew(bucket, extension, body, contentType) {
  const path = `${crypto.randomUUID()}.${extension}`;
  const up = await supabase.storage.from(bucket).upload(path, body, { contentType, upsert: false });
  if (up.error) throw up.error;
  return path;
}

const uploadThumbnail = (blob) =>
  uploadNew(THUMBS_BUCKET, blob.type === 'image/webp' ? 'webp' : 'png', blob, blob.type);

// Edges files live next to the models (same bucket, same type) as <uuid>.edges.glb.
const uploadEdges = (blob) => uploadNew(MODELS_BUCKET, 'edges.glb', blob, 'model/gltf-binary');

function modelRow(model) {
  const li = document.createElement('li');

  const thumb = document.createElement('div');
  thumb.className = 'thumb';
  if (model.thumbnail_path) {
    const img = document.createElement('img');
    img.src = publicUrl(THUMBS_BUCKET, model.thumbnail_path);
    img.alt = '';
    img.loading = 'lazy';
    thumb.append(img);
  }

  const info = document.createElement('div');
  info.className = 'info';
  const name = document.createElement('div');
  name.className = 'name';
  name.textContent = model.name;
  const meta = document.createElement('div');
  meta.className = 'meta';
  meta.textContent = `${formatSize(model.size_bytes)} · ${formatDate(model.created_at)}`;
  if (model.topology_path) {
    const tag = document.createElement('span');
    tag.className = 'edge-tag';
    tag.textContent = 'Edge loops';
    meta.append(' · ', tag);
  }
  info.append(name, meta);

  const open = document.createElement('a');
  open.className = 'btn';
  open.href = `/viewer.html?model=${encodeURIComponent(model.id)}`; // same link to share with interviewers
  open.target = '_blank';
  open.rel = 'noopener';
  open.textContent = 'View';

  const remake = document.createElement('button');
  remake.className = 'btn';
  remake.textContent = model.thumbnail_path ? 'Redo thumbnail' : 'Make thumbnail';
  remake.addEventListener('click', () => remakeThumbnail(model, remake));

  // Edge loops: pick an .obj for this model (add or replace), or remove the current one.
  const objInput = document.createElement('input');
  objInput.type = 'file';
  objInput.accept = '.obj';
  objInput.hidden = true;
  const edges = document.createElement('button');
  edges.className = 'btn';
  edges.textContent = model.topology_path ? 'Replace .obj' : 'Add .obj';
  edges.title = 'Edge loops: an .obj of this model shows its real quads in Wireframe';
  edges.addEventListener('click', () => objInput.click());
  objInput.addEventListener('change', () => {
    const objFile = objInput.files[0];
    objInput.value = '';
    if (objFile) attachEdges(model, objFile, edges);
  });
  const buttons = [open, remake, edges, objInput];
  if (model.topology_path) {
    const removeEdges = document.createElement('button');
    removeEdges.className = 'btn';
    removeEdges.textContent = 'Remove .obj';
    removeEdges.addEventListener('click', () => detachEdges(model, removeEdges));
    buttons.push(removeEdges);
  }

  const del = document.createElement('button');
  del.className = 'btn danger';
  del.textContent = 'Delete';
  del.addEventListener('click', () => deleteModel(model, del));

  const actions = document.createElement('div');
  actions.className = 'row-actions';
  actions.append(...buttons, del);
  li.append(thumb, info, actions);
  return li;
}

/** Status line after an upload: what was added, plus anything the admin should know. */
function report(status, summary, notes) {
  setStatus(status, [summary, ...notes].join(' '), notes.length ? 'warn' : 'ok');
}

$('modelForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const form = e.currentTarget;
  const status = $('modelStatus');
  const file = $('modelFile').files[0];
  const objFile = $('objFile').files[0] ?? null;
  if (!file) return;

  if (!file.name.toLowerCase().endsWith('.glb') || !(await isGlb(file))) {
    return setStatus(status, 'That isn’t a valid .glb file.', 'error');
  }
  if (file.size > MAX_UPLOAD_MB * 1048576) {
    return setStatus(status, `File is larger than ${MAX_UPLOAD_MB} MB.`, 'error');
  }
  if (objFile && !objFile.name.toLowerCase().endsWith('.obj')) {
    return setStatus(status, 'The edge loops file must be an .obj.', 'error');
  }
  if (objFile && objFile.size > MAX_OBJ_MB * 1048576) {
    return setStatus(status, `The .obj is larger than ${MAX_OBJ_MB} MB.`, 'error');
  }

  const name = $('modelName').value.trim() || file.name.replace(/\.glb$/i, '');

  busy(form, true);
  // Paths of files uploaded so far, so a later failure can clean them up.
  let modelPath = null;
  let thumbPath = null;
  let edgesPath = null;
  try {
    // Everything that reads the local file happens before any upload, so a bad .obj
    // stops here with nothing to clean up. Edge loops need the model's original placement,
    // so they come before the thumbnail (which moves the model).
    let edges = null;
    let thumbBlob = null;
    const localUrl = URL.createObjectURL(file);
    let gltf = null;
    try {
      setStatus(status, 'Opening the model…');
      gltf = await loadGltf(localUrl).catch((err) => {
        throw new Error(`the .glb couldn’t be opened (${err.message})`);
      });
      if (objFile) {
        setStatus(status, `Reading edge loops from ${objFile.name}…`);
        edges = await makeEdgeFile(objFile, gltf);
      }
      setStatus(status, 'Making thumbnail…');
      try {
        thumbBlob = await renderThumbnail(gltf); // a failed thumbnail doesn't block the upload
      } catch (err) {
        console.warn('Thumbnail failed', err);
      }
    } finally {
      disposeGltf(gltf);
      URL.revokeObjectURL(localUrl);
    }

    if (thumbBlob) {
      try {
        thumbPath = await uploadThumbnail(thumbBlob);
      } catch (err) {
        console.warn('Thumbnail upload failed', err);
      }
    }

    setStatus(status, `Uploading ${file.name} (${formatSize(file.size)})…`);
    modelPath = await uploadNew(MODELS_BUCKET, 'glb', file, 'model/gltf-binary');
    if (edges) edgesPath = await uploadEdges(edges.blob);

    const row = await supabase.from('models').insert({
      name,
      path: modelPath,
      size_bytes: file.size,
      thumbnail_path: thumbPath,
      topology_path: edgesPath,
    });
    if (row.error) throw row.error;

    form.reset();
    const notes = edges ? [...edges.notes] : [];
    if (!thumbPath) notes.push('The thumbnail failed; try “Make thumbnail”.');
    const summary = edges
      ? `Uploaded “${name}” with edge loops (${describeTopology(edges.stats)}).`
      : `Uploaded “${name}”.`;
    report(status, summary, notes);
    refreshModels();
  } catch (err) {
    console.error(err);
    // Don't leave orphaned files behind if a later step was rejected.
    await removeQuietly(MODELS_BUCKET, modelPath);
    await removeQuietly(MODELS_BUCKET, edgesPath);
    await removeQuietly(THUMBS_BUCKET, thumbPath);
    setStatus(status, `Upload failed: ${err.message}`, 'error');
  } finally {
    busy(form, false);
  }
});

async function deleteModel(model, button) {
  if (!confirm(`Delete “${model.name}”? This can’t be undone.`)) return;
  const status = $('modelStatus');
  button.disabled = true;

  // Row first: if that fails, nothing changes. A leftover file is harmless; a row
  // pointing at a missing file would break the public site.
  const row = await supabase.from('models').delete().eq('id', model.id).select('id');
  if (row.error || !row.data.length) {
    button.disabled = false;
    return setStatus(status, `Delete failed: ${row.error?.message ?? 'not allowed'}`, 'error');
  }
  await removeQuietly(MODELS_BUCKET, model.path);
  await removeQuietly(MODELS_BUCKET, model.topology_path);
  await removeQuietly(THUMBS_BUCKET, model.thumbnail_path);

  setStatus(status, `Deleted “${model.name}”.`, 'ok');
  refreshModels();
}

/** Sets one storage-path column on a model; throws if RLS (or anything else) rejects it. */
async function updateModel(id, changes) {
  const row = await supabase.from('models').update(changes).eq('id', id).select('id');
  if (row.error) throw row.error;
  if (!row.data.length) throw new Error('not allowed to update this model');
}

/** For models uploaded before thumbnails existed, or to redo one: render from the public file. */
async function remakeThumbnail(model, button) {
  const status = $('modelStatus');
  button.disabled = true;
  setStatus(status, `Making thumbnail for “${model.name}”…`);
  let newPath = null;
  try {
    const gltf = await loadGltf(publicUrl(MODELS_BUCKET, model.path));
    let blob;
    try {
      blob = await renderThumbnail(gltf);
    } finally {
      disposeGltf(gltf);
    }
    newPath = await uploadThumbnail(blob);
    await updateModel(model.id, { thumbnail_path: newPath });
    newPath = null; // now owned by the row
    await removeQuietly(THUMBS_BUCKET, model.thumbnail_path);
    setStatus(status, `Thumbnail ready for “${model.name}”.`, 'ok');
    refreshModels();
  } catch (err) {
    console.error(err);
    await removeQuietly(THUMBS_BUCKET, newPath);
    setStatus(status, `Thumbnail failed: ${err.message}`, 'error');
    button.disabled = false;
  }
}

/** Adds (or replaces) a model's edge loops from an .obj, lined up with its published .glb. */
async function attachEdges(model, objFile, button) {
  const status = $('modelStatus');
  button.disabled = true;
  setStatus(status, `Reading edge loops for “${model.name}” from ${objFile.name}…`);
  let newPath = null;
  try {
    const gltf = await loadGltf(publicUrl(MODELS_BUCKET, model.path));
    let edges;
    try {
      edges = await makeEdgeFile(objFile, gltf);
    } finally {
      disposeGltf(gltf);
    }
    newPath = await uploadEdges(edges.blob);
    await updateModel(model.id, { topology_path: newPath });
    newPath = null; // now owned by the row
    await removeQuietly(MODELS_BUCKET, model.topology_path);
    report(status, `Edge loops added to “${model.name}” (${describeTopology(edges.stats)}).`, edges.notes);
    refreshModels();
  } catch (err) {
    console.error(err);
    await removeQuietly(MODELS_BUCKET, newPath);
    setStatus(status, `Edge loops failed: ${err.message}`, 'error');
    button.disabled = false;
  }
}

async function detachEdges(model, button) {
  if (!confirm(`Remove the edge loops from “${model.name}”? Wireframe goes back to triangle lines.`)) return;
  const status = $('modelStatus');
  button.disabled = true;
  try {
    await updateModel(model.id, { topology_path: null }); // row first, as for delete
    await removeQuietly(MODELS_BUCKET, model.topology_path);
    setStatus(status, `Removed the edge loops from “${model.name}”.`, 'ok');
    refreshModels();
  } catch (err) {
    console.error(err);
    setStatus(status, `Couldn’t remove the edge loops: ${err.message}`, 'error');
    button.disabled = false;
  }
}

// ---------- Demo reels ----------
// Any number of reels; the public site plays them in upload order (oldest first).

const REEL_TYPES = { mp4: 'video/mp4', m4v: 'video/mp4', webm: 'video/webm', mov: 'video/quicktime' };
const reelPreview = $('reelPreview');
const reelPreviewVideo = $('reelPreviewVideo');
let previewId = null; // id of the reel in the preview player

function hidePreview() {
  reelPreviewVideo.pause();
  reelPreviewVideo.removeAttribute('src');
  reelPreviewVideo.load(); // stop downloading the old video
  reelPreview.hidden = true;
  previewId = null;
}

function previewReel(reel) {
  previewId = reel.id;
  reelPreviewVideo.src = publicUrl(REELS_BUCKET, reel.path);
  $('reelPreviewMeta').textContent = reel.name;
  reelPreview.hidden = false;
  reelPreviewVideo.play().catch(() => {});
}

async function refreshReels() {
  const list = $('reelList');
  const { data, error } = await supabase
    .from('reels')
    .select('id, name, path, size_bytes, created_at')
    .order('created_at', { ascending: true });

  list.replaceChildren();
  if (error) return setStatus($('reelStatus'), `Couldn’t load reels: ${error.message}`, 'error');

  $('reelCount').textContent = `${data.length} ${data.length === 1 ? 'reel' : 'reels'}`;
  if (previewId && !data.some((r) => r.id === previewId)) hidePreview();
  if (!data.length) {
    const li = document.createElement('li');
    li.className = 'empty';
    li.textContent = 'No demo reels yet. Upload one or more videos above.';
    list.append(li);
    return;
  }
  data.forEach((reel, i) => list.append(reelRow(reel, i + 1)));
}

function reelRow(reel, number) {
  const li = document.createElement('li');

  const num = document.createElement('span');
  num.className = 'num';
  num.textContent = number;

  const info = document.createElement('div');
  info.className = 'info';
  const name = document.createElement('div');
  name.className = 'name';
  name.textContent = reel.name;
  const meta = document.createElement('div');
  meta.className = 'meta';
  meta.textContent = `${formatSize(reel.size_bytes)} · ${formatDate(reel.created_at)}`;
  info.append(name, meta);

  const play = document.createElement('button');
  play.className = 'btn';
  play.textContent = 'Play';
  play.addEventListener('click', () => previewReel(reel));

  const del = document.createElement('button');
  del.className = 'btn danger';
  del.textContent = 'Delete';
  del.addEventListener('click', () => deleteReel(reel, del));

  li.append(num, info, play, del);
  return li;
}

/** Uploads one video and adds its row. Removes the file again if the row is rejected. */
async function uploadReel(file) {
  const ext = file.name.split('.').pop().toLowerCase();
  const path = `${crypto.randomUUID()}.${ext}`;
  const name = file.name.replace(/\.[^.]+$/, '').trim().slice(0, 120) || 'Demo reel';

  const up = await supabase.storage
    .from(REELS_BUCKET)
    .upload(path, file, { contentType: REEL_TYPES[ext], upsert: false });
  if (up.error) throw up.error;

  const row = await supabase.from('reels').insert({ name, path, size_bytes: file.size });
  if (row.error) {
    await removeQuietly(REELS_BUCKET, path);
    throw row.error;
  }
}

$('reelForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const form = e.currentTarget;
  const status = $('reelStatus');
  const files = [...$('reelFile').files];
  if (!files.length) return;

  // Check every file before uploading any, so a bad pick doesn't leave a half-done batch.
  for (const file of files) {
    if (!REEL_TYPES[file.name.split('.').pop().toLowerCase()]) {
      return setStatus(status, `“${file.name}” isn’t an MP4, WebM or MOV video.`, 'error');
    }
    if (file.size > MAX_UPLOAD_MB * 1048576) {
      return setStatus(status, `“${file.name}” is larger than ${MAX_UPLOAD_MB} MB. Export a smaller version.`, 'error');
    }
  }

  busy(form, true);
  let done = 0;
  try {
    for (const file of files) {
      const counter = files.length > 1 ? `${done + 1} of ${files.length}: ` : '';
      setStatus(status, `Uploading ${counter}${file.name} (${formatSize(file.size)})…`);
      await uploadReel(file);
      done++;
    }
    form.reset();
    setStatus(status, done === 1 ? 'Reel added.' : `${done} reels added.`, 'ok');
  } catch (err) {
    console.error(err);
    const failed = files[done].name;
    const before = done ? `${done} of ${files.length} uploaded. ` : '';
    setStatus(status, `${before}“${failed}” failed: ${err.message}`, 'error');
  } finally {
    busy(form, false);
    if (done) refreshReels();
  }
});

async function deleteReel(reel, button) {
  if (!confirm(`Delete “${reel.name}”? This can’t be undone.`)) return;
  const status = $('reelStatus');
  button.disabled = true;

  // Row first (as for models): a leftover file is harmless, a row without its file is not.
  const row = await supabase.from('reels').delete().eq('id', reel.id).select('id');
  if (row.error || !row.data.length) {
    button.disabled = false;
    return setStatus(status, `Delete failed: ${row.error?.message ?? 'not allowed'}`, 'error');
  }
  await removeQuietly(REELS_BUCKET, reel.path);

  setStatus(status, `Deleted “${reel.name}”.`, 'ok');
  refreshReels();
}

// ---------- Start ----------

if (!isConfigured) {
  show('configView');
} else {
  // Defer: supabase-js advises against awaiting its own calls inside this callback.
  supabase.auth.onAuthStateChange((_event, session) => setTimeout(() => onSession(session), 0));
}
