import type { Region } from "../types.ts";

export type Point = [number, number];
export type Bounds = [Point, Point];
export interface Camera {
  x: number;
  y: number;
  k: number;
}
export interface RegionMetrics {
  bounds: Bounds;
  area: number;
}
export interface Size {
  width: number;
  height: number;
}

export const bufferedViewport = (camera: Camera, size: Size) => {
  const offset: Point = [
    Math.ceil(size.width / 10),
    Math.ceil(size.height / 10),
  ];
  return {
    offset,
    camera: { x: camera.x + offset[0], y: camera.y + offset[1], k: camera.k },
    size: {
      width: size.width + offset[0] * 2,
      height: size.height + offset[1] * 2,
    },
  };
};

// Evaluate coverage in screen pixels even when the buffer and the visible
// camera have different scales during a zoom
export const coversViewport = (
  buffer: { camera: Camera; size: Size },
  camera: Camera,
  size: Size,
  margin = 0,
) => {
  const k = camera.k / buffer.camera.k;
  const x = camera.x - buffer.camera.x * k;
  const y = camera.y - buffer.camera.y * k;
  return (
    x <= -margin &&
    y <= -margin &&
    x + buffer.size.width * k >= size.width + margin &&
    y + buffer.size.height * k >= size.height + margin
  );
};
export const screenSize = (metrics: RegionMetrics, k: number) => ({
  width: (metrics.bounds[1][0] - metrics.bounds[0][0]) * k,
  height: (metrics.bounds[1][1] - metrics.bounds[0][1]) * k,
  area: metrics.area * k * k,
});
export const canExpandRegion = (
  metrics: RegionMetrics,
  k: number,
  children: number,
) => {
  const size = screenSize(metrics, k);
  return (
    children > 0 &&
    size.area >= 26000 &&
    Math.min(size.width, size.height) >= 150 &&
    Math.sqrt(size.area / children) >= 32
  );
};
export const inViewport = (
  bounds: Bounds,
  camera: Camera,
  size: Size,
  padding = 20,
) =>
  bounds[1][0] * camera.k + camera.x >= -padding &&
  bounds[0][0] * camera.k + camera.x <= size.width + padding &&
  bounds[1][1] * camera.k + camera.y >= -padding &&
  bounds[0][1] * camera.k + camera.y <= size.height + padding;

export const boundaryFrontier = (
  regions: Region[],
  parentId: string | null = null,
): Region[] => {
  const children = new Map<string | null, Region[]>();
  for (const region of regions)
    children.set(region.parentId, [
      ...(children.get(region.parentId) ?? []),
      region,
    ]);
  const visit = (region: Region): Region[] =>
    region.boundaryKey
      ? [region]
      : (children.get(region.id) ?? []).flatMap(visit);
  const parent =
    parentId === null ? undefined : regions.find((r) => r.id === parentId);
  return parent ? visit(parent) : (children.get(null) ?? []).flatMap(visit);
};

export const visibleRegions = (
  regions: Region[],
  metrics: ReadonlyMap<string, RegionMetrics>,
  camera: Camera,
  size: Size,
  missing: ReadonlySet<string> = new Set(),
) => {
  const children = new Map<string | null, Region[]>();
  for (const region of regions)
    children.set(region.parentId, [
      ...(children.get(region.parentId) ?? []),
      region,
    ]);
  const needed = new Set<string>();
  const visit = (region: Region): Region[] => {
    const descendants = children.get(region.id) ?? [];
    if (!region.boundaryKey || missing.has(region.boundaryKey))
      return descendants.flatMap(visit);
    const shape = metrics.get(region.boundaryKey);
    if (!shape) {
      needed.add(region.boundaryKey);
      return [];
    }
    if (
      inViewport(shape.bounds, camera, size) &&
      canExpandRegion(shape, camera.k, descendants.length)
    ) {
      const lower = descendants.flatMap(visit);
      // Once a branch expands, include all available children regardless of
      // their individual size; filtering small siblings would leave holes.
      // Select either this region or its descendants, never both. Keep
      // offscreen children in the selection until culling, so panning into
      // an unimported part of the parent does not bring that parent back.
      if (lower.length) return lower;
    }
    return [region];
  };
  const visible = (children.get(null) ?? [])
    .flatMap(visit)
    .filter((region) =>
      inViewport(metrics.get(region.boundaryKey!)!.bounds, camera, size),
    );
  return { visible, needed: [...needed] };
};

export const fitBounds = (bounds: Bounds, size: Size): Camera => {
  const width = Math.max(bounds[1][0] - bounds[0][0], 1e-6);
  const height = Math.max(bounds[1][1] - bounds[0][1], 1e-6);
  const k = Math.max(
    0.1,
    Math.min(
      16384,
      Math.min((size.width - 60) / width, (size.height - 60) / height),
    ),
  );
  return {
    k,
    x: size.width / 2 - ((bounds[0][0] + bounds[1][0]) / 2) * k,
    y: size.height / 2 - ((bounds[0][1] + bounds[1][1]) / 2) * k,
  };
};
