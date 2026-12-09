"use strict";

/* =====================================================================
   gmax viewer.

   One page, served by `gmax viewer`, that plays a 360 video -- a stitched
   equirectangular file, or the camera's raw .360, whose two lenses it
   decodes and stitches itself -- with the ride's telemetry over it. The server holds one video at a time and
   can be told to load another (the picker), so everything that depends on
   the video is (re)built in loadSession() rather than at boot.

   No markup is ever built from strings here: file names come off the user's
   disk, and a file can be named "<img src=x onerror=...>.360". Everything is
   created as DOM nodes and filled with textContent.
   ===================================================================== */

const el = id => document.getElementById(id);
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

/** Build an element: h('div', {class:'x', onclick:f}, child, 'text', ...). */
function h(tag, attrs, ...kids){
  const n = document.createElement(tag);
  for(const [k, v] of Object.entries(attrs || {})){
    if(v === null || v === undefined || v === false) continue;
    if(k.startsWith('on')) n.addEventListener(k.slice(2), v);
    else if(k === 'class') n.className = v;
    else if(k === 'style') n.style.cssText = v;
    else n.setAttribute(k, v === true ? '' : v);
  }
  for(const c of kids.flat()){
    if(c === null || c === undefined || c === false) continue;
    n.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
  return n;
}

/* Per-viewer conveniences, kept in this browser. Storage can be missing or
   throw (private windows, blocked site data), and the page works without it. */
const store = {
  get(k, dflt){
    try{ const v = localStorage.getItem(k); return v === null ? dflt : JSON.parse(v); }
    catch(e){ return dflt; }
  },
  set(k, v){ try{ localStorage.setItem(k, JSON.stringify(v)); }catch(e){} },
};

const PKEY = 'gmax-viewer/prefs';
const P = Object.assign({
  units:'kmh', mode:'horizon', hud:true, side:true, tab:'moments',
  ch1:'lean', ch2:'speed', mapColour:'lean', filter:'all', win:24,
}, store.get(PKEY, {}));
const savePrefs = () => store.set(PKEY, P);

/* =====================================================================
   360 renderer.  A fullscreen quad; the fragment shader turns each pixel
   into a view ray, rotates it by the camera orientation and samples the
   equirectangular frame.  No mesh, so no polar pinching and no seam.
   ===================================================================== */
const VERT = `
attribute vec2 p;
void main(){ gl_Position = vec4(p, 0.0, 1.0); }`;

/* The view ray, shared by both programs: each fragment's direction in the
   world, as equirectangular uv with v = 0 at the zenith. */
const VIEW_UV = `
precision highp float;
uniform vec2  res;
uniform mat3  cam;      // yaw/pitch rotation, camera -> world
uniform float tanHalf;  // tan(vertical fov / 2)
const float PI = 3.14159265358979;
vec2 viewUV(){
  vec2 ndc = (gl_FragCoord.xy / res) * 2.0 - 1.0;
  float aspect = res.x / res.y;
  // yaw=pitch=0 looks down -Z, which maps to the centre of the equirect.
  vec3 d = normalize(vec3(ndc.x * tanHalf * aspect, ndc.y * tanHalf, -1.0));
  vec3 w = cam * d;
  float lon = atan(w.x, -w.z);
  float lat = asin(clamp(w.y, -1.0, 1.0));
  return vec2(lon / (2.0 * PI) + 0.5, 0.5 - lat / PI);
}`;

/* A stitched video: sample the equirectangular frame. */
const FRAG = VIEW_UV + `
uniform sampler2D tex;
void main(){ gl_FragColor = texture2D(tex, viewUV()); }`;

/* A raw .360: stitch its two lens strips here, per pixel, exactly as
   `gmax convert` does it in ffmpeg.

   eacCoord() is src/render/gpu.rs's port of v360 -- equirect to direction,
   the levelling rotation, direction to cube face, and the equi-angular
   placement in ffmpeg's 3x2 atlas, two-pixel pad included -- so the levelling
   and the geometry are the ones `convert --level` renders.

   atlasSample() then undoes filter_graph()'s crops instead of building the
   atlas: strip 0 holds left, front, right and strip 1 down, back, up; each
   outer face is stored split, with a band of duplicated angle at the fisheye
   seam that is cross-faded with the same weights as the blend filter. */
const FRAG_LENS = VIEW_UV + `
uniform sampler2D lens0, lens1;
uniform vec4  Q;      // levelling rotation, v360's quaternion
uniform vec4  geo;    // face, overlap, segment, panel, in strip pixels
uniform float stripW; // strip width
vec4 qmul(vec4 a, vec4 b){
  return vec4(a.x*b.x - a.y*b.y - a.z*b.z - a.w*b.w,
              a.y*b.x + a.x*b.y + a.z*b.w - a.w*b.z,
              a.z*b.x + a.x*b.z + a.w*b.y - a.y*b.w,
              a.w*b.x + a.x*b.w + a.y*b.z - a.z*b.y);
}
vec2 eacCoord(vec2 pos){
  vec2 atlas = vec2(3.0, 2.0) * geo.x;
  vec2 pad = 2.0 / atlas;
  float phi = (2.0 * pos.x - 1.0) * PI;
  float theta = (2.0 * pos.y - 1.0) * PI * 0.5;
  vec3 v = normalize(vec3(cos(theta) * sin(phi), sin(theta), cos(theta) * cos(phi)));
  vec4 qc = vec4(Q.x, -Q.yzw);
  v = normalize(qmul(qmul(Q, vec4(0.0, v)), qc).yzw);
  // Directions: 0 right, 1 left, 2 up, 3 down, 4 front, 5 back.
  float ph = atan(v.x, v.z), th = asin(clamp(v.y, -1.0, 1.0)), pn, dir;
  if (ph >= -PI / 4.0 && ph < PI / 4.0) { dir = 4.0; pn = ph; }
  else if (ph >= -(PI / 2.0 + PI / 4.0) && ph < -PI / 4.0) { dir = 1.0; pn = ph + PI / 2.0; }
  else if (ph >= PI / 4.0 && ph < PI / 2.0 + PI / 4.0) { dir = 0.0; pn = ph - PI / 2.0; }
  else { dir = 5.0; pn = ph + (ph > 0.0 ? -PI : PI); }
  float limit = atan(cos(pn));
  if (th > limit) dir = 3.0; else if (th < -limit) dir = 2.0;
  // Face coordinates, then the atlas order: left, front, right; down, back, up.
  float uf, vf, face, t;
  if (dir == 0.0)      { uf = -v.z / v.x; vf =  v.y / v.x; face = 2.0; }
  else if (dir == 1.0) { uf = -v.z / v.x; vf = -v.y / v.x; face = 0.0; }
  else if (dir == 2.0) { uf = -v.x / v.y; vf = -v.z / v.y; face = 5.0; }
  else if (dir == 3.0) { uf =  v.x / v.y; vf = -v.z / v.y; face = 3.0; }
  else if (dir == 4.0) { uf =  v.x / v.z; vf =  v.y / v.z; face = 1.0; }
  else                 { uf =  v.x / v.z; vf = -v.y / v.z; face = 4.0; }
  // The back face is turned 90 degrees, down and up 270.
  if (face == 4.0) { t = uf; uf = -vf; vf = t; }
  else if (face == 3.0 || face == 5.0) { t = -uf; uf = vf; vf = t; }
  uf = 2.0 / PI * atan(uf) + 0.5;
  vf = 2.0 / PI * atan(vf) + 0.5;
  float col = mod(face, 3.0), row = floor(face / 3.0);
  uf = (uf + col) * (1.0 - 2.0 * pad.x) / 3.0 + pad.x;
  vf = vf * (0.5 - 2.0 * pad.y) + pad.y + 0.5 * row;
  return vec2(uf, vf) * atlas;          // atlas pixels
}
vec4 strip(float row, float x, float y){
  vec2 uv = vec2(x / stripW, y / geo.x);
  return row < 0.5 ? texture2D(lens0, uv) : texture2D(lens1, uv);
}
vec4 atlasSample(vec2 a){
  float face = geo.x, ovl = geo.y, seg = geo.z, panel = geo.w;
  float row = a.y < face ? 0.0 : 1.0;
  float col = clamp(floor(a.x / face), 0.0, 2.0);
  float u = a.x - col * face, v = a.y - row * face;
  if (col == 1.0) return strip(row, 2.0 * panel + u, v);       // middle face, whole
  float base = col == 0.0 ? 0.0 : 2.0 * panel + face;          // a split face
  if (u < seg) return strip(row, base + u, v);
  if (u >= seg + ovl) return strip(row, base + u + ovl, v);
  return mix(strip(row, base + u, v), strip(row, base + u + ovl, v), (u - seg) / ovl);
}
void main(){ gl_FragColor = atlasSample(eacCoord(viewUV())); }`;

const cvs = el('gl');
const vid = el('vid');
const msg = el('msg');

let gl, progEq, progLens, tex, texReady = false;
const lensTex = [];

/* One program, with the uniforms every program has looked up. */
function program(frag, extra){
  const mk = (type, src) => {
    const s = gl.createShader(type);
    gl.shaderSource(s, src); gl.compileShader(s);
    if(!gl.getShaderParameter(s, gl.COMPILE_STATUS))
      throw new Error(gl.getShaderInfoLog(s));
    return s;
  };
  const prog = gl.createProgram();
  gl.attachShader(prog, mk(gl.VERTEX_SHADER, VERT));
  gl.attachShader(prog, mk(gl.FRAGMENT_SHADER, frag));
  // Both programs share the one quad buffer, so pin its attribute.
  gl.bindAttribLocation(prog, 0, 'p');
  gl.linkProgram(prog);
  if(!gl.getProgramParameter(prog, gl.LINK_STATUS))
    throw new Error(gl.getProgramInfoLog(prog));
  const u = {prog};
  for(const n of ['res', 'cam', 'tanHalf', ...extra]) u[n] = gl.getUniformLocation(prog, n);
  return u;
}

function texture(){
  const t = gl.createTexture();
  gl.bindTexture(gl.TEXTURE_2D, t);
  // A 2560x1280 frame is not power-of-two, and WebGL1 renders NPOT textures
  // black unless both axes clamp and filtering is mipmap-free.  uv never
  // leaves [0,1] here, so clamping costs only a hairline seam at the rear.
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  return t;
}

function initGL(){
  const opts = {antialias:false, depth:false, alpha:false,
                preserveDrawingBuffer:false};
  gl = cvs.getContext('webgl2', opts) || cvs.getContext('webgl', opts);
  if(!gl) return false;
  progEq = program(FRAG, ['tex']);
  progLens = program(FRAG_LENS, ['lens0', 'lens1', 'Q', 'geo', 'stripW']);
  gl.useProgram(progEq.prog);
  gl.uniform1i(progEq.tex, 0);
  gl.useProgram(progLens.prog);
  gl.uniform1i(progLens.lens0, 0);
  gl.uniform1i(progLens.lens1, 1);

  const buf = gl.createBuffer();
  gl.bindBuffer(gl.ARRAY_BUFFER, buf);
  gl.bufferData(gl.ARRAY_BUFFER,
                new Float32Array([-1,-1, 1,-1, -1,1, 1,1]), gl.STATIC_DRAW);
  gl.enableVertexAttribArray(0);
  gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);

  tex = texture();
  lensTex.push(texture(), texture());
  return true;
}

/* Pitch 0 looks straight ahead, which is correct for a levelled stitch --
   `gmax convert --level`. The Python viewer defaulted to 72 degrees because
   nothing levelled the output: its equirect centre sat that far into the
   tarmac. Point this at an unlevelled file and the pitch control is still
   there. */
const DEFAULT_VIEW = {yaw:0, pitch:0, roll:0, fov:95};
const view = {...DEFAULT_VIEW};

function camMatrix(roll){
  // column-major mat3 for WebGL: Ry(yaw) * Rx(pitch) * Rz(roll).
  // Roll is applied first, in camera space, so it spins the image about the
  // view axis -- which is what levelling a tilted horizon needs.
  const cy = Math.cos(view.yaw),   sy = Math.sin(view.yaw);
  const cp = Math.cos(view.pitch), sp = Math.sin(view.pitch);
  const cr = Math.cos(roll),       sr = Math.sin(roll);
  return new Float32Array([
    cy*cr + sy*sp*sr,   cp*sr,   -sy*cr + cy*sp*sr,   // col 0
   -cy*sr + sy*sp*cr,   cp*cr,    sy*sr + cy*sp*cr,   // col 1
    sy*cp,             -sp,       cy*cp               // col 2
  ]);
}

/* The roll actually rendered. In rider view the camera rolls with the bike:
   a positive roll turns the camera's right axis upwards, which is the head
   tilting left, so a right-hand lean (positive) rolls it negative. */
function renderRoll(){
  if(P.mode !== 'rider') return view.roll;
  const lean = leanAt(idxAt(vid.currentTime || 0));
  return lean === null ? view.roll : view.roll - lean * Math.PI / 180;
}

function fitCanvas(c){
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  const w = Math.max(1, Math.round(c.clientWidth  * dpr));
  const hgt = Math.max(1, Math.round(c.clientHeight * dpr));
  if(c.width !== w || c.height !== hgt){ c.width = w; c.height = hgt; return true; }
  return false;
}

/* Blank the last frame, so a video that fails to load does not leave the
   previous one's picture on screen under its name. */
function clearFrame(){
  if(!gl) return;
  for(const t of [tex, ...lensTex]){
    gl.bindTexture(gl.TEXTURE_2D, t);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGB, 1, 1, 0, gl.RGB, gl.UNSIGNED_BYTE,
                  new Uint8Array([0, 0, 0]));
  }
}

function draw(){
  if(!gl) return;
  fitCanvas(cvs);
  gl.viewport(0, 0, cvs.width, cvs.height);
  const p = LENS.on ? progLens : progEq;
  gl.useProgram(p.prog);
  if(LENS.on){
    // A decoder that has failed throws on its next decode; that must end
    // the raw playback with a message, not the render loop.
    try{ lensUpdate(); }catch(err){ lensFail(err.message); }
    lensTex.forEach((t, k) => {
      gl.activeTexture(gl.TEXTURE0 + k); gl.bindTexture(gl.TEXTURE_2D, t);
    });
    gl.activeTexture(gl.TEXTURE0);
  }else{
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, tex);
    if(texReady){
      try{
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGB, gl.RGB, gl.UNSIGNED_BYTE, vid);
      }catch(e){ /* frame not decodable yet */ }
    }
  }
  gl.uniform2f(p.res, cvs.width, cvs.height);
  gl.uniformMatrix3fv(p.cam, false, camMatrix(renderRoll()));
  gl.uniform1f(p.tanHalf, Math.tan(view.fov * Math.PI / 360));
  gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
}

/* =====================================================================
   Raw .360 playback.

   A <video> element plays only a file's first video track, and a .360 keeps
   half the sphere in each of two. So for a .360 both lens tracks are
   decoded here with WebCodecs, in lockstep, and stitched by FRAG_LENS.  The
   <video> element still plays the same file, muted or not: it is the clock
   and the sound, and every control -- play, seek, frame step, rate -- keeps
   driving it exactly as for a stitched video.  Each animation frame shows
   the pair of decoded frames for vid.currentTime.

   Sample bytes come through the ordinary /video route, one keyframe group
   (GOP) at a time: the camera interleaves the two lenses frame by frame, so
   one span of the file holds both lenses' GOP.  The sample table and the
   decoder setup come from /lenses.json.

   A chunk's timestamp is its sample index, not a time: decoded frames come
   back carrying it, and pairing the two lenses is then exact.
   ===================================================================== */
const LENS_AHEAD = 8;        // frames decoded past the one on screen
const LENS_HELD = 12;        // decoded frames held per lens, at most
const LENS_QUEUE = 4;        // chunks queued in a decoder, at most
const LENS_GOPS = 5;         // fetched GOP spans kept
const RANGE_MAX = 1 << 20;   // the server answers at most 1 MiB per range

let LENS = {on:false};

const hexBytes = s => Uint8Array.from(s.match(/../g) || [], b => parseInt(b, 16));

/* Last index i with a[i] <= x, or -1. */
function atOrBefore(a, x){
  let lo = 0, hi = a.length;
  while(lo < hi){ const m = (lo + hi) >> 1; if(a[m] <= x) lo = m + 1; else hi = m; }
  return lo - 1;
}

function lensConfig(m){
  return {codec: m.codec, description: hexBytes(m.description),
          codedWidth: m.width, codedHeight: m.height, optimizeForLatency: true};
}

/* Fetch lenses.json and decide whether this browser can stitch it.  Returns
   null when it can, and why not otherwise.  Nothing is installed once
   another video has been picked meanwhile (`token` is no longer current):
   that load owns LENS now. */
async function lensStart(token){
  let m;
  try{
    const r = await fetch('lenses.json');
    if(!r.ok) throw new Error('HTTP ' + r.status);
    m = await r.json();
  }catch(err){ return 'could not read lenses.json: ' + err.message; }
  if(typeof VideoDecoder === 'undefined')
    return 'this browser has no WebCodecs, which decoding the two lenses needs';
  try{
    const r = await VideoDecoder.isConfigSupported(lensConfig(m));
    if(!r.supported)
      return `this browser cannot decode ${m.codec} at ${m.width}x${m.height}`;
  }catch(err){ return err.message; }
  if(token !== loadToken) return 'another video was picked';

  const n = m.times.length;
  const pts = new Float64Array(n);
  for(let i = 0; i < n; i++) pts[i] = m.times[i] / m.timescale + m.start;
  LENS = {
    on: true, meta: m, n, pts, keys: Uint32Array.from(m.keys),
    session: INFO.session, gops: new Map(), dec: [null, null],
    held: [new Map(), new Map()], out: [-1, -1],
    cursor: 0, from: 0, want: 0, shown: -1, flushed: false, failed: null, errors: 0,
  };
  gl.useProgram(progLens.prog);
  const q = m.rotation ? m.rotation.quaternion : [1, 0, 0, 0];
  gl.uniform4f(progLens.Q, q[0], q[1], q[2], q[3]);
  const g = m.geometry;
  gl.uniform4f(progLens.geo, g.face, g.overlap, g.segment, g.panel);
  gl.uniform1f(progLens.stripW, m.width);
  lensRestart(0);
  return null;
}

function lensStop(){
  if(!LENS.on) return;
  for(const d of LENS.dec) if(d && d.state !== 'closed') d.close();
  for(const h of LENS.held) for(const f of h.values()) f.close();
  LENS = {on:false};
}

function lensFail(why){
  if(!LENS.on || LENS.failed) return;
  LENS.failed = why;
  msg.classList.remove('hide');
  msg.textContent = 'Could not decode this .360\'s lenses: ' + why + '\n\n' +
    'Stitch it instead:\n\n  gmax convert ' + shellWord(INFO.video || 'VIDEO.360') +
    ' --level\n\nand open the _equirect.mp4 it writes.';
}

/* Start decoding afresh at keyframe index k: new decoders, nothing held.
   The texture keeps showing the last frame until the new one is ready. */
function lensRestart(k){
  const L = LENS;
  for(const d of L.dec) if(d && d.state !== 'closed') d.close();
  for(const h of L.held){ for(const f of h.values()) f.close(); h.clear(); }
  L.dec = [0, 1].map(lens => {
    const d = new VideoDecoder({
      output: f => lensOutput(L, lens, f),
      error: e => { if(LENS === L) lensFail(e.message); },
    });
    d.configure(lensConfig(L.meta));
    return d;
  });
  L.out = [-1, -1];
  L.cursor = L.from = k;
  L.shown = -1;
  L.flushed = false;
}

function lensOutput(L, lens, f){
  const i = f.timestamp;
  L.out[lens] = Math.max(L.out[lens], i);
  // Frames before the one wanted are only the run-up from a keyframe; a
  // hardware decoder stalls if they are held, so they go at once.
  if(LENS !== L || i < L.want || L.held[lens].has(i)){ f.close(); return; }
  L.held[lens].set(i, f);
}

/* Index of the GOP holding sample i. */
const gopOf = i => atOrBefore(LENS.keys, i);

/* The span of the file holding GOP g of both lenses, fetched once. */
function gopSpan(g){
  const L = LENS;
  if(g < 0 || g >= L.keys.length) return null;
  let e = L.gops.get(g);
  if(e && e.err && performance.now() > e.retry){ L.gops.delete(g); e = null; }
  if(!e){
    const a = L.keys[g], b = g + 1 < L.keys.length ? L.keys[g + 1] : L.n;
    let lo = Infinity, hi = 0;
    for(const t of L.meta.tracks) for(let i = a; i < b; i++){
      lo = Math.min(lo, t.offsets[i]); hi = Math.max(hi, t.offsets[i] + t.sizes[i]);
    }
    e = {lo, buf: null, err: null};
    fetchSpan(L, lo, hi).then(buf => { e.buf = buf; },
      err => { e.err = err; e.retry = performance.now() + 1000;
               if(LENS === L && ++L.errors > 5) lensFail(err.message); });
    L.gops.set(g, e);
    if(L.gops.size > LENS_GOPS){
      // Forget the span furthest from where playback is, behind it before
      // ahead of it at equal distance, and never the one just asked for:
      // dropping that would have it fetched again on the next frame.
      const here = gopOf(L.want);
      const dist = k => Math.abs(k - here) + (k < here ? 0.5 : 0);
      let far = null;
      for(const k of L.gops.keys())
        if(k !== g && (far === null || dist(k) > dist(far))) far = k;
      L.gops.delete(far);
    }
  }
  return e;
}

async function fetchSpan(L, lo, hi){
  const buf = new Uint8Array(hi - lo);
  const url = 'video?s=' + encodeURIComponent(L.session);
  const parts = [];
  for(let a = lo; a < hi; a += RANGE_MAX){
    const b = Math.min(hi, a + RANGE_MAX);
    parts.push(fetch(url, {headers: {Range: `bytes=${a}-${b - 1}`}}).then(async r => {
      if(r.status !== 206) throw new Error('HTTP ' + r.status + ' for a range of the video');
      const got = new Uint8Array(await r.arrayBuffer());
      if(got.length !== b - a) throw new Error('short range read');
      buf.set(got, a - lo);
    }));
  }
  await Promise.all(parts);
  L.errors = 0;
  return buf;
}

/* Called every animation frame: show the pair for vid.currentTime, and keep
   both decoders fed a few frames ahead of it. */
function lensUpdate(){
  const L = LENS;
  if(!L.on || L.failed) return;
  const j = Math.max(0, atOrBefore(L.pts, (vid.currentTime || 0) + 1e-4));
  L.want = j;
  const key = L.keys[Math.max(0, gopOf(j))];
  const both = i => L.held[0].has(i) && L.held[1].has(i);
  const done = Math.min(L.out[0], L.out[1]);
  // Restart from j's keyframe when j is behind where decoding began, when it
  // has been decoded and let go (a step back), or when it lies past a
  // keyframe that has not been reached (a seek ahead, or playback outrunning
  // the decoder): decoding on from here would be slower or impossible.
  if(j < L.from || (j !== L.shown && j <= done && !both(j)) || key > L.cursor) lensRestart(key);

  // The newest frame at or before j that both lenses have.
  let d = -1;
  for(const i of L.held[0].keys()) if(i <= j && i > d && L.held[1].has(i)) d = i;
  if(d > L.shown){
    L.held.forEach((h, k) => {
      gl.activeTexture(gl.TEXTURE0 + k);
      gl.bindTexture(gl.TEXTURE_2D, lensTex[k]);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, h.get(d));
    });
    L.shown = d;
    if(!vid.error) msg.classList.add('hide');
  }
  for(const h of L.held) for(const [i, f] of h) if(i <= Math.max(d, j - 1)){ f.close(); h.delete(i); }

  // Feed both decoders the same sample, in order.
  while(L.cursor < L.n && L.cursor <= j + LENS_AHEAD &&
        L.held[0].size < LENS_HELD && L.held[1].size < LENS_HELD &&
        L.dec[0].decodeQueueSize < LENS_QUEUE && L.dec[1].decodeQueueSize < LENS_QUEUE){
    const i = L.cursor, span = gopSpan(gopOf(i));
    if(!span.buf) break;
    const type = i === L.keys[gopOf(i)] ? 'key' : 'delta';
    L.meta.tracks.forEach((t, k) => {
      const at = t.offsets[i] - span.lo;
      L.dec[k].decode(new EncodedVideoChunk({
        type, timestamp: i, data: span.buf.subarray(at, at + t.sizes[i])}));
    });
    L.cursor++;
  }
  // The last frames of a file only come out of a decoder when it is flushed.
  if(L.cursor >= L.n && !L.flushed){
    L.flushed = true;
    for(const d of L.dec) d.flush().catch(() => {});
  }
  // Have the next two GOPs on hand before playback reaches them.
  const g = gopOf(Math.max(j, L.cursor - 1));
  gopSpan(g + 1); gopSpan(g + 2);
}

/* drag to look, wheel or pinch to zoom */
const pointers = new Map();
let pinch = null;
cvs.addEventListener('pointerdown', e => {
  pointers.set(e.pointerId, {x:e.clientX, y:e.clientY});
  cvs.classList.add('drag'); cvs.setPointerCapture(e.pointerId);
  if(pointers.size === 2){
    const [a, b] = [...pointers.values()];
    pinch = {d: Math.hypot(a.x - b.x, a.y - b.y) || 1, fov: view.fov};
  }
});
cvs.addEventListener('pointermove', e => {
  const last = pointers.get(e.pointerId);
  if(!last) return;
  const cur = {x:e.clientX, y:e.clientY};
  pointers.set(e.pointerId, cur);
  if(pointers.size >= 2 && pinch){
    const [a, b] = [...pointers.values()];
    setFov(pinch.fov * pinch.d / (Math.hypot(a.x - b.x, a.y - b.y) || 1), false);
    return;
  }
  // Both axes drag "grab the world": the scene follows the pointer.
  const k = (view.fov * Math.PI / 180) / cvs.clientHeight;
  view.yaw   += (cur.x - last.x) * k;
  view.pitch += (cur.y - last.y) * k;
  const lim = Math.PI/2 - 0.001;
  view.pitch = clamp(view.pitch, -lim, lim);
});
const endDrag = e => {
  pointers.delete(e.pointerId);
  if(pointers.size < 2) pinch = null;
  if(pointers.size === 0){ cvs.classList.remove('drag'); saveView(); }
};
cvs.addEventListener('pointerup', endDrag);
cvs.addEventListener('pointercancel', endDrag);
cvs.addEventListener('wheel', e => {
  e.preventDefault();
  setFov(view.fov + Math.sign(e.deltaY) * 3);
}, {passive:false});

const fovEl = el('fov'), rollEl = el('roll'), rollVal = el('rollVal');

const VKEY = 'gopro-telemetry-viewer/view';
function saveView(){ store.set(VKEY, view); }
function loadView(){
  const s = store.get(VKEY, {}) || {};
  for(const k of ['yaw','pitch','roll','fov'])
    if(typeof s[k] === 'number' && isFinite(s[k])) view[k] = s[k];
}
function syncView(){
  fovEl.value = Math.round(view.fov);
  rollEl.value = (view.roll * 180 / Math.PI).toFixed(1);
  rollVal.textContent = (view.roll * 180 / Math.PI).toFixed(0) + '°';
}
function setFov(v, save = true){
  view.fov = clamp(v, 40, 120); syncView(); if(save) saveView();
}

fovEl.addEventListener('input', () => setFov(+fovEl.value));
rollEl.addEventListener('input', () => {
  view.roll = (+rollEl.value) * Math.PI / 180; syncView(); saveView();
});
el('recentre').onclick = () => {
  Object.assign(view, DEFAULT_VIEW); syncView(); saveView();
};

function setMode(m){
  P.mode = m === 'rider' ? 'rider' : 'horizon'; savePrefs();
  for(const b of el('modes').children) b.classList.toggle('on', b.dataset.m === P.mode);
  const badge = el('modeBadge');
  badge.textContent = P.mode === 'rider' ? 'rider view' : 'horizon view';
  badge.className = 'u' + (P.mode === 'rider' ? ' rider' : '');
}
el('modes').addEventListener('click', e => {
  const b = e.target.closest('button'); if(b) setMode(b.dataset.m);
});

/* =====================================================================
   Telemetry
   ===================================================================== */
let T = null;                       // the loaded payload
let INFO = {};                      // /info.json for the loaded video
const A = {off:0, trim:0, flipLateral:false, scale:1};    // alignment state

/* The lateral channels -- lean, lean rate, yaw rate and lateral acceleration
   -- are all signed positive-to-the-right by gmax, so nothing needs correcting
   here and this flip is off by default.

   It used to be on. gopro-telemetry.py signed lean against the gyro's yaw
   rate, whose convention is the opposite one (gravity points up and the sensor
   frame is right-handed, so a right turn is a NEGATIVE rotation about the up
   axis), which made positive lean_deg a left turn: r = -0.33 against GPS
   course rate while agreeing with its own yaw rate at r = +0.95, so
   self-consistent but absolutely wrong. That is now fixed at source, and
   confirmed two ways -- gmax reports the sign decision it made and its
   confidence, and the phone's independently measured lean angle correlates
   POSITIVELY with the camera's.

   Keep the switch for CSVs written by the old Python tool. */
const LATERAL = new Set(['lean', 'leanrate', 'yaw', 'alat']);
const sign = () => A.flipLateral ? -1 : 1;

/* Alignment belongs to one pairing of video and telemetry, so it is kept per
   video. A video with none saved yet starts from the single shared entry the
   viewer used to keep -- bumped from /align so that saved state from the
   Python viewer, which stored the old always-on flip, does not resurrect it. */
const LEGACY_KEY = 'gopro-telemetry-viewer/align2';
const alignKey = () => 'gmax-viewer/align/' + (INFO.path || INFO.video || '');
function saveAlign(){ store.set(alignKey(), A); }
function loadAlign(){
  Object.assign(A, {off:0, trim:0, flipLateral:false, scale:1});
  const s = store.get(alignKey(), null) || store.get(LEGACY_KEY, {}) || {};
  for(const k of ['off','trim','scale']) if(typeof s[k] === 'number' && isFinite(s[k])) A[k] = s[k];
  if(typeof s.flipLateral === 'boolean') A.flipLateral = s.flipLateral;
}

/* Sample index for a video time, under the current offset and rate trim. */
function idxAt(tVideo){
  if(!T) return -1;
  const t = (tVideo - A.off) * T.hz * A.scale;
  const i = Math.round(t);
  return (i < 0 || i >= T.n) ? -1 : i;
}
/* The video time a sample index plays at. */
const videoTimeOfIdx = i => T ? i / (T.hz * A.scale) + A.off : 0;
/* The video time of a telemetry time, measured from its first sample -- the
   timeline the moments are reported on. */
const videoTimeOfData = d => d / A.scale + A.off;

function get(key, i){
  const c = T && T.ch[key];
  if(!c || i < 0) return null;
  const v = c[i];
  if(v === null || v === undefined) return null;
  return LATERAL.has(key) ? v * sign() : v;
}
function leanAt(i){
  const v = get('lean', i);
  return v === null ? null : v + A.trim;
}
const hasChannel = key => !!(T && T.ch[key] && !(T.missing || []).includes(key));

/* Speed in the chosen unit. The telemetry is in km/h. */
const MPH = 0.621371;
const spd = v => v === null ? null : (P.units === 'mph' ? v * MPH : v);
const unitLabel = () => P.units === 'mph' ? 'mph' : 'km/h';

/** The length of the video, or of the telemetry before the video has loaded. */
function duration(){
  if(isFinite(vid.duration) && vid.duration > 0) return vid.duration;
  if(T) return T.video_dur_s || T.dur_s || 0;
  return 0;
}

/* =====================================================================
   HUD
   ===================================================================== */
const LEAN_MAX = 50;                // gauge full scale, degrees each way
const $leanVal = el('leanVal'), $leanSide = el('leanSide'),
      $arcVal = el('arcVal'), $arcBg = el('arcBg'), $needle = el('needle'),
      $peakL = el('peakL'), $peakR = el('peakR'),
      $speed = el('speedVal'), $nofix = el('nofixNote'),
      $gdot = el('gdot'), $gtrail = el('gtrail'),
      $tVid = el('tVid'), $tUtc = el('tUtc'), $offBadge = el('offBadge');

/* gauge geometry: an arc from -140deg to -40deg through the top */
const CX = 110, CY = 104, R = 74;
const A0 = 200, A1 = 340;           // svg degrees (0 = +x, clockwise)
function polar(deg, r){
  const a = deg * Math.PI / 180;
  return [CX + r * Math.cos(a), CY + r * Math.sin(a)];
}
function arcPath(fromDeg, toDeg, r){
  const [x0,y0] = polar(fromDeg, r), [x1,y1] = polar(toDeg, r);
  const large = Math.abs(toDeg - fromDeg) > 180 ? 1 : 0;
  const sweep = toDeg > fromDeg ? 1 : 0;
  return `M ${x0.toFixed(2)} ${y0.toFixed(2)} A ${r} ${r} 0 ${large} ${sweep} ${x1.toFixed(2)} ${y1.toFixed(2)}`;
}
const leanToDeg = v => A0 + (v + LEAN_MAX) / (2*LEAN_MAX) * (A1 - A0);

$arcBg.setAttribute('d', arcPath(A0, A1, R));
(function ticks(){
  const NS = 'http://www.w3.org/2000/svg';
  const g = el('ticks');
  const svg = (tag, attrs) => {
    const n = document.createElementNS(NS, tag);
    for(const [k, v] of Object.entries(attrs)) n.setAttribute(k, v);
    return n;
  };
  for(let v = -LEAN_MAX; v <= LEAN_MAX; v += 10){
    const d = leanToDeg(v), major = (v % 20 === 0);
    const [x0,y0] = polar(d, R - (major ? 13 : 9)), [x1,y1] = polar(d, R - 4);
    g.append(svg('line', {x1:x0.toFixed(1), y1:y0.toFixed(1), x2:x1.toFixed(1), y2:y1.toFixed(1),
      stroke: major ? '#4a5764' : '#2b333c', 'stroke-width': major ? 1.6 : 1}));
    if(major && v !== 0){
      const [tx,ty] = polar(d, R - 24);
      const t = svg('text', {x:tx.toFixed(1), y:(ty+3).toFixed(1), fill:'#5b6674',
        'font-size':9, 'font-family':'ui-monospace,Menlo,monospace', 'text-anchor':'middle'});
      t.textContent = Math.abs(v);
      g.append(t);
    }
  }
})();

let peakL = 0, peakR = 0;
const gTrail = [];
function resetPeaks(){ peakL = 0; peakR = 0; gTrail.length = 0; }

function fmtTime(s){
  if(!isFinite(s)) return '0:00.00';
  const m = Math.floor(s / 60), r = s - m * 60;
  return `${m}:${r < 10 ? '0' : ''}${r.toFixed(2)}`;
}
const fmtShort = s => {
  if(!isFinite(s)) return '0:00';
  const m = Math.floor(s/60), r = Math.floor(s%60);
  return `${m}:${r<10?'0':''}${r}`;
};
function utcAt(i){
  if(!T || !T.start_utc || i < 0) return '--:--:--';
  const base = Date.parse(T.start_utc);
  if(isNaN(base)) return '--:--:--';
  const d = new Date(base + (i / T.hz) * 1000);
  return d.toISOString().slice(11, 23);
}

function updateHUD(){
  const t = vid.currentTime || 0;
  const i = idxAt(t);

  $tVid.textContent = fmtTime(t);
  $tUtc.textContent = utcAt(i);
  $offBadge.textContent = (A.off >= 0 ? '+' : '') + A.off.toFixed(2) + ' s';
  $offBadge.className = Math.abs(A.off) < 0.005 ? 'zero' : '';

  const lean = leanAt(i);
  if(lean === null){
    $leanVal.textContent = '–'; $leanSide.textContent = 'NO DATA';
    $arcVal.setAttribute('d', '');
  }else{
    const a = Math.abs(lean);
    $leanVal.textContent = a.toFixed(0);
    $leanSide.textContent = a < 3 ? 'UPRIGHT' : (lean > 0 ? 'LEAN RIGHT' : 'LEAN LEFT');
    const col = a < 3 ? '#5ac8fa' : (lean > 0 ? '#06d6a0' : '#ffd166');
    $leanVal.style.color = col;
    $arcVal.setAttribute('stroke', col);
    const cl = clamp(lean, -LEAN_MAX, LEAN_MAX);
    $arcVal.setAttribute('d', arcPath(leanToDeg(0), leanToDeg(cl), R));
    const [nx,ny] = polar(leanToDeg(cl), R - 6);
    $needle.setAttribute('x2', nx.toFixed(2));
    $needle.setAttribute('y2', ny.toFixed(2));
    if(lean < 0) peakL = Math.min(peakL, lean);
    if(lean > 0) peakR = Math.max(peakR, lean);
  }
  $peakL.textContent = Math.abs(peakL).toFixed(1) + '°';
  $peakR.textContent = peakR.toFixed(1) + '°';

  const sp = spd(get('speed', i));
  if(sp === null){
    $speed.textContent = '—'; $speed.classList.add('nofix'); $nofix.classList.add('on');
  }else{
    $speed.textContent = sp.toFixed(0);
    $speed.classList.remove('nofix'); $nofix.classList.remove('on');
  }

  const set = (id, v, dp, unit) =>
    el(id).textContent = (v === null) ? '–' : v.toFixed(dp) + unit;
  set('sLeanRate', get('leanrate', i), 0, ' °/s');
  set('sPitch',    get('pitch', i),    1, '°');
  set('sYaw',      get('yaw', i),      0, ' °/s');
  set('sAlat',     get('alat', i),     2, ' g');
  set('sAlon',     get('alon', i),     2, ' g');
  set('sAtot',     get('atot', i),     2, ' g');
  set('sAlt',      get('alt', i),      0, ' m');
  set('sTemp',     get('temp', i),     1, '°C');

  // g-meter: lateral right = +x, drive = +y (up)
  const gx = get('alat', i), gy = get('alon', i);
  if(gx !== null && gy !== null){
    const px = clamp(gx * 25, -52, 52);
    const py = clamp(-gy * 25, -52, 52);
    $gdot.setAttribute('cx', px.toFixed(1));
    $gdot.setAttribute('cy', py.toFixed(1));
    gTrail.push([px, py]);
    if(gTrail.length > 45) gTrail.shift();
    $gtrail.setAttribute('d', 'M ' + gTrail.map(p =>
      p[0].toFixed(1) + ' ' + p[1].toFixed(1)).join(' L '));
  }
}

function setHud(on){
  P.hud = !!on; savePrefs();
  document.body.classList.toggle('nohud', !P.hud);
}
el('hudBtn').onclick = () => setHud(!P.hud);

/* =====================================================================
   Graph channels
   ===================================================================== */
let maxSpeed = 0;                   // km/h, the top of the ride's speed scale

/* The top of a channel's scale: its 99.5th percentile, not its maximum. A
   receiver's single wild fix -- 280 km/h on the reference ride, whose real
   top speed is 159 -- would otherwise squash everything else flat. */
function robustMax(values){
  const v = values.filter(x => x !== null && isFinite(x)).sort((a, b) => a - b);
  return v.length ? v[Math.min(v.length - 1, Math.floor(v.length * 0.995))] : 0;
}

const CHANNELS = {
  lean:     {label:'Lean', unit:'°', color:'#5ac8fa', value: i => leanAt(i),
             range: () => [-LEAN_MAX, LEAN_MAX], grid:[-40,-20,20,40],
             tick: v => `${v > 0 ? '+' : ''}${v} ${v > 0 ? 'R' : 'L'}`},
  speed:    {label:'Speed', unit: unitLabel, color:'#ff9f43', value: i => spd(get('speed', i)),
             range: () => [0, niceCeil(spd(maxSpeed) || 100)], tick: v => String(v)},
  alat:     {label:'Lateral g', unit:'g', color:'#c792ea', value: i => get('alat', i),
             range: () => [-1.2, 1.2], grid:[-1, -0.5, 0.5, 1], tick: v => v.toFixed(1)},
  alon:     {label:'Accel / brake g', unit:'g', color:'#ef476f', value: i => get('alon', i),
             range: () => [-1, 1], grid:[-0.5, 0.5], tick: v => v.toFixed(1)},
  atot:     {label:'Total g', unit:'g', color:'#8bd3dd', value: i => get('atot', i),
             range: () => [0, 2.5], grid:[1, 2], tick: v => v.toFixed(0)},
  pitch:    {label:'Pitch', unit:'°', color:'#a3be8c', value: i => get('pitch', i),
             range: () => [-30, 30], grid:[-20, 20], tick: v => String(v)},
  leanrate: {label:'Lean rate', unit:'°/s', color:'#f78c6c', value: i => get('leanrate', i),
             range: () => [-80, 80], grid:[-40, 40], tick: v => String(v)},
};
const chUnit = c => typeof c.unit === 'function' ? c.unit() : c.unit;

function niceCeil(v){
  if(!(v > 0)) return 1;
  const p = Math.pow(10, Math.floor(Math.log10(v)));
  for(const m of [1, 1.2, 1.5, 2, 2.5, 3, 4, 5, 6, 8, 10]) if(m * p >= v) return m * p;
  return 10 * p;
}

function fillChannelSelects(){
  const keys = Object.keys(CHANNELS).filter(hasChannel);
  if(!keys.includes(P.ch1)) P.ch1 = keys[0] || 'lean';
  if(P.ch2 !== 'none' && !keys.includes(P.ch2)) P.ch2 = 'none';
  for(const [id, withNone] of [['ch1', false], ['ch2', true]]){
    const s = el(id);
    s.replaceChildren(
      ...(withNone ? [h('option', {value:'none'}, 'none')] : []),
      ...keys.map(k => h('option', {value:k}, CHANNELS[k].label)));
    s.value = P[id];
  }
}
el('ch1').onchange = e => { P.ch1 = e.target.value; savePrefs(); };
el('ch2').onchange = e => { P.ch2 = e.target.value; savePrefs(); };

/* =====================================================================
   Moments
   ===================================================================== */
const METRICS = {
  lean:    {name:'Lean',      color:'#5ac8fa'},
  decel:   {name:'Brake',     color:'#ef476f'},
  accel:   {name:'Accel',     color:'#06d6a0'},
  speed:   {name:'Speed',     color:'#ff9f43'},
  curves:  {name:'Curves',    color:'#c792ea'},
  lateral: {name:'Cornering', color:'#ffd166'},
  total:   {name:'Load',      color:'#8b97a5'},
};
let MOMENTS = [];                   // flattened, every metric
let momentsNote = '';
const PREROLL = 3;                  // seconds shown before a moment

function describe(slug, e){
  const g = v => v === null || v === undefined ? null : `${(+v).toFixed(2)} g`;
  const sp = e.speedKmh === null || e.speedKmh === undefined ? null
    : `${spd(e.speedKmh).toFixed(0)} ${unitLabel()}`;
  switch(slug){
    case 'lean':
      return {value: `${Math.abs(e.leanDeg).toFixed(0)}° ${e.direction === 'left' ? 'L' : 'R'}`,
              sub: [sp, e.atSensorLimit ? 'at sensor limit' : null]};
    case 'accel': case 'decel':
      return {value: `${Math.abs(e.accelMps2).toFixed(1)} m/s²`, sub: [g(e.accelG), sp]};
    case 'speed':
      return {value: sp || '–', sub: []};
    case 'curves':
      return {value: `${e.curveCount} in ${(+e.windowSeconds || 0).toFixed(0)} s`,
              sub: [e.peakLeanDeg !== null && e.peakLeanDeg !== undefined
                ? `peak ${Math.abs(e.peakLeanDeg).toFixed(0)}°` : null]};
    case 'lateral': case 'total':
      return {value: g(Math.abs(e.accelG)) || '–', sub: [e.direction || null, sp]};
  }
  return {value:'', sub:[]};
}

function parseMoments(j){
  MOMENTS = [];
  momentsNote = '';
  if(!j || j.error){
    momentsNote = 'No moments for this video' + (j && j.error ? `: ${j.error}` : '.');
    return;
  }
  for(const slug of Object.keys(METRICS)){
    const m = j.metrics && j.metrics[slug];
    if(!m) continue;
    for(const e of m.entries || []){
      const vt = typeof e.videoTimeSeconds === 'number' ? e.videoTimeSeconds : null;
      MOMENTS.push({slug, rank:e.rank, vt, span: slug === 'curves' ? (+e.windowSeconds || 0) : 0,
                    entry:e});
    }
  }
  const unavailable = Object.entries(j.metrics || {})
    .filter(([, m]) => m.unavailable).map(([k]) => METRICS[k] ? METRICS[k].name : k);
  if(unavailable.length) momentsNote = `Not available for this recording: ${unavailable.join(', ')}.`;
}

const shownMoments = () => MOMENTS.filter(m => P.filter === 'all' || m.slug === P.filter);
const momentStart = m => videoTimeOfData(m.vt);
/* Whether a moment falls inside this video. A proxy or a clip can cover
   only part of the ride the telemetry describes. */
const playable = m => m.vt !== null && momentStart(m) >= -PREROLL &&
                      momentStart(m) <= duration() + 0.01;

function jumpTo(m){
  if(!playable(m)) return;
  seekTo(momentStart(m) - PREROLL);
}

function stepMoment(dir){
  const t = vid.currentTime || 0;
  const list = shownMoments().filter(playable)
    .map(m => ({m, at: momentStart(m) - PREROLL}))
    .sort((a, b) => a.at - b.at);
  const pick = dir > 0 ? list.find(x => x.at > t + 0.5)
                       : [...list].reverse().find(x => x.at < t - 0.5);
  if(pick) seekTo(pick.at);
}

function renderMoments(){
  curMoment = null;             // its node is about to be replaced
  const counts = {};
  for(const m of MOMENTS) counts[m.slug] = (counts[m.slug] || 0) + 1;
  const chip = (key, name, color) => h('button', {
    class: P.filter === key ? 'on' : '',
    onclick: () => { P.filter = key; savePrefs(); renderMoments(); overviewDirty = true; },
  }, color ? h('i', {style:`background:${color}`}) : null, name);
  el('mFilters').replaceChildren(
    chip('all', 'All'),
    ...Object.entries(METRICS).filter(([k]) => counts[k])
      .map(([k, v]) => chip(k, v.name, v.color)));

  const list = el('mList');
  list.replaceChildren();
  if(!MOMENTS.length){
    list.append(h('div', {class:'empty'}, T ? 'No ranked moments.' : 'No video loaded.'));
  }
  let group = null;
  for(const m of shownMoments()){
    if(P.filter === 'all' && m.slug !== group){
      group = m.slug;
      list.append(h('div', {class:'group'}, METRICS[m.slug].name));
    }
    const d = describe(m.slug, m.entry);
    const sub = d.sub.filter(Boolean).join(' · ');
    const item = h('button', {
      class: 'item' + (playable(m) ? '' : ' off'),
      title: m.vt === null ? 'This moment has no position in the video'
           : playable(m) ? 'Jump here' : 'After the end of this video',
      onclick: () => jumpTo(m),
    },
      h('i', {class:'dot', style:`background:${METRICS[m.slug].color}`}),
      h('span', {}, `${METRICS[m.slug].name} #${m.rank} — ${d.value}`,
        sub ? h('span', {class:'sub'}, sub) : null),
      h('span', {class:'when'}, m.vt === null ? '–' : fmtShort(momentStart(m))));
    m.node = item;
    list.append(item);
  }
  el('mNote').textContent = momentsNote;
}

/* Highlight the moment the playhead is in, if any. */
let curMoment = null;
function markCurrentMoment(){
  const t = vid.currentTime || 0;
  const now = shownMoments().find(m => playable(m) &&
    t >= momentStart(m) - PREROLL - 0.25 && t <= momentStart(m) + m.span + 2);
  if(now === curMoment) return;
  if(curMoment && curMoment.node) curMoment.node.classList.remove('cur');
  curMoment = now || null;
  if(curMoment && curMoment.node){
    curMoment.node.classList.add('cur');
    curMoment.node.scrollIntoView({block:'nearest'});
  }
}

/* =====================================================================
   Whole-ride overview
   ===================================================================== */
const ovc = el('overview'), octx = ovc.getContext('2d');
let overviewDirty = true, overviewKey = '';
const ovCache = document.createElement('canvas');

function buildOverview(w, hgt){
  ovCache.width = ovc.width; ovCache.height = ovc.height;
  const c = ovCache.getContext('2d');
  const dpr = ovc.width / w;
  c.setTransform(dpr, 0, 0, dpr, 0, 0);
  c.clearRect(0, 0, w, hgt);
  if(!T) return;
  const D = duration();
  if(!(D > 0)) return;

  const top = 8, bot = hgt - 10, mid = (top + bot) / 2, half = (bot - top) / 2;
  const sMax = maxSpeed > 0 ? maxSpeed : 1;
  const speedPts = [];
  for(let px = 0; px < w; px++){
    const t0 = px / w * D, t1 = (px + 1) / w * D;
    const i0 = Math.max(0, Math.floor((t0 - A.off) * T.hz * A.scale));
    const i1 = Math.min(T.n - 1, Math.ceil((t1 - A.off) * T.hz * A.scale));
    if(i1 < i0){ speedPts.push(null); continue; }
    let lmin = Infinity, lmax = -Infinity, smax = null, fix = false;
    for(let i = i0; i <= i1; i++){
      const l = leanAt(i);
      if(l !== null){ if(l < lmin) lmin = l; if(l > lmax) lmax = l; }
      const s = get('speed', i);
      if(s !== null && (smax === null || s > smax)) smax = s;
      if(T.gps_valid && T.gps_valid[i]) fix = true;
    }
    if(T.gps_valid && !fix){
      c.fillStyle = 'rgba(239,71,111,.12)'; c.fillRect(px, top, 1, bot - top);
    }
    if(lmin <= lmax){
      // Lean envelope: right above the centre line, left below.
      const y0 = mid - clamp(lmax, -LEAN_MAX, LEAN_MAX) / LEAN_MAX * half;
      const y1 = mid - clamp(lmin, -LEAN_MAX, LEAN_MAX) / LEAN_MAX * half;
      c.fillStyle = 'rgba(90,200,250,.75)';
      c.fillRect(px, y0, 1, Math.max(1, y1 - y0));
    }
    speedPts.push(smax === null ? null : bot - smax / sMax * (bot - top));
  }
  c.strokeStyle = '#2b333c'; c.lineWidth = 1;
  c.beginPath(); c.moveTo(0, mid); c.lineTo(w, mid); c.stroke();

  c.strokeStyle = 'rgba(255,159,67,.85)'; c.lineWidth = 1.2;
  c.beginPath();
  let pen = false;
  speedPts.forEach((y, px) => {
    if(y === null){ pen = false; return; }
    if(pen) c.lineTo(px + .5, y); else { c.moveTo(px + .5, y); pen = true; }
  });
  c.stroke();

  // Moment markers along the top edge.
  for(const m of shownMoments()){
    if(m.vt === null) continue;
    const x = momentStart(m) / D * w;
    c.fillStyle = METRICS[m.slug].color;
    c.beginPath(); c.moveTo(x - 3.5, 0); c.lineTo(x + 3.5, 0); c.lineTo(x, 6); c.closePath(); c.fill();
  }

  // Minute ticks along the bottom.
  const step = [30, 60, 120, 300, 600, 900, 1800, 3600].find(s => D / s <= 12) || 3600;
  c.fillStyle = '#4a5764'; c.font = '9px ui-monospace,Menlo,monospace';
  c.textAlign = 'center';
  for(let s = step; s < D; s += step){
    const x = s / D * w;
    c.fillRect(x, hgt - 4, 1, 4);
    if(x > 14 && x < w - 14) c.fillText(fmtShort(s), x, hgt - 5);
  }
  c.textAlign = 'left';
}

function drawOverview(){
  fitCanvas(ovc);
  const w = ovc.clientWidth, hgt = ovc.clientHeight;
  const key = [ovc.width, ovc.height, duration().toFixed(2), A.off, A.scale, A.trim,
               A.flipLateral, P.filter, MOMENTS.length].join('|');
  if(overviewDirty || key !== overviewKey){
    buildOverview(w, hgt); overviewKey = key; overviewDirty = false;
  }
  octx.setTransform(1, 0, 0, 1, 0, 0);
  octx.clearRect(0, 0, ovc.width, ovc.height);
  octx.drawImage(ovCache, 0, 0);
  const dpr = ovc.width / w;
  octx.setTransform(dpr, 0, 0, dpr, 0, 0);
  const D = duration();
  if(!(D > 0)) return;
  drawClipBand(octx, t => t / D * w, hgt);
  const x = (vid.currentTime || 0) / D * w;
  octx.fillStyle = '#e8edf2';
  octx.fillRect(x - 0.75, 0, 1.5, hgt);
}

function stripSeek(canvas, timeAt){
  let on = false;
  const go = e => {
    const r = canvas.getBoundingClientRect();
    seekTo(timeAt((e.clientX - r.left) / r.width));
  };
  canvas.addEventListener('pointerdown', e => { on = true; canvas.setPointerCapture(e.pointerId); go(e); });
  canvas.addEventListener('pointermove', e => { if(on) go(e); });
  canvas.addEventListener('pointerup', () => on = false);
  canvas.addEventListener('pointercancel', () => on = false);
}
stripSeek(ovc, f => f * duration());

/* =====================================================================
   Detail trace
   ===================================================================== */
const trc = el('trace'), tctx = trc.getContext('2d');
const WINDOW = () => P.win;         // seconds shown either side of the playhead

function drawTrace(){
  fitCanvas(trc);
  const dpr = trc.width / Math.max(1, trc.clientWidth);
  const w = trc.clientWidth, hgt = trc.clientHeight;
  tctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  tctx.clearRect(0, 0, w, hgt);
  if(!T) return;

  const t = vid.currentTime || 0;
  const t0 = t - WINDOW(), t1 = t + WINDOW();
  const X = tt => (tt - t0) / (t1 - t0) * w;
  const top = 8, bot = hgt - 6;

  // no-fix shading, so gaps in the GPS are visible while aligning
  if(T.gps_valid){
    tctx.fillStyle = 'rgba(239,71,111,.07)';
    let run = null;
    const dt = (t1 - t0) / 240;
    for(let tt = t0; tt <= t1; tt += dt){
      const i = idxAt(tt);
      const bad = (i < 0) || !T.gps_valid[i];
      if(bad && run === null) run = tt;
      if(!bad && run !== null){ tctx.fillRect(X(run), 0, X(tt)-X(run), hgt); run = null; }
    }
    if(run !== null) tctx.fillRect(X(run), 0, X(t1)-X(run), hgt);
  }

  drawClipBand(tctx, X, hgt);

  const plot = (ch, primary) => {
    const [lo, hi] = ch.range();
    const Y = v => bot - (clamp(v, lo, hi) - lo) / (hi - lo) * (bot - top);
    if(primary){
      tctx.strokeStyle = '#1b2128'; tctx.lineWidth = 1;
      for(const v of ch.grid || []){
        tctx.beginPath(); tctx.moveTo(0, Y(v)); tctx.lineTo(w, Y(v)); tctx.stroke();
      }
      if(lo < 0 && hi > 0){
        tctx.strokeStyle = '#2b333c';
        tctx.beginPath(); tctx.moveTo(0, Y(0)); tctx.lineTo(w, Y(0)); tctx.stroke();
      }
    }
    tctx.lineWidth = primary ? 1.6 : 1.2;
    tctx.strokeStyle = ch.color;
    tctx.globalAlpha = primary ? 1 : 0.8;
    tctx.beginPath();
    let pen = false;
    const step = (t1 - t0) / Math.max(1, w);
    for(let px = 0; px <= w; px++){
      const v = ch.value(idxAt(t0 + px*step));
      if(v === null){ pen = false; continue; }
      if(pen) tctx.lineTo(px, Y(v)); else { tctx.moveTo(px, Y(v)); pen = true; }
    }
    tctx.stroke();
    tctx.globalAlpha = 1;

    // axis labels: the primary on the left, the second on the right
    tctx.font = '9px ui-monospace,Menlo,monospace';
    tctx.fillStyle = primary ? '#4a5764' : ch.color;
    tctx.textAlign = primary ? 'left' : 'right';
    const x = primary ? 4 : w - 6;
    const marks = ch.grid && primary ? [ch.grid[0], ch.grid[ch.grid.length - 1]] : [lo, hi];
    tctx.fillText(ch.tick(marks[1]) + (primary ? '' : ' ' + chUnit(ch)), x, Y(marks[1]) + (primary ? 3 : 9));
    tctx.fillText(ch.tick(marks[0]), x, Y(marks[0]) - (primary ? -3 : 3));
    tctx.textAlign = 'left';
  };

  const c2 = P.ch2 !== 'none' && P.ch2 !== P.ch1 && hasChannel(P.ch2) ? CHANNELS[P.ch2] : null;
  if(c2) plot(c2, false);
  if(CHANNELS[P.ch1]) plot(CHANNELS[P.ch1], true);

  // moment markers inside the window
  for(const m of shownMoments()){
    if(m.vt === null) continue;
    const s = momentStart(m);
    if(s + m.span < t0 || s > t1) continue;
    const x = X(s);
    tctx.fillStyle = METRICS[m.slug].color;
    if(m.span > 0){
      tctx.globalAlpha = 0.12; tctx.fillRect(x, 0, X(s + m.span) - x, hgt); tctx.globalAlpha = 1;
    }
    tctx.beginPath(); tctx.moveTo(x - 4, 0); tctx.lineTo(x + 4, 0); tctx.lineTo(x, 6);
    tctx.closePath(); tctx.fill();
  }

  // playhead
  const xp = X(t);
  tctx.strokeStyle = '#e8edf2'; tctx.lineWidth = 1.5;
  tctx.beginPath(); tctx.moveTo(xp, 0); tctx.lineTo(xp, hgt); tctx.stroke();
}
stripSeek(trc, f => (vid.currentTime || 0) + (f - 0.5) * 2 * WINDOW());

/* =====================================================================
   Map
   ===================================================================== */
const mapc = el('map'), mctx = mapc.getContext('2d');
let track = null;                   // {pts:[{x,y,i,lean,speed}], bounds}
const mapView = {cx:0, cy:0, scale:1};
let mapDirty = true;
const mapCache = document.createElement('canvas');

/* Positions in local metres, east and north of the track's centre. A plain
   equirectangular projection is exact enough over the few kilometres a
   recording covers. */
function buildTrack(){
  track = null;
  if(!T || !hasChannel('lat') || !hasChannel('lon')) return;
  const lat = T.ch.lat, lon = T.ch.lon;
  // At most a few thousand points: the map needs the shape, not every sample.
  const stride = Math.max(1, Math.floor(T.n / 4000));
  const raw = [];
  for(let i = 0; i < T.n; i += stride){
    if(lat[i] === null || lon[i] === null) continue;
    raw.push(i);
  }
  if(raw.length < 2) return;
  let la = 0, lo = 0;
  for(const i of raw){ la += lat[i]; lo += lon[i]; }
  la /= raw.length; lo /= raw.length;
  const M = 111320, kx = M * Math.cos(la * Math.PI / 180);
  const pts = raw.map(i => ({x:(lon[i] - lo) * kx, y:(lat[i] - la) * M, i}));
  // Break the line where the receiver lost the track for more than a few
  // seconds, rather than drawing a straight chord across the gap.
  const gap = 3 * T.hz;
  for(let k = 1; k < pts.length; k++) pts[k].brk = pts[k].i - pts[k-1].i > gap;
  let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity;
  for(const p of pts){
    x0 = Math.min(x0, p.x); x1 = Math.max(x1, p.x);
    y0 = Math.min(y0, p.y); y1 = Math.max(y1, p.y);
  }
  track = {pts, bounds:{x0, x1, y0, y1},
           project: (la_, lo_) => ({x:(lo_ - lo) * kx, y:(la_ - la) * M})};
}

function fitMap(){
  if(!track) return;
  const w = mapc.clientWidth || 300, hgt = mapc.clientHeight || 300;
  const b = track.bounds;
  mapView.cx = (b.x0 + b.x1) / 2; mapView.cy = (b.y0 + b.y1) / 2;
  mapView.scale = 0.9 * Math.min(w / Math.max(1, b.x1 - b.x0), hgt / Math.max(1, b.y1 - b.y0));
  mapDirty = true;
}
const mapX = x => (x - mapView.cx) * mapView.scale + mapc.clientWidth / 2;
const mapY = y => -(y - mapView.cy) * mapView.scale + mapc.clientHeight / 2;

function leanColour(l){
  if(l === null) return '#3a434d';
  const a = clamp(Math.abs(l) / 45, 0, 1);
  const [r, g, b] = l > 0 ? [6, 214, 160] : [255, 209, 102];
  const mix = (c, base) => Math.round(base + (c - base) * (0.25 + 0.75 * a));
  return `rgb(${mix(r, 70)},${mix(g, 80)},${mix(b, 92)})`;
}
const SPEED_STOPS = [[0, [43,108,176]], [0.4, [90,200,250]], [0.7, [255,209,102]], [1, [239,71,111]]];
function speedColour(s){
  if(s === null) return '#3a434d';
  const f = clamp(s / (maxSpeed || 1), 0, 1);
  let k = 1;
  while(k < SPEED_STOPS.length - 1 && SPEED_STOPS[k][0] < f) k++;
  const [f0, c0] = SPEED_STOPS[k-1], [f1, c1] = SPEED_STOPS[k];
  const u = (f - f0) / (f1 - f0 || 1);
  return `rgb(${c0.map((c, j) => Math.round(c + (c1[j] - c) * u)).join(',')})`;
}

function buildMap(){
  mapCache.width = mapc.width; mapCache.height = mapc.height;
  const c = mapCache.getContext('2d');
  const dpr = mapc.width / Math.max(1, mapc.clientWidth);
  c.setTransform(dpr, 0, 0, dpr, 0, 0);
  if(!track) return;
  c.lineWidth = 2.5; c.lineCap = 'round';
  const colour = P.mapColour === 'speed' ? (i => speedColour(get('speed', i)))
                                        : (i => leanColour(leanAt(i)));
  const pts = track.pts;
  for(let k = 1; k < pts.length; k++){
    if(pts[k].brk) continue;
    c.strokeStyle = colour(pts[k].i);
    c.beginPath();
    c.moveTo(mapX(pts[k-1].x), mapY(pts[k-1].y));
    c.lineTo(mapX(pts[k].x), mapY(pts[k].y));
    c.stroke();
  }
  // start and end
  const dot = (p, col) => { c.fillStyle = col; c.beginPath(); c.arc(mapX(p.x), mapY(p.y), 4, 0, 7); c.fill(); };
  dot(pts[0], '#e8edf2'); dot(pts[pts.length - 1], '#4a5764');

  // scale bar
  const target = 80 / mapView.scale;
  const m = [10,20,50,100,200,500,1000,2000,5000,10000,20000].find(v => v >= target) || target;
  const len = m * mapView.scale, y = mapc.clientHeight - 12;
  c.strokeStyle = '#8b97a5'; c.lineWidth = 1;
  c.beginPath(); c.moveTo(10, y - 3); c.lineTo(10, y); c.lineTo(10 + len, y); c.lineTo(10 + len, y - 3); c.stroke();
  c.fillStyle = '#8b97a5'; c.font = '9px ui-monospace,Menlo,monospace';
  c.fillText(m >= 1000 ? `${m/1000} km` : `${m} m`, 14 + len, y);
}

/* The latest position at or before the playhead, and whether it is current. */
function positionAt(i){
  if(!T || i < 0 || !hasChannel('lat')) return null;
  for(let k = i, n = 0; k >= 0 && n < 30 * T.hz; k--, n++){
    const la = T.ch.lat[k], lo = T.ch.lon[k];
    if(la !== null && lo !== null) return {la, lo, live: k === i};
  }
  return null;
}

function drawMap(){
  if(P.tab !== 'map' || !P.side) return;
  if(fitCanvas(mapc)){ if(!mapView.fitted){ fitMap(); mapView.fitted = true; } mapDirty = true; }
  if(mapDirty){ buildMap(); mapDirty = false; }
  mctx.setTransform(1, 0, 0, 1, 0, 0);
  mctx.clearRect(0, 0, mapc.width, mapc.height);
  mctx.drawImage(mapCache, 0, 0);
  if(!track) return;
  const dpr = mapc.width / Math.max(1, mapc.clientWidth);
  mctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  const p = positionAt(idxAt(vid.currentTime || 0));
  if(p){
    const q = track.project(p.la, p.lo);
    const x = mapX(q.x), y = mapY(q.y);
    mctx.strokeStyle = '#000'; mctx.lineWidth = 2;
    mctx.fillStyle = p.live ? '#e8edf2' : 'rgba(232,237,242,.35)';
    mctx.beginPath(); mctx.arc(x, y, 6, 0, 7); mctx.fill(); mctx.stroke();
  }
}

function renderMapLegend(){
  const leg = el('mapLegend');
  if(P.mapColour === 'speed'){
    const grad = SPEED_STOPS.map(([f, c]) => `rgb(${c.join(',')}) ${f * 100}%`).join(',');
    leg.replaceChildren(h('span', {}, '0'),
      h('span', {class:'bar', style:`background:linear-gradient(90deg,${grad})`}),
      h('span', {}, `${spd(maxSpeed).toFixed(0)} ${unitLabel()}`));
  }else{
    leg.replaceChildren(h('span', {}, '45° L'),
      h('span', {class:'bar', style:'background:linear-gradient(90deg,#ffd166,#46505c,#06d6a0)'}),
      h('span', {}, '45° R'));
  }
}

(function mapInput(){
  let down = null;
  mapc.addEventListener('pointerdown', e => {
    down = {x:e.clientX, y:e.clientY, cx:mapView.cx, cy:mapView.cy, moved:false};
    mapc.setPointerCapture(e.pointerId);
  });
  mapc.addEventListener('pointermove', e => {
    if(!down) return;
    const dx = e.clientX - down.x, dy = e.clientY - down.y;
    if(Math.hypot(dx, dy) > 4) down.moved = true;
    if(down.moved){
      mapView.cx = down.cx - dx / mapView.scale;
      mapView.cy = down.cy + dy / mapView.scale;
      mapDirty = true;
    }
  });
  mapc.addEventListener('pointerup', e => {
    if(down && !down.moved && track){
      // A click: jump to the nearest point of the track, if one is close.
      const r = mapc.getBoundingClientRect();
      const x = e.clientX - r.left, y = e.clientY - r.top;
      let best = null, bd = 14 * 14;
      for(const p of track.pts){
        const d = (mapX(p.x) - x) ** 2 + (mapY(p.y) - y) ** 2;
        if(d < bd){ bd = d; best = p; }
      }
      if(best) seekTo(videoTimeOfIdx(best.i));
    }
    down = null;
  });
  mapc.addEventListener('pointercancel', () => down = null);
  mapc.addEventListener('wheel', e => {
    e.preventDefault();
    const r = mapc.getBoundingClientRect();
    const x = e.clientX - r.left, y = e.clientY - r.top;
    const wx = (x - mapc.clientWidth / 2) / mapView.scale + mapView.cx;
    const wy = -(y - mapc.clientHeight / 2) / mapView.scale + mapView.cy;
    mapView.scale *= e.deltaY < 0 ? 1.25 : 0.8;
    mapView.cx = wx - (x - mapc.clientWidth / 2) / mapView.scale;
    mapView.cy = wy + (y - mapc.clientHeight / 2) / mapView.scale;
    mapDirty = true;
  }, {passive:false});
})();

el('mapFit').onclick = fitMap;
el('mapColour').addEventListener('click', e => {
  const b = e.target.closest('button'); if(!b) return;
  P.mapColour = b.dataset.c; savePrefs();
  for(const c of el('mapColour').children) c.classList.toggle('on', c === b);
  renderMapLegend(); mapDirty = true;
});

/* =====================================================================
   Clip marking
   ===================================================================== */
const clip = {in:null, out:null};

function drawClipBand(c, X, hgt){
  if(clip.in === null && clip.out === null) return;
  const a = clip.in ?? 0, b = clip.out ?? duration();
  c.fillStyle = 'rgba(90,200,250,.13)';
  c.fillRect(X(a), 0, X(b) - X(a), hgt);
  c.fillStyle = '#5ac8fa';
  if(clip.in !== null) c.fillRect(X(clip.in) - 1, 0, 2, hgt);
  if(clip.out !== null) c.fillRect(X(clip.out) - 1, 0, 2, hgt);
}

/* A file name as one shell word. */
const shellWord = s => /^[\w./+-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`;

function clipCommand(){
  if(clip.in === null) return null;
  const name = INFO.video || 'VIDEO.mp4';
  let cmd = `gmax clips ${shellWord(name)} --ss ${clip.in.toFixed(2)}`;
  if(clip.out !== null) cmd += ` --duration ${(clip.out - clip.in).toFixed(2)}`;
  return cmd;
}

function renderClip(){
  el('clipIn').textContent = clip.in === null ? '–' : fmtTime(clip.in);
  el('clipOut').textContent = clip.out === null ? '–' : fmtTime(clip.out);
  el('clipLen').textContent = clip.in !== null && clip.out !== null
    ? `${(clip.out - clip.in).toFixed(2)} s` : '–';
  const cmd = clipCommand();
  const pre = el('clipCmd');
  pre.textContent = cmd || 'Mark an in point (I) to build the command.';
  pre.classList.toggle('empty', !cmd);
  el('clipCopy').disabled = !cmd;
  el('clipPlay').disabled = clip.in === null;
  el('clipCopied').textContent = '';
}

function markIn(){
  clip.in = vid.currentTime || 0;
  if(clip.out !== null && clip.out <= clip.in) clip.out = null;
  renderClip();
}
function markOut(){
  const t = vid.currentTime || 0;
  if(clip.in !== null && t <= clip.in) return;
  clip.out = t;
  renderClip();
}
function clearClip(){ clip.in = clip.out = null; renderClip(); }

el('setIn').onclick = markIn;
el('setOut').onclick = markOut;
el('clipClear').onclick = clearClip;
el('clipPlay').onclick = () => { if(clip.in !== null){ seekTo(clip.in); vid.play(); } };
el('clipCopy').onclick = async () => {
  const cmd = clipCommand(); if(!cmd) return;
  try{ await navigator.clipboard.writeText(cmd); el('clipCopied').textContent = 'copied'; }
  catch(e){ el('clipCopied').textContent = 'select the text to copy it'; }
};

/* Stop at the out mark when playing a marked clip from inside it. */
vid.addEventListener('timeupdate', () => {
  if(clip.in !== null && clip.out !== null && !vid.paused &&
     vid.currentTime >= clip.out && vid.currentTime < clip.out + 0.5){
    vid.pause(); vid.currentTime = clip.out;
  }
});

/* =====================================================================
   Playback controls
   ===================================================================== */
const $play = el('play'), $dur = el('dur'), $mute = el('mute');
// One frame of this video. The server reads the real rate from the container
// (/info.json); 29.97, the GoPro's own, is only the fallback.
let FRAME = 1001/30000;

function seekTo(t){
  vid.currentTime = clamp(t, 0, duration() || 0);
}
const togglePlay = () => { if(!T) return; vid.paused ? vid.play() : vid.pause(); };
$play.onclick = togglePlay;
vid.addEventListener('play',  () => $play.textContent = '❚❚ Pause');
vid.addEventListener('pause', () => $play.textContent = '▶ Play');
const stepFrames = s => { vid.pause(); seekTo(vid.currentTime + s); };
el('fb').onclick = () => stepFrames(-FRAME);
el('ff').onclick = () => stepFrames(FRAME);

// Peak-hold reflects the stretch actually watched, so a deliberate seek clears it.
vid.addEventListener('seeked', resetPeaks);

el('rates').addEventListener('click', e => {
  const b = e.target.closest('button'); if(!b) return;
  vid.playbackRate = +b.dataset.r;
  [...e.currentTarget.children].forEach(c => c.classList.toggle('on', c === b));
});
function toggleMute(){
  vid.muted = !vid.muted;
  $mute.textContent = vid.muted ? '🔇' : '🔊';
}
$mute.onclick = toggleMute;

function toggleFullscreen(){
  if(document.fullscreenElement) document.exitFullscreen();
  else el('app').requestFullscreen && el('app').requestFullscreen().catch(() => {});
}
el('fsBtn').onclick = toggleFullscreen;

/* =====================================================================
   Alignment controls
   ===================================================================== */
function bindPair(rangeId, numId, key, apply){
  const r = el(rangeId), n = el(numId);
  const push = v => {
    A[key] = v;
    r.value = v; n.value = +v.toFixed(key === 'scale' ? 5 : 3);
    saveAlign(); apply && apply(); mapDirty = true;
  };
  r.addEventListener('input', () => push(+r.value));
  n.addEventListener('change', () => {
    let v = +n.value;
    if(!isFinite(v)) v = 0;
    v = clamp(v, +r.min, +r.max);
    push(v);
  });
  return push;
}
const setOff   = bindPair('off',   'offNum',   'off');
const setTrim  = bindPair('trim',  'trimNum',  'trim');
const setScale = bindPair('scale', 'scaleNum', 'scale', () => showHz());

/* Steps are seconds, or frames of this video when suffixed "f". */
document.querySelectorAll('[data-d]').forEach(b => {
  b.onclick = () => {
    const d = b.dataset.d;
    const s = d.endsWith('f') ? parseFloat(d) * FRAME : +d;
    setOff(+(A.off + s).toFixed(4));
  };
});
el('offZero').onclick   = () => setOff(0);
el('trimZero').onclick  = () => setTrim(0);
el('scaleZero').onclick = () => setScale(1);
el('flipLateral').addEventListener('change', e => {
  A.flipLateral = e.target.checked; saveAlign();
  resetPeaks(); mapDirty = true;
});

function showHz(){
  el('scaleHz').textContent = T ? (T.hz * A.scale).toFixed(5) + ' Hz' : '–';
}
function syncAlign(){
  el('off').value = A.off;     el('offNum').value = A.off.toFixed(3);
  el('trim').value = A.trim;   el('trimNum').value = A.trim.toFixed(1);
  el('scale').value = A.scale; el('scaleNum').value = A.scale.toFixed(5);
  el('flipLateral').checked = A.flipLateral;
  showHz();
}

/* =====================================================================
   Side panel, settings
   ===================================================================== */
function setTab(t){
  P.tab = t; savePrefs();
  for(const b of el('tabs').children) b.classList.toggle('on', b.dataset.tab === t);
  for(const p of document.querySelectorAll('.pane')) p.classList.toggle('on', p.id === 'pane-' + t);
  if(t === 'map') mapDirty = true;
}
el('tabs').addEventListener('click', e => {
  const b = e.target.closest('button'); if(b) setTab(b.dataset.tab);
});
function setSide(on){
  P.side = !!on; savePrefs();
  document.body.classList.toggle('noside', !P.side);
  mapDirty = true; overviewDirty = true;
}
el('sideBtn').onclick = () => setSide(!P.side);

function setUnits(u){
  P.units = u === 'mph' ? 'mph' : 'kmh'; savePrefs();
  for(const b of el('units').children) b.classList.toggle('on', b.dataset.u === P.units);
  el('speedUnit').textContent = unitLabel().toUpperCase();
  renderMoments(); renderMapLegend();
}
el('units').addEventListener('click', e => {
  const b = e.target.closest('button'); if(b) setUnits(b.dataset.u);
});

const winEl = el('win');
function setWin(v){
  P.win = clamp(Math.round(v), 5, 120); savePrefs();
  winEl.value = P.win;
  el('winVal').textContent = `±${P.win} s`;
  el('winLabel').textContent = P.win;
}
winEl.addEventListener('input', () => setWin(+winEl.value));

/* =====================================================================
   Video picker
   ===================================================================== */
const picker = el('picker');
let pickDir = null;

function fmtSize(b){
  if(!(b >= 0)) return '';
  if(b >= 1e9) return (b / 1e9).toFixed(2) + ' GB';
  if(b >= 1e6) return (b / 1e6).toFixed(0) + ' MB';
  return (b / 1e3).toFixed(0) + ' kB';
}
function pickStatus(text, err){
  const s = el('pickStatus');
  s.textContent = text || '';
  s.classList.toggle('err', !!err);
}

async function openPicker(dir){
  if(!INFO.browse) return;
  picker.hidden = false;
  if(dir === undefined){
    // Open where the current video lives.
    dir = pickDir !== null ? pickDir
        : (INFO.path && INFO.path.includes('/') ? INFO.path.slice(0, INFO.path.lastIndexOf('/')) : '');
  }
  pickStatus('');
  let j;
  try{
    const r = await fetch('api/files?dir=' + encodeURIComponent(dir));
    if(!r.ok) throw new Error(await r.text());
    j = await r.json();
  }catch(e){
    if(dir !== ''){ pickDir = ''; return openPicker(''); }
    pickStatus('Could not list the folder: ' + e.message, true);
    return;
  }
  pickDir = j.path;

  const crumbs = [h('button', {onclick: () => openPicker('')}, j.root || 'root')];
  let acc = '';
  for(const part of (j.path ? j.path.split('/') : [])){
    acc = acc ? `${acc}/${part}` : part;
    const to = acc;
    crumbs.push(h('span', {}, '/'), h('button', {onclick: () => openPicker(to)}, part));
  }
  el('pickPath').replaceChildren(...crumbs);

  const items = [];
  if(j.parent !== null && j.parent !== undefined)
    items.push(h('button', {class:'item', onclick: () => openPicker(j.parent)},
      h('span', {}, '↰'), h('span', {class:'name'}, '..'), h('span')));
  for(const f of j.folders)
    items.push(h('button', {class:'item', onclick: () => openPicker(f.path)},
      h('span', {}, '📁'), h('span', {class:'name'}, f.name), h('span')));
  for(const v of j.videos){
    const when = v.modified ? new Date(v.modified * 1000).toLocaleString() : '';
    items.push(h('button', {
      class: 'item' + (v.path === INFO.path ? ' cur' : ''),
      onclick: () => pickVideo(v),
    },
      h('span', {}, '🎞'),
      h('span', {class:'name'}, v.name,
        v.telemetryCsv ? h('span', {class:'badge ok', title:'A telemetry CSV sits beside it'}, 'CSV') : null,
        v.raw360 ? h('span', {class:'badge warn',
          title:"The camera's raw cubemap: stitch it with gmax convert to view it as 360"}, 'RAW .360') : null,
        h('span', {class:'sub'}, [fmtSize(v.size), when].filter(Boolean).join(' · '))),
      h('span')));
  }
  if(!j.folders.length && !j.videos.length)
    items.push(h('div', {class:'empty'}, 'No videos or folders here.'));
  el('pickList').replaceChildren(...items);
}

function closePicker(){ if(T) picker.hidden = true; }
el('pickClose').onclick = closePicker;
picker.addEventListener('click', e => { if(e.target === picker) closePicker(); });
el('openBtn').onclick = () => openPicker();

let picking = false;
async function pickVideo(v){
  if(picking) return;
  picking = true;
  pickStatus(`Loading ${v.name}… reading a long ride's telemetry takes a few seconds.`);
  for(const b of el('pickList').querySelectorAll('button')) b.disabled = true;
  try{
    const r = await fetch('api/open', {
      method:'POST',
      // The header is what proves to the server this came from its own page.
      headers:{'Content-Type':'application/json', 'X-Gmax-Viewer':'1'},
      body: JSON.stringify({path: v.path}),
    });
    const j = await r.json().catch(() => ({error: `HTTP ${r.status}`}));
    if(!r.ok) throw new Error(j.error || `HTTP ${r.status}`);
    picker.hidden = true;
    pickStatus('');
    await loadSession(j);
  }catch(e){
    pickStatus(`Could not open ${v.name}: ${e.message}`, true);
  }finally{
    picking = false;
    for(const b of el('pickList').querySelectorAll('button')) b.disabled = false;
  }
}

/* =====================================================================
   Help, keyboard
   ===================================================================== */
const help = el('help');
el('helpBtn').onclick = () => help.hidden = false;
el('helpClose').onclick = () => help.hidden = true;
help.addEventListener('click', e => { if(e.target === help) help.hidden = true; });

// A clicked button keeps focus, and space would then press it again rather
// than play.
document.addEventListener('click', e => {
  const b = e.target.closest('button');
  if(b && !b.closest('.modal')) b.blur();
});

/* keyboard: [ ] nudge by a frame, shift for a second, space plays */
addEventListener('keydown', e => {
  if(e.key === 'Escape'){
    if(!help.hidden){ help.hidden = true; return; }
    if(!picker.hidden){ closePicker(); return; }
  }
  if(!help.hidden || !picker.hidden) return;
  if(e.target.matches('input,select,textarea')) return;
  if(e.target.matches('button') && (e.code === 'Space' || e.key === 'Enter')) return;
  if(e.ctrlKey || e.metaKey || e.altKey) return;
  const big = e.shiftKey;
  const k = e.key.length === 1 ? e.key.toLowerCase() : e.key;
  const handled = () => e.preventDefault();
  switch(k){
    case '[': setOff(+(A.off - (big ? 1 : FRAME)).toFixed(4)); return handled();
    case ']': setOff(+(A.off + (big ? 1 : FRAME)).toFixed(4)); return handled();
    case '{': setOff(+(A.off - 1).toFixed(4)); return handled();
    case '}': setOff(+(A.off + 1).toFixed(4)); return handled();
    case 'ArrowLeft':  stepFrames(-(big ? 1 : FRAME)); return handled();
    case 'ArrowRight': stepFrames(big ? 1 : FRAME); return handled();
    case ' ': togglePlay(); return handled();
    case 'n': stepMoment(1); return handled();
    case 'p': stepMoment(-1); return handled();
    case 'i': markIn(); return handled();
    case 'o': markOut(); return handled();
    case 'x': clearClip(); return handled();
    case 'r': setMode(P.mode === 'rider' ? 'horizon' : 'rider'); return handled();
    case 'h': setHud(!P.hud); return handled();
    case 'f': toggleFullscreen(); return handled();
    case 's': setSide(!P.side); return handled();
    case 'm': toggleMute(); return handled();
    case 'b': openPicker(); return handled();
    case '?': help.hidden = false; return handled();
  }
});

/* =====================================================================
   Loading a video
   ===================================================================== */
function refresh(){ updateHUD(); drawOverview(); drawTrace(); drawMap(); markCurrentMoment(); }

function tick(){
  draw(); refresh();
  requestAnimationFrame(tick);
}

/* The caption in the settings pane, as text and <kbd> nodes only. A CSV
   source has no clip name (T.clip is null), so the telemetry file is named
   instead, or nothing. */
function renderNote(T, info){
  const note = el('note');
  note.replaceChildren();
  const text = s => note.append(document.createTextNode(s));
  const kbd = s => note.append(h('kbd', {}, s));
  const name = T.clip || info.telemetry;
  text((name ? `${name} — ` : '') +
    `${T.n} samples at ${Number(T.hz).toFixed(5)} Hz (${T.hz_note}); ` +
    `GPS fix ${T.gps_fix_pct}% of samples. ` +
    (T.video_dur_s && T.video_dur_s < T.dur_s - 1
      ? `Video covers the first ${T.video_dur_s.toFixed(0)} s of ` +
        `${T.dur_s.toFixed(0)} s of telemetry. `
      : '') +
    (T.lean_sign && T.lean_sign.confidence
      ? `Lean sign decided with ${T.lean_sign.confidence} confidence. ` : '') +
    `Lean, yaw rate and lateral g are signed so + is a right-hand turn. `);
  kbd('?'); text(' lists the keyboard shortcuts.');
}

/* Why the loaded .360 could not be stitched here, for the message. */
let lensWhy = null;

function showVideoError(){
  const c = vid.error ? vid.error.code : 0;
  const raw = /\.360$/i.test(INFO.video || '');
  msg.classList.remove('hide');
  msg.textContent =
    (c ? 'The browser refused to decode this video (media error ' + c + ')' +
         (LENS.on ? ', and playing a raw .360 still needs it for the clock and the sound' : '') +
         '.\n\n'
       : raw ? ''
       : 'The browser plays this file\'s sound but cannot decode its picture.\n\n') +
    (raw
      ? 'This is the camera\'s raw .360' +
        (c ? '' : ', and ' + (lensWhy ||
          'it is not laid out as two lens strips this page can stitch')) +
        '.\nStitch it instead:\n\n  gmax convert ' +
        shellWord(INFO.video) + ' --level\n\nand open the _equirect.mp4 it writes.'
      : 'Safari plays 10-bit HEVC; Chrome often will not.\n' +
        'Transcode a proxy and point the viewer at that:\n\n' +
        'ffmpeg -i INPUT.mp4 -vf scale=2560:1280 -c:v h264_videotoolbox \\\n' +
        '  -b:v 12M -pix_fmt yuv420p -c:a aac -movflags +faststart proxy.mp4');
}
vid.addEventListener('error', () => { if(vid.getAttribute('src')) showVideoError(); });
vid.addEventListener('loadeddata', () => {
  // A raw .360 is drawn from its two decoded lenses, and the element is only
  // the clock and the sound; it has nothing to say about the picture.
  if(LENS.on) return;
  // Chromium "plays" a file whose picture it cannot decode -- HEVC without
  // hardware support -- as sound alone, with no error, so a missing picture
  // has to be noticed here. A raw .360 that could not be set up for stitching
  // -- whether the page or the server turned it down -- would show its first
  // lens strip as if it were the sphere, so it is refused here too.
  if(!vid.videoWidth || INFO.lenses || /\.360$/i.test(INFO.video || '')){
    showVideoError(); return;
  }
  texReady = true; msg.classList.add('hide');
});
vid.addEventListener('loadedmetadata', () => { overviewDirty = true; renderMoments(); });
vid.addEventListener('timeupdate', () => {
  $dur.textContent = `${fmtShort(vid.currentTime)} / ${fmtShort(duration())}`;
});

let loadToken = 0;
async function loadSession(info){
  const token = ++loadToken;
  INFO = info || {};
  el('openBtn').disabled = !INFO.browse;
  el('videoName').textContent = INFO.path || INFO.video || '—';
  el('videoName').title = INFO.path || INFO.video || '';
  document.title = INFO.video ? `${INFO.video} — gmax viewer` : 'Ride telemetry viewer';

  // Whatever was playing goes, whether or not the new one loads.
  vid.pause();
  texReady = false;
  lensStop();
  // Why the server would not describe this .360's lenses, if it would not.
  lensWhy = INFO.lensesError || null;
  clearFrame();
  T = null; MOMENTS = []; momentsNote = ''; track = null;
  clearClip(); resetPeaks();
  msg.classList.remove('hide');

  if(INFO.session === null || INFO.session === undefined){
    vid.removeAttribute('src'); vid.load();
    msg.textContent = INFO.browse ? 'No video loaded.\nPress B, or Open…, to pick one.'
                                  : 'No video loaded.';
    renderMoments(); overviewDirty = true; mapDirty = true;
    if(INFO.browse) openPicker('');
    return;
  }

  msg.textContent = 'loading telemetry…';
  let t, m;
  try{
    const [tr, mr] = await Promise.all([fetch('telemetry.json'), fetch('moments.json')]);
    if(!tr.ok) throw new Error('HTTP ' + tr.status);
    t = await tr.json();
    m = mr.ok ? await mr.json().catch(() => null) : null;
  }catch(err){
    if(token === loadToken) msg.textContent = 'Could not load telemetry.json\n' + err.message;
    return;
  }
  if(token !== loadToken) return;      // another video was picked meanwhile

  T = t;
  FRAME = 1001/30000;
  if(INFO.fps > 0) FRAME = 1 / info.fps;
  loadAlign(); syncAlign();
  maxSpeed = robustMax(T.ch.speed || []);
  parseMoments(m);
  fillChannelSelects();
  renderMoments();
  buildTrack(); mapView.fitted = false; fitMap();
  el('mapEmpty').hidden = !!track;
  renderMapLegend();
  renderNote(T, INFO);
  overviewDirty = true;

  if(INFO.lenses){
    msg.textContent = 'reading the lenses…';
    const why = await lensStart(token);
    if(token !== loadToken) return;
    lensWhy = why;
  }

  msg.textContent = 'loading video…';
  vid.muted = true; $mute.textContent = '🔇';
  vid.src = 'video?s=' + encodeURIComponent(INFO.session);
}

async function boot(){
  if(!initGL()){
    msg.textContent = 'This browser has no WebGL, so the 360 view cannot render.';
    return;
  }
  loadView(); syncView();
  setMode(P.mode); setHud(P.hud); setSide(P.side); setTab(P.tab);
  setUnits(P.units); setWin(P.win);
  for(const c of el('mapColour').children) c.classList.toggle('on', c.dataset.c === P.mapColour);
  renderClip();

  let info;
  try{
    const r = await fetch('info.json');
    if(!r.ok) throw new Error('HTTP ' + r.status);
    info = await r.json();
  }catch(err){
    msg.textContent = 'Could not reach the viewer\n' + err.message;
    return;
  }
  addEventListener('resize', () => { overviewDirty = true; mapDirty = true; });
  tick();
  await loadSession(info);
}
boot();
