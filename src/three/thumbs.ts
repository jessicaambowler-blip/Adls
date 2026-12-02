import * as THREE from 'three';
import type { Item } from '../model/types';
import { buildItem } from './furniture';
import { hasRealModel, realModel } from './realModels';

// Small pictures of the actual 3D models for the build palette, drawn once each in the browser
// (one at a time, with one small renderer) and kept for the session.

const SIZE = 112;
const cache = new Map<string, Promise<string>>();
let renderer: THREE.WebGLRenderer | null = null;
let queue: Promise<unknown> = Promise.resolve();

const draw = async (it: Item, realistic: boolean): Promise<string> => {
  const obj = (realistic && hasRealModel(it.kind) ? await realModel(it).catch(() => null) : null) ?? buildItem(it);
  if (!renderer) {
    renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true, preserveDrawingBuffer: true });
    renderer.setSize(SIZE, SIZE, false);
    renderer.toneMapping = THREE.ACESFilmicToneMapping;
  }
  const scene = new THREE.Scene();
  scene.add(new THREE.HemisphereLight('#ffffff', '#8a8378', 1.6));
  const sun = new THREE.DirectionalLight('#ffffff', 2.2);
  sun.position.set(2, 4, 3);
  scene.add(sun);
  scene.add(obj);
  obj.updateMatrixWorld(true);
  const box = new THREE.Box3().setFromObject(obj);
  if (box.isEmpty()) return '';
  const c = box.getCenter(new THREE.Vector3());
  const r = Math.max(0.05, box.getSize(new THREE.Vector3()).length() / 2);
  // three-quarter view from the front (an item's front faces +z)
  const cam = new THREE.PerspectiveCamera(30, 1, 0.01, 100);
  const dir = new THREE.Vector3(0.9, 0.75, 1.3).normalize();
  cam.position.copy(c).addScaledVector(dir, r / Math.sin(THREE.MathUtils.degToRad(15)) * 0.95);
  cam.lookAt(c);
  renderer.render(scene, cam);
  scene.remove(obj);
  return renderer.domElement.toDataURL('image/png');
};

/** A picture of the model for `it` (data URL; '' if it can't be drawn). */
export const thumbnail = (key: string, it: Item, realistic: boolean): Promise<string> => {
  const k = `${key}|${realistic}`;
  let p = cache.get(k);
  if (!p) {
    p = queue.then(() => draw(it, realistic)).catch(() => '');
    queue = p;
    cache.set(k, p);
  }
  return p;
};
