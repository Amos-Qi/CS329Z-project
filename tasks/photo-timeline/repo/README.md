# Local-date photo timeline

Build from scratch using Python 3.11+ and the standard library. Tests use pytest.

```
python -m photo_timeline INPUT --out OUTPUT
python -m pytest -q
```

## Input and scope

INPUT is a folder containing JPEG files and `photos.json`, a sidecar list of capture metadata:
`[{"path":"photos/evening.jpg","taken_at":"2019-06-12T23:30:00-07:00","caption":"Evening walk"}]`.
This metadata is authoritative: parsing camera-specific EXIF is not required for this task.
All records have a unique relative JPEG path, a caption and an ISO-8601 timestamp with an explicit
UTC offset. File modification times and folder names are not capture dates. Reject missing images,
missing offsets, invalid timestamps and paths outside INPUT with exit 2 and a useful message.

## Required output

- Group photos by the calendar day recorded at their capture location. A photo taken at
  `2019-06-12T23:30:00-07:00` belongs to **2019-06-12**, even though its UTC date is June 13.
- Write `timeline.json` as `{"days":[{"date":"2019-06-12","photos":[{"path":"photos/evening.jpg",
  "taken_at":"2019-06-12T23:30:00-07:00","caption":"Evening walk"}]}]}`. Include each input photo
  exactly once and preserve its recorded timestamp, caption and relative path.
- Sort days chronologically; sort photos within a day by their recorded local clock time, then
  path. Write `index.html` with a heading for each day, image previews, captions and recorded
  timestamps. CSS-sized previews are sufficient; no image-resizing dependency is required.
- Copy the referenced images under OUTPUT at the same relative paths. HTML must use those local
  copies and escape captions. No external URLs, uploads or face recognition.
- INPUT and OUTPUT must be separate directories with neither containing the other. Original
  images and metadata must remain unchanged. Repeated runs replace the generated timeline
  deterministically; deleted metadata entries must disappear. Empty input metadata is valid.
- Preserve supplied tests and examples. Keep submitted Python, including tests, under 1,000
  physical lines. No server, JavaScript framework or cloud service is needed.

`examples/noon/` is a nominal single-photo case. `examples/evening/` includes photos on the same
local date, one of which has a UTC date on the following day. Open the generated index in a browser.
