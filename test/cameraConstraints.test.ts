import { describe, expect, it } from 'vitest';
import * as THREE from 'three';
import {
  MIN_CAMERA_ABOVE_GROUND_M,
  MIN_TARGET_ABOVE_GROUND_M,
  WORLD_PAN_LIMIT_M,
  clampCameraAndTarget,
} from '../src/features/map3d/cameraConstraints';

describe('3D Camera Anti-Underground & Boundary Constraints', () => {
  it('prevents camera Y from clipping below ground elevation + margin', () => {
    const camPos = new THREE.Vector3(100, -200, 100);
    const target = new THREE.Vector3(100, 20, 100);

    clampCameraAndTarget(camPos, target, () => 0);
    expect(camPos.y).toBe(MIN_CAMERA_ABOVE_GROUND_M);

    // On elevated 8m terrain
    camPos.set(100, 5, 100);
    clampCameraAndTarget(camPos, target, () => 8);
    expect(camPos.y).toBe(8 + MIN_CAMERA_ABOVE_GROUND_M);
  });

  it('prevents OrbitControls target Y from going underground', () => {
    const camPos = new THREE.Vector3(0, 150, 150);
    const target = new THREE.Vector3(0, -100, 0);

    clampCameraAndTarget(camPos, target, () => 6);
    expect(target.y).toBe(6 + MIN_TARGET_ABOVE_GROUND_M);
  });

  it('clamps panning past world borders and shifts camera by the exact delta', () => {
    const camPos = new THREE.Vector3(9000, 200, -8500);
    const target = new THREE.Vector3(8000, 50, -9000);
    const initialDx = camPos.x - target.x;
    const initialDz = camPos.z - target.z;

    clampCameraAndTarget(camPos, target, () => 0);

    expect(target.x).toBe(WORLD_PAN_LIMIT_M);
    expect(target.z).toBe(-WORLD_PAN_LIMIT_M);
    expect(camPos.x - target.x).toBeCloseTo(initialDx, 5);
    expect(camPos.z - target.z).toBeCloseTo(initialDz, 5);
  });
});
