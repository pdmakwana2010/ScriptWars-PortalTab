# PortalTab (2-Window Edition) — Script Wars 2026

A pure Vanilla HTML5, CSS3, and ES6 JavaScript cross-window physics sandbox where a burning, molten-core asteroid travels seamlessly between two side-by-side browser windows using the `BroadcastChannel` API.

## Completed Checkpoints
- [x] **Checkpoint 1 (100 pts) — Physics & Peer Discovery:** Delta-time `requestAnimationFrame` physics loop, procedural molten-core asteroid with glowing magma cracks and ember trail, click-and-flick slingshot controls, keyboard shortcuts (`R` / `Space`), and automatic `BroadcastChannel` peer discovery with live HUD status.
- [x] **Checkpoint 2 (100 pts) — Horizontal Portal Handoff & Heartbeat:** Side-by-side window detection, animated glowing portal edges, screen-space vertical coordinate alignment, duplicate-ball prevention, 1.5s heartbeat timeout with automatic ball recovery when a peer closes, and clean `beforeunload`/`pagehide` teardown.

## Tech Stack
- **HTML5:** Full-viewport `<canvas>`, semantic floating HUD, and portal edge indicators.
- **CSS3:** Zero-overflow responsive layout, glassmorphic HUD, keyboard focus states, and animated portal glow.
- **JavaScript (ES6+):** `BroadcastChannel` API, `requestAnimationFrame` with delta-time clamping, Window Geometry APIs (`screenX`, `screenY`, `outerHeight`, `innerWidth`, `innerHeight`), and `crypto.randomUUID()`.

---

## Setup & Usage

> **Note:** `BroadcastChannel` requires both windows to share the same origin (`http://localhost` or a deployed HTTPS URL). Opening `index.html` directly via `file://` may isolate tabs in some browsers.

1. Start a local static server in the project folder:
   ```bash
   npx serve .
   ```
   *(Or use VS Code Live Server / `python -m http.server 8000`.)*
2. Open the local URL in **two separate browser windows** and position them side-by-side.
3. Both HUDs will switch from **Solo Mode** to **Peer Connected (1)**, and the shared left/right edge will glow orange.
4. **Controls:**
   - **Click & Drag** anywhere on the canvas to aim and flick the asteroid.
   - **`R`** or **Reset / Spawn Ball** button to respawn the asteroid in the current window.
   - **`Space`** or **Launch** button to apply a random impulse.
5. Close one window while the asteroid is inside it — the portal edge reverts to a solid wall and the asteroid automatically recovers in the remaining window.

## Demo / Screenshots
![PortalTab Demo](./demo.gif)

# Live Demo on Vercel:
[![Live Demo](https://img.shields.io/badge/Live%20Demo-Vercel-ff5e1a?style=for-the-badge&logo=vercel)](https://scriptwars-portaltab.vercel.app)

---

## README Questions

### Question 01
> **What exact values are you sending over BroadcastChannel when the ball crosses over? If Window B is placed slightly lower than Window A on my screen, show me where you adjust the ball's `y` position so it lines up.**

When the asteroid crosses an active portal edge, `transferBallToPeer(targetPeer, exitEdge)` sends a `ball-handoff` message containing:
- `type`: `'ball-handoff'`
- `transferId`: unique UUID used for deduplication
- `targetWindowId` & `fromWindowId`: window routing IDs
- `entryEdge`: `'left'` or `'right'` (opposite of the sender's exit edge)
- `ballId`: persistent asteroid UUID
- `screenY`: the asteroid's vertical position in shared desktop coordinates
- `vx`, `vy`: velocity components (px/sec)
- `rotation`, `angularVelocity`: asteroid spin angle and speed

**Vertical Alignment:**  
Both windows compute their viewport's desktop top edge in `getWindowBounds()` by accounting for browser chrome height (tabs + address bar):
```javascript
function getWindowBounds() {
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
```
Before sending, Window A converts its local `ball.y` into shared desktop space inside `transferBallToPeer()`:
```javascript
const screenY = myBounds.y + ball.y;
```
When Window B (placed slightly lower, meaning its `myBounds.y` is larger) receives the payload in `handleBallHandoff(payload)`, it subtracts its own viewport top offset to align the vertical entry point:
```javascript
const rawLocalY = payload.screenY - myBounds.y;
const alignedY = clamp(rawLocalY, BALL_RADIUS, Math.max(BALL_RADIUS, viewportHeight - BALL_RADIUS));
```

---

### Question 02
> **Walk me through the exact frame where the ball hits the portal edge. How do you stop the first window from sending multiple handoff messages and spawning duplicate balls?**

In `updatePhysics(dt)`, after integrating `ball.x += ball.vx * dt`, the engine checks if the asteroid has crossed an active portal edge while traveling outward (for example, `ball.x + ball.radius > viewportWidth` when `activePortals.right` is active and `ball.vx > 0`).

Two safeguards guarantee no duplicate handoffs or duplicate balls:
1. **Immediate Ownership Release on the Sender (`transferBallToPeer`):** On that exact frame, immediately after constructing the handoff `payload`, the sender sets `ball = null;` **before** calling `channel.postMessage(payload)` and returns early from `updatePhysics(dt)`. Because `ball` is `null`, the next animation frame in Window A cannot re-trigger the edge check.
2. **Transfer ID Deduplication on the Receiver (`handleBallHandoff`):** Every handoff includes a unique `transferId` (`createId()`). Window B checks `processedTransfers.has(payload.transferId)` before spawning and stores the ID in the `processedTransfers` `Set`, ignoring any duplicate delivery.