import type { AnalysisPartialObservation } from "../domain/analysisErrorBase.js";
import {
  ArtifactReaderFailure,
  type ArtifactResourceScope,
} from "../resources/index.js";
import { readWithPageResources } from "./recordPageResources.js";
import { SystemdJournalArtifactReader } from "./SystemdJournalArtifactReader.js";
import type { FormatRecordHeader } from "../domain/analysisView/analysisViewParent.js";

export interface FormatRecordHeaderPageRequest {
  readonly path: string;
  readonly format: string;
  readonly sha256: string;
  readonly start: number;
  readonly limit: number;
  readonly signal?: AbortSignal | undefined;
  readonly resources?: ArtifactResourceScope | undefined;
}

export const readFormatRecordHeaderPage = async (
  request: FormatRecordHeaderPageRequest,
  observe?: (
    items: readonly FormatRecordHeader[],
  ) => AnalysisPartialObservation | undefined,
): Promise<readonly FormatRecordHeader[]> => {
  if (request.format !== "systemd-journal")
    throw new ArtifactReaderFailure(
      "unavailable",
      `${request.format} declares no per-record header window to page`,
    );
  const reader = new SystemdJournalArtifactReader(request.path, undefined, {
    objectHeaderStart: request.start,
    pageSha256: request.sha256,
  });
  return readWithPageResources(
    request.resources,
    async (owners) => {
      owners.push({ kind: "reader", resource: request.path, reader });
      for await (const _entry of reader.entries(request.signal)) {
        continue;
      }
      const metadata = reader.formatMetadata?.();
      return metadata?.kind === "systemd-journal"
        ? metadata.object_headers.slice(0, Math.max(0, request.limit))
        : [];
    },
    observe,
  );
};
