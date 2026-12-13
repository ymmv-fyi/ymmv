// The landing's aurora: curtains of rays seen from below on a fast lens, a bloom pass, and the
// composite with stars, grain and the page background. Plain WGSL (no runtime shader compiler).
//
// Passes, in order (aurora-hero.ts):
//   Once:      fill (32^3 Perlin gradients)
//   On resize: milkyFragment (quarter-res static Milky Way)
//   Per frame: perlinSlice (256^2 periodic 2D noise slices)
//           -> sheet x3 (quarter-res bokeh sheets 2..4 over tight strips -> r16float)
//           -> sheet x2 (full-res sharp sheets 0..1 over tight strips -> r16float)
//           -> lowFragment (quarter-res bright-pass + Milky Way -> rgba16float)
//           -> blur x4 (separable Gaussian bloom, one pipeline via dynamic offset)
//           -> compositeFragment (full-res color ramp, stars, vignette, grain, tonemap, dither)

// ---- shared ----

struct FullScreenOut {
  @builtin(position) pos: vec4f,
  @location(0) uv: vec2f,
}

@vertex fn fullScreenTriangle(@builtin(vertex_index) vertexIndex: u32) -> FullScreenOut {
  const pos = array<vec2f, 3>(vec2f(-1, -1), vec2f(3, -1), vec2f(-1, 3));
  const uv = array<vec2f, 3>(vec2f(0, 1), vec2f(2, 1), vec2f(0, -1));
  return FullScreenOut(vec4f(pos[vertexIndex], 0, 1), uv[vertexIndex]);
}

struct Sheet {
  geo: vec4f,    // x0, y0, z0, invSpan
  edge: vec4f,   // e0, e1, e2, eSoft
  shape: vec4f,  // invL, brightScale, cocBase, seed
  motion: vec4f, // fa, ff, swayAmp, faOverFf
  look: vec4f,   // lookX, contrast, lookZ, sfBase
  extra: vec4f,  // extraX, extraY, extraZ, extraW
  pre0: vec4f,   // phT, ph2T, swayT1, swayT2
  pre1: vec4f,   // yeAmp, yeT1, yeT2, envThresh
  pre2: vec4f,   // hotScale, n1OffX, n2OffX, n4OffX
  pre3: vec3f,   // uMinBound, uMaxBound, fa25OverFf23
  iseed: u32,
  bounds: vec4f, // stripUMin, stripUMax, stripYMin, stripYMax
}

struct Uniforms {
  time: f32,
  aspect: f32,
  pix: f32,
  _pad0: f32,
  milky: vec4f,
  zSlices: vec4f, // z for n1, n2, n4, n3
  copyBox: vec4f, // center.xy, half.xy (scaled by vec2f(aspect, 1))
}

struct Frame {
  pixelRatio: f32,
  grainSeed: u32,
  copyFade: f32,
  _pad0: f32,
  bgLin: vec3f,
  c0Lab: vec3f,
  c1Lab: vec3f,
  c2Lab: vec3f,
  milkyCol: vec3f,
}

struct BlurParams {
  dir: vec2f,
}

@group(0) @binding(0) var<uniform> uniforms: Uniforms;
@group(0) @binding(1) var<uniform> frame: Frame;
@group(0) @binding(2) var samplerClamp: sampler;
@group(0) @binding(3) var samplerRepeat: sampler;
@group(0) @binding(4) var<storage, read> memory: array<vec3f, 32768>;
@group(0) @binding(5) var<storage, read_write> memoryOut: array<vec3f, 32768>;

// Group 1 for sheet pass (dynamic-offset Sheet + perlinSlice texture)
@group(1) @binding(0) var<uniform> sh: Sheet;
@group(1) @binding(1) var perlinTex: texture_2d<f32>;

// Group 1 for blur pass (dynamic-offset BlurParams + src texture)
@group(1) @binding(0) var<uniform> blurParams: BlurParams;
@group(1) @binding(1) var blurSrc: texture_2d<f32>;

// Group 1 for lowFragment and compositeFragment
@group(1) @binding(0) var src: texture_2d<f32>;
@group(1) @binding(1) var src1: texture_2d<f32>;
@group(1) @binding(2) var src2: texture_2d<f32>;

const INV32: f32 = 0.03125f;

// ---- tight curved bounding strip for each sheet (10 vertices = 4 stacked quads) ----

@vertex fn sheetStrip(@builtin(vertex_index) vid: u32) -> FullScreenOut {
  let row = vid >> 1u;
  let isRight = (vid & 1u) != 0u;
  let y = mix(sh.bounds.z, sh.bounds.w, f32(row) * 0.25f);
  let dy = y - sh.geo.y;
  let fl = max(dy - 1.1f, 0f);
  let flare = 1f + sh.extra.y * fl * fl;
  let uBound = select(sh.bounds.x, sh.bounds.y, isRight);
  let px = sh.geo.x + (sh.geo.z + uBound / sh.geo.w) * dy * flare;
  let u = px / uniforms.aspect;
  return FullScreenOut(vec4f(u * 2f - 1f, 1f - y * 2f, 0f, 1f), vec2f(u, y));
}

fn hashU(v: u32) -> u32 {
  let s = v * 747796405u + 2891336453u;
  let w = ((s >> ((s >> 28u) + 4u)) ^ s) * 277803737u;
  return (w >> 22u) ^ w;
}

fn unit(h: u32) -> f32 {
  return f32(h >> 8u) * (1.0f / 16777216.0f);
}

fn copyMaskP(p: vec2f, box: vec4f) -> f32 {
  const radius = 0.08f;
  let q = abs(p - box.xy) - box.zw + radius;
  let dist = length(max(q, vec2f())) + min(max(q.x, q.y), 0f) - radius;
  return 1f - smoothstep(-0.05f, 0.3f, dist);
}

fn oklabToLinear(c: vec3f) -> vec3f {
  let l = c.x + 0.3963377774f * c.y + 0.2158037573f * c.z;
  let m = c.x - 0.1055613458f * c.y - 0.0638541728f * c.z;
  let s = c.x - 0.0894841775f * c.y - 1.291485548f * c.z;
  let lms = vec3f(l, m, s);
  let cube = lms * lms * lms;
  return vec3f(
    4.0767416621f * cube.x - 3.3077115913f * cube.y + 0.2309699292f * cube.z,
    -1.2684380046f * cube.x + 2.6097574011f * cube.y - 0.3413193965f * cube.z,
    -0.0041960863f * cube.x - 0.7034186147f * cube.y + 1.707614701f * cube.z,
  );
}

fn ramp(heat: f32) -> vec3f {
  var lab = mix(frame.c0Lab, frame.c1Lab, smoothstep(0f, 0.5f, heat));
  lab = mix(lab, frame.c2Lab, smoothstep(0.5f, 1f, heat));
  let rgb = max(oklabToLinear(lab), vec3f());
  return rgb / max(max(rgb.x, max(rgb.y, rgb.z)), 1e-4f);
}

// ---- random (seeded per call site) ----

fn hash(value: u32) -> u32 {
  var x = value ^ (value >> 17u);
  x *= 3982152891u;
  x ^= x >> 11u;
  x *= 2890668881u;
  x ^= x >> 15u;
  x *= 830770091u;
  x ^= x >> 14u;
  return x;
}

fn rotl(x: u32, k: u32) -> u32 {
  return (x << k) | (x >> (32u - k));
}

var<private> gpuSeed: vec2u;

fn seed3(value: vec3f) {
  let u = bitcast<vec3u>(value);
  let sx = hash(u.x ^ 1253408251u);
  let sy = hash(u.y ^ 2900286023u);
  let sz = hash(u.z ^ 3164612939u);
  gpuSeed = vec2u(hash(sx ^ rotl(sz, 16u)), hash(rotl(sy, 16u) ^ sz));
}

fn next() -> u32 {
  let s0 = gpuSeed.x;
  var s1 = gpuSeed.y;
  s1 ^= s0;
  gpuSeed.x = (rotl(s0, 26u) ^ s1) ^ (s1 << 9u);
  gpuSeed.y = rotl(s1, 13u);
  return rotl(gpuSeed.x * 2654435771u, 5u) * 5u;
}

fn randSample() -> f32 {
  return bitcast<f32>(1065353216u | (next() & 8388607u)) - 1f;
}

// ---- gradient fill: dispatched once, 4x4x8 workgroups cover the 32^3 cube ----

@compute @workgroup_size(8, 8, 4) fn fill(@builtin(global_invocation_id) id: vec3u) {
  seed3(1e-3f * vec3f(vec3i(i32(id.x), i32(id.y), i32(id.z))));
  let z = 2f * randSample() - 1f;
  let r = sqrt(1f - z * z);
  let theta = 6.283185307179586f * randSample();
  memoryOut[id.x + id.y * 32u + id.z * 1024u] = vec3f(cos(theta) * r, sin(theta) * r, z);
}

// ---- perlin noise ----

fn quintic1(t: f32) -> f32 {
  return t * t * t * (t * (t * 6f - 15f) + 10f);
}

fn perlinSliceZ(
  ix0: i32, ix1: i32, iy0: i32, iy1: i32,
  fx: f32, fy: f32, fx1: f32, fy1: f32,
  sx: f32, sy: f32, z: f32,
) -> f32 {
  let mz = floor(z);
  let fz = z - mz;
  let fz1 = fz - 1f;
  let sz = quintic1(fz);
  let iz0 = (i32(mz) & 31i) * 1024i;
  let iz1 = ((i32(mz) + 1i) & 31i) * 1024i;

  let b00 = ix0 + iy0;
  let b01 = ix0 + iy1;
  let b10 = ix1 + iy0;
  let b11 = ix1 + iy1;

  let xy = mix(dot(vec3f(fx, fy, fz), memory[b00 + iz0]), dot(vec3f(fx, fy, fz1), memory[b00 + iz1]), sz);
  let xY = mix(dot(vec3f(fx, fy1, fz), memory[b01 + iz0]), dot(vec3f(fx, fy1, fz1), memory[b01 + iz1]), sz);
  let Xy = mix(dot(vec3f(fx1, fy, fz), memory[b10 + iz0]), dot(vec3f(fx1, fy, fz1), memory[b10 + iz1]), sz);
  let XY = mix(dot(vec3f(fx1, fy1, fz), memory[b11 + iz0]), dot(vec3f(fx1, fy1, fz1), memory[b11 + iz1]), sz);
  return mix(mix(xy, xY, sy), mix(Xy, XY, sy), sx);
}

fn perlin(pos: vec3f) -> f32 {
  let m = floor(pos.xy);
  let f = pos.xy - m;
  let ix0 = i32(m.x) & 31i;
  let ix1 = (ix0 + 1i) & 31i;
  let iy0 = (i32(m.y) & 31i) * 32i;
  let iy1 = ((i32(m.y) + 1i) & 31i) * 32i;
  return perlinSliceZ(ix0, ix1, iy0, iy1, f.x, f.y, f.x - 1f, f.y - 1f, quintic1(f.x), quintic1(f.y), pos.z);
}

// ---- per-frame 2D Perlin slice bake (256x256 rgba16float covering the 32x32 period) ----

@fragment fn perlinSlice(@location(0) uv: vec2f) -> @location(0) vec4f {
  let xy = uv * 32f;
  let m = floor(xy);
  let f = xy - m;
  let ix0 = i32(m.x) & 31i;
  let ix1 = (ix0 + 1i) & 31i;
  let iy0 = (i32(m.y) & 31i) * 32i;
  let iy1 = ((i32(m.y) + 1i) & 31i) * 32i;
  let sx = quintic1(f.x);
  let sy = quintic1(f.y);
  let fx1 = f.x - 1f;
  let fy1 = f.y - 1f;
  let zs = uniforms.zSlices;
  return vec4f(
    perlinSliceZ(ix0, ix1, iy0, iy1, f.x, f.y, fx1, fy1, sx, sy, zs.x),
    perlinSliceZ(ix0, ix1, iy0, iy1, f.x, f.y, fx1, fy1, sx, sy, zs.y),
    perlinSliceZ(ix0, ix1, iy0, iy1, f.x, f.y, fx1, fy1, sx, sy, zs.z),
    perlinSliceZ(ix0, ix1, iy0, iy1, f.x, f.y, fx1, fy1, sx, sy, zs.w),
  );
}

// ---- static Milky Way (quarter-res, baked only when canvas size or copy box changes) ----

@fragment fn milkyFragment(@location(0) uv: vec2f) -> @location(0) vec4f {
  let s = vec2f(uniforms.aspect, 1f);
  let a = uniforms.milky.xy * s;
  let ab = uniforms.milky.zw * s - a;
  let q = uv * s;
  let tt = saturate(dot(q - a, ab) / dot(ab, ab));
  let d = q - (a + ab * tt);
  let dist2 = dot(d, d);
  if (dist2 >= 0.14f) {
    return vec4f(0f, 0f, 0f, 1f);
  }
  let m1 = perlin(vec3f(q * 3.1f, 1.7f));
  let m2 = perlin(vec3f(q * 9.3f + 4.1f, 2.9f));
  let band = exp(-dist2 * (1f / 0.012f)) * saturate(0.55f + 0.8f * m1 + 0.4f * m2);
  let keep = 1f - copyMaskP(q, uniforms.copyBox) * frame.copyFade * 0.6f;
  return vec4f(frame.milkyCol * (band * keep), 1f);
}

// ---- curtains (single unified sheet shader, r16float additive) ----

fn rayOctave(
  x: f32,
  foot: f32,
  width: f32,
  invMean: f32,
  seed: u32,
  h: f32,
  hp: f32,
  t: f32,
  jag: f32,
  vblur2: f32,
  keepAlong: f32,
  low: f32,
  nearBase: f32,
  endLo: f32,
  endHi: f32,
) -> f32 {
  let base = floor(x);
  let wobScale = 0.27f * min(0.12f + hp, 1f);
  let foot2 = foot * foot;
  var sum = 0f;

  for (var j = -1i; j <= 1i; j++) {
    let i = base + f32(j);
    let h1 = hashU(u32(i + 65536f) ^ seed);
    let h2 = hashU(h1);
    let h3 = hashU(h2);
    let h4 = hashU(h3);
    if (unit(h4) < 0.2f) {
      continue;
    }

    let r2 = unit(h2);
    let hEnd = h - (r2 - 0.35f) * jag;
    if (hEnd <= endLo) {
      continue;
    }

    let r1 = unit(h1);
    let r3 = unit(h3);
    let fw = 3f + 7f * r1;
    let wobArg = fw * fw * vblur2;
    var wob = 0f;
    if (wobArg > -12f) {
      wob = wobScale * sin(h * fw + t * (0.08f + 0.2f * r3) + r2 * 31f) * exp(wobArg);
    }
    let c = (i + 0.5f) + (r1 - 0.5f) * 0.7f + wob;
    let dx = x - c;

    let wRel = 0.18f + 1.9f * r2 * r2 * r2;
    let w = width * wRel;
    let we2 = w * w + foot2;
    let d2 = (dx * dx) / we2;
    if (d2 > 110f) {
      continue;
    }

    var core = 0f;
    if (d2 < 24f) {
      core = exp(d2 * -0.5f);
    }
    let halo = exp(d2 * -0.1030927835f);

    let fa = 2f + 7f * r3;
    let faArg = fa * fa * vblur2;
    var wa = 0f;
    if (faArg > -12f) {
      wa = sin(h * fa + t * (0.12f + 0.4f * r2) + r1 * 40f) * exp(faArg);
    }
    let fb = 9f + 14f * r1;
    let fbArg = fb * fb * vblur2;
    var wb = 0f;
    if (fbArg > -12f) {
      wb = sin(h * fb - t * (0.2f + 0.3f * r3) + r2 * 23f) * exp(fbArg);
    }
    let along = saturate(0.5f + keepAlong * (0.65f * wa + 0.35f * wb));

    var seg = 1f;
    if (nearBase > 1e-3f) {
      let fd = 22f + 30f * r2;
      let fdArg = fd * fd * vblur2;
      if (fdArg > -10f) {
        let dash = smoothstep(-0.4f, 0.9f, sin(h * fd + r1 * 17f + t * (0.3f + 0.4f * r3)));
        seg = mix(1f, dash * 1.5f, nearBase * exp(fdArg));
      }
    }

    let end = smoothstep(endLo, endHi, hEnd);
    let amp = (0.3f + 1.5f * r3 * r3) * along * seg * end * (w * inverseSqrt(we2)) / (0.6f + 0.4f * wRel);
    sum += amp * (core + 0.1f * halo);
  }

  let val = sum * (low * invMean);
  if (foot <= 0.22f) {
    return val;
  }
  return mix(val, 1f, smoothstep(0.22f, 0.55f, foot));
}

@fragment fn sheetFragment(@location(0) uv: vec2f) -> @location(0) vec4f {
  let p = uv * vec2f(uniforms.aspect, 1f);
  let pix = uniforms.pix;
  let dy = p.y - sh.geo.y;
  if (dy < 0.05f || sh.shape.y < 1e-4f) {
    return vec4f(0f);
  }

  let fl = max(dy - 1.1f, 0f);
  let flare = 1f + sh.extra.y * fl * fl;
  let invDyFlare = 1f / (dy * flare);
  let s = (p.x - sh.geo.x) * invDyFlare;
  let invSpan = sh.geo.w;
  let uApprox = (s - sh.geo.z) * invSpan;
  if (uApprox <= sh.pre3.x || uApprox >= sh.pre3.y) {
    return vec4f(0f);
  }

  let sway = sh.motion.z * (
    sin(s * 7f + dy * 1.6f + sh.pre0.z) +
    0.6f * sin(s * 19f - dy * 2.9f + sh.pre0.w)
  );
  let u0 = uApprox + sway * invSpan;
  let ff = sh.motion.y;
  let ph = u0 * ff + sh.pre0.x;
  let ph2 = u0 * (ff * 2.3f) + sh.pre0.y;
  let fa = sh.motion.x;
  let uf = u0 + sh.motion.w * sin(ph) + sh.pre3.z * sin(ph2);
  let dens = max(1f + fa * cos(ph) + fa * 0.25f * cos(ph2), 0.05f);

  let stretch = sqrt(1f + s * s) * invDyFlare * invSpan * dens;
  let oneMinusY = 1f - p.y;
  let coc = sh.shape.z + sh.extra.z * oneMinusY * oneMinusY;
  let pixU = pix * stretch;
  let cocU = coc * stretch;

  let sf = sh.look.w + cocU;
  let sr = sh.extra.w + cocU + pixU;
  let body = smoothstep(0f, sf, uf) * smoothstep(1f, 1f - sr, uf);
  var hair = 0f;
  if (coc < 0.012f) {
    hair = smoothstep(-0.3f, 0.02f, uf) * smoothstep(1f + sr, 1f - sr, uf) * (1f - smoothstep(3e-3f, 0.012f, coc));
  }
  let cov = max(body, hair * 0.3f);
  if (cov <= 0f) {
    return vec4f(0f);
  }

  let ufc = uf - 0.5f;
  let ye = sh.edge.x + sh.edge.y * ufc + sh.edge.z * ufc * ufc +
    sh.pre1.x * (sin(uf * 7.3f + sh.pre1.y) + 0.4f * sin(uf * 17.1f + sh.pre1.z));
  let h = ye - p.y;
  let soft = sh.edge.w + coc + pix;
  var vert = 1f;
  if (h < soft * 0.5f) {
    let below = min(h, 0f) / (sh.extra.x + soft);
    vert = max(smoothstep(-soft, soft * 0.5f, h), 0.74f * exp(below * (1f - 0.5f * below)));
  }
  let hp = max(h, 0f);
  let invL = sh.shape.x;
  if (hp > 0f) {
    vert *= exp(-hp * invL) * (0.8f + 0.2f * exp(-hp / ((0.12f / invL) + soft)));
  }
  let baseEnv = sh.shape.y * pow(dens, 1.4f) * vert;
  if (baseEnv * cov < sh.pre1.w) {
    return vec4f(0f);
  }

  let t = uniforms.time;
  let seed = sh.shape.w;
  let footBase = sqrt(pixU * pixU * 0.2f + cocU * cocU);
  let n0 = sh.look.x;
  let foot0 = n0 * footBase;

  var rays = 1f;
  var coarse = 1f;
  if (foot0 < 0.55f) {
    let iseed = sh.iseed;
    var low = 1.4f;
    var nearBase = 0.75f;
    if (hp > 0f) {
      low = 0.5f + 0.9f * exp(hp * -4f);
      nearBase = select(0f, exp(hp * -12.5f) * 0.75f, hp < 0.55f);
    }
    let keepAlong = 1f - 0.65f * smoothstep(4e-3f, 0.02f, coc);
    let vblur2 = -2f * coc * coc;
    let jagBase = 0.06f * (1f - smoothstep(3e-3f, 0.015f, coc));
    let endLo = -0.01f - coc;
    let endHi = 0.025f + coc;

    // k = 0
    let xn0 = uf * n0;
    let xw0 = xn0 + 0.9f * sin(xn0 * 0.31f + seed * 5f) + 0.55f * sin(xn0 * 0.83f + seed * 2.3f);
    coarse = rayOctave(
      xw0, foot0, 0.085f, 1f / (0.085f * 0.54494391f), iseed,
      h, hp, t, jagBase, vblur2, keepAlong, low, nearBase, endLo, endHi,
    );

    // k = 1
    let n1 = n0 * 2.55f;
    let foot1 = n1 * footBase;
    var r1 = 1f;
    var r2 = 1f;
    if (foot1 < 0.55f) {
      let xn1 = uf * n1;
      let xw1 = xn1 + 0.9f * sin(xn1 * 0.31f + seed * 5f + 1f) + 0.55f * sin(xn1 * 0.83f + seed * 2.3f - 1f);
      r1 = rayOctave(
        xw1, foot1, 0.075f, 1f / (0.075f * 0.54494391f), iseed + 7919u,
        h, hp, t, jagBase * 0.6f, vblur2, keepAlong, low, nearBase, endLo, endHi,
      );

      // k = 2
      let n2 = n0 * 6.5025f;
      let foot2 = n2 * footBase;
      if (foot2 < 0.55f) {
        let xn2 = uf * n2;
        let xw2 = xn2 + 0.9f * sin(xn2 * 0.31f + seed * 5f + 2f) + 0.55f * sin(xn2 * 0.83f + seed * 2.3f - 2f);
        r2 = rayOctave(
          xw2, foot2, 0.065f, 1f / (0.065f * 0.54494391f), iseed + 15838u,
          h, hp, t, jagBase * 0.2f, vblur2, keepAlong, low, nearBase, endLo, endHi,
        );
      }
    }
    rays = (coarse + 0.2f * r1 + 0.04f * r2) * (1f / 1.24f);
  }

  let contrast = sh.look.y;
  let R = max(mix(1f, rays, contrast), 0f);
  let hairR = max(mix(1f, coarse, min(contrast, 1f)), 0f);

  let sharp = exp(-cocU * 10f);
  let n1v = textureSampleLevel(perlinTex, samplerRepeat, vec2f(uf * 2.6f + sh.pre2.y, h * 1.1f + seed) * INV32, 0f).x;
  var pn = n1v * 0.9f;
  if (sharp > 0.005f) {
    let n2v = textureSampleLevel(perlinTex, samplerRepeat, vec2f(uf * 7.5f + sh.pre2.z, h * 2.6f) * INV32, 0f).y;
    pn += n2v * 0.45f * sharp;
  }
  var hotMul = 1f;
  if (h > 0.02f && coc < 0.012f && pn > 0.1f) {
    let mid = smoothstep(0.02f, 0.14f, h) * exp(hp * -(1f / 0.7f));
    let hot = smoothstep(0.1f, 0.55f, pn) * mid;
    hotMul = 1f + sh.pre2.x * hot * (1f - smoothstep(4e-3f, 0.012f, coc));
  }
  let patchVal = exp(sh.look.z * 0.75f * pn) * hotMul;

  var streak = 1f;
  if (sharp > 0.002f) {
    let n4v = textureSampleLevel(perlinTex, samplerRepeat, vec2f(uf * (n0 * 0.35f) + sh.pre2.w, h * 2.4f - t * 0.03f) * INV32, 0f).z;
    streak = exp(1.3f * n4v * sharp);
  }
  var wisp = 1f;
  if (sharp > 0.05f) {
    let n3v = textureSampleLevel(perlinTex, samplerRepeat, vec2f(uf * 21f + seed, h * 1.7f - t * 0.04f) * INV32, 0f).w;
    wisp = max(1f + n3v * 1.3f * sharp, 0.1f);
  }

  let shape = body * (0.07f * wisp * sqrt(patchVal) + 0.93f * R * streak * patchVal) +
    max(hair - body, 0f) * hairR * streak * patchVal * 0.3f;
  return vec4f(baseEnv * shape, 0f, 0f, 0f);
}

// ---- bloom source + Milky Way (quarter-size target) ----

fn tapBright(uvc: vec2f, copyDim: f32) -> vec3f {
  let raw = textureSample(src, samplerClamp, uvc).x + textureSample(src1, samplerClamp, uvc).x;
  let tot = raw * copyDim;
  if (tot <= 0f) {
    return vec3f();
  }
  let heat = saturate((log2(max(tot, 1e-6f)) + 6.6f) * (1f / 6.6f));
  return ramp(heat) * (max(tot - 0.5f, 0f) + 0.04f * tot);
}

@fragment fn lowFragment(@location(0) uv: vec2f) -> @location(0) vec4f {
  let texel = 1f / vec2f(textureDimensions(src));
  let p = uv * vec2f(uniforms.aspect, 1f);
  let copyDim = 1f - smoothstep(0.3f, 0.95f, copyMaskP(p, uniforms.copyBox)) * frame.copyFade;
  let b0 = tapBright(uv + texel * vec2f(-1f), copyDim);
  let b1 = tapBright(uv + texel * vec2f(1f, -1f), copyDim);
  let b2 = tapBright(uv + texel * vec2f(-1f, 1f), copyDim);
  let b3 = tapBright(uv + texel * vec2f(1f), copyDim);
  let bright = (b0 + b1 + b2 + b3) * 0.25f;
  let milky = textureSample(src2, samplerClamp, uv).xyz;
  return vec4f(bright + milky, 1f);
}

// ---- separable 9-tap Gaussian; blurParams sets direction & spacing via dynamic offset ----

@fragment fn blur(@location(0) uv: vec2f) -> @location(0) vec4f {
  let step1 = blurParams.dir / vec2f(textureDimensions(blurSrc));
  let a = textureSample(blurSrc, samplerClamp, uv) * 0.227027f;
  let b = textureSample(blurSrc, samplerClamp, uv + step1 * 1.384615f) * 0.316216f;
  let c = textureSample(blurSrc, samplerClamp, uv - step1 * 1.384615f) * 0.316216f;
  let e = textureSample(blurSrc, samplerClamp, uv + step1 * 3.230769f) * 0.07027f;
  let g = textureSample(blurSrc, samplerClamp, uv - step1 * 3.230769f) * 0.07027f;
  return a + b + c + e + g;
}

// ---- composite (canvas) ----

fn starField(px: vec2f, pr: f32) -> vec3f {
  let cell = 11f * pr;
  let q = px / cell;
  let id = floor(q);
  let h1 = hashU(u32(id.x + 4096f) * 73856093u + u32(id.y + 4096f) * 19349663u);
  if (unit(h1) >= 0.14f) {
    return vec3f();
  }
  let h2 = hashU(h1);
  let h3 = hashU(h2);
  let h4 = hashU(h3);
  let pos = id + 0.2f + vec2f(unit(h2), unit(h3)) * 0.6f;
  let dd = (q - pos) * cell;
  let dd2 = dot(dd, dd);
  let u4 = unit(h4);
  let u4_2 = u4 * u4;
  let mag = u4_2 * u4_2 * u4_2 * u4;
  let r = (0.5f + 0.45f * mag) * pr;
  let arg = dd2 * (0.5f / (r * r));
  if (arg > 14f) {
    return vec3f();
  }
  let v = exp(-arg) * (5e-3f + 0.35f * mag);
  let tint = unit(hashU(h4));
  var c = vec3f(1f, 0.9700000286102295f, 0.9200000166893005f);
  if (tint < 0.1f) {
    c = vec3f(1f, 0.7200000286102295f, 0.5f);
  } else if (tint > 0.95f) {
    c = vec3f(0.699999988079071f, 0.8199999928474426f, 1f);
  }
  return c * v;
}

fn shoulder(c: vec3f) -> vec3f {
  let over = max(c - 0.6f, vec3f());
  let compressed = 0.6f + (1f - exp(over * -2.5f)) * 0.4f;
  return select(compressed, c, c <= vec3f(0.6f));
}

fn tonemap(c: vec3f) -> vec3f {
  let m = max(c.x, max(c.y, c.z));
  if (m <= 0.6f) {
    return c;
  }
  let mm = 0.6f + (1f - exp((m - 0.6f) * -2.5f)) * 0.4f;
  return mix(c * (mm / m), shoulder(c), 0.2f);
}

fn toSrgb(c: vec3f) -> vec3f {
  let x = max(c, vec3f());
  if (max(x.x, max(x.y, x.z)) <= 0.0031308000907301903f) {
    return x * 12.92f;
  }
  let lo = x * 12.92f;
  let hi = pow(x, vec3f(0.4166666567325592f)) * 1.055f - 0.055f;
  return select(hi, lo, x <= vec3f(0.0031308000907301903f));
}

fn ditherNoise(pixel: vec2f) -> f32 {
  return fract(52.9829189f * fract(dot(pixel, vec2f(0.0671105608344078f, 0.005837149918079376f))));
}

@fragment fn compositeFragment(@location(0) uv: vec2f, @builtin(position) pos: vec4f) -> @location(0) vec4f {
  let rawLight = textureSample(src, samplerClamp, uv).x + textureSample(src2, samplerClamp, uv).x;
  let low1 = textureSample(src1, samplerClamp, uv).xyz;
  let bg = frame.bgLin;

  var stars = starField(pos.xy, frame.pixelRatio);
  let hasStar = stars.x + stars.y + stars.z > 0f;
  var accRgb = vec3f();
  var curtainLum = 0f;
  var maskComputed = false;
  var mask = 0f;

  if (rawLight > 0f) {
    mask = copyMaskP(uv * vec2f(uniforms.aspect, 1f), uniforms.copyBox);
    maskComputed = true;
    curtainLum = rawLight * (1f - smoothstep(0.3f, 0.95f, mask) * frame.copyFade);
    let heat = saturate((log2(max(curtainLum, 1e-6f)) + 6.6f) * (1f / 6.6f));
    accRgb = ramp(heat) * curtainLum;
  }

  if (hasStar) {
    if (!maskComputed) {
      mask = copyMaskP(uv * vec2f(uniforms.aspect, 1f), uniforms.copyBox);
    }
    stars *= (0.1f + 0.9f * exp(-curtainLum * 40f)) * (1f - mask * frame.copyFade * 0.5f);
  }

  let gh = hashU(u32(pos.x) * 374761393u + u32(pos.y) * 668265263u + frame.grainSeed);
  let grain = (f32((gh >> 8u) & 4095u) + f32(gh >> 20u)) * (1f / 4096f) - 1f;
  let rawEmit = accRgb + low1 + stars;
  var dark = bg + grain * 0.0016f;
  if (rawEmit.x + rawEmit.y + rawEmit.z > 1e-6f) {
    let vq = (uv - 0.5f) * vec2f(2f, 1.7999999523162842f);
    let vig = 1f - 0.25f * smoothstep(0.35f, 1.5f, length(vq));
    let emitted = rawEmit * vig;
    let glowLum = dot(emitted, vec3f(0.2125999927520752f, 0.7152000069618225f, 0.0722000002861023f));
    dark += emitted * (1f + grain * (0.08f + 0.14f * sqrt(min(glowLum, 1f))));
  }
  dark = tonemap(max(dark, vec3f()));
  var out = toSrgb(dark);
  out += (ditherNoise(pos.xy) - 0.5f) * (1f / 255f);
  return vec4f(out, 1f);
}
