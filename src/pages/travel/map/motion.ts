import type { Camera } from "./layout.ts";

const reducedMotion = globalThis.matchMedia?.(
  "(prefers-reduced-motion: reduce)",
);

export const motionEnabled = () => !reducedMotion?.matches;

// D3 holds the target transform. Retarget from the last displayed frame so
// repeated wheel ticks and button presses never queue up separate animations
export class CameraMotion {
  current: Camera = { x: 0, y: 0, k: 1 };
  private start?: { camera: Camera; time: number; duration: number };
  private lastFrame = 0;

  get animating() {
    return !!this.start;
  }

  moveTo(target: Camera, smooth: boolean) {
    const difference = Math.abs(Math.log2(target.k / this.current.k));
    if (!smooth || !motionEnabled() || difference < 0.001) {
      this.current = target;
      this.start = undefined;
      return;
    }
    this.start = {
      camera: this.current,
      time: this.start
        ? Math.max(this.start.time, this.lastFrame)
        : performance.now(),
      duration: Math.min(180, 80 + difference * 120),
    };
  }

  advance(target: Camera, now: number) {
    this.lastFrame = now;
    if (!this.start) return;
    const { camera, time, duration } = this.start;
    const progress = Math.max(0, (now - time) / duration);
    if (progress >= 1 || !motionEnabled()) {
      this.moveTo(target, false);
      return;
    }
    // Use the same fraction for translation and scale to keep the map
    // coordinate under the pointer stationary throughout a zoom
    const t = 1 - (1 - progress) ** 3;
    this.current = {
      k: camera.k + (target.k - camera.k) * t,
      x: camera.x + (target.x - camera.x) * t,
      y: camera.y + (target.y - camera.y) * t,
    };
  }
}
