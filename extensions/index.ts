import { getAgentDir, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { registerMemoryExtension } from "../src/extension.ts";

export default function piOldSchoolMemory(pi: ExtensionAPI): void {
  registerMemoryExtension(pi, { agentDir: getAgentDir() });
}
