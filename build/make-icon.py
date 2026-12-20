from PIL import Image, ImageDraw

S = 1024
img = Image.new('RGBA', (S, S), (0, 0, 0, 0))
d = ImageDraw.Draw(img)

# dark rounded tile
d.rounded_rectangle([0, 0, S - 1, S - 1], radius=int(S * 0.22), fill=(11, 16, 23, 255))
# inner panel
d.rounded_rectangle([int(S*0.06), int(S*0.06), int(S*0.94), int(S*0.94)], radius=int(S * 0.18),
                    fill=(20, 28, 39, 255), outline=(38, 49, 63, 255), width=int(S*0.012))

# gold play triangle
cx, cy = S * 0.53, S * 0.5
w, h = S * 0.30, S * 0.36
d.polygon([(cx - w * 0.55, cy - h / 2), (cx - w * 0.55, cy + h / 2), (cx + w * 0.62, cy)],
          fill=(255, 209, 102, 255))

# film sprockets down the left edge
sw, sh = int(S * 0.045), int(S * 0.055)
x = int(S * 0.17)
for i in range(4):
    y = int(S * 0.28 + i * S * 0.135)
    d.rounded_rectangle([x, y, x + sw, y + sh], radius=int(S * 0.012), fill=(147, 163, 184, 255))

img.save('icon.png')
sizes = [256, 128, 64, 48, 32, 16]
img.save('icon.ico', sizes=[(s, s) for s in sizes])
print('wrote icon.png + icon.ico')
