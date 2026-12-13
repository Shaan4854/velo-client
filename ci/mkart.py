"""Makes the two PNGs the cosmetics harness uploads: a 64x64 skin and a 128x64 cloak.

Both are deliberately loud and unmistakable in a screenshot - the skin is a magenta/green gradient and the
cloak a blue/red one - so a frame either shows them or it does not.
"""
import struct
import sys
import zlib


def png(width, height, pixel):
    raw = b"".join(b"\x00" + b"".join(pixel(x, y) for x in range(width)) for y in range(height))

    def chunk(tag, data):
        body = tag + data
        return struct.pack(">I", len(data)) + body + struct.pack(">I", zlib.crc32(body) & 0xFFFFFFFF)

    return (
        b"\x89PNG\r\n\x1a\n"
        + chunk(b"IHDR", struct.pack(">IIBBBBB", width, height, 8, 6, 0, 0, 0))
        + chunk(b"IDAT", zlib.compress(raw, 6))
        + chunk(b"IEND", b"")
    )


def main():
    skin_path, cape_path = sys.argv[1], sys.argv[2]
    skin = png(64, 64, lambda x, y: bytes([(x * 4) % 256, (y * 4) % 256, 200, 255]))
    cape = png(128, 64, lambda x, y: bytes([200, (x * 2) % 256, (y * 4) % 256, 255]))
    with open(skin_path, "wb") as f:
        f.write(skin)
    with open(cape_path, "wb") as f:
        f.write(cape)
    print("skin", len(skin), "cape", len(cape))


if __name__ == "__main__":
    main()
