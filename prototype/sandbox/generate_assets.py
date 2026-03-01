#!/usr/bin/env python3
"""
Script to generate game assets based on colors and textures from snapshots.
"""

import os
import cv2
import numpy as np
from PIL import Image, ImageDraw, ImageFont

# Directory paths
SNAPSHOT_DIR = "snapshots"
ASSET_DIR = "assets"

# Ensure the asset directory exists
os.makedirs(ASSET_DIR, exist_ok=True)

# Function to extract dominant colors from an image
def extract_dominant_colors(image_path, num_colors=5):
    """Extract dominant colors from an image."""
    image = cv2.imread(image_path)
    if image is None:
        print(f"Error: Could not read image {image_path}")
        return []
    
    # Reshape the image to be a list of pixels
    pixels = image.reshape((-1, 3))
    pixels = np.float32(pixels)
    
    # Define criteria and apply k-means clustering
    criteria = (cv2.TERM_CRITERIA_EPS + cv2.TERM_CRITERIA_MAX_ITER, 100, 0.2)
    _, labels, centers = cv2.kmeans(pixels, num_colors, None, criteria, 10, cv2.KMEANS_RANDOM_CENTERS)
    
    # Convert centers to integer values
    centers = np.uint8(centers)
    return centers

# Function to create a color palette image
def create_color_palette(colors, output_path):
    """Create a color palette image from dominant colors."""
    palette_width = 200
    palette_height = 100
    palette = Image.new('RGB', (palette_width, palette_height), (255, 255, 255))
    draw = ImageDraw.Draw(palette)
    
    # Draw each color as a rectangle
    rect_width = palette_width // len(colors)
    for i, color in enumerate(colors):
        x0 = i * rect_width
        x1 = (i + 1) * rect_width
        draw.rectangle([x0, 0, x1, palette_height], fill=tuple(color))
    
    palette.save(output_path)
    print(f"Color palette saved to {output_path}")

# Function to create a simple game background
def create_background(colors, output_path):
    """Create a simple game background using dominant colors."""
    width, height = 800, 600
    background = Image.new('RGB', (width, height), tuple(colors[0]))
    draw = ImageDraw.Draw(background)
    
    # Add some gradient or texture
    for i in range(1, len(colors)):
        alpha = i / len(colors)
        overlay = Image.new('RGB', (width, height), tuple(colors[i]))
        background = Image.blend(background, overlay, alpha=0.3)
    
    background.save(output_path)
    print(f"Background saved to {output_path}")

# Function to create simple game pieces
def create_game_pieces(colors, output_path):
    """Create simple game pieces using dominant colors."""
    piece_size = 100
    pieces = Image.new('RGB', (piece_size * 3, piece_size * 2), (255, 255, 255))
    draw = ImageDraw.Draw(pieces)
    
    # Create different shapes for game pieces
    shapes = [
        (0, 0, piece_size, piece_size),  # Square
        (piece_size, 0, piece_size * 2, piece_size),  # Circle
        (piece_size * 2, 0, piece_size * 3, piece_size),  # Triangle
        (0, piece_size, piece_size, piece_size * 2),  # Diamond
        (piece_size, piece_size, piece_size * 2, piece_size * 2),  # Pentagon
        (piece_size * 2, piece_size, piece_size * 3, piece_size * 2),  # Hexagon
    ]
    
    for i, shape in enumerate(shapes):
        color = colors[i % len(colors)]
        if i == 1:  # Circle
            draw.ellipse(shape, fill=tuple(color))
        elif i == 2:  # Triangle
            points = [
                (shape[0], shape[3]),
                (shape[2], shape[3]),
                ((shape[0] + shape[2]) // 2, shape[1])
            ]
            draw.polygon(points, fill=tuple(color))
        elif i == 3:  # Diamond
            points = [
                ((shape[0] + shape[2]) // 2, shape[1]),
                (shape[2], (shape[1] + shape[3]) // 2),
                ((shape[0] + shape[2]) // 2, shape[3]),
                (shape[0], (shape[1] + shape[3]) // 2)
            ]
            draw.polygon(points, fill=tuple(color))
        elif i == 4:  # Pentagon
            points = [
                ((shape[0] + shape[2]) // 2, shape[1]),
                (shape[2], (shape[1] + shape[3]) // 3),
                (shape[2] - (shape[2] - shape[0]) // 4, shape[3]),
                (shape[0] + (shape[2] - shape[0]) // 4, shape[3]),
                (shape[0], (shape[1] + shape[3]) // 3)
            ]
            draw.polygon(points, fill=tuple(color))
        elif i == 5:  # Hexagon
            points = [
                ((shape[0] + shape[2]) // 2, shape[1]),
                (shape[2], shape[1] + (shape[3] - shape[1]) // 4),
                (shape[2], shape[3] - (shape[3] - shape[1]) // 4),
                ((shape[0] + shape[2]) // 2, shape[3]),
                (shape[0], shape[3] - (shape[3] - shape[1]) // 4),
                (shape[0], shape[1] + (shape[3] - shape[1]) // 4)
            ]
            draw.polygon(points, fill=tuple(color))
        else:  # Square
            draw.rectangle(shape, fill=tuple(color))
    
    pieces.save(output_path)
    print(f"Game pieces saved to {output_path}")

# Function to create simple UI elements
def create_ui_elements(colors, output_path):
    """Create simple UI elements using dominant colors."""
    width, height = 600, 400
    ui = Image.new('RGB', (width, height), (255, 255, 255))
    draw = ImageDraw.Draw(ui)
    
    # Create a button
    button_color = colors[0]
    draw.rectangle([50, 50, 200, 100], fill=tuple(button_color))
    draw.text((125, 65), "Button", fill=(255, 255, 255))
    
    # Create a panel
    panel_color = colors[1]
    draw.rectangle([250, 50, 550, 200], fill=tuple(panel_color))
    
    # Create a slider
    slider_color = colors[2]
    draw.rectangle([50, 150, 300, 170], fill=tuple(slider_color))
    draw.ellipse([280, 145, 320, 175], fill=(255, 255, 255))
    
    # Create a progress bar
    progress_color = colors[3]
    draw.rectangle([50, 250, 550, 270], fill=(200, 200, 200))
    draw.rectangle([50, 250, 300, 270], fill=tuple(progress_color))
    
    ui.save(output_path)
    print(f"UI elements saved to {output_path}")

# Main function to generate all assets
def generate_assets():
    """Generate all game assets based on snapshots."""
    snapshot_files = [f for f in os.listdir(SNAPSHOT_DIR) if f.endswith('.jpg')]
    if not snapshot_files:
        print("No snapshot files found.")
        return
    
    # Use the first snapshot for color extraction
    snapshot_path = os.path.join(SNAPSHOT_DIR, snapshot_files[0])
    dominant_colors = extract_dominant_colors(snapshot_path)
    
    if len(dominant_colors) == 0:
        print("No dominant colors extracted.")
        return
    
    # Generate assets
    create_color_palette(dominant_colors, os.path.join(ASSET_DIR, "color_palette.png"))
    create_background(dominant_colors, os.path.join(ASSET_DIR, "background.png"))
    create_game_pieces(dominant_colors, os.path.join(ASSET_DIR, "game_pieces.png"))
    create_ui_elements(dominant_colors, os.path.join(ASSET_DIR, "ui_elements.png"))

if __name__ == "__main__":
    generate_assets()