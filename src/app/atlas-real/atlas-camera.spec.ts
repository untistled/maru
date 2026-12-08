import {
  IDENTITY_CAMERA,
  MAX_SCALE,
  MIN_SCALE,
  centerOnWorld,
  clampWorldPosition,
  dragToWorld,
  panBy,
  visibleWorldRect,
  worldPercentFromPoint,
  zoomAt,
} from './atlas-camera';

describe('atlas camera', () => {
  it('keeps the world point under the cursor while zooming', () => {
    const camera = { x: 20, y: 10, scale: 1 };
    const point = { x: 100, y: 50 };
    const before = {
      x: (point.x - camera.x) / camera.scale,
      y: (point.y - camera.y) / camera.scale,
    };

    const next = zoomAt(camera, point, 2);

    expect(next.scale).toBe(2);
    expect((point.x - next.x) / next.scale).toBeCloseTo(before.x);
    expect((point.y - next.y) / next.scale).toBeCloseTo(before.y);
  });

  it('clamps the scale', () => {
    const max = { ...IDENTITY_CAMERA, scale: MAX_SCALE };
    expect(zoomAt(max, { x: 0, y: 0 }, 2).scale).toBe(MAX_SCALE);

    const min = { ...IDENTITY_CAMERA, scale: MIN_SCALE };
    expect(zoomAt(min, { x: 0, y: 0 }, 0.5).scale).toBe(MIN_SCALE);
  });

  it('pans in screen pixels', () => {
    expect(panBy({ x: 1, y: 2, scale: 1.5 }, 10, -4)).toEqual({ x: 11, y: -2, scale: 1.5 });
  });

  it('converts drag pixels to world percentages, accounting for zoom', () => {
    const delta = dragToWorld(100, 50, 2, { width: 1000, height: 500 });

    expect(delta.x).toBeCloseTo(5);
    expect(delta.y).toBeCloseTo(5);
  });

  it('clamps a dragged node inside the stage', () => {
    expect(clampWorldPosition({ x: -10, y: 130 })).toEqual({ x: 3, y: 97 });
  });

  it('reports the visible world rectangle for the minimap', () => {
    expect(visibleWorldRect(IDENTITY_CAMERA, { width: 1000, height: 500 })).toEqual({
      x: 0,
      y: 0,
      width: 100,
      height: 100,
    });

    const zoomed = visibleWorldRect({ x: -100, y: -50, scale: 2 }, { width: 1000, height: 500 });
    expect(zoomed.x).toBeCloseTo(5);
    expect(zoomed.y).toBeCloseTo(5);
    expect(zoomed.width).toBe(50);
    expect(zoomed.height).toBe(50);
  });

  it('centers the camera on a minimap point', () => {
    const centered = centerOnWorld(IDENTITY_CAMERA, { x: 25, y: 50 }, { width: 1000, height: 500 });
    expect(centered.x).toBe(250);
    expect(centered.y).toBe(0);

    const point = worldPercentFromPoint(60, 40, { left: 10, top: 20, width: 100, height: 100 });
    expect(point).toEqual({ x: 50, y: 20 });
  });
});
