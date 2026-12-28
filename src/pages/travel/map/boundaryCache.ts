import type { Region, RegionBoundary } from "../types.ts";
import { prepareBoundary, type PreparedBoundary } from "./geometry.ts";
import type { Bounds, RegionMetrics } from "./layout.ts";

export class BoundaryCache {
  readonly shapes = new Map<string, PreparedBoundary>();
  readonly metrics = new Map<string, RegionMetrics>();
  readonly missing = new Set<string>();
  private pending = new Map<string, Promise<void>>();
  private revision = 0;
  private read: (key: string) => Promise<RegionBoundary | undefined>;

  constructor(read: (key: string) => Promise<RegionBoundary | undefined>) {
    this.read = read;
  }

  cancel() {
    this.revision++;
  }

  clear() {
    this.cancel();
    this.shapes.clear();
    this.metrics.clear();
    this.missing.clear();
  }

  retain(keys: Set<string | null>) {
    this.cancel();
    for (const key of this.shapes.keys())
      if (!keys.has(key)) this.shapes.delete(key);
    for (const key of this.metrics.keys())
      if (!keys.has(key)) this.metrics.delete(key);
    for (const key of this.missing)
      if (!keys.has(key)) this.missing.delete(key);
  }

  // Detail selection needs the bounds and area of ancestors and offscreen
  // siblings even after their large geometries leave the working set
  trim(base: Region[], visible: Region[], path: (id: string) => Region[]) {
    if (this.shapes.size <= 160) return;
    // Keep the overview and current ancestors ready for zooming back out
    const protectedKeys = new Set(base.map((region) => region.boundaryKey));
    for (const region of visible)
      for (const ancestor of path(region.id))
        protectedKeys.add(ancestor.boundaryKey);
    for (const key of this.shapes.keys()) {
      if (this.shapes.size <= 160) break;
      if (!protectedKeys.has(key)) this.shapes.delete(key);
    }
  }

  private async prepare(key: string, revision: number) {
    const boundary = await this.read(key);
    // A pan or zoom can supersede the view while its boundary is still
    // useful. Edits, hiding the map or teardown invalidate the read itself
    if (this.revision !== revision) return;
    if (!boundary) {
      this.missing.add(key);
      return;
    }
    const shape = prepareBoundary(boundary);
    this.shapes.set(key, shape);
    this.metrics.set(key, { bounds: shape.bounds, area: shape.area });
    // Large original geometries are prepared once, without blocking a
    // whole batch of district reads behind a single long render task
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
  }

  async load(keys: string[], current: () => boolean) {
    let index = 0;
    const worker = async () => {
      while (index < keys.length && current()) {
        const key = keys[index++]!;
        while (!this.shapes.has(key) && !this.missing.has(key) && current()) {
          let task = this.pending.get(key);
          if (!task) {
            task = this.prepare(key, this.revision).finally(() =>
              this.pending.delete(key),
            );
            this.pending.set(key, task);
          }
          // A read from a cancelled view may finish without filling the cache.
          // Retry that key for the current view rather than fitting partial bounds
          await task;
        }
      }
    };
    await Promise.all(Array.from({ length: 3 }, worker));
  }

  boundsFor(regions: Region[]): Bounds | null {
    const shapes = regions.flatMap((r) =>
      r.boundaryKey && this.shapes.has(r.boundaryKey)
        ? [this.shapes.get(r.boundaryKey)!]
        : [],
    );
    if (!shapes.length) return null;
    return [
      [
        Math.min(...shapes.map((s) => s.bounds[0][0])),
        Math.min(...shapes.map((s) => s.bounds[0][1])),
      ],
      [
        Math.max(...shapes.map((s) => s.bounds[1][0])),
        Math.max(...shapes.map((s) => s.bounds[1][1])),
      ],
    ];
  }
}
