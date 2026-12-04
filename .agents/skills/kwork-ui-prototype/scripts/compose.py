"""把几张原型截图横排拼成一张对比图（在 Linux 开发工作区跑，需要 Pillow）。

用法：python3 compose.py <输出.png> "<标签>=<图.png>" ["<标签>=<图.png>" ...]
标签含 recommended 时标成绿色。服务器没有中文字体，标签用英文 / 字母，中文说明写在给用户的回复里。
"""
import sys

from PIL import Image, ImageDraw, ImageFont


def main() -> None:
    if len(sys.argv) < 3:
        sys.exit(__doc__)
    out, pairs = sys.argv[1], [a.split('=', 1) for a in sys.argv[2:]]
    try:
        font = ImageFont.load_default(size=22)
    except TypeError:
        font = ImageFont.load_default()
    images = [Image.open(path).convert('RGB') for _, path in pairs]
    w, h = max(i.width for i in images), max(i.height for i in images)
    gap, top = 24, 44
    canvas = Image.new('RGB', (len(images) * w + (len(images) + 1) * gap, h + top + gap), (18, 18, 20))
    draw = ImageDraw.Draw(canvas)
    for k, ((label, _), im) in enumerate(zip(pairs, images)):
        x = gap + k * (w + gap)
        canvas.paste(im, (x, top))
        draw.rectangle([x - 1, top - 1, x + im.width, top + im.height], outline=(70, 70, 76))
        draw.text((x, 10), label, fill=(110, 220, 140) if 'recommended' in label else (225, 225, 230), font=font)
    canvas.save(out)
    print(out, canvas.size)


if __name__ == '__main__':
    main()
