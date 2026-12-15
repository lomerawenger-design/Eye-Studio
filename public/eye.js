(() => {
  const canvas = document.getElementById('eye-canvas');
  const ctx = canvas.getContext('2d', { alpha: false });

  // ASCII character ramps
  const RAMP_SCLERA = ' .,:;-=+*#';
  const RAMP_IRIS = ' .:-=+*#%@';
  const RAMP_LID = ' .-:=+#%@';
  const RAMP_BG = '  ..·:';

  const state = {
    color: '#DCE8F2',
    rgb: [220, 232, 242],
    opacity: 0.68,
    scale: 1.0,
    density: 2, // 1 = coarse, 2 = medium, 3 = fine
    trackMouse: true,
    mode: 'idle', // 'idle' | 'thinking' | 'streaming'
    tokenPulse: 0,

    // AFK smooth zoom & scrutiny state
    afkTarget: 0,       // 0 or 1
    afkRaw: 0,          // linear 0..1
    afkStatus: 'idle',  // 'idle' (Z) | 'generating' (×) | 'done' (✓)
    afkPeerLock: 0,     // 0..1 intensity of current scrutiny lock
    afkPeerTarget: 0,
    afkGazeX: 0,
    afkGazeY: 0,
    nextAfkShift: 0,

    // Cursor target normalized [-1..1]
    targetX: 0,
    targetY: 0,
    gazeX: 0,
    gazeY: 0,
    saccadeX: 0,
    saccadeY: 0,
    nextSaccade: 0,

    // Blink animation (1 = open, 0 = closed)
    openness: 1,
    blinkPhase: 'open',
    blinkTimer: 2.8,
    doubleBlinkPending: false,
    pupilSize: 0.34,
    targetPupilSize: 0.34
  };

  function hexToRgb(hex) {
    const clean = hex.replace('#', '');
    if (clean.length !== 6) return [220, 232, 242];
    return [
      parseInt(clean.slice(0, 2), 16),
      parseInt(clean.slice(2, 4), 16),
      parseInt(clean.slice(4, 6), 16)
    ];
  }

  function smoothstep(x) {
    const c = Math.max(0, Math.min(1, x));
    return c * c * (3 - 2 * c);
  }

  function applyColorToTheme(hex) {
    state.color = hex;
    state.rgb = hexToRgb(hex);
    const [r, g, b] = state.rgb;
    document.documentElement.style.setProperty('--accent', hex);
    document.documentElement.style.setProperty('--accent-soft', `rgba(${r}, ${g}, ${b}, 0.14)`);
  }

  // Load saved eye prefs
  try {
    const saved = JSON.parse(localStorage.getItem('eye_studio_visual') || '{}');
    if (saved.color) applyColorToTheme(saved.color);
    if (typeof saved.opacity === 'number') state.opacity = saved.opacity;
    if (typeof saved.scale === 'number') state.scale = saved.scale;
    if (typeof saved.density === 'number') state.density = saved.density;
    if (typeof saved.trackMouse === 'boolean') state.trackMouse = saved.trackMouse;
  } catch {}

  let width = 0;
  let height = 0;
  let dpr = 1;

  function resize() {
    dpr = Math.min(window.devicePixelRatio || 1, 2);
    width = window.innerWidth;
    height = window.innerHeight;
    canvas.width = Math.floor(width * dpr);
    canvas.height = Math.floor(height * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  }

  window.addEventListener('resize', resize);
  resize();

  window.addEventListener('mousemove', (e) => {
    if (!state.trackMouse) return;
    state.targetX = (e.clientX / Math.max(1, width)) * 2 - 1;
    state.targetY = (e.clientY / Math.max(1, height)) * 2 - 1;
  });

  window.addEventListener('mouseleave', () => {
    state.targetX = 0;
    state.targetY = 0;
  });

  function triggerBlink(allowDouble = false) {
    if (state.blinkPhase === 'open') {
      state.blinkPhase = 'closing';
      state.doubleBlinkPending = allowDouble && Math.random() < 0.22;
    }
  }

  window.EyeEngine = {
    getSettings() {
      return {
        color: state.color,
        opacity: state.opacity,
        scale: state.scale,
        density: state.density,
        trackMouse: state.trackMouse
      };
    },
    updateSettings(partial) {
      if (partial.color) applyColorToTheme(partial.color);
      if (typeof partial.opacity === 'number') state.opacity = partial.opacity;
      if (typeof partial.scale === 'number') state.scale = partial.scale;
      if (typeof partial.density === 'number') state.density = partial.density;
      if (typeof partial.trackMouse === 'boolean') {
        state.trackMouse = partial.trackMouse;
        if (!state.trackMouse) {
          state.targetX = 0;
          state.targetY = 0;
        }
      }
      localStorage.setItem(
        'eye_studio_visual',
        JSON.stringify({
          color: state.color,
          opacity: state.opacity,
          scale: state.scale,
          density: state.density,
          trackMouse: state.trackMouse
        })
      );
    },
    setMode(mode) {
      state.mode = mode;
    },
    setAfk(isAfk, status = null) {
      const next = isAfk ? 1 : 0;
      if (status) state.afkStatus = status;
      if (next === 1 && state.afkTarget === 0) {
        // Immediately lock gaze near center to "stare directly at the user" as it zooms in
        state.afkGazeX = 0;
        state.afkGazeY = -0.02;
        state.afkPeerTarget = 0.85;
        state.nextAfkShift = performance.now() * 0.001 + 2.4;
      }
      state.afkTarget = next;
    },
    setAfkStatus(status) {
      if (state.afkStatus !== status) {
        state.afkStatus = status;
        // Smoothly morph existing particles to the new pure-ASCII sprites
        for (const p of afkParticles) {
          p.morph = 0;
          p.kind = status;
          p.sprite = pickSprite(status, p.tier);
        }
      }
    },
    pulseToken() {
      state.tokenPulse = Math.min(1, state.tokenPulse + 0.32);
    },
    blinkNow() {
      triggerBlink(false);
    }
  };

  // === AFK Floating Pure-ASCII Status Sprites (generating: X, done: checkmark, idle: Z) ===
  const PARTICLE_COUNT = 24;

  const ASCII_SPRITES = {
    generating: {
      small: [
        '\\ /',
        ' X ',
        '/ \\'
      ],
      large: [
        '\\   /',
        ' \\ / ',
        '  X  ',
        ' / \\ ',
        '/   \\'
      ]
    },
    done: {
      small: [
        '   /',
        '\\ / ',
        ' V  '
      ],
      large: [
        '     /',
        '    / ',
        '\\  /  ',
        ' \\/   ',
        '  V   '
      ]
    },
    idle: {
      small: [
        '===',
        ' / ',
        '==='
      ],
      large: [
        '=====',
        '   / ',
        '  /  ',
        ' /   ',
        '====='
      ]
    }
  };

  function pickSprite(kind, tier) {
    const set = ASCII_SPRITES[kind] || ASCII_SPRITES.idle;
    return tier >= 2 ? set.large : set.small;
  }

  function makeParticle(randomY = true) {
    const tier = Math.floor(Math.random() * 3); // 0 small, 1 medium, 2 large
    const kind = state.afkStatus || 'idle';
    return {
      x: Math.random() * Math.max(800, width),
      y: randomY ? Math.random() * Math.max(600, height) : Math.max(600, height) + 30 + Math.random() * 90,
      tier,
      kind,
      sprite: pickSprite(kind, tier),
      phase: Math.random() * Math.PI * 2,
      speedY: 16 + tier * 8 + Math.random() * 14,
      swayAmp: 12 + Math.random() * 24,
      swayFreq: 0.55 + Math.random() * 0.75,
      baseAlpha: 0.34 + tier * 0.16 + Math.random() * 0.14,
      morph: 1
    };
  }

  const afkParticles = Array.from({ length: PARTICLE_COUNT }, () => makeParticle(true));

  function getStatusColor(kind, r, g, b) {
    if (kind === 'done') {
      // Bright crisp emerald-tinted ASCII so "done" stands out across the room
      return [
        Math.round(r * 0.3 + 56 * 0.7),
        Math.round(g * 0.3 + 255 * 0.7),
        Math.round(b * 0.3 + 145 * 0.7)
      ];
    }
    if (kind === 'generating') {
      // Crisp high-visibility bright accent
      return [
        Math.min(255, r + 30),
        Math.min(255, g + 30),
        Math.min(255, b + 30)
      ];
    }
    return [r, g, b];
  }

  function drawAsciiSprite(lines, centerX, centerY, charSize, colorCss, clipToEye = null) {
    const rows = lines.length;
    const cols = lines[0].length;
    const stepX = charSize * 0.65;
    const stepY = charSize * 0.96;
    const startX = centerX - ((cols - 1) * stepX) * 0.5;
    const startY = centerY - ((rows - 1) * stepY) * 0.5;

    ctx.font = `700 ${charSize.toFixed(1)}px "Cascadia Code", "Consolas", monospace`;
    ctx.fillStyle = colorCss;

    for (let r = 0; r < rows; r++) {
      const line = lines[r];
      const py = startY + r * stepY;
      for (let c = 0; c < line.length; c++) {
        const ch = line[c];
        if (ch === ' ') continue;
        const px = startX + c * stepX;
        if (clipToEye) {
          // Ensure character stays cleanly inside almond eyelids and outside iris
          const nx = (px - clipToEye.cx) / clipToEye.eyeHalfW;
          const absNx = Math.abs(nx);
          if (absNx >= 0.96) continue;
          const arch = Math.pow(Math.cos(absNx * Math.PI * 0.5), 1.15);
          const span = clipToEye.eyeHalfH * arch * clipToEye.open;
          const dy = py - clipToEye.cy;
          if (dy <= -span * 1.02 || dy >= span * 0.90) continue;
          if (Math.hypot(px - clipToEye.irisCenterX, py - clipToEye.irisCenterY) < clipToEye.irisRadius * 1.12) continue;
        }
        ctx.fillText(ch, px, py);
      }
    }
  }

  function updateAndDrawAfkParticles(dt, t, afk, cx, cy, eyeHalfW, eyeHalfH, open, irisCenterX, irisCenterY, irisRadius, r, g, b) {
    if (afk <= 0.02) return;

    ctx.textBaseline = 'middle';
    ctx.textAlign = 'center';

    const [sr, sg, sb] = getStatusColor(state.afkStatus, r, g, b);

    // 1. Floating pure-ASCII sprites across the dark background around the eye
    for (let i = 0; i < afkParticles.length; i++) {
      const p = afkParticles[i];
      if (p.kind !== state.afkStatus) {
        p.kind = state.afkStatus;
        p.sprite = pickSprite(p.kind, p.tier);
        p.morph = 0;
      }
      if (p.morph < 1) {
        p.morph = Math.min(1, p.morph + dt * 2.2);
      }

      const speedMult = p.kind === 'generating' ? 1.55 : p.kind === 'done' ? 1.12 : 0.72;
      p.y -= p.speedY * speedMult * dt;
      p.x += Math.sin(t * p.swayFreq * (p.kind === 'generating' ? 1.6 : 1.0) + p.phase) * (p.kind === 'generating' ? 18 : 10) * dt;

      if (p.y < -60) {
        p.y = height + 40 + Math.random() * 60;
        p.x = Math.random() * width;
        p.phase = Math.random() * Math.PI * 2;
      }
      if (p.x < -60) p.x = width + 40;
      if (p.x > width + 60) p.x = -40;

      const drawX = p.x + Math.sin(t * p.swayFreq + p.phase) * p.swayAmp;
      const drawY = p.y;

      const topFade = Math.min(1, Math.max(0, (drawY + 20) / (height * 0.16)));
      const botFade = Math.min(1, Math.max(0, (height - drawY + 20) / (height * 0.14)));

      // Keep outside the eyeball silhouette (sclera gets its own dedicated crisp side-emblems below)
      const normEx = (drawX - cx) / Math.max(1, eyeHalfW * 1.08);
      const normEy = (drawY - cy) / Math.max(1, eyeHalfH * 1.22);
      const eyeDist = Math.hypot(normEx, normEy);
      if (eyeDist < 0.92) continue;
      const eyeClearance = Math.min(1, Math.max(0, (eyeDist - 0.92) / 0.35));

      const twinkle = 0.76 + 0.24 * Math.sin(t * (p.kind === 'generating' ? 4.5 : 2.0) + p.phase);
      const alpha = p.baseAlpha * afk * p.morph * topFade * botFade * eyeClearance * twinkle;
      if (alpha < 0.02) continue;

      let charSize = p.tier === 0 ? 10.5 : p.tier === 1 ? 13 : 13.5;
      if (p.kind === 'idle') {
        const riseProg = 1 - Math.max(0, Math.min(1, drawY / Math.max(1, height)));
        charSize *= 0.88 + riseProg * 0.36;
      }

      drawAsciiSprite(
        p.sprite,
        drawX,
        drawY,
        charSize,
        `rgba(${sr}, ${sg}, ${sb}, ${Math.min(0.92, alpha).toFixed(3)})`,
        null
      );
    }

    // 2. High-contrast pure-ASCII status emblems right INSIDE the sclera (left & right of the iris!)
    // Clearly visible even from across the room / lying on the bed, and naturally blinks with eyelids!
    if (open > 0.25) {
      const sprite = ASCII_SPRITES[state.afkStatus]?.large || ASCII_SPRITES.idle.large;
      const bobY = Math.sin(t * (state.afkStatus === 'generating' ? 4.0 : 1.7)) * (eyeHalfH * 0.045);
      const pulse = 0.82 + 0.18 * Math.sin(t * (state.afkStatus === 'generating' ? 5.2 : 2.4));
      const scleraAlpha = Math.min(0.96, afk * 0.92 * pulse);
      const emblemCharSize = Math.max(11, Math.min(20, eyeHalfH * 0.135));
      const clipInfo = { cx, cy, eyeHalfW, eyeHalfH, open, irisCenterX, irisCenterY, irisRadius };
      const colorCss = `rgba(${sr}, ${sg}, ${sb}, ${scleraAlpha.toFixed(3)})`;

      // Left sclera wing (between left eye corner and left edge of iris)
      const leftOuter = cx - eyeHalfW * 0.86;
      const leftInner = irisCenterX - irisRadius * 1.24;
      if (leftInner - leftOuter > emblemCharSize * 2.2) {
        const leftCenterX = (leftOuter + leftInner) * 0.5;
        drawAsciiSprite(sprite, leftCenterX, cy + bobY, emblemCharSize, colorCss, clipInfo);
      }

      // Right sclera wing (between right edge of iris and right eye corner)
      const rightInner = irisCenterX + irisRadius * 1.24;
      const rightOuter = cx + eyeHalfW * 0.86;
      if (rightOuter - rightInner > emblemCharSize * 2.2) {
        const rightCenterX = (rightInner + rightOuter) * 0.5;
        drawAsciiSprite(sprite, rightCenterX, cy - bobY, emblemCharSize, colorCss, clipInfo);
      }
    }
  }

  let lastTime = performance.now();

  function render(now) {
    const dt = Math.min(0.05, (now - lastTime) / 1000);
    lastTime = now;
    const t = now * 0.001;

    // 1. Smooth AFK zoom interpolation (slow cinematic zoom-in ~1.25s, snappy smooth return ~0.75s)
    const afkSpeed = state.afkTarget > state.afkRaw ? 0.82 : 1.45;
    if (state.afkRaw < state.afkTarget) {
      state.afkRaw = Math.min(1, state.afkRaw + dt * afkSpeed);
    } else if (state.afkRaw > state.afkTarget) {
      state.afkRaw = Math.max(0, state.afkRaw - dt * afkSpeed);
    }
    const afk = smoothstep(state.afkRaw);

    // 2. AFK intense peering / scrutiny behavior
    if (afk > 0.05 && t > state.nextAfkShift) {
      state.nextAfkShift = t + 1.9 + Math.random() * 2.6;
      const roll = Math.random();
      if (roll < 0.48) {
        // Direct intense stare straight at the viewer
        state.afkGazeX = (Math.random() - 0.5) * 0.14;
        state.afkGazeY = (Math.random() - 0.5) * 0.08;
        state.afkPeerTarget = 0.72 + Math.random() * 0.28;
      } else {
        // Deliberate watchful scan across the dark screen
        state.afkGazeX = (Math.random() - 0.5) * 1.15;
        state.afkGazeY = (Math.random() - 0.5) * 0.52;
        state.afkPeerTarget = 0.38 + Math.random() * 0.45;
      }
    }
    state.afkPeerLock += ((afk > 0.05 ? state.afkPeerTarget : 0) - state.afkPeerLock) * Math.min(1, dt * 2.4);

    // 3. Update blink (slightly slower, heavier, more deliberate in AFK)
    if (state.blinkPhase === 'open') {
      state.blinkTimer -= dt;
      if (state.blinkTimer <= 0) {
        triggerBlink(true);
        state.blinkTimer = (afk > 0.5 ? 4.4 : 3.1) + Math.random() * 4.2;
      }
    } else if (state.blinkPhase === 'closing') {
      const closeRate = 9.5 - afk * 3.0;
      state.openness -= dt * closeRate;
      if (state.openness <= 0.02) {
        state.openness = 0.02;
        state.blinkPhase = 'opening';
      }
    } else if (state.blinkPhase === 'opening') {
      const openRate = 7.2 - afk * 2.2;
      state.openness += dt * openRate;
      if (state.openness >= 1) {
        state.openness = 1;
        state.blinkPhase = 'open';
        if (state.doubleBlinkPending) {
          state.doubleBlinkPending = false;
          state.blinkTimer = 0.18;
        }
      }
    }

    // 4. Micro-saccades, gaze & optical pupil focus-hunting
    if (t > state.nextSaccade) {
      state.nextSaccade = t + 1.2 + Math.random() * 2.2;
      state.saccadeX = (Math.random() - 0.5) * 0.14;
      state.saccadeY = (Math.random() - 0.5) * 0.09;
    }

    let normalAimX = state.targetX * 0.78 + state.saccadeX;
    let normalAimY = state.targetY * 0.52 + state.saccadeY;

    // Fine ocular tremor when intensely peering
    const tremorX = Math.sin(t * 9.3) * 0.012 + Math.cos(t * 14.7) * 0.008;
    const tremorY = Math.cos(t * 8.1) * 0.010;
    const afkAimX = state.afkGazeX + tremorX;
    const afkAimY = state.afkGazeY + tremorY;

    let aimX = normalAimX * (1 - afk) + afkAimX * afk;
    let aimY = normalAimY * (1 - afk) + afkAimY * afk;

    if (state.mode === 'thinking') {
      aimX = Math.sin(t * 2.1) * 0.42 + state.targetX * 0.25;
      aimY = Math.cos(t * 1.4) * 0.14 - 0.06;
      state.targetPupilSize = 0.28 + Math.sin(t * 5.2) * 0.04;
    } else if (state.mode === 'streaming') {
      state.targetPupilSize = 0.36 + state.tokenPulse * 0.09;
    } else if (afk > 0.15) {
      // Optical focus-hunting: contracts tightly when locked in intense scrutiny!
      const hunt = Math.sin(t * 1.8) * 0.025 + Math.sin(t * 4.3) * 0.01;
      state.targetPupilSize = 0.35 - state.afkPeerLock * 0.115 + hunt;
    } else {
      state.targetPupilSize = 0.33 + Math.sin(t * 0.9) * 0.018;
    }

    state.tokenPulse = Math.max(0, state.tokenPulse - dt * 2.4);
    const gazeLerp = afk > 0.5 ? 5.2 : 7.5;
    state.gazeX += (aimX - state.gazeX) * Math.min(1, dt * gazeLerp);
    state.gazeY += (aimY - state.gazeY) * Math.min(1, dt * gazeLerp);
    state.pupilSize += (state.targetPupilSize - state.pupilSize) * Math.min(1, dt * 6.5);

    // 5. Clear canvas
    ctx.fillStyle = '#05070a';
    ctx.fillRect(0, 0, width, height);

    // Slightly finer ASCII resolution smoothly when zoomed in AFK (keeps characters crisp)
    const baseFont = state.density === 1 ? 15 : state.density === 3 ? 10 : 12.2;
    const fontSize = baseFont - afk * (state.density === 3 ? 0.5 : 1.1);
    const cellW = fontSize * 0.62;
    const cellH = fontSize * 1.04;
    const cols = Math.ceil(width / cellW);
    const rows = Math.ceil(height / cellH);

    ctx.font = `600 ${fontSize.toFixed(1)}px "Cascadia Code", "Consolas", monospace`;
    ctx.textBaseline = 'middle';
    ctx.textAlign = 'center';

    const cx = width * 0.5;
    const cy = height * (0.46 + afk * 0.04);

    // Smooth dramatic zoom-in + subtle breathing lean-closer during AFK
    const peerBreath = Math.sin(t * 0.72) * 0.042 + state.afkPeerLock * 0.06;
    const zoomFactor = 1 + afk * (0.48 + peerBreath);
    const baseRadius = Math.min(width * 0.34, height * 0.45) * state.scale * zoomFactor;
    const eyeHalfW = baseRadius * 1.30;
    const eyeHalfH = baseRadius * 0.58;

    // Scrutinizing squint in AFK: lids slightly narrow when locking focus
    const squintFactor = 1 - afk * (0.09 + state.afkPeerLock * 0.13);
    const open = state.openness * squintFactor;

    const irisRadius = baseRadius * (0.46 + afk * 0.03);
    const pupilRadius = irisRadius * state.pupilSize;
    const irisCenterX = cx + state.gazeX * eyeHalfW * (0.34 - afk * 0.05);
    const irisCenterY = cy + state.gazeY * eyeHalfH * (0.38 - afk * 0.04);

    // Dual corneal catchlights (primary + delicate opposite counter-glint in AFK)
    const glintX = irisCenterX - irisRadius * 0.29;
    const glintY = irisCenterY - irisRadius * 0.27;
    const glintR = irisRadius * (0.135 + afk * 0.015);
    const glint2X = irisCenterX + irisRadius * 0.25;
    const glint2Y = irisCenterY + irisRadius * 0.24;
    const glint2R = irisRadius * 0.075;

    const [r, g, b] = state.rgb;
    // Boost visibility smoothly in AFK so the eye truly dominates the screen
    const alphaScale = state.opacity + (0.96 - state.opacity) * afk;

    const buckets = Array.from({ length: 10 }, () => []);

    for (let row = 0; row < rows; row++) {
      const py = (row + 0.5) * cellH;
      const dy = py - cy;

      for (let col = 0; col < cols; col++) {
        const px = (col + 0.5) * cellW;
        const dx = px - cx;

        const nx = dx / eyeHalfW;
        const absNx = Math.abs(nx);

        // Far outer ambient ASCII field + subtle AFK peripheral focus ticks
        if (absNx > 1.42 || Math.abs(dy) > eyeHalfH * 1.75) {
          if (afk > 0.15) {
            // Subtle distant orbital focus ring ticks
            const distOuter = Math.hypot(dx * 0.72, dy);
            const ringR = baseRadius * 1.18;
            if (Math.abs(distOuter - ringR) < cellH * 0.6) {
              const ang = Math.atan2(dy, dx * 0.72) + t * 0.08;
              const tick = Math.sin(ang * 36);
              if (tick > 0.86) {
                const bIdx = Math.max(1, Math.min(3, Math.floor(afk * 3)));
                buckets[bIdx].push(tick > 0.95 ? '+' : '·', px, py);
                continue;
              }
            }
          }
          const wave = Math.sin(col * 0.14 + t * 0.55) * Math.cos(row * 0.18 - t * 0.38);
          if (wave > 0.73) {
            const idx = Math.min(RAMP_BG.length - 1, Math.floor((wave - 0.73) * 14));
            const ch = RAMP_BG[idx];
            if (ch !== ' ') buckets[0].push(ch, px, py);
          }
          continue;
        }

        // Smooth almond eyelid geometry
        const clampedX = Math.min(1, absNx);
        const arch = Math.pow(Math.cos(clampedX * Math.PI * 0.5), 1.15);
        const lidHalfSpan = eyeHalfH * arch * open;
        const upperLidY = -lidHalfSpan * 1.06;
        const lowerLidY = lidHalfSpan * 0.94;

        const distUpper = dy - upperLidY;
        const distLower = lowerLidY - dy;
        const insideEye = absNx < 0.995 && distUpper > 0 && distLower > 0;

        // Eyelid rim contour
        const rimThickness = Math.max(cellH * 1.35, baseRadius * 0.052);
        const outerArch = Math.pow(Math.cos(Math.min(1, absNx / 1.04) * Math.PI * 0.5), 1.15);
        const outerUpper = -eyeHalfH * outerArch * open * 1.06;
        const outerLower = eyeHalfH * outerArch * open * 0.94;

        const onUpperRim = absNx <= 1.04 && dy <= outerUpper && dy >= outerUpper - rimThickness * 1.48;
        const onLowerRim = absNx <= 1.02 && dy >= outerLower && dy <= outerLower + rimThickness * 0.95;

        if (onUpperRim || onLowerRim) {
          const edgeDist = onUpperRim
            ? (outerUpper - dy) / (rimThickness * 1.48)
            : (dy - outerLower) / (rimThickness * 0.95);
          const intensity = Math.max(0, 1 - edgeDist) * (onUpperRim ? 1.0 : 0.72);
          const chIdx = Math.min(RAMP_LID.length - 1, Math.floor(intensity * (RAMP_LID.length - 1)));
          const ch = RAMP_LID[chIdx];
          if (ch !== ' ') {
            const bIdx = Math.min(9, Math.max(1, Math.floor(intensity * (8.4 + afk * 0.8))));
            buckets[bIdx].push(ch, px, py);
          }
          continue;
        }

        // === EXTRA AFK MACRO DETAILS OUTSIDE EYE OPENING ===
        if (!insideEye) {
          // 1. Radiating ASCII Eyelashes (upper & lower, appear smoothly with AFK zoom!)
          if (afk > 0.08 && absNx < 0.96 && open > 0.25) {
            const upperLashLen = eyeHalfH * (0.28 + 0.06 * Math.sin(nx * 9)) * afk;
            const aboveUpper = outerUpper - rimThickness * 1.2 - dy;
            if (aboveUpper > 0 && aboveUpper < upperLashLen) {
              // Individual curved lash rays fanning outward
              const lashPhase = nx * 24 + (aboveUpper / Math.max(1, upperLashLen)) * nx * 2.2;
              const lashHit = Math.cos(lashPhase * Math.PI);
              if (lashHit > 0.72) {
                const fade = (1 - aboveUpper / upperLashLen) * (1 - absNx * 0.45) * afk;
                const lCh = nx < -0.28 ? '\\' : nx > 0.28 ? '/' : '|';
                const bIdx = Math.min(7, Math.max(1, Math.floor(fade * 7.2)));
                buckets[bIdx].push(fade > 0.35 ? lCh : "'", px, py);
                continue;
              }
            }

            const lowerLashLen = eyeHalfH * 0.16 * afk;
            const belowLower = dy - (outerLower + rimThickness * 0.8);
            if (belowLower > 0 && belowLower < lowerLashLen && absNx < 0.86) {
              const lashPhase = nx * 20;
              if (Math.cos(lashPhase * Math.PI) > 0.78) {
                const fade = (1 - belowLower / lowerLashLen) * (1 - absNx * 0.5) * afk;
                const lCh = nx < -0.25 ? '/' : nx > 0.25 ? '\\' : ':';
                buckets[Math.max(1, Math.floor(fade * 4.5))].push(fade > 0.3 ? lCh : '.', px, py);
                continue;
              }
            }
          }

          // 2. Double upper eyelid crease + lower tear-trough fold
          const creaseArch = Math.pow(Math.cos(Math.min(1, absNx / 1.12) * Math.PI * 0.5), 1.1);
          const creaseY1 = -eyeHalfH * creaseArch * (1.32 - afk * 0.06);
          const creaseY2 = -eyeHalfH * creaseArch * 1.54;
          const lowerFoldY = eyeHalfH * creaseArch * 1.30;

          if (absNx < 1.08 && Math.abs(dy - creaseY1) < cellH * 0.62 && open > 0.35) {
            const fade = 1 - absNx / 1.08;
            const ch = fade > 0.55 ? (afk > 0.5 ? '=' : '-') : '.';
            buckets[Math.max(1, Math.floor(fade * (3.2 + afk * 2.2)))].push(ch, px, py);
            continue;
          }
          if (afk > 0.2 && absNx < 1.02 && Math.abs(dy - creaseY2) < cellH * 0.55 && open > 0.4) {
            const fade = (1 - absNx / 1.02) * afk;
            buckets[Math.max(1, Math.floor(fade * 3.0))].push(fade > 0.45 ? '~' : '.', px, py);
            continue;
          }
          if (afk > 0.2 && absNx < 0.98 && Math.abs(dy - lowerFoldY) < cellH * 0.58) {
            const fade = (1 - absNx / 0.98) * afk;
            buckets[Math.max(1, Math.floor(fade * 2.8))].push(fade > 0.5 ? '-' : '.', px, py);
            continue;
          }

          // 3. Faint outer ASCII ripple halo around eye corners
          const distOut = Math.hypot(nx * 0.9, dy / (eyeHalfH * 1.5));
          if (distOut < 1.38) {
            const halo = (1.38 - distOut) * (0.34 + afk * 0.14);
            const ripple = Math.sin(distOut * 14 - t * (1.8 + afk * 0.8)) * 0.5 + 0.5;
            if (halo * ripple > 0.18) {
              buckets[1].push(ripple > 0.78 ? ':' : '.', px, py);
            }
          }
          continue;
        }

        // === INSIDE THE EYE OPENING ===
        const ix = px - irisCenterX;
        const iy = py - irisCenterY;
        const distIris = Math.hypot(ix, iy);

        // Primary corneal glint
        const distGlint = Math.hypot(px - glintX, py - glintY);
        if (distGlint < glintR && distIris < irisRadius * 1.06) {
          const gCh = distGlint < glintR * 0.52 ? '@' : '*';
          buckets[9].push(gCh, px, py);
          continue;
        }

        // Secondary glossy counter-reflection (reveals during AFK close-up!)
        if (afk > 0.25 && distIris < irisRadius * 0.95) {
          const distGlint2 = Math.hypot(px - glint2X, py - glint2Y);
          if (distGlint2 < glint2R) {
            const bIdx = Math.min(9, Math.max(5, Math.floor(5 + afk * 4)));
            buckets[bIdx].push(distGlint2 < glint2R * 0.55 ? '+' : ':', px, py);
            continue;
          }
        }

        // Deep upper eyelid shadow cast onto eyeball (stronger when squinting!)
        const shadowSpan = eyeHalfH * (0.32 + afk * 0.14);
        const shadowFactor = Math.min(1, Math.max(0.22, distUpper / shadowSpan));

        // === PUPIL ===
        if (distIris < pupilRadius) {
          const pNorm = distIris / Math.max(1, pupilRadius);
          if (state.mode !== 'idle') {
            const ring = Math.sin(pNorm * 10 - t * 8);
            if (pNorm > 0.66 && ring > 0.45) {
              buckets[3].push(':', px, py);
            }
          } else if (afk > 0.35) {
            // Subtle inner abyssal pupil rim & pinpoint depth reflection in AFK
            if (pNorm > 0.84) {
              buckets[2].push('.', px, py);
            } else if (pNorm < 0.14 && state.afkPeerLock > 0.55) {
              const pulse = Math.sin(t * 3.2) * 0.5 + 0.5;
              if (pulse > 0.45) buckets[3].push('·', px, py);
            }
          }
          continue;
        }

        // === HYPER-DETAILED MULTI-LAYER IRIS ===
        if (distIris < irisRadius) {
          const normR = (distIris - pupilRadius) / Math.max(1, irisRadius - pupilRadius);
          const angle = Math.atan2(iy, ix);
          const rot =
            state.mode === 'thinking'
              ? t * 0.78
              : state.mode === 'streaming'
                ? t * 0.45
                : t * (0.08 + afk * 0.12);

          // Multi-frequency radial stroma fibers + organic crypt pockets (enhanced in AFK)
          const f1 = Math.sin(angle * 22 + rot) * 0.5 + 0.5;
          const f2 = Math.sin(angle * 39 - rot * 1.4 + normR * 4.8) * 0.5 + 0.5;
          const f3 = Math.sin(angle * 64 + rot * 0.7 - normR * 7.5) * 0.5 + 0.5;
          const crypts = Math.sin(angle * 11 + normR * 9.0) * Math.cos(angle * 7 - normR * 6.0);
          const fibers = f1 * 0.46 + f2 * 0.34 + f3 * (0.20 * (0.35 + afk * 0.65));

          // Jagged glowing collarette ring around pupil
          const collaretteR = 0.27 + Math.sin(angle * 16 + rot * 0.5) * (0.02 + afk * 0.035);
          const collarette = Math.exp(-Math.pow((normR - collaretteR) * 5.8, 2)) * (0.42 + afk * 0.26);

          // Dark dramatic outer limbal ring
          const limbalRing = normR > 0.83 ? (1 - (normR - 0.83) / 0.17) * 0.62 + 0.38 : 1.0;

          // Subtle contraction furrows (concentric rings visible on macro zoom!)
          const furrow = afk > 0.2 ? Math.sin(normR * 22 - t * 0.9) * 0.08 * afk : 0;

          let lum =
            (0.32 + fibers * 0.54 + collarette + crypts * 0.09 * afk + furrow + state.tokenPulse * 0.22 + state.afkPeerLock * 0.08) *
            limbalRing *
            shadowFactor;
          lum = Math.max(0.08, Math.min(1, lum));

          // Character selection for crisp anatomical texture
          let ch;
          if (normR > 0.89) {
            ch = afk > 0.4 && Math.sin(angle * 48) > 0.4 ? '%' : '#';
          } else if (lum > 0.84) {
            ch = '@';
          } else if (lum > 0.64) {
            const deg = ((angle * 180) / Math.PI + 360) % 180;
            if (deg < 22 || deg > 158) ch = '-';
            else if (deg < 67) ch = '\\';
            else if (deg < 112) ch = '|';
            else ch = '/';
          } else if (afk > 0.3 && crypts < -0.52 && normR > 0.35 && normR < 0.78) {
            // Dark iris crypt pocket
            ch = ':';
            lum *= 0.65;
          } else {
            const ci = Math.min(RAMP_IRIS.length - 1, Math.floor(lum * (RAMP_IRIS.length - 1)));
            ch = RAMP_IRIS[ci];
          }

          const bIdx = Math.min(9, Math.max(2, Math.floor(lum * 9.3)));
          buckets[bIdx].push(ch, px, py);
          continue;
        }

        // === SUBTLE OPTICAL FOCUS RETICLE JUST OUTSIDE IRIS (ONLY IN AFK) ===
        if (afk > 0.22 && Math.abs(distIris - irisRadius * 1.11) < cellH * 0.52) {
          const angle = Math.atan2(iy, ix);
          const rotTicks = angle - t * 0.22 * (1 + state.afkPeerLock);
          const major = Math.abs(Math.cos(rotTicks * 2)) > 0.985;
          const minor = Math.sin(rotTicks * 24) > 0.84;
          if (major || minor) {
            const bIdx = Math.min(7, Math.max(2, Math.floor((major ? 6.5 : 4.0) * afk)));
            buckets[bIdx].push(major ? '+' : ':', px, py);
            continue;
          }
        }

        // === SCLERA (3D spherical shading + AFK organic micro-veins near corners) ===
        const sphereR = Math.hypot(nx * 0.92, dy / (eyeHalfH * 1.15));
        const scleraBase = Math.max(0.06, (1 - sphereR * 0.72) * 0.42) * shadowFactor;
        const cornerShadow = 1 - Math.pow(absNx, 2.5) * 0.62;
        let lum = Math.max(0.05, Math.min(0.66, scleraBase * cornerShadow));

        // Organic branching scleral capillaries creeping from inner & outer corners in AFK zoom
        if (afk > 0.2 && absNx > 0.46) {
          const cornerProx = Math.min(1, (absNx - 0.46) / 0.48);
          const v1 = Math.sin(dy * 0.085 + Math.sin(dx * 0.045) * 2.4 + (nx > 0 ? 1.1 : 0));
          const v2 = Math.cos(dy * 0.14 - Math.sin(dx * 0.065) * 1.9);
          const veinHit = Math.abs(v1) < 0.075 || (cornerProx > 0.45 && Math.abs(v2) < 0.06);
          if (veinHit) {
            const vChar = Math.abs(v1) < 0.04 ? '~' : '-';
            const vBucket = Math.min(5, Math.max(2, Math.floor((2.5 + cornerProx * 2.8) * afk * shadowFactor)));
            buckets[vBucket].push(vChar, px, py);
            continue;
          }
        }

        const si = Math.min(RAMP_SCLERA.length - 1, Math.floor(lum * (RAMP_SCLERA.length - 1)));
        const ch = RAMP_SCLERA[si];
        if (ch !== ' ') {
          const bIdx = Math.min(5, Math.max(1, Math.floor(lum * 8)));
          buckets[bIdx].push(ch, px, py);
        }
      }
    }

    // Flush ASCII eye buckets first with exact eye grid font
    ctx.font = `600 ${fontSize.toFixed(1)}px "Cascadia Code", "Consolas", monospace`;
    for (let i = 0; i < buckets.length; i++) {
      const list = buckets[i];
      if (!list.length) continue;
      const a = Math.min(1, ((i + 0.7) / 10) * alphaScale);
      if (i >= 8) {
        ctx.fillStyle = `rgba(${Math.min(255, r + 28)}, ${Math.min(255, g + 28)}, ${Math.min(255, b + 28)}, ${Math.min(1, a * 1.2)})`;
      } else {
        ctx.fillStyle = `rgba(${r}, ${g}, ${b}, ${a})`;
      }
      for (let j = 0; j < list.length; j += 3) {
        ctx.fillText(list[j], list[j + 1], list[j + 2]);
      }
    }

    // Draw AFK pure-ASCII status sprites around the eye + crisp high-contrast ASCII emblems inside the sclera!
    updateAndDrawAfkParticles(dt, t, afk, cx, cy, eyeHalfW, eyeHalfH, open, irisCenterX, irisCenterY, irisRadius, r, g, b);

    // Minimal corner brackets in AFK mode (clean framing on screen corners)
    if (afk > 0.2) {
      const pad = 28;
      const brAlpha = Math.min(0.45, afk * 0.42);
      ctx.fillStyle = `rgba(${r}, ${g}, ${b}, ${brAlpha.toFixed(3)})`;
      ctx.font = `600 14px "Cascadia Code", "Consolas", monospace`;
      ctx.fillText('┌──', pad + 14, pad);
      ctx.fillText('──┐', width - pad - 14, pad);
      ctx.fillText('└──', pad + 14, height - pad);
      ctx.fillText('──┘', width - pad - 14, height - pad);
    }

    requestAnimationFrame(render);
  }

  requestAnimationFrame(render);
})();
