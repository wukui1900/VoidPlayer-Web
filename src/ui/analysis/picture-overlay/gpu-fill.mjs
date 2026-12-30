// One instanced draw for the entire prediction map. Compose into the existing
// overlay so the opacity, crop, selection and export all use the same pixels.
const pipelines = new WeakMap();
const shader = `
struct Vertex {
  @builtin(position) pos: vec4f,
  @location(0) color: vec4f
}
@vertex fn vs(@builtin(vertex_index) index: u32, @location(0) rect: vec4f, @location(1) color: vec4f) -> Vertex {
  let uv = vec2f(f32(index & 1u), f32(index >> 1u));
  return Vertex(vec4f(mix(rect.xy, rect.zw, uv), 0., 1.), color);
}
@fragment fn fs(v: Vertex) -> @location(0) vec4f { return v.color; }
`;

export function createGpuFill(device) {
  if (typeof OffscreenCanvas === 'undefined') return;
  const canvas = new OffscreenCanvas(1, 1);
  const context = canvas.getContext('webgpu');
  if (!context) return;
  const format = navigator.gpu.getPreferredCanvasFormat();
  context.configure({ device, format, alphaMode: 'premultiplied' });
  let pipeline = pipelines.get(device);
  if (!pipeline) {
    const module = device.createShaderModule({ code: shader });
    pipeline = device.createRenderPipeline({
      layout: 'auto',
      vertex: { module, entryPoint: 'vs', buffers: [{ arrayStride: 20, stepMode: 'instance', attributes: [
        { shaderLocation: 0, format: 'float32x4', offset: 0 }, { shaderLocation: 1, format: 'unorm8x4', offset: 16 },
      ] }] },
      fragment: { module, entryPoint: 'fs', targets: [{ format }] },
      primitive: { topology: 'triangle-strip' },
    });
    pipelines.set(device, pipeline);
  }
  const palette = new Map();
  let buffer, positions, colors, count, sx, sy;
  return {
    device,
    begin(blocks, width, height, dpr) {
      if (canvas.width !== width || canvas.height !== height) {
        canvas.width = width;
        canvas.height = height;
      }
      if (!buffer || positions.length < blocks * 5) {
        buffer?.destroy();
        positions = new Float32Array(5 * 2 ** Math.ceil(Math.log2(blocks)));
        colors = new Uint32Array(positions.buffer);
        buffer = device.createBuffer({ size: positions.byteLength, usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST });
      }
      count = 0;
      sx = 2 * dpr / width;
      sy = 2 * dpr / height;
    },
    add(x, y, w, h, color) {
      let rgb = palette.get(color);
      if (rgb === undefined) {
        const hex = Number.parseInt(color.slice(1), 16);
        rgb = 0xff000000 | ((hex & 255) << 16) | (hex & 0xff00) | (hex >>> 16);
        palette.set(color, rgb);
      }
      const i = count++ * 5;
      positions[i] = x * sx - 1;
      positions[i + 1] = 1 - y * sy;
      positions[i + 2] = (x + w) * sx - 1;
      positions[i + 3] = 1 - (y + h) * sy;
      colors[i + 4] = rgb;
    },
    paint(ctx) {
      if (!count) return;
      device.queue.writeBuffer(buffer, 0, positions, 0, count * 5);
      const encoder = device.createCommandEncoder();
      const pass = encoder.beginRenderPass({ colorAttachments: [{
        view: context.getCurrentTexture().createView(), loadOp: 'clear', storeOp: 'store', clearValue: [0, 0, 0, 0],
      }] });
      pass.setPipeline(pipeline);
      pass.setVertexBuffer(0, buffer);
      pass.draw(4, count);
      pass.end();
      device.queue.submit([encoder.finish()]);
      ctx.save();
      ctx.resetTransform();
      const bitmap = canvas.transferToImageBitmap();
      try { ctx.drawImage(bitmap, 0, 0); }
      finally { bitmap.close(); ctx.restore(); }
    },
    dispose() {
      buffer?.destroy();
      context.unconfigure();
    },
  };
}
