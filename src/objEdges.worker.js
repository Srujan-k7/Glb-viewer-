// Admin-only: parses an OBJ off the main thread so the page stays responsive on big files.
import { parseObjEdges } from './objEdges.js';

self.onmessage = async (e) => {
  try {
    const result = parseObjEdges(await e.data.text()); // e.data is the File
    self.postMessage({ ok: true, ...result }, [result.positions.buffer, result.indices.buffer]);
  } catch (err) {
    self.postMessage({ ok: false, message: err.message });
  }
};
