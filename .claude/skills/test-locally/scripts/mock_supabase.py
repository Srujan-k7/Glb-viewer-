#!/usr/bin/env python3
"""Fake Supabase for testing the GLB viewer locally. No real data is ever touched.

Covers what the app uses:
  REST   GET/POST/PATCH/DELETE /rest/v1/<table>  (filters eq. / in., order, limit, select)
         POST /rest/v1/rpc/is_admin               (true, unless --not-admin)
  Auth   POST /auth/v1/token (any email/password works), GET /auth/v1/user, POST /auth/v1/logout
  Store  GET  /storage/v1/object/public/<bucket>/<path>   (with Range support for video)
         POST /storage/v1/object/<bucket>/<path>          (upload; multipart or raw)
         DELETE /storage/v1/object/<bucket>               (remove; JSON {"prefixes": [...]})

Test helpers:
  GET /__db                         rows of every table + file list of every bucket
  GET /__log                        every request so far
  GET /__missing_column?name=X      toggle: selects that include column X fail with 42703,
                                    like a database that hasn't had a migration yet
  Inserting a row whose "name" starts with FAIL returns 400 (to test cleanup after failures).

Rows live in memory; files live in --storage/<bucket>/. Put test input files in
--storage/src/ and fetch them from /storage/v1/object/public/src/<file>.

Usage: python3 mock_supabase.py --storage DIR [--port 54329] [--seed seed.json] [--not-admin]
seed.json: {"models": [{...row...}], "reels": [...]}  (id and created_at are filled in if missing)
"""
import argparse, base64, json, os, re, sys, time, uuid
from http.server import ThreadingHTTPServer, BaseHTTPRequestHandler
from urllib.parse import urlparse, parse_qs, unquote

DB = {}          # table -> list of rows
LOG = []
STATE = {'missing_columns': set(), 'admin': True, 'storage': '.'}
CONTENT_TYPES = {'.mp4': 'video/mp4', '.webm': 'video/webm', '.mov': 'video/quicktime', '.glb': 'model/gltf-binary',
                 '.webp': 'image/webp', '.png': 'image/png', '.obj': 'text/plain', '.json': 'application/json'}


def now(offset=0.0):
    return time.strftime('%Y-%m-%dT%H:%M:%S', time.gmtime(time.time() + offset)) + f'.{int(time.time() * 1e6) % 1000000:06d}+00:00'


def add_row(table, row):
    row = dict(row)
    row.setdefault('id', str(uuid.uuid4()))
    row.setdefault('created_at', now())
    DB.setdefault(table, []).append(row)
    return row


def b64(d):
    return base64.urlsafe_b64encode(json.dumps(d).encode()).rstrip(b'=').decode()


def fake_jwt():
    exp = int(time.time()) + 3600
    return f"{b64({'alg': 'HS256', 'typ': 'JWT'})}.{b64({'sub': 'admin', 'exp': exp, 'role': 'authenticated'})}.c2ln"


USER = {'id': 'admin', 'email': 'admin@test.local', 'aud': 'authenticated', 'role': 'authenticated',
        'app_metadata': {}, 'user_metadata': {}, 'created_at': now()}


class Handler(BaseHTTPRequestHandler):
    def log_message(self, fmt, *args):
        LOG.append(f'{self.command} {self.path}')
        sys.stderr.write(f'{self.command} {self.path}\n')

    # ---------- helpers ----------
    def cors(self):
        self.send_header('Access-Control-Allow-Origin', self.headers.get('Origin') or '*')
        self.send_header('Access-Control-Allow-Methods', 'GET,POST,PATCH,PUT,DELETE,OPTIONS,HEAD')
        self.send_header('Access-Control-Allow-Headers', self.headers.get('Access-Control-Request-Headers') or '*')
        self.send_header('Access-Control-Expose-Headers', 'Content-Range, Content-Length')

    def send_json(self, code, body):
        data = json.dumps(body).encode() if body is not None else b''
        self.send_response(code)
        self.cors()
        self.send_header('Content-Type', 'application/json')
        self.send_header('Content-Length', str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def body(self):
        n = int(self.headers.get('Content-Length') or 0)
        return self.rfile.read(n) if n else b''

    def query_rows(self):
        u = urlparse(self.path)
        table = u.path.rstrip('/').split('/')[-1]
        q = parse_qs(u.query)
        rows = DB.setdefault(table, [])
        out = list(rows)
        for key, values in q.items():
            v = values[0]
            if v.startswith('eq.'):
                out = [r for r in out if str(r.get(key)) == v[3:]]
            elif v.startswith('in.'):
                wanted = [x.strip('"') for x in v[4:-1].split(',')]
                out = [r for r in out if str(r.get(key)) in wanted]
        if 'order' in q:
            col, _, direction = q['order'][0].partition('.')
            out.sort(key=lambda r: (r.get(col) is None, r.get(col)), reverse=direction.startswith('desc'))
        if 'limit' in q:
            out = out[: int(q['limit'][0])]
        return table, out, q

    def missing_column_error(self, q):
        select = unquote(q.get('select', [''])[0])
        for col in STATE['missing_columns']:
            if col in select:
                self.send_json(400, {'code': '42703', 'message': f'column models.{col} does not exist'})
                return True
        return False

    # ---------- verbs ----------
    def do_OPTIONS(self):
        self.send_response(204)
        self.cors()
        self.end_headers()

    def do_GET(self):
        u = urlparse(self.path)
        p = u.path
        if p == '/':
            return self.send_json(200, {'mock_supabase': 'running', 'storage': STATE['storage'],
                                        'helpers': ['/__db', '/__log', '/__missing_column?name=<column>']})
        if p == '/__db':
            files = {}
            root = STATE['storage']
            for bucket in sorted(os.listdir(root)):
                d = os.path.join(root, bucket)
                if os.path.isdir(d):
                    files[bucket] = sorted(os.listdir(d))
            return self.send_json(200, {'db': DB, 'files': files})
        if p == '/__log':
            return self.send_json(200, LOG)
        if p == '/__missing_column':
            name = parse_qs(u.query).get('name', [''])[0]
            STATE['missing_columns'] ^= {name}
            return self.send_json(200, {'missing_columns': sorted(STATE['missing_columns'])})
        if p.startswith('/rest/v1/'):
            _, rows, q = self.query_rows()
            if self.missing_column_error(q):
                return
            if 'select' in q and q['select'][0] != '*':
                cols = [c.strip() for c in unquote(q['select'][0]).split(',')]
                rows = [{c: r.get(c) for c in cols} for r in rows]
            if 'vnd.pgrst.object' in (self.headers.get('Accept') or ''):
                return self.send_json(200, rows[0] if rows else None)
            return self.send_json(200, rows)
        if p.startswith('/auth/v1/user'):
            return self.send_json(200, USER)
        m = re.match(r'/storage/v1/object/public/([^/]+)/(.+)', p)
        if m:
            return self.serve_file(os.path.join(STATE['storage'], m.group(1), unquote(m.group(2))))
        self.send_json(404, {'error': f'mock has no route for GET {p}'})

    def do_HEAD(self):
        self.do_GET()

    def serve_file(self, path):
        if not os.path.isfile(path):
            return self.send_json(404, {'error': 'Object not found'})
        data = open(path, 'rb').read()
        ctype = CONTENT_TYPES.get(os.path.splitext(path)[1].lower(), 'application/octet-stream')
        rng = self.headers.get('Range')
        if rng:
            a, _, b = rng.replace('bytes=', '').partition('-')
            a = int(a)
            b = int(b) if b else len(data) - 1
            chunk = data[a:b + 1]
            self.send_response(206)
            self.send_header('Content-Range', f'bytes {a}-{b}/{len(data)}')
        else:
            chunk = data
            self.send_response(200)
        self.cors()
        self.send_header('Accept-Ranges', 'bytes')
        self.send_header('Content-Type', ctype)
        self.send_header('Content-Length', str(len(chunk)))
        self.end_headers()
        if self.command != 'HEAD':
            self.wfile.write(chunk)

    def do_POST(self):
        p = urlparse(self.path).path
        raw = self.body()
        if p == '/auth/v1/token':
            return self.send_json(200, {'access_token': fake_jwt(), 'token_type': 'bearer', 'expires_in': 3600,
                                        'expires_at': int(time.time()) + 3600, 'refresh_token': 'mock', 'user': USER})
        if p == '/auth/v1/logout':
            return self.send_json(204, None)
        if p == '/rest/v1/rpc/is_admin':
            return self.send_json(200, STATE['admin'])
        if p.startswith('/rest/v1/'):
            table = p.rstrip('/').split('/')[-1]
            data = json.loads(raw or b'{}')
            rows = data if isinstance(data, list) else [data]
            if any(str(r.get('name', '')).startswith('FAIL') for r in rows):
                return self.send_json(400, {'message': 'forced insert failure (name starts with FAIL)'})
            added = [add_row(table, r) for r in rows]
            if 'return=representation' in (self.headers.get('Prefer') or ''):
                return self.send_json(201, added)
            return self.send_json(201, None)
        m = re.match(r'/storage/v1/object/([^/]+)/(.+)', p)
        if m:
            bucket_dir = os.path.join(STATE['storage'], m.group(1))
            os.makedirs(bucket_dir, exist_ok=True)
            ctype = self.headers.get('Content-Type') or ''
            if 'multipart/form-data' in ctype:  # supabase-js sends Blobs as multipart: keep the file part
                boundary = ctype.split('boundary=')[1].encode()
                for part in raw.split(b'--' + boundary):
                    head, _, data = part.partition(b'\r\n\r\n')
                    if not data or b'cacheControl' in head:
                        continue
                    if b'Content-Type' in head:
                        raw = data[:-2] if data.endswith(b'\r\n') else data
                        break
            with open(os.path.join(bucket_dir, unquote(m.group(2))), 'wb') as f:
                f.write(raw)
            return self.send_json(200, {'Key': f'{m.group(1)}/{m.group(2)}', 'Id': str(uuid.uuid4())})
        self.send_json(404, {'error': f'mock has no route for POST {p}'})

    def do_PATCH(self):
        p = urlparse(self.path).path
        if p.startswith('/rest/v1/'):
            _, rows, _ = self.query_rows()
            changes = json.loads(self.body() or b'{}')
            for r in rows:
                r.update(changes)
            return self.send_json(200, [{'id': r['id']} for r in rows])
        self.send_json(404, {'error': f'mock has no route for PATCH {p}'})

    def do_DELETE(self):
        p = urlparse(self.path).path
        if p.startswith('/rest/v1/'):
            table, rows, _ = self.query_rows()
            ids = {r['id'] for r in rows}
            DB[table] = [r for r in DB.get(table, []) if r['id'] not in ids]
            return self.send_json(200, [{'id': i} for i in ids])
        m = re.match(r'/storage/v1/object/([^/]+)$', p)
        if m:
            body = json.loads(self.body() or b'{}')
            for name in body.get('prefixes', []):
                f = os.path.join(STATE['storage'], m.group(1), name)
                if os.path.isfile(f):
                    os.remove(f)
            return self.send_json(200, [])
        self.send_json(404, {'error': f'mock has no route for DELETE {p}'})


def main():
    ap = argparse.ArgumentParser(description=__doc__.split('\n')[0])
    ap.add_argument('--port', type=int, default=54329)
    ap.add_argument('--storage', required=True, help='folder for bucket files (created if missing)')
    ap.add_argument('--seed', help='JSON file with starting rows per table')
    ap.add_argument('--not-admin', action='store_true', help='is_admin() returns false')
    args = ap.parse_args()

    STATE['storage'] = os.path.abspath(args.storage)
    STATE['admin'] = not args.not_admin
    for bucket in ('models', 'reels', 'thumbnails', 'src'):
        os.makedirs(os.path.join(STATE['storage'], bucket), exist_ok=True)
    for table in ('models', 'reels'):
        DB.setdefault(table, [])
    if args.seed:
        seed = json.load(open(args.seed))
        for table, rows in seed.items():
            for i, row in enumerate(rows):
                row.setdefault('created_at', now(-1000 + i))  # keep seed order
                add_row(table, row)
    print(f'Mock Supabase on http://127.0.0.1:{args.port}  storage: {STATE["storage"]}', flush=True)
    ThreadingHTTPServer(('127.0.0.1', args.port), Handler).serve_forever()


if __name__ == '__main__':
    main()
