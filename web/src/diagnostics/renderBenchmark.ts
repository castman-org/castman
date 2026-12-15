import {
  computeBenchmarkStats,
  detectSoftwareRenderer,
  type BenchmarkResolutionSpec,
  type Module3BenchmarkResult,
  type Module3Snapshot,
} from "../core/carDiagnostics.ts";

export type BenchmarkPipelineId = "canvas2d" | "webgl2d" | "webgl-yuv";

export interface GpuAndContextProbeResult {
  webgl1Supported: boolean;
  webgl2Supported: boolean;
  vendor: string | null;
  renderer: string | null;
  unmaskedVendor: string | null;
  unmaskedRenderer: string | null;
  softwareRenderer: { suspected: boolean; matchedToken: string | null };
  canvas2dAttributes: Record<string, unknown> | null;
  offscreenCanvasSupported: boolean;
  transferControlToOffscreenSupported: boolean;
  cleanup: () => void;
}

export function probeGpuAndContexts(
  persistentGlCanvas: HTMLCanvasElement,
  onContextEvent: (evt: { type: "lost" | "restored"; ts: number }) => void,
): GpuAndContextProbeResult {
  let webgl1Supported = false;
  let webgl2Supported = false;
  let vendor: string | null = null;
  let renderer: string | null = null;
  let unmaskedVendor: string | null = null;
  let unmaskedRenderer: string | null = null;

  const probeCanvas1 = document.createElement("canvas");
  probeCanvas1.width = 16;
  probeCanvas1.height = 16;
  try {
    const gl1 =
      (probeCanvas1.getContext("webgl") as WebGLRenderingContext | null) ??
      (probeCanvas1.getContext("experimental-webgl") as WebGLRenderingContext | null);
    if (gl1) {
      webgl1Supported = true;
      vendor = String(gl1.getParameter(gl1.VENDOR) ?? "") || null;
      renderer = String(gl1.getParameter(gl1.RENDERER) ?? "") || null;
      const dbg = gl1.getExtension("WEBGL_debug_renderer_info");
      if (dbg) {
        unmaskedVendor = String(gl1.getParameter(dbg.UNMASKED_VENDOR_WEBGL) ?? "") || null;
        unmaskedRenderer = String(gl1.getParameter(dbg.UNMASKED_RENDERER_WEBGL) ?? "") || null;
      }
      gl1.getExtension("WEBGL_lose_context")?.loseContext();
    }
  } catch {
    // WebGL1 unavailable
  }

  persistentGlCanvas.width = 32;
  persistentGlCanvas.height = 32;
  let persistentGl: WebGLRenderingContext | WebGL2RenderingContext | null = null;
  try {
    const gl2 = persistentGlCanvas.getContext("webgl2") as WebGL2RenderingContext | null;
    if (gl2) {
      webgl2Supported = true;
      persistentGl = gl2;
    } else {
      persistentGl =
        (persistentGlCanvas.getContext("webgl") as WebGLRenderingContext | null) ??
        (persistentGlCanvas.getContext("experimental-webgl") as WebGLRenderingContext | null);
    }
    if (persistentGl) {
      vendor = vendor ?? (String(persistentGl.getParameter(persistentGl.VENDOR) ?? "") || null);
      renderer = renderer ?? (String(persistentGl.getParameter(persistentGl.RENDERER) ?? "") || null);
      const dbg = persistentGl.getExtension("WEBGL_debug_renderer_info");
      if (dbg) {
        unmaskedVendor =
          unmaskedVendor ?? (String(persistentGl.getParameter(dbg.UNMASKED_VENDOR_WEBGL) ?? "") || null);
        unmaskedRenderer =
          unmaskedRenderer ?? (String(persistentGl.getParameter(dbg.UNMASKED_RENDERER_WEBGL) ?? "") || null);
      }
    }
  } catch {
    // WebGL2 unavailable
  }

  const handleLost = (e: Event) => {
    e.preventDefault();
    onContextEvent({ type: "lost", ts: Date.now() });
  };
  const handleRestored = () => {
    onContextEvent({ type: "restored", ts: Date.now() });
  };
  persistentGlCanvas.addEventListener("webglcontextlost", handleLost);
  persistentGlCanvas.addEventListener("webglcontextrestored", handleRestored);

  let canvas2dAttributes: Record<string, unknown> | null = null;
  try {
    const c2d = document.createElement("canvas");
    c2d.width = 16;
    c2d.height = 16;
    const ctx = c2d.getContext("2d", {
      alpha: false,
      desynchronized: true,
    });
    if (ctx && typeof ctx.getContextAttributes === "function") {
      const attrs = ctx.getContextAttributes();
      canvas2dAttributes = attrs ? ({ ...attrs } as Record<string, unknown>) : null;
    }
  } catch {
    canvas2dAttributes = null;
  }

  const offscreenCanvasSupported = typeof OffscreenCanvas !== "undefined";
  const transferControlToOffscreenSupported =
    typeof HTMLCanvasElement !== "undefined" &&
    typeof HTMLCanvasElement.prototype.transferControlToOffscreen === "function";

  const softwareRenderer = detectSoftwareRenderer(unmaskedRenderer ?? renderer);

  return {
    webgl1Supported,
    webgl2Supported,
    vendor,
    renderer,
    unmaskedVendor,
    unmaskedRenderer,
    softwareRenderer,
    canvas2dAttributes,
    offscreenCanvasSupported,
    transferControlToOffscreenSupported,
    cleanup: () => {
      persistentGlCanvas.removeEventListener("webglcontextlost", handleLost);
      persistentGlCanvas.removeEventListener("webglcontextrestored", handleRestored);
    },
  };
}

export async function probeInlineWorkerCapabilities(): Promise<Module3Snapshot["workerProbe"]> {
  if (typeof Worker === "undefined" || typeof Blob === "undefined") {
    return {
      tested: true,
      workerCreated: false,
      offscreenInWorker: false,
      transferredCanvasWorks: false,
      videoDecoderInWorker: false,
      videoDecoderConfigSupported: null,
      error: "浏览器不支持 Web Worker 或 Blob URL",
    };
  }

  const workerSource = `
    self.onmessage = async (event) => {
      const result = {
        offscreenInWorker: typeof OffscreenCanvas !== "undefined",
        transferredCanvasWorks: false,
        videoDecoderInWorker: typeof VideoDecoder !== "undefined",
        videoDecoderConfigSupported: null,
        error: null,
      };
      try {
        const transferred = event.data && event.data.canvas;
        if (transferred && typeof transferred.getContext === "function") {
          const ctx = transferred.getContext("2d");
          if (ctx) {
            ctx.fillStyle = "#22c55e";
            ctx.fillRect(0, 0, 8, 8);
            result.transferredCanvasWorks = true;
          }
        } else if (result.offscreenInWorker) {
          const osc = new OffscreenCanvas(32, 32);
          const ctx = osc.getContext("2d");
          if (ctx) {
            ctx.fillRect(0, 0, 4, 4);
            result.transferredCanvasWorks = false;
          }
        }
        if (result.videoDecoderInWorker && typeof VideoDecoder.isConfigSupported === "function") {
          try {
            const support = await VideoDecoder.isConfigSupported({
              codec: "avc1.42E01E",
              codedWidth: 1280,
              codedHeight: 720,
              hardwareAcceleration: "prefer-hardware",
            });
            result.videoDecoderConfigSupported = Boolean(support && support.supported);
          } catch (err) {
            result.videoDecoderConfigSupported = false;
            result.error = err && err.message ? err.message : String(err);
          }
        }
      } catch (err) {
        result.error = err && err.message ? err.message : String(err);
      }
      self.postMessage(result);
    };
  `;

  let blobUrl: string | null = null;
  let worker: Worker | null = null;

  try {
    const blob = new Blob([workerSource], { type: "application/javascript" });
    blobUrl = URL.createObjectURL(blob);
    worker = new Worker(blobUrl);

    const testCanvas = document.createElement("canvas");
    testCanvas.width = 32;
    testCanvas.height = 32;
    const canTransfer = typeof testCanvas.transferControlToOffscreen === "function";
    const offscreen = canTransfer ? testCanvas.transferControlToOffscreen() : null;

    const payload = await new Promise<{
      offscreenInWorker: boolean;
      transferredCanvasWorks: boolean;
      videoDecoderInWorker: boolean;
      videoDecoderConfigSupported: boolean | null;
      error: string | null;
    }>((resolve, reject) => {
      const timer = window.setTimeout(() => {
        reject(new Error("Worker 探测超时 (3s)"));
      }, 3000);
      worker!.onmessage = (ev) => {
        window.clearTimeout(timer);
        resolve(ev.data);
      };
      worker!.onerror = (ev) => {
        window.clearTimeout(timer);
        reject(new Error(ev.message || "Worker 执行失败"));
      };
      if (offscreen) {
        worker!.postMessage({ canvas: offscreen }, [offscreen]);
      } else {
        worker!.postMessage({ canvas: null });
      }
    });

    return {
      tested: true,
      workerCreated: true,
      offscreenInWorker: Boolean(payload.offscreenInWorker),
      transferredCanvasWorks: Boolean(payload.transferredCanvasWorks),
      videoDecoderInWorker: Boolean(payload.videoDecoderInWorker),
      videoDecoderConfigSupported: payload.videoDecoderConfigSupported,
      error: payload.error,
    };
  } catch (err) {
    return {
      tested: true,
      workerCreated: false,
      offscreenInWorker: false,
      transferredCanvasWorks: false,
      videoDecoderInWorker: false,
      videoDecoderConfigSupported: null,
      error: err instanceof Error ? err.message : String(err),
    };
  } finally {
    if (worker) worker.terminate();
    if (blobUrl) URL.revokeObjectURL(blobUrl);
  }
}

const VERTEX_SHADER_SRC = `
attribute vec2 a_pos;
attribute vec2 a_uv;
varying vec2 v_uv;
void main() {
  gl_Position = vec4(a_pos, 0.0, 1.0);
  v_uv = a_uv;
}
`;

const FRAG_RGBA_SRC = `
precision mediump float;
uniform sampler2D u_tex;
varying vec2 v_uv;
void main() {
  gl_FragColor = texture2D(u_tex, v_uv);
}
`;

const FRAG_YUV420_SRC = `
precision mediump float;
uniform sampler2D u_texY;
uniform sampler2D u_texU;
uniform sampler2D u_texV;
varying vec2 v_uv;
void main() {
  float y = texture2D(u_texY, v_uv).r;
  float u = texture2D(u_texU, v_uv).r - 0.5;
  float v = texture2D(u_texV, v_uv).r - 0.5;
  float r = y + 1.402 * v;
  float g = y - 0.344136 * u - 0.714136 * v;
  float b = y + 1.772 * u;
  gl_FragColor = vec4(clamp(vec3(r, g, b), 0.0, 1.0), 1.0);
}
`;

function compileShader(
  gl: WebGLRenderingContext | WebGL2RenderingContext,
  type: number,
  source: string,
): WebGLShader {
  const shader = gl.createShader(type);
  if (!shader) throw new Error("Failed to create WebGL shader");
  gl.shaderSource(shader, source);
  gl.compileShader(shader);
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    const info = gl.getShaderInfoLog(shader) || "Shader compile error";
    gl.deleteShader(shader);
    throw new Error(info);
  }
  return shader;
}

function createProgram(
  gl: WebGLRenderingContext | WebGL2RenderingContext,
  vsSource: string,
  fsSource: string,
): WebGLProgram {
  const vs = compileShader(gl, gl.VERTEX_SHADER, vsSource);
  const fs = compileShader(gl, gl.FRAGMENT_SHADER, fsSource);
  const prog = gl.createProgram();
  if (!prog) throw new Error("Failed to create WebGL program");
  gl.attachShader(prog, vs);
  gl.attachShader(prog, fs);
  gl.linkProgram(prog);
  gl.deleteShader(vs);
  gl.deleteShader(fs);
  if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
    const info = gl.getProgramInfoLog(prog) || "Program link error";
    gl.deleteProgram(prog);
    throw new Error(info);
  }
  return prog;
}

function createConfiguredTexture(
  gl: WebGLRenderingContext | WebGL2RenderingContext,
  unit: number,
): WebGLTexture {
  const tex = gl.createTexture();
  if (!tex) throw new Error("Failed to create WebGL texture");
  gl.activeTexture(gl.TEXTURE0 + unit);
  gl.bindTexture(gl.TEXTURE_2D, tex);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  return tex;
}

function createFreshPreviewCanvas(hostEl: HTMLElement, width: number, height: number): HTMLCanvasElement {
  hostEl.innerHTML = "";
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  canvas.className = "diag-bench-canvas";
  hostEl.appendChild(canvas);
  return canvas;
}

export class RenderBenchmarkRunner {
  private aborted = false;
  private running = false;
  private rafId: number | null = null;
  private stopResolve: (() => void) | null = null;

  isRunning(): boolean {
    return this.running;
  }

  stop(): void {
    this.aborted = true;
    if (this.rafId !== null) {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
    this.stopResolve?.();
    this.stopResolve = null;
  }

  async runSingle(
    pipeline: BenchmarkPipelineId,
    resolution: BenchmarkResolutionSpec,
    previewHost: HTMLElement,
    onProgress?: (info: { pipeline: BenchmarkPipelineId; remainingMs: number; currentFps: number }) => void,
    durationMs = 5000,
  ): Promise<Module3BenchmarkResult> {
    this.stop();
    this.aborted = false;
    this.running = true;

    try {
      if (pipeline === "canvas2d") {
        return await this.runCanvas2d(resolution, previewHost, durationMs, onProgress);
      }
      if (pipeline === "webgl2d") {
        return await this.runWebgl2d(resolution, previewHost, durationMs, onProgress);
      }
      return await this.runWebglYuv(resolution, previewHost, durationMs, onProgress);
    } finally {
      this.running = false;
      this.rafId = null;
      this.stopResolve = null;
    }
  }

  private async runLoop(
    durationMs: number,
    onFrame: (frameIndex: number, elapsedMs: number) => number,
    onTick?: (elapsedMs: number, frames: number) => void,
  ): Promise<{ drawTimes: number[]; elapsedMs: number }> {
    const drawTimes: number[] = [];
    const startMs = performance.now();

    const elapsedMs = await new Promise<number>((resolve) => {
      this.stopResolve = () => resolve(Math.max(1, performance.now() - startMs));
      const step = () => {
        if (this.aborted) {
          resolve(Math.max(1, performance.now() - startMs));
          return;
        }
        const now = performance.now();
        const elapsed = now - startMs;
        if (elapsed >= durationMs) {
          resolve(elapsed);
          return;
        }
        const drawMs = onFrame(drawTimes.length, elapsed);
        drawTimes.push(drawMs);
        onTick?.(elapsed, drawTimes.length);
        this.rafId = requestAnimationFrame(step);
      };
      this.rafId = requestAnimationFrame(step);
    });

    return { drawTimes, elapsedMs };
  }

  private async runCanvas2d(
    resolution: BenchmarkResolutionSpec,
    previewHost: HTMLElement,
    durationMs: number,
    onProgress?: (info: { pipeline: BenchmarkPipelineId; remainingMs: number; currentFps: number }) => void,
  ): Promise<Module3BenchmarkResult> {
    const { width, height } = resolution;
    const canvas = createFreshPreviewCanvas(previewHost, width, height);
    const ctx = canvas.getContext("2d", { alpha: false, desynchronized: true });
    if (!ctx) {
      return {
        pipeline: "canvas2d",
        label: "Canvas 2D 绘制",
        width,
        height,
        stats: computeBenchmarkStats([], 0),
        ranAt: new Date().toISOString(),
        error: "无法创建 2D Canvas 上下文",
      };
    }

    const srcCanvas = document.createElement("canvas");
    srcCanvas.width = width;
    srcCanvas.height = height;
    const srcCtx = srcCanvas.getContext("2d", { alpha: false })!;
    srcCtx.fillStyle = "#0b1220";
    srcCtx.fillRect(0, 0, width, height);
    srcCtx.strokeStyle = "rgba(74, 196, 212, 0.25)";
    srcCtx.lineWidth = 2;
    for (let x = 0; x < width; x += 120) {
      srcCtx.beginPath();
      srcCtx.moveTo(x, 0);
      srcCtx.lineTo(x, height);
      srcCtx.stroke();
    }

    const spriteCanvas = document.createElement("canvas");
    spriteCanvas.width = 256;
    spriteCanvas.height = 144;
    const spCtx = spriteCanvas.getContext("2d")!;
    spCtx.fillStyle = "#38bdf8";
    spCtx.fillRect(0, 0, 256, 144);
    spCtx.fillStyle = "#082f49";
    spCtx.font = "bold 24px sans-serif";
    spCtx.fillText("ImageBitmap", 36, 80);
    let spriteBitmap: ImageBitmap | null = null;
    if (typeof createImageBitmap === "function") {
      try {
        spriteBitmap = await createImageBitmap(spriteCanvas);
      } catch {
        spriteBitmap = null;
      }
    }

    try {
      const { drawTimes, elapsedMs } = await this.runLoop(
        durationMs,
        (frameIndex) => {
          const barX = (frameIndex * 18) % Math.max(1, width - 220);
          srcCtx.fillStyle = "#0b1220";
          srcCtx.fillRect(0, 100, width, 160);
          srcCtx.fillStyle = "#4ac4d4";
          srcCtx.fillRect(barX, 110, 220, 140);
          srcCtx.fillStyle = "#f8fafc";
          srcCtx.font = "bold 36px monospace";
          srcCtx.fillText(`Canvas2D #${frameIndex + 1}`, 32, 72);

          const t0 = performance.now();
          ctx.drawImage(srcCanvas, 0, 0);
          if (spriteBitmap) {
            ctx.drawImage(spriteBitmap, barX, 320);
          }
          return performance.now() - t0;
        },
        (elapsed, frames) => {
          if (frames % 10 === 0) {
            onProgress?.({
              pipeline: "canvas2d",
              remainingMs: Math.max(0, durationMs - elapsed),
              currentFps: Number(((frames * 1000) / Math.max(1, elapsed)).toFixed(1)),
            });
          }
        },
      );

      return {
        pipeline: "canvas2d",
        label: "Canvas 2D 绘制",
        width,
        height,
        stats: computeBenchmarkStats(drawTimes, elapsedMs),
        ranAt: new Date().toISOString(),
      };
    } finally {
      spriteBitmap?.close();
    }
  }

  private async runWebgl2d(
    resolution: BenchmarkResolutionSpec,
    previewHost: HTMLElement,
    durationMs: number,
    onProgress?: (info: { pipeline: BenchmarkPipelineId; remainingMs: number; currentFps: number }) => void,
  ): Promise<Module3BenchmarkResult> {
    const { width, height } = resolution;
    const canvas = createFreshPreviewCanvas(previewHost, width, height);
    const gl =
      (canvas.getContext("webgl2", { alpha: false, desynchronized: true }) as WebGL2RenderingContext | null) ??
      (canvas.getContext("webgl", { alpha: false, desynchronized: true }) as WebGLRenderingContext | null);

    if (!gl) {
      return {
        pipeline: "webgl2d",
        label: "WebGL 2D 纹理上传",
        width,
        height,
        stats: computeBenchmarkStats([], 0),
        ranAt: new Date().toISOString(),
        error: "无法创建 WebGL 上下文",
      };
    }

    const srcCanvas = document.createElement("canvas");
    srcCanvas.width = width;
    srcCanvas.height = height;
    const srcCtx = srcCanvas.getContext("2d", { alpha: false })!;

    let program: WebGLProgram | null = null;
    let buffer: WebGLBuffer | null = null;
    let texture: WebGLTexture | null = null;

    try {
      program = createProgram(gl, VERTEX_SHADER_SRC, FRAG_RGBA_SRC);
      gl.useProgram(program);

      const quad = new Float32Array([
        -1, -1, 0, 1,
        1, -1, 1, 1,
        -1, 1, 0, 0,
        1, 1, 1, 0,
      ]);
      buffer = gl.createBuffer();
      gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
      gl.bufferData(gl.ARRAY_BUFFER, quad, gl.STATIC_DRAW);

      const aPos = gl.getAttribLocation(program, "a_pos");
      const aUv = gl.getAttribLocation(program, "a_uv");
      gl.enableVertexAttribArray(aPos);
      gl.vertexAttribPointer(aPos, 2, gl.FLOAT, false, 16, 0);
      gl.enableVertexAttribArray(aUv);
      gl.vertexAttribPointer(aUv, 2, gl.FLOAT, false, 16, 8);

      texture = createConfiguredTexture(gl, 0);
      gl.uniform1i(gl.getUniformLocation(program, "u_tex"), 0);
      gl.viewport(0, 0, width, height);

      const { drawTimes, elapsedMs } = await this.runLoop(
        durationMs,
        (frameIndex) => {
          const barX = (frameIndex * 20) % Math.max(1, width - 240);
          srcCtx.fillStyle = "#111827";
          srcCtx.fillRect(0, 0, width, height);
          srcCtx.fillStyle = "#22c55e";
          srcCtx.fillRect(barX, Math.round(height * 0.35), 240, 180);
          srcCtx.fillStyle = "#f8fafc";
          srcCtx.font = "bold 36px monospace";
          srcCtx.fillText(`WebGL2D texImage2D #${frameIndex + 1}`, 32, 72);

          const t0 = performance.now();
          gl.activeTexture(gl.TEXTURE0);
          gl.bindTexture(gl.TEXTURE_2D, texture);
          gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, srcCanvas);
          gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
          return performance.now() - t0;
        },
        (elapsed, frames) => {
          if (frames % 10 === 0) {
            onProgress?.({
              pipeline: "webgl2d",
              remainingMs: Math.max(0, durationMs - elapsed),
              currentFps: Number(((frames * 1000) / Math.max(1, elapsed)).toFixed(1)),
            });
          }
        },
      );

      return {
        pipeline: "webgl2d",
        label: "WebGL 2D 纹理上传",
        width,
        height,
        stats: computeBenchmarkStats(drawTimes, elapsedMs),
        ranAt: new Date().toISOString(),
      };
    } catch (err) {
      return {
        pipeline: "webgl2d",
        label: "WebGL 2D 纹理上传",
        width,
        height,
        stats: computeBenchmarkStats([], 0),
        ranAt: new Date().toISOString(),
        error: err instanceof Error ? err.message : String(err),
      };
    } finally {
      if (texture) gl.deleteTexture(texture);
      if (buffer) gl.deleteBuffer(buffer);
      if (program) gl.deleteProgram(program);
      gl.getExtension("WEBGL_lose_context")?.loseContext();
    }
  }

  private async runWebglYuv(
    resolution: BenchmarkResolutionSpec,
    previewHost: HTMLElement,
    durationMs: number,
    onProgress?: (info: { pipeline: BenchmarkPipelineId; remainingMs: number; currentFps: number }) => void,
  ): Promise<Module3BenchmarkResult> {
    const { width, height } = resolution;
    const canvas = createFreshPreviewCanvas(previewHost, width, height);
    const gl2 = canvas.getContext("webgl2", { alpha: false, desynchronized: true }) as WebGL2RenderingContext | null;
    const gl =
      gl2 ??
      (canvas.getContext("webgl", { alpha: false, desynchronized: true }) as WebGLRenderingContext | null);

    if (!gl) {
      return {
        pipeline: "webgl-yuv",
        label: "WebGL YUV420P 着色器渲染",
        width,
        height,
        stats: computeBenchmarkStats([], 0),
        ranAt: new Date().toISOString(),
        error: "无法创建 WebGL 上下文",
      };
    }

    const uvW = width >> 1;
    const uvH = height >> 1;
    const yPlane = new Uint8Array(width * height);
    const uPlane = new Uint8Array(uvW * uvH);
    const vPlane = new Uint8Array(uvW * uvH);
    uPlane.fill(112);
    vPlane.fill(146);

    let program: WebGLProgram | null = null;
    let buffer: WebGLBuffer | null = null;
    let texY: WebGLTexture | null = null;
    let texU: WebGLTexture | null = null;
    let texV: WebGLTexture | null = null;

    try {
      program = createProgram(gl, VERTEX_SHADER_SRC, FRAG_YUV420_SRC);
      gl.useProgram(program);

      const quad = new Float32Array([
        -1, -1, 0, 1,
        1, -1, 1, 1,
        -1, 1, 0, 0,
        1, 1, 1, 0,
      ]);
      buffer = gl.createBuffer();
      gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
      gl.bufferData(gl.ARRAY_BUFFER, quad, gl.STATIC_DRAW);

      const aPos = gl.getAttribLocation(program, "a_pos");
      const aUv = gl.getAttribLocation(program, "a_uv");
      gl.enableVertexAttribArray(aPos);
      gl.vertexAttribPointer(aPos, 2, gl.FLOAT, false, 16, 0);
      gl.enableVertexAttribArray(aUv);
      gl.vertexAttribPointer(aUv, 2, gl.FLOAT, false, 16, 8);

      texY = createConfiguredTexture(gl, 0);
      texU = createConfiguredTexture(gl, 1);
      texV = createConfiguredTexture(gl, 2);

      gl.uniform1i(gl.getUniformLocation(program, "u_texY"), 0);
      gl.uniform1i(gl.getUniformLocation(program, "u_texU"), 1);
      gl.uniform1i(gl.getUniformLocation(program, "u_texV"), 2);
      gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
      gl.viewport(0, 0, width, height);

      const internalFormat = gl2 ? gl2.R8 : gl.LUMINANCE;
      const texFormat = gl2 ? gl2.RED : gl.LUMINANCE;

      const { drawTimes, elapsedMs } = await this.runLoop(
        durationMs,
        (frameIndex) => {
          // Fast animated band mutation in planar Y/U/V memory to simulate WASM decoder output
          const bandRows = Math.max(40, Math.round(height * 0.16));
          const bandStartRow = (frameIndex * 12) % Math.max(1, height - bandRows);
          yPlane.fill(28);
          yPlane.fill(210, bandStartRow * width, (bandStartRow + bandRows) * width);

          const uvStartRow = bandStartRow >> 1;
          const uvBandRows = bandRows >> 1;
          uPlane.fill(140);
          uPlane.fill(64, uvStartRow * uvW, (uvStartRow + uvBandRows) * uvW);
          vPlane.fill(116);
          vPlane.fill(210, uvStartRow * uvW, (uvStartRow + uvBandRows) * uvW);

          const t0 = performance.now();
          gl.activeTexture(gl.TEXTURE0);
          gl.bindTexture(gl.TEXTURE_2D, texY);
          gl.texImage2D(gl.TEXTURE_2D, 0, internalFormat, width, height, 0, texFormat, gl.UNSIGNED_BYTE, yPlane);

          gl.activeTexture(gl.TEXTURE1);
          gl.bindTexture(gl.TEXTURE_2D, texU);
          gl.texImage2D(gl.TEXTURE_2D, 0, internalFormat, uvW, uvH, 0, texFormat, gl.UNSIGNED_BYTE, uPlane);

          gl.activeTexture(gl.TEXTURE2);
          gl.bindTexture(gl.TEXTURE_2D, texV);
          gl.texImage2D(gl.TEXTURE_2D, 0, internalFormat, uvW, uvH, 0, texFormat, gl.UNSIGNED_BYTE, vPlane);

          gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
          return performance.now() - t0;
        },
        (elapsed, frames) => {
          if (frames % 10 === 0) {
            onProgress?.({
              pipeline: "webgl-yuv",
              remainingMs: Math.max(0, durationMs - elapsed),
              currentFps: Number(((frames * 1000) / Math.max(1, elapsed)).toFixed(1)),
            });
          }
        },
      );

      return {
        pipeline: "webgl-yuv",
        label: "WebGL YUV420P 着色器渲染",
        width,
        height,
        stats: computeBenchmarkStats(drawTimes, elapsedMs),
        ranAt: new Date().toISOString(),
      };
    } catch (err) {
      return {
        pipeline: "webgl-yuv",
        label: "WebGL YUV420P 着色器渲染",
        width,
        height,
        stats: computeBenchmarkStats([], 0),
        ranAt: new Date().toISOString(),
        error: err instanceof Error ? err.message : String(err),
      };
    } finally {
      if (texY) gl.deleteTexture(texY);
      if (texU) gl.deleteTexture(texU);
      if (texV) gl.deleteTexture(texV);
      if (buffer) gl.deleteBuffer(buffer);
      if (program) gl.deleteProgram(program);
      gl.getExtension("WEBGL_lose_context")?.loseContext();
    }
  }
}
