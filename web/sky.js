// 星图：一个按真实引力运行的小星系。太阳在中心；Claude、GPT、Gemini 是三颗行星，DeepSeek 是小行星。
// 位置不是按公式摆的，而是每一帧用万有引力一步步算出来的：行星绕太阳走椭圆、近快远慢，
// 三颗行星之间也互相拉扯，所以轨道会慢慢转向、时扁时圆；太阳也会被拉得轻轻晃。
// 球的大小看近 5 小时的调用次数（和质量无关）；光晕和光点只在真的有任务在跑时出现。
// 太阳和星球用显卡着色器画（日面翻滚、日冕、纹理、明暗面、光环），线条和文字用普通画布画，再叠在一起。
// full 是面板用的整屏版本，带名字、刻度，可以拖动；另一种是首页背后的安静版本。两处共用同一个星系。
export const IDS = ["claude", "gpt", "gemini", "deepseek"];

// —— 引力 —— 单位：G = 1，太阳质量 = 1，最内侧行星的半长轴 = 1（转一圈是 2π）。轨道面大致是 x-z 平面，y 朝上。
const DEG = Math.PI / 180, TAU = Math.PI * 2, STEP = 0.01, LAP = 22; // LAP：最内侧行星转一圈要几秒
// 行星质量取太阳的千分之一左右（木星那个量级）。这组数用同样的算法试算过 10 万圈，轨道一直稳定；
// 质量再大两三倍、或者挨得再近，几千圈内就会有行星被甩出去，这正是三体问题的麻烦之处。
// 小行星质量太小，当作 0：不拉别人，自己也只算太阳的引力，所以它走的是一条严格的椭圆。
export const SETUP = [
  { m: 1 },
  { m: 0.001, a: 1.0, e: 0.06, inc: 4 * DEG, node: 0.3, peri: 1.1, M: 0.2 },
  { m: 0.0015, a: 1.6, e: 0.07, inc: 8 * DEG, node: 2.2, peri: 4.0, M: 2.6 },
  { m: 0.001, a: 2.6, e: 0.05, inc: 5 * DEG, node: 4.4, peri: 0.4, M: 1.4 },
  { m: 0, a: 2.05, e: 0.4, inc: 22 * DEG, node: 1.2, peri: 2.9, M: 1.0 },
  // 后来加入的成员（千问、智谱……）：也当作质量为 0 的小天体。它们不拉别人，三颗行星的轨道和原来一模一样，不会被搅乱；
  // 自己只受太阳的引力，走的是严格的椭圆，永远不会被甩出去。四条轨道留给四位，各在不同的远近和倾角上，免得叠在一起。
  { m: 0, a: 2.3, e: 0.12, inc: 13 * DEG, node: 3.4, peri: 1.9, M: 4.2 },
  { m: 0, a: 1.3, e: 0.14, inc: 15 * DEG, node: 5.3, peri: 3.1, M: 0.7 },
  { m: 0, a: 1.9, e: 0.2, inc: 19 * DEG, node: 0.2, peri: 5.0, M: 3.0 },
  { m: 0, a: 2.8, e: 0.05, inc: 10 * DEG, node: 2.9, peri: 2.2, M: 5.5 },
];
// 后来加入的成员各占哪一条轨道。没列在这里的，按先后占剩下的。
const SLOTS = { qwen: 5, glm: 6, kimi: 7 };
const EDGE = 3.0; // 画面要装下的最远距离
// 长相：半径（以最内侧轨道的半长轴为 1）、自转轴倾角和朝向、自转快慢（每个时间单位转多少弧度）。
// 自转各不相同：气态的那颗最快，太阳最慢。style：0 岩石，1 气态带光环，2 海洋。
const LOOK = [
  { size: 0.34, tilt: 7, lean: 0.4, spin: 0.42 },
  { size: 0.16, tilt: 25, lean: 1.0, spin: 2.3, style: 0 },
  { size: 0.195, tilt: 27, lean: 2.6, spin: 4.1, style: 1 },
  { size: 0.18, tilt: 23, lean: 4.4, spin: 1.5, style: 2 },
  { size: 0.07, tilt: 0, lean: 0, spin: 1.2 },
  // 后来加入的成员：比三颗行星小一圈的小行星体
  { size: 0.12, tilt: 18, lean: 3.3, spin: 1.9, style: 2 },
  { size: 0.115, tilt: 31, lean: 5.2, spin: 2.7, style: 0 },
  { size: 0.12, tilt: 12, lean: 1.6, spin: 1.3, style: 2 },
  { size: 0.115, tilt: 24, lean: 0.7, spin: 2.2, style: 0 },
].map((x) => ({ ...x, axis: [Math.sin(x.tilt * DEG) * Math.cos(x.lean), Math.cos(x.tilt * DEG), Math.sin(x.tilt * DEG) * Math.sin(x.lean)] }));

// 轨道六要素 → 位置和速度。先解开普勒方程求出此刻走到椭圆的哪里。
function fromElements({ a, e, inc, node, peri, M }, mu) {
  let E = M;
  for (let i = 0; i < 12; i++) E -= (E - e * Math.sin(E) - M) / (1 - e * Math.cos(E));
  const b = Math.sqrt(1 - e * e), n = Math.sqrt(mu / (a * a * a)), d = 1 - e * Math.cos(E);
  const turn = (x, z) => {
    const x1 = x * Math.cos(peri) - z * Math.sin(peri), z1 = x * Math.sin(peri) + z * Math.cos(peri), z2 = z1 * Math.cos(inc);
    return [x1 * Math.cos(node) - z2 * Math.sin(node), z1 * Math.sin(inc), x1 * Math.sin(node) + z2 * Math.cos(node)];
  };
  return { r: turn(a * (Math.cos(E) - e), a * b * Math.sin(E)), v: turn((-a * n * Math.sin(E)) / d, (a * n * b * Math.cos(E)) / d) };
}
// 位置和速度 → 此刻所在的椭圆：半长轴、偏心率，以及椭圆面内的两条轴（p 指向近日点）。
export function toElements(r, v, mu) {
  const d = Math.hypot(...r), v2 = v[0] * v[0] + v[1] * v[1] + v[2] * v[2], rv = r[0] * v[0] + r[1] * v[1] + r[2] * v[2];
  const ev = r.map((x, i) => ((v2 - mu / d) * x - rv * v[i]) / mu), e = Math.hypot(...ev);
  const h = [r[1] * v[2] - r[2] * v[1], r[2] * v[0] - r[0] * v[2], r[0] * v[1] - r[1] * v[0]], hn = Math.hypot(...h);
  const p = e > 1e-6 ? ev.map((x) => x / e) : r.map((x) => x / d);
  return { a: 1 / (2 / d - v2 / mu), e, p, q: [h[1] * p[2] - h[2] * p[1], h[2] * p[0] - h[0] * p[2], h[0] * p[1] - h[1] * p[0]].map((x) => x / hn) };
}
function pull(s) {
  const n = s.r.length, acc = s.r.map(() => [0, 0, 0]);
  for (let i = 0; i < n; i++) for (let j = 0; j < n; j++) {
    if (i === j || !s.m[j] || (!s.m[i] && j)) continue;
    const dx = s.r[j][0] - s.r[i][0], dy = s.r[j][1] - s.r[i][1], dz = s.r[j][2] - s.r[i][2], d2 = dx * dx + dy * dy + dz * dz + 1e-6, k = s.m[j] / (d2 * Math.sqrt(d2));
    acc[i][0] += dx * k; acc[i][1] += dy * k; acc[i][2] += dz * k;
  }
  return acc;
}
export function system(setup = SETUP) {
  const s = { m: setup.map((b) => b.m), r: [], v: [], acc: [], t: 0 };
  setup.forEach((b, i) => { const at = i ? fromElements(b, 1 + b.m) : { r: [0, 0, 0], v: [0, 0, 0] }; s.r.push(at.r); s.v.push(at.v); });
  const total = s.m.reduce((x, y) => x + y, 0); // 换到质心不动的参考系
  for (let k = 0; k < 3; k++) {
    const cr = s.r.reduce((x, r, i) => x + r[k] * s.m[i], 0) / total, cv = s.v.reduce((x, v, i) => x + v[k] * s.m[i], 0) / total;
    for (let i = 0; i < s.r.length; i++) { s.r[i][k] -= cr; s.v[i][k] -= cv; }
  }
  s.acc = pull(s);
  return s;
}
// 蛙跳法：每一步先推半步速度、走一步位置、再推半步速度。长时间跑下来能量不会越积越偏。
export function step(s, h = STEP) {
  const n = s.r.length;
  for (let i = 0; i < n; i++) for (let k = 0; k < 3; k++) { s.v[i][k] += s.acc[i][k] * h * 0.5; s.r[i][k] += s.v[i][k] * h; }
  s.acc = pull(s);
  for (let i = 0; i < n; i++) for (let k = 0; k < 3; k++) s.v[i][k] += s.acc[i][k] * h * 0.5;
  s.t += h;
}

// 首页和面板看的是同一个星系：谁在画，谁就按真实时间往前推。
let sim = system(), tails = SETUP.map(() => []), steps = 0, clock = 0, owed = 0, pace = 1;
const EVERY = SETUP.map((b) => (b.a ? Math.max(2, Math.round((TAU * b.a ** 1.5 * 0.3) / 40 / STEP)) : 0)); // 尾迹留三成圈
function advance(t, busy) {
  const dt = Math.max(0, Math.min(0.1, (t - clock) / 1000));
  clock = t; pace += ((busy ? 1.8 : 1) - pace) * Math.min(1, dt * 2); // 有任务时转得快一些，慢慢加速
  for (owed += (dt * pace * TAU) / LAP; owed >= STEP; owed -= STEP) {
    step(sim); steps++;
    for (let i = 1; i < tails.length; i++) if (steps % EVERY[i] === 0) { tails[i].push([...sim.r[i]]); if (tails[i].length > 40) tails[i].shift(); }
    // 保险：万一真有谁被甩出去了，就从头再来。按现在的参数不该发生。
    if (steps % 500 === 0 && sim.r.some((r, i) => i && !(Math.hypot(r[0] - sim.r[0][0], r[1] - sim.r[0][1], r[2] - sim.r[0][2]) < EDGE * 1.6))) { sim = system(); tails = SETUP.map(() => []); }
  }
}

// —— 显卡画的部分 —— 每个天体是一张正对镜头的方片，片上每个像素由着色器算出颜色。
// 输出都是“预乘透明度”的颜色，这样叠到深色或浅色背景上都对。
const NOISE = `
precision highp float;
varying vec2 uv;
uniform float u_t, u_busy, u_spin;
uniform vec3 u_axis, u_light, u_color;
float hash(vec3 p) { p = fract(p * .3183099 + .1); p *= 17.; return fract(p.x * p.y * p.z * (p.x + p.y + p.z)); }
float noise(vec3 x) {
  vec3 i = floor(x), f = fract(x); f = f * f * (3. - 2. * f);
  return mix(mix(mix(hash(i), hash(i + vec3(1, 0, 0)), f.x), mix(hash(i + vec3(0, 1, 0)), hash(i + vec3(1, 1, 0)), f.x), f.y),
             mix(mix(hash(i + vec3(0, 0, 1)), hash(i + vec3(1, 0, 1)), f.x), mix(hash(i + vec3(0, 1, 1)), hash(i + vec3(1, 1, 1)), f.x), f.y), f.z);
}
float fbm(vec3 p) { float a = .5, s = 0.; for (int i = 0; i < 5; i++) { s += a * noise(p); p = p * 2.02 + vec3(1.7, 9.2, 3.1); a *= .5; } return s; }
vec3 turn(vec3 p, vec3 k, float a) { return p * cos(a) + cross(k, p) * sin(a) + k * dot(k, p) * (1. - cos(a)); } // 绕自转轴转
`;
const QUAD = `
attribute vec2 a;
uniform vec2 u_res, u_at; uniform float u_half, u_ext;
varying vec2 uv;
void main() { uv = a * u_ext; vec2 p = u_at + a * u_half; gl_Position = vec4(p.x / u_res.x * 2. - 1., 1. - p.y / u_res.y * 2., 0., 1.); }`;
// 太阳：两层翻滚的对流纹理跟着自转走，暗处是黑子，边缘变暗；圆面外是随角度明暗不一、缓缓流动的日冕。
// 中间这颗是星枢自己，颜色照星枢娘的立绘：青色为主，最亮的地方泛金。四颗绕着它转的星各用各家立绘的主色（见 style.css 里的 --claude 等）。
const SUN_FS = NOISE + `
void main() {
  float d = length(uv), ang = atan(uv.y, uv.x), out_ = max(d - 1., 0.);
  float fall = exp(-out_ * (1.9 - .45 * u_busy));
  float wide = fbm(vec3(cos(ang) * 2.2, sin(ang) * 2.2, u_t * .07 + d * .5)), fine = fbm(vec3(cos(ang) * 6.5, sin(ang) * 6.5, u_t * .16 - d * 1.3));
  float cor = clamp(fall * (.3 + 1.7 * wide * wide + 1.1 * fine * fine * fall), 0., 1.) * smoothstep(3.3, 1.5, d);
  vec3 col = mix(vec3(.04, .56, .62), vec3(.78, 1., .92), clamp(fall * (.45 + wide), 0., 1.)) * cor; float al = cor;
  if (d < 1.) {
    vec3 n = vec3(uv, sqrt(1. - d * d)), p = turn(n, u_axis, -u_spin);
    float big = fbm(p * 3.1 + vec3(0., u_t * .05, 0.)), small = fbm(p * 9. + vec3(u_t * .11, 0., -u_t * .09)), v = big * .62 + small * .5;
    vec3 s = mix(vec3(.01, .2, .25), vec3(.05, .6, .62), smoothstep(.3, .52, v));
    s = mix(s, vec3(.5, .93, .86), smoothstep(.5, .68, v)); s = mix(s, vec3(1., .95, .72), smoothstep(.66, .84, v));
    s *= 1. - .75 * smoothstep(.33, .25, fbm(p * 2.2 + 7.));
    s *= .5 + .78 * pow(n.z, .5);
    float edge = smoothstep(1., .965, d); col = mix(col, min(s * 1.12, vec3(1.)), edge); al = mix(al, 1., edge);
  }
  gl_FragColor = vec4(col, al);
}`;
// 行星：按自转后的位置取纹理，朝太阳的一面亮、背面暗，边缘有一圈大气的光。气态那颗带光环，光环上有行星的影子。
const PLANET_FS = NOISE + `
uniform float u_style, u_dim;
void main() {
  float d = length(uv), glow = min(1., exp(-max(d - 1., 0.) * 5.5) * (.3 + u_busy * .55 * (.75 + .25 * sin(u_t * 4.))));
  glow *= .45 + .55 * max(dot(uv / max(d, .001), u_light.xy), u_busy);
  vec3 col = u_color * glow; float al = glow;
  if (d < 1.) {
    vec3 n = vec3(uv, sqrt(1. - d * d)), p = turn(n, u_axis, -u_spin), alb; float lat = dot(p, u_axis);
    if (u_style < .5) {
      float v = fbm(p * 2.6 + 3.), w = fbm(p * 7. + 11.);
      alb = mix(u_color * .42, u_color * 1.05, smoothstep(.32, .62, v)) * (.78 + .44 * w);
      alb = mix(alb, vec3(.96, .94, .9), .85 * smoothstep(.88, .96, abs(lat) + (w - .5) * .2));
    } else if (u_style < 1.5) {
      float band = sin(lat * 11. + fbm(p * 2.4 + 5.) * 3.2);
      alb = mix(u_color * .48, mix(u_color, vec3(1.), .38), band * .5 + .5) * (.84 + .32 * fbm(vec3(p.x * 6., lat * 22., p.z * 6.)));
    } else {
      float land = smoothstep(.5, .58, fbm(p * 2.3 + 9.)), cloud = smoothstep(.52, .7, fbm(p * 3.6 + vec3(0., u_t * .015, 4.)));
      alb = mix(mix(u_color * .72, mix(u_color, vec3(.8, .95, .85), .55) * .85, land), vec3(1.), cloud * .75);
    }
    float diff = smoothstep(-.12, .55, dot(n, u_light));
    vec3 s = alb * (.36 + .9 * diff) + u_color * pow(1. - n.z, 2.5) * (.4 + .6 * diff); // 背光面留三成多亮度，不然认不出是谁
    if (u_style > 1.5) s += pow(max(reflect(-u_light, n).z, 0.), 40.) * .5 * diff;
    float edge = smoothstep(1., .955, d); col = mix(col, min(s, vec3(1.)), edge); al = mix(al, 1., edge);
  }
  if (u_style > .5 && u_style < 1.5) {
    float az = abs(u_axis.z) < .07 ? .07 : u_axis.z, z = -(u_axis.x * uv.x + u_axis.y * uv.y) / az, rho = length(vec3(uv, z));
    float ring = smoothstep(1.34, 1.42, rho) * smoothstep(2.3, 2.2, rho) * (.55 + .45 * smoothstep(-.4, .4, sin(rho * 31.))) * (1. - .85 * smoothstep(.05, .0, abs(rho - 1.93)));
    vec3 q = vec3(uv, z); float along = dot(q, u_light), shade = along < 0. && length(q - u_light * along) < 1. ? .22 : 1.;
    ring *= (z < 0. && d < 1.) ? 0. : .62;
    col = col * (1. - ring) + mix(u_color, vec3(1., .96, .88), .55) * shade * ring; al = al * (1. - ring) + ring;
  }
  float grey = dot(col, vec3(.3, .5, .2)), keep = 1. - u_dim * .55;
  gl_FragColor = vec4(mix(col, vec3(grey), u_dim * .8) * keep, al * keep);
}`;
// 小行星：轮廓坑坑洼洼的一块石头，自己翻滚。
const ROCK_FS = NOISE + `
uniform float u_dim;
void main() {
  float d = length(uv), ang = atan(uv.y, uv.x) + u_spin, rim = .62 + .42 * fbm(vec3(cos(ang) * 1.3, sin(ang) * 1.3, 2.));
  float glow = min(1., exp(-max(d - rim, 0.) * 4.5) * (.34 + u_busy * .5 * (.75 + .25 * sin(u_t * 4.))));
  vec3 col = u_color * glow; float al = glow;
  if (d < rim) {
    vec2 q = vec2(uv.x * cos(u_spin) + uv.y * sin(u_spin), uv.y * cos(u_spin) - uv.x * sin(u_spin)); float h = d / rim;
    vec3 n = normalize(vec3(uv / rim, sqrt(1. - h * h)) + vec3(fbm(vec3(q * 3.5, 1.)) - .5, fbm(vec3(q * 3.5, 5.)) - .5, 0.) * .9);
    vec3 s = mix(vec3(.62, .58, .64), u_color, .5) * (.6 + .8 * fbm(vec3(q * 5., 3.))) * (.4 + .9 * smoothstep(-.1, .6, dot(n, u_light)));
    float edge = smoothstep(rim, rim - .07, d); col = mix(col, min(s, vec3(1.)), edge); al = mix(al, 1., edge);
  }
  float keep = 1. - u_dim * .55; gl_FragColor = vec4(col * keep, al * keep);
}`;
// 光点：太阳喷出的粒子和小行星带的碎石，都是一个个柔边的小圆点。
const DOT_VS = `attribute vec3 a_p; attribute vec4 a_c; uniform vec2 u_res; varying vec4 c;
void main() { c = a_c; gl_PointSize = a_p.z; gl_Position = vec4(a_p.x / u_res.x * 2. - 1., 1. - a_p.y / u_res.y * 2., 0., 1.); }`;
const DOT_FS = `precision mediump float; varying vec4 c; void main() { gl_FragColor = c * smoothstep(.5, .1, length(gl_PointCoord - .5)); }`;

function layer() {
  const cv = document.createElement("canvas"), gl = cv.getContext("webgl", { premultipliedAlpha: true, antialias: false, depth: false });
  if (!gl) return null;
  const make = (vs, fs, attrs) => {
    const p = gl.createProgram();
    for (const [type, src] of [[gl.VERTEX_SHADER, vs], [gl.FRAGMENT_SHADER, fs]]) {
      const s = gl.createShader(type); gl.shaderSource(s, src); gl.compileShader(s);
      if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) { console.warn("星图着色器没编译过：", gl.getShaderInfoLog(s)); return null; }
      gl.attachShader(p, s);
    }
    attrs.forEach((n, i) => gl.bindAttribLocation(p, i, n)); gl.linkProgram(p);
    return gl.getProgramParameter(p, gl.LINK_STATUS) ? { p, u: {} } : null;
  };
  const progs = { sun: make(QUAD, SUN_FS, ["a"]), planet: make(QUAD, PLANET_FS, ["a"]), rock: make(QUAD, ROCK_FS, ["a"]), dots: make(DOT_VS, DOT_FS, ["a_p", "a_c"]) };
  if (Object.values(progs).some((x) => !x)) return null;
  const corners = gl.createBuffer(), loose = gl.createBuffer(); gl.bindBuffer(gl.ARRAY_BUFFER, corners); gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
  const use = (g, uni) => {
    gl.useProgram(g.p);
    for (const [k, x] of Object.entries({ u_res: [cv.width, cv.height], ...uni })) { const at = (g.u[k] ??= gl.getUniformLocation(g.p, k)); typeof x === "number" ? gl.uniform1f(at, x) : x.length === 2 ? gl.uniform2fv(at, x) : gl.uniform3fv(at, x); }
  };
  const me = { canvas: cv, lost: false,
    begin(w, h) { if (cv.width !== w || cv.height !== h) { cv.width = w; cv.height = h; } gl.viewport(0, 0, w, h); gl.clearColor(0, 0, 0, 0); gl.clear(gl.COLOR_BUFFER_BIT); gl.enable(gl.BLEND); gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA); },
    // ext：方片比天体本身大多少倍，留给光晕、日冕和光环
    quad(name, x, y, r, ext, uni) { use(progs[name], { u_at: [x, y], u_half: r * ext, u_ext: ext, ...uni }); gl.bindBuffer(gl.ARRAY_BUFFER, corners); gl.enableVertexAttribArray(0); gl.disableVertexAttribArray(1); gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0); gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4); },
    // 每个点 7 个数：x、y、直径，和预乘过的红绿蓝、透明度
    dots(list, n) { if (!n) return; use(progs.dots, {}); gl.bindBuffer(gl.ARRAY_BUFFER, loose); gl.bufferData(gl.ARRAY_BUFFER, list.subarray(0, n * 7), gl.DYNAMIC_DRAW); gl.enableVertexAttribArray(0); gl.enableVertexAttribArray(1); gl.vertexAttribPointer(0, 3, gl.FLOAT, false, 28, 0); gl.vertexAttribPointer(1, 4, gl.FLOAT, false, 28, 12); gl.drawArrays(gl.POINTS, 0, n); } };
  cv.addEventListener("webglcontextlost", (e) => { e.preventDefault(); me.lost = true; }); // 显卡不干了就退回普通画法
  return me;
}

const SUN = "#35c2c4", LUMPS = [1, 0.76, 0.96, 0.7, 1.06, 0.8, 0.92, 0.72];
// pick：点中一颗星时叫它，告诉它是谁、在屏幕上哪里、多大（只在面板的大星图里用）。
export function sky(canvas, { full, pick }) {
  const ctx = canvas.getContext("2d"), still = matchMedia("(prefers-reduced-motion: reduce)"), gpu = layer();
  let data = { bodies: [], live: [], says: {} }, yaw = 0.5, tilt = full ? 0.5 : 0.46, zoom = 1, auto = true, timer = 0, last = 0, drag = null, seed = 7, spots = [];
  // 整个星系画在哪、多大：x、y 是中心在画布上的位置（0 到 1），k 是缩放。平时在正中；面板打开“配置”时挪到左边让出地方（见返回值上的 aim）。
  let view = { x: 0.5, y: full ? 0.43 : 0.19, k: 1 }, goal = { ...view }, marked = null;
  const wasOn = new Map(), lit = new Map(); // 上一帧各家亮没亮；谁是刚刚亮起来的、什么时候（亮起来的那一下要闪一圈光）
  const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
  const stars = Array.from({ length: full ? 420 : 170 }, () => ({ a: rnd() * 6.283, y: rnd() * 2 - 1, s: 0.4 + rnd() * 1.1, o: 0.15 + rnd() * 0.65, f: 0.4 + rnd() * 1.6, p: rnd() * 6.283 }));
  // 太阳喷出的粒子：七成一直往外飘（太阳风），三成升起来又落回去（日珥）。每颗的方向、寿命、能飘多远都不一样。
  const sparks = Array.from({ length: full ? 760 : 480 }, () => { const y = rnd() * 2 - 1, a = rnd() * TAU, h = Math.sqrt(1 - y * y), b = rnd() * TAU; return { dir: [h * Math.cos(a), y, h * Math.sin(a)], side: [Math.cos(b), Math.sin(b) * 0.6, Math.sin(b + 1)], life: 2.4 + rnd() * 4.2, off: rnd(), loop: rnd() < 0.3, reach: 0.5 + rnd() * 1.5, size: 0.8 + rnd() * rnd() * 2.6 }; });
  // 小行星带：两条行星轨道之间的一圈碎石，各走各的椭圆，离太阳近的转得快。
  const belt = Array.from({ length: full ? 240 : 150 }, () => ({ a: 1.98 + rnd() * 0.26, e: rnd() * 0.07, inc: (rnd() - 0.5) * 9 * DEG, node: rnd() * TAU, peri: rnd() * TAU, M: rnd() * TAU, size: 1 + rnd() * 1.5, o: 0.16 + rnd() * 0.42 }));
  const dots = new Float32Array((sparks.length + belt.length) * 7);
  const mix = (c, to, p) => `color-mix(in srgb, ${c} ${100 - p}%, ${to})`;
  // 同一个颜色只改透明度。光晕要淡出到“同色的全透明”，淡出到 transparent 会在浅色背景上发灰。
  const rgb = (c) => { const n = parseInt(c.slice(1), 16); return /^#[0-9a-f]{6}$/i.test(c) ? [(n >> 16) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255] : [0.6, 0.65, 0.75]; };
  const fade = (c, a) => `rgba(${rgb(c).map((x) => Math.round(x * 255))},${a})`;

  function draw(t = 0) {
    const css = getComputedStyle(canvas), v = (n) => css.getPropertyValue(n).trim(), w = canvas.clientWidth, H = canvas.clientHeight, dpr = devicePixelRatio || 1;
    if (!w || !H) return;
    for (const key of ["x", "y", "k"]) view[key] = still.matches || Math.abs(goal[key] - view[key]) < 0.0005 ? goal[key] : view[key] + (goal[key] - view[key]) * 0.16; // 挪位置时滑过去，不是跳过去
    if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(H * dpr)) { canvas.width = Math.round(w * dpr); canvas.height = Math.round(H * dpr); }
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0); ctx.clearRect(0, 0, w, H);
    // 面板宽屏时两侧各有一列卡片（H > 400 就是宽屏布局）：最外圈的轨道刚好到卡片边上，刻度盘从卡片后面穿过去
    const ink = v("--ink"), line = v("--line"), cx = w * view.x, cy = H * view.y, R = (full ? Math.min(H > 400 ? (w - 520) / 2 : w * 0.4, H * 0.5) : Math.min(w * 0.3, H * 0.34, 280)) * view.k, U = (R / EDGE) * zoom, F = R * 3.4;
    const cyaw = Math.cos(yaw), syaw = Math.sin(yaw), ct = Math.cos(tilt), st = Math.sin(tilt), secs = (t / 1000) % 3600;
    // 镜头：先绕竖轴转 yaw，再低头 tilt。得到的三个数是：往右、往下、朝镜头（越大越近）。
    const look = (p) => { const x = p[0] * cyaw - p[2] * syaw, z = p[0] * syaw + p[2] * cyaw; return [x, z * st - p[1] * ct, z * ct + p[1] * st]; };
    const put = (p) => { const c = look(p).map((x) => x * U), k = F / (F - c[2]); return { x: cx + c[0] * k, y: cy + c[1] * k, k, d: c[2], c }; };
    const path = (pts) => { ctx.beginPath(); pts.forEach((p, i) => (i ? ctx.lineTo(p.x, p.y) : ctx.moveTo(p.x, p.y))); };

    for (const s of stars) { const a = s.a + yaw * 0.12; ctx.globalAlpha = s.o * (full ? 1 : 0.6) * (still.matches ? 1 : 0.72 + 0.28 * Math.sin((t / 1000) * s.f + s.p)); ctx.fillStyle = ink; ctx.fillRect((((a / 6.283) % 1) + 1) % 1 * w, ((s.y + 1) / 2) * H, s.s, s.s); }
    if (full) { // 黄道面上的刻度盘，帮眼睛认出哪里是“平”的
      ctx.strokeStyle = line; ctx.lineWidth = 1; ctx.globalAlpha = 0.9; path(Array.from({ length: 121 }, (_, i) => put([Math.cos(i / 120 * 6.283) * EDGE * 1.08, 0, Math.sin(i / 120 * 6.283) * EDGE * 1.08]))); ctx.stroke();
      ctx.beginPath(); for (let i = 0; i < 72; i++) { const a = (i / 72) * 6.283, r = EDGE * 1.08, q = r * (i % 6 ? 1.02 : 1.05), m = put([Math.cos(a) * r, 0, Math.sin(a) * r]), n = put([Math.cos(a) * q, 0, Math.sin(a) * q]); ctx.moveTo(m.x, m.y); ctx.lineTo(n.x, n.y); } ctx.stroke();
    }

    const sun = sim.r[0], ps = put(sun), busyAny = data.live.length > 0, most = Math.max(1, ...data.bodies.map((b) => b.calls_5h || 0)), rs = LOOK[0].size * U * ps.k;
    const others = data.bodies.filter((b) => b.id !== "deepseek"), planets = others.slice(0, 3), rock = data.bodies.find((b) => b.id === "deepseek");
    // 第四位起是后来加入的成员：各占一条留好的轨道（见 SLOTS），占满了的就不画
    const free = [5, 6, 7, 8].filter((i) => !others.slice(3).some((b) => SLOTS[b.id] === i));
    const extras = others.slice(3).map((b) => [b, SLOTS[b.id] ?? free.shift()]).filter(([, i]) => i);
    const at = [...planets.map((b, n) => [b, n + 1]), ...(rock ? [[rock, 4]] : []), ...extras].map(([b, i]) => {
      const p = put(sim.r[i]), to = [ps.c[0] - p.c[0], ps.c[1] - p.c[1], ps.c[2] - p.c[2]], len = Math.hypot(...to) || 1; // 从它指向太阳的方向，用来算哪一面被照亮
      return { b, i, p, c: v(`--${b.id}`), light: to.map((x) => x / len), lit: 0.5 + (0.5 * to[2]) / len, on: b.state === "ready", busy: data.live.some((x) => x.body === b.id),
        r: LOOK[i].size * (i === 4 ? 1 : 0.82 + 0.36 * Math.sqrt((b.calls_5h || 0) / most)) * U * p.k };
    });

    // 记下每颗星此刻画在哪里、多大，点击时好认出点的是谁。pad 是连光晕、光环一起算要多大一圈。
    spots = [{ id: "host", x: ps.x, y: ps.y, r: rs, d: ps.d, c: SUN, pad: 1.9 }, ...at.map((x) => ({ id: x.b.id, x: x.p.x, y: x.p.y, r: x.r, d: x.p.d, c: x.c, pad: x.i === 4 ? 1.7 : LOOK[x.i].style === 1 ? 2.4 : 1.45 }))];
    // 此刻的椭圆轨道（由当前位置和速度反推），和刚走过的一段尾迹
    for (const x of at) {
      const el = toElements(sim.r[x.i].map((n, k) => n - sun[k]), sim.v[x.i].map((n, k) => n - sim.v[0][k]), 1 + sim.m[x.i]), b = el.a * Math.sqrt(1 - el.e * el.e);
      path(Array.from({ length: 97 }, (_, n) => { const E = (n / 96) * 6.283, m = el.a * (Math.cos(E) - el.e), q = b * Math.sin(E); return put(sun.map((s, k) => s + m * el.p[k] + q * el.q[k])); }));
      ctx.strokeStyle = x.c; ctx.lineWidth = 1; ctx.globalAlpha = (full ? 0.34 : 0.26) * (x.on ? 1 : 0.5); ctx.setLineDash(x.i >= 4 ? [3, 5] : []); ctx.stroke(); ctx.setLineDash([]); // 小天体的轨道画成虚线，和三颗行星的分开
      const tail = [...tails[x.i].map(put), x.p]; ctx.lineCap = "round";
      for (let n = 1; n < tail.length; n++) { ctx.globalAlpha = (n / tail.length) ** 1.6 * 0.9 * (x.on ? 1 : 0.4); ctx.lineWidth = (0.6 + (2.4 * n) / tail.length) * (full ? 1 : 0.85); ctx.beginPath(); ctx.moveTo(tail[n - 1].x, tail[n - 1].y); ctx.lineTo(tail[n].x, tail[n].y); ctx.stroke(); }
      if (full && Math.abs(sim.r[x.i][1]) > 0.04) { // 离开黄道面时，拉一根线落到面上，看得出高低
        const foot = put([sim.r[x.i][0], 0, sim.r[x.i][2]]); ctx.globalAlpha = 0.35; ctx.lineWidth = 1; ctx.setLineDash([2, 4]); ctx.beginPath(); ctx.moveTo(x.p.x, x.p.y); ctx.lineTo(foot.x, foot.y); ctx.stroke(); ctx.setLineDash([]);
        ctx.fillStyle = x.c; ctx.beginPath(); ctx.arc(foot.x, foot.y, 1.6, 0, 7); ctx.fill();
      }
    }
    ctx.globalAlpha = 1;

    const turned = (i) => (sim.t * LOOK[i].spin) % TAU, g = gpu && !gpu.lost ? gpu : null;
    if (g) {
      g.begin(canvas.width, canvas.height);
      let n = 0; const dot = (x, y, size, c, a) => { dots.set([x * dpr, y * dpr, size * dpr, c[0] * a, c[1] * a, c[2] * a, a], n++ * 7); };
      const dust = rgb(ink);
      for (const b of belt) { const p = put(fromElements({ ...b, M: b.M + sim.t * b.a ** -1.5 }, 1).r.map((x, k) => x + sun[k])); dot(p.x, p.y, b.size * p.k * (full ? 1.15 : 1), dust, b.o * (full ? 1 : 0.75)); }
      g.dots(dots, n);
      const order = [{ d: ps.d, go() {
        g.quad("sun", ps.x * dpr, ps.y * dpr, rs * dpr, 3.3, { u_t: secs, u_busy: busyAny ? 1 : 0, u_spin: turned(0), u_axis: look(LOOK[0].axis) });
        n = 0;
        for (const s of sparks) {
          const ph = (secs / s.life + s.off) % 1, dir = s.loop ? s.dir.map((x, k) => x + s.side[k] * (ph - 0.5) * 0.8) : s.dir, len = Math.hypot(...dir), c = look(dir.map((x) => x / len));
          const far = s.loop ? 1.02 + Math.sin(ph * Math.PI) * s.reach * 0.42 : 1.02 + ph * s.reach * (busyAny ? 1.35 : 1), a = (s.loop ? Math.sin(ph * Math.PI) : Math.min(1, ph * 9) * (1 - ph) ** 1.7) * (busyAny ? 1 : 0.82);
          if (c[2] < 0 && Math.hypot(c[0], c[1]) * far < 1) continue; // 转到太阳背面去了，被挡住
          const hot = s.loop ? 0.75 : 1 - ph; dot(ps.x + c[0] * rs * far, ps.y + c[1] * rs * far, s.size * Math.max(0.7, rs / 26), [0.2 + 0.8 * hot * hot, 0.72 + 0.26 * hot, 0.7 - 0.05 * hot], a); // 刚喷出来时泛金，飞远了变青
        }
        g.dots(dots, n);
      } }, ...at.map((x) => ({ d: x.p.d, go() {
        const uni = { u_t: secs, u_busy: x.busy ? 1 : 0, u_spin: turned(x.i), u_axis: look(LOOK[x.i].axis), u_light: x.light, u_color: rgb(x.c), u_dim: x.on ? 0 : 1 };
        x.i === 4 ? g.quad("rock", x.p.x * dpr, x.p.y * dpr, x.r * dpr, 2.2, uni) : g.quad("planet", x.p.x * dpr, x.p.y * dpr, x.r * dpr, LOOK[x.i].style === 1 ? 2.5 : 1.9, { ...uni, u_style: LOOK[x.i].style });
      } }))];
      for (const x of order.sort((m, k) => m.d - k.d)) x.go();
      ctx.drawImage(g.canvas, 0, 0, w, H);
    } else flat(t, ps, rs, at, busyAny);

    for (const x of at) { // 太阳把活派给谁，光点就流向谁
      if (!x.busy) continue;
      ctx.strokeStyle = ctx.fillStyle = x.c; ctx.globalAlpha = 0.35; ctx.lineWidth = 1.2; ctx.beginPath(); ctx.moveTo(ps.x, ps.y); ctx.lineTo(x.p.x, x.p.y); ctx.stroke();
      for (let n = 0; n < 5; n++) { const u = still.matches ? (n + 1) / 6 : (t / 1500 + n / 5) % 1, q = put(sun.map((s, k) => s + (sim.r[x.i][k] - s) * u)); ctx.globalAlpha = Math.sin(u * Math.PI) * 0.9 + 0.1; ctx.beginPath(); ctx.arc(q.x, q.y, 2.6 * q.k, 0, 7); ctx.fill(); }
    }
    ctx.globalAlpha = 1;
    for (const x of at) {
      // 一家刚连上（从暗变亮）：从它身上荡开一圈光，一秒半散尽。头一回画不算，免得一打开全在闪。
      if (wasOn.has(x.b.id) && !wasOn.get(x.b.id) && x.on) lit.set(x.b.id, t);
      wasOn.set(x.b.id, x.on);
      const u = lit.has(x.b.id) ? (t - lit.get(x.b.id)) / 1500 : 1, wide = x.r * (LOOK[x.i].style === 1 ? 1.5 : 1.15);
      if (u < 1 && !still.matches) {
        ctx.strokeStyle = ctx.fillStyle = x.c;
        ctx.globalAlpha = 0.3 * (1 - u) ** 2; ctx.beginPath(); ctx.arc(x.p.x, x.p.y, wide * (1.2 + 2.4 * u), 0, 7); ctx.fill();
        for (const lag of [0, 0.22]) { const v2 = u - lag; if (v2 > 0) { ctx.globalAlpha = 0.9 * (1 - v2) ** 1.5; ctx.lineWidth = 2.2 * (1 - v2) + 0.4; ctx.beginPath(); ctx.arc(x.p.x, x.p.y, wide * (1 + 4.2 * v2), 0, 7); ctx.stroke(); } }
      } else if (u >= 1) lit.delete(x.b.id);
      if (marked === x.b.id) { // 配置里正选着的那一家：绕着它一圈慢慢转的虚线
        ctx.strokeStyle = x.c; ctx.globalAlpha = 0.95; ctx.lineWidth = 1.4; ctx.setLineDash([5, 6]); ctx.lineDashOffset = still.matches ? 0 : -t / 55;
        ctx.beginPath(); ctx.arc(x.p.x, x.p.y, wide + 9, 0, 7); ctx.stroke(); ctx.setLineDash([]); ctx.lineDashOffset = 0;
      }
    }
    ctx.globalAlpha = 1;
    if (full) { // 名字最后写，免得被别的球盖住；两颗星挨得近时，后一个名字挪到球的上方
      const taken = []; ctx.textAlign = "center";
      for (const x of at) {
        const { b, p } = x, r = x.r * (LOOK[x.i].style === 1 ? 1.35 : 1), say = data.says[b.id]; ctx.font = `600 ${x.i >= 4 ? 12.5 : 14}px Bahnschrift,"Microsoft YaHei UI",sans-serif`;
        const half = Math.max(ctx.measureText(b.label).width, say ? say.length * 12.5 : 0) / 2 + 6, tall = say ? 38 : 20, hit = (y) => taken.some((o) => Math.abs(o.x - p.x) < o.half + half && y < o.y + o.tall && o.y < y + tall);
        let top = p.y + r + 5; if (hit(top)) top = p.y - r - tall - 3;
        taken.push({ x: p.x, y: top, half, tall }); ctx.globalAlpha = x.on ? 1 : 0.5; ctx.fillStyle = ink; ctx.fillText(b.label, p.x, top + 14);
        if (say) { ctx.fillStyle = x.busy ? x.c : v("--soft"); ctx.font = '12.5px "Microsoft YaHei UI",sans-serif'; ctx.fillText(say, p.x, top + 31); }
      }
      ctx.globalAlpha = 1;
    }
  }
  // 没有显卡加速时的简单画法：渐变色的球，没有纹理和粒子。
  function flat(t, ps, rs, at, busyAny) {
    const paint = [{ d: ps.d, go() {
      const far = rs * (busyAny ? 4.4 : 3.6), glow = ctx.createRadialGradient(ps.x, ps.y, rs * 0.5, ps.x, ps.y, far);
      glow.addColorStop(0, fade(SUN, 0.7)); glow.addColorStop(0.28, fade(SUN, 0.22)); glow.addColorStop(1, fade(SUN, 0)); ctx.fillStyle = glow; ctx.beginPath(); ctx.arc(ps.x, ps.y, far, 0, 7); ctx.fill();
      const core = ctx.createRadialGradient(ps.x - rs * 0.22, ps.y - rs * 0.25, rs * 0.08, ps.x, ps.y, rs);
      core.addColorStop(0, "#fffbe8"); core.addColorStop(0.55, "#a9efe2"); core.addColorStop(1, "#17999e"); ctx.fillStyle = core; ctx.beginPath(); ctx.arc(ps.x, ps.y, rs, 0, 7); ctx.fill();
    } }, ...at.map((x) => ({ d: x.p.d, go() {
      const { p, r, c } = x, far = x.busy ? 2.6 : 1.6, halo = ctx.createRadialGradient(p.x, p.y, r * 0.8, p.x, p.y, r * far);
      halo.addColorStop(0, fade(c, x.busy ? 0.6 : 0.26)); halo.addColorStop(1, fade(c, 0)); ctx.globalAlpha = x.on ? 1 : 0.3; ctx.fillStyle = halo; ctx.beginPath(); ctx.arc(p.x, p.y, r * far, 0, 7); ctx.fill();
      const hx = p.x + x.light[0] * r * 0.7, hy = p.y + x.light[1] * r * 0.7, body = ctx.createRadialGradient(hx, hy, r * 0.05, hx, hy, r * (0.95 + 0.85 * x.lit));
      body.addColorStop(0, mix(c, "white", 12 + 45 * x.lit)); body.addColorStop(0.5, mix(c, "#04070d", 50 * (1 - x.lit))); body.addColorStop(1, mix(c, "#04070d", 86)); ctx.fillStyle = body; ctx.beginPath();
      if (x.i === 4) { LUMPS.forEach((m, n) => { const a = sim.t * 0.9 + (n / LUMPS.length) * 6.283; ctx[n ? "lineTo" : "moveTo"](p.x + Math.cos(a) * r * m, p.y + Math.sin(a) * r * m * 0.86); }); ctx.closePath(); } else ctx.arc(p.x, p.y, r, 0, 7);
      ctx.fill(); ctx.globalAlpha = 1;
    } }))];
    for (const x of paint.sort((m, n) => m.d - n.d)) x.go();
  }
  function loop(t) {
    timer = 0;
    if (!canvas.isConnected || still.matches) return; // 离开页面就停，不白费电
    if (document.documentElement.dataset.idle) { timer = setTimeout(() => (timer = requestAnimationFrame(loop)), 600); return; } // 窗口闲着（不在前面一阵子了，见 app.js 的 rest）：先不画，过会儿再看
    if (t - last > 30) { advance(t, data.live.length > 0); if (auto && !drag) yaw += Math.min(0.1, (t - last) / 1000) * 0.018; last = t; draw(t); } // 镜头自己慢慢绕，看得出立体
    timer = requestAnimationFrame(loop);
  }
  if (full) {
    // 鼠标底下是哪颗星：小的那几颗放宽一点好点中，叠在一起时取靠前的。
    const under = (e) => { const b = canvas.getBoundingClientRect(), x = e.clientX - b.left, y = e.clientY - b.top; return spots.filter((s) => Math.hypot(s.x - x, s.y - y) < Math.max(s.r, 13) + 5).sort((m, n) => n.d - m.d)[0]; };
    let was = true, moved = false; // was：按下之前镜头是不是在自己转
    canvas.addEventListener("pointerdown", (e) => { canvas.setPointerCapture(e.pointerId); drag = [e.clientX, e.clientY, yaw, tilt]; was = auto; moved = false; auto = false; });
    canvas.addEventListener("pointermove", (e) => {
      if (!drag) { canvas.style.cursor = pick && under(e) ? "pointer" : ""; return; }
      if (!moved && Math.hypot(e.clientX - drag[0], e.clientY - drag[1]) < 5) return; // 手抖一下不算拖
      moved = true; canvas.style.cursor = ""; yaw = drag[2] - (e.clientX - drag[0]) / 260; tilt = Math.max(0.1, Math.min(1.5, drag[3] + (e.clientY - drag[1]) / 300)); draw(last);
    });
    canvas.addEventListener("pointerup", (e) => { // 没拖动就是点击：点在星上，就把这颗星交出去
      const hit = drag && !moved && pick && under(e); drag = null;
      if (!hit) return;
      auto = was; const b = canvas.getBoundingClientRect(); pick({ id: hit.id, x: hit.x + b.left, y: hit.y + b.top, r: hit.r, pad: hit.pad, c: hit.c });
    });
    canvas.addEventListener("pointercancel", () => (drag = null));
    canvas.addEventListener("dblclick", () => { yaw = 0.5; tilt = 0.5; zoom = 1; auto = true; draw(last); });
    canvas.addEventListener("wheel", (e) => { e.preventDefault(); zoom = Math.max(0.6, Math.min(1.6, zoom * (e.deltaY < 0 ? 1.07 : 0.94))); draw(last); }, { passive: false });
  }
  addEventListener("resize", () => canvas.isConnected && draw(last));
  // 窗口闲着时只记下新数据，不画：后台有任务在跑时，这里每次状态同步都会被叫到。回来以后 loop 会用最新的数据接着画。
  // 开了“减少动态效果”的电脑上 loop 不跑，没人替它补画，所以照常画。
  const paint = (next) => { data = next; if (still.matches || !document.documentElement.dataset.idle) draw(last); if (!timer) timer = requestAnimationFrame(loop); };
  // aim：把星系挪到别处、缩放（只给要改的几项）；mark：圈出一家（给 null 就不圈）。
  paint.aim = (to) => { goal = { ...goal, ...to }; draw(last); if (!timer) timer = requestAnimationFrame(loop); };
  paint.mark = (id) => { marked = id; draw(last); };
  return paint;
}
