"""Prepare a local reference as a PNG without changing the source file."""
import argparse
import io
import sys

try:
    from PIL import Image, ImageOps
except ImportError:
    sys.exit("Image preparation requires Pillow. Set NOVELAI_PYTHON to a Python with Pillow installed.")


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--input", required=True)
    parser.add_argument("--width", type=int, required=True)
    parser.add_argument("--height", type=int, required=True)
    args = parser.parse_args()
    with Image.open(args.input) as source:
        if source.format not in {"PNG", "JPEG", "WEBP"}:
            raise ValueError("Reference image must be PNG, JPEG or WebP.")
        source.seek(0)
        image = ImageOps.exif_transpose(source).convert("RGBA")
        image = ImageOps.contain(image, (args.width, args.height), Image.Resampling.LANCZOS)
        canvas = Image.new("RGB", (args.width, args.height), "white")
        canvas.paste(image, ((args.width-image.width)//2, (args.height-image.height)//2), image)
        buffer = io.BytesIO()
        canvas.save(buffer, "PNG")
        sys.stdout.buffer.write(buffer.getvalue())


if __name__ == "__main__":
    try:
        main()
    except Exception as exc:
        sys.exit(f"Reference image preparation failed: {exc}")
