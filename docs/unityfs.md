# UnityFS AssetBundle archives

`inspect-artifact` and `extract-artifact` read standalone UnityFS AssetBundle
containers without running Unity or the producer application. Header format
versions 6 through 8 are supported. Version 9 adds a different block-table
layout and is unsupported until independently verified.

## Header and members

Inspection retains the format version, player and engine version strings,
declared size, dataflags, blocks-and-directory table bounds, the producer's
16-byte data hash as declared, and the resolved data-area offset. Desktop
application inspection uses the same header bounds; when its initial file probe
stops before both version strings and the fixed fields, the normal probe budget
applies to the additional bytes.

Members (`CAB-*` SerializedFiles, `.resS` resource streams, shared assets)
retain declared source paths, virtual stream offsets, sizes and raw node flags.
The directory flag identifies directories. `compare_artifacts` compares each
member's declared `source_path` and raw `flags`; its index and offset are
layout. Virtual offsets are not physical carrier locations, so member
`source_location` is null.

Member reads examine only their covering blocks. Uncompressed ranges stream
directly; compressed ranges reuse at most one completed decoded block, and
independent 64 KiB output chunks preserve cache ownership. Carrier freshness is
checked when a member is opened, including when a cached block suffices, and
after its stream completes. Closing the reader cancels and joins outstanding
streams before releasing its descriptor.

## SerializedFile object counts

Run `rea inspect-artifact data.unity3d --detail complete --json` and look for
`unity_asset` on the inventory occurrences. REA reads the metadata of readable
files with the serialized node flag (`0x04`) as it hashes them. It keeps the
original directory entry in `format_metadata`. Sidecar streams such as `.resS`
can contain raw resource bytes and normally lack this flag.

For SerializedFile formats 17 through 22, the result includes the engine
version string, numeric target platform, metadata size, data offset, byte
order and type tree flag. REA checks the type indices and object byte ranges
before reporting `objects.total` and `objects.by_class`. Each count represents
rows in this file's object table. Multiple type indices can refer to the same
class. The numeric `class_id` is preserved and `class_name` is null for IDs
outside the reader's subset of the [Unity class ID reference](https://docs.unity3d.com/6000.0/Documentation/Manual/ClassIDReference.html).

Check `objects.status` before adding counts. A `counted` total of zero means
the table declares no objects. An `unknown` result keeps readable metadata
and reports why counting stopped. An `unresolved` inspection means the
metadata could not be established. Both leave the member's hash and the
archive's traversal coverage intact. See [Unity inspection limits](reference/limits-and-recovery.md#unity-inspection-limits).

## Page Unity objects

Start with `rea inspect-artifact game.apk --detail complete --json` and
save its complete Evidence as `inspection.json`. Find the occurrence with
`unity_asset.kind` equal to `unityfs-header`. Check the bundle directory and
choose an entry whose `inspection.objects.status` is `counted`. The APK
inventory records one level of UnityFS members without creating extra ZIP
entries or extracting files. It hashes serialized members and lists sidecar
streams without decoding their contents. For an unavailable directory, read
`bundle.failure`, `bundle.limitations` and the header's `layout_status`.
Older Evidence may contain only a header. Inspect the original APK again
to collect nested metadata.

Save a request like this as `page.json`. Replace both absolute paths, the
occurrence ID and the example member index with values from your inspection.

```json
{
  "source": { "kind": "evidence-file", "path": "/work/inspection.json" },
  "view": {
    "kind": "inventory",
    "collection": "unity_objects",
    "artifact_path": "/work/game.apk",
    "occurrence_id": "occ_0000000000000000000000000000000000000000000000000000000000000000",
    "member_index": 6,
    "class_ids": [1],
    "offset": 0,
    "limit": 64
  }
}
```

Run `rea inspect-analysis-view page.json --json` or use the same request
with MCP `inspect_analysis_view`. A retained parent or inline complete
Evidence also works. Select the original `inspect_artifact` or
`inventory_artifact` parent, even when you found the selector in an
[Android graph](guides/android/android-analysis.md#check-unity-assets-against-the-bytes).
For a direct APK SerializedFile or a standalone UnityFS member, choose its
own occurrence and omit `member_index`. In the standalone case the path is
the bundle. REA verifies the carrier, occurrence and any nested member
against the source digests before returning a page.

For a saved Evidence bundle, use the same `evidence-file` source and add
`source.evidence_id` to select the inspection or inventory record. The CLI
option `--evidence-bundle` only projects saved facts. It cannot read new
object pages from the original file. To reuse a page without the carrier,
save the returned page Evidence.

- Omit both filters to list the entire object table. `class_ids` and
  `path_ids` intersect before paging. An empty filter array matches no
  rows. PathIDs are signed decimal strings scoped to one SerializedFile.
  Use `coverage.next_offset` until it is null, including after a byte-limited
  page. `index` is the original zero-based table row, independent of filters.
- Each row keeps its type index, numeric class, optional class name, file
  byte offset and serialized byte size. Bytes in external streams, archive
  compression and in-memory costs are separate. A null name is unavailable.
  An empty string is a recorded empty name. Check `payload_status` for
  `read`, `unsupported`, `malformed` or `limit`. A successful prefix read
  establishes only the reported fields.
- For supported Android player layouts, class 1 gives the GameObject name
  and its `m_Component` pointers. A `local` link resolves to exactly one
  table row and class, even outside the page. Query its `path_id` with
  `path_ids` and remove `class_ids` to check the component's `m_GameObject`
  pointer back to the original row. MonoBehaviour also reports `m_Script`.
  Null, missing, ambiguous, invalid and external pointers retain both input
  IDs without a guessed target. In particular, an external PathID cannot be
  resolved against the current file.
- Class 141 reports the ordered `build_scenes` strings. Inventory also keeps
  the unique scene list on `globalgamemanagers` as `build_settings`.
  Interpreting a scene's build index as a `levelN` association is an
  inference. It does not establish which scene or objects ran.

## Distinguish an empty file from an empty directory

Use the occurrence's `entry_kind` when comparing the inventory with an
extraction. A zero-byte member with `hash_status: "verified"` can be a
directory. For example, consider a bundle containing a zero-byte node
named `assets` and a separate file named `file.txt`.

| `format_metadata.flags` on `assets` | `entry_kind` | Output of `extract-artifact` in a new directory |
| ----------------------------------- | ------------ | ----------------------------------------------- |
| 0 or 4                              | `file`       | An empty `assets` file and `file.txt`           |
| 1                                   | `directory`  | Only `file.txt`                                 |

Both inventories have `complete` coverage. In the second case no files
lie under `assets`, so extraction succeeds without creating that empty
directory. Keep the inventory to account for such nodes.

## Compression, encryption and malformed input

Data blocks and blocks-info tables compressed with none, LZMA, LZ4 or LZ4HC are
supported. For other compression codes, check which part of the bundle
uses the code. A `verified` hash on the root only confirms that REA hashed
the bundle itself.

For example, inspect a format 8 bundle containing one file, `data.txt`,
with `inspect-artifact --detail complete --json`. With compression code 4
on the blocks-info table, `directory_status` is `unsupported-compression`,
`block_count` is null and there is no row for `data.txt`. With a readable
table and code 4 on the data block instead, `directory_status` is
`available`, `block_count` is 1 and `data.txt` has `hash_status: "unavailable"`.
The root hash is `verified` in both inventories.

UnityFS writers emit one LZMA block for a whole data stream, so a large LZMA
bundle is often one block. A block above the per-decode budget below keeps the
directory: only members inside that block report an `unavailable` read naming
the budget, which this release cannot raise. An LZMA dictionary sizes only
the decoder window, which is bounded by the block's declared output, so a large
dictionary on a small block decodes. A stream may end at its declared size or
with an end marker; any other trailing bytes are malformed.

Bundles declaring asset-bundle encryption keep their header facts but report
unknown directory coverage; no decryption is attempted. The reused 0x200
encryption/padding flag is interpreted by producer revision, and ambiguous
revisions retain unknown layout coverage. Unread block counts and data offsets
are null, never invented zeroes.

When an inventory lists only the root, read `directory_status` alongside
`engine_version` in the root's `format_metadata`. For example, a format 8
bundle with `flags` 579 (`0x243`) can give three different results depending
on the declared revision.

- `2019.4.20f1` gives `encrypted`.
- `0.0.0` gives `unsupported-layout` because the flag meaning is ambiguous.
- `2021.3.32f1c1` uses the bit for padding. A readable directory gives
  `available` and exposes its members.

In the first two cases, `block_count`, `data_start` and `data_hash` are
`null`. The inventory leaves the bundle's contents unknown.

These are malformed-input errors: a declared size that excludes the bundle's
header, directory or data blocks; member byte ranges outside the decoded block stream; and
counts that cannot fit their table. A header cut off by the end of the file,
or a declared size that exceeds the file, is reported as `truncated`; a short
header also reports `details.available_bytes` and `details.required_bytes`.
`required_bytes` is exact when the cut falls inside the eight-byte `UnityFS\0`
signature or after both version strings. When the cut falls inside the player
or engine version string, its NUL terminator has not been read yet, so
`required_bytes` is only a lower bound and the message says `at least`.
Directory and data ranges use the declared bundle extent, so appended carrier
bytes neither replace an end-positioned directory nor become members. Coverage
is then unknown, and a limitation gives their length and starting offset.

## Extract a readable member from a partially readable bundle

If the directory is available but a block uses unsupported compression,
check `hash_status` on each member. For example, suppose `first.txt` fits
in a plain block and `second.txt` occupies a separate block with compression
code 4. Inventory reports `unknown` coverage, with `verified` for the first
member and `unavailable` for the second. Extracting both fails without
publishing either file.

Run `rea inspect-artifact ./sample.bundle --detail complete --json` and
find `first.txt` in the inventory substep. Set `first_id` to that row's
`occurrence_id` and select it alone in a new output directory:

```sh
rea extract-artifact ./sample.bundle --occurrence-id "$first_id" --output-root "$PWD/selected" --json
```

This reads the first member without decoding the second block.

## Resource bounds

These are resource policies, not format maxima.

| Resource                                        | Bound                                                                                  |
| ----------------------------------------------- | -------------------------------------------------------------------------------------- |
| Encoded and decoded directory buffers           | 16 MiB each                                                                            |
| Buffers, parsed rows, entries, path projections | 64 MiB shared admission, reserved before allocation                                    |
| One LZ4 or LZMA decode                          | 64 MiB output and LZMA window, plus its bounded encoded input; plain blocks stream     |
| Active member streams per reader                | 4                                                                                      |
| Archive plaintext work                          | Larger of 256 MiB and 500 × declared bundle size                                       |
| Member I/O operations                           | 4 × the larger of 1,024 and nonempty blocks + directory nodes + readable 64 KiB chunks |

Declared stream bytes, readable logical occurrences (including aliases) and
cumulative block-decode attempts are each charged against the plaintext-work
ceiling. The member-I/O budget admits ordinary passes while bounding repeated
tiny-block reads independently of output bytes. Empty-output blocks retain their
source count and offsets but are removed from member read plans. Unavailable
content is retained as named occurrences with unknown coverage and no invented
content hash.

Use summary delivery and retained inventory views for selected fields, filters
and paging; full Evidence remains available.

## CLI

```sh
rea inspect-artifact assets/hotfix.bundle --detail summary \
  --evidence_output evidence/hotfix.json --json
rea extract-artifact assets/hotfix.bundle --json
```

REA checks the `UnityFS\0` signature regardless of filename, including
`.bundle`, `.ab`, `assets_*` YooAsset bundles and extensionless files.
If the file ends immediately after `UnityFS`, REA can still identify the
container. `inspect-artifact --json` reports `unsupported_target` with
`details.format` set to `unityfs` and `details.failure_kind` set to
`truncated`. The 8 bytes in `details.required_bytes` cover only the
signature including its NUL terminator. Retrieve the complete bundle
before retrying.

## Verification scope

Synthetic fixtures cover format 6–8 layouts, padding independent of header
alignment, directories, malformed tables, allocation admission, overlapping
members, LZMA blocks and malformed LZMA, cancellation inside decoding, paused iteration,
close during I/O, cleanup retry, empty blocks with unsupported codecs, cache
freshness and independent output buffers. Compiled CLI and full/compact MCP
tests cover inventory and extraction.

Public bundles from the UnityPy corpus, pinned to commit
`417d59522a998fdee9a9c2b29fe35f3063222457`, are checked against independent
UnityPy 1.24.2 raw member bytes:

| Bundle             | Unity version         | Result                                                                                     |
| ------------------ | --------------------- | ------------------------------------------------------------------------------------------ |
| `atlas_test`       | 2018.4.11f1, format 6 | Members match (SHA-256 `61ee5afb5f5c64f0a4f65f039d09b2509198363e713423289c895067ac215177`) |
| `banner_1`         | 2018.4.4f1            | Members match                                                                              |
| `char_118_yuki.ab` | 5.6.7f1               | Members match                                                                              |

UnityPy-produced repacks additionally verify format 7/8, padded and unpadded
front tables, end tables, and LZMA directories. They are library-produced, not
Unity engine executions, and synthetic fixtures alone do not establish real
Unity version coverage. Synthetic SerializedFile fixtures exercise formats
17–22, both byte orders, type trees and invalid object ranges. Object-prefix
tests cover Android player names, signed PathIDs, build scene lists, duplicate
IDs and local references. The reader recognizes selected Android player
layouts from Unity 5.5–5.6, 2017–2023 and 6000.x. Table facts remain available
for other platforms and unknown revisions. Cross-file resolution, detailed
asset payloads, texture contents and runtime behavior remain unexamined.
