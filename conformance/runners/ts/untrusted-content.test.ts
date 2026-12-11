// untrusted-content conformance: the cases in fixtures/untrusted-content (byte-exact, spec 03
// section 3.5) against @shyftlabs/continuum-llm's stripHiddenChars, fenceUntrusted and the tool hardening.
import {
  fenceUntrusted,
  hardenUntrustedToolContent,
  stripHiddenChars,
} from "@shyftlabs/continuum-llm";
import { defineArea } from "./cases.js";

defineArea("untrusted-content", {
  "strip-hidden-chars": (i) => stripHiddenChars(i.text),
  "fence-untrusted": (i) => fenceUntrusted(i.content, i.tag),
  harden: (i) =>
    hardenUntrustedToolContent(i.messages, { addSystemInstruction: i.add_system_instruction }),
});
