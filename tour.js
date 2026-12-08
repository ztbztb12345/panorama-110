(() => {
  'use strict';

  const rooms = [
    { id: 'living', name: '客餐厅', map: [55.5, 67], view: [0, 0, 67] },
    { id: 'entry', name: '玄关', map: [43.5, 50], view: [22, 1, 72] },
    { id: 'kitchen', name: '厨房', map: [55.5, 29], view: [0, 3, 76] },
    { id: 'master', name: '主卧', map: [74.5, 69], view: [-12, 1, 71] },
    { id: 'south', name: '次卧', map: [36.8, 69], view: [0, 0, 76] },
    { id: 'north', name: '北次卧', map: [70.4, 28.5], view: [0, 0, 76] },
    { id: 'ensuite', name: '主卫', map: [76.6, 57.1], view: [-9, 4, 91] },
    { id: 'bath', name: '公卫', map: [71.6, 46], view: [-12, 1, 84] }
  ];
  const byId = (id) => document.getElementById(id);
  const tour = byId('tour');
  const canvas = byId('panorama');
  const status = byId('message');
  const plan = byId('floorplan');
  const planToggle = byId('plan-toggle');
  const colorButtons = [...document.querySelectorAll('[data-color]')];
  const fullscreen = byId('fullscreen');
  const roomButtons = new Map();
  const planButtons = new Map();
  const panelPaths = window.panelPaths;
  const whiteWallMaps = window.whiteWallMaps ?? {};
  const asset = (name) => window.offlineAssets?.[name] ?? `assets/${name}`;
  const deg = Math.PI / 180;
  const clamp = (value, min, max) => Math.max(min, Math.min(max, value));
  const pointers = new Map();
  let current = rooms[0];
  let color = 'warm';
  let yaw = 0;
  let pitch = 0;
  let fov = 67;
  let pendingFrame = 0;
  let loadingId = 0;
  let visibleRoom = null;
  let whiteWallReady = false;
  let hdController;

  function message(text) {
    status.textContent = text;
    status.hidden = !text;
  }

  const vertex = `
    attribute vec2 aPosition;
    varying vec2 vPosition;
    void main() {
      vPosition = aPosition;
      gl_Position = vec4(aPosition, 0.0, 1.0);
    }
  `;
  const fragment = `
    #ifdef GL_FRAGMENT_PRECISION_HIGH
    precision highp float;
    #else
    precision mediump float;
    #endif
    varying vec2 vPosition;
    uniform sampler2D uImage;
    uniform sampler2D uMask;
    uniform samplerCube uHd;
    uniform sampler2D uWhiteWalls;
    uniform vec2 uScale;
    uniform vec2 uYaw;
    uniform vec2 uPitch;
    uniform float uWarm;
    uniform bool uWhite;
    uniform float uImageSide;
    uniform float uPaintSide;
    uniform bool uShowHd;

    vec3 cubeFace(vec3 ray) {
      vec3 a = abs(ray);
      if (a.z >= a.x && a.z >= a.y) {
        if (ray.z > 0.0) return vec3(vec2(ray.x, -ray.y) / a.z, 0.0);
        return vec3(vec2(-ray.x, -ray.y) / a.z, 2.0);
      }
      if (a.x >= a.y) {
        if (ray.x > 0.0) return vec3(vec2(-ray.z, -ray.y) / a.x, 1.0);
        return vec3(vec2(ray.z, -ray.y) / a.x, 3.0);
      }
      if (ray.y > 0.0) return vec3(vec2(ray.x, ray.z) / a.y, 4.0);
      return vec3(vec2(ray.x, -ray.z) / a.y, 5.0);
    }

    vec2 atlasUV(vec3 face, float side) {
      vec2 grid = vec2(mod(face.z, 3.0), floor(face.z / 3.0));
      vec2 texel = clamp(0.5 + 0.5 * face.xy, 0.5 / side, 1.0 - 0.5 / side);
      return (grid + texel) / vec2(3.0, 2.0);
    }

    void main() {
      vec3 ray = vec3(vPosition * uScale, 1.0);
      float aroundY = ray.y * uPitch.x + ray.z * uPitch.y;
      float aroundZ = ray.z * uPitch.x - ray.y * uPitch.y;
      vec3 direction = vec3(ray.x * uYaw.x + aroundZ * uYaw.y,
        aroundY, aroundZ * uYaw.x - ray.x * uYaw.y);
      vec3 face = cubeFace(direction);
      vec3 source = uShowHd ? textureCube(uHd, direction).rgb
        : texture2D(uImage, atlasUV(face, uImageSide)).rgb;
      vec2 mask = texture2D(uMask, atlasUV(face, 512.0)).rg;
      float light = dot(source, vec3(0.2126, 0.7152, 0.0722));
      float saturation = max(source.r, max(source.g, source.b))
        - min(source.r, min(source.g, source.b));
      float woodWeight = smoothstep(0.09, 0.21, light) * (1.0 - smoothstep(0.36, 0.52, saturation));
      float lightWeight = smoothstep(0.16, 0.36, light) * (1.0 - smoothstep(0.22, 0.38, saturation));
      vec3 greigeWood = light * vec3(1.049, 0.981, 0.903) + (source - vec3(light)) * 0.10;
      vec3 greigeLight = light * vec3(0.939, 0.868, 0.794) + (source - vec3(light)) * 0.12;
      vec3 outputColor = mix(source, greigeWood, uWarm * mask.r * woodWeight);
      outputColor = mix(outputColor, greigeLight, uWarm * mask.g * lightWeight);
      if (uWhite) {
        // Red covers replacement panels and blue covers ceilings. Green
        // stores panel luminance, or plaster coverage where there is no panel.
        vec3 paint = texture2D(uWhiteWalls, atlasUV(face, uPaintSide)).rgb;
        float lift = 0.31 * (1.0 - light) * smoothstep(0.15, 0.57, light);
        float warmth = mix(0.16, 0.53, smoothstep(0.65, 0.95, light));
        vec3 ceiling = (light + lift) * vec3(1.012, 1.0, 0.982) + (source - vec3(light)) * warmth;
        float ceilingWeight = (1.0 - smoothstep(0.22, 0.42, saturation)) * smoothstep(0.10, 0.27, light);
        vec3 whiteTint = vec3(1.014, 1.0, 0.974);
        vec3 plaster = (light + 0.10 * (1.0 - light) * smoothstep(0.15, 0.50, light)) * whiteTint;
        float plasterWeight = max(paint.g - paint.r, 0.0) * smoothstep(0.12, 0.30, light) * 0.82;
        vec3 base = mix(source, ceiling, paint.b * ceilingWeight);
        outputColor = mix(base, plaster, plasterWeight) * (1.0 - paint.r)
          + min(paint.g, paint.r) * whiteTint;
      }
      gl_FragColor = vec4(outputColor, 1.0);
    }
  `;

  function startRenderer() {
    const gl = canvas.getContext('webgl', { alpha: false, antialias: false });
    if (!gl || gl.getParameter(gl.MAX_TEXTURE_SIZE) < 3072) return null;

    function shader(type, source) {
      const compiled = gl.createShader(type);
      gl.shaderSource(compiled, source);
      gl.compileShader(compiled);
      if (!gl.getShaderParameter(compiled, gl.COMPILE_STATUS)) {
        throw new Error(gl.getShaderInfoLog(compiled));
      }
      return compiled;
    }

    const program = gl.createProgram();
    gl.attachShader(program, shader(gl.VERTEX_SHADER, vertex));
    gl.attachShader(program, shader(gl.FRAGMENT_SHADER, fragment));
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
      throw new Error(gl.getProgramInfoLog(program));
    }
    gl.useProgram(program);
    gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
    const position = gl.getAttribLocation(program, 'aPosition');
    gl.enableVertexAttribArray(position);
    gl.vertexAttribPointer(position, 2, gl.FLOAT, false, 0, 0);
    const uniforms = Object.fromEntries(['uImage', 'uMask', 'uHd', 'uWhiteWalls', 'uScale', 'uYaw', 'uPitch',
      'uWarm', 'uWhite', 'uImageSide', 'uPaintSide', 'uShowHd']
      .map((name) => [name, gl.getUniformLocation(program, name)]));
    gl.uniform1i(uniforms.uImage, 0);
    gl.uniform1i(uniforms.uMask, 1);
    gl.uniform1i(uniforms.uHd, 2);
    gl.uniform1i(uniforms.uWhiteWalls, 3);

    for (const unit of [0, 1, 3]) {
      gl.activeTexture(gl.TEXTURE0 + unit);
      gl.bindTexture(gl.TEXTURE_2D, gl.createTexture());
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    }
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array(4));
    gl.activeTexture(gl.TEXTURE2);
    gl.bindTexture(gl.TEXTURE_CUBE_MAP, gl.createTexture());
    gl.texParameteri(gl.TEXTURE_CUBE_MAP, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_CUBE_MAP, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_CUBE_MAP, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_CUBE_MAP, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    const faceTargets = [
      gl.TEXTURE_CUBE_MAP_POSITIVE_Z, gl.TEXTURE_CUBE_MAP_POSITIVE_X,
      gl.TEXTURE_CUBE_MAP_NEGATIVE_Z, gl.TEXTURE_CUBE_MAP_NEGATIVE_X,
      gl.TEXTURE_CUBE_MAP_POSITIVE_Y, gl.TEXTURE_CUBE_MAP_NEGATIVE_Y
    ];
    for (const target of faceTargets) {
      gl.texImage2D(target, 0, gl.RGBA, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array(4));
    }

    const maskCanvas = document.createElement('canvas');
    maskCanvas.width = 1536;
    maskCanvas.height = 1024;
    const maskContext = maskCanvas.getContext('2d', { alpha: false });
    maskContext.scale(1.6, 1.6);

    function loadTexture(unit, source) {
      gl.activeTexture(gl.TEXTURE0 + unit);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, source);
      const error = gl.getError();
      if (error !== gl.NO_ERROR) throw new Error(`WebGL texture upload failed (${error})`);
    }

    return {
      supportsHd: gl.getParameter(gl.MAX_CUBE_MAP_TEXTURE_SIZE) >= 2048,
      setRoom(img, id) {
        maskContext.fillStyle = 'black';
        maskContext.fillRect(0, 0, 960, 640);
        for (const [face, material, path] of panelPaths[id] ?? []) {
          maskContext.save();
          maskContext.beginPath();
          maskContext.rect(face % 3 * 320, Math.floor(face / 3) * 320, 320, 320);
          maskContext.clip();
          maskContext.fillStyle = material === 'wood' ? '#ff0000' : '#00ff00';
          maskContext.fill(new Path2D(path), 'evenodd');
          maskContext.restore();
        }
        loadTexture(0, img);
        loadTexture(1, maskCanvas);
        gl.uniform1f(uniforms.uImageSide, img.naturalWidth / 3);
        gl.uniform1i(uniforms.uShowHd, 0);
        canvas.dataset.quality = 'standard';
      },
      loadFace(index, img) {
        gl.activeTexture(gl.TEXTURE2);
        gl.texImage2D(faceTargets[index], 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, img);
        const error = gl.getError();
        if (error !== gl.NO_ERROR) throw new Error(`WebGL cube upload failed (${error})`);
      },
      setWhiteWalls(img) {
        let texture = img;
        const maxSide = Math.floor(gl.getParameter(gl.MAX_TEXTURE_SIZE) / 3);
        if (img.naturalWidth > maxSide * 3) {
          texture = document.createElement('canvas');
          texture.width = maxSide * 3;
          texture.height = maxSide * 2;
          texture.getContext('2d').drawImage(img, 0, 0, texture.width, texture.height);
        }
        loadTexture(3, texture);
        gl.uniform1f(uniforms.uPaintSide, texture.width / 3);
      },
      showHd() {
        gl.uniform1i(uniforms.uShowHd, 1);
        canvas.dataset.quality = 'hd';
      },
      render() {
        const ratio = Math.min(window.devicePixelRatio || 1, 2);
        const rect = canvas.getBoundingClientRect();
        const width = Math.max(1, Math.round(rect.width * ratio));
        const height = Math.max(1, Math.round(rect.height * ratio));
        if (canvas.width !== width || canvas.height !== height) {
          canvas.width = width;
          canvas.height = height;
        }
        gl.viewport(0, 0, width, height);
        const aspect = width / height;
        const tangent = Math.tan(fov * deg / 2);
        const vertical = tangent / Math.max(1, aspect);
        gl.uniform2f(uniforms.uScale, vertical * aspect, vertical);
        gl.uniform2f(uniforms.uYaw, Math.cos(yaw * deg), Math.sin(yaw * deg));
        gl.uniform2f(uniforms.uPitch, Math.cos(pitch * deg), Math.sin(pitch * deg));
        gl.uniform1f(uniforms.uWarm, color === 'warm' ? 1 : 0);
        gl.uniform1i(uniforms.uWhite, whiteWallReady && color === 'white' ? 1 : 0);
        gl.drawArrays(gl.TRIANGLES, 0, 3);
      }
    };
  }

  function requestDraw() {
    if (!pendingFrame && renderer && visibleRoom) {
      pendingFrame = requestAnimationFrame(() => {
        pendingFrame = 0;
        if (visibleRoom) renderer?.render();
      });
    }
  }

  function resetView() {
    [yaw, pitch, fov] = current.view;
    requestDraw();
  }

  function updatePalette() {
    const warmAvailable = Boolean(panelPaths[current.id]) && Boolean(renderer);
    const whiteAvailable = whiteWallReady && Boolean(renderer);
    const available = warmAvailable || whiteAvailable;
    const effective = (color === 'white' && !whiteAvailable) || (color === 'warm' && !warmAvailable)
      ? 'original' : color;
    for (const button of colorButtons) {
      const variant = button.dataset.color;
      button.disabled = variant === 'white' ? !whiteAvailable : variant === 'warm' ? !warmAvailable : !available;
      button.setAttribute('aria-pressed', String(variant === effective));
    }
    byId('palette-note').textContent = available ? '效果示意' : renderer ? '正在准备方案' : '当前浏览器仅显示预览';
  }

  async function uploadFace(blob, index, target, signal) {
    if (typeof createImageBitmap === 'function') {
      const bitmap = await createImageBitmap(blob);
      try {
        if (!signal.aborted) target.loadFace(index, bitmap);
      } finally {
        bitmap.close();
      }
      return;
    }
    const img = new Image();
    const url = URL.createObjectURL(blob);
    try {
      await new Promise((resolve, reject) => {
        img.onload = resolve;
        img.onerror = reject;
        img.src = url;
      });
      if (!signal.aborted) target.loadFace(index, img);
    } finally {
      URL.revokeObjectURL(url);
    }
  }

  async function loadHd(room, target, signal) {
    const detail = byId('quality-status');
    detail.textContent = '正在加载高清';
    try {
      const faces = await Promise.all(Array.from({ length: 6 }, async (_, i) => {
        const response = await fetch(asset(`${room.id}-hd-${i}.webp`), { signal });
        if (!response.ok) throw new Error(`HD image HTTP ${response.status}`);
        return response.blob();
      }));
      for (const [index, blob] of faces.entries()) {
        if (signal.aborted) return;
        await uploadFace(blob, index, target, signal);
      }
      if (signal.aborted) return;
      target.showHd();
      detail.textContent = '';
      requestDraw();
    } catch (error) {
      if (signal.aborted) return;
      console.warn(error);
      detail.textContent = '当前为标准画质';
    }
  }

  function roomSelected(room) {
    hdController?.abort();
    hdController = null;
    byId('quality-status').textContent = '';
    current = room;
    whiteWallReady = false;
    byId('room-name').textContent = room.name;
    for (const map of [roomButtons, planButtons]) {
      for (const [id, button] of map) button.setAttribute('aria-current', String(id === room.id));
    }
    updatePalette();
    const token = ++loadingId;
    visibleRoom = null;
    resetView();
    const stage = canvas.parentElement;
    stage.style.backgroundImage = `url("${asset(`${room.id}-thumb.jpg`)}")`;
    canvas.hidden = true;

    if (!renderer) {
      message('当前浏览器无法加载 720° 全景。请用支持 WebGL 的浏览器打开。');
      return;
    }
    message('正在加载全景…');
    const img = new Image();
    img.onload = () => {
      if (token !== loadingId) return;
      try {
        renderer.setRoom(img, room.id);
        visibleRoom = room;
        canvas.hidden = false;
        renderer.render();
        message('');
        if (renderer.supportsHd) {
          hdController = new AbortController();
          void loadHd(room, renderer, hdController.signal);
        }
      } catch (error) {
        console.error(error);
        message('全景渲染失败，点选当前空间可重试。');
      }
    };
    img.onerror = () => {
      if (token === loadingId) message('贴图加载失败，点选当前空间可重试。');
    };
    img.src = asset(`${room.id}.jpg`);
    const whiteWallMap = whiteWallMaps[room.id];
    if (whiteWallMap) {
      const overlay = new Image();
      overlay.onload = () => {
        if (token !== loadingId) return;
        try {
          renderer.setWhiteWalls(overlay);
          whiteWallReady = true;
          updatePalette();
          requestDraw();
        } catch (error) {
          console.warn(error);
        }
      };
      overlay.src = whiteWallMap;
    }
  }

  function togglePlan(open) {
    plan.hidden = !open;
    planToggle.setAttribute('aria-expanded', String(open));
    if (open && !byId('plan-image').hasAttribute('src')) byId('plan-image').src = asset('plan.webp');
  }

  for (const room of rooms) {
    const tile = document.createElement('button');
    const name = document.createElement('span');
    tile.className = 'room';
    tile.type = 'button';
    tile.style.setProperty('--thumb', `url("${asset(`${room.id}-thumb.jpg`)}")`);
    name.textContent = room.name;
    tile.append(name);
    tile.addEventListener('click', () => roomSelected(room));
    byId('rooms').append(tile);
    roomButtons.set(room.id, tile);

    const marker = document.createElement('button');
    marker.type = 'button';
    marker.className = 'plan-marker';
    marker.style.left = `${room.map[0]}%`;
    marker.style.top = `${room.map[1]}%`;
    marker.textContent = room.name;
    marker.title = room.name;
    marker.setAttribute('aria-label', room.name);
    marker.addEventListener('click', () => {
      roomSelected(room);
      togglePlan(false);
      planToggle.focus();
    });
    byId('plan-body').append(marker);
    planButtons.set(room.id, marker);
  }

  let renderer;
  try {
    renderer = startRenderer();
  } catch (error) {
    console.error(error);
  }
  canvas.addEventListener('webglcontextlost', (event) => {
    event.preventDefault();
    renderer = null;
    roomSelected(current);
  });
  canvas.addEventListener('webglcontextrestored', () => {
    renderer = startRenderer();
    roomSelected(current);
  });

  function zoom(multiplier) {
    fov = clamp(fov * multiplier, 15, 120);
    requestDraw();
  }

  function pointerDistance() {
    const [first, second] = pointers.values();
    return Math.hypot(first.x - second.x, first.y - second.y);
  }

  canvas.addEventListener('pointerdown', (event) => {
    if (event.button > 0 || pointers.size === 2) return;
    canvas.setPointerCapture(event.pointerId);
    pointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
    canvas.classList.add('dragging');
  });
  canvas.addEventListener('pointermove', (event) => {
    const previous = pointers.get(event.pointerId);
    if (!previous) return;
    const oldDistance = pointers.size === 2 ? pointerDistance() : 0;
    pointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
    if (oldDistance) {
      zoom(oldDistance / Math.max(10, pointerDistance()));
      return;
    }
    const sensitivity = fov / Math.max(canvas.clientWidth, canvas.clientHeight);
    yaw = (yaw - (event.clientX - previous.x) * sensitivity) % 360;
    pitch = clamp(pitch + (event.clientY - previous.y) * sensitivity, -90, 90);
    requestDraw();
  });
  for (const event of ['pointerup', 'pointercancel', 'lostpointercapture']) {
    canvas.addEventListener(event, (input) => {
      pointers.delete(input.pointerId);
      if (!pointers.size) canvas.classList.remove('dragging');
    });
  }
  canvas.addEventListener('wheel', (event) => {
    event.preventDefault();
    zoom(event.deltaY > 0 ? 1.09 : 0.92);
  }, { passive: false });
  canvas.addEventListener('keydown', (event) => {
    switch (event.key) {
      case 'ArrowLeft': yaw -= 7; break;
      case 'ArrowRight': yaw += 7; break;
      case 'ArrowUp': pitch = clamp(pitch + 7, -90, 90); break;
      case 'ArrowDown': pitch = clamp(pitch - 7, -90, 90); break;
      case '+': case '=': zoom(0.9); break;
      case '-': zoom(1.11); break;
      case 'Home': resetView(); break;
      default: return;
    }
    event.preventDefault();
    requestDraw();
  });
  byId('zoom-in').addEventListener('click', () => zoom(0.82));
  byId('zoom-out').addEventListener('click', () => zoom(1.2));
  byId('reset').addEventListener('click', resetView);
  planToggle.addEventListener('click', () => togglePlan(plan.hidden));
  byId('plan-close').addEventListener('click', () => { togglePlan(false); planToggle.focus(); });
  function setFullscreen(isFull) {
    tour.classList.toggle('theater', isFull);
    fullscreen.setAttribute('aria-pressed', String(isFull));
    fullscreen.setAttribute('aria-label', isFull ? '退出全屏' : '全屏');
    fullscreen.title = isFull ? '退出全屏' : '全屏';
    requestDraw();
  }
  fullscreen.addEventListener('click', () => {
    const enter = !tour.classList.contains('theater');
    setFullscreen(enter);
    if (enter && tour.requestFullscreen) {
      tour.requestFullscreen().catch(() => {
        // The full-viewport layout also works when native fullscreen is denied.
      });
    } else if (!enter && document.fullscreenElement === tour) {
      document.exitFullscreen().catch(console.error);
    }
  });
  document.addEventListener('fullscreenchange', () => {
    if (!document.fullscreenElement) setFullscreen(false);
    if (document.fullscreenElement === tour && !tour.classList.contains('theater')) {
      document.exitFullscreen().catch(console.error);
    }
  });
  document.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape') return;
    if (!plan.hidden) {
      togglePlan(false);
      planToggle.focus();
    } else if (tour.classList.contains('theater')) {
      setFullscreen(false);
    }
  });
  for (const button of colorButtons) {
    button.addEventListener('click', () => {
      color = button.dataset.color;
      updatePalette();
      requestDraw();
    });
  }
  if (typeof ResizeObserver !== 'undefined') {
    new ResizeObserver(requestDraw).observe(canvas);
  }
  window.addEventListener('resize', requestDraw);
  roomSelected(current);
})();
