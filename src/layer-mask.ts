import * as THREE from 'three';

/**
 * Which rectangle of ground an upper layer has taken over. Windsor's ground is a
 * coplanar stack (64 km / 16 km / 4 km static sheets, 2 km + 640 m streamed
 * overlays, then the streamed 500 m tiles) that sample one lidar field on
 * different grids, so on a creek bank the coarse triangle cuts straight over the
 * fine one and its older photo shows through from low down. Depth bias cannot
 * fix metres of geometry, so a covered sheet stops drawing instead: every layer
 * below gets the rectangle as a hole.
 */
export interface LayerMask {
  /** xy = centre, zw = half width / half depth; a zero half disables it. */
  hole: { value: THREE.Vector4 };
}

export function layerMask(): LayerMask {
  return { hole: { value: new THREE.Vector4(0, 0, 0, 0) } };
}

export function setLayerMask(
  mask: LayerMask | null,
  on: boolean,
  cx: number,
  cz: number,
  halfX: number,
  halfZ: number,
): void {
  if (!mask) return;
  mask.hole.value.set(cx, cz, on ? halfX : 0, on ? halfZ : 0);
}

/**
 * Punch the masks' rectangles out of a mesh that sits underneath them. The hole
 * is evaluated per fragment in world space, so it follows a moving overlay
 * without rebuilding geometry, and a mask that is switched off costs one branch.
 */
export function maskBelow(mesh: THREE.Mesh, masks: (LayerMask | null)[]): void {
  const holes = masks.map((mask) => (mask ?? layerMask()).hole.value);
  if (!holes.length) return; // nothing covers this sheet
  const count = holes.length;
  const material = mesh.material as THREE.MeshStandardMaterial;
  material.onBeforeCompile = (shader) => {
    shader.uniforms.uHoles = { value: holes };
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', '#include <common>\nvarying vec2 vGroundXZ;')
      .replace('#include <begin_vertex>', `#include <begin_vertex>
        vGroundXZ = (modelMatrix * vec4(transformed, 1.0)).xz;`);
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', `#include <common>
        uniform vec4 uHoles[${count}];
        varying vec2 vGroundXZ;`)
      .replace('#include <clipping_planes_fragment>', `#include <clipping_planes_fragment>
        for (int i = 0; i < ${count}; i++) {
          vec4 hole = uHoles[i];
          if (hole.z > 0.0 && hole.w > 0.0) {
            vec2 delta = abs(vGroundXZ - hole.xy);
            if (delta.x < hole.z && delta.y < hole.w) discard;
          }
        }`);
  };
  // The hole count is baked into the shader source, and three keys the program
  // cache off `onBeforeCompile.toString()`, which is identical for every mask.
  // Without this, a two-hole sheet can be handed a three-hole program and the
  // array uniform upload throws during the first frame.
  material.customProgramCacheKey = () => `layer-mask-${count}`;
  material.needsUpdate = true;
}
