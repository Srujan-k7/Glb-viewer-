---
name: implement-feature
description: How to plan, build, check and hand over any change to this GLB viewer project (viewer, gallery, admin page, Supabase tables/storage, Cloudflare deploy). Use this whenever the user asks to add, change, fix or remove a feature, build something new (e.g. new view modes, upload types, reels, thumbnails, edge loops), touch setup.sql or the database, or says things like "build it", "implement", "add support for", "make it so that…" — even for changes that look small.
---

# Implementing a change in the GLB viewer

This project is a portfolio site that interviewers look at, so a broken public page costs more
than a slow feature. The owner reviews every change before it is committed. The steps below exist
because each one prevented a real problem while this project was built.

Read `claude.md` (project rules, structure, key behaviour) before starting. It is the source of
truth for how the code is organised; this skill is about *how to work*.

## 1. Understand and plan before writing code

- Restate the request in one or two sentences, in plain words. The user writes informal English
  and often relays requests from someone else (e.g. an artist friend); make sure you build what
  they actually need, not only what the words say.
- For anything bigger than a few lines, **explain the plan first and wait for a go-ahead**. The
  user likes to "go through it" before building. A good plan covers: how it works end to end
  (admin → Supabase → public viewer), which files change, any database change, limits and
  trade-offs, and the open decisions — each with the default you will use, so they can just say
  "yes, build it".
- Say honestly when something is harder than it sounds and why (e.g. three.js loaders
  triangulate every face, so "just support FBX/OBJ" does not give quads by itself).

## 2. Git: where the work goes

The user wants to review changes in their **main project folder** on a **new branch**, and
commits/pushes themselves.

- Start from the latest `dev`: `git fetch`, check `git status` is clean, then
  `git switch -c feature/<short-name> dev`. Ask before touching uncommitted work you did not make.
- **Do not commit or push** unless the user asks in that conversation.
- If this session runs in a git worktree and a safety hook blocks edits to the main folder:
  build and test in the worktree (detached at the same `dev` commit), then move the result over —
  `git add -N <new files>` and `git diff --binary > patch`, `git apply --check` then `git apply` in
  the main folder, compare every file with `cmp`, and finally clean the worktree copy so only one
  copy exists. Tell the user that this is what happened.
- Never commit from the parent `~/Documents/Projects` folder (a different repo).

## 3. Precautions while building

Project rules from `claude.md` (one loading entry point, always dispose GPU resources, never
mutate original materials, no CDNs, `three/addons/...` imports, `THREE.Timer`) all apply. On top
of those:

**Public site safety**
- The public viewer must keep working if something optional is missing: a failed extra file
  (thumbnail, edges file, reel) falls back quietly with a `console.warn`, never a blank page.
- Put user/database text into the page with `textContent`, never `innerHTML`.
- Admin-only code (exporters, parsers, thumbnail rendering) must not end up in the public bundle.
  After `npm run build`, check the chunk sizes of `viewer-*.js` / `main-*.js` did not grow
  unexpectedly.

**Supabase**
- Any table/column/policy change goes into `supabase/setup.sql` in two ways: in the main
  definitions (for a fresh project) and as a short, re-runnable migration block at the end
  (`add column if not exists`, `grant …`) for existing projects.
- New tables need explicit `GRANT`s — new Supabase projects do not add them — plus RLS policies.
  Writes are admin-only via `public.is_admin()`; reads are public.
- There are **two** Supabase projects (dev and live). The user must run SQL by hand in each; you
  cannot reach them. Give the exact SQL and the click path (SQL Editor → New query → Run).
- Code that reads a new column should survive a database that has not been migrated yet (retry
  without the column, or treat it as missing), because Cloudflare may deploy before the SQL runs.
- Only the anon key goes in the frontend (`VITE_*` vars are public). Never the service_role key.
- `VITE_*` values are baked in **at build time**: a host build without them shows
  "not configured". Remind the user to set them as *build* variables on Cloudflare.

**Uploads (admin)**
- Validate everything (type, magic bytes, size, other inputs) **before** uploading anything, so a
  bad file leaves nothing behind.
- Do local processing (thumbnails, conversions) before uploads too.
- Track every uploaded path; if a later step fails, remove those files.
- Delete = database row first, then the files (a leftover file is harmless; a row pointing at a
  missing file breaks the public site).
- The 50 MB limit lives in three places: Supabase plan, bucket `file_size_limit` + table check in
  `setup.sql`, and `MAX_UPLOAD_MB` in `src/supabase.js`. Change all of them together or none.
- Long work (parsing big files) goes in a Web Worker so the page does not freeze.

## 4. Code format

- Vanilla JS ES modules, no framework. One file per concern in `src/`; admin-only modules say so
  in their first comment line.
- A short comment at the top of each new file: what it does and where it is used.
- JSDoc on exported functions (what it returns, what it throws). Comments explain **why**, not
  what the next line does.
- Small named functions over long handlers; reuse existing helpers (`setStatus`, `removeQuietly`,
  `uploadNew`, `formatSize`, `publicUrl`) instead of writing new ones.
- User-facing text: plain, friendly sentences with curly quotes and apostrophes (“ ” ’), that say
  what happened and what to do next ("Export it again with “Triangulate” turned off.").
  Status lines use the kinds `ok`, `warn`, `error`.
- Styles: reuse the CSS tokens (`--key`, `--line`, `--muted`, …); check phone width (≤ 760 px).
- Keep diffs focused: no drive-by refactors unless they remove duplication you are touching.

## 5. Check it works

1. `npm run build` must pass.
2. Test the real flows in the browser against the fake Supabase — use the **test-locally**
   skill. Cover the happy path, every rejection/error message, cleanup (files left in storage
   match the rows), the public pages, phone width, and that existing behaviour did not change.
3. Pure logic (parsers, maths) can also get a quick Node script with `node:assert`.
4. Clean up: stop servers, remove temporary `.claude/launch.json`, `dist/`, test files.
5. Update `claude.md`: structure list, key behaviour, testing checklist. Update `setup.sql` if the
   database changed.

## 6. Hand over

End with a short report in plain, simple English:

- **What changed** — for the admin page and for the public site, in user terms.
- **What the user must do** — SQL to run (dev first, live before merging to `main`), env vars,
  anything else, with exact steps.
- **How it was tested** — a small table of test → result, with real numbers where useful.
- **Not verified** — say clearly what could not be tested (e.g. a real Blender export, the real
  dev Supabase).
- **Where it is** — branch name, "nothing committed or pushed".
