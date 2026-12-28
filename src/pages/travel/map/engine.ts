import { select, zoom, zoomIdentity, type D3ZoomEvent } from "d3";
import { buildTree } from "../model.ts";
import type { Footprint, Region, RegionBoundary } from "../types.ts";
import { BoundaryCache } from "./boundaryCache.ts";
import { MAX_MAP_ZOOM } from "./hexGrid.ts";
import { CameraMotion } from "./motion.ts";
import {
  boundaryFrontier,
  bufferedViewport,
  coversViewport,
  fitBounds,
  inViewport,
  visibleRegions,
  type Size,
} from "./layout.ts";
import { HexMapRenderer, type MapHit } from "./renderer.ts";
import { limitMapZoom, mapScaleBar, type MapScaleBar } from "./scale.ts";

export interface MapStatus {
  loading: boolean;
  visible: number;
  missing: number;
  scale: number;
  scaleBar: MapScaleBar | null;
  canZoomIn: boolean;
  error: string;
}
export interface MapHover extends MapHit {
  x: number;
  y: number;
}
export interface MapOptions {
  readBoundary(key: string): Promise<RegionBoundary | undefined>;
  onStatus(status: MapStatus): void;
  onHover(hover: MapHover | null): void;
  onSelect(region: Region): void;
  onEdit(region: Region): void;
}

export const createHexMap = (
  canvas: HTMLCanvasElement,
  options: MapOptions,
) => {
  let regions: Region[] = [],
    base: Region[] = [],
    footprints: Footprint[] = [],
    tree = buildTree({ regions, footprints: [] });
  let size: Size = { width: 1, height: 1 },
    camera = zoomIdentity;
  let destroyed = false,
    active = true,
    needsRefresh = true,
    initialized = false,
    moving = false,
    zoomingByStep = false,
    refreshing: number | undefined,
    sequence = 0;
  let selectedId: string | null = null,
    hoveredId: string | null = null;
  let frame = 0,
    lastStatusFrame = 0,
    timer: ReturnType<typeof setTimeout> | undefined,
    waitingForCoverage = false;
  let status: MapStatus = {
    loading: true,
    visible: 0,
    missing: 0,
    scale: 1,
    scaleBar: null,
    canZoomIn: true,
    error: "",
  };
  const boundaries = new BoundaryCache(options.readBoundary);
  const { shapes: cache, missing } = boundaries;
  const renderer = new HexMapRenderer(canvas);
  const motion = new CameraMotion();
  const announce = (changes: Partial<MapStatus>) => {
    status = {
      ...status,
      ...changes,
      scale: motion.current.k,
      scaleBar:
        initialized && boundaries.metrics.size
          ? mapScaleBar(motion.current, size)
          : null,
      canZoomIn: camera.k < MAX_MAP_ZOOM * (1 - 1e-9),
      missing: missing.size,
    };
    if (!destroyed) options.onStatus(status);
  };
  const clearHover = () => {
    hoveredId = null;
    options.onHover(null);
  };
  const paint = () => {
    if (!active || destroyed || frame) return;
    frame = requestAnimationFrame((now) => {
      frame = 0;
      if (destroyed || !active) return;
      const animating = motion.animating;
      motion.advance(camera, now);
      if (
        waitingForCoverage &&
        coversViewport(bufferedViewport(camera, size), motion.current, size)
      ) {
        schedule();
      }
      const fading = renderer.paint(
        motion.current,
        moving ? null : hoveredId,
        now,
      );
      // Keep the scale bar in sync without rerendering the region selector
      // for every frame on high-refresh displays
      if (
        (animating && !motion.animating) ||
        ((animating || moving) && now - lastStatusFrame >= 32)
      ) {
        announce({});
        lastStatusFrame = now;
      }
      if (motion.animating || fading) paint();
    });
  };
  const load = (keys: string[], token: number) =>
    boundaries.load(keys, () => active && !destroyed && token === sequence);
  const setCamera = (next: { x: number; y: number; k: number }) => {
    const limited = limitMapZoom(next, size);
    select(canvas).call(
      behavior.transform,
      zoomIdentity.translate(limited.x, limited.y).scale(limited.k),
    );
    // Repeated focus/reset can keep the same transform, but still needs to
    // finish the pending boundary load and clear its loading state.
    schedule();
  };

  const refresh = async () => {
    if (destroyed || !active || size.width < 2 || !regions.length) return;
    const token = ++sequence;
    refreshing = token;
    try {
      if (!initialized) {
        announce({ loading: true, error: "" });
        await load(
          base.map((r) => r.boundaryKey!),
          token,
        );
        if (token !== sequence || destroyed) return;
        const bounds = boundaries.boundsFor(base);
        initialized = true;
        if (bounds) {
          setCamera(fitBounds(bounds, size));
          return;
        }
      }
      const buffer = bufferedViewport(camera, size);
      const gather = () => {
        const view = visibleRegions(
          regions,
          boundaries.metrics,
          buffer.camera,
          buffer.size,
          missing,
        );
        for (const region of view.visible) {
          if (!cache.has(region.boundaryKey!))
            view.needed.push(region.boundaryKey!);
        }
        return view;
      };
      let view = gather();
      if (view.needed.length) announce({ loading: true, error: "" });
      while (view.needed.length) {
        await load(view.needed, token);
        if (token !== sequence || destroyed) return;
        view = gather();
      }
      if (token !== sequence || destroyed) return;
      // A zoom-in target covers less ground than the current frame. Keep
      // the larger image until the new buffer covers all four corners
      if (motion.animating && !coversViewport(buffer, motion.current, size)) {
        waitingForCoverage = true;
        return;
      }
      renderer.render(
        view.visible.map((region) => {
          const boundary = cache.get(region.boundaryKey!)!;
          return {
            region,
            geometry: boundary.geometry,
            bounds: boundary.bounds,
          };
        }),
        camera,
        size,
      );
      needsRefresh = false;
      announce({
        loading: false,
        error: "",
        visible: view.visible.filter((region) =>
          inViewport(cache.get(region.boundaryKey!)!.bounds, camera, size),
        ).length,
      });
      paint();
      boundaries.trim(base, view.visible, tree.path);
    } catch (error) {
      if (!destroyed && token === sequence)
        announce({
          loading: false,
          error: error instanceof Error ? error.message : String(error),
        });
    } finally {
      if (refreshing === token) refreshing = undefined;
    }
  };
  const schedule = (delay = 0) => {
    waitingForCoverage = false;
    needsRefresh = true;
    clearTimeout(timer);
    timer = undefined;
    if (!active || destroyed) return;
    timer = setTimeout(() => {
      timer = undefined;
      void refresh();
    }, delay);
  };
  const behavior = zoom<HTMLCanvasElement, unknown>()
    // Panning changes the local scale bar but never the grid or zoom limit
    .scaleExtent([0.1, MAX_MAP_ZOOM])
    .clickDistance(4)
    .filter(
      (event) =>
        active &&
        event.type !== "dblclick" &&
        (!event.ctrlKey || event.type === "wheel") &&
        !event.button,
    )
    .on("start", () => {
      moving = true;
      clearHover();
    })
    .on("zoom", (event: D3ZoomEvent<HTMLCanvasElement, unknown>) => {
      // A resize may restore the center just before a hidden map resumes
      if (destroyed || (!active && event.sourceEvent)) return;
      const cameraChanged =
        camera.x !== event.transform.x ||
        camera.y !== event.transform.y ||
        camera.k !== event.transform.k;
      camera = event.transform;
      if (cameraChanged) {
        motion.moveTo(
          camera,
          zoomingByStep || event.sourceEvent?.type === "wheel",
        );
        needsRefresh = true;
        sequence++;
      }
      paint();
      // Refill the overscan before it runs out, even during a long gesture.
      // Start loading a new grid without waiting for wheel idle
      if (
        timer === undefined &&
        (renderer.needsGrid(camera) || !renderer.covers(camera, size))
      )
        schedule(32);
    })
    .on("end", () => {
      moving = false;
      if (needsRefresh && refreshing !== sequence && active && !destroyed)
        schedule();
      paint();
    });
  select(canvas).call(behavior).on("dblclick.zoom", null);
  const zoomBy = (factor: number) => {
    zoomingByStep = true;
    try {
      select(canvas).call(behavior.scaleBy, factor);
    } finally {
      zoomingByStep = false;
    }
  };
  const interactive = () =>
    active && !moving && !motion.animating && !needsRefresh && !status.loading;
  const point = (event: MouseEvent) => {
    const bounds = canvas.getBoundingClientRect();
    return [event.clientX - bounds.left, event.clientY - bounds.top] as const;
  };
  const hover = (event: MouseEvent) => {
    if (!interactive()) return;
    const [x, y] = point(event),
      hit = renderer.pick(x, y, camera);
    const nextId = hit?.region.id ?? null;
    const regionChanged = hoveredId !== nextId;
    hoveredId = nextId;
    canvas.style.cursor = hit ? "pointer" : "grab";
    options.onHover(hit ? { ...hit, x, y } : null);
    if (regionChanged) paint();
  };
  const leave = () => {
    clearHover();
    paint();
  };
  const click = (event: MouseEvent) => {
    if (!interactive()) return;
    const region = renderer.pick(...point(event), camera)?.region;
    if (region) options.onSelect(region);
  };
  const edit = (event: MouseEvent) => {
    event.preventDefault();
    if (!interactive()) return;
    const region = renderer.pick(...point(event), camera)?.region;
    if (region) options.onEdit(region);
  };
  const keydown = (event: KeyboardEvent) => {
    if (!active) return;
    if (event.key === "+" || event.key === "=" || event.key === "-") {
      event.preventDefault();
      zoomBy(event.key === "-" ? 1 / 1.6 : 1.6);
    } else if (event.key === "F2" && selectedId) {
      const region = tree.byId.get(selectedId);
      if (region) {
        event.preventDefault();
        options.onEdit(region);
      }
    }
  };
  canvas.addEventListener("mousemove", hover);
  canvas.addEventListener("mouseleave", leave);
  canvas.addEventListener("click", click);
  canvas.addEventListener("dblclick", edit);
  canvas.addEventListener("keydown", keydown);

  return {
    invalidate() {
      sequence++;
      renderer.finishTransition();
      boundaries.clear();
      clearHover();
      schedule();
    },
    setActive(next: boolean) {
      if (active === next || destroyed) return;
      active = next;
      if (!active) {
        sequence++;
        boundaries.cancel();
        waitingForCoverage = false;
        clearTimeout(timer);
        timer = undefined;
        cancelAnimationFrame(frame);
        frame = 0;
        moving = false;
        motion.moveTo(camera, false);
        renderer.finishTransition();
        clearHover();
      } else if (needsRefresh) schedule();
      else {
        announce({});
        paint();
      }
    },
    update(
      nextRegions: Region[],
      selected: string | null,
      nextFootprints: Footprint[],
    ) {
      selectedId = selected;
      if (footprints !== nextFootprints) {
        footprints = nextFootprints;
        clearHover();
        renderer.setFootprints(footprints);
      }
      if (regions !== nextRegions) {
        sequence++;
        clearHover();
        regions = nextRegions;
        base = boundaryFrontier(regions);
        tree = buildTree({ regions, footprints: [] });
        boundaries.retain(new Set(regions.map((r) => r.boundaryKey)));
        schedule();
      } else paint();
    },
    resize(width: number, height: number) {
      // A hidden panel has zero dimensions; retain its camera and backing image.
      if (width < 2 || height < 2) return;
      const next = {
        width: Math.max(1, Math.floor(width)),
        height: Math.max(1, Math.floor(height)),
      };
      if (next.width === size.width && next.height === size.height) return;
      const old = size;
      size = next;
      behavior.extent([
        [0, 0],
        [size.width, size.height],
      ]);
      if (initialized)
        setCamera({
          x: camera.x + (size.width - old.width) / 2,
          y: camera.y + (size.height - old.height) / 2,
          k: camera.k,
        });
      else schedule();
    },
    zoom: zoomBy,
    reset() {
      sequence++;
      initialized = false;
      missing.clear();
      clearHover();
      schedule();
    },
    async focus(id: string) {
      if (!tree.byId.has(id)) return;
      waitingForCoverage = false;
      clearTimeout(timer);
      timer = undefined;
      const token = ++sequence;
      clearHover();
      const targets = boundaryFrontier(regions, id);
      announce({ loading: true });
      try {
        await load(
          targets.map((r) => r.boundaryKey!),
          token,
        );
        if (destroyed || token !== sequence) return;
        const bounds = boundaries.boundsFor(targets);
        if (bounds) {
          initialized = true;
          setCamera(fitBounds(bounds, size));
        } else
          announce({ loading: false, error: "这个地区及其下级还没有可用边界" });
      } catch (error) {
        if (!destroyed && token === sequence)
          announce({ loading: false, error: String(error) });
      }
    },
    destroy() {
      destroyed = true;
      sequence++;
      clearTimeout(timer);
      cancelAnimationFrame(frame);
      select(canvas).on(".zoom", null);
      canvas.removeEventListener("mousemove", hover);
      canvas.removeEventListener("mouseleave", leave);
      canvas.removeEventListener("click", click);
      canvas.removeEventListener("dblclick", edit);
      canvas.removeEventListener("keydown", keydown);
      boundaries.clear();
    },
  };
};

export type HexMap = ReturnType<typeof createHexMap>;
