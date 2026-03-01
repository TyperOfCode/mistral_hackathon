// Script to capture screenshot of Flappy Bird game
// This script should be run after the game has started

// Wait for the game to be fully loaded
setTimeout(() => {
    const canvas = document.getElementById('gameCanvas');
    
    if (canvas) {
        // Create a link element to download the screenshot
        const link = document.createElement('a');
        link.download = 'flappy_bird_screenshot.png';
        
        // Get the canvas data as PNG image
        link.href = canvas.toDataURL('image/png');
        
        // Trigger the download
        link.click();
        
        console.log('Screenshot captured and download started!');
    } else {
        console.error('Canvas element not found!');
    }
}, 2000); // Wait 2 seconds for game to initialize