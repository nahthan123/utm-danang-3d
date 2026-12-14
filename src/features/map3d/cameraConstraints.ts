import * as THREE from 'three';

export const WORLD_PAN_LIMIT_M = 6200;
export const MIN_CAMERA_ABOVE_GROUND_M = 12;
export const MIN_TARGET_ABOVE_GROUND_M = 1.5;
export const MAX_TARGET_Y_M = 750;
export const MAX_CAMERA_Y_M = 4500;

/**
 * Clamps OrbitControls camera and target in-place so users can never pan, zoom,
 * or orbit underneath the 3D terrain or outside the valid Da Nang operational bounds.
 */
export function clampCameraAndTarget(
  cameraPos: THREE.Vector3,
  target: THREE.Vector3,
  getGroundY: (x: number, z: number) => number
): void {
  // 1. Clamp target XZ within operational bounds and shift cameraPos by the exact delta
  const clampedTargetX = Math.max(-WORLD_PAN_LIMIT_M, Math.min(WORLD_PAN_LIMIT_M, target.x));
  const clampedTargetZ = Math.max(-WORLD_PAN_LIMIT_M, Math.min(WORLD_PAN_LIMIT_M, target.z));
  const dx = clampedTargetX - target.x;
  const dz = clampedTargetZ - target.z;
  target.x = clampedTargetX;
  target.z = clampedTargetZ;
  cameraPos.x += dx;
  cameraPos.z += dz;

  // 2. Clamp target Y cleanly above ground and below max ceiling
  const groundAtTarget = Math.max(0, getGroundY(target.x, target.z));
  target.y = Math.max(
    groundAtTarget + MIN_TARGET_ABOVE_GROUND_M,
    Math.min(MAX_TARGET_Y_M, target.y)
  );

  // 3. Clamp camera Y strictly above terrain at camera position
  const groundAtCam = Math.max(0, getGroundY(cameraPos.x, cameraPos.z));
  const minCamY = groundAtCam + MIN_CAMERA_ABOVE_GROUND_M;
  if (cameraPos.y < minCamY) {
    cameraPos.y = minCamY;
  } else if (cameraPos.y > MAX_CAMERA_Y_M) {
    cameraPos.y = MAX_CAMERA_Y_M;
  }

  // 4. Keep camera XZ within outer perimeter
  const outerMax = WORLD_PAN_LIMIT_M + 1800;
  cameraPos.x = Math.max(-outerMax, Math.min(outerMax, cameraPos.x));
  cameraPos.z = Math.max(-outerMax, Math.min(outerMax, cameraPos.z));
}
