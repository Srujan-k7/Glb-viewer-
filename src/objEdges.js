/**
 * Reads the polygon faces of an OBJ file and returns its unique edges: the real quad / n-gon
 * wireframe (edge loops) that a .glb loses because glTF stores triangles only.
 *
 * Only `v`, `f` and `l` lines matter; everything else (normals, UVs, groups, materials) is
 * skipped. Edges are keyed by position index, so UV seams don't create double lines.
 * Pure function with no three.js or DOM: it runs inside objEdges.worker.js.
 *
 * @param {string} text OBJ file contents
 * @returns {{ positions: Float32Array, indices: Uint32Array,
 *             stats: { quads: number, tris: number, ngons: number, edges: number, vertices: number } }}
 *   positions: xyz of every vertex that an edge uses; indices: pairs into positions.
 */
export function parseObjEdges(text) {
  const verts = []; // flat xyz of every `v`
  const pending = []; // flat [a, b, lineNo] until every vertex is known
  const stats = { quads: 0, tris: 0, ngons: 0, edges: 0, vertices: 0 };
  let vertexCount = 0;

  const resolve = (token, lineNo) => {
    const n = parseInt(token, 10); // "12/4/7" → 12
    if (!Number.isFinite(n) || n === 0) throw new Error(`Bad vertex reference “${token}” on line ${lineNo}.`);
    return n > 0 ? n - 1 : vertexCount + n; // negative = relative to the vertices so far
  };

  let lineNo = 0;
  let start = 0;
  let carry = ''; // a line ending in "\" continues on the next one
  while (start <= text.length) {
    let end = text.indexOf('\n', start);
    if (end === -1) end = text.length;
    let line = text.slice(start, end);
    start = end + 1;
    lineNo++;
    if (line.endsWith('\r')) line = line.slice(0, -1);
    if (line.endsWith('\\')) {
      carry += line.slice(0, -1) + ' ';
      continue;
    }
    if (carry) {
      line = carry + line;
      carry = '';
    }
    line = line.trimStart();

    const kind = line.charCodeAt(0);
    const sep = line.charCodeAt(1);
    if (sep !== 32 && sep !== 9) continue; // "vt", "vn", "o", comments, …

    if (kind === 118 /* v */) {
      const p = line.split(/\s+/);
      verts.push(+p[1], +p[2], +p[3]);
      vertexCount++;
    } else if (kind === 102 /* f */ || kind === 108 /* l */) {
      const p = line.trim().split(/\s+/);
      const ids = [];
      for (let i = 1; i < p.length; i++) ids.push(resolve(p[i], lineNo));
      if (kind === 102) {
        if (ids.length < 3) continue;
        if (ids.length === 3) stats.tris++;
        else if (ids.length === 4) stats.quads++;
        else stats.ngons++;
        for (let i = 0; i < ids.length; i++) pending.push(ids[i], ids[(i + 1) % ids.length], lineNo);
      } else {
        for (let i = 0; i < ids.length - 1; i++) pending.push(ids[i], ids[i + 1], lineNo); // polyline
      }
    }
  }

  if (stats.tris + stats.quads + stats.ngons === 0) throw new Error('This OBJ has no polygon faces.');

  // Unique edges. vertexCount is final now, so a * vertexCount + b is a safe numeric key.
  const seen = new Set();
  const edgeList = [];
  for (let i = 0; i < pending.length; i += 3) {
    let a = pending[i];
    let b = pending[i + 1];
    if (a < 0 || b < 0 || a >= vertexCount || b >= vertexCount) {
      throw new Error(`Line ${pending[i + 2]} refers to a vertex that doesn’t exist.`);
    }
    if (a === b) continue;
    if (a > b) [a, b] = [b, a];
    const key = a * vertexCount + b;
    if (seen.has(key)) continue;
    seen.add(key);
    edgeList.push(a, b);
  }

  // Keep only the vertices that edges use, renumbered.
  const remap = new Int32Array(vertexCount).fill(-1);
  let used = 0;
  const indices = new Uint32Array(edgeList.length);
  for (let i = 0; i < edgeList.length; i++) {
    const v = edgeList[i];
    if (remap[v] === -1) remap[v] = used++;
    indices[i] = remap[v];
  }
  const positions = new Float32Array(used * 3);
  for (let v = 0; v < vertexCount; v++) {
    const r = remap[v];
    if (r === -1) continue;
    for (let k = 0; k < 3; k++) {
      const x = verts[v * 3 + k];
      if (!Number.isFinite(x)) throw new Error('This OBJ has a vertex with an invalid coordinate.');
      positions[r * 3 + k] = x;
    }
  }

  stats.edges = indices.length / 2;
  stats.vertices = used;
  return { positions, indices, stats };
}
