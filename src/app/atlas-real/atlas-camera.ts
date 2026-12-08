import type { Camera } from '../core/types';

export const IDENTITY_CAMERA: Camera = { x: 0, y: 0, scale: 1 };
export const MIN_SCALE = 0.45;
export const MAX_SCALE = 2.6;

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

/**
 * Zooms around a screen point: the world coordinate under the cursor stays
 * under the cursor. All values are in the stage's local pixels.
 */
export function zoomAt(camera: Camera, point: { x: number; y: number }, factor: number): Camera {
  const scale = clamp(camera.scale * factor, MIN_SCALE, MAX_SCALE);

  if (scale === camera.scale) {
    return camera;
  }

  const ratio = scale / camera.scale;

  return {
    x: point.x - (point.x - camera.x) * ratio,
    y: point.y - (point.y - camera.y) * ratio,
    scale,
  };
}

export function panBy(camera: Camera, dx: number, dy: number): Camera {
  return { ...camera, x: camera.x + dx, y: camera.y + dy };
}

/** Converts a screen-space drag into world percentages for a fixed-size stage. */
export function dragToWorld(
  dx: number,
  dy: number,
  scale: number,
  stage: { width: number; height: number },
): { x: number; y: number } {
  return {
    x: stage.width > 0 ? (dx / scale / stage.width) * 100 : 0,
    y: stage.height > 0 ? (dy / scale / stage.height) * 100 : 0,
  };
}

export function clampWorldPosition(
  position: { x: number; y: number },
  margin = 3,
): { x: number; y: number } {
  const clamp = (value: number): number => Math.max(margin, Math.min(100 - margin, value));
  return { x: clamp(position.x), y: clamp(position.y) };
}

export interface StageSize {
  width: number;
  height: number;
}

/** The world rectangle currently visible on screen, in 0–100 percentages. */
export function visibleWorldRect(
  camera: Camera,
  stage: StageSize,
): { x: number; y: number; width: number; height: number } {
  const x = stage.width > 0 ? (-camera.x / camera.scale / stage.width) * 100 : 0;
  const y = stage.height > 0 ? (-camera.y / camera.scale / stage.height) * 100 : 0;

  return {
    x: x || 0,
    y: y || 0,
    width: 100 / camera.scale,
    height: 100 / camera.scale,
  };
}

/** Puts a world point (0–100) at the center of the stage without changing zoom. */
export function centerOnWorld(
  camera: Camera,
  point: { x: number; y: number },
  stage: StageSize,
): Camera {
  return {
    ...camera,
    x: stage.width / 2 - (point.x / 100) * stage.width * camera.scale,
    y: stage.height / 2 - (point.y / 100) * stage.height * camera.scale,
  };
}

export function worldPercentFromPoint(
  clientX: number,
  clientY: number,
  rect: { left: number; top: number; width: number; height: number },
): { x: number; y: number } {
  return {
    x: rect.width > 0 ? ((clientX - rect.left) / rect.width) * 100 : 0,
    y: rect.height > 0 ? ((clientY - rect.top) / rect.height) * 100 : 0,
  };
}
