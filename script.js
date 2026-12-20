(() => {
  'use strict';

  // --- Configuration ---
  const CHANNEL_NAME = 'portaltab-sync';
  const HEARTBEAT_INTERVAL_MS = 350;
  const PEER_TIMEOUT_MS = 1500;
  const PORTAL_SNAP_GAP_PX = 160; // Max horizontal gap between windows to form a portal
  const BALL_RADIUS = 24;
  const MAX_SPEED = 1850; // px/sec
  const DRAG_POWER_MULTIPLIER = 4.2;
  const AIR_DRAG_PER_SEC = 0.97;
  const WALL_RESTITUTION = 0.92;
  const MAX_TRAIL_POINTS = 22;

  // --- DOM References ---
  const canvas = document.getElementById('physics-canvas');
  const ctx = canvas.getContext('2d');
  const windowIdBadge = document.getElementById('window-id-badge');
  const statusDot = document.getElementById('status-dot');
  const statusText = document.getElementById('status-text');
  const boundsReadout = document.getElementById('bounds-readout');
  const portalReadout = document.getElementById('portal-readout');
  const portalLeftEl = document.getElementById('portal-left');
  const portalRightEl = document.getElementById('portal-right');
  const btnSpawn = document.getElementById('btn-spawn');
  const btnImpulse = document.getElementById('btn-impulse');

  // --- Utility: Safe UUID ---
  function createId() {
    if (window.crypto && typeof window.crypto.randomUUID === 'function') {
      return window.crypto.randomUUID();
    }
    return `id-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  }

  const WINDOW_ID = createId();
  const SHORT_ID = `WIN-${WINDOW_ID.slice(0, 4).toUpperCase()}`;
  windowIdBadge.textContent = SHORT_ID;

  // --- State ---
  const peers = new Map(); // peerId -> { id, x, y, width, height, timestamp, hasBall, lastSeen }
  const processedTransfers = new Set(); // Prevents duplicate spawns from duplicate messages
  const activePortals = { left: null, right: null }; // Neighboring peer objects

  let channel = null;
  let heartbeatTimer = null;
  let rafId = null;
  let lastFrameTime = performance.now();

  let viewportWidth = window.innerWidth;
  let viewportHeight = window.innerHeight;
  let dpr = Math.min(window.devicePixelRatio || 1, 2);

  // Active molten asteroid ball (null when currently in another window)
  let ball = null;

  // Procedural asteroid geometry (consistent rocky shape + glowing cracks)
  const ASTEROID_VERTICES = [
    { angle: 0.0, scale: 1.02 },
    { angle: 0.55, scale: 0.88 },
    { angle: 1.15, scale: 1.06 },
    { angle: 1.72, scale: 0.91 },
    { angle: 2.35, scale: 1.04 },
    { angle: 2.95, scale: 0.86 },
    { angle: 3.6, scale: 1.05 },
    { angle: 4.2, scale: 0.92 },
    { angle: 4.85, scale: 1.01 },
    { angle: 5.55, scale: 0.89 }
  ];

  // Molten lava crack paths radiating from the superheated core
  const LAVA_CRACKS = [
    [
      { x: 0.0, y: 0.0 },
      { x: 0.32, y: -0.18 },
      { x: 0.65, y: -0.12 },
      { x: 0.92, y: -0.3 }
    ],
    [
      { x: 0.0, y: 0.0 },
      { x: -0.25, y: -0.35 },
      { x: -0.58, y: -0.52 },
      { x: -0.82, y: -0.45 }
    ],
    [
      { x: 0.0, y: 0.0 },
      { x: -0.3, y: 0.25 },
      { x: -0.68, y: 0.38 },
      { x: -0.88, y: 0.22 }
    ],
    [
      { x: 0.0, y: 0.0 },
      { x: 0.22, y: 0.34 },
      { x: 0.52, y: 0.62 },
      { x: 0.78, y: 0.55 }
    ],
    [
      { x: 0.32, y: -0.18 },
      { x: 0.45, y: 0.12 },
      { x: 0.76, y: 0.16 }
    ]
  ];

  // Pointer drag-to-launch state
  const drag = {
    active: false,
    pointerId: null,
    startX: 0,
    startY: 0,
    currentX: 0,
    currentY: 0
  };

  // --- Window Geometry (README Q1) ---
  function getWindowBounds() {
    // Account for browser tabs/address bar height so Y maps to true viewport desktop coordinates
    const chromeOffsetY = Math.max(0, window.outerHeight - window.innerHeight);
    return {
      id: WINDOW_ID,
      x: window.screenX,
      y: window.screenY + chromeOffsetY,
      width: window.innerWidth,
      height: window.innerHeight,
      timestamp: Date.now()
    };
  }

  // --- Side-by-Side Portal Detection ---
  function detectActivePortals() {
    const me = getWindowBounds();
    const myLeft = me.x;
    const myRight = me.x + me.width;
    const myTop = me.y;
    const myBottom = me.y + me.height;

    let closestLeft = null;
    let closestLeftGap = Infinity;
    let closestRight = null;
    let closestRightGap = Infinity;

    for (const peer of peers.values()) {
      const peerLeft = peer.x;
      const peerRight = peer.x + peer.width;
      const peerTop = peer.y;
      const peerBottom = peer.y + peer.height;

      // Require vertical overlap so windows are actually side-by-side
      const verticalOverlap = Math.min(myBottom, peerBottom) - Math.max(myTop, peerTop);
      if (verticalOverlap < 60) continue;

      // Peer is to our LEFT
      const leftGap = Math.abs(myLeft - peerRight);
      if (peer.x < me.x && leftGap <= PORTAL_SNAP_GAP_PX && leftGap < closestLeftGap) {
        closestLeftGap = leftGap;
        closestLeft = peer;
      }

      // Peer is to our RIGHT
      const rightGap = Math.abs(peerLeft - myRight);
      if (peer.x > me.x && rightGap <= PORTAL_SNAP_GAP_PX && rightGap < closestRightGap) {
        closestRightGap = rightGap;
        closestRight = peer;
      }
    }

    activePortals.left = closestLeft;
    activePortals.right = closestRight;

    portalLeftEl.classList.toggle('is-active', Boolean(activePortals.left));
    portalRightEl.classList.toggle('is-active', Boolean(activePortals.right));
  }

  // --- BroadcastChannel & Heartbeat ---
  function initBroadcastChannel() {
    if (typeof BroadcastChannel === 'undefined') {
      statusText.textContent = 'BroadcastChannel unsupported';
      return;
    }

    channel = new BroadcastChannel(CHANNEL_NAME);
    channel.addEventListener('message', handleChannelMessage);

    broadcastBounds('hello');

    heartbeatTimer = window.setInterval(() => {
      broadcastBounds('heartbeat');
      pruneStalePeers();
      detectActivePortals();
      updateHud();
    }, HEARTBEAT_INTERVAL_MS);
  }

  function broadcastBounds(type = 'heartbeat') {
    if (!channel) return;
    try {
      channel.postMessage({
        type,
        bounds: getWindowBounds(),
        hasBall: Boolean(ball)
      });
    } catch {
      // Ignore postMessage errors during teardown
    }
  }

  function handleChannelMessage(event) {
    const data = event.data;
    if (!data || !data.type) return;

    if (data.type === 'hello' || data.type === 'heartbeat') {
      const peerBounds = data.bounds;
      if (!peerBounds || peerBounds.id === WINDOW_ID) return;

      const isNewPeer = !peers.has(peerBounds.id);
      peers.set(peerBounds.id, {
        ...peerBounds,
        hasBall: Boolean(data.hasBall),
        lastSeen: Date.now()
      });

      if (data.type === 'hello' || isNewPeer) {
        broadcastBounds('heartbeat');
      }

      detectActivePortals();
      updateHud();
    } else if (data.type === 'goodbye') {
      const departedPeer = data.id ? peers.get(data.id) : null;
      if (data.id && peers.delete(data.id)) {
        // Recover the asteroid automatically if the closed window was holding it
        if (!ball && (data.hasBall || departedPeer?.hasBall)) {
          spawnBall();
        }
        detectActivePortals();
        updateHud();
      }
    } else if (data.type === 'ball-handoff') {
      handleBallHandoff(data);
    }
  }

  function pruneStalePeers() {
    const now = Date.now();
    for (const [peerId, peer] of peers.entries()) {
      if (now - peer.lastSeen > PEER_TIMEOUT_MS) {
        peers.delete(peerId);
        // Recover the asteroid automatically if the timed-out peer was holding it
        if (!ball && peer.hasBall) {
          spawnBall();
        }
      }
    }
  }

  // --- Portal Handoff: Sender (README Q1 & Q2) ---
  function transferBallToPeer(targetPeer, exitEdge) {
    if (!ball || !channel || !targetPeer) return;

    const myBounds = getWindowBounds();
    const transferId = createId();

    // Convert local Y into shared desktop screen-space Y
    const screenY = myBounds.y + ball.y;

    const payload = {
      type: 'ball-handoff',
      transferId,
      targetWindowId: targetPeer.id,
      fromWindowId: WINDOW_ID,
      entryEdge: exitEdge === 'right' ? 'left' : 'right',
      ballId: ball.id,
      screenY,
      vx: ball.vx,
      vy: ball.vy,
      rotation: ball.rotation,
      angularVelocity: ball.angularVelocity
    };

    // CRITICAL (Duplicate Prevention): Remove ball from sender BEFORE posting
    // so subsequent frames can never re-trigger a second handoff.
    ball = null;

    // Mark target peer as holding the ball immediately in case it closes before next heartbeat
    const storedPeer = peers.get(targetPeer.id);
    if (storedPeer) {
      storedPeer.hasBall = true;
    }

    try {
      channel.postMessage(payload);
    } catch {
      // Fallback: if channel fails, re-spawn locally
      spawnBall();
    }
  }

  // --- Portal Handoff: Receiver (README Q1 & Q2) ---
  function handleBallHandoff(payload) {
    if (payload.targetWindowId !== WINDOW_ID) return;

    // Guard against duplicate delivery
    if (processedTransfers.has(payload.transferId)) return;
    processedTransfers.add(payload.transferId);
    if (processedTransfers.size > 50) {
      const oldest = processedTransfers.values().next().value;
      processedTransfers.delete(oldest);
    }

    const myBounds = getWindowBounds();

    // Map shared desktop screenY back into this window's local viewport Y
    const rawLocalY = payload.screenY - myBounds.y;
    const alignedY = clamp(rawLocalY, BALL_RADIUS, Math.max(BALL_RADIUS, viewportHeight - BALL_RADIUS));

    // Place just inside the entry edge so it immediately travels inward
    const entryX =
      payload.entryEdge === 'left'
        ? BALL_RADIUS + 2
        : Math.max(BALL_RADIUS, viewportWidth - BALL_RADIUS - 2);

    ball = {
      id: payload.ballId || createId(),
      x: entryX,
      y: alignedY,
      vx: payload.vx,
      vy: payload.vy,
      radius: BALL_RADIUS,
      rotation: payload.rotation || 0,
      angularVelocity: payload.angularVelocity || 2.2,
      trail: []
    };

    // Immediately broadcast updated hasBall state
    broadcastBounds('heartbeat');
  }

  // --- HUD Update ---
  function updateHud() {
    const peerCount = peers.size;
    if (peerCount > 0) {
      statusDot.className = 'status-dot status-dot--connected';
      statusText.textContent =
        peerCount === 1 ? 'Peer Connected (1)' : `Peers Connected (${peerCount})`;
    } else {
      statusDot.className = 'status-dot status-dot--solo';
      statusText.textContent = 'Solo Mode (0 Peers)';
    }

    const b = getWindowBounds();
    boundsReadout.textContent = `X: ${Math.round(b.x)} · Y: ${Math.round(b.y)} · ${b.width}×${b.height}`;

    const sides = [];
    if (activePortals.left) sides.push('LEFT');
    if (activePortals.right) sides.push('RIGHT');

    if (sides.length > 0) {
      portalReadout.textContent = `Portal: ${sides.join(' + ')}`;
      portalReadout.classList.add('is-live');
    } else {
      portalReadout.textContent = 'Portals: None';
      portalReadout.classList.remove('is-live');
    }
  }

  // --- Ball Lifecycle ---
  function spawnBall({
    x = viewportWidth * 0.5,
    y = viewportHeight * 0.5,
    vx = 360,
    vy = -210
  } = {}) {
    ball = {
      id: createId(),
      x: clamp(x, BALL_RADIUS, Math.max(BALL_RADIUS, viewportWidth - BALL_RADIUS)),
      y: clamp(y, BALL_RADIUS, Math.max(BALL_RADIUS, viewportHeight - BALL_RADIUS)),
      vx,
      vy,
      radius: BALL_RADIUS,
      rotation: Math.random() * Math.PI * 2,
      angularVelocity: (Math.random() > 0.5 ? 1 : -1) * (1.5 + Math.random() * 2.5),
      trail: []
    };
  }

  function giveRandomImpulse() {
    if (!ball) {
      spawnBall();
      return;
    }
    const angle = Math.random() * Math.PI * 2;
    const speed = 620 + Math.random() * 480;
    ball.vx = Math.cos(angle) * speed;
    ball.vy = Math.sin(angle) * speed;
    ball.angularVelocity = (ball.vx >= 0 ? 1 : -1) * (2.5 + Math.random() * 3.5);
  }

  function clamp(val, min, max) {
    return Math.max(min, Math.min(max, val));
  }

  function clampSpeed(vx, vy) {
    const speed = Math.hypot(vx, vy);
    if (speed > MAX_SPEED) {
      const scale = MAX_SPEED / speed;
      return { vx: vx * scale, vy: vy * scale };
    }
    return { vx, vy };
  }

  // --- Physics Update (Delta-Time Independent) ---
  function updatePhysics(dt) {
    if (!ball) return;

    ball.trail.push({ x: ball.x, y: ball.y });
    if (ball.trail.length > MAX_TRAIL_POINTS) {
      ball.trail.shift();
    }

    const dragFactor = Math.pow(AIR_DRAG_PER_SEC, dt);
    ball.vx *= dragFactor;
    ball.vy *= dragFactor;

    ball.x += ball.vx * dt;
    ball.y += ball.vy * dt;
    ball.rotation += ball.angularVelocity * dt;

    // Horizontal boundaries: Portal Handoff OR Solid Wall Bounce
    if (ball.x - ball.radius < 0) {
      if (activePortals.left && ball.vx < 0) {
        transferBallToPeer(activePortals.left, 'left');
        return;
      }
      ball.x = ball.radius;
      ball.vx = Math.abs(ball.vx) * WALL_RESTITUTION;
      ball.angularVelocity = -ball.angularVelocity * 0.9;
    } else if (ball.x + ball.radius > viewportWidth) {
      if (activePortals.right && ball.vx > 0) {
        transferBallToPeer(activePortals.right, 'right');
        return;
      }
      ball.x = viewportWidth - ball.radius;
      ball.vx = -Math.abs(ball.vx) * WALL_RESTITUTION;
      ball.angularVelocity = -ball.angularVelocity * 0.9;
    }

    // Vertical boundaries: Solid Wall Bounce
    if (ball.y - ball.radius < 0) {
      ball.y = ball.radius;
      ball.vy = Math.abs(ball.vy) * WALL_RESTITUTION;
    } else if (ball.y + ball.radius > viewportHeight) {
      ball.y = viewportHeight - ball.radius;
      ball.vy = -Math.abs(ball.vy) * WALL_RESTITUTION;
    }
  }

  // --- Rendering: Deep Space Grid + Molten-Core Asteroid ---
  function drawBackgroundGrid() {
    const gridSize = 52;
    ctx.save();
    ctx.strokeStyle = 'rgba(148, 163, 184, 0.055)';
    ctx.lineWidth = 1;

    ctx.beginPath();
    for (let x = gridSize; x < viewportWidth; x += gridSize) {
      ctx.moveTo(x, 0);
      ctx.lineTo(x, viewportHeight);
    }
    for (let y = gridSize; y < viewportHeight; y += gridSize) {
      ctx.moveTo(0, y);
      ctx.lineTo(viewportWidth, y);
    }
    ctx.stroke();
    ctx.restore();
  }

  function traceAsteroidPath(radius) {
    ctx.beginPath();
    for (let i = 0; i < ASTEROID_VERTICES.length; i++) {
      const v = ASTEROID_VERTICES[i];
      const px = Math.cos(v.angle) * radius * v.scale;
      const py = Math.sin(v.angle) * radius * v.scale;
      if (i === 0) ctx.moveTo(px, py);
      else ctx.lineTo(px, py);
    }
    ctx.closePath();
  }

  function drawMoltenAsteroid(now) {
    if (!ball) return;

    const pulse = 0.88 + Math.sin(now * 0.008) * 0.12;

    // 1. Fiery plasma / ember trail
    for (let i = 0; i < ball.trail.length; i++) {
      const pt = ball.trail[i];
      const t = (i + 1) / ball.trail.length;
      const r = ball.radius * t * 0.78;
      ctx.beginPath();
      ctx.arc(pt.x, pt.y, r, 0, Math.PI * 2);
      ctx.fillStyle = `rgba(255, ${Math.floor(70 + t * 90)}, 15, ${t * 0.28})`;
      ctx.fill();
    }

    ctx.save();
    ctx.translate(ball.x, ball.y);

    // 2. Superheated outer thermal halo
    const halo = ctx.createRadialGradient(0, 0, ball.radius * 0.5, 0, 0, ball.radius * 2.3);
    halo.addColorStop(0, `rgba(255, 90, 20, ${0.55 * pulse})`);
    halo.addColorStop(0.5, `rgba(234, 88, 12, ${0.22 * pulse})`);
    halo.addColorStop(1, 'rgba(234, 88, 12, 0)');
    ctx.fillStyle = halo;
    ctx.beginPath();
    ctx.arc(0, 0, ball.radius * 2.3, 0, Math.PI * 2);
    ctx.fill();

    // Rotate asteroid body
    ctx.rotate(ball.rotation);

    // 3. Charred obsidian/basalt rock crust
    traceAsteroidPath(ball.radius);
    const rockGrad = ctx.createRadialGradient(
      -ball.radius * 0.25,
      -ball.radius * 0.25,
      ball.radius * 0.1,
      0,
      0,
      ball.radius * 1.15
    );
    rockGrad.addColorStop(0, '#3b2824');
    rockGrad.addColorStop(0.55, '#1f1617');
    rockGrad.addColorStop(1, '#0c090a');
    ctx.fillStyle = rockGrad;
    ctx.fill();

    // Clip interior for molten core & glowing magma cracks
    ctx.save();
    traceAsteroidPath(ball.radius);
    ctx.clip();

    // 4. Inner molten core glow bleeding through center
    const coreGlow = ctx.createRadialGradient(0, 0, 1, 0, 0, ball.radius * 0.78);
    coreGlow.addColorStop(0, `rgba(255, 245, 180, ${0.95 * pulse})`);
    coreGlow.addColorStop(0.3, `rgba(255, 115, 20, ${0.8 * pulse})`);
    coreGlow.addColorStop(0.7, 'rgba(185, 28, 28, 0.28)');
    coreGlow.addColorStop(1, 'rgba(0, 0, 0, 0)');
    ctx.fillStyle = coreGlow;
    ctx.beginPath();
    ctx.arc(0, 0, ball.radius * 0.78, 0, Math.PI * 2);
    ctx.fill();

    // 5. Glowing red-orange lava cracks (outer heat bloom + white-hot inner fissure)
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';

    for (const crack of LAVA_CRACKS) {
      // Wide red-orange heat bleed
      ctx.beginPath();
      crack.forEach((pt, idx) => {
        const cx = pt.x * ball.radius;
        const cy = pt.y * ball.radius;
        if (idx === 0) ctx.moveTo(cx, cy);
        else ctx.lineTo(cx, cy);
      });
      ctx.strokeStyle = `rgba(255, 69, 0, ${0.85 * pulse})`;
      ctx.lineWidth = 4.2;
      ctx.shadowColor = '#ff3b00';
      ctx.shadowBlur = 10;
      ctx.stroke();

      // Bright incandescent orange-yellow magma center
      ctx.strokeStyle = `rgba(255, 210, 90, ${0.95 * pulse})`;
      ctx.lineWidth = 1.6;
      ctx.shadowBlur = 4;
      ctx.stroke();
    }

    ctx.restore(); // End clip

    // 6. Subtle scorched rim highlight
    traceAsteroidPath(ball.radius);
    ctx.strokeStyle = 'rgba(255, 120, 40, 0.45)';
    ctx.lineWidth = 1.4;
    ctx.stroke();

    ctx.restore();
  }

  function drawAimVector() {
    if (!drag.active) return;

    const dx = drag.startX - drag.currentX;
    const dy = drag.startY - drag.currentY;
    const dist = Math.hypot(dx, dy);
    if (dist < 6) return;

    const originX = ball ? ball.x : drag.startX;
    const originY = ball ? ball.y : drag.startY;
    const clampedDist = Math.min(dist, 260);
    const nx = dx / dist;
    const ny = dy / dist;
    const targetX = originX + nx * clampedDist;
    const targetY = originY + ny * clampedDist;

    ctx.save();
    ctx.strokeStyle = 'rgba(254, 215, 170, 0.9)';
    ctx.lineWidth = 2;
    ctx.setLineDash([6, 6]);
    ctx.beginPath();
    ctx.moveTo(originX, originY);
    ctx.lineTo(targetX, targetY);
    ctx.stroke();

    const angle = Math.atan2(ny, nx);
    const headLen = 10;
    ctx.setLineDash([]);
    ctx.fillStyle = '#ff5e1a';
    ctx.beginPath();
    ctx.moveTo(targetX, targetY);
    ctx.lineTo(
      targetX - headLen * Math.cos(angle - Math.PI / 6),
      targetY - headLen * Math.sin(angle - Math.PI / 6)
    );
    ctx.lineTo(
      targetX - headLen * Math.cos(angle + Math.PI / 6),
      targetY - headLen * Math.sin(angle + Math.PI / 6)
    );
    ctx.closePath();
    ctx.fill();
    ctx.restore();
  }

  function render(now) {
    ctx.clearRect(0, 0, viewportWidth, viewportHeight);
    drawBackgroundGrid();
    drawAimVector();
    drawMoltenAsteroid(now);
  }

  // --- Main Loop ---
  function loop(now) {
    const dt = Math.min((now - lastFrameTime) / 1000, 0.05);
    lastFrameTime = now;

    updatePhysics(dt);
    render(now);

    rafId = window.requestAnimationFrame(loop);
  }

  // --- Resize Handling ---
  function handleResize() {
    viewportWidth = window.innerWidth;
    viewportHeight = window.innerHeight;
    dpr = Math.min(window.devicePixelRatio || 1, 2);

    canvas.width = Math.floor(viewportWidth * dpr);
    canvas.height = Math.floor(viewportHeight * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    if (ball) {
      ball.x = clamp(ball.x, ball.radius, Math.max(ball.radius, viewportWidth - ball.radius));
      ball.y = clamp(ball.y, ball.radius, Math.max(ball.radius, viewportHeight - ball.radius));
    }

    broadcastBounds('heartbeat');
    detectActivePortals();
    updateHud();
  }

  // --- Pointer Controls (Click-and-Flick) ---
  canvas.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    canvas.setPointerCapture(e.pointerId);
    drag.active = true;
    drag.pointerId = e.pointerId;
    drag.startX = e.clientX;
    drag.startY = e.clientY;
    drag.currentX = e.clientX;
    drag.currentY = e.clientY;

    if (!ball) {
      spawnBall({ x: e.clientX, y: e.clientY, vx: 0, vy: 0 });
    }
  });

  canvas.addEventListener('pointermove', (e) => {
    if (!drag.active || e.pointerId !== drag.pointerId) return;
    drag.currentX = e.clientX;
    drag.currentY = e.clientY;
  });

  function finishDrag(e) {
    if (!drag.active || e.pointerId !== drag.pointerId) return;
    drag.active = false;

    const dx = drag.startX - drag.currentX;
    const dy = drag.startY - drag.currentY;
    const dist = Math.hypot(dx, dy);

    if (ball && dist >= 6) {
      const clamped = clampSpeed(dx * DRAG_POWER_MULTIPLIER, dy * DRAG_POWER_MULTIPLIER);
      ball.vx = clamped.vx;
      ball.vy = clamped.vy;
      ball.angularVelocity =
        (clamped.vx >= 0 ? 1 : -1) * Math.min(8, Math.hypot(clamped.vx, clamped.vy) / 140);
    }

    if (canvas.hasPointerCapture(e.pointerId)) {
      canvas.releasePointerCapture(e.pointerId);
    }
  }

  canvas.addEventListener('pointerup', finishDrag);
  canvas.addEventListener('pointercancel', finishDrag);

  // --- HUD Buttons & Keyboard Shortcuts ---
  btnSpawn.addEventListener('click', () => spawnBall());
  btnImpulse.addEventListener('click', () => giveRandomImpulse());

  window.addEventListener('keydown', (e) => {
    if (e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement) return;
    if (e.key === 'r' || e.key === 'R') {
      e.preventDefault();
      spawnBall();
    } else if (e.code === 'Space') {
      e.preventDefault();
      giveRandomImpulse();
    }
  });

  // --- Clean Teardown ---
  function teardown() {
    if (heartbeatTimer !== null) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = null;
    }
    if (rafId !== null) {
      cancelAnimationFrame(rafId);
      rafId = null;
    }
    if (channel) {
      try {
        channel.postMessage({
          type: 'goodbye',
          id: WINDOW_ID,
          hasBall: Boolean(ball)
        });
        channel.close();
      } catch {
        // Ignore teardown errors
      }
      channel = null;
    }
  }

  window.addEventListener('resize', handleResize);
  window.addEventListener('pagehide', teardown);
  window.addEventListener('beforeunload', teardown);

  // --- Boot ---
  handleResize();
  spawnBall();
  initBroadcastChannel();
  detectActivePortals();
  updateHud();
  rafId = window.requestAnimationFrame(loop);
})();