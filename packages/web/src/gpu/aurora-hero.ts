/// <reference types="@webgpu/types" />
// The landing's hero: aurora curtains behind the hero copy (DESIGN.md → Landing). index.astro
// imports this only when the browser has WebGPU and hands it a device it requested while this
// module downloaded; everywhere else the hero keeps its CSS glow, and the page is the same.
// The shaders are plain WGSL (aurora.wgsl), so nothing is compiled to WGSL in the browser.
import shaderCode from "./aurora.wgsl?raw";

type V3 = [number, number, number];
type V4 = [number, number, number, number];

/** sRGB 0..1 from #rrggbb. */
const hex = (v: string): V3 => {
  const n = Number.parseInt(v.slice(1), 16);
  return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255];
};

const toLinearChan = (c: number) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
const toLinear = (c: V3): V3 => [toLinearChan(c[0]), toLinearChan(c[1]), toLinearChan(c[2])];
const linearToOklab = (c: V3): V3 => {
  const l = Math.max(0, 0.4122214708 * c[0] + 0.5363325363 * c[1] + 0.0514459929 * c[2]) ** (1 / 3);
  const m = Math.max(0, 0.2119034982 * c[0] + 0.6806995451 * c[1] + 0.1073969566 * c[2]) ** (1 / 3);
  const s = Math.max(0, 0.0883024619 * c[0] + 0.2817188376 * c[1] + 0.6299787005 * c[2]) ** (1 / 3);
  return [
    0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s,
    1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s,
    0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s,
  ];
};

/** The page --bg under the curtains (so the canvas meets the page with no seam). */
const BG_LIN = toLinear(hex("#050607"));
/** Curtain colors: deep, body, hot core (pre-converted to Oklab once on CPU). */
const DEEP_LIN = toLinear(hex("#0e4f6b"));
const C0_LAB = linearToOklab(DEEP_LIN);
const C1_LAB = linearToOklab(toLinear(hex("#22d3a0")));
const C2_LAB = linearToOklab(toLinear(hex("#d6ffef")));
const MILKY_COL: V3 = [
  (DEEP_LIN[0] * 0.5 + 0.25) * 6e-3,
  (DEEP_LIN[1] * 0.5 + 0.275) * 6e-3,
  (DEEP_LIN[2] * 0.5 + 0.25) * 6e-3,
];

const BRIGHTNESS = 0.95;
/** How much the curtains dim behind the copy. */
const COPY_FADE = 0.9;
const TAU = 6.2831853;

const MAX_DPR = 2;
const MAX_DT = 1 / 20;
/** Longest side of the HDR light target. */
const MAX_ACCUM_SIDE = 2048;
/** The bloom and bokeh targets are this many times smaller than the HDR target. */
const LOW_DIV = 4;
/** Side length of the periodic 2D Perlin slice texture (8 texels per lattice cell over 32^2). */
const PERLIN_SLICE_SIZE = 256;
const HDR: GPUTextureFormat = "rgba16float";
const LIGHT_FMT: GPUTextureFormat = "r16float";
/** Tap direction and spacing of the four bloom blurs, in texels. */
const BLURS: [number, number][] = [
  [1, 0],
  [0, 1],
  [3, 0],
  [0, 3],
];

// ---- curtain layouts: interpolated by the canvas aspect ----

type SheetDef = { geo: V4; edge: V4; shape: V4; motion: V4; look: V4; extra: V4 };
type Layout = { sheets: SheetDef[]; milky: V4 };

const WIDE: Layout = {
  sheets: [
    // Near curtain, at focus.
    {
      geo: [1.2, -0.8, -0.27, 0.06],
      edge: [1.0, 0.12, 0.05, 0.012],
      shape: [0.8, 0.12, 0.0012, 1.3],
      motion: [0.9, 2.3, 0.025, 0.06],
      look: [45, 1.15, 3.2, 0.16],
      extra: [0.004, 0.6, 0.002, 0.03],
    },
    // A second fold of it, a little behind the focal plane.
    {
      geo: [1.15, -1.0, -0.12, 0.07],
      edge: [0.86, 0.06, 0, 0.02],
      shape: [0.75, 0.05, 0.004, 5.7],
      motion: [0.6, 1.7, 0.02, -0.07],
      look: [36, 1, 2.4, 0.22],
      extra: [0.006, 0.4, 0.006, 0.08],
    },
    // Big curtain far out of focus: a wide wall of soft bands behind and beyond the near one.
    {
      geo: [1.5, -1.4, -0.2, 0.32],
      edge: [0.66, -0.1, 0.08, 0.03],
      shape: [1.1, 0.15, 0.017, 9.1],
      motion: [0.35, 1.4, 0.012, 0.04],
      look: [11, 1.6, 0.75, 0.3],
      extra: [0.04, 0, 0, 0.2],
    },
    // Foreground fold, far out of focus: a ribbon lit along its upper edge, dark below.
    {
      geo: [1.35, -5, -0.1, 0.1],
      edge: [0.8, -0.14, 0.1, 0.015],
      shape: [0.04, 0.6, 0.035, 13.3],
      motion: [0.25, 1.2, 0.002, 0.03],
      look: [10, 0.5, 0.7, 0.35],
      extra: [0.07, 0, 0, 0.05],
    },
    // A faint, out-of-focus curtain edge at the far left.
    {
      geo: [-0.25, -1.2, -0.06, 0.2],
      edge: [0.95, 0, 0, 0.05],
      shape: [0.8, 0.04, 0.05, 17.9],
      motion: [0.4, 1, 0.005, 0.03],
      look: [4, 1, 1.2, 0.3],
      extra: [0.03, 0, 0, 0.3],
    },
  ],
  milky: [0.25, 1.05, 0.62, -0.05],
};

const SQUARE: Layout = {
  sheets: [
    {
      geo: [0.84, -0.8, -0.2, 0.06],
      edge: [0.96, 0.12, 0.05, 0.012],
      shape: [0.95, 0.2, 0.0012, 1.3],
      motion: [0.78, 2.1, 0.01, 0.09],
      look: [30, 1, 1.9, 0.16],
      extra: [0.004, 0.35, 0.004, 0],
    },
    {
      geo: [0.96, -1.0, -0.1, 0.04],
      edge: [0.86, 0.06, 0, 0.02],
      shape: [0.75, 0.1, 0.005, 5.7],
      motion: [0.6, 1.6, 0.012, -0.07],
      look: [20, 1, 1.6, 0.22],
      extra: [0.006, 0.25, 0.006, 0],
    },
    {
      geo: [1.0, -1.4, -0.16, 0.24],
      edge: [0.68, -0.1, 0.08, 0.03],
      shape: [1.1, 0.15, 0.017, 9.1],
      motion: [0.35, 1.3, 0.012, 0.04],
      look: [9, 1.6, 0.75, 0.3],
      extra: [0.04, 0, 0, 0.2],
    },
    {
      geo: [0.85, -5, -0.1, 0.08],
      edge: [0.84, -0.12, 0.1, 0.015],
      shape: [0.04, 0.5, 0.035, 13.3],
      motion: [0.25, 1.1, 0.002, 0.03],
      look: [8, 0.5, 0.7, 0.35],
      extra: [0.07, 0, 0, 0.05],
    },
    {
      geo: [-0.25, -1.2, -0.06, 0.12],
      edge: [0.95, 0, 0, 0.05],
      shape: [0.8, 0.03, 0.07, 17.9],
      motion: [0.4, 1, 0.005, 0.03],
      look: [6, 1, 1.2, 0.3],
      extra: [0.03, 0, 0, 0],
    },
  ],
  milky: [0.2, 1.05, 0.7, -0.05],
};

const PORTRAIT: Layout = {
  sheets: [
    {
      geo: [0.3, -0.45, -0.55, 0.32],
      edge: [0.3, 0.04, 0, 0.008],
      shape: [0.5, 0.22, 0.001, 1.3],
      motion: [0.78, 2.2, 0.01, 0.09],
      look: [30, 1, 1.9, 0.14],
      extra: [0.004, 0.35, 0.004, 0],
    },
    {
      geo: [0.42, -0.6, -0.25, 0.25],
      edge: [0.26, 0.04, 0, 0.015],
      shape: [0.45, 0.1, 0.004, 5.7],
      motion: [0.6, 1.6, 0.012, -0.07],
      look: [20, 1, 1.6, 0.22],
      extra: [0.006, 0.25, 0.006, 0],
    },
    {
      geo: [0.5, -1.0, -0.05, 0.16],
      edge: [0.3, -0.05, 0.05, 0.03],
      shape: [0.4, 0.22, 0.035, 9.1],
      motion: [0.55, 1.2, 0.01, 0.05],
      look: [6, 1, 1.4, 0.22],
      extra: [0.02, 0, 0, 0],
    },
    {
      geo: [0.25, -5, -0.07, 0.07],
      edge: [0.86, -0.08, 0.1, 0.015],
      shape: [0.04, 0.4, 0.03, 13.3],
      motion: [0.25, 1.1, 0.002, 0.03],
      look: [8, 0.5, 0.7, 0.25],
      extra: [0.06, 0, 0, 0.1],
    },
    {
      geo: [-0.25, -1.2, -0.06, 0.1],
      edge: [0.5, 0, 0, 0.05],
      shape: [0.5, 0, 0.07, 17.9],
      motion: [0.4, 1, 0.005, 0.03],
      look: [6, 1, 1.2, 0.3],
      extra: [0.03, 0, 0, 0],
    },
  ],
  milky: [0.0, 0.75, 1.0, 0.65],
};

const smoothstep = (e0: number, e1: number, x: number) => {
  const k = Math.min(1, Math.max(0, (x - e0) / (e1 - e0)));
  return k * k * (3 - 2 * k);
};
const lerp4 = (a: V4, b: V4, k: number) => a.map((v, i) => v + ((b[i] ?? v) - v) * k) as V4;
const lerpLayout = (a: Layout, b: Layout, t: number): Layout => {
  const sk = smoothstep(0, 1, t);
  return {
    sheets: a.sheets.map((s, i) => {
      const o = b.sheets[i] ?? s;
      return {
        geo: lerp4(s.geo, o.geo, sk),
        edge: lerp4(s.edge, o.edge, sk),
        shape: lerp4(s.shape, o.shape, sk),
        motion: lerp4(s.motion, o.motion, sk),
        look: lerp4(s.look, o.look, sk),
        extra: lerp4(s.extra, o.extra, sk),
      };
    }),
    milky: lerp4(a.milky, b.milky, sk),
  };
};

const layoutFor = (aspect: number): Layout =>
  aspect < 1.05
    ? lerpLayout(PORTRAIT, SQUARE, (aspect - 0.5) / 0.55)
    : lerpLayout(SQUARE, WIDE, (aspect - 1.05) / 0.68);

// ---- uniform layouts (WGSL `Uniforms`, `Frame`, `Sheet`, in f32 slots) ----

const UNIFORMS_FLOATS = 16; // 64 bytes
const FRAME_FLOATS = 24; // 96 bytes
const SHEET_FLOATS = 44; // 176 bytes per Sheet

/**
 * Start the aurora in `canvas`, keeping it dim behind `copy`.
 * Reduced motion holds a still frame; off-screen or in a hidden tab, nothing renders (no rAF ticks).
 * Any GPU failure removes the canvas, leaving the CSS glow behind it.
 */
export function startAuroraHero(
  canvas: HTMLCanvasElement,
  copy: HTMLElement,
  device: GPUDevice,
): void {
  let failed = false;
  let rafId = 0;
  let onScreen = true;
  let sizeDirty = true;
  let copyDirty = true;
  let milkyDirty = true;
  let ready = false;

  const reduced = matchMedia("(prefers-reduced-motion: reduce)");

  const io = new IntersectionObserver(([entry]) => {
    const visible = entry?.isIntersecting ?? true;
    if (visible === onScreen) return;
    onScreen = visible;
    if (visible) {
      lastNow = 0;
      wake();
    }
  });
  io.observe(canvas);

  const ro = new ResizeObserver(() => {
    sizeDirty = true;
    copyDirty = true;
    wake();
  });
  ro.observe(canvas);
  ro.observe(copy);

  const onVisibility = () => {
    if (!document.hidden) {
      lastNow = 0;
      wake();
    }
  };
  const onReducedChange = () => {
    lastNow = 0;
    wake();
  };
  const onResize = () => {
    sizeDirty = true;
    copyDirty = true;
    wake();
  };
  const onFontsDone = () => {
    copyDirty = true;
    wake();
  };
  document.addEventListener("visibilitychange", onVisibility);
  reduced.addEventListener("change", onReducedChange);
  window.addEventListener("resize", onResize, { passive: true });
  void document.fonts?.ready.then(onFontsDone);
  document.fonts?.addEventListener?.("loadingdone", onFontsDone);

  const cleanup = () => {
    if (rafId !== 0) {
      cancelAnimationFrame(rafId);
      rafId = 0;
    }
    io.disconnect();
    ro.disconnect();
    document.removeEventListener("visibilitychange", onVisibility);
    reduced.removeEventListener("change", onReducedChange);
    window.removeEventListener("resize", onResize);
    document.fonts?.removeEventListener?.("loadingdone", onFontsDone);
  };

  const fail = (message: string) => {
    if (failed) return;
    failed = true;
    cleanup();
    console.error(message);
    canvas.remove();
  };
  device.addEventListener("uncapturederror", (event) => fail(event.error.message));
  void device.lost.then((info) => {
    if (info.reason !== "destroyed") fail(`GPU device lost: ${info.message}`);
  });

  const format = navigator.gpu.getPreferredCanvasFormat();
  const context = canvas.getContext("webgpu");
  if (!context) throw new Error("no WebGPU canvas context");
  context.configure({ device, format, alphaMode: "premultiplied" });

  // ---- resources ----

  const uboAlign = Math.max(256, device.limits.minUniformBufferOffsetAlignment);
  const uboFloats = uboAlign >> 2;

  const uniformData = new Float32Array(UNIFORMS_FLOATS);
  const frameData = new Float32Array(FRAME_FLOATS);
  const frameInts = new Uint32Array(frameData.buffer);
  const sheetData = new Float32Array(5 * uboFloats);
  const sheetInts = new Uint32Array(sheetData.buffer);

  const uniformBuffer = device.createBuffer({
    size: uniformData.byteLength,
    usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
  });
  const frameBuffer = device.createBuffer({
    size: frameData.byteLength,
    usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
  });
  const sheetBuffer = device.createBuffer({
    size: sheetData.byteLength,
    usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
  });
  const blurData = new Float32Array(BLURS.length * uboFloats);
  BLURS.forEach(([bx, by], k) => {
    blurData[k * uboFloats] = bx;
    blurData[k * uboFloats + 1] = by;
  });
  const blurBuffer = device.createBuffer({
    size: blurData.byteLength,
    usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
  });
  device.queue.writeBuffer(blurBuffer, 0, blurData);

  /** 32^3 perlin gradients, vec3f with a 16-byte stride. */
  const gradients = device.createBuffer({ size: 32 ** 3 * 16, usage: GPUBufferUsage.STORAGE });
  const samplerClamp = device.createSampler({
    magFilter: "linear",
    minFilter: "linear",
    addressModeU: "clamp-to-edge",
    addressModeV: "clamp-to-edge",
  });
  const samplerRepeat = device.createSampler({
    magFilter: "linear",
    minFilter: "linear",
    addressModeU: "repeat",
    addressModeV: "repeat",
  });

  const FRAGMENT = GPUShaderStage.FRAGMENT;
  const VERT_FRAG = GPUShaderStage.VERTEX | FRAGMENT;
  const sharedLayout = device.createBindGroupLayout({
    entries: [
      { binding: 0, visibility: VERT_FRAG, buffer: { type: "uniform" } },
      { binding: 1, visibility: FRAGMENT, buffer: { type: "uniform" } },
      { binding: 2, visibility: FRAGMENT, sampler: { type: "filtering" } },
      { binding: 3, visibility: FRAGMENT, sampler: { type: "filtering" } },
      { binding: 4, visibility: FRAGMENT, buffer: { type: "read-only-storage" } },
    ],
  });
  const fillLayout = device.createBindGroupLayout({
    entries: [{ binding: 5, visibility: GPUShaderStage.COMPUTE, buffer: { type: "storage" } }],
  });
  const sheetLayout = device.createBindGroupLayout({
    entries: [
      { binding: 0, visibility: VERT_FRAG, buffer: { type: "uniform", hasDynamicOffset: true } },
      { binding: 1, visibility: FRAGMENT, texture: {} },
    ],
  });
  const blurLayout = device.createBindGroupLayout({
    entries: [
      { binding: 0, visibility: FRAGMENT, buffer: { type: "uniform", hasDynamicOffset: true } },
      { binding: 1, visibility: FRAGMENT, texture: {} },
    ],
  });
  const triSrcLayout = device.createBindGroupLayout({
    entries: [
      { binding: 0, visibility: FRAGMENT, texture: {} },
      { binding: 1, visibility: FRAGMENT, texture: {} },
      { binding: 2, visibility: FRAGMENT, texture: {} },
    ],
  });
  const shared = device.createBindGroup({
    layout: sharedLayout,
    entries: [
      { binding: 0, resource: { buffer: uniformBuffer } },
      { binding: 1, resource: { buffer: frameBuffer } },
      { binding: 2, resource: samplerClamp },
      { binding: 3, resource: samplerRepeat },
      { binding: 4, resource: { buffer: gradients } },
    ],
  });

  const perlinTex = device.createTexture({
    size: [PERLIN_SLICE_SIZE, PERLIN_SLICE_SIZE],
    format: HDR,
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.RENDER_ATTACHMENT,
  });
  const perlinView = perlinTex.createView();
  const sheetGroup = device.createBindGroup({
    layout: sheetLayout,
    entries: [
      { binding: 0, resource: { buffer: sheetBuffer, size: SHEET_FLOATS * 4 } },
      { binding: 1, resource: perlinView },
    ],
  });

  // ---- pipelines: 7 total, compiled in parallel ----

  const module = device.createShaderModule({ code: shaderCode });
  const pass = (entryPoint: string, groups: GPUBindGroupLayout[], target: GPUTextureFormat) =>
    device.createRenderPipelineAsync({
      layout: device.createPipelineLayout({ bindGroupLayouts: groups }),
      vertex: { module, entryPoint: "fullScreenTriangle" },
      fragment: { module, entryPoint, targets: [{ format: target }] },
    });

  const pipelines = Promise.all([
    device.createRenderPipelineAsync({
      layout: device.createPipelineLayout({ bindGroupLayouts: [sharedLayout, sheetLayout] }),
      vertex: { module, entryPoint: "sheetStrip" },
      primitive: { topology: "triangle-strip" },
      fragment: {
        module,
        entryPoint: "sheetFragment",
        targets: [
          {
            format: LIGHT_FMT,
            blend: {
              color: { operation: "add", srcFactor: "one", dstFactor: "one" },
              alpha: { operation: "add", srcFactor: "one", dstFactor: "one" },
            },
          },
        ],
      },
    }),
    pass("perlinSlice", [sharedLayout], HDR),
    pass("milkyFragment", [sharedLayout], HDR),
    pass("compositeFragment", [sharedLayout, triSrcLayout], format),
    pass("lowFragment", [sharedLayout, triSrcLayout], HDR),
    pass("blur", [sharedLayout, blurLayout], HDR),
    device.createComputePipelineAsync({
      layout: device.createPipelineLayout({ bindGroupLayouts: [fillLayout] }),
      compute: { module, entryPoint: "fill" },
    }),
  ]);

  // ---- size-dependent targets ----

  let width = 0;
  let height = 0;
  let cssWidth = 0;
  let cssHeight = 0;
  let aspect = 1;
  let layout: Layout = WIDE;
  const makeTargets = (w: number, h: number) => {
    const fit = Math.min(1, MAX_ACCUM_SIDE / Math.max(w, h));
    const size: [number, number] = [
      Math.max(1, Math.round(w * fit)),
      Math.max(1, Math.round(h * fit)),
    ];
    const lowSize: [number, number] = [
      Math.max(1, Math.ceil(size[0] / LOW_DIV)),
      Math.max(1, Math.ceil(size[1] / LOW_DIV)),
    ];
    const usage = GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.RENDER_ATTACHMENT;
    const light = device.createTexture({ size, format: LIGHT_FMT, usage });
    const bokeh = device.createTexture({ size: lowSize, format: LIGHT_FMT, usage });
    const milky = device.createTexture({ size: lowSize, format: HDR, usage });
    const lowA = device.createTexture({ size: lowSize, format: HDR, usage });
    const lowB = device.createTexture({ size: lowSize, format: HDR, usage });
    const lightView = light.createView();
    const bokehView = bokeh.createView();
    const milkyView = milky.createView();
    const lowAView = lowA.createView();
    const lowBView = lowB.createView();
    const makeBlurGroup = (view: GPUTextureView) =>
      device.createBindGroup({
        layout: blurLayout,
        entries: [
          { binding: 0, resource: { buffer: blurBuffer, size: 16 } },
          { binding: 1, resource: view },
        ],
      });
    return {
      size,
      textures: [light, bokeh, milky, lowA, lowB],
      lightView,
      bokehView,
      milkyView,
      lowAView,
      lowBView,
      blurGroupA: makeBlurGroup(lowAView),
      blurGroupB: makeBlurGroup(lowBView),
      lowInputGroup: device.createBindGroup({
        layout: triSrcLayout,
        entries: [
          { binding: 0, resource: lightView },
          { binding: 1, resource: bokehView },
          { binding: 2, resource: milkyView },
        ],
      }),
      compositeGroup: device.createBindGroup({
        layout: triSrcLayout,
        entries: [
          { binding: 0, resource: lightView },
          { binding: 1, resource: lowAView },
          { binding: 2, resource: bokehView },
        ],
      }),
    };
  };
  let targets: ReturnType<typeof makeTargets> | null = null;

  // Static frame constants written once
  frameData[2] = COPY_FADE;
  frameData.set(BG_LIN, 4);
  frameData.set(C0_LAB, 8);
  frameData.set(C1_LAB, 12);
  frameData.set(C2_LAB, 16);
  frameData.set(MILKY_COL, 20);
  let frameStaticDirty = true;

  const activeSheets = [true, true, true, true, true];

  const packStaticSheets = () => {
    if (!targets) return;
    const pix = 1 / targets.size[1];
    uniformData[1] = aspect;
    uniformData[2] = pix;
    uniformData.set(layout.milky, 4);
    const aspectScale = 0.35 + 0.65 * smoothstep(0.5, 1.3, aspect);
    for (let i = 0; i < layout.sheets.length; i++) {
      const s = layout.sheets[i];
      if (!s) continue;
      activeSheets[i] = s.shape[1] * BRIGHTNESS >= 1e-4;
      const at = i * uboFloats;
      const span = s.geo[3] - s.geo[2];
      const invSpan = 1 / span;
      const fa = s.motion[0];
      const ff = s.motion[1] * TAU;
      const swayAmp = s.motion[2];
      const faOverFf = fa / ff;
      const fa25OverFf23 = (fa * 0.25) / (ff * 2.3);
      const seed = s.shape[3];
      const cocBase = s.shape[2];
      const cocMax = cocBase + s.extra[2];
      const maxShift =
        1.6 * Math.abs(swayAmp * invSpan) + Math.abs(faOverFf) * (1 + 0.25 / 2.3) + 1e-4;
      const yeAmp = Math.min(s.shape[0] * 0.3, 0.03) * aspectScale;

      // Conservative curved-strip bounds for each sheet
      const dyMin = Math.max(0.05, -s.geo[1]);
      const sRight =
        Math.max(Math.abs(s.geo[3]), Math.abs(s.geo[3] + 0.5 * span)) + 1.6 * Math.abs(swayAmp);
      const maxStretchRight = (Math.hypot(1, sRight) / dyMin) * invSpan * (1 + 1.25 * fa);
      const srMax = s.extra[3] + (cocMax + pix) * maxStretchRight;
      const stripUMin = (cocBase >= 0.012 ? 0 : -0.3) - maxShift - 0.03;
      const stripUMax = (cocBase >= 0.012 ? 1 : 1 + srMax) + maxShift + 0.03;
      const yeMax =
        s.edge[0] +
        Math.max(-0.8 * s.edge[1], 1.5 * s.edge[1]) +
        Math.max(0, s.edge[2]) * 2.25 +
        yeAmp * 1.4;
      const stripYMax = Math.min(
        1,
        Math.max(0.05, yeMax + 6 * (s.extra[0] + s.edge[3] + cocMax + pix)),
      );
      const yeMin =
        s.edge[0] +
        Math.min(-0.8 * s.edge[1], 1.5 * s.edge[1]) +
        Math.min(0, s.edge[2]) * 2.25 -
        yeAmp * 1.4;
      const stripYMin = Math.max(0, Math.min(stripYMax, yeMin - 12 * s.shape[0]));

      sheetData[at + 0] = s.geo[0];
      sheetData[at + 1] = s.geo[1];
      sheetData[at + 2] = s.geo[2];
      sheetData[at + 3] = invSpan;
      sheetData.set(s.edge, at + 4);
      sheetData[at + 8] = 1 / s.shape[0];
      sheetData[at + 9] = s.shape[1] * BRIGHTNESS;
      sheetData[at + 10] = cocBase;
      sheetData[at + 11] = seed;
      sheetData[at + 12] = fa;
      sheetData[at + 13] = ff;
      sheetData[at + 14] = swayAmp;
      sheetData[at + 15] = faOverFf;
      sheetData.set(s.look, at + 16);
      sheetData.set(s.extra, at + 20);
      sheetData[at + 28] = yeAmp;
      sheetData[at + 31] = 4e-4 / (Math.exp(s.look[2] * 0.7) * 6);
      sheetData[at + 32] = 3.6 * Math.min(s.look[2] / 3, 1);
      sheetData[at + 35] = seed * 1.9;
      sheetData[at + 36] = (cocBase >= 0.012 ? 0 : -0.3) - maxShift;
      sheetData[at + 37] = cocBase >= 0.012 ? 1 + maxShift : 1e9;
      sheetData[at + 38] = fa25OverFf23;
      sheetInts[at + 39] = Math.trunc(Math.fround(Math.fround(seed) * 1000)) >>> 0;
      sheetData[at + 40] = stripUMin;
      sheetData[at + 41] = stripUMax;
      sheetData[at + 42] = stripYMin;
      sheetData[at + 43] = stripYMax;
    }
  };

  const resize = () => {
    const cw = canvas.clientWidth;
    const ch = canvas.clientHeight;
    const dpr = Math.min(window.devicePixelRatio || 1, MAX_DPR);
    const maxSize = device.limits.maxTextureDimension2D;
    const w = Math.max(1, Math.min(maxSize, Math.round(cw * dpr)));
    const h = Math.max(1, Math.min(maxSize, Math.round(ch * dpr)));
    sizeDirty = false;
    if (targets && w === width && h === height && cw === cssWidth && ch === cssHeight) return;
    width = w;
    height = h;
    cssWidth = cw;
    cssHeight = ch;
    canvas.width = w;
    canvas.height = h;
    if (targets) for (const t of targets.textures) t.destroy();
    targets = makeTargets(w, h);
    aspect = (cw || w) / (ch || h);
    layout = layoutFor(aspect);
    frameData[0] = w / Math.max(cw, 1);
    frameStaticDirty = true;
    packStaticSheets();
    copyDirty = true;
    milkyDirty = true;
  };

  // ---- the copy block, in canvas UV (re-measured only when layout or fonts change) ----

  const copyRect: V4 = [0, 0, 0, 0];
  const range = document.createRange();
  const measureCopy = () => {
    copyDirty = false;
    let left = Number.POSITIVE_INFINITY;
    let top = Number.POSITIVE_INFINITY;
    let right = Number.NEGATIVE_INFINITY;
    let bottom = Number.NEGATIVE_INFINITY;
    for (const child of copy.children) {
      range.selectNodeContents(child);
      const r = range.getBoundingClientRect();
      if (r.width === 0 && r.height === 0) continue;
      left = Math.min(left, r.left);
      top = Math.min(top, r.top);
      right = Math.max(right, r.right);
      bottom = Math.max(bottom, r.bottom);
    }
    if (!Number.isFinite(left)) return;
    const box = canvas.getBoundingClientRect();
    if (box.width === 0 || box.height === 0) return;
    copyRect[0] = (left - box.left) / box.width;
    copyRect[1] = (top - box.top) / box.height;
    copyRect[2] = (right - box.left) / box.width;
    copyRect[3] = (bottom - box.top) / box.height;
    uniformData[12] = (copyRect[0] + copyRect[2]) * 0.5 * aspect;
    uniformData[13] = (copyRect[1] + copyRect[3]) * 0.5;
    uniformData[14] = (copyRect[2] - copyRect[0]) * 0.5 * aspect;
    uniformData[15] = (copyRect[3] - copyRect[1]) * 0.5;
    milkyDirty = true;
  };

  const writeTimeUniforms = (t: number) => {
    const grainStep = Math.floor(((t * 7.3) % 1) * 65536) >>> 0;
    frameInts[1] = Math.imul(grainStep ^ 0x9e3779b9, 2246822519) >>> 0;
    if (frameStaticDirty) {
      device.queue.writeBuffer(frameBuffer, 0, frameData);
      frameStaticDirty = false;
    } else {
      device.queue.writeBuffer(frameBuffer, 4, frameData, 1, 1);
    }

    uniformData[0] = t;
    uniformData[8] = t * 0.05;
    uniformData[9] = t * 0.08 + 4.1;
    uniformData[10] = t * 0.07 + 2.2;
    uniformData[11] = t * 0.06 + 9.3;
    device.queue.writeBuffer(uniformBuffer, 0, uniformData);

    for (let i = 0; i < layout.sheets.length; i++) {
      const s = layout.sheets[i];
      if (!s || !activeSheets[i]) continue;
      const at = i * uboFloats;
      const seed = s.shape[3];
      const mw = s.motion[3];
      sheetData[at + 24] = -t * mw * TAU + seed * 3.1;
      sheetData[at + 25] = t * mw * 4.1 + seed * 1.3;
      sheetData[at + 26] = -t * 0.21 + seed;
      sheetData[at + 27] = t * 0.17 + seed * 1.7;
      sheetData[at + 29] = -t * 0.21 + seed;
      sheetData[at + 30] = t * 0.37 + seed * 2;
      sheetData[at + 33] = seed * 7.1 - t * 0.035;
      sheetData[at + 34] = seed * 3.3 - t * 0.06;
    }
    device.queue.writeBuffer(sheetBuffer, 0, sheetData);
  };

  // ---- the loop ----

  let time = 0;
  let lastNow = 0;
  let stillKey = "";
  let renderFn: ((now: number) => void) | null = null;

  const wake = () => {
    if (failed || !ready || rafId !== 0 || !renderFn) return;
    if (!onScreen || document.hidden) return;
    rafId = requestAnimationFrame(renderFn);
  };

  void pipelines.then(
    ([sheetPipe, perlinSlice, milkyPipe, composite, low, blurPipe, fill]) => {
      if (failed) return;
      const encoder = device.createCommandEncoder();
      const compute = encoder.beginComputePass();
      compute.setPipeline(fill);
      compute.setBindGroup(
        0,
        device.createBindGroup({
          layout: fillLayout,
          entries: [{ binding: 5, resource: { buffer: gradients } }],
        }),
      );
      compute.dispatchWorkgroups(4, 4, 8);
      compute.end();
      device.queue.submit([encoder.finish()]);

      const draw = (
        view: GPUTextureView,
        pipeline: GPURenderPipeline,
        input: GPUBindGroup | null,
        enc: GPUCommandEncoder,
      ) => {
        const p = enc.beginRenderPass({
          colorAttachments: [{ view, loadOp: "clear", storeOp: "store" }],
        });
        p.setPipeline(pipeline);
        p.setBindGroup(0, shared);
        if (input) p.setBindGroup(1, input);
        p.draw(3);
        p.end();
      };

      const drawSheets = (
        view: GPUTextureView,
        indices: readonly number[],
        enc: GPUCommandEncoder,
      ) => {
        const p = enc.beginRenderPass({
          colorAttachments: [{ view, loadOp: "clear", storeOp: "store" }],
        });
        p.setPipeline(sheetPipe);
        p.setBindGroup(0, shared);
        for (const i of indices) {
          if (!activeSheets[i]) continue;
          p.setBindGroup(1, sheetGroup, [i * uboAlign]);
          p.draw(10);
        }
        p.end();
      };

      renderFn = (now: number) => {
        rafId = 0;
        const realDt = lastNow === 0 ? 1 / 60 : Math.min((now - lastNow) / 1000, 0.25);
        lastNow = now;
        if (failed || !onScreen || document.hidden) return;
        if (sizeDirty || !targets) resize();
        if (copyDirty) measureCopy();
        const paused = reduced.matches;
        const dt = paused ? 0 : Math.min(realDt, MAX_DT);
        time += dt;

        // Paused (reduced motion): draw once and stop rAF until size or copy box changes.
        if (paused) {
          const key = `${width}x${height}:${copyRect.join(",")}`;
          if (key === stillKey) return;
          stillKey = key;
        } else {
          stillKey = "";
        }
        if (!targets) return;
        writeTimeUniforms(time);

        const t = targets;
        const enc = device.createCommandEncoder();
        if (milkyDirty) {
          draw(t.milkyView, milkyPipe, null, enc);
          milkyDirty = false;
        }
        draw(perlinView, perlinSlice, null, enc);
        drawSheets(t.bokehView, [2, 3, 4], enc);
        drawSheets(t.lightView, [0, 1], enc);
        draw(t.lowAView, low, t.lowInputGroup, enc);
        for (let k = 0; k < BLURS.length; k++) {
          const toB = k % 2 === 0;
          const p = enc.beginRenderPass({
            colorAttachments: [
              { view: toB ? t.lowBView : t.lowAView, loadOp: "clear", storeOp: "store" },
            ],
          });
          p.setPipeline(blurPipe);
          p.setBindGroup(0, shared);
          p.setBindGroup(1, toB ? t.blurGroupA : t.blurGroupB, [k * uboAlign]);
          p.draw(3);
          p.end();
        }
        draw(context.getCurrentTexture().createView(), composite, t.compositeGroup, enc);
        device.queue.submit([enc.finish()]);

        if (!paused) wake();
      };
      ready = true;
      wake();
    },
    (error: unknown) => fail(error instanceof Error ? error.message : String(error)),
  );
}
