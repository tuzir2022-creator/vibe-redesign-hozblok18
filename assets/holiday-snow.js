/*!
 * HolidaySnow 1.0 — временный новогодний снег для первого экрана.
 * Чистый JavaScript + WebGL2, без внешних библиотек.
 *
 * Где менять основные настройки:
 *   • DEFAULTS ниже — частота/скорость симуляции, гравитация, лимиты, ветер, плотность снежинок.
 *   • Порог размытия — константы в SNOW_FRAGMENT_SHADER (0.36–0.49).
 *   • Размер ячейки — DEFAULTS.cellSize (около 3 CSS px).
 *   • Временное отключение — data-holiday-snow="off" на .hero__copy либо удалить подключение.
 *
 * Публичный API: window.HolidaySnow.create(root, options) → экземпляр с методами
 * ready, destroy(), shake(), advance(seconds), getStats().
 */
(function () {
  'use strict';

  var TAU = Math.PI * 2;

  var DEFAULTS = {
    enabled: true,
    seed: 20261230,
    cellSize: 3,                 // размер одной ячейки сетки, CSS px
    maxFloorRatio: 0.10,         // максимальная толщина сугробов внизу, доля высоты
    letterRatio: 0.33,           // толщина шапок на буквах и кнопке относительно сугробов
    gravity: 680,                // px/с² для порошка и сорвавшихся ячеек
    powderDrag: 1.25,            // сопротивление воздуха, 1/с
    maxPowder: 3200,             // жёсткий предел числа частиц порошка
    simulationHz: 60,            // частота правила падающего песка
    erosionHz: 6,                // сколько раз в секунду убирать лишний снег сверху
    slumpHz: 4,                  // частота осыпания пологих склонов у пола
    windStrength: 24,            // амплитуда плавного ветра, px/с
    wipeSpeedThreshold: 170,     // с какой скорости курсора начинается сдувание, px/с
    wipeMinRadius: 6,
    wipeMaxRadius: 24,
    clumpMin: 5,                 // комок средней снежинки: от 5…
    clumpMax: 13,                // …до 13 ячеек
    shakeDuration: 0.62,         // длительность «вздрагивания» заголовка, с
    overhangTop: 26,             // запас canvas над заголовком для снежных шапок, CSS px
    floorPaddingRatio: 0.12,     // высота полосы под сугробы относительно ширины блока
    minFloorPadding: 36,
    maxFloorPadding: 56,
    maxDpr: 2,                   // плотность canvas не выше 2
    farDensity: 6200,            // px² на одну дальнюю снежинку
    farMin: 28,
    farMax: 72,
    midDensity: 9800,
    midMin: 18,
    midMax: 42,
    nearDensity: 19000,
    nearMin: 7,
    nearMax: 16
  };

  var SKY_QUAD_VERTEX = [
    '#version 300 es',
    'precision highp float;',
    'layout(location=0) in vec2 a_pos;',
    'uniform vec2 u_res;',
    'out vec2 v_uv;',
    'void main() {',
    '  vec2 clip = vec2(a_pos.x / u_res.x * 2.0 - 1.0, 1.0 - a_pos.y / u_res.y * 2.0);',
    '  gl_Position = vec4(clip, 0.0, 1.0);',
    '  v_uv = a_pos / u_res;',
    '}'
  ].join('\n');

  var TITLE_VERTEX = [
    '#version 300 es',
    'precision highp float;',
    'layout(location=0) in vec2 a_pos;',
    'uniform vec2 u_res;',
    'uniform vec2 u_center;',
    'uniform vec3 u_shake;',
    'out vec2 v_uv;',
    'void main() {',
    '  vec2 p = a_pos - u_center;',
    '  float c = cos(u_shake.z);',
    '  float s = sin(u_shake.z);',
    '  p = mat2(c, s, -s, c) * p;',
    '  p += u_center + u_shake.xy;',
    '  gl_Position = vec4(p.x / u_res.x * 2.0 - 1.0, 1.0 - p.y / u_res.y * 2.0, 0.0, 1.0);',
    '  v_uv = a_pos / u_res;',
    '}'
  ].join('\n');

  var TITLE_FRAGMENT = [
    '#version 300 es',
    'precision highp float;',
    'in vec2 v_uv;',
    'uniform sampler2D u_title;',
    'out vec4 outColor;',
    'void main() {',
    '  vec4 tex = texture(u_title, v_uv);',
    '  if (tex.a <= 0.004) discard;',
    '  outColor = tex;',
    '}'
  ].join('\n');

  var SNOW_FRAGMENT = [
    '#version 300 es',
    'precision highp float;',
    'in vec2 v_uv;',
    'uniform sampler2D u_snow;',
    'uniform sampler2D u_title;',
    'uniform vec2 u_grid;',
    'uniform float u_time;',
    'uniform float u_motion;',
    'out vec4 outColor;',
    '',
    'float hash21(vec2 p) {',
    '  p = fract(p * vec2(123.34, 456.21));',
    '  p += dot(p, p + 45.32);',
    '  return fract(p.x * p.y);',
    '}',
    '',
    'float snowTap(vec2 uv) {',
    '  if (uv.x < 0.0 || uv.y < 0.0 || uv.x > 1.0 || uv.y > 1.0) return 0.0;',
    '  return texture(u_snow, uv).r;',
    '}',
    '',
    '// Девять точек: биномиальное ядро 3×3 по текстурe сетки.',
    'float blur9(vec2 p) {',
    '  vec2 t = 1.0 / u_grid;',
    '  vec2 q = p * t;',
    '  float s = snowTap(q + vec2(-1.0, -1.0) * t) * 0.0625;',
    '  s += snowTap(q + vec2( 0.0, -1.0) * t) * 0.125;',
    '  s += snowTap(q + vec2( 1.0, -1.0) * t) * 0.0625;',
    '  s += snowTap(q + vec2(-1.0,  0.0) * t) * 0.125;',
    '  s += snowTap(q) * 0.25;',
    '  s += snowTap(q + vec2( 1.0,  0.0) * t) * 0.125;',
    '  s += snowTap(q + vec2(-1.0,  1.0) * t) * 0.0625;',
    '  s += snowTap(q + vec2( 0.0,  1.0) * t) * 0.125;',
    '  s += snowTap(q + vec2( 1.0,  1.0) * t) * 0.0625;',
    '  return s * 255.0;',
    '}',
    '',
    'void main() {',
    '  vec2 p = v_uv * u_grid;',
    '  float b0 = blur9(p);',
    '  float bx = blur9(p + vec2(1.0, 0.0));',
    '  float by = blur9(p + vec2(0.0, 1.0));',
    '  float letterMask = texture(u_title, v_uv).a;',
    '',
    '  // Часть маски букв приклеивает снег к глифам и закрывает щель на краю.',
    '  float density = b0 + letterMask * 0.18;',
    '  const float LOW = 0.36;',
    '  const float HIGH = 0.49;',
    '  float cover = smoothstep(LOW, HIGH, density);',
    '  if (cover <= 0.003) discard;',
    '',
    '  // Наклон поверхности — разница размытого слоя у соседей.',
    '  float gx = bx - b0;',
    '  float gy = by - b0;',
    '  vec3 n = normalize(vec3(-gx * 9.5, -gy * 9.5, 1.0));',
    '  vec3 lightDir = normalize(vec3(-0.38, -0.62, 0.68));',
    '  float diffuse = clamp(dot(n, lightDir), 0.0, 1.0);',
    '',
    '  vec3 low = vec3(0.54, 0.69, 0.88);',
    '  vec3 mid = vec3(0.89, 0.95, 1.0);',
    '  vec3 high = vec3(1.0, 0.997, 0.985);',
    '  vec3 color = mix(low, mid, smoothstep(0.05, 0.38, diffuse));',
    '  color = mix(color, high, smoothstep(0.44, 0.72, diffuse));',
    '  // Нижняя часть сугроба мягко уходит в голубой холодный тон.',
    '  color = mix(color, vec3(0.57, 0.73, 0.93), smoothstep(0.86, 1.0, v_uv.y) * 0.42);',
    '',
    '  // Редкие искры: примерно 0.7 % ячеек, мягко мерцают.',
    '  float rnd = hash21(floor(p) + 19.0);',
    '  float pulse = mix(0.58, 0.28 + 0.72 * pow(0.5 + 0.5 * sin(u_time * 4.7 + rnd * 95.0), 6.0), u_motion);',
    '  float glint = step(0.9930, rnd) * smoothstep(0.55, 0.92, density) * pulse;',
    '  color += vec3(0.95, 0.98, 1.0) * glint * 0.62;',
    '',
    '  outColor = vec4(color, cover * 0.98);',
    '}'
  ].join('\n');

  var POINT_VERTEX = [
    '#version 300 es',
    'precision highp float;',
    'layout(location=0) in vec2 a_pos;',
    'layout(location=1) in float a_size;',
    'layout(location=2) in float a_alpha;',
    'layout(location=3) in float a_soft;',
    'layout(location=4) in float a_tint;',
    'uniform vec2 u_res;',
    'uniform float u_dpr;',
    'uniform float u_maxPoint;',
    'out float v_alpha;',
    'out float v_soft;',
    'out float v_tint;',
    'void main() {',
    '  gl_Position = vec4(a_pos.x / u_res.x * 2.0 - 1.0, 1.0 - a_pos.y / u_res.y * 2.0, 0.0, 1.0);',
    '  gl_PointSize = clamp(a_size * u_dpr, 1.0, u_maxPoint);',
    '  v_alpha = a_alpha;',
    '  v_soft = a_soft;',
    '  v_tint = a_tint;',
    '}'
  ].join('\n');

  var POINT_FRAGMENT = [
    '#version 300 es',
    'precision highp float;',
    'in float v_alpha;',
    'in float v_soft;',
    'in float v_tint;',
    'out vec4 outColor;',
    'void main() {',
    '  vec2 q = gl_PointCoord * 2.0 - 1.0;',
    '  float r2 = dot(q, q);',
    '  if (r2 > 1.0) discard;',
    '  float edge = 1.0 - smoothstep(0.78, 1.0, sqrt(r2));',
    '  float soft = exp(-3.6 * r2) * edge;',
    '  float hard = (1.0 - smoothstep(0.30, 0.76, r2)) * edge;',
    '  float shape = mix(hard, soft, v_soft);',
    '  vec3 color = v_tint < 0.5 ? vec3(0.84, 0.92, 1.0) : (v_tint < 1.5 ? vec3(0.96, 0.985, 1.0) : (v_tint < 2.5 ? vec3(0.97, 0.985, 1.0) : vec3(0.88, 0.94, 1.0)));',
    '  float a = shape * v_alpha;',
    '  if (a <= 0.002) discard;',
    '  outColor = vec4(color, a);',
    '}'
  ].join('\n');

  function clamp(value, min, max) {
    return Math.min(max, Math.max(min, value));
  }

  function mulberry32(seed) {
    var state = seed | 0;
    return function () {
      state = (state + 0x6D2B79F5) | 0;
      var t = Math.imul(state ^ (state >>> 15), 1 | state);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  function compileShader(gl, type, source) {
    var shader = gl.createShader(type);
    gl.shaderSource(shader, source);
    gl.compileShader(shader);
    if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
      var log = gl.getShaderInfoLog(shader) || 'unknown shader error';
      gl.deleteShader(shader);
      throw new Error('HolidaySnow shader: ' + log);
    }
    return shader;
  }

  function createProgram(gl, vertexSource, fragmentSource) {
    var vertex = compileShader(gl, gl.VERTEX_SHADER, vertexSource);
    var fragment = compileShader(gl, gl.FRAGMENT_SHADER, fragmentSource);
    var program = gl.createProgram();
    gl.attachShader(program, vertex);
    gl.attachShader(program, fragment);
    gl.linkProgram(program);
    gl.deleteShader(vertex);
    gl.deleteShader(fragment);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
      var log = gl.getProgramInfoLog(program) || 'unknown program error';
      gl.deleteProgram(program);
      throw new Error('HolidaySnow link: ' + log);
    }
    return program;
  }

  function uniform(gl, program, name) {
    return gl.getUniformLocation(program, name);
  }

  function SnowEffect(root, options) {
    this.root = root;
    this.options = Object.assign({}, DEFAULTS, options || {});
    this.options.maxPowder = clamp(Math.round(this.options.maxPowder), 1, 3200);
    this.options.simulationHz = clamp(this.options.simulationHz, 1, 120);
    this.options.maxDpr = clamp(this.options.maxDpr, 1, 2);
    this.destroyed = false;
    this.ready = false;
    this.supported = false;
    this.reduced = false;
    this.pageVisible = true;
    this.intersecting = true;
    this.contextLost = false;
    this.raf = 0;
    this.resizeRaf = 0;
    this.lastFrame = 0;
    this.accumulator = 0;
    this.erosionAcc = 0;
    this.slumpAcc = 0;
    this.tick = 0;
    this.time = 0;
    this.shakeTime = 0;
    this.shakeX = 0;
    this.shakeY = 0;
    this.shakeRot = 0;
    this.snowDirty = true;
    this.powderActive = 0;
    this.powderNext = 0;
    this.pointerLastT = 0;
    this.touchLastT = 0;
    this.touchMode = 0;
    this.width = 0;
    this.height = 0;
    this.dpr = 1;
    this.cols = 0;
    this.rows = 0;
    this.cellW = 3;
    this.cellH = 3;
    this.hero = root.closest('.hero') || root;
    this.buttonHost = root.querySelector('.hero__actions') || root;
    this.title = root.querySelector('.hero__title');
    this.primaryButton = root.querySelector('.hero__actions > .button');
    this.titleCanvas = document.createElement('canvas');
    this.maskCanvas = document.createElement('canvas');

    var n = this.options.maxPowder;
    this.pX = new Float32Array(n);
    this.pY = new Float32Array(n);
    this.pVx = new Float32Array(n);
    this.pVy = new Float32Array(n);
    this.pLife = new Float32Array(n);
    this.pSize = new Float32Array(n);
    this.pAlpha = new Float32Array(n);
    this.pSettleY = new Float32Array(n);
    this.pointData = new Float32Array(16);
  }

  SnowEffect.prototype._floorPadding = function (width) {
    var o = this.options;
    return Math.round(clamp(width * o.floorPaddingRatio, o.minFloorPadding, o.maxFloorPadding));
  };

  SnowEffect.prototype._createButton = function () {
    var button = document.createElement('button');
    button.type = 'button';
    button.className = 'snow-shake';
    button.title = 'Стряхнуть снег с заголовка';
    button.innerHTML = [
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" aria-hidden="true" focusable="false">',
      '<path d="M12 2.5v19M3.8 7.2l16.4 9.6M20.2 7.2 3.8 16.8M9 4l3 2.3L15 4M9 20l3-2.3 3 2.3M4.6 10.4 3.8 7.2l3.3-.5M19.4 13.6l.8 3.2-3.3.5M19.4 10.4l.8-3.2-3.3-.5M4.6 13.6l-.8 3.2 3.3.5"/>',
      '</svg><span>Стряхнуть снег</span>'
    ].join('');
    return button;
  };

  SnowEffect.prototype._abort = function (error) {
    if (error && window.console && console.warn) {
      console.warn('HolidaySnow: эффект недоступен, показан обычный блок.', error.message || error);
    }
    if (this.root) {
      this.root.classList.remove('snowfall-ready');
      this.root.style.removeProperty('--snow-overhang');
      this.root.style.removeProperty('--snow-floor');
    }
    if (this.canvas && this.canvas.parentNode) this.canvas.parentNode.removeChild(this.canvas);
    if (this.button && this.button.parentNode) this.button.parentNode.removeChild(this.button);
    this.ready = false;
    this.supported = false;
  };

  SnowEffect.prototype.init = async function () {
    if (this.ready || this.destroyed || this.options.enabled === false) return false;
    if (!this.title || !this.title.parentNode) return false;

    var mq = null;
    try {
      mq = window.matchMedia ? window.matchMedia('(prefers-reduced-motion: reduce)') : null;
    } catch (error) { /* очень старый браузер — работаем без медиазапроса */ }
    this.mediaQuery = mq;
    this.reduced = !!(mq && mq.matches);

    this.canvas = document.createElement('canvas');
    this.canvas.className = 'snowfall__canvas';
    this.canvas.setAttribute('aria-hidden', 'true');
    try {
      this.gl = this.canvas.getContext('webgl2', {
        alpha: true,
        antialias: false,
        depth: false,
        stencil: false,
        premultipliedAlpha: true,
        preserveDrawingBuffer: false,
        powerPreference: 'high-performance'
      });
    } catch (error) {
      this.gl = null;
    }
    if (!this.gl) {
      this._abort();
      return false;
    }
    this.supported = true;

    try {
      this._createGL();
    } catch (error) {
      this._abort(error);
      return false;
    }

    if (document.fonts && document.fonts.ready) {
      try { await document.fonts.ready; } catch (error) { /* системный шрифт уже доступен */ }
    }
    if (this.destroyed) return false;

    this.root.style.setProperty('--snow-overhang', this.options.overhangTop + 'px');
    var initialWidth = this.root.getBoundingClientRect().width;
    this.root.style.setProperty('--snow-floor', this._floorPadding(initialWidth) + 'px');

    this.button = this._createButton();
    this.button.hidden = true;
    this.buttonHost.appendChild(this.button);
    this.root.appendChild(this.canvas);
    this.root.classList.add('snowfall-ready');
    // Принудительно фиксируем раскладку до первого замера canvas.
    void this.root.offsetHeight;

    this.ready = true;
    try {
      this._setupRenderer();
    } catch (error) {
      this._abort(error);
      return false;
    }

    this.button.hidden = false;
    this.button.disabled = this.reduced;
    this.title.setAttribute('data-holiday-title-raster', '');
    this._recordBounds();
    this._bindEvents();
    this._observe();
    this._render();
    this._syncLoop();
    return true;
  };

  SnowEffect.prototype._createGL = function () {
    var gl = this.gl;
    this.programTitle = createProgram(gl, TITLE_VERTEX, TITLE_FRAGMENT);
    this.programSnow = createProgram(gl, SKY_QUAD_VERTEX, SNOW_FRAGMENT);
    this.programPoint = createProgram(gl, POINT_VERTEX, POINT_FRAGMENT);

    this.uniforms = {
      title: {
        res: uniform(gl, this.programTitle, 'u_res'),
        center: uniform(gl, this.programTitle, 'u_center'),
        shake: uniform(gl, this.programTitle, 'u_shake')
      },
      snow: {
        res: uniform(gl, this.programSnow, 'u_res'),
        grid: uniform(gl, this.programSnow, 'u_grid'),
        time: uniform(gl, this.programSnow, 'u_time'),
        motion: uniform(gl, this.programSnow, 'u_motion'),
        snow: uniform(gl, this.programSnow, 'u_snow'),
        title: uniform(gl, this.programSnow, 'u_title')
      },
      point: {
        res: uniform(gl, this.programPoint, 'u_res'),
        dpr: uniform(gl, this.programPoint, 'u_dpr'),
        maxPoint: uniform(gl, this.programPoint, 'u_maxPoint')
      }
    };

    gl.useProgram(this.programTitle);
    gl.uniform1i(uniform(gl, this.programTitle, 'u_title'), 1);
    gl.useProgram(this.programSnow);
    gl.uniform1i(this.uniforms.snow.snow, 0);
    gl.uniform1i(this.uniforms.snow.title, 1);

    this.quadBuffer = gl.createBuffer();
    this.quadVAO = gl.createVertexArray();
    gl.bindVertexArray(this.quadVAO);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.quadBuffer);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 8, 0);
    gl.bindVertexArray(null);

    this.pointBuffer = gl.createBuffer();
    this.pointVAO = gl.createVertexArray();
    gl.bindVertexArray(this.pointVAO);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.pointBuffer);
    var stride = 24;
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, stride, 0);
    gl.enableVertexAttribArray(1);
    gl.vertexAttribPointer(1, 1, gl.FLOAT, false, stride, 8);
    gl.enableVertexAttribArray(2);
    gl.vertexAttribPointer(2, 1, gl.FLOAT, false, stride, 12);
    gl.enableVertexAttribArray(3);
    gl.vertexAttribPointer(3, 1, gl.FLOAT, false, stride, 16);
    gl.enableVertexAttribArray(4);
    gl.vertexAttribPointer(4, 1, gl.FLOAT, false, stride, 20);
    gl.bindVertexArray(null);

    this.snowTexture = gl.createTexture();
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.snowTexture);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);

    this.titleTexture = gl.createTexture();
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, this.titleTexture);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);

    gl.disable(gl.DEPTH_TEST);
    gl.disable(gl.CULL_FACE);
    gl.disable(gl.SCISSOR_TEST);
    gl.enable(gl.BLEND);
    gl.blendFuncSeparate(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA, gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    gl.clearColor(0, 0, 0, 0);

    var pointRange = gl.getParameter(gl.ALIASED_POINT_SIZE_RANGE);
    this.maxPointSize = pointRange && pointRange[1] ? Math.min(pointRange[1], 160) : 64;

    this._onContextLost = function (event) {
      event.preventDefault();
      this.contextLost = true;
      this._stopLoop();
      this.root.classList.remove('snowfall-ready');
      this.root.classList.add('snowfall-failed');
      if (this.button) this.button.hidden = true;
      this.root.style.removeProperty('--snow-floor');
      this.root.style.removeProperty('--snow-overhang');
    }.bind(this);
    this.canvas.addEventListener('webglcontextlost', this._onContextLost, false);
  };

  SnowEffect.prototype._collectWords = function (canvasRect) {
    var words = [];
    var walker = document.createTreeWalker(this.title, NodeFilter.SHOW_TEXT);
    var node;
    while ((node = walker.nextNode())) {
      var text = node.nodeValue || '';
      var expression = /\S+/g;
      var match;
      while ((match = expression.exec(text))) {
        var range = document.createRange();
        range.setStart(node, match.index);
        range.setEnd(node, match.index + match[0].length);
        var rect = range.getBoundingClientRect();
        if (rect.width > 0.1 && rect.height > 0.1) {
          words.push({
            text: match[0],
            x: rect.left - canvasRect.left,
            top: rect.top - canvasRect.top,
            width: rect.width,
            color: getComputedStyle(node.parentElement).color
          });
        }
        range.detach && range.detach();
      }
    }
    return words;
  };

  SnowEffect.prototype._resetRng = function (salt) {
    var seed = (this.options.seed + Math.imul(this.cols, 73856093) + Math.imul(this.rows, 19349663) + (salt || 0)) | 0;
    this._rnd = mulberry32(seed);
  };

  SnowEffect.prototype._setupRenderer = function () {
    var gl = this.gl;
    var options = this.options;
    var canvasRect = this.canvas.getBoundingClientRect();
    var W = canvasRect.width;
    var H = canvasRect.height;
    if (W < 8 || H < 8) return;
    var dpr = Math.min(options.maxDpr, Math.max(1, window.devicePixelRatio || 1));
    var bw = Math.max(1, Math.round(W * dpr));
    var bh = Math.max(1, Math.round(H * dpr));
    var cols = Math.max(16, Math.round(W / options.cellSize));
    var rows = Math.max(16, Math.round(H / options.cellSize));
    var cellW = W / cols;
    var cellH = H / rows;
    var N = cols * rows;

    this.width = W;
    this.height = H;
    this.dpr = dpr;
    this.cols = cols;
    this.rows = rows;
    this.cellW = cellW;
    this.cellH = cellH;
    this.N = N;
    this.canvas.width = bw;
    this.canvas.height = bh;

    var style = getComputedStyle(this.title);
    var tctx = this.titleCanvas.getContext('2d');
    this.titleCanvas.width = bw;
    this.titleCanvas.height = bh;
    tctx = this.titleCanvas.getContext('2d');
    tctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    tctx.clearRect(0, 0, W, H);
    tctx.font = style.fontStyle + ' ' + style.fontWeight + ' ' + style.fontSize + ' ' + style.fontFamily;
    if ('letterSpacing' in tctx) {
      try { tctx.letterSpacing = style.letterSpacing || '0px'; } catch (error) { /* без межбуквенного интервала */ }
    }
    if ('fontKerning' in tctx) {
      try { tctx.fontKerning = 'auto'; } catch (error) { /* необязательно */ }
    }
    tctx.textBaseline = 'alphabetic';
    tctx.textAlign = 'left';
    tctx.fillStyle = '#000';
    var words = this._collectWords(canvasRect);
    var metrics = tctx.measureText('Н');
    var ascent = typeof metrics.fontBoundingBoxAscent === 'number'
      ? metrics.fontBoundingBoxAscent
      : parseFloat(style.fontSize) * 0.8;
    for (var w = 0; w < words.length; w++) {
      tctx.fillStyle = words[w].color;
      tctx.fillText(words[w].text, words[w].x, words[w].top + ascent);
    }
    this.words = words;

    // Та же картинка заголовка, уменьшенная до сетки: где буквы — там препятствие.
    this.maskCanvas.width = cols;
    this.maskCanvas.height = rows;
    var mctx = this.maskCanvas.getContext('2d', { willReadFrequently: true });
    mctx.clearRect(0, 0, cols, rows);
    mctx.imageSmoothingEnabled = true;
    mctx.imageSmoothingQuality = 'high';
    mctx.drawImage(this.titleCanvas, 0, 0, cols, rows);
    var maskData = mctx.getImageData(0, 0, cols, rows).data;

    var obstacle = new Uint8Array(N);
    var snow = new Uint8Array(N);
    for (var i = 0; i < N; i++) {
      if (maskData[i * 4 + 3] > 22) obstacle[i] = 1;
    }

    // Прямоугольник основной кнопки — тоже препятствие.
    if (this.primaryButton) {
      var buttonRect = this.primaryButton.getBoundingClientRect();
      var bc0 = clamp(Math.floor((buttonRect.left - canvasRect.left) / cellW), 0, cols - 1);
      var bc1 = clamp(Math.ceil((buttonRect.right - canvasRect.left) / cellW) - 1, 0, cols - 1);
      var br0 = clamp(Math.floor((buttonRect.top - canvasRect.top) / cellH), 0, rows - 1);
      var br1 = clamp(Math.ceil((buttonRect.bottom - canvasRect.top) / cellH) - 1, 0, rows - 1);
      for (var br = br0; br <= br1; br++) {
        for (var bc = bc0; bc <= bc1; bc++) {
          var bi = br * cols + bc;
          if (obstacle[bi] !== 1) obstacle[bi] = 2;
        }
      }
    }

    this._resetRng(11);
    var rng = this._rnd;
    var h1Rect = this.title.getBoundingClientRect();
    var boxCenterX = (h1Rect.left + h1Rect.right) * 0.5 - canvasRect.left;
    var boxCenterY = (h1Rect.top + h1Rect.bottom) * 0.5 - canvasRect.top;
    this.titleCenterX = boxCenterX;
    this.titleCenterY = boxCenterY;
    this.titleBottomRow = clamp(Math.floor((h1Rect.bottom - canvasRect.top) / cellH), 0, rows - 1);

    var padBottom = parseFloat(getComputedStyle(this.root).paddingBottom) || 0;
    var capacity = Math.max(4, Math.floor(padBottom / cellH));
    var maxFloor = Math.max(3, Math.floor(rows * options.maxFloorRatio));
    var floorLimit = new Uint8Array(cols);
    var letterLimit = new Uint8Array(cols);
    var phase = rng() * TAU;
    for (var c = 0; c < cols; c++) {
      var waveA = 0.5 + 0.5 * Math.sin(c * 0.075 + phase);
      var waveB = 0.5 + 0.5 * Math.sin(c * 0.21 + phase * 1.7);
      var wanted = maxFloor * (0.55 + 0.27 * waveA + 0.14 * waveB + 0.07 * (rng() - 0.5));
      var limit = clamp(Math.round(wanted), 3, Math.min(maxFloor, capacity));
      floorLimit[c] = limit;
      letterLimit[c] = Math.max(1, Math.min(limit, Math.round(limit * options.letterRatio * (0.82 + 0.36 * rng()))));
    }

    // Верхняя буква и верх кнопки в каждом столбце.
    var topLetter = new Int32Array(cols);
    var topButton = new Int32Array(cols);
    topLetter.fill(-1);
    topButton.fill(-1);
    for (var tc = 0; tc < cols; tc++) {
      for (var tr = 0; tr < rows; tr++) {
        var oi = tr * cols + tc;
        if (obstacle[oi] === 1 && topLetter[tc] < 0) topLetter[tc] = tr;
        if (obstacle[oi] === 2 && topButton[tc] < 0) topButton[tc] = tr;
      }
    }

    var addSnow = function (cc, rr) {
      if (cc < 0 || cc >= cols || rr < 0 || rr >= rows) return false;
      var ii = rr * cols + cc;
      if (obstacle[ii] || snow[ii]) return false;
      snow[ii] = 1;
      return true;
    };

    // Сразу немного снега: шапки на буквах, снег на кнопке и сугробы внизу.
    for (c = 0; c < cols; c++) {
      var lr = topLetter[c];
      if (lr > 0) {
        var lh = rng() < 0.12 ? 0 : Math.max(1, Math.min(lr, Math.round(letterLimit[c] * (0.28 + 0.62 * rng()))));
        for (var k = 1; k <= lh; k++) addSnow(c, lr - k);
      }
      var rr = topButton[c];
      if (rr > 0) {
        var bhgt = Math.max(1, Math.min(rr, Math.round(letterLimit[c] * (0.32 + 0.58 * rng()))));
        for (var q = 1; q <= bhgt; q++) addSnow(c, rr - q);
      }
    }

    var rawFloor = new Float64Array(cols);
    var floorPhase = rng() * TAU;
    for (c = 0; c < cols; c++) {
      var fWave = 0.5
        + 0.30 * Math.sin(c * 0.075 + floorPhase)
        + 0.16 * Math.sin(c * 0.19 + floorPhase * 2.1);
      rawFloor[c] = floorLimit[c] * clamp(0.50 + 0.42 * fWave, 0.42, 0.94) + (rng() - 0.5) * 0.7;
    }
    for (var pass = 0; pass < 3; pass++) {
      var smoothed = new Float64Array(cols);
      for (c = 0; c < cols; c++) {
        var left = rawFloor[c > 0 ? c - 1 : c];
        var mid = rawFloor[c];
        var right = rawFloor[c < cols - 1 ? c + 1 : c];
        smoothed[c] = (left + mid * 2 + right) * 0.25;
      }
      rawFloor = smoothed;
    }
    for (c = 0; c < cols; c++) {
      var fh = clamp(Math.round(rawFloor[c]), 1, floorLimit[c]);
      for (var fk = 1; fk <= fh; fk++) {
        var fr = rows - fk;
        var fi = fr * cols + c;
        if (obstacle[fi] || snow[fi]) break;
        snow[fi] = 1;
      }
    }

    this.obstacle = obstacle;
    this.snow = snow;
    this.floorLimit = floorLimit;
    this.letterLimit = letterLimit;
    this.snowDirty = true;

    // Текстура заголовка для WebGL и та же маска букв в шейдере снега.
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, this.titleTexture);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE, this.titleCanvas);

    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.snowTexture);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.R8, cols, rows, 0, gl.RED, gl.UNSIGNED_BYTE, snow);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 4);

    gl.bindBuffer(gl.ARRAY_BUFFER, this.quadBuffer);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([0, 0, 0, H, W, 0, W, H]), gl.STATIC_DRAW);

    this._resetRng(91);
    this._createAir();
    this._resetPowder();
    this.pointData = new Float32Array((this.far.length + this.mid.length + this.near.length + options.maxPowder) * 6);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.pointBuffer);
    gl.bufferData(gl.ARRAY_BUFFER, this.pointData.byteLength, gl.DYNAMIC_DRAW);
    this.accumulator = 0;
    this.erosionAcc = 0;
    this.slumpAcc = 0;
    this.tick = 0;
    this.shakeTime = 0;
    this.shakeX = this.shakeY = this.shakeRot = 0;
    this.lastFrame = 0;
    this.pointerLastT = 0;
    this.touchLastT = 0;
    this.touchMode = 0;
  };

  SnowEffect.prototype._createAir = function () {
    var W = this.width;
    var H = this.height;
    var area = W * H;
    var o = this.options;
    var count = function (density, min, max) {
      return clamp(Math.round(area / density), min, max);
    };
    var nFar = count(o.farDensity, o.farMin, o.farMax);
    var nMid = count(o.midDensity, o.midMin, o.midMax);
    var nNear = count(o.nearDensity, o.nearMin, o.nearMax);
    this.far = [];
    this.mid = [];
    this.near = [];
    for (var i = 0; i < nFar; i++) {
      var far = {};
      this._setAir(far, 'far', true);
      this.far.push(far);
    }
    for (i = 0; i < nMid; i++) {
      var middle = {};
      this._setAir(middle, 'mid', true);
      this.mid.push(middle);
    }
    for (i = 0; i < nNear; i++) {
      var near = {};
      this._setAir(near, 'near', true);
      this.near.push(near);
    }
  };

  SnowEffect.prototype._setAir = function (flake, layer, initial) {
    var r = this._rnd;
    var W = this.width;
    var H = this.height;
    flake.ix = 0;
    flake.iy = 0;
    flake.phase = r() * TAU;
    if (layer === 'far') {
      flake.x = r() * W;
      flake.y = initial ? r() * H : -r() * H * 0.16 - 4;
      flake.speed = 20 + r() * 31;
      flake.size = 0.82 + r() * 0.75;
      flake.alpha = 0.28 + r() * 0.34;
      flake.swayAmp = 3 + r() * 6;
      flake.swaySpeed = 0.45 + r() * 0.9;
    } else if (layer === 'mid') {
      flake.y = initial ? (-0.12 + r() * 0.94) * H : -r() * H * 0.16 - 5;
      flake.x = r() * W;
      flake.speed = 57 + r() * 64;
      flake.size = 1.75 + r() * 1.45;
      flake.alpha = 0.72 + r() * 0.25;
      flake.swayAmp = 5 + r() * 11;
      flake.swaySpeed = 0.55 + r() * 1.1;
      // Высота, до которой снежинка пролетает мимо препятствий:
      // часть снежинок долетает до кнопки и нижней строки, а не оседает только на заголовке.
      flake.passUntil = H * (0.06 + r() * 0.98);
      flake.collidable = false;
    } else {
      flake.x = r() * W;
      flake.y = initial ? r() * H : -r() * H * 0.12 - 6;
      flake.speed = 130 + r() * 102;
      flake.size = 7.5 + r() * 7.5;
      flake.alpha = 0.12 + r() * 0.16;
      flake.swayAmp = 10 + r() * 16;
      flake.swaySpeed = 0.38 + r() * 0.65;
    }
  };

  SnowEffect.prototype._resetPowder = function () {
    this.pLife.fill(0);
    this.pSettleY.fill(0);
    this.powderNext = 0;
    this.powderActive = 0;
  };

  SnowEffect.prototype._spawnPowder = function (x, y, vx, vy, size, settleAfterY) {
    var max = this.options.maxPowder;
    var i = this.powderNext;
    this.powderNext = (i + 1) % max;
    if (this.pLife[i] <= 0) this.powderActive++;
    this.pX[i] = x;
    this.pY[i] = y;
    this.pVx[i] = vx;
    this.pVy[i] = vy;
    this.pLife[i] = 2.4 + this._rnd() * 2.1;
    this.pSize[i] = size == null ? 1.06 + this._rnd() * 0.75 : size;
    this.pAlpha[i] = 0.76 + this._rnd() * 0.22;
    this.pSettleY[i] = settleAfterY || 0;
  };

  SnowEffect.prototype._killPowder = function (i) {
    if (this.pLife[i] > 0) {
      this.pLife[i] = 0;
      this.powderActive = Math.max(0, this.powderActive - 1);
    }
  };

  SnowEffect.prototype._removeCell = function (c, r, vx, vy, driftAway) {
    if (c < 0 || c >= this.cols || r < 0 || r >= this.rows) return false;
    var i = r * this.cols + c;
    if (!this.snow[i]) return false;
    this.snow[i] = 0;
    this.snowDirty = true;
    var x = (c + 0.5) * this.cellW + (this._rnd() - 0.5) * this.cellW * 0.7;
    var y = (r + 0.5) * this.cellH + (this._rnd() - 0.5) * this.cellH * 0.7;
    // Излишек сверх предела уносится ветром: он не должен падать обратно в тот же столбец.
    this._spawnPowder(x, y, vx, vy, null, driftAway ? this.height * 8 : 0);
    return true;
  };

  SnowEffect.prototype._cellOccupied = function (c, r) {
    if (r >= this.rows) return true;
    if (r < 0 || c < 0 || c >= this.cols) return false;
    var i = r * this.cols + c;
    return !!(this.obstacle[i] || this.snow[i]);
  };

  SnowEffect.prototype._depositClump = function (col, baseRow, amount) {
    var offsets = [
      [0, 0], [-1, 0], [1, 0], [0, -1], [-1, -1], [1, -1],
      [-2, 0], [2, 0], [-2, -1], [2, -1], [-1, -2], [1, -2], [0, -2]
    ];
    var placed = 0;
    for (var i = 0; i < offsets.length && placed < amount; i++) {
      var c = col + offsets[i][0];
      var r = baseRow + offsets[i][1];
      if (c < 0 || c >= this.cols || r < 0 || r >= this.rows) continue;
      var idx = r * this.cols + c;
      if (this.obstacle[idx] || this.snow[idx]) continue;
      this.snow[idx] = 1;
      placed++;
    }
    if (placed) this.snowDirty = true;
    return placed;
  };

  SnowEffect.prototype._updateAir = function (dt) {
    if (!this.far) return;
    var t = this.time;
    var W = this.width;
    var H = this.height;
    var o = this.options;
    var wind = o.windStrength * (Math.sin(t * 0.21) * 0.72 + Math.sin(t * 0.53 + 1.3) * 0.28);
    var decay = Math.exp(-2.15 * dt);
    var wrapX = function (x, margin) {
      if (x < -margin) return x + W + margin * 2;
      if (x > W + margin) return x - W - margin * 2;
      return x;
    };
    var i, f;
    for (i = 0; i < this.far.length; i++) {
      f = this.far[i];
      f.ix *= decay;
      f.iy *= decay;
      f.x = wrapX(f.x + (wind * 0.52 + Math.sin(t * f.swaySpeed + f.phase) * f.swayAmp) * dt + f.ix * dt, 10);
      f.y += (f.speed + Math.sin(t * 0.83 + f.phase) * 4) * dt + f.iy * dt;
      if (f.y > H + 12) {
        this._setAir(f, 'far', false);
      } else if (f.y < -20) {
        f.y = -20;
        f.iy = Math.max(0, f.iy);
      }
    }
    for (i = 0; i < this.near.length; i++) {
      f = this.near[i];
      f.ix *= decay;
      f.iy *= decay;
      f.x = wrapX(f.x + (wind * 1.35 + Math.sin(t * f.swaySpeed + f.phase) * f.swayAmp) * dt + f.ix * dt, 22);
      f.y += (f.speed + Math.sin(t * 0.7 + f.phase) * 8) * dt + f.iy * dt;
      if (f.y > H + 22) {
        this._setAir(f, 'near', false);
      } else if (f.y < -28) {
        f.y = -28;
        f.iy = Math.max(0, f.iy);
      }
    }
    for (i = 0; i < this.mid.length; i++) {
      f = this.mid[i];
      f.ix *= decay;
      f.iy *= decay;
      f.x = wrapX(f.x + (wind * 0.92 + Math.sin(t * f.swaySpeed + f.phase) * f.swayAmp) * dt + f.ix * dt, 9);
      f.y += (f.speed + Math.sin(t * 1.05 + f.phase) * 7) * dt + f.iy * dt;
      if (f.y < -25) {
        f.y = -25;
        f.iy = Math.max(0, f.iy);
      }
      var col = clamp(Math.floor(f.x / this.cellW), 0, this.cols - 1);
      var curRow = Math.floor(f.y / this.cellH);
      if (!f.collidable && f.y >= f.passUntil) {
        if (curRow >= this.rows || !this._cellOccupied(col, curRow)) f.collidable = true;
      }
      var hitRow = -1;
      if (f.collidable) {
        if (curRow >= 0 && (curRow >= this.rows || this._cellOccupied(col, curRow))) {
          hitRow = Math.min(this.rows - 1, curRow);
        } else {
          var nextRow = Math.floor((f.y + this.cellH * 0.55) / this.cellH);
          if (nextRow >= this.rows) hitRow = this.rows - 1;
          else if (nextRow >= 0 && this._cellOccupied(col, nextRow)) hitRow = nextRow;
        }
      }
      if (hitRow >= 0) {
        var amount = o.clumpMin + Math.floor(this._rnd() * (o.clumpMax - o.clumpMin + 1));
        this._depositClump(col, hitRow - 1, amount);
        this._setAir(f, 'mid', false);
      }
    }
  };

  SnowEffect.prototype._settlePowder = function (i, c, r) {
    var cols = this.cols;
    var rows = this.rows;
    c = clamp(c, 0, cols - 1);
    var start = clamp(r, 0, rows - 1);
    var rr, cc, dx, dy, idx;
    for (rr = start; rr >= Math.max(0, start - 4); rr--) {
      idx = rr * cols + c;
      if (!this.obstacle[idx] && !this.snow[idx]) {
        this.snow[idx] = 1;
        this.snowDirty = true;
        this._killPowder(i);
        return true;
      }
    }
    for (var rad = 1; rad <= 3; rad++) {
      for (dy = -rad; dy <= rad; dy++) {
        for (dx = -rad; dx <= rad; dx++) {
          if (Math.max(Math.abs(dx), Math.abs(dy)) !== rad) continue;
          rr = start + dy;
          cc = c + dx;
          if (rr < 0 || rr >= rows || cc < 0 || cc >= cols) continue;
          idx = rr * cols + cc;
          if (!this.obstacle[idx] && !this.snow[idx]) {
            this.snow[idx] = 1;
            this.snowDirty = true;
            this._killPowder(i);
            return true;
          }
        }
      }
    }
    this._killPowder(i);
    return false;
  };

  SnowEffect.prototype._updatePowder = function (dt) {
    var n = this.options.maxPowder;
    var gravity = this.options.gravity;
    var drag = Math.exp(-this.options.powderDrag * dt);
    var W = this.width;
    var H = this.height;
    for (var i = 0; i < n; i++) {
      var life = this.pLife[i];
      if (life <= 0) continue;
      life -= dt;
      this.pLife[i] = life;
      if (life <= 0) {
        this.powderActive = Math.max(0, this.powderActive - 1);
        continue;
      }
      var vx = this.pVx[i] * drag;
      var vy = (this.pVy[i] + gravity * dt) * drag;
      var nx = this.pX[i] + vx * dt;
      var ny = this.pY[i] + vy * dt;
      this.pVx[i] = vx;
      this.pVy[i] = vy;
      this.pX[i] = nx;
      this.pY[i] = ny;
      if (nx < -this.cellW * 3 || nx > W + this.cellW * 3 || ny < -this.cellH * 10 || ny > H + this.cellH * 5) {
        this._killPowder(i);
        continue;
      }
      var c = Math.floor(nx / this.cellW);
      var r = Math.floor(ny / this.cellH);
      if (ny >= this.pSettleY[i] && (r >= this.rows || (c >= 0 && c < this.cols && r >= 0 && (this.obstacle[r * this.cols + c] || this.snow[r * this.cols + c])))) {
        this._settlePowder(i, c, r);
      }
    }
  };

  SnowEffect.prototype._simTick = function (dt) {
    var cols = this.cols;
    var rows = this.rows;
    var snow = this.snow;
    var obstacle = this.obstacle;
    var dir = (this.tick & 1) ? -1 : 1;
    var r, c, k, i, b, c2, side, diag;
    for (r = rows - 2; r >= 0; r--) {
      for (k = 0; k < cols; k++) {
        c = dir > 0 ? k : cols - 1 - k;
        i = r * cols + c;
        if (!snow[i]) continue;
        b = i + cols;
        if (!obstacle[b] && !snow[b]) {
          snow[i] = 0;
          snow[b] = 1;
          this.snowDirty = true;
          continue;
        }
        for (var t = 0; t < 2; t++) {
          c2 = c + (t === 0 ? dir : -dir);
          if (c2 < 0 || c2 >= cols) continue;
          side = i + (c2 - c);
          diag = b + (c2 - c);
          if (!obstacle[side] && !snow[side] && !obstacle[diag] && !snow[diag]) {
            snow[i] = 0;
            snow[diag] = 1;
            this.snowDirty = true;
            break;
          }
        }
      }
    }
    this.tick = (this.tick + 1) | 0;

    this.erosionAcc += dt;
    var erosionPeriod = 1 / this.options.erosionHz;
    while (this.erosionAcc >= erosionPeriod) {
      this.erosionAcc -= erosionPeriod;
      this._trimOverLimit();
    }
    this.slumpAcc += dt;
    var slumpPeriod = 1 / this.options.slumpHz;
    while (this.slumpAcc >= slumpPeriod) {
      this.slumpAcc -= slumpPeriod;
      this._slumpFloor();
    }
  };

  SnowEffect.prototype._trimOverLimit = function () {
    var cols = this.cols;
    var rows = this.rows;
    var snow = this.snow;
    var obstacle = this.obstacle;
    for (var c = 0; c < cols; c++) {
      var floors = 0;
      for (var r = rows - 1; r >= 0; r--) {
        if (snow[r * cols + c]) floors++;
        else break;
      }
      if (floors > this.floorLimit[c]) {
        var topFloorRow = rows - floors;
        this._removeCell(c, topFloorRow, (this._rnd() - 0.5) * 88, 14 + this._rnd() * 38, true);
      }
      for (r = 1; r < rows; r++) {
        var oi = r * cols + c;
        if (obstacle[oi] !== 1 && obstacle[oi] !== 2) continue;
        var above = (r - 1) * cols + c;
        if (!snow[above]) continue;
        var h = 0;
        var rr = r - 1;
        while (rr >= 0 && snow[rr * cols + c]) {
          h++;
          rr--;
        }
        if (h > this.letterLimit[c]) {
          this._removeCell(c, r - h, (this._rnd() - 0.5) * 76, 10 + this._rnd() * 32, true);
        }
      }
    }
  };

  SnowEffect.prototype._slumpFloor = function () {
    var cols = this.cols;
    var rows = this.rows;
    var snow = this.snow;
    var obstacle = this.obstacle;
    var h = new Int16Array(cols);
    for (var c = 0; c < cols; c++) {
      var n = 0;
      for (var r = rows - 1; r >= 0; r--) {
        if (snow[r * cols + c]) n++;
        else break;
      }
      h[c] = n;
    }
    for (c = 0; c < cols; c++) {
      if (h[c] <= 1) continue;
      var dirs;
      if (c === 0) dirs = [1];
      else if (c === cols - 1) dirs = [-1];
      else dirs = h[c - 1] <= h[c + 1] ? [-1, 1] : [1, -1];
      for (var t = 0; t < dirs.length; t++) {
        var dx = dirs[t];
        var nc = c + dx;
        var diff = h[c] - h[nc];
        if (diff < 1) continue;
        // У пола разрешаем мягкое сползание: на один ряд, если склон продолжается вниз.
        if (diff === 1) {
          var nn = nc + dx;
          if (nn < 0 || nn >= cols || h[nn] >= h[nc]) continue;
        }
        if (h[nc] + 1 > this.floorLimit[nc]) continue;
        var src = (rows - h[c]) * cols + c;
        var dst = (rows - h[nc] - 1) * cols + nc;
        if (!snow[src] || obstacle[dst] || snow[dst]) continue;
        snow[src] = 0;
        snow[dst] = 1;
        h[c]--;
        h[nc]++;
        this.snowDirty = true;
        break;
      }
    }
  };

  SnowEffect.prototype._brushAt = function (x, y, vx, vy) {
    var speed = Math.hypot(vx, vy);
    if (speed < this.options.wipeSpeedThreshold) return 0;
    var o = this.options;
    var radius = clamp(o.wipeMinRadius + speed * 0.026, o.wipeMinRadius, o.wipeMaxRadius);
    var cols = this.cols;
    var rows = this.rows;
    var cw = this.cellW;
    var ch = this.cellH;
    var c0 = clamp(Math.floor((x - radius) / cw), 0, cols - 1);
    var c1 = clamp(Math.floor((x + radius) / cw), 0, cols - 1);
    var r0 = clamp(Math.floor((y - radius) / ch), 0, rows - 1);
    var r1 = clamp(Math.floor((y + radius) / ch), 0, rows - 1);
    var cleared = 0;
    for (var r = r0; r <= r1; r++) {
      for (var c = c0; c <= c1; c++) {
        var idx = r * cols + c;
        if (!this.snow[idx]) continue;
        var px = (c + 0.5) * cw;
        var py = (r + 0.5) * ch;
        var dx = px - x;
        var dy = py - y;
        if (dx * dx + dy * dy > radius * radius) continue;
        this.snow[idx] = 0;
        this.snowDirty = true;
        cleared++;
        var a = Math.atan2(dy, dx);
        var scatter = 26 + this._rnd() * 82;
        this._spawnPowder(
          px + (this._rnd() - 0.5) * cw * 0.8,
          py + (this._rnd() - 0.5) * ch * 0.8,
          vx * 0.55 + Math.cos(a) * scatter + (this._rnd() - 0.5) * 55,
          vy * 0.32 + Math.sin(a) * scatter - 12 + (this._rnd() - 0.5) * 45
        );
      }
    }
    // Сдуваем также летящие слои: дальние — слабее, ближние — сильнее.
    this._pushFlakes(x, y, vx, vy, radius);
    return cleared;
  };

  SnowEffect.prototype._pushFlakes = function (x, y, vx, vy, radius) {
    var reach = radius + 14;
    var apply = function (list, strength) {
      for (var i = 0; i < list.length; i++) {
        var f = list[i];
        var dx = f.x - x;
        var dy = f.y - y;
        var d2 = dx * dx + dy * dy;
        if (d2 > reach * reach) continue;
        var d = Math.sqrt(d2) || 0.001;
        var k = 1 - d / reach;
        f.ix = clamp(f.ix + vx * strength * k + dx / d * 35 * k, -1500, 1500);
        f.iy = clamp(f.iy + vy * strength * 0.5 * k + dy / d * 25 * k - 10 * k, -1000, 1000);
      }
    };
    apply(this.far, 0.22);
    apply(this.mid, 0.64);
    apply(this.near, 1.0);
  };

  SnowEffect.prototype._explodeAt = function (x, y) {
    var radius = 23;
    var cw = this.cellW;
    var ch = this.cellH;
    var cols = this.cols;
    var rows = this.rows;
    var c0 = clamp(Math.floor((x - radius) / cw), 0, cols - 1);
    var c1 = clamp(Math.floor((x + radius) / cw), 0, cols - 1);
    var r0 = clamp(Math.floor((y - radius) / ch), 0, rows - 1);
    var r1 = clamp(Math.floor((y + radius) / ch), 0, rows - 1);
    var cells = [];
    var c, r, idx, px, py, dx, dy;
    for (r = r0; r <= r1; r++) {
      for (c = c0; c <= c1; c++) {
        idx = r * cols + c;
        if (!this.snow[idx]) continue;
        px = (c + 0.5) * cw;
        py = (r + 0.5) * ch;
        dx = px - x;
        dy = py - y;
        if (dx * dx + dy * dy <= radius * radius) cells.push([c, r]);
      }
    }
    if (cells.length < 2) return 0;
    for (var i = 0; i < cells.length; i++) {
      c = cells[i][0];
      r = cells[i][1];
      idx = r * cols + c;
      if (!this.snow[idx]) continue;
      this.snow[idx] = 0;
      this.snowDirty = true;
      px = (c + 0.5) * cw;
      py = (r + 0.5) * ch;
      dx = px - x;
      dy = py - y;
      var d = Math.hypot(dx, dy);
      var a = (d > 0.5 ? Math.atan2(dy, dx) : this._rnd() * TAU) + (this._rnd() - 0.5) * 0.55;
      var speed = 92 + this._rnd() * 95 + Math.min(1, d / radius) * 90;
      this._spawnPowder(
        px + (this._rnd() - 0.5) * cw * 0.6,
        py + (this._rnd() - 0.5) * ch * 0.6,
        Math.cos(a) * speed,
        Math.sin(a) * speed - 62 - this._rnd() * 70
      );
    }
    return cells.length;
  };

  SnowEffect.prototype.shake = function () {
    if (!this.ready || this.reduced || this.contextLost || this.destroyed) return false;
    this.shakeTime = this.options.shakeDuration;
    var maxRow = Math.min(this.rows - 1, this.titleBottomRow + 1);
    var settleAfterY = Math.min(this.rows - 1, this.titleBottomRow + 4) * this.cellH;
    for (var r = 0; r <= maxRow; r++) {
      for (var c = 0; c < this.cols; c++) {
        var idx = r * this.cols + c;
        if (!this.snow[idx]) continue;
        this.snow[idx] = 0;
        this.snowDirty = true;
        var x = (c + 0.5) * this.cellW + (this._rnd() - 0.5) * this.cellW * 0.7;
        var y = (r + 0.5) * this.cellH + (this._rnd() - 0.5) * this.cellH * 0.7;
        // Снег с заголовка не прилипает обратно к буквам: он осыпается вниз целиком.
        this._spawnPowder(x, y, (this._rnd() - 0.5) * 170, -18 + this._rnd() * 92, null, settleAfterY);
      }
    }
    return true;
  };

  SnowEffect.prototype._updateShake = function (dt) {
    if (this.shakeTime <= 0) {
      this.shakeX = this.shakeY = this.shakeRot = 0;
      return;
    }
    this.shakeTime = Math.max(0, this.shakeTime - dt);
    if (this.shakeTime <= 0) {
      this.shakeX = this.shakeY = this.shakeRot = 0;
      return;
    }
    var duration = this.options.shakeDuration;
    var progress = duration - this.shakeTime;
    var amp = Math.pow(this.shakeTime / duration, 1.35);
    this.shakeX = Math.sin(progress * 84) * 5.0 * amp;
    this.shakeY = Math.cos(progress * 67) * 1.7 * amp;
    this.shakeRot = Math.sin(progress * 59) * 0.0055 * amp;
  };

  SnowEffect.prototype._fillPoints = function () {
    var data = this.pointData;
    var o = 0;
    var i, f;
    var push = function (x, y, size, alpha, soft, tint) {
      data[o] = x;
      data[o + 1] = y;
      data[o + 2] = size;
      data[o + 3] = alpha;
      data[o + 4] = soft;
      data[o + 5] = tint;
      o += 6;
    };
    var farCount = this.far.length;
    for (i = 0; i < farCount; i++) {
      f = this.far[i];
      push(f.x, f.y, f.size, f.alpha, 0.58, 0);
    }
    for (i = 0; i < this.mid.length; i++) {
      f = this.mid[i];
      push(f.x, f.y, f.size, f.alpha, 0.46, 1);
    }
    for (i = 0; i < this.near.length; i++) {
      f = this.near[i];
      push(f.x, f.y, f.size, f.alpha, 1.0, 3);
    }
    for (i = 0; i < this.options.maxPowder; i++) {
      var life = this.pLife[i];
      if (life <= 0) continue;
      var alpha = this.pAlpha[i] * clamp(life / 0.38, 0, 1);
      push(this.pX[i], this.pY[i], this.pSize[i], alpha, 0.56, 2);
    }
    return { farCount: farCount, total: o / 6 };
  };

  SnowEffect.prototype._render = function () {
    if (!this.gl || !this.obstacle || this.contextLost || this.destroyed) return;
    var gl = this.gl;
    var u = this.uniforms;
    var W = this.width;
    var H = this.height;
    var farCount = 0;
    var total = 0;
    if (!this.reduced) {
      var packed = this._fillPoints();
      farCount = packed.farCount;
      total = packed.total;
      gl.bindBuffer(gl.ARRAY_BUFFER, this.pointBuffer);
      gl.bufferSubData(gl.ARRAY_BUFFER, 0, this.pointData, 0, total * 6);
    }

    gl.viewport(0, 0, this.canvas.width, this.canvas.height);
    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.enable(gl.BLEND);
    gl.blendFuncSeparate(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA, gl.ONE, gl.ONE_MINUS_SRC_ALPHA);

    gl.useProgram(this.programPoint);
    gl.uniform2f(u.point.res, W, H);
    gl.uniform1f(u.point.dpr, this.dpr);
    gl.uniform1f(u.point.maxPoint, this.maxPointSize);
    gl.bindVertexArray(this.pointVAO);

    // 1. Дальние мелкие снежинки — до заголовка.
    if (!this.reduced && farCount > 0) {
      gl.drawArrays(gl.POINTS, 0, farCount);
    }

    // 2. Заголовок из Canvas 2D-текстуры (с дрожанием при «Стряхнуть снег»).
    gl.useProgram(this.programTitle);
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, this.titleTexture);
    gl.uniform2f(u.title.res, W, H);
    gl.uniform2f(u.title.center, this.titleCenterX, this.titleCenterY);
    gl.uniform3f(u.title.shake, this.shakeX, this.shakeY, this.shakeRot);
    gl.bindVertexArray(this.quadVAO);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);

    // 3. Лежащий снег: сетка → 9-точечное размытие → порог → свет.
    gl.useProgram(this.programSnow);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.snowTexture);
    if (this.snowDirty) {
      gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
      gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, this.cols, this.rows, gl.RED, gl.UNSIGNED_BYTE, this.snow);
      gl.pixelStorei(gl.UNPACK_ALIGNMENT, 4);
      this.snowDirty = false;
    }
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, this.titleTexture);
    gl.uniform2f(u.snow.res, W, H);
    gl.uniform2f(u.snow.grid, this.cols, this.rows);
    gl.uniform1f(u.snow.time, this.reduced ? 0 : this.time);
    gl.uniform1f(u.snow.motion, this.reduced ? 0 : 1);
    gl.bindVertexArray(this.quadVAO);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);

    // 4. Средние, ближние и порошок — поверх сугробов.
    if (!this.reduced && total > farCount) {
      gl.useProgram(this.programPoint);
      gl.uniform2f(u.point.res, W, H);
      gl.uniform1f(u.point.dpr, this.dpr);
      gl.uniform1f(u.point.maxPoint, this.maxPointSize);
      gl.bindVertexArray(this.pointVAO);
      gl.drawArrays(gl.POINTS, farCount, total - farCount);
    }
    gl.bindVertexArray(null);
  };

  SnowEffect.prototype._canAnimate = function () {
    return !!(this.ready && !this.reduced && !this.contextLost && !this.destroyed && this.pageVisible && this.intersecting);
  };

  SnowEffect.prototype._frame = function (now) {
    this.raf = 0;
    if (!this._canAnimate()) return;
    var raw = this.lastFrame ? (now - this.lastFrame) / 1000 : 1 / 60;
    this.lastFrame = now;
    var dt = clamp(raw, 0.001, 0.05);
    this.time += dt;
    var step = 1 / this.options.simulationHz;
    this.accumulator += dt;
    var steps = 0;
    var maxSteps = Math.max(2, Math.ceil(0.06 * this.options.simulationHz));
    while (this.accumulator >= step && steps < maxSteps) {
      this._simTick(step);
      this.accumulator -= step;
      steps++;
    }
    if (this.accumulator > step * maxSteps) this.accumulator = 0;
    this._updateAir(dt);
    this._updatePowder(dt);
    this._updateShake(dt);
    this._render();
    this.raf = requestAnimationFrame(this._frameBound);
  };

  SnowEffect.prototype._startLoop = function () {
    if (this.raf || !this._canAnimate()) return;
    this.lastFrame = 0;
    this.accumulator = 0;
    if (!this._frameBound) this._frameBound = this._frame.bind(this);
    this.raf = requestAnimationFrame(this._frameBound);
  };

  SnowEffect.prototype._stopLoop = function () {
    if (this.raf) {
      cancelAnimationFrame(this.raf);
      this.raf = 0;
    }
  };

  SnowEffect.prototype._syncLoop = function () {
    if (this._canAnimate()) this._startLoop();
    else this._stopLoop();
  };

  SnowEffect.prototype._recordBounds = function () {
    var r = this.root.getBoundingClientRect();
    var h = window.innerHeight || document.documentElement.clientHeight || 0;
    var w = window.innerWidth || document.documentElement.clientWidth || 0;
    this.intersecting = r.bottom > 0 && r.top < h && r.right > 0 && r.left < w;
    this.pageVisible = document.visibilityState !== 'hidden';
  };

  SnowEffect.prototype._bindEvents = function () {
    var self = this;
    this._onPointerMove = function (event) {
      if (!self.ready || self.reduced || self.contextLost) return;
      if (event.pointerType === 'touch') return;
      var rect = self.canvas.getBoundingClientRect();
      var x = event.clientX - rect.left;
      var y = event.clientY - rect.top;
      if (x < 0 || y < 0 || x > self.width || y > self.height) {
        self.pointerLastT = 0;
        return;
      }
      var now = performance.now();
      if (!self.pointerLastT) {
        self.pointerLastX = x;
        self.pointerLastY = y;
        self.pointerLastT = now;
        return;
      }
      var elapsed = (now - self.pointerLastT) / 1000;
      if (elapsed < 0.007) return;
      var dx = x - self.pointerLastX;
      var dy = y - self.pointerLastY;
      self.pointerLastX = x;
      self.pointerLastY = y;
      self.pointerLastT = now;
      var vx = dx / elapsed;
      var vy = dy / elapsed;
      var speed = Math.hypot(vx, vy);
      if (speed > 5000) {
        vx *= 5000 / speed;
        vy *= 5000 / speed;
        speed = 5000;
      }
      if (speed >= self.options.wipeSpeedThreshold) self._brushAt(x, y, vx, vy);
    };
    this._onPointerDown = function (event) {
      if (event.pointerType === 'touch') return;
      var rect = self.canvas.getBoundingClientRect();
      var x = event.clientX - rect.left;
      var y = event.clientY - rect.top;
      if (x < 0 || y < 0 || x > self.width || y > self.height) {
        self.pointerLastT = 0;
        return;
      }
      self.pointerLastX = x;
      self.pointerLastY = y;
      self.pointerLastT = performance.now();
    };
    this._onPointerLeave = function () {
      self.pointerLastT = 0;
    };
    this._onPointerCancel = function () {
      self.pointerLastT = 0;
    };
    // Касание ведём отдельно: вертикальный жест не перехватываем (страница
    // прокручивается как обычно), а горизонтальное движение пальца сдувает снег.
    this._onTouchStart = function (event) {
      self.touchLastT = 0;
      self.touchMode = 0;
      if (!self.ready || self.reduced || self.contextLost || event.touches.length !== 1) {
        return;
      }
      var touch = event.touches[0];
      var rect = self.canvas.getBoundingClientRect();
      var x = touch.clientX - rect.left;
      var y = touch.clientY - rect.top;
      if (x < 0 || y < 0 || x > self.width || y > self.height) {
        return;
      }
      self.touchStartX = x;
      self.touchStartY = y;
      self.touchLastX = x;
      self.touchLastY = y;
      self.touchStartT = performance.now();
      self.touchLastT = self.touchStartT;
    };
    this._onTouchMove = function (event) {
      if (!self.ready || self.reduced || self.contextLost || self.touchLastT === 0 || event.touches.length !== 1) return;
      var touch = event.touches[0];
      var rect = self.canvas.getBoundingClientRect();
      var x = touch.clientX - rect.left;
      var y = touch.clientY - rect.top;
      if (x < 0 || y < 0 || x > self.width || y > self.height) {
        self.touchLastT = 0;
        self.touchMode = 2;
        return;
      }
      if (self.touchMode === 2) return;
      if (self.touchMode === 0) {
        var totalX = x - self.touchStartX;
        var totalY = y - self.touchStartY;
        if (totalX * totalX + totalY * totalY < 36) return;
        // Горизонтальное движение — это «кисть по снегу»: фиксируем жест и рисуем.
        // Вертикальное не трогаем: страница прокручивается как обычно.
        if (Math.abs(totalX) <= Math.abs(totalY) * 1.15) {
          self.touchMode = 2;
          self.touchLastT = 0;
          return;
        }
        self.touchMode = 1;
        self.touchLastX = self.touchStartX;
        self.touchLastY = self.touchStartY;
        self.touchLastT = self.touchStartT;
      }
      if (self.touchMode !== 1) return;
      if (event.cancelable) event.preventDefault();
      var now = performance.now();
      var elapsed = (now - self.touchLastT) / 1000;
      if (elapsed < 0.007) return;
      var vx = (x - self.touchLastX) / elapsed;
      var vy = (y - self.touchLastY) / elapsed;
      self.touchLastX = x;
      self.touchLastY = y;
      self.touchLastT = now;
      var speed = Math.hypot(vx, vy);
      if (speed > 5000) {
        vx *= 5000 / speed;
        vy *= 5000 / speed;
      }
      if (speed >= self.options.wipeSpeedThreshold) self._brushAt(x, y, vx, vy);
    };
    this._onTouchEnd = function () {
      self.touchLastT = 0;
      self.touchMode = 0;
    };
    this._onClick = function (event) {
      if (!self.ready || self.reduced || self.contextLost || event.defaultPrevented) return;
      if (typeof event.button === 'number' && event.button !== 0) return;
      var target = event.target;
      if (target && target.closest && target.closest('a,button,input,select,textarea,label,figure,iframe')) return;
      var rect = self.canvas.getBoundingClientRect();
      var x = event.clientX - rect.left;
      var y = event.clientY - rect.top;
      if (x < 0 || y < 0 || x > self.width || y > self.height) return;
      self._explodeAt(x, y);
    };
    this._onShakeClick = function () {
      self.shake();
    };
    this._onVisibility = function () {
      self.pageVisible = document.visibilityState !== 'hidden';
      self._syncLoop();
    };
    this._onResize = function () {
      self._scheduleSetup();
    };
    this._onMediaChange = function (event) {
      self.reduced = !!event.matches;
      if (self.button) self.button.disabled = self.reduced;
      if (self.reduced) {
        self._stopLoop();
        self._resetPowder();
        self.shakeTime = 0;
        self.shakeX = self.shakeY = self.shakeRot = 0;
        self._render();
      } else {
        self.lastFrame = 0;
        self.accumulator = 0;
        self._syncLoop();
      }
    };
    this.hero.addEventListener('pointermove', this._onPointerMove, { passive: true });
    this.hero.addEventListener('pointerdown', this._onPointerDown, { passive: true });
    this.hero.addEventListener('pointerleave', this._onPointerLeave, { passive: true });
    this.hero.addEventListener('pointercancel', this._onPointerCancel, { passive: true });
    this.hero.addEventListener('touchstart', this._onTouchStart, { passive: true });
    this.hero.addEventListener('touchmove', this._onTouchMove, { passive: false });
    this.hero.addEventListener('touchend', this._onTouchEnd, { passive: true });
    this.hero.addEventListener('touchcancel', this._onTouchEnd, { passive: true });
    this.hero.addEventListener('click', this._onClick);
    this.button.addEventListener('click', this._onShakeClick);
    document.addEventListener('visibilitychange', this._onVisibility);
    window.addEventListener('resize', this._onResize, { passive: true });
    if (this.mediaQuery) {
      if (this.mediaQuery.addEventListener) this.mediaQuery.addEventListener('change', this._onMediaChange);
      else if (this.mediaQuery.addListener) this.mediaQuery.addListener(this._onMediaChange);
    }
  };

  SnowEffect.prototype._observe = function () {
    var self = this;
    if ('ResizeObserver' in window) {
      this.resizeObserver = new ResizeObserver(function () {
        if (!self.ready || self.destroyed || self.contextLost) return;
        var rect = self.canvas.getBoundingClientRect();
        var dpr = Math.min(self.options.maxDpr, Math.max(1, window.devicePixelRatio || 1));
        if (Math.abs(rect.width - self.width) > 0.35 || Math.abs(rect.height - self.height) > 0.35 || Math.abs(dpr - self.dpr) > 0.01) {
          self._scheduleSetup();
        }
      });
      this.resizeObserver.observe(this.root);
    }
    if ('IntersectionObserver' in window) {
      this.intersectionObserver = new IntersectionObserver(function (entries) {
        if (!entries.length) return;
        self.intersecting = entries[0].isIntersecting;
        self._syncLoop();
      }, { threshold: 0.01 });
      this.intersectionObserver.observe(this.root);
    }
  };

  SnowEffect.prototype._scheduleSetup = function () {
    if (this.resizeRaf || this.destroyed || this.contextLost) return;
    var self = this;
    this.resizeRaf = requestAnimationFrame(function () {
      self.resizeRaf = 0;
      if (!self.ready || self.destroyed || self.contextLost) return;
      var rootWidth = self.root.getBoundingClientRect().width;
      var wantedPadding = self._floorPadding(rootWidth);
      var currentPadding = parseFloat(getComputedStyle(self.root).getPropertyValue('--snow-floor')) || 0;
      if (Math.abs(wantedPadding - currentPadding) >= 0.5) {
        self.root.style.setProperty('--snow-floor', wantedPadding + 'px');
      }
      try {
        self._setupRenderer();
      } catch (error) {
        self._abort(error);
        return;
      }
      if (!self.reduced) {
        self.lastFrame = 0;
        self.accumulator = 0;
      }
      self._render();
      self._syncLoop();
    });
  };

  SnowEffect.prototype.advance = function (seconds) {
    if (!this.ready || this.reduced || this.contextLost || this.destroyed) return this.getStats();
    var total = clamp(Math.round(seconds * 60), 0, 36000);
    var step = 1 / 60;
    for (var i = 0; i < total; i++) {
      this.time += step;
      this._simTick(step);
      this._updateAir(step);
      this._updatePowder(step);
      if (this.shakeTime > 0) this._updateShake(step);
    }
    this._render();
    this.lastFrame = 0;
    this.accumulator = 0;
    return this.getStats();
  };

  SnowEffect.prototype.getStats = function () {
    if (!this.obstacle) {
      return { ready: false, supported: this.supported, reducedMotion: this.reduced };
    }
    var snowCells = 0;
    var titleSnow = 0;
    var maxFloor = 0;
    for (var c = 0; c < this.cols; c++) {
      var fh = 0;
      for (var r = this.rows - 1; r >= 0; r--) {
        if (this.snow[r * this.cols + c]) fh++;
        else break;
      }
      if (fh > maxFloor) maxFloor = fh;
    }
    for (var rr = 0; rr < this.rows; rr++) {
      for (var cc = 0; cc < this.cols; cc++) {
        if (!this.snow[rr * this.cols + cc]) continue;
        snowCells++;
        if (rr <= this.titleBottomRow + 1) titleSnow++;
      }
    }
    var minLimit = 1000000;
    var maxLimit = 0;
    for (c = 0; c < this.cols; c++) {
      if (this.floorLimit[c] < minLimit) minLimit = this.floorLimit[c];
      if (this.floorLimit[c] > maxLimit) maxLimit = this.floorLimit[c];
    }
    return {
      ready: this.ready,
      supported: this.supported,
      reducedMotion: this.reduced,
      running: !!this.raf,
      visible: this.intersecting && this.pageVisible,
      width: this.width,
      height: this.height,
      dpr: this.dpr,
      cols: this.cols,
      rows: this.rows,
      cellW: this.cellW,
      cellH: this.cellH,
      totalCells: this.cols * this.rows,
      snowCells: snowCells,
      titleSnowCells: titleSnow,
      fillRatio: snowCells / (this.cols * this.rows),
      floorMaxRows: maxFloor,
      floorLimitMin: minLimit,
      floorLimitMax: maxLimit,
      powder: this.powderActive,
      maxPowder: this.options.maxPowder,
      flakes: {
        far: this.far ? this.far.length : 0,
        mid: this.mid ? this.mid.length : 0,
        near: this.near ? this.near.length : 0
      },
      titleBottomRow: this.titleBottomRow,
      canvasPixels: [this.canvas.width, this.canvas.height]
    };
  };

  SnowEffect.prototype.destroy = function () {
    if (this.destroyed) return;
    this.destroyed = true;
    this.ready = false;
    this._stopLoop();
    if (this.resizeRaf) cancelAnimationFrame(this.resizeRaf);
    this.resizeRaf = 0;
    if (this.hero) {
      if (this._onPointerMove) this.hero.removeEventListener('pointermove', this._onPointerMove);
      if (this._onPointerDown) this.hero.removeEventListener('pointerdown', this._onPointerDown);
      if (this._onPointerLeave) this.hero.removeEventListener('pointerleave', this._onPointerLeave);
      if (this._onPointerCancel) this.hero.removeEventListener('pointercancel', this._onPointerCancel);
      if (this._onTouchStart) this.hero.removeEventListener('touchstart', this._onTouchStart);
      if (this._onTouchMove) this.hero.removeEventListener('touchmove', this._onTouchMove);
      if (this._onTouchEnd) {
        this.hero.removeEventListener('touchend', this._onTouchEnd);
        this.hero.removeEventListener('touchcancel', this._onTouchEnd);
      }
      if (this._onClick) this.hero.removeEventListener('click', this._onClick);
    }
    if (this.button) {
      if (this._onShakeClick) this.button.removeEventListener('click', this._onShakeClick);
      if (this.button.parentNode) this.button.parentNode.removeChild(this.button);
    }
    if (this.canvas) {
      if (this._onContextLost) this.canvas.removeEventListener('webglcontextlost', this._onContextLost);
      if (this.canvas.parentNode) this.canvas.parentNode.removeChild(this.canvas);
    }
    if (this.resizeObserver) this.resizeObserver.disconnect();
    if (this.intersectionObserver) this.intersectionObserver.disconnect();
    if (this._onVisibility) document.removeEventListener('visibilitychange', this._onVisibility);
    if (this._onResize) window.removeEventListener('resize', this._onResize);
    if (this.mediaQuery) {
      if (this._onMediaChange) {
        if (this.mediaQuery.removeEventListener) this.mediaQuery.removeEventListener('change', this._onMediaChange);
        else if (this.mediaQuery.removeListener) this.mediaQuery.removeListener(this._onMediaChange);
      }
    }
    if (this.root) {
      this.root.classList.remove('snowfall-ready');
      this.root.classList.remove('snowfall-failed');
      this.root.style.removeProperty('--snow-overhang');
      this.root.style.removeProperty('--snow-floor');
    }
    if (this.title) this.title.removeAttribute('data-holiday-title-raster');
    if (this.gl) {
      try {
        if (this.quadBuffer) this.gl.deleteBuffer(this.quadBuffer);
        if (this.pointBuffer) this.gl.deleteBuffer(this.pointBuffer);
        if (this.quadVAO) this.gl.deleteVertexArray(this.quadVAO);
        if (this.pointVAO) this.gl.deleteVertexArray(this.pointVAO);
        if (this.snowTexture) this.gl.deleteTexture(this.snowTexture);
        if (this.titleTexture) this.gl.deleteTexture(this.titleTexture);
        if (this.programTitle) this.gl.deleteProgram(this.programTitle);
        if (this.programSnow) this.gl.deleteProgram(this.programSnow);
        if (this.programPoint) this.gl.deleteProgram(this.programPoint);
        var lose = this.gl.getExtension('WEBGL_lose_context');
        if (lose) lose.loseContext();
      } catch (error) { /* контекст мог быть уже потерян */ }
    }
    this.far = [];
    this.mid = [];
    this.near = [];
    this.snow = null;
    this.obstacle = null;
    this.floorLimit = null;
    this.letterLimit = null;
    this.pointData = new Float32Array(0);
    this.titleCanvas.width = this.titleCanvas.height = 0;
    this.maskCanvas.width = this.maskCanvas.height = 0;
    this.gl = null;
    this.button = null;
    this.canvas = null;
    var list = HolidaySnow.instances;
    var at = list.indexOf(this);
    if (at >= 0) list.splice(at, 1);
  };

  var HolidaySnow = {
    version: '1.0',
    defaults: DEFAULTS,
    instances: [],
    create: function (root, options) {
      if (typeof root === 'string') root = document.querySelector(root);
      if (!root) throw new Error('HolidaySnow: не найден корневой элемент');
      var instance = new SnowEffect(root, options);
      this.instances.push(instance);
      return instance;
    },
    init: function (root, options) {
      var instance = this.create(root, options);
      instance.init();
      return instance;
    },
    initAll: function () {
      if (!document || !document.querySelectorAll) return [];
      var roots = document.querySelectorAll('[data-holiday-snow]:not([data-holiday-snow="off"])');
      if (!roots.length) return [];
      var created = [];
      for (var i = 0; i < roots.length; i++) {
        var existing = this.instances.some(function (item) { return item.root === roots[i]; });
        if (!existing) created.push(this.init(roots[i]));
      }
      return created;
    }
  };

  window.HolidaySnow = HolidaySnow;

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', function () { HolidaySnow.initAll(); }, { once: true });
  } else {
    HolidaySnow.initAll();
  }
})();
