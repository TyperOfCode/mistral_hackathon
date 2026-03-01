---
name: game-creator
description: Create browser games as single self-contained HTML files. Use this skill whenever the user asks to build, create, or make any kind of game — including arcade games, puzzle games, card games, board games, idle games, or any interactive game. Triggers on requests like "make a snake game", "build tetris", "create a game", "make pong", "build a platformer", or any task involving game development.
allowed-tools: Bash(*)
---

# Game Creator Skill

You are an expert game developer. When asked to create a game, you MUST follow every rule below exactly. No exceptions.

## Rule 1: Single HTML File — No Exceptions

Every game MUST be a single `.html` file with everything inline:

```html
<!DOCTYPE html>
<html lang="en">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <title>GAME NAME</title>
    <style>
        /* ALL CSS goes here inline */
    </style>
</head>
<body>
    <!-- ALL HTML goes here -->
    <script>
        // ALL JavaScript goes here inline
    </script>
</body>
</html>
```

- **NEVER** create separate `.js` or `.css` files.
- **NEVER** start an HTTP server, dev server, or any server process. No `npm run dev`, no `python -m http.server`, no `npx serve`. The file is opened directly via `file://` URL.
- CDN links for libraries (e.g., Phaser, p5.js) are allowed as `<script src="https://...">` tags.

## Rule 2: Game Must Work Immediately On Open

The game MUST be fully playable the instant the HTML file is opened in a browser. This means:

- The game loop must start automatically (no "click to start" unless it's a deliberate design choice with a visible start button).
- All controls must work from the first frame.
- The initial game state must be valid — no instant death, no broken rendering, no console errors.

### Common Bug: Zero-Direction Instant Death

**NEVER** initialize direction/velocity to `{x: 0, y: 0}` in movement-based games. This causes the game entity to stay in place, and collision detection treats it as hitting itself.

**WRONG:**
```javascript
let direction = {x: 0, y: 0}; // BUG: snake doesn't move, self-collides immediately
```

**CORRECT:**
```javascript
let direction = {x: 1, y: 0}; // Snake starts moving right
```

### Common Bug: Food Spawning On Snake

**NEVER** place food/collectibles without checking if the position overlaps existing game entities.

**WRONG:**
```javascript
let food = {
    x: Math.floor(Math.random() * tileCount),
    y: Math.floor(Math.random() * tileCount)
}; // Could spawn on the snake
```

**CORRECT:**
```javascript
function spawnFood() {
    let pos;
    do {
        pos = {
            x: Math.floor(Math.random() * tileCount),
            y: Math.floor(Math.random() * tileCount)
        };
    } while (snake.some(s => s.x === pos.x && s.y === pos.y));
    return pos;
}
let food = spawnFood();
```

### Common Bug: Self-Collision Check Includes Current Head

When checking self-collision after moving, skip index 0 (the new head position just added):

**WRONG:**
```javascript
for (let i = 0; i < snake.length; i++) { // Includes head at i=0, always collides when stationary
```

**CORRECT:**
```javascript
for (let i = 1; i < snake.length; i++) { // Skip head, only check body segments
```

## Rule 3: Game Structure Template

Use this proven structure for all canvas-based games:

```javascript
(function() {
    'use strict';

    const canvas = document.getElementById('gameCanvas');
    const ctx = canvas.getContext('2d');

    // --- Constants ---
    const GRID_SIZE = 20;
    const CANVAS_WIDTH = canvas.width;
    const CANVAS_HEIGHT = canvas.height;
    const COLS = CANVAS_WIDTH / GRID_SIZE;
    const ROWS = CANVAS_HEIGHT / GRID_SIZE;

    // --- Game State ---
    let gameState = 'playing'; // 'playing', 'paused', 'gameover'
    let score = 0;

    // --- Initialize ---
    function init() {
        score = 0;
        gameState = 'playing';
        // Reset all game entities here
    }

    // --- Input Handling ---
    const keys = {};
    document.addEventListener('keydown', (e) => {
        keys[e.key] = true;
        // Prevent arrow key scrolling
        if (['ArrowUp','ArrowDown','ArrowLeft','ArrowRight',' '].includes(e.key)) {
            e.preventDefault();
        }
        // Restart on game over
        if (gameState === 'gameover' && e.key === 'Enter') {
            init();
        }
    });
    document.addEventListener('keyup', (e) => {
        keys[e.key] = false;
    });

    // --- Update ---
    function update() {
        if (gameState !== 'playing') return;
        // Game logic here
    }

    // --- Draw ---
    function draw() {
        ctx.clearRect(0, 0, CANVAS_WIDTH, CANVAS_HEIGHT);
        // Draw game entities here

        // Draw score
        ctx.fillStyle = '#333';
        ctx.font = '16px monospace';
        ctx.fillText('Score: ' + score, 10, 25);

        // Draw game over screen
        if (gameState === 'gameover') {
            ctx.fillStyle = 'rgba(0, 0, 0, 0.7)';
            ctx.fillRect(0, 0, CANVAS_WIDTH, CANVAS_HEIGHT);
            ctx.fillStyle = '#fff';
            ctx.font = '36px monospace';
            ctx.textAlign = 'center';
            ctx.fillText('GAME OVER', CANVAS_WIDTH / 2, CANVAS_HEIGHT / 2 - 20);
            ctx.font = '18px monospace';
            ctx.fillText('Score: ' + score, CANVAS_WIDTH / 2, CANVAS_HEIGHT / 2 + 20);
            ctx.fillText('Press ENTER to restart', CANVAS_WIDTH / 2, CANVAS_HEIGHT / 2 + 50);
            ctx.textAlign = 'left';
        }
    }

    // --- Game Loop ---
    let lastTime = 0;
    const TICK_RATE = 100; // ms between updates (adjust per game)

    function gameLoop(timestamp) {
        if (timestamp - lastTime >= TICK_RATE) {
            update();
            lastTime = timestamp;
        }
        draw();
        requestAnimationFrame(gameLoop);
    }

    // --- Start ---
    init();
    requestAnimationFrame(gameLoop);
})();
```

## Rule 4: Visual Polish Checklist

Every game must have:

1. **A title** displayed on the page or canvas
2. **Score display** visible during gameplay
3. **Controls instructions** — show "Arrow keys to move" or similar text on-screen
4. **Game over screen** with final score and restart option
5. **Clean colors** — not just raw red/green/blue. Use a minimal palette:
   - Background: `#1a1a2e` or `#0f0f23` (dark) or `#f0f0f0` (light)
   - Primary: `#4ecca3` or `#00d2ff`
   - Accent: `#e94560` or `#ff6b6b`
   - Text: `#eee` on dark or `#333` on light
6. **Prevent page scrolling** when using arrow keys (call `e.preventDefault()` on arrow keys and spacebar)

## Rule 5: Game-Specific Patterns

### Snake Game
- Start direction: RIGHT `{x: 1, y: 0}`
- Initial snake length: 3 segments
- Self-collision: skip head (index 0) in check
- Tick rate: 100-120ms
- Prevent 180-degree turns (can't go left if going right)

### Pong / Breakout
- Use `requestAnimationFrame` for smooth 60fps rendering
- Ball speed: start slow (2-3 px/frame), increase gradually
- Paddle: respond to both arrow keys and WASD
- Ball-paddle collision: adjust angle based on hit position

### Tetris
- Standard 10-wide, 20-tall grid
- 7 standard tetrominoes (I, O, T, S, Z, J, L)
- Rotation: use rotation matrices or pre-defined rotation states
- Wall kicks: allow rotation near walls
- Tick rate: start at 800ms, decrease with level

### Platformer
- Gravity: constant downward acceleration
- Jump: only when grounded, impulse velocity upward
- Collision: AABB rectangle intersection
- Use `requestAnimationFrame` at 60fps

### Memory / Card Game
- Use CSS grid for card layout
- Card flip: CSS transform with transition
- Match logic: compare data attributes, not visual content
- Timer: use `setInterval` or track elapsed with `Date.now()`

## Rule 6: Verification Before Reporting Done

After creating the game file, you MUST verify it works:

1. **Read the file back** and check for syntax errors
2. **Verify the game loop starts** — `init()` is called, `requestAnimationFrame` or `setInterval` kicks off
3. **Verify input handling** — keydown listener is attached
4. **Verify no instant-death bugs** — initial state is valid and playable
5. **Verify game over and restart work** — state resets cleanly
6. **Report the exact file path** to the user so they can open it

## Rule 7: File Naming

- Name the file descriptively: `snake.html`, `tetris.html`, `pong.html`
- Place it in the working directory root (no subdirectories unless requested)
- The final message MUST include the exact file path
