import { hexbin } from "d3-hexbin";
import { metersPerMapUnit, projectPosition } from "./geometry.ts";
import type { Bounds, Camera, Point, Size } from "./layout.ts";

// Calibrate the horizontal spacing once. Using the viewport latitude here
// would move the grid whenever the camera pans north or south
const reference = projectPosition({
  coordinates: [0, 35],
  coordinateSystem: "WGS84",
})!;
const metersPerUnit = metersPerMapUnit(reference)!;

export interface HexCell {
  key: string;
  x: number;
  y: number;
}

const createGrid = (km: number) => {
  const radius = (km * 1000) / (metersPerUnit * Math.sqrt(3));
  const width = radius * Math.sqrt(3);
  const rowHeight = radius * 1.5;
  const bins = hexbin<Point>().radius(radius);

  // The staggered columns repeat every two rows. Derive every center from
  // its global indices so changing the first visible row cannot shift it
  const cell = (column: number, row: number): HexCell => ({
    key: `${km}:${column}:${row}`,
    x: (column + (row & 1) / 2) * width,
    y: row * rowHeight,
  });

  const cellAt = (point: Point) => {
    const center = bins([point])[0]!;
    const row = Math.round(center.y / rowHeight);
    return cell(Math.round(center.x / width - (row & 1) / 2), row);
  };

  // Enumerate the full lattice inside the intersection of the visible
  // bounds and a region. Pixel filtering could drop cells along borders
  function* centers(
    [[left, top], [right, bottom]]: Bounds,
    crossings?: ReadonlyMap<number, number[]>,
  ) {
    const lastRow = Math.floor(bottom / rowHeight);
    for (let row = Math.ceil(top / rowHeight); row <= lastRow; row++) {
      const shift = (row & 1) / 2;
      const spans = crossings ? crossings.get(row) : [left, right];
      if (!spans) continue;
      for (let i = 0; i + 1 < spans.length; i += 2) {
        const first = Math.ceil(Math.max(left, spans[i]!) / width - shift);
        const last = Math.floor(Math.min(right, spans[i + 1]!) / width - shift);
        for (let col = first; col <= last; col++) yield cell(col, row);
      }
    }
  }

  // Allow a full cell beyond the edges for paths clipped by the render buffer
  const bounds = ({ x, y, k }: Camera, size: Size): Bounds => [
    [-x / k - radius, -y / k - radius],
    [(size.width - x) / k + radius, (size.height - y) / k + radius],
  ];

  return {
    km,
    radius,
    width,
    rowHeight,
    cellAt,
    centers,
    bounds,
    hexagon: bins.hexagon(radius * 0.95),
  };
};

export type HexGrid = ReturnType<typeof createGrid>;
const grids = [5, 10, 20, 40, 80].map(createGrid);

// Use horizontal cell spacing for the cap. Only the scale bar follows the
// viewport latitude. Stop at the top of the finest band on every screen
export const MAX_MAP_ZOOM = 20 / grids[0]!.width;

// Switch to a finer grid at 11 CSS pixels per new cell. Keep that grid
// down to 9 pixels to prevent flipping back and forth near a threshold
export const gridForZoom = (k: number, previous?: HexGrid): HexGrid =>
  grids.find((grid) => {
    const threshold = !previous ? 10 : grid.km < previous.km ? 11 : 9;
    return grid.width * k >= threshold;
  }) ?? grids[grids.length - 1]!;
