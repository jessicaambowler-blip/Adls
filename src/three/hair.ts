import * as THREE from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { MeshoptDecoder } from 'three/examples/jsm/libs/meshopt_decoder.module.js';

// Hair for the MetaHumans. Their grooms (strand hair) only exist inside Unreal, so each person gets a
// card-based hair mesh (pocolov, CC BY 4.0) fitted to their own head: the hair was modelled on a
// reference head, so the reference's crown, width and depth are matched to the MetaHuman's, and the
// hair is bound rigidly to the head bone so it moves with the head.
// Face mesh space: centimetres, z up, the face looking towards −y (Unreal's MetaHuman export).
// Hair file space: centimetres, y up, the face looking towards +z.

export interface HairStyle { colour: string; style: 'updo' | 'short' }

const FILES = import.meta.glob('../assets/hair/*.glb', { query: '?inline', import: 'default' }) as Record<string, () => Promise<string>>;

/** The reference head the hair was made on: its crown, and the extent of its top 10 cm. */
const REF = { top: 166.94, x0: -8.15, x1: 8.13, z0: -9.21, z1: 7.6 };
const BAND = 10;

let loader: GLTFLoader | null = null;
const cache = new Map<string, Promise<THREE.Mesh[]>>();
const loadStyle = (style: string) => {
  let p = cache.get(style);
  if (!p) {
    const get = FILES[`../assets/hair/${style}.glb`];
    p = !get ? Promise.resolve([]) : get().then(async (url) => {
      loader ??= new GLTFLoader().setMeshoptDecoder(MeshoptDecoder);
      const g = await loader.loadAsync(url);
      g.scene.updateMatrixWorld(true);
      const out: THREE.Mesh[] = [];
      g.scene.traverse((o) => { if ((o as THREE.Mesh).isMesh) out.push(o as THREE.Mesh); });
      return out;
    });
    cache.set(style, p);
  }
  return p;
};

/** Hair meshes for a MetaHuman face mesh, fitted to its head and bound to its head bone. */
export const buildHair = async (face: THREE.SkinnedMesh, style: HairStyle): Promise<THREE.Object3D[]> => {
  const head = face.skeleton.bones.findIndex((b) => b.name === 'head');
  const g0 = face.geometry.groups[0];
  if (head < 0 || !g0) return [];
  const P = face.geometry.attributes.position;
  const ix = face.geometry.index;
  const at = (k: number) => (ix ? ix.getX(k) : k);
  let top = -Infinity;
  for (let k = g0.start; k < g0.start + g0.count; k++) top = Math.max(top, P.getZ(at(k)));
  let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity;
  for (let k = g0.start; k < g0.start + g0.count; k++) {
    const i = at(k);
    if (P.getZ(i) < top - BAND) continue;
    x0 = Math.min(x0, P.getX(i)); x1 = Math.max(x1, P.getX(i));
    y0 = Math.min(y0, P.getY(i)); y1 = Math.max(y1, P.getY(i));
  }
  // match width and depth; height takes the mean; a touch larger so the scalp never shows through
  const sx = ((x1 - x0) / (REF.x1 - REF.x0)) * 1.03;
  const sd = ((y1 - y0) / (REF.z1 - REF.z0)) * 1.03;
  const sv = (sx + sd) / 2;
  const cx = (x0 + x1) / 2, cy = (y0 + y1) / 2;
  const rx = (REF.x0 + REF.x1) / 2, rz = (REF.z0 + REF.z1) / 2;
  const colour = new THREE.Color(style.colour);
  const out: THREE.Object3D[] = [];
  const srcs = await loadStyle(style.style);
  for (const src of srcs) {
    // the files are quantised (normalised integers): expand to floats before moving anything
    const geo = new THREE.BufferGeometry();
    for (const name of ['position', 'normal', 'uv'] as const) {
      const a = src.geometry.attributes[name];
      if (!a) continue;
      const f = new Float32Array(a.count * a.itemSize);
      for (let i = 0; i < a.count; i++) for (let c = 0; c < a.itemSize; c++) f[i * a.itemSize + c] = a.getComponent(i, c);
      geo.setAttribute(name, new THREE.BufferAttribute(f, a.itemSize));
    }
    if (src.geometry.index) geo.setIndex(src.geometry.index.clone());
    geo.applyMatrix4(src.matrixWorld);
    const p = geo.attributes.position;
    const nn = geo.attributes.normal;
    for (let i = 0; i < p.count; i++) {
      const x = p.getX(i), y = p.getY(i), z = p.getZ(i);
      // reference (y up, face +z) → face mesh (z up, face −y), scaled about the crown
      p.setXYZ(i, cx + (x - rx) * sx, cy - (z - rz) * sd, top + 0.4 + (y - REF.top) * sv);
      if (nn) nn.setXYZ(i, nn.getX(i), -nn.getZ(i), nn.getY(i));
    }
    const n = p.count;
    geo.setAttribute('skinIndex', new THREE.Uint16BufferAttribute(new Uint16Array(n * 4).map((_, k) => (k % 4 === 0 ? head : 0)), 4));
    geo.setAttribute('skinWeight', new THREE.Float32BufferAttribute(new Float32Array(n * 4).map((_, k) => (k % 4 === 0 ? 1 : 0)), 4));
    const m0 = src.material as THREE.MeshStandardMaterial;
    const mat = new THREE.MeshStandardMaterial({
      map: m0.map, color: colour, roughness: 0.6, metalness: 0,
      alphaTest: 0.35, side: THREE.DoubleSide,
    });
    const mesh = new THREE.SkinnedMesh(geo, mat);
    mesh.name = 'hair';
    mesh.castShadow = true;
    mesh.frustumCulled = false;
    mesh.bind(face.skeleton, face.bindMatrix);
    out.push(mesh);
  }
  return out;
};
