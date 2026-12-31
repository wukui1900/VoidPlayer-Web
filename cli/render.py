"""Offline PNG evidence from a display-order frame and its checked block records."""
import bisect
import colorsys
import io
import json
import math
import os
import subprocess
import sys

from PIL import Image, ImageDraw

path, directory = sys.argv[1:]
data = json.load(sys.stdin)
row = data["row"]
scale = data["scale"]
x, y, w, h = data["roi"] or (0, 0, row["width"], row["height"])
if x + w > row["width"] or y + h > row["height"] or w*h*scale**2 > 64000000:
    raise ValueError("ROI outside picture or scaled area exceeds 64 MP")
png = subprocess.check_output([
    "ffmpeg", "-nostdin", "-v", "error", "-protocol_whitelist", "file", "-noautorotate",
    "-apply_cropping", "0", "-i", os.path.abspath(path), "-map", "0:v:0",
    "-vf", f"select=eq(n\\,{row['frame']})", "-frames:v", "1", "-f", "image2pipe", "-c:v", "png", "-"
])
image = Image.open(io.BytesIO(png)).convert("RGB")
if image.size != (row["width"], row["height"]):
    raise ValueError("Decoder and coded dimensions differ")
base = image.crop((x, y, x+w, y+h)).resize((w*scale, h*scale), Image.Resampling.NEAREST)
colors = data["predictionColors"]


def rgb(hsl):
    hue = float(hsl[4:].split(",")[0])
    return tuple(round(v*255) for v in colorsys.hls_to_rgb(hue/360, 0.5, 0.9))


def arrows(draw, block, left, top):
    if block["affine"] or block["gpm"] >= 0:
        return
    cx = left + block["width"]*scale/2
    cy = top + block["height"]*scale/2
    seen = set()
    for run in block["mv"]:
        for key, color in (("l0", "#ff4444"), ("l1", "#4499ff")):
            mv = run[key]
            if not mv:
                continue
            dx, dy = mv["dxPx"]*scale, mv["dyPx"]*scale
            if (not dx and not dy) or (key, dx, dy) in seen:
                continue
            seen.add((key, dx, dy))
            tx, ty = cx+dx, cy+dy
            draw.line((cx, cy, tx, ty), fill=color)
            for offset in (-0.55, 0.55):
                a = math.atan2(dy, dx)+offset
                draw.line((tx, ty, tx-5*math.cos(a), ty-5*math.sin(a)), fill=color, width=2)


for layer in data["layers"]:
    if layer == "mv" and not row["ctuSize"]:
        raise ValueError("MV requires native VVC")
    result = base.copy()
    draw = ImageDraw.Draw(result)
    for b in data["blocks"] if layer != "original" else []:
        left, top = (b["x"]-x)*scale, (b["y"]-y)*scale
        right, bottom = left+b["width"]*scale-1, top+b["height"]*scale-1
        if right < 0 or bottom < 0 or left >= result.width or top >= result.height:
            continue
        rect = (left, top, right, bottom)
        if layer == "partition":
            draw.rectangle(rect, outline="white")
        elif layer == "prediction":
            color = colors["special"] if b.get("specialIntra") else colors.get(b["prediction"])
            if color and color != "transparent":
                draw.rectangle(rect, fill=color)
        elif layer == "mv":
            arrows(draw, b, left, top)
        elif b.get(layer) is not None:
            if layer == "qp":
                color = data["qpColors"][max(0, min(63, b[layer]))]
            else:
                color = data["bitBandColors"][bisect.bisect_right(data["bitBands"], b[layer])-1]
            draw.rectangle(rect, fill=rgb(color))
    if layer == "partition" and row["ctuSize"]:
        step = row["ctuSize"]*scale
        for i in range((-x*scale) % step, result.width, step):
            draw.line((i, 0, i, result.height), fill="yellow", width=2)
        for j in range((-y*scale) % step, result.height, step):
            draw.line((0, j, result.width, j), fill="yellow", width=2)
    if layer in ("prediction", "qp", "bits"):
        result = Image.blend(base, result, 0.5)
    file = data["name"] + ".png" if "name" in data else f"frame-{row['frame']}-{layer}.png"
    result.save(os.path.join(directory, file))
