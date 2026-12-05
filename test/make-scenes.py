#!/usr/bin/env python3
"""Draws made-up camera pictures for the README screenshots: no real place, person or camera.

python3 test/make-scenes.py [out-dir]   (default test/demo; one chN.jpg per channel, 1920x1080)
The e2e test uses them instead of its test pattern when R2W_DEMO points at that folder.
"""
import os
import random
import sys

import numpy as np
from PIL import Image, ImageDraw, ImageFilter

W, H = 1920, 1080
OUT = sys.argv[1] if len(sys.argv) > 1 else os.path.join(os.path.dirname(os.path.abspath(__file__)), 'demo')


def grad(draw, box, top, bottom):
    x0, y0, x1, y1 = box
    for y in range(int(y0), int(y1)):
        t = (y - y0) / max(1, (y1 - y0 - 1))
        c = tuple(int(top[i] + (bottom[i] - top[i]) * t) for i in range(3))
        draw.line([(x0, y), (x1, y)], fill=c)


def tree(draw, x, base, h, rnd, dark=(38, 66, 40), light=(86, 122, 70)):
    draw.rectangle([x - h * 0.03, base - h * 0.35, x + h * 0.03, base], fill=(74, 58, 44))
    for _ in range(22):
        dx = rnd.uniform(-0.28, 0.28) * h
        dy = rnd.uniform(0.3, 0.95) * h
        r = rnd.uniform(0.12, 0.2) * h
        k = rnd.random()
        c = tuple(int(dark[i] + (light[i] - dark[i]) * k) for i in range(3))
        draw.ellipse([x + dx - r, base - dy - r, x + dx + r, base - dy + r], fill=c)


def bush(draw, x, base, w, rnd, dark=(40, 70, 42), light=(78, 112, 66)):
    for _ in range(12):
        dx = rnd.uniform(-0.45, 0.45) * w
        r = rnd.uniform(0.18, 0.3) * w
        k = rnd.random()
        c = tuple(int(dark[i] + (light[i] - dark[i]) * k) for i in range(3))
        draw.ellipse([x + dx - r, base - r * 1.6, x + dx + r, base + r * 0.2], fill=c)


def fence(draw, y0, y1, x0, x1, n, color=(120, 104, 86)):
    for i in range(n):
        x = x0 + (x1 - x0) * i / (n - 1)
        draw.rectangle([x - 6, y0, x + 6, y1], fill=color)
    draw.rectangle([x0, y0 + 20, x1, y0 + 34], fill=color)
    draw.rectangle([x0, y1 - 40, x1, y1 - 26], fill=color)


def window(draw, box, frame=(226, 222, 214), glass=(64, 78, 92)):
    x0, y0, x1, y1 = box
    draw.rectangle(box, fill=frame)
    draw.rectangle([x0 + 10, y0 + 10, x1 - 10, y1 - 10], fill=glass)
    draw.line([((x0 + x1) / 2, y0 + 10), ((x0 + x1) / 2, y1 - 10)], fill=frame, width=8)


def car(draw, cx, base, w, body=(150, 156, 164)):
    h = w * 0.42
    draw.rounded_rectangle([cx - w / 2, base - h * 0.55, cx + w / 2, base - h * 0.08], 30, fill=body)
    draw.polygon([(cx - w * 0.3, base - h * 0.55), (cx - w * 0.18, base - h), (cx + w * 0.2, base - h),
                  (cx + w * 0.34, base - h * 0.55)], fill=tuple(int(c * 0.9) for c in body))
    draw.polygon([(cx - w * 0.25, base - h * 0.57), (cx - w * 0.16, base - h * 0.92), (cx + w * 0.18, base - h * 0.92),
                  (cx + w * 0.28, base - h * 0.57)], fill=(52, 62, 72))
    for wx in (cx - w * 0.3, cx + w * 0.3):
        draw.ellipse([wx - w * 0.09, base - w * 0.12, wx + w * 0.09, base + w * 0.04], fill=(28, 28, 30))
        draw.ellipse([wx - w * 0.045, base - w * 0.075, wx + w * 0.045, base - w * 0.005], fill=(110, 110, 114))


def front_gate(rnd):
    im = Image.new('RGB', (W, H)); d = ImageDraw.Draw(im)
    grad(d, (0, 0, W, 430), (150, 186, 220), (212, 226, 236))
    for x in range(-100, W + 200, 230):
        tree(d, x + rnd.uniform(-40, 40), 470, rnd.uniform(260, 380), rnd, (52, 80, 52), (96, 132, 84))
    d.rectangle([0, 430, W, H], fill=(96, 128, 74))
    d.polygon([(760, 430), (1160, 430), (1700, H), (220, H)], fill=(150, 146, 138))
    d.polygon([(900, 430), (1020, 430), (1040, 470), (880, 470)], fill=(138, 134, 128))
    d.rectangle([0, 390, 700, 500], fill=(206, 196, 178)); d.rectangle([1220, 390, W, 500], fill=(206, 196, 178))
    d.rectangle([680, 330, 740, 520], fill=(186, 176, 160)); d.rectangle([1180, 330, 1240, 520], fill=(186, 176, 160))
    for i in range(13):
        x = 750 + i * 33
        d.rectangle([x, 350, x + 8, 500], fill=(46, 48, 52))
    d.rectangle([740, 360, 1180, 372], fill=(46, 48, 52)); d.rectangle([740, 470, 1180, 482], fill=(46, 48, 52))
    bush(d, 300, 520, 260, rnd); bush(d, 1600, 520, 300, rnd)
    car(d, 1420, 930, 560, (176, 54, 48))
    return im


def garden(rnd):
    im = Image.new('RGB', (W, H)); d = ImageDraw.Draw(im)
    grad(d, (0, 0, W, 380), (128, 170, 214), (204, 222, 236))
    d.rectangle([0, 380, W, H], fill=(104, 146, 78))
    for y in range(380, H, 6):
        if (y // 6) % 2:
            d.line([(0, y), (W, y)], fill=(98, 138, 74), width=3)
    fence(d, 300, 420, 0, W, 26)
    tree(d, 320, 520, 520, rnd); tree(d, 1500, 470, 430, rnd); tree(d, 1780, 500, 380, rnd)
    d.polygon([(860, 380), (1060, 380), (1180, H), (740, H)], fill=(176, 166, 146))
    for i in range(9):
        y = 400 + i * i * 9
        d.ellipse([920 - i * 10, y, 1000 + i * 10, y + 20 + i * 4], fill=(150, 142, 126))
    bush(d, 560, 640, 200, rnd, (110, 60, 80), (196, 110, 140)); bush(d, 1300, 700, 220, rnd, (120, 100, 40), (214, 186, 70))
    d.rectangle([140, 820, 520, 860], fill=(118, 90, 64)); d.rectangle([160, 860, 180, 960], fill=(90, 70, 50)); d.rectangle([480, 860, 500, 960], fill=(90, 70, 50))
    return im


def garage(rnd):
    im = Image.new('RGB', (W, H)); d = ImageDraw.Draw(im)
    grad(d, (0, 0, W, 760), (176, 174, 168), (140, 138, 134))
    d.polygon([(0, 760), (W, 760), (W, H), (0, H)], fill=(118, 116, 112))
    d.polygon([(0, 0), (260, 120), (260, 760), (0, H)], fill=(156, 154, 148))
    d.polygon([(W, 0), (1660, 120), (1660, 760), (W, H)], fill=(150, 148, 142))
    d.rectangle([520, 160, 1400, 720], fill=(204, 204, 200))
    for y in range(180, 720, 60):
        d.line([(520, y), (1400, y)], fill=(176, 176, 172), width=4)
    for i, (x, h) in enumerate([(1700, 120), (1760, 90), (1820, 140)]):
        d.rectangle([x, 300, x + 40, 300 + h], fill=[(60, 90, 140), (150, 60, 50), (80, 120, 70)][i])
    d.rectangle([1680, 450, W, 470], fill=(110, 86, 60)); d.rectangle([1680, 280, W, 296], fill=(110, 86, 60))
    car(d, 960, 1010, 900, (190, 196, 204))
    d.rectangle([60, 520, 220, 900], fill=(170, 60, 44)); d.rectangle([60, 600, 220, 610], fill=(120, 40, 30))
    d.ellipse([760, 40, 1160, 90], fill=(250, 248, 238))
    return im


def back_door(rnd):
    im = Image.new('RGB', (W, H)); d = ImageDraw.Draw(im)
    d.rectangle([0, 0, W, 700], fill=(222, 210, 188))
    d.rectangle([780, 160, 1140, 700], fill=(96, 64, 44)); d.rectangle([800, 180, 1120, 700], fill=(122, 82, 56))
    d.ellipse([1080, 420, 1100, 440], fill=(200, 180, 120))
    window(d, (240, 200, 600, 520)); window(d, (1320, 200, 1680, 520))
    d.polygon([(0, 700), (W, 700), (W, H), (0, H)], fill=(170, 150, 128))
    for x in range(-2000, 4000, 160):
        d.line([(960 + (x - 960) * 0.3, 700), (x, H)], fill=(150, 132, 112), width=3)
    for y in (760, 840, 960):
        d.line([(0, y), (W, y)], fill=(150, 132, 112), width=3)
    d.ellipse([1300, 760, 1640, 880], fill=(230, 230, 226)); d.rectangle([1460, 820, 1480, 1000], fill=(80, 80, 84))
    d.rectangle([300, 820, 420, 980], fill=(184, 110, 70)); bush(d, 360, 820, 160, rnd)
    d.rectangle([880, 700, 1040, 730], fill=(120, 110, 96))
    return im


def hallway(rnd):
    im = Image.new('RGB', (W, H)); d = ImageDraw.Draw(im)
    d.rectangle([0, 0, W, H], fill=(214, 208, 198))
    d.polygon([(0, 0), (700, 260), (700, 760), (0, H)], fill=(196, 190, 180))
    d.polygon([(W, 0), (1220, 260), (1220, 760), (W, H)], fill=(204, 198, 188))
    d.polygon([(0, H), (700, 760), (1220, 760), (W, H)], fill=(152, 118, 86))
    for k in range(-6, 7):
        d.line([(960 + k * 40, 760), (960 + k * 260, H)], fill=(136, 104, 76), width=3)
    d.rectangle([700, 260, 1220, 760], fill=(224, 218, 208))
    d.rectangle([880, 380, 1040, 760], fill=(240, 238, 232))
    d.rectangle([180, 180, 520, 900], fill=(236, 232, 224)); d.ellipse([470, 560, 490, 580], fill=(150, 140, 120))
    d.rectangle([1420, 170, 1740, 900], fill=(236, 232, 224)); d.ellipse([1440, 560, 1460, 580], fill=(150, 140, 120))
    d.rectangle([760, 330, 860, 430], fill=(90, 120, 150))
    d.rounded_rectangle([700, 900, 1220, 1080], 20, fill=(120, 60, 52))
    return im


def entrance(rnd):
    im = Image.new('RGB', (W, H)); d = ImageDraw.Draw(im)
    grad(d, (0, 0, W, 300), (160, 192, 222), (214, 228, 236))
    d.rectangle([0, 300, W, H], fill=(108, 140, 82))
    d.polygon([(0, 140), (1100, 140), (1100, 780), (0, 780)], fill=(232, 226, 214))
    d.polygon([(-40, 160), (550, -40), (1140, 160)], fill=(150, 70, 56))
    d.rectangle([420, 420, 640, 780], fill=(54, 84, 104)); d.ellipse([600, 590, 616, 606], fill=(210, 190, 120))
    window(d, (120, 380, 330, 600)); window(d, (760, 380, 970, 600))
    d.rectangle([380, 780, 680, 820], fill=(190, 186, 178)); d.rectangle([350, 820, 710, 860], fill=(176, 172, 164))
    d.polygon([(400, 860), (660, 860), (1300, H), (-100, H)], fill=(184, 176, 160))
    tree(d, 1480, 700, 600, rnd); bush(d, 1150, 790, 240, rnd); bush(d, 1800, 760, 260, rnd)
    d.rectangle([700, 640, 760, 780], fill=(90, 100, 110))
    return im


def side_night(rnd):
    im = Image.new('RGB', (W, H)); d = ImageDraw.Draw(im)
    grad(d, (0, 0, W, 360), (40, 40, 40), (70, 70, 70))
    d.rectangle([0, 360, W, H], fill=(96, 96, 96))
    d.polygon([(0, 0), (620, 260), (620, H), (0, H)], fill=(150, 150, 150))
    window(d, (180, 340, 420, 620), (190, 190, 190), (60, 60, 60))
    d.polygon([(700, 360), (1100, 360), (1500, H), (520, H)], fill=(132, 132, 132))
    fence(d, 250, 400, 1100, W, 14, (110, 110, 110))
    bush(d, 1400, 560, 300, rnd, (80, 80, 80), (130, 130, 130)); tree(d, 1750, 420, 300, rnd, (70, 70, 70), (120, 120, 120))
    for i in range(8):
        d.rectangle([1120 + i * 90, 900, 1180 + i * 90, 940], fill=(150, 150, 150))
    a = np.asarray(im).astype(np.float32)
    yy, xx = np.mgrid[0:H, 0:W]
    light = 1.25 - 0.85 * np.clip(np.hypot((xx - W * 0.45) / W, (yy - H * 0.9) / H) * 1.4, 0, 1)
    a = a * light[..., None]
    return Image.fromarray(np.clip(a, 0, 255).astype(np.uint8))


def shed(rnd):
    im = Image.new('RGB', (W, H)); d = ImageDraw.Draw(im)
    grad(d, (0, 0, W, 420), (140, 180, 216), (206, 222, 234))
    d.rectangle([0, 420, W, H], fill=(102, 136, 76))
    d.rectangle([700, 300, 1300, 760], fill=(140, 104, 72)); d.polygon([(660, 310), (1000, 160), (1340, 310)], fill=(80, 62, 52))
    d.rectangle([900, 460, 1100, 760], fill=(110, 80, 56))
    return im


def camera_look(im, seed, night=False):
    """Wide lens, soft focus, sensor noise and a dark corner: what a security camera adds."""
    rnd = np.random.default_rng(seed)
    a = np.asarray(im.filter(ImageFilter.GaussianBlur(1.2))).astype(np.float32)
    yy, xx = np.mgrid[0:H, 0:W].astype(np.float32)
    nx, ny = (xx - W / 2) / (W / 2), (yy - H / 2) / (W / 2)
    r2 = nx * nx + ny * ny
    k = 0.10
    sx = np.clip((nx * (1 - k * r2)) * (W / 2) + W / 2, 0, W - 1).astype(np.int32)
    sy = np.clip((ny * (1 - k * r2)) * (W / 2) + H / 2, 0, H - 1).astype(np.int32)
    a = a[sy, sx]
    a *= (1 - 0.35 * np.clip(r2, 0, 1.4))[..., None]
    a += rnd.normal(0, 7 if night else 4, a.shape[:2])[..., None]
    if not night:
        a = a * np.array([1.0, 1.0, 0.97]) + 4
    return Image.fromarray(np.clip(a, 0, 255).astype(np.uint8))


SCENES = [front_gate, garden, garage, back_door, hallway, shed, entrance, side_night]


def main():
    os.makedirs(OUT, exist_ok=True)
    for i, scene in enumerate(SCENES):
        rnd = random.Random(100 + i)
        im = camera_look(scene(rnd), 7 + i, night=scene is side_night)
        im.save(os.path.join(OUT, 'ch%d.jpg' % (i + 1)), quality=88)
    print(OUT)


if __name__ == '__main__':
    main()
