import { geoPath } from "d3";
import type { MultiPolygon } from "geojson";
import type { Footprint, Region } from "../types.ts";
import { summarizeFootprints, type FootprintStats } from "./footprints.ts";
import { projectPosition } from "./geometry.ts";
import type { HexCell, HexGrid } from "./hexGrid.ts";
import type { Bounds, Point } from "./layout.ts";

export interface MapShape {
  region: Region;
  geometry: MultiPolygon;
  bounds: Bounds;
}
interface HitArea {
  path?: Path2D;
  rows: Map<HexGrid, Map<number, number[]>>;
}
interface PlacedFootprint {
  footprint: Footprint;
  point: Point;
}
interface FootprintGroup {
  cell: HexCell;
  points: PlacedFootprint[];
}
interface VisibleStats {
  region: Region;
  stats: FootprintStats;
}

const path = geoPath(null).digits(6);

// Intersect the original edges with the grid's horizontal scanlines once.
// Count only the lower endpoint of each edge so shared vertices toggle
// parity correctly. Paired crossings reproduce the even-odd fill, including holes
const scanRows = (geometry: MultiPolygon, step: number) => {
  const rows = new Map<number, number[]>();
  for (const polygon of geometry.coordinates) {
    for (const ring of polygon) {
      for (let i = 1; i < ring.length; i++) {
        const a = ring[i - 1]!,
          b = ring[i]!;
        const x = a[0]!,
          y = a[1]!,
          endY = b[1]!;
        const first = Math.ceil(Math.min(y, endY) / step);
        const end = Math.ceil(Math.max(y, endY) / step);
        for (let row = first; row < end; row++) {
          const intersection =
            x + ((row * step - y) * (b[0]! - x)) / (endY - y);
          const values = rows.get(row);
          if (values) values.push(intersection);
          else rows.set(row, [intersection]);
        }
      }
    }
  }
  for (const values of rows.values()) values.sort((a, b) => a - b);
  return rows;
};
const intersection = ([a, b]: Bounds, [c, d]: Bounds): Bounds => [
  [Math.max(a[0], c[0]), Math.max(a[1], c[1])],
  [Math.min(b[0], d[0]), Math.min(b[1], d[1])],
];
const contains = (
  [[left, top], [right, bottom]]: Bounds,
  x: number,
  y: number,
) => x >= left && x <= right && y >= top && y <= bottom;

// Cache containment per geometry. Changing the visible administrative level
// must never reuse a parent as the owner of a child's cells
export class HexLayer {
  private picking = document.createElement("canvas").getContext("2d")!;
  private hitAreas = new WeakMap<MultiPolygon, HitArea>();
  private shapes: (MapShape & { hit: HitArea })[] = [];
  private points: PlacedFootprint[] = [];
  private groups = new Map<HexGrid, FootprintGroup[]>();
  private summaries = new Map<string, VisibleStats | null>();

  setShapes(shapes: MapShape[]) {
    this.summaries.clear();
    this.shapes = shapes
      .map((shape) => {
        // Independently simplified neighbors may leave subpixel seams. Assign
        // cells using the original projected geometry and cache its scanlines
        const geometry = shape.geometry;
        let hit = this.hitAreas.get(geometry);
        if (!hit) {
          hit = { rows: new Map() };
          this.hitAreas.set(geometry, hit);
        }
        return { ...shape, hit };
      })
      .reverse();
  }

  setFootprints(footprints: Footprint[]) {
    this.groups.clear();
    this.summaries.clear();
    this.points = footprints.flatMap((footprint) => {
      const point = footprint.pos ? projectPosition(footprint.pos) : null;
      return point ? [{ footprint, point }] : [];
    });
  }

  owners(grid: HexGrid, bounds: Bounds) {
    const owners = new Map<string, { cell: HexCell; region: Region }>();
    // Reverse paint order gives the topmost shape priority at overlaps
    for (const { region, geometry, bounds: extent, hit } of this.shapes) {
      let rows = hit.rows.get(grid);
      if (!rows) {
        rows = scanRows(geometry, grid.rowHeight);
        hit.rows.set(grid, rows);
      }
      for (const cell of grid.centers(intersection(bounds, extent), rows)) {
        if (!owners.has(cell.key)) owners.set(cell.key, { cell, region });
      }
    }
    return owners;
  }

  // Regular hexagons at adjacent levels are not nested. Bin the original
  // positions independently when each level is first displayed
  private groupsFor(grid: HexGrid) {
    const cached = this.groups.get(grid);
    if (cached) return cached;
    const groups = new Map<string, FootprintGroup>();
    for (const placed of this.points) {
      const cell = grid.cellAt(placed.point);
      let group = groups.get(cell.key);
      if (!group) {
        group = { cell, points: [] };
        groups.set(cell.key, group);
      }
      group.points.push(placed);
    }
    const result = [...groups.values()];
    this.groups.set(grid, result);
    return result;
  }

  // Only map actual points covered by the displayed boundary frontier.
  // A coastal point can occupy a cell whose center is outside the land.
  // Keep that same cell, without moving it to a nearby location
  private summarize(points: PlacedFootprint[]): VisibleStats | null {
    const visible: Footprint[] = [];
    let region: Region | undefined;
    for (const {
      point: [x, y],
      footprint,
    } of points) {
      // Actual footprints can lie between scanlines. Cache a native path
      // only for these checks, with no RGB IDs or alpha thresholds at borders
      const shape = this.shapes.find(({ geometry, bounds, hit }) => {
        if (!contains(bounds, x, y)) return false;
        hit.path ??= new Path2D(path(geometry) ?? "");
        return this.picking.isPointInPath(hit.path, x, y, "evenodd");
      });
      if (!shape) continue;
      region ??= shape.region;
      visible.push(footprint);
    }
    return region ? { region, stats: summarizeFootprints(visible) } : null;
  }

  *footprintCells(grid: HexGrid, bounds: Bounds) {
    for (const { cell, points } of this.groupsFor(grid)) {
      if (!contains(bounds, cell.x, cell.y)) continue;
      let summary = this.summaries.get(cell.key);
      if (summary === undefined) {
        summary = this.summarize(points);
        this.summaries.set(cell.key, summary);
      }
      if (summary) yield { cell, ...summary };
    }
  }
}
