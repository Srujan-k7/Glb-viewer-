# CLAUDE.md — GLB Model Viewer

Portfolio viewer for `.glb` 3D models (audience: interviewers). Switchable view modes
(Textured, Wireframe, Clay, Normals), lighting presets + light controls, backgrounds,
turntable, performance stats, and a demo-reel video player.
How the pieces fit together (system diagram, data model, security, flows, design decisions):
[`ARCHITECTURE.md`](ARCHITECTURE.md) — keep it in sync when the architecture changes.

- **Stack:** Vite 8 (vanilla JS, no framework, multi-page: `index.html` list, `viewer.html` 3D view, `admin.html`) + three.js r187
  + `@supabase/supabase-js` (pinned exact).
- **Status:** Phase 2 built: public site is view-only and loads content from Supabase; admin page
  (`admin.html`) uploads/deletes. Not yet deployed; no thumbnails/gallery yet — see Roadmap.
- **Env:** `.env.local` (git-ignored, template `.env.example`) holds `VITE_SUPABASE_URL` and
  `VITE_SUPABASE_ANON_KEY`. Never the service_role key — `VITE_*` vars are public.
- **Test model:** `tree final t.glb` — 1 mesh, 916 triangles, one double-sided textured
  `MeshPhysicalMaterial` (clearcoat + specular), no animation, no alpha cut-outs.

## Commands

| Task | Command |
|---|---|
| Install | `npm install` |
| Dev server (http://localhost:5173) | `npm run dev` |
| Production build → `dist/` | `npm run build` |
| Preview build | `npm run preview` |

## Structure

```
index.html       home: model list (cards → viewer.html?model=<id>), demo reel button + <dialog>
src/gallery.js   fetches models (+ loadReels()), renders cards; src/gallery.css its styles
viewer.html      full-screen #viewer, top bar with back link to /, side panel (#panel), reel <dialog>
src/main.js      scene, loaders, view modes, lighting/background/turntable wiring, render loop
src/lighting.js  PRESETS, lightDirection(), createEnvironmentCache() (PMREM env per preset)
src/reel.js      demo reel playlist dialog: loadReels() fetches all reels, fills the dialog, wires #reelBtn
src/reel.css     reel dialog + playlist styles (shared by both public pages)
src/style.css    design tokens on :root (tungsten accent --key), layout, panel
admin.html       admin page (noindex): sign-in, models list/upload/delete, reels list/upload/delete
src/admin.js     admin logic; checks admin via rpc('is_admin'), upload → insert row (removes file if insert fails)
src/admin.css    admin styles (same tokens as style.css)
src/supabase.js  shared client, bucket names, MAX_UPLOAD_MB (50), publicUrl()
src/thumbnail.js admin-only loadGltf(url) / renderThumbnail(gltf) → 800×600 WebP (Studio preset, fixed 3/4 view) / disposeGltf()
src/edgeLoops.js admin-only makeEdgeFile(objFile, gltf): .obj → aligned lines-only "<uuid>.edges.glb"
src/objEdges.js  parseObjEdges(text): unique polygon edges + quad/tri/n-gon counts (pure; runs in objEdges.worker.js)
supabase/setup.sql  tables, RLS, buckets, storage policies; admin UUID lives only in is_admin()
public/favicon.png  site icon (512×512), linked from all three pages; public/ is copied to dist/ as-is
vite.config.js   multi-page build inputs
.claude/skills/  implement-feature (how to plan, build, check and hand over a change: follow it for
                 every feature) and test-locally (browser tests against scripts/mock_supabase.py)
```

## Rules

1. **Git lives in this folder only.** The parent `~/Documents/Projects` is a separate repo
   with unrelated projects — never commit from there.
2. **One loading entry point:** every model goes through `loadModel(url, fileSize, name, edgesUrl)`,
   the reel list through `loadReels()` in `reel.js`. Models get their Supabase public URL from
   `loadContent()` in `main.js` — don't add a second loading path.
3. **Always dispose.** Any new GPU resource (geometry, material, texture, skeleton,
   override material) must be released in `clearModel()`.
4. **Never mutate original materials.** View modes swap `mesh.material`; originals live in
   `originalMaterials`, overrides in `overrideCache` (keyed by original material, one per
   material slot). Originals are restored before disposal.
5. **No CDNs.** Draco/Basis decoders are resolved by three.js via `import.meta.url` and
   bundled by Vite automatically — don't call `setDecoderPath`/`setTranscoderPath`.
6. Import addons from `three/addons/...`. Use `THREE.Timer` (`Clock` is deprecated since r183)
   and `PCFShadowMap` (`PCFSoftShadowMap` was removed).

## Key behaviour

- **Pages:** `/` lists models (no three.js loaded). Clicking a card opens
  `viewer.html?model=<id>` — that URL is the share link. The viewer's `loadContent()` fetches
  that one row + the reels; no `?model` → redirect to `/`; unknown id → "Model not found"
  via `showEmpty()` (`#drop`). Cards show `thumbnail_path` from the `thumbnails` bucket, or a cube icon if none / it fails to load.
- **Loading:** `.glb` only, ≤ 50 MB (bucket limit). Draco, meshopt and KTX2 supported. A load
  counter (`loadId`) ensures only the latest load is shown; stale results are disposed.
- **Framing:** `frameModel()` centres on x/z, sits the model on y = 0 and fits the camera.
  Grid size and offset, ground, shadow camera and `normalBias` all scale with `maxDim`.
- **View modes are combinable:** `surfaceMode` (Textured / Clay / Normals, one at a time,
  or `null`) plus `showWire`. At least one is always on. Clicking the active surface turns it
  off only while Wireframe is on.
  - Wireframe alone → per-material wireframe overrides (`applyViewMode()`).
  - Wireframe + surface → `render()` does a second pass with `scene.overrideMaterial = wireOverlay`
    (grid/ground/background hidden, shadow map not redrawn, `autoClear` off). `wireOverlay` pulls
    lines towards the camera in the vertex shader so back-facing lines stay hidden.
  - `renderer.info.autoReset` is off and reset once per frame, so perf stats include both passes.
  - **Edge loops:** if the row has `topology_path`, `loadModel()` also loads that edges file and
    `setModel()` adds its lines as `edgeLines` (child of the model, shared `edgeMaterial`, same
    pull-towards-camera shader). Then Wireframe shows `edgeLines` instead of triangles: alone, meshes
    get the invisible `shadowOnly` material (keeps the ground shadow, back edges visible); over a
    surface, lines draw in the main pass and the overlay pass is skipped. Animated models ignore the
    edges file (an .obj can't follow the animation). Perf panel adds quad/tri/n-gon and edge counts
    (from the file's extras). A failed edges load falls back to the triangle wireframe.
- **Overrides** keep the original `side`. Clay keeps alpha cut-outs by replacing
  `#include <map_fragment>` with an alpha-only sample (`ALPHA_ONLY_MAP`).
- **No local files on the public site:** no upload button or drag & drop; `window` handlers stop
  the browser opening dropped files.
- **Perf panel:** refreshes every 0.5 s while visible. Model triangle/vertex counts
  include instancing.
- **Animations:** first clip auto-plays; the mixer is stopped and uncached on model change.
- **Lighting:** presets (Studio / Sunset / Night / Neutral) set env map, key light, hemisphere
  fill, exposure and backdrop colours, and sync the panel. Any manual change clears the preset
  highlight. Env textures are generated once per preset and cached for the app's lifetime.
- **Light dial:** top-down view; angle = azimuth, distance from centre = elevation (centre =
  overhead, min 5°). Arrow keys adjust it. Key light distance = `sceneScale * 5`.
- **Backgrounds:** Gradient = transparent canvas (`alpha: true`) over the CSS gradient on
  `#viewer` (`--bg-top/--bg-bottom`); Solid = `scene.background` colour; Environment =
  env map with `backgroundBlurriness`. Ground is a `ShadowMaterial` shadow catcher.
- **Turntable:** `controls.autoRotate`, updated with `controls.update(dt)`.
- **Panel:** open by default on desktop (view offset keeps the model centred beside it),
  bottom sheet closed by default at ≤ 760 px.
- **Demo reels:** every `reels` row, oldest first, MP4/WebM/MOV ≤ 50 MB each, in one `<dialog>`.
  With 2+ reels a numbered playlist shows under the player and each video plays on into the
  next. Reel button hidden when there are none. Admin uploads several files at once (all are
  checked before any upload, then uploaded one by one) and deletes reels individually (row first,
  then file).
- **Admin:** sign-in → `rpc('is_admin')` decides dashboard vs "No admin access". Upload =
  thumbnail (rendered from the local file; failure doesn't block) → model upload → row insert;
  uploaded files are removed if a later step fails. Delete = row first, then model + thumbnail.
  "Make/Redo thumbnail" renders from the public URL, updates `thumbnail_path`, removes the old image.
  `thumbnail.js` keeps one hidden renderer for the page's lifetime; its own GLTFLoader is admin-only.
  Upload reads the local .glb once: optional .obj → edges file first (needs the model's original
  placement), then thumbnail (moves the model). Nothing is uploaded until both succeed.
- **Edge loops (.obj):** read in a worker; edges keyed by position index (UV seams don't double).
  Aligned to the .glb by trying Y-up/Z-up × 4 turns, uniform scale + offset from bounding boxes, then
  scoring the mean distance from sampled OBJ vertices to the nearest .glb vertex (grid lookup);
  > 0.5 % of the model size → rejected as "doesn't line up". All-triangle OBJs are rejected
  (nothing gained). The .obj itself is never uploaded. Per model: Add / Replace / Remove .obj.
  Tables need explicit GRANTs (new Supabase projects don't add them) — see `setup.sql`.

## Testing checklist

- [ ] Tree model loads centred on the ground; double-sided parts visible
- [ ] Wireframe overlays Textured / Clay / Normals; wireframe alone works; can't deselect the last active mode
- [ ] Overlay works on an animated (skinned) model
- [ ] Clay keeps cut-outs on an alpha-tested model (e.g. Khronos `AlphaBlendModeTest`)
- [ ] Draco, meshopt and KTX2 samples load (Khronos glTF Sample Assets)
- [ ] Admin: non-`.glb` / > 50 MB rejected; wrong password rejected; dropping a file on the public site does nothing
- [ ] GPU geometry/texture counts in the perf panel return to the same values after loading another model
- [ ] `/` lists all models; a card opens the viewer; back arrow returns; bad `?model` id → "Model not found"; no id → redirect to `/`
- [ ] Animated model plays; switching models stops it
- [ ] Each lighting preset changes light, reflections and backdrop; dial moves the shadow
- [ ] Gradient / Solid / Environment backgrounds work, also with the wireframe overlay
- [ ] Reels: multi-file upload in admin; playlist plays on both public pages and advances on end; delete removes row + file; no reels → button hidden
- [ ] Upload makes a thumbnail that matches the viewer; "Make thumbnail" works on older models; delete removes it
- [ ] Edge loops: .obj with the .glb (or Add .obj later) shows quads in Wireframe alone and over each surface;
  Z-up / cm / turned OBJs line up; triangulated or different-shape OBJ rejected; Remove .obj → triangles again
- [ ] Panel toggles; phone width shows a bottom sheet
- [ ] Resize doesn't stretch; `npm run build && npm run preview` works

## Known notes

- `npm audit` reports a high-severity ReDoS in `picomatch` via Vite 8 (dev-server only,
  not shipped in `dist/`). Its suggested fix downgrades Vite — wait for an upstream update instead.
- Build warns about a >500 kB chunk (three.js). Fine for now; code-split only if load time matters.

## Roadmap

**Phase 2 — admin-managed content (Supabase)** — built except gallery/thumbnails and deployment
- Public site (`abc.com`) is view-only: no upload/delete UI. Admin page (`abc.com/admin`,
  separate Vite entry `admin.html`) handles upload/delete after sign-in. Public sign-ups off;
  RLS allows insert/delete only for the admin account. Reel moves to admin upload too.
- Storage bucket `models` (public read, ≤ 50 MB per file); table `models`
  (`id`, `name`, `path`, `size_bytes`, `thumbnail_path`, `owner_id`, `created_at`).
- Upload: validate → upload to storage → insert row → `loadModel(publicUrl, size)`.
- TODO: deploy (Vercel/Netlify), rewrite `/admin` → `admin.html`, set `VITE_*` env vars on the host.
- Share links: `?model=<id>`.
- Anyone can view; only the admin can upload or delete (enforced by RLS, not the URL).
- Row Level Security on table and bucket; enforce size/type limits server-side.

**Later:** HDRI file switcher, bounding-box view, UV checker, screenshot button, animation clip picker.
