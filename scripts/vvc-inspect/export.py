"""Export a single VVC decode-order picture from the first video track."""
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
    slices = 0
    for line in log:
        if '[trace_headers @' not in line:
            continue
        line = line.split('] ', 1)[-1].rstrip()
        if line.startswith('Packet:'):
            packet += 1
            current = None
        elif line in ('Sequence Parameter Set', 'Picture Parameter Set', 'Video Parameter Set',
                      'Adaptation Parameter Set', 'Picture Header', 'Slice Header'):
            current = None
            if packet in (-1, au):
                if len(groups) >= 512:
                    raise ValueError('Too many headers')
                current = []
                groups.append(dict(title=line, packet=packet, fields=current))
                if line == 'Slice Header':
                    slices += 1
        elif current is not None:
            match = re.fullmatch(r'\s*(\d+)\s+(\S+)\s+([01]+)\s+=\s+(-?\d+)\s*', line)
            if match:
                offset, name, bits, value = match.groups()
                current.append(f'{offset}:{len(bits)}  {name} = {value}')
    if packet != au or not slices:
        raise ValueError('Expected one VVC picture per packet and FFmpeg with VVC trace_headers')
    return groups, slices


def export(source, au, directory):
    stream = directory / 'input.vvc'
    command = ['ffmpeg', '-nostdin', '-hide_banner', '-nostats', '-i', str(source.resolve()), '-map', '0:v:0',
               '-c:v', 'copy', '-frames:v', str(au + 1), '-bsf:v', 'vvc_mp4toannexb,trace_headers', '-f', 'vvc', str(stream)]
    with subprocess.Popen(command, stderr=subprocess.PIPE, text=True, errors='replace') as process:
        try:
            syntax, slices = headers(process.stderr, au)
        except Exception:
            process.kill()
            raise
        if process.wait():
            raise ValueError('Failed to extract the first VVC video track')
    with stream.open('rb') as data:
        data.seek(max(0, stream.stat().st_size - 64 * 1024 * 1024))
        units = re.split(b'\x00\x00\x01', data.read())[1:]
    vcl = [n for n in units if len(n) >= 3 and n[1] >> 3 <= 11][-slices]
    checksum = 2166136261
    for byte in vcl.rstrip(b'\0')[:64]:
        checksum = ((checksum ^ byte) * 16777619) & 0xffffffff
    decoder = Path(__file__).resolve().parents[2] / '.run/vvdec-inspect'
    result = subprocess.run([decoder, '-b', stream, '-t', '1', '-v', '1'], env=dict(os.environ, VP_AU=str(au)),
                            stdout=subprocess.PIPE, text=True, check=True)
    frames, cells, blocks, alf = [], [], [], []
    for line in result.stdout.splitlines():
        kind, *fields = line.split()
        if kind == 'FRAME':
            frames.append(list(map(int, fields)))
        elif kind == 'CTU':
            cells.append(list(map(int, fields[:19])))
            alf.append(list(map(int, fields[19:])))
        elif kind == 'CU':
            # CU geometry, QP, QT depth, prediction and tools, split path, TUs and raster MV runs.
            tools = int(fields[13])
            block = [*map(int, fields[:13]), tools & 1, fields[-1].rstrip('.'), [], []]
            if tools >> 1:
                block.append((tools >> 1) & 3)
            if tools >> 6:
                block.extend([None, tools >> 6])
            elif tools >> 3:
                block.append((tools >> 3) - 1)
            blocks.append(block)
        elif kind == 'BASE':
            blocks[-1].extend([0, None, None, list(map(int, fields))])
        elif kind in ('TU', 'MV'):
            blocks[-1][15 if kind == 'TU' else 16].append(list(map(int, fields)))
    if len(frames) != 1 or not blocks:
        raise ValueError('Expected exactly one decoded target picture')
    poc, width, height, size = frames[0]
    if len(cells) != ((width + size - 1) // size) * ((height + size - 1) // size):
        raise ValueError('Incomplete CTU trace')
    return dict(schema='vvc-ctu-1', source=source.name, au=au, poc=poc, width=width, height=height,
                prefixHash=checksum, size=size, cells=cells, syntax=syntax, blocks=blocks, alf=alf)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('source', type=Path)
    parser.add_argument('au', type=int)
    args = parser.parse_args()
    if args.au < 0:
        parser.error('AU must be nonnegative')
    with tempfile.TemporaryDirectory() as tmp:
        payload = json.dumps(export(args.source, args.au, Path(tmp)), ensure_ascii=False, separators=(',', ':'))
        if len(payload.encode()) >= 32 * 1024 * 1024:
            parser.error('Trace exceeds the 32 MiB inspector limit')
        print(payload)
