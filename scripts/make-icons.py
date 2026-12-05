#!/usr/bin/env python3
"""Draws the app icon: a camera lens close-up on a dark tile.
Writes app/icon.png (80 px) and app/largeIcon.png (130 px); with an argument, also a 512 px preview there."""
import math, os, sys
import numpy as np
from PIL import Image, ImageDraw, ImageFilter
W = 2048
ROOT = os.path.join(os.path.dirname(os.path.abspath(__file__)), '..')

def grid(): 
    yy, xx = np.mgrid[0:W, 0:W]; return xx.astype(np.float32), yy.astype(np.float32)
XX, YY = grid()

def ramp(t, stops):
    ts = [s[0] for s in stops]; out = np.zeros(t.shape + (4,), np.float32)
    for j in range(4): out[..., j] = np.interp(t, ts, [s[1][j] for s in stops])
    return Image.fromarray(out.astype(np.uint8), 'RGBA')
def radial(c, r, stops): return ramp(np.clip(np.hypot(XX - c[0], YY - c[1]) / r, 0, 1), stops)
def linear(p0, p1, stops):
    dx, dy = p1[0] - p0[0], p1[1] - p0[1]; L = dx * dx + dy * dy
    return ramp(np.clip(((XX - p0[0]) * dx + (YY - p0[1]) * dy) / L, 0, 1), stops)
def conic(c, stops, rot=0):
    a = (np.degrees(np.arctan2(YY - c[1], XX - c[0])) + rot) % 360 / 360; return ramp(a, stops)
def M(fn):
    m = Image.new('L', (W, W), 0); fn(ImageDraw.Draw(m)); return m
def paint(cv, m, tex): cv.alpha_composite(Image.composite(tex, Image.new('RGBA', (W, W)), m))
def circ(c, r): return M(lambda d: d.ellipse([c[0]-r, c[1]-r, c[0]+r, c[1]+r], fill=255))
def tile_mask(): return M(lambda d: d.rounded_rectangle([0, 0, W-1, W-1], radius=int(W*0.22), fill=255))
def base(stops, p0=(0, 0), p1=(0, W)):
    im = Image.new('RGBA', (W, W)); paint(im, tile_mask(), linear(p0, p1, stops)); return im
def shadow(im, layer, off=(0, 40), blur=40, a=0.5):
    s = Image.new('RGBA', (W, W), (0, 0, 20, 0)); s.putalpha(layer.split()[3].point(lambda v: int(v*a)))
    im.alpha_composite(s.filter(ImageFilter.GaussianBlur(blur)), off)

def lens(cv, c, R, glass=((60, 140, 255), (20, 40, 120), (5, 8, 25))):
    # metallic outer ring, black bezel, rings, glass, highlights
    paint(cv, circ(c, R), conic(c, [(0, (90, 96, 108, 255)), (0.15, (235, 238, 244, 255)), (0.35, (120, 126, 138, 255)), (0.6, (210, 214, 222, 255)), (0.85, (80, 86, 98, 255)), (1, (90, 96, 108, 255))], 30))
    paint(cv, circ(c, R*0.88), radial(c, R*0.88, [(0, (30, 32, 38, 255)), (1, (8, 9, 12, 255))]))
    for k, rr in enumerate([0.70, 0.62]):
        paint(cv, circ(c, R*rr), radial((c[0]-R*0.1, c[1]-R*0.1), R*rr, [(0, (70, 74, 84, 255)), (1, (18, 19, 24, 255))]))
    g0, g1, g2 = glass
    paint(cv, circ(c, R*0.55), radial((c[0]+R*0.12, c[1]+R*0.14), R*0.62, [(0, g0 + (255,)), (0.45, g1 + (255,)), (1, g2 + (255,))]))
    paint(cv, circ(c, R*0.22), radial(c, R*0.22, [(0, (2, 3, 8, 255)), (1, (12, 22, 60, 255))]))
    hl = Image.new('RGBA', (W, W)); d = ImageDraw.Draw(hl)
    d.arc([c[0]-R*0.48, c[1]-R*0.48, c[0]+R*0.48, c[1]+R*0.48], 195, 255, fill=(255, 255, 255, 210), width=int(R*0.06))
    r2 = R*0.09; d.ellipse([c[0]-R*0.24-r2, c[1]-R*0.26-r2, c[0]-R*0.24+r2, c[1]-R*0.26+r2], fill=(255, 255, 255, 240))
    r3 = R*0.04; d.ellipse([c[0]+R*0.2-r3, c[1]+R*0.24-r3, c[0]+R*0.2+r3, c[1]+R*0.24+r3], fill=(190, 220, 255, 170))
    cv.alpha_composite(hl.filter(ImageFilter.GaussianBlur(R*0.012)))

def v_lens():
    im = base([(0, (44, 48, 58, 255)), (1, (12, 13, 17, 255))])
    c, R = (W/2, W/2), W*0.36
    layer = Image.new('RGBA', (W, W)); paint(layer, circ(c, R*1.04), Image.new('RGBA', (W, W), (0, 0, 0, 255)))
    shadow(im, layer, (0, 50), 60, 0.7)
    lens(im, c, R)
    d = ImageDraw.Draw(im)
    for k in range(8):
        a = math.radians(k*45 + 22.5); x, y = c[0] + math.cos(a)*R*0.78, c[1] + math.sin(a)*R*0.78; r = R*0.035
        d.ellipse([x-r, y-r, x+r, y+r], fill=(60, 18, 24, 255))
    r = W*0.028; d.ellipse([W*0.80-r, W*0.18-r, W*0.80+r, W*0.18+r], fill=(255, 64, 64, 255))
    return im


big = v_lens().resize((1024, 1024), Image.LANCZOS)
big.resize((80, 80), Image.LANCZOS).save(os.path.join(ROOT, 'app', 'icon.png'))
big.resize((130, 130), Image.LANCZOS).save(os.path.join(ROOT, 'app', 'largeIcon.png'))
if len(sys.argv) > 1:
    big.resize((512, 512), Image.LANCZOS).save(sys.argv[1])
