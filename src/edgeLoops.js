// Admin-only: turns an OBJ into the model's "edges file", a small lines-only .glb that the viewer
// draws in Wireframe mode instead of triangle lines. Steps:
//   1. read the OBJ's polygon edges in a worker (objEdges.js)
//   2. line them up with the .glb: try the usual axis conventions, scale and move to match,
//      then check that the OBJ's vertices really sit on the .glb's vertices
//   3. save as binary glTF with the face counts in the node's extras (→ userData in the viewer)
import * as THREE from 'three';
import { GLTFExporter } from 'three/addons/exporters/GLTFExporter.js';

export const MAX_OBJ_MB = 200; // read locally, never uploaded; this only protects browser memory
const MATCH_TOLERANCE = 0.005; // mean vertex distance, as a fraction of the model size

/** Parses the OBJ file in a worker. Resolves { positions, indices, stats }. */
function readObjEdges(file) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL('./objEdges.worker.js', import.meta.url), { type: 'module' });
    worker.onmessage = (e) => {
      worker.terminate();
      if (e.data.ok) resolve(e.data);
      else reject(new Error(e.data.message));
    };
    worker.onerror = (e) => {
      worker.terminate();
      reject(new Error(e.message || 'Couldn’t read the OBJ file.'));
    };
    worker.postMessage(file);
  });
}

/** World-space vertex positions of every mesh in the .glb (as loaded, before any framing). */
function modelVertices(root) {
  root.updateMatrixWorld(true);
  const out = [];
  const v = new THREE.Vector3();
  root.traverse((o) => {
    if (!o.isMesh) return;
    const pos = o.geometry.attributes.position;
    for (let i = 0; i < pos.count; i++) {
      v.fromBufferAttribute(pos, i).applyMatrix4(o.matrixWorld);
      out.push(v.x, v.y, v.z);
    }
  });
  return new Float32Array(out);
}

/** Uniform grid over the .glb's vertices for fast "distance to the nearest vertex" lookups. */
function makeNearest(points, box, cell) {
  const grid = new Map();
  const min = box.min;
  const cellOf = (x, y, z) => [
    Math.floor((x - min.x) / cell), Math.floor((y - min.y) / cell), Math.floor((z - min.z) / cell),
  ];
  const key = (i, j, k) => (i + 4) * 1048576 + (j + 4) * 1024 + (k + 4);
  for (let p = 0; p < points.length; p += 3) {
    const [i, j, k] = cellOf(points[p], points[p + 1], points[p + 2]);
    const id = key(i, j, k);
    let list = grid.get(id);
    if (!list) grid.set(id, (list = []));
    list.push(p);
  }
  // Distance to the nearest .glb vertex, capped at one cell (a point that far away is a miss).
  return (x, y, z) => {
    const [ci, cj, ck] = cellOf(x, y, z);
    let best = cell * cell;
    for (let i = ci - 1; i <= ci + 1; i++) {
      for (let j = cj - 1; j <= cj + 1; j++) {
        for (let k = ck - 1; k <= ck + 1; k++) {
          if (i < -3 || j < -3 || k < -3 || i > 1000 || j > 1000 || k > 1000) continue;
          const list = grid.get(key(i, j, k));
          if (!list) continue;
          for (const p of list) {
            const dx = points[p] - x;
            const dy = points[p + 1] - y;
            const dz = points[p + 2] - z;
            const d = dx * dx + dy * dy + dz * dz;
            if (d < best) best = d;
          }
        }
      }
    }
    return Math.sqrt(best);
  };
}

function boxOf(positions, matrix) {
  const box = new THREE.Box3();
  const v = new THREE.Vector3();
  for (let i = 0; i < positions.length; i += 3) {
    box.expandByPoint(v.set(positions[i], positions[i + 1], positions[i + 2]).applyMatrix4(matrix));
  }
  return box;
}

// Axis conventions to try. Blender/Max/ZBrush exports are often Z-up while glTF is Y-up;
// models may also face a different way. The first entry wins ties (symmetric models).
const UP_AXES = [
  { label: '', m: new THREE.Matrix4() },
  { label: 'Z-up', m: new THREE.Matrix4().makeRotationX(-Math.PI / 2) },
];
const TURNS = [0, 90, 180, 270];

/**
 * Finds the rotation, uniform scale and offset that put the OBJ edges on the .glb.
 * Returns { matrix, error, notes }, error = mean distance to the nearest .glb vertex / model size.
 */
function fitToModel(positions, root) {
  const target = modelVertices(root);
  const targetBox = new THREE.Box3().setFromArray(target);
  const targetSize = targetBox.getSize(new THREE.Vector3());
  const targetCenter = targetBox.getCenter(new THREE.Vector3());
  const size = Math.max(targetSize.x, targetSize.y, targetSize.z) || 1;
  const nearest = makeNearest(target, targetBox, size / 40);

  // A spread-out sample of OBJ vertices is enough to judge the fit.
  const step = Math.max(1, Math.floor(positions.length / 3 / 3000)) * 3;
  const v = new THREE.Vector3();

  let best = null;
  for (const up of UP_AXES) {
    for (const turn of TURNS) {
      const rot = new THREE.Matrix4().makeRotationY(THREE.MathUtils.degToRad(turn)).multiply(up.m);
      const box = boxOf(positions, rot);
      const sz = box.getSize(new THREE.Vector3());
      const scale = size / (Math.max(sz.x, sz.y, sz.z) || 1);
      const center = box.getCenter(new THREE.Vector3()).multiplyScalar(scale);
      const matrix = new THREE.Matrix4()
        .makeTranslation(targetCenter.x - center.x, targetCenter.y - center.y, targetCenter.z - center.z)
        .multiply(new THREE.Matrix4().makeScale(scale, scale, scale))
        .multiply(rot);

      let sum = 0;
      let n = 0;
      for (let i = 0; i < positions.length; i += step) {
        v.set(positions[i], positions[i + 1], positions[i + 2]).applyMatrix4(matrix);
        sum += nearest(v.x, v.y, v.z);
        n++;
      }
      const error = sum / n / size;
      if (!best || error < best.error - 1e-6) best = { matrix, error, up: up.label, turn, scale };
    }
  }

  const notes = [];
  if (best.up) notes.push(`stood upright (it was ${best.up})`);
  if (best.turn) notes.push(`turned ${best.turn}°`);
  if (Math.abs(best.scale - 1) > 0.01) notes.push(`scaled ×${+best.scale.toPrecision(3)} (different units)`);
  return { matrix: best.matrix, error: best.error, notes };
}

async function exportEdges(positions, indices, stats) {
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  geometry.setIndex(new THREE.BufferAttribute(indices, 1));
  const material = new THREE.LineBasicMaterial({ color: 0x4fc3f7 });
  const lines = new THREE.LineSegments(geometry, material);
  lines.name = 'edge-loops';
  lines.userData = { topology: stats };
  try {
    const glb = await new GLTFExporter().parseAsync(lines, { binary: true });
    return new Blob([glb], { type: 'model/gltf-binary' });
  } finally {
    geometry.dispose();
    material.dispose();
  }
}

/**
 * Builds the edges file for `objFile`, lined up with the loaded .glb `gltf`.
 * Throws a readable Error when the OBJ can't be used.
 * Resolves { blob, stats, notes } — notes are things worth telling the admin.
 */
export async function makeEdgeFile(objFile, gltf) {
  if (!objFile.name.toLowerCase().endsWith('.obj')) throw new Error('Choose an .obj file for the edge loops.');
  if (objFile.size > MAX_OBJ_MB * 1048576) throw new Error(`The OBJ is larger than ${MAX_OBJ_MB} MB.`);

  const { positions, indices, stats } = await readObjEdges(objFile);
  if (stats.quads + stats.ngons === 0) {
    throw new Error('This OBJ has only triangles, so it would look the same as the normal wireframe. ' +
      'Export it again with “Triangulate” turned off.');
  }

  const fit = fitToModel(positions, gltf.scene);
  if (fit.error > MATCH_TOLERANCE) {
    throw new Error('The OBJ doesn’t line up with the .glb (they look like different shapes). ' +
      'Export both from the same scene, with modifiers applied the same way in both.');
  }
  const v = new THREE.Vector3();
  for (let i = 0; i < positions.length; i += 3) {
    v.set(positions[i], positions[i + 1], positions[i + 2]).applyMatrix4(fit.matrix);
    positions[i] = v.x;
    positions[i + 1] = v.y;
    positions[i + 2] = v.z;
  }

  const notes = [];
  if (fit.notes.length) notes.push(`The OBJ was lined up with the .glb automatically: ${fit.notes.join(', ')}.`);
  if (gltf.animations.length) {
    notes.push('This model is animated. The OBJ can’t follow the animation, so while it plays the viewer shows the normal wireframe.');
  }
  return { blob: await exportEdges(positions, indices, stats), stats, notes };
}

/** "1,204 quads, 8 triangles, 2 n-gons" */
export function describeTopology(stats) {
  const parts = [];
  const add = (n, one, many) => n && parts.push(`${n.toLocaleString()} ${n === 1 ? one : many}`);
  add(stats.quads, 'quad', 'quads');
  add(stats.tris, 'triangle', 'triangles');
  add(stats.ngons, 'n-gon', 'n-gons');
  return parts.join(', ');
}
