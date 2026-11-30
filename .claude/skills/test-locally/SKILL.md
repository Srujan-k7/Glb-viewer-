---
name: test-locally
description: Test the GLB viewer's real pages (home, viewer, admin uploads/deletes, reels, thumbnails, edge loops) in the browser against a fake local Supabase, so no real data is touched and no real password is needed. Use this after any code change to this project, whenever asked to test, check, verify or try a feature, and before handing work back — even if the user only says "make sure it works".
---

# Testing locally with a fake Supabase

The app talks to Supabase straight from the browser, and the real dev/live projects hold the
owner's portfolio. Testing against them risks real data and needs the owner's password, which
you must not type. Instead, run `scripts/mock_supabase.py` — a small fake Supabase that covers
everything the app uses — and point a Vite dev server at it. It accepts any login, so a throwaway
email/password like `admin@test.local` / `mock-only-123` is fine.

## 1. Start the two servers

Pick a scratch folder for the fake storage (use the session scratchpad, not the repo), and put
any test input files (models, videos, OBJs) in `<storage>/src/`.

Create a temporary `.claude/launch.json` in the folder you are working in (remove it when done):

```json
{
  "version": "0.0.1",
  "configurations": [
    {
      "name": "mock-supabase",
      "runtimeExecutable": "python3",
      "runtimeArgs": ["<abs path>/.claude/skills/test-locally/scripts/mock_supabase.py",
                      "--storage", "<abs scratch path>/storage", "--port", "54329"],
      "port": 54329,
      "url": "http://127.0.0.1:54329"
    },
    {
      "name": "vite-mock",
      "runtimeExecutable": "env",
      "runtimeArgs": ["VITE_SUPABASE_URL=http://127.0.0.1:54329", "VITE_SUPABASE_ANON_KEY=test-anon",
                      "npx", "vite", "--port", "5180", "--strictPort"],
      "port": 5180
    }
  ]
}
```

Start both with `preview_start` (mock first). A `url` in launch.json must be a bare origin —
no path — or the entry is refused. Environment variables given this way win over `.env.local`, so
the user's real keys are never used. Optional flags: `--seed seed.json` for starting rows
(`{"models": [{...}], "reels": [{...}]}`), `--not-admin` to test the "No admin access" screen.

## 2. Drive the pages

- Home `http://localhost:5180/`, viewer `/viewer.html?model=<id>`, admin `/admin.html`.
- Sign in by setting `#email` / `#password` and calling `requestSubmit()` on `#loginForm`.
- File inputs can't be clicked open by automation. Fetch the file from the mock and set it:

```js
const file = async (name) => new File([await fetch('http://127.0.0.1:54329/storage/v1/object/public/src/' + name).then(r => r.blob())], name);
const dt = new DataTransfer(); dt.items.add(await file('model.glb'));
document.getElementById('modelFile').files = dt.files;
document.getElementById('modelForm').requestSubmit();
```

  For per-row hidden inputs (e.g. "Add .obj"), set `.files` the same way and dispatch a
  `change` event. Replace `window.confirm = () => true` before clicking Delete/Remove.
- Wait for the form's submit button to be enabled again, then read `#modelStatus` /
  `#reelStatus` text and class (`ok` / `warn` / `error`).
- For the viewer, an `<iframe>` on the same origin lets you load several models in one script
  and read the perf panel (`[data-toggle=perf]`) — draw calls, triangles, edge counts.
- Take screenshots for anything visual (view modes, overlays, layout) and check the phone
  layout with `resize_window` preset `mobile` (reset to `desktop` afterwards).

## 3. Check the results, not just the messages

- `GET http://127.0.0.1:54329/__db` returns every row and every stored file. After each flow,
  confirm files and rows match: no orphan files after a rejected or failed upload, nothing left
  after a delete.
- Force failures to test cleanup: a row whose name starts with `FAIL` is rejected on insert;
  point a row at a missing file with a `PATCH` to `/rest/v1/<table>?id=eq.<id>`.
- `GET /__missing_column?name=<column>` makes selects with that column fail with 42703 (as on a
  database that hasn't been migrated yet); call it again to switch it back. Use this whenever a
  change adds a column, to prove the public viewer still works before the SQL is run.
- Read the console (`read_console_messages`, errors only) on every page you tested.
- Make test inputs small and deliberate. For geometry, a short Python script that writes a
  minimal binary glTF (positions + indices) and a matching OBJ is enough; include bad inputs
  (wrong type, wrong shape, too big) as well as good ones.

## 4. Clean up

Stop both servers (`preview_stop`), delete the temporary `.claude/launch.json`, and remove any
`dist/` you built. Leave nothing in the repo that the user did not ask for.

## What the mock does not cover

It does not enforce RLS, storage policies, bucket MIME/size limits, or real auth. Say so when
reporting, and tell the user which checks still need the real dev Supabase (e.g. running new SQL,
a permission rule, a real file from the artist).
