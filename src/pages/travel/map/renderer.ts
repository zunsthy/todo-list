import type { Footprint, Region } from "../types.ts";
import { footprintColor, type FootprintStats } from "./footprints.ts";
import { gridForZoom, type HexGrid, type HexCell } from "./hexGrid.ts";
import { HexLayer, type MapShape } from "./hexLayer.ts";
import { motionEnabled } from "./motion.ts";
import {
  bufferedViewport,
  coversViewport,
  type Bounds,
  type Camera,
  type Size,
} from "./layout.ts";

interface FootprintCell {
  path: Path2D;
  region: Region;
  stats: FootprintStats;
}
interface PreviousGrid {
  image: HTMLCanvasElement;
  camera: Camera;
  size: Size;
  start: number;
}

const GRID_FADE_MS = 150;
export interface MapHit {
  region: Region;
  footprints: FootprintStats | null;
}

export class HexMapRenderer {
  private image = document.createElement("canvas");
  private previous?: PreviousGrid;
  private layer = new HexLayer();
  private grid?: HexGrid;
  private bounds?: Bounds;
  private shapes: MapShape[] = [];
  private owners = new Map<string, { cell: HexCell; region: Region }>();
  private paths = new Map<string, Path2D>();
  private footprintCells = new Map<string, FootprintCell>();
  private camera: Camera = { x: 0, y: 0, k: 1 };
  private size: Size = { width: 1, height: 1 };
  private renderSize: Size = { width: 1, height: 1 };
  private ratio = 1;
  private canvas: HTMLCanvasElement;
  constructor(canvas: HTMLCanvasElement) {
    this.canvas = canvas;
  }

  setFootprints(footprints: Footprint[]) {
    this.previous = undefined;
    this.layer.setFootprints(footprints);
    // Filters only recolor the cached grid without rebuilding boundaries
    if (this.grid && this.bounds) {
      this.colorCells(this.grid, this.bounds);
      this.drawBuffer();
    }
  }

  needsGrid(camera: Camera) {
    return this.grid !== gridForZoom(camera.k, this.grid);
  }

  finishTransition() {
    this.previous = undefined;
  }

  render(shapes: MapShape[], camera: Camera, size: Size) {
    const grid = gridForZoom(camera.k, this.grid);
    // The lattice follows the map's world origin. Reuse the projected paths
    // while the same administrative frontier covers the requested view
    const sameShapes =
      shapes.length === this.shapes.length &&
      shapes.every(
        ({ region, geometry }, index) =>
          region === this.shapes[index]!.region &&
          geometry === this.shapes[index]!.geometry,
      );
    const ratio = Math.min(window.devicePixelRatio || 1, 2);
    if (
      sameShapes &&
      grid === this.grid &&
      camera.k === this.camera.k &&
      ratio === this.ratio &&
      size.width === this.size.width &&
      size.height === this.size.height &&
      this.covers(camera, size)
    ) {
      return;
    }
    // Keep the old pixels only for the transition. Picking and stats always
    // use the new grid, and both images follow the same camera as it moves
    if (this.grid && grid !== this.grid && motionEnabled()) {
      const spare = this.previous?.image;
      this.previous = {
        image: this.image,
        camera: this.camera,
        size: this.renderSize,
        start: 0,
      };
      this.image = spare ?? document.createElement("canvas");
    }
    const buffer = bufferedViewport(camera, size);
    this.camera = buffer.camera;
    this.renderSize = buffer.size;
    this.size = size;
    const [min, max] = grid.bounds(buffer.camera, buffer.size);
    if (!sameShapes) {
      this.shapes = shapes;
      this.canvas.dataset.visibleRegionIds = shapes
        .map(({ region }) => region.id)
        .join(",");
      this.layer.setShapes(shapes);
    }
    if (
      !sameShapes ||
      this.grid !== grid ||
      !this.bounds ||
      min[0] < this.bounds[0][0] ||
      min[1] < this.bounds[0][1] ||
      max[0] > this.bounds[1][0] ||
      max[1] > this.bounds[1][1]
    ) {
      this.grid = grid;
      this.bounds = [min, max];
      this.canvas.dataset.gridKm = String(grid.km);
      this.owners = this.layer.owners(grid, this.bounds);
      this.paths.clear();
      const hexagon = new Path2D(grid.hexagon);
      for (const { cell, region } of this.owners.values()) {
        let path = this.paths.get(region.id);
        if (!path) {
          path = new Path2D();
          this.paths.set(region.id, path);
        }
        path.addPath(hexagon, { e: cell.x, f: cell.y });
      }
      this.colorCells(grid, this.bounds);
    }
    this.ratio = ratio;
    this.resizeCanvas(this.canvas, size);
    this.resizeCanvas(this.image, buffer.size);
    this.drawBuffer();
  }

  private resizeCanvas(canvas: HTMLCanvasElement, size: Size) {
    const width = Math.round(size.width * this.ratio);
    const height = Math.round(size.height * this.ratio);
    if (canvas.width !== width) canvas.width = width;
    if (canvas.height !== height) canvas.height = height;
  }

  private colorCells(grid: HexGrid, bounds: Bounds) {
    this.footprintCells.clear();
    const hexagon = new Path2D(grid.hexagon);
    for (const { cell, region, stats } of this.layer.footprintCells(
      grid,
      bounds,
    )) {
      const path = new Path2D();
      path.addPath(hexagon, { e: cell.x, f: cell.y });
      this.footprintCells.set(cell.key, {
        path,
        region: this.owners.get(cell.key)?.region ?? region,
        stats,
      });
    }
  }

  private drawBuffer() {
    const context = this.image.getContext("2d")!;
    context.setTransform(this.ratio, 0, 0, this.ratio, 0, 0);
    context.fillStyle = "#fff";
    context.fillRect(0, 0, this.renderSize.width, this.renderSize.height);
    const { x, y, k } = this.camera;
    context.transform(k, 0, 0, k, x, y);
    context.fillStyle = footprintColor();
    context.strokeStyle = "#aaa";
    context.lineWidth = 0.55 / k;
    for (const path of this.paths.values()) {
      context.fill(path);
      context.stroke(path);
    }
    for (const cell of this.footprintCells.values()) {
      context.fillStyle = footprintColor(cell.stats);
      context.fill(cell.path);
      context.stroke(cell.path);
    }
  }

  covers(camera: Camera, size: Size): boolean {
    if (!this.grid) return false;
    const margin = Math.min(16, size.width * 0.04, size.height * 0.04);
    return coversViewport(
      { camera: this.camera, size: this.renderSize },
      camera,
      size,
      margin,
    );
  }

  private drawImage(
    context: CanvasRenderingContext2D,
    camera: Camera,
    image: HTMLCanvasElement,
    from: Camera,
    size: Size,
  ) {
    const k = camera.k / from.k;
    const x = camera.x - from.x * k,
      y = camera.y - from.y * k;
    context.setTransform(
      this.ratio * k,
      0,
      0,
      this.ratio * k,
      this.ratio * x,
      this.ratio * y,
    );
    context.drawImage(image, 0, 0, size.width, size.height);
  }

  paint(camera: Camera, highlightedId: string | null, now: number) {
    const context = this.canvas.getContext("2d")!;
    context.setTransform(1, 0, 0, 1, 0, 0);
    context.clearRect(0, 0, this.canvas.width, this.canvas.height);
    this.drawImage(context, camera, this.image, this.camera, this.renderSize);
    const old = this.previous;
    if (old) {
      old.start ||= now;
      const t = (now - old.start) / GRID_FADE_MS;
      if (t < 1 && motionEnabled() && !highlightedId) {
        context.globalAlpha = 1 - t * t * (3 - 2 * t);
        this.drawImage(context, camera, old.image, old.camera, old.size);
        context.globalAlpha = 1;
        return true;
      }
      this.previous = undefined;
    }
    if (highlightedId) {
      context.setTransform(this.ratio, 0, 0, this.ratio, 0, 0);
      context.transform(camera.k, 0, 0, camera.k, camera.x, camera.y);
      context.strokeStyle = "#666";
      context.lineWidth = 1 / camera.k;
      const path = this.paths.get(highlightedId);
      if (path) context.stroke(path);
      for (const cell of this.footprintCells.values())
        if (cell.region.id === highlightedId) context.stroke(cell.path);
    }
    return false;
  }

  pick(x: number, y: number, camera: Camera): MapHit | undefined {
    if (
      !this.grid ||
      x < 0 ||
      y < 0 ||
      x >= this.size.width ||
      y >= this.size.height
    )
      return;
    // Reuse the grid's own binning so display, hover and double-click always
    // agree on the cell owner, even where a hexagon crosses a real boundary
    const { key } = this.grid.cellAt([
      (x - camera.x) / camera.k,
      (y - camera.y) / camera.k,
    ]);
    const cell = this.footprintCells.get(key);
    const region = this.owners.get(key)?.region ?? cell?.region;
    return region ? { region, footprints: cell?.stats ?? null } : undefined;
  }
}
