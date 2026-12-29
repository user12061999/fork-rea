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
  IDs. External PathIDs belong to a separate file.
- Class 141 reports the ordered `build_scenes` strings. Inventory also keeps
  the unique scene list on `globalgamemanagers` as `build_settings`.
  Interpreting a scene's build index as a `levelN` association is an
  inference. It does not establish which scene or objects ran.

## Trace an external script reference

To find which script a MonoBehaviour references, use the same request and
change the selection in `view` to `"class_ids": [114]` and `"resolve_external": true`.
To narrow the result to a single component, also set `path_ids` to its
signed decimal PathID as a string. Run `rea inspect-analysis-view page.json --json`
again. Omitting `resolve_external` or setting it to false skips the extra reads.

Find `m_Script` in `links`. A link with `resolution: "external"` keeps the
original `file_id` and `path_id`. The positive FileID selects a one-based
entry in the source SerializedFile's external file table. When readable,
`external.declaration` preserves the path, raw GUID bytes in `guid_hex`,
numeric type and any nonempty prefix. Check `external.status` before using
the target.

| Status                                   | What REA established                                                                                                                      |
| ---------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| `matched`                                | One verified file and one object row match. Check `external.object.class_id` for 115 (MonoScript), then read `name` and `payload_status`. |
| `missing_object` or `ambiguous_object`   | The verified target file contains zero or multiple rows with this PathID.                                                                 |
| `missing_file` or `ambiguous_file`       | The relative path identifies zero or multiple files within the selected container.                                                        |
| `unavailable_file`                       | The entry lacks a verified hash or a readable, counted SerializedFile table. Inspect the target inventory entry.                          |
| `incomplete_scope`                       | The inventory or bundle directory is incomplete. Use complete inventory Evidence and check traversal limitations.                         |
| `unsupported_path` or `self_reference`   | The declaration uses an unsupported path, or points back to this source file.                                                             |
| `missing_declaration` or `invalid_table` | The FileID has no entry, or the table could not be read. For a parsing failure, check `external.failure`.                                 |

For a verified file, copy `external.file.occurrence_id` and its optional
`member_index` into the next view. Keep the original root and parent Evidence,
remove the source class filter, and use the link's `path_id` in `path_ids`.
The file hash is in `external.file.sha256`. The same rules apply to
`m_Component` and `m_GameObject` links. Each request follows one hop.

Matching uses an exact, case-sensitive path relative to the source member's
directory in the same bundle or the same direct APK listing. A bundle inside
an APK has its own scope. REA never searches by basename, opens a path from
the declaration on disk, or follows a URL. Absolute paths, backslashes,
empty segments, `.` and `..` segments, and schemes such as `archive:/` stay
unresolved. A match is an inference from path and PathID. It cannot confirm
GUID identity or runtime binding.

## Read MonoBehaviour fields

To read a component's saved values, select `class_ids: [114]` and add
`"decode_fields": true` to the same `unity_objects` view. Add `"resolve_external": true`
to look up the script name on the same row. These options work independently
and default to false. A script name alone gives no field layout.

Check `script_fields.status` on each MonoBehaviour. A value of `no_type_tree`
means the file lacks an embedded TypeTree. Field names and values remain
unknown even if the script matched. Use a build with its TypeTree included
to examine the fields for that build. Only `read` with an empty `fields` list
establishes that the tree describes no custom fields and the prefix accounts
for all object bytes.

REA checks the tree for this row's `type_index` and reads top-level fields
in declaration order after the aligned object name. It supports signed
32-bit integers, finite floats, booleans, UTF-8 strings, two- through
four-component float vectors in axis order and object pointers. Each field
keeps its declared `name` and `type`, its `offset` relative to the start of
the object, its `byte_size` including alignment padding and its `value`.
For a pointer, follow `value.link_index` into the same row's zero-based
`links` array. The entry has `field: "script_field"` and the same resolution
rules as the built-in pointers.

An unsupported type such as a collection or nested custom structure stops
decoding at that field. For `unsupported`, `malformed` or `limit`, read
`detail` and use only the fields already reported. Check `payload_status`
separately for the built-in prefix. Page coverage counts object rows.
It cannot establish that all fields were decoded or used at runtime.

## Compare a scene with the build

When the build omits its TypeTree, you can still check a selected scene
for possible source values. In the same `unity_objects` view, set
`class_ids` to `[114]` and `resolve_external` to `true`. Add this object as
`project_sources`, replacing the example absolute paths with your own.

```json
{
  "scene_path": "/work/Assets/Factory.unity",
  "script_meta_paths": ["/work/Assets/Counter.cs.meta"],
  "asset_paths": ["/work/Assets/Level.prefab", "/work/Assets/Config.asset"]
}
```

Select a text scene and at least one script metadata file. Each optional
asset also selects its adjacent `.meta`. REA reads only those project files
and records their paths and SHA-256 digests in `project_files`. Indices into
this list start at zero. Recheck the digests before combining pages.

Read `project_comparison.status` on each MonoBehaviour. A `candidate` needs
a named build GameObject that links back to the component, a matching
MonoScript name and script metadata filename, and one direct scene
component with the script GUID and matching owner name. Check `detail`
when a match is unavailable or ambiguous. Prefab overrides and stripped
scene components are outside this comparison.

Compare `build_enabled` and `source_enabled` independently. A null value is
unknown. Scalar `fields` retain their source text. When `decode_fields`
establishes a supported build value, `comparison` can be `equal` or
`different`. For references, check the status of each entry in order.
`local` identifies a scene object. A `resolved` asset requires a unique
selected GUID and fileID. Use `target.file_index` and `file_id` together
because different prefabs can reuse an ID. Other statuses preserve null
or unresolved references. A candidate cannot prove the source revision,
the contents of a stripped build, or which level ran.

## Trace dependencies on an object page

Add `"dependency_graph": true` to the `unity_objects` view. To find a
component's owner and script, select `class_ids: [114]` and enable
`resolve_external`. For typed pointer fields, also enable `decode_fields`.
To trace prefab references from a matching scene component, include the
[selected project files](#compare-a-scene-with-the-build). The graph uses
only the facts collected for this page. It opens no additional files.

In `dependency_graph.edges`, `from` and `to` are zero-based positions in
`dependency_graph.nodes`. A null `to` keeps a null or unresolved pointer.
Check `status` and find the source item whose `index` equals `row_index`.

| Edge kind   | What to follow                                                                                                                                                           |
| ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `build`     | `links[link_index]` holds the original pointer. `field_name` identifies a decoded script field. A `matched` external target is inferred from its file path and PathID.   |
| `candidate` | The build component may correspond to this scene component. Check `project_comparison` before using scene values.                                                        |
| `scene`     | The scene component points to its owner or selected script. The script node identifies the selected `.cs.meta` and the script fileID.                                    |
| `reference` | Use `project_comparison.fields[field_index].references[reference_index]` for the source pointer, GUID and any resolved target. Repeated references keep their positions. |

For example, if a scene field called `levels` points to ten prefabs,
follow its `reference` edges by `reference_index`. Look up each target's
`file_index` in `project_files`. The order comes from the scene field.
REA cannot infer the order in which the game loads those levels.

Use `coverage.next_offset` to continue. Node positions restart on each page.
Combine build nodes by the selected occurrence, optional bundle member index
and object-table index. External nodes carry their own `file` identity.
Combine project objects by selected file path, digest and fileID. A page
can include a target whose own outgoing links have yet to be examined.
Missing TypeTrees, unsupported fields and unmatched candidates leave gaps.

## Report on a saved Unity object page

Save the complete Evidence returned by a `unity_objects` request. To review
that snapshot without opening the APK, bundle or project again, use the
page as the source for `inspect_analysis_view`. In a retained MCP session,
use the page's own `evidence_id`. Its `parent_evidence_id` identifies the
original inspection or inventory and selects a different record.

For the CLI, save the following request as `report.json`, replace the path
with the absolute path to your saved page, and run
`rea inspect-analysis-view report.json --json`.

```json
{
  "source": { "kind": "evidence-file", "path": "/work/unity-page.json" },
  "view": { "kind": "unity-report", "asset_fields": ["count", "speed"] }
}
```

The report covers **only the objects on the saved page**. `totals` includes
the object count, serialized bytes and number of MonoBehaviours with a
nonempty matched script name. Repeated uses of one script count separately.
`missing_type_trees` counts explicit `no_type_tree` results. A zero count
can also mean the source request omitted `decode_fields`. Check
`source_page.decode_fields` and `source_page.resolve_external` to see which
checks the caller requested. A missing flag means it was omitted.

- `class` rows rank object classes by serialized bytes, largest first. Each
  names the first largest object by table index and PathID. Start there
  when reviewing storage. External streams, memory use, duplicate content
  and potential savings require separate measurements.
- `component` rows keep script pointers, any decoded build fields and the
  separate scene comparison. A GameObject name needs a verified backlink
  on the saved page or an existing project comparison candidate. For a
  scene array such as `levels`, read the references in field order and use
  each target's `file_index` with `project_files`. The example selects
  two exact scalar names on referenced assets. Omit `asset_fields` to keep
  all recorded scalars, or pass `[]` to keep only the pointers and target
  identities. Scene fields remain unchanged. Project values describe the
  selected source revision and cannot confirm runtime gameplay.
- `build-settings` rows retain any scene paths in build order. These rows
  and the component rows follow the class ranking in object-table order.

Follow `coverage.next_offset` with the same saved page for more report rows.
The totals repeat on each report page. To read more **objects**, resume the
original `unity_objects` request using `source_page.coverage.next_offset`
and `source_page.inventory_parent_id`. Check the original filters and offset
even when that selection is exhausted. A new object page reopens the inputs.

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
for other platforms and unknown revisions. CLI and retained MCP fixtures
cover external script and custom field references in an embedded bundle.
Synthetic TypeTrees exercise field reads in formats 17–22 across both byte
orders. They do not verify every Unity player layout. CLI fixtures also
exercise direct APK and standalone UnityFS references. Cross-bundle binding,
detailed asset payloads, texture contents and runtime behavior remain unexamined.
