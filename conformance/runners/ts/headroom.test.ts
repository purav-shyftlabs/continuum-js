// headroom conformance: the cases in fixtures/headroom against @shyftlabs/continuum-headroom (spec 03 WP6).
import {
  _compactMessages,
  _scanMarkerHashes,
  _unissuedRetrieveText,
  HeadroomCompressor,
  RETRIEVE_TOOL,
} from "@shyftlabs/continuum-headroom";
import { defineArea } from "./cases.js";

defineArea("headroom", {
  "retrieve-tool": () => RETRIEVE_TOOL,
  "scan-marker-hashes": (i) => [..._scanMarkerHashes(i)].sort(),
  "compact-messages": (i) => _compactMessages(i),
  // resolveRetrieve returns this text for an un-issued hash (async; the runner is sync).
  "unissued-retrieve": (i) => _unissuedRetrieveText(i.hash),
  "restore-retrieve-results": (i) =>
    HeadroomCompressor._restoreRetrieveResults(i.original, structuredClone(i.compressed)),
});
