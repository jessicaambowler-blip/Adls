import * as THREE from 'three';

// Hair for the MetaHumans. Their grooms (strand hair) only exist inside Unreal, so the hair is made
// here from each person's own face mesh: the scalp is lifted off the head along its normals into a
// shell that follows the skull exactly, skinned to the same bones so it moves with the head, with a
// strand texture running down from the crown and a soft, uneven hairline. Optionally a bun.
// Face mesh space: centimetres, z up, the face looking towards −y (Unreal's MetaHuman export).

export interface HairStyle { colour: string; /** how far down the back of the head the hair comes (cm below the crown) */ nape: number; /** hairline at the forehead (cm below the crown) */ front?: number; bun?: boolean; /** thickness on top (cm) */ volume: number }

const strandTexture = (() => {
  let tex: THREE.CanvasTexture | null = null;
  return () => {
    if (tex) return tex;
    const c = document.createElement('canvas');
    c.width = 256; c.height = 256;
    const g = c.getContext('2d')!;
    g.fillStyle = '#808080';
    g.fillRect(0, 0, 256, 256);
    let s = 7;
    const r = () => ((s = (s * 16807) % 2147483647) / 2147483647);
    for (let i = 0; i < 900; i++) {
      const x = r() * 256, w = 0.6 + r() * 1.6, l = 0.35 + r() * 0.5;
      g.strokeStyle = `rgba(${r() > 0.5 ? '255,255,255' : '0,0,0'},${0.06 + r() * 0.18})`;
      g.lineWidth = w;
      g.beginPath();
      const y0 = r() * 256;
      g.moveTo(x, y0);
      g.bezierCurveTo(x + (r() - 0.5) * 6, y0 + 60 * l, x + (r() - 0.5) * 6, y0 + 120 * l, x + (r() - 0.5) * 8, y0 + 256 * l);
      g.stroke();
    }
    tex = new THREE.CanvasTexture(c);
    tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
    tex.colorSpace = THREE.SRGBColorSpace;
    return tex;
  };
})();

const hash = (x: number, y: number, z: number) => {
  const s = Math.sin(x * 12.9898 + y * 78.233 + z * 37.719) * 43758.5453;
  return s - Math.floor(s);
};

/** The hair shell (and bun) for a MetaHuman face mesh, bound to its skeleton. */
export const buildHair = (face: THREE.SkinnedMesh, style: HairStyle): THREE.Object3D[] => {
  const geo = face.geometry;
  const g0 = geo.groups[0];
  if (!g0 || geo.index) return [];
  const P = geo.attributes.position, N = geo.attributes.normal, SI = geo.attributes.skinIndex, SW = geo.attributes.skinWeight;
  const box = new THREE.Box3();
  for (let i = g0.start; i < g0.start + g0.count; i++) box.expandByPoint(new THREE.Vector3().fromBufferAttribute(P, i));
  const top = box.max.z, yc = (box.min.y + box.max.y) / 2, half = (box.max.y - box.min.y) / 2, xr = (box.max.x - box.min.x) / 2;
  // how far below the crown the hairline is: ~6 cm at the forehead, ~10 above the ears, down to the
  // nape at the back; a little irregular so it doesn't look cut
  const hairline = (x: number, y: number, z: number) => {
    const u = THREE.MathUtils.clamp((yc - y) / half, -1, 1); // +1 front, −1 back
    const side = Math.min(1, Math.abs(x) / xr);
    const front = style.front ?? 5;
    // the forehead hairline curves: higher in the middle, lower at the temples
    let d = u >= 0 ? THREE.MathUtils.lerp(10, front, u) + side * side * 3 * u : THREE.MathUtils.lerp(10, style.nape, -u);
    return top - d + (hash(Math.round(x * 2), Math.round(y * 2), 0) - 0.5) * 0.5;
  };
  const inside = (i: number) => {
    const x = P.getX(i), y = P.getY(i), z = P.getZ(i);
    return z > hairline(x, y, z);
  };
  const pos: number[] = [], nor: number[] = [], uv: number[] = [], col: number[] = [], si: number[] = [], sw: number[] = [];
  const v = new THREE.Vector3(), n = new THREE.Vector3();
  for (let t = g0.start; t < g0.start + g0.count; t += 3) {
    if (!inside(t) || !inside(t + 1) || !inside(t + 2)) continue;
    for (let k = 0; k < 3; k++) {
      const i = t + k;
      v.fromBufferAttribute(P, i);
      n.fromBufferAttribute(N, i).normalize();
      const depth = v.z - hairline(v.x, v.y, v.z); // cm into the hair from the hairline
      const thick = 0.25 + Math.min(1, depth / 5) * style.volume;
      v.addScaledVector(n, thick);
      pos.push(v.x, v.y, v.z);
      nor.push(n.x, n.y, n.z);
      // strands run down from the crown: around the head, and by height
      uv.push((Math.atan2(v.x, v.y - yc) / Math.PI + 1) * 3, (top - v.z) / 8);
      const a = THREE.MathUtils.clamp(depth / 1.6, 0, 1);
      col.push(1, 1, 1, a);
      for (let c = 0; c < 4; c++) { si.push(SI.getComponent(i, c)); sw.push(SW.getComponent(i, c)); }
    }
  }
  if (!pos.length) return [];
  const hg = new THREE.BufferGeometry();
  hg.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  hg.setAttribute('normal', new THREE.Float32BufferAttribute(nor, 3));
  hg.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
  hg.setAttribute('color', new THREE.Float32BufferAttribute(col, 4));
  hg.setAttribute('skinIndex', new THREE.Uint16BufferAttribute(si, 4));
  hg.setAttribute('skinWeight', new THREE.Float32BufferAttribute(sw, 4));
  const mat = new THREE.MeshStandardMaterial({
    color: style.colour, map: strandTexture(), roughness: 0.55, metalness: 0,
    vertexColors: true, transparent: true, alphaTest: 0.02, side: THREE.DoubleSide, depthWrite: true,
  });
  const shell = new THREE.SkinnedMesh(hg, mat);
  shell.name = 'hair';
  shell.bind(face.skeleton, face.bindMatrix);
  shell.renderOrder = 2;
  const out: THREE.Object3D[] = [shell];

  if (style.bun) {
    // a bun high on the crown (clear of a wheelchair headrest), carried rigidly by the head bone
    const head = face.skeleton.bones.findIndex((b) => b.name === 'head');
    if (head >= 0) {
      const bg = new THREE.SphereGeometry(4.2, 24, 18);
      bg.scale(1.1, 0.85, 0.9);
      bg.translate(0, box.max.y - 3.2, top + style.volume - 0.6);
      const cnt = bg.attributes.position.count;
      bg.setAttribute('skinIndex', new THREE.Uint16BufferAttribute(new Array(cnt * 4).fill(0).map((_, k) => (k % 4 === 0 ? head : 0)), 4));
      bg.setAttribute('skinWeight', new THREE.Float32BufferAttribute(new Array(cnt * 4).fill(0).map((_, k) => (k % 4 === 0 ? 1 : 0)), 4));
      const uvs = bg.attributes.uv;
      for (let k = 0; k < uvs.count; k++) uvs.setXY(k, uvs.getX(k) * 4, uvs.getY(k) * 2);
      const bun = new THREE.SkinnedMesh(bg, new THREE.MeshStandardMaterial({ color: style.colour, map: strandTexture(), roughness: 0.55 }));
      bun.name = 'hair-bun';
      bun.bind(face.skeleton, face.bindMatrix);
      out.push(bun);
    }
  }
  return out;
};
