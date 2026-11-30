# Architecture

How the GLB Viewer is put together: what runs where, how data moves, and why it is built this
way. For coding rules and day-to-day notes see [`claude.md`](claude.md); for setup see
[`README.md`](README.md).

## Contents

1. [Overview](#1-overview)
2. [System context](#2-system-context)
3. [Pages and bundles](#3-pages-and-bundles)
4. [Module map](#4-module-map)
5. [Data model](#5-data-model)
6. [Security model](#6-security-model)
7. [Key flows](#7-key-flows)
8. [Viewer rendering](#8-viewer-rendering)
9. [Build, environments and deploy](#9-build-environments-and-deploy)
10. [Limits](#10-limits)
11. [Design decisions](#11-design-decisions)
12. [Extending the project](#12-extending-the-project)

---

## 1. Overview

A portfolio site for 3D models. Visitors (interviewers) browse a list of models, open one in a
three.js viewer and switch between Textured, Wireframe, Clay and Normals views with studio
lighting. One admin uploads models, thumbnails, optional `.obj` "edge loops" and demo-reel videos.

There is **no backend server of our own**:

- **Cloudflare** hosts the built static files (HTML, JS, CSS, decoders).
- **Supabase** is the backend: Postgres tables, file storage and login.
- The **browser** does all the work — it reads and writes Supabase directly, renders the 3D
  view, makes thumbnails and converts `.obj` files.

Security comes from Supabase's Row Level Security (RLS), not from hiding code: everyone may
read, only the admin account may write.

## 2. System context

```mermaid
flowchart LR
  V["Visitor browser<br/>index.html · viewer.html"]
  A["Admin browser<br/>admin.html"]
  CF["Cloudflare<br/>static files from dist/"]
  subgraph SB["Supabase project"]
    DB[("Postgres<br/>models · reels<br/>RLS + is_admin()")]
    ST[("Storage buckets<br/>models · reels · thumbnails")]
    AU["Auth<br/>email + password"]
  end
  V -- "1 load app" --> CF
  A -- "1 load app" --> CF
  V -- "2 read rows (anon key)" --> DB
  V -- "3 download .glb / video / image" --> ST
  A -- "sign in" --> AU
  A -- "insert / update / delete rows (admin token)" --> DB
  A -- "upload / remove files (admin token)" --> ST
```

Cloudflare never sees model data: the browser downloads files straight from Supabase Storage
public URLs.

There are two copies of this setup — **dev** and **live** — each with its own Cloudflare
deployment and its own Supabase project (see [§9](#9-build-environments-and-deploy)).

## 3. Pages and bundles

Vite builds three separate pages (`vite.config.js`). Shared code is split into shared chunks, so
the home page never downloads three.js and admin-only tools never reach visitors.

| Page | Entry | Purpose | JS it loads (gzipped) |
|---|---|---|---|
| `/` (`index.html`) | `src/gallery.js` | Model cards, demo reel button | page 1 KB + Supabase client 56 KB + reel 1 KB — **no three.js** |
| `/viewer.html?model=<id>` | `src/main.js` | 3D viewer for one model (the share link) | page 10 KB + three.js 195 KB + Supabase 56 KB + reel 1 KB |
| `/admin` (`admin.html`) | `src/admin.js` | Sign-in, uploads, deletes (noindex) | page 17 KB + three.js 195 KB + Supabase 56 KB; OBJ worker 2 KB on demand |

Draco (~90 KB) and Basis/KTX2 (~250 KB) decoders are bundled as separate files and fetched only
when a model uses that compression. The three.js chunk is named after `lighting.js` because that
is the first shared module that imports it.

## 4. Module map

```mermaid
flowchart TB
  subgraph Public
    gallery["gallery.js<br/>home page"]
    main["main.js<br/>viewer"]
  end
  subgraph Admin["Admin only"]
    admin["admin.js"]
    thumb["thumbnail.js<br/>loadGltf · renderThumbnail"]
    edges["edgeLoops.js<br/>makeEdgeFile"]
    worker["objEdges.worker.js"]
    parse["objEdges.js<br/>parseObjEdges"]
  end
  subgraph Shared
    supa["supabase.js<br/>client · buckets · limits · publicUrl"]
    reel["reel.js<br/>reel playlist dialog"]
    light["lighting.js<br/>presets · env maps"]
    three(["three.js + addons"])
  end
  gallery --> supa
  gallery --> reel
  main --> supa
  main --> reel
  main --> light
  main --> three
  reel --> supa
  admin --> supa
  admin --> thumb
  admin --> edges
  thumb --> light
  thumb --> three
  edges --> three
  edges -. "new Worker()" .-> worker
  worker --> parse
  light --> three
```

| Module | Responsibility |
|---|---|
| `supabase.js` | Creates the one Supabase client from `VITE_*` env vars; bucket names; `MAX_UPLOAD_MB`; `publicUrl()`. `isConfigured` is false when the env vars were missing at build time. |
| `gallery.js` | Fetches all models (newest first) and renders cards with `textContent`; thumbnail or cube icon fallback. |
| `main.js` | The viewer: renderer, scene, loaders, framing, view modes, lighting UI, background, turntable, perf panel, render loop, `loadContent()` / `loadModel()`. |
| `lighting.js` | Four presets (Studio, Sunset, Night, Neutral); `createEnvironmentCache()` builds each PMREM environment once. Shared with thumbnails so they match the viewer. |
| `reel.js` | `loadReels()` fetches every reel (oldest first), fills the playlist dialog, wires `#reelBtn`. Used by both public pages. |
| `admin.js` | Auth state, `is_admin` check, model upload / delete / thumbnail / `.obj`, reel upload / delete. |
| `thumbnail.js` | One hidden renderer for the page's lifetime; `loadGltf()`, `renderThumbnail(gltf)` → 800×600 WebP, `disposeGltf()`. |
| `edgeLoops.js` | `.obj` → aligned, lines-only `<uuid>.edges.glb` (see [§7.3](#73-edge-loops-obj--edges-file)). |
| `objEdges.js` / `.worker.js` | Pure OBJ parser (unique polygon edges + quad/tri/n-gon counts), run in a Web Worker. |

## 5. Data model

Defined in [`supabase/setup.sql`](supabase/setup.sql).

```mermaid
erDiagram
  MODELS {
    uuid id PK
    text name "1-120 chars"
    text path "file in models bucket, unique"
    bigint size_bytes "1 B - 50 MB"
    text thumbnail_path "file in thumbnails bucket, nullable"
    text topology_path "edges file in models bucket, nullable"
    uuid owner_id "auth.uid() of the admin"
    timestamptz created_at
  }
  REELS {
    uuid id PK
    text name "1-120 chars"
    text path "file in reels bucket, unique"
    bigint size_bytes "1 B - 50 MB"
    uuid owner_id
    timestamptz created_at
  }
```

Rows store **paths**, never URLs; the app builds public URLs with `publicUrl(bucket, path)`.

| Bucket | Public read | Size limit | Allowed types | Files |
|---|---|---|---|---|
| `models` | yes | 50 MB | `model/gltf-binary` | `<uuid>.glb` (model), `<uuid>.edges.glb` (edge loops) |
| `reels` | yes | 50 MB | mp4, webm, quicktime | `<uuid>.<ext>` |
| `thumbnails` | yes | 2 MB | webp, png | `<uuid>.webp` |

Random UUID file names mean uploads never overwrite each other, and a file's URL never points at
new content.

## 6. Security model

| Layer | What it does |
|---|---|
| Anon key in the bundle | Public by design. It only identifies the project; it grants nothing RLS doesn't allow. The service_role key is **never** used in the frontend. |
| `GRANT`s | Open each table to the API roles: `select` for everyone, `insert`/`delete` for signed-in users, `update` only on `thumbnail_path` and `topology_path`. |
| RLS policies | Reads: `using (true)`. Writes: only when `public.is_admin()` is true. Inserts also require `owner_id = auth.uid()`. |
| `public.is_admin()` | `auth.uid() = '<admin uuid>'`. The admin's id lives only here. The admin page calls `rpc('is_admin')` to choose its view, but the database enforces it either way. |
| Storage policies | Upload / list / delete in all buckets only for `is_admin()`; public buckets serve files by URL without a policy. |
| Bucket limits | Size and MIME limits are enforced by Supabase, mirrored in the admin UI for friendly errors. |
| Auth | Email + password for the single admin. Public sign-ups must be turned off in each project (Authentication → Sign In / Providers). |
| Page safety | Database text is inserted with `textContent`; `admin.html` is `noindex`; the public site ignores dropped files. |

The admin page's checks (file type, `glTF` magic bytes, size) are for convenience only — the
real boundary is RLS + storage policies + bucket limits.

## 7. Key flows

### 7.1 Visitor opens a model

```mermaid
sequenceDiagram
  participant B as Browser (viewer.html)
  participant DB as Supabase DB
  participant S as Supabase Storage
  B->>DB: select name, path, size_bytes, topology_path where id = ?model
  B->>DB: select reels order by created_at (in parallel)
  Note over B,DB: unknown id → "Model not found"<br/>no ?model → redirect to /<br/>column missing → retry without topology_path
  par
    B->>S: GET models/<uuid>.glb
  and
    B->>S: GET models/<uuid>.edges.glb (if any, on failure: triangle wireframe)
  end
  B->>B: loadModel → setModel → frameModel → applyViewMode
```

`loadModel(url, fileSize, name, edgesUrl)` is the **only** way a model gets on screen. A load
counter (`loadId`) makes sure only the newest request is shown; stale results are disposed.

### 7.2 Admin uploads a model

All local work happens first, so a bad file stops the upload with nothing to clean up:

```mermaid
sequenceDiagram
  participant A as Admin browser
  participant W as OBJ worker
  participant S as Storage
  participant DB as Database
  A->>A: validate .glb (extension, "glTF" magic, ≤ 50 MB) and .obj (≤ 200 MB)
  A->>A: loadGltf(local file)
  opt .obj chosen
    A->>W: parse OBJ
    W-->>A: edges + counts
    A->>A: align to .glb, export edges.glb (reject if no match / all triangles)
  end
  A->>A: renderThumbnail (failure does not block)
  A->>S: upload thumbnail, model, edges file
  A->>DB: insert row (name, path, size, thumbnail_path, topology_path)
  Note over A,S: any failure after an upload → remove the files uploaded so far
```

Other admin actions follow the same safety rules:

- **Delete model**: delete the row first, then the model, edges and thumbnail files. A leftover
  file is harmless; a row pointing at a missing file would break the public site.
- **Make / Redo thumbnail** and **Add / Replace .obj**: build from the public `.glb`, upload the
  new file, update the one column, then remove the old file.
- **Remove .obj**: set `topology_path` to null, then remove the file.

### 7.3 Edge loops (.obj → edges file)

`.glb` stores triangles only, so its wireframe shows a diagonal across every quad. An `.obj` of
the same model keeps the real polygons. The admin page turns it into a small lines-only `.glb`:

1. **Parse** (`objEdges.js`, in a worker): read `v`, `f` and `l` lines; collect unique edges keyed
   by position index (UV seams don't double lines); count quads, triangles, n-gons.
2. **Align** (`edgeLoops.js`): try Y-up and Z-up × 4 turns; for each, scale and move the OBJ's
   bounding box onto the `.glb`'s; score by the mean distance from ~3,000 sampled OBJ vertices to
   the nearest `.glb` vertex (grid lookup). Keep the best; reject if it is above 0.5 % of the
   model size.
3. **Export**: `GLTFExporter` writes `LineSegments` as binary glTF with the counts in the node's
   extras.

The `.obj` itself is never uploaded. The viewer loads the edges file with the same `GLTFLoader`
as models, so there is still a single loading path.

### 7.4 Demo reels

Admin uploads one or more videos (all checked first, then uploaded one by one; each = file +
row). Both public pages call `loadReels()`, which lists every reel oldest first. The dialog shows
a numbered playlist when there are two or more and plays straight through.

## 8. Viewer rendering

**Scene graph**

```
scene
├── HemisphereLight (fill)        ← preset
├── DirectionalLight (key, shadows) ← preset + light dial; distance = model size × 5
├── GridHelper                     ← scaled to the model
├── ground: ShadowMaterial plane   ← shadow catcher, works on any background
└── model (gltf.scene)             ← centred on x/z, standing on y = 0
    ├── meshes…                    ← materials swapped by view mode
    └── edgeLines (optional)       ← LineSegments from the edges file
```

**View modes** are two independent pieces of state: `surfaceMode` (`textured` / `clay` /
`normals` / `null`) and `showWire`. At least one is always on.

| State | Without edges file | With edges file |
|---|---|---|
| Surface only | original or override materials | same |
| Wireframe only | per-material wireframe overrides | meshes get invisible `shadowOnly` material; `edgeLines` shown |
| Surface + Wireframe | second render pass with `scene.overrideMaterial = wireOverlay` | `edgeLines` drawn in the main pass; no second pass |

Overlay lines are pulled slightly towards the camera in the vertex shader so they win the depth
test against the surface they sit on. Original materials are never changed: overrides live in
`overrideCache`, originals in `originalMaterials`, and both are restored/disposed in
`clearModel()`.

**Other parts**

- **Lighting presets** set the environment map, key and fill lights, exposure and backdrop colours.
  Each PMREM environment is generated once and cached for the page's lifetime.
- **Backgrounds**: Gradient is a transparent canvas over a CSS gradient; Solid is a scene colour;
  Environment shows the env map, blurred.
- **Framing** scales the camera clip planes, grid, ground, shadow camera and shadow bias with the
  model's largest dimension.
- **Render loop**: `setAnimationLoop` with `THREE.Timer`. It updates the animation mixer and
  OrbitControls (damping, turntable), renders, and refreshes the perf panel every 0.5 s.
  `renderer.info` is reset once per frame so the stats include both passes.

## 9. Build, environments and deploy

```mermaid
flowchart LR
  code["GitHub repo<br/>branches: feature/* → dev → main"]
  code -- "dev branch" --> cfd["Cloudflare build (dev)<br/>npm run build"]
  code -- "main branch" --> cfl["Cloudflare build (live)<br/>npm run build"]
  cfd --> sbd[("Supabase dev project")]
  cfl --> sbl[("Supabase live project")]
```

- **Build**: `npm run build` (Vite) → `dist/`. `wrangler.jsonc` serves `dist/` as static assets
  with `html_handling: auto-trailing-slash`, so `/admin` serves `admin.html`.
- **Config is baked in at build time.** `VITE_SUPABASE_URL` and `VITE_SUPABASE_ANON_KEY` are read
  by Vite during the build, so they must be set as **build** variables on the host. Without them
  the site shows "This site isn't configured yet". Locally they come from `.env.local`
  (git-ignored).
- **Database changes are manual.** SQL from `setup.sql` is run by hand in each Supabase project
  (dev first, live before merging to `main`). Code that reads a new column keeps working on a
  project that hasn't been migrated yet.
- **Branches**: features are built on `feature/*` from `dev`, merged to `dev` (dev site), then to
  `main` (live site).

## 10. Limits

| Limit | Value | Where it comes from |
|---|---|---|
| Model / reel file | 50 MB | Supabase free plan per-file cap; bucket `file_size_limit`; table check; `MAX_UPLOAD_MB` |
| Thumbnail | 2 MB (an 800×600 WebP is far smaller) | `thumbnails` bucket |
| `.obj` for edge loops | 200 MB | Browser memory only (`MAX_OBJ_MB`); never uploaded |
| Storage / downloads | ~1 GB / ~5 GB per month | Supabase free plan (check the Usage page) |
| Wireframe line width | 1 px | WebGL limit |
| Edge loops on animated models | not shown (triangle wireframe instead) | an `.obj` has no rig to follow the animation |

## 11. Design decisions

| Decision | Why |
|---|---|
| No backend of our own; browser → Supabase | One admin, simple CRUD and file hosting. RLS gives real security without running a server. Free tiers cover a portfolio. |
| Three separate pages | The home page stays light (no three.js); admin tools never ship to visitors. |
| Thumbnails rendered in the admin's browser | Same renderer, lighting and backdrop as the viewer, so thumbnails match; no image server needed. |
| `.obj` converted to an edges file in admin | Visitors download a small lines-only `.glb` with the loader they already have; alignment errors are caught at upload, not in front of an interviewer. |
| Validate and process before uploading; row-first delete | A failed step never leaves a broken row on the public site, and orphan files are removed. |
| Paths in rows, UUID file names | No overwrites; a URL always means the same file; the storage host can change without editing rows. |
| One `loadModel()` / `loadReels()` path, explicit disposal | Predictable loading, no GPU memory leaks when switching content. |
| Decoders bundled, no CDNs | No third-party host to fail or be blocked; decoder versions always match three.js. |

## 12. Extending the project

Before building anything, follow the project skills in `.claude/skills/`: **implement-feature**
(planning, precautions, format, hand-over) and **test-locally** (browser tests against a fake
Supabase).

| To add… | Touch |
|---|---|
| A view mode | `viewer.html` button; `makeOverrides()` + `applyViewMode()` in `main.js`; dispose in `clearModel()` |
| A lighting preset | `PRESETS` in `lighting.js` (the panel builds its buttons from it) |
| A column or table | `setup.sql` (definition + migration block + GRANT + RLS); admin + readers; a fallback for un-migrated projects |
| A new upload type | Validation and processing in `admin.js` before upload; bucket MIME list in `setup.sql`; cleanup on failure |
| A setting shared by pages | `supabase.js` (constants) or a new shared module — keep three.js out of `gallery.js` |
