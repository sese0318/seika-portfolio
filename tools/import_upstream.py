"""One-off import of brunosimon/folio-2025 (MIT) into this repository.

Usage (PowerShell or bash, from anywhere):
    python -I tools/import_upstream.py <path to a clone of folio-2025> <path to this repository>

It copies the code and the art that the world needs, and leaves out everything
that must not be redistributed or that shows the original author:
the resources folder, every sound effect, the WAV masters, the Pally font,
the original project and lab pictures, the share image, the favicons,
the career labels, the flag pictures, the seasonal promotion assets and
the time machine screens. The list below is the single source of truth.
"""
import shutil
import sys
from pathlib import Path, PurePosixPath

TOP_LEVEL = ["sources", "static", "scripts", "vite.config.js", "package.json", "package-lock.json", "license.md"]

# Paths are relative to the upstream root, forward slashes. A trailing slash means the whole folder.
EXCLUDE_PREFIXES = [
    "static/fonts/",                 # Pally: every user has to fetch it from the foundry
    "static/projects/images/",       # the original author's client work
    "static/lab/images/",            # the original author's experiments
    "static/social/",                # share image with his name
    "static/favicons/",              # his icon and manifest
    "static/career/",                # his career labels
    "static/blackFriday/",
    "static/easter/",
    "static/christmas/",
    "static/timeMachine/",           # third-party game artwork
    "static/ui/flags/",              # fan-art marks and flags without a stated source
    "static/ui/whispers/",           # server-only feature
    "static/ui/discord.svg",
    "static/ui/egg.svg",
    "static/ui/previews/easter.png", "static/ui/previews/easter.webp",
    "static/ui/previews/options.png", "static/ui/previews/options.webp",   # shows his name
    "static/ui/previews/circuit.png", "static/ui/previews/circuit.webp",   # sponsor logos
    "static/ui/previews/whispers.png", "static/ui/previews/whispers.webp",
]


def keep(rel: str) -> bool:
    if rel.startswith("static/sounds/"):
        # Only the CC0 music as mp3 plus its licence text. No effect, no WAV master.
        p = PurePosixPath(rel)
        return p.parent.as_posix() == "static/sounds/musics" and (p.suffix == ".mp3" or p.name == "license.md")
    return not any(rel == e or (e.endswith("/") and rel.startswith(e)) for e in EXCLUDE_PREFIXES)


def main() -> None:
    src, dst = Path(sys.argv[1]).resolve(), Path(sys.argv[2]).resolve()
    copied = skipped = 0
    for top in TOP_LEVEL:
        root = src / top
        files = [root] if root.is_file() else [f for f in root.rglob("*") if f.is_file()]
        for f in files:
            rel = f.relative_to(src).as_posix()
            if not keep(rel):
                skipped += 1
                continue
            out = dst / rel
            out.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(f, out)
            copied += 1
    print(f"copied {copied} files, left out {skipped}")


if __name__ == "__main__":
    main()
