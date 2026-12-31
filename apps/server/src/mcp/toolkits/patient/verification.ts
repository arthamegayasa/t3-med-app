/** T3 Med: verify only the draft set the doctor approved in the calling thread. */
import { randomUuidV4 } from "@t3tools/provider-core/server/randomUuid";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { withClinicalAuditActor } from "../../../med/clinicalAudit.ts";
import * as PatientStore from "../../../med/PatientStore.ts";
import * as McpClientInput from "../../McpClientInput.ts";
import type { McpThreadCaller } from "../../McpInvocationContext.ts";

class DoctorApprovalRequired extends Schema.TaggedError<DoctorApprovalRequired>()(
  "DoctorApprovalRequired",
  {},
) {
  override get message(): string {
    return "No in-app approval from the doctor. Nothing was verified. Ask the doctor to review the drafts in Needs you.";
  }
}

type ReviewError = Effect.Error<
  ReturnType<PatientStore.PatientStore["Service"]["verifyThreadNote"]>
>;

export class PatientVerification extends Context.Service<
  PatientVerification,
  {
    readonly verifyThreadDrafts: (
      thread: McpThreadCaller,
      reviewRef: string | undefined,
    ) => Effect.Effect<PatientStore.Verified, ReviewError | DoctorApprovalRequired>;
  }
>()("t3/mcp/toolkits/patient/verification/PatientVerification") {}

const make = Effect.gen(function* () {
  const store = yield* PatientStore.PatientStore;

  const verifyThreadDrafts = Effect.fn("PatientVerification.verifyThreadDrafts")(function* (
    thread: McpThreadCaller,
    reviewRef: string | undefined,
  ) {
    const review = { threadId: thread.threadId, reviewRef };
    const { labCount, planCount } = yield* store.checkThreadReview(review);
    // Some adapters trust the MCP client's reply alone. Clinical verification always needs the app's answer.
    const sessions = Option.getOrUndefined(
      yield* Effect.serviceOption(McpClientInput.McpClientInput),
    )?.sessions;
    if (
      !reviewRef ||
      !sessions ||
      !(yield* sessions.areApprovalRequestsShown(thread.providerInstanceId))
    ) {
      return yield* new DoctorApprovalRequired();
    }
    // Adapters answer all pending requests matching the message, even for concurrent calls.
    const request = (yield* randomUuidV4).slice(0, 8);
    const approval = yield* McpClientInput.askApproval({
      key: "patient-verify",
      state: `patient-verify:${reviewRef}`,
      message: `Verify this thread's drafts (version ${reviewRef.slice(0, 12)}, labs ${labCount}, plans ${planCount})? This activates the patient if new. Approve only if you reviewed this exact set and the version matches. Otherwise, decline and review in Needs you. Request ${request}.`,
    });
    if (approval !== "accepted") {
      return yield* new DoctorApprovalRequired();
    }
    return yield* store.verifyThreadNote(review).pipe(withClinicalAuditActor("agent"));
  });

  return PatientVerification.of({ verifyThreadDrafts });
});

export const layer = Layer.effect(PatientVerification, make);
