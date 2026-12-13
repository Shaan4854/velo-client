"""Writes a .velocape bundle the way the client's importer does: a zip with meta.json and frames.gif.

CapeManager.readBundleMetadata reads meta.json, physics.json, elytra.png and frames.gif; a bundle with
custom=true is allowed to be animated without a Store item id, and usable() accepts it for every account.
"""
import json
import sys
import zipfile

from PIL import Image


def main():
    out = sys.argv[1]
    cape_id = sys.argv[2] if len(sys.argv) > 2 else "sweepcloak"
    frames = []
    for i in range(8):
        im = Image.new("RGBA", (64, 32), (0, 0, 0, 0))
        px = im.load()
        for x in range(64):
            for y in range(32):
                if 10 <= y < 26:
                    px[x, y] = (255, 40 + i * 20, 90, 255) if (x // 8) % 2 == 0 else (30, 220, 255, 255)
        frames.append(im)
    meta = {"id": cape_id, "name": "Sweep Cloak", "custom": True}
    with zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED) as z:
        z.writestr("meta.json", json.dumps(meta))
        tmp = out + ".gif"
        frames[0].save(tmp, save_all=True, append_images=frames[1:], duration=100, loop=0)
        with open(tmp, "rb") as f:
            z.writestr("frames.gif", f.read())
    print("bundle", out, "id", cape_id)


if __name__ == "__main__":
    main()
