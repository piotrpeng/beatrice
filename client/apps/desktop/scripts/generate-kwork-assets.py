#!/usr/bin/env python3
"""Rebuild Kwork's shared visual assets via Sharp + macOS iconutil."""

from pathlib import Path
import subprocess

SCRIPT = Path(__file__).resolve().with_name("generate-kwork-assets.mjs")


def main() -> None:
    subprocess.run(["node", str(SCRIPT)], check=True)


if __name__ == "__main__":
    main()
