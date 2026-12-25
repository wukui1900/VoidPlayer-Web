"""Export a single HEVC decode-order AU. Use with the single-threaded patched dec265 only."""
import argparse
import json
import os
from pathlib import Path
import re
import subprocess
import tempfile


def headers(log, au):
    groups = []
    current = None
    packet = -1
    first = 0
    for line in log:
        if '[trace_headers @' not in line:
            continue
        line = line.split('] ', 1)[-1].rstrip()
        if line.startswith('Packet:'):
            if first != packet + 1:
                raise ValueError('Expected one HEVC picture per packet')
            packet += 1
            current = None
        elif line in ('Sequence Parameter Set', 'Picture Parameter Set', 'Video Parameter Set', 'Slice Segment Header'):
            current = []
            if packet in (-1, au) or line != 'Slice Segment Header':
                if len(groups) >= 512:
                    raise ValueError('Too many parameter sets or slices for one trace')
                groups.append(dict(title=line, packet=packet, fields=current))
        elif current is not None:
            match = re.fullmatch(r'\s*(\d+)\s+(\S+)\s+([01]+)\s+=\s+(-?\d+)\s*', line)
            if match:
                offset, name, bits, value = match.groups()
                if name == 'first_slice_segment_in_pic_flag' and value == '1':
                    first += 1
                current.append(f'{offset}:{len(bits)}  {name} = {value}')
    if packet != au or first != au + 1:
        raise ValueError('Expected one HEVC picture per packet through the target AU')
    return groups


def export(source, au, directory):
    stream = directory / 'input.hevc'
    command = ['ffmpeg', '-nostdin', '-hide_banner', '-nostats', '-i', str(source.resolve()), '-map', '0:v:0',
               '-c:v', 'copy', '-frames:v', str(au + 1), '-bsf:v', 'trace_headers,hevc_mp4toannexb', '-f', 'hevc', str(stream)]
    with subprocess.Popen(command, stderr=subprocess.PIPE, text=True, errors='replace') as process:
        try:
            syntax = headers(process.stderr, au)
        except Exception:
            process.kill()
            raise
        if process.wait():
            raise ValueError('FFmpeg could not extract the HEVC track')
    decoder = Path(__file__).resolve().parents[2] / '.run/dec265-sao'
    result = subprocess.run([decoder, '-q', '-t', '0', stream], env=dict(os.environ, VP_AU=str(au)),
                            capture_output=True, text=True, check=True)
    if 'WARNING:' in result.stderr or 'decoding error' in result.stderr:
        raise ValueError(result.stderr)
    rows = [list(map(int, line.split()[1:])) for line in result.stdout.splitlines() if line.startswith('CTU ')]
    if not rows:
        raise ValueError('No CTUs decoded')
    poc, width, height, size = rows[0][:4]
    cols = (width + size - 1) // size
    cells = [None] * (cols * ((height + size - 1) // size))
    for row in rows:
        address = row[5] * cols + row[4]
        if row[:4] != rows[0][:4] or cells[address] is not None or len(row) != 25:
            raise ValueError('Inconsistent CTU trace')
        cells[address] = row[6:]
    if None in cells:
        raise ValueError('Incomplete CTU trace')
    # Match the first VCL NAL of the last picture, independent of container framing.
    with stream.open('rb') as data:
        data.seek(max(0, stream.stat().st_size - 64 * 1024 * 1024))
        units = re.split(b'\x00\x00\x01', data.read())[1:]
    vcl = next(n for n in reversed(units) if len(n) >= 3 and n[0] < 64 and n[2] & 128)
    checksum = 2166136261
    for byte in vcl.rstrip(b'\0')[:64]:
        checksum = ((checksum ^ byte) * 16777619) & 0xffffffff
    return dict(schema='hevc-ctu-1', source=source.name, au=au, poc=poc, width=width, height=height,
                prefixHash=checksum, size=size, cells=cells, syntax=syntax)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('source', type=Path)
    parser.add_argument('au', type=int)
    args = parser.parse_args()
    if args.au < 0:
        parser.error('AU must be nonnegative')
    with tempfile.TemporaryDirectory() as tmp:
        payload = json.dumps(export(args.source, args.au, Path(tmp)), ensure_ascii=False, separators=(',', ':'))
        if len(payload.encode()) >= 8 * 1024 * 1024:
            parser.error('Trace exceeds the 8 MiB inspector limit')
        print(payload)
