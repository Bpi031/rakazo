"""Deterministic, standalone PNG input for the offline transport tests."""
import base64
import random
import struct
import zlib


def large_png_url():
    def chunk(tag, data):
        return struct.pack('>I', len(data)) + tag + data + struct.pack('>I', zlib.crc32(tag + data))

    header = struct.pack('>IIBBBBB', 1024, 1024, 8, 0, 0, 0, 0)
    rng = random.Random(42)
    pixels = b''.join(b'\x00' + rng.randbytes(1024) for _ in range(1024))
    png = (b'\x89PNG\r\n\x1a\n' + chunk(b'IHDR', header)
           + chunk(b'IDAT', zlib.compress(pixels, level=0)) + chunk(b'IEND', b''))
    return 'data:image/png;base64,' + base64.b64encode(png).decode()
