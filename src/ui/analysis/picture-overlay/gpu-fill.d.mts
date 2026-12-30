export function createGpuFill(device: unknown): {
  device: unknown;
  begin(blocks: number, width: number, height: number, dpr: number): void;
  add(x: number, y: number, w: number, h: number, color: string): void;
  paint(ctx: CanvasRenderingContext2D): void;
  dispose(): void;
} | undefined;
