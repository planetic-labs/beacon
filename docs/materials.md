# File cards and playlists

Storage is the source of truth. One card describes exactly one existing file:
video, audio, image or document. Its ID is the Storage file UUID. Title,
description, optional cover and chapters belong to that file independently of
publication. There are no secondary attachments or external links inside a card.

## Collections

- A folder can be shown as a playlist. Only its direct ready files are included,
  ordered by filename using deterministic C collation (use 01, 02 prefixes).
  Subfolders are separate and are not included recursively.
- Virtual playlists contain ordered file references. A file may belong to its
  folder playlist and any number of virtual playlists without copying bytes.
- Each collection has an explicit enabled setting. Enabling deliberately makes
  its files available to authenticated, unblocked community members via Materials.
  Source Storage permissions do not expand.
- Turning off a folder only removes that publication source: files referenced by
  another enabled virtual playlist remain published. Removing a virtual playlist
  removes references only. Neither action deletes file data, cards or progress.
- Moving a file changes its folder membership automatically. Virtual references
  stay attached to its UUID. Trash/unavailable ancestors hide it from every
  collection, including virtual ones. Restoring brings it back.

Folder settings and file cards use the existing Storage read/write checks.
Virtual playlist management follows the current admin-only Storage rollout and
also checks access to referenced files. Materials itself is read-only apart from
each viewer's own playback position.

## Processing and delivery

New files in enabled folders and newly selected virtual items acquire a default
card automatically. Completed uploads appear after becoming ready. External
filesystem additions are discovered by a bounded background folder scan when
the catalogue is requested (at most once per folder per 30 seconds). The browser
refreshes every 30 seconds, or two seconds while checks run.

Video accepts compatible MP4/H.264/yuv420p with AAC or no audio. Audio accepts
browser-compatible MP3, M4A/AAC, Ogg, WAV and FLAC codecs. FFprobe uses a fixed
demuxer and an inherited descriptor. No HLS or transcoding.
Byte hashes and probes run in a bounded background check outside SQL locks.
Documents/images do not require a full-file media hash or FFprobe.
Catalogue reads use database card data and bounded background availability
inspections instead of opening every remote file within the catalogue request.
Catalogue availability never authorizes byte delivery. Direct reads inspect
the source, while complete SSHFS video copies follow the policy below.

When a fingerprint change is detected, changed media
content increments its revision, resets playback progress and requires chapter
review in Storage. Unchanged media after rename/move preserves progress.
An in-progress or unsuccessful verification never allows unverified playback.
Metadata editing does not synchronously reread the full recording.

Chapters and saved positions are shared across every playlist. Explicit
`/materials/<fileId>?t=seconds` takes priority over the viewer's saved position.
Authenticated GET/HEAD byte delivery supports Range. Video/audio hide their
download button in Materials; this is not DRM. Documents can be downloaded.
HTML/unknown formats are attachment downloads, never executable inline pages.

## API

- `GET /api/storage/:id/card`: file-owned card, verification state and canWrite;
  `PUT` replaces title, description, coverId, chapters, optional reviewed.
  Publication/attachment fields are not accepted.
- `GET|HEAD /api/storage/:id/card/content`, `/cover`: original Storage ACLs.
- `GET|PUT /api/storage/:folderId/playlist`: folder's `{enabled}` setting.
- `GET|POST /api/storage/playlists`, `PUT|DELETE .../:id`: virtual playlists
  with `{name, enabled, materialIds}`, order given by the array.
- `GET /api/materials`: deduplicated files and enabled folder/virtual playlists.
- `GET /api/materials/:fileId`, `GET|HEAD .../content`, `.../cover`:
  published view only; `.../video` remains a compatible delivery alias.
- `POST .../progress`: own viewer position with the current revision.
  Old Materials management routes and attachment delivery are disabled.

## Existing data

The physical `material`/chapter/progress identifiers remain unchanged to preserve
existing cards, chapters, covers, UUID links and viewer progress. The obsolete
per-card published flag is ignored; visibility comes only from collections.
Existing manual playlists become virtual playlists, initially disabled until
explicitly enabled in Storage. Legacy attachment rows are retained as archival
data but are neither displayed nor delivered. No migration moves or deletes
source files. The former Materials editor has been replaced by Storage editors.

## Local block cache

Only playback of published SSHFS videos uses the cache. Storage, downloads,
covers and chat keep their existing read paths. Every request checks login,
publication, node state, review status and revision against the database.
The storage must remain configured. A complete copy of the current version
can serve ranges without opening the original, including after an API restart.
The first access (including catalogue access) schedules a background source
check. A successful check is remembered for that version in the API process.
During a mount outage, requests trigger retries per storage space with backoff
from 30 seconds to five minutes. Confirmed missing originals are unavailable.
External filesystem edits can remain undetected until reinspection or restart.
Folder discovery runs separately and can still access SSHFS.

The player sends POST /api/materials/:id/play with the revision on playback.
Metadata probes only cache requested blocks. Up to two background readers
continue after playback stops, each throttled to about 8 MiB/s. When both
slots are busy, additional streams cache on demand until another play event.
Concurrent readers share pending 1 MiB blocks. A failed write stops prefetch
and leaves playback on the original. Partial copies require a working mount.

Pass a stable namespace, file ID, revision, opened source and inclusive range
to `fileCache.stream` in `modules/files/block-cache.ts`. The stream owns the
handle. Callers must validate ranges and derive size and fingerprint from the
same open handle. Omit the optional name for private attachments. The materials
namespace preserves the old disk keys and metadata filename.

Keep the cache on a private local volume owned by one API process. Set
`MATERIAL_CACHE_ROOT` explicitly if moving `MEDIA_ROOT` to remote storage.
Defaults are 20 GiB total block data, 10 GiB per file and 10 GiB free disk.
Free space is checked before each block write and every 15 seconds while idle.
Disk pressure triggers cleanup targeting 5 GiB above the reserve. Other
programs can still exhaust space if no idle copies remain.
Files above either size limit bypass the cache. Idle copies are evicted in
least recently used order. Active copies can delay a quota reduction.
The admin statistics count partial and complete files. Hits, misses and bytes
served from cached blocks count foreground reads since process start. Those
bytes estimate avoided traffic and exclude SSHFS metadata and prefetch costs.
