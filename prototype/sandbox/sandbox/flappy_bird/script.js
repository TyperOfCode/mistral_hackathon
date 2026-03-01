// Game variables
const canvas = document.getElementById('gameCanvas');
const ctx = canvas.getContext('2d');
const scoreDisplay = document.getElementById('scoreDisplay');
const gameOverScreen = document.getElementById('gameOverScreen');
const finalScoreDisplay = document.getElementById('finalScore');
const restartButton = document.getElementById('restartButton');

// Game state
let gameRunning = true;
let score = 0;

// Bird properties
const bird = {
    x: 100,
    y: canvas.height / 2,
    width: 30,
    height: 24,
    velocity: 0,
    gravity: 0.5,
    jump: -10,
    color: '#FFD700'
};

// Pipes
const pipes = [];
const pipeWidth = 60;
const pipeGap = 150;
const pipeFrequency = 1500; // milliseconds
let lastPipeTime = 0;

// Game loop
function gameLoop(timestamp) {
    if (!gameRunning) return;

    // Clear canvas
    ctx.clearRect(0, 0, canvas.width, canvas.height);

    // Update bird position
    updateBird();

    // Draw bird
    drawBird();

    // Generate pipes
    generatePipes(timestamp);

    // Update and draw pipes
    updatePipes();

    // Check collisions
    if (checkCollisions()) {
        gameOver();
        return;
    }

    // Continue the game loop
    requestAnimationFrame(gameLoop);
}

// Bird functions
function updateBird() {
    // Apply gravity
    bird.velocity += bird.gravity;
    bird.y += bird.velocity;

    // Prevent bird from going above canvas
    if (bird.y < 0) {
        bird.y = 0;
        bird.velocity = 0;
    }

    // Prevent bird from going below canvas
    if (bird.y + bird.height > canvas.height) {
        bird.y = canvas.height - bird.height;
        bird.velocity = 0;
    }
}

function drawBird() {
    ctx.fillStyle = bird.color;
    ctx.fillRect(bird.x, bird.y, bird.width, bird.height);

    // Draw bird's beak
    ctx.fillStyle = '#FF8C00';
    ctx.beginPath();
    ctx.moveTo(bird.x + bird.width, bird.y + bird.height / 2);
    ctx.lineTo(bird.x + bird.width + 10, bird.y + bird.height / 2);
    ctx.lineTo(bird.x + bird.width, bird.y + bird.height / 2 - 5);
    ctx.fill();

    // Draw bird's eye
    ctx.fillStyle = '#000';
    ctx.beginPath();
    ctx.arc(bird.x + bird.width - 5, bird.y + bird.height / 2 - 2, 3, 0, Math.PI * 2);
    ctx.fill();
}

// Pipe functions
function generatePipes(timestamp) {
    if (timestamp - lastPipeTime > pipeFrequency) {
        const pipeHeight = Math.floor(Math.random() * (canvas.height - pipeGap - 100)) + 50;
        
        pipes.push({
            x: canvas.width,
            height: pipeHeight,
            passed: false
        });
        
        pipes.push({
            x: canvas.width,
            height: canvas.height - pipeHeight - pipeGap,
            passed: false,
            isBottom: true
        });
        
        lastPipeTime = timestamp;
    }
}

function updatePipes() {
    for (let i = pipes.length - 1; i >= 0; i--) {
        const pipe = pipes[i];
        
        // Move pipe
        pipe.x -= 2;
        
        // Draw pipe
        ctx.fillStyle = '#4CAF50';
        if (pipe.isBottom) {
            ctx.fillRect(pipe.x, canvas.height - pipe.height, pipeWidth, pipe.height);
        } else {
            ctx.fillRect(pipe.x, 0, pipeWidth, pipe.height);
        }
        
        // Remove pipes that are off screen
        if (pipe.x + pipeWidth < 0) {
            pipes.splice(i, 1);
            continue;
        }
        
        // Check if bird passed this pipe pair
        if (!pipe.passed && pipe.x + pipeWidth < bird.x) {
            pipe.passed = true;
            // Only count score for top pipes to avoid double counting
            if (!pipe.isBottom) {
                score++;
                scoreDisplay.textContent = `Score: ${score}`;
            }
        }
    }
}

// Collision detection
function checkCollisions() {
    // Check collision with ground or ceiling
    if (bird.y <= 0 || bird.y + bird.height >= canvas.height) {
        return true;
    }
    
    // Check collision with pipes
    for (const pipe of pipes) {
        if (
            bird.x + bird.width > pipe.x &&
            bird.x < pipe.x + pipeWidth &&
            ((!pipe.isBottom && bird.y < pipe.height) || 
             (pipe.isBottom && bird.y + bird.height > canvas.height - pipe.height))
        ) {
            return true;
        }
    }
    
    return false;
}

// Game over
function gameOver() {
    gameRunning = false;
    finalScoreDisplay.textContent = score;
    gameOverScreen.style.display = 'flex';
}

// Restart game
function restartGame() {
    // Reset game state
    gameRunning = true;
    score = 0;
    scoreDisplay.textContent = `Score: ${score}`;
    gameOverScreen.style.display = 'none';
    
    // Reset bird position
    bird.y = canvas.height / 2;
    bird.velocity = 0;
    
    // Clear pipes
    pipes.length = 0;
    lastPipeTime = 0;
    
    // Start game loop
    requestAnimationFrame(gameLoop);
}

// Event listeners
canvas.addEventListener('click', function() {
    if (gameRunning) {
        bird.velocity = bird.jump;
    }
});

document.addEventListener('keydown', function(e) {
    if (e.code === 'Space' && gameRunning) {
        bird.velocity = bird.jump;
    }
});

restartButton.addEventListener('click', restartGame);

// Start the game
requestAnimationFrame(gameLoop);