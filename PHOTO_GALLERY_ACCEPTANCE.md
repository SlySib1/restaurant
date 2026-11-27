# Photo Gallery acceptance evidence

## Test setup

- Ran `npm.cmd test`: 3 tests passed, 0 failed.
- Ran `node --check` on the changed photo storage, photo route, and storage test files.
- Ran HTTP acceptance tests against an isolated PostgreSQL schema and temporary local storage.
- The isolated schema and temporary files were removed after the tests. The existing `public` schema row counts matched before and after the run.
- No real credentials or generated test images are included in this report.

## Multipart upload and per-file results

Request: `POST /api/photos`, `multipart/form-data`, five files in one request. HTTP status: `200`.

| File | Result | Response code | Stored variants |
|---|---|---|---|
| `gps-orientation.jpg` | accepted | `SAVED` | 480, 900 px |
| `wide.png` | accepted | `SAVED` | 480, 960, 1600 px |
| `fake.jpg` | rejected | `INVALID_IMAGE` | none |
| `truncated.jpg` | rejected | `PHOTO_SAVE_FAILED` | none |
| `over-10mb.jpg` | rejected | `FILE_TOO_LARGE` | none |
| `over-40mp.png` (separate request) | rejected | `IMAGE_PIXEL_LIMIT` | none |

The mixed request returned 2 successful and 3 rejected file results. The pixel-limit request also returned HTTP `200` with its own rejection result.

## Database query evidence

After the mixed request, the isolated database contained exactly the two accepted photos. The source and variant columns contain relative storage keys, not absolute filesystem paths.

| Photo ID | Title | Current version | Dimensions | Source key |
|---|---|---:|---|---|
| `62f7811c-d3ee-4b64-8f65-7ce606b86018` | `gps-orientation` | 1 | 900 × 1700 | `photos/62f7811c-d3ee-4b64-8f65-7ce606b86018/source.webp` |
| `a9343802-7fd1-4cc8-8d1f-dcadf856ed48` | `wide` | 1 | 1700 × 900 | `photos/a9343802-7fd1-4cc8-8d1f-dcadf856ed48/source.webp` |

`PhotoVariant` keys:

| Photo ID | Version | Dimensions | Storage key |
|---|---:|---:|---|
| `62f7811c-d3ee-4b64-8f65-7ce606b86018` | 1 | 480 × 907 | `photos/62f7811c-d3ee-4b64-8f65-7ce606b86018/v1/480.webp` |
| `62f7811c-d3ee-4b64-8f65-7ce606b86018` | 1 | 900 × 1700 | `photos/62f7811c-d3ee-4b64-8f65-7ce606b86018/v1/900.webp` |
| `a9343802-7fd1-4cc8-8d1f-dcadf856ed48` | 1 | 480 × 254 | `photos/a9343802-7fd1-4cc8-8d1f-dcadf856ed48/v1/480.webp` |
| `a9343802-7fd1-4cc8-8d1f-dcadf856ed48` | 1 | 960 × 508 | `photos/a9343802-7fd1-4cc8-8d1f-dcadf856ed48/v1/960.webp` |
| `a9343802-7fd1-4cc8-8d1f-dcadf856ed48` | 1 | 1600 × 847 | `photos/a9343802-7fd1-4cc8-8d1f-dcadf856ed48/v1/1600.webp` |

## Media and restart evidence

| Request | HTTP | `Content-Type` | `Cache-Control` |
|---|---:|---|---|
| `GET /media/photos/a9343802-7fd1-4cc8-8d1f-dcadf856ed48/v1/480.webp` | 200 | `image/webp` | `public, max-age=31536000, immutable` |
| `GET /media/photos/a9343802-7fd1-4cc8-8d1f-dcadf856ed48/v1/1600.webp` | 200 | `image/webp` | `public, max-age=31536000, immutable` |

After stopping and restarting the test web server, `GET /api/photos` returned HTTP `200` with both gallery records, and `GET /media/photos/a9343802-7fd1-4cc8-8d1f-dcadf856ed48/v1/960.webp` returned HTTP `200`.

The normalized JPEG source was WebP at 900 × 1700 (orientation applied); it had no EXIF metadata after processing.

## Responsive markup

The gallery image markup in `public/js/spa.js` includes `srcset`, responsive `sizes`, `width`, `height`, `alt`, `loading="lazy"`, and `decoding="async"`. The gallery offers 480/960/1600 px variants for the wide test image.

## Editing, delete, and failure cleanup

- Editing the PNG from the normalized source published version 2 with crop `[0, 0, 1600, 800]`, rotation `90`, and horizontal flip enabled.
- Version 2 variants were written under `photos/a9343802-7fd1-4cc8-8d1f-dcadf856ed48/v2/` at 480 × 960 and 800 × 1600.
- All three old version 1 variant files were removed after version 2 was published.
- Deleting the JPEG removed its Photo row, source, and both variants; the cleanup queue was empty.
- To simulate a database write failure after file creation, the isolated test added a temporary rejecting database constraint. The upload returned `PHOTO_SAVE_FAILED`; storage file count stayed at 3 before and after, and the cleanup queue remained empty.
- Final isolated-test state: 0 Photo rows, 0 PhotoVariant rows, 0 pending cleanup records, and 0 storage files. The rejecting constraint and isolated schema were removed.

## Sample storage configuration

The credential-free example is in `.env.example`:

```dotenv
# Example local storage path; use a persistent volume path in deployments.
PHOTO_STORAGE_DIR=./var/photo-storage
```
