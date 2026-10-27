#!/usr/bin/env python3
r"""Extract footprint drafts from photo metadata, offline and without dependencies.

Requirements: Python 3.9+. Copy this file to Windows; no project setup is needed.

Usage in PowerShell:
    py -3 .\photo-footprints.windows.py "D:\Photos"
    python .\photo-footprints.windows.py "D:\Photos"    # If the py launcher is unavailable.

The only argument is a folder path. Only image files directly inside that folder
are scanned; subfolders are ignored. Photos are never modified or uploaded.
The UTF-8 output is saved as photo-footprints.json in the same folder. Existing
output is never overwritten; subsequent runs use photo-footprints-2.json, etc.

Metadata support:
    JPEG, TIFF/DNG, PNG eXIf, WebP, and common HEIC/HEIF/AVIF EXIF layouts.
    No image decoder is needed. Unsupported formats, complex HEIF files, missing
    GPS, and corrupt metadata are listed in "skipped" without stopping the scan.
    XMP-only metadata, BigTIFF, and proprietary RAW layouts are not supported.

Deduplication:
    Photos are ordered by capture time within each local calendar date. A photo
    less than 2,000 meters from a retained point is merged into the nearest one.
    Representatives stay at their original coordinates; clusters do not chain.
    Visits on different dates stay separate. Photos with unknown capture times
    are kept separately. Deduplication applies only to this folder, not to data
    already imported into the application.

Time and coordinates:
    Only DateTimeOriginal is used for capture time, at minute precision in the
    draft. Original seconds, subseconds, and UTC offsets remain in "sources".
    No timezone conversion or fallback to file timestamps, filenames, or
    digitization time is performed. Missing capture time becomes null.
    Coordinates are [longitude, latitude] with coordinateSystem "WGS84". A missing
    GPSMapDatum is provisionally treated as WGS84 with a review warning. Other
    explicit datums and suspicious (0, 0) coordinates are skipped for review.

Output and import:
    The format is "todo-list-photo-footprints", NOT an importable app backup.
    "footprints" contains drafts with regionId and visitType set to null; names
    initially use photo filenames. "sources" maps each draft ID to its original
    and merged photos, coordinates, timestamps, and warnings.
    Review names and warnings, fill in regions and visit types, then convert to
    the application's import format or use its preview/commit data bridge.
    UUIDs are stable for unchanged metadata. Adding earlier photos may change
    representatives, so reruns still need comparison with previously imported data.

Format references:
    https://www.cipa.jp/std/documents/e/DC-X008-Translation-2019-E.pdf
    https://www.w3.org/TR/png-3/#eXIf
    https://developers.google.com/speed/webp/docs/riff_container
"""

import argparse
import datetime as dt
import itertools
import json
import math
import mmap
from pathlib import Path
import re
import struct
import sys
import uuid


DISTANCE_METERS = 2000
EARTH_RADIUS = 6371008.8
MAX_METADATA = 16 * 1024 * 1024
IMAGE_EXTENSIONS = set("""
    .jpg .jpeg .jpe .jfif .png .webp .tif .tiff .dng .heic .heif .hif .avif
    .gif .bmp .ico .svg .jxl .apng .jif .jfi .psd .psb .jp2 .j2k .jxr .wdp .hdp
    .raw .cr2 .cr3 .nef .nrw .arw .raf .rw2 .orf .pef .srw
""".split())


class MetadataError(ValueError):
    pass


def take(data, start, length):
    if start < 0 or length < 0 or start + length > len(data):
        raise MetadataError("Metadata is out of bounds or the file is incomplete")
    return data[start:start + length]


def uint(data, start, length, endian="big"):
    return int.from_bytes(take(data, start, length), endian)


def boxes(data, start, end):
    """ISO BMFF boxes; skip image payload instead of decoding it."""
    while start < end:
        if end - start < 8:
            raise MetadataError("Incomplete HEIF box header")
        length, kind = struct.unpack(">I4s", take(data, start, 8))
        header = 8
        if length == 1:
            length, header = uint(data, start + 8, 8), 16
        elif length == 0:
            length = end - start
        if length < header or start + length > end:
            raise MetadataError("Invalid HEIF box length")
        yield kind, start + header, start + length
        start += length


def heif_exif(data):
    meta = [item for item in boxes(data, 0, len(data)) if item[0] == b"meta"]
    if len(meta) != 1:
        raise MetadataError("Expected exactly one HEIF meta box")
    _, start, end = meta[0]
    if uint(data, start, 4) != 0:
        raise MetadataError("Unsupported HEIF meta version")
    children = {kind: (a, b) for kind, a, b in boxes(data, start + 4, end)}
    if b"iinf" not in children or b"iloc" not in children:
        raise MetadataError("HEIF EXIF item information is missing")
    a, b = children[b"iinf"]
    version = uint(data, a, 1)
    if version not in (0, 1):
        raise MetadataError("Unsupported HEIF iinf version")
    exif_ids = []
    for kind, p, q in boxes(data, a + (6 if version == 0 else 8), b):
        if kind != b"infe":
            continue
        if q - p > MAX_METADATA:
            raise MetadataError("HEIF item information is too large")
        entry = take(data, p, q - p)
        v = uint(entry, 0, 1)
        if v not in (2, 3):
            continue
        width = 2 if v == 2 else 4
        if take(entry, 6 + width, 4) == b"Exif":
            if uint(entry, 4 + width, 2):
                raise MetadataError("Encrypted EXIF is not supported")
            exif_ids.append(uint(entry, 4, width))
    if len(exif_ids) != 1:
        raise MetadataError("HEIF has no EXIF or multiple EXIF items; manual review required")

    a, b = children[b"iloc"]
    if b - a > MAX_METADATA:
        raise MetadataError("HEIF metadata index is too large")
    loc = take(data, a, b - a)
    version = uint(loc, 0, 1)
    if version not in (0, 1, 2):
        raise MetadataError("Unsupported HEIF iloc version")
    sizes = uint(loc, 4, 2)
    offset_size, length_size = (sizes >> 12) & 15, (sizes >> 8) & 15
    base_size, index_size = (sizes >> 4) & 15, (sizes & 15) if version else 0
    if any(size not in (0, 4, 8) for size in (offset_size, length_size, base_size, index_size)):
        raise MetadataError("Unsupported HEIF index width")
    cursor = 6

    def read(size):
        nonlocal cursor
        value = uint(loc, cursor, size)
        cursor += size
        return value

    count = read(4 if version == 2 else 2)
    if count > 100000:
        raise MetadataError("HEIF item count exceeds the safety limit")
    for _ in range(count):
        item_id = read(4 if version == 2 else 2)
        method = (read(2) & 15) if version else 0
        reference, base, extent_count = read(2), read(base_size), read(2)
        extents = []
        for _ in range(extent_count):
            read(index_size)
            extents.append((read(offset_size), read(length_size)))
        if item_id != exif_ids[0]:
            continue
        if reference or method not in (0, 1):
            raise MetadataError("External references or this HEIF EXIF storage method are not supported")
        if method == 1 and b"idat" not in children:
            raise MetadataError("HEIF idat box is missing")
        origin, limit = children[b"idat"] if method == 1 else (0, len(data))
        chunks, total = [], 0
        for offset, length in extents:
            position = origin + base + offset
            total += length
            if not length or total > MAX_METADATA or position + length > limit:
                raise MetadataError("HEIF EXIF extent is invalid or too large")
            chunks.append(take(data, position, length))
        payload = b"".join(chunks)
        # HEIF stores a big-endian offset measured from after this 4-byte field.
        offset = 4 + uint(payload, 0, 4)
        return take(payload, offset, len(payload) - offset)
    raise MetadataError("HEIF EXIF storage location was not found")


def exif_payload(data):
    """Return the TIFF metadata, never search inside compressed image pixels."""
    head = data[:12]
    if head[:4] in (b"II*\0", b"MM\0*"):
        return data  # mmap, not a copy of the TIFF image
    if head[:2] == b"\xff\xd8":
        p = 2
        while p < len(data):
            if uint(data, p, 1) != 255:
                raise MetadataError("Invalid JPEG marker")
            while uint(data, p, 1) == 255:
                p += 1
            marker = uint(data, p, 1)
            p += 1
            if marker in (0xDA, 0xD9):
                break  # SOS / EOI: no need to read compressed pixels
            if marker in (0x01, *range(0xD0, 0xD9)):
                continue
            length = uint(data, p, 2)
            if length < 2 or p + length > len(data):
                raise MetadataError("Invalid JPEG segment length")
            if marker == 0xE1 and data[p + 2:p + 8] == b"Exif\0\0":
                return take(data, p + 8, length - 8)
            p += length
        raise MetadataError("No EXIF; it may have been removed by a sharing or export tool")
    if head[:8] == b"\x89PNG\r\n\x1a\n":
        p = 8
        while p < len(data):
            length = uint(data, p, 4)
            kind = take(data, p + 4, 4)
            if p + length + 12 > len(data):
                raise MetadataError("Invalid PNG chunk length")
            if kind == b"eXIf":
                if length > MAX_METADATA:
                    raise MetadataError("EXIF is too large")
                return take(data, p + 8, length)
            if kind == b"IEND":
                break
            p += 12 + length
        raise MetadataError("PNG has no eXIf metadata")
    if head[:4] == b"RIFF" and head[8:12] == b"WEBP":
        p, end = 12, uint(data, 4, 4, "little") + 8
        if end > len(data):
            raise MetadataError("Incomplete WebP file")
        while p < end:
            kind, length = take(data, p, 4), uint(data, p + 4, 4, "little")
            if p + 8 + length + length % 2 > end:
                raise MetadataError("Invalid WebP chunk length")
            if kind == b"EXIF":
                if length > MAX_METADATA:
                    raise MetadataError("EXIF is too large")
                payload = take(data, p + 8, length)
                return payload[6:] if payload.startswith(b"Exif\0\0") else payload
            p += 8 + length + length % 2
        raise MetadataError("WebP has no EXIF metadata")
    if head[4:8] == b"ftyp":
        return heif_exif(data)
    raise MetadataError("Unsupported metadata format; XMP, BigTIFF, and proprietary RAW are not read")


class Tiff:
    def __init__(self, data):
        self.data = data
        signature = take(data, 0, 4)
        if signature not in (b"II*\0", b"MM\0*"):
            raise MetadataError("Invalid EXIF TIFF header")
        self.endian = "little" if signature[:2] == b"II" else "big"

    def integer(self, offset, size=4):
        return uint(self.data, offset, size, self.endian)

    def ifd(self, offset, wanted):
        if not offset:
            return {}
        count = self.integer(offset, 2)
        if count > 4096 or offset + 2 + 12 * count + 4 > len(self.data):
            raise MetadataError("Invalid EXIF directory")
        result = {}
        for i in range(count):
            p = offset + 2 + 12 * i
            tag, kind, count = self.integer(p, 2), self.integer(p + 2, 2), self.integer(p + 4)
            if tag not in wanted:
                continue
            size = {2: 1, 4: 4, 5: 8}.get(kind)
            if size is None or count == 0 or size * count > 1024:
                raise MetadataError("Invalid EXIF field type or length")
            length = size * count
            address = p + 8 if length <= 4 else self.integer(p + 8)
            raw = take(self.data, address, length)
            if kind == 2:
                value = raw.split(b"\0", 1)[0].decode("ascii").strip()
            elif kind == 4 and count == 1:
                value = int.from_bytes(raw, self.endian)
            elif kind == 5:
                value = []
                for j in range(0, length, 8):
                    denominator = uint(raw, j + 4, 4, self.endian)
                    if not denominator:
                        raise MetadataError("GPS rational denominator is zero")
                    value.append(uint(raw, j, 4, self.endian) / denominator)
            else:
                raise MetadataError("Invalid EXIF field count")
            result[tag] = value
        return result


def gps_degrees(value, reference, positive, negative, maximum):
    if not isinstance(value, list) or len(value) != 3 or reference not in (positive, negative):
        raise MetadataError("GPS coordinates or hemisphere references are missing or invalid")
    degrees, minutes, seconds = value
    result = degrees + minutes / 60 + seconds / 3600
    if not (0 <= minutes < 60 and 0 <= seconds < 60 and 0 <= result <= maximum):
        raise MetadataError("GPS coordinates are out of range")
    return -result if reference == negative else result


def metadata(data, filename):
    tiff = Tiff(exif_payload(data))
    root = tiff.ifd(tiff.integer(4), {0x8769, 0x8825})
    if not isinstance(root.get(0x8825), int):
        raise MetadataError("No GPS coordinates")
    gps = tiff.ifd(root[0x8825], {1, 2, 3, 4, 9, 18})
    if gps.get(9) == "V":
        raise MetadataError("EXIF marks the GPS fix as invalid")
    lat = gps_degrees(gps.get(2), gps.get(1), "N", "S", 90)
    lon = gps_degrees(gps.get(4), gps.get(3), "E", "W", 180)
    if lat == 0 and lon == 0:
        raise MetadataError("GPS is (0, 0), possibly an unset location; manual review required")
    datum = gps.get(18, "")
    if not isinstance(datum, str):
        raise MetadataError("Invalid GPSMapDatum format")
    normalized_datum = re.sub(r"[^A-Z0-9]", "", datum.upper())
    if normalized_datum not in ("", "WGS84", "WGS1984"):
        raise MetadataError("GPSMapDatum is %s; not converted or relabeled as WGS84" % datum)
    warnings = []
    if not datum:
        warnings.append("GPSMapDatum is missing; provisionally assuming WGS84 for camera GPS. Review before import.")
    exif_offset = root.get(0x8769, 0)
    if not isinstance(exif_offset, int):
        raise MetadataError("Invalid EXIF directory pointer")
    exif = tiff.ifd(exif_offset, {0x9003, 0x9011, 0x9291})
    if any(not isinstance(value, str) for value in exif.values()):
        raise MetadataError("EXIF time fields must be text")
    original = exif.get(0x9003, "")
    captured = None
    if isinstance(original, str) and re.fullmatch(r"\d{4}:\d{2}:\d{2} \d{2}:\d{2}:\d{2}", original):
        try:
            captured = dt.datetime.strptime(original, "%Y:%m:%d %H:%M:%S").isoformat()
        except ValueError:
            pass
    if captured is None:
        warnings.append("Capture time is missing or invalid; no timestamp or filename fallback, and no distance deduplication.")
    return {
        "file": filename,
        "capturedAt": captured,
        "dateTimeOriginal": original,
        "offsetTimeOriginal": exif.get(0x9011) or None,
        "subSecTimeOriginal": exif.get(0x9291) or None,
        "gpsMapDatum": datum or None,
        "pos": {"coordinates": [round(lon, 8), round(lat, 8)], "coordinateSystem": "WGS84"},
        "warnings": warnings,
    }


def distance(a, b):
    lon1, lat1, lon2, lat2 = map(math.radians, (*a, *b))
    hav = math.sin((lat2 - lat1) / 2) ** 2 + math.cos(lat1) * math.cos(lat2) * math.sin((lon2 - lon1) / 2) ** 2
    return 2 * EARTH_RADIUS * math.asin(math.sqrt(min(1, max(0, hav))))


def bucket(coordinates):
    # Earth-centered cells work across the date line and near the poles too.
    lon, lat = map(math.radians, coordinates)
    xyz = (math.cos(lat) * math.cos(lon), math.cos(lat) * math.sin(lon), math.sin(lat))
    return tuple(math.floor(value * EARTH_RADIUS / DISTANCE_METERS) for value in xyz)


def group_photos(photos):
    footprints, sources, buckets = [], {}, {}
    photos = sorted(photos, key=lambda p: (p["capturedAt"] or "9999", p["subSecTimeOriginal"] or "", p["file"]))
    for photo in photos:
        captured, coordinates = photo["capturedAt"], photo["pos"]["coordinates"]
        day = captured[:10] if captured else None
        cell = bucket(coordinates)
        nearest = None
        if day:
            for delta in itertools.product((-1, 0, 1), repeat=3):
                key = (day, *(cell[i] + delta[i] for i in range(3)))
                for index in buckets.get(key, []):
                    meters = distance(coordinates, footprints[index]["pos"]["coordinates"])
                    candidate = (meters, index)
                    if meters < DISTANCE_METERS and (nearest is None or candidate < nearest):
                        nearest = candidate
        if nearest is not None:
            sources[footprints[nearest[1]]["id"]].append(photo)
            continue
        # Stable across reruns and directory moves. No random ID per export.
        identity = [captured, photo["subSecTimeOriginal"], photo["offsetTimeOriginal"], coordinates]
        if not captured:
            identity.append(photo["file"])
        footprint_id = str(uuid.uuid5(uuid.NAMESPACE_URL, "todo-list:photo:v1:" + json.dumps(identity)))
        footprint = {
            "id": footprint_id,
            "time": captured[:16] if captured else None,
            "regionId": None,
            "name": Path(photo["file"]).stem,
            "visitType": None,
            "notes": "",
            "pos": photo["pos"],
        }
        if day:
            buckets.setdefault((day, *cell), []).append(len(footprints))
        footprints.append(footprint)
        sources[footprint_id] = [photo]
    return footprints, sources


def collect(folder):
    files = sorted(
        (p for p in folder.iterdir() if p.is_file() and p.suffix.lower() in IMAGE_EXTENSIONS),
        key=lambda p: p.name,
    )
    photos, skipped = [], []
    for index, path in enumerate(files, 1):
        try:
            with path.open("rb") as handle:
                with mmap.mmap(handle.fileno(), 0, access=mmap.ACCESS_READ) as data:
                    photos.append(metadata(data, path.name))
        except (OSError, ValueError, struct.error) as error:
            skipped.append({"file": path.name, "reason": str(error)})
        if index % 500 == 0:
            print("Scanned %d / %d images" % (index, len(files)), file=sys.stderr)
    footprints, sources = group_photos(photos)
    return {
        "format": "todo-list-photo-footprints",
        "version": 1,
        "generatedAt": dt.datetime.now(dt.timezone.utc).isoformat(timespec="seconds").replace("+00:00", "Z"),
        "readyForImport": False,
        "needsReview": ["regionId", "visitType", "name", "sources.*.warnings"],
        "deduplication": {
            "distanceMeters": DISTANCE_METERS,
            "scope": "same-local-calendar-day",
            "representative": "earliest-photo-within-radius",
            "unknownTime": "keep-separately",
        },
        "summary": {
            "images": len(files),
            "footprints": len(footprints),
            "mergedPhotos": len(photos) - len(footprints),
            "skippedImages": len(skipped),
            "photosWithWarnings": sum(bool(p["warnings"]) for p in photos),
        },
        "footprints": footprints,
        "sources": sources,
        "skipped": skipped,
    }


def save(folder, result):
    for number in itertools.count(1):
        name = "photo-footprints%s.json" % ("" if number == 1 else "-%d" % number)
        path = folder / name
        try:
            handle = path.open("x", encoding="utf-8", newline="\n")
        except FileExistsError:
            continue
        with handle:
            json.dump(result, handle, ensure_ascii=False, indent=2, allow_nan=False)
            handle.write("\n")
        return path


def main():
    parser = argparse.ArgumentParser(
        description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter,
    )
    parser.add_argument("folder", type=Path, help="folder containing the photos (non-recursive)")
    folder = parser.parse_args().folder
    if not folder.is_dir():
        parser.error("the path does not exist or is not a folder")
    try:
        result = collect(folder)
        path = save(folder, result)
    except OSError as error:
        print("Could not read the folder or write the output: %s" % error, file=sys.stderr)
        return 1
    summary = result["summary"]
    print("Images: %(images)d; kept: %(footprints)d; merged: %(mergedPhotos)d; skipped: %(skippedImages)d." % summary)
    print("Output: %s" % path)
    print("Drafts only: fill in regions and visit types before import. Original photos are unchanged.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
