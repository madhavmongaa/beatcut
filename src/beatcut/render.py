"""Rendering: cut each segment with ffmpeg, join them, and lay the track underneath."""

from __future__ import annotations

import functools
import json
import subprocess
import sys
import tempfile
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

from . import ffutil
from .plan import Segment

ASPECTS = {"9:16": (1080, 1920), "1:1": (1080, 1080), "16:9": (1920, 1080)}
ENCODERS = ("x264", "hardware")
FX = ("none", "flash", "grain", "noir", "warm")
FADE_OUT = 0.25  # seconds of audio fade at the end

_FX_FILTERS = {
    "none": "",
    "flash": ",fade=in:0:2:color=white",
    "grain": ",noise=alls=14:allf=t+u",
    "noir": ",hue=s=0,eq=contrast=1.18:brightness=-0.02",
    "warm": ",eq=saturation=1.12:contrast=1.06,colorbalance=rs=.04:gs=.01:bs=-.04",
}


@functools.cache
def hardware_available() -> bool:
    """True when ffmpeg can encode H.264 with the Mac's VideoToolbox."""
    try:
        ffutil.ffmpeg(["-f", "lavfi", "-i", "color=black:s=640x360:d=0.2", "-c:v", "h264_videotoolbox", "-f", "null", "-"])
    except ffutil.FFmpegError:
        return False
    return True


def _codec_args(encoder: str, draft: bool) -> list[str]:
    if encoder == "hardware":
        # About a third faster than x264 on a full-resolution export of 4K phone clips.
        return ["-c:v", "h264_videotoolbox", "-q:v", "45" if draft else "62", "-allow_sw", "1"]
    return ["-c:v", "libx264", "-preset", "ultrafast" if draft else "veryfast", "-crf", "26" if draft else "18"]


def _render_title_png(title: str, size: tuple[int, int], dest: Path) -> bool:
    """Render a transparent PNG title overlay using macOS AppKit when available."""
    if sys.platform != "darwin" or not title.strip():
        return False
    w, h = size
    swift_code = f'''
import AppKit
let w = {w}, h = {h}
let text = {json.dumps(title.strip())}
let rep = NSBitmapImageRep(
    bitmapDataPlanes: nil, pixelsWide: w, pixelsHigh: h,
    bitsPerSample: 8, samplesPerPixel: 4, hasAlpha: true, isPlanar: false,
    colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0
)!
NSGraphicsContext.saveGraphicsState()
NSGraphicsContext.current = NSGraphicsContext(bitmapImageRep: rep)
NSColor.clear.setFill()
NSRect(x: 0, y: 0, width: w, height: h).fill()
let shadow = NSShadow()
shadow.shadowColor = NSColor(white: 0, alpha: 0.72)
shadow.shadowBlurRadius = max(8.0, CGFloat(w) * 0.015)
shadow.shadowOffset = NSSize(width: 0, height: -2)
let para = NSMutableParagraphStyle()
para.alignment = .center
let fontSize = max(28.0, CGFloat(w) * 0.062)
let attrs: [NSAttributedString.Key: Any] = [
    .font: NSFont.systemFont(ofSize: fontSize, weight: .bold),
    .foregroundColor: NSColor(white: 0.98, alpha: 1.0),
    .paragraphStyle: para,
    .shadow: shadow,
]
let pad = CGFloat(w) * 0.08
let box = NSRect(x: pad, y: CGFloat(h) * 0.38, width: CGFloat(w) - pad * 2, height: CGFloat(h) * 0.28)
(text as NSString).draw(in: box, withAttributes: attrs)
NSGraphicsContext.restoreGraphicsState()
try rep.representation(using: .png, properties: [:])!.write(to: URL(fileURLWithPath: {json.dumps(str(dest))}))
'''
    try:
        subprocess.run(["swift", "-e", swift_code], check=True, timeout=20,
                       stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        return dest.is_file()
    except (OSError, subprocess.SubprocessError):
        return False


def _cut_segment(seg: Segment, dest: Path, size: tuple[int, int], fps: int, codec: list[str], fx: str = "none") -> None:
    w, h = size
    frames = round((seg.end - seg.start) * fps)
    # Convert everything to standard-range BT.709 while scaling. Phone footage is often
    # HDR (HLG); left alone it looks washed out and changes the stream's colour settings
    # from one segment to the next.
    vf = (
        f"fps={fps},"
        f"scale={w}:{h}:force_original_aspect_ratio=increase"
        ":out_color_matrix=bt709:out_primaries=bt709:out_transfer=bt709:out_range=tv,"
        # Crop around (crop_x, crop_y), kept inside the frame. 0.5, 0.5 is a centre crop.
        f"crop={w}:{h}:x='clip({seg.crop_x}*iw-ow/2,0,iw-ow)':y='clip({seg.crop_y}*ih-oh/2,0,ih-oh)'"
        f"{_FX_FILTERS.get(fx, '')},"
        "setsar=1,format=yuv420p"
    )
    ffutil.ffmpeg([
        *ffutil.HWACCEL, "-ss", f"{seg.clip_start:.3f}", "-i", str(seg.clip),
        "-an", "-vf", vf, "-frames:v", str(frames),
        *codec,
        # No B-frames and a fixed timescale so segments join without timestamp drift.
        "-bf", "0", "-video_track_timescale", "15360",
        # Identical stream parameters in every segment, whatever the source was.
        "-profile:v", "high", "-level", "4.2",
        "-colorspace", "bt709", "-color_primaries", "bt709", "-color_trc", "bt709", "-color_range", "tv",
        str(dest),
    ])


def render(
    segments: list[Segment],
    track: Path,
    out: Path,
    size: tuple[int, int],
    fps: int,
    duration: float,
    progress=None,
    start: float = 0.0,
    encoder: str = "x264",
    draft: bool = False,
    fx: str = "none",
    title: str | None = None,
) -> str:
    """Render the edit. Returns the encoder actually used."""
    if fx not in FX:
        raise ValueError(f"Unknown effect: {fx}")
    if encoder == "hardware" and not hardware_available():
        encoder = "x264"
    codec = _codec_args(encoder, draft)
    out.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix="beatcut-") as tmp:
        tmpdir = Path(tmp)
        parts = [tmpdir / f"seg{i:04d}.mp4" for i in range(len(segments))]

        def work(job):
            seg, dest = job
            _cut_segment(seg, dest, size, fps, codec, fx=fx)
            if progress:
                progress()

        with ThreadPoolExecutor(max_workers=4) as pool:
            list(pool.map(work, zip(segments, parts)))

        listing = tmpdir / "list.txt"
        listing.write_text("".join(f"file '{p}'\n" for p in parts))
        fade_start = max(0.0, duration - FADE_OUT)
        title_png = tmpdir / "title.png"
        has_title = bool(title and _render_title_png(title, size, title_png))
        if has_title:
            ffutil.ffmpeg([
                "-f", "concat", "-safe", "0", "-i", str(listing),
                "-ss", f"{start:.3f}", "-t", f"{duration:.4f}", "-i", str(track),
                "-loop", "1", "-t", f"{min(2.5, duration):.3f}", "-i", str(title_png),
                "-filter_complex", f"[0:v][2:v]overlay=0:0:enable='between(t,0,{min(2.5, duration):.3f})',format=yuv420p[v]",
                "-map", "[v]", "-map", "1:a:0",
                *codec,
                "-af", f"afade=t=out:st={fade_start:.4f}:d={FADE_OUT}",
                "-c:a", "aac", "-b:a", "192k",
                "-t", f"{duration:.4f}", "-movflags", "+faststart",
                str(out),
            ])
        else:
            ffutil.ffmpeg([
                "-f", "concat", "-safe", "0", "-i", str(listing),
                "-ss", f"{start:.3f}", "-t", f"{duration:.4f}", "-i", str(track),
                "-map", "0:v:0", "-map", "1:a:0",
                "-c:v", "copy",
                "-af", f"afade=t=out:st={fade_start:.4f}:d={FADE_OUT}",
                "-c:a", "aac", "-b:a", "192k",
                "-t", f"{duration:.4f}", "-movflags", "+faststart",
                str(out),
            ])
    return encoder
