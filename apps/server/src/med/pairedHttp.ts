/** Only the HTTP operations used by the clinical browser can accompany a Med pairing.
 * Group and operation names come from the matched API definition, never request headers.
 */
const operations = new Set([
  "auth.webSocketTicket",
  "projects.snapshot",
  "orchestration.shellSnapshot",
  "orchestration.threadSnapshot",
  "orchestration.threadTranscript",
  "orchestration.threadBoundedSnapshot",
  "orchestration.threadHistoryPage",
  "patients.identity",
  "patients.confirmIdentity",
  "patients.unlinkIdentity",
  "patients.list",
  "patients.home",
  "patients.record",
  "patients.removed",
  "patients.needsYou",
  "patients.upcoming",
  "patients.counts",
  "patients.threadPatients",
  "patients.threadPatient",
  "patients.updatePatient",
  "patients.correctLab",
  "patients.undoLabCorrection",
  "patients.setLabRemoved",
  "patients.setLabVerified",
  "patients.updatePlan",
  "patients.setPlanRemoved",
  "patients.setPlanVerified",
  "patients.verifyNote",
  "patients.unverifyNote",
  "patients.setQuestionHandled",
  "patients.moveNoteToInbox",
  "documents.inspect",
  "documents.importReport",
  "documents.source",
  "documents.addDrafts",
  "timeline.day",
  "timeline.patient",
  "timeline.create",
  "timeline.update",
  "labViews.read",
  "labViews.save",
]);

export function allowsPairedHttp(group: string, endpoint: string, url: string): boolean {
  if (group === "auth" && endpoint === "webSocketTicketFor") {
    return url.split("?", 1)[0]?.endsWith("/rpc") === true;
  }
  return operations.has(`${group}.${endpoint}`);
}
